import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { coalesceRestartSplitRecords, projectBroadcastRecords } from '../viewer/records.js';
import { publicArchive } from '../engine/archive.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { collectGameArtwork } from '../src/game-artwork.mjs';

const VALID_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('i8290: coalesceRestartSplitRecords merges short restart fragment into main stream', () => {
  const projected = projectBroadcastRecords([
    {
      source: 'collector',
      id: 'frag-1',
      date: '2026-12-27',
      title: 'Tournament Match',
      category: 'League of Legends',
      startAt: '2026-12-27T12:56:16+09:00',
      endAt: '2026-12-27T12:58:53+09:00',
      changes: [{ at: '2026-12-27T12:56:52+09:00', title: 'Tournament Match', category: 'League of Legends' }],
      links: [{ kind: 'chzzk', relation: 'broadcast_replay', url: 'https://chzzk.naver.com/video/16875934', label: 'Fragment VOD' }],
    },
    {
      source: 'collector',
      id: 'main-1',
      date: '2026-12-27',
      title: 'Tournament Match',
      category: 'League of Legends',
      startAt: '2026-12-27T13:02:30+09:00',
      endAt: '2026-12-28T01:07:51+09:00',
      changes: [
        { at: '2026-12-27T13:03:04+09:00', title: 'Tournament Match', category: 'League of Legends' },
        { at: '2026-12-27T22:19:01+09:00', title: 'Afterparty', category: 'Outlier' },
      ],
      links: [{ kind: 'chzzk', relation: 'broadcast_replay', url: 'https://chzzk.naver.com/video/16886730', label: 'Main VOD' }],
    },
  ]);

  const coalesced = coalesceRestartSplitRecords(projected);
  assert.equal(coalesced.length, 1);
  assert.equal(coalesced[0].id, 'main-1');
  assert.equal(coalesced[0].startAt, '2026-12-27T12:56:16+09:00');
  assert.equal(coalesced[0].endAt, '2026-12-28T01:07:51+09:00');
  assert.equal(coalesced[0].primaryStartAt, '2026-12-27T13:02:30+09:00');
  assert.equal(coalesced[0].sourceRecordCount, 2);
  const fragLink = coalesced[0].links.find((l) => l.url.endsWith('/16875934'));
  const mainLink = coalesced[0].links.find((l) => l.url.endsWith('/16886730'));
  assert.equal(fragLink?.isRestartFragment, true);
  assert.ok(!mainLink?.isRestartFragment);
});

test('i8290: publicArchive coalesces restart fragments and honors excludeShort with query exemption', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dayline-i8290-arch-'));
  try {
    const store = await openDaylineStore(dir);
    try {
      store.sqlite.prepare(`
        INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
        VALUES
          ('collector', 'frag-1', '2026-12-27', '2026-12-27T12:56:16+09:00', '2026-12-27T12:58:53+09:00', ${Date.parse('2026-12-27T12:58:53+09:00')}, 'Main Event', 'League of Legends', '{}', '{"changes":[],"links":[{"kind":"chzzk","relation":"broadcast_replay","url":"https://chzzk.naver.com/video/16875934","label":"Frag"}]}', '2026-12-28T00:00:00Z'),
          ('collector', 'main-1', '2026-12-27', '2026-12-27T13:02:30+09:00', '2026-12-28T01:07:51+09:00', ${Date.parse('2026-12-28T01:07:51+09:00')}, 'Main Event', 'League of Legends', '{}', '{"changes":[{"at":"2026-12-27T22:19:01+09:00","title":"Afterparty","category":"Outlier"}],"links":[{"kind":"chzzk","relation":"broadcast_replay","url":"https://chzzk.naver.com/video/16886730","label":"Main"}]}', '2026-12-28T00:00:00Z'),
          ('collector', 'short-notice', '2026-12-25', '2026-12-25T19:00:00+09:00', '2026-12-25T19:04:00+09:00', ${Date.parse('2026-12-25T19:04:00+09:00')}, '짧은테스트공지', 'talk', '{}', '{"changes":[],"links":[]}', '2026-12-28T00:00:00Z')
      `).run();

      const filtered = await publicArchive(store.DB, new URLSearchParams('view=broadcast&excludeShort=1&limit=20'));
      assert.equal(filtered.items.length, 1);
      assert.equal(filtered.items[0].date, '2026-12-27');

      const withShort = await publicArchive(store.DB, new URLSearchParams('view=broadcast&excludeShort=0&limit=20'));
      assert.equal(withShort.items.length, 2);

      const queried = await publicArchive(store.DB, new URLSearchParams('view=broadcast&excludeShort=1&q=짧은테스트공지&limit=20'));
      assert.equal(queried.items.length, 1);
      assert.equal(queried.items[0].date, '2026-12-25');
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('i8290: collectGameArtwork scans observed transition categories on collector records', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dayline-i8290-art-'));
  try {
    const store = await openDaylineStore(dir);
    try {
      store.sqlite.prepare(`
        INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
        VALUES ('collector', '22985782', '2026-12-27', '2026-12-27T13:02:30+09:00', '2026-12-28T01:07:51+09:00', ${Date.parse('2026-12-28T01:07:51+09:00')}, 'Main', 'talk', '{}', '{"changes":[{"at":"2026-12-27T22:19:01+09:00","title":"Afterparty","category":"신작전환게임"}],"links":[]}', '2026-12-28T00:00:00Z')
      `).run();

      const fakeFetch = async (url) => {
        const u = String(url);
        const jsonHeaders = { 'content-type': 'application/json' };
        if (u.includes('/service/v1/categories/live')) {
          return new Response(JSON.stringify({ content: { data: [] } }), { status: 200, headers: jsonHeaders });
        }
        if (u.includes('/service/v1/search/videos')) {
          return new Response(JSON.stringify({
            content: {
              data: [{ video: { categoryType: 'GAME', videoCategory: 'NEWTRANS', videoCategoryValue: '신작전환게임' } }],
            },
          }), { status: 200, headers: jsonHeaders });
        }
        if (u.includes('/service/v1/categories/GAME/NEWTRANS/info')) {
          return new Response(JSON.stringify({
            content: { categoryId: 'NEWTRANS', categoryType: 'GAME', categoryValue: '신작전환게임', posterImageUrl: 'https://nng-phinf.pstatic.net/test-poster.png' },
          }), { status: 200, headers: jsonHeaders });
        }
        if (u.startsWith('https://nng-phinf.pstatic.net/')) {
          return new Response(VALID_PNG_1X1, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        return new Response(JSON.stringify({ items: [] }), { status: 200, headers: jsonHeaders });
      };

      const viewer = {
        CONTENT: { game: { image: 'game.svg' } },
        normalizeGameName: (v) => String(v || '').trim(),
        gameArtworkKey: (v) => String(v || '').trim().toLowerCase(),
        visualFor: () => ({ key: 'game' }),
      };
      const res = await collectGameArtwork(store, {
        from: '2026-12-01',
        end: '2026-12-31',
        channelId: '00000000000000000000000000000000',
        viewer,
        request: fakeFetch,
      });
      assert.equal(res.chzzk, 1, JSON.stringify(res));
      const row = store.sqlite.prepare('SELECT game_name FROM schedule_game_artwork WHERE game_name = ?').get('신작전환게임');
      assert.equal(row?.game_name, '신작전환게임');
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
