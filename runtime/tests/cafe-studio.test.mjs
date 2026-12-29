import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { initWorkspace } from '../src/init.mjs';
import { startDaylineServer } from '../src/server.mjs';

test('Studio stores opt-in cafe corrections but manual rescans only propose changes and retain read failures', async (t) => {
  const root = process.env.CHZZ_AGENT_TEMP_ROOT || resolve('work');
  await mkdir(root, { recursive: true });
  const workspace = await mkdtemp(join(root, 'dayline-cafe-studio-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await initWorkspace(workspace, {
    name: 'Cafe Test', chzzkChannelId: '1234567890abcdef1234567890abcdef',
    provider: 'rss_public', fetch: async () => Response.json({ content: {} }),
  });
  const server = await startDaylineServer({ workspace, port: 0 });
  const { origin } = server;
  const request = globalThis.fetch;
  const board = 'https://cafe.naver.com/f-e/cafes/12345/menus/7';
  const article = 'https://cafe.naver.com/f-e/cafes/12345/articles/99';
  let loginRequired = false;
  let notice = '12/29 휴방';
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === board) return new Response(`<a href="${article}">공지</a>`);
    assert.equal(url, article);
    if (loginRequired) return new Response('', { status: 403 });
    return new Response(`<title>공지</title>2026.12.29.<span class="nickname">Tester</span><div class="article_viewer">${notice}</div>`);
  });
  try {
    const { csrfToken } = await (await request(`${origin}/api/studio/session`)).json();
    async function post(path, body, expected = 200) {
      const response = await request(`${origin}/api/studio/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, 'x-dayline-studio-token': csrfToken },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    }
    const saved = await post('automation/save', {
      configureLlm: false,
      cafe: { enabled: true, applyMode: 'auto_correct', noticeBoardUrl: board, designatedAuthor: 'Tester' },
    });
    assert.equal(saved.cafeWatch.applyMode, 'auto_correct');
    assert.equal(saved.cafeWatch.lastStatus, 'idle');
    const preview = await post('automation/run-now', { target: 'cafe' });
    assert.equal(preview.actionResult.ok, true);
    assert.equal(preview.actionResult.autoAppliedCount, 0);
    assert.equal(preview.actionResult.pendingCandidates.length, 1);
    assert.equal(preview.status.cafeWatch.lastScannedArticles, 1);
    assert.equal(preview.status.cafeWatch.failedArticles, 0);
    notice = '12/29 19시 방송';
    const revised = await post('cafe-scan', { articleUrl: board });
    assert.equal(revised.autoAppliedCount, 0);
    assert.equal(revised.candidates.length, 1);
    const staleId = preview.actionResult.pendingCandidates[0].candidateId;
    assert.notEqual(revised.candidates[0].candidateId, staleId);
    const stale = await post('cafe-apply', { confirmApproved: true, candidateIds: [staleId] }, 409);
    assert.equal(stale.error, 'CAFE_SOURCE_CHANGED');
    const lastSuccess = revised.lastSuccessfulAt;
    assert.ok(Number.isFinite(Date.parse(lastSuccess)));

    loginRequired = true;
    const retry = await post('automation/run-now', { target: 'cafe' });
    assert.equal(retry.actionResult.ok, false);
    assert.equal(retry.actionResult.blocked, true);
    assert.equal(retry.status.cafeWatch.lastStatus, 'blocked');
    assert.equal(retry.status.cafeWatch.lastError, 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE');
    assert.equal(retry.status.cafeWatch.lastSuccessfulAt, lastSuccess);
    assert.equal(retry.status.cafeWatch.lastScannedArticles, 0);
    assert.equal(retry.status.cafeWatch.failedArticles, 1);
    assert.equal(retry.status.cafeWatch.applyMode, 'auto_correct');
  } finally {
    await server.close();
  }
});
