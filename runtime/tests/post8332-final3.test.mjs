import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { rankStage2UncachedSources, shouldDownloadStage2QueryAudio } from '../src/vodmatch-vtt.mjs';
import { applyWorkspaceSkin, buildAutoSkinDraft, getWorkspaceSkin } from '../src/skin.mjs';
import { initWorkspace } from '../src/init.mjs';
import { startDaylineServer } from '../src/server.mjs';
import { exportStaticSite } from '../src/export-static.mjs';

const CREATED = [];
test.after(async () => {
  await Promise.all(CREATED.map((d) => rm(d, { recursive: true, force: true }).catch(() => {})));
});

async function makeTempDir(prefix) {
  const base = process.env.CHZZ_AGENT_TEMP_ROOT || resolve(process.cwd(), 'work');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, prefix));
  CREATED.push(dir);
  return dir;
}

test('rankStage2UncachedSources prioritizes multi-edit causal coverage and Host-AI nominations over single-use replays', () => {
  const sharedReplay = {
    key: 'youtube:SHAREDREPLY',
    srcPlatform: 'youtube',
    srcVideoId: 'SHAREDREPLY',
    broadcast: { date: '2026-11-10' },
    rankScore: 42,
    cached: false,
    canDownload: true,
    isDirectHint: false,
  };
  const singleReplay = {
    key: 'youtube:SINGLEREPLY',
    srcPlatform: 'youtube',
    srcVideoId: 'SINGLEREPLY',
    broadcast: { date: '2026-11-11' },
    rankScore: 55,
    cached: false,
    canDownload: true,
    isDirectHint: false,
  };
  const nominatedReplay = {
    key: 'youtube:NOMINATEDRP',
    srcPlatform: 'youtube',
    srcVideoId: 'NOMINATEDRP',
    broadcast: { date: '2026-11-09' },
    rankScore: 95,
    cached: false,
    canDownload: true,
    isDirectHint: true,
  };
  const ranked = rankStage2UncachedSources([
    { edit: { videoId: 'e1', viewCount: 5000 }, candRefs: [sharedReplay, singleReplay] },
    { edit: { videoId: 'e2', viewCount: 3000 }, candRefs: [sharedReplay] },
    { edit: { videoId: 'e3', viewCount: 4000 }, candRefs: [sharedReplay] },
    { edit: { videoId: 'e4', viewCount: 2000 }, candRefs: [nominatedReplay] },
  ]);
  assert.equal(ranked[0].srcVideoId, 'NOMINATEDRP');
  assert.equal(ranked[1].srcVideoId, 'SHAREDREPLY');
  assert.equal(ranked[2].srcVideoId, 'SINGLEREPLY');
  assert.equal(ranked[1].totalEditCount, 3);
  assert.equal(ranked[1].highAffinityCount, 3);
});

test('shouldDownloadStage2QueryAudio prevents query-audio budget inversion when source budget is exhausted', () => {
  // Budget exhausted, only 1 weak unrelated cached source (rank 12) while a strong uncached source (rank 75) exists -> skip!
  assert.equal(shouldDownloadStage2QueryAudio({
    queryCached: false,
    canDownloadMoreSrc: false,
    chzzkOnlyMode: false,
    hasDirectHint: false,
    cachedRefs: [{ srcPlatform: 'youtube', rankScore: 12, isDirectHint: false }],
    uncachedRefs: [{ srcPlatform: 'youtube', rankScore: 75, isDirectHint: false }],
  }), false);

  // Already-cached query audio is always allowed (0 download cost)
  assert.equal(shouldDownloadStage2QueryAudio({
    queryCached: true,
    canDownloadMoreSrc: false,
    chzzkOnlyMode: false,
    cachedRefs: [{ srcPlatform: 'youtube', rankScore: 5 }],
    uncachedRefs: [{ srcPlatform: 'youtube', rankScore: 90 }],
  }), true);

  // High-affinity cached source competitive with uncached -> allow!
  assert.equal(shouldDownloadStage2QueryAudio({
    queryCached: false,
    canDownloadMoreSrc: false,
    chzzkOnlyMode: false,
    cachedRefs: [{ srcPlatform: 'youtube', rankScore: 52 }],
    uncachedRefs: [{ srcPlatform: 'youtube', rankScore: 60 }],
  }), true);

  // Directly hinted cached source -> allow!
  assert.equal(shouldDownloadStage2QueryAudio({
    queryCached: false,
    canDownloadMoreSrc: false,
    chzzkOnlyMode: false,
    hasDirectHint: true,
    cachedRefs: [{ srcPlatform: 'youtube', rankScore: 20, isDirectHint: true }],
    uncachedRefs: [{ srcPlatform: 'youtube', rankScore: 80, isDirectHint: false }],
  }), true);

  // Track B chzzkOnlyMode compares against cached Chzzk VODs even after source budget ends
  assert.equal(shouldDownloadStage2QueryAudio({
    queryCached: false,
    canDownloadMoreSrc: false,
    chzzkOnlyMode: true,
    cachedRefs: [{ srcPlatform: 'chzzk', rankScore: 25 }],
    uncachedRefs: [{ srcPlatform: 'chzzk', rankScore: 30 }],
  }), true);

  // 100% of causal candidates are already cached -> allow!
  assert.equal(shouldDownloadStage2QueryAudio({
    queryCached: false,
    canDownloadMoreSrc: false,
    chzzkOnlyMode: false,
    cachedRefs: [{ srcPlatform: 'youtube', rankScore: 10 }],
    uncachedRefs: [],
  }), true);
});

test('buildAutoSkinDraft derives subtle custom skin from avatarPalette and categories without manual HEX', () => {
  const rose = buildAutoSkinDraft({ avatarPalette: ['#e1b1b9', '#b6cce4'], topCategories: ['talk', '그림'] });
  assert.equal(rose.preset, 'berry-rose');
  assert.equal(rose.accentColor, '#e1b1b9');
  assert.equal(rose.intensity, 'subtle');
  assert.equal(rose.defaultTheme, 'light');
  assert.match(rose.surfaceTint, /^#[0-9a-f]{6}$/);

  const blue = buildAutoSkinDraft({ avatarPalette: ['#0ea5e9'], topCategories: ['발로란트'] });
  assert.equal(blue.preset, 'ocean-breeze');
  assert.equal(blue.iconStyle, 'line');
  assert.equal(blue.density, 'compact');

  const noAvatar = buildAutoSkinDraft({ avatarPalette: [], topCategories: ['마인크래프트'] });
  assert.equal(noAvatar.preset, 'forest-mint');
  assert.equal(noAvatar.intensity, 'subtle');
});

test('initWorkspace --skin auto/default and managerLocked preservation work end-to-end', async () => {
  const wsAuto = await makeTempDir('dayline-skin-auto-');
  const initRes = await initWorkspace(wsAuto, {
    name: 'SkinAutoStreamer',
    chzzkChannelId: '1234567890abcdef1234567890abcdef',
    provider: 'rss_public',
    skin: 'auto',
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.skin.intensity, 'subtle');
  assert.notEqual(initRes.skin.preset, 'default');

  // Lock skin and confirm respectLock skips overwrite
  await applyWorkspaceSkin(wsAuto, { preset: 'ocean-breeze', accentColor: '#0284c7', managerLocked: true });
  const skipped = await applyWorkspaceSkin(wsAuto, { preset: 'berry-rose' }, { respectLock: true });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'manager_locked');
  assert.equal((await getWorkspaceSkin(wsAuto)).skin.preset, 'ocean-breeze');

  // Explicit reset unlocks back to default
  const reset = await applyWorkspaceSkin(wsAuto, { reset: true });
  assert.equal(reset.active, false);
  assert.equal(reset.skin.preset, 'default');

  // initWorkspace with skin: 'default' keeps default no-op skin
  const wsDef = await makeTempDir('dayline-skin-def-');
  await initWorkspace(wsDef, {
    name: 'SkinDefaultStreamer',
    chzzkChannelId: 'abcdef1234567890abcdef1234567890',
    provider: 'rss_public',
    skin: 'default',
  });
  assert.equal((await getWorkspaceSkin(wsDef)).active, false);
  const css = await readFile(join(wsDef, 'web', 'channel-pack', 'skin-tokens.css'), 'utf8');
  assert.match(css, /Default DAYLINE skin/);
});

test('local /studio/ GET/POST /api/studio/skin enforces CSRF/loopback, updates all 5 screens, and stays blocked in publicViewerOnly', async () => {
  const ws = await makeTempDir('dayline-studio-skin-');
  await initWorkspace(ws, {
    name: 'StudioSkinStreamer',
    chzzkChannelId: 'fedcba0987654321fedcba0987654321',
    provider: 'rss_public',
  });

  const srv = await startDaylineServer({ workspace: ws, port: 0, publicViewerOnly: false });
  try {
    const sess = await (await fetch(`${srv.origin}/api/studio/session`)).json();
    assert.ok(sess.csrfToken);

    const gRes = await fetch(`${srv.origin}/api/studio/skin`);
    assert.equal(gRes.status, 200);
    const gJson = await gRes.json();
    assert.equal(gJson.ok, true);
    assert.equal(Array.isArray(gJson.presets), true);
    assert.ok(gJson.presets.length >= 7);

    // Reject POST without CSRF token
    const badRes = await fetch(`${srv.origin}/api/studio/skin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.origin },
      body: JSON.stringify({ auto: true }),
    });
    assert.equal(badRes.status, 403);

    // Auto apply with valid CSRF + Origin
    const pRes = await fetch(`${srv.origin}/api/studio/skin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.origin,
        'x-dayline-studio-token': sess.csrfToken,
      },
      body: JSON.stringify({ preset: 'berry-rose', radius: 'bubble', density: 'airy', iconStyle: 'soft-chip', intensity: 'subtle' }),
    });
    assert.equal(pRes.status, 200);
    const pJson = await pRes.json();
    assert.equal(pJson.active, true);
    assert.equal(pJson.skin.preset, 'berry-rose');
    assert.equal(pJson.skin.radius, 'bubble');
    assert.equal(pJson.skin.managerLocked, true);
    assert.equal(pJson.updatedHtml.length, 5);

    const skinCss = await (await fetch(`${srv.origin}/channel-pack/skin-tokens.css`)).text();
    assert.match(skinCss, /data-skin-active="true"/);

    // Reset back to default
    const rRes = await fetch(`${srv.origin}/api/studio/skin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.origin,
        'x-dayline-studio-token': sess.csrfToken,
      },
      body: JSON.stringify({ reset: true }),
    });
    assert.equal(rRes.status, 200);
    assert.equal((await rRes.json()).active, false);
  } finally {
    await srv.close();
  }

  // Public viewer-only mode must block /api/studio/skin
  const pubSrv = await startDaylineServer({ workspace: ws, port: 0, publicViewerOnly: true });
  try {
    const pubGet = await fetch(`${pubSrv.origin}/api/studio/skin`);
    assert.equal(pubGet.status, 403);
  } finally {
    await pubSrv.close();
  }

  // Static export must never leak /studio/
  const outDir = await makeTempDir('dayline-skin-export-');
  await exportStaticSite({ workspace: ws, outDir });
  await assert.rejects(readFile(join(outDir, 'studio', 'index.html'), 'utf8'));
});
