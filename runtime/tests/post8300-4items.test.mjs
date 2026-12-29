import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { extractAndSaveActivities } from '../src/activity-extractor.mjs';
import { applyCuratedActivities, exportCurationCorpus } from '../src/curate.mjs';
import { exportStaticSite, refreshWorkspaceSeedSnapshot } from '../src/export-static.mjs';
import { initWorkspace } from '../src/init.mjs';
import { seedHydrateWorkspace } from '../src/publish-pages.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { captionCandidates, runRecapCaptions } from '../src/vodmatch-vtt.mjs';
import { buildAudioShingleIndex, buildDescriptorsFromPcm, searchAudioSources } from '../src/vodmatch-audio.mjs';
import { coalesceRedundantScheduleEvents } from '../viewer/plan-view.js';
import { publicSchedule } from '../engine/model.mjs';
import { buildSkinTokensCss, resolveAccessibleSkinPalette } from '../viewer/channel-pack/index.js';

async function withTempWs(name, fn) {
  const dir = await mkdtemp(join(tmpdir(), `cva-p8300-${name}-`));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('Item 1A: captionCandidates retains low-priority clickbait edits up to 24 causal replays (<=35d)', () => {
  const edit = {
    videoId: 'ClickBait01',
    title: '아니 이게 진짜 무슨 일이에요 ㅋㅋㅋㅋ',
    publishedOn: '2026-11-30',
    isShort: false,
    meta: { description: '', playbackStatus: 'playable' },
  };
  const replays = [];
  const replayBroadcastMap = new Map();
  for (let d = 1; d <= 30; d += 1) {
    const dt = new Date(Date.parse('2026-11-30T00:00:00Z') - d * 86_400_000).toISOString().slice(0, 10);
    const vid = `Rep${String(d).padStart(8, '0')}`;
    replays.push({ videoId: vid, title: `다시보기 ${dt}`, publishedOn: dt, durationSeconds: 7200, playbackStatus: 'playable' });
    replayBroadcastMap.set(vid, { broadcastKey: `chzzk:${1000 + d}`, date: dt, title: `방송 ${d}`, categories: ['RPG'] });
  }
  const job = captionCandidates(edit, replays, replayBroadcastMap, [], null);
  assert.ok(job.sources.length >= 20, `Expected >=20 causal replay candidates for clickbait edit, got ${job.sources.length}`);
  assert.ok(job.sources.length <= 24, `Expected <=24 cap, got ${job.sources.length}`);
  assert.ok(job.sources.some((s) => s.date <= '2026-11-15'), 'Expected replay >14d old to remain in candidate pool');
});

test('Item 1A: runRecapCaptions prioritizes longform edits over Shorts and does not cap resume:true at 96', async () => {
  await withTempWs('longform-first', async (ws) => {
    const chId = 'aaaa1111bbbb2222cccc3333dddd4444';
    const ytMain = 'UCItem1AMain000000000001';
    const ytVod = 'UCItem1AVod0000000000002';
    await initWorkspace(ws, {
      name: 'LongFirst',
      slug: 'long-first',
      chzzkChannelId: chId,
      youtubeChannelId: ytMain,
      youtubeVodChannelId: ytVod,
      provider: 'rss_public',
    });
    const store = await openDaylineStore(ws);
    const shortIds = new Set();
    const editIds = new Set();
    try {
      const baseMs = Date.parse('2026-11-01T12:00:00+09:00');
      for (let i = 0; i < 6; i += 1) {
        const day = new Date(baseMs + i * 86_400_000).toISOString().slice(0, 10);
        const rep = `RP${String(i).padStart(9, '0')}`;
        const ed = `ED${String(i).padStart(9, '0')}`;
        const sh = `SH${String(i).padStart(9, '0')}`;
        editIds.add(ed);
        shortIds.add(sh);
        store.sqlite.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
           VALUES ('collector', ?, ?, ?, ?, ?, ?, 'Game', '{}', '{}', ?)`,
        ).run(`r${i}`, day, `${day}T12:00:00+09:00`, `${day}T14:00:00+09:00`, Date.parse(`${day}T14:00:00+09:00`), `방송 ${i}`, `${day}T14:00:00+09:00`);
        store.sqlite.prepare(
          `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
           VALUES ('youtube', ?, ?, ?, ?, ?, ?, '[]', 'youtube_full_replay', 'playable', 'verified_broadcast')`,
        ).run(rep, ytVod, `다시보기 ${day}`, day, JSON.stringify({ videoId: rep, channelId: ytVod, publishedOn: day, durationSeconds: 7200, playbackStatus: 'playable', matchStatus: 'verified_broadcast' }), `다시보기 ${day}`);
        store.sqlite.prepare(
          `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
           VALUES ('youtube', ?, ?, 'broadcast_replay', ?, 'explicit_stated_date')`,
        ).run(rep, day, `https://www.youtube.com/watch?v=${rep}`);
        store.sqlite.prepare(
          `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
           VALUES ('youtube', ?, ?, ?, ?, ?, ?, '[]', 'youtube_edit', 'playable', 'unmatched')`,
        ).run(ed, ytMain, `편집본 ${i}`, day, JSON.stringify({ videoId: ed, channelId: ytMain, publishedOn: day, durationSeconds: 600, playbackStatus: 'playable', matchStatus: 'unmatched' }), `편집본 ${i}`);
        store.sqlite.prepare(
          `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
           VALUES ('youtube', ?, ?, ?, ?, ?, ?, '[]', 'youtube_short', 'playable', 'unmatched')`,
        ).run(sh, ytMain, `쇼츠 ${i}`, day, JSON.stringify({ videoId: sh, channelId: ytMain, publishedOn: day, isShort: true, durationSeconds: 45, playbackStatus: 'playable', matchStatus: 'unmatched' }), `쇼츠 ${i}`);
      }
    } finally {
      store.close();
    }
    const order = [];
    const fakeRunner = {
      binaryPath: process.execPath,
      async execFileFn(_bin, args) {
        const url = args.find((a) => String(a).startsWith('https://')) || '';
        const id = url.split('v=')[1] || '';
        order.push(id);
        return { stdout: '', stderr: '' };
      },
    };
    const res = await runRecapCaptions(ws, {
      from: '2026-10-01',
      end: '2026-12-01',
      nowMs: Date.parse('2026-12-01T00:00:00Z'),
      automatic: false,
      resume: true,
      runner: fakeRunner,
      fetchFn: async () => new Response('', { status: 200 }),
    });
    const firstShortIdx = order.findIndex((id) => shortIds.has(id));
    const lastEditIdx = order.map((id, i) => (editIds.has(id) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    assert.ok(order.length > 0);
    assert.ok(firstShortIdx === -1 || lastEditIdx < firstShortIdx, `Longform edits must run before Shorts; order=${order.join(',')}`);
    assert.ok(res.publicAttempts >= 6);
  });
});

test('Item 2: buildSkinTokensCss eliminates hardcoded yellows & expands 5-screen tokens; curate & seed preserve skin', async () => {
  const defaultCss = buildSkinTokensCss(null);
  assert.equal(defaultCss, '/* Default DAYLINE skin: no overrides applied. */\n');

  const oceanCss = buildSkinTokensCss({
    preset: 'ocean-breeze',
    accentColor: '#0284c7',
    radius: 'bubble',
    density: 'airy',
    iconStyle: 'duotone',
    heroPattern: 'sparkles',
  });
  for (const forbidden of ['#ffca4b', '#ffda68', '#ffcf48', '#f8ead8', '#de8800']) {
    assert.equal(oceanCss.toLowerCase().includes(forbidden), false, `Found leaked yellow hex ${forbidden}`);
  }
  for (const required of [
    '#header .nav',
    '.mast .wday.now',
    '.poster.is-default-skin .waves',
    '.poster.is-default-skin .clouds',
    '.poster.is-default-skin #today',
    '#week-label svg',
    '[aria-checked="true"] .toggle-track',
    '--heat-1: var(--dl-heat-1)',
    '--heat-4: var(--dl-heat-4)',
    'body:has(#report) .broadcast-row',
    'body:has(#mt-app) :is(.mt-card',
    'body:has(#meet-main) .meet-card',
    '[data-skin-icon="duotone"]',
  ]) {
    assert.ok(oceanCss.includes(required), `Missing required skin rule: ${required}`);
  }
  const pal = resolveAccessibleSkinPalette({ preset: 'berry-rose', accentColor: '#be185d' });
  assert.ok(pal.light.contrast.paper >= 4.5);
  assert.ok(pal.dark.contrast.paper >= 4.5);
  assert.equal(pal.light.heat.length, 4);
  assert.equal(pal.dark.heat.length, 4);

  await withTempWs('curate-skin-seed', async (ws) => {
    const chId = '55556666777788889999aaaabbbbcccc';
    await initWorkspace(ws, { name: 'SkinSeed', slug: 'skin-seed', chzzkChannelId: chId, provider: 'rss_public' });
    const corpus = await exportCurationCorpus(ws, { packOverviewOnly: true });
    assert.ok(corpus.corpus.llmOptimizationSignals.skinHints, 'skinHints missing from curation corpus');
    const applied = await applyCuratedActivities(ws, {
      payload: {
        activities: [],
        withdrawnIds: [],
        broadcastCurations: [],
        editCurations: [],
        channelPackPatch: {
          skin: { preset: 'ocean-breeze', radius: 'soft', density: 'airy', iconStyle: 'soft-chip' },
        },
      },
    });
    assert.equal(applied.skinUpdated, true);
    const seedRes = await refreshWorkspaceSeedSnapshot(ws);
    const seedObj = JSON.parse(gunzipSync(await readFile(seedRes.seedPath)).toString('utf8'));
    assert.equal(seedObj.channelPack?.skin?.preset, 'ocean-breeze');

    await withTempWs('hydrate-skin', async (ws2) => {
      await initWorkspace(ws2, { name: 'SkinSeed', slug: 'skin-seed', chzzkChannelId: chId, provider: 'rss_public' });
      const hyd = await seedHydrateWorkspace(ws2, { seedPath: seedRes.seedPath });
      assert.equal(hyd.counts.skinRestored, true);
      const restoredSkin = JSON.parse(await readFile(join(ws2, 'channel-pack', 'skin.json'), 'utf8'));
      assert.equal(restoredSkin.preset, 'ocean-breeze');
      assert.equal(restoredSkin.density, 'airy');
      assert.ok(existsSync(join(ws2, 'web', 'channel-pack', 'skin-tokens.css')));
    });
  });
});

test('Item 3A: coalesceRedundantScheduleEvents suppresses redundant 방송 미정 & timeless generic 방송', () => {
  const input = [
    { id: 'off20', date: '2026-12-20', title: '휴방', status: 'confirmed', kind: 'off' },
    { id: 'sp21', date: '2026-12-21', startAt: '2026-12-21T18:00:00+09:00', title: '괴물컵 팀원 경매', status: 'confirmed', kind: 'broadcast' },
    { id: 'gen21', date: '2026-12-21', startAt: null, title: '방송', status: 'confirmed', kind: 'broadcast', links: [{ kind: 'cafe', url: 'https://cafe.naver.com/test/21', label: '공지' }] },
    { id: 'tent28', date: '2026-12-28', startAt: null, title: '방송 미정', status: 'tentative', kind: 'broadcast', outlook: 'possible_off', links: [{ kind: 'cafe', url: 'https://cafe.naver.com/test/28', label: '공지28' }] },
    { id: 'conf28', date: '2026-12-28', startAt: null, title: '방송', status: 'confirmed', kind: 'broadcast' },
    { id: 'tent29', date: '2026-12-29', startAt: null, title: '방송 미정', status: 'tentative', kind: 'broadcast', outlook: 'possible_off' },
  ];
  const out = coalesceRedundantScheduleEvents(input);
  assert.deepEqual(out.map((e) => e.id), ['off20', 'sp21', 'conf28', 'tent29']);
  assert.equal(out.find((e) => e.id === 'sp21')?.links?.[0]?.url, 'https://cafe.naver.com/test/21');
  assert.equal(out.find((e) => e.id === 'conf28')?.links?.[0]?.url, 'https://cafe.naver.com/test/28');

  const pub = publicSchedule({ published_json: JSON.stringify({ streamer: 'Tester', events: input }) });
  assert.deepEqual(pub.events.map((e) => e.id), ['off20', 'sp21', 'conf28', 'tent29']);
});

test('Item 4: activity extractor merges same-year 2-burst game into a single chip while preserving cross-year splits', async () => {
  await withTempWs('same-year-2burst', async (ws) => {
    const chId = '777788889999aaaabbbbccccddddeeee';
    await initWorkspace(ws, { name: 'BurstTest', slug: 'burst-test', chzzkChannelId: chId, provider: 'rss_public' });
    const store = await openDaylineStore(ws);
    try {
      const ins = (id, date, title, category) => {
        store.sqlite.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
           VALUES ('collector', ?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?)`,
        ).run(id, date, `${date}T18:00:00+09:00`, `${date}T21:00:00+09:00`, Date.parse(`${date}T21:00:00+09:00`), title, category, `${date}T21:00:00+09:00`);
      };
      // Same-year 2 bursts >=90d apart (May & Nov 2026) -> merged into 1 activity
      ins('e1', '2026-05-01', '개척 1일', '명일방주: 엔드필드');
      ins('e2', '2026-05-02', '개척 2일', '명일방주: 엔드필드');
      ins('e3', '2026-05-03', '개척 3일', '명일방주: 엔드필드');
      ins('e4', '2026-11-10', '업데이트 1일', '명일방주: 엔드필드');
      ins('e5', '2026-11-11', '업데이트 2일', '명일방주: 엔드필드');
      ins('e6', '2026-11-12', '업데이트 3일', '명일방주: 엔드필드');

      // Cross-year same-month bursts (Dec 2025 & Dec 2026) -> stay separated
      ins('x1', '2025-12-01', '시즌1', '겨울 대회 게임');
      ins('x2', '2025-12-02', '시즌1', '겨울 대회 게임');
      ins('x3', '2025-12-03', '시즌1', '겨울 대회 게임');
      ins('x4', '2026-12-01', '시즌2', '겨울 대회 게임');
      ins('x5', '2026-12-02', '시즌2', '겨울 대회 게임');
      ins('x6', '2026-12-03', '시즌2', '겨울 대회 게임');

      await extractAndSaveActivities(store, { channelId: chId, nowMs: Date.parse('2026-12-20T00:00:00Z'), workspaceDir: ws });
      const acts = store.sqlite.prepare(`SELECT title, activity_type FROM dayline_activities WHERE withdrawn = 0`).all();
      const endfield = acts.filter((a) => a.title.includes('엔드필드'));
      assert.equal(endfield.length, 1, `Expected same-year 2-burst game to merge into 1, got: ${JSON.stringify(endfield)}`);
      assert.equal(endfield[0].title, '명일방주: 엔드필드');

      const winter = acts.filter((a) => a.title.includes('겨울 대회 게임'));
      assert.equal(winter.length, 2, `Expected cross-year same-month bursts to stay separated, got: ${JSON.stringify(winter)}`);
    } finally {
      store.close();
    }
  });
});

test('Item 1B: streamHlsSegmentsToFfmpeg scales default concurrency and proportional HLS timeout', async () => {
  const audioSrc = await readFile(new URL('../src/vodmatch-audio.mjs', import.meta.url), 'utf8');
  assert.match(audioSrc, /concurrency\s*=\s*32/);
  assert.match(audioSrc, /windowSize\s*=\s*Math\.min\(64/);
  assert.match(audioSrc, /hlsTimeoutMs\s*=\s*Math\.min\(\s*900_000/);

  const vttSrc = await readFile(new URL('../src/vodmatch-vtt.mjs', import.meta.url), 'utf8');
  assert.match(vttSrc, /maxChzzkPrecacheMs/);
  assert.match(vttSrc, /cachedOverlapScore/);
  assert.match(vttSrc, /uncachedPrecachedCount >= 1 && \(Date\.now\(\) - precacheStartMs\) >= effMaxChzzkPrecacheMs/);
  assert.match(vttSrc, /searchAudioSources\(qDesc,\s*srcEntries,\s*\{[^}]*isCompilation[:]\s*isComp/);
});

test('Item 1B: searchAudioSources suppresses overlapping/tiny secondary BGM bleed while keeping genuine 2-broadcast edits', () => {
  const SR = 8000;
  const synth = (seed, seconds) => {
    const out = new Int16Array(Math.floor(SR * seconds));
    let phase = 0;
    let s = seed >>> 0;
    const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
    let freq = 220;
    let amp = 0.5;
    for (let i = 0; i < out.length; i += 1) {
      if (i % 600 === 0) { freq = 160 + Math.pow(rand(), 1.4) * 2800; amp = 0.15 + rand() * 0.75; }
      phase += (2 * Math.PI * freq) / SR;
      out[i] = Math.max(-32767, Math.min(32767, Math.round((Math.sin(phase) * 0.65 + Math.sin(phase * 2.13) * 0.25 + (rand() - 0.5) * 0.1) * amp * 20000)));
    }
    return out;
  };
  const concat = (...arrs) => {
    const out = new Int16Array(arrs.reduce((n, a) => n + a.length, 0));
    let off = 0;
    for (const a of arrs) { out.set(a, off); off += a.length; }
    return out;
  };

  // (a) Shared BGM bleed (past opening-10m guard): query is 220s of broadcast A (at 620..840s),
  // with a 16s identical BGM snippet inside broadcast B (at 640..656s) at overlapping edit time.
  // Because broadcast B hits overlap broadcast A's claimed edit timestamps (and are <5%), B must be dropped.
  const aFull = synth(101, 220);
  const aSrcPcm = concat(synth(102, 620), aFull, synth(103, 20));
  const sharedBgmSlice = aFull.subarray(30 * SR, 46 * SR); // 16s snippet also present in A at edit 30..46s
  const srcA = {
    sourceId: 'chzzk:A',
    broadcastKey: 'chzzk:A',
    broadcastDate: '2026-11-05',
    sourcePlatform: 'chzzk',
    sourceVideoId: 'A',
    desc: buildDescriptorsFromPcm(aSrcPcm),
  };
  srcA.index = buildAudioShingleIndex(srcA.desc);
  const srcBOverlap = {
    sourceId: 'chzzk:B',
    broadcastKey: 'chzzk:B',
    broadcastDate: '2026-10-29',
    sourcePlatform: 'chzzk',
    sourceVideoId: 'B',
    desc: buildDescriptorsFromPcm(concat(synth(202, 640), sharedBgmSlice, synth(303, 40))),
  };
  srcBOverlap.index = buildAudioShingleIndex(srcBOverlap.desc);
  const bleedRes = searchAudioSources(buildDescriptorsFromPcm(aFull), [srcA, srcBOverlap], { mode: 'blind_edit', isShort: false, isCompilation: false });
  assert.equal(bleedRes.length, 1, `Expected overlapping BGM secondary to be suppressed, got ${bleedRes.map((r) => r.sourceId).join(',')}`);
  assert.equal(bleedRes[0].sourceId, 'chzzk:A');

  // (b) Disjoint 2-broadcast edit: 30s from A + 6s gap + 30s from B (hybrid/compilation mode with multi_broadcast allowed).
  const segA = synth(401, 30);
  const segB = synth(502, 30);
  const gap = synth(603, 6);
  const srcDisA = {
    sourceId: 'chzzk:DA',
    broadcastKey: 'chzzk:DA',
    broadcastDate: '2026-11-01',
    sourcePlatform: 'chzzk',
    sourceVideoId: 'DA',
    desc: buildDescriptorsFromPcm(concat(synth(701, 20), segA, synth(702, 20))),
  };
  srcDisA.index = buildAudioShingleIndex(srcDisA.desc);
  const srcDisB = {
    sourceId: 'chzzk:DB',
    broadcastKey: 'chzzk:DB',
    broadcastDate: '2026-11-02',
    sourcePlatform: 'chzzk',
    sourceVideoId: 'DB',
    desc: buildDescriptorsFromPcm(concat(synth(801, 20), segB, synth(802, 20))),
  };
  srcDisB.index = buildAudioShingleIndex(srcDisB.desc);
  const twoEdit = buildDescriptorsFromPcm(concat(segA, gap, segB));
  const twoRes = searchAudioSources(twoEdit, [srcDisA, srcDisB], {
    mode: 'hybrid',
    isShort: false,
    isCompilation: true,
    captionHints: [
      { sourceId: 'chzzk:DA', offsetSeconds: 20 },
      { sourceId: 'chzzk:DB', offsetSeconds: -16 },
    ],
  });
  assert.deepEqual(twoRes.map((r) => r.sourceId).sort(), ['chzzk:DA', 'chzzk:DB']);
});
