import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportStaticSite } from '../src/export-static.mjs';
import { extractAndSaveActivities } from '../src/activity-extractor.mjs';
import { runVodMatchLite } from '../src/vodmatch-lite.mjs';
import { recoverPreHistoryDedicatedReplays } from '../src/chzzk-sync.mjs';
import { initWorkspace, syncWorkspaceViewerAssets } from '../src/init.mjs';
import { applyWorkspaceSkin, getWorkspaceSkin, listSkinPresets } from '../src/skin.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { pairReplayToBroadcast, runRecapCaptions } from '../src/vodmatch-vtt.mjs';
import { periodQueryOptions, publicPeriod } from '../engine/period-api.mjs';
import {
  buildSkinTokensCss,
  isDefaultPackSkin,
  normalizePackSkin,
  resolveAccessibleSkinPalette,
  wcagContrastRatio,
} from '../viewer/channel-pack/index.js';

async function withTempWs(name, fn) {
  const dir = await mkdtemp(join(tmpdir(), `cva-5skin-${name}-`));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('Item 1: runRecapCaptions sweeps >12 videos with yt-dlp runner and stops immediately on 429', async () => {
  await withTempWs('vtt-sweep', async (ws) => {
    const chId = 'aaaabbbbccccddddeeeeffff11112222';
    const ytMain = 'UCItem1TestMain000000001';
    const ytVod = 'UCItem1TestVod0000000001';
    await initWorkspace(ws, {
      name: 'SweepTest',
      slug: 'sweep-test',
      chzzkChannelId: chId,
      youtubeChannelId: ytMain,
      youtubeVodChannelId: ytVod,
      provider: 'rss_public',
    });
    const store = await openDaylineStore(ws);
    try {
      const baseMs = Date.parse('2026-10-01T12:00:00+09:00');
      for (let i = 0; i < 16; i += 1) {
        const day = new Date(baseMs + i * 86_400_000).toISOString().slice(0, 10);
        const startIso = `${day}T12:00:00+09:00`;
        const endIso = `${day}T14:00:00+09:00`;
        const vid = `ED${String(i).padStart(9, '0')}`;
        const rep = `RP${String(i).padStart(9, '0')}`;
        store.sqlite.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
           VALUES ('collector', ?, ?, ?, ?, ?, ?, 'Game', '{}', '{}', ?)`,
        ).run(`r${i}`, day, startIso, endIso, Date.parse(endIso), `방송 ${i}`, endIso);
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
        ).run(vid, ytMain, `편집본 ${i}`, day, JSON.stringify({ videoId: vid, channelId: ytMain, publishedOn: day, durationSeconds: 600, playbackStatus: 'playable', matchStatus: 'unmatched' }), `편집본 ${i}`);
      }
    } finally {
      store.close();
    }

    const calls = [];
    const fakeRunner = {
      binaryPath: process.execPath,
      async execFileFn(_bin, args) {
        const url = args.find((a) => String(a).startsWith('https://')) || '';
        const id = url.split('v=')[1] || '';
        calls.push(id);
        return { stdout: '', stderr: '' };
      },
    };
    const res = await runRecapCaptions(ws, {
      from: '2026-09-01',
      end: '2026-12-01',
      nowMs: Date.parse('2026-12-01T00:00:00Z'),
      automatic: false,
      resume: false,
      runner: fakeRunner,
      fetchFn: async () => new Response('', { status: 200 }),
    });
    assert.ok(res.publicAttempts > 12, `Expected >12 attempts with yt-dlp runner, got ${res.publicAttempts}`);

    // Verify immediate stop on 429 (restricted)
    const calls429 = [];
    const fake429Runner = {
      binaryPath: process.execPath,
      async execFileFn(_bin, args) {
        const url = args.find((a) => String(a).startsWith('https://')) || '';
        calls429.push(url);
        const err = new Error('HTTP Error 429: Too Many Requests');
        err.stderr = 'HTTP Error 429: Too Many Requests';
        throw err;
      },
    };
    await withTempWs('vtt-429', async (ws2) => {
      await initWorkspace(ws2, {
        name: 'Sweep429',
        slug: 'sweep-429',
        chzzkChannelId: chId,
        youtubeChannelId: ytMain,
        youtubeVodChannelId: ytVod,
        provider: 'rss_public',
      });
      const st2 = await openDaylineStore(ws2);
      try {
        for (let i = 0; i < 6; i += 1) {
          const day = `2026-10-0${i + 1}`;
          const vid = `E4${String(i).padStart(9, '0')}`;
          const rep = `R4${String(i).padStart(9, '0')}`;
          st2.sqlite.prepare(
            `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
             VALUES ('collector', ?, ?, ?, ?, ?, ?, 'Game', '{}', '{}', ?)`,
          ).run(`r${i}`, day, `${day}T12:00:00+09:00`, `${day}T14:00:00+09:00`, Date.parse(`${day}T14:00:00+09:00`), `방송 ${i}`, `${day}T14:00:00+09:00`);
          st2.sqlite.prepare(
            `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
             VALUES ('youtube', ?, ?, ?, ?, ?, ?, '[]', 'youtube_full_replay', 'playable', 'verified_broadcast')`,
          ).run(rep, ytVod, `다시보기 ${day}`, day, JSON.stringify({ videoId: rep, channelId: ytVod, publishedOn: day, durationSeconds: 7200, playbackStatus: 'playable', matchStatus: 'verified_broadcast' }), `다시보기 ${day}`);
          st2.sqlite.prepare(
            `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
             VALUES ('youtube', ?, ?, 'broadcast_replay', ?, 'explicit_stated_date')`,
          ).run(rep, day, `https://www.youtube.com/watch?v=${rep}`);
          st2.sqlite.prepare(
            `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
             VALUES ('youtube', ?, ?, ?, ?, ?, ?, '[]', 'youtube_edit', 'playable', 'unmatched')`,
          ).run(vid, ytMain, `편집본 ${i}`, day, JSON.stringify({ videoId: vid, channelId: ytMain, publishedOn: day, durationSeconds: 600, playbackStatus: 'playable', matchStatus: 'unmatched' }), `편집본 ${i}`);
        }
      } finally {
        st2.close();
      }
      const res429 = await runRecapCaptions(ws2, {
        from: '2026-09-01',
        end: '2026-12-01',
        nowMs: Date.parse('2026-12-01T00:00:00Z'),
        automatic: false,
        resume: false,
        runner: fake429Runner,
        fetchFn: async () => new Response('', { status: 429 }),
      });
      assert.equal(res429.runnerBlocked, true);
      assert.equal(res429.publicAttempts, 1, 'yt-dlp 429 must immediately stop further VTT fetches');
    });
  });
});

test('Item 2: activity extractor merges 2-burst games, unifies story type, and never emits raw ISO date titles', async () => {
  await withTempWs('activity-merge', async (ws) => {
    const chId = '11112222333344445555666677779999';
    await initWorkspace(ws, { name: 'ActTest', slug: 'act-test', chzzkChannelId: chId, provider: 'rss_public' });
    const store = await openDaylineStore(ws);
    try {
      const insertRec = (id, date, title, category) => {
        store.sqlite.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
           VALUES ('collector', ?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?)`,
        ).run(id, date, `${date}T18:00:00+09:00`, `${date}T21:00:00+09:00`, Date.parse(`${date}T21:00:00+09:00`), title, category, `${date}T21:00:00+09:00`);
      };
      // Pass 4 storyByCat: short gap around 엔딩 must NOT split into two ISO-dated activities
      insertRec('s1', '2026-10-17', '스토리 게임 1장 시작', '테스트 RPG');
      insertRec('s2', '2026-10-20', '스토리 게임 엔딩 달리기', '테스트 RPG');
      insertRec('s3', '2026-10-25', '스토리 게임 2장 이어하기', '테스트 RPG');
      // Pass 5 seriesByGame: 2 bursts within <90d where only burst 2 has story cue -> merged into 1 story activity
      insertRec('g1', '2026-03-01', '플레이 A', '인디 모험');
      insertRec('g2', '2026-03-02', '플레이 B', '인디 모험');
      insertRec('g3', '2026-03-03', '플레이 C', '인디 모험');
      insertRec('g4', '2026-05-01', '본편 도전', '인디 모험');
      insertRec('g5', '2026-05-02', '엔딩 보기', '인디 모험');
      insertRec('g6', '2026-05-03', '진엔딩 도전', '인디 모험');
      // Pass 5 cross-year same-month duplicate -> separated with 25.12월 / 26.12월 & unified type
      insertRec('c1', '2025-12-01', '시즌1 시작', '겨울 서바이벌');
      insertRec('c2', '2025-12-02', '시즌1 진행', '겨울 서바이벌');
      insertRec('c3', '2025-12-03', '시즌1 진행', '겨울 서바이벌');
      insertRec('c4', '2026-12-01', '시즌2 본편 엔딩', '겨울 서바이벌');
      insertRec('c5', '2026-12-02', '시즌2 진행', '겨울 서바이벌');
      insertRec('c6', '2026-12-03', '시즌2 진행', '겨울 서바이벌');

      await extractAndSaveActivities(store, { channelId: chId, nowMs: Date.parse('2026-12-20T00:00:00Z'), workspaceDir: ws });
      const acts = store.sqlite.prepare(`SELECT activity_id, title, activity_type FROM dayline_activities WHERE withdrawn = 0`).all();

      for (const a of acts) {
        assert.equal(/\(20\d{2}-\d{2}-\d{2}\)/.test(a.title), false, `Raw ISO date leaked into activity title: ${a.title}`);
      }
      const indie = acts.filter((a) => a.title.includes('인디 모험'));
      assert.equal(indie.length, 1, `Expected 2-burst <90d game to merge into 1, got: ${JSON.stringify(indie)}`);
      assert.equal(indie[0].activity_type, 'story');

      const winter = acts.filter((a) => a.title.includes('겨울 서바이벌'));
      assert.equal(winter.length, 2, `Expected cross-year same-month bursts to stay separated: ${JSON.stringify(winter)}`);
      assert.ok(winter.every((w) => w.activity_type === 'story'), `Both seasons must share unified story type: ${JSON.stringify(winter)}`);
      assert.ok(winter.some((w) => w.title.includes('25.12월')));
      assert.ok(winter.some((w) => w.title.includes('26.12월')));
      const testRpg = acts.filter((a) => a.title.includes('테스트 RPG'));
      assert.equal(testRpg.length, 1, `Short-gap 엔딩 must not split story campaign: ${JSON.stringify(testRpg)}`);
    } finally {
      store.close();
    }
  });
});

test('Item 3: 370d yearless replay lookback and pre-history dedicated replay fallback', async () => {
  const paired = pairReplayToBroadcast(
    {
      videoId: 'DL370REPLAY',
      title: '5월 30일 본편 다시보기',
      publishedOn: '2026-12-20',
      publishedAt: '2026-12-20T00:00:00+09:00',
      durationSeconds: 7200,
    },
    [
      {
        id: 'chzzk:9001',
        date: '2026-05-30',
        startAt: '2026-05-30T18:00:00+09:00',
        endAt: '2026-05-30T20:00:00+09:00',
        durationSeconds: 7200,
        title: '본편 플레이',
        category: 'Game',
      },
    ],
  );
  assert.ok(paired?.broadcast, 'Expected delayed (>180d, <=370d) yearless dated replay to pair');
  assert.equal(paired.broadcast.date, '2026-05-30');

  await withTempWs('prehistory', async (ws) => {
    const chId = '22223333444455556666777788889999';
    const ytVod = 'UCPreHistVod000000000001';
    await initWorkspace(ws, { name: 'PreHist', slug: 'pre-hist', chzzkChannelId: chId, youtubeVodChannelId: ytVod, provider: 'rss_public' });
    const store = await openDaylineStore(ws);
    try {
      store.sqlite.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
         VALUES ('chzzk_vod', '5001', '2026-04-01', '2026-04-01T18:00:00+09:00', '2026-04-01T21:00:00+09:00', ?, '4월 첫 방송', 'Talk', '{}', '{}', '2026-04-01T21:00:00+09:00')`,
      ).run(Date.parse('2026-04-01T21:00:00+09:00'));

      // Undated pre-history replay uploaded in February
      store.sqlite.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'PREHIST0001', ?, '겨울 잡담 다시보기', '2026-02-15', ?, '겨울 잡담', '[]', 'youtube_full_replay', 'playable', 'unmatched')`,
      ).run(ytVod, JSON.stringify({ videoId: 'PREHIST0001', channelId: ytVod, publishedOn: '2026-02-15', durationSeconds: 5400, playbackStatus: 'playable', matchStatus: 'unmatched' }));

      // Post-history unlinked replay in May must NOT be turned into upload-date fallback
      store.sqlite.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'POSTHST0001', ?, '5월 무날짜 다시보기', '2026-05-10', ?, '5월', '[]', 'youtube_full_replay', 'playable', 'unmatched')`,
      ).run(ytVod, JSON.stringify({ videoId: 'POSTHST0001', channelId: ytVod, publishedOn: '2026-05-10', durationSeconds: 5400, playbackStatus: 'playable', matchStatus: 'unmatched' }));

      const res = await recoverPreHistoryDedicatedReplays(store, {
        youtubeVodChannelId: ytVod,
        from: '2026-01-01',
        end: '2026-12-20',
        nowMs: Date.parse('2026-12-20T00:00:00Z'),
      });
      assert.equal(res.recoveredCount, 1);
      assert.equal(res.inferredUploadDateCount, 1);

      const rec = store.sqlite.prepare(`SELECT local_date, details_json FROM broadcast_records WHERE source = 'youtube_replay' AND record_id = 'PREHIST0001'`).get();
      assert.equal(rec.local_date, '2026-02-15');
      const det = JSON.parse(rec.details_json);
      assert.equal(det.uploadDateInferred, true);
      assert.equal(det.clockKnown, false);

      const postRec = store.sqlite.prepare(`SELECT 1 FROM broadcast_records WHERE record_id = 'POSTHST0001'`).get();
      assert.equal(postRec, undefined);

      const period = await publicPeriod(store.DB, new URLSearchParams({ from: '2025-12-27', to: '2026-12-28' }), Date.parse('2026-12-28T03:00:00Z'));
      const febNode = period.broadcasts.find((b) => b.broadcastDate === '2026-02-15');
      assert.ok(febNode, 'Pre-history fallback broadcast must appear in publicPeriod');
      assert.equal(febNode.uploadDateInferred, true);

      // Delayed dedicated-channel replay (182d lag, 20100s) against lower-bound external history_* record (12800s)
      store.sqlite.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
         VALUES ('collector', 'history_1780128012000', '2026-05-30', '2026-05-30T17:00:12+09:00', '2026-05-30T20:33:32+09:00', ?, '5월 방송', 'Talk', '{}', ?, '2026-05-30T20:33:32+09:00')`,
      ).run(
        Date.parse('2026-05-30T20:33:32+09:00'),
        JSON.stringify({ broadcastId: 'record:collector:history_1780128012000', historySource: 'chhez' }),
      );
      store.sqlite.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'DELAY260530', ?, '그림 그리기 3부 26.05.30', '2026-11-28', ?, '그림 26.05.30', '[]', 'youtube_full_replay', 'playable', 'unmatched')`,
      ).run(ytVod, JSON.stringify({
        videoId: 'DELAY260530',
        channelId: ytVod,
        publishedOn: '2026-11-28',
        publishedAt: '2026-11-28T03:00:00Z',
        durationSeconds: 20100,
        description: '26.05.30일자 다시보기입니다.',
        playbackStatus: 'playable',
        matchStatus: 'unmatched',
      }));
      await runVodMatchLite(store, { from: '2026-01-01', end: '2026-12-20', nowMs: Date.parse('2026-12-20T00:00:00Z') });
      const delayedVid = store.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id = 'DELAY260530'`).get();
      assert.equal(delayedVid.match_status, 'inferred');
      assert.equal(JSON.parse(delayedVid.metadata_json).matchProof, 'explicit_date_history_replay');
      const delayedRel = store.sqlite.prepare(`SELECT local_date, relation, evidence FROM dayline_archive_relations WHERE video_id = 'DELAY260530' AND relation = 'broadcast_replay'`).get();
      assert.ok(delayedRel, 'Expected broadcast_replay relation for delayed history_* match');
      assert.equal(delayedRel.local_date, '2026-05-30');
      assert.ok(delayedRel.evidence.includes('target:record:collector:history_1780128012000'));
    } finally {
      store.close();
    }
  });
});

test('Item 4: periodQueryOptions accepts 366-370d range and to alias while rejecting conflicting end/to', () => {
  const opts = periodQueryOptions(new URLSearchParams({ from: '2025-12-27', to: '2026-12-28' }));
  assert.equal(opts.from, '2025-12-27');
  assert.equal(opts.end, '2026-12-28');
  const sameOpts = periodQueryOptions(new URLSearchParams({ from: '2025-12-27', end: '2026-12-28', to: '2026-12-28' }));
  assert.equal(sameOpts.end, '2026-12-28');
  assert.throws(() => periodQueryOptions(new URLSearchParams({ from: '2025-12-27', end: '2026-12-27', to: '2026-12-28' })), /INVALID_PERIOD_QUERY/);
});

test('Item 5: declarative skin tokens clamp WCAG contrast >= 4.5:1, preserve default no-op, and survive viewer sync', async () => {
  assert.equal(isDefaultPackSkin(null), true);
  assert.equal(isDefaultPackSkin({ preset: 'default' }), true);
  assert.ok(!buildSkinTokensCss(null).includes(':root[data-skin-active'));

  for (const extreme of ['#00ffa3', '#ffe600', '#111827', '#3b0764', '#ffffff', '#000000']) {
    const pal = resolveAccessibleSkinPalette({ preset: 'ocean-breeze', accentColor: extreme, surfaceTint: extreme });
    assert.ok(pal.light.contrast.paper >= 4.5, `Light paper contrast failed for ${extreme}: ${pal.light.contrast.paper}`);
    assert.ok(pal.light.contrast.soft >= 4.5, `Light soft contrast failed for ${extreme}: ${pal.light.contrast.soft}`);
    assert.ok(pal.dark.contrast.paper >= 4.5, `Dark paper contrast failed for ${extreme}: ${pal.dark.contrast.paper}`);
    assert.ok(pal.dark.contrast.soft >= 4.5, `Dark soft contrast failed for ${extreme}: ${pal.dark.contrast.soft}`);
    assert.ok(wcagContrastRatio(pal.light.accentOnFill, pal.light.accentFill) >= 4.5);
    assert.ok(wcagContrastRatio(pal.dark.accentOnFill, pal.dark.accentFill) >= 4.5);
  }

  const presets = await listSkinPresets();
  assert.ok(presets.length >= 7);

  await withTempWs('skin-cli', async (ws) => {
    await initWorkspace(ws, { name: 'SkinTest', slug: 'skin-test', chzzkChannelId: '33334444555566667777888899990000', provider: 'rss_public' });
    const applied = await applyWorkspaceSkin(ws, {
      preset: 'ocean-breeze',
      accentColor: '#00ffa3',
      defaultTheme: 'dark',
      radius: 'bubble',
      density: 'airy',
      iconStyle: 'soft-chip',
      heroPattern: 'sparkles',
    });
    assert.equal(applied.active, true);
    assert.ok(applied.contrast.light.paper >= 4.5);
    assert.ok(applied.contrast.dark.paper >= 4.5);
    for (const rel of ['index.html', 'cafe.html', 'period/index.html', 'timeline/index.html', 'meet/index.html']) {
      const html = await readFile(join(ws, 'web', rel), 'utf8');
      assert.ok(html.includes('data-skin-active="true"'), `${rel} missing data-skin-active`);
      assert.ok(html.includes('skin-tokens.css?v='), `${rel} missing versioned skin-tokens.css`);
      assert.ok(html.includes('data-skin-hero="sparkles"'), `${rel} missing hero pattern attr`);
    }
    const css = await readFile(join(ws, 'web', 'channel-pack', 'skin-tokens.css'), 'utf8');
    assert.ok(css.includes(':root[data-skin-active="true"]'));

    // Template upgrade sync must preserve custom skin!
    await writeFile(join(ws, 'web', '.dayline-template-sig'), 'stale-sig\n', 'utf8');
    const syncRes = await syncWorkspaceViewerAssets(ws);
    assert.equal(syncRes.synced, true);
    const afterIndex = await readFile(join(ws, 'web', 'index.html'), 'utf8');
    assert.ok(afterIndex.includes('data-skin-active="true"'));
    assert.ok(existsSync(join(ws, 'channel-pack', 'skin.json')));

    // Reset restores default no-op skin
    const resetRes = await applyWorkspaceSkin(ws, { reset: true });
    assert.equal(resetRes.active, false);
    const resetHtml = await readFile(join(ws, 'web', 'index.html'), 'utf8');
    assert.equal(resetHtml.includes('data-skin-active'), false);
    const info = await getWorkspaceSkin(ws);
    assert.equal(info.active, false);
  });
});

test('Item 6: init & export-static emit syntax-valid JS, streamer manifest, clean assets, and omit Studio files', async () => {
  await withTempWs('manifest-export', async (ws) => {
    const outDir = join(ws, 'dist-worker');
    await initWorkspace(ws, {
      name: '매니페스트테스트',
      shortName: '매니테스트',
      slug: 'manifest-test',
      chzzkChannelId: '44445555666677778888999900001111',
      provider: 'rss_public',
    });
    await applyWorkspaceSkin(ws, { preset: 'berry-rose', intensity: 'subtle' });

    const collectJs = async (dir) => {
      const files = [];
      const walk = async (cur) => {
        for (const entry of await readdir(cur, { withFileTypes: true })) {
          const full = join(cur, entry.name);
          if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'data') continue;
            await walk(full);
          } else if (/\.(?:js|mjs)$/.test(entry.name)) {
            files.push(full);
          }
        }
      };
      await walk(dir);
      return files;
    };

    const webJsFiles = await collectJs(join(ws, 'web'));
    assert.ok(webJsFiles.some((f) => f.endsWith('operations.js')), 'operations.js should exist in workspace web dir for syntax check');
    for (const file of webJsFiles) {
      execFileSync(process.execPath, ['--check', file]);
    }

    const forbiddenBrandRe = new RegExp([String.fromCharCode(0xd0ec, 0xd0ec, 0xbc84, 0xb9b0), 'cham' + 'cham2', 'tam' + 'tamburin'].join('|'), 'i');
    const forbiddenAssets = [
      'tamb' + 'urin-chzzk.png',
      'tam' + 'tamburin-app-128.png',
      'tam' + 'tamburin-app-192.png',
      'tam' + 'tamburin-app-512.png',
      'tam' + 'tamburin-hero.png',
      'tam' + 'tamburin-sticker.png',
    ];
    const webManifestRaw = await readFile(join(ws, 'web', 'manifest.webmanifest'), 'utf8');
    const webManifest = JSON.parse(webManifestRaw);
    assert.equal(webManifest.name, '매니페스트테스트 일정표');
    assert.equal(webManifest.start_url, './');
    assert.equal(webManifest.scope, './');
    assert.doesNotMatch(webManifestRaw, forbiddenBrandRe);

    for (const forbidden of forbiddenAssets) {
      assert.equal(existsSync(join(ws, 'web', 'assets', forbidden)), false, `Template asset leaked to web/assets: ${forbidden}`);
    }

    const exp = await exportStaticSite({
      workspace: ws,
      outDir,
      basePath: '/schedule/manifest-test',
      omitMetaCsp: true,
      includePagesHeaders: false,
      includePublicSeed: false,
    });
    assert.equal(exp.ok, true);

    const distManifestRaw = await readFile(join(outDir, 'manifest.webmanifest'), 'utf8');
    const distManifest = JSON.parse(distManifestRaw);
    assert.equal(distManifest.name, '매니페스트테스트 일정표');
    assert.equal(distManifest.start_url, '/schedule/manifest-test/');
    assert.equal(distManifest.scope, '/schedule/manifest-test/');
    assert.notEqual(distManifest.theme_color, '#ffb44b', 'Custom skin theme_color must be reflected in manifest');
    assert.doesNotMatch(distManifestRaw, forbiddenBrandRe);

    for (const studioFile of ['studio-curation-ui.js', 'studio.css', 'studio-client.js', 'quick-plan.js', 'smart-schedule-parser.js', 'operations.js']) {
      assert.equal(existsSync(join(outDir, studioFile)), false, `Unused Studio file leaked into static export: ${studioFile}`);
    }
    assert.equal(existsSync(join(outDir, '_headers')), false);
    assert.equal(existsSync(join(outDir, 'data', 'public-seed.json.gz')), false);
    const indexHtml = await readFile(join(outDir, 'index.html'), 'utf8');
    assert.doesNotMatch(indexHtml, /http-equiv=["']Content-Security-Policy["']/i);
    for (const file of await collectJs(outDir)) {
      execFileSync(process.execPath, ['--check', file]);
    }
  });
});

test('Item 7: runRecapCaptions Stage 0 causal-pair prioritizes top-viewed longform edit + 0..18d replay', async () => {
  await withTempWs('vtt-causal-pair', async (ws) => {
    const chId = '55556666777788889999000011112222';
    const ytMain = 'UCItem7TestMain000000001';
    const ytVod = 'UCItem7TestVod0000000001';
    await initWorkspace(ws, {
      name: 'CausalPairTest',
      slug: 'causal-pair-test',
      chzzkChannelId: chId,
      youtubeChannelId: ytMain,
      youtubeVodChannelId: ytVod,
      provider: 'rss_public',
    });
    const store = await openDaylineStore(ws);
    try {
      const insertBroadcast = (idx, day, repId) => {
        store.sqlite.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
           VALUES ('collector', ?, ?, ?, ?, ?, ?, 'Game', '{}', '{}', ?)`,
        ).run(`b${idx}`, day, `${day}T12:00:00+09:00`, `${day}T14:00:00+09:00`, Date.parse(`${day}T14:00:00+09:00`), `방송 ${idx}`, `${day}T14:00:00+09:00`);
        store.sqlite.prepare(
          `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
           VALUES ('youtube', ?, ?, ?, ?, ?, ?, '[]', 'youtube_full_replay', 'playable', 'verified_broadcast')`,
        ).run(repId, ytVod, `다시보기 ${day}`, day, JSON.stringify({ videoId: repId, channelId: ytVod, publishedOn: day, durationSeconds: 7200, playbackStatus: 'playable', matchStatus: 'verified_broadcast' }), `다시보기 ${day}`);
        store.sqlite.prepare(
          `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
           VALUES ('youtube', ?, ?, 'broadcast_replay', ?, 'explicit_stated_date')`,
        ).run(repId, day, `https://www.youtube.com/watch?v=${repId}`);
      };
      const insertEdit = (vid, day, views) => {
        store.sqlite.prepare(
          `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
           VALUES ('youtube', ?, ?, ?, ?, ?, ?, '[]', 'youtube_edit', 'playable', 'unmatched')`,
        ).run(vid, ytMain, `편집본 ${vid}`, day, JSON.stringify({ videoId: vid, channelId: ytMain, publishedOn: day, durationSeconds: 600, viewCount: views, playbackStatus: 'playable', matchStatus: 'unmatched' }), `편집본 ${vid}`);
      };

      // Older high-view edit (10 days after broadcast) + 5 newer low-view edits
      insertBroadcast(0, '2026-09-10', 'RPTOP000001');
      insertEdit('EDTOP000001', '2026-09-20', 250000);
      for (let i = 1; i <= 5; i += 1) {
        const bDay = `2026-10-0${i}`;
        const eDay = `2026-10-0${i + 1}`;
        insertBroadcast(i, bDay, `RPLOW00000${i}`);
        insertEdit(`EDLOW00000${i}`, eDay, 1200 + i * 10);
      }
    } finally {
      store.close();
    }

    const fetchedOrder = [];
    const fakeRunner = {
      binaryPath: process.execPath,
      async execFileFn(_bin, args) {
        const url = args.find((a) => String(a).startsWith('https://')) || '';
        const id = url.split('v=')[1] || '';
        fetchedOrder.push(id);
        return { stdout: '', stderr: '' };
      },
    };
    const res = await runRecapCaptions(ws, {
      from: '2026-09-01',
      end: '2026-11-01',
      nowMs: Date.parse('2026-11-01T00:00:00Z'),
      automatic: false,
      resume: false,
      maxFetches: 6,
      runner: fakeRunner,
      fetchFn: async () => new Response('', { status: 200 }),
    });
    assert.ok(res.publicAttempts >= 1);
    assert.equal(fetchedOrder[0], 'EDTOP000001', `Expected top-viewed edit first, got: ${JSON.stringify(fetchedOrder)}`);
  });
});
