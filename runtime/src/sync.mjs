import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractAndSaveActivities } from './activity-extractor.mjs';
import { recoverDeletedChzzkBroadcastsFromOfficialReplays, syncChzzkChannel } from './chzzk-sync.mjs';
import { loadSharedEngine } from './deps.mjs';
import { syncExternalLiveStats } from './live-stats-sync.mjs';
import { importLiveStats } from './live-stats-import.mjs';
import { importLokiReports } from './loki-bridge.mjs';
import { openDaylineStore, readEnvLocalFile, resolveWorkspacePaths } from './store.mjs';
import { readYoutubeApiKeyFile, redactSecrets } from './youtube-key-setup.mjs';
import {
  assertKeylessMode,
  enrichYoutubeVideoPublicMetadata,
  ensureYtDlpBinary,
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
    const title = extractTagText(body, 'title') || videoId;
    const publishedAt = extractTagText(body, 'published');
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
      publishedAt,
      isShort: isShortLink,
      videoKind: isShortLink ? 'youtube_short' : 'youtube_edit',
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

function classifyYoutubeKind({ title = '', description = '', url = '', channelId = '', vodChannelId = '', durationSeconds = null, actualStartTime = '', fromStreamsTab = false, fromShortsTab = false, isShort = false }) {
  if (vodChannelId && channelId === vodChannelId) return 'youtube_full_replay';
  if (isYoutubeShort({ url, title, description, durationSeconds, actualStartTime, fromStreamsTab, fromShortsTab, isShort })) {
    return 'youtube_short';
  }
  if (fromStreamsTab && (durationSeconds == null || durationSeconds >= 1800)) return 'youtube_full_replay';
  if (actualStartTime && durationSeconds != null && durationSeconds >= 3600) return 'youtube_full_replay';
  if (/다시보기|풀영상|full\s*(?:vod|replay|stream)/i.test(title) && (durationSeconds == null || durationSeconds >= 1800)) {
    return 'youtube_full_replay';
  }
  return 'youtube_edit';
}

export async function fetchYoutubeApiVideos({
  channelId,
  vodChannelId = '',
  apiKey,
  fetchFn = fetch,
  nowMs = Date.now(),
  cutoffMs = nowMs - 366 * DAY_MS,
  fullBackfill = false,
  refreshVideoIds = [],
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
  const shortsPlaylistId = uploadsId && String(uploadsId).startsWith('UU')
    ? `UUSH${String(uploadsId).slice(2)}`
    : (String(channelId || '').startsWith('UC') ? `UUSH${String(channelId).slice(2)}` : '');
  const collectedIds = [];
  const seenIds = new Set();
  const shortsTabIds = new Set();

  const playlistsToScan = [
    ...(uploadsId ? [{ id: uploadsId, isShortsPlaylist: false }] : []),
    ...(shortsPlaylistId ? [{ id: shortsPlaylistId, isShortsPlaylist: true }] : []),
  ];

  for (const pl of playlistsToScan) {
    let pageToken = '';
    let pageNum = 0;
    const maxPages = fullBackfill ? (pl.isShortsPlaylist ? 15 : 40) : 1;
    let consecutiveOlder = 0;

    while (pageNum < maxPages) {
      const listUrl = new URL('https://www.googleapis.com/youtube/v3/playlistItems');
      listUrl.searchParams.set('part', 'snippet,contentDetails');
      listUrl.searchParams.set('playlistId', pl.id);
      listUrl.searchParams.set('maxResults', '50');
      listUrl.searchParams.set('key', apiKey);
      if (pageToken) listUrl.searchParams.set('pageToken', pageToken);

      const listRes = await fetchFn(listUrl.href);
      const listBody = await listRes.json().catch(() => ({}));
      if (!listRes.ok) {
        if (pl.isShortsPlaylist && listRes.status === 404) {
          break;
        }
        const cls = collectorProvider.classifyYoutubeApiHttpError(listRes.status, listBody, nowMs);
        const err = new Error(cls.reason || `YOUTUBE_API_HTTP_${listRes.status}`);
        err.classification = cls;
        throw err;
      }

      const items = Array.isArray(listBody.items) ? listBody.items : [];
      for (const item of items) {
        const vid = String(item?.contentDetails?.videoId || item?.snippet?.resourceId?.videoId || '').trim();
        if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) continue;
        if (pl.isShortsPlaylist) shortsTabIds.add(vid);
        const pubMs = Date.parse(String(item?.snippet?.publishedAt || ''));
        if (fullBackfill && Number.isFinite(pubMs) && pubMs < (cutoffMs - 14 * DAY_MS)) {
          consecutiveOlder += 1;
        } else {
          consecutiveOlder = 0;
        }
        if (!seenIds.has(vid)) {
          seenIds.add(vid);
          collectedIds.push(vid);
        }
      }

      pageNum += 1;
      pageToken = String(listBody.nextPageToken || '');
      if (!pageToken || (fullBackfill && consecutiveOlder >= 15)) break;
    }
  }

  for (const extraId of refreshVideoIds || []) {
    if (/^[A-Za-z0-9_-]{11}$/.test(String(extraId || '')) && !seenIds.has(extraId)) {
      seenIds.add(extraId);
      collectedIds.push(extraId);
    }
  }

  if (!collectedIds.length) return [];

  const out = [];
  for (let i = 0; i < collectedIds.length; i += 50) {
    const batch = collectedIds.slice(i, i + 50);
    const statsUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    statsUrl.searchParams.set('part', 'snippet,contentDetails,statistics,status,liveStreamingDetails');
    statsUrl.searchParams.set('id', batch.join(','));
    statsUrl.searchParams.set('key', apiKey);

    const vRes = await fetchFn(statsUrl.href);
    const vBody = await vRes.json().catch(() => ({}));
    if (!vRes.ok) {
      const cls = collectorProvider.classifyYoutubeApiHttpError(vRes.status, vBody, nowMs);
      const err = new Error(cls.reason || `YOUTUBE_API_HTTP_${vRes.status}`);
      err.classification = cls;
      throw err;
    }

    for (const v of Array.isArray(vBody.items) ? vBody.items : []) {
      const privacy = String(v.status?.privacyStatus || '');
      const liveBroadcastContent = String(v.snippet?.liveBroadcastContent || '');
      if (privacy && privacy !== 'public') continue;
      if (liveBroadcastContent === 'upcoming' || liveBroadcastContent === 'live') continue;

      const publishedAt = String(v.snippet?.publishedAt || '');
      const actualStartTime = String(v.liveStreamingDetails?.actualStartTime || '');
      const pubMs = Date.parse(publishedAt);
      const startMs = Date.parse(actualStartTime);
      const newestRefMs = Math.max(Number.isFinite(pubMs) ? pubMs : -Infinity, Number.isFinite(startMs) ? startMs : -Infinity);
      if (Number.isFinite(newestRefMs) && newestRefMs < cutoffMs && !(refreshVideoIds || []).includes(v.id)) {
        continue;
      }

      const durationSeconds = v.contentDetails?.duration ? parseIsoDurationSeconds(v.contentDetails.duration) : null;
      const title = String(v.snippet?.title || v.id);
      const description = String(v.snippet?.description || '');
      const fromShortsTab = shortsTabIds.has(v.id);
      const isShort = isYoutubeShort({
        title,
        description,
        durationSeconds,
        actualStartTime,
        fromShortsTab,
      });
      const resolvedChannelId = String(v.snippet?.channelId || channelId);
      const videoKind = classifyYoutubeKind({
        title,
        description,
        url: isShort ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`,
        channelId: resolvedChannelId,
        vodChannelId,
        durationSeconds,
        actualStartTime,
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
  return out;
}

async function collectRssPublicFallback({
  ytChannels = [],
  vodChannelId = '',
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
  const cutoffMs = nowMs - 366 * DAY_MS;
  const engine = await loadSharedEngine(options.rootDir);
  const { collectorProvider } = engine;
  const paths = resolveWorkspacePaths(workspaceDir);

  const wsCfg = existsSync(paths.configPath)
    ? JSON.parse(await readFile(paths.configPath, 'utf8'))
    : {};
  const envVars = await readEnvLocalFile(paths.envLocalPath);
  const streamer = wsCfg.streamer || {};
  const collectorCfg = wsCfg.collector || {};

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
      : rawProvider);
  if (provider === 'youtube_api' && !youtubeApiKey && options.requireApiKey !== true) {
    provider = 'rss_public';
    fallbackUsed = true;
    fallbackReason = 'youtube_api_key_missing';
    useLightRssOnly = true;
  }
  const ytdlpSlowEnrich = (provider === 'youtube_api' || useLightRssOnly)
    ? false
    : Boolean(options.ytdlpSlowEnrich ?? collectorCfg.ytdlpSlowEnrich ?? envVars.DAYLINE_YTDLP_SLOW_ENRICH === '1');
  const validation = collectorProvider.validateCollectorProviderConfig({
    mode: provider,
    apiKey: youtubeApiKey,
    ytdlpSlowEnrich: ytdlpSlowEnrich ? { enabled: true, userConsented: true } : null,
  });
  const validatedMode = validation.mode;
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
      useLightRssOnly = true;
      fallbackUsed = true;
      fallbackReason = 'quota_backoff';
      quotaHoldMeta = {
        queuedForReset: true,
        reason: 'quota_backoff',
        quotaBackoffUntilMs: state.quota_backoff_until_ms,
      };
    }

    const fetchFn = options.fetch || globalThis.fetch;
    const doChzzkFull = Boolean(options.fullBackfill || !state?.chzzk_backfill_completed);
    const doYtFull = Boolean(options.fullBackfill || !state?.youtube_backfill_completed);

    // 1. CHZZK VOD 12m backfill / incremental collector
    let chzzkResult = { skipped: true };
    if (options.syncChzzk !== false && /^[0-9a-f]{32}$/i.test(String(streamer.channelId || ''))) {
      chzzkResult = await syncChzzkChannel(store, {
        channelId: streamer.channelId,
        nowMs,
        fullBackfill: doChzzkFull,
        fetchFn,
      });
    }

    // 2. YouTube collector (Path 1: API v3 | Path 2: Keyless yt-dlp backfill + Atom RSS incremental)
    const ytChannels = [streamer.youtubeChannelId, streamer.youtubeVodChannelId].filter(Boolean);
    const fetchedVideos = [];
    let skippedWithdrawn = 0;
    let ytBackfillSucceeded = ytChannels.length === 0 || (validatedMode === 'youtube_api' && !useLightRssOnly);
    let ytdlpBootstrapResult = null;
    let youtubeSyncDetail = {
      mode: (validatedMode === 'youtube_api' && !useLightRssOnly) ? 'youtube_api' : 'rss_public',
      fullBackfill: doYtFull,
      enrichedCount: 0,
      rssFallbackUsed: fallbackUsed,
    };

    try {
      if (validatedMode === 'youtube_api' && !useLightRssOnly) {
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
            channelRefreshIds = plan.due.map((d) => d.videoId);
          }
          const items = await fetchYoutubeApiVideos({
            channelId: chId,
            vodChannelId: streamer.youtubeVodChannelId || '',
            apiKey: youtubeApiKey,
            fetchFn,
            nowMs,
            cutoffMs,
            fullBackfill: doYtFull,
            refreshVideoIds: channelRefreshIds,
            collectorProvider,
          });
          for (const item of items) {
            fetchedVideos.push(item);
          }
        }
      } else if (ytChannels.length > 0) {
        // Path 2: Keyless mode
        const { results: existingYt } = await store.DB.prepare(
          `SELECT video_id, metadata_json, playback_status FROM dayline_archive_videos WHERE platform = 'youtube'`
        ).all();
        const existingYtMap = new Map((existingYt || []).map((r) => [String(r.video_id), r]));

        let binaryPath = null;
        if (doYtFull && !useLightRssOnly && options.ytdlpBackfill !== false) {
          ytdlpBootstrapResult = await ensureYtDlpBinary(workspaceDir, {
            provider: validatedMode,
            fetch: fetchFn,
            execFileFn: options.execFileFn,
            skipPathLookup: options.skipPathLookup,
            nowMs,
          });
          binaryPath = ytdlpBootstrapResult.binaryPath;

          let tabsSucceeded = 0;
          for (const chId of ytChannels) {
            const tabRes = await scanYoutubeChannelTabsKeyless({
              binaryPath,
              channelId: chId,
              cutoffMs,
              maxPlaylistItems: Number(options.maxPlaylistItems || 400),
              execFileFn: options.execFileFn,
            });
            if ((tabRes.tabErrors || []).length < 3 || tabRes.entries.length > 0) {
              tabsSucceeded += 1;
            }
            const consecutiveOldByTab = { videos: 0, streams: 0, shorts: 0 };
            for (const entry of tabRes.entries) {
              const tabKey = entry.fromShortsTab ? 'shorts' : (entry.fromStreamsTab ? 'streams' : 'videos');
              if (consecutiveOldByTab[tabKey] >= 10 && !entry.publishedAt) {
                continue;
              }
              const exRow = existingYtMap.get(entry.videoId);
              let exMeta = {};
              try { exMeta = JSON.parse(exRow?.metadata_json || '{}'); } catch { exMeta = {}; }
              if (exRow?.playback_status === 'withdrawn' || exMeta.withdrawn === true) {
                skippedWithdrawn += 1;
                continue;
              }

              const candidateTitle = String(exMeta.title || entry.title || '').trim();
              const looksEnglishAutoTranslated = Boolean(candidateTitle && /[A-Za-z]{3,}/.test(candidateTitle) && !/[가-힣]/.test(candidateTitle));
              const needsEnrich = options.forceReenrich
                || !exRow
                || exMeta.durationSeconds == null
                || !exMeta.publishedAt
                || /T00:00:00(?:\.000)?Z$/.test(String(exMeta.publishedAt || ''))
                || entry.publishedAtApproximate
                || looksEnglishAutoTranslated
                || (entry.fromStreamsTab && !exMeta.actualStartTime);

              let mergedItem = {
                ...entry,
                platform: 'youtube',
                url: (entry.isShort || entry.fromShortsTab || /\/shorts\//i.test(String(entry.url || '')))
                  ? `https://www.youtube.com/shorts/${entry.videoId}`
                  : `https://www.youtube.com/watch?v=${entry.videoId}`,
                sourceId: 'ytdlp_backfill',
              };

              if (needsEnrich && options.skipWatchEnrich !== true) {
                const detail = await enrichYoutubeVideoPublicMetadata(entry.videoId, {
                  fetchFn,
                  binaryPath,
                  execFileFn: options.execFileFn,
                  delayMs: options.enrichDelayMs ?? 150,
                });
                youtubeSyncDetail.enrichedCount += 1;
                if (detail?.unavailable) continue;
                mergedItem = {
                  ...mergedItem,
                  title: detail.title || mergedItem.title,
                  description: detail.description ?? mergedItem.description,
                  publishedAt: detail.publishedAt || mergedItem.publishedAt,
                  actualStartTime: detail.actualStartTime || mergedItem.actualStartTime,
                  durationSeconds: detail.durationSeconds ?? mergedItem.durationSeconds,
                  thumbnailUrl: detail.thumbnailUrl || mergedItem.thumbnailUrl,
                  playbackStatus: detail.playbackStatus || 'playable',
                  ...(detail.viewCount != null ? { metrics: { viewCount: detail.viewCount, likeCount: null, commentCount: null } } : {}),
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
              const stillApproximate = !mergedItem.publishedAt && Boolean(entry.publishedAtApproximate);
              delete mergedItem.approxPublishedAt;
              delete mergedItem.publishedAtApproximate;
              if (stillApproximate) mergedItem.isApproximate = true;
              if (Number.isFinite(refMs) && refMs < (cutoffMs - 14 * DAY_MS)) {
                consecutiveOldByTab[tabKey] += 1;
              } else {
                consecutiveOldByTab[tabKey] = 0;
              }
              if (Number.isFinite(refMs) && refMs < cutoffMs) continue;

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
                channelId: chId,
                vodChannelId: streamer.youtubeVodChannelId || '',
                durationSeconds: mergedItem.durationSeconds,
                actualStartTime: mergedItem.actualStartTime,
                fromStreamsTab: entry.fromStreamsTab,
                fromShortsTab: entry.fromShortsTab,
                isShort,
              });
              mergedItem.searchText = [mergedItem.title, mergedItem.description].filter(Boolean).join('\n');
              fetchedVideos.push(mergedItem);
            }
          }
          if (tabsSucceeded > 0) ytBackfillSucceeded = true;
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
              item.durationSeconds = detail.durationSeconds ?? null;
              item.thumbnailUrl = detail.thumbnailUrl || item.thumbnailUrl;
              if (detail.viewCount != null) {
                item.metrics = { viewCount: detail.viewCount, likeCount: null, commentCount: null };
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
            fetchedVideos.push(item);
          }
        }
      }
    } catch (error) {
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
          await store.saveDaemonState({
            provider: validatedMode,
            ytdlp_slow_enrich: validatedYtdlp,
            interval_ms: intervalMs,
            quota_backoff_until_ms: activeQuotaBackoffUntilMs,
            next_due_ms: activeQuotaBackoffUntilMs || (nowMs + intervalMs),
            last_status: isQuotaHold ? 'quota_backoff' : 'config_error',
            last_error: cls.reason,
          });
          if (isQuotaHold) {
            return {
              ok: false,
              queuedForReset: true,
              reason: cls.reason,
              quotaBackoffUntilMs: activeQuotaBackoffUntilMs,
            };
          }
          throw error;
        }
        if (ytChannels.length > 0) {
          const { results: existingYt } = await store.DB.prepare(
            `SELECT video_id, metadata_json, playback_status FROM dayline_archive_videos WHERE platform = 'youtube'`,
          ).all();
          const existingYtMap = new Map((existingYt || []).map((r) => [String(r.video_id), r]));
          const rssFb = await collectRssPublicFallback({
            ytChannels,
            vodChannelId: streamer.youtubeVodChannelId || '',
            existingYtMap,
            fetchFn,
            collectorProvider,
          });
          skippedWithdrawn += rssFb.skippedWithdrawn;
          fetchedVideos.push(...rssFb.items);
          youtubeSyncDetail = {
            ...youtubeSyncDetail,
            mode: 'rss_public',
            rssFallbackUsed: true,
          };
        }
        ytBackfillSucceeded = false;
      } else {
        const safeErrMsg = redactSecrets(error?.message || String(error), youtubeApiKey ? [youtubeApiKey] : []);
        await store.saveDaemonState({
          provider: validatedMode,
          ytdlp_slow_enrich: validatedYtdlp,
          interval_ms: intervalMs,
          last_status: 'error',
          last_error: safeErrMsg,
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
    for (const v of fetchedVideos) {
      const res = await upsertVideoSafely(store, v, nowMs);
      if (res.skipped) skippedWithdrawn += 1;
      else upsertedCount += 1;
    }

    for (const probe of (options.availabilityProbes || [])) {
      await recordVideoAvailabilityProbe(store, probe.videoKey, probe.probeResult, nowMs, {
        rootDir: options.rootDir,
      });
    }

    const deletedRecovery = await recoverDeletedChzzkBroadcastsFromOfficialReplays(store, {
      nowMs,
      nowIso: new Date(nowMs).toISOString(),
    });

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
    const lokiResult = await importLokiReports(store, lokiDir, {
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

    await store.saveDaemonState({
      provider: validatedMode,
      ytdlp_slow_enrich: validatedYtdlp,
      interval_ms: intervalMs,
      last_sync_ms: nowMs,
      next_due_ms: nowMs + intervalMs,
      quota_backoff_until_ms: activeQuotaBackoffUntilMs,
      last_status: fallbackUsed ? `ok_fallback:${fallbackReason}` : 'ok',
      last_error: fallbackUsed ? fallbackReason : '',
      chzzk_backfill_completed: chzzkResult.skipped ? (state?.chzzk_backfill_completed ? 1 : 0) : 1,
      youtube_backfill_completed: doYtFull
        ? (ytBackfillSucceeded ? 1 : (state?.youtube_backfill_completed ? 1 : 0))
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
