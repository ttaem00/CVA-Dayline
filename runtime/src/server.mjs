import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { loadSharedEngine } from './deps.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt']);
const MAX_STATIC_CACHE = 128;

function computeWeakEtag(buf) {
  const digest = createHash('sha1').update(buf).digest('base64url').slice(0, 16);
  return `W/"${buf.length}-${digest}"`;
}

function matchesIfNoneMatch(req, etag) {
  if (!req || !etag) return false;
  const raw = String(req.headers?.['if-none-match'] || '').trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return raw.split(',').some((part) => {
    const t = part.trim();
    return t === etag || t.replace(/^W\//, '') === bare;
  });
}

const MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
});

const HEAD_BOOT_CSP_HASH = "'sha256-r6BzimCOyixOkQ4lp6f+ypyBu8aPtr40K4S5074b08A='";

export const LOCAL_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Content-Security-Policy': `default-src 'self'; script-src 'self' ${HEAD_BOOT_CSP_HASH}; style-src 'self'; img-src 'self' https://i.ytimg.com https://i1.ytimg.com https://i2.ytimg.com https://i3.ytimg.com https://i4.ytimg.com https://nng-phinf.pstatic.net https://video-phinf.pstatic.net data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
});

export function isAllowedLoopbackHost(hostHeader, boundPort = null) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  const match = raw.match(/^(\[::1\]|127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/);
  if (!match) return false;
  if (match[2] && boundPort && Number(match[2]) !== Number(boundPort)) {
    return false;
  }
  return true;
}

export function isUnsafeStaticPathname(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(pathname || ''));
  } catch {
    return true;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) {
    return true;
  }
  const segments = decoded.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return true;
    if (seg.startsWith('.')) return true;
  }
  const lower = decoded.toLowerCase();
  if (
    lower.endsWith('.sqlite') ||
    lower.endsWith('.sqlite3') ||
    lower.endsWith('.db') ||
    lower.endsWith('.key') ||
    lower.endsWith('.pem') ||
    lower.startsWith('/state/') ||
    lower === '/state'
  ) {
    return true;
  }
  return false;
}

function sendJson(res, status, payload, extraHeaders = {}, req = null) {
  const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const rawBuf = Buffer.from(rawBody, 'utf8');
  const etag = status === 200 && req ? (extraHeaders.ETag || computeWeakEtag(rawBuf)) : null;
  if (etag && matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, {
      ...LOCAL_SECURITY_HEADERS,
      'Cache-Control': 'no-store',
      ...extraHeaders,
      ETag: etag,
    });
    return res.end();
  }
  const acceptGzip = /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
  if (acceptGzip && rawBuf.length >= 1024) {
    const gz = gzipSync(rawBuf, { level: 6 });
    res.writeHead(status, {
      ...LOCAL_SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Content-Length': String(gz.length),
      ...(etag ? { ETag: etag } : {}),
      ...extraHeaders,
    });
    return req?.method === 'HEAD' ? res.end() : res.end(gz);
  }
  res.writeHead(status, {
    ...LOCAL_SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(rawBuf.length),
    ...(etag ? { ETag: etag } : {}),
    ...extraHeaders,
  });
  return req?.method === 'HEAD' ? res.end() : res.end(rawBuf);
}

async function resolveStaticFile(webDirReal, channelPackDirReal, pathname) {
  const cleanPath = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
  const rel = cleanPath.replace(/^\/+/, '');
  const roots = rel.startsWith('channel-pack/')
    ? [
        { baseReal: channelPackDirReal, rel: rel.slice('channel-pack/'.length) },
        { baseReal: webDirReal, rel },
      ]
    : [{ baseReal: webDirReal, rel }];

  for (const entry of roots) {
    if (!entry.baseReal) continue;
    const candidate = resolve(entry.baseReal, entry.rel);
    if (!candidate.startsWith(entry.baseReal)) continue;
    if (!existsSync(candidate)) continue;
    const st = await stat(candidate);
    const resolvedFile = st.isDirectory() ? join(candidate, 'index.html') : candidate;
    if (!existsSync(resolvedFile)) continue;
    const fileReal = await realpath(resolvedFile);
    if (fileReal !== entry.baseReal && !fileReal.startsWith(entry.baseReal + (process.platform === 'win32' ? '\\' : '/'))) {
      continue;
    }
    return fileReal;
  }
  return null;
}

export async function startDaylineServer({
  workspace,
  host = '127.0.0.1',
  port = 18791,
  rootDir = undefined,
} = {}) {
  const paths = resolveWorkspacePaths(workspace);
  const engine = await loadSharedEngine(rootDir);
  const store = await openDaylineStore(workspace, { rootDir });
  const webDirReal = existsSync(paths.webDir) ? await realpath(paths.webDir) : null;
  const channelPackDirReal = existsSync(paths.channelPackDir) ? await realpath(paths.channelPackDir) : null;

  async function loadChannelPack() {
    const packFiles = [
      join(paths.channelPackDir, 'streamer.config.json'),
      join(paths.channelPackDir, 'taxonomy.json'),
      join(paths.channelPackDir, 'curation-overrides.json'),
    ];
    if (packFiles.every((p) => existsSync(p))) {
      const [streamer, taxonomy, curation] = await Promise.all(
        packFiles.map(async (p) => JSON.parse(await readFile(p, 'utf8'))),
      );
      const scoringPath = join(paths.channelPackDir, 'scoring-profile.json');
      const scoringProfile = existsSync(scoringPath)
        ? JSON.parse(await readFile(scoringPath, 'utf8'))
        : null;
      return engine.channelPackLib.normalizeChannelPack({
        schemaVersion: 1,
        streamer,
        taxonomy,
        curation,
        ...(scoringProfile ? { scoringProfile } : {}),
      });
    }
    return null;
  }

  let boundPort = port;
  const responseCache = new Map();
  const staticCache = new Map();
  const readRevision = async () => {
    try {
      return await engine.discoveryStore.computeCorpusRevision(store.DB);
    } catch {
      return String(Date.now());
    }
  };
  const sendCachedJson = (res, req, rev, cacheKey, serializedOrPayload, extraHeaders = {}) => {
    const rawStr = typeof serializedOrPayload === 'string' ? serializedOrPayload : JSON.stringify(serializedOrPayload);
    if (rev) {
      if (responseCache.size > 64) responseCache.clear();
      responseCache.set(`${rev}:${cacheKey}`, rawStr);
    }
    return sendJson(res, 200, rawStr, { 'X-Dayline-Cache': 'MISS', ...extraHeaders }, req);
  };
  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
        return sendJson(res, 403, { error: 'FORBIDDEN_HOST' }, {}, req);
      }
      if (!['GET', 'HEAD'].includes(req.method || '')) {
        return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' }, req);
      }

      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      if (isUnsafeStaticPathname(url.pathname)) {
        return sendJson(res, 403, { error: 'FORBIDDEN_PATH' }, {}, req);
      }

      if (url.pathname === '/api/health') {
        const daemonState = await store.getDaemonState();
        return sendJson(res, 200, { ok: true, mode: 'local-api', daemonState }, {}, req);
      }
      if (url.pathname === '/api/period') {
        const rev = await readRevision();
        const cacheKey = `${url.pathname}${url.search}`;
        const hit = responseCache.get(`${rev}:${cacheKey}`);
        const pubHeaders = { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400', 'X-Corpus-Revision': rev };
        if (hit !== undefined) {
          return sendJson(res, 200, hit, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
        }
        const rawReq = url.searchParams.get('raw') === '1';
        if (rawReq) url.searchParams.delete('raw');
        const channelPack = await loadChannelPack();
        const payload = await engine.periodApi.publicPeriod(
          store.DB,
          url.searchParams,
          Date.now(),
          null,
          channelPack ? { channelPack } : {},
        );
        const wirePayload = rawReq ? payload : engine.periodApi.compactPeriodPayload(payload);
        return sendCachedJson(res, req, rev, cacheKey, wirePayload, pubHeaders);
      }
      if (url.pathname === '/api/archive/month') {
        const rev = await readRevision();
        const cacheKey = `${url.pathname}${url.search}`;
        const hit = responseCache.get(`${rev}:${cacheKey}`);
        const pubHeaders = { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400', 'X-Corpus-Revision': rev };
        if (hit !== undefined) {
          return sendJson(res, 200, hit, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
        }
        const channelPack = await loadChannelPack();
        const payload = await engine.archiveApi.publicArchiveMonth(
          store.DB,
          url.searchParams,
          channelPack ? { channelPack } : {},
        );
        return sendCachedJson(res, req, rev, cacheKey, payload, pubHeaders);
      }
      if (url.pathname === '/api/archive') {
        const rev = await readRevision();
        const cacheKey = `${url.pathname}${url.search}`;
        const hit = responseCache.get(`${rev}:${cacheKey}`);
        const pubHeaders = { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400', 'X-Corpus-Revision': rev };
        if (hit !== undefined) {
          return sendJson(res, 200, hit, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
        }
        const channelPack = await loadChannelPack();
        const payload = await engine.archiveApi.publicArchive(
          store.DB,
          url.searchParams,
          Date.now(),
          channelPack ? { channelPack } : {},
        );
        return sendCachedJson(res, req, rev, cacheKey, payload, pubHeaders);
      }
      if (url.pathname === '/api/archive/videos') {
        const payload = await engine.archiveApi.publicArchiveVideos(store.DB, url.searchParams);
        return sendJson(res, 200, payload, {}, req);
      }
      if (url.pathname === '/api/archive/summaries') {
        const payload = await engine.archiveApi.publicArchiveSummaries(store.DB, url.searchParams);
        return sendJson(res, 200, payload, {}, req);
      }
      if (url.pathname === '/api/schedule') {
        const rev = await readRevision();
        const hit = responseCache.get(`${rev}:/api/schedule`);
        if (hit !== undefined) {
          return sendJson(res, 200, hit, { 'X-Dayline-Cache': 'HIT', 'X-Corpus-Revision': rev }, req);
        }
        const row = await store.DB.prepare(
          'SELECT published_version, published_json, published_at FROM schedule_state WHERE id = 1'
        ).first();
        return sendCachedJson(res, req, rev, '/api/schedule', {
          schedule: row?.published_json ? JSON.parse(row.published_json) : null,
          version: row?.published_version || 0,
          publishedAt: row?.published_at || null,
        }, { 'X-Corpus-Revision': rev });
      }
      if (url.pathname === '/api/records') {
        const month = url.searchParams.get('month') || '';
        if (!/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month)) {
          return sendJson(res, 400, { error: 'INVALID_MONTH' });
        }
        const rev = await readRevision();
        const recCacheKey = `/api/records?month=${month}`;
        const hit = responseCache.get(`${rev}:${recCacheKey}`);
        const pubHeaders = { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400', 'X-Corpus-Revision': rev };
        if (hit !== undefined) {
          return sendJson(res, 200, hit, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
        }
        const isGreetingOrEmpty = (t) => {
          const s = String(t || '').trim();
          return !s || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|ㅎㅇ|하이|안녕(?:하세요|하세기|하세욤)?|안뇽|방제\s*미정|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(s);
        };
        const isRealTitle = (t) => {
          const s = String(t || '').trim();
          return Boolean(s && !/^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보)$/.test(s));
        };
        let results;
        try {
          ({ results } = await store.DB.prepare(`
            SELECT source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
                   title, category, visual_json AS visualJson, details_json AS detailsJson, updated_at AS updatedAt,
                   (SELECT dc.display_title FROM dayline_curations dc WHERE dc.withdrawn = 0 AND dc.broadcast_key IN ('chzzk:' || broadcast_records.record_id, 'record:' || broadcast_records.source || ':' || broadcast_records.record_id, COALESCE(json_extract(broadcast_records.details_json, '$.broadcastId'), '')) ORDER BY dc.manager_locked DESC, (CASE WHEN dc.curation_source IN ('manager','llm_blind','hybrid') THEN 1 ELSE 0 END) DESC, dc.updated_at DESC LIMIT 1) AS curatedTitle,
                   (SELECT av.title FROM dayline_archive_videos av WHERE av.platform = 'chzzk' AND av.video_id = broadcast_records.record_id AND COALESCE(av.playback_status, '') <> 'withdrawn' LIMIT 1) AS vodTitle,
                   (SELECT da.title FROM dayline_activity_memberships am JOIN dayline_activities da ON da.activity_id = am.activity_id WHERE da.withdrawn = 0 AND am.participation_role = 'actual_participation' AND da.activity_type IN ('server','tournament') AND am.broadcast_key IN ('chzzk:' || broadcast_records.record_id, 'record:' || broadcast_records.source || ':' || broadcast_records.record_id, COALESCE(json_extract(broadcast_records.details_json, '$.broadcastId'), '')) ORDER BY CASE da.activity_type WHEN 'server' THEN 0 ELSE 1 END, am.is_actual_participation DESC, da.updated_at DESC LIMIT 1) AS activityTitle,
                   (SELECT da.activity_type FROM dayline_activity_memberships am JOIN dayline_activities da ON da.activity_id = am.activity_id WHERE da.withdrawn = 0 AND am.participation_role = 'actual_participation' AND da.activity_type IN ('server','tournament') AND am.broadcast_key IN ('chzzk:' || broadcast_records.record_id, 'record:' || broadcast_records.source || ':' || broadcast_records.record_id, COALESCE(json_extract(broadcast_records.details_json, '$.broadcastId'), '')) ORDER BY CASE da.activity_type WHEN 'server' THEN 0 ELSE 1 END, am.is_actual_participation DESC, da.updated_at DESC LIMIT 1) AS activityType
            FROM broadcast_records WHERE local_date LIKE ? AND ended_ms <= ?
            ORDER BY start_at ASC LIMIT 2000
          `).bind(month + '-%', Date.now()).all());
        } catch {
          ({ results } = await store.DB.prepare(`
            SELECT source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
                   title, category, visual_json AS visualJson, details_json AS detailsJson, updated_at AS updatedAt
            FROM broadcast_records WHERE local_date LIKE ? AND ended_ms <= ?
            ORDER BY start_at ASC LIMIT 2000
          `).bind(month + '-%', Date.now()).all());
        }
        const records = (results || []).map(({ visualJson, detailsJson, curatedTitle, vodTitle, activityTitle, activityType, ...r }) => {
          const cTitle = isRealTitle(curatedTitle) ? String(curatedTitle).trim() : '';
          const vTitle = isRealTitle(vodTitle) ? String(vodTitle).trim() : '';
          const aTitle = typeof activityTitle === 'string' && activityTitle.trim() ? activityTitle.trim() : '';
          const aType = typeof activityType === 'string' && activityType.trim() ? activityType.trim() : '';
          const rawTitle = r.title;
          let resolvedTitle = rawTitle;
          if (cTitle && (cTitle !== rawTitle || isGreetingOrEmpty(rawTitle))) resolvedTitle = cTitle;
          else if (vTitle && isGreetingOrEmpty(rawTitle)) resolvedTitle = vTitle;
          else if (!isRealTitle(rawTitle) && (cTitle || vTitle)) resolvedTitle = cTitle || vTitle;
          return {
            ...r,
            ...JSON.parse(detailsJson || '{}'),
            visual: JSON.parse(visualJson || '{}'),
            title: resolvedTitle,
            ...(resolvedTitle !== rawTitle ? { rawTitle } : {}),
            ...(cTitle ? { displayTitle: cTitle } : {}),
            ...(aTitle ? { activityTitle: aTitle } : {}),
            ...(aType ? { activityType: aType } : {}),
          };
        });
        return sendCachedJson(res, req, rev, recCacheKey, { month, records }, pubHeaders);
      }
      if (url.pathname === '/api/game-artwork') {
        const { results } = await store.DB.prepare(
          'SELECT game_name AS name, image_id AS imageId FROM schedule_game_artwork ORDER BY game_key'
        ).all();
        const mergedMap = new Map();
        try {
          const contentHelpers = await import(pathToFileURL(join(engine.layout.viewerTemplateDir, 'content.js')).href);
          for (const row of results || []) {
            const key = contentHelpers.gameArtworkKey(row?.name || '');
            if (key && row?.imageId && !mergedMap.has(key)) mergedMap.set(key, { name: row.name, imageId: row.imageId });
          }
          const schedRow = await store.DB.prepare('SELECT published_json FROM schedule_state WHERE id = 1').first().catch(() => null);
          const sched = schedRow?.published_json ? JSON.parse(schedRow.published_json) : null;
          for (const ev of sched?.events || []) {
            if (!ev || ev.kind === 'off' || !ev.visual?.imageId || contentHelpers.isSharedArtwork(ev.visual.imageId)) continue;
            const name = contentHelpers.normalizeGameName(ev.gameName || ev.visual?.displayName || contentHelpers.extractNamedActivityPrefix(ev.title || ''));
            const key = name ? contentHelpers.gameArtworkKey(name) : '';
            if (key && !contentHelpers.sharedGameArtwork(name) && !mergedMap.has(key)) {
              mergedMap.set(key, { name, imageId: ev.visual.imageId });
            }
          }
          return sendJson(res, 200, { games: [...mergedMap.values()] });
        } catch {
          return sendJson(res, 200, { games: results || [] });
        }
      }
      if (url.pathname === '/api/observations') {
        const month = url.searchParams.get('month') || '';
        return sendJson(res, 200, { month, days: [], current: null });
      }

      if (['/period', '/timeline'].includes(url.pathname)) {
        res.writeHead(308, { ...LOCAL_SECURITY_HEADERS, Location: `${url.pathname}/${url.search}` });
        return res.end();
      }

      const filePath = await resolveStaticFile(webDirReal, channelPackDirReal, url.pathname);
      if (!filePath) {
        return sendJson(res, 404, { error: 'NOT_FOUND' });
      }
      const ext = extname(filePath).toLowerCase();
      const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
      const fileStat = await stat(filePath);
      let entry = staticCache.get(filePath);
      if (!entry || entry.mtimeMs !== fileStat.mtimeMs || entry.size !== fileStat.size) {
        const bytes = await readFile(filePath);
        const gz = bytes.length >= 1024 && COMPRESSIBLE_EXTS.has(ext) ? gzipSync(bytes, { level: 6 }) : null;
        const etag = `W/"${fileStat.size}-${Math.round(fileStat.mtimeMs)}"`;
        entry = { mtimeMs: fileStat.mtimeMs, size: fileStat.size, bytes, gz, etag };
        if (staticCache.size >= MAX_STATIC_CACHE) {
          staticCache.delete(staticCache.keys().next().value);
        }
        staticCache.set(filePath, entry);
      }
      const cacheControl = ext === '.html'
        ? 'no-cache'
        : (url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
      if (matchesIfNoneMatch(req, entry.etag)) {
        res.writeHead(304, {
          ...LOCAL_SECURITY_HEADERS,
          ETag: entry.etag,
          'Cache-Control': cacheControl,
        });
        return res.end();
      }
      const acceptGzip = /\bgzip\b/i.test(String(req.headers?.['accept-encoding'] || ''));
      const useGz = Boolean(acceptGzip && entry.gz);
      const bodyBuf = useGz ? entry.gz : entry.bytes;
      res.writeHead(200, {
        ...LOCAL_SECURITY_HEADERS,
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        ETag: entry.etag,
        'Content-Length': String(bodyBuf.length),
        ...(useGz ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(bodyBuf);
    } catch (error) {
      return sendJson(res, 500, { error: error?.message || 'INTERNAL_ERROR' });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolveListen();
    });
  });

  // Pre-warm in-memory responseCache for instant first browser load
  void (async () => {
    try {
      const rev = await readRevision();
      const channelPack = await loadChannelPack();
      const m12Params = new URLSearchParams({ months: '12' });
      const p12 = await engine.periodApi.publicPeriod(
        store.DB,
        m12Params,
        Date.now(),
        null,
        channelPack ? { channelPack } : {},
      );
      responseCache.set(`${rev}:/api/period?months=12`, JSON.stringify(engine.periodApi.compactPeriodPayload(p12)));
      const a30 = await engine.archiveApi.publicArchive(store.DB, new URLSearchParams({ limit: '30' }), Date.now(), channelPack ? { channelPack } : {});
      responseCache.set(`${rev}:/api/archive?limit=30`, JSON.stringify(a30));
    } catch {}
  })();

  return {
    host,
    port: boundPort,
    origin: `http://${host}:${boundPort}`,
    server,
    async close() {
      await new Promise((resClose) => server.close(() => resClose()));
      store.close();
    },
  };
}
