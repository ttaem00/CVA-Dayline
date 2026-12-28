import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractAndSaveActivities } from './activity-extractor.mjs';
import { applyCuratedActivities, exportCurationCorpus, isExplicitStandaloneEdit } from './curate.mjs';
import { recoverPreHistoryDedicatedReplays } from './chzzk-sync.mjs';
import { exportStaticSite } from './export-static.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';
import { computeAndSaveQuantitativeCurations, runVodMatchLite } from './vodmatch-lite.mjs';
import { isStandaloneMusicOrOffstream, runVodMatchVtt } from './vodmatch-vtt.mjs';

async function healFalseStandaloneLocksAndAudit(paths, { rootDir, reverifyLocks = true } = {}) {
  const store = await openDaylineStore(paths.root, { rootDir });
  try {
    let activityNames = [];
    try {
      activityNames = store.sqlite.prepare(`SELECT title FROM dayline_activities WHERE withdrawn = 0`).all().map((a) => String(a.title || '').trim()).filter(Boolean);
    } catch { activityNames = []; }

    const editRows = store.sqlite.prepare(
      `SELECT v.video_id, v.title, v.video_kind, v.match_status, v.metadata_json,
              EXISTS (
                SELECT 1 FROM dayline_archive_relations r
                WHERE r.platform = 'youtube' AND r.video_id = v.video_id AND r.relation = 'broadcast_edit'
              ) AS has_edit_rel
         FROM dayline_archive_videos v
        WHERE v.platform = 'youtube' AND v.video_kind IN ('youtube_edit', 'youtube_short')
          AND COALESCE(v.playback_status, '') <> 'withdrawn'
          AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1`,
    ).all();

    let unlockedCount = 0;
    let unmatchedEdits = 0;
    let dateOnlyEdits = 0;
    let standaloneEdits = 0;
    let standaloneShorts = 0;
    const stillUnmatchedSet = new Set();
    const updates = [];

    for (const row of editRows) {
      let meta = {};
      try { meta = JSON.parse(row.metadata_json || '{}') || {}; } catch { meta = {}; }
      const isShort = row.video_kind === 'youtube_short' || Boolean(meta.isShort);
      const status = String(row.match_status || meta.matchStatus || 'unmatched');
      const isExplicitStandalone = isStandaloneMusicOrOffstream(row.title || '', { activityNames })
        || (!isStandaloneMusicOrOffstream(row.title || '', { activityNames }) && isExplicitStandaloneEdit(row.title || '', '') && !/\blive\s*clip\b|라이브\s*클립/i.test(String(row.title || '')));
      const isProtected = Boolean(meta.managerLocked || status === 'held');
      const hasBroadcastLink = Boolean(row.has_edit_rel) || ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'].includes(status);

      if (isExplicitStandalone && !hasBroadcastLink) {
        if (isShort) standaloneShorts += 1;
        else standaloneEdits += 1;
        if (reverifyLocks && !isProtected && meta.agentStandaloneLocked !== true) {
          meta.agentStandaloneLocked = true;
          meta.standaloneKind = 'music_or_offstream';
          updates.push([JSON.stringify(meta), row.video_id]);
        }
      }
      if (!isShort && status === 'date_only') dateOnlyEdits += 1;
      if (!hasBroadcastLink && !isProtected && !isExplicitStandalone) {
        if (!isShort) unmatchedEdits += 1;
        stillUnmatchedSet.add(row.video_id);
        if (reverifyLocks && meta.agentStandaloneLocked === true) {
          delete meta.agentStandaloneLocked;
          delete meta.standaloneKind;
          updates.push([JSON.stringify(meta), row.video_id]);
          unlockedCount += 1;
        }
      }
    }

    if (updates.length) {
      await store.withTransaction(async () => {
        const stmt = store.sqlite.prepare(
          `UPDATE dayline_archive_videos SET metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`,
        );
        for (const [metaJson, vid] of updates) stmt.run(metaJson, vid);
      });
    }

    const unlinkedReplaysRow = store.sqlite.prepare(
      `SELECT COUNT(*) AS cnt FROM dayline_archive_videos v
        WHERE v.platform = 'youtube' AND v.video_kind = 'youtube_full_replay'
          AND COALESCE(v.playback_status, '') <> 'withdrawn'
          AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1
          AND NOT EXISTS (
            SELECT 1 FROM dayline_archive_relations r
            WHERE r.platform = 'youtube' AND r.video_id = v.video_id AND r.relation = 'broadcast_replay'
          )`,
    ).get();

    const uncuratedRow = store.sqlite.prepare(
      `SELECT COUNT(*) AS cnt FROM broadcast_records b
        WHERE NOT COALESCE(json_extract(b.details_json, '$.withdrawn'), 0)
          AND NOT EXISTS (
            SELECT 1 FROM dayline_curations c
            WHERE c.broadcast_key = CASE
              WHEN json_extract(b.details_json, '$.broadcastId') IS NOT NULL AND json_extract(b.details_json, '$.broadcastId') <> ''
                THEN json_extract(b.details_json, '$.broadcastId')
              WHEN b.record_id GLOB '[1-9]*' THEN 'chzzk:' || b.record_id
              ELSE 'record:' || b.source || ':' || b.record_id
            END
            AND c.curation_source IN ('llm_blind', 'hybrid', 'manager')
            AND COALESCE(c.display_title, '') <> ''
            AND COALESCE(NULLIF(c.what_happened, ''), c.why_watch, '') <> ''
          )`,
    ).get();

    const quantSummaryRow = store.sqlite.prepare(
      `SELECT COUNT(*) AS cnt FROM dayline_curations
        WHERE withdrawn = 0 AND curation_source = 'quantitative' AND COALESCE(what_happened, '') <> ''`,
    ).get();

    const shortsRows = editRows.filter((r) => r.video_kind === 'youtube_short');
    const unmatchedShorts = shortsRows.filter((s) =>
      stillUnmatchedSet.has(s.video_id),
    ).length;

    return {
      unlockedCount,
      stillUnmatchedSet,
      audit: {
        totalEdits: editRows.filter((r) => r.video_kind === 'youtube_edit').length,
        unmatchedEdits,
        standaloneEdits,
        dateOnlyEdits,
        totalShorts: shortsRows.length,
        unmatchedShorts,
        standaloneShorts,
        unlinkedReplays: Number(unlinkedReplaysRow?.cnt || 0),
        uncuratedBroadcasts: Number(uncuratedRow?.cnt || 0),
        quantitativeWithSummaryBroadcasts: Number(quantSummaryRow?.cnt || 0),
      },
    };
  } finally {
    store.close();
  }
}

async function scrubCheckpointUnmatched(paths, stillUnmatchedSet) {
  const checkpointPath = join(paths.stateDir, 'auto-curate-checkpoint.json');
  if (!existsSync(checkpointPath) || !stillUnmatchedSet?.size) return;
  try {
    const parsed = JSON.parse(await readFile(checkpointPath, 'utf8'));
    if (!parsed || !Array.isArray(parsed.completedEditIds)) return;
    const filtered = parsed.completedEditIds.filter((id) => !stillUnmatchedSet.has(id));
    if (filtered.length !== parsed.completedEditIds.length) {
      await writeFile(
        checkpointPath,
        JSON.stringify({ ...parsed, completedEditIds: filtered }, null, 2) + '\n',
        'utf8',
      );
    }
  } catch { /* ignore malformed checkpoint */ }
}

async function exportStaticAndSyncLocalSeed({ workspace, exportOut, basePath, rootDir }) {
  if (!exportOut) return null;
  const resolvedOut = resolve(exportOut);
  await mkdir(resolvedOut, { recursive: true });
  const exportSiteRes = await exportStaticSite({
    workspace,
    outDir: resolvedOut,
    basePath: String(basePath || ''),
    rootDir,
  });
  const seedSrc = join(resolvedOut, 'data', 'public-seed.json.gz');
  if (existsSync(seedSrc)) {
    const seedDstDir = join(workspace, 'seed');
    await mkdir(seedDstDir, { recursive: true });
    await copyFile(seedSrc, join(seedDstDir, 'public-seed.json.gz'));
  }
  return exportSiteRes;
}

export const AUTO_CURATE_PROVIDERS = ['auto', 'codex', 'claude', 'gemini'];

export function extractJsonFromLlmText(rawText = '') {
  let text = String(rawText || '').trim();
  if (!text) throw new Error('LLM_EMPTY_RESPONSE');
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    text = text.slice(start, end + 1);
  }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LLM_INVALID_JSON_OBJECT');
  }
  return parsed;
}

let curationGuide;

export function buildAutoCurationPrompt(corpus) {
  curationGuide ??= readFileSync(new URL('../prompts/activity-curation-prompt.md', import.meta.url), 'utf8').trim();
  const payload = {
    packOverviewOnly: Boolean(corpus.packOverviewOnly),
    streamer: corpus.streamer || {},
    observedRawCategories: corpus.llmOptimizationSignals?.observedRawCategories || [],
    crypticOrMultiPartBroadcasts: corpus.llmOptimizationSignals?.crypticOrMultiPartBroadcasts || [],
    currentActivities: corpus.currentActivities || [],
    candidateSignals: corpus.candidateSignals || {},
    broadcasts: corpus.broadcasts || [],
    youtubeEdits: corpus.youtubeEdits || [],
  };
  return [
    curationGuide,
    '',
    'Important: Do NOT run any shell commands, file reads, or external tools. All required evidence is provided in Input JSON below. Output ONLY the single valid JSON object.',
    '',
    'Input JSON:',
    JSON.stringify(payload),
  ].join('\n');
}

function quoteWinCmdArg(arg) {
  const s = String(arg ?? '');
  if (s === '' || /[\s"&|<>()^%!]/.test(s)) {
    return `"${s.replace(/"/g, '\\"')}"`;
  }
  return s;
}

function runProcessWithStdin(cmd, args, { stdinText = '', cwd = process.cwd(), timeoutMs = 300_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmd);
    const spawnCmd = isWinCmd ? (process.env.ComSpec || 'cmd.exe') : cmd;
    const cmdLine = [quoteWinCmdArg(cmd), ...args.map(quoteWinCmdArg)].join(' ');
    const spawnArgs = isWinCmd ? ['/d', '/s', '/c', `"${cmdLine}"`] : args;
    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      shell: false,
      windowsVerbatimArguments: isWinCmd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (process.platform === 'win32' && child.pid) {
        try {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch { /* ignore cleanup failure */ }
      }
      child.kill();
      rejectPromise(new Error(`LLM_CLI_TIMEOUT:${cmd}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

export async function resolveInstalledLlm(requested = 'auto') {
  const norm = String(requested || 'auto').trim().toLowerCase();
  if (!AUTO_CURATE_PROVIDERS.includes(norm)) {
    throw new Error(`UNSUPPORTED_AUTO_CURATE_LLM:${norm}`);
  }
  const order = norm === 'auto' ? ['codex', 'claude', 'gemini'] : [norm];
  for (const candidate of order) {
    const bins = process.platform === 'win32' ? [`${candidate}.cmd`, candidate] : [candidate];
    for (const bin of bins) {
      try {
        const probe = await runProcessWithStdin(bin, ['--version'], { timeoutMs: 8000 });
        if (probe.code === 0) return { provider: candidate, cmd: bin };
      } catch { /* try next */ }
    }
  }
  throw new Error(norm === 'auto' ? 'NO_HEADLESS_LLM_CLI_AVAILABLE' : `LLM_CLI_UNAVAILABLE:${norm}`);
}

export async function invokeHeadlessLlm(resolved, prompt, workspaceDir, { timeoutMs = 300_000 } = {}) {
  const { provider, cmd } = typeof resolved === 'string' ? { provider: resolved, cmd: resolved } : resolved;
  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const tmpDir = await mkdtemp(join(tmpdir(), 'cva-dayline-llm-'));
    try {
      if (provider === 'codex') {
        const outFile = join(tmpDir, 'codex-last-message.txt');
        const res = await runProcessWithStdin(
          cmd,
          ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-c', 'model_reasoning_effort=low', '--color', 'never', '-o', outFile, '-'],
          { stdinText: prompt, cwd: tmpDir, timeoutMs },
        );
        if (res.code !== 0) {
          throw new Error(`CODEX_EXEC_FAILED:${res.code}:${res.stderr.slice(0, 240)}`);
        }
        if (existsSync(outFile)) {
          return await readFile(outFile, 'utf8');
        }
        return res.stdout;
      }
      if (provider === 'claude') {
        const res = await runProcessWithStdin(
          cmd,
          ['-p', '--output-format', 'text'],
          { stdinText: prompt, cwd: tmpDir, timeoutMs },
        );
        if (res.code !== 0) {
          throw new Error(`CLAUDE_EXEC_FAILED:${res.code}:${res.stderr.slice(0, 240)}`);
        }
        return res.stdout;
      }
      if (provider === 'gemini') {
        const res = await runProcessWithStdin(
          cmd,
          ['-p', 'Read the prompt on stdin and output ONLY the single valid JSON object matching the schema.', '--output-format', 'text'],
          { stdinText: prompt, cwd: tmpDir, timeoutMs },
        );
        if (res.code !== 0) {
          throw new Error(`GEMINI_EXEC_FAILED:${res.code}:${res.stderr.slice(0, 240)}`);
        }
        return res.stdout;
      }
      throw new Error(`UNSUPPORTED_AUTO_CURATE_LLM:${provider}`);
    } catch (err) {
      const isTimeout = String(err?.message || '').startsWith('LLM_CLI_TIMEOUT:');
      if (isTimeout && attempt < maxAttempts) continue;
      throw err;
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  throw new Error(`LLM_CLI_TIMEOUT:${cmd}`);
}

export async function runAutoCurate(workspaceDir, {
  llm = 'auto',
  skipSync = false,
  skipVodmatch = false,
  runVodmatch = false,
  full = true,
  lokiReportsDir = '',
  vodmatchMode = '',
  youtubeApiKeyFile = '',
  maxBroadcasts = 20,
  maxEdits = 12,
  maxBatches = 45,
  exportOut = '',
  basePath = '',
  timeoutMs = 300_000,
  rootDir = undefined,
  nowMs = Date.now(),
  llmRunner = null,
  vodmatchFn = null,
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  let syncResult = null;
  if (!skipSync) {
    syncResult = await runSyncOnce(paths.root, {
      ...(lokiReportsDir ? { lokiReportsDir } : {}),
      ...(vodmatchMode ? { vodmatchMode } : {}),
      ...(youtubeApiKeyFile ? { youtubeApiKeyFile } : {}),
      rootDir,
      nowMs,
    });
  }

  let vodmatchResult = null;
  if (!skipVodmatch && (!skipSync || runVodmatch || typeof vodmatchFn === 'function')) {
    const vmRunner = typeof vodmatchFn === 'function' ? vodmatchFn : runVodMatchVtt;
    try {
      vodmatchResult = await vmRunner(paths.root, {
        incremental: true,
        softFail: true,
        maxEdits: full ? 450 : 15,
        maxReplays: full ? 500 : 15,
        maxFetches: full ? 900 : 32,
        maxAudioSources: full ? 8 : 4,
        rootDir,
        nowMs,
      });
    } catch {
      vodmatchResult = { ok: false, softFailed: true };
    }
  }

  if (full) {
    const checkpointPath = join(paths.stateDir, 'auto-curate-checkpoint.json');
    let checkpoint = { packOverviewDone: false, completedBroadcastKeys: [], completedEditIds: [], batchesCompleted: 0 };
    if (existsSync(checkpointPath)) {
      try {
        const parsed = JSON.parse(await readFile(checkpointPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          checkpoint = {
            packOverviewDone: Boolean(parsed.packOverviewDone),
            completedBroadcastKeys: Array.isArray(parsed.completedBroadcastKeys) ? parsed.completedBroadcastKeys : [],
            completedEditIds: Array.isArray(parsed.completedEditIds) ? parsed.completedEditIds : [],
            batchesCompleted: Number(parsed.batchesCompleted || 0),
          };
        }
      } catch { /* start fresh checkpoint */ }
    }
    const writeCheckpoint = async () => {
      await mkdir(paths.stateDir, { recursive: true });
      await writeFile(checkpointPath, JSON.stringify({ ...checkpoint, updatedAt: new Date(nowMs).toISOString() }, null, 2) + '\n', 'utf8');
    };

    const healed = await healFalseStandaloneLocksAndAudit(paths, { rootDir, reverifyLocks: true });
    const seenBroadcastKeys = new Set(checkpoint.completedBroadcastKeys);
    const seenEditIds = new Set(
      checkpoint.completedEditIds.filter((id) => !healed.stillUnmatchedSet.has(id)),
    );
    const sessionSeenEditIds = new Set(seenEditIds);
    checkpoint.completedEditIds = [...seenEditIds];
    let resolved = null;
    const ensureLlm = async () => {
      if (!resolved) {
        resolved = typeof llmRunner === 'function' ? { provider: String(llm || 'custom'), cmd: '' } : await resolveInstalledLlm(llm);
      }
      return resolved;
    };
    const invokePass = async (corpus) => {
      const r = await ensureLlm();
      const prompt = buildAutoCurationPrompt(corpus);
      const rawResponse = typeof llmRunner === 'function'
        ? await llmRunner({ prompt, corpus, provider: r.provider, workspace: paths.root })
        : await invokeHeadlessLlm(r, prompt, paths.root, { timeoutMs });
      return extractJsonFromLlmText(rawResponse);
    };

    let llmCalls = 0;
    const batchApplies = [];
    if (!checkpoint.packOverviewDone) {
      const overviewRes = await exportCurationCorpus(paths.root, {
        packOverviewOnly: true,
        maxBroadcasts: Math.min(maxBroadcasts, 25),
        maxEdits: 0,
        rootDir,
        nowMs,
      });
      if (overviewRes.hasWork) {
        const overviewPlan = await invokePass(overviewRes.corpus);
        llmCalls += 1;
        batchApplies.push(await applyCuratedActivities(paths.root, {
          payload: Array.isArray(overviewPlan?.activities) ? overviewPlan : { activities: [], ...overviewPlan },
          replaceAuto: false,
          rootDir,
          nowMs,
        }));
      }
      checkpoint.packOverviewDone = true;
      await writeCheckpoint();
    }

    const batchLimit = Math.max(1, Number(maxBatches || 45));
    for (let passIdx = 0; passIdx < batchLimit; passIdx += 1) {
      const batchRes = await exportCurationCorpus(paths.root, {
        incrementalOnly: true,
        maxBroadcasts,
        maxEdits,
        excludeBroadcastKeys: seenBroadcastKeys,
        excludeEditIds: sessionSeenEditIds,
        rootDir,
        nowMs,
      });
      if (!batchRes.hasWork) break;
      const batchPlan = await invokePass(batchRes.corpus);
      llmCalls += 1;
      batchApplies.push(await applyCuratedActivities(paths.root, {
        payload: Array.isArray(batchPlan?.activities) ? batchPlan : { activities: [], ...batchPlan },
        replaceAuto: false,
        rootDir,
        nowMs,
      }));
      const postBatch = await healFalseStandaloneLocksAndAudit(paths, { rootDir, reverifyLocks: false });
      for (const b of batchRes.corpus.broadcasts || []) seenBroadcastKeys.add(b.broadcastKey);
      for (const e of batchRes.corpus.youtubeEdits || []) {
        sessionSeenEditIds.add(e.videoId);
        if (!postBatch.stillUnmatchedSet.has(e.videoId)) seenEditIds.add(e.videoId);
      }
      checkpoint.completedBroadcastKeys = [...seenBroadcastKeys];
      checkpoint.completedEditIds = [...seenEditIds];
      checkpoint.batchesCompleted += 1;
      await writeCheckpoint();
    }

    const vodmatchChanged = Number(vodmatchResult?.alignedEdits || 0) > 0 || Number(vodmatchResult?.pairedReplays || 0) > 0;
    let quantRes = null;
    if (llmCalls > 0 || vodmatchChanged) {
      const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
      const store = await openDaylineStore(paths.root, { rootDir });
      try {
        quantRes = await computeAndSaveQuantitativeCurations(store, {
          channelId: wsCfg?.streamer?.channelId || 'streamer',
          nowMs,
          workspaceDir: paths.root,
          rootDir,
        });
        if (vodmatchChanged) {
          await extractAndSaveActivities(store, {
            channelId: wsCfg?.streamer?.channelId || 'streamer',
            nowMs,
            workspaceDir: paths.root,
            rootDir,
          });
        }
      } finally {
        store.close();
      }
    }

    const exportSiteRes = await exportStaticAndSyncLocalSeed({
      workspace: paths.root,
      exportOut,
      basePath,
      rootDir,
    });

    return {
      ok: true,
      skipped: llmCalls === 0,
      ...(llmCalls === 0 ? { reason: 'no_uncurated_items' } : {}),
      full: true,
      provider: resolved?.provider || String(llm || 'auto'),
      llmCalls,
      batchesCompleted: checkpoint.batchesCompleted,
      workspace: paths.root,
      sync: syncResult,
      ...(vodmatchResult ? { vodmatchVtt: vodmatchResult } : {}),
      appliedBatches: batchApplies,
      ...(quantRes ? { quantitativeCuration: quantRes } : {}),
      ...(exportSiteRes ? { exported: exportSiteRes } : {}),
    };
  }

  const exportRes = await exportCurationCorpus(paths.root, {
    incrementalOnly: true,
    maxBroadcasts,
    maxEdits,
    rootDir,
    nowMs,
  });

  if (!exportRes.hasWork) {
    const exportSiteRes = await exportStaticAndSyncLocalSeed({
      workspace: paths.root,
      exportOut,
      basePath,
      rootDir,
    });
    return {
      ok: true,
      skipped: true,
      reason: 'no_uncurated_items',
      llmCalls: 0,
      workspace: paths.root,
      sync: syncResult,
      ...(vodmatchResult ? { vodmatchVtt: vodmatchResult } : {}),
      corpusCounts: exportRes.counts,
      ...(exportSiteRes ? { exported: exportSiteRes } : {}),
    };
  }

  const prompt = buildAutoCurationPrompt(exportRes.corpus);
  const resolved = typeof llmRunner === 'function' ? { provider: String(llm || 'custom'), cmd: '' } : await resolveInstalledLlm(llm);
  const provider = resolved.provider;
  const rawResponse = typeof llmRunner === 'function'
    ? await llmRunner({ prompt, corpus: exportRes.corpus, provider, workspace: paths.root })
    : await invokeHeadlessLlm(resolved, prompt, paths.root, { timeoutMs });

  const plan = extractJsonFromLlmText(rawResponse);
  const applyRes = await applyCuratedActivities(paths.root, {
    payload: Array.isArray(plan?.activities) ? plan : { activities: [], ...plan },
    replaceAuto: false,
    rootDir,
    nowMs,
  });

  const exportSiteRes = await exportStaticAndSyncLocalSeed({
    workspace: paths.root,
    exportOut,
    basePath,
    rootDir,
  });

  return {
    ok: true,
    skipped: false,
    provider,
    llmCalls: 1,
    workspace: paths.root,
    sync: syncResult,
    ...(vodmatchResult ? { vodmatchVtt: vodmatchResult } : {}),
    corpusCounts: exportRes.counts,
    applied: applyRes,
    ...(exportSiteRes ? { exported: exportSiteRes } : {}),
  };
}

export async function runReconcile(workspaceDir, {
  months = 12,
  llm = 'none',
  skipSync = false,
  reverifyLocks = true,
  exportOut = '',
  basePath = '',
  timeoutMs = 300_000,
  rootDir = undefined,
  nowMs = Date.now(),
  llmRunner = null,
  vodmatchFn = null,
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const before = await healFalseStandaloneLocksAndAudit(paths, { rootDir, reverifyLocks });
  await scrubCheckpointUnmatched(paths, before.stillUnmatchedSet);

  let syncResult = null;
  if (!skipSync) {
    syncResult = await runSyncOnce(paths.root, { rootDir, nowMs });
  }

  let liteResult = null;
  let preHistoryResult = null;
  const liteStore = await openDaylineStore(paths.root, { rootDir });
  try {
    const wsCfgPre = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
    if (wsCfgPre?.streamer?.youtubeVodChannelId) {
      preHistoryResult = await recoverPreHistoryDedicatedReplays(liteStore, {
        youtubeVodChannelId: wsCfgPre.streamer.youtubeVodChannelId,
        nowMs,
      });
    }
    liteResult = await runVodMatchLite(liteStore, { nowMs, rootDir });
  } finally {
    liteStore.close();
  }

  const vmRunner = typeof vodmatchFn === 'function' ? vodmatchFn : runVodMatchVtt;
  let vodmatchVtt = null;
  try {
    vodmatchVtt = await vmRunner(paths.root, {
      months: Math.max(1, Number(months) || 12),
      incremental: true,
      reverify: Boolean(reverifyLocks),
      softFail: true,
      maxEdits: 450,
      maxReplays: 500,
      maxFetches: 900,
      maxAudioSources: 8,
      rootDir,
      nowMs,
    });
  } catch {
    vodmatchVtt = { ok: false, softFailed: true };
  }

  const cleanLlm = String(llm || 'none').trim().toLowerCase();
  const changedByMatch = Number(vodmatchVtt?.alignedEdits || 0) > 0
    || Number(vodmatchVtt?.pairedReplays || 0) > 0
    || Number(liteResult?.linkedCount || liteResult?.linked || 0) > 0
    || Number(preHistoryResult?.recoveredCount || 0) > 0;

  let curateResult = null;
  let corpusInfo = null;
  let exported = null;
  const corpusPath = join(paths.stateDir, 'reconcile-corpus.json');

  if (cleanLlm && cleanLlm !== 'none') {
    curateResult = await runAutoCurate(paths.root, {
      llm: cleanLlm,
      skipSync: true,
      skipVodmatch: true,
      full: true,
      exportOut,
      basePath,
      timeoutMs,
      rootDir,
      nowMs,
      llmRunner,
    });
    exported = curateResult?.exported || null;
  } else {
    if (changedByMatch || syncResult) {
      const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
      const store = await openDaylineStore(paths.root, { rootDir });
      try {
        const ctx = { channelId: wsCfg?.streamer?.channelId || 'streamer', nowMs, workspaceDir: paths.root, rootDir };
        await computeAndSaveQuantitativeCurations(store, ctx);
        await extractAndSaveActivities(store, ctx);
      } finally {
        store.close();
      }
    }
    corpusInfo = await exportCurationCorpus(paths.root, {
      incrementalOnly: true,
      maxBroadcasts: 25,
      maxEdits: 30,
      outPath: corpusPath,
      rootDir,
      nowMs,
    });
    exported = await exportStaticAndSyncLocalSeed({
      workspace: paths.root,
      exportOut,
      basePath,
      rootDir,
    });
  }

  const after = await healFalseStandaloneLocksAndAudit(paths, { rootDir, reverifyLocks: false });
  return {
    ok: true,
    workspace: paths.root,
    llm: cleanLlm || 'none',
    unlockedFalseStandalone: before.unlockedCount,
    before: before.audit,
    after: after.audit,
    healedEdits: Math.max(0, before.audit.unmatchedEdits - after.audit.unmatchedEdits),
    healedReplays: Math.max(0, before.audit.unlinkedReplays - after.audit.unlinkedReplays),
    sync: syncResult,
    vodmatchLite: liteResult,
    vodmatchVtt,
    ...(vodmatchVtt?.vodmatchSummary ? { vodmatchSummary: vodmatchVtt.vodmatchSummary } : {}),
    ...(curateResult ? { autoCurate: { ok: curateResult.ok, skipped: curateResult.skipped, llmCalls: curateResult.llmCalls } } : {}),
    ...(corpusInfo ? { reconcileCorpusPath: corpusPath, hasRemainingLlmWork: Boolean(corpusInfo.hasWork), corpusCounts: corpusInfo.counts } : {}),
    ...(exported ? { exported } : {}),
  };
}
