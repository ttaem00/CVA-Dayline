import { readProgress, writeProgress, retryDelay } from './youtube-retry.mjs';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import {
  excludedYoutubeListing, extractBalancedJsonAfter, extractYoutubeLikeCountFromWatchHtml,
  parseYoutubePlayerResponseHtml, scanYoutubeChannelTabsKeyless, youtubeListingStopReason,
} from './ytdlp-bootstrap.mjs';

const runFile = promisify(execFile);

// Probe only. The recap entry point decides whether a workspace tool may be prepared.
export async function installedYtDlp() {
  const python = process.env.DAYLINE_PYTHON;
  const asModule = python && isAbsolute(python);
  const binaryPath = asModule ? python : (process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  const execFileFn = (file, args, options) => runFile(file,
    asModule ? ['-I', '-m', 'yt_dlp', ...args] : args, { ...options, windowsHide: true });
  try {
    const { stdout } = await execFileFn(binaryPath, ['--ignore-config', '--version'], { timeout: 7000 });
    if (!/^\d{4}\.\d{1,2}\.\d{1,2}/.test(stdout)) return null;
    return { binaryPath, execFileFn, version: stdout.trim() };
  } catch {
    return null;
  }
}

// Only an instant with a timezone can put an upload on a KST calendar date.
function exactClock(value) {
  return typeof value === 'string' && /T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value)) ? value : '';
}

// Distinguish one video's visibility from a provider-wide refusal across
// metadata and both caption readers. Ambiguous sign-in requests stop the run.
export function playerRestriction({ status, reason = '', messages = [] } = {}) {
  const message = [reason, ...(Array.isArray(messages) ? messages : [])].join(' ');
  if (/not a bot|captcha|unusual traffic|too many requests|rate.limit|로봇|자동화된|비정상적인 트래픽|봇이/iu.test(message)) return 'provider';
  if (status === 'AGE_CHECK_REQUIRED' ||
      /age.restrict|confirm your age|private video|members.only|연령 제한|성인 인증|비공개 동영상|회원 전용/iu.test(message)) return 'video';
  if (status === 'LOGIN_REQUIRED') return 'provider';
  if ((status === 'ERROR' || status === 'UNPLAYABLE') &&
      /try again later|temporarily unavailable|잠시\s*(?:후|뒤)\s*다시|일시적(?:인)?\s*오류/iu.test(message)) return 'retry';
  return '';
}

// YouTube may serve the assignment as a window property or a JSON field.
export const playerMarker = /(?:\bytInitialPlayerResponse|["']ytInitialPlayerResponse["']\]?)\s*[:=]\s*(?=\{)/;

export const challenge = /<form[^>]+(?:\/sorry\/|id=["']captcha-form)|<title>[^<]*(?:unusual traffic|before you continue to youtube)/i;

function publicClock(html, micro) {
  const published = exactClock(micro?.publishDate);
  if (published) return published;
  // Itemprop attributes may appear in either order. Do not turn a private
  // upload clock into a publication time just because the dates look alike.
  for (const [tag] of html.matchAll(/<meta\s[^>]{1,1024}>/gi)) {
    if (!/\sitemprop\s*=\s*["']datePublished["']/i.test(tag)) continue;
    const value = exactClock(tag.match(/\scontent\s*=\s*["']([^"']+)["']/i)?.[1]);
    if (value) return value;
  }
  return micro?.publishDate ? '' : exactClock(micro?.uploadDate);
}

async function readPlayer(res, id, channelId, hasDate) {
  let remaining = 4_000_000;
  if (!res.body?.getReader) return parsePlayer((await res.text()).slice(0, remaining), id);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let html = '', start = -1, parsed;
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const offset = Math.max(0, html.length - 96);
      html += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.byteLength;
      if (!parsed) {
        if (start < 0) {
          const found = html.slice(offset).search(playerMarker);
          if (found >= 0) start = offset + found;
        }
        if (start < 0 || html.indexOf('</script>', Math.max(start, offset)) < 0) continue;
        parsed = parsePlayer(html, id);
        if (hasDate || parsed.detail?.channelId !== channelId || parsed.detail.publishedAt) return parsed;
      } else {
        const published = publicClock(html);
        if (published) {
          parsed.detail.publishedAt = published;
          return parsed;
        }
      }
      // Only an identified public video still missing a clock needs later HTML.
      // Keep enough of the previous chunk for a split datePublished meta tag.
      html = html.slice(-1032);
    }
    return parsed || parsePlayer(html, id);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parsePlayer(html, id) {
  const marker = html.match(playerMarker);
  if (!marker) {
    if (challenge.test(html)) {
      return { blocked: 'watch_restricted' };
    }
    return { failure: 'missing_player' };
  }
  const payload = html.slice(marker.index);
  const player = extractBalancedJsonAfter(payload, marker[0]);
  if (!player) return { failure: 'incomplete_player' };
  const status = player.playabilityStatus?.status;
  if (!status) return { failure: 'incomplete_player' };
  const restriction = playerRestriction(player.playabilityStatus);
  if (restriction === 'provider') return { blocked: 'watch_restricted' };
  if (restriction === 'video' || player.videoDetails?.isPrivate || player.microformat?.playerMicroformatRenderer?.isUnlisted) {
    return { detail: { unavailable: true } };
  }
  const details = player.videoDetails;
  const micro = player.microformat?.playerMicroformatRenderer;
  if (details?.videoId && details.videoId !== id) return { detail: { unavailable: true } };
  if (restriction === 'retry') return { failure: 'temporary_player' };
  if ((status === 'OK' || status === 'LIVE_STREAM_OFFLINE') &&
      (details?.isLive || details?.isUpcoming || micro?.liveBroadcastDetails?.isLiveNow)) {
    const owner = details?.channelId || micro?.externalChannelId;
    const temporary = details?.videoId === id && owner && (!micro?.externalChannelId || owner === micro.externalChannelId);
    return { detail: { unavailable: true, temporaryOwner: temporary ? owner : undefined } };
  }
  if (status !== 'OK') return { detail: { unavailable: true } };
  if (!details?.videoId || !(details.channelId || micro?.externalChannelId)) {
    return { failure: 'incomplete_player' };
  }
  const detail = parseYoutubePlayerResponseHtml('ytInitialPlayerResponse = ' + payload.slice(marker[0].length), id);
  if (!detail || detail.unavailable) return { detail };
  if (detail.likeCount == null) detail.likeCount = extractYoutubeLikeCountFromWatchHtml(html, { viewCount: detail.viewCount });
  const start = exactClock(detail.actualStartTime);
  detail.publishedAt = publicClock(html, micro) || start;
  detail.actualStartTime = start;
  return { detail };
}

async function fetchPlayer(fetchFn, id, channelId, hasDate) {
  try {
    const res = await fetchFn('https://www.youtube.com/watch?v=' + id + '&hl=ko', {
      credentials: 'omit', redirect: 'manual', headers: { 'Accept-Language': 'ko-KR,ko;q=0.9' },
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return await readPlayer(res, id, channelId, hasDate);
    try { await res.body?.cancel(); } catch { /* Keep the original HTTP status. */ }
    if (res.status >= 500 && res.headers?.has('retry-after')) return { blocked: 'watch_retry_after', retryAfterMs: retryDelay(res.headers,Date.now()) };
    if ([401, 403, 429].includes(res.status)) return { blocked: 'watch_' + res.status, retryAfterMs: retryDelay(res.headers,Date.now()) };
    if (res.status >= 300 && res.status < 400) return { blocked: 'watch_redirect' };
    if (res.status === 404 || res.status === 410) return { failure: 'missing_watch' };
    return { failure: res.status >= 500 ? 'server' : 'http' };
  } catch {
    return { failure: 'transport' };
  }
}

// Atom confirms the publication clock and description, the videos tab supplies
// the duration. Never infer a live start, or rely on a title overwritten by a merge.
function completeFeedEntry(feed, entry) {
  return feed?.playbackStatus === 'playable' && !feed.isShort && !entry.isShort && !entry.fromShortsTab &&
    (!entry.playbackStatus || entry.playbackStatus === 'playable') &&
    (!entry.publishedAt || entry.publishedAtApproximate || entry.isApproximate ||
      Date.parse(entry.publishedAt) === Date.parse(feed.publishedAt)) &&
    entry.fromStreamsTab === false && (!entry.liveStatus || entry.liveStatus === 'not_live') &&
    !entry.actualStartTime && Number.isSafeInteger(entry.durationSeconds) && entry.durationSeconds > 0 &&
    feed.description?.trim() && feed.title && feed.title !== feed.videoId && feed.title === entry.title;
}

export async function collectYoutubeArchive({
  channels, cutoffMs, nowMs, fetchFn, automatic = false, includeShorts = false, existing, parseFeed, classify, vodChannelId, scan, tabCache, sweepStartedAt, progressPath, endMs = nowMs, onReplayListing, onPartialReplayListing,
  onBlocked, deferCommit = false,
}) {
  // Injected transports (including offline tests) do not start external processes.
  const runner = !scan && fetchFn === globalThis.fetch ? await installedYtDlp() : null;
  const scanTabs = scan ?? (runner ? options => scanYoutubeChannelTabsKeyless({ ...options, ...runner, includeShorts: Boolean(includeShorts) }) : null);
  const items = new Map();
  const warnings = [];
  let limited = false;
  let stopReason = '';
  const restrictedVideoIds = new Set();
  let partialListing = false;
  let retryAfterMs = 0;
  let blockedUntilMs;
  async function stop(reason) {
    if (limited) return;
    limited = true;
    stopReason = reason;
    // Persist the provider deadline before even a listing or queue write can fail.
    blockedUntilMs = await onBlocked?.(retryAfterMs);
  }
  let missing = 0;
  let reused = 0;
  let feedTabReused = 0;
  let reusedListings = 0;
  let pendingDateChecks = 0;
  if (!scanTabs) warnings.push('설치된 yt-dlp를 찾지 못해 최근 공개 피드만 확인했습니다.');
  // Persist only queue decisions. Playable titles, clocks and source links stay in
  // the archive database. A different channel, year or job starts a fresh sweep.
  const key = JSON.stringify([channels, cutoffMs, sweepStartedAt]);
  const saved = automatic && progressPath && sweepStartedAt && await readProgress(progressPath);
  const progress = saved?.key === key && saved.checks && saved.limits ? saved : {key, checks:{}, limits:{}};
  const checks = progress.checks;
  const relisted = new Set();
  const recoveries = new Map();
  let checked = 0, pendingDetails = 0, nextRetryAt = 0, retried = false;
  function defer(id, hasDate, retryAt) {
    if (!retryAt) {
      const misses = (checks[id]?.misses || 0) + 1;
      retryAt = nowMs + Math.min(24,2 ** misses) * 3600000;
      checks[id] = checks[id]?.watchRecheck
        ? {...checks[id], misses, retryAt} : {misses, retryAt};
    }
    if (!nextRetryAt || nextRetryAt > retryAt) nextRetryAt = retryAt;
    pendingDetails++;
    if (!hasDate) pendingDateChecks++;
  }
  const annual = automatic && sweepStartedAt;
  if (annual) progress.tabRetries ??= {};
  const feedsByChannel = new Map();
  for (const channelId of new Set(channels)) {
    if (limited) break;
    // During a long backfill keep the channel snapshot for one day. Re-reading
    // the feed and every playlist page every half hour needlessly hits YouTube.
    const snapshot = automatic && sweepStartedAt && tabCache?.get(channelId);
    if (snapshot?.key === key && nowMs >= snapshot.at && nowMs - snapshot.at < 86400000) {
      feedsByChannel.set(channelId,new Map(snapshot.feeds));
      continue;
    }
    const feeds = new Map();
    try {
      const res = await fetchFn(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
        { credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(15000) });
      if (!res.ok) retryAfterMs = Math.max(retryAfterMs, retryDelay(res.headers,nowMs));
      if (res.status >= 500 && res.headers?.has('retry-after')) await stop('feed_retry_after');
      if ([401, 403, 429].includes(res.status)) await stop('feed_' + res.status);
      if (res.status >= 300 && res.status < 400) await stop('feed_redirect');
      if (!res.ok) {
        try { await res.body?.cancel(); } catch { /* Retain the original response. */ }
        if (limited) break;
        throw new Error('FEED_UNAVAILABLE');
      }
      const xml = await res.text();
      if (!/<(?:feed|entry)\b/i.test(xml)) {
        if (!challenge.test(xml)) throw new Error('FEED_UNAVAILABLE');
        await stop('feed_restricted');
        break;
      }
      for (const item of parseFeed(xml, channelId)) {
        if (!includeShorts && (item.isShort || item.videoKind === 'youtube_short' || /\/shorts\//i.test(String(item.url || '')))) continue;
        if (item.channelId === channelId && exactClock(item.publishedAt) && !item.publishedAtApproximate && !item.isApproximate) {
          feeds.set(item.videoId, item);
        }
      }
      if (!feeds.size) warnings.push('유튜브 공개 피드에 확인할 수 있는 영상이 없습니다.');
    } catch (error) {
      if (limited) throw error; // Never hide a failed cooldown write as an RSS miss.
      if (!scanTabs) partialListing = true;
      warnings.push('일부 유튜브 공개 피드를 가져오지 못했습니다.');
    }

    feedsByChannel.set(channelId, feeds);
  }

  // Fetch both feeds before walking older uploads, alternating channels so a long
  // edit archive cannot crowd out all replay evidence on a partial run.
  const lists = [];
  let replayIndex;
  let missingFromList = 0, recheckList = 0;
  for (const [channelId, feeds] of feedsByChannel) {
    const listing = new Map(feeds);
    const complete = new Set();
    let truncatedTabs = [];
    const limit = progress.limits[channelId] || (automatic && sweepStartedAt ? 120 : 600);
    if (scanTabs && !limited) {
      // Keep the snapshot clock fixed while expanding or repairing a partial listing.
      const fingerprint = tabCache && (feeds.size || sweepStartedAt) && JSON.stringify([cutoffMs,
        ...Array.from(feeds.values(),v => [v.videoId,v.publishedAt,v.title,v.description])]);
      const prior = automatic && fingerprint && tabCache.get(channelId);
      const fresh = prior && prior.fingerprint === fingerprint && nowMs >= prior.at &&
        (annual ? prior.key === key && nowMs - prior.at < 86400000 : nowMs - prior.at < 75 * 60_000);
      const reuse = fresh && prior.limit === limit && prior.result;
      const pages = annual && (fresh && prior.pages || new Map());
      const retries = annual && (progress.tabRetries[channelId] ??= {});
      const result = reuse || await scanTabs({channelId, cutoffMs, maxPlaylistItems:limit, annualScan:true,
        includeShorts:Boolean(includeShorts), ...(annual ? {pageCache:pages, tabRetries:retries, nowMs} : {})});
      truncatedTabs = result.truncatedTabs || [];
      if (reuse) reusedListings++;
      else if (tabCache) {
        const complete = !result.tabErrors?.length;
        if (fingerprint && (annual || (complete && result.entries.length))) {
          tabCache.set(channelId,{fingerprint, at:annual && fresh ? prior.at : nowMs,
            result:complete ? result : null, limit,key,feeds:[...feeds],pages});
        } else tabCache.delete(channelId);
      }
      if (result.tabErrors?.length) {
        partialListing = true;
        for (const error of result.tabErrors) {
          if (Number.isSafeInteger(error.retryAfterMs)) retryAfterMs = Math.max(retryAfterMs, error.retryAfterMs);
          const due = retries?.[error.tab]?.retryAt;
          if (due > nowMs && (!nextRetryAt || due < nextRetryAt)) nextRetryAt = due;
        }
        warnings.push('유튜브 영상 또는 라이브 목록을 일부 가져오지 못했습니다.');
      }
      const refused = result.tabErrors?.map(e => e.stopReason || youtubeListingStopReason(e.error)).find(Boolean);
      if (refused) await stop(refused);
      const excluded = new Set(result.excludedVideoIds);
      const temporary = new Set(result.temporaryVideoIds);
      for (const entry of result.entries) {
        if (entry.channelId !== channelId || !/^[\w-]{11}$/.test(entry.videoId)) continue;
        if (!includeShorts && (entry.isShort || entry.fromShortsTab || /\/shorts\//i.test(String(entry.url || '')))) continue;
        if (excludedYoutubeListing(entry.availability, entry.liveStatus)) {
          if (excludedYoutubeListing(entry.availability)) temporary.delete(entry.videoId);
          else if (!excluded.has(entry.videoId)) temporary.add(entry.videoId);
          excluded.add(entry.videoId);
          continue;
        }
        const key = channelId + '/' + entry.videoId;
        if (!reuse && checks[key]?.temporary && !excluded.has(entry.videoId) && !result.tabErrors?.length) {
          delete checks[key];
        }
        if (checks[key]?.watchRecheck && !result.tabErrors?.length) relisted.add(key);
        const feed = feeds.get(entry.videoId);
        if (completeFeedEntry(feed, entry)) complete.add(entry.videoId);
        else complete.delete(entry.videoId);
        listing.set(entry.videoId, { ...entry, ...feed,
          isShort:Boolean(entry.fromShortsTab || entry.isShort || feed?.isShort) });
      }
      for (const id of excluded) {
        if (!/^[\w-]{11}$/.test(id)) continue;
        // Keep a stale playable row out of caption-only batches, without editing it.
        const key = channelId + '/' + id;
        if (!temporary.has(id)) checks[key] = {unavailable:true};
        else if (!checks[key]?.unavailable) checks[key] = {unavailable:true, temporary:true};
        listing.delete(id);
        feeds.delete(id);
      }
      if (annual && !limited && !result.tabErrors?.length) {
        // Channel tabs can shift while a long job sleeps. Never request a
        // vanished URL directly or let one disappearing row certify the year.
        for (const [id, decision] of Object.entries(checks)) {
          if (!id.startsWith(channelId + '/') || !(decision.queued || decision.retryAt)) continue;
          const videoId = id.slice(channelId.length + 1);
          // A stale RSS row alone must not trigger another request for a vanished page.
          if (decision.watchRecheck && !relisted.has(id)) listing.delete(videoId);
          if (listing.has(videoId)) {
            delete decision.absentSince;
            continue;
          }
          if (existing.get(videoId)?.playback_status === 'withdrawn') {
            checks[id] = {unavailable:true};
            continue;
          }
          decision.absentSince ??= nowMs;
          const due = decision.absentSince + 86400000;
          if (nowMs < due) {
            recheckList++;
            if (!nextRetryAt || due < nextRetryAt) nextRetryAt = due;
          } else missingFromList++;
        }
      }
      if (channelId === vodChannelId && !limited) {
        // Apply any player restrictions discovered during this batch before saving titles.
        const failed = new Set((result.tabErrors || []).map(error => error.tab));
        if (!failed.size && !truncatedTabs.length) {
          replayIndex = {save:onReplayListing, rows:[...listing.values()], reuse};
        } else if (!reuse && onPartialReplayListing) {
          if (truncatedTabs.length) {
            replayIndex = {save:onPartialReplayListing, rows:[...listing.values()]};
          } else if (failed.size === 1 && (failed.has('videos') || failed.has('streams'))) {
            const fromStreams = failed.has('videos');
            const rows = [...listing.values()].filter(entry =>
              !entry.isShort && !entry.fromShortsTab && entry.fromStreamsTab === fromStreams);
            if (rows.length) replayIndex = {save:onPartialReplayListing, rows};
          }
        }
      }
    }
    // Keep the date boundary independent per tab. A pinned old upload must not end the scan.
    let entries = [...listing.values()];
    // RSS already has exact dates. Resolve the rest of the playlist before
    // optional enrichment of known rows. Keep each tab's natural order intact.
    if (automatic && sweepStartedAt) {
      const videos = [], streams = [], shorts = [], recent = [];
      for (const entry of entries) {
        if (feeds.has(entry.videoId)) recent.push(entry);
        else if (entry.fromShortsTab) shorts.push(entry);
        else (entry.fromStreamsTab ? streams : videos).push(entry);
      }
      entries = [];
      for (let i=0; i<Math.max(videos.length,streams.length); i++) {
        if (videos[i]) entries.push(videos[i]);
        if (streams[i]) entries.push(streams[i]);
      }
      entries.push(...shorts, ...recent);
      // Rotate expired retries by deadline, leaving new uploads and the
      // eight-item cutoff in place. A failing first row can recur for days.
      const due = entry => checks[channelId + '/' + entry.videoId]?.retryAt;
      const retries = entries.filter(entry => due(entry) <= nowMs);
      if (retries.length > 1) {
        retries.sort((a,b) => due(a) - due(b));
        let i = 0;
        entries = entries.map(entry => due(entry) <= nowMs ? retries[i++] : entry);
      }
    }
    lists.push({ channelId, feeds, complete, entries, truncatedTabs, limit, past: { videos: 0, streams: 0, shorts: 0 }, cursor: 0 });
  }
  // Alternate cited uploads already in the official list with normal replay discovery.
  const replay = lists.find(source => source.channelId === vodChannelId);
  const pending = new Map(replay?.entries.map(entry => [entry.videoId, entry]));
  const cited = new Set();
  // The matcher also uses this module for yt-dlp detection. Load its parser only when needed.
  const { editSourceList } = pending.size && lists.length > 1 ? await import('./vodmatch-lite.mjs') : {};
  function prioritizeSources(video) {
    if (!editSourceList || video.channelId === vodChannelId || video.videoKind !== 'youtube_edit' ||
        !video.description || (video.playbackStatus && video.playbackStatus !== 'playable')) return;
    const sources = editSourceList(video.description);
    if (!sources || sources.invalid || sources.ids.size) return;
    for (const id of sources.youtube) {
      const entry = pending.get(id);
      // Citation priority applies to discovery, never to an item's retry clock.
      if (entry && !entry.isShort && !entry.fromShortsTab && !checks[vodChannelId + '/' + id]?.retryAt) cited.add(entry);
    }
  }
  let promotedLast = false;
  const failures = {};
  let retries = 0;
  let consecutiveFailures = 0;
  let nextWatchAt = 0;
  let metadataStopped = false;
  let deferred = false;
  let lookups = 0;
  const lookupLimit = automatic ? 1 : 12;
  // The automatic slot is shared. Rotate even across process restarts.
  let turn = lists.findIndex(s => s.channelId === progress.lastChannel) + 1;
  async function worker() {
    while (lists.some(source => source.cursor < source.entries.length)) {
      const source = lists[turn % lists.length];
      // An annual batch gets one watch request. Pass over cached rows on
      // the selected channel before yielding that request to another channel.
      if (source.cursor >= source.entries.length) {
        turn++;
        continue;
      }
      if (!annual || lookups) turn++;
      const { channelId, feeds, past } = source;
      let entry = source.entries[source.cursor];
      let promoted = false;
      if (source === replay) {
        if (!promotedLast && source.cursor >= (automatic && sweepStartedAt ? 0 : feeds.size) && cited.size && !cited.has(entry)) {
          entry = cited.values().next().value;
          promoted = true;
        }
        pending.delete(entry.videoId);
        cited.delete(entry);
        promotedLast = promoted;
        while (source.cursor < source.entries.length && !pending.has(source.entries[source.cursor].videoId)) source.cursor++;
      } else source.cursor++;
      const { videoId } = entry;
      const tab = entry.fromShortsTab ? 'shorts' : entry.fromStreamsTab ? 'streams' : 'videos';
      const id = channelId + '/' + videoId;
      const decision = checks[id];
      const recheck = decision?.watchRecheck;
      if ((decision?.unavailable && !recheck) || items.has(videoId)) continue;
      const feed = feeds.get(videoId);
      const listedDate = !entry.publishedAtApproximate && !entry.isApproximate && exactClock(entry.publishedAt);
      // A verified in-range date or a real retry takes precedence over tab order.
      if (past[tab] >= 8 && !feed && !decision?.retryAt &&
          !(listedDate && Date.parse(listedDate) >= cutoffMs && Date.parse(listedDate) <= endMs)) {
        if (decision?.queued) delete checks[id];
        continue;
      }
      if (decision?.queued) delete checks[id];
      const replayListing = entry.fromStreamsTab || entry.liveStatus === 'was_live';
      if (automatic && feed && !recheck) {
        const published = Date.parse(feed.publishedAt);
        if (published < cutoffMs || published > endMs) {
          // An upload can leave the short RSS feed while the annual job is
          // still running. Never freeze a scheduled or provisional live date.
          if (annual && published <= nowMs && !replayListing) checks[id] = {outside:published, fromFeed:true};
          else if (decision?.fromFeed) delete checks[id];
          continue;
        }
      }
      if (decision?.outside) {
        const changed = feed || (decision.fromFeed && (replayListing ||
          (listedDate && Date.parse(listedDate) !== decision.outside) ||
          (decision.outside >= cutoffMs && decision.outside <= endMs)));
        if (!changed) {
          if (!promoted) past[tab] = decision.outside < cutoffMs ? past[tab] + 1 : 0;
          continue;
        }
        delete checks[id];
      }
      const row = existing.get(videoId);
      if (row?.playback_status === 'withdrawn') continue;
      let cached;
      try { cached = row && JSON.parse(row.metadata_json || '{}'); }
      catch { missing++; continue; } // Keep unreadable rows intact, including possible manual locks.
      if (cached && (cached.managerLocked || cached.withdrawn ||
          (cached.channelId && cached.channelId !== channelId) || (cached.videoId && cached.videoId !== videoId))) continue;
      const trusted = cached?.channelId === channelId && !cached.publishedAtApproximate && !cached.isApproximate &&
        exactClock(cached.publishedAt);
      const listedViews = entry.metrics?.viewCount ?? entry.viewCount;
      function reuseCached() {
        reused++;
        const published = Date.parse(trusted);
        if (!(published >= cutoffMs && published <= endMs)) return;
        if (!row.playback_status || row.playback_status === 'playable') prioritizeSources(cached);
        if (Number.isSafeInteger(listedViews) && listedViews > 0) {
          items.set(videoId, { platform: 'youtube', channelId, videoId, observationOnly: true,
            sourceId: entry.metrics ? 'rss_public' : 'ytdlp_backfill', metrics: { viewCount: listedViews } });
        }
      }
      // Resume interrupted runs at the first missing video. An unchanged
      // channel feed can refresh view counts without re-fetching the player.
      const sameFeed = feed && trusted && Date.parse(feed.publishedAt) === Date.parse(trusted) &&
        cached.title === feed.title && cached.description && cached.description === feed.description;
      const missingStart = replayListing && !cached?.actualStartTime;
      // A queued row may carry an RSS title and a tab duration without a
      // verified player. Only a complete feed/tab agreement can clear it below.
      if (trusted && !decision?.queued && !decision?.retryAt &&
          (decision?.done || (cached.durationSeconds > 0 && !missingStart && (!feed || sameFeed)))) {
        reuseCached();
        if (!feed && !promoted) past[tab] = Date.parse(trusted) < cutoffMs ? past[tab] + 1 : 0;
        continue;
      }
      const hasDate = feed || listedDate || trusted;
      const useFeed = !recheck && (!row || (automatic && trusted && sameFeed)) && source.complete.has(videoId);
      // Reserve capacity for unseen uploads even when many retry clocks expire together.
      if (decision?.retryAt && (decision.retryAt > nowMs || progress.reserveNew || (recheck && !relisted.has(id)))) {
        defer(id,hasDate,Math.max(nowMs,decision.retryAt));
        if (!promoted && !feed) past[tab] = 0;
        continue;
      }
      const needsPlayer = scanTabs && !useFeed && (recheck || !entry.isShort || (automatic && !hasDate));
      if (annual && needsPlayer && !decision?.retryAt) checks[id] = {queued:true};
      if (lookups + retries >= lookupLimit && !metadataStopped && !limited && needsPlayer) {
        metadataStopped = true;
        deferred = true;
      }
      if ((limited || metadataStopped) && needsPlayer) {
        pendingDetails++;
        source.budgetExhausted = true;
      }
      if ((limited || metadataStopped) && !hasDate) {
        if (!promoted && !feed) past[tab] = 0;
        pendingDateChecks++;
        continue;
      }
      let detail;
      if (needsPlayer && !limited && !metadataStopped) {
        // As in the public watch-description collector, space requests across
        // channels instead of starting two at once, especially after a miss.
        if (fetchFn === globalThis.fetch) {
          const now = Date.now();
          const start = Math.max(now, nextWatchAt);
          nextWatchAt = start + (consecutiveFailures || automatic ? 6000 : 2500);
          if (start > now) await wait(start - now);
        }
        lookups++;
        progress.lastChannel = channelId;
        retried = Boolean(decision?.retryAt);
        let result = limited || metadataStopped ? {} : await fetchPlayer(fetchFn, videoId, channelId, hasDate);
        // Share a small retry budget across both channels. Never follow a
        // redirect, retry a denial, or turn a private video into a feed row.
        if (!automatic && !limited && !metadataStopped && lookups + retries < lookupLimit && retries < 2 && ['transport', 'server', 'incomplete_player'].includes(result.failure)) {
          retries++;
          await wait(1000);
          if (!limited && !metadataStopped) {
            failures[result.failure] = (failures[result.failure] || 0) + 1;
            result = await fetchPlayer(fetchFn, videoId, channelId, hasDate);
          }
        }
        if (result.blocked) {
          retryAfterMs = Math.max(retryAfterMs, result.retryAfterMs || 0);
          await stop(result.blocked);
        }
        // A watch page can disappear before the playlist updates. Keep it out
        // of captions and replay hints until independently checked the next day.
        if (annual && result.failure === 'missing_watch') {
          if (recheck) {
            checks[id] = {unavailable:true, missingFromWatch:true};
            checked++;
          } else {
            const retryAt = nowMs + 86400000;
            checks[id] = {unavailable:true, watchRecheck:true, retryAt};
            defer(id,hasDate,retryAt);
          }
          if (!promoted && !feed) past[tab] = 0;
          continue;
        }
        detail = result.detail;
        if (result.failure) {
          failures[result.failure] = (failures[result.failure] || 0) + 1;
          if (++consecutiveFailures >= 5) metadataStopped = true;
        } else consecutiveFailures = 0;
      }
      if (detail?.unavailable || (detail && (detail.videoId !== videoId || detail.channelId !== channelId))) {
        checks[id] = detail.temporaryOwner === channelId ? {unavailable:true, temporary:true} : {unavailable:true};
        checked++;
        missing++;
        continue;
      }
      const publishedAt = feed?.publishedAt || detail?.publishedAt || trusted || listedDate;
      const publishedMs = Date.parse(publishedAt);
      if (automatic && !metadataStopped && needsPlayer && !limited) {
        if (!detail || !Number.isFinite(publishedMs)) defer(id,hasDate);
        else {
          checked++;
          if (recheck) recoveries.set(id,decision);
          checks[id] = {done:true};
        }
      }
      if (!promoted && !feed) past[tab] = publishedMs < cutoffMs ? past[tab] + 1 : 0;
      if (recheck && !detail) continue;
      // A feed or listing by itself cannot undo a stored playback restriction.
      if (!detail && ((row?.playback_status && row.playback_status !== 'playable') ||
          (cached?.playbackStatus && cached.playbackStatus !== 'playable'))) continue;
      // Missing fields are not evidence that a saved clock, title or
      // description was removed. Keep the original match and refresh views only.
      if (trusted && (cached.durationSeconds || cached.actualStartTime || cached.description || cached.title) &&
          (!detail || (cached.durationSeconds && !detail.durationSeconds) ||
           (cached.actualStartTime && !detail.actualStartTime) ||
           (cached.description && !detail.description && !feed?.description) ||
           (cached.title && detail.title === videoId))) {
        reuseCached();
        continue;
      }
      if (!Number.isFinite(publishedMs)) {
        if (limited || metadataStopped) pendingDateChecks++;
        else missing++;
        continue;
      }
      if (publishedMs < cutoffMs || publishedMs > endMs) {
        checks[id] = {outside:publishedMs};
        continue;
      }
      if (detail && (!progress.oldest || publishedMs < progress.oldest)) progress.oldest = publishedMs;
      const video = {
        ...entry, ...detail, videoId, channelId, platform: 'youtube', publishedAt,
        description: detail?.description || feeds.get(videoId)?.description || entry.description || '',
        publishedAtApproximate: false, publicationFromFeed: Boolean(feed), sourceId: detail ? 'public_watch' : feeds.has(videoId) ? 'rss_public' : 'ytdlp_backfill',
        url: entry.isShort ? `https://www.youtube.com/shorts/${videoId}` : `https://www.youtube.com/watch?v=${videoId}`,
      };
      video.videoKind = classify({ ...video, vodChannelId });
      if (!includeShorts && (video.videoKind === 'youtube_short' || video.isShort)) continue;
      prioritizeSources(video);
      video.searchText = [video.title, video.description].filter(Boolean).join('\n');
      const views = detail?.viewCount || listedViews;
      if (Number.isSafeInteger(views) && views > 0) video.metrics = { viewCount: views };
      if (useFeed) feedTabReused++;
      items.set(videoId, video);
    }
  }
  if (fetchFn === globalThis.fetch || automatic) await worker();
  else await Promise.all([worker(), worker()]);
  // Previously restricted items may no longer be present on any public tab.
  let missingFromWatch = 0;
  for (const [id, decision] of Object.entries(checks)) {
    if (decision?.missingFromWatch) missingFromWatch++;
    if (decision?.unavailable) restrictedVideoIds.add(id.split('/')[1]);
  }
  if (replayIndex?.save) {
    const allowed = replayIndex.rows.filter(row => !restrictedVideoIds.has(row.videoId));
    if (!replayIndex.reuse || recoveries.size || allowed.length !== replayIndex.rows.length) await replayIndex.save(allowed);
  }
  let truncated = false, expanding = false;
  for (const source of lists) {
    if (!source.truncatedTabs.some(tab => source.past[tab] < 8)) continue;
    truncated = true;
    if (!limited && !source.budgetExhausted && automatic) {
      progress.limits[source.channelId] = source.limit + (source.limit < 600 ? 240 : 600);
      expanding = true;
    }
  }
  let commitCatalog;
  if (annual && progressPath) {
    progress.reserveNew = retried && metadataStopped && Object.values(checks).some(row => row.queued && !row.absentSince);
    // A crash before SQLite upsert must not turn a stale RSS row into a
    // verified one, or let a vanished upload disappear from the retry queue.
    const pending = {};
    if (deferCommit) {
      for (const item of items.values()) {
        if (item.observationOnly) continue;
        const id = item.channelId + '/' + item.videoId;
        if (!checks[id] || checks[id].done) pending[id] = recoveries.get(id) || {queued:true};
      }
    }
    if (Object.keys(pending).length) {
      await writeProgress(progressPath, {...progress, checks:{...checks, ...pending}});
      commitCatalog = () => writeProgress(progressPath, progress);
    } else await writeProgress(progressPath,progress);
  }
  if (truncated) warnings.push('연간 범위에 포함될 수 있는 이전 영상 목록이 남았습니다.');
  if (recheckList) warnings.push('목록에서 사라진 영상 ' + recheckList + '편은 다음 공개 목록에서 다시 확인합니다.');
  if (missingFromList) warnings.push('두 차례 공개 목록에서 확인하지 못한 영상 ' + missingFromList + '편은 검토가 필요합니다.');
  if ((automatic && pendingDetails) || truncated || recheckList) deferred = true;
  if (missingFromWatch) warnings.push('목록에는 있지만 두 차례 재생 페이지가 열리지 않은 영상 ' + missingFromWatch + '편은 검토가 필요합니다.');
  const exhausted = Boolean(scanTabs && !missingFromWatch && !missingFromList && !partialListing && !limited && !deferred && !pendingDateChecks && !metadataStopped);
  if (!limited && restrictedVideoIds.size) warnings.push('공개 여부를 확인하지 못한 영상은 건너뜁니다. 다른 공개 영상의 자막은 별도로 확인합니다.');
  else if (limited) warnings.push('유튜브 응답 제한으로 추가 조회를 중지했습니다. 다음 실행에서 이어서 확인할 수 있습니다.');
  else if (deferred) warnings.push('다음 묶음에서 확인할 영상이 남아 있습니다.');
  else if (metadataStopped) warnings.push('영상 상세 정보를 연속해서 읽지 못해 상세 조회를 멈췄습니다. 이미 확인한 공개 영상은 자막을 대조합니다.');
  if (pendingDateChecks) warnings.push(`목록에 있는 영상 ${pendingDateChecks}개는 게시일을 확인한 뒤 달력에 반영할 수 있습니다.`);
  if (missing) warnings.push(`채널·공개 상태·게시일을 확인할 수 없는 영상 ${missing}개는 제외했습니다.`);
  return {
    items: [...items.values()], warnings, limited, reused, feedTabReused, pendingDateChecks,
    ...(commitCatalog ? {commitCatalog} : {}),
    ...(blockedUntilMs ? {blockedUntilMs} : {}),
    listed:lists.reduce((n,s) => n + s.entries.length,0), checked, pendingDetails, exhausted,
    ...(recheckList ? {recheckList} : {}),
    ...(missingFromList ? {missingFromList} : {}),
    ...(missingFromWatch ? {missingFromWatch} : {}),
    ...(truncated ? {truncated,expanding} : {}),
    watchAttempts:lookups + retries,
    ...(nextRetryAt && !metadataStopped && !truncated ? {nextRetryAt} : {}),
    ...(progress.oldest ? {oldestChecked:new Date(progress.oldest).toISOString()} : {}),
    ...(deferred ? {deferred} : {}),
    ...(reusedListings ? {reusedListings} : {}),
    ...(retryAfterMs ? {retryAfterMs} : {}),
    // Even a valid feed can only establish the most recent uploads. Preserve
    // this distinction when the tab reader isn't available on a new machine.
    ...(!scanTabs && !limited ? { feedOnly: true } : {}),
    providerBlocked: limited, ...(partialListing ? { partialListing } : {}),
    ...(restrictedVideoIds.size ? { restrictedVideoIds: [...restrictedVideoIds] } : {}),
    ...(stopReason ? { stopReason } : metadataStopped && !deferred ? { stopReason: 'metadata_unavailable' } : {}),
    ...(retries || Object.keys(failures).length ? { metadataFailures: failures, metadataRetries: retries } : {}),
    mode: scanTabs ? 'public_watch' : 'rss_public',
    enrichedCount: [...items.values()].filter(v => v.sourceId === 'public_watch').length,
  };
}
