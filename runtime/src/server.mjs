import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { syncTaxonomyAndPackFiles } from './activity-extractor.mjs';
import {
  applyApprovedCafeCandidates,
  getLocalCafeBrowserStatus,
  openLocalCafeLoginBrowser,
  scanCafeNotices,
} from './cafe-notice-reader.mjs';
import { loadSharedEngine } from './deps.mjs';
import { refreshWorkspaceSeedSnapshot } from './export-static.mjs';
import { importWorkspaceImage, MAX_STUDIO_IMAGE_BYTES } from './image-store.mjs';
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
  '.ics': 'text/calendar; charset=utf-8',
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
  if (boundPort && Number(match[2] || 80) !== Number(boundPort)) {
    return false;
  }
  return true;
}

export function isLoopbackSocketAddress(addr = '') {
  const clean = String(addr || '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1';
}

export function isValidLoopbackOrigin(originHeader, boundPort = null) {
  const raw = String(originHeader || '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:') return false;
    return isAllowedLoopbackHost(u.host, boundPort);
  } catch {
    return false;
  }
}

function tokensMatch(expected, actual) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(actual || ''), 'utf8');
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

async function readRequestBuffer(req, maxBytes = 256_000) {
  const cl = Number(req.headers?.['content-length'] || 0);
  if (cl > maxBytes) throw Object.assign(new Error('BODY_TOO_LARGE'), { statusCode: 413 });
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw Object.assign(new Error('BODY_TOO_LARGE'), { statusCode: 413 });
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, maxBytes = 256_000) {
  const buf = await readRequestBuffer(req, maxBytes);
  return JSON.parse(buf.toString('utf8'));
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

async function resolveStaticFile(webDirReal, channelPackDirReal, pathname, { studioDirReal = null, viewerTemplateReal = null } = {}) {
  const cleanPath = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
  const rel = cleanPath.replace(/^\/+/, '');
  let roots;
  if (rel.startsWith('studio/assets/') || rel.startsWith('studio/images/')) {
    const assetRel = rel.slice('studio/'.length);
    roots = [
      ...(webDirReal ? [{ baseReal: webDirReal, rel: assetRel }] : []),
      ...(viewerTemplateReal ? [{ baseReal: viewerTemplateReal, rel: assetRel }] : []),
    ];
  } else if (rel.startsWith('studio/')) {
    roots = studioDirReal ? [{ baseReal: studioDirReal, rel: rel.slice('studio/'.length) }] : [];
  } else if (rel === 'studio.css' || rel === 'studio-curation-ui.js' || rel === 'collab-meet-core.js' || rel.startsWith('meet/')) {
    roots = [
      ...(webDirReal ? [{ baseReal: webDirReal, rel }] : []),
      ...(viewerTemplateReal ? [{ baseReal: viewerTemplateReal, rel }] : []),
    ];
  } else if (rel.startsWith('channel-pack/')) {
    roots = [
      { baseReal: channelPackDirReal, rel: rel.slice('channel-pack/'.length) },
      { baseReal: webDirReal, rel },
    ];
  } else {
    roots = [{ baseReal: webDirReal, rel }];
  }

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
  const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
  const webDirReal = existsSync(paths.webDir) ? await realpath(paths.webDir) : null;
  const channelPackDirReal = existsSync(paths.channelPackDir) ? await realpath(paths.channelPackDir) : null;
  const studioDirReal = engine.layout.studioDir && existsSync(engine.layout.studioDir) ? await realpath(engine.layout.studioDir) : null;
  const viewerTemplateReal = existsSync(engine.layout.viewerTemplateDir) ? await realpath(engine.layout.viewerTemplateDir) : null;
  const studioCsrfToken = randomBytes(32).toString('hex');
  const studioLoopbackOnly = isAllowedLoopbackHost(host);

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

      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      if (isUnsafeStaticPathname(url.pathname)) {
        return sendJson(res, 403, { error: 'FORBIDDEN_PATH' }, {}, req);
      }

      if (url.pathname.startsWith('/api/studio') || url.pathname === '/studio' || url.pathname.startsWith('/studio/')) {
        if (!studioLoopbackOnly || !isLoopbackSocketAddress(req.socket?.remoteAddress)) {
          return sendJson(res, 403, { error: 'STUDIO_LOOPBACK_ONLY' }, {}, req);
        }
        if (url.pathname === '/studio' && ['GET', 'HEAD'].includes(req.method || '')) {
          res.writeHead(308, { ...LOCAL_SECURITY_HEADERS, Location: `/studio/${url.search}` });
          return res.end();
        }
        if (url.pathname.startsWith('/api/studio')) {
          if (url.pathname === '/api/studio/session' && req.method === 'GET') {
            return sendJson(res, 200, {
              ok: true,
              mode: 'local-loopback',
              csrfToken: studioCsrfToken,
              streamerName: wsCfg?.streamer?.name || 'Creator',
              slug: wsCfg?.streamer?.slug || 'creator',
              publicBaseUrl: wsCfg?.pages?.publicBaseUrl || wsCfg?.publicBaseUrl || '',
            }, {}, req);
          }
          if (url.pathname === '/api/studio/overview' && req.method === 'GET') {
            const payload = await engine.studioApi.getStudioOverview(store.DB, url.searchParams, {
              streamerName: wsCfg?.streamer?.name || 'Creator',
            });
            return sendJson(res, 200, payload, {}, req);
          }
          if (url.pathname === '/api/studio/cafe-browser-status' && req.method === 'GET') {
            const status = await getLocalCafeBrowserStatus(workspace);
            return sendJson(res, 200, status, {}, req);
          }
          if (req.method !== 'POST') {
            return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' }, req);
          }
          const secFetch = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
          if (secFetch === 'cross-site' || secFetch === 'same-site') {
            return sendJson(res, 403, { error: 'FORBIDDEN_FETCH_SITE' }, {}, req);
          }
          if (!isValidLoopbackOrigin(req.headers.origin, boundPort)) {
            return sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN' }, {}, req);
          }
          if (!tokensMatch(studioCsrfToken, req.headers['x-dayline-studio-token'])) {
            return sendJson(res, 403, { error: 'INVALID_CSRF_TOKEN' }, {}, req);
          }

          const streamerName = wsCfg?.streamer?.name || 'Creator';
          const channelId = wsCfg?.streamer?.channelId || '';
          const invalidateAfterStudioWrite = async (refreshTax = false) => {
            responseCache.clear();
            staticCache.clear();
            if (refreshTax) {
              const { results: liveActs } = await store.DB.prepare(
                `SELECT activity_id, activity_type, source_ids_json FROM dayline_activities WHERE withdrawn = 0`,
              ).all().catch(() => ({ results: [] }));
              const buckets = { storyIds: [], collabIds: [], serverIds: [], tournamentIds: [], watchpartyIds: [] };
              for (const r of liveActs || []) {
                let sIds = [];
                try { sIds = JSON.parse(r.source_ids_json || '[]'); } catch {}
                if (sIds.includes('watchparty')) buckets.watchpartyIds.push(r.activity_id);
                else if (r.activity_type === 'event') buckets.storyIds.push(r.activity_id);
                else if (r.activity_type === 'collab') buckets.collabIds.push(r.activity_id);
                else if (r.activity_type === 'server') buckets.serverIds.push(r.activity_id);
                else if (r.activity_type === 'tournament') buckets.tournamentIds.push(r.activity_id);
              }
              await syncTaxonomyAndPackFiles(paths.root, { ...buckets, exclusiveBuckets: true, rootDir }).catch(() => {});
            }
            await refreshWorkspaceSeedSnapshot(workspace, { rootDir }).catch(() => {});
          };

          if (url.pathname === '/api/studio/images') {
            const rawBuf = await readRequestBuffer(req, MAX_STUDIO_IMAGE_BYTES);
            const upRes = await importWorkspaceImage(workspace, store.DB, rawBuf, {
              contentType: String(req.headers['content-type'] || ''),
            });
            return sendJson(res, 200, upRes, {}, req);
          }
          const body = await readJsonBody(req);
          if (url.pathname === '/api/studio/plan/upsert') {
            const out = await engine.studioApi.upsertSchedulePlanOp(store.DB, body, { streamerName, editorEmail: 'local-studio' });
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/plan/remove') {
            const out = await engine.studioApi.removeSchedulePlanOp(store.DB, body, { streamerName, editorEmail: 'local-studio' });
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/schedule/meta') {
            const out = await engine.studioApi.updateScheduleMetaOp(store.DB, body, { streamerName, editorEmail: 'local-studio' });
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/record/upsert') {
            const out = await engine.studioApi.upsertRecordStudioOp(store.DB, body);
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/record/delete') {
            const out = await engine.studioApi.deleteOrWithdrawRecordOp(store.DB, body);
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/curation/edit') {
            const out = await engine.studioApi.editBroadcastCurationOp(store.DB, body, { channelId });
            await invalidateAfterStudioWrite(Array.isArray(body?.activityIds));
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/activity/upsert') {
            const out = await engine.studioApi.upsertActivityGroupOp(store.DB, body, { channelId });
            await invalidateAfterStudioWrite(true);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/video/relink') {
            const out = await engine.studioApi.relinkVideoStudioOp(store.DB, body);
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/lock') {
            const out = await engine.studioApi.setLockOrWithdrawOp(store.DB, body);
            await invalidateAfterStudioWrite(body?.targetType === 'activity');
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/artwork') {
            const out = await engine.studioApi.setGameArtworkOp(store.DB, body);
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/cafe-browser-open') {
            const out = await openLocalCafeLoginBrowser(workspace, {
              url: body?.url || 'https://cafe.naver.com/',
            });
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/cafe-scan') {
            const out = await scanCafeNotices(workspace, {
              enabled: true,
              articleUrl: body?.articleUrl || '',
              cdpPort: body?.cdpPort || undefined,
              author: body?.author || undefined,
            });
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/cafe-apply') {
            const out = await applyApprovedCafeCandidates(workspace, {
              confirmApproved: Boolean(body?.confirmApproved),
              candidateIds: Array.isArray(body?.candidateIds) ? body.candidateIds : [],
              publish: body?.publish !== false,
              rootDir,
            });
            responseCache.clear();
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/collab-find') {
            const localFeed = await engine.publicScheduleFeed.buildPublicScheduleFeed(store.DB, {
              streamer: streamerName,
              slug: wsCfg?.streamer?.slug || 'creator',
              channelId,
              publicUrl: `http://127.0.0.1:${boundPort}/`,
            });
            const peers = Array.isArray(body?.peers) ? body.peers.slice(0, 8) : [];
            const peerFeeds = [];
            const errors = [];
            for (const p of peers) {
              try {
                peerFeeds.push(await engine.publicScheduleFeed.fetchRemoteScheduleFeed(p, { allowLoopback: true }));
              } catch (err) {
                errors.push({ source: p, error: err?.message || 'FETCH_FAILED' });
              }
            }
            const slotsRes = engine.publicScheduleFeed.computeCollabFreeSlots([localFeed, ...peerFeeds], {
              fromDate: body?.fromDate,
              days: body?.days,
              minMinutes: body?.minMinutes,
              windowKst: body?.windowKst,
              includeTentative: body?.includeTentative !== false,
            });
            return sendJson(res, 200, {
              ok: true,
              ...slotsRes,
              errors,
              ...engine.publicScheduleFeed.formatCollabProposalMessages(slotsRes),
            }, {}, req);
          }
          return sendJson(res, 404, { error: 'UNKNOWN_STUDIO_ENDPOINT' }, {}, req);
        }
      }

      if (!['GET', 'HEAD'].includes(req.method || '')) {
        return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' }, req);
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
      if (url.pathname === '/api/public-schedule' || url.pathname === '/public-schedule.json') {
        const rev = await readRevision();
        const feed = await engine.publicScheduleFeed.buildPublicScheduleFeed(store.DB, {
          streamer: wsCfg?.streamer?.name || 'Creator',
          slug: wsCfg?.streamer?.slug || 'creator',
          channelId: wsCfg?.streamer?.channelId || '',
          publicUrl: wsCfg?.streamer?.publicOrigin ? `${wsCfg.streamer.publicOrigin}${wsCfg.streamer.basePath || ''}/` : `http://127.0.0.1:${boundPort}/`,
        });
        return sendJson(res, 200, feed, { 'X-Corpus-Revision': rev }, req);
      }
      if (url.pathname === '/schedule.ics' || url.pathname === '/api/schedule.ics') {
        const feed = await engine.publicScheduleFeed.buildPublicScheduleFeed(store.DB, {
          streamer: wsCfg?.streamer?.name || 'Creator',
          slug: wsCfg?.streamer?.slug || 'creator',
          channelId: wsCfg?.streamer?.channelId || '',
          publicUrl: wsCfg?.streamer?.publicOrigin ? `${wsCfg.streamer.publicOrigin}${wsCfg.streamer.basePath || ''}/` : `http://127.0.0.1:${boundPort}/`,
        });
        const icsText = engine.publicScheduleFeed.buildScheduleIcs(feed);
        const icsBuf = Buffer.from(icsText, 'utf8');
        res.writeHead(200, {
          ...LOCAL_SECURITY_HEADERS,
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': 'inline; filename="schedule.ics"',
          'Cache-Control': 'no-cache',
          'Content-Length': String(icsBuf.length),
        });
        return req.method === 'HEAD' ? res.end() : res.end(icsBuf);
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
                   (SELECT da.activity_type FROM dayline_activity_memberships am JOIN dayline_activities da ON da.activity_id = am.activity_id WHERE da.withdrawn = 0 AND am.participation_role = 'actual_participation' AND da.activity_type IN ('server','tournament') AND am.broadcast_key IN ('chzzk:' || broadcast_records.record_id, 'record:' || broadcast_records.source || ':' || broadcast_records.record_id, COALESCE(json_extract(broadcast_records.details_json, '$.broadcastId'), '')) ORDER BY CASE da.activity_type WHEN 'server' THEN 0 ELSE 1 END, am.is_actual_participation DESC, da.updated_at DESC LIMIT 1) AS activityType,
                   (SELECT dcw.withdrawn FROM dayline_curations dcw WHERE dcw.withdrawn = 1 AND dcw.broadcast_key IN ('chzzk:' || broadcast_records.record_id, 'record:' || broadcast_records.source || ':' || broadcast_records.record_id, COALESCE(json_extract(broadcast_records.details_json, '$.broadcastId'), '')) LIMIT 1) AS curationWithdrawn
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
        const records = (results || []).flatMap(({ visualJson, detailsJson, curatedTitle, vodTitle, activityTitle, activityType, curationWithdrawn, ...r }) => {
          const details = JSON.parse(detailsJson || '{}');
          if (details?.withdrawn === true || curationWithdrawn === 1) return [];
          const cTitle = isRealTitle(curatedTitle) ? String(curatedTitle).trim() : '';
          const vTitle = isRealTitle(vodTitle) ? String(vodTitle).trim() : '';
          const aTitle = typeof activityTitle === 'string' && activityTitle.trim() ? activityTitle.trim() : '';
          const aType = typeof activityType === 'string' && activityType.trim() ? activityType.trim() : '';
          const rawTitle = r.title;
          let resolvedTitle = rawTitle;
          if (cTitle && (cTitle !== rawTitle || isGreetingOrEmpty(rawTitle))) resolvedTitle = cTitle;
          else if (vTitle && isGreetingOrEmpty(rawTitle)) resolvedTitle = vTitle;
          else if (!isRealTitle(rawTitle) && (cTitle || vTitle)) resolvedTitle = cTitle || vTitle;
          return [{
            ...r,
            ...details,
            visual: JSON.parse(visualJson || '{}'),
            title: resolvedTitle,
            ...(resolvedTitle !== rawTitle ? { rawTitle } : {}),
            ...(cTitle ? { displayTitle: cTitle } : {}),
            ...(aTitle ? { activityTitle: aTitle } : {}),
            ...(aType ? { activityType: aType } : {}),
          }];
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
        const nowMs = Date.now();
        const channelId = wsCfg?.streamer?.channelId || '';
        const kstDateFromMs = (ms) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);
        const days = [];
        let current = null;
        let liveNow = null;

        const sessionPath = join(paths.stateDir, 'live-viewer-session.json');
        if (existsSync(sessionPath)) {
          try {
            const sess = JSON.parse(await readFile(sessionPath, 'utf8'));
            const sessMs = Number(sess?.lastSampleMs || Date.parse(sess?.observedAt || '') || 0);
            const isSessActive = sess?.active === true || String(sess?.status || '').toUpperCase() === 'OPEN';
            if (isSessActive && (!sessMs || nowMs - sessMs <= 15 * 60_000)) {
              const effChannelId = sess.channelId || channelId;
              const effViewers = sess.currentViewers ?? sess.concurrentViewers;
              liveNow = {
                active: true,
                liveId: sess.liveId || '',
                channelId: effChannelId,
                title: sess.title || '',
                category: sess.category || '',
                tags: Array.isArray(sess.activeTags) ? sess.activeTags : (Array.isArray(sess.tags) ? sess.tags : []),
                concurrentViewers: Number.isFinite(Number(effViewers)) ? Number(effViewers) : null,
                peakViewers: Number.isFinite(Number(sess.peakViewers)) ? Number(sess.peakViewers) : null,
                startAt: sess.startAt || sess.startedAt || null,
                checkedAtMs: sessMs || nowMs,
                liveUrl: /^[0-9a-f]{32}$/i.test(effChannelId) ? `https://chzzk.naver.com/live/${effChannelId}` : '',
              };
              const openedMs = Date.parse(sess.startAt || sess.startedAt || '');
              current = {
                status: 'OPEN',
                liveId: sess.liveId || null,
                openedAtMs: Number.isFinite(openedMs) ? openedMs : nowMs,
                checkedAtMs: sessMs || nowMs,
              };
            }
          } catch {}
        }

        if (/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month)) {
          try {
            const monthStart = Date.parse(`${month}-01T00:00:00+09:00`);
            const monthEnd = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1) - 9 * 3_600_000;
            const monthEndStr = `${kstDateFromMs(monthEnd)}T00:00:00+09:00`;
            const [curRow, dayRows, recRows] = await Promise.all([
              store.DB.prepare('SELECT status, live_id AS liveId, opened_at_ms AS openedAtMs, checked_at_ms AS checkedAtMs FROM live_observation WHERE id = 1').first().catch(() => null),
              store.DB.prepare('SELECT * FROM live_observation_days WHERE date LIKE ? ORDER BY date').bind(`${month}-%`).all().catch(() => ({ results: [] })),
              store.DB.prepare(
                `SELECT br.source, COALESCE(json_extract(br.details_json,'$.broadcastStartAt'), br.start_at) AS start_at, br.end_at, br.updated_at
                 FROM broadcast_records br
                 WHERE br.ended_ms > ? AND br.ended_ms <= ?
                   AND COALESCE(json_extract(br.details_json,'$.broadcastStartAt'), br.start_at) < ?
                   AND COALESCE(json_extract(br.details_json,'$.withdrawn'), 0) <> 1
                   AND NOT EXISTS (
                     SELECT 1 FROM dayline_curations dc
                     WHERE dc.withdrawn = 1
                       AND dc.broadcast_key IN ('chzzk:' || br.record_id, 'record:' || br.source || ':' || br.record_id)
                   )`,
              ).bind(monthStart, nowMs, monthEndStr).all().catch(() => ({ results: [] })),
            ]);
            if (!current && curRow?.status === 'OPEN') {
              current = curRow;
            }
            if (!liveNow && curRow?.status === 'OPEN') {
              const latestSnap = await store.DB.prepare(
                `SELECT live_id, observed_ms, concurrent_viewers, live_title, live_category, live_tags_json
                 FROM cva_dayline_live_snapshots
                 WHERE observed_ms >= ?
                 ORDER BY observed_ms DESC LIMIT 1`,
              ).bind(nowMs - 6 * 3_600_000).first().catch(() => null);
              if (latestSnap) {
                let snapTags = [];
                try { snapTags = JSON.parse(latestSnap.live_tags_json || '[]'); } catch { snapTags = []; }
                liveNow = {
                  active: true,
                  liveId: latestSnap.live_id || curRow.liveId || '',
                  channelId,
                  title: latestSnap.live_title || '',
                  category: latestSnap.live_category || '',
                  tags: Array.isArray(snapTags) ? snapTags : [],
                  concurrentViewers: Number.isFinite(Number(latestSnap.concurrent_viewers)) ? Number(latestSnap.concurrent_viewers) : null,
                  peakViewers: null,
                  startAt: Number.isFinite(Number(curRow.openedAtMs)) ? new Date(curRow.openedAtMs).toISOString() : null,
                  checkedAtMs: Number(latestSnap.observed_ms || curRow.checkedAtMs || nowMs),
                  liveUrl: /^[0-9a-f]{32}$/i.test(channelId) ? `https://chzzk.naver.com/live/${channelId}` : '',
                };
              }
            }
            const byDate = new Map();
            for (const row of dayRows?.results || []) {
              let ev = {};
              try { ev = JSON.parse(row.evidence_json || '{}'); } catch { ev = {}; }
              const start = Date.parse(`${row.date}T00:00:00+09:00`);
              const end = start + 86_400_000;
              const status = row.had_open ? 'broadcast' : 'unverified';
              const overnight = Boolean(row.overnight);
              const ids = Array.isArray(ev.liveIds) ? ev.liveIds.filter(Boolean) : [];
              const started = !row.had_open ? false : (!overnight || (ev.openChecks > 0 && ids.length > 1) ? true : (ev.openChecks > 0 && overnight && ids.length <= 1 ? false : null));
              byDate.set(row.date, {
                date: row.date,
                status,
                overnight,
                started,
                checkedAtMs: row.checked_at_ms,
                ...(status === 'unverified' ? { reason: end > nowMs ? 'day_not_finished' : 'incomplete_observation' } : {}),
              });
            }
            const carryoversByDate = new Map();
            for (const rec of recRows?.results || []) {
              const sMs = Date.parse(rec.start_at);
              const eMs = Date.parse(rec.end_at);
              if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || eMs <= sMs) continue;
              const origDate = kstDateFromMs(sMs);
              for (let d = Math.max(Date.parse(`${origDate}T00:00:00+09:00`), monthStart); d < Math.min(eMs, monthEnd); d += 86_400_000) {
                const dt = kstDateFromMs(d);
                const prev = byDate.get(dt);
                const overnight = sMs < d;
                if (!overnight && rec.source !== 'collector' && !prev) continue;
                const started = overnight ? (prev ? prev.started : false) : true;
                byDate.set(dt, {
                  date: dt,
                  status: 'broadcast',
                  overnight: Boolean(prev?.overnight || overnight),
                  started,
                  checkedAtMs: Math.max(prev?.checkedAtMs || 0, Date.parse(rec.updated_at) || 0),
                });
                if (!overnight) continue;
                if (!carryoversByDate.has(dt)) carryoversByDate.set(dt, new Map());
                const m = carryoversByDate.get(dt);
                const ex = m.get(sMs);
                if (!ex || eMs > Date.parse(ex.endAt)) m.set(sMs, { date: origDate, startAt: rec.start_at, endAt: rec.end_at });
              }
            }
            for (const [dt, m] of carryoversByDate) {
              byDate.get(dt).carryovers = [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
            }
            days.push(...[...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)));
          } catch {}
        }
        return sendJson(res, 200, { month, days, current, ...(liveNow ? { liveNow } : {}) });
      }

      if (['/period', '/timeline', '/meet'].includes(url.pathname)) {
        res.writeHead(308, { ...LOCAL_SECURITY_HEADERS, Location: `${url.pathname}/${url.search}` });
        return res.end();
      }

      const filePath = await resolveStaticFile(webDirReal, channelPackDirReal, url.pathname, { studioDirReal, viewerTemplateReal });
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
      const isStudioAsset = url.pathname.startsWith('/studio/') || url.pathname === '/studio.css' || url.pathname === '/studio-curation-ui.js';
      const cacheControl = ext === '.html' || isStudioAsset
        ? 'no-store'
        : (url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
      const isMeetPath = url.pathname === '/meet' || url.pathname === '/meet/' || url.pathname.startsWith('/meet/');
      const securityHeaders = isMeetPath
        ? {
            ...LOCAL_SECURITY_HEADERS,
            'Content-Security-Policy': LOCAL_SECURITY_HEADERS['Content-Security-Policy'].replace("connect-src 'self'", "connect-src 'self' https:"),
          }
        : LOCAL_SECURITY_HEADERS;
      if (matchesIfNoneMatch(req, entry.etag)) {
        res.writeHead(304, {
          ...securityHeaders,
          ETag: entry.etag,
          'Cache-Control': cacheControl,
        });
        return res.end();
      }
      const acceptGzip = /\bgzip\b/i.test(String(req.headers?.['accept-encoding'] || ''));
      const useGz = Boolean(acceptGzip && entry.gz);
      const bodyBuf = useGz ? entry.gz : entry.bytes;
      res.writeHead(200, {
        ...securityHeaders,
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        ETag: entry.etag,
        'Content-Length': String(bodyBuf.length),
        ...(useGz ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(bodyBuf);
    } catch (error) {
      return sendJson(res, error?.statusCode || 500, { error: error?.message || 'INTERNAL_ERROR' });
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
      await new Promise((resClose) => {
        server.close(() => resClose());
        server.closeAllConnections?.();
      });
      store.close();
    },
  };
}
