import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, basename, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { exportStaticSite, verifiedBaselineTables } from './export-static.mjs';
import { applyWorkspaceSkin } from './skin.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';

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

function findGitRepoRoot(startDir) {
  const cur = resolve(String(startDir || process.cwd()));
  if (existsSync(join(cur, '.git'))) return cur;
  const parent = dirname(cur);
  if (
    parent
    && parent !== cur
    && existsSync(join(parent, '.git'))
    && !existsSync(join(parent, 'pipeline'))
    && basename(cur) !== 'work'
  ) {
    return parent;
  }
  return null;
}

function deriveWorkspaceRel(workspaceDir, baseDir = process.cwd()) {
  const rel = relative(resolve(baseDir), resolve(workspaceDir)).replaceAll('\\', '/');
  if (!rel || rel === '.') return '.';
  if (rel.startsWith('..') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return './workspace';
  return `./${rel.replace(/^\.\//, '')}`;
}

export async function preparePagesBaseline({ baseUrl, firstDeploy = false, dir, fetchFn = fetch }) {
  const base = new URL(baseUrl.replace(/\/+$/, '') + '/');
  const get = path => fetchFn(new URL(path, base), { cache: 'no-store', signal: AbortSignal.timeout(30_000) });
  const response = await get('data/manifest.json');
  if (response.status === 404 && firstDeploy
      && (await get('data/public-seed.json.gz')).status === 404 && (await get('')).status === 404) {
    return { manifestPath: '', seedPath: '' };
  }
  if (!response.ok) throw new Error(`PUBLISH_BASELINE_UNAVAILABLE:${response.status} (new sites only: Run workflow with first_deploy)`);
  const manifest = await response.json();
  const seedResponse = await get('data/public-seed.json.gz');
  if (!seedResponse.ok) throw new Error(`PUBLISH_BASELINE_SEED_UNAVAILABLE:${seedResponse.status}`);
  const seed = Buffer.from(await seedResponse.arrayBuffer());
  verifiedBaselineTables(manifest, seed);
  const seedPath = join(dir, 'public-seed.json.gz');
  const manifestPath = join(dir, 'manifest.json');
  await mkdir(dir, { recursive: true });
  await writeFile(seedPath, seed);
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { manifestPath, seedPath };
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
    inputs:
      first_deploy:
        description: "Initialize a new site only when the site, manifest and seed are all absent"
        type: boolean
        default: false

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
      - uses: actions/configure-pages@v5
        id: pages
      - uses: actions/cache/restore@v4
        id: restore-state
        with:
          path: |
            ${safeWorkspace}/state
            ${safeWorkspace}/.tools
            ${safeWorkspace}/web/images
          key: dayline-state-\${{ github.run_id }}
          restore-keys: |
            dayline-state-
      - name: Verify published Pages snapshot before using cached state
        shell: bash
        env:
          PAGES_BASE_URL: \${{ steps.pages.outputs.base_url }}
          FIRST_DEPLOY: \${{ github.event_name == 'workflow_dispatch' && inputs.first_deploy }}
        run: |
          node --input-type=module -e '
            import { appendFile } from "node:fs/promises";
            import { pathToFileURL } from "node:url";
            const moduleUrl = new URL("../src/publish-pages.mjs", pathToFileURL(process.argv[1]));
            const { preparePagesBaseline } = await import(moduleUrl);
            const { manifestPath, seedPath } = await preparePagesBaseline({
              baseUrl: process.env.PAGES_BASE_URL, firstDeploy: process.env.FIRST_DEPLOY === "true",
              dir: process.env.RUNNER_TEMP + "/dayline-baseline",
            });
            await appendFile(process.env.GITHUB_ENV, "DAYLINE_BASELINE=" + manifestPath + "\\nDAYLINE_SEED=" + seedPath + "\\n");
          ' "${safeCli}"
      - name: Hydrate workspace DB from seed on cache miss
        run: node "${safeCli}" seed-hydrate --workspace "${safeWorkspace}" --seed "$DAYLINE_SEED" --if-empty
      - name: Sync CHZZK + YouTube (0 LLM calls)
        env:
          YOUTUBE_API_KEY: \${{ secrets.YOUTUBE_API_KEY }}
        run: node "${safeCli}" sync --workspace "${safeWorkspace}" --skip-live-stats
      - name: Incremental Zero-LLM Reconcile (VODMatch + Activities + Curations)
        run: node "${safeCli}" reconcile --workspace "${safeWorkspace}" --months 12 --llm none --skip-sync
      - name: Build static site bundle (secrets & SQLite excluded)
        run: node "${safeCli}" export-static --workspace "${safeWorkspace}" --out ./dist-pages${basePathFlag} --baseline-manifest "$DAYLINE_BASELINE" && touch ./dist-pages/.nojekyll
      - uses: actions/upload-pages-artifact@v3
        with:
          path: "./dist-pages"
      - id: deployment
        uses: actions/deploy-pages@v4
      - uses: actions/cache/save@v4
        with:
          path: |
            ${safeWorkspace}/state
            ${safeWorkspace}/.tools
            ${safeWorkspace}/web/images
          key: dayline-state-\${{ github.run_id }}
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

export async function seedHydrateWorkspace(workspaceDir, {
  seedPath = '',
  ifEmpty = false,
  rootDir = undefined,
  fetchFn = globalThis.fetch,
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    if (ifEmpty) {
      const [existingRecRow, existingVidRow, existingSchedRow] = await Promise.all([
        store.DB.prepare('SELECT COUNT(*) AS c FROM broadcast_records').first(),
        store.DB.prepare('SELECT COUNT(*) AS c FROM dayline_archive_videos').first(),
        store.DB.prepare('SELECT published_json, draft_json FROM schedule_state WHERE id = 1').first().catch(() => null),
      ]);
      const hasEvents = (() => {
        try {
          const d = JSON.parse(existingSchedRow?.draft_json || '{}');
          return Array.isArray(d?.events) && d.events.length > 0;
        } catch { return false; }
      })();
      if (Number(existingRecRow?.c || 0) > 0 || Number(existingVidRow?.c || 0) > 0 || Boolean(existingSchedRow?.published_json) || hasEvents) {
        return {
          ok: true,
          skipped: true,
          reason: 'workspace_not_empty',
          existingBroadcasts: Number(existingRecRow?.c || 0),
        };
      }
    }

    let rawBuf = null;
    const rawSeedInput = String(seedPath || '').trim();
    if (rawSeedInput && /^https?:\/\//i.test(rawSeedInput)) {
      const res = await fetchFn(rawSeedInput, { signal: AbortSignal.timeout(20_000) });
      if (!res?.ok) throw new Error(`PUBLIC_SEED_UNAVAILABLE:${res?.status}`);
      rawBuf = Buffer.from(await res.arrayBuffer());
    } else if (rawSeedInput) {
      rawBuf = await readFile(resolve(rawSeedInput));
    } else {
      const candidates = [
        join(paths.root, 'seed', 'public-seed.json.gz'),
        join(paths.root, 'dist-pages', 'data', 'public-seed.json.gz'),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          rawBuf = await readFile(candidate);
          break;
        }
      }
    }
    if (!rawBuf || !rawBuf.length) {
      if (rawSeedInput) throw new Error('PUBLIC_SEED_EMPTY');
      return { ok: true, skipped: true, reason: 'seed_not_found' };
    }

    const isGzip = rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b;
    const decodedText = isGzip ? gunzipSync(rawBuf).toString('utf8') : rawBuf.toString('utf8');
    const seed = JSON.parse(decodedText);
    if (seed?.schema !== 'cva-dayline.public-seed.v1' || !seed?.tables || typeof seed.tables !== 'object') {
      throw new Error('INVALID_PUBLIC_SEED_SCHEMA');
    }

    const t = seed.tables;
    const counts = {
      broadcastRecords: 0,
      archiveVideos: 0,
      archiveRelations: 0,
      videoObservations: 0,
      vodmatchIntervals: 0,
      activities: 0,
      activityMemberships: 0,
      curations: 0,
      scheduleEvents: 0,
      gameArtwork: 0,
      withdrawnHashes: 0,
    };

    await store.withTransaction(async () => {
      for (const r of t.broadcastRecords || []) {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO broadcast_records
           (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, visual_json, details_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          r.source, r.record_id, r.local_date, r.start_at, r.end_at, Number(r.ended_ms || 0),
          r.title || '', r.category || '', r.updated_at || new Date().toISOString(),
          r.visual_json || '{}', r.details_json || '{}',
        ).run();
        counts.broadcastRecords += 1;
      }
      for (const v of t.archiveVideos || []) {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_archive_videos
           (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          v.platform, v.video_id, v.channel_id || '', v.title || '', v.published_on ?? null,
          v.metadata_json || '{}', v.search_text || '', v.search_fields_json || '["videoId","title"]',
          v.video_kind || 'unknown', v.playback_status || 'unverified', v.match_status || 'unmatched',
        ).run();
        counts.archiveVideos += 1;
      }
      for (const r of t.archiveRelations || []) {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_archive_relations
           (platform, video_id, local_date, relation, source_url, evidence)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(r.platform, r.video_id, r.local_date, r.relation, r.source_url || '', r.evidence || '').run();
        counts.archiveRelations += 1;
      }
      for (const o of t.videoObservations || []) {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_video_observations
           (platform, video_id, observed_at, source_id, view_count, like_count, comment_count, most_replayed_json, raw_sha256)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          o.platform, o.video_id, o.observed_at, o.source_id, o.view_count ?? null,
          o.like_count ?? null, o.comment_count ?? null, o.most_replayed_json ?? null, o.raw_sha256 || '',
        ).run();
        counts.videoObservations += 1;
      }
      for (const iv of t.vodmatchIntervals || []) {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_vodmatch_intervals
           (interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id, source_id,
            reference_asset_id, edit_start_sec, edit_end_sec, source_start_sec, source_end_sec,
            attribution_tier, assembly_job_id, assembly_revision, media_signature, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          iv.interval_id, iv.edit_platform || 'youtube', iv.edit_video_id, iv.source_platform, iv.source_video_id,
          iv.broadcast_id ?? null, iv.source_id || '', iv.reference_asset_id || '',
          Number(iv.edit_start_sec || 0), Number(iv.edit_end_sec || 1),
          Number(iv.source_start_sec || 0), Number(iv.source_end_sec || 1),
          iv.attribution_tier || 'single_broadcast_primary', iv.assembly_job_id || '',
          iv.assembly_revision || 'v1', iv.media_signature || '', iv.status || 'verified',
          iv.updated_at || new Date().toISOString(),
        ).run();
        counts.vodmatchIntervals += 1;
      }
      for (const a of t.activities || []) {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_activities
           (activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          a.activity_id, a.channel_id || '', a.title || '', a.activity_type || 'event',
          a.official_ranges_json || '[]', a.aliases_json || '[]', a.summary || '',
          a.source_ids_json || '[]', Number(a.withdrawn || 0), a.updated_at || new Date().toISOString(),
        ).run();
        counts.activities += 1;
      }
      for (const m of t.activityMemberships || []) {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_activity_memberships
           (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          m.activity_id, m.broadcast_key, m.local_date, m.participation_role || 'actual_participation',
          Number(m.is_actual_participation ?? 1), m.evidence || '', m.source_ids_json || '[]',
          m.updated_at || new Date().toISOString(),
        ).run();
        counts.activityMemberships += 1;
      }
      for (const c of t.curations || []) {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_curations
           (broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch,
            scenes_json, game_chapters_json, score_snapshot_json, llm_proposal_json, manager_locked, withdrawn, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          c.broadcast_key, c.channel_id || '', Number(c.is_key || 0), c.curation_source || 'quantitative',
          c.role_label || '', c.display_title || '', c.what_happened || '', c.why_watch || '',
          c.scenes_json || '[]', c.game_chapters_json || '[]', c.score_snapshot_json || '{}',
          c.llm_proposal_json || '{}', Number(c.manager_locked || 0), Number(c.withdrawn || 0),
          c.updated_at || new Date().toISOString(),
        ).run();
        counts.curations += 1;
      }
      if (t.scheduleState && typeof t.scheduleState === 'object') {
        // A public seed can initialize a new calendar, never replace the owner's work.
        const s = t.scheduleState;
        const restored = await store.DB.prepare(
          `INSERT INTO schedule_state (id, draft_version, draft_json, published_version, published_json, published_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             draft_version = excluded.draft_version,
             draft_json = excluded.draft_json,
             published_version = excluded.published_version,
             published_json = excluded.published_json,
             published_at = excluded.published_at
           WHERE schedule_state.draft_version = 0 AND schedule_state.published_version = 0
             AND schedule_state.published_json IS NULL AND schedule_state.published_at IS NULL
             AND json_valid(schedule_state.draft_json)
             AND json_array_length(schedule_state.draft_json, '$.events') = 0
             AND COALESCE(json_extract(schedule_state.draft_json, '$.notice'), '') = ''`,
        ).bind(
          Number(s.draft_version || 0),
          String(s.draft_json || '{}'),
          Number(s.published_version || 0),
          s.published_json ?? null,
          s.published_at ?? null,
        ).run();
        if (restored.meta.changes) {
          const schedule = JSON.parse(s.published_json || s.draft_json || '{}');
          counts.scheduleEvents = Array.isArray(schedule?.events) ? schedule.events.length : 0;
        } else {
          counts.localSchedulePreserved = true;
        }
      }
      for (const img of t.scheduleImages || []) {
        if (!img?.id) continue;
        await store.DB.prepare(
          `INSERT OR IGNORE INTO schedule_images (id, mime, size, published, created_at) VALUES (?, ?, ?, ?, ?)`,
        ).bind(img.id, img.mime || 'image/webp', Number(img.size || 0), Number(img.published ?? 1), img.created_at || new Date().toISOString()).run();
      }
      for (const art of t.gameArtwork || []) {
        if (!art?.game_key && !art?.name) continue;
        const gk = String(art.game_key || String(art.name).trim().toLowerCase());
        const gn = String(art.game_name || art.name || '');
        const imgId = String(art.image_id || art.imageId || '');
        if (!gk || !gn || !imgId) continue;
        await store.DB.prepare(
          `INSERT OR IGNORE INTO schedule_game_artwork (game_key, game_name, image_id) VALUES (?, ?, ?)`,
        ).bind(gk, gn, imgId).run();
        counts.gameArtwork += 1;
      }
      for (const wh of t.withdrawnKeyHashes || []) {
        const h = String(wh || '').trim();
        if (!/^[a-f0-9]{64}$/i.test(h)) continue;
        await store.DB.prepare(
          `INSERT OR IGNORE INTO cva_dayline_withdrawn_hashes (key_hash, target_type, created_at) VALUES (?, 'seed', ?)`,
        ).bind(h.toLowerCase(), new Date().toISOString()).run();
        counts.withdrawnHashes += 1;
      }
    });

    const seedSkin = seed.channelPack?.skin || t.skin || null;
    if (seedSkin && typeof seedSkin === 'object' && !existsSync(join(paths.channelPackDir, 'skin.json'))) {
      try {
        await applyWorkspaceSkin(workspaceDir, seedSkin, { rootDir });
        counts.skinRestored = true;
      } catch {
        counts.skinRestored = false;
      }
    }

    return {
      ok: true,
      hydrated: true,
      counts,
    };
  } finally {
    store.close();
  }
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
    baselineManifest: options.baselineManifest,
    allowShrink: Boolean(options.allowShrink),
  });

  await writeFile(join(outDir, '.nojekyll'), '', 'utf8');
  const gitignoreRes = await ensurePublishGitignore(outDir);

  let workspaceSeedPath = null;
  const exportedSeedPath = join(outDir, 'data', 'public-seed.json.gz');
  if (existsSync(exportedSeedPath)) {
    const seedDir = join(resolve(workspaceDir), 'seed');
    await mkdir(seedDir, { recursive: true });
    workspaceSeedPath = join(seedDir, 'public-seed.json.gz');
    await copyFile(exportedSeedPath, workspaceSeedPath);
  }

  let workflowPath = null;
  let scheduledWorkflowPath = null;
  if (target === 'github') {
    const wfDir = join(outDir, '.github', 'workflows');
    await mkdir(wfDir, { recursive: true });
    workflowPath = join(wfDir, 'deploy-pages.yml');
    await writeFile(workflowPath, GITHUB_PAGES_WORKFLOW_YAML, 'utf8');
    if (options.schedule === true) {
      const repoRoot = findGitRepoRoot(resolve(workspaceDir)) || resolve(workspaceDir);
      const scheduledContent = buildScheduledGithubPagesWorkflow({
        cron: options.cron || '0 */6 * * *',
        workspaceRel: options.workspaceRel || deriveWorkspaceRel(workspaceDir, repoRoot),
        basePath,
        cliRel: options.cliRel || './runtime/bin/cva-dayline.mjs',
      });
      scheduledWorkflowPath = options.workflowOut
        ? resolve(String(options.workflowOut))
        : join(repoRoot, '.github', 'workflows', 'dayline-auto-pages.yml');
      await mkdir(dirname(scheduledWorkflowPath), { recursive: true });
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
    const npxArgs = ['wrangler', 'pages', 'deploy', outDir, '--project-name', projectName];
    let deployOut;
    if (!options.execFileFn && process.platform === 'win32') {
      const siblingNpx = join(dirname(process.execPath), 'npx.cmd');
      const npxBin = existsSync(siblingNpx) ? siblingNpx : 'npx.cmd';
      const quoteCmd = (v) => (/[\s"&|<>^()]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
      const cmdLine = `"${[quoteCmd(npxBin), ...npxArgs.map(quoteCmd)].join(' ')}"`;
      deployOut = await runner(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
        timeout: 120_000,
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    } else {
      const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      deployOut = await runner(npxBin, npxArgs, { timeout: 120_000 });
    }
    deployResult = { executed: true, stdout: String(deployOut?.stdout || '').trim() };
  }

  return {
    ok: true,
    target,
    outDir,
    basePath,
    nojekyll: true,
    gitignore: gitignoreRes.path,
    ...(workspaceSeedPath ? { seedPath: workspaceSeedPath } : {}),
    ...(workflowPath ? { workflowPath } : {}),
    ...(scheduledWorkflowPath ? { scheduledWorkflowPath } : {}),
    ...(deployResult ? { deploy: deployResult } : {}),
    export: exportRes,
  };
}
