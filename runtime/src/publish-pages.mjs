import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { exportStaticSite } from './export-static.mjs';

const execFile = promisify(nodeExecFile);

const REQUIRED_GITIGNORE_RULES = [
  '.env*',
  '.tools/',
  'state/',
  '*.sqlite',
  '*.sqlite-*',
  '*.db',
  '.cva-dayline-export-staging*',
  'node_modules/',
];

const CRON_FIELD_RE = /^[0-9*/,-]+$/;

export const GITHUB_PAGES_WORKFLOW_YAML = `name: Deploy CVA-Dayline Static Pages

on:
  push:
    branches: ["main"]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: "pages"
  cancel-in-progress: false

jobs:
  deploy:
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: "."
      - id: deployment
        uses: actions/deploy-pages@v4
`;

function validateCronExpression(rawCron = '0 */6 * * *') {
  const parts = String(rawCron || '').trim().split(/\s+/);
  if (parts.length !== 5 || parts.some((p) => !CRON_FIELD_RE.test(p))) {
    throw new Error(`INVALID_CRON_EXPRESSION:${rawCron}`);
  }
  return parts.join(' ');
}

function validateSafeRelPath(rawPath, fallback = './workspace') {
  const clean = String(rawPath || fallback).trim() || fallback;
  if (/[\r\n"'`$;&|<>]/.test(clean) || clean.includes('..')) {
    throw new Error(`INVALID_WORKFLOW_PATH:${rawPath}`);
  }
  return clean;
}

function deriveWorkspaceRel(workspaceDir) {
  const rel = relative(process.cwd(), resolve(workspaceDir)).replaceAll('\\', '/');
  if (!rel || rel === '.') return '.';
  if (rel.startsWith('..') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return './workspace';
  return `./${rel.replace(/^\.\//, '')}`;
}

export function buildScheduledGithubPagesWorkflow({
  cron = '0 */6 * * *',
  workspaceRel = './workspace',
  basePath = '',
  cliRel = './runtime/bin/cva-dayline.mjs',
} = {}) {
  const safeCron = validateCronExpression(cron);
  const safeWorkspace = validateSafeRelPath(workspaceRel, './workspace');
  const safeCli = validateSafeRelPath(cliRel, './runtime/bin/cva-dayline.mjs');
  const safeBasePath = String(basePath || '').trim();
  if (safeBasePath && (!safeBasePath.startsWith('/') || /[\r\n"'`$;&|<>]/.test(safeBasePath))) {
    throw new Error(`INVALID_BASE_PATH:${basePath}`);
  }
  const basePathFlag = safeBasePath ? ` --base-path "${safeBasePath}"` : '';
  return `name: Auto-Update CVA-Dayline Pages (Zero-LLM)

on:
  schedule:
    - cron: "${safeCron}"
  push:
    branches: ["main"]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: "pages"
  cancel-in-progress: false

jobs:
  sync-and-deploy:
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22.14.0"
      - uses: actions/cache/restore@v4
        id: restore-state
        with:
          path: |
            ${safeWorkspace}/state
            ${safeWorkspace}/.tools
          key: dayline-state-\${{ github.run_id }}
          restore-keys: |
            dayline-state-
      - name: Sync CHZZK + YouTube (0 LLM calls)
        env:
          YOUTUBE_API_KEY: \${{ secrets.YOUTUBE_API_KEY }}
        run: node "${safeCli}" sync --workspace "${safeWorkspace}" --skip-live-stats
      - name: Incremental 0MB VTT VODMatch
        run: node "${safeCli}" vodmatch-vtt --workspace "${safeWorkspace}" --incremental --months 12
      - name: Build static site bundle (secrets & SQLite excluded)
        run: node "${safeCli}" export-static --workspace "${safeWorkspace}" --out ./dist-pages${basePathFlag} && touch ./dist-pages/.nojekyll
      - uses: actions/cache/save@v4
        if: always()
        with:
          path: |
            ${safeWorkspace}/state
            ${safeWorkspace}/.tools
          key: dayline-state-\${{ github.run_id }}
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: "./dist-pages"
      - id: deployment
        uses: actions/deploy-pages@v4
`;
}

export async function ensurePublishGitignore(targetDir) {
  const path = join(targetDir, '.gitignore');
  const existing = existsSync(path) ? await readFile(path, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];
  const present = new Set(lines.map((l) => l.trim()));
  let changed = !existsSync(path);
  for (const rule of REQUIRED_GITIGNORE_RULES) {
    if (!present.has(rule)) {
      lines.push(rule);
      present.add(rule);
      changed = true;
    }
  }
  if (changed) {
    await writeFile(path, lines.filter((l, i, arr) => i < arr.length - 1 || l !== '').join('\n') + '\n', 'utf8');
  }
  return { path, changed };
}

export async function publishPages(workspaceDir, options = {}) {
  const target = String(options.target || 'github').trim().toLowerCase();
  if (!['github', 'cloudflare'].includes(target)) {
    throw new Error(`INVALID_PUBLISH_TARGET:${target}`);
  }
  const outDir = resolve(String(options.outDir || join(resolve(workspaceDir), 'dist-pages')));
  const basePath = target === 'cloudflare' && options.basePath === undefined
    ? ''
    : String(options.basePath || '');

  const exportRes = await exportStaticSite({
    workspace: workspaceDir,
    outDir,
    basePath,
    nowMs: options.nowMs,
    rootDir: options.rootDir,
  });

  await writeFile(join(outDir, '.nojekyll'), '', 'utf8');
  const gitignoreRes = await ensurePublishGitignore(outDir);

  let workflowPath = null;
  let scheduledWorkflowPath = null;
  if (target === 'github') {
    const wfDir = join(outDir, '.github', 'workflows');
    await mkdir(wfDir, { recursive: true });
    workflowPath = join(wfDir, 'deploy-pages.yml');
    await writeFile(workflowPath, GITHUB_PAGES_WORKFLOW_YAML, 'utf8');
    if (options.schedule === true) {
      const scheduledContent = buildScheduledGithubPagesWorkflow({
        cron: options.cron || '0 */6 * * *',
        workspaceRel: options.workspaceRel || deriveWorkspaceRel(workspaceDir),
        basePath,
        cliRel: options.cliRel || './runtime/bin/cva-dayline.mjs',
      });
      scheduledWorkflowPath = options.workflowOut
        ? resolve(String(options.workflowOut))
        : join(wfDir, 'dayline-auto-pages.yml');
      await mkdir(resolve(scheduledWorkflowPath, '..'), { recursive: true });
      await writeFile(scheduledWorkflowPath, scheduledContent, 'utf8');
    }
  }

  let deployResult = null;
  if (target === 'cloudflare' && options.deploy === true) {
    const projectName = String(options.projectName || '').trim();
    if (!projectName) throw new Error('CLOUDFLARE_PROJECT_NAME_REQUIRED');
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectName)) {
      throw new Error(`INVALID_CLOUDFLARE_PROJECT_NAME:${projectName}`);
    }
    const runner = options.execFileFn || execFile;
    const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const { stdout } = await runner(npxBin, ['wrangler', 'pages', 'deploy', outDir, '--project-name', projectName], {
      timeout: 120_000,
      ...(process.platform === 'win32' ? { shell: true } : {}),
    });
    deployResult = { executed: true, stdout: String(stdout || '').trim() };
  }

  return {
    ok: true,
    target,
    outDir,
    basePath,
    nojekyll: true,
    gitignore: gitignoreRes.path,
    ...(workflowPath ? { workflowPath } : {}),
    ...(scheduledWorkflowPath ? { scheduledWorkflowPath } : {}),
    ...(deployResult ? { deploy: deployResult } : {}),
    export: exportRes,
  };
}
