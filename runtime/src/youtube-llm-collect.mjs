import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { extractAndSaveActivities } from './activity-extractor.mjs';
import { extractJsonFromLlmText, invokeHeadlessLlm, resolveInstalledLlm } from './auto-curate.mjs';
import { toKstDate } from './chzzk-sync.mjs';
import { loadSharedEngine } from './deps.mjs';
import { refreshWorkspaceSeedSnapshot } from './export-static.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { computeAndSaveQuantitativeCurations, runVodMatchLite, upsertVideoSafely } from './vodmatch-lite.mjs';
import { youtubePauseUntil } from './vodmatch-vtt.mjs';
import { parseClockDurationSeconds } from './ytdlp-bootstrap.mjs';
import { youtubeUserCache } from './youtube-retry.mjs';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_CLOCK_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DAY_MS = 86_400_000;

async function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(filePath, payload) {
  const tmp = `${filePath}.${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
}

function defaultWindowRange(nowMs = Date.now()) {
  const end = toKstDate(nowMs);
  const next = new Date(Date.parse(end) + DAY_MS);
  const prior = new Date(next);
  prior.setUTCFullYear(next.getUTCFullYear() - 1);
  if (prior.getUTCMonth() !== next.getUTCMonth()) prior.setUTCDate(0);
  return { from: prior.toISOString().slice(0, 10), end };
}

function extractHandleLower(urlOrHandle = '') {
  const raw = String(urlOrHandle || '').trim();
  if (!raw) return '';
  const m = raw.match(/(?:^|\/)(@[A-Za-z0-9._-]{2,})/);
  return m ? decodeURIComponent(m[1]).toLowerCase() : '';
}

function parseDurationAny(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
  }
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  }
  return parseClockDurationSeconds(s);
}

export async function verifyYoutubeVideoViaOembed(videoId, { fetchFn = globalThis.fetch } = {}) {
  if (!VIDEO_ID_RE.test(String(videoId || ''))) {
    return { ok: false, notFound: true, status: 400, reason: 'invalid_video_id' };
  }
  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;
  try {
    const res = await fetchFn(oembedUrl, {
      credentials: 'omit',
      redirect: 'manual',
      headers: {
        'Accept': 'application/json',
        'Accept-Language': 'ko-KR,ko;q=0.9',
      },
      signal: AbortSignal.timeout(10_000),
    });
    const status = Number(res?.status || 0);
    if (status === 401 || status === 403 || status === 429) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, blocked: true, status };
    }
    if (status >= 300 && status < 400) {
      const loc = String(res.headers?.get?.('location') || '');
      await res.body?.cancel?.().catch(() => {});
      if (/\/sorry\/|consent\.youtube\.com|accounts\.google\.com/i.test(loc)) {
        return { ok: false, blocked: true, status };
      }
      return { ok: false, notFound: true, status };
    }
    if (status === 400 || status === 404) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, notFound: true, status };
    }
    if (!res?.ok) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, status, reason: `oembed_http_${status}` };
    }
    const body = await res.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return { ok: false, notFound: true, status };
    }
    return {
      ok: true,
      status,
      title: String(body.title || '').trim(),
      authorName: String(body.author_name || '').trim(),
      authorUrl: String(body.author_url || '').trim(),
      thumbnailUrl: String(body.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`).trim(),
    };
  } catch (err) {
    return { ok: false, status: 0, reason: String(err?.message || 'oembed_network_error') };
  }
}

export async function exportMissingYoutubeTargets(workspaceDir, {
  limit = 200,
  outPath = '',
  rootDir,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = await readJsonSafe(paths.configPath, {});
  const streamer = wsCfg?.streamer || {};
  const telemetry = await readJsonSafe(join(paths.stateDir, 'youtube-sync-telemetry.json'), {});
  const fastCursor = await readJsonSafe(join(paths.stateDir, 'youtube-fast-cursor.json'), {});
  const fallbackRange = defaultWindowRange(nowMs);
  const windowRange = {
    from: ISO_DATE_RE.test(String(telemetry?.windowFrom || '')) ? String(telemetry.windowFrom) : fallbackRange.from,
    end: ISO_DATE_RE.test(String(telemetry?.windowEnd || '')) ? String(telemetry.windowEnd) : fallbackRange.end,
  };
  const maxItems = Math.max(1, Math.min(1000, Number(limit || 200)));

  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const ytRows = store.sqlite.prepare(
      `SELECT channel_id, video_id, title, published_on, video_kind, playback_status, metadata_json
       FROM dayline_archive_videos
       WHERE platform = 'youtube'`,
    ).all();
    const rowById = new Map();
    let playableCount = 0;
    const excludedIds = new Set([
      ...(Array.isArray(telemetry?.filteredNonPublicIds) ? telemetry.filteredNonPublicIds : []),
      ...(Array.isArray(telemetry?.outOfWindowIds) ? telemetry.outOfWindowIds : []),
      ...Object.keys(fastCursor?.cumulativeStats?.nonPublicById || {}),
      ...(Array.isArray(fastCursor?.cumulativeStats?.outOfWindowIds) ? fastCursor.cumulativeStats.outOfWindowIds : []),
    ]);

    const knownListedIds = new Set([
      ...(Array.isArray(fastCursor?.cumulativeStats?.listedIds) ? fastCursor.cumulativeStats.listedIds : []),
      ...Object.keys(fastCursor?.pendingDetails || {}),
      ...(Array.isArray(telemetry?.detailMissingIds) ? telemetry.detailMissingIds : []),
    ]);

    for (const r of ytRows) {
      const vid = String(r.video_id || '').trim();
      if (!VIDEO_ID_RE.test(vid)) continue;
      let meta = {};
      try { meta = JSON.parse(r.metadata_json || '{}'); } catch { meta = {}; }
      rowById.set(vid, { row: r, meta });
      knownListedIds.add(vid);
      if (r.playback_status === 'withdrawn' || meta.withdrawn === true) {
        excludedIds.add(vid);
      } else if (['playable', 'restricted'].includes(String(r.playback_status || 'playable')) && r.published_on && !meta.isApproximate) {
        playableCount += 1;
      }
    }

    const missingMap = new Map();
    const pushMissing = (vid, candidate = {}) => {
      if (!VIDEO_ID_RE.test(vid) || excludedIds.has(vid)) return;
      const info = rowById.get(vid);
      const r = info?.row;
      const m = info?.meta || {};
      if (r?.playback_status === 'withdrawn' || m.withdrawn === true || m.isPrivate || m.unavailable) return;
      const missingFields = [];
      const hasExactPub = Boolean(m.publishedAt && !m.isApproximate && ISO_CLOCK_RE.test(String(m.publishedAt)));
      const hasAnyPub = Boolean(hasExactPub || r?.published_on);
      const hasDur = Number.isFinite(Number(m.durationSeconds)) && Number(m.durationSeconds) > 0;
      const hasTitle = Boolean((r?.title || m.title) && String(r?.title || m.title).trim() !== vid);
      if (!hasTitle) missingFields.push('title');
      if (!hasAnyPub) missingFields.push('publishedAt');
      else if (!hasExactPub || m.isApproximate) missingFields.push('exactPublishedAt');
      if (!hasDur) missingFields.push('durationSeconds');
      if (m.watchEnrichPending) missingFields.push('watchDetails');

      if (!missingMap.has(vid)) {
        missingMap.set(vid, {
          videoId: vid,
          channelId: String(candidate.channelId || m.channelId || r?.channel_id || streamer.youtubeChannelId || ''),
          url: String(candidate.url || m.url || (candidate.isShort || m.isShort ? `https://www.youtube.com/shorts/${vid}` : `https://www.youtube.com/watch?v=${vid}`)),
          title: String(m.title || r?.title || candidate.title || vid),
          isShort: Boolean(candidate.isShort ?? m.isShort ?? r?.video_kind === 'youtube_short'),
          fromStreamsTab: Boolean(candidate.fromStreamsTab ?? (r?.video_kind === 'youtube_full_replay')),
          approxPublishedAt: String(candidate.approxPublishedAt || m.approxPublishedAt || r?.published_on || ''),
          missingFields: missingFields.length ? missingFields : ['watchDetails'],
        });
      }
    };

    for (const [vid, pending] of Object.entries(fastCursor?.pendingDetails || {})) {
      pushMissing(vid, pending || {});
    }
    for (const vid of (Array.isArray(telemetry?.detailMissingIds) ? telemetry.detailMissingIds : [])) {
      pushMissing(String(vid || '').trim());
    }
    for (const [vid, { row, meta }] of rowById.entries()) {
      if (meta.withdrawn || row.playback_status === 'withdrawn') continue;
      if (!row.published_on || meta.isApproximate || meta.watchEnrichPending || !(Number(meta.durationSeconds) > 0)) {
        pushMissing(vid);
      }
    }

    const broadcastRows = store.sqlite.prepare(
      `SELECT source, record_id, local_date, title, category
       FROM broadcast_records
       WHERE local_date BETWEEN ? AND ?
         AND COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1
       ORDER BY local_date DESC, start_at DESC
       LIMIT 180`,
    ).all(windowRange.from, windowRange.end);

    const hasYoutube = Boolean(streamer.youtubeChannelId || streamer.youtubeVodChannelId);
    const needsChannelDiscovery = Boolean(
      hasYoutube && (!telemetry?.listingExhausted || telemetry?.feedOnly || playableCount === 0),
    );
    const knownMissingVideos = [...missingMap.values()].slice(0, maxItems);
    const packet = {
      schema: 'cva-dayline.youtube-missing.v1',
      generatedAt: new Date(nowMs).toISOString(),
      workspace: paths.root,
      streamer: {
        name: streamer.name || '',
        chzzkChannelId: streamer.channelId || '',
        youtubeChannelId: streamer.youtubeChannelId || '',
        youtubeVodChannelId: streamer.youtubeVodChannelId || '',
        youtubeUrl: streamer.youtubeUrl || '',
        youtubeVodUrl: streamer.youtubeVodUrl || '',
      },
      window: windowRange,
      telemetrySummary: {
        collectionTier: telemetry?.collectionTier || '',
        exhausted: Boolean(telemetry?.exhausted),
        listingExhausted: Boolean(telemetry?.listingExhausted),
        feedOnly: Boolean(telemetry?.feedOnly),
        providerBlocked: Boolean(telemetry?.providerBlocked),
        listedUniqueCount: Number(telemetry?.listedUniqueCount || knownListedIds.size),
        playableConfirmedCount: playableCount,
        totalMissingCandidates: missingMap.size,
      },
      needsChannelDiscovery,
      knownMissingVideos,
      broadcastsSample: broadcastRows.map((b) => ({
        broadcastKey: `record:${b.source}:${b.record_id}`,
        date: b.local_date,
        title: b.title || '',
        category: b.category || '',
      })),
    };

    if (outPath) {
      await writeJsonAtomic(outPath, packet);
    }
    return packet;
  } finally {
    store.close();
  }
}

export async function importLlmCollectedYoutubeVideos(workspaceDir, inputPayload, {
  verifyUnknownIds = true,
  recompute = true,
  fetchFn = globalThis.fetch,
  youtubeCacheDir = youtubeUserCache(),
  rootDir,
  nowMs = Date.now(),
} = {}) {
  let payload = inputPayload;
  if (typeof inputPayload === 'string') {
    payload = JSON.parse((await readFile(inputPayload, 'utf8')).replace(/^\uFEFF/, ''));
  }
  const items = Array.isArray(payload) ? payload : (Array.isArray(payload?.videos) ? payload.videos : null);
  if (!items) {
    throw new Error('INVALID_LLM_YOUTUBE_PAYLOAD');
  }

  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = await readJsonSafe(paths.configPath, {});
  const streamer = wsCfg?.streamer || {};
  const expectedChannels = new Set([streamer.youtubeChannelId, streamer.youtubeVodChannelId].filter(Boolean));
  const expectedHandles = new Set([
    extractHandleLower(streamer.youtubeUrl),
    extractHandleLower(streamer.youtubeVodUrl),
  ].filter(Boolean));
  const telemetryPath = join(paths.stateDir, 'youtube-sync-telemetry.json');
  const fastCursorPath = join(paths.stateDir, 'youtube-fast-cursor.json');
  const telemetry = await readJsonSafe(telemetryPath, {});
  const fastCursor = await readJsonSafe(fastCursorPath, null);

  const engine = await loadSharedEngine(rootDir);
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const existingRows = store.sqlite.prepare(
      `SELECT video_id, channel_id, playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'youtube'`,
    ).all();
    const existingById = new Map();
    const knownVerifiedListingIds = new Set([
      ...(Array.isArray(fastCursor?.cumulativeStats?.listedIds) ? fastCursor.cumulativeStats.listedIds : []),
      ...Object.keys(fastCursor?.pendingDetails || {}),
      ...(Array.isArray(telemetry?.detailMissingIds) ? telemetry.detailMissingIds : []),
    ]);
    for (const r of existingRows) {
      const vid = String(r.video_id || '').trim();
      let meta = {};
      try { meta = JSON.parse(r.metadata_json || '{}'); } catch { meta = {}; }
      existingById.set(vid, { row: r, meta });
      knownVerifiedListingIds.add(vid);
    }

    const validBroadcastKeys = new Set(
      store.sqlite.prepare(`SELECT source, record_id FROM broadcast_records`).all()
        .map((r) => `record:${r.source}:${r.record_id}`),
    );
    const chzzkVodRows = store.sqlite.prepare(
      `SELECT video_id FROM dayline_archive_videos WHERE platform = 'chzzk'`,
    ).all();
    for (const r of chzzkVodRows) {
      validBroadcastKeys.add(`chzzk:${r.video_id}`);
    }

    let pausedUntil = 0;
    try {
      pausedUntil = await youtubePauseUntil(paths.stateDir, nowMs, false, youtubeCacheDir);
    } catch {
      pausedUntil = 0;
    }
    let oembedBlocked = pausedUntil > nowMs;

    const accepted = [];
    const rejected = [];
    const linkPlans = [];
    let skippedCount = 0;

    for (const raw of items) {
      if (!raw || typeof raw !== 'object') {
        rejected.push({ videoId: '', reason: 'invalid_entry' });
        continue;
      }
      const videoId = String(raw.videoId || '').trim();
      if (!VIDEO_ID_RE.test(videoId)) {
        rejected.push({ videoId, reason: 'invalid_video_id' });
        continue;
      }

      const ex = existingById.get(videoId);
      if (ex?.row?.playback_status === 'withdrawn' || ex?.meta?.withdrawn === true || ex?.meta?.managerLocked === true) {
        skippedCount += 1;
        continue;
      }

      let oembedMeta = null;
      if (!knownVerifiedListingIds.has(videoId) && verifyUnknownIds) {
        if (oembedBlocked) {
          rejected.push({ videoId, reason: 'unverified_during_cooldown' });
          continue;
        }
        const check = await verifyYoutubeVideoViaOembed(videoId, { fetchFn });
        if (check.blocked) {
          oembedBlocked = true;
          rejected.push({ videoId, reason: 'oembed_blocked' });
          continue;
        }
        if (!check.ok) {
          rejected.push({ videoId, reason: check.notFound ? 'oembed_not_found' : (check.reason || 'oembed_failed') });
          continue;
        }
        const authorHandle = extractHandleLower(check.authorUrl);
        if (expectedHandles.size > 0 && authorHandle && !expectedHandles.has(authorHandle)) {
          rejected.push({ videoId, reason: 'external_channel' });
          continue;
        }
        oembedMeta = check;
      }

      const rawChannelId = String(raw.channelId || '').trim();
      const isReplayFlag = Boolean(raw.isReplayChannel || raw.videoKind === 'youtube_full_replay');
      const fallbackChannel = (isReplayFlag && streamer.youtubeVodChannelId)
        ? streamer.youtubeVodChannelId
        : (streamer.youtubeChannelId || streamer.youtubeVodChannelId || '');
      const resolvedChannelId = (rawChannelId && (!expectedChannels.size || expectedChannels.has(rawChannelId)))
        ? rawChannelId
        : (ex?.row?.channel_id || fallbackChannel);
      if (expectedChannels.size > 0 && resolvedChannelId && !expectedChannels.has(resolvedChannelId)) {
        rejected.push({ videoId, reason: 'external_channel' });
        continue;
      }

      const rawPubAt = String(raw.publishedAt || '').trim();
      const rawPubOn = String(raw.publishedOn || '').trim();
      const hasExactClock = ISO_CLOCK_RE.test(rawPubAt) && Number.isFinite(Date.parse(rawPubAt));
      const dateOnly = ISO_DATE_RE.test(rawPubOn)
        ? rawPubOn
        : (ISO_DATE_RE.test(rawPubAt) ? rawPubAt : '');
      const isShort = Boolean(
        raw.isShort === true
        || raw.videoKind === 'youtube_short'
        || /\/shorts\//i.test(String(raw.url || '')),
      );
      const videoKind = isShort
        ? 'youtube_short'
        : ((raw.videoKind === 'youtube_full_replay' || (streamer.youtubeVodChannelId && resolvedChannelId === streamer.youtubeVodChannelId))
            ? 'youtube_full_replay'
            : 'youtube_edit');
      const durationSeconds = parseDurationAny(raw.durationSeconds);
      const viewCountRaw = raw.viewCount ?? raw.metrics?.viewCount;
      const viewCount = Number.isFinite(Number(viewCountRaw)) && Number(viewCountRaw) >= 0 ? Math.round(Number(viewCountRaw)) : null;
      const title = String(raw.title || oembedMeta?.title || ex?.meta?.title || ex?.row?.title || videoId).trim();
      const description = typeof raw.description === 'string' ? raw.description.slice(0, 10_000) : undefined;
      const explicitBroadcastDate = ISO_DATE_RE.test(String(raw.explicitBroadcastDate || '')) ? String(raw.explicitBroadcastDate) : undefined;
      const url = isShort ? `https://www.youtube.com/shorts/${videoId}` : `https://www.youtube.com/watch?v=${videoId}`;

      const normalized = {
        platform: 'youtube',
        videoId,
        channelId: resolvedChannelId,
        url,
        title,
        ...(description !== undefined ? { description } : {}),
        thumbnailUrl: String(raw.thumbnailUrl || oembedMeta?.thumbnailUrl || ex?.meta?.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`),
        ...(hasExactClock ? { publishedAt: new Date(Date.parse(rawPubAt)).toISOString() } : {}),
        ...(dateOnly && !hasExactClock ? { publishedOn: dateOnly, isApproximate: true } : {}),
        ...(!hasExactClock && !dateOnly ? { isApproximate: true } : {}),
        ...(durationSeconds != null ? { durationSeconds } : {}),
        ...(explicitBroadcastDate ? { explicitBroadcastDate } : {}),
        isShort,
        videoKind,
        playbackStatus: 'playable',
        sourceId: 'llm_direct_collect',
        statsCheckedAt: new Date(nowMs).toISOString(),
        ...(viewCount != null ? {
          metrics: {
            viewCount,
            ...(viewCount === 0 ? { zeroConfirmed: true } : {}),
            likeCount: null,
            commentCount: null,
            sourceId: 'llm_direct_collect',
          },
        } : {}),
      };

      const matchedKeys = Array.isArray(raw.matchedBroadcastKeys)
        ? [...new Set(raw.matchedBroadcastKeys.map((k) => String(k || '').trim()).filter((k) => validBroadcastKeys.has(k)))]
        : [];
      if (matchedKeys.length > 0) {
        normalized.broadcastKeys = matchedKeys;
        linkPlans.push({
          videoId,
          broadcastKeys: matchedKeys,
          relation: videoKind === 'youtube_full_replay' ? 'broadcast_replay' : 'broadcast_edit',
        });
      }

      accepted.push({ normalized, hasDateInfo: Boolean(hasExactClock || dateOnly) });
    }

    let importedCount = 0;
    const clearedIds = new Set();
    if (accepted.length > 0) {
      await store.withTransaction(async () => {
        for (const entry of accepted) {
          const res = await upsertVideoSafely(store, entry.normalized, nowMs);
          if (res.skipped) {
            skippedCount += 1;
          } else {
            importedCount += 1;
            if (entry.hasDateInfo) clearedIds.add(entry.normalized.videoId);
          }
        }
      });

      if (engine.studioApi?.relinkVideoStudioOp) {
        for (const lp of linkPlans) {
          try {
            await engine.studioApi.relinkVideoStudioOp(store.DB, {
              platform: 'youtube',
              videoId: lp.videoId,
              broadcastKeys: lp.broadcastKeys,
              mode: 'match',
              relation: lp.relation,
            });
          } catch {
            // Keep metadata broadcastKeys even if studio relink rejects a specific relation.
          }
        }
      }
    }

    if (clearedIds.size > 0) {
      if (fastCursor && typeof fastCursor === 'object' && fastCursor.pendingDetails) {
        let cursorChanged = false;
        for (const vid of clearedIds) {
          if (Object.hasOwn(fastCursor.pendingDetails, vid)) {
            delete fastCursor.pendingDetails[vid];
            cursorChanged = true;
          }
        }
        if (cursorChanged) {
          fastCursor.updatedAt = new Date(nowMs).toISOString();
          await writeJsonAtomic(fastCursorPath, fastCursor).catch(() => {});
        }
      }
      if (telemetry && typeof telemetry === 'object') {
        const nextMissing = (Array.isArray(telemetry.detailMissingIds) ? telemetry.detailMissingIds : [])
          .filter((vid) => !clearedIds.has(String(vid)));
        const nextAttempts = Array.isArray(telemetry.tierAttempts) ? [...telemetry.tierAttempts] : [];
        nextAttempts.push({ tier: 'llm_direct', status: importedCount > 0 ? 'succeeded' : 'empty', importedCount });
        const nextTelemetry = {
          ...telemetry,
          updatedAt: new Date(nowMs).toISOString(),
          collectionTier: 'llm_direct',
          tierAttempts: nextAttempts,
          detailMissingIds: nextMissing,
          pendingDetails: nextMissing.length,
        };
        await mkdir(paths.stateDir, { recursive: true });
        await writeJsonAtomic(telemetryPath, nextTelemetry).catch(() => {});
      }
    }

    if (recompute !== false && importedCount > 0) {
      const ctx = { channelId: streamer.channelId || streamer.slug || 'streamer', workspaceDir: paths.root, nowMs, rootDir };
      await runVodMatchLite(store, ctx).catch(() => {});
      await computeAndSaveQuantitativeCurations(store, ctx).catch(() => {});
      await extractAndSaveActivities(store, ctx).catch(() => {});
    }

    if (importedCount > 0 && recompute !== false) {
      await refreshWorkspaceSeedSnapshot(paths.root, { rootDir }).catch(() => {});
    }

    return {
      ok: true,
      submittedCount: items.length,
      importedCount,
      skippedCount,
      clearedMissingCount: clearedIds.size,
      rejected,
    };
  } finally {
    store.close();
  }
}

function buildLlmDirectCollectPrompt(packet) {
  return [
    'You are the Tier 5 fallback collector for CVA-Dayline.',
    'Tiers 1-4 (Official YouTube API, yt-dlp, direct HTML script parser, public RSS) left incomplete YouTube coverage.',
    'STRICT SAFETY & ACCURACY RULES:',
    '- NEVER invent or hallucinate YouTube videoIds, publish timestamps, or durations.',
    '- NEVER attempt to bypass CAPTCHAs, /sorry/ pages, or login walls, and never use private cookies.',
    '- For each item in `knownMissingVideos`, return only verified/factually known fields. Omit `publishedAt` / `publishedOn` / `durationSeconds` if unknown rather than guessing.',
    '- Use `broadcastsSample` only when the video title or clues unambiguously identify the broadcast date or `broadcastKey`.',
    '- If `needsChannelDiscovery` is true and you have public search tools, you may also add real public YouTube videos from this streamer channel within `window`.',
    'Output ONLY a single valid JSON object matching:',
    '{"videos":[{"videoId":"11-char-id","title":"...","videoKind":"youtube_edit|youtube_full_replay|youtube_short","isShort":false,"publishedAt":"optional ISO+09:00 or Z","publishedOn":"optional YYYY-MM-DD","durationSeconds":null,"viewCount":null,"explicitBroadcastDate":"optional YYYY-MM-DD","matchedBroadcastKeys":["optional record:..."]}]}',
    '',
    'Input JSON:',
    JSON.stringify(packet),
  ].join('\n');
}

export async function runLlmYoutubeFallbackCollect(workspaceDir, {
  llm = 'auto',
  maxItems = 60,
  llmRunner = null,
  fetchFn = globalThis.fetch,
  youtubeCacheDir = youtubeUserCache(),
  skipOembed = false,
  timeoutMs = 240_000,
  rootDir,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const packet = await exportMissingYoutubeTargets(paths.root, { limit: maxItems, rootDir, nowMs });
  if (!packet.needsChannelDiscovery && packet.knownMissingVideos.length === 0) {
    return { ok: true, skipped: true, reason: 'no_missing_videos', packet };
  }

  let pausedUntil = 0;
  try {
    pausedUntil = await youtubePauseUntil(paths.stateDir, nowMs, false, youtubeCacheDir);
  } catch {
    pausedUntil = 0;
  }
  if (!skipOembed && pausedUntil <= nowMs && fetchFn === globalThis.fetch) {
    const needTitle = packet.knownMissingVideos.filter((v) => !v.title || v.title === v.videoId).slice(0, 20);
    for (const target of needTitle) {
      const check = await verifyYoutubeVideoViaOembed(target.videoId, { fetchFn });
      if (check.blocked) break;
      if (check.ok && check.title) {
        target.title = check.title;
        target.oembedAuthor = check.authorName;
      }
    }
  }

  let resolved;
  try {
    resolved = typeof llmRunner === 'function'
      ? { provider: String(llm || 'custom'), cmd: '' }
      : await resolveInstalledLlm(llm);
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      reason: String(err?.message || 'NO_HEADLESS_LLM_CLI_AVAILABLE'),
      missingExportAvailable: true,
      totalMissingCandidates: packet.telemetrySummary.totalMissingCandidates,
      needsChannelDiscovery: packet.needsChannelDiscovery,
    };
  }

  const prompt = buildLlmDirectCollectPrompt(packet);
  const rawResponse = typeof llmRunner === 'function'
    ? await llmRunner({ prompt, packet, provider: resolved.provider, workspace: paths.root })
    : await invokeHeadlessLlm(resolved, prompt, paths.root, { timeoutMs });
  const parsed = extractJsonFromLlmText(rawResponse);
  const importRes = await importLlmCollectedYoutubeVideos(paths.root, parsed, {
    verifyUnknownIds: true,
    recompute: true,
    fetchFn,
    youtubeCacheDir,
    rootDir,
    nowMs,
  });
  return {
    ...importRes,
    provider: resolved.provider,
    needsChannelDiscovery: packet.needsChannelDiscovery,
    missingCandidatesReviewed: packet.knownMissingVideos.length,
  };
}
