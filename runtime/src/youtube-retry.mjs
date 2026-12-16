import { createConnection, createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const minute = 60_000;
const spacing = 30 * minute;

// A new restriction overrides an older playable row only in this channel's sweep.
export async function catalogRestrictions(stateDir, streamer, from, startedAt) {
  const blocked = new Set();
  if (!startedAt) return blocked;
  const saved = await readProgress(join(stateDir,'youtube-catalog.json'));
  const channels = [streamer.youtubeChannelId,streamer.youtubeVodChannelId].filter(Boolean);
  if (saved?.key !== JSON.stringify([channels,Date.parse(from+'T00:00:00+09:00'),startedAt])) return blocked;
  for (const [key,decision] of Object.entries(saved.checks || {})) {
    const [owner,id] = key.split('/');
    if (decision?.unavailable && channels.includes(owner) && id) blocked.add(id);
  }
  return blocked;
}

export function youtubeUserCache() {
  const root = process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || join(homedir(),'.cache');
  return join(root,'CVA-Dayline','cache');
}

export function retryDelay(headers, now) {
  const value = headers?.get('retry-after')?.trim();
  if (!value) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

// The OS releases the local pipe on exit. There is no HTTP port or command protocol.
// The state folder may not exist yet. Resolve its nearest existing ancestor so
// a junction and its target share one collector before and after first save.
async function slotPath(key) {
  let root = resolve(key);
  const tail = [];
  for (;;) {
    try { root = await realpath(root); break; }
    catch (error) {
      if (error.code !== 'ENOENT' || root === dirname(root)) throw error;
      tail.unshift(basename(root));
      root = dirname(root);
    }
  }
  const path = join(root,...tail);
  const canonical = process.platform === 'win32' ? path.toLowerCase() : path;
  const id = createHash('sha256').update(canonical).digest('hex').slice(0,24);
  return process.platform === 'win32' ? '\\\\.\\pipe\\dayline-' + id
    : process.platform === 'linux' ? '\0dayline-' + id : join(tmpdir(), 'dayline-' + id + '.sock');
}

// A saved 'waiting' record can outlive the collector. Never compete for its lock on a GET.
export async function youtubeSlotBusy(key) {
  const path = await slotPath(key);
  return new Promise(resolve => {
    const socket = createConnection(path);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', error => resolve(!['ENOENT','ECONNREFUSED'].includes(error.code)));
    socket.setTimeout(1500, () => { socket.destroy(); resolve(true); });
  });
}

export async function withSlot(key, work, busy) {
  const path = await slotPath(key);
  const server = createServer(client => client.destroy());
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(path, ok));
  } catch (error) {
    if (error.code === 'EADDRINUSE') return busy();
    throw error;
  }
  try { return await work(); }
  finally { await new Promise(done => server.close(done)); }
}

async function waitUntil(due, now, wait) {
  while (due > now()) await wait(Math.min(due - now(), spacing));
}

// A channel handle, unlike an ID, needs a lookup before a workspace exists.
// Keep the original inputs only in memory and release the user slot during sleep.
export async function startYoutube({ collect, paused, report, now = Date.now, wait = sleep, restart }) {
  let retried = false;
  let identityDelay = spacing;
  // The user may relaunch the same command while a previous slow batch is
  // waiting. Keep its actual deadline, including the time taken by that batch.
  async function hold(until) {
    if (restart?.workspace && until !== restart.nextAt) await markYoutubeRestart(restart,now(),null,until);
    report?.({status:'waiting',stage:restart?.stage || 'identity',nextAt:new Date(until).toISOString()});
    await waitUntil(until,now,wait);
    if (restart?.workspace && await identity(restart.workspace) !== restart.channel) throw new Error('RECAP_CHANNEL_MISMATCH');
  }
  if (restart?.workspace) {
    let due = Math.max(restart.nextAt || 0, await paused());
    while (due > now()) {
      await hold(due);
      due = await paused();
    }
  }
  for (;;) {
    let delay = spacing;
    try {
      const result = await collect(retried);
      if (result) {
        if (restart?.channel && await identity(result.workspace || restart.workspace) !== restart.channel) {
          throw new Error('RECAP_CHANNEL_MISMATCH');
        }
        return result;
      }
    } catch (error) {
      if (error.code === 'YOUTUBE_IDENTITY_TEMPORARY') {
        // A local transport failure must not put other workspaces on provider cooldown.
        delay = identityDelay;
        identityDelay = Math.min(6 * 60 * minute, identityDelay * 2);
      } else if (!/^YOUTUBE_(?:PAUSED|CHANNEL_RESOLVE_FAILED):/.test(error.message) ||
          /:HTTP_404$/.test(error.message) || !(await paused() > now())) {
        throw error;
      }
    }
    let until = Math.max(await paused(), now() + delay);
    do {
      await hold(until);
      until = await paused();
    } while (until > now());
    retried = true;
  }
}

export function youtubeChannelKey(streamer) {
  return [streamer.channelId, streamer.youtubeChannelId, streamer.youtubeVodChannelId].join('/');
}

async function identity(workspace) {
  const {streamer} = JSON.parse(await readFile(join(workspace, 'cva-dayline.workspace.json'), 'utf8'));
  return youtubeChannelKey(streamer);
}

export async function readProgress(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function writeProgress(path, info) {
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(info,null,2), {flag:'wx',mode:0o600});
  await rename(tmp,path);
}

// Store only a fingerprint of the public inputs. A handle may change owners
// during a long backfill, so resume the previously resolved IDs, never a new lookup.
function sourceKey(flags) {
  if (!flags.chzzk) return;
  const fields = ['chzzk','youtube','youtube-vod','name','history'].map(key=>flags[key]?.trim() || '');
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

// Reuse the timing of the original sweep. Never execute arguments from a saved job.
export async function youtubeSweep(flags, now) {
  const {workspace, year} = flags;
  if (typeof workspace !== 'string') return {startedAt:now};
  const saved = await readProgress(join(workspace,'state','youtube-resume.json'));
  if (['waiting','collecting','failed'].includes(saved?.status)) {
    const online = flags.chzzk || flags['fetch-youtube'] || flags['fetch-captions'];
    if (saved.year !== year) {
      if (online) throw new Error('RECAP_RANGE_MISMATCH: 기존 수집과 같은 연도 옵션으로 재개하거나 다른 폴더를 지정하세요.');
      return {startedAt:now};
    }
    if (!Number.isSafeInteger(saved.startedAt) || saved.startedAt <= 0 || saved.startedAt > now) {
      if (online) throw new Error('RECAP_RANGE_MISMATCH: 수집 시작 시각을 확인할 수 없습니다. PC 날짜와 시간을 확인하세요.');
      return {startedAt:now};
    }
    if (saved.channel !== await identity(workspace)) {
      if (online) throw new Error('RECAP_CHANNEL_MISMATCH: 수집 중인 채널과 작업 폴더가 다릅니다.');
      return {startedAt:now};
    }
    let key = saved.sourceKey;
    if (flags.chzzk && !key) {
      // Older jobs retained IDs only. An unverified handle cannot identify them offline.
      const {parseChzzkChannelId,parseYoutubeChannelId} = await import('./init.mjs');
      const {streamer} = JSON.parse(await readFile(join(workspace,'cva-dayline.workspace.json'),'utf8'));
      const matches = (value,id) => !value ? !id : Boolean(id && parseYoutubeChannelId(value) === id);
      if (streamer.channelId && parseChzzkChannelId(flags.chzzk) === streamer.channelId &&
          matches(flags.youtube,streamer.youtubeChannelId) && matches(flags['youtube-vod'],streamer.youtubeVodChannelId) &&
          (!flags.name || flags.name.trim() === streamer.name) && (!flags.history || ['off','chhez'].includes(flags.history))) {
        key = sourceKey(flags);
      }
    }
    if (flags.chzzk && key && key !== sourceKey(flags)) {
      // Older guides explicitly requested CHHEZ. For a recent range that was
      // already the default when the job started, even if it resumes months later.
      const { toKstDate } = await import('./chzzk-sync.mjs');
      const recent = saved.end >= toKstDate(saved.startedAt - 89 * 86400000);
      const alternate = flags.history === 'chhez' ? undefined : 'chhez';
      if (!recent || (flags.history && flags.history !== 'chhez') ||
          key !== sourceKey({...flags,history:alternate})) {
        throw new Error('RECAP_CHANNEL_MISMATCH: 진행 중인 작업의 채널 주소와 입력 설정을 확인하세요.');
      }
      key = sourceKey(flags);
    }
    return {startedAt:saved.startedAt, workspace, channel:saved.channel,
      sourceKey:key, noToolDownloads:saved.noToolDownloads === true,
      ...(saved.youtubeMode ? {youtubeMode:saved.youtubeMode} : {}),
      ...(saved.includeShorts === true ? {includeShorts:true} : {}),
      stage:saved.stage === 'captions' ? 'captions' : 'catalog', nextAt:Date.parse(saved.nextAt) || 0};
  }
  return {startedAt:now};
}

// Rebuild the step from trusted CLI flags, never from saved arguments.
// A captions-only refresh must not certify the rest of an unfinished catalog.
export function resumeFlags(flags, restart) {
  if (!restart?.workspace) return flags;
  if (flags.chzzk) {
    if (!restart.sourceKey || restart.sourceKey !== sourceKey(flags)) {
      throw new Error('RECAP_CHANNEL_MISMATCH: 이전 버전에서 시작한 수집은 채널을 확인하고 --existing --fetch-youtube로 이어가세요.');
    }
  } else if (!flags.existing || Boolean(flags['fetch-youtube']) === Boolean(flags['fetch-captions'])) return flags;
  else if ((flags.history && flags.history !== 'off') || flags['fetch-artwork'] || flags['match-captions']) {
    throw new Error('RECAP_INVALID_OPTION: 추가 자료는 진행 중인 유튜브 수집과 별도로 불러오세요.');
  }
  return nextBatch(flags, restart.stage, restart.noToolDownloads, {
    youtubeMode: restart.youtubeMode,
    includeShorts: restart.includeShorts,
  });
}

function nextBatch(flags, stage, noToolDownloads, extra = {}) {
  const youtubeMode = flags['youtube-mode'] || extra.youtubeMode;
  const includeShorts = Boolean(flags['include-shorts'] || extra.includeShorts);
  return {workspace:flags.workspace, existing:true,
    [stage === 'captions' ? 'fetch-captions' : 'fetch-youtube']:true,
    ...(flags.year ? {year:flags.year} : {}),
    ...(flags['no-tool-downloads'] || noToolDownloads ? {'no-tool-downloads':true} : {}),
    ...(youtubeMode ? {'youtube-mode':youtubeMode} : {}),
    ...(includeShorts ? {'include-shorts':true} : {})};
}

// On a process restart the first network slot is outside resumeYoutube's loop.
// Keep the old counts until the real batch commits and remove the stale ETA.
export async function markYoutubeRestart(restart, now, preview, waitingUntil) {
  if (!restart?.workspace) return;
  const path = join(restart.workspace,'state','youtube-resume.json');
  const saved = await readProgress(path);
  if (saved?.startedAt !== restart.startedAt || saved.channel !== restart.channel ||
      await identity(restart.workspace) !== restart.channel) throw new Error('RECAP_CHANNEL_MISMATCH');
  saved.updatedAt = new Date(now).toISOString();
  if (waitingUntil) {
    saved.status = 'waiting';
    saved.nextAt = new Date(waitingUntil).toISOString();
  } else if (preview) {
    saved.videos = preview.videos;
    if (preview.captions) saved.remainingCaptions = preview.captions.editsAwaitingCaptions || 0;
  } else {
    saved.status = 'collecting';
    delete saved.nextAt;
    delete saved.blockedBy;
    delete saved.blockedUntilMs;
  }
  await writeProgress(path,saved);
}

// The recap process owns the timer. A provider pause always takes priority.
export async function resumeYoutube(first, flags, { collect, paused, now = Date.now, wait = sleep, report, startedAt = now(), expectedChannel, onUpdate }) {
  let result = first;
  const workspace = first.workspace;
  const state = join(workspace,'state','youtube-resume.json');
  const previous = await readProgress(state);
  const original = await identity(workspace);
  if (expectedChannel && expectedChannel !== original) throw new Error('RECAP_CHANNEL_MISMATCH');
  const continuing = previous?.startedAt === startedAt && previous.channel === original;
  const originalKey = sourceKey(flags) || (continuing ? previous.sourceKey : undefined);
  const noTools = Boolean(flags['no-tool-downloads'] || (continuing && previous.noToolDownloads === true));
  const youtubeMode = flags['youtube-mode'] || (continuing ? previous.youtubeMode : undefined);
  const includeShorts = Boolean(flags['include-shorts'] || (continuing && previous.includeShorts === true));
  let runs = continuing && Number.isSafeInteger(previous.runs) ? previous.runs + 1 : 0;
  let catalog = continuing ? previous.catalog : undefined;
  const save = async (status, due) => {
    const step = result.youtubeResume;
    if (result.sources.youtube && (!result.sources.youtube.providerBlocked || result.sources.youtube.listed > 0)) {
      const {listed, pendingDateChecks, pendingDetails, restrictedVideoIds, partialListing, feedOnly, truncated,
        oldestChecked, exhausted, listingExhausted, detailsExhausted, detailMissingIds, partial, nonRetryable,
        recheckList, missingFromList, missingFromWatch, stopReason, partialReason, stagnantListing,
        newlyDiscoveredCount, newlyEnrichedCount, detailRetriedCount, cursorAdvanced, madeProgress,
        instantPreviewDone, watchEnrichPending} = result.sources.youtube;
      catalog = {listed, pendingDateChecks, pendingDetails, unavailable:restrictedVideoIds?.length || 0,
        partialListing, feedOnly, truncated, oldestChecked, exhausted,
        ...(listingExhausted !== undefined ? {listingExhausted: Boolean(listingExhausted)} : {}),
        ...(detailsExhausted !== undefined ? {detailsExhausted: Boolean(detailsExhausted)} : {}),
        ...(Array.isArray(detailMissingIds) && detailMissingIds.length ? {detailMissingIds} : {}),
        ...(partial === true ? {partial:true} : {}),
        ...(nonRetryable === true ? {nonRetryable:true} : {}),
        ...(stopReason ? {stopReason} : {}),
        ...(partialReason ? {partialReason} : {}),
        ...(stagnantListing === true ? {stagnantListing:true} : {}),
        ...(Number.isFinite(newlyDiscoveredCount) ? {newlyDiscoveredCount} : {}),
        ...(Number.isFinite(newlyEnrichedCount) ? {newlyEnrichedCount} : {}),
        ...(Number.isFinite(detailRetriedCount) ? {detailRetriedCount} : {}),
        ...(cursorAdvanced === true ? {cursorAdvanced:true} : {}),
        ...(madeProgress !== undefined ? {madeProgress} : {}),
        ...(instantPreviewDone === true ? {instantPreviewDone:true} : {}),
        ...(Number.isFinite(watchEnrichPending) ? {watchEnrichPending} : {}),
        ...(recheckList ? {recheckList} : {}), ...(missingFromList ? {missingFromList} : {}),
        ...(missingFromWatch ? {missingFromWatch} : {})};
    }
    // Decide from the just-finished batch. The previous page may still
    // be incomplete, or the last page may have revealed a missing upload.
    if (status === 'complete' && (catalog?.exhausted === false ||
        (catalog?.exhausted !== true && (flags['fetch-captions'] || result.sources.captions)))) status = 'needs_review';
    const info = {status, runs, startedAt, channel:original, year:flags.year, from:first.from, end:first.end,
      ...(originalKey ? {sourceKey:originalKey} : {}), ...(noTools ? {noToolDownloads:true} : {}),
      ...(youtubeMode ? {youtubeMode} : {}), ...(includeShorts ? {includeShorts:true} : {}),
      ...(step ? {stage:step.stage} : {}), updatedAt:new Date(now()).toISOString(),
      ...(due ? {nextAt:new Date(due).toISOString()} : {}),
      ...(due && step?.blockedUntilMs > now() ? {
        blockedBy:result.sources.youtube?.stopReason || result.sources.captions?.blockedBy || 'provider_cooldown',
        blockedUntilMs:step.blockedUntilMs,
      } : {}), catalog,
      ...(result.review?.sweepStartedAt === startedAt ? {review:{
        packet:'state/annual-review.json', preparedAt:result.review.preparedAt, editsToReview:result.review.editsToReview,
      }} : {}),
      publicAttempts:result.sources.captions?.publicAttempts || 0,
      publicCaptions:result.sources.captions?.publicCaptions || 0,
      remainingCaptions:result.sources.captions?.editsAwaitingCaptions || 0,
      videos:result.sources.videos || []};
    await writeProgress(state,info);
    report?.(info);
    return info;
  };
  let stalls = 0;
  try {
    while (result.youtubeResume) {
      const step = result.youtubeResume;
      const yt = result.sources.youtube;
      if (yt?.nonRetryable === true) return save('failed');
      if (yt?.stagnantListing === true || yt?.stopReason === 'listing_pagination_stalled' || yt?.partialReason === 'listing_pagination_stalled') {
        return save('needs_review');
      }
      if (yt?.feedOnly && !step.blockedUntilMs && (noTools || result.sources.youtubeTool !== 'unavailable')) return save('needs_review');
      const advanced = step.stage === 'catalog'
        ? (yt?.madeProgress ?? (yt?.checked || yt?.enrichedCount || yt?.newlyDiscoveredCount || yt?.collected || yt?.expanding || result.sources.captions?.publicAttempts))
        : (result.sources.captions?.publicAttempts || yt?.exhausted);
      stalls = advanced ? 0 : Math.min(stalls + 1, 5);
      const delay = step.blockedUntilMs ? spacing : Math.min(24 * 60 * minute, spacing * 2 ** stalls);
      const retryOnly = yt?.nextRetryAt && !result.sources.captions?.editsAwaitingCaptions;
      let due = Math.max(step.blockedUntilMs || 0, retryOnly ? yt.nextRetryAt : 0, now() + (retryOnly ? spacing : delay));
      for (;;) {
        await save('waiting',due);
        await waitUntil(due, now, wait);
        if (await identity(workspace) !== original) return save('channel_changed');
        const deadline = await paused();
        if (deadline > now()) {
          due = deadline;
          continue;
        }
        const next = nextBatch({workspace,year:flags.year},step.stage,noTools,{youtubeMode,includeShorts});
        await save('collecting');
        const update = await collect(next);
        if (await identity(workspace) !== original) return save('channel_changed');
        if (!update) {
          due = now() + spacing;
          continue;
        }
        await onUpdate?.(update);
        runs++;
        result = update;
        break;
      }
    }
    return save('complete');
  } catch (error) {
    await save('failed');
    throw error;
  }
}
