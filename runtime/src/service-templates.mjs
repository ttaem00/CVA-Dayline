import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkspacePaths } from './store.mjs';

export const SERVICE_PLATFORMS = ['windows', 'macos', 'linux'];

function sanitizeSlug(raw, fallback = 'dayline') {
  const clean = String(raw || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || fallback;
}

function escapeXml(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function escapeSinglePs(value) {
  return String(value || '').replaceAll("'", "''");
}

function defaultCliPath() {
  return resolve(fileURLToPath(new URL('../bin/cva-dayline.mjs', import.meta.url)));
}

function defaultPlatform(nodePlatform = process.platform) {
  if (nodePlatform === 'win32') return 'windows';
  if (nodePlatform === 'darwin') return 'macos';
  return 'linux';
}

export async function generateServiceConfig(workspaceDir, options = {}) {
  const platform = String(options.platform || defaultPlatform()).trim().toLowerCase();
  if (!SERVICE_PLATFORMS.includes(platform)) {
    throw new Error(`INVALID_SERVICE_PLATFORM:${platform}`);
  }
  const paths = resolveWorkspacePaths(workspaceDir);
  let cfg = {};
  if (existsSync(paths.configPath)) {
    try {
      cfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
    } catch {
      cfg = {};
    }
  }
  const slug = sanitizeSlug(options.slug || cfg?.streamer?.slug || 'streamer');
  const intervalMs = Math.max(60_000, Math.min(86_400_000, Math.round(Number(options.intervalMs || 3_600_000))));
  const port = Number.isFinite(Number(options.port)) ? Math.max(0, Math.min(65535, Math.trunc(Number(options.port)))) : 18791;
  const cliPath = resolve(String(options.cliPath || defaultCliPath()));
  const nodePath = String(options.nodePath || process.execPath || 'node');

  const destDir = resolve(String(options.outDir || join(paths.stateDir, 'service')));
  let filename = '';
  let content = '';
  let installCommands = [];
  let uninstallCommands = [];

  if (platform === 'windows') {
    const taskName = `CVA-Dayline-${slug}`;
    filename = 'install-dayline-task.ps1';
    const scriptDest = join(destDir, filename);
    const argList = `"${cliPath}" daemon --workspace "${paths.root}" --interval-ms ${intervalMs} --port ${port}`;
    content = `#Requires -Version 5.1
# CVA-Dayline unattended Windows background daemon installer (${slug})
$ErrorActionPreference = 'Stop'
$TaskName = '${escapeSinglePs(taskName)}'
$NodeExe = '${escapeSinglePs(nodePath)}'
$Arguments = '${escapeSinglePs(argList)}'
$WorkDir = '${escapeSinglePs(paths.root)}'

$Action = New-ScheduledTaskAction -Execute $NodeExe -Argument $Arguments -WorkingDirectory $WorkDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet \`
  -AllowStartIfOnBatteries \`
  -DontStopIfGoingOnBatteries \`
  -StartWhenAvailable \`
  -RestartCount 3 \`
  -RestartInterval (New-TimeSpan -Minutes 5) \`
  -ExecutionTimeLimit (New-TimeSpan -Days 0)
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Registered and started Windows Scheduled Task: $TaskName"
`;
    installCommands = [`powershell -ExecutionPolicy Bypass -File "${scriptDest}"`];
    uninstallCommands = [`Unregister-ScheduledTask -TaskName "${taskName}" -Confirm:$false`];
  } else if (platform === 'macos') {
    const label = `com.ttaem.cva-dayline.${slug}`;
    filename = `${label}.plist`;
    const scriptDest = join(destDir, filename);
    const logDir = join(paths.stateDir, 'logs');
    content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(cliPath)}</string>
    <string>daemon</string>
    <string>--workspace</string>
    <string>${escapeXml(paths.root)}</string>
    <string>--interval-ms</string>
    <string>${intervalMs}</string>
    <string>--port</string>
    <string>${port}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(paths.root)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(join(logDir, 'daemon.stdout.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(logDir, 'daemon.stderr.log'))}</string>
</dict>
</plist>
`;
    const plistDest = `~/Library/LaunchAgents/${filename}`;
    installCommands = [
      `mkdir -p "${logDir}" ~/Library/LaunchAgents`,
      `cp "${scriptDest}" ${plistDest}`,
      `launchctl bootstrap gui/$(id -u) ${plistDest}`,
    ];
    uninstallCommands = [`launchctl bootout gui/$(id -u) ${plistDest}`];
  } else {
    const unitName = `cva-dayline-${slug}.service`;
    filename = unitName;
    const scriptDest = join(destDir, filename);
    const execLine = `"${nodePath}" "${cliPath}" daemon --workspace "${paths.root}" --interval-ms ${intervalMs} --port ${port}`;
    content = `[Unit]
Description=CVA-Dayline Unattended Daemon (${slug})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${paths.root}
ExecStart=${execLine}
Restart=on-failure
RestartSec=30
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
`;
    const unitDest = `~/.config/systemd/user/${unitName}`;
    installCommands = [
      `mkdir -p ~/.config/systemd/user`,
      `cp "${scriptDest}" ${unitDest}`,
      `systemctl --user daemon-reload`,
      `systemctl --user enable --now ${unitName}`,
      `loginctl enable-linger $USER`,
    ];
    uninstallCommands = [`systemctl --user disable --now ${unitName}`];
  }

  let outputPath = null;
  if (options.writeFiles) {
    await mkdir(destDir, { recursive: true });
    outputPath = join(destDir, filename);
    await writeFile(outputPath, content, 'utf8');
  }

  return {
    ok: true,
    platform,
    slug,
    intervalMs,
    port,
    filename,
    ...(outputPath ? { outputPath } : {}),
    content,
    installCommands,
    uninstallCommands,
  };
}
