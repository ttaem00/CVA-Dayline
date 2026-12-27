import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAutoCurate } from './auto-curate.mjs';
import { toKstDate } from './chzzk-sync.mjs';
import { createSyncDaemon } from './daemon.mjs';
import { loadSharedEngine } from './deps.mjs';
import { exportStaticSite } from './export-static.mjs';
import { collectGameArtwork } from './game-artwork.mjs';
import { initWorkspace } from './init.mjs';
import { preparePublicHistory } from './public-history.mjs';
import { startDaylineServer } from './server.mjs';
import { openDaylineStore, readEnvLocalFile, resolveWorkspacePaths } from './store.mjs';
import { runSyncOnce } from './sync.mjs';
import { runLlmYoutubeFallbackCollect } from './youtube-llm-collect.mjs';

export async function runSetup(workspaceDir, options = {}) {
  const ytdlpEnabled = options.ytdlpSlowEnrich !== false;
  const includeShorts = options.includeShorts !== false;
  const initResult = await initWorkspace(workspaceDir, {
    ...options,
    ytdlpSlowEnrich: ytdlpEnabled,
    includeShorts,
  });
  const nowMs = options.nowMs ?? Date.now();
  const end = toKstDate(nowMs);
  const from = new Date(Date.parse(end) - 365 * 86_400_000).toISOString().slice(0, 10);
  const paths = resolveWorkspacePaths(workspaceDir);
  let effectiveProvider = initResult.collector?.provider || options.provider;
  let effectiveApiKey = String(options.youtubeApiKey || '').trim();
  let youtubeApiPrompt = null;
  let youtubeKeySetup = null;
  const hasYoutube = Boolean(initResult.streamer?.youtubeChannelId || initResult.streamer?.youtubeVodChannelId);
  if (hasYoutube && !effectiveApiKey) {
    const envLocal = await readEnvLocalFile(paths.envLocalPath).catch(() => ({}));
    effectiveApiKey = String(envLocal.YOUTUBE_API_KEY || process.env.YOUTUBE_API_KEY || '').trim();
  }
  if (hasYoutube && !effectiveApiKey && (!options.fetchFn || options.fetchFn === globalThis.fetch)) {
    const {
      ensurePortableGcloudSdk,
      inspectGoogleCloudSetup,
      persistYoutubeApiKeyToWorkspace,
      runSetupYoutubeKey,
      spawnGcloudBrowserLogin,
    } = await import('./youtube-key-setup.mjs');
    const inspected = await inspectGoogleCloudSetup({ workspaceDir, rootDir: options.rootDir }).catch(() => null);
    const savedActs = Array.isArray(inspected?.savedConsent?.approvedActions) ? inspected.savedConsent.approvedActions : [];
    const canReuse = Boolean(
      inspected?.savedConsent
      && inspected?.activeAccountFingerprint
      && inspected.savedConsent.accountFingerprint === inspected.activeAccountFingerprint
      && inspected.savedConsent.projectId
      && !inspected.savedConsent.createNewProject
      && savedActs.includes('select_existing_project')
      && savedActs.includes('enable_youtube_api')
      && savedActs.includes('reuse_existing_key'),
    );
    if (canReuse) {
      const setupRes = await runSetupYoutubeKey(workspaceDir, {
        rootDir: options.rootDir,
        fetchFn: options.fetchFn ?? fetch,
        projectId: inspected.savedConsent.projectId,
        consent: {
          projectId: inspected.savedConsent.projectId,
          createNewProject: false,
          approvedActions: savedActs,
          accountFingerprint: inspected.activeAccountFingerprint,
          expectedAccountFingerprint: inspected.activeAccountFingerprint,
        },
      });
      youtubeKeySetup = setupRes;
      if (setupRes?.ok) {
        const refreshedEnv = await readEnvLocalFile(paths.envLocalPath).catch(() => ({}));
        effectiveApiKey = String(refreshedEnv.YOUTUBE_API_KEY || '').trim();
        if (effectiveApiKey) effectiveProvider = 'youtube_api';
      }
    } else if (Boolean(process.stdin?.isTTY && process.stdout?.isTTY) && !options.noYoutubePrompt) {
      const readline = await import('node:readline/promises');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const acctInfo = inspected?.hasActiveAccount
          ? `감지된 Google 계정: ${inspected.activeAccountMasked}`
          : (inspected?.installed ? 'gcloud 설치됨(로그인 필요)' : 'gcloud 미설치');
        console.log(`\n[CVA-Dayline setup] 유튜브 채널이 감지되었습니다 (${acctInfo}).`);
        console.log('1) Google 로그인으로 원클릭 연결 (기본 권장 · 기존 프로젝트 보호 · 800편+ 고속 전수 수집)');
        console.log('2) 이미 발급받은 YouTube API 키(AIza...) 직접 입력');
        console.log('3) 무로그인 다단계 자동 폴백 수집으로 계속 (yt-dlp → 직접 스크립트 → RSS → AI 직접 보강)');
        const rawChoice = String(await rl.question('선택 [1/2/3, Enter=1]: ')).trim();
        const choice = rawChoice || '1';
        if (choice === '1') {
          let activeInfo = inspected;
          if (!activeInfo?.installed && !options.noToolDownloads) {
            console.log('Google Cloud CLI를 작업공간 전용(.tools/google-cloud-sdk)으로 자동 설치합니다 (전역 PATH/레지스트리 변경 없음)...');
            const inst = await ensurePortableGcloudSdk(workspaceDir, { allowDownload: true }).catch(() => null);
            if (inst?.ok) {
              activeInfo = await inspectGoogleCloudSetup({ workspaceDir, rootDir: options.rootDir }).catch(() => activeInfo);
            }
          }
          if (!activeInfo?.installed) {
            console.log('Google Cloud CLI를 자동 준비하지 못했습니다. [2] API 키 직접 입력 또는 [3] 무로그인 폴백을 이용해 주세요.');
          } else {
            if (!activeInfo.hasActiveAccount) {
              await spawnGcloudBrowserLogin({ workspaceDir }).done;
              activeInfo = await inspectGoogleCloudSetup({ workspaceDir, rootDir: options.rootDir }).catch(() => activeInfo);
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
              } else {
                approved = false;
              }
            }
            if (approved && (createNew || pickedProjectId)) {
              const setupRes = await runSetupYoutubeKey(workspaceDir, {
                rootDir: options.rootDir,
                fetchFn: options.fetchFn ?? fetch,
                projectId: createNew ? '' : pickedProjectId,
                createNewProject: createNew,
                allowCreateProject: createNew,
                consent: {
                  projectId: createNew ? '' : pickedProjectId,
                  createNewProject: createNew,
                  approvedActions: [createNew ? 'create_new_project' : 'select_existing_project', 'enable_youtube_api', 'reuse_existing_key', 'create_restricted_key'],
                  ...(activeInfo?.activeAccountFingerprint ? { accountFingerprint: activeInfo.activeAccountFingerprint, expectedAccountFingerprint: activeInfo.activeAccountFingerprint } : {}),
                },
              });
              youtubeKeySetup = setupRes;
              if (setupRes?.ok) {
                const refreshedEnv = await readEnvLocalFile(paths.envLocalPath).catch(() => ({}));
                effectiveApiKey = String(refreshedEnv.YOUTUBE_API_KEY || '').trim();
                if (effectiveApiKey) effectiveProvider = 'youtube_api';
              }
            }
          }
        } else if (choice === '2') {
          const rawKey = String(await rl.question('YouTube Data API v3 키 입력: ')).trim();
          if (rawKey) {
            await persistYoutubeApiKeyToWorkspace(workspaceDir, rawKey, { rootDir: options.rootDir, fetchFn: options.fetchFn ?? fetch }).catch(() => {});
            const refreshedEnv = await readEnvLocalFile(paths.envLocalPath).catch(() => ({}));
            effectiveApiKey = String(refreshedEnv.YOUTUBE_API_KEY || '').trim();
            if (effectiveApiKey) effectiveProvider = 'youtube_api';
          }
        }
      } finally {
        rl.close();
      }
    }
    if (!effectiveApiKey) {
      youtubeApiPrompt = {
        requiredByDefault: true,
        status: 'awaiting_one_time_consent_or_fallback',
        installed: Boolean(inspected?.installed),
        hasActiveAccount: Boolean(inspected?.hasActiveAccount),
        activeAccountMasked: inspected?.activeAccountMasked || '',
        defaultProjectId: inspected?.defaultProjectId || '',
        projects: Array.isArray(inspected?.projects) ? inspected.projects.slice(0, 12) : [],
        consoleCredentialsUrl: inspected?.consoleUrls?.credentials || 'https://console.cloud.google.com/apis/credentials',
        fallbackChain: ['youtube_api', 'ytdlp_keyless', 'direct_script', 'rss_public', 'llm_direct'],
      };
    }
  }
  const historyFile = options.history === 'off' ? null : (options.history ?? 'chhez');
  let preparedHistory = null;
  if (historyFile && initResult.streamer?.channelId) {
    try {
      preparedHistory = await preparePublicHistory({
        channelId: initResult.streamer.channelId,
        from,
        end,
        historyFile,
        fetchFn: options.fetchFn ?? fetch,
        nowMs,
        rootDir: options.rootDir,
        toolsDir: join(workspaceDir, '.tools'),
      });
    } catch {
      preparedHistory = null;
    }
  }
  const syncResult = await runSyncOnce(workspaceDir, {
    ...options,
    provider: effectiveProvider,
    ...(effectiveApiKey ? { youtubeApiKey: effectiveApiKey } : {}),
    ytdlpSlowEnrich: ytdlpEnabled,
    ytdlpBackfill: ytdlpEnabled,
    directScriptBackfill: options.directScriptBackfill !== false,
    includeShorts,
    enrichDelayMs: options.enrichDelayMs ?? 250,
    maxPlaylistItems: options.maxPlaylistItems ?? 800,
    ...(preparedHistory ? { preparedHistory } : {}),
    fullBackfill: true,
  });

  const ytMissingCount = Array.isArray(syncResult?.youtube?.detailMissingIds)
    ? syncResult.youtube.detailMissingIds.length
    : Number(syncResult?.youtube?.pendingDetails || 0);
  const ytIncomplete = Boolean(
    hasYoutube && syncResult?.youtube && (
      !syncResult.youtube.exhausted
      || syncResult.youtube.feedOnly
      || ytMissingCount > 0
      || Number(syncResult.youtube.collected || 0) === 0
    ),
  );
  let youtubeLlmCollect = null;
  if (ytIncomplete && !options.noLlmCollect && (!options.fetchFn || options.fetchFn === globalThis.fetch)) {
    try {
      youtubeLlmCollect = await runLlmYoutubeFallbackCollect(workspaceDir, {
        llm: options.llm || 'auto',
        rootDir: options.rootDir,
        nowMs: options.nowMs,
        fetchFn: options.fetchFn ?? fetch,
      });
    } catch (err) {
      youtubeLlmCollect = { ok: false, skipped: true, reason: err?.message || 'LLM_DIRECT_COLLECT_FAILED' };
    }
  }

  let artworkResult = null;
  if (initResult.streamer?.channelId) {
    try {
      const engine = await loadSharedEngine(options.rootDir);
      const viewer = await import(pathToFileURL(join(engine.layout.viewerTemplateDir, 'content.js')).href);
      const store = await openDaylineStore(workspaceDir, { rootDir: options.rootDir });
      try {
        artworkResult = await collectGameArtwork(store, {
          from,
          end,
          channelId: initResult.streamer.channelId,
          viewer,
          request: options.fetchFn ?? fetch,
          aliasGroups: engine.categoryAliases.CATEGORY_ALIAS_GROUPS,
          limit: 160,
        });
      } finally {
        store.close();
      }
    } catch {
      artworkResult = { ok: false, skipped: true };
    }
  }

  let autoCurateResult = null;
  if (options.autoCurate !== false) {
    try {
      autoCurateResult = await runAutoCurate(workspaceDir, {
        llm: options.llm || 'auto',
        skipSync: true,
        skipVodmatch: Boolean(options.skipVodmatch),
        runVodmatch: !options.skipVodmatch,
        full: true,
        rootDir: options.rootDir,
        nowMs: options.nowMs,
      });
    } catch (err) {
      autoCurateResult = { ok: false, skipped: true, reason: err?.message || 'AUTO_CURATE_UNAVAILABLE' };
    }
  }

  let exportResult = null;
  if (options.exportOutDir) {
    exportResult = await exportStaticSite({
      workspace: workspaceDir,
      outDir: options.exportOutDir,
      basePath: String(options.basePath || ''),
      nowMs: options.nowMs,
      rootDir: options.rootDir,
    });
  }

  let serverInfo = null;
  let stopDaemon = null;
  if (options.serve !== false) {
    const port = options.port !== undefined ? Number(options.port) : 18791;
    const intervalMs = Number(options.intervalMs || 3_600_000);
    const srv = await startDaylineServer({
      workspace: workspaceDir,
      port,
      liveFetch: options.fetchFn ?? fetch,
      rootDir: options.rootDir,
    });
    const daemon = createSyncDaemon({
      workspace: workspaceDir,
      intervalMs,
      rootDir: options.rootDir,
    });
    const stopTimer = daemon.start({ runImmediately: false });
    stopDaemon = async () => {
      stopTimer();
      await srv.close();
    };
    serverInfo = { origin: srv.origin, port: srv.port, intervalMs };
  }

  let chzzkOnlyMatchChoice = null;
  if (!initResult.streamer?.youtubeVodChannelId && initResult.streamer?.channelId && initResult.streamer?.youtubeChannelId) {
    try {
      const { planLocalSttVodMatch } = await import('./vodmatch-assist.mjs');
      const [planNom, planAll] = await Promise.all([
        planLocalSttVodMatch(workspaceDir, { months: 12, sttScope: 'nominated', rootDir: options.rootDir, nowMs }),
        planLocalSttVodMatch(workspaceDir, { months: 12, sttScope: 'all', rootDir: options.rootDir, nowMs }),
      ]);
      chzzkOnlyMatchChoice = {
        hasYoutubeReplayChannel: false,
        recommended: 'record_ai',
        selectedMode: String(options.chzzkMatchMode || 'record_ai') === 'whisper' && options.confirmHeavyStt ? 'whisper' : 'record_ai',
        sttScope: String(options.sttScope || 'nominated') === 'all' ? 'all' : 'nominated',
        playableChzzkVodCount: planAll.playableChzzkVodCount,
        expiredOrMissingVodCount: planAll.expiredOrMissingVodCount,
        adultVodCount: planAll.adultVodCount,
        totalPlayableHours: planAll.totalPlayableHours,
        estimatedWhisperGpuHours: planAll.estimatedWhisperGpuHours,
        estimatedWhisperCpuHours: planAll.estimatedWhisperCpuHours,
        nominatedPlayableCount: planNom.candidateBroadcastCount,
        nominatedHours: planNom.totalPlayableHours,
        warningKo: planAll.warningKo,
        options: ['record_ai', 'whisper_nominated', 'whisper_all'],
      };
    } catch { /* non-fatal */ }
  }

  return {
    ok: true,
    init: initResult,
    hasYoutubeReplayChannel: Boolean(initResult.streamer?.youtubeVodChannelId),
    ...(chzzkOnlyMatchChoice ? { chzzkOnlyMatchChoice } : {}),
    ...(youtubeKeySetup ? { youtubeKeySetup } : {}),
    ...(youtubeApiPrompt ? { youtubeApiPrompt } : {}),
    ...(youtubeLlmCollect ? { youtubeLlmCollect } : {}),
    sync: syncResult,
    ...(artworkResult ? { artwork: artworkResult } : {}),
    ...(autoCurateResult ? { autoCurate: autoCurateResult } : {}),
    ...(exportResult ? { exportStatic: exportResult } : {}),
    ...(serverInfo ? { server: serverInfo } : {}),
    stop: stopDaemon,
  };
}
