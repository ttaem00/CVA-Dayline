import { createSyncDaemon } from './daemon.mjs';
import { exportStaticSite } from './export-static.mjs';
import { initWorkspace } from './init.mjs';
import { startDaylineServer } from './server.mjs';
import { runSyncOnce } from './sync.mjs';

export async function runSetup(workspaceDir, options = {}) {
  const initResult = await initWorkspace(workspaceDir, options);
  const syncResult = await runSyncOnce(workspaceDir, {
    ...options,
    provider: initResult.collector?.provider || options.provider,
    fullBackfill: true,
  });

  let exportResult = null;
  if (options.exportOutDir) {
    exportResult = await exportStaticSite({
      workspace: workspaceDir,
      outDir: options.exportOutDir,
      basePath: String(options.basePath || ''),
      nowMs: options.nowMs,
      rootDir: options.rootDir,
    });
  }

  let serverInfo = null;
  let stopDaemon = null;
  if (options.serve !== false) {
    const port = options.port !== undefined ? Number(options.port) : 18791;
    const intervalMs = Number(options.intervalMs || 3_600_000);
    const srv = await startDaylineServer({
      workspace: workspaceDir,
      port,
      liveFetch: options.fetchFn ?? fetch,
      rootDir: options.rootDir,
    });
    const daemon = createSyncDaemon({
      workspace: workspaceDir,
      intervalMs,
      rootDir: options.rootDir,
    });
    const stopTimer = daemon.start({ runImmediately: false });
    stopDaemon = async () => {
      stopTimer();
      await srv.close();
    };
    serverInfo = { origin: srv.origin, port: srv.port, intervalMs };
  }

  return {
    ok: true,
    init: initResult,
    sync: syncResult,
    ...(exportResult ? { exportStatic: exportResult } : {}),
    ...(serverInfo ? { server: serverInfo } : {}),
    stop: stopDaemon,
  };
}
