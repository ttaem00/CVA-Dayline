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

test('PERIOD_VERSION stays synced across client caches and backend/archive exclude non-dedicated main-channel membership replays', async () => {
  const { readFileSync } = await import('node:fs');
  const { PERIOD_VERSION, publicPeriod } = await import('../engine/period-api.mjs');
  const { publicArchive, publicArchiveMonth } = await import('../engine/archive.mjs');
  const dsSrc = readFileSync(new URL('../viewer/dayline-data-source.js', import.meta.url), 'utf8');
  const bootSrc = readFileSync(new URL('../viewer/period/boot-fetch.js', import.meta.url), 'utf8');
  const daylineSrc = readFileSync(new URL('../viewer/dayline.js', import.meta.url), 'utf8');
  const cafeSrc = readFileSync(new URL('../viewer/cafe.js', import.meta.url), 'utf8');
  assert.ok(dsSrc.includes(`const EXPECTED_PERIOD_PV = ${PERIOD_VERSION};`));
  assert.ok(bootSrc.includes(`const EXPECTED_PERIOD_PV = ${PERIOD_VERSION};`));
  assert.ok(daylineSrc.includes(`_pv===${PERIOD_VERSION}`));
  assert.ok(daylineSrc.includes("!document.body?.classList?.contains('cafe')"));
  assert.equal(cafeSrc.includes('setInterval(air'), false);

  const ws = mkdtempSync(join(tmpdir(), 'cva-replay-surface-'));
  try {
    const store = await openDaylineStore(ws);
    try {
      const mainCh = 'UC_MAIN_STREAMER_TEST_01';
      const vodCh = 'UC_DED_REPLAY_TEST_0002';
      const channelPack = {
        streamer: {
          slug: 'synth',
          name: 'SynthStreamer',
          channelId: '0123456789abcdef0123456789abcdef',
          youtubeChannelId: mainCh,
          youtubeVodChannelId: vodCh,
          includeShorts: true,
        },
      };
      const now = Date.parse('2026-12-27T00:00:00Z');
      store.sqlite.prepare(`INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
        VALUES ('chzzk_vod', '991121', '2026-11-21', '2026-11-21T16:00:00+09:00', '2026-11-21T22:00:00+09:00', ?, 'Collab', 'Variety', '{}', ?, '2026-11-21T15:00:00Z')`)
        .run(Date.parse('2026-11-21T22:00:00+09:00'), JSON.stringify({ links: [{ url: 'https://chzzk.naver.com/video/991121', relation: 'broadcast_replay' }] }));
      store.sqlite.prepare(`INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
        VALUES ('chzzk_vod', '991128', '2026-11-28', '2026-11-28T13:00:00+09:00', '2026-11-28T17:00:00+09:00', ?, 'Solo', 'Game', '{}', ?, '2026-11-28T10:00:00Z')`)
        .run(Date.parse('2026-11-28T17:00:00+09:00'), JSON.stringify({ links: [{ url: 'https://chzzk.naver.com/video/991128', relation: 'broadcast_replay' }] }));
      const insVid = store.sqlite.prepare(`INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
        VALUES ('youtube', ?, ?, ?, ?, ?, ?, '["videoId","title"]', 'youtube_full_replay', 'playable', ?)`);
      const insRel = store.sqlite.prepare(`INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence) VALUES ('youtube', ?, ?, 'broadcast_replay', ?, 'test')`);
      insVid.run('MainMem0001', mainCh, 'Main Membership Replay 11.21', '2026-11-21', JSON.stringify({ platform: 'youtube', videoId: 'MainMem0001', channelId: mainCh, url: 'https://www.youtube.com/watch?v=MainMem0001', title: 'Main Membership Replay 11.21', thumbnailUrl: 'https://i.ytimg.com/vi/MainMem0001/hqdefault.jpg', durationSeconds: 21000, publishedOn: '2026-11-21', videoKind: 'youtube_full_replay', playbackStatus: 'playable', matchStatus: 'date_only' }), 'Main Membership Replay 11.21', 'date_only');
      insRel.run('MainMem0001', '2026-11-21', 'https://www.youtube.com/watch?v=MainMem0001');
      insVid.run('DedRep00001', vodCh, 'Dedicated Replay 11.21', '2026-12-20', JSON.stringify({ platform: 'youtube', videoId: 'DedRep00001', channelId: vodCh, url: 'https://www.youtube.com/watch?v=DedRep00001', title: 'Dedicated Replay 11.21', thumbnailUrl: 'https://i.ytimg.com/vi/DedRep00001/hqdefault.jpg', durationSeconds: 21000, publishedOn: '2026-12-20', videoKind: 'youtube_full_replay', playbackStatus: 'playable', matchStatus: 'verified_broadcast' }), 'Dedicated Replay 11.21', 'verified_broadcast');
      insRel.run('DedRep00001', '2026-11-21', 'https://www.youtube.com/watch?v=DedRep00001');
      insVid.run('MainMem0002', mainCh, 'Main Membership Replay 11.28', '2026-12-01', JSON.stringify({ platform: 'youtube', videoId: 'MainMem0002', channelId: mainCh, url: 'https://www.youtube.com/watch?v=MainMem0002', title: 'Main Membership Replay 11.28', thumbnailUrl: 'https://i.ytimg.com/vi/MainMem0002/hqdefault.jpg', durationSeconds: 14400, publishedOn: '2026-12-01', videoKind: 'youtube_full_replay', playbackStatus: 'playable', matchStatus: 'date_only' }), 'Main Membership Replay 11.28', 'date_only');
      insRel.run('MainMem0002', '2026-11-28', 'https://www.youtube.com/watch?v=MainMem0002');

      const period = await publicPeriod(store.DB, new URLSearchParams({ months: '12' }), now, null, { channelPack });
      assert.equal(period._pv, PERIOD_VERSION);
      assert.deepEqual((period.broadcasts.find(x => x.id === 'chzzk:991121')?.links?.youtubeReplays || []).map(r => r.videoId), ['DedRep00001']);
      assert.deepEqual((period.broadcasts.find(x => x.id === 'chzzk:991128')?.links?.youtubeReplays || []).map(r => r.videoId), []);
      assert.deepEqual((period.replayCandidates || []).map(r => r.videoId), ['DedRep00001']);
      assert.equal(period.broadcasts.some(x => x.id === 'record:youtube_replay:MainMem0001'), false);
      assert.equal(period.broadcasts.some(x => x.id === 'record:youtube_replay:MainMem0002'), false);

      const arcFlat = await publicArchive(store.DB, new URLSearchParams({ kind: 'video', view: 'flat' }), now, { channelPack });
      assert.deepEqual(arcFlat.items.map(i => i.video.videoId), ['DedRep00001']);
      const arcMonth = await publicArchiveMonth(store.DB, new URLSearchParams({ month: '2026-11' }), { channelPack });
      assert.deepEqual(arcMonth.items.filter(i => i.kind === 'video').map(i => i.video.videoId), ['DedRep00001']);
      const arcRec = await publicArchive(store.DB, new URLSearchParams({ kind: 'record', view: 'broadcast' }), now, { channelPack });
      assert.deepEqual((arcRec.items.find(i => i.key?.includes('991121'))?.broadcastReplays || []).map(v => v.videoId), ['DedRep00001']);
    } finally {
      store.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('boot-fetch and dayline-data-source avoid res.clone(), fix boot stale _pv TDZ, and retry stale HTTP disk cache once', async () => {
  const { PERIOD_VERSION } = await import('../engine/period-api.mjs');
  const dsSrc = readFileSync(new URL('../viewer/dayline-data-source.js', import.meta.url), 'utf8');
  const bootSrc = readFileSync(new URL('../viewer/period/boot-fetch.js', import.meta.url), 'utf8');
  assert.equal(/\bres\.clone\s*\(/.test(bootSrc), false);
  assert.equal(/\bres\.clone\s*\(/.test(dsSrc), false);

  const periodUrl = 'http://127.0.0.1:48721/api/period?broadcast=chzzk%3A991121&months=12';

  const tdzRequests = [];
  const tdzDeleted = [];
  const tdzBox = {
    location: new URL('http://127.0.0.1:48721/period/?broadcast=chzzk%3A991121'),
    URL, URLSearchParams, Response, DOMException,
    caches: {
      async open() {
        return {
          async match() { return null; },
          async put() {},
          async delete(key) { tdzDeleted.push(String(key)); return true; },
        };
      },
    },
    __DAYLINE_PERIOD_BOOT__: {
      href: periodUrl,
      promise: Promise.resolve({ _pv: PERIOD_VERSION - 2, compact: 1, corpusRevision: 'old', broadcasts: [] }),
    },
    fetch: async (url, opts) => {
      tdzRequests.push({ url: String(url), cache: opts?.cache });
      return Response.json({ _pv: PERIOD_VERSION, compact: 1, corpusRevision: 'fresh', broadcasts: [] });
    },
  };
  tdzBox.window = tdzBox;
  vm.runInNewContext(dsSrc, tdzBox);
  const tdzDs = tdzBox.DaylineDataSource.createDataSource({ basePath: '', fetch: tdzBox.fetch });
  const recovered = await tdzDs.fetchPeriod({ search: '?broadcast=chzzk%3A991121', isTimeline: false });
  assert.equal(recovered._pv, PERIOD_VERSION);
  assert.equal(recovered.corpusRevision, 'fresh');
  assert.equal(tdzRequests.length, 1);
  assert.equal(tdzRequests[0].cache, 'no-cache');
  assert.ok(tdzDeleted.length >= 1);

  const bootRequests = [];
  const storedEntries = new Map();
  const idleTasks = [];
  const bootBox = {
    location: new URL('http://127.0.0.1:48721/period/?broadcast=chzzk%3A991121'),
    URL, URLSearchParams, Response,
    requestIdleCallback: fn => idleTasks.push(fn),
    localStorage: { getItem: () => '', setItem() {} },
    caches: {
      async open() {
        return {
          async match(key) { return storedEntries.get(String(key))?.clone?.() || null; },
          async put(key, res) { storedEntries.set(String(key), res); },
          async delete(key) { return storedEntries.delete(String(key)); },
        };
      },
    },
    fetch: async (url, opts) => {
      bootRequests.push({ url: String(url), cache: opts?.cache });
      if (opts?.cache === 'no-cache') {
        return Response.json({ _pv: PERIOD_VERSION, compact: 1, corpusRevision: 'fresh-pv', broadcasts: [] }, {
          headers: { 'X-Corpus-Revision': 'fresh-pv', ETag: `W/"dl-pv${PERIOD_VERSION}-ok"` },
        });
      }
      return Response.json({ _pv: PERIOD_VERSION - 2, compact: 1, corpusRevision: 'stale-pv', broadcasts: [] }, {
        headers: { 'X-Corpus-Revision': 'stale-pv', ETag: 'W/"dl-old"' },
      });
    },
  };
  bootBox.window = bootBox;
  vm.runInNewContext(bootSrc, bootBox);
  vm.runInNewContext(dsSrc, bootBox);
  const ds2 = bootBox.DaylineDataSource.createDataSource({ basePath: '', fetch: bootBox.fetch });
  const bootRecovered = await ds2.fetchPeriod({ search: '?broadcast=chzzk%3A991121', isTimeline: false });
  assert.equal(bootRecovered._pv, PERIOD_VERSION);
  assert.equal(bootRecovered.corpusRevision, 'fresh-pv');
  assert.deepEqual(bootRequests.map(r => r.cache), ['default', 'no-cache']);
  for (const fn of idleTasks.splice(0)) await fn();
  await new Promise(resolve => setImmediate(resolve));
  const cachedJson = await storedEntries.get(periodUrl)?.json();
  assert.equal(cachedJson?._pv, PERIOD_VERSION);
});
