import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveRuntimeLayout } from './deps.mjs';
import { resolveWorkspacePaths } from './store.mjs';

export const AUTOMATION_LLMS = ['codex', 'claude', 'antigravity', 'gemini'];

export function parseDailyTime(rawTime = '12:00') {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(rawTime || '12:00').trim());
  if (!m) throw new Error(`INVALID_DAILY_TIME:${rawTime}`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return {
    hour,
    minute,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function resolveTimezone(tzInput = '') {
  const clean = String(tzInput || '').trim();
  if (clean) return clean;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Seoul';
  } catch {
    return 'Asia/Seoul';
  }
}

function safeSlug(raw = '') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean || 'streamer';
}

function osPlatformName(raw = '') {
  const p = String(raw || '').trim().toLowerCase();
  if (p === 'windows' || p === 'win32') return 'windows';
  if (p === 'macos' || p === 'darwin') return 'macos';
  if (p === 'linux') return 'linux';
  return process.platform === 'win32' ? 'windows' : (process.platform === 'darwin' ? 'macos' : 'linux');
}

const escapePsSingleQuoted = (v = '') => String(v).replace(/'/g, "''");
const escapePsDoubleQuoted = (v = '') => String(v).replace(/([`$"])/g, '`$1');
const escapeXml = (v = '') => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const escapeSystemdValue = (v = '') => String(v).replace(/%/g, '%%').replace(/"/g, '\\"');
const escapeTomlBasicMultiline = (v = '') => String(v).replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"');

function buildOsSchedulerFiles({ cliBin, wsRoot, slug, llm, hhmm, hour, minute, exportOut = '' }) {
  const taskName = `CVA-Dayline-${slug}-${llm}`;
  const ps1ArgExport = exportOut ? ` --export-out \`"${escapePsDoubleQuoted(exportOut)}\`"` : '';
  const ps1 = [
    `$ErrorActionPreference = 'Stop'`,
    `$nodeBin = (Get-Command node).Source`,
    `$argList = "\`"${escapePsDoubleQuoted(cliBin)}\`" auto-curate --workspace \`"${escapePsDoubleQuoted(wsRoot)}\`" --llm ${llm}${ps1ArgExport}"`,
    `$action = New-ScheduledTaskAction -Execute $nodeBin -Argument $argList -WorkingDirectory '${escapePsSingleQuoted(wsRoot)}'`,
    `$trigger = New-ScheduledTaskTrigger -Daily -At '${escapePsSingleQuoted(hhmm)}'`,
    `$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries`,
    `Register-ScheduledTask -TaskName '${escapePsSingleQuoted(taskName)}' -Action $action -Trigger $trigger -Settings $settings -Force`,
    `Write-Output "Registered daily ${hhmm} task: ${taskName}"`,
  ].join('\n') + '\n';

  const plistLabel = `com.cva-dayline.${slug}.${llm}`;
  const plistArgs = [
    'node',
    cliBin,
    'auto-curate',
    '--workspace',
    wsRoot,
    '--llm',
    llm,
    ...(exportOut ? ['--export-out', exportOut] : []),
  ];
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escapeXml(plistLabel)}</string>
  <key>WorkingDirectory</key><string>${escapeXml(wsRoot)}</string>
  <key>ProgramArguments</key>
  <array>
${plistArgs.map((a) => `    <string>${escapeXml(a)}</string>`).join('\n')}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>${hour}</integer>
    <key>Minute</key><integer>${minute}</integer>
  </dict>
  <key>StandardOutPath</key><string>${escapeXml(wsRoot)}/logs/auto-curate-${llm}.out.log</string>
  <key>StandardErrorPath</key><string>${escapeXml(wsRoot)}/logs/auto-curate-${llm}.err.log</string>
</dict>
</plist>
`;

  const systemdExport = exportOut ? ` --export-out "${escapeSystemdValue(exportOut)}"` : '';
  const service = `[Unit]
Description=CVA-Dayline Daily ${hhmm} Auto-Curation (${escapeSystemdValue(slug)} / ${llm})
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${escapeSystemdValue(wsRoot)}
ExecStart=/usr/bin/env node "${escapeSystemdValue(cliBin)}" auto-curate --workspace "${escapeSystemdValue(wsRoot)}" --llm ${llm}${systemdExport}
`;

  const timer = `[Unit]
Description=Run CVA-Dayline Auto-Curation daily at ${hhmm} (${escapeSystemdValue(slug)} / ${llm})

[Timer]
OnCalendar=*-*-* ${hhmm}:00
Persistent=true
RandomizedDelaySec=120

[Install]
WantedBy=timers.target
`;

  const extraExportSh = exportOut ? ` --export-out "${exportOut.replace(/"/g, '\\"')}"` : '';
  const crontab = `${minute} ${hour} * * * cd "${wsRoot.replace(/"/g, '\\"')}" && node "${cliBin.replace(/"/g, '\\"')}" auto-curate --workspace "${wsRoot.replace(/"/g, '\\"')}" --llm ${llm}${extraExportSh} >> "${wsRoot.replace(/"/g, '\\"')}/logs/auto-curate-${llm}.log" 2>&1\n`;

  return { ps1, plist, plistLabel, service, timer, crontab };
}

function buildCodexAutomationToml({ slug, streamerName, wsRoot, cliBin, hour, minute, exportOut = '' }) {
  const autoId = `cva-dayline-${slug}`;
  const exportLine = exportOut ? ` and refresh static output at ${exportOut}` : '';
  const promptBody = [
    `Run daily CVA-Dayline incremental curation for ${streamerName} in ${wsRoot}.`,
    `1. Execute: node "${cliBin}" auto-curate --workspace "${wsRoot}" --llm codex${exportOut ? ` --export-out "${exportOut}"` : ''}`,
    `2. Or if curating interactively, run curate-export --incremental -> inspect new broadcasts/edits -> curate-apply${exportLine}.`,
    '3. Keep all manager-locked rows and existing curations untouched; exit immediately if hasWork is false.',
  ].join('\n');
  return [
    'version = 1',
    `id = ${JSON.stringify(autoId)}`,
    `name = ${JSON.stringify(`CVA-Dayline ${streamerName} Daily Auto-Curation`)}`,
    `status = "ACTIVE"`,
    `rrule = "FREQ=DAILY;BYHOUR=${hour};BYMINUTE=${minute};BYSECOND=0"`,
    `cwds = [${JSON.stringify(wsRoot)}]`,
    '',
    '[prompt]',
    `content = """`,
    escapeTomlBasicMultiline(promptBody),
    `"""`,
    '',
  ].join('\n');
}

function buildAntigravitySidecarJson({ slug, streamerName, wsRoot, cliBin, hour, minute, timezone, exportOut = '' }) {
  const wsUri = pathToFileURL(wsRoot).href;
  const exportStep = exportOut
    ? `, then export static output to ${exportOut}`
    : '';
  const promptText = [
    `Daily ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} CVA-Dayline auto-curation for ${streamerName} in ${wsRoot}.`,
    `1. Run: node "${cliBin}" sync --workspace "${wsRoot}"`,
    `2. Run: node "${cliBin}" vodmatch-vtt --workspace "${wsRoot}" --incremental --months 12 --soft-fail`,
    `3. Run: node "${cliBin}" curate-export --workspace "${wsRoot}" --incremental --out "${join(wsRoot, 'state', 'incremental-corpus.json')}"`,
    '4. Read incremental-corpus.json. If hasWork is false (no uncurated broadcasts and no uncurated/needsBroadcastMatch edits), exit cleanly without creating empty edits.',
    '5. Otherwise follow prompts/activity-curation-prompt.md to produce clean displayTitle, roleLabel, whatHappened, whyWatch, gameChapters, edit topicHint/explicitCategories, residual needsBroadcastMatch matching (matchedBroadcastKeys + matchConfidence + matchReason or "none"), and server/tournament/collab/story/watchparty activities without inventing IDs or dates.',
    `6. Apply via: node "${cliBin}" curate-apply --workspace "${wsRoot}" --input "${join(wsRoot, 'state', 'incremental-curated.json')}" --keep-auto${exportStep ? ` && node "${cliBin}" export-static --workspace "${wsRoot}" --out "${exportOut}"` : ''}.`,
  ].join(' ');
  return JSON.stringify({
    builtin: 'schedule',
    args: [
      `CRON_TZ=${timezone} ${minute} ${hour} * * *`,
      'agentapi',
      'new-conversation',
      '--',
      promptText,
    ],
    restart_policy: 'always',
    display_name: `CVA-Dayline ${streamerName} (${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')})`,
    description: `Daily ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} incremental Dayline sync & LLM title/category/activity curation for ${streamerName}.`,
    agent_permissions: {
      allow: [
        `workspace(${wsUri})`,
        'command(node)',
      ],
    },
  }, null, 2) + '\n';
}

export async function generateAutomationConfigs(workspaceDir, {
  llm = 'all',
  time = '12:00',
  timezone = '',
  platform = '',
  exportOut = '',
  writeFiles = false,
  outDir = '',
  rootDir = undefined,
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const layout = resolveRuntimeLayout(rootDir);
  const cliBin = join(layout.rootDir, 'bin', 'cva-dayline.mjs');
  const wsCfg = existsSync(paths.configPath)
    ? JSON.parse(await readFile(paths.configPath, 'utf8'))
    : {};
  const slug = safeSlug(wsCfg?.streamer?.slug || 'streamer');
  const streamerName = String(wsCfg?.streamer?.name || slug);
  const parsedTime = parseDailyTime(time);
  const tz = resolveTimezone(timezone);
  const resolvedPlatform = osPlatformName(platform);
  const targetLlms = String(llm || 'all').trim().toLowerCase() === 'all'
    ? [...AUTOMATION_LLMS]
    : [String(llm).trim().toLowerCase()];
  for (const item of targetLlms) {
    if (!AUTOMATION_LLMS.includes(item)) {
      throw new Error(`UNSUPPORTED_AUTOMATION_LLM:${item}`);
    }
  }

  const baseOut = resolve(outDir || join(paths.root, 'automation'));
  const resolvedExportOut = exportOut ? resolve(exportOut) : '';
  const files = {};

  for (const target of targetLlms) {
    if (target === 'codex') {
      const toml = buildCodexAutomationToml({
        slug,
        streamerName,
        wsRoot: paths.root,
        cliBin,
        hour: parsedTime.hour,
        minute: parsedTime.minute,
        exportOut: resolvedExportOut,
      });
      const sched = buildOsSchedulerFiles({
        cliBin,
        wsRoot: paths.root,
        slug,
        llm: 'codex',
        hhmm: parsedTime.hhmm,
        hour: parsedTime.hour,
        minute: parsedTime.minute,
        exportOut: resolvedExportOut,
      });
      files[join(baseOut, 'codex', 'automation.toml')] = toml;
      files[join(baseOut, 'codex', 'register-task.ps1')] = sched.ps1;
      files[join(baseOut, 'codex', `${sched.plistLabel}.plist`)] = sched.plist;
      files[join(baseOut, 'codex', `cva-dayline-${slug}-codex.service`)] = sched.service;
      files[join(baseOut, 'codex', `cva-dayline-${slug}-codex.timer`)] = sched.timer;
      files[join(baseOut, 'codex', 'crontab.txt')] = sched.crontab;
    } else if (target === 'claude' || target === 'gemini') {
      const sched = buildOsSchedulerFiles({
        cliBin,
        wsRoot: paths.root,
        slug,
        llm: target,
        hhmm: parsedTime.hhmm,
        hour: parsedTime.hour,
        minute: parsedTime.minute,
        exportOut: resolvedExportOut,
      });
      files[join(baseOut, target, 'register-task.ps1')] = sched.ps1;
      files[join(baseOut, target, `${sched.plistLabel}.plist`)] = sched.plist;
      files[join(baseOut, target, `cva-dayline-${slug}-${target}.service`)] = sched.service;
      files[join(baseOut, target, `cva-dayline-${slug}-${target}.timer`)] = sched.timer;
      files[join(baseOut, target, 'crontab.txt')] = sched.crontab;
    } else if (target === 'antigravity') {
      const sidecar = buildAntigravitySidecarJson({
        slug,
        streamerName,
        wsRoot: paths.root,
        cliBin,
        hour: parsedTime.hour,
        minute: parsedTime.minute,
        timezone: tz,
        exportOut: resolvedExportOut,
      });
      files[join(baseOut, 'antigravity', 'sidecar.json')] = sidecar;
      files[join(baseOut, 'antigravity', 'README.md')] = [
        `# Antigravity Daily ${parsedTime.hhmm} Automation (${streamerName})`,
        '',
        `1. Copy \`sidecar.json\` to \`~/.gemini/config/sidecars/cva-dayline-${slug}/sidecar.json\`.`,
        '2. Open Antigravity Automations Dashboard and enable the automation.',
        '   (Do not edit user_config.json blindly without reviewing workspace permissions.)',
      ].join('\n') + '\n';
    }
  }

  if (writeFiles) {
    await mkdir(join(paths.root, 'logs'), { recursive: true });
    for (const [fpath, content] of Object.entries(files)) {
      await mkdir(dirname(fpath), { recursive: true });
      // Write pure UTF-8 bytes without BOM (especially critical for Codex automation.toml).
      await writeFile(fpath, Buffer.from(content, 'utf8'));
    }
  }

  return {
    ok: true,
    workspace: paths.root,
    platform: resolvedPlatform,
    llms: targetLlms,
    schedule: { time: parsedTime.hhmm, timezone: tz },
    wroteFiles: Boolean(writeFiles),
    outDir: baseOut,
    files: Object.keys(files),
    ...(writeFiles ? {} : { previews: files }),
  };
}
