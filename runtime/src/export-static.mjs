import { recordGameLabel, withReviewedGames } from './game-evidence.mjs';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { officialReplayHints } from './vodmatch-lite.mjs';
import { toKstDate } from './chzzk-sync.mjs';
import { loadSharedEngine, resolveRuntimeLayout } from './deps.mjs';
import {
  TEMPLATE_ONLY_ASSET_FILES,
  buildWebManifestForPack,
  setOrInsertMetaTag,
  syncWorkspaceViewerAssets,
  writeChannelPackFiles,
} from './init.mjs';
import { hashWithdrawnKey, openDaylineStore, resolveWorkspacePaths } from './store.mjs';
const { coalesceRedundantScheduleEvents } = await import(
  pathToFileURL(join(resolveRuntimeLayout().viewerTemplateDir, 'plan-view.js')).href,
);

const HEAD_BOOT_CSP_HASH = "'sha256-qVPwHZhmnvu2C+6Lt0ckm+diNnOsGxhEFFc/zFDPU58='";
const STATIC_CSP = `default-src 'self'; script-src 'self' ${HEAD_BOOT_CSP_HASH}; style-src 'self'; img-src 'self' https://*.ytimg.com https://i.ytimg.com https://i1.ytimg.com https://i2.ytimg.com https://i3.ytimg.com https://i4.ytimg.com https://*.pstatic.net https://nng-phinf.pstatic.net https://video-phinf.pstatic.net https://ssl.pstatic.net https://livecloud-thumb.akamaized.net data:; font-src 'self'; connect-src 'self'; frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com; object-src 'none'; base-uri 'none';`;

function normalizeBasePath(value = '') {
  const cleaned = String(value || '').trim().replace(/^\/+|\/+$/g, '');
  return cleaned ? `/${cleaned}` : '';
}

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function sanitizePublicArchiveItem(item, engine) {
  if (!item || typeof item !== 'object') return item;
  const sanitizeVideo = engine.archiveApi.sanitizePublicVideoMetadata;
  if (item.kind === 'video') {
    return item.video ? { ...item, video: sanitizeVideo(item.video) } : item;
  }
  if (item.kind === 'record') {
    return {
      ...item,
      ...(Array.isArray(item.videos) ? { videos: item.videos.map((v) => sanitizeVideo(v)) } : {}),
      ...(Array.isArray(item.broadcastReplays) ? { broadcastReplays: item.broadcastReplays.map((v) => sanitizeVideo(v)) } : {}),
      ...(Array.isArray(item.broadcastEdits) ? { broadcastEdits: item.broadcastEdits.map((v) => sanitizeVideo(v)) } : {}),
    };
  }
  return item;
}

function sanitizeSeedVideoRow(row, engine) {
  const meta = JSON.parse(row.metadata_json || '{}');
  return { ...row, metadata_json: JSON.stringify(engine.archiveApi.sanitizePublicVideoMetadata(meta)) };
}

export function hasArtworkFileOnDisk(imageId, ...imageDirs) {
  const clean = String(imageId || '').trim();
  if (!/^[\w.-]+\.(?:avif|gif|jpg|jpeg|png|webp|svg)$/i.test(clean)) return false;
  return imageDirs.some((dir) => Boolean(dir && existsSync(join(dir, clean))));
}

export function sanitizeScheduleLinks(schedObj, withdrawnKeys) {
  if (!schedObj || typeof schedObj !== 'object') return schedObj;
  const out = { ...schedObj };
  if (Array.isArray(out.events)) {
    out.events = coalesceRedundantScheduleEvents(out.events.map((ev) => (
      ev && Array.isArray(ev.links)
        ? { ...ev, links: stripWithdrawnFromRecordLinks(ev.links, withdrawnKeys) }
        : ev
    )));
  }
  if (out.linksByDate && typeof out.linksByDate === 'object') {
    const cleanedByDate = {};
    for (const [dt, links] of Object.entries(out.linksByDate)) {
      const kept = stripWithdrawnFromRecordLinks(links, withdrawnKeys);
      if (kept.length) cleanedByDate[dt] = kept;
    }
    out.linksByDate = Object.keys(cleanedByDate).length ? cleanedByDate : undefined;
  }
  return out;
}

function sanitizePublicSeedCurations(rows, withdrawnKeys, engine) {
  return (rows || []).map((row) => {
    let scenes = [];
    try { scenes = JSON.parse(row?.scenes_json || '[]'); } catch { scenes = []; }
    const filteredScenes = (Array.isArray(scenes) ? scenes : []).filter((sc) => {
      if (!engine.archiveApi.isPublicScene(sc, { withdrawnKeys })) return false;
      return ![sc.url, sc.editUrl].some((url) => extractVideoKeysFromUrl(url).some((key) => withdrawnKeys.has(key)));
    });
    return {
      ...row,
      scenes_json: JSON.stringify(filteredScenes),
    };
  });
}

function publicSeedRecords(rows, withdrawnKeys, engine) {
  const records = [];
  for (const row of rows || []) {
    const details = JSON.parse(row.details_json || '{}');
    if (details.withdrawn === true || withdrawnKeys.has(row.record_id)
        || withdrawnKeys.has(row.source + ':' + row.record_id)
        || (details.broadcastId && withdrawnKeys.has(details.broadcastId))) continue;
    const visible = engine.archiveApi.sanitizePublicRecordDetails(details);
    if (Array.isArray(visible.links)) {
      visible.links = stripWithdrawnFromRecordLinks(visible.links, withdrawnKeys);
    }
    records.push({ ...row, details_json: JSON.stringify(visible) });
  }
  return records;
}

function injectStaticMetaAndCsp(html, basePath, { omitMetaCsp = false } = {}) {
  let out = setOrInsertMetaTag(String(html || ''), 'dayline-data-mode', 'static-json');
  out = setOrInsertMetaTag(out, 'dayline-base-path', basePath);
  out = setOrInsertMetaTag(out, 'dayline-viewer-only', 'true');
  const cspRe = /\s*<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/i;
  if (omitMetaCsp) {
    return out.replace(cspRe, '');
  }
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${STATIC_CSP}">`;
  if (cspRe.test(out)) {
    out = out.replace(cspRe, () => `\n  ${cspTag}`);
  } else {
    out = out.replace(/<\/head>/i, `  ${cspTag}\n</head>`);
  }
  return out;
}

export async function collectWithdrawnKeys(store) {
  const keys = new Set();
  const avail = await store.DB.prepare(
    `SELECT video_key FROM cva_dayline_availability_state WHERE availability_status = 'withdrawn'`
  ).all();
  for (const row of avail.results || []) {
    if (row.video_key) keys.add(row.video_key);
  }
  const vids = await store.DB.prepare(
    `SELECT platform, video_id FROM dayline_archive_videos
     WHERE playback_status = 'withdrawn' OR COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) = 1`
  ).all();
  for (const row of vids.results || []) {
    keys.add(`${row.platform}:${row.video_id}`);
  }
  const sums = await store.DB.prepare(
    `SELECT video_no FROM dayline_archive_summaries WHERE COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) = 1`
  ).all();
  for (const row of sums.results || []) {
    keys.add(`summary:${row.video_no}`);
    keys.add(`chzzk:${row.video_no}`);
  }
  const recs = await store.DB.prepare(
    `SELECT source, record_id, json_extract(details_json, '$.broadcastId') AS broadcast_id
     FROM broadcast_records WHERE COALESCE(json_extract(details_json, '$.withdrawn'), 0) = 1`
  ).all().catch(() => ({ results: [] }));
  for (const row of recs.results || []) {
    if (row.record_id) keys.add(String(row.record_id));
    if (row.source && row.record_id) {
      keys.add(`${row.source}:${row.record_id}`);
      keys.add(`record:${row.source}:${row.record_id}`);
      if (/^[1-9]\d{0,19}$/.test(String(row.record_id))) keys.add(`chzzk:${row.record_id}`);
    }
    if (row.broadcast_id) keys.add(String(row.broadcast_id));
  }
  const curs = await store.DB.prepare(
    `SELECT broadcast_key FROM dayline_curations WHERE withdrawn = 1`
  ).all().catch(() => ({ results: [] }));
  for (const row of curs.results || []) {
    if (row.broadcast_key) keys.add(String(row.broadcast_key));
  }
  return keys;
}

function extractVideoKeysFromUrl(rawUrl) {
  const keys = [];
  const text = String(rawUrl || '').trim();
  if (!text) return keys;
  try {
    const parsed = new URL(text, 'https://example.invalid');
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      const seg = parsed.pathname.split('/').filter(Boolean)[0];
      if (seg && /^[A-Za-z0-9_-]{11}$/.test(seg)) keys.push(`youtube:${seg}`);
    } else if (host === 'youtube.com' || host.endsWith('.youtube.com') || host.endsWith('.youtube-nocookie.com')) {
      const v = parsed.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) keys.push(`youtube:${v}`);
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(parts[0]) && /^[A-Za-z0-9_-]{11}$/.test(parts[1])) {
        keys.push(`youtube:${parts[1]}`);
      }
    } else if (host === 'ytimg.com' || host.endsWith('.ytimg.com')) {
      const m = parsed.pathname.match(/\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//);
      if (m) keys.push(`youtube:${m[1]}`);
    } else if (host === 'chzzk.naver.com' || host.endsWith('.chzzk.naver.com')) {
      const m = parsed.pathname.match(/\/video\/([1-9]\d{0,19})(?:\/|$)/);
      if (m) {
        keys.push(`chzzk:${m[1]}`);
        keys.push(`summary:${m[1]}`);
      }
    }
    const localVodMatch = parsed.pathname.match(/\/(?:vods?|videos?|summary)\/([1-9]\d{0,19})(?:\/|$)/);
    if (localVodMatch) {
      keys.push(`chzzk:${localVodMatch[1]}`);
      keys.push(`summary:${localVodMatch[1]}`);
    }
    const qVod = parsed.searchParams.get('vod') || parsed.searchParams.get('videoNo');
    if (qVod && /^[1-9]\d{0,19}$/.test(qVod)) {
      keys.push(`chzzk:${qVod}`);
      keys.push(`summary:${qVod}`);
    }
  } catch {
    // Malformed URL produces no keys instead of loose substring matching.
  }
  return keys;
}

export function stripWithdrawnFromRecordLinks(links = [], withdrawnKeys) {
  if (!Array.isArray(links)) return [];
  return links.filter((link) => {
    const key = link?.platform && link?.videoId ? `${link.platform}:${link.videoId}` : '';
    if (key && withdrawnKeys.has(key)) return false;
    const urlKeys = extractVideoKeysFromUrl(link?.url);
    if (urlKeys.some((uk) => withdrawnKeys.has(uk))) return false;
    return true;
  });
}

function filterPayloadTombstones(payload, withdrawnKeys) {
  const hasWithdrawnKeyOrUrl = (obj) => {
    if (!obj || typeof obj !== 'object') return false;
    if (obj.withdrawn === true || obj.playbackStatus === 'withdrawn' || obj.matchStatus === 'withdrawn') return true;
    const candidates = [
      obj.key,
      obj.id ? String(obj.id).replace(/^chzzk-vod:/, 'chzzk:') : '',
      obj.platform && obj.videoId ? `${obj.platform}:${obj.videoId}` : '',
      obj.videoId && /^[A-Za-z0-9_-]{11}$/.test(String(obj.videoId)) ? `youtube:${obj.videoId}` : '',
      obj.videoId && /^[1-9]\d{0,19}$/.test(String(obj.videoId)) ? `chzzk:${obj.videoId}` : '',
      obj.originalVodId ? `chzzk:${obj.originalVodId}` : '',
      obj.editVideoId ? `youtube:${obj.editVideoId}` : '',
      obj.videoNo ? `chzzk:${obj.videoNo}` : '',
      obj.videoNo ? `summary:${obj.videoNo}` : '',
    ].filter(Boolean);
    if (candidates.some((k) => withdrawnKeys.has(k))) return true;
    for (const u of [obj.url, obj.editUrl]) {
      if (!u) continue;
      if (extractVideoKeysFromUrl(u).some((uk) => withdrawnKeys.has(uk))) return true;
    }
    return false;
  };
  const isCleanVideo = (item) => !hasWithdrawnKeyOrUrl(item);
  const broadcasts = (payload.broadcasts || []).map((b) => {
    const cleanLinks = { ...(b.links || {}) };
    if (cleanLinks.vod && !isCleanVideo(cleanLinks.vod)) delete cleanLinks.vod;
    if (Array.isArray(cleanLinks.additionalVods)) {
      cleanLinks.additionalVods = cleanLinks.additionalVods.filter(isCleanVideo);
    }
    if (cleanLinks.loki && (
      !isCleanVideo(cleanLinks.loki)
      || (b.originalVodId && (withdrawnKeys.has(`chzzk:${b.originalVodId}`) || withdrawnKeys.has(`summary:${b.originalVodId}`)))
    )) {
      delete cleanLinks.loki;
    }
    cleanLinks.youtubeReplays = (cleanLinks.youtubeReplays || []).filter(isCleanVideo);
    cleanLinks.edits = (cleanLinks.edits || []).filter(isCleanVideo);
    cleanLinks.scenes = (cleanLinks.scenes || []).filter(
      (s) => s?.approvalStatus === 'approved' && !s?.localReadback && isCleanVideo(s),
    );
    delete cleanLinks.replays;

    const cleanBroadcast = {
      ...b,
      links: cleanLinks,
      ...(Array.isArray(b.inlineTimeline)
        ? { inlineTimeline: b.inlineTimeline.filter(isCleanVideo) }
        : {}),
      ...(Array.isArray(b.sourceIds)
        ? {
            sourceIds: b.sourceIds.filter((sid) => {
              const s = String(sid || '');
              const normalized = s.replace(/^chzzk-vod:/, 'chzzk:');
              if (withdrawnKeys.has(s) || withdrawnKeys.has(normalized)) return false;
              const tail = normalized.includes(':') ? normalized.split(':').pop() : normalized;
              if (tail && (withdrawnKeys.has(`chzzk:${tail}`) || withdrawnKeys.has(`youtube:${tail}`) || withdrawnKeys.has(`summary:${tail}`))) {
                return false;
              }
              return true;
            }),
          }
        : {}),
    };
    if ('scenes' in cleanBroadcast) delete cleanBroadcast.scenes;
    if (hasWithdrawnKeyOrUrl(b)) return null;
    return cleanBroadcast;
  }).filter(Boolean);
  return {
    ...payload,
    broadcasts,
    editCandidates: (payload.editCandidates || []).filter(isCleanVideo),
    shortCandidates: (payload.shortCandidates || []).filter(isCleanVideo),
    replayCandidates: (payload.replayCandidates || []).filter(isCleanVideo),
    sources: (payload.sources || []).filter(isCleanVideo),
  };
}

const STUDIO_ONLY_ROOT_FILES = new Set([
  'studio.css',
  'studio-curation-ui.js',
  'studio-client.js',
  'quick-plan.js',
  'smart-schedule-parser.js',
  'operations.js',
]);

async function loadOptionalSharp(engine) {
  try {
    const mod = await import('sharp');
    if (typeof mod?.default === 'function') return mod.default;
    if (typeof mod === 'function') return mod;
  } catch {}
  const roots = [process.cwd()];
  if (engine?.layout?.viewerTemplateDir) {
    roots.push(resolve(engine.layout.viewerTemplateDir, '../../..'));
  }
  for (const base of roots) {
    try {
      const req = createRequire(join(base, 'package.json'));
      const mod = req('sharp');
      if (typeof mod === 'function') return mod;
      if (typeof mod?.default === 'function') return mod.default;
    } catch {}
  }
  return null;
}

async function compressStagingImages(imagesDir, engine, { minBytes = 80 * 1024 } = {}) {
  if (!existsSync(imagesDir)) return { compressed: 0, savedBytes: 0, available: false };
  const sharp = await loadOptionalSharp(engine);
  if (!sharp) return { compressed: 0, savedBytes: 0, available: false };
  let compressed = 0;
  let savedBytes = 0;
  const entries = await readdir(imagesDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !/\.png$/i.test(entry.name)) continue;
    const full = join(imagesDir, entry.name);
    const st = await stat(full).catch(() => null);
    if (!st || st.size <= minBytes) continue;
    try {
      const rawBuf = await readFile(full);
      const nextBuf = await sharp(rawBuf)
        .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
        .png({ palette: true, quality: 82, compressionLevel: 9, effort: 8 })
        .toBuffer();
      if (nextBuf && nextBuf.length > 0 && nextBuf.length < rawBuf.length) {
        await writeFile(full, nextBuf);
        compressed += 1;
        savedBytes += (rawBuf.length - nextBuf.length);
      }
    } catch {
      // Leave original PNG untouched on decode/compress failure.
    }
  }
  return { compressed, savedBytes, available: true };
}

async function copyStaticViewerTree(srcWebDir, stagingDir, basePath, { omitMetaCsp = false, referencedAssetNames = new Set() } = {}) {
  async function walk(curSrc) {
    const entries = await readdir(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const fullSrc = join(curSrc, entry.name);
      const rel = relative(srcWebDir, fullSrc).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (rel === 'data' || ['admin', 'collab', 'studio'].includes(entry.name.toLowerCase())) continue;
        await mkdir(join(stagingDir, rel), { recursive: true });
        await walk(fullSrc);
        continue;
      }
      // Rebuild runtime configuration from the canonical public fields below.
      if (/^channel-pack\/(?:streamer\.config\.json|taxonomy\.json|curation-overrides\.json|scoring-profile\.json|browser-pack\.js|pack-data\.js)$/.test(rel)) continue;
      if (!rel.includes('/') && STUDIO_ONLY_ROOT_FILES.has(entry.name)) continue;
      if (TEMPLATE_ONLY_ASSET_FILES.has(entry.name) && !referencedAssetNames.has(entry.name)) continue;
      const target = join(stagingDir, rel);
      await mkdir(dirname(target), { recursive: true });
      if (entry.name.endsWith('.html')) {
        const html = await readFile(fullSrc, 'utf8');
        let injected = injectStaticMetaAndCsp(html, basePath, { omitMetaCsp });
        if (rel === 'meet/index.html') {
          injected = injected.replace("connect-src 'self'", "connect-src 'self' https:");
        }
        await writeFile(target, injected, 'utf8');
      } else {
        await copyFile(fullSrc, target);
      }
    }
  }
  await walk(srcWebDir);
}

function checkBaseline(manifest) {
  const { counts, schema } = manifest ?? {};
  if ((schema !== undefined && schema !== 'cva-dayline.static-manifest.v1')
      || ![counts?.broadcasts, counts?.edits].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('PUBLISH_BASELINE_INVALID');
  }
  return manifest;
}

// A cache is disposable. Compare against the exact public snapshot named by the manifest.
export function verifiedBaselineTables(manifest, bytes) {
  checkBaseline(manifest);
  if (manifest.schema !== 'cva-dayline.static-manifest.v1'
      || manifest.files?.['data/public-seed.json.gz'] !== sha256Hex(bytes)) {
    throw new Error('PUBLISH_BASELINE_SEED_MISMATCH');
  }
  const { schema, tables } = JSON.parse(gunzipSync(bytes).toString('utf8'));
  if (schema !== 'cva-dayline.public-seed.v1' || !Array.isArray(tables?.broadcastRecords)
      || !Array.isArray(tables.archiveVideos) || !Object.hasOwn(tables, 'scheduleState')) {
    throw new Error('PUBLISH_BASELINE_SEED_INVALID');
  }
  return tables;
}

async function resolveBaseline(input, targetOutDir) {
  if (input && typeof input === 'object') return { manifest: checkBaseline(input) };
  const raw = String(input ?? '').trim();
  const dataDir = join(targetOutDir, 'data');
  if (!raw && !existsSync(dataDir) && !existsSync(join(targetOutDir, 'index.html'))) return null;
  if (raw.startsWith('{')) return { manifest: checkBaseline(JSON.parse(raw)) };
  const path = raw ? resolve(raw) : join(dataDir, 'manifest.json');
  if (!existsSync(path)) throw new Error('PUBLISH_BASELINE_MISSING');
  const manifest = checkBaseline(JSON.parse(await readFile(path, 'utf8')));
  if (!manifest.files?.['data/public-seed.json.gz']) throw new Error('PUBLISH_BASELINE_SEED_MISSING');
  const seed = await readFile(join(dirname(path), 'public-seed.json.gz'));
  return { manifest, tables: verifiedBaselineTables(manifest, seed) };
}

function isTemporaryVideo(row) {
  if (row.platform !== 'youtube') return false;
  if (row.playback_status === 'unverified') return true;
  const meta = JSON.parse(row.metadata_json || '{}');
  return row.playback_status === 'playable' && !row.published_on && !meta.publishedAt
    && (meta.isApproximate || meta.watchEnrichPending);
}

function checkPublication(baseline, seed, withdrawnKeys, rawRecords) {
  if (!baseline) return;
  const { manifest, tables } = baseline;
  for (const key of ['broadcasts', 'edits']) {
    const previous = manifest.counts[key];
    const next = seed.counts[key];
    if (previous >= 10 && next * 2 < previous) {
      throw new Error(`PUBLISH_REGRESSION_GUARD_BLOCKED:${key}=${next}<${previous}`);
    }
  }
  if (!tables) return;
  const before = tables.scheduleState;
  const after = seed.tables.scheduleState;
  if (before) {
    // Re-project old links and past tentative events with today's visibility rules.
    const projected = sanitizeScheduleLinks(JSON.parse(before.published_json), withdrawnKeys);
    if (!after || before.published_version > after.published_version
        || (before.published_version === after.published_version && JSON.stringify(projected) !== after.published_json)) {
      throw new Error('PUBLISH_REGRESSION_GUARD_BLOCKED:schedule');
    }
  }
  const artwork = new Set(seed.tables.gameArtwork.map(row => row.name || row.game_name));
  const images = new Set(seed.tables.scheduleImages.map(row => row.id));
  if (tables.gameArtwork?.some(row => !artwork.has(row.name || row.game_name))
      || tables.scheduleImages?.some(row => after?.published_json.includes(row.id) && !images.has(row.id))) {
    throw new Error('PUBLISH_REGRESSION_GUARD_BLOCKED:images');
  }
  // Only accept an explicit collector transfer from the same transaction as the VOD.
  const promoted = new Set();
  const vods = new Set(seed.tables.broadcastRecords.filter(r => r.source === 'chzzk_vod').map(r => r.record_id));
  for (const row of rawRecords) {
    if (row.source !== 'chzzk_vod' || !vods.has(row.record_id)) continue;
    const id = JSON.parse(row.details_json || '{}').replacedCollectorId;
    if (id) promoted.add(id);
  }
  const withdrawn = new Set(seed.tables.withdrawnKeyHashes);
  for (const [table, kind, id] of [['broadcastRecords', 'source', 'record_id'], ['archiveVideos', 'platform', 'video_id']]) {
    const key = (row) => `${row[kind]}:${row[id]}`;
    const retained = new Set(seed.tables[table].map(key));
    for (const row of tables[table]) {
      if (table === 'broadcastRecords' && row.source === 'collector' && promoted.has(row.record_id)) continue;
      if (table === 'archiveVideos' && isTemporaryVideo(row)) continue;
      if (!retained.has(key(row)) && !withdrawn.has(hashWithdrawnKey(key(row))) && !withdrawn.has(hashWithdrawnKey(row[id]))) {
        throw new Error(`PUBLISH_REGRESSION_GUARD_BLOCKED:${table}`);
      }
    }
  }
}

// Match the public calendar's two-minute maximum gap, including the edges of the KST day.
function coveredOffline(ev, start, end, nowMs) {
  const { firstCheckedAtMs: first, lastCheckedAtMs: last, successfulChecks, closeChecks,
    unknownChecks, maxGapMs, openChecks } = ev;
  const gap = 120_000;
  if (end > nowMs || ![first, last, successfulChecks, closeChecks, unknownChecks, maxGapMs].every(Number.isSafeInteger)
    || first < start || last >= end || first >= last || openChecks !== 0 || successfulChecks !== closeChecks
    || unknownChecks < 0 || maxGapMs <= 0 || maxGapMs * (unknownChecks + 1) > gap) return false;
  const allowance = gap - unknownChecks * maxGapMs;
  return first - start <= allowance && end - last <= allowance &&
    successfulChecks >= Math.ceil((last - first) / gap) + 1 &&
    successfulChecks + unknownChecks >= Math.ceil((last - first) / maxGapMs) + 1;
}

// A playlist can be uploaded out of order. Reorder only the slots of one
// numbered series, leaving other days, speakers and undated videos alone.
export function orderCalendarReplays(items) {
  const series = new Map();
  for (const [index, item] of items.entries()) {
    const video = item.video;
    if (video?.platform !== 'youtube' || !video.channelId || video.videoKind !== 'youtube_full_replay') continue;
    const [link, other] = (video.relations || []).filter(r => r.relation === 'broadcast_replay');
    if (!link?.date || other) continue;
    const heading = /^\s*[\[【(]\s*(20\d\d)[./-]\s*(\d\d?)[./-]\s*(\d\d?)\s+([1-9]\d?)\s*(편|부)\s*[\]】)]/u.exec(video.title);
    if (!heading) continue;
    const [,year,month,day,number,unit] = heading;
    if ([year,month.padStart(2,'0'),day.padStart(2,'0')].join('-') !== link.date) continue;
    const key = video.channelId + '/' + link.date + '/' + unit;
    if (!series.has(key)) series.set(key, []);
    series.get(key).push({index, part:Number(number), item});
  }
  for (const group of series.values()) {
    if (group.length < 2 || new Set(group.map(row=>row.part)).size < group.length) continue;
    const ordered = [...group].sort((a,b)=>a.part-b.part);
    group.forEach(({index},i)=>{items[index]=ordered[i].item;});
  }
}

// Only a bounded, completed broadcast is projected. This is never a VOD.
export function includeEndedBroadcast(days, month, span, nowMs) {
  const start = Date.parse(span.startAt), end = Date.parse(span.endAt);
  if (!(start > 0 && end > start && end <= nowMs)) return;
  const origin = toKstDate(start);
  const first = Math.max(Date.parse(origin+'T00:00:00+09:00'), Date.parse(month+'-01T00:00:00+09:00'));
  for (let t = first; t < end; t += 86_400_000) {
    const date = toKstDate(t);
    if (!date.startsWith(month+'-')) break;
    let day = days.find(d => d.date === date);
    if (!day) {
      day = {date};
      days.push(day);
    }
    day.status = 'broadcast';
    delete day.reason;
    if (date === origin) {
      day.started = true;
      day.ended = span;
    } else {
      day.overnight = true;
      day.carryovers ??= [];
      if (!day.carryovers.some(row => Date.parse(row.startAt) === start)) {
        day.carryovers.push({ date:origin, ...span });
      }
    }
  }
}

// Monthly observation polls should not rescan every upload when the only
// source is SQLite. A separate replay listing can change independently.
const replayDescriptions = new WeakMap();
async function calendarReplayHints(store, channelId) {
  if (!channelId) return new Map();
  const { sqlite, paths } = store;
  const load = () => officialReplayHints(store, channelId, { includeDetails:true });
  if (!sqlite || sqlite.isTransaction || existsSync(join(paths.stateDir, 'replay-titles.json'))) return load();
  // data_version detects other connections, total_changes includes our writes.
  const { version, changes } = sqlite.prepare(
    'SELECT data_version AS version, total_changes() AS changes FROM pragma_data_version'
  ).get();
  const prev = replayDescriptions.get(sqlite);
  if (prev?.channelId === channelId && prev.version === version && prev.changes === changes) return prev.hints;
  const hints = await load();
  replayDescriptions.set(sqlite, { channelId, version, changes, hints });
  return hints;
}

export async function calendarDays(store, month, nowMs, withdrawnKeys, replayHints) {
  const monthStart = Date.parse(`${month}-01T00:00:00+09:00`);
  const monthEnd = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1) - 9 * 3_600_000;
  const dayMs = 86_400_000;
  const weekMs = 7 * dayMs;
  // Use the same visibility rules for history coverage and day classification.
  const visible = `
    COALESCE(json_extract(br.details_json,'$.withdrawn'), 0) <> 1
    AND NOT EXISTS (
      SELECT 1 FROM dayline_curations dc WHERE dc.withdrawn = 1 AND dc.broadcast_key IN (
        'chzzk:' || br.record_id, 'record:' || br.source || ':' || br.record_id,
        json_extract(br.details_json,'$.broadcastId')))
    AND NOT EXISTS (
      SELECT 1 FROM cva_dayline_availability_state av
      WHERE av.video_key='chzzk:' || br.record_id AND av.availability_status='withdrawn')
    AND NOT EXISTS (
      SELECT 1 FROM dayline_archive_videos v WHERE v.platform='chzzk' AND v.video_id=br.record_id
        AND (v.playback_status='withdrawn' OR json_extract(v.metadata_json,'$.withdrawn')=1))`;
  const [polls, records] = await Promise.all([
    store.DB.prepare('SELECT * FROM live_observation_days WHERE date BETWEEN ? AND ? ORDER BY date')
      .bind(toKstDate(monthStart - weekMs), toKstDate(monthEnd - 1)).all(),
    store.DB.prepare(`
      SELECT br.source, br.record_id, json_extract(br.details_json,'$.broadcastId') AS broadcast_id,
             json_extract(br.details_json,'$.historySource') AS history_source,
             COALESCE(json_extract(details_json,'$.broadcastStartAt'), start_at) AS start_at, end_at, updated_at
      FROM broadcast_records br
      WHERE ended_ms > ? AND ended_ms <= ? AND local_date < ?
        AND ${visible}`).bind(monthStart - weekMs, nowMs, toKstDate(monthEnd + weekMs)).all(),
  ]);
  const byDate = new Map();
  const completed = [];
  for (const row of polls.results) {
    const start = Date.parse(`${row.date}T00:00:00+09:00`);
    if (toKstDate(start) !== row.date) continue;
    let ev;
    try { ev = JSON.parse(row.evidence_json) || {}; } catch { ev = {}; }
    if (ev.broadcast?.endAt && toKstDate(ev.broadcast.startAt) === row.date) completed.push(ev.broadcast);
    if (start < monthStart || start >= monthEnd) continue;
    const end = start + 86_400_000;
    const overnight = Boolean(row.overnight);
    const ids = new Set(Array.isArray(ev.liveIds) ? ev.liveIds.filter(Boolean) : []);
    const status = row.had_open ? 'broadcast' :
      !overnight && ids.size === 0 && coveredOffline(ev, start, end, nowMs) ? 'observed_off' : 'unverified';
    const started = !row.had_open ? false : ev.broadcast || ev.startedHere ? true : overnight ? false : null;
    byDate.set(row.date, {
      date: row.date, status, overnight, started, checkedAtMs: row.checked_at_ms,
      ...(status === 'unverified' ? { reason: end > nowMs ? 'day_not_finished' : 'incomplete_observation' } : {}),
    });
  }
  const carryovers = new Map();
  const origins = new Set();
  const anchors = new Set();
  for (const rec of records.results) {
    if (withdrawnKeys && [rec.record_id, rec.broadcast_id, `${rec.source}:${rec.record_id}`,
      `record:${rec.source}:${rec.record_id}`, `chzzk:${rec.record_id}`].some(key => withdrawnKeys.has(key))) continue;
    const start = Date.parse(rec.start_at), end = Date.parse(rec.end_at);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > nowMs) continue;
    const origin = toKstDate(start);
    origins.add(origin);
    if (rec.source === 'chzzk_vod' || rec.history_source === 'chhez') {
      anchors.add(Date.parse(origin + 'T00:00:00+09:00'));
    }
    const first = Math.max(Date.parse(`${origin}T00:00:00+09:00`), monthStart);
    for (let midnight = first; midnight < Math.min(end, monthEnd); midnight += 86_400_000) {
      const date = toKstDate(midnight);
      const previous = byDate.get(date);
      const overnight = start < midnight;
      if (!overnight && rec.source !== 'collector' && rec.source !== 'youtube_replay' && !previous) continue;
      byDate.set(date, {
        date, status: 'broadcast', started: overnight ? (previous?.started ?? false) : true,
        overnight: Boolean(previous?.overnight || overnight),
        ...(rec.source === 'youtube_replay' && !previous ? { reconstructed: true } : previous?.reconstructed ? { reconstructed: true } : {}),
        checkedAtMs: Math.max(previous?.checkedAtMs || 0, Date.parse(rec.updated_at) || 0),
      });
      if (!overnight) continue;
      if (!carryovers.has(date)) carryovers.set(date, new Map());
      const streams = carryovers.get(date);
      const existing = streams.get(start);
      if (!existing || end > Date.parse(existing.endAt)) {
        streams.set(start, { date: origin, startAt: rec.start_at, endAt: rec.end_at });
      }
    }
  }
  // Only check a partial opening month. The normal window includes a week
  // on either side, so most months can rule this out without another query.
  const first = [...origins].sort()[0];
  if (first?.startsWith(month+'-') && first > month+'-01') {
    const earlier = await store.DB.prepare(`
      SELECT 1 FROM live_observation_days WHERE date < ? AND had_open = 1
      UNION ALL
      SELECT 1 FROM broadcast_records br WHERE br.ended_ms <= ? AND ${visible}
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) WHERE value IN (br.record_id, json_extract(br.details_json,'$.broadcastId'),
            br.source || ':' || br.record_id, 'record:' || br.source || ':' || br.record_id, 'chzzk:' || br.record_id))
      LIMIT 1
    `).bind(first, monthStart - weekMs, JSON.stringify([...(withdrawnKeys || [])])).first();
    if (!earlier) {
      const day = byDate.get(first) || {date:first, status:'broadcast', started:true, overnight:false};
      day.firstRecordedDate = first;
      byDate.set(first, day);
    }
  }
  // Apply a single decision to a whole interval, including month boundaries.
  // A replay title, upload or incomplete poll cannot anchor an inferred day off.
  const days = [...anchors].sort((a,b) => a-b);
  for (let i = 1; i < days.length; ++i) {
    if (days[i] - days[i-1] > weekMs) continue;
    const end = Math.min(days[i], monthEnd);
    for (let offset = Math.max(days[i-1] + dayMs, monthStart); offset < end; offset += dayMs) {
      const date = toKstDate(offset);
      if (offset + dayMs > nowMs || byDate.has(date) || origins.has(date)) continue;
      byDate.set(date, { date, status: 'unverified', reason: 'between_broadcasts', started: false, overnight: false });
    }
  }
  // Public replay listings can disprove a gap assumption. Do not invent a
  // start time or expose a playback link that has never been checked.
  if (!replayHints && store.paths?.configPath && existsSync(store.paths.configPath)) {
    const { streamer } = JSON.parse(await readFile(store.paths.configPath, 'utf8'));
    replayHints = await calendarReplayHints(store, streamer?.youtubeVodChannelId);
  }
  if (replayHints) {
    for (const { date } of replayHints.values()) {
      if (!date.startsWith(month + '-') || date >= toKstDate(nowMs) || origins.has(date)) continue;
      const existing = byDate.get(date);
      if (!existing || existing.reason === 'between_broadcasts') {
        byDate.set(date, { date, status:'unverified', reason:'dated_replay', started:false, overnight:false });
      }
    }
  }
  for (const [date, streams] of carryovers) {
    byDate.get(date).carryovers = [...streams.values()].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  }
  const outcomes = [...byDate.values()];
  for (const span of completed) includeEndedBroadcast(outcomes, month, span, nowMs);
  return outcomes.sort((a, b) => a.date.localeCompare(b.date));
}

export async function exportStaticSite({
  workspace,
  outDir,
  basePath = '',
  nowMs = Date.now(),
  rootDir = undefined,
  baselineManifest = '',
  allowShrink = false,
  omitMetaCsp = false,
  includePagesHeaders = true,
  includePublicSeed = true,
  compressImages = true,
} = {}) {
  const paths = resolveWorkspacePaths(workspace);
  const engine = await loadSharedEngine(rootDir);
  const normalizedBase = normalizeBasePath(basePath);
  const targetOutDir = resolve(String(outDir || join(paths.root, 'dist-static')));
  const baseline = allowShrink ? null : await resolveBaseline(baselineManifest, targetOutDir);
  const stagingDir = join(dirname(targetOutDir), `.cva-dayline-export-staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  const store = await openDaylineStore(workspace, { rootDir });
  try {
    const withdrawnKeys = await collectWithdrawnKeys(store);

    let channelPack = null;
    let meetServiceUrl;
    const cfgPath = join(paths.channelPackDir, 'streamer.config.json');
    if (existsSync(cfgPath)) {
      const [streamer, taxonomy, curation] = await Promise.all([
        readFile(join(paths.channelPackDir, 'streamer.config.json'), 'utf8').then(JSON.parse),
        readFile(join(paths.channelPackDir, 'taxonomy.json'), 'utf8').then(JSON.parse),
        readFile(join(paths.channelPackDir, 'curation-overrides.json'), 'utf8').then(JSON.parse),
      ]);
      const scoringPath = join(paths.channelPackDir, 'scoring-profile.json');
      const scoringProfile = existsSync(scoringPath)
        ? await readFile(scoringPath, 'utf8').then(JSON.parse)
        : null;
      const skinPath = join(paths.channelPackDir, 'skin.json');
      const skin = existsSync(skinPath)
        ? await readFile(skinPath, 'utf8').then(JSON.parse)
        : null;
      const { meetServiceRoot } = await import(pathToFileURL(join(engine.layout.viewerTemplateDir, 'meet/service-address.js')).href);
      meetServiceUrl = meetServiceRoot(streamer.meetServiceUrl)?.href;
      channelPack = engine.channelPackLib.normalizeChannelPack({
        schemaVersion: 1,
        streamer,
        taxonomy,
        curation,
        ...(scoringProfile ? { scoringProfile } : {}),
        ...(skin ? { skin } : {}),
      });
    }

    await syncWorkspaceViewerAssets(paths.root, { rootDir }).catch(() => {});
    await mkdir(stagingDir, { recursive: true });
    const referencedAssetNames = new Set();
    const rawAvatar = String(channelPack?.streamer?.brandAvatar || '').trim();
    if (rawAvatar) referencedAssetNames.add(rawAvatar.split('/').pop());
    const rawSticker = String(channelPack?.streamer?.heroSticker || '').trim();
    if (rawSticker) referencedAssetNames.add(rawSticker.split('/').pop());
    if (existsSync(paths.webDir)) {
      await copyStaticViewerTree(paths.webDir, stagingDir, normalizedBase, { omitMetaCsp, referencedAssetNames });
    }

    channelPack = await withReviewedGames(store, channelPack);
    const publicPack = engine.channelPackLib.publicChannelPack(channelPack);
    if (meetServiceUrl) publicPack.streamer.meetServiceUrl = meetServiceUrl;
    await writeChannelPackFiles([join(stagingDir, 'channel-pack')], publicPack);
    const skinPalette = engine.channelPackLib?.resolveAccessibleSkinPalette
      ? engine.channelPackLib.resolveAccessibleSkinPalette(publicPack?.skin || null)
      : null;
    await writeFile(
      join(stagingDir, 'manifest.webmanifest'),
      buildWebManifestForPack(publicPack, { basePath: normalizedBase, skinPalette }),
      'utf8',
    );
    const imageCompression = compressImages
      ? await compressStagingImages(join(stagingDir, 'images'), engine)
      : { compressed: 0, savedBytes: 0, available: false };

    const dataDir = join(stagingDir, 'data');
    const recordsDir = join(dataDir, 'records');
    await mkdir(recordsDir, { recursive: true });

    const writtenFiles = {};
    async function writeJsonArtifact(relPosix, obj) {
      const encoded = JSON.stringify(obj) + '\n';
      const target = join(stagingDir, relPosix);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, encoded, 'utf8');
      writtenFiles[relPosix] = sha256Hex(encoded);
    }

    // 1. Discover years across broadcast_records and period corpus.
    const yearsSet = new Set();
    const { results: startMonthRows } = await store.DB.prepare(
      `SELECT DISTINCT substr(local_date, 1, 7) AS month FROM broadcast_records WHERE ended_ms <= ? ORDER BY month ASC`
    ).bind(nowMs).all();
    for (const r of startMonthRows || []) {
      const yr = String(r.month || '').slice(0, 4);
      if (/^20\d{2}$/.test(yr)) yearsSet.add(yr);
    }
    const { results: relYrRows } = await store.DB.prepare(
      `SELECT DISTINCT substr(local_date, 1, 4) AS yr FROM dayline_archive_relations ORDER BY yr ASC`
    ).all();
    for (const r of relYrRows || []) {
      const yr = String(r.yr || '');
      if (/^20\d{2}$/.test(yr)) yearsSet.add(yr);
    }
    const stagingImagesDir = join(stagingDir, 'images');
    const webImagesDir = join(paths.webDir, 'images');
    const templateImagesDir = join(engine.layout.viewerTemplateDir, 'images');
    const hasExportImageFile = (imgId) => hasArtworkFileOnDisk(imgId, stagingImagesDir, webImagesDir, templateImagesDir);
    const fullPeriod = filterPayloadTombstones(
      await engine.periodApi.publicPeriod(
        store.DB,
        new URLSearchParams({ from: '2018-01-01', end: '2035-12-31' }),
        nowMs,
        null,
        { ...(channelPack ? { channelPack } : {}), hasImageFile: hasExportImageFile },
      ),
      withdrawnKeys,
    );

    for (const b of fullPeriod.broadcasts || []) {
      const yr = String(b.broadcastDate || b.date || b.startedAt || '').slice(0, 4);
      if (/^20\d{2}$/.test(yr)) yearsSet.add(yr);
    }
    const years = [...yearsSet].sort();

    // 2. Write recent index (12m default window) + year-sharded archives in compact wire format.
    const recent12mRaw = filterPayloadTombstones(
      await engine.periodApi.publicPeriod(
        store.DB,
        new URLSearchParams({ months: '12' }),
        nowMs,
        null,
        { ...(channelPack ? { channelPack } : {}), hasImageFile: hasExportImageFile },
      ),
      withdrawnKeys,
    );
    const counts = {
      broadcasts: (recent12mRaw.broadcasts || []).length,
      edits: (recent12mRaw.editCandidates || []).length,
      shorts: (recent12mRaw.shortCandidates || []).length,
      replays: (recent12mRaw.replayCandidates || []).length,
      activities: (recent12mRaw.events || []).length,
    };
    const recentPayload = engine.periodApi.compactPeriodPayload(recent12mRaw);
    await writeJsonArtifact('data/period-index.json', {
      ...recentPayload,
      archiveYears: years,
      sharded: true,
    });

    for (const yr of years) {
      const yearPayload = engine.periodApi.compactPeriodPayload(filterPayloadTombstones(
        await engine.periodApi.publicPeriod(
          store.DB,
          new URLSearchParams({ from: `${yr}-01-01`, end: `${yr}-12-31` }),
          nowMs,
          null,
          { ...(channelPack ? { channelPack } : {}), hasImageFile: hasExportImageFile },
        ),
        withdrawnKeys,
      ));
      await writeJsonArtifact(`data/period-archive-${yr}.json`, {
        ...yearPayload,
        year: yr,
      });
    }

    // 3. Export archive search corpus cleanly without withdrawn tombstones.
    const archiveItems = [];
    let archiveFacets = { activities: [], categories: [] };
    let archiveCorpusRevision = null;
    let cursor = null;
    do {
      const q = new URLSearchParams({ kind: 'all', limit: '50', from: '2018-01-01', to: '2099-12-31' });
      if (cursor) q.set('cursor', cursor);
      const page = await engine.archiveApi.publicArchive(
        store.DB,
        q,
        nowMs,
        channelPack ? { channelPack } : {},
      );
      if (!archiveCorpusRevision && page.corpusRevision) archiveCorpusRevision = page.corpusRevision;
      if (page.facets && !archiveFacets.activities.length && !archiveFacets.categories.length) {
        archiveFacets = {
          activities: page.facets.activities || [],
          categories: page.facets.categories || [],
        };
      }
      for (const item of page.items || []) {
        if (item.kind === 'video') {
          if (withdrawnKeys.has(item.key) || withdrawnKeys.has(`${item.video?.platform}:${item.video?.videoId}`)) {
            continue;
          }
          if (item.video?.withdrawn === true || item.video?.playbackStatus === 'withdrawn') continue;
        } else if (item.kind === 'summary') {
          if (
            withdrawnKeys.has(item.key)
            || withdrawnKeys.has(`chzzk:${item.summary?.videoNo}`)
            || item.summary?.withdrawn === true
          ) {
            continue;
          }
          if (Array.isArray(item.summary?.scenes)) {
            item.summary.scenes = item.summary.scenes.filter((s) => engine.archiveApi.isPublicScene(s, { withdrawnKeys }));
          }
        } else if (item.kind === 'record') {
          if (item.withdrawn === true || withdrawnKeys.has(item.key) || withdrawnKeys.has(`${item.record?.source}:${item.record?.id}`) || (item.record?.id && withdrawnKeys.has(item.record.id))) {
            continue;
          }
          item.links = stripWithdrawnFromRecordLinks(item.links, withdrawnKeys);
        }
        archiveItems.push(sanitizePublicArchiveItem(item, engine));
      }
      cursor = page.nextCursor;
    } while (cursor);
    orderCalendarReplays(archiveItems);
    await writeJsonArtifact('data/archive-index.json', {
      items: archiveItems,
      total: archiveItems.length,
      corpusRevision: archiveCorpusRevision || recentPayload?.corpusRevision || null,
      facets: archiveFacets,
    });

    // 4. Sharded monthly records.
    const { results: otherMonthRows } = await store.DB.prepare(
      `SELECT strftime('%Y-%m', (ended_ms-1)/1000, 'unixepoch', '+9 hours') AS month
       FROM broadcast_records WHERE ended_ms <= ?
       UNION SELECT substr(date, 1, 7) FROM live_observation_days WHERE checked_at_ms <= ?`
    ).bind(nowMs, nowMs).all();
    const months = [...new Set([...startMonthRows, ...otherMonthRows].map(r => r.month))]
      .filter(month => /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month))
      .sort();
    const isGreetingOrEmpty = (t) => {
      const s = String(t || '').trim();
      return !s || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|ㅎㅇ|하이|안녕(?:하세요|하세기|하세욤)?|안뇽|방제\s*미정|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(s);
    };
    const isRealTitle = (t) => {
      const s = String(t || '').trim();
      return Boolean(s && !/^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보)$/.test(s));
    };
    const exportedMonths = [];
    const replayHints = await calendarReplayHints(store, channelPack?.streamer?.youtubeVodChannelId);
    for (const month of months) {
      let recRows;
      try {
        ({ results: recRows } = await store.DB.prepare(`
          SELECT source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
                 title, category, visual_json AS visualJson, details_json AS detailsJson, updated_at AS updatedAt,
                 (SELECT dc.display_title FROM dayline_curations dc WHERE dc.withdrawn = 0 AND dc.broadcast_key IN ('chzzk:' || broadcast_records.record_id, 'record:' || broadcast_records.source || ':' || broadcast_records.record_id, COALESCE(json_extract(broadcast_records.details_json, '$.broadcastId'), '')) ORDER BY dc.manager_locked DESC, (CASE WHEN dc.curation_source IN ('manager','llm_blind','hybrid') THEN 1 ELSE 0 END) DESC, dc.updated_at DESC LIMIT 1) AS curatedTitle,
                 (SELECT av.title FROM dayline_archive_videos av WHERE av.platform = 'chzzk' AND av.video_id = broadcast_records.record_id AND COALESCE(av.playback_status, '') <> 'withdrawn' LIMIT 1) AS vodTitle,
                 (SELECT da.title FROM dayline_activity_memberships am JOIN dayline_activities da ON da.activity_id = am.activity_id WHERE da.withdrawn = 0 AND am.participation_role = 'actual_participation' AND da.activity_type IN ('server','tournament') AND am.broadcast_key IN ('chzzk:' || broadcast_records.record_id, 'record:' || broadcast_records.source || ':' || broadcast_records.record_id, COALESCE(json_extract(broadcast_records.details_json, '$.broadcastId'), '')) ORDER BY CASE da.activity_type WHEN 'server' THEN 0 ELSE 1 END, am.is_actual_participation DESC, da.updated_at DESC LIMIT 1) AS activityTitle,
                 (SELECT da.activity_type FROM dayline_activity_memberships am JOIN dayline_activities da ON da.activity_id = am.activity_id WHERE da.withdrawn = 0 AND am.participation_role = 'actual_participation' AND da.activity_type IN ('server','tournament') AND am.broadcast_key IN ('chzzk:' || broadcast_records.record_id, 'record:' || broadcast_records.source || ':' || broadcast_records.record_id, COALESCE(json_extract(broadcast_records.details_json, '$.broadcastId'), '')) ORDER BY CASE da.activity_type WHEN 'server' THEN 0 ELSE 1 END, am.is_actual_participation DESC, da.updated_at DESC LIMIT 1) AS activityType
          FROM broadcast_records WHERE local_date LIKE ? AND ended_ms <= ? AND COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1
          ORDER BY start_at ASC LIMIT 2000
        `).bind(month + '-%', nowMs).all());
      } catch {
        ({ results: recRows } = await store.DB.prepare(`
          SELECT source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
                 title, category, visual_json AS visualJson, details_json AS detailsJson, updated_at AS updatedAt
          FROM broadcast_records WHERE local_date LIKE ? AND ended_ms <= ? AND COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1
          ORDER BY start_at ASC LIMIT 2000
        `).bind(month + '-%', nowMs).all());
      }
      const records = (recRows || []).map(({ visualJson, detailsJson, curatedTitle, vodTitle, activityTitle, activityType, ...r }) => {
        const details = JSON.parse(detailsJson || '{}');
        if (details.withdrawn === true || withdrawnKeys.has(r.id) || withdrawnKeys.has(`${r.source}:${r.id}`) || (details.broadcastId && withdrawnKeys.has(details.broadcastId))) {
          return null;
        }
        const cTitle = isRealTitle(curatedTitle) ? String(curatedTitle).trim() : '';
        const vTitle = isRealTitle(vodTitle) ? String(vodTitle).trim() : '';
        const aTitle = typeof activityTitle === 'string' && activityTitle.trim() ? activityTitle.trim() : '';
        const aType = typeof activityType === 'string' && activityType.trim() ? activityType.trim() : '';
        const visual = JSON.parse(visualJson || '{}');
        const rawTitle = r.title;
        let resolvedTitle = rawTitle;
        if (cTitle && (cTitle !== rawTitle || isGreetingOrEmpty(rawTitle))) resolvedTitle = cTitle;
        else if (vTitle && isGreetingOrEmpty(rawTitle)) resolvedTitle = vTitle;
        else if (!isRealTitle(rawTitle) && (cTitle || vTitle)) resolvedTitle = cTitle || vTitle;
        return {
          ...r,
          ...engine.archiveApi.sanitizePublicRecordDetails(details),
          clockKnown: details.clockKnown !== false,
          ...(details.uploadDateInferred === true ? { uploadDateInferred: true } : {}),
          ...(details.recoveredFromDeletedChzzk || r.source === 'youtube_replay' ? { reconstructed: true } : {}),
          visual,
          links: stripWithdrawnFromRecordLinks(details.links || [], withdrawnKeys),
          ...recordGameLabel(r, details, channelPack, visual),
          title: resolvedTitle,
          ...(resolvedTitle !== rawTitle ? { rawTitle } : {}),
          ...(cTitle ? { displayTitle: cTitle } : {}),
          ...(aTitle ? { activityTitle: aTitle } : {}),
          ...(aType ? { activityType: aType } : {}),
        };
      }).filter(Boolean);
      const days = (await calendarDays(store, month, nowMs, withdrawnKeys, replayHints)).map(day => ({
        date: day.date, status: day.status, overnight: day.overnight, started: day.started,
        ...(day.firstRecordedDate ? { firstRecordedDate: day.firstRecordedDate } : {}),
        ...(day.reconstructed ? { reconstructed: true } : {}),
        ...(['between_broadcasts','dated_replay'].includes(day.reason) ? { reason: day.reason } : {}),
        ...(day.carryovers ? { carryovers: day.carryovers.map(({ date, endAt }) => ({ date, endAt })) } : {}),
      }));
      await writeJsonArtifact(`data/records/${month}.json`, {
        month,
        records,
        days,
      });
      exportedMonths.push(month);
    }

    // 5. Schedule, public-schedule.json, schedule.ics & Game artwork.
    const schedRow = await store.DB.prepare(
      'SELECT draft_version, draft_json, published_version, published_json, published_at FROM schedule_state WHERE id = 1'
    ).first();
    const publishedSchedule = schedRow?.published_json ? sanitizeScheduleLinks(JSON.parse(schedRow.published_json), withdrawnKeys) : null;
    await writeJsonArtifact('data/schedule.json', {
      schedule: publishedSchedule,
      version: schedRow?.published_version || 0,
      publishedAt: schedRow?.published_at || null,
    });
    if (engine.publicScheduleFeed) {
      const publicFeed = await engine.publicScheduleFeed.buildPublicScheduleFeed(store.DB, {
        streamer: channelPack?.streamer?.name || 'Creator',
        slug: channelPack?.streamer?.slug || 'creator',
        channelId: channelPack?.streamer?.channelId || '',
        publicUrl: channelPack?.streamer?.publicOrigin || '',
        nowMs,
      });
      await writeJsonArtifact('data/public-schedule.json', publicFeed);
      await writeJsonArtifact('public-schedule.json', publicFeed);
      const icsText = engine.publicScheduleFeed.buildScheduleIcs(publicFeed, { nowMs });
      await writeFile(join(stagingDir, 'schedule.ics'), icsText, 'utf8');
      writtenFiles['schedule.ics'] = sha256Hex(icsText);
    }

    const { results: artworkRows } = await store.DB.prepare(
      'SELECT game_name AS name, image_id AS imageId FROM schedule_game_artwork ORDER BY game_key'
    ).all();
    const presentArtwork = (artworkRows || []).filter((row) => hasExportImageFile(row?.imageId));
    let exportedArtwork = presentArtwork;
    try {
      const contentHelpers = await import(pathToFileURL(join(engine.layout.viewerTemplateDir, 'content.js')).href);
      const mergedMap = new Map();
      for (const row of exportedArtwork) {
        const key = contentHelpers.gameArtworkKey(row?.name || '');
        if (key && row?.imageId && hasExportImageFile(row.imageId) && !mergedMap.has(key)) {
          mergedMap.set(key, { name: row.name, imageId: row.imageId });
        }
      }
      for (const ev of publishedSchedule?.events || []) {
        if (!ev || ev.kind === 'off' || !ev.visual?.imageId || contentHelpers.isSharedArtwork(ev.visual.imageId)) continue;
        if (!hasExportImageFile(ev.visual.imageId)) continue;
        const name = contentHelpers.normalizeGameName(ev.gameName || ev.visual?.displayName || contentHelpers.extractNamedActivityPrefix(ev.title || ''));
        const key = name ? contentHelpers.gameArtworkKey(name) : '';
        if (key && !contentHelpers.sharedGameArtwork(name) && !mergedMap.has(key)) {
          mergedMap.set(key, { name, imageId: ev.visual.imageId });
        }
      }
      exportedArtwork = [...mergedMap.values()];
    } catch { /* fallback to explicit disk-verified artworkRows */ }
    await writeJsonArtifact('data/game-artwork.json', { games: exportedArtwork });

    // 6. Cloudflare Pages _headers.
    const meetCsp = `${STATIC_CSP.replace("connect-src 'self';", "connect-src 'self' https:;")} frame-ancestors 'none';`;
    const cafeCsp = `${STATIC_CSP} frame-ancestors 'self' https://cafe.naver.com https://*.cafe.naver.com https://m.cafe.naver.com;`;
    const headersContent = [
      '/*',
      '  X-Content-Type-Options: nosniff',
      '  X-Frame-Options: DENY',
      '  Referrer-Policy: strict-origin-when-cross-origin',
      '  Permissions-Policy: geolocation=(), microphone=(), camera=()',
      `  Content-Security-Policy: ${STATIC_CSP} frame-ancestors 'none';`,
      '',
      '/cafe.html',
      '  ! X-Frame-Options',
      '  ! Content-Security-Policy',
      `  Content-Security-Policy: ${cafeCsp}`,
      '',
      '/meet/*',
      '  ! Content-Security-Policy',
      `  Content-Security-Policy: ${meetCsp}`,
      '',
      '/data/period-archive-*.json',
      '  Cache-Control: public, max-age=3600',
      '',
      '/data/manifest.json',
      '  Cache-Control: public, max-age=60',
      '',
      '/schedule.ics',
      '  Content-Type: text/calendar; charset=utf-8',
      '  Cache-Control: public, max-age=300',
      '',
    ].join('\n');
    if (includePagesHeaders) {
      await writeFile(join(stagingDir, '_headers'), headersContent, 'utf8');
    }

    // 7. Write sanitized gzipped public-seed.json.gz (0-secret, non-withdrawn SQLite snapshot for CI hydration).
    const [
      { results: seedRecords },
      { results: seedVideos },
      { results: seedRelations },
      { results: seedObservations },
      { results: seedIntervals },
      { results: seedActivities },
      { results: seedMemberships },
      { results: seedCurations },
      { results: seedWithdrawnHashes },
      { results: seedImages },
    ] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, visual_json, details_json
         FROM broadcast_records WHERE COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1 ORDER BY ended_ms ASC`,
      ).all(),
      store.DB.prepare(
        `SELECT platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status
         FROM dayline_archive_videos
         WHERE COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(match_status, '') <> 'held'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1`,
      ).all(),
      store.DB.prepare(
        `SELECT r.platform, r.video_id, r.local_date, r.relation, r.source_url, r.evidence
         FROM dayline_archive_relations r
         JOIN dayline_archive_videos v ON v.platform = r.platform AND v.video_id = r.video_id
         WHERE COALESCE(v.playback_status, '') <> 'withdrawn'
           AND COALESCE(v.match_status, '') <> 'held'
           AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1`,
      ).all(),
      store.DB.prepare(
        `SELECT o.platform, o.video_id, o.observed_at, o.source_id, o.view_count, o.like_count, o.comment_count, o.most_replayed_json, o.raw_sha256
         FROM dayline_video_observations o
         JOIN dayline_archive_videos v ON v.platform = o.platform AND v.video_id = o.video_id
         WHERE COALESCE(v.playback_status, '') <> 'withdrawn'
           AND COALESCE(v.match_status, '') <> 'held'
           AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1`,
      ).all(),
      store.DB.prepare(
        `SELECT iv.interval_id, iv.edit_platform, iv.edit_video_id, iv.source_platform, iv.source_video_id, iv.broadcast_id, iv.source_id,
                iv.reference_asset_id, iv.edit_start_sec, iv.edit_end_sec, iv.source_start_sec, iv.source_end_sec,
                iv.attribution_tier, iv.assembly_job_id, iv.assembly_revision, iv.media_signature, iv.status, iv.updated_at
         FROM dayline_vodmatch_intervals iv
         LEFT JOIN dayline_archive_videos ev ON ev.platform = iv.edit_platform AND ev.video_id = iv.edit_video_id
         LEFT JOIN dayline_archive_videos sv ON sv.platform = iv.source_platform AND sv.video_id = iv.source_video_id
         WHERE iv.status = 'verified'
           AND COALESCE(iv.attribution_tier, '') <> 'held_media_mismatch'
           AND COALESCE(ev.playback_status, '') <> 'withdrawn'
           AND COALESCE(ev.match_status, '') <> 'held'
           AND COALESCE(json_extract(ev.metadata_json, '$.withdrawn'), 0) <> 1
           AND COALESCE(sv.playback_status, '') <> 'withdrawn'
           AND COALESCE(sv.match_status, '') <> 'held'
           AND COALESCE(json_extract(sv.metadata_json, '$.withdrawn'), 0) <> 1`,
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at
         FROM dayline_activities WHERE withdrawn = 0`,
      ).all(),
      store.DB.prepare(
        `SELECT m.activity_id, m.broadcast_key, m.local_date, m.participation_role, m.is_actual_participation, m.evidence, m.source_ids_json, m.updated_at
         FROM dayline_activity_memberships m
         JOIN dayline_activities a ON a.activity_id = m.activity_id
         WHERE a.withdrawn = 0`,
      ).all(),
      store.DB.prepare(
        `SELECT broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch,
                scenes_json, game_chapters_json, score_snapshot_json, NULL AS llm_proposal_json, manager_locked, withdrawn, updated_at
         FROM dayline_curations WHERE withdrawn = 0`,
      ).all(),
      store.DB.prepare(
        `SELECT key_hash FROM cva_dayline_withdrawn_hashes`,
      ).all().catch(() => ({ results: [] })),
      store.DB.prepare(
        `SELECT id, mime, size, published, created_at FROM schedule_images WHERE published = 1`,
      ).all().catch(() => ({ results: [] })),
    ]);
    const cleanPublishedJson = publishedSchedule ? JSON.stringify(publishedSchedule) : null;
    const withdrawnHashSet = new Set((seedWithdrawnHashes || []).map((r) => String(r.key_hash || '').trim()).filter(Boolean));
    for (const wk of withdrawnKeys) {
      withdrawnHashSet.add(hashWithdrawnKey(wk));
    }
    const seedPackMeta = (channelPack?.skin || channelPack?.scoringProfile)
      ? {
          ...(channelPack?.skin ? { skin: channelPack.skin } : {}),
          ...(channelPack?.scoringProfile ? { scoringProfile: channelPack.scoringProfile } : {}),
        }
      : null;
    const publicSeed = {
      schema: 'cva-dayline.public-seed.v1',
      generatedAt: new Date(nowMs).toISOString(),
      counts,
      ...(seedPackMeta ? { channelPack: seedPackMeta } : {}),
      tables: {
        broadcastRecords: publicSeedRecords(seedRecords, withdrawnKeys, engine),
        archiveVideos: (seedVideos || [])
          .filter((v) => !withdrawnKeys.has(v.video_id) && !withdrawnKeys.has(`${v.platform}:${v.video_id}`))
          .map((v) => sanitizeSeedVideoRow(v, engine)),
        archiveRelations: (seedRelations || []).filter((r) => !withdrawnKeys.has(r.video_id) && !withdrawnKeys.has(`${r.platform}:${r.video_id}`)),
        videoObservations: (seedObservations || []).filter((o) => !withdrawnKeys.has(o.video_id) && !withdrawnKeys.has(`${o.platform}:${o.video_id}`)),
        vodmatchIntervals: (seedIntervals || []).filter((iv) => (
          !withdrawnKeys.has(iv.edit_video_id)
          && !withdrawnKeys.has(`${iv.edit_platform}:${iv.edit_video_id}`)
          && !withdrawnKeys.has(iv.source_video_id)
          && !withdrawnKeys.has(`${iv.source_platform}:${iv.source_video_id}`)
        )),
        activities: seedActivities || [],
        activityMemberships: seedMemberships || [],
        curations: sanitizePublicSeedCurations(seedCurations, withdrawnKeys, engine),
        scheduleState: publishedSchedule ? {
          draft_version: schedRow?.published_version || 0,
          draft_json: cleanPublishedJson,
          published_version: schedRow?.published_version || 0,
          published_json: cleanPublishedJson,
          published_at: schedRow?.published_at || null,
        } : null,
        gameArtwork: presentArtwork,
        scheduleImages: (seedImages || []).filter((row) => hasExportImageFile(row.id)),
        withdrawnKeyHashes: [...withdrawnHashSet].sort(),
      },
    };
    checkPublication(baseline, publicSeed, withdrawnKeys, seedRecords || []);
    const seedGz = gzipSync(Buffer.from(JSON.stringify(publicSeed), 'utf8'));
    if (includePublicSeed) {
      await writeFile(join(dataDir, 'public-seed.json.gz'), seedGz);
      writtenFiles['data/public-seed.json.gz'] = sha256Hex(seedGz);
    }

    // 8. Write atomic manifest.json LAST matching DaylineDataSource shards contract.
    const corpusRevision = await engine.discoveryStore.computeCorpusRevision(store.DB);
    const numericYears = years.map((yr) => Number(yr)).filter((n) => Number.isFinite(n));
    const manifest = {
      schema: 'cva-dayline.static-manifest.v1',
      basePath: normalizedBase,
      sharded: true,
      shards: {
        periodIndex: 'period-index.json',
        indexYear: null,
        periodYears: numericYears,
      },
      corpusRevision,
      archiveYears: years,
      recordMonths: exportedMonths,
      counts,
      withdrawnFilteredCount: withdrawnKeys.size,
      exportedAt: new Date(nowMs).toISOString(),
      files: writtenFiles,
    };
    await writeFile(join(dataDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    // Verify 0 Studio/Admin/Collab files were emitted into static output.
    for (const relPath of Object.keys(writtenFiles)) {
      if (/(?:^|\/)(?:admin|collab|studio)(?:\/|$)/i.test(relPath)) {
        throw new Error(`STATIC_EXPORT_FORBIDDEN_INTERNAL_ASSET:${relPath}`);
      }
    }

    await mkdir(dirname(targetOutDir), { recursive: true });
    await rm(targetOutDir, { recursive: true, force: true });
    await rename(stagingDir, targetOutDir);
    const wsSeedDir = join(paths.root, 'seed');
    await mkdir(wsSeedDir, { recursive: true }).catch(() => {});
    await writeFile(join(wsSeedDir, 'public-seed.json.gz'), seedGz).catch(() => {});

    return {
      ok: true,
      outDir: targetOutDir,
      basePath: normalizedBase,
      imageCompression,
      manifest,
    };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    store.close();
  }
}

export async function refreshWorkspaceSeedSnapshot(workspaceDir, { nowMs = Date.now(), rootDir = undefined } = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const engine = await loadSharedEngine(rootDir);
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const withdrawnKeys = await collectWithdrawnKeys(store);
    const schedRow = await store.DB.prepare(
      'SELECT draft_version, draft_json, published_version, published_json, published_at FROM schedule_state WHERE id = 1',
    ).first().catch(() => null);
    const [
      { results: seedRecords },
      { results: seedVideos },
      { results: seedRelations },
      { results: seedObservations },
      { results: seedIntervals },
      { results: seedActivities },
      { results: seedMemberships },
      { results: seedCurations },
      { results: seedArtwork },
      { results: seedImages },
      { results: seedWithdrawnHashes },
    ] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, visual_json, details_json
         FROM broadcast_records WHERE COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1 ORDER BY ended_ms ASC`,
      ).all(),
      store.DB.prepare(
        `SELECT platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status
         FROM dayline_archive_videos
         WHERE COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(match_status, '') <> 'held'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1`,
      ).all(),
      store.DB.prepare(
        `SELECT r.platform, r.video_id, r.local_date, r.relation, r.source_url, r.evidence
         FROM dayline_archive_relations r
         JOIN dayline_archive_videos v ON v.platform = r.platform AND v.video_id = r.video_id
         WHERE COALESCE(v.playback_status, '') <> 'withdrawn'
           AND COALESCE(v.match_status, '') <> 'held'
           AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1`,
      ).all(),
      store.DB.prepare(
        `SELECT o.platform, o.video_id, o.observed_at, o.source_id, o.view_count, o.like_count, o.comment_count, o.most_replayed_json, o.raw_sha256
         FROM dayline_video_observations o
         JOIN dayline_archive_videos v ON v.platform = o.platform AND v.video_id = o.video_id
         WHERE COALESCE(v.playback_status, '') <> 'withdrawn'
           AND COALESCE(v.match_status, '') <> 'held'
           AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1`,
      ).all(),
      store.DB.prepare(
        `SELECT iv.interval_id, iv.edit_platform, iv.edit_video_id, iv.source_platform, iv.source_video_id, iv.broadcast_id, iv.source_id,
                iv.reference_asset_id, iv.edit_start_sec, iv.edit_end_sec, iv.source_start_sec, iv.source_end_sec,
                iv.attribution_tier, iv.assembly_job_id, iv.assembly_revision, iv.media_signature, iv.status, iv.updated_at
         FROM dayline_vodmatch_intervals iv
         LEFT JOIN dayline_archive_videos ev ON ev.platform = iv.edit_platform AND ev.video_id = iv.edit_video_id
         LEFT JOIN dayline_archive_videos sv ON sv.platform = iv.source_platform AND sv.video_id = iv.source_video_id
         WHERE iv.status = 'verified'
           AND COALESCE(iv.attribution_tier, '') <> 'held_media_mismatch'
           AND COALESCE(ev.playback_status, '') <> 'withdrawn'
           AND COALESCE(ev.match_status, '') <> 'held'
           AND COALESCE(json_extract(ev.metadata_json, '$.withdrawn'), 0) <> 1
           AND COALESCE(sv.playback_status, '') <> 'withdrawn'
           AND COALESCE(sv.match_status, '') <> 'held'
           AND COALESCE(json_extract(sv.metadata_json, '$.withdrawn'), 0) <> 1`,
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at
         FROM dayline_activities WHERE withdrawn = 0`,
      ).all(),
      store.DB.prepare(
        `SELECT m.activity_id, m.broadcast_key, m.local_date, m.participation_role, m.is_actual_participation, m.evidence, m.source_ids_json, m.updated_at
         FROM dayline_activity_memberships m
         JOIN dayline_activities a ON a.activity_id = m.activity_id
         WHERE a.withdrawn = 0`,
      ).all(),
      store.DB.prepare(
        `SELECT broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch,
                scenes_json, game_chapters_json, score_snapshot_json, NULL AS llm_proposal_json, manager_locked, withdrawn, updated_at
         FROM dayline_curations WHERE withdrawn = 0`,
      ).all(),
      store.DB.prepare(`SELECT game_key, game_name, image_id FROM schedule_game_artwork ORDER BY game_key`).all().catch(() => ({ results: [] })),
      store.DB.prepare(`SELECT id, mime, size, published, created_at FROM schedule_images WHERE published = 1`).all().catch(() => ({ results: [] })),
      store.DB.prepare(`SELECT key_hash FROM cva_dayline_withdrawn_hashes`).all().catch(() => ({ results: [] })),
    ]);

    const imageDirs = [join(paths.webDir, 'images'), join(engine.layout.viewerTemplateDir, 'images')];
    const cleanPublished = schedRow?.published_json
      ? sanitizeScheduleLinks(JSON.parse(schedRow.published_json), withdrawnKeys)
      : null;
    const cleanPublishedJson = cleanPublished ? JSON.stringify(cleanPublished) : null;
    const hashSet = new Set((seedWithdrawnHashes || []).map((r) => String(r.key_hash || '').trim()).filter(Boolean));
    for (const wk of withdrawnKeys) hashSet.add(hashWithdrawnKey(wk));

    const skinPath = join(paths.channelPackDir, 'skin.json');
    const scoringPath = join(paths.channelPackDir, 'scoring-profile.json');
    let seedSkin = null;
    let seedScoring = null;
    if (existsSync(skinPath)) { try { seedSkin = JSON.parse(await readFile(skinPath, 'utf8')); } catch { seedSkin = null; } }
    if (existsSync(scoringPath)) { try { seedScoring = JSON.parse(await readFile(scoringPath, 'utf8')); } catch { seedScoring = null; } }
    const seedPackMeta = (seedSkin || seedScoring)
      ? { ...(seedSkin ? { skin: seedSkin } : {}), ...(seedScoring ? { scoringProfile: seedScoring } : {}) }
      : null;

    const filteredRecords = publicSeedRecords(seedRecords, withdrawnKeys, engine);
    const publicSeed = {
      schema: 'cva-dayline.public-seed.v1',
      generatedAt: new Date(nowMs).toISOString(),
      counts: {
        broadcasts: filteredRecords.length,
        edits: (seedVideos || []).filter((v) => v.video_kind === 'youtube_edit').length,
        activities: (seedActivities || []).length,
      },
      ...(seedPackMeta ? { channelPack: seedPackMeta } : {}),
      tables: {
        broadcastRecords: filteredRecords,
        archiveVideos: (seedVideos || [])
          .filter((v) => !withdrawnKeys.has(v.video_id) && !withdrawnKeys.has(`${v.platform}:${v.video_id}`))
          .map((v) => sanitizeSeedVideoRow(v, engine)),
        archiveRelations: (seedRelations || []).filter((r) => !withdrawnKeys.has(r.video_id) && !withdrawnKeys.has(`${r.platform}:${r.video_id}`)),
        videoObservations: (seedObservations || []).filter((o) => !withdrawnKeys.has(o.video_id) && !withdrawnKeys.has(`${o.platform}:${o.video_id}`)),
        vodmatchIntervals: (seedIntervals || []).filter((iv) => (
          !withdrawnKeys.has(iv.edit_video_id)
          && !withdrawnKeys.has(`${iv.edit_platform}:${iv.edit_video_id}`)
          && !withdrawnKeys.has(iv.source_video_id)
          && !withdrawnKeys.has(`${iv.source_platform}:${iv.source_video_id}`)
        )),
        activities: seedActivities || [],
        activityMemberships: seedMemberships || [],
        curations: sanitizePublicSeedCurations(seedCurations, withdrawnKeys, engine),
        scheduleState: cleanPublished ? {
          draft_version: schedRow?.published_version || 0,
          draft_json: cleanPublishedJson,
          published_version: schedRow?.published_version || 0,
          published_json: cleanPublishedJson,
          published_at: schedRow?.published_at || null,
        } : null,
        gameArtwork: (seedArtwork || []).filter((row) => hasArtworkFileOnDisk(row.image_id, ...imageDirs)),
        scheduleImages: (seedImages || []).filter((row) => hasArtworkFileOnDisk(row.id, ...imageDirs)),
        withdrawnKeyHashes: [...hashSet].sort(),
      },
    };
    const seedDir = join(paths.root, 'seed');
    await mkdir(seedDir, { recursive: true });
    const seedPath = join(seedDir, 'public-seed.json.gz');
    await writeFile(seedPath, gzipSync(Buffer.from(JSON.stringify(publicSeed), 'utf8')));
    return { ok: true, seedPath, counts: publicSeed.counts };
  } finally {
    store.close();
  }
}
