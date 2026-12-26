import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openDaylineStore, readEnvLocalFile, resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';
import { prepareAnnualReview } from './recap-review.mjs';
import {
  checkGcloudStatus,
  ensurePortableGcloudSdk,
  inspectGoogleCloudSetup,
  maskApiKey,
  openBrowserUrl,
  persistYoutubeApiKeyToWorkspace,
  readWorkspaceGcpConsent,
  redactSecrets,
  runSetupYoutubeKey,
  spawnGcloudBrowserLogin,
  YOUTUBE_CONSOLE_CREDENTIALS_URL,
  YOUTUBE_CONSOLE_LIBRARY_URL,
} from './youtube-key-setup.mjs';
import { readProgress } from './youtube-retry.mjs';

const VALID_MODES = new Set(['option_a_login', 'option_b_fast', 'option_c_instant', 'option_d_llm']);

export function evaluateRunPartial(syncRes, streamer = {}) {
  const ytDetail = syncRes?.youtube || {};
  const playlists = Array.isArray(ytDetail.playlists) ? ytDetail.playlists : [];
  const badStopReasons = new Set([
    'page_cap_truncated', 'quota_exceeded', 'http_error', 'network_error',
    'provider_cooldown', 'rate_limited', 'limited', 'blocked', 'metadata_unavailable',
  ]);
  const safeTerminalReasons = new Set(['cutoff_reached', 'end_of_playlist', 'playlist_404', 'exhausted']);
  const badPlaylist = playlists.find((p) =>
    badStopReasons.has(p?.stopReason)
    || ((p?.hasNextPageToken || p?.nextPageToken) && !safeTerminalReasons.has(p?.stopReason)),
  );
  const hasYoutube = Boolean(streamer?.youtubeChannelId || streamer?.youtubeVodChannelId);
  const expectedChannelCount = new Set(
    [streamer?.youtubeChannelId, streamer?.youtubeVodChannelId].map((v) => String(v || '').trim()).filter(Boolean),
  ).size;
  const scannedChannels = new Set(playlists.map((p) => p?.channelId).filter(Boolean));
  const missingChannel = Boolean(
    hasYoutube && playlists.length > 0 && expectedChannelCount > 0 && scannedChannels.size < expectedChannelCount,
  );
  const hasDetailMissingIds = Array.isArray(ytDetail?.detailMissingIds) && ytDetail.detailMissingIds.length > 0;
  const hasUnpersistedIds = Array.isArray(ytDetail?.unpersistedIds) && ytDetail.unpersistedIds.length > 0;
  const hasPendingDetails = Number(ytDetail?.pendingDetails || 0) > 0 || Number(ytDetail?.pendingDateChecks || 0) > 0;
  const hasChzzkPartial = Boolean(
    syncRes?.chzzk?.listIncomplete || syncRes?.chzzk?.detailLimited || (syncRes?.chzzk?.missingDetails || 0) > 0,
  );
  const partialReason = syncRes?.reason
    || ytDetail?.partialReason
    || badPlaylist?.stopReason
    || ytDetail?.stopReason
    || (hasUnpersistedIds ? 'unpersisted_listed_ids' : '')
    || (missingChannel ? 'partial_channel_coverage' : '')
    || (hasDetailMissingIds ? 'detail_missing_ids' : '')
    || (hasPendingDetails ? 'pending_details' : '')
    || (ytDetail?.feedOnly ? 'feed_only' : '')
    || (ytDetail?.partialListing ? 'partial_listing' : '')
    || (hasChzzkPartial ? 'chzzk_partial' : '');
  const isPartial = Boolean(
    syncRes?.ok === false
    || syncRes?.partial
    || syncRes?.skipped
    || syncRes?.queuedForReset
    || ytDetail?.partial
    || ytDetail?.limited
    || ytDetail?.providerCooldown
    || ytDetail?.providerBlocked
    || ytDetail?.feedOnly
    || ytDetail?.partialListing
    || ytDetail?.rssFallbackUsed
    || hasUnpersistedIds
    || hasDetailMissingIds
    || hasPendingDetails
    || Boolean(ytDetail?.stopReason && !safeTerminalReasons.has(ytDetail.stopReason))
    || badPlaylist
    || missingChannel
    || hasChzzkPartial
    || (Object.hasOwn(ytDetail, 'exhausted') && ytDetail.exhausted === false && !ytDetail.skippedWatchEnrich),
  );
  return { isPartial, partialReason, reason: partialReason, ytDetail, playlists };
}

export function createYoutubeConnectController({
  workspace,
  store,
  rootDir,
  onMutated = async () => {},
  checkGcloudStatusFn = checkGcloudStatus,
  ensurePortableGcloudSdkFn = ensurePortableGcloudSdk,
  inspectGoogleCloudSetupFn = inspectGoogleCloudSetup,
  spawnGcloudBrowserLoginFn = spawnGcloudBrowserLogin,
  runSetupYoutubeKeyFn = runSetupYoutubeKey,
  persistApiKeyFn = persistYoutubeApiKeyToWorkspace,
  runSyncOnceFn = runSyncOnce,
  openBrowserUrlFn = openBrowserUrl,
  readEnvLocalFn = readEnvLocalFile,
  enableBackgroundEnrich = true,
} = {}) {
  const paths = resolveWorkspacePaths(workspace);
  const resumePath = join(paths.stateDir, 'youtube-resume.json');
  const scopeStatePath = join(paths.stateDir, 'youtube-connect-scope.json');

  let state = {
    phase: 'idle',
    activeMode: '',
    message: '',
    error: '',
    botLimited: false,
    completedAt: null,
    consentPreview: null,
    lastRunDiagnostics: null,
  };
  let gcloudCache = { at: 0, value: null };
  let inspectCache = null;
  let lastPreviewContext = null;
  let activeLogin = null;
  let activeTask = null;

  async function readStreamerConfig() {
    if (!existsSync(paths.configPath)) return {};
    try {
      return JSON.parse(await readFile(paths.configPath, 'utf8'));
    } catch {
      return {};
    }
  }

  function currentRangeWindow(nowMs = Date.now()) {
    const end = new Date(nowMs + 9 * 3_600_000).toISOString().slice(0, 10);
    const next = new Date(Date.parse(end) + 86_400_000);
    const prior = new Date(next);
    prior.setUTCFullYear(next.getUTCFullYear() - 1);
    if (prior.getUTCMonth() !== next.getUTCMonth()) prior.setUTCDate(0);
    return { from: prior.toISOString().slice(0, 10), end };
  }

  function channelScopeKey(streamer = {}) {
    return [streamer.channelId || '', streamer.youtubeChannelId || '', streamer.youtubeVodChannelId || ''].join('/');
  }

  async function readScopedCompletion(streamer, range) {
    try {
      if (!existsSync(scopeStatePath)) return null;
      const saved = JSON.parse(await readFile(scopeStatePath, 'utf8'));
      if (saved?.channelKey === channelScopeKey(streamer) && saved?.from === range.from && saved?.end === range.end) {
        return saved;
      }
    } catch {}
    return null;
  }

  async function writeScopedCompletion(streamer, range, patch = {}) {
    const payload = {
      channelKey: channelScopeKey(streamer),
      from: range.from,
      end: range.end,
      updatedAt: new Date().toISOString(),
      ...patch,
    };
    await writeFile(scopeStatePath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 }).catch(() => {});
  }

  async function getGcloudSnapshot(force = false) {
    const now = Date.now();
    if (!force && gcloudCache.value && now - gcloudCache.at < 15_000) {
      return gcloudCache.value;
    }
    const snap = await checkGcloudStatusFn({ workspaceDir: workspace }).catch(() => ({
      installed: false,
      hasActiveAccount: false,
      activeAccountMasked: '',
    }));
    gcloudCache = { at: now, value: snap };
    return snap;
  }

  async function readJsonSafe(filePath, fallback = null) {
    try {
      if (!existsSync(filePath)) return fallback;
      return JSON.parse(await readFile(filePath, 'utf8'));
    } catch {
      return fallback;
    }
  }

  async function readReviewAndSyncArtifacts() {
    const [receipt, packet, syncTelemetry, vttAttempts, legacyCaptionAttempts, vttFiles, staticManifest] = await Promise.all([
      readJsonSafe(join(paths.stateDir, 'annual-review-receipt.json'), null),
      readJsonSafe(join(paths.stateDir, 'annual-review.json'), null),
      readJsonSafe(join(paths.stateDir, 'youtube-sync-telemetry.json'), null),
      readJsonSafe(join(paths.stateDir, 'vtt-cache', '.vtt-attempts.json'), null),
      readJsonSafe(join(paths.stateDir, 'caption-attempts.json'), null),
      readdir(join(paths.stateDir, 'vtt-cache')).catch(() => []),
      readJsonSafe(join(paths.webDir, 'data', 'manifest.json'), null),
    ]);
    const vttVideoIds = new Set(
      (vttFiles || [])
        .map((name) => /^([A-Za-z0-9_-]{11}|[1-9]\d+)\./.exec(String(name || ''))?.[1] || '')
        .filter(Boolean),
    );
    const hasWebViews = ['index.html', join('period', 'index.html'), join('timeline', 'index.html')].every((rel) =>
      existsSync(join(paths.webDir, rel)),
    );
    let staticViewsStale = false;
    if (staticManifest && typeof staticManifest === 'object') {
      try {
        const exportedMs = Date.parse(staticManifest.exportedAt || '');
        const latestRow = store.sqlite.prepare(`
          SELECT MAX(ts) AS maxTs FROM (
            SELECT MAX(updated_at) AS ts FROM broadcast_records
            UNION ALL
            SELECT MAX(updated_at) AS ts FROM dayline_curations
            UNION ALL
            SELECT MAX(updated_at) AS ts FROM dayline_vodmatch_intervals
            UNION ALL
            SELECT MAX(json_extract(metadata_json, '$.updatedAt')) AS ts FROM dayline_archive_videos
          )
        `).get();
        const latestDbMs = Date.parse(latestRow?.maxTs || '');
        if (Number.isFinite(exportedMs) && Number.isFinite(latestDbMs) && latestDbMs > exportedMs) {
          staticViewsStale = true;
        }
        if (!staticViewsStale && typeof staticManifest.corpusRevision === 'string' && staticManifest.corpusRevision) {
          const revRow = store.sqlite.prepare(`SELECT
            COALESCE((SELECT COALESCE(published_version, 0) FROM schedule_state WHERE id=1), 0) AS s_v,
            COALESCE((SELECT COALESCE(version, 0) FROM dayline_archive_state WHERE id=1), 0) AS a_v,
            (SELECT COUNT(*) FROM broadcast_records) AS r_n,
            (SELECT COALESCE(MAX(updated_at), '') FROM broadcast_records) AS r_u,
            (SELECT COUNT(*) FROM dayline_curations) AS c_n,
            (SELECT COALESCE(MAX(updated_at), '') FROM dayline_curations) AS c_u`).get();
          const liveRev = `s${revRow?.s_v ?? 0}-a${revRow?.a_v ?? 0}-r${revRow?.r_n ?? 0}:${revRow?.r_u ?? ''}-c${revRow?.c_n ?? 0}:${revRow?.c_u ?? ''}`;
          if (liveRev !== staticManifest.corpusRevision) {
            staticViewsStale = true;
          }
        } else if (!staticViewsStale && staticManifest.counts) {
          const curBr = Number(store.sqlite.prepare("SELECT COUNT(*) AS c FROM broadcast_records WHERE COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1").get()?.c || 0);
          const curEdits = Number(store.sqlite.prepare("SELECT COUNT(*) AS c FROM dayline_archive_videos WHERE platform='youtube' AND video_kind='youtube_edit' AND COALESCE(playback_status,'') <> 'withdrawn'").get()?.c || 0);
          const curReplays = Number(store.sqlite.prepare("SELECT COUNT(*) AS c FROM dayline_archive_videos WHERE platform='youtube' AND video_kind='youtube_full_replay' AND COALESCE(playback_status,'') <> 'withdrawn'").get()?.c || 0);
          if (curBr !== Number(staticManifest.counts.broadcasts || 0) ||
              curEdits !== Number(staticManifest.counts.edits || 0) ||
              curReplays !== Number(staticManifest.counts.replays || 0)) {
            staticViewsStale = true;
          }
        }
      } catch {}
    }
    return {
      receipt,
      packet,
      syncTelemetry,
      vttAttempts,
      captionAttempts: legacyCaptionAttempts,
      vttVideoIds,
      hasWebViews,
      staticManifest,
      staticViewsStale,
    };
  }

  function queryArchiveTelemetry(range, artifacts = {}, streamer = {}) {
    const { receipt, packet, syncTelemetry, vttAttempts, captionAttempts, vttVideoIds } = artifacts;
    const receiptMatchesScope = Boolean(
      receipt
      && receipt.channelId
      && (!streamer?.channelId || receipt.channelId === streamer.channelId)
      && (!receipt.from || !range?.from || receipt.from <= range.from)
      && (!receipt.end || !range?.end || receipt.end >= range.end),
    );
    const packetMatchesScope = Boolean(
      packet
      && packet.channelId
      && (!streamer?.channelId || packet.channelId === streamer.channelId)
      && (!packet.from || !range?.from || packet.from <= range.from)
      && (!packet.end || !range?.end || packet.end >= range.end),
    );
    const activeReceipt = receiptMatchesScope ? receipt : null;
    const activePacket = packetMatchesScope ? packet : null;
    const counts = {
      total: 0,
      edits: 0,
      replays: 0,
      shorts: 0,
      approxCount: 0,
      detailMissingCount: 0,
      confirmedUnavailableCount: 0,
      unconfirmedMissingIdsCount: 0,
      availabilityBreakdown: {
        private: 0,
        deleted: 0,
        members_only: 0,
        login_required: 0,
        unlisted: 0,
        other_restricted: 0,
        live_or_upcoming: 0,
        uncategorized_non_public: 0,
        unconfirmed: 0,
        out_of_window: 0,
        tail_skipped: 0,
      },
    };
    const linking = {
      editsTotal: 0,
      editsLinked: 0,
      editsConfirmed: 0,
      editsInferred: 0,
      editsStandalone: 0,
      editsHeld: 0,
      editsUnreviewed: 0,
      replaysTotal: 0,
      replaysLinked: 0,
      replaysConfirmed: 0,
      replaysInferred: 0,
      replaysHeld: 0,
      replaysUnreviewed: 0,
      verifiedIntervals: 0,
      evaluatedVideos: 0,
      heldEditsTotal: 0,
      heldEditsUnchecked: 0,
      editVttsSecured: 0,
      sourceVttsSecured: 0,
      youtubeReplayVttsSecured: 0,
      chzzkSourceVttsSecured: 0,
      editsWithNominatedSources: 0,
      nominatedSourceVttsSecured: 0,
      nominatedComparisonsExecuted: 0,
      cacheOnlyComparisonsCount: 0,
      pendingNominatedEditsCount: 0,
      broadComparisonsExecuted: 0,
      retryWaitingCount: 0,
      comparisonsExecuted: 0,
      comparedUnalignedCount: 0,
      captionUnavailableConfirmed: 0,
      noSourceCandidatesCount: 0,
      broadcastsTotal: 0,
      reconstructedBroadcasts: 0,
      earliestBroadcast: null,
      unrecoveredPreEarliestReplays: 0,
    };
    const fromDate = range?.from || '0000-01-01';
    const endDate = range?.end || '9999-12-31';
    try {
      const videoRows = store.sqlite.prepare(
        `SELECT video_id, video_kind, match_status, playback_status, metadata_json
         FROM dayline_archive_videos
         WHERE platform = 'youtube' AND COALESCE(playback_status, '') <> 'withdrawn'
           AND (published_on IS NULL OR (published_on >= ? AND published_on <= ?))`,
      ).all(fromDate, endDate);

      const reviewedEdits = activeReceipt?.reviewedEdits && typeof activeReceipt.reviewedEdits === 'object' ? activeReceipt.reviewedEdits : {};
      const reviewedReplays = activeReceipt?.reviewedReplays && typeof activeReceipt.reviewedReplays === 'object' ? activeReceipt.reviewedReplays : {};
      const telemetryMatchesChannel = !syncTelemetry?.channelId || !streamer?.channelId || syncTelemetry.channelId === streamer.channelId;
      const telemetryMissingSet = new Set(telemetryMatchesChannel && Array.isArray(syncTelemetry?.detailMissingIds) ? syncTelemetry.detailMissingIds : []);
      const telemetryNonPublicSet = new Set(telemetryMatchesChannel && Array.isArray(syncTelemetry?.filteredNonPublicIds) ? syncTelemetry.filteredNonPublicIds : []);
      const unavailableStatuses = new Set(['restricted', 'unavailable', 'private', 'deleted']);
      const heldEditIds = [];
      const heldEditReasons = {};
      const inWindowReplayIdsWithVtt = new Set();

      const dbMissingIds = new Set();
      for (const r of videoRows) {
        let meta = {};
        try { meta = JSON.parse(r.metadata_json || '{}'); } catch { meta = {}; }
        if (meta.withdrawn) continue;
        const pbStatus = String(r.playback_status || '');
        const isConfirmedUnavailable = unavailableStatuses.has(pbStatus)
          || Boolean(meta.isPrivate || meta.isUnlisted || meta.unavailable)
          || telemetryNonPublicSet.has(r.video_id);
        if (isConfirmedUnavailable) {
          counts.confirmedUnavailableCount += 1;
          if (pbStatus === 'private' || meta.isPrivate) counts.availabilityBreakdown.private += 1;
          else if (pbStatus === 'deleted') counts.availabilityBreakdown.deleted += 1;
          else if (meta.isUnlisted) counts.availabilityBreakdown.unlisted += 1;
          else if (!telemetryNonPublicSet.has(r.video_id)) counts.availabilityBreakdown.other_restricted += 1;
          telemetryMissingSet.delete(r.video_id);
          continue;
        }
        if (r.video_kind === 'youtube_short') {
          counts.shorts += 1;
          continue;
        }
        counts.total += 1;
        if (meta.isApproximate) counts.approxCount += 1;
        const rowMissingDetails = !(Number(meta.durationSeconds || 0) > 0) || !meta.publishedAt || Boolean(meta.isApproximate) || Boolean(meta.watchEnrichPending);
        if (rowMissingDetails) {
          dbMissingIds.add(r.video_id);
        } else {
          telemetryMissingSet.delete(r.video_id);
        }
        const mStatus = String(r.match_status || 'unmatched');
        const isConfirmed = ['verified', 'verified_broadcast', 'multi_broadcast'].includes(mStatus);
        const isInferred = mStatus === 'inferred';
        const isLinked = isConfirmed || isInferred;
        if (r.video_kind === 'youtube_edit') {
          counts.edits += 1;
          linking.editsTotal += 1;
          if (isConfirmed) linking.editsConfirmed += 1;
          if (isInferred) linking.editsInferred += 1;
          if (isLinked) linking.editsLinked += 1;
          else if (meta.managerLocked || meta.agentStandaloneLocked || meta.matchProof === 'llm_null_standalone') {
            if (!meta.managerLocked) linking.editsStandalone += 1;
          } else {
            const rev = reviewedEdits[r.video_id];
            if (mStatus === 'held' || rev?.outcome === 'held') {
              linking.editsHeld += 1;
              heldEditIds.push(r.video_id);
              heldEditReasons[r.video_id] = rev?.reason || '';
            } else if (!rev) {
              linking.editsUnreviewed += 1;
            }
          }
        } else if (r.video_kind === 'youtube_full_replay') {
          counts.replays += 1;
          if (vttVideoIds?.has(r.video_id)) inWindowReplayIdsWithVtt.add(r.video_id);
          linking.replaysTotal += 1;
          if (isConfirmed) linking.replaysConfirmed += 1;
          if (isInferred) linking.replaysInferred += 1;
          if (isLinked) linking.replaysLinked += 1;
          else if (!meta.managerLocked && !meta.agentStandaloneLocked && meta.matchProof !== 'llm_null_standalone') {
            const rev = reviewedReplays[r.video_id];
            if (mStatus === 'held' || rev?.outcome === 'held') linking.replaysHeld += 1;
            else if (!rev) linking.replaysUnreviewed += 1;
          }
        }
      }

      if (activePacket && Array.isArray(activePacket.unreviewedEditIds)) {
        linking.editsUnreviewed = Math.max(linking.editsUnreviewed, activePacket.unreviewedEditIds.length);
      }
      if (activePacket && Array.isArray(activePacket.unreviewedReplayIds)) {
        linking.replaysUnreviewed = Math.max(linking.replaysUnreviewed, activePacket.unreviewedReplayIds.length);
      }

      counts.confirmedUnavailableCount = Math.max(counts.confirmedUnavailableCount, telemetryNonPublicSet.size);
      counts.unconfirmedMissingIdsCount = telemetryMissingSet.size;
      counts.detailMissingCount = new Set([...dbMissingIds, ...telemetryMissingSet]).size;
      const telBreakdown = telemetryMatchesChannel && syncTelemetry?.availabilityBreakdown && typeof syncTelemetry.availabilityBreakdown === 'object'
        ? syncTelemetry.availabilityBreakdown
        : null;
      if (telBreakdown) {
        for (const k of ['private', 'deleted', 'members_only', 'login_required', 'unlisted', 'other_restricted', 'live_or_upcoming', 'unconfirmed', 'out_of_window', 'tail_skipped']) {
          counts.availabilityBreakdown[k] = Math.max(Number(counts.availabilityBreakdown[k] || 0), Number(telBreakdown[k] || 0));
        }
      } else if (telemetryMatchesChannel) {
        counts.availabilityBreakdown.live_or_upcoming = Array.isArray(syncTelemetry?.filteredLiveUpcomingIds) ? syncTelemetry.filteredLiveUpcomingIds.length : 0;
        counts.availabilityBreakdown.unconfirmed = telemetryMissingSet.size;
        counts.availabilityBreakdown.out_of_window = Array.isArray(syncTelemetry?.outOfWindowIds) ? syncTelemetry.outOfWindowIds.length : 0;
        counts.availabilityBreakdown.tail_skipped = Number(syncTelemetry?.tailSkippedAfterCutoffCount || 0);
      }
      const categorizedNonPublicSum = counts.availabilityBreakdown.private
        + counts.availabilityBreakdown.deleted
        + counts.availabilityBreakdown.members_only
        + counts.availabilityBreakdown.login_required
        + counts.availabilityBreakdown.unlisted
        + counts.availabilityBreakdown.other_restricted;
      counts.availabilityBreakdown.uncategorized_non_public = Math.max(0, counts.confirmedUnavailableCount - categorizedNonPublicSum);

      linking.heldEditsTotal = heldEditIds.length;
      const attemptVideos = captionAttempts?.videos && typeof captionAttempts.videos === 'object' ? captionAttempts.videos : {};
      const ledgerVideos = vttAttempts && typeof vttAttempts === 'object' ? vttAttempts : {};
      const comparisons = (ledgerVideos._comparisons && typeof ledgerVideos._comparisons === 'object') ? ledgerVideos._comparisons : {};

      const chzzkSourceVods = store.sqlite.prepare(
        `SELECT DISTINCT COALESCE(json_extract(details_json, '$.originalVodId'), record_id) AS vod_id
           FROM broadcast_records
          WHERE source = 'chzzk_vod'
            AND COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1
            AND local_date >= ? AND local_date <= ?`,
      ).all(fromDate, endDate);
      const videoIdSet = new Set(videoRows.map((v) => String(v.video_id || '')).filter(Boolean));
      const chzzkVodIdsWithVtt = [...new Set(
        chzzkSourceVods
          .map((r) => String(r?.vod_id || '').trim())
          .filter((id) => id && !videoIdSet.has(id) && vttVideoIds?.has(id)),
      )];
      const uniqueSourceVttKeys = new Set([
        ...[...inWindowReplayIdsWithVtt].map((id) => `youtube:${id}`),
        ...chzzkVodIdsWithVtt.map((id) => `chzzk:${id}`),
      ]);
      const uniquePlayableEditVttIds = new Set();
      for (const r of videoRows) {
        if (r.video_kind !== 'youtube_edit') continue;
        let m = {};
        try { m = JSON.parse(r.metadata_json || '{}'); } catch { m = {}; }
        if (m.withdrawn || m.isPrivate || m.isUnlisted || unavailableStatuses.has(String(r.playback_status || ''))) continue;
        if (vttVideoIds?.has(r.video_id)) uniquePlayableEditVttIds.add(r.video_id);
      }
      linking.youtubeReplayVttsSecured = inWindowReplayIdsWithVtt.size;
      linking.chzzkSourceVttsSecured = chzzkVodIdsWithVtt.length;
      linking.sourceVttsSecured = uniqueSourceVttKeys.size;

      const noCaptionStatuses = new Set(['no_track', 'no_captions', 'insufficient', 'unsupported_language', 'ineligible']);
      const nowCheckMs = Date.now();
      let uncheckedHeld = 0;
      let comparisonsExecuted = 0;
      let nominatedComparisonsExecuted = 0;
      let cacheOnlyComparisonsCount = 0;
      let pendingNominatedEditsCount = 0;
      let broadComparisonsExecuted = 0;
      let retryWaitingCount = 0;
      let comparedUnaligned = 0;
      let captionUnavailableConfirmed = 0;
      let noSourceCandidatesCount = 0;
      const nominatedSourceVttSet = new Set();
      const heldWithNominatedSet = new Set();

      for (const vid of heldEditIds) {
        const att = ledgerVideos[vid] || attemptVideos[vid] || null;
        const comp = comparisons[vid] || null;
        const rev = reviewedEdits[vid] || null;
        const revAppliedMs = Date.parse(rev?.appliedAt || rev?.reviewAudit?.auditedAt || '') || 0;
        const attStatus = String(att?.status || att?.outcome || '');
        const hasEditVtt = Boolean(vttVideoIds?.has(vid));
        const hasRawComparison = Boolean(comp && Array.isArray(comp.comparedSourceIds) && comp.comparedSourceIds.length > 0);
        const compStaleForNewReview = Boolean(revAppliedMs > 0 && comp && (!comp.evaluatedAtMs || revAppliedMs > Number(comp.evaluatedAtMs)));

        const compNominatedBks = Array.isArray(comp?.nominatedBroadcastKeys) ? comp.nominatedBroadcastKeys : [];
        const revCheckedBks = Array.isArray(rev?.reviewAudit?.checkedCandidates) ? rev.reviewAudit.checkedCandidates : [];
        const nominatedSourceIds = Array.isArray(comp?.nominatedSourceIds) ? comp.nominatedSourceIds : [];
        const comparedNominatedSourceIds = Array.isArray(comp?.comparedNominatedSourceIds) ? comp.comparedNominatedSourceIds : [];
        const pendingNominatedSourceIds = Array.isArray(comp?.pendingNominatedSourceIds) ? comp.pendingNominatedSourceIds : [];
        const hasNominated = nominatedSourceIds.length > 0 || compNominatedBks.length > 0 || revCheckedBks.length > 0;
        if (hasNominated) heldWithNominatedSet.add(vid);
        for (const sid of nominatedSourceIds) {
          const rawId = sid.includes(':') ? sid.split(':').slice(1).join(':') : sid;
          if (rawId && vttVideoIds?.has(rawId)) nominatedSourceVttSet.add(sid);
        }

        const isCacheOnlyBroad = Boolean(
          hasRawComparison && (
            comp?.cacheOnlyBroadComparison === true
            || comp?.outcome === 'unaligned_cache_only'
            || (nominatedSourceIds.length > 0 && comparedNominatedSourceIds.length === 0)
            || (compStaleForNewReview && revCheckedBks.length > 0)
          ),
        );
        const hasPendingNominated = Boolean(
          pendingNominatedSourceIds.length > 0
          || comp?.outcome === 'partial_nominated_pending'
          || (compStaleForNewReview && revCheckedBks.length > 0)
          || (!comp && revCheckedBks.length > 0),
        );
        const hasEffectiveComparison = hasRawComparison && !isCacheOnlyBroad && !compStaleForNewReview;
        if (hasEffectiveComparison) comparisonsExecuted += 1;
        if (hasRawComparison) broadComparisonsExecuted += 1;
        if (comparedNominatedSourceIds.length > 0 && !compStaleForNewReview) nominatedComparisonsExecuted += 1;
        if (isCacheOnlyBroad) cacheOnlyComparisonsCount += 1;
        if (hasPendingNominated) pendingNominatedEditsCount += 1;
        const waitingRetry = Boolean(
          (attStatus === 'unavailable' || attStatus === 'restricted')
          || nominatedSourceIds.some((sid) => {
            const rid = sid.startsWith('youtube:') ? sid.slice(8) : '';
            const rs = rid ? String(ledgerVideos?.[rid]?.status || '') : '';
            return rs === 'unavailable' || rs === 'restricted';
          })
          || (Number(ledgerVideos?._meta?.runnerBlockedUntilMs || 0) > nowCheckMs),
        );
        if (waitingRetry) retryWaitingCount += 1;

        const candidateReplays = Array.isArray(comp?.candidateReplayIds) ? comp.candidateReplayIds : [];
        const allCandidateReplaysNoCaption = candidateReplays.length > 0 && candidateReplays.every((cid) =>
          noCaptionStatuses.has(String(ledgerVideos?.[cid]?.status || '')),
        );
        const editConfirmedNoCaption = !hasEditVtt && noCaptionStatuses.has(attStatus);
        const legacyTerminal = !ledgerVideos[vid] && ['checked', 'no_captions', 'no_track', 'insufficient', 'aligned', 'unaligned', 'ineligible', 'unsupported_language'].includes(String(attemptVideos[vid]?.status || attemptVideos[vid]?.outcome || ''));

        if (editConfirmedNoCaption || (hasEditVtt && allCandidateReplaysNoCaption && !hasRawComparison)) {
          captionUnavailableConfirmed += 1;
        } else if (comp?.outcome === 'no_source_candidates' || (comp && candidateReplays.length === 0 && nominatedSourceIds.length === 0 && !hasRawComparison && chzzkVodIdsWithVtt.length === 0)) {
          noSourceCandidatesCount += 1;
        } else if (isCacheOnlyBroad || hasPendingNominated) {
          // Cache-only comparisons against unrelated replays or pending nominated sources remain unchecked!
          uncheckedHeld += 1;
        } else if (comp?.outcome === 'unaligned' || comp?.outcome === 'unaligned_nominated' || hasEffectiveComparison || legacyTerminal) {
          comparedUnaligned += 1;
        } else {
          // NOTE: Even if hasEditVtt === true, 0 source comparisons and no terminal provider confirmation
          // MUST keep the held edit in heldEditsUnchecked!
          uncheckedHeld += 1;
        }
      }

      const ivRow = store.sqlite.prepare(
        `SELECT COUNT(*) AS ivCount, COUNT(DISTINCT edit_video_id) AS vidCount
           FROM dayline_vodmatch_intervals
          WHERE status = 'verified' AND COALESCE(attribution_tier, '') <> 'held_media_mismatch'`,
      ).get();
      linking.verifiedIntervals = Number(ivRow?.ivCount || 0);
      linking.evaluatedVideos = Number(ivRow?.vidCount || 0);
      linking.editVttsSecured = uniquePlayableEditVttIds.size;
      linking.editsWithNominatedSources = heldWithNominatedSet.size;
      linking.nominatedSourceVttsSecured = nominatedSourceVttSet.size;
      linking.nominatedComparisonsExecuted = nominatedComparisonsExecuted + linking.evaluatedVideos;
      linking.cacheOnlyComparisonsCount = cacheOnlyComparisonsCount;
      linking.pendingNominatedEditsCount = pendingNominatedEditsCount;
      linking.broadComparisonsExecuted = broadComparisonsExecuted + linking.evaluatedVideos;
      linking.retryWaitingCount = retryWaitingCount;
      linking.comparisonsExecuted = comparisonsExecuted + linking.evaluatedVideos;
      linking.comparedUnalignedCount = comparedUnaligned;
      linking.captionUnavailableConfirmed = captionUnavailableConfirmed;
      linking.noSourceCandidatesCount = noSourceCandidatesCount;
      linking.heldEditsUnchecked = uncheckedHeld;

      const brRow = store.sqlite.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN source = 'youtube_replay' THEN 1 ELSE 0 END) AS reconstructed,
                MIN(local_date) AS earliest
           FROM broadcast_records
          WHERE COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1
            AND local_date >= ? AND local_date <= ?`,
      ).get(fromDate, endDate);
      linking.broadcastsTotal = Number(brRow?.total || 0);
      linking.reconstructedBroadcasts = Number(brRow?.reconstructed || 0);
      linking.earliestBroadcast = brRow?.earliest || null;

      if (linking.earliestBroadcast) {
        const unrecRow = store.sqlite.prepare(
          `SELECT COUNT(*) AS cnt
             FROM dayline_archive_videos
            WHERE platform = 'youtube' AND COALESCE(playback_status, '') <> 'withdrawn'
              AND COALESCE(playback_status, '') NOT IN ('restricted','unavailable','private','deleted')
              AND video_kind = 'youtube_full_replay' AND match_status = 'unmatched'
              AND published_on >= ? AND published_on <= ? AND published_on < ?`,
        ).get(fromDate, endDate, linking.earliestBroadcast);
        linking.unrecoveredPreEarliestReplays = Number(unrecRow?.cnt || 0);
      }

      // Already populated above alongside held-edit caption breakdown.
    } catch {
      // Ignore transient query errors.
    }
    return { counts, linking };
  }

  function buildSixStages({ hasYoutube, counts, linking, resumeState, scopedComp, daemonState, artifacts = {}, streamer = {}, range = {} }) {
    const { syncTelemetry, receipt, vttAttempts, hasWebViews, staticViewsStale, hasScopeFile } = artifacts;
    const telemetryChannelMismatch = Boolean(
      syncTelemetry && (
        (syncTelemetry.channelId && streamer?.channelId && syncTelemetry.channelId !== streamer.channelId)
        || (syncTelemetry.youtubeChannelId !== undefined && syncTelemetry.youtubeChannelId !== (streamer?.youtubeChannelId || ''))
        || ((syncTelemetry.youtubeVodChannelId !== undefined || (syncTelemetry.youtubeChannelId !== undefined && Boolean(streamer?.youtubeVodChannelId)))
            && syncTelemetry.youtubeVodChannelId !== (streamer?.youtubeVodChannelId || ''))
        || (syncTelemetry.includeShorts !== undefined && streamer?.includeShorts !== undefined && Boolean(syncTelemetry.includeShorts) !== Boolean(streamer.includeShorts))
        || (syncTelemetry.windowFrom && range?.from && syncTelemetry.windowFrom > range.from)
        || (syncTelemetry.windowEnd && range?.end && syncTelemetry.windowEnd < range.end)
      ),
    );
    const scopeFileMismatched = Boolean(hasScopeFile && !scopedComp);
    const telemetryMissing = !telemetryChannelMismatch && Array.isArray(syncTelemetry?.detailMissingIds) ? syncTelemetry.detailMissingIds.length : 0;
    const telemetryListingStopOk = ['cutoff_reached', 'end_of_playlist', 'playlist_404', 'exhausted'].includes(syncTelemetry?.stopReason)
      || (Boolean(syncTelemetry?.listingExhausted) && ['detail_missing_ids', 'watch_enrich_pending'].includes(syncTelemetry?.stopReason));
    const telemetryListingBlocked = Boolean(
      telemetryChannelMismatch
      || syncTelemetry?.limited
      || syncTelemetry?.providerBlocked
      || syncTelemetry?.feedOnly
      || syncTelemetry?.partialListing
      || (syncTelemetry?.stopReason && !telemetryListingStopOk),
    );
    const telemetryDetailsBlocked = Boolean(
      telemetryListingBlocked
      || syncTelemetry?.detailsExhausted === false
      || (syncTelemetry?.stopReason && !['cutoff_reached', 'end_of_playlist', 'playlist_404', 'exhausted'].includes(syncTelemetry.stopReason)),
    );
    const resumeListingComplete = Boolean(
      !telemetryChannelMismatch
      && !scopeFileMismatched
      && resumeState?.status !== 'waiting'
      && (resumeState?.catalog?.listingExhausted === true || resumeState?.catalog?.exhausted === true)
      && !resumeState?.catalog?.truncated
      && !(resumeState?.catalog?.pendingDateChecks > 0),
    );
    const resumeComplete = Boolean(
      !telemetryChannelMismatch
      && !scopeFileMismatched
      && resumeState?.status === 'complete'
      && (!resumeState?.from || !range?.from || resumeState.from <= range.from)
      && (!resumeState?.end || !range?.end || resumeState.end >= range.end)
      && resumeState?.catalog?.exhausted
      && resumeState?.catalog?.detailsExhausted !== false
      && !resumeState?.catalog?.truncated
      && !(resumeState?.catalog?.pendingDateChecks > 0),
    );
    const catalogComplete = !hasYoutube || Boolean(
      resumeState?.status !== 'waiting'
      && !telemetryListingBlocked
      && !telemetryChannelMismatch
      && !scopeFileMismatched
      && (
        (!telemetryChannelMismatch && syncTelemetry?.listingExhausted === true)
        || (state.lastRunDiagnostics?.partial !== true && (
          (scopedComp?.catalogComplete && scopedComp?.completedAt)
          || (daemonState?.youtube_backfill_completed && scopedComp?.catalogComplete !== false && !telemetryListingBlocked)
          || resumeComplete
        ))
        || resumeListingComplete
      ),
    );
    const catalogPartial = Boolean(
      !catalogComplete
      && (
        state.phase === 'partial'
        || state.lastRunDiagnostics?.partial
        || telemetryListingBlocked
        || telemetryChannelMismatch
        || scopeFileMismatched
        || counts.total > 0
        || resumeState?.status === 'waiting'
      ),
    );
    const pendingDetails = Math.max(
      Number(resumeState?.catalog?.pendingDetails || 0),
      !telemetryChannelMismatch ? Number(syncTelemetry?.pendingDetails || 0) : 0,
      counts.detailMissingCount,
      telemetryMissing,
    );
    const detailsComplete = Boolean(
      (!hasYoutube || catalogComplete)
      && (counts.total > 0 || catalogComplete)
      && !telemetryDetailsBlocked
      && counts.approxCount === 0
      && pendingDetails === 0
      && counts.unconfirmedMissingIdsCount === 0
      && (syncTelemetry?.detailsExhausted !== false)
      && (resumeState?.catalog?.detailsExhausted !== false)
      && state.lastRunDiagnostics?.partial !== true,
    );
    const detailsPartial = Boolean((counts.total > 0 || pendingDetails > 0) && !detailsComplete);
    const existingBroadcastsCount = Math.max(0, linking.broadcastsTotal - linking.reconstructedBroadcasts);
    const hasUnrecoveredPreGap = linking.unrecoveredPreEarliestReplays > 0;
    const hasReceipt = Boolean(
      receipt
      && receipt.channelId
      && (!streamer?.channelId || receipt.channelId === streamer.channelId)
      && (!receipt.from || !range?.from || receipt.from <= range.from)
      && (!receipt.end || !range?.end || receipt.end >= range.end),
    );

    // Stage 3: distinguish review waiting vs review completed with 0 reconstructions
    let recoveryStatus = 'pending';
    let recoverySummary = '복원 검토 대기 중';
    if (linking.broadcastsTotal > 0 || (hasReceipt && counts.replays > 0)) {
      if (catalogComplete && detailsComplete && linking.replaysUnreviewed === 0 && !hasUnrecoveredPreGap) {
        recoveryStatus = 'completed';
      } else {
        recoveryStatus = 'partial';
      }
      const unrevPart = linking.replaysUnreviewed > 0 ? ` · 다시보기 검토 대기 ${linking.replaysUnreviewed}편` : '';
      const preGapPart = hasUnrecoveredPreGap ? ` · 이전 미복원 다시보기 ${linking.unrecoveredPreEarliestReplays}편` : '';
      const zeroReconNote = hasReceipt && linking.replaysUnreviewed === 0 && linking.reconstructedBroadcasts === 0 && counts.replays > 0
        ? ` · 복원 0건(보류 ${linking.replaysHeld}편)`
        : '';
      recoverySummary = `기록 ${existingBroadcastsCount}건 · 다시보기 복원 ${linking.reconstructedBroadcasts}건${zeroReconNote} (시작일 ${linking.earliestBroadcast || '-'}${preGapPart}${unrevPart})`;
    }

    // Stage 4: Distinguish Host-LLM review completed with remaining holds vs zero remaining holds
    const totalLinked = linking.editsLinked + linking.replaysLinked;
    const totalUnreviewed = linking.editsUnreviewed + linking.replaysUnreviewed;
    let matchingStatus = 'pending';
    if (catalogComplete && detailsComplete && totalUnreviewed === 0 && hasReceipt && (linking.editsTotal + linking.replaysTotal) > 0) {
      matchingStatus = (linking.editsHeld > 0 || linking.replaysHeld > 0) ? 'partial' : 'completed';
    } else if (totalLinked > 0 || linking.editsHeld > 0 || linking.replaysHeld > 0 || linking.editsStandalone > 0 || hasReceipt) {
      matchingStatus = 'partial';
    }
    const hostReviewHeldPrefix = (hasReceipt && totalUnreviewed === 0 && linking.editsHeld > 0)
      ? `호스트 검토 완료 · ${linking.editsHeld}편 추가 확인 · `
      : '';
    const standalonePart = linking.editsStandalone > 0 ? `·단독 ${linking.editsStandalone}` : '';
    const matchingSummary = `${hostReviewHeldPrefix}편집본 ${linking.editsLinked}/${linking.editsTotal}편(확정 ${linking.editsConfirmed}·추정 ${linking.editsInferred}${standalonePart}·보류 ${linking.editsHeld}·미검토 ${linking.editsUnreviewed}) · 다시보기 ${linking.replaysLinked}/${linking.replaysTotal}편`;

    // Stage 5: Separate edit VTT, source VTT, executed comparisons, no_track, no_source_candidates, and rate-limit waits.
    // NEVER report caption verification completed when 0 source VTTs & 0 comparisons executed (unless 0 held edits needed captions).
    const vttBlockedUntilMs = Number(vttAttempts?._meta?.runnerBlockedUntilMs || 0);
    const captionsLimited = Boolean(
      resumeState?.blockedBy === 'caption_provider'
      || (Number(resumeState?.blockedUntilMs || 0) > Date.now())
      || (vttBlockedUntilMs > Date.now()),
    );
    const hasExecutableCaptionsDone = Boolean(
      linking.heldEditsTotal === 0
      || (
        linking.heldEditsUnchecked === 0
        && linking.pendingNominatedEditsCount === 0
        && linking.cacheOnlyComparisonsCount === 0
        && linking.noSourceCandidatesCount === 0
        && (linking.comparisonsExecuted > 0 || linking.captionUnavailableConfirmed === linking.heldEditsTotal)
      ),
    );
    let captionStatus = 'pending';
    if (
      hasReceipt
      && catalogComplete
      && detailsComplete
      && linking.editsUnreviewed === 0
      && !captionsLimited
      && hasExecutableCaptionsDone
    ) {
      captionStatus = 'completed';
    } else if (
      linking.verifiedIntervals > 0
      || linking.comparisonsExecuted > 0
      || linking.broadComparisonsExecuted > 0
      || linking.editVttsSecured > 0
      || linking.sourceVttsSecured > 0
      || linking.captionUnavailableConfirmed > 0
      || linking.noSourceCandidatesCount > 0
      || (hasReceipt && linking.editsUnreviewed === 0 && linking.heldEditsTotal > 0)
    ) {
      captionStatus = 'partial';
    }
    const captionExtras = [
      linking.cacheOnlyComparisonsCount > 0 ? `캐시 광범위 대조 ${linking.cacheOnlyComparisonsCount}편(유력 원본 대기)` : '',
      linking.pendingNominatedEditsCount > 0 && linking.cacheOnlyComparisonsCount === 0 ? `유력 원본 대기 ${linking.pendingNominatedEditsCount}편` : '',
      linking.captionUnavailableConfirmed > 0 ? `자막 미제공 확인 ${linking.captionUnavailableConfirmed}편` : '',
      linking.noSourceCandidatesCount > 0 ? `원본 후보 부재 ${linking.noSourceCandidatesCount}편` : '',
      linking.heldEditsUnchecked > 0 ? `미확인 보류 ${linking.heldEditsUnchecked}편` : '',
      linking.retryWaitingCount > 0 && !captionsLimited ? `재시도 대기 ${linking.retryWaitingCount}편` : '',
      captionsLimited ? '외부 자막 제한 재개 대기' : '',
    ].filter(Boolean);
    let captionSummary;
    if (captionStatus === 'completed') {
      if (linking.heldEditsTotal === 0 && linking.verifiedIntervals === 0) {
        captionSummary = '호스트 문맥 판단 완료 (자막 추가 대상 0편)';
      } else if (linking.comparisonsExecuted === 0 && linking.captionUnavailableConfirmed > 0) {
        captionSummary = `보류 대상 자막 미제공 확인 ${linking.captionUnavailableConfirmed}편 (비교 실행 0편 · 대조 불가)`;
      } else if (linking.verifiedIntervals > 0) {
        captionSummary = `보류 대상 자막 대조 완료 · 편집본 자막 ${linking.editVttsSecured}편 · 원본 자막 ${linking.sourceVttsSecured}편 · 대조 실행 ${linking.comparisonsExecuted}편 · 검증 구간 ${linking.verifiedIntervals}개(${linking.evaluatedVideos}편)`;
      } else {
        captionSummary = `보류 편집본 ${linking.heldEditsTotal}편 자막 비교 완료 · 대조 실행 ${linking.comparisonsExecuted}편 (일치 구간 0개)`;
      }
    } else if (
      linking.editVttsSecured > 0
      || linking.sourceVttsSecured > 0
      || linking.comparisonsExecuted > 0
      || linking.broadComparisonsExecuted > 0
      || linking.verifiedIntervals > 0
      || linking.captionUnavailableConfirmed > 0
      || linking.noSourceCandidatesCount > 0
    ) {
      const baseCounts = `편집본 자막 ${linking.editVttsSecured}편 · 원본 자막 ${linking.sourceVttsSecured}편 · 대조 실행 ${linking.comparisonsExecuted}편 · 검증 구간 ${linking.verifiedIntervals}개(${linking.evaluatedVideos}편)`;
      captionSummary = [baseCounts, ...captionExtras].join(' · ');
    } else if (linking.editsUnreviewed > 0) {
      captionSummary = `호스트 1·2차 검토 대기 ${linking.editsUnreviewed}편 (보류 대상만 선별 검증 예정)`;
    } else if (linking.heldEditsUnchecked > 0) {
      captionSummary = [`보류 편집본 ${linking.heldEditsUnchecked}편 자막 확인 대기`, captionsLimited ? '외부 자막 제한 재개 대기' : ''].filter(Boolean).join(' · ');
    } else {
      captionSummary = captionsLimited ? '외부 자막 제한 재개 대기' : '자막 검증 대기 중';
    }

    // Stage 6: View projection is only 'completed' when web views exist, are NOT stale vs DB, AND catalog + details + host review are complete!
    const hasAnyContent = linking.broadcastsTotal > 0 || counts.total > 0;
    const viewsReady = hasWebViews !== false && hasAnyContent;
    const projectionComplete = Boolean(viewsReady && !staticViewsStale && catalogComplete && detailsComplete && totalUnreviewed === 0 && !scopeFileMismatched && !telemetryChannelMismatch);
    const ab = counts.availabilityBreakdown || {};
    const onlyPrivateDeleted = (ab.private + ab.deleted) > 0
      && (ab.members_only + ab.login_required + ab.unlisted + ab.other_restricted + ab.uncategorized_non_public) === 0;
    const onlyUncategorizedNonPublic = ab.uncategorized_non_public > 0
      && (ab.private + ab.deleted + ab.members_only + ab.login_required + ab.unlisted + ab.other_restricted) === 0;
    let unavailableNote = '';
    if (counts.confirmedUnavailableCount > 0) {
      if (onlyPrivateDeleted) {
        unavailableNote = ` · 비공개·삭제 확인 ${ab.private + ab.deleted}편 별도 구분`;
      } else if (onlyUncategorizedNonPublic) {
        unavailableNote = ` · 비공개·멤버십·접근제한 제외 ${counts.confirmedUnavailableCount}편 별도 구분`;
      } else {
        const parts = [
          ab.private > 0 ? `비공개 ${ab.private}편` : '',
          ab.deleted > 0 ? `삭제 ${ab.deleted}편` : '',
          ab.members_only > 0 ? `멤버십 전용 ${ab.members_only}편` : '',
          ab.login_required > 0 ? `로그인·연령제한 ${ab.login_required}편` : '',
          ab.unlisted > 0 ? `일부공개 ${ab.unlisted}편` : '',
          ab.other_restricted > 0 ? `접근제한 ${ab.other_restricted}편` : '',
          ab.uncategorized_non_public > 0 ? `미분류 제한 ${ab.uncategorized_non_public}편` : '',
        ].filter(Boolean);
        unavailableNote = parts.length
          ? ` · ${parts.join(' · ')} 제외`
          : ` · 비공개·멤버십·접근제한 제외 ${counts.confirmedUnavailableCount}편 별도 구분`;
      }
    }

    return {
      catalog: {
        id: 'catalog',
        label: '1. 영상 목록 수집',
        status: !hasYoutube ? 'skipped' : (catalogComplete ? 'completed' : catalogPartial ? 'partial' : 'pending'),
        summary: !hasYoutube
          ? '유튜브 채널 미설정'
          : catalogComplete
            ? `편집본 ${counts.edits}편 · 다시보기 ${counts.replays}편 목록 확보${unavailableNote}`
            : (resumeState?.nextAt ? `일부 확보 · ${resumeState.nextAt} 이후 이어받기${unavailableNote}` : `일부 확보 (${counts.total}편)${unavailableNote}`),
      },
      details: {
        id: 'details',
        label: '2. 영상 상세정보 수집',
        status: !hasYoutube ? 'skipped' : (detailsComplete ? 'completed' : detailsPartial ? 'partial' : 'pending'),
        summary: detailsComplete
          ? `공개 ${counts.total}편 게시 시각·길이 확보${unavailableNote}`
          : `상세 미확보 ${Math.max(counts.approxCount, counts.detailMissingCount, pendingDetails)}편 (확보 ${Math.max(0, counts.total - counts.detailMissingCount)}/${counts.total}편${unavailableNote})`,
      },
      broadcastRecovery: {
        id: 'broadcastRecovery',
        label: '3. 방송 기록 복원',
        status: recoveryStatus,
        summary: recoverySummary,
      },
      episodeMatching: {
        id: 'episodeMatching',
        label: '4. 원방송 연결',
        status: matchingStatus,
        summary: matchingSummary,
      },
      captionVerification: {
        id: 'captionVerification',
        label: '5. 자막 구간 검증',
        status: captionStatus,
        summary: captionSummary,
      },
      viewProjection: {
        id: 'viewProjection',
        label: '6. 화면 반영',
        status: projectionComplete ? 'completed' : (viewsReady ? 'partial' : 'pending'),
        summary: projectionComplete
          ? '달력·기록 찾기·기간 탐색·타임라인 전체 기간 최신 반영 완료'
          : (viewsReady
              ? (staticViewsStale
                  ? '이전 정적 화면 이후 데이터 변경 감지 (화면 재반영 필요)'
                  : (scopeFileMismatched || telemetryChannelMismatch
                      ? '채널 또는 기간 변경으로 재수집·화면 반영 필요'
                      : '현재 확보분 4개 화면 반영 (미완결 수집 또는 호스트 검토 대기 반영 전)'))
              : '표시할 데이터 대기 중'),
      },
    };
  }

  async function previewSetup({ refresh = true } = {}) {
    const [cfg, envMap, gStatus, savedConsent] = await Promise.all([
      readStreamerConfig(),
      readEnvLocalFn(paths.envLocalPath).catch(() => ({})),
      (refresh || !inspectCache)
        ? inspectGoogleCloudSetupFn({ workspaceDir: workspace }).then((res) => {
            if (res && typeof res === 'object') inspectCache = res;
            return res;
          }).catch(() => inspectCache || getGcloudSnapshot(false))
        : Promise.resolve(inspectCache),
      readWorkspaceGcpConsent(workspace).catch(() => null),
    ]);
    const rawKey = String(envMap?.YOUTUBE_API_KEY || '').trim();
    const activeMasked = String(gStatus?.activeAccountMasked || '');
    const activeFingerprint = String(gStatus?.activeAccountFingerprint || '');
    if (activeFingerprint || activeMasked) {
      lastPreviewContext = {
        accountFingerprint: activeFingerprint,
        accountMasked: activeMasked,
      };
    } else {
      lastPreviewContext = null;
    }
    const matchingConsent = (savedConsent && activeFingerprint && savedConsent.accountFingerprint && savedConsent.accountFingerprint === activeFingerprint)
      ? savedConsent
      : null;
    return {
      ok: true,
      hasApiKey: Boolean(rawKey),
      keyMasked: rawKey ? maskApiKey(rawKey) : '',
      gcloudInstalled: Boolean(gStatus?.installed),
      gcloudLoggedIn: Boolean(gStatus?.hasActiveAccount),
      activeAccountMasked: activeMasked,
      activeAccountFingerprint: activeFingerprint,
      defaultProjectId: String(gStatus?.defaultProjectId || ''),
      projects: Array.isArray(gStatus?.projects) ? gStatus.projects : [],
      dedicatedProjectId: String(gStatus?.dedicatedProjectId || ''),
      recommendedAutoTarget: gStatus?.recommendedAutoTarget || { createNewProject: true, projectId: '' },
      savedConsent: gStatus?.savedConsent || matchingConsent,
      plannedActions: [
        '선택한 Google Cloud 프로젝트에서 YouTube Data API v3 활성화',
        '기존 CVA-Dayline API 키 조회·재사용 또는 YouTube Data API 전용 제한된 새 키 생성 및 로컬 저장(.env.local)',
      ],
      notes: [
        'Google 인증 연동은 본인 Google 계정의 Cloud 프로젝트 선택·API 활성화·키 발급 각각에 대한 명시적 동의가 필요합니다.',
        '로그인 없이도 이미 수집된 달력·기간 탐색·타임라인을 모두 열람할 수 있으며, 공개 자료 수집 옵션으로 진행할 수 있습니다.',
      ],
      consoleUrls: {
        library: YOUTUBE_CONSOLE_LIBRARY_URL,
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
      channelKey: channelScopeKey(cfg?.streamer),
    };
  }

  async function getStatus({ refreshGcloud = false } = {}) {
    const snapState = { ...state };
    const range = currentRangeWindow();
    const [cfg, envMap, daemonState, resumeState, gcloud, artifacts] = await Promise.all([
      readStreamerConfig(),
      readEnvLocalFn(paths.envLocalPath).catch(() => ({})),
      store.getDaemonState().catch(() => null),
      readProgress(resumePath).catch(() => null),
      getGcloudSnapshot(refreshGcloud || snapState.phase === 'awaiting_google_login'),
      readReviewAndSyncArtifacts(),
    ]);

    const streamer = cfg?.streamer || {};
    const scopedComp = await readScopedCompletion(streamer, range);
    const hasYoutube = Boolean(streamer.youtubeChannelId || streamer.youtubeVodChannelId);
    const rawKey = String(envMap?.YOUTUBE_API_KEY || '').trim();
    const hasApiKey = Boolean(rawKey);
    const keyMasked = rawKey ? maskApiKey(rawKey) : '';
    const hasScopeFile = existsSync(scopeStatePath);
    const { counts, linking } = queryArchiveTelemetry(range, artifacts, streamer);
    const stages = buildSixStages({
      hasYoutube,
      counts,
      linking,
      resumeState,
      scopedComp,
      daemonState,
      artifacts: { ...artifacts, hasScopeFile },
      streamer,
      range,
    });
    const jobComplete = Boolean(stages.catalog.status === 'completed' && stages.details.status === 'completed');
    const needsFullCollection = Boolean(hasYoutube && !jobComplete);
    const telemetryBotLimited = Boolean(
      !jobComplete && (
        snapState.botLimited
        || artifacts.syncTelemetry?.providerBlocked
        || artifacts.syncTelemetry?.limited
        || /provider_blocked|provider_cooldown|rate_limited|limited/i.test(
          String(artifacts.syncTelemetry?.stopReason || resumeState?.blockedBy || ''),
        )
      ),
    );

    return {
      ok: true,
      window: range,
      hasYoutube,
      needsFullCollection,
      youtubeBackfillCompleted: jobComplete,
      botLimited: telemetryBotLimited,
      hasApiKey,
      keyMasked,
      gcloudInstalled: Boolean(gcloud?.installed),
      gcloudLoggedIn: Boolean(gcloud?.hasActiveAccount),
      activeAccountMasked: String(gcloud?.activeAccountMasked || ''),
      phase: snapState.phase,
      activeMode: snapState.activeMode,
      message: snapState.message,
      error: snapState.error,
      completedAt: snapState.completedAt,
      consentPreview: snapState.consentPreview,
      counts,
      linking,
      stages,
      resumeNextAt: resumeState?.nextAt || null,
      consoleUrls: {
        library: YOUTUBE_CONSOLE_LIBRARY_URL,
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
    };
  }

  async function runPostSyncRefresh() {
    const cfg = await readStreamerConfig();
    if (cfg?.streamer?.youtubeChannelId || cfg?.streamer?.youtubeVodChannelId) {
      const range = currentRangeWindow();
      await prepareAnnualReview(workspace, range, { rootDir, contextFirst: true }).catch(() => {});
    }
    await onMutated();
  }

  async function runApiSync(apiKey) {
    const cfg = await readStreamerConfig();
    const range = currentRangeWindow();
    state = {
      ...state,
      phase: 'syncing',
      consentPreview: null,
      error: '',
      message: 'YouTube Data API v3로 영상 목록과 상세정보를 수집하고 있습니다...',
    };
    const rangeBoundsOpts = (r) => ({
      cutoffMs: Date.parse(`${r.from}T00:00:00+09:00`),
      youtubeEndMs: Math.min(Date.now(), Date.parse(`${r.end}T23:59:59.999+09:00`)),
    });
    const syncRes = await runSyncOnceFn(workspace, {
      publicOnly: false,
      provider: 'youtube_api',
      youtubeApiKey: apiKey,
      fullBackfill: true,
      syncChzzk: false,
      vodmatchMode: 'auto',
      objectiveOnly: true,
      deferReplayHeuristics: true,
      skipLiveStatsSync: true,
      ...rangeBoundsOpts(range),
      rootDir,
    });
    await runPostSyncRefresh();
    const { isPartial, partialReason, playlists } = evaluateRunPartial(syncRes, cfg?.streamer);
    state.lastRunDiagnostics = { partial: isPartial, reason: partialReason, playlists };
    if (isPartial) {
      const isQuota = /quota/i.test(String(partialReason)) || Boolean(syncRes?.queuedForReset);
      await writeScopedCompletion(cfg?.streamer, range, { catalogComplete: false, partialReason });
      state = {
        ...state,
        phase: 'partial',
        activeMode: 'option_a_login',
        botLimited: false,
        message: isQuota
          ? 'YouTube API 일일 무료 할당량에 도달해 확보된 영상만 저장했습니다. 체크포인트를 보존했으며 할당량 초기화 후 또는 공개 자료 수집으로 이어갈 수 있습니다.'
          : '일부 목록 상한 또는 응답 제한으로 전체 기간 중 일부만 수집했습니다. 체크포인트를 유지한 채 이어서 재개할 수 있습니다.',
        error: redactSecrets(String(partialReason || 'partial_collection')),
        completedAt: null,
      };
      return;
    }
    const completedAt = new Date().toISOString();
    await writeScopedCompletion(cfg?.streamer, range, { catalogComplete: true, completedAt });
    state = {
      ...state,
      phase: 'completed',
      activeMode: 'option_a_login',
      botLimited: false,
      message: '1단계 영상 목록·2단계 상세정보 수집을 완료했습니다. 아래 6단계 현황에서 방송 복원과 원방송 연결 상태를 확인하세요.',
      error: '',
      completedAt,
    };
  }

  async function runKeylessMode(mode) {
    const cfg = await readStreamerConfig();
    const range = currentRangeWindow();
    const isInstant = mode === 'option_c_instant';
    const existingFastCursor = isInstant ? await readJsonSafe(join(paths.stateDir, 'youtube-fast-cursor.json'), null) : null;
    const desiredIncludeShorts = cfg?.streamer?.includeShorts !== false;
    const cursorScopeStr = [cfg?.streamer?.channelId || '', cfg?.streamer?.youtubeChannelId, cfg?.streamer?.youtubeVodChannelId]
      .filter((v, idx) => idx === 0 || Boolean(v))
      .join('/');
    const existingPreviewDone = Boolean(
      isInstant
      && existingFastCursor
      && (!existingFastCursor.channelScope || existingFastCursor.channelScope === cursorScopeStr)
      && existingFastCursor.windowFrom === range.from
      && Boolean(existingFastCursor.includeShorts) === desiredIncludeShorts
      && Boolean(existingFastCursor.previewCompletedAt)
      && !existingFastCursor.completedAt,
    );
    const runPreviewPass = isInstant && !existingPreviewDone;
    state = {
      phase: 'syncing',
      activeMode: mode,
      error: '',
      botLimited: false,
      completedAt: null,
      consentPreview: null,
      lastRunDiagnostics: null,
      message: runPreviewPass
        ? '로그인 없이 공개 목록을 빠르게 적재하고 있습니다. 이후 상세 시각은 백그라운드에서 보강됩니다...'
        : '로그인 없이 공개 목록과 방송·녹화 시각 상세정보를 순차 수집하고 있습니다...',
    };
    const isBotLimitRes = (res, reason) => Boolean(
      res?.youtube?.providerBlocked
      || res?.youtube?.providerCooldown
      || res?.youtube?.limited
      || /provider_blocked|provider_cooldown|rate_limited|limited|blocked|429/i.test(String(reason || '')),
    );
    const rangeBoundsOpts = (r) => ({
      cutoffMs: Date.parse(`${r.from}T00:00:00+09:00`),
      youtubeEndMs: Math.min(Date.now(), Date.parse(`${r.end}T23:59:59.999+09:00`)),
    });
    const canAdvanceKeylessSlice = (res, ev, isPreview) => {
      if (!ev.isPartial || isBotLimitRes(res, ev.partialReason) || res?.youtube?.stagnantListing) return false;
      if (isPreview) {
        return res?.youtube?.cursorAdvanced === true && res?.youtube?.instantPreviewDone !== true;
      }
      if (res?.youtube?.cursorAdvanced === true && ev.partialReason === 'truncated_tabs') return true;
      return Boolean(
        res?.youtube?.listingExhausted === true
        && ev.partialReason === 'detail_missing_ids'
        && Number(res?.youtube?.resolvedPendingDetailsCount || 0) > 0,
      );
    };
    const maxCursorBatches = 15;
    let syncRes = await runSyncOnceFn(workspace, {
      publicOnly: false,
      provider: 'keyless',
      ytdlpSlowEnrich: true,
      ytdlpBackfill: true,
      fullBackfill: true,
      syncChzzk: false,
      vodmatchMode: 'auto',
      objectiveOnly: true,
      deferReplayHeuristics: true,
      maxPlaylistItems: 800,
      ...(runPreviewPass ? { skipWatchEnrich: true, allowApproxPublishedAt: true } : { enrichDelayMs: 250 }),
      skipLiveStatsSync: true,
      ...rangeBoundsOpts(range),
      rootDir,
    });
    await runPostSyncRefresh();
    let evalRes = evaluateRunPartial(syncRes, cfg?.streamer);
    // In FAST/INSTANT mode, advance across >800 pagination cursor slices while progress continues cleanly.
    let cursorBatch = 1;
    while (cursorBatch < maxCursorBatches && canAdvanceKeylessSlice(syncRes, evalRes, runPreviewPass)) {
      cursorBatch += 1;
      syncRes = await runSyncOnceFn(workspace, {
        publicOnly: false,
        provider: 'keyless',
        ytdlpSlowEnrich: true,
        ytdlpBackfill: true,
        fullBackfill: true,
        syncChzzk: false,
        vodmatchMode: 'auto',
        objectiveOnly: true,
        deferReplayHeuristics: true,
        maxPlaylistItems: 800,
        ...(runPreviewPass ? { skipWatchEnrich: true, allowApproxPublishedAt: true } : { enrichDelayMs: 250 }),
        skipLiveStatsSync: true,
        ...rangeBoundsOpts(range),
        rootDir,
      });
      await runPostSyncRefresh();
      evalRes = evaluateRunPartial(syncRes, cfg?.streamer);
    }

    const { isPartial, partialReason, playlists } = evalRes;
    const isBotOrRateLimit = isBotLimitRes(syncRes, partialReason);
    const isStage1Preview = Boolean(
      runPreviewPass
      && syncRes?.youtube?.skippedWatchEnrich === true
      && !isBotOrRateLimit
      && !syncRes?.youtube?.stagnantListing,
    );
    state.lastRunDiagnostics = { partial: isPartial, reason: partialReason, playlists };

    const scheduleBackgroundEnrich = () => {
      if (!(runPreviewPass && enableBackgroundEnrich)) return;
      const bgTimer = setTimeout(() => {
        void (async () => {
          let bgRes = await runSyncOnceFn(workspace, {
            publicOnly: false,
            provider: 'keyless',
            ytdlpSlowEnrich: true,
            ytdlpBackfill: true,
            fullBackfill: true,
            syncChzzk: false,
            vodmatchMode: 'auto',
            objectiveOnly: true,
            deferReplayHeuristics: true,
            maxPlaylistItems: 800,
            enrichDelayMs: 350,
            skipLiveStatsSync: true,
            ...rangeBoundsOpts(range),
            rootDir,
          });
          await runPostSyncRefresh();
          let bgEval = evaluateRunPartial(bgRes, cfg?.streamer);
          let bgLoop = 1;
          while (bgLoop < maxCursorBatches && canAdvanceKeylessSlice(bgRes, bgEval, false)) {
            bgLoop += 1;
            bgRes = await runSyncOnceFn(workspace, {
              publicOnly: false,
              provider: 'keyless',
              ytdlpSlowEnrich: true,
              ytdlpBackfill: true,
              fullBackfill: true,
              syncChzzk: false,
              vodmatchMode: 'auto',
              objectiveOnly: true,
              deferReplayHeuristics: true,
              maxPlaylistItems: 800,
              enrichDelayMs: 350,
              skipLiveStatsSync: true,
              ...rangeBoundsOpts(range),
              rootDir,
            });
            await runPostSyncRefresh();
            bgEval = evaluateRunPartial(bgRes, cfg?.streamer);
          }
          state.lastRunDiagnostics = { partial: bgEval.isPartial, reason: bgEval.partialReason, playlists: bgEval.playlists };
          const bgBlocked = isBotLimitRes(bgRes, bgEval.partialReason);
          if (!bgEval.isPartial) {
            const doneAt = new Date().toISOString();
            await writeScopedCompletion(cfg?.streamer, range, { catalogComplete: true, completedAt: doneAt });
            state = {
              ...state,
              phase: 'completed',
              activeMode: mode,
              botLimited: false,
              error: '',
              completedAt: doneAt,
              message: '공개 영상 목록·상세정보 수집을 마쳤습니다. 아래 6단계 현황에서 방송 복원과 원방송 연결 상태를 확인하세요.',
            };
          } else {
            await writeScopedCompletion(cfg?.streamer, range, { catalogComplete: false, partialReason: bgEval.partialReason });
            state = {
              ...state,
              phase: 'partial',
              activeMode: mode,
              botLimited: bgBlocked,
              message: bgBlocked
                ? '유튜브 무로그인 봇 제한이 걸려 확보된 영상까지만 저장했습니다. 6시간 대기 없이 바로 이어받으려면 아래 [2. Google 공식 무료 API 연결]을 선택해 주세요.'
                : '확보된 영상까지 저장했으며 체크포인트를 유지했습니다. 제한 해제 후 이어서 재개하면 남은 기간이 추가됩니다.',
              error: redactSecrets(String(bgEval.partialReason || 'partial_collection')),
              completedAt: null,
            };
          }
        })().catch(() => {});
      }, 250);
      bgTimer.unref?.();
    };

    if (isStage1Preview) {
      await writeScopedCompletion(cfg?.streamer, range, { catalogComplete: false, completedAt: null, partialReason: partialReason || 'watch_enrich_pending' });
      state = {
        ...state,
        phase: 'partial',
        activeMode: mode,
        botLimited: false,
        message: '1단계 공개 영상 목록 적재를 마쳤습니다. 상세 게시 시각과 원방송 연결 상태를 아래 6단계에서 확인하세요.',
        error: '',
        completedAt: null,
      };
      scheduleBackgroundEnrich();
      return;
    }

    if (isPartial) {
      await writeScopedCompletion(cfg?.streamer, range, { catalogComplete: false, partialReason });
      state = {
        ...state,
        phase: 'partial',
        activeMode: mode,
        botLimited: isBotOrRateLimit,
        message: isBotOrRateLimit
          ? '유튜브 무로그인 봇 제한이 걸려 확보된 영상까지만 저장했습니다. 6시간 대기 없이 바로 이어받으려면 아래 [2. Google 공식 무료 API 연결]을 선택해 주세요.'
          : '확보된 영상까지 저장했으며 체크포인트를 유지했습니다. 제한 해제 후 이어서 재개하면 남은 기간이 추가됩니다.',
        error: redactSecrets(String(partialReason || 'partial_collection')),
        completedAt: null,
      };
      return;
    }
    const completedAt = new Date().toISOString();
    await writeScopedCompletion(cfg?.streamer, range, { catalogComplete: !runPreviewPass, completedAt: runPreviewPass ? null : completedAt });
    state = {
      ...state,
      phase: runPreviewPass ? 'partial' : 'completed',
      activeMode: mode,
      botLimited: false,
      message: runPreviewPass
        ? '1단계 공개 영상 목록 적재를 마쳤습니다. 상세 게시 시각과 원방송 연결 상태를 아래 6단계에서 확인하세요.'
        : '공개 영상 목록·상세정보 수집을 마쳤습니다. 아래 6단계 현황에서 방송 복원과 원방송 연결 상태를 확인하세요.',
      error: '',
      completedAt: runPreviewPass ? null : completedAt,
    };

    scheduleBackgroundEnrich();
  }

  async function executeOptionA({
    apiKey = '',
    openLoginWindow = true,
    forceRelogin = false,
    selectProject = false,
    confirmProjectSetup = false,
    projectId = '',
    createNewProject = false,
    approvedActions = null,
    accountFingerprint = '',
  } = {}) {
    const cleanKey = String(apiKey || '').trim();
    if (cleanKey) {
      state = {
        phase: 'provisioning_key',
        activeMode: 'option_a_login',
        error: '',
        completedAt: null,
        consentPreview: null,
        message: '입력한 YouTube API 키를 확인하고 로컬 워크스페이스에 저장하는 중입니다...',
      };
      await persistApiKeyFn(workspace, cleanKey, { rootDir });
      await runApiSync(cleanKey);
      return;
    }

    const envMap = await readEnvLocalFn(paths.envLocalPath).catch(() => ({}));
    const existingKey = String(envMap?.YOUTUBE_API_KEY || '').trim();
    if (existingKey && !forceRelogin && !selectProject && !confirmProjectSetup) {
      await runApiSync(existingKey);
      return;
    }

    let gcloud = await getGcloudSnapshot(true);
    if (!gcloud.installed && openLoginWindow) {
      state = {
        phase: 'installing_gcloud',
        activeMode: 'option_a_login',
        error: '',
        completedAt: null,
        consentPreview: null,
        message: 'Google Cloud CLI를 작업공간 전용(.tools/google-cloud-sdk)으로 자동 설치하고 있습니다... (전역 PATH/레지스트리 변경 없음)',
      };
      const installed = await ensurePortableGcloudSdkFn(workspace).catch(() => null);
      if (installed?.ok) {
        gcloudCache = { at: 0, value: null };
        gcloud = await getGcloudSnapshot(true);
      }
    }
    if (!gcloud.installed) {
      if (openLoginWindow) {
        await openBrowserUrlFn(YOUTUBE_CONSOLE_CREDENTIALS_URL).catch(() => false);
      }
      state = {
        phase: 'manual_key_required',
        activeMode: 'option_a_login',
        error: '',
        completedAt: null,
        consentPreview: null,
        message: 'Google Cloud CLI를 준비하지 못해 키 발급 페이지 안내를 열었습니다. 발급한 YouTube Data API v3 키를 입력하거나, 로그인 없이 공개 자료 수집을 이용할 수 있습니다.',
      };
      return;
    }

    let didInteractiveLogin = false;
    if (!gcloud.hasActiveAccount || forceRelogin) {
      lastPreviewContext = null;
      inspectCache = null;
      state = {
        phase: 'awaiting_google_login',
        activeMode: 'option_a_login',
        error: '',
        completedAt: null,
        consentPreview: null,
        message: '브라우저에서 Google 로그인 진행 중입니다. 로그인 후 어느 Google Cloud 프로젝트를 사용할지 먼저 확인합니다.',
      };
      if (openLoginWindow) {
        const proc = spawnGcloudBrowserLoginFn({ workspaceDir: workspace });
        activeLogin = proc;
        const loginRes = await proc.done;
        if (activeLogin === proc) activeLogin = null;
        if (!loginRes?.ok) {
          state = {
            phase: 'manual_key_required',
            activeMode: 'option_a_login',
            error: redactSecrets(loginRes?.message || 'GOOGLE_LOGIN_NOT_COMPLETED'),
            completedAt: null,
            consentPreview: null,
            message: 'Google 로그인이 취소되었거나 완료되지 않았습니다. 기존 수집 자료는 그대로 볼 수 있으며, API 키를 직접 입력하거나 공개 자료 수집을 선택할 수 있습니다.',
          };
          return;
        }
        didInteractiveLogin = true;
        gcloudCache = { at: 0, value: null };
      } else {
        return;
      }
    }

    const cleanProj = String(projectId || '').trim();
    const resolvedActions = Array.isArray(approvedActions) ? approvedActions : [];
    const submittedAccountFp = String(accountFingerprint || '').trim();
    const hasExplicitUserSubmission = !didInteractiveLogin && Boolean(confirmProjectSetup || Array.isArray(approvedActions));
    let effectiveCleanProj = cleanProj;
    let effectiveCreateNew = Boolean(createNewProject);
    let effectiveActions = resolvedActions;
    let expectedAccountFp = '';
    if (!hasExplicitUserSubmission) {
      const preview = await previewSetup({ refresh: true });
      const sc = preview?.savedConsent;
      const savedActs = Array.isArray(sc?.approvedActions) ? sc.approvedActions : [];
      const canAutoReuseConsent = Boolean(
        !didInteractiveLogin
        && !selectProject
        && !forceRelogin
        && !cleanProj
        && !createNewProject
        && sc
        && preview?.activeAccountFingerprint
        && sc.accountFingerprint
        && sc.accountFingerprint === preview.activeAccountFingerprint
        && sc.projectId
        && !sc.createNewProject
        && savedActs.includes('select_existing_project')
        && savedActs.includes('enable_youtube_api')
        && savedActs.includes('reuse_existing_key'),
      );
      if (canAutoReuseConsent) {
        effectiveCleanProj = sc.projectId;
        effectiveCreateNew = false;
        effectiveActions = savedActs;
        expectedAccountFp = preview.activeAccountFingerprint;
      } else {
        state = {
          phase: 'awaiting_project_consent',
          activeMode: 'option_a_login',
          error: '',
          completedAt: null,
          consentPreview: preview,
          message: 'Google Cloud 프로젝트 변경 및 API 키 발급 전 사용자 확인이 필요합니다. 사용할 프로젝트와 수행 작업을 확인한 뒤 동의해 주세요.',
        };
        return;
      }
    } else {
      const previewAccountFp = String(lastPreviewContext?.accountFingerprint || '').trim();
      const activeFp = String(gcloud?.activeAccountFingerprint || '').trim();
      const accountConflict = Boolean(
        (previewAccountFp && submittedAccountFp && previewAccountFp !== submittedAccountFp)
        || (previewAccountFp && activeFp && previewAccountFp !== activeFp)
        || (submittedAccountFp && activeFp && submittedAccountFp !== activeFp),
      );
      if (accountConflict) {
        const preview = await previewSetup({ refresh: true });
        state = {
          phase: 'awaiting_project_consent',
          activeMode: 'option_a_login',
          error: 'GCP_ACCOUNT_CHANGED_RECONSENT_REQUIRED',
          completedAt: null,
          consentPreview: preview,
          message: '승인 화면 이후 활성 Google 계정이 변경되었습니다. 현재 계정과 사용할 프로젝트·작업을 다시 확인한 뒤 동의해 주세요.',
        };
        return;
      }
      expectedAccountFp = String(previewAccountFp || submittedAccountFp || '').trim();
    }

    const consentObj = {
      projectId: effectiveCleanProj,
      createNewProject: effectiveCreateNew,
      approvedActions: effectiveActions,
      ...(expectedAccountFp ? { accountFingerprint: expectedAccountFp, expectedAccountFingerprint: expectedAccountFp } : {}),
    };
    state = {
      phase: 'provisioning_key',
      activeMode: 'option_a_login',
      error: '',
      completedAt: null,
      consentPreview: null,
      message: '선택한 Google Cloud 프로젝트에서 YouTube Data API v3 연결 키를 설정하고 있습니다...',
    };
    const setupRes = await runSetupYoutubeKeyFn(workspace, {
      rootDir,
      projectId: effectiveCleanProj,
      createNewProject: effectiveCreateNew,
      allowCreateProject: effectiveCreateNew,
      expectedAccountFingerprint: expectedAccountFp,
      consent: consentObj,
    });
    if (setupRes?.ok) {
      const updatedEnv = await readEnvLocalFn(paths.envLocalPath).catch(() => ({}));
      const provisionedKey = String(updatedEnv?.YOUTUBE_API_KEY || '').trim();
      await runApiSync(provisionedKey);
      return;
    }
    if (setupRes?.mode === 'consent_required') {
      const preview = await previewSetup({ refresh: true });
      state = {
        phase: 'awaiting_project_consent',
        activeMode: 'option_a_login',
        error: redactSecrets(setupRes?.reason || ''),
        completedAt: null,
        consentPreview: preview,
        message: redactSecrets(setupRes?.message || 'Google Cloud 작업 동의가 필요합니다.'),
      };
      return;
    }

    if (setupRes?.reason === 'GCLOUD_AUTH_REQUIRED' && openLoginWindow) {
      lastPreviewContext = null;
      inspectCache = null;
      gcloudCache = { at: 0, value: null };
      state = {
        phase: 'awaiting_google_login',
        activeMode: 'option_a_login',
        error: '',
        completedAt: null,
        consentPreview: null,
        message: 'Google 로그인 만료가 감지되어 다시 로그인을 요청했습니다.',
      };
      const proc = spawnGcloudBrowserLoginFn({ workspaceDir: workspace });
      activeLogin = proc;
      const loginRes = await proc.done;
      if (activeLogin === proc) activeLogin = null;
      if (loginRes?.ok) {
        const preview = await previewSetup({ refresh: true });
        state = {
          phase: 'awaiting_project_consent',
          activeMode: 'option_a_login',
          error: 'GCP_RELOGIN_RECONSENT_REQUIRED',
          completedAt: null,
          consentPreview: preview,
          message: 'Google 재로그인이 완료되었습니다. 새 로그인 세션의 계정과 사용할 Google Cloud 프로젝트·작업 동의를 다시 확인해 주세요.',
        };
        return;
      }
    }

    if (setupRes?.subReason === 'PROJECT_QUOTA_EXCEEDED') {
      const preview = await previewSetup({ refresh: true });
      if (Array.isArray(preview?.projects) && preview.projects.length > 0) {
        state = {
          phase: 'awaiting_project_consent',
          activeMode: 'option_a_login',
          error: 'PROJECT_QUOTA_EXCEEDED',
          completedAt: null,
          consentPreview: preview,
          message: redactSecrets(
            setupRes?.message
            || '이 Google 계정의 새 Cloud 프로젝트 생성 한도에 도달했습니다. 고급 설정에서 기존 프로젝트를 선택해 연결하거나 API 키 입력·무로그인 자동 수집을 이용해 주세요.',
          ),
        };
        return;
      }
    }

    const fallbackUrl = setupRes?.subReason === 'TOS_NOT_ACCEPTED'
      ? (setupRes?.consoleUrls?.terms || setupRes?.consoleUrls?.credentials || YOUTUBE_CONSOLE_CREDENTIALS_URL)
      : (setupRes?.consoleUrls?.credentials || YOUTUBE_CONSOLE_LIBRARY_URL || YOUTUBE_CONSOLE_CREDENTIALS_URL);
    if (openLoginWindow) {
      await openBrowserUrlFn(fallbackUrl).catch(() => false);
    }
    state = {
      phase: 'manual_key_required',
      activeMode: 'option_a_login',
      error: redactSecrets(setupRes?.subReason || setupRes?.reason || ''),
      completedAt: null,
      consentPreview: null,
      message: redactSecrets(
        setupRes?.message
        || 'Google Cloud 약관 동의 또는 프로젝트 권한 확인이 필요합니다. API 키를 직접 입력하거나 공개 자료 수집 옵션을 선택할 수 있습니다.',
      ),
    };
  }

  async function runOptionDLlm() {
    const { runLlmYoutubeFallbackCollect } = await import('./youtube-llm-collect.mjs');
    state = {
      ...state,
      phase: 'syncing',
      activeMode: 'option_d_llm',
      error: '',
      consentPreview: null,
      message: '5순위 AI(LLM) 직접 수집으로 미수집 유튜브 영상 메타데이터·연결을 보강하고 있습니다...',
    };
    const res = await runLlmYoutubeFallbackCollect(workspace, { rootDir });
    await runPostSyncRefresh();
    if (res?.skipped && !res?.ok) {
      state = {
        ...state,
        phase: 'partial',
        activeMode: 'option_d_llm',
        error: redactSecrets(String(res.reason || 'NO_HEADLESS_LLM_CLI_AVAILABLE')),
        message: '로컬에 자동 실행할 LLM CLI(codex·claude·gemini)가 없습니다. AI 채팅 에이전트에서 youtube-missing-export → youtube-import로 미수집 보강을 실행하거나 Google 로그인으로 바로 연결하세요.',
      };
      return;
    }
    if (res?.skipped) {
      state = {
        ...state,
        phase: 'completed',
        activeMode: 'option_d_llm',
        error: '',
        completedAt: new Date().toISOString(),
        message: '보강이 필요한 미수집 유튜브 영상이 없습니다.',
      };
      return;
    }
    const imported = Number(res?.importedCount || 0);
    const rejected = Array.isArray(res?.rejected) ? res.rejected.length : 0;
    state = {
      ...state,
      phase: imported > 0 ? 'completed' : 'partial',
      activeMode: 'option_d_llm',
      error: '',
      completedAt: imported > 0 ? new Date().toISOString() : null,
      message: `AI(LLM) 직접 보강 완료: ${imported}편 반영${rejected > 0 ? ` (검증 미통과 ${rejected}편 제외)` : ''}. 아래 6단계 현황에서 반영 결과를 확인하세요.`,
    };
  }

  function start(payload = {}) {
    const mode = VALID_MODES.has(payload?.mode) ? payload.mode : 'option_a_login';
    const openLoginWindow = payload?.openLoginWindow !== false;
    const forceRelogin = Boolean(payload?.forceRelogin);
    const selectProject = Boolean(payload?.selectProject);
    const confirmProjectSetup = Boolean(payload?.confirmProjectSetup);
    const projectId = String(payload?.projectId || '').trim();
    const createNewProject = Boolean(payload?.createNewProject);
    const apiKey = String(payload?.apiKey || '').trim();
    const approvedActions = Array.isArray(payload?.approvedActions) ? payload.approvedActions : null;
    const accountFingerprint = String(payload?.accountFingerprint || '').trim();

    if (activeTask && ['checking_auth', 'awaiting_google_login', 'syncing', 'provisioning_key'].includes(state.phase)) {
      return getStatus();
    }

    if (mode !== 'option_a_login' && activeLogin?.child) {
      try { activeLogin.child.kill(); } catch {}
      activeLogin = null;
    }

    if (mode === 'option_a_login') {
      state = {
        ...state,
        phase: apiKey ? 'provisioning_key' : 'checking_auth',
        activeMode: 'option_a_login',
        error: '',
        completedAt: null,
        message: apiKey
          ? '입력한 YouTube API 키를 확인하고 로컬 워크스페이스에 저장하는 중입니다...'
          : 'Google 인증 및 Cloud 프로젝트 목록을 확인하고 있습니다...',
      };
    } else {
      state = {
        ...state,
        phase: 'syncing',
        activeMode: mode,
        error: '',
        completedAt: null,
        consentPreview: null,
      };
    }

    const work = (mode === 'option_a_login'
      ? executeOptionA({ apiKey, openLoginWindow, forceRelogin, selectProject, confirmProjectSetup, projectId, createNewProject, approvedActions, accountFingerprint })
      : (mode === 'option_d_llm' ? runOptionDLlm() : runKeylessMode(mode))
    ).catch((err) => {
      state = {
        phase: 'error',
        activeMode: mode,
        message: '수집 중 오류가 발생했습니다. 기존 수집 자료는 그대로 유지되며, 다른 수집 방식을 선택할 수 있습니다.',
        error: redactSecrets(err?.message || String(err)),
        completedAt: null,
        consentPreview: null,
      };
    }).finally(() => {
      if (activeTask === work) activeTask = null;
    });

    activeTask = work;
    return getStatus();
  }

  return {
    getStatus,
    previewSetup,
    start,
    waitForIdle: () => activeTask || Promise.resolve(),
  };
}
