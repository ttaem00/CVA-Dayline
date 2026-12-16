import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSharedEngine, resolveRuntimeLayout } from './deps.mjs';
import { refreshWorkspaceSeedSnapshot } from './export-static.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';

const DAY_MS = 86_400_000;
const NAVER_CAFE_ARTICLE_URL_RE = /^https:\/\/(?:m\.)?cafe\.naver\.com\/(?:f-e\/cafes\/(\d+)\/articles\/(\d+)|ca-fe\/cafes\/(\d+)\/articles\/(\d+)|([A-Za-z0-9_]+)\/(\d+)|ArticleRead\.nhn\?.*articleid=(\d+))/i;
const NAVER_CAFE_BOARD_URL_RE = /^https:\/\/(?:m\.)?cafe\.naver\.com\/(?:f-e\/cafes\/(\d+)\/menus\/(\d+)|ca-fe\/cafes\/(\d+)\/menus\/(\d+)|ArticleList\.nhn\?.*|[A-Za-z0-9_]+(?:\/menus\/\d+)?)/i;

let cachedSmartParser = null;
async function loadSmartScheduleParser(rootDir) {
  if (cachedSmartParser) return cachedSmartParser;
  const layout = resolveRuntimeLayout(rootDir);
  const parserPath = join(layout.viewerTemplateDir, 'smart-schedule-parser.js');
  cachedSmartParser = await import(pathToFileURL(parserPath).href);
  return cachedSmartParser;
}

function kstDateStr(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function addKstDays(isoDate, deltaDays) {
  const ms = Date.parse(`${isoDate}T12:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function isValidCalendarDate(year, month, day) {
  if (year < 2018 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return '';
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : '';
}

function parseKoreanTimeFromLine(line = '') {
  const s = String(line || '');
  const hhmm = s.match(/(?:^|\s)([01]?\d|2[0-3]):([0-5]\d)(?=\s|$|[~시])/);
  if (hhmm) {
    return `${String(Number(hhmm[1])).padStart(2, '0')}:${hhmm[2]}`;
  }
  const ko = s.match(/(오전|오후|새벽|아침|낮|저녁|밤)?\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|반)?/);
  if (!ko) return null;
  const meridiem = ko[1] || '';
  let hour = Number(ko[2]);
  const minute = ko[3] ? Number(ko[3]) : (/시\s*반/.test(ko[0]) ? 30 : 0);
  if (!Number.isInteger(hour) || hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
  if ((meridiem === '오후' || meridiem === '저녁' || meridiem === '밤') && hour >= 1 && hour <= 11) {
    hour += 12;
  } else if ((meridiem === '오전' || meridiem === '새벽' || meridiem === '아침') && hour === 12) {
    hour = 0;
  } else if (!meridiem && hour >= 1 && hour <= 11) {
    return null;
  }
  if (hour === 24) hour = 0;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function parseWeekdayScheduleItemsFromPost(post = {}, baseDate = '') {
  const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(baseDate) ? baseDate : kstDateStr();
  const anchorMs = Date.parse(`${anchor}T12:00:00Z`);
  const anchorWd = Number.isFinite(anchorMs) ? new Date(anchorMs).getUTCDay() : 0;
  const body = String(post.body || post.text || '').trim();
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = [];
  let lastDate = anchor;

  for (const line of lines) {
    const wd = line.match(/^(?:[\[【]?\s*([월화수목금토일])(?:요일)?\s*[\]】]?)\s*[·:-]?\s*(.+)$/);
    if (!wd) continue;
    const targetWd = WEEKDAYS.indexOf(wd[1]);
    if (targetWd < 0) continue;
    let diff = (targetWd - anchorWd + 7) % 7;
    let date = addKstDays(anchor, diff);
    if (date < lastDate && diff < 7) {
      date = addKstDays(date, 7);
    }
    lastDate = date;
    const text = wd[2].trim();
    const isOff = /(?:휴방|쉬어가|방송\s*없음|휴식)/.test(text);
    const isTentative = /미정|미확정|예정|유동|상황\s*보고|할\s*수도/.test(text);
    let time = isOff ? null : parseKoreanTimeFromLine(text);
    if (!isOff && !time) {
      // Bare evening hour like "월 7시 저챗"
      const bare = text.match(/(?:^|\s)(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|반)?/);
      if (bare) {
        let h = Number(bare[1]);
        const min = bare[2] ? Number(bare[2]) : (/시\s*반/.test(bare[0]) ? 30 : 0);
        if (h >= 1 && h <= 11) h += 12;
        if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
          time = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
        }
      }
    }
    const cleanTitle = text
      .replace(/(?:오전|오후|새벽|아침|낮|저녁|밤)?\s*\d{1,2}\s*시(?:\s*\d{1,2}\s*분|반)?/g, ' ')
      .replace(/\(\s*(?:미정|미확정|유동|예정)\s*\)/g, ' ')
      .replace(/^[\s·:-]+|[\s·:-]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140) || (isOff ? '휴방' : (post.title || '공지 일정'));
    out.push({
      date,
      kind: isOff ? 'off' : 'broadcast',
      status: isTentative ? 'tentative' : 'confirmed',
      time,
      title: isOff && !/휴방/.test(cleanTitle) ? `휴방 (${cleanTitle})` : cleanTitle,
      excerpt: line.slice(0, 200),
    });
  }
  return out;
}

export function extractCafeScheduleCandidatesFromPost(post = {}) {
  const body = String(post.body || post.text || '').trim();
  const title = String(post.title || '').trim();
  const baseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(post.publishedDate || ''))
    ? String(post.publishedDate)
    : kstDateStr();
  const baseYear = Number(baseDate.slice(0, 4));
  const baseMonth = Number(baseDate.slice(5, 7));

  const lines = [title, ...body.split(/\r?\n/)].map((l) => l.trim()).filter(Boolean);
  const candidates = [];
  const seen = new Set();

  const pushCandidate = ({ date, kind, status, time, cleanTitle, excerpt }) => {
    const candidateKey = `${date}|${kind}|${cleanTitle}`;
    if (seen.has(candidateKey)) return;
    seen.add(candidateKey);
    candidates.push({
      candidateId: `cafe-${date}-${candidates.length + 1}`,
      date,
      kind,
      status,
      time,
      startAt: kind !== 'off' && time ? `${date}T${time}:00+09:00` : null,
      title: cleanTitle,
      sourceUrl: String(post.url || ''),
      sourceTitle: title,
      sourceAuthor: String(post.author || ''),
      excerpt: String(excerpt || '').slice(0, 200),
      approvalStatus: 'PENDING',
    });
  };

  for (const line of lines) {
    let date = '';
    const fullIso = line.match(/(20\d{2})[./-](\d{1,2})[./-](\d{1,2})/);
    if (fullIso) {
      date = isValidCalendarDate(Number(fullIso[1]), Number(fullIso[2]), Number(fullIso[3]));
    } else {
      const mdMatch = line.match(/(?:^|[^\d])(0?[1-9]|1[0-2])\s*(?:월\s*|\/|\.)\s*(0?[1-9]|[12]\d|3[01])\s*일?(?=$|[^\d])/);
      if (mdMatch) {
        const mo = Number(mdMatch[1]);
        const da = Number(mdMatch[2]);
        const yr = mo < baseMonth - 6 ? baseYear + 1 : baseYear;
        date = isValidCalendarDate(yr, mo, da);
      } else if (/(?:^|\s)오늘(?:\s|$|은|는)/.test(line)) {
        date = baseDate;
      } else if (/(?:^|\s)내일(?:\s|$|은|는)/.test(line)) {
        date = addKstDays(baseDate, 1);
      } else if (/(?:^|\s)모레(?:\s|$|은|는)/.test(line)) {
        date = addKstDays(baseDate, 2);
      }
    }
    if (!date) continue;

    const isOff = /휴방|쉬어갑니다|쉬고|방송\s*없음|휴식/.test(line);
    const isTentative = /미정|아마|예정|유동|상황\s*보고|할\s*수도|가능성|확정\s*X/i.test(line);
    const time = isOff ? null : parseKoreanTimeFromLine(line);
    const cleanTitle = line
      .replace(/(20\d{2}[./-])?\d{1,2}[./월]\s*\d{1,2}일?(?:\s*\([월화수목금토일]\))?/g, '')
      .replace(/^(?:오늘|내일|모레)[은는]?\s*/, '')
      .trim()
      .slice(0, 140) || (isOff ? '휴방' : (title || '공지 일정'));

    pushCandidate({
      date,
      kind: isOff ? 'off' : 'broadcast',
      status: isTentative ? 'tentative' : 'confirmed',
      time,
      cleanTitle: isOff && !/휴방/.test(cleanTitle) ? `휴방 (${cleanTitle})` : cleanTitle,
      excerpt: line,
    });
  }

  for (const w of parseWeekdayScheduleItemsFromPost(post, baseDate)) {
    pushCandidate({
      date: w.date,
      kind: w.kind,
      status: w.status,
      time: w.time,
      cleanTitle: w.title,
      excerpt: w.excerpt,
    });
  }

  return candidates;
}

function stripHtmlToPost(html = '', url = '') {
  const text = String(html || '');
  const ogTitle = text.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
    || text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    || '';
  const metaDesc = text.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
  const authorMatch = text.match(/class=["'][^"']*(?:nick_btn|nickname|writer)[^"']*["'][^>]*>([^<]+)</i)?.[1] || '';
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

  const dateMatch = text.match(/(20\d{2})\.(\d{2})\.(\d{2})\./);
  return {
    url,
    title: ogTitle.replace(/\s*:\s*네이버 카페.*$/, '').trim(),
    body: rawBody,
    publishedDate: dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : kstDateStr(),
    author: authorMatch.trim(),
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
        const author = (doc.querySelector('.nick_btn, .nickname, .writer')?.textContent || '').trim();
        const body = (doc.querySelector('.ArticleContentBox .se-main-container, .ArticleContentBox .ContentRenderer, .article_viewer')?.innerText || '').trim();
        const dateText = (doc.querySelector('.article_info .date, .date')?.textContent || '').trim();
        return { url: location.href, title, author, body, dateText };
      })()`,
      returnByValue: true,
    });
    const val = evalRes?.result?.value || {};
    const m = String(val.dateText || '').match(/(20\d{2})[./-](\d{1,2})[./-](\d{1,2})/);
    const publishedDate = m ? isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3])) : kstDateStr();
    return {
      url: val.url || articleUrl,
      title: String(val.title || '').trim(),
      author: String(val.author || '').trim(),
      body: String(val.body || '').trim(),
      publishedDate: publishedDate || kstDateStr(),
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
          return items;
        })()`,
        returnByValue: true,
      });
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

export async function getCafeWatchState(workspaceDir) {
  const { watchStatePath } = resolveCafeBrowserSessionPath(workspaceDir);
  if (!existsSync(watchStatePath)) {
    return {
      schema: 'cva-dayline.cafe-watch-state.v1',
      seenArticleIds: [],
      pendingCandidates: [],
      autoAppliedHistory: [],
      lastCheckedAt: null,
      lastStatus: 'idle',
      lastError: '',
      lastScannedArticles: 0,
    };
  }
  try {
    const parsed = JSON.parse(await readFile(watchStatePath, 'utf8'));
    return {
      schema: 'cva-dayline.cafe-watch-state.v1',
      seenArticleIds: Array.isArray(parsed.seenArticleIds) ? parsed.seenArticleIds : [],
      pendingCandidates: Array.isArray(parsed.pendingCandidates) ? parsed.pendingCandidates : [],
      autoAppliedHistory: Array.isArray(parsed.autoAppliedHistory) ? parsed.autoAppliedHistory : [],
      lastCheckedAt: parsed.lastCheckedAt || null,
      lastStatus: parsed.lastStatus || 'idle',
      lastError: parsed.lastError || '',
      lastScannedArticles: Number(parsed.lastScannedArticles || 0),
    };
  } catch {
    return {
      schema: 'cva-dayline.cafe-watch-state.v1',
      seenArticleIds: [],
      pendingCandidates: [],
      autoAppliedHistory: [],
      lastCheckedAt: null,
      lastStatus: 'idle',
      lastError: '',
      lastScannedArticles: 0,
    };
  }
}

async function writeCafeWatchState(workspaceDir, state) {
  const { paths, watchStatePath } = resolveCafeBrowserSessionPath(workspaceDir);
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(watchStatePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

export async function pollCafeNoticeBoard(workspaceDir, options = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
  const cafeCfg = wsCfg.cafe || {};
  const enabled = options.enabled === true || (options.enabled !== false && cafeCfg.enabled === true);
  if (!enabled) {
    return { ok: true, enabled: false, skipped: true, reason: 'cafe_integration_opt_in_disabled', pendingCandidates: [] };
  }

  const targetUrl = String(options.boardUrl || options.url || cafeCfg.noticeBoardUrl || '').trim();
  if (!targetUrl) {
    return { ok: true, enabled: true, skipped: true, reason: 'cafe_board_url_not_configured', pendingCandidates: [] };
  }

  let effectiveCdpPort = options.cdpPort ? Number(options.cdpPort) : null;
  if (!effectiveCdpPort) {
    const active = await getLocalCafeBrowserStatus(workspaceDir);
    if (active.active && active.cdpPort) effectiveCdpPort = active.cdpPort;
  }

  const state = await getCafeWatchState(workspaceDir);
  const seenSet = new Set(state.seenArticleIds || []);
  const fetchFn = options.fetchFn || globalThis.fetch;
  const authorFilter = String(options.author ?? cafeCfg.designatedAuthor ?? '').trim();
  const applyMode = options.applyMode || cafeCfg.applyMode || 'banner_confirm';
  const nowIso = new Date().toISOString();

  let discovered;
  try {
    discovered = await discoverCafeBoardArticles(targetUrl, {
      cdpPort: effectiveCdpPort,
      fetchFn,
      maxArticles: options.maxArticles || 8,
    });
  } catch (err) {
    const errCode = String(err?.message || 'CAFE_WATCH_FAILED');
    const nextState = { ...state, lastCheckedAt: nowIso, lastStatus: 'blocked', lastError: errCode };
    await writeCafeWatchState(workspaceDir, nextState);
    return {
      ok: false,
      enabled: true,
      blocked: errCode === 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE',
      reason: errCode,
      pendingCandidates: state.pendingCandidates || [],
    };
  }

  const newlyDiscovered = [];
  const extractedAll = [];
  for (const row of discovered) {
    if (!options.forceRescan && seenSet.has(row.articleId)) continue;
    if (authorFilter && row.author && row.author.trim() !== authorFilter) {
      seenSet.add(row.articleId);
      continue;
    }

    let post;
    try {
      if (effectiveCdpPort) {
        post = await readPostViaLocalCdp(row.url, effectiveCdpPort);
      } else {
        const res = await fetchFn(row.url, {
          headers: { 'Accept-Language': 'ko-KR,ko;q=0.9', 'User-Agent': 'CVA-Dayline/1.0' },
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) continue;
        const html = await res.text();
        if (/로그인 후 이용|정회원 이상|접근 권한이 없습니다/.test(html)) continue;
        post = stripHtmlToPost(html, row.url);
      }
    } catch {
      continue;
    }

    const author = post.author?.trim() || row.author?.trim() || '';
    // A later read may expose the author of a post that could not be verified yet.
    if (authorFilter && !author) continue;
    seenSet.add(row.articleId);
    if (authorFilter && author !== authorFilter) continue;
    post.author = author;
    newlyDiscovered.push({ articleId: row.articleId, url: post.url, title: post.title, author });
    const parsedCands = extractCafeScheduleCandidatesFromPost(post);
    // Also attach smart-schedule fallback if present and no candidate matched that date
    try {
      const parser = await loadSmartScheduleParser(options.rootDir);
      const smartCands = parser.parseSmartScheduleText(`${post.title || ''}\n${post.body || ''}`, {
        baseDate: post.publishedDate,
      });
      for (const sc of smartCands) {
        if (!parsedCands.some((c) => c.date === sc.date && c.kind === sc.kind && c.title === sc.title)) {
          parsedCands.push({
            candidateId: `cafe-${sc.date}-${parsedCands.length + 1}-${row.articleId.slice(-4)}`,
            date: sc.date,
            kind: sc.kind,
            status: sc.status,
            time: sc.time,
            startAt: sc.startAt,
            title: sc.title,
            sourceUrl: post.url || row.url,
            sourceTitle: post.title || row.title || '',
            sourceAuthor: post.author || row.author || '',
            excerpt: sc.sourceText,
            approvalStatus: 'PENDING',
          });
        }
      }
    } catch {}

    for (const c of parsedCands) {
      c.candidateId = `${c.candidateId}-${String(row.articleId).replace(/[^a-zA-Z0-9_-]/g, '').slice(-8) || 'post'}`;
      extractedAll.push(c);
    }
  }

  let pendingCandidates = [...(state.pendingCandidates || [])];
  const autoAppliedHistory = [...(state.autoAppliedHistory || [])];
  let autoAppliedCount = 0;

  if (extractedAll.length) {
    if (applyMode === 'auto_apply') {
      const engine = await loadSharedEngine(options.rootDir);
      const store = await openDaylineStore(workspaceDir, { rootDir: options.rootDir });
      try {
        const ov = await engine.studioApi.getStudioOverview(store.DB, new URLSearchParams(), {
          streamerName: wsCfg?.streamer?.name || 'Creator',
        });
        const existingEvents = (ov.scheduleState?.published || ov.scheduleState?.draft)?.events || [];
        for (const c of extractedAll) {
          const conflict = existingEvents.find((ev) => ev.date === c.date);
          if (conflict) {
            if (!pendingCandidates.some((p) => p.date === c.date && p.title === c.title)) {
              pendingCandidates.push(c);
            }
            continue;
          }
          const applied = await engine.studioApi.upsertSchedulePlanOp(
            store.DB,
            {
              date: c.date,
              kind: c.kind,
              status: c.status,
              startAt: c.startAt,
              title: c.title,
              details: c.excerpt || '',
              publish: true,
            },
            { streamerName: wsCfg?.streamer?.name || 'Creator', editorEmail: 'cafe-auto-watch' },
          );
          c.approvalStatus = 'APPLIED';
          c.appliedEventId = applied.event?.id || null;
          existingEvents.push({ date: c.date, kind: c.kind, status: c.status, title: c.title });
          autoAppliedCount += 1;
          autoAppliedHistory.unshift({ at: nowIso, date: c.date, title: c.title, sourceTitle: c.sourceTitle });
        }
      } finally {
        store.close();
      }
      if (autoAppliedCount > 0) {
        await refreshWorkspaceSeedSnapshot(workspaceDir, { rootDir: options.rootDir }).catch(() => {});
      }
    } else {
      for (const c of extractedAll) {
        if (!pendingCandidates.some((p) => p.date === c.date && p.title === c.title && p.kind === c.kind)) {
          pendingCandidates.push(c);
        }
      }
    }
  }

  const nextState = {
    schema: 'cva-dayline.cafe-watch-state.v1',
    seenArticleIds: [...seenSet].slice(-250),
    pendingCandidates: pendingCandidates.slice(-40),
    autoAppliedHistory: autoAppliedHistory.slice(0, 40),
    lastCheckedAt: nowIso,
    lastStatus: 'ok',
    lastError: '',
    lastScannedArticles: newlyDiscovered.length,
  };
  await writeCafeWatchState(workspaceDir, nextState);

  // Also refresh legacy cafe-schedule-candidates.json so cafe-apply works uniformly.
  if (nextState.pendingCandidates.length) {
    const candidatesPath = join(paths.stateDir, 'cafe-schedule-candidates.json');
    await writeFile(candidatesPath, JSON.stringify({
      schema: 'cva-dayline.cafe-candidates.v1',
      scannedAt: nowIso,
      sourceUrl: targetUrl,
      candidates: nextState.pendingCandidates,
    }, null, 2) + '\n', 'utf8');
  }

  return {
    ok: true,
    enabled: true,
    scannedArticles: newlyDiscovered.length,
    newCandidates: extractedAll.length,
    autoAppliedCount,
    pendingCount: nextState.pendingCandidates.length,
    pendingCandidates: nextState.pendingCandidates,
    lastCheckedAt: nowIso,
  };
}

export async function dismissCafePendingCandidates(workspaceDir, candidateIds = []) {
  const cleanSet = new Set((Array.isArray(candidateIds) ? candidateIds : []).map((x) => String(x || '').trim()).filter(Boolean));
  const state = await getCafeWatchState(workspaceDir);
  const nextPending = cleanSet.has('__ALL__')
    ? []
    : (state.pendingCandidates || []).filter((c) => !cleanSet.has(String(c.candidateId)));
  const nextState = { ...state, pendingCandidates: nextPending };
  await writeCafeWatchState(workspaceDir, nextState);

  const paths = resolveWorkspacePaths(workspaceDir);
  const candidatesPath = join(paths.stateDir, 'cafe-schedule-candidates.json');
  if (existsSync(candidatesPath)) {
    try {
      const doc = JSON.parse(await readFile(candidatesPath, 'utf8'));
      const list = Array.isArray(doc) ? doc : (doc.candidates || []);
      const filtered = cleanSet.has('__ALL__')
        ? []
        : list.map((c) => (cleanSet.has(String(c.candidateId)) ? { ...c, approvalStatus: 'DISMISSED' } : c));
      await writeFile(candidatesPath, JSON.stringify(Array.isArray(doc) ? filtered : { ...doc, candidates: filtered }, null, 2) + '\n', 'utf8');
    } catch {}
  }
  return { ok: true, pendingCount: nextPending.length, pendingCandidates: nextPending };
}

export async function scanCafeNotices(workspaceDir, options = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
  const cafeCfg = wsCfg.cafe || {};
  const enabled = options.enabled === true || (options.enabled !== false && cafeCfg.enabled === true);
  if (!enabled) {
    return {
      ok: true,
      enabled: false,
      skipped: true,
      reason: 'cafe_integration_opt_in_disabled',
      candidates: [],
    };
  }

  const targetUrl = String(options.articleUrl || options.url || cafeCfg.noticeBoardUrl || '').trim();
  if (!targetUrl) {
    throw new Error('CAFE_URL_REQUIRED');
  }
  if (!NAVER_CAFE_ARTICLE_URL_RE.test(targetUrl) && !NAVER_CAFE_BOARD_URL_RE.test(targetUrl)) {
    throw new Error('INVALID_NAVER_CAFE_URL');
  }

  if (!NAVER_CAFE_ARTICLE_URL_RE.test(targetUrl) && NAVER_CAFE_BOARD_URL_RE.test(targetUrl)) {
    const watchRes = await pollCafeNoticeBoard(workspaceDir, {
      ...options,
      enabled: true,
      boardUrl: targetUrl,
      forceRescan: options.forceRescan !== false,
    });
    return {
      ok: watchRes.ok,
      enabled: true,
      boardMode: true,
      blocked: Boolean(watchRes.blocked),
      reason: watchRes.reason || '',
      count: (watchRes.pendingCandidates || []).length,
      candidates: watchRes.pendingCandidates || [],
    };
  }

  let effectiveCdpPort = options.cdpPort ? Number(options.cdpPort) : null;
  if (!effectiveCdpPort) {
    const activeSession = await getLocalCafeBrowserStatus(workspaceDir);
    if (activeSession.active && activeSession.cdpPort) {
      effectiveCdpPort = activeSession.cdpPort;
    }
  }

  let post;
  if (effectiveCdpPort) {
    post = await readPostViaLocalCdp(targetUrl, effectiveCdpPort);
  } else {
    const fetchFn = options.fetchFn || globalThis.fetch;
    const res = await fetchFn(targetUrl, {
      headers: {
        'Accept-Language': 'ko-KR,ko;q=0.9',
        'User-Agent': 'CVA-Dayline/1.0',
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        enabled: true,
        blocked: true,
        status: res.status,
        reason: res.status === 401 || res.status === 403
          ? 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE'
          : `CAFE_HTTP_${res.status}`,
        candidates: [],
      };
    }
    const html = await res.text();
    if (/로그인 후 이용|정회원 이상|접근 권한이 없습니다/.test(html)) {
      return {
        ok: false,
        enabled: true,
        blocked: true,
        reason: 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE',
        candidates: [],
      };
    }
    post = stripHtmlToPost(html, targetUrl);
  }

  const authorFilter = String(options.author ?? cafeCfg.designatedAuthor ?? '').trim();
  if (authorFilter && post.author?.trim() !== authorFilter) {
    return {
      ok: true,
      enabled: true,
      post,
      filteredByAuthor: authorFilter,
      candidates: [],
    };
  }

  const extracted = extractCafeScheduleCandidatesFromPost(post);
  const candidatesPath = join(paths.stateDir, 'cafe-schedule-candidates.json');
  await mkdir(dirname(candidatesPath), { recursive: true });
  const payload = {
    schema: 'cva-dayline.cafe-candidates.v1',
    scannedAt: new Date().toISOString(),
    sourceUrl: targetUrl,
    post: { url: post.url, title: post.title, author: post.author, publishedDate: post.publishedDate },
    candidates: extracted,
  };
  await writeFile(candidatesPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  const watchState = await getCafeWatchState(workspaceDir);
  await writeCafeWatchState(workspaceDir, {
    ...watchState,
    pendingCandidates: extracted,
    lastCheckedAt: new Date().toISOString(),
    lastStatus: 'ok',
    lastError: '',
    lastScannedArticles: 1,
  });

  return {
    ok: true,
    enabled: true,
    candidatesPath,
    count: extracted.length,
    ...payload,
  };
}

export async function applyApprovedCafeCandidates(workspaceDir, {
  confirmApproved = false,
  candidateIds = [],
  inputPath = '',
  publish = true,
  rootDir = undefined,
} = {}) {
  if (confirmApproved !== true) {
    throw new Error('CAFE_MANAGER_CONFIRMATION_REQUIRED');
  }
  const paths = resolveWorkspacePaths(workspaceDir);
  const watchState = await getCafeWatchState(workspaceDir);
  const candidatesPath = inputPath ? String(inputPath) : join(paths.stateDir, 'cafe-schedule-candidates.json');

  let doc = null;
  let rawList = [];
  if (existsSync(candidatesPath)) {
    doc = JSON.parse(await readFile(candidatesPath, 'utf8'));
    rawList = Array.isArray(doc) ? doc : (doc.candidates || []);
  }
  if (!rawList.length && Array.isArray(watchState.pendingCandidates) && watchState.pendingCandidates.length) {
    rawList = [...watchState.pendingCandidates];
    doc = { schema: 'cva-dayline.cafe-candidates.v1', candidates: rawList };
  }
  if (!rawList.length) {
    throw new Error('CAFE_CANDIDATES_FILE_NOT_FOUND');
  }

  const cleanIds = (Array.isArray(candidateIds) ? candidateIds : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  if (!cleanIds.length) {
    throw new Error('CAFE_CANDIDATES_REQUIRED');
  }
  const wanted = new Set(cleanIds);
  const selected = rawList.filter((c) => Boolean(c?.candidateId) && wanted.has(String(c.candidateId)) && c.approvalStatus !== 'APPLIED');
  if (!selected.length) {
    return { ok: true, appliedCount: 0, results: [] };
  }

  const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
  const engine = await loadSharedEngine(rootDir);
  const store = await openDaylineStore(workspaceDir, { rootDir });
  const applied = [];
  try {
    for (const c of selected) {
      const res = await engine.studioApi.upsertSchedulePlanOp(
        store.DB,
        {
          date: c.date,
          kind: c.kind,
          status: c.status,
          startAt: c.startAt,
          title: c.title,
          details: c.excerpt || '',
          publish,
        },
        { streamerName: wsCfg?.streamer?.name || 'Creator', editorEmail: 'cafe-confirm' },
      );
      c.approvalStatus = 'APPLIED';
      c.appliedEventId = res.event?.id || null;
      applied.push(res.event);
    }
    await mkdir(dirname(candidatesPath), { recursive: true });
    await writeFile(candidatesPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    await writeCafeWatchState(workspaceDir, {
      ...watchState,
      pendingCandidates: (watchState.pendingCandidates || []).filter((p) => !wanted.has(String(p.candidateId))),
    });
  } finally {
    store.close();
  }
  await refreshWorkspaceSeedSnapshot(workspaceDir, { rootDir }).catch(() => {});
  return { ok: true, appliedCount: applied.length, events: applied };
}
