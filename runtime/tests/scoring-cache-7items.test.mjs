import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  scoreBroadcastOpenTailCohort,
  scoreEditOpenTailCohort,
  scoreShortOpenTailCohort,
} from '../engine/adaptive-scoring.mjs';
import { startDaylineServer } from '../src/server.mjs';
import { initWorkspace } from '../src/init.mjs';

async function loadPeriodVm(extraGlobals = {}) {
  const baseDir = new URL('../viewer/period/', import.meta.url);
  const coreSrc = await readFile(new URL('core.js', baseDir), 'utf8');
  const scoreSrc = await readFile(new URL('response-score.js', baseDir), 'utf8');
  const vmSrc = await readFile(new URL('view-model.js', baseDir), 'utf8');
  const ctx = {
    URL,
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    WeakSet,
    RegExp,
    Error,
    JSON,
    Intl,
    isFinite,
    parseInt,
    parseFloat,
    console,
    DAYLINE_CHANNEL_PACK: { streamer: { slug: 'test-micro', channelId: 'ch1', name: 'Micro' }, taxonomy: {}, curation: {} },
    ...extraGlobals,
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  runInNewContext(coreSrc, ctx);
  runInNewContext(scoreSrc, ctx);
  runInNewContext(vmSrc, ctx);
  return ctx;
}

test('Item 1: likes === 0 vs likes == null separation preserves monotonicity across backend & frontend', async () => {
  const peer = (id, views, likes) => ({
    videoId: id,
    title: `Edit ${id}`,
    publishedOn: '2026-06-01',
    playbackStatus: 'playable',
    matchStatus: 'verified',
    metrics: {
      views: { value: views, matureValue: views },
      ...(likes === undefined ? {} : { likes: { value: likes, matureValue: likes } }),
    },
  });
  const baseCohort = [
    peer('p1', 120, 5),
    peer('p2', 80, 3),
    peer('p3', 200, 10),
    peer('p4', 150, 6),
    peer('z0', 100, 0),
    peer('z1', 100, 1),
    peer('z2', 100, 2),
    peer('nu', 100, undefined),
  ];

  const editOt = scoreEditOpenTailCohort(baseCohort, { replayPoolCount: 10 });
  const e0 = editOt.results.get('z0').score;
  const e1 = editOt.results.get('z1').score;
  const e2 = editOt.results.get('z2').score;
  const eNull = editOt.results.get('nu').score;
  assert.ok(e0 <= e1 && e1 <= e2, `edit monotonicity broken: ${e0}, ${e1}, ${e2}`);
  assert.ok(eNull > e0, `likes=null (${eNull}) must stay neutral above measured likes=0 (${e0})`);

  const shortCohort = baseCohort.map((x) => ({ ...x, videoKind: 'youtube_short', isShort: true }));
  const shortOt = scoreShortOpenTailCohort(shortCohort);
  const s0 = shortOt.results.get('z0').score;
  const s1 = shortOt.results.get('z1').score;
  const s2 = shortOt.results.get('z2').score;
  assert.ok(s0 <= s1 && s1 <= s2, `short monotonicity broken: ${s0}, ${s1}, ${s2}`);

  const ctx = await loadPeriodVm();
  const VM = ctx.DAYLINE_VIEW;
  const model = VM.normalize({
    mode: 'local-api',
    channel: { id: 'ch1', name: 'Micro' },
    channelPack: { streamer: { slug: 'test-micro', channelId: 'ch1', name: 'Micro' }, taxonomy: {}, curation: {} },
    defaultEndDate: '2026-12-20',
    periods: [{ months: 12, startDate: '2025-12-21', endDate: '2026-12-20', days: 365 }],
    broadcasts: [],
    editCandidates: baseCohort,
    shortCandidates: shortCohort,
    events: [],
  });
  const edits = VM.collectEdits({ mode: 'local-api', editCandidates: baseCohort }, model);
  const byId = new Map(edits.map((e) => [e.videoId, e]));
  const rb0 = VM.editScoreBreakdown(byId.get('z0')).total;
  const rb1 = VM.editScoreBreakdown(byId.get('z1')).total;
  const rb2 = VM.editScoreBreakdown(byId.get('z2')).total;
  assert.ok(rb0 <= rb1 && rb1 <= rb2, `frontend edit monotonicity broken: ${rb0}, ${rb1}, ${rb2}`);
  assert.equal(VM.hasMeasuredLikes({ value: 0 }), true);
  assert.equal(VM.hasMeasuredLikes({ value: null }), false);
  const shorts = VM.collectShorts({ mode: 'local-api', shortCandidates: shortCohort }, model);
  const sById = new Map(shorts.map((s) => [s.videoId, s]));
  const sr0 = VM.shortScoreBreakdown(sById.get('z0')).total;
  const sr1 = VM.shortScoreBreakdown(sById.get('z1')).total;
  const sr2 = VM.shortScoreBreakdown(sById.get('z2')).total;
  assert.ok(sr0 <= sr1 && sr1 <= sr2, `frontend short monotonicity broken: ${sr0}, ${sr1}, ${sr2}`);
});

test('Item 2: single extreme outlier does not compress ranks #2-#6 below 4.5pt spread', () => {
  const views = [500000, 48000, 42000, 36000, 31000, 27000, 15000, 12000, 9000, 7000];
  const edits = views.map((v, i) => ({
    videoId: `v${i}`,
    title: `Video ${i}`,
    publishedOn: '2026-06-01',
    playbackStatus: 'playable',
    matchStatus: 'verified',
    metrics: {
      views: { value: v, matureValue: v },
      likes: { value: Math.round(v * 0.02), matureValue: Math.round(v * 0.02) },
    },
  }));
  const ot = scoreEditOpenTailCohort(edits, { replayPoolCount: 30 });
  const scores = views.map((_, i) => ot.results.get(`v${i}`).score);
  assert.ok(scores[0] >= 97.5 && scores[0] <= 99.0);
  assert.ok(scores[1] - scores[5] >= 4.5, `spread too small: ${scores[1] - scores[5]}`);
});

test('Item 3: agentStandaloneLocked covers/MVs do not cannibalize highlight cohorts or map bubbles', async () => {
  const edits = [
    { videoId: 'cover1', title: '【COVER】 Mega Hit', agentStandaloneLocked: true, matchStatus: 'standalone', playbackStatus: 'playable', publishedOn: '2026-06-05', thumbnailUrl: 'https://i.ytimg.com/vi/cover1/hqdefault.jpg', metrics: { views: { value: 900000, matureValue: 900000 }, likes: { value: 40000, matureValue: 40000 } } },
    { videoId: 'ed1', title: 'Highlight 1', matchStatus: 'verified', playbackStatus: 'playable', publishedOn: '2026-06-10', thumbnailUrl: 'https://i.ytimg.com/vi/ed1/hqdefault.jpg', metrics: { views: { value: 5000, matureValue: 5000 }, likes: { value: 200, matureValue: 200 } } },
    { videoId: 'ed2', title: 'Highlight 2', matchStatus: 'verified', playbackStatus: 'playable', publishedOn: '2026-06-12', thumbnailUrl: 'https://i.ytimg.com/vi/ed2/hqdefault.jpg', metrics: { views: { value: 3000, matureValue: 3000 }, likes: { value: 120, matureValue: 120 } } },
    { videoId: 'ed3', title: 'Highlight 3', matchStatus: 'verified', playbackStatus: 'playable', publishedOn: '2026-06-14', thumbnailUrl: 'https://i.ytimg.com/vi/ed3/hqdefault.jpg', metrics: { views: { value: 1500, matureValue: 1500 }, likes: { value: 60, matureValue: 60 } } },
  ];
  const ot = scoreEditOpenTailCohort(edits, { replayPoolCount: 10 });
  assert.equal(ot.budget.editCount, 3);
  assert.ok(ot.results.get('cover1').score <= 75);
  assert.ok(ot.results.get('ed1').score >= 82);

  const ctx = await loadPeriodVm();
  const VM = ctx.DAYLINE_VIEW;
  const raw = {
    mode: 'local-api',
    channel: { id: 'ch1', name: 'Singer' },
    channelPack: { streamer: { slug: 'singer', channelId: 'ch1', name: 'Singer' }, taxonomy: {}, curation: {} },
    defaultEndDate: '2026-12-20',
    periods: [{ months: 12, startDate: '2025-12-21', endDate: '2026-12-20', days: 365 }],
    broadcasts: [],
    editCandidates: edits,
    shortCandidates: [{ ...edits[0], videoId: 'scover', videoKind: 'youtube_short', isShort: true }],
    events: [],
  };
  const model = VM.normalize(raw);
  const loadedEdits = VM.collectEdits(raw, model);
  const loadedShorts = VM.collectShorts(raw, model);
  assert.equal(VM.isSurfacedKeyEdit(loadedEdits.find((e) => e.videoId === 'cover1'), loadedEdits.length, 0), false);
  assert.equal(VM.isSurfacedKeyShort(loadedShorts[0], 1, 0), false);
  const period = { startDate: '2026-06-01', endDate: '2026-06-30', start: Date.parse('2026-06-01T00:00:00+09:00'), endExclusive: Date.parse('2026-07-01T00:00:00+09:00'), days: 30 };
  assert.equal(VM.editBubbleLayout(loadedEdits, '', period, 1000, model, {}).bubbles.some((b) => b.members.some((m) => m.edit.videoId === 'cover1')), false);
  assert.equal(VM.combinedMapLayout([], loadedEdits, { selected: '', focusedVideo: '' }, period, 1000, model, {}).bubbles.some((b) => b.members.some((m) => m.entryKind === 'youtube' && m.edit.videoId === 'cover1')), false);
});

test('Item 4: micro-channel small-sample scoring & Shorts parity', async () => {
  const ctx = await loadPeriodVm();
  const VM = ctx.DAYLINE_VIEW;
  const microEdits = [
    { videoId: 'm1', title: 'Top Micro Edit', playbackStatus: 'playable', matchStatus: 'verified', publishedOn: '2026-08-01', metrics: { views: { value: 180, matureValue: 180 }, likes: { value: 12, matureValue: 12 } } },
    { videoId: 'm2', title: 'Mid Micro Edit', playbackStatus: 'playable', matchStatus: 'verified', publishedOn: '2026-08-05', metrics: { views: { value: 60, matureValue: 60 }, likes: { value: 3, matureValue: 3 } } },
    { videoId: 'm3', title: 'Low Micro Edit', playbackStatus: 'playable', matchStatus: 'verified', publishedOn: '2026-08-10', metrics: { views: { value: 25, matureValue: 25 }, likes: { value: 0, matureValue: 0 } } },
  ];
  const raw = {
    mode: 'local-api',
    channel: { id: 'ch1', name: 'Micro' },
    channelPack: { streamer: { slug: 'micro', channelId: 'ch1', name: 'Micro' }, taxonomy: {}, curation: {} },
    defaultEndDate: '2026-12-20',
    periods: [{ months: 12, startDate: '2025-12-21', endDate: '2026-12-20', days: 365 }],
    broadcasts: [
      { id: 'chzzk:101', channelId: 'ch1', title: 'B1', broadcastDate: '2026-08-01', startedAt: '2026-08-01T18:00:00+09:00', durationSeconds: 7200, metrics: { vodViews: { value: 90 } }, links: { vod: { matchStatus: 'verified', playbackStatus: 'playable' }, edits: [], youtubeReplays: [] } },
      { id: 'chzzk:102', channelId: 'ch1', title: 'B2', broadcastDate: '2026-08-05', startedAt: '2026-08-05T18:00:00+09:00', durationSeconds: 7200, metrics: { vodViews: { value: 45 } }, links: { vod: { matchStatus: 'verified', playbackStatus: 'playable' }, edits: [], youtubeReplays: [] } },
      { id: 'chzzk:103', channelId: 'ch1', title: 'B3', broadcastDate: '2026-08-10', startedAt: '2026-08-10T18:00:00+09:00', durationSeconds: 7200, metrics: { vodViews: { value: 20 } }, links: { vod: { matchStatus: 'verified', playbackStatus: 'playable' }, edits: [], youtubeReplays: [] } },
    ],
    editCandidates: microEdits,
    shortCandidates: microEdits.map((e) => ({ ...e, videoId: `s_${e.videoId}`, videoKind: 'youtube_short', isShort: true })),
    events: [],
  };
  const model = VM.normalize(raw);
  const loadedEdits = VM.collectEdits(raw, model);
  assert.ok(VM.editScoreBreakdown(loadedEdits.find((e) => e.videoId === 'm1')).total >= 80);
  assert.ok(model.editCohortBounds.medianViews < 200);
  const beShort = scoreShortOpenTailCohort(raw.shortCandidates).results.get('s_m1').score;
  const feShort = VM.shortScoreBreakdown(VM.collectShorts(raw, model).find((s) => s.videoId === 's_m1')).total;
  assert.ok(Math.abs(feShort - beShort) <= 0.2, `BE=${beShort} FE=${feShort}`);
});

test('Item 5: Chzzk-only 60d-expired Jan-Oct broadcasts qualify via linked playable highlights or _arcRank <= 2', async () => {
  const ctx = await loadPeriodVm();
  const VM = ctx.DAYLINE_VIEW;
  const expiredWithEdit = {
    id: 'chzzk:201',
    channelId: 'ch1',
    title: 'Jan Broadcast',
    broadcastDate: '2026-01-15',
    startedAt: '2026-01-15T18:00:00+09:00',
    durationSeconds: 7200,
    eventIds: ['ev-arc'],
    metrics: {},
    links: {
      vod: { matchStatus: 'verified', playbackStatus: 'restricted' },
      youtubeReplays: [],
      edits: [{
        videoId: 'je1',
        title: 'Jan Highlight',
        matchStatus: 'verified',
        attribution: 'single-broadcast-verified',
        episodeVerified: true,
        playbackStatus: 'playable',
        thumbnailUrl: 'https://i.ytimg.com/vi/je1/hqdefault.jpg',
        metrics: { views: { value: 25000, matureValue: 25000 }, likes: { value: 800, matureValue: 800 } },
      }],
    },
  };
  const expiredWithShort = {
    id: 'chzzk:202',
    channelId: 'ch1',
    title: 'Mar Broadcast',
    broadcastDate: '2026-03-10',
    startedAt: '2026-03-10T18:00:00+09:00',
    durationSeconds: 7200,
    eventIds: ['ev-arc'],
    metrics: {},
    links: { vod: { matchStatus: 'verified', playbackStatus: 'restricted' }, youtubeReplays: [], edits: [] },
  };
  const expiredArcFiller = [3, 4].map((n) => ({
    id: `chzzk:20${n}`,
    channelId: 'ch1',
    title: `Apr ${n}`,
    broadcastDate: `2026-04-0${n}`,
    startedAt: `2026-04-0${n}T18:00:00+09:00`,
    durationSeconds: 7200,
    eventIds: ['ev-arc'],
    metrics: {},
    links: { vod: { matchStatus: 'verified', playbackStatus: 'restricted' }, youtubeReplays: [], edits: [] },
  }));
  const raw = {
    mode: 'local-api',
    channel: { id: 'ch1', name: 'ChzzkOnly' },
    channelPack: { streamer: { slug: 'chzzk-only', channelId: 'ch1', name: 'ChzzkOnly' }, taxonomy: {}, curation: {} },
    defaultEndDate: '2026-12-20',
    periods: [{ months: 12, startDate: '2025-12-21', endDate: '2026-12-20', days: 365 }],
    events: [{ id: 'ev-arc', title: 'Arc Series', activityType: 'story', dates: ['2026-01-15', '2026-03-10', '2026-04-03', '2026-04-04'] }],
    broadcasts: [expiredWithEdit, expiredWithShort, ...expiredArcFiller],
    editCandidates: [expiredWithEdit.links.edits[0]],
    shortCandidates: [{
      videoId: 'ms1',
      title: 'Mar Short',
      videoKind: 'youtube_short',
      isShort: true,
      broadcastId: 'chzzk:202',
      relatedBroadcasts: [{ broadcastId: 'chzzk:202', broadcastDate: '2026-03-10' }],
      matchStatus: 'verified',
      playbackStatus: 'playable',
      thumbnailUrl: 'https://i.ytimg.com/vi/ms1/hqdefault.jpg',
      metrics: { views: { value: 18000, matureValue: 18000 }, likes: { value: 700, matureValue: 700 } },
    }],
  };
  const model = VM.normalize(raw);
  const bJan = model.broadcastMap.get('chzzk:201');
  const bMar = model.broadcastMap.get('chzzk:202');
  assert.equal(VM.isSurfacedKeyBroadcast(bJan, 50), true);
  assert.equal(VM.isSurfacedKeyBroadcast(bMar, 45), true);
  assert.equal(VM.broadcastLandmarkMedia(bJan, null, {}).thumbUrl, 'https://i.ytimg.com/vi/je1/hqdefault.jpg');
  assert.equal(VM.broadcastLandmarkMedia(bMar, null, {}).thumbUrl, 'https://i.ytimg.com/vi/ms1/hqdefault.jpg');
  assert.ok(scoreBroadcastOpenTailCohort(model.broadcasts, { shortResults: scoreShortOpenTailCohort(raw.shortCandidates).results }).results.get(bMar).hasSignal);
});

test('Item 6: boot-fetch normalizes ?month= & 30d viewStart/viewEnd to months=12; server reuses warmed m12 cache', async (t) => {
  const bootSrc = await readFile(new URL('../viewer/period/boot-fetch.js', import.meta.url), 'utf8');
  const runBoot = (search) => {
    const requested = [];
    const ctx = {
      URL,
      URLSearchParams,
      location: { search, pathname: '/period/', origin: 'https://example.test', protocol: 'https:' },
      fetch: (url) => { requested.push(url); return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}), text: async () => '{}' }); },
      document: { documentElement: {}, querySelector: () => null },
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    ctx.URLSearchParams = URLSearchParams;
    runInNewContext(bootSrc, ctx);
    return requested[0];
  };
  assert.match(runBoot('?month=2026-03'), /months=12/);
  const vs = Date.parse('2026-05-01T00:00:00Z');
  const ve = Date.parse('2026-05-31T00:00:00Z');
  assert.match(runBoot(`?viewStart=${vs}&viewEnd=${ve}`), /months=12/);
  assert.match(runBoot('?months=3'), /months=3/);

  const wsDir = await mkdtemp(path.join(os.tmpdir(), 'cva-pub-m12-cache-'));
  let srv;
  try {
    await initWorkspace(wsDir, { chzzkChannelId: '0123456789abcdef0123456789abcdef', name: 'CacheTester', shortName: 'CT' });
    const { openDaylineStore } = await import('../src/store.mjs');
    const seedStore = await openDaylineStore(wsDir);
    try {
      await seedStore.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES ('chzzk_vod', '999999', '2026-10-01', '2026-10-01T10:00:00Z', '2026-10-01T14:00:00Z', ?, 'Warm Cache Test', 'talk', '2026-10-01T14:00:00Z', '{"broadcastId":"chzzk:999999","originalVodId":"999999"}')`
      ).bind(Date.parse('2026-10-01T14:00:00Z')).run();
    } finally {
      seedStore.close();
    }
    srv = await startDaylineServer({ workspace: wsDir, port: 0, host: '127.0.0.1' });
    const httpGet = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: srv.port, path: p, agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }).on('error', reject);
    });
    assert.equal((await httpGet('/api/period?months=12')).status, 200);
    const hit = await httpGet('/api/period?broadcast=chzzk%3A999999&months=12');
    assert.equal(hit.status, 200);
    assert.equal(hit.headers['x-dayline-cache'], 'HIT');
  } finally {
    if (srv) await srv.close();
    await new Promise((r) => setTimeout(r, 100));
    await rm(wsDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Item 7: Shorts-only Recap Stage Banner KPI renders 쇼츠 count and includes broadcastShorts views', async () => {
  const appSrc = await readFile(new URL('../viewer/period/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /유튜브 쇼츠/);
  assert.match(appSrc, /broadcastShorts\.reduce/);
  assert.match(appSrc, /standaloneEdit/);
});
