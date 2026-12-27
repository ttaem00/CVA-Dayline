import { createHash } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveWorkspacePaths } from './store.mjs';
import { readProgress, retryDelay, writeProgress } from './youtube-retry.mjs';

const defaultExecFile = promisify(nodeExecFile);

export const OFFICIAL_YTDLP_REPOSITORY = 'yt-dlp/yt-dlp-nightly-builds';
export const OFFICIAL_YTDLP_RELEASE_API = `https://api.github.com/repos/${OFFICIAL_YTDLP_REPOSITORY}/releases/latest`;
const CHECKSUM_ASSET_NAME = 'SHA2-256SUMS';
const RECEIPT_TTL_MS = 24 * 3_600_000;
const RETRY_DELAY_MS = 6 * 3_600_000;
const MAX_BINARY_BYTES = 128 * 1024 * 1024;
const RECEIPT_SCHEMA = 'cva-dayline.ytdlp-receipt.v1';
const CLOCK_SKEW_MS = 5 * 60_000;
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
  let digest = '';
  for (const rawLine of String(sumsText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+[*]?(.+)$/);
    if (!match) continue;
    const fileCol = match[2].trim().replace(/^\.\//, '');
    if (fileCol !== target) continue;
    if (digest) return '';
    digest = match[1].toLowerCase();
  }
  return digest;
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function nightlyVersion(value) {
  return typeof value === 'string' && YTDLP_VERSION_RE.test(value) && value.split('.').length === 4;
}

function validateReleaseMetadata(payload, assetName, nowMs) {
  if (!payload || typeof payload !== 'object' || payload.draft !== false || payload.prerelease !== false) {
    throw new Error('YTDLP_RELEASE_NOT_PUBLISHED');
  }
  const version = String(payload.tag_name || '').trim();
  const expectedHtmlUrl = `https://github.com/${OFFICIAL_YTDLP_REPOSITORY}/releases/tag/${version}`;
  if (!nightlyVersion(version) || String(payload.html_url || '') !== expectedHtmlUrl) {
    throw new Error('YTDLP_RELEASE_CHANNEL_MISMATCH');
  }
  if (payload.published_at != null && !(Date.parse(payload.published_at) <= nowMs + CLOCK_SKEW_MS)) {
    throw new Error('YTDLP_RELEASE_TIMESTAMP_INVALID');
  }
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const [binAsset, duplicateBin] = assets.filter(a => a?.name === assetName);
  const [sumAsset, duplicateSums] = assets.filter(a => a?.name === CHECKSUM_ASSET_NAME);
  if (duplicateBin || duplicateSums) throw new Error('YTDLP_RELEASE_DUPLICATE_ASSET');
  if (!binAsset || !sumAsset) {
    throw new Error(`YTDLP_RELEASE_ASSETS_MISSING:${assetName}`);
  }
  const expectedPrefix = `https://github.com/${OFFICIAL_YTDLP_REPOSITORY}/releases/download/${version}/`;
  const binUrl = String(binAsset.browser_download_url || '');
  const sumUrl = String(sumAsset.browser_download_url || '');
  if (binUrl !== expectedPrefix + assetName || sumUrl !== expectedPrefix + CHECKSUM_ASSET_NAME) {
    throw new Error('YTDLP_RELEASE_URL_MISMATCH');
  }
  const digest = asset => {
    const match = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest);
    if (!match) throw new Error('YTDLP_RELEASE_DIGEST_INVALID');
    return match[1].toLowerCase();
  };
  if (binAsset.size != null && (!Number.isSafeInteger(binAsset.size) || binAsset.size <= 0 || binAsset.size > MAX_BINARY_BYTES)) {
    throw new Error('YTDLP_BINARY_SIZE');
  }
  return { version, binUrl, sumUrl, size:binAsset.size, apiDigest: digest(binAsset),
    sumsDigest: sumAsset.digest == null ? '' : digest(sumAsset) };
}

// Limit the actual stream even when a redirect drops Content-Length.
async function stageBinary(file, response, size) {
  const limit = size ?? MAX_BINARY_BYTES;
  if (Number(response.headers?.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('YTDLP_BINARY_SIZE');
  }
  const hash = createHash('sha256');
  let bytes = 0;
  async function* chunks() {
    const body = response.body ?? [Buffer.from(await response.arrayBuffer())];
    for await (const chunk of body) {
      bytes += chunk.byteLength;
      if (bytes > limit) throw new Error('YTDLP_BINARY_SIZE');
      hash.update(chunk);
      yield chunk;
    }
  }
  await writeFile(file, chunks(), {flag:'wx'});
  if (!bytes || (size != null && bytes !== size)) throw new Error('YTDLP_BINARY_SIZE');
  return hash.digest('hex');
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

  const versionOf = async (file, timeout = 15_000) => {
    const { stdout } = await execFileFn(file, ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--version'],
      { timeout, windowsHide: true });
    return String(stdout || '').trim();
  };
  const skipPathLookup = Boolean(options.skipPathLookup || process.env.CVA_DAYLINE_IGNORE_PATH_YTDLP === '1');
  if (!skipPathLookup) {
    const pathBin = platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    try {
      const ver = await versionOf(pathBin, 8000);
      if (YTDLP_VERSION_RE.test(ver)) {
        return { binaryPath: pathBin, source: 'path', version: ver, downloaded: false };
      }
    } catch {
      // Fall through to workspace .tools/ bootstrap.
    }
  }

  const { toolsDir } = resolveWorkspacePaths(workspaceDir);
  const binPath = join(toolsDir, assetName);
  const receiptPath = join(toolsDir, 'yt-dlp-receipt.json');
  const verifiedFile = async digest => {
    const stat = await lstat(binPath);
    return stat.isFile() && stat.size <= MAX_BINARY_BYTES && sha256Buffer(await readFile(binPath)) === digest;
  };
  const cachedResult = receipt => ({
    binaryPath: binPath, source: 'workspace_tools', version: receipt.version, sha256: receipt.sha256, downloaded: false,
  });

  // VODMATCH checks both provenance and the installed version before reuse.
  // The recap runner probes the executable only after its bytes match the receipt.
  let previous;
  try {
    if ((await lstat(toolsDir)).isDirectory() && (await lstat(receiptPath)).isFile()) {
      const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
      const checked = Date.parse(receipt?.checkedAtUtc);
      if (receipt?.schema === RECEIPT_SCHEMA && receipt.repository === OFFICIAL_YTDLP_REPOSITORY &&
          receipt.assetName === assetName && nightlyVersion(receipt.version) && checked <= nowMs + CLOCK_SKEW_MS &&
          /^[0-9a-f]{64}$/.test(receipt.sha256) && await verifiedFile(receipt.sha256) &&
          (!options.verifyInstalled || await versionOf(binPath) === receipt.version)) {
        previous = receipt;
        if (options.allowDownload === false || (!options.forceRefresh && nowMs - checked < RECEIPT_TTL_MS)) {
          return cachedResult(receipt);
        }
      }
    }
  } catch { /* Missing or unreadable cache. Only a verified download may replace it. */ }
  if (options.allowDownload === false) throw new Error('YTDLP_DOWNLOAD_DISABLED');
  if (options.releaseApiUrl && options.releaseApiUrl !== OFFICIAL_YTDLP_RELEASE_API) {
    throw new Error('YTDLP_RELEASE_CHANNEL_MISMATCH');
  }
  await mkdir(toolsDir, { recursive: true });
  if (!(await lstat(toolsDir)).isDirectory()) throw new Error('YTDLP_TOOLS_DIRECTORY_INVALID');
  // Keep failed checks separate from the asset's last successful verification.
  const retryFile = join(toolsDir, 'yt-dlp-retry.json');
  const fallback = retryAtMs => ({...cachedResult(previous), source:'workspace_tools_offline', offlineFallback:true, retryAtMs});
  let retry;
  try { retry = await readProgress(retryFile); }
  catch (error) {
    if (previous) return fallback();
    throw error;
  }
  if (Number.isSafeInteger(retry?.retryAtMs) && retry.retryAtMs > nowMs) {
    if (previous) return fallback(retry.retryAtMs);
    throw Object.assign(new Error('YTDLP_DOWNLOAD_PAUSED'), {retryAtMs:retry.retryAtMs});
  }
  const failureTime = () => options.nowMs == null ? Date.now() : nowMs;
  async function requireOk(response, operation) {
    if (response.ok) return;
    const at = failureTime();
    const retryAtMs = at + Math.max(RETRY_DELAY_MS, retryDelay(response.headers,at));
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(operation + '_HTTP_' + response.status), {retryAtMs});
  }
  const headers = { 'User-Agent': 'CVA-Dayline-Bootstrap/1.0' };
  let staging;
  try {
    const release = await fetchFn(OFFICIAL_YTDLP_RELEASE_API, {
      headers: { ...headers, Accept: 'application/vnd.github+json' },
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
    await requireOk(release,'GITHUB_RELEASE');
    const meta = validateReleaseMetadata(await release.json(), assetName, nowMs);
    if (previous && previous.version.localeCompare(meta.version, 'en', {numeric:true}) > 0) {
      throw new Error('YTDLP_RELEASE_OLDER_THAN_INSTALLED');
    }
    staging = await mkdtemp(join(toolsDir, '.staging-'));
    const stagedReceipt = join(staging, 'yt-dlp-receipt.json');
    const writeReceipt = receipt => writeFile(stagedReceipt, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    const checkedAtUtc = new Date(nowMs).toISOString();
    if (previous?.version === meta.version && previous.sha256 === meta.apiDigest) {
      await writeReceipt({ ...previous, checkedAtUtc });
      await rename(stagedReceipt, receiptPath);
      return cachedResult(previous);
    }

    const sums = await fetchFn(meta.sumUrl, { headers, credentials: 'omit', signal: AbortSignal.timeout(20_000) });
    await requireOk(sums,'YTDLP_CHECKSUMS');
    const text = await sums.text();
    if ((meta.sumsDigest && sha256Buffer(text) !== meta.sumsDigest) ||
        parseSha256Sums(text, assetName) !== meta.apiDigest) {
      throw new Error('YTDLP_CHECKSUM_ENTRY_INVALID');
    }
    const binary = await fetchFn(meta.binUrl, { headers, credentials: 'omit', signal: AbortSignal.timeout(90_000) });
    await requireOk(binary,'YTDLP_BINARY');
    const stagedBin = join(staging, assetName);
    const sha256 = await stageBinary(stagedBin,binary,meta.size);
    if (sha256 !== meta.apiDigest) throw new Error('YTDLP_SHA256_MISMATCH');
    if (platform !== 'win32') await chmod(stagedBin, 0o755);
    if (await versionOf(stagedBin) !== meta.version) throw new Error('YTDLP_VERSION_CHECK_FAILED');

    const receipt = {
      schema: RECEIPT_SCHEMA, repository: OFFICIAL_YTDLP_REPOSITORY, assetName,
      version: meta.version, sha256, checkedAtUtc,
    };
    await writeReceipt(receipt);
    const backup = join(staging, 'previous');
    if (previous) await copyFile(binPath, backup);
    await rename(stagedBin, binPath);
    try { await rename(stagedReceipt, receiptPath); }
    catch (error) {
      if (previous && await verifiedFile(sha256)) await rename(backup, binPath);
      throw error;
    }
    return { ...cachedResult(receipt), downloaded: true };
  } catch (error) {
    // Failed refreshes must neither disable the known-good runner nor advance its TTL.
    const retryAtMs = error?.retryAtMs || failureTime() + RETRY_DELAY_MS;
    await writeProgress(retryFile,{retryAtMs}).catch(() => {}); // Keep the original failure on a full disk.
    if (previous && await verifiedFile(previous.sha256).catch(() => false)) {
      return fallback(retryAtMs);
    }
    throw error;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

// Recap and subtitle collection share the same verified executable after a PATH miss.
export async function workspaceYtDlp(workspaceDir, {
  fetch, nowMs, allowDownload = true, execFileFn = defaultExecFile,
} = {}) {
  const isolatedExec = (file, args, options) => execFileFn(file, [
    '--no-plugin-dirs', '--no-cache-dir', ...args,
  ], { ...options, windowsHide: true });
  const installed = await ensureYtDlpBinary(workspaceDir, {
    provider: 'rss_public', skipPathLookup: true, verifyInstalled: true,
    execFileFn, fetch, nowMs, allowDownload,
  });
  return { ...installed, execFileFn: isolatedExec };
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

export function youtubeListingStopReason(message) {
  const status = /\bHTTP(?: Error)?\s+(401|403|429)\b/i.exec(message)?.[1];
  if (status) return 'listing_' + status;
  if (/retry-after/i.test(message)) return 'listing_retry_after';
  if (/sign in|not a bot|too many requests|rate.limit|requires authentication|age.restricted/i.test(message)) return 'listing_restricted';
  return '';
}

function listingBlock(tab, stopReason, nowMs, ...messages) {
  // Tool diagnostics are free text. Only accept explicit HTTP header values,
  // never a loosely parsed date or an unbounded wait from an error message.
  const header = /\bRetry-After:[ \t]*(\d{1,7}|[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT)[ \t]*(?=$|[);,])/gim;
  let retryAfterMs = 0;
  for (const message of messages) {
    for (const [, value] of String(message || '').matchAll(header)) {
      if (value.includes(',') && new Date(value).toUTCString() !== value) continue;
      const delay = retryDelay(new Headers({'retry-after':value}), nowMs);
      if (delay <= 31 * DAY_MS) retryAfterMs = Math.max(retryAfterMs,delay);
    }
  }
  return {tab, error:stopReason, stopReason, ...(retryAfterMs ? {retryAfterMs} : {})};
}

export function classifyYoutubeAvailability({ availability = '', liveStatus = '', status = '', reason = '' } = {}) {
  const avail = String(availability || '').toLowerCase().trim();
  const live = String(liveStatus || '').toLowerCase().trim();
  const playStatus = String(status || '').toUpperCase().trim();
  const reasonText = String(reason || '').trim();
  if (['is_live', 'is_upcoming', 'post_live'].includes(live) || playStatus === 'LIVE_STREAM_OFFLINE' || /\b(?:is_live|is_upcoming|live\s+event|premieres?\s+in|scheduled)\b/i.test(reasonText)) {
    return 'live_or_upcoming';
  }
  if (avail === 'subscriber_only' || /member|가입|sponsor|membership|회원\s*전용/i.test(reasonText)) {
    return 'members_only';
  }
  if (avail === 'private' || /\bprivate\b|비공개/i.test(reasonText)) {
    return 'private';
  }
  if (/removed|deleted|terminated|no\s+longer\s+available|doesn'?t\s+exist|삭제|중단된\s*계정/i.test(reasonText)) {
    return 'deleted';
  }
  if (avail === 'unlisted') {
    return 'unlisted';
  }
  if (avail === 'needs_auth' || playStatus === 'LOGIN_REQUIRED' || /sign\s*in|age|로그인|성인|인증/i.test(reasonText)) {
    return 'login_required';
  }
  if ((avail && avail !== 'public') || playStatus === 'UNPLAYABLE' || playStatus === 'ERROR') {
    return 'other_restricted';
  }
  return null;
}

export function excludedYoutubeListing(availability, liveStatus) {
  return Boolean(availability && availability !== 'public') || ['is_live','is_upcoming','post_live'].includes(liveStatus);
}

export async function scanYoutubeChannelTabsKeyless({
  binaryPath,
  channelId,
  cutoffMs,
  maxPlaylistItems = 400,
  annualScan = false,
  includeShorts = true,
  progressiveSlice = undefined,
  sleepRequests = undefined,
  boundaryOverlap = undefined,
  pageCache, tabRetries, tabCursors = null, nowMs = Date.now(),
  execFileFn = defaultExecFile,
}) {
  if (!/^UC[A-Za-z0-9_-]{20,24}$/.test(String(channelId || ''))) {
    throw new Error(`INVALID_YOUTUBE_CHANNEL_ID:${channelId}`);
  }
  const merged = new Map();
  // A tab can have exactly N entries per slice window. Probe one more raw row before filtering or merging.
  const sliceWindowCount = annualScan ? maxPlaylistItems + 1 : maxPlaylistItems;
  if (annualScan && (!Number.isSafeInteger(sliceWindowCount) || sliceWindowCount < 2)) {
    throw new Error('INVALID_YOUTUBE_PLAYLIST_LIMIT');
  }
  const overlapLimit = Math.max(0, Math.min(40, Number.isFinite(Number(boundaryOverlap)) ? Number(boundaryOverlap) : 20));
  const truncatedTabs = [];
  const tabErrors = [];
  const tabSlices = {};
  // Allow pacing and transport overhead for longer lists; keep a hard timeout per tab.
  const timeout = annualScan ? Math.min(1_800_000, 90_000 + sliceWindowCount * 500) : 90_000;
  const baseArgs = annualScan ? SAFE_YTDLP_BASE_ARGS.filter(arg => arg !== '--no-warnings') : SAFE_YTDLP_BASE_ARGS;
  const excluded = new Set();
  const temporary = new Set();
  const excludedBuckets = new Map();
  const excludedMeta = new Map();
  const tabs = [
    { name: 'videos', url: `https://www.youtube.com/channel/${channelId}/videos`, fromStreamsTab: false, fromShortsTab: false },
    { name: 'streams', url: `https://www.youtube.com/channel/${channelId}/streams`, fromStreamsTab: true, fromShortsTab: false },
    { name: 'shorts', url: `https://www.youtube.com/channel/${channelId}/shorts`, fromStreamsTab: false, fromShortsTab: true },
  ];

  for (const tab of tabs) {
    if (tab.fromShortsTab && !includeShorts) continue;
    const cursor = tabCursors?.[tab.name] || null;
    if (annualScan && cursor?.done === true) {
      const doneStart = Math.max(1, Number(cursor.nextStart || 1));
      tabSlices[tab.name] = {
        start: doneStart,
        end: doneStart,
        nextStart: doneStart,
        fetchedCount: 0,
        processedCount: 0,
        truncated: false,
        done: true,
        skippedDone: true,
        sliceIds: [],
        firstEntryId: '',
        lastEntryId: '',
      };
      continue;
    }
    const rawStart = Math.max(1, Number(cursor?.nextStart || 1));
    const prevAnchorIds = (annualScan && rawStart > 1)
      ? (Array.isArray(cursor?.anchorIds) && cursor.anchorIds.length
          ? cursor.anchorIds.map((id) => String(id || '').trim()).filter(Boolean)
          : (cursor?.lastEntryId ? [String(cursor.lastEntryId).trim()] : []))
      : [];
    const prevHeadIds = (annualScan && rawStart > 1)
      ? (Array.isArray(cursor?.headIds) && cursor.headIds.length
          ? cursor.headIds.map((id) => String(id || '').trim()).filter(Boolean)
          : (cursor?.firstEntryId ? [String(cursor.firstEntryId).trim()] : []))
      : [];
    const boundaryOverlap = (annualScan && rawStart > 1 && prevAnchorIds.length > 0 && overlapLimit > 0)
      ? Math.min(overlapLimit, rawStart - 1)
      : 0;
    let tabStart = Math.max(1, rawStart - boundaryOverlap);
    const totalFetchWindow = sliceWindowCount + boundaryOverlap;
    const playlistEnd = tabStart + totalFetchWindow - 1;
    const failed = tabRetries?.[tab.name];
    if (failed?.retryAt > nowMs) {
      tabErrors.push({tab:tab.name, error:'YOUTUBE_TAB_WAITING'});
      tabSlices[tab.name] = {
        start: tabStart,
        rawStart,
        end: playlistEnd,
        nextStart: rawStart,
        fetchedCount: 0,
        processedCount: 0,
        truncated: false,
        done: false,
        errored: true,
        blocked: false,
        sliceIds: [],
        anchorIds: prevAnchorIds,
        headIds: prevHeadIds,
        cumulativeShift: Number(cursor?.cumulativeShift || 0),
      };
      continue;
    }
    try {
      const cached = pageCache?.get(tab.name);
      const fetchTabRange = async (tabUrl, rangeStart, rangeEnd, { useSinglePlaylistEnd = false, forceSingleRequest = false } = {}) => {
        const useProgressive = !forceSingleRequest && (progressiveSlice === true || (progressiveSlice !== false && annualScan && execFileFn === defaultExecFile && sliceWindowCount > 90));
        const paceSeconds = String(sleepRequests ?? (useProgressive ? 2 : (annualScan ? 10 : 3)));
        const execFlatSlice = async (sStart, sEnd, allowSingleEnd = false) => {
          const rangeArgs = (allowSingleEnd && useSinglePlaylistEnd && sStart === 1)
            ? ['--playlist-end', String(sEnd)]
            : ['--playlist-items', `${sStart}:${sEnd}`];
          const args = [
            ...baseArgs,
            ...SAFE_YTDLP_YOUTUBE_TAB_ARGS,
            '--sleep-requests', paceSeconds, '--retries', '0', '--extractor-retries', '0',
            '--flat-playlist',
            '--dump-single-json',
            ...rangeArgs,
            tabUrl,
          ];
          const { stdout, stderr } = await execFileFn(binaryPath, args, {
            timeout,
            maxBuffer: 32 * 1024 * 1024,
          });
          const blocked = youtubeListingStopReason(stderr);
          if (blocked) {
            return { blocked, stderr, channelId: '', entries: [] };
          }
          const parsed = JSON.parse(String(stdout || '{}'));
          // yt-dlp can return exit code 0 and the first pages after losing a continuation.
          if ((annualScan || useProgressive) && (!Array.isArray(parsed?.entries) ||
              /incomplete data|unable to download (?:api page|webpage)|giving up after|timed out|connection reset/i.test(stderr))) {
            throw new Error('YOUTUBE_INCOMPLETE_LISTING');
          }
          if (parsed.channel_id && parsed.channel_id !== channelId) throw new Error('YOUTUBE_CHANNEL_MISMATCH');
          return {
            blocked: null,
            stderr,
            channelId: parsed.channel_id || '',
            entries: Array.isArray(parsed?.entries) ? parsed.entries : [],
          };
        };
        if (!useProgressive) {
          const single = await execFlatSlice(rangeStart, rangeEnd, true);
          if (single.blocked) {
            return {
              blocked: single.blocked,
              stderr: single.stderr,
              channelId: '',
              entries: [],
              exhaustedBeforeEnd: false,
              hitOldCutoff: false,
              intraPositiveShift: 0,
              intraOverlapMutated: false,
              continuityBroken: false,
            };
          }
          const expectedCount = Math.max(0, rangeEnd - rangeStart + 1);
          return {
            blocked: null,
            stderr: single.stderr,
            channelId: single.channelId,
            entries: single.entries,
            exhaustedBeforeEnd: single.entries.length < expectedCount,
            hitOldCutoff: false,
            intraPositiveShift: 0,
            intraOverlapMutated: false,
            continuityBroken: false,
          };
        }
        const SUB_OVERLAP = 16;
        const ranges = rangeStart === 1
          ? [
              [1, Math.min(90, rangeEnd)],
              ...(rangeEnd > 90 ? [[91, Math.min(300, rangeEnd)]] : []),
              ...(rangeEnd > 300 ? [[301, rangeEnd]] : []),
            ]
          : (() => {
              const outRanges = [];
              for (let s = rangeStart; s <= rangeEnd; s += 300) {
                outRanges.push([s, Math.min(s + 299, rangeEnd)]);
              }
              return outRanges;
            })();
        const collectedEntries = [];
        const collectedPosMap = new Map();
        const pushEntryUnique = (entry) => {
          const eid = typeof entry?.id === 'string' ? entry.id.trim() : '';
          if (eid && collectedPosMap.has(eid)) return;
          const idx = collectedEntries.length;
          collectedEntries.push(entry);
          if (eid) collectedPosMap.set(eid, idx);
        };
        let resolvedChannelId = '';
        let exhaustedBeforeEnd = false;
        let hitOldCutoff = false;
        let intraPositiveShift = 0;
        let intraOverlapMutated = false;
        let intraProbeEnd = 0;
        let continuityBroken = false;
        const findAnchorInSlice = (list, minCollectedIdx = 0) => {
          for (let i = list.length - 1; i >= 0; i -= 1) {
            const eid = typeof list[i]?.id === 'string' ? list[i].id.trim() : '';
            if (!eid) continue;
            const colIdx = collectedPosMap.get(eid);
            if (colIdx !== undefined && colIdx >= minCollectedIdx) {
              return { sliceIdx: i, collectedIdx: colIdx };
            }
          }
          return null;
        };
        for (const [logicalStart, sliceEnd] of ranges) {
          const isFirst = collectedEntries.length === 0;
          const fetchStart = isFirst ? logicalStart : Math.max(rangeStart, logicalStart - SUB_OVERLAP);
          const sliceRes = await execFlatSlice(fetchStart, sliceEnd, false);
          if (sliceRes.blocked) {
            return {
              blocked: sliceRes.blocked,
              stderr: sliceRes.stderr,
              channelId: resolvedChannelId || '',
              entries: collectedEntries,
              exhaustedBeforeEnd: false,
              hitOldCutoff: false,
              intraPositiveShift,
              intraOverlapMutated,
              continuityBroken: true,
            };
          }
          if (!resolvedChannelId && sliceRes.channelId) resolvedChannelId = sliceRes.channelId;
          const sliceEntries = sliceRes.entries;
          let appendedEntries = [];
          if (isFirst) {
            for (const row of sliceEntries) pushEntryUnique(row);
            appendedEntries = sliceEntries;
          } else {
            const preLen = collectedEntries.length;
            const minOverlapIdx = Math.max(0, preLen - Math.max(SUB_OVERLAP * 2, 32));
            let match = findAnchorInSlice(sliceEntries, minOverlapIdx) || findAnchorInSlice(sliceEntries, 0);
            if (!match && fetchStart > rangeStart) {
              let cursorStart = fetchStart;
              for (let lbStep = 0; lbStep < 2 && !match && cursorStart > rangeStart; lbStep += 1) {
                const lbStart = Math.max(rangeStart, cursorStart - 100);
                const lbEnd = Math.min(sliceEnd, cursorStart + SUB_OVERLAP - 1);
                const lbRes = await execFlatSlice(lbStart, lbEnd, false);
                if (lbRes.blocked) {
                  return {
                    blocked: lbRes.blocked,
                    stderr: lbRes.stderr,
                    channelId: resolvedChannelId || '',
                    entries: collectedEntries,
                    exhaustedBeforeEnd: false,
                    hitOldCutoff: false,
                    intraPositiveShift,
                    intraOverlapMutated: true,
                    continuityBroken: true,
                  };
                }
                if (!resolvedChannelId && lbRes.channelId) resolvedChannelId = lbRes.channelId;
                const lbMatch = findAnchorInSlice(lbRes.entries, 0);
                if (lbMatch) {
                  intraOverlapMutated = true;
                  intraProbeEnd = Math.max(intraProbeEnd, (fetchStart - rangeStart) + SUB_OVERLAP);
                  for (const row of lbRes.entries.slice(lbMatch.sliceIdx + 1)) {
                    const beforeLen = collectedEntries.length;
                    pushEntryUnique(row);
                    if (collectedEntries.length > beforeLen) appendedEntries.push(row);
                  }
                  if (lbRes.entries.length < (lbEnd - lbStart + 1) && sliceEntries.length === 0) {
                    exhaustedBeforeEnd = true;
                  }
                  match = findAnchorInSlice(sliceEntries, 0);
                  break;
                }
                cursorStart = lbStart;
              }
            }
            if (match) {
              const expectedAnchorSliceIdx = match.collectedIdx - Math.max(0, fetchStart - rangeStart);
              const subShift = match.sliceIdx - expectedAnchorSliceIdx;
              if (subShift > 0) {
                intraPositiveShift += subShift;
                intraProbeEnd = Math.max(intraProbeEnd, (fetchStart - rangeStart) + Math.max(SUB_OVERLAP, subShift));
              } else if (subShift < 0) {
                intraProbeEnd = Math.max(intraProbeEnd, 50);
              }
              if (subShift !== 0) intraOverlapMutated = true;
              for (const row of sliceEntries.slice(match.sliceIdx + 1)) {
                const beforeLen = collectedEntries.length;
                pushEntryUnique(row);
                if (collectedEntries.length > beforeLen) appendedEntries.push(row);
              }
            } else if (!exhaustedBeforeEnd) {
              continuityBroken = true;
              intraOverlapMutated = true;
              break;
            }
          }
          const expectedCount = sliceEnd - fetchStart + 1;
          if (sliceEntries.length < expectedCount) {
            exhaustedBeforeEnd = true;
            break;
          }
          let tailOldStreak = 0;
          const tailRows = appendedEntries.slice(-20);
          const sliceBaseIdx = Math.max(0, collectedEntries.length - tailRows.length);
          for (const [rOffset, row] of tailRows.entries()) {
            // Ignore top-pinned channel items (indices 0..2) so pinned older videos never falsely trigger cutoff.
            if (sliceBaseIdx + rOffset < 3) continue;
            const approxMs = parseFlatPlaylistEntryTimestampMs(row);
            const cutoffLimit = cutoffMs - 45 * DAY_MS;
            if (Number.isFinite(approxMs) && approxMs < cutoffLimit) {
              tailOldStreak += 1;
            } else if (Number.isFinite(approxMs)) {
              tailOldStreak = 0;
            }
          }
          if (tailOldStreak >= 8) {
            hitOldCutoff = true;
            break;
          }
        }
        return {
          blocked: null,
          stderr: '',
          channelId: resolvedChannelId || '',
          entries: collectedEntries,
          exhaustedBeforeEnd,
          hitOldCutoff,
          intraPositiveShift,
          intraOverlapMutated,
          intraProbeEnd,
          continuityBroken,
        };
      };

      let data;
      let hitOldCutoffInSlice = false;
      let mainExhaustedBeforeEnd = false;
      let mainIntraPositiveShift = 0;
      let mainIntraOverlapMutated = false;
      let mainIntraProbeEnd = 0;
      let mainContinuityBroken = false;
      if (cached && Number(cached.start || 1) === tabStart && (cached.end === playlistEnd || cached.data.entries.length < totalFetchWindow)) {
        data = cached.data;
        mainExhaustedBeforeEnd = data.entries.length < totalFetchWindow;
      } else {
        const mainFetch = await fetchTabRange(tab.url, tabStart, playlistEnd, { useSinglePlaylistEnd: true });
        if (mainFetch.blocked) {
          tabErrors.push(listingBlock(tab.name, mainFetch.blocked, nowMs, mainFetch.stderr));
          tabSlices[tab.name] = {
            start: tabStart,
            rawStart,
            end: playlistEnd,
            nextStart: rawStart,
            fetchedCount: mainFetch.entries.length,
            processedCount: 0,
            truncated: false,
            done: false,
            errored: true,
            blocked: true,
            sliceIds: [],
            anchorIds: prevAnchorIds,
            headIds: prevHeadIds,
            cumulativeShift: Number(cursor?.cumulativeShift || 0),
          };
          break;
        }
        hitOldCutoffInSlice = mainFetch.hitOldCutoff;
        mainExhaustedBeforeEnd = mainFetch.exhaustedBeforeEnd;
        mainIntraPositiveShift = Number(mainFetch.intraPositiveShift || 0);
        mainIntraOverlapMutated = Boolean(mainFetch.intraOverlapMutated);
        mainIntraProbeEnd = Number(mainFetch.intraProbeEnd || 0);
        mainContinuityBroken = Boolean(mainFetch.continuityBroken);
        data = { ...(mainFetch.channelId ? { channel_id: mainFetch.channelId } : {}), entries: mainFetch.entries };
      }
      const attachFetchedOwner = (rows, cid) => (
        cid ? rows.map((e) => (e && !e.channel_id ? { ...e, channel_id: cid } : e)) : rows
      );
      let entries = Array.isArray(data?.entries) ? data.entries : [];
      const anchorSet = new Set(prevAnchorIds);
      const findLastAnchorIdx = (list) => {
        if (!annualScan || boundaryOverlap <= 0 || anchorSet.size === 0) return -1;
        let found = -1;
        for (let i = 0; i < list.length; i += 1) {
          const eid = typeof list[i]?.id === 'string' ? list[i].id.trim() : '';
          if (eid && anchorSet.has(eid)) found = i;
        }
        return found;
      };
      let anchorIdx = findLastAnchorIdx(entries);
      // Inline lookback recovers shifts caused by >20 deletions without losing the current batch window.
      if (annualScan && boundaryOverlap > 0 && anchorSet.size > 0 && anchorIdx === -1 && tabStart > 1) {
        const lookbackStart = Math.max(1, tabStart - 100);
        if (lookbackStart < tabStart) {
          const prefixFetch = await fetchTabRange(tab.url, lookbackStart, tabStart - 1, { useSinglePlaylistEnd: false, forceSingleRequest: true });
          if (prefixFetch.blocked) {
            tabErrors.push(listingBlock(tab.name, prefixFetch.blocked, nowMs, prefixFetch.stderr));
            tabSlices[tab.name] = {
              start: tabStart,
              rawStart,
              end: playlistEnd,
              nextStart: rawStart,
              fetchedCount: entries.length,
              processedCount: 0,
              truncated: false,
              done: false,
              errored: true,
              blocked: true,
              sliceIds: [],
              anchorIds: prevAnchorIds,
              headIds: prevHeadIds,
              cumulativeShift: Number(cursor?.cumulativeShift || 0),
            };
            break;
          }
          if (prefixFetch.entries.length > 0) {
            entries = [...attachFetchedOwner(prefixFetch.entries, prefixFetch.channelId), ...entries];
            tabStart = lookbackStart;
            anchorIdx = findLastAnchorIdx(entries);
          }
        }
      }
      const boundaryBacktrack = Boolean(
        annualScan
        && boundaryOverlap > 0
        && anchorSet.size > 0
        && anchorIdx === -1
        && tabStart > 1,
      );
      const postAnchorStartIdx = anchorIdx >= 0 ? (anchorIdx + 1) : 0;
      const postAnchorEntriesCount = Math.max(0, entries.length - postAnchorStartIdx);
      const rawWindowFull = Boolean(annualScan && !hitOldCutoffInSlice && !mainExhaustedBeforeEnd);
      let isTabTruncated = boundaryBacktrack
        || mainContinuityBroken
        || Boolean(annualScan && !hitOldCutoffInSlice && (postAnchorEntriesCount > maxPlaylistItems || rawWindowFull));
      const visibleCount = boundaryBacktrack
        ? entries.length
        : Math.min(entries.length, postAnchorStartIdx + maxPlaylistItems);
      const visibleEntries = entries.slice(0, visibleCount);
      const postAnchorVisibleEntries = anchorIdx >= 0 ? visibleEntries.slice(postAnchorStartIdx) : visibleEntries;
      const sliceIds = visibleEntries.map((e) => (typeof e?.id === 'string' ? e.id.trim() : '')).filter(Boolean);
      const postAnchorSliceIds = postAnchorVisibleEntries.map((e) => (typeof e?.id === 'string' ? e.id.trim() : '')).filter(Boolean);

      const shiftDelta = (anchorIdx >= 0 && boundaryOverlap > 0)
        ? ((tabStart + anchorIdx) - (rawStart - 1))
        : 0;
      let cumulativeShift = Math.max(0, Number(cursor?.cumulativeShift || 0)) + Math.max(0, shiftDelta) + Math.max(0, mainIntraPositiveShift);
      let nextAnchorIds = (boundaryBacktrack || mainContinuityBroken) ? prevAnchorIds : sliceIds.slice(-16);
      let nextHeadIds = rawStart === 1 ? sliceIds.slice(0, 50) : prevHeadIds;
      let headCatchup = false;
      const supplementalEntries = [];
      let computedNextStart = mainContinuityBroken
        ? rawStart
        : (boundaryBacktrack
            ? Math.max(1, tabStart - maxPlaylistItems)
            : (tabStart + visibleEntries.length));

      if (annualScan && rawStart === 1 && !isTabTruncated && !mainContinuityBroken && (mainIntraPositiveShift > 0 || mainIntraOverlapMutated)) {
        const intraEnd = Math.min(playlistEnd, Math.max(50 + Math.max(0, mainIntraPositiveShift), mainIntraProbeEnd));
        const intraProbe = await fetchTabRange(tab.url, 1, intraEnd, { useSinglePlaylistEnd: false, forceSingleRequest: true });
        if (intraProbe.blocked) {
          tabErrors.push(listingBlock(tab.name, intraProbe.blocked, nowMs, intraProbe.stderr));
          tabSlices[tab.name] = {
            start: tabStart,
            rawStart,
            end: playlistEnd,
            nextStart: rawStart,
            fetchedCount: entries.length,
            processedCount: 0,
            truncated: false,
            done: false,
            errored: true,
            blocked: true,
            sliceIds: [],
            anchorIds: prevAnchorIds,
            headIds: prevHeadIds,
            cumulativeShift,
          };
          break;
        }
        supplementalEntries.push(...attachFetchedOwner(intraProbe.entries, intraProbe.channelId));
      }

      // Before marking a multi-batch tab done, probe the top head and any shift gap
      // so videos inserted or un-privatized mid-list (including behind pinned top entries) are never missed.
      if (annualScan && rawStart > 1 && prevHeadIds.length > 0 && !isTabTruncated) {
        const headProbe = await fetchTabRange(tab.url, 1, 50, { useSinglePlaylistEnd: false, forceSingleRequest: true });
        if (headProbe.blocked) {
          tabErrors.push(listingBlock(tab.name, headProbe.blocked, nowMs, headProbe.stderr));
          tabSlices[tab.name] = {
            start: tabStart,
            rawStart,
            end: playlistEnd,
            nextStart: rawStart,
            fetchedCount: entries.length,
            processedCount: 0,
            truncated: false,
            done: false,
            errored: true,
            blocked: true,
            sliceIds: [],
            anchorIds: prevAnchorIds,
            headIds: prevHeadIds,
            cumulativeShift,
          };
          break;
        }
        const headIdsNow = headProbe.entries.map((e) => (typeof e?.id === 'string' ? e.id.trim() : '')).filter(Boolean);
        const headSet = new Set(prevHeadIds);
        const firstKnownHeadIdx = headIdsNow.findIndex((id) => headSet.has(id));
        supplementalEntries.push(...attachFetchedOwner(headProbe.entries, headProbe.channelId));
        if (firstKnownHeadIdx === -1 && !headProbe.exhaustedBeforeEnd) {
          isTabTruncated = true;
          headCatchup = true;
          computedNextStart = 51;
          nextAnchorIds = headIdsNow.slice(-16);
          nextHeadIds = headIdsNow.slice(0, 50);
          cumulativeShift = 0;
        } else {
          let shiftAtHeadEnd = 0;
          for (let hi = headIdsNow.length - 1; hi >= 0; hi -= 1) {
            const prevIdx = prevHeadIds.indexOf(headIdsNow[hi]);
            if (prevIdx >= 0) {
              shiftAtHeadEnd = hi - prevIdx;
              break;
            }
          }
          if (cumulativeShift > shiftAtHeadEnd && rawStart > 51) {
            const gapEnd = Math.max(51, rawStart - 1 + Math.max(0, cumulativeShift) + Math.max(0, -shiftAtHeadEnd));
            const gapProbe = await fetchTabRange(tab.url, 51, gapEnd, { useSinglePlaylistEnd: false, forceSingleRequest: true });
            if (gapProbe.blocked) {
              tabErrors.push(listingBlock(tab.name, gapProbe.blocked, nowMs, gapProbe.stderr));
              tabSlices[tab.name] = {
                start: tabStart,
                rawStart,
                end: playlistEnd,
                nextStart: rawStart,
                fetchedCount: entries.length,
                processedCount: 0,
                truncated: false,
                done: false,
                errored: true,
                blocked: true,
                sliceIds: [],
                anchorIds: prevAnchorIds,
                headIds: prevHeadIds,
                cumulativeShift,
              };
              break;
            }
            supplementalEntries.push(...attachFetchedOwner(gapProbe.entries, gapProbe.channelId));
          }
        }
      }

      if (isTabTruncated) truncatedTabs.push(tab.name);
      tabSlices[tab.name] = {
        start: tabStart,
        rawStart,
        end: playlistEnd,
        fetchedCount: entries.length,
        processedCount: visibleEntries.length,
        postAnchorProcessedCount: postAnchorVisibleEntries.length,
        overlapCount: anchorIdx >= 0 ? (anchorIdx + 1) : 0,
        boundaryBacktrack,
        headCatchup,
        continuityBroken: mainContinuityBroken,
        intraPositiveShift: mainIntraPositiveShift,
        rawWindowFull,
        cumulativeShift,
        truncated: isTabTruncated,
        reachedOldCutoff: hitOldCutoffInSlice,
        nextStart: computedNextStart,
        done: !isTabTruncated,
        sliceIds,
        postAnchorSliceIds,
        anchorIds: nextAnchorIds,
        headIds: nextHeadIds,
        firstEntryId: sliceIds[0] || '',
        lastEntryId: sliceIds.at(-1) || '',
      };
      let consecutiveOlder = 0;
      let incomplete = false;
      const mergeStream = [...entries, ...supplementalEntries];
      for (const [index, entry] of mergeStream.entries()) {
        const isSupplemental = index >= entries.length;
        const owner = entry?.channel_id || data.channel_id;
        if (owner && owner !== channelId) continue;
        const videoId = typeof entry?.id === 'string' ? entry.id.trim() : '';
        const liveStatus = String(entry?.live_status || '').toLowerCase();
        const availability = String(entry?.availability || '').toLowerCase();
        const unavailable = excludedYoutubeListing(availability, liveStatus) || entry?.is_live || entry?.is_upcoming;
        // Keep verified neighbours but retry this tab if a possible public
        // upload in the requested page cannot be identified.
        if (!owner || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
          if (annualScan && !unavailable && (isSupplemental || index < visibleCount)) incomplete = true;
          continue;
        }
        if (unavailable) {
          const bucket = classifyYoutubeAvailability({
            availability,
            liveStatus: liveStatus || (entry?.is_live ? 'is_live' : (entry?.is_upcoming ? 'is_upcoming' : '')),
          }) || 'other_restricted';
          // A private duplicate takes precedence even when another tab says "live".
          if (excludedYoutubeListing(availability)) {
            temporary.delete(videoId);
            excludedBuckets.set(videoId, bucket);
          } else if (!excluded.has(videoId)) {
            temporary.add(videoId);
            excludedBuckets.set(videoId, bucket);
          }
          excluded.add(videoId);
          excludedMeta.set(videoId, {
            channelId: owner || channelId,
            fromStreamsTab: Boolean(tab.fromStreamsTab),
            fromShortsTab: Boolean(tab.fromShortsTab || entry?.url?.includes('/shorts/')),
          });
          merged.delete(videoId);
          continue;
        }
        // A restriction on the lookahead row still overrides a duplicate in the visible page.
        if ((!isSupplemental && annualScan && index >= visibleCount) || excluded.has(videoId)) continue;
        const entryUrl = String(entry?.url || '');
        const isShortUrl = entryUrl.includes('/shorts/');
        if ((tab.name === 'videos' || tab.name === 'streams') && isShortUrl) continue;

        const approxMs = parseFlatPlaylistEntryTimestampMs(entry);
        const isApproxTs = isApproximateFlatPlaylistEntryTimestamp(entry, { isTabListing: true });
        const cutoffLimit = cutoffMs - 45 * DAY_MS;
        // In annual mode the caller counts exact dates, including cached watch metadata.
        // Always ignore top-3 pinned channel entries when building the old-date streak,
        // and reset the streak whenever an in-window entry appears after older entries.
        const globalIndex = (tabStart - 1) + index;
        if (!annualScan && !isSupplemental && globalIndex >= 3 && Number.isFinite(approxMs) && approxMs < cutoffLimit) {
          consecutiveOlder += 1;
          if (consecutiveOlder >= 8) continue;
        } else if (Number.isFinite(approxMs) && approxMs >= cutoffLimit) {
          consecutiveOlder = 0;
        }

        const existing = merged.get(videoId);
        const durationSeconds = Number.isFinite(Number(entry?.duration)) && Number(entry.duration) > 0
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
          liveStatus: entry.was_live ? 'was_live' : liveStatus || existing?.liveStatus || '',
          actualStartTime: existing?.actualStartTime || '',
          ...(((isSupplemental && !existing) || existing?.fromHeadGapProbe) ? { fromHeadGapProbe: true } : {}),
        });
      }
      if (incomplete) throw new Error('YOUTUBE_INCOMPLETE_LISTING');
      if (pageCache && cached?.data !== data) {
        pageCache.set(tab.name,{start:tabStart,end:playlistEnd,data:{entries,channel_id:data.channel_id}});
      }
      if (tabRetries) delete tabRetries[tab.name];
    } catch (err) {
      const error = err?.message || String(err);
      const stopReason = youtubeListingStopReason(err?.stderr) || youtubeListingStopReason(error);
      // An absent tab is normal for channels that never streamed or uploaded.
      // Other extraction errors (including incomplete lists) remain retryable.
      if (annualScan && !stopReason &&
          /This channel does not have a (?:videos|streams|live|shorts) tab\b/i.test(String(err?.stderr || error))) {
        pageCache?.set(tab.name,{start:tabStart,end:playlistEnd,data:{entries:[]}});
        tabSlices[tab.name] = {
          start: tabStart,
          end: playlistEnd,
          nextStart: tabStart,
          fetchedCount: 0,
          processedCount: 0,
          truncated: false,
          done: true,
          missingTab: true,
          sliceIds: [],
          firstEntryId: '',
          lastEntryId: '',
        };
        if (tabRetries) delete tabRetries[tab.name];
        continue;
      }
      if (tabRetries && !stopReason) {
        const misses = Math.min(5,(failed?.misses || 0) + 1);
        tabRetries[tab.name] = {misses, retryAt:nowMs + Math.min(24,2 ** misses) * 3600000};
      }
      tabSlices[tab.name] = {
        start: tabStart,
        end: playlistEnd,
        nextStart: tabStart,
        fetchedCount: 0,
        processedCount: 0,
        truncated: false,
        done: false,
        errored: true,
        blocked: Boolean(stopReason),
        sliceIds: [],
      };
      tabErrors.push(stopReason ? listingBlock(tab.name, stopReason, nowMs, err?.stderr, error) : {tab:tab.name,error});
      if (stopReason) break;
    }
  }

  return {
    entries: [...merged.values()],
    ...(excluded.size ? {excludedVideoIds:[...excluded]} : {}),
    ...(excludedBuckets.size ? {excludedBuckets: Object.fromEntries(excludedBuckets)} : {}),
    ...(annualScan && excludedMeta.size ? { excludedMeta: Object.fromEntries(excludedMeta) } : {}),
    tabErrors,
    ...(annualScan && {truncatedTabs, tabSlices}),
    ...(annualScan && temporary.size && {temporaryVideoIds:[...temporary]}),
  };
}

export function isYoutubeRateLimitOrBotError(text = '') {
  const msg = String(text || '');
  return /\bHTTP(?: Error)?\s*(?:429|403)\b|too many requests|rate[._ -]?limit|unusual[._ -]?traffic|not a bot|confirm you(?:'re| are) not a bot|\/sorry\/|g-recaptcha|봇이|로봇|비정상적인\s*트래픽|자동화된/i.test(msg);
}

export function hasExplicitZeroLikeUiEvidence(html = '') {
  const src = String(html || '');
  if (!src) return false;
  if (/"likeCountIfIndifferentNumber"\s*:\s*(?:"0"|\{\s*"simpleText"\s*:\s*"0"\s*\})/.test(src)) return true;
  if (/"factoidRenderer"\s*:\s*\{[\s\S]{0,320}?"accessibilityText"\s*:\s*"(?:좋아요\s*0\s*개|0\s*likes?|no\s*likes)"/i.test(src)) return true;
  if (/"toggleButtonRenderer"[\s\S]{0,600}?"accessibility(?:Data)?"[\s\S]{0,240}?"label"\s*:\s*"(?:좋아요\s*0\s*개|0\s*likes?|no\s*likes)"/i.test(src)) return true;
  return false;
}

export function extractYoutubeLikeCountFromWatchHtml(html = '', { viewCount = null } = {}) {
  const src = String(html || '');
  if (!src) return null;
  const indifferent = src.match(/"likeCountIfIndifferentNumber"\s*:\s*(?:"([\d,]+)"|\{\s*"simpleText"\s*:\s*"([\d,]+)"\s*\})/);
  if (indifferent) {
    const parsed = parseObservedCount(indifferent[1] || indifferent[2], { allowZero: true });
    if (parsed != null && parsed > 0) return parsed;
    if (parsed === 0) return 0;
  }
  const factoidCount = src.match(/"factoidRenderer"\s*:\s*\{[\s\S]{0,320}?"accessibilityText"\s*:\s*"(?:좋아요\s*([\d,]+)\s*개|([\d,]+)\s*likes?)"/i);
  if (factoidCount) {
    const parsed = parseObservedCount(factoidCount[1] || factoidCount[2], { allowZero: true });
    if (parsed != null && parsed > 0) return parsed;
    if (parsed === 0) return 0;
  }
  const hasExplicitZero = hasExplicitZeroLikeUiEvidence(src);
  if (hasExplicitZero) return 0;
  for (const re of [
    /"likeCount"\s*:\s*"(\d+)"/,
    /"likeCount"\s*:\s*(\d+)\b/,
  ]) {
    const m = src.match(re);
    if (m) {
      const parsed = parseObservedCount(m[1], { allowZero: true });
      if (parsed != null && parsed > 0) return parsed;
      if (parsed === 0) return (viewCount === 0 || hasExplicitZero) ? 0 : null;
    }
  }
  return null;
}

export function parseYoutubePlayerResponseHtml(html, videoId) {
  const htmlHead = String(html || '').slice(0, 32_768);
  if (/<form[^>]+(?:\/sorry\/|id=["']captcha-form)|<title>[^<]*(?:unusual traffic|before you continue to youtube)|class=["']g-recaptcha["']|비정상적인\s*트래픽|detected unusual traffic/i.test(htmlHead)) {
    return { unavailable: true, providerBlocked: true, availabilityCategory: 'login_required', reason: 'youtube_sorry_challenge' };
  }
  const player = extractBalancedJsonAfter(html, 'ytInitialPlayerResponse = ')
    || extractBalancedJsonAfter(html, '"ytInitialPlayerResponse":');
  if (!player || typeof player !== 'object') return null;

  const status = String(player?.playabilityStatus?.status || '');
  const reason = String(player?.playabilityStatus?.reason || '');
  const availCat = classifyYoutubeAvailability({ status, reason });
  if (
    status === 'LOGIN_REQUIRED'
    && (
      isYoutubeRateLimitOrBotError(reason)
      || !['age_restricted', 'private', 'members_only'].includes(availCat || '')
    )
  ) {
    return { unavailable: true, providerBlocked: true, availabilityCategory: 'login_required', reason: reason || status };
  }
  if (
    status === 'LOGIN_REQUIRED' ||
    status === 'ERROR' ||
    status === 'LIVE_STREAM_OFFLINE' ||
    (status === 'UNPLAYABLE' && /member|가입|sponsor|private/i.test(reason))
  ) {
    return {
      unavailable: true,
      availabilityCategory: availCat || 'other_restricted',
      reason: reason || status,
    };
  }

  const details = player?.videoDetails || {};
  const micro = player?.microformat?.playerMicroformatRenderer || {};
  if (micro.isUnlisted === false && status && status !== 'OK') {
    return {
      unavailable: true,
      availabilityCategory: classifyYoutubeAvailability({ status, reason }) || 'other_restricted',
      reason: reason || status,
    };
  }
  const actualStartTime = String(micro?.liveBroadcastDetails?.startTimestamp || '');
  const isLiveNow = Boolean(micro?.liveBroadcastDetails?.isLiveNow || details?.isLive);
  if (isLiveNow || details?.isUpcoming) {
    return { unavailable: true, availabilityCategory: 'live_or_upcoming', reason: 'live_or_upcoming' };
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
  const likeRaw = details.likeCount ?? micro.likeCount;
  const rawParsedLike = parseObservedCount(likeRaw, { allowZero: true });
  const htmlLike = extractYoutubeLikeCountFromWatchHtml(html, { viewCount });
  let likeCount = null;
  if (rawParsedLike != null && rawParsedLike > 0) {
    likeCount = rawParsedLike;
  } else if (htmlLike != null) {
    likeCount = htmlLike;
  } else if (rawParsedLike === 0 && (viewCount === 0 || hasExplicitZeroLikeUiEvidence(html))) {
    likeCount = 0;
  }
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
    actualEndTime: String(micro?.liveBroadcastDetails?.endTimestamp || ''),
    durationSeconds,
    viewCount,
    likeCount,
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
    const retryAfterHeader = res.headers?.get?.('retry-after');
    const retryAfterMs = retryAfterHeader ? retryDelay(new Headers({ 'retry-after': retryAfterHeader }), Date.now()) : 0;
    if (res.status === 429 || /\/sorry\//i.test(String(res.url || ''))) {
      await res.body?.cancel?.().catch(() => {});
      return {
        unavailable: true,
        providerBlocked: true,
        reason: `watch_http_${res.status || 429}`,
        ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
      };
    }
    if (res.ok) {
      const html = await res.text();
      parsed = parseYoutubePlayerResponseHtml(html, videoId);
      if (parsed?.unavailable) return parsed;
    } else if (res.status === 403) {
      const bodyHead = String(await res.text().catch(() => '')).slice(0, 32_768);
      if (isYoutubeRateLimitOrBotError(bodyHead)) {
        return {
          unavailable: true,
          providerBlocked: true,
          reason: 'watch_http_403_challenge',
          ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
        };
      }
    } else {
      await res.body?.cancel?.().catch(() => {});
    }
  } catch {
    // Fall back to single-video yt-dlp below if available.
  }

  if (parsed && !parsed.unavailable && parsed.publishedAt && parsed.durationSeconds != null) {
    return { ...parsed, sourceId: parsed.sourceId || 'public_watch' };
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
        return {
          unavailable: true,
          availabilityCategory: classifyYoutubeAvailability({ availability, liveStatus }) || 'other_restricted',
          reason: liveStatus || availability,
        };
      }
      const exactTsSec = Number.isFinite(Number(info?.release_timestamp)) && Number(info.release_timestamp) > 0
        ? Number(info.release_timestamp)
        : (Number.isFinite(Number(info?.timestamp)) && Number(info.timestamp) > 0 ? Number(info.timestamp) : NaN);
      const exactIso = Number.isFinite(exactTsSec) ? new Date(exactTsSec * 1000).toISOString() : '';
      // release_timestamp also exists for ordinary scheduled uploads.
      const actualStart = parsed?.actualStartTime || '';
      const uploadDateIso = /^\d{8}$/.test(String(info?.upload_date || ''))
        ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`
        : (parsed?.publishedDateFallback || '');
      const fallbackViewCount = parseObservedCount(info?.view_count, { allowZero: parsed?.viewCount === 0 });
      const resolvedViewCount = fallbackViewCount ?? (parsed?.viewCount ?? null);
      const fallbackLikeCount = parseObservedCount(info?.like_count, { allowZero: resolvedViewCount === 0 || parsed?.likeCount === 0 });
      const resolvedLikeCount = fallbackLikeCount ?? (parsed?.likeCount ?? null);
      return {
        unavailable: false,
        videoId,
        channelId: String(info?.channel_id || parsed?.channelId || ''),
        title: String(parsed?.title || info?.title || videoId).trim(),
        description: String(parsed?.description || info?.description || '').trim(),
        publishedAt: exactIso || parsed?.publishedAt || (uploadDateIso ? `${uploadDateIso}T00:00:00Z` : ''),
        actualStartTime: actualStart,
        actualEndTime: parsed?.actualEndTime || '',
        durationSeconds: Number.isFinite(Number(info?.duration)) ? Math.round(Number(info.duration)) : (parsed?.durationSeconds ?? null),
        viewCount: resolvedViewCount,
        likeCount: resolvedLikeCount,
        sourceId: (parsed?.viewCount == null && fallbackViewCount != null) ? 'ytdlp_watch' : (parsed?.sourceId || 'public_watch'),
        isLiveContent: Boolean(liveStatus === 'was_live' || actualStart || parsed?.isLiveContent),
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        playbackStatus: 'playable',
      };
    } catch (err) {
      const errText = `${err?.stderr || ''}\n${err?.message || ''}`;
      if (!parsed && isYoutubeRateLimitOrBotError(errText)) {
        const ytdlpRetryHeader = /\bRetry-After:[ \t]*(\d{1,7}|[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT)/i.exec(errText)?.[1];
        const retryAfterMs = ytdlpRetryHeader ? retryDelay(new Headers({ 'retry-after': ytdlpRetryHeader }), Date.now()) : 0;
        return {
          unavailable: true,
          providerBlocked: true,
          reason: 'ytdlp_watch_rate_limited',
          ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
        };
      }
      // Return partial Watch HTML parse if we got one.
    }
  }

  if (parsed && !parsed.publishedAt && parsed.publishedDateFallback) {
    return { ...parsed, publishedAt: `${parsed.publishedDateFallback}T00:00:00Z`, sourceId: parsed.sourceId || 'public_watch' };
  }
  return parsed
    ? { ...parsed, sourceId: parsed.sourceId || 'public_watch' }
    : { unavailable: false, videoId, playbackStatus: 'unverified' };
}

export function parseClockDurationSeconds(raw = '') {
  const s = String(raw || '').trim();
  if (!s || /\b(?:LIVE|UPCOMING|SHORTS|PREMIERE)\b|라이브|예정|쇼츠/i.test(s)) return null;
  const clock = s.match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/);
  if (clock) {
    if (clock[3] !== undefined) {
      return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
    }
    return Number(clock[1]) * 60 + Number(clock[2]);
  }
  return null;
}

function readTextRun(obj) {
  if (!obj) return '';
  if (typeof obj === 'string') return obj.trim();
  if (typeof obj.simpleText === 'string') return obj.simpleText.trim();
  if (typeof obj.content === 'string') return obj.content.trim();
  if (Array.isArray(obj.runs)) {
    return obj.runs.map((r) => String(r?.text || '')).join('').trim();
  }
  return '';
}

const DIRECT_CHALLENGE_HEAD_RE = /<form[^>]+(?:\/sorry\/|id=["']captcha-form)|<title>[^<]*(?:unusual traffic|before you continue to youtube)|class=["']g-recaptcha["']|비정상적인\s*트래픽|detected unusual traffic/i;

export function extractYoutubeTabInitialData(html = '') {
  const src = String(html || '');
  const head = src.slice(0, 32_768);
  if (DIRECT_CHALLENGE_HEAD_RE.test(head)) {
    return { blocked: 'listing_restricted', data: null, innertubeApiKey: '', innertubeContext: null };
  }
  const data = extractBalancedJsonAfter(src, 'var ytInitialData = ')
    || extractBalancedJsonAfter(src, 'ytInitialData = ')
    || extractBalancedJsonAfter(src, '"ytInitialData":');
  const keyMatch = src.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
  const innertubeApiKey = keyMatch ? keyMatch[1] : '';
  const innertubeContext = extractBalancedJsonAfter(src, '"INNERTUBE_CONTEXT":');
  return {
    blocked: null,
    data: data && typeof data === 'object' ? data : null,
    innertubeApiKey,
    innertubeContext: innertubeContext && typeof innertubeContext === 'object' ? innertubeContext : null,
  };
}

function readDurationFromVideoRenderer(vr) {
  const direct = parseClockDurationSeconds(readTextRun(vr?.lengthText));
  if (direct != null) return direct;
  const overlays = Array.isArray(vr?.thumbnailOverlays) ? vr.thumbnailOverlays : [];
  for (const ov of overlays) {
    const t = readTextRun(ov?.thumbnailOverlayTimeStatusRenderer?.text);
    const parsed = parseClockDurationSeconds(t);
    if (parsed != null) return parsed;
  }
  const acc = String(vr?.lengthText?.accessibility?.accessibilityData?.label || '');
  if (acc) {
    const hr = Number(acc.match(/(\d+)\s*(?:시간|hours?|hr)/i)?.[1] || 0);
    const mn = Number(acc.match(/(\d+)\s*(?:분|minutes?|min)/i)?.[1] || 0);
    const sc = Number(acc.match(/(\d+)\s*(?:초|seconds?|sec)/i)?.[1] || 0);
    if (hr || mn || sc) return hr * 3600 + mn * 60 + sc;
  }
  return null;
}

function hasLiveOrUpcomingBadge(vr) {
  if (vr?.upcomingEventData) return 'is_upcoming';
  const overlays = Array.isArray(vr?.thumbnailOverlays) ? vr.thumbnailOverlays : [];
  for (const ov of overlays) {
    const style = String(ov?.thumbnailOverlayTimeStatusRenderer?.style || '').toUpperCase();
    if (style === 'LIVE') return 'is_live';
    if (style === 'UPCOMING') return 'is_upcoming';
  }
  const badges = Array.isArray(vr?.badges) ? vr.badges : [];
  for (const b of badges) {
    const style = String(b?.metadataBadgeRenderer?.style || '').toUpperCase();
    const label = String(b?.metadataBadgeRenderer?.label || '').toUpperCase();
    if (style.includes('LIVE_NOW') || label === 'LIVE' || label === '실시간') return 'is_live';
    if (style.includes('UPCOMING') || label === 'UPCOMING' || label === '공개 예정' || label === '최초 공개 예정') return 'is_upcoming';
  }
  return '';
}

export function collectEntriesFromYoutubeBrowsePayload(payload, {
  channelId = '',
  tabName = 'videos',
  fromStreamsTab = false,
  fromShortsTab = false,
} = {}) {
  const entries = [];
  const excluded = [];
  const continuations = [];
  const seenIds = new Set();
  const seenCont = new Set();

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    const vr = node.videoRenderer || node.gridVideoRenderer;
    if (vr && typeof vr === 'object') {
      const videoId = String(vr.videoId || '').trim();
      if (/^[A-Za-z0-9_-]{11}$/.test(videoId) && !seenIds.has(videoId)) {
        seenIds.add(videoId);
        const liveState = hasLiveOrUpcomingBadge(vr);
        if (liveState) {
          excluded.push({ videoId, bucket: 'live_or_upcoming', liveStatus: liveState });
        } else {
          const title = readTextRun(vr.title) || videoId;
          const durationSeconds = readDurationFromVideoRenderer(vr);
          const viewCount = parseObservedCount(readTextRun(vr.viewCountText) || readTextRun(vr.shortViewCountText), { allowZero: false });
          const isShort = Boolean(fromShortsTab || /\/shorts\//i.test(String(vr.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url || '')));
          entries.push({
            videoId,
            channelId,
            title,
            description: readTextRun(vr.descriptionSnippet),
            url: isShort ? `https://www.youtube.com/shorts/${videoId}` : `https://www.youtube.com/watch?v=${videoId}`,
            durationSeconds,
            publishedAt: '',
            publishedAtApproximate: false,
            thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            viewCount,
            fromStreamsTab: Boolean(fromStreamsTab),
            fromShortsTab: Boolean(fromShortsTab || isShort),
            isShort,
            liveStatus: fromStreamsTab ? 'was_live' : '',
            actualStartTime: '',
            sourceId: 'direct_script_backfill',
          });
        }
      }
    }

    const reel = node.reelItemRenderer;
    if (reel && typeof reel === 'object') {
      const videoId = String(reel.videoId || '').trim();
      if (/^[A-Za-z0-9_-]{11}$/.test(videoId) && !seenIds.has(videoId)) {
        seenIds.add(videoId);
        const title = readTextRun(reel.headline) || String(reel.accessibility?.accessibilityData?.label || '').trim() || videoId;
        const viewCount = parseObservedCount(readTextRun(reel.viewCountText), { allowZero: false });
        entries.push({
          videoId,
          channelId,
          title,
          description: '',
          url: `https://www.youtube.com/shorts/${videoId}`,
          durationSeconds: null,
          publishedAt: '',
          publishedAtApproximate: false,
          thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          viewCount,
          fromStreamsTab: false,
          fromShortsTab: true,
          isShort: true,
          liveStatus: '',
          actualStartTime: '',
          sourceId: 'direct_script_backfill',
        });
      }
    }

    const slvm = node.shortsLockupViewModel;
    if (slvm && typeof slvm === 'object') {
      const rawId = String(
        slvm.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId
        || String(slvm.entityId || '').match(/shorts-shelf-item-([A-Za-z0-9_-]{11})/)?.[1]
        || '',
      ).trim();
      if (/^[A-Za-z0-9_-]{11}$/.test(rawId) && !seenIds.has(rawId)) {
        seenIds.add(rawId);
        const title = readTextRun(slvm.overlayMetadata?.primaryText) || String(slvm.accessibilityText || '').trim() || rawId;
        const viewCount = parseObservedCount(readTextRun(slvm.overlayMetadata?.secondaryText), { allowZero: false });
        entries.push({
          videoId: rawId,
          channelId,
          title,
          description: '',
          url: `https://www.youtube.com/shorts/${rawId}`,
          durationSeconds: null,
          publishedAt: '',
          publishedAtApproximate: false,
          thumbnailUrl: `https://i.ytimg.com/vi/${rawId}/hqdefault.jpg`,
          viewCount,
          fromStreamsTab: false,
          fromShortsTab: true,
          isShort: true,
          liveStatus: '',
          actualStartTime: '',
          sourceId: 'direct_script_backfill',
        });
      }
    }

    const cont = node.continuationItemRenderer;
    if (cont && typeof cont === 'object') {
      const token = String(
        cont.continuationEndpoint?.continuationCommand?.token
        || cont.button?.buttonRenderer?.command?.continuationCommand?.token
        || '',
      ).trim();
      if (token && !seenCont.has(token)) {
        seenCont.add(token);
        continuations.push(token);
      }
    }

    for (const [key, val] of Object.entries(node)) {
      if (key === 'videoRenderer' || key === 'gridVideoRenderer' || key === 'reelItemRenderer' || key === 'shortsLockupViewModel' || key === 'continuationItemRenderer') {
        continue;
      }
      if (val && typeof val === 'object') walk(val);
    }
  };

  walk(payload);
  return { tabName, entries, excluded, continuations };
}

export async function scanYoutubeChannelTabsDirectHtml({
  channelId,
  cutoffMs,
  maxPlaylistItems = 400,
  annualScan = false,
  includeShorts = true,
  fetchFn = globalThis.fetch,
  nowMs = Date.now(),
  delayMs = 300,
} = {}) {
  if (!/^UC[A-Za-z0-9_-]{20,24}$/.test(String(channelId || ''))) {
    throw new Error(`INVALID_YOUTUBE_CHANNEL_ID:${channelId}`);
  }
  const merged = new Map();
  const excluded = new Set();
  const temporary = new Set();
  const excludedBuckets = new Map();
  const excludedMeta = new Map();
  const tabErrors = [];
  const truncatedTabs = [];
  const tabSlices = {};
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept-Language': 'ko-KR,ko;q=0.9',
  };
  const tabs = [
    { name: 'videos', url: `https://www.youtube.com/channel/${channelId}/videos?hl=ko`, fromStreamsTab: false, fromShortsTab: false },
    { name: 'streams', url: `https://www.youtube.com/channel/${channelId}/streams?hl=ko`, fromStreamsTab: true, fromShortsTab: false },
    ...(includeShorts ? [{ name: 'shorts', url: `https://www.youtube.com/channel/${channelId}/shorts?hl=ko`, fromStreamsTab: false, fromShortsTab: true }] : []),
  ];
  const maxPages = Math.max(1, Math.ceil(Math.max(1, Number(maxPlaylistItems || 400)) / 30) + 2);
  let haltedByBlock = false;

  for (const tab of tabs) {
    if (haltedByBlock) break;
    const collectedTabIds = [];
    const seenTabIds = new Set();
    let truncated = false;
    let missingTab = false;
    try {
      const res = await fetchFn(tab.url, {
        headers,
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
      const status = Number(res?.status || 0);
      if (status === 404) {
        await res.body?.cancel?.().catch(() => {});
        missingTab = true;
        tabSlices[tab.name] = {
          start: 1,
          end: 1,
          nextStart: 1,
          fetchedCount: 0,
          processedCount: 0,
          truncated: false,
          done: true,
          missingTab: true,
          sliceIds: [],
          firstEntryId: '',
          lastEntryId: '',
        };
        continue;
      }
      if (status >= 300 && status < 400) {
        const loc = String(res.headers?.get?.('location') || '');
        await res.body?.cancel?.().catch(() => {});
        if (/\/sorry\/|consent\.youtube\.com|accounts\.google\.com/i.test(loc)) {
          tabErrors.push(listingBlock(tab.name, 'listing_restricted', nowMs, loc));
          haltedByBlock = true;
          break;
        }
        tabErrors.push({ tab: tab.name, error: `direct_http_${status}` });
        continue;
      }
      if (status === 401 || status === 403 || status === 429) {
        const retryHeader = res.headers?.get?.('retry-after');
        const bodyHead = retryHeader ? `Retry-After: ${retryHeader}` : '';
        await res.body?.cancel?.().catch(() => {});
        tabErrors.push(listingBlock(tab.name, `listing_${status}`, nowMs, bodyHead));
        haltedByBlock = true;
        break;
      }
      if (!res?.ok) {
        await res.body?.cancel?.().catch(() => {});
        tabErrors.push({ tab: tab.name, error: `direct_http_${status}` });
        continue;
      }
      const html = await res.text();
      const extracted = extractYoutubeTabInitialData(html);
      if (extracted.blocked) {
        tabErrors.push(listingBlock(tab.name, extracted.blocked, nowMs, 'challenge_detected'));
        haltedByBlock = true;
        break;
      }
      if (!extracted.data) {
        tabErrors.push({ tab: tab.name, error: 'direct_missing_initial_data' });
        continue;
      }

      const absorbPayload = (payload) => {
        const parsed = collectEntriesFromYoutubeBrowsePayload(payload, {
          channelId,
          tabName: tab.name,
          fromStreamsTab: tab.fromStreamsTab,
          fromShortsTab: tab.fromShortsTab,
        });
        let added = 0;
        for (const ex of parsed.excluded) {
          excluded.add(ex.videoId);
          temporary.add(ex.videoId);
          excludedBuckets.set(ex.videoId, ex.bucket || 'live_or_upcoming');
          excludedMeta.set(ex.videoId, {
            channelId,
            fromStreamsTab: Boolean(tab.fromStreamsTab),
            fromShortsTab: Boolean(tab.fromShortsTab),
          });
          merged.delete(ex.videoId);
        }
        for (const entry of parsed.entries) {
          if (excluded.has(entry.videoId)) continue;
          if (!seenTabIds.has(entry.videoId)) {
            seenTabIds.add(entry.videoId);
            collectedTabIds.push(entry.videoId);
            added += 1;
          }
          const existing = merged.get(entry.videoId);
          const markedShort = Boolean(existing?.isShort || entry.isShort || tab.fromShortsTab);
          merged.set(entry.videoId, {
            ...existing,
            ...entry,
            durationSeconds: entry.durationSeconds ?? existing?.durationSeconds ?? null,
            viewCount: entry.viewCount ?? existing?.viewCount ?? null,
            fromStreamsTab: Boolean(existing?.fromStreamsTab || tab.fromStreamsTab),
            fromShortsTab: Boolean(existing?.fromShortsTab || tab.fromShortsTab || markedShort),
            isShort: markedShort,
            sourceId: 'direct_script_backfill',
          });
        }
        return { added, continuations: parsed.continuations };
      };

      const initialPage = absorbPayload(extracted.data);
      let contQueue = [...initialPage.continuations];
      let page = 1;
      const canPaginate = Boolean(extracted.innertubeApiKey && extracted.innertubeContext);
      while (canPaginate && contQueue.length > 0 && collectedTabIds.length < maxPlaylistItems && page < maxPages) {
        const token = contQueue.shift();
        await sleep(delayMs);
        const browseRes = await fetchFn(
          `https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(extracted.innertubeApiKey)}`,
          {
            method: 'POST',
            headers: {
              ...headers,
              'Content-Type': 'application/json',
            },
            credentials: 'omit',
            redirect: 'manual',
            body: JSON.stringify({
              context: extracted.innertubeContext,
              continuation: token,
            }),
            signal: AbortSignal.timeout(20_000),
          },
        );
        const bStatus = Number(browseRes?.status || 0);
        if (bStatus === 401 || bStatus === 403 || bStatus === 429) {
          const retryHeader = browseRes.headers?.get?.('retry-after');
          const bodyHead = retryHeader ? `Retry-After: ${retryHeader}` : '';
          await browseRes.body?.cancel?.().catch(() => {});
          tabErrors.push(listingBlock(tab.name, `listing_${bStatus}`, nowMs, bodyHead));
          haltedByBlock = true;
          break;
        }
        if (!browseRes?.ok) {
          await browseRes.body?.cancel?.().catch(() => {});
          break;
        }
        const bJson = await browseRes.json().catch(() => null);
        if (!bJson || typeof bJson !== 'object') break;
        const nextPage = absorbPayload(bJson);
        page += 1;
        if (nextPage.added === 0) break;
        for (const t of nextPage.continuations) {
          if (!contQueue.includes(t)) contQueue.push(t);
        }
      }

      truncated = !haltedByBlock && contQueue.length > 0 && collectedTabIds.length >= maxPlaylistItems;
      if (truncated) truncatedTabs.push(tab.name);
      tabSlices[tab.name] = {
        start: 1,
        end: Math.max(1, collectedTabIds.length),
        nextStart: Math.max(1, collectedTabIds.length + 1),
        fetchedCount: collectedTabIds.length,
        processedCount: collectedTabIds.length,
        truncated,
        done: !haltedByBlock && !truncated,
        ...(missingTab ? { missingTab: true } : {}),
        sliceIds: collectedTabIds,
        firstEntryId: collectedTabIds[0] || '',
        lastEntryId: collectedTabIds.at(-1) || '',
      };
    } catch (err) {
      const error = err?.message || String(err);
      const stopReason = youtubeListingStopReason(error);
      tabSlices[tab.name] = {
        start: 1,
        end: 1,
        nextStart: 1,
        fetchedCount: collectedTabIds.length,
        processedCount: 0,
        truncated: false,
        done: false,
        errored: true,
        blocked: Boolean(stopReason),
        sliceIds: collectedTabIds,
      };
      tabErrors.push(stopReason ? listingBlock(tab.name, stopReason, nowMs, error) : { tab: tab.name, error });
      if (stopReason) {
        haltedByBlock = true;
        break;
      }
    }
  }

  // Note: cutoffMs is respected later during watch metadata enrichment in sync.mjs since tab listings lack exact timestamps.
  void cutoffMs;
  void annualScan;

  return {
    entries: [...merged.values()],
    ...(excluded.size ? { excludedVideoIds: [...excluded] } : {}),
    ...(excludedBuckets.size ? { excludedBuckets: Object.fromEntries(excludedBuckets) } : {}),
    ...(excludedMeta.size ? { excludedMeta: Object.fromEntries(excludedMeta) } : {}),
    tabErrors,
    truncatedTabs,
    tabSlices,
    sourceId: 'direct_script_backfill',
  };
}
