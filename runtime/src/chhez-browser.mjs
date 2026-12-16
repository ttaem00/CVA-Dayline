import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const reader = fileURLToPath(new URL('./chhez_public.py', import.meta.url));

// Use the installed reader when available. A provider failure ends this collection.
export async function readChhezBrowser(channelId, toolsDir) {
  const page = await readInstalledBrowser(channelId);
  if (page || !toolsDir) return page;
  const driver = fileURLToPath(new URL('./recap-tools.mjs', import.meta.url));
  const { stdout } = await run(process.execPath, [driver, channelId, toolsDir], {
    timeout: 355000, maxBuffer: 10_000_000, windowsHide: true, encoding: 'utf8',
  });
  return checkResponse(JSON.parse(stdout));
}

async function readInstalledBrowser(channelId) {
  if (!/^[a-f0-9]{32}$/i.test(channelId)) throw new Error('INVALID_HISTORY_TARGET');
  const configured = process.env.DAYLINE_PYTHON;
  const python = configured && isAbsolute(configured) ? configured : process.platform === 'win32' ? 'python.exe' : 'python3';
  let result;
  try {
    const { stdout } = await run(python, ['-I', reader, channelId], {
      timeout: 48000, maxBuffer: 10_000_000, windowsHide: true, encoding: 'utf8',
    });
    result = JSON.parse(stdout);
  } catch {
    return null;
  }
  return checkResponse(result);
}

function checkResponse(result) {
  if (result.status === 'no_browser') return null;
  if (result.status === 'limited') throw new Error('PUBLIC_HISTORY_RATE_LIMITED');
  if (result.status === 'no_channel_data') throw new Error('PUBLIC_HISTORY_MISSING');
  if (result.status !== 'ok' || !result.html) throw new Error('PUBLIC_HISTORY_UNAVAILABLE');
  return { html: result.html, csv: result.csv || '' };
}

