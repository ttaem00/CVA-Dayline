import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSharedEngine } from './deps.mjs';
import { isKeyWithdrawnByHash, resolveWorkspacePaths } from './store.mjs';
import { isOffStreamReplayTitle, pairReplayToBroadcast } from './vodmatch-vtt.mjs';

const DAY_MS = 86_400_000;
const THIRTY_DAYS_MS = 30 * DAY_MS;

function toKstDate(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function isValidKstCalendarDate(year, month, day, maxYear = new Date().getUTCFullYear() + 1) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2018 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function fmtDateIso(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function extractYoutubeBroadcastClues(video = {}) {
  const title = String(video?.title || '');
  const desc = String(video?.description || '');
  const searchText = String(video?.searchText || '');
  const corpus = [title, desc, searchText].filter(Boolean).join('\n');

  let officialSourceLinkVodId = String(video?.officialSourceLinkVodId || '').trim();
  if (!officialSourceLinkVodId) {
    const vodMatch = corpus.match(/https?:\/\/(?:www\.)?chzzk\.naver\.com\/video\/([1-9]\d{0,19})/i);
    if (vodMatch) officialSourceLinkVodId = vodMatch[1];
  }

  const broadcastStartAt = video?.broadcastStartAt || video?.actualStartTime || null;
  const pubOn = /^\d{4}-\d{2}-\d{2}$/.test(String(video?.publishedOn || ''))
    ? String(video.publishedOn)
    : toKstDate(video?.publishedAt || '');
  const pubMs = pubOn ? Date.parse(`${pubOn}T00:00:00Z`) : NaN;
  const pubYear = pubOn ? Number(pubOn.slice(0, 4)) : new Date().getUTCFullYear();
  const pubMonth = pubOn ? Number(pubOn.slice(5, 7)) : (new Date().getUTCMonth() + 1);

  const withinCausalWindow = (isoDate, maxDays = Infinity) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || '')) || !Number.isFinite(pubMs)) return false;
    const candMs = Date.parse(`${isoDate}T00:00:00Z`);
    if (!Number.isFinite(candMs)) return false;
    const diffDays = Math.round((pubMs - candMs) / DAY_MS);
    return diffDays >= 0 && diffDays <= maxDays;
  };

  const explicitDateSet = new Set(
    Array.isArray(video?.explicitDates)
      ? video.explicitDates.filter((d) => withinCausalWindow(d))
      : [],
  );

  const acceptCandidateDate = (y, m, d, maxDays = Infinity) => {
    if (!isValidKstCalendarDate(y, m, d)) return;
    const iso = fmtDateIso(y, m, d);
    if (!withinCausalWindow(iso, maxDays)) return;
    explicitDateSet.add(iso);
  };

  // Strip semver strings like v1.2.3 and week labels like 12월 3주차 before date scanning.
  // Explicit date extraction only scans the video title (never general description date lists).
  if (title) {
    const cleaned = title
      .normalize('NFKC')
      .replace(/\bv\d+\.\d+(?:\.\d+)*\b/gi, (m) => ' '.repeat(m.length))
      .replace(/(?:패치|버전|ver\.?)\s*\d+\.\d+(?:\.\d+)*/gi, (m) => ' '.repeat(m.length))
      .replace(/\d{1,2}\s*월\s*\d\s*주차/g, (m) => ' '.repeat(m.length));

    // 1. Explicit full 4-digit year dates: 2026.05.29, 2026-05-29, 2026/05/29, or MM/DD/YYYY
    for (const m of cleaned.matchAll(/(?<![\d./-])(20\d{2})([.\-/])(\d{1,2})\2(\d{1,2})(?![\d./-])/g)) {
      const year = Number(m[1]);
      acceptCandidateDate(year, Number(m[3]), Number(m[4]));
    }
    for (const m of cleaned.matchAll(/(?<![\d./-])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d{2})(?![\d./-])/g)) {
      acceptCandidateDate(Number(m[3]), Number(m[1]), Number(m[2]));
    }
    // 2. Bracketed or full-replay 2-digit year dates with dot/hyphen: 【26.05.29】, [26-05-29]; loose unbracketed YY.MM.DD stay as candidateClues for host LLM.
    const isFullReplay = video?.videoKind === 'youtube_full_replay';
    const candidateClues = [];
    for (const m of cleaned.matchAll(/(?<![\d./-])([2-9]\d)([.\-])(\d{1,2})\2(\d{1,2})(?![\d./-])/g)) {
      const year = 2000 + Number(m[1]);
      const iso = fmtDateIso(year, Number(m[3]), Number(m[4]));
      const beforeChar = m.index > 0 ? cleaned[m.index - 1] : '';
      const afterChar = cleaned[m.index + m[0].length] || '';
      const bracketed = /[【\[(\s]/.test(beforeChar || ' ') && (/[】\])]/.test(afterChar) || /^[\s]*[\[【]?/.test(cleaned.slice(0, m.index)) && /[【\[]$/.test(cleaned.slice(0, m.index).trimEnd().slice(-1)));
      if ((isFullReplay || bracketed) && isValidKstCalendarDate(year, Number(m[3]), Number(m[4]))) {
        acceptCandidateDate(year, Number(m[3]), Number(m[4]));
      } else if (withinCausalWindow(iso)) {
        candidateClues.push(iso);
      }
    }
    // 3. Korean full year-month-day: 2026년 5월 29일
    for (const m of cleaned.matchAll(/(20\d{2})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) {
      acceptCandidateDate(Number(m[1]), Number(m[2]), Number(m[3]));
    }
    return {
      ...(officialSourceLinkVodId ? { officialSourceLinkVodId } : {}),
      ...(broadcastStartAt ? { broadcastStartAt } : {}),
      explicitDates: [...explicitDateSet].sort(),
      ...(candidateClues.length ? { candidateClues: [...new Set(candidateClues)].sort() } : {}),
    };
  }

  return {
    ...(officialSourceLinkVodId ? { officialSourceLinkVodId } : {}),
    ...(broadcastStartAt ? { broadcastStartAt } : {}),
    explicitDates: [...explicitDateSet].sort(),
  };
}

export async function recordVideoAvailabilityProbe(store, videoKey, probeResult, nowMs = Date.now(), options = {}) {
  const { advanceVideoAvailabilityState } = (await loadSharedEngine(options.rootDir)).collectorProvider;
  const row = await store.DB.prepare('SELECT * FROM cva_dayline_availability_state WHERE video_key = ?')
    .bind(videoKey)
    .first();
  const priorState = row ? {
    playbackStatus: row.availability_status,
    withdrawn: row.availability_status === 'withdrawn',
    strikeCount: row.consecutive_failures,
  } : { playbackStatus: 'playable', withdrawn: false, strikeCount: 0 };

  const normalizedProbe = {
    status: probeResult?.status || (probeResult?.ok ? 'playable' : 'missing_or_private'),
    restored: Boolean(probeResult?.restored || probeResult?.explicitRestore),
    reason: probeResult?.reason || probeResult?.failureCode || '',
  };
  const next = advanceVideoAvailabilityState(priorState, normalizedProbe, nowMs);
  await store.DB.prepare(`
    INSERT INTO cva_dayline_availability_state
      (video_key, availability_status, consecutive_failures, last_checked_ms, last_failure_code, withdrawn_at_ms, restored_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(video_key) DO UPDATE SET
      availability_status = excluded.availability_status,
      consecutive_failures = excluded.consecutive_failures,
      last_checked_ms = excluded.last_checked_ms,
      last_failure_code = excluded.last_failure_code,
      withdrawn_at_ms = excluded.withdrawn_at_ms,
      restored_at_ms = excluded.restored_at_ms
  `).bind(
    videoKey,
    next.playbackStatus,
    next.strikeCount || 0,
    nowMs,
    next.reason || null,
    next.withdrawn ? (row?.withdrawn_at_ms || nowMs) : row?.withdrawn_at_ms || null,
    (!next.withdrawn && priorState.withdrawn) ? nowMs : row?.restored_at_ms || null,
  ).run();

  const [platform, videoId] = String(videoKey || '').split(':');
  if (platform && videoId) {
    const existing = await store.DB.prepare(
      'SELECT playback_status, metadata_json FROM dayline_archive_videos WHERE platform = ? AND video_id = ?'
    ).bind(platform, videoId).first();
    if (existing) {
      let meta = {};
      try { meta = JSON.parse(existing.metadata_json || '{}'); } catch { meta = {}; }
      if (next.withdrawn || next.playbackStatus === 'withdrawn') {
        meta.withdrawn = true;
        meta.playbackStatus = 'withdrawn';
        await store.DB.prepare(
          `UPDATE dayline_archive_videos SET playback_status = 'withdrawn', metadata_json = ? WHERE platform = ? AND video_id = ?`
        ).bind(JSON.stringify(meta), platform, videoId).run();
      } else if (!next.withdrawn && priorState.withdrawn && normalizedProbe.restored) {
        delete meta.withdrawn;
        meta.playbackStatus = 'playable';
        await store.DB.prepare(
          `UPDATE dayline_archive_videos SET playback_status = 'playable', metadata_json = ? WHERE platform = ? AND video_id = ?`
        ).bind(JSON.stringify(meta), platform, videoId).run();
      }
    }
  }
  return next;
}

export async function expireStaleYoutubeObservations(store, nowMs = Date.now(), { ttlDays = 30 } = {}) {
  const cutoffIso = new Date(nowMs - ttlDays * 86_400_000).toISOString();
  const res = await store.DB.prepare(
    `DELETE FROM dayline_video_observations WHERE platform = 'youtube' AND (source_id LIKE 'yt_api:%' OR source_id = 'youtube_api') AND observed_at < ?`
  ).bind(cutoffIso).run();
  return { deletedCount: Number(res?.meta?.changes || 0), cutoffIso };
}

export async function upsertVideoSafely(store, videoInput, nowArg = Date.now()) {
  const nowMs = typeof nowArg === 'object' && nowArg !== null
    ? Number(nowArg.nowMs ?? Date.now())
    : Number(nowArg || Date.now());
  const platform = String(videoInput.platform || 'youtube');
  const videoId = String(videoInput.videoId || '');
  if (!videoId) throw new Error('VIDEO_ID_REQUIRED');
  const videoKey = `${platform}:${videoId}`;

  // Respect existing withdrawn tombstone unless explicitRestore is passed.
  const availRow = await store.DB.prepare(
    'SELECT availability_status FROM cva_dayline_availability_state WHERE video_key = ?'
  ).bind(videoKey).first();
  const videoRow = await store.DB.prepare(
    'SELECT title, published_on, playback_status, metadata_json, match_status, search_text FROM dayline_archive_videos WHERE platform = ? AND video_id = ?'
  ).bind(platform, videoId).first();
  const isAlreadyWithdrawn = availRow?.availability_status === 'withdrawn'
    || videoRow?.playback_status === 'withdrawn'
    || await isKeyWithdrawnByHash(store.DB, [videoKey, videoId]);
  if (isAlreadyWithdrawn && !videoInput.explicitRestore) {
    return { videoKey, skipped: true, reason: 'withdrawn_preserved' };
  }

  let existingMeta = {};
  try { existingMeta = JSON.parse(videoRow?.metadata_json || '{}'); } catch { existingMeta = {}; }
  if (existingMeta.managerLocked === true && !videoInput.explicitManagerOverride) {
    return { videoKey, skipped: true, reason: 'manager_locked_preserved' };
  }

  const isApproxOnly = Boolean(videoInput.isApproximate === true || videoInput.publishedAtApproximate === true);
  const existingPubAt = String(existingMeta.publishedAt || '').trim();
  const existingPubOn = String(videoRow?.published_on || existingMeta.publishedOn || '').trim();
  const incomingPubAt = isApproxOnly ? '' : String(videoInput.publishedAt || '').trim();
  const incomingIsMidnight = /T00:00:00(?:\.000)?Z$/.test(incomingPubAt);
  const existingIsNonMidnight = Boolean(existingPubAt) && !/T00:00:00(?:\.000)?Z$/.test(existingPubAt);
  const publishedAt = (incomingPubAt && !(incomingIsMidnight && existingIsNonMidnight))
    ? incomingPubAt
    : (existingPubAt || incomingPubAt || (isApproxOnly ? '' : new Date(nowMs).toISOString()));
  const publishedOn = isApproxOnly
    ? existingPubOn
    : String(
        (!incomingIsMidnight && videoInput.publishedOn)
          ? videoInput.publishedOn
          : (toKstDate(publishedAt) || videoInput.publishedOn || existingPubOn || ''),
      );
  const existingTitle = String(videoRow?.title || existingMeta.title || '').trim();
  const incomingTitle = String(videoInput.title || '').trim();
  const title = (/[가-힣]/.test(existingTitle) && incomingTitle && !/[가-힣]/.test(incomingTitle) && videoInput.allowNonHangulTitle !== true)
    ? existingTitle
    : (incomingTitle || existingTitle || videoId);
  const rawKind = String(videoInput.videoKind || 'youtube_edit');
  const videoKind = rawKind === 'edit' ? 'youtube_edit' : (rawKind === 'full_replay' ? 'youtube_full_replay' : rawKind);
  const playbackStatus = String(videoInput.playbackStatus || 'playable');
  const existingMatchStatus = videoRow?.match_status || existingMeta.matchStatus || 'unmatched';
  const matchStatus = videoInput.matchStatus || existingMatchStatus;
  const existingSearchText = String(videoRow?.search_text || existingMeta.searchText || '').trim();
  const titleDowngradedGuard = /[가-힣]/.test(existingTitle) && incomingTitle && !/[가-힣]/.test(incomingTitle) && videoInput.allowNonHangulTitle !== true;
  const incomingSearchText = String(videoInput.searchText || '').trim();
  const resolvedSearchText = (!incomingSearchText || (titleDowngradedGuard && !/[가-힣]/.test(incomingSearchText)))
    ? (existingSearchText || title)
    : incomingSearchText;
  const nowIso = new Date(nowMs).toISOString();

  const mergedVerifiedBroadcastDates = Array.isArray(videoInput.verifiedBroadcastDates)
    ? videoInput.verifiedBroadcastDates
    : (Array.isArray(existingMeta.verifiedBroadcastDates) ? existingMeta.verifiedBroadcastDates : null);
  const mergedBroadcastDates = Array.isArray(videoInput.broadcastDates)
    ? videoInput.broadcastDates
    : (Array.isArray(existingMeta.broadcastDates) ? existingMeta.broadcastDates : null);
  const mergedBroadcastKeys = Array.isArray(videoInput.broadcastKeys)
    ? videoInput.broadcastKeys
    : (Array.isArray(existingMeta.broadcastKeys) ? existingMeta.broadcastKeys : null);
  const resolvedMatchProof = videoInput.matchProof || existingMeta.matchProof || null;
  const resolvedExplicitBroadcastDate = videoInput.explicitBroadcastDate || existingMeta.explicitBroadcastDate || null;

  const meta = {
    schema: 'dayline.archive.v1',
    platform,
    videoId,
    channelId: String(videoInput.channelId || existingMeta.channelId || ''),
    url: String(videoInput.url || existingMeta.url || (platform === 'youtube'
      ? `https://www.youtube.com/watch?v=${videoId}`
      : `https://chzzk.naver.com/video/${videoId}`)),
    title,
    thumbnailUrl: String(videoInput.thumbnailUrl || existingMeta.thumbnailUrl || ''),
    durationSeconds: Number.isFinite(Number(videoInput.durationSeconds))
      ? Number(videoInput.durationSeconds)
      : (existingMeta.durationSeconds ?? null),
    publishedAt: publishedAt || null,
    publishedOn: publishedOn || null,
    broadcastStartAt: videoInput.broadcastStartAt || existingMeta.broadcastStartAt || null,
    actualStartTime: videoInput.actualStartTime || existingMeta.actualStartTime || null,
    description: typeof videoInput.description === 'string' && (!titleDowngradedGuard || /[가-힣]/.test(videoInput.description) || !existingMeta.description)
      ? videoInput.description
      : (existingMeta.description || ''),
    isShort: Boolean(videoInput.isShort ?? existingMeta.isShort),
    videoKind,
    playbackStatus,
    matchStatus,
    ...(existingMeta.verifiedBroadcastDate ? { verifiedBroadcastDate: existingMeta.verifiedBroadcastDate } : {}),
    ...(mergedVerifiedBroadcastDates?.length ? { verifiedBroadcastDates: mergedVerifiedBroadcastDates } : {}),
    ...(mergedBroadcastDates?.length ? { broadcastDates: mergedBroadcastDates } : {}),
    ...(mergedBroadcastKeys?.length ? { broadcastKeys: mergedBroadcastKeys } : {}),
    ...(resolvedMatchProof ? { matchProof: resolvedMatchProof } : {}),
    ...(resolvedExplicitBroadcastDate ? { explicitBroadcastDate: resolvedExplicitBroadcastDate } : {}),
    ...(existingMeta.officialSourceLinkVodId ? { officialSourceLinkVodId: existingMeta.officialSourceLinkVodId } : {}),
    ...(existingMeta.explicitDates ? { explicitDates: existingMeta.explicitDates } : {}),
    ...(existingMeta.verifiedIntervals ? { verifiedIntervals: existingMeta.verifiedIntervals } : {}),
    searchText: resolvedSearchText,
    searchFields: ['videoId', 'title'],
    observedAt: String(videoInput.observedAt || nowIso),
  };

  await store.DB.prepare(`
    INSERT INTO dayline_archive_videos
      (platform, video_id, channel_id, title, published_on, metadata_json,
       search_text, search_fields_json, video_kind, playback_status, match_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, video_id) DO UPDATE SET
      channel_id = CASE WHEN excluded.channel_id <> '' THEN excluded.channel_id ELSE dayline_archive_videos.channel_id END,
      title = excluded.title,
      published_on = CASE WHEN COALESCE(excluded.published_on, '') <> '' THEN excluded.published_on ELSE dayline_archive_videos.published_on END,
      metadata_json = excluded.metadata_json,
      search_text = excluded.search_text,
      video_kind = excluded.video_kind,
      playback_status = excluded.playback_status,
      match_status = excluded.match_status
  `).bind(
    platform,
    videoId,
    meta.channelId,
    title,
    publishedOn || null,
    JSON.stringify(meta),
    meta.searchText,
    JSON.stringify(meta.searchFields),
    videoKind,
    playbackStatus,
    matchStatus,
  ).run();

  if (publishedOn && !isApproxOnly) {
    await store.DB.prepare(
      `DELETE FROM dayline_archive_relations WHERE platform = ? AND video_id = ? AND relation = 'upload' AND local_date <> ?`
    ).bind(platform, videoId, publishedOn).run();
    await store.DB.prepare(`
      INSERT INTO dayline_archive_relations
        (platform, video_id, local_date, relation, source_url, evidence)
      VALUES (?, ?, ?, 'upload', ?, ?)
      ON CONFLICT(platform, video_id, local_date, relation) DO NOTHING
    `).bind(platform, videoId, publishedOn, meta.url, 'RSS/API 게시 시각의 한국 날짜').run();
  }

  if (videoInput.metrics && platform === 'youtube') {
    const rawView = videoInput.metrics.viewCount;
    const rawLike = videoInput.metrics.likeCount;
    const rawComment = videoInput.metrics.commentCount;
    const viewCount = (rawView !== null && rawView !== undefined && rawView !== '' && Number.isFinite(Number(rawView)) && Number(rawView) >= 0)
      ? Math.round(Number(rawView))
      : null;
    const likeCount = (rawLike !== null && rawLike !== undefined && rawLike !== '' && Number.isFinite(Number(rawLike)) && Number(rawLike) >= 0)
      ? Math.round(Number(rawLike))
      : null;
    const commentCount = (rawComment !== null && rawComment !== undefined && rawComment !== '' && Number.isFinite(Number(rawComment)) && Number(rawComment) >= 0)
      ? Math.round(Number(rawComment))
      : null;
    const existingMaxRow = await store.DB.prepare(
      `SELECT MAX(view_count) AS max_views FROM dayline_video_observations WHERE platform = ? AND video_id = ? AND view_count IS NOT NULL`
    ).bind(platform, videoId).first();
    const hasPositiveViews = Number(existingMaxRow?.max_views || 0) > 0;
    const allowWrite = viewCount !== null && (viewCount > 0 || (!hasPositiveViews && videoInput.metrics.zeroConfirmed === true));
    if (allowWrite) {
      await store.DB.prepare(`
        INSERT INTO dayline_video_observations
          (platform, video_id, observed_at, source_id, view_count, like_count, comment_count)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, video_id, observed_at, source_id) DO UPDATE SET
          view_count = CASE
            WHEN excluded.view_count IS NULL OR (excluded.view_count = 0 AND COALESCE(dayline_video_observations.view_count, 0) > 0)
              THEN dayline_video_observations.view_count
            ELSE excluded.view_count
          END,
          like_count = COALESCE(excluded.like_count, dayline_video_observations.like_count),
          comment_count = COALESCE(excluded.comment_count, dayline_video_observations.comment_count)
      `).bind(
        platform,
        videoId,
        meta.observedAt,
        String(videoInput.sourceId || 'local-sync'),
        viewCount,
        likeCount,
        commentCount,
      ).run();
    }
  }

  return { videoKey, skipped: false };
}

export async function runVodMatchLite(store, options = {}) {
  const { evaluateStrictBroadcastVerification } = (await loadSharedEngine(options.rootDir)).collectorProvider;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const evidenceByVideoKey = options.evidenceByVideoKey || {};
  const { results: rawBroadcasts } = await store.DB.prepare(
    `SELECT source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt, details_json AS detailsJson, title, category
     FROM broadcast_records ORDER BY start_at ASC`
  ).all();
  const broadcasts = (rawBroadcasts || []).map((b) => {
    let details = {};
    try { details = JSON.parse(b.detailsJson || '{}'); } catch { details = {}; }
    const sMs = Date.parse(b.startAt);
    const eMs = Date.parse(b.endAt);
    const durationSeconds = Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs ? Math.round((eMs - sMs) / 1000) : 0;
    return {
      ...b,
      broadcastDate: b.date,
      startedAt: b.startAt,
      durationSeconds,
      categories: b.category ? [String(b.category)] : [],
      broadcastId: details.broadcastId || b.id,
      originalVodId: details.originalVodId || b.id,
    };
  });

  const [{ results: videos }, { results: existingRelRows }, { results: verifiedIvRows }] = await Promise.all([
    store.DB.prepare(
      `SELECT platform, video_id AS videoId, title, video_kind AS videoKind, playback_status AS playbackStatus,
              match_status AS matchStatus, published_on AS publishedOn, metadata_json AS metadataJson
       FROM dayline_archive_videos
       WHERE COALESCE(playback_status, '') <> 'withdrawn'
         AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1`
    ).all(),
    store.DB.prepare(
      `SELECT video_id, local_date, relation, evidence FROM dayline_archive_relations
       WHERE platform = 'youtube' AND relation <> 'upload'`
    ).all(),
    store.DB.prepare(
      `SELECT DISTINCT edit_video_id FROM dayline_vodmatch_intervals
       WHERE edit_platform = 'youtube' AND status = 'verified' AND COALESCE(attribution_tier, '') <> 'held_media_mismatch'`
    ).all().catch(() => ({ results: [] })),
  ]);

  const nonUploadRelsByVideo = new Map();
  for (const r of existingRelRows || []) {
    if (!nonUploadRelsByVideo.has(r.video_id)) nonUploadRelsByVideo.set(r.video_id, []);
    nonUploadRelsByVideo.get(r.video_id).push(r);
  }
  const verifiedIntervalVideoIds = new Set((verifiedIvRows || []).map((r) => r.edit_video_id).filter(Boolean));
  const runTx = typeof store.withTransaction === 'function' ? (fn) => store.withTransaction(fn) : (fn) => fn();

  const verified = [];
  const candidates = [];
  const unmatched = [];

  for (const v of videos) {
    if (v.platform !== 'youtube') continue;
    const videoKey = `${v.platform}:${v.videoId}`;
    let meta = {};
    try { meta = JSON.parse(v.metadataJson || '{}'); } catch { meta = {}; }
    const videoRels = nonUploadRelsByVideo.get(v.videoId) || [];
    const editRels = videoRels.filter((r) => r.relation === 'broadcast_edit');
    const replayRels = videoRels.filter((r) => r.relation === 'broadcast_replay');
    const hasInterval = verifiedIntervalVideoIds.has(v.videoId);

    if ((meta.managerLocked === true || meta.withdrawn === true) && !options.reverify && !evidenceByVideoKey[videoKey]) {
      continue;
    }

    // Heal videos that already carry verified/llm broadcast_edit relations while match_status stayed unmatched/date_only.
    if (v.matchStatus !== 'held' && ['unmatched', 'date_only', ''].includes(v.matchStatus) && editRels.length > 0 && !options.reverify && !evidenceByVideoKey[videoKey]) {
      const healedDates = [...new Set(editRels.map((r) => r.local_date).filter(Boolean))].sort();
      const isLlmOnly = editRels.every((r) => /llm_assist:/i.test(String(r.evidence || ''))) && !hasInterval;
      const healedStatus = healedDates.length > 1 ? 'multi_broadcast' : (isLlmOnly ? 'inferred' : 'verified_broadcast');
      const healedMeta = {
        ...meta,
        matchStatus: healedStatus,
        broadcastDates: healedDates,
        ...(isLlmOnly ? { matchProof: meta.matchProof || 'llm_assist_high' } : {}),
      };
      await runTx(async () => {
        await store.DB.prepare(
          `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = ? AND video_id = ?`
        ).bind(healedStatus, JSON.stringify(healedMeta), v.platform, v.videoId).run();
      });
      if (healedStatus !== 'inferred') {
        verified.push({
          videoKey,
          broadcastDate: healedDates[0] || '',
          ...(healedDates.length > 1 ? { broadcastDates: healedDates } : {}),
          proof: healedMeta.matchProof || 'healed_existing_edit_relation',
        });
      }
      continue;
    }

    if (meta.agentStandaloneLocked === true && !options.reverify && !evidenceByVideoKey[videoKey]) {
      continue;
    }

    // Unlock empty-relation verified/multi/inferred videos (e.g. legacy zero-relation ghosts) instead of keeping them locked.
    const effectivelyLocked = ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'].includes(v.matchStatus)
      && (videoRels.length > 0 || hasInterval || replayRels.length > 0);
    if (effectivelyLocked && !options.reverify && !evidenceByVideoKey[videoKey]) {
      const preservedDates = Array.isArray(meta.verifiedBroadcastDates) && meta.verifiedBroadcastDates.length
        ? meta.verifiedBroadcastDates
        : (Array.isArray(meta.broadcastDates) && meta.broadcastDates.length
            ? meta.broadcastDates
            : (meta.verifiedBroadcastDate ? [meta.verifiedBroadcastDate] : videoRels.map((r) => r.local_date).filter(Boolean)));
      if (v.matchStatus !== 'inferred') {
        verified.push({
          videoKey,
          broadcastDate: meta.verifiedBroadcastDate || preservedDates[0] || '',
          ...(preservedDates.length > 1 ? { broadcastDates: preservedDates } : {}),
          proof: meta.matchProof || 'existing_verified',
        });
      }
      continue;
    }
    const extracted = extractYoutubeBroadcastClues({
      ...v,
      ...meta,
      publishedOn: v.publishedOn || meta.publishedOn || '',
    });
    const manualEv = evidenceByVideoKey[videoKey] || {};
    const pubOnForWindow = v.publishedOn || meta.publishedOn || toKstDate(meta.publishedAt || '') || '';
    const pubMsForWindow = pubOnForWindow ? Date.parse(`${pubOnForWindow}T00:00:00Z`) : NaN;
    const withinWindow = (dt) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dt || '')) || !Number.isFinite(pubMsForWindow)) return false;
      const candMs = Date.parse(`${dt}T00:00:00Z`);
      const diff = Number.isFinite(candMs) ? Math.round((pubMsForWindow - candMs) / DAY_MS) : NaN;
      return Number.isFinite(diff) && diff >= 0;
    };
    const filteredExplicitDates = (
      manualEv.explicitDates
      || (extracted.explicitDates?.length ? extracted.explicitDates : (meta.explicitDates || (meta.explicitBroadcastDate ? [meta.explicitBroadcastDate] : [])))
    ).filter((d) => withinWindow(d));
    const ev = {
      ...extracted,
      officialSourceLinkVodId: manualEv.officialSourceLinkVodId || extracted.officialSourceLinkVodId || meta.officialSourceLinkVodId,
      explicitDates: filteredExplicitDates,
      verifiedIntervals: manualEv.verifiedIntervals || meta.verifiedIntervals,
    };

    const videoForCheck = {
      ...v,
      ...meta,
      broadcastStartAt: manualEv.broadcastStartAt || ev.broadcastStartAt || meta.broadcastStartAt || meta.actualStartTime || null,
    };
    const verdict = evaluateStrictBroadcastVerification(
      videoForCheck,
      broadcasts,
      ev,
    );

    let resolvedBroadcast = verdict.broadcastId
      ? broadcasts.find((b) => b.id === verdict.broadcastId)
      : null;
    let resolvedStatus = verdict.matchStatus;
    let resolvedRelation = verdict.relation;
    let resolvedProof = verdict.proof;
    let resolvedReason = verdict.reason;
    const resolvedDates = [];
    const isFullReplay = v.videoKind === 'youtube_full_replay' || v.videoKind === 'full_replay';

    if (isFullReplay && isOffStreamReplayTitle(v.title)) {
      resolvedStatus = 'unmatched';
      resolvedRelation = 'upload';
      resolvedBroadcast = null;
      resolvedProof = null;
      resolvedReason = 'offstream_replay';
    } else if (resolvedStatus === 'verified' && resolvedBroadcast) {
      if (withinWindow(resolvedBroadcast.broadcastDate)) {
        resolvedDates.push(resolvedBroadcast.broadcastDate);
      } else {
        resolvedStatus = 'unverified_candidate';
        resolvedRelation = 'upload';
        resolvedBroadcast = null;
        resolvedProof = null;
      }
    } else if (!resolvedBroadcast && ev.explicitDates?.length >= 1) {
      const vDur = Number(meta.durationSeconds || 0);
      const hasPartMarker = /(?:^|[\s([【_])(?:[1-9]\s*부|상편|하편|전편|후편|part\s*\d+|ep\.?\s*\d+)(?:$|[\s)\]】_])/i.test(String(v.title || ''));
      const spanOf = (b) => {
        const sDate = toKstDate(b.startAt) || b.broadcastDate;
        const eDate = toKstDate(b.endAt || b.startAt) || sDate;
        return sDate && eDate && eDate >= sDate ? { start: sDate, end: eDate } : { start: b.broadcastDate, end: b.broadcastDate };
      };
      const passesReplayLengthGuard = (b) => {
        if (!isFullReplay) return true;
        const span = spanOf(b);
        if (span.end > span.start || hasPartMarker) return true;
        const s = Date.parse(b.startAt);
        const e = Date.parse(b.endAt);
        const bDur = (Number.isFinite(s) && Number.isFinite(e) && e > s) ? Math.round((e - s) / 1000) : 0;
        if (bDur < 28800) return true;
        return vDur > 0 && (Math.min(vDur, bDur) / Math.max(vDur, bDur)) >= 0.55;
      };
      // Check multi-date explicit matches & multi-day spans where each date resolves to one unambiguous main broadcast (>=30m).
      for (const dt of ev.explicitDates) {
        if (!withinWindow(dt)) continue;
        const dayMatches = broadcasts.filter((b) => {
          const span = spanOf(b);
          return (b.broadcastDate === dt || (span.start && span.end && dt >= span.start && dt <= span.end)) && passesReplayLengthGuard(b);
        });
        if (dayMatches.length === 1) {
          if (!resolvedDates.includes(dayMatches[0].broadcastDate)) resolvedDates.push(dayMatches[0].broadcastDate);
          if (!resolvedBroadcast) resolvedBroadcast = dayMatches[0];
        } else if (dayMatches.length > 1) {
          const major = dayMatches.filter((b) => {
            const s = Date.parse(b.startAt);
            const e = Date.parse(b.endAt);
            return Number.isFinite(s) && Number.isFinite(e) && (e - s) >= 1800_000;
          });
          if (major.length === 1) {
            if (!resolvedDates.includes(major[0].broadcastDate)) resolvedDates.push(major[0].broadcastDate);
            if (!resolvedBroadcast) resolvedBroadcast = major[0];
          }
        }
      }
      if (resolvedDates.length > 0) {
        resolvedStatus = 'verified';
        resolvedRelation = isFullReplay ? 'broadcast_replay' : 'broadcast_edit';
        resolvedProof = resolvedDates.length > 1 ? 'explicit_multi_dates' : 'explicit_stated_date';
      }
    } else if (isFullReplay && !resolvedBroadcast && (!ev.explicitDates || ev.explicitDates.length === 0)) {
      const paired = pairReplayToBroadcast({
        videoId: v.videoId,
        title: v.title || '',
        publishedOn: pubOnForWindow,
        publishedAt: meta.publishedAt || null,
        startAt: meta.broadcastStartAt || meta.actualStartTime || null,
        durationSeconds: Number(meta.durationSeconds || 0),
      }, broadcasts);
      if (paired?.broadcast?.date && withinWindow(paired.broadcast.date)) {
        resolvedBroadcast = paired.broadcast;
        resolvedDates.push(paired.broadcast.date);
        resolvedStatus = 'verified';
        resolvedRelation = 'broadcast_replay';
        resolvedProof = 'topic_duration_replay_pair';
      }
    }

    // Hold >=180d delayed uploads matching only via title text unless verified by VTT intervals, official source link, or LLM assist.
    const isTextOnlyEdit = !isFullReplay
      && v.videoKind === 'youtube_edit'
      && !hasInterval
      && !ev.officialSourceLinkVodId
      && !ev.verifiedIntervals?.length
      && meta.matchProof !== 'llm_assist_high';
    if (resolvedStatus === 'verified' && isTextOnlyEdit && resolvedDates.some((d) => {
      const cMs = Date.parse(`${d}T00:00:00Z`);
      return Number.isFinite(pubMsForWindow) && Number.isFinite(cMs) && Math.round((pubMsForWindow - cMs) / DAY_MS) >= 180;
    })) {
      resolvedStatus = 'unverified_candidate';
      resolvedRelation = 'upload';
      resolvedBroadcast = null;
      resolvedDates.length = 0;
      resolvedProof = null;
      resolvedReason = 'delayed_upload_180d';
    }

    const isShort = v.videoKind === 'youtube_short'
      || Boolean(meta.isShort)
      || /\/shorts\//i.test(String(meta.url || ''));
    const verifiedDate = (!isShort && resolvedDates[0]) ? resolvedDates[0] : '';
    const dbMatchStatus = (!isShort && resolvedStatus === 'verified') ? 'verified' : 'unmatched';
    const nextMeta = {
      ...meta,
      matchStatus: dbMatchStatus,
      ...(!isShort && resolvedStatus === 'verified' && verifiedDate ? { verifiedBroadcastDate: verifiedDate } : {}),
      ...(!isShort && resolvedStatus === 'verified' && resolvedDates.length > 1 ? { verifiedBroadcastDates: resolvedDates } : {}),
    };

    await runTx(async () => {
      await store.DB.prepare(
        `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = ? AND video_id = ?`
      ).bind(dbMatchStatus, JSON.stringify(nextMeta), v.platform, v.videoId).run();

      if (!isShort && resolvedStatus === 'verified' && resolvedDates.length > 0) {
        const relation = isFullReplay
          ? 'broadcast_replay'
          : (resolvedRelation || 'broadcast_edit');
        for (const dStr of resolvedDates) {
          await store.DB.prepare(`
            INSERT INTO dayline_archive_relations
              (platform, video_id, local_date, relation, source_url, evidence)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET
              evidence = excluded.evidence
          `).bind(
            v.platform,
            v.videoId,
            dStr,
            relation,
            String(meta.url || `https://www.youtube.com/watch?v=${v.videoId}`),
            `strict_vodmatch_lite:${resolvedProof}`,
          ).run();
        }
      }
    });

    if (!isShort && resolvedStatus === 'verified' && resolvedDates.length > 0) {
      verified.push({ videoKey, broadcastDate: verifiedDate, broadcastDates: resolvedDates, proof: resolvedProof });
    } else if (resolvedStatus === 'unmatched' && resolvedReason === 'offstream_replay') {
      unmatched.push({ videoKey, reason: resolvedReason });
    } else if (resolvedStatus === 'unverified_candidate' || verdict.matchStatus === 'unverified_candidate' || verdict.matchStatus === 'candidate') {
      candidates.push({ videoKey, reason: resolvedReason });
    } else {
      unmatched.push({ videoKey, reason: resolvedReason });
    }
  }

  return {
    verifiedCount: verified.length,
    candidateCount: candidates.length,
    unmatchedCount: unmatched.length,
    verified,
    candidates,
    unmatched,
    retentionCutoffMs: nowMs - THIRTY_DAYS_MS,
  };
}

export async function computeAndSaveQuantitativeCurations(store, {
  channelId = 'streamer',
  nowMs = Date.now(),
  workspaceDir = '',
  rootDir = undefined,
  scoringProfile = null,
} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  const engine = await loadSharedEngine(rootDir);
  const {
    computeConcaveAnnualKeyBudget,
    normalizeScoringProfile,
    scoreAdaptiveMetricCohort,
    scoreBroadcastOpenTailCohort,
    scoreEditOpenTailCohort,
  } = engine.adaptiveScoring;
  const { detectTextCategories, extractTimestampChapterCategories, canonicalCategory } = engine.categoryAliases || {};
  let loadedProfile = scoringProfile;
  if (!loadedProfile && workspaceDir) {
    const profilePath = join(resolveWorkspacePaths(workspaceDir).channelPackDir, 'scoring-profile.json');
    if (existsSync(profilePath)) {
      try { loadedProfile = JSON.parse(await readFile(profilePath, 'utf8')); } catch { loadedProfile = null; }
    }
  }
  const activeProfile = normalizeScoringProfile(loadedProfile);

  const { results: records } = await store.DB.prepare(
    `SELECT source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
            details_json AS detailsJson, title, category
     FROM broadcast_records
     WHERE ended_ms <= ? AND COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1
     ORDER BY start_at ASC`
  ).bind(nowMs).all();

  if (!records?.length) return { evaluated: 0, keyCount: 0, preservedLocked: 0 };

  const { results: chzzkObs } = await store.DB.prepare(`
    SELECT o.video_id, o.view_count, o.observed_at
    FROM (
      SELECT video_id, view_count, observed_at,
        ROW_NUMBER() OVER (PARTITION BY platform, video_id ORDER BY (CASE WHEN COALESCE(view_count, 0) > 0 THEN 1 ELSE 0 END) DESC, observed_at DESC) AS rn
      FROM dayline_video_observations WHERE platform = 'chzzk'
    ) o WHERE o.rn = 1
  `).all();
  const chzzkObsByNo = new Map(
    (chzzkObs || []).map((r) => [
      String(r.video_id),
      {
        views: Number.isFinite(Number(r.view_count)) ? Number(r.view_count) : null,
        observedAt: r.observed_at || null,
      },
    ]),
  );

  const { results: ytObs } = await store.DB.prepare(`
    SELECT o.video_id, o.view_count, o.like_count, o.observed_at
    FROM (
      SELECT video_id, view_count, like_count, observed_at,
        ROW_NUMBER() OVER (PARTITION BY platform, video_id ORDER BY (CASE WHEN COALESCE(view_count, 0) > 0 THEN 1 ELSE 0 END) DESC, observed_at DESC) AS rn
      FROM dayline_video_observations WHERE platform = 'youtube'
    ) o WHERE o.rn = 1
  `).all();
  const ytObsById = new Map(
    (ytObs || []).map((r) => [
      String(r.video_id),
      {
        views: Number.isFinite(Number(r.view_count)) ? Number(r.view_count) : null,
        likes: Number.isFinite(Number(r.like_count)) ? Number(r.like_count) : null,
        observedAt: r.observed_at || null,
      },
    ]),
  );

  const { results: verifiedYtRels } = await store.DB.prepare(`
    SELECT r.local_date, r.relation, v.video_id, v.video_kind, v.match_status, v.published_on, v.metadata_json
    FROM dayline_archive_relations r
    JOIN dayline_archive_videos v ON v.platform = r.platform AND v.video_id = r.video_id
    WHERE r.platform = 'youtube'
      AND r.relation IN ('broadcast_edit', 'broadcast_replay')
      AND COALESCE(v.playback_status, '') <> 'withdrawn'
      AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1
  `).all();
  const { results: ytEditRows } = await store.DB.prepare(`
    SELECT video_id, title, published_on, metadata_json, match_status, playback_status
    FROM dayline_archive_videos
    WHERE platform = 'youtube'
      AND COALESCE(video_kind, 'youtube_edit') = 'youtube_edit'
      AND COALESCE(match_status, '') <> 'held'
      AND COALESCE(playback_status, '') <> 'withdrawn'
      AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
  `).all();
  let vodmatchIvRows = [];
  try {
    const ivRes = await store.DB.prepare(`
      SELECT edit_video_id, broadcast_id, source_start_sec, source_end_sec
      FROM dayline_vodmatch_intervals
      WHERE COALESCE(status, 'verified') = 'verified'
    `).all();
    vodmatchIvRows = ivRes?.results || [];
  } catch {
    vodmatchIvRows = [];
  }
  const ivByVideo = new Map();
  for (const iv of vodmatchIvRows || []) {
    if (!iv?.edit_video_id) continue;
    const list = ivByVideo.get(iv.edit_video_id) || [];
    list.push({
      broadcastId: iv.broadcast_id || null,
      sourceStart: Number(iv.source_start_sec) || 0,
      sourceEnd: Number(iv.source_end_sec) || 0,
    });
    ivByVideo.set(iv.edit_video_id, list);
  }
  const verifiedEditsByDate = new Map();
  const editRowsByDate = new Map();
  const replayDatesByVideoId = new Map();
  const replaysByDate = new Map();
  const ytEditMap = new Map();
  for (const row of ytEditRows || []) {
    let meta = {};
    try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
    const obs = ytObsById.get(row.video_id) || null;
    ytEditMap.set(row.video_id, {
      videoId: row.video_id,
      title: row.title || '',
      description: meta.description || '',
      ownCategories: Array.isArray(meta.ownCategories) ? meta.ownCategories : (Array.isArray(meta.categories) ? meta.categories : []),
      publishedAt: meta.publishedAt || null,
      publishedOn: row.published_on || meta.publishedOn || null,
      videoKind: 'youtube_edit',
      matchStatus: row.match_status || 'unmatched',
      playbackStatus: row.playback_status || 'playable',
      verifiedIntervals: ivByVideo.get(row.video_id) || [],
      metrics: obs ? {
        ...(obs.views != null ? { views: { value: obs.views, observedAt: obs.observedAt } } : {}),
        ...(obs.likes != null ? { likes: { value: obs.likes, observedAt: obs.observedAt } } : {}),
      } : {},
    });
  }
  for (const rel of verifiedYtRels || []) {
    if (rel.relation === 'broadcast_edit' && ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'].includes(rel.match_status)) {
      verifiedEditsByDate.set(rel.local_date, (verifiedEditsByDate.get(rel.local_date) || 0) + 1);
      const editObj = ytEditMap.get(rel.video_id);
      if (editObj) {
        const list = editRowsByDate.get(rel.local_date) || [];
        list.push(editObj);
        editRowsByDate.set(rel.local_date, list);
      }
    } else if (rel.relation === 'broadcast_replay' && rel.video_kind === 'youtube_full_replay') {
      let meta = {};
      try { meta = JSON.parse(rel.metadata_json || '{}'); } catch { meta = {}; }
      const entry = {
        videoId: rel.video_id,
        date: rel.local_date,
        publishedAt: meta.publishedAt || null,
        publishedOn: rel.published_on || meta.publishedOn || null,
        obs: ytObsById.get(rel.video_id) || null,
      };
      if (!replayDatesByVideoId.has(rel.video_id)) replayDatesByVideoId.set(rel.video_id, new Set());
      replayDatesByVideoId.get(rel.video_id).add(rel.local_date);
      if (!replaysByDate.has(rel.local_date)) replaysByDate.set(rel.local_date, []);
      replaysByDate.get(rel.local_date).push(entry);
    }
  }

  const { results: existingCurations } = await store.DB.prepare(
    `SELECT broadcast_key, curation_source, manager_locked, withdrawn, scenes_json, game_chapters_json,
            score_snapshot_json, display_title, what_happened, why_watch, role_label, is_key
     FROM dayline_curations`
  ).all();
  const curMap = new Map((existingCurations || []).map((r) => [r.broadcast_key, r]));

  const dateBroadcastCounts = new Map();
  for (const r of records) {
    const startMs = Date.parse(r.startAt);
    const endMs = Date.parse(r.endAt);
    const dur = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? (endMs - startMs) / 1000 : 0;
    if (dur >= 900) {
      dateBroadcastCounts.set(r.date, (dateBroadcastCounts.get(r.date) || 0) + 1);
    }
  }

  const items = [];
  for (const r of records) {
    let details = {};
    try { details = JSON.parse(r.detailsJson || '{}'); } catch { details = {}; }
    const vodId = String(details.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.id)) ? r.id : '') || '');
    const key = vodId ? `chzzk:${vodId}` : `record:${r.source}:${r.id}`;
    const existing = curMap.get(key) || curMap.get(`record:${r.source}:${r.id}`);
    if (details?.withdrawn === true || existing?.withdrawn === 1) continue;
    const startMs = Date.parse(r.startAt);
    const endMs = Date.parse(r.endAt);
    const durationSec = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.round((endMs - startMs) / 1000)
      : 0;
    const chzzkObsEntry = vodId && chzzkObsByNo.has(vodId) ? chzzkObsByNo.get(vodId) : null;
    const chzzkViews = chzzkObsEntry ? chzzkObsEntry.views : null;
    const chzzkObservedAt = chzzkObsEntry ? chzzkObsEntry.observedAt : null;

    // Single-broadcast attributed YouTube full replay (zero sharing across multi-broadcast days)
    const dayReplays = (dateBroadcastCounts.get(r.date) || 0) === 1
      ? (replaysByDate.get(r.date) || []).filter((rp) => (replayDatesByVideoId.get(rp.videoId)?.size || 0) === 1)
      : [];
    const primaryYtReplay = dayReplays.find((rp) => rp.obs && Number.isFinite(rp.obs.views)) || null;
    const ytReplayViews = primaryYtReplay?.obs?.views ?? null;
    const ytReplayLikes = primaryYtReplay?.obs?.likes ?? null;

    const peakRaw = details.metrics?.peakViewers?.value ?? details.peakViewers;
    const chatRaw = details.metrics?.chatPeak?.value ?? details.chatPeak;
    const peakVal = peakRaw != null && Number.isFinite(Number(peakRaw)) ? Number(peakRaw) : null;
    const chatVal = chatRaw != null && Number.isFinite(Number(chatRaw)) ? Number(chatRaw) : null;

    const editCount = verifiedEditsByDate.get(r.date) || 0;
    const dayEdits = editRowsByDate.get(r.date) || [];
    const multiDate = (dateBroadcastCounts.get(r.date) || 0) > 1;
    const linkedEdits = dayEdits.map((ed) => ({
      ...ed,
      attribution: multiDate ? 'same-day-unattributed' : 'single-broadcast-verified',
      attributionTier: multiDate ? 'same_day_shared' : 'single_broadcast_primary',
    }));
    let scenes = [];
    try { scenes = JSON.parse(existing?.scenes_json || '[]'); } catch { scenes = []; }
    const hasApprovedLokiScenes = Array.isArray(scenes) && scenes.some((s) => s?.approvalStatus === 'approved');
    const eligible = durationSec >= 900 || editCount > 0 || hasApprovedLokiScenes || Number.isFinite(ytReplayViews);
    let gameChapters = [];
    try { gameChapters = JSON.parse(existing?.game_chapters_json || '[]'); } catch { gameChapters = []; }
    const categories = [];
    const pushCategory = (rawCat) => {
      const s = String(rawCat || '').trim();
      if (!s) return;
      const canon = canonicalCategory ? canonicalCategory(s) : s;
      if (canon && !categories.includes(canon)) categories.push(canon);
    };
    if (r.category) pushCategory(r.category);
    for (const c of (Array.isArray(details.categories) ? details.categories : [])) pushCategory(c);
    for (const ch of (Array.isArray(gameChapters) ? gameChapters : [])) {
      pushCategory(typeof ch === 'string' ? ch : (ch?.category || ch?.game || ''));
    }
    for (const ed of dayEdits) {
      for (const c of (Array.isArray(ed.ownCategories) ? ed.ownCategories : [])) {
        if (c !== 'talk' && c !== '종합 게임') pushCategory(c);
      }
      if (detectTextCategories) {
        for (const c of detectTextCategories(ed.title || '')) {
          if (c !== 'talk' && c !== '종합 게임') pushCategory(c);
        }
      }
      if (extractTimestampChapterCategories && ed.description) {
        for (const c of extractTimestampChapterCategories(ed.description)) {
          if (c !== 'talk' && c !== '종합 게임') pushCategory(c);
        }
      }
    }
    const contentChanges = Array.isArray(details.changes) ? details.changes : [];
    const ytReplayObjs = dayReplays.map((rp) => ({
      videoId: rp.videoId,
      matchStatus: 'verified',
      broadcastDates: [...(replayDatesByVideoId.get(rp.videoId) || [r.date])],
      publishedAt: rp.publishedAt || null,
      publishedOn: rp.publishedOn || r.date,
      metrics: rp.obs?.views != null ? { views: { value: rp.obs.views, observedAt: rp.obs.observedAt } } : {},
    }));
    items.push({
      id: key,
      key,
      vodId,
      date: r.date,
      startAt: r.startAt || null,
      endAt: r.endAt || null,
      title: r.title,
      categories,
      contentChanges,
      durationSeconds: durationSec,
      durationSec,
      chzzkViews,
      chzzkObservedAt,
      primaryYtReplay,
      ytReplayViews,
      ytReplayLikes,
      peakVal,
      chatVal,
      editCount,
      hasApprovedLokiScenes,
      curationSource: existing?.curation_source || '',
      role: existing?.role_label || '',
      isKey: existing?.is_key === 1,
      recordManagerLocked: details?.managerLocked === true,
      eligible,
      existing,
      metrics: {
        ...(chzzkViews != null ? { vodViews: { value: chzzkViews, observedAt: chzzkObservedAt }, chzzkVodViews: { value: chzzkViews, observedAt: chzzkObservedAt } } : {}),
        ...(peakVal != null ? { peakViewers: { value: peakVal } } : {}),
        ...(chatVal != null ? { chatPeak: { value: chatVal } } : {}),
      },
      links: {
        ...(vodId ? { vod: { matchStatus: 'verified', playbackStatus: 'playable' } } : {}),
        edits: linkedEdits,
        youtubeReplays: ytReplayObjs,
      },
    });
  }

  const eligibleItems = items.filter((it) => it.eligible);
  const allEditList = [...ytEditMap.values()];
  const editViewMat = scoreAdaptiveMetricCohort(
    allEditList.filter((ed) => ed.metrics?.views?.value != null).map((ed) => ({
      key: ed.videoId,
      value: ed.metrics.views.value,
      publishedAt: ed.publishedAt,
      publishedOn: ed.publishedOn,
      observedAt: ed.metrics.views.observedAt,
    })),
    { tauHours: activeProfile.tauHours, profile: activeProfile, nowMs },
  );
  const editLikeMat = scoreAdaptiveMetricCohort(
    allEditList.filter((ed) => ed.metrics?.likes?.value != null).map((ed) => ({
      key: ed.videoId,
      value: ed.metrics.likes.value,
      publishedAt: ed.publishedAt,
      publishedOn: ed.publishedOn,
      observedAt: ed.metrics.likes.observedAt,
    })),
    { tauHours: activeProfile.tauHours, profile: activeProfile, nowMs },
  );
  for (const ed of allEditList) {
    const mv = editViewMat.matureValues.get(ed.videoId);
    const ml = editLikeMat.matureValues.get(ed.videoId);
    if (ed.metrics?.views && Number.isFinite(mv)) ed.metrics.views.matureValue = mv;
    if (ed.metrics?.likes && Number.isFinite(ml)) ed.metrics.likes.matureValue = ml;
  }
  const editOt = scoreEditOpenTailCohort(allEditList, {
    replayPoolCount: eligibleItems.length,
    scoringProfile: activeProfile,
  });

  const viewCohort = scoreAdaptiveMetricCohort(
    eligibleItems
      .filter((it) => Number.isFinite(it.chzzkViews))
      .map((it) => ({
        key: it.key,
        value: it.chzzkViews,
        publishedAt: it.endAt || it.startAt,
        publishedOn: it.date,
        observedAt: it.chzzkObservedAt,
      })),
    { tauHours: activeProfile.vodTauHours, profile: activeProfile, nowMs, priorKOverride: activeProfile.vodPriorK },
  );
  const ytRepViewCohort = scoreAdaptiveMetricCohort(
    eligibleItems
      .filter((it) => Number.isFinite(it.ytReplayViews))
      .map((it) => ({
        key: it.key,
        value: it.ytReplayViews,
        publishedAt: it.primaryYtReplay?.publishedAt || it.endAt || it.startAt,
        publishedOn: it.primaryYtReplay?.publishedOn || it.date,
        observedAt: it.primaryYtReplay?.obs?.observedAt || null,
      })),
    { tauHours: activeProfile.vodTauHours, profile: activeProfile, nowMs, priorKOverride: activeProfile.vodPriorK },
  );
  for (const it of eligibleItems) {
    const chzMat = viewCohort.matureValues.get(it.key);
    const ytMat = ytRepViewCohort.matureValues.get(it.key);
    if (Number.isFinite(chzMat)) {
      if (it.metrics.vodViews) it.metrics.vodViews.matureValue = chzMat;
      if (it.metrics.chzzkVodViews) it.metrics.chzzkVodViews.matureValue = chzMat;
    }
    if (Number.isFinite(ytMat) && it.links.youtubeReplays[0]?.metrics?.views) {
      it.links.youtubeReplays[0].metrics.views.matureValue = ytMat;
    }
    it.chzzkMatureViews = chzMat ?? null;
    it.ytReplayMatureViews = ytMat ?? null;
  }
  // Resolve channel-pack + SQLite watchparty signals so spectating relays do not occupy core key quota
  let loadedTax = null;
  let loadedCuration = null;
  if (workspaceDir) {
    const cpDir = resolveWorkspacePaths(workspaceDir).channelPackDir;
    try { loadedTax = JSON.parse(await readFile(join(cpDir, 'taxonomy.json'), 'utf8')); } catch { loadedTax = null; }
    try { loadedCuration = JSON.parse(await readFile(join(cpDir, 'curation-overrides.json'), 'utf8')); } catch { loadedCuration = null; }
  }
  const wpActivityIds = new Set(Array.isArray(loadedTax?.watchpartyActivityIds) ? loadedTax.watchpartyActivityIds : []);
  const wpExcludeActs = new Set(Array.isArray(loadedTax?.watchpartyExcludeActivityIds) ? loadedTax.watchpartyExcludeActivityIds : []);
  const wpCats = new Set(Array.isArray(loadedTax?.watchpartyCategories) ? loadedTax.watchpartyCategories : []);
  const wpRegexes = (Array.isArray(loadedTax?.watchpartyTitlePatterns) ? loadedTax.watchpartyTitlePatterns : [])
    .map((p) => { try { return p ? new RegExp(p, 'i') : null; } catch { return null; } })
    .filter(Boolean);
  const wpVodIds = new Set((loadedCuration?.watchpartyVodIds || []).map((v) => String(v || '').trim()).filter(Boolean));
  const origOverrideVodIds = new Set((loadedCuration?.originalOverrideVodIds || []).map((v) => String(v || '').trim()).filter(Boolean));
  const landmarkVodIds = new Set((loadedCuration?.timelineLandmarkVodIds || []).map((v) => String(v || '').trim()).filter(Boolean));

  const spectatingKeys = new Set();
  const actByBroadcastKey = new Map();
  try {
    const { results: actRows } = await store.DB.prepare(
      `SELECT activity_id, source_ids_json FROM dayline_activities WHERE withdrawn = 0`
    ).all();
    for (const ar of actRows || []) {
      let sIds = [];
      try { sIds = JSON.parse(ar.source_ids_json || '[]'); } catch { sIds = []; }
      if (sIds.includes('watchparty')) wpActivityIds.add(ar.activity_id);
    }
    const { results: memRows } = await store.DB.prepare(
      `SELECT activity_id, broadcast_key, participation_role FROM dayline_activity_memberships`
    ).all();
    for (const mr of memRows || []) {
      if (!mr?.broadcast_key) continue;
      if (!actByBroadcastKey.has(mr.broadcast_key)) actByBroadcastKey.set(mr.broadcast_key, []);
      actByBroadcastKey.get(mr.broadcast_key).push(mr.activity_id);
      if (mr.participation_role === 'spectating') spectatingKeys.add(mr.broadcast_key);
    }
  } catch {
    // Graceful no-op when activity tables are absent in minimal fixtures
  }
  for (const it of eligibleItems) {
    const vodId = String(it.vodId || '').trim();
    if (vodId && landmarkVodIds.has(vodId)) it.isLandmark = true;
    const roleStr = String(it.existing?.role_label || '').trim();
    const isSpecRole = /^(?:spectating|.*(?:입중계|같이\s*보기|관전|응원방).*)$/i.test(roleStr);
    const bActIds = actByBroadcastKey.get(it.key) || [];
    const itCats = Array.isArray(it.categories) ? it.categories : [];
    const primaryCat = itCats.find((c) => c && c !== 'talk' && c !== '종합 게임') || String(itCats[0] || it.category || '').trim();
    if (vodId && origOverrideVodIds.has(vodId)) it.isWatchparty = false;
    else if (vodId && wpVodIds.has(vodId)) it.isWatchparty = true;
    else if (isSpecRole || spectatingKeys.has(it.key)) it.isWatchparty = true;
    else if (bActIds.some((aid) => wpExcludeActs.has(aid))) it.isWatchparty = false;
    else if (bActIds.some((aid) => wpActivityIds.has(aid))) it.isWatchparty = true;
    else if (primaryCat && wpCats.has(primaryCat)) it.isWatchparty = true;
    else if (wpRegexes.some((re) => re.test(`${it.title || ''} ${it.existing?.display_title || ''}`))) it.isWatchparty = true;
  }

  const broadcastOt = scoreBroadcastOpenTailCohort(eligibleItems, {
    editResults: editOt.results,
    totalEditCount: allEditList.length,
    scoringProfile: activeProfile,
  });

  for (const it of items) {
    if (!it.eligible) {
      it.score = 0;
      it.chzzkMatureViews = null;
      it.ytReplayMatureViews = null;
      it.components = { zVod: null, zLive: null, zCore: null, bonusZ: 0, verifiedEdits: it.editCount };
      continue;
    }
    const ot = broadcastOt.results.get(it);
    it.score = ot ? ot.score : 0;
    it.isWatchpartyDamped = Boolean(ot?.isWatchpartyDamped);
    it.components = {
      chzzkViews: it.chzzkViews,
      chzzkMatureViews: it.chzzkMatureViews,
      ytReplayViews: it.ytReplayViews,
      ytReplayMatureViews: it.ytReplayMatureViews,
      peakViewers: it.peakVal,
      chatPeak: it.chatVal,
      zVod: ot?.zVod ?? null,
      zLive: ot?.zLive ?? null,
      zCore: ot?.zCore ?? null,
      bonusZ: ot?.bonusZ ?? 0,
      durationSeconds: it.durationSec,
      verifiedEdits: it.editCount,
    };
  }

  const rankedEligible = [...eligibleItems].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  const ytEditCount = allEditList.length;
  const annualBudget = broadcastOt.budget || computeConcaveAnnualKeyBudget(
    { editCount: ytEditCount, replayCount: rankedEligible.length },
    activeProfile,
  );
  const keyQuota = rankedEligible.length
    ? Math.max(1, Math.min(rankedEligible.length, annualBudget.replayTarget || 1))
    : 0;
  const topKeySet = new Set(
    rankedEligible
      .filter((it) => !it.isWatchpartyDamped || it.hasApprovedLokiScenes)
      .slice(0, keyQuota)
      .map((it) => it.key),
  );

  let preservedLocked = 0;
  let keyCount = 0;
  const cohortSize = eligibleItems.length;

  for (const it of items) {
    const ex = it.existing;
    let prevSnapshot = {};
    if (ex?.score_snapshot_json) {
      try { prevSnapshot = JSON.parse(ex.score_snapshot_json || '{}') || {}; } catch { prevSnapshot = {}; }
    }
    const prevMetrics = (prevSnapshot.metrics && typeof prevSnapshot.metrics === 'object') ? prevSnapshot.metrics : {};
    const livePeakMetric = (it.metrics?.peakViewers && Number.isFinite(Number(it.metrics.peakViewers.value)))
      ? {
          platform: 'CHZZK',
          provider: 'CHZZK Live',
          metricType: '최고 동시 시청자',
          unit: 'viewers',
          comparisonGroup: 'candidate-contract:peakViewers',
          coverage: {
            scope: 'provider_recorded_session',
            status: 'provider_completeness_unknown',
          },
          targetId: it.key,
          sourceId: 'chzzk-live-stats',
          sourceIds: ['chzzk-live-stats'],
          observedAt: it.endAt || it.startAt || nowIso,
          ...prevMetrics.peakViewers,
          value: it.metrics.peakViewers.value,
        }
      : null;
    const freshMetrics = {
      ...prevMetrics,
      ...(Number.isFinite(it.chzzkViews)
        ? {
            vodViews: {
              platform: 'CHZZK',
              provider: 'CHZZK',
              metricType: 'vod_views',
              unit: 'views',
              value: it.chzzkViews,
              ...(Number.isFinite(it.chzzkMatureViews) ? { matureValue: it.chzzkMatureViews } : {}),
              observedAt: it.chzzkObservedAt || nowIso,
              sourceId: it.vodId ? `chzzk-vod:${it.vodId}` : it.key,
            },
          }
        : {}),
      ...(livePeakMetric ? { peakViewers: livePeakMetric } : {}),
    };

    if ((ex && (ex.manager_locked === 1 || ex.curation_source === 'manager' || ex.curation_source === 'llm_blind')) || it.recordManagerLocked) {
      const preserveScore = (ex?.manager_locked === 1 || ex?.curation_source === 'manager' || it.recordManagerLocked) && prevSnapshot.value != null;
      const mergedLockedSnapshot = {
        ...prevSnapshot,
        value: preserveScore ? prevSnapshot.value : (Number.isFinite(it.score) ? it.score : prevSnapshot.value),
        cohortSize,
        comparisonGroup: prevSnapshot.comparisonGroup || 'channel_12m_quantitative',
        formulaVersion: 'cva-dayline-open-tail-v1',
        metrics: freshMetrics,
        components: it.components,
      };
      if (ex) {
        await store.DB.prepare(
          `UPDATE dayline_curations SET score_snapshot_json = ?, manager_locked = CASE WHEN ? = 1 THEN 1 ELSE manager_locked END, updated_at = ? WHERE broadcast_key = ?`,
        ).bind(JSON.stringify(mergedLockedSnapshot), it.recordManagerLocked ? 1 : 0, nowIso, it.key).run();
      } else {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_curations (broadcast_key, channel_id, is_key, curation_source, display_title, score_snapshot_json, manager_locked, withdrawn, updated_at)
           VALUES (?, ?, 0, 'manager', ?, ?, 1, 0, ?)`,
        ).bind(it.key, channelId, it.title || '', JSON.stringify(mergedLockedSnapshot), nowIso).run();
      }
      preservedLocked += 1;
      if (ex?.is_key === 1) keyCount += 1;
      continue;
    }
    const isKey = it.hasApprovedLokiScenes || (!it.isWatchpartyDamped && topKeySet.has(it.key));
    if (isKey) keyCount += 1;
    const scoreSnapshot = {
      ...prevSnapshot,
      value: it.score,
      cohortSize,
      comparisonGroup: 'channel_12m_quantitative',
      formulaVersion: 'cva-dayline-open-tail-v1',
      metrics: freshMetrics,
      components: it.components,
    };
    const nextSource = ex?.curation_source === 'hybrid' ? 'hybrid' : 'quantitative';
    await store.DB.prepare(`
      INSERT INTO dayline_curations
        (broadcast_key, channel_id, is_key, curation_source, display_title, score_snapshot_json, manager_locked, withdrawn, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)
      ON CONFLICT(broadcast_key) DO UPDATE SET
        channel_id = excluded.channel_id,
        is_key = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.is_key ELSE excluded.is_key END,
        curation_source = CASE
          WHEN dayline_curations.manager_locked = 1 OR dayline_curations.curation_source IN ('manager', 'llm_blind', 'hybrid')
            THEN dayline_curations.curation_source
          ELSE excluded.curation_source
        END,
        display_title = COALESCE(NULLIF(dayline_curations.display_title, ''), excluded.display_title),
        score_snapshot_json = excluded.score_snapshot_json,
        updated_at = excluded.updated_at
      WHERE dayline_curations.withdrawn = 0
    `).bind(
      it.key,
      channelId,
      isKey ? 1 : 0,
      nextSource,
      it.title || '',
      JSON.stringify(scoreSnapshot),
      nowIso,
    ).run();
  }

  return {
    evaluated: items.length,
    eligible: eligibleItems.length,
    keyCount,
    preservedLocked,
  };
}
