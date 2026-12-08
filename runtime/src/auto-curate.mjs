import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyCuratedActivities, exportCurationCorpus } from './curate.mjs';
import { exportStaticSite } from './export-static.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';
import { computeAndSaveQuantitativeCurations } from './vodmatch-lite.mjs';
import { runVodMatchVtt } from './vodmatch-vtt.mjs';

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

export function buildAutoCurationPrompt(corpus) {
  const payload = {
    streamer: corpus.streamer || {},
    observedRawCategories: corpus.llmOptimizationSignals?.observedRawCategories || [],
    currentActivities: (corpus.currentActivities || []).slice(0, 40).map((a) => ({
      id: a.id,
      title: a.title,
      type: a.type,
      summary: a.summary,
    })),
    candidateSignals: corpus.candidateSignals || {},
    broadcasts: corpus.broadcasts || [],
    youtubeEdits: corpus.youtubeEdits || [],
  };
  return [
    'Review the incremental Dayline broadcasts and YouTube edits below and return ONLY one valid JSON object.',
    'Rules:',
    '1. Output raw JSON only (no markdown code fences or prose).',
    '2. Never invent broadcastKey, videoId, or dates that are not present in the input.',
    '3. Group multi-day arcs under `activities` (`server` | `tournament` | `collab` | `story` | `watchparty` | `event`); reuse existing `currentActivities` IDs when continuing an active arc.',
    '4. For `broadcastCurations`, rewrite noisy raw titles into concise `displayTitle`, assign crisp `roleLabel` (e.g. 서버 3일차, 합방, 대회 본선, 스토리, 토크, 일반 방송), factual 1-sentence `whatHappened` and `whyWatch`, and multi-part `gameChapters` when supported by `changes` or `lokiSummary`.',
    '5. For `editCurations`, write a concise 1-sentence viewer hook (`topicHint`), canonical `explicitCategories`, and matching `explicitActivityIds` when clear.',
    '6. For `youtubeEdits` with `needsBroadcastMatch: true`, compare title, publishedOn, `transcriptExcerpt`, and `candidateBroadcasts` (where broadcast `date <= publishedOn`): ONLY set `matchConfidence: "high"` with `matchedBroadcastKeys` and `matchReason` when evidence clearly proves the source broadcast. For multi-scene monthly/weekly highlight compilations (with `compilationWindow` or `@MM:SS` scene blocks in `transcriptExcerpt`), match ALL distinct source broadcasts inside `compilationWindow` whose speech/game content appears (`matchConfidence: "medium"` or `"high"`, multiple `matchedBroadcastKeys`), NEVER marking them `"none"` merely because multiple days are combined. Set `matchConfidence: "none"` and `matchedBroadcastKeys: []` only for pure ad/off-stream/deleted-VOD edits.',
    '',
    'Schema:',
    '{',
    '  "activities": [{"id":"slug","title":"...","type":"server|tournament|collab|story|watchparty|event","summary":"...","aliases":["..."],"members":[{"broadcastKey":"...","date":"YYYY-MM-DD","role":"actual_participation|practice|spectating|prep|recap|mention"}]}],',
    '  "broadcastCurations": [{"broadcastKey":"...","displayTitle":"...","roleLabel":"...","whatHappened":"...","whyWatch":"...","gameChapters":[{"category":"...","title":"...","startSeconds":0,"endSeconds":3600}]}],',
    '  "editCurations": [{"videoId":"11chars","topicHint":"...","explicitCategories":["..."],"explicitActivityIds":["..."],"matchConfidence":"high|medium|none","matchedBroadcastKeys":["..."],"matchReason":"..."}],',
    '  "channelPackPatch": {}',
    '}',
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

function runProcessWithStdin(cmd, args, { stdinText = '', cwd = process.cwd(), timeoutMs = 240_000 } = {}) {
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

async function resolveInstalledLlm(requested = 'auto') {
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

async function invokeHeadlessLlm(resolved, prompt, workspaceDir, { timeoutMs = 240_000 } = {}) {
  const { provider, cmd } = typeof resolved === 'string' ? { provider: resolved, cmd: resolved } : resolved;
  const tmpDir = await mkdtemp(join(tmpdir(), 'cva-dayline-llm-'));
  try {
    if (provider === 'codex') {
      const outFile = join(tmpDir, 'codex-last-message.txt');
      const res = await runProcessWithStdin(
        cmd,
        ['exec', '--skip-git-repo-check', '--color', 'never', '-o', outFile, '-'],
        { stdinText: prompt, cwd: workspaceDir, timeoutMs },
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
        { stdinText: prompt, cwd: workspaceDir, timeoutMs },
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
        { stdinText: prompt, cwd: workspaceDir, timeoutMs },
      );
      if (res.code !== 0) {
        throw new Error(`GEMINI_EXEC_FAILED:${res.code}:${res.stderr.slice(0, 240)}`);
      }
      return res.stdout;
    }
    throw new Error(`UNSUPPORTED_AUTO_CURATE_LLM:${provider}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runAutoCurate(workspaceDir, {
  llm = 'auto',
  skipSync = false,
  skipVodmatch = false,
  runVodmatch = false,
  full = false,
  lokiReportsDir = '',
  vodmatchMode = '',
  youtubeApiKeyFile = '',
  maxBroadcasts = 25,
  maxEdits = 30,
  maxBatches = 30,
  exportOut = '',
  basePath = '',
  timeoutMs = 240_000,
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
        maxEdits: full ? 60 : 15,
        maxReplays: full ? 60 : 15,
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

    const seenBroadcastKeys = new Set(checkpoint.completedBroadcastKeys);
    const seenEditIds = new Set(checkpoint.completedEditIds);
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
        maxBroadcasts: Math.max(maxBroadcasts, 40),
        maxEdits: 0,
        rootDir,
        nowMs,
      });
      if (overviewRes.hasWork) {
        const overviewPlan = await invokePass(overviewRes.corpus);
        llmCalls += 1;
        batchApplies.push(await applyCuratedActivities(paths.root, {
          payload: Array.isArray(overviewPlan?.activities) ? overviewPlan : { activities: [], ...overviewPlan },
          replaceAuto: true,
          rootDir,
          nowMs,
        }));
      }
      checkpoint.packOverviewDone = true;
      await writeCheckpoint();
    }

    const batchLimit = Math.max(1, Number(maxBatches || 30));
    for (let passIdx = 0; passIdx < batchLimit; passIdx += 1) {
      const batchRes = await exportCurationCorpus(paths.root, {
        incrementalOnly: true,
        maxBroadcasts,
        maxEdits,
        excludeBroadcastKeys: seenBroadcastKeys,
        excludeEditIds: seenEditIds,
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
      for (const b of batchRes.corpus.broadcasts || []) seenBroadcastKeys.add(b.broadcastKey);
      for (const e of batchRes.corpus.youtubeEdits || []) seenEditIds.add(e.videoId);
      checkpoint.completedBroadcastKeys = [...seenBroadcastKeys];
      checkpoint.completedEditIds = [...seenEditIds];
      checkpoint.batchesCompleted += 1;
      await writeCheckpoint();
    }

    let quantRes = null;
    if (llmCalls > 0) {
      const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
      const store = await openDaylineStore(paths.root, { rootDir });
      try {
        quantRes = await computeAndSaveQuantitativeCurations(store, {
          channelId: wsCfg?.streamer?.channelId || 'streamer',
          nowMs,
          workspaceDir: paths.root,
          rootDir,
        });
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
