import { CONTENT as BUILTIN_VIEWER_CONTENT, visualFor as builtinVisualFor } from '../viewer/content.js';
import { projectBroadcastRecords } from '../viewer/records.js';
import {
  CATEGORY_ALIAS_GROUPS,
  canonicalCategory,
  categoryDisplayLabel,
  createCategoryAliasEngine,
  normalizeCategoryKey,
  parseCompilationCalendarWindow
} from '../viewer/category-aliases.js';
import { compileRegexList, DEFAULT_CHANNEL_PACK, normalizeChannelPack, publicChannelPack } from '../viewer/channel-pack/index.js';
import { computeCorpusRevision, isAllowedPublicUrl } from './discovery-store.mjs';
import { isPublicScene, sanitizePublicVideoMetadata } from './archive.mjs';
import {
  blendWeightedMetricScores,
  computeAdaptiveTierCutoffs,
  computeConcaveAnnualKeyBudget,
  normalizeScoringProfile,
  otIsStandaloneVideo,
  scoreAdaptiveMetricCohort,
  scoreBroadcastOpenTailCohort,
  scoreEditOpenTailCohort,
  scoreShortOpenTailCohort
} from './adaptive-scoring.mjs';

const DAY_MS = 86_400_000;
const MIN_LOKI_VERSION_CODE = 3_000_007_000;
const PERIOD_MONTHS = [1, 3, 6, 12];
export const PERIOD_VERSION = 12;
const MEMBERS_ONLY_REPLAY_TITLE_RE = /\[\s*멤버십(?:\s*전용)?\s*\]|\(\s*멤버십\s*전용\s*\)|\bmembers[\s-]*only\b/i;
function sortSegmentsChronologically(list) {
  if (!Array.isArray(list) || list.length < 2) return list;
  const n = list.length;
  const eff = new Array(n);
  for (let i = 0; i < n; i++) {
    const v = list[i]?.startOffsetSec;
    eff[i] = Number.isFinite(v) && v >= 0 ? v : null;
  }
  for (let i = 0; i < n; i++) {
    if (eff[i] !== null) continue;
    let prev = null;
    for (let p = i - 1; p >= 0; p--) { if (eff[p] !== null) { prev = eff[p]; break; } }
    let next = null;
    for (let q = i + 1; q < n; q++) { if (eff[q] !== null) { next = eff[q]; break; } }
    if (prev === null && next !== null) {
      eff[i] = next >= 600 ? 0 : 999999 + i;
    } else if (prev !== null && next !== null && next >= prev) {
      eff[i] = prev + (next - prev) * ((i + 1) / (n + 1));
    } else if (prev !== null) {
      eff[i] = prev + 999999 + i;
    } else {
      eff[i] = 999999 + i;
    }
  }
  return list
    .map((seg, idx) => ({ seg, key: eff[idx], idx }))
    .sort((a, c) => (a.key - c.key) || (a.idx - c.idx))
    .map(x => x.seg);
}

const PERIOD_PARAMS = new Set(['from', 'end', 'months', 'broadcast']);

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function isoDate(value, field = 'DATE') {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('INVALID_PERIOD_' + field);
  }
  const ms = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new Error('INVALID_PERIOD_' + field);
  }
  return value;
}

function kstToday(now = Date.now()) {
  return new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
}

function addMonths(ms, count) {
  const original = new Date(ms);
  const first = new Date(ms);
  first.setUTCDate(1);
  first.setUTCMonth(first.getUTCMonth() + count);
  const last = new Date(first);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  first.setUTCDate(Math.min(original.getUTCDate(), last.getUTCDate()));
  return first.getTime();
}

function periodRange(endDate, months) {
  const end = Date.parse(endDate + 'T00:00:00Z');
  const start = addMonths(end + DAY_MS, -months);
  return {
    months,
    startDate: new Date(start).toISOString().slice(0, 10),
    endDate,
    days: Math.round((end - start) / DAY_MS) + 1
  };
}

function chzzkVodIdFromUrl(url) {
  const match = typeof url === 'string' && /^https:\/\/chzzk\.naver\.com\/video\/([1-9]\d*)$/.exec(url);
  return match ? match[1] : null;
}

function youtubeVideoIdFromUrl(url) {
  const match = typeof url === 'string' && /^https:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(url);
  return match ? match[1] : null;
}

function seekSecondInInterval(startSec, endSec) {
  if (!Number.isFinite(startSec) || startSec < 0) return 0;
  let sec = Math.ceil(startSec - 1e-9);
  if (Number.isFinite(endSec) && endSec > startSec && sec >= endSec) {
    sec = Math.max(0, Math.floor(startSec));
  }
  return Math.max(0, sec);
}

function normalizeRestartSplitTitle(title) {
  return String(title || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*(?:\(\s*\d+\s*\)|\[\s*\d+\s*\]|#\d+|\d+부|재접(?:속)?)\s*$/i, '')
    .trim()
    .toLowerCase();
}

function stripChzzkAutoSplitPrefix(title) {
  return String(title || '').replace(/^20\d{2}년\s*\d{1,2}월\s*\d{1,2}일\s*\d+\s*부\s+/, '').trim();
}

function isRestartPlaceholderTitle(title) {
  const s = stripChzzkAutoSplitPrefix(title);
  return !s || s.length < 4 || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|재접|테스트|안녕(?:하세요|하세기|하세욤)?|안뇽|ㅎㅇ|하이)[!~.\s]*$/i.test(s);
}

/**
 * Coalesces adjacent split broadcast records caused by mid-stream restarts
 * (e.g., short crash/re-live segments with <=600s gap and matching/continuation title)
 * into a single canonical broadcast record while preserving all VOD links and keys.
 */
export function coalesceRestartSplitProjectedRecords(records) {
  const list = Array.isArray(records) ? records.slice() : [];
  if (list.length <= 1) return list;
  list.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt) || String(a.id).localeCompare(String(b.id)));
  const groups = [];
  for (const curr of list) {
    const prevGroup = groups.at(-1);
    if (!prevGroup) {
      groups.push([curr]);
      continue;
    }
    const prevLast = prevGroup.at(-1);
    const prevEndMs = Date.parse(prevLast.endAt);
    const currStartMs = Date.parse(curr.startAt);
    const gapSec = (Number.isFinite(prevEndMs) && Number.isFinite(currStartMs))
      ? (currStartMs - prevEndMs) / 1000
      : Infinity;
    const sameMultiDayMarathonAcrossDates =
      curr.date !== prevLast.date &&
      Boolean(
        (curr.sessionLiveOpenAt && (
          curr.sessionLiveOpenAt === prevLast.sessionLiveOpenAt ||
          curr.sessionLiveOpenAt === prevLast.startAt ||
          curr.sessionLiveOpenAt === prevGroup[0].startAt
        )) ||
        (curr.sessionPrimaryVodId && (
          curr.sessionPrimaryVodId === prevLast.sessionPrimaryVodId ||
          curr.sessionPrimaryVodId === String(prevLast.id) ||
          curr.sessionPrimaryVodId === String(prevGroup[0].id)
        ))
      );
    let shouldMerge = false;
    if (!sameMultiDayMarathonAcrossDates && gapSec >= -120 && gapSec <= 600) {
      const normA = normalizeRestartSplitTitle(prevLast.title || prevGroup[0].title);
      const normB = normalizeRestartSplitTitle(curr.title);
      const minLen = Math.min(normA.length, normB.length);
      const titleSimilar = Boolean(normA && normB && (
        normA === normB ||
        (minLen >= 4 && (normA.startsWith(normB) || normB.startsWith(normA)))
      ));
      const prevDurSec = (Date.parse(prevLast.endAt) - Date.parse(prevLast.startAt)) / 1000;
      const currDurSec = (Date.parse(curr.endAt) - Date.parse(curr.startAt)) / 1000;
      const shortSegmentRestart = gapSec <= 300 &&
        curr.date === prevLast.date &&
        ((Number.isFinite(prevDurSec) && prevDurSec >= 0 && prevDurSec <= 900) ||
          (Number.isFinite(currDurSec) && currDurSec >= 0 && currDurSec <= 900)) &&
        (titleSimilar ||
          isRestartPlaceholderTitle(curr.title) ||
          isRestartPlaceholderTitle(prevLast.title) ||
          (canonicalCategory(curr.category) && canonicalCategory(curr.category) === canonicalCategory(prevLast.category)));
      shouldMerge = titleSimilar || shortSegmentRestart;
    }
    if (shouldMerge) prevGroup.push(curr);
    else groups.push([curr]);
  }
  return groups.map(group => {
    if (group.length === 1) return group[0];
    const scoreSegment = s => {
      const dur = Math.max(0, (Date.parse(s.endAt) - Date.parse(s.startAt)) / 1000 || 0);
      const hasChzzk = Boolean((s.broadcastId && s.broadcastId.startsWith('chzzk:')) ||
        (s.links || []).some(l => l && l.relation !== 'upload' && chzzkVodIdFromUrl(l.url)));
      return (hasChzzk ? 1e9 : 0) + dur;
    };
    const primary = group.reduce((best, s) => (scoreSegment(s) > scoreSegment(best) ? s : best), group[0]);
    const first = group[0];
    const maxEndMs = Math.max(...group.map(s => Date.parse(s.endAt)).filter(Number.isFinite));
    const endAt = Number.isFinite(maxEndMs) ? new Date(maxEndMs).toISOString() : primary.endAt;
    const orderedSegs = [primary, ...group.filter(s => s !== primary)];
    const linkSeen = new Set();
    const mergedLinks = [];
    for (const seg of orderedSegs) {
      for (const l of seg.links || []) {
        if (!l || !l.url || linkSeen.has(l.url)) continue;
        linkSeen.add(l.url);
        mergedLinks.push(l);
      }
    }
    const primaryVodId = primary.broadcastId?.startsWith('chzzk:')
      ? primary.broadcastId.slice(6)
      : ((primary.links || []).map(l => l && l.relation !== 'upload' ? chzzkVodIdFromUrl(l.url) : null).find(Boolean) || '');
    const changeSeen = new Set();
    const mergedChanges = [];
    for (const seg of group) {
      for (const c of seg.changes || []) {
        if (!c) continue;
        const ck = `${c.at || ''}|${c.category || ''}|${c.title || ''}`;
        if (changeSeen.has(ck)) continue;
        changeSeen.add(ck);
        mergedChanges.push(c);
      }
    }
    mergedChanges.sort((a, b) => Date.parse(a.at || '') - Date.parse(b.at || ''));
    const mergedRecordKeys = [...new Set(group.flatMap(s => [
      `record:${s.source}:${s.id}`,
      s.broadcastId || null
    ]).filter(Boolean))];
    const mergedStartMsList = [...new Set(group.map(s => Date.parse(s.startAt)).filter(Number.isFinite))];
    const pickTitle = () => {
      const candidates = [primary.title, ...group.map(s => s.title), first.title]
        .map(t => stripChzzkAutoSplitPrefix(t))
        .filter(Boolean);
      const informative = candidates.find(t => !isRestartPlaceholderTitle(t));
      return informative || stripChzzkAutoSplitPrefix(primary.title || first.title);
    };
    return {
      ...primary,
      date: first.date,
      startAt: first.startAt,
      endAt,
      title: pickTitle(),
      mergedTitles: group.map(s => stripChzzkAutoSplitPrefix(s.title)).filter(Boolean),
      category: primary.category || first.category,
      links: mergedLinks,
      changes: mergedChanges,
      mergedRecordKeys,
      mergedStartMsList,
      ...(primaryVodId ? { primaryVodId } : {})
    };
  });
}

const INTERNAL_ROLE_LABELS = new Set(['핵심 반응', '정량 후보', '반응 후보', '실측 후보']);
function normalizeViewerRole(roleLabel) {
  const trimmed = String(roleLabel || '').trim();
  return !trimmed || INTERNAL_ROLE_LABELS.has(trimmed) ? '' : trimmed;
}

function formatDurationPhrase(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const totalMin = Math.round(seconds / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0 && m > 0) return `${h}시간 ${m}분`;
  if (h > 0) return `${h}시간`;
  return `${m}분`;
}

function matchesKoreanShortTerm(raw, clean) {
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^가-힣a-z0-9])${escaped}`, 'i').test(raw);
}

function detectTopicActivityIds(text, activityRows) {
  const raw = String(text || '').trim();
  if (!raw || !Array.isArray(activityRows)) return [];
  const norm = normalizeCategoryKey(raw);
  const found = [];
  for (const row of activityRows) {
    const terms = [row.title, ...(safeJsonParse(row.aliases_json, []) || [])];
    const hit = terms.some(term => {
      const clean = String(term || '').split(' · ')[0].replace(/서버 운영/g, '').trim();
      const key = normalizeCategoryKey(clean);
      if (key.length >= 3) return norm.includes(key);
      if (/^[가-힣]{2}$/.test(key)) return matchesKoreanShortTerm(raw, clean);
      return false;
    });
    if (hit) found.push(row.activity_id);
  }
  return [...new Set(found)];
}

function broadcastMatchesGuardedActivity(eid, categoriesIter, textCorpus, { storyRulesObj = {}, specialCategoryGuards = {}, detectTopicActivityIds: detectTopic = null } = {}) {
  const catSet = new Set([...categoriesIter].map(c => canonicalCategory(c)).filter(Boolean));
  const storyRule = storyRulesObj[eid];
  if (storyRule) {
    const allowedCats = (Array.isArray(storyRule.allowAliasCategories) && storyRule.allowAliasCategories.length
      ? storyRule.allowAliasCategories
      : (storyRule.category ? [storyRule.category] : [])
    ).map(c => canonicalCategory(c)).filter(Boolean);
    if (allowedCats.length > 0 && !allowedCats.some(c => catSet.has(c))) {
      let inclRe = null;
      let exclRe = null;
      try { inclRe = storyRule.titleIncludePattern ? new RegExp(storyRule.titleIncludePattern, 'i') : null; } catch { inclRe = null; }
      try { exclRe = storyRule.titleExcludePattern ? new RegExp(storyRule.titleExcludePattern, 'i') : null; } catch { exclRe = null; }
      const titleMatched = Boolean(inclRe && inclRe.test(textCorpus) && !(exclRe && exclRe.test(textCorpus)));
      if (!titleMatched) return false;
    }
  }
  const guardedCats = specialCategoryGuards[eid];
  if (Array.isArray(guardedCats) && guardedCats.length > 0 && [...catSet].some(c => c && c !== 'talk')) {
    const reqCats = guardedCats.map(c => canonicalCategory(c)).filter(Boolean);
    const hasCatMatch = reqCats.some(c => catSet.has(c));
    const hasTitleMatch = typeof detectTopic === 'function' && detectTopic(textCorpus).includes(eid);
    if (!hasCatMatch && !hasTitleMatch) return false;
  }
  return true;
}

function observationAgeBucket(publishedOn, observedAt) {
  if (!publishedOn || !observedAt) return 'all';
  const pMs = Date.parse(publishedOn + 'T00:00:00Z');
  const oMs = Date.parse(observedAt);
  if (!Number.isFinite(pMs) || !Number.isFinite(oMs)) return 'all';
  const days = Math.max(0, (oMs - pMs) / DAY_MS);
  if (days < 7) return 'lt7d';
  if (days < 30) return '7to30d';
  return 'ge30d';
}

// Keep unclassified segments in the source timeline, never as a game label.
const isMissingCategory = value => /^(?:미분류|unknown)$/iu.test(String(value).trim());

function buildConciseBroadcastContext({ categories = [], gameChapters = [], changes = [], durationSeconds = null }) {
  const ordered = [];
  for (const ch of gameChapters) {
    const label = categoryDisplayLabel(canonicalCategory(ch.category || ch.title || ''));
    if (label && label !== '소통' && !ordered.includes(label)) ordered.push(label);
  }
  for (const change of changes) {
    if (isMissingCategory(change.category)) continue;
    const label = categoryDisplayLabel(canonicalCategory(change.category || ''));
    if (label && label !== '소통' && !ordered.includes(label)) ordered.push(label);
  }
  for (const c of categories) {
    const label = categoryDisplayLabel(c);
    if (label && label !== '소통' && !ordered.includes(label)) ordered.push(label);
  }
  if (!ordered.length && categories.includes('talk')) ordered.push('소통');
  const dur = formatDurationPhrase(durationSeconds);
  const head = ordered.slice(0, 3).join(' · ');
  const tail = ordered.length > 3 ? ` 외 ${ordered.length - 3}개 구성` : '';
  if (head && dur) return `${head}${tail} · ${dur} 방송`;
  if (head) return `${head}${tail} 진행`;
  if (dur) return `${dur} 방송 다시보기`;
  return '';
}

function isPublicOriginUrl(url) {
  return isAllowedPublicUrl(url);
}

const PUBLIC_CDN_THUMB_RE = /^https:\/\/(?:(?:i|img)\d*\.ytimg\.com|(?:[a-z0-9-]+\.)*pstatic\.net|livecloud-thumb\.akamaized\.net)\//i;
const LOCAL_ARTWORK_THUMB_RE = /^\.\.\/(?:images|assets)\/[\w.-]+\.(?:avif|gif|jpg|jpeg|png|webp|svg)$/i;
const VALID_THUMB_ORIGINS = new Set(['user_custom', 'chzzk_original', 'youtube_replay', 'youtube_edit', 'game_artwork']);

function normalizeThumbUrl(url) {
  if (typeof url !== 'string') return '';
  if (/^https:\/\/livecloud-thumb\.akamaized\.net\//i.test(url)) {
    return url.replace(/\{type\}|%7Btype%7D/gi, '480');
  }
  return url;
}

function isYoutubeThumbHost(url = '') {
  try {
    return /^(?:(?:i|img)\d*\.ytimg\.com)$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function inferThumbOrigin({ origin = '', localPath = '', sourceUrl = '', sourceIds = [] } = {}) {
  if (origin && VALID_THUMB_ORIGINS.has(origin)) return origin;
  if (localPath) {
    if (localPath.startsWith('../assets/') || localPath.startsWith('../images/')) {
      return (sourceIds || []).some(s => String(s).startsWith('studio:')) ? 'user_custom' : 'game_artwork';
    }
    return 'game_artwork';
  }
  if (sourceUrl) {
    if (isYoutubeThumbHost(sourceUrl)) {
      return (sourceIds || []).some(s => String(s).startsWith('youtube-replay:')) ? 'youtube_replay' : 'youtube_edit';
    }
    if (PUBLIC_CDN_THUMB_RE.test(sourceUrl)) return 'chzzk_original';
  }
  return '';
}

function sanitizeThumbnail(thumbnail, fallbackUrl, originalVodId, fallbackMeta = null) {
  if (thumbnail && typeof thumbnail === 'object') {
    const localPath = typeof thumbnail.localPath === 'string' && LOCAL_ARTWORK_THUMB_RE.test(thumbnail.localPath) ? thumbnail.localPath : null;
    const url = normalizeThumbUrl(thumbnail.sourceUrl || thumbnail.url || '');
    const srcIds = Array.isArray(thumbnail.sourceIds) ? thumbnail.sourceIds : [];
    const origin = inferThumbOrigin({ origin: thumbnail.origin, localPath, sourceUrl: url, sourceIds: srcIds });
    const allowVodId = !origin || origin === 'chzzk_original' || origin === 'user_custom';
    const safeVodId = allowVodId ? String(thumbnail.originalVodId || originalVodId || '') : '';
    const srcVideoId = thumbnail.sourceVideoId ? String(thumbnail.sourceVideoId) : '';
    if (localPath) {
      return {
        ...(thumbnail.highlightId ? { highlightId: thumbnail.highlightId } : {}),
        ...(origin ? { origin } : {}),
        ...(thumbnail.rightsStatus ? { rightsStatus: thumbnail.rightsStatus } : { rightsStatus: 'public-cdn' }),
        ...(thumbnail.localReadback === true ? { localReadback: true } : {}),
        ...(thumbnail.sha256 ? { sha256: thumbnail.sha256 } : {}),
        ...(safeVodId ? { originalVodId: safeVodId } : {}),
        ...(srcVideoId ? { sourceVideoId: srcVideoId } : {}),
        ...(Number.isFinite(thumbnail.timestampSeconds) ? { timestampSeconds: thumbnail.timestampSeconds } : {}),
        ...(thumbnail.displayCrop ? { displayCrop: thumbnail.displayCrop } : {}),
        localPath,
        ...(typeof url === 'string' && url.startsWith('https://') ? { sourceUrl: url } : {}),
        sourceIds: srcIds
      };
    }
    if (typeof url === 'string' && url.startsWith('https://')) {
      const hasProvenance = /^[a-f0-9]{64}$/i.test(thumbnail.sha256 || '') && safeVodId && Number.isFinite(thumbnail.timestampSeconds);
      if (hasProvenance || PUBLIC_CDN_THUMB_RE.test(url)) {
        return {
          ...(thumbnail.highlightId ? { highlightId: thumbnail.highlightId } : {}),
          ...(origin ? { origin } : {}),
          ...(thumbnail.rightsStatus ? { rightsStatus: thumbnail.rightsStatus } : { rightsStatus: 'public-cdn' }),
          ...(thumbnail.localReadback === true ? { localReadback: true } : {}),
          ...(thumbnail.sha256 ? { sha256: thumbnail.sha256 } : {}),
          ...(safeVodId ? { originalVodId: safeVodId } : {}),
          ...(srcVideoId ? { sourceVideoId: srcVideoId } : {}),
          ...(Number.isFinite(thumbnail.timestampSeconds) ? { timestampSeconds: thumbnail.timestampSeconds } : {}),
          ...(thumbnail.displayCrop ? { displayCrop: thumbnail.displayCrop } : {}),
          sourceUrl: url,
          sourceIds: srcIds
        };
      }
    }
  }
  const cleanFallback = normalizeThumbUrl(fallbackUrl);
  const fbOrigin = fallbackMeta?.origin || inferThumbOrigin({
    localPath: LOCAL_ARTWORK_THUMB_RE.test(cleanFallback) ? cleanFallback : '',
    sourceUrl: cleanFallback,
    sourceIds: fallbackMeta?.sourceIds || [],
  });
  const attachVodId = fbOrigin === 'chzzk_original' || fbOrigin === 'user_custom';
  if (typeof cleanFallback === 'string' && LOCAL_ARTWORK_THUMB_RE.test(cleanFallback)) {
    return {
      rightsStatus: 'public-cdn',
      ...(fbOrigin ? { origin: fbOrigin } : {}),
      ...(attachVodId && originalVodId ? { originalVodId: String(originalVodId) } : {}),
      ...(fallbackMeta?.sourceVideoId ? { sourceVideoId: String(fallbackMeta.sourceVideoId) } : {}),
      localPath: cleanFallback,
      sourceIds: Array.isArray(fallbackMeta?.sourceIds) ? fallbackMeta.sourceIds : []
    };
  }
  if (typeof cleanFallback === 'string' && PUBLIC_CDN_THUMB_RE.test(cleanFallback)) {
    return {
      rightsStatus: 'public-cdn',
      ...(fbOrigin ? { origin: fbOrigin } : {}),
      ...(attachVodId && originalVodId ? { originalVodId: String(originalVodId) } : {}),
      ...(fallbackMeta?.sourceVideoId ? { sourceVideoId: String(fallbackMeta.sourceVideoId) } : {}),
      sourceUrl: cleanFallback,
      sourceIds: Array.isArray(fallbackMeta?.sourceIds) ? fallbackMeta.sourceIds : []
    };
  }
  return null;
}

function isShortYoutubeVideo(v) {
  return Boolean(
    v &&
    v.platform === 'youtube' &&
    (v.videoKind === 'youtube_short' || v.isShort || /\/shorts\//i.test(String(v.url || '')))
  );
}

function isFullReplayVideo(v) {
  if (!v) return false;
  if (v.videoKind === 'youtube_full_replay') return true;
  const rels = Array.isArray(v.relations) ? v.relations : [];
  return rels.some(r => r.relation === 'broadcast_replay') && !rels.some(r => r.relation === 'broadcast_edit');
}

function hasMultiDateReplayTitle(title) {
  return /20\d{2}[./-]\d{1,2}[./-]\d{1,2}\s*[+,&~]\s*\d{1,2}\b/.test(String(title || ''));
}

function isCombinedMultiDayReplay(v) {
  if (!isFullReplayVideo(v)) return false;
  const replayDatesCount = (v.relations || []).filter(r => r.relation === 'broadcast_replay').length;
  return replayDatesCount > 1 || hasMultiDateReplayTitle(v.title);
}

function conciseSceneHook(text, maxLen = 86) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length <= maxLen) return clean;
  const firstSentence = clean.match(/^[^.!?。]+[.!?。]?/)?.[0]?.trim() || '';
  if (firstSentence.length >= 12 && firstSentence.length <= maxLen) return firstSentence;
  const cut = clean.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxLen * 0.55) ? cut.slice(0, lastSpace) : cut).trimEnd() + '…';
}

function sanitizeSourceSpans(rawSpans, offsetSeconds, endSeconds) {
  const cleanSpans = [];
  if (Array.isArray(rawSpans)) {
    for (let i = 0; i < rawSpans.length; i += 1) {
      const sp = rawSpans[i];
      if (!sp || typeof sp !== 'object' || Array.isArray(sp)) continue;
      const clean = {};
      if (Number.isInteger(sp.span_index)) clean.span_index = sp.span_index;
      for (const key of ['start_sec', 'end_sec', 'duration_sec', 'startSeconds', 'endSeconds']) {
        if (Number.isFinite(sp[key])) clean[key] = sp[key];
      }
      if (Object.keys(clean).length) cleanSpans.push(clean);
    }
  }
  if (!cleanSpans.length) {
    cleanSpans.push({
      startSeconds: offsetSeconds,
      endSeconds: Number.isFinite(endSeconds) ? endSeconds : offsetSeconds + 30
    });
  }
  return cleanSpans;
}

function sanitizeScenes(rawScenes, defaultVodId, publicSources, fallbackThumbUrl = null, { withdrawnKeys = null, withdrawnUrls = null, publicSummaryVodNos = null } = {}) {
  if (!Array.isArray(rawScenes)) return [];
  const out = [];
  for (const scene of rawScenes) {
    if (!scene?.id || !isPublicScene(scene, { withdrawnKeys, withdrawnUrls })) continue;
    const vodId = String(scene.originalVodId || defaultVodId || '');
    if (vodId && withdrawnKeys?.has(vodId.startsWith('youtube:') ? vodId : 'chzzk:' + vodId)) continue;
    if ((String(scene.id).startsWith('highlight-') || String(scene.id).startsWith('loki:')) && publicSummaryVodNos && vodId && !publicSummaryVodNos.has(vodId)) {
      continue;
    }
    const offsetSeconds = Number(scene.offsetSeconds);
    const url = isPublicOriginUrl(scene.url)
      ? scene.url
      : (scene.sourcePlatform === 'youtube' && scene.sourceVideoId && Number.isFinite(offsetSeconds) && offsetSeconds >= 0
          ? `https://www.youtube.com/watch?v=${scene.sourceVideoId}&t=${seekSecondInInterval(offsetSeconds)}s`
          : (vodId && !vodId.startsWith('youtube:') && Number.isFinite(offsetSeconds) && offsetSeconds >= 0
              ? `https://chzzk.naver.com/video/${vodId}?currentTime=${seekSecondInInterval(offsetSeconds)}`
              : null));
    if (!url || withdrawnUrls?.has(url) || !Number.isFinite(offsetSeconds) || offsetSeconds < 0) continue;
    const sourceId = scene.sourceIds?.[0] || `scene:${scene.id}`;
    if (!publicSources.has(sourceId)) {
      publicSources.set(sourceId, { id: sourceId, title: scene.title || scene.shortTitle || '방송 장면', url });
    }
    const thumb = sanitizeThumbnail(scene.thumbnail, fallbackThumbUrl, vodId);
    const whyWatch = scene.whyWatch || scene.why ? conciseSceneHook(scene.whyWatch || scene.why) : '';
    out.push({
      id: String(scene.id),
      ...(scene.kind ? { kind: String(scene.kind) } : {}),
      title: String(scene.title || scene.shortTitle || '장면'),
      ...(scene.shortTitle ? { shortTitle: String(scene.shortTitle) } : {}),
      ...(whyWatch ? { whyWatch } : {}),
      url,
      ...(scene.sourcePlatform ? { sourcePlatform: String(scene.sourcePlatform) } : {}),
      ...(scene.sourceVideoId ? { sourceVideoId: String(scene.sourceVideoId) } : {}),
      ...(scene.editUrl && isPublicOriginUrl(scene.editUrl) ? { editUrl: scene.editUrl } : {}),
      ...(scene.editVideoId ? { editVideoId: String(scene.editVideoId) } : {}),
      ...(scene.editTitle ? { editTitle: String(scene.editTitle) } : {}),
      ...(Number.isFinite(scene.editStartSeconds) ? { editStartSeconds: scene.editStartSeconds } : {}),
      ...(Number.isFinite(scene.editEndSeconds) ? { editEndSeconds: scene.editEndSeconds } : {}),
      clock: 'vod',
      matchStatus: 'verified',
      approvalStatus: 'approved',
      originalVodId: vodId,
      offsetSeconds,
      ...(thumb ? { thumbnail: thumb } : {}),
      sourceIds: Array.isArray(scene.sourceIds) && scene.sourceIds.length ? scene.sourceIds : [sourceId],
      source_spans: sanitizeSourceSpans(scene.source_spans, offsetSeconds, scene.endSeconds)
    });
  }
  return out;
}

function sanitizeGameChapters(rawChapters, defaultVodId, publicSources) {
  if (!Array.isArray(rawChapters)) return [];
  const out = [];
  for (const ch of rawChapters) {
    if (!ch || typeof ch !== 'object') continue;
    const vodId = String(ch.originalVodId || defaultVodId || '');
    const startSeconds = Number(ch.startSeconds);
    const endSeconds = Number(ch.endSeconds);
    if (!vodId || !Number.isFinite(startSeconds) || startSeconds < 0 || !Number.isFinite(endSeconds) || endSeconds <= startSeconds) continue;
    const sourceId = ch.sourceId || `chapter:${vodId}:${Math.floor(startSeconds)}`;
    const lokiUrl = `./vods/${vodId}/loki-page.json`;
    if (ch.sourceUrl && isPublicOriginUrl(ch.sourceUrl) && !publicSources.has(sourceId)) {
      publicSources.set(sourceId, { id: sourceId, title: ch.title || ch.category || '게임 구간', url: ch.sourceUrl });
    } else if (!publicSources.has(sourceId)) {
      publicSources.set(sourceId, { id: sourceId, title: ch.title || ch.category || '게임 구간', url: lokiUrl, ...(ch.sourceSha256 ? { sha256: ch.sourceSha256 } : {}) });
    }
    out.push({
      originalVodId: vodId,
      category: canonicalCategory(ch.category || ''),
      title: String(ch.title || ch.category || '게임 구간'),
      clock: 'vod',
      startSeconds: Math.floor(startSeconds),
      endSeconds: Math.floor(endSeconds),
      sourceId
    });
  }
  return out;
}

function sanitizeMetrics(rawSnapshot, publicSources, broadcastId) {
  const out = {};
  const rawMetrics = rawSnapshot?.metrics && typeof rawSnapshot.metrics === 'object' ? rawSnapshot.metrics : {};
  const defaultViewerSourceMeta = {
    'chhez-pool': { title: 'chhez.org', url: 'https://chzzk.naver.com' },
    'cva-live-session': { title: 'CVA CHZZK Live Monitor', url: 'https://chzzk.naver.com' },
    'chzzk:live-detail': { title: 'CHZZK Live Detail', url: 'https://chzzk.naver.com' },
    'chzzk-live-stats': { title: 'CHZZK Live', url: 'https://chzzk.naver.com' },
    imported_live_stats: { title: 'CHZZK Live Stats', url: 'https://chzzk.naver.com' },
  };
  for (const [rawKey, m] of Object.entries(rawMetrics)) {
    if (!m || typeof m !== 'object' || !Number.isFinite(m.value) || m.value < 0) continue;
    const key = rawKey === 'chzzkVodViews' && !rawMetrics.vodViews ? 'vodViews' : rawKey;
    const sourceId = m.sourceId || m.sourceIds?.[0];
    if (sourceId && !publicSources.has(sourceId)) {
      if (isPublicOriginUrl(m.sourceUrl)) {
        publicSources.set(sourceId, { id: sourceId, title: m.provider || key, url: m.sourceUrl });
      } else if (Object.hasOwn(defaultViewerSourceMeta, sourceId)) {
        publicSources.set(sourceId, { id: sourceId, ...defaultViewerSourceMeta[sourceId] });
      }
    }
    // Keep candidate-contract:peakViewers cohort comparisonSignature uniform across
    // CHZZK recorded-session viewer sources while preserving per-broadcast sourceId provenance.
    const isUnifiedPeakContract = key === 'peakViewers'
      && m.platform === 'CHZZK'
      && m.comparisonGroup === 'candidate-contract:peakViewers'
      && m.unit === 'viewers'
      && m.coverage?.scope === 'provider_recorded_session';
    const clean = {
      value: m.value,
      ...(m.zeroConfirmed === true ? { zeroConfirmed: true } : {}),
      ...(m.observedAt ? { observedAt: m.observedAt } : {}),
      ...(m.platform ? { platform: m.platform } : {}),
      ...(isUnifiedPeakContract ? { provider: 'CHZZK Live' } : (m.provider ? { provider: m.provider } : {})),
      ...(m.metricType ? { metricType: m.metricType } : {}),
      ...(m.unit ? { unit: m.unit } : {}),
      ...(m.comparisonGroup ? { comparisonGroup: m.comparisonGroup } : {}),
      ...(m.coverage ? { coverage: m.coverage } : {}),
      ...(Number.isFinite(m.windowSeconds) ? { windowSeconds: m.windowSeconds } : {}),
      ...(Number.isFinite(m.offsetSeconds) ? { offsetSeconds: m.offsetSeconds } : {}),
      ...(m.attribution ? { attribution: m.attribution } : {}),
      ...(m.usedForSelection === true ? { usedForSelection: true } : {}),
      targetId: m.targetId ?? broadcastId,
      ...(sourceId ? { sourceId, sourceIds: Array.isArray(m.sourceIds) ? m.sourceIds : [sourceId] } : {})
    };
    out[key] = clean;
    if (rawKey === 'chzzkVodViews' && key === 'vodViews') {
      out.chzzkVodViews = clean;
    }
  }
  return out;
}

export function periodQueryOptions(params) {
  for (const key of params.keys()) {
    if (!PERIOD_PARAMS.has(key) || params.getAll(key).length !== 1) {
      throw new Error('INVALID_PERIOD_QUERY');
    }
  }
  const from = params.has('from') ? isoDate(params.get('from'), 'FROM') : null;
  const end = params.has('end') ? isoDate(params.get('end'), 'END') : null;
  if (from && end && from > end) throw new Error('INVALID_PERIOD_RANGE');
  let defaultMonths = 3;
  if (params.has('months')) {
    const m = Number(params.get('months'));
    if (!PERIOD_MONTHS.includes(m)) throw new Error('INVALID_PERIOD_MONTHS');
    defaultMonths = m;
  }
  let broadcast = null;
  if (params.has('broadcast')) {
    const raw = String(params.get('broadcast') || '').trim();
    if (!raw || !/^(?:chzzk:[1-9]\d{0,19}|record:[a-z0-9_-]{1,32}:[A-Za-z0-9_-]{1,120})$/.test(raw)) {
      throw new Error('INVALID_PERIOD_BROADCAST');
    }
    broadcast = raw;
  }
  return { from, end, defaultMonths, broadcast };
}

const PERIOD_PAYLOAD_CACHE = new WeakMap();

async function runBatch(db, statements) {
  if (typeof db?.batch === 'function') {
    const out = await db.batch(statements);
    if (Array.isArray(out) && out.length === statements.length) return out;
  }
  return Promise.all(statements.map(stmt => stmt.all()));
}

function isoDateShiftDays(dateStr, deltaDays) {
  if (!dateStr || !/^20\d{2}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
  return new Date(Date.parse(dateStr + 'T00:00:00Z') + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function isoDateShiftMonths(dateStr, deltaMonths) {
  if (!dateStr || !/^20\d{2}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
  return new Date(addMonths(Date.parse(dateStr + 'T00:00:00Z'), deltaMonths)).toISOString().slice(0, 10);
}

async function digestShortHex(input) {
  const bytes = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
}

export async function getPeriodMeta(db, params = new URLSearchParams(), now = Date.now()) {
  const { from: requestedFrom, end: requestedEnd, defaultMonths, broadcast: requestedBroadcast } = periodQueryOptions(params);
  const apiObsCutoffIso = new Date(now - 30 * DAY_MS).toISOString();
  try {
    const row = await db.prepare(
      `SELECT
        (SELECT COUNT(*)||'|'||COALESCE(MAX(local_date),'')||'|'||COALESCE(MIN(local_date),'')||'|'||COALESCE(MAX(ended_ms),0)||'|'||COALESCE(SUM(LENGTH(details_json)),0) FROM broadcast_records WHERE ended_ms<=?) AS re,
        (SELECT COUNT(*)||':'||COALESCE(MAX(updated_at),'')||':'||COALESCE(SUM(LENGTH(score_snapshot_json)),0) FROM dayline_curations WHERE withdrawn=0) AS cur,
        (SELECT COUNT(*)||':'||COALESCE(MAX(updated_at),'') FROM dayline_vodmatch_intervals) AS iv,
        (SELECT COUNT(*)||':'||COALESCE(MAX(updated_at),'') FROM dayline_activities) AS act,
        (SELECT COUNT(*)||':'||COALESCE(MAX(updated_at),'') FROM dayline_activity_memberships) AS mem,
        (SELECT COUNT(*)||':'||COALESCE(MAX(observed_at),'')||':'||COALESCE(SUM(COALESCE(view_count,0)+COALESCE(like_count,0)),0) FROM dayline_video_observations WHERE NOT (source_id LIKE 'yt_api:%' AND observed_at < ?)) AS obs,
        (SELECT COUNT(*)||':'||COALESCE(MAX(rowid),0) FROM dayline_archive_summaries) AS sumr,
        (SELECT COUNT(*)||'|'||COALESCE(MAX(period_end),'')||'|'||COALESCE(MAX(rowid),0) FROM dayline_monthly_reconciliations) AS mr,
        (SELECT COUNT(*)||':'||COALESCE(MAX(published_on),'')||':'||COALESCE(SUM(LENGTH(metadata_json)),0)||':'||COALESCE(SUM(CASE WHEN playback_status='withdrawn' THEN 1 ELSE 0 END),0) FROM dayline_archive_videos) AS vid,
        (SELECT COUNT(*)||':'||COALESCE(MAX(local_date),'') FROM dayline_archive_relations) AS rel,
        COALESCE((SELECT version FROM dayline_archive_state WHERE id=1), 0) AS arch_v,
        COALESCE((SELECT published_version FROM schedule_state WHERE id=1), 0) AS sched_v,
        (SELECT COUNT(*)||':'||COALESCE(MAX(updated_at),'') FROM broadcast_records) AS all_rec,
        (SELECT COUNT(*)||':'||COALESCE(MAX(updated_at),'') FROM dayline_curations) AS all_cur`
    ).bind(now, apiObsCutoffIso).first();
    if (!row) return null;

    const [reCnt = '0', reMaxd = '', reMind = '', reMaxe = '0', reSd = '0'] = String(row.re || '').split('|');
    const [mrCnt = '0', mrMaxp = '', mrMaxr = '0'] = String(row.mr || '').split('|');

    const corpusRevision = `s${row.sched_v ?? 0}-a${row.arch_v ?? 0}-r${row.all_rec || '0:'}-c${row.all_cur || '0:'}`;
    const effectiveEndDate = requestedEnd || [reMaxd, mrMaxp].filter(Boolean).sort().at(-1) || kstToday(now);
    const minFromWindow = requestedFrom
      ? isoDateShiftDays(requestedFrom, -60)
      : isoDateShiftMonths(effectiveEndDate, -15);
    const minFromBroadcasts = reMind ? isoDateShiftDays(reMind, -60) : '';
    const minVideoDate = requestedBroadcast
      ? ([minFromBroadcasts, minFromWindow].filter(Boolean).sort()[0] || minFromWindow)
      : minFromWindow;

    const fpStr = [
      'adaptive-v9',
      `pv${PERIOD_VERSION}`,
      `${reCnt}:${reMaxe}:${reSd}`,
      row.cur || '',
      row.iv || '',
      row.act || '',
      row.mem || '',
      row.obs || '',
      row.sumr || '',
      `${mrCnt}:${mrMaxp}:${mrMaxr}`,
      row.vid || '',
      row.rel || ''
    ].join('|');
    const windowKey = `${requestedFrom || ''}|${effectiveEndDate}|${requestedBroadcast || ''}`;
    const cacheKey = `${windowKey}|${corpusRevision}|${fpStr}`;
    const etagHash = await digestShortHex(cacheKey);
    const etagRaw = `dl-pv${PERIOD_VERSION}-${etagHash}`;
    return {
      requestedFrom,
      requestedEnd,
      requestedBroadcast,
      defaultMonths,
      effectiveEndDate,
      minVideoDate,
      apiObsCutoffIso,
      corpusRevision,
      cacheKey,
      etagRaw,
      etag: `W/"${etagRaw}"`
    };
  } catch {
    return null;
  }
}

export async function publicPeriod(db, params = new URLSearchParams(), now = Date.now(), precomputedMeta = null, options = {}) {
  const channelPack = normalizeChannelPack(options.channelPack || DEFAULT_CHANNEL_PACK);
  const ytVodChId = String(channelPack.streamer.youtubeVodChannelId || '').trim();
  const ytMainChId = String(channelPack.streamer.youtubeChannelId || '').trim();
  const chzzkChId = String(channelPack.streamer.channelId || '').trim();
  const isEligiblePublicReplayVideo = (v) => {
    if (!v || v.playbackStatus === 'members_only' || v.membershipOnly === true) return false;
    if (MEMBERS_ONLY_REPLAY_TITLE_RE.test(v.title || '')) return false;
    const vChId = String(v.channelId || '').trim();
    if (ytVodChId && ytVodChId !== ytMainChId && vChId && vChId !== ytVodChId && vChId !== chzzkChId) return false;
    return true;
  };
  const scoringProfile = normalizeScoringProfile(options.scoringProfile ?? channelPack.scoringProfile ?? channelPack.streamer?.scoringProfile ?? null);
  const packCacheTag = [
    ...(options.requireReplayClock ? ['replay-clock'] : []),
    channelPack.streamer.slug,
    channelPack.streamer.channelId || '',
    scoringProfile.tauHours,
    scoringProfile.shortTauHours,
    scoringProfile.vodTauHours,
    scoringProfile.tMinHours,
    scoringProfile.refHours,
    scoringProfile.maxMaturityCap,
    scoringProfile.priorK,
    scoringProfile.vodPriorK,
    scoringProfile.maxBoostRatio,
    scoringProfile.tailWeight,
    scoringProfile.keyQuotaRatio,
    scoringProfile.megaQuotaRatio,
    scoringProfile.hitQuotaRatio,
    scoringProfile.durationVsViewWeight,
    scoringProfile.targetAnnualKeyCount,
    scoringProfile.madFloor,
  ].join(':');
  const aliasEngine = createCategoryAliasEngine(channelPack);
  const {
    canonicalCategory,
    detectTextCategories,
    parseTimestampChapters,
    extractTimestampChapterCategories,
    filterEffectiveBroadcastChanges,
    buildBroadcastContentSegments,
    cleanSegmentClauseText,
    splitTopLevelClauses,
    isScheduleAnnouncementOnlyText,
    REJECTED_FALSE_EDIT_RELATIONS,
    INFERRED_EPISODE_VOD_TARGETS,
    INFERRED_PRECATALOG_REPLAY_TARGETS,
    EXPLICIT_EDIT_CATEGORIES,
    EXCLUDED_EDIT_CATEGORIES,
    EXPLICIT_EDIT_COLLAB_TOPICS,
    EXCLUDED_EDIT_COLLAB_TOPICS
  } = aliasEngine;
  const replayTitleRegexes = compileRegexList(channelPack.streamer.replayChannelTitlePatterns || []);
  const specialCategoryGuards = channelPack.taxonomy.specialEventCategoryGuards || {};
  const lolTournamentEventSet = new Set(channelPack.taxonomy.lolTournamentEvents || []);
  const { from: requestedFrom, end: requestedEnd, defaultMonths, broadcast: requestedBroadcast } = periodQueryOptions(params);
  const fpInfo = precomputedMeta || await getPeriodMeta(db, params, now);
  const cacheKeyWithPack = fpInfo ? `${fpInfo.cacheKey}|pack:${packCacheTag}` : '';
  let dbCache = PERIOD_PAYLOAD_CACHE.get(db);
  if (fpInfo && dbCache?.has(cacheKeyWithPack)) {
    const cached = dbCache.get(cacheKeyWithPack);
    dbCache.delete(cacheKeyWithPack);
    dbCache.set(cacheKeyWithPack, cached);
    return { ...cached, defaultMonths, generatedAt: new Date(now).toISOString() };
  }

  const defaultMinDate = requestedFrom
    ? isoDateShiftDays(requestedFrom, -60)
    : isoDateShiftMonths(requestedEnd || kstToday(now), -15);
  const minVideoDate = fpInfo?.minVideoDate || defaultMinDate;
  const apiObsCutoffIso = fpInfo?.apiObsCutoffIso || new Date(now - 30 * DAY_MS).toISOString();
  const broadcastStmt = db.prepare(
    `SELECT source,record_id AS id,local_date AS date,start_at AS startAt,end_at AS endAt,title,category,
      visual_json AS visualJson,details_json AS detailsJson
     FROM broadcast_records
     WHERE ended_ms<=?
       AND COALESCE(json_extract(details_json,'$.withdrawn'),0)<>1
       AND NOT EXISTS (
         SELECT 1 FROM dayline_curations dcw
         WHERE dcw.withdrawn=1
           AND dcw.broadcast_key IN (
             'chzzk:'||broadcast_records.record_id,
             'record:'||broadcast_records.source||':'||broadcast_records.record_id,
             COALESCE(json_extract(broadcast_records.details_json,'$.broadcastId'),'')
           )
       )
     ORDER BY start_at,record_id`
  ).bind(now);
  const dataStatements = [
    broadcastStmt,
    db.prepare(`SELECT platform,video_id,channel_id,title,published_on,metadata_json,search_text,search_fields_json,video_kind,playback_status,match_status
      FROM dayline_archive_videos
      WHERE (
        published_on IS NULL OR published_on >= ?
        OR video_kind NOT IN ('youtube_full_replay', 'unknown')
        OR playback_status = 'withdrawn'
        OR EXISTS (SELECT 1 FROM dayline_archive_relations r WHERE r.platform=dayline_archive_videos.platform AND r.video_id=dayline_archive_videos.video_id AND r.local_date >= ?)
        OR EXISTS (SELECT 1 FROM dayline_vodmatch_intervals v WHERE v.edit_platform=dayline_archive_videos.platform AND v.edit_video_id=dayline_archive_videos.video_id AND v.status='verified')
        OR EXISTS (SELECT 1 FROM dayline_vodmatch_intervals v WHERE v.source_platform=dayline_archive_videos.platform AND v.source_video_id=dayline_archive_videos.video_id AND v.status='verified')
      )`).bind(minVideoDate, minVideoDate),
    db.prepare(`SELECT platform,video_id,local_date,relation,source_url,evidence FROM dayline_archive_relations
      WHERE local_date >= ? OR relation <> 'broadcast_replay'
      ORDER BY local_date,relation`).bind(minVideoDate),
    db.prepare(`SELECT video_no,title,broadcast_date,metadata_json FROM dayline_archive_summaries
      WHERE json_type(metadata_json,'$.lokiVersionCode')='integer'
        AND json_extract(metadata_json,'$.lokiVersionCode')>=${MIN_LOKI_VERSION_CODE}
        AND COALESCE(json_extract(metadata_json,'$.withdrawn'), 0) <> 1`),
    db.prepare(`SELECT interval_id,edit_platform,edit_video_id,source_platform,source_video_id,broadcast_id,source_id,
      reference_asset_id,edit_start_sec,edit_end_sec,source_start_sec,source_end_sec,attribution_tier,assembly_revision
      FROM dayline_vodmatch_intervals WHERE status='verified' AND attribution_tier<>'held_media_mismatch' ORDER BY edit_video_id,edit_start_sec`),
    db.prepare(`SELECT activity_id,title,activity_type,official_ranges_json,aliases_json,summary,source_ids_json
      FROM dayline_activities WHERE withdrawn=0 ORDER BY activity_id`),
    db.prepare(`SELECT m.activity_id,m.broadcast_key,m.local_date,m.participation_role,m.is_actual_participation,m.evidence
      FROM dayline_activity_memberships m
      JOIN dayline_activities a ON a.activity_id=m.activity_id
      WHERE a.withdrawn=0 ORDER BY m.local_date,m.broadcast_key`),
    db.prepare(`SELECT broadcast_key,is_key,curation_source,role_label,display_title,what_happened,why_watch,
      scenes_json,game_chapters_json,score_snapshot_json,manager_locked,updated_at FROM dayline_curations WHERE withdrawn=0`),
    db.prepare(`SELECT period_end,month,cursor_complete,inventory_complete,reconciliation_json
      FROM dayline_monthly_reconciliations ORDER BY period_end DESC, month ASC`),
    db.prepare(`SELECT o.platform,o.video_id,o.observed_at,o.source_id,o.view_count,
      COALESCE(o.like_count, (
        SELECT l.like_count FROM dayline_video_observations l
        WHERE l.platform=o.platform AND l.video_id=o.video_id AND l.like_count IS NOT NULL
          AND NOT (l.source_id LIKE 'yt_api:%' AND l.observed_at < ?)
        ORDER BY l.observed_at DESC LIMIT 1
      )) AS like_count,
      o.comment_count
      FROM (
        SELECT platform,video_id,observed_at,source_id,view_count,like_count,comment_count,
          ROW_NUMBER() OVER (
            PARTITION BY platform,video_id
            ORDER BY
              (CASE WHEN COALESCE(view_count, 0) > 0 THEN 1 ELSE 0 END) DESC,
              observed_at DESC,
              ((CASE WHEN view_count IS NOT NULL THEN 1 ELSE 0 END) +
               (CASE WHEN like_count IS NOT NULL THEN 1 ELSE 0 END) +
               (CASE WHEN comment_count IS NOT NULL THEN 1 ELSE 0 END)) DESC,
              source_id ASC
          ) AS rn
        FROM dayline_video_observations
        WHERE NOT (source_id LIKE 'yt_api:%' AND observed_at < ?)
      ) o WHERE o.rn = 1`).bind(apiObsCutoffIso, apiObsCutoffIso)
  ];
  const [
    [
      recordsRes,
      videosRes,
      relationsRes,
      summariesRes,
      intervalsRes,
      activitiesRes,
      membershipsRes,
      curationsRes,
      reconciliationsRes,
      observationsRes
    ],
    corpusRevision,
    artworkRes
  ] = await Promise.all([
    runBatch(db, dataStatements),
    fpInfo ? Promise.resolve(fpInfo.corpusRevision) : computeCorpusRevision(db),
    db.prepare('SELECT game_key, game_name, image_id FROM schedule_game_artwork ORDER BY game_key').all().catch(() => ({ results: [] }))
  ]);

  const artworkByKey = new Map();
  const normArtKey = (v) => String(v || '').normalize('NFKC').trim().toLowerCase().replace(/[\s_]+/gu, '');
  for (const row of artworkRes?.results || []) {
    const imgId = String(row?.image_id || '').trim();
    if (!/^[\w.-]+\.(?:avif|gif|jpg|jpeg|png|webp|svg)$/i.test(imgId)) continue;
    if (typeof options?.hasImageFile === 'function' && !options.hasImageFile(imgId)) continue;
    const relImg = `../images/${imgId}`;
    for (const rawK of [row.game_key, row.game_name]) {
      const exact = String(rawK || '').trim().toLowerCase();
      const norm = normArtKey(rawK);
      if (exact && !artworkByKey.has(exact)) artworkByKey.set(exact, relImg);
      if (norm && !artworkByKey.has(norm)) artworkByKey.set(norm, relImg);
    }
  }
  const findArtworkThumb = (candidates) => {
    for (const raw of candidates) {
      if (!raw || typeof raw !== 'string') continue;
      const exact = raw.trim().toLowerCase();
      if (artworkByKey.has(exact)) return artworkByKey.get(exact);
      const norm = normArtKey(raw);
      if (artworkByKey.has(norm)) return artworkByKey.get(norm);
    }
    for (const raw of candidates) {
      if (!raw || typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (/^(?:미분류|unknown|애니메이션|토크|소통|talk|etc|기타|종합 게임)$/iu.test(trimmed)) continue;
      const vis = builtinVisualFor({ category: trimmed });
      const imgName = vis?.key && BUILTIN_VIEWER_CONTENT?.[vis.key]?.image;
      if (
        typeof imgName === 'string'
        && /\.(?:webp|png|jpe?g)$/i.test(imgName)
        && !/sticker|hero|app-\d+|cva-logo/i.test(imgName)
        && !['talk', 'eva'].includes(vis.key)
      ) {
        return `../assets/${imgName}`;
      }
    }
    return null;
  };

  const publicSources = new Map();

  // Index latest observation per video
  const latestObsByVideo = new Map();
  for (const obs of observationsRes.results) {
    const key = obs.platform + ':' + obs.video_id;
    if (!latestObsByVideo.has(key)) latestObsByVideo.set(key, obs);
  }

  // Index relations per video (excluding known false VTT/date relations such as non-server games during Bongfarm)
  const relationsByVideo = new Map();
  for (const rel of relationsRes.results) {
    if (
      rel.platform === 'youtube' &&
      rel.relation === 'broadcast_edit' &&
      (REJECTED_FALSE_EDIT_RELATIONS[rel.video_id] || []).includes(rel.local_date)
    ) {
      continue;
    }
    const key = rel.platform + ':' + rel.video_id;
    if (!relationsByVideo.has(key)) relationsByVideo.set(key, []);
    relationsByVideo.get(key).push({
      date: rel.local_date,
      relation: rel.relation,
      sourceUrl: rel.source_url,
      evidence: rel.evidence
    });
  }

  // Index videos (separating withdrawn rows to prevent any link/interval fallback leak)
  const videosByKey = new Map();
  const videosByUrl = new Map();
  const videosByStartMs = new Map();
  const withdrawnKeys = new Set();
  const withdrawnUrls = new Set();
  for (const row of videosRes.results) {
    const key = row.platform + ':' + row.video_id;
    const meta = safeJsonParse(row.metadata_json, {});
    const defaultUrl = row.platform === 'youtube' ? 'https://www.youtube.com/watch?v=' + row.video_id : 'https://chzzk.naver.com/video/' + row.video_id;
    const rowUrl = meta.url || defaultUrl;
    if (row.playback_status === 'withdrawn' || meta.playbackStatus === 'withdrawn' || meta.withdrawn === true || meta.withdrawn === 1) {
      withdrawnKeys.add(key);
      withdrawnUrls.add(defaultUrl);
      if (rowUrl) withdrawnUrls.add(rowUrl);
      continue;
    }
    const { searchText } = meta;
    const safeMeta = sanitizePublicVideoMetadata(meta);
    const sFields = safeJsonParse(row.search_fields_json, safeMeta.searchFields || ['videoId', 'title']);
    const allowTopicSearchText = Array.isArray(sFields) && sFields.some(f => f === 'description' || f === 'summary' || f === 'topic');
    const rawVideoKind = safeMeta.videoKind || row.video_kind || 'unknown';
    const isVodChannelReplay = Boolean(
      row.platform === 'youtube' &&
      channelPack.streamer.youtubeVodChannelId &&
      row.channel_id === channelPack.streamer.youtubeVodChannelId &&
      !safeMeta.isShort &&
      !/\/shorts\//i.test(rowUrl) &&
      (safeMeta.durationSeconds == null || Number(safeMeta.durationSeconds) >= 1200)
    );
    const resolvedVideoKind = (rawVideoKind === 'unknown' && isVodChannelReplay)
      ? 'youtube_full_replay'
      : rawVideoKind;
    const topicText = [row.title, safeMeta.topicHint || '', allowTopicSearchText ? (row.search_text || searchText || '') : ''].filter(Boolean).join(' ');
    const titleActivityIds = detectTopicActivityIds(row.title, activitiesRes.results);
    const dynamicExplicitCats = Array.isArray(safeMeta.explicitCategories) && safeMeta.explicitCategories.length ? safeMeta.explicitCategories : null;
    const explicitEditCats = Object.hasOwn(EXPLICIT_EDIT_CATEGORIES, row.video_id) ? EXPLICIT_EDIT_CATEGORIES[row.video_id] : dynamicExplicitCats;
    const titleCategories = explicitEditCats ? [...explicitEditCats] : detectTextCategories(row.title);
    const isWeeklyHighlight = /하이라이트|핫클립/.test(row.title || '');
    const isFullReplayRow = isFullReplayVideo({
      videoKind: resolvedVideoKind,
      relations: relationsByVideo.get(key) || []
    }) || replayTitleRegexes.some(re => re.test(row.title || ''));
    const topicActivityIds = (isWeeklyHighlight || isFullReplayRow) ? titleActivityIds : detectTopicActivityIds(topicText, activitiesRes.results);
    const rawTopicCategories = explicitEditCats
      ? [...explicitEditCats]
      : ((isWeeklyHighlight || isFullReplayRow || resolvedVideoKind === 'youtube_edit') ? titleCategories : detectTextCategories(topicText));
    const excludedEditCats = [
      ...(Array.isArray(EXCLUDED_EDIT_CATEGORIES[row.video_id]) ? EXCLUDED_EDIT_CATEGORIES[row.video_id] : []),
      ...(Array.isArray(safeMeta.excludedCategories) ? safeMeta.excludedCategories : [])
    ];
    const topicCategories = excludedEditCats.length
      ? rawTopicCategories.filter(c => !excludedEditCats.includes(c))
      : rawTopicCategories;
    const rawPlaybackStatus = safeMeta.playbackStatus || row.playback_status || 'unverified';
    const latestObs = latestObsByVideo.get(key);
    const effectivePlaybackStatus = (
      rawPlaybackStatus === 'unverified' &&
      row.platform === 'youtube' &&
      latestObs?.view_count != null &&
      Boolean(safeMeta.thumbnailUrl)
    ) ? 'playable' : rawPlaybackStatus;
    const video = {
      key,
      ...safeMeta,
      platform: row.platform,
      videoId: row.video_id,
      channelId: row.channel_id,
      title: row.title,
      url: rowUrl,
      thumbnailUrl: safeMeta.thumbnailUrl ?? null,
      durationSeconds: safeMeta.durationSeconds ?? null,
      publishedOn: row.published_on ?? safeMeta.publishedOn ?? null,
      publishedAt: safeMeta.publishedAt ?? null,
      broadcastStartAt: safeMeta.broadcastStartAt ?? null,
      videoKind: resolvedVideoKind,
      playbackStatus: effectivePlaybackStatus,
      matchStatus: safeMeta.matchStatus || row.match_status || 'unmatched',
      ...(safeMeta.curation && typeof safeMeta.curation === 'object' ? { _contentCuration: safeMeta.curation } : {}),
      relations: relationsByVideo.get(key) || [],
      ...(typeof safeMeta.topicHint === 'string' && safeMeta.topicHint.trim() ? { topicHint: safeMeta.topicHint.trim() } : {}),
      ...(explicitEditCats ? { _explicitCategories: explicitEditCats } : {}),
      ...(excludedEditCats.length ? { _excludedCategories: excludedEditCats } : {}),
      ...(Array.isArray(safeMeta.explicitActivityIds) && safeMeta.explicitActivityIds.length ? { _explicitActivityIds: safeMeta.explicitActivityIds.filter(Boolean) } : {}),
      ...(Array.isArray(safeMeta.excludedActivityIds) && safeMeta.excludedActivityIds.length ? { _excludedActivityIds: safeMeta.excludedActivityIds.filter(Boolean) } : {}),
      _titleActivityIds: titleActivityIds,
      _titleCategories: titleCategories,
      _topicActivityIds: topicActivityIds,
      _topicCategories: topicCategories,
      _rawChapterText: [safeMeta.description, row.search_text, searchText].filter(Boolean).join('\n')
    };
    videosByKey.set(key, video);
    videosByUrl.set(video.url, video);
    const startMs = video.broadcastStartAt ? Date.parse(video.broadcastStartAt) : NaN;
    if (Number.isFinite(startMs)) {
      if (!videosByStartMs.has(startMs)) videosByStartMs.set(startMs, []);
      videosByStartMs.get(startMs).push(video);
    }
  }

  // Index summaries (excluding summaries for withdrawn CHZZK VODs)
  const summariesByNo = new Map();
  for (const row of summariesRes.results) {
    if (withdrawnKeys.has('chzzk:' + row.video_no)) continue;
    const meta = safeJsonParse(row.metadata_json, {});
    const { searchText, searchTextSha256, ...safeSummary } = meta;
    summariesByNo.set(row.video_no, {
      videoNo: row.video_no,
      title: row.title,
      broadcastDate: row.broadcast_date ?? safeSummary.broadcastDate ?? null,
      url: safeSummary.url || `./vods/${row.video_no}/report`,
      lokiVersion: safeSummary.lokiVersion || null
    });
  }
  const publicSummaryVodNos = new Set(summariesByNo.keys());

  // Index curations
  const curationsByKey = new Map();
  for (const row of curationsRes.results) {
    let rawScoreSnapshot = safeJsonParse(row.score_snapshot_json, {});
    if (
      rawScoreSnapshot
      && rawScoreSnapshot.formulaVersion === 'cva-dayline-open-tail-v1'
      && rawScoreSnapshot.components
      && typeof rawScoreSnapshot.components === 'object'
      && rawScoreSnapshot.components.zVod == null
      && rawScoreSnapshot.components.zLive == null
      && !(Number(rawScoreSnapshot.components.bonusZ) > 0)
      && !Number.isFinite(rawScoreSnapshot.tier1MomentScore)
    ) {
      rawScoreSnapshot = { ...rawScoreSnapshot, value: null };
    }
    curationsByKey.set(row.broadcast_key, {
      broadcastKey: row.broadcast_key,
      isKey: row.is_key === 1,
      curationSource: row.curation_source,
      roleLabel: row.role_label || '',
      displayTitle: row.display_title || '',
      whatHappened: row.what_happened || '',
      whyWatch: row.why_watch || '',
      scenes: safeJsonParse(row.scenes_json, []),
      gameChapters: safeJsonParse(row.game_chapters_json, []),
      scoreSnapshot: rawScoreSnapshot,
      managerLocked: row.manager_locked === 1,
      updatedAt: row.updated_at || ''
    });
  }

  // Index activity memberships by broadcast_key and by activity_id
  const officialRangesByActivityId = new Map();
  for (const actRow of activitiesRes.results || []) {
    const parsedRanges = safeJsonParse(actRow.official_ranges_json, []);
    if (Array.isArray(parsedRanges) && parsedRanges.length) {
      const validRanges = parsedRanges.filter(
        (r) => r && /^\d{4}-\d{2}-\d{2}$/.test(String(r.startDate || '')) && /^\d{4}-\d{2}-\d{2}$/.test(String(r.endDate || '')),
      );
      if (validRanges.length) officialRangesByActivityId.set(actRow.activity_id, validRanges);
    }
  }
  const membershipsByBroadcastKey = new Map();
  const membershipsByActivityId = new Map();
  for (const row of membershipsRes.results) {
    if (!membershipsByBroadcastKey.has(row.broadcast_key)) membershipsByBroadcastKey.set(row.broadcast_key, []);
    membershipsByBroadcastKey.get(row.broadcast_key).push(row);
    if (!membershipsByActivityId.has(row.activity_id)) membershipsByActivityId.set(row.activity_id, []);
    membershipsByActivityId.get(row.activity_id).push(row);
  }

  // Project broadcasts & coalesce mid-stream restart splits before date indexing
  const projected = coalesceRestartSplitProjectedRecords(
    projectBroadcastRecords(recordsRes.results.map(({ visualJson, detailsJson, ...record }) =>
      ({ ...record, ...safeJsonParse(detailsJson, {}), visual: safeJsonParse(visualJson, {}) })))
  );
  const projectedByDate = new Map();
  for (const r of projected) {
    if (!projectedByDate.has(r.date)) projectedByDate.set(r.date, []);
    projectedByDate.get(r.date).push(r);
  }

  // Identify CHZZK VODs already paired by exact start or explicit record link so
  // minute-rounded (:00) manual records can bind unambiguous <=60s official VODs.
  const claimedChzzkKeys = new Set();
  for (const record of projected) {
    for (const ms of record.mergedStartMsList || [Date.parse(record.startAt)]) {
      for (const v of videosByStartMs.get(ms) || []) {
        if (v.platform === 'chzzk') claimedChzzkKeys.add(v.key);
      }
    }
    for (const link of record.links || []) {
      if (!link || link.relation === 'upload') continue;
      const v = videosByUrl.get(link.url);
      if (v && v.platform === 'chzzk') claimedChzzkKeys.add(v.key);
    }
  }
  const minuteAlignedChzzkByRecord = new Map();
  const projectedStartMsList = projected.map(r => Date.parse(r.startAt)).filter(Number.isFinite);
  for (const record of projected) {
    if (record.source !== 'manual' || record.broadcastId) continue;
    if (!/:00(?:\.000)?(?:Z|[+-]\d{2}:\d{2})$/.test(String(record.startAt || ''))) continue;
    const hasExplicitChzzk = (record.links || []).some(l => l && l.relation !== 'upload' && chzzkVodIdFromUrl(l.url));
    if (hasExplicitChzzk) continue;
    const startMs = Date.parse(record.startAt);
    if (!Number.isFinite(startMs)) continue;
    if ((videosByStartMs.get(startMs) || []).some(v => v.platform === 'chzzk')) continue;
    const candidates = [];
    for (const v of videosByKey.values()) {
      if (v.platform !== 'chzzk' || claimedChzzkKeys.has(v.key)) continue;
      if (!(v.broadcastDates || []).includes(record.date)) continue;
      const vStartMs = v.broadcastStartAt ? Date.parse(v.broadcastStartAt) : NaN;
      if (!Number.isFinite(vStartMs) || Math.abs(vStartMs - startMs) > 60_000) continue;
      const nearOtherRecord = projectedStartMsList.some(otherMs => otherMs !== startMs && Math.abs(otherMs - vStartMs) <= 300_000);
      if (!nearOtherRecord) candidates.push({ v, diff: Math.abs(vStartMs - startMs) });
    }
    if (candidates.length === 1) {
      minuteAlignedChzzkByRecord.set(`record:${record.source}:${record.id}`, candidates[0].v);
      claimedChzzkKeys.add(candidates[0].v.key);
    }
  }

  // Index record-to-CHZZK-VOD lookup for safe in-memory episode/compilation linking (no fabricated clocks)
  const recordInfoByChzzkVod = new Map();
  const recordInfoByKey = new Map();
  const projectedDates = projected.map(r => r.date).filter(Boolean).sort();
  const catalogMinDate = projectedDates[0] || '2025-12-03';
  const prePlayExploreVodIds = new Set(
    Array.isArray(channelPack.curation?.prePlayExploreVodIds)
      ? channelPack.curation.prePlayExploreVodIds.map(v => String(v || '').trim()).filter(Boolean)
      : []
  );
  const explicitVodCategories = channelPack.curation?.explicitVodCategories || {};
  const recordHasPrePlayExploreVod = rec => {
    if (!prePlayExploreVodIds.size || !rec) return false;
    const bid = String(rec.broadcastId || '');
    if (bid.startsWith('chzzk:') && prePlayExploreVodIds.has(bid.slice(6))) return true;
    return (rec.links || []).some(l => {
      const vid = chzzkVodIdFromUrl(l?.url);
      return vid ? prePlayExploreVodIds.has(vid) : false;
    });
  };
  for (const rec of projected) {
    const rKey = `record:${rec.source}:${rec.id}`;
    const rInfo = { rec, recordKey: rKey, date: rec.date, isPrePlayExplore: recordHasPrePlayExploreVod(rec) };
    for (const rk of rec.mergedRecordKeys || [rKey]) {
      if (rk.startsWith('record:')) recordInfoByKey.set(rk, rInfo);
    }
    const vodIds = new Set();
    if (rec.broadcastId && rec.broadcastId.startsWith('chzzk:')) vodIds.add(rec.broadcastId.slice(6));
    if (rec.primaryVodId) vodIds.add(rec.primaryVodId);
    for (const l of rec.links || []) {
      const vid = l && l.relation !== 'upload' ? chzzkVodIdFromUrl(l.url) : null;
      if (vid) vodIds.add(vid);
    }
    for (const sMs of rec.mergedStartMsList || [Date.parse(rec.startAt)]) {
      for (const v of videosByStartMs.get(sMs) || []) {
        if (v.platform === 'chzzk') vodIds.add(v.videoId);
      }
    }
    for (const rk of rec.mergedRecordKeys || [rKey]) {
      const minVod = rk.startsWith('record:') ? minuteAlignedChzzkByRecord.get(rk) : null;
      if (minVod?.videoId) vodIds.add(minVod.videoId);
    }
    for (const vid of vodIds) {
      if (!recordInfoByChzzkVod.has(vid)) recordInfoByChzzkVod.set(vid, rInfo);
    }
  }

  const activeIntervals = intervalsRes.results.filter(i =>
    i.attribution_tier !== 'held_media_mismatch' &&
    !withdrawnKeys.has('youtube:' + i.edit_video_id) &&
    !withdrawnKeys.has(i.source_platform + ':' + i.source_video_id)
  );
  const intervalsByEditVideoId = new Map();
  for (const i of activeIntervals) {
    if (!intervalsByEditVideoId.has(i.edit_video_id)) intervalsByEditVideoId.set(i.edit_video_id, []);
    intervalsByEditVideoId.get(i.edit_video_id).push(i);
  }

  for (const v of videosByKey.values()) {
    if (v.platform !== 'youtube' || v.matchStatus === 'held' || isFullReplayVideo(v) || v.videoKind !== 'youtube_edit') continue;
    const hasExplicitBroadcastEdit = (v.relations || []).some(r => r.relation === 'broadcast_edit');
    if (hasExplicitBroadcastEdit || intervalsByEditVideoId.has(v.videoId)) continue;

    const targetVods = INFERRED_EPISODE_VOD_TARGETS[v.videoId];
    if (Array.isArray(targetVods) && targetVods.length) {
      const matched = targetVods.map(vodNo => ({ vodNo, info: recordInfoByChzzkVod.get(vodNo) })).filter(x => x.info);
      if (matched.length) {
        const byDate = new Map();
        for (const { vodNo, info } of matched) {
          if (!byDate.has(info.date)) byDate.set(info.date, []);
          byDate.get(info.date).push(`target:chzzk:${vodNo}`);
        }
        v._inferredScope = matched.length > 1 ? 'inferred_episode_multi' : 'inferred_episode';
        for (const [dtIso, targets] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          v.relations.push({
            date: dtIso,
            relation: 'broadcast_edit',
            sourceUrl: v.url,
            evidence: `${targets.join(' ')} inferred episode linkage`
          });
        }
        continue;
      }
    }

    const compWin = parseCompilationCalendarWindow(v.title, v.publishedOn);
    if (!compWin.isCompilation && (v._topicActivityIds || []).length > 0) {
      const editOwnGames = (v._topicCategories || []).filter(c => c && c !== 'talk' && c !== '종합 게임');
      const actCandidates = new Map();
      const pubOnMs = v.publishedOn ? Date.parse(`${v.publishedOn}T00:00:00Z`) : NaN;
      for (const aid of v._topicActivityIds) {
        const activityOfficialRanges = officialRangesByActivityId.get(aid) || [];
        for (const m of membershipsByActivityId.get(aid) || []) {
          if (!m.local_date || !v.publishedOn || m.local_date > v.publishedOn) continue;
          const mDateMs = Date.parse(`${m.local_date}T00:00:00Z`);
          if (!Number.isFinite(pubOnMs) || !Number.isFinite(mDateMs)) continue;
          if (activityOfficialRanges.length > 0) {
            const insideOfficial = activityOfficialRanges.some(
              (r) => m.local_date >= r.startDate && m.local_date <= r.endDate,
            );
            if (!insideOfficial || (pubOnMs - mDateMs) > 366 * DAY_MS) continue;
          } else if ((pubOnMs - mDateMs) > 60 * DAY_MS) {
            continue;
          }
          const vno = String(m.broadcast_key || '').startsWith('chzzk:') ? m.broadcast_key.slice(6) : '';
          if (vno && prePlayExploreVodIds.has(vno)) continue;
          const info = vno ? recordInfoByChzzkVod.get(vno) : recordInfoByKey.get(m.broadcast_key);
          if (!info || info.isPrePlayExplore || actCandidates.has(info.date)) continue;
          if (editOwnGames.length > 0) {
            const rec = info.rec;
            const recCats = new Set([
              canonicalCategory(rec?.category),
              ...(rec?.changes || []).map(ch => canonicalCategory(ch.category)),
              ...detectTextCategories(rec?.title || '')
            ].filter(Boolean));
            if (!editOwnGames.some(g => recCats.has(g))) continue;
          }
          actCandidates.set(info.date, info);
        }
      }
      // Strict single-session activity invariant: only link when the activity resolves to exactly one session.
      // Multi-session tournament/event aliases must wait for VTT/LLM matching.
      if (actCandidates.size === 1) {
        v._inferredScope = 'inferred_activity';
        for (const [dtIso, info] of actCandidates.entries()) {
          v.relations.push({
            date: dtIso,
            relation: 'broadcast_edit',
            sourceUrl: v.url,
            evidence: `target:${info.recordKey} inferred_activity_link`
          });
        }
      }
    }
  }

  const youtubeByRelationDate = new Map();
  for (const v of videosByKey.values()) {
    if (v.platform !== 'youtube' || v.matchStatus === 'held') continue;
    for (const rel of v.relations || []) {
      if (rel.relation !== 'broadcast_replay' && rel.relation !== 'broadcast_edit') continue;
      if (!youtubeByRelationDate.has(rel.date)) youtubeByRelationDate.set(rel.date, []);
      youtubeByRelationDate.get(rel.date).push({ video: v, relation: rel.relation });
    }
  }

  const youtubeReplayOwnerByDateAndKey = new Map();
  const isOffStreamReplayTitle = (title) => /\(\s*비방(?:송|용)?\s*\)|\[\s*비방(?:송|용)?\s*\]/.test(String(title || ''));
  for (const [dateStr, dayRecords] of projectedByDate.entries()) {
    if (dayRecords.length <= 1) continue;
    const durations = dayRecords.map(r => ({
      rec: r,
      key: `record:${r.source}:${r.id}`,
      dur: (Date.parse(r.endAt) - Date.parse(r.startAt)) / 1000
    }));
    const nonFragDurations = durations.filter(x => !Number.isFinite(x.dur) || x.dur <= 0 || x.dur >= 600);
    const nonFragRecords = nonFragDurations.length ? nonFragDurations.map(x => x.rec) : dayRecords;
    const dayYtList = youtubeByRelationDate.get(dateStr) || [];
    const seenVideoKeys = new Set();
    for (const { video: v } of dayYtList) {
      if (seenVideoKeys.has(v.key) || !isFullReplayVideo(v) || isOffStreamReplayTitle(v.title)) continue;
      seenVideoKeys.add(v.key);
      if (isCombinedMultiDayReplay(v)) {
        youtubeReplayOwnerByDateAndKey.set(`${dateStr}:${v.key}`, {
          ownerKeys: new Set(nonFragRecords.map(r => `record:${r.source}:${r.id}`)),
          scope: 'combined_day_broadcast'
        });
        continue;
      }
      if (nonFragRecords.length === 1 && dayRecords.length > 1) {
        youtubeReplayOwnerByDateAndKey.set(`${dateStr}:${v.key}`, {
          ownerKeys: new Set([`record:${nonFragRecords[0].source}:${nonFragRecords[0].id}`]),
          scope: 'single_day_broadcast'
        });
        continue;
      }
      if (Number.isFinite(v.durationSeconds)) {
        const validDurs = durations.filter(x => Number.isFinite(x.dur) && x.dur >= 600);
        const matches = validDurs.filter(x => Math.abs(v.durationSeconds - x.dur) <= Math.max(900, x.dur * 0.08));
        if (matches.length === 1 && validDurs.every(x => x === matches[0] || Math.abs(v.durationSeconds - x.dur) > Math.max(900, v.durationSeconds * 0.35))) {
          youtubeReplayOwnerByDateAndKey.set(`${dateStr}:${v.key}`, {
            ownerKeys: new Set([matches[0].key]),
            scope: 'duration_aligned_day_broadcast'
          });
          continue;
        }
      }
      const repGames = (v._titleCategories || []).filter(c => c !== 'talk');
      if (repGames.length > 0) {
        const catMatches = nonFragRecords.filter(r => {
          const recCats = new Set([
            canonicalCategory(r.category),
            ...(r.changes || []).map(c => canonicalCategory(c.category)),
            ...detectTextCategories(r.title || '')
          ].filter(Boolean));
          return repGames.some(g => recCats.has(g));
        });
        if (catMatches.length === 1) {
          youtubeReplayOwnerByDateAndKey.set(`${dateStr}:${v.key}`, {
            ownerKeys: new Set([`record:${catMatches[0].source}:${catMatches[0].id}`]),
            scope: 'category_aligned_day_broadcast'
          });
        } else if (catMatches.length > 1 && Number.isFinite(v.durationSeconds) && v.durationSeconds > 0) {
          const getDistinctGames = r => new Set([
            canonicalCategory(r.category),
            ...(r.changes || []).map(c => canonicalCategory(c.category)),
            ...detectTextCategories(r.title || '')
          ].filter(c => c && c !== 'talk' && c !== '종합 게임' && c !== '리그 오브 레전드'));
          const scoredCands = catMatches.map(r => {
            const dur = (Date.parse(r.endAt) - Date.parse(r.startAt)) / 1000;
            const rDistinct = getDistinctGames(r);
            const hasDistinctMatch = repGames.some(g => g !== '리그 오브 레전드' && rDistinct.has(g));
            return {
              rec: r,
              key: `record:${r.source}:${r.id}`,
              dur,
              diff: Number.isFinite(dur) ? Math.abs(v.durationSeconds - dur) : Infinity,
              hasDistinctMatch,
              rDistinct
            };
          }).sort((a, b) => a.diff - b.diff);
          const best = scoredCands[0];
          const others = scoredCands.slice(1);
          const distinctiveElsewhere = others.some(o => repGames.some(g => g !== '리그 오브 레전드' && o.rDistinct.has(g) && !best.rDistinct.has(g)));
          if (
            best &&
            best.hasDistinctMatch &&
            !distinctiveElsewhere &&
            best.diff <= Math.max(5400, v.durationSeconds * 0.20) &&
            others.every(o => o.diff > Math.max(7200, v.durationSeconds * 0.45))
          ) {
            youtubeReplayOwnerByDateAndKey.set(`${dateStr}:${v.key}`, {
              ownerKeys: new Set([best.key]),
              scope: 'category_aligned_day_broadcast'
            });
            continue;
          }
        }
        if (catMatches.length > 1 && catMatches.length < nonFragRecords.length && !youtubeReplayOwnerByDateAndKey.has(`${dateStr}:${v.key}`)) {
          const coveredGames = new Set();
          for (const r of catMatches) {
            for (const c of [canonicalCategory(r.category), ...(r.changes || []).map(ch => canonicalCategory(ch.category)), ...detectTextCategories(r.title || '')]) {
              if (c) coveredGames.add(c);
            }
          }
          if (repGames.every(g => coveredGames.has(g))) {
            youtubeReplayOwnerByDateAndKey.set(`${dateStr}:${v.key}`, {
              ownerKeys: new Set(catMatches.map(r => `record:${r.source}:${r.id}`)),
              scope: 'combined_day_broadcast'
            });
          }
        }
      }
    }
  }

  const broadcasts = [];
  const broadcastLookupByKey = new Map();
  const broadcastAuxById = new Map();
  const sortedProjected = projected.slice().sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt) || String(a.id).localeCompare(String(b.id)));
  const primaryOwnerByVodId = new Map();
  for (const r of sortedProjected) {
    const rKey = `record:${r.source}:${r.id}`;
    if (r.source === 'chzzk_vod' && /^[1-9]\d*$/.test(String(r.id))) {
      if (!primaryOwnerByVodId.has(String(r.id))) primaryOwnerByVodId.set(String(r.id), rKey);
    }
  }
  for (const r of sortedProjected) {
    const rKey = `record:${r.source}:${r.id}`;
    const bidVod = r.broadcastId?.startsWith('chzzk:') ? r.broadcastId.slice(6) : '';
    if (/^[1-9]\d*$/.test(bidVod) && !primaryOwnerByVodId.has(bidVod)) {
      primaryOwnerByVodId.set(bidVod, rKey);
    }
  }
  const usedBroadcastIds = new Set();

  for (let recIdx = 0; recIdx < sortedProjected.length; recIdx++) {
    const record = sortedProjected[recIdx];
    const prevRecord = recIdx > 0 ? sortedProjected[recIdx - 1] : null;
    const nextRecord = recIdx + 1 < sortedProjected.length ? sortedProjected[recIdx + 1] : null;
    const recordKey = `record:${record.source}:${record.id}`;
    const ownNumericVodId = (record.source === 'chzzk_vod' && /^[1-9]\d*$/.test(String(record.id)))
      ? String(record.id)
      : '';
    const startMs = Date.parse(record.startAt);
    const endMs = Date.parse(record.endAt);
    const prevEndMs = prevRecord ? Date.parse(prevRecord.endAt) : NaN;
    const nextStartMs = nextRecord ? Date.parse(nextRecord.startAt) : NaN;
    const gapPrevSec = Number.isFinite(startMs) && Number.isFinite(prevEndMs) ? Math.max(0, (startMs - prevEndMs) / 1000) : null;
    const gapNextSec = Number.isFinite(endMs) && Number.isFinite(nextStartMs) ? Math.max(0, (nextStartMs - endMs) / 1000) : null;
    const activeLinks = (record.links || []).filter(link => {
      if (!link || withdrawnUrls.has(link.url)) return false;
      const chzId = chzzkVodIdFromUrl(link.url);
      if (chzId && withdrawnKeys.has('chzzk:' + chzId)) return false;
      if (
        ownNumericVodId &&
        chzId &&
        chzId !== ownNumericVodId &&
        !(record.mergedRecordKeys || []).includes(`chzzk:${chzId}`) &&
        primaryOwnerByVodId.has(chzId) &&
        primaryOwnerByVodId.get(chzId) !== recordKey
      ) {
        return false;
      }
      const ytId = youtubeVideoIdFromUrl(link.url);
      if (ytId && withdrawnKeys.has('youtube:' + ytId)) return false;
      return true;
    });
    const linkedVideosMap = new Map();
    const relationScopeByKey = new Map();
    const recordKeySet = new Set([recordKey, record.broadcastId, ...(record.mergedRecordKeys || [])].filter(Boolean));
    for (const sMs of record.mergedStartMsList || [startMs]) {
      for (const v of videosByStartMs.get(sMs) || []) {
        linkedVideosMap.set(v.key, v);
        if (!relationScopeByKey.has(v.key)) relationScopeByKey.set(v.key, 'exact_start');
      }
    }
    for (const rk of record.mergedRecordKeys || [recordKey]) {
      const minuteVod = rk.startsWith('record:') ? minuteAlignedChzzkByRecord.get(rk) : null;
      if (minuteVod && !linkedVideosMap.has(minuteVod.key)) {
        linkedVideosMap.set(minuteVod.key, minuteVod);
        relationScopeByKey.set(minuteVod.key, 'minute_aligned_manual');
      }
    }
    for (const link of activeLinks) {
      if (link.relation === 'upload') continue;
      const v = videosByUrl.get(link.url);
      if (v) {
        linkedVideosMap.set(v.key, v);
        if (!relationScopeByKey.has(v.key)) relationScopeByKey.set(v.key, 'record_link');
      }
    }
    const chzzkIdsHint = new Set([
      ...activeLinks.map(l => chzzkVodIdFromUrl(l.url)).filter(Boolean),
      ...[...linkedVideosMap.values()].filter(v => v.platform === 'chzzk').map(v => v.videoId)
    ]);
    const sameDayRecords = projectedByDate.get(record.date) || [];
    for (const { video: v } of youtubeByRelationDate.get(record.date) || []) {
      if (linkedVideosMap.has(v.key)) continue;
      const dayRels = (v.relations || []).filter(r => r.date === record.date && r.relation !== 'upload');
      const targetMatches = dayRels.flatMap(r =>
        Array.from(String(r.evidence || '').matchAll(/(?:target|llm_assist):(chzzk:[1-9]\d*|record:[^:\s,;)]+:[^:\s,;)]+)/g), m => m[1])
      );
      if (targetMatches.length > 0) {
        const matchesThisRecord = targetMatches.some(tm =>
          recordKeySet.has(tm) ||
          (tm.startsWith('chzzk:') && chzzkIdsHint.has(tm.slice(6)))
        );
        if (!matchesThisRecord) continue;
        linkedVideosMap.set(v.key, v);
        relationScopeByKey.set(v.key, v._inferredScope || 'verified_source_vod');
        continue;
      }
      const ivsForVideo = intervalsByEditVideoId.get(v.videoId) || [];
      if (ivsForVideo.length > 0) {
        const pointsToThisRecord = ivsForVideo.some(i =>
          (i.broadcast_id && (recordKeySet.has(i.broadcast_id) || chzzkIdsHint.has(i.broadcast_id.replace(/^chzzk:/, '')))) ||
          (i.source_platform === 'chzzk' && chzzkIdsHint.has(i.source_video_id))
        );
        if (!pointsToThisRecord) continue;
      }
      if (sameDayRecords.length === 1) {
        if (isFullReplayVideo(v) && isOffStreamReplayTitle(v.title) && record.source !== 'youtube_replay') {
          continue;
        }
        if (isFullReplayVideo(v) && isCombinedMultiDayReplay(v)) {
          linkedVideosMap.set(v.key, v);
          relationScopeByKey.set(v.key, 'combined_day_broadcast');
          continue;
        }
        if (isFullReplayVideo(v) && Number.isFinite(v.durationSeconds) && v.durationSeconds > 0) {
          const repGames = (v._titleCategories || []).filter(c => c !== 'talk' && c !== '종합 게임');
          const recGameCats = new Set([
            canonicalCategory(record.category),
            ...(record.changes || []).map(c => canonicalCategory(c.category)),
            ...detectTextCategories(record.title || '')
          ].filter(c => c && c !== 'talk' && c !== '종합 게임'));
          const recDur = (Date.parse(record.endAt) - Date.parse(record.startAt)) / 1000;
          if (
            repGames.length > 0 &&
            recGameCats.size > 0 &&
            !repGames.some(g => recGameCats.has(g)) &&
            Number.isFinite(recDur) &&
            recDur >= 1800 &&
            Math.abs(v.durationSeconds - recDur) > Math.max(3600, recDur * 0.40)
          ) {
            continue;
          }
        }
        linkedVideosMap.set(v.key, v);
        relationScopeByKey.set(v.key, 'single_day_broadcast');
        continue;
      }
      if (isFullReplayVideo(v) && sameDayRecords.length > 1) {
        const replayOwner = youtubeReplayOwnerByDateAndKey.get(`${record.date}:${v.key}`);
        if (replayOwner) {
          if (!replayOwner.ownerKeys.has(recordKey)) continue;
          linkedVideosMap.set(v.key, v);
          relationScopeByKey.set(v.key, replayOwner.scope);
          continue;
        }
      }
      if (isFullReplayVideo(v) && isOffStreamReplayTitle(v.title) && record.source !== 'youtube_replay') {
        continue;
      }
      linkedVideosMap.set(v.key, v);
      relationScopeByKey.set(v.key, 'same_day_shared');
    }

    const linkedVideos = [...linkedVideosMap.values()];
    const rawChzzkVodIds = [...new Set([
      ...(ownNumericVodId && !withdrawnKeys.has('chzzk:' + ownNumericVodId) ? [ownNumericVodId] : []),
      ...activeLinks.map(l => chzzkVodIdFromUrl(l.url)).filter(id => id && !withdrawnKeys.has('chzzk:' + id)),
      ...linkedVideos.filter(v => v.platform === 'chzzk').map(v => v.videoId)
    ])].filter(vid => !(
      ownNumericVodId &&
      vid !== ownNumericVodId &&
      !(record.mergedRecordKeys || []).includes(`chzzk:${vid}`) &&
      primaryOwnerByVodId.has(vid) &&
      primaryOwnerByVodId.get(vid) !== recordKey
    ));
    const preferredPrimaryVodId = (!record.mergedRecordKeys?.length && ownNumericVodId)
      ? ownNumericVodId
      : (record.primaryVodId || (record.broadcastId?.startsWith('chzzk:') ? record.broadcastId.slice(6) : ''));
    const chzzkVodIds = rawChzzkVodIds.slice().sort((a, b) => {
      if (!record.mergedRecordKeys?.length && ownNumericVodId) {
        if (a === ownNumericVodId && b !== ownNumericVodId) return -1;
        if (b === ownNumericVodId && a !== ownNumericVodId) return 1;
      }
      const da = Number(videosByKey.get(`chzzk:${a}`)?.durationSeconds || 0);
      const db = Number(videosByKey.get(`chzzk:${b}`)?.durationSeconds || 0);
      if (da !== db) return db - da;
      if (a === preferredPrimaryVodId) return -1;
      if (b === preferredPrimaryVodId) return 1;
      return 0;
    });
    const defaultVodId = chzzkVodIds[0] || '';
    const primaryOwnerForDefault = defaultVodId ? primaryOwnerByVodId.get(defaultVodId) : null;
    const ownsDefaultVod = Boolean(defaultVodId && (!primaryOwnerForDefault || primaryOwnerForDefault === recordKey));
    const candidateChzzkId = (defaultVodId && ownsDefaultVod) ? `chzzk:${defaultVodId}` : '';
    let id = (candidateChzzkId && !usedBroadcastIds.has(candidateChzzkId)) ? candidateChzzkId : recordKey;
    if (usedBroadcastIds.has(id)) id = `${recordKey}_${recIdx}`;
    usedBroadcastIds.add(id);
    const linkedYoutubeIds = linkedVideos.filter(v => v.platform === 'youtube').map(v => v.videoId);
    const ownedChzzkKeys = ownsDefaultVod
      ? chzzkVodIds.map(vid => 'chzzk:' + vid)
      : chzzkVodIds
          .filter(vid => !primaryOwnerByVodId.has(vid) || primaryOwnerByVodId.get(vid) === recordKey)
          .map(vid => 'chzzk:' + vid);
    const candidateKeys = [...new Set([recordKey, ...(ownsDefaultVod ? [record.broadcastId] : []), ...(record.mergedRecordKeys || []), ...ownedChzzkKeys].filter(Boolean))];
    const primaryChzzkKey = (defaultVodId && ownsDefaultVod) ? `chzzk:${defaultVodId}` : '';

    const matchingCurations = candidateKeys.map(k => curationsByKey.get(k)).filter(Boolean);
    matchingCurations.sort((a, b) =>
      ((b.managerLocked ? 1 : 0) - (a.managerLocked ? 1 : 0)) ||
      ((primaryChzzkKey && b.broadcastKey === primaryChzzkKey ? 1 : 0) - (primaryChzzkKey && a.broadcastKey === primaryChzzkKey ? 1 : 0)) ||
      ((/^chzzk:[1-9]\d*$/.test(b.broadcastKey) ? 1 : 0) - (/^chzzk:[1-9]\d*$/.test(a.broadcastKey) ? 1 : 0)) ||
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
    const curation = matchingCurations[0] || null;

    const memberSeen = new Set();
    const activityObservations = [];
    const eventIdsSet = new Set();
    for (const k of candidateKeys) {
      for (const m of membershipsByBroadcastKey.get(k) || []) {
        const uniq = `${m.activity_id}:${m.local_date}:${m.participation_role}`;
        if (memberSeen.has(uniq)) continue;
        memberSeen.add(uniq);
        eventIdsSet.add(m.activity_id);
        activityObservations.push({
          eventId: m.activity_id,
          activityDate: m.local_date,
          participationRole: m.participation_role,
          isActualParticipation: m.is_actual_participation === 1,
          ...(m.evidence ? { evidence: m.evidence } : {})
        });
      }
    }

    const chzzkVideo = defaultVodId ? videosByKey.get(`chzzk:${defaultVodId}`) : null;
    const allVodDurations = chzzkVodIds
      .map(vid => videosByKey.get(`chzzk:${vid}`)?.durationSeconds)
      .filter(d => Number.isFinite(d) && d > 0);
    const summedVodDuration = ownsDefaultVod
      ? (allVodDurations.length > 1
        ? allVodDurations.reduce((acc, d) => acc + d, 0)
        : (allVodDurations[0] ?? null))
      : null;
    const durationKnown = record.durationKnown !== false;
    const durationSeconds = !durationKnown
      ? null
      : (summedVodDuration ??
          (record.clockKnown === false && Number.isFinite(Number(record.knownDurationSeconds)) && Number(record.knownDurationSeconds) > 0
            ? Math.round(Number(record.knownDurationSeconds))
            : (Number.isFinite(endMs) && Number.isFinite(startMs) && endMs > startMs
              ? Math.round((endMs - startMs) / 1000) : null)));

    // Filter out <600s uncorroborated opening leftover snapshots & detect restart bleed
    let effectiveRecordCategory = canonicalCategory(record.category);
    const { effective: effectiveChanges, ignoredLeftover } = filterEffectiveBroadcastChanges(record.changes || [], {
      startMs,
      endMs,
      corroboratingTexts: [chzzkVideo?.title, curation?.displayTitle],
      prevBroadcast: prevRecord
    });
    const openingTitleWasLeftover = Boolean(ignoredLeftover);

    let closingVodTitleBledToNext = false;
    if (gapNextSec !== null && gapNextSec <= 600 && chzzkVideo?.title && nextRecord) {
      const vodCats = detectTextCategories(chzzkVideo.title, { durationSeconds }).filter(c => c !== 'talk');
      if (vodCats.length > 0) {
        const ownEvCats = new Set([
          effectiveRecordCategory,
          ...effectiveChanges.map(c => canonicalCategory(c.category)),
          ...detectTextCategories([record.title, ...effectiveChanges.map(c => c.title), curation?.displayTitle].filter(Boolean).join(' '), { durationSeconds })
        ].filter(c => c && c !== 'talk'));
        const nextCats = new Set([
          canonicalCategory(nextRecord.category),
          ...(nextRecord.changes || []).map(c => canonicalCategory(c.category)),
          ...detectTextCategories(nextRecord.title || '')
        ].filter(c => c && c !== 'talk'));
        if (vodCats.some(c => nextCats.has(c) && !ownEvCats.has(c))) {
          closingVodTitleBledToNext = true;
        }
      }
    }

    const safeRecordTitle = openingTitleWasLeftover ? '' : (record.title || '');
    const safeVodTitle = closingVodTitleBledToNext ? '' : (chzzkVideo?.title || '');
    const safeTextCorpus = [
      safeRecordTitle,
      safeVodTitle,
      curation?.displayTitle,
      ...effectiveChanges.map(c => c.title)
    ].filter(Boolean).join(' ');

    // Guard A: Ultra-short restart fragment (<360s) with uncorroborated stale record/change category
    const isUltraShortRestartFrag = Number.isFinite(durationSeconds) && durationSeconds > 0 && durationSeconds < 360 &&
      gapNextSec !== null && gapNextSec <= 600;
    const directFragCats = isUltraShortRestartFrag
      ? detectTextCategories([record.title, safeVodTitle, curation?.displayTitle].filter(Boolean).join(' '), { durationSeconds })
      : null;
    if (isUltraShortRestartFrag && effectiveRecordCategory && effectiveRecordCategory !== 'talk') {
      if (!directFragCats.includes(effectiveRecordCategory)) {
        effectiveRecordCategory = '';
      }
    }
    const cleanChangesForCats = isUltraShortRestartFrag
      ? effectiveChanges.filter(c => {
          const canon = canonicalCategory(c.category);
          return !canon || canon === 'talk' || directFragCats.includes(canon);
        })
      : effectiveChanges;
    // Guard: Opening leftover category copied to record.category
    if (openingTitleWasLeftover && effectiveRecordCategory && canonicalCategory(ignoredLeftover?.category) === effectiveRecordCategory) {
      const stillCorroborated = effectiveChanges.some(c => canonicalCategory(c.category) === effectiveRecordCategory)
        || detectTextCategories([safeVodTitle, curation?.displayTitle, ...effectiveChanges.map(c => c.title)].filter(Boolean).join(' '), { durationSeconds }).includes(effectiveRecordCategory);
      if (!stillCorroborated) effectiveRecordCategory = '';
    }
    // Guard C: Uncorroborated 0-change CSV record.category when duration-aligned full replay identifies a different game
    if (
      effectiveChanges.length === 0 &&
      (durationSeconds == null || durationSeconds >= 3600) &&
      effectiveRecordCategory &&
      effectiveRecordCategory !== 'talk'
    ) {
      const directCats = detectTextCategories(safeTextCorpus, { durationSeconds }).filter(c => c !== 'talk');
      const alignedReplays = linkedVideos.filter(v =>
        v.platform === 'youtube' && v.matchStatus !== 'held' && isFullReplayVideo(v) && !isCombinedMultiDayReplay(v) &&
        relationScopeByKey.get(v.key) !== 'same_day_shared' &&
        relationScopeByKey.get(v.key) !== 'combined_day_broadcast' &&
        (Number.isFinite(v.durationSeconds) && Number.isFinite(durationSeconds)
          ? Math.abs(v.durationSeconds - durationSeconds) <= Math.max(1800, durationSeconds * 0.25)
          : true)
      );
      const alignedReplayCats = alignedReplays.flatMap(v => v._titleCategories || []).filter(c => c && c !== 'talk');
      const alignedReplayHasStructuredClauses = alignedReplays.some(v => {
        const rawTitle = String(v.title || '');
        if (!rawTitle || (splitTopLevelClauses(rawTitle).length < 2 && !/\+/.test(rawTitle))) return false;
        const repAliasCats = detectTextCategories(rawTitle).filter(c => c && c !== 'talk');
        return !repAliasCats.includes(effectiveRecordCategory) && !rawTitle.toLowerCase().includes(String(effectiveRecordCategory).toLowerCase());
      });
      const editOrChapterCorrob = (curation?.gameChapters || []).some(ch => canonicalCategory(ch.category) === effectiveRecordCategory)
        || linkedVideos.some(v => v.videoKind === 'youtube_edit' && (v._topicCategories || []).some(c => canonicalCategory(c) === effectiveRecordCategory));
      if (!directCats.includes(effectiveRecordCategory) && !editOrChapterCorrob && (alignedReplayCats.some(c => c !== effectiveRecordCategory) || alignedReplayHasStructuredClauses)) {
        effectiveRecordCategory = '';
      }
    }

    const isScheduleOnly =
      isScheduleAnnouncementOnlyText(safeRecordTitle || safeVodTitle, durationSeconds) &&
      effectiveChanges.length <= 1 &&
      !curation?.gameChapters?.length &&
      (!safeVodTitle || isScheduleAnnouncementOnlyText(safeVodTitle, durationSeconds));

    // Categories from broadcast, visual, effective changes, gameChapters, CHZZK VOD/record title, and verified replays
    const categorySet = new Set();
    for (const rawCat of [
      effectiveRecordCategory,
      ...cleanChangesForCats.map(c => c.category),
      ...(curation?.gameChapters || []).map(ch => ch.category)
    ]) {
      const canon = canonicalCategory(rawCat);
      if (canon) categorySet.add(canon);
    }
    for (const rawCat of (Array.isArray(explicitVodCategories[defaultVodId]) ? explicitVodCategories[defaultVodId] : [])) {
      const canon = canonicalCategory(rawCat);
      if (canon) categorySet.add(canon);
    }
    if (!isScheduleOnly && !prePlayExploreVodIds.has(defaultVodId) && !recordHasPrePlayExploreVod(record)) {
      const storyRulesObj = channelPack.taxonomy?.storyActivityRules || {};
      const suppressSiblings = new Set(
        Object.entries(storyRulesObj)
          .filter(([eid, r]) => eid && eventIdsSet.has(eid) && r?.suppressSiblingCategory)
          .map(([, r]) => canonicalCategory(r.suppressSiblingCategory))
          .filter(Boolean)
      );
      const explicitSiblingCats = new Set([effectiveRecordCategory, ...cleanChangesForCats.map(c => c.category), ...(curation?.gameChapters || []).map(ch => ch.category)].map(canonicalCategory));
      const textCats = detectTextCategories(safeTextCorpus, { durationSeconds });
      for (const rawCat of textCats) {
        const canon = canonicalCategory(rawCat);
        if (suppressSiblings.has(canon) && !explicitSiblingCats.has(canon)) continue;
        if (canon && canon !== 'talk') categorySet.add(canon);
      }
      if ([...eventIdsSet].some(eid => lolTournamentEventSet.has(eid))) {
        categorySet.add('리그 오브 레전드');
      }
    }
    if (!isScheduleOnly) {
      for (const v of linkedVideos) {
        const relScope = relationScopeByKey.get(v.key);
        if (
          v.platform === 'youtube' &&
          v.matchStatus !== 'held' &&
          isFullReplayVideo(v) &&
          !isCombinedMultiDayReplay(v) &&
          relScope !== 'same_day_shared' &&
          relScope !== 'combined_day_broadcast'
        ) {
          for (const rawCat of v._titleCategories || v._topicCategories || []) {
            const canon = canonicalCategory(rawCat);
            if (canon) categorySet.add(canon);
          }
        }
      }
    }
    for (const supId of (channelPack.taxonomy?.suppressedBroadcastEventIds || [])) {
      const reqCats = specialCategoryGuards[supId];
      if (isScheduleOnly && (!Array.isArray(reqCats) || !reqCats.some(c => categorySet.has(c)))) {
        eventIdsSet.delete(supId);
      }
    }
    if (categorySet.size === 0) {
      if (prePlayExploreVodIds.has(defaultVodId) || recordHasPrePlayExploreVod(record) || isScheduleOnly) {
        categorySet.add('talk');
      } else {
        for (const rawCat of detectTextCategories(safeTextCorpus, { durationSeconds })) {
          const canon = canonicalCategory(rawCat);
          if (canon) categorySet.add(canon);
        }
      }
    }

    for (const name of categorySet) if (isMissingCategory(name)) categorySet.delete(name);

    const storyRulesForGuard = channelPack.taxonomy?.storyActivityRules || {};
    for (const eid of [...eventIdsSet]) {
      if (!broadcastMatchesGuardedActivity(eid, categorySet, safeTextCorpus, {
        storyRulesObj: storyRulesForGuard,
        specialCategoryGuards,
        detectTopicActivityIds: (txt) => detectTopicActivityIds(txt, activitiesRes.results)
      })) {
        eventIdsSet.delete(eid);
      }
    }
    const filteredActivityObservations = activityObservations.filter(o => eventIdsSet.has(o.eventId));

    // Linked CHZZK VOD (+ multi-part additionalVods such as 17h+ split part 2)
    const chzzkUrl = defaultVodId ? `https://chzzk.naver.com/video/${defaultVodId}` : null;
    const vodLink = chzzkUrl ? {
      url: chzzkUrl,
      title: closingVodTitleBledToNext ? (record.title || '') : (chzzkVideo?.title || record.title),
      matchStatus: 'verified',
      playbackStatus: chzzkVideo?.playbackStatus || 'playable'
    } : null;
    const isValidChzzkThumbUrl = (rawU) => {
      const n = normalizeThumbUrl(rawU || '');
      return Boolean(n && PUBLIC_CDN_THUMB_RE.test(n) && !isYoutubeThumbHost(n));
    };
    const additionalVods = chzzkVodIds.slice(1).map(vodId => {
      const extraVid = videosByKey.get(`chzzk:${vodId}`);
      const extraThumb = normalizeThumbUrl(extraVid?.thumbnailUrl || '');
      return {
        videoId: vodId,
        url: `https://chzzk.naver.com/video/${vodId}`,
        title: extraVid?.title || record.title,
        ...(extraVid?.durationSeconds != null ? { durationSeconds: extraVid.durationSeconds } : {}),
        ...(isValidChzzkThumbUrl(extraThumb) ? { thumbnailUrl: extraThumb } : {}),
        matchStatus: 'verified',
        playbackStatus: extraVid?.playbackStatus || 'playable'
      };
    });

    // Linked Loki summary
    let lokiSummary = null;
    for (const vodId of chzzkVodIds) {
      if (summariesByNo.has(vodId)) { lokiSummary = summariesByNo.get(vodId); break; }
    }

    // Verified VODMatch intervals belonging to this broadcast (exclude withdrawn/held assets)
    const matchedIntervals = activeIntervals.filter(i =>
      (i.broadcast_id && candidateKeys.includes(i.broadcast_id)) ||
      (i.source_platform === 'chzzk' && ownedChzzkKeys.includes('chzzk:' + i.source_video_id)) ||
      (i.source_platform === 'youtube' && !i.broadcast_id && linkedYoutubeIds.includes(i.source_video_id))
    );
    const replayIntervalsByVideo = new Map();
    const editIntervals = [];
    for (const interval of matchedIntervals) {
      const v = videosByKey.get('youtube:' + interval.edit_video_id);
      if (v && v.matchStatus === 'held') continue;
      if (isFullReplayVideo(v)) {
        if (!replayIntervalsByVideo.has(interval.edit_video_id)) replayIntervalsByVideo.set(interval.edit_video_id, []);
        replayIntervalsByVideo.get(interval.edit_video_id).push(interval);
      } else {
        editIntervals.push(interval);
      }
    }

    // Linked YouTube full replays (exclude held, membership-only, and non-dedicated replay channel)
    const youtubeReplaysMap = new Map();
    for (const v of linkedVideos) {
      if (v.platform === 'youtube' && v.matchStatus !== 'held' && isFullReplayVideo(v) && isEligiblePublicReplayVideo(v)) {
        youtubeReplaysMap.set(v.videoId, v);
      }
    }
    for (const editVideoId of replayIntervalsByVideo.keys()) {
      const v = videosByKey.get('youtube:' + editVideoId);
      if (v && v.matchStatus !== 'held' && isEligiblePublicReplayVideo(v)) youtubeReplaysMap.set(editVideoId, v);
    }
    const youtubeReplays = [...youtubeReplaysMap.values()].map(v => {
      const obs = latestObsByVideo.get(v.key);
      const rIntervals = (replayIntervalsByVideo.get(v.videoId) || []).map(i => {
        const sourceSeekSec = seekSecondInInterval(i.source_start_sec, i.source_end_sec);
        const editSeekSec = seekSecondInInterval(i.edit_start_sec, i.edit_end_sec);
        return {
          intervalId: i.interval_id,
          editStart: i.edit_start_sec,
          editEnd: i.edit_end_sec,
          sourceStart: i.source_start_sec,
          sourceEnd: i.source_end_sec,
          editSeekSec,
          sourceSeekSec,
          sourcePlatform: i.source_platform,
          sourceVideoId: i.source_video_id,
          attributionTier: i.attribution_tier,
          assemblyRevision: i.assembly_revision,
          sourceSeekUrl: i.source_platform === 'chzzk'
            ? `https://chzzk.naver.com/video/${i.source_video_id}?currentTime=${sourceSeekSec}`
            : `https://www.youtube.com/watch?v=${i.source_video_id}&t=${sourceSeekSec}s`,
          editSeekUrl: `https://www.youtube.com/watch?v=${v.videoId}&t=${editSeekSec}s`
        };
      });
      const replayDatesCount = (v.relations || []).filter(r => r.relation === 'broadcast_replay').length;
      const exactClockVerified = rIntervals.length > 0 || (v.matchStatus !== 'inferred' &&
        Date.parse(v.broadcastStartAt) === startMs);
      const relScope = relationScopeByKey.get(v.key) || (rIntervals.length ? 'vodmatch_replay' : 'date_only');
      const UNAMBIGUOUS_REPLAY_SCOPES = new Set([
        'exact_start',
        'record_link',
        'vodmatch_replay',
        'single_day_broadcast',
        'duration_aligned_day_broadcast',
        'category_aligned_day_broadcast'
      ]);
      const dateCandidateOnly = !exactClockVerified || !UNAMBIGUOUS_REPLAY_SCOPES.has(relScope) || relScope === 'category_aligned_day_broadcast';
      const episodeVerified = (v.matchStatus !== 'inferred' || rIntervals.length > 0) &&
        (exactClockVerified || (UNAMBIGUOUS_REPLAY_SCOPES.has(relScope) && replayDatesCount <= 1)) &&
        relScope !== 'same_day_shared' && relScope !== 'combined_day_broadcast' && relScope !== 'date_only';
      const intervalVerified = rIntervals.length > 0;
      return {
        id: v.key,
        videoId: v.videoId,
        ...(v.channelId ? { channelId: v.channelId } : {}),
        ...(v.membershipOnly ? { membershipOnly: true } : {}),
        title: v.title,
        url: v.url,
        thumbnailUrl: v.thumbnailUrl,
        durationSeconds: v.durationSeconds,
        publishedOn: v.publishedOn ?? null,
        publishedAt: v.publishedAt ?? null,
        playbackStatus: v.playbackStatus || 'unverified',
        exactClockVerified,
        relationScope: relScope,
        dateCandidateOnly,
        episodeVerified,
        intervalVerified,
        attribution: 'date-only-unattributed',
        usedForSelection: false,
        matchStatus: exactClockVerified ? 'verified_broadcast' : (v.matchStatus || 'date_only'),
        categories: v._topicCategories || [],
        topicActivityIds: v._topicActivityIds || [],
        ...(rIntervals.length ? { verifiedIntervals: rIntervals } : {}),
        ...(obs ? {
          metrics: {
            ...(obs.view_count != null ? { views: { platform: 'YouTube', kind: 'video_views', value: obs.view_count, ageBucket: observationAgeBucket(v.publishedOn, obs.observed_at), targetVideoId: v.videoId, targetUrl: v.url, observedAt: obs.observed_at, sourceId: obs.source_id } } : {}),
            ...(obs.like_count != null ? { likes: { platform: 'YouTube', kind: 'video_likes', value: obs.like_count, ageBucket: observationAgeBucket(v.publishedOn, obs.observed_at), targetVideoId: v.videoId, targetUrl: v.url, observedAt: obs.observed_at, sourceId: obs.source_id } } : {})
          }
        } : {})
      };
    });

    const editsMap = new Map();
    for (const v of linkedVideos) {
      if (v.platform === 'youtube' && v.matchStatus !== 'held' && !isFullReplayVideo(v) && !isShortYoutubeVideo(v) && (v.videoKind === 'youtube_edit' || v.relations.some(r => r.relation === 'broadcast_edit'))) {
        editsMap.set(v.videoId, { video: v, intervals: [] });
      }
    }
    for (const interval of editIntervals) {
      if (['partial_interval_only', 'interval_only_clip'].includes(interval.attribution_tier) && !editsMap.has(interval.edit_video_id)) continue;
      const v = videosByKey.get('youtube:' + interval.edit_video_id);
      if (v && (v.matchStatus === 'held' || isShortYoutubeVideo(v))) continue;
      if (!editsMap.has(interval.edit_video_id)) {
        editsMap.set(interval.edit_video_id, { video: v || null, intervals: [] });
      }
      editsMap.get(interval.edit_video_id).intervals.push(interval);
    }

    const edits = [];
    for (const [editVideoId, entry] of editsMap.entries()) {
      const v = entry.video;
      if (v && v.matchStatus === 'held') continue;
      const url = v?.url || `https://www.youtube.com/watch?v=${editVideoId}`;
      const obs = latestObsByVideo.get(`youtube:${editVideoId}`);
      const editSourceId = `youtube-edit:${editVideoId}`;
      if (!publicSources.has(editSourceId)) {
        publicSources.set(editSourceId, { id: editSourceId, title: v?.title || 'YouTube 편집본', url });
      }
      const verifiedIntervals = entry.intervals
        .slice()
        .sort((a, b) => a.source_start_sec - b.source_start_sec || a.edit_start_sec - b.edit_start_sec)
        .map(i => {
          const sourceSeekSec = seekSecondInInterval(i.source_start_sec, i.source_end_sec);
          const editSeekSec = seekSecondInInterval(i.edit_start_sec, i.edit_end_sec);
          return {
            intervalId: i.interval_id,
            sceneId: `vodmatch-scene-${i.interval_id}`,
            editStart: i.edit_start_sec,
            editEnd: i.edit_end_sec,
            sourceStart: i.source_start_sec,
            sourceEnd: i.source_end_sec,
            editSeekSec,
            sourceSeekSec,
            sourcePlatform: i.source_platform,
            sourceVideoId: i.source_video_id,
            attributionTier: i.attribution_tier,
            assemblyRevision: i.assembly_revision,
            sourceSeekUrl: i.source_platform === 'chzzk'
              ? `https://chzzk.naver.com/video/${i.source_video_id}?currentTime=${sourceSeekSec}`
              : `https://www.youtube.com/watch?v=${i.source_video_id}&t=${sourceSeekSec}s`,
            editSeekUrl: `https://www.youtube.com/watch?v=${editVideoId}&t=${editSeekSec}s`
          };
        });
      // An explicit target identifies the episode, not the evidence quality.
      const episodeIntervals = verifiedIntervals.filter(iv => iv.attributionTier !== 'partial_interval_only' && iv.attributionTier !== 'interval_only_clip');
      const hasOnlySessionInferredIntervals =
        episodeIntervals.length > 0 &&
        episodeIntervals.every(iv => iv.assemblyRevision === 'vtt-8gram-replay-session-inferred-v2');
      const hasAnySessionInferredIntervals =
        episodeIntervals.some(iv => iv.assemblyRevision === 'vtt-8gram-replay-session-inferred-v2');
      const episodeBackedIntervals = episodeIntervals.some(
        iv => iv.assemblyRevision !== 'vtt-8gram-replay-session-inferred-v2'
      );
      const estimated = (options.requireReplayClock && !episodeBackedIntervals && v?.matchStatus === 'inferred') || hasAnySessionInferredIntervals;
      const relScope = hasAnySessionInferredIntervals
        ? 'vodmatch_replay_session_inferred'
        : (estimated ? 'inferred_episode' : v?._inferredScope || relationScopeByKey.get(`youtube:${editVideoId}`) || (episodeBackedIntervals ? 'vodmatch_interval' : 'date_only'));
      const isInferred = (!episodeBackedIntervals && Boolean(v?._inferredScope)) || hasAnySessionInferredIntervals || hasOnlySessionInferredIntervals;
      const broadcastEditDateCount = (v?.relations || []).filter(r => r.relation === 'broadcast_edit').length;
      const honestMatchStatus = (episodeBackedIntervals && !hasAnySessionInferredIntervals)
        ? 'verified'
        : (hasAnySessionInferredIntervals ? 'inferred' : (isInferred ? (broadcastEditDateCount > 1 ? 'multi_broadcast' : (v?._inferredScope === 'inferred_activity' || v?.matchStatus === 'inferred' ? 'inferred' : 'date_only')) : (v?.matchStatus && v.matchStatus !== 'unmatched' ? v.matchStatus : 'date_only')));
      const attrTier = (!isInferred && episodeIntervals[0]?.attributionTier) || null;
      edits.push({
        id: `youtube:${editVideoId}`,
        videoId: editVideoId,
        title: v?.title || 'YouTube 편집 영상',
        url,
        thumbnailUrl: v?.thumbnailUrl ?? null,
        durationSeconds: v?.durationSeconds ?? null,
        publishedOn: v?.publishedOn ?? null,
        publishedAt: v?.publishedAt ?? null,
        playbackStatus: v?.playbackStatus || 'unverified',
        originalVodId: defaultVodId || null,
        attributionTier: attrTier,
        relationScope: relScope,
        dateCandidateOnly: relScope === 'same_day_shared' || relScope === 'date_only' || isInferred,
        episodeVerified: !isInferred && (attrTier === 'single_broadcast_primary' || episodeBackedIntervals),
        intervalVerified: verifiedIntervals.length > 0,
        attribution: 'same-day-unattributed',
        usedForSelection: false,
        matchStatus: honestMatchStatus,
        verificationScope: estimated ? 'inferred' : 'published-relation',
        categories: v?._topicCategories || [],
        topicActivityIds: v?._topicActivityIds || [],
        verifiedIntervals,
        sourceIds: [editSourceId],
        ...(obs ? {
          metrics: {
            ...(obs.view_count != null ? { views: { platform: 'YouTube', kind: 'video_views', value: obs.view_count, ageBucket: observationAgeBucket(v?.publishedOn, obs.observed_at), targetVideoId: editVideoId, targetUrl: url, observedAt: obs.observed_at, sourceId: obs.source_id || editSourceId, scope: 'whole-video-only' } } : {}),
            ...(obs.like_count != null ? { likes: { platform: 'YouTube', kind: 'video_likes', value: obs.like_count, ageBucket: observationAgeBucket(v?.publishedOn, obs.observed_at), targetVideoId: editVideoId, targetUrl: url, observedAt: obs.observed_at, sourceId: obs.source_id || editSourceId, scope: 'whole-video-only' } } : {})
          }
        } : {})
      });
    }

    const chzzkRawThumb = normalizeThumbUrl(chzzkVideo?.thumbnailUrl || '');
    let chzzkThumbVodId = (defaultVodId && ownsDefaultVod && chzzkVideo?.playbackStatus === 'playable' && isValidChzzkThumbUrl(chzzkRawThumb))
      ? defaultVodId
      : null;
    let chzzkOrigThumbUrl = chzzkThumbVodId ? chzzkRawThumb : null;
    if (!chzzkOrigThumbUrl) {
      for (const sibVodId of chzzkVodIds) {
        if (!sibVodId || sibVodId === defaultVodId) continue;
        const sibVid = videosByKey.get(`chzzk:${sibVodId}`);
        const sibOwner = primaryOwnerByVodId.get(sibVodId);
        const sibThumb = normalizeThumbUrl(sibVid?.thumbnailUrl || '');
        if ((!sibOwner || sibOwner === recordKey) && sibVid?.playbackStatus === 'playable' && isValidChzzkThumbUrl(sibThumb)) {
          chzzkThumbVodId = sibVodId;
          chzzkOrigThumbUrl = sibThumb;
          break;
        }
      }
    }
    const confirmedReplayForThumb = youtubeReplays.find(r =>
      r && r.matchStatus !== 'held' && !r.dateCandidateOnly
      && r.relationScope !== 'same_day_shared' && r.relationScope !== 'date_only'
      && r.attribution !== 'date-only-unattributed' && r.attribution !== 'multi-broadcast-shared'
      && r.thumbnailUrl
    ) || null;
    const confirmedEditForThumb = edits.find(e =>
      e && e.matchStatus !== 'held' && !e.dateCandidateOnly
      && (e.episodeVerified || e.intervalVerified)
      && e.relationScope !== 'same_day_shared' && e.relationScope !== 'date_only'
      && e.attribution !== 'same-day-unattributed' && e.attribution !== 'multi-broadcast-shared'
      && e.thumbnailUrl
    ) || null;
    const artworkFallbackThumb = findArtworkThumb([
      record.category,
      effectiveRecordCategory,
      ...categorySet,
      ...cleanChangesForCats.map(c => c.category),
      ...(curation?.gameChapters || []).map(ch => ch.category),
      ...edits.flatMap(e => e.categories || [])
    ]);
    let fallbackThumb = null;
    let fallbackMeta = null;
    if (chzzkOrigThumbUrl) {
      fallbackThumb = chzzkOrigThumbUrl;
      fallbackMeta = { origin: 'chzzk_original', originalVodId: chzzkThumbVodId || defaultVodId || null, sourceIds: (chzzkThumbVodId || defaultVodId) ? [`chzzk-vod:${chzzkThumbVodId || defaultVodId}`] : [] };
    } else if (confirmedReplayForThumb) {
      fallbackThumb = confirmedReplayForThumb.thumbnailUrl;
      fallbackMeta = {
        origin: 'youtube_replay',
        sourceVideoId: confirmedReplayForThumb.videoId,
        sourceIds: confirmedReplayForThumb.videoId ? [`youtube-replay:${confirmedReplayForThumb.videoId}`] : []
      };
    } else if (confirmedEditForThumb) {
      fallbackThumb = confirmedEditForThumb.thumbnailUrl;
      fallbackMeta = {
        origin: 'youtube_edit',
        sourceVideoId: confirmedEditForThumb.videoId,
        sourceIds: confirmedEditForThumb.videoId ? [`youtube-edit:${confirmedEditForThumb.videoId}`] : []
      };
    } else if (artworkFallbackThumb) {
      fallbackThumb = artworkFallbackThumb;
      fallbackMeta = { origin: 'game_artwork', sourceIds: [] };
    }
    const baseScenes = sanitizeScenes(curation?.scenes, defaultVodId, publicSources, fallbackThumb, { withdrawnKeys, withdrawnUrls, publicSummaryVodNos });
    const replayVideoIdSet = new Set(
      youtubeReplays.filter(r => r && r.matchStatus !== 'held' && r.videoId).map(r => String(r.videoId))
    );
    const vodmatchSceneRaws = [];
    for (const e of edits) {
      if (withdrawnKeys.has('youtube:' + e.videoId) || (defaultVodId && withdrawnKeys.has('chzzk:' + defaultVodId))) continue;
      const cleanEditTitle = cleanSegmentClauseText(e.title || '') || e.title || 'YouTube 편집 연결 구간';
      for (const iv of e.verifiedIntervals || []) {
        const isChzzkIv = iv.sourcePlatform === 'chzzk' && Boolean(defaultVodId) && iv.sourceVideoId === defaultVodId;
        const isYoutubeIv = iv.sourcePlatform === 'youtube'
          && Boolean(iv.sourceVideoId)
          && !withdrawnKeys.has('youtube:' + iv.sourceVideoId)
          && (iv.broadcastId ? iv.broadcastId === id : replayVideoIdSet.has(String(iv.sourceVideoId)));
        if (!isChzzkIv && !isYoutubeIv) continue;
        const alreadyNear = baseScenes.some(s =>
          (s.sourcePlatform || 'chzzk') === iv.sourcePlatform &&
          String(s.sourceVideoId || s.originalVodId || defaultVodId) === String(iv.sourceVideoId) &&
          Math.abs(s.offsetSeconds - iv.sourceStart) <= 15);
        if (alreadyNear) continue;
        const srcSeekSec = iv.sourceSeekSec ?? seekSecondInInterval(iv.sourceStart, iv.sourceEnd);
        const sceneOrigVodId = String(defaultVodId || `youtube:${iv.sourceVideoId}`);
        const replaySourceId = `youtube-replay:${iv.sourceVideoId}`;
        if (isYoutubeIv && !publicSources.has(replaySourceId)) {
          const repObj = youtubeReplays.find(r => r.videoId === iv.sourceVideoId);
          publicSources.set(replaySourceId, {
            id: replaySourceId,
            title: repObj?.title || 'YouTube 다시보기',
            url: `https://www.youtube.com/watch?v=${iv.sourceVideoId}`,
          });
        }
        vodmatchSceneRaws.push({
          id: iv.sceneId,
          kind: 'vodmatch-segment',
          title: cleanEditTitle,
          shortTitle: cleanEditTitle.length > 36 ? cleanEditTitle.slice(0, 35) + '…' : cleanEditTitle,
          whyWatch: '편집본 채택 구간',
          url: iv.sourceSeekUrl || (isYoutubeIv
            ? `https://www.youtube.com/watch?v=${iv.sourceVideoId}&t=${srcSeekSec}s`
            : `https://chzzk.naver.com/video/${defaultVodId}?currentTime=${srcSeekSec}`),
          sourcePlatform: isYoutubeIv ? 'youtube' : 'chzzk',
          sourceVideoId: String(iv.sourceVideoId),
          editUrl: iv.editSeekUrl,
          editVideoId: e.videoId,
          editTitle: e.title,
          editStartSeconds: iv.editSeekSec ?? seekSecondInInterval(iv.editStart, iv.editEnd),
          editEndSeconds: Math.ceil(iv.editEnd),
          offsetSeconds: srcSeekSec,
          endSeconds: Math.ceil(iv.sourceEnd),
          originalVodId: sceneOrigVodId,
          approvalStatus: 'approved',
          matchStatus: 'verified',
          clock: 'vod',
          thumbnail: {
            rightsStatus: 'public-cdn',
            originalVodId: sceneOrigVodId,
            sourceUrl: e.thumbnailUrl || `https://i.ytimg.com/vi/${e.videoId}/hqdefault.jpg`,
            sourceIds: [`youtube-edit:${e.videoId}`]
          },
          sourceIds: [`youtube-edit:${e.videoId}`, isYoutubeIv ? replaySourceId : `chzzk-vod:${defaultVodId}`],
          source_spans: [{ span_index: 0, start_sec: iv.sourceStart, end_sec: iv.sourceEnd, duration_sec: Math.max(0.1, iv.sourceEnd - iv.sourceStart) }]
        });
      }
    }
    const scenes = [...baseScenes, ...sanitizeScenes(vodmatchSceneRaws, defaultVodId, publicSources, fallbackThumb, { withdrawnKeys, withdrawnUrls, publicSummaryVodNos })];
    const gameChapters = sanitizeGameChapters(curation?.gameChapters, defaultVodId, publicSources);
    const metrics = sanitizeMetrics(curation?.scoreSnapshot, publicSources, id);
    if (record?.metrics && typeof record.metrics === 'object') {
      const recMetrics = sanitizeMetrics({ metrics: record.metrics }, publicSources, id);
      for (const mk of ['peakViewers', 'averageViewers']) {
        if (!metrics[mk] && recMetrics[mk]) {
          metrics[mk] = recMetrics[mk];
        }
      }
    }
    if (defaultVodId && ownsDefaultVod) {
      const chzzkObs = latestObsByVideo.get(`chzzk:${defaultVodId}`);
      if (chzzkObs && chzzkObs.view_count != null && Number.isFinite(Number(chzzkObs.view_count))) {
        const existingObsMs = Date.parse(metrics.vodViews?.observedAt || metrics.chzzkVodViews?.observedAt || '');
        const freshObsMs = Date.parse(chzzkObs.observed_at || '');
        const shouldUseFreshObs = (!metrics.vodViews && !metrics.chzzkVodViews)
          || !Number.isFinite(existingObsMs)
          || (Number.isFinite(freshObsMs) && freshObsMs >= existingObsMs);
        if (shouldUseFreshObs) {
          const vodSourceId = chzzkObs.source_id || `chzzk-vod:${defaultVodId}`;
          const vodObs = {
            platform: 'CHZZK',
            provider: 'CHZZK',
            metricType: 'vod_views',
            unit: 'views',
            value: Number(chzzkObs.view_count),
            observedAt: chzzkObs.observed_at || null,
            sourceId: vodSourceId,
            targetId: id,
          };
          metrics.vodViews = vodObs;
          metrics.chzzkVodViews = { ...vodObs };
        }
      }
    }
    const repBaseScene = baseScenes.find(s => s.thumbnail?.displayCrop || !(Number.isFinite(s.offsetSeconds) && s.offsetSeconds < 600 && chzzkOrigThumbUrl)) || null;
    const repSceneThumb = repBaseScene?.thumbnail
      ? {
          ...repBaseScene.thumbnail,
          origin: repBaseScene.thumbnail.origin || (
            repBaseScene.thumbnail.localPath
              ? (repBaseScene.thumbnail.localReadback || repBaseScene.thumbnail.displayCrop ? 'user_custom' : 'game_artwork')
              : (isYoutubeThumbHost(repBaseScene.thumbnail.sourceUrl || '') ? 'youtube_replay' : 'user_custom')
          )
        }
      : null;
    const resolvedVodThumbId = chzzkThumbVodId || defaultVodId;
    const vodThumbnail = chzzkOrigThumbUrl
      ? sanitizeThumbnail({
          rightsStatus: 'public-cdn',
          origin: 'chzzk_original',
          originalVodId: resolvedVodThumbId,
          sourceUrl: chzzkOrigThumbUrl,
          sourceIds: resolvedVodThumbId ? [`chzzk-vod:${resolvedVodThumbId}`] : []
        }, null, resolvedVodThumbId)
      : null;
    const thumbnail = sanitizeThumbnail(repSceneThumb, fallbackThumb, defaultVodId || id, fallbackMeta);
    const thumbnailOrigin = thumbnail?.origin || 'none';

    if (chzzkUrl) {
      const vodSourceId = `chzzk-vod:${defaultVodId}`;
      if (!publicSources.has(vodSourceId)) {
        publicSources.set(vodSourceId, { id: vodSourceId, title: '치지직 다시보기', url: chzzkUrl });
      }
    }

    const viewerContext = buildConciseBroadcastContext({
      categories: [...categorySet],
      gameChapters,
      changes: cleanChangesForCats,
      durationSeconds
    });

    const isPlaceholderRecordTitle = t => {
      const s = String(t || '').normalize('NFKC').replace(/^【[^】]{1,40}】\s*[-–—]?\s*/, '').trim();
      if (!s || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|방송\s*기록|방제\s*미정)$/.test(s)) return true;
      if (/^(?:ㅎㅇ|하이|하이하이|안녕(?:하세요|하세기|하세욤)?|안뇽|왔어요|켰어요|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(s)) return true;
      const core = s.match(/[\uAC00-\uD7A3\u3040-\u30FF\u4E00-\u9FFFA-Za-z0-9]/gu) || [];
      return core.length < 2;
    };
    const strippedRecTitle = stripChzzkAutoSplitPrefix(record.title);
    const categoryLabelFallback = [...categorySet]
      .filter(c => c && !/^(?:unknown|미분류)$/i.test(c))
      .map(c => (/^(?:talk|just\s*chatting)$/i.test(c) ? '저챗 · 소통' : categoryDisplayLabel(c)))
      .filter(Boolean)
      .slice(0, 3)
      .join(' · ');
    const descriptiveFallbackTitle =
      cleanChangesForCats.map(c => stripChzzkAutoSplitPrefix(c?.title)).find(t => t && !isRestartPlaceholderTitle(t) && !isPlaceholderRecordTitle(t))
      || (Array.isArray(record.mergedTitles) ? record.mergedTitles.find(t => t && !isRestartPlaceholderTitle(t) && !isPlaceholderRecordTitle(t)) : '')
      || (chzzkVodIds.map(vid => stripChzzkAutoSplitPrefix(videosByKey.get(`chzzk:${vid}`)?.title)).find(t => t && !isRestartPlaceholderTitle(t) && !isPlaceholderRecordTitle(t)))
      || (youtubeReplays.map(rp => stripChzzkAutoSplitPrefix(rp?.title)).find(t => t && !isRestartPlaceholderTitle(t) && !isPlaceholderRecordTitle(t)))
      || (isPlaceholderRecordTitle(curation?.displayTitle) ? '' : stripChzzkAutoSplitPrefix(curation?.displayTitle))
      || (isPlaceholderRecordTitle(record.visual?.displayName) ? '' : stripChzzkAutoSplitPrefix(record.visual?.displayName))
      || categoryLabelFallback;
    const effectiveTitle = (!strippedRecTitle || isPlaceholderRecordTitle(strippedRecTitle) || isRestartPlaceholderTitle(strippedRecTitle))
      ? (descriptiveFallbackTitle || strippedRecTitle || record.title)
      : strippedRecTitle;
    const rawCurationDisplay = stripChzzkAutoSplitPrefix(curation?.displayTitle || record.visual?.displayName || '');
    const effectiveDisplayTitle = (rawCurationDisplay && !isRestartPlaceholderTitle(rawCurationDisplay) && !isPlaceholderRecordTitle(rawCurationDisplay))
      ? rawCurationDisplay
      : effectiveTitle;
    if (vodLink && isPlaceholderRecordTitle(vodLink.title)) {
      vodLink.title = effectiveDisplayTitle || effectiveTitle || vodLink.title;
    }
    for (const extraVod of additionalVods) {
      if (extraVod && isPlaceholderRecordTitle(extraVod.title)) {
        extraVod.title = effectiveDisplayTitle || effectiveTitle || extraVod.title;
      }
    }
    const contentChanges = cleanChangesForCats.slice(0, 24).map(c => ({
      at: c.at || '',
      title: c.title || '',
      category: canonicalCategory(c.category) || c.category || '',
      content: c.content || '',
      ...(Number.isFinite(c.startOffsetSec) ? { startOffsetSec: c.startOffsetSec } : {}),
      ...(Number.isFinite(c.durationSec) ? { durationSec: c.durationSec } : {})
    })).filter(c => c.at);
    const contentSegments = buildBroadcastContentSegments({
      categories: [...categorySet],
      eventIds: [...eventIdsSet],
      title: effectiveTitle,
      rawTitle: openingTitleWasLeftover ? '' : (record.title || ''),
      vodTitle: safeVodTitle,
      curationTitle: curation?.displayTitle || '',
      youtubeReplays,
      contentChanges,
      closingVodTitleBledToNext
    });

    const broadcastObj = {
      id,
      recordKey,
      channelId: channelPack.streamer.channelId || '',
      originalBroadcastId: record.broadcastId || recordKey,
      ...(defaultVodId ? { originalVodId: defaultVodId } : {}),
      title: effectiveTitle,
      displayTitle: effectiveDisplayTitle,
      startedAt: record.startAt,
      ...(record.endAt ? { endedAt: record.endAt } : {}),
      ...(record.clockKnown === false ? { clockKnown: false } : {}),
      ...(record.durationKnown === false ? { durationKnown: false } : {}),
      ...(record.reconstructedFrom || record.recoveredFromDeletedChzzk || record.source === 'youtube_replay' ? { reconstructed: true } : {}),
      broadcastDate: record.date,
      durationSeconds,
      categories: [...categorySet],
      ...(Array.isArray(record?.tags) && record.tags.length ? { tags: record.tags.map(t => String(t || '').trim()).filter(Boolean).slice(0, 8) } : {}),
      ...(contentChanges.length ? { contentChanges } : {}),
      ...(contentSegments.length ? { contentSegments } : {}),
      ...(closingVodTitleBledToNext ? { closingVodTitleBledToNext: true } : {}),
      ...(openingTitleWasLeftover ? { openingTitleWasLeftover: true } : {}),
      isKey: Boolean(curation?.isKey),
      ...(curation?.curationSource ? { curationSource: curation.curationSource } : {}),
      ...(curation?.managerLocked ? { managerLocked: true } : {}),
      role: normalizeViewerRole(curation?.roleLabel || ''),
      whatHappened: curation?.whatHappened || '',
      whyWatch: curation?.whyWatch || '',
      ...(viewerContext ? { viewerContext } : {}),
      eventIds: [...eventIdsSet],
      activityObservations: filteredActivityObservations,
      metrics,
      ...(curation?.scoreSnapshot?.value != null ? {
        scoreSnapshot: {
          value: curation.scoreSnapshot.value,
          cohortSize: curation.scoreSnapshot.cohortSize,
          comparisonGroup: curation.scoreSnapshot.comparisonGroup,
          ...(Number.isFinite(curation.scoreSnapshot.tier1MomentScore) ? { tier1MomentScore: curation.scoreSnapshot.tier1MomentScore } : {}),
          ...(curation.scoreSnapshot.formulaVersion ? { formulaVersion: curation.scoreSnapshot.formulaVersion } : {}),
          ...(curation.scoreSnapshot.components ? { components: curation.scoreSnapshot.components } : {})
        }
      } : {}),
      ...(curation?.isKey ? { selectionReview: { status: 'approved', sceneIds: scenes.map(s => s.id) } } : {}),
      ...(thumbnail ? { thumbnail } : {}),
      ...(vodThumbnail ? { vodThumbnail } : {}),
      thumbnailOrigin,
      ...(gameChapters.length ? { gameChapters } : {}),
      links: {
        ...(vodLink ? { vod: vodLink } : {}),
        ...(additionalVods.length ? { additionalVods } : {}),
        ...(lokiSummary ? { loki: { url: lokiSummary.url, title: lokiSummary.title, matchStatus: 'verified', lokiVersion: lokiSummary.lokiVersion } } : {}),
        youtubeReplays,
        edits,
        scenes
      },
      sourceIds: [...new Set([
        ...(defaultVodId ? [`chzzk-vod:${defaultVodId}`] : []),
        ...scenes.flatMap(s => s.sourceIds || [])
      ])]
    };

    broadcasts.push(broadcastObj);
    broadcastAuxById.set(id, {
      rawTitle: openingTitleWasLeftover ? '' : (record.title || ''),
      safeVodTitle,
      closingVodTitleBledToNext,
      cleanChanges: cleanChangesForCats
    });
    for (const k of candidateKeys) {
      if (!broadcastLookupByKey.has(k) || k === id || k === recordKey) {
        broadcastLookupByKey.set(k, broadcastObj);
      }
    }
    broadcastLookupByKey.set(id, broadcastObj);
  }

  // Attribute YouTube full-replay metrics strictly when 1:1 single-broadcast verified.
  // Never attribute same_day_shared replays (e.g. ZKt6Ign_seg on 2026-09-27) to multiple broadcasts.
  const broadcastsByReplayVideoId = new Map();
  for (const b of broadcasts) {
    for (const r of b.links.youtubeReplays) {
      if (!broadcastsByReplayVideoId.has(r.videoId)) broadcastsByReplayVideoId.set(r.videoId, []);
      broadcastsByReplayVideoId.get(r.videoId).push({ broadcast: b, replay: r });
    }
  }

  // Project unattached YouTube full replays (off-stream (비방), expired CHZZK VODs, or dateless specials) as standalone broadcast nodes.
  const todayKstStr = kstToday(now);
  for (const v of videosByKey.values()) {
    if (v.platform !== 'youtube' || v.matchStatus === 'held' || v.playbackStatus === 'withdrawn') continue;
    if (!isFullReplayVideo(v) || !isEligiblePublicReplayVideo(v) || broadcastsByReplayVideoId.has(v.videoId)) continue;
    const explicitDates = [];
    for (const em of String(v.title || '').matchAll(/(?<![\d./-])(20\d{2})[.\-/년\s]+(0?[1-9]|1[0-2])[.\-/월\s]+(0?[1-9]|[12]\d|3[01])(?![\d./-])/g)) {
      const yr = Number(em[1]), mo = Number(em[2]), da = Number(em[3]);
      if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
        explicitDates.push(`${yr}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`);
      }
    }
    const relDates = (v.relations || []).filter(r => r.relation === 'broadcast_replay').map(r => r.date).filter(Boolean).sort();
    const actualDate = v.broadcastStartAt && Number.isFinite(Date.parse(v.broadcastStartAt))
      ? kstToday(Date.parse(v.broadcastStartAt))
      : '';
    // DAYLINE shows an undated upload in its video library, never as another broadcast.
    if (options.requireReplayClock && !actualDate) continue;
    const repDate = actualDate || explicitDates[0] || relDates.find(d => !explicitDates.length || explicitDates.includes(d)) || (!explicitDates.length ? v.publishedOn : '');
    if (!repDate || repDate < minVideoDate || repDate > todayKstStr) continue;
    if (isCombinedMultiDayReplay(v) && relDates.some(d => broadcasts.some(b => b.broadcastDate === d))) continue;
    const standaloneKey = `record:youtube_replay:${v.videoId}`;
    if (usedBroadcastIds.has(standaloneKey)) continue;
    usedBroadcastIds.add(standaloneKey);

    const stMatchingCurations = [standaloneKey, v.key].map(k => curationsByKey.get(k)).filter(Boolean);
    stMatchingCurations.sort((a, b) =>
      ((b.managerLocked ? 1 : 0) - (a.managerLocked ? 1 : 0)) ||
      ((b.broadcastKey === standaloneKey ? 1 : 0) - (a.broadcastKey === standaloneKey ? 1 : 0)) ||
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
    const stCur = stMatchingCurations[0] || null;
    const stGameChapters = sanitizeGameChapters(
      Array.isArray(stCur?.gameChapters)
        ? stCur.gameChapters.map(ch => (ch && typeof ch === 'object' ? { ...ch, sourceUrl: ch.sourceUrl || v.url } : ch))
        : [],
      v.videoId,
      publicSources
    );
    const stMemberSeen = new Set();
    const stActivityObservations = [];
    const stEventIdsSet = new Set(v._topicActivityIds || []);
    for (const k of [standaloneKey, v.key]) {
      for (const m of membershipsByBroadcastKey.get(k) || []) {
        const uniq = `${m.activity_id}:${m.local_date}:${m.participation_role}`;
        if (stMemberSeen.has(uniq)) continue;
        stMemberSeen.add(uniq);
        stEventIdsSet.add(m.activity_id);
        stActivityObservations.push({
          eventId: m.activity_id,
          activityDate: m.local_date,
          participationRole: m.participation_role,
          isActualParticipation: m.is_actual_participation === 1,
          ...(m.evidence ? { evidence: m.evidence } : {})
        });
      }
    }

    const obs = latestObsByVideo.get(v.key);
    const repCats = [...new Set([
      ...(v._titleCategories?.length ? v._titleCategories : detectTextCategories(v.title)),
      ...stGameChapters.map(ch => ch.category)
    ].map(canonicalCategory).filter(Boolean))];
    if (!repCats.length) repCats.push('talk');
    const repEvIds = [...stEventIdsSet];
    const startAtIso = v.broadcastStartAt || (v.publishedAt && repDate === v.publishedOn ? v.publishedAt : `${repDate}T18:00:00+09:00`);
    const durSec = Number.isFinite(Number(v.durationSeconds)) ? Number(v.durationSeconds) : null;
    const endAtIso = (startAtIso && durSec && durSec > 0 && Number.isFinite(Date.parse(startAtIso)))
      ? new Date(Date.parse(startAtIso) + durSec * 1000).toISOString()
      : undefined;
    const repSourceId = `youtube-replay:${v.videoId}`;
    if (!publicSources.has(repSourceId)) {
      publicSources.set(repSourceId, { id: repSourceId, title: v.title || 'YouTube 풀 다시보기', url: v.url });
    }
    const repLink = {
      id: v.key,
      videoId: v.videoId,
      title: v.title,
      url: v.url,
      thumbnailUrl: v.thumbnailUrl,
      durationSeconds: durSec,
      publishedOn: v.publishedOn ?? null,
      publishedAt: v.publishedAt ?? null,
      playbackStatus: v.playbackStatus || 'playable',
      exactClockVerified: Boolean(v.broadcastStartAt),
      relationScope: isOffStreamReplayTitle(v.title) ? 'standalone_offstream_replay' : 'standalone_youtube_replay',
      dateCandidateOnly: !Boolean(v.broadcastStartAt),
      episodeVerified: true,
      intervalVerified: false,
      attribution: 'single-broadcast-verified',
      usedForSelection: Boolean(obs?.view_count != null),
      matchStatus: v.broadcastStartAt ? 'verified_broadcast' : (v.matchStatus || 'date_only'),
      categories: repCats,
      topicActivityIds: repEvIds,
      ...(obs ? {
        metrics: {
          ...(obs.view_count != null ? { views: { platform: 'YouTube', kind: 'video_views', value: obs.view_count, ageBucket: observationAgeBucket(v.publishedOn, obs.observed_at), targetVideoId: v.videoId, targetUrl: v.url, observedAt: obs.observed_at, sourceId: obs.source_id, attribution: 'single-broadcast-verified', usedForSelection: true } } : {}),
          ...(obs.like_count != null ? { likes: { platform: 'YouTube', kind: 'video_likes', value: obs.like_count, ageBucket: observationAgeBucket(v.publishedOn, obs.observed_at), targetVideoId: v.videoId, targetUrl: v.url, observedAt: obs.observed_at, sourceId: obs.source_id, attribution: 'single-broadcast-verified', usedForSelection: true } } : {})
        }
      } : {})
    };
    const contentSegments = buildBroadcastContentSegments({
      categories: repCats,
      eventIds: repEvIds,
      title: v.title || '',
      rawTitle: v.title || '',
      vodTitle: '',
      curationTitle: stCur?.displayTitle || '',
      youtubeReplays: [repLink],
      contentChanges: [],
      closingVodTitleBledToNext: false
    });
    const rawStDisplayTitle = stripChzzkAutoSplitPrefix(stCur?.displayTitle || '');
    const stFallbackTitle = v.title || `${repDate.replaceAll('-', '.')} 다시보기`;
    const standaloneObj = {
      id: standaloneKey,
      recordKey: standaloneKey,
      channelId: channelPack.streamer.channelId || '',
      originalBroadcastId: standaloneKey,
      title: stFallbackTitle,
      displayTitle: (rawStDisplayTitle && !isRestartPlaceholderTitle(rawStDisplayTitle)) ? rawStDisplayTitle : stFallbackTitle,
      startedAt: startAtIso,
      ...(!v.broadcastStartAt ? { clockKnown: false } : {}),
      ...(endAtIso ? { endedAt: endAtIso } : {}),
      broadcastDate: repDate,
      durationSeconds: durSec,
      categories: repCats,
      ...(contentSegments.length ? { contentSegments } : {}),
      isKey: Boolean(stCur?.isKey),
      ...(stCur?.curationSource ? { curationSource: stCur.curationSource } : {}),
      ...(stCur?.managerLocked ? { managerLocked: true } : {}),
      role: normalizeViewerRole(stCur?.roleLabel || ''),
      whatHappened: stCur?.whatHappened || '',
      whyWatch: stCur?.whyWatch || '',
      eventIds: repEvIds,
      activityObservations: stActivityObservations,
      metrics: sanitizeMetrics(stCur?.scoreSnapshot, publicSources, standaloneKey),
      ...(stCur?.scoreSnapshot?.value != null ? {
        scoreSnapshot: {
          value: stCur.scoreSnapshot.value,
          cohortSize: stCur.scoreSnapshot.cohortSize,
          comparisonGroup: stCur.scoreSnapshot.comparisonGroup,
          ...(Number.isFinite(stCur.scoreSnapshot.tier1MomentScore) ? { tier1MomentScore: stCur.scoreSnapshot.tier1MomentScore } : {}),
          ...(stCur.scoreSnapshot.formulaVersion ? { formulaVersion: stCur.scoreSnapshot.formulaVersion } : {}),
          ...(stCur.scoreSnapshot.components ? { components: stCur.scoreSnapshot.components } : {})
        }
      } : {}),
      ...(v.thumbnailUrl ? {
        thumbnail: { rightsStatus: 'public-cdn', origin: 'youtube_replay', originalVodId: `youtube:${v.videoId}`, sourceUrl: v.thumbnailUrl, sourceIds: [repSourceId] },
        thumbnailOrigin: 'youtube_replay'
      } : { thumbnailOrigin: 'none' }),
      ...(stGameChapters.length ? { gameChapters: stGameChapters } : {}),
      links: {
        youtubeReplays: [repLink],
        edits: [],
        scenes: []
      },
      sourceIds: [repSourceId]
    };
    broadcasts.push(standaloneObj);
    broadcastLookupByKey.set(standaloneKey, standaloneObj);
    broadcastLookupByKey.set(v.key, standaloneObj);
    broadcastsByReplayVideoId.set(v.videoId, [{ broadcast: standaloneObj, replay: repLink }]);
    broadcastAuxById.set(standaloneKey, { rawTitle: v.title || '', safeVodTitle: '', closingVodTitleBledToNext: false, cleanChanges: [] });
  }
  for (const entries of broadcastsByReplayVideoId.values()) {
    const isSingleOwner = entries.length === 1;
    for (const { replay: r } of entries) {
      const canAttribute =
        isSingleOwner &&
        r.episodeVerified === true &&
        r.relationScope !== 'same_day_shared' &&
        r.relationScope !== 'combined_day_broadcast' &&
        r.relationScope !== 'date_only';
      r.singleOwnerUnambiguous = Boolean(
        isSingleOwner &&
        r.matchStatus !== 'held' &&
        r.relationScope !== 'same_day_shared' &&
        r.relationScope !== 'combined_day_broadcast' &&
        r.relationScope !== 'date_only'
      );
      r.attribution = canAttribute
        ? 'single-broadcast-verified'
        : ((entries.length > 1 || r.relationScope === 'same_day_shared' || r.relationScope === 'combined_day_broadcast') ? 'same-day-unattributed' : 'date-only-unattributed');
      r.usedForSelection = canAttribute;
      if (r.metrics?.views) {
        r.metrics.views.attribution = r.attribution;
        r.metrics.views.usedForSelection = r.usedForSelection;
      }
      if (r.metrics?.likes) {
        r.metrics.likes.attribution = r.attribution;
        r.metrics.likes.usedForSelection = r.usedForSelection;
      }
    }
  }

  // Link sibling broadcasts for multi-broadcast YouTube edits (e.g. FVa-kdyN7J4 across 13918660 & 13920219)
  const broadcastsByEditVideoId = new Map();
  for (const b of broadcasts) {
    for (const e of b.links.edits) {
      if (!broadcastsByEditVideoId.has(e.videoId)) broadcastsByEditVideoId.set(e.videoId, []);
      broadcastsByEditVideoId.get(e.videoId).push({ broadcast: b, edit: e });
    }
  }
  for (const entries of broadcastsByEditVideoId.values()) {
    if (entries.length === 1) {
      const { broadcast: b, edit: e } = entries[0];
      const isSinglePrimary = e.attributionTier === 'single_broadcast_primary';
      e.attribution = isSinglePrimary
        ? 'single-broadcast-verified'
        : (e.intervalVerified ? 'interval-only-not-whole-video' : 'same-day-unattributed');
      e.usedForSelection = isSinglePrimary;
      if (e.metrics?.views) {
        e.metrics.views.attribution = e.attribution;
        e.metrics.views.usedForSelection = e.usedForSelection;
      }
      if (e.metrics?.likes) {
        e.metrics.likes.attribution = e.attribution;
        e.metrics.likes.usedForSelection = e.usedForSelection;
      }
      if (isSinglePrimary && e.metrics) {
        if (!b.metrics.editViews && e.metrics.views) {
          b.metrics.editViews = { ...e.metrics.views, attribution: 'single-broadcast-verified', usedForSelection: true };
        }
        if (!b.metrics.editLikes && e.metrics.likes) {
          b.metrics.editLikes = { ...e.metrics.likes, attribution: 'single-broadcast-verified', usedForSelection: true };
        }
      }
      continue;
    }
    if (entries.length < 2) continue;
    const totalIntervalCount = new Set(entries.flatMap(item => (item.edit.verifiedIntervals || []).map(iv => iv.intervalId || `${iv.editStart}:${iv.sourceStart}`))).size;
    for (const { broadcast: b, edit: e } of entries) {
      e.attribution = 'multi-broadcast-shared';
      e.usedForSelection = false;
      if (e.metrics?.views) { e.metrics.views.attribution = e.attribution; e.metrics.views.usedForSelection = false; }
      if (e.metrics?.likes) { e.metrics.likes.attribution = e.attribution; e.metrics.likes.usedForSelection = false; }
      e.totalVerifiedIntervalCount = totalIntervalCount;
      e.otherBroadcasts = entries
        .filter(other => other.broadcast.id !== b.id)
        .map(other => ({
          broadcastId: other.broadcast.id,
          broadcastDate: other.broadcast.broadcastDate,
          startedAt: other.broadcast.startedAt,
          broadcastTitle: other.broadcast.displayTitle || other.broadcast.title,
          intervalCount: (other.edit.verifiedIntervals || []).length,
          ...(other.broadcast.links?.vod?.url ? { vodUrl: other.broadcast.links.vod.url } : {})
        }));
    }
  }

  // Second-pass promotion: keep native Chzzk b.vodThumbnail intact and promote confirmed 1:1
  // dedicated replay-channel YouTube full-replay thumbnails to b.thumbnail unless an explicit custom curated scene exists.
  // Keep main-channel / membership / combined_day_broadcast / shared / repeated static-banner replays non-overriding.
  const SHARED_REPLAY_THUMB_SCOPES = new Set(['same_day_shared', 'combined_day_broadcast', 'date_only']);
  const replayThumbVideoIds = new Map();
  for (const b of broadcasts) {
    for (const r of b.links?.youtubeReplays || []) {
      const u = String(r?.thumbnailUrl || '').trim();
      const vid = String(r?.videoId || '').trim();
      if (!u || !vid) continue;
      if (!replayThumbVideoIds.has(u)) replayThumbVideoIds.set(u, new Set());
      replayThumbVideoIds.get(u).add(vid);
    }
  }
  const repeatedReplayThumbUrls = new Set(
    [...replayThumbVideoIds.entries()].filter(([, vids]) => vids.size >= 3).map(([u]) => u)
  );
  const isDedicatedReplayThumbEligible = (r) => {
    if (!isEligiblePublicReplayVideo(r) || r.matchStatus === 'held' || r.playbackStatus === 'restricted') return false;
    if (!r.thumbnailUrl || repeatedReplayThumbUrls.has(String(r.thumbnailUrl).trim())) return false;
    return true;
  };
  for (const b of broadcasts) {
    const hasCustomCuratedSceneThumb = Boolean(
      b.thumbnail && (
        b.thumbnail.origin === 'user_custom'
        || b.thumbnail.displayCrop
        || b.thumbnail.localReadback === true
        || b.thumbnail.rightsStatus === 'confirmed'
      )
    );
    if (hasCustomCuratedSceneThumb) continue;
    const ownReplayId = String(b.recordKey || b.id || '').startsWith('record:youtube_replay:')
      ? String(b.recordKey || b.id || '').slice('record:youtube_replay:'.length).split('_')[0]
      : '';
    const eligibleReplays = (b.links?.youtubeReplays || [])
      .filter(r =>
        isDedicatedReplayThumbEligible(r)
        && r.relationScope && !SHARED_REPLAY_THUMB_SCOPES.has(r.relationScope)
        && r.attribution !== 'same-day-unattributed' && r.attribution !== 'multi-broadcast-shared'
        && (r.attribution === 'single-broadcast-verified'
          || (ownReplayId && r.videoId === ownReplayId)
          || ((broadcastsByReplayVideoId.get(r.videoId)?.length || 0) === 1))
      )
      .sort((a, c) =>
        (Number(Boolean(c.exactClockVerified)) - Number(Boolean(a.exactClockVerified)))
        || ((c.metrics?.views?.value || 0) - (a.metrics?.views?.value || 0))
      );
    const confirmedReplay = eligibleReplays[0] || null;
    if (confirmedReplay) {
      const replaySrcId = `youtube-replay:${confirmedReplay.videoId}`;
      if (confirmedReplay.videoId && !publicSources.has(replaySrcId)) {
        publicSources.set(replaySrcId, {
          id: replaySrcId,
          title: confirmedReplay.title || 'YouTube 풀 다시보기',
          url: confirmedReplay.url || `https://www.youtube.com/watch?v=${confirmedReplay.videoId}`,
        });
      }
      b.thumbnail = sanitizeThumbnail(null, confirmedReplay.thumbnailUrl, b.originalVodId || b.id, {
        origin: 'youtube_replay',
        sourceVideoId: confirmedReplay.videoId,
        sourceIds: confirmedReplay.videoId ? [replaySrcId] : []
      });
      b.thumbnailOrigin = b.thumbnail?.origin || 'none';
      continue;
    }
    if (b.thumbnail) continue;
    const fallbackCombined = (b.links?.youtubeReplays || []).find(r =>
      isDedicatedReplayThumbEligible(r)
      && r.relationScope === 'combined_day_broadcast'
      && (!Array.isArray(r.broadcastDates) || r.broadcastDates.length <= 1)
      && !/【[^】]*\d{1,2}\.\d{1,2}(?:\s*\(\d+\))?\s*\+\s*\d{1,2}\b/.test(r.title || '')
      && Number.isFinite(b.durationSeconds) && Number.isFinite(r.durationSeconds) && r.durationSeconds > 0
      && b.durationSeconds >= r.durationSeconds * 0.5
    ) || null;
    if (fallbackCombined) {
      const replaySrcId = `youtube-replay:${fallbackCombined.videoId}`;
      if (fallbackCombined.videoId && !publicSources.has(replaySrcId)) {
        publicSources.set(replaySrcId, {
          id: replaySrcId,
          title: fallbackCombined.title || 'YouTube 풀 다시보기',
          url: fallbackCombined.url || `https://www.youtube.com/watch?v=${fallbackCombined.videoId}`,
        });
      }
      b.thumbnail = sanitizeThumbnail(null, fallbackCombined.thumbnailUrl, b.originalVodId || b.id, {
        origin: 'youtube_replay',
        sourceVideoId: fallbackCombined.videoId,
        sourceIds: fallbackCombined.videoId ? [replaySrcId] : []
      });
      b.thumbnailOrigin = b.thumbnail?.origin || 'none';
      continue;
    }
    const confirmedEdit = (b.links?.edits || []).find(e =>
      e && e.matchStatus !== 'held' && !e.dateCandidateOnly && e.thumbnailUrl
      && (e.episodeVerified || e.intervalVerified)
      && e.relationScope !== 'same_day_shared' && e.relationScope !== 'date_only'
      && e.attribution === 'single-broadcast-verified'
    ) || null;
    if (confirmedEdit) {
      b.thumbnail = sanitizeThumbnail(null, confirmedEdit.thumbnailUrl, b.originalVodId || b.id, {
        origin: 'youtube_edit',
        sourceVideoId: confirmedEdit.videoId,
        sourceIds: confirmedEdit.videoId ? [`youtube-edit:${confirmedEdit.videoId}`] : []
      });
      b.thumbnailOrigin = b.thumbnail?.origin || 'none';
    }
  }

  // Build activities/events array
  const taxStorySet = new Set(channelPack.taxonomy?.timelineStoryEventIds || []);
  const taxServerSet = new Set(channelPack.taxonomy?.timelineServerEventIds || []);
  const taxTourneySet = new Set(channelPack.taxonomy?.timelineTournamentEventIds || []);
  const taxCollabSet = new Set([
    ...(channelPack.taxonomy?.timelineCollabEventIds || []),
    ...(channelPack.taxonomy?.canonicalCollabIds || []),
  ]);
  const taxWatchSet = new Set(channelPack.taxonomy?.watchpartyActivityIds || []);
  const CHALLENGE_STORY_ARC_RE = /(?:엔딩|진엔딩|스피드런|클리어\s*도전|하드코어.*도전|보스.*도전|모드\s*도전|조립\s*도전|\d+\s*성\s*도전|업보\s*청산\s*도전|본편)(?!.*(?:골드|플레|다이아|마스터|챌린저|티어|솔랭|랭크))/i;
  const events = [];
  for (const row of activitiesRes.results) {
    const rawMembers = membershipsByActivityId.get(row.activity_id) || [];
    const members = rawMembers.filter(m => {
      const b = broadcastLookupByKey.get(m.broadcast_key);
      return !b || (Array.isArray(b.eventIds) && b.eventIds.includes(row.activity_id));
    });
    let confirmedRanges = safeJsonParse(row.official_ranges_json, []);
    if (!Array.isArray(confirmedRanges) || !confirmedRanges.length) {
      const dates = [...new Set(members.map(m => m.local_date).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(String(d))))].sort();
      if (!dates.length) {
        confirmedRanges = [];
      } else if (row.activity_type === 'server' || row.activity_type === 'tournament') {
        confirmedRanges = [];
        for (const d of dates) {
          const prev = confirmedRanges.at(-1);
          if (prev && (Date.parse(d + 'T00:00:00Z') - Date.parse(prev.endDate + 'T00:00:00Z')) === 86_400_000) {
            prev.endDate = d;
          } else {
            confirmedRanges.push({ startDate: d, endDate: d });
          }
        }
      } else {
        // Episodic/periodic collabs render as discrete date points, not one multi-month span.
        confirmedRanges = dates.map(d => ({ startDate: d, endDate: d }));
      }
    } else if (members.length) {
      const memberDates = [...new Set(members.map(m => m.local_date).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(String(d))))].sort();
      const cloned = confirmedRanges.map(r => ({ ...r }));
      if (row.activity_type === 'server' || row.activity_type === 'tournament') {
        const minMs = Math.min(...cloned.map(r => Date.parse(r.startDate + 'T00:00:00Z')));
        const maxMs = Math.max(...cloned.map(r => Date.parse(r.endDate + 'T00:00:00Z')));
        for (const md of memberDates) {
          const covered = cloned.some(r => md >= r.startDate && md <= r.endDate);
          if (covered) continue;
          const mMs = Date.parse(md + 'T00:00:00Z');
          if (mMs >= minMs - 7 * DAY_MS && mMs <= maxMs + 7 * DAY_MS) {
            cloned.push({ startDate: md, endDate: md });
          }
        }
        cloned.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
        const merged = [];
        for (const r of cloned) {
          const prev = merged.at(-1);
          if (prev && Date.parse(r.startDate + 'T00:00:00Z') - Date.parse(prev.endDate + 'T00:00:00Z') <= DAY_MS) {
            if (r.endDate > prev.endDate) prev.endDate = r.endDate;
            if (r.stage && !prev.stage) prev.stage = r.stage;
          } else {
            merged.push(r);
          }
        }
        confirmedRanges = merged;
      } else {
        const memberSet = new Set(memberDates);
        for (const r of cloned) {
          if (r.startDate !== r.endDate || memberSet.has(r.startDate)) continue;
          const prevDay = new Date(Date.parse(r.startDate + 'T00:00:00Z') - DAY_MS).toISOString().slice(0, 10);
          if (memberSet.has(prevDay)) {
            r.startDate = prevDay;
            r.endDate = prevDay;
          }
        }
        for (const md of memberDates) {
          if (!cloned.some(r => md >= r.startDate && md <= r.endDate)) {
            cloned.push({ startDate: md, endDate: md });
          }
        }
        cloned.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
        confirmedRanges = cloned;
      }
    }
    if (!confirmedRanges.length) continue;
    const personalConfirmedDates = [...new Set(members.filter(m => m.is_actual_participation === 1).map(m => m.local_date))].sort();
    const participations = members.map(m => {
      const b = broadcastLookupByKey.get(m.broadcast_key);
      return {
        broadcastId: b?.id || m.broadcast_key,
        broadcastKey: m.broadcast_key,
        localDate: m.local_date,
        participationRole: m.participation_role,
        isActualParticipation: m.is_actual_participation === 1,
        evidence: m.evidence || ''
      };
    });
    const periodScopeCode = row.activity_type === 'server'
      ? 'server-participation'
      : row.activity_type === 'tournament' ? 'official-operation' : 'confirmed-dates';
    const periodScope = row.activity_type === 'server'
      ? '서버 참여 기간'
      : row.activity_type === 'tournament' ? '대회 공식 일정' : '확인된 일정';
    const stripServerOp = text => String(text || '').replace(/\s*서버 운영/g, '').trim();
    const rawAliases = safeJsonParse(row.aliases_json, []);
    const actSourceIds = safeJsonParse(row.source_ids_json, []);
    const isWatchpartyActivity = taxWatchSet.has(row.activity_id)
      || (Array.isArray(actSourceIds) && actSourceIds.includes('watchparty'));
    const isChallengeStoryArc = row.activity_type === 'event'
      && !isWatchpartyActivity
      && !taxServerSet.has(row.activity_id)
      && !taxTourneySet.has(row.activity_id)
      && !taxCollabSet.has(row.activity_id)
      && Array.isArray(actSourceIds)
      && (actSourceIds.includes('auto_extracted') || actSourceIds.includes('agent_curated'))
      && CHALLENGE_STORY_ARC_RE.test(row.title || '');
    const isStoryActivity = !isWatchpartyActivity && (
      row.activity_type === 'story'
      || taxStorySet.has(row.activity_id)
      || (Array.isArray(actSourceIds) && (actSourceIds.includes('story') || /^story-/.test(row.activity_id)))
      || isChallengeStoryArc
    );
    const resolvedActivityType = row.activity_type === 'tournament' ? 'tournament'
      : row.activity_type === 'server' ? 'server'
      : row.activity_type === 'collab' ? 'collab'
      : isStoryActivity ? 'story'
      : row.activity_type;
    const resolvedKind = resolvedActivityType === 'tournament' ? '대회'
      : resolvedActivityType === 'server' ? '서버'
      : resolvedActivityType === 'collab' ? '합방'
      : resolvedActivityType === 'story' ? '스토리'
      : '이벤트';
    events.push({
      id: row.activity_id,
      title: stripServerOp(row.title) || row.title,
      kind: resolvedKind,
      activityType: resolvedActivityType,
      sourceIds: Array.isArray(actSourceIds) ? actSourceIds : [],
      ...(isWatchpartyActivity ? { isWatchparty: true } : {}),
      ...(isStoryActivity ? { isStory: true } : {}),
      summary: stripServerOp(row.summary || ''),
      aliases: Array.isArray(rawAliases) ? rawAliases.map(a => stripServerOp(a)).filter(Boolean) : [],
      confirmedRanges,
      personalConfirmedDates,
      participations,
      periodScope,
      periodScopeCode
    });
  }

  // Build standalone/connected YouTube edits list (long-form) and Shorts list (included by default unless opted out).
  const broadcastsByLocalDate = new Map();
  const broadcastByVodNo = new Map();
  for (const b of broadcasts) {
    if (b.originalVodId && !broadcastByVodNo.has(String(b.originalVodId))) {
      broadcastByVodNo.set(String(b.originalVodId), b);
    }
    if (!b.broadcastDate) continue;
    if (!broadcastsByLocalDate.has(b.broadcastDate)) broadcastsByLocalDate.set(b.broadcastDate, []);
    broadcastsByLocalDate.get(b.broadcastDate).push(b);
  }
  const canonicalDayBroadcasts = (dateStr) => {
    const all = broadcastsByLocalDate.get(dateStr) || [];
    const regular = all.filter(b => !String(b.id || '').startsWith('record:youtube_replay:'));
    return regular.length ? regular : all;
  };
  const includeShorts = (options?.includeShorts ?? channelPack?.streamer?.includeShorts) !== false;
  const editCandidates = [];
  const shortCandidates = [];
  for (const v of videosByKey.values()) {
    if (v.platform !== 'youtube' || v.matchStatus === 'held' || v.playbackStatus === 'withdrawn') continue;
    if (isFullReplayVideo(v)) continue;
    const isShort = isShortYoutubeVideo(v);
    if (isShort && !includeShorts) continue;
    const isEdit = v.videoKind === 'youtube_edit' || v.relations.some(r => r.relation === 'broadcast_edit');
    if (!isEdit && !isShort) continue;
    const intervals = activeIntervals
      .filter(i => i.edit_video_id === v.videoId)
      .slice()
      .sort((a, b) => a.edit_start_sec - b.edit_start_sec || a.source_start_sec - b.source_start_sec);
    const verifiedIntervals = intervals.map(i => {
      const targetBroadcast = (i.broadcast_id && broadcastLookupByKey.get(i.broadcast_id)) ||
        broadcastLookupByKey.get(`${i.source_platform}:${i.source_video_id}`) || null;
      const sourceSeekSec = seekSecondInInterval(i.source_start_sec, i.source_end_sec);
      const editSeekSec = seekSecondInInterval(i.edit_start_sec, i.edit_end_sec);
      const sourceSeekUrl = i.source_platform === 'chzzk'
        ? `https://chzzk.naver.com/video/${i.source_video_id}?currentTime=${sourceSeekSec}`
        : `https://www.youtube.com/watch?v=${i.source_video_id}&t=${sourceSeekSec}s`;
      return {
        intervalId: i.interval_id,
        sceneId: `vodmatch-scene-${i.interval_id}`,
        editStart: i.edit_start_sec,
        editEnd: i.edit_end_sec,
        sourceStart: i.source_start_sec,
        sourceEnd: i.source_end_sec,
        editSeekSec,
        sourceSeekSec,
        sourcePlatform: i.source_platform,
        sourceVideoId: i.source_video_id,
        attributionTier: i.attribution_tier,
        assemblyRevision: i.assembly_revision,
        broadcastId: targetBroadcast?.id || i.broadcast_id || null,
        broadcastTitle: targetBroadcast?.displayTitle || targetBroadcast?.title || null,
        broadcastDate: targetBroadcast?.broadcastDate || null,
        sourceSeekUrl,
        editSeekUrl: `https://www.youtube.com/watch?v=${v.videoId}&t=${editSeekSec}s`
      };
    });
    const baseRelatedEntries = broadcastsByEditVideoId.get(v.videoId) || [];
    let relatedEntries = baseRelatedEntries;
    if (isShort && baseRelatedEntries.length === 0) {
      const shortEntryByBroadcastId = new Map();
      const shortIvByBId = new Map();
      for (const iv of verifiedIntervals) {
        const tb = (iv.broadcastId && broadcastLookupByKey.get(iv.broadcastId))
          || (iv.sourcePlatform === 'chzzk' && iv.sourceVideoId ? broadcastByVodNo.get(String(iv.sourceVideoId)) : null)
          || null;
        if (!tb) continue;
        if (!shortIvByBId.has(tb.id)) shortIvByBId.set(tb.id, { broadcast: tb, intervals: [] });
        shortIvByBId.get(tb.id).intervals.push(iv);
      }
      for (const { broadcast: tb, intervals: ivList } of shortIvByBId.values()) {
        const hasSessionInf = ivList.some(x => x.assemblyRevision === 'vtt-8gram-replay-session-inferred-v2');
        const primaryTier = ivList.find(x => x.attributionTier && x.attributionTier !== 'partial_interval_only' && x.attributionTier !== 'interval_only_clip')?.attributionTier
          || ivList[0]?.attributionTier || null;
        shortEntryByBroadcastId.set(tb.id, {
          broadcast: tb,
          edit: {
            matchStatus: (hasSessionInf || v.matchStatus === 'inferred') ? 'inferred' : 'verified_broadcast',
            relationScope: hasSessionInf ? 'vodmatch_replay_session_inferred' : 'vodmatch_interval_verified',
            intervalVerified: true,
            attributionTier: primaryTier,
            attribution: 'interval-only-not-whole-video',
            verifiedIntervals: ivList,
          },
        });
      }
      const shortOwnGames = [...new Set(
        (v._topicCategories || detectTextCategories(v.title))
          .map(canonicalCategory)
          .filter(c => c && c !== 'talk' && c !== '종합 게임')
      )];
      for (const rel of (v.relations || [])) {
        if (rel.relation !== 'broadcast_edit') continue;
        const evText = String(rel.evidence || '');
        const explicitTargets = [];
        for (const m of evText.matchAll(/target:(chzzk:[1-9]\d{0,19}|record:[^\s]+)/g)) {
          const tKey = m[1];
          const tb = broadcastLookupByKey.get(tKey) || (tKey.startsWith('chzzk:') ? broadcastByVodNo.get(tKey.slice(6)) : null);
          if (tb) explicitTargets.push(tb);
        }
        let resolvedTargets = explicitTargets;
        if (!resolvedTargets.length && rel.date) {
          let dayHits = canonicalDayBroadcasts(rel.date);
          if (dayHits.length > 1 && shortOwnGames.length > 0) {
            const matched = dayHits.filter(b => shortOwnGames.some(g => (b.categories || []).map(canonicalCategory).includes(g)));
            if (matched.length > 0 && matched.length < dayHits.length) dayHits = matched;
          }
          resolvedTargets = dayHits;
        }
        const isInferredRel = Boolean(v._inferredScope || v.matchStatus === 'inferred' || /inferred/i.test(evText));
        const relScope = explicitTargets.length > 0
          ? (isInferredRel ? (v._inferredScope || 'inferred_broadcast') : 'single_day_broadcast')
          : (resolvedTargets.length > 1 ? 'same_day_shared' : (isInferredRel ? (v._inferredScope || 'inferred_broadcast') : 'single_day_broadcast'));
        const relMatchStatus = isInferredRel
          ? 'inferred'
          : ((v.matchStatus === 'verified' || v.matchStatus === 'verified_broadcast') ? 'verified_broadcast' : 'date_only');
        for (const tb of resolvedTargets) {
          if (shortEntryByBroadcastId.has(tb.id)) continue;
          shortEntryByBroadcastId.set(tb.id, {
            broadcast: tb,
            edit: {
              matchStatus: relMatchStatus,
              relationScope: relScope,
              intervalVerified: false,
              attributionTier: null,
              attribution: 'same-day-unattributed',
              verifiedIntervals: [],
            },
          });
        }
      }
      relatedEntries = [...shortEntryByBroadcastId.values()];
      if (relatedEntries.length === 1 && relatedEntries[0].edit.intervalVerified) {
        relatedEntries[0].edit.attribution = 'single-broadcast-verified';
        if (!relatedEntries[0].edit.attributionTier) relatedEntries[0].edit.attributionTier = 'single_broadcast_primary';
      } else if (relatedEntries.length > 1) {
        for (const entry of relatedEntries) {
          entry.edit.attribution = 'multi-broadcast-shared';
        }
      }
    }
    const relatedBroadcasts = relatedEntries.map(({ broadcast: b, edit: bEdit }) => {
      const firstReplay = b.links?.youtubeReplays?.[0] || null;
      return {
        broadcastId: b.id,
        broadcastDate: b.broadcastDate,
        broadcastTitle: b.displayTitle || b.title,
        categories: b.categories || [],
        eventIds: b.eventIds || [],
        vodUrl: b.links?.vod?.url || null,
        vodId: b.originalVodId || null,
        youtubeReplayUrl: firstReplay?.url || null,
        youtubeReplayExactClock: Boolean(firstReplay?.exactClockVerified),
        matchStatus: bEdit.matchStatus,
        relationScope: bEdit.relationScope || 'date_only',
        intervals: bEdit.verifiedIntervals || []
      };
    });
    const obs = latestObsByVideo.get(v.key);
    const titleCategories = v._titleCategories || detectTextCategories(v.title);
    const linkedBroadcastCats = new Set();
    for (const iv of verifiedIntervals) {
      const tb = iv.broadcastId ? broadcastLookupByKey.get(iv.broadcastId) : null;
      for (const c of tb?.categories || []) linkedBroadcastCats.add(canonicalCategory(c));
    }
    for (const { broadcast: b, edit: bEdit } of relatedEntries) {
      if (bEdit.relationScope !== 'same_day_shared' || bEdit.intervalVerified) {
        for (const c of b.categories || []) linkedBroadcastCats.add(canonicalCategory(c));
      }
    }
    const rawTopicCats = v._topicCategories || detectTextCategories(v.title);
    const explicitCats = Object.hasOwn(EXPLICIT_EDIT_CATEGORIES, v.videoId)
      ? EXPLICIT_EDIT_CATEGORIES[v.videoId]
      : (Array.isArray(v._explicitCategories) && v._explicitCategories.length ? v._explicitCategories : null);
    const sanitizedOwnCats = explicitCats
      ? [...explicitCats]
      : ((verifiedIntervals.length > 0 || relatedEntries.length > 0)
        ? rawTopicCats.filter(c => titleCategories.includes(c) || linkedBroadcastCats.has(canonicalCategory(c)))
        : rawTopicCats);
    const excludedCatSet = new Set(Array.isArray(v._excludedCategories) ? v._excludedCategories : []);
    const ownCategories = [...new Set(sanitizedOwnCats)].filter(c => !excludedCatSet.has(c));
    const ownGameCats = ownCategories.filter(c => c !== 'talk');
    const isWeeklyHighlight = /하이라이트|핫클립/.test(v.title || '');
    const ecCategories = new Set(ownCategories);
    const ecTopicActivityIds = new Set([...(v._topicActivityIds || []), ...(v._explicitActivityIds || [])]);
    const storyRulesObj = channelPack.taxonomy?.storyActivityRules || {};
    const mergeLinkedActivityIds = (ids = [], sourceBroadcast = null, ivList = []) => {
      for (const eid of ids) {
        if (isWeeklyHighlight && !(v._topicActivityIds || []).includes(eid)) continue;
        const storyRule = storyRulesObj[eid];
        if (storyRule) {
          const allowedCats = Array.isArray(storyRule.allowAliasCategories) && storyRule.allowAliasCategories.length
            ? storyRule.allowAliasCategories
            : (storyRule.category ? [storyRule.category] : []);
          const compileStoryRe = (pat) => {
            if (!pat || typeof pat !== 'string') return null;
            try { return new RegExp(pat); } catch { return null; }
          };
          const inclRe = compileStoryRe(storyRule.titleIncludePattern);
          const exclRe = compileStoryRe(storyRule.titleExcludePattern);
          const explicitTitleSignal = Boolean(inclRe && inclRe.test(v.title || ''));
          if (isWeeklyHighlight && !explicitTitleSignal) continue;
          const catOk = !allowedCats.length || !ownGameCats.length || ownGameCats.every(c => allowedCats.includes(c));
          if (!catOk || (exclRe && exclRe.test(v.title || ''))) {
            continue;
          }
        }
        if (!ivList.length && !(v._topicActivityIds || []).includes(eid) && (sourceBroadcast?.categories || []).length > 1) {
          if (lolTournamentEventSet.has(eid)) {
            if (/결혼식|메이플|구스\s*구스|라이어|동물\s*울음/.test(v.title || '') || (ownGameCats.length > 0 && !ownGameCats.includes('리그 오브 레전드'))) {
              continue;
            }
          }
          const guardedCats = specialCategoryGuards[eid];
          if (Array.isArray(guardedCats) && guardedCats.length > 0 && ownGameCats.length > 0 && !ownGameCats.some(c => guardedCats.includes(c))) continue;
        }
        ecTopicActivityIds.add(eid);
      }
    };
    const mergeLinkedCategories = (cats = [], sourceBroadcast = null, ivList = []) => {
      if (ownGameCats.length > 0 && !isWeeklyHighlight) return;
      if (!isWeeklyHighlight && ownCategories.includes('talk') && ownGameCats.length === 0) {
        if (cats.includes('talk')) ecCategories.add('talk');
        return;
      }
      if (isWeeklyHighlight) return;
      const nonTalk = cats.filter(c => c !== 'talk');
      if (nonTalk.length === 1 && nonTalk[0] !== '종합 게임') {
        ecCategories.add(nonTalk[0]);
        return;
      }
      const chapters = Array.isArray(sourceBroadcast?.gameChapters) ? sourceBroadcast.gameChapters : [];
      if (ivList.length && chapters.length) {
        for (const iv of ivList) {
          // Chapters are offsets on the original CHZZK VOD, not a second recording.
          if (iv.sourcePlatform !== 'chzzk' || !sourceBroadcast.originalVodId ||
              String(iv.sourceVideoId) !== String(sourceBroadcast.originalVodId)) continue;
          const ivStart = Number(iv.sourceStart ?? iv.source_start_sec);
          const ivEnd = Number(iv.sourceEnd ?? iv.source_end_sec);
          if (!Number.isFinite(ivStart) || !Number.isFinite(ivEnd)) continue;
          for (const ch of chapters) {
            const chCat = canonicalCategory(ch.category || '');
            if (!chCat || chCat === 'talk' || chCat === '종합 게임') continue;
            if (ivEnd > ch.startSeconds && ivStart < ch.endSeconds) ecCategories.add(chCat);
          }
        }
      }
    };
    const ivsByBroadcastId = new Map();
    for (const iv of verifiedIntervals) {
      if (!iv.broadcastId) continue;
      if (!ivsByBroadcastId.has(iv.broadcastId)) ivsByBroadcastId.set(iv.broadcastId, []);
      ivsByBroadcastId.get(iv.broadcastId).push(iv);
    }
    for (const [bId, ivList] of ivsByBroadcastId.entries()) {
      const tb = broadcastLookupByKey.get(bId) || null;
      mergeLinkedCategories(tb?.categories || [], tb, ivList);
      mergeLinkedActivityIds(tb?.eventIds || [], tb, ivList);
    }
    const multiEntryGames = relatedEntries.length > 1
      ? new Set(relatedEntries.flatMap(({ broadcast: rb }) => (rb.categories || []).filter(c => c !== 'talk' && c !== '종합 게임')))
      : null;
    for (const { broadcast: b, edit: bEdit } of relatedEntries) {
      if (bEdit.relationScope !== 'same_day_shared' || bEdit.intervalVerified) {
        const allowMerge = !multiEntryGames || multiEntryGames.size <= 1 || (bEdit.verifiedIntervals && bEdit.verifiedIntervals.length > 0);
        if (allowMerge) mergeLinkedCategories(b.categories || [], b, bEdit.verifiedIntervals || []);
        mergeLinkedActivityIds(b.eventIds || [], b, bEdit.verifiedIntervals || []);
      }
    }
    const eventMetaById = new Map(events.map(ev => [ev.id, ev]));
    const nonVarietyServerSet = new Set(channelPack.taxonomy?.nonVarietyServerIds || []);
    for (const [storyId, storyRule] of Object.entries(storyRulesObj)) {
      if (!storyRule?.isPrimaryStory || !ecTopicActivityIds.has(storyId)) continue;
      if (![...ecTopicActivityIds].some(id => nonVarietyServerSet.has(id) || eventMetaById.get(id)?.activityType === 'server')) continue;
      let inclRe = null;
      try { inclRe = storyRule.titleIncludePattern ? new RegExp(storyRule.titleIncludePattern) : null; } catch { inclRe = null; }
      if ((!inclRe || !inclRe.test(v.title || '')) && !/하이라이트|핫클립/.test(v.title || '')) {
        ecTopicActivityIds.delete(storyId);
      }
    }
    for (const tid of [...(EXPLICIT_EDIT_COLLAB_TOPICS[v.videoId] || []), ...(v._explicitActivityIds || [])]) {
      ecTopicActivityIds.add(tid);
    }
    for (const excludedId of [...(EXCLUDED_EDIT_COLLAB_TOPICS[v.videoId] || []), ...(v._excludedActivityIds || [])]) {
      ecTopicActivityIds.delete(excludedId);
    }
    for (const excludedCat of v._excludedCategories || []) {
      ecCategories.delete(excludedCat);
    }
    const preCatalogTargets = INFERRED_PRECATALOG_REPLAY_TARGETS[v.videoId] || null;
    const sourceReplays = [];
    const seenReplayIds = new Set();
    for (const target of preCatalogTargets || []) {
      if (target?.chzzkVodId) {
        const chzId = String(target.chzzkVodId).trim();
        const chzKey = `chzzk:${chzId}`;
        if (!chzId || seenReplayIds.has(chzKey)) continue;
        const chzVid = videosByKey.get(chzKey) || null;
        if (chzVid && (chzVid.matchStatus === 'held' || chzVid.playbackStatus === 'withdrawn')) continue;
        seenReplayIds.add(chzKey);
        const chzObs = chzVid ? latestObsByVideo.get(chzVid.key) : null;
        sourceReplays.push({
          platform: 'chzzk',
          videoId: chzId,
          url: chzVid?.url || `https://chzzk.naver.com/video/${chzId}`,
          title: chzVid?.title || target.title || `치지직 다시보기 ${chzId}`,
          thumbnailUrl: chzVid?.thumbnailUrl || null,
          durationSeconds: chzVid?.durationSeconds ?? null,
          broadcastDate: target.broadcastDate || null,
          publishedDate: chzVid?.publishedOn || target.broadcastDate || null,
          playbackStatus: chzVid?.playbackStatus || 'playable',
          ...(chzObs?.view_count != null ? { viewCount: chzObs.view_count } : {})
        });
        continue;
      }
      if (!target?.replayVideoId || seenReplayIds.has(target.replayVideoId)) continue;
      const repVid = videosByKey.get(`youtube:${target.replayVideoId}`);
      if (!repVid || repVid.matchStatus === 'held' || repVid.playbackStatus === 'withdrawn' || !isEligiblePublicReplayVideo(repVid)) continue;
      seenReplayIds.add(target.replayVideoId);
      const repObs = latestObsByVideo.get(repVid.key);
      sourceReplays.push({
        videoId: repVid.videoId,
        url: repVid.url,
        title: repVid.title,
        thumbnailUrl: repVid.thumbnailUrl || null,
        durationSeconds: repVid.durationSeconds ?? null,
        broadcastDate: target.broadcastDate || null,
        publishedDate: repVid.publishedOn || null,
        playbackStatus: repVid.playbackStatus || 'playable',
        ...(repObs?.view_count != null ? { viewCount: repObs.view_count } : {})
      });
    }
    const episodeIntervals = verifiedIntervals.filter(iv => iv.attributionTier !== 'partial_interval_only' && iv.attributionTier !== 'interval_only_clip');
    const hasOnlyClipIntervals = verifiedIntervals.length > 0 && episodeIntervals.length === 0;
    const preCatalogDates = preCatalogTargets
      ? [...new Set(preCatalogTargets.map(t => t.broadcastDate).filter(Boolean))].sort()
      : [];
    const actMatchedRb = ecTopicActivityIds.size > 0 && episodeIntervals.length === 0
      ? relatedBroadcasts.find(rb => (rb.eventIds || []).some(id => ecTopicActivityIds.has(id)))
      : null;
    const explicitBroadcastEditDate = v.relations.find(r => r.relation === 'broadcast_edit' && !v._inferredScope)?.date || null;
    const linkedDate = episodeIntervals[0]?.broadcastDate || actMatchedRb?.broadcastDate || explicitBroadcastEditDate || v.relations.find(r => r.relation === 'broadcast_edit')?.date || relatedBroadcasts[0]?.broadcastDate || preCatalogDates[0] || null;
    const hasAnySessionInferredIntervals = episodeIntervals.some(
      iv => iv.assemblyRevision === 'vtt-8gram-replay-session-inferred-v2',
    );
    const allEpisodeIntervalsSessionVerified =
      episodeIntervals.length > 0 && !hasAnySessionInferredIntervals;
    const isInferredEdit = Boolean(v._inferredScope) || hasAnySessionInferredIntervals || v.matchStatus === 'inferred';
    const isPreCatalogLink = !episodeIntervals.length && !relatedBroadcasts.length && preCatalogDates.length > 0;
    const ecMatchStatus = allEpisodeIntervalsSessionVerified && v.matchStatus !== 'inferred'
      ? 'verified'
      : (hasAnySessionInferredIntervals
          ? 'inferred'
          : (isInferredEdit
              ? ((v.matchStatus === 'inferred' || v._inferredScope === 'inferred_activity') ? 'inferred' : (relatedBroadcasts.length > 1 ? 'multi_broadcast' : 'date_only'))
              : (relatedBroadcasts.length
                  ? relatedBroadcasts[0].matchStatus
                  : (isPreCatalogLink
                      ? (preCatalogDates.length > 1 ? 'multi_broadcast' : 'date_only')
                      : (v.matchStatus || 'unmatched')))));
    const ecAttributionTier = hasOnlyClipIntervals && !relatedBroadcasts.length && !explicitBroadcastEditDate
      ? 'partial_interval_only'
      : ((!isInferredEdit && (episodeIntervals[0]?.attributionTier || relatedEntries[0]?.edit?.attributionTier)) || null);
    const ecAttribution = relatedEntries[0]?.edit?.attribution || (verifiedIntervals.length ? 'interval-only-not-whole-video' : 'unmatched');
    const explicitEditRelDates = [...new Set((v.relations || []).filter(r => r.relation === 'broadcast_edit' && !v._inferredScope).map(r => r.date).filter(Boolean))].sort();
    const allBroadcastRelDates = [...new Set([
      ...explicitEditRelDates,
      ...relatedBroadcasts.map(rb => rb.broadcastDate).filter(Boolean),
      ...preCatalogDates,
    ])].sort();
    const targetCandidateList = isShort ? shortCandidates : editCandidates;
    targetCandidateList.push({
      id: v.key,
      videoId: v.videoId,
      channelId: v.channelId,
      title: v.title,
      ...(typeof v.topicHint === 'string' && v.topicHint.trim() ? { topicHint: v.topicHint.trim() } : {}),
      ...(Array.isArray(v._excludedActivityIds) && v._excludedActivityIds.length ? { excludedActivityIds: [...v._excludedActivityIds] } : {}),
      ...(v.curationSource ? { curationSource: v.curationSource } : (v._contentCuration?.curationSource ? { curationSource: v._contentCuration.curationSource } : {})),
      ...(v._contentCuration?.isKey ? { isContentKey: true } : {}),
      ...(v._contentCuration?.roleLabel ? { roleLabel: String(v._contentCuration.roleLabel) } : {}),
      ...(v._contentCuration?.whyWatch ? { whyWatch: String(v._contentCuration.whyWatch) } : {}),
      ...(v.managerLocked ? { managerLocked: true } : {}),
      ...(v.agentStandaloneLocked ? { agentStandaloneLocked: true } : {}),
      url: v.url,
      thumbnailUrl: v.thumbnailUrl,
      durationSeconds: v.durationSeconds,
      publishedDate: v.publishedOn,
      publishedAt: v.publishedAt ?? null,
      broadcastDate: linkedDate,
      ...(allBroadcastRelDates.length ? { broadcastDates: allBroadcastRelDates } : {}),
      broadcastId: episodeIntervals[0]?.broadcastId || actMatchedRb?.broadcastId || relatedBroadcasts[0]?.broadcastId || null,
      categories: [...ecCategories],
      ownCategories,
      topicActivityIds: [...ecTopicActivityIds],
      videoKind: isShort ? 'youtube_short' : (v.videoKind || 'youtube_edit'),
      ...(isShort ? { isShort: true } : {}),
      playbackStatus: v.playbackStatus || 'unverified',
      dateCandidateOnly: ecMatchStatus === 'date_only' || isInferredEdit || isPreCatalogLink,
      episodeVerified: !isInferredEdit && !isPreCatalogLink && !hasOnlyClipIntervals && (allEpisodeIntervalsSessionVerified || ecAttributionTier === 'single_broadcast_primary'),
      intervalVerified: verifiedIntervals.length > 0,
      attribution: ecAttribution,
      usedForSelection: !isInferredEdit && !isPreCatalogLink && !hasOnlyClipIntervals && ecAttribution === 'single-broadcast-verified',
      matchStatus: ecMatchStatus,
      attributionTier: ecAttributionTier,
      ...(hasAnySessionInferredIntervals ? { relationScope: 'vodmatch_replay_session_inferred' } : (hasOnlyClipIntervals ? { relationScope: 'vodmatch_interval_only' } : (v._inferredScope ? { relationScope: v._inferredScope } : (isPreCatalogLink ? { relationScope: 'precatalog_youtube_replay' } : {})))),
      verifiedIntervals,
      relatedBroadcasts,
      ...(sourceReplays.length ? { sourceReplays } : {}),
      ...(obs ? {
        metrics: {
          ...(obs.view_count != null ? { views: { platform: 'YouTube', kind: 'video_views', value: obs.view_count, ageBucket: observationAgeBucket(v.publishedOn, obs.observed_at), targetVideoId: v.videoId, targetUrl: v.url, observedAt: obs.observed_at, sourceId: obs.source_id, attribution: ecAttribution, usedForSelection: ecAttribution === 'single-broadcast-verified' } } : {}),
          ...(obs.like_count != null ? { likes: { platform: 'YouTube', kind: 'video_likes', value: obs.like_count, ageBucket: observationAgeBucket(v.publishedOn, obs.observed_at), targetVideoId: v.videoId, targetUrl: v.url, observedAt: obs.observed_at, sourceId: obs.source_id, attribution: ecAttribution, usedForSelection: ecAttribution === 'single-broadcast-verified' } } : {})
        }
      } : {})
    });
  }

  // Keep per-broadcast edit links aligned with sanitized editCandidate categories/topics
  // so stale YouTube searchText tags (e.g. 스타크래프트2 on 8OENM5DBJ2w) do not leak onto b.links.edits.
  const ecByVideoId = new Map(editCandidates.map(ec => [ec.videoId, ec]));
  for (const b of broadcasts) {
    for (const ed of b.links?.edits || []) {
      const ec = ecByVideoId.get(ed.videoId);
      if (!ec) continue;
      ed.categories = [...(ec.categories || [])];
      ed.topicActivityIds = [...(ec.topicActivityIds || [])];
      if (ec.topicHint) ed.topicHint = ec.topicHint;
      if (ec.excludedActivityIds?.length) ed.excludedActivityIds = [...ec.excludedActivityIds];
      if (ec.curationSource) ed.curationSource = ec.curationSource;
      if (ec.managerLocked) ed.managerLocked = true;
      if (ec.agentStandaloneLocked) ed.agentStandaloneLocked = true;
    }
  }

  // Structural same-day shared edit ownership pruning:
  // If an edit appears across >=2 sibling broadcasts on the same local date without distinct
  // verifiedIntervals proving both, keep it only on category-matching siblings (when a proper
  // subset matches ownCategories), or remove unverified same_day_shared copies across mutually
  // disjoint siblings so neither falsely claims ownership.
  {
    const broadcastsByDay = new Map();
    for (const b of broadcasts) {
      if (!b.broadcastDate) continue;
      if (!broadcastsByDay.has(b.broadcastDate)) broadcastsByDay.set(b.broadcastDate, []);
      broadcastsByDay.get(b.broadcastDate).push(b);
    }
    for (const sibs of broadcastsByDay.values()) {
      if (sibs.length < 2) continue;
      const editOwners = new Map();
      for (const b of sibs) {
        for (const ed of (b.links?.edits || [])) {
          if (!ed?.videoId) continue;
          if (!editOwners.has(ed.videoId)) editOwners.set(ed.videoId, []);
          editOwners.get(ed.videoId).push({ b, ed });
        }
      }
      for (const [vidId, hits] of editOwners.entries()) {
        if (hits.length < 2) continue;
        if (hits.every(h => Array.isArray(h.ed.verifiedIntervals) && h.ed.verifiedIntervals.length > 0)) continue;
        const ec = ecByVideoId.get(vidId);
        const rawOwn = (ec?.ownCategories?.length ? ec.ownCategories : (hits[0].ed.ownCategories || []));
        const ownNonTalk = [...new Set(rawOwn.map(c => canonicalCategory(c)).filter(c => c && c !== 'talk' && c !== '종합 게임'))];
        if (ownNonTalk.length > 0) {
          const matching = hits.filter(h => ownNonTalk.some(c => (h.b.categories || []).map(x => canonicalCategory(x)).includes(c)));
          if (matching.length > 0 && matching.length < hits.length) {
            const dropIds = new Set(hits.filter(h => !matching.includes(h)).map(h => h.b.id));
            for (const b of sibs) {
              if (dropIds.has(b.id) && Array.isArray(b.links?.edits)) {
                b.links.edits = b.links.edits.filter(ed => ed.videoId !== vidId);
              }
            }
            if (ec && Array.isArray(ec.relatedBroadcasts)) {
              ec.relatedBroadcasts = ec.relatedBroadcasts.filter(rb => !dropIds.has(rb.broadcastId));
            }
          }
        } else if (hits.every(h => h.ed.relationScope === 'same_day_shared')) {
          const catSets = hits.map(h => new Set((h.b.categories || []).map(x => canonicalCategory(x)).filter(x => x && x !== 'talk')));
          const hasDisjointPair = catSets.some((sA, i) => sA.size > 0 && catSets.some((sB, j) => j > i && sB.size > 0 && ![...sA].some(c => sB.has(c))));
          if (hasDisjointPair) {
            const dropIds = new Set(hits.map(h => h.b.id));
            for (const b of sibs) {
              if (dropIds.has(b.id) && Array.isArray(b.links?.edits)) {
                b.links.edits = b.links.edits.filter(ed => ed.videoId !== vidId);
              }
            }
            if (ec && Array.isArray(ec.relatedBroadcasts)) {
              ec.relatedBroadcasts = ec.relatedBroadcasts.filter(rb => !dropIds.has(rb.broadcastId));
            }
          }
        }
      }
    }
  }

  // Generalized back-propagation of middle-segment game categories from verified/episode-linked
  // non-compilation edits (ownCategories) and timeline/comment chapters into broadcast.categories.
  for (const b of broadcasts) {
    const aux = broadcastAuxById.get(b.id) || {};
    const existingCats = Array.isArray(b.categories) ? b.categories : [];
    const backpropCats = [];
    const pushBackpropCat = (rawCat) => {
      const canon = canonicalCategory(rawCat);
      if (!canon || canon === 'talk') return;
      if (!backpropCats.includes(canon)) backpropCats.push(canon);
    };

    for (const ed of b.links?.edits || []) {
      if (!ed || ed.matchStatus === 'held' || ed.relationScope === 'same_day_shared') continue;
      if (/하이라이트|핫클립|총집편/.test(ed.title || '')) continue;
      const ec = ecByVideoId.get(ed.videoId);
      const srcCats = ec?.ownCategories || ed.ownCategories || ec?.categories || ed.categories || [];
      for (const c of srcCats) pushBackpropCat(c);
      const vidObj = videosByKey.get(`youtube:${ed.videoId}`);
      if (vidObj?._rawChapterText) {
        for (const c of extractTimestampChapterCategories(vidObj._rawChapterText)) pushBackpropCat(c);
      }
    }
    for (const ch of b.gameChapters || []) {
      if (ch?.category) pushBackpropCat(ch.category);
      if (ch?.title) for (const c of detectTextCategories(ch.title)) pushBackpropCat(c);
    }
    for (const sc of b.links?.scenes || []) {
      if (sc?.title || sc?.shortTitle) {
        for (const c of detectTextCategories(`${sc.title || ''} ${sc.shortTitle || ''}`)) pushBackpropCat(c);
      }
    }
    if (b.whatHappened) {
      for (const c of extractTimestampChapterCategories(b.whatHappened)) pushBackpropCat(c);
    }
    for (const rep of b.links?.youtubeReplays || []) {
      if (!rep || rep.matchStatus === 'held' || rep.relationScope === 'same_day_shared' || rep.relationScope === 'combined_day_broadcast') continue;
      const repVid = videosByKey.get(`youtube:${rep.videoId}`);
      if (repVid?._rawChapterText) {
        for (const c of extractTimestampChapterCategories(repVid._rawChapterText)) pushBackpropCat(c);
      }
    }

    const specificBackprop = backpropCats.filter(c => c !== '종합 게임');
    const toAdd = specificBackprop.length > 0 ? specificBackprop : backpropCats;
    const prevSet = new Set(existingCats);
    const mergedCats = [...existingCats];
    let addedNew = false;
    for (const c of toAdd) {
      if (!prevSet.has(c)) {
        mergedCats.push(c);
        prevSet.add(c);
        addedNew = true;
      }
    }
    if (!addedNew) continue;

    b.categories = mergedCats;
    const rebuiltSegs = buildBroadcastContentSegments({
      categories: mergedCats,
      eventIds: b.eventIds || [],
      title: b.title || '',
      rawTitle: aux.rawTitle || '',
      vodTitle: aux.safeVodTitle || '',
      curationTitle: (b.displayTitle && b.displayTitle !== b.title) ? b.displayTitle : '',
      youtubeReplays: b.links?.youtubeReplays || [],
      contentChanges: b.contentChanges || [],
      closingVodTitleBledToNext: Boolean(aux.closingVodTitleBledToNext)
    });
    for (const c of specificBackprop) {
      if (!rebuiltSegs.some(sg => canonicalCategory(sg?.category || '') === c)) {
        rebuiltSegs.push({
          category: c,
          eventIds: [],
          title: categoryDisplayLabel(c) || c,
          startOffsetSec: null,
          durationSec: null,
          source: 'edit_backprop'
        });
      }
    }
    if (rebuiltSegs.length) b.contentSegments = rebuiltSegs;
    const updatedCtx = buildConciseBroadcastContext({
      categories: mergedCats,
      gameChapters: b.gameChapters || [],
      changes: aux.cleanChanges || b.contentChanges || [],
      durationSeconds: b.durationSeconds
    });
    if (updatedCtx) b.viewerContext = updatedCtx;
  }

  // Enrich contentSegments across ALL broadcasts:
  // 1) Merge parsed timestamp chapters from description/whatHappened/non-shared full replays.
  // 2) Backfill missing startOffsetSec from matching gameChapters or verifiedIntervals.
  // 3) Attach concise editTitleHint onto bare edit_backprop segments.
  for (const b of broadcasts) {
    const segs = Array.isArray(b.contentSegments) ? [...b.contentSegments] : [];
    const chapterSources = [b.whatHappened || ''];
    for (const rep of b.links?.youtubeReplays || []) {
      if (!rep || rep.matchStatus === 'held' || rep.relationScope === 'same_day_shared' || rep.relationScope === 'combined_day_broadcast') continue;
      const repVid = videosByKey.get(`youtube:${rep.videoId}`);
      if (repVid?._rawChapterText) chapterSources.push(repVid._rawChapterText);
    }
    const chzzkVidObj = b.originalVodId ? videosByKey.get(`chzzk:${b.originalVodId}`) : null;
    if (chzzkVidObj?._rawChapterText) chapterSources.push(chzzkVidObj._rawChapterText);
    for (const txt of chapterSources) {
      for (const tch of parseTimestampChapters(txt)) {
        const chCat = tch.categories[0] || '';
        const existing = chCat ? segs.find(s => canonicalCategory(s?.category || '') === chCat) : null;
        if (existing) {
          if (existing.startOffsetSec == null && Number.isFinite(tch.startOffsetSec)) existing.startOffsetSec = tch.startOffsetSec;
          if ((existing.source === 'edit_backprop' || !existing.title) && tch.title) existing.title = tch.title;
        } else if (chCat && !segs.some(s => s.startOffsetSec === tch.startOffsetSec)) {
          segs.push({
            category: chCat,
            eventIds: [],
            title: tch.title || categoryDisplayLabel(chCat) || chCat,
            startOffsetSec: tch.startOffsetSec,
            durationSec: null,
            source: 'chapter'
          });
        }
      }
    }
    for (const seg of segs) {
      if (!seg?.category || seg.category === 'talk') continue;
      const segCat = canonicalCategory(seg.category);
      if (seg.startOffsetSec == null) {
        const chMatch = (b.gameChapters || []).find(ch => canonicalCategory(ch?.category || '') === segCat && Number.isFinite(ch?.offsetSeconds) && ch.offsetSeconds >= 0);
        if (chMatch) {
          seg.startOffsetSec = Math.floor(chMatch.offsetSeconds);
        } else {
          const ivStarts = [];
          for (const ed of b.links?.edits || []) {
            if (!ed || ed.matchStatus === 'held' || !Array.isArray(ed.verifiedIntervals) || !ed.verifiedIntervals.length) continue;
            const ec = ecByVideoId.get(ed.videoId);
            const rawCats = [...new Set([...(ec?.ownCategories || ed.ownCategories || []), ...(ec?.categories || ed.categories || [])].map(c => canonicalCategory(c)).filter(c => c && c !== 'talk'))];
            if (rawCats.length === 1 && rawCats[0] === segCat) {
              for (const iv of ed.verifiedIntervals) {
                const sec = Number.isFinite(iv?.sourceSeekSec) ? iv.sourceSeekSec : (Number.isFinite(iv?.sourceStart) ? Math.floor(iv.sourceStart) : null);
                if (sec != null && sec >= 0) ivStarts.push(sec);
              }
            }
          }
          if (ivStarts.length) seg.startOffsetSec = Math.min(...ivStarts);
        }
      }
      if (seg.source === 'edit_backprop' && !seg.editTitleHint) {
        const matchingEdit = (b.links?.edits || []).find(ed => {
          if (!ed || ed.matchStatus === 'held' || /하이라이트|핫클립|총집편/.test(ed.title || '')) return false;
          const ec = ecByVideoId.get(ed.videoId);
          const rawCats = [...new Set([...(ec?.ownCategories || ed.ownCategories || []), ...(ec?.categories || ed.categories || [])].map(c => canonicalCategory(c)).filter(c => c && c !== 'talk'))];
          return rawCats.length === 1 && rawCats[0] === segCat;
        });
        if (matchingEdit?.title) {
          const cleaned = cleanSegmentClauseText(matchingEdit.title);
          if (cleaned) seg.editTitleHint = cleaned.length > 42 ? cleaned.slice(0, 41) + '…' : cleaned;
        }
      }
    }
    if (segs.length) {
      b.contentSegments = sortSegmentsChronologically(segs);
    }
  }

  // Standalone / catalog YouTube full replays (date_only or unmatched to broadcastRecords, e.g. 2025-11/2026 replays)
  const replayCandidates = [];
  for (const v of videosByKey.values()) {
    if (v.platform !== 'youtube' || v.matchStatus === 'held' || v.playbackStatus === 'withdrawn') continue;
    if (!isFullReplayVideo(v) || !isEligiblePublicReplayVideo(v)) continue;
    const relatedEntries = broadcastsByReplayVideoId.get(v.videoId) || [];
    const replayDates = (v.relations || []).filter(r => r.relation === 'broadcast_replay').map(r => r.date).sort();
    const bDate = replayDates[0] || relatedEntries[0]?.broadcast?.broadcastDate || null;
    if (!relatedEntries.length && (!bDate || bDate < minVideoDate) && (!v.publishedOn || v.publishedOn < minVideoDate)) continue;
    const obs = latestObsByVideo.get(v.key);
    const repCategories = new Set(v._topicCategories || detectTextCategories(v.title));
    const repTopicActs = new Set(v._topicActivityIds || []);
    for (const { broadcast: b } of relatedEntries) {
      for (const c of b.categories || []) repCategories.add(c);
      for (const eid of b.eventIds || []) repTopicActs.add(eid);
    }
    const repAttr = relatedEntries[0]?.replay?.attribution || 'date-only-unattributed';
    replayCandidates.push({
      id: v.key,
      videoId: v.videoId,
      channelId: v.channelId,
      title: v.title,
      ...(typeof v.topicHint === 'string' && v.topicHint.trim() ? { topicHint: v.topicHint.trim() } : {}),
      ...(Array.isArray(v._excludedActivityIds) && v._excludedActivityIds.length ? { excludedActivityIds: [...v._excludedActivityIds] } : {}),
      ...(v.curationSource ? { curationSource: v.curationSource } : (v._contentCuration?.curationSource ? { curationSource: v._contentCuration.curationSource } : {})),
      ...(v._contentCuration?.isKey ? { isContentKey: true } : {}),
      ...(v._contentCuration?.roleLabel ? { roleLabel: String(v._contentCuration.roleLabel) } : {}),
      ...(v._contentCuration?.whyWatch ? { whyWatch: String(v._contentCuration.whyWatch) } : {}),
      ...(v.managerLocked ? { managerLocked: true } : {}),
      ...(v.agentStandaloneLocked ? { agentStandaloneLocked: true } : {}),
      url: v.url,
      thumbnailUrl: v.thumbnailUrl,
      durationSeconds: v.durationSeconds,
      publishedDate: v.publishedOn,
      publishedAt: v.publishedAt ?? null,
      broadcastDate: replayDates[0] || relatedEntries[0]?.broadcast?.broadcastDate || null,
      broadcastDates: replayDates,
      broadcastId: relatedEntries[0]?.broadcast?.id || null,
      categories: [...repCategories],
      topicActivityIds: [...repTopicActs],
      videoKind: 'youtube_full_replay',
      playbackStatus: v.playbackStatus || 'unverified',
      exactClockVerified: relatedEntries.some(x => x.replay.exactClockVerified),
      episodeVerified: relatedEntries.some(x => x.replay.episodeVerified),
      dateCandidateOnly: !relatedEntries.some(x => x.replay.exactClockVerified),
      attribution: repAttr,
      usedForSelection: relatedEntries.some(x => x.replay.usedForSelection),
      matchStatus: v.matchStatus || 'date_only',
      ...(obs ? {
        metrics: {
          ...(obs.view_count != null ? { views: { platform: 'YouTube', kind: 'video_views', value: obs.view_count, ageBucket: observationAgeBucket(v.publishedOn, obs.observed_at), targetVideoId: v.videoId, targetUrl: v.url, observedAt: obs.observed_at, sourceId: obs.source_id, attribution: repAttr, usedForSelection: false } } : {}),
          ...(obs.like_count != null ? { likes: { platform: 'YouTube', kind: 'video_likes', value: obs.like_count, ageBucket: observationAgeBucket(v.publishedOn, obs.observed_at), targetVideoId: v.videoId, targetUrl: v.url, observedAt: obs.observed_at, sourceId: obs.source_id, attribution: repAttr, usedForSelection: false } } : {})
        }
      } : {})
    });
  }
  const highlightEditCandidates = editCandidates.filter(e => !otIsStandaloneVideo(e));
  const editViewCohort = scoreAdaptiveMetricCohort(
    highlightEditCandidates.map(e => ({
      key: e.id,
      value: e.metrics?.views?.value ?? null,
      publishedAt: e.publishedAt ?? null,
      publishedOn: e.publishedDate ?? null,
      observedAt: e.metrics?.views?.observedAt ?? null
    })),
    { tauHours: scoringProfile.tauHours, profile: scoringProfile, nowMs: now }
  );
  const editLikeCohort = scoreAdaptiveMetricCohort(
    highlightEditCandidates.map(e => ({
      key: e.id,
      value: e.metrics?.likes?.value ?? null,
      publishedAt: e.publishedAt ?? null,
      publishedOn: e.publishedDate ?? null,
      observedAt: e.metrics?.likes?.observedAt ?? null
    })),
    { tauHours: scoringProfile.tauHours, profile: scoringProfile, nowMs: now }
  );

  // Populate mature view/like values before calling Open-Tail cohort scorer.
  const matureEditMetaById = new Map();
  for (const e of editCandidates) {
    const vMat = editViewCohort.matureValues.get(e.id);
    const vFac = editViewCohort.maturityFactors.get(e.id);
    if (e.metrics?.views && Number.isFinite(vMat)) {
      e.metrics.views.matureValue = vMat;
      e.metrics.views.maturityFactor = vFac;
    }
    const lMat = editLikeCohort.matureValues.get(e.id);
    const lFac = editLikeCohort.maturityFactors.get(e.id);
    if (e.metrics?.likes && Number.isFinite(lMat)) {
      e.metrics.likes.matureValue = lMat;
      e.metrics.likes.maturityFactor = lFac;
    }
    matureEditMetaById.set(e.videoId, { vMat, vFac, lMat, lFac, rec: null });
  }
  const editOt = scoreEditOpenTailCohort(editCandidates, {
    replayPoolCount: broadcasts.length,
    scoringProfile
  });
  for (const e of editCandidates) {
    const ot = editOt.results.get(e);
    e.editRecommendationScore = (ot && ot.hasSignal && Number.isFinite(ot.score)) ? ot.score : null;
    const meta = matureEditMetaById.get(e.videoId);
    if (meta) meta.rec = e.editRecommendationScore;
  }
  editCandidates.sort((a, b) =>
    ((b.verifiedIntervals.length > 0 ? 1 : 0) - (a.verifiedIntervals.length > 0 ? 1 : 0)) ||
    ((b.relatedBroadcasts.length > 0 ? 1 : 0) - (a.relatedBroadcasts.length > 0 ? 1 : 0)) ||
    ((b.editRecommendationScore ?? -1) - (a.editRecommendationScore ?? -1)) ||
    ((editViewCohort.matureValues.get(b.id) ?? b.metrics?.views?.value ?? -1) - (editViewCohort.matureValues.get(a.id) ?? a.metrics?.views?.value ?? -1)) ||
    String(b.publishedAt || b.publishedDate || '').localeCompare(String(a.publishedAt || a.publishedDate || '')) ||
    a.videoId.localeCompare(b.videoId)
  );
  for (const b of broadcasts) {
    for (const ed of b.links?.edits || []) {
      const m = matureEditMetaById.get(ed.videoId);
      if (!m) continue;
      if (ed.metrics?.views && Number.isFinite(m.vMat)) {
        ed.metrics.views.matureValue = m.vMat;
        ed.metrics.views.maturityFactor = m.vFac;
      }
      if (ed.metrics?.likes && Number.isFinite(m.lMat)) {
        ed.metrics.likes.matureValue = m.lMat;
        ed.metrics.likes.maturityFactor = m.lFac;
      }
      ed.editRecommendationScore = m.rec;
    }
  }

  const highlightShortCandidates = shortCandidates.filter(s => !otIsStandaloneVideo(s));
  const shortViewCohort = scoreAdaptiveMetricCohort(
    highlightShortCandidates.map(s => ({
      key: s.id,
      value: s.metrics?.views?.value ?? null,
      publishedAt: s.publishedAt ?? null,
      publishedOn: s.publishedDate ?? null,
      observedAt: s.metrics?.views?.observedAt ?? null
    })),
    { tauHours: scoringProfile.shortTauHours, profile: scoringProfile, nowMs: now }
  );
  const shortLikeCohort = scoreAdaptiveMetricCohort(
    highlightShortCandidates.map(s => ({
      key: s.id,
      value: s.metrics?.likes?.value ?? null,
      publishedAt: s.publishedAt ?? null,
      publishedOn: s.publishedDate ?? null,
      observedAt: s.metrics?.likes?.observedAt ?? null
    })),
    { tauHours: scoringProfile.shortTauHours, profile: scoringProfile, nowMs: now }
  );
  for (const s of shortCandidates) {
    const vMat = shortViewCohort.matureValues.get(s.id);
    const vFac = shortViewCohort.maturityFactors.get(s.id);
    if (s.metrics?.views && Number.isFinite(vMat)) {
      s.metrics.views.matureValue = vMat;
      s.metrics.views.maturityFactor = vFac;
    }
    const lMat = shortLikeCohort.matureValues.get(s.id);
    const lFac = shortLikeCohort.maturityFactors.get(s.id);
    if (s.metrics?.likes && Number.isFinite(lMat)) {
      s.metrics.likes.matureValue = lMat;
      s.metrics.likes.maturityFactor = lFac;
    }
  }
  const shortOt = scoreShortOpenTailCohort(shortCandidates, { scoringProfile });
  for (const s of shortCandidates) {
    const ot = shortOt.results.get(s);
    const scoreVal = (ot && ot.hasSignal && Number.isFinite(ot.score)) ? ot.score : null;
    s.shortRecommendationScore = scoreVal;
    s.editRecommendationScore = scoreVal;
  }
  shortCandidates.sort((a, b) =>
    ((b.shortRecommendationScore ?? -1) - (a.shortRecommendationScore ?? -1)) ||
    ((shortViewCohort.matureValues.get(b.id) ?? b.metrics?.views?.value ?? -1) - (shortViewCohort.matureValues.get(a.id) ?? a.metrics?.views?.value ?? -1)) ||
    String(b.publishedAt || b.publishedDate || '').localeCompare(String(a.publishedAt || a.publishedDate || '')) ||
    a.videoId.localeCompare(b.videoId)
  );

  const replayViewCohort = scoreAdaptiveMetricCohort(
    replayCandidates.map(r => ({
      key: r.id,
      value: r.metrics?.views?.value ?? null,
      publishedAt: r.publishedAt ?? null,
      publishedOn: r.publishedDate ?? null,
      observedAt: r.metrics?.views?.observedAt ?? null
    })),
    { tauHours: scoringProfile.vodTauHours, profile: scoringProfile, nowMs: now, priorKOverride: scoringProfile.vodPriorK }
  );
  const replayLikeCohort = scoreAdaptiveMetricCohort(
    replayCandidates.map(r => ({
      key: r.id,
      value: r.metrics?.likes?.value ?? null,
      publishedAt: r.publishedAt ?? null,
      publishedOn: r.publishedDate ?? null,
      observedAt: r.metrics?.likes?.observedAt ?? null
    })),
    { tauHours: scoringProfile.vodTauHours, profile: scoringProfile, nowMs: now, priorKOverride: scoringProfile.vodPriorK }
  );
  const matureReplayMetaById = new Map();
  for (const r of replayCandidates) {
    const vMat = replayViewCohort.matureValues.get(r.id);
    const vFac = replayViewCohort.maturityFactors.get(r.id);
    if (r.metrics?.views && Number.isFinite(vMat)) {
      r.metrics.views.matureValue = vMat;
      r.metrics.views.maturityFactor = vFac;
    }
    const lMat = replayLikeCohort.matureValues.get(r.id);
    const lFac = replayLikeCohort.maturityFactors.get(r.id);
    if (r.metrics?.likes && Number.isFinite(lMat)) {
      r.metrics.likes.matureValue = lMat;
      r.metrics.likes.maturityFactor = lFac;
    }
    matureReplayMetaById.set(r.videoId, { vMat, vFac, lMat, lFac });
    const base = blendWeightedMetricScores([
      [replayViewCohort.scores.get(r.id), 0.65],
      [replayLikeCohort.scores.get(r.id), 0.35]
    ], 2);
    if (Number.isFinite(base) && (r.metrics?.views?.value > 0 || r.metrics?.likes?.value > 0)) {
      r.replayRecommendationScore = Math.min(100, Math.round(base * 10) / 10);
    } else {
      r.replayRecommendationScore = null;
    }
  }
  for (const b of broadcasts) {
    for (const rp of b.links?.youtubeReplays || []) {
      const m = matureReplayMetaById.get(rp?.videoId);
      if (!m || !rp.metrics) continue;
      if (rp.metrics.views && Number.isFinite(m.vMat)) {
        rp.metrics.views.matureValue = m.vMat;
        rp.metrics.views.maturityFactor = m.vFac;
      }
      if (rp.metrics.likes && Number.isFinite(m.lMat)) {
        rp.metrics.likes.matureValue = m.lMat;
        rp.metrics.likes.maturityFactor = m.lFac;
      }
    }
  }

  // Mark channel-pack watchparty status, landmarks, and arc rank before cohort scoring
  const landmarkVodSet = new Set((channelPack.curation?.timelineLandmarkVodIds || []).map(v => String(v || '').trim()).filter(Boolean));
  const originalOverrideVodSet = new Set((channelPack.curation?.originalOverrideVodIds || []).map(v => String(v || '').trim()).filter(Boolean));
  const watchpartyVodSet = new Set((channelPack.curation?.watchpartyVodIds || []).map(v => String(v || '').trim()).filter(Boolean));
  const watchpartyExcludeActs = new Set((channelPack.taxonomy?.watchpartyExcludeActivityIds || []).map(v => String(v || '').trim()).filter(Boolean));
  const watchpartyActSet = new Set((channelPack.taxonomy?.watchpartyActivityIds || []).map(v => String(v || '').trim()).filter(Boolean));
  const watchpartyCatSet = new Set((channelPack.taxonomy?.watchpartyCategories || []).map(v => canonicalCategory(v)).filter(Boolean));
  const watchpartyTitleRegexes = compileRegexList(channelPack.taxonomy?.watchpartyTitlePatterns || [], 'i');
  const eventByIdMap = new Map(events.map(ev => [ev.id, ev]));

  for (const b of broadcasts) {
    const vodId = String(b.originalVodId || (String(b.id || '').startsWith('chzzk:') ? String(b.id).slice(6) : '')).trim();
    if (vodId && landmarkVodSet.has(vodId)) b.isLandmark = true;
    const roleStr = String(b.role || '').trim();
    const isSpectatingRole = /^(?:spectating|.*(?:입중계|같이\s*보기|관전|응원방).*)$/i.test(roleStr);
    const evIds = Array.isArray(b.eventIds) ? b.eventIds : [];
    let wp = false;
    if (vodId && originalOverrideVodSet.has(vodId)) {
      wp = false;
    } else if (vodId && watchpartyVodSet.has(vodId)) {
      wp = true;
    } else if (isSpectatingRole || (b.activityObservations?.some(o => o.participationRole === 'spectating')
        && !b.activityObservations.some(o => o.isActualParticipation))) {
      wp = true;
    } else if (evIds.some(id => watchpartyExcludeActs.has(id))) {
      wp = false;
    } else if (evIds.some(id => watchpartyActSet.has(id) || eventByIdMap.get(id)?.isWatchparty)) {
      wp = true;
    } else {
      const bCats = (Array.isArray(b.categories) ? b.categories : []).map(c => canonicalCategory(c));
      const primaryCat = bCats.find(c => c && c !== 'talk' && c !== '종합 게임') || bCats[0] || '';
      if (watchpartyCatSet.size && primaryCat && watchpartyCatSet.has(primaryCat)) {
        wp = true;
      } else if (watchpartyTitleRegexes.length) {
        const titleText = `${b.title || ''} ${b.displayTitle || ''}`;
        wp = watchpartyTitleRegexes.some(re => re.test(titleText));
      }
    }
    if (wp) b.isWatchparty = true;
  }

  // Attach non-enumerable linked non-standalone playable shorts onto broadcasts for Chzzk-only expired VOD continuity
  const linkedShortsByBroadcastId = new Map();
  for (const s of shortCandidates) {
    if (!s || otIsStandaloneVideo(s) || s.matchStatus === 'held' || s.playbackStatus === 'withdrawn' || s.playbackStatus === 'restricted') continue;
    const relIds = new Set();
    for (const rb of s.relatedBroadcasts || []) {
      if (rb?.broadcastId) relIds.add(rb.broadcastId);
    }
    if (s.broadcastId) relIds.add(s.broadcastId);
    for (const bid of relIds) {
      if (!linkedShortsByBroadcastId.has(bid)) linkedShortsByBroadcastId.set(bid, []);
      linkedShortsByBroadcastId.get(bid).push(s);
    }
  }
  for (const b of broadcasts) {
    const linked = linkedShortsByBroadcastId.get(b.id);
    if (linked && linked.length) {
      Object.defineProperty(b, '_linkedShorts', { value: linked, configurable: true, enumerable: false });
      Object.defineProperty(b, '_hasPlayableLinkedShort', { value: true, configurable: true, enumerable: false });
    }
  }

  for (const ev of events) {
    if (watchpartyActSet.has(ev.id) || ev.isWatchparty) continue;
    const evMembers = broadcasts
      .filter(b => !b.isWatchparty && (b.eventIds || []).includes(ev.id))
      .sort((a, b) => {
        const va = Number(a.metrics?.vodViews?.value ?? a.metrics?.chzzkVodViews?.value ?? 0);
        const vb = Number(b.metrics?.vodViews?.value ?? b.metrics?.chzzkVodViews?.value ?? 0);
        const ea = Math.max(0, ...(a.links?.edits || []).filter(e => !otIsStandaloneVideo(e)).map(e => Number(e.metrics?.views?.value) || 0), ...(a._linkedShorts || []).map(sh => Number(sh.metrics?.views?.value) || 0));
        const eb = Math.max(0, ...(b.links?.edits || []).filter(e => !otIsStandaloneVideo(e)).map(e => Number(e.metrics?.views?.value) || 0), ...(b._linkedShorts || []).map(sh => Number(sh.metrics?.views?.value) || 0));
        const sa = va + ea * 0.35 + Number(a.metrics?.peakViewers?.value ?? 0) * 0.9 + (a.isKey ? 2000 : 0);
        const sb = vb + eb * 0.35 + Number(b.metrics?.peakViewers?.value ?? 0) * 0.9 + (b.isKey ? 2000 : 0);
        return sb - sa;
      });
    if (evMembers[0]) evMembers[0]._arcRank = Math.min(evMembers[0]._arcRank || 99, 1);
    if (evMembers.length >= 4 && evMembers[1]) evMembers[1]._arcRank = Math.min(evMembers[1]._arcRank || 99, 2);
  }

  // Compute CHZZK cohort scores strictly separate from YouTube edit/replay reaction metrics.
  scoreBroadcastCohort(broadcasts, {
    scoringProfile,
    nowMs: now,
    editResults: editOt.results,
    shortResults: shortOt.results,
    totalEditCount: highlightEditCandidates.length
  });

  // Determine defaultEndDate and slice response window AFTER canonical attribution & scoring.
  const todayKst = kstToday(now);
  const maxBroadcastDate = broadcasts.map(b => b.broadcastDate).sort().at(-1) || '';
  const maxReconEnd = reconciliationsRes.results.map(r => r.period_end).sort().at(-1) || '';
  const maxCandidateDate = [...editCandidates, ...shortCandidates, ...replayCandidates]
    .map(c => c.publishedDate || c.broadcastDate || '')
    .filter(d => d && d <= todayKst)
    .sort()
    .at(-1) || '';
  const defaultEndDate = requestedEnd || [maxBroadcastDate, maxReconEnd, maxCandidateDate].filter(Boolean).sort().at(-1) || todayKst;
  const sliceStartDate = requestedFrom || isoDateShiftMonths(defaultEndDate, -12);
  const scopedBroadcasts = broadcasts.filter(b =>
    (b.broadcastDate >= sliceStartDate && b.broadcastDate <= defaultEndDate) ||
    (requestedBroadcast && b.id === requestedBroadcast)
  );
  const retainedBroadcastIds = new Set(scopedBroadcasts.map(b => b.id));
  const filterCandidateRels = (cand) => {
    const rawRels = cand.relatedBroadcasts || [];
    const filteredRels = [];
    const droppedRels = [];
    for (const rb of rawRels) {
      if (rb?.broadcastId && retainedBroadcastIds.has(rb.broadcastId)) filteredRels.push(rb);
      else if (rb?.broadcastId) droppedRels.push(rb);
    }
    if (!droppedRels.length) return cand;
    const extraReplays = [];
    const seenUrls = new Set((cand.sourceReplays || []).map(sr => sr?.url).filter(Boolean));
    for (const rb of droppedRels) {
      const url = rb.vodUrl || rb.youtubeReplayUrl || '';
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      const isChzzk = /chzzk\.naver\.com\/video\//i.test(url);
      extraReplays.push({
        ...(isChzzk ? { platform: 'chzzk' } : {}),
        videoId: isChzzk ? (rb.vodId || url.split('/').at(-1)) : url,
        url,
        title: rb.broadcastTitle || `${rb.broadcastDate || ''} 원방송 다시보기`.trim(),
        broadcastDate: rb.broadcastDate || null,
        publishedDate: rb.broadcastDate || null,
        playbackStatus: 'playable'
      });
    }
    const mergedSourceReplays = extraReplays.length
      ? [...(cand.sourceReplays || []), ...extraReplays]
      : cand.sourceReplays;
    return {
      ...cand,
      relatedBroadcasts: filteredRels,
      ...(mergedSourceReplays ? { sourceReplays: mergedSourceReplays } : {})
    };
  };
  const scopedEditCandidates = editCandidates
    .filter(ec => {
      const d = ec.publishedDate || ec.broadcastDate || '';
      return (d && d >= sliceStartDate && d <= defaultEndDate) ||
        ec.relatedBroadcasts.some(rb => retainedBroadcastIds.has(rb.broadcastId));
    })
    .map(filterCandidateRels);
  const scopedShortCandidates = shortCandidates
    .filter(sc => {
      const d = sc.publishedDate || sc.broadcastDate || '';
      return (d && d >= sliceStartDate && d <= defaultEndDate) ||
        sc.relatedBroadcasts.some(rb => retainedBroadcastIds.has(rb.broadcastId));
    })
    .map(filterCandidateRels);
  const scopedReplayCandidates = replayCandidates.filter(rc => {
    const d = rc.broadcastDate || rc.publishedDate || '';
    return (d && d >= sliceStartDate && d <= defaultEndDate) ||
      (rc.broadcastId && retainedBroadcastIds.has(rc.broadcastId));
  });

  const periods = PERIOD_MONTHS.map(m => periodRange(defaultEndDate, m));
  const keyBroadcasts = scopedBroadcasts.filter(b => b.isKey);
  const effectiveRecOf = b => (b?.hasUnifiedSignal && Number.isFinite(b?.unifiedRecommendationScore))
    ? b.unifiedRecommendationScore
    : (b?.recommendationScore ?? 0);
  const featuredIds = [...keyBroadcasts]
    .sort((a, b) =>
      (effectiveRecOf(b) - effectiveRecOf(a)) ||
      b.broadcastDate.localeCompare(a.broadcastDate) ||
      a.id.localeCompare(b.id)
    )
    .map(b => b.id);
  const defaultBroadcastId = featuredIds[0] || scopedBroadcasts.at(-1)?.id || '';
  const peakComparisonGroup = scopedBroadcasts.find(b => b.metrics?.peakViewers?.comparisonGroup)?.metrics.peakViewers.comparisonGroup || null;
  const curationSourceCounts = { quantitative: 0, llm_blind: 0, hybrid: 0, manager: 0 };
  for (const b of keyBroadcasts) {
    const src = b.curationSource || 'quantitative';
    if (Object.hasOwn(curationSourceCounts, src)) curationSourceCounts[src] += 1;
    else curationSourceCounts[src] = 1;
  }
  let replayObservedCount = 0;
  for (const v of videosByKey.values()) {
    if (v.platform === 'youtube' && isFullReplayVideo(v) && isEligiblePublicReplayVideo(v) && latestObsByVideo.has(v.key)) replayObservedCount += 1;
  }
  const selectionSummary = {
    totalBroadcastCount: scopedBroadcasts.length,
    keyBroadcastCount: keyBroadcasts.length,
    curationSourceCounts,
    scoredBroadcastCount: scopedBroadcasts.filter(b => b.scoreSnapshot?.value != null).length,
    peakViewersCohortCount: scopedBroadcasts.filter(b => b.metrics?.peakViewers?.value != null).length,
    chzzkVodViewsCohortCount: scopedBroadcasts.filter(b => b.metrics?.vodViews?.value != null || b.metrics?.chzzkVodViews?.value != null).length,
    tier1MomentScoredCount: scopedBroadcasts.filter(b => Number(b.scoreSnapshot?.tier1MomentScore) > 0).length,
    editObservedCount: scopedEditCandidates.filter(e => e.metrics?.views?.value != null).length,
    shortObservedCount: scopedShortCandidates.filter(s => s.metrics?.views?.value != null).length,
    replayObservedCount,
    vodmatchVerifiedEditCount: new Set(activeIntervals.filter(i => {
      const v = videosByKey.get('youtube:' + i.edit_video_id);
      return !isFullReplayVideo(v) && !isShortYoutubeVideo(v);
    }).map(i => i.edit_video_id)).size,
    vodmatchVerifiedIntervalCount: activeIntervals.length
  };

  const eligibleEditScores = scopedEditCandidates
    .filter(e => e && !otIsStandaloneVideo(e) && e.playbackStatus !== 'withdrawn' && e.matchStatus !== 'held')
    .map(e => e.editRecommendationScore);
  const eligibleReplayScores = scopedBroadcasts
    .filter(b => b && (
      (b.links?.vod?.matchStatus === 'verified' && b.links?.vod?.playbackStatus !== 'restricted')
      || (b.links?.youtubeReplays || []).some(r => r.matchStatus !== 'held')
      || (b.links?.edits || []).some(e => e && !otIsStandaloneVideo(e) && e.matchStatus !== 'held' && e.playbackStatus !== 'restricted' && e.playbackStatus !== 'withdrawn')
      || Boolean(b._hasPlayableLinkedShort)
      || (!b.isWatchparty && (b.isLandmark || (Number.isFinite(b._arcRank) && b._arcRank <= 2)))
    ))
    .map(b => (b.hasUnifiedSignal ? b.unifiedRecommendationScore : b.recommendationScore));
  const annualKeyBudget = computeConcaveAnnualKeyBudget(
    { editCount: eligibleEditScores.length, replayCount: eligibleReplayScores.length },
    scoringProfile,
  );
  const tierCutoffs = {
    annualKeyBudget,
    edits: computeAdaptiveTierCutoffs(
      eligibleEditScores,
      scoringProfile,
      { keyQuotaRatioOverride: annualKeyBudget.editKeyRatio },
    ),
    shorts: computeAdaptiveTierCutoffs(
      scopedShortCandidates
        .filter(s => s && !otIsStandaloneVideo(s) && s.playbackStatus !== 'withdrawn' && s.matchStatus !== 'held')
        .map(s => s.shortRecommendationScore ?? s.editRecommendationScore),
      scoringProfile,
    ),
    replays: computeAdaptiveTierCutoffs(
      eligibleReplayScores,
      scoringProfile,
      { keyQuotaRatioOverride: annualKeyBudget.replayKeyRatio },
    ),
  };
  const editKeyCutoff = tierCutoffs.edits.keyCutoff;
  const keyEditVideoIds = new Set();
  for (const e of scopedEditCandidates) {
    const isKey = Boolean(
      e &&
      !otIsStandaloneVideo(e) &&
      e.playbackStatus !== 'withdrawn' &&
      e.matchStatus !== 'held' &&
      Number.isFinite(e.editRecommendationScore) &&
      e.editRecommendationScore >= editKeyCutoff
    );
    e.isKey = isKey || (!otIsStandaloneVideo(e) && Boolean(e?.isContentKey));
    if (e.isKey && e.videoId) keyEditVideoIds.add(e.videoId);
  }
  for (const b of scopedBroadcasts) {
    for (const ed of b.links?.edits || []) {
      if (ed && ed.videoId) {
        ed.isKey = keyEditVideoIds.has(ed.videoId);
        const ec = ecByVideoId.get(ed.videoId);
        if (ec?.isContentKey) ed.isContentKey = true;
      }
    }
  }

  const payload = {
    version: 2,
    mode: 'public-d1',
    corpusRevision,
    _pv: PERIOD_VERSION,
    title: `${channelPack.streamer.name || 'DAYLINE'} · 다시 볼 방송`,
    channel: {
      id: channelPack.streamer.channelId || '',
      name: channelPack.streamer.name || 'DAYLINE',
      platform: 'CHZZK',
      ...(channelPack.streamer.youtubeChannelId ? { youtubeChannelId: channelPack.streamer.youtubeChannelId } : {}),
      ...(channelPack.streamer.youtubeVodChannelId ? { youtubeVodChannelId: channelPack.streamer.youtubeVodChannelId } : {})
    },
    channelPack: publicChannelPack(channelPack),
    timezone: 'Asia/Seoul',
    defaultEndDate,
    defaultMonths,
    defaultBroadcastId,
    generatedAt: new Date(now).toISOString(),
    daylineUrl: '../',
    periods,
    featuredIds,
    selectionSummary,
    scoringProfile,
    tierCutoffs,
    ...(peakComparisonGroup ? { heatmap: { metricKey: 'peakViewers', comparisonGroup: peakComparisonGroup } } : {}),
    events,
    broadcasts: scopedBroadcasts,
    editCandidates: scopedEditCandidates,
    shortCandidates: scopedShortCandidates,
    replayCandidates: scopedReplayCandidates,
    sources: [...publicSources.values()],
    reconciliations: reconciliationsRes.results.map(r => {
      const recon = safeJsonParse(r.reconciliation_json, {});
      const curDone = r.cursor_complete === 1;
      const invDone = r.inventory_complete === 1;
      const unresolvedGaps = Array.isArray(recon.unresolvedGaps) ? recon.unresolvedGaps : [];
      const completenessState = invDone && curDone
        ? 'complete'
        : (curDone ? 'cursor_complete_with_gaps' : 'incomplete');
      return {
        periodEnd: r.period_end,
        month: r.month,
        cursorComplete: curDone,
        inventoryComplete: invDone,
        completenessState,
        recoveredOfficialVodCount: Number(recon.recoveredOfficialVodCount || recon.recoveredCount || 0),
        standaloneUploadCount: Number(recon.standaloneVideoCount || 0),
        unresolvedGapCount: unresolvedGaps.length,
        reconciliation: recon
      };
    })
  };
  if (fpInfo) {
    if (!dbCache) {
      dbCache = new Map();
      PERIOD_PAYLOAD_CACHE.set(db, dbCache);
    }
    if (dbCache.size >= 12) {
      dbCache.delete(dbCache.keys().next().value);
    }
    dbCache.set(cacheKeyWithPack, payload);
  }
  return payload;
}

function symlogVal(val) {
  return Number.isFinite(val) && val >= 0 ? Math.log1p(val) : 0;
}

function rankPercentiles(items, getVal) {
  const valid = items.map(item => ({ id: item.id, val: getVal(item) })).filter(x => Number.isFinite(x.val) && x.val >= 0);
  const out = new Map();
  if (!valid.length) return out;
  if (valid.length === 1) { out.set(valid[0].id, 50); return out; }
  valid.sort((a, b) => a.val - b.val || a.id.localeCompare(b.id));
  for (let i = 0; i < valid.length; i += 1) {
    let j = i;
    while (j + 1 < valid.length && valid[j + 1].val === valid[i].val) j += 1;
    const pct = ((i + j) / 2 / (valid.length - 1)) * 100;
    for (let k = i; k <= j; k += 1) out.set(valid[k].id, pct);
    i = j;
  }
  return out;
}

function blendWeightedPercentiles(pairs) {
  const active = pairs.filter(([val]) => Number.isFinite(val));
  if (!active.length) return null;
  const totalWeight = active.reduce((acc, [, w]) => acc + w, 0);
  if (!(totalWeight > 0)) return null;
  return active.reduce((acc, [val, w]) => acc + val * w, 0) / totalWeight;
}

export function scoreBroadcastCohort(broadcasts, cohortOptions = {}) {
  const scoringProfile = normalizeScoringProfile(cohortOptions?.scoringProfile || null);
  const nowMs = Number.isFinite(Number(cohortOptions?.nowMs)) ? Number(cohortOptions.nowMs) : Date.now();
  const liveRawForBroadcast = b => {
    const m = b.metrics || {};
    const singleEdit = (b.links?.edits || []).find(e =>
      e.attribution === 'single-broadcast-verified' &&
      e.attributionTier === 'single_broadcast_primary' &&
      e.metrics?.views?.value != null);
    const editV = m.editViews?.attribution === 'single-broadcast-verified'
      ? m.editViews.value
      : (singleEdit?.metrics?.views?.value ?? null);
    const editL = m.editLikes?.attribution === 'single-broadcast-verified'
      ? m.editLikes.value
      : (singleEdit?.metrics?.likes?.value ?? null);
    const rep = (b.links?.youtubeReplays || []).find(r =>
      (r.attribution === 'single-broadcast-verified' || r.singleOwnerUnambiguous === true) &&
      r.matchStatus !== 'held' &&
      r.relationScope !== 'same_day_shared' &&
      r.relationScope !== 'combined_day_broadcast' &&
      r.relationScope !== 'date_only' &&
      r.attribution !== 'same-day-unattributed' &&
      r.metrics?.views?.value != null);
    const repV = rep?.metrics?.views?.value ?? null;
    const repL = rep?.metrics?.likes?.value ?? null;
    return {
      peak: m.peakViewers?.value ?? null,
      vod: m.vodViews?.value ?? m.chzzkVodViews?.value ?? null,
      vodObsAt: m.vodViews?.observedAt ?? m.chzzkVodViews?.observedAt ?? null,
      vodPublishedAt: b.endedAt || b.startedAt || null,
      vodPublishedOn: b.broadcastDate || null,
      chat: m.chatPeak?.value ?? null,
      editV,
      editL,
      editPublishedAt: singleEdit?.publishedAt ?? null,
      editPublishedOn: singleEdit?.publishedOn ?? b.broadcastDate ?? null,
      editVObsAt: m.editViews?.observedAt ?? singleEdit?.metrics?.views?.observedAt ?? null,
      editLObsAt: m.editLikes?.observedAt ?? singleEdit?.metrics?.likes?.observedAt ?? null,
      repV,
      repL,
      repPublishedAt: rep?.publishedAt ?? null,
      repPublishedOn: rep?.publishedOn ?? b.broadcastDate ?? null,
      repVObsAt: rep?.metrics?.views?.observedAt ?? null,
      repLObsAt: rep?.metrics?.likes?.observedAt ?? null,
      repObj: rep || null
    };
  };
  const rawById = new Map(broadcasts.map(b => [b.id, liveRawForBroadcast(b)]));
  const peakCohort = scoreAdaptiveMetricCohort(
    broadcasts.map(b => ({ key: b.id, value: rawById.get(b.id)?.peak ?? null })),
    { profile: scoringProfile, nowMs, disableMaturity: true }
  );
  const vodCohort = scoreAdaptiveMetricCohort(
    broadcasts.map(b => {
      const r = rawById.get(b.id);
      return {
        key: b.id,
        value: r?.vod ?? null,
        publishedAt: r?.vodPublishedAt ?? null,
        publishedOn: r?.vodPublishedOn ?? null,
        observedAt: r?.vodObsAt ?? null
      };
    }),
    { tauHours: scoringProfile.vodTauHours, profile: scoringProfile, nowMs, priorKOverride: scoringProfile.vodPriorK }
  );
  const chatCohort = scoreAdaptiveMetricCohort(
    broadcasts.map(b => ({ key: b.id, value: rawById.get(b.id)?.chat ?? null })),
    { profile: scoringProfile, nowMs, disableMaturity: true }
  );
  const editVCohort = scoreAdaptiveMetricCohort(
    broadcasts.map(b => {
      const r = rawById.get(b.id);
      return {
        key: b.id,
        value: r?.editV ?? null,
        publishedAt: r?.editPublishedAt ?? null,
        publishedOn: r?.editPublishedOn ?? null,
        observedAt: r?.editVObsAt ?? null
      };
    }),
    { tauHours: scoringProfile.tauHours, profile: scoringProfile, nowMs }
  );
  const editLCohort = scoreAdaptiveMetricCohort(
    broadcasts.map(b => {
      const r = rawById.get(b.id);
      return {
        key: b.id,
        value: r?.editL ?? null,
        publishedAt: r?.editPublishedAt ?? null,
        publishedOn: r?.editPublishedOn ?? null,
        observedAt: r?.editLObsAt ?? null
      };
    }),
    { tauHours: scoringProfile.tauHours, profile: scoringProfile, nowMs }
  );
  const repVCohort = scoreAdaptiveMetricCohort(
    broadcasts.map(b => {
      const r = rawById.get(b.id);
      return {
        key: b.id,
        value: r?.repV ?? null,
        publishedAt: r?.repPublishedAt ?? null,
        publishedOn: r?.repPublishedOn ?? null,
        observedAt: r?.repVObsAt ?? null
      };
    }),
    { tauHours: scoringProfile.vodTauHours, profile: scoringProfile, nowMs, priorKOverride: scoringProfile.vodPriorK }
  );
  const repLCohort = scoreAdaptiveMetricCohort(
    broadcasts.map(b => {
      const r = rawById.get(b.id);
      return {
        key: b.id,
        value: r?.repL ?? null,
        publishedAt: r?.repPublishedAt ?? null,
        publishedOn: r?.repPublishedOn ?? null,
        observedAt: r?.repLObsAt ?? null
      };
    }),
    { tauHours: scoringProfile.vodTauHours, profile: scoringProfile, nowMs, priorKOverride: scoringProfile.vodPriorK }
  );
  for (const b of broadcasts) {
    const rawInfo = rawById.get(b.id);
    const vodMat = vodCohort.matureValues.get(b.id);
    const vodFac = vodCohort.maturityFactors.get(b.id);
    if (Number.isFinite(vodMat)) {
      if (b.metrics?.vodViews) {
        b.metrics.vodViews.matureValue = vodMat;
        b.metrics.vodViews.maturityFactor = vodFac;
      }
      if (b.metrics?.chzzkVodViews) {
        b.metrics.chzzkVodViews.matureValue = vodMat;
        b.metrics.chzzkVodViews.maturityFactor = vodFac;
      }
    }
    if (rawInfo?.repObj?.metrics) {
      const rvMat = repVCohort.matureValues.get(b.id);
      const rvFac = repVCohort.maturityFactors.get(b.id);
      if (rawInfo.repObj.metrics.views && Number.isFinite(rvMat)) {
        rawInfo.repObj.metrics.views.matureValue = rvMat;
        rawInfo.repObj.metrics.views.maturityFactor = rvFac;
      }
      const rlMat = repLCohort.matureValues.get(b.id);
      const rlFac = repLCohort.maturityFactors.get(b.id);
      if (rawInfo.repObj.metrics.likes && Number.isFinite(rlMat)) {
        rawInfo.repObj.metrics.likes.matureValue = rlMat;
        rawInfo.repObj.metrics.likes.maturityFactor = rlFac;
      }
    }

    const pPct = peakCohort.scores.get(b.id);
    const vPct = vodCohort.scores.get(b.id);
    const cPct = chatCohort.scores.get(b.id);
    const chzzkBlend = blendWeightedPercentiles([
      [pPct, 0.42],
      [vPct, 0.33],
      [cPct, 0.25]
    ]);
    const snap = Number.isFinite(b.scoreSnapshot?.value) ? b.scoreSnapshot.value : null;
    const t1Bonus = Number.isFinite(b.scoreSnapshot?.tier1MomentScore)
      ? Math.min(6, Math.max(0, b.scoreSnapshot.tier1MomentScore * 0.06))
      : 0;
    const combinedChzzk = chzzkBlend != null && snap != null
      ? (chzzkBlend * 0.65 + snap * 0.35 + t1Bonus)
      : (chzzkBlend ?? snap ?? null) !== null ? (chzzkBlend ?? snap ?? 0) + t1Bonus : null;
    b.hasReactionSignal = Boolean(chzzkBlend != null || snap != null || t1Bonus > 0);
    b.recommendationScore = b.hasReactionSignal && combinedChzzk != null ? Math.min(100, Math.max(0, Math.round(combinedChzzk * 10) / 10)) : null;

    const ePct = blendWeightedPercentiles([
      [editVCohort.scores.get(b.id), 0.65],
      [editLCohort.scores.get(b.id), 0.35]
    ]);
    const rPct = blendWeightedPercentiles([
      [repVCohort.scores.get(b.id), 0.65],
      [repLCohort.scores.get(b.id), 0.35]
    ]);
    const ytScore = blendWeightedPercentiles([
      [ePct, 0.50],
      [rPct, 0.50]
    ]);
    b.youtubeReaction = {
      hasSignal: Number.isFinite(ytScore),
      score: Number.isFinite(ytScore) ? Math.min(100, Math.max(0, Math.round(ytScore * 10) / 10)) : 0,
      ...(Number.isFinite(ePct) ? { editPercentile: Math.round(ePct * 10) / 10 } : {}),
      ...(Number.isFinite(rPct) ? { replayPercentile: Math.round(rPct * 10) / 10 } : {})
    };

    // Keep sLive / sReplay percentile diagnostics while computing unifiedRecommendationScore via Open-Tail Log-Z.
    const sLive = blendWeightedPercentiles([
      [pPct, 0.62],
      [cPct, 0.38]
    ]);
    const sChzzkVod = Number.isFinite(vPct) ? vPct : null;
    const sYtReplay = Number.isFinite(rPct) ? rPct : null;
    const sReplay = sChzzkVod != null && sYtReplay != null
      ? (0.75 * Math.max(sChzzkVod, sYtReplay) + 0.25 * Math.min(sChzzkVod, sYtReplay))
      : (sChzzkVod ?? sYtReplay);

    b.cohortBreakdown = {
      ...(Number.isFinite(pPct) ? { peakPercentile: Math.round(pPct * 10) / 10 } : {}),
      ...(Number.isFinite(cPct) ? { chatPercentile: Math.round(cPct * 10) / 10 } : {}),
      ...(Number.isFinite(vPct) ? { vodPercentile: Math.round(vPct * 10) / 10 } : {}),
      ...(Number.isFinite(sLive) ? { livePercentile: Math.round(sLive * 10) / 10 } : {}),
      ...(Number.isFinite(sReplay) ? { platformReplayPercentile: Math.round(sReplay * 10) / 10 } : {})
    };
  }
  const broadcastOt = scoreBroadcastOpenTailCohort(broadcasts, {
    editResults: cohortOptions?.editResults || null,
    shortResults: cohortOptions?.shortResults || null,
    totalEditCount: Number.isFinite(cohortOptions?.totalEditCount) ? cohortOptions.totalEditCount : 0,
    scoringProfile
  });
  for (const b of broadcasts) {
    const otRow = broadcastOt.results.get(b);
    const snap = Number.isFinite(b.scoreSnapshot?.value) ? b.scoreSnapshot.value : null;
    const t1Bonus = Number.isFinite(b.scoreSnapshot?.tier1MomentScore)
      ? Math.min(6, Math.max(0, b.scoreSnapshot.tier1MomentScore * 0.06))
      : 0;
    b.hasUnifiedSignal = Boolean(otRow?.zCore != null || snap != null || t1Bonus > 0);
    b.unifiedRecommendationScore = b.hasUnifiedSignal
      ? (otRow?.zCore != null
        ? otRow.score
        : Math.min(100, Math.max(0, Math.round(((snap ?? 0) + t1Bonus) * 10) / 10)))
      : null;
    if (otRow && b.cohortBreakdown) {
      if (otRow.zVod != null) b.cohortBreakdown.zVod = otRow.zVod;
      if (otRow.zLive != null) b.cohortBreakdown.zLive = otRow.zLive;
      if (otRow.zCore != null) b.cohortBreakdown.zCore = otRow.zCore;
      if (Number.isFinite(otRow.bonusZ)) b.cohortBreakdown.bonusZ = otRow.bonusZ;
    }
  }
  return broadcasts;
}

function makeInternTable() {
  const list = [];
  const map = new Map();
  return {
    list,
    intern(val) {
      if (val === undefined || val === null || val === '') return -1;
      const key = typeof val === 'string' ? val : JSON.stringify(val);
      if (map.has(key)) return map.get(key);
      const idx = list.length;
      list.push(val);
      map.set(key, idx);
      return idx;
    }
  };
}

function trimTupleTrailingNulls(arr) {
  let end = arr.length;
  while (end > 0 && (arr[end - 1] === null || arr[end - 1] === undefined || arr[end - 1] === '')) end -= 1;
  return arr.slice(0, end);
}

function compactVerifiedInterval(iv, arTable) {
  if (!iv || typeof iv !== 'object') return iv;
  const arIdx = iv.assemblyRevision ? arTable.intern(iv.assemblyRevision) : -1;
  return trimTupleTrailingNulls([
    iv.intervalId,
    iv.editStart,
    iv.editEnd,
    iv.sourceStart,
    iv.sourceEnd,
    iv.sourcePlatform === 'youtube' ? 'y' : 'c',
    iv.sourceVideoId || '',
    iv.broadcastId || '',
    iv.attributionTier || '',
    arIdx >= 0 ? arIdx : '',
  ]);
}

function compactVideoMetrics(metrics, tsTable) {
  if (!metrics || typeof metrics !== 'object') return undefined;
  const out = {};
  for (const key of ['views', 'likes']) {
    const m = metrics[key];
    if (!m || typeof m !== 'object') continue;
    const oIdx = m.observedAt ? tsTable.intern(m.observedAt) : -1;
    const abCode = m.ageBucket === 'lt7d' ? 0 : (m.ageBucket === '7to30d' ? 1 : (m.ageBucket === 'ge30d' ? 2 : (m.ageBucket === 'all' ? 3 : m.ageBucket || '')));
    out[key] = trimTupleTrailingNulls([
      m.value,
      oIdx >= 0 ? oIdx : '',
      Number.isFinite(m.matureValue) ? m.matureValue : null,
      Number.isFinite(m.maturityFactor) ? m.maturityFactor : null,
      abCode,
      m.attribution || '',
      m.usedForSelection ? 1 : 0,
      m.sourceId || '',
      m.scope || '',
    ]);
  }
  return Object.keys(out).length ? out : undefined;
}

function compactBroadcastMetrics(metrics, broadcastId, mtTable, tsTable) {
  if (!metrics || typeof metrics !== 'object') return {};
  const out = {};
  for (const [key, m] of Object.entries(metrics)) {
    if (!m || typeof m !== 'object') continue;
    if (key === 'chzzkVodViews' && metrics.vodViews && JSON.stringify(m) === JSON.stringify(metrics.vodViews)) {
      out.chzzkVodViews = 1;
      continue;
    }
    const { value, observedAt, targetId, ...tpl } = m;
    const ti = mtTable.intern(tpl);
    const oi = observedAt ? tsTable.intern(observedAt) : -1;
    out[key] = trimTupleTrailingNulls([
      value,
      ti,
      oi >= 0 ? oi : null,
      targetId && targetId !== broadcastId ? targetId : null,
    ]);
  }
  return out;
}

function isSimplePublicThumb(thumb, defaultVodId) {
  return Boolean(
    thumb && typeof thumb === 'object'
    && (!thumb.origin || thumb.origin === 'chzzk_original')
    && thumb.rightsStatus === 'public-cdn'
    && String(thumb.originalVodId || '') === String(defaultVodId || '')
    && (!Array.isArray(thumb.sourceIds) || thumb.sourceIds.length === 0)
    && !thumb.displayCrop && !thumb.sha256 && !thumb.highlightId && !thumb.localReadback && !thumb.localPath
    && typeof thumb.sourceUrl === 'string' && thumb.sourceUrl.length > 0
  );
}

export function compactPeriodPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const arTable = makeInternTable();
  const mtTable = makeInternTable();
  const tsTable = makeInternTable();
  const chMainId = payload.channel?.id || '';
  const ytMainCh = payload.channel?.youtubeChannelId || '';
  const ytVodCh = payload.channel?.youtubeVodChannelId || '';
  const editCandidateIds = new Set((payload.editCandidates || []).map(e => e?.videoId).filter(Boolean));
  const replayCandidateIds = new Set((payload.replayCandidates || []).map(r => r?.videoId).filter(Boolean));

  const compactCandBase = (cand, defaultKind, defaultChannel) => {
    if (!cand || typeof cand !== 'object') return cand;
    const {
      id,
      videoId,
      channelId,
      url,
      thumbnailUrl,
      videoKind,
      playbackStatus,
      categories,
      ownCategories,
      topicActivityIds,
      broadcastDates,
      verifiedIntervals = [],
      relatedBroadcasts = [],
      metrics,
      dateCandidateOnly,
      episodeVerified,
      intervalVerified,
      usedForSelection,
      exactClockVerified,
      isKey,
      isContentKey,
      agentStandaloneLocked,
      singleOwnerUnambiguous,
      ...rest
    } = cand;
    const isShort = defaultKind === 'youtube_short';
    const defUrl = isShort ? `https://www.youtube.com/shorts/${videoId}` : `https://www.youtube.com/watch?v=${videoId}`;
    const defThumb = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const slimMetrics = compactVideoMetrics(metrics, tsTable);
    const sameOwnCats = Array.isArray(ownCategories) && Array.isArray(categories)
      && ownCategories.length === categories.length && ownCategories.every((c, i) => c === categories[i]);
    const cleanRest = { ...rest };
    if (cleanRest.editRecommendationScore == null) delete cleanRest.editRecommendationScore;
    if (cleanRest.shortRecommendationScore == null) delete cleanRest.shortRecommendationScore;
    if (cleanRest.replayRecommendationScore == null) delete cleanRest.replayRecommendationScore;
    if (cleanRest.publishedAt && cleanRest.publishedDate) {
      const ms = Date.parse(cleanRest.publishedAt);
      if (Number.isFinite(ms) && new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10) === cleanRest.publishedDate) {
        delete cleanRest.publishedDate;
      }
    }
    return {
      videoId,
      ...cleanRest,
      ...(id && id !== `youtube:${videoId}` ? { id } : {}),
      ...(channelId && channelId !== defaultChannel ? { channelId } : {}),
      ...(url && url !== defUrl ? { url } : {}),
      ...(thumbnailUrl && thumbnailUrl !== defThumb ? { thumbnailUrl } : {}),
      ...(videoKind && videoKind !== defaultKind ? { videoKind } : {}),
      ...(playbackStatus && playbackStatus !== 'playable' ? { playbackStatus } : {}),
      ...(Array.isArray(categories) && categories.length ? { categories } : {}),
      ...(Array.isArray(ownCategories) && ownCategories.length && !sameOwnCats ? { ownCategories } : {}),
      ...(Array.isArray(topicActivityIds) && topicActivityIds.length ? { topicActivityIds } : {}),
      ...(Array.isArray(broadcastDates) && broadcastDates.length ? { broadcastDates } : {}),
      ...(dateCandidateOnly ? { dateCandidateOnly: true } : {}),
      ...(episodeVerified ? { episodeVerified: true } : {}),
      ...(intervalVerified ? { intervalVerified: true } : {}),
      ...(usedForSelection ? { usedForSelection: true } : {}),
      ...(exactClockVerified ? { exactClockVerified: true } : {}),
      ...(isKey ? { isKey: true } : {}),
      ...(isContentKey ? { isContentKey: true } : {}),
      ...(agentStandaloneLocked ? { agentStandaloneLocked: true } : {}),
      ...(singleOwnerUnambiguous ? { singleOwnerUnambiguous: true } : {}),
      ...(verifiedIntervals.length ? { verifiedIntervals: verifiedIntervals.map(iv => compactVerifiedInterval(iv, arTable)) } : {}),
      ...(relatedBroadcasts.length ? {
        relatedBroadcasts: relatedBroadcasts.map(rb => trimTupleTrailingNulls([
          rb.broadcastId,
          rb.matchStatus || '',
          rb.relationScope || '',
        ])),
      } : {}),
      ...(slimMetrics ? { metrics: slimMetrics } : {}),
    };
  };

  const editCandidates = (payload.editCandidates || []).map(e => compactCandBase(e, 'youtube_edit', ytMainCh));
  const shortCandidates = (payload.shortCandidates || []).map(s => compactCandBase(s, 'youtube_short', ytMainCh));
  const replayCandidates = (payload.replayCandidates || []).map(r => compactCandBase(r, 'youtube_full_replay', ytVodCh));

  const broadcasts = (payload.broadcasts || []).map(b => {
    if (!b || typeof b !== 'object') return b;
    const defVodId = b.originalVodId || '';
    const edits = (b.links?.edits || []).map(ed => {
      if (!ed?.videoId || !editCandidateIds.has(ed.videoId)) return ed;
      const flags = (ed.dateCandidateOnly ? 1 : 0)
        | (ed.episodeVerified ? 2 : 0)
        | (ed.intervalVerified ? 4 : 0)
        | (ed.usedForSelection ? 8 : 0)
        | (ed.verificationScope && ed.verificationScope !== 'published-relation' ? 16 : 0);
      if (flags & 16) return ed;
      return trimTupleTrailingNulls([
        ed.videoId,
        flags,
        ed.matchStatus && ed.matchStatus !== 'date_only' ? ed.matchStatus : '',
        ed.relationScope && ed.relationScope !== 'date_only' ? ed.relationScope : '',
        ed.attribution && ed.attribution !== 'same-day-unattributed' ? ed.attribution : '',
        ed.attributionTier || '',
        ed.originalVodId && ed.originalVodId !== defVodId ? ed.originalVodId : '',
        ed.totalVerifiedIntervalCount || null,
        ed.verifiedIntervals?.length ? ed.verifiedIntervals.map(iv => iv.intervalId) : null,
      ]);
    });

    const editIvIdSet = new Set();
    const bReplayIds = new Set((b.links?.youtubeReplays || []).map(r => r?.videoId).filter(Boolean));
    for (const ed of b.links?.edits || []) {
      for (const iv of ed.verifiedIntervals || []) {
        const matchesChzzk = iv.sourcePlatform === 'chzzk' && defVodId && iv.sourceVideoId === defVodId;
        const matchesYt = iv.sourcePlatform === 'youtube' && iv.sourceVideoId && (iv.broadcastId ? iv.broadcastId === b.id : bReplayIds.has(iv.sourceVideoId));
        if (matchesChzzk || matchesYt) {
          editIvIdSet.add(`vodmatch-scene-${iv.intervalId}`);
        }
      }
    }

    const rawScenes = Array.isArray(b.links?.scenes) ? b.links.scenes : [];
    const nonDerivedScenes = rawScenes.filter(s => !(s?.kind === 'vodmatch-segment' && editIvIdSet.has(s.id)));

    const youtubeReplays = (b.links?.youtubeReplays || []).map(rp => {
      if (!rp?.videoId || !replayCandidateIds.has(rp.videoId)) return rp;
      const flags = (rp.exactClockVerified ? 1 : 0)
        | (rp.dateCandidateOnly ? 2 : 0)
        | (rp.episodeVerified ? 4 : 0)
        | (rp.intervalVerified ? 8 : 0)
        | (rp.usedForSelection ? 16 : 0);
      return trimTupleTrailingNulls([
        rp.videoId,
        flags,
        rp.matchStatus && rp.matchStatus !== 'date_only' ? rp.matchStatus : '',
        rp.relationScope && rp.relationScope !== 'date_only' ? rp.relationScope : '',
        rp.attribution && rp.attribution !== 'date-only-unattributed' ? rp.attribution : '',
        rp.verifiedIntervals?.length ? rp.verifiedIntervals.map(iv => compactVerifiedInterval(iv, arTable)) : null,
      ]);
    });

    const compactChanges = Array.isArray(b.contentChanges) && b.contentChanges.length
      ? b.contentChanges.map(c => trimTupleTrailingNulls([
          c.at || '',
          c.category || '',
          c.title || '',
          c.content || '',
          Number.isFinite(c.startOffsetSec) ? c.startOffsetSec : null,
          Number.isFinite(c.durationSec) ? c.durationSec : null,
        ]))
      : undefined;

    const compactSegments = Array.isArray(b.contentSegments) && b.contentSegments.length
      ? b.contentSegments.map(sg => trimTupleTrailingNulls([
          sg.title || '',
          sg.category || '',
          Array.isArray(sg.eventIds) && sg.eventIds.length ? sg.eventIds : null,
          sg.source && sg.source !== 'clause' ? sg.source : null,
          Number.isFinite(sg.startOffsetSec) ? sg.startOffsetSec : null,
          Number.isFinite(sg.durationSec) ? sg.durationSec : null,
          sg.editTitleHint || null,
        ]))
      : undefined;

    let vodCompact = b.links?.vod;
    if (vodCompact && typeof vodCompact === 'object' && defVodId && vodCompact.url === `https://chzzk.naver.com/video/${defVodId}`) {
      const vc = {};
      if (vodCompact.title !== b.title) vc.title = vodCompact.title;
      if (vodCompact.matchStatus !== 'verified') vc.matchStatus = vodCompact.matchStatus;
      if (vodCompact.playbackStatus !== 'playable') vc.playbackStatus = vodCompact.playbackStatus;
      vodCompact = Object.keys(vc).length ? vc : 1;
    }

    const compactThumb = isSimplePublicThumb(b.thumbnail, defVodId || b.id) ? b.thumbnail.sourceUrl : b.thumbnail;
    const compactVodThumb = isSimplePublicThumb(b.vodThumbnail, defVodId || b.id)
      ? (b.vodThumbnail.sourceUrl === (typeof compactThumb === 'string' ? compactThumb : b.thumbnail?.sourceUrl) ? 1 : b.vodThumbnail.sourceUrl)
      : b.vodThumbnail;

    const compactSelRev = (b.selectionReview && b.selectionReview.status === 'approved'
      && Array.isArray(b.selectionReview.sceneIds)
      && b.selectionReview.sceneIds.length === rawScenes.length
      && b.selectionReview.sceneIds.every((id, idx) => id === rawScenes[idx]?.id))
      ? 1
      : b.selectionReview;

    let compactScoreSnap = b.scoreSnapshot;
    if (compactScoreSnap && typeof compactScoreSnap === 'object') {
      const cgIdx = compactScoreSnap.comparisonGroup ? arTable.intern(compactScoreSnap.comparisonGroup) : -1;
      const fvIdx = compactScoreSnap.formulaVersion ? arTable.intern(compactScoreSnap.formulaVersion) : -1;
      compactScoreSnap = trimTupleTrailingNulls([
        compactScoreSnap.value,
        compactScoreSnap.cohortSize ?? null,
        cgIdx >= 0 ? cgIdx : '',
        Number.isFinite(compactScoreSnap.tier1MomentScore) ? compactScoreSnap.tier1MomentScore : null,
        fvIdx >= 0 ? fvIdx : '',
        compactScoreSnap.components || null,
      ]);
    }

    let derivedRecordKey = null;
    if (b.startedAt) {
      const ms = Date.parse(b.startedAt);
      if (Number.isFinite(ms)) derivedRecordKey = `record:collector:${new Date(ms).toISOString()}`;
    }

    const compactAObs = Array.isArray(b.activityObservations) && b.activityObservations.length
      ? b.activityObservations.map(ao => (
          ao && typeof ao === 'object'
          && typeof ao.activityDate === 'string'
          && typeof ao.eventId === 'string'
          && (!ao.sourceId || ao.sourceId === 'collector')
            ? trimTupleTrailingNulls([ao.eventId, ao.activityDate, ao.title || '', ao.role || ''])
            : ao
        ))
      : null;

    const compactLinks = {
      ...(vodCompact !== undefined ? { vod: vodCompact } : {}),
      ...(b.links?.additionalVods?.length ? { additionalVods: b.links.additionalVods } : {}),
      ...(b.links?.loki ? { loki: b.links.loki } : {}),
      ...(youtubeReplays.length ? { youtubeReplays } : {}),
      ...(edits.length ? { edits } : {}),
      ...(nonDerivedScenes.length ? { scenes: nonDerivedScenes } : {}),
    };

    const {
      sourceIds: _dropSourceIds,
      contentChanges: _dropCC,
      contentSegments: _dropCS,
      recordKey: bRecKey,
      channelId: bCh,
      displayTitle: bDisp,
      thumbnail: _dropTh,
      vodThumbnail: _dropVth,
      selectionReview: _dropSR,
      scoreSnapshot: _dropSS,
      eventIds: bEids,
      activityObservations: _dropAObs,
      youtubeReaction: bYr,
      links: _dropLinks,
      ...bRest
    } = b;

    return {
      ...bRest,
      ...(bRecKey && bRecKey !== derivedRecordKey ? { recordKey: bRecKey } : {}),
      ...(bCh && bCh !== chMainId ? { channelId: bCh } : {}),
      ...(bDisp && bDisp !== b.title ? { displayTitle: bDisp } : {}),
      ...(Array.isArray(bEids) && bEids.length ? { eventIds: bEids } : {}),
      ...(compactAObs ? { activityObservations: compactAObs } : {}),
      ...(bYr && (bYr.hasSignal || bYr.score > 0 || bYr.editPercentile != null || bYr.replayPercentile != null) ? { youtubeReaction: bYr } : {}),
      metrics: compactBroadcastMetrics(b.metrics, b.id, mtTable, tsTable),
      ...(compactScoreSnap !== undefined ? { scoreSnapshot: compactScoreSnap } : {}),
      ...(compactSelRev !== undefined ? { selectionReview: compactSelRev } : {}),
      ...(compactThumb !== undefined ? { thumbnail: compactThumb } : {}),
      ...(compactVodThumb !== undefined ? { vodThumbnail: compactVodThumb } : {}),
      ...(compactChanges ? { contentChanges: compactChanges } : {}),
      ...(compactSegments ? { contentSegments: compactSegments } : {}),
      links: compactLinks,
    };
  });

  const nonDerivedSources = (payload.sources || []).filter(s =>
    s && s.id && !s.id.startsWith('youtube-edit:') && !s.id.startsWith('chzzk-vod:')
  );

  const reconciliations = (payload.reconciliations || []).map(r => {
    if (!r || typeof r !== 'object') return r;
    const { reconciliation: _drop, ...rest } = r;
    return rest;
  });

  const events = (payload.events || []).map(ev => {
    if (!ev || !Array.isArray(ev.participations)) return ev;
    return {
      ...ev,
      participations: ev.participations.map(p => (p && p.evidence === '' ? (({ evidence: _e, ...pr }) => pr)(p) : p)),
    };
  });

  return {
    ...payload,
    compact: 1,
    ...(arTable.list.length ? { _ar: arTable.list } : {}),
    ...(mtTable.list.length ? { _mt: mtTable.list } : {}),
    ...(tsTable.list.length ? { _ts: tsTable.list } : {}),
    events,
    broadcasts,
    editCandidates,
    shortCandidates,
    replayCandidates,
    sources: nonDerivedSources,
    reconciliations,
  };
}
