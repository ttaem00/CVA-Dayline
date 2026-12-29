import { gameEvidence, isReviewableKey, isVerifiedGame, reviewedCover, reviewedGames, supportedType } from './game-evidence.mjs';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  LOCKED_ACTIVITY_MEMBER, allowsCampaignPart, broadcastChanges, campaignGames, exportDaylineContentCards, isStoryActivity, readActivityBuckets,
  resolveRecordBroadcastKey, syncTaxonomyAndPackFiles, withActivityLock,
} from './activity-extractor.mjs';
import { loadSharedEngine } from './deps.mjs';
import { applyWorkspaceSkin, extractAvatarPalette } from './skin.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { isCompilationEditTitle, isScheduleOrFragmentBroadcast, isStandaloneMusicOrOffstream, parseCompilationCalendarWindow, parseVttCues, verifyPinpointEditCandidates } from './vodmatch-vtt.mjs';
import { extractYoutubeBroadcastClues } from './vodmatch-lite.mjs';

const GENERIC_RANK_CATEGORIES = new Set(['talk', '저스트채팅', '소통', '종합게임', '기타', '미분류']);
const GENERIC_RANK_TOKENS = new Set(['방송', '다시보기', '하이라이트', '편집', '영상', '게임', '오늘', '진짜', '레전드', '클립', '핫클립', '저챗', '소통', 'talk']);

function normRankCat(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function extractRankTokens(text) {
  const matches = String(text || '').normalize('NFKC').toLowerCase().match(/[가-힣a-z0-9]{2,}/g) || [];
  const out = new Set();
  for (const tok of matches) {
    if (/^\d+$/.test(tok)) continue;
    if (GENERIC_RANK_TOKENS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

export function isExplicitStandaloneEdit(title = '', reason = '', { activityNames = [] } = {}) {
  return isStandaloneMusicOrOffstream(title, { reason, activityNames });
}

const VALID_INPUT_TYPES = new Set(['tournament', 'server', 'collab', 'story', 'event', 'watchparty']);
const VALID_ROLES = new Set(['actual_participation', 'practice', 'spectating', 'prep', 'recap', 'mention']);

function storedChapters(row) {
  try {
    const chapters = JSON.parse(row?.game_chapters_json || '[]');
    return Array.isArray(chapters) ? chapters : [];
  } catch { return []; }
}

function activityInfo(row) {
  let tags = [];
  try {
    const parsed = JSON.parse(row.source_ids_json);
    if (Array.isArray(parsed)) tags = parsed;
  } catch { /* Unrecognized ownership stays read-only. */ }
  const managerLocked = tags.includes('manager') || tags.includes('manager_locked') || Boolean(row.has_locked_member);
  const source = managerLocked ? 'manager'
    : ['loki_content_card', 'agent_curated', 'auto_extracted'].find((s) => tags.includes(s)) || 'unknown';
  let type = row.activity_type;
  if (type === 'event') {
    if (tags.includes('watchparty')) type = 'watchparty';
    else if (isStoryActivity(row.activity_id, tags)) type = 'story';
  }
  return { source, managerLocked, canReclassify: source === 'auto_extracted', type };
}

function validDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

async function readCachedVttExcerptLocal(vttCacheDir, videoId, maxChars = 480, { multiScene = false, sceneWindows = 16 } = {}) {
  if (!vttCacheDir || !/^[A-Za-z0-9_-]{11}$/.test(String(videoId || '')) || !existsSync(vttCacheDir)) {
    return '';
  }
  const fmtClock = (sec) => {
    const total = Math.max(0, Math.floor(Number(sec || 0)));
    const mm = String(Math.floor(total / 60)).padStart(2, '0');
    const ss = String(total % 60).padStart(2, '0');
    return `@${mm}:${ss}`;
  };
  try {
    const candidates = [`${videoId}.ko.vtt`, `${videoId}.ko-orig.vtt`, `${videoId}.vtt`, `${videoId}.en.vtt`]
      .filter((name) => existsSync(join(vttCacheDir, name)));
    const files = candidates.length
      ? candidates
      : (await readdir(vttCacheDir)).filter((f) => f.startsWith(`${videoId}.`) && f.endsWith('.vtt')).sort();
    if (!files.length) return '';
    const raw = await readFile(join(vttCacheDir, files[0]), 'utf8');
    const cues = parseVttCues(raw);
    const items = [];
    let prevText = '';
    for (const cue of cues) {
      const text = String(cue?.text || '').replace(/\s+/g, ' ').trim();
      if (!text || text === prevText) continue;
      prevText = text;
      items.push({ startSec: cue.startSec, text });
    }
    if (!items.length) return '';
    if (multiScene && items.length > 20) {
      const sampleCount = Math.max(4, Math.min(20, Number(sceneWindows) || 16));
      const snippets = [];
      const seenIdx = new Set();
      for (let k = 0; k < sampleCount; k += 1) {
        const idx = Math.min(items.length - 1, Math.floor((k * (items.length - 1)) / (sampleCount - 1)));
        if (seenIdx.has(idx)) continue;
        seenIdx.add(idx);
        const parts = [];
        for (let j = idx; j < items.length && parts.join(' ').length < 140; j += 1) {
          parts.push(items[j].text);
        }
        snippets.push(`${fmtClock(items[idx].startSec)} ${parts.join(' ').slice(0, 145).trim()}`);
      }
      const joined = snippets.join(' | ').slice(0, maxChars).trim();
      if (joined) return joined;
    }
    const lines = [];
    for (const item of items) {
      lines.push(item.text);
      if (lines.join(' ').length >= maxChars) break;
    }
    return lines.join(' ').slice(0, maxChars).trim();
  } catch {
    return '';
  }
}

function sanitizeActivityId(rawId, title, type) {
  const clean = String(rawId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (/^[a-z0-9][a-z0-9_-]{1,63}$/.test(clean)) return clean;
  const prefix = type === 'tournament' ? 'trn' : (type === 'server' ? 'srv' : (type === 'collab' ? 'col' : (type === 'watchparty' ? 'wp' : type)));
  const hash = createHash('sha1').update(`${type}:${title}`, 'utf8').digest('hex').slice(0, 8);
  return `${prefix}-${hash}`;
}

const EDIT_PAGE_SIZE = 400;

// A continuation is scoped to the previous export. No database flags are changed
// for an undecided item, so a fresh pass can reconsider it with new evidence.
async function readBatch({ after, from, to, streamer, excludedBroadcastSet, excludedEditSet }) {
  if (after) {
    if (typeof after !== 'string') throw new Error('CURATION_BATCH_FILE_REQUIRED');
    const prior = JSON.parse((await readFile(after, 'utf8')).replace(/^\uFEFF/, ''));
    if (prior?.schema !== 'cva-dayline.curation-corpus.v2' || prior.incrementalOnly !== true ||
        prior.packOverviewOnly || !Array.isArray(prior.broadcasts) || !Array.isArray(prior.youtubeEdits) ||
        !prior.streamer || ['channelId', 'youtubeChannelId', 'youtubeVodChannelId'].some(k =>
          prior.streamer[k] !== (streamer?.[k] || '')) ||
        (!streamer?.channelId && prior.streamer.name !== streamer?.name)) {
      throw new Error('CURATION_BATCH_SOURCE_MISMATCH');
    }
    const range = prior.reviewRange;
    if ((from || to) && (range?.from !== from || range?.to !== to)) throw new Error('CURATION_BATCH_RANGE_MISMATCH');
    from = range?.from;
    to = range?.to;
    const include = (set, ids) => {
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)) throw new Error('CURATION_BATCH_INVALID_IDS');
      for (const id of ids) set.add(id);
    };
    include(excludedBroadcastSet, prior.previous?.broadcastKeys ?? []);
    include(excludedEditSet, prior.previous?.videoIds ?? []);
    include(excludedBroadcastSet, prior.broadcasts.map(row => row?.broadcastKey));
    include(excludedEditSet, prior.youtubeEdits.map(row => row?.videoId));
  }
  if (!from && !to) return null;
  const valid = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) &&
    new Date(d).toISOString().startsWith(d);
  if (!valid(from) || !valid(to) || from > to) throw new Error('CURATION_BATCH_INVALID_RANGE');
  return { from, to };
}

export async function exportCurationCorpus(workspaceDir, {
  outPath = '',
  incrementalOnly = false,
  packOverviewOnly = false,
  after = '',
  from = '',
  to = '',
  excludeBroadcastKeys = [],
  excludeEditIds = [],
  maxBroadcasts = 25,
  maxEdits = 30,
  allowAvatarFetch = true,
  rootDir = undefined,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const excludedBroadcastSet = new Set(excludeBroadcastKeys || []);
  const excludedEditSet = new Set(excludeEditIds || []);
  const wsCfg = existsSync(paths.configPath)
    ? JSON.parse(await readFile(paths.configPath, 'utf8'))
    : {};
  const incremental = incrementalOnly && !packOverviewOnly;
  if ((after || from || to) && !incremental) throw new Error('CURATION_BATCH_REQUIRES_INCREMENTAL');
  if (incremental && [maxEdits, maxBroadcasts].some(n => !Number.isSafeInteger(n) || n < 0)) {
    throw new Error('CURATION_BATCH_INVALID_LIMIT');
  }
  const range = await readBatch({ after, from, to, streamer: wsCfg.streamer, excludedBroadcastSet, excludedEditSet });
  const inRange = date => !range || (date >= range.from && date <= range.to);
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: recordRows }, { results: relRows }, { results: actRows }, { results: memRows }, { results: curRows }, { results: summaryRows }] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, category, details_json
         FROM broadcast_records WHERE local_date IS NOT NULL ORDER BY local_date ASC, start_at ASC`
      ).all(),
      store.DB.prepare(
        `SELECT r.video_id, r.local_date, r.relation, r.evidence,
                v.title AS video_title, v.published_on AS video_published_on,
                v.video_kind AS video_kind, v.match_status AS video_match_status,
                v.playback_status AS video_playback_status, v.metadata_json AS video_metadata_json
         FROM dayline_archive_relations r JOIN dayline_archive_videos v USING (platform, video_id)
         WHERE r.platform = 'youtube' AND r.relation IN ('broadcast_edit', 'broadcast_replay')`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, title, activity_type, aliases_json, summary, source_ids_json, ${LOCKED_ACTIVITY_MEMBER}
         FROM dayline_activities WHERE withdrawn = 0 ORDER BY activity_id ASC`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, broadcast_key, local_date, participation_role
         FROM dayline_activity_memberships ORDER BY local_date ASC`
      ).all(),
      store.DB.prepare(
        `SELECT broadcast_key, curation_source, display_title, role_label, what_happened, why_watch, game_chapters_json, llm_proposal_json, manager_locked, withdrawn
         FROM dayline_curations`
      ).all(),
      store.DB.prepare(
        `SELECT video_no, title, broadcast_date, metadata_json FROM dayline_archive_summaries`
      ).all().catch(() => ({ results: [] })),
    ]);

    const curationByKey = new Map();
    for (const c of curRows || []) {
      if (c?.broadcast_key) curationByKey.set(c.broadcast_key, c);
    }
    const summaryByVodNo = new Map();
    for (const s of summaryRows || []) {
      let meta = {};
      try { meta = JSON.parse(s.metadata_json || '{}'); } catch { meta = {}; }
      summaryByVodNo.set(String(s.video_no), {
        title: s.title || '',
        headline: meta.headline || '',
        summary: String(meta.summary || '').slice(0, 500),
        topics: Array.isArray(meta.topics) ? meta.topics.slice(0, 8) : [],
      });
    }

    // Project both verified and Wave 1 inferred/reconstructed replays onto their broadcasts,
    // keeping explicit relationStatus & replay clockKnown provenance intact.
    const verifiedReplayByKey = new Map();
    const hostReplayByKey = new Map();
    const linkedReplayByKey = new Map();
    const extractUniqueClue = (desc) => {
      const lines = String(desc || '').normalize('NFKC').split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length >= 6 && !/^https?:\/\//i.test(l) && !/^(?:#|▶|◆|▼|■|※|구독|좋아요|팬카페|트위터|인스타|유튜브|치지직|문의|메일)/i.test(l));
      return lines[0] ? lines[0].slice(0, 120) : '';
    };
    const recordByKeyDraft = new Map();
    for (const r of recordRows || []) {
      const k = resolveRecordBroadcastKey(r);
      if (!recordByKeyDraft.has(k)) recordByKeyDraft.set(k, r);
    }
    const singleBroadcastKeyByDate = new Map();
    for (const r of recordRows || []) {
      if (!r?.local_date) continue;
      let d = {};
      try { d = JSON.parse(r.details_json || '{}'); } catch { d = {}; }
      if (d?.withdrawn) continue;
      const k = resolveRecordBroadcastKey(r);
      if (!singleBroadcastKeyByDate.has(r.local_date)) singleBroadcastKeyByDate.set(r.local_date, k);
      else singleBroadcastKeyByDate.set(r.local_date, null);
    }
    for (const row of relRows) {
      if (row.relation !== 'broadcast_replay' || row.video_kind !== 'youtube_full_replay') continue;
      if (!row.video_title || ['held', 'withdrawn', 'restricted', 'unavailable', 'private', 'deleted'].includes(String(row.video_playback_status || ''))) continue;
      if (!['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'].includes(String(row.video_match_status || ''))) continue;
      let vMeta = {};
      try { vMeta = JSON.parse(row.video_metadata_json || '{}'); } catch { vMeta = {}; }
      if (vMeta.withdrawn || vMeta.isPrivate || vMeta.isUnlisted) continue;

      const targetTokens = [...String(row.evidence || '').matchAll(/(?:^|\s)target:(\S+)/g)].map((m) => m[1]).filter(Boolean);
      const keys = [];
      for (const tk of targetTokens) {
        if (recordByKeyDraft.has(tk)) keys.push(tk);
      }
      if (!keys.length) {
        const reconKey = `record:youtube_replay:${row.video_id}`;
        if (recordByKeyDraft.has(reconKey)) keys.push(reconKey);
        else if (['verified', 'verified_broadcast'].includes(String(row.video_match_status || ''))) {
          const singleKey = singleBroadcastKeyByDate.get(row.local_date);
          if (singleKey) keys.push(singleKey);
        }
      }
      if (!keys.length) continue;

      const replayClockKnown = Boolean(vMeta.actualStartTime && Number.isFinite(Date.parse(vMeta.actualStartTime)));
      const uniqueClue = extractUniqueClue(vMeta.description);
      for (const key of new Set(keys)) {
        const isReconstructed = key.startsWith('record:youtube_replay:') || /llm_reconstructed/i.test(String(row.evidence || ''));
        const isVerified = !isReconstructed && ['verified', 'verified_broadcast', 'multi_broadcast'].includes(String(row.video_match_status || ''));
        const relationStatus = isReconstructed ? 'reconstructed' : (isVerified ? 'verified' : 'inferred');
        const entry = {
          videoId: row.video_id,
          title: String(row.video_title).slice(0, 180),
          publishedOn: row.video_published_on || vMeta.publishedOn || '',
          broadcastDate: row.local_date || '',
          clockKnown: replayClockKnown,
          relationStatus,
          ...(uniqueClue ? { uniqueClue } : {}),
        };
        if (!linkedReplayByKey.has(key)) linkedReplayByKey.set(key, new Map());
        linkedReplayByKey.get(key).set(row.video_id, entry);
        if (isVerified) {
          if (!verifiedReplayByKey.has(key)) verifiedReplayByKey.set(key, new Map());
          verifiedReplayByKey.get(key).set(row.video_id, entry);
        } else {
          if (!hostReplayByKey.has(key)) hostReplayByKey.set(key, new Map());
          hostReplayByKey.get(key).set(row.video_id, entry);
        }
      }
    }
    const allBroadcasts = (recordRows || []).map((r) => {
      let details = {};
      try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
      const sMs = Date.parse(r.start_at);
      const eMs = Date.parse(r.end_at);
      const clockKnown = Boolean(
        r.start_at && r.end_at && Number.isFinite(sMs) && Number.isFinite(eMs)
        && details?.clockKnown !== false && details?.startApproximate !== true && details?.startAtApproximate !== true,
      );
      const durationKnown = details?.durationKnown !== false && (clockKnown || Number(details?.knownDurationSeconds) > 0 || eMs > sMs);
      const durationHours = durationKnown && Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs
        ? Math.round(((eMs - sMs) / 3_600_000) * 10) / 10
        : (durationKnown && Number(details?.knownDurationSeconds) > 0 ? Math.round((Number(details.knownDurationSeconds) / 3600) * 10) / 10 : null);
      const changes = broadcastChanges(r, details);
      const bKey = resolveRecordBroadcastKey(r);
      const cur = curationByKey.get(bKey) || null;
      const gameChapters = storedChapters(cur);
      const vodId = String(bKey).startsWith('chzzk:') ? String(bKey).slice(6) : '';
      const lokiSummary = vodId ? (summaryByVodNo.get(vodId) || null) : null;
      const recordStatus = (r.source === 'youtube_replay' || details?.reconstructedFrom === 'youtube_replay')
        ? 'reconstructed'
        : (details?.verificationStatus === 'inferred' ? 'inferred' : 'verified');
      const verifiedReplays = verifiedReplayByKey.has(bKey) ? [...verifiedReplayByKey.get(bKey).values()] : [];
      const hostReplays = hostReplayByKey.has(bKey) ? [...hostReplayByKey.get(bKey).values()] : [];
      const linkedReplays = linkedReplayByKey.has(bKey) ? [...linkedReplayByKey.get(bKey).values()] : [];
      return {
        broadcastKey: bKey,
        date: r.local_date,
        durationHours,
        startAt: clockKnown ? r.start_at : null,
        endAt: clockKnown ? r.end_at : null,
        clockKnown,
        ...(durationKnown === false ? { durationKnown: false } : {}),
        recordStatus,
        category: r.category || '',
        title: r.title || '',
        curationSource: cur?.curation_source || '',
        displayTitle: cur?.display_title || '',
        managerLocked: cur?.manager_locked === 1 || details?.managerLocked === true,
        withdrawn: cur?.withdrawn === 1 || details?.withdrawn === true,
        hasRichCuration: Boolean(
          cur
          && ['llm_blind', 'hybrid', 'manager'].includes(cur.curation_source)
          && String(cur.display_title || '').trim()
          && String(cur.what_happened || cur.why_watch || '').trim()
        ),
        peakViewers: details?.metrics?.peakViewers?.value ?? null,
        vodViews: details?.metrics?.vodViews?.value ?? null,
        ...(changes.length ? { changes: changes.slice(0, 32) } : {}),
        ...(changes.length > 32 ? { omittedChanges: changes.length - 32 } : {}),
        ...(gameChapters.length ? { gameChapters } : {}),
        ...(verifiedReplays.length ? { verifiedReplays } : {}),
        ...(hostReplays.length ? { hostReplays } : {}),
        ...(linkedReplays.length ? { linkedReplays } : {}),
        ...(lokiSummary ? { lokiSummary } : {}),
      };
    });

    const evidence = await gameEvidence(store, paths, wsCfg.streamer, allBroadcasts);
    for (const broadcast of allBroadcasts) {
      const sources = evidence.byKey.get(broadcast.broadcastKey);
      if (!sources) continue;
      broadcast.gameEvidence = [...sources.values()];
      const prior = curationByKey.get(broadcast.broadcastKey)?.llm_proposal_json;
      const proposal = JSON.parse(prior || '{}');
      const reviewed = reviewedGames([...(proposal?.reviewedGames || []), ...(proposal?.gameHints || [])], sources, wsCfg.streamer?.name);
      if (reviewed.length) broadcast.reviewedGames = reviewed;
      if (!broadcast.category && !reviewed.length && broadcast.gameEvidence.some(isVerifiedGame)) {
        broadcast.hasRichCuration = false;
      }
    }
    const sameDayCounts = new Map();
    for (const b of allBroadcasts) {
      if (!b.date || b.withdrawn) continue;
      sameDayCounts.set(b.date, (sameDayCounts.get(b.date) || 0) + 1);
    }

    const broadcasts = packOverviewOnly
      ? allBroadcasts
          .filter((b) => !b.withdrawn)
          .slice()
          .sort((a, b) => String(b.date).localeCompare(String(a.date)))
          .slice(0, Math.min(Math.max(10, Number(maxBroadcasts) || 25), 25))
          .map((b) => ({
            broadcastKey: b.broadcastKey,
            startAt: b.startAt, endAt: b.endAt, managerLocked: b.managerLocked,
            clockKnown: b.clockKnown === true,
            ...(b.durationKnown === false ? { durationKnown: false } : {}),
            ...(b.durationHours != null ? { durationHours: b.durationHours } : {}),
            recordStatus: b.recordStatus || 'verified',
            date: b.date,
            category: b.category,
            title: b.title,
            ...(b.displayTitle ? { displayTitle: b.displayTitle } : {}),
            ...(b.changes?.length ? { changes: b.changes, omittedChanges: b.omittedChanges } : {}),
            ...(b.gameChapters?.length ? { gameChapters: b.gameChapters } : {}),
            ...(b.gameEvidence ? { gameEvidence: b.gameEvidence, reviewedGames: b.reviewedGames } : {}),
            ...(b.verifiedReplays?.length ? { verifiedReplays: b.verifiedReplays } : {}),
            ...(b.hostReplays?.length ? { hostReplays: b.hostReplays } : {}),
            ...(b.linkedReplays?.length ? { linkedReplays: b.linkedReplays } : {}),
            ...(b.lokiSummary ? { lokiHeadline: b.lokiSummary.headline || b.lokiSummary.title || '' } : {}),
          }))
      : (incrementalOnly
          ? allBroadcasts
              .filter((b) => !b.withdrawn && !b.managerLocked && !b.hasRichCuration && !excludedBroadcastSet.has(b.broadcastKey)
                && inRange(b.date))
              .slice()
              .sort((a, b) => String(b.date).localeCompare(String(a.date)))
              .slice(0, maxBroadcasts)
          : allBroadcasts.filter((b) => !b.withdrawn && !b.managerLocked && !excludedBroadcastSet.has(b.broadcastKey)));

    const relDatesByVideo = new Map();
    const hasEditLinkSet = new Set();
    for (const rel of relRows || []) {
      if (!rel?.video_id) continue;
      if (rel.relation === 'broadcast_edit') {
        hasEditLinkSet.add(rel.video_id);
        if (!relDatesByVideo.has(rel.video_id)) relDatesByVideo.set(rel.video_id, []);
        if (rel.local_date) relDatesByVideo.get(rel.video_id).push(rel.local_date);
      }
    }

    const activeActivityNames = (actRows || []).map((a) => String(a.title || '').trim()).filter(Boolean);
    const toEdit = (v) => {
      let meta = {};
      try { meta = JSON.parse(v.metadata_json || '{}'); } catch { meta = {}; }
      const bDates = relDatesByVideo.get(v.video_id) || (Array.isArray(meta.broadcastDates) ? meta.broadcastDates : []);
      const matchStatus = String(v.match_status || meta.matchStatus || 'unmatched');
      const primaryDate = bDates[0] || '';
      const sameDayCount = primaryDate ? (sameDayCounts.get(primaryDate) || 0) : 0;
      const compWin = parseCompilationCalendarWindow(v.title || '', v.published_on || '');
      const isCalendarWindowCompilation = Boolean(compWin.isCompilation && compWin.startDate && compWin.endDate);
      const isShort = v.video_kind === 'youtube_short' || Boolean(meta.isShort);
      const effectivelyStandaloneLocked = meta.agentStandaloneLocked === true && !isCalendarWindowCompilation && isExplicitStandaloneEdit(v.title || '', '', { activityNames: activeActivityNames });
      const isVerifiedOrHeldStatus = ['verified', 'verified_broadcast', 'multi_broadcast', 'held'].includes(matchStatus);
      const isSeriesOnlyAttributed = meta.seriesAttributed === true && Array.isArray(meta.explicitActivityIds) && meta.explicitActivityIds.length > 0;
      const needsPinpointUpgrade = matchStatus === 'inferred' && meta.pinpointAttempted !== true && !meta.intervalVerified;
      const needsBroadcastMatch = (v.video_kind === 'youtube_edit' || isShort)
        && meta.managerLocked !== true
        && !effectivelyStandaloneLocked
        && !meta.intervalVerified
        && !isVerifiedOrHeldStatus
        && !isSeriesOnlyAttributed
        && (needsPinpointUpgrade || !hasEditLinkSet.has(v.video_id) || matchStatus === 'unmatched' || (matchStatus === 'date_only' && sameDayCount > 1));
      const description = String(meta.description || '').replace(/\r\n/g, '\n').trim().slice(0, 600);
      return {
        videoId: v.video_id,
        videoKind: v.video_kind,
        isShort,
        publishedOn: v.published_on || '',
        broadcastDates: bDates,
        matchStatus,
        agentStandaloneLocked: meta.agentStandaloneLocked === true,
        needsBroadcastMatch,
        title: v.title || '',
        ...(description ? { description } : {}),
        durationSeconds: meta.durationSeconds ?? null,
        topicHint: typeof meta.topicHint === 'string' ? meta.topicHint : '',
        explicitCategories: Array.isArray(meta.explicitCategories) ? meta.explicitCategories : [],
        explicitActivityIds: Array.isArray(meta.explicitActivityIds) ? meta.explicitActivityIds : [],
        curationSource: meta.curationSource || '',
        managerLocked: meta.managerLocked === true,
      };
    };
    const needsReview = (v) => (
      (v.videoKind === 'youtube_edit' || v.isShort)
      && !v.managerLocked
      && !excludedEditSet.has(v.videoId)
      && !isExplicitStandaloneEdit(v.title || '', '', { activityNames: activeActivityNames })
      && (
        ((!String(v.topicHint || '').trim() || !v.explicitCategories.length) && v.curationSource !== 'llm' && !v.agentStandaloneLocked)
        || v.needsBroadcastMatch
      )
    );

    // Limit each read and the output, not the search for pending edits. A recent
    // page can consist entirely of replays, reviewed rows or manager locks.
    const allYoutubeEdits = [];
    const limit = incremental ? Math.min(EDIT_PAGE_SIZE, maxEdits) : EDIT_PAGE_SIZE;
    const query = store.DB.prepare(
      `SELECT video_id, title, published_on, video_kind, match_status, metadata_json
       FROM dayline_archive_videos
       WHERE platform = 'youtube' AND ${incremental ? "video_kind IN ('youtube_edit', 'youtube_short')" : "video_kind IN ('youtube_edit', 'youtube_short', 'youtube_full_replay')"}
         AND COALESCE(playback_status, '') <> 'withdrawn'
         AND COALESCE(match_status, '') <> 'held'
         AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
         ${range ? 'AND published_on BETWEEN ? AND ?' : ''}
       ORDER BY published_on DESC, video_id LIMIT ? OFFSET ?`
    );
    const dates = range ? [range.from, range.to] : [];
    for (let offset = 0; allYoutubeEdits.length < limit; offset += EDIT_PAGE_SIZE) {
      const { results } = await query.bind(...dates, EDIT_PAGE_SIZE, offset).all();
      for (const row of results) {
        if (excludedEditSet.has(row.video_id)) continue;
        const edit = toEdit(row);
        if (!incremental || needsReview(edit)) allYoutubeEdits.push(edit);
        if (allYoutubeEdits.length === limit) break;
      }
      if (!incremental || results.length < EDIT_PAGE_SIZE) break;
    }
    const selectedRawEdits = packOverviewOnly ? [] : allYoutubeEdits;
    const youtubeEdits = await Promise.all(selectedRawEdits.map(async (ed) => {
      if (!ed.needsBroadcastMatch) return ed;
      const pubOn = String(ed.publishedOn || '').trim();
      const compWin = parseCompilationCalendarWindow(ed.title, pubOn);
      const useCompWin = Boolean(compWin.isCompilation && compWin.startDate && compWin.endDate);
      const pubMs = pubOn ? Date.parse(`${pubOn}T23:59:59+09:00`) : NaN;
      const isComp = isCompilationEditTitle(ed.title) || useCompWin;
      const transcriptExcerpt = await readCachedVttExcerptLocal(vttCacheDir, ed.videoId, isComp ? 2400 : 800, {
        multiScene: isComp,
        sceneWindows: isComp ? 16 : 10,
      });
      const clueInfo = extractYoutubeBroadcastClues({
        videoKind: ed.videoKind,
        title: ed.title,
        description: ed.description || '',
        publishedOn: pubOn,
      });
      const editDates = new Set([
        ...(Array.isArray(ed.broadcastDates) ? ed.broadcastDates : []),
        ...(Array.isArray(clueInfo?.explicitDates) ? clueInfo.explicitDates : []),
      ]);
      // Force-include explicit YYYY-MM-DD / YYYY.MM.DD / YYYY년 MM월 DD일 clues from the first 600 chars of description
      // strictly as candidate ranking hints (never as automatic links).
      const descClueText = String(ed.description || '').normalize('NFKC');
      for (const m of descClueText.matchAll(/(?<![\d./-])(20\d{2})([.\-/])(\d{1,2})\2(\d{1,2})(?![\d./-])/g)) {
        const y = Number(m[1]), mo = Number(m[3]), da = Number(m[4]);
        if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
          const iso = `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
          if (!pubOn || iso <= pubOn) editDates.add(iso);
        }
      }
      for (const m of descClueText.matchAll(/(20\d{2})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) {
        const y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
        if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
          const iso = `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
          if (!pubOn || iso <= pubOn) editDates.add(iso);
        }
      }
      const editCats = new Set(
        (Array.isArray(ed.explicitCategories) ? ed.explicitCategories : [])
          .map(normRankCat)
          .filter((c) => c && !GENERIC_RANK_CATEGORIES.has(c)),
      );
      const editTokens = extractRankTokens(`${ed.title || ''} ${ed.description ? String(ed.description).slice(0, 300) : ''} ${ed.topicHint || ''} ${transcriptExcerpt.slice(0, 300)}`);
      const eligibleCandidates = allBroadcasts.filter((b) => {
        if (!inRange(b.date) || b.withdrawn || isScheduleOrFragmentBroadcast(b)) return false;
        if (pubOn && b.date > pubOn) return false;
        if (editDates.has(b.date)) return true;
        if (useCompWin) {
          return b.date >= compWin.startDate && b.date <= compWin.endDate;
        }
        if (Number.isFinite(pubMs)) {
          const bMs = Date.parse(`${b.date}T00:00:00+09:00`);
          if (Number.isFinite(bMs) && (pubMs - bMs) > 90 * 86_400_000) return false;
        }
        return true;
      });
      const scored = eligibleCandidates.map((b) => {
        let score = 0;
        if (editDates.has(b.date)) score += 120;
        if (editCats.size) {
          const bCats = new Set(
            [b.category, ...(Array.isArray(b.changes) ? b.changes.map((c) => c?.category) : [])]
              .map(normRankCat)
              .filter((c) => c && !GENERIC_RANK_CATEGORIES.has(c)),
          );
          for (const c of editCats) {
            if (bCats.has(c)) score += 45;
          }
        }
        if (editTokens.size) {
          const bText = [
            b.title || '',
            b.category || '',
            ...(Array.isArray(b.changes) ? b.changes.map((c) => `${c?.title || ''} ${c?.category || ''}`) : []),
            b.lokiSummary?.headline || '',
            b.lokiSummary?.title || '',
          ].join(' ');
          const bTokens = extractRankTokens(bText);
          let overlap = 0;
          for (const tok of editTokens) {
            if (bTokens.has(tok)) {
              overlap += 10;
              if (overlap >= 60) break;
            }
          }
          score += overlap;
        }
        return { b, score };
      });
      scored.sort((a, b) => (b.score - a.score) || String(b.b.date).localeCompare(String(a.b.date)));
      const limit = useCompWin ? 35 : 30;
      const shortlistTruncated = scored.length > limit;
      const candidateBroadcasts = scored
        .slice(0, limit)
        .map(({ b }) => ({
          broadcastKey: b.broadcastKey,
          date: b.date,
          title: b.title,
          category: b.category,
          ...(b.changes?.length ? { changes: b.changes.map((c) => c.title || c.category).filter(Boolean).slice(0, 6) } : {}),
          ...(b.lokiSummary ? { lokiHeadline: b.lokiSummary.headline || b.lokiSummary.title || '' } : {}),
        }));
      return {
        ...ed,
        ...(editDates.size ? { extractedDates: [...editDates].sort() } : {}),
        shortlistTruncated,
        ...(useCompWin ? { compilationWindow: { startDate: compWin.startDate, endDate: compWin.endDate } } : {}),
        candidateBroadcasts,
        ...(transcriptExcerpt ? { transcriptExcerpt } : {}),
      };
    }));

    const visibleByKey = new Map(allBroadcasts.filter(b => !b.withdrawn).map(b => [b.broadcastKey,b]));
    const membersByAct = new Map();
    for (const m of memRows || []) {
      if (!visibleByKey.has(m.broadcast_key)) continue;
      if (!membersByAct.has(m.activity_id)) membersByAct.set(m.activity_id, []);
      membersByAct.get(m.activity_id).push({
        broadcastKey: m.broadcast_key,
        date: m.local_date,
        role: m.participation_role,
      });
    }

    const currentActivities = (actRows || []).map((a) => {
      let aliases = [];
      try { aliases = JSON.parse(a.aliases_json || '[]'); } catch { /* Older packs may not have aliases. */ }
      const members = membersByAct.get(a.activity_id) || [];
      // A recent export may have no titles at all for an older season.
      const unique = [...new Map(members.map((m) => [m.broadcastKey, m])).values()];
      const sample = packOverviewOnly
        ? (unique.length <= 5 ? unique : [unique[0], unique[1], unique[Math.floor(unique.length / 2)], unique.at(-2), unique.at(-1)])
        : (unique.length <= 3 ? unique : [unique[0], unique[Math.floor(unique.length / 2)], unique.at(-1)]);
      const examples = sample.map(({ broadcastKey, date }) => {
        const { title, category } = visibleByKey.get(broadcastKey);
        return { broadcastKey, date, title, category };
      });
      return {
        id: a.activity_id,
        title: a.title,
        aliases: Array.isArray(aliases) ? aliases.filter(v => typeof v === 'string' && v !== a.title) : [],
        examples,
        ...activityInfo(a),
        summary: a.summary || '',
        members: packOverviewOnly ? members.slice(0, 24) : members,
        ...(packOverviewOnly && members.length > 24 ? { totalMembers: members.length } : {}),
      };
    });

    const signalBroadcasts = packOverviewOnly ? allBroadcasts.filter((b) => !b.withdrawn) : broadcasts;
    const signalEdits = packOverviewOnly ? allYoutubeEdits : youtubeEdits;
    const bracketClusters = new Map();
    const worldcupMentions = [];
    const cupMentions = [];
    const watchpartyMentions = [];
    const serverMentions = [];
    const collabMentions = [];
    for (const b of signalBroadcasts) {
      for (const m of String(b.title || '').matchAll(/[\[【]([^\]】]{2,36})[\]】]/g)) {
        const tag = String(m[1] || '').trim();
        if (!tag || /^\d{2,4}[.\-/]\d{1,2}[.\-/]\d{1,2}$/.test(tag)) continue;
        if (wsCfg?.streamer?.name && tag.toLowerCase() === String(wsCfg.streamer.name).toLowerCase()) continue;
        const norm = tag.toLowerCase().replace(/\s+/g, '');
        if (!bracketClusters.has(norm)) bracketClusters.set(norm, { tag, dates: new Set(), count: 0 });
        bracketClusters.get(norm).dates.add(b.date);
        bracketClusters.get(norm).count += 1;
      }
      if (/월드컵/.test(b.title || '')) {
        worldcupMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
      if (/(?:대회|(?<![가-힣A-Za-z])컵(?![가-힣])|[가-힣A-Za-z]{2,}컵|내전|스크림|드래프트|결승|\bcup\b)/i.test(b.title || '')) {
        cupMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
      if (/같이\s*보기|입중계|중계방|응원방|watch\s*party|관전/i.test(b.title || '')) {
        watchpartyMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
      if (/서버|생존기|살아남기|밸리|타운|아일랜드|농장/.test(b.title || '')) {
        serverMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
      if (/합방|\bw\.|\bwith\b|내전|스크림/.test(b.title || '')) {
        collabMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
    }
    // Keep older, ungrouped episodes discoverable across batch boundaries.
    // Use title evidence only here. Full transcripts remain in the current batch.
    const known = new Set(broadcasts.map(b => b.broadcastKey));
    for (const a of currentActivities) for (const m of a.examples) known.add(m.broadcastKey);
    const categories = new Set(broadcasts.map(b => b.category).filter(Boolean));
    const relatedBroadcasts = [];
    if (packOverviewOnly || incrementalOnly) {
      for (let i = allBroadcasts.length - 1; i >= 0; i--) {
        const b = allBroadcasts[i];
        if (!inRange(b.date) || b.withdrawn || b.managerLocked || known.has(b.broadcastKey)) continue;
        if (!packOverviewOnly && !categories.has(b.category)) continue;
        if (packOverviewOnly) {
          const changeTitles = [...new Set((b.changes || []).map((c) => c?.title).filter((t) => t && t !== b.title))].slice(0, 3);
          relatedBroadcasts.push({
            broadcastKey: b.broadcastKey,
            date: b.date,
            category: b.category,
            title: b.title,
            ...(changeTitles.length ? { changeTitles } : {}),
          });
        } else {
          relatedBroadcasts.push({
            broadcastKey: b.broadcastKey, date: b.date, category: b.category, title: b.title,
            ...(b.changes?.length ? { changes: b.changes, omittedChanges: b.omittedChanges } : {}),
            ...(b.gameChapters?.length ? { gameChapters: b.gameChapters } : {}),
            ...(b.gameEvidence ? { gameEvidence: b.gameEvidence, reviewedGames: b.reviewedGames } : {}),
            ...(b.verifiedReplays ? { verifiedReplays: b.verifiedReplays } : {}),
          });
        }
        if (relatedBroadcasts.length >= (packOverviewOnly ? 120 : 20)) break;
      }
    }
    const candidateSignals = {
      ...(packOverviewOnly && evidence.series.length ? { channelEpisodes: evidence.series.slice(0, 40) } : {}),
      // Do not let a batch boundary hide a prior game segment or an excluded session.
      relatedBroadcasts,
      bracketTags: [...bracketClusters.values()]
        .map((c) => ({ tag: c.tag, dates: [...c.dates].sort(), count: c.count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
        .slice(0, 60),
      worldcupMentions: worldcupMentions.slice(0, 40),
      cupMentions: cupMentions.slice(0, 60),
      watchpartyMentions: watchpartyMentions.slice(0, 80),
      serverMentions: serverMentions.slice(0, 80),
      collabMentions: collabMentions.slice(0, 80),
    };

    const hasWork = Boolean(broadcasts.length || allYoutubeEdits.length);

    const corpus = {
      schema: 'cva-dayline.curation-corpus.v2',
      exportedAt: new Date(nowMs).toISOString(),
      incrementalOnly: Boolean(incrementalOnly),
      packOverviewOnly: Boolean(packOverviewOnly),
      ...(range ? { reviewRange: range } : {}),
      ...(after ? { previous: { broadcastKeys: [...excludedBroadcastSet], videoIds: [...excludedEditSet] } } : {}),
      hasWork,
      streamer: {
        name: wsCfg?.streamer?.name || '',
        channelId: wsCfg?.streamer?.channelId || '',
        youtubeChannelId: wsCfg?.streamer?.youtubeChannelId || '',
        youtubeVodChannelId: wsCfg?.streamer?.youtubeVodChannelId || '',
      },
      candidateSignals,
      llmOptimizationSignals: await (async () => {
        let aliasEngine = null;
        try {
          const eng = await loadSharedEngine(rootDir);
          let rawPack = null;
          const packCfgPath = `${paths.channelPackDir}/streamer.config.json`;
          if (existsSync(packCfgPath)) {
            const [s, t, c] = await Promise.all([
              readFile(packCfgPath, 'utf8').then(JSON.parse).catch(() => null),
              readFile(`${paths.channelPackDir}/taxonomy.json`, 'utf8').then(JSON.parse).catch(() => ({})),
              readFile(`${paths.channelPackDir}/curation-overrides.json`, 'utf8').then(JSON.parse).catch(() => ({})),
            ]);
            if (s) rawPack = { schemaVersion: 1, streamer: s, taxonomy: t, curation: c };
          }
          aliasEngine = rawPack && eng?.categoryAliases?.createCategoryAliasEngine
            ? eng.categoryAliases.createCategoryAliasEngine(rawPack)
            : eng?.categoryAliases;
        } catch {
          aliasEngine = null;
        }
        const uncategorizedEdits = [];
        for (const v of signalEdits) {
          if (v.videoKind !== 'youtube_edit') continue;
          const cats = aliasEngine?.detectTextCategories ? aliasEngine.detectTextCategories(v.title) : [];
          if (!cats.some((c) => c && c !== 'talk')) {
            uncategorizedEdits.push({ videoId: v.videoId, title: v.title, publishedOn: v.publishedOn });
          }
        }
        const crypticOrMultiPartBroadcasts = [];
        const rawCatCounts = new Map();
        const prefixCounts = new Map();
        for (const b of signalBroadcasts) {
          if (b.category) rawCatCounts.set(b.category, (rawCatCounts.get(b.category) || 0) + 1);
          for (const ch of b.changes || []) {
            if (ch?.category) rawCatCounts.set(ch.category, (rawCatCounts.get(ch.category) || 0) + 1);
          }
          const t = String(b.title || '').trim();
          const pm = /^(?:\[([^\]]{1,32})\]|【([^】]{1,32})】)/.exec(t);
          if (pm) {
            const pTxt = String(pm[1] || pm[2] || '').trim();
            if (pTxt) prefixCounts.set(pTxt, (prefixCounts.get(pTxt) || 0) + 1);
          }
          const isMultiPart = /\s(?:\+|·|\/)\s|(?:1부|2부|part\s*\d)/i.test(t) || (b.changes?.length || 0) >= 2;
          const isGeneric = /^(?:잡담|소통|겜|게임|방송|ㅎㅇ|하이|테스트|\?+)$/i.test(t);
          if (isMultiPart || isGeneric) {
            crypticOrMultiPartBroadcasts.push({
              broadcastKey: b.broadcastKey,
              date: b.date,
              title: b.title,
              category: b.category,
              changeCount: b.changes?.length || 0,
            });
          }
        }
        let currentSkin = null;
        const skinPath = join(paths.channelPackDir, 'skin.json');
        if (existsSync(skinPath)) {
          try { currentSkin = JSON.parse(await readFile(skinPath, 'utf8')); } catch { currentSkin = null; }
        }
        const topCategories = [...rawCatCounts.entries()]
          .map(([category, count]) => ({ category, count }))
          .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
        // Resolve local avatar (or best-effort fetch Chzzk profile avatar) and extract dominant palette hints.
        let localAvatarPath = '';
        const relAvatar = String(wsCfg?.streamer?.brandAvatar || '').trim();
        if (relAvatar && /^\.\/images\/[\w.-]+$/i.test(relAvatar)) {
          const candidate = join(paths.webDir, relAvatar.slice(2));
          if (existsSync(candidate)) localAvatarPath = candidate;
        }
        if (!localAvatarPath) {
          for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
            const candidate = join(paths.webDir, 'images', `channel-avatar.${ext}`);
            if (existsSync(candidate)) { localAvatarPath = candidate; break; }
          }
        }
        if (!localAvatarPath && allowAvatarFetch !== false && typeof globalThis.fetch === 'function' && /^[0-9a-f]{32}$/i.test(String(wsCfg?.streamer?.channelId || ''))) {
          try {
            const { downloadChannelAvatarToWorkspace, resolveChzzkChannelIdentity } = await import('./init.mjs');
            const prof = await resolveChzzkChannelIdentity(wsCfg.streamer.channelId, { lookupProfile: true });
            if (prof?.channelImageUrl) {
              const savedRel = await downloadChannelAvatarToWorkspace(prof.channelImageUrl, join(paths.webDir, 'images'));
              if (savedRel && /^\.\/images\/[\w.-]+$/i.test(savedRel)) {
                const candidate = join(paths.webDir, savedRel.slice(2));
                if (existsSync(candidate)) localAvatarPath = candidate;
              }
            }
          } catch {
            // Optional avatar fetch must never block curation export.
          }
        }
        const avatarPalette = localAvatarPath ? await extractAvatarPalette(localAvatarPath).catch(() => []) : [];
        return {
          uncategorizedEdits: uncategorizedEdits.slice(0, 60),
          crypticOrMultiPartBroadcasts: crypticOrMultiPartBroadcasts.slice(0, 60),
          observedRawCategories: topCategories,
          detectedTitlePrefixes: [...prefixCounts.entries()]
            .filter(([, count]) => count >= 2)
            .map(([prefix, count]) => ({ prefix, count }))
            .sort((a, b) => b.count - a.count || a.prefix.localeCompare(b.prefix))
            .slice(0, 40),
          skinHints: {
            activeSkin: currentSkin,
            hasBrandAvatar: Boolean(wsCfg?.streamer?.brandAvatar || localAvatarPath),
            avatarPalette,
            recommendedDefaultIntensity: 'subtle',
            topCategories: topCategories.slice(0, 8).map((c) => c.category),
            allowed: {
              preset: ['default', 'warm-amber', 'ocean-breeze', 'forest-mint', 'berry-rose', 'violet-night', 'monochrome-ink'],
              intensity: ['subtle', 'vivid'],
              defaultTheme: ['light', 'dark', 'system'],
              radius: ['sharp', 'balanced', 'soft', 'bubble'],
              density: ['compact', 'comfortable', 'airy'],
              iconStyle: ['duotone', 'line', 'soft-chip'],
              heroPattern: ['sunburst', 'sparkles', 'notebook', 'minimal'],
            },
          },
        };
      })(),
      broadcasts,
      youtubeEdits,
      currentActivities,
    };

    if (outPath) {
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify(corpus, null, 2) + '\n', 'utf8');
    }

    return {
      ok: true,
      hasWork,
      incrementalOnly: Boolean(incrementalOnly),
      workspace: paths.root,
      outPath: outPath || null,
      counts: {
        broadcasts: broadcasts.length,
        youtubeEdits: youtubeEdits.length,
        currentActivities: currentActivities.length,
      },
      corpus,
    };
  } finally {
    store.close();
  }
}

export async function applyCuratedActivities(workspaceDir, {
  inputPath = '',
  payload = null,
  replaceAuto = true,
  pinpointVerify = true,
  verifyPinpointFn = null,
  ytDlpBin = '',
  allowPinpointDownload = true,
  rootDir = undefined,
  nowMs = Date.now(),
} = {}) {
  return withActivityLock(workspaceDir, async () => {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = existsSync(paths.configPath)
    ? JSON.parse(await readFile(paths.configPath, 'utf8'))
    : {};
  const channelId = wsCfg?.streamer?.channelId || 'streamer';

  let raw = payload;
  if (!raw) {
    if (!inputPath) throw new Error('CURATE_INPUT_REQUIRED');
    raw = JSON.parse(await readFile(inputPath, 'utf8'));
  }
  const channelPackPatch = raw?.channelPackPatch && typeof raw.channelPackPatch === 'object' ? raw.channelPackPatch : null;
  const broadcastCurations = Array.isArray(raw?.broadcastCurations) ? raw.broadcastCurations : [];
  const editCurations = Array.isArray(raw?.editCurations) ? raw.editCurations : [];
  const hasActivitiesArray = Array.isArray(raw) || Array.isArray(raw?.activities);
  const activitiesIn = hasActivitiesArray
    ? (Array.isArray(raw) ? raw : raw.activities)
    : ((channelPackPatch || broadcastCurations.length || editCurations.length || Array.isArray(raw?.withdrawnIds)) ? [] : null);
  if (!activitiesIn) throw new Error('CURATE_ACTIVITIES_ARRAY_REQUIRED');
  const withdrawnIds = Array.isArray(raw?.withdrawnIds)
    ? raw.withdrawnIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];

  const nowIso = new Date(nowMs).toISOString();
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: recordRows }, { results: existingActs }, { results: existingCurs }] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, title, category, start_at, end_at, details_json FROM broadcast_records WHERE local_date IS NOT NULL`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, ${LOCKED_ACTIVITY_MEMBER} FROM dayline_activities`
      ).all(),
      store.DB.prepare(
        `SELECT broadcast_key, manager_locked, withdrawn, game_chapters_json FROM dayline_curations`
      ).all(),
    ]);

    const chaptersByKey = new Map((existingCurs || []).map(c => [c.broadcast_key, storedChapters(c)]));
    const lockedOrWithdrawnBroadcasts = new Set();
    for (const c of existingCurs || []) {
      if (c?.broadcast_key && (c.manager_locked === 1 || c.withdrawn === 1)) {
        lockedOrWithdrawnBroadcasts.add(c.broadcast_key);
      }
    }

    const recordByKey = new Map();
    const recordsByDate = new Map();
    for (const r of recordRows || []) {
      const broadcastKey = resolveRecordBroadcastKey(r);
      let rDetails = {};
      try { rDetails = JSON.parse(r.details_json || '{}'); } catch {}
      if (rDetails?.managerLocked === true || rDetails?.withdrawn === true) {
        lockedOrWithdrawnBroadcasts.add(broadcastKey);
        lockedOrWithdrawnBroadcasts.add(`record:${r.source}:${r.record_id}`);
      }
      const titleChanges = broadcastChanges(r, rDetails);
      const item = {
        broadcastKey, date: r.local_date, title: r.title, category: r.category, titleChanges,
        durationSec: (Date.parse(r.end_at) - Date.parse(r.start_at)) / 1000,
        changes: [...titleChanges, ...(chaptersByKey.get(broadcastKey) || [])],
      };
      recordByKey.set(broadcastKey, item);
      if (!recordsByDate.has(r.local_date)) recordsByDate.set(r.local_date, []);
      recordsByDate.get(r.local_date).push(item);
    }

    const withdrawnExisting = new Set();
    const existingActById = new Map();
    const existingAutoIds = [];
    for (const row of existingActs || []) {
      if (row.withdrawn === 1) withdrawnExisting.add(row.activity_id);
      const info = activityInfo(row);
      if (info.canReclassify) existingAutoIds.push(row.activity_id);
      existingActById.set(row.activity_id, { ...row, ...info });
    }

    // Only explicit full replacement can revise a previously agent-curated decision.
    const canReplace = (prev) => prev?.canReclassify || (replaceAuto && prev?.source === 'agent_curated');
    const statements = [];
    let withdrawnCount = 0;
    for (const wid of withdrawnIds) {
      if (withdrawnExisting.has(wid) || !canReplace(existingActById.get(wid))) continue;
      withdrawnCount += 1;
      statements.push(store.DB.prepare(
        `UPDATE dayline_activities SET withdrawn = 1, updated_at = ? WHERE activity_id = ?`
      ).bind(nowIso, wid));
      withdrawnExisting.add(wid);
    }

    const normalized = [];
    const { results: memberships } = await store.DB.prepare(
      'SELECT activity_id, broadcast_key FROM dayline_activity_memberships'
    ).all();
    const sharedTypes = new Set(['server', 'tournament', 'watchparty', 'collab']);
    const sharedKeys = new Set(memberships.filter(m => !withdrawnExisting.has(m.activity_id)
      && sharedTypes.has(existingActById.get(m.activity_id)?.type)).map(m => m.broadcast_key));
    // Resolve shared activities before story games, independent of JSON order.
    const isStory = a => String(a?.type || a?.activityType || '').trim().toLowerCase() === 'story';
    for (const item of [...activitiesIn].sort((a, b) => Number(isStory(a)) - Number(isStory(b)))) {
      if (!item || typeof item !== 'object') throw new Error('INVALID_CURATED_ACTIVITY_ENTRY');
      const title = String(item.title || '').trim();
      if (!title) throw new Error('CURATED_ACTIVITY_TITLE_REQUIRED');
      const rawType = String(item.type || item.activityType || '').trim().toLowerCase();
      if (!VALID_INPUT_TYPES.has(rawType)) {
        throw new Error(`INVALID_ACTIVITY_TYPE:${rawType}`);
      }
      const id = sanitizeActivityId(item.id || item.activityId, title, rawType);
      if (withdrawnExisting.has(id)) continue;

      const previous = existingActById.get(id);
      const sameType = previous?.type === rawType;
      if (previous && !canReplace(previous) && !(sameType && previous.source === 'agent_curated')) continue;

      const resolvedMembers = new Map();
      const defaultRole = rawType === 'watchparty' ? 'spectating' : 'actual_participation';
      const addResolved = (record, role = defaultRole, evidence = '') => {
        if (!record || !VALID_ROLES.has(role) || lockedOrWithdrawnBroadcasts.has(record.broadcastKey)) return;
        const { broadcastKey, date } = record;
        resolvedMembers.set(`${broadcastKey}|${date}`, {
          broadcastKey, date, role, isActual: role === 'actual_participation' ? 1 : 0,
          evidence: typeof evidence === 'string' ? evidence.trim().slice(0, 120) : '',
        });
      };

      // Explicit references take precedence. Never broaden a failed lookup to the whole day.
      if (Object.hasOwn(item, 'members')) {
        if (!Array.isArray(item.members)) continue;
        for (const m of item.members) {
          const rec = recordByKey.get(String(m?.broadcastKey || ''));
          if (!rec || (m.date != null && m.date !== rec.date)) continue;
          if (m.isActualParticipation === false && (!m.role || m.role === 'actual_participation')) continue;
          addResolved(rec, m.role, m.evidence);
        }
      } else if (Object.hasOwn(item, 'broadcastKeys')) {
        if (!Array.isArray(item.broadcastKeys)) continue;
        for (const key of item.broadcastKeys) addResolved(recordByKey.get(String(key)));
      } else if (Array.isArray(item.dates)) {
        for (const date of item.dates) {
          const matches = recordsByDate.get(date);
          if (matches?.length === 1) addResolved(matches[0]);
        }
      }

      if (!resolvedMembers.size) continue;
      if (rawType === 'story') {
        // A game shared by all episodes must survive the per-segment check.
        let common;
        const played = new Set();
        for (const m of resolvedMembers.values()) {
          const b = recordByKey.get(m.broadcastKey);
          const games = campaignGames(b, sharedKeys.has(m.broadcastKey), m.evidence);
          if (!m.isActual || !games.size) { common = null; break; }
          common = common ? new Set([...common].filter(game => games.has(game))) : games;
          played.add(m.date);
        }
        if (!common?.size || ((replaceAuto || !sameType || previous.canReclassify) && played.size < 2)) continue;
        if (sameType && !replaceAuto && !previous.canReclassify) {
          const priorGames = new Set();
          for (const m of memberships) {
            if (m.activity_id !== id) continue;
            const b = recordByKey.get(m.broadcast_key);
            if (b) for (const game of campaignGames(b, sharedKeys.has(m.broadcast_key), previous.title)) priorGames.add(game);
          }
          if (priorGames.size && ![...common].some(game => priorGames.has(game))) continue;
        }
      }
      if (!replaceAuto && previous) {
        const { results } = await store.DB.prepare(
          'SELECT broadcast_key, local_date FROM dayline_activity_memberships WHERE activity_id = ?'
        ).bind(id).all();
        const existingKeys = results.map((m) => `${m.broadcast_key}|${m.local_date}`);
        // Promote an automatic guess only after every original episode has a decision.
        if (previous.canReclassify) {
          const excluded = new Set(sameType && Array.isArray(item.excludedBroadcastKeys) ? item.excludedBroadcastKeys : []);
          // Exactly one decision per existing member. Reject both omission and contradiction.
          if (results.some(m => resolvedMembers.has(`${m.broadcast_key}|${m.local_date}`) === excluded.has(m.broadcast_key))) continue;
        } else {
          for (const key of existingKeys) resolvedMembers.delete(key);
          if (!resolvedMembers.size) continue;
        }
      }

      const dates = [...new Set([...resolvedMembers.values()].map((m) => m.date))].sort();
      // Participation dates are not evidence of official opening or closing dates.
      const officialRanges = item.officialRanges ?? [];
      if (!Array.isArray(officialRanges) || officialRanges.some((r) =>
        !validDay(r?.startDate) || !validDay(r?.endDate) || r.startDate > r.endDate
        || (r.stage != null && typeof r.stage !== 'string'))) {
        throw new Error(`INVALID_OFFICIAL_RANGES:${id}`);
      }
      const aliases = [...new Set([title, ...(Array.isArray(item.aliases) ? item.aliases.map((a) => String(a || '').trim()).filter(Boolean) : [])])];

      if (sharedTypes.has(rawType)) {
        for (const m of resolvedMembers.values()) sharedKeys.add(m.broadcastKey);
      }
      const semanticType = rawType;
      normalized.push({
        id,
        title,
        semanticType,
        dbType: semanticType === 'watchparty' ? 'event' : semanticType,
        aliases,
        officialRanges,
        summary: String(item.summary || `${dates[0]} ~ ${dates.at(-1)} (${dates.length}회)`),
        members: [...resolvedMembers.values()].map((m) => (
          semanticType === 'watchparty'
            ? { ...m, role: 'spectating', isActual: 0 }
            : m
        )),
      });
    }

    const appliedIds = new Set(normalized.map((a) => a.id));
    const deletedAutoIds = [];
    if (normalized.length) {
      // A reviewer may split one false automatic campaign into a shared world
      // and a different campaign. Retire only the fully superseded guess.
      const reviewed = new Set();
      for (const act of normalized) {
        if (act.semanticType !== 'story' && act.semanticType !== 'server') continue;
        for (const m of act.members) {
          if (!m.isActual) continue;
          const b = recordByKey.get(m.broadcastKey);
          if (act.semanticType === 'server' && b.changes.some(part => allowsCampaignPart(b, part, true))) continue;
          reviewed.add(m.broadcastKey);
        }
      }
      for (const autoId of existingAutoIds) {
        if (appliedIds.has(autoId) || withdrawnExisting.has(autoId)) continue;
        if (!replaceAuto) {
          if (!reviewed.size || existingActById.get(autoId)?.type !== 'story') continue;
          const { results } = await store.DB.prepare(
            'SELECT broadcast_key FROM dayline_activity_memberships WHERE activity_id = ?'
          ).bind(autoId).all();
          if (!results.length || !results.every(m => reviewed.has(m.broadcast_key))) continue;
        }
        statements.push(store.DB.prepare('DELETE FROM dayline_activity_memberships WHERE activity_id = ?').bind(autoId));
        statements.push(store.DB.prepare('DELETE FROM dayline_activities WHERE activity_id = ?').bind(autoId));
        deletedAutoIds.push(autoId);
      }
    }

    for (const act of normalized) {
      const previous = existingActById.get(act.id);
      const existingAct = !replaceAuto && previous?.type === act.semanticType ? previous : null;
      let mergedRanges = act.officialRanges;
      let mergedAliases = act.aliases;
      let mergedTitle = act.title;
      let mergedSummary = act.summary;
      let mergedSources = act.semanticType === 'watchparty'
        ? ['agent_curated', 'watchparty']
        : (act.semanticType === 'story' ? ['agent_curated', 'story'] : ['agent_curated']);
      let mergedDbType = act.dbType;
      if (existingAct && existingAct.withdrawn !== 1) {
        let prevRanges = [];
        let prevAliases = [];
        let prevSources = [];
        try { prevRanges = JSON.parse(existingAct.official_ranges_json || '[]'); } catch { prevRanges = []; }
        try { prevAliases = JSON.parse(existingAct.aliases_json || '[]'); } catch { prevAliases = []; }
        try { prevSources = JSON.parse(existingAct.source_ids_json || '[]'); } catch { prevSources = []; }
        const seenR = new Set();
        mergedRanges = [...(Array.isArray(prevRanges) ? prevRanges : []), ...(Array.isArray(act.officialRanges) ? act.officialRanges : [])]
          .filter((r) => r?.startDate && r?.endDate)
          .filter((r) => {
            const k = `${r.startDate}:${r.endDate}`;
            if (seenR.has(k)) return false;
            seenR.add(k);
            return true;
          })
          .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
        mergedAliases = [...new Set([...(Array.isArray(prevAliases) ? prevAliases : []),
          ...(existingAct.canReclassify ? act.aliases : [])])];
        if (!existingAct.canReclassify && String(existingAct.title || '').trim()) mergedTitle = existingAct.title;
        if (!existingAct.canReclassify && String(existingAct.summary || '').trim()) mergedSummary = existingAct.summary;
        mergedSources = [...new Set([...(Array.isArray(prevSources) ? prevSources : []), ...mergedSources])];
        if (existingAct.activity_type) mergedDbType = existingAct.activity_type;
      }

      statements.push(store.DB.prepare(`
        INSERT INTO dayline_activities
          (activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(activity_id) DO UPDATE SET
          title = excluded.title,
          activity_type = excluded.activity_type,
          official_ranges_json = excluded.official_ranges_json,
          aliases_json = excluded.aliases_json,
          summary = excluded.summary,
          source_ids_json = excluded.source_ids_json,
          withdrawn = 0,
          updated_at = excluded.updated_at
      `).bind(
        act.id,
        channelId,
        mergedTitle,
        mergedDbType,
        JSON.stringify(mergedRanges),
        JSON.stringify(mergedAliases),
        mergedSummary,
        JSON.stringify(mergedSources),
        nowIso,
      ));

      if (replaceAuto || !existingAct || previous.canReclassify) {
        statements.push(store.DB.prepare(
          `DELETE FROM dayline_activity_memberships WHERE activity_id = ? AND COALESCE(evidence, '') NOT LIKE '%manager_locked%'`,
        ).bind(act.id));
      }
      for (const m of act.members) {
        statements.push(store.DB.prepare(`
          INSERT INTO dayline_activity_memberships
            (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO UPDATE SET
            is_actual_participation = excluded.is_actual_participation,
            evidence = excluded.evidence,
            updated_at = excluded.updated_at
        `).bind(
          act.id,
          m.broadcastKey,
          m.date,
          m.role,
          m.isActual,
          m.evidence || act.title,
          JSON.stringify(['agent_curated']),
          nowIso,
        ));
      }
    }

    let gameEvidenceApplied = 0;
    let broadcastCurationsApplied = 0;
    const gameSources = broadcastCurations.some(bc => Array.isArray(bc?.games) || bc?.contentType)
      ? await gameEvidence(store, paths, wsCfg.streamer, [...recordByKey.values()]) : null;
    const broadcastDisplayOverrides = {};
    for (const bc of broadcastCurations) {
      const bKey = String(bc?.broadcastKey || '').trim();
      if (!bKey || !recordByKey.has(bKey) || lockedOrWithdrawnBroadcasts.has(bKey)) continue;
      if ((Array.isArray(bc.games) || bc.clearGames === true || bc.contentType || bc.coverCategory) && isReviewableKey(bKey)) {
        const games = bc.clearGames === true ? []
          : reviewedGames(bc.games, gameSources?.byKey.get(bKey), wsCfg.streamer?.name);
        const patch = {};
        const cover = reviewedCover(bc.coverCategory, recordByKey.get(bKey).titleChanges);
        if (cover) patch.coverCategory = cover;
        const verified = games.filter(isVerifiedGame);
        if (verified.length || bc.clearGames === true) patch.reviewedGames = verified;
        if (games.length || bc.clearGames === true) patch.gameHints = games.filter(g => !isVerifiedGame(g));
        if (bc.contentType && !games.length && supportedType(bc.contentType, recordByKey.get(bKey).title, gameSources.byKey.get(bKey))) {
          patch.contentType = bc.contentType;
        }
        if (Object.keys(patch).length) {
          statements.push(store.DB.prepare(`
            INSERT INTO dayline_curations (broadcast_key, channel_id, llm_proposal_json, updated_at)
            VALUES (?, ?, json(?), ?)
            ON CONFLICT(broadcast_key) DO UPDATE SET
              llm_proposal_json = json_patch(dayline_curations.llm_proposal_json, excluded.llm_proposal_json),
              updated_at = excluded.updated_at
            WHERE dayline_curations.manager_locked = 0 AND dayline_curations.withdrawn = 0
          `).bind(bKey, channelId, JSON.stringify(patch), nowIso));
          gameEvidenceApplied++;
        }
        if (Object.keys(bc).every(k => ['broadcastKey', 'games', 'clearGames', 'contentType', 'coverCategory'].includes(k))) continue;
      }
      const isKeyFlag = bc?.isKey === true ? 1 : (bc?.isKey === false ? 0 : null);
      const roleLabel = bc?.roleLabel != null ? String(bc.roleLabel).trim() : '';
      const displayTitle = bc?.displayTitle != null ? String(bc.displayTitle).trim() : '';
      let whatHappened = bc?.whatHappened != null ? String(bc.whatHappened).trim() : '';
      const whyWatch = bc?.whyWatch != null ? String(bc.whyWatch).trim() : '';
      if (displayTitle && !whatHappened && !whyWatch) {
        whatHappened = displayTitle;
      }
      const gameChaptersJson = Array.isArray(bc?.gameChapters) ? JSON.stringify(bc.gameChapters) : null;
      const scenesJson = Array.isArray(bc?.scenes) ? JSON.stringify(bc.scenes) : null;
      statements.push(store.DB.prepare(`
        INSERT INTO dayline_curations
          (broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch, scenes_json, game_chapters_json, manager_locked, withdrawn, updated_at)
        VALUES (?, ?, COALESCE(?, 0), 'llm_blind', ?, ?, ?, ?, COALESCE(?, '[]'), COALESCE(?, '[]'), 0, 0, ?)
        ON CONFLICT(broadcast_key) DO UPDATE SET
          is_key = COALESCE(?, dayline_curations.is_key),
          curation_source = CASE WHEN dayline_curations.curation_source IN ('auto', 'quantitative', '') THEN 'llm_blind' ELSE dayline_curations.curation_source END,
          role_label = CASE WHEN ? <> '' THEN ? ELSE dayline_curations.role_label END,
          display_title = CASE WHEN ? <> '' THEN ? ELSE dayline_curations.display_title END,
          what_happened = CASE WHEN ? <> '' THEN ? ELSE dayline_curations.what_happened END,
          why_watch = CASE WHEN ? <> '' THEN ? ELSE dayline_curations.why_watch END,
          scenes_json = COALESCE(?, dayline_curations.scenes_json),
          game_chapters_json = COALESCE(?, dayline_curations.game_chapters_json),
          withdrawn = 0,
          updated_at = excluded.updated_at
        WHERE COALESCE(dayline_curations.manager_locked, 0) = 0
      `).bind(
        bKey, channelId, isKeyFlag, roleLabel, displayTitle, whatHappened, whyWatch, scenesJson, gameChaptersJson, nowIso,
        isKeyFlag, roleLabel, roleLabel, displayTitle, displayTitle, whatHappened, whatHappened, whyWatch, whyWatch, scenesJson, gameChaptersJson,
      ));
      if (displayTitle) {
        broadcastDisplayOverrides[bKey] = {
          title: displayTitle,
          ...(whyWatch ? { watchLead: whyWatch } : (whatHappened ? { watchLead: whatHappened } : {})),
          ...(roleLabel ? { tag: roleLabel } : {}),
        };
      }
      broadcastCurationsApplied += 1;
    }

    let editCurationsApplied = 0;
    const editDisplayOverrides = {};
    const explicitEditCategoriesPatch = {};
    const excludedEditCategoriesPatch = {};
    const explicitEditCollabPatch = {};
    const excludedEditCollabPatch = {};
    if (editCurations.length) {
      const [{ results: videoMetaRows }, { results: verifiedIntervalRows }] = await Promise.all([
        store.DB.prepare(
          `SELECT video_id, title, published_on, match_status, metadata_json, playback_status FROM dayline_archive_videos WHERE platform = 'youtube'`
        ).all(),
        store.DB.prepare(
          `SELECT DISTINCT edit_video_id FROM dayline_vodmatch_intervals WHERE edit_platform = 'youtube' AND status = 'verified'`
        ).all().catch(() => ({ results: [] })),
      ]);
      const verifiedIntervalSet = new Set((verifiedIntervalRows || []).map((r) => String(r?.edit_video_id || '').trim()).filter(Boolean));
      const metaByVideoId = new Map();
      for (const vr of videoMetaRows || []) {
        let meta = {};
        try { meta = JSON.parse(vr.metadata_json || '{}'); } catch { meta = {}; }
        metaByVideoId.set(vr.video_id, {
          meta,
          title: vr.title || '',
          publishedOn: vr.published_on || meta.publishedOn || '',
          matchStatus: vr.match_status || meta.matchStatus || 'unmatched',
          playbackStatus: vr.playback_status,
        });
      }
      const cleanStrList = (arr, limit = 8) => (
        Array.isArray(arr)
          ? [...new Set(arr.map((x) => String(x || '').trim().slice(0, 80)).filter(Boolean))].slice(0, limit)
          : null
      );
      const activeActNamesForGuard = [...new Set([
        ...[...existingActById.values()].map((a) => String(a?.title || '').trim()),
        ...normalized.map((a) => String(a?.title || '').trim()),
      ].filter(Boolean))];
      const runPinpoint = typeof verifyPinpointFn === 'function'
        ? verifyPinpointFn
        : (pinpointVerify ? verifyPinpointEditCandidates : null);
      for (const ec of editCurations) {
        const videoId = String(ec?.videoId || '').trim();
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
        const found = metaByVideoId.get(videoId);
        if (!found || found.playbackStatus === 'withdrawn' || found.meta?.managerLocked === true || found.meta?.withdrawn === true) {
          continue;
        }
        const topicHint = typeof ec?.topicHint === 'string' ? ec.topicHint.trim().replace(/\s+/g, ' ').slice(0, 220) : '';
        const roleLabel = typeof ec?.roleLabel === 'string' ? ec.roleLabel.trim().slice(0, 60) : '';
        const whyWatch = typeof ec?.whyWatch === 'string' ? ec.whyWatch.trim().slice(0, 240) : '';
        const hasIsKeyFlag = typeof ec?.isKey === 'boolean';
        const explicitCats = cleanStrList(ec?.explicitCategories, 6);
        const excludedCats = cleanStrList(ec?.excludedCategories, 6);
        const explicitActs = cleanStrList(ec?.explicitActivityIds, 8)?.filter(id =>
          !withdrawnExisting.has(id) && (appliedIds.has(id) || existingActById.has(id)));
        const excludedActs = cleanStrList(ec?.excludedActivityIds, 8);
        const matchConfidence = String(ec?.matchConfidence || '').trim().toLowerCase();
        const matchReason = typeof ec?.matchReason === 'string' ? ec.matchReason.trim().slice(0, 120) : '';
        const rawMatchedKeys = Array.isArray(ec?.matchedBroadcastKeys)
          ? ec.matchedBroadcastKeys
          : (ec?.matchedBroadcastKey ? [ec.matchedBroadcastKey] : []);
        const compWin = parseCompilationCalendarWindow(found.title || '', found.publishedOn || '');
        const isCalendarWindowCompilation = Boolean(compWin.isCompilation && compWin.startDate && compWin.endDate);
        const isImmutableVerifiedOrHeld = Boolean(
          verifiedIntervalSet.has(videoId)
          || found.meta?.intervalVerified === true
          || ['verified', 'verified_broadcast', 'multi_broadcast', 'held'].includes(found.matchStatus)
        );
        const isExistingInferred = found.matchStatus === 'inferred';
        const isImmutableMatch = isImmutableVerifiedOrHeld || isExistingInferred;
        const validMatched = [];
        const confidenceAccepted = matchConfidence === 'high' || matchConfidence === 'medium' && isCalendarWindowCompilation;
        if (confidenceAccepted && !isImmutableMatch) {
          const seenKeys = new Set();
          for (const rawKey of rawMatchedKeys) {
            const bKey = String(rawKey || '').trim();
            if (!bKey || seenKeys.has(bKey)) continue;
            const rec = recordByKey.get(bKey);
            if (!rec?.date) continue;
            if (found.publishedOn && rec.date > found.publishedOn) continue;
            if (isCalendarWindowCompilation && (rec.date < compWin.startDate || rec.date > compWin.endDate)) continue;
            seenKeys.add(bKey);
            validMatched.push(rec);
          }
        }
        const canUpgradeInferredPinpoint = isExistingInferred
          && !isImmutableVerifiedOrHeld
          && found.meta?.managerLocked !== true
          && found.meta?.pinpointAttempted !== true;
        const inferredUpgradeKeys = canUpgradeInferredPinpoint
          ? [...new Set((Array.isArray(found.meta?.broadcastKeys) && found.meta.broadcastKeys.length ? found.meta.broadcastKeys : rawMatchedKeys)
              .map((k) => String(k || '').trim())
              .filter((k) => recordByKey.has(k)))].slice(0, 3)
          : [];
        const hasCompCandidatesInWindow = isCalendarWindowCompilation && [...recordByKey.values()].some((r) => (
          r.date >= compWin.startDate
          && r.date <= compWin.endDate
          && (!found.publishedOn || r.date <= found.publishedOn)
        ));
        const clearStaleCompilationLock = isCalendarWindowCompilation && found.meta?.agentStandaloneLocked === true;
        const isStandaloneMusic = isExplicitStandaloneEdit(found.title || '', matchReason, { activityNames: activeActNamesForGuard });
        const setStandaloneLock = matchConfidence === 'none'
          && !isCalendarWindowCompilation
          && !hasCompCandidatesInWindow
          && !isImmutableMatch
          && ec?.shortlistTruncated !== true
          && isStandaloneMusic;
        const seriesAttributedOnly = validMatched.length === 0
          && !isExistingInferred
          && !setStandaloneLock
          && Boolean(explicitActs?.length)
          && (matchConfidence === 'none' || ec?.seriesOnly === true || Boolean(ec?.explicitActivityIds?.length));
        if (!topicHint && !hasIsKeyFlag && !roleLabel && !whyWatch && !explicitCats?.length && !excludedCats?.length && !explicitActs?.length && !excludedActs?.length && !validMatched.length && !inferredUpgradeKeys.length && !setStandaloneLock && !clearStaleCompilationLock) {
          continue;
        }
        let nextMatchStatus = found.matchStatus;
        let nextMatchProof = found.meta?.matchProof || '';
        let nextBroadcastDates = Array.isArray(found.meta?.broadcastDates) ? found.meta.broadcastDates : [];
        let nextBroadcastKeys = Array.isArray(found.meta?.broadcastKeys) ? found.meta.broadcastKeys : [];
        let pinpointAttemptedFlag = found.meta?.pinpointAttempted === true;
        let upgradedFromInferred = false;
        const compilationEdit = isCompilationEditTitle(found.title);
        if (validMatched.length > 0 || (canUpgradeInferredPinpoint && inferredUpgradeKeys.length > 0)) {
          // Layer 2 Pinpoint Verification: NEVER promote unverified LLM guesses to verified_broadcast!
          const pinpointKeys = validMatched.length > 0
            ? validMatched.slice(0, 3).map((m) => m.broadcastKey)
            : inferredUpgradeKeys;
          let pinpointRes = null;
          if (runPinpoint && !isStandaloneMusic) {
            try {
              pinpointRes = await runPinpoint(workspaceDir, {
                editVideoId: videoId,
                candidateBroadcastKeys: pinpointKeys,
                rootDir,
                ytDlpBin,
                allowDownload: allowPinpointDownload,
                isShort: Boolean(found.meta?.isShort),
                maxCandidates: 3,
              });
            } catch {
              pinpointRes = null;
            }
          }
          if (pinpointRes && !['ffmpeg_unavailable', 'query_audio_unavailable'].includes(pinpointRes.reason)) {
            pinpointAttemptedFlag = true;
          }
          const verifiedMatches = (pinpointRes?.verified && Array.isArray(pinpointRes.matches) && pinpointRes.matches.length > 0)
            ? pinpointRes.matches.filter((m) => m?.broadcastKey && m?.broadcastDate)
            : [];
          if (verifiedMatches.length > 0) {
            upgradedFromInferred = isExistingInferred;
            nextBroadcastDates = [...new Set(verifiedMatches.map((m) => m.broadcastDate))].sort();
            nextBroadcastKeys = [...new Set(verifiedMatches.map((m) => m.broadcastKey))];
            nextMatchStatus = (verifiedMatches.length > 1 || nextBroadcastDates.length > 1) ? 'multi_broadcast' : 'verified_broadcast';
            nextMatchProof = `pinpoint_${pinpointRes.method || 'audio'}`;
            statements.push(store.DB.prepare(
              `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_edit'`,
            ).bind(videoId));
            for (const vm of verifiedMatches) {
              statements.push(store.DB.prepare(
                `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
                 VALUES ('youtube', ?, ?, 'broadcast_edit', ?, ?)
                 ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence`,
              ).bind(videoId, vm.broadcastDate, `https://www.youtube.com/watch?v=${videoId}`, `target:${vm.broadcastKey} pinpoint_${pinpointRes.method || 'audio'}:score:${vm.meanScore ?? 0}`));
              for (const iv of (Array.isArray(vm.intervals) ? vm.intervals : [])) {
                const ivId = `pp_${createHash('sha1').update(`${videoId}:${vm.sourceVideoId}:${iv.editStartSec}:${iv.sourceStartSec}`).digest('hex').slice(0, 16)}`;
                statements.push(store.DB.prepare(`
                  INSERT INTO dayline_vodmatch_intervals
                    (interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id,
                     source_id, reference_asset_id, edit_start_sec, edit_end_sec, source_start_sec, source_end_sec,
                     attribution_tier, assembly_job_id, assembly_revision, media_signature, status, updated_at)
                  VALUES (?, 'youtube', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'cva-dayline-pinpoint', 'v3.0', ?, 'verified', ?)
                  ON CONFLICT(interval_id) DO NOTHING
                `).bind(
                  ivId,
                  videoId,
                  vm.sourcePlatform || 'youtube',
                  vm.sourceVideoId || '',
                  vm.broadcastKey,
                  `pinpoint-${pinpointRes.method || 'audio'}`,
                  `${vm.sourcePlatform || 'youtube'}:${vm.sourceVideoId || ''}`,
                  Number(iv.editStartSec || 0),
                  Number(iv.editEndSec || 0),
                  Number(iv.sourceStartSec || 0),
                  Number(iv.sourceEndSec || 0),
                  verifiedMatches.length > 1 ? 'multi_broadcast_segments' : 'single_broadcast_primary',
                  `${pinpointRes.method || 'audio'}:score:${vm.meanScore ?? 0}`,
                  nowIso,
                ));
              }
            }
          } else if (validMatched.length > 0) {
            // Strictly save unverified LLM-only match as `inferred` with NO fabricated intervals.
            nextBroadcastDates = [...new Set(validMatched.map((m) => m.date))].sort();
            nextBroadcastKeys = [...new Set(validMatched.map((m) => m.broadcastKey))];
            nextMatchStatus = 'inferred';
            nextMatchProof = 'llm_curation_inferred';
            statements.push(store.DB.prepare(
              `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_edit'`,
            ).bind(videoId));
            const cleanReason = (matchReason || 'llm').replace(/[^\w\uAC00-\uD7A3:_-]+/g, '_');
            const keysByDate = new Map();
            for (const m of validMatched) {
              if (!keysByDate.has(m.date)) keysByDate.set(m.date, []);
              keysByDate.get(m.date).push(m.broadcastKey);
            }
            for (const [dt, bKeys] of keysByDate.entries()) {
              const targetTags = bKeys.map((k) => `target:${k}`).join(' ');
              statements.push(store.DB.prepare(
                `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
                 VALUES ('youtube', ?, ?, 'broadcast_edit', ?, ?)
                 ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence`,
              ).bind(videoId, dt, `https://www.youtube.com/watch?v=${videoId}`, `${targetTags} llm_curation_inferred:${cleanReason}`));
            }
          }
        } else if (setStandaloneLock) {
          nextBroadcastDates = [];
          nextBroadcastKeys = [];
          nextMatchStatus = 'unmatched';
          nextMatchProof = 'standalone_music_or_offstream';
          statements.push(store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_edit'`,
          ).bind(videoId));
        }
        const nextCuration = (hasIsKeyFlag || roleLabel || whyWatch)
          ? {
              ...(found.meta?.curation && typeof found.meta.curation === 'object' ? found.meta.curation : {}),
              ...(hasIsKeyFlag ? { isKey: ec.isKey } : {}),
              ...(roleLabel ? { roleLabel } : {}),
              ...(whyWatch ? { whyWatch } : {}),
              curationSource: 'llm_blind',
            }
          : found.meta?.curation;
        const nextMeta = {
          ...found.meta,
          ...(topicHint ? { topicHint } : {}),
          ...(nextCuration ? { curation: nextCuration } : {}),
          ...(explicitCats?.length ? { explicitCategories: explicitCats } : {}),
          ...(excludedCats?.length ? { excludedCategories: excludedCats } : {}),
          ...(explicitActs?.length ? { explicitActivityIds: explicitActs } : {}),
          ...(excludedActs?.length ? { excludedActivityIds: excludedActs } : {}),
          ...((validMatched.length > 0 || upgradedFromInferred)
            ? {
                broadcastDates: nextBroadcastDates,
                broadcastKeys: nextBroadcastKeys,
                matchStatus: nextMatchStatus,
                matchProof: nextMatchProof,
                agentStandaloneLocked: false,
                ...(nextMatchProof.startsWith('pinpoint_') ? { intervalVerified: true } : {}),
              }
            : (clearStaleCompilationLock ? { agentStandaloneLocked: false } : {})),
          ...(pinpointAttemptedFlag ? { pinpointAttempted: true } : {}),
          ...(seriesAttributedOnly ? { seriesAttributed: true } : {}),
          ...(setStandaloneLock ? { broadcastDates: [], broadcastKeys: [], matchStatus: 'unmatched', matchProof: nextMatchProof, agentStandaloneLocked: true, standaloneKind: 'music_or_offstream' } : {}),
          curationSource: nextCuration?.curationSource || 'llm',
        };
        statements.push(store.DB.prepare(
          `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
        ).bind(nextMatchStatus, JSON.stringify(nextMeta), videoId));
        if (topicHint) editDisplayOverrides[videoId] = topicHint;
        if (explicitCats?.length) explicitEditCategoriesPatch[videoId] = explicitCats;
        if (excludedCats?.length) excludedEditCategoriesPatch[videoId] = excludedCats;
        if (explicitActs?.length) explicitEditCollabPatch[videoId] = explicitActs;
        if (excludedActs?.length) excludedEditCollabPatch[videoId] = excludedActs;
        editCurationsApplied += 1;
      }
    }

    if (gameEvidenceApplied) {
      statements.push(store.DB.prepare('UPDATE dayline_archive_state SET version = version + 1 WHERE id = 1'));
    }
    if (statements.length) {
      await store.DB.batch(statements);
    }

    const maxBroadcastDate = (recordRows || [])
      .map((r) => String(r.local_date || ''))
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .at(-1) || '';
    if (maxBroadcastDate && (normalized.length > 0 || withdrawnCount > 0)) {
      await store.saveDaemonState({ activities_curated_through_date: maxBroadcastDate, updated_at: nowIso });
    }

    const buckets = await readActivityBuckets(store.DB);

    const mergedCurationPatch = {
      ...(channelPackPatch?.curation || {}),
      ...(Object.keys(explicitEditCategoriesPatch).length ? {
        explicitEditCategories: { ...(channelPackPatch?.curation?.explicitEditCategories || {}), ...explicitEditCategoriesPatch },
      } : {}),
      ...(Object.keys(excludedEditCategoriesPatch).length ? {
        excludedEditCategories: { ...(channelPackPatch?.curation?.excludedEditCategories || {}), ...excludedEditCategoriesPatch },
      } : {}),
      ...(Object.keys(explicitEditCollabPatch).length ? {
        explicitEditCollabTopics: { ...(channelPackPatch?.curation?.explicitEditCollabTopics || {}), ...explicitEditCollabPatch },
      } : {}),
      ...(Object.keys(excludedEditCollabPatch).length ? {
        excludedEditCollabTopics: { ...(channelPackPatch?.curation?.excludedEditCollabTopics || {}), ...excludedEditCollabPatch },
      } : {}),
      ...((Object.keys(broadcastDisplayOverrides).length || Object.keys(editDisplayOverrides).length || channelPackPatch?.curation?.displayCopy) ? {
        displayCopy: {
          ...(channelPackPatch?.curation?.displayCopy || {}),
          ...(Object.keys(broadcastDisplayOverrides).length ? {
            broadcasts: { ...(channelPackPatch?.curation?.displayCopy?.broadcasts || {}), ...broadcastDisplayOverrides },
          } : {}),
          ...(Object.keys(editDisplayOverrides).length ? {
            edits: { ...(channelPackPatch?.curation?.displayCopy?.edits || {}), ...editDisplayOverrides },
          } : {}),
        },
      } : {}),
    };

    const taxSync = await syncTaxonomyAndPackFiles(workspaceDir, {
      ...buckets,
      removeIds: [...withdrawnExisting, ...deletedAutoIds, ...buckets.removeIds],
      exclusiveBuckets: hasActivitiesArray,
      streamerPatch: channelPackPatch?.streamer || null,
      taxonomyPatch: channelPackPatch?.taxonomy || null,
      curationPatch: mergedCurationPatch,
      rootDir,
    });

    let skinUpdated = false;
    if (channelPackPatch?.skin && typeof channelPackPatch.skin === 'object' && !Array.isArray(channelPackPatch.skin)) {
      let skinLocked = false;
      const skinFile = join(paths.channelPackDir, 'skin.json');
      if (existsSync(skinFile)) {
        try { skinLocked = JSON.parse(await readFile(skinFile, 'utf8'))?.managerLocked === true; } catch { skinLocked = false; }
      }
      if (!skinLocked) {
        await applyWorkspaceSkin(workspaceDir, channelPackPatch.skin, { rootDir });
        skinUpdated = true;
      }
    }

    const cardsExport = await exportDaylineContentCards(store, workspaceDir, { nowMs });

    return {
      ok: true,
      appliedCount: normalized.length,
      deletedAutoCount: deletedAutoIds.length,
      withdrawnCount,
      broadcastCurationsApplied,
      gameEvidenceApplied,
      editCurationsApplied,
      taxonomyUpdated: Boolean(taxSync.updated),
      packUpdated: Boolean(taxSync.updated || skinUpdated),
      skinUpdated,
      exportedContentCards: cardsExport.count,
      byType: {
        tournament: normalized.filter((a) => a.semanticType === 'tournament').length,
        server: normalized.filter((a) => a.semanticType === 'server').length,
        collab: normalized.filter((a) => a.semanticType === 'collab').length,
        story: normalized.filter((a) => a.semanticType === 'story').length,
        event: normalized.filter((a) => a.semanticType === 'event').length,
        watchparty: normalized.filter((a) => a.semanticType === 'watchparty').length,
      },
    };
  } finally {
    store.close();
  }
  });
}
