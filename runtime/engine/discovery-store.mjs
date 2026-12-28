import { CHANNEL, digest } from '../viewer/operations.js';

export const DISCOVERY_SCHEMA = 'dayline.discovery.v1';
export const DISCOVERY_REVIEW_SCHEMA = 'dayline.discovery-review.v1';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const invalid = field => { throw new Error('INVALID_DISCOVERY_' + field); };
const ALLOWED_SCENE_HOSTS = new Set(['chzzk.naver.com', 'www.youtube.com', 'youtube.com', 'youtu.be']);

function isValidVideoId(platform, value) {
  return (platform === 'youtube' ? /^[A-Za-z0-9_-]{11}$/ : /^[1-9]\d{0,19}$/).test(String(value || ''));
}

export function isAllowedPublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 2000) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
    if (!ALLOWED_SCENE_HOSTS.has(parsed.hostname)) return false;
    return !/(^|\/)api(\/|$)/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function text(value, limit, field, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
    invalid(field);
  }
  return value.trim();
}

function isoDate(value, field = 'DATE') {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) invalid(field);
  const at = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value) invalid(field);
  return value;
}

function isoTimestamp(value, field) {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    invalid(field);
  }
  return new Date(value).toISOString();
}

function safeIntOrNull(value, field) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) invalid(field);
  return value;
}

function safeNum(value, field) {
  if (!Number.isFinite(value) || value < 0) invalid(field);
  return Number(value);
}

export function normalizeDiscoveryBatch(input, now = Date.now()) {
  if (!input || input.schema !== DISCOVERY_SCHEMA || input.channelId !== CHANNEL) invalid('BATCH');
  const observations = Array.isArray(input.videoObservations) ? input.videoObservations : [];
  const intervals = Array.isArray(input.vodmatchIntervals) ? input.vodmatchIntervals : [];
  const activities = Array.isArray(input.activities) ? input.activities : [];
  const memberships = Array.isArray(input.activityMemberships) ? input.activityMemberships : [];
  const curations = Array.isArray(input.curations) ? input.curations : [];
  const reconciliations = Array.isArray(input.monthlyReconciliations) ? input.monthlyReconciliations : [];
  const total = observations.length + intervals.length + activities.length + memberships.length + curations.length + reconciliations.length;
  if (total === 0 || total > 120) invalid('BATCH_SIZE');

  const normObs = observations.map(row => {
    if (!row || !['youtube', 'chzzk'].includes(row.platform)) invalid('OBS_PLATFORM');
    const videoId = text(row.videoId, 32, 'OBS_VIDEO_ID');
    if (!isValidVideoId(row.platform, videoId)) invalid('OBS_VIDEO_ID');
    const observedAt = isoTimestamp(row.observedAt, 'OBS_OBSERVED_AT');
    if (Date.parse(observedAt) > now + 30_000) invalid('OBS_FUTURE');
    const sourceId = text(row.sourceId, 120, 'OBS_SOURCE_ID');
    const viewCount = safeIntOrNull(row.viewCount, 'OBS_VIEWS');
    const likeCount = row.platform === 'chzzk' ? null : safeIntOrNull(row.likeCount, 'OBS_LIKES');
    const commentCount = safeIntOrNull(row.commentCount, 'OBS_COMMENTS');
    const mostReplayed = row.mostReplayed == null ? null : row.mostReplayed;
    if (mostReplayed !== null && !Array.isArray(mostReplayed)) invalid('OBS_REPLAYED');
    const rawSha256 = row.rawSha256 ? text(row.rawSha256, 64, 'OBS_SHA') : '';
    return { platform: row.platform, videoId, observedAt, sourceId, viewCount, likeCount, commentCount, mostReplayed, rawSha256 };
  });

  const normIntervals = intervals.map(row => {
    if (!row) invalid('INTERVAL');
    const intervalId = text(row.intervalId, 120, 'INTERVAL_ID');
    if (row.editPlatform !== 'youtube' || !['chzzk', 'youtube'].includes(row.sourcePlatform)) invalid('INTERVAL_PLATFORM');
    const editVideoId = text(row.editVideoId, 32, 'INTERVAL_EDIT_ID');
    const sourceVideoId = text(row.sourceVideoId, 32, 'INTERVAL_SOURCE_ID');
    if (!isValidVideoId('youtube', editVideoId)) invalid('INTERVAL_EDIT_ID');
    if (!isValidVideoId(row.sourcePlatform, sourceVideoId)) invalid('INTERVAL_SOURCE_ID');
    const broadcastId = row.broadcastId == null ? null : text(row.broadcastId, 160, 'INTERVAL_BROADCAST_ID');
    const sourceId = text(row.sourceId, 120, 'INTERVAL_SOURCE_ID');
    const referenceAssetId = text(row.referenceAssetId || '', 120, 'INTERVAL_ASSET_ID', { allowEmpty: true });
    const editStartSec = safeNum(row.editStartSec, 'INTERVAL_EDIT_START');
    const editEndSec = safeNum(row.editEndSec, 'INTERVAL_EDIT_END');
    const sourceStartSec = safeNum(row.sourceStartSec, 'INTERVAL_SRC_START');
    const sourceEndSec = safeNum(row.sourceEndSec, 'INTERVAL_SRC_END');
    if (editEndSec <= editStartSec || sourceEndSec <= sourceStartSec) invalid('INTERVAL_RANGE');
    const attributionTier = text(row.attributionTier, 60, 'INTERVAL_TIER');
    if (!['single_broadcast_primary', 'multi_broadcast_segments', 'partial_interval_only', 'held_media_mismatch'].includes(attributionTier)) invalid('INTERVAL_TIER');
    const assemblyJobId = text(row.assemblyJobId || '', 120, 'INTERVAL_JOB', { allowEmpty: true });
    const assemblyRevision = text(row.assemblyRevision, 128, 'INTERVAL_REVISION');
    const mediaSignature = text(row.mediaSignature || '', 128, 'INTERVAL_SIGNATURE', { allowEmpty: true });
    const status = text(row.status || 'verified', 32, 'INTERVAL_STATUS');
    if (!['verified', 'held', 'withdrawn'].includes(status)) invalid('INTERVAL_STATUS');
    if (attributionTier === 'held_media_mismatch' && status === 'verified') invalid('INTERVAL_HELD_VERIFIED');
    const updatedAt = isoTimestamp(row.updatedAt, 'INTERVAL_UPDATED_AT');
    return {
      intervalId, editPlatform: 'youtube', editVideoId, sourcePlatform: row.sourcePlatform, sourceVideoId,
      broadcastId, sourceId, referenceAssetId, editStartSec, editEndSec, sourceStartSec, sourceEndSec,
      attributionTier, assemblyJobId, assemblyRevision, mediaSignature, status, updatedAt
    };
  });

  const normActivities = activities.map(row => {
    if (!row) invalid('ACTIVITY');
    const activityId = text(row.activityId, 80, 'ACTIVITY_ID');
    const title = text(row.title, 200, 'ACTIVITY_TITLE');
    const activityType = text(row.activityType, 32, 'ACTIVITY_TYPE');
    if (!['tournament', 'server', 'collab', 'event', 'story'].includes(activityType)) invalid('ACTIVITY_TYPE');
    const officialRanges = Array.isArray(row.officialRanges) ? row.officialRanges : invalid('ACTIVITY_RANGES');
    const aliases = Array.isArray(row.aliases) ? row.aliases.map(a => text(a, 120, 'ACTIVITY_ALIAS')) : [];
    const summary = text(row.summary || '', 500, 'ACTIVITY_SUMMARY', { allowEmpty: true });
    const sourceIds = Array.isArray(row.sourceIds) ? row.sourceIds.map(s => text(s, 120, 'ACTIVITY_SOURCE')) : [];
    const withdrawn = Boolean(row.withdrawn);
    const updatedAt = isoTimestamp(row.updatedAt, 'ACTIVITY_UPDATED_AT');
    return { activityId, channelId: CHANNEL, title, activityType, officialRanges, aliases, summary, sourceIds, withdrawn, updatedAt };
  });

  const normMemberships = memberships.map(row => {
    if (!row) invalid('MEMBERSHIP');
    const activityId = text(row.activityId, 80, 'MEMBERSHIP_ACTIVITY');
    const broadcastKey = text(row.broadcastKey, 160, 'MEMBERSHIP_BROADCAST');
    const localDate = isoDate(row.localDate, 'MEMBERSHIP_DATE');
    const participationRole = text(row.participationRole || 'actual_participation', 40, 'MEMBERSHIP_ROLE');
    if (!['actual_participation', 'practice', 'spectating', 'prep', 'recap', 'mention'].includes(participationRole)) invalid('MEMBERSHIP_ROLE');
    const isActualParticipation = Boolean(row.isActualParticipation);
    const evidence = text(row.evidence || '', 400, 'MEMBERSHIP_EVIDENCE', { allowEmpty: true });
    const sourceIds = Array.isArray(row.sourceIds) ? row.sourceIds.map(s => text(s, 120, 'MEMBERSHIP_SOURCE')) : [];
    const updatedAt = isoTimestamp(row.updatedAt, 'MEMBERSHIP_UPDATED_AT');
    return { activityId, broadcastKey, localDate, participationRole, isActualParticipation, evidence, sourceIds, updatedAt };
  });

  const normCurations = curations.map(row => {
    if (!row) invalid('CURATION');
    const broadcastKey = text(row.broadcastKey, 160, 'CURATION_KEY');
    const isKey = Boolean(row.isKey);
    const curationSource = text(row.curationSource || 'quantitative', 32, 'CURATION_SOURCE');
    if (!['quantitative', 'llm_blind', 'manager', 'hybrid'].includes(curationSource)) invalid('CURATION_SOURCE');
    const roleLabel = text(row.roleLabel || '', 120, 'CURATION_ROLE', { allowEmpty: true });
    const displayTitle = text(row.displayTitle || '', 300, 'CURATION_TITLE', { allowEmpty: true });
    const whatHappened = text(row.whatHappened || '', 1000, 'CURATION_WHAT', { allowEmpty: true });
    const whyWatch = text(row.whyWatch || '', 500, 'CURATION_WHY', { allowEmpty: true });
    const rawScenes = Array.isArray(row.scenes) ? row.scenes : [];
    if (rawScenes.length > 50) invalid('CURATION_SCENES');
    const scenes = rawScenes.map(scene => {
      if (!scene || typeof scene !== 'object' || Array.isArray(scene)) invalid('CURATION_SCENES');
      if (scene.url !== undefined && scene.url !== null && scene.url !== '' && !isAllowedPublicUrl(scene.url)) {
        invalid('CURATION_SCENE_URL');
      }
      if (scene.originalVodId !== undefined && scene.originalVodId !== null && scene.originalVodId !== '' && !isValidVideoId('chzzk', scene.originalVodId)) {
        invalid('CURATION_SCENE_VOD_ID');
      }
      return scene;
    });
    const gameChapters = Array.isArray(row.gameChapters) ? row.gameChapters : [];
    const scoreSnapshot = row.scoreSnapshot && typeof row.scoreSnapshot === 'object' ? row.scoreSnapshot : {};
    const llmProposal = row.llmProposal && typeof row.llmProposal === 'object' ? row.llmProposal : {};
    const managerLocked = Boolean(row.managerLocked);
    const managerOverride = Boolean(row.managerOverride);
    const withdrawn = Boolean(row.withdrawn);
    const updatedAt = isoTimestamp(row.updatedAt, 'CURATION_UPDATED_AT');
    return {
      broadcastKey, channelId: CHANNEL, isKey, curationSource, roleLabel, displayTitle,
      whatHappened, whyWatch, scenes, gameChapters, scoreSnapshot, llmProposal,
      managerLocked, managerOverride, withdrawn, updatedAt
    };
  });

  const normReconciliations = reconciliations.map(row => {
    if (!row) invalid('RECON');
    const periodEnd = isoDate(row.periodEnd, 'RECON_PERIOD_END');
    if (typeof row.month !== 'string' || !/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(row.month)) invalid('RECON_MONTH');
    const cursorComplete = Boolean(row.cursorComplete);
    const inventoryComplete = Boolean(row.inventoryComplete);
    const reconciliation = row.reconciliation && typeof row.reconciliation === 'object' ? row.reconciliation : invalid('RECON_BODY');
    const updatedAt = isoTimestamp(row.updatedAt, 'RECON_UPDATED_AT');
    return { channelId: CHANNEL, periodEnd, month: row.month, cursorComplete, inventoryComplete, reconciliation, updatedAt };
  });

  return {
    schema: DISCOVERY_SCHEMA,
    channelId: CHANNEL,
    videoObservations: normObs,
    vodmatchIntervals: normIntervals,
    activities: normActivities,
    activityMemberships: normMemberships,
    curations: normCurations,
    monthlyReconciliations: normReconciliations
  };
}

export async function runDiscoveryOperation(db, input, { action = 'discovery-preview', receipt = null, now = Date.now() } = {}) {
  if (!['discovery-preview', 'discovery-apply'].includes(action)) invalid('ACTION');
  const batch = normalizeDiscoveryBatch(input, now);
  const jobHash = await digest(batch);
  const state = await db.prepare('SELECT version FROM dayline_archive_state WHERE id=1').first();

  // Read existing curations to enforce manager_locked preservation unless managerOverride=true.
  const existingCurations = new Map();
  if (batch.curations.length) {
    const keys = JSON.stringify(batch.curations.map(c => c.broadcastKey));
    const rows = await db.prepare(`SELECT broadcast_key, is_key, curation_source, role_label, display_title, what_happened, why_watch, scenes_json, game_chapters_json, score_snapshot_json, llm_proposal_json, manager_locked, withdrawn, updated_at FROM dayline_curations WHERE broadcast_key IN (SELECT value FROM json_each(?))`).bind(keys).all();
    for (const row of rows.results) existingCurations.set(row.broadcast_key, row);
  }

  const effectiveCurations = batch.curations.map(next => {
    const prev = existingCurations.get(next.broadcastKey);
    const prevSnapshot = prev?.score_snapshot_json ? JSON.parse(prev.score_snapshot_json) : {};
    const nextSnapshot = (next.scoreSnapshot && typeof next.scoreSnapshot === 'object') ? next.scoreSnapshot : {};
    if (prev && prev.manager_locked === 1 && !next.managerOverride) {
      const mergedLockedSnapshot = { ...prevSnapshot };
      if (nextSnapshot.metrics && typeof nextSnapshot.metrics === 'object') {
        const prevMetrics = (prevSnapshot.metrics && typeof prevSnapshot.metrics === 'object') ? { ...prevSnapshot.metrics } : {};
        for (const metricKey of ['peakViewers', 'averageViewers']) {
          if (prevMetrics[metricKey]?.value == null && nextSnapshot.metrics[metricKey]?.value != null) {
            prevMetrics[metricKey] = nextSnapshot.metrics[metricKey];
          }
        }
        if (Object.keys(prevMetrics).length) mergedLockedSnapshot.metrics = prevMetrics;
      }
      return {
        ...next,
        isKey: Boolean(prev.is_key),
        curationSource: prev.curation_source,
        roleLabel: prev.role_label,
        displayTitle: prev.display_title,
        whatHappened: prev.what_happened,
        whyWatch: prev.why_watch,
        scenes: JSON.parse(prev.scenes_json || '[]'),
        gameChapters: JSON.parse(prev.game_chapters_json || '[]'),
        scoreSnapshot: mergedLockedSnapshot,
        llmProposal: JSON.parse(prev.llm_proposal_json || '{}'),
        managerLocked: true,
        withdrawn: Boolean(prev.withdrawn),
        updatedAt: prev.updated_at || next.updatedAt,
        preservedManagerLock: true
      };
    }
    const preservedScenes = (next.clearScenes !== true && (!Array.isArray(next.scenes) || next.scenes.length === 0) && prev?.scenes_json && prev.scenes_json !== '[]')
      ? JSON.parse(prev.scenes_json)
      : next.scenes;
    const preservedGameChapters = (next.clearGameChapters !== true && (!Array.isArray(next.gameChapters) || next.gameChapters.length === 0) && prev?.game_chapters_json && prev.game_chapters_json !== '[]')
      ? JSON.parse(prev.game_chapters_json)
      : next.gameChapters;
    let mergedScoreSnapshot = nextSnapshot;
    if (next.clearScoreSnapshot !== true && prevSnapshot && Object.keys(prevSnapshot).length) {
      const hasPrevMetrics = prevSnapshot.metrics && typeof prevSnapshot.metrics === 'object' && Object.keys(prevSnapshot.metrics).length;
      const hasNextMetrics = nextSnapshot.metrics && typeof nextSnapshot.metrics === 'object' && Object.keys(nextSnapshot.metrics).length;
      mergedScoreSnapshot = {
        ...prevSnapshot,
        ...nextSnapshot,
        ...((hasPrevMetrics || hasNextMetrics)
          ? { metrics: { ...(prevSnapshot.metrics || {}), ...(nextSnapshot.metrics || {}) } }
          : {}),
      };
    }
    return {
      ...next,
      scenes: preservedScenes,
      gameChapters: preservedGameChapters,
      scoreSnapshot: mergedScoreSnapshot,
      preservedManagerLock: false
    };
  });

  // Only missing or zero counts can be rejected based on existing positive views.
  const existingPositiveViewKeys = new Set();
  const uncertainViewKeys = new Map();
  for (const row of batch.videoObservations) {
    if (row.viewCount === null || row.viewCount === 0) {
      uncertainViewKeys.set(`${row.platform}:${row.videoId}`, [row.platform, row.videoId]);
    }
  }
  if (uncertainViewKeys.size) {
    const maxRows = await db.prepare(
      `SELECT json_extract(k.value, '$[0]') || ':' || json_extract(k.value, '$[1]') AS vkey,
              (SELECT MAX(o.view_count)
               FROM dayline_video_observations o
               WHERE o.platform = json_extract(k.value, '$[0]')
                 AND o.video_id = json_extract(k.value, '$[1]')
                 AND o.view_count > 0) AS max_views
       FROM json_each(?) k`
    ).bind(JSON.stringify([...uncertainViewKeys.values()])).all();
    for (const r of maxRows.results || []) {
      if (Number(r.max_views || 0) > 0) existingPositiveViewKeys.add(r.vkey);
    }
  }
  const safeVideoObservations = batch.videoObservations.filter(row => {
    const vk = `${row.platform}:${row.videoId}`;
    if ((row.viewCount === null || row.viewCount === 0) && existingPositiveViewKeys.has(vk)) {
      return false;
    }
    return true;
  });

  const review = {
    schema: DISCOVERY_REVIEW_SCHEMA,
    jobHash,
    baseVersion: state.version,
    counts: {
      videoObservations: safeVideoObservations.length,
      vodmatchIntervals: batch.vodmatchIntervals.length,
      activities: batch.activities.length,
      activityMemberships: batch.activityMemberships.length,
      curations: effectiveCurations.length,
      preservedManagerLocks: effectiveCurations.filter(c => c.preservedManagerLock).length,
      monthlyReconciliations: batch.monthlyReconciliations.length
    }
  };

  if (action === 'discovery-preview') return review;
  if (!receipt || !same(receipt, review)) throw new Error('STALE_OR_MISSING_DISCOVERY_REVIEW');

  const token = crypto.randomUUID(), nextVersion = state.version + 1;
  const statements = [
    db.prepare('UPDATE dayline_archive_state SET version=version+1,operation_token=? WHERE id=1 AND version=?').bind(token, state.version)
  ];

  for (const row of safeVideoObservations) {
    statements.push(db.prepare(`INSERT INTO dayline_video_observations
      (platform, video_id, observed_at, source_id, view_count, like_count, comment_count, most_replayed_json, raw_sha256)
      SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
      ON CONFLICT(platform, video_id, observed_at, source_id) DO UPDATE SET
        view_count=CASE
          WHEN excluded.view_count IS NULL OR (excluded.view_count = 0 AND COALESCE(dayline_video_observations.view_count, 0) > 0)
            THEN dayline_video_observations.view_count
          ELSE excluded.view_count
        END,
        like_count=COALESCE(excluded.like_count, dayline_video_observations.like_count),
        comment_count=COALESCE(excluded.comment_count, dayline_video_observations.comment_count),
        most_replayed_json=COALESCE(excluded.most_replayed_json, dayline_video_observations.most_replayed_json),
        raw_sha256=COALESCE(NULLIF(excluded.raw_sha256, ''), dayline_video_observations.raw_sha256)`)
      .bind(row.platform, row.videoId, row.observedAt, row.sourceId, row.viewCount, row.likeCount,
        row.commentCount, row.mostReplayed ? JSON.stringify(row.mostReplayed) : null, row.rawSha256, nextVersion, token));
  }

  for (const row of batch.vodmatchIntervals) {
    statements.push(db.prepare(`INSERT INTO dayline_vodmatch_intervals
      (interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id, source_id,
       reference_asset_id, edit_start_sec, edit_end_sec, source_start_sec, source_end_sec,
       attribution_tier, assembly_job_id, assembly_revision, media_signature, status, updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
      ON CONFLICT(interval_id) DO UPDATE SET
        broadcast_id=excluded.broadcast_id, source_id=excluded.source_id, reference_asset_id=excluded.reference_asset_id,
        edit_start_sec=excluded.edit_start_sec, edit_end_sec=excluded.edit_end_sec,
        source_start_sec=excluded.source_start_sec, source_end_sec=excluded.source_end_sec,
        attribution_tier=excluded.attribution_tier, assembly_job_id=excluded.assembly_job_id,
        assembly_revision=excluded.assembly_revision, media_signature=excluded.media_signature,
        status=excluded.status, updated_at=excluded.updated_at`)
      .bind(row.intervalId, row.editPlatform, row.editVideoId, row.sourcePlatform, row.sourceVideoId,
        row.broadcastId, row.sourceId, row.referenceAssetId, row.editStartSec, row.editEndSec,
        row.sourceStartSec, row.sourceEndSec, row.attributionTier, row.assemblyJobId,
        row.assemblyRevision, row.mediaSignature, row.status, row.updatedAt, nextVersion, token));
  }

  for (const row of batch.activities) {
    statements.push(db.prepare(`INSERT INTO dayline_activities
      (activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
      ON CONFLICT(activity_id) DO UPDATE SET
        title=excluded.title, activity_type=excluded.activity_type, official_ranges_json=excluded.official_ranges_json,
        aliases_json=excluded.aliases_json, summary=excluded.summary, source_ids_json=excluded.source_ids_json,
        withdrawn=excluded.withdrawn, updated_at=excluded.updated_at
      WHERE (
        COALESCE(dayline_activities.withdrawn, 0) = 0
        OR (excluded.withdrawn = 1 AND excluded.source_ids_json NOT LIKE '%"content_card"%')
        OR (excluded.source_ids_json NOT LIKE '%"agent_curated"%' AND excluded.source_ids_json NOT LIKE '%"content_card"%')
      ) AND (
        excluded.source_ids_json NOT LIKE '%"content_card"%'
        OR (
          COALESCE(dayline_activities.withdrawn, 0) = 0
          AND COALESCE(dayline_activities.source_ids_json, '') NOT LIKE '%"agent_curated"%'
          AND COALESCE(dayline_activities.source_ids_json, '') NOT LIKE '%"manager"%'
        )
      )`)
      .bind(row.activityId, row.channelId, row.title, row.activityType, JSON.stringify(row.officialRanges),
        JSON.stringify(row.aliases), row.summary, JSON.stringify(row.sourceIds), row.withdrawn ? 1 : 0, row.updatedAt, nextVersion, token));
  }

  for (const row of batch.activityMemberships) {
    statements.push(db.prepare(`INSERT INTO dayline_activity_memberships
      (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
      SELECT ?,?,?,?,?,?,?,?
      WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
        AND COALESCE((SELECT withdrawn FROM dayline_activities WHERE activity_id = ?), 0) = 0
      ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO UPDATE SET
        is_actual_participation=excluded.is_actual_participation, evidence=excluded.evidence,
        source_ids_json=excluded.source_ids_json, updated_at=excluded.updated_at`)
      .bind(row.activityId, row.broadcastKey, row.localDate, row.participationRole,
        row.isActualParticipation ? 1 : 0, row.evidence, JSON.stringify(row.sourceIds), row.updatedAt, nextVersion, token, row.activityId));
  }

  for (const row of effectiveCurations) {
    statements.push(db.prepare(`INSERT INTO dayline_curations
      (broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch,
       scenes_json, game_chapters_json, score_snapshot_json, llm_proposal_json, manager_locked, withdrawn, updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
      ON CONFLICT(broadcast_key) DO UPDATE SET
        is_key=excluded.is_key, curation_source=excluded.curation_source, role_label=excluded.role_label,
        display_title=excluded.display_title, what_happened=excluded.what_happened, why_watch=excluded.why_watch,
        scenes_json=excluded.scenes_json, game_chapters_json=excluded.game_chapters_json,
        score_snapshot_json=excluded.score_snapshot_json, llm_proposal_json=excluded.llm_proposal_json,
        manager_locked=excluded.manager_locked, withdrawn=excluded.withdrawn, updated_at=excluded.updated_at`)
      .bind(row.broadcastKey, row.channelId, row.isKey ? 1 : 0, row.curationSource, row.roleLabel, row.displayTitle,
        row.whatHappened, row.whyWatch, JSON.stringify(row.scenes), JSON.stringify(row.gameChapters),
        JSON.stringify(row.scoreSnapshot), JSON.stringify(row.llmProposal), row.managerLocked ? 1 : 0,
        row.withdrawn ? 1 : 0, row.updatedAt, nextVersion, token));
  }

  for (const row of batch.monthlyReconciliations) {
    statements.push(db.prepare(`INSERT INTO dayline_monthly_reconciliations
      (channel_id, period_end, month, cursor_complete, inventory_complete, reconciliation_json, updated_at)
      SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
      ON CONFLICT(channel_id, period_end, month) DO UPDATE SET
        cursor_complete=excluded.cursor_complete, inventory_complete=excluded.inventory_complete,
        reconciliation_json=excluded.reconciliation_json, updated_at=excluded.updated_at`)
      .bind(row.channelId, row.periodEnd, row.month, row.cursorComplete ? 1 : 0,
        row.inventoryComplete ? 1 : 0, JSON.stringify(row.reconciliation), row.updatedAt, nextVersion, token));
  }

  // Expire unrefreshed YouTube Data API v3 observation statistics older than 30 days.
  const apiObsCutoffIso = new Date(now - 30 * 86_400_000).toISOString();
  statements.push(db.prepare(`DELETE FROM dayline_video_observations
    WHERE platform='youtube' AND source_id LIKE 'yt_api:%' AND observed_at < ?
      AND EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)`)
    .bind(apiObsCutoffIso, nextVersion, token));

  const result = await db.batch(statements);
  if (result[0].meta?.changes !== 1) throw new Error('STALE_OR_MISSING_DISCOVERY_REVIEW');
  return {
    status: 'DISCOVERY_UPDATED',
    version: nextVersion,
    imported: statements.length - 1,
    counts: review.counts
  };
}

export async function computeCorpusRevision(db) {
  try {
    const row = await db.prepare(`SELECT
      COALESCE((SELECT COALESCE(published_version, 0) FROM schedule_state WHERE id=1), 0) AS s_v,
      COALESCE((SELECT COALESCE(version, 0) FROM dayline_archive_state WHERE id=1), 0) AS a_v,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') FROM broadcast_records) AS r_rev,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') FROM dayline_curations) AS c_rev`).first();
    return `s${row?.s_v ?? 0}-a${row?.a_v ?? 0}-r${row?.r_rev ?? '0:'}-c${row?.c_rev ?? '0:'}`;
  } catch (error) {
    if (!/no such table|no such column/i.test(String(error?.message || ''))) throw error;
    const row = await db.prepare(`SELECT
      COALESCE((SELECT COALESCE(published_version, 0) FROM schedule_state WHERE id=1), 0) AS s_v,
      COALESCE((SELECT COALESCE(version, 0) FROM dayline_archive_state WHERE id=1), 0) AS a_v,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') FROM broadcast_records) AS r_rev`).first();
    return `s${row?.s_v ?? 0}-a${row?.a_v ?? 0}-r${row?.r_rev ?? '0:'}-c0:`;
  }
}
