import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';
import { computeAndSaveQuantitativeCurations } from './vodmatch-lite.mjs';
import { runVodMatchVtt } from './vodmatch-vtt.mjs';

export function createSyncDaemon({
  workspace,
  intervalMs = 3_600_000,
  syncFn = runSyncOnce,
  vodmatchVttFn = runVodMatchVtt,
  recomputeCurationsFn = computeAndSaveQuantitativeCurations,
  autoVodmatchVtt = true,
  nowFn = () => Date.now(),
  rootDir = undefined,
} = {}) {
  let inFlight = null;
  let timer = null;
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

  function start({ pollMs = 30_000, runImmediately = false } = {}) {
    stopped = false;
    if (runImmediately) {
      void checkTick({ force: true }).catch(() => {});
    }
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      void checkTick().catch(() => {});
    }, Math.max(50, pollMs));
    if (typeof timer.unref === 'function') timer.unref();
    return () => stop();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    checkTick,
    start,
    stop,
    isRunning() {
      return Boolean(inFlight);
    },
  };
}
