import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeAndSaveQuantitativeCurations, extractYoutubeBroadcastClues, runVodMatchLite } from './vodmatch-lite.mjs';
import { extractAndSaveActivities } from './activity-extractor.mjs';
import { runAutoCurate } from './auto-curate.mjs';
import { parseExplicitOfficialReplayDates, recoverDeletedChzzkBroadcastsFromOfficialReplays, recoverPreHistoryDedicatedReplays, recoverPublicHistoryReplayLinks, toKstDate } from './chzzk-sync.mjs';
import { loadSharedEngine } from './deps.mjs';
import { initWorkspace, resolveChzzkChannelIdentity, resolveYoutubeChannelIdentity, syncWorkspaceViewerAssets } from './init.mjs';
import { collectGameArtwork } from './game-artwork.mjs';
import { withReviewedGames } from './game-evidence.mjs';
import { readWorkspacePack } from './server.mjs';
import { openDaylineStore, readEnvLocalFile, resolveWorkspacePaths } from './store.mjs';
import { preparePublicHistory, supplementPublicHistory } from './public-history.mjs';
import { replayDescriptionHeading, runRecapCaptions, youtubePauseUntil } from './vodmatch-vtt.mjs';
import { catalogRestrictions, readProgress, retryDelay, youtubeChannelKey } from './youtube-retry.mjs';
import { installedYtDlp } from './youtube-archive.mjs';
import { scanYoutubeChannelTabsDirectHtml, scanYoutubeChannelTabsKeyless, workspaceYtDlp } from './ytdlp-bootstrap.mjs';
import { runLlmYoutubeFallbackCollect } from './youtube-llm-collect.mjs';
import { runSyncOnce } from './sync.mjs';

export function replayDateCoverage(uploads, range) {
  const counts = { inRange: 0, outsideRange: 0, undated: 0, outsideRangeUnlinked: 0, pending: 0 };
  for (const row of uploads) {
    let dates = parseExplicitOfficialReplayDates(row.title, row.published_on);
    if (!dates.length && row.description) {
      dates = extractYoutubeBroadcastClues({ videoKind: 'youtube_full_replay', title: row.title,
        description: row.description, publishedOn: row.published_on }).explicitDates;
    }
    if (!dates.length && row.description) {
      const heading = replayDescriptionHeading(row.description, row.title);
      if (heading && heading.date <= row.published_on) dates = [heading.date];
    }
    const inside = dates.some(date => date >= range.from && date <= range.end);
    if (!dates.length) counts.undated++;
    else if (inside) counts.inRange++;
    else counts.outsideRange++;
    if (!row.linked) {
      if (dates.length && dates.every(d => d < range.from)) counts.outsideRangeUnlinked++;
      else counts.pending++;
    }
  }
  return counts;
}

export function recapRange(year, nowMs) {
  const today = toKstDate(nowMs);
  if (year !== undefined) {
    if (!/^20\d\d$/.test(year) || year > today.slice(0, 4)) throw new Error('RECAP_INVALID_YEAR');
    return { from: `${year}-01-01`, end: year === today.slice(0, 4) ? today : `${year}-12-31` };
  }
  // Same inclusive window as periodRange(end, 12), including the leap-day clamp.
  const next = new Date(Date.parse(today) + 86400000);
  const prior = new Date(next);
  prior.setUTCFullYear(next.getUTCFullYear() - 1);
  if (prior.getUTCMonth() !== next.getUTCMonth()) prior.setUTCDate(0);
  return { from: prior.toISOString().slice(0, 10), end: today };
}

async function readRecords(file, engine) {
  const input = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!Array.isArray(input) || !input.length) throw new Error('INVALID_RECORD_COUNT');
  const { normalizeRecords } = await import(pathToFileURL(join(engine.layout.viewerTemplateDir, 'records.js')).href);
  const seen = new Set();
  return input.map(({ startAt, endAt, title, category, links, changes }) => {
    const [record] = normalizeRecords([{ source: 'manual', startAt, endAt, title, category, links, changes }]);
    if (seen.has(record.id)) throw new Error('INVALID_RECORD_DUPLICATE');
    seen.add(record.id);
    return record;
  });
}

const NON_RETRYABLE_YOUTUBE_REASONS = new Set([
  'gcp_consent_required',
  'invalid_api_key',
  'api_key_forbidden',
  'channel_not_found',
  'disabled',
]);

// A blocked catalog can look complete to the caption queue because no videos were added.
function nextYoutubeStep({ youtube, captions, videos }, flags, workspace, { savedCatalogIncomplete = false, persistedIncludeShorts = false } = {}) {
  if (!videos) return;
  const catalogReason = String(youtube?.stopReason || youtube?.partialReason || '');
  const nonRetryableCatalog = Boolean(
    youtube?.nonRetryable === true
    || NON_RETRYABLE_YOUTUBE_REASONS.has(catalogReason),
  );
  const catalog = !nonRetryableCatalog && Boolean(
    youtube?.providerBlocked
    || youtube?.feedOnly
    || youtube?.partialListing
    || youtube?.partial === true
    || youtube?.exhausted === false
    || youtube?.deferred
    || youtube?.pendingDateChecks
    || Number(youtube?.pendingDetails || 0) > 0
    || (Array.isArray(youtube?.detailMissingIds) && youtube.detailMissingIds.length > 0)
    || ['metadata_unavailable', 'truncated_tabs', 'tab_errors', 'detail_missing_ids', 'partial_collection', 'watch_enrich_pending', 'listing_pagination_stalled', 'provider_cooldown', 'provider_blocked'].includes(catalogReason)
    || Boolean(youtube?.skippedWatchEnrich)
    || (flags['fetch-captions'] && (!videos.some(row => row.kind === 'youtube_edit') || savedCatalogIncomplete))
  );
  if (!catalog && !captions?.editsAwaitingCaptions) return;
  const blockedUntilMs = youtube?.blockedUntilMs || captions?.blockedUntilMs;
  return {
    stage: catalog ? 'catalog' : 'captions',
    args: [
      'recap',
      '--workspace', workspace,
      '--existing',
      catalog ? '--fetch-youtube' : '--fetch-captions',
      ...(flags.year ? ['--year', flags.year] : []),
      ...(flags['no-tool-downloads'] ? ['--no-tool-downloads'] : []),
      ...(flags['youtube-mode'] ? ['--youtube-mode', flags['youtube-mode']] : []),
      ...(flags['include-shorts'] && !persistedIncludeShorts ? ['--include-shorts'] : []),
      '--review',
    ],
    ...(blockedUntilMs ? { blockedUntilMs,
      retryAtKst: new Date(blockedUntilMs + 9 * 3600000).toISOString().replace('Z', '+09:00') } : {}),
  };
}

export function validateRecapRequest(flags) {
  const allowed = ['workspace', 'chzzk', 'name', 'youtube', 'youtube-vod', 'year', 'records', 'existing', 'history', 'no-tool-downloads', 'match-captions', 'fetch-captions', 'fetch-artwork', 'fetch-youtube', 'youtube-mode', 'include-shorts', 'no-shorts', 'auto-curate', 'no-auto-curate', 'skip-vodmatch', 'llm', 'gcp-project', 'create-gcp-project', 'consent-gcp-actions', 'no-youtube-prompt', 'no-llm-collect', 'agent-review', 'install-gcloud', 'skin'];
  for (const [key, value] of Object.entries(flags)) {
    if (!allowed.includes(key) || (['existing', 'no-tool-downloads', 'match-captions', 'fetch-captions', 'fetch-artwork', 'fetch-youtube', 'include-shorts', 'no-shorts', 'auto-curate', 'no-auto-curate', 'skip-vodmatch', 'create-gcp-project', 'no-youtube-prompt', 'no-llm-collect', 'agent-review', 'install-gcloud'].includes(key) ? value !== true : typeof value !== 'string' || !value.trim())) {
      throw new Error(`RECAP_INVALID_OPTION: --${key}`);
    }
  }
  if (flags.llm !== undefined && !['auto', 'codex', 'claude', 'gemini'].includes(String(flags.llm).trim().toLowerCase())) {
    throw new Error(`RECAP_INVALID_OPTION: --llm=${flags.llm}`);
  }
  if (flags['youtube-mode'] !== undefined && !['auto', 'login', 'api', 'public', 'fast', 'instant', 'trickle'].includes(flags['youtube-mode'])) {
    throw new Error(`RECAP_INVALID_OPTION: --youtube-mode=${flags['youtube-mode']}`);
  }
  if (flags['fetch-youtube'] && (!flags.existing || flags.history || flags['match-captions'] || flags['fetch-captions'] || flags['fetch-artwork'])) {
    throw new Error('RECAP_YOUTUBE_REQUIRES_EXISTING: --existing --fetch-youtube로 유튜브 수집만 재개하세요.');
  }
  if (flags['fetch-artwork'] && !flags.existing) throw new Error('RECAP_ARTWORK_REQUIRES_EXISTING');
  if (flags['fetch-captions'] && (!flags.existing || flags['match-captions'])) throw new Error('RECAP_CAPTION_FETCH_REQUIRES_EXISTING');
  if (flags['match-captions'] && !flags.existing) throw new Error('RECAP_CAPTION_CACHE_REQUIRES_EXISTING');
  if (!flags.workspace || [flags.chzzk, flags.records, flags.existing].filter(Boolean).length !== 1 ||
      ((flags.youtube || flags['youtube-vod']) && !flags.chzzk) || (flags.records && flags.history) || (flags.records && !flags.name) || (flags.existing && flags.name)) {
    throw new Error('RECAP_SOURCE_REQUIRED: --workspace 폴더와 --chzzk 주소, --records 파일 --name 이름, --existing 중 한 방식을 지정하세요.');
  }
}

export async function runAnnualRecap(flags, { nowMs = Date.now(), fetchFn = globalThis.fetch, rootDir, scanYoutube, tabCache, review = false, contextFirst = false, reviewCitations = false, reviewInput, youtubeCacheDir, automatic = false, sweepStartedAt, previewPauseUntil, onChannelReady, enrichDelayMs } = {}) {
  validateRecapRequest(flags);
  const youtubeOnly = Boolean(flags['fetch-youtube']);
  const syncVideos = Boolean(flags.chzzk || youtubeOnly);
  const firstLook = contextFirst && review && !flags['fetch-captions'] && !flags['match-captions'];
  if (reviewInput && (flags.existing !== true || youtubeOnly || flags.history || flags['match-captions'] || flags['fetch-captions'] || flags['fetch-artwork'] || review)) {
    throw new Error('RECAP_INVALID_REVIEW_OPTIONS');
  }
  let range = recapRange(flags.year, sweepStartedAt ?? nowMs);
  const paths = resolveWorkspacePaths(flags.workspace);
  const packageDir = fileURLToPath(new URL('../../', import.meta.url));
  const rel = relative(packageDir, paths.root);
  if (!isAbsolute(rel) && !rel.startsWith('..' + sep) && rel !== '..') {
    throw new Error('RECAP_EXTERNAL_WORKSPACE_REQUIRED: 패키지 밖의 별도 폴더를 선택하세요.');
  }
  const engine = await loadSharedEngine(rootDir);
  const known = existsSync(paths.configPath);
  if (known && (flags.records || !existsSync(paths.dbPath))) throw new Error('RECAP_NEW_WORKSPACE_REQUIRED');
  if (!known && flags.existing) throw new Error('RECAP_WORKSPACE_NOT_FOUND');
  const checkProvider = (flags.chzzk && (known || flags.youtube || flags['youtube-vod'])) || flags['fetch-captions'] || youtubeOnly;
  let pausedUntil = checkProvider ? await youtubePauseUntil(paths.stateDir, nowMs, false, youtubeCacheDir) : 0;
  // This preview owns no YouTube slot, even if the deadline passed during startup.
  if (previewPauseUntil) pausedUntil = Math.max(pausedUntil, previewPauseUntil, nowMs + 1);
  // A channel ID can be checked locally. Never resolve a handle online
  // during a pause or assume it belongs to the selected workspace.
  const youtubeIdentity = pausedUntil ? async () => {
    throw new Error('YOUTUBE_PAUSED: 유튜브 확인 대기 중입니다. 채널 ID 주소를 쓰거나 --existing --history chhez로 방송기록만 갱신하세요.');
  } : fetchFn;
  const onYoutubeBlocked = async headers => {
    const at = fetchFn === globalThis.fetch ? Date.now() : nowMs;
    await youtubePauseUntil(known ? paths.stateDir : null,at,true,youtubeCacheDir,retryDelay(headers,at));
  };
  const lookup = { fetchFn:youtubeIdentity, onBlocked:onYoutubeBlocked };
  let envLocal = known ? await readEnvLocalFile(paths.envLocalPath).catch(() => ({})) : {};
  const priorTelemetry = known
    ? await readProgress(join(paths.stateDir, 'youtube-sync-telemetry.json')).catch(() => null)
    : null;
  const priorFastCursor = known
    ? await readProgress(join(paths.stateDir, 'youtube-fast-cursor.json')).catch(() => null)
    : null;
  const knownCfg = known
    ? await readProgress(paths.configPath).catch(() => null)
    : null;
  const ytMode = String(flags['youtube-mode'] || 'auto').trim();
  const buildSyncOptions = (envMap) => {
    const localApiKey = String(envMap.YOUTUBE_API_KEY || '').trim();
    const useApiMode = Boolean(localApiKey && ['auto', 'login', 'api'].includes(ytMode));
    const useFastKeyless = !useApiMode && (ytMode === 'fast' || ytMode === 'auto');
    const useInstantKeyless = !useApiMode && ytMode === 'instant';
    const desiredIncludeShorts = flags['no-shorts']
      ? false
      : Boolean(flags['include-shorts'] ?? knownCfg?.streamer?.includeShorts ?? true);
    const knownStreamer = knownCfg?.streamer || {};
    const cursorChannels = [knownStreamer.channelId || '', knownStreamer.youtubeChannelId, knownStreamer.youtubeVodChannelId].filter((v, idx) => idx === 0 || Boolean(v)).join('/');
    const cursorMatchesScope = Boolean(
      priorFastCursor
      && (!priorFastCursor.channelScope || priorFastCursor.channelScope === cursorChannels)
      && priorFastCursor.windowFrom === range.from
      && Boolean(priorFastCursor.includeShorts) === desiredIncludeShorts,
    );
    const telemetryMatchesScope = Boolean(
      priorTelemetry
      && (!priorTelemetry.channelId || !knownStreamer.channelId || priorTelemetry.channelId === knownStreamer.channelId)
      && (priorTelemetry.youtubeChannelId === undefined || priorTelemetry.youtubeChannelId === (knownStreamer.youtubeChannelId || ''))
      && (priorTelemetry.youtubeVodChannelId === undefined || priorTelemetry.youtubeVodChannelId === (knownStreamer.youtubeVodChannelId || ''))
      && (!priorTelemetry.windowFrom || priorTelemetry.windowFrom === range.from)
      && (priorTelemetry.includeShorts === undefined || Boolean(priorTelemetry.includeShorts) === desiredIncludeShorts),
    );
    const fastPreviewAlreadyDone = Boolean(
      (useInstantKeyless || useFastKeyless)
      && (
        (cursorMatchesScope && Boolean(priorFastCursor?.previewCompletedAt))
        || (telemetryMatchesScope && (priorTelemetry?.instantPreviewDone === true || priorTelemetry?.exhausted === true))
      ),
    );
    const shouldStageOneFastList = Boolean(
      !useApiMode
      && (useInstantKeyless || (useFastKeyless && !fastPreviewAlreadyDone && !(flags.existing && flags['fetch-youtube']))),
    );
    return {
      publicOnly: !(useApiMode || useFastKeyless || useInstantKeyless),
      provider: useApiMode ? 'youtube_api' : 'rss_public',
      youtubeApiKey: useApiMode ? localApiKey : '',
      youtubeApiKeyFile: '',
      vodmatchMode: 'auto',
      ytdlpSlowEnrich: useFastKeyless || useInstantKeyless,
      ytdlpBackfill: useFastKeyless || useInstantKeyless,
      ...(useFastKeyless
        ? (shouldStageOneFastList
            ? { skipWatchEnrich: true, allowApproxPublishedAt: true, maxPlaylistItems: 1200 }
            : { enrichDelayMs: 250, maxPlaylistItems: 800 })
        : {}),
      ...(useInstantKeyless
        ? (fastPreviewAlreadyDone && flags.existing && flags['fetch-youtube']
            ? { enrichDelayMs: 250, maxPlaylistItems: 800 }
            : { skipWatchEnrich: true, allowApproxPublishedAt: true, maxPlaylistItems: 1200 })
        : {}),
      ...(desiredIncludeShorts ? { includeShorts: true } : {}),
      ...(flags['no-tool-downloads'] ? { noToolDownloads: true } : {}),
      skipLiveStatsSync: true,
      ...(Number.isFinite(enrichDelayMs) ? { enrichDelayMs } : {}),
      nowMs, fetch: fetchFn, rootDir,
    };
  };
  let options = buildSyncOptions(envLocal);
  // Allow public-history enrichment across the full requested recap window (not only the last 89 days).
  const historyFile = flags.history === 'off' ? null : flags.history ?? (flags.chzzk ? 'chhez' : null);
  const toolsDir = flags['no-tool-downloads'] ? undefined : paths.toolsDir;
  const historyOptions = { ...range, historyFile, fetchFn, nowMs, rootDir, toolsDir };
  // Check explicitly supplied files and URLs before creating a new workspace.
  const provided = flags.chzzk && historyFile && historyFile !== 'chhez' && await preparePublicHistory({
    channelId: (await resolveChzzkChannelIdentity(flags.chzzk, { fetchFn })).channelId, ...historyOptions,
  });
  let streamer;
  let records;
  if (known) {
    const config = JSON.parse(await readFile(paths.configPath, 'utf8'));
    if (config.schema !== 'cva-dayline.workspace.v1' || !config.streamer?.name) throw new Error('RECAP_INVALID_WORKSPACE');
    streamer = config.streamer;
    if (flags.chzzk) {
      const id = await resolveChzzkChannelIdentity(flags.chzzk, { fetchFn });
      if (id.channelId !== streamer.channelId ||
          (flags.name && flags.name.trim() !== streamer.name) ||
          (flags.youtube && (await resolveYoutubeChannelIdentity(flags.youtube, lookup)).channelId !== streamer.youtubeChannelId) ||
          (flags['youtube-vod'] && (await resolveYoutubeChannelIdentity(flags['youtube-vod'], lookup)).channelId !== streamer.youtubeVodChannelId)) {
        throw new Error('RECAP_CHANNEL_MISMATCH: 채널마다 별도 폴더를 사용하세요.');
      }
    }
  } else {
    if (flags.records) records = await readRecords(flags.records, engine);
    await mkdir(paths.root, { recursive: true });
    const ALLOWED_PREINIT_ENTRIES = new Set(['.env.local', '.tools', '.gitignore']);
    const ALLOWED_PREINIT_STATE_ENTRIES = new Set(['gcp-consent.json', 'gcp-inspect-preview.json']);
    const existingEntries = (await readdir(paths.root)).filter((name) => !ALLOWED_PREINIT_ENTRIES.has(name));
    const unexpectedEntries = [];
    for (const name of existingEntries) {
      if (name === 'state') {
        const stateEntries = await readdir(join(paths.root, 'state')).catch(() => null);
        if (Array.isArray(stateEntries) && stateEntries.every((s) => ALLOWED_PREINIT_STATE_ENTRIES.has(s))) continue;
      }
      unexpectedEntries.push(name);
    }
    if (unexpectedEntries.length) throw new Error('RECAP_NEW_WORKSPACE_REQUIRED');
    const init = await initWorkspace(paths.root, {
      ...options, youtubeIdentity, onYoutubeBlocked, name: flags.name, chzzkUrl: flags.chzzk, youtubeUrl: flags.youtube,
      youtubeVodUrl: flags['youtube-vod'], recordsOnly: Boolean(records),
      ...(flags.skin ? { skin: flags.skin } : {}),
    });
    streamer = init.streamer;
  }

  if (known && flags.skin) {
    const skinOpt = String(flags.skin || '').trim().toLowerCase();
    if (skinOpt) {
      const { applyWorkspaceSkin } = await import('./skin.mjs');
      if (skinOpt === 'default' || skinOpt === 'reset') {
        await applyWorkspaceSkin(paths.root, { reset: true }, { rootDir });
      } else if (skinOpt === 'auto') {
        await applyWorkspaceSkin(paths.root, { auto: true }, { rootDir, respectLock: true });
      } else {
        await applyWorkspaceSkin(paths.root, { preset: skinOpt, intensity: 'subtle' }, { rootDir, respectLock: true });
      }
    }
  }

  let channelPack = await readWorkspacePack(paths, engine);
  if (!channelPack || channelPack.streamer.channelId !== streamer.channelId || channelPack.streamer.name !== streamer.name) {
    throw new Error('RECAP_CHANNEL_PACK_MISMATCH');
  }
  if (known) {
    await syncWorkspaceViewerAssets(paths.root, { rootDir }).catch(() => {});
  }
  if (youtubeOnly && !streamer.youtubeChannelId && !streamer.youtubeVodChannelId) {
    throw new Error('RECAP_YOUTUBE_CHANNEL_REQUIRED: 이 달력에는 등록된 유튜브 채널이 없습니다.');
  }
  await onChannelReady?.(streamer);
  let reviewReport;
  let sweep;
  const refreshReview = review && flags.existing && !sweepStartedAt && !syncVideos && !historyFile &&
    !flags['match-captions'] && !flags['fetch-captions'] && !flags['fetch-artwork'];
  if (reviewInput || refreshReview) {
    // A slow collection may span several KST days. Use only a job whose
    // original dates can be reconstructed from this channel and requested year.
    const job = await readProgress(join(paths.stateDir,'youtube-resume.json'));
    if (job?.channel === youtubeChannelKey(streamer) && job.year === flags.year &&
        (['collecting','waiting','complete','needs_review'].includes(job.status) ||
          (job.status === 'failed' && ['catalog','captions'].includes(job.stage))) &&
        Number.isSafeInteger(job.startedAt) && job.startedAt > 0 && job.startedAt <= nowMs &&
        (!flags.year || flags.year <= toKstDate(job.startedAt).slice(0,4))) {
      const fixed = recapRange(flags.year,job.startedAt);
      if (job.from === fixed.from && job.end === fixed.end) {
        sweep = {...fixed,startedAt:job.startedAt};
        if (refreshReview) {
          range = fixed;
          sweepStartedAt = job.startedAt;
        }
      }
    } else if (sweepStartedAt) {
      const fixed = recapRange(flags.year, sweepStartedAt);
      sweep = { ...fixed, startedAt: sweepStartedAt };
    }
  }
  if (reviewInput) {
    const { applyAnnualReview } = await import('./recap-review.mjs');
    // Allow the immediately preceding KST window for a review spanning midnight.
    // Never roll a calendar-year request back into the preceding year.
    const previousRange = range.end === toKstDate(nowMs) && range.from !== range.end
      ? recapRange(flags.year, nowMs - 86400000) : null;
    reviewReport = await applyAnnualReview(paths.root, reviewInput, { rootDir, nowMs, range, previousRange, sweep, year: flags.year });
    range = { from: reviewReport.from, end: reviewReport.end };
    channelPack = await readWorkspacePack(paths, engine);
  }
  const warnings = [];
  const sources = {};
  // Read the shared deadline without updating it during a cache-only review.
  if (flags['match-captions'] && youtubeCacheDir && streamer.youtubeChannelId) {
    try {
      pausedUntil = await youtubePauseUntil(null, nowMs, false, youtubeCacheDir);
    } catch {
      warnings.push('유튜브 재시도 시각을 확인할 수 없습니다. 저장된 자막만 대조했습니다.');
    }
  }
  function reportHistory({ warnings: notes, ...counts }) {
    sources.history = counts;
    warnings.push(...notes);
  }
  if (syncVideos && !options.youtubeApiKey && (streamer.youtubeChannelId || streamer.youtubeVodChannelId) && ['auto', 'login', 'api'].includes(ytMode)) {
    const {
      checkGcloudStatus,
      ensurePortableGcloudSdk,
      inspectGoogleCloudSetup,
      persistYoutubeApiKeyToWorkspace,
      runSetupYoutubeKey,
      spawnGcloudBrowserLogin,
    } = await import('./youtube-key-setup.mjs');
    const hasConsentFlag = Object.hasOwn(flags, 'consent-gcp-actions');
    const rawActions = typeof flags['consent-gcp-actions'] === 'string'
      ? flags['consent-gcp-actions'].split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const gcpProject = String(flags['gcp-project'] || '').trim();
    const createGcpProject = Boolean(flags['create-gcp-project']);
    const shouldInspectCloud = ytMode === 'login' || hasConsentFlag || Boolean(gcpProject) || createGcpProject || Boolean(flags['install-gcloud']) || (fetchFn === globalThis.fetch && !flags['no-youtube-prompt']);
    if (flags['install-gcloud'] && !flags['no-tool-downloads'] && fetchFn === globalThis.fetch) {
      const inst = await ensurePortableGcloudSdk(paths.root, { fetchFn, allowDownload: true }).catch(() => null);
      if (inst) sources.gcloudInstall = inst;
    }
    let inspected = null;
    if (shouldInspectCloud) {
      inspected = await inspectGoogleCloudSetup({ workspaceDir: paths.root, rootDir }).catch(() => null);
    }
    const savedActs = Array.isArray(inspected?.savedConsent?.approvedActions) ? inspected.savedConsent.approvedActions : [];
    const canAutoReuseSavedConsent = Boolean(
      inspected?.savedConsent
      && inspected?.activeAccountFingerprint
      && inspected.savedConsent.accountFingerprint === inspected.activeAccountFingerprint
      && inspected.savedConsent.projectId
      && !inspected.savedConsent.createNewProject
      && savedActs.includes('select_existing_project')
      && savedActs.includes('enable_youtube_api')
      && savedActs.includes('reuse_existing_key'),
    );

    if (ytMode === 'login' || hasConsentFlag || gcpProject || createGcpProject || canAutoReuseSavedConsent) {
      let st = await checkGcloudStatus({ workspaceDir: paths.root }).catch(() => ({ installed: false, hasActiveAccount: false }));
      if (!st.installed && !flags['no-tool-downloads'] && fetchFn === globalThis.fetch) {
        const inst = await ensurePortableGcloudSdk(paths.root, { fetchFn, allowDownload: true }).catch(() => null);
        if (inst) sources.gcloudInstall = inst;
        if (inst?.ok) {
          st = await checkGcloudStatus({ workspaceDir: paths.root }).catch(() => st);
          inspected = await inspectGoogleCloudSetup({ workspaceDir: paths.root, rootDir }).catch(() => inspected);
        }
      }
      let didFreshCliLogin = false;
      if (st.installed && !st.hasActiveAccount && rawActions.includes('google_login')) {
        await spawnGcloudBrowserLogin({ workspaceDir: paths.root }).done;
        didFreshCliLogin = true;
        inspected = await inspectGoogleCloudSetup({ workspaceDir: paths.root, rootDir }).catch(() => inspected);
      }
      const consent = (hasConsentFlag && !didFreshCliLogin)
        ? { projectId: gcpProject, createNewProject: createGcpProject, approvedActions: rawActions }
        : (canAutoReuseSavedConsent
            ? {
                projectId: inspected.savedConsent.projectId,
                createNewProject: false,
                approvedActions: savedActs,
                accountFingerprint: inspected.activeAccountFingerprint,
                expectedAccountFingerprint: inspected.activeAccountFingerprint,
              }
            : null);
      const setupRes = await runSetupYoutubeKey(paths.root, {
        rootDir,
        fetchFn,
        projectId: consent?.projectId || gcpProject,
        createNewProject: Boolean(consent?.createNewProject ?? createGcpProject),
        consent,
      });
      if (setupRes?.ok) {
        envLocal = await readEnvLocalFile(paths.envLocalPath).catch(() => ({}));
        options = buildSyncOptions(envLocal);
        sources.youtubeKeySetup = { ok: true, projectId: setupRes.projectId, reusedExistingKey: Boolean(setupRes.reusedExistingKey), consentReused: Boolean(setupRes.consentReused) };
      } else if (setupRes) {
        sources.youtubeKeySetup = setupRes;
        warnings.push(setupRes.message || 'Google Cloud 프로젝트·API 작업 동의가 완료되지 않아 자동 폴백(yt-dlp → 직접 스크립트 → RSS)으로 진행합니다.');
      }
    }

    if (!options.youtubeApiKey && ytMode === 'auto' && Boolean(process.stdin?.isTTY && process.stdout?.isTTY) && !automatic && !flags['no-youtube-prompt'] && fetchFn === globalThis.fetch) {
      const readline = await import('node:readline/promises');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const acctInfo = inspected?.hasActiveAccount
          ? `감지된 Google 계정: ${inspected.activeAccountMasked}`
          : (inspected?.installed ? 'gcloud 설치됨(로그인 필요)' : 'gcloud 미설치');
        console.log(`\n[CVA-Dayline] 유튜브 채널이 감지되었습니다 (${acctInfo}).`);
        console.log('1) Google 로그인으로 원클릭 연결 (기본 권장 · 기존 프로젝트 보호 · 800편+ 고속 전수 수집)');
        console.log('2) 이미 발급받은 YouTube API 키(AIza...) 직접 입력');
        console.log('3) 무로그인 다단계 자동 폴백으로 계속 (yt-dlp → 직접 스크립트 → RSS → AI 직접 보강)');
        const rawChoice = String(await rl.question('선택 [1/2/3, Enter=1]: ')).trim();
        const choice = rawChoice || '1';
        if (choice === '1') {
          let activeInfo = inspected;
          if (!activeInfo?.installed && !flags['no-tool-downloads']) {
            console.log('Google Cloud CLI를 작업공간 전용(.tools/google-cloud-sdk)으로 자동 설치합니다 (전역 PATH/레지스트리 변경 없음)...');
            const inst = await ensurePortableGcloudSdk(paths.root, { fetchFn, allowDownload: true }).catch(() => null);
            if (inst) sources.gcloudInstall = inst;
            if (inst?.ok) {
              activeInfo = await inspectGoogleCloudSetup({ workspaceDir: paths.root, rootDir }).catch(() => activeInfo);
            }
          }
          if (!activeInfo?.installed) {
            console.log('Google Cloud CLI를 자동 준비하지 못했습니다. 콘솔 키 발급 페이지에서 발급 후 [2]를 선택해 주세요:', activeInfo?.consoleUrls?.credentials || 'https://console.cloud.google.com/apis/credentials');
          } else {
            if (!activeInfo.hasActiveAccount) {
              await spawnGcloudBrowserLogin({ workspaceDir: paths.root }).done;
              activeInfo = await inspectGoogleCloudSetup({ workspaceDir: paths.root, rootDir }).catch(() => activeInfo);
            }
            const autoTarget = activeInfo?.recommendedAutoTarget || { createNewProject: !activeInfo?.dedicatedProjectId, projectId: activeInfo?.dedicatedProjectId || '' };
            const targetDesc = autoTarget.createNewProject
              ? 'DAYLINE 전용 새 무료 읽기 연결 자동 생성 (기존 프로젝트 보호)'
              : `기존 DAYLINE 전용 연결(${autoTarget.projectId}) 재사용`;
            const modeChoice = String(await rl.question(`${targetDesc}으로 진행할까요? [Y/n, p=프로젝트 직접 선택]: `)).trim().toLowerCase();
            let createNew = autoTarget.createNewProject;
            let pickedProjectId = autoTarget.projectId || '';
            let approved = modeChoice === '' || modeChoice === 'y' || modeChoice === 'yes';
            if (modeChoice === 'p') {
              const projects = Array.isArray(activeInfo?.projects) ? activeInfo.projects : [];
              console.log('  0) + 새 전용 프로젝트 만들기 (기존 프로젝트 보호)');
              projects.slice(0, 12).forEach((p, idx) => console.log(`  ${idx + 1}) ${p.name || p.projectId} (${p.projectId})`));
              const pRaw = String(await rl.question('프로젝트 번호 (취소=Enter): ')).trim();
              if (pRaw !== '') {
                const pIdx = Number(pRaw);
                if (pIdx === 0) {
                  createNew = true;
                  pickedProjectId = '';
                  approved = /^y/i.test(String(await rl.question('새 전용 연결을 만들어 YouTube API 읽기 키를 발급할까요? [y/N]: ')).trim());
                } else if (Number.isInteger(pIdx) && pIdx >= 1 && pIdx <= projects.length) {
                  createNew = false;
                  pickedProjectId = projects[pIdx - 1].projectId;
                  approved = /^y/i.test(String(await rl.question(`'${pickedProjectId}'에서 YouTube API 활성화 및 읽기 키 재사용/생성에 동의합니까? [y/N]: `)).trim());
                }
              }
            }
            if (approved && (createNew || pickedProjectId)) {
              const approvedActions = [
                createNew ? 'create_new_project' : 'select_existing_project',
                'enable_youtube_api',
                'reuse_existing_key',
                'create_restricted_key',
              ];
              const setupRes = await runSetupYoutubeKey(paths.root, {
                rootDir,
                fetchFn,
                projectId: createNew ? '' : pickedProjectId,
                createNewProject: createNew,
                allowCreateProject: createNew,
                consent: {
                  projectId: createNew ? '' : pickedProjectId,
                  createNewProject: createNew,
                  approvedActions,
                  ...(activeInfo?.activeAccountFingerprint ? { accountFingerprint: activeInfo.activeAccountFingerprint, expectedAccountFingerprint: activeInfo.activeAccountFingerprint } : {}),
                },
              });
              if (setupRes?.ok) {
                envLocal = await readEnvLocalFile(paths.envLocalPath).catch(() => ({}));
                options = buildSyncOptions(envLocal);
                sources.youtubeKeySetup = { ok: true, projectId: setupRes.projectId, reusedExistingKey: Boolean(setupRes.reusedExistingKey) };
              } else {
                sources.youtubeKeySetup = setupRes;
                warnings.push(setupRes?.message || 'Google API 설정이 완료되지 않아 자동 폴백으로 진행합니다.');
              }
            }
          }
        } else if (choice === '2') {
          const rawKey = String(await rl.question('YouTube Data API v3 키 입력: ')).trim();
          if (rawKey) {
            try {
              await persistYoutubeApiKeyToWorkspace(paths.root, rawKey, { rootDir, fetchFn });
              envLocal = await readEnvLocalFile(paths.envLocalPath).catch(() => ({}));
              options = buildSyncOptions(envLocal);
              sources.youtubeKeySetup = { ok: true, method: 'manual_api_key' };
            } catch (keyErr) {
              warnings.push(`입력한 API 키를 검증하지 못해 자동 폴백으로 진행합니다(${keyErr?.message || 'INVALID_KEY'}).`);
            }
          }
        }
      } finally {
        rl.close();
      }
    }

    if (!options.youtubeApiKey && ytMode === 'auto') {
      sources.youtubeApiPrompt = {
        requiredByDefault: true,
        status: 'awaiting_one_time_consent_or_fallback',
        installed: Boolean(inspected?.installed),
        hasActiveAccount: Boolean(inspected?.hasActiveAccount),
        activeAccountMasked: inspected?.activeAccountMasked || '',
        defaultProjectId: inspected?.defaultProjectId || '',
        projects: Array.isArray(inspected?.projects) ? inspected.projects.slice(0, 12) : [],
        consoleCredentialsUrl: inspected?.consoleUrls?.credentials || 'https://console.cloud.google.com/apis/credentials',
        nextCommands: {
          inspect: `setup-youtube-key --workspace "${paths.root}" --inspect`,
          consentExistingProject: `recap --workspace "${paths.root}" --existing --fetch-youtube --youtube-mode login --gcp-project "<PROJECT_ID>" --consent-gcp-actions "select_existing_project,enable_youtube_api,reuse_existing_key,create_restricted_key"`,
          createDedicatedProject: `recap --workspace "${paths.root}" --existing --fetch-youtube --youtube-mode login --create-gcp-project --consent-gcp-actions "create_new_project,enable_youtube_api,reuse_existing_key,create_restricted_key"`,
          setApiKey: `set-api-key --workspace "${paths.root}"`,
        },
        fallbackChain: ['youtube_api', 'ytdlp_keyless', 'direct_script', 'rss_public', 'llm_direct'],
      };
    }
  }
  let runner;
  if (fetchFn === globalThis.fetch &&
      (streamer.youtubeChannelId || streamer.youtubeVodChannelId) &&
      (syncVideos || flags['fetch-captions'] || flags['match-captions'])) {
    const isApiProvider = options.provider === 'youtube_api';
    const wantScanFallback = !scanYoutube && !pausedUntil && syncVideos && !isApiProvider;
    runner = await installedYtDlp();
    if (runner) sources.youtubeTool = 'installed';
    else if (!flags['no-tool-downloads']) {
      try {
        runner = await workspaceYtDlp(paths.root, { allowDownload: Boolean(toolsDir || !flags['no-tool-downloads']) });
        if (runner) sources.youtubeTool = 'workspace';
      } catch {
        if (wantScanFallback) {
          const allowShorts = Boolean(options.includeShorts ?? streamer?.includeShorts ?? false);
          sources.youtubeTool = 'direct_script';
          options.directScriptMode = true;
          scanYoutube = params => scanYoutubeChannelTabsDirectHtml({ ...params, fetchFn, includeShorts: allowShorts });
          warnings.push('yt-dlp를 준비하지 못해 3순위 내장 스크립트 직접 수집(공개 채널 탭 ytInitialData + Watch Player 파서)으로 전환합니다.');
        }
      }
    }
    if (runner) {
      sources.youtubeToolVersion = runner.version;
      sources.youtubeToolDownloaded = Boolean(runner.downloaded);
      if (runner.offlineFallback) warnings.push('도구 업데이트를 확인할 수 없어 검증된 기존 버전으로 수집합니다.');
      if (wantScanFallback) {
        const allowShorts = Boolean(options.includeShorts ?? streamer?.includeShorts ?? false);
        scanYoutube = params => scanYoutubeChannelTabsKeyless({ ...params, ...runner, includeShorts: allowShorts });
      }
    }
  }
  const existingPriorPacket = review ? await readProgress(join(paths.stateDir, 'annual-review.json')) : null;
  const isContextFirstReview = Boolean(review && (contextFirst || existingPriorPacket?.mode === 'context-first'));
  let recurate = false;
  if (syncVideos) {
    const preparedHistory = provided || (historyFile && await preparePublicHistory({
      ...historyOptions, channelId: streamer.channelId,
    }));
    const sync = await runSyncOnce(paths.root, {
      ...options, automatic, sweepStartedAt, youtubeCacheDir, youtubeEndMs:Math.min(nowMs,Date.parse(range.end + 'T23:59:59.999+09:00')), syncChzzk: !youtubeOnly, preparedHistory, scanYoutube, tabCache, youtubePausedUntil: pausedUntil, youtubeArchive: options.publicOnly, fullBackfill: true, cutoffMs: Date.parse(range.from + 'T00:00:00+09:00'),
      ...(flags.chzzk && !flags.existing && !flags['fetch-youtube'] ? { resetPaginationCursor: true } : {}),
      objectiveOnly: isContextFirstReview || Boolean(options.objectiveOnly),
      deferReplayHeuristics: isContextFirstReview,
    });
    if (sync.history) reportHistory(sync.history);
    if (sync.deletedChzzkRecovered) sources.historyReplays = { restored: sync.deletedChzzkRecovered, inferred: 0 };
    if (streamer.youtubeChannelId || streamer.youtubeVodChannelId) {
      const { warnings: videoWarnings = [], ...collection } = sync.youtube;
      sources.youtube = collection;
      warnings.push(...videoWarnings);
      if (options.provider !== 'youtube_api' && (collection.providerBlocked || collection.providerCooldown || collection.limited)) {
        sources.youtube.botLimitHandoff = {
          detected: true,
          savedVideosCount: Number(collection.collected || 0),
          missingDetailsCount: Array.isArray(collection.detailMissingIds)
            ? collection.detailMissingIds.length
            : Number(collection.pendingDetails || 0),
          blockedUntilMs: Number(collection.blockedUntilMs || 0) || null,
          nextAction: 'request_google_official_api',
          message: '유튜브 무로그인 봇 제한이 걸려 확보된 영상까지만 저장했습니다. 대기 없이 바로 이어받으려면 Google 로그인 원클릭 연결(또는 API 키 입력)을 진행하거나, 5순위 AI(LLM) 직접 보강을 실행하세요.',
        };
      }
      const ytMissingCount = Array.isArray(collection.detailMissingIds)
        ? collection.detailMissingIds.length
        : Number(collection.pendingDetails || 0);
      const ytIncomplete = Boolean(
        !collection.exhausted
        || collection.feedOnly
        || ytMissingCount > 0
        || Number(collection.collected || 0) === 0,
      );
      if (ytIncomplete && !flags['no-llm-collect']) {
        if (!review && !automatic && fetchFn === globalThis.fetch) {
          try {
            sources.youtubeLlmCollect = await runLlmYoutubeFallbackCollect(paths.root, {
              llm: String(flags.llm || 'auto').trim().toLowerCase(),
              rootDir,
              nowMs,
              fetchFn,
            });
          } catch (llmErr) {
            sources.youtubeLlmCollect = { ok: false, skipped: true, reason: String(llmErr?.message || 'LLM_DIRECT_COLLECT_FAILED') };
          }
        }
        sources.youtubeLlmFallback = {
          tier: 5,
          needed: true,
          missingCount: ytMissingCount,
          feedOnly: Boolean(collection.feedOnly),
          exportCommand: `youtube-missing-export --workspace "${paths.root}" --out "${join(paths.stateDir, 'youtube-missing.json')}"`,
          importCommand: `youtube-import --workspace "${paths.root}" --input "${join(paths.stateDir, 'youtube-llm-collected.json')}"`,
          autoCommand: `youtube-llm-collect --workspace "${paths.root}"`,
        };
      }
    }
    if (flags.chzzk && !sync.chzzk?.v1Candidates) warnings.push('현재 공개 다시보기가 없어 기존 기록만 집계했습니다.');
    if (sync.chzzk?.missingDetails) {
      const reason = sync.chzzk.detailLimited ? '치지직 응답 제한으로 조회를 중단했습니다. ' : '';
      warnings.push(reason + '다시보기 ' + sync.chzzk.missingDetails + '개의 상세 정보를 확인하지 못했습니다. 기존 기록은 유지했습니다.');
    }
  }
  if (flags.existing && historyFile) {
    const store = await openDaylineStore(paths.root, { rootDir });
    try {
      const history = await supplementPublicHistory(store, {
        ...historyOptions, channelId: streamer.channelId, youtubeVodChannelId: streamer.youtubeVodChannelId,
      });
      reportHistory(history);
      if (history.added || history.enriched) {
        await runVodMatchLite(store, { nowMs, rootDir, objectiveOnly: isContextFirstReview });
        recurate = true;
      }
    } finally {
      store.close();
    }
  }
  const existingReceipt = review ? await readProgress(join(paths.stateDir, 'annual-review-receipt.json')) : null;
  const hasPriorReceipt = Boolean(
    existingReceipt && existingReceipt.channelId === streamer.channelId &&
    (Object.keys(existingReceipt.reviewedReplays || {}).length > 0 || Object.keys(existingReceipt.reviewedEdits || {}).length > 0),
  );
  const priorUnreviewedReplays = Array.isArray(existingPriorPacket?.unreviewedReplayIds)
    ? existingPriorPacket.unreviewedReplayIds.length
    : (hasPriorReceipt ? 0 : 1);
  // Respect the requested range on an offline refresh. Never create a
  // replacement session for a replay already covered by public history.
  if (streamer.youtubeVodChannelId && (!isContextFirstReview || (hasPriorReceipt && priorUnreviewedReplays === 0)) &&
      (syncVideos || flags['match-captions'] || flags['fetch-captions'] || historyFile)) {
    const catalog = await openDaylineStore(paths.root, { rootDir });
    try {
      const options = { youtubeVodChannelId: streamer.youtubeVodChannelId, nowMs, ...range };
      const restored = !syncVideos && await recoverDeletedChzzkBroadcastsFromOfficialReplays(catalog, {
        ...options, requireReplayClock: true,
      });
      const preHistory = await recoverPreHistoryDedicatedReplays(catalog, options);
      const { inferredCount } = await recoverPublicHistoryReplayLinks(catalog, options);
      sources.historyReplays = {
        restored: (restored?.recoveredCount || sources.historyReplays?.restored || 0) + (preHistory?.recoveredCount || 0),
        inferred: inferredCount,
        ...(preHistory?.inferredUploadDateCount ? { preHistoryUploadDateInferred: preHistory.inferredUploadDateCount } : {}),
      };
    } finally {
      catalog.close();
    }
  }
  // Re-evaluate supplied links even on an offline caption refresh of an older workspace.
  if (flags.existing && (flags['match-captions'] || flags['fetch-captions']) && !recurate && streamer.youtubeChannelId) {
    const catalog = await openDaylineStore(paths.root, { rootDir });
    try {
      await runVodMatchLite(catalog, { nowMs, rootDir, objectiveOnly: isContextFirstReview });
      recurate = true;
    } finally {
      catalog.close();
    }
  }
  recurate ||= Boolean(sources.historyReplays?.restored || sources.historyReplays?.inferred);
  // A single upload's missing date can take days to resolve. Use only an idle
  // batch after the edits were offered for review. Keep the catalog as the next step.
  const yt = sources.youtube;
  const idle = firstLook && automatic && youtubeOnly && sweepStartedAt && yt?.watchAttempts === 0 &&
    yt.nextRetryAt > nowMs && !yt.partialListing && !yt.providerBlocked && !pausedUntil;
  const prior = idle && await readProgress(join(paths.stateDir, 'annual-review.json'));
  let receiptValid = hasPriorReceipt;
  let residualTargets = null;
  if (isContextFirstReview && streamer.youtubeChannelId) {
    const { selectResidualCaptionTargets } = await import('./recap-review.mjs');
    const allowOnlineCaptionFetch = !flags['match-captions'] && !pausedUntil && typeof fetchFn === 'function' && Boolean(flags['fetch-captions'] || automatic);
    residualTargets = await selectResidualCaptionTargets(paths.root, range, { rootDir, nowMs, allowOnlineFetch: allowOnlineCaptionFetch });
    receiptValid = residualTargets.receiptValid;
  }
  const receiptHeldEditIds = residualTargets
    ? residualTargets.hostHeldEditIds
    : [];
  const hasUnreviewedEditsInPacket = Boolean(
    prior && (Array.isArray(prior.unreviewedEditIds) ? prior.unreviewedEditIds.length > 0 : !receiptValid),
  );
  // Only enter residual caption fetching on an idle slot AFTER the host LLM has
  // actually submitted decisions (annual-review-receipt.json) and left held edits.
  // Never start heavy caption downloads solely from annual-review.json preparedAt!
  const residualSlot = Boolean(
    prior?.mode === 'context-first' && prior.channelId === streamer.channelId &&
    prior.sweepStartedAt === sweepStartedAt && prior.preparedAt < nowMs && prior.from === range.from &&
    prior.end === range.end && Array.isArray(prior.videos) && prior.videos.length > 0 &&
    receiptValid && !hasUnreviewedEditsInPacket && receiptHeldEditIds.length > 0,
  );
  const waitForHostReview = Boolean(flags['agent-review']) || (automatic && isContextFirstReview);
  const captionAllowed = isContextFirstReview && waitForHostReview
    ? (receiptValid && receiptHeldEditIds.length > 0 && (!firstLook || residualSlot))
    : true;
  if (streamer.youtubeChannelId && (syncVideos || flags['match-captions'] || flags['fetch-captions'])) {
    if (!captionAllowed) {
      const skipReason = !receiptValid ? 'awaiting_host_review' : (receiptHeldEditIds.length === 0 ? 'no_held_edits' : 'deferred_first_look');
      sources.captions = {
        skipped: true,
        skipReason,
        ...(firstLook && automatic ? { deferredForReview: true } : {}),
        publicAttempts: 0,
        publicCaptions: 0,
        alignedEdits: 0,
        pairedReplays: 0,
        totalIntervals: 0,
        editsEvaluated: 0,
        editsWithCaptions: 0,
        editsWithSources: 0,
        replaysWithVtt: 0,
        editsAwaitingCaptions: receiptHeldEditIds.length + (residualTargets?.unreviewedEditIds?.length || 0),
        sets: {
          hostDecidedIds: residualTargets?.hostDecidedIds || [],
          hostHeldEditIds: receiptHeldEditIds,
          captionRequestedIds: [],
          captionSecuredIds: [],
          captionNewlyLinkedIds: [],
          stillHeldIds: receiptHeldEditIds,
        },
      };
    } else {
      const providerBlocked = Boolean(pausedUntil || (sources.youtube?.providerBlocked ?? sources.youtube?.limited));
      // Keep a newly private upload out of the subsequent caption-only batches,
      // even when an older playable row still exists in the local database.
      let restrictedVideoIds = sources.youtube?.restrictedVideoIds;
      if (automatic && sweepStartedAt && flags['fetch-captions']) {
        restrictedVideoIds = [...await catalogRestrictions(paths.stateDir,streamer,range.from,sweepStartedAt)];
      }
      const catalogBusy = automatic && sweepStartedAt && syncVideos && sources.youtube?.watchAttempts !== 0;
      const reviewedEditIds = isContextFirstReview ? new Set(receiptHeldEditIds) : undefined;
      const hostHeldHintsByEditId = isContextFirstReview ? (residualTargets?.hostHeldHintsByEditId || null) : null;
      const captions = await runRecapCaptions(paths.root, {
        ...range, nowMs, rootDir, runner, toolsDir, youtubeCacheDir, resume: youtubeOnly || Boolean(flags['fetch-captions']),
        automatic, sweepStartedAt, includeReviewEdits: review, restrictedVideoIds,
        reviewedEditIds,
        hostHeldHintsByEditId,
        noToolDownloads: Boolean(flags['no-tool-downloads']),
        fetchFn: flags['match-captions'] || providerBlocked || catalogBusy ? null : fetchFn,
      });
      warnings.push(...captions.warnings);
      const { publicAttempts, publicCaptions, alignedEdits, pairedReplays, totalIntervals,
        editsEvaluated, editsWithCaptions, editsWithSources, replaysWithVtt, captionRoute, captionOutcomes, editsAwaitingCaptions, editsWithoutOriginal,
        hostHeldEditsCount = 0, editsWithSourceCandidatesCount = 0, withoutOriginalReasons = null,
        sourceReplayTargetIds = [], sourceReplayRequestedIds = [], sourceReplaySecuredIds = [],
        nominatedSourceTargetIds = [], nominatedSourceRequestedIds = [], nominatedSourceSecuredIds = [],
        nominatedComparisonsExecutedCount = 0, cacheOnlyComparisonsCount = 0, pendingNominatedEditsCount = 0,
        comparablePairsCount = 0, alignedSessionVerifiedEdits = 0, alignedSessionInferredEdits = 0, unalignedComparableEdits = 0,
        audioAlignedEdits = 0, audioIntervalsAdded = 0, vodmatchSummary = null,
        captionRequestedIds = [], captionSecuredIds = [], captionNewlyLinkedIds = [], stillHeldIds = [] } = captions;
      sources.captions = { publicAttempts, publicCaptions, alignedEdits, pairedReplays, totalIntervals,
        editsEvaluated, editsWithCaptions, editsWithSources, replaysWithVtt, captionRoute, captionOutcomes,
        editsAwaitingCaptions, editsWithoutOriginal,
        hostHeldEditsCount, editsWithSourceCandidatesCount, withoutOriginalReasons,
        sourceReplayTargetIds, sourceReplayRequestedIds, sourceReplaySecuredIds,
        nominatedSourceTargetIds, nominatedSourceRequestedIds, nominatedSourceSecuredIds,
        nominatedComparisonsExecutedCount, cacheOnlyComparisonsCount, pendingNominatedEditsCount,
        comparablePairsCount, alignedSessionVerifiedEdits, alignedSessionInferredEdits, unalignedComparableEdits,
        audioAlignedEdits, audioIntervalsAdded,
        ...(vodmatchSummary ? { vodmatchSummary } : {}),
        limited: Boolean(providerBlocked || captions.runnerBlocked),
        sets: {
          hostDecidedIds: residualTargets?.hostDecidedIds || [],
          hostHeldEditIds: receiptHeldEditIds,
          captionRequestedIds,
          captionSecuredIds,
          captionNewlyLinkedIds,
          stillHeldIds,
        },
        ...(firstLook && automatic && !residualSlot ? { deferredForReview: true } : {}),
        ...(providerBlocked ? {blockedBy: sources.youtube?.stopReason || 'provider_cooldown', blockedUntilMs: pausedUntil || sources.youtube?.blockedUntilMs} :
          captions.runnerBlocked ? {blockedBy: 'caption_provider', blockedUntilMs: captions.runnerBlockedUntilMs} : {}),
      };
      recurate ||= Boolean(alignedEdits || pairedReplays);
    }
  }
  const store = await openDaylineStore(paths.root, { rootDir });
  try {
    if (records) {
      await store.withTransaction(async () => {
        for (const record of records) await engine.studioApi.upsertRecordStudioOp(store.DB, record, { nowMs });
      });
    }
    if (records || recurate) {
      const context = { channelId: streamer.channelId || streamer.slug, workspaceDir: paths.root, nowMs, rootDir };
      await computeAndSaveQuantitativeCurations(store, context);
      await extractAndSaveActivities(store, context);
    }
    if (streamer.channelId) {
      // Count individual replay URLs before the period viewer groups consecutive segments.
      sources.chzzk = { ...store.sqlite.prepare(`
        SELECT COUNT(DISTINCT v.video_id) AS videos,
               COUNT(DISTINCT CASE WHEN v.playback_status = 'playable' THEN v.video_id END) AS playable,
               COUNT(DISTINCT CASE WHEN v.playback_status = 'restricted' THEN v.video_id END) AS restricted
          FROM dayline_archive_videos v LEFT JOIN dayline_archive_relations r
            ON r.platform = v.platform AND r.video_id = v.video_id AND r.relation = 'broadcast_replay'
         WHERE v.platform = 'chzzk' AND v.playback_status <> 'withdrawn'
           AND COALESCE(r.local_date, v.published_on) BETWEEN ? AND ?`).get(range.from, range.end) };
    }
    if (streamer.youtubeChannelId || streamer.youtubeVodChannelId) {
      sources.videos = store.sqlite.prepare(`SELECT video_kind AS kind, COUNT(*) AS count,
        SUM(CASE WHEN EXISTS (SELECT 1 FROM dayline_video_observations o
          WHERE o.platform = v.platform AND o.video_id = v.video_id AND o.view_count > 0) THEN 1 ELSE 0 END) AS withViews,
        SUM(CASE WHEN v.match_status IN ('verified','verified_broadcast','multi_broadcast','inferred')
          AND EXISTS(SELECT 1 FROM dayline_archive_relations r WHERE r.platform=v.platform AND r.video_id=v.video_id
          AND r.relation IN ('broadcast_replay','broadcast_edit') AND r.local_date BETWEEN ? AND ?
          AND (v.match_status='inferred' OR json_extract(v.metadata_json,'$.matchProof')='llm_assist_high'
            OR instr(r.evidence,'topic_duration_replay_pair')>0 OR instr(r.evidence,'vtt_replay_window_pair')>0))
          THEN 1 ELSE 0 END) AS inferred,
        SUM(CASE WHEN v.match_status IN ('verified','verified_broadcast','multi_broadcast','inferred')
          AND EXISTS (SELECT 1 FROM dayline_archive_relations r
          WHERE r.platform = v.platform AND r.video_id = v.video_id AND r.relation IN ('broadcast_replay','broadcast_edit')
          AND r.local_date BETWEEN ? AND ?) THEN 1 ELSE 0 END) AS linked
        FROM dayline_archive_videos v WHERE platform='youtube' AND playback_status <> 'withdrawn'
          AND NOT COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)
          AND published_on BETWEEN ? AND ?
        GROUP BY video_kind ORDER BY video_kind`).all(range.from, range.end, range.from, range.end, range.from, range.end);
      for (const row of sources.videos) {
        row.unlinked = row.count - row.linked;
        row.confirmed = row.linked - row.inferred;
      }
    }
    // An upload this year may be a rerun of a stream from a previous year.
    if (streamer.youtubeVodChannelId) {
      const uploads = store.sqlite.prepare(`SELECT title, published_on, json_extract(metadata_json,'$.description') AS description,
        match_status IN ('verified','verified_broadcast','multi_broadcast','inferred') AND EXISTS (
          SELECT 1 FROM dayline_archive_relations r WHERE r.platform=v.platform AND r.video_id=v.video_id
          AND r.relation='broadcast_replay' AND r.local_date BETWEEN ? AND ?) AS linked
        FROM dayline_archive_videos v WHERE platform='youtube' AND video_kind='youtube_full_replay'
        AND playback_status <> 'withdrawn' AND NOT COALESCE(json_extract(metadata_json,'$.withdrawn'),0)
        AND published_on BETWEEN ? AND ? AND channel_id = ?`)
        .all(range.from, range.end, range.from, range.end, streamer.youtubeVodChannelId);
      sources.replayDates = replayDateCoverage(uploads, range);
    }
    if (flags.chzzk || flags['fetch-artwork']) {
      const viewer = await import(pathToFileURL(join(engine.layout.viewerTemplateDir, 'content.js')).href);
      sources.artwork = await collectGameArtwork(store, {
        ...range, channelId:streamer.channelId, viewer, request:fetchFn,
        aliasGroups:engine.categoryAliases.CATEGORY_ALIAS_GROUPS, limit: 160,
      });
    }
    const shouldAutoCurate = flags['auto-curate'] === true || (!flags['no-auto-curate'] && Boolean(flags.chzzk || flags.records) && !flags['agent-review']);
    if (shouldAutoCurate) {
      try {
        const captionsAlreadyRan = Boolean(sources.captions && !sources.captions.skipped);
        sources.autoCurate = await runAutoCurate(paths.root, {
          llm: String(flags.llm || 'auto').trim().toLowerCase(),
          skipSync: true,
          skipVodmatch: Boolean(flags['skip-vodmatch'] || captionsAlreadyRan),
          runVodmatch: !flags['skip-vodmatch'] && !captionsAlreadyRan,
          full: true,
          rootDir,
          nowMs,
        });
        channelPack = await readWorkspacePack(paths, engine);
      } catch (err) {
        const reason = String(err?.message || 'AUTO_CURATE_UNAVAILABLE');
        sources.autoCurate = { ok: false, skipped: true, reason };
        warnings.push(`자동 AI 활동 분류를 건너뛰었습니다(${reason}). 기본 규칙 기반 분류는 반영되었으며, AI 에이전트/CLI(codex·claude·gemini)에서 이어서 정밀 분류할 수 있습니다.`);
      }
    }
    channelPack = await withReviewedGames(store, channelPack);
    const query = new URLSearchParams({ ...range, months: '12' });
    const { broadcasts, featuredIds } = await engine.periodApi.publicPeriod(store.DB, query, nowMs, null, { channelPack });
    const days = [...new Set(broadcasts.map(b => b.broadcastDate))].sort();
    // Period cards omit very short segments. An exact collector category still counts as evidence.
    const recorded = new Set(store.sqlite.prepare(`SELECT record_id FROM broadcast_records
      WHERE source='collector' AND local_date BETWEEN ? AND ? AND lower(trim(category)) NOT IN ('','미분류','unknown')
      AND NOT COALESCE(json_extract(details_json,'$.withdrawn'),0)`).all(range.from,range.end)
      .map(r => 'record:collector:' + r.record_id));
    const missing = broadcasts.filter(b => !recorded.has(b.recordKey) && !b.categories?.some(c => String(c || '').trim()));
    const missingGame = missing.length;
    const evidenceId = b => b.originalVodId || b.recordKey;
    const nonGame = missing.filter(b => channelPack.programmeLabels?.[evidenceId(b)]).length;
    const inferredGames = missing.filter(b => !channelPack.programmeLabels?.[evidenceId(b)]
      && channelPack.inferredVodCategories?.[evidenceId(b)]).length;
    const unclassified = missingGame - nonGame - inferredGames;
    if (unclassified) warnings.push(`내용을 더 확인할 방송이 ${unclassified}건입니다. 자료가 부족한 회차는 스토리 게임으로 자동 분류하지 않습니다.`);
    if (review && (broadcasts.length || streamer.youtubeChannelId || streamer.youtubeVodChannelId)) {
      const { prepareAnnualReview } = await import('./recap-review.mjs');
      // An original mixed-channel job may discover new citations days after the first batch.
      const followup = Boolean(automatic && reviewCitations && sweepStartedAt &&
        (youtubeOnly || flags['fetch-captions']) && !sources.youtube?.providerBlocked && !sources.captions?.limited);
      const keepContextFirst = Boolean(
        firstLook || (contextFirst && !followup && (!existingPriorPacket || existingPriorPacket.mode === 'context-first')),
      );
      reviewReport = await prepareAnnualReview(paths.root, range, {
        rootDir, nowMs, sweepStartedAt, followup, contextFirst: keepContextFirst, fetchFn:flags.chzzk || followup ? fetchFn : null, year:flags.year,
      });
      if (reviewReport.unavailablePeers) warnings.push('시각을 확인할 수 없는 다른 방송인의 영상은 연결 근거에서 제외했습니다.');
    }
    // Preserve unattended collection if the host has not yet submitted review decisions.
    if (firstLook && automatic && syncVideos && (!sources.captions || sources.captions.skipped) && (reviewReport?.editsPendingReview || reviewReport?.editsToReview)) {
      sources.captions = {
        ...(sources.captions || {}),
        publicAttempts: 0,
        publicCaptions: 0,
        editsAwaitingCaptions: reviewReport.editsPendingReview ?? reviewReport.editsToReview,
        reviewStatus: reviewReport.reviewStatus || 'awaiting_host_review',
        deferredForReview: true,
      };
    }
    const savedJobForStep = flags['fetch-captions'] && !sources.youtube
      ? await readProgress(join(paths.stateDir, 'youtube-resume.json'))
      : null;
    const savedCatalogIncomplete = Boolean(
      savedJobForStep
      && savedJobForStep.channel === youtubeChannelKey(streamer)
      && savedJobForStep.year === flags.year
      && savedJobForStep.stage === 'catalog'
      && savedJobForStep.catalog?.exhausted === false,
    );
    const youtubeResume = nextYoutubeStep(sources, flags, paths.root, {
      savedCatalogIncomplete,
      persistedIncludeShorts: Boolean(streamer?.includeShorts),
    });
    if (youtubeResume?.stage === 'catalog') {
      warnings.push('유튜브 목록이나 게시일을 모두 확인하지 못했습니다. 자막 대기 수는 수집된 영상만 집계합니다.');
    }
    const calendarParams = `month=${(days.at(-1) || range.end).slice(0, 7)}&archiveFrom=${range.from}&archiveEnd=${range.end}`;
    const monthly = {};
    for (const b of broadcasts) {
      const month = b.broadcastDate.slice(0, 7);
      monthly[month] = (monthly[month] || 0) + 1;
    }
    const highlights = featuredIds.slice(0, 3).map(id => broadcasts.find(b => b.id === id)).filter(Boolean)
      .map(b => ({ date: b.broadcastDate, title: b.displayTitle || b.title }));
    // Track B (Chzzk-only replay channel): surface explicit record_ai vs Whisper choice UX.
    // NEVER auto-run Whisper non-TTY; require explicit --confirm-heavy-stt confirmation.
    const hasYoutubeReplayChannel = Boolean(streamer.youtubeVodChannelId);
    let chzzkOnlyMatchChoice = null;
    let sttPlanAll = null;
    let sttPlanNominated = null;
    let whisperResult = null;
    let selectedChzzkMatchMode = String(flags['chzzk-match-mode'] || 'record_ai').trim().toLowerCase();
    let selectedSttScope = String(flags['stt-scope'] || 'nominated').trim().toLowerCase() === 'all' ? 'all' : 'nominated';
    if (!hasYoutubeReplayChannel && streamer.channelId && streamer.youtubeChannelId) {
      try {
        const { planLocalSttVodMatch, runLocalSttVodMatch } = await import('./vodmatch-assist.mjs');
        sttPlanNominated = await planLocalSttVodMatch(paths.root, { months: 12, sttScope: 'nominated', rootDir, nowMs });
        sttPlanAll = await planLocalSttVodMatch(paths.root, { months: 12, sttScope: 'all', rootDir, nowMs });
        chzzkOnlyMatchChoice = {
          hasYoutubeReplayChannel: false,
          recommended: 'record_ai',
          selectedMode: selectedChzzkMatchMode,
          sttScope: selectedSttScope,
          playableChzzkVodCount: sttPlanAll.playableChzzkVodCount,
          expiredOrMissingVodCount: sttPlanAll.expiredOrMissingVodCount,
          adultVodCount: sttPlanAll.adultVodCount,
          totalPlayableHours: sttPlanAll.totalPlayableHours,
          estimatedWhisperGpuHours: sttPlanAll.estimatedWhisperGpuHours,
          estimatedWhisperCpuHours: sttPlanAll.estimatedWhisperCpuHours,
          nominatedPlayableCount: sttPlanNominated.candidateBroadcastCount,
          nominatedHours: sttPlanNominated.totalPlayableHours,
          warningKo: sttPlanAll.warningKo,
          options: ['record_ai', 'whisper_nominated', 'whisper_all'],
        };
        if (selectedChzzkMatchMode !== 'whisper' && !flags['chzzk-match-mode'] && Boolean(process.stdin?.isTTY && process.stdout?.isTTY) && !automatic && !flags['no-youtube-prompt'] && fetchFn === globalThis.fetch) {
          const readline = await import('node:readline/promises');
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          try {
            console.log(`\n[CVA-Dayline Track B] ${sttPlanAll.warningKo}`);
            console.log('1) 방송기록 · AI 문맥 + 경량 8kHz 오디오 (권장 기본값 · 약 3~10분)');
            console.log(`2) 로컬 Whisper 정밀 전사 (후보 우선 ${sttPlanNominated.candidateBroadcastCount}편 / 전체 ${sttPlanAll.playableChzzkVodCount}편 · 어마어마한 시간/점유율 주의!)`);
            const ans = String(await rl.question('선택 [1/2, Enter=1]: ')).trim() || '1';
            if (ans === '2') {
              const scopeAns = String(await rl.question('Whisper 범위 [1=유력 후보 우선(권장), 2=전체 전수, Enter=1]: ')).trim() || '1';
              selectedSttScope = scopeAns === '2' ? 'all' : 'nominated';
              const confirmAns = String(await rl.question('정말 장시간 로컬 Whisper 전사를 시작할까요? [y/N]: ')).trim().toLowerCase();
              if (confirmAns === 'y' || confirmAns === 'yes') {
                selectedChzzkMatchMode = 'whisper';
                flags['confirm-heavy-stt'] = true;
              } else {
                console.log('취소되었습니다. 권장 기본값 [1] record_ai로 계속합니다.');
              }
            }
          } finally {
            rl.close();
          }
        }
        if (selectedChzzkMatchMode === 'whisper') {
          if (!flags['confirm-heavy-stt']) {
            warnings.push(sttPlanNominated.warningKo);
            whisperResult = { ok: false, blocked: true, reason: 'HEAVY_STT_CONFIRMATION_REQUIRED', confirmFlag: '--confirm-heavy-stt' };
          } else {
            whisperResult = await runLocalSttVodMatch(paths.root, {
              confirmHeavyStt: true,
              months: 12,
              sttScope: selectedSttScope,
              maxBroadcasts: flags['max-broadcasts'] !== undefined ? Number(flags['max-broadcasts']) : 10,
              sttCommand: flags['stt-cmd'] ? String(flags['stt-cmd']) : (process.env.CVA_DAYLINE_STT_CMD || ''),
              rootDir,
              nowMs,
            });
          }
        } else {
          warnings.push(`치지직 다시보기 전용 채널 감지: 권장 기본값 record_ai로 진행했습니다 (재생 가능 VOD ${sttPlanAll.playableChzzkVodCount}편, 만료·미보관 ${sttPlanAll.expiredOrMissingVodCount}편, 19+ ${sttPlanAll.adultVodCount}편). 정밀 Whisper 전사는 --chzzk-match-mode whisper --stt-scope nominated --confirm-heavy-stt 로 명시 실행하세요.`);
        }
        if (chzzkOnlyMatchChoice) {
          chzzkOnlyMatchChoice.selectedMode = selectedChzzkMatchMode;
          chzzkOnlyMatchChoice.sttScope = selectedSttScope;
        }
      } catch (err) {
        warnings.push(`Track B 선택 안내 준비 중 오류: ${String(err?.message || 'TRACK_B_PLAN_FAILED')}`);
      }
    }

    return {
      ok: true, warnings, sources,
      hasYoutubeReplayChannel,
      ...(chzzkOnlyMatchChoice ? { chzzkOnlyMatchChoice } : {}),
      ...(whisperResult ? { whisper: whisperResult } : {}),
      ...(sources.captions?.vodmatchSummary ? { vodmatchSummary: sources.captions.vodmatchSummary } : {}),
      ...(youtubeResume ? { youtubeResume } : {}), ...(reviewReport ? { review: reviewReport, ...(reviewReport.reviewStatus ? { reviewStatus: reviewReport.reviewStatus } : {}) } : {}), status: broadcasts.length ? 'ready' : 'no_records', streamer: streamer.name,
      workspace: paths.root, ...range, timeZone: 'Asia/Seoul', broadcasts: broadcasts.length,
      missingGame, nonGame, inferredGames, unclassified, days: days.length, first: days[0] ?? null, last: days.at(-1) ?? null, monthly, highlights,
      coverage: broadcasts.length ? '확인된 방송만 집계했습니다. 휴방 추정은 참고 표시이며 확정 기록에 포함하지 않습니다.'
        : '이 기간에 확인된 방송이 없습니다. 채널·연도를 확인하거나 방송 기록 파일을 사용하세요.',
      links: {
        calendar: `/?${calendarParams}`,
        search: `/?view=search&from=${range.from}&to=${range.end}&${calendarParams}`,
        period: `/period/?${query}&to=${range.end}`,
        timeline: `/timeline/?${query}`,
      },
    };
  } finally {
    store.close();
  }
}
