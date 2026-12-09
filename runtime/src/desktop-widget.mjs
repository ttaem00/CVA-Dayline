import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CVA_DAYLINE_ROOT, loadSharedEngine } from './deps.mjs';
import { startDaylineServer } from './server.mjs';
import { openDaylineStore } from './store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = resolve(HERE, '../bin/cva-dayline.mjs');

function getDefaultWidgetOutDir() {
  const localAppData = process.env.LOCALAPPDATA || join(CVA_DAYLINE_ROOT, '.widget-bin');
  return join(localAppData, 'CVA-Dayline', 'widget-bin');
}

export function resolveDesktopWidgetBuildScript(rootDir = CVA_DAYLINE_ROOT) {
  const candidates = [
    join(rootDir, 'desktop-widget', 'build-widget.ps1'),
    join(CVA_DAYLINE_ROOT, 'desktop-widget', 'build-widget.ps1'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('DESKTOP_WIDGET_BUILD_SCRIPT_MISSING');
}

export function buildDesktopWidget({
  outDir = '',
  packageZip = '',
  selfContained = false,
  rootDir = CVA_DAYLINE_ROOT,
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('WINDOWS_HOST_REQUIRED_FOR_DESKTOP_WIDGET');
  }
  const buildScript = resolveDesktopWidgetBuildScript(rootDir);
  const resolvedOut = outDir ? resolve(outDir) : getDefaultWidgetOutDir();
  const psCmd = ['pwsh.exe', 'powershell.exe'];
  const args = [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', buildScript,
    '-OutDir', resolvedOut,
  ];
  if (selfContained) args.push('-SelfContained');
  if (packageZip) args.push('-PackageZip', resolve(packageZip));

  let stdout = '';
  let built = false;
  let lastErr = null;
  for (const shell of psCmd) {
    try {
      stdout = execFileSync(shell, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      built = true;
      break;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'ENOENT') break;
    }
  }
  if (!built) {
    throw lastErr || new Error('DESKTOP_WIDGET_BUILD_FAILED');
  }
  const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const lastLine = lines.at(-1) || '{}';
  try {
    return JSON.parse(lastLine);
  } catch {
    return { ok: true, outDir: resolvedOut, exePath: join(resolvedOut, 'DaylineWidget.exe'), raw: stdout };
  }
}

export function configureWindowsStartup({
  enable = true,
  exePath = '',
  workspace = '',
  port = 18791,
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('WINDOWS_HOST_REQUIRED_FOR_STARTUP');
  }
  const regPath = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const valName = 'CVADaylineWidget';
  if (!enable) {
    try {
      execFileSync('reg.exe', ['delete', regPath, '/v', valName, '/f'], { stdio: 'pipe' });
    } catch {}
    return { ok: true, enabled: false };
  }
  const cleanExe = String(exePath || '').replace(/\\+$/, '');
  const cleanCli = String(CLI_ENTRY || '').replace(/\\+$/, '');
  const cleanWs = workspace ? resolve(workspace).replace(/\\+$/, '') : '';
  const cmdVal = `"${cleanExe}" --port ${port}${cleanWs ? ` --workspace "${cleanWs}"` : ''} --cli-entry "${cleanCli}"`;
  execFileSync('reg.exe', ['add', regPath, '/v', valName, '/t', 'REG_SZ', '/d', cmdVal, '/f'], { stdio: 'pipe' });
  return { ok: true, enabled: true, command: cmdVal };
}

export async function runDesktopWidgetCli(workspaceDir, flags = {}, { rootDir = CVA_DAYLINE_ROOT } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('WINDOWS_HOST_REQUIRED_FOR_DESKTOP_WIDGET');
  }
  const engine = await loadSharedEngine(rootDir);
  if (!engine) throw new Error('ENGINE_UNAVAILABLE');

  const port = flags.port !== undefined ? Number(flags.port) : 18791;
  const outDir = flags.out ? resolve(String(flags.out)) : getDefaultWidgetOutDir();
  const exeCandidate = flags.exe ? resolve(String(flags.exe)) : join(outDir, 'DaylineWidget.exe');
  let buildResult = null;
  if (flags.build || !existsSync(exeCandidate) || flags['package-zip']) {
    buildResult = buildDesktopWidget({
      outDir: dirname(exeCandidate),
      packageZip: flags['package-zip'] ? String(flags['package-zip']) : '',
      selfContained: Boolean(flags['self-contained']),
      rootDir,
    });
  }
  const exePath = buildResult?.exePath || exeCandidate;

  if (flags.startup === 'enable' || flags.startup === 'disable') {
    const startupRes = configureWindowsStartup({
      enable: flags.startup === 'enable',
      exePath,
      workspace: workspaceDir,
      port,
    });
    if (flags['no-launch']) {
      return { ok: true, build: buildResult, startup: startupRes, launched: false };
    }
  }

  let tempServer = null;
  let activePort = port;
  const selfTest = Boolean(flags['self-test']);
  if (selfTest) {
    let healthy = false;
    try {
      const probe = await fetch(`http://127.0.0.1:${activePort}/api/health`, { signal: AbortSignal.timeout(800) });
      healthy = probe.ok;
    } catch {}
    if (!healthy) {
      await mkdir(workspaceDir, { recursive: true });
      const store = await openDaylineStore(workspaceDir, { rootDir });
      store.close();
      tempServer = await startDaylineServer({ workspace: workspaceDir, port: 0, rootDir });
      activePort = tempServer.port;
    }
  }

  try {
    const widgetUrl = `http://127.0.0.1:${activePort}/?widget=1`;
    const studioUrl = `http://127.0.0.1:${activePort}/studio/`;
    const fullUrl = `http://127.0.0.1:${activePort}/`;
    const launchArgs = [
      '--url', widgetUrl,
      '--studio-url', studioUrl,
      '--full-url', fullUrl,
      '--port', String(activePort),
      '--workspace', resolve(workspaceDir),
      '--cli-entry', CLI_ENTRY,
    ];
    if (flags.opacity !== undefined) launchArgs.push('--opacity', String(flags.opacity));
    if (flags['click-through']) launchArgs.push('--click-through', 'true');
    if (flags['pin-desktop'] === 'false') launchArgs.push('--pin-desktop', 'false');

    if (selfTest) {
      launchArgs.push('--self-test');
      const { stdout: out } = await execFileAsync(exePath, launchArgs, {
        encoding: 'utf8',
        timeout: 25_000,
        windowsHide: false,
      });
      const parsed = JSON.parse(String(out || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '{}');
      return { ok: Boolean(parsed.ok), build: buildResult, selfTest: parsed, exePath };
    }

    if (flags['no-launch']) {
      return { ok: true, build: buildResult, exePath, launched: false };
    }

    const child = spawn(exePath, launchArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return {
      ok: true,
      launched: true,
      pid: child.pid || null,
      exePath,
      widgetUrl,
      build: buildResult,
    };
  } finally {
    if (tempServer) {
      await tempServer.close().catch(() => {});
    }
  }
}
