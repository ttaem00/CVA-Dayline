import http from 'node:http';
import { recordGameLabel, withReviewedGames } from './game-evidence.mjs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { readActivityBuckets, syncTaxonomyAndPackFiles } from './activity-extractor.mjs';
import { runAutoCurate } from './auto-curate.mjs';
import { disableStudioWindowsSchedule, generateAutomationConfigs, getAutomationOverview, validateWindowsTaskOptions } from './automation-templates.mjs';
import {
  applyApprovedCafeCandidates,
  dismissCafePendingCandidates,
  getCafeWatchState,
  getLocalCafeBrowserStatus,
  openLocalCafeLoginBrowser,
  pollCafeNoticeBoard,
  scanCafeNotices,
} from './cafe-notice-reader.mjs';
import { scaffoldCloudflareLivePoller } from './cloud-poller-template.mjs';
import { loadSharedEngine } from './deps.mjs';
import { pollChzzkLiveStatus, toKstDate } from './chzzk-sync.mjs';
import { configureWindowsStartup } from './desktop-widget.mjs';
import {
  calendarDays,
  collectWithdrawnKeys,
  exportStaticSite,
  hasArtworkFileOnDisk,
  includeEndedBroadcast,
  orderCalendarReplays,
  refreshWorkspaceSeedSnapshot,
  sanitizeScheduleLinks,
  stripWithdrawnFromRecordLinks,
} from './export-static.mjs';
import { rewriteViewerHtmlForPack, syncWorkspaceViewerAssets, writeChannelPackFiles } from './init.mjs';
import { importWorkspaceImage, MAX_STUDIO_IMAGE_BYTES } from './image-store.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';
import { probeFfmpegAvailable } from './vodmatch-audio.mjs';
import { buildVodmatchHonestSummary, youtubePauseUntil } from './vodmatch-vtt.mjs';
import { installedYtDlp } from './youtube-archive.mjs';
import { createYoutubeConnectController } from './youtube-connect.mjs';
import { redactSecrets } from './youtube-key-setup.mjs';
import { readProgress, retryDelay, youtubeChannelKey, youtubeSlotBusy, youtubeUserCache } from './youtube-retry.mjs';

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt']);
const MAX_STATIC_CACHE = 128;

// Share only a fingerprint with the desktop host, never a user's folder path.
export function widgetWorkspaceId(workspace) {
  const root = resolve(workspace);
  return createHash('sha256').update(process.platform === 'win32' ? root.toUpperCase() : root).digest('hex');
}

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

const HEAD_BOOT_CSP_HASH = "'sha256-qVPwHZhmnvu2C+6Lt0ckm+diNnOsGxhEFFc/zFDPU58='";

export const LOCAL_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Content-Security-Policy': `default-src 'self'; script-src 'self' ${HEAD_BOOT_CSP_HASH}; style-src 'self'; img-src 'self' https://*.ytimg.com https://i.ytimg.com https://i1.ytimg.com https://i2.ytimg.com https://i3.ytimg.com https://i4.ytimg.com https://*.pstatic.net https://nng-phinf.pstatic.net https://video-phinf.pstatic.net https://ssl.pstatic.net https://livecloud-thumb.akamaized.net data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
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

export function isProxiedRequest(req) {
  const h = req?.headers || {};
  return Boolean(
    h['x-forwarded-for']
    || h['x-forwarded-host']
    || h['x-forwarded-proto']
    || h.forwarded
    || h['cf-connecting-ip']
    || h['true-client-ip']
    || h['x-real-ip']
    || h['fly-client-ip'],
  );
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
  } else if (
    rel.startsWith('period/images/')
    || rel.startsWith('timeline/images/')
    || rel.startsWith('period/assets/')
    || rel.startsWith('timeline/assets/')
  ) {
    const isAssets = rel.includes('/assets/');
    const marker = isAssets ? '/assets/' : '/images/';
    const assetRel = (isAssets ? 'assets/' : 'images/') + rel.slice(rel.indexOf(marker) + marker.length);
    roots = [
      ...(webDirReal ? [{ baseReal: webDirReal, rel: assetRel }] : []),
      ...(viewerTemplateReal ? [{ baseReal: viewerTemplateReal, rel: assetRel }] : []),
    ];
  } else if (rel.startsWith('studio/')) {
    roots = studioDirReal ? [{ baseReal: studioDirReal, rel: rel.slice('studio/'.length) }] : [];
  } else if (
    rel === 'studio.css'
    || rel === 'studio-curation-ui.js'
    || rel === 'studio-client.js'
    || rel === 'quick-plan.js'
    || rel === 'smart-schedule-parser.js'
    || rel === 'collab-meet-core.js'
    || rel.startsWith('meet/')
  ) {
    roots = [
      ...(webDirReal ? [{ baseReal: webDirReal, rel }] : []),
      ...(viewerTemplateReal ? [{ baseReal: viewerTemplateReal, rel }] : []),
    ];
  } else if (rel.startsWith('images/') || rel.startsWith('assets/')) {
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

export async function readWorkspacePack(paths, engine) {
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
    const skinPath = join(paths.channelPackDir, 'skin.json');
    const skin = existsSync(skinPath)
      ? JSON.parse(await readFile(skinPath, 'utf8'))
      : null;
    return engine.channelPackLib.normalizeChannelPack({
      schemaVersion: 1,
      streamer,
      taxonomy,
      curation,
      ...(scoringProfile ? { scoringProfile } : {}),
      ...(skin ? { skin } : {}),
    });
  }
  return null;
}

// Standalone viewers do not install a daemon. A visible calendar can request
// the current broadcast, but a preview is never a recorded observation.
function viewerLivePreview(fetchFn) {
  let cached;
  return async (channelId, now) => {
    if (!fetchFn || !/^[0-9a-f]{32}$/i.test(channelId)) return null;
    if (cached?.channelId === channelId && now >= cached.at && now - cached.at < 55_000) return cached.request;
    const timeout = AbortSignal.timeout(3500);
    const request = pollChzzkLiveStatus(channelId, {
      nowMs: now,
      fetchFn: (url, options) => fetchFn(url, {...options, signal:timeout}),
    });
    cached = {channelId, at:now, request};
    return request;
  };
}

async function latestLiveObservation(store, stateDir, channelId, now, preview) {
  const local = await storedLiveObservation(store, stateDir, channelId, now);
  if (!preview || (local && now - local.checkedAtMs < 55_000)) return local || {current:null};
  const sample = await preview(channelId, now);
  // A newer daemon observation, including CLOSE, wins during an in-flight request.
  const recent = await storedLiveObservation(store, stateDir, channelId, Date.now());
  if (recent && recent.checkedAtMs >= (sample ? Date.parse(sample.observedAtIso) : now)) return recent;
  if (!sample) return {current:null};
  if (sample.status !== 'OPEN') {
    const ended = sample.closeDateKst && {startAt:sample.openDateKst, endAt:sample.closeDateKst};
    return {current:null, ended};
  }
  return liveResponse(channelId, {status:'OPEN', liveId:sample.liveId || null,
    checkedAtMs:Date.parse(sample.observedAtIso), openedAtMs:sample.openDateKst ? Date.parse(sample.openDateKst) : null}, {
    title:sample.liveTitle, category:sample.liveCategoryValue, tags:sample.tags,
    concurrentViewers:sample.concurrentUserCount, peakViewers:null,
  });
}

async function storedLiveObservation(store, stateDir, channelId, now) {
  const db = store.sqlite;
  const row = db.prepare('SELECT status, live_id AS liveId, opened_at_ms AS openedAtMs, checked_at_ms AS checkedAtMs FROM live_observation WHERE id=1').get();
  let session;
  try {
    session = JSON.parse(await readFile(join(stateDir, 'live-viewer-session.json'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  if (session?.channelId && session.channelId !== channelId) session = null;
  const closed = session?.active === false || session?.status === 'CLOSE';
  const sample = closed ? session.lastEndedAtMs : session?.lastSampleMs ?? Date.parse(session?.observedAt);
  const fresh = stamp => Number.isSafeInteger(stamp) && stamp <= now && now - stamp <= 300000;
  const useSession = fresh(sample) && (closed || session?.active === true || session?.status === 'OPEN') &&
    (!fresh(row?.checkedAtMs) || sample > row.checkedAtMs || (closed && sample === row.checkedAtMs));
  if (!useSession && !fresh(row?.checkedAtMs)) return null;
  const checkedAtMs = useSession ? sample : row.checkedAtMs;
  if (useSession ? closed : row.status !== 'OPEN') return {current:null, checkedAtMs};
  const liveId = (useSession ? session.liveId : row.liveId) || null;
  const started = useSession ? Date.parse(session.startAt || session.startedAt) : row.openedAtMs;
  const openedAtMs = Number.isSafeInteger(started) && started > 0 && started <= checkedAtMs ? started : null;
  const current = {status:'OPEN', liveId, openedAtMs, checkedAtMs};
  // Metadata can only enrich the same observed stream. It never extends its lifetime.
  const same = useSession || (liveId && session?.liveId === liveId && !closed && fresh(sample));
  const snap = !same && liveId && db.prepare(
    'SELECT concurrent_viewers,live_title,live_category,live_tags_json FROM cva_dayline_live_snapshots ' +
    'WHERE channel_id=? AND live_id=? AND observed_ms BETWEEN ? AND ? ORDER BY observed_ms DESC LIMIT 1'
  ).get(channelId,liveId,now - 300000,checkedAtMs);
  const tags = same ? session.activeTags || session.tags : JSON.parse(snap?.live_tags_json || '[]');
  const count = same ? session.currentViewers ?? session.concurrentViewers : snap?.concurrent_viewers;
  return liveResponse(channelId, current, {
    title:(same ? session.title : snap?.live_title) || '',
    category:(same ? session.category : snap?.live_category) || '',
    tags:Array.isArray(tags) ? tags : [],
    concurrentViewers:Number.isFinite(count) ? count : null,
    peakViewers:same && Number.isFinite(session.peakViewers) ? session.peakViewers : null,
  });
}

function liveResponse(channelId, current, metadata) {
  const {liveId, checkedAtMs, openedAtMs} = current;
  return {checkedAtMs, current, liveNow:{
    ...metadata, active:true, channelId, liveId, checkedAtMs, startAt:openedAtMs ? new Date(openedAtMs).toISOString() : null,
    liveUrl:/^[0-9a-f]{32}$/i.test(channelId) ? 'https://chzzk.naver.com/live/' + channelId : '',
  }};
}

export async function startDaylineServer({
  workspace,
  host = '127.0.0.1',
  port = 18791,
  rootDir = undefined,
  liveFetch,
  youtubeCacheDir = youtubeUserCache(),
  sweepStartedAt,
  resumeSweep,
  enableYoutubeConnect = false,
  youtubeConnectController = null,
  publicViewerOnly = false,
} = {}) {
  const preview = liveFetch ? viewerLivePreview(liveFetch) : null;
  let witnessedStart;
  const paths = resolveWorkspacePaths(workspace);
  const engine = await loadSharedEngine(rootDir);
  await syncWorkspaceViewerAssets(workspace, { rootDir }).catch(() => {});
  const store = await openDaylineStore(workspace, { rootDir });
  let wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
  const readLatestWsCfg = async () => {
    if (!existsSync(paths.configPath)) return wsCfg;
    try {
      wsCfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
    } catch {}
    return wsCfg;
  };
  const sweepFile = join(paths.stateDir, 'youtube-resume.json');
  let resuming = false;
  let resumeFailed = false;
  async function savedCollection() {
    const state = await readProgress(sweepFile);
    if (!state || state.startedAt !== sweepStartedAt ||
        state.channel !== youtubeChannelKey((await readLatestWsCfg()).streamer)) return null;
    const pending = resumeSweep && ['waiting','collecting','failed'].includes(state.status);
    const paused = pending && !resuming && !await youtubeSlotBusy(sweepFile);
    return {state,paused};
  }
  const webDirReal = existsSync(paths.webDir) ? await realpath(paths.webDir) : null;
  const channelPackDirReal = existsSync(paths.channelPackDir) ? await realpath(paths.channelPackDir) : null;
  const studioDirReal = engine.layout.studioDir && existsSync(engine.layout.studioDir) ? await realpath(engine.layout.studioDir) : null;
  const viewerTemplateReal = existsSync(engine.layout.viewerTemplateDir) ? await realpath(engine.layout.viewerTemplateDir) : null;
  const studioCsrfToken = randomBytes(32).toString('hex');
  const studioLoopbackOnly = isAllowedLoopbackHost(host);
  const allowLocalStudioSurface = studioLoopbackOnly && !publicViewerOnly;

  const loadChannelPack = async () => withReviewedGames(store, await readWorkspacePack(paths, engine));

  let boundPort = port;
  const responseCache = new Map();
  let warmedPeriodM12 = null;
  const recordPeriodM12Cache = (rev, payloadObj, rawStr) => {
    if (!rev || !rawStr || !Array.isArray(payloadObj?.broadcasts)) return;
    warmedPeriodM12 = {
      rev,
      rawStr,
      broadcastIds: new Set(payloadObj.broadcasts.map((b) => b?.id).filter(Boolean)),
    };
  };
  let cachedChzzkTrackChoice = { key: '', expiresAt: 0, value: null };
  const staticCache = new Map();
  const invalidateAfterStudioWrite = async (refreshTax = false) => {
    responseCache.clear();
    staticCache.clear();
    if (refreshTax) {
      const buckets = await readActivityBuckets(store.DB);
      await syncTaxonomyAndPackFiles(paths.root, { ...buckets, exclusiveBuckets: true, rootDir });
    }
    await refreshWorkspaceSeedSnapshot(workspace, { rootDir }).catch(() => {});
  };
  const ytConnect = youtubeConnectController || createYoutubeConnectController({
    workspace,
    store,
    rootDir,
    onMutated: () => invalidateAfterStudioWrite(true),
  });
  // data_version detects commits from other handles. total_changes detects
  // writes on this handle, but also counts writes that are later rolled back.
  const revisionStamp = typeof store.sqlite.isTransaction === 'boolean'
    ? store.sqlite.prepare('SELECT data_version, total_changes() AS total_changes FROM pragma_data_version')
    : null;
  let corpusRevisionCache;
  const readRevision = async () => {
    try {
      const before = revisionStamp && !store.sqlite.isTransaction ? revisionStamp.get() : null;
      if (before && corpusRevisionCache?.data_version === before.data_version
        && corpusRevisionCache.total_changes === before.total_changes) {
        return corpusRevisionCache.revision;
      }
      const baseRev = await engine.discoveryStore.computeCorpusRevision(store.DB);
      const revision = baseRev || '';
      const after = before && !store.sqlite.isTransaction ? revisionStamp.get() : null;
      if (after && after.data_version === before.data_version && after.total_changes === before.total_changes) {
        corpusRevisionCache = { ...after, revision };
      }
      return revision;
    } catch {
      return String(Date.now());
    }
  };
  const sendCachedJson = (res, req, rev, cacheKey, serializedOrPayload, extraHeaders = {}) => {
    const rawStr = typeof serializedOrPayload === 'string' ? serializedOrPayload : JSON.stringify(serializedOrPayload);
    if (rev) {
      const fullKey = `${rev}:${cacheKey}`;
      if (responseCache.has(fullKey)) responseCache.delete(fullKey);
      while (responseCache.size >= 64) {
        const oldestKey = responseCache.keys().next().value;
        if (oldestKey === undefined) break;
        responseCache.delete(oldestKey);
      }
      responseCache.set(fullKey, rawStr);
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

      const proxiedRequest = isProxiedRequest(req);
      const hardViewerOnly = !allowLocalStudioSurface || proxiedRequest || !isLoopbackSocketAddress(req.socket?.remoteAddress);
      const viewerPreviewQuery = url.searchParams.get('viewer') === '1';
      const isViewerSurfaceRequest = hardViewerOnly || viewerPreviewQuery;
      const isBlockedRootStudioAsset = hardViewerOnly && (
        url.pathname === '/studio.css'
        || url.pathname === '/studio-curation-ui.js'
        || url.pathname === '/studio-client.js'
        || url.pathname === '/quick-plan.js'
      );

      if (isBlockedRootStudioAsset) {
        return sendJson(res, 403, { error: 'FORBIDDEN_VIEWER_MODE' }, {}, req);
      }

      if (url.pathname.startsWith('/api/studio') || url.pathname === '/studio' || url.pathname.startsWith('/studio/')) {
        if (hardViewerOnly) {
          return sendJson(res, 403, {
            error: (publicViewerOnly || proxiedRequest) ? 'FORBIDDEN_VIEWER_MODE' : 'STUDIO_LOOPBACK_ONLY',
          }, {}, req);
        }
        if (url.pathname === '/studio' && ['GET', 'HEAD'].includes(req.method || '')) {
          res.writeHead(308, { ...LOCAL_SECURITY_HEADERS, Location: `/studio/${url.search}` });
          return res.end();
        }
        if (url.pathname.startsWith('/api/studio')) {
          if (url.pathname === '/api/studio/youtube-progress' && req.method === 'GET' && sweepStartedAt) {
            const headers = {'Cache-Control':'no-store'};
            const job = await savedCollection();
            if (!job) return sendJson(res,200,null,headers);
            const {state,paused} = job;
            const count = list => list.reduce((total,v) => total + (Number.isSafeInteger(v?.count) ? v.count : 0),0);
            const videos = Array.isArray(state.videos) ? state.videos : [];
            return sendJson(res,200,{
              status:state.status, stage:state.stage, nextAt:state.nextAt,
              ...(paused ? {resumeId:sweepStartedAt,resumeFailed} : {}),
              ...(resuming ? {inApp:true} : {}),
              from:state.from, end:state.end, total:count(videos),
              edits:count(videos.filter(v=>v.kind === 'youtube_edit')),
              replays:count(videos.filter(v=>v.kind === 'youtube_full_replay')),
              shorts:count(videos.filter(v=>v.kind === 'youtube_short')),
              feedOnly:Boolean(state.catalog?.feedOnly), partial:Boolean(state.catalog?.partialListing),
              pendingDates:state.catalog?.pendingDateChecks || 0,
              recheckList:state.catalog?.recheckList || 0,
              missingFromList:state.catalog?.missingFromList || 0,
              missingFromWatch:state.catalog?.missingFromWatch || 0,
              editsToReview:Number.isSafeInteger(state.review?.editsToReview) ? state.review.editsToReview : 0,
              listChecked:Boolean(state.catalog?.exhausted),
            },headers);
          }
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
          if (url.pathname === '/api/studio/youtube-connect/status' && req.method === 'GET') {
            const status = await ytConnect.getStatus({
              refreshGcloud: url.searchParams.get('refresh') === '1',
            });
            return sendJson(res, 200, status, { 'Cache-Control': 'no-store' }, req);
          }
          if (url.pathname === '/api/studio/youtube-connect/preview' && req.method === 'GET') {
            const preview = ytConnect.previewSetup ? await ytConnect.previewSetup({ refresh: true }) : { ok: true };
            return sendJson(res, 200, preview, { 'Cache-Control': 'no-store' }, req);
          }
          if (url.pathname === '/api/studio/overview' && req.method === 'GET') {
            const latestCfg = await readLatestWsCfg();
            const channelPack = await loadChannelPack();
            const payload = await engine.studioApi.getStudioOverview(store.DB, url.searchParams, {
              streamerName: latestCfg?.streamer?.name || 'Creator',
            });
            return sendJson(res, 200, {
              ...payload,
              channelBranding: channelPack?.streamer || latestCfg?.streamer || null,
            }, {}, req);
          }
          if (url.pathname === '/api/studio/cafe-browser-status' && req.method === 'GET') {
            const status = await getLocalCafeBrowserStatus(workspace);
            return sendJson(res, 200, status, {}, req);
          }
          if (url.pathname === '/api/studio/cafe-watch-state' && req.method === 'GET') {
            const status = await getCafeWatchState(workspace);
            return sendJson(res, 200, { ok: true, ...status }, {}, req);
          }
          if (url.pathname === '/api/studio/skin' && req.method === 'GET') {
            const { getWorkspaceSkin, listSkinPresets } = await import('./skin.mjs');
            const [skinRes, presets] = await Promise.all([
              getWorkspaceSkin(workspace, { rootDir, includeSignals: true }),
              listSkinPresets({ rootDir }),
            ]);
            return sendJson(res, 200, { ...skinRes, presets }, { 'Cache-Control': 'no-store' }, req);
          }
          if (url.pathname === '/api/studio/automation/status' && req.method === 'GET') {
            const isLightPoll = url.searchParams.get('includeCounts') === '0';
            const status = getAutomationOverview(workspace, { store, liveServerRunning: true });
            const recapCounts = (() => {
              try {
                return {
                  broadcasts: Number(store.sqlite.prepare("SELECT COUNT(*) AS c FROM broadcast_records WHERE COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1").get()?.c || 0),
                  edits: Number(store.sqlite.prepare("SELECT COUNT(*) AS c FROM dayline_archive_videos WHERE platform='youtube' AND video_kind='youtube_edit' AND COALESCE(playback_status,'') <> 'withdrawn'").get()?.c || 0),
                  activities: Number(store.sqlite.prepare("SELECT COUNT(*) AS c FROM dayline_activities WHERE withdrawn = 0").get()?.c || 0),
                };
              } catch { return null; }
            })();
            const latestCfgForTrack = await readLatestWsCfg();
            const hasYoutubeReplayChannel = Boolean(latestCfgForTrack?.streamer?.youtubeVodChannelId);
            const streamerTrackKey = `${latestCfgForTrack?.streamer?.channelId || ''}:${latestCfgForTrack?.streamer?.youtubeChannelId || ''}:${latestCfgForTrack?.streamer?.youtubeVodChannelId || ''}`;
            const needsChzzkChoice = !hasYoutubeReplayChannel && Boolean(latestCfgForTrack?.streamer?.channelId && latestCfgForTrack?.streamer?.youtubeChannelId);
            let chzzkOnlyMatchChoice = null;
            if (needsChzzkChoice) {
              if (isLightPoll) {
                if (cachedChzzkTrackChoice.value && cachedChzzkTrackChoice.key.endsWith(':' + streamerTrackKey)) {
                  chzzkOnlyMatchChoice = cachedChzzkTrackChoice.value;
                }
              } else {
                const rev = await readRevision();
                const trackCacheKey = `${rev}:${streamerTrackKey}`;
                if (cachedChzzkTrackChoice.key === trackCacheKey && Date.now() < cachedChzzkTrackChoice.expiresAt) {
                  chzzkOnlyMatchChoice = cachedChzzkTrackChoice.value;
                } else {
                  chzzkOnlyMatchChoice = await import('./vodmatch-assist.mjs').then(async ({ planLocalSttVodMatch }) => {
                    const pAll = await planLocalSttVodMatch(workspace, { months: 12, sttScope: 'all', rootDir, store });
                    return {
                      hasYoutubeReplayChannel: false,
                      recommended: 'record_ai',
                      playableChzzkVodCount: pAll.playableChzzkVodCount,
                      expiredOrMissingVodCount: pAll.expiredOrMissingVodCount,
                      adultVodCount: pAll.adultVodCount,
                      totalPlayableHours: pAll.totalPlayableHours,
                      estimatedWhisperGpuHours: pAll.estimatedWhisperGpuHours,
                      estimatedWhisperCpuHours: pAll.estimatedWhisperCpuHours,
                      nominatedPlayableCount: pAll.nominatedPlayableCount,
                      nominatedHours: pAll.nominatedPlayableHours,
                      warningKo: pAll.warningKo,
                    };
                  }).catch(() => null);
                  cachedChzzkTrackChoice = { key: trackCacheKey, expiresAt: Date.now() + 60_000, value: chzzkOnlyMatchChoice };
                }
              }
            }
            const trackFields = {
              hasYoutubeReplayChannel,
              ...(chzzkOnlyMatchChoice ? { chzzkOnlyMatchChoice } : {}),
            };
            if (isLightPoll) {
              return sendJson(res, 200, { ...(await status), ...trackFields, ...(recapCounts ? { recapCounts } : {}) }, {}, req);
            }
            const [autoStatus, overview] = await Promise.all([
              status,
              Promise.resolve(engine.studioApi.getStudioOverview(store.DB, new URLSearchParams(), {
                streamerName: latestCfgForTrack?.streamer?.name || 'Creator',
              })),
            ]);
            return sendJson(res, 200, { ...autoStatus, ...trackFields, counts: overview.counts, ...(recapCounts ? { recapCounts } : {}) }, {}, req);
          }
          if (req.method === 'POST') {
            cachedChzzkTrackChoice.expiresAt = 0;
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

          if (url.pathname === '/api/studio/youtube-connect/start') {
            const body = await readJsonBody(req, 4096);
            const status = await ytConnect.start(body);
            return sendJson(res, 200, status, { 'Cache-Control': 'no-store' }, req);
          }

          if (url.pathname === '/api/studio/images') {
            const rawBuf = await readRequestBuffer(req, MAX_STUDIO_IMAGE_BYTES);
            const upRes = await importWorkspaceImage(workspace, store.DB, rawBuf, {
              contentType: String(req.headers['content-type'] || ''),
            });
            return sendJson(res, 200, upRes, {}, req);
          }
          if (url.pathname === '/api/studio/youtube-resume' && resumeSweep) {
            const body = await readJsonBody(req,256);
            const job = await savedCollection();
            if (!job?.paused || resuming || body?.resumeId !== sweepStartedAt) {
              return sendJson(res,409,{error:'YOUTUBE_RESUME_CONFLICT'}, {}, req);
            }
            // Only the original local job is resumable. No paths, flags or URLs from the request.
            resuming = true;
            resumeFailed = false;
            resumeSweep(job.state).catch(() => { resumeFailed = true; }).finally(() => { resuming = false; });
            return sendJson(res,202,{ok:true}, {'Cache-Control':'no-store'}, req);
          }
          const body = await readJsonBody(req);
          if (url.pathname === '/api/studio/plan/upsert') {
            const out = await engine.studioApi.upsertSchedulePlanOp(store.DB, body, { streamerName, editorEmail: 'local-studio' });
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/plan/batch-upsert') {
            const out = await engine.studioApi.batchUpsertSchedulePlansOp(store.DB, body, { streamerName, editorEmail: 'local-studio' });
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/plan/quick-mutate') {
            const out = await engine.studioApi.moveOrCloneSchedulePlanOp(store.DB, body, { streamerName, editorEmail: 'local-studio' });
            await invalidateAfterStudioWrite(false);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/resolve-link') {
            const rawUrl = String(body?.url || '').trim();
            const targetDate = String(body?.targetDate || '').trim();
            let parsed;
            try { parsed = new URL(rawUrl); } catch { return sendJson(res, 400, { error: 'INVALID_LINK' }, {}, req); }
            if (parsed.protocol !== 'https:') return sendJson(res, 400, { error: 'INVALID_LINK' }, {}, req);
            const host = parsed.hostname.toLowerCase();
            const p = parsed.pathname;
            let resolved = null;

            if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) {
              const videoId = host === 'youtu.be'
                ? p.slice(1).split('/')[0]
                : (p === '/watch' ? parsed.searchParams.get('v') : p.match(/^\/(?:live|shorts)\/([A-Za-z0-9_-]{11})$/)?.[1]);
              if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) {
                return sendJson(res, 400, { error: 'INVALID_LINK' }, {}, req);
              }
              const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
              const row = await store.DB.prepare(
                `SELECT video_id, video_kind, title, published_on, metadata_json FROM dayline_archive_videos WHERE platform = 'youtube' AND video_id = ? LIMIT 1`,
              ).bind(videoId).first().catch(() => null);
              let label = row?.title || '';
              let thumbnailUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
              let relation = row?.video_kind === 'youtube_full_replay' ? 'broadcast_replay' : 'broadcast_edit';
              let publishedOn = row?.published_on || '';
              if (!label && !await youtubePauseUntil(paths.stateDir, Date.now(), false, youtubeCacheDir)) {
                try {
                  const oe = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
                    signal: AbortSignal.timeout(4000), redirect: 'error', credentials: 'omit',
                  });
                  if (oe.ok) {
                    const data = await oe.json();
                    label = String(data?.title || '').trim();
                    if (data?.thumbnail_url) thumbnailUrl = String(data.thumbnail_url);
                  } else {
                    if ([401,403,429].includes(oe.status) || (oe.status >= 500 && oe.headers.has('retry-after'))) {
                      const now = Date.now();
                      await youtubePauseUntil(paths.stateDir,now,true,youtubeCacheDir,retryDelay(oe.headers,now));
                    }
                    await oe.body?.cancel();
                  }
                } catch {
                  // The link still works when its optional title is unavailable.
                }
              }
              if (publishedOn && targetDate && publishedOn === targetDate && /풀|replay|full/i.test(label) === false) {
                relation = 'broadcast_edit';
              }
              resolved = {
                kind: 'youtube',
                videoId,
                url: canonicalUrl,
                label: (label || '유튜브 영상').slice(0, 80),
                relation,
                ...(publishedOn ? { publishedOn } : {}),
                thumbnailUrl,
              };
            } else if (host === 'chzzk.naver.com' && /^\/video\/\d+$/.test(p)) {
              const vidNo = p.slice('/video/'.length);
              const canonicalUrl = `https://chzzk.naver.com/video/${vidNo}`;
              const row = await store.DB.prepare(
                `SELECT title, details_json FROM broadcast_records WHERE record_id = ? LIMIT 1`,
              ).bind(vidNo).first().catch(() => null);
              let label = row?.title || '';
              let thumbnailUrl = '';
              if (!label) {
                try {
                  const resApi = await fetch(`https://api.chzzk.naver.com/service/v2/videos/${vidNo}`, {
                    headers: { 'User-Agent': 'CVA-Dayline/1.0' },
                    signal: AbortSignal.timeout(4000),
                  });
                  if (resApi.ok) {
                    const payload = await resApi.json();
                    label = String(payload?.content?.videoTitle || '').trim();
                    thumbnailUrl = String(payload?.content?.thumbnailImageUrl || '').trim();
                  }
                } catch {}
              }
              resolved = {
                kind: 'chzzk',
                videoId: vidNo,
                url: canonicalUrl,
                label: (label || '치지직 다시보기').slice(0, 80),
                thumbnailUrl,
              };
            } else if (host === 'cafe.naver.com') {
              const m = p.match(/^\/(?:f-e|ca-fe)\/cafes\/(\d+)\/articles\/(\d+)$/);
              const club = m?.[1] || (p === '/ArticleRead.nhn' ? parsed.searchParams.get('clubid') : null);
              const article = m?.[2] || (p === '/ArticleRead.nhn' ? parsed.searchParams.get('articleid') : null);
              if (!/^\d+$/.test(club || '') || !/^\d+$/.test(article || '')) {
                return sendJson(res, 400, { error: 'INVALID_LINK' }, {}, req);
              }
              resolved = {
                kind: 'cafe',
                url: `https://cafe.naver.com/f-e/cafes/${club}/articles/${article}`,
                label: '네이버 카페 공지',
                thumbnailUrl: '',
              };
            } else {
              return sendJson(res, 400, { error: 'INVALID_LINK' }, {}, req);
            }
            return sendJson(res, 200, { ok: true, link: resolved }, {}, req);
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
          if (url.pathname === '/api/studio/skin') {
            const { applyWorkspaceSkin, getWorkspaceSkin, listSkinPresets } = await import('./skin.mjs');
            const patch = body?.reset === true
              ? { reset: true }
              : (body?.auto === true
                  ? {
                      auto: true,
                      ...(body.managerLocked !== undefined ? { managerLocked: Boolean(body.managerLocked) } : { managerLocked: true }),
                    }
                  : {
                      ...(body?.preset !== undefined ? { preset: body.preset } : {}),
                      ...(body?.accentColor !== undefined ? { accentColor: body.accentColor } : {}),
                      ...(body?.surfaceTint !== undefined ? { surfaceTint: body.surfaceTint } : {}),
                      ...(body?.intensity !== undefined ? { intensity: body.intensity } : {}),
                      ...(body?.defaultTheme !== undefined ? { defaultTheme: body.defaultTheme } : {}),
                      ...(body?.radius !== undefined ? { radius: body.radius } : {}),
                      ...(body?.density !== undefined ? { density: body.density } : {}),
                      ...(body?.iconStyle !== undefined ? { iconStyle: body.iconStyle } : {}),
                      ...(body?.heroPattern !== undefined ? { heroPattern: body.heroPattern } : {}),
                      ...(body?.managerLocked !== undefined ? { managerLocked: Boolean(body.managerLocked) } : { managerLocked: true }),
                    });
            const applied = await applyWorkspaceSkin(workspace, patch, { rootDir });
            await invalidateAfterStudioWrite(false);
            const [fresh, presets] = await Promise.all([
              getWorkspaceSkin(workspace, { rootDir, includeSignals: true }),
              listSkinPresets({ rootDir }),
            ]);
            return sendJson(res, 200, { ...fresh, updatedHtml: applied.updatedHtml, presets }, { 'Cache-Control': 'no-store' }, req);
          }
          if (url.pathname === '/api/studio/channel-branding') {
            const latestCfg = await readLatestWsCfg();
            const currentPack = (await loadChannelPack()) || engine.channelPackLib.normalizeChannelPack({ schemaVersion: 1, streamer: latestCfg?.streamer || {} });
            const cur = currentPack.streamer || {};
            const safeHttp = (raw) => {
              const s = String(raw || '').trim();
              if (!s) return '';
              try {
                const u = new URL(s);
                return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '';
              } catch { return ''; }
            };
            const safeLocalImg = (raw) => {
              const s = String(raw || '').trim();
              if (!s) return '';
              return /^\.\/(?:images|assets)\/[\w./-]+$/i.test(s) && !s.includes('..') ? s : '';
            };
            const linksIn = body?.links && typeof body.links === 'object' ? body.links : {};
            const heroIn = body?.heroSkin && typeof body.heroSkin === 'object' ? body.heroSkin : {};
            const cafeIn = body?.cafe && typeof body.cafe === 'object' ? body.cafe : {};
            const nextPack = engine.channelPackLib.normalizeChannelPack({
              ...currentPack,
              streamer: {
                ...cur,
                ...(body?.shortName !== undefined ? { shortName: String(body.shortName || '').trim().slice(0, 60) || cur.name } : {}),
                ...(body?.description !== undefined ? { description: String(body.description || '').trim().slice(0, 200) } : {}),
                ...(body?.brandAvatar !== undefined ? { brandAvatar: safeLocalImg(body.brandAvatar) } : {}),
                ...(body?.heroSticker !== undefined ? { heroSticker: safeLocalImg(body.heroSticker) } : {}),
                links: {
                  chzzkUrl: safeHttp(linksIn.chzzkUrl ?? cur.links?.chzzkUrl),
                  youtubeUrl: safeHttp(linksIn.youtubeUrl ?? cur.links?.youtubeUrl),
                  youtubeLabel: String(linksIn.youtubeLabel ?? cur.links?.youtubeLabel ?? 'YouTube').trim().slice(0, 32) || 'YouTube',
                  replayUrl: safeHttp(linksIn.replayUrl ?? cur.links?.replayUrl),
                  replayLabel: String(linksIn.replayLabel ?? cur.links?.replayLabel ?? '다시보기').trim().slice(0, 32) || '다시보기',
                  cafeUrl: safeHttp(linksIn.cafeUrl ?? cur.links?.cafeUrl),
                  cafeLabel: String(linksIn.cafeLabel ?? cur.links?.cafeLabel ?? '팬카페').trim().slice(0, 32) || '팬카페',
                },
                heroSkin: {
                  variant: heroIn.variant === 'illustrated' ? 'illustrated' : (heroIn.variant === 'default' ? 'default' : (cur.heroSkin?.variant || 'default')),
                  titleImage: safeLocalImg(heroIn.titleImage ?? cur.heroSkin?.titleImage),
                  actors: Array.isArray(heroIn.actors)
                    ? heroIn.actors.slice(0, 6).map((a) => ({
                        src: safeLocalImg(a?.src),
                        className: String(a?.className || '').replace(/[^\w -]/g, '').slice(0, 40),
                        alt: String(a?.alt || '').slice(0, 80),
                      })).filter((a) => a.src)
                    : (cur.heroSkin?.actors || []),
                },
                cafe: {
                  showGoods: Boolean(cafeIn.showGoods ?? cur.cafe?.showGoods),
                  merchUrl: safeLocalImg(cafeIn.merchUrl ?? cur.cafe?.merchUrl) || safeHttp(cafeIn.merchUrl ?? cur.cafe?.merchUrl),
                  videoTabLabels: {
                    edited: String(cafeIn.videoTabLabels?.edited ?? cur.cafe?.videoTabLabels?.edited ?? '편집 영상').trim().slice(0, 24) || '편집 영상',
                    replays: String(cafeIn.videoTabLabels?.replays ?? cur.cafe?.videoTabLabels?.replays ?? '풀 다시보기').trim().slice(0, 24) || '풀 다시보기',
                    chzzk: String(cafeIn.videoTabLabels?.chzzk ?? cur.cafe?.videoTabLabels?.chzzk ?? '치지직').trim().slice(0, 24) || '치지직',
                  },
                },
              },
            });
            await writeChannelPackFiles([paths.channelPackDir, join(paths.webDir, 'channel-pack')], nextPack, { channelPackLib: engine.channelPackLib });
            const nextCfg = { ...latestCfg, streamer: nextPack.streamer };
            await writeFile(paths.configPath, JSON.stringify(nextCfg, null, 2) + '\n', 'utf8');
            wsCfg = nextCfg;
            const bSkinPalette = engine.channelPackLib.resolveAccessibleSkinPalette ? engine.channelPackLib.resolveAccessibleSkinPalette(nextPack.skin || null) : null;
            const bSkinCssHash = engine.channelPackLib.buildSkinTokensCss ? createHash('sha256').update(engine.channelPackLib.buildSkinTokensCss(nextPack.skin || null)).digest('hex').slice(0, 10) : '';
            for (const [rel, opts] of [
              ['index.html', { isRootIndex: true }],
              ['cafe.html', { isCafePage: true }],
              ['period/index.html', {}],
              ['timeline/index.html', {}],
              ['meet/index.html', {}],
            ]) {
              const tplHtml = join(engine.layout.viewerTemplateDir, rel);
              if (existsSync(tplHtml)) {
                const rawHtml = await readFile(tplHtml, 'utf8');
                await writeFile(join(paths.webDir, rel), rewriteViewerHtmlForPack(rawHtml, { pack: nextPack, dataMode: 'local-api', basePath: '', skinPalette: bSkinPalette, skinCssHash: bSkinCssHash, ...opts }), 'utf8');
              }
            }
            staticCache.clear();
            responseCache.clear();
            return sendJson(res, 200, { ok: true, channelBranding: nextPack.streamer }, {}, req);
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
              applyMode: 'banner_confirm',
              rootDir,
              articleUrl: body?.articleUrl || '',
              cdpPort: body?.cdpPort || undefined,
              author: body?.author || undefined,
            });
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/cafe-apply') {
            const out = await applyApprovedCafeCandidates(workspace, {
              confirmApproved: body?.confirmApproved === true,
              candidateIds: Array.isArray(body?.candidateIds) ? body.candidateIds : [],
              publish: body?.publish !== false,
              rootDir,
            });
            responseCache.clear();
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/cafe-watch-dismiss') {
            const out = await dismissCafePendingCandidates(workspace, Array.isArray(body?.candidateIds) ? body.candidateIds : ['__ALL__']);
            return sendJson(res, 200, out, {}, req);
          }
          if (url.pathname === '/api/studio/automation/save') {
            const windowsScheduleEnabled = body?.windowsScheduleEnabled;
            if (!body || typeof body !== 'object' || Array.isArray(body) ||
                ['startupEnabled', 'configureLlm'].some(key => body[key] !== undefined && typeof body[key] !== 'boolean')) {
              return sendJson(res, 400, { error: 'INVALID_AUTOMATION_SETTING' }, {}, req);
            }
            try {
              validateWindowsTaskOptions(body);
            } catch (error) {
              return sendJson(res, 400, { error: error.message }, {}, req);
            }
            if ((windowsScheduleEnabled || body.installOsTask || body.uninstallOsTask) && body.configureLlm === false) {
              return sendJson(res, 400, { error: 'WINDOWS_SCHEDULE_REQUIRES_TOOL_SETTINGS' }, {}, req);
            }
            if (body?.cafe && typeof body.cafe === 'object') {
              const latestCfg = await readLatestWsCfg();
              const cafe = {
                ...(latestCfg.cafe || {}),
                enabled: Boolean(body.cafe.enabled),
                noticeBoardUrl: String(body.cafe.noticeBoardUrl || '').trim(),
                designatedAuthor: String(body.cafe.designatedAuthor || '').trim(),
                applyMode: ['auto_apply', 'auto_correct'].includes(body.cafe.applyMode) ? body.cafe.applyMode : 'banner_confirm',
                pollIntervalMinutes: Math.max(5, Math.min(180, Number(body.cafe.pollIntervalMinutes || 30))),
              };
              const nextCfg = { ...latestCfg, cafe };
              await writeFile(paths.configPath, JSON.stringify(nextCfg, null, 2) + '\n', 'utf8');
              wsCfg = nextCfg;
            }

            if (body?.startupEnabled !== undefined && process.platform === 'win32') {
              try {
                configureWindowsStartup({ enable: body.startupEnabled, workspace, port: boundPort });
              } catch (error) {
                const reason = {
                  WIDGET_STARTUP_SCOPE_CONFLICT: '다른 달력의 자동 시작이 등록되어 있습니다. 기존 달력에서 먼저 해제해 주세요.',
                  DESKTOP_WIDGET_EXE_MISSING: '바탕화면 위젯을 먼저 설치해 주세요.',
                  DESKTOP_WIDGET_CLI_MISSING: '설치한 위젯의 실행 파일을 찾을 수 없습니다. 위젯을 다시 설치해 주세요.',
                }[error.message];
                return sendJson(res, 409, { error: reason || 'Windows의 위젯 자동 시작 설정을 변경하지 못했습니다.' }, {}, req);
              }
            }
            let windowsTasksRegistered;
            if (body?.configureLlm !== false) {
              const automation = await generateAutomationConfigs(workspace, {
                llm: String(body?.llm || 'all'),
                time: String(body?.dailyTime || '12:00'),
                writeFiles: true,
                installOsTask: body.installOsTask,
                uninstallOsTask: body.uninstallOsTask,
                windowsScheduleEnabled,
                rootDir,
              });
              windowsTasksRegistered = automation.windowsTasksRegistered;
            } else if (windowsScheduleEnabled === false) {
              const latestCfg = await readLatestWsCfg();
              await disableStudioWindowsSchedule(workspace, latestCfg?.streamer?.slug);
              windowsTasksRegistered = [];
            }
            const status = await getAutomationOverview(workspace, { store, liveServerRunning: true, windowsTasksRegistered });
            return sendJson(res, 200, status, {}, req);
          }
          if (url.pathname === '/api/studio/automation/run-now') {
            const target = String(body?.target || 'sync');
            let actionResult = null;
            if (target === 'cafe') {
              actionResult = await pollCafeNoticeBoard(workspace, {
                enabled: true,
                applyMode: 'banner_confirm',
                forceRescan: true,
                rootDir,
              });
            } else if (target === 'poller') {
              actionResult = await scaffoldCloudflareLivePoller(workspace, {
                outDir: join(paths.root, 'dayline-poller'),
              });
            } else if (target === 'auto-curate') {
              actionResult = await runAutoCurate(workspace, {
                llm: String(body?.llm || 'auto'),
                skipSync: true,
                skipVodmatch: false,
                runVodmatch: true,
                full: true,
                rootDir,
              });
              await invalidateAfterStudioWrite(true);
            } else {
              actionResult = await runSyncOnce(workspace, { rootDir, youtubeCacheDir });
              await invalidateAfterStudioWrite(false);
            }
            const status = await getAutomationOverview(workspace, { store, liveServerRunning: true });
            return sendJson(res, 200, { ok: true, target, actionResult, status }, {}, req);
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
          if (url.pathname === '/api/studio/export-static') {
            const outDir = join(paths.root, 'public-export');
            const basePath = String(body?.basePath || wsCfg?.pages?.basePath || '').trim();
            const exported = await exportStaticSite({
              workspace: paths.root,
              outDir,
              basePath,
              rootDir,
              allowShrink: Boolean(body?.allowShrink),
            });
            const slug = wsCfg?.streamer?.slug || 'creator';
            const repoName = `dayline-${slug}`;
            return sendJson(res, 200, {
              ok: true,
              outDir: exported.outDir || outDir,
              counts: exported.manifest?.counts || exported.counts || null,
              recapViewerUrl: `http://127.0.0.1:${boundPort}/period/?viewer=1`,
              publishCommands: {
                githubPages: `node runtime/bin/cva-dayline.mjs publish-pages --workspace "${paths.root}" --target github --out "${outDir}"`,
                cloudflarePages: `npx wrangler pages deploy "${outDir}" --project-name "${repoName}"`,
              },
            }, {}, req);
          }
          return sendJson(res, 404, { error: 'UNKNOWN_STUDIO_ENDPOINT' }, {}, req);
        }
      }

      if (!['GET', 'HEAD'].includes(req.method || '')) {
        return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' }, req);
      }

      if (url.pathname === '/api/health') {
        if (isViewerSurfaceRequest) {
          return sendJson(res, 200, {
            ok: true, mode: 'local-api', viewerOnly: true,
          }, { 'Cache-Control': 'no-store' }, req);
        }
        const daemonState = await store.getDaemonState();
        return sendJson(res, 200, {
          ok: true, mode: 'local-api', viewerOnly: false, workspaceId: widgetWorkspaceId(paths.root), daemonState,
        }, { 'Cache-Control': 'no-store' }, req);
      }
      if (url.pathname === '/api/period') {
        const rev = await readRevision();
        const rawReq = !isViewerSurfaceRequest && url.searchParams.get('raw') === '1';
        const qFrom = url.searchParams.has('from');
        const qEnd = url.searchParams.has('end') || url.searchParams.has('to');
        const qBc = url.searchParams.get('broadcast') || '';
        const mRaw = url.searchParams.get('months');
        const targetMonths = (mRaw == null || mRaw === '') ? 12 : Number(mRaw);
        const canUseM12 = !rawReq && !qFrom && !qEnd && [1, 3, 6, 12].includes(targetMonths);
        const cacheKey = (!rawReq && !qFrom && !qEnd && !qBc && (mRaw == null || mRaw === ''))
          ? '/api/period?months=12'
          : `${url.pathname}${url.search}`;
        const hit = responseCache.get(`${rev}:${cacheKey}`);
        const pubHeaders = { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400', 'X-Corpus-Revision': rev };
        if (hit !== undefined) {
          return sendJson(res, 200, hit, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
        }
        if (canUseM12 && warmedPeriodM12?.rev === rev) {
          const covered = !qBc || warmedPeriodM12.broadcastIds.has(qBc);
          if (covered) {
            if (targetMonths === 12) {
              return sendJson(res, 200, warmedPeriodM12.rawStr, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
            }
            try {
              const adapted = JSON.parse(warmedPeriodM12.rawStr);
              adapted.defaultMonths = targetMonths;
              return sendJson(res, 200, adapted, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
            } catch {}
          }
        }
        if (url.searchParams.has('raw')) url.searchParams.delete('raw');
        const channelPack = await loadChannelPack();
        const webImagesDir = join(paths.webDir, 'images');
        const tplImagesDir = join(engine.layout.viewerTemplateDir, 'images');
        let payload;
        try {
          payload = await engine.periodApi.publicPeriod(
            store.DB,
            url.searchParams,
            Date.now(),
            null,
            {
              ...(channelPack ? { channelPack } : {}),
              hasImageFile: (imgId) => hasArtworkFileOnDisk(imgId, webImagesDir, tplImagesDir),
            },
          );
        } catch (err) {
          const code = String(err?.message || '');
          if (code.startsWith('INVALID_PERIOD_')) {
            return sendJson(res, 400, { error: code }, {}, req);
          }
          throw err;
        }
        const wirePayload = rawReq ? payload : engine.periodApi.compactPeriodPayload(payload);
        await attachPeriodVodmatchSummary(wirePayload, payload, url.searchParams, channelPack);
        const serialized = JSON.stringify(wirePayload);
        const pStart = payload?.period?.startDate || '';
        const pEnd = payload?.period?.endDate || '';
        const qBcMatch = qBc && Array.isArray(payload?.broadcasts)
          ? payload.broadcasts.find((b) => b?.id === qBc || b?.links?.additionalVods?.some((v) => `chzzk:${v.videoId}` === qBc))
          : null;
        const qBcWithinAnnual = !qBc || Boolean(qBcMatch && pStart && pEnd && qBcMatch.broadcastDate >= pStart && qBcMatch.broadcastDate <= pEnd);
        if (!rawReq && !qFrom && !qEnd && targetMonths === 12 && qBcWithinAnnual) {
          recordPeriodM12Cache(rev, payload, serialized);
        }
        return sendCachedJson(res, req, rev, cacheKey, serialized, pubHeaders);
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
        orderCalendarReplays(payload.items);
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
        const rev = await readRevision();
        const cacheKey = `${url.pathname}${url.search}`;
        const hit = responseCache.get(`${rev}:${cacheKey}`);
        const pubHeaders = { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400', 'X-Corpus-Revision': rev };
        if (hit !== undefined) return sendJson(res, 200, hit, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
        const payload = await engine.archiveApi.publicArchiveVideos(store.DB, url.searchParams);
        return sendCachedJson(res, req, rev, cacheKey, payload, pubHeaders);
      }
      if (url.pathname === '/api/archive/summaries') {
        const rev = await readRevision();
        const cacheKey = `${url.pathname}${url.search}`;
        const hit = responseCache.get(`${rev}:${cacheKey}`);
        const pubHeaders = { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400', 'X-Corpus-Revision': rev };
        if (hit !== undefined) return sendJson(res, 200, hit, { 'X-Dayline-Cache': 'HIT', ...pubHeaders }, req);
        const payload = await engine.archiveApi.publicArchiveSummaries(store.DB, url.searchParams);
        return sendCachedJson(res, req, rev, cacheKey, payload, pubHeaders);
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
        const withdrawnKeys = row?.published_json ? await collectWithdrawnKeys(store) : new Set();
        return sendCachedJson(res, req, rev, '/api/schedule', {
          schedule: row?.published_json ? sanitizeScheduleLinks(JSON.parse(row.published_json), withdrawnKeys) : null,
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
          const s = String(t || '').normalize('NFKC').trim();
          if (!s || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|ㅎㅇ|하이|안녕(?:하세요|하세기|하세욤)?|안뇽|방제\s*미정|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(s)) {
            return true;
          }
          const core = s.match(/[\uAC00-\uD7A3\u3131-\u318E\u3040-\u30FF\u4E00-\u9FFFA-Za-z0-9]/g) || [];
          return core.length < 2;
        };
        const isRealTitle = (t) => !isGreetingOrEmpty(t);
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
        const [pack, withdrawnKeys] = await Promise.all([loadChannelPack(), collectWithdrawnKeys(store)]);
        const records = (results || []).flatMap(({ visualJson, detailsJson, curatedTitle, vodTitle, activityTitle, activityType, curationWithdrawn, ...r }) => {
          const details = JSON.parse(detailsJson || '{}');
          if (details?.withdrawn === true || curationWithdrawn === 1 || withdrawnKeys.has(r.id) || withdrawnKeys.has(`${r.source}:${r.id}`) || (details.broadcastId && withdrawnKeys.has(details.broadcastId))) return [];
          const cTitle = isRealTitle(curatedTitle) ? String(curatedTitle).trim() : '';
          const vTitle = isRealTitle(vodTitle) ? String(vodTitle).trim() : '';
          const aTitle = typeof activityTitle === 'string' && activityTitle.trim() ? activityTitle.trim() : '';
          const aType = typeof activityType === 'string' && activityType.trim() ? activityType.trim() : '';
          const visual = JSON.parse(visualJson || '{}');
          const rawTitle = r.title;
          const changeFallbackTitle = Array.isArray(details.changes)
            ? details.changes.map(c => (isRealTitle(c?.title) ? String(c.title).trim() : '')).find(Boolean) || ''
            : '';
          const catFallbackLabel = (() => {
            const cats = [r.category, ...(Array.isArray(details.changes) ? details.changes.map(c => c?.category) : [])]
              .map(c => String(c || '').trim())
              .filter(c => c && !/^(?:unknown|미분류)$/i.test(c))
              .map(c => (/^(?:talk|just\s*chatting)$/i.test(c) ? '저챗 · 소통' : c));
            return [...new Set(cats)].slice(0, 3).join(' · ');
          })();
          let resolvedTitle = rawTitle;
          if (cTitle && (cTitle !== rawTitle || isGreetingOrEmpty(rawTitle))) resolvedTitle = cTitle;
          else if (vTitle && isGreetingOrEmpty(rawTitle)) resolvedTitle = vTitle;
          else if (isGreetingOrEmpty(rawTitle) && (changeFallbackTitle || catFallbackLabel)) {
            resolvedTitle = changeFallbackTitle || catFallbackLabel;
          } else if (!isRealTitle(rawTitle) && (cTitle || vTitle || changeFallbackTitle || catFallbackLabel)) {
            resolvedTitle = cTitle || vTitle || changeFallbackTitle || catFallbackLabel;
          }
          const gameLabel = recordGameLabel(r, details, pack, visual);
          return [{
            ...r,
            ...engine.archiveApi.sanitizePublicRecordDetails(details),
            links: stripWithdrawnFromRecordLinks(details.links || [], withdrawnKeys),
            clockKnown: details.clockKnown !== false,
            ...(details.uploadDateInferred === true ? { uploadDateInferred: true } : {}),
            ...(details.recoveredFromDeletedChzzk || r.source === 'youtube_replay' ? { reconstructed: true } : {}),
            visual,
            ...gameLabel,
            title: resolvedTitle,
            ...(resolvedTitle !== rawTitle ? { rawTitle } : {}),
            ...(cTitle || (resolvedTitle !== rawTitle && resolvedTitle) ? { displayTitle: cTitle || resolvedTitle } : {}),
            ...(aTitle ? { activityTitle: aTitle } : {}),
            ...(aType ? { activityType: aType } : {}),
          }];
        });
        return sendCachedJson(res, req, rev, recCacheKey, { month, records }, pubHeaders);
      }
      if (url.pathname === '/api/game-artwork') {
        const rev = await readRevision();
        const artKey = '/api/game-artwork';
        const artHit = responseCache.get(`${rev}:${artKey}`);
        const artHeaders = { 'Cache-Control': 'public, max-age=120, s-maxage=300, stale-while-revalidate=86400', 'X-Corpus-Revision': rev };
        if (artHit !== undefined) return sendJson(res, 200, artHit, { 'X-Dayline-Cache': 'HIT', ...artHeaders }, req);
        const { results } = await store.DB.prepare(
          'SELECT game_name AS name, image_id AS imageId FROM schedule_game_artwork ORDER BY game_key'
        ).all();
        const webImagesDir = join(paths.webDir, 'images');
        const tplImagesDir = join(engine.layout.viewerTemplateDir, 'images');
        const hasDiskImg = (imgId) => hasArtworkFileOnDisk(imgId, webImagesDir, tplImagesDir);
        const filteredRows = (results || []).filter((row) => hasDiskImg(row?.imageId));
        const mergedMap = new Map();
        try {
          const contentHelpers = await import(pathToFileURL(join(engine.layout.viewerTemplateDir, 'content.js')).href);
          for (const row of filteredRows) {
            const key = contentHelpers.gameArtworkKey(row?.name || '');
            if (key && row?.imageId && !mergedMap.has(key)) mergedMap.set(key, { name: row.name, imageId: row.imageId });
          }
          const schedRow = await store.DB.prepare('SELECT published_json FROM schedule_state WHERE id = 1').first().catch(() => null);
          const sched = schedRow?.published_json ? JSON.parse(schedRow.published_json) : null;
          for (const ev of sched?.events || []) {
            if (!ev || ev.kind === 'off' || !ev.visual?.imageId || contentHelpers.isSharedArtwork(ev.visual.imageId)) continue;
            if (!hasDiskImg(ev.visual.imageId)) continue;
            const name = contentHelpers.normalizeGameName(ev.gameName || ev.visual?.displayName || contentHelpers.extractNamedActivityPrefix(ev.title || ''));
            const key = name ? contentHelpers.gameArtworkKey(name) : '';
            if (key && !contentHelpers.sharedGameArtwork(name) && !mergedMap.has(key)) {
              mergedMap.set(key, { name, imageId: ev.visual.imageId });
            }
          }
          return sendCachedJson(res, req, rev, artKey, { games: [...mergedMap.values()] }, artHeaders);
        } catch {
          return sendCachedJson(res, req, rev, artKey, { games: filteredRows }, artHeaders);
        }
      }
      if (url.pathname === '/api/observations') {
        const month = url.searchParams.get('month') || '';
        const nowMs = Date.now();
        const channelId = wsCfg?.streamer?.channelId || '';
        try {
          const [live, days] = await Promise.all([
            latestLiveObservation(store, paths.stateDir, channelId, nowMs, preview),
            /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month) ? calendarDays(store, month, nowMs) : [],
          ]);
          // Offline viewers don't write the archive. Fill the interval between
          // a verified CLOSE and VOD publication without synthesizing a replay.
          const {ended, current, liveNow} = live;
          if (ended) includeEndedBroadcast(days, month, ended, nowMs);
          // A viewer-only session may see OPEN then CLOSE without either a VOD
          // or an end time. Remember just the observed start day in memory.
          if (current?.openedAtMs) witnessedStart = {channelId, date:toKstDate(current.openedAtMs)};
          if (!current && witnessedStart?.channelId === channelId && witnessedStart.date.slice(0,7) === month) {
            const day = days.find(d=>d.date === witnessedStart.date);
            if (!day) {
              days.push({date:witnessedStart.date, status:'broadcast', started:true});
              days.sort((a,b)=>a.date.localeCompare(b.date));
            } else if (!day.started) {
              day.status='broadcast';
              day.started=true;
              delete day.reason;
            }
          }
          return sendJson(res, 200, {month, days, current, liveNow}, {'Cache-Control':'no-store'});
        } catch {
          return sendJson(res, 500, { error: 'OBSERVATIONS_UNAVAILABLE' });
        }
      }

      if (['/period', '/timeline', '/meet'].includes(url.pathname)) {
        res.writeHead(308, { ...LOCAL_SECURITY_HEADERS, Location: `${url.pathname}/${url.search}` });
        return res.end();
      }
      if (['/cafe', '/cafe/'].includes(url.pathname)) {
        res.writeHead(308, { ...LOCAL_SECURITY_HEADERS, Location: `/cafe.html${url.search}` });
        return res.end();
      }

      const filePath = await resolveStaticFile(webDirReal, channelPackDirReal, url.pathname, { studioDirReal, viewerTemplateReal });
      if (!filePath) {
        return sendJson(res, 404, { error: 'NOT_FOUND' });
      }
      const ext = extname(filePath).toLowerCase();
      const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
      const fileStat = await stat(filePath);
      const htmlVariant = ext === '.html' ? (hardViewerOnly ? 'public:' : (viewerPreviewQuery ? 'preview:' : 'local:')) : '';
      const staticCacheKey = `${htmlVariant}${filePath}`;
      let entry = staticCache.get(staticCacheKey);
      if (!entry || entry.mtimeMs !== fileStat.mtimeMs || entry.size !== fileStat.size) {
        let bytes = await readFile(filePath);
        if (hardViewerOnly && ext === '.html') {
          bytes = Buffer.from(bytes.toString().replace('</head>',
            '  <meta name="dayline-viewer-only" content="true">\n</head>'));
        }
        // Only the local recap or its restored calendar owns this status. Never write it into the viewer or its export.
        if (sweepStartedAt && !isViewerSurfaceRequest && allowLocalStudioSurface && ext === '.html' &&
            ['/', '/index.html', '/studio/', '/studio/index.html'].includes(url.pathname)) {
          bytes = Buffer.from(bytes.toString().replace('</head>',
            '<link rel="stylesheet" href="/studio/youtube-progress.css"><script type="module" src="/studio/youtube-progress.js"></script></head>'));
        }
        const latestCfgForConnect = await readLatestWsCfg();
        const hasYoutubeChannels = Boolean(latestCfgForConnect?.streamer?.youtubeChannelId || latestCfgForConnect?.streamer?.youtubeVodChannelId);
        if (!isViewerSurfaceRequest && allowLocalStudioSurface && ext === '.html' && (enableYoutubeConnect || hasYoutubeChannels)) {
          const isViewerSurface = ['/period/', '/period/index.html', '/timeline/', '/timeline/index.html', '/studio/', '/studio/index.html'].includes(url.pathname)
            || (enableYoutubeConnect && ['/', '/index.html'].includes(url.pathname));
          if (isViewerSurface) {
            bytes = Buffer.from(bytes.toString().replace('</head>',
              '<link rel="stylesheet" href="/studio/youtube-connect.css"><script type="module" src="/studio/youtube-connect.js"></script></head>'));
          }
        }
        const gz = bytes.length >= 1024 && COMPRESSIBLE_EXTS.has(ext) ? gzipSync(bytes, { level: 6 }) : null;
        const etag = `W/"${bytes.length}-${Math.round(fileStat.mtimeMs)}"`;
        entry = { mtimeMs: fileStat.mtimeMs, size: fileStat.size, bytes, gz, etag };
        if (staticCache.size >= MAX_STATIC_CACHE) {
          staticCache.delete(staticCache.keys().next().value);
        }
        staticCache.set(staticCacheKey, entry);
      }
      const isStudioAsset = url.pathname.startsWith('/studio/')
        || url.pathname === '/studio.css'
        || url.pathname === '/studio-curation-ui.js'
        || url.pathname === '/studio-client.js'
        || url.pathname === '/quick-plan.js';
      const cacheControl = ext === '.html' || isStudioAsset
        ? 'no-store'
        : (url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
      const isMeetPath = url.pathname === '/meet' || url.pathname === '/meet/' || url.pathname.startsWith('/meet/');
      const isCafeHtmlPath = url.pathname === '/cafe.html';
      const securityHeaders = isMeetPath
        ? {
            ...LOCAL_SECURITY_HEADERS,
            'Content-Security-Policy': LOCAL_SECURITY_HEADERS['Content-Security-Policy'].replace("connect-src 'self'", "connect-src 'self' https:"),
          }
        : isCafeHtmlPath
        ? {
            ...LOCAL_SECURITY_HEADERS,
            'Content-Security-Policy': LOCAL_SECURITY_HEADERS['Content-Security-Policy'].replace(
              "frame-ancestors 'none'",
              "frame-ancestors 'self' https://cafe.naver.com https://*.cafe.naver.com https://m.cafe.naver.com",
            ),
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
      const msg = String(error?.message || '');
      const cafeConflict = ['CAFE_SOURCE_CHANGED', 'CAFE_DRAFT_CONFLICT', 'CAFE_PLAN_CONFLICT'].includes(msg);
      const status = error?.statusCode || (cafeConflict ? 409 : /^INVALID_(?:PERIOD|ARCHIVE)_/.test(msg) ? 400 : 500);
      const isPublicReq = publicViewerOnly || isProxiedRequest(req) || !isLoopbackSocketAddress(req.socket?.remoteAddress || '');
      const safeError = (isPublicReq && status >= 500) ? 'INTERNAL_ERROR' : redactSecrets(msg || 'INTERNAL_ERROR');
      return sendJson(res, status, { error: safeError });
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

  const [startupFfmpegAvailable, startupYtDlpPath] = await Promise.all([
    probeFfmpegAvailable().catch(() => false),
    installedYtDlp().catch(() => ''),
  ]);
  const startupYtDlpAvailable = Boolean(
    startupYtDlpPath
    || existsSync(join(paths.root, '.tools', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')),
  );
  const attachPeriodVodmatchSummary = async (wireObj, rawPayload, searchParams, channelPack) => {
    if (publicViewerOnly) {
      if (wireObj && typeof wireObj === 'object') {
        wireObj.viewerOnly = true;
        delete wireObj.vodmatchSummary;
      }
      return;
    }
    try {
      let runnerBlocked = false;
      try {
        const ledgerPath = join(paths.stateDir, 'vtt-cache', '.vtt-attempts.json');
        if (existsSync(ledgerPath)) {
          const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
          runnerBlocked = Number(ledger?._meta?.runnerBlockedUntilMs || 0) > Date.now();
        }
      } catch {
        runnerBlocked = false;
      }
      const vmFrom = searchParams?.get?.('from') || rawPayload?.period?.startDate || null;
      const vmEnd = searchParams?.get?.('to') || searchParams?.get?.('end') || rawPayload?.period?.endDate || null;
      const vmSummary = buildVodmatchHonestSummary(store, {
        from: vmFrom,
        end: vmEnd,
        runnerBlocked,
        ffmpegAvailable: startupFfmpegAvailable,
        ytDlpAvailable: startupYtDlpAvailable,
        includeShorts: channelPack?.streamer?.includeShorts !== false,
      });
      if (vmSummary && wireObj && typeof wireObj === 'object') wireObj.vodmatchSummary = vmSummary;
    } catch {
      // Optional summary telemetry must not break /api/period.
    }
  };

  // Pre-warm in-memory responseCache for instant first browser load
  void (async () => {
    try {
      const rev = await readRevision();
      const channelPack = await loadChannelPack();
      const m12Params = new URLSearchParams({ months: '12' });
      const webImagesDir = join(paths.webDir, 'images');
      const tplImagesDir = join(engine.layout.viewerTemplateDir, 'images');
      const p12 = await engine.periodApi.publicPeriod(
        store.DB,
        m12Params,
        Date.now(),
        null,
        {
          ...(channelPack ? { channelPack } : {}),
          hasImageFile: (imgId) => hasArtworkFileOnDisk(imgId, webImagesDir, tplImagesDir),
        },
      );
      const p12Wire = engine.periodApi.compactPeriodPayload(p12);
      await attachPeriodVodmatchSummary(p12Wire, p12, m12Params, channelPack);
      const p12Raw = JSON.stringify(p12Wire);
      responseCache.set(`${rev}:/api/period?months=12`, p12Raw);
      recordPeriodM12Cache(rev, p12, p12Raw);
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
