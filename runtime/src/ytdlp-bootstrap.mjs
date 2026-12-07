import { createHash, randomBytes } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveWorkspacePaths } from './store.mjs';

const defaultExecFile = promisify(nodeExecFile);

export const OFFICIAL_YTDLP_REPOSITORY = 'yt-dlp/yt-dlp-nightly-builds';
export const OFFICIAL_YTDLP_RELEASE_API = `https://api.github.com/repos/${OFFICIAL_YTDLP_REPOSITORY}/releases/latest`;
const CHECKSUM_ASSET_NAME = 'SHA2-256SUMS';
const RECEIPT_TTL_MS = 24 * 3_600_000;
const DAY_MS = 86_400_000;
const SAFE_YTDLP_BASE_ARGS = ['--ignore-config', '--no-cookies', '--no-cookies-from-browser', '--no-warnings'];
export const SAFE_YTDLP_YOUTUBE_LOCALE_ARGS = [
  '--extractor-args',
  'youtube:lang=ko',
  '--add-header',
  'Accept-Language:ko-KR,ko;q=0.9',
];
export const SAFE_YTDLP_YOUTUBE_TAB_ARGS = [
  '--extractor-args',
  'youtube:lang=ko;youtubetab:approximate_date',
  '--add-header',
  'Accept-Language:ko-KR,ko;q=0.9',
];
const YTDLP_VERSION_RE = /^\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d{6})?$/;

export function assertKeylessMode(providerMode) {
  if (String(providerMode || '').trim() === 'youtube_api') {
    throw new Error('YTDLP_FORBIDDEN_IN_YOUTUBE_API_MODE');
  }
}

export function getYtDlpAssetName(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return 'yt-dlp.exe';
  if (platform === 'darwin') return 'yt-dlp_macos';
  if (platform === 'linux') {
    return arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
  }
  return 'yt-dlp';
}

export function parseSha256Sums(sumsText, assetName) {
  const target = String(assetName || '').trim();
  for (const rawLine of String(sumsText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+[*]?(.+)$/);
    if (!match) continue;
    const fileCol = match[2].trim().replace(/^\.\//, '');
    if (fileCol === target || fileCol.endsWith('/' + target)) {
      return match[1].toLowerCase();
    }
  }
  return '';
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function validateReleaseMetadata(payload, assetName) {
  if (!payload || typeof payload !== 'object' || payload.draft !== false || payload.prerelease !== false) {
    throw new Error('YTDLP_RELEASE_NOT_PUBLISHED');
  }
  const version = String(payload.tag_name || '').trim();
  const expectedHtmlUrl = `https://github.com/${OFFICIAL_YTDLP_REPOSITORY}/releases/tag/${version}`;
  if (!YTDLP_VERSION_RE.test(version) || String(payload.html_url || '') !== expectedHtmlUrl) {
    throw new Error('YTDLP_RELEASE_CHANNEL_MISMATCH');
  }
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const binAsset = assets.find((a) => a?.name === assetName);
  const sumAsset = assets.find((a) => a?.name === CHECKSUM_ASSET_NAME);
  if (!binAsset || !sumAsset) {
    throw new Error(`YTDLP_RELEASE_ASSETS_MISSING:${assetName}`);
  }
  const expectedPrefix = `https://github.com/${OFFICIAL_YTDLP_REPOSITORY}/releases/download/${version}/`;
  const binUrl = String(binAsset.browser_download_url || '');
  const sumUrl = String(sumAsset.browser_download_url || '');
  if (!binUrl.startsWith(expectedPrefix) || !sumUrl.startsWith(expectedPrefix)) {
    throw new Error('YTDLP_RELEASE_URL_MISMATCH');
  }
  const apiDigestMatch = String(binAsset.digest || '').match(/^sha256:([0-9a-f]{64})$/i);
  return {
    version,
    binUrl,
    sumUrl,
    apiDigest: apiDigestMatch ? apiDigestMatch[1].toLowerCase() : '',
  };
}

async function sleep(ms) {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function ensureYtDlpBinary(workspaceDir, options = {}) {
  assertKeylessMode(options.provider);

  const execFileFn = options.execFileFn || defaultExecFile;
  const fetchFn = options.fetch || globalThis.fetch;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const assetName = getYtDlpAssetName(platform, arch);

  const skipPathLookup = Boolean(options.skipPathLookup || process.env.CVA_DAYLINE_IGNORE_PATH_YTDLP === '1');
  if (!skipPathLookup) {
    const pathBin = platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    try {
      const { stdout } = await execFileFn(pathBin, ['--ignore-config', '--version'], { timeout: 8000 });
      const ver = String(stdout || '').trim().split(/\s+/)[0] || '';
      if (YTDLP_VERSION_RE.test(ver)) {
        return { binaryPath: pathBin, source: 'path', version: ver, downloaded: false };
      }
    } catch {
      // Fall through to workspace .tools/ bootstrap.
    }
  }

  const paths = resolveWorkspacePaths(workspaceDir);
  const toolsDir = paths.toolsDir;
  const binPath = join(toolsDir, assetName);
  const receiptPath = join(toolsDir, 'yt-dlp-receipt.json');
  await mkdir(toolsDir, { recursive: true });

  let existingReceipt = null;
  if (existsSync(binPath) && existsSync(receiptPath)) {
    try {
      const parsed = JSON.parse(await readFile(receiptPath, 'utf8'));
      const diskSha = sha256Buffer(await readFile(binPath));
      if (/^[0-9a-f]{64}$/.test(String(parsed?.sha256 || '')) && parsed.sha256 === diskSha) {
        existingReceipt = parsed;
        const checkedMs = Date.parse(parsed.checkedAtUtc || '');
        if (!options.forceRefresh && Number.isFinite(checkedMs) && (nowMs - checkedMs) < RECEIPT_TTL_MS) {
          return {
            binaryPath: binPath,
            source: 'workspace_tools',
            version: parsed.version,
            sha256: diskSha,
            downloaded: false,
          };
        }
      }
    } catch {
      existingReceipt = null;
    }
  }

  let releasePayload;
  try {
    const relRes = await fetchFn(options.releaseApiUrl || OFFICIAL_YTDLP_RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CVA-Dayline-Bootstrap/1.0' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!relRes.ok) throw new Error(`GITHUB_RELEASE_HTTP_${relRes.status}`);
    releasePayload = await relRes.json();
  } catch (err) {
    if (existingReceipt && existsSync(binPath)) {
      return {
        binaryPath: binPath,
        source: 'workspace_tools_offline',
        version: existingReceipt.version,
        sha256: existingReceipt.sha256,
        downloaded: false,
        offlineFallback: true,
      };
    }
    throw err;
  }

  const meta = validateReleaseMetadata(releasePayload, assetName);
  if (existingReceipt && existingReceipt.version === meta.version && existsSync(binPath)) {
    const refreshed = { ...existingReceipt, checkedAtUtc: new Date(nowMs).toISOString() };
    await writeFile(receiptPath, JSON.stringify(refreshed, null, 2) + '\n', 'utf8');
    return {
      binaryPath: binPath,
      source: 'workspace_tools',
      version: existingReceipt.version,
      sha256: existingReceipt.sha256,
      downloaded: false,
    };
  }

  const stagingDir = join(toolsDir, `.staging-${randomBytes(6).toString('hex')}`);
  await mkdir(stagingDir, { recursive: true });
  try {
    const sumRes = await fetchFn(meta.sumUrl, {
      headers: { 'User-Agent': 'CVA-Dayline-Bootstrap/1.0' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!sumRes.ok) throw new Error(`YTDLP_CHECKSUMS_HTTP_${sumRes.status}`);
    const sumsText = await sumRes.text();
    const expectedSha = parseSha256Sums(sumsText, assetName);
    if (!expectedSha || (meta.apiDigest && meta.apiDigest !== expectedSha)) {
      throw new Error('YTDLP_CHECKSUM_ENTRY_INVALID');
    }

    const binRes = await fetchFn(meta.binUrl, {
      headers: { 'User-Agent': 'CVA-Dayline-Bootstrap/1.0' },
      signal: AbortSignal.timeout(90_000),
    });
    if (!binRes.ok) throw new Error(`YTDLP_BINARY_HTTP_${binRes.status}`);
    const binBytes = Buffer.from(await binRes.arrayBuffer());
    const actualSha = sha256Buffer(binBytes);
    if (actualSha !== expectedSha) {
      throw new Error(`YTDLP_SHA256_MISMATCH:expected=${expectedSha}:actual=${actualSha}`);
    }

    const stagedBin = join(stagingDir, assetName);
    await writeFile(stagedBin, binBytes);
    if (platform !== 'win32') {
      await chmod(stagedBin, 0o755);
    }

    const { stdout: verOut } = await execFileFn(stagedBin, ['--ignore-config', '--version'], { timeout: 15_000 });
    const probedVer = String(verOut || '').trim().split(/\s+/)[0] || '';
    if (!YTDLP_VERSION_RE.test(probedVer)) {
      throw new Error(`YTDLP_VERSION_CHECK_FAILED:${probedVer}`);
    }

    await rm(binPath, { force: true });
    await rename(stagedBin, binPath);
    const receipt = {
      schema: 'cva-dayline.ytdlp-receipt.v1',
      repository: OFFICIAL_YTDLP_REPOSITORY,
      assetName,
      version: probedVer || meta.version,
      sha256: actualSha,
      checkedAtUtc: new Date(nowMs).toISOString(),
    };
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    return {
      binaryPath: binPath,
      source: 'workspace_tools',
      version: receipt.version,
      sha256: actualSha,
      downloaded: true,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

export function parseObservedCount(raw, { allowZero = true } = {}) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    const rounded = Math.round(raw);
    return !allowZero && rounded === 0 ? null : rounded;
  }
  const str = String(raw).trim();
  if (!str || /없음|비공개|unavail|unknown/i.test(str)) return null;
  if (/^\d[\d,]*$/.test(str)) {
    const n = Number(str.replaceAll(',', ''));
    if (!Number.isFinite(n) || n < 0) return null;
    return !allowZero && n === 0 ? null : Math.round(n);
  }
  const ko = str.match(/([\d.,]+)\s*(억|만|천)\s*회?/);
  if (ko) {
    const base = Number(ko[1].replaceAll(',', ''));
    if (!Number.isFinite(base) || base < 0) return null;
    const mult = ko[2] === '억' ? 100_000_000 : (ko[2] === '만' ? 10_000 : 1_000);
    const val = Math.round(base * mult);
    return !allowZero && val === 0 ? null : val;
  }
  const en = str.match(/([\d.,]+)\s*([KMB])\b/i);
  if (en) {
    const base = Number(en[1].replaceAll(',', ''));
    if (!Number.isFinite(base) || base < 0) return null;
    const unit = en[2].toUpperCase();
    const mult = unit === 'B' ? 1_000_000_000 : (unit === 'M' ? 1_000_000 : 1_000);
    const val = Math.round(base * mult);
    return !allowZero && val === 0 ? null : val;
  }
  return null;
}

export function extractBalancedJsonAfter(text, anchor) {
  const src = String(text || '');
  const idx = src.indexOf(anchor);
  if (idx < 0) return null;
  const start = src.indexOf('{', idx + anchor.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(src.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function parseFlatPlaylistEntryTimestampMs(entry) {
  if (Number.isFinite(Number(entry?.release_timestamp)) && Number(entry.release_timestamp) > 0) {
    return Number(entry.release_timestamp) * 1000;
  }
  if (Number.isFinite(Number(entry?.timestamp)) && Number(entry.timestamp) > 0) {
    return Number(entry.timestamp) * 1000;
  }
  const up = String(entry?.upload_date || '');
  if (/^\d{8}$/.test(up)) {
    const iso = `${up.slice(0, 4)}-${up.slice(4, 6)}-${up.slice(6, 8)}T00:00:00Z`;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

export function isApproximateFlatPlaylistEntryTimestamp(entry, { isTabListing = true } = {}) {
  if (Number.isFinite(Number(entry?.release_timestamp)) && Number(entry.release_timestamp) > 0) {
    return false;
  }
  if (!isTabListing && Number.isFinite(Number(entry?.timestamp)) && Number(entry.timestamp) > 0) {
    return false;
  }
  return true;
}

export async function scanYoutubeChannelTabsKeyless({
  binaryPath,
  channelId,
  cutoffMs,
  maxPlaylistItems = 400,
  execFileFn = defaultExecFile,
}) {
  if (!/^UC[A-Za-z0-9_-]{20,24}$/.test(String(channelId || ''))) {
    throw new Error(`INVALID_YOUTUBE_CHANNEL_ID:${channelId}`);
  }
  const merged = new Map();
  const tabErrors = [];
  const tabs = [
    { name: 'videos', url: `https://www.youtube.com/channel/${channelId}/videos`, fromStreamsTab: false, fromShortsTab: false },
    { name: 'streams', url: `https://www.youtube.com/channel/${channelId}/streams`, fromStreamsTab: true, fromShortsTab: false },
    { name: 'shorts', url: `https://www.youtube.com/channel/${channelId}/shorts`, fromStreamsTab: false, fromShortsTab: true },
  ];

  for (const tab of tabs) {
    try {
      const args = [
        ...SAFE_YTDLP_BASE_ARGS,
        ...SAFE_YTDLP_YOUTUBE_TAB_ARGS,
        '--flat-playlist',
        '--dump-single-json',
        '--playlist-end',
        String(maxPlaylistItems),
        tab.url,
      ];
      const { stdout } = await execFileFn(binaryPath, args, {
        timeout: 90_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const data = JSON.parse(String(stdout || '{}'));
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      let consecutiveOlder = 0;

      for (const entry of entries) {
        const videoId = String(entry?.id || '').trim();
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
        const liveStatus = String(entry?.live_status || '').toLowerCase();
        const availability = String(entry?.availability || '').toLowerCase();
        if (['is_upcoming', 'is_live'].includes(liveStatus)) continue;
        if (['private', 'subscriber_only', 'premium_only', 'needs_auth'].includes(availability)) continue;
        const entryUrl = String(entry?.url || '');
        const isShortUrl = entryUrl.includes('/shorts/');
        if ((tab.name === 'videos' || tab.name === 'streams') && isShortUrl) continue;

        const approxMs = parseFlatPlaylistEntryTimestampMs(entry);
        const isApproxTs = isApproximateFlatPlaylistEntryTimestamp(entry, { isTabListing: true });
        if (Number.isFinite(approxMs) && approxMs < (cutoffMs - 45 * DAY_MS)) {
          consecutiveOlder += 1;
          // Pinned videos appear at top, so require a streak before pruning tail items.
          if (consecutiveOlder >= 8) continue;
        } else {
          consecutiveOlder = 0;
        }

        const existing = merged.get(videoId);
        const durationSeconds = Number.isFinite(Number(entry?.duration)) && Number(entry.duration) >= 0
          ? Math.round(Number(entry.duration))
          : (existing?.durationSeconds ?? null);
        // Never treat flat-playlist approximate timestamps ("1 month ago" -> 11-06) as authoritative publishedAt!
        const exactPublishedAt = (!isApproxTs && Number.isFinite(approxMs))
          ? new Date(approxMs).toISOString()
          : (existing?.publishedAt || '');
        const approxPublishedAt = Number.isFinite(approxMs)
          ? new Date(approxMs).toISOString()
          : (existing?.approxPublishedAt || '');
        const markedShort = Boolean(existing?.isShort || tab.fromShortsTab || isShortUrl);
        merged.set(videoId, {
          videoId,
          channelId,
          title: String(entry?.title || existing?.title || videoId).trim(),
          description: String(entry?.description || existing?.description || '').trim(),
          url: markedShort
            ? `https://www.youtube.com/shorts/${videoId}`
            : (existing?.url || `https://www.youtube.com/watch?v=${videoId}`),
          durationSeconds,
          publishedAt: exactPublishedAt,
          ...(approxPublishedAt ? { approxPublishedAt } : {}),
          publishedAtApproximate: !exactPublishedAt && Boolean(approxPublishedAt),
          thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          viewCount: parseObservedCount(entry?.view_count, { allowZero: false }) ?? (existing?.viewCount ?? null),
          fromStreamsTab: Boolean(existing?.fromStreamsTab || tab.fromStreamsTab),
          fromShortsTab: Boolean(existing?.fromShortsTab || tab.fromShortsTab || isShortUrl),
          isShort: markedShort,
          liveStatus: liveStatus || existing?.liveStatus || '',
          actualStartTime: existing?.actualStartTime || '',
        });
      }
    } catch (err) {
      tabErrors.push({ tab: tab.name, error: err?.message || String(err) });
    }
  }

  return {
    entries: [...merged.values()],
    tabErrors,
  };
}

export function parseYoutubePlayerResponseHtml(html, videoId) {
  const player = extractBalancedJsonAfter(html, 'ytInitialPlayerResponse = ')
    || extractBalancedJsonAfter(html, '"ytInitialPlayerResponse":');
  if (!player || typeof player !== 'object') return null;

  const status = String(player?.playabilityStatus?.status || '');
  const reason = String(player?.playabilityStatus?.reason || '');
  if (
    status === 'LOGIN_REQUIRED' ||
    status === 'ERROR' ||
    status === 'LIVE_STREAM_OFFLINE' ||
    (status === 'UNPLAYABLE' && /member|가입|sponsor|private/i.test(reason))
  ) {
    return { unavailable: true, reason: reason || status };
  }

  const details = player?.videoDetails || {};
  const micro = player?.microformat?.playerMicroformatRenderer || {};
  if (micro.isUnlisted === false && status && status !== 'OK') {
    return { unavailable: true, reason: reason || status };
  }
  const actualStartTime = String(micro?.liveBroadcastDetails?.startTimestamp || '');
  const isLiveNow = Boolean(micro?.liveBroadcastDetails?.isLiveNow || details?.isLive);
  if (isLiveNow || details?.isUpcoming) {
    return { unavailable: true, reason: 'live_or_upcoming' };
  }

  const publishRaw = String(micro.publishDate || micro.uploadDate || '').trim();
  let publishedAt = '';
  if (publishRaw && /T\d{2}:\d{2}:\d{2}/.test(publishRaw) && Number.isFinite(Date.parse(publishRaw))) {
    publishedAt = new Date(Date.parse(publishRaw)).toISOString();
  } else if (actualStartTime && Number.isFinite(Date.parse(actualStartTime))) {
    publishedAt = new Date(Date.parse(actualStartTime)).toISOString();
  }
  const durationRaw = details.lengthSeconds ?? micro.lengthSeconds;
  const durationSeconds = Number.isFinite(Number(durationRaw)) && Number(durationRaw) >= 0
    ? Math.round(Number(durationRaw))
    : null;
  const viewRaw = details.viewCount ?? micro.viewCount;
  const viewCount = parseObservedCount(viewRaw, { allowZero: true });
  const description = String(details.shortDescription || micro?.description?.simpleText || '').trim();
  const title = String(details.title || micro?.title?.simpleText || videoId).trim();

  return {
    unavailable: false,
    videoId: String(details.videoId || videoId),
    channelId: String(details.channelId || micro.externalChannelId || ''),
    title,
    description,
    publishedAt,
    ...(!publishedAt && /^\d{4}-\d{2}-\d{2}$/.test(publishRaw) ? { publishedDateFallback: publishRaw } : {}),
    actualStartTime,
    durationSeconds,
    viewCount,
    isLiveContent: Boolean(details.isLiveContent || actualStartTime),
    thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    playbackStatus: status === 'OK' ? 'playable' : 'unverified',
  };
}

export async function enrichYoutubeVideoPublicMetadata(videoId, {
  fetchFn = fetch,
  binaryPath = null,
  execFileFn = defaultExecFile,
  delayMs = 250,
} = {}) {
  await sleep(delayMs);
  let parsed = null;
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=ko`;
    const res = await fetchFn(watchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'ko-KR,ko;q=0.9',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      const html = await res.text();
      parsed = parseYoutubePlayerResponseHtml(html, videoId);
      if (parsed?.unavailable) return parsed;
    }
  } catch {
    // Fall back to single-video yt-dlp below if available.
  }

  if (parsed && !parsed.unavailable && parsed.publishedAt && parsed.durationSeconds != null) {
    return parsed;
  }

  if (binaryPath) {
    await sleep(Math.max(800, delayMs));
    try {
      const { stdout } = await execFileFn(
        binaryPath,
        [
          ...SAFE_YTDLP_BASE_ARGS,
          ...SAFE_YTDLP_YOUTUBE_LOCALE_ARGS,
          '--skip-download',
          '--no-playlist',
          '--dump-single-json',
          `https://www.youtube.com/watch?v=${videoId}`,
        ],
        { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      );
      const info = JSON.parse(String(stdout || '{}'));
      const liveStatus = String(info?.live_status || '').toLowerCase();
      const availability = String(info?.availability || '').toLowerCase();
      if (['is_upcoming', 'is_live'].includes(liveStatus) || ['private', 'subscriber_only', 'premium_only', 'needs_auth'].includes(availability)) {
        return { unavailable: true, reason: liveStatus || availability };
      }
      const exactTsSec = Number.isFinite(Number(info?.release_timestamp)) && Number(info.release_timestamp) > 0
        ? Number(info.release_timestamp)
        : (Number.isFinite(Number(info?.timestamp)) && Number(info.timestamp) > 0 ? Number(info.timestamp) : NaN);
      const exactIso = Number.isFinite(exactTsSec) ? new Date(exactTsSec * 1000).toISOString() : '';
      const actualStart = Number.isFinite(Number(info?.release_timestamp)) && Number(info.release_timestamp) > 0
        ? new Date(Number(info.release_timestamp) * 1000).toISOString()
        : (parsed?.actualStartTime || '');
      const uploadDateIso = /^\d{8}$/.test(String(info?.upload_date || ''))
        ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`
        : (parsed?.publishedDateFallback || '');
      return {
        unavailable: false,
        videoId,
        channelId: String(info?.channel_id || parsed?.channelId || ''),
        title: String(parsed?.title || info?.title || videoId).trim(),
        description: String(parsed?.description || info?.description || '').trim(),
        publishedAt: exactIso || parsed?.publishedAt || (uploadDateIso ? `${uploadDateIso}T00:00:00Z` : ''),
        actualStartTime: actualStart,
        durationSeconds: Number.isFinite(Number(info?.duration)) ? Math.round(Number(info.duration)) : (parsed?.durationSeconds ?? null),
        viewCount: parseObservedCount(info?.view_count, { allowZero: parsed?.viewCount === 0 }) ?? (parsed?.viewCount ?? null),
        isLiveContent: Boolean(liveStatus === 'was_live' || actualStart || parsed?.isLiveContent),
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        playbackStatus: 'playable',
      };
    } catch {
      // Return partial Watch HTML parse if we got one.
    }
  }

  if (parsed && !parsed.publishedAt && parsed.publishedDateFallback) {
    return { ...parsed, publishedAt: `${parsed.publishedDateFallback}T00:00:00Z` };
  }
  return parsed || { unavailable: false, videoId, playbackStatus: 'unverified' };
}
