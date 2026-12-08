import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyCuratedActivities, exportCurationCorpus } from './curate.mjs';
import { exportStaticSite } from './export-static.mjs';
import { resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';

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
    '',
    'Schema:',
    '{',
    '  "activities": [{"id":"slug","title":"...","type":"server|tournament|collab|story|watchparty|event","summary":"...","aliases":["..."],"members":[{"broadcastKey":"...","date":"YYYY-MM-DD","role":"actual_participation|practice|spectating|prep|recap|mention"}]}],',
    '  "broadcastCurations": [{"broadcastKey":"...","displayTitle":"...","roleLabel":"...","whatHappened":"...","whyWatch":"...","gameChapters":[{"category":"...","title":"...","startSeconds":0,"endSeconds":3600}]}],',
    '  "editCurations": [{"videoId":"11chars","topicHint":"...","explicitCategories":["..."],"explicitActivityIds":["..."]}],',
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
  full = false,
  lokiReportsDir = '',
  vodmatchMode = '',
  maxBroadcasts = 25,
  maxEdits = 30,
  exportOut = '',
  basePath = '',
  timeoutMs = 240_000,
  rootDir = undefined,
  nowMs = Date.now(),
  llmRunner = null,
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  let syncResult = null;
  if (!skipSync) {
    syncResult = await runSyncOnce(paths.root, {
      ...(lokiReportsDir ? { lokiReportsDir } : {}),
      ...(vodmatchMode ? { vodmatchMode } : {}),
      rootDir,
      nowMs,
    });
  }

  const exportRes = await exportCurationCorpus(paths.root, {
    incrementalOnly: !full,
    maxBroadcasts,
    maxEdits,
    rootDir,
    nowMs,
  });

  if (!exportRes.hasWork) {
    return {
      ok: true,
      skipped: true,
      reason: 'no_uncurated_items',
      llmCalls: 0,
      workspace: paths.root,
      sync: syncResult,
      corpusCounts: exportRes.counts,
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
    payload: plan,
    replaceAuto: Boolean(full),
    rootDir,
    nowMs,
  });

  let exportSiteRes = null;
  if (exportOut) {
    await mkdir(resolve(exportOut), { recursive: true });
    exportSiteRes = await exportStaticSite({
      workspace: paths.root,
      outDir: resolve(exportOut),
      basePath: String(basePath || ''),
      rootDir,
    });
  }

  return {
    ok: true,
    skipped: false,
    provider,
    llmCalls: 1,
    workspace: paths.root,
    sync: syncResult,
    corpusCounts: exportRes.counts,
    applied: applyRes,
    ...(exportSiteRes ? { exported: exportSiteRes } : {}),
  };
}
