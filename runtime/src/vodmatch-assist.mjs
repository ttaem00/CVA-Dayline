import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { syncTaxonomyAndPackFiles } from './activity-extractor.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { fetchVideoVttText, parseCompilationCalendarWindow, parseVttCues, runVodMatchVtt } from './vodmatch-vtt.mjs';
import { ensureYtDlpBinary } from './ytdlp-bootstrap.mjs';

const defaultExecFile = promisify(nodeExecFile);
const DAY_MS = 86_400_000;
const DEFAULT_ADAPTIVE_LAG_DAYS = 180;
const MAX_HARD_LOOKBACK_DAYS = 366;
const LONG_LAG_RATIONALE_DAYS = 90;
const MIN_LONG_LAG_RATIONALE_LEN = 12;

function dateDiffDays(laterIso, earlierIso) {
  if (!laterIso || !earlierIso) return null;
  const a = Date.parse(`${laterIso}T00:00:00Z`);
  const b = Date.parse(`${earlierIso}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((a - b) / DAY_MS);
}

export function sampleTranscriptHighlights(cues = [], maxChars = 1200) {
  const list = Array.isArray(cues) ? cues.filter((c) => c && c.text) : [];
  if (!list.length) return '';
  const selected = new Set();
  const n = list.length;
  for (let i = 0; i < Math.min(8, n); i += 1) selected.add(i);
  const midStart = Math.max(0, Math.floor(n / 2) - 3);
  for (let i = midStart; i < Math.min(n, midStart + 6); i += 1) selected.add(i);
  for (let i = Math.max(0, n - 8); i < n; i += 1) selected.add(i);

  const clueRe = /(?:합방|대회|스크림|내전|서버|롤|발로란트|마인크래프트|배그|월즈|롤드컵|LCK|[A-Z][a-z]{2,}|[가-힣]{2,}(?:님|랑|이랑|같이|대전|컵))/;
  let clueHits = 0;
  for (let i = 0; i < n && clueHits < 8; i += 1) {
    if (selected.has(i)) continue;
    if (clueRe.test(String(list[i].text || ''))) {
      selected.add(i);
      clueHits += 1;
    }
  }

  const ordered = [...selected].sort((a, b) => a - b);
  return ordered.map((idx) => list[idx].text).join(' ').replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function computeAdaptiveMaxLagDays(relRows = [], editPubById = new Map()) {
  const lags = [];
  for (const rel of relRows || []) {
    if (rel.relation !== 'broadcast_edit' || !rel.local_date) continue;
    const pubOn = editPubById.get(rel.video_id);
    const diff = pubOn ? dateDiffDays(pubOn, rel.local_date) : null;
    if (diff != null && diff >= 0 && diff <= MAX_HARD_LOOKBACK_DAYS) {
      lags.push(diff);
    }
  }
  if (!lags.length) return DEFAULT_ADAPTIVE_LAG_DAYS;
  lags.sort((a, b) => a - b);
  const p95 = lags[Math.min(lags.length - 1, Math.floor((lags.length - 1) * 0.95))];
  return Math.max(120, Math.min(MAX_HARD_LOOKBACK_DAYS, Math.ceil(p95 * 1.5)));
}

/**
 * Step 6 Option 1 (`llm_assist`):
 * Export unlinked YouTube edits alongside early/mid/late + clue subtitle excerpts and adaptive-lag broadcasts.
 */
export async function exportVodMatchCandidates(workspaceDir, {
  outPath = '',
  maxEdits = Infinity,
  months = 12,
  rootDir = undefined,
  nowMs = Date.now(),
  vttByVideoId = null,
  execFileFn = defaultExecFile,
  fetchSubtitles = false,
  includeInferred = false,
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const lookbackMonths = Math.max(1, Number(months) || 12);
  const lookbackDays = lookbackMonths === 12 ? 366 : Math.round(lookbackMonths * 30.5);
  const minDate = new Date(nowMs + 9 * 3_600_000 - lookbackDays * DAY_MS).toISOString().slice(0, 10);
  let ytDlpBin = '';
  if (fetchSubtitles && !vttByVideoId) {
    try {
      const binRes = await ensureYtDlpBinary(workspaceDir, { provider: 'subtitle_vtt', execFileFn, nowMs });
      ytDlpBin = binRes.binaryPath || '';
    } catch {
      ytDlpBin = '';
    }
  }

  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: editRows }, { results: recordRows }, { results: intervalRows }, { results: curationRows }, { results: relRows }] = await Promise.all([
      store.DB.prepare(
        `SELECT video_id, video_kind, title, published_on, metadata_json, search_text, match_status
         FROM dayline_archive_videos
         WHERE platform = 'youtube' AND video_kind IN ('youtube_edit', 'youtube_full_replay')
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND (published_on IS NULL OR published_on >= ?)
         ORDER BY published_on DESC LIMIT 1200`
      ).bind(minDate).all(),
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, category, details_json
         FROM broadcast_records WHERE ended_ms <= ? ORDER BY local_date DESC, start_at DESC LIMIT 2000`
      ).bind(nowMs).all(),
      store.DB.prepare(`SELECT DISTINCT edit_video_id FROM dayline_vodmatch_intervals WHERE status = 'verified'`).all(),
      store.DB.prepare(`SELECT broadcast_key, display_title, what_happened, scenes_json FROM dayline_curations WHERE withdrawn = 0`).all(),
      store.DB.prepare(`SELECT video_id, local_date, relation FROM dayline_archive_relations WHERE platform = 'youtube' AND relation IN ('broadcast_edit', 'broadcast_replay')`).all(),
    ]);

    const editPubById = new Map((editRows || []).map((r) => [r.video_id, r.published_on || '']));
    const broadcastEditRels = (relRows || []).filter((r) => r.relation === 'broadcast_edit');
    const linkedReplayIds = new Set((relRows || []).filter((r) => r.relation === 'broadcast_replay').map((r) => String(r.video_id)));
    const adaptiveLagDays = computeAdaptiveMaxLagDays(broadcastEditRels, editPubById);

    const verifiedSet = new Set((intervalRows || []).map((r) => String(r.edit_video_id)));
    const curationMap = new Map((curationRows || []).map((c) => [c.broadcast_key, c]));
    const broadcasts = (recordRows || []).map((r) => {
      let details = {};
      try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
      const vodId = String(details.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.record_id)) ? r.record_id : '') || '');
      const broadcastKey = details.broadcastId || (vodId ? `chzzk:${vodId}` : `record:${r.source}:${r.record_id}`);
      const cur = curationMap.get(broadcastKey);
      const changes = Array.isArray(details.changes)
        ? details.changes.slice(0, 10).map((c) => ({ category: c?.category || '', title: String(c?.title || '').slice(0, 80) }))
        : [];
      return {
        broadcastKey,
        date: r.local_date,
        title: r.title || '',
        displayTitle: cur?.display_title || '',
        category: r.category || '',
        whatHappened: String(cur?.what_happened || '').slice(0, 200),
        ...(changes.length ? { changes } : {}),
      };
    });

    const editLimit = Number.isFinite(Number(maxEdits)) ? Math.max(0, Number(maxEdits)) : Infinity;
    const includeInferredResolved = Boolean(includeInferred);
    const items = [];
    for (const row of editRows || []) {
      const resolvedStatuses = includeInferredResolved
        ? ['verified', 'verified_broadcast', 'multi_broadcast']
        : ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'];
      if (resolvedStatuses.includes(row.match_status) || verifiedSet.has(row.video_id)) continue;
      if (row.video_kind === 'youtube_full_replay' && linkedReplayIds.has(row.video_id)) continue;
      if (items.length >= editLimit) break;
      let meta = {};
      try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
      if (meta.isShort) continue;
      const pubOn = row.published_on || meta.publishedOn || '';
      const vttText = await fetchVideoVttText(row.video_id, {
        workspaceDir,
        vttCacheDir,
        ytDlpBin,
        execFileFn,
        vttByVideoId,
      });
      const cues = parseVttCues(vttText);
      const transcriptPreview = sampleTranscriptHighlights(cues);
      const compWin = parseCompilationCalendarWindow(row.title || '', pubOn);
      const videoClueCorpus = `${row.title || ''} ${row.search_text || ''}`.toLowerCase();
      const explicitDateClues = new Set();
      const addClueIso = (yr, mo, da) => {
        if (!Number.isInteger(yr) || !Number.isInteger(mo) || !Number.isInteger(da)) return;
        if (yr < 2018 || yr > 2099 || mo < 1 || mo > 12 || da < 1 || da > 31) return;
        const iso = `${yr}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
        const dCheck = new Date(`${iso}T00:00:00Z`);
        if (Number.isFinite(dCheck.getTime()) && dCheck.toISOString().slice(0, 10) === iso) {
          explicitDateClues.add(iso);
        }
      };
      for (const m of videoClueCorpus.matchAll(/(20\d{2})[.\-/년\s]+(0?[1-9]|1[0-2])[.\-/월\s]+(0?[1-9]|[12]\d|3[01])/g)) {
        addClueIso(Number(m[1]), Number(m[2]), Number(m[3]));
      }
      for (const m of videoClueCorpus.matchAll(/(?<![\d./-])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d{2})(?![\d./-])/g)) {
        addClueIso(Number(m[3]), Number(m[1]), Number(m[2]));
      }
      for (const m of videoClueCorpus.matchAll(/(?<!\d)(\d{2})\s*[.\-/년]\s*(0?[1-9]|1[0-2])\s*[.\-/월]\s*(0?[1-9]|[12]\d|3[01])(?!\d)/g)) {
        const yy = Number(m[1]);
        if (yy >= 18) addClueIso(2000 + yy, Number(m[2]), Number(m[3]));
      }
      for (const m of videoClueCorpus.matchAll(/(?:^|[\[\s(【_#-])(?:20)?(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=[\]\s)】_#-]|$)/g)) {
        const yy = Number(m[1]);
        if (yy >= 18) addClueIso(2000 + yy, Number(m[2]), Number(m[3]));
      }
      const monthDayClues = new Set();
      const addMonthDay = (mo, da) => {
        if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
          monthDayClues.add(`${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`);
        }
      };
      for (const m of videoClueCorpus.matchAll(/(?<![\d년])(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) {
        addMonthDay(Number(m[1]), Number(m[2]));
      }
      for (const m of videoClueCorpus.matchAll(/(?<![\d./-])(0?[1-9]|1[0-2])\s*[./]\s*(0?[1-9]|[12]\d|3[01])(?![\d./-])/g)) {
        addMonthDay(Number(m[1]), Number(m[2]));
      }
      const inFullLookback = broadcasts.filter((b) => {
        if (!pubOn || !b.date) return false;
        const diff = dateDiffDays(pubOn, b.date);
        return diff != null && diff >= 0 && diff <= MAX_HARD_LOOKBACK_DAYS;
      });
      const inLagWindow = inFullLookback.filter((b) => {
        const diff = dateDiffDays(pubOn, b.date);
        return (diff != null && diff <= adaptiveLagDays)
          || explicitDateClues.has(b.date)
          || monthDayClues.has(String(b.date || '').slice(5))
          || (compWin.isCompilation && compWin.startDate && compWin.endDate && b.date >= compWin.startDate && b.date <= compWin.endDate);
      });
      let candidateBroadcasts = inLagWindow.length ? inLagWindow : inFullLookback;
      const clueTokens = [...new Set(
        String(row.title || '')
          .toLowerCase()
          .replace(/[【】\[\]()+|/.,!?~:_]+/g, ' ')
          .split(/\s+/)
          .filter((t) => t.length >= 2 && !/^\d+$/.test(t)),
      )];
      const scoreBroadcastClues = (b) => {
        let s = 0;
        if (compWin.isCompilation && compWin.startDate && compWin.endDate && b.date >= compWin.startDate && b.date <= compWin.endDate) {
          s += 1000;
        }
        if (explicitDateClues.has(b.date)) s += 500;
        else if (monthDayClues.has(String(b.date || '').slice(5))) s += 250;
        const bText = [
          b.title || '',
          b.displayTitle || '',
          b.category || '',
          b.whatHappened || '',
          ...(Array.isArray(b.changes) ? b.changes.map((c) => `${c.category || ''} ${c.title || ''}`) : []),
        ].join(' ').toLowerCase();
        let tokHits = 0;
        for (const tok of clueTokens) {
          if (bText.includes(tok)) tokHits += 1;
        }
        s += Math.min(150, tokHits * 30);
        const diff = pubOn && b.date ? (dateDiffDays(pubOn, b.date) ?? 366) : 366;
        s += Math.max(0, 30 - Math.min(30, Math.max(0, diff)));
        return s;
      };
      candidateBroadcasts = candidateBroadcasts
        .slice()
        .sort((a, b) => scoreBroadcastClues(b) - scoreBroadcastClues(a) || String(b.date || '').localeCompare(String(a.date || '')))
        .slice(0, 80);

      const extractedDateClues = [
        ...[...explicitDateClues].sort(),
        ...[...monthDayClues].sort().map((md) => `MM-DD:${md}`),
      ];
      const numericTokens = [...new Set(
        String(`${row.title || ''} ${row.search_text || ''}`)
          .match(/\b\d{1,4}(?:[./:-]\d{1,4}){1,2}\b/g) || [],
      )].slice(0, 12);
      const candidateClues = {
        dates: [...explicitDateClues].sort(),
        monthDays: [...monthDayClues].sort(),
        numericTokens,
      };
      items.push({
        videoId: row.video_id,
        videoKind: row.video_kind || 'youtube_edit',
        title: row.title || '',
        publishedOn: pubOn,
        durationSeconds: meta.durationSeconds ?? null,
        descriptionExcerpt: String(row.search_text || '').slice(0, 500),
        ...(extractedDateClues.length ? { extractedDateClues } : {}),
        ...(candidateClues.dates.length || candidateClues.monthDays.length || candidateClues.numericTokens.length ? { candidateClues } : {}),
        ...(compWin.isCompilation ? { compilationWindow: { startDate: compWin.startDate, endDate: compWin.endDate, kind: compWin.kind } } : {}),
        ...(transcriptPreview ? { transcriptPreview } : {}),
        candidateBroadcasts,
      });
    }

    const payload = {
      schema: 'cva-dayline.vodmatch-llm-assist.v2',
      generatedAt: new Date(nowMs).toISOString(),
      workspace: paths.root,
      rules: {
        adaptiveLagDays,
        maxLookbackDays: MAX_HARD_LOOKBACK_DAYS,
        longLagRationaleRequiredOverDays: LONG_LAG_RATIONALE_DAYS,
        minLongLagRationaleLength: MIN_LONG_LAG_RATIONALE_LEN,
        requireHighConfidence: true,
        forbidFabricatedIntervals: true,
      },
      unlinkedEditCount: items.length,
      items,
    };

    if (outPath) {
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    }
    return payload;
  } finally {
    store.close();
  }
}

/**
 * Step 6 Option 1 Apply (`llm_assist`):
 * Persists high-confidence broadcast-level matches (`<= 60d`, `broadcastDate <= publishedOn`)
 * while strictly rejecting low confidence or fabricated interval timestamps.
 */
export async function applyVodMatchLinks(workspaceDir, inputOrPath, {
  rootDir = undefined,
} = {}) {
  let raw = inputOrPath;
  if (typeof inputOrPath === 'string') {
    raw = JSON.parse(await readFile(inputOrPath, 'utf8'));
  }
  const links = Array.isArray(raw?.matches) ? raw.matches : (Array.isArray(raw?.links) ? raw.links : []);

  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: videoRows }, { results: recordRows }] = await Promise.all([
      store.DB.prepare(`SELECT video_id, video_kind, published_on, metadata_json, playback_status, match_status FROM dayline_archive_videos WHERE platform = 'youtube'`).all(),
      store.DB.prepare(`SELECT source, record_id, local_date, details_json FROM broadcast_records`).all(),
    ]);

    const videoById = new Map((videoRows || []).map((v) => {
      let meta = {};
      try { meta = JSON.parse(v.metadata_json || '{}'); } catch { meta = {}; }
      return [v.video_id, {
        videoKind: v.video_kind || meta.videoKind || 'youtube_edit',
        publishedOn: v.published_on || meta.publishedOn || '',
        playbackStatus: v.playback_status || meta.playbackStatus || '',
        matchStatus: v.match_status || meta.matchStatus || '',
        meta,
      }];
    }));
    const validBroadcastDatesByKey = new Map();
    const validDates = new Set();
    for (const r of recordRows || []) {
      let details = {};
      try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
      const vodId = String(details.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.record_id)) ? r.record_id : '') || '');
      const key = details.broadcastId || (vodId ? `chzzk:${vodId}` : `record:${r.source}:${r.record_id}`);
      validBroadcastDatesByKey.set(key, r.local_date);
      validDates.add(r.local_date);
    }

    let applied = 0;
    let nullConfirmed = 0;
    let standaloneLocked = 0;
    let curationOverridesUpdated = 0;
    const rejected = [];
    const explicitEditCategoriesPatch = {};
    const rejectedFalseEditRelationsPatch = {};

    for (const item of links) {
      const videoId = String(item?.videoId || '').trim();
      if (!videoId || !videoById.has(videoId)) {
        rejected.push({ videoId, reason: 'unknown_video' });
        continue;
      }
      const existingVid = videoById.get(videoId);
      if (existingVid.playbackStatus === 'withdrawn' || existingVid.meta?.withdrawn === true) {
        rejected.push({ videoId, reason: 'withdrawn_video' });
        continue;
      }

      const itemExplicitCats = Array.isArray(item?.explicitCategories)
        ? [...new Set(item.explicitCategories.map((c) => String(c || '').trim()).filter(Boolean))]
        : [];
      if (itemExplicitCats.length) {
        explicitEditCategoriesPatch[videoId] = itemExplicitCats;
        curationOverridesUpdated += 1;
      }
      const itemRejectedDates = [];
      for (const rawD of (Array.isArray(item?.rejectedDates) ? item.rejectedDates : [])) {
        const d = String(rawD || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(d)) itemRejectedDates.push(d);
      }
      for (const rawBk of (Array.isArray(item?.rejectedBroadcastKeys) ? item.rejectedBroadcastKeys : [])) {
        const bk = String(rawBk || '').trim();
        const mappedDate = validBroadcastDatesByKey.get(bk) || (/^\d{4}-\d{2}-\d{2}$/.test(bk) ? bk : '');
        if (mappedDate) itemRejectedDates.push(mappedDate);
      }
      if (itemRejectedDates.length) {
        rejectedFalseEditRelationsPatch[videoId] = [...new Set([
          ...(rejectedFalseEditRelationsPatch[videoId] || []),
          ...itemRejectedDates,
        ])];
        curationOverridesUpdated += 1;
      }

      const rawConf = item?.confidence;
      const numConf = typeof rawConf === 'number' ? rawConf : (typeof rawConf === 'string' && /^\d+(?:\.\d+)?$/.test(rawConf.trim()) ? Number(rawConf.trim()) : NaN);
      const confStr = String(rawConf || '').trim().toLowerCase();
      const conf = Number.isFinite(numConf) ? (numConf >= 0.75 ? 'high' : 'low') : confStr;
      const rationaleStr = String(item?.rationale || '').trim();

      const rawKeys = Array.isArray(item?.broadcastKeys) ? item.broadcastKeys.map((k) => String(k || '').trim()).filter(Boolean) : [];
      const rawDates = Array.isArray(item?.broadcastDates) ? item.broadcastDates.map((d) => String(d || '').trim()).filter(Boolean) : [];
      const singleKey = item?.broadcastKey == null ? '' : String(item.broadcastKey).trim();
      const singleDate = item?.broadcastDate == null ? '' : String(item.broadcastDate).trim();
      const decisionStr = String(item?.decision || '').trim().toLowerCase();
      const hasMatchIntent = rawKeys.length > 0 || rawDates.length > 0 || Boolean(singleKey) || Boolean(singleDate)
        || Boolean(decisionStr) || item?.broadcastKey === null || item?.unmatched === true;

      if (!hasMatchIntent && (itemExplicitCats.length || itemRejectedDates.length)) {
        continue;
      }

      if (['verified', 'verified_broadcast'].includes(existingVid.matchStatus)) {
        rejected.push({ videoId, reason: 'already_verified' });
        continue;
      }
      if (Array.isArray(item.intervals) && item.intervals.length > 0) {
        throw new Error(`LLM_ASSIST_CANNOT_FABRICATE_INTERVALS:${videoId}`);
      }

      if (decisionStr === 'standalone_offstream') {
        const lockOk = conf === 'high' || (Number.isFinite(numConf) && numConf >= 0.7);
        if (!lockOk) {
          rejected.push({ videoId, reason: `confidence_${conf || 'missing'}` });
          continue;
        }
        if (rationaleStr.length < 8) {
          rejected.push({ videoId, reason: 'insufficient_standalone_rationale' });
          continue;
        }
        const vidState = videoById.get(videoId);
        const prevMeta = vidState.meta || {};
        const nextMeta = {
          ...prevMeta,
          matchStatus: 'unmatched',
          matchProof: 'llm_standalone_offstream',
          agentStandaloneLocked: true,
          standaloneRationale: rationaleStr.slice(0, 240),
        };
        delete nextMeta.broadcastDates;
        delete nextMeta.broadcastKeys;
        delete nextMeta.verifiedBroadcastDate;
        delete nextMeta.verifiedBroadcastDates;
        const runTx = typeof store.withTransaction === 'function' ? (fn) => store.withTransaction(fn) : (fn) => fn();
        await runTx(async () => {
          await store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation IN ('broadcast_edit', 'broadcast_replay')`
          ).bind(videoId).run();
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = 'unmatched', metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(JSON.stringify(nextMeta), videoId).run();
        });
        vidState.meta = nextMeta;
        vidState.matchStatus = 'unmatched';
        standaloneLocked += 1;
        continue;
      }

      const isExplicitNull = !rawKeys.length && !rawDates.length && !singleDate
        && ((item?.broadcastKey === null && item?.unmatched !== false) || item?.unmatched === true);

      if (isExplicitNull) {
        const nullOk = conf === 'high' || (Number.isFinite(numConf) && numConf >= 0.7);
        if (!nullOk) {
          rejected.push({ videoId, reason: `confidence_${conf || 'missing'}` });
          continue;
        }
        const vidState = videoById.get(videoId);
        const prevMeta = vidState.meta || {};
        const nextMeta = {
          ...prevMeta,
          matchStatus: 'unmatched',
          matchProof: 'llm_null_standalone',
        };
        delete nextMeta.broadcastDates;
        delete nextMeta.broadcastKeys;
        delete nextMeta.verifiedBroadcastDate;
        delete nextMeta.verifiedBroadcastDates;
        const runTx = typeof store.withTransaction === 'function' ? (fn) => store.withTransaction(fn) : (fn) => fn();
        await runTx(async () => {
          await store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation IN ('broadcast_edit', 'broadcast_replay')`
          ).bind(videoId).run();
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = 'unmatched', metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(JSON.stringify(nextMeta), videoId).run();
        });
        vidState.meta = nextMeta;
        vidState.matchStatus = 'unmatched';
        nullConfirmed += 1;
        continue;
      }

      if (conf !== 'high') {
        rejected.push({ videoId, reason: `confidence_${conf || 'missing'}` });
        continue;
      }

      const targetMap = new Map();
      const addTarget = (k, d) => {
        const keyStr = String(k || '').trim();
        const keyKnown = keyStr ? validBroadcastDatesByKey.has(keyStr) : false;
        const resolvedKeyDate = keyKnown ? validBroadcastDatesByKey.get(keyStr) : '';
        const dateStr = String(d || resolvedKeyDate || '').trim();
        const badKey = Boolean(keyStr && (!keyKnown || (dateStr && resolvedKeyDate !== dateStr)));
        if (!dateStr) {
          targetMap.set(`__missing:${keyStr || targetMap.size}`, { broadcastKey: keyStr, broadcastDate: '', badKey });
          return;
        }
        const dedupId = `${dateStr}|${keyStr}`;
        if (!targetMap.has(dedupId)) {
          targetMap.set(dedupId, { broadcastKey: keyStr, broadcastDate: dateStr, badKey });
        }
      };

      if (rawKeys.length || rawDates.length) {
        const count = Math.max(rawKeys.length, rawDates.length);
        for (let idx = 0; idx < count; idx += 1) {
          addTarget(rawKeys[idx] || '', rawDates[idx] || '');
        }
      } else {
        addTarget(singleKey, singleDate);
      }

      const targets = [...targetMap.values()];
      const pubOn = existingVid.publishedOn;
      if (targets.some((t) => t.badKey)) {
        rejected.push({ videoId, reason: 'mismatched_broadcast_key' });
        continue;
      }
      if (!targets.length || targets.some((t) => !t.broadcastDate || !validDates.has(t.broadcastDate))) {
        rejected.push({ videoId, reason: 'missing_broadcast_date' });
        continue;
      }

      let rejectReason = '';
      for (const t of targets) {
        const diff = pubOn ? dateDiffDays(pubOn, t.broadcastDate) : null;
        if (diff == null || diff < 0) {
          rejectReason = 'future_broadcast';
          break;
        }
        if (diff > MAX_HARD_LOOKBACK_DAYS) {
          rejectReason = 'beyond_max_lag_window';
          break;
        }
        if (diff > LONG_LAG_RATIONALE_DAYS && rationaleStr.length < MIN_LONG_LAG_RATIONALE_LEN) {
          rejectReason = 'insufficient_long_lag_rationale';
          break;
        }
      }
      if (rejectReason) {
        rejected.push({ videoId, reason: rejectReason });
        continue;
      }

      const ytUrl = `https://www.youtube.com/watch?v=${videoId}`;
      const vidState = videoById.get(videoId);
      const prevMeta = vidState.meta;
      const mergedDates = [...new Set([
        ...(Array.isArray(prevMeta?.broadcastDates) ? prevMeta.broadcastDates : []),
        ...targets.map((t) => t.broadcastDate),
      ])].sort();
      const mergedKeys = [...new Set([
        ...(Array.isArray(prevMeta?.broadcastKeys) ? prevMeta.broadcastKeys : []),
        ...targets.map((t) => t.broadcastKey).filter(Boolean),
      ])].sort();
      const nextMatchStatus = mergedDates.length > 1 || mergedKeys.length > 1 ? 'multi_broadcast' : 'inferred';
      const nextMeta = {
        ...prevMeta,
        matchStatus: nextMatchStatus,
        matchProof: 'llm_assist_high',
        broadcastDates: mergedDates,
        ...(mergedKeys.length ? { broadcastKeys: mergedKeys } : {}),
      };
      const relKind = vidState.videoKind === 'youtube_full_replay' ? 'broadcast_replay' : 'broadcast_edit';
      const runTx = typeof store.withTransaction === 'function' ? (fn) => store.withTransaction(fn) : (fn) => fn();
      await runTx(async () => {
        for (const t of targets) {
          const targetPrefix = t.broadcastKey ? `target:${t.broadcastKey} ` : '';
          const evText = `${targetPrefix}llm_assist:${t.broadcastKey || t.broadcastDate}:${(rationaleStr || 'clue_match').slice(0, 120)}`;
          await store.DB.prepare(`
            INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
            VALUES ('youtube', ?, ?, ?, ?, ?)
            ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence
          `).bind(videoId, t.broadcastDate, relKind, ytUrl, evText).run();
        }
        await store.DB.prepare(
          `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
        ).bind(nextMatchStatus, JSON.stringify(nextMeta), videoId).run();
      });
      vidState.meta = nextMeta;
      applied += 1;
    }

    let packUpdated = false;
    if (Object.keys(explicitEditCategoriesPatch).length > 0 || Object.keys(rejectedFalseEditRelationsPatch).length > 0) {
      const packRes = await syncTaxonomyAndPackFiles(workspaceDir, {
        curationPatch: {
          ...(Object.keys(explicitEditCategoriesPatch).length ? { explicitEditCategories: explicitEditCategoriesPatch } : {}),
          ...(Object.keys(rejectedFalseEditRelationsPatch).length ? { rejectedFalseEditRelations: rejectedFalseEditRelationsPatch } : {}),
        },
        rootDir,
      });
      packUpdated = Boolean(packRes?.updated);
    }

    return { ok: true, applied, nullConfirmed, standaloneLocked, curationOverridesUpdated, packUpdated, rejected };
  } finally {
    store.close();
  }
}

/**
 * Step 6 Option 2 Preflight (`vodmatch-stt-plan`):
 * Computes concrete broadcast count, audio hours, estimated runtime & disk warning BEFORE user confirms heavy STT.
 */
export async function planLocalSttVodMatch(workspaceDir, {
  months = 3,
  maxBroadcasts = 0,
  includeInferred = false,
  rootDir = undefined,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const cachedVtts = existsSync(vttCacheDir)
    ? new Set((await readdir(vttCacheDir)).filter((f) => f.endsWith('.vtt')).map((f) => f.split('.')[0]))
    : new Set();

  const lookbackMonths = Math.max(1, Number(months) || 3);
  const lookbackDays = lookbackMonths === 12 ? 366 : Math.round(lookbackMonths * 30.5);
  const cutoffDate = new Date(nowMs + 9 * 3_600_000 - lookbackDays * DAY_MS).toISOString().slice(0, 10);
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: records }, { results: edits }] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, details_json
         FROM broadcast_records WHERE local_date >= ? AND ended_ms <= ? ORDER BY local_date DESC, start_at DESC`
      ).bind(cutoffDate, nowMs).all(),
      store.DB.prepare(
        `SELECT video_id FROM dayline_archive_videos
         WHERE platform = 'youtube' AND video_kind = 'youtube_edit'
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND COALESCE(match_status, 'unmatched') NOT IN (${includeInferred ? `'verified', 'verified_broadcast', 'multi_broadcast'` : `'verified', 'verified_broadcast', 'multi_broadcast', 'inferred'`})`
      ).all(),
    ]);

    const targets = [];
    for (const r of records || []) {
      let details = {};
      try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
      const vodId = String(details.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.record_id)) ? r.record_id : '') || '');
      if (!vodId || cachedVtts.has(vodId)) continue;
      const sMs = Date.parse(r.start_at);
      const eMs = Date.parse(r.end_at);
      const durationSec = (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) ? Math.round((eMs - sMs) / 1000) : 10_800;
      targets.push({ vodId, date: r.local_date, title: r.title || '', durationSec });
    }

    const bounded = maxBroadcasts > 0 ? targets.slice(0, maxBroadcasts) : targets;
    const totalHours = Number((bounded.reduce((acc, t) => acc + t.durationSec, 0) / 3600).toFixed(1));
    const estHoursLow = Number(Math.max(0.1, totalHours * 0.12).toFixed(1));
    const estHoursHigh = Number(Math.max(0.2, totalHours * 0.45).toFixed(1));
    const tempAudioMbPerVod = 85;

    return {
      ok: true,
      requiresConfirmation: true,
      confirmFlag: '--confirm-heavy-stt',
      months: Number(months) || 3,
      unmatchedEditCount: (edits || []).length,
      candidateBroadcastCount: bounded.length,
      totalCandidateCountBeforeCap: targets.length,
      totalAudioHours: totalHours,
      estimatedRuntimeHoursRange: [estHoursLow, estHoursHigh],
      estimatedTempAudioMbPerVod: tempAudioMbPerVod,
      warningKo: `로컬 STT 원본 생성 주의: 대상 방송 ${bounded.length}편(총 ${totalHours}시간)에 대해 저비트레이트 오디오를 스트리밍 추출·전사 후 즉시 삭제합니다. PC 사양·네트워크에 따라 약 ${estHoursLow}~${estHoursHigh}시간이 소요될 수 있으며 중단 시 체크포인트에서 이어집니다. 계속하려면 --confirm-heavy-stt 를 명시하세요.`,
      targets: bounded,
      sampleTargets: bounded.slice(0, 10),
    };
  } finally {
    store.close();
  }
}

/**
 * Step 6 Option 2 Execution (`vodmatch-stt --confirm-heavy-stt`):
 * Refuses unless `confirmHeavyStt === true`. Checkpoints every processed VOD and cleans up temp audio immediately.
 */
async function detectLocalSttBackend(execFileFn) {
  for (const cli of [
    { exe: 'faster-whisper', testArgs: ['--help'], kind: 'faster-whisper-cli' },
    { exe: 'whisper', testArgs: ['--help'], kind: 'whisper-cli' },
  ]) {
    try {
      await execFileFn(cli.exe, cli.testArgs, { timeout: 10_000, windowsHide: true });
      return cli;
    } catch {
      // Probe next backend.
    }
  }
  for (const py of (process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'])) {
    try {
      const { stdout } = await execFileFn(
        py,
        [
          '-c',
          'import importlib.util,sys;print("faster_whisper" if importlib.util.find_spec("faster_whisper") else ("whisper" if importlib.util.find_spec("whisper") else ""))',
        ],
        { timeout: 10_000, windowsHide: true },
      );
      const pkg = String(stdout || '').trim();
      if (pkg === 'faster_whisper' || pkg === 'whisper') {
        return { exe: py, kind: 'python-module', moduleName: pkg };
      }
    } catch {
      // Probe next python interpreter.
    }
  }
  return null;
}

export async function runLocalSttVodMatch(workspaceDir, {
  confirmHeavyStt = false,
  months = 3,
  maxBroadcasts = 10,
  rootDir = undefined,
  nowMs = Date.now(),
  transcribeFn = null,
  sttCommand = '',
  autoDetectStt = true,
  execFileFn = defaultExecFile,
} = {}) {
  if (confirmHeavyStt !== true) {
    throw new Error('HEAVY_STT_CONFIRMATION_REQUIRED: run `vodmatch-stt-plan` first and pass --confirm-heavy-stt');
  }
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const tmpAudioDir = join(paths.stateDir, 'stt-audio-tmp');
  const checkpointPath = join(paths.stateDir, 'stt-checkpoint.json');
  await mkdir(vttCacheDir, { recursive: true });
  await mkdir(tmpAudioDir, { recursive: true });

  const plan = await planLocalSttVodMatch(workspaceDir, { months, maxBroadcasts, rootDir, nowMs });
  let checkpoint = { completedVodIds: [] };
  if (existsSync(checkpointPath)) {
    try { checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8')); } catch { checkpoint = { completedVodIds: [] }; }
  }
  const doneSet = new Set(checkpoint.completedVodIds || []);
  let transcribed = 0;

  let effectiveTranscribeFn = typeof transcribeFn === 'function' ? transcribeFn : null;
  const trimmedSttCmd = String(sttCommand || process.env.CVA_DAYLINE_STT_CMD || '').trim();
  let detectedBackend = null;
  if (!effectiveTranscribeFn && trimmedSttCmd) {
    const binRes = await ensureYtDlpBinary(workspaceDir, { provider: 'subtitle_vtt', execFileFn, nowMs });
    const ytDlpBin = binRes.binaryPath;
    const cmdTokens = trimmedSttCmd.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((t) => t.replace(/^"|"$/g, '')) || [];
    const cmdExe = cmdTokens[0] || '';
    const cmdArgsTemplate = cmdTokens.slice(1);
    if (cmdExe) {
      detectedBackend = { kind: 'custom-cmd', exe: cmdExe };
      effectiveTranscribeFn = async ({ vodId, tempAudioPath }) => {
        await execFileFn(
          ytDlpBin,
          ['--ignore-config', '--no-cookies', '--no-cookies-from-browser', '-f', 'ba[abr<=96]/ba', '-o', tempAudioPath, `https://chzzk.naver.com/video/${vodId}`],
          { timeout: 1_800_000 },
        );
        const hasPlaceholders = cmdArgsTemplate.some((a) => /\{(?:audio|vttDir|vodId)\}/.test(a));
        const finalArgs = hasPlaceholders
          ? cmdArgsTemplate.map((a) => a.replace(/\{audio\}/g, tempAudioPath).replace(/\{vttDir\}/g, vttCacheDir).replace(/\{vodId\}/g, vodId))
          : [...cmdArgsTemplate, tempAudioPath, vttCacheDir];
        await execFileFn(cmdExe, finalArgs, { timeout: 3_600_000 });
        const generated = (await readdir(vttCacheDir)).filter((f) => f.startsWith(`${vodId}.`) && f.endsWith('.vtt'));
        return generated.length ? readFile(join(vttCacheDir, generated[0]), 'utf8') : '';
      };
    }
  } else if (!effectiveTranscribeFn && autoDetectStt) {
    detectedBackend = await detectLocalSttBackend(execFileFn);
    if (detectedBackend) {
      const binRes = await ensureYtDlpBinary(workspaceDir, { provider: 'subtitle_vtt', execFileFn, nowMs });
      const ytDlpBin = binRes.binaryPath;
      effectiveTranscribeFn = async ({ vodId, tempAudioPath }) => {
        await execFileFn(
          ytDlpBin,
          ['--ignore-config', '--no-cookies', '--no-cookies-from-browser', '-f', 'ba[abr<=96]/ba', '-o', tempAudioPath, `https://chzzk.naver.com/video/${vodId}`],
          { timeout: 1_800_000 },
        );
        const outVttPath = join(vttCacheDir, `${vodId}.ko.vtt`);
        if (detectedBackend.kind === 'faster-whisper-cli') {
          await execFileFn(detectedBackend.exe, [tempAudioPath, '--language', 'ko', '--output_format', 'vtt', '--output_dir', vttCacheDir], { timeout: 3_600_000 });
        } else if (detectedBackend.kind === 'whisper-cli') {
          await execFileFn(detectedBackend.exe, [tempAudioPath, '--language', 'ko', '--output_format', 'vtt', '--output_dir', vttCacheDir], { timeout: 3_600_000 });
        } else if (detectedBackend.moduleName === 'faster_whisper') {
          const pyCode = `import sys; from faster_whisper import WhisperModel; m = WhisperModel("small", compute_type="int8"); segs, _ = m.transcribe(sys.argv[1], language="ko"); fmt=lambda t: f"{int(t//3600):02d}:{int((t%3600)//60):02d}:{t%60:06.3f}"; open(sys.argv[2],"w",encoding="utf-8").write("WEBVTT\\n\\n"+"\\n".join(f"{fmt(s.start)} --> {fmt(s.end)}\\n{s.text.strip()}\\n" for s in segs if s.text.strip()))`;
          await execFileFn(detectedBackend.exe, ['-c', pyCode, tempAudioPath, outVttPath], { timeout: 3_600_000 });
        } else if (detectedBackend.moduleName === 'whisper') {
          await execFileFn(detectedBackend.exe, ['-m', 'whisper', tempAudioPath, '--language', 'ko', '--output_format', 'vtt', '--output_dir', vttCacheDir], { timeout: 3_600_000 });
        }
        const generated = (await readdir(vttCacheDir)).filter((f) => f.startsWith(`${vodId}.`) && f.endsWith('.vtt'));
        return generated.length ? readFile(join(vttCacheDir, generated[0]), 'utf8') : '';
      };
    }
  }

  const targets = Array.isArray(plan.targets) ? plan.targets : (plan.sampleTargets || []);
  const pendingTargets = targets.filter((t) => !doneSet.has(t.vodId));
  const targetVodIds = new Set(targets.map((t) => String(t.vodId)));
  const hasAnyCachedChzzkVtt = existsSync(vttCacheDir)
    && (await readdir(vttCacheDir)).some((f) => f.endsWith('.vtt') && targetVodIds.has(f.split('.')[0]));
  if (typeof effectiveTranscribeFn !== 'function' && pendingTargets.length > 0 && !hasAnyCachedChzzkVtt) {
    throw new Error(
      'LOCAL_STT_TRANSCRIBER_REQUIRED: install local STT (`pip install faster-whisper` or `openai-whisper`), pass --stt-cmd (or CVA_DAYLINE_STT_CMD), or place CHZZK <vodId>.ko.vtt inside state/vtt-cache before running vodmatch-stt',
    );
  }

  try {
    if (typeof effectiveTranscribeFn === 'function') {
      for (const target of targets) {
        if (doneSet.has(target.vodId)) continue;
        const audioPath = join(tmpAudioDir, `${target.vodId}.m4a`);
        try {
          const vttText = await effectiveTranscribeFn({ ...target, tempAudioPath: audioPath, vttCacheDir });
          if (vttText) {
            await writeFile(join(vttCacheDir, `${target.vodId}.ko.vtt`), String(vttText), 'utf8');
            transcribed += 1;
          }
          doneSet.add(target.vodId);
          await writeFile(checkpointPath, JSON.stringify({
            updatedAt: new Date().toISOString(),
            completedVodIds: [...doneSet],
          }, null, 2) + '\n', 'utf8');
        } finally {
          await rm(audioPath, { force: true }).catch(() => {});
        }
      }
    }
  } finally {
    await rm(tmpAudioDir, { recursive: true, force: true }).catch(() => {});
  }

  const alignResult = await runVodMatchVtt(workspaceDir, {
    months,
    rootDir,
    nowMs,
    skipReplayDownload: true,
    skipEditDownload: false,
  });
  return {
    ok: true,
    confirmed: true,
    detectedSttBackend: detectedBackend?.kind || (transcribeFn ? 'injected' : 'cached-only'),
    plannedBroadcasts: plan.candidateBroadcastCount,
    transcribedCount: transcribed,
    checkpointPath,
    alignResult,
  };
}
