import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reviewedCover, reviewedGames, supportedType } from './game-evidence.mjs';
import { broadcastTimestamp, kstClockFromChzzkSpace, toKstDate, toKstIso } from './chzzk-sync.mjs';
import { applyCuratedActivities, exportCurationCorpus } from './curate.mjs';
import { applyScoringProfile } from './score-profile.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { exportVodMatchCandidates, applyVodMatchLinks, needsSourceReview, publisherSource, publisherRange, sampleTranscriptHighlights } from './vodmatch-assist.mjs';
import { catalogRestrictions, retryDelay } from './youtube-retry.mjs';
import {
  BROADCAST_KEY_RE,
  VALID_CANDIDATE_ROLES,
  VALID_YT_ID_RE,
  YOUTUBE_ID_IN_TEXT_RE,
  buildHostHintFromAudit,
  dedupeCleanStrings,
  editClues,
  extractYoutubeIdsFromText,
  hasIncrementalVttDelta,
  normalizeHoldCandidateRoles,
  withoutMusicCredits,
} from './vodmatch-candidates.mjs';
export {
  buildHostHintFromAudit,
  extractYoutubeIdsFromText,
  hasIncrementalVttDelta,
  normalizeHoldCandidateRoles,
};
import { officialReplayHints, editSourceList } from './vodmatch-lite.mjs';
import { buildVttDirIndex, extractTitleDateCandidates, fetchVideoVttText, parseVttCues } from './vodmatch-vtt.mjs';

async function readJson(file, fallback) {
  try { return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

async function saveJson(file, value) {
  const tmp = file + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(value) + '\n', { mode: 0o600 });
  await rename(tmp, file);
}

function normalizeBoilerplateLine(line) {
  return String(line || '')
    .normalize('NFKC')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isVideoSpecificLine(normLine) {
  if (!normLine) return true;
  // Preserve lines with explicit broadcast/event dates, video IDs/links, episode markers, or collab tags.
  if (/(?:20\d{2}[./\-년]\s*\d{1,2}|\d{1,2}월\s*\d{1,2}일)/.test(normLine)) return true;
  if (/(?:\d+\s*(?:화|부|회차|편)|ep\.?\s*\d+|#\d+)/i.test(normLine)) return true;
  if (/(?:\bw\.|\bwith\b|합방|게스트|출연|시리즈)/i.test(normLine)) return true;
  return false;
}

function computeChannelBoilerplate(rawDescriptions = []) {
  const docsWithDesc = rawDescriptions.filter((d) => String(d || '').trim().length > 0);
  if (docsWithDesc.length < 4) return { boilerplateSet: new Set(), sampleLines: [] };
  const threshold = Math.max(4, Math.ceil(docsWithDesc.length * 0.2));
  const df = new Map();
  const rawSampleByNorm = new Map();
  for (const desc of docsWithDesc) {
    const seen = new Set();
    for (const rawLine of withoutMusicCredits(desc).normalize('NFKC').split(/\r?\n/)) {
      const cleaned = rawLine.replace(/https?:\/\/\S+/gi, '').trim();
      const norm = normalizeBoilerplateLine(rawLine);
      if (!norm || norm.length < 4 || isVideoSpecificLine(norm)) continue;
      if (!rawSampleByNorm.has(norm) && cleaned) rawSampleByNorm.set(norm, cleaned);
      if (!seen.has(norm)) {
        seen.add(norm);
        df.set(norm, (df.get(norm) || 0) + 1);
      }
    }
  }
  const boilerplateSet = new Set();
  const sampleLines = [];
  for (const [norm, count] of df.entries()) {
    if (count >= threshold) {
      boilerplateSet.add(norm);
      const sample = rawSampleByNorm.get(norm);
      if (sample && sampleLines.length < 12) sampleLines.push(sample);
    }
  }
  return { boilerplateSet, sampleLines };
}

function stripBoilerplateFromExcerpt(excerpt, boilerplateSet) {
  if (!excerpt) return { descriptionExcerpt: '', uniqueDescriptionLines: [] };
  const lines = String(excerpt)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const unique = lines.filter((l) => !boilerplateSet?.has(normalizeBoilerplateLine(l)));
  return {
    descriptionExcerpt: unique.join('\n').slice(0, 500),
    uniqueDescriptionLines: unique.slice(0, 10),
  };
}

function collectLinkedReplaysForBroadcast(b) {
  const byId = new Map();
  const ingest = (list, defaultStatus) => {
    for (const r of Array.isArray(list) ? list : []) {
      const vid = String(r?.videoId || '').trim();
      if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) continue;
      const prev = byId.get(vid);
      const next = {
        videoId: vid,
        title: String(r?.title || prev?.title || '').slice(0, 140),
        ...(r?.publishedOn || prev?.publishedOn ? { publishedOn: r?.publishedOn || prev?.publishedOn } : {}),
        ...(r?.broadcastDate || b?.date ? { broadcastDate: r?.broadcastDate || b?.date } : {}),
        ...(typeof r?.clockKnown === 'boolean' ? { clockKnown: r.clockKnown } : (typeof prev?.clockKnown === 'boolean' ? { clockKnown: prev.clockKnown } : {})),
        relationStatus: r?.relationStatus || prev?.relationStatus || defaultStatus,
        ...(r?.uniqueClue || prev?.uniqueClue ? { uniqueClue: r?.uniqueClue || prev?.uniqueClue } : {}),
      };
      byId.set(vid, next);
    }
  };
  ingest(b?.linkedReplays, 'inferred');
  ingest(b?.verifiedReplays, 'verified');
  ingest(b?.hostReplays, 'inferred');
  for (const ev of Array.isArray(b?.gameEvidence) ? b.gameEvidence : []) {
    if (ev?.kind === 'replay' || ev?.kind === 'hostReplay') {
      ingest([{
        videoId: ev.videoId,
        title: ev.title,
        relationStatus: ev.kind === 'replay' ? 'verified' : (String(b?.broadcastKey || '').startsWith('record:youtube_replay:') ? 'reconstructed' : 'inferred'),
      }], ev.kind === 'replay' ? 'verified' : 'inferred');
    }
  }
  return [...byId.values()];
}

function attachCandidateBroadcastHints(items = [], broadcasts = [], { from = '' } = {}) {
  const qWords = (s) => [...new Set((String(s || '').normalize('NFKC').toLowerCase().match(/[\uAC00-\uD7A3A-Za-z0-9]{2,}/g) || []))];
  const genericTok = new Set(['게임', '방송', '라이브', '저챗', '소통', '다시보기', '풀영상', '하이라이트', '편집', '영상', '오늘', 'talk', 'just', 'chatting']);
  const broadcastEntries = (broadcasts || []).map((b) => {
    const linkedReplays = collectLinkedReplaysForBroadcast(b);
    const replayText = linkedReplays.map((r) => `${r.title || ''} ${r.uniqueClue || ''}`).join(' ');
    const changeText = (b.changes || []).map((c) => `${c.title || ''} ${c.category || ''}`).join(' ');
    const evText = (b.gameEvidence || []).map((g) => g.title || '').join(' ');
    const bText = `${b.title || ''} ${b.displayTitle || ''} ${b.category || ''} ${changeText} ${replayText} ${evText}`.normalize('NFKC').toLowerCase();
    return { b, linkedReplays, bText, tokens: new Set(qWords(bText).filter((t) => !genericTok.has(t))) };
  });
  const tokDf = new Map();
  for (const entry of broadcastEntries) {
    for (const t of entry.tokens) tokDf.set(t, (tokDf.get(t) || 0) + 1);
  }
  const totalBr = Math.max(1, broadcastEntries.length);

  return (items || []).map((item) => {
    const pubOn = item.publishedOn || '';
    const uniqueText = Array.isArray(item.uniqueDescriptionLines) && item.uniqueDescriptionLines.length
      ? item.uniqueDescriptionLines.join(' ')
      : (item.descriptionExcerpt || '');
    const vTokens = qWords(`${item.title || ''} ${uniqueText}`).filter((t) => !genericTok.has(t));
    const priorBroadcasts = broadcastEntries.filter(({ b }) => b && b.date && (!pubOn || b.date <= pubOn));
    const eligible = priorBroadcasts
      .map(({ b, linkedReplays, bText }) => {
        let score = 0;
        if (item.explicitDates?.includes?.(b.date)) score += 100;
        if (item.sourceVodIds?.some?.((id) => b.broadcastKey === 'chzzk:' + id)) score += 120;
        if (item.actualStartTime && b.startAt && Math.abs(Date.parse(item.actualStartTime) - Date.parse(b.startAt)) <= 6 * 3600000) score += 90;
        for (const tok of vTokens) {
          if (bText.includes(tok)) {
            const df = tokDf.get(tok) || 1;
            const idf = Math.max(2, Math.round(Math.log2((totalBr + 1) / (df + 0.5)) * 5));
            score += tok.length >= 3 ? idf * 2 : idf;
          }
        }
        const dayDiff = pubOn ? Math.max(0, Math.round((Date.parse(pubOn + 'T00:00:00Z') - Date.parse(b.date + 'T00:00:00Z')) / 86400000)) : 999;
        if (dayDiff <= 14) score += Math.max(1, 12 - dayDiff);
        return { b, linkedReplays, score, dayDiff };
      })
      .sort((a, b) => b.score - a.score || a.dayDiff - b.dayDiff || String(b.b.date).localeCompare(String(a.b.date)))
      .slice(0, 8)
      .map(({ b, linkedReplays }) => {
        const clockKnown = typeof b.clockKnown === 'boolean' ? b.clockKnown : Boolean(b.startAt && b.endAt);
        const rawTitle = String(b.title || '').slice(0, 140);
        const enrichedTitle = String(b.displayTitle || '').slice(0, 140);
        const changes = Array.isArray(b.changes) && b.changes.length
          ? b.changes.slice(0, 8).map((c) => ({
              ...(c.at ? { at: c.at } : {}),
              ...(Number.isFinite(c.startOffsetSec) ? { startOffsetSec: c.startOffsetSec } : {}),
              ...(c.category ? { category: c.category } : {}),
              ...(c.title ? { title: String(c.title).slice(0, 120) } : {}),
            }))
          : [];
        return {
          broadcastKey: b.broadcastKey,
          date: b.date,
          category: b.category || '',
          title: rawTitle,
          ...(enrichedTitle && enrichedTitle !== rawTitle ? { displayTitle: enrichedTitle } : {}),
          clockKnown,
          recordStatus: b.recordStatus || (String(b.broadcastKey || '').startsWith('record:youtube_replay:') ? 'reconstructed' : 'verified'),
          ...(changes.length ? { changes } : {}),
          ...(linkedReplays.length
            ? {
                replayTitles: linkedReplays.map((r) => String(r.title || '').slice(0, 120)),
                replays: linkedReplays.slice(0, 6),
              }
            : {}),
        };
      });
    const daysFromWindowStart = (from && pubOn)
      ? Math.round((Date.parse(pubOn + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000)
      : null;
    const nearWindowStart = (daysFromWindowStart != null && daysFromWindowStart >= 0 && daysFromWindowStart <= 14) || priorBroadcasts.length <= 3;
    return {
      ...item,
      candidateBroadcasts: eligible,
      ...(nearWindowStart ? {
        boundaryContext: {
          nearWindowStart: true,
          windowFrom: from || null,
          priorBroadcastsInWindow: priorBroadcasts.length,
        },
      } : {}),
    };
  });
}

export async function selectResidualCaptionTargets(workspace, { from, end }, { rootDir, allowOnlineFetch = false, nowMs = Date.now() } = {}) {
  const paths = resolveWorkspacePaths(workspace);
  const { streamer } = await readJson(paths.configPath);
  const channelId = streamer?.channelId || '';
  const receipt = await readReviewReceipt(paths.stateDir, channelId);
  const receiptValid = Boolean(
    channelId &&
    receipt.channelId === channelId &&
    receipt.from === from &&
    receipt.end === end &&
    (Object.keys(receipt.reviewedEdits || {}).length > 0 || Object.keys(receipt.reviewedReplays || {}).length > 0),
  );
  const store = await openDaylineStore(workspace, { rootDir });
  try {
    const bCountRow = store.sqlite.prepare(
      `SELECT COUNT(*) AS cnt FROM broadcast_records WHERE local_date BETWEEN ? AND ? AND NOT COALESCE(json_extract(details_json,'$.withdrawn'), 0)`,
    ).get(from, end);
    const bCount = Number(bCountRow?.cnt || 0);
    const replayIdSet = new Set(
      store.sqlite.prepare(
        `SELECT video_id FROM dayline_archive_videos
          WHERE platform='youtube' AND video_kind='youtube_full_replay'
            AND playback_status='playable' AND COALESCE(json_extract(metadata_json,'$.withdrawn'),0)=0`,
      ).all().map((r) => String(r.video_id || '')).filter(Boolean),
    );
    const replayIdsByBroadcastKey = new Map();
    for (const rel of store.sqlite.prepare(
      `SELECT video_id, evidence, local_date FROM dayline_archive_relations WHERE platform='youtube' AND relation='broadcast_replay'`,
    ).all()) {
      if (!replayIdSet.has(rel.video_id)) continue;
      for (const m of String(rel.evidence || '').matchAll(/(?:^|\s)target:(\S+)/g)) {
        const bk = m[1];
        if (!replayIdsByBroadcastKey.has(bk)) replayIdsByBroadcastKey.set(bk, []);
        replayIdsByBroadcastKey.get(bk).push(rel.video_id);
      }
    }
    const vttDir = join(paths.stateDir, 'vtt-cache');
    const vttSet = await buildVttDirIndex(vttDir).catch(() => new Map());
    const attemptLedger = await readJson(join(vttDir, '.vtt-attempts.json'), {});
    const includeShorts = streamer?.includeShorts !== false;
    const editRows = streamer?.youtubeChannelId
      ? store.sqlite.prepare(`
          SELECT v.video_id, v.video_kind, v.match_status, v.playback_status, v.metadata_json,
                 EXISTS (SELECT 1 FROM dayline_archive_relations r WHERE r.platform=v.platform AND r.video_id=v.video_id AND r.relation='broadcast_edit') AS has_edit_rel,
                 EXISTS (SELECT 1 FROM dayline_vodmatch_intervals i WHERE i.edit_video_id=v.video_id AND i.status='verified') AS has_verified_iv
            FROM dayline_archive_videos v
           WHERE v.platform='youtube' AND v.channel_id=? AND v.video_kind IN ('youtube_edit', 'youtube_short')
             AND v.playback_status='playable' AND v.published_on BETWEEN ? AND ?
             AND NOT COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)
        `).all(streamer.youtubeChannelId, from, end)
      : [];
    const hostDecidedIds = [];
    const hostHeldEditIds = [];
    const incrementalEditIds = [];
    const hostHeldHintsByEditId = {};
    const confirmedOrLinkedEditIds = [];
    const unreviewedEditIds = [];
    for (const row of editRows) {
      let meta = {};
      try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
      const isShort = row.video_kind === 'youtube_short' || Boolean(meta.isShort);
      if ((!includeShorts && isShort) || meta.isPrivate || meta.isUnlisted || meta.managerLocked) {
        continue;
      }
      const id = row.video_id;
      const entry = receiptValid ? receipt.reviewedEdits?.[id] : null;
      if (entry) hostDecidedIds.push(id);
      const audit = entry?.reviewAudit && typeof entry.reviewAudit === 'object' ? entry.reviewAudit : (meta.reviewAudit && typeof meta.reviewAudit === 'object' ? meta.reviewAudit : {});
      const hint = (entry?.outcome === 'held' || Object.keys(audit).length > 0)
        ? buildHostHintFromAudit(id, audit, entry || {}, replayIdSet)
        : null;
      const compEntry = attemptLedger?._comparisons?.[id];
      const nomBks = [
        ...(hint?.nominatedBroadcastKeys || []),
        ...(hint?.secondaryBroadcastKeys || []),
        ...(Array.isArray(compEntry?.nominatedBroadcastKeys) ? compEntry.nominatedBroadcastKeys : []),
        ...(Array.isArray(compEntry?.nominatedBroadcastsWithoutSource) ? compEntry.nominatedBroadcastsWithoutSource : []),
      ];
      const resolvedBroadcastReplayIds = [...new Set(nomBks.flatMap((bk) => replayIdsByBroadcastKey.get(bk) || []))];
      const alreadyLinkedOrLocked = row.has_edit_rel || row.has_verified_iv ||
        ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'].includes(row.match_status) ||
        meta.agentStandaloneLocked || meta.matchProof === 'llm_null_standalone' || meta.vodmatchIntervalOnly === true;
      if (alreadyLinkedOrLocked) {
        const delta = hasIncrementalVttDelta({
          editId: id,
          meta,
          compEntry,
          hostHint: hint,
          resolvedBroadcastReplayIds,
          vttIndex: vttSet,
          allowOnlineFetch,
          attemptLedger,
          nowMs,
          hasEpisodeRelation: Boolean(row.has_edit_rel),
          isManagerProtected: Boolean(meta.managerLocked || meta.withdrawn || meta.agentStandaloneLocked),
        });
        if (delta.needed) {
          hostHeldEditIds.push(id);
          incrementalEditIds.push(id);
          if (hint) hostHeldHintsByEditId[id] = hint;
        } else {
          confirmedOrLinkedEditIds.push(id);
        }
        continue;
      }
      if (!receiptValid || !entry) {
        unreviewedEditIds.push(id);
        continue;
      }
      if (entry.outcome === 'held') {
        const staleForNewBroadcasts = bCount > Number(entry.broadcastCount || 0);
        if (staleForNewBroadcasts) {
          unreviewedEditIds.push(id);
        } else {
          hostHeldEditIds.push(id);
          hostHeldHintsByEditId[id] = buildHostHintFromAudit(id, audit, entry, replayIdSet);
        }
      } else if (entry.outcome !== 'standalone') {
        unreviewedEditIds.push(id);
      }
    }
    return {
      receiptValid,
      hostDecidedIds,
      hostHeldEditIds,
      incrementalEditIds,
      hostHeldHintsByEditId,
      confirmedOrLinkedEditIds,
      unreviewedEditIds,
    };
  } finally {
    store.close();
  }
}

async function readReviewReceipt(stateDir, channelId) {
  const receipt = await readJson(join(stateDir, 'annual-review-receipt.json'), null);
  if (!receipt || receipt.channelId !== channelId) {
    return {
      schema: 'dayline.annual-review-receipt.v1',
      channelId,
      from: '',
      end: '',
      updatedAt: null,
      reviewedReplays: {},
      reviewedEdits: {},
      lastRejected: [],
    };
  }
  return {
    schema: 'dayline.annual-review-receipt.v1',
    channelId,
    from: receipt.from || '',
    end: receipt.end || '',
    updatedAt: receipt.updatedAt || null,
    reviewedReplays: receipt.reviewedReplays && typeof receipt.reviewedReplays === 'object' ? receipt.reviewedReplays : {},
    reviewedEdits: receipt.reviewedEdits && typeof receipt.reviewedEdits === 'object' ? receipt.reviewedEdits : {},
    lastRejected: Array.isArray(receipt.lastRejected) ? receipt.lastRejected : [],
  };
}

function isEntryStaleForRereview(entry, broadcastsLen, hasVtt, intervalEvidenceAtMs = 0) {
  if (!entry) return true;
  if (entry.outcome !== 'held') return false;
  if (broadcastsLen > Number(entry.broadcastCount || 0)) return true;
  if (hasVtt && !entry.hadVtt) return true;
  if (intervalEvidenceAtMs > 0) {
    const appliedMs = Date.parse(entry.appliedAt || '') || 0;
    if (intervalEvidenceAtMs > appliedMs) return true;
  }
  return false;
}

// Resolve only video numbers found in public uploads. Never follow submitted URLs.
// A collaborator's stream is timing evidence, not a record in this channel.
export async function peerTiming(ids, own, { fetchFn, cached = [], nowMs = Date.now(), deferred = {}, limit = 60 }) {
  const wanted = new Set(ids.filter(id => /^[1-9][0-9]{0,19}$/.test(id)));
  const valid = p => /^[a-f0-9]{32}$/i.test(p?.channelId) && p.channelId.toLowerCase() !== own?.toLowerCase()
    && wanted.has(p.videoId) && Number.isFinite(Date.parse(p.startAt)) && !p.endAt
    && Number.isFinite(p.durationSeconds) && p.durationSeconds > 0 && p.durationSeconds <= 7 * 86400
    && Number.isSafeInteger(p.checkedAt) && p.checkedAt > 0 && p.checkedAt <= nowMs && nowMs - p.checkedAt < 86400000;
  const kept = cached.filter(valid);
  const seen = new Set(kept.map(p => p.videoId));
  let attempts = 0, pauseUntil = 0;
  const retry = Object.fromEntries(Object.entries(deferred).filter(([id,due]) =>
    wanted.has(id) && Number.isSafeInteger(due) && due > nowMs));
  if (fetchFn) {
    const budget = AbortSignal.timeout(25000);
    for (const videoId of wanted) {
      if (seen.has(videoId) || retry[videoId]) continue;
      if (attempts >= limit || budget.aborted) break;
      attempts++;
      // An invalid or expired credit must not consume every subsequent batch.
      retry[videoId] = nowMs + 86400000;
      try {
        const res = await fetchFn('https://api.chzzk.naver.com/service/v2/videos/' + videoId, {
          headers: { 'User-Agent': 'CVA-Dayline/1.0', Accept: 'application/json' },
          redirect: 'error', signal: AbortSignal.any([budget, AbortSignal.timeout(5000)]),
        });
        if (!res.ok) {
          const delay = retryDelay(res.headers,nowMs);
          if ([401,403,429].includes(res.status) || delay) {
            pauseUntil = nowMs + Math.max(6*3600000,delay);
            delete retry[videoId];
          } else if (res.status >= 500) retry[videoId] = nowMs + 3600000;
          await res.body?.cancel().catch(()=>{});
          if (pauseUntil) break;
          continue;
        }
        const { content: v } = await res.json();
        if (!v || String(v.videoNo) !== videoId || v.videoType !== 'REPLAY' || !v.liveOpenDate) continue;
        const row = { videoId, channelId: v.channel?.channelId, channelName: v.channel?.channelName,
          startAt: kstClockFromChzzkSpace(v.liveOpenDate), durationSeconds: Number(v.duration),
          title: String(v.videoTitle || '').slice(0, 180), category: v.videoCategoryValue, checkedAt: nowMs };
        if (valid(row)) {
          kept.push(row);
          delete retry[videoId];
        }
      } catch {
        retry[videoId] = nowMs + 3600000;
        if (budget.aborted || attempts >= 3) break;
      }
    }
  }
  return { rows: kept, attempts, unavailable: wanted.size - kept.length, retry, pauseUntil };
}

async function contextEdits(workspace, streamer, from, end, rootDir, blocked) {
  if (!streamer.youtubeChannelId) return {videos:[]};
  const paths = resolveWorkspacePaths(workspace);
  const vttLedger = await readJson(join(paths.stateDir, 'vtt-cache', '.vtt-attempts.json'), {});
  const compMap = vttLedger?._comparisons && typeof vttLedger._comparisons === 'object' ? vttLedger._comparisons : {};
  const store = await openDaylineStore(workspace, {rootDir});
  try {
    const includeShorts = streamer.includeShorts !== false;
    const rows = store.sqlite.prepare(`SELECT video_id, title, published_on, video_kind, metadata_json
      FROM dayline_archive_videos v WHERE platform='youtube' AND channel_id=?
        AND video_kind IN ('youtube_edit', 'youtube_short') AND match_status='unmatched' AND playback_status='playable'
        AND published_on BETWEEN ? AND ? AND NOT EXISTS (
          SELECT 1 FROM dayline_archive_relations r WHERE r.platform=v.platform AND r.video_id=v.video_id
          AND r.relation='broadcast_edit')
        AND NOT EXISTS (SELECT 1 FROM dayline_vodmatch_intervals i WHERE i.edit_video_id=v.video_id
          AND i.status='verified' AND COALESCE(i.attribution_tier, '') NOT IN ('partial_interval_only', 'interval_only_clip')) ORDER BY published_on DESC, video_id`).all(streamer.youtubeChannelId,from,end);
    if (!rows.length) return {videos:[]};
    const hints = await officialReplayHints(store, streamer.youtubeVodChannelId, {includeDetails:true,reviewHeadings:true});
    for (const id of blocked) hints.delete(id);
    const parsedRows = rows.flatMap(row => {
      if (blocked.has(row.video_id)) return [];
      const meta = JSON.parse(row.metadata_json || '{}');
      const isShort = row.video_kind === 'youtube_short' || Boolean(meta.isShort);
      if (!includeShorts && isShort) return [];
      if (meta.managerLocked || meta.withdrawn || meta.isPrivate || meta.isUnlisted ||
          meta.agentStandaloneLocked || meta.matchProof === 'llm_null_standalone') return [];
      return [{ row, meta, isShort }];
    });
    const { boilerplateSet, sampleLines: channelBoilerplateSample } = computeChannelBoilerplate(
      parsedRows.map(({ meta }) => meta.description || ''),
    );
    const videos = parsedRows.map(({ row, meta, isShort }) => {
      const { descriptionExcerpt: rawExcerpt } = editClues(row.title, meta.description || '', [], [], row.published_on);
      const { descriptionExcerpt, uniqueDescriptionLines } = stripBoilerplateFromExcerpt(rawExcerpt, boilerplateSet);
      const rawDescTrimmed = String(meta.description || '').replace(/\r\n/g, '\n').trim().slice(0, 600);
      const description = withoutMusicCredits(meta.description).normalize('NFKC');
      const source = editSourceList(description);
      const replay = publisherSource(source, hints);
      const range = !replay && publisherRange(source, description);
      const compEntry = compMap[row.video_id];
      const alignedEvidence = Array.isArray(compEntry?.alignedIntervalEvidence) && compEntry.alignedIntervalEvidence.length
        ? compEntry.alignedIntervalEvidence
        : null;
      return {
        videoId: row.video_id,
        videoKind: isShort ? 'youtube_short' : 'youtube_edit',
        isShort,
        title: row.title,
        publishedOn: row.published_on,
        ...(rawDescTrimmed ? { description: rawDescTrimmed } : {}),
        ...(source?.ids.size ? { sourceVodIds: [...source.ids] } : {}),
        ...(needsSourceReview(source, description) ? { needsSourceReview: true } : {}),
        ...(replay ? { publisherSource: replay } : {}),
        ...(range && !blocked.has(range.sourceId) ? { publisherRange: range } : {}),
        durationSeconds: meta.durationSeconds ?? null,
        descriptionExcerpt,
        ...(uniqueDescriptionLines.length ? { uniqueDescriptionLines } : {}),
        ...(alignedEvidence ? {
          vodmatchIntervalOnly: Boolean(meta.vodmatchIntervalOnly),
          needsEpisodeAttributionReview: true,
          alignedIntervalEvidence: alignedEvidence,
          _alignedEvidenceAtMs: Number(compEntry?.evaluatedAtMs || 0),
        } : {}),
      };
    });
    if (!videos.length || !streamer.youtubeVodChannelId) return { videos, ...(channelBoilerplateSample.length ? { channelBoilerplateSample } : {}) };
    // An edit may never cite a replay. Still let the host compare dated
    // episode titles against competing broadcasts before asking for captions.
    const latest = videos[0].publishedOn;
    const replayHints = [...hints.values()].filter(r=>r.date >= from && r.date <= latest)
      .sort((a,b)=>b.date.localeCompare(a.date) || a.videoId.localeCompare(b.videoId));
    return { videos, replayHints, ...(channelBoilerplateSample.length ? { channelBoilerplateSample } : {}) };
  } finally { store.close(); }
}

async function contextReplays(workspace, streamer, from, end, rootDir, blocked) {
  const replayChannelIds = [...new Set([streamer.youtubeVodChannelId, streamer.youtubeChannelId].filter(Boolean))];
  if (!replayChannelIds.length) return [];
  const paths = resolveWorkspacePaths(workspace);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const vttIndex = await buildVttDirIndex(vttCacheDir).catch(() => new Map());
  const store = await openDaylineStore(workspace, { rootDir });
  try {
    const placeholders = replayChannelIds.map(() => '?').join(', ');
    const rows = store.sqlite.prepare(`SELECT video_id, channel_id, title, published_on, metadata_json
      FROM dayline_archive_videos v WHERE platform='youtube' AND channel_id IN (${placeholders})
        AND video_kind='youtube_full_replay' AND match_status='unmatched' AND playback_status='playable'
        AND published_on BETWEEN ? AND ?
        AND NOT EXISTS (
          SELECT 1 FROM dayline_archive_relations r WHERE r.platform=v.platform AND r.video_id=v.video_id
          AND r.relation IN ('broadcast_replay', 'broadcast_edit'))
        AND NOT EXISTS (
          SELECT 1 FROM broadcast_records br WHERE br.source='youtube_replay'
          AND (br.record_id=v.video_id OR br.record_id LIKE v.video_id || '\\_%' ESCAPE '\\'))
        AND NOT EXISTS (SELECT 1 FROM dayline_vodmatch_intervals i WHERE i.edit_video_id=v.video_id
          AND i.status='verified')
      ORDER BY published_on DESC, video_id`).all(...replayChannelIds, from, end);
    const repRows = [];
    for (const row of rows) {
      if (blocked.has(row.video_id)) continue;
      let meta = {};
      try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
      if (meta.managerLocked || meta.withdrawn || meta.isShort || meta.isPrivate || meta.isUnlisted ||
          meta.agentStandaloneLocked || meta.matchProof === 'llm_null_standalone') continue;
      repRows.push({ row, meta });
    }
    const { boilerplateSet } = computeChannelBoilerplate(repRows.map(({ meta }) => meta.description || ''));
    const out = [];
    for (const { row, meta } of repRows) {
      const { descriptionExcerpt: rawExcerpt } = editClues(row.title, meta.description || '', [], [], row.published_on);
      const { descriptionExcerpt, uniqueDescriptionLines } = stripBoilerplateFromExcerpt(rawExcerpt, boilerplateSet);
      const description = withoutMusicCredits(meta.description || '').normalize('NFKC');
      const source = editSourceList(description);
      const partMatch = String(row.title || '').match(/(?:^|[\s(\[【])(\d+)\s*[부편화](?=$|[\s)\]】])/);
      const explicitDates = [...new Set([
        ...extractTitleDateCandidates(row.title || '', null),
        ...extractTitleDateCandidates(description, null),
      ])].filter(d => d <= row.published_on).sort();
      let transcriptPreview = '';
      if (vttIndex.has(row.video_id)) {
        const vttText = await fetchVideoVttText(row.video_id, { workspaceDir: workspace, vttIndex, vttCacheDir }).catch(() => '');
        if (vttText) transcriptPreview = sampleTranscriptHighlights(parseVttCues(vttText), 900);
      }
      out.push({
        videoId: row.video_id,
        videoKind: 'youtube_full_replay',
        channelId: row.channel_id,
        title: row.title,
        publishedOn: row.published_on,
        durationSeconds: meta.durationSeconds ?? null,
        actualStartTime: meta.actualStartTime || null,
        ...(explicitDates.length ? { explicitDates } : {}),
        ...(partMatch ? { partNumber: Number(partMatch[1]) } : {}),
        ...(source?.ids?.size ? { sourceVodIds: [...source.ids] } : {}),
        descriptionExcerpt,
        ...(uniqueDescriptionLines.length ? { uniqueDescriptionLines } : {}),
        ...(transcriptPreview ? { transcriptPreview } : {}),
      });
    }
    return out;
  } finally {
    store.close();
  }
}

export async function prepareAnnualReview(workspace, { from, end }, { fetchFn, rootDir, nowMs = Date.now(), year = null, sweepStartedAt, contextFirst = false, followup = false } = {}) {
  const paths = resolveWorkspacePaths(workspace);
  const { streamer } = await readJson(paths.configPath);
  const { channelId } = streamer;
  const { corpus } = await exportCurationCorpus(workspace, { packOverviewOnly: false, maxBroadcasts: 2500, maxEdits: 0, rootDir, nowMs });
  const within = d => d >= from && d <= end;
  const rawBroadcasts = corpus.broadcasts.filter(b => within(b.date) && !b.managerLocked && !b.withdrawn);
  const dateStats = new Map();
  for (const b of rawBroadcasts) {
    if (!b?.date) continue;
    const prev = dateStats.get(b.date) || { count: 0, totalDurationSeconds: 0 };
    prev.count += 1;
    const durSec = Number(b.durationSeconds) > 0
      ? Number(b.durationSeconds)
      : (Number.isFinite(Date.parse(b.startAt || '')) && Number.isFinite(Date.parse(b.endAt || '')) && Date.parse(b.endAt) > Date.parse(b.startAt)
          ? Math.round((Date.parse(b.endAt) - Date.parse(b.startAt)) / 1000)
          : 0);
    prev.totalDurationSeconds += durSec;
    dateStats.set(b.date, prev);
  }
  const broadcasts = rawBroadcasts.map((b) => {
    const st = dateStats.get(b.date);
    if (!st || st.count < 2) return b;
    return {
      ...b,
      sameDaySessionCount: st.count,
      ...(st.totalDurationSeconds > 0 ? { sameDayTotalDurationSeconds: st.totalDurationSeconds } : {}),
    };
  });
  const blocked = await catalogRestrictions(paths.stateDir,streamer,from,sweepStartedAt);
  if (blocked.size) for (const b of broadcasts) {
    if (b.gameEvidence) b.gameEvidence = b.gameEvidence.filter(e=>!blocked.has(e.videoId));
  }
  const channelDataProfile = await (async () => {
    const store = await openDaylineStore(workspace, { rootDir });
    try {
      const obsRow = store.sqlite.prepare(
        `SELECT COUNT(*) AS obsRows, COUNT(DISTINCT platform || ':' || video_id) AS observedVideos,
                SUM(CASE WHEN view_count IS NOT NULL AND view_count > 0 THEN 1 ELSE 0 END) AS withViews,
                SUM(CASE WHEN like_count IS NOT NULL AND like_count > 0 THEN 1 ELSE 0 END) AS withLikes
         FROM dayline_video_observations WHERE platform = 'youtube'`,
      ).get();
      const vidRow = store.sqlite.prepare(
        `SELECT SUM(CASE WHEN video_kind = 'youtube_edit' THEN 1 ELSE 0 END) AS editCount,
                SUM(CASE WHEN video_kind = 'youtube_short' THEN 1 ELSE 0 END) AS shortCount,
                SUM(CASE WHEN video_kind = 'youtube_full_replay' THEN 1 ELSE 0 END) AS replayCount
         FROM dayline_archive_videos
         WHERE platform = 'youtube'
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND NOT (
             (published_on IS NULL OR published_on = '')
             AND COALESCE(json_extract(metadata_json, '$.watchEnrichPending'), 0) = 1
           )`,
      ).get();
      const cats = new Set(broadcasts.flatMap((b) => b.categories || []).filter(Boolean));
      const monthsSet = new Set(broadcasts.map((b) => String(b.date || '').slice(0, 7)).filter(Boolean));
      const observedCount = Number(obsRow?.observedVideos || 0);
      return {
        broadcastCount: broadcasts.length,
        editCount: Number(vidRow?.editCount || 0),
        shortCount: Number(vidRow?.shortCount || 0),
        replayCount: Number(vidRow?.replayCount || 0),
        observedYoutubeVideos: observedCount,
        withViews: Number(obsRow?.withViews || 0),
        withLikes: Number(obsRow?.withLikes || 0),
        categoryCount: cats.size,
        activeMonths: monthsSet.size,
        avgBroadcastsPerActiveMonth: monthsSet.size > 0 ? Math.round((broadcasts.length / monthsSet.size) * 10) / 10 : broadcasts.length,
        recommendationReadiness: observedCount >= 2 ? 'popularity_ready' : 'needs_content_curation',
      };
    } catch {
      return {
        broadcastCount: broadcasts.length,
        observedYoutubeVideos: 0,
        recommendationReadiness: 'needs_content_curation',
      };
    } finally {
      store.close();
    }
  })();
  const packet = join(paths.stateDir, 'annual-review.json');
  // A CHZZK-only calendar has no YouTube job against which to verify a start time.
  const timing = sweepStartedAt && (streamer.youtubeChannelId || streamer.youtubeVodChannelId)
    ? {sweepStartedAt, preparedAt:nowMs} : {};
  const base = {schema:'dayline.annual-review.v2',channelId,from,end,year,channelDataProfile,broadcasts,...timing};
  // The host can read the whole calendar without ranking pairs or fetching transcripts.
  if (contextFirst) {
    const context = await contextEdits(workspace,streamer,from,end,rootDir,blocked);
    const rawReplays = await contextReplays(workspace, streamer, from, end, rootDir, blocked);
    const {videos: rawVideos} = context;
    const videos = attachCandidateBroadcastHints(rawVideos, broadcasts, { from });
    const replays = attachCandidateBroadcastHints(rawReplays, broadcasts, { from });
    const mode = 'context-first';
    const receipt = await readReviewReceipt(paths.stateDir, channelId);
    const vttDir = join(paths.stateDir, 'vtt-cache');
    const vttSet = await buildVttDirIndex(vttDir).catch(() => new Map());
    const annotatedVideos = videos.map(({ _alignedEvidenceAtMs = 0, ...v }) => {
      const priorEntry = receipt.reviewedEdits?.[v.videoId];
      const stale = isEntryStaleForRereview(priorEntry, broadcasts.length, vttSet.has(v.videoId), _alignedEvidenceAtMs);
      if (priorEntry && !stale) {
        return { ...v, needsReview: false, previouslyHeld: priorEntry.outcome === 'held', ...(priorEntry.reason ? { priorHoldReason: priorEntry.reason } : {}) };
      }
      return { ...v, needsReview: true };
    });
    const annotatedReplays = replays.map(r => {
      const priorEntry = receipt.reviewedReplays?.[r.videoId];
      const stale = isEntryStaleForRereview(priorEntry, broadcasts.length, Boolean(r.transcriptPreview) || vttSet.has(r.videoId));
      if (priorEntry && !stale) {
        return { ...r, needsReview: false, previouslyHeld: priorEntry.outcome === 'held', ...(priorEntry.reason ? { priorHoldReason: priorEntry.reason } : {}) };
      }
      return { ...r, needsReview: true };
    });
    const unreviewedEditIds = annotatedVideos.filter(v => v.needsReview).map(v => v.videoId);
    const unreviewedReplayIds = annotatedReplays.filter(r => r.needsReview).map(r => r.videoId);
    let watchEnrichPendingCount = 0;
    const enrichStore = await openDaylineStore(workspace, { rootDir });
    try {
      const enrichRow = enrichStore.sqlite.prepare(
        `SELECT COUNT(*) AS cnt FROM dayline_archive_videos
         WHERE platform='youtube'
           AND (published_on IS NULL OR published_on = '')
           AND COALESCE(json_extract(metadata_json, '$.watchEnrichPending'), 0) = 1
           AND NOT COALESCE(json_extract(metadata_json, '$.withdrawn'), 0)`,
      ).get();
      watchEnrichPendingCount = Number(enrichRow?.cnt || 0);
    } finally {
      enrichStore.close();
    }
    const reviewStatus = (unreviewedEditIds.length + unreviewedReplayIds.length) > 0
      ? 'awaiting_host_review'
      : (watchEnrichPendingCount > 0 ? 'awaiting_youtube_enrichment' : 'host_reviewed');
    await saveJson(packet, {
      ...base,
      mode,
      reviewStatus,
      ...(watchEnrichPendingCount > 0 ? { watchEnrichPendingCount } : {}),
      editsPendingReview: unreviewedEditIds.length,
      replaysPendingReview: unreviewedReplayIds.length,
      unreviewedEditIds,
      unreviewedReplayIds,
      ...context,
      videos: annotatedVideos,
      ...(annotatedReplays.length ? { replays: annotatedReplays } : {}),
    });
    return {
      packet,
      ...timing,
      mode,
      reviewStatus,
      ...(watchEnrichPendingCount > 0 ? { watchEnrichPendingCount } : {}),
      broadcasts: broadcasts.length,
      videos: videos.length,
      editsToReview: videos.length,
      editsPendingReview: unreviewedEditIds.length,
      ...(replays.length ? { replaysToReview: replays.length, replaysPendingReview: unreviewedReplayIds.length } : {}),
    };
  }
  const cache = join(paths.stateDir, 'peer-timing.json');
  const prior = await readJson(cache, null);
  if (prior && prior.channelId !== channelId) throw new Error('RECAP_CHANNEL_MISMATCH');
  const cached = Array.isArray(prior?.rows) ? prior.rows : [];
  const store = await openDaylineStore(workspace, { rootDir });
  const ids = new Set();
  try {
    const own = store.sqlite.prepare("SELECT 'chzzk:' || record_id AS broadcastKey FROM broadcast_records WHERE source='chzzk_vod'").all();
    const includeShorts = streamer.includeShorts !== false;
    const videos = store.sqlite.prepare(
      "SELECT title, published_on, video_kind, json_extract(metadata_json, '$.description') AS description FROM dayline_archive_videos" +
      ` WHERE platform='youtube' AND channel_id=? AND video_kind IN (${includeShorts ? "'youtube_edit', 'youtube_short'" : "'youtube_edit'"}) AND playback_status='playable'` +
      " AND match_status='unmatched' AND published_on BETWEEN ? AND ? AND NOT coalesce(json_extract(metadata_json,'$.withdrawn'),0)"
    ).all(streamer.youtubeChannelId || '', from, end);
    for (const v of videos) {
      for (const id of editClues(v.title, v.description || '', [], own, v.published_on).peerReferences) ids.add(id);
    }
  } finally { store.close(); }
  const hold = Number.isSafeInteger(prior?.pauseUntil) && prior.pauseUntil > nowMs;
  const peers = await peerTiming([...ids], channelId, {
    fetchFn:hold ? null : fetchFn, nowMs, cached, deferred:prior?.retry, limit:followup ? 2 : 60,
  });
  // An offline review sees only a slice of the archive. Keep other dates and
  // failed lookups intact, without treating their stored clocks as fresh.
  if (!prior || peers.attempts) {
    const byVideo = new Map(cached.map(row => [row?.videoId,row]));
    for (const row of peers.rows) byVideo.set(row.videoId,row);
    const retry = {...prior?.retry,...peers.retry};
    for (const id of Object.keys(retry)) if (retry[id]<=nowMs || byVideo.get(id)?.checkedAt===nowMs) delete retry[id];
    await saveJson(cache, { channelId, rows: [...byVideo.values()],
      ...(Object.keys(retry).length ? {retry} : {}), ...(peers.pauseUntil ? {pauseUntil:peers.pauseUntil} : {}) });
  }
  const keys = new Set(broadcasts.map(b => b.broadcastKey));
  const { items } = await exportVodMatchCandidates(workspace, { peerVods: peers.rows, rootDir,
    nowMs: Math.min(nowMs, Date.parse(end + 'T23:59:59.999+09:00')), months: 12 });
  const videos = items.filter(v => within(v.publishedOn) && !blocked.has(v.videoId)).map(({candidateBroadcasts, ...v}) => ({
    ...v, candidates: candidateBroadcasts.filter(b => keys.has(b.broadcastKey)).map(b => ({
      broadcastKey: b.broadcastKey,
      ...(b.replays?.length ? { replays:b.replays.filter(r=>!blocked.has(r.videoId)) } : {}),
      ...(b.sharedTerms?.length ? { sharedTerms: b.sharedTerms } : {}),
      ...(b.peerOverlap?.length ? { peerOverlap: b.peerOverlap } : {}),
    })),
  }));
  await saveJson(packet, {...base, videos});
  const editsToReview = videos.filter(v => v.videoKind === 'youtube_edit' || v.videoKind === 'youtube_short').length;
  return { packet, ...timing, broadcasts: broadcasts.length, videos: videos.length, editsToReview, peerTimings: peers.rows.length, unavailablePeers: peers.unavailable };
}

export async function applyAnnualReview(workspace, input, { rootDir, range, previousRange, sweep, year = null, nowMs = Date.now(), verifyPinpoint = true, pinpointVerifier = null, ytDlpBin = '', allowPinpointDownload = true } = {}) {
  const paths = resolveWorkspacePaths(workspace);
  const { streamer } = await readJson(paths.configPath);
  const review = await readJson(input);
  const packet = await readJson(join(paths.stateDir, 'annual-review.json'));
  if ((review.mode && review.mode !== packet.mode) ||
      (review.preparedAt != null && review.preparedAt !== packet.preparedAt) ||
      (packet.mode !== 'context-first' && Array.isArray(review.matches) &&
        review.matches.some(item=>Array.isArray(item?.contextEvidence?.broadcastQuotes)))) {
    throw new Error('RECAP_REVIEW_CHANGED 기존 검토 자료가 교체됐습니다. --existing --review로 최신 자료를 열고 남은 영상만 다시 대조해 주세요.');
  }
  const cache = packet.mode === 'context-first' ? {channelId:streamer.channelId,rows:[]} : await readJson(join(paths.stateDir, 'peer-timing.json'));
  if (!streamer.channelId || [review, packet, cache].some(v => v.channelId !== streamer.channelId)) {
    throw new Error('RECAP_CHANNEL_MISMATCH');
  }
  const matchesRange = r => r && r.from === packet.from && r.end === packet.end;
  // Older examples used a JSON number for the explicit calendar year.
  // Accept it only when it denotes that exact year, never for a rolling range.
  const reviewYear = Number.isInteger(review.year) ? String(review.year) : review.year;
  const freshSweep = matchesRange(sweep) && packet.sweepStartedAt === sweep.startedAt &&
    Number.isSafeInteger(packet.preparedAt) && packet.preparedAt >= sweep.startedAt &&
    packet.preparedAt <= nowMs && nowMs - packet.preparedAt < 86400000 &&
    review.from === packet.from && review.end === packet.end;
  // Even when the dates coincide, a packet bound to a sweep must belong to that job.
  const validPeriod = Object.hasOwn(packet, 'sweepStartedAt')
    ? freshSweep : matchesRange(range) || matchesRange(previousRange);
  if (!validPeriod ||
      (Object.hasOwn(packet, 'year') && packet.year !== year) ||
      (Object.hasOwn(review, 'year') && reviewYear !== year) ||
      (Object.hasOwn(review, 'from') && review.from !== packet.from) ||
      (Object.hasOwn(review, 'end') && review.end !== packet.end) ||
      packet.broadcasts.some(b => !(b.date >= packet.from && b.date <= packet.end)) ||
      packet.videos.some(v => !(v.publishedOn >= packet.from && v.publishedOn <= packet.end))) {
    throw new Error('RECAP_REVIEW_PERIOD_MISMATCH');
  }
  const blocked = await catalogRestrictions(paths.stateDir,streamer,packet.from,sweep?.startedAt);
  const reviewed = new Map(packet.broadcasts.map(b => [b.broadcastKey, b]));
  const edits = new Map(packet.videos.map(v => [v.videoId,v]));
  const packetReplays = new Map((packet.replays || []).map(r => [r.videoId, r]));
  const rows = review.broadcastCurations ?? [];
  const links = review.matches ?? [];
  const replayLinks = review.replayMatches ?? [];
  const reconstructedRows = review.reconstructedBroadcasts ?? [];
  const standaloneRows = review.standaloneVideos ?? [];
  const replayHolds = review.replayHolds ?? [];
  const combinedMatchTargets = [...links, ...replayLinks];
  const validReplayTarget = (id) => edits.has(id) || packetReplays.has(id);
  const isSeriesOnlyLink = (m) => Boolean(
    m && (m.seriesOnly === true || String(m.decision || '').trim().toLowerCase() === 'series_activity_only')
    && Array.isArray(m.explicitActivityIds)
    && m.explicitActivityIds.some((id) => typeof id === 'string' && id.trim()),
  );
  if (!Array.isArray(rows) || !Array.isArray(links) || !Array.isArray(replayLinks)
      || !Array.isArray(reconstructedRows) || !Array.isArray(standaloneRows)
      || !Array.isArray(replayHolds) || rows.some(b => !reviewed.has(b?.broadcastKey))
      || links.some(m => !edits.has(m?.videoId) || (!isSeriesOnlyLink(m) && (!Array.isArray(m.broadcastKeys)
        || !m.broadcastKeys.length || m.broadcastKeys.some(k => !reviewed.has(k) ||
          (packet.mode === 'context-first' ? !Array.isArray(m.contextEvidence?.broadcastQuotes)
            : !edits.get(m.videoId).candidates.some(c=>c.broadcastKey===k))))))
      || replayLinks.some(m => !packetReplays.has(m?.videoId) || !Array.isArray(m.broadcastKeys)
        || !m.broadcastKeys.length || m.broadcastKeys.some(k => !reviewed.has(k))
        || (packet.mode === 'context-first' && !Array.isArray(m.contextEvidence?.broadcastQuotes)))) {
    throw new Error('RECAP_INVALID_REVIEW_TARGET');
  }
  const hasInvalidRecon = reconstructedRows.some(r =>
    !r || !packetReplays.has(r.videoId) || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.broadcastDate || ''))
    || typeof r.rationale !== 'string' || r.rationale.trim().length < 20);
  if (hasInvalidRecon) throw new Error('RECAP_INVALID_RECONSTRUCTED_BROADCAST');
  const hasInvalidStandalone = standaloneRows.some(s =>
    !s || !validReplayTarget(s.videoId) || s.decision !== 'standalone_offstream'
    || typeof s.rationale !== 'string' || s.rationale.trim().length < 8);
  if (hasInvalidStandalone) throw new Error('RECAP_INVALID_STANDALONE_VIDEO');
  if (new Set(rows.map(b => b.broadcastKey)).size !== rows.length ||
      new Set(combinedMatchTargets.map(m => m.videoId)).size !== combinedMatchTargets.length) {
    throw new Error('RECAP_DUPLICATE_REVIEW_TARGET');
  }
  const replayDecisionIds = [
    ...replayLinks.map(m => m.videoId),
    ...reconstructedRows.map(r => r.videoId),
    ...standaloneRows.filter(s => packetReplays.has(s.videoId)).map(s => s.videoId),
    ...replayHolds.map(h => h?.videoId),
  ];
  if (new Set(replayDecisionIds).size !== replayDecisionIds.length) {
    throw new Error('RECAP_DUPLICATE_REVIEW_TARGET');
  }
  // Only a deliberate batch of links, reconstructions, or Wave 1 replay review can be saved before final edit review.
  const partial = review.partial === true;
  const wave = String(review.wave || '').trim().toLowerCase();
  const isReplayWave = wave === 'replays' || (
    partial && !rows.length && !links.length && !(review.holds?.length)
    && (replayLinks.length > 0 || reconstructedRows.length > 0 || standaloneRows.length > 0 || replayHolds.length > 0)
  );
  const hasPartialDecisions = combinedMatchTargets.length > 0 || reconstructedRows.length > 0 || standaloneRows.length > 0 || (isReplayWave && replayHolds.length > 0);
  if ((partial || wave === 'replays') && (
    packet.mode !== 'context-first'
    || !hasPartialDecisions
    || review.from !== packet.from
    || review.end !== packet.end
    || (!isReplayWave && (rows.length || review.holds?.length || replayHolds.length))
  )) {
    throw new Error('RECAP_INVALID_BATCH');
  }
  const pending = new Set(packet.videos.filter(v => v.videoKind === 'youtube_edit' || v.videoKind === 'youtube_short').map(v => v.videoId));
  const standaloneEditIds = new Set(standaloneRows.filter(s => pending.has(s.videoId)).map(s => s.videoId));
  const proposed = links.filter(m => pending.has(m.videoId)).length;
  const holds = 'holds' in review ? review.holds : [];
  if (!Array.isArray(holds) || holds.some(h => !pending.has(h?.videoId) ||
      typeof h.reason !== 'string' || !h.reason.trim())) throw new Error('RECAP_INVALID_HOLD');
  if (replayHolds.some(h => !packetReplays.has(h?.videoId) ||
      typeof h.reason !== 'string' || h.reason.trim().length < 12 ||
      /^(?:근거\s*부족|정보\s*부족|확인\s*불가|알\s*수\s*없음)[.!]?$/.test(h.reason.trim()))) {
    throw new Error('RECAP_INVALID_HOLD');
  }
  const reasonFreq = new Map();
  const skeletonFreq = new Map();
  const structuredSkeletonGroups = new Map();
  const boilerplateNormSet = new Set(
    (Array.isArray(packet.channelBoilerplateSample) ? packet.channelBoilerplateSample : [])
      .map((s) => normalizeBoilerplateLine(s))
      .filter(Boolean),
  );
  const validBoundaryReasons = new Set([
    'pre_collection_window',
    'no_prior_broadcast_in_window',
    'no_matching_topic_broadcast_in_window',
    'standalone_candidate_needs_confirmation',
  ]);
  const hasStructuredCandidateFields = (h) => Boolean(
    h && (
      (Array.isArray(h.nominatedBroadcastKeys) && h.nominatedBroadcastKeys.length > 0)
      || (Array.isArray(h.primaryBroadcastKeys) && h.primaryBroadcastKeys.length > 0)
      || (Array.isArray(h.nominatedReplayIds) && h.nominatedReplayIds.length > 0)
      || (Array.isArray(h.primaryReplayIds) && h.primaryReplayIds.length > 0)
      || (Array.isArray(h.secondaryBroadcastKeys) && h.secondaryBroadcastKeys.length > 0)
      || (Array.isArray(h.secondaryReplayIds) && h.secondaryReplayIds.length > 0)
      || (Array.isArray(h.comparisonControlBroadcastKeys) && h.comparisonControlBroadcastKeys.length > 0)
      || (Array.isArray(h.comparisonControlIds) && h.comparisonControlIds.length > 0)
      || (Array.isArray(h.excludedBroadcastKeys) && h.excludedBroadcastKeys.length > 0)
      || (Array.isArray(h.excludedCandidateIds) && h.excludedCandidateIds.length > 0)
      || (Array.isArray(h.insufficientBroadcastKeys) && h.insufficientBroadcastKeys.length > 0)
      || (Array.isArray(h.insufficientEvidenceBroadcastKeys) && h.insufficientEvidenceBroadcastKeys.length > 0)
      || (Array.isArray(h.insufficientCandidateIds) && h.insufficientCandidateIds.length > 0)
      || (Array.isArray(h.insufficientEvidenceCandidateIds) && h.insufficientEvidenceCandidateIds.length > 0)
      || (Array.isArray(h.candidateRoles) && h.candidateRoles.length > 0)
      || (typeof h.boundaryReason === 'string' && h.boundaryReason.trim().length > 0)
    )
  );
  const isStructuredHold = (h) => Boolean(
    Array.isArray(h?.observedClues) &&
    h.observedClues.length > 0 &&
    h.observedClues.every(c => typeof c === 'string' && c.trim().length >= 2) &&
    (
      (Array.isArray(h?.checkedCandidates) && h.checkedCandidates.every(k => typeof k === 'string' && reviewed.has(k)))
      || hasStructuredCandidateFields(h)
    ) &&
    typeof h?.neededEvidence === 'string' &&
    h.neededEvidence.trim().length >= 4,
  );
  const normalizeHoldSkeleton = (rawText, ownTitle = '') => {
    let text = String(rawText || '').trim();
    if (!text) return '';
    const titleStr = String(ownTitle || '').trim();
    if (titleStr.length >= 2) {
      text = text.replaceAll(titleStr, '');
    }
    return text
      .replace(/(?:chzzk:[0-9]+|record:(?:collector:history_[0-9]+|youtube_replay:[A-Za-z0-9_-]{11}(?:_p[0-9]+)?))(?:\([^)]*(?:\)|$))?/g, 'KEY')
      .replace(/KEY(?:\s*[·,/]\s*KEY)+/g, 'KEY')
      .replace(/단서\([^)]*(?:\)|$)/g, 'CLUES')
      .replace(/20\d{2}[./-]\d{1,2}[./-]\d{1,2}/g, 'DATE')
      .replace(/["'「『\[][^"'」』\]]*(?:["'」』\]]|$)/g, 'QUOTED')
      .replace(/(^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])/g, '$1VID')
      .replace(/\d+(?:\.\d+)?\s*(?:화|편|부|회차|초|분|시간|일차|s)?/g, 'NUM')
      .replace(/\s+/g, ' ')
      .trim();
  };

  // Build deterministic fact index from SQLite videos + packet broadcasts for factual validation.
  const allVideosById = new Map();
  const allowedWorkspaceReplaySet = new Set();
  const allowedReplayChannels = new Set([streamer.youtubeVodChannelId, streamer.youtubeChannelId].filter(Boolean));
  {
    const factStore = await openDaylineStore(workspace, { rootDir });
    try {
      const vRows = factStore.sqlite.prepare(
        `SELECT video_id, channel_id, video_kind, title, published_on, match_status, playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'youtube'`,
      ).all();
      for (const vr of vRows) {
        if (!vr?.video_id) continue;
        allVideosById.set(vr.video_id, vr);
        let vrMeta = {};
        try { vrMeta = JSON.parse(vr.metadata_json || '{}'); } catch { vrMeta = {}; }
        if (
          vrMeta.withdrawn !== true &&
          vr.playback_status !== 'withdrawn' &&
          (vr.video_kind === 'youtube_full_replay' || !allowedReplayChannels.size || allowedReplayChannels.has(vr.channel_id)) &&
          (!vr.channel_id || !allowedReplayChannels.size || allowedReplayChannels.has(vr.channel_id))
        ) {
          allowedWorkspaceReplaySet.add(vr.video_id);
        }
      }
    } finally {
      factStore.close();
    }
  }
  for (const pv of [...packet.videos, ...(packet.replays || [])]) {
    if (pv?.videoId && !allVideosById.has(pv.videoId)) {
      allVideosById.set(pv.videoId, { video_id: pv.videoId, title: pv.title || '', published_on: pv.publishedOn || '' });
    }
    if (pv?.videoId && pv.videoKind === 'youtube_full_replay') {
      allowedWorkspaceReplaySet.add(pv.videoId);
    }
  }
  const escapeRegExp = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const assertStructuredChronology = (item, targetMeta, fieldsToCheck = []) => {
    const pubOn = String(targetMeta?.publishedOn || '').trim();
    if (!pubOn || !/^\d{4}-\d{2}-\d{2}$/.test(pubOn)) return;
    const refIds = new Set();
    if (Array.isArray(item?.referencedVideos)) {
      for (const ref of item.referencedVideos) {
        const refId = String(ref?.videoId || '').trim();
        const rel = String(ref?.relation || '').trim();
        const refVid = refId ? allVideosById.get(refId) : null;
        if (!refId || refId === item.videoId) continue;
        if (!refVid) throw new Error(`RECAP_FACTUAL_CONTRADICTION unknown_referenced_video:${item.videoId}:${refId}`);
        const refPub = String(refVid.published_on || '').trim();
        if (refPub && rel === 'published_after' && pubOn <= refPub) {
          throw new Error(`RECAP_FACTUAL_CONTRADICTION chronological_upload_order:${item.videoId}<=${refId}`);
        }
        if (refPub && rel === 'published_before' && pubOn >= refPub) {
          throw new Error(`RECAP_FACTUAL_CONTRADICTION chronological_upload_order:${item.videoId}>=${refId}`);
        }
      }
    }
    const combinedText = fieldsToCheck.filter(Boolean).join('\n');
    for (const candId of extractYoutubeIdsFromText(combinedText)) {
      if (candId !== item.videoId && allVideosById.has(candId)) refIds.add(candId);
    }
    for (const refId of refIds) {
      const refVid = allVideosById.get(refId);
      const refPub = String(refVid?.published_on || '').trim();
      if (!refPub || !/^\d{4}-\d{2}-\d{2}$/.test(refPub)) continue;
      const esc = escapeRegExp(refId);
      const postRefRegex = new RegExp(`(?:${esc}[^.;\\n]{0,45}|\\([^)]*${esc}[^)]*\\))\\s*이후(?:에|로|부터)?\\s*(?:업로드|게시|올라|공개)`, 'i');
      if (postRefRegex.test(combinedText) && pubOn <= refPub) {
        throw new Error(`RECAP_FACTUAL_CONTRADICTION chronological_upload_order:${item.videoId}<=${refId}`);
      }
    }
  };

  for (const m of combinedMatchTargets) {
    const targetMeta = edits.get(m.videoId) || packetReplays.get(m.videoId);
    const pubOn = String(targetMeta?.publishedOn || '').trim();
    for (const bk of m.broadcastKeys || []) {
      const br = reviewed.get(bk);
      if (br?.date && pubOn && br.date > pubOn) {
        throw new Error(`RECAP_FACTUAL_CONTRADICTION broadcast_after_upload:${m.videoId}:${bk}`);
      }
    }
    assertStructuredChronology(m, targetMeta, [m.rationale]);
  }

  for (const h of [...holds, ...replayHolds]) {
    if (Array.isArray(h?.checkedCandidates) && h.checkedCandidates.some(k => !reviewed.has(k))) {
      throw new Error('RECAP_INVALID_HOLD');
    }
    for (const bkField of [
      'nominatedBroadcastKeys',
      'primaryBroadcastKeys',
      'secondaryBroadcastKeys',
      'comparisonControlBroadcastKeys',
      'excludedBroadcastKeys',
      'insufficientBroadcastKeys',
      'insufficientEvidenceBroadcastKeys',
    ]) {
      if (Array.isArray(h?.[bkField]) && h[bkField].some((k) => typeof k !== 'string' || !reviewed.has(k.trim()))) {
        throw new Error('RECAP_INVALID_HOLD');
      }
    }
    for (const repField of ['nominatedReplayIds', 'primaryReplayIds', 'secondaryReplayIds']) {
      if (Array.isArray(h?.[repField])) {
        for (const rawRid of h[repField]) {
          const rid = String(rawRid || '').trim();
          if (!VALID_YT_ID_RE.test(rid) || !allowedWorkspaceReplaySet.has(rid)) {
            throw new Error(`RECAP_INVALID_NOMINATED_REPLAY_ID:${rid}`);
          }
        }
      }
    }
    if (Array.isArray(h?.candidateRoles)) {
      for (const entry of h.candidateRoles) {
        if (!entry || typeof entry !== 'object') throw new Error('RECAP_INVALID_HOLD');
        const cid = String(entry.id || entry.candidateId || '').trim();
        const role = String(entry.role || '').trim();
        if (!cid || !VALID_CANDIDATE_ROLES.has(role)) throw new Error('RECAP_INVALID_HOLD');
        if (BROADCAST_KEY_RE.test(cid)) {
          if (!reviewed.has(cid)) throw new Error('RECAP_INVALID_HOLD');
        } else if (role === 'primary' || role === 'secondary') {
          if (!VALID_YT_ID_RE.test(cid) || !allowedWorkspaceReplaySet.has(cid)) {
            throw new Error(`RECAP_INVALID_NOMINATED_REPLAY_ID:${cid}`);
          }
        }
      }
    }
    const nr = String(h?.reason || '').trim();
    if (/^(?:근거\s*부족|정보\s*부족|확인\s*불가|알\s*수\s*없음)[.!]?$/.test(nr)) throw new Error('RECAP_INVALID_HOLD');
    if (/(?:최근\s*후보|후보)\s*\(\s*\)/.test([nr, h?.matchingPoints || '', h?.conflictingOrAmbiguousPoints || ''].join(' '))) {
      throw new Error('RECAP_INVALID_HOLD');
    }
    const targetItem = edits.get(h.videoId) || packetReplays.get(h.videoId);
    const pubOn = targetItem?.publishedOn || '';
    if (Array.isArray(h?.checkedCandidates) && h.checkedCandidates.length > 0 && pubOn) {
      const checkedDates = h.checkedCandidates.map((k) => reviewed.get(k)?.date).filter(Boolean);
      if (checkedDates.length > 0 && checkedDates.every((d) => d > pubOn)) {
        throw new Error(`RECAP_FACTUAL_CONTRADICTION all_candidates_after_upload:${h.videoId}`);
      }
    }
    assertStructuredChronology(h, targetItem, [nr, h?.matchingPoints, h?.conflictingOrAmbiguousPoints]);
    const citedPairsText = [nr, h?.matchingPoints, h?.conflictingOrAmbiguousPoints].filter(Boolean).join('\n');
    for (const m of citedPairsText.matchAll(/\b(chzzk:[0-9]+|record:(?:collector:history_[0-9]+|youtube_replay:[\w-]{11}(?:_p[0-9]+)?))\((20[0-9]{2}-[0-9]{2}-[0-9]{2})(?::|\))/g)) {
      const citedKey = m[1];
      const citedDate = m[2];
      const br = reviewed.get(citedKey);
      if (!br || br.date !== citedDate) {
        throw new Error(`RECAP_FACTUAL_CONTRADICTION wrong_cited_broadcast_date:${h.videoId}:${citedKey}:${citedDate}`);
      }
    }
    const priorBroadcastsCount = packet.broadcasts.filter((b) => b && b.date && (!pubOn || b.date <= pubOn)).length;
    if (Array.isArray(h?.checkedCandidates) && h.checkedCandidates.length === 0) {
      const boundary = String(h?.boundaryReason || '').trim();
      const validBoundary = (boundary && validBoundaryReasons.has(boundary) && (
        (boundary === 'no_prior_broadcast_in_window' && priorBroadcastsCount === 0)
        || (boundary === 'pre_collection_window' && (priorBroadcastsCount <= 3 || (targetItem?.boundaryContext?.nearWindowStart === true)))
        || boundary === 'no_matching_topic_broadcast_in_window'
        || boundary === 'standalone_candidate_needs_confirmation'
      ));
      if (priorBroadcastsCount > 1 && !validBoundary) {
        throw new Error('RECAP_INVALID_HOLD');
      }
    }
    if (Array.isArray(h?.observedClues) && h.observedClues.length > 0 && boilerplateNormSet.size > 0) {
      const hasSpecificClue = h.observedClues.some((c) => {
        const nc = normalizeBoilerplateLine(c);
        return nc && !boilerplateNormSet.has(nc);
      });
      if (!hasSpecificClue) throw new Error('RECAP_INVALID_HOLD');
    }

    const skeleton = normalizeHoldSkeleton(nr, targetItem?.title || '');

    if (isStructuredHold(h)) {
      const conflictSkel = normalizeHoldSkeleton(h?.conflictingOrAmbiguousPoints || '', targetItem?.title || '');
      const groupKey = `${skeleton}||${conflictSkel}`;
      let grp = structuredSkeletonGroups.get(groupKey);
      if (!grp) {
        grp = { count: 0, reasonOnlyCount: 0, candidateSets: new Set() };
        structuredSkeletonGroups.set(groupKey, grp);
      }
      grp.count += 1;
      if ((h.checkedCandidates || []).length > 0) {
        grp.candidateSets.add((h.checkedCandidates || []).slice().sort().join(','));
      }
      if (skeleton.length >= 6 && (h.checkedCandidates || []).length > 0) {
        let rGrp = reasonFreq.get(skeleton);
        if (!rGrp || typeof rGrp === 'number') rGrp = { count: 0, candidateSets: new Set() };
        rGrp.count += 1;
        rGrp.candidateSets.add((h.checkedCandidates || []).slice().sort().join(','));
        reasonFreq.set(skeleton, rGrp);
      }
      continue;
    }

    reasonFreq.set(nr, (typeof reasonFreq.get(nr) === 'number' ? reasonFreq.get(nr) : 0) + 1);
    skeletonFreq.set(skeleton, (skeletonFreq.get(skeleton) || 0) + 1);
  }
  for (const [, countOrGrp] of reasonFreq) {
    if (typeof countOrGrp === 'number') {
      if (countOrGrp >= 4) throw new Error('RECAP_GENERIC_HOLD_COPYPASTE');
    } else if (countOrGrp && ((countOrGrp.count >= 6 && countOrGrp.candidateSets.size >= 3) || (countOrGrp.count >= 4 && countOrGrp.candidateSets.size >= 4))) {
      throw new Error('RECAP_GENERIC_HOLD_COPYPASTE');
    }
  }
  for (const [skel, count] of skeletonFreq) {
    if (count >= 4 && skel.length < 20) throw new Error('RECAP_GENERIC_HOLD_COPYPASTE');
  }
  for (const [, grp] of structuredSkeletonGroups) {
    if ((grp.count >= 6 && grp.candidateSets.size >= 3) || (grp.count >= 4 && grp.candidateSets.size >= 4)) {
      throw new Error('RECAP_GENERIC_HOLD_COPYPASTE');
    }
  }
  if (new Set([...links.map(r => r.videoId), ...standaloneEditIds, ...holds.map(row => row.videoId)]).size !== links.length + standaloneEditIds.size + holds.length) {
    throw new Error('RECAP_DUPLICATE_REVIEW_TARGET');
  }
  const rawEditCurations = Array.isArray(review.editCurations) ? review.editCurations : [];
  const seriesOnlyCurationIds = new Set(
    rawEditCurations
      .filter((ec) => ec?.seriesOnly === true && Array.isArray(ec?.explicitActivityIds) && ec.explicitActivityIds.some((id) => typeof id === 'string' && id.trim()) && pending.has(ec.videoId))
      .map((ec) => ec.videoId),
  );
  const decided = new Set([...links.map(r => r.videoId), ...standaloneEditIds, ...holds.map(row => row.videoId), ...seriesOnlyCurationIds]);
  const editsNeedingReview = packet.schema === 'dayline.annual-review.v1'
    ? pending
    : new Set(packet.videos.filter(v => (v.videoKind === 'youtube_edit' || v.videoKind === 'youtube_short') && v.needsReview !== false).map(v => v.videoId));
  const ids = [...editsNeedingReview].filter(id => !decided.has(id));
  const missing = ids.length;
  if (missing && !partial && !isReplayWave && (packet.schema !== 'dayline.annual-review.v1' || 'holds' in review)) {
    throw new Error('RECAP_INCOMPLETE_REVIEW ' + missing + ' (' + ids.slice(0, 10).join(', ') + ')');
  }
  const replaysNeedingReview = new Set(
    [...packetReplays.values()].filter(r => r.needsReview !== false).map(r => r.videoId),
  );
  const missingReplaysList = (packet.schema !== 'dayline.annual-review.v1' || 'replayHolds' in review || isReplayWave)
    ? [...replaysNeedingReview].filter(id => !new Set(replayDecisionIds).has(id))
    : [];
  const missingReplays = missingReplaysList.length;
  if (missingReplays && !partial) {
    throw new Error('RECAP_INCOMPLETE_REPLAY_REVIEW ' + missingReplays + ' (' + missingReplaysList.slice(0, 10).join(', ') + ')');
  }
  // Require the quote in the reviewed packet as well as the current store.
  // A later title change must not make an unsupported suggestion valid.
  const broadcastCurations = [];
  for (const { broadcastKey, games, contentType, coverCategory, displayTitle, whatHappened, whyWatch, roleLabel, isKey } of rows) {
    const record = reviewed.get(broadcastKey);
    const evidence = new Map((record.gameEvidence ?? []).filter(e=>!blocked.has(e.videoId)).map(s => [s.videoId, s]));
    const quoted = reviewedGames(games, evidence, streamer.name);
    const proposal = { broadcastKey };
    if (quoted.length) proposal.games = quoted;
    else if (supportedType(contentType, record.title, evidence)) proposal.contentType = contentType;
    if (reviewedCover(coverCategory, record.changes)) proposal.coverCategory = coverCategory;
    const corpusStr = [
      record.title,
      record.category,
      ...(record.changes || []).flatMap(c => [c.title, c.category]),
      ...[...evidence.values()].map(e => e.title),
      ...quoted.map(g => g.name),
    ].join(' ').normalize('NFKC').toLowerCase();
    const validText = (val, maxLen) => typeof val === 'string' && val.trim().length >= 2 && val.trim().length <= maxLen && !/https?:\/\//i.test(val);
    const hasGroundedToken = (val) => {
      const toks = String(val || '').normalize('NFKC').toLowerCase().match(/[\uAC00-\uD7A3A-Za-z0-9]{2,}/g) || [];
      return toks.some(t => corpusStr.includes(t) || (['저챗', '소통'].includes(t) && /\b(?:talk|just\s*chatting)\b/i.test(corpusStr)));
    };
    if (validText(displayTitle, 120) && (hasGroundedToken(displayTitle) || quoted.length > 0)) {
      proposal.displayTitle = displayTitle.trim();
    }
    if (validText(whatHappened, 240) && (hasGroundedToken(whatHappened) || quoted.length > 0)) {
      proposal.whatHappened = whatHappened.trim();
    }
    if (validText(whyWatch, 240)) {
      proposal.whyWatch = whyWatch.trim();
    }
    if (validText(roleLabel, 60)) {
      proposal.roleLabel = roleLabel.trim();
    }
    if (typeof isKey === 'boolean') {
      proposal.isKey = isKey;
    }
    if (proposal.games || proposal.contentType || proposal.coverCategory || proposal.displayTitle || proposal.whatHappened || proposal.whyWatch || proposal.roleLabel || typeof proposal.isKey === 'boolean') {
      broadcastCurations.push(proposal);
    }
  }
  const editCurations = rawEditCurations;
  const matches = combinedMatchTargets.map((m) => (
    isSeriesOnlyLink(m)
      ? {
          videoId: m.videoId,
          decision: 'series_activity_only',
          seriesOnly: true,
          explicitActivityIds: m.explicitActivityIds,
          ...(m.rationale ? { rationale: m.rationale } : {}),
          ...(Array.isArray(m.explicitCategories) ? { explicitCategories: m.explicitCategories } : {}),
        }
      : {
          videoId: m.videoId,
          broadcastKeys: m.broadcastKeys,
          confidence: m.confidence,
          rationale: m.rationale,
          ...(m.contextEvidence ? { contextEvidence: m.contextEvidence } : {}),
        }
  ));
  const standaloneLinks = standaloneRows.map(({ videoId, rationale }) => ({
    videoId, decision: 'standalone_offstream', confidence: 'high', rationale: String(rationale).trim(),
  }));
  const result = { from: packet.from, end: packet.end,
    editCoverage: { total: pending.size, proposed, held: holds.length, missing },
    ...(packetReplays.size ? {
      replayCoverage: {
        total: packetReplays.size,
        proposed: replayLinks.length,
        reconstructed: reconstructedRows.length,
        standalone: standaloneRows.filter(s => packetReplays.has(s.videoId)).length,
        held: replayHolds.length,
        missing: missingReplays,
      },
    } : {}) };
  if (broadcastCurations.length || editCurations.length) {
    const applied = await applyCuratedActivities(workspace, {
      payload: { broadcastCurations, ...(editCurations.length ? { editCurations } : {}) },
      replaceAuto: false,
      rootDir,
      nowMs,
    });
    result.reviewedBroadcasts = applied.gameEvidenceApplied || applied.broadcastCurationsApplied || 0;
    if (applied.editCurationsApplied) result.reviewedEditCurations = applied.editCurationsApplied;
  }
  if (review.scoringProfile && typeof review.scoringProfile === 'object' && !Array.isArray(review.scoringProfile)) {
    const appliedProfile = await applyScoringProfile(workspace, review.scoringProfile, {
      rootDir,
      nowMs,
      recomputeCurations: false,
    });
    if (appliedProfile?.ok) result.scoringProfile = appliedProfile.scoringProfile;
  }
  const savedVideoIds = new Set();
  if (matches.length || standaloneLinks.length) {
    // The cache can have been refreshed since this packet was prepared.
    // A newly discovered or changed broadcast must be reviewed first.
    const seen = new Map(packet.videos.flatMap(v => (v.peerVods || []).map(p => [p.videoId,p])));
    const {rows} = await peerTiming([...seen.keys()], streamer.channelId, {cached:cache.rows, nowMs});
    const peerVods = rows.filter(row => {
      const reviewed = seen.get(row.videoId);
      return row.startAt === reviewed.startAt &&
        Date.parse(row.startAt) + row.durationSeconds * 1000 === Date.parse(reviewed.endAt) &&
        String(row.channelName || '').slice(0,60) === reviewed.channelName &&
        String(row.title || '').slice(0,200) === reviewed.title &&
        String(row.category || '').slice(0,100) === reviewed.category;
    });
    const applied = await applyVodMatchLinks(workspace, { schema: 'cva-dayline.vodmatch-links.v3', matches: [...matches, ...standaloneLinks] }, { rootDir, peerVods, nowMs,
      verifyPinpoint, pinpointVerifier, ytDlpBin, allowPinpointDownload,
      blocked, contextPacket:packet.mode === 'context-first' ? {reviewed,edits,replays:packetReplays,
        replayHints:new Map((packet.replayHints || []).map(h=>[h.videoId,h]))} : undefined });
    result.verified = applied.verified || 0;
    result.inferred = applied.inferred ?? applied.applied;
    result.standaloneLocked = applied.standaloneLocked || 0;
    result.rejected = applied.rejected;
    const rejectedIds = new Set((applied.rejected || []).map(row => row.videoId));
    for (const row of [...matches, ...standaloneLinks]) {
      if (!rejectedIds.has(row.videoId)) savedVideoIds.add(row.videoId);
    }
  }

  const reconRejected = [];
  let reconstructedCount = 0;
  if (reconstructedRows.length) {
    const store = await openDaylineStore(workspace, { rootDir });
    try {
      const nowIso = new Date(nowMs).toISOString();
      const existingBroadcasts = store.sqlite.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, details_json FROM broadcast_records`
      ).all();
      const occupiedSpans = existingBroadcasts.filter(b => {
        try { return !JSON.parse(b.details_json || '{}').withdrawn; } catch { return true; }
      }).map(b => ({ source: b.source, recordId: b.record_id, date: b.local_date, startMs: Date.parse(b.start_at), endMs: Date.parse(b.end_at) }));
      for (const rec of reconstructedRows) {
        const packetRep = packetReplays.get(rec.videoId);
        const dbVid = store.sqlite.prepare(
          `SELECT video_id, title, published_on, playback_status, match_status, metadata_json FROM dayline_archive_videos WHERE platform='youtube' AND video_id=?`
        ).get(rec.videoId);
        if (!packetRep || !dbVid || dbVid.playback_status !== 'playable' || dbVid.match_status !== 'unmatched' || blocked.has(rec.videoId)) {
          reconRejected.push({ videoId: rec.videoId, reason: 'ineligible_replay_target' });
          continue;
        }
        let meta = {};
        try { meta = JSON.parse(dbVid.metadata_json || '{}'); } catch { meta = {}; }
        if (meta.managerLocked || meta.withdrawn || meta.agentStandaloneLocked || meta.isShort ||
            rec.broadcastDate < packet.from || rec.broadcastDate > packet.end || rec.broadcastDate > dbVid.published_on) {
          reconRejected.push({ videoId: rec.videoId, reason: 'invalid_broadcast_date_window' });
          continue;
        }
        if (/(?:유일|업로드\s*일.{0,24}(?:기준|동일|복원|추정)|게시\s*일.{0,24}(?:기준|동일|복원|추정)|단순\s*추정)/.test(rec.rationale)) {
          reconRejected.push({ videoId: rec.videoId, reason: 'upload_date_fabrication_forbidden' });
          continue;
        }
        const actualMs = broadcastTimestamp(meta.actualStartTime);
        const actualDate = toKstDate(actualMs);
        const actualMatches = Boolean(actualDate && actualDate === rec.broadcastDate && Number(meta.durationSeconds || 0) > 0);
        const descClean = withoutMusicCredits(meta.description || '').normalize('NFKC');
        const parsedDates = new Set([
          ...extractTitleDateCandidates(dbVid.title || '', null),
          ...extractTitleDateCandidates(descClean, null),
        ]);
        const explicitDateMatches = parsedDates.has(rec.broadcastDate);
        const quote = typeof rec.dateQuote === 'string' ? rec.dateQuote.trim() : '';
        const quoteHasEventDateAnchor = /(?:\d+\s*[월일년회화편부차]|20\d\d|\b(?:tga|showcase|live|finals?|day\s*\d+)\b|쇼케이스|시상식|결승|생방송|라이브|특방|개막)/i.test(quote);
        const quoteOk = quote.replace(/[^\p{L}\p{N}]/gu, '').length >= 4 &&
          quoteHasEventDateAnchor &&
          [dbVid.title, packetRep.descriptionExcerpt, packetRep.transcriptPreview].some(t => String(t || '').includes(quote)) &&
          String(rec.rationale || '').includes(rec.broadcastDate);
        const proofOk = (rec.proofType === 'actual_start_time' && actualMatches) ||
          (rec.proofType === 'explicit_date_token' && explicitDateMatches) ||
          (rec.proofType === 'quoted_event_date' && quoteOk) ||
          (!rec.proofType && (actualMatches || explicitDateMatches || quoteOk));
        if (!proofOk) {
          reconRejected.push({ videoId: rec.videoId, reason: 'unverified_reconstruction_date_proof' });
          continue;
        }
        const partNumber = Number.isInteger(rec.partNumber) && rec.partNumber > 0 ? rec.partNumber : null;
        const knownDur = Number(meta.durationSeconds || 0);
        const durSec = knownDur > 0 ? Math.max(60, knownDur) : 0;
        const durationKnown = durSec > 0;
        const recId = partNumber ? `${rec.videoId}_p${partNumber}` : rec.videoId;
        const startMs = actualMatches ? actualMs : Date.parse(`${rec.broadcastDate}T00:00:00+09:00`);
        const clampedDur = actualMatches ? durSec : Math.min(durSec, 86399);
        const endMs = durationKnown ? Math.min(nowMs, startMs + clampedDur * 1000) : startMs;
        const sameDateOverlap = actualMatches
          ? occupiedSpans.some(o => startMs < o.endMs && endMs > o.startMs)
          : occupiedSpans.some(o => o.date === rec.broadcastDate && (!partNumber || o.recordId === recId || o.source !== 'youtube_replay'));
        if (sameDateOverlap) {
          reconRejected.push({ videoId: rec.videoId, reason: 'existing_broadcast_conflict_use_replay_match' });
          continue;
        }
        const startAt = toKstIso(startMs);
        const endAt = toKstIso(endMs);
        const ytUrl = meta.url || `https://www.youtube.com/watch?v=${rec.videoId}`;
        const rawCategory = String(rec.category || meta.category || '').trim();
        const details = {
          broadcastId: `record:youtube_replay:${recId}`,
          broadcastStartAt: actualMatches ? startAt : null,
          recoveredFromDeletedChzzk: true,
          standaloneOffStream: false,
          ...(actualMatches ? {
            durationKnown: true,
            knownDurationSeconds: durSec,
          } : {
            clockKnown: false,
            startApproximate: true,
            durationKnown,
            knownDurationSeconds: durationKnown ? durSec : null,
          }),
          verificationStatus: actualMatches ? 'verified' : 'inferred',
          reconstructedFrom: 'youtube_replay',
          reconstructionProof: rec.proofType || (actualMatches ? 'actual_start_time' : (explicitDateMatches ? 'explicit_date_token' : 'quoted_event_date')),
          reconstructionRationale: rec.rationale.trim().slice(0, 300),
          links: [{ kind: 'youtube', url: ytUrl, title: dbVid.title, relation: 'broadcast_replay' }],
        };
        const nextMeta = {
          ...meta,
          matchStatus: 'inferred',
          matchProof: 'llm_reconstructed_broadcast',
          broadcastDates: [rec.broadcastDate],
          broadcastKeys: [`record:youtube_replay:${recId}`],
          ...(rawCategory && !meta.category ? { category: rawCategory } : {}),
        };
        await store.withTransaction(async () => {
          await store.DB.prepare(`
            INSERT INTO broadcast_records
              (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
            VALUES ('youtube_replay', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(source, record_id) DO UPDATE SET
              local_date = excluded.local_date, start_at = excluded.start_at, end_at = excluded.end_at,
              ended_ms = excluded.ended_ms, title = excluded.title, category = excluded.category,
              details_json = excluded.details_json, updated_at = excluded.updated_at
          `).bind(
            recId, rec.broadcastDate, startAt, endAt, endMs,
            String(rec.title || dbVid.title).trim().slice(0, 300),
            rawCategory,
            JSON.stringify({ content: 'auto', type: 'auto', accent: 'auto' }),
            JSON.stringify(details),
            nowIso,
          ).run();
          await store.DB.prepare(`
            INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
            VALUES ('youtube', ?, ?, 'broadcast_replay', ?, ?)
            ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence
          `).bind(rec.videoId, rec.broadcastDate, ytUrl, `target:record:youtube_replay:${recId} llm_reconstructed`).run();
          await store.DB.prepare(`
            UPDATE dayline_archive_videos SET match_status = 'inferred', metadata_json = ?
            WHERE platform = 'youtube' AND video_id = ?
          `).bind(JSON.stringify(nextMeta), rec.videoId).run();
          await store.DB.prepare(`UPDATE dayline_archive_state SET version = version + 1 WHERE id = 1`).run();
        });
        occupiedSpans.push({ source: 'youtube_replay', recordId: recId, date: rec.broadcastDate, startMs, endMs });
        savedVideoIds.add(rec.videoId);
        reconstructedCount += 1;
      }
    } finally {
      store.close();
    }
    result.reconstructedBroadcasts = reconstructedCount;
    if (reconRejected.length) {
      result.rejected = [...(result.rejected || []), ...reconRejected];
    }
  }

  const allHolds = [...holds, ...replayHolds];
  const buildReviewAudit = (h, iso) => {
    const roles = normalizeHoldCandidateRoles(h);
    return {
      reason: String(h.reason).trim().slice(0, 240),
      ...(Array.isArray(h.observedClues) ? { observedClues: h.observedClues.map(s => String(s).trim().slice(0, 180)).slice(0, 8) } : {}),
      ...(Array.isArray(h.checkedCandidates) ? { checkedCandidates: dedupeCleanStrings(h.checkedCandidates).slice(0, 16) } : {}),
      ...(roles.nominatedBroadcastKeys.length ? { nominatedBroadcastKeys: roles.nominatedBroadcastKeys } : {}),
      ...(roles.nominatedReplayIds.length ? { nominatedReplayIds: roles.nominatedReplayIds } : {}),
      ...(roles.secondaryBroadcastKeys.length ? { secondaryBroadcastKeys: roles.secondaryBroadcastKeys } : {}),
      ...(roles.secondaryReplayIds.length ? { secondaryReplayIds: roles.secondaryReplayIds } : {}),
      ...(roles.comparisonControlBroadcastKeys.length ? { comparisonControlBroadcastKeys: roles.comparisonControlBroadcastKeys } : {}),
      ...(roles.comparisonControlIds.length ? { comparisonControlIds: roles.comparisonControlIds } : {}),
      ...(roles.excludedBroadcastKeys.length ? { excludedBroadcastKeys: roles.excludedBroadcastKeys } : {}),
      ...(roles.excludedCandidateIds.length ? { excludedCandidateIds: roles.excludedCandidateIds } : {}),
      ...(roles.insufficientBroadcastKeys.length ? { insufficientBroadcastKeys: roles.insufficientBroadcastKeys } : {}),
      ...(roles.insufficientCandidateIds.length ? { insufficientCandidateIds: roles.insufficientCandidateIds } : {}),
      ...(roles.candidateRoles?.length ? { candidateRoles: roles.candidateRoles } : {}),
      ...(roles.boundaryReason ? { boundaryReason: roles.boundaryReason } : {}),
      ...(typeof h.matchingPoints === 'string' ? { matchingPoints: h.matchingPoints.trim().slice(0, 240) } : {}),
      ...(typeof h.conflictingOrAmbiguousPoints === 'string' ? { conflictingOrAmbiguousPoints: h.conflictingOrAmbiguousPoints.trim().slice(0, 240) } : {}),
      ...(typeof h.neededEvidence === 'string' ? { neededEvidence: h.neededEvidence.trim().slice(0, 180) } : {}),
      auditedAt: iso,
    };
  };
  const shouldPersistAudit = (h) => isStructuredHold(h) || hasStructuredCandidateFields(h);
  const appliedIso = new Date(nowMs).toISOString();
  if (allHolds.length) {
    const store = await openDaylineStore(workspace, { rootDir });
    try {
      await store.withTransaction(async () => {
        for (const h of allHolds) {
          const row = store.sqlite.prepare(
            `SELECT metadata_json FROM dayline_archive_videos WHERE platform = 'youtube' AND video_id = ?`
          ).get(h.videoId);
          if (!row) continue;
          let meta = {};
          try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
          meta.reviewHoldReason = String(h.reason).trim().slice(0, 240);
          meta.reviewHoldAt = appliedIso;
          if (shouldPersistAudit(h)) {
            meta.reviewAudit = buildReviewAudit(h, appliedIso);
          } else {
            delete meta.reviewAudit;
          }
          store.sqlite.prepare(
            `UPDATE dayline_archive_videos SET metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).run(JSON.stringify(meta), h.videoId);
        }
      });
    } finally {
      store.close();
    }
  }

  const receipt = await readReviewReceipt(paths.stateDir, streamer.channelId);
  receipt.from = packet.from;
  receipt.end = packet.end;
  receipt.updatedAt = appliedIso;
  const rejectedMap = new Map((result.rejected || []).map(r => [r.videoId, r.reason || 'rejected']));
  const bCountAfter = packet.broadcasts.length + reconstructedCount;
  const vttSetAfter = await buildVttDirIndex(join(paths.stateDir, 'vtt-cache')).catch(() => new Map());

  for (const m of links) {
    if (rejectedMap.has(m.videoId)) continue;
    receipt.reviewedEdits[m.videoId] = isSeriesOnlyLink(m)
      ? { outcome: 'series_only', explicitActivityIds: m.explicitActivityIds, appliedAt: appliedIso, broadcastCount: bCountAfter }
      : { outcome: 'matched', broadcastKeys: m.broadcastKeys, appliedAt: appliedIso, broadcastCount: bCountAfter };
  }
  for (const vid of seriesOnlyCurationIds) {
    if (receipt.reviewedEdits[vid]) continue;
    const ec = editCurations.find((x) => x?.videoId === vid);
    receipt.reviewedEdits[vid] = { outcome: 'series_only', explicitActivityIds: ec?.explicitActivityIds || [], appliedAt: appliedIso, broadcastCount: bCountAfter };
    savedVideoIds.add(vid);
  }
  for (const s of standaloneRows) {
    if (rejectedMap.has(s.videoId)) continue;
    if (pending.has(s.videoId)) {
      receipt.reviewedEdits[s.videoId] = { outcome: 'standalone', reason: s.rationale.trim().slice(0, 240), appliedAt: appliedIso, broadcastCount: bCountAfter };
    }
    if (packetReplays.has(s.videoId)) {
      receipt.reviewedReplays[s.videoId] = { outcome: 'standalone', reason: s.rationale.trim().slice(0, 240), appliedAt: appliedIso, broadcastCount: bCountAfter };
    }
  }
  for (const h of holds) {
    receipt.reviewedEdits[h.videoId] = {
      outcome: 'held',
      reason: String(h.reason).trim().slice(0, 240),
      ...(shouldPersistAudit(h) ? { reviewAudit: buildReviewAudit(h, appliedIso) } : {}),
      appliedAt: appliedIso,
      broadcastCount: bCountAfter,
      hadVtt: vttSetAfter.has(h.videoId),
    };
  }
  for (const m of replayLinks) {
    if (rejectedMap.has(m.videoId)) continue;
    receipt.reviewedReplays[m.videoId] = { outcome: 'matched', broadcastKeys: m.broadcastKeys, appliedAt: appliedIso, broadcastCount: bCountAfter };
  }
  for (const rec of reconstructedRows) {
    if (rejectedMap.has(rec.videoId)) continue;
    const partNumber = Number.isInteger(rec.partNumber) && rec.partNumber > 0 ? rec.partNumber : null;
    const recId = partNumber ? `${rec.videoId}_p${partNumber}` : rec.videoId;
    receipt.reviewedReplays[rec.videoId] = { outcome: 'reconstructed', broadcastKeys: [`record:youtube_replay:${recId}`], appliedAt: appliedIso, broadcastCount: bCountAfter };
  }
  for (const h of replayHolds) {
    const hadVtt = Boolean(packetReplays.get(h.videoId)?.transcriptPreview) || vttSetAfter.has(h.videoId);
    receipt.reviewedReplays[h.videoId] = {
      outcome: 'held',
      reason: String(h.reason).trim().slice(0, 240),
      ...(shouldPersistAudit(h) ? { reviewAudit: buildReviewAudit(h, appliedIso) } : {}),
      appliedAt: appliedIso,
      broadcastCount: bCountAfter,
      hadVtt,
    };
  }
  receipt.lastRejected = (result.rejected || []).map(r => ({ videoId: r.videoId, reason: r.reason || 'rejected', at: appliedIso }));
  await saveJson(join(paths.stateDir, 'annual-review-receipt.json'), receipt);

  const remainingEdits = packet.videos.filter(row => !savedVideoIds.has(row.videoId));
  const remainingReplays = (packet.replays || []).filter(row => !savedVideoIds.has(row.videoId));
  const unreviewedEditIds = remainingEdits.filter(v => isEntryStaleForRereview(receipt.reviewedEdits[v.videoId], bCountAfter, vttSetAfter.has(v.videoId))).map(v => v.videoId);
  const unreviewedReplayIds = remainingReplays.filter(r => isEntryStaleForRereview(receipt.reviewedReplays[r.videoId], bCountAfter, Boolean(r.transcriptPreview) || vttSetAfter.has(r.videoId))).map(r => r.videoId);
  const reviewStatus = (unreviewedEditIds.length + unreviewedReplayIds.length) > 0
    ? 'awaiting_host_review'
    : 'host_reviewed';
  result.reviewStatus = reviewStatus;
  result.editsPendingReview = unreviewedEditIds.length;
  result.replaysPendingReview = unreviewedReplayIds.length;
  if (isReplayWave && !partial) result.wave = 'replays';

  if (partial || isReplayWave) {
    result.partial = Boolean(partial);
    result.editsToReview = remainingEdits.length;
    if (packet.replays?.length) result.replaysToReview = remainingReplays.length;
    if (savedVideoIds.size > 0 || isReplayWave) {
      await saveJson(join(paths.stateDir, 'annual-review.json'), {
        ...packet,
        reviewStatus,
        editsPendingReview: unreviewedEditIds.length,
        replaysPendingReview: unreviewedReplayIds.length,
        unreviewedEditIds,
        unreviewedReplayIds,
        videos: remainingEdits.map(v => ({ ...v, needsReview: unreviewedEditIds.includes(v.videoId) })),
        ...(packet.replays ? { replays: remainingReplays.map(r => ({ ...r, needsReview: unreviewedReplayIds.includes(r.videoId) })) } : {}),
      });
    }
  } else {
    await saveJson(join(paths.stateDir, 'annual-review.json'), {
      ...packet,
      reviewStatus,
      editsPendingReview: unreviewedEditIds.length,
      replaysPendingReview: unreviewedReplayIds.length,
      unreviewedEditIds,
      unreviewedReplayIds,
      videos: remainingEdits.map(v => ({ ...v, needsReview: unreviewedEditIds.includes(v.videoId) })),
      ...(packet.replays ? { replays: remainingReplays.map(r => ({ ...r, needsReview: unreviewedReplayIds.includes(r.videoId) })) } : {}),
    });
  }
  return result;
}
