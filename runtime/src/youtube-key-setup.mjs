import { execFile as nodeExecFile } from 'node:child_process';
import { constants as fsConstants, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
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

export async function verifyYoutubeApiKey(apiKey, { fetchFn = fetch } = {}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    return { ok: false, status: 400, reason: 'YOUTUBE_API_KEY_REQUIRED', message: 'API key is empty' };
  }
  const url = new URL('https://www.googleapis.com/youtube/v3/channels');
  url.searchParams.set('part', 'id');
  url.searchParams.set('id', 'UC_x5XG1OV2P6uZZ5FSM9Ttw');
  url.searchParams.set('key', cleanKey);
  try {
    const res = await fetchFn(url.toString(), {
      headers: { Accept: 'application/json', 'User-Agent': 'CVA-Dayline/1.0' },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      return { ok: true, status: res.status, reason: 'verified', message: 'YouTube Data API v3 key verified' };
    }
    const text = await res.text().catch(() => '');
    let reason = `HTTP_${res.status}`;
    try {
      const parsed = JSON.parse(text);
      reason = String(parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || reason);
    } catch {
      // Non-JSON response body.
    }
    return {
      ok: false,
      status: res.status,
      reason,
      message: redactSecrets(`YouTube API verification failed (${res.status}: ${reason})`, [cleanKey]),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      reason: 'NETWORK_ERROR',
      message: redactSecrets(error?.message || String(error), [cleanKey]),
    };
  }
}

export async function persistYoutubeApiKeyToWorkspace(
  workspaceDir,
  apiKey,
  { rootDir, fetchFn = fetch, verifyFn = null, skipVerify = false } = {},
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
      : await verifyYoutubeApiKey(cleanKey, { fetchFn });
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
  if (!/^https:\/\/console\.cloud\.google\.com\//i.test(safeUrl)) {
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

async function runGcloud(args, { execFn = execFile, extraSecrets = [] } = {}) {
  const bin = process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud';
  try {
    const { stdout, stderr } = await execFn(bin, args, {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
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

export async function runSetupYoutubeKey(
  workspaceDir,
  {
    projectId = '',
    displayName = 'CVA-Dayline YouTube Data API',
    rootDir,
    execFn = execFile,
    fetchFn = fetch,
    verifyFn = null,
    skipVerify = false,
  } = {},
) {
  const versionCheck = await runGcloud(['--version'], { execFn });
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
    { execFn },
  );
  const activeAccount = String(authCheck.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
  if (!authCheck.ok || !activeAccount) {
    return {
      ok: false,
      mode: 'google_login_required',
      reason: 'GCLOUD_AUTH_REQUIRED',
      message: 'Google Cloud CLI 로그인이 필요합니다. `gcloud auth login` 완료 후 setup-youtube-key를 다시 실행하거나 `set-api-key --open-browser`를 사용하세요.',
      consoleUrls: {
        terms: GCP_TERMS_URL,
        library: YOUTUBE_CONSOLE_LIBRARY_URL,
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
      nextCommand: 'gcloud auth login',
    };
  }

  let resolvedProject = String(projectId || '').trim();
  if (!resolvedProject) {
    const cfgProject = await runGcloud(['config', 'get-value', 'project'], { execFn });
    const cand = String(cfgProject.stdout || '').trim();
    if (cfgProject.ok && cand && cand !== '(unset)') {
      resolvedProject = cand;
    }
  }
  if (!resolvedProject) {
    const listProjects = await runGcloud(
      ['projects', 'list', '--limit=1', '--format=value(projectId)'],
      { execFn },
    );
    resolvedProject = String(listProjects.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
  }
  if (!resolvedProject) {
    const generatedId = `cva-dayline-${Date.now().toString(36).slice(-6)}`;
    const createProject = await runGcloud(
      ['projects', 'create', generatedId, `--name=${displayName}`],
      { execFn },
    );
    if (!createProject.ok) {
      return {
        ok: false,
        mode: 'manual_browser_required',
        reason: 'GCP_PROJECT_OR_TOS_REQUIRED',
        message: redactSecrets(
          `GCP 프로젝트 생성에 실패했습니다(최초 Google Cloud 약관 동의가 필요할 수 있음): ${createProject.message}`,
        ),
        consoleUrls: {
          terms: GCP_TERMS_URL,
          library: YOUTUBE_CONSOLE_LIBRARY_URL,
          credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
        },
      };
    }
    resolvedProject = generatedId;
  }

  const enableApi = await runGcloud(
    ['services', 'enable', 'youtube.googleapis.com', `--project=${resolvedProject}`],
    { execFn },
  );
  if (!enableApi.ok) {
    return {
      ok: false,
      mode: 'manual_browser_required',
      reason: 'YOUTUBE_API_ENABLE_FAILED',
      projectId: resolvedProject,
      message: redactSecrets(`youtube.googleapis.com 활성화 실패: ${enableApi.message}`),
      consoleUrls: {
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
    ],
    { execFn },
  );
  if (!createKey.ok) {
    return {
      ok: false,
      mode: 'manual_browser_required',
      reason: 'API_KEY_CREATE_FAILED',
      projectId: resolvedProject,
      message: redactSecrets(`YouTube API 키 발급 실패: ${createKey.message}`),
      consoleUrls: {
        credentials: YOUTUBE_CONSOLE_CREDENTIALS_URL,
      },
    };
  }

  let parsedKey = '';
  let keyResourceName = '';
  try {
    const payload = JSON.parse(createKey.stdout || '{}');
    parsedKey = String(payload?.response?.keyString || payload?.keyString || '').trim();
    keyResourceName = String(payload?.response?.name || payload?.name || '').trim();
  } catch {
    parsedKey = '';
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
    skipVerify,
  });

  return {
    ...saved,
    mode: 'gcloud_auto',
    projectId: resolvedProject,
    keyResourceName,
    apiTarget: 'youtube.googleapis.com',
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
