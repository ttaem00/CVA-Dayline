import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { getCafeWatchState, getLocalCafeBrowserStatus } from './cafe-notice-reader.mjs';
import { resolveRuntimeLayout } from './deps.mjs';
import { isWindowsStartupEnabled } from './desktop-widget.mjs';
import { resolveWorkspacePaths } from './store.mjs';

export const AUTOMATION_LLMS = ['codex', 'claude', 'antigravity', 'gemini'];
const WINDOWS_TASK_LLMS = ['codex', 'claude', 'gemini'];
const execFileAsync = promisify(execFile);

export function maskUserHomePath(rawPath = '') {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const home = homedir();
  const lowerS = s.toLowerCase();
  const lowerHome = home ? home.toLowerCase().replace(/[\\/]+$/, '') : '';
  if (
    lowerHome
    && lowerS.startsWith(lowerHome)
    && (lowerS.length === lowerHome.length || lowerS[lowerHome.length] === '\\' || lowerS[lowerHome.length] === '/')
  ) {
    const tail = s.slice(lowerHome.length).replace(/^[\\/]+/, '').replace(/\\/g, '/');
    return tail ? `~/${tail}` : '~';
  }
  return s.replace(/[A-Za-z]:\\Users\\[^\\/]+/gi, '~').replace(/\/Users\/[^/]+/gi, '~');
}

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

export function safeSlug(raw = '') {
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
const escapeXml = (v = '') => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const escapeSystemdValue = (v = '') => String(v).replace(/%/g, '%%').replace(/"/g, '\\"');
const escapeTomlBasicMultiline = (v = '') => String(v).replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"');

function buildOsSchedulerFiles({ cliBin, wsRoot, slug, llm, hhmm, hour, minute, exportOut = '' }) {
  const ps1ArgExport = exportOut ? ` --export-out '${escapePsSingleQuoted(exportOut)}'` : '';
  const ps1 = [
    `$ErrorActionPreference = 'Stop'`,
    `& '${escapePsSingleQuoted(process.execPath)}' '${escapePsSingleQuoted(cliBin)}' automation-config --workspace '${escapePsSingleQuoted(wsRoot)}' --llm ${llm} --time '${hhmm}'${ps1ArgExport} --install`,
    'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
  ].join('\n') + '\n';

  const plistLabel = `com.cva-dayline.${slug}.${llm}`;
  const plistArgs = [
    'node',
    cliBin,
    'reconcile',
    '--workspace',
    wsRoot,
    '--months',
    '12',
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
ExecStart=/usr/bin/env node "${escapeSystemdValue(cliBin)}" reconcile --workspace "${escapeSystemdValue(wsRoot)}" --months 12 --llm ${llm}${systemdExport}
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
  const crontab = `${minute} ${hour} * * * cd "${wsRoot.replace(/"/g, '\\"')}" && node "${cliBin.replace(/"/g, '\\"')}" reconcile --workspace "${wsRoot.replace(/"/g, '\\"')}" --months 12 --llm ${llm}${extraExportSh} >> "${wsRoot.replace(/"/g, '\\"')}/logs/auto-curate-${llm}.log" 2>&1\n`;

  return { ps1, plist, plistLabel, service, timer, crontab };
}

function quote(value) {
  const escaped = process.platform === 'win32' ? escapePsSingleQuoted(value) : value.replaceAll("'", "'\\''");
  return "'" + escaped + "'";
}

function agentCli(cliBin) {
  return (process.platform === 'win32' ? '& ' : '') + quote(process.execPath) + ' ' + quote(cliBin);
}

function buildCodexAutomationToml({ slug, streamerName, wsRoot, cliBin, hour, minute, exportOut = '' }) {
  const key = process.platform === 'win32' ? windowsWorkspaceKey(wsRoot) : createHash('sha256').update(wsRoot).digest('hex').slice(0, 16);
  const autoId = `cva-dayline-${slug}-${key}`;
  const exportLine = exportOut ? ` and refresh static output at ${exportOut}` : '';
  const promptBody = [
    `Run daily CVA-Dayline incremental reconciliation, curation & Cafe notice check for ${streamerName} in ${wsRoot}.`,
    `Follow skills/cva-dayline-reconcile/SKILL.md:`,
    `1. Execute: ${agentCli(cliBin)} cafe-watch --workspace ${quote(wsRoot)}`,
    `2. Execute: ${agentCli(cliBin)} reconcile --workspace ${quote(wsRoot)} --months 12 --llm codex${exportOut ? ` --export-out ${quote(exportOut)}` : ''}`,
    `3. Or if curating interactively, run reconcile --llm none -> inspect state/reconcile-corpus.json (hasRemainingLlmWork) -> curate-apply --keep-auto${exportLine}.`,
    '4. Never lock uncertain edits as standalone (matchConfidence: "none"); preserve all manager-locked and withdrawn rows.',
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
    `Daily ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} CVA-Dayline periodic reconciliation & auto-curation for ${streamerName} in ${wsRoot}.`,
    `Follow skills/cva-dayline-reconcile/SKILL.md:`,
    `1. Run: ${agentCli(cliBin)} cafe-watch --workspace ${quote(wsRoot)}`,
    `2. Run: ${agentCli(cliBin)} reconcile --workspace ${quote(wsRoot)} --months 12 --llm none${exportStep ? ` --export-out ${quote(exportOut)}` : ''}`,
    `3. Read ${quote(join(wsRoot, 'state', 'reconcile-corpus.json'))}. If hasRemainingLlmWork is false, report healed counts and exit cleanly.`,
    `4. Apply the shared instructions in "${resolve(dirname(cliBin), '..', 'prompts', 'activity-curation-prompt.md')}" to remaining uncurated/needsBroadcastMatch items (do NOT lock uncertain items as standalone "none"). Save JSON as ${quote(join(wsRoot, 'state', 'reconcile-curated.json'))}.`,
    `5. Apply via: ${agentCli(cliBin)} curate-apply --workspace ${quote(wsRoot)} --input ${quote(join(wsRoot, 'state', 'reconcile-curated.json'))} --keep-auto${exportStep ? ` && ${agentCli(cliBin)} export-static --workspace ${quote(wsRoot)} --out ${quote(exportOut)}` : ''}.`,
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
    description: `Daily ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} incremental Dayline sync, Cafe watch & LLM curation for ${streamerName}.`,
    agent_permissions: {
      allow: [
        `workspace(${wsUri})`,
        `command(${process.execPath})`,
      ],
    },
  }, null, 2) + '\n';
}

function windowsWorkspaceKey(wsRoot) {
  const normalized = win32.normalize(wsRoot).replace(/\\+$/, '').toLowerCase();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function windowsTaskNames(wsRoot, slug, llm) {
  return {
    scoped: 'CVA-Dayline-' + windowsWorkspaceKey(wsRoot) + '-' + llm,
    legacy: 'CVA-Dayline-' + slug + '-' + llm,
  };
}

function decodeTaskXml(stdout) {
  if ((stdout[0] === 0xff && stdout[1] === 0xfe) || stdout[1] === 0) {
    return new TextDecoder('utf-16le').decode(stdout);
  }
  if (stdout[0] === 0xfe && stdout[1] === 0xff) return new TextDecoder('utf-16be').decode(stdout);
  return stdout.toString('utf8');
}

function ownedTaskOptions(xml, wsRoot, llm, pathExists) {
  if (typeof xml !== 'string') return false;
  const actions = [...xml.matchAll(/<Exec>([\s\S]*?)<\/Exec>/gi)];
  if (actions.length !== 1) return false;
  const encoded = /<Arguments>([\s\S]*?)<\/Arguments>/i.exec(actions[0][1])?.[1];
  if (!encoded) return false;
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const decode = value => value.trim().replace(/&(amp|lt|gt|quot|apos);/g, (_, entity) => entities[entity]);
  const exe = decode(/<Command>([\s\S]*?)<\/Command>/i.exec(actions[0][1])?.[1] || '').replace(/^"|"$/g, '');
  const args = decode(encoded);
  const match = /^(?:"([^"]+)"|(\S+))\s+(?:auto-curate|reconcile)\s+--workspace\s+"([^"]+)"(?:\s+--months\s+\d+)?\s+--llm\s+(codex|claude|gemini)(?:\s+--export-out\s+"([^"]+)")?$/i.exec(args);
  if (!match || match[4].toLowerCase() !== llm || !win32.isAbsolute(match[3])) return false;
  const cli = match[1] || match[2];
  if (!/^node(?:\.exe)?$/i.test(win32.basename(exe)) || !win32.isAbsolute(cli) ||
      win32.basename(cli).toLowerCase() !== 'cva-dayline.mjs') return false;
  if (pathExists && [exe, cli].some(path => win32.isAbsolute(path) && !pathExists(path))) return false;
  if (win32.normalize(match[3]).replace(/\\+$/, '').toLowerCase() !==
      win32.normalize(wsRoot).replace(/\\+$/, '').toLowerCase()) return false;
  return { exportOut: match[5] || '' };
}

export async function readWindowsTaskDefinitions(wsRoot, slug, query = execFileAsync) {
  const names = WINDOWS_TASK_LLMS.flatMap(llm => Object.values(windowsTaskNames(wsRoot, slug, llm)));
  const options = { encoding: 'buffer', windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
  // Only query XML for present names. A failed query must not masquerade as a deletion.
  const { stdout } = await query('schtasks.exe', ['/Query', '/FO', 'CSV', '/NH'], options);
  const present = new Set([...decodeTaskXml(stdout).matchAll(/^"\\(CVA-Dayline-[a-z0-9_-]+)"/gim)]
    .map(match => match[1].toLowerCase()));
  return new Map(await Promise.all(names.filter(name => present.has(name.toLowerCase())).map(async name => {
    const result = await query('schtasks.exe', ['/Query', '/TN', name, '/XML'], options);
    return [name, decodeTaskXml(result.stdout)];
  })));
}

export function planStudioWindowsTasks({ wsRoot, slug, targetLlms = [], enabled, selectedOnly = false, pathExists }, definitions) {
  const registered = [];
  const upsert = [];
  const remove = [];
  for (const llm of WINDOWS_TASK_LLMS) {
    const { scoped, legacy } = windowsTaskNames(wsRoot, slug, llm);
    const owned = [scoped, legacy].filter((name) => ownedTaskOptions(definitions.get(name), wsRoot, llm));
    if (owned.some(name => !pathExists || ownedTaskOptions(definitions.get(name), wsRoot, llm, pathExists))) registered.push(llm);
    if (selectedOnly && !targetLlms.includes(llm)) continue;
    const enabledForTool = enabled && targetLlms.includes(llm);
    const keep = enabledForTool ? owned[0] || scoped : '';
    if (keep && !owned.length && definitions.get(keep)) throw new Error('WINDOWS_AUTOMATION_TASK_SCOPE_CONFLICT');
    if (keep) {
      const task = { llm, taskName: keep, replace: owned.includes(keep) };
      // Studio edits only the time and provider. Preserve a CLI-configured export for the same task.
      if (!selectedOnly && task.replace) {
        const { exportOut } = ownedTaskOptions(definitions.get(keep), wsRoot, llm);
        if (exportOut) task.exportOut = exportOut;
      }
      upsert.push(task);
    }
    for (const taskName of owned) if (taskName !== keep) remove.push(taskName);
  }
  return { registered, upsert, remove };
}

export async function applyStudioWindowsTasks({ wsRoot, slug, targetLlms, enabled, selectedOnly, cliBin, hhmm, exportOut }, {
  read = readWindowsTaskDefinitions, register = registerWindowsDailyTask, unregister = unregisterWindowsDailyTask,
} = {}) {
  const definitions = await read(wsRoot, slug);
  const { upsert, remove } = planStudioWindowsTasks({ wsRoot, slug, targetLlms, enabled, selectedOnly }, definitions);
  if (upsert.length > 1) throw new Error('WINDOWS_AUTOMATION_TOOL_REQUIRED');
  const osTasks = upsert.map(task => register({ exportOut, ...task, cliBin, wsRoot, hhmm }));
  for (const taskName of remove) {
    const result = unregister(taskName);
    if (!result.deleted) {
      const added = upsert.find(task => !task.replace);
      if (added) {
        // Never remove a pre-existing task on failure, or one that has since changed owners.
        const current = await read(wsRoot, slug);
        if (ownedTaskOptions(current.get(added.taskName), wsRoot, added.llm) &&
            !unregister(added.taskName).deleted) {
          throw new Error('예약 변경을 되돌리지 못했습니다. Windows 작업 스케줄러에서 두 도구의 예약을 확인해 주세요.');
        }
      }
      throw new Error('기존 예약을 해제하지 못했습니다. 자동화 화면에서 예약을 다시 확인해 주세요.');
    }
    osTasks.push(result);
  }
  return osTasks;
}

export async function disableStudioWindowsSchedule(workspaceDir, streamerSlug) {
  if (process.platform !== 'win32') return;
  await applyStudioWindowsTasks({
    wsRoot: resolveWorkspacePaths(workspaceDir).root,
    slug: safeSlug(streamerSlug || 'streamer'),
    enabled: false,
  });
}

async function getStudioWindowsTaskNames(wsRoot, slug) {
  if (process.platform !== 'win32') return [];
  const definitions = await readWindowsTaskDefinitions(wsRoot, slug);
  return planStudioWindowsTasks({ wsRoot, slug, pathExists: existsSync }, definitions).registered;
}

export function windowsDailyTaskScript({ taskName, cliBin, wsRoot, llm, hhmm, exportOut = '', replace = false }) {
  const exportArg = exportOut ? ` --export-out "${exportOut}"` : '';
  const args = `"${cliBin}" reconcile --workspace "${wsRoot}" --months 12 --llm ${llm}${exportArg}`;
  return `$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute '${escapePsSingleQuoted(process.execPath)}' -Argument '${escapePsSingleQuoted(args)}' -WorkingDirectory '${escapePsSingleQuoted(wsRoot)}'
$trigger = New-ScheduledTaskTrigger -Daily -At '${escapePsSingleQuoted(hhmm)}'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName '${escapePsSingleQuoted(taskName)}' -Action $action -Trigger $trigger -Settings $settings${replace ? ' -Force' : ''} | Out-Null`;
}

export function buildWindowsDailyTaskXml({
  cliBin,
  wsRoot,
  llm,
  hhmm,
  exportOut = '',
  nodeExe = process.execPath,
}) {
  const cleanHhmm = parseDailyTime(hhmm).hhmm;
  const cleanLlm = String(llm || '').trim().toLowerCase();
  if (!WINDOWS_TASK_LLMS.includes(cleanLlm)) {
    throw new Error(`WINDOWS_AUTOMATION_TOOL_REQUIRED:${cleanLlm}`);
  }
  const cleanCli = resolve(String(cliBin));
  const cleanWs = resolve(String(wsRoot));
  const cleanExport = exportOut ? resolve(String(exportOut)) : '';
  const exportArg = cleanExport ? ` --export-out "${cleanExport}"` : '';
  const args = `"${cleanCli}" reconcile --workspace "${cleanWs}" --months 12 --llm ${cleanLlm}${exportArg}`;
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <Triggers>',
    '    <CalendarTrigger>',
    `      <StartBoundary>2026-01-01T${escapeXml(cleanHhmm)}:00</StartBoundary>`,
    '      <Enabled>true</Enabled>',
    '      <ScheduleByDay>',
    '        <DaysInterval>1</DaysInterval>',
    '      </ScheduleByDay>',
    '    </CalendarTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT72H</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${escapeXml(nodeExe)}</Command>`,
    `      <Arguments>${escapeXml(args)}</Arguments>`,
    `      <WorkingDirectory>${escapeXml(cleanWs)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

export function registerWindowsDailyTask(options) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not_windows' };
  const cleanWs = resolve(String(options.wsRoot));
  const tasksDir = join(resolveWorkspacePaths(cleanWs).stateDir, 'tasks');
  mkdirSync(tasksDir, { recursive: true });
  const xmlPath = join(tasksDir, `${options.taskName}.xml`);
  const xml = buildWindowsDailyTaskXml(options);
  writeFileSync(xmlPath, `\ufeff${xml}`, 'utf16le');
  const schtasksArgs = ['/Create', '/TN', String(options.taskName), '/XML', xmlPath, ...(options.replace ? ['/F'] : [])];
  const runSync = options.execSyncFn || execFileSync;
  try {
    runSync('schtasks.exe', schtasksArgs, { stdio: 'pipe', windowsHide: true });
    return { ok: true, taskName: options.taskName, hhmm: options.hhmm, xmlPath, registered: true };
  } catch {
    throw new Error('WINDOWS_AUTOMATION_TASK_REGISTRATION_FAILED');
  }
}

export function unregisterWindowsDailyTask(taskName) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not_windows' };
  try {
    execFileSync('schtasks.exe', ['/Delete', '/F', '/TN', taskName], { stdio: 'pipe' });
    return { ok: true, taskName, deleted: true };
  } catch {
    return { ok: true, taskName, deleted: false };
  }
}

export function validateWindowsTaskOptions({ llm, installOsTask = false, uninstallOsTask = false, windowsScheduleEnabled }) {
  if (typeof installOsTask !== 'boolean' || typeof uninstallOsTask !== 'boolean' ||
      (windowsScheduleEnabled !== undefined && typeof windowsScheduleEnabled !== 'boolean')) {
    throw new Error('INVALID_WINDOWS_SCHEDULE_SETTING');
  }
  if ((installOsTask && uninstallOsTask) ||
      (windowsScheduleEnabled !== undefined && (installOsTask || uninstallOsTask))) {
    throw new Error('CONFLICTING_AUTOMATION_TASK_OPTIONS');
  }
  if ((installOsTask || uninstallOsTask || windowsScheduleEnabled === true) &&
      (typeof llm !== 'string' || !WINDOWS_TASK_LLMS.includes(llm.trim().toLowerCase()))) {
    throw new Error('WINDOWS_AUTOMATION_TOOL_REQUIRED: --llm codex, claude, gemini 중 한 가지를 지정하세요. Antigravity는 --write 후 호스트에서 등록하세요.');
  }
}

export async function generateAutomationConfigs(workspaceDir, {
  llm = 'all',
  time = '12:00',
  timezone = '',
  platform = '',
  exportOut = '',
  writeFiles = false,
  installOsTask = false,
  uninstallOsTask = false,
  windowsScheduleEnabled,
  outDir = '',
  rootDir = undefined,
} = {}) {
  validateWindowsTaskOptions({ llm, installOsTask, uninstallOsTask, windowsScheduleEnabled });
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

  const osTasks = [];
  const reconcileWindowsSchedule = typeof windowsScheduleEnabled === 'boolean';
  const wroteFiles = Boolean(writeFiles || installOsTask || reconcileWindowsSchedule);
  if (wroteFiles) {
    await mkdir(join(paths.root, 'logs'), { recursive: true });
    await mkdir(paths.stateDir, { recursive: true });
    for (const [fpath, content] of Object.entries(files)) {
      await mkdir(dirname(fpath), { recursive: true });
      // Windows PowerShell 5.1 needs a UTF-8 BOM for non-ASCII workspace paths.
      await writeFile(fpath, fpath.endsWith('.ps1') ? '\ufeff' + content : content, 'utf8');
    }
  }
  if (process.platform === 'win32' && (reconcileWindowsSchedule || installOsTask || uninstallOsTask)) {
    osTasks.push(...await applyStudioWindowsTasks({
      wsRoot: paths.root, slug, targetLlms,
      enabled: reconcileWindowsSchedule ? windowsScheduleEnabled : installOsTask,
      selectedOnly: !reconcileWindowsSchedule,
      cliBin, hhmm: parsedTime.hhmm, exportOut: resolvedExportOut,
    }));
  }
  if (wroteFiles) {
    const autoStatePath = join(paths.stateDir, 'automation-state.json');
    await writeFile(autoStatePath, JSON.stringify({
      schema: 'cva-dayline.automation-state.v1',
      updatedAt: new Date().toISOString(),
      llms: targetLlms,
      dailyTime: parsedTime.hhmm,
      timezone: tz,
      osTasks,
      antigravitySidecarReady: targetLlms.includes('antigravity'),
      codexTomlReady: targetLlms.includes('codex'),
    }, null, 2) + '\n', 'utf8');
  }

  return {
    ok: true,
    workspace: paths.root,
    platform: resolvedPlatform,
    llms: targetLlms,
    schedule: { time: parsedTime.hhmm, timezone: tz },
    wroteFiles,
    installOsTask: Boolean(installOsTask),
    uninstallOsTask: Boolean(uninstallOsTask),
    osTasks,
    outDir: baseOut,
    files: Object.keys(files),
    ...(reconcileWindowsSchedule ? {
      windowsTasksRegistered: windowsScheduleEnabled && process.platform === 'win32'
        ? WINDOWS_TASK_LLMS.filter((target) => targetLlms.includes(target)) : [],
    } : {}),
    ...(wroteFiles ? {} : { previews: files }),
  };
}

export async function getAutomationOverview(workspaceDir, {
  store = null,
  daemonState = null,
  liveServerRunning = false,
  windowsTasksRegistered,
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
  const slug = safeSlug(wsCfg?.streamer?.slug || 'streamer');

  let hb = {};
  const hbPath = join(paths.stateDir, 'daemon-heartbeat.json');
  if (existsSync(hbPath)) {
    try { hb = JSON.parse(await readFile(hbPath, 'utf8')) || {}; } catch {}
  }

  let liveSession = { active: false };
  const sessPath = join(paths.stateDir, 'live-viewer-session.json');
  if (existsSync(sessPath)) {
    try { liveSession = JSON.parse(await readFile(sessPath, 'utf8')) || { active: false }; } catch {}
  }

  let autoState = {};
  const autoStatePath = join(paths.stateDir, 'automation-state.json');
  if (existsSync(autoStatePath)) {
    try { autoState = JSON.parse(await readFile(autoStatePath, 'utf8')) || {}; } catch {}
  }

  const [cafeWatch, cafeBrowser, effDaemon, registeredWindowsTasks, startupEnabled] = await Promise.all([
    getCafeWatchState(workspaceDir),
    getLocalCafeBrowserStatus(workspaceDir),
    daemonState || store?.getDaemonState().catch(() => null),
    windowsTasksRegistered ?? getStudioWindowsTaskNames(paths.root, slug),
    isWindowsStartupEnabled(paths.root).catch(() => null),
  ]);

  const cafeCfg = wsCfg.cafe || {};
  const heartbeatMs = Number(hb.updatedAtMs);
  const heartbeatAgeMs = Date.now() - heartbeatMs;
  const hasHeartbeat = heartbeatMs > 0 && heartbeatAgeMs >= 0;
  const pollerReady = existsSync(join(paths.root, 'dayline-poller', 'wrangler.jsonc'))
    || existsSync(join(dirname(paths.root), 'dayline-poller', 'wrangler.jsonc'));

  return {
    ok: true,
    workspaceDisplay: maskUserHomePath(paths.root),
    liveDaemon: {
      active: hasHeartbeat && heartbeatAgeMs < 180_000,
      serverRunning: Boolean(liveServerRunning),
      lastHeartbeatAt: hasHeartbeat ? new Date(heartbeatMs).toISOString() : null,
      livePollSeconds: 75,
      offlinePollSeconds: 120,
      startupEnabled: startupEnabled === true,
      startupAvailable: process.platform === 'win32' && startupEnabled !== null,
      lastSyncAt: effDaemon?.last_sync_ms ? new Date(Number(effDaemon.last_sync_ms)).toISOString() : (hb.lastSyncAt || null),
      nextDueAt: effDaemon?.next_due_ms ? new Date(Number(effDaemon.next_due_ms)).toISOString() : null,
      lastStatus: effDaemon?.last_status || (liveServerRunning ? 'ready' : 'idle'),
      liveActive: Boolean(liveSession.active),
      liveTitle: liveSession.title || '',
      liveCategory: liveSession.category || '',
      liveTags: Array.isArray(liveSession.activeTags) ? liveSession.activeTags : [],
      currentViewers: Number(liveSession.currentViewers || 0),
      cloudPollerGenerated: pollerReady,
    },
    cafeWatch: {
      enabled: cafeCfg.enabled === true,
      noticeBoardUrl: cafeCfg.noticeBoardUrl || '',
      designatedAuthor: cafeCfg.designatedAuthor || '',
      applyMode: cafeCfg.applyMode || 'banner_confirm',
      pollIntervalMinutes: Number(cafeCfg.pollIntervalMinutes || 30),
      browserOpen: Boolean(cafeBrowser.active),
      // The loopback browser probe cannot establish the user's Cafe authentication.
      browserLoggedIn: null,
      lastCheckedAt: cafeWatch.lastCheckedAt,
      lastSuccessfulAt: cafeWatch.lastSuccessfulAt || null,
      lastScannedArticles: cafeWatch.lastScannedArticles || 0,
      failedArticles: cafeWatch.failedArticles || 0,
      lastStatus: cafeWatch.lastStatus || 'idle',
      lastError: cafeWatch.lastError || '',
      pendingCount: (cafeWatch.pendingCandidates || []).length,
      pendingCandidates: cafeWatch.pendingCandidates || [],
    },
    llmDaily: {
      configuredLlms: Array.isArray(autoState.llms) ? autoState.llms : [],
      dailyTime: autoState.dailyTime || '12:00',
      timezone: autoState.timezone || 'Asia/Seoul',
      osTasksRegistered: registeredWindowsTasks,
      codexTomlReady: existsSync(join(paths.root, 'automation', 'codex', 'automation.toml')),
      antigravitySidecarReady: existsSync(join(paths.root, 'automation', 'antigravity', 'sidecar.json')),
      claudeReady: existsSync(join(paths.root, 'automation', 'claude', 'register-task.ps1')),
      geminiReady: existsSync(join(paths.root, 'automation', 'gemini', 'register-task.ps1')),
      curatedThroughDate: effDaemon?.activities_curated_through_date || '',
    },
  };
}
