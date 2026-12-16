// Keep the browser driver and Chromium inside this channel's private tools directory.
// playwright-core has no runtime dependencies. Pin the actual npm artifact as well as the version.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const version = '1.66.0';
const integrity = 'sha512-VjAtmvoI0E5oNYeas7l4sVNybr2Q0fW67YLQGdXQgYvG4YV2DivtSDRaKnVuJuRYhqE6lBs/Mbq7B0FELupSjA==';

export async function prepareBrowserTools(toolsDir, exec = run, {installedOnly = false} = {}) {
  const root = join(toolsDir, 'browser-' + version);
  const driver = join('node_modules', 'playwright-core');
  const entry = join(root, driver, 'index.mjs');
  if (!existsSync(entry)) {
    if (installedOnly) return null;
    await mkdir(toolsDir, { recursive: true });
    const cwd = await mkdtemp(join(toolsDir, 'browser-setup-'));
    const manifest = { private: true, dependencies: { 'playwright-core': version } };
    const lock = { lockfileVersion: 3, packages: {
      '': manifest,
      'node_modules/playwright-core': {
        version, integrity, resolved: 'https://registry.npmjs.org/playwright-core/-/playwright-core-' + version + '.tgz',
      },
    } };
    await writeFile(join(cwd, 'package.json'), JSON.stringify(manifest));
    await writeFile(join(cwd, 'package-lock.json'), JSON.stringify(lock));
    const npm = ['node_modules', '../lib/node_modules'].map(folder =>
      join(dirname(process.execPath), folder, 'npm', 'bin', 'npm-cli.js')).find(file => existsSync(file));
    const args = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier',
      '--fetch-retries=1', '--registry=https://registry.npmjs.org/', '--cache', join(toolsDir, 'npm-cache')];
    if (npm) {
      await exec(process.execPath, [npm, ...args], {
        cwd, windowsHide: true, timeout: 90_000,
      });
    } else if (process.platform === 'win32' && exec === run) {
      const siblingNpmCmd = join(dirname(process.execPath), 'npm.cmd');
      const npmBin = existsSync(siblingNpmCmd) ? siblingNpmCmd : 'npm.cmd';
      const quoteCmd = v => (/[\s"&|<>^()]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
      const cmdLine = `"${[quoteCmd(npmBin), ...args.map(quoteCmd)].join(' ')}"`;
      await exec(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
        cwd, windowsHide: true, windowsVerbatimArguments: true, timeout: 90_000,
      });
    } else {
      await exec(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
        cwd, windowsHide: true, timeout: 90_000,
      });
    }
    if (!existsSync(join(cwd, driver, 'index.mjs'))) throw new Error('DAYLINE_BROWSER_DRIVER_MISSING');
    try { await rename(cwd, root); }
    catch (err) { if (!existsSync(entry)) throw err; } // Another recap finished first.
  }
  return { entry, cli: join(root, driver, 'cli.js'), browsers: join(root, 'chromium') };
}

export async function launchRecapBrowser(toolsDir, {installedOnly = false} = {}) {
  const tools = await prepareBrowserTools(toolsDir, run, {installedOnly});
  if (!tools) return null;
  const { entry, cli, browsers } = tools;
  // Playwright reads the registry at import. Reuse the CSV reader's private
  // browser without changing the environment of the long-lived recap process.
  const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsers;
  let chromium;
  try { ({ chromium } = await import(pathToFileURL(entry).href)); }
  finally {
    if (previous === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previous;
  }
  const options = { chromiumSandbox: true, timeout: 12_000 };
  // Do not use a persistent browser context or install system packages.
  for (const channel of ['chrome', 'msedge']) {
    try { return await chromium.launch({ ...options, channel }); }
    catch { /* Try the next installed browser before fetching Chromium. */ }
  }
  if (installedOnly && !existsSync(browsers)) return null;
  try { return await chromium.launch(options); }
  catch {
    if (installedOnly) return null;
    await run(process.execPath, [cli, 'install', '--only-shell', 'chromium'], {
      windowsHide: true, timeout: 180_000, env: {...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers},
    });
    return chromium.launch(options);
  }
}

export async function browserHistory(browser, channelId) {
  const url = 'https://chhez.org/channel/chzzk/' + channelId + '?tab=history';
  const page = await browser.newPage({ acceptDownloads: true, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  page.setDefaultTimeout(8000);
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
  if (response?.status() === 429) return { status: 'limited' };
  if (response?.status() === 404) return { status: 'no_channel_data' };
  if (!response?.ok() || response.status() !== 200 || response.request().redirectedFrom() || page.url() !== url ||
      !response.headers()['content-type']?.includes('text/html') ||
      response.headers()['cf-mitigated'] || /security checkpoint/i.test(await page.title())) return { status: 'unavailable' };
  const body = await response.body();
  if (!body.length || body.length > 4_000_000) return { status: 'unavailable' };
  const result = { status: 'ok', html: body.toString('utf8') };
  try {
    await page.getByRole('tab', { name: '방송기록', selected: true }).waitFor();
    await page.getByText(channelId, { exact: true }).first().waitFor();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'CSV 다운로드', exact: true }).click(),
    ]);
    const file = await download.path();
    if (file && page.url() === url && (await stat(file)).size <= 2_000_000) {
      result.csv = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    }
  } catch { /* The public history remains usable. The caller reports a missing CSV. */ }
  return result;
}

async function main(channelId, toolsDir) {
  if (!/^[a-f0-9]{32}$/i.test(channelId) || !toolsDir) return { status: 'unavailable' };
  const browser = await launchRecapBrowser(toolsDir).catch(() => null);
  if (!browser) return { status: 'no_browser' };
  try { return await browserHistory(browser, channelId); }
  finally { await browser.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await main(process.argv[2], process.argv[3]).catch(() => ({ status: 'unavailable' }));
  process.stdout.write(JSON.stringify(result));
}
