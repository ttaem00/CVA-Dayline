#!/usr/bin/env node
import { toKstDate } from '../src/chzzk-sync.mjs';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { applyCuratedActivities, exportCurationCorpus } from '../src/curate.mjs';
import { runAutoCurate, runReconcile } from '../src/auto-curate.mjs';
import { generateAutomationConfigs } from '../src/automation-templates.mjs';
import { createSyncDaemon } from '../src/daemon.mjs';
import { exportStaticSite } from '../src/export-static.mjs';
import { discoverStreamerChannels, initWorkspace, parseYoutubeChannelId } from '../src/init.mjs';
import { importLiveStats } from '../src/live-stats-import.mjs';
import { syncExternalLiveStats } from '../src/live-stats-sync.mjs';
import { publishPages, seedHydrateWorkspace } from '../src/publish-pages.mjs';
import { applyScoringProfile, exportScoringDiagnostics } from '../src/score-profile.mjs';
import { startDaylineServer } from '../src/server.mjs';
import { generateServiceConfig } from '../src/service-templates.mjs';
import { recapRange, runAnnualRecap, validateRecapRequest } from '../src/recap.mjs';
import { markYoutubeRestart, readProgress, resumeFlags, resumeYoutube, startYoutube, withSlot, youtubeChannelKey, youtubeSweep, youtubeUserCache } from '../src/youtube-retry.mjs';
import { runSetup } from '../src/setup.mjs';
import { runStudioCliCommand, STUDIO_CLI_COMMANDS } from '../src/studio-cli.mjs';
import { runSyncOnce } from '../src/sync.mjs';
import { applyVodMatchLinks, exportVodMatchCandidates, planLocalSttVodMatch, runLocalSttVodMatch } from '../src/vodmatch-assist.mjs';
import { reserveYoutubeBatch, runVodMatchVtt, youtubePauseUntil } from '../src/vodmatch-vtt.mjs';
import { scaffoldCloudflareLivePoller } from '../src/cloud-poller-template.mjs';
import { checkGcloudStatus, ensurePortableGcloudSdk, inspectGoogleCloudSetup, redactSecrets, runSetApiKey, runSetupYoutubeKey } from '../src/youtube-key-setup.mjs';
import { exportMissingYoutubeTargets, importLlmCollectedYoutubeVideos, runLlmYoutubeFallbackCollect } from '../src/youtube-llm-collect.mjs';

const REPEATABLE_FLAGS = new Set(['peer']);

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  const assignFlag = (k, val) => {
    if (REPEATABLE_FLAGS.has(k)) {
      const prev = flags[k];
      flags[k] = Array.isArray(prev) ? [...prev, val] : (prev !== undefined ? [prev, val] : [val]);
    } else {
      flags[k] = val;
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h') {
      assignFlag('help', true);
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > 0) {
      assignFlag(token.slice(2, eq), token.slice(eq + 1));
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      assignFlag(key, next);
      i += 1;
    } else {
      assignFlag(key, true);
    }
  }
  return { command: positionals[0] || '', positionals: positionals.slice(1), flags };
}

function actionFlag(flags, key) {
  const value = flags[key];
  if (value === undefined || value === 'false') return false;
  if (value === true || value === 'true') return true;
  throw new Error('INVALID_BOOLEAN_OPTION: --' + key);
}

function usage() {
  console.log(`Usage:
  cva-dayline discover-channels --chzzk <id|url> --youtube <handle|url|UC...> [--youtube-vod <handle|url|UC...>] [--name <streamer>]
  cva-dayline setup-youtube-key --workspace <dir> [--inspect] [--install-gcloud] [--project <gcp-project>] [--create-project] [--account-fingerprint <hash>] [--consent-actions <google_login,select_existing_project,create_new_project,enable_youtube_api,reuse_existing_key,create_restricted_key,force_create_restricted_key>] [--display-name <label>] [--skip-verify]
  cva-dayline set-api-key --workspace <dir> [--open-browser] [--skip-verify]
  cva-dayline recap --workspace <dir> [--serve] [--auto-resume | --no-auto-resume] [--auto-curate | --no-auto-curate] [--llm auto|codex|claude|gemini] [--youtube-mode auto|login|api|public|fast|instant|trickle] [--install-gcloud] [--agent-review] [--no-youtube-prompt] [--no-llm-collect] [--include-shorts | --no-shorts] [--skin auto|default|<preset>] [--gcp-project <id>] [--create-gcp-project] [--consent-gcp-actions <csv>] (--chzzk <id|url> [--youtube <handle|url>] [--youtube-vod <handle|url>] [--history <chhez|off|csv-path|json-path>] [--name <streamer>] | --records <json> --name <streamer> | --existing [--history <chhez|csv-path|json-path>] [--match-captions | --fetch-captions] [--fetch-artwork]) [--year YYYY] [--no-tool-downloads] [--review]
  cva-dayline youtube-missing-export --workspace <dir> [--limit 200] [--out <missing.json>]
  cva-dayline youtube-import --workspace <dir> --input <videos.json> [--skip-verify] [--no-recompute]
  cva-dayline youtube-llm-collect --workspace <dir> [--llm auto|codex|claude|gemini] [--max-items 60]
  cva-dayline recap --workspace <dir> --existing --fetch-youtube [--year YYYY] [--no-tool-downloads] [--review] [--serve]
  cva-dayline recap --workspace <dir> --existing --apply-review <json> [--year YYYY] [--serve]
  cva-dayline setup --workspace <dir> --chzzk <id|url> --youtube <handle|url|UC...> [--youtube-vod <handle|url|UC...>] [--name <streamer>] [--provider youtube_api|keyless] [--vodmatch-mode auto|llm_inferred|local_stt|skip] [--auto-curate | --no-auto-curate] [--no-youtube-prompt] [--no-llm-collect] [--no-shorts] [--no-ytdlp-enrich] [--history <chhez|off|csv-path|json-path>] [--llm auto|codex|claude|gemini] [--api-key <key>] [--youtube-api-key-file <path>] [--no-serve] [--out <dist-dir>] [--base-path /repo]
  cva-dayline init --workspace <dir> --chzzk <id|url> [--youtube <handle|url|UC...>] [--youtube-vod <handle|url|UC...>] [--name <streamer>] [--provider youtube_api|keyless|rss_public] [--vodmatch-mode auto|llm_inferred|local_stt|skip] [--skin auto|default|<preset>] [--no-shorts] [--no-ytdlp-enrich] [--api-key <key>] [--youtube-api-key-file <path>]
  cva-dayline sync --workspace <dir> [--loki-dir <dir>] [--vodmatch-mode auto|llm_inferred|local_stt|skip] [--youtube-api-key-file <path>] [--incremental-only] [--skip-live-stats]
  cva-dayline sync-live-stats --workspace <dir>
  cva-dayline seed-hydrate --workspace <dir> [--seed <public-seed.json.gz>] [--if-empty]
  cva-dayline serve --workspace <dir> [--port 18791] [--public]
  cva-dayline daemon --workspace <dir> [--interval-ms 3600000] [--live-poll-ms 240000] [--port 18791] [--youtube-api-key-file <path>]
  cva-dayline service-config --workspace <dir> [--platform windows|macos|linux] [--interval-ms 3600000] [--port 18791] [--write] [--out <dir>]
  cva-dayline automation-config --workspace <dir> [--llm all|codex|claude|antigravity|gemini] [--time 12:00] [--timezone Asia/Seoul] [--platform windows|macos|linux] [--export-out <dir>] [--write] [--install|--uninstall] [--out <dir>]
    --install/--uninstall: --llm codex|claude|gemini 중 한 가지 필수. ZIP 이동 후 같은 도구로 --install을 다시 실행하세요.
  cva-dayline automation-status --workspace <dir>
  cva-dayline auto-curate --workspace <dir> [--llm auto|codex|claude|gemini] [--skip-sync] [--skip-vodmatch] [--incremental-only] [--max-broadcasts 25] [--max-edits 30] [--youtube-api-key-file <path>] [--export-out <dir>] [--base-path /repo]
  cva-dayline reconcile --workspace <dir> [--months 12] [--llm none|auto|codex|claude|gemini] [--skip-sync] [--no-reverify-locks] [--export-out <dir>] [--base-path /repo]
  cva-dayline export-static --workspace <dir> --out <dir> [--base-path /repo] [--baseline-manifest <manifest.json>] [--allow-shrink] [--worker-assets] [--no-compress-images]
  cva-dayline import-live-stats --workspace <dir> --input <stats.csv|json>
  cva-dayline curate-export --workspace <dir> [--incremental | --pack-overview-only] [--after <previous-corpus.json>] [--from YYYY-MM-DD --to YYYY-MM-DD] [--max-broadcasts 25] [--max-edits 30] [--out <corpus.json>]
  cva-dayline curate-apply --workspace <dir> --input <activities.json> [--keep-auto]
  cva-dayline score-export --workspace <dir> [--months 12] [--out <diagnostics.json>]
  cva-dayline score-apply --workspace <dir> --input <scoring-profile.json> [--no-recompute]
  cva-dayline skin --workspace <dir> [--list-presets] [--auto] [--preset <id>] [--accent <#RRGGBB>] [--surface-tint <#RRGGBB|none>] [--intensity subtle|vivid] [--default-theme light|dark|system] [--radius sharp|balanced|soft|bubble] [--density compact|comfortable|airy] [--icon-style duotone|line|soft-chip] [--hero-pattern sunburst|sparkles|notebook|minimal] [--lock | --unlock] [--reset]
  cva-dayline vodmatch-vtt --workspace <dir> [--months 12] [--max-edits 80] [--max-replays 120] [--incremental] [--soft-fail]
  cva-dayline vodmatch-export --workspace <dir> [--months 12] [--fetch-subtitles] [--out <candidates.json>]
  cva-dayline vodmatch-apply --workspace <dir> --input <matches.json>
  cva-dayline vodmatch-stt-plan --workspace <dir> [--months 3] [--max-broadcasts 0]
  cva-dayline vodmatch-stt --workspace <dir> --confirm-heavy-stt [--months 3] [--max-broadcasts 10]
  cva-dayline publish-pages --workspace <dir> --target github|cloudflare [--out <dir>] [--base-path /repo] [--baseline-manifest <manifest.json>] [--allow-shrink] [--schedule] [--cron "0 */6 * * *"] [--workflow-out <path>] [--workspace-rel <dir>] [--project-name <cf-name>] [--deploy]
  cva-dayline plan-list --workspace <dir> [--month YYYY-MM]
  cva-dayline plan-smart-add --workspace <dir> --text "수 7시 저챗, 목 휴방" [--base-date YYYY-MM-DD] [--dry-run] [--draft]
  cva-dayline plan-upsert --workspace <dir> --date YYYY-MM-DD --title <text> [--kind broadcast|off] [--status confirmed|tentative] [--time HH:MM] [--condition <text>] [--details <text>] [--game <name>] [--image-file <imgPath>] [--draft]
  cva-dayline plan-remove --workspace <dir> --id <eventId> [--draft]
  cva-dayline schedule-meta --workspace <dir> [--notice <text>] [--streamer <name>] [--deco-month YYYY-MM] [--deco-title <text>] [--deco-theme orange|...] [--deco-file <imgPath>] [--remove] [--draft]
  cva-dayline record-list --workspace <dir> [--month YYYY-MM] [--q <text>] [--filter all|locked|withdrawn|uncurated]
  cva-dayline record-upsert --workspace <dir> --start-at <ISO+09:00> --end-at <ISO+09:00> --title <text> [--source manual|chzzk_vod|...] [--id <recordId>] [--display-name <text>] [--category <name>] [--changes <json>] [--locked] [--withdrawn]
  cva-dayline record-delete --workspace <dir> --id <recordId> [--source manual] [--hard]
  cva-dayline link-upsert --workspace <dir> (--date YYYY-MM-DD --url <url> [--label <name>] | --video <videoId> [--broadcast <bKey,...> | --standalone] [--relation broadcast_edit|broadcast_replay])
  cva-dayline link-remove --workspace <dir> (--date YYYY-MM-DD [--url <url>] | --video <videoId> [--standalone])
  cva-dayline curation-edit --workspace <dir> --broadcast <bKey> [--display-title <text>] [--role-label <text>] [--what-happened <text>] [--why-watch <text>] [--key true|false] [--activities <actId,...>] [--locked true|false]
  cva-dayline activity-upsert --workspace <dir> [--id <actId>] --title <text> --type server|collab|tournament|story|watchparty [--summary <text>] [--broadcasts <bKey,...>] [--aliases <a,b>] [--merge-from <oldActId>]
  cva-dayline lock --workspace <dir> --type broadcast|video --key <id> [--off]
  cva-dayline withdraw --workspace <dir> --type broadcast|video|activity --key <id> [--restore]
  cva-dayline artwork-set --workspace <dir> --game <name> (--file <imgPath> | --image-id <id> | --remove)
  cva-dayline cafe-scan --workspace <dir> --url <cafeUrl> [--cdp-port 9222] [--author <nick>] [--out <candidates.json>]
  cva-dayline cafe-watch --workspace <dir> [--url <boardUrl>] [--author <nick>] [--apply-mode banner_confirm|auto_apply|auto_correct]
  cva-dayline cafe-apply --workspace <dir> [--input <candidates.json>] [--ids <id1,id2>] --confirm [--draft]
  cva-dayline collab-find [--workspace <dir>] [--peer <url-or-file> ...] [--from YYYY-MM-DD] [--days 14] [--min-minutes 120] [--window 18:00-24:00] [--no-tentative] [--out <slots.json>]
  cva-dayline widget --workspace <dir> [--port 18791] [--opacity 0.85] [--build] [--self-test] [--package-zip <zipPath>] [--startup enable|disable] [--no-launch]`);
}

function canResume(state) {
  const {status,year,startedAt,channel} = state;
  if (!['waiting','collecting','failed'].includes(status) || !Number.isSafeInteger(startedAt) ||
      startedAt <= 0 || startedAt > Date.now() || typeof channel !== 'string' ||
      !channel.split('/').slice(1).some(Boolean)) return false;
  if (year !== undefined && (typeof year !== 'string' || !/^20\d\d$/.test(year) || year > toKstDate(startedAt).slice(0,4))) return false;
  const range = recapRange(year, startedAt);
  return state.from === range.from && state.end === range.end;
}

async function savedCollection(workspace) {
  const saved = await readProgress(join(workspace,'state','youtube-resume.json'));
  if (!saved || !canResume(saved)) return;
  const sweep = await youtubeSweep({workspace,existing:true,year:saved.year},Date.now());
  if (sweep.startedAt === saved.startedAt && sweep.channel === saved.channel) return saved;
}

async function localCalendar(workspace, port, sweepStartedAt, { publicViewerOnly = false } = {}) {
  // Reading the calendar never starts collection. A POST can only continue this workspace.
  sweepStartedAt ??= (await savedCollection(workspace))?.startedAt;
  async function resumeSweep(saved) {
    if (!canResume(saved)) throw new Error('RECAP_RANGE_MISMATCH');
    return runRecap({
      workspace,
      existing: true,
      'fetch-youtube': true,
      review: true,
      'auto-resume': true,
      ...(saved.year ? { year: saved.year } : {}),
      ...(saved.youtubeMode ? { 'youtube-mode': saved.youtubeMode } : {}),
      ...(saved.includeShorts ? { 'include-shorts': true } : {}),
    }, saved);
  }
  return startDaylineServer({workspace,port,liveFetch:fetch,sweepStartedAt,resumeSweep,enableYoutubeConnect:!publicViewerOnly,publicViewerOnly});
}

async function serveWorkspace(workspace, port, sweepStartedAt, { publicViewerOnly = false } = {}) {
  const srv = await localCalendar(workspace, port, sweepStartedAt, { publicViewerOnly });
  const shutdown = () => { void srv.close().finally(() => process.exit(0)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return srv;
}

async function runRecap(flags, saved) {
  const { serve = false, 'auto-resume': explicitAutoResume, 'no-auto-resume': noAutoResume = false, ...source } = flags;
  const online = Boolean(source.chzzk || source['fetch-youtube'] || source['fetch-captions']);
  if (noAutoResume !== false && noAutoResume !== true) throw new Error('RECAP_INVALID_OPTION: --no-auto-resume');
  if (explicitAutoResume !== undefined && explicitAutoResume !== true) throw new Error('RECAP_AUTO_RESUME_REQUIRES_COLLECTION');
  if (explicitAutoResume === true && !online) throw new Error('RECAP_AUTO_RESUME_REQUIRES_COLLECTION');
  if (explicitAutoResume === true && noAutoResume === true) throw new Error('RECAP_INVALID_OPTION: --auto-resume and --no-auto-resume conflict');
  if (serve !== false && serve !== true) throw new Error('RECAP_INVALID_OPTION: --serve');
  const autoResume = explicitAutoResume === true
    ? true
    : (noAutoResume === true ? false : Boolean(serve && online));
  const review = source.review;
  const input = source['apply-review'];
  delete source.review;
  delete source['apply-review'];
  const existingOnly = source.existing === true && Object.keys(source).every(k => ['existing','workspace','year'].includes(k));
  if ((review !== undefined && review !== true) || (input !== undefined &&
      (!existingOnly || typeof input !== 'string' || !input.trim() || review))) {
    throw new Error('RECAP_INVALID_REVIEW_OPTIONS');
  }
  if (autoResume) {
    validateRecapRequest(source);
    recapRange(source.year, Date.now());
  }
  const youtubeCacheDir = youtubeUserCache();
  const execute = async () => {
    let origin, pending;
    let ready = false;
    async function publishResult(result, stage = result.youtubeResume?.stage) {
      if (saved) return;
      if (serve && result.status === 'ready' && ready) return;
      const empty = serve && result.status === 'no_records';
      const previous = empty && existingOnly && !input && !review ? await savedCollection(result.workspace) : undefined;
      const waiting = empty && (autoResume ? stage === 'catalog' : previous?.stage === 'catalog' && previous.year === source.year);
      if (serve && (result.status === 'ready' || waiting)) {
        origin ??= (await serveWorkspace(result.workspace, 0, sweepStartedAt ?? previous?.startedAt)).origin;
        result.origin = origin;
        if (waiting) {
          result.statusUrl = new URL('/api/studio/youtube-progress', origin).href;
          result.links.progress = new URL('/studio/', origin).href;
          // New jobs do not have a readable progress file until the first report.
          if (autoResume && !restart.workspace) {
            pending = result;
            return;
          }
        } else {
          ready = true;
          for (const [key, path] of Object.entries(result.links)) result.links[key] = new URL(path, origin).href;
        }
      }
      console.log(JSON.stringify(result));
    }
    const paused = () => youtubePauseUntil(join(source.workspace, 'state'), Date.now(), false, youtubeCacheDir);
    const report = saved ? undefined : info => {
      if (pending) {
        console.log(JSON.stringify(pending));
        pending = undefined;
      }
      console.error(JSON.stringify({youtubeResume:info,origin}));
    };
    const tabCache = autoResume ? new Map() : undefined;
    const restart = autoResume ? await youtubeSweep(source,Date.now()) : undefined;
    if (saved && (!restart?.workspace || restart.startedAt !== saved.startedAt || restart.channel !== saved.channel)) {
      throw new Error('RECAP_CHANNEL_MISMATCH');
    }
    const sweepStartedAt = restart?.startedAt;
    const firstStep = resumeFlags(source, restart);
    // A refresh may omit both URLs and still collect from the saved channel.
    // Check inside the workspace lock before spending a shared YouTube slot.
    const hasYoutube = streamer => Boolean(streamer?.youtubeChannelId || streamer?.youtubeVodChannelId);
    const chzzkOnly = firstStep.chzzk && !firstStep.youtube && !firstStep['youtube-vod'] &&
      typeof firstStep.workspace === 'string' &&
      !hasYoutube((await readProgress(join(firstStep.workspace,'cva-dayline.workspace.json')))?.streamer);
    const run = (args = source, prepareReview = review, previewPauseUntil) => runAnnualRecap(args, {
      review:prepareReview, contextFirst:prepareReview, reviewInput:input, youtubeCacheDir:chzzkOnly ? undefined : youtubeCacheDir,
      automatic:autoResume, tabCache, sweepStartedAt, previewPauseUntil,
      reviewCitations:Boolean(autoResume && (source.chzzk || restart?.sourceKey)),
      onChannelReady: streamer => {
        if (chzzkOnly && hasYoutube(streamer)) throw new Error('RECAP_CHANNEL_MISMATCH');
        if (!restart) return;
        const current = youtubeChannelKey(streamer);
        if (restart.channel && current !== restart.channel) throw new Error('RECAP_CHANNEL_MISMATCH');
        restart.channel = current;
      },
    });
    const busy = () => { throw new Error('YOUTUBE_BUSY: 다른 달력이 수집 중입니다. 그 작업이 끝난 뒤 다시 시도하세요.'); };
    const collect = args => withSlot(youtubeCacheDir, async () => {
      if (autoResume && !await reserveYoutubeBatch(youtubeCacheDir, Date.now())) return null;
      if (args === firstStep) await markYoutubeRestart(restart,Date.now());
      return run(args);
    }, autoResume ? () => null : busy);
    if (serve && firstStep.existing && restart?.workspace) {
      // Show the saved calendar immediately, without spending a network slot.
      // A restart preview must not replace the packet a host is still reviewing.
      const preview = await run({workspace:source.workspace,existing:true,
        ...(source.year ? {year:source.year} : {})}, false);
      await markYoutubeRestart(restart,Date.now(),preview.sources);
      await publishResult(preview, restart.stage);
    }
    async function collectFirst() {
      // A new calendar with direct IDs can show CHZZK during a provider pause.
      // Handle resolution and every subsequent batch still require a shared slot.
      if (serve && firstStep.chzzk && !restart.workspace &&
          [firstStep.youtube, firstStep['youtube-vod']].filter(Boolean).every(parseYoutubeChannelId) &&
          !existsSync(join(firstStep.workspace, 'cva-dayline.workspace.json'))) {
        const until = await paused();
        if (until > Date.now()) return run(firstStep, review, until);
      }
      return collect(firstStep);
    }
    const result = !online || chzzkOnly ? await run()
      : autoResume ? await startYoutube({ collect:collectFirst, paused, report, restart })
      : await collect(source);
    const resume = autoResume && (result.youtubeResume || result.sources.youtube || result.sources.captions);
    if (resume) result.resumeFile = join(result.workspace, 'state', 'youtube-resume.json');
    await publishResult(result);
    if (resume) {
      await resumeYoutube(result, source, {
        paused, report, startedAt:sweepStartedAt, expectedChannel:restart.channel,
        collect, onUpdate:async update => {
          // A later replay can be the first evidence of a broadcast.
          if (serve && update.status === 'ready') await publishResult(update);
        },
      }).catch(error => {
        if (!ready) throw error;
        console.error('유튜브 자동 재개를 중지했습니다. 달력은 계속 열려 있습니다.', redactSecrets(error?.message || String(error)));
      });
    }
  };
  if (online && typeof source.workspace === 'string') {
    const key = join(source.workspace, 'state', 'youtube-resume.json');
    await withSlot(key,execute,()=>{throw new Error('YOUTUBE_WAITING: 이 달력의 수집이 이미 실행 중입니다.');});
  } else await execute();
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const workspace = String(flags.workspace || process.cwd());

  if (!command || command === 'help' || command === '-h' || flags.help) {
    usage();
    return;
  }

  if (command === 'discover-channels') {
    const res = await discoverStreamerChannels({
      chzzkInput: flags.chzzk || flags['chzzk-url'] || '',
      youtubeInput: flags.youtube || flags['youtube-url'] || '',
      youtubeVodInput: flags['youtube-vod'] || flags['youtube-vod-url'] || '',
      name: flags.name || '',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'setup-youtube-key') {
    if (flags['install-gcloud']) {
      const installRes = await ensurePortableGcloudSdk(workspace);
      if (!installRes.ok) {
        console.log(redactSecrets(JSON.stringify(installRes, null, 2)));
        return;
      }
      if (flags.inspect) {
        const inspected = await inspectGoogleCloudSetup({ workspaceDir: workspace });
        console.log(redactSecrets(JSON.stringify({ ...inspected, portableInstall: installRes }, null, 2)));
        return;
      }
    }
    if (flags.inspect) {
      const inspected = await inspectGoogleCloudSetup({ workspaceDir: workspace });
      console.log(redactSecrets(JSON.stringify(inspected, null, 2)));
      return;
    }
    if (!flags['install-gcloud'] && !flags['no-tool-downloads']) {
      const st = await checkGcloudStatus({ workspaceDir: workspace }).catch(() => ({ installed: false }));
      if (!st.installed) {
        await ensurePortableGcloudSdk(workspace).catch(() => null);
      }
    }
    const hasConsentActionsFlag = Object.hasOwn(flags, 'consent-actions');
    const rawActions = typeof flags['consent-actions'] === 'string'
      ? flags['consent-actions'].split(',').map((s) => s.trim()).filter(Boolean)
      : (hasConsentActionsFlag ? [] : undefined);
    const projectId = String(flags.project || flags['project-id'] || '').trim();
    const createNewProject = Boolean(flags['create-project']);
    const expectedAccountFingerprint = String(flags['account-fingerprint'] || '').trim();
    const consent = hasConsentActionsFlag
      ? {
          projectId,
          createNewProject,
          approvedActions: rawActions || [],
          ...(expectedAccountFingerprint ? { accountFingerprint: expectedAccountFingerprint, expectedAccountFingerprint } : {}),
        }
      : null;
    const res = await runSetupYoutubeKey(workspace, {
      projectId,
      createNewProject,
      consent,
      expectedAccountFingerprint,
      displayName: flags['display-name'] || 'CVA-Dayline YouTube Data API',
      skipVerify: Boolean(flags['skip-verify']),
    });
    console.log(redactSecrets(JSON.stringify(res, null, 2)));
    return;
  }

  if (command === 'set-api-key') {
    if (flags['api-key']) {
      console.error('Warning: passing --api-key on CLI argv may expose secrets in shell history; prefer masked stdin prompt.');
    }
    const res = await runSetApiKey(workspace, {
      apiKey: flags['api-key'] || '',
      openBrowser: Boolean(flags['open-browser']),
      skipVerify: Boolean(flags['skip-verify']),
    });
    console.log(redactSecrets(JSON.stringify(res, null, 2)));
    return;
  }

  if (command === 'recap') return runRecap(flags);

  if (command === 'setup') {
    const res = await runSetup(workspace, {
      name: flags.name,
      slug: flags.slug,
      shortName: flags['short-name'],
      chzzkUrl: flags.chzzk,
      chzzkChannelId: flags['chzzk-id'],
      youtubeUrl: flags.youtube,
      youtubeChannelId: flags['youtube-id'],
      youtubeVodChannelId: flags['youtube-vod-id'] || flags['youtube-vod'],
      provider: flags.provider || 'auto',
      vodmatchMode: flags['vodmatch-mode'] || 'auto',
      chzzkMatchMode: flags['chzzk-match-mode'] || 'record_ai',
      sttScope: flags['stt-scope'] || 'nominated',
      confirmHeavyStt: Boolean(flags['confirm-heavy-stt']),
      sttCommand: flags['stt-cmd'] ? String(flags['stt-cmd']) : (process.env.CVA_DAYLINE_STT_CMD || ''),
      youtubeApiKey: flags['api-key'],
      youtubeApiKeyFile: flags['youtube-api-key-file'] || flags['api-key-file'] || '',
      ytdlpSlowEnrich: !flags['no-ytdlp-enrich'],
      includeShorts: !flags['no-shorts'],
      noYoutubePrompt: Boolean(flags['no-youtube-prompt']),
      noLlmCollect: Boolean(flags['no-llm-collect']),
      history: flags.history,
      skipVodmatch: Boolean(flags['skip-vodmatch']),
      autoCurate: !flags['no-auto-curate'],
      llm: flags.llm || 'auto',
      lokiReportsDir: flags['loki-dir'] || '',
      serve: !flags['no-serve'],
      port: flags.port !== undefined ? Number(flags.port) : 18791,
      intervalMs: flags['interval-ms'] ? Number(flags['interval-ms']) : 3_600_000,
      exportOutDir: flags.out || flags.outDir || '',
      basePath: String(flags['base-path'] || ''),
    });
    const printable = { ...res };
    delete printable.stop;
    console.log(JSON.stringify(printable, null, 2));
    if (res.stop) {
      const shutdown = () => {
        void res.stop().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    }
    return;
  }

  if (command === 'init') {
    const res = await initWorkspace(workspace, {
      name: flags.name,
      slug: flags.slug,
      shortName: flags['short-name'],
      chzzkUrl: flags.chzzk,
      chzzkChannelId: flags['chzzk-id'],
      youtubeUrl: flags.youtube,
      youtubeChannelId: flags['youtube-id'],
      youtubeVodChannelId: flags['youtube-vod-id'] || flags['youtube-vod'],
      provider: flags.provider || 'auto',
      vodmatchMode: flags['vodmatch-mode'] || 'auto',
      youtubeApiKey: flags['api-key'],
      youtubeApiKeyFile: flags['youtube-api-key-file'] || flags['api-key-file'] || '',
      ytdlpSlowEnrich: !flags['no-ytdlp-enrich'],
      includeShorts: !flags['no-shorts'],
      autoCurate: !flags['no-auto-curate'],
      llm: flags.llm || 'auto',
      lokiReportsDir: flags['loki-dir'] || '',
      ...(flags.skin ? { skin: flags.skin } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'sync') {
    const res = await runSyncOnce(workspace, {
      lokiReportsDir: flags['loki-dir'],
      vodmatchMode: flags['vodmatch-mode'],
      youtubeApiKeyFile: flags['youtube-api-key-file'] || flags['api-key-file'] || '',
      fullBackfill: flags['incremental-only'] ? false : (flags['full-backfill'] !== false),
      skipLiveStatsSync: Boolean(flags['skip-live-stats']),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'sync-live-stats') {
    const res = await syncExternalLiveStats({ workspaceDir: workspace });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'seed-hydrate') {
    const res = await seedHydrateWorkspace(workspace, {
      seedPath: String(flags.seed || flags.input || ''),
      ifEmpty: Boolean(flags['if-empty']),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'serve') {
    const port = Number(flags.port || 18791);
    const publicViewerOnly = Boolean(flags.public || flags['viewer-only']);
    const srv = await serveWorkspace(workspace, port, undefined, { publicViewerOnly });
    console.log(JSON.stringify({ ok: true, origin: srv.origin, ...(publicViewerOnly ? { viewerOnly: true } : {}) }));
    return;
  }

  if (command === 'daemon') {
    const intervalMs = Number(flags['interval-ms'] || 3_600_000);
    const livePollIntervalMs = flags['live-poll-ms'] ? Number(flags['live-poll-ms']) : 75_000;
    const liveOpenPollIntervalMs = flags['live-open-poll-ms'] ? Number(flags['live-open-poll-ms']) : 75_000;
    const port = flags.port !== undefined ? Number(flags.port) : 18791;
    const srv = port > 0 ? await localCalendar(workspace,port) : null;
    const daemon = createSyncDaemon({
      workspace,
      intervalMs,
      livePollIntervalMs,
      liveOpenPollIntervalMs,
      youtubeApiKeyFile: flags['youtube-api-key-file'] || flags['api-key-file'] || '',
    });
    const stop = daemon.start({ runImmediately: true, keepAlive: true });
    console.log(JSON.stringify({ ok: true, intervalMs, livePollIntervalMs, liveOpenPollIntervalMs, origin: srv?.origin || null }));
    const shutdown = () => {
      stop();
      if (srv) void srv.close().finally(() => process.exit(0));
      else process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (command === 'init-poller') {
    const res = await scaffoldCloudflareLivePoller(workspace, {
      outDir: String(flags.out || flags.outDir || ''),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'service-config') {
    const res = await generateServiceConfig(workspace, {
      platform: flags.platform,
      intervalMs: flags['interval-ms'],
      port: flags.port,
      writeFiles: actionFlag(flags, 'write'),
      outDir: flags.out || flags.outDir,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'export-static') {
    const outDir = flags.out || flags.outDir;
    if (!outDir) throw new Error('EXPORT_OUT_DIR_REQUIRED');
    const workerAssets = actionFlag(flags, 'worker-assets');
    const res = await exportStaticSite({
      workspace,
      outDir,
      basePath: String(flags['base-path'] || ''),
      baselineManifest: String(flags['baseline-manifest'] || ''),
      allowShrink: actionFlag(flags, 'allow-shrink'),
      omitMetaCsp: workerAssets,
      includePagesHeaders: !workerAssets,
      includePublicSeed: !workerAssets,
      compressImages: !actionFlag(flags, 'no-compress-images'),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'import-live-stats') {
    const inputPath = flags.input || flags.in || '';
    if (!inputPath) throw new Error('LIVE_STATS_INPUT_REQUIRED');
    const res = await importLiveStats(workspace, { inputPath: String(inputPath) });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'youtube-missing-export') {
    const outPath = flags.out || flags.outPath || '';
    const res = await exportMissingYoutubeTargets(workspace, {
      limit: flags.limit !== undefined ? Number(flags.limit) : 200,
      outPath,
    });
    console.log(JSON.stringify(outPath ? { ok: true, outPath, telemetrySummary: res.telemetrySummary, needsChannelDiscovery: res.needsChannelDiscovery, knownMissingCount: res.knownMissingVideos.length } : res, null, 2));
    return;
  }

  if (command === 'youtube-import') {
    const inputPath = String(flags.input || flags.in || '').trim();
    if (!inputPath) throw new Error('YOUTUBE_IMPORT_INPUT_REQUIRED');
    const res = await importLlmCollectedYoutubeVideos(workspace, inputPath, {
      verifyUnknownIds: !flags['skip-verify'],
      recompute: !flags['no-recompute'],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'youtube-llm-collect') {
    const res = await runLlmYoutubeFallbackCollect(workspace, {
      llm: String(flags.llm || 'auto').trim().toLowerCase(),
      maxItems: flags['max-items'] !== undefined ? Number(flags['max-items']) : 60,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'curate-export') {
    const outPath = flags.out || flags.outPath || '';
    const res = await exportCurationCorpus(workspace, {
      outPath,
      incrementalOnly: Boolean(flags.incremental),
      packOverviewOnly: Boolean(flags['pack-overview-only']),
      after: flags.after,
      from: flags.from,
      to: flags.to,
      ...(flags['max-broadcasts'] !== undefined ? { maxBroadcasts: Number(flags['max-broadcasts']) } : {}),
      ...(flags['max-edits'] !== undefined ? { maxEdits: Number(flags['max-edits']) } : {}),
    });
    if (outPath) {
      console.log(JSON.stringify({ ok: true, hasWork: res.hasWork, workspace: res.workspace, outPath: res.outPath, counts: res.counts }, null, 2));
    } else {
      console.log(JSON.stringify(res.corpus, null, 2));
    }
    return;
  }

  if (command === 'curate-apply') {
    const inputPath = flags.input || flags.in || '';
    if (!inputPath) throw new Error('CURATE_INPUT_REQUIRED');
    const res = await applyCuratedActivities(workspace, {
      inputPath,
      replaceAuto: !Boolean(flags['keep-auto']),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'auto-curate') {
    const res = await runAutoCurate(workspace, {
      llm: String(flags.llm || 'auto'),
      skipSync: Boolean(flags['skip-sync']),
      skipVodmatch: Boolean(flags['skip-vodmatch']),
      full: flags['incremental-only'] ? false : true,
      lokiReportsDir: flags['loki-dir'] || '',
      vodmatchMode: flags['vodmatch-mode'] || '',
      youtubeApiKeyFile: flags['youtube-api-key-file'] || flags['api-key-file'] || '',
      ...(flags['max-broadcasts'] !== undefined ? { maxBroadcasts: Number(flags['max-broadcasts']) } : {}),
      ...(flags['max-edits'] !== undefined ? { maxEdits: Number(flags['max-edits']) } : {}),
      exportOut: flags['export-out'] || flags.out || '',
      basePath: String(flags['base-path'] || ''),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'reconcile') {
    const res = await runReconcile(workspace, {
      months: flags.months !== undefined ? Number(flags.months) : 12,
      llm: String(flags.llm || 'none'),
      skipSync: Boolean(flags['skip-sync']),
      reverifyLocks: flags['no-reverify-locks'] !== true,
      exportOut: flags['export-out'] || flags.out || '',
      basePath: String(flags['base-path'] || ''),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'automation-config') {
    const res = await generateAutomationConfigs(workspace, {
      llm: String(flags.llm || 'all'),
      time: String(flags.time || '12:00'),
      timezone: String(flags.timezone || ''),
      platform: String(flags.platform || ''),
      exportOut: String(flags['export-out'] || ''),
      writeFiles: actionFlag(flags, 'write'),
      installOsTask: actionFlag(flags, 'install'),
      uninstallOsTask: actionFlag(flags, 'uninstall'),
      outDir: String(flags.out || flags.outDir || ''),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'score-export') {
    const outPath = flags.out || flags.outPath || '';
    const months = flags.months !== undefined ? Number(flags.months) : 12;
    const res = await exportScoringDiagnostics(workspace, { outPath, months });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'score-apply') {
    const inputPath = flags.input || flags.in || '';
    if (!inputPath) throw new Error('SCORE_PROFILE_INPUT_REQUIRED');
    const res = await applyScoringProfile(workspace, String(inputPath), {
      recomputeCurations: flags['no-recompute'] !== true,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'vodmatch-vtt') {
    const res = await runVodMatchVtt(workspace, {
      months: flags.months !== undefined ? Number(flags.months) : 12,
      maxEdits: flags['max-edits'] !== undefined ? Number(flags['max-edits']) : Infinity,
      maxReplays: flags['max-replays'] !== undefined ? Number(flags['max-replays']) : Infinity,
      incremental: Boolean(flags.incremental),
      softFail: Boolean(flags['soft-fail']),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'vodmatch-export') {
    const res = await exportVodMatchCandidates(workspace, {
      outPath: flags.out || flags.outPath || '',
      months: flags.months !== undefined ? Number(flags.months) : 12,
      maxEdits: flags['max-edits'] !== undefined ? Number(flags['max-edits']) : Infinity,
      fetchSubtitles: Boolean(flags['fetch-subtitles']),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'vodmatch-apply') {
    const inputPath = flags.input || flags.in || '';
    if (!inputPath) throw new Error('VODMATCH_INPUT_REQUIRED');
    const res = await applyVodMatchLinks(workspace, String(inputPath));
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'vodmatch-stt-plan') {
    const res = await planLocalSttVodMatch(workspace, {
      months: flags.months !== undefined ? Number(flags.months) : 3,
      maxBroadcasts: flags['max-broadcasts'] !== undefined ? Number(flags['max-broadcasts']) : 0,
      sttScope: flags['stt-scope'] ? String(flags['stt-scope']) : 'nominated',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'vodmatch-stt') {
    const res = await runLocalSttVodMatch(workspace, {
      confirmHeavyStt: flags['confirm-heavy-stt'] === true,
      months: flags.months !== undefined ? Number(flags.months) : 3,
      maxBroadcasts: flags['max-broadcasts'] !== undefined ? Number(flags['max-broadcasts']) : 10,
      sttScope: flags['stt-scope'] ? String(flags['stt-scope']) : 'nominated',
      sttCommand: flags['stt-cmd'] ? String(flags['stt-cmd']) : (process.env.CVA_DAYLINE_STT_CMD || ''),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'publish-pages') {
    const res = await publishPages(workspace, {
      target: flags.target || 'github',
      outDir: flags.out || flags.outDir,
      basePath: flags['base-path'],
      baselineManifest: String(flags['baseline-manifest'] || ''),
      allowShrink: actionFlag(flags, 'allow-shrink'),
      schedule: actionFlag(flags, 'schedule'),
      cron: flags.cron,
      workflowOut: flags['workflow-out'],
      workspaceRel: flags['workspace-rel'],
      projectName: flags['project-name'],
      deploy: actionFlag(flags, 'deploy'),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (STUDIO_CLI_COMMANDS.has(command)) {
    const res = await runStudioCliCommand(command, workspace, flags);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'collab-find') {
    const { runCollabFindCli } = await import('../src/free-slot-finder.mjs');
    const res = await runCollabFindCli(workspace, flags);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'skin') {
    const { applyWorkspaceSkin, getWorkspaceSkin, listSkinPresets } = await import('../src/skin.mjs');
    if (flags['list-presets']) {
      console.log(JSON.stringify({ ok: true, presets: await listSkinPresets() }, null, 2));
      return;
    }
    const patch = {
      ...(flags.auto ? { auto: true } : {}),
      ...(flags.preset !== undefined ? { preset: flags.preset } : {}),
      ...(flags.accent !== undefined ? { accentColor: flags.accent } : {}),
      ...(flags['surface-tint'] !== undefined ? { surfaceTint: flags['surface-tint'] } : {}),
      ...(flags.intensity !== undefined ? { intensity: flags.intensity } : {}),
      ...(flags['default-theme'] !== undefined ? { defaultTheme: flags['default-theme'] } : {}),
      ...(flags.radius !== undefined ? { radius: flags.radius } : {}),
      ...(flags.density !== undefined ? { density: flags.density } : {}),
      ...(flags['icon-style'] !== undefined ? { iconStyle: flags['icon-style'] } : {}),
      ...(flags['hero-pattern'] !== undefined ? { heroPattern: flags['hero-pattern'] } : {}),
      ...(flags.lock ? { managerLocked: true } : (flags.unlock ? { managerLocked: false } : {})),
      ...(flags.reset ? { reset: true } : {}),
    };
    const res = Object.keys(patch).length > 0
      ? await applyWorkspaceSkin(workspace, patch)
      : await getWorkspaceSkin(workspace, { includeSignals: true });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'widget' || command === 'desktop-widget') {
    const { runDesktopWidgetCli } = await import('../src/desktop-widget.mjs');
    const res = await runDesktopWidgetCli(workspace, flags);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`UNKNOWN_COMMAND:${command}`);
}

main().catch((error) => {
  console.error(redactSecrets(error?.stack || error?.message || String(error)));
  process.exit(1);
});
