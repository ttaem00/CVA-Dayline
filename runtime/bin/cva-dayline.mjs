#!/usr/bin/env node
import { applyCuratedActivities, exportCurationCorpus } from '../src/curate.mjs';
import { runAutoCurate } from '../src/auto-curate.mjs';
import { generateAutomationConfigs } from '../src/automation-templates.mjs';
import { createSyncDaemon } from '../src/daemon.mjs';
import { exportStaticSite } from '../src/export-static.mjs';
import { discoverStreamerChannels, initWorkspace } from '../src/init.mjs';
import { importLiveStats } from '../src/live-stats-import.mjs';
import { syncExternalLiveStats } from '../src/live-stats-sync.mjs';
import { publishPages, seedHydrateWorkspace } from '../src/publish-pages.mjs';
import { applyScoringProfile, exportScoringDiagnostics } from '../src/score-profile.mjs';
import { startDaylineServer } from '../src/server.mjs';
import { generateServiceConfig } from '../src/service-templates.mjs';
import { runSetup } from '../src/setup.mjs';
import { runStudioCliCommand, STUDIO_CLI_COMMANDS } from '../src/studio-cli.mjs';
import { runSyncOnce } from '../src/sync.mjs';
import { applyVodMatchLinks, exportVodMatchCandidates, planLocalSttVodMatch, runLocalSttVodMatch } from '../src/vodmatch-assist.mjs';
import { runVodMatchVtt } from '../src/vodmatch-vtt.mjs';
import { scaffoldCloudflareLivePoller } from '../src/cloud-poller-template.mjs';
import { redactSecrets, runSetApiKey, runSetupYoutubeKey } from '../src/youtube-key-setup.mjs';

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

function usage() {
  console.log(`Usage:
  cva-dayline discover-channels --chzzk <id|url> --youtube <handle|url|UC...> [--youtube-vod <handle|url|UC...>] [--name <streamer>]
  cva-dayline setup-youtube-key --workspace <dir> [--project <gcp-project>] [--display-name <label>] [--skip-verify]
  cva-dayline set-api-key --workspace <dir> [--open-browser] [--skip-verify]
  cva-dayline setup --workspace <dir> --chzzk <id|url> --youtube <handle|url|UC...> [--youtube-vod <handle|url|UC...>] [--name <streamer>] [--provider youtube_api|keyless] [--vodmatch-mode auto|llm_inferred|local_stt|skip] [--api-key <key>] [--youtube-api-key-file <path>] [--no-serve] [--out <dist-dir>] [--base-path /repo]
  cva-dayline init --workspace <dir> --chzzk <id|url> [--youtube <handle|url|UC...>] [--youtube-vod <handle|url|UC...>] [--name <streamer>] [--provider youtube_api|keyless|rss_public] [--vodmatch-mode auto|llm_inferred|local_stt|skip] [--api-key <key>] [--youtube-api-key-file <path>] [--ytdlp-slow-enrich]
  cva-dayline sync --workspace <dir> [--loki-dir <dir>] [--vodmatch-mode auto|llm_inferred|local_stt|skip] [--youtube-api-key-file <path>] [--full-backfill] [--skip-live-stats]
  cva-dayline sync-live-stats --workspace <dir>
  cva-dayline seed-hydrate --workspace <dir> [--seed <public-seed.json.gz>] [--if-empty]
  cva-dayline serve --workspace <dir> [--port 18791]
  cva-dayline daemon --workspace <dir> [--interval-ms 3600000] [--live-poll-ms 240000] [--port 18791] [--youtube-api-key-file <path>]
  cva-dayline service-config --workspace <dir> [--platform windows|macos|linux] [--interval-ms 3600000] [--port 18791] [--write] [--out <dir>]
  cva-dayline automation-config --workspace <dir> [--llm all|codex|claude|antigravity|gemini] [--time 12:00] [--timezone Asia/Seoul] [--platform windows|macos|linux] [--export-out <dir>] [--write] [--out <dir>]
  cva-dayline auto-curate --workspace <dir> [--llm auto|codex|claude|gemini] [--skip-sync] [--skip-vodmatch] [--full] [--max-broadcasts 25] [--max-edits 30] [--youtube-api-key-file <path>] [--export-out <dir>] [--base-path /repo]
  cva-dayline export-static --workspace <dir> --out <dir> [--base-path /repo] [--baseline-manifest <manifest.json>] [--allow-shrink]
  cva-dayline import-live-stats --workspace <dir> --input <stats.csv|json>
  cva-dayline curate-export --workspace <dir> [--incremental | --pack-overview-only] [--max-broadcasts 25] [--max-edits 30] [--out <corpus.json>]
  cva-dayline curate-apply --workspace <dir> --input <activities.json> [--keep-auto]
  cva-dayline score-export --workspace <dir> [--months 12] [--out <diagnostics.json>]
  cva-dayline score-apply --workspace <dir> --input <scoring-profile.json> [--no-recompute]
  cva-dayline vodmatch-vtt --workspace <dir> [--months 12] [--max-edits 80] [--max-replays 120] [--incremental] [--soft-fail]
  cva-dayline vodmatch-export --workspace <dir> [--months 12] [--fetch-subtitles] [--out <candidates.json>]
  cva-dayline vodmatch-apply --workspace <dir> --input <matches.json>
  cva-dayline vodmatch-stt-plan --workspace <dir> [--months 3] [--max-broadcasts 0]
  cva-dayline vodmatch-stt --workspace <dir> --confirm-heavy-stt [--months 3] [--max-broadcasts 10]
  cva-dayline publish-pages --workspace <dir> --target github|cloudflare [--out <dir>] [--base-path /repo] [--baseline-manifest <manifest.json>] [--allow-shrink] [--schedule] [--cron "0 */6 * * *"] [--workflow-out <path>] [--workspace-rel <dir>] [--project-name <cf-name>] [--deploy]
  cva-dayline plan-list --workspace <dir> [--month YYYY-MM]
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
  cva-dayline cafe-apply --workspace <dir> [--input <candidates.json>] [--ids <id1,id2>] --confirm [--draft]
  cva-dayline collab-find [--workspace <dir>] [--peer <url-or-file> ...] [--from YYYY-MM-DD] [--days 14] [--min-minutes 120] [--window 18:00-24:00] [--no-tentative] [--out <slots.json>]
  cva-dayline widget --workspace <dir> [--port 18791] [--opacity 0.85] [--build] [--self-test] [--package-zip <zipPath>] [--startup enable|disable] [--no-launch]`);
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const workspace = String(flags.workspace || process.cwd());

  if (!command || command === 'help' || flags.help) {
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
    const res = await runSetupYoutubeKey(workspace, {
      projectId: flags.project || flags['project-id'] || '',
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
      youtubeApiKey: flags['api-key'],
      youtubeApiKeyFile: flags['youtube-api-key-file'] || flags['api-key-file'] || '',
      ytdlpSlowEnrich: Boolean(flags['ytdlp-slow-enrich']),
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
      ytdlpSlowEnrich: Boolean(flags['ytdlp-slow-enrich']),
      lokiReportsDir: flags['loki-dir'] || '',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'sync') {
    const res = await runSyncOnce(workspace, {
      lokiReportsDir: flags['loki-dir'],
      vodmatchMode: flags['vodmatch-mode'],
      youtubeApiKeyFile: flags['youtube-api-key-file'] || flags['api-key-file'] || '',
      fullBackfill: Boolean(flags['full-backfill']),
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
    const srv = await startDaylineServer({ workspace, port });
    console.log(JSON.stringify({ ok: true, origin: srv.origin }));
    const shutdown = () => {
      void srv.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (command === 'daemon') {
    const intervalMs = Number(flags['interval-ms'] || 3_600_000);
    const livePollIntervalMs = flags['live-poll-ms'] ? Number(flags['live-poll-ms']) : 120_000;
    const liveOpenPollIntervalMs = flags['live-open-poll-ms'] ? Number(flags['live-open-poll-ms']) : 75_000;
    const port = flags.port !== undefined ? Number(flags.port) : 18791;
    const srv = port > 0 ? await startDaylineServer({ workspace, port }) : null;
    const daemon = createSyncDaemon({
      workspace,
      intervalMs,
      livePollIntervalMs,
      liveOpenPollIntervalMs,
      youtubeApiKeyFile: flags['youtube-api-key-file'] || flags['api-key-file'] || '',
    });
    const stop = daemon.start({ runImmediately: true });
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
      writeFiles: Boolean(flags.write),
      outDir: flags.out || flags.outDir,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'export-static') {
    const outDir = flags.out || flags.outDir;
    if (!outDir) throw new Error('EXPORT_OUT_DIR_REQUIRED');
    const res = await exportStaticSite({
      workspace,
      outDir,
      basePath: String(flags['base-path'] || ''),
      baselineManifest: String(flags['baseline-manifest'] || ''),
      allowShrink: Boolean(flags['allow-shrink']),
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

  if (command === 'curate-export') {
    const outPath = flags.out || flags.outPath || '';
    const res = await exportCurationCorpus(workspace, {
      outPath,
      incrementalOnly: Boolean(flags.incremental),
      packOverviewOnly: Boolean(flags['pack-overview-only']),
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
      full: Boolean(flags.full),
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

  if (command === 'automation-config') {
    const res = await generateAutomationConfigs(workspace, {
      llm: String(flags.llm || 'all'),
      time: String(flags.time || '12:00'),
      timezone: String(flags.timezone || ''),
      platform: String(flags.platform || ''),
      exportOut: String(flags['export-out'] || ''),
      writeFiles: Boolean(flags.write),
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
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'vodmatch-stt') {
    const res = await runLocalSttVodMatch(workspace, {
      confirmHeavyStt: flags['confirm-heavy-stt'] === true,
      months: flags.months !== undefined ? Number(flags.months) : 3,
      maxBroadcasts: flags['max-broadcasts'] !== undefined ? Number(flags['max-broadcasts']) : 10,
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
      allowShrink: Boolean(flags['allow-shrink']),
      schedule: Boolean(flags.schedule),
      cron: flags.cron,
      workflowOut: flags['workflow-out'],
      workspaceRel: flags['workspace-rel'],
      projectName: flags['project-name'],
      deploy: Boolean(flags.deploy),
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
