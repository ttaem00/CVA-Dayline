import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { initWorkspace } from '../src/init.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { exportStaticSite } from '../src/export-static.mjs';
import { buildScheduledGithubPagesWorkflow, preparePagesBaseline, seedHydrateWorkspace } from '../src/publish-pages.mjs';

const baseUrl = 'https://example.invalid/channel';
const nowMs = Date.parse('2026-12-29T00:00:00Z');
const missing = async () => new Response(null, { status: 404 });

async function temp(t) {
  const base = process.env.CHZZ_AGENT_TEMP_ROOT || resolve(process.cwd(), 'work');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'dayline-pages-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(dir, name) {
  const workspace = join(dir, name);
  await initWorkspace(workspace, {
    name: 'Pages', slug: 'pages', chzzkChannelId: '3333444455556666777788889999aaaa', provider: 'rss_public',
  });
  return workspace;
}

test('scheduled Pages requires a verified baseline except for an explicitly empty first site', async (t) => {
  const dir = await temp(t);
  const workflow = buildScheduledGithubPagesWorkflow();
  assert.match(workflow, /github.event_name == 'workflow_dispatch' && inputs.first_deploy/);
  assert.match(workflow, /--baseline-manifest "\$DAYLINE_BASELINE"/);
  assert.ok(workflow.indexOf('actions/cache/save') > workflow.indexOf('actions/deploy-pages'));
  const fetchSite = (fetchFn, firstDeploy = true) => preparePagesBaseline({ baseUrl, firstDeploy, fetchFn, dir });
  await assert.rejects(fetchSite(missing, false), /PUBLISH_BASELINE_UNAVAILABLE:404/);
  await assert.rejects(fetchSite(async () => new Response(null, { status: 503 })), /PUBLISH_BASELINE_UNAVAILABLE:503/);
  await assert.rejects(fetchSite(async url => url.pathname === '/channel/' ? new Response('existing') : missing()), /PUBLISH_BASELINE_UNAVAILABLE/);
  await assert.rejects(fetchSite(async url => url.pathname.endsWith('.gz') ? new Response('seed') : missing()), /PUBLISH_BASELINE_UNAVAILABLE/);
  assert.deepEqual(await fetchSite(missing), { seedPath: '', manifestPath: '' });
  const fetchSeed = (manifest, seed) => fetchSite(async url => url.pathname.endsWith('.json')
    ? Response.json(manifest) : seed);
  await assert.rejects(fetchSeed({}, new Response('seed')), /PUBLISH_BASELINE_INVALID/);
  await assert.rejects(fetchSeed({}, await missing()), /PUBLISH_BASELINE_SEED_UNAVAILABLE/);
  await assert.rejects(fetchSeed({ counts: { broadcasts: 0, edits: 0 } }, new Response('bad')), /SEED_MISMATCH/);
});

test('Pages restores on cache miss and rejects partial caches without overwriting the prior site or seed', async (t) => {
  const dir = await temp(t);
  const workspace = await setup(dir, 'original');
  const outDir = join(dir, 'site');
  const options = { workspace, outDir, nowMs };
  const store = await openDaylineStore(workspace);
  const schedule = JSON.stringify({ streamer: 'Pages', events: [
    { id: 'off-29', title: '휴방', kind: 'off', status: 'confirmed', date: '2026-12-29' },
  ] });
  try {
    await store.DB.prepare(
      "INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json) VALUES ('chzzk', '20261228', '2026-12-28', '2026-12-28T19:00:00+09:00', '2026-12-28T20:00:00+09:00', ?, 'Live', 'Game', '2026-12-28T20:00:00+09:00', '{}')",
    ).bind(Date.parse('2026-12-28T20:00:00+09:00')).run();
    await store.DB.prepare(
      "INSERT OR REPLACE INTO schedule_state (id, draft_version, draft_json, published_version, published_json, published_at) VALUES (1, 1, ?, 1, ?, '2026-12-28T10:00:00Z')",
    ).bind(schedule, schedule).run();
  } finally { store.close(); }

  await exportStaticSite(options);
  const data = join(outDir, 'data');
  const originalManifest = await readFile(join(data, 'manifest.json'));
  const originalSeed = await readFile(join(data, 'public-seed.json.gz'));
  // Execute the generated workflow's actual Node step against a loopback copy of the exported site.
  const site = createServer((req, res) => {
    if (req.url === '/channel/data/manifest.json') return res.end(originalManifest);
    if (req.url === '/channel/data/public-seed.json.gz') return res.end(originalSeed);
    res.writeHead(404).end();
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => site.close());
  const script = buildScheduledGithubPagesWorkflow().match(/node --input-type=module -e '([\s\S]+?)' "/)?.[1];
  assert.ok(script);
  const cli = fileURLToPath(new URL('../bin/cva-dayline.mjs', import.meta.url));
  const envFile = join(dir, 'runner-output');
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, cli], {
    env: { RUNNER_TEMP: dir, GITHUB_ENV: envFile, PAGES_BASE_URL: `http://127.0.0.1:${site.address().port}/channel/` },
  });
  const runnerEnv = await readFile(envFile, 'utf8');
  const live = {
    manifestPath: /^DAYLINE_BASELINE=(.+)$/m.exec(runnerEnv)?.[1],
    seedPath: /^DAYLINE_SEED=(.+)$/m.exec(runnerEnv)?.[1],
  };
  assert.deepEqual(await readFile(live.seedPath), originalSeed);
  assert.deepEqual(JSON.parse(await readFile(live.manifestPath)), JSON.parse(originalManifest));
  const fresh = await setup(dir, 'new');
  await assert.rejects(seedHydrateWorkspace(fresh, { seedPath: join(dir, 'missing.gz') }), /ENOENT/);
  await assert.rejects(seedHydrateWorkspace(fresh, { seedPath: baseUrl, fetchFn: missing }), /PUBLIC_SEED_UNAVAILABLE/);
  const hydrated = await seedHydrateWorkspace(fresh, { seedPath: live.seedPath, ifEmpty: true });
  assert.equal(hydrated.counts.scheduleEvents, 1);
  assert.equal(hydrated.counts.broadcastRecords, 1);
  const restored = { workspace: fresh, outDir: join(dir, 'restored'), baselineManifest: live.manifestPath, nowMs };
  await exportStaticSite(restored);
  const restoredSchedule = JSON.parse(await readFile(join(restored.outDir, 'data', 'schedule.json'), 'utf8'));
  assert.equal(restoredSchedule.schedule.events[0].kind, 'off');

  // Change the baseline fixture, never the current database, to model a cache
  // which lost an image, a temporary video, or an entire verified record.
  async function prior(change) {
    const sample = JSON.parse(gunzipSync(originalSeed));
    change(sample.tables);
    const compressed = gzipSync(JSON.stringify(sample));
    const manifest = JSON.parse(originalManifest);
    manifest.files['data/public-seed.json.gz'] = createHash('sha256').update(compressed).digest('hex');
    const fixtures = join(dir, 'prior');
    await mkdir(fixtures, { recursive: true });
    await writeFile(join(fixtures, 'public-seed.json.gz'), compressed);
    const baselineManifest = join(fixtures, 'manifest.json');
    await writeFile(baselineManifest, JSON.stringify(manifest));
    return { ...restored, baselineManifest, outDir: join(dir, 'alternate') };
  }
  await assert.rejects(exportStaticSite(await prior(tables => {
    tables.gameArtwork = [{ name: 'Game', imageId: 'missing.png' }];
  })), /BLOCKED:images/);
  const video = playback_status => prior(tables => {
    tables.archiveVideos.push({ platform: 'youtube', video_id: 'example', playback_status, published_on: '2026-12-28' });
  });
  await assert.rejects(exportStaticSite(await video('playable')), /BLOCKED:archiveVideos/);
  await exportStaticSite(await video('unverified'));

  const broken = await openDaylineStore(fresh);
  let lastGoodSeed;
  try {
    const collector = await prior(tables => {
      tables.broadcastRecords[0].source = 'collector';
      tables.broadcastRecords[0].record_id = 'history_1';
    });
    await broken.DB.prepare("UPDATE broadcast_records SET source='chzzk_vod'").run();
    await assert.rejects(exportStaticSite(collector), /BLOCKED:broadcastRecords/);
    await broken.DB.prepare('UPDATE broadcast_records SET details_json=?').bind(JSON.stringify({ replacedCollectorId: 'history_1' })).run();
    await exportStaticSite(collector);
    lastGoodSeed = await readFile(join(fresh, 'seed', 'public-seed.json.gz'));
    await broken.DB.prepare("UPDATE broadcast_records SET source='chzzk', record_id='20261227', details_json='{}'").run();
    await assert.rejects(exportStaticSite(restored), /PUBLISH_REGRESSION_GUARD_BLOCKED:broadcastRecords/);
    await broken.DB.prepare("UPDATE broadcast_records SET record_id='20261228'").run();
    await broken.DB.prepare("UPDATE schedule_state SET published_json=? WHERE id=1").bind(schedule.replace('12-29', '12-30')).run();
    await assert.rejects(exportStaticSite(restored), /PUBLISH_REGRESSION_GUARD_BLOCKED:schedule/);
    await broken.DB.prepare("UPDATE schedule_state SET published_json=NULL, published_version=0 WHERE id=1").run();
    await assert.rejects(exportStaticSite({ ...options, workspace: fresh }), /PUBLISH_REGRESSION_GUARD_BLOCKED:schedule/);
  } finally { broken.close(); }
  assert.deepEqual(await readFile(join(data, 'manifest.json')), originalManifest);
  assert.deepEqual(await readFile(join(fresh, 'seed', 'public-seed.json.gz')), lastGoodSeed);
  await assert.rejects(exportStaticSite({ ...options, baselineManifest: join(dir, 'absent') }), /PUBLISH_BASELINE_MISSING/);
  await assert.rejects(exportStaticSite({ ...options, baselineManifest: { counts: { broadcasts: -1, edits: 0 } } }), /PUBLISH_BASELINE_INVALID/);
  await writeFile(join(data, 'manifest.json'), JSON.stringify({ counts: { broadcasts: 0, edits: 0 } }));
  await assert.rejects(exportStaticSite(options), /PUBLISH_BASELINE_SEED_MISSING/);
  await writeFile(join(data, 'manifest.json'), '{');
  await assert.rejects(exportStaticSite(options), SyntaxError);
  assert.deepEqual(await readFile(join(data, 'public-seed.json.gz')), originalSeed);
});
