import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parseSmartScheduleText, isValidIsoDate } from '../viewer/smart-schedule-parser.js';
import { kstTodayDate } from '../viewer/kst-date.js';
import { loadSharedEngine } from './deps.mjs';
import { refreshWorkspaceSeedSnapshot } from './export-static.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';

const NAVER_CAFE_ARTICLE_URL_RE = /^https:\/\/(?:m\.)?cafe\.naver\.com\/(?:f-e\/cafes\/(\d+)\/articles\/(\d+)|ca-fe\/cafes\/(\d+)\/articles\/(\d+)|([A-Za-z0-9_]+)\/(\d+)|ArticleRead\.nhn\?.*articleid=(\d+))/i;
const NAVER_CAFE_BOARD_URL_RE = /^https:\/\/(?:m\.)?cafe\.naver\.com\/(?:f-e\/cafes\/(\d+)\/menus\/(\d+)|ca-fe\/cafes\/(\d+)\/menus\/(\d+)|ArticleList\.nhn\?.*|[A-Za-z0-9_]+(?:\/menus\/\d+)?)/i;


const LOGIN_REQUIRED = 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE';
const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

function sourceKey(url) {
  const m = String(url || '').match(NAVER_CAFE_ARTICLE_URL_RE);
  if (!m) return String(url || '');
  if (m[7]) return (new URL(url).searchParams.get('clubid') || 'old') + '/' + m[7];
  return (m[1] || m[3] || m[5]) + '/' + (m[2] || m[4] || m[6]);
}

function postRevision(post) {
  return digest([sourceKey(post.url), post.author, post.authorKey, post.knownDate ? post.publishedDate : null,
    post.title, post.body ?? post.text]);
}

export function extractCafeScheduleCandidatesFromPost(post = {}) {
  const title = String(post.title || '').trim();
  const sourceUrl = String(post.url || '');
  const revision = postRevision(post);
  const items = parseSmartScheduleText(title + '\n' + (post.body || post.text || ''), {
    baseDate: post.publishedDate || kstTodayDate(), cafe: true,
  });
  return items.map((item, index) => ({
    candidateId: 'cafe-' + digest([revision, index, item.date, item.kind, item.status, item.title, item.startAt]),
    revision, sourceUrl, sourceTitle: title, sourceAuthor: post.author || '',
    date: item.date, kind: item.kind, status: item.status, time: item.time,
    startAt: item.startAt, title: item.title, excerpt: String(item.sourceText || '').slice(0, 200),
    reviewOnly: !!item.reviewOnly || post.knownDate === false, approvalStatus: 'PENDING',
  }));
}

function stripHtmlToPost(html = '', url = '') {
  const text = String(html || '');
  const ogTitle = text.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
    || text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    || '';
  const metaDesc = text.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
  const authorMatch = text.match(/class=["'][^"']*(?:nick_btn|nickname|writer)[^"']*["'][^>]*>([^<]+)</i)?.[1] || '';
  const writer = text.match(/<[^>]*class=["'][^"']*(?:nick_btn|nickname|writer)[^"']*["'][^>]*>/i)?.[0] || '';
  const member = writer.match(/data-member-(?:key|id)=["']([^"']+)["']/i)?.[1]
    || writer.match(/\/members\/([\w-]+)/)?.[1];
  const bodyMatch = text.match(/<div[^>]*class=["'][^"']*(?:ArticleContentBox|se-main-container|article_viewer)[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*(?:<\/div>|<div[^>]*class=["'][^"']*(?:ReplyBox|CommentBox))/i)
    || text.match(/<div[^>]*class=["'][^"']*(?:ArticleContentBox|se-main-container|article_viewer|ContentRenderer)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const rawBody = (bodyMatch ? bodyMatch[1] : metaDesc)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const header = text.split(/<div[^>]*class=["'][^"']*(?:ArticleContentBox|se-main-container|article_viewer|ContentRenderer)/i, 1)[0];
  const dateText = header.match(/<(?:time|span|div)[^>]*class=["'][^"']*\bdate\b[^"']*["'][^>]*>([^<]+)/i)?.[1]
    || header.match(/<meta[^>]*property=["']article:published_time["'][^>]*content=["']([^"']+)/i)?.[1]
    || header.replace(/<title[^>]*>[\s\S]*?<\/title>/gi, '').replace(/<[^>]+>/g, ' ').trim().match(/^20\d{2}[./-]\d{1,2}[./-]\d{1,2}\./)?.[0] || '';
  const dateMatch = dateText.match(/(20\d{2})[./-](\d{1,2})[./-](\d{1,2})(?!\d)/);
  const publishedDate = dateMatch && isValidIsoDate(...dateMatch.slice(1).map(Number));
  return {
    url,
    title: ogTitle.replace(/\s*:\s*네이버 카페.*$/, '').trim(),
    body: rawBody,
    knownDate: !!publishedDate,
    publishedDate: publishedDate || kstTodayDate(),
    author: authorMatch.trim(),
    authorKey: member ? digest(member) : null,
  };
}

function extractArticleLinksFromHtml(html = '', boardUrl = '', maxArticles = 8) {
  const articles = [];
  const seen = new Set();
  const baseOrigin = 'https://cafe.naver.com';
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of String(html || '').matchAll(anchorRe)) {
    const rawHref = String(m[1] || '').replace(/&amp;/g, '&').trim();
    if (!rawHref) continue;
    let absUrl = '';
    try {
      absUrl = new URL(rawHref, boardUrl || baseOrigin).href;
    } catch {
      continue;
    }
    if (!NAVER_CAFE_ARTICLE_URL_RE.test(absUrl) || seen.has(absUrl)) continue;
    seen.add(absUrl);
    const idMatch = absUrl.match(/articles\/(\d+)|articleid=(\d+)|cafe\.naver\.com\/[A-Za-z0-9_]+\/(\d+)/i);
    const articleId = idMatch?.[1] || idMatch?.[2] || idMatch?.[3] || absUrl;
    const titleText = String(m[2] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    articles.push({ articleId, url: absUrl, title: titleText, author: '' });
    if (articles.length >= maxArticles) break;
  }
  return articles;
}

async function openCdpSession(cdpPort) {
  const port = Number(cdpPort);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`INVALID_CDP_PORT:${cdpPort}`);
  }
  // Strictly reads rendered article DOM text only. NEVER accesses cookies or browser storage.
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
  if (!listRes.ok) throw new Error(`CDP_UNAVAILABLE:${listRes.status}`);
  const pages = await listRes.json();
  const target = (Array.isArray(pages) ? pages : []).find((p) => (
    p?.type === 'page' && typeof p.webSocketDebuggerUrl === 'string' && String(p.url || '').includes('cafe.naver.com')
  )) || (Array.isArray(pages) ? pages.find((p) => p?.type === 'page' && typeof p.webSocketDebuggerUrl === 'string') : null);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error('NO_OPEN_CAFE_TAB_IN_CDP');
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP_CONNECT_TIMEOUT')), 5000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (err) => { clearTimeout(timer); reject(err?.error || new Error('CDP_WS_ERROR')); }, { once: true });
  });
  let msgId = 0;
  const callCdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onErr);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`CDP_CALL_TIMEOUT:${method}`));
    }, 10_000);
    const onClose = () => {
      cleanup();
      reject(new Error('CDP_CONNECTION_CLOSED'));
    };
    const onErr = (err) => {
      cleanup();
      reject(err?.error || new Error('CDP_WS_ERROR'));
    };
    const onMsg = (ev) => {
      try {
        const data = JSON.parse(String(ev.data || ''));
        if (data.id !== id) return;
        cleanup();
        if (data.error) reject(new Error(data.error.message || 'CDP_ERROR'));
        else resolve(data.result);
      } catch {}
    };
    ws.addEventListener('message', onMsg);
    ws.addEventListener('close', onClose, { once: true });
    ws.addEventListener('error', onErr, { once: true });
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
  return { ws, callCdp };
}

async function readPostViaLocalCdp(articleUrl, cdpPort) {
  const { ws, callCdp } = await openCdpSession(cdpPort);
  try {
    await callCdp('Page.navigate', { url: articleUrl });
    await new Promise((r) => setTimeout(r, 1500));
    const evalRes = await callCdp('Runtime.evaluate', {
      expression: `(() => {
        const doc = document.querySelector('iframe#cafe_main')?.contentDocument || document;
        const title = (doc.querySelector('.title_text, h3.title, .tit')?.textContent || document.title || '').trim();
        const writer = doc.querySelector('.nick_btn, .nickname, .writer');
        const author = (writer?.textContent || '').trim();
        const member = writer?.dataset.memberKey || writer?.dataset.memberId
          || (writer?.href || writer?.closest('a')?.href || '').split('/members/')[1]?.split(/[?#/]/)[0] || '';
        const body = (doc.querySelector('.ArticleContentBox .se-main-container, .ArticleContentBox .ContentRenderer, .article_viewer')?.innerText || '').trim();
        const dateText = (doc.querySelector('.article_info .date, .date')?.textContent || '').trim();
        const loginRequired = /로그인 후 이용|정회원 이상|접근 권한이 없습니다/.test(doc.body?.textContent || '');
        return { url: doc.URL, ready: doc.readyState === 'complete', title, author, body, dateText, member, loginRequired };
      })()`,
      returnByValue: true,
    });
    const val = evalRes?.result?.value || {};
    if (val.loginRequired) throw new Error(LOGIN_REQUIRED);
    if (!val.ready || sourceKey(val.url) !== sourceKey(articleUrl) || !val.body) throw new Error('CAFE_READ_FAILED');
    const m = String(val.dateText || '').match(/(20\d{2})[./-](\d{1,2})[./-](\d{1,2})/);
    const publishedDate = m ? isValidIsoDate(Number(m[1]), Number(m[2]), Number(m[3])) : '';
    return {
      url: articleUrl,
      authorKey: val.member ? digest(val.member) : null,
      title: String(val.title || '').trim(),
      author: String(val.author || '').trim(),
      body: String(val.body || '').trim(),
      knownDate: !!publishedDate,
      publishedDate: publishedDate || kstTodayDate(),
    };
  } finally {
    try { ws.close(); } catch {}
  }
}

export async function discoverCafeBoardArticles(boardUrl, {
  cdpPort = null,
  fetchFn = globalThis.fetch,
  maxArticles = 8,
} = {}) {
  const cleanUrl = String(boardUrl || '').trim();
  if (!cleanUrl) throw new Error('CAFE_URL_REQUIRED');
  if (NAVER_CAFE_ARTICLE_URL_RE.test(cleanUrl)) {
    return [{ articleId: cleanUrl, url: cleanUrl, title: '', author: '' }];
  }
  if (!NAVER_CAFE_BOARD_URL_RE.test(cleanUrl)) {
    throw new Error('INVALID_NAVER_CAFE_URL');
  }

  if (cdpPort) {
    const { ws, callCdp } = await openCdpSession(cdpPort);
    try {
      await callCdp('Page.navigate', { url: cleanUrl });
      await new Promise((r) => setTimeout(r, 1500));
      const evalRes = await callCdp('Runtime.evaluate', {
        expression: `(() => {
          const doc = document.querySelector('iframe#cafe_main')?.contentDocument || document;
          const rows = [...doc.querySelectorAll('.article-board tr, .ArticleList li, table.board-list tr')];
          const items = [];
          const seen = new Set();
          for (const row of rows) {
            const a = row.querySelector('a.article, a.tit, a[href*="articles/"], a[href*="ArticleRead"]');
            if (!a) continue;
            const href = a.href || a.getAttribute('href') || '';
            if (!href || seen.has(href)) continue;
            seen.add(href);
            const author = (row.querySelector('.td_name a, .p-nick a, .nick, .writer')?.textContent || '').trim();
            const title = (a.textContent || '').replace(/\\s+/g, ' ').trim();
            items.push({ url: href, title, author });
            if (items.length >= ${Math.max(1, Number(maxArticles) || 8)}) break;
          }
          if (!items.length) {
            for (const a of doc.querySelectorAll('a[href*="articles/"], a[href*="ArticleRead"]')) {
              const href = a.href || '';
              if (!href || seen.has(href)) continue;
              seen.add(href);
              items.push({ url: href, title: (a.textContent || '').trim(), author: '' });
              if (items.length >= ${Math.max(1, Number(maxArticles) || 8)}) break;
            }
          }
          if (!items.length && /로그인 후 이용|정회원 이상|접근 권한이 없습니다/.test(doc.body?.textContent || '')) return null;
          return items;
        })()`,
        returnByValue: true,
      });
      if (evalRes?.result?.value === null) throw new Error(LOGIN_REQUIRED);
      if (!Array.isArray(evalRes?.result?.value)) throw new Error('CAFE_READ_FAILED');
      const raw = Array.isArray(evalRes?.result?.value) ? evalRes.result.value : [];
      return raw.map((item) => {
        const m = String(item.url || '').match(/articles\/(\d+)|articleid=(\d+)|cafe\.naver\.com\/[A-Za-z0-9_]+\/(\d+)/i);
        return {
          articleId: m?.[1] || m?.[2] || m?.[3] || item.url,
          url: item.url,
          title: String(item.title || '').trim(),
          author: String(item.author || '').trim(),
        };
      });
    } finally {
      try { ws.close(); } catch {}
    }
  }

  const res = await fetchFn(cleanUrl, {
    headers: { 'Accept-Language': 'ko-KR,ko;q=0.9', 'User-Agent': 'CVA-Dayline/1.0' },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error('MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE');
    }
    throw new Error(`CAFE_HTTP_${res.status}`);
  }
  const html = await res.text();
  if (/로그인 후 이용|정회원 이상|접근 권한이 없습니다/.test(html)) {
    throw new Error('MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE');
  }
  return extractArticleLinksFromHtml(html, cleanUrl, maxArticles);
}

function resolveCafeBrowserSessionPath(workspaceDir) {
  const paths = resolveWorkspacePaths(workspaceDir);
  return {
    paths,
    sessionPath: join(paths.stateDir, 'cafe-browser-session.json'),
    profileDir: join(paths.stateDir, 'naver-cafe-browser-profile'),
    watchStatePath: join(paths.stateDir, 'cafe-watch-state.json'),
  };
}

function findLocalChromiumExecutable() {
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const candidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      localApp ? join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      localApp ? join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    ].filter(Boolean);
    return candidates.find((p) => existsSync(p)) || '';
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ].find((p) => existsSync(p)) || '';
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ].find((p) => existsSync(p)) || '';
}

async function allocateLoopbackPort() {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function pingLocalCdpVersion(cdpPort) {
  const port = Number(cdpPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return null;
    return await res.json().catch(() => ({}));
  } catch {
    return null;
  }
}

export async function getLocalCafeBrowserStatus(workspaceDir) {
  const { sessionPath } = resolveCafeBrowserSessionPath(workspaceDir);
  if (!existsSync(sessionPath)) {
    return { ok: true, active: false, cdpPort: null };
  }
  try {
    const doc = JSON.parse(await readFile(sessionPath, 'utf8'));
    const port = Number(doc?.cdpPort || 0);
    const info = await pingLocalCdpVersion(port);
    if (info) {
      return {
        ok: true,
        active: true,
        cdpPort: port,
        browser: String(info.Browser || ''),
        startedAt: doc.startedAt || null,
      };
    }
  } catch {}
  return { ok: true, active: false, cdpPort: null };
}

export async function openLocalCafeLoginBrowser(workspaceDir, { url = 'https://cafe.naver.com/' } = {}) {
  const targetUrl = String(url || 'https://cafe.naver.com/').trim() || 'https://cafe.naver.com/';
  if (!/^https:\/\/(?:[a-z0-9-]+\.)?naver\.com(?:\/|$)/i.test(targetUrl)) {
    throw new Error('INVALID_NAVER_URL');
  }
  const { paths, sessionPath, profileDir } = resolveCafeBrowserSessionPath(workspaceDir);
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const existing = await getLocalCafeBrowserStatus(workspaceDir);
  if (existing.active && existing.cdpPort) {
    try {
      await fetch(`http://127.0.0.1:${existing.cdpPort}/json/new?${encodeURIComponent(targetUrl)}`, {
        method: 'PUT',
        signal: AbortSignal.timeout(2000),
      });
    } catch {}
    return {
      ok: true,
      active: true,
      reused: true,
      cdpPort: existing.cdpPort,
      url: targetUrl,
    };
  }

  const exe = findLocalChromiumExecutable();
  if (!exe) {
    throw new Error('LOCAL_CHROMIUM_OR_EDGE_NOT_FOUND');
  }
  const cdpPort = await allocateLoopbackPort();
  const child = spawn(exe, [
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    targetUrl,
  ], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  let readyInfo = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    readyInfo = await pingLocalCdpVersion(cdpPort);
    if (readyInfo) break;
  }
  if (!readyInfo) {
    throw new Error('CAFE_LOGIN_BROWSER_START_TIMEOUT');
  }

  const sessionDoc = {
    schema: 'cva-dayline.cafe-browser-session.v1',
    cdpPort,
    pid: child.pid || null,
    startedAt: new Date().toISOString(),
  };
  await writeFile(sessionPath, JSON.stringify(sessionDoc, null, 2) + '\n', 'utf8');
  return {
    ok: true,
    active: true,
    reused: false,
    cdpPort,
    pid: child.pid || null,
    url: targetUrl,
  };
}

function initialState() {
  return {
    schema: 'cva-dayline.cafe-watch-state.v2', generation: 0,
    recent: [], pendingCandidates: [], autoAppliedHistory: [],
    lastCheckedAt: null, lastSuccessfulAt: null, lastStatus: 'idle', lastError: '',
    lastScannedArticles: 0, failedArticles: 0,
  };
}

function storedState(db) {
  const row = db.prepare('SELECT state FROM cva_dayline_cafe_watch WHERE id=1').get();
  return row ? JSON.parse(row.state) : null;
}

export async function getCafeWatchState(workspaceDir) {
  const { paths, watchStatePath } = resolveCafeBrowserSessionPath(workspaceDir);
  if (existsSync(paths.dbPath)) {
    const db = new DatabaseSync(paths.dbPath, { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cva_dayline_cafe_watch'").get()) {
        const saved = storedState(db);
        if (saved) return saved;
      }
    } finally { db.close(); }
  }
  const state = initialState();
  if (existsSync(watchStatePath)) {
    const legacy = JSON.parse(await readFile(watchStatePath, 'utf8'));
    // V1 IDs identified a position, not a revision. Require re-reading these
    // posts before accepting an old approval, and keep the old file intact.
    state.pendingCandidates = (legacy.pendingCandidates || []).map(c => ({ ...c, blockedReason: 'CAFE_SOURCE_CHANGED' }));
    state.autoAppliedHistory = legacy.autoAppliedHistory || [];
    state.lastCheckedAt = legacy.lastCheckedAt || null;
  }
  return state;
}

// A poll reads outside the transaction. Its result may only commit against
// the generation that started it. Schedule, provenance and queue commit together.
async function updateWatch(workspaceDir, rootDir, initial, mutate) {
  const store = await openDaylineStore(workspaceDir, { rootDir });
  const engine = await loadSharedEngine(rootDir);
  let result;
  try {
    result = await store.withTransaction(async () => {
      store.sqlite.exec('CREATE TABLE IF NOT EXISTS cva_dayline_cafe_watch (id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
      const current = storedState(store.sqlite) || initial;
      if (current.generation !== initial.generation) throw new Error('CAFE_SOURCE_CHANGED');
      const outcome = await mutate(current, store, engine);
      current.generation++;
      store.sqlite.prepare('INSERT OR REPLACE INTO cva_dayline_cafe_watch VALUES (1, ?)').run(JSON.stringify(current));
      return { state: current, ...outcome };
    });
  } finally { store.close(); }
  if (result.events?.length) await refreshWorkspaceSeedSnapshot(workspaceDir, { rootDir });
  return result;
}

function inspectDate(store, date) {
  const row = store.sqlite.prepare('SELECT * FROM schedule_state WHERE id=1').get();
  const onDate = raw => raw ? JSON.parse(raw).events.filter(e => e.date === date) : [];
  const draft = onDate(row.draft_json);
  const published = onDate(row.published_json);
  const blockedReason = digest(draft) !== digest(published) ? 'CAFE_DRAFT_CONFLICT'
    : draft.length > 1 ? 'CAFE_PLAN_CONFLICT' : '';
  return { blockedReason, previous: draft[0] || published[0], snapshot: digest([draft, published]),
    version: row.draft_version };
}

function reviewItem(c, plan) {
  return { ...c, itemId: c.candidateId, candidateId: 'review-' + digest([c.candidateId, plan.snapshot]),
    snapshot: plan.snapshot, blockedReason: plan.blockedReason,
    previousTitle: plan.previous?.title, previousStatus: plan.previous?.status };
}

async function commitCandidate(store, engine, candidate, plan, { publish = true, automatic = false, streamerName }) {
  if (plan.blockedReason || candidate.blockedReason || candidate.snapshot !== plan.snapshot) {
    throw new Error(plan.blockedReason || candidate.blockedReason || 'CAFE_PLAN_CONFLICT');
  }
  const applied = await engine.studioApi.upsertSchedulePlanOp(store.DB, {
    id: plan.previous?.id, baseVersion: plan.version,
    date: candidate.date, kind: candidate.kind, status: candidate.status,
    startAt: candidate.startAt, title: candidate.title, details: candidate.excerpt,
    links: plan.previous?.links, publish,
  }, { streamerName, editorEmail: automatic ? 'cafe-auto-watch' : 'cafe-confirm', publishChangeOnly: true });
  return applied.event;
}

function mayCorrect(state, candidate, plan, post, previousRevision) {
  const prior = plan.previous;
  if (!prior || prior.kind !== 'broadcast' || prior.status !== 'tentative' ||
      candidate.kind !== 'off' || candidate.status !== 'confirmed' || !post.authorKey || !post.author) return false;
  const history = state.autoAppliedHistory.find(h => h.date === candidate.date);
  return !!history && history.eventId === prior.id && history.fingerprint === digest(prior)
    && history.source === sourceKey(post.url) && history.authorKey === post.authorKey
    && history.author === post.author && history.revision === previousRevision
    && history.revision !== candidate.revision;
}

async function readArticle(row, port, fetchFn) {
  if (!NAVER_CAFE_ARTICLE_URL_RE.test(row.url)) throw new Error('INVALID_NAVER_CAFE_URL');
  if (port) return readPostViaLocalCdp(row.url, port);
  const res = await fetchFn(row.url, {
    headers: { 'Accept-Language': 'ko-KR,ko;q=0.9', 'User-Agent': 'CVA-Dayline/1.1' },
    signal: AbortSignal.timeout(12_000),
  });
  if ([401, 403].includes(res.status)) throw new Error(LOGIN_REQUIRED);
  if (!res.ok) throw new Error('CAFE_HTTP_' + res.status);
  const html = await res.text();
  if (/로그인 후 이용|정회원 이상|접근 권한이 없습니다/.test(html)) throw new Error(LOGIN_REQUIRED);
  if (res.url && sourceKey(res.url) !== sourceKey(row.url)) throw new Error('CAFE_READ_FAILED');
  const post = stripHtmlToPost(html, row.url);
  if (!post.body && !(post.title && post.author)) throw new Error('CAFE_READ_FAILED');
  return post;
}

function readError(err) {
  const code = String(err?.message || '');
  return code === LOGIN_REQUIRED || /^(CAFE_HTTP_\d{3}|CAFE_AUTHOR_UNVERIFIED|INVALID_NAVER_CAFE_URL)$/.test(code)
    ? code : 'CAFE_READ_FAILED';
}

async function workspaceConfig(workspaceDir) {
  const { configPath } = resolveWorkspacePaths(workspaceDir);
  return existsSync(configPath) ? JSON.parse(await readFile(configPath, 'utf8')) : {};
}

export async function pollCafeNoticeBoard(workspaceDir, options = {}) {
  const cfg = await workspaceConfig(workspaceDir);
  const cafe = cfg.cafe || {};
  const enabled = options.enabled ?? cafe.enabled ?? false;
  const url = String(options.boardUrl || options.url || cafe.noticeBoardUrl || '').trim();
  if (!enabled || !url) return { ok: true, enabled, skipped: true, pendingCandidates: [],
    reason: enabled ? 'cafe_board_url_not_configured' : 'cafe_integration_opt_in_disabled' };

  const initial = await getCafeWatchState(workspaceDir);
  const fetchFn = options.fetchFn || globalThis.fetch;
  const author = String(options.author ?? cafe.designatedAuthor ?? '').trim();
  const mode = options.applyMode || cafe.applyMode || 'banner_confirm';
  const port = options.cdpPort || (await getLocalCafeBrowserStatus(workspaceDir)).cdpPort;
  const checkedAt = new Date().toISOString();
  const failures = [];
  const posts = new Map();
  let rows = [];
  try {
    rows = await discoverCafeBoardArticles(url, { cdpPort: port, fetchFn, maxArticles: options.maxArticles || 8 });
  } catch (err) { failures.push(readError(err)); }

  // Read a bounded recent window, even for posts which previously produced no dates.
  for (const row of rows) {
    if (author && row.author && row.author.trim() !== author) continue;
    const key = sourceKey(row.url);
    if (posts.has(key)) continue;
    try {
      const post = await readArticle(row, port, fetchFn);
      post.author ||= row.author?.trim() || '';
      if (author && !post.author) throw new Error('CAFE_AUTHOR_UNVERIFIED');
      if (author && post.author !== author) continue;
      const previous = initial.recent.find(r => r.source === key);
      const revision = postRevision(post);
      const changed = previous?.revision !== revision;
      const items = extractCafeScheduleCandidatesFromPost(post);
      posts.set(key, { post, previous, revision, changed, items });
    } catch (err) { failures.push(readError(err)); }
  }
  const failed = failures.length;
  const blocked = failed > 0 && failures.every(error => error === LOGIN_REQUIRED);
  const status = !failed ? 'ok' : posts.size ? 'partial' : blocked ? 'blocked' : 'failed';
  const reason = !failed ? '' : posts.size ? 'CAFE_PARTIAL_READ' : failures[0];
  const changes = [...posts.values()].filter(p => p.changed || options.forceRescan);
  const { state, events, count } = await updateWatch(workspaceDir, options.rootDir, initial, async (state, store, engine) => {
    const events = [];
    let count = 0;
    const byDate = new Map();
    for (const { items } of posts.values()) {
      for (const c of items) byDate.set(c.date, (byDate.get(c.date) || 0) + 1);
    }
    for (const { post, previous, revision, changed, items } of changes) {
      const key = sourceKey(post.url);
      const old = state.pendingCandidates.filter(c => sourceKey(c.sourceUrl) === key);
      state.pendingCandidates = state.pendingCandidates.filter(c => sourceKey(c.sourceUrl) !== key);
      state.recent = [{ source: key, revision }, ...state.recent.filter(r => r.source !== key)].slice(0, 250);
      for (const item of items) {
        const plan = inspectDate(store, item.date);
        const c = reviewItem(item, plan);
        if (!changed && !old.some(p => p.itemId === c.itemId)) continue;
        count++;
        const conflict = byDate.get(c.date) !== 1 || state.pendingCandidates.some(p => p.date === c.date);
        const automatic = mode === 'auto_apply' || mode === 'auto_correct';
        const mayApply = changed && automatic && !failed && !conflict && !c.reviewOnly && !plan.blockedReason
          && (!plan.previous || (mode === 'auto_correct' && mayCorrect(state, c, plan, post, previous?.revision)));
        if (!mayApply) {
          state.pendingCandidates.push(c);
          continue;
        }
        const event = await commitCandidate(store, engine, c, plan, { automatic: true, streamerName: cfg.streamer?.name });
        events.push(event);
        const saved = inspectDate(store, c.date).previous;
        state.autoAppliedHistory.unshift({ at: checkedAt, date: c.date, title: c.title, sourceTitle: c.sourceTitle,
          source: key, revision, author: post.author, authorKey: post.authorKey,
          eventId: event.id, fingerprint: digest(saved) });
      }
    }
    state.autoAppliedHistory = state.autoAppliedHistory.slice(0, 100);
    state.lastCheckedAt = checkedAt;
    state.lastScannedArticles = posts.size;
    state.failedArticles = failed;
    state.lastStatus = status;
    state.lastError = reason;
    if (!failed) state.lastSuccessfulAt = checkedAt;
    return { events, count };
  });
  return {
    ok: !failed, enabled: true, blocked: status === 'blocked', reason,
    scannedArticles: posts.size, failedArticles: failed, lastStatus: status,
    lastSuccessfulAt: state.lastSuccessfulAt, lastCheckedAt: checkedAt,
    newCandidates: count, autoAppliedCount: events.length, pendingCount: state.pendingCandidates.length,
    pendingCandidates: state.pendingCandidates,
    ...(options.includePost ? { post: posts.values().next().value?.post } : {}),
  };
}

export async function dismissCafePendingCandidates(workspaceDir, candidateIds = []) {
  const ids = new Set(candidateIds);
  const initial = await getCafeWatchState(workspaceDir);
  const { state } = await updateWatch(workspaceDir, undefined, initial, async current => {
    current.pendingCandidates = ids.has('__ALL__') ? [] : current.pendingCandidates.filter(c => !ids.has(c.candidateId));
  });
  return { ok: true, pendingCount: state.pendingCandidates.length, pendingCandidates: state.pendingCandidates };
}

export async function scanCafeNotices(workspaceDir, options = {}) {
  const cfg = await workspaceConfig(workspaceDir);
  const url = options.articleUrl || options.url || cfg.cafe?.noticeBoardUrl || '';
  const boardMode = !NAVER_CAFE_ARTICLE_URL_RE.test(url);
  if ((options.enabled ?? cfg.cafe?.enabled) && !url) throw new Error('CAFE_URL_REQUIRED');
  if (url && boardMode && !NAVER_CAFE_BOARD_URL_RE.test(url)) throw new Error('INVALID_NAVER_CAFE_URL');
  const result = await pollCafeNoticeBoard(workspaceDir, {
    ...options, boardUrl: url, forceRescan: options.forceRescan !== false, includePost: !boardMode,
    applyMode: 'banner_confirm',
  });
  const candidates = result.pendingCandidates.filter(c => boardMode || sourceKey(c.sourceUrl) === sourceKey(url));
  const payload = { schema: 'cva-dayline.cafe-candidates.v1', scannedAt: result.lastCheckedAt, sourceUrl: url, candidates };
  if (result.post) {
    const { title, author, publishedDate } = result.post;
    payload.post = { url, title, author, publishedDate };
  }
  const candidatesPath = join(resolveWorkspacePaths(workspaceDir).stateDir, 'cafe-schedule-candidates.json');
  if (!result.skipped) await writeFile(candidatesPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { ...result, post: payload.post, boardMode, candidatesPath, count: candidates.length, ...payload };
}

export async function applyApprovedCafeCandidates(workspaceDir, {
  confirmApproved = false, candidateIds = [], inputPath = '', publish = true, rootDir,
} = {}) {
  if (confirmApproved !== true) throw new Error('CAFE_MANAGER_CONFIRMATION_REQUIRED');
  const ids = new Set(candidateIds.map(id => String(id || '').trim()).filter(Boolean));
  if (!ids.size) throw new Error('CAFE_CANDIDATES_REQUIRED');
  const initial = await getCafeWatchState(workspaceDir);
  const cfg = await workspaceConfig(workspaceDir);
  if (inputPath) {
    const input = JSON.parse(await readFile(inputPath, 'utf8'));
    const candidates = Array.isArray(input) ? input : input.candidates || [];
    for (const id of ids) {
      const matches = candidates.filter(c => c.candidateId === id);
      const active = initial.pendingCandidates.find(c => c.candidateId === id);
      if (matches.length !== 1 || !active || digest(matches[0]) !== digest(active)) throw new Error('CAFE_SOURCE_CHANGED');
    }
  }
  const { events } = await updateWatch(workspaceDir, rootDir, initial, async (state, store, engine) => {
    const events = [];
    const dates = new Set();
    for (const id of ids) {
      const rows = state.pendingCandidates.filter(c => c.candidateId === id);
      if (rows.length !== 1 || !rows[0].revision || rows[0].approvalStatus !== 'PENDING') {
        throw new Error('CAFE_SOURCE_CHANGED');
      }
      const c = rows[0];
      if (dates.has(c.date)) throw new Error('CAFE_PLAN_CONFLICT');
      dates.add(c.date);
      const plan = inspectDate(store, c.date);
      events.push(await commitCandidate(store, engine, c, plan, { publish, streamerName: cfg.streamer?.name }));
    }
    state.pendingCandidates = state.pendingCandidates.filter(c => !dates.has(c.date));
    return { events };
  });
  return { ok: true, appliedCount: events.length, events };
}
