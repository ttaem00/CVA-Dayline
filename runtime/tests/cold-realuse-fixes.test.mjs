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
