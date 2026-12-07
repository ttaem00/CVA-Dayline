import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MIN_LOKI_VERSION_CODE = 3_000_007_000;

export function computeLokiVersionCode(versionStr = '') {
  const parts = String(versionStr || '').trim().split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n) || n < 0 || n >= 1000)) return 0;
  const [major, minor, patch, build = 0] = parts;
  return major * 1_000_000_000 + minor * 1_000_000 + patch * 1_000 + build;
}

const PRIVATE_EDITORIAL_KEYS = new Set([
  'source_spans',
  'sourceSpans',
  'rawTranscriptPath',
  'raw_transcript_path',
  'workDir',
  'work_dir',
  'internalNotes',
  'internal_notes',
  'draftNotes',
  'draft_notes',
  'adminComment',
  'admin_comment',
]);

export function sanitizeLokiPublicValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLokiPublicValue(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (PRIVATE_EDITORIAL_KEYS.has(key)) continue;
      out[key] = sanitizeLokiPublicValue(val);
    }
    return out;
  }
  return value;
}

const SKIP_SCAN_DIRS = new Set(['.git', '.tools', 'node_modules', 'web', 'state', '.cva-dayline-export-staging']);

async function collectJsonFilesRecursive(rootDir) {
  const found = [];
  async function walk(curDir) {
    const entries = await readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(curDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith('.cva-dayline-')) continue;
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        found.push(fullPath);
      }
    }
  }
  await walk(rootDir);
  return found.sort();
}

export async function importLokiReports(store, lokiReportsDir, options = {}) {
  const dir = String(lokiReportsDir || '').trim();
  if (!dir || !existsSync(dir)) {
    return { scanned: 0, imported: 0, rejected: [] };
  }

  const nowIso = new Date(Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()).toISOString();
  const files = await collectJsonFilesRecursive(dir);
  let imported = 0;
  const rejected = [];

  for (const fullFilePath of files) {
    const filename = fullFilePath;
    let raw;
    try {
      raw = JSON.parse(await readFile(fullFilePath, 'utf8'));
    } catch (error) {
      rejected.push({ file: filename, reason: 'invalid_json', detail: error?.message || 'parse failed' });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    // Ignore non-Loki index/package/manifest JSON files cleanly during recursive tree scans.
    if (!raw.videoNo && !raw.video_no && !raw.lokiVersion && !raw.loki_version) continue;

    const versionStr = String(raw.lokiVersion || raw.loki_version || '');
    const versionCode = Number.isInteger(raw.lokiVersionCode)
      ? raw.lokiVersionCode
      : computeLokiVersionCode(versionStr);
    const approvalStatus = String(raw.approvalStatus || raw.approval_status || '').trim();
    const isWithdrawn = raw.withdrawn === true || Number(raw.withdrawn) === 1;

    if (isWithdrawn) {
      rejected.push({ file: filename, reason: 'withdrawn' });
      continue;
    }
    if (approvalStatus !== 'approved') {
      rejected.push({ file: filename, reason: 'not_approved', approvalStatus });
      continue;
    }
    if (versionCode < MIN_LOKI_VERSION_CODE) {
      rejected.push({ file: filename, reason: 'loki_version_below_min', versionCode });
      continue;
    }

    const videoNo = String(raw.videoNo || raw.video_no || '').trim();
    if (!/^[1-9]\d{0,19}$/.test(videoNo)) {
      rejected.push({ file: filename, reason: 'invalid_video_no' });
      continue;
    }

    const availWithdrawn = await store.DB.prepare(
      `SELECT 1 AS hit FROM cva_dayline_availability_state WHERE video_key IN (?, ?) AND availability_status = 'withdrawn' LIMIT 1`,
    ).bind(`chzzk:${videoNo}`, `summary:${videoNo}`).first();
    const vidWithdrawn = await store.DB.prepare(
      `SELECT 1 AS hit FROM dayline_archive_videos WHERE platform = 'chzzk' AND video_id = ? AND (playback_status = 'withdrawn' OR COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) = 1) LIMIT 1`,
    ).bind(videoNo).first();
    const curWithdrawn = await store.DB.prepare(
      `SELECT 1 AS hit FROM dayline_curations WHERE broadcast_key IN (?, ?) AND withdrawn = 1 LIMIT 1`,
    ).bind(`chzzk:${videoNo}`, String(raw.broadcastKey || `chzzk:${videoNo}`)).first();
    if (availWithdrawn || vidWithdrawn || curWithdrawn) {
      rejected.push({ file: filename, reason: 'withdrawn' });
      continue;
    }

    const approvedScenes = (Array.isArray(raw.scenes) ? raw.scenes : [])
      .filter((sc) => String(sc?.approvalStatus || sc?.approval_status || '').trim() === 'approved')
      .map((sc, idx) => {
        const cleanScene = sanitizeLokiPublicValue(sc);
        return {
          ...cleanScene,
          id: String(cleanScene.id || cleanScene.sceneId || `loki:${videoNo}:${idx + 1}`),
          originalVodId: videoNo,
          approvalStatus: 'approved',
        };
      });

    const sanitized = sanitizeLokiPublicValue(raw);
    if (Array.isArray(sanitized.scenes)) {
      sanitized.scenes = approvedScenes;
    }
    const channelId = String(sanitized.channelId || '');
    const metadataJson = JSON.stringify({
      ...sanitized,
      videoNo,
      channelId,
      url: String(sanitized.url || `https://chzzk.naver.com/video/${videoNo}`),
      lokiVersion: versionStr || '3.0.7.0',
      lokiVersionCode: versionCode,
      approvalStatus: 'approved',
      withdrawn: false,
    });
    const broadcastDate = String(sanitized.broadcastDate || sanitized.broadcast_date || '');
    const title = String(sanitized.title || '').trim() || `Loki ${videoNo}`;

    await store.DB.prepare(`
      INSERT INTO dayline_archive_summaries
        (video_no, channel_id, title, broadcast_date, metadata_json, catalogue_json)
      VALUES (?, ?, ?, ?, ?, '{}')
      ON CONFLICT(video_no) DO UPDATE SET
        channel_id = excluded.channel_id,
        title = excluded.title,
        broadcast_date = excluded.broadcast_date,
        metadata_json = excluded.metadata_json
    `).bind(
      videoNo,
      channelId,
      title,
      broadcastDate || null,
      metadataJson,
    ).run();

    if (approvedScenes.length) {
      const broadcastKey = String(sanitized.broadcastKey || `chzzk:${videoNo}`);
      await store.DB.prepare(`
        INSERT INTO dayline_curations
          (broadcast_key, channel_id, curation_source, display_title, scenes_json, withdrawn, updated_at)
        VALUES (?, ?, 'hybrid', ?, ?, 0, ?)
        ON CONFLICT(broadcast_key) DO UPDATE SET
          scenes_json = CASE
            WHEN dayline_curations.manager_locked = 1 OR dayline_curations.withdrawn = 1 THEN dayline_curations.scenes_json
            ELSE excluded.scenes_json
          END,
          display_title = CASE
            WHEN dayline_curations.manager_locked = 1 OR dayline_curations.withdrawn = 1 THEN dayline_curations.display_title
            ELSE COALESCE(NULLIF(dayline_curations.display_title, ''), excluded.display_title)
          END,
          updated_at = CASE
            WHEN dayline_curations.manager_locked = 1 OR dayline_curations.withdrawn = 1 THEN dayline_curations.updated_at
            ELSE excluded.updated_at
          END
      `).bind(
        broadcastKey,
        channelId || 'streamer',
        title,
        JSON.stringify(approvedScenes),
        nowIso,
      ).run();
    }

    imported += 1;
  }

  return { scanned: files.length, imported, rejected };
}
