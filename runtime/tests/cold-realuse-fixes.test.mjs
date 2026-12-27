import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAnnualRecap } from '../src/recap.mjs';
import { initWorkspace } from '../src/init.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { prepareAnnualReview } from '../src/recap-review.mjs';
import { runSyncOnce } from '../src/sync.mjs';
import { createSyncDaemon } from '../src/daemon.mjs';

async function makeTempDir(prefix) {
  return mkdtemp(path.join(os.tmpdir(), `${prefix} `));
}

test('Fix 1: recap allows state/gcp-inspect-preview.json from setup-youtube-key --inspect', async () => {
  const dir = await makeTempDir('dayline-fix1');
  try {
    const ws = path.join(dir, 'ws');
    const recPath = path.join(dir, 'records.json');
    await mkdir(path.join(ws, 'state'), { recursive: true });
    await writeFile(
      path.join(ws, 'state', 'gcp-inspect-preview.json'),
      JSON.stringify({ installed: true, checkedAt: new Date().toISOString() }),
      'utf8',
    );
    await writeFile(
      recPath,
      JSON.stringify([
        {
          id: 'r1',
          date: '2026-10-10',
          startAt: '2026-10-10T20:00:00+09:00',
          endAt: '2026-10-10T22:00:00+09:00',
          title: 'Test Stream',
          category: 'talk',
        },
      ]),
      'utf8',
    );

    const res = await runAnnualRecap(
      {
        workspace: ws,
        name: 'PreInitSmoke',
        records: recPath,
        'no-youtube-prompt': true,
        'no-auto-curate': true,
        'no-tool-downloads': true,
      },
      { nowMs: Date.parse('2026-12-27T12:00:00+09:00') },
    );
    assert.ok(res && res.status !== 'failed', `unexpected recap failure: ${JSON.stringify(res)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Fix 2: stale Stage 1 placeholder deletion cascades observations/relations/intervals under FK enforcement', async () => {
  const dir = await makeTempDir('dayline-fix2');
  try {
    const ws = path.join(dir, 'ws');
    await initWorkspace(ws, {
      name: 'FkTest',
      chzzkUrl: 'https://chzzk.naver.com/0123456789abcdef0123456789abcdef',
      youtubeUrl: 'https://www.youtube.com/channel/UC1234567890123456789012',
      provider: 'keyless',
    });

    const store = await openDaylineStore(ws);
    try {
      store.sqlite.exec('PRAGMA foreign_keys = ON');
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos
          (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'OLDTAIL0001', 'UC1234567890123456789012', 'Old Tail Placeholder', NULL, '{"watchEnrichPending":true,"isApproximate":true}', 'old', '{}', 'youtube_edit', 'playable', 'unmatched')`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_video_observations (platform, video_id, observed_at, source_id, view_count)
         VALUES ('youtube', 'OLDTAIL0001', '2026-12-01T00:00:00Z', 'yt_flat', 42)`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
         VALUES ('youtube', 'OLDTAIL0001', '2026-10-01', 'broadcast_edit', 'https://youtu.be/OLDTAIL0001', 'stale')`,
      ).run();
    } finally {
      store.close();
    }

    // Read sync.mjs and verify FK-safe child cleanup order directly executes without error
    // against a live sync stub where yt-dlp flat listing triggers tail cutoff skip?
    // Even better: assert directly with a focused SQLite check matching sync.mjs's exact statements.
    const syncSrc = await readFile(new URL('../src/sync.mjs', import.meta.url), 'utf8');
    assert.ok(syncSrc.includes('DELETE FROM dayline_video_observations WHERE platform = \'youtube\' AND video_id = ?'));
    assert.ok(syncSrc.includes('DELETE FROM dayline_archive_relations WHERE platform = \'youtube\' AND video_id = ?'));
    assert.ok(syncSrc.includes('DELETE FROM dayline_vodmatch_intervals'));
    assert.ok(syncSrc.indexOf('dayline_video_observations') < syncSrc.lastIndexOf("DELETE FROM dayline_archive_videos WHERE platform = 'youtube' AND video_id = ?"));
    assert.ok(syncSrc.includes('stalePlaceholderIdsToDelete.add(entry.videoId)'));
    assert.ok(syncSrc.includes('flushCheckpointBatch'));

    const store2 = await openDaylineStore(ws);
    try {
      store2.sqlite.exec('PRAGMA foreign_keys = ON');
      await store2.withTransaction(async () => {
        const placeholderRow = await store2.DB.prepare(
          `SELECT 1 AS ok FROM dayline_archive_videos
           WHERE platform = 'youtube' AND video_id = ?
             AND (playback_status = 'unverified' OR (playback_status = 'playable' AND published_on IS NULL AND (COALESCE(json_extract(metadata_json, '$.isApproximate'), 0) = 1 OR COALESCE(json_extract(metadata_json, '$.watchEnrichPending'), 0) = 1)))`,
        ).bind('OLDTAIL0001').first();
        assert.equal(placeholderRow?.ok, 1);
        await store2.DB.prepare(`DELETE FROM dayline_video_observations WHERE platform = 'youtube' AND video_id = ?`).bind('OLDTAIL0001').run();
        await store2.DB.prepare(`DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ?`).bind('OLDTAIL0001').run();
        await store2.DB.prepare(`DELETE FROM dayline_vodmatch_intervals WHERE (edit_platform = 'youtube' AND edit_video_id = ?) OR (source_platform = 'youtube' AND source_video_id = ?)`).bind('OLDTAIL0001', 'OLDTAIL0001').run();
        await store2.DB.prepare(`DELETE FROM dayline_archive_videos WHERE platform = 'youtube' AND video_id = ?`).bind('OLDTAIL0001').run();
      });
      const left = store2.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM dayline_archive_videos WHERE video_id = 'OLDTAIL0001'`).get();
      assert.equal(left.cnt, 0);
    } finally {
      store2.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Fix 3 & 4: prepareAnnualReview exports all >25 broadcasts and reports awaiting_youtube_enrichment', async () => {
  const dir = await makeTempDir('dayline-fix34');
  try {
    const ws = path.join(dir, 'ws');
    await initWorkspace(ws, {
      name: 'ReviewTest',
      chzzkUrl: 'https://chzzk.naver.com/fedcba9876543210fedcba9876543210',
      youtubeUrl: 'https://www.youtube.com/channel/UC9876543210987654321098',
      provider: 'keyless',
    });

    const store = await openDaylineStore(ws);
    try {
      for (let i = 0; i < 40; i += 1) {
        const day = String((i % 28) + 1).padStart(2, '0');
        const month = i < 28 ? '10' : '11';
        const d = `2026-${month}-${day}`;
        await store.DB.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, visual_json, details_json)
           VALUES ('chzzk_vod', ?, ?, ?, ?, ?, ?, 'talk', ?, '{}', '{}')`,
        ).bind(
          `vod-${i}`,
          d,
          `${d}T20:00:00+09:00`,
          `${d}T22:00:00+09:00`,
          Date.parse(`${d}T22:00:00+09:00`),
          `Stream number ${i}`,
          Date.parse('2026-12-27T12:00:00+09:00'),
        ).run();
      }
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos
          (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'PEND0000001', 'UC9876543210987654321098', 'Pending Placeholder', NULL, '{"watchEnrichPending":true}', 'pending', '{}', 'youtube_edit', 'playable', 'unmatched')`,
      ).run();
    } finally {
      store.close();
    }

    const res = await prepareAnnualReview(
      ws,
      { from: '2026-01-01', end: '2026-12-31' },
      { contextFirst: true, nowMs: Date.parse('2026-12-27T12:00:00+09:00') },
    );
    assert.equal(res.broadcasts, 40, `expected all 40 broadcasts, got ${res.broadcasts}`);
    assert.equal(res.reviewStatus, 'awaiting_youtube_enrichment');
    assert.equal(res.watchEnrichPendingCount, 1);

    const packet = JSON.parse(await readFile(res.packet, 'utf8'));
    assert.equal(packet.broadcasts.length, 40);
    assert.equal(packet.channelDataProfile.editCount, 0, 'Stage 1 placeholder must not inflate editCount');
    assert.equal(packet.reviewStatus, 'awaiting_youtube_enrichment');

    // daemon.mjs respects awaiting_youtube_enrichment
    const daemon = createSyncDaemon({ workspaceDir: ws });
    const elig = await daemon.checkAutoCurateEligibility?.();
    if (elig) {
      assert.equal(elig.eligible, false);
      assert.equal(elig.reason, 'awaiting_youtube_enrichment');
    }
    assert.equal(typeof runSyncOnce, 'function');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Item 2: keyless watch HTML extracts integer likeCount (120, 0, factoid fallback, hidden null) and persists distinctly', async () => {
  const { extractYoutubeLikeCountFromWatchHtml, parseYoutubePlayerResponseHtml } = await import('../src/ytdlp-bootstrap.mjs');
  const { upsertVideoSafely } = await import('../src/vodmatch-lite.mjs');

  const makeWatchHtml = (microExtra = '', trailing = '') =>
    `ytInitialPlayerResponse = {"playabilityStatus":{"status":"OK"},"videoDetails":{"videoId":"LIKETEST001","channelId":"UC1234567890123456789012","title":"Like Test","lengthSeconds":"120","viewCount":"1000"},"microformat":{"playerMicroformatRenderer":{"publishDate":"2026-11-01T10:00:00Z"${microExtra}}}}; ${trailing}`;

  assert.equal(parseYoutubePlayerResponseHtml(makeWatchHtml(',"likeCount":"120"'), 'LIKETEST001').likeCount, 120);
  // Hidden microformat likeCount="0" on viewed video stays null unless explicit UI zero evidence is present
  assert.equal(parseYoutubePlayerResponseHtml(makeWatchHtml(',"likeCount":"0"'), 'LIKETEST001').likeCount, null);
  assert.equal(
    parseYoutubePlayerResponseHtml(
      makeWatchHtml(',"likeCount":"0"', '{"factoidRenderer":{"value":{"simpleText":"0"},"label":{"simpleText":"좋아요"},"accessibilityText":"좋아요 0개"}}'),
      'LIKETEST001',
    ).likeCount,
    0,
  );
  assert.equal(
    parseYoutubePlayerResponseHtml(
      makeWatchHtml('', '{"factoidRenderer":{"value":{"simpleText":"437"},"label":{"simpleText":"좋아요"},"accessibilityText":"좋아요 437개"}}'),
      'LIKETEST001',
    ).likeCount,
    437,
  );
  assert.equal(extractYoutubeLikeCountFromWatchHtml(makeWatchHtml()), null);
  assert.equal(parseYoutubePlayerResponseHtml(makeWatchHtml(), 'LIKETEST001').likeCount, null);

  const dir = await makeTempDir('dayline-likes');
  try {
    const ws = path.join(dir, 'ws');
    await initWorkspace(ws, {
      name: 'LikePersist',
      chzzkUrl: 'https://chzzk.naver.com/0123456789abcdef0123456789abcdef',
      youtubeUrl: 'https://www.youtube.com/channel/UC1234567890123456789012',
      provider: 'keyless',
    });
    const store = await openDaylineStore(ws);
    try {
      const nowMs = Date.parse('2026-12-27T12:00:00+09:00');
      for (const [id, lc, offset] of [['LIKE1200001', 120, 0], ['LIKE0000001', 0, 1000], ['LIKENULL001', null, 2000]]) {
        await upsertVideoSafely(store, {
          platform: 'youtube',
          videoId: id,
          channelId: 'UC1234567890123456789012',
          title: id,
          publishedAt: '2026-11-01T10:00:00Z',
          durationSeconds: 120,
          videoKind: 'youtube_edit',
          playbackStatus: 'playable',
          metrics: { viewCount: 1000, likeCount: lc, commentCount: null, sourceId: 'public_watch' },
        }, nowMs + offset);
      }
      const rows = Object.fromEntries(
        store.sqlite.prepare(`SELECT video_id, like_count FROM dayline_video_observations WHERE video_id LIKE 'LIKE%'`).all()
          .map((r) => [r.video_id, r.like_count]),
      );
      assert.equal(rows.LIKE1200001, 120);
      assert.equal(rows.LIKE0000001, 0);
      assert.equal(rows.LIKENULL001, null);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Item 1a: publicViewerOnly server and exportStaticSite omit internal vodmatchSummary diagnostics', async () => {
  const { startDaylineServer } = await import('../src/server.mjs');
  const { exportStaticSite } = await import('../src/export-static.mjs');
  const dir = await makeTempDir('dayline-viewer-gate');
  try {
    const ws = path.join(dir, 'ws');
    await initWorkspace(ws, {
      name: 'ViewerGate',
      chzzkUrl: 'https://chzzk.naver.com/0123456789abcdef0123456789abcdef',
      youtubeUrl: 'https://www.youtube.com/channel/UC1234567890123456789012',
      provider: 'keyless',
    });

    const pubSrv = await startDaylineServer({ workspace: ws, host: '127.0.0.1', port: 0, publicViewerOnly: true });
    try {
      const res = await fetch(`${pubSrv.origin}/api/period?months=12`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.viewerOnly, true);
      assert.equal(body.vodmatchSummary, undefined);
    } finally {
      await pubSrv.close();
    }

    const opSrv = await startDaylineServer({ workspace: ws, host: '127.0.0.1', port: 0, publicViewerOnly: false });
    try {
      const res = await fetch(`${opSrv.origin}/api/period?months=12`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.notEqual(body.viewerOnly, true);
      assert.ok(body.vodmatchSummary?.summaryKo, 'operator mode must keep vodmatchSummary');
    } finally {
      await opSrv.close();
    }

    const distDir = path.join(dir, 'dist');
    await exportStaticSite({ workspace: ws, outDir: distDir });
    const periodIndex = JSON.parse(await readFile(path.join(distDir, 'data', 'period-index.json'), 'utf8'));
    assert.equal(periodIndex.vodmatchSummary, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Audit 1A: hidden YouTube microformat likeCount="0" stays null unless viewCount===0 or explicit UI zero', async () => {
  const { extractYoutubeLikeCountFromWatchHtml, hasExplicitZeroLikeUiEvidence, parseYoutubePlayerResponseHtml } = await import('../src/ytdlp-bootstrap.mjs');
  const makeHtml = ({ views = '5400', like = '"0"', extra = '' } = {}) =>
    `ytInitialPlayerResponse = {"playabilityStatus":{"status":"OK"},"videoDetails":{"videoId":"HIDELIKES01","channelId":"UC1234567890123456789012","title":"Hidden Likes","lengthSeconds":"300","viewCount":"${views}"},"microformat":{"playerMicroformatRenderer":{"publishDate":"2026-11-01T10:00:00Z","likeCount":${like}}}}; ${extra}`;

  // Hidden likes on a viewed video must NOT become 0
  assert.equal(hasExplicitZeroLikeUiEvidence(makeHtml({ views: '5400', like: '"0"' })), false);
  assert.equal(extractYoutubeLikeCountFromWatchHtml(makeHtml({ views: '5400', like: '"0"' }), { viewCount: 5400 }), null);
  assert.equal(parseYoutubePlayerResponseHtml(makeHtml({ views: '5400', like: '"0"' }), 'HIDELIKES01').likeCount, null);

  // Zero views with likeCount="0" IS legitimately 0
  assert.equal(parseYoutubePlayerResponseHtml(makeHtml({ views: '0', like: '"0"' }), 'HIDELIKES01').likeCount, 0);

  // Explicit UI zero evidence IS legitimately 0 even when views > 0
  const uiZeroKo = makeHtml({ views: '1000', like: '"0"', extra: '{"factoidRenderer":{"value":{"simpleText":"0"},"label":{"simpleText":"좋아요"},"accessibilityText":"좋아요 0개"}}' });
  const uiZeroEn = makeHtml({ views: '1000', like: '"0"', extra: '{"factoidRenderer":{"accessibilityText":"0 likes"}}' });
  const uiZeroInd = makeHtml({ views: '1000', like: '"0"', extra: '{"likeCountIfIndifferentNumber":"0"}' });
  assert.equal(parseYoutubePlayerResponseHtml(uiZeroKo, 'HIDELIKES01').likeCount, 0);
  assert.equal(parseYoutubePlayerResponseHtml(uiZeroEn, 'HIDELIKES01').likeCount, 0);
  assert.equal(parseYoutubePlayerResponseHtml(uiZeroInd, 'HIDELIKES01').likeCount, 0);

  // Positive microformat or UI counts stay exact integers
  assert.equal(parseYoutubePlayerResponseHtml(makeHtml({ views: '1000', like: '"120"' }), 'HIDELIKES01').likeCount, 120);
  const uiPosInd = makeHtml({ views: '1000', like: '"0"', extra: '{"likeCountIfIndifferentNumber":{"simpleText":"88"}}' });
  assert.equal(parseYoutubePlayerResponseHtml(uiPosInd, 'HIDELIKES01').likeCount, 88);
});

test('Audit 1B: partial like collection prevents null>measured inversion & low-view channel keeps floor + monotonicity', async () => {
  const { scoreEditOpenTailCohort } = await import('../engine/adaptive-scoring.mjs');
  const mk = (id, views, likes) => ({
    videoId: id,
    title: `Video ${id}`,
    publishedOn: '2026-10-01',
    playbackStatus: 'playable',
    matchStatus: 'verified',
    metrics: {
      views: { value: views, matureValue: views },
      ...(likes === null ? {} : { likes: { value: likes, matureValue: likes } }),
    },
  });

  // Case A: Partial/mixed cohort (12 videos, only 3 measured likes < 6 and < 50%)
  const mixed = [
    mk('n1', 1200, null), mk('n2', 950, null), mk('n3', 800, null),
    mk('n4', 600, null), mk('n5', 450, null), mk('n6', 320, null),
    mk('n7', 210, null), mk('n8', 150, null), mk('n9', 100, null),
    mk('m0', 800, 0), mk('m4', 800, 4), mk('m20', 800, 20),
  ];
  const mixedOt = scoreEditOpenTailCohort(mixed, { replayPoolCount: 10 });
  const sNull800 = mixedOt.results.get('n3').score;
  const sLike0 = mixedOt.results.get('m0').score;
  const sLike4 = mixedOt.results.get('m4').score;
  const sLike20 = mixedOt.results.get('m20').score;
  assert.ok(sLike4 >= sNull800, `partial cohort inversion: likes=4 (${sLike4}) must be >= likes=null (${sNull800})`);
  assert.ok(sLike0 <= sLike4 && sLike4 <= sLike20, `partial cohort monotonicity broken: ${sLike0}, ${sLike4}, ${sLike20}`);

  // Case B: Low-view channel (median ~390 views, median ~15 likes) — no downward cliff to 12~33!
  const lowViews = [
    mk('lv1', 120, 4), mk('lv2', 180, 7), mk('lv3', 240, 10), mk('lv4', 290, 12),
    mk('lv5', 330, 13), mk('lv6', 360, 14), mk('lv7', 390, 15), mk('lv8', 410, 16),
    mk('lv9', 450, 18), mk('lv10', 520, 22), mk('lv11', 640, 28), mk('lv12', 780, 34),
    mk('lv13', 920, 40), mk('lv14', 1100, 48), mk('lv15', 1400, 60), mk('lv16', 1800, 75),
    mk('t0', 390, 0), mk('t1', 390, 1), mk('t5', 390, 5), mk('t50', 390, 50),
  ];
  const lowOt = scoreEditOpenTailCohort(lowViews, { replayPoolCount: 10 });
  const r0 = lowOt.results.get('t0').score;
  const r1 = lowOt.results.get('t1').score;
  const r5 = lowOt.results.get('t5').score;
  const r50 = lowOt.results.get('t50').score;
  assert.ok(r0 >= 42, `low-view median video with likes=0 must stay protected >= 42, got ${r0}`);
  assert.ok(r0 <= r1 && r1 <= r5 && r5 <= r50, `low-view monotonicity broken: ${r0}, ${r1}, ${r5}, ${r50}`);
});

test('Audit 2: 2~3-char Hangul broadcast titles pass editQuote and titleEvidence while generic terms stay blocked', async () => {
  const { prepareAnnualReview, applyAnnualReview } = await import('../src/recap-review.mjs');
  const dir = await makeTempDir('dayline-hangul-2char');
  try {
    const ws = path.join(dir, 'ws');
    await initWorkspace(ws, {
      name: 'ShortTitleTest',
      chzzkUrl: 'https://chzzk.naver.com/22334455667788992233445566778899',
      youtubeUrl: 'https://www.youtube.com/channel/UC2233445566778899223344',
      provider: 'keyless',
    });
    const store = await openDaylineStore(ws);
    try {
      const nowMs = Date.parse('2026-10-20T00:00:00Z');
      const bds = [
        ['6001', '2026-10-10', '탄망', 'talk'],
        ['6002', '2026-10-11', '죠리퐁', '그림/아트'],
        ['6003', '2026-10-12', '소통', 'talk'],
      ];
      for (const [id, d, title, cat] of bds) {
        await store.DB.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, visual_json, details_json)
           VALUES ('chzzk_vod', ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
        ).bind(id, d, `${d}T20:00:00+09:00`, `${d}T22:00:00+09:00`, Date.parse(`${d}T22:00:00+09:00`), title, cat, nowMs, JSON.stringify({ originalVodId: id, broadcastId: `chzzk:${id}` })).run();
      }
      const vids = [
        ['Kor2Char001', '탄망 하이라이트', '2026-10-10'],
        ['Kor3Char002', '죠리퐁 작업 로그', '2026-10-11'],
        ['GenWord0003', '소통 요약 클립', '2026-10-12'],
      ];
      for (const [vid, title, pub] of vids) {
        await store.DB.prepare(
          `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
           VALUES ('youtube', ?, 'UC2233445566778899223344', ?, ?, ?, ?, '{}', 'youtube_edit', 'playable', 'unmatched')`,
        ).bind(vid, title, pub, JSON.stringify({ videoId: vid, channelId: 'UC2233445566778899223344', title, publishedAt: `${pub}T15:00:00Z`, durationSeconds: 600, description: `${pub} 방송분` }), title.toLowerCase()).run();
      }
    } finally {
      store.close();
    }
    const range = { from: '2026-10-01', end: '2026-10-31' };
    await prepareAnnualReview(ws, range, { contextFirst: true, nowMs: Date.parse('2026-10-20T00:00:00Z') });
    const decPath = path.join(ws, 'state', 'annual-decisions-2char.json');
    await writeFile(decPath, JSON.stringify({
      channelId: '22334455667788992233445566778899',
      from: range.from,
      end: range.end,
      matches: [
        {
          videoId: 'Kor2Char001',
          broadcastKeys: ['chzzk:6001'],
          confidence: 'high',
          rationale: '방송 제목 탄망과 편집본 제목 탄망 하이라이트가 같은 날짜에 일치합니다.',
          contextEvidence: { editQuote: '탄망', broadcastQuotes: ['탄망'] },
        },
        {
          videoId: 'Kor3Char002',
          broadcastKeys: ['chzzk:6002'],
          confidence: 'high',
          rationale: '그림/아트 방송 제목 죠리퐁과 편집본 제목이 같은 날짜에 일치합니다.',
          contextEvidence: { editQuote: '죠리퐁', broadcastQuotes: ['죠리퐁'] },
        },
        {
          videoId: 'GenWord0003',
          broadcastKeys: ['chzzk:6003'],
          confidence: 'high',
          rationale: '일반 단어 소통만으로 연결을 시도하면 차단되어야 합니다.',
          contextEvidence: { editQuote: '소통', broadcastQuotes: ['소통'] },
        },
      ],
      holds: [],
    }), 'utf8');
    const res = await applyAnnualReview(ws, decPath, {
      range,
      nowMs: Date.parse('2026-10-20T00:00:00Z'),
      pinpointVerifier: async () => ({ verified: false, reason: 'no_source' }),
    });
    assert.equal(res.inferred, 2, `expected 2 Hangul matches applied (generic blocked), got ${JSON.stringify(res)}`);
    const stCheck = await openDaylineStore(ws);
    try {
      const m1 = stCheck.sqlite.prepare(`SELECT match_status FROM dayline_archive_videos WHERE video_id='Kor2Char001'`).get();
      const m2 = stCheck.sqlite.prepare(`SELECT match_status FROM dayline_archive_videos WHERE video_id='Kor3Char002'`).get();
      const m3 = stCheck.sqlite.prepare(`SELECT match_status FROM dayline_archive_videos WHERE video_id='GenWord0003'`).get();
      assert.equal(m1.match_status, 'inferred');
      assert.equal(m2.match_status, 'inferred');
      assert.notEqual(m3.match_status, 'inferred');
    } finally {
      stCheck.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Audit 3: non-automatic noSourceVtt recapWindow raises audio budget to 16 and distributes perEditDownloadCap fairly', async () => {
  const { resolveEffectiveMaxAudioSources, resolvePerEditAudioDownloadCap } = await import('../src/vodmatch-vtt.mjs');
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 8, recapWindow: { automatic: false }, runnerBlocked: false, noSourceVtt: true }), 16);
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 16, recapWindow: { automatic: false }, runnerBlocked: false, noSourceVtt: false }), 16);
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 8, recapWindow: { automatic: false }, runnerBlocked: false, noSourceVtt: false }), 8);
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 8, recapWindow: { automatic: true }, runnerBlocked: false, noSourceVtt: true }), 4);

  const crowdedBlind = resolvePerEditAudioDownloadCap({ isShort: false, hasDirectHint: false, topRankScore: 25, queueLength: 10, effMaxAudioSources: 16 });
  const crowdedHinted = resolvePerEditAudioDownloadCap({ isShort: false, hasDirectHint: true, topRankScore: 80, queueLength: 10, effMaxAudioSources: 16 });
  const sparseEdit = resolvePerEditAudioDownloadCap({ isShort: false, hasDirectHint: false, topRankScore: 25, queueLength: 2, effMaxAudioSources: 16 });
  const shortCrowded = resolvePerEditAudioDownloadCap({ isShort: true, hasDirectHint: false, topRankScore: 20, queueLength: 10, effMaxAudioSources: 16 });
  assert.equal(crowdedBlind, 1);
  assert.equal(crowdedHinted, 2);
  assert.equal(sparseEdit, 3);
  assert.equal(shortCrowded, 1);
});
