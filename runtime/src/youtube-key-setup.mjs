import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants, createWriteStream, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { openDaylineStore, readEnvLocalFile, resolveWorkspacePaths } from './store.mjs';

const execFile = promisify(nodeExecFile);

export const YOUTUBE_CONSOLE_LIBRARY_URL = 'https://console.cloud.google.com/apis/library/youtube.googleapis.com';
export const YOUTUBE_CONSOLE_CREDENTIALS_URL = 'https://console.cloud.google.com/apis/credentials';
export const GCP_TERMS_URL = 'https://console.cloud.google.com/';

const REQUIRED_WORKSPACE_GITIGNORE = [
  '.env*',
  '.tools/',
  'state/',
  '*.sqlite',
  '*.sqlite-*',
  '*.db',
  '.cva-dayline-export-staging*',
  'node_modules/',
];

export function maskApiKey(apiKey = '') {
  const raw = String(apiKey || '').trim();
  if (!raw) return '';
  if (raw.length <= 10) return '•••••';
  return `${raw.slice(0, 4)}•••••${raw.slice(-4)}`;
}

export function redactSecrets(text = '', extraSecrets = []) {
  let out = String(text || '');
  out = out.replace(/AIza[0-9A-Za-z_-]{16,}/g, '<REDACTED_API_KEY>');
  out = out.replace(/([?&]key=)[^&\s"']+/gi, '$1<REDACTED_API_KEY>');
  out = out.replace(/(YOUTUBE_API_KEY\s*=\s*)[^\s\r\n"']+/gi, '$1<REDACTED_API_KEY>');
  for (const secret of extraSecrets) {
    const token = String(secret || '').trim();
    if (token.length >= 8) {
      out = out.split(token).join('<REDACTED_API_KEY>');
    }
  }
  return out;
}

export async function readYoutubeApiKeyFile(filePath = '') {
  const rawPath = String(filePath || '').trim();
  if (!rawPath) return '';
  const absPath = resolve(rawPath);
  let handle = null;
  try {
    const before = await lstat(absPath);
    if (!before.isFile() || before.isSymbolicLink() || before.size < 16 || before.size > 256 || await realpath(absPath) !== absPath) {
      return '';
    }
    handle = await open(absPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      return '';
    }
    const buf = Buffer.alloc(257);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead !== before.size || bytesRead > 256) return '';
    return buf.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  } finally {
    if (handle) await handle.close();
  }
}

export async function ensureWorkspaceGitignore(workspaceDir) {
  const paths = resolveWorkspacePaths(workspaceDir);
  await mkdir(paths.root, { recursive: true });
  const gitignorePath = join(paths.root, '.gitignore');
  const existing = existsSync(gitignorePath) ? await readFile(gitignorePath, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];
  const present = new Set(lines.map((line) => line.trim()));
  let changed = !existsSync(gitignorePath);
  for (const rule of REQUIRED_WORKSPACE_GITIGNORE) {
    if (!present.has(rule)) {
      lines.push(rule);
      present.add(rule);
      changed = true;
    }
  }
  if (changed) {
    const cleaned = lines.filter((line, idx, arr) => idx < arr.length - 1 || line !== '');
    await writeFile(gitignorePath, `${cleaned.join('\n')}\n`, 'utf8');
  }
  return { path: gitignorePath, changed };
}

function serializeEnvValue(val = '') {
  const raw = String(val ?? '');
  if (!raw) return '';
  if (/[\s#"'`]/.test(raw)) {
    return JSON.stringify(raw);
  }
  return raw;
}

export async function writeWorkspaceEnvLocal(workspaceDir, updates = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  await mkdir(paths.root, { recursive: true });
  const current = await readEnvLocalFile(paths.envLocalPath);
  const merged = {
    DAYLINE_PROVIDER: 'rss_public',
    DAYLINE_YTDLP_SLOW_ENRICH: '0',
    YOUTUBE_API_KEY: '',
    CVA_LOKI_REPORTS_DIR: '',
    ...current,
    ...updates,
  };
  const orderedKeys = [
    'DAYLINE_PROVIDER',
    'DAYLINE_YTDLP_SLOW_ENRICH',
    'YOUTUBE_API_KEY',
    'CVA_LOKI_REPORTS_DIR',
    ...Object.keys(merged).filter(
      (key) => !['DAYLINE_PROVIDER', 'DAYLINE_YTDLP_SLOW_ENRICH', 'YOUTUBE_API_KEY', 'CVA_LOKI_REPORTS_DIR'].includes(key),
    ),
  ];
  const lines = [
    '# Local CVA-Dayline configuration (stored outside web root)',
    ...orderedKeys.map((key) => `${key}=${serializeEnvValue(merged[key] ?? '')}`),
  ];
  await writeFile(paths.envLocalPath, `${lines.join('\n')}\n`, 'utf8');
  try {
    await chmod(paths.envLocalPath, 0o600);
  } catch {
    // Windows ACLs may ignore POSIX chmod; best-effort only.
  }
  await ensureWorkspaceGitignore(paths.root);
  return { envLocalPath: paths.envLocalPath };
}

export async function verifyYoutubeApiKey(apiKey, { fetchFn = fetch, maxAttempts = 1, retryDelayMs = 2000 } = {}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    return { ok: false, status: 400, reason: 'YOUTUBE_API_KEY_REQUIRED', message: 'API key is empty' };
  }
  const url = new URL('https://www.googleapis.com/youtube/v3/channels');
  url.searchParams.set('part', 'id');
  url.searchParams.set('id', 'UC_x5XG1OV2P6uZZ5FSM9Ttw');
  url.searchParams.set('key', cleanKey);
  const attempts = Math.max(1, Number(maxAttempts || 1));
  let lastResult = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetchFn(url.toString(), {
        headers: { Accept: 'application/json', 'User-Agent': 'CVA-Dayline/1.0' },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        return { ok: true, status: res.status, reason: 'verified', message: 'YouTube Data API v3 key verified', attempts: attempt };
      }
      const text = await res.text().catch(() => '');
      let reason = `HTTP_${res.status}`;
      try {
        const parsed = JSON.parse(text);
        reason = String(parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || reason);
      } catch {
        // Non-JSON response body.
      }
      lastResult = {
        ok: false,
        status: res.status,
        reason,
        attempts: attempt,
        message: redactSecrets(`YouTube API verification failed (${res.status}: ${reason})`, [cleanKey]),
      };
      const isPropagating = (res.status === 400 || res.status === 403 || res.status === 429 || res.status >= 500)
        && /keyInvalid|API_KEY_INVALID|accessNotConfigured|serviceDisabled|forbidden|rateLimit|backendError|HTTP_5/i.test(reason);
      if (attempt < attempts && isPropagating) {
        await new Promise((r) => setTimeout(r, Math.max(0, Number(retryDelayMs || 0))));
        continue;
      }
      return lastResult;
    } catch (error) {
      lastResult = {
        ok: false,
        status: 0,
        reason: 'NETWORK_ERROR',
        attempts: attempt,
        message: redactSecrets(error?.message || String(error), [cleanKey]),
      };
      if (attempt < attempts) {
        await new Promise((r) => setTimeout(r, Math.max(0, Number(retryDelayMs || 0))));
        continue;
      }
      return lastResult;
    }
  }
  return lastResult || { ok: false, status: 0, reason: 'NETWORK_ERROR', message: 'API key verification failed' };
}

export async function persistYoutubeApiKeyToWorkspace(
  workspaceDir,
  apiKey,
  { rootDir, fetchFn = fetch, verifyFn = null, skipVerify = false, verifyMaxAttempts = 1, verifyRetryDelayMs = 2000 } = {},
) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('YOUTUBE_API_KEY_REQUIRED');
  }
  if (/[\r\n]/.test(cleanKey) || cleanKey.length < 16) {
    throw new Error('YOUTUBE_API_KEY_FORMAT_INVALID');
  }

  let verified = !skipVerify;
  if (!skipVerify) {
    const check = verifyFn
      ? await verifyFn(cleanKey)
      : await verifyYoutubeApiKey(cleanKey, { fetchFn, maxAttempts: verifyMaxAttempts, retryDelayMs: verifyRetryDelayMs });
    if (!check?.ok) {
      throw new Error(redactSecrets(`YOUTUBE_API_KEY_VERIFY_FAILED:${check?.reason || 'unknown'}:${check?.message || ''}`, [cleanKey]));
    }
    verified = true;
  }

  const paths = resolveWorkspacePaths(workspaceDir);
  await writeWorkspaceEnvLocal(paths.root, {
    DAYLINE_PROVIDER: 'youtube_api',
    DAYLINE_YTDLP_SLOW_ENRICH: '0',
    YOUTUBE_API_KEY: cleanKey,
  });

  if (existsSync(paths.configPath)) {
    try {
      const rawCfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
      rawCfg.collector = {
        ...(rawCfg.collector || {}),
        provider: 'youtube_api',
        ytdlpSlowEnrich: false,
      };
      await writeFile(paths.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
    } catch {
      // Preserve partial workspace setup if config has not been initialized yet.
    }
  }

  if (existsSync(paths.dbPath)) {
    const store = await openDaylineStore(paths.root, { rootDir });
    try {
      await store.saveDaemonState({
        provider: 'youtube_api',
        ytdlp_slow_enrich: false,
        quota_backoff_until_ms: 0,
        last_error: '',
      });
    } finally {
      store.close();
    }
  }

  return {
    ok: true,
    workspace: paths.root,
    envLocalPath: paths.envLocalPath,
    provider: 'youtube_api',
    ytdlpSlowEnrich: false,
    keyMasked: maskApiKey(cleanKey),
    verified,
  };
}

export async function openBrowserUrl(url, { platform = process.platform, execFn = execFile } = {}) {
  const safeUrl = String(url || '').trim();
  if (!/^https:\/\/(?:console\.cloud\.google\.com|accounts\.google\.com)\//i.test(safeUrl)) {
    throw new Error(`UNSAFE_BROWSER_URL:${safeUrl}`);
  }
  if (platform === 'win32') {
    await execFn('cmd.exe', ['/c', 'start', '', safeUrl], { windowsHide: true });
    return true;
  }
  if (platform === 'darwin') {
    await execFn('open', [safeUrl]);
    return true;
  }
  await execFn('xdg-open', [safeUrl]);
  return true;
}

export async function readMaskedApiKeyFromStdin({
  stdin = process.stdin,
  stderr = process.stderr,
  prompt = 'YouTube Data API v3 Key (입력 시 마스킹 처리, 저장 위치 .env.local): ',
} = {}) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    const chunks = [];
    for await (const chunk of stdin) {
      chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    }
    return chunks.join('').split(/\r?\n/)[0]?.trim() || '';
  }

  return new Promise((resolveKey, rejectKey) => {
    const wasRaw = Boolean(stdin.isRaw);
    let buffer = '';
    stderr.write(prompt);
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener('data', onData);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // Ignore raw mode restore errors.
      }
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === '\u0003') {
          stderr.write('\n');
          cleanup();
          rejectKey(new Error('PROMPT_CANCELLED'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          stderr.write('\n');
          cleanup();
          resolveKey(buffer.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            stderr.write('\b \b');
          }
          continue;
        }
        buffer += ch;
        stderr.write('*');
      }
    };

    stdin.on('data', onData);
  });
}

export const GCLOUD_COMPONENTS_MANIFEST_URL = 'https://dl.google.com/dl/cloudsdk/channels/rapid/components-2.json';
const GCLOUD_DOWNLOAD_BASE = 'https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/';

export function buildPortableGcloudDownloadPlan({
  version = '',
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const cleanVer = /^\d+\.\d+\.\d+$/.test(String(version || '').trim()) ? String(version).trim() : '';
  const archTag = arch === 'arm64' ? 'arm' : 'x86_64';
  if (platform === 'win32') {
    const primary = cleanVer
      ? `google-cloud-sdk-${cleanVer}-windows-x86_64-bundled-python.zip`
      : 'google-cloud-cli-windows-x86_64-bundled-python.zip';
    const fallback = 'google-cloud-cli-windows-x86_64-bundled-python.zip';
    return {
      platform,
      arch: 'x86_64',
      archiveType: 'zip',
      url: `${GCLOUD_DOWNLOAD_BASE}${primary}`,
      fallbackUrl: primary === fallback ? '' : `${GCLOUD_DOWNLOAD_BASE}${fallback}`,
      version: cleanVer || 'latest',
    };
  }
  if (platform === 'darwin' || platform === 'linux') {
    const primary = cleanVer
      ? `google-cloud-cli-${cleanVer}-${platform}-${archTag}.tar.gz`
      : `google-cloud-cli-${platform}-${archTag}.tar.gz`;
    const fallback = `google-cloud-cli-${platform}-${archTag}.tar.gz`;
    return {
      platform,
      arch: archTag,
      archiveType: 'tar.gz',
      url: `${GCLOUD_DOWNLOAD_BASE}${primary}`,
      fallbackUrl: primary === fallback ? '' : `${GCLOUD_DOWNLOAD_BASE}${fallback}`,
      version: cleanVer || 'latest',
    };
  }
  return null;
}

function portableGcloudCandidateRoots(workspaceDir = '') {
  const out = [];
  if (workspaceDir) {
    const absWs = resolve(String(workspaceDir));
    out.push(join(absWs, '.tools', 'google-cloud-sdk'));
    out.push(join(dirname(absWs), '.dayline-tools', 'google-cloud-sdk'));
  }
  return out;
}

export function resolveGcloudCommand(workspaceDir = '', { platform = process.platform } = {}) {
  const candidates = [...portableGcloudCandidateRoots(workspaceDir)];
  if (process.env.CLOUDSDK_ROOT_DIR) candidates.push(process.env.CLOUDSDK_ROOT_DIR);

  if (platform === 'win32') {
    for (const part of String(process.env.PATH || '').split(';')) {
      const clean = part.trim().replace(/^"|"$/g, '');
      if (!clean) continue;
      if (/google-cloud-sdk[\\/]bin$/i.test(clean)) candidates.push(resolve(clean, '..'));
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'Google', 'Cloud SDK', 'google-cloud-sdk'));
    }
    if (process.env['ProgramFiles(x86)']) {
      candidates.push(join(process.env['ProgramFiles(x86)'], 'Google', 'Cloud SDK', 'google-cloud-sdk'));
    }
    if (process.env.ProgramFiles) {
      candidates.push(join(process.env.ProgramFiles, 'Google', 'Cloud SDK', 'google-cloud-sdk'));
    }
    for (const root of candidates) {
      if (!root) continue;
      const bundledPy = join(root, 'platform', 'bundledpython', 'python.exe');
      const gcloudPy = join(root, 'lib', 'gcloud.py');
      if (existsSync(bundledPy) && existsSync(gcloudPy)) {
        return {
          bin: bundledPy,
          prefixArgs: [gcloudPy],
          env: { ...process.env, CLOUDSDK_PYTHON: bundledPy },
          direct: true,
          sdkRoot: root,
          portable: portableGcloudCandidateRoots(workspaceDir).includes(root),
        };
      }
      const cmdPath = join(root, 'bin', 'gcloud.cmd');
      if (existsSync(cmdPath)) {
        return {
          bin: cmdPath,
          prefixArgs: [],
          env: process.env,
          direct: false,
          sdkRoot: root,
          portable: portableGcloudCandidateRoots(workspaceDir).includes(root),
        };
      }
    }
    return { bin: 'gcloud.cmd', prefixArgs: [], env: process.env, direct: false, sdkRoot: '', portable: false };
  }

  for (const part of String(process.env.PATH || '').split(':')) {
    const clean = part.trim();
    if (!clean) continue;
    if (/google-cloud-sdk\/bin$/i.test(clean)) candidates.push(resolve(clean, '..'));
  }
  candidates.push('/opt/homebrew/share/google-cloud-sdk', '/usr/local/share/google-cloud-sdk', '/usr/lib/google-cloud-sdk');
  for (const root of candidates) {
    if (!root) continue;
    const binPath = join(root, 'bin', 'gcloud');
    if (existsSync(binPath)) {
      return {
        bin: binPath,
        prefixArgs: [],
        env: process.env,
        direct: true,
        sdkRoot: root,
        portable: portableGcloudCandidateRoots(workspaceDir).includes(root),
      };
    }
  }
  return { bin: 'gcloud', prefixArgs: [], env: process.env, direct: true, sdkRoot: '', portable: false };
}

export async function ensurePortableGcloudSdk(
  workspaceDir,
  {
    fetchFn = fetch,
    execFn = execFile,
    platform = process.platform,
    arch = process.arch,
    allowDownload = true,
  } = {},
) {
  const existingSpec = resolveGcloudCommand(workspaceDir, { platform });
  if (existingSpec.sdkRoot) {
    return {
      ok: true,
      installed: true,
      downloaded: false,
      sdkRoot: existingSpec.sdkRoot,
      portable: existingSpec.portable,
      bin: existingSpec.bin,
    };
  }
  if (!allowDownload) {
    return {
      ok: false,
      installed: false,
      downloaded: false,
      reason: 'TOOL_DOWNLOAD_DISABLED',
      message: '도구 자동 다운로드가 비활성화되어 Google Cloud CLI를 설치하지 않았습니다.',
    };
  }
  let version = '';
  try {
    const mfRes = await fetchFn(GCLOUD_COMPONENTS_MANIFEST_URL, {
      headers: { Accept: 'application/json', 'User-Agent': 'CVA-Dayline/1.1' },
      signal: AbortSignal.timeout(15_000),
    });
    if (mfRes.ok) {
      const mfJson = await mfRes.json();
      if (typeof mfJson?.version === 'string' && /^\d+\.\d+\.\d+$/.test(mfJson.version.trim())) {
        version = mfJson.version.trim();
      }
    }
  } catch {
    // Fall back to unversioned official rapid archive URL.
  }
  const plan = buildPortableGcloudDownloadPlan({ version, platform, arch });
  if (!plan) {
    return {
      ok: false,
      installed: false,
      downloaded: false,
      reason: 'UNSUPPORTED_PLATFORM',
      message: `현재 OS/아키텍처(${platform}/${arch})용 휴대용 Google Cloud CLI 자동 설치를 지원하지 않습니다.`,
    };
  }
  const paths = resolveWorkspacePaths(workspaceDir);
  await mkdir(paths.toolsDir, { recursive: true });
  const archivePath = join(paths.toolsDir, `gcloud-sdk.${plan.archiveType}`);
  const extractParent = paths.toolsDir;
  const sdkRoot = join(paths.toolsDir, 'google-cloud-sdk');

  const urlsToTry = [plan.url, plan.fallbackUrl].filter(Boolean);
  let downloadedUrl = '';
  let lastErr = '';
  for (const url of urlsToTry) {
    try {
      const res = await fetchFn(url, {
        headers: { 'User-Agent': 'CVA-Dayline/1.1' },
        signal: AbortSignal.timeout(180_000),
      });
      if (!res.ok || !res.body) {
        lastErr = `HTTP_${res.status}`;
        continue;
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(archivePath));
      downloadedUrl = url;
      break;
    } catch (err) {
      lastErr = String(err?.message || 'DOWNLOAD_FAILED');
    }
  }
  if (!downloadedUrl) {
    await rm(archivePath, { force: true }).catch(() => {});
    return {
      ok: false,
      installed: false,
      downloaded: false,
      reason: 'GCLOUD_DOWNLOAD_FAILED',
      message: `Google Cloud CLI 다운로드 실패(${lastErr || 'UNKNOWN'}). API 키 직접 입력 또는 무로그인 자동 폴백으로 진행할 수 있습니다.`,
    };
  }

  try {
    await rm(sdkRoot, { recursive: true, force: true }).catch(() => {});
    if (plan.archiveType === 'zip') {
      const psBin = existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe') ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : 'powershell.exe';
      await execFn(psBin, [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractParent.replace(/'/g, "''")}' -Force`,
      ], { timeout: 240_000, windowsHide: true });
    } else {
      await execFn('tar', ['-xzf', archivePath, '-C', extractParent], { timeout: 240_000 });
    }
  } catch (err) {
    return {
      ok: false,
      installed: false,
      downloaded: false,
      reason: 'GCLOUD_EXTRACT_FAILED',
      message: `Google Cloud CLI 압축 해제 실패(${err?.message || 'EXTRACT_FAILED'}).`,
    };
  } finally {
    await rm(archivePath, { force: true }).catch(() => {});
  }

  const verifiedSpec = resolveGcloudCommand(workspaceDir, { platform });
  if (!verifiedSpec.sdkRoot) {
    return {
      ok: false,
      installed: false,
      downloaded: false,
      reason: 'GCLOUD_BINARY_MISSING',
      message: 'Google Cloud CLI 압축은 풀었지만 실행 파일을 찾지 못했습니다.',
    };
  }
  return {
    ok: true,
    installed: true,
    downloaded: true,
    version: plan.version,
    url: downloadedUrl,
    sdkRoot: verifiedSpec.sdkRoot,
    portable: true,
    bin: verifiedSpec.bin,
  };
}

export function maskEmailAccount(account = '') {
  const raw = String(account || '').trim();
  if (!raw) return '';
  const at = raw.indexOf('@');
  if (at <= 2) return '•••••' + (at >= 0 ? raw.slice(at) : '');
  return `${raw.slice(0, 2)}•••${raw.slice(at)}`;
}

export function computeAccountFingerprint(account = '') {
  const norm = String(account || '').trim().toLowerCase();
  if (!norm) return '';
  return createHash('sha256').update(`cva-dayline-gcp-account:v1:${norm}`).digest('hex');
}

function redactAccountEmail(text = '', rawAccount = '') {
  const out = String(text || '');
  const raw = String(rawAccount || '').trim();
  if (!raw || !out) return out;
  return out.split(raw).join(maskEmailAccount(raw));
}

function isKeyRestrictionCompatible(keyItem = {}) {
  const restrictions = keyItem?.restrictions || {};
  if (
    restrictions.browserKeyRestrictions
    || restrictions.androidKeyRestrictions
    || restrictions.iosKeyRestrictions
    || restrictions.serverKeyRestrictions
  ) {
    return false;
  }
  const targets = Array.isArray(restrictions.apiTargets) ? restrictions.apiTargets : [];
  if (targets.length > 0 && !targets.some((t) => t?.service === 'youtube.googleapis.com')) {
    return false;
  }
  return true;
}

async function runGcloud(args, { execFn = execFile, extraSecrets = [], workspaceDir = '' } = {}) {
  const isMock = execFn !== execFile;
  const bin = process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud';
  try {
    let stdout;
    let stderr;
    if (!isMock) {
      const cmdSpec = resolveGcloudCommand(workspaceDir);
      if (process.platform !== 'win32' || cmdSpec.direct) {
        ({ stdout, stderr } = await execFn(cmdSpec.bin, [...cmdSpec.prefixArgs, ...args], {
          timeout: 60_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          env: cmdSpec.env,
        }));
      } else {
        if (!args.every((a) => /^[\w./:=,@ -]+$/.test(String(a)))) {
          throw new Error('UNSAFE_GCLOUD_ARGS');
        }
        const quoteCmd = (v) => (/[\s"&|<>^()]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
        const cmdLine = `"${[quoteCmd(cmdSpec.bin), ...args.map(quoteCmd)].join(' ')}"`;
        ({ stdout, stderr } = await execFn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
          timeout: 60_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          windowsVerbatimArguments: true,
        }));
      }
    } else {
      ({ stdout, stderr } = await execFn(bin, args, {
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }));
    }
    return {
      ok: true,
      stdout: String(stdout || ''),
      stderr: String(stderr || ''),
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || '',
      message: redactSecrets(error?.stderr || error?.message || String(error), extraSecrets),
    };
  }
}

export async function checkGcloudStatus({ execFn = execFile, workspaceDir = '' } = {}) {
  const ver = await runGcloud(['--version'], { execFn, workspaceDir });
  if (!ver.ok) {
    return { installed: false, hasActiveAccount: false, activeAccountMasked: '' };
  }
  const auth = await runGcloud(
    ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'],
    { execFn, workspaceDir },
  );
  const rawAccount = String(auth.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
  return {
    installed: true,
    hasActiveAccount: Boolean(auth.ok && rawAccount),
    activeAccountMasked: maskEmailAccount(rawAccount),
    activeAccountFingerprint: computeAccountFingerprint(rawAccount),
  };
}

export function spawnGcloudBrowserLogin({ execFn = execFile, spawnFn = nodeSpawn, workspaceDir = '' } = {}) {
  const args = ['auth', 'login', '--launch-browser', '--quiet'];
  let child;
  if (execFn === execFile) {
    const cmdSpec = resolveGcloudCommand(workspaceDir);
    if (process.platform !== 'win32' || cmdSpec.direct) {
      child = spawnFn(cmdSpec.bin, [...cmdSpec.prefixArgs, ...args], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cmdSpec.env,
      });
    } else {
      child = spawnFn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdSpec.bin, ...args], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
  } else {
    child = spawnFn(process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d) => { if (stdout.length < 16384) stdout += String(d); });
  child.stderr?.on('data', (d) => { if (stderr.length < 16384) stderr += String(d); });
  const done = new Promise((resolveDone) => {
    child.once('error', (err) => {
      resolveDone({ ok: false, message: redactSecrets(err?.message || String(err)) });
    });
    child.once('close', (code) => {
      resolveDone({
        ok: code === 0,
        message: redactSecrets((stderr || stdout || (code === 0 ? 'OK' : `EXIT_${code}`)).trim()),
      });
    });
  });
  return { child, done };
}

export const GCP_CONSENT_ACTIONS = Object.freeze([
  'google_login',
  'select_existing_project',
  'create_new_project',
  'enable_youtube_api',
  'reuse_existing_key',
  'create_restricted_key',
  'force_create_restricted_key',
]);

const VALID_GCP_CONSENT_SET = new Set(GCP_CONSENT_ACTIONS);

function normalizeApprovedActions(rawActions) {
  if (!Array.isArray(rawActions)) return [];
  const out = [];
  for (const a of rawActions) {
    const clean = String(a || '').trim();
    if (VALID_GCP_CONSENT_SET.has(clean) && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

export async function readWorkspaceGcpConsent(workspaceDir) {
  if (!workspaceDir) return null;
  const paths = resolveWorkspacePaths(workspaceDir);
  const consentPath = join(paths.stateDir, 'gcp-consent.json');
  try {
    if (!existsSync(consentPath)) return null;
    const raw = JSON.parse(await readFile(consentPath, 'utf8'));
    if (raw?.schema !== 'cva-dayline.gcp-consent.v1') return null;
    const approvedActions = normalizeApprovedActions(raw.approvedActions);
    if (!approvedActions.length) return null;
    return {
      schema: 'cva-dayline.gcp-consent.v1',
      accountMasked: String(raw.accountMasked || ''),
      accountFingerprint: String(raw.accountFingerprint || ''),
      projectId: String(raw.projectId || ''),
      createNewProject: Boolean(raw.createNewProject),
      approvedActions,
      consentedAt: String(raw.consentedAt || ''),
    };
  } catch {
    return null;
  }
}

export async function writeWorkspaceGcpConsent(workspaceDir, record = {}) {
  if (!workspaceDir) return null;
  const paths = resolveWorkspacePaths(workspaceDir);
  await mkdir(paths.stateDir, { recursive: true });
  const consentPath = join(paths.stateDir, 'gcp-consent.json');
  const payload = {
    schema: 'cva-dayline.gcp-consent.v1',
    accountMasked: String(record.accountMasked || ''),
    accountFingerprint: String(record.accountFingerprint || ''),
    projectId: String(record.projectId || ''),
    createNewProject: Boolean(record.createNewProject),
    approvedActions: normalizeApprovedActions(record.approvedActions),
    consentedAt: String(record.consentedAt || new Date().toISOString()),
  };
  await writeFile(consentPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return payload;
}

export async function readWorkspaceGcpInspectPreview(workspaceDir) {
  if (!workspaceDir) return null;
  const paths = resolveWorkspacePaths(workspaceDir);
  const previewPath = join(paths.stateDir, 'gcp-inspect-preview.json');
  try {
    if (!existsSync(previewPath)) return null;
    const raw = JSON.parse(await readFile(previewPath, 'utf8'));
    if (raw?.schema !== 'cva-dayline.gcp-inspect-preview.v1') return null;
    const accountFingerprint = String(raw.accountFingerprint || '').trim();
    if (!accountFingerprint) return null;
    return {
      schema: 'cva-dayline.gcp-inspect-preview.v1',
      accountFingerprint,
      accountMasked: String(raw.accountMasked || ''),
      defaultProjectId: String(raw.defaultProjectId || ''),
      projectIds: Array.isArray(raw.projectIds) ? raw.projectIds.map((p) => String(p || '').trim()).filter(Boolean) : [],
      inspectedAt: String(raw.inspectedAt || ''),
    };
  } catch {
    return null;
  }
}

export async function writeWorkspaceGcpInspectPreview(workspaceDir, preview = {}) {
  if (!workspaceDir || !preview?.accountFingerprint) return null;
  const paths = resolveWorkspacePaths(workspaceDir);
  await mkdir(paths.stateDir, { recursive: true });
  const previewPath = join(paths.stateDir, 'gcp-inspect-preview.json');
  const payload = {
    schema: 'cva-dayline.gcp-inspect-preview.v1',
    accountFingerprint: String(preview.accountFingerprint || '').trim(),
    accountMasked: String(preview.accountMasked || ''),
    defaultProjectId: String(preview.defaultProjectId || ''),
    projectIds: Array.isArray(preview.projectIds) ? preview.projectIds.map((p) => String(p || '').trim()).filter(Boolean) : [],
    inspectedAt: String(preview.inspectedAt || new Date().toISOString()),
  };
  await writeFile(previewPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return payload;
}

export async function clearWorkspaceGcpInspectPreview(workspaceDir) {
  if (!workspaceDir) return;
  const paths = resolveWorkspacePaths(workspaceDir);
  await rm(join(paths.stateDir, 'gcp-inspect-preview.json'), { force: true }).catch(() => {});
}

export async function readWorkspacePendingGcpProject(workspaceDir) {
  if (!workspaceDir) return null;
  const paths = resolveWorkspacePaths(workspaceDir);
  const pendingPath = join(paths.stateDir, 'gcp-pending-project.json');
  try {
    if (!existsSync(pendingPath)) return null;
    const raw = JSON.parse(await readFile(pendingPath, 'utf8'));
    if (raw?.schema !== 'cva-dayline.gcp-pending-project.v1') return null;
    const projectId = String(raw.projectId || '').trim();
    const accountFingerprint = String(raw.accountFingerprint || '').trim();
    if (!projectId || !accountFingerprint) return null;
    return {
      schema: 'cva-dayline.gcp-pending-project.v1',
      accountFingerprint,
      projectId,
      displayName: String(raw.displayName || ''),
      createdAt: String(raw.createdAt || ''),
    };
  } catch {
    return null;
  }
}

export async function writeWorkspacePendingGcpProject(workspaceDir, record = {}) {
  if (!workspaceDir || !record?.projectId || !record?.accountFingerprint) return null;
  const paths = resolveWorkspacePaths(workspaceDir);
  await mkdir(paths.stateDir, { recursive: true });
  const pendingPath = join(paths.stateDir, 'gcp-pending-project.json');
  const payload = {
    schema: 'cva-dayline.gcp-pending-project.v1',
    accountFingerprint: String(record.accountFingerprint || '').trim(),
    projectId: String(record.projectId || '').trim(),
    displayName: String(record.displayName || ''),
    createdAt: String(record.createdAt || new Date().toISOString()),
  };
  await writeFile(pendingPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return payload;
}

export async function clearWorkspacePendingGcpProject(workspaceDir) {
  if (!workspaceDir) return;
  const paths = resolveWorkspacePaths(workspaceDir);
  await rm(join(paths.stateDir, 'gcp-pending-project.json'), { force: true }).catch(() => {});
}

export function validateGcpSetupConsent({
  accountMasked = '',
  accountFingerprint = '',
  expectedAccountFingerprint = '',
  defaultProjectId = '',
  projects = [],
  projectsListVerified = false,
  hasPendingCreatedProject = false,
  requestedProjectId = '',
  createNewProject = false,
  explicitConsent = null,
  storedConsent = null,
} = {}) {
  const cleanProject = String(requestedProjectId || explicitConsent?.projectId || '').trim();
  const wantsCreateNew = Boolean(createNewProject || explicitConsent?.createNewProject);
  const hasExplicitSubmission = explicitConsent !== null && explicitConsent !== undefined;
  const boundExpectedFp = String(
    expectedAccountFingerprint
    || explicitConsent?.expectedAccountFingerprint
    || explicitConsent?.accountFingerprint
    || '',
  ).trim();

  // Stored consent is valid ONLY for the exact same accountFingerprint and exact same project target.
  // Never match on masked display string alone (which collides on shared prefixes like ab•••@gmail.com).
  const canReuseStored = Boolean(
    !hasExplicitSubmission
    && storedConsent
    && accountFingerprint
    && storedConsent.accountFingerprint
    && storedConsent.accountFingerprint === accountFingerprint
    && (
      wantsCreateNew
        ? storedConsent.createNewProject === true
        : (cleanProject
            ? storedConsent.projectId === cleanProject
            : Boolean(storedConsent.projectId && !storedConsent.createNewProject))
    ),
  );

  const explicitActions = hasExplicitSubmission
    ? normalizeApprovedActions(explicitConsent?.approvedActions)
    : [];
  const reusedActions = canReuseStored ? normalizeApprovedActions(storedConsent?.approvedActions) : [];
  const effectiveProject = wantsCreateNew
    ? ''
    : (cleanProject || (canReuseStored ? String(storedConsent?.projectId || '').trim() : ''));

  const approvedSet = hasExplicitSubmission
    ? new Set(explicitActions)
    : new Set(reusedActions);
  const consentReused = Boolean(!hasExplicitSubmission && canReuseStored);
  const consoleUrls = {
    terms: GCP_TERMS_URL,
    library: YOUTUBE_CONSOLE_LIBRARY_URL,
    credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
  };
  const basePreview = {
    activeAccountMasked: accountMasked,
    activeAccountFingerprint: accountFingerprint,
    defaultProjectId: String(defaultProjectId || ''),
    projects: Array.isArray(projects) ? projects : [],
    consentReused,
    consoleUrls,
  };

  if (hasExplicitSubmission && boundExpectedFp && (!accountFingerprint || boundExpectedFp !== accountFingerprint)) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCP_ACCOUNT_CHANGED_RECONSENT_REQUIRED',
      subReason: 'ACCOUNT_MISMATCH',
      requiredActions: wantsCreateNew
        ? ['create_new_project', 'enable_youtube_api', 'create_restricted_key']
        : ['select_existing_project', 'enable_youtube_api', 'reuse_existing_key', 'create_restricted_key'],
      message: `승인 화면에서 확인한 계정과 현재 활성 Google 계정(${accountMasked || '알 수 없음'})이 달라 작업을 실행하지 않았습니다. 현재 계정으로 프로젝트와 작업 동의를 다시 확인해 주세요.`,
      ...basePreview,
    };
  }

  if (wantsCreateNew) {
    if (!approvedSet.has('create_new_project')) {
      return {
        ok: false,
        mode: 'consent_required',
        reason: 'GCP_PROJECT_CREATE_CONSENT_REQUIRED',
        subReason: 'CONSENT_REQUIRED',
        createNewProject: true,
        requiredActions: ['create_new_project', 'enable_youtube_api', 'create_restricted_key'],
        message: '새 Google Cloud 프로젝트를 생성하려면 대상 작업(프로젝트 생성·YouTube Data API 활성화·제한된 API 키 발급)에 대한 명시적 동의가 필요합니다.',
        ...basePreview,
      };
    }
  } else if (!effectiveProject) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: defaultProjectId ? 'GCP_PROJECT_CONSENT_REQUIRED' : 'GCP_PROJECT_CONFIRMATION_REQUIRED',
      subReason: defaultProjectId ? 'CONSENT_REQUIRED' : 'NO_GCP_PROJECT',
      requiredActions: ['select_existing_project', 'enable_youtube_api', 'reuse_existing_key', 'create_restricted_key'],
      message: defaultProjectId
        ? `활성 Google Cloud 기본 프로젝트(${defaultProjectId})가 확인되었지만, 사용자 명시적 동의 없이 프로젝트를 변경할 수 없습니다. 사용할 프로젝트를 선택하고 작업에 동의해 주세요.`
        : '사용할 Google Cloud 프로젝트가 선택되지 않았습니다. 프로젝트를 선택하거나 새 프로젝트 생성에 동의한 뒤 진행하세요.',
      ...basePreview,
    };
  } else if (!approvedSet.has('select_existing_project')) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCP_PROJECT_CONSENT_REQUIRED',
      subReason: 'CONSENT_REQUIRED',
      projectId: effectiveProject,
      requiredActions: ['select_existing_project', 'enable_youtube_api', 'reuse_existing_key', 'create_restricted_key'],
      message: `Google Cloud 프로젝트(${effectiveProject})를 선택해 API 설정·키 조회를 진행하려면 명시적 동의가 필요합니다.`,
      ...basePreview,
    };
  } else if (projectsListVerified && projects.length > 0 && !projects.some((p) => p?.projectId === effectiveProject)) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCP_PROJECT_NOT_ACCESSIBLE',
      subReason: 'PROJECT_NOT_IN_ACCOUNT',
      projectId: effectiveProject,
      requiredActions: ['select_existing_project', 'enable_youtube_api', 'reuse_existing_key', 'create_restricted_key'],
      message: `선택한 프로젝트(${effectiveProject})에 현재 활성 Google 계정(${accountMasked || '알 수 없음'})으로 접근할 수 없습니다. 계정에 속한 프로젝트를 다시 선택해 주세요.`,
      ...basePreview,
    };
  }

  if (!approvedSet.has('enable_youtube_api')) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCP_API_ENABLE_CONSENT_REQUIRED',
      subReason: 'CONSENT_REQUIRED',
      projectId: effectiveProject,
      createNewProject: wantsCreateNew,
      requiredActions: ['enable_youtube_api'],
      message: `프로젝트(${effectiveProject || '새 프로젝트'})에서 YouTube Data API v3를 활성화하려면 명시적 동의가 필요합니다.`,
      ...basePreview,
    };
  }

  if (approvedSet.has('force_create_restricted_key') && (approvedSet.has('reuse_existing_key') || approvedSet.has('create_restricted_key'))) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCP_KEY_ACTION_CONFLICT',
      subReason: 'CONFLICTING_KEY_ACTIONS',
      projectId: effectiveProject,
      createNewProject: wantsCreateNew,
      requiredActions: ['force_create_restricted_key'],
      message: '‘기존 키 조회·재사용 / 키 없을 때만 발급’과 ‘조회 없이 무조건 새 키 추가 발급’은 동시에 선택할 수 없습니다. 한 가지 방식만 선택해 주세요.',
      ...basePreview,
    };
  }

  if (wantsCreateNew && !hasPendingCreatedProject && !approvedSet.has('create_restricted_key') && !approvedSet.has('force_create_restricted_key')) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCP_KEY_CREATE_CONSENT_REQUIRED',
      subReason: 'CONSENT_REQUIRED',
      projectId: effectiveProject,
      createNewProject: true,
      requiredActions: ['create_new_project', 'enable_youtube_api', 'create_restricted_key'],
      message: '새 Google Cloud 프로젝트에는 재사용할 기존 API 키가 없으므로, 프로젝트를 새로 만들기 전에 제한된 새 API 키 발급(create_restricted_key) 동의가 필요합니다. 키 발급을 원하지 않으면 취소하거나 기존 프로젝트를 선택해 주세요.',
      ...basePreview,
    };
  }

  if ((!wantsCreateNew || hasPendingCreatedProject) && approvedSet.has('create_restricted_key') && !approvedSet.has('reuse_existing_key') && !approvedSet.has('force_create_restricted_key')) {
    const targetDesc = effectiveProject
      ? `프로젝트(${effectiveProject})`
      : '이전 중단 단계에서 생성한 대기 프로젝트';
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCP_KEY_LOOKUP_CONSENT_REQUIRED',
      subReason: 'CONSENT_REQUIRED',
      projectId: effectiveProject,
      createNewProject: wantsCreateNew,
      requiredActions: ['reuse_existing_key', 'create_restricted_key'],
      message: `${targetDesc}에서 '키가 없을 경우 새 키 발급'은 기존 키 목록 조회(reuse_existing_key)로 키 부재를 확인한 뒤에만 실행할 수 있습니다. 기존 키 조회·재사용에 함께 동의하거나, 기존 키 유무와 무관한 새 키 추가 발급(force_create_restricted_key)을 명시적으로 선택해 주세요.`,
      ...basePreview,
    };
  }

  if (!approvedSet.has('reuse_existing_key') && !approvedSet.has('create_restricted_key') && !approvedSet.has('force_create_restricted_key')) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCP_KEY_CONSENT_REQUIRED',
      subReason: 'CONSENT_REQUIRED',
      projectId: effectiveProject,
      requiredActions: ['reuse_existing_key', 'create_restricted_key'],
      message: '기존 API 키 재사용 또는 제한된 새 API 키 발급 중 허용할 작업에 명시적으로 동의해 주세요.',
      ...basePreview,
    };
  }

  return {
    ok: true,
    projectId: effectiveProject,
    createNewProject: wantsCreateNew,
    approvedActions: [...approvedSet],
    consentReused,
    ...basePreview,
  };
}

export async function inspectGoogleCloudSetup({ execFn = execFile, workspaceDir = '' } = {}) {
  const versionCheck = await runGcloud(['--version'], { execFn, workspaceDir });
  const savedConsent = workspaceDir ? await readWorkspaceGcpConsent(workspaceDir) : null;
  if (!versionCheck.ok) {
    if (workspaceDir) await clearWorkspaceGcpInspectPreview(workspaceDir);
    return {
      installed: false,
      hasActiveAccount: false,
      activeAccountMasked: '',
      activeAccountFingerprint: '',
      defaultProjectId: '',
      projects: [],
      pendingCreatedProjectId: '',
      savedConsent: null,
      consoleUrls: {
        terms: GCP_TERMS_URL,
        library: YOUTUBE_CONSOLE_LIBRARY_URL,
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
    };
  }
  const authCheck = await runGcloud(
    ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'],
    { execFn, workspaceDir },
  );
  const activeAccount = String(authCheck.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
  if (!authCheck.ok || !activeAccount) {
    if (workspaceDir) await clearWorkspaceGcpInspectPreview(workspaceDir);
    return {
      installed: true,
      hasActiveAccount: false,
      activeAccountMasked: '',
      activeAccountFingerprint: '',
      defaultProjectId: '',
      projects: [],
      pendingCreatedProjectId: '',
      savedConsent: null,
      consoleUrls: {
        terms: GCP_TERMS_URL,
        library: YOUTUBE_CONSOLE_LIBRARY_URL,
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
    };
  }
  const cfgProject = await runGcloud(['config', 'get-value', 'project'], { execFn, workspaceDir });
  const rawDefault = String(cfgProject.stdout || '').trim();
  const defaultProjectId = (cfgProject.ok && rawDefault && rawDefault !== '(unset)') ? rawDefault : '';
  const listRes = await runGcloud(['projects', 'list', '--format=json'], { execFn, workspaceDir });
  let projects = [];
  if (listRes.ok && listRes.stdout) {
    try {
      const parsed = JSON.parse(listRes.stdout);
      if (Array.isArray(parsed)) {
        projects = parsed
          .map((p) => ({
            projectId: String(p?.projectId || '').trim(),
            name: String(p?.name || p?.projectId || '').trim(),
            lifecycleState: String(p?.lifecycleState || 'ACTIVE'),
          }))
          .filter((p) => p.projectId && p.lifecycleState === 'ACTIVE');
      }
    } catch {
      projects = [];
    }
  }
  const accountMasked = maskEmailAccount(activeAccount);
  const accountFingerprint = computeAccountFingerprint(activeAccount);
  const pendingProj = workspaceDir ? await readWorkspacePendingGcpProject(workspaceDir) : null;
  const matchingPendingProject = (pendingProj && accountFingerprint && pendingProj.accountFingerprint === accountFingerprint)
    ? pendingProj
    : null;
  if (matchingPendingProject && !projects.some((p) => p.projectId === matchingPendingProject.projectId)) {
    projects.unshift({
      projectId: matchingPendingProject.projectId,
      name: matchingPendingProject.displayName || matchingPendingProject.projectId,
      lifecycleState: 'ACTIVE',
    });
  }
  if (workspaceDir) {
    await writeWorkspaceGcpInspectPreview(workspaceDir, {
      accountFingerprint,
      accountMasked,
      defaultProjectId,
      projectIds: projects.map((p) => p.projectId),
    });
  }
  const dedicatedProject = (
    (savedConsent && accountFingerprint && savedConsent.accountFingerprint === accountFingerprint && savedConsent.projectId && projects.some((p) => p.projectId === savedConsent.projectId)
      ? savedConsent.projectId
      : '')
    || matchingPendingProject?.projectId
    || projects.find((p) => /^cva-dayline(?:-[a-z0-9-]+)?$/i.test(p.projectId) || /\bcva[- ]?dayline\b/i.test(p.name))?.projectId
    || ''
  );
  const recommendedAutoTarget = dedicatedProject
    ? { createNewProject: false, projectId: dedicatedProject }
    : { createNewProject: true, projectId: '' };
  return {
    installed: true,
    hasActiveAccount: true,
    activeAccountMasked: accountMasked,
    activeAccountFingerprint: accountFingerprint,
    defaultProjectId,
    dedicatedProjectId: dedicatedProject,
    recommendedAutoTarget,
    projects,
    pendingCreatedProjectId: matchingPendingProject?.projectId || '',
    savedConsent: (savedConsent && accountFingerprint && savedConsent.accountFingerprint && savedConsent.accountFingerprint === accountFingerprint)
      ? savedConsent
      : null,
    consoleUrls: {
      terms: GCP_TERMS_URL,
      library: YOUTUBE_CONSOLE_LIBRARY_URL,
      credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
    },
  };
}

export async function runSetupYoutubeKey(
  workspaceDir,
  {
    projectId = '',
    createNewProject = false,
    allowCreateProject = false,
    consent = null,
    expectedAccountFingerprint = '',
    displayName = 'CVA-Dayline YouTube Data API',
    rootDir,
    execFn = execFile,
    fetchFn = fetch,
    verifyFn = null,
    skipVerify = false,
  } = {},
) {
  const versionCheck = await runGcloud(['--version'], { execFn, workspaceDir });
  if (!versionCheck.ok) {
    return {
      ok: false,
      mode: 'manual_browser_required',
      reason: 'GCLOUD_NOT_INSTALLED',
      message: 'gcloud CLI가 설치되어 있지 않아 반자동 브라우저 입력(set-api-key --open-browser)으로 진행해야 합니다.',
      consoleUrls: {
        library: YOUTUBE_CONSOLE_LIBRARY_URL,
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
      nextCommand: 'cva-dayline set-api-key --workspace "<workspace>" --open-browser',
    };
  }

  const authCheck = await runGcloud(
    ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'],
    { execFn, workspaceDir },
  );
  const activeAccount = String(authCheck.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
  if (!authCheck.ok || !activeAccount) {
    return {
      ok: false,
      mode: 'consent_required',
      reason: 'GCLOUD_AUTH_REQUIRED',
      subReason: 'GOOGLE_LOGIN_REQUIRED',
      requiredActions: ['google_login'],
      message: 'Google Cloud CLI 로그인이 필요합니다. Google 로그인 진행에 동의한 뒤 `gcloud auth login`을 완료하거나 `set-api-key --open-browser`를 사용하세요.',
      consoleUrls: {
        terms: GCP_TERMS_URL,
        library: YOUTUBE_CONSOLE_LIBRARY_URL,
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
      nextCommand: 'gcloud auth login',
    };
  }

  const accountMasked = maskEmailAccount(activeAccount);
  const accountFingerprint = computeAccountFingerprint(activeAccount);
  const storedConsent = await readWorkspaceGcpConsent(workspaceDir);
  const inspectedPreview = workspaceDir ? await readWorkspaceGcpInspectPreview(workspaceDir) : null;
  const pendingProj = workspaceDir ? await readWorkspacePendingGcpProject(workspaceDir) : null;
  const matchingPendingProj = (pendingProj && accountFingerprint && pendingProj.accountFingerprint === accountFingerprint)
    ? pendingProj
    : null;

  // Read-only discovery of default project / project list (never mutates GCP)
  const cfgProject = await runGcloud(['config', 'get-value', 'project'], { execFn, extraSecrets: [activeAccount] });
  const rawDefault = String(cfgProject.stdout || '').trim();
  const defaultProjectId = (cfgProject.ok && rawDefault && rawDefault !== '(unset)') ? rawDefault : '';
  let projects = [];
  let projectsListVerified = false;
  const listRes = await runGcloud(['projects', 'list', '--format=json'], { execFn, extraSecrets: [activeAccount] });
  if (listRes.ok && listRes.stdout) {
    try {
      const parsed = JSON.parse(listRes.stdout);
      if (Array.isArray(parsed)) {
        projectsListVerified = true;
        projects = parsed
          .map((p) => ({
            projectId: String(p?.projectId || '').trim(),
            name: String(p?.name || p?.projectId || '').trim(),
            lifecycleState: String(p?.lifecycleState || 'ACTIVE'),
          }))
          .filter((p) => p.projectId && p.lifecycleState === 'ACTIVE');
      }
    } catch {
      projects = [];
    }
  }
  if (matchingPendingProj && !projects.some((p) => p.projectId === matchingPendingProj.projectId)) {
    projects.unshift({
      projectId: matchingPendingProj.projectId,
      name: matchingPendingProj.displayName || matchingPendingProj.projectId,
      lifecycleState: 'ACTIVE',
    });
  }

  const wantsCreateNew = Boolean(createNewProject || allowCreateProject || consent?.createNewProject);
  const effectiveExpectedFp = String(
    expectedAccountFingerprint
    || consent?.expectedAccountFingerprint
    || consent?.accountFingerprint
    || (consent ? inspectedPreview?.accountFingerprint : '')
    || '',
  ).trim();
  const consentCheck = validateGcpSetupConsent({
    accountMasked,
    accountFingerprint,
    expectedAccountFingerprint: effectiveExpectedFp,
    defaultProjectId,
    projects,
    projectsListVerified,
    hasPendingCreatedProject: Boolean(matchingPendingProj),
    requestedProjectId: projectId,
    createNewProject: wantsCreateNew,
    explicitConsent: consent,
    storedConsent,
  });

  if (!consentCheck.ok) {
    if (workspaceDir && consentCheck.reason === 'GCP_ACCOUNT_CHANGED_RECONSENT_REQUIRED') {
      await writeWorkspaceGcpInspectPreview(workspaceDir, {
        accountFingerprint,
        accountMasked,
        defaultProjectId,
        projectIds: projects.map((p) => p.projectId),
      });
    }
    return consentCheck;
  }

  const approvedSet = new Set(consentCheck.approvedActions);
  let resolvedProject = consentCheck.projectId;
  let createdNewProject = false;
  let reusedPendingProject = false;
  if (!resolvedProject && wantsCreateNew) {
    if (matchingPendingProj?.projectId) {
      resolvedProject = matchingPendingProj.projectId;
      reusedPendingProject = true;
    } else {
      const generatedId = `cva-dayline-${Date.now().toString(36).slice(-6)}`;
      const createProject = await runGcloud(
        ['projects', 'create', generatedId, `--name=${displayName}`, `--account=${activeAccount}`],
        { execFn, extraSecrets: [activeAccount] },
      );
      if (!createProject.ok) {
        const msgLower = String(createProject.message || '').toLowerCase();
        const isQuotaExceeded = /quota|allotment|exceeded.*project|maximum number of projects/i.test(msgLower);
        const subReason = isQuotaExceeded
          ? 'PROJECT_QUOTA_EXCEEDED'
          : (/permission|denied|unauthorized|forbidden|iam/i.test(msgLower)
            ? 'PERMISSION_DENIED'
            : (/terms|tos|agreement|accept/i.test(msgLower) ? 'TOS_NOT_ACCEPTED' : 'NO_GCP_PROJECT'));
        return {
          ok: false,
          mode: isQuotaExceeded ? 'consent_required' : 'manual_browser_required',
          reason: isQuotaExceeded ? 'GCP_PROJECT_QUOTA_EXCEEDED' : 'GCP_PROJECT_OR_TOS_REQUIRED',
          subReason,
          message: redactAccountEmail(redactSecrets(
            isQuotaExceeded
              ? `이 Google 계정의 새 Cloud 프로젝트 생성 한도에 도달했습니다(${createProject.message}). 기존 프로젝트를 선택해 연결하거나 API 키 직접 입력 / 무로그인 자동 수집을 이용해 주세요.`
              : subReason === 'PERMISSION_DENIED'
                ? `Google Cloud 프로젝트 생성/키 발급 권한이 부족합니다(${createProject.message}). 콘솔에서 직접 API 키를 만들거나 공개 자료 수집을 사용하세요.`
                : subReason === 'TOS_NOT_ACCEPTED'
                  ? `최초 Google Cloud 약관 동의가 필요합니다(${createProject.message}). 약관 동의 후 다시 시도하거나 API 키를 입력해 주세요.`
                  : `사용 가능한 Google Cloud 프로젝트가 없어 생성하지 못했습니다(${createProject.message}). 콘솔에서 프로젝트를 만들거나 공개 자료 수집을 사용하세요.`,
          ), activeAccount),
          consoleUrls: {
            terms: GCP_TERMS_URL,
            library: YOUTUBE_CONSOLE_LIBRARY_URL,
            credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
          },
        };
      }
      resolvedProject = generatedId;
      createdNewProject = true;
      await writeWorkspacePendingGcpProject(workspaceDir, {
        accountFingerprint,
        projectId: generatedId,
        displayName,
      });
    }
  }

  const enableApi = await runGcloud(
    ['services', 'enable', 'youtube.googleapis.com', `--project=${resolvedProject}`, `--account=${activeAccount}`],
    { execFn, extraSecrets: [activeAccount] },
  );
  if (!enableApi.ok) {
    const permDenied = /permission|denied|forbidden|billing|enable/i.test(String(enableApi.message || ''));
    return {
      ok: false,
      mode: 'manual_browser_required',
      reason: 'YOUTUBE_API_ENABLE_FAILED',
      subReason: permDenied ? 'PERMISSION_DENIED' : 'API_ENABLE_FAILED',
      projectId: resolvedProject,
      message: redactAccountEmail(redactSecrets(`youtube.googleapis.com 활성화 실패: ${enableApi.message}`), activeAccount),
      consoleUrls: {
        library: YOUTUBE_CONSOLE_LIBRARY_URL,
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
    };
  }

  let parsedKey = '';
  let keyResourceName = '';
  let reusedExistingKey = false;
  let keyLookupState = createdNewProject ? 'skipped_fresh_project' : 'lookup_not_requested';
  let keyAlreadyVerified = false;
  if (approvedSet.has('reuse_existing_key') && !createdNewProject) {
    const listedKeys = await runGcloud(
      ['services', 'api-keys', 'list', `--project=${resolvedProject}`, '--format=json', `--account=${activeAccount}`],
      { execFn, extraSecrets: [activeAccount] },
    );
    if (!listedKeys.ok) {
      const msgLower = String(listedKeys.message || '').toLowerCase();
      const isPermissionDenied = /permission|denied|forbidden|unauthorized|iam|caller does not have/i.test(msgLower);
      return {
        ok: false,
        mode: isPermissionDenied ? 'manual_browser_required' : 'retryable_error',
        reason: 'GCP_KEY_LIST_FAILED',
        subReason: isPermissionDenied ? 'KEY_LIST_PERMISSION_DENIED' : 'KEY_LIST_TRANSIENT_FAILURE',
        keyLookupState: isPermissionDenied ? 'permission_denied' : 'transient_failure',
        projectId: resolvedProject,
        activeAccountMasked: accountMasked,
        message: redactAccountEmail(redactSecrets(
          isPermissionDenied
            ? `기존 API 키 목록 조회 권한이 부족하여 기존 키 여부를 확인하지 못했습니다(${listedKeys.message}). 새 키를 중복 생성하지 않고 중단했습니다.`
            : `기존 API 키 목록 조회 중 일시적 오류가 발생하여 기존 키 여부를 확인하지 못했습니다(${listedKeys.message}). 새 키를 중복 생성하지 않고 중단했습니다.`,
        ), activeAccount),
        consoleUrls: {
          library: YOUTUBE_CONSOLE_LIBRARY_URL,
          credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
        },
      };
    }

    const rawListStdout = String(listedKeys.stdout ?? '').trim();
    if (!rawListStdout) {
      return {
        ok: false,
        mode: 'retryable_error',
        reason: 'GCP_KEY_LIST_EMPTY_RESPONSE',
        subReason: 'EMPTY_RESPONSE',
        keyLookupState: 'empty_response',
        projectId: resolvedProject,
        activeAccountMasked: accountMasked,
        message: '기존 API 키 목록 응답이 비어 있어 기존 키 부재를 확정할 수 없습니다(정상 빈 목록은 []로 반환됨). 새 키를 임의로 생성하지 않고 중단했습니다.',
        consoleUrls: {
          library: YOUTUBE_CONSOLE_LIBRARY_URL,
          credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
        },
      };
    }

    let items;
    try {
      items = JSON.parse(rawListStdout);
      if (!Array.isArray(items)) throw new Error('KEY_LIST_NOT_ARRAY');
    } catch {
      return {
        ok: false,
        mode: 'retryable_error',
        reason: 'GCP_KEY_LIST_INVALID_JSON',
        subReason: 'INVALID_JSON',
        keyLookupState: 'invalid_json',
        projectId: resolvedProject,
        activeAccountMasked: accountMasked,
        message: '기존 API 키 목록 응답(JSON)을 해석하지 못해 기존 키 존재 여부를 확인할 수 없습니다. 새 키를 임의로 생성하지 않고 중단했습니다.',
        consoleUrls: {
          library: YOUTUBE_CONSOLE_LIBRARY_URL,
          credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
        },
      };
    }

    const namedMatches = items.filter((k) => k?.displayName === displayName && !k?.deleteTime);
    if (namedMatches.length === 0) {
      keyLookupState = 'no_existing_key';
    } else {
      const compatibleMatch = namedMatches.find(isKeyRestrictionCompatible);
      if (!compatibleMatch?.name) {
        return {
          ok: false,
          mode: 'manual_browser_required',
          reason: 'GCP_EXISTING_KEY_UNUSABLE',
          subReason: 'UNUSABLE_EXISTING_KEY',
          keyLookupState: 'unusable_key',
          projectId: resolvedProject,
          activeAccountMasked: accountMasked,
          message: `프로젝트(${resolvedProject})에 기존 '${displayName}' 키가 있지만 제한 조건(YouTube Data API 대상 불일치 또는 플랫폼 제한)으로 사용할 수 없습니다. 새 키를 임의로 추가 생성하지 않았습니다.`,
          consoleUrls: {
            credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
          },
        };
      }
      const gotKey = await runGcloud(
        ['services', 'api-keys', 'get-key-string', compatibleMatch.name, '--format=json', `--account=${activeAccount}`],
        { execFn, extraSecrets: [activeAccount] },
      );
      if (!gotKey.ok) {
        const msgLower = String(gotKey.message || '').toLowerCase();
        const isPerm = /permission|denied|forbidden|unauthorized|iam/i.test(msgLower);
        return {
          ok: false,
          mode: 'manual_browser_required',
          reason: 'GCP_EXISTING_KEY_READ_FAILED',
          subReason: isPerm ? 'PERMISSION_DENIED' : 'KEY_STRING_READ_FAILED',
          keyLookupState: 'key_string_failed',
          projectId: resolvedProject,
          activeAccountMasked: accountMasked,
          message: redactAccountEmail(redactSecrets(`기존 API 키 문자열 조회에 실패해 키 재사용 여부를 확인할 수 없습니다(${gotKey.message}). 새 키를 중복 생성하지 않았습니다.`), activeAccount),
          consoleUrls: {
            credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
          },
        };
      }
      let candidate = '';
      try {
        const ks = JSON.parse(gotKey.stdout || '{}');
        candidate = String(ks?.keyString || '').trim();
      } catch {
        candidate = '';
      }
      if (!candidate) {
        return {
          ok: false,
          mode: 'manual_browser_required',
          reason: 'GCP_EXISTING_KEY_READ_FAILED',
          subReason: 'KEY_STRING_READ_FAILED',
          keyLookupState: 'key_string_failed',
          projectId: resolvedProject,
          activeAccountMasked: accountMasked,
          message: '기존 API 키 문자열이 비어 있거나 JSON 형식이 올바르지 않습니다. 새 키를 임의로 생성하지 않고 중단했습니다.',
          consoleUrls: {
            credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
          },
        };
      }
      if (!skipVerify) {
        let verifyRes = null;
        try {
          verifyRes = verifyFn
            ? await verifyFn(candidate)
            : await verifyYoutubeApiKey(candidate, { fetchFn });
        } catch (err) {
          verifyRes = { ok: false, reason: err?.message || 'verify_threw' };
        }
        if (!verifyRes?.ok) {
          return {
            ok: false,
            mode: 'manual_browser_required',
            reason: 'GCP_EXISTING_KEY_UNUSABLE',
            subReason: 'UNUSABLE_EXISTING_KEY',
            keyLookupState: 'unusable_key',
            projectId: resolvedProject,
            activeAccountMasked: accountMasked,
            message: `발견된 기존 '${displayName}' 키가 YouTube Data API 검증을 통과하지 못했습니다(${verifyRes?.reason || 'unusable'}). 새 키를 임의로 추가 생성하지 않았습니다.`,
            consoleUrls: {
              credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
            },
          };
        }
        keyAlreadyVerified = true;
      }
      parsedKey = candidate;
      keyResourceName = compatibleMatch.name;
      reusedExistingKey = true;
      keyLookupState = 'existing_key_reused';
    }
  }

  if (!parsedKey) {
    const canUnconditionalCreate = approvedSet.has('force_create_restricted_key');
    const canFreshProjectCreate = Boolean(wantsCreateNew && createdNewProject && !reusedPendingProject && approvedSet.has('create_restricted_key'));
    const canVerifiedConditionalCreate = Boolean((!wantsCreateNew || reusedPendingProject) && approvedSet.has('create_restricted_key') && approvedSet.has('reuse_existing_key') && keyLookupState === 'no_existing_key');
    if (!canUnconditionalCreate && !canFreshProjectCreate && !canVerifiedConditionalCreate) {
      if ((!wantsCreateNew || reusedPendingProject) && approvedSet.has('create_restricted_key') && !approvedSet.has('reuse_existing_key')) {
        return {
          ok: false,
          mode: 'consent_required',
          reason: 'GCP_KEY_LOOKUP_CONSENT_REQUIRED',
          subReason: 'CONSENT_REQUIRED',
          projectId: resolvedProject,
          activeAccountMasked: accountMasked,
          activeAccountFingerprint: accountFingerprint,
          keyLookupState,
          requiredActions: ['reuse_existing_key', 'create_restricted_key'],
          message: `프로젝트(${resolvedProject})에서 '키가 없을 경우 새 키 발급'은 기존 키 목록 조회(reuse_existing_key)로 키 부재를 확인한 뒤에만 실행할 수 있습니다.`,
          consoleUrls: {
            terms: GCP_TERMS_URL,
            library: YOUTUBE_CONSOLE_LIBRARY_URL,
            credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
          },
        };
      }
      return {
        ok: false,
        mode: 'consent_required',
        reason: 'GCP_KEY_CREATE_CONSENT_REQUIRED',
        subReason: 'CONSENT_REQUIRED',
        projectId: resolvedProject,
        activeAccountMasked: accountMasked,
        activeAccountFingerprint: accountFingerprint,
        keyLookupState,
        requiredActions: ['create_restricted_key'],
        message: `프로젝트(${resolvedProject})에서 기존 YouTube API 키를 찾지 못했습니다. YouTube Data API 전용으로 제한된 새 API 키를 발급해 로컬에 저장하려면 동의가 필요합니다.`,
        consoleUrls: {
          terms: GCP_TERMS_URL,
          library: YOUTUBE_CONSOLE_LIBRARY_URL,
          credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
        },
      };
    }
    const createKey = await runGcloud(
      [
        'services',
        'api-keys',
        'create',
        `--project=${resolvedProject}`,
        `--display-name=${displayName}`,
        '--api-target=service=youtube.googleapis.com',
        '--format=json',
        `--account=${activeAccount}`,
      ],
      { execFn, extraSecrets: [activeAccount] },
    );
    if (!createKey.ok) {
      const msgLower = String(createKey.message || '').toLowerCase();
      const subReason = /permission|denied|forbidden|iam/i.test(msgLower)
        ? 'PERMISSION_DENIED'
        : (/terms|tos|agreement/i.test(msgLower) ? 'TOS_NOT_ACCEPTED' : 'API_KEY_CREATE_FAILED');
      return {
        ok: false,
        mode: 'manual_browser_required',
        reason: 'API_KEY_CREATE_FAILED',
        subReason,
        projectId: resolvedProject,
        message: redactAccountEmail(redactSecrets(`YouTube API 키 발급 실패: ${createKey.message}`), activeAccount),
        consoleUrls: {
          credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
        },
      };
    }

    try {
      const payload = JSON.parse(createKey.stdout || '{}');
      parsedKey = String(payload?.response?.keyString || payload?.keyString || '').trim();
      keyResourceName = String(payload?.response?.name || payload?.name || '').trim();
    } catch {
      parsedKey = '';
    }
    if (parsedKey) {
      keyLookupState = 'created_new_key';
    }
  }

  if (!parsedKey) {
    return {
      ok: false,
      mode: 'manual_browser_required',
      reason: 'API_KEY_MISSING_IN_GCLOUD_OUTPUT',
      projectId: resolvedProject,
      message: 'gcloud 응답에서 keyString을 찾지 못했습니다. 콘솔에서 키를 복사해 set-api-key로 등록해 주세요.',
      consoleUrls: {
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
    };
  }

  const saved = await persistYoutubeApiKeyToWorkspace(workspaceDir, parsedKey, {
    rootDir,
    fetchFn,
    verifyFn,
    skipVerify: Boolean(skipVerify || keyAlreadyVerified),
    verifyMaxAttempts: keyLookupState === 'created_new_key' ? 5 : 2,
    verifyRetryDelayMs: 2000,
  });

  const savedActions = [...approvedSet].filter(
    (a) => a !== 'force_create_restricted_key' && (!(createdNewProject || reusedPendingProject) || a === 'enable_youtube_api' || a === 'reuse_existing_key' || a === 'create_restricted_key' || a === 'create_new_project'),
  );
  if ((createdNewProject || reusedPendingProject) && !savedActions.includes('select_existing_project')) {
    savedActions.push('select_existing_project');
  }
  await writeWorkspaceGcpConsent(workspaceDir, {
    accountMasked,
    accountFingerprint,
    projectId: resolvedProject,
    createNewProject: false,
    approvedActions: savedActions,
  });
  await clearWorkspacePendingGcpProject(workspaceDir);

  return {
    ...saved,
    mode: 'gcloud_auto',
    projectId: resolvedProject,
    keyResourceName,
    apiTarget: 'youtube.googleapis.com',
    reusedExistingKey,
    reusedPendingProject,
    keyLookupState,
    consentReused: consentCheck.consentReused,
    approvedActions: [...approvedSet],
  };
}

export async function runSetApiKey(
  workspaceDir,
  {
    apiKey = '',
    openBrowser = false,
    rootDir,
    fetchFn = fetch,
    verifyFn = null,
    skipVerify = false,
    stdin = process.stdin,
    stderr = process.stderr,
    openUrlFn = openBrowserUrl,
  } = {},
) {
  let browserOpened = false;
  if (openBrowser) {
    try {
      await openUrlFn(YOUTUBE_CONSOLE_CREDENTIALS_URL);
      browserOpened = true;
    } catch {
      browserOpened = false;
    }
  }

  let resolvedKey = String(apiKey || '').trim();
  if (!resolvedKey) {
    resolvedKey = await readMaskedApiKeyFromStdin({ stdin, stderr });
  }
  if (!resolvedKey) {
    throw new Error('YOUTUBE_API_KEY_REQUIRED');
  }

  const saved = await persistYoutubeApiKeyToWorkspace(workspaceDir, resolvedKey, {
    rootDir,
    fetchFn,
    verifyFn,
    skipVerify,
  });

  return {
    ...saved,
    mode: 'manual_masked_save',
    browserOpened,
    consoleUrl: YOUTUBE_CONSOLE_CREDENTIALS_URL,
  };
}
