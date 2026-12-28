import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { extractAndSaveActivities } from './activity-extractor.mjs';
import { recoverDeletedChzzkBroadcastsFromOfficialReplays, recoverPreHistoryDedicatedReplays, syncChzzkChannel, toKstDate } from './chzzk-sync.mjs';
import { loadSharedEngine } from './deps.mjs';
import { saveReplayTitles } from './game-evidence.mjs';
import { collectYoutubeArchive } from './youtube-archive.mjs';
import { youtubePauseUntil } from './vodmatch-vtt.mjs';
import { youtubeUserCache } from './youtube-retry.mjs';
import { supplementPublicHistory } from './public-history.mjs';
import { syncExternalLiveStats } from './live-stats-sync.mjs';
import { importLiveStats } from './live-stats-import.mjs';
import { importLokiReports } from './loki-bridge.mjs';
import { openDaylineStore, readEnvLocalFile, resolveWorkspacePaths } from './store.mjs';
import { readYoutubeApiKeyFile, redactSecrets } from './youtube-key-setup.mjs';
import {
  assertKeylessMode,
  enrichYoutubeVideoPublicMetadata,
  ensureYtDlpBinary,
  scanYoutubeChannelTabsDirectHtml,
  scanYoutubeChannelTabsKeyless,
} from './ytdlp-bootstrap.mjs';
import {
  computeAndSaveQuantitativeCurations,
  expireStaleYoutubeObservations,
  recordVideoAvailabilityProbe,
  runVodMatchLite,
  upsertVideoSafely,
} from './vodmatch-lite.mjs';

const DAY_MS = 86_400_000;

function fastCursorPath(stateDir) {
  return join(stateDir, 'youtube-fast-cursor.json');
}

async function readFastCursor(stateDir) {
  try {
    const raw = await readFile(fastCursorPath(stateDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.schema === 'cva-dayline.youtube-fast-cursor.v1') return parsed;
  } catch {}
  return null;
}

async function writeFastCursor(stateDir, cursor) {
  const filePath = fastCursorPath(stateDir);
  const tmp = filePath + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(cursor, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, filePath);
}

function hashSliceIds(ids = []) {
  if (!Array.isArray(ids) || !ids.length) return '';
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 24);
}

function decodeXmlEntities(text = '') {
  return String(text || '')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'");
}

function extractTagText(block, tagName) {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = block.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i'));
  return m ? decodeXmlEntities(m[1].trim()) : '';
}

export function parseIsoDurationSeconds(isoDuration = '') {
  const m = String(isoDuration || '').match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!m) return null;
  if (m[1] == null && m[2] == null && m[3] == null && m[4] == null) return null;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const mins = Number(m[3] || 0);
  const secs = Number(m[4] || 0);
  return ((days * 24 + hours) * 60 + mins) * 60 + secs;
}

export function parseYoutubeAtomFeed(xmlText = '', fallbackChannelId = '') {
  const entries = [];
  const matches = String(xmlText || '').matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi);
  for (const m of matches) {
    const body = m[1];
    const videoId = extractTagText(body, 'yt:videoId');
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
    const channelId = extractTagText(body, 'yt:channelId') || fallbackChannelId;
    if (fallbackChannelId && channelId !== fallbackChannelId) continue;
    const title = extractTagText(body, 'title') || videoId;
    const publishedAt = extractTagText(body, 'published');
    // Only a channel-attributed entry may supply an original link for matching.
    const description = extractTagText(body, 'yt:channelId') ? extractTagText(body, 'media:description').slice(0, 10000) : '';
    if (!Number.isFinite(Date.parse(publishedAt))) continue;
    const views = Number(body.match(/<media:statistics\b[^>]*\sviews\s*=\s*["'](\d+)["']/i)?.[1]);
    const linkMatch = body.match(/<link[^>]*\bhref=["']([^"']+)["']/i);
    const linkHref = decodeXmlEntities(linkMatch ? linkMatch[1] : '');
    const isShortLink = /\/shorts\//i.test(linkHref);
    const thumbMatch = body.match(/<media:thumbnail[^>]*\burl=["']([^"']+)["']/i);
    const thumbnailUrl = decodeXmlEntities(thumbMatch ? thumbMatch[1] : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`);
    entries.push({
      platform: 'youtube',
      videoId,
      channelId,
      url: isShortLink ? `https://www.youtube.com/shorts/${videoId}` : `https://www.youtube.com/watch?v=${videoId}`,
      title,
      thumbnailUrl,
      ...(description ? { description } : {}),
      publishedAt,
      isShort: isShortLink,
      videoKind: isShortLink ? 'youtube_short' : 'youtube_edit',
      ...(Number.isSafeInteger(views) && views > 0 ? { metrics: { viewCount: views } } : {}),
      playbackStatus: 'playable',
      sourceId: 'rss_public',
    });
  }
  return entries;
}

function isYoutubeShort({ url = '', title = '', description = '', durationSeconds = null, actualStartTime = '', fromStreamsTab = false, fromShortsTab = false, isShort = false }) {
  if (fromShortsTab || isShort || /\/shorts\//i.test(String(url || ''))) return true;
  if (fromStreamsTab || actualStartTime) return false;
  if (durationSeconds != null && durationSeconds > 0 && durationSeconds <= 60) return true;
  if (durationSeconds != null && durationSeconds > 0 && durationSeconds <= 180 && /#shorts\b|\bshorts\b|쇼츠/i.test(`${title}\n${description}`)) {
    return true;
  }
  return false;
}

function classifyYoutubeKind({ title = '', description = '', url = '', channelId = '', mainChannelId = '', vodChannelId = '', durationSeconds = null, actualStartTime = '', fromStreamsTab = false, fromShortsTab = false, isShort = false }) {
  if (isYoutubeShort({ url, title, description, durationSeconds, actualStartTime, fromStreamsTab, fromShortsTab, isShort })) {
    return 'youtube_short';
  }
  if (vodChannelId && channelId === vodChannelId) return 'youtube_full_replay';
  const hasSeparateDedicatedVodChannel = Boolean(vodChannelId && (!mainChannelId || vodChannelId !== mainChannelId));
  if (hasSeparateDedicatedVodChannel && channelId && channelId !== vodChannelId) {
    return 'youtube_edit';
  }
  if (fromStreamsTab && (durationSeconds == null || durationSeconds >= 1800)) return 'youtube_full_replay';
  if (actualStartTime && durationSeconds != null && durationSeconds >= 3600) return 'youtube_full_replay';
  if (/다시보기|풀영상|full\s*(?:vod|replay|stream)/i.test(title) && (durationSeconds == null || durationSeconds >= 1800)) {
    return 'youtube_full_replay';
  }
  return 'youtube_edit';
}

function evaluateKeylessPlayableCandidate({
  videoId,
  detail,
  sourceMeta = null,
  expectedChannels = new Set(),
  streamer = {},
  cutoffMs = -Infinity,
  includeShorts = false,
  existingMeta = null,
  nowMs = Date.now(),
} = {}) {
  const rawDetailChannelId = String(detail?.channelId || '').trim();
  if (rawDetailChannelId && expectedChannels.size > 0 && !expectedChannels.has(rawDetailChannelId)) {
    return { accepted: false, reason: 'external_channel', channelId: rawDetailChannelId };
  }
  const ownerChannelId = rawDetailChannelId || String(sourceMeta?.channelId || existingMeta?.channelId || '').trim();
  if (!ownerChannelId || (expectedChannels.size > 0 && !expectedChannels.has(ownerChannelId))) {
    return { accepted: false, reason: 'external_channel', channelId: ownerChannelId };
  }
  const publishedAt = String(detail?.publishedAt || sourceMeta?.publishedAt || existingMeta?.publishedAt || '').trim();
  const actualStartTime = String(detail?.actualStartTime || sourceMeta?.actualStartTime || existingMeta?.actualStartTime || '').trim();
  const durationSeconds = detail?.durationSeconds ?? sourceMeta?.durationSeconds ?? existingMeta?.durationSeconds ?? null;
  const refMs = Math.max(
    Number.isFinite(Date.parse(publishedAt)) ? Date.parse(publishedAt) : -Infinity,
    Number.isFinite(Date.parse(actualStartTime)) ? Date.parse(actualStartTime) : -Infinity,
  );
  if (Number.isFinite(refMs) && refMs < cutoffMs) {
    return { accepted: false, reason: 'out_of_window', channelId: ownerChannelId };
  }
  const title = String(detail?.title || existingMeta?.title || sourceMeta?.title || videoId).trim() || videoId;
  const description = String(detail?.description ?? existingMeta?.description ?? sourceMeta?.description ?? '').trim();
  const baseUrl = String(sourceMeta?.url || existingMeta?.url || `https://www.youtube.com/watch?v=${videoId}`);
  const fromStreamsTab = Boolean(sourceMeta?.fromStreamsTab);
  const fromShortsTab = Boolean(sourceMeta?.fromShortsTab);
  const isShort = isYoutubeShort({
    url: baseUrl,
    title,
    description,
    durationSeconds,
    actualStartTime,
    fromStreamsTab,
    fromShortsTab,
    isShort: Boolean(sourceMeta?.isShort),
  });
  const finalUrl = (isShort && !/\/shorts\//i.test(baseUrl))
    ? `https://www.youtube.com/shorts/${videoId}`
    : baseUrl;
  const videoKind = classifyYoutubeKind({
    title,
    description,
    url: finalUrl,
    channelId: ownerChannelId,
    mainChannelId: streamer?.youtubeChannelId || '',
    vodChannelId: streamer?.youtubeVodChannelId || '',
    durationSeconds,
    actualStartTime,
    fromStreamsTab,
    fromShortsTab,
    isShort,
  });
  if ((isShort || videoKind === 'youtube_short') && !includeShorts) {
    return { accepted: false, reason: 'short_excluded', channelId: ownerChannelId, videoKind, isShort };
  }
  return {
    accepted: true,
    channelId: ownerChannelId,
    videoKind,
    isShort,
    item: {
      platform: 'youtube',
      videoId,
      channelId: ownerChannelId,
      title,
      description,
      url: finalUrl,
      publishedAt,
      actualStartTime,
      actualEndTime: String(detail?.actualEndTime || ''),
      durationSeconds,
      thumbnailUrl: detail?.thumbnailUrl || existingMeta?.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      playbackStatus: detail?.availability === 'subscriber_only' || /\[\s*멤버십(?:\s*전용)?\s*\]|\(\s*멤버십\s*전용\s*\)|\bmembers[\s-]*only\b/i.test(title)
        ? 'members_only'
        : (detail?.playbackStatus || 'playable'),
      ...(detail?.availability === 'subscriber_only' || detail?.playbackStatus === 'members_only' || /\[\s*멤버십(?:\s*전용)?\s*\]|\(\s*멤버십\s*전용\s*\)|\bmembers[\s-]*only\b/i.test(title)
        ? { membershipOnly: true }
        : {}),
      videoKind,
      isShort,
      sourceId: detail?.sourceId || sourceMeta?.sourceId || 'ytdlp_backfill',
      statsCheckedAt: new Date(nowMs).toISOString(),
      searchText: [title, description].filter(Boolean).join('\n'),
      ...(detail?.viewCount != null ? {
        metrics: {
          viewCount: detail.viewCount,
          ...(Number(detail.viewCount) === 0 ? { zeroConfirmed: true } : {}),
          likeCount: null,
          commentCount: null,
          sourceId: detail?.sourceId || 'public_watch',
        },
      } : {}),
    },
  };
}

export async function fetchYoutubeApiVideos({
  channelId,
  vodChannelId = '',
  apiKey,
  fetchFn = fetch,
  nowMs = Date.now(),
  cutoffMs = nowMs - 366 * DAY_MS,
  fullBackfill = false,
  includeShorts = false,
  refreshVideoIds = [],
  maxPlaylistPages = 100,
  maxShortsPages = 100,
  returnDiagnostics = false,
  collectorProvider,
}) {
  assertKeylessMode('youtube_api_disabled_for_ytdlp'); // no-op sanity check; yt-dlp is never touched here.
  const plUrl = new URL('https://www.googleapis.com/youtube/v3/channels');
  plUrl.searchParams.set('part', 'contentDetails');
  plUrl.searchParams.set('id', channelId);
  plUrl.searchParams.set('key', apiKey);

  const chRes = await fetchFn(plUrl.href);
  const chBody = await chRes.json().catch(() => ({}));
  if (!chRes.ok) {
    const cls = collectorProvider.classifyYoutubeApiHttpError(chRes.status, chBody, nowMs);
    const err = new Error(cls.reason || `YOUTUBE_API_HTTP_${chRes.status}`);
    err.classification = cls;
    throw err;
  }

  const uploadsId = chBody?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  const channelSuffix = uploadsId && String(uploadsId).startsWith('UU')
    ? String(uploadsId).slice(2)
    : (String(channelId || '').startsWith('UC') ? String(channelId).slice(2) : '');
  const streamsPlaylistId = channelSuffix ? `UULV${channelSuffix}` : '';
  const shortsPlaylistId = channelSuffix ? `UUSH${channelSuffix}` : '';
  const collectedIds = [];
  const seenIds = new Set();
  const streamsTabIds = new Set();
  const shortsTabIds = new Set();

  const playlistsToScan = [
    ...(uploadsId ? [{ id: uploadsId, listKind: 'uploads', isStreamsPlaylist: false, isShortsPlaylist: false }] : []),
    ...(streamsPlaylistId ? [{ id: streamsPlaylistId, listKind: 'streams', isStreamsPlaylist: true, isShortsPlaylist: false }] : []),
    ...((includeShorts && shortsPlaylistId) ? [{ id: shortsPlaylistId, listKind: 'shorts', isStreamsPlaylist: false, isShortsPlaylist: true }] : []),
  ];

  const out = [];
  const playlists = [];
  const detailMissingIds = [];
  const filteredNonPublicIds = [];
  const filteredLiveUpcomingIds = [];
  const outOfWindowIds = [];
  const excludedShortsIds = [];
  const apiAvailabilityMap = new Map();
  let duplicateSkippedCount = 0;

  const buildApiAvailabilityBreakdown = () => {
    const bd = {
      private: 0,
      deleted: 0,
      members_only: 0,
      login_required: 0,
      unlisted: 0,
      other_restricted: 0,
      live_or_upcoming: filteredLiveUpcomingIds.length,
      unconfirmed: detailMissingIds.length,
      out_of_window: outOfWindowIds.length,
      tail_skipped: 0,
    };
    for (const bucket of apiAvailabilityMap.values()) {
      if (Object.hasOwn(bd, bucket)) bd[bucket] += 1;
      else bd.other_restricted += 1;
    }
    return bd;
  };

  const buildDiagnostics = () => ({
    channelId,
    playlists,
    listedUniqueIds: [...collectedIds],
    listedUniqueCount: collectedIds.length,
    detailMissingIds: [...detailMissingIds],
    filteredNonPublicIds: [...filteredNonPublicIds],
    filteredLiveUpcomingIds: [...filteredLiveUpcomingIds],
    outOfWindowIds: [...outOfWindowIds],
    excludedShortsIds: [...excludedShortsIds],
    excludedShortsCount: excludedShortsIds.length,
    duplicateSkippedCount,
    savedCount: out.length,
    availabilityBreakdown: buildApiAvailabilityBreakdown(),
    exhausted: !playlists.some((p) => p.stopReason === 'page_cap_truncated' || p.stopReason === 'error' || p.stopReason === 'quota_exceeded'),
  });

  const attachErrContext = (err) => {
    if (err && typeof err === 'object') {
      err.partialItems = [...out];
      err.diagnostics = buildDiagnostics();
    }
    return err;
  };

  for (const pl of playlistsToScan) {
    let pageToken = '';
    let pageNum = 0;
    const maxPages = fullBackfill ? (pl.isShortsPlaylist ? maxShortsPages : maxPlaylistPages) : 1;
    let consecutiveOlder = 0;
    let listedItemsCount = 0;
    let listedNewUniqueCount = 0;
    let stopReason = 'end_of_playlist';

    while (pageNum < maxPages) {
      const listUrl = new URL('https://www.googleapis.com/youtube/v3/playlistItems');
      listUrl.searchParams.set('part', 'snippet,contentDetails');
      listUrl.searchParams.set('playlistId', pl.id);
      listUrl.searchParams.set('maxResults', '50');
      listUrl.searchParams.set('key', apiKey);
      if (pageToken) listUrl.searchParams.set('pageToken', pageToken);

      let listRes;
      let listBody = {};
      try {
        listRes = await fetchFn(listUrl.href);
        listBody = await listRes.json().catch(() => ({}));
      } catch (netErr) {
        playlists.push({
          channelId,
          playlistId: pl.id,
          listKind: pl.listKind,
          pagesFetched: pageNum,
          stopReason: 'network_error',
          hasNextPageToken: Boolean(pageToken),
          nextPageToken: pageToken,
          listedItemsCount,
          listedNewUniqueCount,
        });
        throw attachErrContext(netErr);
      }

      if (!listRes.ok) {
        const errReason = String(listBody?.error?.errors?.[0]?.reason || '');
        if ((pl.isShortsPlaylist || pl.isStreamsPlaylist) && (listRes.status === 404 || errReason === 'playlistNotFound')) {
          stopReason = 'playlist_404';
          pageToken = '';
          break;
        }
        const cls = collectorProvider.classifyYoutubeApiHttpError(listRes.status, listBody, nowMs);
        stopReason = cls?.state === 'quota_hold' ? 'quota_exceeded' : 'http_error';
        playlists.push({
          channelId,
          playlistId: pl.id,
          listKind: pl.listKind,
          pagesFetched: pageNum,
          stopReason,
          hasNextPageToken: Boolean(pageToken),
          nextPageToken: pageToken,
          listedItemsCount,
          listedNewUniqueCount,
        });
        const err = new Error(cls.reason || `YOUTUBE_API_HTTP_${listRes.status}`);
        err.classification = cls;
        throw attachErrContext(err);
      }

      const items = Array.isArray(listBody.items) ? listBody.items : [];
      listedItemsCount += items.length;
      for (const item of items) {
        const vid = String(item?.contentDetails?.videoId || item?.snippet?.resourceId?.videoId || '').trim();
        if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) continue;
        if (pl.isStreamsPlaylist) streamsTabIds.add(vid);
        if (pl.isShortsPlaylist) shortsTabIds.add(vid);
        const pubMs = Date.parse(String(item?.snippet?.publishedAt || ''));
        if (fullBackfill && Number.isFinite(pubMs) && pubMs < (cutoffMs - 45 * DAY_MS)) {
          consecutiveOlder += 1;
        } else {
          consecutiveOlder = 0;
        }
        if (!seenIds.has(vid)) {
          seenIds.add(vid);
          collectedIds.push(vid);
          listedNewUniqueCount += 1;
        } else {
          duplicateSkippedCount += 1;
        }
      }

      pageNum += 1;
      pageToken = String(listBody.nextPageToken || '');
      if (!pageToken) {
        stopReason = 'end_of_playlist';
        break;
      }
      if (fullBackfill && consecutiveOlder >= 25) {
        stopReason = 'cutoff_reached';
        break;
      }
      if (pageNum >= maxPages && pageToken) {
        stopReason = 'page_cap_truncated';
        break;
      }
    }

    playlists.push({
      channelId,
      playlistId: pl.id,
      listKind: pl.listKind,
      pagesFetched: pageNum,
      stopReason,
      hasNextPageToken: Boolean(pageToken),
      nextPageToken: pageToken,
      listedItemsCount,
      listedNewUniqueCount,
    });
  }

  for (const extraId of refreshVideoIds || []) {
    if (/^[A-Za-z0-9_-]{11}$/.test(String(extraId || '')) && !seenIds.has(extraId)) {
      seenIds.add(extraId);
      collectedIds.push(extraId);
    }
  }

  if (!collectedIds.length) {
    return returnDiagnostics ? { items: [], diagnostics: buildDiagnostics() } : [];
  }

  for (let i = 0; i < collectedIds.length; i += 50) {
    const batch = collectedIds.slice(i, i + 50);
    const statsUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    statsUrl.searchParams.set('part', 'snippet,contentDetails,statistics,status,liveStreamingDetails');
    statsUrl.searchParams.set('id', batch.join(','));
    statsUrl.searchParams.set('key', apiKey);

    let vRes;
    let vBody = {};
    try {
      vRes = await fetchFn(statsUrl.href);
      vBody = await vRes.json().catch(() => ({}));
    } catch (netErr) {
      throw attachErrContext(netErr);
    }
    if (!vRes.ok) {
      const cls = collectorProvider.classifyYoutubeApiHttpError(vRes.status, vBody, nowMs);
      const err = new Error(cls.reason || `YOUTUBE_API_HTTP_${vRes.status}`);
      err.classification = cls;
      throw attachErrContext(err);
    }

    const returnedItems = Array.isArray(vBody.items) ? vBody.items : [];
    const returnedSet = new Set(returnedItems.map((it) => String(it?.id || '').trim()).filter(Boolean));
    for (const reqId of batch) {
      if (!returnedSet.has(reqId)) detailMissingIds.push(reqId);
    }

    for (const v of returnedItems) {
      const privacy = String(v.status?.privacyStatus || '');
      const liveBroadcastContent = String(v.snippet?.liveBroadcastContent || '');
      if (privacy && privacy !== 'public') {
        filteredNonPublicIds.push(v.id);
        apiAvailabilityMap.set(v.id, privacy === 'private' ? 'private' : (privacy === 'unlisted' ? 'unlisted' : 'other_restricted'));
        continue;
      }
      if (liveBroadcastContent === 'upcoming' || liveBroadcastContent === 'live') {
        filteredLiveUpcomingIds.push(v.id);
        continue;
      }

      const publishedAt = String(v.snippet?.publishedAt || '');
      const actualStartTime = String(v.liveStreamingDetails?.actualStartTime || '');
      const pubMs = Date.parse(publishedAt);
      const startMs = Date.parse(actualStartTime);
      const newestRefMs = Math.max(Number.isFinite(pubMs) ? pubMs : -Infinity, Number.isFinite(startMs) ? startMs : -Infinity);
      if (Number.isFinite(newestRefMs) && newestRefMs < cutoffMs && !(refreshVideoIds || []).includes(v.id)) {
        outOfWindowIds.push(v.id);
        continue;
      }

      const durationSeconds = v.contentDetails?.duration ? parseIsoDurationSeconds(v.contentDetails.duration) : null;
      const title = String(v.snippet?.title || v.id);
      const description = String(v.snippet?.description || '');
      const fromStreamsTab = streamsTabIds.has(v.id);
      const fromShortsTab = shortsTabIds.has(v.id);
      const isShort = isYoutubeShort({
        title,
        description,
        durationSeconds,
        actualStartTime,
        fromStreamsTab,
        fromShortsTab,
      });
      if (isShort && !includeShorts) {
        excludedShortsIds.push(v.id);
        continue;
      }
      const resolvedChannelId = String(v.snippet?.channelId || channelId);
      const videoKind = classifyYoutubeKind({
        title,
        description,
        url: isShort ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`,
        channelId: resolvedChannelId,
        vodChannelId,
        durationSeconds,
        actualStartTime,
        fromStreamsTab,
        fromShortsTab,
        isShort,
      });

      out.push({
        platform: 'youtube',
        videoId: v.id,
        channelId: resolvedChannelId,
        url: isShort ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`,
        title,
        description,
        thumbnailUrl: v.snippet?.thumbnails?.high?.url || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
        publishedAt,
        actualStartTime,
        actualEndTime: String(v.liveStreamingDetails?.actualEndTime || ''),
        durationSeconds,
        isShort,
        searchText: [title, description].filter(Boolean).join('\n'),
        videoKind,
        playbackStatus: 'playable',
        sourceId: 'yt_api:videos.list',
        metrics: v.statistics ? {
          viewCount: v.statistics.viewCount !== undefined && v.statistics.viewCount !== null && v.statistics.viewCount !== '' && Number.isFinite(Number(v.statistics.viewCount))
            ? Number(v.statistics.viewCount)
            : null,
          likeCount: v.statistics.likeCount !== undefined && v.statistics.likeCount !== null && v.statistics.likeCount !== '' && Number.isFinite(Number(v.statistics.likeCount))
            ? Number(v.statistics.likeCount)
            : null,
          commentCount: v.statistics.commentCount !== undefined && v.statistics.commentCount !== null && v.statistics.commentCount !== '' && Number.isFinite(Number(v.statistics.commentCount))
            ? Number(v.statistics.commentCount)
            : null,
        } : null,
      });
    }
  }
  const diagnostics = buildDiagnostics();
  return returnDiagnostics ? { items: out, diagnostics } : out;
}

async function collectRssPublicFallback({
  ytChannels = [],
  vodChannelId = '',
  includeShorts = false,
  existingYtMap = new Map(),
  fetchFn = fetch,
  collectorProvider,
}) {
  const out = [];
  let skippedWithdrawn = 0;
  for (const chId of ytChannels) {
    try {
      const feedUrl = collectorProvider.buildRssFeedUrl(chId);
      const res = await fetchFn(feedUrl, {
        headers: { 'Accept-Language': 'ko-KR,ko;q=0.9', 'User-Agent': 'CVA-Dayline/1.0' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res?.ok) continue;
      const xml = await res.text();
      for (const item of parseYoutubeAtomFeed(xml, chId)) {
        if ((item.isShort || item.videoKind === 'youtube_short') && !includeShorts) continue;
        if (vodChannelId && chId === vodChannelId) item.videoKind = 'youtube_full_replay';
        const exRow = existingYtMap.get(item.videoId);
        let exMeta = {};
        try { exMeta = JSON.parse(exRow?.metadata_json || '{}'); } catch { exMeta = {}; }
        if (exRow?.playback_status === 'withdrawn' || exMeta.withdrawn === true) {
          skippedWithdrawn += 1;
          continue;
        }
        out.push(item);
      }
    } catch {
      /* tolerate transient Atom RSS error during non-stop fallback */
    }
  }
  return { items: out, skippedWithdrawn };
}

export async function runSyncOnce(workspaceDir, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const cutoffMs = options.cutoffMs ?? nowMs - 366 * DAY_MS;
  const sourceCutoffMs = Number.isFinite(Number(options.sourceCutoffMs))
    ? Number(options.sourceCutoffMs)
    : (cutoffMs - 45 * DAY_MS);
  const engine = await loadSharedEngine(options.rootDir);
  const { collectorProvider } = engine;
  const paths = resolveWorkspacePaths(workspaceDir);

  const wsCfg = existsSync(paths.configPath)
    ? JSON.parse(await readFile(paths.configPath, 'utf8'))
    : {};
  const envVars = options.publicOnly ? {} : await readEnvLocalFile(paths.envLocalPath);
  const streamer = wsCfg.streamer || {};
  const collectorCfg = options.publicOnly ? {} : wsCfg.collector || {};

  const youtubeApiKeyFile = String(options.youtubeApiKeyFile ?? envVars.YOUTUBE_API_KEY_FILE ?? process.env.YOUTUBE_API_KEY_FILE ?? '').trim();
  const keyFromFile = youtubeApiKeyFile ? await readYoutubeApiKeyFile(youtubeApiKeyFile) : '';
  const youtubeApiKey = String(options.youtubeApiKey ?? (keyFromFile || envVars.YOUTUBE_API_KEY || process.env.YOUTUBE_API_KEY || '')).trim();
  const rawProvider = String(options.provider || collectorCfg.provider || envVars.DAYLINE_PROVIDER || '').trim();
  let fallbackUsed = false;
  let fallbackReason = '';
  let useLightRssOnly = false;
  let provider = rawProvider === 'youtube_api'
    ? 'youtube_api'
    : ((!rawProvider || rawProvider === 'auto')
      ? (youtubeApiKey ? 'youtube_api' : 'rss_public')
      : (rawProvider === 'keyless' ? 'rss_public' : rawProvider));
  const allowKeylessBackfillFallback = !(options.ytdlpBackfill === false && options.directScriptBackfill === false);
  if (provider === 'youtube_api' && !youtubeApiKey && options.requireApiKey !== true) {
    provider = 'rss_public';
    fallbackUsed = true;
    fallbackReason = 'youtube_api_key_missing';
    useLightRssOnly = !allowKeylessBackfillFallback;
  }
  const ytdlpSlowEnrich = (provider === 'youtube_api' || useLightRssOnly)
    ? false
    : (fallbackUsed
        ? (options.ytdlpSlowEnrich !== false && allowKeylessBackfillFallback)
        : Boolean(options.ytdlpSlowEnrich ?? collectorCfg.ytdlpSlowEnrich ?? envVars.DAYLINE_YTDLP_SLOW_ENRICH === '1'));
  const validation = collectorProvider.validateCollectorProviderConfig({
    mode: provider,
    apiKey: youtubeApiKey,
    ytdlpSlowEnrich: ytdlpSlowEnrich ? { enabled: true, userConsented: true } : null,
  });
  let validatedMode = validation.mode;
  const validatedYtdlp = Boolean(validation.ytdlpSlowEnrich?.enabled);

  const store = await openDaylineStore(workspaceDir, { rootDir: options.rootDir });
  try {
    const state = await store.getDaemonState();
    const intervalMs = Number(options.intervalMs || state?.interval_ms || collectorCfg.syncIntervalMs || 3_600_000);
    let activeQuotaBackoffUntilMs = 0;
    let quotaHoldMeta = null;
    if (validatedMode === 'youtube_api' && state?.quota_backoff_until_ms && nowMs < state.quota_backoff_until_ms) {
      if (options.requireApiKey === true) {
        return {
          ok: true,
          skipped: true,
          reason: 'quota_backoff',
          quotaBackoffUntilMs: state.quota_backoff_until_ms,
          provider: validatedMode,
        };
      }
      activeQuotaBackoffUntilMs = state.quota_backoff_until_ms;
      useLightRssOnly = !allowKeylessBackfillFallback;
      validatedMode = 'rss_public';
      fallbackUsed = true;
      fallbackReason = 'quota_backoff';
      quotaHoldMeta = {
        queuedForReset: true,
        reason: 'quota_backoff',
        quotaBackoffUntilMs: state.quota_backoff_until_ms,
      };
    }

    const fetchFn = options.fetch || globalThis.fetch;
    // Retry a partial history scan at the next sync. Persistent holes get one scan per KST day.
    let partialStatus = ['partial_chzzk', 'partial_chzzk_deferred'].includes(state?.last_status)
      ? state.last_status : '';
    const doChzzkFull = Boolean(options.fullBackfill || (!state?.chzzk_backfill_completed && !partialStatus));
    const rescanList = !doChzzkFull && Boolean(partialStatus) &&
      (partialStatus === 'partial_chzzk' || toKstDate(state.last_sync_ms) !== toKstDate(nowMs));
    const cutoffFromIso = toKstDate(cutoffMs);
    const windowEndIso = toKstDate(options.youtubeEndMs || nowMs);
    let prevSyncTelemetry = null;
    try {
      const tPath = join(paths.stateDir, 'youtube-sync-telemetry.json');
      if (existsSync(tPath)) prevSyncTelemetry = JSON.parse(await readFile(tPath, 'utf8'));
    } catch { prevSyncTelemetry = null; }
    const ytScopeChanged = Boolean(
      prevSyncTelemetry && (
        (prevSyncTelemetry.channelId && streamer.channelId && prevSyncTelemetry.channelId !== streamer.channelId)
        || (streamer.youtubeChannelId !== undefined && prevSyncTelemetry.youtubeChannelId !== undefined && prevSyncTelemetry.youtubeChannelId !== (streamer.youtubeChannelId || ''))
        || (streamer.youtubeVodChannelId !== undefined && prevSyncTelemetry.youtubeVodChannelId !== undefined && prevSyncTelemetry.youtubeVodChannelId !== (streamer.youtubeVodChannelId || ''))
        || (prevSyncTelemetry.includeShorts !== undefined && Boolean(prevSyncTelemetry.includeShorts) !== Boolean(options.includeShorts ?? streamer.includeShorts ?? false))
        || (prevSyncTelemetry.windowFrom && cutoffFromIso && cutoffFromIso < prevSyncTelemetry.windowFrom)
        || (prevSyncTelemetry.windowEnd && windowEndIso && windowEndIso > prevSyncTelemetry.windowEnd)
      ),
    );
    const doYtFull = Boolean(options.fullBackfill || !state?.youtube_backfill_completed || ytScopeChanged);

    // 1. CHZZK VOD 12m backfill / incremental collector
    let chzzkResult = { skipped: true };
    if (options.syncChzzk !== false && /^[0-9a-f]{32}$/i.test(String(streamer.channelId || ''))) {
      try {
        chzzkResult = await syncChzzkChannel(store, {
          channelId: streamer.channelId,
          nowMs,
          cutoffMs: sourceCutoffMs,
          requireList: options.publicOnly,
          fullBackfill: doChzzkFull,
          rescanList,
          fetchFn,
        });
      } catch (error) {
        // The daemon polls more often than the collection interval. Honor the interval even on a hard limit.
        if (!options.publicOnly && /^CHZZK_(?:DETAIL_LIMITED|LIST_FAILED_)/.test(error?.message)) {
          await store.saveDaemonState({
            next_due_ms: nowMs + intervalMs,
            last_status: partialStatus || 'error',
            last_error: error.message,
          });
        }
        throw error;
      }
      if (doChzzkFull || rescanList) {
        const partial = chzzkResult.listIncomplete || chzzkResult.detailLimited || chzzkResult.missingDetails > 0;
        partialStatus = '';
        if (partial) partialStatus = rescanList ? 'partial_chzzk_deferred' : 'partial_chzzk';
      }
    }

    const history = options.preparedHistory ? await supplementPublicHistory(store, {
      channelId: streamer.channelId, from: options.preparedHistory.from, end: options.preparedHistory.end,
      nowMs, prepared: options.preparedHistory, youtubeVodChannelId: streamer.youtubeVodChannelId,
    }) : null;

    // 2. YouTube collector (Path 1: API v3 | Path 2: Keyless yt-dlp backfill + Atom RSS incremental)
    const ytChannels = [streamer.youtubeChannelId, streamer.youtubeVodChannelId].filter(Boolean);
    const includeShorts = Boolean(options.includeShorts ?? streamer.includeShorts ?? true);
    const fetchedVideos = [];
    const stalePlaceholderIdsToDelete = new Set();
    const isStage1PlaceholderRow = (row, meta) => Boolean(
      row?.playback_status === 'unverified'
      || (row?.playback_status === 'playable' && !row?.published_on && !meta?.publishedAt && (meta?.isApproximate || meta?.watchEnrichPending)),
    );
    let commitYoutubeCatalog;
    let skippedWithdrawn = 0;
    let ytBackfillSucceeded = ytChannels.length === 0 || (validatedMode === 'youtube_api' && !useLightRssOnly);
    let ytdlpBootstrapResult = null;
    let pendingFastCursor = null;
    let pendingFastCursorCompleted = false;
    let keylessAuditSets = null;
    let apiChannelDiagnostics = null;
    const initialTier = (validatedMode === 'youtube_api' && !useLightRssOnly)
      ? 'youtube_api'
      : (useLightRssOnly ? 'rss_public' : 'ytdlp_keyless');
    const tierAttempts = [];
    if (fallbackUsed && fallbackReason) {
      tierAttempts.push({ tier: 'youtube_api', status: 'skipped', reason: fallbackReason });
    }
    let youtubeSyncDetail = {
      mode: (validatedMode === 'youtube_api' && !useLightRssOnly) ? 'youtube_api' : 'rss_public',
      collectionTier: initialTier,
      tierAttempts,
      fullBackfill: doYtFull,
      enrichedCount: 0,
      rssFallbackUsed: fallbackUsed,
    };

    const missingStatsIds = [];
    const missingStatsMetaById = new Map();
    if (ytChannels.length > 0 && options.backfillMissingStats !== false && !options.publicOnly) {
      const { results: candidateStatRows } = await store.DB.prepare(
        `SELECT v.channel_id, v.video_id, v.published_on, v.video_kind, v.playback_status, v.metadata_json
         FROM dayline_archive_videos v
         LEFT JOIN (
           SELECT video_id, MAX(view_count) AS max_views
           FROM dayline_video_observations
           WHERE platform = 'youtube' AND view_count IS NOT NULL
           GROUP BY video_id
         ) o ON o.video_id = v.video_id
         WHERE v.platform = 'youtube'
           AND COALESCE(v.playback_status, 'playable') NOT IN ('withdrawn', 'restricted', 'unavailable', 'private', 'deleted')
           AND o.max_views IS NULL`,
      ).all();
      for (const row of candidateStatRows || []) {
        const vid = String(row.video_id || '').trim();
        if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) continue;
        let meta = {};
        try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
        if (meta.withdrawn || meta.unavailable || meta.isPrivate || meta.isUnlisted || meta.statsZeroConfirmed) continue;
        if ((row.video_kind === 'youtube_short' || meta.isShort) && !includeShorts) continue;
        const pubMs = Math.max(
          Number.isFinite(Date.parse(String(meta.publishedAt || ''))) ? Date.parse(String(meta.publishedAt || '')) : -Infinity,
          Number.isFinite(Date.parse(String(meta.actualStartTime || ''))) ? Date.parse(String(meta.actualStartTime || '')) : -Infinity,
          row.published_on ? Date.parse(`${row.published_on}T00:00:00+09:00`) : -Infinity,
        );
        if (Number.isFinite(pubMs) && pubMs < cutoffMs) continue;
        const checkedMs = meta.statsCheckedAt ? Date.parse(String(meta.statsCheckedAt)) : NaN;
        if (Number.isFinite(checkedMs) && (nowMs - checkedMs) < 7 * DAY_MS) continue;
        missingStatsIds.push(vid);
        missingStatsMetaById.set(vid, { row, meta });
      }
      if (missingStatsIds.length > 0) {
        youtubeSyncDetail.missingStatsCountBefore = missingStatsIds.length;
      }
    }

    try {
      // The daemon and Studio must honor keyless cooldowns without blocking explicit Official YouTube API v3 handoff.
      const usingOfficialYoutubeApi = validatedMode === 'youtube_api' && !useLightRssOnly;
      const pausedUntil = options.youtubePausedUntil ?? (ytChannels.length
        ? await youtubePauseUntil(paths.stateDir, nowMs, false, options.youtubeCacheDir ?? youtubeUserCache()) : 0);
      if (ytChannels.length && pausedUntil > nowMs && !usingOfficialYoutubeApi) {
        ytBackfillSucceeded = false;
        const carryStats = (!ytScopeChanged && prevSyncTelemetry && typeof prevSyncTelemetry === 'object') ? prevSyncTelemetry : null;
        const carriedMissingIds = Array.isArray(carryStats?.detailMissingIds) ? carryStats.detailMissingIds : [];
        Object.assign(youtubeSyncDetail, {
          limited: true, providerBlocked: true, stopReason: 'provider_cooldown', blockedUntilMs: pausedUntil,
          collected: 0, warnings: ['유튜브 요청 제한이 풀릴 때까지 저장된 영상과 자막만 대조합니다.'],
          ...(carryStats ? {
            listedUniqueCount: Number(carryStats.listedUniqueCount || 0),
            detailMissingIds: carriedMissingIds,
            pendingDetails: Math.max(Number(carryStats.pendingDetails || 0), carriedMissingIds.length),
            filteredNonPublicIds: Array.isArray(carryStats.filteredNonPublicIds) ? carryStats.filteredNonPublicIds : [],
            filteredLiveUpcomingIds: Array.isArray(carryStats.filteredLiveUpcomingIds) ? carryStats.filteredLiveUpcomingIds : [],
            outOfWindowIds: Array.isArray(carryStats.outOfWindowIds) ? carryStats.outOfWindowIds : [],
            ...(carryStats.availabilityBreakdown ? { availabilityBreakdown: carryStats.availabilityBreakdown } : {}),
            excludedShortsCount: Number(carryStats.excludedShortsCount || 0),
            tailSkippedAfterCutoffCount: Number(carryStats.tailSkippedAfterCutoffCount || 0),
            listingExhausted: Boolean(carryStats.listingExhausted),
            detailsExhausted: Boolean(carryStats.detailsExhausted),
            instantPreviewDone: Boolean(carryStats.instantPreviewDone),
            watchEnrichPending: Number(carryStats.watchEnrichPending || 0),
            playlists: Array.isArray(carryStats.playlists) ? carryStats.playlists : [],
          } : {}),
        });
      } else if (options.publicOnly && options.youtubeArchive && ytChannels.length) {
        const { results } = await store.DB.prepare(
          `SELECT video_id, metadata_json, playback_status FROM dayline_archive_videos WHERE platform = 'youtube'`,
        ).all();
        const { items, commitCatalog, ...coverage } = await collectYoutubeArchive({
          deferCommit: true,
          onBlocked: retryAfterMs => youtubePauseUntil(paths.stateDir,
            fetchFn === globalThis.fetch ? Date.now() : nowMs, true, options.youtubeCacheDir, retryAfterMs),
          channels: ytChannels, cutoffMs, nowMs, fetchFn, automatic:options.automatic, includeShorts, vodChannelId: streamer.youtubeVodChannelId,
          existing: new Map(results.map(row => [row.video_id, row])),
          onReplayListing: rows => saveReplayTitles(paths, streamer.youtubeVodChannelId, rows),
          onPartialReplayListing: rows => saveReplayTitles(paths, streamer.youtubeVodChannelId, rows, {partial:true}),
          parseFeed: parseYoutubeAtomFeed, classify: classifyYoutubeKind, scan: options.scanYoutube, tabCache: options.tabCache,
          sweepStartedAt:options.sweepStartedAt, progressPath:join(paths.stateDir,'youtube-catalog.json'), endMs:options.youtubeEndMs,
        });
        commitYoutubeCatalog = commitCatalog;
        ytBackfillSucceeded = coverage.exhausted;
        fetchedVideos.push(...items);
        youtubeSyncDetail = { ...youtubeSyncDetail, ...coverage, collected: items.filter(item => !item.observationOnly).length };
      } else if (validatedMode === 'youtube_api' && !useLightRssOnly) {
        let ytRows = [];
        let obsMap = new Map();
        if (!doYtFull && ytChannels.length) {
          ({ results: ytRows } = await store.DB.prepare(
            `SELECT channel_id AS channelId, video_id AS videoId, published_on AS publishedOn, playback_status AS playbackStatus
             FROM dayline_archive_videos WHERE platform = 'youtube' AND COALESCE(playback_status, '') <> 'withdrawn'`
          ).all());
          const { results: obsRows } = await store.DB.prepare(
            `SELECT video_id, MAX(observed_at) AS observed_at FROM dayline_video_observations
             WHERE platform = 'youtube' AND source_id LIKE 'yt_api:%' GROUP BY video_id`
          ).all();
          obsMap = new Map((obsRows || []).map((r) => [`youtube:${r.video_id}`, r]));
        }

        const channelDiagnostics = [];
        for (let idx = 0; idx < ytChannels.length; idx += 1) {
          const chId = ytChannels[idx];
          let channelRefreshIds = [];
          if (!doYtFull && ytRows.length) {
            const chRows = ytRows.filter((r) => (r.channelId ? r.channelId === chId : idx === 0));
            const plan = collectorProvider.planYoutubeRefreshBatch(
              chRows.map((r) => ({ ...r, platform: 'youtube' })),
              obsMap,
              nowMs,
              { batchLimit: 50 },
            );
            const plannedIds = plan.due.map((d) => d.videoId);
            const missingForCh = missingStatsIds.filter((vid) => {
              const info = missingStatsMetaById.get(vid);
              const ch = String(info?.meta?.channelId || info?.row?.channel_id || '');
              return (ch ? ch === chId : idx === 0) && !plannedIds.includes(vid);
            });
            const statsRepairCap = Math.max(50, Number(options.statsRepairMaxItems || 200));
            channelRefreshIds = [...plannedIds, ...missingForCh].slice(0, statsRepairCap);
          }
          const res = await fetchYoutubeApiVideos({
            channelId: chId,
            vodChannelId: streamer.youtubeVodChannelId || '',
            apiKey: youtubeApiKey,
            fetchFn,
            nowMs,
            cutoffMs: (streamer.youtubeVodChannelId && chId === streamer.youtubeVodChannelId) ? sourceCutoffMs : cutoffMs,
            fullBackfill: doYtFull,
            includeShorts,
            refreshVideoIds: channelRefreshIds,
            maxPlaylistPages: Number(options.maxPlaylistPages || 100),
            maxShortsPages: Number(options.maxShortsPages || 100),
            returnDiagnostics: true,
            collectorProvider,
          });
          channelDiagnostics.push(res.diagnostics);
          for (const item of res.items) {
            fetchedVideos.push(item);
          }
        }
        const allPlaylists = channelDiagnostics.flatMap((d) => d.playlists || []);
        const truncatedPlaylists = allPlaylists.filter((p) =>
          p.stopReason === 'page_cap_truncated' || p.stopReason === 'quota_exceeded' || p.stopReason === 'http_error' || p.stopReason === 'network_error',
        );
        const detailMissingIds = [...new Set(channelDiagnostics.flatMap((d) => d.detailMissingIds || []))];
        const filteredNonPublicIds = [...new Set(channelDiagnostics.flatMap((d) => d.filteredNonPublicIds || []))];
        const filteredLiveUpcomingIds = [...new Set(channelDiagnostics.flatMap((d) => d.filteredLiveUpcomingIds || []))];
        const outOfWindowIds = [...new Set(channelDiagnostics.flatMap((d) => d.outOfWindowIds || []))];
        const hasTruncated = truncatedPlaylists.length > 0;
        const apiAvailabilityBreakdown = {
          private: 0,
          deleted: 0,
          members_only: 0,
          login_required: 0,
          unlisted: 0,
          other_restricted: 0,
          live_or_upcoming: 0,
          unconfirmed: 0,
          out_of_window: 0,
          tail_skipped: 0,
        };
        for (const d of channelDiagnostics) {
          for (const [k, v] of Object.entries(d.availabilityBreakdown || {})) {
            if (Object.hasOwn(apiAvailabilityBreakdown, k)) apiAvailabilityBreakdown[k] += Number(v || 0);
          }
        }
        const apiIncomplete = hasTruncated || detailMissingIds.length > 0;
        const apiPartialReason = hasTruncated
          ? truncatedPlaylists[0].stopReason
          : (detailMissingIds.length > 0 ? 'detail_missing_ids' : '');
        apiChannelDiagnostics = channelDiagnostics;
        youtubeSyncDetail = {
          ...youtubeSyncDetail,
          playlists: allPlaylists,
          listedUniqueCount: channelDiagnostics.reduce((s, d) => s + (d.listedUniqueCount || 0), 0),
          detailMissingIds,
          pendingDetails: Math.max(Number(youtubeSyncDetail.pendingDetails || 0), detailMissingIds.length),
          filteredNonPublicIds,
          filteredLiveUpcomingIds,
          outOfWindowIds,
          availabilityBreakdown: apiAvailabilityBreakdown,
          excludedShortsCount: channelDiagnostics.reduce((s, d) => s + (d.excludedShortsCount || 0), 0),
          duplicateSkippedCount: channelDiagnostics.reduce((s, d) => s + (d.duplicateSkippedCount || 0), 0),
          listingExhausted: !hasTruncated,
          detailsExhausted: !apiIncomplete,
          ...(apiIncomplete ? { partial: true, partialReason: apiPartialReason } : {}),
        };
        if (doYtFull && !useLightRssOnly) {
          ytBackfillSucceeded = ytChannels.length === 0 || !apiIncomplete;
          youtubeSyncDetail.exhausted = !apiIncomplete;
          youtubeSyncDetail.collected = fetchedVideos.length;
          if (apiIncomplete) {
            partialStatus = `partial_youtube:${apiPartialReason}`;
          }
        }
      } else if (ytChannels.length > 0) {
        // Path 2: Keyless mode
        const { results: existingYt } = await store.DB.prepare(
          `SELECT video_id, metadata_json, playback_status, published_on FROM dayline_archive_videos WHERE platform = 'youtube'`
        ).all();
        const existingYtMap = new Map((existingYt || []).map((r) => [String(r.video_id), r]));

        let binaryPath = null;
        const keylessDetailMissingSet = new Set();
        const keylessListedUniqueSet = new Set();
        const keylessOutOfWindowSet = new Set();
        const keylessNonPublicSet = new Set();
        const keylessLiveUpcomingSet = new Set();
        const keylessAvailabilityMap = new Map();
        const setKeylessAvailability = (vid, bucket) => {
          if (!vid || !bucket) return;
          const prev = keylessAvailabilityMap.get(vid);
          if (!prev || prev === 'live_or_upcoming' || (prev === 'other_restricted' && bucket !== 'live_or_upcoming')) {
            keylessAvailabilityMap.set(vid, bucket);
          }
        };
        const keylessTailSkippedSet = new Set();
        const keylessExcludedShortsSet = new Set();
        const watchEnrichPendingSet = new Set();
        const keylessPlaylists = [];
        let newlyDiscoveredCount = 0;
        let newlyEnrichedCount = 0;
        let cursorAdvanced = false;
        let stagnantListing = false;
        let detailRetriedCount = 0;
        let resolvedPendingDetailsCount = 0;
        const visitedInTabsThisBatch = new Set();
        if (doYtFull && !useLightRssOnly && options.ytdlpBackfill !== false) {
          let useDirectScriptTabs = false;
          if (typeof options.scanYoutube !== 'function') {
            try {
              ytdlpBootstrapResult = await ensureYtDlpBinary(workspaceDir, {
                provider: validatedMode,
                fetch: fetchFn,
                execFileFn: options.execFileFn,
                skipPathLookup: options.skipPathLookup,
                allowDownload: options.noToolDownloads !== true,
                nowMs,
              });
              binaryPath = ytdlpBootstrapResult.binaryPath;
              youtubeSyncDetail.collectionTier = 'ytdlp_keyless';
              tierAttempts.push({ tier: 'ytdlp_keyless', status: 'selected', source: ytdlpBootstrapResult.source || 'binary' });
            } catch (toolErr) {
              binaryPath = null;
              useDirectScriptTabs = options.directScriptBackfill !== false;
              tierAttempts.push({
                tier: 'ytdlp_keyless',
                status: 'unavailable',
                reason: redactSecrets(toolErr?.message || 'YTDLP_UNAVAILABLE'),
              });
              if (useDirectScriptTabs) {
                youtubeSyncDetail.collectionTier = 'direct_script';
                tierAttempts.push({ tier: 'direct_script', status: 'selected', reason: 'ytdlp_unavailable' });
              }
            }
          } else {
            youtubeSyncDetail.collectionTier = options.directScriptMode ? 'direct_script' : 'ytdlp_keyless';
            tierAttempts.push({ tier: youtubeSyncDetail.collectionTier, status: 'selected', source: 'injected' });
          }

          const requiredTabs = includeShorts ? ['videos', 'streams', 'shorts'] : ['videos', 'streams'];
          const cursorChannelScope = [streamer.channelId || '', ...ytChannels].join('/');
          let fastCursor = await readFastCursor(paths.stateDir);
          const sameCursorScope = Boolean(
            fastCursor
            && (fastCursor.channelScope
              ? fastCursor.channelScope === cursorChannelScope
              : (ytChannels.every((c) => Object.hasOwn(fastCursor.channels || {}, c))
                && Object.keys(fastCursor.channels || {}).length === ytChannels.length))
            && fastCursor.windowFrom === cutoffFromIso
            && Boolean(fastCursor.includeShorts) === Boolean(includeShorts),
          );
          const priorPendingDetails = sameCursorScope && fastCursor?.pendingDetails && typeof fastCursor.pendingDetails === 'object'
            ? { ...fastCursor.pendingDetails }
            : {};
          if (
            !ytScopeChanged
            && options.resetPaginationCursor !== true
            && !fastCursor?.completedAt
            && !(fastCursor?.previewCompletedAt && !fastCursor?.listingCompletedAt)
            && prevSyncTelemetry?.skippedWatchEnrich !== true
            && Boolean(prevSyncTelemetry?.includeShorts ?? includeShorts) === Boolean(includeShorts)
            && Array.isArray(prevSyncTelemetry?.detailMissingIds)
          ) {
            for (const missId of prevSyncTelemetry.detailMissingIds) {
              if (!missId || priorPendingDetails[missId]) continue;
              const exRow = existingYtMap.get(missId);
              let exMeta = {};
              try { exMeta = JSON.parse(exRow?.metadata_json || '{}'); } catch { exMeta = {}; }
              if (exMeta.watchEnrichPending === true) continue;
              const alreadyUnavailable = ['withdrawn', 'restricted', 'unavailable', 'private', 'deleted'].includes(String(exRow?.playback_status || ''))
                || Boolean(exMeta.withdrawn || exMeta.isPrivate || exMeta.isUnlisted || exMeta.unavailable);
              const alreadyConfirmed = Boolean(
                exRow
                && exMeta.durationSeconds != null
                && exMeta.publishedAt
                && !exMeta.isApproximate
                && !exMeta.watchEnrichPending,
              );
              if (!alreadyUnavailable && !alreadyConfirmed) {
                priorPendingDetails[missId] = {
                  videoId: missId,
                  channelId: String(exMeta.channelId || streamer.youtubeChannelId || ''),
                  title: String(exMeta.title || missId),
                  url: String(exMeta.url || `https://www.youtube.com/watch?v=${missId}`),
                  fromStreamsTab: exMeta.videoKind === 'youtube_full_replay',
                  fromShortsTab: exMeta.isShort === true,
                  isShort: exMeta.isShort === true,
                };
              }
            }
          }
          const shouldResetCursor = Boolean(
            !sameCursorScope
            || options.resetPaginationCursor === true
            || (Boolean(fastCursor?.completedAt) && Object.keys(priorPendingDetails).length === 0),
          );
          if (shouldResetCursor) {
            fastCursor = {
              schema: 'cva-dayline.youtube-fast-cursor.v1',
              channelScope: cursorChannelScope,
              windowFrom: cutoffFromIso,
              includeShorts: Boolean(includeShorts),
              startedAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
              previewCompletedAt: null,
              listingCompletedAt: null,
              completedAt: null,
              channels: {},
              pendingDetails: (options.resetPaginationCursor === true || ytScopeChanged) ? {} : { ...priorPendingDetails },
              cumulativeStats: {
                listedIds: [],
                nonPublicById: {},
                nonPublicMetaById: {},
                recheckedNonPublicIds: [],
                liveUpcomingIds: [],
                outOfWindowIds: [],
                excludedShortsIds: [],
                tailSkippedIds: [],
              },
            };
          } else {
            fastCursor = {
              ...fastCursor,
              channelScope: cursorChannelScope,
              channels: { ...(fastCursor.channels || {}) },
              pendingDetails: { ...priorPendingDetails },
              cumulativeStats: {
                listedIds: Array.isArray(fastCursor.cumulativeStats?.listedIds) ? fastCursor.cumulativeStats.listedIds : [],
                nonPublicById: (fastCursor.cumulativeStats?.nonPublicById && typeof fastCursor.cumulativeStats.nonPublicById === 'object') ? fastCursor.cumulativeStats.nonPublicById : {},
                nonPublicMetaById: (fastCursor.cumulativeStats?.nonPublicMetaById && typeof fastCursor.cumulativeStats.nonPublicMetaById === 'object') ? fastCursor.cumulativeStats.nonPublicMetaById : {},
                recheckedNonPublicIds: Array.isArray(fastCursor.cumulativeStats?.recheckedNonPublicIds) ? fastCursor.cumulativeStats.recheckedNonPublicIds : [],
                liveUpcomingIds: Array.isArray(fastCursor.cumulativeStats?.liveUpcomingIds) ? fastCursor.cumulativeStats.liveUpcomingIds : [],
                outOfWindowIds: Array.isArray(fastCursor.cumulativeStats?.outOfWindowIds) ? fastCursor.cumulativeStats.outOfWindowIds : [],
                excludedShortsIds: Array.isArray(fastCursor.cumulativeStats?.excludedShortsIds) ? fastCursor.cumulativeStats.excludedShortsIds : [],
                tailSkippedIds: Array.isArray(fastCursor.cumulativeStats?.tailSkippedIds) ? fastCursor.cumulativeStats.tailSkippedIds : [],
              },
            };
            for (const lid of fastCursor.cumulativeStats.listedIds) keylessListedUniqueSet.add(lid);
            for (const [nid, bucket] of Object.entries(fastCursor.cumulativeStats.nonPublicById)) {
              setKeylessAvailability(nid, bucket);
              keylessNonPublicSet.add(nid);
              keylessListedUniqueSet.add(nid);
            }
            for (const lvid of fastCursor.cumulativeStats.liveUpcomingIds) {
              setKeylessAvailability(lvid, 'live_or_upcoming');
              keylessLiveUpcomingSet.add(lvid);
              keylessListedUniqueSet.add(lvid);
            }
            for (const oid of fastCursor.cumulativeStats.outOfWindowIds) keylessOutOfWindowSet.add(oid);
            for (const sid of fastCursor.cumulativeStats.excludedShortsIds) keylessExcludedShortsSet.add(sid);
            for (const tid of fastCursor.cumulativeStats.tailSkippedIds) keylessTailSkippedSet.add(tid);
            youtubeSyncDetail.excludedShortsCount = keylessExcludedShortsSet.size;
          }
          const priorNonPublicIds = new Set(Object.keys(fastCursor.cumulativeStats?.nonPublicById || {}));
          const nonPublicMetaMap = new Map(
            Object.entries(fastCursor.cumulativeStats?.nonPublicMetaById || {})
              .filter(([k, v]) => k && v && typeof v === 'object'),
          );
          const recheckedNonPublicSet = new Set(
            Array.isArray(fastCursor.cumulativeStats?.recheckedNonPublicIds)
              ? fastCursor.cumulativeStats.recheckedNonPublicIds
              : [],
          );
          const expectedChannelsSet = new Set(ytChannels);
          const currentExcludedIds = new Set();

          let tabsSucceeded = 0;
          let hadTabErrors = false;
          let hadTruncatedTabs = false;
          const batchWindowLimit = Number(options.maxPlaylistItems || 800);
          const checkpointBatch = [];
          let lastStderrEnriched = 0;
          const flushCheckpointBatch = async (force = false) => {
            if (!checkpointBatch.length || (!force && checkpointBatch.length < 25)) return;
            const items = checkpointBatch.splice(0, checkpointBatch.length);
            await store.withTransaction(async () => {
              for (const item of items) {
                if (item.platform === 'youtube' && !item.metrics && Number.isSafeInteger(item.viewCount) && item.viewCount > 0) {
                  item.metrics = { viewCount: item.viewCount };
                }
                await upsertVideoSafely(store, item, nowMs);
              }
            }).catch(() => {});
            if (fetchFn === globalThis.fetch && youtubeSyncDetail.enrichedCount - lastStderrEnriched >= 50) {
              lastStderrEnriched = youtubeSyncDetail.enrichedCount;
              process.stderr.write(`[cva-dayline] YouTube metadata enriched: ${youtubeSyncDetail.enrichedCount}\n`);
            }
          };
          for (const chId of ytChannels) {
            const chCursor = fastCursor.channels[chId] || {};
            const allChTabsAlreadyDone = requiredTabs.every((tk) => chCursor?.[tk]?.done === true);
            let tabRes = allChTabsAlreadyDone
              ? {
                  entries: [],
                  tabErrors: [],
                  truncatedTabs: [],
                  tabSlices: Object.fromEntries(requiredTabs.map((tk) => {
                    const doneStart = Math.max(1, Number(chCursor[tk]?.nextStart || 1));
                    return [tk, {
                      start: doneStart,
                      end: doneStart,
                      nextStart: doneStart,
                      fetchedCount: 0,
                      processedCount: 0,
                      truncated: false,
                      done: true,
                      skippedDone: true,
                      sliceIds: [],
                    }];
                  })),
                }
              : (typeof options.scanYoutube === 'function'
                  ? await options.scanYoutube({
                      channelId: chId,
                      cutoffMs,
                      annualScan: true,
                      includeShorts,
                      maxPlaylistItems: batchWindowLimit,
                      tabCursors: chCursor,
                    })
                  : (useDirectScriptTabs
                      ? await scanYoutubeChannelTabsDirectHtml({
                          channelId: chId,
                          cutoffMs,
                          annualScan: true,
                          includeShorts,
                          maxPlaylistItems: batchWindowLimit,
                          fetchFn,
                          nowMs,
                        })
                      : await scanYoutubeChannelTabsKeyless({
                          binaryPath,
                          channelId: chId,
                          cutoffMs,
                          annualScan: true,
                          includeShorts,
                          maxPlaylistItems: batchWindowLimit,
                          tabCursors: chCursor,
                          execFileFn: options.execFileFn,
                        })));
            const initialListingBlocked = (tabRes.tabErrors || []).some((e) => Boolean(e?.stopReason));
            if (
              !allChTabsAlreadyDone
              && !useDirectScriptTabs
              && typeof options.scanYoutube !== 'function'
              && options.directScriptBackfill !== false
              && (tabRes.entries || []).length === 0
              && !initialListingBlocked
              && (tabRes.tabErrors || []).length > 0
            ) {
              tierAttempts.push({
                tier: 'ytdlp_keyless',
                status: 'failed',
                reason: String(tabRes.tabErrors[0]?.error || 'tab_errors'),
              });
              const directRes = await scanYoutubeChannelTabsDirectHtml({
                channelId: chId,
                cutoffMs,
                annualScan: true,
                includeShorts,
                maxPlaylistItems: batchWindowLimit,
                fetchFn,
                nowMs,
              });
              tabRes = directRes;
              youtubeSyncDetail.collectionTier = 'direct_script';
              tierAttempts.push({
                tier: 'direct_script',
                status: (directRes.entries || []).length > 0 ? 'succeeded' : ((directRes.tabErrors || []).some((e) => Boolean(e?.stopReason)) ? 'blocked' : 'empty'),
                count: (directRes.entries || []).length,
              });
            }
            let newlyDiscoveredInCh = 0;
            let newlyEnrichedInCh = 0;
            let blockedDuringChEnrich = false;
            let chStagnantListing = false;
            const rawSlices = tabRes?.tabSlices && typeof tabRes.tabSlices === 'object' ? tabRes.tabSlices : null;
            const chEntryIdsByTab = { videos: [], streams: [], shorts: [] };
            for (const row of (tabRes.entries || [])) {
              if (row?.videoId) keylessListedUniqueSet.add(row.videoId);
            }
            for (const exId of (tabRes.excludedVideoIds || [])) {
              if (!exId) continue;
              currentExcludedIds.add(exId);
              const exMetaInfo = tabRes.excludedMeta?.[exId];
              nonPublicMetaMap.set(exId, {
                channelId: String(exMetaInfo?.channelId || chId),
                fromStreamsTab: Boolean(exMetaInfo?.fromStreamsTab),
                fromShortsTab: Boolean(exMetaInfo?.fromShortsTab),
              });
              const isTemp = (tabRes.temporaryVideoIds || []).includes(exId);
              const bucket = tabRes.excludedBuckets?.[exId] || (isTemp ? 'live_or_upcoming' : 'other_restricted');
              setKeylessAvailability(exId, bucket);
              if (bucket === 'live_or_upcoming' || isTemp) keylessLiveUpcomingSet.add(exId);
              else keylessNonPublicSet.add(exId);
              keylessListedUniqueSet.add(exId);
            }
            if ((tabRes.tabErrors || []).length > 0) hadTabErrors = true;
            const listingBlockedTabError = (tabRes.tabErrors || []).some((e) => Boolean(e?.stopReason));
            if (listingBlockedTabError) {
              const listingRetryAfterMs = (tabRes.tabErrors || []).reduce(
                (max, e) => Math.max(max, Number(e?.retryAfterMs || 0) || 0),
                0,
              );
              blockedDuringChEnrich = true;
              youtubeSyncDetail.providerBlocked = true;
              youtubeSyncDetail.limited = true;
              youtubeSyncDetail.partial = true;
              youtubeSyncDetail.partialReason = youtubeSyncDetail.partialReason || 'provider_blocked';
              const blockAt = fetchFn === globalThis.fetch ? Date.now() : nowMs;
              youtubeSyncDetail.blockedUntilMs = await youtubePauseUntil(
                paths.stateDir,
                blockAt,
                true,
                options.youtubeCacheDir ?? youtubeUserCache(),
                listingRetryAfterMs,
              );
            }
            if ((!listingBlockedTabError && (tabRes.tabErrors || []).length < requiredTabs.length) || tabRes.entries.length > 0 || allChTabsAlreadyDone) {
              tabsSucceeded += 1;
            }
            const consecutiveOldByTab = { videos: 0, streams: 0, shorts: 0 };
            const reachedYearCutoffByTab = { videos: false, streams: false, shorts: false };
            const tabCounts = {
              videos: { listed: 0, saved: 0, outOfWindow: 0, tailSkipped: 0, unavailable: 0, shortsExcluded: 0 },
              streams: { listed: 0, saved: 0, outOfWindow: 0, tailSkipped: 0, unavailable: 0, shortsExcluded: 0 },
              shorts: { listed: 0, saved: 0, outOfWindow: 0, tailSkipped: 0, unavailable: 0, shortsExcluded: 0 },
            };
            const tabIndexBase = {
              videos: Math.max(0, Number(rawSlices?.videos?.start ?? chCursor?.videos?.nextStart ?? 1) - 1),
              streams: Math.max(0, Number(rawSlices?.streams?.start ?? chCursor?.streams?.nextStart ?? 1) - 1),
              shorts: Math.max(0, Number(rawSlices?.shorts?.start ?? chCursor?.shorts?.nextStart ?? 1) - 1),
            };
            const tabIndexOffset = { videos: 0, streams: 0, shorts: 0 };
            for (let entryIdx = 0; entryIdx < tabRes.entries.length; entryIdx += 1) {
              const entry = tabRes.entries[entryIdx];
              const tabKey = entry.fromShortsTab ? 'shorts' : (entry.fromStreamsTab ? 'streams' : 'videos');
              if (entry?.videoId) {
                chEntryIdsByTab[tabKey].push(entry.videoId);
                visitedInTabsThisBatch.add(entry.videoId);
              }
              const posInTab = tabIndexOffset[tabKey]++;
              const globalPosInTab = tabIndexBase[tabKey] + posInTab;
              tabCounts[tabKey].listed += 1;
              if (!entry.fromHeadGapProbe && reachedYearCutoffByTab[tabKey] && consecutiveOldByTab[tabKey] >= 8 && !entry.publishedAt) {
                keylessTailSkippedSet.add(entry.videoId);
                tabCounts[tabKey].tailSkipped += 1;
                if (options.skipWatchEnrich !== true) {
                  const exTail = existingYtMap.get(entry.videoId);
                  let exTailMeta = {};
                  try { exTailMeta = JSON.parse(exTail?.metadata_json || '{}'); } catch { exTailMeta = {}; }
                  if (exTail && isStage1PlaceholderRow(exTail, exTailMeta)) {
                    stalePlaceholderIdsToDelete.add(entry.videoId);
                  }
                }
                continue;
              }
              const exRow = existingYtMap.get(entry.videoId);
              if (!exRow) {
                newlyDiscoveredCount += 1;
                newlyDiscoveredInCh += 1;
              }
              let exMeta = {};
              try { exMeta = JSON.parse(exRow?.metadata_json || '{}'); } catch { exMeta = {}; }
              if (exRow?.playback_status === 'withdrawn' || exMeta.withdrawn === true) {
                delete fastCursor.pendingDetails[entry.videoId];
                keylessDetailMissingSet.delete(entry.videoId);
                skippedWithdrawn += 1;
                continue;
              }

              const approxMs = Number.isFinite(Date.parse(entry.approxPublishedAt || '')) ? Date.parse(entry.approxPublishedAt) : NaN;
              // Never let top-3 pinned entries trigger skipStaleWatch or tail cutoff.
              const skipStaleWatch = !entry.fromHeadGapProbe && globalPosInTab >= 3 && !entry.publishedAt && Number.isFinite(approxMs) && approxMs < (cutoffMs - 65 * DAY_MS) && consecutiveOldByTab[tabKey] >= 3;
              const candidateTitle = String(exMeta.title || entry.title || '').trim();
              const looksEnglishAutoTranslated = Boolean(candidateTitle && /[A-Za-z]{3,}/.test(candidateTitle) && !/[가-힣]/.test(candidateTitle));
              const needsEnrich = !skipStaleWatch && (
                options.forceReenrich
                || !exRow
                || exMeta.durationSeconds == null
                || !exMeta.publishedAt
                || /T00:00:00(?:\.000)?Z$/.test(String(exMeta.publishedAt || ''))
                || Boolean(exMeta.isApproximate)
                || Boolean(exMeta.watchEnrichPending)
                || looksEnglishAutoTranslated
                || (entry.fromStreamsTab && !exMeta.actualStartTime)
              );

              let mergedItem = {
                ...entry,
                platform: 'youtube',
                url: (entry.isShort || entry.fromShortsTab || /\/shorts\//i.test(String(entry.url || '')))
                  ? `https://www.youtube.com/shorts/${entry.videoId}`
                  : `https://www.youtube.com/watch?v=${entry.videoId}`,
                sourceId: entry.metrics?.sourceId || entry.sourceId || 'ytdlp_backfill',
                ...(entry.metrics?.observedAt || entry.observedAt
                  ? { observedAt: String(entry.metrics?.observedAt || entry.observedAt) }
                  : {}),
                ...((entry.viewCount != null || entry.metrics?.viewCount != null) ? {
                  metrics: {
                    viewCount: entry.viewCount ?? entry.metrics.viewCount,
                    likeCount: entry.likeCount ?? entry.metrics?.likeCount ?? null,
                    commentCount: entry.commentCount ?? entry.metrics?.commentCount ?? null,
                    ...(entry.metrics?.observedAt || entry.observedAt
                      ? { observedAt: String(entry.metrics?.observedAt || entry.observedAt) }
                      : {}),
                    ...(entry.metrics?.sourceId || entry.sourceId
                      ? { sourceId: String(entry.metrics?.sourceId || entry.sourceId) }
                      : {}),
                  },
                } : {}),
              };
              if (!needsEnrich && exRow) {
                mergedItem = {
                  ...mergedItem,
                  title: exMeta.title || mergedItem.title,
                  description: exMeta.description ?? mergedItem.description,
                  publishedAt: exMeta.publishedAt || mergedItem.publishedAt,
                  actualStartTime: exMeta.actualStartTime || mergedItem.actualStartTime,
                  ...(exMeta.actualEndTime ? { actualEndTime: exMeta.actualEndTime } : {}),
                  durationSeconds: exMeta.durationSeconds ?? mergedItem.durationSeconds,
                  thumbnailUrl: exMeta.thumbnailUrl || mergedItem.thumbnailUrl,
                  playbackStatus: exRow.playback_status || exMeta.playbackStatus || 'playable',
                  ...((mergedItem.metrics || exMeta.metrics) ? { metrics: mergedItem.metrics || exMeta.metrics } : {}),
                  ...(exMeta.isShort != null ? { isShort: Boolean(exMeta.isShort) } : {}),
                };
              }

              if (needsEnrich && options.skipWatchEnrich === true) {
                watchEnrichPendingSet.add(entry.videoId);
                mergedItem.watchEnrichPending = true;
              } else if (needsEnrich && blockedDuringChEnrich) {
                if (!(entry.isShort && !includeShorts)) {
                  watchEnrichPendingSet.add(entry.videoId);
                  mergedItem.watchEnrichPending = true;
                  keylessDetailMissingSet.add(entry.videoId);
                  fastCursor.pendingDetails[entry.videoId] = {
                    videoId: entry.videoId,
                    channelId: chId,
                    title: String(entry.title || entry.videoId),
                    url: entry.url || `https://www.youtube.com/watch?v=${entry.videoId}`,
                    fromStreamsTab: Boolean(entry.fromStreamsTab),
                    fromShortsTab: Boolean(entry.fromShortsTab),
                    isShort: Boolean(entry.isShort),
                    approxPublishedAt: entry.approxPublishedAt || '',
                  };
                }
              } else if (needsEnrich && options.skipWatchEnrich !== true) {
                const detail = await enrichYoutubeVideoPublicMetadata(entry.videoId, {
                  fetchFn,
                  binaryPath,
                  execFileFn: options.execFileFn,
                  delayMs: options.enrichDelayMs ?? 150,
                });
                youtubeSyncDetail.enrichedCount += 1;
                if (detail?.providerBlocked) {
                  blockedDuringChEnrich = true;
                  youtubeSyncDetail.providerBlocked = true;
                  youtubeSyncDetail.limited = true;
                  youtubeSyncDetail.partial = true;
                  youtubeSyncDetail.partialReason = youtubeSyncDetail.partialReason || 'provider_blocked';
                  const blockAt = fetchFn === globalThis.fetch ? Date.now() : nowMs;
                  const blockedUntil = await youtubePauseUntil(
                    paths.stateDir,
                    blockAt,
                    true,
                    options.youtubeCacheDir ?? youtubeUserCache(),
                    Number(detail.retryAfterMs || 0) || 0,
                  );
                  youtubeSyncDetail.blockedUntilMs = blockedUntil;
                  for (let remIdx = entryIdx; remIdx < tabRes.entries.length; remIdx += 1) {
                    const rem = tabRes.entries[remIdx];
                    if (rem?.videoId && !(rem.isShort && !includeShorts)) {
                      keylessDetailMissingSet.add(rem.videoId);
                      fastCursor.pendingDetails[rem.videoId] = {
                        videoId: rem.videoId,
                        channelId: chId,
                        title: String(rem.title || rem.videoId),
                        url: rem.url || `https://www.youtube.com/watch?v=${rem.videoId}`,
                        fromStreamsTab: Boolean(rem.fromStreamsTab),
                        fromShortsTab: Boolean(rem.fromShortsTab),
                        isShort: Boolean(rem.isShort),
                        approxPublishedAt: rem.approxPublishedAt || '',
                      };
                    }
                  }
                  break;
                }
                if (detail?.unavailable) {
                  const bucket = detail.availabilityCategory || (detail.reason === 'live_or_upcoming' ? 'live_or_upcoming' : 'other_restricted');
                  setKeylessAvailability(entry.videoId, bucket);
                  nonPublicMetaMap.set(entry.videoId, {
                    channelId: chId,
                    fromStreamsTab: Boolean(entry.fromStreamsTab),
                    fromShortsTab: Boolean(entry.fromShortsTab),
                  });
                  if (bucket === 'live_or_upcoming') keylessLiveUpcomingSet.add(entry.videoId);
                  else keylessNonPublicSet.add(entry.videoId);
                  if (fastCursor.pendingDetails[entry.videoId]) resolvedPendingDetailsCount += 1;
                  delete fastCursor.pendingDetails[entry.videoId];
                  keylessDetailMissingSet.delete(entry.videoId);
                  if (isStage1PlaceholderRow(exRow, exMeta)) stalePlaceholderIdsToDelete.add(entry.videoId);
                  tabCounts[tabKey].unavailable += 1;
                  continue;
                }
                if (detail?.channelId && !expectedChannelsSet.has(String(detail.channelId).trim())) {
                  keylessListedUniqueSet.delete(entry.videoId);
                  if (fastCursor.pendingDetails[entry.videoId]) resolvedPendingDetailsCount += 1;
                  delete fastCursor.pendingDetails[entry.videoId];
                  keylessDetailMissingSet.delete(entry.videoId);
                  if (isStage1PlaceholderRow(exRow, exMeta)) stalePlaceholderIdsToDelete.add(entry.videoId);
                  continue;
                }
                newlyEnrichedCount += 1;
                newlyEnrichedInCh += 1;
                mergedItem = {
                  ...mergedItem,
                  ...(detail?.channelId && expectedChannelsSet.has(String(detail.channelId).trim()) ? { channelId: String(detail.channelId).trim() } : {}),
                  title: detail.title || mergedItem.title,
                  description: detail.description ?? mergedItem.description,
                  publishedAt: detail.publishedAt || mergedItem.publishedAt,
                  actualStartTime: detail.actualStartTime || mergedItem.actualStartTime,
                  actualEndTime: detail.actualEndTime || mergedItem.actualEndTime,
                  durationSeconds: detail.durationSeconds ?? mergedItem.durationSeconds,
                  thumbnailUrl: detail.thumbnailUrl || mergedItem.thumbnailUrl,
                  playbackStatus: detail.playbackStatus || 'playable',
                  statsCheckedAt: new Date(nowMs).toISOString(),
                  ...(detail.viewCount != null ? {
                    metrics: {
                      viewCount: detail.viewCount,
                      ...(Number(detail.viewCount) === 0 ? { zeroConfirmed: true } : {}),
                      likeCount: detail.likeCount ?? null,
                      commentCount: detail.commentCount ?? null,
                      sourceId: detail.sourceId || 'public_watch',
                    },
                  } : {}),
                };
              }

              const existingTitle = String(exMeta.title || '').trim();
              if (/[가-힣]/.test(existingTitle) && mergedItem.title && !/[가-힣]/.test(mergedItem.title)) {
                mergedItem.title = existingTitle;
              }
              const refMs = Math.max(
                Number.isFinite(Date.parse(mergedItem.publishedAt || mergedItem.approxPublishedAt || '')) ? Date.parse(mergedItem.publishedAt || mergedItem.approxPublishedAt) : -Infinity,
                Number.isFinite(Date.parse(mergedItem.actualStartTime || '')) ? Date.parse(mergedItem.actualStartTime) : -Infinity,
              );
              if (!mergedItem.publishedAt && exMeta.publishedAt) {
                mergedItem.publishedAt = exMeta.publishedAt;
              }
              if (!mergedItem.publishedAt && options.allowApproxPublishedAt === true && mergedItem.approxPublishedAt) {
                mergedItem.publishedAt = mergedItem.approxPublishedAt;
                mergedItem.isApproximate = true;
              }
              const stillApproximate = !mergedItem.publishedAt && Boolean(entry.publishedAtApproximate);
              delete mergedItem.fromHeadGapProbe;
              delete mergedItem.approxPublishedAt;
              delete mergedItem.publishedAtApproximate;
              if (stillApproximate || mergedItem.isApproximate) mergedItem.isApproximate = true;
              const tabCutoffMargin = (stillApproximate || mergedItem.isApproximate) ? (cutoffMs - 65 * DAY_MS) : (cutoffMs - 14 * DAY_MS);
              if (!entry.fromHeadGapProbe) {
                if (Number.isFinite(refMs) && refMs < tabCutoffMargin) {
                  consecutiveOldByTab[tabKey] += 1;
                  if (consecutiveOldByTab[tabKey] >= 8) reachedYearCutoffByTab[tabKey] = true;
                } else if (Number.isFinite(refMs) && refMs >= cutoffMs) {
                  // Reset cutoff streak whenever an actual in-window video appears (e.g. after pinned top videos or out-of-order/restored item).
                  consecutiveOldByTab[tabKey] = 0;
                  reachedYearCutoffByTab[tabKey] = false;
                }
              }
              if (Number.isFinite(refMs) && refMs < cutoffMs) {
                keylessOutOfWindowSet.add(entry.videoId);
                if (fastCursor.pendingDetails[entry.videoId]) resolvedPendingDetailsCount += 1;
                delete fastCursor.pendingDetails[entry.videoId];
                keylessDetailMissingSet.delete(entry.videoId);
                if (isStage1PlaceholderRow(exRow, exMeta)) stalePlaceholderIdsToDelete.add(entry.videoId);
                tabCounts[tabKey].outOfWindow += 1;
                continue;
              }

              const isShort = isYoutubeShort({
                url: mergedItem.url,
                title: mergedItem.title,
                description: mergedItem.description,
                durationSeconds: mergedItem.durationSeconds,
                actualStartTime: mergedItem.actualStartTime,
                fromStreamsTab: entry.fromStreamsTab,
                fromShortsTab: entry.fromShortsTab,
                isShort: mergedItem.isShort,
              });
              mergedItem.isShort = isShort;
              if (isShort && !/\/shorts\//i.test(String(mergedItem.url || ''))) {
                mergedItem.url = `https://www.youtube.com/shorts/${entry.videoId}`;
              }
              mergedItem.videoKind = classifyYoutubeKind({
                title: mergedItem.title,
                description: mergedItem.description,
                url: mergedItem.url,
                channelId: mergedItem.channelId || chId,
                vodChannelId: streamer.youtubeVodChannelId || '',
                durationSeconds: mergedItem.durationSeconds,
                actualStartTime: mergedItem.actualStartTime,
                fromStreamsTab: entry.fromStreamsTab,
                fromShortsTab: entry.fromShortsTab,
                isShort,
              });
              if ((isShort || mergedItem.videoKind === 'youtube_short') && !includeShorts) {
                keylessExcludedShortsSet.add(entry.videoId);
                youtubeSyncDetail.excludedShortsCount = keylessExcludedShortsSet.size;
                if (fastCursor.pendingDetails[entry.videoId]) resolvedPendingDetailsCount += 1;
                delete fastCursor.pendingDetails[entry.videoId];
                keylessDetailMissingSet.delete(entry.videoId);
                if (isStage1PlaceholderRow(exRow, exMeta)) stalePlaceholderIdsToDelete.add(entry.videoId);
                tabCounts[tabKey].shortsExcluded += 1;
                continue;
              }
              mergedItem.searchText = [mergedItem.title, mergedItem.description].filter(Boolean).join('\n');
              if (mergedItem.durationSeconds == null || !mergedItem.publishedAt || mergedItem.isApproximate || (options.skipWatchEnrich === true && mergedItem.watchEnrichPending)) {
                keylessDetailMissingSet.add(entry.videoId);
                if (options.skipWatchEnrich !== true) {
                  fastCursor.pendingDetails[entry.videoId] = {
                    videoId: entry.videoId,
                    channelId: chId,
                    title: String(mergedItem.title || entry.title || entry.videoId),
                    url: mergedItem.url,
                    fromStreamsTab: Boolean(entry.fromStreamsTab),
                    fromShortsTab: Boolean(entry.fromShortsTab),
                    isShort: Boolean(mergedItem.isShort),
                    approxPublishedAt: entry.approxPublishedAt || '',
                  };
                }
              } else {
                if (fastCursor.pendingDetails[entry.videoId]) resolvedPendingDetailsCount += 1;
                delete fastCursor.pendingDetails[entry.videoId];
                keylessDetailMissingSet.delete(entry.videoId);
                keylessNonPublicSet.delete(entry.videoId);
                keylessLiveUpcomingSet.delete(entry.videoId);
                keylessAvailabilityMap.delete(entry.videoId);
                nonPublicMetaMap.delete(entry.videoId);
                recheckedNonPublicSet.delete(entry.videoId);
                if (fastCursor.cumulativeStats?.nonPublicById) delete fastCursor.cumulativeStats.nonPublicById[entry.videoId];
              }
              tabCounts[tabKey].saved += 1;
              fetchedVideos.push(mergedItem);
              if (options.skipWatchEnrich !== true && mergedItem.publishedAt && !mergedItem.watchEnrichPending) {
                checkpointBatch.push(mergedItem);
                if (checkpointBatch.length >= 25) await flushCheckpointBatch(false);
              }
            }
            await flushCheckpointBatch(true);
            const nextChCursor = { ...chCursor };
            for (const tk of ['videos', 'streams', 'shorts']) {
              if (tk === 'shorts' && !includeShorts) continue;
              const prevTc = chCursor[tk] || null;
              const abortedBeforeTab = !rawSlices?.[tk] && (tabRes.tabErrors || []).length > 0;
              const slice = rawSlices?.[tk] || {
                start: Math.max(1, Number(prevTc?.nextStart || 1)),
                processedCount: chEntryIdsByTab[tk].length,
                truncated: (tabRes.truncatedTabs || []).includes(tk),
                done: !abortedBeforeTab && !((tabRes.truncatedTabs || []).includes(tk)) && !(tabRes.tabErrors || []).some((e) => e?.tab === tk),
                errored: abortedBeforeTab || (tabRes.tabErrors || []).some((e) => e?.tab === tk),
                blocked: Boolean(youtubeSyncDetail.providerBlocked),
                sliceIds: chEntryIdsByTab[tk],
              };
              if (slice.skippedDone) continue;
              const sliceHash = hashSliceIds(slice.postAnchorSliceIds || slice.sliceIds || chEntryIdsByTab[tk]);
              const rawSliceHash = hashSliceIds(slice.sliceIds || chEntryIdsByTab[tk]);
              const resumedAfterCursor = Number(slice.rawStart || slice.start || 1) > 1;
              const seenSliceHashes = [...new Set([...(Array.isArray(prevTc?.seenSliceHashes) ? prevTc.seenSliceHashes : []), prevTc?.lastSliceHash].filter(Boolean))];
              const seenRawSliceHashes = [...new Set([...(Array.isArray(prevTc?.seenRawSliceHashes) ? prevTc.seenRawSliceHashes : []), prevTc?.lastRawSliceHash].filter(Boolean))];
              const sameExactSliceAsPrev = Boolean(prevTc?.lastSliceHash && sliceHash && prevTc.lastSliceHash === sliceHash);
              const sameRawSliceAsPrev = Boolean(rawSliceHash && seenRawSliceHashes.includes(rawSliceHash));
              const restartedFromTop = Boolean(
                resumedAfterCursor
                && !slice.boundaryBacktrack
                && !slice.headCatchup
                && Number(slice.start || 1) > 1
                && slice.firstEntryId
                && prevTc?.firstEntryId
                && slice.firstEntryId === prevTc.firstEntryId,
              );
              const isStagnantSlice = Boolean(
                resumedAfterCursor
                && !slice.errored
                && !slice.blocked
                && !slice.boundaryBacktrack
                && !slice.headCatchup
                && !blockedDuringChEnrich
                && !youtubeSyncDetail.providerBlocked
                && !reachedYearCutoffByTab[tk]
                && (
                  restartedFromTop
                  || (
                    !slice.done
                    && (slice.truncated || sameExactSliceAsPrev || sameRawSliceAsPrev)
                    && newlyDiscoveredInCh === 0
                    && (sameExactSliceAsPrev || sameRawSliceAsPrev || (sliceHash && seenSliceHashes.includes(sliceHash)))
                  )
                ),
              );
              const nextAnchorIds = Array.isArray(slice.anchorIds)
                ? slice.anchorIds
                : ((slice.sliceIds || chEntryIdsByTab[tk]).slice(-16));
              const nextHeadIds = slice.headCatchup
                ? (Array.isArray(slice.headIds) ? slice.headIds : [])
                : (Array.isArray(prevTc?.headIds) && prevTc.headIds.length
                    ? prevTc.headIds
                    : (Array.isArray(slice.headIds) && slice.headIds.length ? slice.headIds : (slice.sliceIds || chEntryIdsByTab[tk]).slice(0, 50)));
              const nextFirstEntryId = slice.headCatchup
                ? (slice.headIds?.[0] || '')
                : (prevTc?.firstEntryId || slice.firstEntryId || (slice.sliceIds || chEntryIdsByTab[tk])[0] || '');
              if (isStagnantSlice) {
                chStagnantListing = true;
                stagnantListing = true;
                nextChCursor[tk] = {
                  nextStart: Number(slice.rawStart || slice.start || prevTc?.nextStart || 1),
                  done: false,
                  stagnant: true,
                  firstEntryId: nextFirstEntryId,
                  headIds: nextHeadIds,
                  cumulativeShift: Number(slice.cumulativeShift ?? prevTc?.cumulativeShift ?? 0),
                  lastSliceHash: sliceHash,
                  lastRawSliceHash: rawSliceHash,
                  seenSliceHashes: [...new Set([...seenSliceHashes, sliceHash].filter(Boolean))],
                  seenRawSliceHashes: [...new Set([...seenRawSliceHashes, rawSliceHash].filter(Boolean))],
                  anchorIds: Array.isArray(prevTc?.anchorIds) && prevTc.anchorIds.length ? prevTc.anchorIds : nextAnchorIds,
                  updatedAt: new Date(nowMs).toISOString(),
                };
              } else if (!slice.errored && !slice.blocked && !blockedDuringChEnrich && !youtubeSyncDetail.providerBlocked) {
                const nextDone = Boolean(!slice.boundaryBacktrack && !slice.headCatchup && !slice.continuityBroken && (slice.done || reachedYearCutoffByTab[tk]));
                const computedNextStart = Number(slice.nextStart || (Number(slice.start || 1) + Number(slice.processedCount || 0)));
                if (slice.boundaryBacktrack || slice.headCatchup || computedNextStart > Number(prevTc?.nextStart || 1) || (nextDone && prevTc?.done !== true)) {
                  cursorAdvanced = true;
                }
                nextChCursor[tk] = {
                  nextStart: computedNextStart,
                  done: nextDone,
                  firstEntryId: nextFirstEntryId,
                  headIds: nextHeadIds,
                  cumulativeShift: Number(slice.cumulativeShift ?? prevTc?.cumulativeShift ?? 0),
                  lastSliceHash: sliceHash,
                  lastRawSliceHash: rawSliceHash,
                  seenSliceHashes: [...new Set([...seenSliceHashes, sliceHash].filter(Boolean))],
                  seenRawSliceHashes: [...new Set([...seenRawSliceHashes, rawSliceHash].filter(Boolean))],
                  anchorIds: nextAnchorIds,
                  updatedAt: new Date(nowMs).toISOString(),
                };
              } else {
                nextChCursor[tk] = {
                  nextStart: Number(slice.rawStart || slice.start || prevTc?.nextStart || 1),
                  done: false,
                  firstEntryId: nextFirstEntryId,
                  headIds: nextHeadIds,
                  cumulativeShift: Number(prevTc?.cumulativeShift ?? 0),
                  lastSliceHash: prevTc?.lastSliceHash || '',
                  lastRawSliceHash: prevTc?.lastRawSliceHash || '',
                  seenSliceHashes,
                  seenRawSliceHashes,
                  anchorIds: Array.isArray(prevTc?.anchorIds) ? prevTc.anchorIds : [],
                  updatedAt: new Date(nowMs).toISOString(),
                };
              }
            }
            fastCursor.channels[chId] = nextChCursor;
            for (const tk of requiredTabs) {
              const tc = tabCounts[tk];
              const isTrunc = (tabRes.truncatedTabs || []).includes(tk);
              const slice = rawSlices?.[tk] || null;
              const tabErrored = (tabRes.tabErrors || []).some((e) => e?.tab === tk);
              const tabAborted = !slice && (tabRes.tabErrors || []).length > 0;
              let stopReason;
              if (youtubeSyncDetail.providerBlocked) stopReason = 'provider_blocked';
              else if (slice?.skippedDone) stopReason = 'exhausted';
              else if (tabErrored || tabAborted) stopReason = 'http_error';
              else if (chStagnantListing) stopReason = 'listing_pagination_stalled';
              else if (isTrunc && (slice?.boundaryBacktrack || slice?.headCatchup)) stopReason = 'page_cap_truncated';
              else if (reachedYearCutoffByTab[tk]) stopReason = 'cutoff_reached';
              else if (isTrunc) stopReason = 'page_cap_truncated';
              else if (slice?.missingTab) stopReason = 'playlist_404';
              else stopReason = 'end_of_playlist';
              keylessPlaylists.push({
                channelId: chId,
                tab: tk,
                listedCount: tc.listed,
                savedCount: tc.saved,
                outOfWindowCount: tc.outOfWindow,
                tailSkippedCount: tc.tailSkipped,
                unavailableCount: tc.unavailable,
                excludedShortsCount: tc.shortsExcluded,
                ...(slice?.skippedDone ? { skippedAlreadyDone: true } : {}),
                stopReason,
                ...(nextChCursor[tk] ? { nextStart: nextChCursor[tk].nextStart, cursorDone: Boolean(nextChCursor[tk].done) } : {}),
              });
            }
            if (youtubeSyncDetail.providerBlocked) break;
            const unresolvedTruncated = (tabRes.truncatedTabs || []).filter((tName) => (
              Boolean(rawSlices?.[tName]?.boundaryBacktrack || rawSlices?.[tName]?.headCatchup)
              || !reachedYearCutoffByTab[tName]
            ));
            if (unresolvedTruncated.length > 0) hadTruncatedTabs = true;
          }

          // Low-speed targeted detail retry for unresolved IDs from earlier batches without re-scanning playlists.
          if (options.skipWatchEnrich !== true && !youtubeSyncDetail.providerBlocked) {
            const pendingList = Object.values(fastCursor.pendingDetails || {})
              .filter((p) => p?.videoId && !visitedInTabsThisBatch.has(p.videoId));
            const maxDetailRetries = Math.max(1, Math.min(Number(options.maxDetailRetriesPerBatch || 50), batchWindowLimit));
            const retryDelayMs = Number.isFinite(options.enrichDelayMs)
              ? (options.enrichDelayMs === 0 ? 0 : Math.max(options.enrichDelayMs, 350))
              : 500;
            for (const pItem of pendingList.slice(0, maxDetailRetries)) {
              const exRow = existingYtMap.get(pItem.videoId);
              let exMeta = {};
              try { exMeta = JSON.parse(exRow?.metadata_json || '{}'); } catch { exMeta = {}; }
              if (exRow?.playback_status === 'withdrawn' || exMeta.withdrawn === true) {
                delete fastCursor.pendingDetails[pItem.videoId];
                keylessDetailMissingSet.delete(pItem.videoId);
                resolvedPendingDetailsCount += 1;
                skippedWithdrawn += 1;
                continue;
              }
              if (exRow && exMeta.durationSeconds != null && exMeta.publishedAt && !exMeta.isApproximate && !exMeta.watchEnrichPending) {
                delete fastCursor.pendingDetails[pItem.videoId];
                keylessDetailMissingSet.delete(pItem.videoId);
                resolvedPendingDetailsCount += 1;
                continue;
              }
              const detail = await enrichYoutubeVideoPublicMetadata(pItem.videoId, {
                fetchFn,
                binaryPath,
                execFileFn: options.execFileFn,
                delayMs: retryDelayMs,
              });
              youtubeSyncDetail.enrichedCount += 1;
              detailRetriedCount += 1;
              if (detail?.providerBlocked) {
                youtubeSyncDetail.providerBlocked = true;
                youtubeSyncDetail.limited = true;
                youtubeSyncDetail.partial = true;
                youtubeSyncDetail.partialReason = youtubeSyncDetail.partialReason || 'provider_blocked';
                const blockAt = fetchFn === globalThis.fetch ? Date.now() : nowMs;
                youtubeSyncDetail.blockedUntilMs = await youtubePauseUntil(
                  paths.stateDir,
                  blockAt,
                  true,
                  options.youtubeCacheDir ?? youtubeUserCache(),
                );
                break;
              }
              if (detail?.unavailable) {
                const bucket = detail.availabilityCategory || (detail.reason === 'live_or_upcoming' ? 'live_or_upcoming' : 'other_restricted');
                setKeylessAvailability(pItem.videoId, bucket);
                nonPublicMetaMap.set(pItem.videoId, {
                  channelId: String(pItem.channelId || ''),
                  fromStreamsTab: Boolean(pItem.fromStreamsTab),
                  fromShortsTab: Boolean(pItem.fromShortsTab),
                });
                if (bucket === 'live_or_upcoming') keylessLiveUpcomingSet.add(pItem.videoId);
                else keylessNonPublicSet.add(pItem.videoId);
                delete fastCursor.pendingDetails[pItem.videoId];
                keylessDetailMissingSet.delete(pItem.videoId);
                if (isStage1PlaceholderRow(exRow, exMeta)) stalePlaceholderIdsToDelete.add(pItem.videoId);
                resolvedPendingDetailsCount += 1;
                continue;
              }
              const mergedRetry = {
                platform: 'youtube',
                videoId: pItem.videoId,
                channelId: String(detail.channelId || pItem.channelId || exMeta.channelId || ''),
                title: detail.title || exMeta.title || pItem.title || pItem.videoId,
                description: detail.description ?? exMeta.description ?? '',
                url: pItem.url || exMeta.url || `https://www.youtube.com/watch?v=${pItem.videoId}`,
                publishedAt: detail.publishedAt || '',
                actualStartTime: detail.actualStartTime || '',
                actualEndTime: detail.actualEndTime || '',
                durationSeconds: detail.durationSeconds ?? null,
                thumbnailUrl: detail.thumbnailUrl || exMeta.thumbnailUrl || `https://i.ytimg.com/vi/${pItem.videoId}/hqdefault.jpg`,
                playbackStatus: detail.playbackStatus || 'playable',
                sourceId: 'ytdlp_backfill',
                statsCheckedAt: new Date(nowMs).toISOString(),
                ...(detail.viewCount != null ? {
                  metrics: {
                    viewCount: detail.viewCount,
                    ...(Number(detail.viewCount) === 0 ? { zeroConfirmed: true } : {}),
                    likeCount: detail.likeCount ?? null,
                    commentCount: detail.commentCount ?? null,
                    sourceId: detail.sourceId || 'public_watch',
                  },
                } : {}),
              };
              const hasConfirmedDetails = Boolean(mergedRetry.durationSeconds != null && mergedRetry.publishedAt);
              if (hasConfirmedDetails) {
                const evaluatedRetry = evaluateKeylessPlayableCandidate({
                  videoId: pItem.videoId,
                  detail: { ...detail, ...mergedRetry },
                  sourceMeta: {
                    channelId: String(pItem.channelId || exMeta.channelId || ''),
                    url: mergedRetry.url,
                    fromStreamsTab: pItem.fromStreamsTab,
                    fromShortsTab: pItem.fromShortsTab,
                    isShort: pItem.isShort,
                    sourceId: 'ytdlp_backfill',
                  },
                  expectedChannels: expectedChannelsSet,
                  streamer,
                  cutoffMs,
                  includeShorts,
                  existingMeta: exMeta,
                  nowMs,
                });
                if (!evaluatedRetry.accepted) {
                  if (evaluatedRetry.reason === 'out_of_window') {
                    keylessOutOfWindowSet.add(pItem.videoId);
                  } else if (evaluatedRetry.reason === 'short_excluded') {
                    keylessExcludedShortsSet.add(pItem.videoId);
                    youtubeSyncDetail.excludedShortsCount = keylessExcludedShortsSet.size;
                  } else {
                    keylessListedUniqueSet.delete(pItem.videoId);
                  }
                  delete fastCursor.pendingDetails[pItem.videoId];
                  keylessDetailMissingSet.delete(pItem.videoId);
                  if (isStage1PlaceholderRow(exRow, exMeta)) stalePlaceholderIdsToDelete.add(pItem.videoId);
                  resolvedPendingDetailsCount += 1;
                  continue;
                }
                const retrySaved = { ...mergedRetry, ...evaluatedRetry.item };
                fetchedVideos.push(retrySaved);
                checkpointBatch.push(retrySaved);
                if (checkpointBatch.length >= 25) await flushCheckpointBatch(false);
                delete fastCursor.pendingDetails[pItem.videoId];
                keylessDetailMissingSet.delete(pItem.videoId);
                keylessNonPublicSet.delete(pItem.videoId);
                keylessLiveUpcomingSet.delete(pItem.videoId);
                keylessAvailabilityMap.delete(pItem.videoId);
                nonPublicMetaMap.delete(pItem.videoId);
                recheckedNonPublicSet.delete(pItem.videoId);
                newlyEnrichedCount += 1;
                resolvedPendingDetailsCount += 1;
              } else {
                fastCursor.pendingDetails[pItem.videoId] = {
                  ...pItem,
                  failedCount: Number(pItem.failedCount || 0) + 1,
                  lastTriedAtMs: nowMs,
                };
              }
            }
            await flushCheckpointBatch(true);
          }
          for (const remId of Object.keys(fastCursor.pendingDetails || {})) {
            keylessDetailMissingSet.add(remId);
          }
          const allChannelsListingDone = Boolean(
            ytChannels.length > 0
            && ytChannels.every((cid) => {
              const cc = fastCursor.channels[cid];
              return cc && requiredTabs.every((tk) => cc[tk]?.done === true);
            }),
          );
          const isInstantPreviewComplete = Boolean(
            options.skipWatchEnrich === true
            && allChannelsListingDone
            && tabsSucceeded > 0
            && !hadTabErrors
            && !hadTruncatedTabs
            && !youtubeSyncDetail.providerBlocked
            && !stagnantListing,
          );
          if (isInstantPreviewComplete) {
            youtubeSyncDetail.instantPreviewDone = true;
            // Reset cursor once Stage 1 preview finishes so the enrich pass traverses from item 1.
            fastCursor.channels = {};
            fastCursor.pendingDetails = {};
            fastCursor.previewCompletedAt = new Date(nowMs).toISOString();
          } else if (Boolean(fastCursor.previewCompletedAt)) {
            youtubeSyncDetail.instantPreviewDone = true;
          }
          const listingExhausted = Boolean(
            allChannelsListingDone
            && tabsSucceeded > 0
            && !hadTabErrors
            && !hadTruncatedTabs
            && !youtubeSyncDetail.providerBlocked
            && !stagnantListing,
          );
          if (listingExhausted && options.skipWatchEnrich !== true && !fastCursor.listingCompletedAt) {
            fastCursor.listingCompletedAt = new Date(nowMs).toISOString();
          }
          const fetchedIdSet = new Set(fetchedVideos.map((v) => v?.videoId).filter(Boolean));
          let hasRemainingNonPublicRechecks = false;
          if (
            listingExhausted
            && priorNonPublicIds.size > 0
            && options.skipWatchEnrich !== true
            && !youtubeSyncDetail.providerBlocked
          ) {
            const eligibleRecheckIds = [...priorNonPublicIds]
              .filter((vid) => !currentExcludedIds.has(vid) && !fetchedIdSet.has(vid) && !recheckedNonPublicSet.has(vid));
            const maxNonPublicRechecks = Math.max(1, Math.min(25, Number(options.maxNonPublicRechecksPerPass || 25)));
            const recheckIds = eligibleRecheckIds.slice(0, maxNonPublicRechecks);
            if (eligibleRecheckIds.length > recheckIds.length) {
              hasRemainingNonPublicRechecks = true;
            }
            for (const vid of recheckIds) {
              const detail = await enrichYoutubeVideoPublicMetadata(vid, {
                fetchFn,
                binaryPath,
                execFileFn: options.execFileFn,
                delayMs: options.enrichDelayMs ?? 150,
              });
              youtubeSyncDetail.enrichedCount += 1;
              if (detail?.providerBlocked) {
                hasRemainingNonPublicRechecks = true;
                youtubeSyncDetail.providerBlocked = true;
                youtubeSyncDetail.limited = true;
                youtubeSyncDetail.partial = true;
                youtubeSyncDetail.partialReason = 'provider_blocked';
                youtubeSyncDetail.blockedUntilMs = await youtubePauseUntil(
                  paths.stateDir,
                  fetchFn === globalThis.fetch ? Date.now() : nowMs,
                  true,
                  options.youtubeCacheDir ?? youtubeUserCache(),
                );
                break;
              }
              if (detail?.unavailable) {
                const bucket = detail.availabilityCategory || (detail.reason === 'live_or_upcoming' ? 'live_or_upcoming' : 'other_restricted');
                setKeylessAvailability(vid, bucket);
                if (bucket === 'live_or_upcoming') {
                  keylessLiveUpcomingSet.add(vid);
                  keylessNonPublicSet.delete(vid);
                } else {
                  keylessNonPublicSet.add(vid);
                  keylessLiveUpcomingSet.delete(vid);
                }
                recheckedNonPublicSet.add(vid);
                continue;
              }
              if (!detail?.publishedAt || detail?.durationSeconds == null) {
                const candidateMeta = nonPublicMetaMap.get(vid) || {};
                keylessDetailMissingSet.add(vid);
                fastCursor.pendingDetails[vid] = {
                  videoId: vid,
                  channelId: String(detail?.channelId || candidateMeta.channelId || ''),
                  title: String(detail?.title || vid),
                  url: `https://www.youtube.com/watch?v=${vid}`,
                  fromStreamsTab: Boolean(candidateMeta.fromStreamsTab),
                  fromShortsTab: Boolean(candidateMeta.fromShortsTab),
                  isShort: false,
                };
                keylessNonPublicSet.delete(vid);
                keylessLiveUpcomingSet.delete(vid);
                keylessAvailabilityMap.delete(vid);
                recheckedNonPublicSet.add(vid);
                continue;
              }
              const candidateMeta = nonPublicMetaMap.get(vid) || null;
              const exRow = existingYtMap.get(vid);
              let exMeta = {};
              try { exMeta = JSON.parse(exRow?.metadata_json || '{}'); } catch { exMeta = {}; }
              const evaluated = evaluateKeylessPlayableCandidate({
                videoId: vid,
                detail,
                sourceMeta: candidateMeta,
                expectedChannels: expectedChannelsSet,
                streamer,
                cutoffMs,
                includeShorts,
                existingMeta: exMeta,
                nowMs,
              });
              keylessNonPublicSet.delete(vid);
              keylessLiveUpcomingSet.delete(vid);
              keylessAvailabilityMap.delete(vid);
              nonPublicMetaMap.delete(vid);
              recheckedNonPublicSet.add(vid);
              if (!evaluated.accepted) {
                if (evaluated.reason === 'out_of_window') {
                  keylessOutOfWindowSet.add(vid);
                } else if (evaluated.reason === 'short_excluded') {
                  keylessExcludedShortsSet.add(vid);
                } else {
                  keylessListedUniqueSet.delete(vid);
                }
                if (isStage1PlaceholderRow(exRow, exMeta)) stalePlaceholderIdsToDelete.add(vid);
                continue;
              }
              fetchedVideos.push(evaluated.item);
              fetchedIdSet.add(vid);
              newlyEnrichedCount += 1;
            }
          }
          // Keep exclusion sets strictly disjoint from confirmed/classified videos.
          for (const resolvedId of [...fetchedIdSet, ...keylessOutOfWindowSet, ...keylessExcludedShortsSet]) {
            keylessNonPublicSet.delete(resolvedId);
            keylessLiveUpcomingSet.delete(resolvedId);
            keylessAvailabilityMap.delete(resolvedId);
            nonPublicMetaMap.delete(resolvedId);
          }
          const availabilityBreakdown = {
            private: 0,
            deleted: 0,
            members_only: 0,
            login_required: 0,
            unlisted: 0,
            other_restricted: 0,
            live_or_upcoming: 0,
            unconfirmed: keylessDetailMissingSet.size,
            out_of_window: keylessOutOfWindowSet.size,
            tail_skipped: keylessTailSkippedSet.size,
          };
          for (const bucket of keylessAvailabilityMap.values()) {
            if (Object.hasOwn(availabilityBreakdown, bucket)) {
              availabilityBreakdown[bucket] += 1;
            } else {
              availabilityBreakdown.other_restricted += 1;
            }
          }
          youtubeSyncDetail.listedUniqueCount = keylessListedUniqueSet.size;
          youtubeSyncDetail.detailMissingIds = [...keylessDetailMissingSet];
          youtubeSyncDetail.outOfWindowIds = [...keylessOutOfWindowSet];
          youtubeSyncDetail.filteredNonPublicIds = [...keylessNonPublicSet];
          youtubeSyncDetail.filteredLiveUpcomingIds = [...keylessLiveUpcomingSet];
          youtubeSyncDetail.availabilityBreakdown = availabilityBreakdown;
          youtubeSyncDetail.excludedShortsCount = keylessExcludedShortsSet.size;
          youtubeSyncDetail.tailSkippedAfterCutoffCount = keylessTailSkippedSet.size;
          youtubeSyncDetail.playlists = keylessPlaylists;
          youtubeSyncDetail.pendingDetails = Math.max(Number(youtubeSyncDetail.pendingDetails || 0), keylessDetailMissingSet.size);
          youtubeSyncDetail.newlyDiscoveredCount = newlyDiscoveredCount;
          youtubeSyncDetail.newlyEnrichedCount = newlyEnrichedCount;
          youtubeSyncDetail.detailRetriedCount = detailRetriedCount;
          youtubeSyncDetail.resolvedPendingDetailsCount = resolvedPendingDetailsCount;
          youtubeSyncDetail.cursorAdvanced = cursorAdvanced;
          youtubeSyncDetail.stagnantListing = stagnantListing;
          youtubeSyncDetail.watchEnrichPending = watchEnrichPendingSet.size;
          const detailsExhausted = Boolean(
            listingExhausted
            && !youtubeSyncDetail.providerBlocked
            && !hasRemainingNonPublicRechecks
            && options.skipWatchEnrich !== true
            && keylessDetailMissingSet.size === 0,
          );
          youtubeSyncDetail.listingExhausted = Boolean(listingExhausted || isInstantPreviewComplete);
          youtubeSyncDetail.detailsExhausted = detailsExhausted;
          youtubeSyncDetail.madeProgress = Boolean(
            !stagnantListing
            && (newlyDiscoveredCount > 0 || newlyEnrichedCount > 0 || resolvedPendingDetailsCount > 0 || cursorAdvanced || (isInstantPreviewComplete && fetchedVideos.length > 0)),
          );
          const nonPublicRecord = {};
          for (const nid of keylessNonPublicSet) {
            nonPublicRecord[nid] = keylessAvailabilityMap.get(nid) || 'other_restricted';
          }
          fastCursor.cumulativeStats = {
            listedIds: [...keylessListedUniqueSet],
            nonPublicById: nonPublicRecord,
            nonPublicMetaById: Object.fromEntries(nonPublicMetaMap),
            recheckedNonPublicIds: [...recheckedNonPublicSet],
            liveUpcomingIds: [...keylessLiveUpcomingSet],
            outOfWindowIds: [...keylessOutOfWindowSet],
            excludedShortsIds: [...keylessExcludedShortsSet],
            tailSkippedIds: [...keylessTailSkippedSet],
          };
          if (detailsExhausted) {
            ytBackfillSucceeded = true;
            youtubeSyncDetail.exhausted = true;
            youtubeSyncDetail.collected = fetchedVideos.length;
            pendingFastCursorCompleted = true;
          } else if (tabsSucceeded > 0 || fetchedVideos.length > 0 || detailRetriedCount > 0 || resolvedPendingDetailsCount > 0 || hadTabErrors || hadTruncatedTabs || youtubeSyncDetail.providerBlocked || stagnantListing || keylessDetailMissingSet.size > 0 || hasRemainingNonPublicRechecks || options.skipWatchEnrich === true) {
            youtubeSyncDetail.partial = true;
            youtubeSyncDetail.exhausted = false;
            if (options.skipWatchEnrich === true) youtubeSyncDetail.skippedWatchEnrich = true;
            if (stagnantListing) {
              youtubeSyncDetail.partialReason = 'listing_pagination_stalled';
              youtubeSyncDetail.stopReason = 'listing_pagination_stalled';
            } else if (!youtubeSyncDetail.partialReason) {
              youtubeSyncDetail.partialReason = youtubeSyncDetail.providerBlocked
                ? 'provider_blocked'
                : (hadTruncatedTabs
                    ? 'truncated_tabs'
                    : (hadTabErrors
                        ? 'tab_errors'
                        : (options.skipWatchEnrich === true
                            ? 'watch_enrich_pending'
                            : (hasRemainingNonPublicRechecks
                                ? 'non_public_recheck_pending'
                                : (keylessDetailMissingSet.size > 0 ? 'detail_missing_ids' : 'partial_collection')))));
            }
            youtubeSyncDetail.collected = fetchedVideos.length;
          }
          if (
            listingExhausted
            && missingStatsIds.length > 0
            && options.skipWatchEnrich !== true
            && options.statsWatchFallback !== false
            && !youtubeSyncDetail.providerBlocked
          ) {
            const haveObsSet = new Set(
              fetchedVideos
                .filter((v) => v?.metrics && Number.isFinite(Number(v.metrics.viewCount)) && Number(v.metrics.viewCount) >= 0)
                .map((v) => v.videoId),
            );
            const residualFullStatsMissing = missingStatsIds.filter((vid) => {
              if (haveObsSet.has(vid) || keylessDetailMissingSet.has(vid)) return false;
              const info = missingStatsMetaById.get(vid);
              const m = info?.meta || {};
              return Boolean(m.durationSeconds != null && m.publishedAt && !m.isApproximate && !m.watchEnrichPending);
            });
            const maxStatsRepair = Math.max(1, Math.min(25, Number(options.statsWatchRepairMaxItems || 25)));
            for (const vid of residualFullStatsMissing.slice(0, maxStatsRepair)) {
              const info = missingStatsMetaById.get(vid);
              const detail = await enrichYoutubeVideoPublicMetadata(vid, {
                fetchFn,
                binaryPath,
                execFileFn: options.execFileFn,
                delayMs: options.enrichDelayMs ?? 150,
              });
              youtubeSyncDetail.enrichedCount += 1;
              if (detail?.providerBlocked) {
                youtubeSyncDetail.providerBlocked = true;
                youtubeSyncDetail.limited = true;
                youtubeSyncDetail.blockedUntilMs = await youtubePauseUntil(
                  paths.stateDir,
                  fetchFn === globalThis.fetch ? Date.now() : nowMs,
                  true,
                  options.youtubeCacheDir ?? youtubeUserCache(),
                );
                break;
              }
              if (detail?.unavailable) continue;
              const vc = detail?.viewCount;
              const zeroOrValid = vc !== null && vc !== undefined && Number.isFinite(Number(vc)) && Number(vc) >= 0;
              fetchedVideos.push({
                platform: 'youtube',
                videoId: vid,
                channelId: String(info?.meta?.channelId || info?.row?.channel_id || ''),
                observationOnly: true,
                sourceId: detail?.sourceId || 'public_watch',
                ...(zeroOrValid ? {
                  metrics: {
                    viewCount: Math.round(Number(vc)),
                    ...(Number(vc) === 0 ? { zeroConfirmed: true } : {}),
                    likeCount: detail?.likeCount ?? null,
                    commentCount: detail?.commentCount ?? null,
                  },
                } : {}),
                statsCheckedAt: new Date(nowMs).toISOString(),
              });
            }
          }
          fastCursor.updatedAt = new Date(nowMs).toISOString();
          pendingFastCursor = fastCursor;
          keylessAuditSets = {
            listedIds: new Set(keylessListedUniqueSet),
            outOfWindowIds: new Set(keylessOutOfWindowSet),
            excludedShortsIds: new Set(keylessExcludedShortsSet),
            nonPublicIds: new Set(keylessNonPublicSet),
            liveUpcomingIds: new Set(keylessLiveUpcomingSet),
            tailSkippedIds: new Set(keylessTailSkippedSet),
            detailMissingIds: new Set(keylessDetailMissingSet),
          };
          if (fetchedVideos.length === 0 && !youtubeSyncDetail.providerBlocked && tabsSucceeded === 0) {
            const rssFb = await collectRssPublicFallback({
              ytChannels,
              vodChannelId: streamer.youtubeVodChannelId || '',
              includeShorts,
              existingYtMap,
              fetchFn,
              collectorProvider,
            });
            skippedWithdrawn += rssFb.skippedWithdrawn;
            if (rssFb.items.length > 0) {
              fetchedVideos.push(...rssFb.items);
              youtubeSyncDetail.collectionTier = 'rss_public';
              youtubeSyncDetail.rssFallbackUsed = true;
              youtubeSyncDetail.feedOnly = true;
              youtubeSyncDetail.collected = fetchedVideos.length;
              tierAttempts.push({ tier: 'rss_public', status: 'succeeded', count: rssFb.items.length });
            } else {
              tierAttempts.push({ tier: 'rss_public', status: 'empty', count: 0 });
            }
          }
        } else {
          // Incremental mode: lightweight Atom RSS first, fallback to limited tab scan only if RSS fails.
          const candidateItems = [];
          let rssFailed = false;
          for (const chId of ytChannels) {
            try {
              const feedUrl = collectorProvider.buildRssFeedUrl(chId);
              const res = await fetchFn(feedUrl, {
                headers: { 'Accept-Language': 'ko-KR,ko;q=0.9', 'User-Agent': 'CVA-Dayline/1.0' },
                signal: AbortSignal.timeout(15_000),
              });
              if (!res.ok) throw new Error(`RSS_HTTP_${res.status}`);
              const xml = await res.text();
              const items = parseYoutubeAtomFeed(xml, chId);
              for (const item of items) {
                if (chId === streamer.youtubeVodChannelId) item.videoKind = 'youtube_full_replay';
                candidateItems.push(item);
              }
            } catch {
              rssFailed = true;
            }
          }

          if (rssFailed) youtubeSyncDetail.rssFailed = true;
          if (rssFailed && options.ytdlpBackfill !== false) {
            youtubeSyncDetail.rssFallbackUsed = true;
            ytdlpBootstrapResult = await ensureYtDlpBinary(workspaceDir, {
              provider: validatedMode,
              fetch: fetchFn,
              execFileFn: options.execFileFn,
              skipPathLookup: options.skipPathLookup,
              nowMs,
            });
            binaryPath = ytdlpBootstrapResult.binaryPath;
            for (const chId of ytChannels) {
              const tabRes = await scanYoutubeChannelTabsKeyless({
                binaryPath,
                channelId: chId,
                cutoffMs,
                includeShorts,
                maxPlaylistItems: 20,
                execFileFn: options.execFileFn,
              });
              for (const entry of tabRes.entries) {
                const entryIsShort = Boolean(entry.isShort || entry.fromShortsTab || /\/shorts\//i.test(String(entry.url || '')));
                candidateItems.push({
                  ...entry,
                  platform: 'youtube',
                  url: entryIsShort
                    ? `https://www.youtube.com/shorts/${entry.videoId}`
                    : `https://www.youtube.com/watch?v=${entry.videoId}`,
                  isShort: entryIsShort,
                  videoKind: chId === streamer.youtubeVodChannelId
                    ? 'youtube_full_replay'
                    : (entryIsShort ? 'youtube_short' : 'youtube_edit'),
                  playbackStatus: 'playable',
                  sourceId: 'ytdlp_rss_fallback',
                });
              }
            }
          }

          for (const item of candidateItems) {
            const exRow = existingYtMap.get(item.videoId);
            let exMeta = {};
            try { exMeta = JSON.parse(exRow?.metadata_json || '{}'); } catch { exMeta = {}; }
            if (exRow?.playback_status === 'withdrawn' || exMeta.withdrawn === true) {
              skippedWithdrawn += 1;
              continue;
            }

            const isNewOrMissingMeta = !exRow || exMeta.durationSeconds == null;
            if (isNewOrMissingMeta && options.skipWatchEnrich !== true && options.ytdlpBackfill !== false) {
              const detail = await enrichYoutubeVideoPublicMetadata(item.videoId, {
                fetchFn,
                binaryPath,
                execFileFn: options.execFileFn,
                delayMs: options.enrichDelayMs ?? 150,
              });
              youtubeSyncDetail.enrichedCount += 1;
              if (detail?.unavailable) continue;
              item.title = detail.title || item.title;
              item.description = detail.description ?? '';
              item.publishedAt = detail.publishedAt || item.publishedAt;
              item.actualStartTime = detail.actualStartTime || '';
              item.actualEndTime = detail.actualEndTime || '';
              item.durationSeconds = detail.durationSeconds ?? null;
              item.thumbnailUrl = detail.thumbnailUrl || item.thumbnailUrl;
              item.statsCheckedAt = new Date(nowMs).toISOString();
              if (detail.viewCount != null) {
                item.metrics = {
                  viewCount: detail.viewCount,
                  ...(Number(detail.viewCount) === 0 ? { zeroConfirmed: true } : {}),
                  likeCount: detail.likeCount ?? null,
                  commentCount: detail.commentCount ?? null,
                  sourceId: detail.sourceId || 'public_watch',
                };
              }
              item.isShort = isYoutubeShort({
                url: item.url,
                title: item.title,
                description: item.description,
                durationSeconds: item.durationSeconds,
                actualStartTime: item.actualStartTime,
                fromShortsTab: item.fromShortsTab,
                isShort: item.isShort,
              });
              if (item.isShort && !/\/shorts\//i.test(String(item.url || ''))) {
                item.url = `https://www.youtube.com/shorts/${item.videoId}`;
              }
              item.videoKind = classifyYoutubeKind({
                title: item.title,
                description: item.description,
                url: item.url,
                channelId: item.channelId,
                vodChannelId: streamer.youtubeVodChannelId || '',
                durationSeconds: item.durationSeconds,
                actualStartTime: item.actualStartTime,
                fromShortsTab: item.fromShortsTab,
                isShort: item.isShort,
              });
              const titlePreserved = /[가-힣]/.test(String(exMeta?.title || '')) && detail.title && !/[가-힣]/.test(String(detail.title));
              item.searchText = [titlePreserved ? exMeta.title : item.title, item.description].filter(Boolean).join('\n');
            }
            if ((item.isShort || item.videoKind === 'youtube_short') && !includeShorts) {
              youtubeSyncDetail.excludedShortsCount = (youtubeSyncDetail.excludedShortsCount || 0) + 1;
              continue;
            }
            if (item.durationSeconds == null || !item.publishedAt || item.isApproximate) {
              keylessDetailMissingSet.add(item.videoId);
            }
            const alreadyConfirmedRss = Boolean(exRow && exMeta.durationSeconds != null && exMeta.publishedAt && !exMeta.isApproximate);
            if (alreadyConfirmedRss && item.metrics) {
              fetchedVideos.push({
                platform: 'youtube',
                videoId: item.videoId,
                channelId: String(item.channelId || exMeta.channelId || ''),
                observationOnly: true,
                sourceId: item.sourceId || 'rss_public',
                metrics: item.metrics,
              });
            } else if (!alreadyConfirmedRss) {
              fetchedVideos.push(item);
            }
          }
          if (candidateItems.length > 0 || rssFailed) {
            youtubeSyncDetail.listedUniqueCount = new Set(candidateItems.map((i) => i.videoId).filter(Boolean)).size;
            youtubeSyncDetail.detailMissingIds = [...keylessDetailMissingSet];
            youtubeSyncDetail.pendingDetails = Math.max(Number(youtubeSyncDetail.pendingDetails || 0), keylessDetailMissingSet.size);
            youtubeSyncDetail.feedOnly = !youtubeSyncDetail.rssFallbackUsed;
          }

          // Incremental stats-repair pass: if existing in-window playable videos lack active view counts,
          // run a flat-playlist observation harvest (0 watch calls) and bounded low-speed fallback without touching links.
          const rssCapturedIds = new Set(
            fetchedVideos.filter((v) => v?.metrics && Number.isFinite(Number(v.metrics.viewCount))).map((v) => v.videoId),
          );
          const remainingMissingStatsIds = missingStatsIds.filter((vid) => !rssCapturedIds.has(vid));
          if (remainingMissingStatsIds.length > 0 && options.ytdlpBackfill !== false && !useLightRssOnly) {
            if (!binaryPath && typeof options.scanYoutube !== 'function') {
              ytdlpBootstrapResult = await ensureYtDlpBinary(workspaceDir, {
                provider: validatedMode,
                fetch: fetchFn,
                execFileFn: options.execFileFn,
                skipPathLookup: options.skipPathLookup,
                allowDownload: options.noToolDownloads !== true,
                nowMs,
              });
              binaryPath = ytdlpBootstrapResult.binaryPath;
            }
            const missingStatsSet = new Set(remainingMissingStatsIds);
            const statsRepairedSet = new Set(rssCapturedIds);
            const repairScanLimit = Math.max(800, Number(options.maxPlaylistItems || 800));
            for (const chId of ytChannels) {
              const tabRes = typeof options.scanYoutube === 'function'
                ? await options.scanYoutube({
                    channelId: chId,
                    cutoffMs,
                    annualScan: true,
                    includeShorts,
                    maxPlaylistItems: repairScanLimit,
                    tabCursors: null,
                    statsBackfillOnly: true,
                  })
                : await scanYoutubeChannelTabsKeyless({
                    binaryPath,
                    channelId: chId,
                    cutoffMs,
                    annualScan: true,
                    includeShorts,
                    maxPlaylistItems: repairScanLimit,
                    progressiveSlice: false,
                    execFileFn: options.execFileFn,
                  });
              const listingBlocked = (tabRes.tabErrors || []).some((e) => Boolean(e?.stopReason));
              for (const entry of tabRes.entries || []) {
                if (!entry?.videoId || !missingStatsSet.has(entry.videoId)) continue;
                const info = missingStatsMetaById.get(entry.videoId);
                const resolvedChId = String(info?.meta?.channelId || info?.row?.channel_id || entry.channelId || chId);
                const vc = entry.viewCount ?? entry.metrics?.viewCount ?? null;
                if (vc !== null && vc !== undefined && Number.isFinite(Number(vc)) && Number(vc) >= 0) {
                  fetchedVideos.push({
                    platform: 'youtube',
                    videoId: entry.videoId,
                    channelId: resolvedChId,
                    observationOnly: true,
                    sourceId: String(entry.metrics?.sourceId || entry.sourceId || 'ytdlp_backfill'),
                    ...(entry.metrics?.observedAt || entry.observedAt
                      ? { observedAt: String(entry.metrics?.observedAt || entry.observedAt) }
                      : {}),
                    metrics: {
                      viewCount: Math.round(Number(vc)),
                      ...(Number(vc) === 0 ? { zeroConfirmed: true } : {}),
                      ...(entry.metrics?.likeCount != null ? { likeCount: entry.metrics.likeCount } : {}),
                      ...(entry.metrics?.commentCount != null ? { commentCount: entry.metrics.commentCount } : {}),
                      ...(entry.metrics?.observedAt || entry.observedAt
                        ? { observedAt: String(entry.metrics?.observedAt || entry.observedAt) }
                        : {}),
                      ...(entry.metrics?.sourceId || entry.sourceId
                        ? { sourceId: String(entry.metrics?.sourceId || entry.sourceId) }
                        : {}),
                    },
                    ...(Number(vc) === 0 ? { statsCheckedAt: new Date(nowMs).toISOString() } : {}),
                  });
                  statsRepairedSet.add(entry.videoId);
                }
              }
              if (listingBlocked) {
                youtubeSyncDetail.providerBlocked = true;
                youtubeSyncDetail.limited = true;
                youtubeSyncDetail.blockedUntilMs = await youtubePauseUntil(
                  paths.stateDir,
                  fetchFn === globalThis.fetch ? Date.now() : nowMs,
                  true,
                  options.youtubeCacheDir ?? youtubeUserCache(),
                );
                break;
              }
            }
            const residualMissing = remainingMissingStatsIds.filter((vid) => !statsRepairedSet.has(vid));
            if (residualMissing.length > 0 && options.skipWatchEnrich !== true && options.statsWatchFallback !== false && !youtubeSyncDetail.providerBlocked) {
              const watchBudget = Math.max(0, Number.isFinite(Number(options.maxStatsRepairPerBatch)) ? Number(options.maxStatsRepairPerBatch) : 25);
              for (const vid of residualMissing.slice(0, watchBudget)) {
                const info = missingStatsMetaById.get(vid);
                const resolvedChId = String(info?.meta?.channelId || info?.row?.channel_id || streamer.youtubeChannelId || '');
                const detail = await enrichYoutubeVideoPublicMetadata(vid, {
                  fetchFn,
                  binaryPath,
                  execFileFn: options.execFileFn,
                  delayMs: options.enrichDelayMs ?? 150,
                });
                youtubeSyncDetail.enrichedCount += 1;
                if (detail?.providerBlocked) {
                  youtubeSyncDetail.providerBlocked = true;
                  youtubeSyncDetail.limited = true;
                  youtubeSyncDetail.blockedUntilMs = await youtubePauseUntil(
                    paths.stateDir,
                    fetchFn === globalThis.fetch ? Date.now() : nowMs,
                    true,
                    options.youtubeCacheDir ?? youtubeUserCache(),
                  );
                  break;
                }
                if (detail?.unavailable) continue;
                const vc = detail?.viewCount;
                const zeroOrValid = vc !== null && vc !== undefined && Number.isFinite(Number(vc)) && Number(vc) >= 0;
                fetchedVideos.push({
                  platform: 'youtube',
                  videoId: vid,
                  channelId: resolvedChId,
                  observationOnly: true,
                  sourceId: detail?.sourceId || 'public_watch',
                  ...(zeroOrValid ? {
                    metrics: {
                      viewCount: Math.round(Number(vc)),
                      ...(Number(vc) === 0 ? { zeroConfirmed: true } : {}),
                      likeCount: detail?.likeCount ?? null,
                      commentCount: detail?.commentCount ?? null,
                    },
                  } : {}),
                  statsCheckedAt: new Date(nowMs).toISOString(),
                });
                if (zeroOrValid) statsRepairedSet.add(vid);
              }
            }
            youtubeSyncDetail.statsBackfilledCount = statsRepairedSet.size;
            youtubeSyncDetail.missingStatsCountAfter = Math.max(0, missingStatsIds.length - statsRepairedSet.size);
          }
        }
      }
    } catch (error) {
      if (Array.isArray(error?.partialItems) && error.partialItems.length) {
        fetchedVideos.push(...error.partialItems);
      }
      if (error?.diagnostics) {
        youtubeSyncDetail = {
          ...youtubeSyncDetail,
          playlists: error.diagnostics.playlists || [],
          detailMissingIds: error.diagnostics.detailMissingIds || [],
          filteredNonPublicIds: error.diagnostics.filteredNonPublicIds || [],
          filteredLiveUpcomingIds: error.diagnostics.filteredLiveUpcomingIds || [],
          outOfWindowIds: error.diagnostics.outOfWindowIds || [],
          partial: true,
          exhausted: false,
        };
      }
      const cls = error?.classification;
      const isQuotaHold = cls?.state === 'quota_hold' || cls?.backoffAction === 'hold_until_reset';
      const isConfigError = cls?.state === 'config_error' || cls?.backoffAction === 'halt_config_required';
      if (isQuotaHold || isConfigError) {
        if (isQuotaHold) {
          activeQuotaBackoffUntilMs = Number(cls.retryAfterMs || (nowMs + 86_400_000));
          quotaHoldMeta = {
            queuedForReset: true,
            reason: cls.reason,
            quotaBackoffUntilMs: activeQuotaBackoffUntilMs,
          };
        }
        fallbackUsed = true;
        fallbackReason = cls.reason || cls.state;
        if (options.requireApiKey === true) {
          for (const pv of fetchedVideos) {
            await upsertVideoSafely(store, pv, nowMs).catch(() => {});
          }
          await store.saveDaemonState({
            provider: validatedMode,
            ytdlp_slow_enrich: validatedYtdlp,
            interval_ms: intervalMs,
            quota_backoff_until_ms: activeQuotaBackoffUntilMs,
            next_due_ms: activeQuotaBackoffUntilMs || (nowMs + intervalMs),
            last_status: isQuotaHold ? 'quota_backoff' : 'config_error',
            last_error: cls.reason,
            youtube_backfill_completed: 0,
          });
          if (isQuotaHold) {
            return {
              ok: false,
              partial: true,
              queuedForReset: true,
              reason: cls.reason,
              quotaBackoffUntilMs: activeQuotaBackoffUntilMs,
              youtube: { ...youtubeSyncDetail, exhausted: false, partial: true, partialReason: cls.reason },
            };
          }
          throw error;
        }
        if (ytChannels.length > 0) {
          tierAttempts.push({ tier: 'youtube_api', status: 'failed', reason: fallbackReason });
          const { results: existingYt } = await store.DB.prepare(
            `SELECT video_id, metadata_json, playback_status FROM dayline_archive_videos WHERE platform = 'youtube'`,
          ).all();
          const existingYtMap = new Map((existingYt || []).map((r) => [String(r.video_id), r]));
          const existingPartialIds = new Set(fetchedVideos.map((v) => String(v?.videoId || '')).filter(Boolean));
          let cascadeTier = 'rss_public';
          let cascadeBlocked = false;
          let cascadeEntries = [];

          if (allowKeylessBackfillFallback) {
            let fbBinaryPath = null;
            if (typeof options.scanYoutube !== 'function') {
              try {
                ytdlpBootstrapResult = await ensureYtDlpBinary(workspaceDir, {
                  provider: 'rss_public',
                  fetch: fetchFn,
                  execFileFn: options.execFileFn,
                  skipPathLookup: options.skipPathLookup,
                  allowDownload: options.noToolDownloads !== true,
                  nowMs,
                });
                fbBinaryPath = ytdlpBootstrapResult.binaryPath;
              } catch (toolErr) {
                tierAttempts.push({
                  tier: 'ytdlp_keyless',
                  status: 'unavailable',
                  reason: redactSecrets(toolErr?.message || 'YTDLP_UNAVAILABLE'),
                });
              }
            }
            if (fbBinaryPath || typeof options.scanYoutube === 'function') {
              for (const chId of ytChannels) {
                const tabRes = typeof options.scanYoutube === 'function'
                  ? await options.scanYoutube({
                      channelId: chId,
                      cutoffMs,
                      annualScan: true,
                      includeShorts,
                      maxPlaylistItems: Number(options.maxPlaylistItems || 800),
                    })
                  : await scanYoutubeChannelTabsKeyless({
                      binaryPath: fbBinaryPath,
                      channelId: chId,
                      cutoffMs,
                      annualScan: true,
                      includeShorts,
                      maxPlaylistItems: Number(options.maxPlaylistItems || 800),
                      execFileFn: options.execFileFn,
                    });
                if ((tabRes.tabErrors || []).some((e) => Boolean(e?.stopReason))) {
                  cascadeBlocked = true;
                  tierAttempts.push({ tier: 'ytdlp_keyless', status: 'blocked', reason: String(tabRes.tabErrors[0]?.stopReason || 'provider_blocked') });
                  break;
                }
                cascadeEntries.push(...(tabRes.entries || []));
              }
              if (cascadeEntries.length > 0) {
                cascadeTier = 'ytdlp_keyless';
                tierAttempts.push({ tier: 'ytdlp_keyless', status: 'succeeded', count: cascadeEntries.length });
              } else if (!cascadeBlocked) {
                tierAttempts.push({ tier: 'ytdlp_keyless', status: 'empty', count: 0 });
              }
            }
            if (!cascadeEntries.length && !cascadeBlocked && options.directScriptBackfill !== false) {
              for (const chId of ytChannels) {
                const directRes = await scanYoutubeChannelTabsDirectHtml({
                  channelId: chId,
                  cutoffMs,
                  annualScan: true,
                  includeShorts,
                  maxPlaylistItems: Number(options.maxPlaylistItems || 800),
                  fetchFn,
                  nowMs,
                });
                if ((directRes.tabErrors || []).some((e) => Boolean(e?.stopReason))) {
                  cascadeBlocked = true;
                  tierAttempts.push({ tier: 'direct_script', status: 'blocked', reason: String(directRes.tabErrors[0]?.stopReason || 'provider_blocked') });
                  break;
                }
                cascadeEntries.push(...(directRes.entries || []));
              }
              if (cascadeEntries.length > 0) {
                cascadeTier = 'direct_script';
                tierAttempts.push({ tier: 'direct_script', status: 'succeeded', count: cascadeEntries.length });
              } else if (!cascadeBlocked) {
                tierAttempts.push({ tier: 'direct_script', status: 'empty', count: 0 });
              }
            }
            if (cascadeEntries.length > 0) {
              for (const entry of cascadeEntries) {
                if (!entry?.videoId || existingPartialIds.has(entry.videoId)) continue;
                const exRow = existingYtMap.get(entry.videoId);
                let exMeta = {};
                try { exMeta = JSON.parse(exRow?.metadata_json || '{}'); } catch { exMeta = {}; }
                if (exRow?.playback_status === 'withdrawn' || exMeta.withdrawn === true) {
                  skippedWithdrawn += 1;
                  continue;
                }
                existingPartialIds.add(entry.videoId);
                const isShort = Boolean(entry.isShort || entry.fromShortsTab || /\/shorts\//i.test(String(entry.url || '')));
                if (isShort && !includeShorts) continue;
                fetchedVideos.push({
                  ...entry,
                  platform: 'youtube',
                  url: isShort ? `https://www.youtube.com/shorts/${entry.videoId}` : `https://www.youtube.com/watch?v=${entry.videoId}`,
                  isShort,
                  videoKind: classifyYoutubeKind({
                    title: entry.title,
                    description: entry.description,
                    url: entry.url,
                    channelId: entry.channelId,
                    vodChannelId: streamer.youtubeVodChannelId || '',
                    durationSeconds: entry.durationSeconds,
                    actualStartTime: entry.actualStartTime,
                    fromStreamsTab: entry.fromStreamsTab,
                    fromShortsTab: entry.fromShortsTab,
                    isShort,
                  }),
                  playbackStatus: 'playable',
                  sourceId: entry.sourceId || (cascadeTier === 'direct_script' ? 'direct_script_backfill' : 'ytdlp_backfill'),
                });
              }
            }
          }

          if (!cascadeEntries.length && !cascadeBlocked) {
            const rssFb = await collectRssPublicFallback({
              ytChannels,
              vodChannelId: streamer.youtubeVodChannelId || '',
              includeShorts,
              existingYtMap,
              fetchFn,
              collectorProvider,
            });
            skippedWithdrawn += rssFb.skippedWithdrawn;
            for (const item of rssFb.items) {
              if (!existingPartialIds.has(item.videoId)) {
                existingPartialIds.add(item.videoId);
                fetchedVideos.push(item);
              }
            }
            cascadeTier = 'rss_public';
            tierAttempts.push({ tier: 'rss_public', status: rssFb.items.length > 0 ? 'succeeded' : 'empty', count: rssFb.items.length });
          }

          youtubeSyncDetail = {
            ...youtubeSyncDetail,
            mode: 'rss_public',
            collectionTier: cascadeTier,
            tierAttempts,
            rssFallbackUsed: true,
            feedOnly: cascadeTier === 'rss_public',
            providerBlocked: cascadeBlocked,
            partial: true,
            exhausted: false,
            partialReason: fallbackReason,
            collected: fetchedVideos.length,
          };
        }
        ytBackfillSucceeded = false;
      } else {
        for (const pv of fetchedVideos) {
          await upsertVideoSafely(store, pv, nowMs).catch(() => {});
        }
        const safeErrMsg = redactSecrets(error?.message || String(error), youtubeApiKey ? [youtubeApiKey] : []);
        if (!options.publicOnly) await store.saveDaemonState({
          provider: validatedMode,
          ytdlp_slow_enrich: validatedYtdlp,
          interval_ms: intervalMs,
          last_status: 'error',
          last_error: safeErrMsg,
          ...(doYtFull ? { youtube_backfill_completed: 0 } : {}),
        });
        if (error instanceof Error && youtubeApiKey && error.message.includes(youtubeApiKey)) {
          error.message = safeErrMsg;
        }
        throw error;
      }
    }

    for (const extraVideo of (options.extraVideos || [])) {
      fetchedVideos.push(extraVideo);
    }

    let upsertedCount = 0;
    try {
      await store.withTransaction(async () => {
        for (const delId of stalePlaceholderIdsToDelete) {
          const placeholderRow = await store.DB.prepare(
            `SELECT 1 AS ok FROM dayline_archive_videos
             WHERE platform = 'youtube'
               AND video_id = ?
               AND (
                 playback_status = 'unverified'
                 OR (
                   playback_status = 'playable'
                   AND published_on IS NULL
                   AND (
                     COALESCE(json_extract(metadata_json, '$.isApproximate'), 0) = 1
                     OR COALESCE(json_extract(metadata_json, '$.watchEnrichPending'), 0) = 1
                   )
                 )
               )`,
          ).bind(delId).first();
          if (!placeholderRow) continue;
          await store.DB.prepare(
            `DELETE FROM dayline_video_observations WHERE platform = 'youtube' AND video_id = ?`,
          ).bind(delId).run();
          await store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ?`,
          ).bind(delId).run();
          await store.DB.prepare(
            `DELETE FROM dayline_vodmatch_intervals
             WHERE (edit_platform = 'youtube' AND edit_video_id = ?)
                OR (source_platform = 'youtube' AND source_video_id = ?)`,
          ).bind(delId, delId).run();
          await store.DB.prepare(
            `DELETE FROM dayline_archive_videos WHERE platform = 'youtube' AND video_id = ?`,
          ).bind(delId).run();
        }
        for (const v of fetchedVideos) {
          // A flat listing can supply view counts even when no watch-page request is needed.
          if (v.platform === 'youtube' && !v.metrics && Number.isSafeInteger(v.viewCount) && v.viewCount > 0) {
            v.metrics = { viewCount: v.viewCount };
          }
          const res = await upsertVideoSafely(store, v, nowMs);
          if (res.skipped) skippedWithdrawn += 1;
          else upsertedCount += 1;
        }
      });
    } catch (persistError) {
      const safeErrMsg = redactSecrets(persistError?.message || String(persistError), youtubeApiKey ? [youtubeApiKey] : []);
      if (!options.publicOnly) {
        await store.saveDaemonState({
          provider: validatedMode,
          ytdlp_slow_enrich: validatedYtdlp,
          interval_ms: intervalMs,
          last_status: 'error',
          last_error: safeErrMsg,
          ...(doYtFull ? { youtube_backfill_completed: 0 } : {}),
        }).catch(() => {});
      }
      if (persistError instanceof Error && youtubeApiKey && persistError.message.includes(youtubeApiKey)) {
        persistError.message = safeErrMsg;
      }
      throw persistError;
    }
    await commitYoutubeCatalog?.();

    // Post-upsert set-difference completeness verification whenever listing/backfill claims completion.
    if (ytChannels.length > 0 && doYtFull && !useLightRssOnly && !options.skipWatchEnrich && (ytBackfillSucceeded || youtubeSyncDetail.listingExhausted)) {
      const { results: postYtRows } = await store.DB.prepare(
        `SELECT video_id, playback_status, published_on, metadata_json FROM dayline_archive_videos WHERE platform = 'youtube'`,
      ).all();
      const persistedConfirmedIds = new Set();
      const persistedWithdrawnIds = new Set();
      for (const r of postYtRows || []) {
        const vid = String(r.video_id || '').trim();
        if (!vid) continue;
        let meta = {};
        try { meta = JSON.parse(r.metadata_json || '{}'); } catch { meta = {}; }
        if (r.playback_status === 'withdrawn' || meta.withdrawn === true) {
          persistedWithdrawnIds.add(vid);
          continue;
        }
        const isStage1 = Boolean(
          r.playback_status === 'unverified'
          || (r.playback_status === 'playable' && !r.published_on && !meta.publishedAt && (meta.isApproximate || meta.watchEnrichPending)),
        );
        if (!isStage1) {
          persistedConfirmedIds.add(vid);
        }
      }

      let unpersistedIds = [];
      if (pendingFastCursor && keylessAuditSets) {
        const excludedIds = new Set([
          ...keylessAuditSets.outOfWindowIds,
          ...keylessAuditSets.excludedShortsIds,
          ...keylessAuditSets.nonPublicIds,
          ...keylessAuditSets.liveUpcomingIds,
          ...keylessAuditSets.tailSkippedIds,
          ...persistedWithdrawnIds,
        ]);
        for (const lid of keylessAuditSets.listedIds) {
          if (excludedIds.has(lid) || keylessAuditSets.detailMissingIds.has(lid)) continue;
          if (!persistedConfirmedIds.has(lid)) unpersistedIds.push(lid);
        }
      } else if (apiChannelDiagnostics && !fallbackUsed) {
        const apiListed = new Set(apiChannelDiagnostics.flatMap((d) => d.listedUniqueIds || []));
        const apiDetailMissing = new Set(apiChannelDiagnostics.flatMap((d) => d.detailMissingIds || []));
        const apiExcluded = new Set([
          ...apiChannelDiagnostics.flatMap((d) => d.filteredNonPublicIds || []),
          ...apiChannelDiagnostics.flatMap((d) => d.filteredLiveUpcomingIds || []),
          ...apiChannelDiagnostics.flatMap((d) => d.outOfWindowIds || []),
          ...apiChannelDiagnostics.flatMap((d) => d.excludedShortsIds || []),
          ...persistedWithdrawnIds,
        ]);
        for (const lid of apiListed) {
          if (apiExcluded.has(lid) || apiDetailMissing.has(lid)) continue;
          if (!persistedConfirmedIds.has(lid)) unpersistedIds.push(lid);
        }
      }

      if (unpersistedIds.length > 0) {
        ytBackfillSucceeded = false;
        youtubeSyncDetail.detailsExhausted = false;
        youtubeSyncDetail.exhausted = false;
        youtubeSyncDetail.partial = true;
        youtubeSyncDetail.partialReason = 'unpersisted_listed_ids';
        youtubeSyncDetail.stopReason = 'unpersisted_listed_ids';
        youtubeSyncDetail.unpersistedIds = unpersistedIds;
        if (pendingFastCursor) {
          pendingFastCursor.completedAt = null;
          for (const cid of Object.keys(pendingFastCursor.channels || {})) {
            const chObj = pendingFastCursor.channels[cid] || {};
            for (const tk of Object.keys(chObj)) {
              chObj[tk] = { nextStart: 1, done: false, updatedAt: new Date(nowMs).toISOString() };
            }
          }
        }
      } else if (pendingFastCursor && pendingFastCursorCompleted) {
        pendingFastCursor.completedAt = new Date(nowMs).toISOString();
      }
    } else if (pendingFastCursor && pendingFastCursorCompleted) {
      pendingFastCursor.completedAt = new Date(nowMs).toISOString();
    }

    if (pendingFastCursor) {
      const writeCursorFn = typeof options.writeFastCursorFn === 'function' ? options.writeFastCursorFn : writeFastCursor;
      try {
        await writeCursorFn(paths.stateDir, pendingFastCursor);
      } catch (cursorErr) {
        if (!options.publicOnly) {
          await store.saveDaemonState({
            provider: validatedMode,
            ytdlp_slow_enrich: validatedYtdlp,
            interval_ms: intervalMs,
            last_status: 'error',
            last_error: redactSecrets(cursorErr?.message || String(cursorErr), youtubeApiKey ? [youtubeApiKey] : []),
            youtube_backfill_completed: 0,
          }).catch(() => {});
        }
        throw cursorErr;
      }
    }
    if (streamer.youtubeVodChannelId && fetchedVideos.length && !commitYoutubeCatalog) {
      const replayRows = fetchedVideos
        .filter((v) => v.platform === 'youtube' && v.channelId === streamer.youtubeVodChannelId && !v.isShort)
        .map((v) => ({
          videoId: v.videoId,
          channelId: v.channelId,
          title: v.title,
          durationSeconds: v.durationSeconds ?? null,
        }));
      if (replayRows.length) {
        await saveReplayTitles(paths, streamer.youtubeVodChannelId, replayRows, { partial: !ytBackfillSucceeded }).catch(() => {});
      }
    }

    if (ytChannels.length > 0) {
      const telemetryPayload = {
        schema: 'cva-dayline.youtube-sync-telemetry.v1',
        updatedAt: new Date(nowMs).toISOString(),
        channelId: streamer.channelId || '',
        youtubeChannelId: streamer.youtubeChannelId || '',
        youtubeVodChannelId: streamer.youtubeVodChannelId || '',
        ...(cutoffFromIso ? { windowFrom: cutoffFromIso } : {}),
        ...(windowEndIso ? { windowEnd: windowEndIso } : {}),
        includeShorts: Boolean(includeShorts),
        mode: youtubeSyncDetail.mode || validatedMode || '',
        collectionTier: youtubeSyncDetail.collectionTier || initialTier,
        tierAttempts: Array.isArray(youtubeSyncDetail.tierAttempts) ? youtubeSyncDetail.tierAttempts : tierAttempts,
        exhausted: Boolean(youtubeSyncDetail.exhausted),
        listingExhausted: Boolean(youtubeSyncDetail.listingExhausted ?? youtubeSyncDetail.exhausted),
        detailsExhausted: Boolean(youtubeSyncDetail.detailsExhausted ?? youtubeSyncDetail.exhausted),
        feedOnly: Boolean(youtubeSyncDetail.feedOnly),
        partialListing: Boolean(youtubeSyncDetail.partialListing || youtubeSyncDetail.truncated),
        limited: Boolean(youtubeSyncDetail.limited),
        providerBlocked: Boolean(youtubeSyncDetail.providerBlocked),
        stopReason: youtubeSyncDetail.stopReason || youtubeSyncDetail.partialReason || null,
        blockedUntilMs: Number(youtubeSyncDetail.blockedUntilMs || 0) || null,
        nextRetryAt: Number(youtubeSyncDetail.nextRetryAt || 0) || null,
        listedUniqueCount: Number(youtubeSyncDetail.listedUniqueCount || youtubeSyncDetail.listed || 0),
        unpersistedIds: Array.isArray(youtubeSyncDetail.unpersistedIds) ? youtubeSyncDetail.unpersistedIds : [],
        detailMissingIds: Array.isArray(youtubeSyncDetail.detailMissingIds) ? youtubeSyncDetail.detailMissingIds : [],
        ...(Number.isFinite(Number(youtubeSyncDetail.missingStatsCountBefore)) ? {
          missingStatsCountBefore: Number(youtubeSyncDetail.missingStatsCountBefore),
          statsBackfilledCount: Number(youtubeSyncDetail.statsBackfilledCount || 0),
          missingStatsCountAfter: Number(youtubeSyncDetail.missingStatsCountAfter ?? youtubeSyncDetail.missingStatsCountBefore),
        } : {}),
        filteredNonPublicIds: Array.isArray(youtubeSyncDetail.filteredNonPublicIds) ? youtubeSyncDetail.filteredNonPublicIds : [],
        filteredLiveUpcomingIds: Array.isArray(youtubeSyncDetail.filteredLiveUpcomingIds) ? youtubeSyncDetail.filteredLiveUpcomingIds : [],
        outOfWindowIds: Array.isArray(youtubeSyncDetail.outOfWindowIds) ? youtubeSyncDetail.outOfWindowIds : [],
        ...(youtubeSyncDetail.availabilityBreakdown && typeof youtubeSyncDetail.availabilityBreakdown === 'object'
          ? { availabilityBreakdown: youtubeSyncDetail.availabilityBreakdown }
          : {}),
        excludedShortsCount: Number(youtubeSyncDetail.excludedShortsCount || 0),
        tailSkippedAfterCutoffCount: Number(youtubeSyncDetail.tailSkippedAfterCutoffCount || 0),
        pendingDetails: Number(youtubeSyncDetail.pendingDetails || 0),
        pendingDateChecks: Number(youtubeSyncDetail.pendingDateChecks || 0),
        newlyDiscoveredCount: Number(youtubeSyncDetail.newlyDiscoveredCount || 0),
        newlyEnrichedCount: Number(youtubeSyncDetail.newlyEnrichedCount || 0),
        detailRetriedCount: Number(youtubeSyncDetail.detailRetriedCount || 0),
        cursorAdvanced: Boolean(youtubeSyncDetail.cursorAdvanced),
        stagnantListing: Boolean(youtubeSyncDetail.stagnantListing),
        madeProgress: youtubeSyncDetail.madeProgress !== false,
        skippedWatchEnrich: Boolean(youtubeSyncDetail.skippedWatchEnrich),
        watchEnrichPending: Number(youtubeSyncDetail.watchEnrichPending || 0),
        instantPreviewDone: Boolean(youtubeSyncDetail.instantPreviewDone),
        playlists: Array.isArray(youtubeSyncDetail.playlists) ? youtubeSyncDetail.playlists : [],
      };
      const telemetryFile = join(paths.stateDir, 'youtube-sync-telemetry.json');
      const tmpTelemetry = telemetryFile + '.' + randomUUID();
      await writeFile(tmpTelemetry, JSON.stringify(telemetryPayload, null, 2) + '\n', { mode: 0o600 }).catch(() => {});
      await rename(tmpTelemetry, telemetryFile).catch(() => {});
    }

    for (const probe of (options.availabilityProbes || [])) {
      await recordVideoAvailabilityProbe(store, probe.videoKey, probe.probeResult, nowMs, {
        rootDir: options.rootDir,
      });
    }

async function isAwaitingContextFirstHostReview(stateDir) {
  try {
    const raw = await readFile(join(stateDir, 'annual-review.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed?.mode === 'context-first' && (parsed?.reviewStatus === 'awaiting_host_review' || parsed?.reviewStatus === 'awaiting_youtube_enrichment');
  } catch {
    return false;
  }
}

    const awaitingHostReview = (options.deferReplayHeuristics === undefined || options.objectiveOnly === undefined)
      ? await isAwaitingContextFirstHostReview(paths.stateDir)
      : false;
    const deferReplayHeuristics = options.deferReplayHeuristics ?? awaitingHostReview;
    const objectiveOnly = options.objectiveOnly ?? awaitingHostReview;

    const deletedRecovery = deferReplayHeuristics
      ? { recoveredCount: 0, deferredToHostReview: true }
      : await recoverDeletedChzzkBroadcastsFromOfficialReplays(store, {
          youtubeVodChannelId: streamer.youtubeVodChannelId,
          requireReplayClock: true,
          ...(options.fullBackfill && Number.isFinite(options.cutoffMs) ? {from: toKstDate(options.cutoffMs)} : {}),
          nowMs,
          nowIso: new Date(nowMs).toISOString(),
        });
    const preHistoryRecovery = (!deferReplayHeuristics && streamer.youtubeVodChannelId)
      ? await recoverPreHistoryDedicatedReplays(store, {
          youtubeVodChannelId: streamer.youtubeVodChannelId,
          ...(options.fullBackfill && Number.isFinite(options.cutoffMs) ? { from: toKstDate(options.cutoffMs) } : {}),
          nowMs,
          nowIso: new Date(nowMs).toISOString(),
        })
      : { recoveredCount: 0, inferredUploadDateCount: 0, recoveredDates: [] };
    if (preHistoryRecovery.recoveredCount > 0 && deletedRecovery && typeof deletedRecovery === 'object') {
      deletedRecovery.preHistoryRecoveredCount = preHistoryRecovery.recoveredCount;
      deletedRecovery.preHistoryInferredUploadDateCount = preHistoryRecovery.inferredUploadDateCount;
    }

    const vodmatchMode = ['auto', 'llm_inferred', 'local_stt', 'skip'].includes(String(options.vodmatchMode || collectorCfg.vodmatchMode || 'auto').trim().toLowerCase())
      ? String(options.vodmatchMode || collectorCfg.vodmatchMode || 'auto').trim().toLowerCase()
      : 'auto';

    const vodMatch = vodmatchMode === 'skip'
      ? { skipped: true, mode: 'skip', verifiedCount: 0, candidateCount: 0, unmatchedCount: 0, verified: [], candidates: [], unmatched: [] }
      : await runVodMatchLite(store, {
          nowMs,
          rootDir: options.rootDir,
          evidenceByVideoKey: options.evidenceByVideoKey || {},
          reverify: Boolean(options.reverify),
          objectiveOnly: Boolean(objectiveOnly),
        });

    let vodmatchNotice = null;
    if (!streamer.youtubeVodChannelId) {
      vodmatchNotice = {
        mode: vodmatchMode,
        hasReplayChannel: false,
        requiresConfirmation: vodmatchMode === 'local_stt',
        warningKo: vodmatchMode === 'local_stt'
          ? 'YouTube 다시보기 채널이 없어 로컬 STT(--confirm-heavy-stt) 실행 전 오디오 길이·디스크 용량 확인이 필요합니다.'
          : (vodmatchMode === 'skip'
              ? 'YouTube 다시보기 채널이 없으며 --vodmatch-mode skip 설정으로 자동 편집본 매칭을 건너뛰었습니다.'
              : 'YouTube 다시보기 채널이 없어 자막/제목 추론(`llm_inferred`: vodmatch-export / vodmatch-apply) 또는 로컬 STT(`local_stt`) 선택이 권장됩니다.'),
      };
    }

    const lokiDir = options.lokiReportsDir || collectorCfg.lokiReportsDir || envVars.CVA_LOKI_REPORTS_DIR || '';
    const lokiResult = options.publicOnly ? { skipped: true } : await importLokiReports(store, lokiDir, {
      nowMs,
      channelId: streamer.channelId || '',
      contentCardsPath:
        options.contentCardsPath
        || collectorCfg.contentCardsPath
        || envVars.CVA_CONTENT_CARDS_PATH
        || join(paths.root, 'content_cards.json'),
    });

    const liveStatsSync = options.skipLiveStatsSync
      ? { ok: false, skipped: true, status: 'skipped_by_option', importedRows: 0, matchedBroadcasts: 0, providerResults: [], fallbackReason: 'skipLiveStatsSync' }
      : await syncExternalLiveStats({
          workspaceDir: paths.root,
          channelId: streamer.channelId || '',
          fetchImpl: options.liveStatsFetchImpl ?? options.fetchImpl ?? globalThis.fetch,
          providerUrls: options.liveStatsProviderUrls || {},
          store,
          skipRecompute: true,
          rootDir: options.rootDir,
          nowMs,
        });

    let livePollerSync = { skipped: true, reason: 'not_configured', importedRows: 0, materializedRecords: 0 };
    const pollerBaseUrl = String(options.livePollerUrl || collectorCfg.livePollerUrl || envVars.CVA_LIVE_POLLER_URL || '').trim().replace(/\/+$/, '');
    if (pollerBaseUrl && /^https?:\/\//i.test(pollerBaseUrl)) {
      try {
        const pollerRes = await fetchFn(`${pollerBaseUrl}/live-sessions.json`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(12_000),
        });
        if (pollerRes.ok) {
          const pollerJson = await pollerRes.json();
          const sessions = Array.isArray(pollerJson?.sessions) ? pollerJson.sessions : [];
          if (sessions.length) {
            const imp = await importLiveStats(paths.root, {
              payload: sessions,
              store,
              skipRecompute: true,
              materializeMissingRecords: true,
              rootDir: options.rootDir,
              nowMs,
            });
            livePollerSync = {
              ok: true,
              skipped: false,
              importedRows: imp.importedRows || 0,
              materializedRecords: imp.materializedRecords || 0,
              matchedBroadcasts: imp.matchedBroadcasts || 0,
            };
          } else {
            livePollerSync = { ok: true, skipped: false, importedRows: 0, materializedRecords: 0 };
          }
        } else {
          livePollerSync = { ok: false, skipped: false, reason: `POLLER_HTTP_${pollerRes.status}` };
        }
      } catch (err) {
        livePollerSync = { ok: false, skipped: false, reason: err?.message || 'POLLER_FETCH_FAILED' };
      }
    }

    const quantitativeCuration = await computeAndSaveQuantitativeCurations(store, {
      channelId: streamer.channelId || 'streamer',
      nowMs,
      workspaceDir: paths.root,
      rootDir: options.rootDir,
    });

    const activities = await extractAndSaveActivities(store, {
      workspaceDir: paths.root,
      channelId: streamer.channelId || 'streamer',
      rootDir: options.rootDir,
      nowMs,
    });

    // Always purge >30d YouTube API observations even if provider mode later switched to rss_public.
    const expiredObs = await expireStaleYoutubeObservations(store, nowMs, { ttlDays: 30 });

    if (!options.publicOnly) await store.saveDaemonState({
      provider: validatedMode,
      ytdlp_slow_enrich: validatedYtdlp,
      interval_ms: intervalMs,
      last_sync_ms: nowMs,
      next_due_ms: nowMs + intervalMs,
      quota_backoff_until_ms: activeQuotaBackoffUntilMs,
      last_status: partialStatus || (fallbackUsed ? `ok_fallback:${fallbackReason}` : 'ok'),
      last_error: fallbackUsed ? fallbackReason : '',
      chzzk_backfill_completed: chzzkResult.skipped ? state?.chzzk_backfill_completed : !partialStatus,
      youtube_backfill_completed: doYtFull
        ? (ytBackfillSucceeded ? 1 : 0)
        : (state?.youtube_backfill_completed ? 1 : 0),
    });

    return {
      ok: true,
      provider: youtubeSyncDetail.mode || validatedMode,
      ...(fallbackUsed ? { fallbackUsed: true, fallbackReason } : {}),
      ...(quotaHoldMeta || {}),
      ytdlpSlowEnrich: validatedYtdlp,
      ytdlpBootstrap: ytdlpBootstrapResult ? {
        source: ytdlpBootstrapResult.source,
        version: ytdlpBootstrapResult.version,
        downloaded: ytdlpBootstrapResult.downloaded,
        sha256: ytdlpBootstrapResult.sha256 || null,
      } : null,
      chzzk: chzzkResult,
      ...(history ? { history } : {}),
      deletedChzzkRecovered: deletedRecovery.recoveredCount,
      youtube: youtubeSyncDetail,
      fetchedCount: fetchedVideos.length,
      upsertedCount,
      skippedWithdrawn,
      vodMatch,
      vodmatchMode,
      ...(vodmatchNotice ? { vodmatchNotice } : {}),
      loki: lokiResult,
      liveStatsSync,
      livePollerSync,
      quantitativeCuration,
      activities,
      expiredObservations: expiredObs.deletedCount,
      lastSyncMs: nowMs,
      nextDueMs: nowMs + intervalMs,
    };
  } finally {
    store.close();
  }
}
