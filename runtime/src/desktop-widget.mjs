import { execFile, execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { cp, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CVA_DAYLINE_ROOT, loadSharedEngine } from './deps.mjs';
import { startDaylineServer, widgetWorkspaceId } from './server.mjs';
import { openDaylineStore } from './store.mjs';

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = resolve(HERE, '../bin/cva-dayline.mjs');

export function getDefaultWidgetAppDir() {
  const localAppData = process.env.LOCALAPPDATA || join(CVA_DAYLINE_ROOT, '.widget-bin');
  return join(localAppData, 'CVA-Dayline', 'app');
}

export function resolveInstalledCliEntry(appDir = getDefaultWidgetAppDir(), fallbackCli = CLI_ENTRY) {
  const installed = join(appDir, 'runtime', 'bin', 'cva-dayline.mjs');
  return existsSync(installed) ? installed : fallbackCli;
}

export function resolveDesktopWidgetShortcutScript(rootDir = CVA_DAYLINE_ROOT, appDir = '') {
  const candidates = [
    ...(appDir ? [join(resolve(appDir), 'runtime', 'desktop-widget', 'install-shortcut.ps1')] : []),
    join(rootDir, 'desktop-widget', 'install-shortcut.ps1'),
    join(CVA_DAYLINE_ROOT, 'desktop-widget', 'install-shortcut.ps1'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('DESKTOP_WIDGET_SHORTCUT_SCRIPT_MISSING');
}

export async function syncInstalledRuntime({
  rootDir = CVA_DAYLINE_ROOT,
  appDir = getDefaultWidgetAppDir(),
} = {}) {
  const runtimeTarget = join(resolve(appDir), 'runtime');
  const layoutRuntimeBin = join(rootDir, 'bin', 'cva-dayline.mjs');
  const isPackagedRuntime = dir => ['bin/cva-dayline.mjs', 'engine/studio-api.mjs', 'viewer/index.html', 'migrations']
    .every(entry => existsSync(join(dir, entry)));

  if (!isPackagedRuntime(rootDir)) {
    return { synced: false, reason: 'use_existing_or_monorepo_cli', runtimeTarget };
  }

  await mkdir(runtimeTarget, { recursive: true });
  const source = await realpath(rootDir);
  const target = await realpath(runtimeTarget);
  if (!relative(source, target)) {
    return { synced: false, reason: 'already_installed', runtimeTarget, cliEntry: layoutRuntimeBin };
  }
  const contains = (base, child) => {
    const path = relative(base, child);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  };
  if (contains(source, target) || contains(target, source) ||
      relative(await realpath(appDir), target) !== 'runtime') {
    throw new Error('WIDGET_RUNTIME_OVERLAP');
  }
  if ((await readdir(target)).length && !isPackagedRuntime(target)) {
    throw new Error('WIDGET_RUNTIME_NOT_OWNED');
  }
  for (const dirName of ['bin', 'src', 'prompts', 'studio', 'engine', 'migrations', 'viewer', 'desktop-widget']) {
    const srcDir = join(rootDir, dirName);
    if (!existsSync(srcDir)) continue;
    const dstDir = join(runtimeTarget, dirName);
    await rm(dstDir, { recursive: true, force: true });
    await cp(srcDir, dstDir, { recursive: true, force: true });
  }
  const pkgSrc = join(rootDir, 'package.json');
  if (existsSync(pkgSrc)) {
    await cp(pkgSrc, join(runtimeTarget, 'package.json'), { force: true });
  }
  return { synced: true, runtimeTarget, cliEntry: join(runtimeTarget, 'bin', 'cva-dayline.mjs') };
}

export function buildDesktopWidget({
  outDir = '',
  packageZip = '',
  selfContained = true,
  frameworkDependent = false,
  rootDir = CVA_DAYLINE_ROOT,
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('WINDOWS_HOST_REQUIRED_FOR_DESKTOP_WIDGET');
  }
  const widgetDir = existsSync(join(rootDir, 'desktop-widget', 'DaylineWidget.csproj'))
    ? join(rootDir, 'desktop-widget')
    : join(CVA_DAYLINE_ROOT, 'desktop-widget');
  const csproj = join(widgetDir, 'DaylineWidget.csproj');
  const icoSrc = join(widgetDir, 'dayline-widget.ico');
  const resolvedOut = outDir ? resolve(outDir) : getDefaultWidgetAppDir();
  const useSelfContained = frameworkDependent ? false : selfContained !== false;

  mkdirSync(resolvedOut, { recursive: true });

  try {
    const pubArgs = [
      'publish', csproj,
      '-c', 'Release',
      '-r', 'win-x64',
      '-o', resolvedOut,
      ...(useSelfContained
        ? ['--self-contained', 'true', '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true', '-p:EnableCompressionInSingleFile=true']
        : ['--self-contained', 'false']),
    ];
    execFileSync('dotnet', pubArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    // The tray-only fallback cannot open or verify a specific workspace.
    if (err?.code === 'ENOENT') throw new Error('DESKTOP_WIDGET_DOTNET_SDK_REQUIRED');
    throw err;
  }

  const exePath = join(resolvedOut, 'DaylineWidget.exe');
  if (!existsSync(exePath)) {
    throw new Error(`DESKTOP_WIDGET_EXE_MISSING:${exePath}`);
  }
  if (existsSync(icoSrc)) {
    copyFileSync(icoSrc, join(resolvedOut, 'dayline-widget.ico'));
  }

  let resolvedZip = '';
  if (packageZip) {
    resolvedZip = resolve(String(packageZip));
    const zipParent = dirname(resolvedZip);
    mkdirSync(zipParent, { recursive: true });
    const tarExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tarExe, ['-a', '-c', '-f', resolvedZip, '-C', resolvedOut, '.'], { stdio: 'pipe', windowsHide: true });
  }

  return {
    ok: true,
    builtWith: useSelfContained ? 'dotnet-webview2-self-contained' : 'dotnet-webview2-framework-dependent',
    selfContained: useSelfContained,
    outDir: resolvedOut,
    exePath,
    packageZip: resolvedZip,
  };
}

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'CVADaylineWidget';
// The script reads only our login entry and preserves non-ASCII paths.
// Use the same hosts as shortcut installation. Never retry a policy denial.
const widgetHosts = ['pwsh.exe', 'powershell.exe'];
const startupQuery = ['-NoProfile', '-NonInteractive', '-File', join(CVA_DAYLINE_ROOT, 'desktop-widget', 'read-startup.ps1')];

function ownsStartup(command, exe, workspace) {
  if (!workspace || typeof command !== 'string') return false;
  const match = /^"([^"]+)" --port [0-9]+ --workspace "([^"]+)"(?: --cli-entry "[^"]+")?(?: --node-exe "[^"]+")?$/.exec(command);
  return Boolean(match && match[1].toUpperCase() === exe.toUpperCase() &&
    match[2].toUpperCase() === resolve(workspace).toUpperCase());
}

export function configureWindowsStartup({
  enable, exePath = '', workspace = '', cliEntry = '', port = 18791,
} = {}, { run = execFileSync, fileExists = existsSync } = {}) {
  if (process.platform !== 'win32') throw new Error('WINDOWS_HOST_REQUIRED_FOR_STARTUP');
  if (typeof enable !== 'boolean' || !workspace) throw new Error('INVALID_WIDGET_STARTUP_SETTING');
  const exe = exePath ? resolve(exePath) : join(getDefaultWidgetAppDir(), 'DaylineWidget.exe');
  const ws = resolve(workspace);
  let current;
  try {
    for (const host of widgetHosts) {
      try {
        current = JSON.parse(run(host, startupQuery, { encoding: 'utf8', windowsHide: true })).command;
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' || host === widgetHosts.at(-1)) throw error;
      }
    }
  } catch {
    throw new Error('WIDGET_STARTUP_READ_FAILED');
  }
  if (current !== null && !ownsStartup(current, exe, ws)) throw new Error('WIDGET_STARTUP_SCOPE_CONFLICT');
  if (!enable && current === null) return { ok: true, enabled: false };
  let args = ['delete', RUN_KEY, '/v', RUN_NAME, '/f'];
  const result = { ok: true, enabled: enable };
  if (enable) {
    const cli = cliEntry ? resolve(cliEntry) : resolveInstalledCliEntry(dirname(exe), CLI_ENTRY);
    if (!fileExists(exe)) throw new Error('DESKTOP_WIDGET_EXE_MISSING');
    if (!fileExists(cli)) throw new Error('DESKTOP_WIDGET_CLI_MISSING');
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('INVALID_WIDGET_STARTUP_SETTING');
    result.command = `"${exe}" --port ${port} --workspace "${ws}" --cli-entry "${cli}" --node-exe "${process.execPath}"`;
    args = ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', result.command, '/f'];
  }
  try {
    run('reg.exe', args, { stdio: 'pipe', windowsHide: true });
  } catch {
    throw new Error('WIDGET_STARTUP_WRITE_FAILED');
  }
  return result;
}

export async function isWindowsStartupEnabled(workspace, query = execFileAsync) {
  if (process.platform !== 'win32' || !workspace) return false;
  for (const host of widgetHosts) {
    try {
      const { stdout } = await query(host, startupQuery, { encoding: 'utf8', windowsHide: true });
      return ownsStartup(JSON.parse(stdout).command, join(getDefaultWidgetAppDir(), 'DaylineWidget.exe'), workspace);
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('WIDGET_STARTUP_READ_FAILED');
    }
  }
  throw new Error('WIDGET_STARTUP_READ_FAILED');
}

export function refreshWindowsIconCache() {
  if (process.platform !== 'win32') return { ok: false, reason: 'not_windows' };
  const ie4 = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'ie4uinit.exe');
  if (!existsSync(ie4)) return { ok: false, reason: 'ie4uinit_missing' };
  try {
    execFileSync(ie4, ['-show'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

export function installDesktopWidgetShortcuts({
  exePath = '',
  iconPath = '',
  workspace = '',
  port = 18791,
  cliEntry = '',
  shortcutsDir = '',
  rootDir = CVA_DAYLINE_ROOT,
  refreshIconCache = true,
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('WINDOWS_HOST_REQUIRED_FOR_SHORTCUTS');
  }
  const cleanExe = resolve(String(exePath || join(getDefaultWidgetAppDir(), 'DaylineWidget.exe')));
  if (!existsSync(cleanExe)) {
    throw new Error('DESKTOP_WIDGET_EXE_MISSING');
  }
  const siblingIco = join(dirname(cleanExe), 'dayline-widget.ico');
  const resolvedIcon = iconPath && existsSync(resolve(String(iconPath)))
    ? `${resolve(String(iconPath))},0`
    : (existsSync(siblingIco) ? `${siblingIco},0` : `${cleanExe},0`);

  const cleanCli = cliEntry
    ? resolve(String(cliEntry))
    : resolveInstalledCliEntry(dirname(cleanExe), CLI_ENTRY);
  const cleanWs = workspace ? resolve(String(workspace)).replace(/\\+$/, '') : '';
  const portNum = Number(port) || 18791;
  const scopedLink = `Dayline 달력 - ${basename(cleanWs).slice(0, 26)} (${widgetWorkspaceId(cleanWs || cleanExe).slice(0, 8)}).lnk`;
  const shortcutScript = resolveDesktopWidgetShortcutScript(rootDir, dirname(cleanExe));
  const scriptArgs = [
    '-NoProfile',
    '-File', shortcutScript,
    '-ExePath', cleanExe,
    '-Port', String(portNum),
    ...(cleanWs ? ['-Workspace', cleanWs] : []),
    ...(cleanCli ? ['-CliEntry', cleanCli] : []),
    '-NodeExe', process.execPath,
    '-WorkingDir', dirname(cleanExe),
    '-IconLocation', resolvedIcon,
    '-ScopedLinkName', scopedLink,
    ...(shortcutsDir ? ['-ShortcutsDir', resolve(String(shortcutsDir))] : []),
  ];

  let stdout = '';
  let executed = false;
  for (const shell of widgetHosts) {
    try {
      stdout = execFileSync(shell, scriptArgs, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      executed = true;
      break;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  if (!executed) {
    throw new Error('POWERSHELL_NOT_FOUND');
  }
  if (refreshIconCache) refreshWindowsIconCache();
  const last = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '{}';
  try {
    return JSON.parse(last);
  } catch {
    const targets = shortcutsDir ? [join(resolve(String(shortcutsDir)), 'Dayline 달력.lnk')] : [];
    return { ok: true, shortcuts: targets, iconLocation: resolvedIcon, exePath: cleanExe, raw: stdout };
  }
}

export async function probeWidgetDesktop(exePath) {
  try {
    const { stdout } = await execFileAsync(exePath, ['--probe-desktop'], {
      encoding: 'utf8',
      timeout: 6000,
      windowsHide: true,
    });
    const last = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '{}';
    return JSON.parse(last);
  } catch {
    return { ok: false, desktop: '', isInteractiveDefault: false };
  }
}

export async function isWidgetWorkspaceServer(port, workspaceDir) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(800), redirect: 'error',
    });
    return response.ok && (await response.json()).workspaceId === widgetWorkspaceId(workspaceDir);
  } catch {
    return false;
  }
}

// A persistent widget may choose a free port or activate a different process.
// Close only this launch's pipe after its first response, never the widget.
export async function readWidgetReady(child, workspaceDir, timeoutMs = 30_000) {
  const line = await new Promise((resolveLine, reject) => {
    let text = '';
    let done = false;
    const timer = setTimeout(() => finish(''), timeoutMs);
    function finish(value, error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.destroy();
      if (error) reject(error);
      else resolveLine(value);
    }
    child.once('error', error => finish('', error));
    child.stdout.once('error', () => finish(''));
    child.stdout.once('close', () => finish(''));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      text += chunk;
      if (text.length > 1024) finish('');
      else if (text.includes('\n')) finish(text.split('\n', 1)[0]);
    });
  });
  let receipt;
  try { receipt = JSON.parse(line); } catch { return null; }
  if (receipt?.ok !== true || receipt.workspaceId !== widgetWorkspaceId(workspaceDir)) return null;
  const { port, pid } = receipt;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(pid) || pid < 1 ||
      !await isWidgetWorkspaceServer(port, workspaceDir)) return null;
  return { pid, widgetUrl: `http://127.0.0.1:${port}/?widget=1` };
}

export async function runDesktopWidgetCli(workspaceDir, flags = {}, { rootDir = CVA_DAYLINE_ROOT } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('WINDOWS_HOST_REQUIRED_FOR_DESKTOP_WIDGET');
  }
  // Removing a stale login entry must also work after uninstalling the widget.
  if (flags.startup === 'disable' && flags['no-launch'] && !flags.build && !flags['install-shortcuts'] && !flags['package-zip']) {
    const exePath = flags.exe || join(flags.out || getDefaultWidgetAppDir(), 'DaylineWidget.exe');
    const startup = configureWindowsStartup({ enable: false, workspace: workspaceDir, exePath });
    return { ok: true, launched: false, startup, exePath: resolve(exePath) };
  }
  const engine = await loadSharedEngine(rootDir);
  if (!engine) throw new Error('ENGINE_UNAVAILABLE');

  const port = flags.port !== undefined ? Number(flags.port) : 18791;
  const outDir = flags.out ? resolve(String(flags.out)) : getDefaultWidgetAppDir();
  const exeCandidate = flags.exe ? resolve(String(flags.exe)) : join(outDir, 'DaylineWidget.exe');

  let runtimeSync = null;
  if (!flags.exe && !flags['skip-runtime-sync']) {
    runtimeSync = await syncInstalledRuntime({ rootDir, appDir: dirname(exeCandidate) });
  }

  let buildResult = null;
  if (flags.build || !existsSync(exeCandidate) || flags['package-zip']) {
    buildResult = buildDesktopWidget({
      outDir: dirname(exeCandidate),
      packageZip: flags['package-zip'] ? String(flags['package-zip']) : '',
      selfContained: !Boolean(flags['framework-dependent']),
      frameworkDependent: Boolean(flags['framework-dependent']),
      rootDir,
    });
  }
  const exePath = buildResult?.exePath || exeCandidate;
  const resolvedCliEntry = flags['cli-entry']
    ? resolve(String(flags['cli-entry']))
    : resolveInstalledCliEntry(dirname(exePath), CLI_ENTRY);

  let shortcutResult = null;
  const selfTest = Boolean(flags['self-test']);
  const captureScreenshot = flags['capture-screenshot'] ? resolve(String(flags['capture-screenshot'])) : '';
  const desktopComposite = flags['desktop-composite'] ? resolve(String(flags['desktop-composite'])) : '';
  const shouldInstallShortcuts = Boolean(flags['install-shortcuts'])
    || (!selfTest && !captureScreenshot && !flags['no-shortcuts'] && process.env.DAYLINE_SKIP_SHORTCUTS !== '1' && !flags['no-launch']);
  if (shouldInstallShortcuts && existsSync(exePath)) {
    shortcutResult = installDesktopWidgetShortcuts({
      exePath,
      workspace: workspaceDir,
      port,
      cliEntry: resolvedCliEntry,
      shortcutsDir: flags['shortcuts-dir'] ? String(flags['shortcuts-dir']) : '',
    });
  }

  let startupRes = null;
  if (flags.startup === 'enable' || flags.startup === 'disable') {
    startupRes = configureWindowsStartup({
      enable: flags.startup === 'enable',
      exePath,
      workspace: workspaceDir,
      cliEntry: resolvedCliEntry,
      port,
    });
  }

  if (flags['no-launch']) {
    return {
      ok: true,
      build: buildResult,
      runtimeSync,
      shortcuts: shortcutResult,
      startup: startupRes,
      exePath,
      cliEntry: resolvedCliEntry,
      launched: false,
    };
  }

  let tempServer = null;
  let activePort = port;
  if (selfTest || captureScreenshot) {
    if (!await isWidgetWorkspaceServer(activePort, workspaceDir)) {
      await mkdir(workspaceDir, { recursive: true });
      const store = await openDaylineStore(workspaceDir, { rootDir });
      store.close();
      tempServer = await startDaylineServer({ workspace: workspaceDir, port: 0, rootDir, liveFetch: fetch });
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
      '--cli-entry', resolvedCliEntry,
      '--node-exe', process.execPath,
    ];
    if (flags.opacity !== undefined) launchArgs.push('--opacity', String(flags.opacity));
    if (flags['click-through']) launchArgs.push('--click-through', 'true');
    if (flags['pin-desktop'] !== undefined) {
      const pinVal = (flags['pin-desktop'] === true || String(flags['pin-desktop']) === 'true') ? 'true' : 'false';
      launchArgs.push('--pin-desktop', pinVal);
    }

    if (captureScreenshot) {
      launchArgs.push('--capture-screenshot', captureScreenshot);
      if (desktopComposite) launchArgs.push('--desktop-composite', desktopComposite);
      if (flags['shortcut-path']) launchArgs.push('--shortcut-path', resolve(String(flags['shortcut-path'])));
      const { stdout: out } = await execFileAsync(exePath, launchArgs, {
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: false,
      });
      const parsed = JSON.parse(String(out || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '{}');
      return {
        ok: Boolean(parsed.ok),
        build: buildResult,
        shortcuts: shortcutResult,
        capture: parsed,
        exePath,
      };
    }

    if (selfTest) {
      launchArgs.push('--self-test');
      const { stdout: out } = await execFileAsync(exePath, launchArgs, {
        encoding: 'utf8',
        timeout: 25_000,
        windowsHide: false,
      });
      const parsed = JSON.parse(String(out || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '{}');
      return { ok: Boolean(parsed.ok), build: buildResult, shortcuts: shortcutResult, selfTest: parsed, exePath };
    }

    // Before spawning a persistent detached widget, ensure we are running on the interactive WinSta0\Default desktop
    // so sandboxed/headless shells cannot create an invisible ghost lock that blocks Desktop shortcuts.
    let reportsReady = true;
    if (!flags['force-launch']) {
      const deskProbe = await probeWidgetDesktop(exePath);
      reportsReady = deskProbe.reportsReady === true;
      if (!deskProbe.isInteractiveDefault) {
        return {
          ok: true,
          launched: false,
          launchDeferredReason: 'non_default_desktop',
          desktop: deskProbe.desktop || '',
          exePath,
          cliEntry: resolvedCliEntry,
          shortcuts: shortcutResult,
          build: buildResult,
        };
      }
    }

    const child = spawn(exePath, [...launchArgs, '--report-ready'], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: false,
    });
    child.unref();
    const ready = await readWidgetReady(child, workspaceDir, reportsReady ? 30_000 : 500);
    return {
      ok: Boolean(ready),
      launched: Boolean(ready),
      ...(ready || { pid: null, widgetUrl: null, error: 'WIDGET_READY_UNCONFIRMED' }),
      exePath,
      cliEntry: resolvedCliEntry,
      shortcuts: shortcutResult,
      build: buildResult,
    };
  } finally {
    if (tempServer) {
      await tempServer.close().catch(() => {});
    }
  }
}
