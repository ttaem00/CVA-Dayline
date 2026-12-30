import { setTimeout as pause } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { installedYtDlp } from './youtube-archive.mjs';
import { launchRecapBrowser } from './recap-tools.mjs';
import { acquireKoreanCaption, readBrowserTranscript, readPublicCaption } from './recap-captions.mjs';
import {
  VALID_YT_ID_RE,
  buildHostHintFromAudit,
  hasIncrementalVttDelta,
  normalizeHoldCandidateRoles,
} from './vodmatch-candidates.mjs';
import { ensureYtDlpBinary, workspaceYtDlp } from './ytdlp-bootstrap.mjs';
import {
  audioCachePathFor,
  buildAudioShingleIndex,
  ensureAudioDescriptors,
  probeFfmpegAvailable,
  readCachedAudioDescriptors,
  searchAudioSources,
} from './vodmatch-audio.mjs';

const defaultExecFile = promisify(nodeExecFile);
const DAY_MS = 86_400_000;
const PRIMARY_STAGE_LOOKBACK_DAYS = 120;
const EXTENDED_STAGE_LOOKBACK_DAYS = 366;
const REPLAY_PAIR_EXPLICIT_LOOKBACK_DAYS = 730;
const REPLAY_PAIR_WINDOW_LOOKBACK_DAYS = 90;

export const DEFAULT_GRAM_SIZE = 8;
export const DEFAULT_PHONETIC_GRAM_SIZE = 14;

/**
 * Compute jittered pacing delay (1,200~1,800ms base) with progressive backoff
 * so yt-dlp caption sweeps avoid self-inflicted YouTube HTTP 429 bans.
 */
export function computeYtDlpCaptionDelayMs(attemptIndex = 1, consecutiveFailures = 0, rand = Math.random) {
  const raw = rand();
  const r = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999, raw)) : 0.5;
  const baseMs = 1200 + Math.floor(r * 601);
  const failBackoff = Math.max(0, Number(consecutiveFailures) || 0) * 600;
  const sweepBackoff = Math.floor(Math.max(0, (Number(attemptIndex) || 1) - 1) / 40) * 250;
  return baseMs + Math.min(1800, failBackoff + sweepBackoff);
}
const MIN_SEEK_DISTINCT_GRAMS = 8;
const BRIDGE_MAX_GAP_SEC = 2.0;

const CHOSEONG_MAP = ['g', 'K', 'n', 'd', 'T', 'r', 'm', 'b', 'P', 's', 'S', '', 'j', 'C', 'c', 'k', 't', 'p', 'h'];
const JUNGSEONG_MAP = ['a', 'e', 'A', 'E', 'o', 'e', 'O', 'E', 'o', 'a', 'W', 'W', 'y', 'u', 'e', 'W', 'i', 'u', 'U', 'i', 'i'];
const JONGSEONG_MAP = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'G', 't', 't', 'k', 't', 'p', 't'];

/** Decompose Hangul syllables into ASR-tolerant phonetic Jamo tokens. */
export function foldKoreanPhonetic(norm) {
  const s = String(norm || '');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const idx = code - 0xac00;
      const cho = Math.floor(idx / 588);
      const jung = Math.floor((idx % 588) / 28);
      const jong = idx % 28;
      out += CHOSEONG_MAP[cho] + JUNGSEONG_MAP[jung] + JONGSEONG_MAP[jong];
    } else if ((code >= 48 && code <= 57) || (code >= 97 && code <= 122)) {
      out += s[i];
    }
  }
  return out;
}
export const DEFAULT_STEP = 1;
export const DEFAULT_MAX_POSTINGS = 15;
export const DEFAULT_BUCKET_SECONDS = 6;
export const DEFAULT_MIN_CUE_GAP_SECONDS = 4;
export const MIN_VERIFIED_DISTINCT_GRAMS = 80;
export const MIN_VERIFIED_ALIGNED_CUES = 10;
export const MIN_VERIFIED_ALIGNED_SPAN_SEC = 35;
export const MIN_COMPILATION_DISTINCT_GRAMS = 40;
export const MIN_COMPILATION_ALIGNED_CUES = 4;
export const MIN_COMPILATION_ALIGNED_SPAN_SEC = 12;
export const MIN_TARGETED_LOCAL_DISTINCT_GRAMS = 32;
export const MIN_TARGETED_LOCAL_ALIGNED_CUES = 4;
export const MIN_TARGETED_LOCAL_ALIGNED_SPAN_SEC = 12;
export const MIN_SHORT_DISTINCT_GRAMS = 24;
export const MIN_SHORT_ALIGNED_CUES = 3;
export const MIN_SHORT_ALIGNED_SPAN_SEC = 7;
const SHORT_STAGE_LOOKBACK_DAYS = 45;

const SAFE_YTDLP_SUB_ARGS = [
  '--ignore-config',
  '--no-cookies',
  '--no-cookies-from-browser',
  '--no-warnings',
  '--extractor-args',
  'youtube:lang=ko',
  '--add-header',
  'Accept-Language:ko-KR,ko;q=0.9',
  '--write-auto-sub',
  '--write-sub',
  '--sub-langs',
  'ko,ko-orig,ko-KR',
  '--sub-format',
  'vtt',
  '--skip-download',
];

function parseVttTimestamp(raw) {
  const parts = String(raw || '').trim().replace(',', '.').split(':');
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    return m < 60 && s < 60 ? m * 60 + s : null;
  }
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    return Number.isFinite(h) && m < 60 && s < 60 ? h * 3600 + m * 60 + s : null;
  }
  return null;
}

/** Normalize subtitle cue text into lowercase alphanumeric+Hangul characters (matching caption_offset_shortlist.py). */
export function normalizeCaptionText(text) {
  return String(text || '')
    .replace(/<\d{2}:\d{2}:\d{2}\.\d{3}>/g, '')
    .replace(/<\/?[^>]+>/g, ' ')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\[[^\]]{1,24}\]/g, ' ')
    .toLowerCase()
    .replace(/[^0-9a-z\uac00-\ud7a3]+/g, '');
}

export const EXPLICIT_STANDALONE_TITLE_RE = /비방(?:송|용)?|브이로그|\bvlog\b|숙제\s*영상|단독\s*(?:촬영|녹화|제작|광고)|별도\s*(?:촬영|녹화)|티저|\bteaser\b|예고편|뮤직비디오|\b(?:m\/v|mv|official\s*mv)\b|\boriginal\s*song\b|오리지널\s*(?:곡|송)|커버\s*곡|노래\s*커버|\[\s*cover\s*\]|【\s*cover\s*】|\b(?:cover|covered\s+by)\b|\bband\s*ver\.?\b|\bacoustic\s*ver\.?\b|\bpiano\s*ver\.?\b|\bremix\b|\bbgm\b|歌ってみた|공지\s*영상|\bQ\s*&\s*A\b/i;
const BROADCAST_LIVE_CLIP_GUARD_RE = /\blive\s*clip\b|라이브\s*클립|방송\s*클립|무대\s*클립|콘서트\s*클립|페스티벌\s*클립|합방|다시\s*보기|하이라이트|풀\s*버전|\bhighlight\b|\breplay\b|이상형\s*월드컵|월드컵|토너먼트/i;
const ACTIVITY_LIVE_COEXIST_RE = /\blive\b|라이브|클립|\bclip\b|무대|콘서트|공연|페스|서버|대회|합방|월드컵|내전|스크림/i;
const AD_STANDALONE_RE = /\[\s*광고\s*\]|단독\s*광고|숙제\s*광고/i;
const UNCERTAIN_MATCH_REASON_RE = /미확인|모호|불명|후보\s*없음|찾을\s*수\s*없|불확실/i;

/**
 * Classify whether a YouTube upload is a standalone music/MV/cover/off-stream video
 * rather than a clip from a live broadcast. Protects live broadcast clips such as
 * "Song Title【EventName LIVE CLIP】" and activity-linked live stages.
 */
export function isStandaloneMusicOrOffstream(title = '', { reason = '', activityNames = [] } = {}) {
  const titleText = String(title || '').normalize('NFKC').trim();
  const reasonText = String(reason || '').normalize('NFKC').trim();
  if (!titleText && !reasonText) return false;
  // Broadcast/event live clip coexistence guard: never isolate real live broadcast clips.
  if (BROADCAST_LIVE_CLIP_GUARD_RE.test(titleText)) return false;
  if (ACTIVITY_LIVE_COEXIST_RE.test(titleText) && Array.isArray(activityNames) && activityNames.length > 0) {
    const lowerTitle = titleText.toLowerCase();
    for (const act of activityNames) {
      const a = String(act || '').normalize('NFKC').trim().toLowerCase();
      if (a.length >= 2 && lowerTitle.includes(a)) return false;
    }
  }
  // Full-width / ASCII bracketed LIVE tag paired with a non-empty event prefix before LIVE.
  if (/[【\[]\s*[^\]】]{2,}\s+(?:live|라이브|콘서트|무대)\b/iu.test(titleText) && !/【\s*cover\s*】|\[\s*cover\s*\]|\bm\/v\b|\bofficial\s*mv\b|\bteaser\b/i.test(titleText)) {
    return false;
  }
  if (EXPLICIT_STANDALONE_TITLE_RE.test(titleText) || AD_STANDALONE_RE.test(titleText)) return true;
  if (reasonText && !UNCERTAIN_MATCH_REASON_RE.test(reasonText)) {
    return EXPLICIT_STANDALONE_TITLE_RE.test(reasonText) || AD_STANDALONE_RE.test(reasonText);
  }
  return false;
}

function isLockedNonStreamEdit(meta, title, activityNames = []) {
  return isStandaloneMusicOrOffstream(title, { activityNames });
}

/**
 * Rank uncached Stage 2 candidate sources by multi-edit causal coverage so a finite
 * source-download budget maximizes matched edits across the entire queue instead of
 * letting early edits consume the budget on single-use replays.
 */
export function rankStage2UncachedSources(editCandidatePlans = []) {
  const agg = new Map();
  for (const plan of editCandidatePlans || []) {
    const edit = plan?.edit;
    const views = Number(edit?.viewCount || 0);
    const seenForEdit = new Set();
    for (const ref of (plan?.candRefs || [])) {
      if (!ref || ref.cached || ref.unavailable) continue;
      if (ref.srcPlatform === 'youtube' && !ref.canDownload) continue;
      const key = ref.key || `${ref.srcPlatform}:${ref.srcVideoId}`;
      if (!key || seenForEdit.has(key)) continue;
      seenForEdit.add(key);
      let entry = agg.get(key);
      if (!entry) {
        entry = {
          key,
          srcPlatform: ref.srcPlatform,
          srcVideoId: ref.srcVideoId,
          broadcast: ref.broadcast,
          replayTier: ref.replayTier || 'verified_session',
          nominatedCount: 0,
          highAffinityCount: 0,
          totalEditCount: 0,
          rankScores: [],
          totalViews: 0,
          topRank: 0,
          coverageScore: 0,
        };
        agg.set(key, entry);
      }
      const rs = Number(ref.rankScore || 0);
      entry.totalEditCount += 1;
      if (ref.isDirectHint) entry.nominatedCount += 1;
      if (rs >= 30) entry.highAffinityCount += 1;
      entry.rankScores.push(rs);
      entry.totalViews += views;
      if (rs > entry.topRank) entry.topRank = rs;
    }
  }
  const ranked = [...agg.values()].map((e) => {
    const topRanks = e.rankScores.slice().sort((a, b) => b - a).slice(0, 4);
    const topRankSum = topRanks.reduce((a, b) => a + b, 0);
    const coverageScore = e.nominatedCount * 160
      + e.highAffinityCount * 38
      + Math.min(8, e.totalEditCount) * 14
      + topRankSum * 0.6
      + Math.min(28, Math.log1p(Math.max(0, e.totalViews)) * 1.8);
    return {
      key: e.key,
      srcPlatform: e.srcPlatform,
      srcVideoId: e.srcVideoId,
      broadcast: e.broadcast,
      replayTier: e.replayTier,
      nominatedCount: e.nominatedCount,
      highAffinityCount: e.highAffinityCount,
      totalEditCount: e.totalEditCount,
      topRank: e.topRank,
      totalViews: e.totalViews,
      coverageScore,
    };
  });
  ranked.sort((a, b) =>
    (b.coverageScore - a.coverageScore)
    || (b.nominatedCount - a.nominatedCount)
    || (b.highAffinityCount - a.highAffinityCount)
    || (b.topRank - a.topRank)
    || String(b.broadcast?.date || '').localeCompare(String(a.broadcast?.date || '')),
  );
  return ranked;
}

/**
 * Guard Stage 2 query edit/Short audio downloads against budget inversion:
 * once new source downloads are exhausted, skip downloading query audio for edits
 * whose only cached causal sources are weak/unrelated while stronger uncached sources remain.
 */
export function shouldDownloadStage2QueryAudio({
  queryCached = false,
  canDownloadMoreSrc = false,
  chzzkOnlyMode = false,
  hasDirectHint = false,
  cachedRefs = [],
  uncachedRefs = [],
} = {}) {
  if (queryCached) return true;
  if (!cachedRefs.length && (!canDownloadMoreSrc || !uncachedRefs.length)) return false;
  if (canDownloadMoreSrc && uncachedRefs.length > 0) return true;
  if (chzzkOnlyMode && cachedRefs.some((r) => r?.srcPlatform === 'chzzk')) return true;
  if (uncachedRefs.length === 0) return cachedRefs.length > 0;
  if (hasDirectHint && cachedRefs.some((r) => r?.isDirectHint)) return true;
  const bestCachedScore = cachedRefs.length
    ? Math.max(...cachedRefs.map((r) => Number(r?.rankScore || 0)))
    : -Infinity;
  const bestUncachedScore = uncachedRefs.length
    ? Math.max(...uncachedRefs.map((r) => Number(r?.rankScore || 0)))
    : -Infinity;
  return bestCachedScore >= 38 && bestCachedScore >= bestUncachedScore - 18;
}

export function isScheduleOrFragmentBroadcast(b) {
  if (!b || typeof b !== 'object') return false;
  const dur = Number(b.durationSeconds || 0);
  if (dur > 0 && dur < 1800) return true;
  const title = String(b.title || '').trim();
  if (!title) return false;
  if (/^(?:\[[^\]]*\]\s*)?(?:짧방|휴방|공지|일정\s*공지|주간\s*일정|이번\s*주\s*일정|휴방\s*공지|잠깐\s*공지)(?:\s|$)/i.test(title)) return true;
  if (dur > 0 && dur < 3600 && /(?:오늘|이번\s*주|금주|내일)(?:의|으\s*ㅣ?)?\s*일정|일정\s*(?:공지|안내|표)|짧방|휴방|공지\s*만/i.test(title)) return true;
  return false;
}

export function isCompilationEditTitle(title) {
  return /주간\s*핫클립|월간\s*핫클립|주간\s*하이라이트|월간\s*하이라이트|하이라이트\s*(?:모음|총정리|결산)|\d+\s*월\s*(?:핫클립|하이라이트|월간)|\d+\s*주차|핫클립/i.test(String(title || ''));
}

/** Port of title_calendar_window / parseCompilationCalendarWindow from caption_offset_shortlist.py. */
export function parseCompilationCalendarWindow(title, publishedOn) {
  const raw = String(title || '');
  const isCompilation = isCompilationEditTitle(raw);
  if (!isCompilation || !publishedOn || !/^\d{4}-\d{2}-\d{2}$/.test(String(publishedOn).slice(0, 10))) {
    return { isCompilation, startDate: null, endDate: null };
  }
  const pubStr = String(publishedOn).slice(0, 10);
  const pubYear = Number(pubStr.slice(0, 4));
  const pubMonth = Number(pubStr.slice(5, 7));
  const inferYear = (mo) => (mo > pubMonth ? pubYear - 1 : pubYear);
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

  const mCross = raw.match(/(\d{1,2})월\s*(\d)주차\s*[~-]\s*(\d{1,2})월\s*(\d)주차/);
  if (mCross) {
    const [, mo1, w1, mo2, w2] = mCross.map(Number);
    if (mo1 >= 1 && mo1 <= 12 && mo2 >= 1 && mo2 <= 12) {
      const yr1 = inferYear(mo1);
      const yr2 = inferYear(mo2);
      const startMs = Date.UTC(yr1, mo1 - 1, Math.max(1, (w1 - 1) * 7 + 1)) - 4 * DAY_MS;
      const endMs = Date.UTC(yr2, mo2 - 1, 1) + (w2 * 7 + 3) * DAY_MS;
      return { isCompilation: true, startDate: isoDay(startMs), endDate: isoDay(endMs) };
    }
  }

  const mWk = raw.match(/(\d{1,2})월\s*(\d)(?:\s*[~-]\s*(\d))?주차/);
  if (mWk) {
    const mo = Number(mWk[1]);
    const w1 = Number(mWk[2]);
    const w2 = Number(mWk[3] || mWk[2]);
    if (mo >= 1 && mo <= 12) {
      const yr = inferYear(mo);
      const monthFirstMs = Date.UTC(yr, mo - 1, 1);
      const startMs = monthFirstMs + (Math.max(1, (w1 - 1) * 7 + 1) - 1 - 4) * DAY_MS;
      const endMs = monthFirstMs + (w2 * 7 + 4 - 1) * DAY_MS;
      return { isCompilation: true, startDate: isoDay(startMs), endDate: isoDay(endMs) };
    }
  }

  const mMo = raw.match(/(\d{1,2})월\s*(?:하이라이트|핫클립|월간)/);
  if (mMo) {
    const mo = Number(mMo[1]);
    if (mo >= 1 && mo <= 12) {
      const yr = inferYear(mo);
      const startMs = Date.UTC(yr, mo - 1, 1);
      const nextMonthMs = mo === 12 ? Date.UTC(yr + 1, 0, 1) : Date.UTC(yr, mo, 1);
      return { isCompilation: true, startDate: isoDay(startMs), endDate: isoDay(nextMonthMs - DAY_MS) };
    }
  }
  return { isCompilation: true, startDate: null, endDate: null };
}

/** Parse WebVTT/SRT cues, stripping rolling-caption prefixes and deduplicating identical lines. */
export function parseVttCues(vttText) {
  const cues = [];
  const lines = String(vttText || '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  let lastNorm = '';
  while (i < lines.length) {
    const line = lines[i].trim();
    const m = line.match(/^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})/);
    if (!m) {
      i += 1;
      continue;
    }
    const startSec = parseVttTimestamp(m[1]);
    const endSec = parseVttTimestamp(m[2]);
    i += 1;
    const textLines = [];
    while (i < lines.length && lines[i].trim() !== '') {
      const tLine = lines[i].trim();
      if (!/^\d+$/.test(tLine) && !/^(?:WEBVTT|Kind:|Language:|NOTE|STYLE)/.test(tLine)) {
        textLines.push(tLine);
      }
      i += 1;
    }
    const rawText = textLines.join(' ').replace(/<[^>]+>/g, '').trim();
    let norm = normalizeCaptionText(rawText);
    if (!norm || startSec == null || !(endSec > startSec)) continue;
    if (lastNorm && norm.startsWith(lastNorm) && norm.length > lastNorm.length + 3) {
      norm = norm.slice(lastNorm.length);
    } else if (lastNorm && norm === lastNorm) {
      continue;
    }
    lastNorm = norm;
    if (norm.length >= 6) {
      cues.push({ startSec, endSec, text: rawText, norm });
    }
  }
  return cues;
}

function iterCharGrams(norm, gramSize = DEFAULT_GRAM_SIZE, step = 1) {
  const clean = String(norm || '');
  if (!clean || clean.length < gramSize) return [];
  const out = [];
  const s = Math.max(1, Number(step) || 1);
  for (let pos = 0; pos <= clean.length - gramSize; pos += s) {
    out.push(clean.slice(pos, pos + gramSize));
  }
  return out;
}

function iterPhoneticGrams(norm, gramSize = DEFAULT_PHONETIC_GRAM_SIZE, step = 2) {
  const folded = foldKoreanPhonetic(norm);
  if (!folded || folded.length < gramSize) return [];
  const out = [];
  const s = Math.max(1, Number(step) || 1);
  for (let pos = 0; pos <= folded.length - gramSize; pos += s) {
    out.push(`p:${folded.slice(pos, pos + gramSize)}`);
  }
  return out;
}

function iterDualCueGrams(norm, gramSize = DEFAULT_GRAM_SIZE, step = 1) {
  const exact = iterCharGrams(norm, gramSize, step);
  const phonetic = iterPhoneticGrams(norm, DEFAULT_PHONETIC_GRAM_SIZE, Math.max(1, step * 2));
  return phonetic.length ? [...exact, ...phonetic] : exact;
}

function iterBridgedPairGrams(cues, index, gramSize = DEFAULT_GRAM_SIZE, step = 1, maxGapSec = BRIDGE_MAX_GAP_SEC) {
  const c1 = cues[index];
  const c2 = cues[index + 1];
  if (!c1?.norm || !c2?.norm) return null;
  const gap = Number(c2.startSec) - Number(c1.endSec);
  if (!Number.isFinite(gap) || gap > maxGapSec || gap < -2) return null;
  const n1 = String(c1.norm);
  const n2 = String(c2.norm);
  const grams = [];
  if (n1.length + n2.length >= gramSize) {
    const startPos = Math.max(0, n1.length - gramSize + 1);
    const endPosExclusive = Math.min(n1.length, n1.length + n2.length - gramSize + 1);
    if (endPosExclusive > startPos) {
      const combined = n1 + n2;
      const s = Math.max(1, Number(step) || 1);
      for (let pos = startPos; pos < endPosExclusive; pos += s) {
        grams.push(combined.slice(pos, pos + gramSize));
      }
    }
  }
  let endSec = Math.max(Number(c1.startSec) + 0.5, Number(c2.endSec));
  if (n1.length < 8 && n2.length < 8 && cues[index + 2]?.norm) {
    const c3 = cues[index + 2];
    const gap2 = Number(c3.startSec) - Number(c2.endSec);
    if (Number.isFinite(gap2) && gap2 <= maxGapSec && gap2 >= -2) {
      const tri = n1 + n2 + String(c3.norm);
      if (tri.length >= gramSize) {
        const s = Math.max(1, Number(step) || 1);
        for (let pos = 0; pos <= tri.length - gramSize; pos += s) {
          grams.push(tri.slice(pos, pos + gramSize));
        }
        endSec = Math.max(endSec, Number(c3.endSec));
      }
    }
  }
  if (!grams.length) return null;
  return {
    grams,
    startSec: Number(c1.startSec),
    endSec,
  };
}

/** Collect the unique character 8-grams + phonetic Jamo grams across target cues (including <=2.0s 2/3-cue bridges). */
export function collectTargetCueGrams(targetCues, gramSize = DEFAULT_GRAM_SIZE, { step = 1 } = {}) {
  const out = new Set();
  if (!Array.isArray(targetCues)) return out;
  for (let i = 0; i < targetCues.length; i += 1) {
    const c = targetCues[i];
    if (c?.norm) {
      for (const g of iterDualCueGrams(c.norm, gramSize, step)) out.add(g);
    }
    const bridged = iterBridgedPairGrams(targetCues, i, gramSize, step);
    if (bridged) {
      for (const g of bridged.grams) out.add(g);
    }
  }
  return out;
}

/** Build an inverted dual (char 8-gram + phonetic Jamo) index over source caption cues (single + <=2.0s 2/3-cue bridges). */
export function indexSourceCaptionGrams(sourceCuesById, { gramSize = DEFAULT_GRAM_SIZE, allowedGrams = null } = {}) {
  const inverted = new Map();
  const filterSet = allowedGrams instanceof Set ? allowedGrams : null;
  const entries = sourceCuesById instanceof Map ? sourceCuesById.entries() : Object.entries(sourceCuesById || {});
  const pushGram = (g, posting, seen) => {
    if (filterSet && !filterSet.has(g)) return;
    if (seen.has(g)) return;
    seen.add(g);
    let list = inverted.get(g);
    if (!list) {
      list = [];
      inverted.set(g, list);
    }
    list.push(posting);
  };
  for (const [sourceId, cues] of entries) {
    if (!Array.isArray(cues)) continue;
    for (let cueIdx = 0; cueIdx < cues.length; cueIdx += 1) {
      const c = cues[cueIdx];
      if (c?.norm) {
        const seen = new Set();
        const posting = { sourceId, startSec: Number(c.startSec), endSec: Math.max(Number(c.startSec) + 0.5, Number(c.endSec)) };
        for (const g of iterDualCueGrams(c.norm, gramSize, 1)) pushGram(g, posting, seen);
      }
      const bridged = iterBridgedPairGrams(cues, cueIdx, gramSize, 1);
      if (bridged && bridged.grams.length) {
        const seenBridge = new Set();
        const bridgePosting = { sourceId, startSec: bridged.startSec, endSec: bridged.endSec };
        for (const g of bridged.grams) pushGram(g, bridgePosting, seenBridge);
      }
    }
  }
  return inverted;
}

// Share the source scan across an edit batch. Keep the posting limit local to each
// edit's eligible sources so an excluded day never suppresses evidence.
function* indexedEdits(edits, sources, sourceInfo, recapWindow) {
  if (!sources.size) return;
  let next = 0;
  while (next < edits.length) {
    const batch = [];
    const allowedGrams = new Set();
    const batchSources = new Map();
    while (next < edits.length && allowedGrams.size < 50_000) {
      const item = edits[next++];
      const primary = new Map(), older = new Map();
      for (const [key, meta] of sourceInfo) {
        const isNominatedSource = Boolean(
          item.nominatedReplayIdSet?.has?.(meta.sourceVideoId)
          || item.nominatedBroadcastKeySet?.has?.(meta.broadcast?.broadcastKey)
          || item.controlReplayIdSet?.has?.(meta.sourceVideoId)
          || item.controlBroadcastKeySet?.has?.(meta.broadcast?.broadcastKey)
          || (Array.isArray(meta.candidateBroadcasts) && meta.candidateBroadcasts.some((cb) =>
            item.nominatedBroadcastKeySet?.has?.(cb.broadcastKey) || item.controlBroadcastKeySet?.has?.(cb.broadcastKey))),
        );
        if ((item.previousComparedSet?.has?.(key) && !item.promotedSourceSet?.has?.(key)) || item.excludedSourceKeySet?.has?.(key)) continue;
        if (meta.broadcast?.broadcastKey && item.excludedBroadcastKeySet?.has?.(meta.broadcast.broadcastKey)) continue;
        if (meta.broadcast && (isScheduleOrFragmentBroadcast(meta.broadcast) ||
            (!isNominatedSource && !item.knownDatesOnly && item.hasBroadcastCategoryConflict(meta.broadcast)) || startsAfterUpload(item.edit, meta.broadcast))) continue;
        if (item.knownDatesOnly && !item.knownDatesOnly.has(meta.date)) continue;
        const { startDate, endDate } = item.calWin;
        if (!item.knownDatesOnly && startDate && endDate && (meta.date < startDate || meta.date > endDate)) continue;
        const diff = dateDiffDays(item.edit.publishedOn, meta.date);
        const maxLookback = item.edit.isShort && !isNominatedSource && !item.knownDatesOnly
          ? SHORT_STAGE_LOOKBACK_DAYS
          : EXTENDED_STAGE_LOOKBACK_DAYS;
        const minLookback = meta?.broadcast?.isUndatedReplaySource ? -7 : 0;
        if (diff == null || diff < minLookback || diff > maxLookback) continue;
        // In a recap all eligible dates must compete, even across the ordinary 120-day cutoff.
        const scope = recapWindow || item.knownDatesOnly || diff <= PRIMARY_STAGE_LOOKBACK_DAYS ? primary : older;
        scope.set(key, meta.date);
        batchSources.set(key, sources.get(key));
      }
      if (!primary.size && !older.size) continue;
      const grams = collectTargetCueGrams(item.editCues);
      if (!grams.size) continue;
      for (const gram of grams) allowedGrams.add(gram);
      batch.push({ ...item, grams, primary, older });
    }
    if (!batch.length) continue;
    const index = indexSourceCaptionGrams(batchSources, { allowedGrams });
    for (const item of batch) yield { ...item, index };
  }
}

function summarizeBucketCluster(cdict, distinctGramCount, { minCueGapSeconds = DEFAULT_MIN_CUE_GAP_SECONDS } = {}) {
  const ordered = [...cdict.values()].sort((a, b) => a.editStart - b.editStart || a.sourceStart - b.sourceStart);
  if (!ordered.length) return { nonOverlappingCues: 0, alignedSpanSec: 0, pickedCues: [], intervals: [] };

  const pickedCues = [];
  let lastEditStart = -Infinity;
  let lastSourceStart = -Infinity;
  for (const item of ordered) {
    if (item.editStart - lastEditStart >= minCueGapSeconds && item.sourceStart >= lastSourceStart - 2) {
      pickedCues.push(item);
      lastEditStart = item.editStart;
      lastSourceStart = item.sourceStart;
    }
  }

  // Merge adjacent aligned cues into contiguous playback intervals and measure union aligned duration.
  const merged = [];
  for (const c of ordered) {
    const prev = merged.at(-1);
    const editGap = prev ? (c.editStart - prev.editEnd) : Infinity;
    const srcGap = prev ? (c.sourceStart - prev.sourceEnd) : Infinity;
    if (prev && editGap <= 15 && srcGap >= -6 && srcGap <= 20) {
      prev.editEnd = Math.max(prev.editEnd, c.editEnd);
      prev.sourceEnd = Math.max(prev.sourceEnd, c.sourceEnd);
      prev.hits += 1;
      if (prev.grams.size < MIN_SEEK_DISTINCT_GRAMS) for (const g of c.grams) prev.grams.add(g);
    } else {
      merged.push({
        editStart: c.editStart,
        editEnd: c.editEnd,
        sourceStart: c.sourceStart,
        sourceEnd: c.sourceEnd,
        hits: 1,
        grams: new Set(c.grams),
      });
    }
  }

  // Sum both merged interval spans and distinct non-overlapping cue spans so sparse 10-cue alignments sum accurately.
  const cueUnion = [];
  for (const c of ordered) {
    const prev = cueUnion.at(-1);
    if (prev && c.editStart <= prev[1]) {
      prev[1] = Math.max(prev[1], c.editEnd);
    } else {
      cueUnion.push([c.editStart, Math.max(c.editStart + 0.5, c.editEnd)]);
    }
  }
  const cueSpanSum = cueUnion.reduce((acc, [s, e]) => acc + (e - s), 0);
  const mergedSpanSum = merged.reduce((acc, iv) => acc + Math.max(0.1, iv.editEnd - iv.editStart), 0);
  const alignedSpanSec = Number(Math.max(cueSpanSum, mergedSpanSum).toFixed(2));

  const intervals = merged.map((iv) => ({
    editStartSec: Number(iv.editStart.toFixed(2)),
    editEndSec: Number(Math.max(iv.editStart + 1, iv.editEnd).toFixed(2)),
    sourceStartSec: Number(iv.sourceStart.toFixed(2)),
    sourceEndSec: Number(Math.max(iv.sourceStart + 1, iv.sourceEnd).toFixed(2)),
    hits: iv.hits,
    supported: iv.grams.size >= MIN_SEEK_DISTINCT_GRAMS,
    spanSec: Number(Math.max(0.1, iv.editEnd - iv.editStart).toFixed(2)),
  }));

  return {
    nonOverlappingCues: pickedCues.length,
    clusterDistinctGrams: distinctGramCount,
    alignedSpanSec,
    pickedCues,
    intervals,
  };
}

/**
 * Evaluate candidate sources against target cues using offset-bucket 8-gram clustering.
 * Supports masked/disjoint edit cue exclusion for non-compilation multi-broadcast matching.
 */
export function shortlistByOffsetBuckets(targetCues, invertedGrams, {
  sourceDates = null,
  publishedOn = null,
  minDate = null,
  isCompilation = false,
  windowStart = null,
  windowEnd = null,
  excludedEditRanges = [],
  gramSize = DEFAULT_GRAM_SIZE,
  step = DEFAULT_STEP,
  maxPostings = DEFAULT_MAX_POSTINGS,
  bucketSeconds = DEFAULT_BUCKET_SECONDS,
  minCueGapSeconds = DEFAULT_MIN_CUE_GAP_SECONDS,
  minDistinctGrams = MIN_VERIFIED_DISTINCT_GRAMS,
  minAlignedCues = MIN_VERIFIED_ALIGNED_CUES,
  minAlignedSpanSec = MIN_VERIFIED_ALIGNED_SPAN_SEC,
} = {}) {
  if (!Array.isArray(targetCues) || !targetCues.length || !invertedGrams?.size) return [];

  const isExcludedTime = (tStart, tEnd) => excludedEditRanges.some(([rs, re]) => tEnd > rs && tStart < re);
  const binCues = new Map();
  const binGrams = new Map();
  const totalGrams = new Map();

  for (let cidx = 0; cidx < targetCues.length; cidx += 1) {
    const ec = targetCues[cidx];
    const estF = Number(ec?.startSec);
    const eendF = Math.max(estF + 0.5, Number(ec?.endSec));
    const singleGrams = (ec?.norm && !isExcludedTime(estF, eendF)) ? iterDualCueGrams(ec.norm, gramSize, step) : [];
    const bridged = iterBridgedPairGrams(targetCues, cidx, gramSize, step);
    const bridgedGrams = (bridged && !isExcludedTime(bridged.startSec, bridged.endSec)) ? bridged.grams : [];
    const gramPairs = [
      ...singleGrams.map((g) => [g, estF, eendF]),
      ...bridgedGrams.map((g) => [g, bridged.startSec, bridged.endSec]),
    ];
    for (const [g, tStart, tEnd] of gramPairs) {
      const posts = invertedGrams.get(g);
      if (!posts || posts.length > maxPostings) continue;
      for (const p of posts) {
        if (sourceDates) {
          const sdate = sourceDates instanceof Map ? sourceDates.get(p.sourceId) : sourceDates[p.sourceId];
          if (!sdate) continue;
          if (publishedOn && sdate > publishedOn) continue;
          if (minDate && sdate < minDate) continue;
          if (isCompilation && windowStart && windowEnd && (sdate < windowStart || sdate > windowEnd)) continue;
        }
        totalGrams.set(p.sourceId, (totalGrams.get(p.sourceId) || 0) + 1);
        const ob = Math.round((p.startSec - tStart) / bucketSeconds);
        const cueBox = {
          cidx,
          editStart: tStart,
          editEnd: tEnd,
          sourceStart: p.startSec,
          sourceEnd: p.endSec,
        };
        for (const b of [ob - 1, ob, ob + 1]) {
          const bKey = `${p.sourceId}\0${b}`;
          let cdict = binCues.get(bKey);
          if (!cdict) {
            cdict = new Map();
            binCues.set(bKey, cdict);
          }
          let hit = cdict.get(cidx);
          if (!hit) {
            hit = { ...cueBox, grams: new Set() };
            cdict.set(cidx, hit);
          }
          if (hit.sourceStart === p.startSec && hit.grams.size < MIN_SEEK_DISTINCT_GRAMS) hit.grams.add(g);
          let gset = binGrams.get(bKey);
          if (!gset) {
            gset = new Set();
            binGrams.set(bKey, gset);
          }
          gset.add(g);
        }
      }
    }
  }

  const bestPerSource = new Map();
  for (const [bKey, cdict] of binCues.entries()) {
    const splitAt = bKey.indexOf('\0');
    const sourceId = bKey.slice(0, splitAt);
    const bucket = Number(bKey.slice(splitAt + 1));
    const cdg = binGrams.get(bKey)?.size || 0;
    if (cdg < minDistinctGrams || cdict.size < minAlignedCues) continue;

    const summary = summarizeBucketCluster(cdict, cdg, { minCueGapSeconds });
    if (
      summary.clusterDistinctGrams < minDistinctGrams ||
      summary.nonOverlappingCues < minAlignedCues ||
      summary.alignedSpanSec < minAlignedSpanSec
    ) {
      continue;
    }
    const tg = totalGrams.get(sourceId) || 0;
    const prev = bestPerSource.get(sourceId);
    const better =
      !prev ||
      summary.clusterDistinctGrams > prev.clusterDistinctGrams ||
      (summary.clusterDistinctGrams === prev.clusterDistinctGrams && summary.nonOverlappingCues > prev.nonOverlappingCues) ||
      (summary.clusterDistinctGrams === prev.clusterDistinctGrams && summary.nonOverlappingCues === prev.nonOverlappingCues && tg > prev.totalGramHits);
    if (better) {
      const sdate = sourceDates
        ? (sourceDates instanceof Map ? sourceDates.get(sourceId) : sourceDates[sourceId]) || ''
        : '';
      bestPerSource.set(sourceId, {
        sourceId,
        broadcastDate: sdate,
        bucket,
        offsetSeconds: Number((bucket * bucketSeconds).toFixed(1)),
        nonOverlappingCues: summary.nonOverlappingCues,
        clusterDistinctGrams: summary.clusterDistinctGrams,
        totalGramHits: tg,
        alignedSpanSec: summary.alignedSpanSec,
        intervals: summary.intervals,
        score: Math.min(
          1,
          Number(((summary.clusterDistinctGrams / 160) * 0.55 + Math.min(0.45, summary.alignedSpanSec / 120)).toFixed(3)),
        ),
      });
    }
  }

  return [...bestPerSource.values()].sort((a, b) =>
    b.clusterDistinctGrams - a.clusterDistinctGrams ||
    b.nonOverlappingCues - a.nonOverlappingCues ||
    b.alignedSpanSec - a.alignedSpanSec ||
    a.sourceId.localeCompare(b.sourceId),
  );
}

/** Single-pair alignment using the exact 8-gram / 10-cue / 35s-span gate from caption_offset_shortlist.py. */
export function alignSubtitleCues(editCues, sourceCues, {
  bucketSec = DEFAULT_BUCKET_SECONDS,
  gramSize = DEFAULT_GRAM_SIZE,
  step = DEFAULT_STEP,
  maxPostings = DEFAULT_MAX_POSTINGS,
  minCueGapSeconds = DEFAULT_MIN_CUE_GAP_SECONDS,
  minDistinctGrams = MIN_VERIFIED_DISTINCT_GRAMS,
  minAlignedCues = MIN_VERIFIED_ALIGNED_CUES,
  minAlignedSpanSec = MIN_VERIFIED_ALIGNED_SPAN_SEC,
} = {}) {
  if (!Array.isArray(editCues) || !editCues.length || !Array.isArray(sourceCues) || !sourceCues.length) {
    return { matched: false, score: 0, anchorHits: 0, clusterDistinctGrams: 0, alignedSpanSec: 0, intervals: [] };
  }
  const inverted = indexSourceCaptionGrams({ src: sourceCues }, { gramSize });
  const ranked = shortlistByOffsetBuckets(editCues, inverted, {
    gramSize,
    step,
    maxPostings,
    bucketSeconds: bucketSec,
    minCueGapSeconds,
    minDistinctGrams,
    minAlignedCues,
    minAlignedSpanSec,
  });
  const top = ranked[0];
  if (!top) {
    return { matched: false, score: 0, anchorHits: 0, clusterDistinctGrams: 0, alignedSpanSec: 0, intervals: [] };
  }
  return {
    matched: true,
    score: top.score,
    anchorHits: top.nonOverlappingCues,
    clusterDistinctGrams: top.clusterDistinctGrams,
    alignedSpanSec: top.alignedSpanSec,
    offsetSeconds: top.offsetSeconds,
    intervals: top.intervals,
  };
}

/**
 * Find all verified source broadcasts for one edit using 8-gram offset buckets:
 * - Aggregates multiple disjoint jump-cut scenes from the same broadcast before applying
 *   the canonical broadcast-level verification gate (`MIN_VERIFIED_*`).
 * - For compilations (`isCompilation`), filters to the title calendar window and scales gate down proportionally.
 */
export function extractDisjointAlignedMatches(editCues, invertedGrams, {
  sourceDates = null,
  publishedOn = null,
  minDate = null,
  title = '',
  isShort = false,
  maxMatches = 8,
  maxScenes = 32,
  rejectTies = false,
  broadcastKeys = null,
  maxIntervalsPerSource = 16,
  minDistinctGramsOverride = null,
  minAlignedCuesOverride = null,
  minAlignedSpanSecOverride = null,
} = {}) {
  if (!Array.isArray(editCues) || !editCues.length || !invertedGrams?.size) return [];
  const calWin = parseCompilationCalendarWindow(title, publishedOn);
  const useCompilationGate = Boolean(calWin.isCompilation && calWin.startDate && calWin.endDate);
  const hasExplicitOverride = minDistinctGramsOverride != null && Number.isFinite(Number(minDistinctGramsOverride));
  const useWindowlessCompilation = Boolean(calWin.isCompilation && !useCompilationGate && !hasExplicitOverride);
  const effectiveMinDate = minDate || (useWindowlessCompilation && publishedOn && /^\d{4}-\d{2}-\d{2}$/.test(String(publishedOn).slice(0, 10))
    ? new Date(Date.parse(`${String(publishedOn).slice(0, 10)}T00:00:00Z`) - 90 * DAY_MS).toISOString().slice(0, 10)
    : null);
  const minFinalDistinctGrams = hasExplicitOverride
    ? Number(minDistinctGramsOverride)
    : (isShort ? 20 : ((useCompilationGate || useWindowlessCompilation) ? MIN_COMPILATION_DISTINCT_GRAMS : MIN_VERIFIED_DISTINCT_GRAMS));
  const minFinalAlignedCues = (minAlignedCuesOverride != null && Number.isFinite(Number(minAlignedCuesOverride)))
    ? Number(minAlignedCuesOverride)
    : (isShort ? 2 : ((useCompilationGate || useWindowlessCompilation) ? MIN_COMPILATION_ALIGNED_CUES : MIN_VERIFIED_ALIGNED_CUES));
  const minFinalAlignedSpanSec = (minAlignedSpanSecOverride != null && Number.isFinite(Number(minAlignedSpanSecOverride)))
    ? Number(minAlignedSpanSecOverride)
    : (isShort ? 4.2 : ((useCompilationGate || useWindowlessCompilation) ? MIN_COMPILATION_ALIGNED_SPAN_SEC : MIN_VERIFIED_ALIGNED_SPAN_SEC));
  const commonOpts = {
    sourceDates,
    publishedOn,
    minDate: effectiveMinDate,
    isCompilation: calWin.isCompilation,
    windowStart: calWin.startDate,
    windowEnd: calWin.endDate,
    ...(isShort ? {
      minCueGapSeconds: 1.5,
      minDistinctGrams: 8,
      minAlignedCues: 1,
      minAlignedSpanSec: 1.5,
    } : {
      minDistinctGrams: 8,
      minAlignedCues: 2,
      minAlignedSpanSec: 3,
    }),
  };

  const excludedRanges = [];
  const bySource = new Map();

  for (let round = 0; round < maxScenes; round += 1) {
    const candidates = shortlistByOffsetBuckets(editCues, invertedGrams, {
      ...commonOpts,
      excludedEditRanges: excludedRanges,
    });
    const best = candidates[0];
    if (!best) break;
    if (rejectTies && candidates.some(other =>
      (broadcastKeys?.get(other.sourceId) || other.broadcastDate) !== (broadcastKeys?.get(best.sourceId) || best.broadcastDate) &&
      other.clusterDistinctGrams === best.clusterDistinctGrams &&
      other.nonOverlappingCues === best.nonOverlappingCues &&
      other.intervals.some(a => best.intervals.some(b => a.editStartSec < b.editEndSec && a.editEndSec > b.editStartSec))
    )) return [];
    let agg = bySource.get(best.sourceId);
    if (!agg) {
      agg = {
        sourceId: best.sourceId,
        broadcastDate: best.broadcastDate,
        bucket: best.bucket,
        offsetSeconds: best.offsetSeconds,
        totalGramHits: best.totalGramHits,
        nonOverlappingCues: 0,
        clusterDistinctGrams: 0,
        alignedSpanSec: 0,
        intervals: [],
        _strongestSceneGrams: best.clusterDistinctGrams,
      };
      bySource.set(best.sourceId, agg);
    } else if (best.clusterDistinctGrams > agg._strongestSceneGrams) {
      agg.bucket = best.bucket;
      agg.offsetSeconds = best.offsetSeconds;
      agg.totalGramHits = best.totalGramHits;
      agg._strongestSceneGrams = best.clusterDistinctGrams;
    }
    agg.nonOverlappingCues += best.nonOverlappingCues;
    agg.clusterDistinctGrams += best.clusterDistinctGrams;
    agg.alignedSpanSec = Number((agg.alignedSpanSec + best.alignedSpanSec).toFixed(2));
    agg.intervals.push(...best.intervals);
    const exclPad = isShort ? 0.1 : 4;
    for (const iv of best.intervals) {
      excludedRanges.push([Math.max(0, iv.editStartSec - exclPad), iv.editEndSec + exclPad]);
    }
  }

  const filteredMatches = [...bySource.values()]
    .filter((agg) =>
      agg.clusterDistinctGrams >= minFinalDistinctGrams &&
      agg.nonOverlappingCues >= minFinalAlignedCues &&
      agg.alignedSpanSec >= minFinalAlignedSpanSec,
    );
  if (useWindowlessCompilation && filteredMatches.length === 1) {
    const solo = filteredMatches[0];
    if (
      solo.clusterDistinctGrams < MIN_VERIFIED_DISTINCT_GRAMS
      || solo.nonOverlappingCues < MIN_VERIFIED_ALIGNED_CUES
      || solo.alignedSpanSec < MIN_VERIFIED_ALIGNED_SPAN_SEC
    ) {
      return [];
    }
  }
  return filteredMatches
    .map((agg) => {
      const { _strongestSceneGrams, ...rest } = agg;
      // A strong video-level match can still contain an unrelated one-line seek target.
      // For jump-cut Shorts, accept supported 1-cue intervals (already >= MIN_SEEK_DISTINCT_GRAMS).
      let pickedIntervals = agg.intervals.filter((iv) => (isShort ? iv.supported : (iv.hits >= 2 && iv.supported)));
      if (maxIntervalsPerSource > 0 && pickedIntervals.length > maxIntervalsPerSource) {
        pickedIntervals.sort((a, b) =>
          (Number(b.hits || 0) - Number(a.hits || 0)) ||
          (Number(b.spanSec || 0) - Number(a.spanSec || 0)) ||
          (a.editStartSec - b.editStartSec),
        );
        pickedIntervals = pickedIntervals.slice(0, maxIntervalsPerSource);
      }
      pickedIntervals.sort((a, b) => a.editStartSec - b.editStartSec || a.sourceStartSec - b.sourceStartSec);
      return {
        ...rest,
        intervals: pickedIntervals,
        score: Math.min(
          1,
          Number(((agg.clusterDistinctGrams / 160) * 0.55 + Math.min(0.45, agg.alignedSpanSec / 120)).toFixed(3)),
        ),
      };
    })
    .filter(match => match.intervals.length)
    .sort((a, b) =>
      b.clusterDistinctGrams - a.clusterDistinctGrams ||
      b.nonOverlappingCues - a.nonOverlappingCues ||
      b.alignedSpanSec - a.alignedSpanSec ||
      a.sourceId.localeCompare(b.sourceId),
    )
    .slice(0, maxMatches);
}

/**
 * Collect top sub-threshold caption alignment hints (>= 6 distinct grams) to guide Stage 2 audio probing.
 */
export function collectCaptionAudioHints(editCues, invertedGrams, {
  sourceDates = null,
  publishedOn = null,
  minDate = null,
  minDistinctGrams = 6,
  maxHints = 3,
} = {}) {
  if (!Array.isArray(editCues) || !editCues.length || !invertedGrams?.size) return [];
  const ranked = shortlistByOffsetBuckets(editCues, invertedGrams, {
    sourceDates,
    publishedOn,
    minDate,
    minDistinctGrams,
    minAlignedCues: 1,
    minAlignedSpanSec: 1,
  });
  return ranked.slice(0, Math.max(1, maxHints)).map((h) => ({
    sourceId: h.sourceId,
    broadcastDate: h.broadcastDate || '',
    offsetSeconds: h.offsetSeconds,
    clusterDistinctGrams: h.clusterDistinctGrams,
    nonOverlappingCues: h.nonOverlappingCues,
  }));
}

function dateDiffDays(laterIso, earlierIso) {
  if (!laterIso || !earlierIso) return null;
  const a = Date.parse(`${laterIso}T00:00:00Z`);
  const b = Date.parse(`${earlierIso}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((a - b) / DAY_MS);
}

function toKstDate(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);
}

function isValidKstCalendarDate(year, month, day, maxYear = new Date().getUTCFullYear() + 1) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2018 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function extractTitleDateCandidates(title, fallbackYear, { maxYear = new Date().getUTCFullYear() + 1 } = {}) {
  const dates = new Set();
  const rawText = String(title || '');
  // Preserve character length while masking version numbers and week labels before date extraction.
  const text = rawText
    .replace(/\bv\d+\.\d+(?:\.\d+)*\b/gi, (m) => ' '.repeat(m.length))
    .replace(/(?:패치|버전|ver\.?)\s*\d+\.\d+(?:\.\d+)*/gi, (m) => ' '.repeat(m.length))
    .replace(/\d{1,2}\s*월\s*\d\s*주차/g, (m) => ' '.repeat(m.length));
  const fullSpans = [];
  const maskChars = text.split('');

  for (const m of text.matchAll(/(?<![\d./-])(20\d{2})[.\-/년\s]+(0?[1-9]|1[0-2])[.\-/월\s]+(0?[1-9]|[12]\d|3[01])(?![\d./-])/g)) {
    const yr = Number(m[1]);
    const mo = Number(m[2]);
    const da = Number(m[3]);
    if (!isValidKstCalendarDate(yr, mo, da, maxYear)) continue;
    dates.add(`${yr}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`);
    fullSpans.push([m.index, m.index + m[0].length]);
    for (let k = m.index; k < m.index + m[0].length; k += 1) maskChars[k] = ' ';
  }
  for (const m of text.matchAll(/(?<![\d./-])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d{2})(?![\d./-])/g)) {
    const end = m.index + m[0].length;
    if (fullSpans.some(([s, e]) => m.index >= s && end <= e)) continue;
    const yr = Number(m[3]);
    const mo = Number(m[1]);
    const da = Number(m[2]);
    if (!isValidKstCalendarDate(yr, mo, da, maxYear)) continue;
    dates.add(`${yr}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`);
    fullSpans.push([m.index, end]);
    for (let k = m.index; k < end; k += 1) maskChars[k] = ' ';
  }
  for (const m of text.matchAll(/(?<![\d./-])(\d{2})([./-])(\d{1,2})\2(\d{1,2})(?![\d./-])/g)) {
    // Short slash dates are common at the start of archive titles. Do not
    // treat a score or a fraction embedded in a title as a broadcast date.
    if (m[2] === '/' && !/^[\s【[(]*$/.test(text.slice(0, m.index))) continue;
    const end = m.index + m[0].length;
    if (fullSpans.some(([s, e]) => m.index >= s && end <= e)) continue;
    const yr = 2000 + Number(m[1]);
    const mo = Number(m[3]);
    const da = Number(m[4]);
    if (!isValidKstCalendarDate(yr, mo, da, maxYear)) continue;
    const before = text.slice(0, m.index);
    const after = text.slice(end);
    if (/^\s*(?:kda|킬|데스|어시|스코어|전적)/i.test(after) || /(?:kda|킬|데스|어시|스코어|전적)\s*[:：]?\s*$/i.test(before)) {
      continue;
    }
    dates.add(`${yr}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`);
    for (let k = m.index; k < end; k += 1) maskChars[k] = ' ';
  }
  if (fallbackYear && Number(fallbackYear) >= 2018 && Number(fallbackYear) <= maxYear) {
    const masked = maskChars.join('');
    for (const m of masked.matchAll(/(?<![\d./\-년])(0?[1-9]|1[0-2])\s*월\s*(0?[1-9]|[12]\d|3[01])\s*일(?![\d./-])/g)) {
      const mo = Number(m[1]);
      const da = Number(m[2]);
      if (!isValidKstCalendarDate(Number(fallbackYear), mo, da, maxYear)) continue;
      const before = masked.slice(0, m.index);
      const after = masked.slice(m.index + m[0].length);
      if (/^\s*(?:kda|킬|데스|어시|점|승|패)/i.test(after) || /(?:kda|평점|전적)\s*[:：]?\s*$/i.test(before)) {
        continue;
      }
      dates.add(`${fallbackYear}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`);
    }
  }
  return [...dates];
}

const GENERIC_REPLAY_TOKENS = new Set([
  '저스트채팅', '저챗', '다시보기', '솔플', '내전', '합방', '시청',
  '진행', '광고', '영상설명란', '참고', '1부', '2부', '3부', '조금', '부터',
]);

export function isOffStreamReplayTitle(title) {
  const s = String(title || '').normalize('NFKC');
  return /[(【\[]\s*비방\s*[)\]】]/.test(s) || /(?:^|[\s\-–|])비방(?=$|[\s\-–|]|다시보기)/.test(s);
}

function extractReplayTopicTokens(title) {
  const cleaned = String(title || '')
    .normalize('NFKC')
    .replace(/【[^】]*?\/|\b20\d{2}[.\-/]\d{1,2}[.\-/]\d{1,2}\b|\bw\.\s*[^】]+/gi, ' ')
    .replace(/-\s*[^\s-]{1,24}\s*다시보기.*$/g, ' ')
    .replace(/[【】\[\]()+|/.,!?~:_]+/g, ' ');
  return [...new Set(
    cleaned
      .split(/\s+/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => w.length >= 2 && !GENERIC_REPLAY_TOKENS.has(w) && !/^\d+$/.test(w)),
  )];
}

function broadcastMatchesTopic(b, topicTokens) {
  if (!Array.isArray(topicTokens) || !topicTokens.length) return false;
  const rawCats = [b?.category || '', ...(Array.isArray(b?.categories) ? b.categories : [])]
    .map((c) => String(c || '').trim())
    .filter((c) => c && !/^(?:talk|소통|저스트\s*채팅|저챗)$/i.test(c));
  const haystack = [b?.title || '', ...rawCats].join(' ').normalize('NFKC').toLowerCase();
  const hayWords = new Set(haystack.replace(/[【】\[\]()+|/.,!?~:_]+/g, ' ').split(/\s+/).filter(Boolean));
  const collapsedHaystack = haystack.replace(/\s+/g, '');
  return topicTokens.some((tok) => {
    const normTok = String(tok || '').normalize('NFKC').toLowerCase();
    const collapsedTok = normTok.replace(/\s+/g, '');
    if (collapsedTok.length < 3) {
      return hayWords.has(normTok);
    }
    return haystack.includes(normTok) || collapsedHaystack.includes(collapsedTok);
  });
}

const EXPLICIT_REPLAY_PART_RE = /(?:^|[\s([【_])(?:[1-9]\s*부|상편|하편|전편|후편|part\s*\d+|ep\.?\s*\d+)(?:$|[\s)\]】_])/i;

// A date inside a long marathon can refer to one segment. For a regular
// overnight stream the next date alone cannot identify the original.
export function replayExceedsSource(replaySeconds, originalSeconds) {
  return originalSeconds > 0 && replaySeconds > originalSeconds + Math.min(900, replaySeconds * 0.04);
}

export function fitsContinuationDate(replaySeconds, originalSeconds, title) {
  if (!(originalSeconds > 0 && replaySeconds > 0)) return false;
  const tolerance = Math.min(900, replaySeconds * 0.04);
  if (originalSeconds >= 86400 || EXPLICIT_REPLAY_PART_RE.test(title)) {
    return replaySeconds <= originalSeconds + tolerance;
  }
  return Math.abs(replaySeconds - originalSeconds) <= tolerance;
}

// Broadcasts occupy [start, end). An exact midnight belongs to neither a new segment nor a second date.
export function lastBroadcastDay(endAt, startDate) {
  const endMs = typeof endAt === 'number' ? endAt : Date.parse(endAt);
  return toKstDate(endMs - 1) || startDate;
}

// Removed breaks shorten the archived video without changing when the live ended.
export function recordingEnd(video, start) {
  const end = video.actualEndTime || video.meta?.actualEndTime;
  return end ? Date.parse(end) : start + Number(video.durationSeconds) * 1000;
}

// A recorder has its own time axis. This selects a session, never a seek offset.
// undefined = no measured window, null = incompatible or ambiguous clocks.
export function recordingSession(video, broadcasts) {
  const stamp = video.actualStartTime || video.meta?.actualStartTime;
  const finish = video.actualEndTime || video.meta?.actualEndTime;
  if (!stamp && !finish) return;
  const zoned = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
  const start = Date.parse(stamp);
  if (!zoned(stamp) || !Number.isFinite(start) || (finish && !zoned(finish))) return null;
  const end = recordingEnd(video, start);
  const duration = end - start;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  let session = null;
  for (const b of broadcasts) {
    if (b.clockKnown === false || b.details?.clockKnown === false || b.startApproximate || b.details?.startAtApproximate) continue;
    const from = Date.parse(b.startAt);
    const to = Date.parse(b.endAt);
    if (!(to > from)) continue;
    const common = Math.min(end, to) - Math.max(start, from);
    if (common <= 0) continue;
    if (session || b.protected || b.withdrawn || b.managerLocked || b.startApproximate ||
        b.details?.startAtApproximate || b.details?.isApproximate ||
        common < Math.min(to - from, duration) * 0.9) return null;
    session = b;
  }
  return session;
}

export function publishedBeforeStart(stamp, startAt) {
  // Legacy date-only feeds used UTC midnight as a placeholder.
  return /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/i.test(stamp) && !/T00:00:00(?:\.0+)?(?:Z|\+00:00)$/i.test(stamp)
    && Date.parse(stamp) < Date.parse(startAt);
}

// A dated chapter title is a hint, not the timestamp or the recording date.
const datedHeading = /^20\d\d(?:[./-]\d{1,2}[./-]\d{1,2}|년\s*\d{1,2}월\s*\d{1,2}일)[ \t]+(\p{L}[^\r\n]*)/u;
export function replayDescriptionHeading(description, title) {
  const text = String(description || '').normalize('NFKC').trim();
  const match = text.match(datedHeading);
  if (!match) return;
  const [date] = extractTitleDateCandidates(match[0], null);
  if (!date || /\n\s*(?:20\d\d[./년-]|(?:생)?방송\s*(?:일|날짜))/u.test(text)) return;
  const topic = match[1].trim();
  const subject = [title, topic].join(' ');
  if (isOffStreamReplayTitle(subject) || /합본|모음집|총집편|하이라이트|몰아보기|편집본|업로드|공지|광고|이벤트 기간|공개일|출시|예정|협찬/u.test(subject) ||
      [text, title].some(s => extractTitleDateCandidates(s, null).some(d => d !== date))) return;
  const episodes = [...subject.matchAll(/(?:\b(?:ep|episode)\.?\s*(\d+)|(\d+)\s*(?:화|회차|일차))/giu)];
  if (new Set(episodes.map(m => Number(m[1] || m[2]))).size > 1) return;
  return {date, topic};
}

export function pairReplayToBroadcast(replayVideo, broadcastRecords) {
  const session = recordingSession(replayVideo, broadcastRecords || []);
  // A shifted recording needs corroboration in the context pass. Date and
  // duration alone must not promote it to a verified caption source.
  if (session === null || (session && Math.abs(Date.parse(session.startAt) -
      Date.parse(replayVideo.actualStartTime || replayVideo.meta.actualStartTime)) > 60_000)) return null;
  const titleStr = String(replayVideo?.title || '');
  if (isOffStreamReplayTitle(titleStr)) {
    return null;
  }
  const pubOn = replayVideo.publishedOn || '';
  const pubYear = pubOn ? Number(pubOn.slice(0, 4)) : new Date().getUTCFullYear();
  const explicitFullDates = extractTitleDateCandidates(titleStr, null);
  const yearlessDates = explicitFullDates.length === 0
    ? [...new Set([
        ...extractTitleDateCandidates(titleStr, pubYear),
        ...extractTitleDateCandidates(titleStr, pubYear - 1),
      ])].filter((d) => {
        if (!pubOn) return true;
        const dd = dateDiffDays(pubOn, d);
        return dd != null && dd >= 0 && dd <= 370;
      })
    : [];
  const explicitDates = new Set(explicitFullDates.length > 0 ? explicitFullDates : yearlessDates);
  // A dated heading may veto a different day's guess. It does not certify a pair.
  const description = replayVideo.description ?? replayVideo.meta?.description;
  const heading = replayDescriptionHeading(description, titleStr);
  // Numbered installments may share the game and duration across days.
  // Episode sequence and upload day alone cannot identify the recording.
  if (!explicitDates.size && /(?:\d+\s*화|(?:episode|ep)\.?\s*\d+)(?![가-힣a-z0-9])/i.test(titleStr)) return null;
  const rDur = Number(replayVideo.durationSeconds || 0);
  const topicTokens = extractReplayTopicTokens(titleStr);
  const hasPartMarker = EXPLICIT_REPLAY_PART_RE.test(titleStr);
  const rStartMs = Date.parse(String(replayVideo?.startAt || ''));
  const published = replayVideo.publishedAt || replayVideo.meta?.publishedAt;
  const precise = !replayVideo.publishedAtApproximate && !replayVideo.meta?.publishedAtApproximate &&
    !replayVideo.isApproximate && !replayVideo.meta?.isApproximate;
  const rPubMs = Date.parse(String(replayVideo?.publishedAt || ''));

  const candidates = [];
  for (const b of broadcastRecords || []) {
    if (session && b !== session) continue;
    if (heading && !session && b.date !== heading.date) continue;
    if (!session && precise && publishedBeforeStart(published, b.startAt)) continue;
    if (!b.date || !pubOn) continue;
    const bStartDate = toKstDate(b.startAt) || b.date;
    const bEndDate = lastBroadcastDay(b.endAt, bStartDate);
    const isMultiDaySpan = Boolean(bStartDate && bEndDate && bEndDate > bStartDate);
    const matchedSpanDates = [...explicitDates].filter((d) => bStartDate && bEndDate && d >= bStartDate && d <= bEndDate);
    const hasExplicitDate = explicitDates.has(b.date) || matchedSpanDates.length > 0;
    const diff = dateDiffDays(pubOn, matchedSpanDates[0] || b.date);
    if (diff == null || diff < 0) continue;
    if (hasExplicitDate ? diff > REPLAY_PAIR_EXPLICIT_LOOKBACK_DAYS : diff > REPLAY_PAIR_WINDOW_LOOKBACK_DAYS) continue;
    if (explicitDates.size > 0 && !hasExplicitDate) continue;
    const bDur = Number(b.durationSeconds || 0);
    if (replayExceedsSource(rDur, bDur)) continue;
    if (matchedSpanDates.length && !explicitDates.has(bStartDate) &&
        !fitsContinuationDate(rDur, bDur, titleStr)) continue;
    const durRatio = (rDur > 0 && bDur > 0) ? (Math.min(rDur, bDur) / Math.max(rDur, bDur)) : 0;
    if (!isMultiDaySpan && bDur >= 28800 && !hasPartMarker && (rDur <= 0 || durRatio < 0.55)) {
      continue;
    }
    const topicMatched = broadcastMatchesTopic(b, topicTokens);
    if (explicitDates.size === 0) {
      const validDur = rDur > 0 && bDur > 0 && (durRatio >= 0.55 || (hasPartMarker && rDur >= bDur * 0.15 && rDur <= bDur * 1.15));
      if (!topicMatched || !validDur) continue;
    }
    let score = 0;
    if (hasExplicitDate) score += 100;
    if (explicitDates.has(b.date)) score += 10;
    if (diff === 0) score += 25;
    else if (diff <= 3) score += 18 - diff * 3;
    else if (diff <= 14) score += 8;
    if (durRatio >= 0.75) score += 15;
    if (topicMatched) score += 22;
    const bStartMs = Date.parse(String(b.startAt || ''));
    const bEndMs = Date.parse(String(b.endAt || '')) || (Number.isFinite(bStartMs) && bDur > 0 ? bStartMs + bDur * 1000 : NaN);
    const withinStartWindow = Number.isFinite(rStartMs) && Number.isFinite(bStartMs) && Math.abs(rStartMs - bStartMs) <= 2 * 3_600_000;
    const withinPubWindow = Number.isFinite(rPubMs) && (
      (Number.isFinite(bEndMs) && Math.abs(rPubMs - bEndMs) <= 2 * 3_600_000)
      || (Number.isFinite(bStartMs) && Math.abs(rPubMs - bStartMs) <= 2 * 3_600_000)
    );
    if (!hasExplicitDate && !withinStartWindow && !withinPubWindow && (diff > 1 || !hasPartMarker && durRatio < 0.95)) continue;
    if (withinStartWindow || withinPubWindow) score += 18;
    if (score >= 25) {
      candidates.push({ broadcast: b, score, explicitDate: hasExplicitDate });
    }
  }
  candidates.sort((a, b) => b.score - a.score || b.broadcast.date.localeCompare(a.broadcast.date));
  if (candidates.length > 1 && candidates[0].score === candidates[1].score) return null;
  return candidates[0] || null;
}

const RUNNER_BLOCK_BACKOFF_MS = 6 * 3_600_000;

function getYtDlpBlockedUntilMs(meta) {
  if (!meta || typeof meta !== 'object') return 0;
  const direct = Number(meta.ytDlpBlockedUntilMs || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  if (meta.blockedRoute === 'yt-dlp') {
    const legacy = Number(meta.runnerBlockedUntilMs || 0);
    return Number.isFinite(legacy) && legacy > 0 ? legacy : 0;
  }
  return 0;
}

function getPublicPlayerBlockedUntilMs(meta) {
  if (!meta || typeof meta !== 'object') return 0;
  const direct = Number(meta.publicPlayerBlockedUntilMs || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  if (meta.blockedRoute !== 'yt-dlp' && !meta.ytDlpBlockedUntilMs) {
    const legacy = Number(meta.runnerBlockedUntilMs || 0);
    return Number.isFinite(legacy) && legacy > 0 ? legacy : 0;
  }
  return 0;
}

export function isRunnerBlockedVttError(err) {
  const msg = `${err?.stderr || ''}\n${err?.message || ''}`;
  return /Sign in to confirm|HTTP Error 429|HTTP Error 403|429 Too Many Requests|confirm you'?re not a bot/i.test(msg);
}

// VODMatch sidecars stay inside the workspace's vtt-cache. Never guess a
// video from a title, or import arbitrary files from another application's workdir.
function captionOwner(name, directoryId) {
  const match = name.match(/^(.*?)(?:\.(ko(?:-orig|-kr)?))?\.(vtt|srt|json3|json)$/i);
  if (!match) return;
  // VODMatch writes <id>.native.ko.* or <id>.auto.ko.*.
  const kind = match[1].match(/\.(native|auto)$/i)?.[1]?.toLowerCase();
  const stem = match[1].replace(/\.(?:asr_segments|native|auto)$/i, '');
  const bracket = stem.match(/(?:^| )\[([\w-]{11})\]$/);
  const id = bracket?.[1] || (/^(?:[\w-]{11}|\d+)$/.test(stem) ? stem :
    stem.match(/^(\d+)_./)?.[1] || (/^(?:audio|subtitles|track)$/i.test(stem) ? directoryId : ''));
  if (!id || (directoryId && directoryId !== id)) return;
  return { id, priority: (kind === 'native' ? 8 : 0) + (match[2] ? 4 : 0) + (/^(?:vtt|srt)$/i.test(match[3]) ? 2 : 1) };
}

function jsonCaptions(text, id, sidecar) {
  const data = JSON.parse(text);
  if (sidecar && (data?.schema_version !== 'asr_segments.v1' || String(data.video_no) !== id)) return '';
  if ((data?.video_no != null && String(data.video_no) !== id) ||
      (data?.videoId != null && data.videoId !== id) ||
      (data?.video_id != null && data.video_id !== id)) return '';
  const events = data?.events;
  const rows = events ?? (Array.isArray(data) ? data : data?.cues ?? data?.segments ?? data?.items ?? data?.subtitles ?? data?.transcript);
  if (!Array.isArray(rows) || rows.length > 100000) return '';
  const clock = ms => [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
    .map(n => String(n).padStart(2,'0')).join(':') + '.' + String(ms % 1000).padStart(3,'0');
  const cues = ['WEBVTT'];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    let start, end, body;
    if (events) {
      if (!Array.isArray(row.segs) || !Number.isSafeInteger(row.tStartMs) || !Number.isSafeInteger(row.dDurationMs)) continue;
      start = row.tStartMs;
      end = start + row.dDurationMs;
      body = row.segs.map(s => typeof s?.utf8 === 'string' ? s.utf8 : '').join('');
    } else {
      const from = row.start_sec ?? row.start ?? row.from;
      const to = row.end_sec ?? row.end ?? row.to;
      const duration = row.duration_sec ?? row.duration;
      if (!Number.isFinite(from) || !(Number.isFinite(to) || (to == null && Number.isFinite(duration)))) continue;
      start = Math.round(from*1000);
      end = Math.round((to ?? from+duration)*1000);
      body = row.text ?? row.caption ?? row.line;
    }
    if (!(start >= 0 && end > start && end < 360000000) || typeof body !== 'string' || !body.trim()) continue;
    cues.push(clock(start)+' --> '+clock(end)+'\n'+body.replace(/\s+/g,' ').trim());
  }
  return cues.join('\n\n');
}

async function cachedCaptions(dir, file, id) {
  try {
    const folder = dirname(file);
    if (folder !== '.' && (folder !== id || !/^(?:\d+|[\w-]{11})$/.test(folder) ||
        !(await lstat(join(dir,folder))).isDirectory())) return '';
    if (captionOwner(basename(file),folder === '.' ? '' : folder)?.id !== id) return '';
    const path = join(dir,file);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 16*1024*1024) return '';
    const text = (await readFile(path,'utf8')).replace(/^\uFEFF/, '');
    return /\.json3?$/i.test(file) ? jsonCaptions(text,id,/\.asr_segments\.json$/i.test(file)) : text;
  } catch { return ''; }
}

export async function buildVttDirIndex(vttCacheDir, onlyId, { includeFragments = true } = {}) {
  await mkdir(vttCacheDir, { recursive: true });
  const index = new Map();
  const files = [];
  const collect = (entry, directoryId = '') => {
    if (!entry.isFile()) return;
    const source = captionOwner(entry.name, directoryId);
    if (source && (!onlyId || source.id === onlyId)) files.push({...source,file:join(directoryId,entry.name)});
  };
  for (const entry of await readdir(vttCacheDir, { withFileTypes: true })) {
    collect(entry);
    if (entry.isDirectory() && /^(?:\d+|[\w-]{11})$/.test(entry.name) && (!onlyId || onlyId === entry.name)) {
      const children = await readdir(join(vttCacheDir,entry.name),{withFileTypes:true}).catch(()=>[]);
      for (const child of children) collect(child,entry.name);
    }
  }
  files.sort((a,b) => b.priority-a.priority || a.file.localeCompare(b.file));
  const fragments = new Map();
  for (const {id,file} of files) {
    if (index.has(id)) continue;
    const text = await cachedCaptions(vttCacheDir,file,id);
    const count = parseVttCues(text).length;
    if (count >= MIN_COMPILATION_ALIGNED_CUES) index.set(id,file);
    else if (includeFragments && count && !fragments.has(id)) fragments.set(id,file);
  }
  for (const [id,file] of fragments) if (!index.has(id)) index.set(id,file);
  return index;
}

export async function fetchVideoVttText(videoId, {
  workspaceDir,
  vttCacheDir,
  ytDlpBin = '',
  execFileFn = defaultExecFile,
  vttByVideoId = null,
  vttIndex = null,
  fetchBudget = null,
  metadataOnly = false,
  throwOnBlock = false,
} = {}) {
  if (vttByVideoId && vttByVideoId[videoId] !== undefined) {
    return metadataOnly ? '' : String(vttByVideoId[videoId] || '');
  }
  const cachedFile = (vttIndex || await buildVttDirIndex(vttCacheDir, videoId)).get(videoId);
  if (cachedFile) return metadataOnly ? '' : cachedCaptions(vttCacheDir, cachedFile, videoId);
  if (!ytDlpBin) return '';
  if (fetchBudget && fetchBudget.remaining <= 0) return '';
  if (fetchBudget) fetchBudget.remaining -= 1;
  const template = join(vttCacheDir, '%(id)s.%(ext)s');
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  try {
    await execFileFn(ytDlpBin, [...SAFE_YTDLP_SUB_ARGS, '-o', template, url], { timeout: 60_000 });
  } catch (err) {
    if (throwOnBlock && isRunnerBlockedVttError(err)) {
      throw err;
    }
    return '';
  }
  const downloaded = (await buildVttDirIndex(vttCacheDir, videoId, {includeFragments:false})).get(videoId);
  if (!downloaded) return '';
  vttIndex?.set(videoId, downloaded);
  return metadataOnly ? '' : cachedCaptions(vttCacheDir, downloaded, videoId);
}

const INCREMENTAL_RECENT_RETRY_MS = 3 * 3_600_000;
const INCREMENTAL_ARCHIVE_RETRY_MS = 72 * 3_600_000;

async function readVttAttemptLedger(vttCacheDir) {
  try {
    return JSON.parse(await readFile(join(vttCacheDir, '.vtt-attempts.json'), 'utf8'));
  } catch {
    return {};
  }
}

// Channel folders keep their own history. Only the provider deadline is
// shared between annual jobs for this OS user, never a channel or video ID.
async function sharedPause(cacheDir, nowMs, deadline = 0, filename = 'youtube-until-ms') {
  if (!cacheDir) return deadline;
  const file = join(cacheDir, filename);
  let saved;
  try {
    saved = Number(await readFile(file,'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const valid = t => Number.isSafeInteger(t) && t > nowMs && t <= 8640000000000000;
  if (valid(saved) && saved >= deadline) return saved;
  if (valid(deadline)) {
    await mkdir(cacheDir,{recursive:true,mode:0o700});
    const tmp = file + '.' + randomUUID();
    await writeFile(tmp, String(deadline), {flag:'wx',mode:0o600});
    await rename(tmp,file);
  }
  return deadline;
}

// Call under the user collection slot. Keep normal batch spacing separate from
// an actual refusal so a waiting process can distinguish a busy slot from a ban.
export async function reserveYoutubeBatch(cacheDir, nowMs) {
  const filename = 'youtube-auto-after-ms';
  if (await sharedPause(cacheDir, nowMs, 0, filename)) return false;
  await sharedPause(cacheDir, nowMs, nowMs + 30 * 60_000, filename);
  return true;
}

// The annual refresh and the caption-only command share the same pause.
// Reading the deadline must never extend it.
export async function youtubePauseUntil(stateDir, nowMs, denied = false, cacheDir, retryAfterMs = 0) {
  const backoff = Math.max(RUNNER_BLOCK_BACKOFF_MS,retryAfterMs);
  if (!stateDir) return sharedPause(cacheDir,nowMs,denied ? nowMs + backoff : 0);
  const dir = join(stateDir, 'vtt-cache');
  const ledger = await readVttAttemptLedger(dir);
  const until = Number(ledger?._meta?.runnerBlockedUntilMs);
  const local = Number.isSafeInteger(until) && until > nowMs ? until : 0;
  // Publish the longest known deadline first. Other workspaces must still
  // respect the refusal if the local attempt log cannot be updated.
  const runnerBlockedUntilMs = await sharedPause(cacheDir,nowMs,Math.max(local, denied ? nowMs + backoff : 0));
  if (denied && runnerBlockedUntilMs > local) {
    await writeVttAttemptLedger(dir, { ...ledger, _meta: { runnerBlockedUntilMs, blockedAtIso: new Date(nowMs).toISOString() } });
  }
  return runnerBlockedUntilMs;
}

async function writeVttAttemptLedger(vttCacheDir, ledger) {
  await mkdir(vttCacheDir, { recursive: true });
  const target = join(vttCacheDir, '.vtt-attempts.json');
  const tmp = `${target}.tmp`;
  await writeFile(tmp, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  await rename(tmp, target);
}

function shouldSkipIncrementalVttDownload(ledger, videoId, publishedOn, nowMs, sweepStartedAt) {
  const rec = ledger?.[videoId];
  if (!rec || !Number.isFinite(Number(rec.attemptedAtMs))) return false;
  // One annual sweep can outlast both cooldowns. Never requeue its first page
  // ahead of unseen videos. A provider refusal records only a shared deadline.
  if (Number.isSafeInteger(sweepStartedAt) && sweepStartedAt >= 0 && sweepStartedAt <= nowMs &&
      Number(rec.attemptedAtMs) >= sweepStartedAt) return true;
  if (rec.hasVtt !== false) return false;
  const pubMs = publishedOn && /^\d{4}-\d{2}-\d{2}$/.test(String(publishedOn))
    ? Date.parse(`${publishedOn}T00:00:00Z`)
    : NaN;
  const ageDays = Number.isFinite(pubMs) ? (nowMs - pubMs) / DAY_MS : 365;
  const transient = rec.status === 'unavailable' || rec.status === 'insufficient';
  const cooldownMs = transient || ageDays <= 7 ? INCREMENTAL_RECENT_RETRY_MS : INCREMENTAL_ARCHIVE_RETRY_MS;
  return (nowMs - Number(rec.attemptedAtMs)) < cooldownMs;
}

// Strict matching can verify a replay date without preserving the collector
// key. A same-day fallback only nominates a transcript, never a saved link.
function uniqueHistorySource(replay, date, broadcasts) {
  const seconds = replay.durationSeconds;
  if (replay.playbackStatus !== 'playable' || replay.meta.verifiedBroadcastDate !== date ||
      replay.meta.channelId !== replay.channelId || !replay.channelId || replay.publishedOn < date ||
      !Number.isSafeInteger(seconds) || seconds < 1800 || isOffStreamReplayTitle(replay.title) ||
      EXPLICIT_REPLAY_PART_RE.test(replay.title) || /합본|모음|총집편|편집본|하이라이트|몰아보기/u.test(replay.title)) return;
  const dates = extractTitleDateCandidates(replay.title, null);
  if (dates.length !== 1 || dates[0] !== date) return;

  // A longer competing session might contain a trimmed replay. Do not
  // break ties by nearest duration or the order the sessions were imported.
  const possible = broadcasts.filter(b => !replayExceedsSource(seconds, b.durationSeconds));
  if (possible.length !== 1) return;
  const [source] = possible;
  if (!source.publicHistory || toKstDate(source.startAt) !== date || source.durationSeconds >= 86400 ||
      !fitsContinuationDate(seconds, source.durationSeconds, replay.title)) return;

  const compact = text => String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const title = compact(replay.title);
  const mentioned = topic => topic.length >= 5 && /\p{L}/u.test(topic) &&
    topic !== 'justchatting' && title.includes(topic);
  const topics = source.categories.map(compact).filter(mentioned);
  if (!topics.length || broadcasts.some(other => other !== source && (
    other.categories.some(c => mentioned(compact(c))) || topics.some(topic => compact(other.title).includes(topic))
  ))) return;
  return source;
}

const CAPTION_PASSES = 4;

// Bracketed titles can name a game or a series. Treat them as whole names,
// not isolated words or substrings of a different edition.
function bracketedTopics(title) {
  const labels = [];
  for (const match of title.normalize('NFKC').matchAll(/\[([^\[\]]{2,80})\]|【([^【】]{2,80})】/gu)) {
    const text = (match[1] || match[2]).trim().toLowerCase();
    const key = text.replace(/\s+/gu, '');
    if (key.length < 2 || !/\p{L}/u.test(key) || GENERIC_REPLAY_TOKENS.has(key)) continue;
    const literal = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/gu, '\\s*');
    labels.push({key, phrase: new RegExp('(?<![\\p{L}\\p{N}])' + literal + '(?![\\p{L}\\p{N}])', 'iu')});
  }
  return labels;
}

// A same-day upload can come from an ongoing broadcast, but not a later one.
// Older imports sometimes represented a date without a time as UTC midnight.
function startsAfterUpload(edit, broadcast) {
  if (edit.publishedOn !== broadcast.date || broadcast.startApproximate) return false;
  const { publishedAt, publishedAtApproximate, isApproximate, publicationFromFeed } = edit.meta;
  if (publishedAtApproximate || isApproximate ||
      (!publicationFromFeed && /T00:00:00(?:\.0+)?(?:Z|\+00:00)$/i.test(publishedAt))) return false;
  const clock = /T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
  return clock.test(publishedAt) && clock.test(broadcast.startAt) &&
    toKstDate(publishedAt) === edit.publishedOn && toKstDate(broadcast.startAt) === broadcast.date &&
    Date.parse(publishedAt) < Date.parse(broadcast.startAt);
}

function categoryConflictFor(edit, compilationEdit) {
  const categories = Array.isArray(edit.meta?.categories)
    ? edit.meta.categories.map(c => String(c || '').trim()).filter(c => c && c !== 'talk' && c !== '소통')
    : [];
  return b => !compilationEdit && categories.length > 0 && Array.isArray(b?.categories) &&
    b.categories.length > 0 && !categories.some(c => b.categories.includes(c));
}

function formatShortCueSnippet(cues = [], startIdx = 0, endIdxExclusive = 0, maxChars = 160) {
  const parts = [];
  for (let idx = Math.max(0, startIdx); idx < Math.min(cues.length, endIdxExclusive); idx += 1) {
    const t = String(cues[idx]?.text || cues[idx]?.norm || '').trim();
    if (t) parts.push(t);
  }
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  return joined.length > maxChars ? joined.slice(0, maxChars - 1) + '…' : joined;
}

function extractDialogueContextForIntervals(editCues = [], sourceCues = [], intervals = []) {
  const findSpan = (cues, startSec, endSec, keyStart, keyEnd) => {
    let lo = -1;
    let hi = -1;
    for (let i = 0; i < cues.length; i += 1) {
      const c = cues[i];
      if (!c) continue;
      const cs = Number(c.startSec);
      const ce = Number(c.endSec);
      if (ce >= startSec - 1 && cs <= endSec + 1) {
        if (lo < 0) lo = i;
        hi = i;
      }
    }
    if (lo < 0) return { before: '', matched: '', after: '' };
    return {
      before: formatShortCueSnippet(cues, Math.max(0, lo - 2), lo, 120),
      matched: formatShortCueSnippet(cues, lo, hi + 1, 180),
      after: formatShortCueSnippet(cues, hi + 1, hi + 3, 120),
    };
  };
  const samples = [];
  for (const iv of (intervals || []).slice(0, 3)) {
    const ed = findSpan(editCues, iv.editStartSec, iv.editEndSec);
    const sr = findSpan(sourceCues, iv.sourceStartSec, iv.sourceEndSec);
    samples.push({
      editStartSec: iv.editStartSec,
      editEndSec: iv.editEndSec,
      sourceStartSec: iv.sourceStartSec,
      sourceEndSec: iv.sourceEndSec,
      editBeforeText: ed.before,
      editMatchedText: ed.matched,
      editAfterText: ed.after,
      sourceBeforeText: sr.before,
      sourceMatchedText: sr.matched,
      sourceAfterText: sr.after,
    });
  }
  const freqMap = new Map();
  for (const c of editCues || []) {
    if (c?.norm && c.norm.length >= 6) freqMap.set(c.norm, (freqMap.get(c.norm) || 0) + 1);
  }
  const repeatedCueSignal = samples.some((s) => {
    const n = String(s.editMatchedText || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    return n.length >= 8 && [...freqMap.entries()].some(([k, cnt]) => cnt >= 2 && n.includes(k));
  });
  return { samples, repeatedCueSignal };
}

function classifyMatchedSourceAttribution({
  match,
  editCues = [],
  sourceCues = [],
  editDurationSeconds = 0,
  candidateRole = 'candidate',
  hasPendingPrimary = false,
  hostHint = null,
} = {}) {
  const sortedIvs = (match?.intervals || [])
    .slice()
    .sort((a, b) => a.editStartSec - b.editStartSec || a.sourceStartSec - b.sourceStartSec);
  let alignedEditSec = 0;
  let sourceInversionCount = 0;
  for (let i = 0; i < sortedIvs.length; i += 1) {
    const iv = sortedIvs[i];
    alignedEditSec += Math.max(0, Number(iv.editEndSec || 0) - Number(iv.editStartSec || 0));
    if (i > 0 && Number(sortedIvs[i - 1].sourceStartSec || 0) - Number(iv.sourceStartSec || 0) > 300) {
      sourceInversionCount += 1;
    }
  }
  alignedEditSec = Number(alignedEditSec.toFixed(2));
  const dur = Number(editDurationSeconds || 0);
  const coverageRatio = dur > 0 ? Number((alignedEditSec / dur).toFixed(4)) : null;

  const isControlOrExcluded = candidateRole === 'comparison_control' || candidateRole === 'excluded';
  const isInsufficientWhilePrimaryPending = candidateRole === 'insufficient_evidence' && Boolean(
    hasPendingPrimary || hostHint?.nominatedBroadcastKeys?.length || hostHint?.nominatedReplayIds?.length,
  );
  const isInvertedFragment = sourceInversionCount > 0 && (
    alignedEditSec < 180 || (coverageRatio != null && coverageRatio < 0.05)
  );
  const isTinyLongformFragment = dur >= 3600 && alignedEditSec < 120 && coverageRatio != null && coverageRatio < 0.01;
  const intervalOnlyClip = Boolean(
    isControlOrExcluded
    || isInsufficientWhilePrimaryPending
    || isInvertedFragment
    || isTinyLongformFragment,
  );
  const { samples, repeatedCueSignal } = extractDialogueContextForIntervals(editCues, sourceCues, sortedIvs);
  return {
    intervalOnlyClip,
    intervalOnlyReason: isControlOrExcluded
      ? 'comparison_control_or_excluded_role'
      : (isInsufficientWhilePrimaryPending
          ? 'insufficient_candidate_while_primary_pending'
          : (isInvertedFragment
              ? 'non_monotonic_small_fragment'
              : (isTinyLongformFragment ? 'tiny_longform_fragment' : null))),
    alignedEditSec,
    editDurationSec: dur || null,
    coverageRatio,
    sourceOrderMonotonic: sourceInversionCount === 0,
    sourceInversionCount,
    repeatedCueSignal,
    samples,
  };
}

// A hint prioritizes acquisition only. Subtitle proof and ambiguity checks stay independent.
// 7-tier ranking:
// 1) Explicit source link / filming date in description
// 2) Host-LLM nominated replay IDs & broadcast keys
// 3) Linked replay title / episode / bracketed series label
// 4) Unique event / speech / cast / server / game clues
// 5) Explicit title date / broadcast-vs-edit date proximity
// 6) Category / recency fallback
export function captionCandidates(edit, replays, replayBroadcastMap, localOriginals, sourceList, {
  replayBroadcastsMap = null,
  hostHint = null,
} = {}) {
  const window = parseCompilationCalendarWindow(edit.title, edit.publishedOn);
  const conflicts = categoryConflictFor(edit, window.isCompilation);
  const normHint = normalizeHoldCandidateRoles(hostHint || {});
  const nomBroadcastKeys = normHint.nominatedBroadcastKeys;
  const nomBroadcastRank = new Map(nomBroadcastKeys.map((k, idx) => [k, idx]));
  const secBroadcastKeys = normHint.secondaryBroadcastKeys;
  const secBroadcastRank = new Map(secBroadcastKeys.map((k, idx) => [k, idx]));
  const ctrlBroadcastSet = new Set(normHint.comparisonControlBroadcastKeys);
  const exclBroadcastSet = new Set(normHint.excludedBroadcastKeys);
  const insuffBroadcastSet = new Set(normHint.insufficientBroadcastKeys);

  const nomReplayIds = normHint.nominatedReplayIds;
  const nomReplayRank = new Map(nomReplayIds.map((id, idx) => [id, idx]));
  const secReplayIds = normHint.secondaryReplayIds;
  const secReplayRank = new Map(secReplayIds.map((id, idx) => [id, idx]));
  const extractChzzkIds = (arr = []) => new Set(
    arr
      .map((x) => String(x || '').trim())
      .map((s) => (s.startsWith('chzzk:') ? s.slice(6) : (/^\d{4,}$/.test(s) ? s : '')))
      .filter(Boolean),
  );
  const ctrlChzzkVodSet = extractChzzkIds(normHint.comparisonControlIds);
  const exclChzzkVodSet = extractChzzkIds(normHint.excludedCandidateIds);
  const ctrlReplaySet = new Set(normHint.comparisonControlIds.filter((id) => VALID_YT_ID_RE.test(id)));
  const exclReplaySet = new Set(normHint.excludedCandidateIds.filter((id) => VALID_YT_ID_RE.test(id)));
  const insuffReplaySet = new Set(normHint.insufficientCandidateIds.filter((id) => VALID_YT_ID_RE.test(id)));

  const eligibleForEdit = (b, allowCategoryOverride = false) => {
    if (!b?.date) return false;
    if (exclBroadcastSet.has(b.broadcastKey) || (b.vodId && exclChzzkVodSet.has(b.vodId))) return false;
    const isPositiveOrControlB = nomBroadcastRank.has(b.broadcastKey) || secBroadcastRank.has(b.broadcastKey) || ctrlBroadcastSet.has(b.broadcastKey) || (b.vodId && ctrlChzzkVodSet.has(b.vodId));
    if (!isPositiveOrControlB && !allowCategoryOverride && conflicts(b)) return false;
    if (!b.isUndatedReplaySource && startsAfterUpload(edit, b)) return false;
    const lag = dateDiffDays(edit.publishedOn, b.date);
    const minLag = b.isUndatedReplaySource ? -7 : 0;
    return lag != null && lag >= minLag && lag <= EXTENDED_STAGE_LOOKBACK_DAYS &&
      (!window.isCompilation || !window.startDate || !window.endDate ||
       (b.date >= window.startDate && b.date <= window.endDate));
  };

  const hintClueText = [
    edit.title,
    edit.meta?.description || '',
    ...(Array.isArray(hostHint?.observedClues) ? hostHint.observedClues : []),
    hostHint?.matchingPoints || '',
  ].filter(Boolean).join(' ');
  const dates = extractTitleDateCandidates(edit.title, edit.publishedOn.slice(0, 4));
  const topics = extractReplayTopicTokens(hintClueText);
  const labels = bracketedTopics(edit.title);
  const statedDates = sourceList && !sourceList.invalid ? sourceList.dates : [];
  const sources = [];
  for (const replay of replays) {
    if (exclReplaySet.has(replay.videoId)) continue;
    const candBroadcasts = replayBroadcastsMap?.get(replay.videoId)
      || (replayBroadcastMap.get(replay.videoId) ? [replayBroadcastMap.get(replay.videoId)] : []);
    const isHostNomRep = nomReplayRank.has(replay.videoId) || secReplayRank.has(replay.videoId);
    const isHostCtrlRep = ctrlReplaySet.has(replay.videoId);
    const matchedBroadcasts = candBroadcasts.filter((b) => eligibleForEdit(b, isHostNomRep || isHostCtrlRep));
    if (!matchedBroadcasts.length) continue;

    // Pick highest-relevance eligible broadcast (primary nominated, secondary nominated, then most recent).
    const sortedMatched = matchedBroadcasts.slice().sort((a, b) => {
      const aRank = nomBroadcastRank.has(a.broadcastKey)
        ? nomBroadcastRank.get(a.broadcastKey)
        : (secBroadcastRank.has(a.broadcastKey) ? 100 + secBroadcastRank.get(a.broadcastKey) : Infinity);
      const bRank = nomBroadcastRank.has(b.broadcastKey)
        ? nomBroadcastRank.get(b.broadcastKey)
        : (secBroadcastRank.has(b.broadcastKey) ? 100 + secBroadcastRank.get(b.broadcastKey) : Infinity);
      return (aRank - bRank) || String(b.date).localeCompare(String(a.date));
    });
    const bestB = sortedMatched[0];
    const direct = Boolean(sourceList && !sourceList.invalid &&
      (sourceList.youtube.has(replay.videoId) || matchedBroadcasts.some((b) => sourceList.ids.has(b.vodId))));
    const stated = matchedBroadcasts.some((b) => statedDates.some((date) => date >= b.date && date <= lastBroadcastDay(b.endAt, b.date)));
    const repIdx = nomReplayRank.has(replay.videoId) ? nomReplayRank.get(replay.videoId) : Infinity;
    const secRepIdx = secReplayRank.has(replay.videoId) ? secReplayRank.get(replay.videoId) : Infinity;
    const minBkIdx = sortedMatched.reduce((best, b) => Math.min(best, nomBroadcastRank.has(b.broadcastKey) ? nomBroadcastRank.get(b.broadcastKey) : Infinity), Infinity);
    const minSecBkIdx = sortedMatched.reduce((best, b) => Math.min(best, secBroadcastRank.has(b.broadcastKey) ? secBroadcastRank.get(b.broadcastKey) : Infinity), Infinity);
    const allMatchedAreControl = isHostCtrlRep || sortedMatched.every((b) =>
      ctrlBroadcastSet.has(b.broadcastKey) || (b.vodId && ctrlChzzkVodSet.has(b.vodId)),
    );
    const hasInsuff = insuffReplaySet.has(replay.videoId) || sortedMatched.some((b) => insuffBroadcastSet.has(b.broadcastKey));
    const isPrimaryNom = repIdx < Infinity || minBkIdx < Infinity;
    const isSecondaryNom = !isPrimaryNom && (secRepIdx < Infinity || minSecBkIdx < Infinity);
    const directLinkConflict = Boolean(direct && allMatchedAreControl);
    // Precedence: excluded > comparison_control > primary/direct > secondary > insufficient_evidence > candidate
    const candidateRole = allMatchedAreControl
      ? 'comparison_control'
      : (direct
          ? 'primary'
          : (isPrimaryNom
              ? 'primary'
              : (isSecondaryNom ? 'secondary' : (hasInsuff ? 'insufficient_evidence' : 'candidate'))));
    const isNominated = Boolean(candidateRole === 'primary' || candidateRole === 'secondary');

    const category = labels.some((label) => matchedBroadcasts.some((b) => b.categories.some((name) =>
      name.normalize('NFKC').toLowerCase().replace(/\s+/gu, '') === label.key)));
    const titleMatch = !category && labels.some(({ phrase }) =>
      matchedBroadcasts.some((b) => [b.title, ...b.changeTitles, replay.title].some((text) => phrase.test(String(text || '').normalize('NFKC')))));
    const clueHit = matchedBroadcasts.some((b) => broadcastMatchesTopic(b, topics)) || broadcastMatchesTopic(replay, topics);
    const titleDateHit = matchedBroadcasts.some((b) => dates.includes(b.date));
    const dayLag = dateDiffDays(edit.publishedOn, bestB.date);
    const recencyScore = (dayLag != null && dayLag >= 0 && dayLag <= 14) ? Math.max(1, Math.ceil((14 - dayLag) / 3)) : 0;

    let priority = 0;
    const basis = [];
    if (direct && !directLinkConflict) { priority += 160; basis.push('description_source_id'); }
    else if (directLinkConflict) { basis.push('direct_link_conflicts_with_host_control'); }
    if (stated && !allMatchedAreControl) { priority += 120; basis.push('description_stated_date'); }
    if (repIdx < Infinity) { priority += 110 - Math.min(20, repIdx * 2); basis.push('host_nominated_replay'); }
    else if (secRepIdx < Infinity) { priority += 85 - Math.min(15, secRepIdx * 2); basis.push('host_secondary_replay'); }
    if (minBkIdx < Infinity) { priority += 96 - Math.min(20, minBkIdx * 2); basis.push('host_nominated_broadcast'); }
    else if (minSecBkIdx < Infinity) { priority += 72 - Math.min(15, minSecBkIdx * 2); basis.push('host_secondary_broadcast'); }
    if (category) { priority += 48; basis.push('label_category'); }
    else if (titleMatch) { priority += 40; basis.push('replay_or_broadcast_title'); }
    if (titleDateHit) { priority += 40; basis.push('edit_title_date'); }
    if (clueHit) { priority += 12; basis.push('unique_clue_tokens'); }
    if (candidateRole === 'comparison_control') {
      priority = Math.max(1, Math.min(priority || 5, 10));
      basis.push('host_comparison_control');
    }
    priority += recencyScore;
    if (!priority && !conflicts(bestB)) priority = 1;

    sources.push({
      replay,
      priority,
      date: bestB.date,
      broadcastKeys: matchedBroadcasts.map((b) => b.broadcastKey),
      candidateRole,
      isNominated,
      ...(directLinkConflict ? { directLinkConflict: true } : {}),
      basis,
    });
  }
  sources.sort((a, b) => (Number(b.isNominated) - Number(a.isNominated)) || (b.priority - a.priority) || b.date.localeCompare(a.date));

  const selectedSources = [];
  const seenSrc = new Set();
  const lowPriorityCausalCap = edit.isShort ? 12 : 24;
  const maxLowPriorityLagDays = edit.isShort ? 21 : 35;
  for (const s of sources) {
    if (!s.isNominated && s.candidateRole !== 'comparison_control' && s.priority < 30) {
      const lag = dateDiffDays(edit.publishedOn, s.date);
      if (selectedSources.length >= lowPriorityCausalCap) continue;
      if (lag != null && lag > maxLowPriorityLagDays) continue;
    }
    if (s.isNominated && selectedSources.filter((x) => x.isNominated).length >= 12) continue;
    if (seenSrc.has(s.replay.videoId)) continue;
    seenSrc.add(s.replay.videoId);
    selectedSources.push(s);
  }
  const eligibleLocalOriginals = localOriginals.filter((b) =>
    !(b.vodId && exclChzzkVodSet.has(b.vodId))
    && eligibleForEdit(b, nomBroadcastRank.has(b.broadcastKey) || secBroadcastRank.has(b.broadcastKey) || ctrlBroadcastSet.has(b.broadcastKey) || (b.vodId && ctrlChzzkVodSet.has(b.vodId))),
  );
  const isLocalCtrl = (b) => ctrlBroadcastSet.has(b.broadcastKey) || (b.vodId && ctrlChzzkVodSet.has(b.vodId));
  const nominatedLocalIds = eligibleLocalOriginals
    .filter((b) => (nomBroadcastRank.has(b.broadcastKey) || secBroadcastRank.has(b.broadcastKey)) && !isLocalCtrl(b) && b.vodId)
    .map((b) => `chzzk:${b.vodId}`);
  const nominatedSourceIds = [...new Set([
    ...selectedSources.filter((s) => s.isNominated).map((s) => `youtube:${s.replay.videoId}`),
    ...nominatedLocalIds,
  ])];
  const comparisonControlSourceIds = [...new Set([
    ...selectedSources.filter((s) => s.candidateRole === 'comparison_control').map((s) => `youtube:${s.replay.videoId}`),
    ...eligibleLocalOriginals.filter((b) => isLocalCtrl(b) && b.vodId).map((b) => `chzzk:${b.vodId}`),
  ])];
  const coveredBroadcastKeys = new Set([
    ...selectedSources.flatMap((s) => s.broadcastKeys || []),
    ...eligibleLocalOriginals.map((b) => b.broadcastKey),
  ]);
  const nominatedBroadcastsWithoutSource = [...new Set([...nomBroadcastKeys, ...secBroadcastKeys])].filter((k) => !coveredBroadcastKeys.has(k));

  return {
    edit,
    sources: selectedSources,
    local: eligibleLocalOriginals.length > 0,
    nominatedBroadcastKeys: nomBroadcastKeys,
    secondaryBroadcastKeys: secBroadcastKeys,
    nominatedReplayIds: nomReplayIds,
    secondaryReplayIds: secReplayIds,
    comparisonControlBroadcastKeys: [...ctrlBroadcastSet],
    comparisonControlIds: normHint.comparisonControlIds,
    comparisonControlSourceIds,
    excludedBroadcastKeys: [...exclBroadcastSet],
    excludedCandidateIds: normHint.excludedCandidateIds,
    insufficientBroadcastKeys: [...insuffBroadcastSet],
    insufficientCandidateIds: normHint.insufficientCandidateIds,
    nominatedSourceIds,
    nominatedBroadcastsWithoutSource,
  };
}

export function shiftIsoDate(isoDate, deltaDays) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(isoDate || '');
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + Number(deltaDays || 0) * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Compute an honest VODMatch coverage & tool-availability summary for CLI/API/period UI.
 * Separates interval-verified edits, date-only confirmed edits, Tier-B inferred edits,
 * background pending items, adult-restricted unlinked items, and standalone exclusions.
 */
export function buildVodmatchHonestSummary(store, {
  from = null,
  end = null,
  runnerBlocked = false,
  ffmpegAvailable = null,
  ytDlpAvailable = null,
  includeShorts = true,
} = {}) {
  const db = store?.sqlite;
  if (!db) return null;
  const params = [];
  let whereDate = '';
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
    whereDate += ' AND (published_on IS NULL OR published_on >= ?)';
    params.push(from);
  }
  if (end && /^\d{4}-\d{2}-\d{2}$/.test(end)) {
    whereDate += ' AND (published_on IS NULL OR published_on <= ?)';
    params.push(end);
  }
  const rows = db.prepare(`
    SELECT video_id, title, video_kind, match_status, playback_status, metadata_json
    FROM dayline_archive_videos
    WHERE platform = 'youtube'
      AND video_kind IN ('youtube_edit', 'youtube_short')
      AND COALESCE(playback_status, '') <> 'withdrawn'
      AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
      ${whereDate}
  `).all(...params);
  const ivRows = db.prepare(`
    SELECT DISTINCT edit_video_id
    FROM dayline_vodmatch_intervals
    WHERE edit_platform = 'youtube' AND status = 'verified'
  `).all();
  const hasInterval = new Set(ivRows.map((r) => r.edit_video_id).filter(Boolean));

  let confirmedPreciseCount = 0;
  let confirmedBroadcastOnlyCount = 0;
  let inferredBroadcastCount = 0;
  let seriesAttributedCount = 0;
  let pendingBackgroundCount = 0;
  let adultRestrictedUnlinkedCount = 0;
  let standaloneExcludedCount = 0;
  let totalEvaluated = 0;

  let activityNames = [];
  try {
    activityNames = db.prepare(`SELECT title FROM dayline_activities WHERE withdrawn = 0`).all().map((a) => String(a.title || '').trim()).filter(Boolean);
  } catch { activityNames = []; }

  for (const r of rows) {
    let meta = {};
    try { meta = JSON.parse(r.metadata_json || '{}'); } catch { meta = {}; }
    const isShort = r.video_kind === 'youtube_short' || Boolean(meta.isShort);
    if (isShort && !includeShorts) continue;
    totalEvaluated += 1;
    const status = String(r.match_status || 'unmatched');
    const isLinked = ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'].includes(status);
    const isStandalone = Boolean(
      (meta.agentStandaloneLocked && !isLinked)
      || isStandaloneMusicOrOffstream(r.title || '', { activityNames }),
    );
    if (isStandalone && !isLinked) {
      standaloneExcludedCount += 1;
      continue;
    }
    if (hasInterval.has(r.video_id) && ['verified', 'verified_broadcast', 'multi_broadcast'].includes(status)) {
      confirmedPreciseCount += 1;
    } else if (['verified', 'verified_broadcast', 'multi_broadcast'].includes(status)) {
      confirmedBroadcastOnlyCount += 1;
    } else if (status === 'inferred') {
      inferredBroadcastCount += 1;
    } else if (meta.seriesAttributed === true && Array.isArray(meta.explicitActivityIds) && meta.explicitActivityIds.length > 0) {
      seriesAttributedCount += 1;
    } else if (meta.audioUnavailableReason === 'adult_vod_anonymous_audio_unavailable') {
      adultRestrictedUnlinkedCount += 1;
    } else if (r.playback_status === 'playable' && !meta.managerLocked) {
      pendingBackgroundCount += 1;
    }
  }

  const tools = {
    ffmpeg: ffmpegAvailable === null ? null : Boolean(ffmpegAvailable),
    ytDlp: ytDlpAvailable === null ? null : Boolean(ytDlpAvailable),
    vttCooldown: Boolean(runnerBlocked),
  };
  const parts = [
    `정밀 구간 확정 ${confirmedPreciseCount}편`,
    ...(confirmedBroadcastOnlyCount > 0 ? [`원방송 확정 ${confirmedBroadcastOnlyCount}편`] : []),
    `추정 원방송 ${inferredBroadcastCount}편`,
    ...(seriesAttributedCount > 0 ? [`시리즈 귀속 ${seriesAttributedCount}편`] : []),
    ...(standaloneExcludedCount > 0 ? [`단독 음원·비방송 ${standaloneExcludedCount}편`] : []),
    ...(pendingBackgroundCount > 0 ? [`${runnerBlocked ? '자막 제한·예산으로 백그라운드 대기' : '백그라운드 대기'} ${pendingBackgroundCount}편`] : []),
    ...(adultRestrictedUnlinkedCount > 0 ? [`19+ 익명 오디오 불가 ${adultRestrictedUnlinkedCount}편`] : []),
  ];
  if (tools.ffmpeg !== null || tools.ytDlp !== null) {
    const ff = tools.ffmpeg === null ? '?' : (tools.ffmpeg ? 'O' : 'X');
    const yd = tools.ytDlp === null ? '?' : (tools.ytDlp ? 'O' : 'X');
    parts.push(`도구(ffmpeg ${ff}·yt-dlp ${yd})`);
  }
  return {
    totalEvaluated,
    confirmedPreciseCount,
    confirmedBroadcastOnlyCount,
    inferredBroadcastCount,
    seriesAttributedCount,
    pendingBackgroundCount,
    adultRestrictedUnlinkedCount,
    standaloneExcludedCount,
    tools,
    summaryKo: parts.join(' · '),
  };
}

export function resolveEffectiveMaxAudioSources({
  maxAudioSources = 12,
  recapWindow = null,
  runnerBlocked = false,
  noSourceVtt = false,
} = {}) {
  const cap = Number(maxAudioSources);
  if (!(cap > 0)) return 0;
  if (recapWindow) {
    if (runnerBlocked) {
      return cap >= 8 ? Math.max(16, cap) : cap;
    }
    if (recapWindow.automatic) {
      return Math.min(4, cap);
    }
    if (noSourceVtt) {
      return cap >= 8 ? Math.max(16, cap) : cap;
    }
    return Math.min(16, cap);
  }
  if (runnerBlocked && cap >= 8) {
    return Math.max(16, cap);
  }
  return cap;
}

export function resolvePerEditAudioDownloadCap({
  isShort = false,
  hasDirectHint = false,
  topRankScore = 0,
  queueLength = 1,
  effMaxAudioSources = 16,
} = {}) {
  const budget = Math.max(1, Number(effMaxAudioSources) || 16);
  const qLen = Math.max(1, Number(queueLength) || 1);
  const crowded = qLen >= Math.max(4, Math.ceil(budget * 0.5));
  if (isShort) {
    return (hasDirectHint || topRankScore >= 45) && !crowded ? 2 : 1;
  }
  if (hasDirectHint) {
    return crowded ? 2 : Math.min(3, Math.max(2, Math.ceil(budget / 6)));
  }
  if (crowded) {
    return topRankScore >= 45 ? 2 : 1;
  }
  return Math.min(3, Math.max(2, Math.ceil(budget / 6)));
}

export async function runRecapCaptions(workspaceDir, {
  from, end, nowMs, rootDir, fetchFn, runner, toolsDir, resume = false, automatic = false, sweepStartedAt,
  includeReviewEdits = false, reviewedEditIds, hostHeldHintsByEditId = null, restrictedVideoIds = [], youtubeCacheDir,
  enableAudio = true, maxAudioSources = undefined, audioCacheDir = '', noToolDownloads = false, maxChzzkPrecacheMs = undefined,
} = {}) {
  const effMaxAudio = maxAudioSources === undefined ? (automatic ? 8 : 16) : maxAudioSources;
  const result = await runVodMatchVtt(workspaceDir, {
    rootDir, nowMs, fetch: fetchFn, enableAudio, maxAudioSources: effMaxAudio, audioCacheDir, maxChzzkPrecacheMs,
    recapWindow: { from, end, resume, automatic, sweepStartedAt, runner, toolsDir, includeReviewEdits, reviewedEditIds, hostHeldHintsByEditId, restrictedVideoIds, youtubeCacheDir, noToolDownloads, maxChzzkPrecacheMs },
    skipDownload: true, incremental: true,
  });
  const warnings = [];
  if (result.sourceChanged) warnings.push('자막을 대조하는 중에 기록이 변경되어 남은 연결을 보류했습니다.');
  if (result.runnerBlocked && fetchFn !== null) warnings.push('공개 자막 요청이 제한되어 추가 조회를 멈추고 오디오 대조 경로를 우선 사용합니다.');
  if (result.editsWithoutOriginal) warnings.push(`원방송과 대조할 수 있는 다시보기나 저장된 원본 자막이 없는 편집본이 ${result.editsWithoutOriginal}편입니다.`);
  if (result.editsAwaitingCaptions) warnings.push(`편집본 ${result.editsAwaitingCaptions}편의 자막 조회가 남았습니다. 다음 수집에서 저장된 자막을 재사용합니다.`);
  if (result.vodmatchSummary?.summaryKo) warnings.push(result.vodmatchSummary.summaryKo);
  if (result.editsEvaluated > result.alignedEdits) {
    warnings.push(`대조 대상 편집본 ${result.editsEvaluated}편 중 자막 확보 ${result.editsWithCaptions}편, 원본 자막 대조 ${result.editsWithSources}편, 자막으로 확정 ${result.alignedEdits}편입니다.`);
  }
  return { ...result, warnings };
}

export async function runVodMatchVtt(workspaceDir, {
  maxEdits = Infinity,
  maxReplays = Infinity,
  maxFetches = null,
  enableAudio = true,
  maxAudioSources = 12,
  audioCacheDir = '',
  maxChzzkPrecacheMs = undefined,
  months = 12,
  rootDir = undefined,
  nowMs = Date.now(),
  vttByVideoId = null,
  execFileFn = defaultExecFile,
  fetch = globalThis.fetch,
  skipDownload = false,
  recapWindow = null,
  skipReplayDownload = skipDownload,
  skipEditDownload = skipDownload,
  incremental = false,
  reverify = false,
  softFail = false,
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const nowIso = new Date(nowMs).toISOString();
  const lookbackMonths = Math.max(1, Number(months) || 12);
  const lookbackDays = lookbackMonths === 12 ? EXTENDED_STAGE_LOOKBACK_DAYS : Math.round(lookbackMonths * 30.5);
  const minDate = recapWindow?.from || new Date(nowMs + 9 * 3_600_000 - lookbackDays * DAY_MS).toISOString().slice(0, 10);
  const sourceMinDate = shiftIsoDate(minDate, -45);
  const attemptLedger = (incremental || !vttByVideoId) ? await readVttAttemptLedger(vttCacheDir) : {};
  let ledgerDirty = false;
  let ytDlpRunnerBlocked = getYtDlpBlockedUntilMs(attemptLedger?._meta) > nowMs;
  let publicPlayerBlocked = getPublicPlayerBlockedUntilMs(attemptLedger?._meta) > nowMs;
  let runnerBlocked = ytDlpRunnerBlocked;
  let activeBlockedUntilMs = getYtDlpBlockedUntilMs(attemptLedger?._meta);
  let consecutiveBlockErrors = 0;
  const fetchWithCooldown = async (
    videoId,
    publishedOn,
    ytDlpBinToUse,
    { vttIndex = null, fetchBudget = null, metadataOnly = false } = {},
  ) => {
    const useBin = (
      ytDlpRunnerBlocked
      || (incremental && shouldSkipIncrementalVttDownload(attemptLedger, videoId, publishedOn, nowMs))
    )
      ? ''
      : ytDlpBinToUse;
    let text = '';
    try {
      text = await fetchVideoVttText(videoId, {
        workspaceDir,
        vttCacheDir,
        ytDlpBin: useBin,
        execFileFn,
        vttByVideoId,
        vttIndex,
        fetchBudget,
        metadataOnly,
        throwOnBlock: true,
      });
      if (useBin) consecutiveBlockErrors = 0;
    } catch (err) {
      if (isRunnerBlockedVttError(err)) {
        consecutiveBlockErrors += 1;
        if (consecutiveBlockErrors >= 2) {
          ytDlpRunnerBlocked = true;
          runnerBlocked = true;
          const untilMs = nowMs + RUNNER_BLOCK_BACKOFF_MS;
          activeBlockedUntilMs = untilMs;
          attemptLedger._meta = {
            ...(attemptLedger._meta && typeof attemptLedger._meta === 'object' ? attemptLedger._meta : {}),
            runnerBlockedUntilMs: untilMs,
            ytDlpBlockedUntilMs: untilMs,
            blockedRoute: 'yt-dlp',
            blockedAtIso: nowIso,
            blockedReason: 'ytdlp_captions_restricted',
          };
          ledgerDirty = true;
        }
        return '';
      }
      text = '';
    }
    if (incremental && useBin && !vttByVideoId?.[videoId]) {
      const hasVtt = Boolean((vttIndex && vttIndex.has(videoId)) || String(text || '').trim());
      attemptLedger[videoId] = { attemptedAtMs: nowMs, hasVtt };
      ledgerDirty = true;
    }
    return text;
  };

  let ytDlpBin = '';
  if (!recapWindow && !vttByVideoId && (!skipReplayDownload || !skipEditDownload)) {
    try {
      const binRes = await ensureYtDlpBinary(workspaceDir, {
        provider: 'subtitle_vtt',
        execFileFn,
        fetch,
        nowMs,
      });
      ytDlpBin = binRes.binaryPath || '';
    } catch {
      ytDlpBin = '';
    }
  }

  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const startVersion = recapWindow && store.sqlite.prepare('PRAGMA data_version').get().data_version;
    let includeShorts = true;
    let youtubeVodChannelId = '';
    try {
      const cfgRaw = await readFile(paths.configPath, 'utf8');
      const cfg = JSON.parse(cfgRaw || '{}');
      if (cfg?.streamer?.includeShorts === false) includeShorts = false;
      youtubeVodChannelId = String(cfg?.streamer?.youtubeVodChannelId || '').trim();
    } catch {
      includeShorts = true;
      youtubeVodChannelId = '';
    }
    const [{ results: recordRows }, { results: videoRows }, { results: existingRelRows }, { results: existingIvVideoRows }, { results: chzzkVideoRows }, { results: obsRows }] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, category, details_json
         FROM broadcast_records WHERE local_date >= ? AND ended_ms <= ? ORDER BY local_date DESC`
      ).bind(sourceMinDate, nowMs).all(),
      store.DB.prepare(
        `SELECT platform, video_id, channel_id, title, published_on, metadata_json, video_kind, match_status, playback_status
         FROM dayline_archive_videos
         WHERE platform = 'youtube'
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND NOT (
             (published_on IS NULL OR published_on = '')
             AND COALESCE(json_extract(metadata_json, '$.watchEnrichPending'), 0) = 1
           )
           AND (published_on IS NULL OR published_on >= ?)
           AND (? IS NULL OR published_on <= ?)
         ORDER BY published_on DESC`
      ).bind(sourceMinDate, recapWindow?.end ?? null, recapWindow?.end ?? null).all(),
      store.DB.prepare(
        `SELECT video_id, local_date, relation, evidence FROM dayline_archive_relations WHERE platform = 'youtube'`
      ).all(),
      store.DB.prepare(
        `SELECT DISTINCT edit_video_id FROM dayline_vodmatch_intervals WHERE edit_platform = 'youtube' AND status = 'verified'`
      ).all(),
      store.DB.prepare(
        `SELECT video_id, playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'chzzk'`
      ).all(),
      store.DB.prepare(
        `SELECT video_id, MAX(COALESCE(view_count, 0)) AS view_count FROM dayline_video_observations WHERE platform = 'youtube' GROUP BY video_id`
      ).all(),
    ]);
    const hasVerifiedIntervalSet = new Set((existingIvVideoRows || []).map((r) => r.edit_video_id).filter(Boolean));
    const restrictedChzzkVodSet = new Set();
    for (const cv of chzzkVideoRows || []) {
      let cMeta = {};
      try { cMeta = JSON.parse(cv.metadata_json || '{}'); } catch { cMeta = {}; }
      if (cv.playback_status === 'restricted' || cMeta.adult === true || Number(cMeta.ageLimit || 0) > 0) {
        restrictedChzzkVodSet.add(String(cv.video_id));
      }
    }
    const videoViewCountMap = new Map();
    for (const o of obsRows || []) {
      if (o?.video_id) videoViewCountMap.set(String(o.video_id), Number(o.view_count || 0) || 0);
    }

    const broadcasts = (recordRows || []).map((r) => {
      let details = {};
      try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
      const sMs = Date.parse(r.start_at);
      const eMs = Date.parse(r.end_at);
      const vodId = String(details.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.record_id)) ? r.record_id : '') || '');
      const changeCats = Array.isArray(details.changes) ? details.changes.map((c) => c?.category).filter(Boolean) : [];
      const categories = [...new Set([r.category, ...changeCats].map((c) => String(c || '').trim()).filter((c) => c && c !== 'talk' && c !== '소통'))];
      return {
        recordId: String(r.record_id),
        protected: Boolean(details.withdrawn || details.managerLocked),
        publicHistory: r.source === 'collector' && details.historySource === 'chhez' &&
          details.broadcastId === 'record:collector:history_' + sMs && r.record_id === 'history_' + sMs &&
          !details.managerLocked && !details.withdrawn,
        broadcastKey: details.broadcastId || (vodId ? `chzzk:${vodId}` : `record:${r.source}:${r.record_id}`),
        vodId,
        adult: Boolean(details.adult === true || Number(details.ageLimit || 0) > 0 || (vodId && restrictedChzzkVodSet.has(vodId))),
        date: r.local_date,
        startAt: r.start_at,
        clockKnown: details.clockKnown !== false && details.startAtApproximate !== true,
        startApproximate: Boolean(details.startAtApproximate || details.isApproximate || details.clockKnown === false),
        endAt: r.end_at,
        durationSeconds: details.durationKnown === false ? 0 : ((Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) ? Math.round((eMs - sMs) / 1000) : 0),
        title: r.title || '',
        category: r.category || '',
        categories,
        changeTitles: recapWindow && details.historySource === 'chhez' && Array.isArray(details.changes)
          ? details.changes.filter(c => typeof c?.title === 'string' && Date.parse(c.at) >= sMs && Date.parse(c.at) < eMs)
              .map(c => c.title) : [],
      };
    });
    const eligibleBroadcasts = broadcasts.filter((b) => !isScheduleOrFragmentBroadcast(b)
      && (!recapWindow || b.date <= recapWindow.end));

    const relByVideo = new Map();
    for (const r of existingRelRows || []) {
      if (!relByVideo.has(r.video_id)) relByVideo.set(r.video_id, []);
      relByVideo.get(r.video_id).push(r);
    }

    const replays = [];
    const edits = [];
    for (const v of videoRows || []) {
      let meta = {};
      try { meta = JSON.parse(v.metadata_json || '{}'); } catch { meta = {}; }
      const item = {
        videoId: v.video_id,
        channelId: v.channel_id || '',
        title: v.title || '',
        publishedOn: v.published_on || meta.publishedOn || '',
        durationSeconds: meta.durationSeconds ?? null,
        videoKind: v.video_kind || (meta.isShort ? 'youtube_short' : 'youtube_edit'),
        matchStatus: v.match_status || 'unmatched',
        playbackStatus: v.playback_status,
        viewCount: videoViewCountMap.get(v.video_id) || Number(meta.viewCount || 0) || 0,
        meta,
      };
      if (item.videoKind === 'youtube_full_replay' || item.videoKind === 'full_replay') {
        replays.push(item);
      } else if (item.publishedOn && item.publishedOn < minDate) {
        // Only source replays are padded back to sourceMinDate (minDate - 45d); out-of-window edits stay untouched.
        continue;
      } else if (item.videoKind === 'youtube_edit' && !meta.isShort) {
        item.isShort = false;
        edits.push(item);
      } else if (includeShorts && (item.videoKind === 'youtube_short' || meta.isShort)) {
        item.isShort = true;
        edits.push(item);
      }
    }

    // Load effective Host-LLM hints early so both incremental delta detection and
    // candidate role routing (primary vs secondary vs comparison_control vs excluded) share one source.
    let effectiveHostHints = (recapWindow?.hostHeldHintsByEditId && typeof recapWindow.hostHeldHintsByEditId === 'object')
      ? recapWindow.hostHeldHintsByEditId
      : null;
    if (!effectiveHostHints && !vttByVideoId) {
      try {
        const receiptRaw = JSON.parse(await readFile(join(paths.stateDir, 'annual-review-receipt.json'), 'utf8'));
        const reviewedEdits = receiptRaw?.reviewedEdits && typeof receiptRaw.reviewedEdits === 'object' ? receiptRaw.reviewedEdits : {};
        const replayIdSetLocal = new Set(replays.map((r) => r.videoId));
        const built = {};
        for (const [eid, ent] of Object.entries(reviewedEdits)) {
          if (ent?.outcome !== 'held') continue;
          const audit = ent.reviewAudit && typeof ent.reviewAudit === 'object' ? ent.reviewAudit : {};
          built[eid] = buildHostHintFromAudit(eid, audit, ent, replayIdSetLocal);
        }
        if (Object.keys(built).length > 0) effectiveHostHints = built;
      } catch {
        // Optional receipt not present.
      }
    }

    // Keep fragments for transcript previews, but they cannot satisfy matching or
    // prevent the next acquisition from supplying a complete track.
    const vttIndex = !vttByVideoId ? await buildVttDirIndex(vttCacheDir, undefined, {includeFragments:false}) : null;
    const hasCachedVtt = (vid) => (vttByVideoId ? Boolean(vttByVideoId[vid]) : Boolean(vttIndex?.has(vid)));

    // Reconcile any previously auto-inferred VTT episode link that now conflicts with
    // Host-LLM comparison_control/excluded roles or structural interval_only_clip criteria.
    if (recapWindow && !reverify) {
      for (const edit of edits) {
        const { videoId, matchStatus, meta, durationSeconds } = edit;
        if (meta.managerLocked || meta.withdrawn || meta.agentStandaloneLocked || meta.verifiedBroadcastDate || meta.verifiedBroadcastDates?.length) {
          continue;
        }
        if (matchStatus !== 'inferred' || meta.matchProof !== 'vtt_8gram_replay_verified_session_inferred') continue;
        const hint = effectiveHostHints?.[videoId] || null;
        const ivRows = store.sqlite.prepare(
          `SELECT interval_id, broadcast_id, source_platform, source_video_id, edit_start_sec, edit_end_sec, source_start_sec, source_end_sec, attribution_tier, assembly_revision
             FROM dayline_vodmatch_intervals WHERE edit_platform = 'youtube' AND edit_video_id = ? AND status = 'verified'
             ORDER BY edit_start_sec, source_start_sec`,
        ).all(videoId);
        if (!ivRows.length) continue;
        const bySrc = new Map();
        for (const r of ivRows) {
          const sk = `${r.source_platform}:${r.source_video_id}`;
          if (!bySrc.has(sk)) bySrc.set(sk, []);
          bySrc.get(sk).push(r);
        }
        const ctrlSet = new Set([
          ...(hint?.comparisonControlIds || []).map((id) => (VALID_YT_ID_RE.test(id) ? `youtube:${id}` : id)),
          ...(hint?.comparisonControlBroadcastKeys || []),
          ...(hint?.excludedCandidateIds || []).map((id) => (VALID_YT_ID_RE.test(id) ? `youtube:${id}` : id)),
          ...(hint?.excludedBroadcastKeys || []),
        ]);
        const editCuesForCtx = hasCachedVtt(videoId)
          ? parseVttCues(await fetchVideoVttText(videoId, { workspaceDir, vttCacheDir, vttByVideoId, vttIndex }).catch(() => ''))
          : [];
        const srcClasses = [];
        for (const [sk, list] of bySrc.entries()) {
          const bId = list[0]?.broadcast_id || '';
          const role = (ctrlSet.has(sk) || (bId && ctrlSet.has(bId))) ? 'comparison_control' : 'candidate';
          const srcCuesForCtx = hasCachedVtt(list[0]?.source_video_id)
            ? parseVttCues(await fetchVideoVttText(list[0].source_video_id, { workspaceDir, vttCacheDir, vttByVideoId, vttIndex }).catch(() => ''))
            : [];
          const ev = classifyMatchedSourceAttribution({
            match: {
              intervals: list.map((iv) => ({
                editStartSec: iv.edit_start_sec,
                editEndSec: iv.edit_end_sec,
                sourceStartSec: iv.source_start_sec,
                sourceEndSec: iv.source_end_sec,
              })),
            },
            editCues: editCuesForCtx,
            sourceCues: srcCuesForCtx,
            editDurationSeconds: durationSeconds,
            candidateRole: role,
            hostHint: hint,
          });
          srcClasses.push({ sk, bId, list, ev, role });
        }
        if (srcClasses.length > 0 && srcClasses.every((x) => x.ev.intervalOnlyClip)) {
          await store.withTransaction(async () => {
            for (const x of srcClasses) {
              for (const iv of x.list) {
                await store.DB.prepare(
                  `UPDATE dayline_vodmatch_intervals SET attribution_tier = 'partial_interval_only', updated_at = ? WHERE interval_id = ?`,
                ).bind(nowIso, iv.interval_id).run();
              }
            }
            await store.DB.prepare(
              `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_edit' AND evidence LIKE '%replay_vtt_verified:%'`,
            ).bind(videoId).run();
            const nextMeta = { ...meta };
            delete nextMeta.broadcastDates;
            delete nextMeta.broadcastKeys;
            delete nextMeta.verifiedReplayVideoIds;
            nextMeta.matchStatus = 'unmatched';
            nextMeta.matchProof = 'vtt_interval_only_needs_episode_review';
            nextMeta.vodmatchIntervalOnly = true;
            await store.DB.prepare(
              `UPDATE dayline_archive_videos SET match_status = 'unmatched', metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`,
            ).bind(JSON.stringify(nextMeta), videoId).run();
            edit.matchStatus = 'unmatched';
            edit.meta = nextMeta;
          });
          relByVideo.set(
            videoId,
            (relByVideo.get(videoId) || []).filter((r) => !(r.relation === 'broadcast_edit' && String(r.evidence || '').includes('replay_vtt_verified:'))),
          );
          if (attemptLedger._comparisons?.[videoId]) {
            const oldComp = attemptLedger._comparisons[videoId];
            const nomBks = [...new Set([...(hint?.nominatedBroadcastKeys || []), ...(hint?.secondaryBroadcastKeys || [])])];
            const nomRepIds = [...new Set([...(hint?.nominatedReplayIds || []), ...(hint?.secondaryReplayIds || [])])];
            const nomSids = nomRepIds
              .map((id) => `youtube:${id}`)
              .filter((sid) => !ctrlSet.has(sid));
            const ctrlSids = (hint?.comparisonControlIds || []).map((id) => (VALID_YT_ID_RE.test(id) ? `youtube:${id}` : id));
            const prevCompared = new Set(Array.isArray(oldComp.comparedSourceIds) ? oldComp.comparedSourceIds : []);
            const nextNomSids = nomSids.length
              ? nomSids
              : (Array.isArray(oldComp.nominatedSourceIds) ? oldComp.nominatedSourceIds.filter((sid) => !ctrlSet.has(sid)) : []);
            const coveredRepBks = new Set();
            for (const bKey of nomBks) {
              for (const [vid, rList] of relByVideo.entries()) {
                if (rList.some((r) => r.relation === 'broadcast_replay' && String(r.evidence || '').includes(`target:${bKey}`))) {
                  if (!ctrlSet.has(`youtube:${vid}`)) {
                    coveredRepBks.add(bKey);
                    if (!nextNomSids.includes(`youtube:${vid}`)) nextNomSids.push(`youtube:${vid}`);
                  }
                }
              }
            }
            const nextWithoutSrc = nomBks.length
              ? nomBks.filter((k) => !coveredRepBks.has(k) && !ctrlSet.has(k))
              : (Array.isArray(oldComp.nominatedBroadcastsWithoutSource) ? oldComp.nominatedBroadcastsWithoutSource.filter((k) => !ctrlSet.has(k)) : []);
            attemptLedger._comparisons[videoId] = {
              ...oldComp,
              evaluatedAtMs: nowMs,
              ...(nomBks.length ? { nominatedBroadcastKeys: nomBks } : {}),
              nominatedSourceIds: nextNomSids,
              ...(ctrlSids.length ? { comparisonControlSourceIds: ctrlSids } : {}),
              nominatedBroadcastsWithoutSource: nextWithoutSrc,
              comparedNominatedSourceIds: nextNomSids.filter((sid) => prevCompared.has(sid)),
              pendingNominatedSourceIds: nextNomSids.filter((sid) => !prevCompared.has(sid)),
              outcome: 'interval_only_clip',
              sessionVerified: false,
              alignedIntervalEvidence: srcClasses.map((x) => ({
                sourceKey: x.sk,
                broadcastKey: x.bId || null,
                candidateRole: x.role,
                attributionTier: 'partial_interval_only',
                ...x.ev,
              })),
            };
            ledgerDirty = true;
          }
        }
      }
    }

    // Only recap checks ties across the entire window and rejects unverified replay pairs.
    // A chapter guess is replaceable there, never a review, lock or existing alignment.
    const protectedCuration = key => store.sqlite.prepare(
      "SELECT 1 FROM dayline_curations WHERE broadcast_key=? AND (manager_locked=1 OR withdrawn=1 OR curation_source='manager')"
    ).get(key);
    // Revisit only our own automatic subtitle links when the edit is longer
    // than all linked streams put together, or when incremental nominated sources arrive.
    const partials = new Map();
    const allowOnlineCaptionScan = Boolean(recapWindow && typeof fetch === 'function' && !skipReplayDownload);
    const resolvedReplayIdsByBk = new Map();
    for (const [vid, rList] of relByVideo.entries()) {
      for (const r of rList) {
        if (r.relation !== 'broadcast_replay') continue;
        for (const m of String(r.evidence || '').matchAll(/(?:^|\s)target:(\S+)/g)) {
          const bk = m[1];
          if (!resolvedReplayIdsByBk.has(bk)) resolvedReplayIdsByBk.set(bk, []);
          resolvedReplayIdsByBk.get(bk).push(vid);
        }
      }
    }
    function canExtend(edit, links) {
      const {meta,videoId,durationSeconds,matchStatus} = edit;
      if (!recapWindow || meta.managerLocked || meta.withdrawn || meta.agentStandaloneLocked ||
          meta.verifiedIntervals?.length || meta.verifiedBroadcastDate || meta.verifiedBroadcastDates?.length ||
          meta.videoId !== videoId || edit.playbackStatus !== 'playable') return false;

      if (['verified_broadcast','multi_broadcast'].includes(matchStatus) &&
          meta.matchProof === 'vtt_8gram_offset_shortlist' && meta.matchStatus === matchStatus && durationSeconds > 0) {
        const prior = links.filter(l => l.relation !== 'upload');
        if (prior.length && prior.length === meta.broadcastDates?.length &&
            !prior.some(l => l.relation !== 'broadcast_edit' || !meta.broadcastDates.includes(l.local_date))) {
          const rows = store.sqlite.prepare(`SELECT interval_id,broadcast_id,source_platform,source_video_id,edit_start_sec,edit_end_sec,source_start_sec,source_end_sec,
            source_id,assembly_job_id,assembly_revision,attribution_tier,status FROM dayline_vodmatch_intervals
            WHERE edit_platform='youtube' AND edit_video_id=?`).all(videoId);
          const keys = new Set(rows.map(i => i.broadcast_id));
          if (keys.size === prior.length && !rows.some(i => i.status !== 'verified' || i.source_id !== 'vtt-align' ||
              i.assembly_job_id !== 'cva-dayline-vtt') &&
              (!meta.broadcastKeys?.length || (keys.size === meta.broadcastKeys.length && !meta.broadcastKeys.some(k => !keys.has(k))))) {
            let total = 0;
            let okAll = true;
            for (const key of keys) {
              const b = eligibleBroadcasts.find(b => b.broadcastKey === key);
              if (!b?.durationSeconds || b.protected || protectedCuration(key) ||
                  !prior.some(l => l.local_date === b.date && l.evidence?.startsWith('target:'+key+' Cue-aligned transcript verified ('))) {
                okAll = false;
                break;
              }
              total += b.durationSeconds;
            }
            if (okAll && replayExceedsSource(durationSeconds,total)) {
              partials.set(videoId, {mode:'full_verify_extend', rows, keys, priorComp: null, previousComparedSet: new Set()});
              return true;
            }
          }
        }
      }

      const compEntry = attemptLedger?._comparisons?.[videoId] || null;
      const hostHint = effectiveHostHints?.[videoId] || null;
      const nomBks = [
        ...(hostHint?.nominatedBroadcastKeys || []),
        ...(hostHint?.secondaryBroadcastKeys || []),
        ...(Array.isArray(compEntry?.nominatedBroadcastKeys) ? compEntry.nominatedBroadcastKeys : []),
        ...(Array.isArray(compEntry?.nominatedBroadcastsWithoutSource) ? compEntry.nominatedBroadcastsWithoutSource : []),
      ];
      const resolvedBroadcastReplayIds = [...new Set(nomBks.flatMap((bk) => resolvedReplayIdsByBk.get(bk) || []))];
      const delta = hasIncrementalVttDelta({
        editId: videoId,
        meta,
        compEntry,
        hostHint,
        resolvedBroadcastReplayIds,
        vttIndex,
        allowOnlineFetch: allowOnlineCaptionScan,
        attemptLedger,
        nowMs,
        hasEpisodeRelation: links.some((l) => l.relation === 'broadcast_edit'),
        isManagerProtected: Boolean(meta.managerLocked || meta.withdrawn || isLockedNonStreamEdit(meta, edit.title)),
      });
      if (!delta.needed) return false;
      const rows = store.sqlite.prepare(`SELECT interval_id,broadcast_id,source_platform,source_video_id,edit_start_sec,edit_end_sec,source_start_sec,source_end_sec,
        source_id,assembly_job_id,assembly_revision,attribution_tier,status FROM dayline_vodmatch_intervals
        WHERE edit_platform='youtube' AND edit_video_id=? AND status='verified'`).all(videoId);
      const keys = new Set(rows.filter((i) => i.attribution_tier !== 'partial_interval_only' && i.attribution_tier !== 'interval_only_clip').map((i) => i.broadcast_id));
      if ([...keys].some((k) => protectedCuration(k))) return false;
      const previousComparedSet = new Set(Array.isArray(compEntry?.comparedSourceIds) ? compEntry.comparedSourceIds : []);
      partials.set(videoId, {
        mode: 'incremental_vtt',
        rows,
        keys,
        priorComp: compEntry,
        previousComparedSet,
        promotedSourceSet: new Set(delta.promotedSourceIds || []),
      });
      return true;
    }
    const chapterLinks = new Map();
    const targetedEditDatesMap = new Map();
    const unmatchedEditsPool = edits
      .filter(e => !recapWindow?.reviewedEditIds || recapWindow.reviewedEditIds.has(e.videoId))
      .filter(e => !e.meta.managerLocked && !e.meta.withdrawn && (reverify || !isLockedNonStreamEdit(e.meta, e.title)))
      .filter(edit => {
        const {videoId,matchStatus,meta,playbackStatus} = edit;
        const links = relByVideo.get(videoId) || [];
        if (canExtend(edit,links)) return true;
        if (meta.vodmatchIntervalOnly && attemptLedger?._comparisons?.[videoId] && !reverify) {
          return false;
        }
        // Allow already-linked non-short edits that lack verified intervals to acquire exact timestamps
        // via targeted local alignment without altering their broadcast attribution.
        if (
          !edit.isShort
          && !hasVerifiedIntervalSet.has(videoId)
          && ['verified_broadcast', 'date_only', 'multi_broadcast', 'inferred'].includes(matchStatus)
          && playbackStatus === 'playable'
        ) {
          const linkedDates = [...new Set([
            ...links.filter((r) => r.relation === 'broadcast_edit').map((r) => r.local_date),
            ...(Array.isArray(meta.broadcastDates) ? meta.broadcastDates : []),
          ].filter(Boolean))];
          if (linkedDates.length > 0 && linkedDates.length <= 4) {
            targetedEditDatesMap.set(videoId, new Set(linkedDates));
            return true;
          }
        }
        if (matchStatus !== 'inferred') {
          if (matchStatus === 'held' && recapWindow?.reviewedEditIds?.has(videoId)) return true;
          return !['verified', 'verified_broadcast', 'multi_broadcast', 'held'].includes(matchStatus) &&
            !links.some(r => r.relation === 'broadcast_edit');
        }
        // Keep Tier-B inferred Shorts and adult-VOD edits eligible for upgrade to verified VTT/audio matches.
        if (['short_unique_window_inferred', 'adult_vod_clue_inferred'].includes(String(meta.matchProof || ''))) {
          return playbackStatus === 'playable' && !meta.agentStandaloneLocked;
        }
        if (!recapWindow || playbackStatus !== 'playable' || meta.agentStandaloneLocked || meta.matchProof !== 'chapter_context' ||
            meta.videoId !== videoId || meta.matchStatus !== matchStatus || meta.verifiedIntervals?.length ||
            meta.verifiedBroadcastDate || meta.verifiedBroadcastDates?.length ||
            !Array.isArray(meta.broadcastDates) || meta.broadcastDates.length !== 1 ||
            !Array.isArray(meta.broadcastKeys) || meta.broadcastKeys.length !== 1 ||
            !/^chzzk:[1-9]\d*$/.test(meta.broadcastKeys[0])) return false;
        const [link, other] = links.filter(r => r.relation !== 'upload');
        if (other || link?.relation !== 'broadcast_edit' || link.local_date !== meta.broadcastDates[0] ||
            link.evidence !== 'strict_vodmatch_lite:chapter_context target:' + meta.broadcastKeys[0] ||
            store.sqlite.prepare("SELECT 1 FROM dayline_vodmatch_intervals WHERE edit_platform='youtube' AND edit_video_id=?").get(videoId)) return false;
        const sources = eligibleBroadcasts.filter(b => b.broadcastKey === meta.broadcastKeys[0]);
        if (sources.length !== 1 || sources[0].protected || sources[0].date !== link.local_date ||
            protectedCuration(sources[0].broadcastKey)) return false;
        chapterLinks.set(videoId, link);
        return true;
      });
    const topViewedLongIds = new Set(
      unmatchedEditsPool
        .filter((e) => !e.isShort && Number(e.viewCount || 0) > 0)
        .slice()
        .sort((a, b) => (Number(b.viewCount || 0) - Number(a.viewCount || 0)) || String(b.publishedOn || '').localeCompare(String(a.publishedOn || '')))
        .slice(0, 24)
        .map((e) => e.videoId),
    );
    const sortByTargetedAndDate = (a, b) => {
      const aTargeted = targetedEditDatesMap.has(a.videoId) ? 1 : 0;
      const bTargeted = targetedEditDatesMap.has(b.videoId) ? 1 : 0;
      if (aTargeted !== bTargeted) return bTargeted - aTargeted;
      const aTop = topViewedLongIds.has(a.videoId) ? 1 : 0;
      const bTop = topViewedLongIds.has(b.videoId) ? 1 : 0;
      if (aTop !== bTop) return bTop - aTop;
      if (aTop && bTop) {
        const vDiff = Number(b.viewCount || 0) - Number(a.viewCount || 0);
        if (vDiff) return vDiff;
      }
      return String(b.publishedOn || '').localeCompare(String(a.publishedOn || ''));
    };
    const rawUnmatchedLong = unmatchedEditsPool.filter((e) => !e.isShort).sort(sortByTargetedAndDate);
    const rawUnmatchedShort = unmatchedEditsPool.filter((e) => e.isShort).sort(sortByTargetedAndDate);
    const interleavedEdits = [];
    let li = 0;
    let si = 0;
    while (li < rawUnmatchedLong.length || si < rawUnmatchedShort.length) {
      for (let k = 0; k < 4 && li < rawUnmatchedLong.length; k += 1) interleavedEdits.push(rawUnmatchedLong[li++]);
      if (si < rawUnmatchedShort.length) interleavedEdits.push(rawUnmatchedShort[si++]);
    }
    const unmatchedEdits = interleavedEdits
      .slice(0, Number.isFinite(Number(maxEdits)) ? Math.max(0, Number(maxEdits)) : interleavedEdits.length);

    const captionTargetIds = unmatchedEdits.map((e) => e.videoId);
    const captionTargetSet = new Set(captionTargetIds);
    const captionRequestedSet = new Set();
    const captionNewlyLinkedSet = new Set();
    const pairedReplayIdSet = new Set();
    const compilationWindows = unmatchedEdits
      .map((e) => parseCompilationCalendarWindow(e.title, e.publishedOn))
      .filter((w) => w.isCompilation && w.startDate && w.endDate);
    const inCompilationWindow = (dateStr) => Boolean(dateStr && compilationWindows.some((w) => dateStr >= w.startDate && dateStr <= w.endDate));
    const orderedReplays = (!recapWindow && compilationWindows.length && Number.isFinite(Number(maxReplays)))
      ? [
          ...replays.filter((rep) => {
            const paired = pairReplayToBroadcast(rep, broadcasts);
            return inCompilationWindow(paired?.broadcast?.date || '');
          }),
          ...replays.filter((rep) => {
            const paired = pairReplayToBroadcast(rep, broadcasts);
            return !inCompilationWindow(paired?.broadcast?.date || '');
          }),
        ]
      : replays;

    // 1. Pair replay videos against broadcast_records.
    // Separate Tier 1 (comparison candidate eligibility) from Tier 3 (replay<->session verification):
    // Grounded Host-LLM `inferred` replays MUST enter replayBroadcastMap as VTT comparison candidates
    // without promoting rep.matchStatus to verified.
    const replayBroadcastMap = new Map();
    const replayBroadcastsMap = new Map();
    const replayAttributionTierMap = new Map();
    let replayChannel;
    let pairedReplays = 0;
    const boundedReplays = orderedReplays;
    const resolveTargetBroadcasts = (rels) => {
      const targetKeys = [];
      for (const rel of rels) {
        for (const m of String(rel?.evidence || '').matchAll(/(?:^|\s)target:(\S+)/g)) {
          if (m[1]) targetKeys.push(m[1]);
        }
      }
      if (!targetKeys.length) return [];
      const keySet = new Set(targetKeys);
      return eligibleBroadcasts.filter((b) => keySet.has(b.broadcastKey));
    };
    const isWeakAutoReplayEvidence = (evidence) => /vtt_replay_window_pair|topic_duration_replay_pair/i.test(String(evidence || ''));

    for (const rep of boundedReplays) {
      if (rep.matchStatus === 'held' || rep.meta.managerLocked || rep.meta.withdrawn || (!reverify && rep.meta.agentStandaloneLocked)) continue;
      const allRepRels = relByVideo.get(rep.videoId) || [];
      const existingRels = allRepRels.filter((r) => r.relation === 'broadcast_replay');
      const existingDate = existingRels[0]?.local_date || '';
      const session = recordingSession(rep, broadcasts);
      const targetMatches = resolveTargetBroadcasts(existingRels);
      const isInferredReplay = rep.matchStatus === 'inferred';

      if (recapWindow) {
        if (!existingRels.length) continue;
        if (existingRels.every((r) => isWeakAutoReplayEvidence(r.evidence))) continue;

        if (isInferredReplay) {
          // Grounded Host-LLM / explicit inferred replays remain `inferred` (Tier 3),
          // but participate in Tier 1 Edit<->Replay VTT acquisition and alignment.
          let candidateBroadcasts = targetMatches.length ? targetMatches : [];
          if (!candidateBroadcasts.length && existingDate) {
            const origins = broadcasts.filter((b) => b.date === existingDate && (!session || b === session));
            candidateBroadcasts = origins.filter((b) => eligibleBroadcasts.includes(b));
          }
          if (!candidateBroadcasts.length) continue;
          replayBroadcastMap.set(rep.videoId, candidateBroadcasts[0]);
          replayBroadcastsMap.set(rep.videoId, candidateBroadcasts);
          const isSyntheticReplayBroadcast = candidateBroadcasts.length === 1 &&
            candidateBroadcasts[0].broadcastKey === `record:youtube_replay:${rep.videoId}` &&
            candidateBroadcasts[0].clockKnown === true;
          replayAttributionTierMap.set(rep.videoId, isSyntheticReplayBroadcast ? 'verified_session' : 'inferred_session');
          continue;
        }

        if (session === null || existingRels.length > 1) continue;
        if (rep.meta.matchProof === 'public_history_replay_clock') continue;
        if (!['verified', 'verified_broadcast'].includes(rep.matchStatus)) continue;
        const target = existingRels[0]?.evidence?.match(/(?:^|\s)target:(\S+)/)?.[1];
        const origins = existingDate ? broadcasts.filter(b => b.date === existingDate &&
          (!target || b.broadcastKey === target) && (!session || b === session)) : [];
        const evidence = existingRels[0].evidence || '';
        const matches = origins.filter(b => eligibleBroadcasts.includes(b));
        if (matches.length === 1) {
          replayBroadcastMap.set(rep.videoId, matches[0]);
          replayBroadcastsMap.set(rep.videoId, matches);
          replayAttributionTierMap.set(rep.videoId, matches[0].clockKnown !== false ? 'verified_session' : 'inferred_session');
        } else if (matches.length > 1 && evidence === 'strict_vodmatch_lite:explicit_stated_date') {
          const source = uniqueHistorySource(rep, existingDate, broadcasts.filter(b => b.date === existingDate));
          if (!source || !matches.includes(source)) continue;
          if (replayChannel === undefined) {
            try { replayChannel = JSON.parse(await readFile(paths.configPath, 'utf8')).streamer?.youtubeVodChannelId || ''; }
            catch (error) {
              if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
              replayChannel = '';
            }
          }
          if (rep.channelId !== replayChannel || protectedCuration(source.broadcastKey)) continue;
          replayBroadcastMap.set(rep.videoId, source);
          replayBroadcastsMap.set(rep.videoId, [source]);
          replayAttributionTierMap.set(rep.videoId, source.clockKnown !== false ? 'verified_session' : 'inferred_session');
        }
        continue;
      }

      if (isInferredReplay) {
        if (existingRels.length && !existingRels.every((r) => isWeakAutoReplayEvidence(r.evidence))) {
          let candidateBroadcasts = targetMatches.length ? targetMatches : [];
          if (!candidateBroadcasts.length && existingDate) {
            candidateBroadcasts = broadcasts.filter((b) => b.date === existingDate && (!session || b === session) && eligibleBroadcasts.includes(b));
          }
          if (candidateBroadcasts.length) {
            replayBroadcastMap.set(rep.videoId, candidateBroadcasts[0]);
            replayBroadcastsMap.set(rep.videoId, candidateBroadcasts);
            replayAttributionTierMap.set(rep.videoId, 'inferred_session');
          }
        }
        continue;
      }

      if (rep.meta.matchProof === 'public_history_replay_clock') continue;
      if (session === null || existingRels.length > 1) continue;
      const target = existingRels[0]?.evidence?.match(/(?:^|\s)target:(\S+)/)?.[1];
      const origins = existingDate ? broadcasts.filter(b => b.date === existingDate &&
        (!target || b.broadcastKey === target) && (!session || b === session)) : [];
      const existingOrigin = origins.length === 1 ? origins[0] : null;
      const isProtectedReplay = rep.matchStatus === 'held'
        || existingRels.some((r) => /llm_assist:|agent_curated|manager/i.test(String(r.evidence || '')));
      const isAutoTitlePairOnly = !isProtectedReplay
        && existingRels.length > 0
        && existingRels.every((r) => /vtt_replay_window_pair|vtt_replay_date_title/i.test(String(r.evidence || '')));
      const freshMatch = pairReplayToBroadcast(rep, broadcasts);
      if (isAutoTitlePairOnly) {
        const nextDate = freshMatch?.broadcast?.date || '';
        const shouldReplace = nextDate && nextDate !== existingDate;
        const isWindowPairOnly = existingRels.every((r) => r.evidence === 'vtt_replay_window_pair');
        if (!freshMatch || !nextDate) {
          if (isWindowPairOnly) {
            await store.withTransaction(async () => {
              await store.DB.prepare(`
                DELETE FROM dayline_archive_relations
                WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_replay' AND evidence = 'vtt_replay_window_pair'
              `).bind(rep.videoId).run();
              const remainingDates = allRepRels
                .filter((r) => r.relation !== 'upload' && !(r.relation === 'broadcast_replay' && r.evidence === 'vtt_replay_window_pair'))
                .map((r) => r.local_date);
              const nextStatus = remainingDates.length ? rep.matchStatus : 'unmatched';
              const nextMeta = { ...rep.meta, matchStatus: nextStatus, broadcastDates: remainingDates };
              await store.DB.prepare(
                `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
              ).bind(nextStatus, JSON.stringify(nextMeta), rep.videoId).run();
            });
          } else {
            if (existingOrigin) {
              replayBroadcastMap.set(rep.videoId, existingOrigin);
              replayBroadcastsMap.set(rep.videoId, [existingOrigin]);
              replayAttributionTierMap.set(rep.videoId, 'verified_session');
            }
          }
          continue;
        }
        replayBroadcastMap.set(rep.videoId, freshMatch.broadcast);
        replayBroadcastsMap.set(rep.videoId, [freshMatch.broadcast]);
        replayAttributionTierMap.set(rep.videoId, 'verified_session');
        const repStatus = freshMatch.explicitDate ? 'verified_broadcast' : 'date_only';
        if (shouldReplace || rep.matchStatus === 'unmatched') {
          await store.withTransaction(async () => {
            await store.DB.prepare(`
              DELETE FROM dayline_archive_relations
              WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_replay' AND local_date <> ?
                AND evidence IN ('vtt_replay_window_pair') OR (platform = 'youtube' AND video_id = ? AND relation = 'broadcast_replay' AND local_date <> ? AND evidence LIKE '%vtt_replay_date_title%')
            `).bind(rep.videoId, nextDate, rep.videoId, nextDate).run();
            const evPrefix = freshMatch.explicitDate && freshMatch.broadcast?.broadcastKey ? `target:${freshMatch.broadcast.broadcastKey} ` : '';
            await store.DB.prepare(`
              INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
              VALUES ('youtube', ?, ?, 'broadcast_replay', ?, ?)
              ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence
            `).bind(
              rep.videoId,
              nextDate,
              `https://www.youtube.com/watch?v=${rep.videoId}`,
              freshMatch.explicitDate ? `${evPrefix}vtt_replay_date_title` : 'vtt_replay_window_pair',
            ).run();
            const nextMeta = { ...rep.meta, matchStatus: repStatus, broadcastDates: [nextDate] };
            await store.DB.prepare(
              `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
            ).bind(repStatus, JSON.stringify(nextMeta), rep.videoId).run();
          });
        }
        if (shouldReplace) pairedReplays += 1;
        continue;
      }

      const matched = existingDate
        ? { broadcast: existingOrigin, explicitDate: existingRels.some((r) => r.evidence !== 'vtt_replay_window_pair') }
        : freshMatch;
      if (!matched || !matched.broadcast?.date) continue;
      replayBroadcastMap.set(rep.videoId, matched.broadcast);
      replayBroadcastsMap.set(rep.videoId, [matched.broadcast]);
      replayAttributionTierMap.set(rep.videoId, 'verified_session');
      if (!existingDate) {
        pairedReplays += 1;
        pairedReplayIdSet.add(rep.videoId);
        const repStatus = rep.matchStatus === 'held' ? 'held' : (matched.explicitDate ? 'verified_broadcast' : 'date_only');
        await store.withTransaction(async () => {
          const evPrefix = matched.explicitDate && matched.broadcast?.broadcastKey ? `target:${matched.broadcast.broadcastKey} ` : '';
          await store.DB.prepare(`
            INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
            VALUES ('youtube', ?, ?, 'broadcast_replay', ?, ?)
            ON CONFLICT(platform, video_id, local_date, relation) DO NOTHING
          `).bind(
            rep.videoId,
            matched.broadcast.date,
            `https://www.youtube.com/watch?v=${rep.videoId}`,
            matched.explicitDate ? `${evPrefix}vtt_replay_date_title` : 'vtt_replay_window_pair',
          ).run();
          if (rep.matchStatus !== 'held') {
            const nextMeta = { ...rep.meta, matchStatus: repStatus, broadcastDates: [matched.broadcast.date] };
            await store.DB.prepare(
              `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
            ).bind(repStatus, JSON.stringify(nextMeta), rep.videoId).run();
          }
        });
      } else if (rep.matchStatus === 'unmatched') {
        const repStatus = existingRels.some((r) => r.evidence && r.evidence !== 'vtt_replay_window_pair') ? 'verified_broadcast' : 'date_only';
        await store.withTransaction(async () => {
          const nextMeta = { ...rep.meta, matchStatus: repStatus, broadcastDates: existingRels.map((r) => r.local_date).filter(Boolean) };
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(repStatus, JSON.stringify(nextMeta), rep.videoId).run();
        });
      }
    }

    // Register still-unlinked full replays on a dedicated replay channel as standalone VTT/audio
    // comparison candidates (matching period-api.mjs `record:youtube_replay:<videoId>` key).
    for (const rep of boundedReplays) {
      if (replayBroadcastMap.has(rep.videoId)) continue;
      if (!youtubeVodChannelId || rep.channelId !== youtubeVodChannelId) continue;
      if (rep.playbackStatus !== 'playable') continue;
      if (rep.matchStatus === 'held' || rep.meta?.managerLocked || rep.meta?.withdrawn || (!reverify && rep.meta?.agentStandaloneLocked)) continue;
      if (!rep.publishedOn || isOffStreamReplayTitle(rep.title)) continue;
      const synKey = `record:youtube_replay:${rep.videoId}`;
      const synBroadcast = {
        source: 'youtube_replay',
        recordId: rep.videoId,
        protected: false,
        publicHistory: false,
        broadcastKey: synKey,
        vodId: null,
        adult: false,
        date: rep.publishedOn,
        startAt: rep.meta?.publishedAt || null,
        clockKnown: true,
        startApproximate: Boolean(rep.meta?.publishedAtApproximate || rep.meta?.isApproximate),
        endAt: null,
        durationSeconds: Number(rep.meta?.durationSeconds || 0),
        title: rep.title || '',
        category: '',
        categories: [],
        changeTitles: [],
        isUndatedReplaySource: true,
      };
      replayBroadcastMap.set(rep.videoId, synBroadcast);
      replayBroadcastsMap.set(rep.videoId, [synBroadcast]);
      replayAttributionTierMap.set(rep.videoId, 'unlinked_replay_source');
    }

    const replayYtDlp = skipReplayDownload ? '' : ytDlpBin;
    const editYtDlp = skipEditDownload ? '' : ytDlpBin;

    // Phase 3a: Bounded low-memory VTT download pre-pass before loading any source cues into RAM.
    const isCausalCandidateReplay = (broadcast) => Boolean(
      broadcast?.date && unmatchedEdits.some((e) => {
        if (!e.publishedOn) return false;
        if (!broadcast.isUndatedReplaySource && startsAfterUpload(e, broadcast)) return false;
        const bDate = broadcast.date;
        const calWin = parseCompilationCalendarWindow(e.title, e.publishedOn);
        if (calWin.isCompilation && calWin.startDate && calWin.endDate) {
          return bDate >= calWin.startDate && bDate <= calWin.endDate;
        }
        const diff = dateDiffDays(e.publishedOn, bDate);
        const minLag = broadcast.isUndatedReplaySource ? -7 : 0;
        return diff != null && diff >= minLag && diff <= EXTENDED_STAGE_LOOKBACK_DAYS;
      }),
    );
    const eligibleReplaysAll = boundedReplays.filter((rep) => {
      const candidateList = replayBroadcastsMap.get(rep.videoId) || (replayBroadcastMap.get(rep.videoId) ? [replayBroadcastMap.get(rep.videoId)] : []);
      return candidateList.some((b) => Boolean(b?.date && !isScheduleOrFragmentBroadcast(b) && isCausalCandidateReplay(b)));
    });
    const eligibleReplays = Number.isFinite(Number(maxReplays))
      ? eligibleReplaysAll.slice(0, Math.max(0, Number(maxReplays)))
      : eligibleReplaysAll;
    const priorityReplays = compilationWindows.length
      ? [
          ...eligibleReplays.filter((rep) => inCompilationWindow(replayBroadcastMap.get(rep.videoId)?.date)),
          ...eligibleReplays.filter((rep) => !inCompilationWindow(replayBroadcastMap.get(rep.videoId)?.date)),
        ]
      : eligibleReplays;

    const sourceReplayTargetSet = new Set();
    const sourceReplayRequestedSet = new Set();
    const nominatedSourceTargetSet = new Set();
    const nominatedSourceRequestedSet = new Set();
    const withoutOriginalReasons = {
      noCandidateBroadcastInWindow: 0,
      categoryConflict: 0,
      noLinkedReplayForBroadcast: 0,
      unplayableEdit: 0,
      adultVodAnonymousAudioUnavailable: 0,
    };
    const editJobsMap = new Map();
    const editsWithoutOriginalReasonsMap = new Map();
    {
      const { editSourceList: quickSourceList } = await import('./vodmatch-lite.mjs');
      const localCheckOriginals = eligibleBroadcasts.filter((b) => b.vodId && vttIndex?.has(b.vodId));
      for (const edit of unmatchedEdits) {
        const hostHint = effectiveHostHints?.[edit.videoId] || null;
        const job = captionCandidates(edit, priorityReplays, replayBroadcastMap, localCheckOriginals, quickSourceList(edit.meta?.description), {
          replayBroadcastsMap,
          hostHint,
        });
        job.hostHint = hostHint;
        editJobsMap.set(edit.videoId, job);
        for (const s of job.sources) {
          sourceReplayTargetSet.add(s.replay.videoId);
          if (s.isNominated) nominatedSourceTargetSet.add(`youtube:${s.replay.videoId}`);
        }
        for (const sid of job.nominatedSourceIds || []) nominatedSourceTargetSet.add(sid);
        if (!job.local && job.sources.length === 0) {
          if (edit.playbackStatus !== 'playable') {
            withoutOriginalReasons.unplayableEdit += 1;
            editsWithoutOriginalReasonsMap.set(edit.videoId, 'unplayable_edit');
          } else {
            const calWin = parseCompilationCalendarWindow(edit.title, edit.publishedOn);
            const conflicts = categoryConflictFor(edit, calWin.isCompilation);
            const nomBkSet = new Set(job.nominatedBroadcastKeys || []);
            const inWindow = eligibleBroadcasts.filter((b) => {
              if (!b.date || startsAfterUpload(edit, b)) return false;
              const lag = dateDiffDays(edit.publishedOn, b.date);
              return lag != null && lag >= 0 && lag <= EXTENDED_STAGE_LOOKBACK_DAYS &&
                (!calWin.isCompilation || !calWin.startDate || !calWin.endDate ||
                  (b.date >= calWin.startDate && b.date <= calWin.endDate));
            });
            const nonConflicting = inWindow.filter((b) => nomBkSet.has(b.broadcastKey) || !conflicts(b));
            if (inWindow.length === 0) {
              withoutOriginalReasons.noCandidateBroadcastInWindow += 1;
              editsWithoutOriginalReasonsMap.set(edit.videoId, 'no_candidate_broadcast_in_window');
            } else if (nonConflicting.length === 0) {
              withoutOriginalReasons.categoryConflict += 1;
              editsWithoutOriginalReasonsMap.set(edit.videoId, 'category_conflict');
            } else {
              withoutOriginalReasons.noLinkedReplayForBroadcast += 1;
              editsWithoutOriginalReasonsMap.set(edit.videoId, 'no_linked_replay_for_broadcast');
            }
          }
        }
      }
    }

    let publicAttempts = 0;
    let publicCaptions = 0;
    const captionOutcomes = {};
    let captionRoute = 'cache';
    let editsWithoutOriginal = 0;
    let resolvedRecapRunner = null;
    const awaiting = new Set();
    if (recapWindow && vttIndex && unmatchedEdits.length) {
      // Resolve yt-dlp runner before checking route-specific cooldown so a prior public_player
      // restriction never poisons yt-dlp caption fetching.
      let runner = null;
      if (typeof fetch === 'function') {
        if (recapWindow.runner !== undefined) {
          runner = recapWindow.runner;
        } else if (fetch === globalThis.fetch) {
          runner = await installedYtDlp().catch(() => null);
          if (!runner && !recapWindow.noToolDownloads) {
            runner = await workspaceYtDlp(workspaceDir, {
              allowDownload: Boolean(recapWindow.toolsDir || !recapWindow.noToolDownloads),
            }).catch(() => null);
          }
        }
      }
      resolvedRecapRunner = runner;
      const launchBrowserFn = typeof recapWindow.launchBrowserFn === 'function'
        ? recapWindow.launchBrowserFn
        : (toolsDir) => launchRecapBrowser(toolsDir, { installedOnly: true });
      const readBrowserTranscriptFn = typeof recapWindow.readBrowserTranscriptFn === 'function'
        ? recapWindow.readBrowserTranscriptFn
        : readBrowserTranscript;
      const delayFn = typeof recapWindow.ytDlpDelayFn === 'function'
        ? recapWindow.ytDlpDelayFn
        : computeYtDlpCaptionDelayMs;
      const allowBrowserFallback = Boolean(
        !publicPlayerBlocked
        && (typeof recapWindow.launchBrowserFn === 'function' || (recapWindow.toolsDir && fetch === globalThis.fetch)),
      );
      let useYtDlpRoute = Boolean(runner && !ytDlpRunnerBlocked);
      let canReadPage = !useYtDlpRoute && allowBrowserFallback;
      if (typeof fetch === 'function') {
        captionRoute = useYtDlpRoute
          ? 'yt-dlp'
          : (canReadPage ? 'browser_transcript' : (runner ? 'yt-dlp' : 'public_player'));
      }
      runnerBlocked = captionRoute === 'yt-dlp' ? ytDlpRunnerBlocked : publicPlayerBlocked;
      activeBlockedUntilMs = captionRoute === 'yt-dlp'
        ? getYtDlpBlockedUntilMs(attemptLedger?._meta)
        : getPublicPlayerBlockedUntilMs(attemptLedger?._meta);
      const online = typeof fetch === 'function' && !runnerBlocked;
      let browser;
      let consecutiveYtDlpFailures = 0;
      const fastYtDlpSweep = Boolean(!recapWindow.automatic && useYtDlpRoute);
      const deadline = Date.now() + (fastYtDlpSweep ? 1_500_000 : (recapWindow.resume || runner || canReadPage ? 180_000 : 12_000));
      // A single video may need multiple requests. The automatic scheduler
      // spaces videos across batches, including the two halves of a match.
      // When yt-dlp is available for a manual/one-touch sweep, raise the cap to cover the annual corpus
      // (for both initial and --fetch-captions resume sweeps).
      let limit = recapWindow.automatic
        ? 1
        : (Number.isFinite(recapWindow.maxFetches)
            ? recapWindow.maxFetches
            : (fastYtDlpSweep
                ? Math.min(720, Math.max(240, unmatchedEdits.length * 8))
                : (recapWindow.resume ? 8 : 12)));
      const canFetch = () => online && !runnerBlocked && publicAttempts < limit && Date.now() < deadline;
      const tried = new Set();
      const pending = ({videoId, publishedOn, playbackStatus, meta}) => playbackStatus === 'playable' &&
        (!meta.playbackStatus || meta.playbackStatus === 'playable') && !meta.isPrivate && !meta.isUnlisted &&
        !recapWindow.restrictedVideoIds?.includes(videoId) &&
        !vttIndex.has(videoId) && /^[\w-]{11}$/.test(videoId)
        && !shouldSkipIncrementalVttDownload(attemptLedger, videoId, publishedOn, nowMs, recapWindow.sweepStartedAt);
      const usable = text => parseVttCues(text).length >= MIN_COMPILATION_ALIGNED_CUES;
      const load = async (video, role = 'edit') => {
        const { videoId } = video;
        if (vttIndex.has(videoId)) return true;
        if (!canFetch() || tried.has(videoId) || !pending(video)) return false;
        if (canReadPage && browser === undefined) {
          browser = await launchBrowserFn(recapWindow.toolsDir).catch(() => null);
          if (browser) {
            captionRoute = 'public_transcript';
          } else if (ytDlpRunnerBlocked && runner) {
            // Do not fall back to unauthenticated public_player when yt-dlp is installed and blocked.
            runnerBlocked = true;
            return false;
          }
        }
        tried.add(videoId);
        if (captionTargetSet.has(videoId)) captionRequestedSet.add(videoId);
        if (role === 'replay') {
          sourceReplayRequestedSet.add(videoId);
          if (nominatedSourceTargetSet.has(`youtube:${videoId}`)) nominatedSourceRequestedSet.add(`youtube:${videoId}`);
        }
        if (publicAttempts) {
          if (captionRoute === 'yt-dlp' && (fetch === globalThis.fetch || typeof recapWindow.ytDlpDelayFn === 'function')) {
            const delayMs = delayFn(publicAttempts, consecutiveYtDlpFailures);
            if (delayMs > 0) await pause(delayMs);
            if (!canFetch()) return false;
          } else if (captionRoute !== 'yt-dlp' && fetch === globalThis.fetch) {
            await pause(6500);
            if (!canFetch()) return false;
          }
        }
        publicAttempts++;
        const timeout = Math.max(1, Math.min(runner || browser ? 25000 : 4000, deadline - Date.now()));
        const signal = AbortSignal.timeout(timeout);
        let track;
        if (browser) {
          track = await readBrowserTranscriptFn(browser, video, signal);
        } else if (useYtDlpRoute && runner) {
          track = await acquireKoreanCaption(video, { runner, cacheDir: vttCacheDir, signal, usable,
            decodeJson: text => jsonCaptions(text, videoId, false) });
        } else {
          try {
            const text = await readPublicCaption(video, fetch, signal);
            track = { status: text ? 'received' : 'no_track', format: 'vtt', text };
          } catch (error) {
            track = { status: error.message === 'CAPTIONS_RESTRICTED' ? 'restricted' : 'unavailable', retryAfterMs:error.retryAfterMs };
          }
        }
        // Record timeouts so a slow first video cannot consume every subsequent run.
        if (signal.aborted && track.status !== 'restricted') track = {status:'unavailable'};
        const hasVtt = Boolean(track.text && (captionRoute === 'yt-dlp' || usable(track.text)));
        const status = !hasVtt && track.text ? 'insufficient' : track.status;
        captionOutcomes[status] = (captionOutcomes[status] || 0) + 1;
        if (captionRoute === 'yt-dlp') {
          consecutiveYtDlpFailures = status === 'unavailable' ? consecutiveYtDlpFailures + 1 : 0;
        }
        if (status === 'restricted') {
          const blockedAt = fetch === globalThis.fetch ? Date.now() : nowMs;
          const blockedUntilMs = blockedAt + Math.max(RUNNER_BLOCK_BACKOFF_MS, track.retryAfterMs || 0);
          const prevMeta = (attemptLedger._meta && typeof attemptLedger._meta === 'object') ? attemptLedger._meta : {};
          if (captionRoute === 'yt-dlp') {
            ytDlpRunnerBlocked = true;
            useYtDlpRoute = false;
            attemptLedger._meta = {
              ...prevMeta,
              runnerBlockedUntilMs: blockedUntilMs,
              ytDlpBlockedUntilMs: blockedUntilMs,
              blockedRoute: 'yt-dlp',
              blockedAtIso: new Date(blockedAt).toISOString(),
              blockedReason: 'ytdlp_captions_restricted',
            };
            await sharedPause(recapWindow.youtubeCacheDir, blockedAt, blockedUntilMs);
            if (allowBrowserFallback && browser === undefined) {
              browser = await launchBrowserFn(recapWindow.toolsDir).catch(() => null);
            }
            if (browser) {
              canReadPage = true;
              captionRoute = 'public_transcript';
              runnerBlocked = false;
              limit = Math.min(limit, publicAttempts + (recapWindow.resume ? 8 : 12));
            } else {
              runnerBlocked = true;
              activeBlockedUntilMs = blockedUntilMs;
            }
          } else {
            publicPlayerBlocked = true;
            runnerBlocked = true;
            activeBlockedUntilMs = blockedUntilMs;
            attemptLedger._meta = {
              ...prevMeta,
              publicPlayerBlockedUntilMs: blockedUntilMs,
              blockedRoute: captionRoute,
              publicPlayerBlockedAtIso: new Date(blockedAt).toISOString(),
              blockedReason: 'public_captions_restricted',
            };
          }
          ledgerDirty = true;
          return false;
        }
        if (hasVtt) {
          let file = videoId + '.ko.' + track.format;
          const options = { flag: 'wx', mode: 0o600 };
          try { await writeFile(join(vttCacheDir, file), track.text, options); }
          catch (err) {
            if (err.code !== 'EEXIST') throw err;
            // Keep the user's damaged or concurrently supplied original intact.
            file = randomUUID() + ' [' + videoId + '].ko.' + track.format;
            await writeFile(join(vttCacheDir, file), track.text, options);
          }
          vttIndex.set(videoId, file);
          publicCaptions++;
        }
        attemptLedger[videoId] = { attemptedAtMs: nowMs, hasVtt, status, role };
        ledgerDirty = true;
        return hasVtt;
      };
      const originals = eligibleBroadcasts.filter(b => b.vodId && vttIndex.has(b.vodId));
      // The strict pass also loads this module. Reuse its source parser at
      // runtime without introducing an initialization-order dependency.
      const { editSourceList } = await import('./vodmatch-lite.mjs');
      const jobs = [];
      const previewOnly = [];
      for (const edit of unmatchedEdits) {
        const job = editJobsMap.get(edit.videoId) || captionCandidates(edit, priorityReplays, replayBroadcastMap, originals, editSourceList(edit.meta.description));
        if (job.local || job.sources.length) jobs.push(job);
        else if (recapWindow.includeReviewEdits && edit.playbackStatus === 'playable') previewOnly.push(edit);
      }
      editsWithoutOriginal = unmatchedEdits.length - jobs.length;
      // Prioritize edits with cached VTTs and uncompared Host-LLM nominated replay candidates first,
      // so source acquisition isn't starved behind unrelated broad candidates or uncached edit VTTs.
      const priorComparisons = (attemptLedger._comparisons && typeof attemptLedger._comparisons === 'object') ? attemptLedger._comparisons : {};
      const jobScheduleScore = (job) => {
        const prevSet = new Set(Array.isArray(priorComparisons[job.edit.videoId]?.comparedSourceIds) ? priorComparisons[job.edit.videoId].comparedSourceIds : []);
        const hasEdit = hasCachedVtt(job.edit.videoId);
        const uncomparedNom = job.sources.some((s) => s.isNominated && !prevSet.has(`youtube:${s.replay.videoId}`) && pending(s.replay));
        const anyNomPending = job.sources.some((s) => s.isNominated && pending(s.replay));
        const anySrcPending = job.sources.some((s) => pending(s.replay));
        if (hasEdit && uncomparedNom) return 4;
        if (hasEdit && anyNomPending) return 3;
        if ((pending(job.edit) || hasEdit) && (uncomparedNom || anyNomPending)) return 2;
        if (hasEdit && anySrcPending) return 1;
        return 0;
      };
      const causal18Sources = (job) => (job?.sources || []).filter((s) => {
        if (s.isNominated) return true;
        const lag = dateDiffDays(job.edit.publishedOn, s.date);
        return lag != null && lag >= 0 && lag <= 18;
      });
      const topCausalLongJobs = jobs
        .filter((j) => !j.edit.isShort && causal18Sources(j).length > 0)
        .slice()
        .sort((a, b) =>
          (Number(b.sources.some((s) => s.isNominated)) - Number(a.sources.some((s) => s.isNominated))) ||
          (Number(b.edit.viewCount || 0) - Number(a.edit.viewCount || 0)) ||
          ((b.sources[0]?.priority || 0) - (a.sources[0]?.priority || 0)) ||
          String(b.edit.publishedOn || '').localeCompare(String(a.edit.publishedOn || '')),
        )
        .slice(0, 24);
      const topCausalEditIdSet = new Set(topCausalLongJobs.map((j) => j.edit.videoId));
      const viewBucket = (job) => {
        const v = Number(job.edit.viewCount || 0);
        return v > 0 ? Math.floor(Math.log2(v)) : 0;
      };
      // Prioritize longform youtube_edit before youtube_short so Shorts never starve main edits,
      // then edits with cached VTTs and uncompared nominated replay candidates, then top-viewed
      // edits with 0..18d causal full replays.
      jobs.sort((a, b) =>
        (Number(Boolean(a.edit.isShort)) - Number(Boolean(b.edit.isShort))) ||
        (jobScheduleScore(b) - jobScheduleScore(a)) ||
        (Number(b.sources.some(s => s.isNominated)) - Number(a.sources.some(s => s.isNominated))) ||
        (Number(topCausalEditIdSet.has(b.edit.videoId)) - Number(topCausalEditIdSet.has(a.edit.videoId))) ||
        (topCausalEditIdSet.has(a.edit.videoId) && topCausalEditIdSet.has(b.edit.videoId)
          ? ((Number(b.edit.viewCount || 0) - Number(a.edit.viewCount || 0)) || ((b.sources[0]?.priority || 0) - (a.sources[0]?.priority || 0)))
          : (((b.sources[0]?.priority || 0) - (a.sources[0]?.priority || 0)) || (viewBucket(b) - viewBucket(a)))) ||
        String(b.edit.publishedOn || '').localeCompare(String(a.edit.publishedOn || '')),
      );
      if (fastYtDlpSweep && !Number.isFinite(recapWindow.maxFetches)) {
        limit = Math.min(720, Math.max(240, jobs.length * 8));
      }
      // First give each edit its highest-priority nominated or mechanical candidate, then alternatives.
      const maxJobSources = jobs.reduce((m, j) => Math.max(m, j.sources.length), 0);
      const sweepPasses = fastYtDlpSweep ? Math.min(24, Math.max(6, maxJobSources)) : CAPTION_PASSES;
      try {
        // Stage 0 causal-pair burst: pair top-viewed unlinked longform edits immediately with their
        // 0..18d causal full-replay VTTs so tight one-touch budgets maximize high-impact edit recall.
        if (!recapWindow.automatic && limit >= 6) {
          const pairCap = limit >= 120 ? 4 : 2;
          for (const job of topCausalLongJobs) {
            if (!canFetch()) break;
            if (!await load(job.edit, 'edit')) continue;
            const c18 = causal18Sources(job).slice(0, pairCap);
            for (const src of c18) {
              if (!canFetch()) break;
              await load(src.replay, 'replay');
            }
          }
        }
        for (let pass = 0; pass < sweepPasses && canFetch(); pass++) {
          for (const {edit, sources, local} of jobs) {
            if (!canFetch()) break;
            if (!await load(edit, 'edit')) continue;
            const nextNominated = sources.find(source => source.isNominated && !tried.has(source.replay.videoId) && pending(source.replay));
            if (!pass && !nextNominated && (local || hasCachedVtt(sources[0]?.replay.videoId))) continue;
            const next = nextNominated || sources.find(source => !tried.has(source.replay.videoId) && pending(source.replay));
            if (next) await load(next.replay, 'replay');
          }
          // A review may use text to narrow the search even when there is
          // no verified replay yet. Never use it as alignment evidence alone.
          if (!pass) for (const edit of previewOnly) {
            if (!canFetch()) break;
            await load(edit, 'edit');
          }
        }
      } finally {
        await browser?.close();
      }
      // A cached replay is only a candidate, not proof of a match.
      for (const {edit, sources} of jobs) {
        if (pending(edit) || (hasCachedVtt(edit.videoId) && sources.some(s => pending(s.replay)))) {
          awaiting.add(edit.videoId);
        }
      }
      for (const edit of previewOnly) if (pending(edit)) awaiting.add(edit.videoId);
    }

    if (!vttByVideoId && unmatchedEdits.length > 0 && (editYtDlp || replayYtDlp)) {
      const effectiveBudget = Number.isFinite(Number(maxFetches)) && Number(maxFetches) > 0
        ? Math.floor(Number(maxFetches))
        : (incremental
            ? (unmatchedEdits.length > 15 ? Math.min(200, Math.max(60, unmatchedEdits.length * 2)) : 24)
            : 300);
      const fetchBudget = { remaining: effectiveBudget };
      const fetchQueue = [];
      const queuedIds = new Set();
      const pushFetch = (kind, item) => {
        if (!item?.videoId || queuedIds.has(item.videoId) || vttIndex?.has(item.videoId)) return false;
        queuedIds.add(item.videoId);
        fetchQueue.push({ kind, item });
        return true;
      };
      const candidateReplaysForEdit = (edit, limit = 3) => {
        if (!replayYtDlp || limit <= 0) return;
        const job = editJobsMap.get(edit.videoId);
        const targetedDates = targetedEditDatesMap.get(edit.videoId) || null;
        const maxLag = edit.isShort ? SHORT_STAGE_LOOKBACK_DAYS : PRIMARY_STAGE_LOOKBACK_DAYS;
        let added = 0;
        const tryPush = (rep) => {
          if (added >= limit || !rep?.videoId) return;
          if (pushFetch('replay', rep)) added += 1;
        };
        if (targetedDates) {
          for (const rep of priorityReplays) {
            if (added >= limit) break;
            const bDate = replayBroadcastMap.get(rep.videoId)?.date || '';
            if (bDate && targetedDates.has(bDate)) tryPush(rep);
          }
        }
        if (job?.sources?.length) {
          for (const s of job.sources) {
            if (added >= limit) break;
            tryPush(s.replay);
          }
        }
        if (added >= limit || !edit.publishedOn) return;
        const causal = [];
        for (const rep of priorityReplays) {
          if (vttIndex?.has(rep.videoId) || queuedIds.has(rep.videoId)) continue;
          const bDate = replayBroadcastMap.get(rep.videoId)?.date || rep.publishedOn || '';
          const diff = dateDiffDays(edit.publishedOn, bDate);
          if (diff != null && diff >= 0 && diff <= maxLag) causal.push({ rep, diff });
        }
        causal.sort((a, b) => (Number(a.diff > 18) - Number(b.diff > 18)) || (a.diff - b.diff));
        for (const { rep } of causal) {
          if (added >= limit) break;
          tryPush(rep);
        }
      };
      const queueOrderedEdits = unmatchedEdits.slice().sort((a, b) =>
        (Number(Boolean(a.isShort)) - Number(Boolean(b.isShort))) ||
        (Number(targetedEditDatesMap.has(b.videoId)) - Number(targetedEditDatesMap.has(a.videoId))) ||
        (Number(topViewedLongIds.has(b.videoId)) - Number(topViewedLongIds.has(a.videoId))) ||
        (Number(b.viewCount || 0) - Number(a.viewCount || 0)) ||
        String(b.publishedOn || '').localeCompare(String(a.publishedOn || '')),
      );
      // 1) Give already-cached edits their missing candidate replay VTTs first.
      for (const edit of queueOrderedEdits) {
        if (vttIndex?.has(edit.videoId)) candidateReplaysForEdit(edit, topViewedLongIds.has(edit.videoId) ? 4 : 3);
      }
      // 2) Interleave each uncached edit (long-form before Shorts) with its causal candidate replays.
      for (const edit of queueOrderedEdits) {
        if (!vttIndex?.has(edit.videoId)) {
          if (editYtDlp) pushFetch('edit', edit);
          candidateReplaysForEdit(edit, edit.isShort ? 2 : (topViewedLongIds.has(edit.videoId) ? 4 : 3));
        }
      }
      // 3) Append remaining uncached priority replays.
      if (replayYtDlp) {
        for (const rep of priorityReplays) pushFetch('replay', rep);
      }
      for (const { kind, item } of fetchQueue) {
        if (fetchBudget.remaining <= 0 || runnerBlocked) break;
        if (vttIndex?.has(item.videoId)) continue;
        if (kind === 'edit') {
          if (!editYtDlp) continue;
          captionRequestedSet.add(item.videoId);
          await fetchWithCooldown(item.videoId, item.publishedOn, editYtDlp, { vttIndex, fetchBudget, metadataOnly: true });
        } else {
          if (!replayYtDlp) continue;
          sourceReplayRequestedSet.add(item.videoId);
          await fetchWithCooldown(item.videoId, item.publishedOn, replayYtDlp, { vttIndex, fetchBudget, metadataOnly: true });
        }
      }
    }

    // Save provider cooldowns before the more expensive alignment stage.
    if (ledgerDirty) await writeVttAttemptLedger(vttCacheDir, attemptLedger);

    // Phase 3b: Load only edits with cached VTTs and compact source cues for demand-driven candidates.
    const toCompactCues = (cues) => cues.map((c) => ({ startSec: c.startSec, endSec: c.endSec, text: c.text, norm: c.norm }));

    const activeEditItems = [];
    const neededBroadcasts = new Map();
    for (const edit of unmatchedEdits) {
      if (!edit.publishedOn || !hasCachedVtt(edit.videoId)) continue;
      const vtt = await fetchVideoVttText(edit.videoId, { workspaceDir, vttCacheDir, vttByVideoId, vttIndex });
      const editCues = parseVttCues(vtt);
      if (editCues.length < (edit.isShort ? 3 : 4)) continue;
      const calWin = parseCompilationCalendarWindow(edit.title, edit.publishedOn);
      const compilationEdit = calWin.isCompilation;
      const hasBroadcastCategoryConflict = categoryConflictFor(edit, compilationEdit);
      const job = editJobsMap.get(edit.videoId);
      const partialState = partials.get(edit.videoId);
      const nominatedBroadcastKeySet = new Set([
        ...(job?.nominatedBroadcastKeys || []),
        ...(job?.secondaryBroadcastKeys || []),
      ]);
      const nominatedReplayIdSet = new Set([
        ...(job?.nominatedReplayIds || []),
        ...(job?.secondaryReplayIds || []),
      ]);
      const controlBroadcastKeySet = new Set(job?.comparisonControlBroadcastKeys || []);
      const controlReplayIdSet = new Set((job?.comparisonControlIds || []).filter((id) => VALID_YT_ID_RE.test(id)));
      const excludedBroadcastKeySet = new Set(job?.excludedBroadcastKeys || []);
      const excludedSourceKeySet = new Set(
        (job?.excludedCandidateIds || []).map((id) => (VALID_YT_ID_RE.test(id) ? `youtube:${id}` : id)),
      );
      for (const b of eligibleBroadcasts) {
        if (excludedBroadcastKeySet.has(b.broadcastKey)) continue;
        const isNominatedB = nominatedBroadcastKeySet.has(b.broadcastKey) || controlBroadcastKeySet.has(b.broadcastKey);
        if (!b.date || (!isNominatedB && hasBroadcastCategoryConflict(b)) || startsAfterUpload(edit, b)) continue;
        const diff = dateDiffDays(edit.publishedOn, b.date);
        if (diff == null || diff < 0 || diff > EXTENDED_STAGE_LOOKBACK_DAYS) continue;
        if (calWin.isCompilation && calWin.startDate && calWin.endDate && (b.date < calWin.startDate || b.date > calWin.endDate)) {
          continue;
        }
        const bKey = b.broadcastKey || b.vodId || b.date;
        if (!neededBroadcasts.has(bKey)) neededBroadcasts.set(bKey, b);
      }
      activeEditItems.push({
        edit,
        editCues: toCompactCues(editCues),
        calWin,
        compilationEdit,
        hasBroadcastCategoryConflict,
        knownDatesOnly: targetedEditDatesMap.get(edit.videoId) || null,
        nominatedBroadcastKeySet,
        nominatedReplayIdSet,
        controlBroadcastKeySet,
        controlReplayIdSet,
        excludedBroadcastKeySet,
        excludedSourceKeySet,
        previousComparedSet: partialState?.mode === 'incremental_vtt' ? partialState.previousComparedSet : null,
        promotedSourceSet: partialState?.mode === 'incremental_vtt' ? partialState.promotedSourceSet : null,
      });
    }

    const sourceCuesByKey = new Map();
    const sourceMetaByKey = new Map();
    let chzzkCuesLoaded = 0;
    const seenVodSources = new Set();
    for (const b of neededBroadcasts.values()) {
      if (!b.vodId || seenVodSources.has(b.vodId) || !hasCachedVtt(b.vodId)) continue;
      seenVodSources.add(b.vodId);
      const cachedVtt = await fetchVideoVttText(b.vodId, { workspaceDir, vttCacheDir, vttByVideoId, vttIndex });
      const cues = parseVttCues(cachedVtt);
      if (cues.length >= 4) {
        chzzkCuesLoaded += 1;
        const srcKey = `chzzk:${b.vodId}`;
        sourceCuesByKey.set(srcKey, toCompactCues(cues));
        sourceMetaByKey.set(srcKey, {
          sourcePlatform: 'chzzk',
          sourceVideoId: b.vodId,
          refAssetId: srcKey,
          broadcast: b,
          date: b.date,
        });
      }
    }

    let replaysWithVtt = 0;
    const loadedDates = new Set([...neededBroadcasts.values()].map((b) => b.date).filter(Boolean));
    for (const rep of priorityReplays) {
      const candBroadcasts = replayBroadcastsMap.get(rep.videoId) || (replayBroadcastMap.get(rep.videoId) ? [replayBroadcastMap.get(rep.videoId)] : []);
      const inRangeBroadcasts = candBroadcasts.filter((b) => b?.date && (b.isUndatedReplaySource || loadedDates.has(b.date)));
      const pairedBroadcast = inRangeBroadcasts[0] || null;
      if (!pairedBroadcast?.date) continue;
      if (!hasCachedVtt(rep.videoId)) continue;
      const vtt = await fetchVideoVttText(rep.videoId, { workspaceDir, vttCacheDir, vttByVideoId, vttIndex });
      const cues = parseVttCues(vtt);
      if (cues.length >= 4) {
        replaysWithVtt += 1;
        const bDate = pairedBroadcast.date;
        const srcKey = `youtube:${rep.videoId}`;
        sourceCuesByKey.set(srcKey, toCompactCues(cues));
        sourceMetaByKey.set(srcKey, {
          sourcePlatform: 'youtube',
          sourceVideoId: rep.videoId,
          refAssetId: srcKey,
          broadcast: pairedBroadcast,
          candidateBroadcasts: inRangeBroadcasts,
          replayAttributionTier: replayAttributionTierMap.get(rep.videoId) || 'verified_session',
          date: bDate,
        });
      }
    }

    // Phase 3c: Share the caption index; every edit retains its own source scope.
    const broadcastKeys = new Map();
    for (const [key, source] of sourceMetaByKey) broadcastKeys.set(key, source.broadcast?.broadcastKey);
    let editsWithSources = 0;
    let sourceChanged = false;
    let alignedEdits = 0;
    let alignedSessionVerifiedEdits = 0;
    let alignedSessionInferredEdits = 0;
    let unalignedComparableEdits = 0;
    let comparablePairsCount = 0;
    let totalIntervals = 0;
    const comparisonsMap = (attemptLedger._comparisons && typeof attemptLedger._comparisons === 'object')
      ? { ...attemptLedger._comparisons }
      : {};
    const comparedEditSet = new Set();
    const noTrackAttemptStatuses = new Set(['no_track', 'no_captions', 'insufficient', 'unsupported_language', 'ineligible']);
    const buildComparisonRecord = ({
      editId,
      hasEditVtt,
      comparedSourceIds = [],
      outcomeBase,
      sessionVerified,
      intervalsCount = 0,
      noSourceReason = null,
      alignedIntervalEvidence = null,
      priorComp = null,
    }) => {
      const job = editJobsMap.get(editId);
      const jobSources = job?.sources || [];
      const candidateReplayIds = jobSources.map((s) => s.replay.videoId);
      const nominatedBroadcastKeys = job?.nominatedBroadcastKeys || [];
      const nominatedSourceIds = job?.nominatedSourceIds || [];
      const comparisonControlSourceIds = job?.comparisonControlSourceIds || [];
      const excludedCandidateIds = job?.excludedCandidateIds || [];
      const nominatedBroadcastsWithoutSource = job?.nominatedBroadcastsWithoutSource || [];
      const mergedComparedSourceIds = [...new Set([
        ...(Array.isArray(priorComp?.comparedSourceIds) ? priorComp.comparedSourceIds : []),
        ...comparedSourceIds,
      ])];
      const comparedSet = new Set(mergedComparedSourceIds);
      const comparedNominatedSourceIds = nominatedSourceIds.filter((sid) => comparedSet.has(sid));
      const noTrackNominatedSourceIds = nominatedSourceIds.filter((sid) =>
        sid.startsWith('youtube:') && noTrackAttemptStatuses.has(String(attemptLedger?.[sid.slice(8)]?.status || '')),
      );
      const pendingNominatedSourceIds = nominatedSourceIds.filter((sid) =>
        !comparedSet.has(sid) && !noTrackNominatedSourceIds.includes(sid),
      );
      const cacheOnlyBroadComparison = Boolean(
        mergedComparedSourceIds.length > 0 && (
          (nominatedSourceIds.length > 0 && comparedNominatedSourceIds.length === 0)
          || (nominatedSourceIds.length === 0 && candidateReplayIds.length > 0 && !candidateReplayIds.some((id) => comparedSet.has(`youtube:${id}`)))
        ),
      );
      let outcome = outcomeBase;
      if (outcomeBase === 'unaligned' && priorComp?.outcome && ['aligned', 'interval_only_clip'].includes(priorComp.outcome)) {
        outcome = priorComp.outcome;
      } else if (outcomeBase === 'unaligned') {
        if (cacheOnlyBroadComparison) outcome = 'unaligned_cache_only';
        else if (pendingNominatedSourceIds.length > 0) outcome = 'partial_nominated_pending';
        else if (comparedNominatedSourceIds.length > 0) outcome = 'unaligned_nominated';
      }
      const mergedEvidence = Array.isArray(alignedIntervalEvidence) && alignedIntervalEvidence.length
        ? [
            ...(Array.isArray(priorComp?.alignedIntervalEvidence)
              ? priorComp.alignedIntervalEvidence.filter((p) => !alignedIntervalEvidence.some((n) => n.sourceKey === p.sourceKey))
              : []),
            ...alignedIntervalEvidence,
          ]
        : (Array.isArray(priorComp?.alignedIntervalEvidence) ? priorComp.alignedIntervalEvidence : []);
      const totalIvCount = intervalsCount > 0 ? intervalsCount + Number(priorComp?.intervalsCount || 0) : Number(priorComp?.intervalsCount || 0);
      return {
        evaluatedAtMs: nowMs,
        hasEditVtt,
        candidateReplayIds,
        nominatedBroadcastKeys,
        nominatedSourceIds,
        ...(comparisonControlSourceIds.length ? { comparisonControlSourceIds } : {}),
        ...(excludedCandidateIds.length ? { excludedCandidateIds } : {}),
        nominatedBroadcastsWithoutSource,
        comparedSourceIds: mergedComparedSourceIds,
        comparedNominatedSourceIds,
        pendingNominatedSourceIds,
        noTrackNominatedSourceIds,
        cacheOnlyBroadComparison,
        ...(job?.hostHint?.reviewedAtMs ? { reviewAppliedAtMs: job.hostHint.reviewedAtMs } : {}),
        outcome,
        ...(noSourceReason ? { noSourceReason } : {}),
        ...(sessionVerified !== undefined ? { sessionVerified } : (priorComp?.sessionVerified !== undefined ? { sessionVerified: priorComp.sessionVerified } : {})),
        intervalsCount: totalIvCount,
        ...(mergedEvidence.length ? { alignedIntervalEvidence: mergedEvidence } : {}),
      };
    };
    let nominatedComparisonsExecutedCount = 0;
    let cacheOnlyComparisonsCount = 0;
    let pendingNominatedEditsCount = 0;
    const captionHintsByEdit = new Map();
    const vttAlignedEditIdSet = new Set();
    const vttIntervalOnlyEditIdSet = new Set();
    for (const e of edits) {
      if (e.meta?.vodmatchIntervalOnly || e.meta?.matchProof === 'vtt_interval_only_needs_episode_review' || hasVerifiedIntervalSet.has(e.videoId)) {
        vttIntervalOnlyEditIdSet.add(e.videoId);
      }
    }

    for (const item of indexedEdits(activeEditItems, sourceCuesByKey, sourceMetaByKey, recapWindow)) {
      const { edit, editCues, calWin, compilationEdit, knownDatesOnly, grams, index, primary, older } = item;
      const isShortEdit = Boolean(edit.isShort);
      const isTargetedLocal = Boolean(knownDatesOnly && knownDatesOnly.size > 0);
      editsWithSources++;
      comparedEditSet.add(edit.videoId);
      const comparableSourceSet = new Set([...primary.keys(), ...older.keys()]);
      comparablePairsCount += comparableSourceSet.size;
      const runStage = sourceDates => {
        if (!sourceDates.size) return [];
        const inverted = new Map();
        for (const gram of grams) {
          const posts = index.get(gram);
          if (!posts) continue;
          const eligible = [];
          for (const post of posts) {
            if (sourceDates.has(post.sourceId)) eligible.push(post);
            if (eligible.length > DEFAULT_MAX_POSTINGS) break;
          }
          if (eligible.length && eligible.length <= DEFAULT_MAX_POSTINGS) inverted.set(gram, eligible);
        }
        return extractDisjointAlignedMatches(editCues, inverted, {
          sourceDates,
          publishedOn: edit.publishedOn,
          title: edit.title,
          isShort: isShortEdit,
          maxMatches: isShortEdit ? 2 : (compilationEdit ? 8 : 6),
          rejectTies: Boolean(recapWindow || isShortEdit),
          broadcastKeys,
          ...(isShortEdit ? {
            minDistinctGramsOverride: 20,
            minAlignedCuesOverride: 2,
            minAlignedSpanSecOverride: 4.2,
          } : isTargetedLocal ? {
            minDistinctGramsOverride: MIN_TARGETED_LOCAL_DISTINCT_GRAMS,
            minAlignedCuesOverride: MIN_TARGETED_LOCAL_ALIGNED_CUES,
            minAlignedSpanSecOverride: MIN_TARGETED_LOCAL_ALIGNED_SPAN_SEC,
          } : {}),
        }).map((m) => ({
          ...m,
          meta: sourceMetaByKey.get(m.sourceId),
        }));
      };

      let accepted = runStage(primary);
      if (!accepted.length && older.size) accepted = runStage(older);
      if (isShortEdit) {
        let shortRival = null;
        if (accepted.length > 1) {
          const top1 = accepted[0];
          const top2 = accepted[1];
          const k1 = top1.meta?.broadcast?.broadcastKey || top1.broadcastDate;
          const k2 = top2.meta?.broadcast?.broadcastKey || top2.broadcastDate;
          if (k1 !== k2) {
            if (top1.clusterDistinctGrams < top2.clusterDistinctGrams * 1.4) {
              accepted = [];
            } else {
              shortRival = top2;
              accepted = [top1];
            }
          } else {
            accepted = [top1];
          }
        }
        // Jump-cut Short gate: 3+ cues / 20g / 6.0s span (1.4x rival dominance), OR
        // 2-cue burst with >=26g / 4.2s span and 1.8x rival dominance.
        accepted = accepted.filter((m) => {
          const cuesCnt = Number(m.nonOverlappingCues || 0);
          if (cuesCnt >= 3 && m.clusterDistinctGrams >= 20 && m.alignedSpanSec >= 6.0) return true;
          if (cuesCnt >= 2 && m.clusterDistinctGrams >= 26 && m.alignedSpanSec >= 4.2 && (!shortRival || m.clusterDistinctGrams >= shortRival.clusterDistinctGrams * 1.8)) return true;
          return false;
        });
      } else {
        const minFinalAlignedCues = isTargetedLocal
          ? MIN_TARGETED_LOCAL_ALIGNED_CUES
          : (calWin.isCompilation && calWin.startDate && calWin.endDate)
            ? MIN_COMPILATION_ALIGNED_CUES
            : MIN_VERIFIED_ALIGNED_CUES;
        accepted = accepted.filter((m) => Number(m.nonOverlappingCues || 0) >= minFinalAlignedCues);
      }
      if (!accepted.length) {
        // Save sub-threshold caption hints (>=10 grams) for Stage 2 hybrid audio confirmation.
        const allDates = new Map([...older, ...primary]);
        if (allDates.size) {
          const hInv = new Map();
          for (const gram of grams) {
            const posts = index.get(gram);
            if (!posts) continue;
            const eligible = [];
            for (const post of posts) {
              if (allDates.has(post.sourceId)) eligible.push(post);
              if (eligible.length > DEFAULT_MAX_POSTINGS) break;
            }
            if (eligible.length && eligible.length <= DEFAULT_MAX_POSTINGS) hInv.set(gram, eligible);
          }
          const hints = collectCaptionAudioHints(editCues, hInv, { sourceDates: allDates, publishedOn: edit.publishedOn, minDistinctGrams: 10, maxHints: 3 });
          if (hints.length) {
            captionHintsByEdit.set(edit.videoId, hints.map((h) => ({ ...h, meta: sourceMetaByKey.get(h.sourceId) })));
          }
        }
        unalignedComparableEdits += 1;
        const incPartial = partials.get(edit.videoId);
        const compRec = buildComparisonRecord({
          editId: edit.videoId,
          hasEditVtt: true,
          comparedSourceIds: [...comparableSourceSet],
          outcomeBase: 'unaligned',
          intervalsCount: 0,
          priorComp: incPartial?.mode === 'incremental_vtt' ? incPartial.priorComp : null,
        });
        if (compRec.comparedNominatedSourceIds.length > 0) nominatedComparisonsExecutedCount += 1;
        if (compRec.cacheOnlyBroadComparison) cacheOnlyComparisonsCount += 1;
        if (compRec.pendingNominatedSourceIds.length > 0) pendingNominatedEditsCount += 1;
        comparisonsMap[edit.videoId] = compRec;
        ledgerDirty = true;
        continue;
      }

      // Deduplicate by resolved broadcastKey + sourceVideoId so split replays on one broadcast
      // both keep their exact timestamp intervals, while picking one primary match per broadcast for partial checks.
      const dedupByBroadcast = new Map();
      const dedupBySourceAndBroadcast = new Map();
      for (const m of accepted) {
        const bKey = m.meta?.broadcast?.broadcastKey || `${m.meta?.sourcePlatform}:${m.meta?.sourceVideoId}:${m.broadcastDate}`;
        const sbKey = `${bKey}\0${m.meta?.sourcePlatform || 'youtube'}\0${m.meta?.sourceVideoId || m.sourceId}`;
        if (!dedupByBroadcast.has(bKey)) dedupByBroadcast.set(bKey, m);
        if (!dedupBySourceAndBroadcast.has(sbKey)) dedupBySourceAndBroadcast.set(sbKey, m);
      }
      const partial = partials.get(edit.videoId);
      const isIncrementalVtt = partial?.mode === 'incremental_vtt';
      if (partial && !isIncrementalVtt) {
        // The previous source must still align. A newly added day must be
        // independent of every stored edit interval, including old cut points.
        if (!partial.rows.every(iv => {
          const m = dedupByBroadcast.get(iv.broadcast_id);
          return m && m.meta.sourcePlatform === iv.source_platform && m.meta.sourceVideoId === iv.source_video_id &&
            m.intervals.some(i => {
              const consistent = (a,b,x,y) => Math.min(b,y) - Math.max(a,x) >= (b-a)/2;
              return consistent(iv.edit_start_sec,iv.edit_end_sec,i.editStartSec,i.editEndSec) &&
                consistent(iv.source_start_sec,iv.source_end_sec,i.sourceStartSec,i.sourceEndSec) &&
                Math.abs((i.sourceStartSec-i.editStartSec) - (iv.source_start_sec-iv.edit_start_sec)) <= DEFAULT_BUCKET_SECONDS;
            });
        })) continue;
        for (const key of partial.keys) dedupByBroadcast.delete(key);
      }
      const uniqueAccepted = [...dedupBySourceAndBroadcast.values()].filter((m) => {
        const bKey = m.meta?.broadcast?.broadcastKey || `${m.meta?.sourcePlatform}:${m.meta?.sourceVideoId}:${m.broadcastDate}`;
        return !partial || (isIncrementalVtt
          ? (!partial.previousComparedSet?.has(m.sourceId) || partial.promotedSourceSet?.has(m.sourceId))
          : !partial.keys.has(bKey));
      });
      if (partial && !isIncrementalVtt && new Set(uniqueAccepted.map(m => m.meta.broadcast.date)).size !== uniqueAccepted.length) continue;
      if (!uniqueAccepted.length || (partial && !isIncrementalVtt && uniqueAccepted.some(m =>
        edit.meta.broadcastDates.includes(m.meta.broadcast.date) ||
        m.intervals.some(i => partial.rows.some(iv => i.editStartSec < iv.edit_end_sec && i.editEndSec > iv.edit_start_sec))))) continue;
      const prior = chapterLinks.get(edit.videoId);
      if ((prior || partial) && uniqueAccepted.some(({ meta }) => meta.broadcast?.protected || protectedCuration(meta.broadcast?.broadcastKey))) continue;

      const editJob = editJobsMap.get(edit.videoId);
      const editHostHint = editJob?.hostHint || effectiveHostHints?.[edit.videoId] || null;
      const srcRoleMap = new Map((editJob?.sources || []).map((s) => [`youtube:${s.replay.videoId}`, s.candidateRole || 'candidate']));
      for (const ctrlSid of (editJob?.comparisonControlSourceIds || [])) {
        srcRoleMap.set(ctrlSid, 'comparison_control');
      }
      for (const nomSid of (editJob?.nominatedSourceIds || [])) {
        if (!srcRoleMap.has(nomSid)) srcRoleMap.set(nomSid, 'primary');
      }
      const hasPendingPrimary = Boolean(
        (editJob?.nominatedBroadcastsWithoutSource?.length || 0) > 0
        || (editJob?.sources || []).some((s) => s.candidateRole === 'primary' && !comparableSourceSet.has(`youtube:${s.replay.videoId}`)),
      );
      for (const m of uniqueAccepted) {
        const sk = `${m.meta?.sourcePlatform || 'youtube'}:${m.meta?.sourceVideoId || m.sourceId}`;
        const bk = m.meta?.broadcast?.broadcastKey || '';
        const role = srcRoleMap.get(sk)
          || ((editJob?.comparisonControlIds?.includes(m.meta?.sourceVideoId) || editJob?.comparisonControlBroadcastKeys?.includes(bk))
              ? 'comparison_control'
              : ((editJob?.excludedCandidateIds?.includes(m.meta?.sourceVideoId) || editJob?.excludedBroadcastKeys?.includes(bk))
                  ? 'excluded'
                  : 'candidate'));
        m._candidateRole = role;
        m._evidence = classifyMatchedSourceAttribution({
          match: m,
          editCues,
          sourceCues: sourceCuesByKey.get(m.sourceId) || [],
          editDurationSeconds: edit.durationSeconds,
          candidateRole: role,
          hasPendingPrimary,
          hostHint: editHostHint,
        });
      }

      const episodeMatches = uniqueAccepted.filter((m) => !m._evidence.intervalOnlyClip);
      const intervalOnlyMatches = uniqueAccepted.filter((m) => m._evidence.intervalOnlyClip);
      const priorHasEpisodeRel = (relByVideo.get(edit.videoId) || []).some((r) => r.relation === 'broadcast_edit');
      const episodeBroadcastKeys = new Set(
        episodeMatches.map((m) => m.meta?.broadcast?.broadcastKey || `${m.meta?.sourcePlatform}:${m.meta?.sourceVideoId}:${m.broadcastDate}`),
      );
      const distinctEpisodeBroadcastCount = episodeBroadcastKeys.size;
      const episodeTier = ((partial && partial.keys.size > 0) || compilationEdit || distinctEpisodeBroadcastCount > 1 || (priorHasEpisodeRel && distinctEpisodeBroadcastCount > 0))
        ? 'multi_broadcast_segments'
        : 'single_broadcast_primary';
      const allSourcesSessionVerified = episodeMatches.length > 0 && episodeMatches.every((m) =>
        m.meta?.sourcePlatform === 'chzzk' || m.meta?.replayAttributionTier === 'verified_session',
      );
      const priorHasInferredEpisodeIv = Boolean(partial?.rows?.some((r) =>
        r.attribution_tier !== 'partial_interval_only'
        && r.attribution_tier !== 'interval_only_clip'
        && r.assembly_revision === 'vtt-8gram-replay-session-inferred-v2',
      ));
      const priorWasSessionInferred = Boolean(partial && edit.meta?.matchProof === 'vtt_8gram_replay_verified_session_inferred');
      const effSessionVerified = Boolean(
        allSourcesSessionVerified && !priorHasInferredEpisodeIv && !priorWasSessionInferred,
      );
      const touchedDates = new Map();

      for (const m of episodeMatches) {
        const meta = m.meta;
        const linkedDate = meta?.broadcast?.date || m.broadcastDate || '';
        if (!linkedDate) continue;
        if (!touchedDates.has(linkedDate)) {
          const targetKey = meta?.broadcast?.broadcastKey || (meta?.broadcast?.vodId ? `chzzk:${meta.broadcast.vodId}` : `youtube:${meta?.sourceVideoId}`);
          const targetTag = `target:${targetKey}`;
          const isInferredSessionSource = meta?.sourcePlatform === 'youtube' && meta?.replayAttributionTier === 'inferred_session';
          touchedDates.set(
            linkedDate,
            isInferredSessionSource
              ? `${targetTag} replay_vtt_verified:${meta.sourceVideoId} session_inferred (${m.nonOverlappingCues} cues, ${m.clusterDistinctGrams} distinct 8-grams)`
              : `${targetTag} Cue-aligned transcript verified (${m.nonOverlappingCues} cues, ${m.clusterDistinctGrams} distinct 8-grams)`,
          );
        }
      }
      if (!touchedDates.size && !intervalOnlyMatches.length) continue;

      let editIntervalsAdded = 0;
      let editNewIntervalsInserted = 0;
      const alignedEvidenceList = [];
      await store.withTransaction(async () => {
        if (recapWindow && store.sqlite.prepare('PRAGMA data_version').get().data_version !== startVersion) {
          sourceChanged = true;
          return;
        }
        if (prior && touchedDates.size > 0 && !touchedDates.has(prior.local_date)) {
          store.sqlite.prepare(`DELETE FROM dayline_archive_relations
            WHERE platform='youtube' AND video_id=? AND relation='broadcast_edit' AND local_date=? AND evidence=?`)
            .run(edit.videoId, prior.local_date, prior.evidence);
        }
        if (episodeMatches.length > 0 && touchedDates.size > 0 && ['short_unique_window_inferred', 'adult_vod_clue_inferred'].includes(String(edit.meta?.matchProof || ''))) {
          for (const staleRel of (relByVideo.get(edit.videoId) || []).filter((r) => r.relation === 'broadcast_edit' && !touchedDates.has(r.local_date) && /strict_vodmatch_lite:(short_unique_window_inferred|adult_vod_clue_inferred)/.test(String(r.evidence || '')))) {
            store.sqlite.prepare(`DELETE FROM dayline_archive_relations
              WHERE platform='youtube' AND video_id=? AND relation='broadcast_edit' AND local_date=? AND evidence=?`)
              .run(edit.videoId, staleRel.local_date, staleRel.evidence);
          }
        }
        for (const m of uniqueAccepted) {
          const meta = m.meta;
          const linkedDate = meta?.broadcast?.date || m.broadcastDate || '';
          if (!linkedDate) continue;
          const srcPlatform = meta?.sourcePlatform || 'youtube';
          const srcVideoId = meta?.sourceVideoId || m.sourceId;
          const bId = meta?.broadcast?.broadcastKey || `youtube:${srcVideoId}`;
          const refAssetId = meta?.refAssetId || m.sourceId;
          const isInferredSessionSource = srcPlatform === 'youtube' && meta?.replayAttributionTier === 'inferred_session';
          const rowTier = m._evidence.intervalOnlyClip ? 'partial_interval_only' : episodeTier;
          alignedEvidenceList.push({
            sourceKey: `${srcPlatform}:${srcVideoId}`,
            broadcastKey: bId,
            broadcastDate: linkedDate,
            candidateRole: m._candidateRole || 'candidate',
            attributionTier: rowTier,
            ...m._evidence,
          });

          for (let idx = 0; idx < m.intervals.length; idx += 1) {
            const iv = m.intervals[idx];
            const existingMatchingIv = isIncrementalVtt
              ? partial?.rows?.find((existingIv) =>
                  existingIv.source_platform === srcPlatform
                  && existingIv.source_video_id === srcVideoId
                  && Math.min(existingIv.edit_end_sec, iv.editEndSec) > Math.max(existingIv.edit_start_sec, iv.editStartSec),
                )
              : null;
            const canUpgradeExistingControlIv = Boolean(
              existingMatchingIv
              && existingMatchingIv.attribution_tier === 'partial_interval_only'
              && partial?.promotedSourceSet?.has(`${srcPlatform}:${srcVideoId}`)
              && rowTier !== 'partial_interval_only',
            );
            if (existingMatchingIv && !canUpgradeExistingControlIv) {
              continue;
            }
            const ivId = (canUpgradeExistingControlIv && existingMatchingIv?.interval_id)
              ? existingMatchingIv.interval_id
              : `vtt_${createHash('sha1').update(`${edit.videoId}:${srcPlatform}:${srcVideoId}:${idx}:${iv.editStartSec}`).digest('hex').slice(0, 14)}`;
            await store.DB.prepare(`
              INSERT INTO dayline_vodmatch_intervals
                (interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id,
                 source_id, reference_asset_id, edit_start_sec, edit_end_sec, source_start_sec, source_end_sec,
                 attribution_tier, assembly_job_id, assembly_revision, media_signature, status, updated_at)
              VALUES (?, 'youtube', ?, ?, ?, ?, 'vtt-align', ?, ?, ?, ?, ?, ?, 'cva-dayline-vtt', ?, ?, 'verified', ?)
              ON CONFLICT(interval_id) DO UPDATE SET
                broadcast_id = excluded.broadcast_id,
                edit_end_sec = excluded.edit_end_sec,
                source_end_sec = excluded.source_end_sec,
                attribution_tier = excluded.attribution_tier,
                assembly_revision = excluded.assembly_revision,
                status = 'verified',
                updated_at = excluded.updated_at
            `).bind(
              ivId,
              edit.videoId,
              srcPlatform,
              srcVideoId,
              bId,
              refAssetId,
              iv.editStartSec,
              iv.editEndSec,
              iv.sourceStartSec,
              iv.sourceEndSec,
              rowTier,
              isInferredSessionSource ? 'vtt-8gram-replay-session-inferred-v2' : 'vtt-8gram-v2',
              `8gram:${m.clusterDistinctGrams}:cues:${m.nonOverlappingCues}`,
              nowIso,
            ).run();
            totalIntervals += 1;
            editIntervalsAdded += 1;
            if (!canUpgradeExistingControlIv) editNewIntervalsInserted += 1;
          }
        }

        if (episodeMatches.length > 0 && touchedDates.size > 0) {
          for (const [dt, evText] of touchedDates.entries()) {
            await store.DB.prepare(`
              INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
              VALUES ('youtube', ?, ?, 'broadcast_edit', ?, ?)
              ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence
            `).bind(edit.videoId, dt, `https://www.youtube.com/watch?v=${edit.videoId}`, evText).run();
          }

          // Preserve Tier 3 distinction: mixed verified_session + inferred_session compilations MUST keep
          // whole-edit match_status = 'inferred' while each relation/interval row retains its exact provenance.
          const isTierBInferredPrev = ['short_unique_window_inferred', 'adult_vod_clue_inferred'].includes(String(edit.meta?.matchProof || ''));
          const previousDates = !prior && !isTierBInferredPrev && Array.isArray(edit.meta.broadcastDates) ? edit.meta.broadcastDates : [];
          const mergedDates = [...new Set([...previousDates, ...touchedDates.keys()])].sort();
          const previousKeys = !prior && !isTierBInferredPrev && isTargetedLocal && Array.isArray(edit.meta.broadcastKeys) ? edit.meta.broadcastKeys : [];
          const mergedKeys = [...new Set([...(partial?.keys || []), ...previousKeys, ...episodeBroadcastKeys])];
          const statusVal = effSessionVerified
            ? ((mergedKeys.length > 1 || mergedDates.length > 1 || compilationEdit) ? 'multi_broadcast' : 'verified_broadcast')
            : 'inferred';
          const verifiedReplayVideoIds = [...new Set([
            ...(Array.isArray(edit.meta.verifiedReplayVideoIds) ? edit.meta.verifiedReplayVideoIds : []),
            ...episodeMatches.filter((m) => m.meta?.sourcePlatform === 'youtube').map((m) => m.meta?.sourceVideoId).filter(Boolean),
          ])];
          const nextMeta = {
            ...edit.meta,
            matchStatus: statusVal,
            matchProof: effSessionVerified ? 'vtt_8gram_offset_shortlist' : 'vtt_8gram_replay_verified_session_inferred',
            broadcastDates: mergedDates,
            ...(verifiedReplayVideoIds.length ? { verifiedReplayVideoIds } : {}),
          };
          delete nextMeta.vodmatchIntervalOnly;
          delete nextMeta.agentStandaloneLocked;
          if (prior || partial || !effSessionVerified || mergedKeys.length > 0) {
            nextMeta.broadcastKeys = mergedKeys;
          }
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(statusVal, JSON.stringify(nextMeta), edit.videoId).run();
        } else if (!priorHasEpisodeRel) {
          // Fact A + Fact B verified, Fact C representative episode attribution NOT auto-adopted:
          // preserve intervals (`interval_only_clip`) without writing representative episode dates.
          vttIntervalOnlyEditIdSet.add(edit.videoId);
          const nextMeta = { ...edit.meta };
          delete nextMeta.broadcastDates;
          delete nextMeta.broadcastKeys;
          delete nextMeta.verifiedReplayVideoIds;
          nextMeta.matchStatus = 'unmatched';
          nextMeta.matchProof = 'vtt_interval_only_needs_episode_review';
          nextMeta.vodmatchIntervalOnly = true;
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = 'unmatched', metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(JSON.stringify(nextMeta), edit.videoId).run();
        }
      });

      if (sourceChanged) break;
      const knownSeconds = eligibleBroadcasts.reduce((sum,b) =>
        sum + (partial?.keys.has(b.broadcastKey) || episodeBroadcastKeys.has(b.broadcastKey) ? b.durationSeconds : 0),0);
      if (episodeMatches.length > 0 && !replayExceedsSource(edit.durationSeconds,knownSeconds)) awaiting.delete(edit.videoId);
      if (episodeMatches.length > 0) {
        vttAlignedEditIdSet.add(edit.videoId);
        alignedEdits += 1;
        if (effSessionVerified) alignedSessionVerifiedEdits += 1;
        else alignedSessionInferredEdits += 1;
        captionNewlyLinkedSet.add(edit.videoId);
      }
      const alignedRec = buildComparisonRecord({
        editId: edit.videoId,
        hasEditVtt: true,
        comparedSourceIds: [...comparableSourceSet],
        outcomeBase: episodeMatches.length > 0 ? 'aligned' : 'interval_only_clip',
        sessionVerified: episodeMatches.length > 0 ? effSessionVerified : false,
        intervalsCount: editNewIntervalsInserted,
        alignedIntervalEvidence: alignedEvidenceList,
        priorComp: isIncrementalVtt ? partial.priorComp : null,
      });
      if (alignedRec.comparedNominatedSourceIds.length > 0) nominatedComparisonsExecutedCount += 1;
      comparisonsMap[edit.videoId] = alignedRec;
      ledgerDirty = true;
    }

    for (const edit of unmatchedEdits) {
      if (comparedEditSet.has(edit.videoId)) continue;
      const hasEdit = hasCachedVtt(edit.videoId);
      const reason = editsWithoutOriginalReasonsMap.get(edit.videoId);
      const outcomeBase = reason
        ? 'no_source_candidates'
        : (!hasEdit ? 'no_edit_vtt' : 'no_source_vtt');
      const incPartial = partials.get(edit.videoId);
      const uncomparedRec = buildComparisonRecord({
        editId: edit.videoId,
        hasEditVtt: hasEdit,
        comparedSourceIds: [],
        outcomeBase,
        noSourceReason: reason || null,
        intervalsCount: 0,
        priorComp: incPartial?.mode === 'incremental_vtt' ? incPartial.priorComp : null,
      });
      if (uncomparedRec.pendingNominatedSourceIds.length > 0) pendingNominatedEditsCount += 1;
      comparisonsMap[edit.videoId] = uncomparedRec;
      ledgerDirty = true;
    }
    if (ledgerDirty && (recapWindow || !vttByVideoId)) {
      attemptLedger._comparisons = comparisonsMap;
      await writeVttAttemptLedger(vttCacheDir, attemptLedger).catch(() => {});
    }

    // Stage 2: Pure-JS 8 kHz spectral+PCM audio matcher for remaining unmatched & caption-blocked edits/Shorts.
    // Unlocks in recapWindow whenever tool downloads are permitted (even though runRecapCaptions sets skipDownload:true for its caption loop).
    let audioAlignedEdits = 0;
    let audioIntervalsAdded = 0;
    const adultAudioUnavailableByEdit = new Map();
    const allowStage2Audio = !vttByVideoId
      && enableAudio !== false
      && maxAudioSources > 0
      && (recapWindow ? (typeof fetch === 'function' && !recapWindow.noToolDownloads) : !skipDownload);
    const noSourceVtt = !youtubeVodChannelId || (replaysWithVtt + chzzkCuesLoaded) === 0;
    let effMaxAudioSources = resolveEffectiveMaxAudioSources({ maxAudioSources, recapWindow, runnerBlocked, noSourceVtt });
    const ffmpegAvailable = allowStage2Audio ? await probeFfmpegAvailable() : await probeFfmpegAvailable().catch(() => false);
    const unwrapYtDlpPath = (val) => {
      if (!val) return '';
      if (typeof val === 'string') return val.trim();
      return String(val.binaryPath || val.bin || val.path || '').trim();
    };
    const audioYtDlp = (allowStage2Audio || !recapWindow)
      ? (unwrapYtDlpPath(ytDlpBin)
          || unwrapYtDlpPath(resolvedRecapRunner)
          || unwrapYtDlpPath(recapWindow?.runner)
          || unwrapYtDlpPath(await installedYtDlp().catch(() => null))
          || (!recapWindow?.noToolDownloads
              ? unwrapYtDlpPath(await workspaceYtDlp(workspaceDir, { allowDownload: false }).catch(() => null))
              : ''))
      : '';
    if (allowStage2Audio && ffmpegAvailable) {
      const effAudioCacheDir = audioCacheDir || join(paths.stateDir, 'audio-desc-cache');
      const cachedSourceKeySet = new Set();
      try {
        const cacheFiles = await readdir(effAudioCacheDir);
        for (const f of cacheFiles) {
          const m = f.match(/^(youtube|chzzk)-([A-Za-z0-9_-]+)\.v1\.bin$/);
          if (m) cachedSourceKeySet.add(`${m[1]}:${m[2]}`);
        }
      } catch {
        // Optional cache dir may not exist yet.
      }
      // Build fast map of broadcastKey -> playable linked YouTube replay IDs so Chzzk-only broadcasts route to Chzzk 144p MP4 directly.
      const linkedPlayableYtReplayBks = new Set();
      for (const rep of replays) {
        if (rep.playbackStatus !== 'playable') continue;
        const bList = replayBroadcastsMap.get(rep.videoId) || (replayBroadcastMap.get(rep.videoId) ? [replayBroadcastMap.get(rep.videoId)] : []);
        for (const b of bList) {
          if (b?.broadcastKey) linkedPlayableYtReplayBks.add(b.broadcastKey);
        }
      }
      const chzzkOnlyMode = !youtubeVodChannelId || linkedPlayableYtReplayBks.size === 0;
      const CHZZK_ONLY_PRECACHE_CAP = 48;
      const tokenizeForAudioRank = (text) => new Set(
        String(text || '')
          .normalize('NFKC')
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
          .split(/\s+/)
          .filter((t) => t.length >= 2),
      );
      const effMaxChzzkPrecacheMs = Number.isFinite(maxChzzkPrecacheMs)
        ? Math.max(0, Number(maxChzzkPrecacheMs))
        : (Number.isFinite(recapWindow?.maxChzzkPrecacheMs)
            ? Math.max(0, Number(recapWindow.maxChzzkPrecacheMs))
            : (recapWindow?.automatic ? 60_000 : 240_000));
      const rawPlayableChzzk = chzzkOnlyMode
        ? eligibleBroadcasts
            .filter((b) => b?.vodId && !b.adult && b.date)
            .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
            .slice(0, CHZZK_ONLY_PRECACHE_CAP)
        : [];
      const minPlayableChzzkDate = rawPlayableChzzk.length
        ? rawPlayableChzzk.map((b) => b.date).sort()[0]
        : '';
      if (chzzkOnlyMode && rawPlayableChzzk.length > 0 && effMaxAudioSources < rawPlayableChzzk.length + 8) {
        effMaxAudioSources = rawPlayableChzzk.length + 8;
      }

      let audioSourceDownloads = 0;
      let audioLongQueryDownloads = 0;
      let audioShortQueryDownloads = 0;
      let maxAudioLongQueries = effMaxAudioSources * 2;
      let maxAudioShortQueries = effMaxAudioSources * 4;
      const srcDescCache = new Map();
      const setBoundedSrcCache = (key, val) => {
        if (srcDescCache.has(key)) srcDescCache.delete(key);
        else if (srcDescCache.size >= (chzzkOnlyMode ? 64 : 20)) srcDescCache.delete(srcDescCache.keys().next().value);
        srcDescCache.set(key, val);
      };
      const getAudioSource = async (srcPlatform, srcVideoId, broadcast, replayTier = 'verified_session', { cacheOnly = false } = {}) => {
        const sk = `${srcPlatform}:${srcVideoId}`;
        if (srcDescCache.has(sk)) {
          const existing = srcDescCache.get(sk);
          setBoundedSrcCache(sk, existing);
          return existing;
        }
        let desc = await readCachedAudioDescriptors(effAudioCacheDir, srcPlatform, srcVideoId);
        if (!desc) {
          if (cacheOnly) return null;
          if (audioSourceDownloads >= effMaxAudioSources) return null;
          if (srcPlatform === 'youtube' && !audioYtDlp) return null;
          const res = await ensureAudioDescriptors({ platform: srcPlatform, videoId: srcVideoId, cacheDir: effAudioCacheDir, ytDlpBin: audioYtDlp });
          if (!res?.metaRejected) {
            audioSourceDownloads += 1;
          }
          if (!res?.ok || !res.desc) {
            const failObj = {
              _unavailableReason: res?.reason || 'unavailable',
              metaRejected: Boolean(res?.metaRejected),
            };
            setBoundedSrcCache(sk, failObj);
            return failObj;
          }
          cachedSourceKeySet.add(sk);
          desc = res.desc;
        }
        const entry = {
          sourceId: sk,
          broadcastKey: broadcast?.broadcastKey || sk,
          broadcastDate: broadcast?.date || '',
          sourcePlatform: srcPlatform,
          sourceVideoId: srcVideoId,
          broadcast,
          replayTier,
          desc,
          index: buildAudioShingleIndex(desc),
        };
        setBoundedSrcCache(sk, entry);
        return entry;
      };

      const activeActivityNames = (() => {
        try {
          return store.sqlite.prepare(`SELECT title FROM dayline_activities WHERE withdrawn = 0`).all().map((a) => String(a.title || '').trim()).filter(Boolean);
        } catch { return []; }
      })();
      const remainingCandidates = unmatchedEdits.filter((e) =>
        !vttAlignedEditIdSet.has(e.videoId)
        && !(vttIntervalOnlyEditIdSet.has(e.videoId) && !captionHintsByEdit.has(e.videoId))
        && !partials.has(e.videoId)
        && e.playbackStatus === 'playable'
        && !isStandaloneMusicOrOffstream(String(e.title || ''), { activityNames: activeActivityNames }),
      );
      // Track B (Chzzk-only channels): rank playable non-adult Chzzk VODs by causal edit relevance
      // (already-cached first, then title/category overlap + recent longform/'같이 보기' hits)
      // and pre-cache within a bounded wall-clock budget so one-touch never hangs for 60+ minutes.
      const broadcastTokenMap = new Map();
      const getBroadcastTokens = (b) => {
        const key = b.vodId || b.broadcastKey;
        let toks = broadcastTokenMap.get(key);
        if (!toks) {
          toks = tokenizeForAudioRank(`${b.title || ''} ${(b.categories || []).join(' ')}`);
          broadcastTokenMap.set(key, toks);
        }
        return toks;
      };
      const editTokenMap = new Map();
      const getEditTokens = (e) => {
        let toks = editTokenMap.get(e.videoId);
        if (!toks) {
          toks = tokenizeForAudioRank(e.title);
          editTokenMap.set(e.videoId, toks);
        }
        return toks;
      };
      const countTokenOverlap = (aSet, bSet) => {
        let n = 0;
        for (const t of aSet) if (bSet.has(t)) n += 1;
        return n;
      };
      const isLongWatchEdit = (e) => Number(e.durationSeconds || e.meta?.durationSeconds || 0) >= 1800
        || /같이\s*보기|풀버전|full|스토리|이벤스/i.test(String(e.title || ''));
      const playableChzzkBroadcasts = chzzkOnlyMode && rawPlayableChzzk.length > 0
        ? rawPlayableChzzk
            .map((b) => {
              const cached = cachedSourceKeySet.has(`chzzk:${b.vodId}`);
              const bToks = getBroadcastTokens(b);
              let score = 0;
              for (const e of remainingCandidates) {
                if (!e.publishedOn) continue;
                const lag = dateDiffDays(e.publishedOn, b.date);
                if (lag == null || lag < 0 || lag > 14) continue;
                const overlap = countTokenOverlap(getEditTokens(e), bToks);
                if (overlap > 0) {
                  score += 40;
                  if (lag <= 3 && isLongWatchEdit(e)) score += 25;
                } else if (lag <= 3) {
                  score += 10;
                }
              }
              if (Number(b.durationSeconds || 0) > 10 * 3600) score -= 5;
              return { b, cached, score };
            })
            .sort((a, z) => (Number(z.cached) - Number(a.cached))
              || (z.score - a.score)
              || String(z.b.date || '').localeCompare(String(a.b.date || '')))
            .map((x) => x.b)
        : [];
      if (chzzkOnlyMode && playableChzzkBroadcasts.length > 0) {
        const precacheStartMs = Date.now();
        let uncachedPrecachedCount = 0;
        for (const b of playableChzzkBroadcasts) {
          const isAlreadyCached = cachedSourceKeySet.has(`chzzk:${b.vodId}`);
          if (!isAlreadyCached) {
            if (audioSourceDownloads >= effMaxAudioSources) break;
            if (uncachedPrecachedCount >= 1 && (Date.now() - precacheStartMs) >= effMaxChzzkPrecacheMs) break;
          }
          const entry = await getAudioSource('chzzk', b.vodId, b, 'verified_session', { cacheOnly: false });
          if (!isAlreadyCached && entry && !entry._unavailableReason) {
            uncachedPrecachedCount += 1;
          }
        }
      }

      const chzzkEditRankMap = new Map();
      if (chzzkOnlyMode && playableChzzkBroadcasts.length > 0) {
        for (const e of remainingCandidates) {
          let cachedOverlapScore = 0;
          let cachedAny = 0;
          let playableOverlapScore = 0;
          const eToks = getEditTokens(e);
          const durSec = Number(e.durationSeconds || e.meta?.durationSeconds || 0);
          for (const b of playableChzzkBroadcasts) {
            if (!e.publishedOn) continue;
            const lag = dateDiffDays(e.publishedOn, b.date);
            if (lag == null || lag < 0 || lag > 21) continue;
            const overlap = countTokenOverlap(eToks, getBroadcastTokens(b));
            const isCached = cachedSourceKeySet.has(`chzzk:${b.vodId}`);
            const pScore = overlap * 20 + (lag <= 3 ? 25 : 5) + (durSec >= 1800 ? 20 : 0);
            if (pScore > playableOverlapScore) playableOverlapScore = pScore;
            if (isCached) {
              cachedAny = 1;
              if (overlap > 0) {
                const cScore = overlap * 20 + (lag <= 3 ? 30 : 10) + (durSec >= 1800 ? 25 : 0);
                if (cScore > cachedOverlapScore) cachedOverlapScore = cScore;
              }
            }
          }
          const inRecent = Boolean(minPlayableChzzkDate && e.publishedOn && e.publishedOn >= minPlayableChzzkDate);
          chzzkEditRankMap.set(e.videoId, { cachedOverlapScore, cachedAny, playableOverlapScore, inRecent });
        }
      }
      const sortAudioQueue = (a, b) => {
        if (chzzkOnlyMode && playableChzzkBroadcasts.length > 0) {
          const ra = chzzkEditRankMap.get(a.videoId) || { cachedOverlapScore: 0, cachedAny: 0, playableOverlapScore: 0, inRecent: false };
          const rb = chzzkEditRankMap.get(b.videoId) || { cachedOverlapScore: 0, cachedAny: 0, playableOverlapScore: 0, inRecent: false };
          const aCachedHasOverlap = Number(ra.cachedOverlapScore > 0);
          const bCachedHasOverlap = Number(rb.cachedOverlapScore > 0);
          if (bCachedHasOverlap !== aCachedHasOverlap) return bCachedHasOverlap - aCachedHasOverlap;
          if (rb.cachedOverlapScore !== ra.cachedOverlapScore) return rb.cachedOverlapScore - ra.cachedOverlapScore;
          if (rb.cachedAny !== ra.cachedAny) return rb.cachedAny - ra.cachedAny;
          if (rb.playableOverlapScore !== ra.playableOverlapScore) return rb.playableOverlapScore - ra.playableOverlapScore;
          if (Number(rb.inRecent) !== Number(ra.inRecent)) return Number(rb.inRecent) - Number(ra.inRecent);
        }
        return (Number(b.viewCount || 0) - Number(a.viewCount || 0))
          || String(b.publishedOn || '').localeCompare(String(a.publishedOn || ''));
      };
      if (chzzkOnlyMode && audioYtDlp && minPlayableChzzkDate) {
        const recentWindowLongCount = remainingCandidates.filter((e) => !e.isShort && e.publishedOn && e.publishedOn >= minPlayableChzzkDate).length;
        const recentWindowShortCount = remainingCandidates.filter((e) => e.isShort && e.publishedOn && e.publishedOn >= minPlayableChzzkDate).length;
        maxAudioLongQueries = Math.max(maxAudioLongQueries, Math.min(120, recentWindowLongCount));
        maxAudioShortQueries = Math.max(maxAudioShortQueries, Math.min(48, recentWindowShortCount));
      }
      const hintLongEdits = remainingCandidates.filter((e) => !e.isShort && captionHintsByEdit.has(e.videoId)).sort(sortAudioQueue);
      const targetedLongEdits = remainingCandidates.filter((e) => !e.isShort && !captionHintsByEdit.has(e.videoId) && targetedEditDatesMap.has(e.videoId)).sort(sortAudioQueue);
      const hintShortEdits = remainingCandidates.filter((e) => e.isShort && captionHintsByEdit.has(e.videoId)).sort(sortAudioQueue);
      const noVttLongEdits = remainingCandidates.filter((e) => !e.isShort && !captionHintsByEdit.has(e.videoId) && !targetedEditDatesMap.has(e.videoId)).sort(sortAudioQueue);
      const remainingShortEdits = remainingCandidates.filter((e) => e.isShort && !captionHintsByEdit.has(e.videoId)).sort(sortAudioQueue);
      const audioQueue = [...hintLongEdits, ...targetedLongEdits, ...hintShortEdits, ...noVttLongEdits, ...remainingShortEdits];
      if (!chzzkOnlyMode) {
        maxAudioLongQueries = Math.max(8, Math.round(effMaxAudioSources * 1.5));
        maxAudioShortQueries = Math.max(6, effMaxAudioSources);
      }

      const editPlans = [];
      for (const edit of audioQueue) {
        const hints = captionHintsByEdit.get(edit.videoId) || [];
        const calWin = parseCompilationCalendarWindow(edit.title, edit.publishedOn);
        const isComp = Boolean(calWin.isCompilation || /모음|총정리|결산|하이라이트|핫클립|compilation/i.test(String(edit.title || '')));
        const maxLag = edit.isShort ? 21 : (isComp ? 60 : 45);
        const editTokens = tokenizeForAudioRank(edit.title);
        const editJob = editJobsMap.get(edit.videoId);
        const nomBkSet = new Set([
          ...(editJob?.nominatedBroadcastKeys || []),
          ...(editJob?.secondaryBroadcastKeys || []),
        ]);
        const targetedDates = targetedEditDatesMap.get(edit.videoId) || null;
        const inEditWindow = (b) => {
          if (!b?.date) return false;
          if (!b.isUndatedReplaySource && startsAfterUpload(edit, b)) return false;
          if (targetedDates && targetedDates.size > 0 && targetedDates.has(b.date)) return true;
          if (calWin.isCompilation && calWin.startDate && calWin.endDate) {
            return b.date >= calWin.startDate && b.date <= calWin.endDate;
          }
          const diff = dateDiffDays(edit.publishedOn, b.date);
          const minLag = b.isUndatedReplaySource ? -7 : 0;
          return diff != null && diff >= minLag && diff <= maxLag;
        };

        const candRefs = [];
        const seenRef = new Set();
        let sawAdultBlockedBroadcast = false;
        const pushRef = (srcPlatform, srcVideoId, broadcast, replayTier = 'verified_session', baseScore = 0, fromVttHint = false) => {
          if (!srcVideoId || !broadcast?.date) return;
          const k = `${srcPlatform}:${srcVideoId}`;
          if (seenRef.has(k)) return;
          seenRef.add(k);
          const lag = dateDiffDays(edit.publishedOn, broadcast.date);
          const bTokens = tokenizeForAudioRank(`${broadcast.title || ''} ${(broadcast.categories || []).join(' ')}`);
          let overlap = 0;
          for (const tok of editTokens) if (bTokens.has(tok)) overlap += 1;
          const gameCatHit = (broadcast.categories || []).some((cat) => {
            const c = String(cat || '').trim().toLowerCase();
            return c && c.length >= 2 && String(edit.title || '').toLowerCase().includes(c);
          });
          const nomBoost = nomBkSet.has(broadcast.broadcastKey) ? 60 : 0;
          const tgtBoost = targetedDates?.has(broadcast.date) ? 50 : 0;
          const lagBoost = (lag != null && lag >= 0 && lag <= 7) ? (14 - lag) : 0;
          const tightLagBoost = (lag != null && lag >= 0 && lag <= 3) ? (24 - lag * 6) : 0;
          const isCached = cachedSourceKeySet.has(k);
          let vttPriorityAdj = 0;
          if (!isCached && hasCachedVtt(edit.videoId) && !hints.length && srcPlatform === 'youtube') {
            vttPriorityAdj = hasCachedVtt(srcVideoId) ? -45 : 55;
          }
          const rankScore = baseScore + nomBoost + tgtBoost + (gameCatHit ? 35 : 0) + Math.min(30, overlap * 10) + lagBoost + tightLagBoost + vttPriorityAdj;
          const isDirectHint = Boolean(fromVttHint || nomBoost > 0 || tgtBoost > 0);
          candRefs.push({
            srcPlatform,
            srcVideoId,
            broadcast,
            replayTier,
            key: k,
            rankScore,
            cached: isCached,
            isDirectHint,
            canDownload: srcPlatform !== 'youtube' || Boolean(audioYtDlp),
          });
        };
        for (const h of hints) {
          if (h.meta?.sourcePlatform && h.meta?.sourceVideoId && h.meta?.broadcast) {
            pushRef(h.meta.sourcePlatform, h.meta.sourceVideoId, h.meta.broadcast, h.meta.replayAttributionTier || 'verified_session', 200, true);
          }
        }
        // Include all YouTube replay candidates in causal range (hinted/nominated first).
        for (const s of (editJob?.sources || [])) {
          const b = replayBroadcastMap.get(s.replay.videoId);
          if (b && inEditWindow(b)) {
            pushRef('youtube', s.replay.videoId, b, replayAttributionTierMap.get(s.replay.videoId) || 'verified_session', Number(s.priority || 0), false);
          }
        }
        // Sweep ALL causal broadcasts with cached YouTube replays (even beyond editJob.sources cap).
        for (const rep of replays) {
          const rk = `youtube:${rep.videoId}`;
          if (!cachedSourceKeySet.has(rk)) continue;
          const b = replayBroadcastMap.get(rep.videoId);
          if (b && inEditWindow(b)) {
            pushRef('youtube', rep.videoId, b, replayAttributionTierMap.get(rep.videoId) || 'verified_session', 10, false);
          }
        }
        // Always include Chzzk 144p MP4 candidates whenever youtubeVodChannelId is absent,
        // the broadcast lacks a linked playable YouTube replay, or a Chzzk descriptor is already cached.
        for (const b of eligibleBroadcasts) {
          if (!b.vodId || !inEditWindow(b)) continue;
          const hasPlayableYt = linkedPlayableYtReplayBks.has(b.broadcastKey);
          const ck = `chzzk:${b.vodId}`;
          if (b.adult) {
            if (!hasPlayableYt) sawAdultBlockedBroadcast = true;
            continue;
          }
          if (chzzkOnlyMode || !hasPlayableYt || cachedSourceKeySet.has(ck) || targetedDates?.has(b.date)) {
            pushRef('chzzk', b.vodId, b, 'verified_session', chzzkOnlyMode || !hasPlayableYt ? 25 : 5, false);
          }
        }
        const hasDirectHint = hints.length > 0 || Boolean(targetedDates?.size) || nomBkSet.size > 0;
        editPlans.push({ edit, hints, isComp, targetedDates, nomBkSet, hasDirectHint, candRefs, sawAdultBlockedBroadcast });
      }

      // In Track A, pre-warm uncached source replays ranked by multi-edit causal coverage
      // (reserving ~25% of effMaxAudioSources for per-edit direct hints/fallbacks).
      if (!chzzkOnlyMode && effMaxAudioSources > 0) {
        const prewarmBudget = Math.min(effMaxAudioSources, Math.max(2, Math.floor(effMaxAudioSources * 0.75)));
        const rankedSources = rankStage2UncachedSources(editPlans);
        for (const sRef of rankedSources) {
          if (audioSourceDownloads >= prewarmBudget) break;
          if (cachedSourceKeySet.has(sRef.key)) continue;
          await getAudioSource(sRef.srcPlatform, sRef.srcVideoId, sRef.broadcast, sRef.replayTier, { cacheOnly: false });
        }
      }

      for (const plan of editPlans) {
        const { edit, hints, isComp, targetedDates, hasDirectHint, candRefs } = plan;
        let { sawAdultBlockedBroadcast } = plan;
        if (!candRefs.length) {
          if (sawAdultBlockedBroadcast) adultAudioUnavailableByEdit.set(edit.videoId, 'adult_vod_anonymous_audio_unavailable');
          continue;
        }

        // Partition into ALL cached descriptors (zero download cost) + ranked viable uncached downloads (budgeted).
        const isKnownUnavailable = (sk) => Boolean(srcDescCache.has(sk) && srcDescCache.get(sk)?._unavailableReason);
        for (const r of candRefs) {
          r.cached = cachedSourceKeySet.has(r.key);
          if (srcDescCache.get(r.key)?._unavailableReason === 'adult_vod_anonymous_audio_unavailable') {
            sawAdultBlockedBroadcast = true;
          }
        }
        const cachedRefs = candRefs.filter((r) => r.cached && !isKnownUnavailable(r.key)).sort((a, b) => b.rankScore - a.rankScore);
        const uncachedRefs = candRefs
          .filter((r) => !r.cached && !isKnownUnavailable(r.key) && (r.srcPlatform !== 'youtube' || Boolean(audioYtDlp)))
          .sort((a, b) => b.rankScore - a.rankScore);
        const canDownloadMoreSrc = audioSourceDownloads < effMaxAudioSources;
        const canDownloadMoreQuery = edit.isShort
          ? (audioShortQueryDownloads < maxAudioShortQueries)
          : (audioLongQueryDownloads < maxAudioLongQueries);
        const queryCached = cachedSourceKeySet.has(`youtube:${edit.videoId}`);
        const canProbeQuery = queryCached || (canDownloadMoreQuery && Boolean(audioYtDlp));
        if (!cachedRefs.length && (!canDownloadMoreSrc || !uncachedRefs.length)) {
          if (sawAdultBlockedBroadcast) adultAudioUnavailableByEdit.set(edit.videoId, 'adult_vod_anonymous_audio_unavailable');
          continue;
        }
        if (!shouldDownloadStage2QueryAudio({
          queryCached,
          canDownloadMoreSrc,
          chzzkOnlyMode,
          hasDirectHint,
          cachedRefs,
          uncachedRefs,
        })) {
          continue;
        }
        if (!canProbeQuery) continue;

        const srcEntries = [];
        // Load 100% of cached causal source descriptors first (no slice truncation).
        for (const ref of cachedRefs) {
          const entry = await getAudioSource(ref.srcPlatform, ref.srcVideoId, ref.broadcast, ref.replayTier, { cacheOnly: true });
          if (entry && !entry._unavailableReason) srcEntries.push(entry);
        }

        // If 0 cached sources are available, resolve candidate sources BEFORE downloading query audio
        // so we never waste edit/Short downloads when every candidate source fails metadata checks.
        const perEditDownloadCap = resolvePerEditAudioDownloadCap({
          isShort: Boolean(edit.isShort),
          hasDirectHint,
          topRankScore: Number(uncachedRefs[0]?.rankScore || 0),
          queueLength: audioQueue.length,
          effMaxAudioSources,
        });
        let addedForEdit = 0;
        let fetchedUncachedBeforeQuery = false;
        if (!srcEntries.length && uncachedRefs.length > 0 && audioSourceDownloads < effMaxAudioSources) {
          fetchedUncachedBeforeQuery = true;
          for (const ref of uncachedRefs) {
            if (audioSourceDownloads >= effMaxAudioSources || addedForEdit >= perEditDownloadCap) break;
            const entry = await getAudioSource(ref.srcPlatform, ref.srcVideoId, ref.broadcast, ref.replayTier, { cacheOnly: false });
            if (entry?._unavailableReason === 'adult_vod_anonymous_audio_unavailable') {
              sawAdultBlockedBroadcast = true;
              continue;
            }
            if (entry && !entry._unavailableReason) {
              srcEntries.push(entry);
              addedForEdit += 1;
            }
          }
          if (!srcEntries.length) {
            if (sawAdultBlockedBroadcast) adultAudioUnavailableByEdit.set(edit.videoId, 'adult_vod_anonymous_audio_unavailable');
            continue;
          }
        }

        let qDesc = await readCachedAudioDescriptors(effAudioCacheDir, 'youtube', edit.videoId);
        if (!qDesc) {
          if (!canDownloadMoreQuery || !audioYtDlp) continue;
          if (edit.isShort) audioShortQueryDownloads += 1;
          else audioLongQueryDownloads += 1;
          const qRes = await ensureAudioDescriptors({ platform: 'youtube', videoId: edit.videoId, cacheDir: effAudioCacheDir, ytDlpBin: audioYtDlp });
          if (!qRes?.ok || !qRes.desc) {
            if (qRes?.reason === 'adult_vod_anonymous_audio_unavailable') {
              adultAudioUnavailableByEdit.set(edit.videoId, 'adult_vod_anonymous_audio_unavailable');
            }
            continue;
          }
          cachedSourceKeySet.add(`youtube:${edit.videoId}`);
          qDesc = qRes.desc;
        }

        const audioMode = hints.length > 0 ? 'hybrid' : (targetedDates?.size ? 'targeted' : (edit.isShort ? 'blind_short' : 'blind_edit'));
        const normHints = hints
          .filter((h) => h.meta?.sourcePlatform && h.meta?.sourceVideoId)
          .map((h) => ({ sourceId: `${h.meta.sourcePlatform}:${h.meta.sourceVideoId}`, offsetSeconds: h.offsetSeconds }));

        let matched = srcEntries.length
          ? searchAudioSources(qDesc, srcEntries, { mode: audioMode, captionHints: normHints, isShort: Boolean(edit.isShort), isCompilation: isComp })
          : [];

        // Only spend remaining uncached download budget if the full cached sweep didn't already confirm a match.
        if (!matched.length && !fetchedUncachedBeforeQuery && audioSourceDownloads < effMaxAudioSources && uncachedRefs.length > 0) {
          const prevLen = srcEntries.length;
          for (const ref of uncachedRefs) {
            if (audioSourceDownloads >= effMaxAudioSources || addedForEdit >= perEditDownloadCap) break;
            const entry = await getAudioSource(ref.srcPlatform, ref.srcVideoId, ref.broadcast, ref.replayTier, { cacheOnly: false });
            if (entry?._unavailableReason === 'adult_vod_anonymous_audio_unavailable') {
              sawAdultBlockedBroadcast = true;
              continue;
            }
            if (entry && !entry._unavailableReason) {
              srcEntries.push(entry);
              addedForEdit += 1;
            }
          }
          if (srcEntries.length > prevLen) {
            matched = searchAudioSources(qDesc, srcEntries, { mode: audioMode, captionHints: normHints, isShort: Boolean(edit.isShort), isCompilation: isComp });
          }
        }
        if (!matched.length) {
          if (sawAdultBlockedBroadcast && !srcEntries.length) {
            adultAudioUnavailableByEdit.set(edit.videoId, 'adult_vod_anonymous_audio_unavailable');
          }
          continue;
        }

        const touchedDates = new Map();
        const bKeys = new Set();
        const tier = matched.length > 1 ? 'multi_broadcast_segments' : 'single_broadcast_primary';
        const allVerifiedSession = matched.every((m) => {
          const s = srcEntries.find((e) => e.sourceId === m.sourceId);
          return s?.sourcePlatform === 'chzzk' || s?.replayTier === 'verified_session' || s?.replayTier === 'unlinked_replay_source';
        });
        await store.withTransaction(async () => {
          for (const m of matched) {
            const s = srcEntries.find((e) => e.sourceId === m.sourceId);
            if (!s?.broadcast?.date) continue;
            const bId = s.broadcastKey;
            bKeys.add(bId);
            touchedDates.set(
              s.broadcast.date,
              `target:${bId} audio_spec_aligned (${m.windowCount} windows, mean ${m.meanScore}${m.microAnchor ? ', micro3' : ''})`,
            );
            let pickedIvs = m.intervals.slice();
            if (pickedIvs.length > 16) {
              pickedIvs.sort((a, z) => (z.hits - a.hits) || (z.spanSec - a.spanSec) || (z.meanScore - a.meanScore));
              pickedIvs = pickedIvs.slice(0, 16);
            }
            pickedIvs.sort((a, z) => a.editStartSec - z.editStartSec || a.sourceStartSec - z.sourceStartSec);
            for (let k = 0; k < pickedIvs.length; k += 1) {
              const iv = pickedIvs[k];
              const ivId = `aud_${createHash('sha1').update(`${edit.videoId}:${m.sourcePlatform}:${m.sourceVideoId}:${k}:${iv.editStartSec}`).digest('hex').slice(0, 14)}`;
              await store.DB.prepare(`
                INSERT INTO dayline_vodmatch_intervals
                  (interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id,
                   source_id, reference_asset_id, edit_start_sec, edit_end_sec, source_start_sec, source_end_sec,
                   attribution_tier, assembly_job_id, assembly_revision, media_signature, status, updated_at)
                VALUES (?, 'youtube', ?, ?, ?, ?, 'audio-align', ?, ?, ?, ?, ?, ?, 'cva-dayline-audio', 'audio-spec-v2.5', ?, 'verified', ?)
                ON CONFLICT(interval_id) DO UPDATE SET
                  broadcast_id = excluded.broadcast_id,
                  edit_end_sec = excluded.edit_end_sec,
                  source_end_sec = excluded.source_end_sec,
                  attribution_tier = excluded.attribution_tier,
                  assembly_revision = excluded.assembly_revision,
                  status = 'verified',
                  updated_at = excluded.updated_at
              `).bind(
                ivId,
                edit.videoId,
                m.sourcePlatform,
                m.sourceVideoId,
                bId,
                m.sourceId,
                iv.editStartSec,
                iv.editEndSec,
                iv.sourceStartSec,
                iv.sourceEndSec,
                tier,
                `audio:wins:${m.windowCount}:score:${m.meanScore}${m.microAnchor ? ':micro3' : ''}`,
                nowIso,
              ).run();
              audioIntervalsAdded += 1;
              totalIntervals += 1;
            }
          }
          // Replace any superseded Tier-B inferred relation when audio proves a different broadcast date.
          if (['short_unique_window_inferred', 'adult_vod_clue_inferred'].includes(String(edit.meta?.matchProof || ''))) {
            for (const staleRel of (relByVideo.get(edit.videoId) || []).filter((r) => r.relation === 'broadcast_edit' && !touchedDates.has(r.local_date) && /strict_vodmatch_lite:(short_unique_window_inferred|adult_vod_clue_inferred)/.test(String(r.evidence || '')))) {
              await store.DB.prepare(`DELETE FROM dayline_archive_relations
                WHERE platform='youtube' AND video_id=? AND relation='broadcast_edit' AND local_date=? AND evidence=?`)
                .bind(edit.videoId, staleRel.local_date, staleRel.evidence).run();
            }
          }
          for (const [dt, evText] of touchedDates.entries()) {
            await store.DB.prepare(`
              INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
              VALUES ('youtube', ?, ?, 'broadcast_edit', ?, ?)
              ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence
            `).bind(edit.videoId, dt, `https://www.youtube.com/watch?v=${edit.videoId}`, evText).run();
          }
          const isTierBPrev = ['short_unique_window_inferred', 'adult_vod_clue_inferred'].includes(String(edit.meta?.matchProof || ''));
          const prevDates = isTierBPrev ? [] : (Array.isArray(edit.meta?.broadcastDates) ? edit.meta.broadcastDates : []);
          const mergedDates = [...new Set([...prevDates, ...touchedDates.keys()])].sort();
          const statusVal = allVerifiedSession
            ? ((bKeys.size > 1 || mergedDates.length > 1) ? 'multi_broadcast' : 'verified_broadcast')
            : 'inferred';
          const nextMeta = {
            ...edit.meta,
            matchStatus: statusVal,
            matchProof: 'audio_spectral_sequence_v2',
            broadcastDates: mergedDates,
            broadcastKeys: [...bKeys],
          };
          delete nextMeta.vodmatchIntervalOnly;
          delete nextMeta.agentStandaloneLocked;
          delete nextMeta.audioUnavailableReason;
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`,
          ).bind(statusVal, JSON.stringify(nextMeta), edit.videoId).run();
        });
        audioAlignedEdits += 1;
        alignedEdits += 1;
        captionNewlyLinkedSet.add(edit.videoId);
      }
    }

    // Record explicit adult_vod_anonymous_audio_unavailable reason on still-unlinked edits whose causal VOD was adult-restricted.
    if (adultAudioUnavailableByEdit.size > 0) {
      let ledgerUpdatedForAdult = false;
      for (const [vid, reason] of adultAudioUnavailableByEdit.entries()) {
        if (captionNewlyLinkedSet.has(vid)) continue;
        withoutOriginalReasons.adultVodAnonymousAudioUnavailable += 1;
        if (comparisonsMap[vid]) {
          comparisonsMap[vid].audioUnavailableReason = reason;
          ledgerUpdatedForAdult = true;
        }
        const editObj = edits.find((e) => e.videoId === vid);
        if (editObj && !['verified', 'verified_broadcast', 'multi_broadcast'].includes(editObj.matchStatus)) {
          const nextMeta = { ...editObj.meta, audioUnavailableReason: reason };
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`,
          ).bind(JSON.stringify(nextMeta), vid).run();
        }
      }
      if (ledgerUpdatedForAdult) {
        attemptLedger._comparisons = comparisonsMap;
        await writeVttAttemptLedger(vttCacheDir, attemptLedger).catch(() => {});
      }
    }

    const detectedYtDlp = audioYtDlp
      || unwrapYtDlpPath(ytDlpBin)
      || unwrapYtDlpPath(resolvedRecapRunner)
      || unwrapYtDlpPath(recapWindow?.runner)
      || unwrapYtDlpPath(await installedYtDlp().catch(() => null));
    const vodmatchSummary = buildVodmatchHonestSummary(store, {
      from: minDate,
      end: recapWindow?.end || null,
      runnerBlocked,
      ffmpegAvailable,
      ytDlpAvailable: Boolean(detectedYtDlp),
      includeShorts,
    });

    const captionSecuredIds = captionTargetIds.filter((id) => hasCachedVtt(id));
    const sourceReplayTargetIds = [...sourceReplayTargetSet];
    const sourceReplaySecuredIds = sourceReplayTargetIds.filter((id) => hasCachedVtt(id));
    const nominatedSourceTargetIds = [...nominatedSourceTargetSet];
    const nominatedSourceSecuredIds = nominatedSourceTargetIds.filter((sid) => {
      const id = sid.includes(':') ? sid.split(':').slice(1).join(':') : sid;
      return hasCachedVtt(id);
    });
    const captionNewlyLinkedIds = [...captionNewlyLinkedSet];
    const stillHeldIds = captionTargetIds.filter((id) => !captionNewlyLinkedSet.has(id));
    return {
      ok: true,
      incremental: Boolean(incremental),
      ...(softFail && runnerBlocked ? { softFailed: true } : {}),
      ...(runnerBlocked ? {
        runnerBlocked: true,
        runnerBlockedUntilMs: Number(activeBlockedUntilMs || attemptLedger?._meta?.runnerBlockedUntilMs || 0) || null,
      } : {}),
      ...(recapWindow ? {
        publicAttempts,
        publicCaptions,
        sourceChanged,
        captionRoute,
        captionOutcomes,
        editsWithoutOriginal,
        withoutOriginalReasons,
        editsAwaitingCaptions: awaiting.size,
      } : {}),
      hostHeldEditsCount: unmatchedEdits.length,
      editsWithSourceCandidatesCount: unmatchedEdits.length - editsWithoutOriginal,
      sourceReplayTargetIds,
      sourceReplayRequestedIds: [...sourceReplayRequestedSet],
      sourceReplaySecuredIds,
      nominatedSourceTargetIds,
      nominatedSourceRequestedIds: [...nominatedSourceRequestedSet],
      nominatedSourceSecuredIds,
      nominatedComparisonsExecutedCount,
      cacheOnlyComparisonsCount,
      pendingNominatedEditsCount,
      comparablePairsCount,
      replaysScanned: replays.length,
      replaysWithVtt,
      chzzkCuesLoaded,
      pairedReplays,
      pairedReplayIds: [...pairedReplayIdSet],
      editsEvaluated: unmatchedEdits.length,
      editsWithCaptions: activeEditItems.length,
      editsWithSources,
      alignedEdits,
      audioAlignedEdits,
      audioIntervalsAdded,
      vodmatchSummary,
      alignedSessionVerifiedEdits,
      alignedSessionInferredEdits,
      unalignedComparableEdits,
      totalIntervals,
      captionTargetIds,
      captionRequestedIds: [...captionRequestedSet],
      captionSecuredIds,
      captionNewlyLinkedIds,
      stillHeldIds,
      vttCacheDir,
    };
  } finally {
    store.close();
  }
}

/**
 * Layer 2 Pinpoint Verification: verify 1..3 LLM-nominated broadcast candidates for ONE YouTube edit/Short
 * using cached VTT first, then 8 kHz spectral+PCM audio alignment (YouTube replay or Chzzk 144p MP4).
 * Returns `{ verified: true, method, matches, intervals }` ONLY on genuine signal proof; never fabricates timestamps.
 */
export async function verifyPinpointEditCandidates(workspaceDir, {
  editVideoId,
  candidateBroadcastKeys = [],
  rootDir = undefined,
  ytDlpBin = '',
  maxCandidates = 3,
  allowDownload = true,
  isShort = false,
  vttCacheDir = '',
  audioCacheDir = '',
} = {}) {
  const cleanEditId = String(editVideoId || '').trim();
  const keys = [...new Set((candidateBroadcastKeys || []).map((k) => String(k || '').trim()).filter(Boolean))].slice(0, Math.max(1, Math.min(3, Number(maxCandidates) || 3)));
  if (!/^[A-Za-z0-9_-]{11}$/.test(cleanEditId) || !keys.length) {
    return { verified: false, reason: 'invalid_input' };
  }
  const paths = resolveWorkspacePaths(workspaceDir);
  const effVttDir = vttCacheDir || join(paths.stateDir, 'vtt-cache');
  const effAudioDir = audioCacheDir || join(paths.stateDir, 'audio-desc-cache');
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const editRow = store.sqlite.prepare(
      `SELECT video_id, title, video_kind, playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'youtube' AND video_id = ?`,
    ).get(cleanEditId);
    if (!editRow || editRow.playback_status !== 'playable') {
      return { verified: false, reason: 'edit_unavailable' };
    }
    let editMeta = {};
    try { editMeta = JSON.parse(editRow.metadata_json || '{}'); } catch { editMeta = {}; }
    const effIsShort = Boolean(isShort || editRow.video_kind === 'youtube_short' || editMeta.isShort);

    const bRows = store.sqlite.prepare(
      `SELECT source, record_id, local_date, start_at, end_at, title, details_json FROM broadcast_records WHERE NOT COALESCE(json_extract(details_json, '$.withdrawn'), 0)`,
    ).all();
    const byKey = new Map();
    for (const r of bRows) {
      let d = {};
      try { d = JSON.parse(r.details_json || '{}'); } catch { d = {}; }
      const bKey = d.broadcastId || (/^[1-9]\d{0,19}$/.test(String(r.record_id)) ? `chzzk:${r.record_id}` : `record:${r.source}:${r.record_id}`);
      const vodId = String(d.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.record_id)) ? r.record_id : '') || '').trim();
      byKey.set(bKey, {
        broadcastKey: bKey,
        date: String(r.local_date || ''),
        vodId,
        adult: Boolean(d.adult === true || Number(d.ageLimit || 0) > 0),
        title: String(r.title || ''),
      });
    }

    const relRows = store.sqlite.prepare(
      `SELECT r.video_id, r.local_date, r.evidence, v.playback_status, v.metadata_json
         FROM dayline_archive_relations r
         JOIN dayline_archive_videos v ON v.platform = r.platform AND v.video_id = r.video_id
        WHERE r.platform = 'youtube' AND r.relation = 'broadcast_replay' AND v.playback_status = 'playable'`,
    ).all();
    const replayIdsByDate = new Map();
    const replayIdsByKey = new Map();
    for (const rr of relRows) {
      const ev = String(rr.evidence || '');
      for (const m of ev.matchAll(/target:([^\s]+)/g)) {
        const k = m[1];
        if (!replayIdsByKey.has(k)) replayIdsByKey.set(k, []);
        replayIdsByKey.get(k).push(rr.video_id);
      }
      if (!replayIdsByDate.has(rr.local_date)) replayIdsByDate.set(rr.local_date, []);
      replayIdsByDate.get(rr.local_date).push(rr.video_id);
    }

    // Check restricted Chzzk VODs from archive table.
    const chzzkStatusById = new Map();
    for (const cv of store.sqlite.prepare(`SELECT video_id, playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'chzzk'`).all()) {
      let cm = {};
      try { cm = JSON.parse(cv.metadata_json || '{}'); } catch { cm = {}; }
      chzzkStatusById.set(String(cv.video_id), {
        playable: cv.playback_status === 'playable',
        adult: Boolean(cv.playback_status === 'restricted' || cm.adult === true || Number(cm.ageLimit || 0) > 0),
      });
    }

    const targetBroadcasts = keys.map((k) => byKey.get(k)).filter(Boolean);
    if (!targetBroadcasts.length) return { verified: false, reason: 'no_matching_broadcasts' };

    const sourceRefs = [];
    const seenSrc = new Set();
    let sawAdult = false;
    for (const b of targetBroadcasts) {
      const ytReps = [...new Set([...(replayIdsByKey.get(b.broadcastKey) || []), ...(replayIdsByDate.get(b.date) || [])])];
      for (const repId of ytReps.slice(0, 2)) {
        const sk = `youtube:${repId}`;
        if (seenSrc.has(sk)) continue;
        seenSrc.add(sk);
        sourceRefs.push({ sourcePlatform: 'youtube', sourceVideoId: repId, broadcast: b, sourceId: sk });
      }
      if (b.vodId) {
        const cst = chzzkStatusById.get(b.vodId);
        const cachedChzzkPath = audioCachePathFor(effAudioDir, 'chzzk', b.vodId);
        const hasCachedChzzk = Boolean(cachedChzzkPath && existsSync(cachedChzzkPath));
        if (b.adult || cst?.adult) {
          sawAdult = true;
        } else if (hasCachedChzzk || (chzzkStatusById.size > 0 ? cst?.playable === true : true)) {
          const sk = `chzzk:${b.vodId}`;
          if (!seenSrc.has(sk)) {
            seenSrc.add(sk);
            sourceRefs.push({ sourcePlatform: 'chzzk', sourceVideoId: b.vodId, broadcast: b, sourceId: sk });
          }
        }
      }
    }
    if (!sourceRefs.length) {
      return { verified: false, reason: sawAdult ? 'adult_vod_anonymous_audio_unavailable' : 'no_playable_sources' };
    }

    const isCompilation = !effIsShort && isCompilationEditTitle(editRow.title || '');

    // 1) Cached VTT check first (zero download cost)
    const editVttCandidates = [`${cleanEditId}.ko.vtt`, `${cleanEditId}.ko-orig.vtt`, `${cleanEditId}.vtt`];
    let editCues = [];
    for (const fn of editVttCandidates) {
      const p = join(effVttDir, fn);
      if (existsSync(p)) {
        editCues = parseVttCues(await readFile(p, 'utf8'));
        if (editCues.length) break;
      }
    }
    if (editCues.length >= 3) {
      const vttHitsByBroadcast = new Map();
      for (const ref of sourceRefs) {
        const srcFiles = [`${ref.sourceVideoId}.ko.vtt`, `${ref.sourceVideoId}.ko-orig.vtt`, `${ref.sourceVideoId}.vtt`];
        let srcCues = [];
        for (const fn of srcFiles) {
          const p = join(effVttDir, fn);
          if (existsSync(p)) {
            srcCues = parseVttCues(await readFile(p, 'utf8'));
            if (srcCues.length) break;
          }
        }
        if (srcCues.length < 10) continue;
        const aligned = alignSubtitleCues(editCues, srcCues);
        if (aligned && aligned.length > 0) {
          const totalSec = aligned.reduce((acc, iv) => acc + Math.max(0, Number(iv.editEndSec || 0) - Number(iv.editStartSec || 0)), 0);
          const scoreMetric = totalSec > 0 ? totalSec : aligned.length;
          const prev = vttHitsByBroadcast.get(ref.broadcast.broadcastKey);
          if (!prev || scoreMetric > prev.scoreMetric) {
            vttHitsByBroadcast.set(ref.broadcast.broadcastKey, {
              scoreMetric,
              match: {
                broadcastKey: ref.broadcast.broadcastKey,
                broadcastDate: ref.broadcast.date,
                sourcePlatform: ref.sourcePlatform,
                sourceVideoId: ref.sourceVideoId,
                meanScore: Number(aligned[0].score || 1),
                intervals: aligned.map((iv) => ({
                  editStartSec: iv.editStartSec,
                  editEndSec: iv.editEndSec,
                  sourceStartSec: iv.sourceStartSec,
                  sourceEndSec: iv.sourceEndSec,
                })),
              },
            });
          }
        }
      }
      if (vttHitsByBroadcast.size > 0) {
        const sortedVtt = [...vttHitsByBroadcast.values()].sort((a, b) => b.scoreMetric - a.scoreMetric);
        if (!isCompilation && sortedVtt.length > 1) {
          const top1 = sortedVtt[0];
          const rival = sortedVtt[1];
          if (!(top1.scoreMetric >= rival.scoreMetric * 1.35)) {
            return { verified: false, reason: 'ambiguous_multi_candidate_vtt' };
          }
          return { verified: true, method: 'vtt', matches: [top1.match] };
        }
        return {
          verified: true,
          method: 'vtt',
          matches: (isCompilation ? sortedVtt : sortedVtt.slice(0, 1)).map((x) => x.match),
        };
      }
    }

    // 2) Pinpoint 8 kHz audio descriptor alignment
    const ffmpegOk = await probeFfmpegAvailable();
    if (!ffmpegOk) return { verified: false, reason: 'ffmpeg_unavailable' };
    let resolvedYtDlp = (typeof ytDlpBin === 'string' ? ytDlpBin.trim() : String(ytDlpBin?.binaryPath || ytDlpBin?.bin || '').trim())
      || (await installedYtDlp().catch(() => null))?.binaryPath
      || '';
    if (!resolvedYtDlp && allowDownload) {
      resolvedYtDlp = (await workspaceYtDlp(paths.root, { allowDownload: true }).catch(() => null))?.binaryPath || '';
    }

    // Load/resolve candidate source descriptors FIRST so we never download the edit query when all sources are expired/unavailable.
    const srcEntries = [];
    for (const ref of sourceRefs) {
      let desc = await readCachedAudioDescriptors(effAudioDir, ref.sourcePlatform, ref.sourceVideoId);
      if (!desc && allowDownload) {
        if (ref.sourcePlatform === 'youtube' && !resolvedYtDlp) continue;
        const sr = await ensureAudioDescriptors({ platform: ref.sourcePlatform, videoId: ref.sourceVideoId, cacheDir: effAudioDir, ytDlpBin: resolvedYtDlp });
        if (sr?.ok && sr.desc) desc = sr.desc;
        else if (sr?.reason === 'adult_vod_anonymous_audio_unavailable') sawAdult = true;
      }
      if (!desc) continue;
      srcEntries.push({
        sourceId: ref.sourceId,
        broadcastKey: ref.broadcast.broadcastKey,
        broadcastDate: ref.broadcast.date,
        sourcePlatform: ref.sourcePlatform,
        sourceVideoId: ref.sourceVideoId,
        broadcast: ref.broadcast,
        replayTier: 'verified_session',
        desc,
        index: buildAudioShingleIndex(desc),
      });
    }
    if (!srcEntries.length) {
      return { verified: false, reason: sawAdult ? 'adult_vod_anonymous_audio_unavailable' : 'source_audio_unavailable' };
    }

    let qDesc = await readCachedAudioDescriptors(effAudioDir, 'youtube', cleanEditId);
    if (!qDesc && allowDownload && resolvedYtDlp) {
      const qr = await ensureAudioDescriptors({ platform: 'youtube', videoId: cleanEditId, cacheDir: effAudioDir, ytDlpBin: resolvedYtDlp });
      if (qr?.ok && qr.desc) qDesc = qr.desc;
    }
    if (!qDesc) return { verified: false, reason: 'query_audio_unavailable' };

    const matched = searchAudioSources(qDesc, srcEntries, { mode: 'targeted', isShort: effIsShort, isCompilation });
    if (!matched || !matched.length) return { verified: false, reason: 'audio_no_match' };
    return {
      verified: true,
      method: 'audio',
      matches: matched.map((m) => ({
        broadcastKey: m.broadcastKey,
        broadcastDate: m.broadcastDate,
        sourcePlatform: m.sourcePlatform,
        sourceVideoId: m.sourceVideoId,
        meanScore: Number(m.meanScore || 0),
        windowCount: Number(m.windowCount || 0),
        microAnchor: Boolean(m.microAnchor),
        intervals: Array.isArray(m.intervals) ? m.intervals : [],
      })),
    };
  } finally {
    store.close();
  }
}
