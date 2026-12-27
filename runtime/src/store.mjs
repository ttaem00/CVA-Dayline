import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveRuntimeLayout } from './deps.mjs';

export function hashWithdrawnKey(key) {
  return createHash('sha256').update('cva-withdrawn:v1:' + String(key || '').trim(), 'utf8').digest('hex');
}

export async function isKeyWithdrawnByHash(DB, candidateKeys = []) {
  const keys = [...new Set((Array.isArray(candidateKeys) ? candidateKeys : [candidateKeys]).map((k) => String(k || '').trim()).filter(Boolean))];
  if (!keys.length) return false;
  const hashes = keys.map(hashWithdrawnKey);
  try {
    const row = await DB.prepare(
      `SELECT 1 AS hit FROM cva_dayline_withdrawn_hashes WHERE key_hash IN (SELECT value FROM json_each(?)) LIMIT 1`,
    ).bind(JSON.stringify(hashes)).first();
    return Boolean(row?.hit);
  } catch {
    return false;
  }
}

export function resolveWorkspacePaths(workspaceDir) {
  let rawPath = workspaceDir === undefined ? '.' : workspaceDir;
  if (rawPath && typeof rawPath === 'object') {
    rawPath = rawPath.workspaceDir ?? rawPath.rootDir ?? rawPath.root;
  }
  if (typeof rawPath !== 'string') {
    throw new TypeError('INVALID_WORKSPACE_PATH');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('[object Object]')) {
    throw new TypeError('INVALID_WORKSPACE_PATH');
  }
  const root = resolve(trimmed);
  const stateDir = join(root, 'state');
  const webDir = join(root, 'web');
  const channelPackDir = join(root, 'channel-pack');
  const toolsDir = join(root, '.tools');
  return {
    root,
    stateDir,
    dbPath: join(stateDir, 'dayline.sqlite'),
    envLocalPath: join(root, '.env.local'),
    configPath: join(root, 'cva-dayline.workspace.json'),
    webDir,
    channelPackDir,
    toolsDir,
  };
}

export function createD1SqliteAdapter(sqlite, options = {}) {
  const withTransaction = typeof options?.withTransaction === 'function' ? options.withTransaction : null;
  function prepare(sql, values = []) {
    return {
      bind(...args) {
        return prepare(sql, args);
      },
      async first(columnName = null) {
        const row = sqlite.prepare(sql).get(...values) || null;
        if (!row) return null;
        if (typeof columnName === 'string' && columnName) {
          return Object.prototype.hasOwnProperty.call(row, columnName) ? row[columnName] : null;
        }
        return row;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...values) };
      },
      async run() {
        const statement = sqlite.prepare(sql);
        if (statement.columns().length) {
          return { results: statement.all(...values), meta: { changes: 0 } };
        }
        return { results: [], meta: { changes: statement.run(...values).changes } };
      },
    };
  }

  async function batch(statements) {
    const runBatch = async () => {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
      }
      return results;
    };
    if (withTransaction) {
      return withTransaction(runBatch);
    }
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = await runBatch();
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      try {
        sqlite.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors when no transaction is active.
      }
      throw error;
    }
  }

  return { prepare, batch };
}

export async function openDaylineStore(workspaceDir, options = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  await mkdir(paths.stateDir, { recursive: true });
  const layout = resolveRuntimeLayout(options.rootDir);
  const sqlite = new DatabaseSync(paths.dbPath);
  sqlite.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS _cva_dayline_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = sqlite.prepare('SELECT filename FROM _cva_dayline_migrations').all();
  const appliedSet = new Set(appliedRows.map((row) => row.filename));
  const migrationFiles = (await readdir(layout.migrationsDir))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  for (const filename of migrationFiles) {
    if (appliedSet.has(filename)) continue;
    const sqlText = await readFile(join(layout.migrationsDir, filename), 'utf8');
    sqlite.exec('BEGIN');
    try {
      sqlite.exec(sqlText);
      sqlite.prepare('INSERT INTO _cva_dayline_migrations (filename, applied_at) VALUES (?, ?)')
        .run(filename, new Date().toISOString());
      sqlite.exec('COMMIT');
    } catch (error) {
      try { sqlite.exec('ROLLBACK'); } catch { /* noop */ }
      throw new Error(`MIGRATION_FAILED:${filename}:${error?.message || error}`);
    }
  }

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS cva_dayline_daemon_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      provider TEXT NOT NULL DEFAULT 'rss_public',
      ytdlp_slow_enrich INTEGER NOT NULL DEFAULT 0,
      interval_ms INTEGER NOT NULL DEFAULT 3600000,
      last_sync_ms INTEGER NOT NULL DEFAULT 0,
      next_due_ms INTEGER NOT NULL DEFAULT 0,
      quota_backoff_until_ms INTEGER NOT NULL DEFAULT 0,
      last_status TEXT NOT NULL DEFAULT 'idle',
      last_error TEXT NOT NULL DEFAULT '',
      chzzk_backfill_completed INTEGER NOT NULL DEFAULT 0,
      youtube_backfill_completed INTEGER NOT NULL DEFAULT 0,
      activities_curated_through_date TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO cva_dayline_daemon_state (id, updated_at) VALUES (1, '');

    CREATE TABLE IF NOT EXISTS cva_dayline_availability_state (
      video_key TEXT PRIMARY KEY,
      availability_status TEXT NOT NULL DEFAULT 'active',
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_checked_ms INTEGER NOT NULL DEFAULT 0,
      last_failure_code TEXT,
      withdrawn_at_ms INTEGER,
      restored_at_ms INTEGER
    );

    CREATE TABLE IF NOT EXISTS cva_dayline_live_snapshots (
      channel_id TEXT NOT NULL,
      open_date_kst TEXT NOT NULL,
      observed_ms INTEGER NOT NULL,
      local_date TEXT NOT NULL,
      concurrent_viewers INTEGER NOT NULL DEFAULT 0,
      accumulate_count INTEGER,
      live_title TEXT NOT NULL DEFAULT '',
      live_category TEXT NOT NULL DEFAULT '',
      category_type TEXT NOT NULL DEFAULT '',
      live_tags_json TEXT NOT NULL DEFAULT '[]',
      live_id TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (channel_id, open_date_kst, observed_ms)
    );
    CREATE INDEX IF NOT EXISTS idx_cva_dayline_live_snapshots_date
      ON cva_dayline_live_snapshots (channel_id, local_date, observed_ms);

    CREATE TABLE IF NOT EXISTS cva_dayline_imported_live_stats (
      channel_id TEXT NOT NULL,
      local_date TEXT NOT NULL,
      start_at TEXT NOT NULL DEFAULT '',
      end_at TEXT NOT NULL DEFAULT '',
      peak_viewers INTEGER,
      avg_viewers INTEGER,
      title TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      changes_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      live_id TEXT NOT NULL DEFAULT '',
      source_format TEXT NOT NULL DEFAULT 'import',
      imported_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (channel_id, local_date, start_at)
    );

    CREATE TABLE IF NOT EXISTS cva_dayline_withdrawn_hashes (
      key_hash TEXT PRIMARY KEY,
      target_type TEXT NOT NULL DEFAULT 'video',
      created_at TEXT NOT NULL DEFAULT ''
    );
  `);

  const liveSnapCols = new Set(
    sqlite.prepare('PRAGMA table_info(cva_dayline_live_snapshots)').all().map((r) => r.name),
  );
  if (!liveSnapCols.has('live_tags_json')) {
    sqlite.exec("ALTER TABLE cva_dayline_live_snapshots ADD COLUMN live_tags_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!liveSnapCols.has('live_id')) {
    sqlite.exec("ALTER TABLE cva_dayline_live_snapshots ADD COLUMN live_id TEXT NOT NULL DEFAULT '';");
  }
  const impStatsCols = new Set(
    sqlite.prepare('PRAGMA table_info(cva_dayline_imported_live_stats)').all().map((r) => r.name),
  );
  if (!impStatsCols.has('tags_json')) {
    sqlite.exec("ALTER TABLE cva_dayline_imported_live_stats ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!impStatsCols.has('live_id')) {
    sqlite.exec("ALTER TABLE cva_dayline_imported_live_stats ADD COLUMN live_id TEXT NOT NULL DEFAULT '';");
  }

  const existingSchedState = sqlite.prepare('SELECT 1 AS ok FROM schedule_state WHERE id = 1').get();
  if (!existingSchedState) {
    let defaultStreamer = 'Creator';
    try {
      if (existsSync(paths.configPath)) {
        const wsCfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
        if (wsCfg?.streamer?.name) defaultStreamer = String(wsCfg.streamer.name).trim().slice(0, 80) || defaultStreamer;
      }
    } catch {}
    sqlite.prepare(
      `INSERT OR IGNORE INTO schedule_state (id, draft_version, draft_json, published_version, published_json, published_at)
       VALUES (1, 0, ?, 0, NULL, NULL)`,
    ).run(JSON.stringify({ streamer: defaultStreamer, timezone: 'Asia/Seoul', notice: '', events: [] }));
  }

  const daemonCols = new Set(
    sqlite.prepare('PRAGMA table_info(cva_dayline_daemon_state)').all().map((r) => r.name),
  );
  if (!daemonCols.has('chzzk_backfill_completed')) {
    sqlite.exec('ALTER TABLE cva_dayline_daemon_state ADD COLUMN chzzk_backfill_completed INTEGER NOT NULL DEFAULT 0;');
  }
  if (!daemonCols.has('youtube_backfill_completed')) {
    sqlite.exec('ALTER TABLE cva_dayline_daemon_state ADD COLUMN youtube_backfill_completed INTEGER NOT NULL DEFAULT 0;');
  }
  if (!daemonCols.has('activities_curated_through_date')) {
    sqlite.exec("ALTER TABLE cva_dayline_daemon_state ADD COLUMN activities_curated_through_date TEXT NOT NULL DEFAULT '';");
  }

  let txDepth = 0;

  async function withTransaction(fn) {
    const depth = txDepth;
    txDepth += 1;
    const spName = `cva_sp_${depth}`;
    sqlite.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${spName}`);
    try {
      const result = await fn();
      sqlite.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (error) {
      try {
        sqlite.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${spName}`);
        if (depth > 0) sqlite.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        // Ignore rollback errors when no transaction is active.
      }
      throw error;
    } finally {
      txDepth -= 1;
    }
  }

  const DB = createD1SqliteAdapter(sqlite, { withTransaction });

  return {
    paths,
    sqlite,
    DB,
    withTransaction,
    async getDaemonState() {
      return (await DB.prepare('SELECT * FROM cva_dayline_daemon_state WHERE id = 1').first()) || null;
    },
    async saveDaemonState(patch = {}) {
      const current = (await DB.prepare('SELECT * FROM cva_dayline_daemon_state WHERE id = 1').first()) || {};
      const next = {
        provider: patch.provider ?? current.provider ?? 'rss_public',
        ytdlp_slow_enrich: patch.ytdlp_slow_enrich !== undefined
          ? (patch.ytdlp_slow_enrich ? 1 : 0)
          : (current.ytdlp_slow_enrich ? 1 : 0),
        interval_ms: Number.isFinite(Number(patch.interval_ms)) ? Number(patch.interval_ms) : (current.interval_ms || 3_600_000),
        last_sync_ms: Number.isFinite(Number(patch.last_sync_ms)) ? Number(patch.last_sync_ms) : (current.last_sync_ms || 0),
        next_due_ms: Number.isFinite(Number(patch.next_due_ms)) ? Number(patch.next_due_ms) : (current.next_due_ms || 0),
        quota_backoff_until_ms: Number.isFinite(Number(patch.quota_backoff_until_ms))
          ? Number(patch.quota_backoff_until_ms)
          : (current.quota_backoff_until_ms || 0),
        last_status: String(patch.last_status ?? current.last_status ?? 'idle'),
        last_error: String(patch.last_error ?? current.last_error ?? ''),
        chzzk_backfill_completed: patch.chzzk_backfill_completed !== undefined
          ? (patch.chzzk_backfill_completed ? 1 : 0)
          : (current.chzzk_backfill_completed ? 1 : 0),
        youtube_backfill_completed: patch.youtube_backfill_completed !== undefined
          ? (patch.youtube_backfill_completed ? 1 : 0)
          : (current.youtube_backfill_completed ? 1 : 0),
        activities_curated_through_date: String(patch.activities_curated_through_date ?? current.activities_curated_through_date ?? ''),
        updated_at: String(patch.updated_at || new Date().toISOString()),
      };
      await DB.prepare(`
        UPDATE cva_dayline_daemon_state
        SET provider = ?, ytdlp_slow_enrich = ?, interval_ms = ?, last_sync_ms = ?,
            next_due_ms = ?, quota_backoff_until_ms = ?, last_status = ?, last_error = ?,
            chzzk_backfill_completed = ?, youtube_backfill_completed = ?, activities_curated_through_date = ?, updated_at = ?
        WHERE id = 1
      `).bind(
        next.provider,
        next.ytdlp_slow_enrich,
        next.interval_ms,
        next.last_sync_ms,
        next.next_due_ms,
        next.quota_backoff_until_ms,
        next.last_status,
        next.last_error,
        next.chzzk_backfill_completed,
        next.youtube_backfill_completed,
        next.activities_curated_through_date,
        next.updated_at,
      ).run();
      return next;
    },
    close() {
      try {
        sqlite.close();
      } catch {
        // Ignore double close.
      }
    },
  };
}

export async function readEnvLocalFile(envPath) {
  if (!existsSync(envPath)) return {};
  const text = await readFile(envPath, 'utf8');
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) {
      try {
        const parsed = JSON.parse(val);
        val = typeof parsed === 'string' ? parsed : val.slice(1, -1);
      } catch {
        val = val.slice(1, -1);
      }
    } else if (val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}
