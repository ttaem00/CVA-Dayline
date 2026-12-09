import { createHash } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { ensureYtDlpBinary } from './ytdlp-bootstrap.mjs';

const defaultExecFile = promisify(nodeExecFile);
const DAY_MS = 86_400_000;
const PRIMARY_STAGE_LOOKBACK_DAYS = 120;
const EXTENDED_STAGE_LOOKBACK_DAYS = 366;
const REPLAY_PAIR_EXPLICIT_LOOKBACK_DAYS = 730;
const REPLAY_PAIR_WINDOW_LOOKBACK_DAYS = 90;

export const DEFAULT_GRAM_SIZE = 8;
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
    return Number.isFinite(m) && Number.isFinite(s) ? m * 60 + s : null;
  }
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    return Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s) ? h * 3600 + m * 60 + s : null;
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
    const endSecRaw = parseVttTimestamp(m[2]);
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
    if (!norm || startSec == null) continue;
    const endSec = (endSecRaw != null && endSecRaw > startSec) ? endSecRaw : (startSec + 3.0);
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

/** Collect the unique character n-grams present across a list of target (edit) cues for filtered indexing. */
export function collectTargetCueGrams(targetCues, gramSize = DEFAULT_GRAM_SIZE, { step = 1 } = {}) {
  const out = new Set();
  if (!Array.isArray(targetCues)) return out;
  for (let i = 0; i < targetCues.length; i += 1) {
    const c = targetCues[i];
    if (!c?.norm || c.norm.length < gramSize) continue;
    for (const g of iterCharGrams(c.norm, gramSize, step)) out.add(g);
  }
  return out;
}

/** Build an inverted character 8-gram index over source caption cues (1:1 with index_source_caption_grams). */
export function indexSourceCaptionGrams(sourceCuesById, { gramSize = DEFAULT_GRAM_SIZE, allowedGrams = null } = {}) {
  const inverted = new Map();
  const filterSet = allowedGrams instanceof Set ? allowedGrams : null;
  const entries = sourceCuesById instanceof Map ? sourceCuesById.entries() : Object.entries(sourceCuesById || {});
  for (const [sourceId, cues] of entries) {
    if (!Array.isArray(cues)) continue;
    for (let cueIdx = 0; cueIdx < cues.length; cueIdx += 1) {
      const c = cues[cueIdx];
      if (!c?.norm || c.norm.length < gramSize) continue;
      const seen = new Set();
      for (const g of iterCharGrams(c.norm, gramSize, 1)) {
        if (filterSet && !filterSet.has(g)) continue;
        if (seen.has(g)) continue;
        seen.add(g);
        let list = inverted.get(g);
        if (!list) {
          list = [];
          inverted.set(g, list);
        }
        list.push({ sourceId, startSec: Number(c.startSec), endSec: Math.max(Number(c.startSec) + 0.5, Number(c.endSec)) });
      }
    }
  }
  return inverted;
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
      prev.cueIndices.add(c.cidx);
    } else {
      merged.push({
        editStart: c.editStart,
        editEnd: c.editEnd,
        sourceStart: c.sourceStart,
        sourceEnd: c.sourceEnd,
        hits: 1,
        cueIndices: new Set([c.cidx]),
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
    if (!ec?.norm || ec.norm.length < gramSize) continue;
    const estF = Number(ec.startSec);
    const eendF = Math.max(estF + 0.5, Number(ec.endSec));
    if (isExcludedTime(estF, eendF)) continue;

    const grams = iterCharGrams(ec.norm, gramSize, step);
    for (const g of grams) {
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
        const ob = Math.round((p.startSec - estF) / bucketSeconds);
        const cueBox = {
          cidx,
          editStart: estF,
          editEnd: eendF,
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
          if (!cdict.has(cidx)) cdict.set(cidx, cueBox);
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
  maxMatches = 8,
  maxScenes = 16,
  maxIntervalsPerSource = 12,
} = {}) {
  if (!Array.isArray(editCues) || !editCues.length || !invertedGrams?.size) return [];
  const calWin = parseCompilationCalendarWindow(title, publishedOn);
  const useCompilationGate = Boolean(calWin.isCompilation && calWin.startDate && calWin.endDate);
  const minFinalDistinctGrams = useCompilationGate ? MIN_COMPILATION_DISTINCT_GRAMS : MIN_VERIFIED_DISTINCT_GRAMS;
  const minFinalAlignedCues = useCompilationGate ? MIN_COMPILATION_ALIGNED_CUES : MIN_VERIFIED_ALIGNED_CUES;
  const minFinalAlignedSpanSec = useCompilationGate ? MIN_COMPILATION_ALIGNED_SPAN_SEC : MIN_VERIFIED_ALIGNED_SPAN_SEC;
  const commonOpts = {
    sourceDates,
    publishedOn,
    minDate,
    isCompilation: calWin.isCompilation,
    windowStart: calWin.startDate,
    windowEnd: calWin.endDate,
    minDistinctGrams: 18,
    minAlignedCues: 3,
    minAlignedSpanSec: 8,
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
    for (const iv of best.intervals) {
      excludedRanges.push([Math.max(0, iv.editStartSec - 4), iv.editEndSec + 4]);
    }
  }

  return [...bySource.values()]
    .filter((agg) =>
      agg.clusterDistinctGrams >= minFinalDistinctGrams &&
      agg.nonOverlappingCues >= minFinalAlignedCues &&
      agg.alignedSpanSec >= minFinalAlignedSpanSec,
    )
    .map((agg) => {
      const { _strongestSceneGrams, ...rest } = agg;
      let pickedIntervals = agg.intervals.slice();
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
    .sort((a, b) =>
      b.clusterDistinctGrams - a.clusterDistinctGrams ||
      b.nonOverlappingCues - a.nonOverlappingCues ||
      b.alignedSpanSec - a.alignedSpanSec ||
      a.sourceId.localeCompare(b.sourceId),
    )
    .slice(0, maxMatches);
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
  for (const m of text.matchAll(/(?<![\d./-])(\d{2})([.\-])(\d{1,2})\2(\d{1,2})(?![\d./-])/g)) {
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

export function pairReplayToBroadcast(replayVideo, broadcastRecords) {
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
        return dd != null && dd >= 0 && dd < 180;
      })
    : [];
  const explicitDates = new Set(explicitFullDates.length > 0 ? explicitFullDates : yearlessDates);
  const rDur = Number(replayVideo.durationSeconds || 0);
  const topicTokens = extractReplayTopicTokens(titleStr);
  const hasPartMarker = EXPLICIT_REPLAY_PART_RE.test(titleStr);
  const rStartMs = Date.parse(String(replayVideo?.startAt || ''));
  const rPubMs = Date.parse(String(replayVideo?.publishedAt || ''));

  const candidates = [];
  for (const b of broadcastRecords || []) {
    if (!b.date || !pubOn) continue;
    const bStartDate = toKstDate(b.startAt) || b.date;
    const bEndDate = toKstDate(b.endAt || b.startAt) || bStartDate;
    const isMultiDaySpan = Boolean(bStartDate && bEndDate && bEndDate > bStartDate);
    const matchedSpanDates = [...explicitDates].filter((d) => bStartDate && bEndDate && d >= bStartDate && d <= bEndDate);
    const hasExplicitDate = explicitDates.has(b.date) || matchedSpanDates.length > 0;
    const diff = dateDiffDays(pubOn, matchedSpanDates[0] || b.date);
    if (diff == null || diff < 0) continue;
    if (hasExplicitDate ? diff > REPLAY_PAIR_EXPLICIT_LOOKBACK_DAYS : diff > REPLAY_PAIR_WINDOW_LOOKBACK_DAYS) continue;
    if (explicitDates.size > 0 && !hasExplicitDate) continue;
    const bDur = Number(b.durationSeconds || 0);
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
    if (withinStartWindow || withinPubWindow) score += 18;
    if (score >= 25) {
      candidates.push({ broadcast: b, score, explicitDate: hasExplicitDate });
    }
  }
  candidates.sort((a, b) => b.score - a.score || b.broadcast.date.localeCompare(a.broadcast.date));
  return candidates[0] || null;
}

const RUNNER_BLOCK_BACKOFF_MS = 6 * 3_600_000;

export function isRunnerBlockedVttError(err) {
  const msg = `${err?.stderr || ''}\n${err?.message || ''}`;
  return /Sign in to confirm|HTTP Error 429|HTTP Error 403|429 Too Many Requests|confirm you'?re not a bot/i.test(msg);
}

export async function buildVttDirIndex(vttCacheDir) {
  await mkdir(vttCacheDir, { recursive: true });
  const index = new Map();
  let files = [];
  try {
    files = await readdir(vttCacheDir);
  } catch {
    return index;
  }
  for (const f of files) {
    if (!f.endsWith('.vtt')) continue;
    const dot = f.indexOf('.');
    if (dot <= 0) continue;
    const vid = f.slice(0, dot);
    if (vid && !index.has(vid)) {
      index.set(vid, f);
    }
  }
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
  const cachedFile = vttIndex ? vttIndex.get(videoId) : null;
  if (cachedFile) {
    return metadataOnly ? '' : readFile(join(vttCacheDir, cachedFile), 'utf8');
  }
  if (!vttIndex) {
    await mkdir(vttCacheDir, { recursive: true });
    const existingFiles = (await readdir(vttCacheDir)).filter((f) => f.startsWith(`${videoId}.`) && f.endsWith('.vtt'));
    if (existingFiles.length > 0) {
      return metadataOnly ? '' : readFile(join(vttCacheDir, existingFiles[0]), 'utf8');
    }
  }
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
  const after = (await readdir(vttCacheDir)).filter((f) => f.startsWith(`${videoId}.`) && f.endsWith('.vtt'));
  if (!after.length) return '';
  if (vttIndex) vttIndex.set(videoId, after[0]);
  return metadataOnly ? '' : readFile(join(vttCacheDir, after[0]), 'utf8');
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

async function writeVttAttemptLedger(vttCacheDir, ledger) {
  await mkdir(vttCacheDir, { recursive: true });
  const target = join(vttCacheDir, '.vtt-attempts.json');
  const tmp = `${target}.tmp`;
  await writeFile(tmp, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  await rename(tmp, target);
}

function shouldSkipIncrementalVttDownload(ledger, videoId, publishedOn, nowMs) {
  const rec = ledger?.[videoId];
  if (!rec || rec.hasVtt !== false || !Number.isFinite(Number(rec.attemptedAtMs))) return false;
  const pubMs = publishedOn && /^\d{4}-\d{2}-\d{2}$/.test(String(publishedOn))
    ? Date.parse(`${publishedOn}T00:00:00Z`)
    : NaN;
  const ageDays = Number.isFinite(pubMs) ? (nowMs - pubMs) / DAY_MS : 365;
  const cooldownMs = ageDays <= 7 ? INCREMENTAL_RECENT_RETRY_MS : INCREMENTAL_ARCHIVE_RETRY_MS;
  return (nowMs - Number(rec.attemptedAtMs)) < cooldownMs;
}

export async function runVodMatchVtt(workspaceDir, {
  maxEdits = Infinity,
  maxReplays = Infinity,
  months = 12,
  rootDir = undefined,
  nowMs = Date.now(),
  vttByVideoId = null,
  execFileFn = defaultExecFile,
  fetch = globalThis.fetch,
  skipDownload = false,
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
  const minDate = new Date(nowMs + 9 * 3_600_000 - lookbackDays * DAY_MS).toISOString().slice(0, 10);
  const attemptLedger = (incremental || !vttByVideoId) ? await readVttAttemptLedger(vttCacheDir) : {};
  let ledgerDirty = false;
  let runnerBlocked = Boolean(
    Number.isFinite(Number(attemptLedger?._meta?.runnerBlockedUntilMs))
    && Number(attemptLedger._meta.runnerBlockedUntilMs) > nowMs,
  );
  let consecutiveBlockErrors = 0;
  const fetchWithCooldown = async (
    videoId,
    publishedOn,
    ytDlpBinToUse,
    { vttIndex = null, fetchBudget = null, metadataOnly = false } = {},
  ) => {
    const useBin = (
      runnerBlocked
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
          runnerBlocked = true;
          attemptLedger._meta = {
            ...(attemptLedger._meta && typeof attemptLedger._meta === 'object' ? attemptLedger._meta : {}),
            runnerBlockedUntilMs: nowMs + RUNNER_BLOCK_BACKOFF_MS,
            blockedAtIso: nowIso,
            blockedReason: String(err?.message || 'runner_ip_blocked').slice(0, 180),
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
  if (!vttByVideoId && (!skipReplayDownload || !skipEditDownload)) {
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
    const [{ results: recordRows }, { results: videoRows }, { results: existingRelRows }] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, category, details_json
         FROM broadcast_records WHERE local_date >= ? AND ended_ms <= ? ORDER BY local_date DESC`
      ).bind(minDate, nowMs).all(),
      store.DB.prepare(
        `SELECT platform, video_id, channel_id, title, published_on, metadata_json, video_kind, match_status
         FROM dayline_archive_videos
         WHERE platform = 'youtube'
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND (published_on IS NULL OR published_on >= ?)
         ORDER BY published_on DESC`
      ).bind(minDate).all(),
      store.DB.prepare(
        `SELECT video_id, local_date, relation, evidence FROM dayline_archive_relations WHERE platform = 'youtube'`
      ).all(),
    ]);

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
        broadcastKey: details.broadcastId || (vodId ? `chzzk:${vodId}` : `record:${r.source}:${r.record_id}`),
        vodId,
        date: r.local_date,
        startAt: r.start_at,
        endAt: r.end_at,
        durationSeconds: (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) ? Math.round((eMs - sMs) / 1000) : 0,
        title: r.title || '',
        category: r.category || '',
        categories,
      };
    });
    const eligibleBroadcasts = broadcasts.filter((b) => !isScheduleOrFragmentBroadcast(b));
    const eligibleVodIds = new Set(eligibleBroadcasts.map((b) => b.vodId).filter(Boolean));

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
        meta,
      };
      if (item.videoKind === 'youtube_full_replay' || item.videoKind === 'full_replay') {
        replays.push(item);
      } else if (item.videoKind === 'youtube_edit' && !meta.isShort) {
        edits.push(item);
      }
    }

    // Immutability guard: evaluate edits that do NOT already have verified/multi/inferred/existing broadcast_edit links.
    const unmatchedEdits = edits
      .filter((e) => (e.meta?.agentStandaloneLocked !== true && e.meta?.managerLocked !== true && e.meta?.withdrawn !== true) || reverify)
      .filter((e) => !['verified', 'verified_broadcast', 'multi_broadcast', 'inferred', 'held'].includes(e.matchStatus))
      .filter((e) => !(relByVideo.get(e.videoId) || []).some((r) => r.relation === 'broadcast_edit'))
      .slice(0, Number.isFinite(Number(maxEdits)) ? Math.max(0, Number(maxEdits)) : edits.length);

    const compilationWindows = unmatchedEdits
      .map((e) => parseCompilationCalendarWindow(e.title, e.publishedOn))
      .filter((w) => w.isCompilation && w.startDate && w.endDate);
    const inCompilationWindow = (dateStr) => Boolean(dateStr && compilationWindows.some((w) => dateStr >= w.startDate && dateStr <= w.endDate));
    const orderedReplays = (compilationWindows.length && Number.isFinite(Number(maxReplays)))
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
    const replayBroadcastMap = new Map();
    let pairedReplays = 0;
    const boundedReplays = Number.isFinite(Number(maxReplays)) ? orderedReplays.slice(0, Math.max(0, Number(maxReplays))) : orderedReplays;
    for (const rep of boundedReplays) {
      if ((rep.meta?.agentStandaloneLocked === true || rep.meta?.managerLocked === true || rep.meta?.withdrawn === true) && !reverify) continue;
      const allRepRels = relByVideo.get(rep.videoId) || [];
      const existingRels = allRepRels.filter((r) => r.relation === 'broadcast_replay');
      const existingDate = existingRels[0]?.local_date || '';
      const isProtectedReplay = rep.matchStatus === 'inferred'
        || rep.matchStatus === 'held'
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
            const curBroadcast = broadcasts.find((b) => b.date === existingDate) || { date: existingDate, broadcastKey: null, vodId: '' };
            replayBroadcastMap.set(rep.videoId, curBroadcast);
          }
          continue;
        }
        replayBroadcastMap.set(rep.videoId, freshMatch.broadcast);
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
        ? { broadcast: broadcasts.find((b) => b.date === existingDate) || { date: existingDate, broadcastKey: null, vodId: '' }, explicitDate: existingRels.some((r) => r.evidence !== 'vtt_replay_window_pair') }
        : freshMatch;
      if (!matched || !matched.broadcast?.date) continue;
      replayBroadcastMap.set(rep.videoId, matched.broadcast);
      if (!existingDate) {
        pairedReplays += 1;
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

    const vttIndex = !vttByVideoId ? await buildVttDirIndex(vttCacheDir) : null;
    const hasCachedVtt = (vid) => (vttByVideoId ? Boolean(vttByVideoId[vid]) : Boolean(vttIndex?.has(vid)));
    const replayYtDlp = skipReplayDownload ? '' : ytDlpBin;
    const editYtDlp = skipEditDownload ? '' : ytDlpBin;

    // Phase 3a: Bounded low-memory VTT download pre-pass before loading any source cues into RAM.
    const isCausalCandidateReplayDate = (bDate) => Boolean(
      bDate && unmatchedEdits.some((e) => {
        if (!e.publishedOn) return false;
        const calWin = parseCompilationCalendarWindow(e.title, e.publishedOn);
        if (calWin.isCompilation && calWin.startDate && calWin.endDate) {
          return bDate >= calWin.startDate && bDate <= calWin.endDate;
        }
        const diff = dateDiffDays(e.publishedOn, bDate);
        return diff != null && diff >= 0 && diff <= EXTENDED_STAGE_LOOKBACK_DAYS;
      }),
    );
    const eligibleReplays = boundedReplays.filter((rep) => {
      const pairedBroadcast = replayBroadcastMap.get(rep.videoId) || null;
      return Boolean(pairedBroadcast?.date && !isScheduleOrFragmentBroadcast(pairedBroadcast) && isCausalCandidateReplayDate(pairedBroadcast.date));
    });
    const priorityReplays = compilationWindows.length
      ? [
          ...eligibleReplays.filter((rep) => inCompilationWindow(replayBroadcastMap.get(rep.videoId)?.date)),
          ...eligibleReplays.filter((rep) => !inCompilationWindow(replayBroadcastMap.get(rep.videoId)?.date)),
        ]
      : eligibleReplays;

    if (!vttByVideoId && unmatchedEdits.length > 0 && (editYtDlp || replayYtDlp)) {
      const fetchBudget = { remaining: incremental ? 12 : 250 };
      if (editYtDlp) {
        for (const edit of unmatchedEdits) {
          if (fetchBudget.remaining <= 0 || runnerBlocked) break;
          if (vttIndex?.has(edit.videoId)) continue;
          await fetchWithCooldown(edit.videoId, edit.publishedOn, editYtDlp, { vttIndex, fetchBudget, metadataOnly: true });
        }
      }
      if (replayYtDlp) {
        for (const rep of priorityReplays) {
          if (fetchBudget.remaining <= 0 || runnerBlocked) break;
          if (vttIndex?.has(rep.videoId)) continue;
          await fetchWithCooldown(rep.videoId, rep.publishedOn, replayYtDlp, { vttIndex, fetchBudget, metadataOnly: true });
        }
      }
    }

    // Phase 3b: Load only edits with cached VTTs and compact source cues for demand-driven candidates.
    const toCompactCues = (cues) => cues.map((c) => ({ startSec: c.startSec, endSec: c.endSec, norm: c.norm }));

    const activeEditItems = [];
    const neededBroadcasts = new Map();
    for (const edit of unmatchedEdits) {
      if (!edit.publishedOn || !hasCachedVtt(edit.videoId)) continue;
      const vtt = await fetchVideoVttText(edit.videoId, { workspaceDir, vttCacheDir, vttByVideoId, vttIndex });
      const editCues = parseVttCues(vtt);
      if (editCues.length < 4) continue;
      const calWin = parseCompilationCalendarWindow(edit.title, edit.publishedOn);
      const compilationEdit = calWin.isCompilation;
      const editExplicitCats = Array.isArray(edit.meta?.categories)
        ? edit.meta.categories.map((c) => String(c || '').trim()).filter((c) => c && c !== 'talk' && c !== '소통')
        : [];
      const hasBroadcastCategoryConflict = (broadcast) => {
        if (compilationEdit || !editExplicitCats.length) return false;
        const bCats = Array.isArray(broadcast?.categories) ? broadcast.categories : [];
        if (!bCats.length) return false;
        return !editExplicitCats.some((c) => bCats.includes(c));
      };
      for (const b of eligibleBroadcasts) {
        if (!b.date || hasBroadcastCategoryConflict(b)) continue;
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
      const pairedBroadcast = replayBroadcastMap.get(rep.videoId) || null;
      if (!pairedBroadcast?.date || !loadedDates.has(pairedBroadcast.date)) continue;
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
          date: bDate,
        });
      }
    }

    // Phase 3c: Target-gram-filtered 8-gram alignment per edit.
    let alignedEdits = 0;
    let totalIntervals = 0;

    for (const { edit, editCues, calWin, compilationEdit, hasBroadcastCategoryConflict } of activeEditItems) {
      const editGramSet = collectTargetCueGrams(editCues, DEFAULT_GRAM_SIZE);
      if (!editGramSet.size) continue;

      const runStage = (minDiffDays, maxDiffDays) => {
        const eligibleCues = new Map();
        const sourceDates = new Map();
        for (const [srcKey, meta] of sourceMetaByKey.entries()) {
          if (meta.sourcePlatform === 'chzzk' && !eligibleVodIds.has(meta.sourceVideoId) && !meta.broadcast?.vodId) continue;
          if (meta.broadcast && (isScheduleOrFragmentBroadcast(meta.broadcast) || hasBroadcastCategoryConflict(meta.broadcast))) continue;
          const bDate = meta.date;
          const diff = dateDiffDays(edit.publishedOn, bDate);
          if (diff == null || diff < minDiffDays || diff > maxDiffDays) continue;
          eligibleCues.set(srcKey, sourceCuesByKey.get(srcKey));
          sourceDates.set(srcKey, bDate);
        }
        if (!eligibleCues.size) return [];
        const inverted = indexSourceCaptionGrams(eligibleCues, {
          gramSize: DEFAULT_GRAM_SIZE,
          allowedGrams: editGramSet,
        });
        return extractDisjointAlignedMatches(editCues, inverted, {
          sourceDates,
          publishedOn: edit.publishedOn,
          title: edit.title,
          maxMatches: compilationEdit ? 8 : 6,
        }).map((m) => ({
          ...m,
          meta: sourceMetaByKey.get(m.sourceId),
        }));
      };

      let accepted = runStage(0, PRIMARY_STAGE_LOOKBACK_DAYS);
      if (!accepted.length) {
        accepted = runStage(PRIMARY_STAGE_LOOKBACK_DAYS + 1, EXTENDED_STAGE_LOOKBACK_DAYS);
      }
      const minFinalAlignedCues = (calWin.isCompilation && calWin.startDate && calWin.endDate)
        ? MIN_COMPILATION_ALIGNED_CUES
        : MIN_VERIFIED_ALIGNED_CUES;
      accepted = accepted.filter((m) => Number(m.nonOverlappingCues || 0) >= minFinalAlignedCues);
      if (!accepted.length) continue;

      // Deduplicate by resolved broadcastKey / date, keeping strongest alignment per source broadcast.
      const dedupByBroadcast = new Map();
      for (const m of accepted) {
        const bKey = m.meta?.broadcast?.broadcastKey || `${m.meta?.sourcePlatform}:${m.meta?.sourceVideoId}:${m.broadcastDate}`;
        if (!dedupByBroadcast.has(bKey)) dedupByBroadcast.set(bKey, m);
      }
      const uniqueAccepted = [...dedupByBroadcast.values()];
      const tier = (compilationEdit || uniqueAccepted.length > 1) ? 'multi_broadcast_segments' : 'single_broadcast_primary';
      const touchedDates = new Map();

      for (const m of uniqueAccepted) {
        const meta = m.meta;
        const linkedDate = meta?.broadcast?.date || m.broadcastDate || '';
        if (!linkedDate) continue;
        if (!touchedDates.has(linkedDate)) {
          const targetKey = meta?.broadcast?.broadcastKey || (meta?.broadcast?.vodId ? `chzzk:${meta.broadcast.vodId}` : `youtube:${meta?.sourceVideoId}`);
          const targetTag = `target:${targetKey}`;
          touchedDates.set(
            linkedDate,
            `${targetTag} Cue-aligned transcript verified (${m.nonOverlappingCues} cues, ${m.clusterDistinctGrams} distinct 8-grams)`,
          );
        }
      }
      if (!touchedDates.size) continue;

      await store.withTransaction(async () => {
        for (const m of uniqueAccepted) {
          const meta = m.meta;
          const linkedDate = meta?.broadcast?.date || m.broadcastDate || '';
          if (!linkedDate) continue;
          const srcPlatform = meta?.sourcePlatform || 'youtube';
          const srcVideoId = meta?.sourceVideoId || m.sourceId;
          const bId = meta?.broadcast?.broadcastKey || `youtube:${srcVideoId}`;
          const refAssetId = meta?.refAssetId || m.sourceId;

          for (let idx = 0; idx < m.intervals.length; idx += 1) {
            const iv = m.intervals[idx];
            const ivId = `vtt_${createHash('sha1').update(`${edit.videoId}:${srcPlatform}:${srcVideoId}:${idx}:${iv.editStartSec}`).digest('hex').slice(0, 14)}`;
            await store.DB.prepare(`
              INSERT INTO dayline_vodmatch_intervals
                (interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id,
                 source_id, reference_asset_id, edit_start_sec, edit_end_sec, source_start_sec, source_end_sec,
                 attribution_tier, assembly_job_id, assembly_revision, media_signature, status, updated_at)
              VALUES (?, 'youtube', ?, ?, ?, ?, 'vtt-align', ?, ?, ?, ?, ?, ?, 'cva-dayline-vtt', 'vtt-8gram-v2', ?, 'verified', ?)
              ON CONFLICT(interval_id) DO UPDATE SET
                edit_end_sec = excluded.edit_end_sec,
                source_end_sec = excluded.source_end_sec,
                attribution_tier = excluded.attribution_tier,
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
              tier,
              `8gram:${m.clusterDistinctGrams}:cues:${m.nonOverlappingCues}`,
              nowIso,
            ).run();
            totalIntervals += 1;
          }
        }

        for (const [dt, evText] of touchedDates.entries()) {
          await store.DB.prepare(`
            INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
            VALUES ('youtube', ?, ?, 'broadcast_edit', ?, ?)
            ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence
          `).bind(edit.videoId, dt, `https://www.youtube.com/watch?v=${edit.videoId}`, evText).run();
        }

        const statusVal = (compilationEdit || uniqueAccepted.length > 1) ? 'multi_broadcast' : 'verified_broadcast';
        const mergedDates = [...new Set([...(Array.isArray(edit.meta?.broadcastDates) ? edit.meta.broadcastDates : []), ...touchedDates.keys()])].sort();
        const nextMeta = { ...edit.meta, matchStatus: statusVal, matchProof: 'vtt_8gram_offset_shortlist', broadcastDates: mergedDates };
        await store.DB.prepare(
          `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
        ).bind(statusVal, JSON.stringify(nextMeta), edit.videoId).run();
      });

      alignedEdits += 1;
    }

    if (ledgerDirty) {
      await writeVttAttemptLedger(vttCacheDir, attemptLedger);
    }

    return {
      ok: true,
      incremental: Boolean(incremental),
      ...(softFail && runnerBlocked ? { softFailed: true } : {}),
      ...(runnerBlocked ? {
        runnerBlocked: true,
        runnerBlockedUntilMs: Number(attemptLedger?._meta?.runnerBlockedUntilMs || 0) || null,
      } : {}),
      replaysScanned: replays.length,
      replaysWithVtt,
      chzzkCuesLoaded,
      pairedReplays,
      editsEvaluated: unmatchedEdits.length,
      alignedEdits,
      totalIntervals,
      vttCacheDir,
    };
  } finally {
    store.close();
  }
}
