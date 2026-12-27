import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractAndSaveActivities } from './activity-extractor.mjs';
import { pollCafeNoticeBoard } from './cafe-notice-reader.mjs';
import { broadcastTimestamp, pollChzzkLiveStatus, toKstDate, toKstIso } from './chzzk-sync.mjs';
import { importLiveStats } from './live-stats-import.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';
import { computeAndSaveQuantitativeCurations, runVodMatchLite } from './vodmatch-lite.mjs';
import { runVodMatchVtt } from './vodmatch-vtt.mjs';
import { readProgress, writeProgress } from './youtube-retry.mjs';

export function createSyncDaemon({
  workspace,
  intervalMs = 3_600_000,
  // Two 45s timer ticks, with slack below the 120s offline-evidence limit.
  livePollIntervalMs = 75_000,
  liveOpenPollIntervalMs = 75_000,
  cafePollIntervalMs = null,
  youtubeApiKeyFile = '',
  syncFn = runSyncOnce,
  livePollFn = null,
  cafePollFn = pollCafeNoticeBoard,
  importLiveStatsFn = importLiveStats,
  fetchFn = globalThis.fetch,
  vodmatchVttFn = runVodMatchVtt,
  vodmatchLiteFn = runVodMatchLite,
  extractActivitiesFn = extractAndSaveActivities,
  recomputeCurationsFn = computeAndSaveQuantitativeCurations,
  autoVodmatchVtt = true,
  nowFn = () => Date.now(),
  rootDir = undefined,
} = {}) {
  let inFlight = null;
  let liveInFlight = null;
  let cafeInFlight = null;
  let timer = null;
  let liveTimer = null;
  let cafeTimer = null;
  let heartbeatTimer = null;
  let heartbeatWrite = Promise.resolve();
  let lastLivePollMs = 0;
  let lastCafePollMs = 0;
  let lastLiveWasOpen = false;
  let stopped = false;

  // Sync, Cafe and the liveness timer can finish together. Preserve each
  // timestamp and never expose a partially written status to Studio.
  function writeHeartbeat(patch = {}) {
    const now = nowFn();
    heartbeatWrite = heartbeatWrite.then(async () => {
      const paths = resolveWorkspacePaths(workspace);
      await mkdir(paths.stateDir, { recursive: true });
      const hbPath = join(paths.stateDir, 'daemon-heartbeat.json');
      await writeProgress(hbPath, {
        ...await readProgress(hbPath),
        pid: process.pid,
        updatedAt: new Date(now).toISOString(),
        updatedAtMs: now,
        ...patch,
      });
    }).catch(() => {}); // A failed status write must not stop collection.
    return heartbeatWrite;
  }

  async function inspectVodmatchEligibility(hasUpserts) {
    const paths = resolveWorkspacePaths(workspace);
    let streamer = {};
    if (existsSync(paths.configPath)) {
      try {
        const cfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
        streamer = cfg?.streamer || {};
      } catch {
        streamer = {};
      }
    }
    const hasReplayChannel = Boolean(String(streamer?.youtubeVodChannelId || '').trim());
    try {
      const reviewPath = join(paths.stateDir, 'annual-review.json');
      if (existsSync(reviewPath)) {
        const reviewDoc = JSON.parse(await readFile(reviewPath, 'utf8'));
        if (reviewDoc?.mode === 'context-first' && (reviewDoc?.reviewStatus === 'awaiting_host_review' || reviewDoc?.reviewStatus === 'awaiting_youtube_enrichment')) {
          return { eligible: false, reason: reviewDoc.reviewStatus, hasReplayChannel, streamer };
        }
      }
    } catch {}
    if (hasUpserts) {
      return { eligible: true, reason: 'new_upserts', hasReplayChannel, streamer };
    }
    const store = await openDaylineStore(workspace, { rootDir });
    try {
      const row = await store.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM dayline_archive_videos
         WHERE platform = 'youtube'
           AND video_kind IN ('youtube_edit', 'youtube_short')
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND COALESCE(match_status, 'unmatched') NOT IN ('verified', 'verified_broadcast', 'multi_broadcast', 'held')`
      ).first();
      const unlinkedCount = Number(row?.cnt || 0);
      return {
        eligible: unlinkedCount > 0,
        unlinkedCount,
        hasReplayChannel,
        reason: unlinkedCount > 0
          ? (hasReplayChannel ? 'unlinked_edits_present' : 'track_b_unlinked_edits_present')
          : 'all_edits_matched',
        streamer,
      };
    } finally {
      store.close();
    }
  }

  async function checkTick(extraOptions = {}) {
    if (stopped) return { skipped: true, reason: 'stopped' };
    if (inFlight) return inFlight;

    const nowMs = nowFn();
    const store = await openDaylineStore(workspace, { rootDir });
    let state;
    try {
      state = await store.getDaemonState();
    } finally {
      store.close();
    }

    const effectiveNextDue = Math.max(
      Number(state?.next_due_ms || 0),
      Number(state?.quota_backoff_until_ms || 0),
    );
    if (nowMs < effectiveNextDue && !extraOptions.force) {
      return {
        ok: true,
        skipped: true,
        reason: 'not_due',
        nowMs,
        nextDueMs: effectiveNextDue,
      };
    }

    inFlight = (async () => {
      try {
        const result = await syncFn(workspace, {
          ...(youtubeApiKeyFile ? { youtubeApiKeyFile } : {}),
          ...extraOptions,
          nowMs,
          intervalMs,
          rootDir,
        });
        let vodmatchVtt = { skipped: true, reason: 'sync_not_ok' };
        let vodmatchLite = { skipped: true, reason: 'sync_not_ok' };
        let activitiesRefreshed = false;
        let curationRecomputed = false;
        if (autoVodmatchVtt && result?.ok && !result?.skipped) {
          const check = await inspectVodmatchEligibility(Number(result?.upsertedCount || 0) > 0);
          if (check.eligible) {
            if (check.hasReplayChannel) {
              vodmatchVtt = await vodmatchVttFn(workspace, {
                incremental: true,
                nowMs,
                rootDir,
              });
            } else {
              vodmatchVtt = { skipped: true, reason: 'no_replay_channel_track_b' };
            }
            const shouldRefreshDerived = Number(result?.upsertedCount || 0) > 0
              || (vodmatchVtt?.alignedEdits || 0) > 0
              || (vodmatchVtt?.pairedReplays || 0) > 0
              || !check.hasReplayChannel;
            if (shouldRefreshDerived) {
              const postStore = await openDaylineStore(workspace, { rootDir });
              const channelId = check.streamer?.channelId || 'streamer';
              try {
                if (typeof vodmatchLiteFn === 'function') {
                  vodmatchLite = await vodmatchLiteFn(postStore, { channelId, nowMs });
                }
                if (typeof extractActivitiesFn === 'function') {
                  await extractActivitiesFn(postStore, { channelId, nowMs });
                  activitiesRefreshed = true;
                }
                await recomputeCurationsFn(postStore, {
                  channelId,
                  nowMs,
                  workspaceDir: workspace,
                  rootDir,
                });
                curationRecomputed = true;
              } finally {
                postStore.close();
              }
            }
          } else {
            vodmatchVtt = { skipped: true, reason: check.reason };
          }
        }
        await writeHeartbeat({ lastSyncAtMs: nowMs, lastSyncAt: new Date(nowMs).toISOString() });
        return {
          ok: true,
          ran: true,
          recoveredFromSleep: effectiveNextDue > 0 && (nowMs - effectiveNextDue) > intervalMs,
          overdueMs: Math.max(0, nowMs - effectiveNextDue),
          result,
          vodmatchVtt,
          vodmatchLite,
          activitiesRefreshed,
          curationRecomputed,
        };
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  }

  async function checkLiveTick(extraOptions = {}) {
    if (stopped) return { skipped: true, reason: 'stopped' };
    if (liveInFlight) return liveInFlight;

    const nowMs = nowFn();
    const minWaitMs = Math.max(
      15_000,
      Number(lastLiveWasOpen ? (liveOpenPollIntervalMs || 75_000) : (livePollIntervalMs || 75_000)),
    );
    if (!extraOptions.force && lastLivePollMs > 0 && (nowMs - lastLivePollMs) < minWaitMs) {
      return { ok: true, skipped: true, reason: 'live_poll_interval', nowMs };
    }

    liveInFlight = (async () => {
      const paths = resolveWorkspacePaths(workspace);
      const configuredChannel = async () => {
        const cfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
        return String(cfg?.streamer?.channelId || '').trim();
      };
      const channelId = await configuredChannel().catch(() => '');
      if (!/^[0-9a-f]{32}$/i.test(channelId)) {
        return { ok: true, skipped: true, reason: 'no_channel_id' };
      }
      lastLivePollMs = nowMs;
      const sessionPath = join(paths.stateDir, 'live-viewer-session.json');
      let prevSession = { active: false };
      if (existsSync(sessionPath)) {
        try {
          prevSession = JSON.parse(await readFile(sessionPath, 'utf8')) || { active: false };
        } catch (error) {
          // Legacy session files could be interrupted mid-write.
          if (!(error instanceof SyntaxError)) throw error;
        }
      }

      const store = await openDaylineStore(workspace, { rootDir });
      let statusRes = null;
      try {
        statusRes = typeof livePollFn === 'function'
          ? await livePollFn(channelId, { store, fetchFn, nowMs })
          : await pollChzzkLiveStatus(channelId, { store, fetchFn, nowMs });
      } finally {
        store.close();
      }
      if (!['OPEN', 'CLOSE'].includes(statusRes?.status)) {
        return { ok: true, skipped: true, reason: 'live_status_unavailable' };
      }

      if (await configuredChannel() !== channelId) {
        return { ok: true, skipped: true, reason: 'channel_changed' };
      }
      const pending = Array.isArray(prevSession.pendingEnds) ? prevSession.pendingEnds : [];
      const wasActive = prevSession.active && prevSession.channelId === channelId;
      const sameId = !prevSession.liveId || !statusRes.liveId || prevSession.liveId === statusRes.liveId;
      const isSameSession = wasActive && statusRes.status === 'OPEN' && sameId;
      const endedPreviousSession = Boolean(wasActive && !isSameSession);
      if (endedPreviousSession && prevSession.startAt) {
        const startMs = broadcastTimestamp(prevSession.startAt);
        // A replacement stream bounds the previous session, but its own close
        // time cannot describe that previous stream.
        const boundary = broadcastTimestamp(statusRes.status === 'OPEN'
          ? statusRes.openDateKst : sameId ? statusRes.closeDateKst : null);
        const endMs = boundary > startMs && boundary >= prevSession.lastSampleMs && boundary <= nowMs
          ? boundary : nowMs;
        const endAt = toKstIso(endMs);
        if (broadcastTimestamp(endAt) > startMs) {
          pending.push({
            channelId,
            liveId: prevSession.liveId || '',
            localDate: toKstDate(startMs),
            startAt: prevSession.startAt,
            endAt,
            peakViewers: prevSession.peakViewers || null,
            avgViewers: prevSession.sampleCount > 0 ? Math.round(prevSession.sumViewers / prevSession.sampleCount) : null,
            title: prevSession.title || '',
            category: prevSession.category || '',
            tags: prevSession.tags || [],
            changes: prevSession.changes || [],
          });
        }
      }

      let nextSession = { active: false, channelId, lastEndedAtMs: nowMs };

      await mkdir(paths.stateDir, { recursive: true });
      if (statusRes.status === 'OPEN') {
        lastLiveWasOpen = true;
        const ccu = Number(statusRes.concurrentUserCount || 0);
        const openIso = statusRes.openDateKst || null;
        const localDate = toKstDate(openIso) || toKstDate(nowMs);
        const base = isSameSession ? prevSession : {
          active: true,
          channelId,
          liveId: statusRes.liveId || '',
          localDate,
          startAt: openIso,
          peakViewers: 0,
          sumViewers: 0,
          sampleCount: 0,
          title: '',
          category: '',
          tags: [],
          changes: [],
        };
        const changes = Array.isArray(base.changes) ? [...base.changes] : [];
        const nextTitle = statusRes.liveTitle || base.title || '';
        const nextCat = statusRes.liveCategoryValue || base.category || '';
        const nextTags = Array.isArray(statusRes.tags)
          ? [...new Set(statusRes.tags.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 20)
          : (Array.isArray(base.tags) ? base.tags : []);
        const allTagSet = new Set([...(Array.isArray(base.tags) ? base.tags : []), ...nextTags]);
        const nextTagSig = nextTags.join('|');
        const lastChange = changes[changes.length - 1];
        const lastTagSig = Array.isArray(lastChange?.tags) ? lastChange.tags.join('|') : '';
        if ((nextTitle || nextCat || nextTags.length) && (!lastChange || lastChange.title !== nextTitle || lastChange.category !== nextCat || lastTagSig !== nextTagSig)) {
          const openMs = Date.parse(openIso);
          const changeAtMs = !changes.length && Number.isFinite(openMs) && nowMs - openMs <= 180_000
            ? openMs
            : (Number.isFinite(openMs) ? Math.max(openMs, nowMs) : nowMs);
          changes.push({
            at: toKstIso(changeAtMs),
            title: nextTitle,
            category: nextCat,
            ...(nextTags.length ? { tags: nextTags } : {}),
          });
        }
        nextSession = {
          ...base,
          startAt: base.startAt || openIso,
          localDate: toKstDate(base.startAt || openIso) || base.localDate,
          active: true,
          channelId,
          liveId: statusRes.liveId || base.liveId || '',
          lastSampleMs: nowMs,
          currentViewers: ccu,
          peakViewers: Math.max(Number(base.peakViewers || 0), ccu),
          sumViewers: Number(base.sumViewers || 0) + ccu,
          sampleCount: Number(base.sampleCount || 0) + (ccu > 0 ? 1 : 0),
          title: nextTitle,
          category: nextCat,
          activeTags: nextTags,
          tags: [...allTagSet].slice(0, 25),
          changes,
        };
      } else {
        lastLiveWasOpen = false;
      }

      // Commit the transition before importing. Retrying an ended broadcast
      // must not advance its end clock or overwrite a newly opened stream.
      delete nextSession.pendingEnds;
      const saveSession = async remaining => {
        const state = remaining.length ? { ...nextSession, pendingEnds: remaining } : nextSession;
        const tmp = sessionPath + '.' + process.pid + '.tmp';
        await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
        await rename(tmp, sessionPath);
      };
      if (nextSession.active || endedPreviousSession) await saveSession(pending);
      const payload = pending.filter(row => row.channelId === channelId);
      let endedMaterialized = null;
      if (payload.length) {
        endedMaterialized = await importLiveStatsFn(workspace, {
          payload, materializeMissingRecords: true, skipRecompute: false, rootDir, nowMs,
        }).catch(() => null);
        if (endedMaterialized?.ok !== true) {
          return { ok: false, liveStatus: statusRes.status, endedSession: endedPreviousSession,
            reason: 'live_import_pending', pendingCount: payload.length };
        }
        await saveSession(pending.filter(row => row.channelId !== channelId));
      }
      return {
        ok: true,
        liveStatus: statusRes.status,
        ...(nextSession.active ? {
          liveId: nextSession.liveId,
          peakViewers: nextSession.peakViewers,
          sampleCount: nextSession.sampleCount,
          tags: nextSession.tags,
        } : { endedSession: endedPreviousSession }),
        ...(endedMaterialized ? { endedMaterialized } : {}),
      };
    })().finally(() => {
      // Full VOD refresh can take longer than the next live polling interval.
      liveInFlight = null;
    }).then(async result => {
      if (result.endedMaterialized && extraOptions.triggerSyncOnClose !== false) {
        const sync = await checkTick({ force: true }).catch(() => null);
        if (sync) return { ...result, endedSyncTriggered: true, endedSyncResult: sync };
      }
      return result;
    });

    return liveInFlight;
  }

  async function checkCafeTick(extraOptions = {}) {
    if (stopped) return { skipped: true, reason: 'stopped' };
    if (cafeInFlight) return cafeInFlight;
    const nowMs = nowFn();
    const paths = resolveWorkspacePaths(workspace);
    let cafeCfg = {};
    if (existsSync(paths.configPath)) {
      try {
        const cfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
        cafeCfg = cfg?.cafe || {};
      } catch {
        cafeCfg = {};
      }
    }
    if (cafeCfg.enabled !== true || !String(cafeCfg.noticeBoardUrl || '').trim()) {
      return { ok: true, skipped: true, reason: 'cafe_not_enabled' };
    }
    const configuredMs = Math.max(60_000, Number(cafeCfg.pollIntervalMinutes || 30) * 60_000);
    const waitMs = extraOptions.cafePollIntervalMs || cafePollIntervalMs || configuredMs;
    if (!extraOptions.force && lastCafePollMs > 0 && (nowMs - lastCafePollMs) < waitMs) {
      return { ok: true, skipped: true, reason: 'cafe_poll_interval', nowMs };
    }
    cafeInFlight = (async () => {
      lastCafePollMs = nowMs;
      const res = await cafePollFn(workspace, {
        fetchFn,
        rootDir,
        forceRescan: Boolean(extraOptions.forceRescan),
      }).catch((err) => ({ ok: false, reason: err?.message || 'CAFE_WATCH_FAILED' }));
      await writeHeartbeat({ lastCafeCheckAtMs: nowMs, lastCafeCheckAt: new Date(nowMs).toISOString() });
      return res;
    })().finally(() => {
      cafeInFlight = null;
    });
    return cafeInFlight;
  }

  function start({ pollMs = 30_000, runImmediately = false, keepAlive = false } = {}) {
    stopped = false;
    void writeHeartbeat({ startedAt: new Date(nowFn()).toISOString(), intervalMs });
    if (runImmediately) {
      void checkTick({ force: true }).catch(() => {});
      void checkLiveTick({ force: true, triggerSyncOnClose: false }).catch(() => {});
      void checkCafeTick({ force: true }).catch(() => {});
    }
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      void checkTick().catch(() => {});
    }, Math.max(50, pollMs));
    // A standalone daemon can run without an HTTP listener (--port 0).
    if (!keepAlive) timer.unref?.();

    // Studio expires the heartbeat after three minutes. A normal sync can
    // be an hour away, and neither the live nor Cafe poll has to run.
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(writeHeartbeat, 60_000);
    heartbeatTimer.unref?.();

    const adaptiveLiveTickMs = Math.max(50, Math.min(liveOpenPollIntervalMs || 75_000, livePollIntervalMs || 75_000, 45_000));
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = setInterval(() => {
      void checkLiveTick().catch(() => {});
    }, adaptiveLiveTickMs);
    if (typeof liveTimer.unref === 'function') liveTimer.unref();

    if (cafeTimer) clearInterval(cafeTimer);
    cafeTimer = setInterval(() => {
      void checkCafeTick().catch(() => {});
    }, Math.max(60_000, pollMs));
    if (typeof cafeTimer.unref === 'function') cafeTimer.unref();

    return () => stop();
  }

  function stop() {
    stopped = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
    }
    if (cafeTimer) {
      clearInterval(cafeTimer);
      cafeTimer = null;
    }
  }

  return {
    checkTick,
    checkLiveTick,
    checkCafeTick,
    start,
    stop,
    isRunning() {
      return Boolean(inFlight || liveInFlight || cafeInFlight);
    },
  };
}
