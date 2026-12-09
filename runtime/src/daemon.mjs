import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pollChzzkLiveStatus, toKstDate, toKstIso } from './chzzk-sync.mjs';
import { importLiveStats } from './live-stats-import.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';
import { computeAndSaveQuantitativeCurations } from './vodmatch-lite.mjs';
import { runVodMatchVtt } from './vodmatch-vtt.mjs';

export function createSyncDaemon({
  workspace,
  intervalMs = 3_600_000,
  livePollIntervalMs = 120_000,
  liveOpenPollIntervalMs = 75_000,
  youtubeApiKeyFile = '',
  syncFn = runSyncOnce,
  livePollFn = null,
  importLiveStatsFn = importLiveStats,
  fetchFn = globalThis.fetch,
  vodmatchVttFn = runVodMatchVtt,
  recomputeCurationsFn = computeAndSaveQuantitativeCurations,
  autoVodmatchVtt = true,
  nowFn = () => Date.now(),
  rootDir = undefined,
} = {}) {
  let inFlight = null;
  let liveInFlight = null;
  let timer = null;
  let liveTimer = null;
  let lastLivePollMs = 0;
  let lastLiveWasOpen = false;
  let stopped = false;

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
    if (!String(streamer?.youtubeVodChannelId || '').trim()) {
      return { eligible: false, reason: 'no_replay_channel', streamer };
    }
    if (hasUpserts) {
      return { eligible: true, reason: 'new_upserts', streamer };
    }
    const store = await openDaylineStore(workspace, { rootDir });
    try {
      const row = await store.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM dayline_archive_videos
         WHERE platform = 'youtube'
           AND video_kind = 'youtube_edit'
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND COALESCE(match_status, 'unmatched') NOT IN ('verified', 'verified_broadcast', 'multi_broadcast', 'held')`
      ).first();
      const unlinkedCount = Number(row?.cnt || 0);
      return {
        eligible: unlinkedCount > 0,
        unlinkedCount,
        reason: unlinkedCount > 0 ? 'unlinked_edits_present' : 'all_edits_matched',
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
        let curationRecomputed = false;
        if (autoVodmatchVtt && result?.ok && !result?.skipped) {
          const check = await inspectVodmatchEligibility(Number(result?.upsertedCount || 0) > 0);
          if (check.eligible) {
            vodmatchVtt = await vodmatchVttFn(workspace, {
              incremental: true,
              nowMs,
              rootDir,
            });
            if ((vodmatchVtt?.alignedEdits || 0) > 0 || (vodmatchVtt?.pairedReplays || 0) > 0) {
              const postStore = await openDaylineStore(workspace, { rootDir });
              try {
                await recomputeCurationsFn(postStore, {
                  channelId: check.streamer?.channelId || 'streamer',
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
        return {
          ok: true,
          ran: true,
          recoveredFromSleep: effectiveNextDue > 0 && (nowMs - effectiveNextDue) > intervalMs,
          overdueMs: Math.max(0, nowMs - effectiveNextDue),
          result,
          vodmatchVtt,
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
      Number(lastLiveWasOpen ? (liveOpenPollIntervalMs || 75_000) : (livePollIntervalMs || 120_000)),
    );
    if (!extraOptions.force && lastLivePollMs > 0 && (nowMs - lastLivePollMs) < minWaitMs) {
      return { ok: true, skipped: true, reason: 'live_poll_interval', nowMs };
    }

    const paths = resolveWorkspacePaths(workspace);
    let channelId = '';
    if (existsSync(paths.configPath)) {
      try {
        const cfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
        channelId = String(cfg?.streamer?.channelId || '').trim();
      } catch {
        channelId = '';
      }
    }
    if (!/^[0-9a-f]{32}$/i.test(channelId)) {
      return { ok: true, skipped: true, reason: 'no_channel_id' };
    }

    liveInFlight = (async () => {
      lastLivePollMs = nowMs;
      const sessionPath = join(paths.stateDir, 'live-viewer-session.json');
      let prevSession = { active: false };
      if (existsSync(sessionPath)) {
        try { prevSession = JSON.parse(await readFile(sessionPath, 'utf8')) || { active: false }; } catch { prevSession = { active: false }; }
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
      if (!statusRes) {
        return { ok: true, skipped: true, reason: 'live_status_unavailable' };
      }

      const isSameSession = Boolean(
        prevSession.active
        && statusRes.status === 'OPEN'
        && (!prevSession.liveId || !statusRes.liveId || prevSession.liveId === statusRes.liveId),
      );
      const endedPreviousSession = Boolean(
        prevSession.active
        && (
          statusRes.status !== 'OPEN'
          || (prevSession.liveId && statusRes.liveId && prevSession.liveId !== statusRes.liveId)
        ),
      );

      let endedSyncResult = null;
      let endedMaterialized = null;
      if (endedPreviousSession && prevSession.startAt) {
        const finalAvg = prevSession.sampleCount > 0 ? Math.round(prevSession.sumViewers / prevSession.sampleCount) : null;
        const startMs = Date.parse(prevSession.startAt);
        const safeEndMs = Number.isFinite(startMs) ? Math.max(nowMs, startMs + 60_000) : nowMs;
        const endIso = toKstIso(safeEndMs);
        endedMaterialized = await importLiveStatsFn(workspace, {
          payload: [{
            liveId: prevSession.liveId || '',
            localDate: prevSession.localDate || toKstDate(prevSession.startAt) || toKstDate(nowMs),
            startAt: prevSession.startAt,
            endAt: endIso,
            peakViewers: prevSession.peakViewers > 0 ? prevSession.peakViewers : null,
            avgViewers: finalAvg && finalAvg > 0 ? finalAvg : null,
            title: prevSession.title || '',
            category: prevSession.category || '',
            tags: Array.isArray(prevSession.tags) ? prevSession.tags : [],
            changes: Array.isArray(prevSession.changes) ? prevSession.changes : [],
          }],
          materializeMissingRecords: true,
          skipRecompute: false,
          rootDir,
          nowMs,
        }).catch(() => null);
        if (extraOptions.triggerSyncOnClose !== false) {
          endedSyncResult = await checkTick({ force: true }).catch(() => null);
        }
      }

      await mkdir(paths.stateDir, { recursive: true });
      if (statusRes.status === 'OPEN') {
        lastLiveWasOpen = true;
        const ccu = Number(statusRes.concurrentUserCount || 0);
        const openIso = statusRes.openDateKst || toKstIso(nowMs);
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
        const nextSession = {
          ...base,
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
        await writeFile(sessionPath, JSON.stringify(nextSession, null, 2) + '\n', 'utf8');
        return {
          ok: true,
          liveStatus: 'OPEN',
          liveId: nextSession.liveId,
          peakViewers: nextSession.peakViewers,
          sampleCount: nextSession.sampleCount,
          tags: nextSession.tags,
          ...(endedMaterialized ? { endedMaterialized } : {}),
          ...(endedSyncResult ? { endedSyncTriggered: true, endedSyncResult } : {}),
        };
      }

      lastLiveWasOpen = false;
      if (endedPreviousSession || existsSync(sessionPath)) {
        await writeFile(sessionPath, JSON.stringify({ active: false, lastEndedAtMs: nowMs }, null, 2) + '\n', 'utf8');
      }
      return {
        ok: true,
        liveStatus: statusRes.status,
        endedSession: endedPreviousSession,
        ...(endedMaterialized ? { endedMaterialized } : {}),
        ...(endedSyncResult ? { endedSyncTriggered: true, endedSyncResult } : {}),
      };
    })().finally(() => {
      liveInFlight = null;
    });

    return liveInFlight;
  }

  function start({ pollMs = 30_000, runImmediately = false } = {}) {
    stopped = false;
    if (runImmediately) {
      void checkTick({ force: true }).catch(() => {});
      void checkLiveTick({ force: true, triggerSyncOnClose: false }).catch(() => {});
    }
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      void checkTick().catch(() => {});
    }, Math.max(50, pollMs));
    if (typeof timer.unref === 'function') timer.unref();

    const adaptiveLiveTickMs = Math.max(50, Math.min(liveOpenPollIntervalMs || 75_000, livePollIntervalMs || 120_000, Math.max(45_000, pollMs)));
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = setInterval(() => {
      void checkLiveTick().catch(() => {});
    }, adaptiveLiveTickMs);
    if (typeof liveTimer.unref === 'function') liveTimer.unref();

    return () => stop();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
    }
  }

  return {
    checkTick,
    checkLiveTick,
    start,
    stop,
    isRunning() {
      return Boolean(inFlight || liveInFlight);
    },
  };
}
