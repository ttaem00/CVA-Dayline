import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initWorkspace } from '../src/init.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { loadSharedEngine } from '../src/deps.mjs';
import { exportStaticSite } from '../src/export-static.mjs';
import {
  pollCafeNoticeBoard, applyApprovedCafeCandidates, dismissCafePendingCandidates, scanCafeNotices,
} from '../src/cafe-notice-reader.mjs';

const board = 'https://cafe.naver.com/f-e/cafes/12345/menus/1';
const article = board.replace('menus/1', 'articles/100');
const days = ['2026-12-29', '2026-12-30'];
const tentative = '12/29 방송 미정<br>12/30 방송 미정';
function page(body, member = 'A', title = '공지') {
  return '<title>' + title + '</title>2026.12.29.<span class="nickname" data-member-key="' + member
    + '">Tester</span><div class="article_viewer">' + body + '</div>';
}

async function fixture(t) {
  const ws = await mkdtemp(join(process.env.CHZZ_AGENT_TEMP_ROOT || tmpdir(), 'dayline-watch-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  await initWorkspace(ws, {
    name: 'Test', chzzkChannelId: '1234567890abcdef1234567890abcdef',
    provider: 'rss_public', fetch: async () => Response.json({ content: {} }),
  });
  const store = await openDaylineStore(ws);
  const { studioApi } = await loadSharedEngine();
  const query = () => store.sqlite.prepare('SELECT * FROM schedule_state WHERE id=1').get();
  const published = () => JSON.parse(query().published_json)?.events || [];
  const draft = () => JSON.parse(query().draft_json);
  const upsert = input => studioApi.upsertSchedulePlanOp(store.DB, input);
  const apply = (ids, extra) => applyApprovedCafeCandidates(ws, {
    candidateIds: ids, confirmApproved: true, ...extra,
  });
  const watch = (html, mode = 'auto_correct', extra = {}) => pollCafeNoticeBoard(ws, {
    enabled: true, boardUrl: article, applyMode: mode, author: 'Tester',
    fetchFn: async () => new Response(html), ...extra,
  });
  return { ws, store, query, published, draft, upsert, apply, watch };
}

test('auto fill preserves unpublished events and notice through revisions, seed and static output', async t => {
  const f = await fixture(t);
  try {
    await f.upsert({ date: '2026-12-31', title: 'private-edit', publish: false });
    f.store.sqlite.prepare('UPDATE schedule_state SET draft_json=?').run(JSON.stringify({ ...f.draft(), notice: 'private-notice' }));
    const result = await f.watch(page('29 30 휴방', 'A', '29 30 휴방'), 'auto_apply');
    assert.equal(result.autoAppliedCount, 2);
    assert.equal(f.draft().events.length, 3);
    assert.equal(f.draft().notice, 'private-notice');
    assert.deepEqual(f.published().map(e => e.date), days);
    assert.doesNotMatch(f.query().published_json, /private-/);
    const revisions = f.store.sqlite.prepare('SELECT content_json FROM schedule_revisions').all();
    assert.doesNotMatch(JSON.stringify(revisions), /private-/);
    const outDir = join(f.ws, 'www');
    await exportStaticSite({ workspace: f.ws, outDir });
    const text = await readFile(join(outDir, 'data/schedule.json'), 'utf8');
    assert.doesNotMatch(text, /private-/);
    assert.deepEqual(JSON.parse(text).schedule.events.map(e => e.kind), ['off', 'off']);
    const { gunzipSync } = await import('node:zlib');
    assert.doesNotMatch(gunzipSync(await readFile(join(outDir, 'data/public-seed.json.gz'))).toString(), /private-/);
  } finally { f.store.close(); }
});

test('same author automatic placeholder corrections preserve IDs, replay is a no-op', async t => {
  const f = await fixture(t);
  try {
    assert.equal((await f.watch(page(tentative))).autoAppliedCount, 2);
    const ids = f.published().map(e => e.id);
    assert.deepEqual(f.published().map(e => e.status), ['tentative','tentative']);
    const fixed = await f.watch(page('29 30 휴방', 'A', '12월 29일, 30일 휴방'));
    assert.equal(fixed.autoAppliedCount, 2);
    assert.deepEqual(f.published().map(e => e.id), ids);
    assert.deepEqual(f.published().map(e => [e.kind, e.status]), [['off','confirmed'], ['off','confirmed']]);
    const version = f.query().published_version;
    const repeat = await f.watch(page('29 30 휴방', 'A', '12월 29일, 30일 휴방'));
    assert.equal(repeat.newCandidates, 0);
    assert.equal(f.query().published_version, version);
  } finally { f.store.close(); }
});

test('different or unverifiable member, intervening edits and empty-only setting never silently replace a plan', async t => {
  const f = await fixture(t);
  try {
    await f.watch(page(tentative));
    const one = f.published()[0];
    await f.upsert({ ...one, title: 'manager edit' });
    const r = await f.watch(page('29 30 휴방', 'B'));
    assert.equal(r.autoAppliedCount, 0);
    assert.equal(r.pendingCount, 2);
    assert.equal((await f.watch(page('29 30 휴방!', ''))).autoAppliedCount, 0);
    assert.equal((await f.watch(page('29 30 휴방 확정'), 'auto_apply')).autoAppliedCount, 0);
    assert.equal(f.published()[0].title, 'manager edit');
    await f.upsert({ date: days[1], id: f.published()[1].id, title: 'editor draft', publish: false });
    const preview = await f.watch(page('12/30 휴방 확정'));
    assert.equal(preview.pendingCandidates[0].blockedReason, 'CAFE_DRAFT_CONFLICT');
    await assert.rejects(f.apply([preview.pendingCandidates[0].candidateId]), /CAFE_DRAFT_CONFLICT/);
  } finally { f.store.close(); }
});

test('a changed post retires the previous ID and stale file even when the author removes the dates', async t => {
  const f = await fixture(t);
  try {
    const scan = await scanCafeNotices(f.ws, { enabled: true, articleUrl: article,
      fetchFn: async () => new Response(page('12/29 19시 방송')) });
    const id = scan.candidates[0].candidateId;
    const next = await f.watch(page('12/29 휴방'), 'banner_confirm');
    assert.equal(next.pendingCount, 1);
    const latest = next.pendingCandidates[0].candidateId;
    assert.notEqual(id, latest);
    await assert.rejects(f.apply([id], { inputPath: scan.candidatesPath }), /CAFE_SOURCE_CHANGED/);
    const approved = await f.apply([latest]);
    assert.equal(approved.appliedCount, 1);
    assert.deepEqual(f.published().map(e => e.kind), ['off']);
    await assert.rejects(f.apply([latest]), /CAFE_SOURCE_CHANGED/);
    const other = await f.watch(page('12/30 휴방'), 'banner_confirm');
    assert.equal((await f.watch(page('다시 안내하겠습니다'), 'banner_confirm')).pendingCount, 0);
    await assert.rejects(f.apply([other.pendingCandidates[0].candidateId]), /CAFE_SOURCE_CHANGED/);
  } finally { f.store.close(); }
});

test('approvals recheck the reviewed date and roll back the entire selection on a stale target', async t => {
  const f = await fixture(t);
  try {
    const preview = await f.watch(page('29 30 휴방'), 'banner_confirm');
    await f.upsert({ date: days[1], title: 'manager edit' });
    const ids = preview.pendingCandidates.map(c => c.candidateId);
    await assert.rejects(f.apply(ids), /CAFE_PLAN_CONFLICT/);
    assert.deepEqual(f.published().map(e => e.title), ['manager edit']);
    await dismissCafePendingCandidates(f.ws, ids);
    await assert.rejects(f.apply([ids[0]]), /CAFE_SOURCE_CHANGED/);
  } finally { f.store.close(); }
});

test('a second tab cannot silently rebind an old approval to a newly published event', async t => {
  const f = await fixture(t);
  try {
    const notice = page('12/29 휴방');
    const old = await f.watch(notice, 'banner_confirm');
    await f.upsert({ date: days[0], title: '19시 방송', time: '19:00' });
    const next = await f.watch(notice, 'banner_confirm', { forceRescan: true });
    const id = next.pendingCandidates[0].candidateId;
    assert.equal(next.pendingCandidates[0].previousTitle, '19시 방송');
    await assert.rejects(f.apply([old.pendingCandidates[0].candidateId]), /CAFE_SOURCE_CHANGED/);
    assert.equal(f.published()[0].title, '19시 방송');
    await f.apply([id]);
    assert.deepEqual(f.published().map(e => e.kind), ['off']);
  } finally { f.store.close(); }
});

test('missing article date and manual board scans never automatically fill dates', async t => {
  const f = await fixture(t);
  try {
    const unknown = page('오늘 휴방<br>참고 2026.12.29.').replace('2026.12.29.', '');
    assert.equal((await f.watch(unknown)).autoAppliedCount, 0);
    const manual = await scanCafeNotices(f.ws, {
      enabled: true, boardUrl: board, url: board, applyMode: 'auto_correct',
      fetchFn: async url => new Response(url === board ? '<a href="' + article + '">post</a>' : page('29 30 휴방')),
    });
    assert.equal(manual.count, 2);
    assert.equal(f.published().length, 0);
  } finally { f.store.close(); }
});

test('unparsed posts are retried and pending read errors are distinct from an empty board', async t => {
  const f = await fixture(t);
  try {
    const empty = await f.watch(page('공지'));
    assert.equal(empty.newCandidates, 0);
    const retry = await f.watch(page('29일 30일 휴방'));
    assert.equal(retry.autoAppliedCount, 2);
    const run = (statuses) => f.watch('', 'auto_correct', { boardUrl: board, fetchFn: async url => {
      if (url === board) return new Response(statuses.map((_, i) => '<a href="' + article + i + '">post</a>').join(''));
      return new Response(page('12/31 휴방'), { status: statuses[Number(url.at(-1))] });
    } });
    const all = await run([502, 503]);
    assert.equal(all.lastStatus, 'failed');
    assert.equal(all.failedArticles, 2);
    assert.equal(all.lastSuccessfulAt, retry.lastSuccessfulAt);
    const partial = await run([200, 403]);
    assert.equal(partial.lastStatus, 'partial');
    assert.equal(partial.autoAppliedCount, 0);
    assert.equal(partial.failedArticles, 1);
    assert.equal((await run([])).lastStatus, 'ok');
  } finally { f.store.close(); }
});
