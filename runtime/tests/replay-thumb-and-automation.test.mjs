import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildWindowsDailyTaskXml,
  generateAutomationConfigs,
  planStudioWindowsTasks,
} from '../src/automation-templates.mjs';
import { createSyncDaemon } from '../src/daemon.mjs';
import { buildScheduledGithubPagesWorkflow } from '../src/publish-pages.mjs';
import { openDaylineStore, resolveWorkspacePaths } from '../src/store.mjs';
import { mkdir, writeFile } from 'node:fs/promises';

function loadPeriodViewModel() {
  const ctx = vm.createContext({
    window: {},
    globalThis: {},
    URL,
    URLSearchParams,
    Date,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    Intl,
    isFinite,
    parseInt,
    parseFloat,
  });
  ctx.globalThis = ctx;
  ctx.window = ctx;
  for (const rel of [
    '../viewer/period/core.js',
    '../viewer/period/response-score.js',
    '../viewer/period/view-model.js',
  ]) {
    const abs = new URL(rel, import.meta.url);
    vm.runInContext(readFileSync(abs, 'utf8'), ctx, { filename: rel });
  }
  return ctx.window.DAYLINE_VIEW;
}

test('view-model defaults to 1:1 confirmed YouTube full-replay thumbnail and keeps Chzzk opt-out + combined_day guard', () => {
  const V = loadPeriodViewModel();
  const chzzkUrl = 'https://video-phinf.pstatic.net/public/chzzk_1001.jpg';
  const ytUrl = 'https://i.ytimg.com/vi/AbCdEfGhIjK/hqdefault.jpg';
  const b = {
    id: 'chzzk:1001',
    originalVodId: '1001',
    broadcastDate: '2026-10-27',
    durationSeconds: 18000,
    categories: ['ActionRPG'],
    thumbnail: {
      origin: 'youtube_replay',
      rightsStatus: 'public-cdn',
      originalVodId: '1001',
      sourceUrl: ytUrl,
    },
    vodThumbnail: {
      origin: 'chzzk_original',
      rightsStatus: 'public-cdn',
      originalVodId: '1001',
      sourceUrl: chzzkUrl,
    },
    links: {
      vod: { url: 'https://chzzk.naver.com/video/1001', matchStatus: 'verified', playbackStatus: 'playable', thumbnailUrl: chzzkUrl },
      youtubeReplays: [{
        videoId: 'AbCdEfGhIjK',
        title: 'Full Replay',
        url: 'https://www.youtube.com/watch?v=AbCdEfGhIjK',
        thumbnailUrl: ytUrl,
        relationScope: 'single_day_broadcast',
        attribution: 'single-broadcast-verified',
        matchStatus: 'verified',
        playbackStatus: 'playable',
        durationSeconds: 18000,
      }],
      edits: [],
    },
  };

  const defaultPref = V.preferredBroadcastMedia(b, {});
  assert.equal(defaultPref?.sourceKind, 'youtube_full_replay');
  assert.equal(defaultPref?.thumbUrl, ytUrl);

  const defaultLandmark = V.broadcastLandmarkMedia(b, null, {});
  assert.equal(defaultLandmark.thumbUrl, ytUrl);
  assert.equal(defaultLandmark.fallbackUrl, chzzkUrl);

  const optOutPref = V.preferredBroadcastMedia(b, { preferYoutubeReplay: false });
  assert.equal(optOutPref, null);
  const optOutThumb = V.thumbnailFor(b, null, { preferYoutubeReplay: false });
  assert.equal(optOutThumb?.sourceUrl, chzzkUrl);

  const bCombined = {
    ...b,
    id: 'chzzk:1002',
    thumbnail: b.vodThumbnail,
    links: {
      ...b.links,
      youtubeReplays: [{
        ...b.links.youtubeReplays[0],
        relationScope: 'combined_day_broadcast',
        attribution: 'same-day-unattributed',
      }],
    },
  };
  assert.equal(V.preferredBroadcastMedia(bCombined, {}), null);

  // Dual-channel guard: main-channel or members-only replays must NOT override native Chzzk thumb
  const mainCh = 'UC_MAIN_TEST_00000000001';
  const vodCh = 'UC_VOD_TEST_000000000002';
  const mainYtUrl = 'https://i.ytimg.com/vi/MainMem0001/hqdefault.jpg';
  const bMainReplay = {
    ...b,
    id: 'chzzk:1003',
    _mainChannelId: mainCh,
    _vodChannelId: vodCh,
    thumbnail: { origin: 'youtube_replay', rightsStatus: 'public-cdn', originalVodId: 'youtube:MainMem0001', sourceUrl: mainYtUrl },
    links: {
      ...b.links,
      youtubeReplays: [{
        ...b.links.youtubeReplays[0],
        videoId: 'MainMem0001',
        channelId: mainCh,
        thumbnailUrl: mainYtUrl,
      }],
    },
  };
  assert.equal(V.preferredBroadcastMedia(bMainReplay, {}), null);
  assert.equal(V.thumbnailFor(bMainReplay, null, {})?.sourceUrl, chzzkUrl);

  const bBoth = {
    ...b,
    id: 'chzzk:1004',
    _mainChannelId: mainCh,
    _vodChannelId: vodCh,
    links: {
      ...b.links,
      youtubeReplays: [
        { ...b.links.youtubeReplays[0], videoId: 'MainMem0001', channelId: mainCh, thumbnailUrl: mainYtUrl, metrics: { views: { value: 99999 } } },
        { ...b.links.youtubeReplays[0], channelId: vodCh, metrics: { views: { value: 100 } } },
      ],
    },
  };
  assert.equal(V.preferredBroadcastMedia(bBoth, {})?.thumbUrl, ytUrl);

  const bMembers = {
    ...b,
    id: 'chzzk:1005',
    _mainChannelId: mainCh,
    _vodChannelId: vodCh,
    links: {
      ...b.links,
      youtubeReplays: [{ ...b.links.youtubeReplays[0], channelId: vodCh, membershipOnly: true, playbackStatus: 'members_only' }],
    },
  };
  assert.equal(V.preferredBroadcastMedia(bMembers, {}), null);
});

test('scheduled GitHub Pages workflow invokes Zero-LLM reconcile command', () => {
  const yaml = buildScheduledGithubPagesWorkflow({
    cron: '0 */6 * * *',
    workspaceRel: './workspace',
    cliRel: './runtime/bin/cva-dayline.mjs',
  });
  assert.match(yaml, /reconcile --workspace "\.\/workspace" --months 12 --llm none --skip-sync/);
  assert.doesNotMatch(yaml, /vodmatch-vtt --workspace/);
});

test('automation templates emit reconcile --months 12 and accept both legacy auto-curate and reconcile XMLs', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'cva-auto-tpl-'));
  try {
    const cfgDir = resolveWorkspacePaths(ws);
    await mkdir(cfgDir.stateDir, { recursive: true });
    await writeFile(cfgDir.configPath, JSON.stringify({ streamer: { slug: 'demo', name: 'Demo' } }), 'utf8');
    const out = await generateAutomationConfigs(ws, { llm: 'codex', time: '09:30' });
    const plist = Object.entries(out.previews).find(([k]) => k.endsWith('.plist'))?.[1] || '';
    const service = Object.entries(out.previews).find(([k]) => k.endsWith('.service'))?.[1] || '';
    const cron = Object.entries(out.previews).find(([k]) => k.endsWith('crontab.txt'))?.[1] || '';
    assert.match(plist, /<string>reconcile<\/string>/);
    assert.match(service, /reconcile --workspace .* --months 12 --llm codex/);
    assert.match(cron, /reconcile --workspace .* --months 12 --llm codex/);

    const winWs = 'C:\\Users\\demo\\dayline-ws';
    const cli = 'C:\\Users\\demo\\CVA-Dayline\\runtime\\bin\\cva-dayline.mjs';
    const xmlNew = buildWindowsDailyTaskXml({ cliBin: cli, wsRoot: winWs, llm: 'codex', hhmm: '09:30', nodeExe: 'C:\\Program Files\\nodejs\\node.exe' });
    assert.match(xmlNew, /reconcile --workspace .* --months 12 --llm codex/);
    const xmlLegacy = xmlNew.replace('reconcile --workspace', 'auto-curate --workspace').replace(' --months 12', '');
    const { win32 } = await import('node:path');
    const { createHash } = await import('node:crypto');
    const key = createHash('sha256').update(win32.normalize(winWs).replace(/\\+$/, '').toLowerCase()).digest('hex').slice(0, 16);
    const taskName = `CVA-Dayline-${key}-codex`;
    const planNew = planStudioWindowsTasks({ wsRoot: winWs, slug: 'demo', targetLlms: ['codex'], enabled: true }, new Map([[taskName, xmlNew]]));
    const planLegacy = planStudioWindowsTasks({ wsRoot: winWs, slug: 'demo', targetLlms: ['codex'], enabled: true }, new Map([[taskName, xmlLegacy]]));
    assert.deepEqual(planNew.registered, ['codex']);
    assert.deepEqual(planLegacy.registered, ['codex']);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('sync daemon runs Track B lite matching, activity extraction, and curation when youtubeVodChannelId is absent', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'cva-daemon-trackb-'));
  try {
    const paths = resolveWorkspacePaths(ws);
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.configPath, JSON.stringify({
      streamer: { slug: 'trackb', name: 'TrackB', channelId: '0123456789abcdef0123456789abcdef', youtubeVodChannelId: '' },
    }), 'utf8');
    const store = await openDaylineStore(ws);
    store.close();

    let vttCalled = 0;
    let liteCalled = 0;
    let activitiesCalled = 0;
    let curatedCalled = 0;
    const daemon = createSyncDaemon({
      workspace: ws,
      syncFn: async () => ({ ok: true, upsertedCount: 2 }),
      vodmatchVttFn: async () => { vttCalled += 1; return { ok: true }; },
      vodmatchLiteFn: async () => { liteCalled += 1; return { ok: true, matched: 1 }; },
      extractActivitiesFn: async () => { activitiesCalled += 1; return { ok: true }; },
      recomputeCurationsFn: async () => { curatedCalled += 1; return { ok: true }; },
    });
    const res = await daemon.checkTick({ force: true });
    assert.equal(res.ok, true);
    assert.equal(vttCalled, 0);
    assert.equal(liteCalled, 1);
    assert.equal(activitiesCalled, 1);
    assert.equal(curatedCalled, 1);
    assert.equal(res.vodmatchVtt?.reason, 'no_replay_channel_track_b');
    assert.equal(res.activitiesRefreshed, true);
    assert.equal(res.curationRecomputed, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
