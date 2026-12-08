import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { toKstDate, toKstIso } from './chzzk-sync.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { computeAndSaveQuantitativeCurations } from './vodmatch-lite.mjs';

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const delim = (clean.split(/\r?\n/, 1)[0] || '').includes('\t') && !(clean.split(/\r?\n/, 1)[0] || '').includes(',')
    ? '\t'
    : ',';
  for (let i = 0; i < clean.length; i += 1) {
    const c = clean[i];
    if (c === '"') {
      if (quoted && clean[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (quoted || !field) {
        quoted = !quoted;
      } else {
        field += '"';
      }
    } else if (!quoted && (c === delim || c === '\n' || c === '\r')) {
      row.push(field.trim());
      field = '';
      if (c !== delim) {
        if (c === '\r' && clean[i + 1] === '\n') i += 1;
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else {
      field += c;
    }
  }
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

function parseIntMetric(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
  const cleaned = String(raw).replace(/[,명\s]/g, '').trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function normalizeIsoClock(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{4}\.\d{2}\.\d{2}$/.test(s)) return s.replaceAll('.', '-');
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
    const withSec = s.length === 16 ? `${s}:00` : s;
    return withSec.replace(/\s+/, 'T') + '+09:00';
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? toKstIso(ms) : '';
}

function pickField(obj, keys) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== '') {
      return obj[k];
    }
  }
  return null;
}

export function normalizeLiveStatsRecords(rawInput, { format = 'auto' } = {}) {
  let rowsIn = [];
  let resolvedFormat = format;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.replace(/^\uFEFF/, '').trim();
    if (!trimmed) return [];
    if (resolvedFormat === 'json' || (resolvedFormat === 'auto' && (trimmed.startsWith('[') || trimmed.startsWith('{')))) {
      resolvedFormat = 'json';
      const parsed = JSON.parse(trimmed);
      rowsIn = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.records) ? parsed.records : (Array.isArray(parsed?.streams) ? parsed.streams : []));
    } else {
      resolvedFormat = 'csv';
      const grid = parseCsvRows(trimmed);
      if (grid.length < 2) return [];
      const headers = grid[0].map((h) => String(h || '').trim());
      rowsIn = grid.slice(1).map((vals) => {
        const obj = {};
        headers.forEach((h, idx) => {
          obj[h] = vals[idx] ?? '';
          obj[h.toLowerCase().replace(/[\s_-]+/g, '')] = vals[idx] ?? '';
        });
        return obj;
      });
    }
  } else if (Array.isArray(rawInput)) {
    resolvedFormat = 'json';
    rowsIn = rawInput;
  } else if (rawInput && typeof rawInput === 'object') {
    resolvedFormat = 'json';
    rowsIn = Array.isArray(rawInput.records) ? rawInput.records : (Array.isArray(rawInput.streams) ? rawInput.streams : []);
  }

  const out = [];
  for (const row of rowsIn) {
    if (!row || typeof row !== 'object') continue;
    const rawStart = pickField(row, ['startAt', 'startedAt', 'startDate', 'liveOpenDate', 'start', 'startat', 'startedat', 'startdate', 'liveopendate', '시작(KST)', '시작시간', '시작일시', '시작']);
    const rawEnd = pickField(row, ['endAt', 'endedAt', 'endDate', 'updatedAt', 'end', 'endat', 'enddate', '종료(KST)', '종료시간', '종료일시', '종료']);
    const rawDate = pickField(row, ['localDate', 'broadcastDate', 'date', 'broadcastdate', '방송일', '날짜']);
    const startAt = rawStart ? normalizeIsoClock(rawStart) : '';
    const endAt = rawEnd ? normalizeIsoClock(rawEnd) : '';
    const localDate = (rawDate ? normalizeIsoClock(rawDate).slice(0, 10) : '')
      || (startAt.length >= 10 ? (toKstDate(startAt) || startAt.slice(0, 10)) : '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) continue;

    const peakViewers = parseIntMetric(pickField(row, [
      'peakViewers', 'maxViewers', 'peak', 'peak_viewers', 'max_viewers', 'peakviewers', 'maxviewers',
      '최고시청자', '최고 시청자', '최고동접', '최대시청자', '최대 시청자', '최대동접',
    ]));
    const avgViewers = parseIntMetric(pickField(row, [
      'avgViewers', 'averageViewers', 'avg', 'avg_viewers', 'average_viewers', 'avgviewers', 'averageviewers',
      '평균시청자', '평균 시청자', '평균동접',
    ]));
    const title = String(pickField(row, ['title', 'name', 'liveTitle', 'broadcastTitle', '제목', '방송제목']) || '').trim();
    const category = String(pickField(row, ['category', 'game', 'liveCategory', '카테고리', '게임']) || '').trim();
    const rawChanges = Array.isArray(row.changes)
      ? row.changes
      : (Array.isArray(row.snapshots) ? row.snapshots.map((s) => ({
          at: normalizeIsoClock(s.createdAt || s.at),
          title: String(s.name || s.title || '').trim(),
          category: String(s.category || '').trim(),
        })) : []);
    const changes = rawChanges
      .filter((c) => c && (c.title || c.category))
      .slice(0, 120);

    if (peakViewers == null && avgViewers == null && !changes.length) continue;
    out.push({
      localDate,
      startAt: startAt || `${localDate}T00:00:00+09:00`,
      endAt: endAt || '',
      peakViewers,
      avgViewers,
      title,
      category,
      changes,
      sourceFormat: resolvedFormat,
    });
  }
  return out;
}

export async function importLiveStats(workspaceDir, {
  inputPath = '',
  payload = null,
  store: externalStore = null,
  skipRecompute = false,
  rootDir = undefined,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
  const channelId = wsCfg?.streamer?.channelId || 'streamer';
  const nowIso = new Date(nowMs).toISOString();

  let records = [];
  if (payload != null) {
    records = normalizeLiveStatsRecords(payload);
  } else {
    if (!inputPath) throw new Error('LIVE_STATS_INPUT_REQUIRED');
    const text = await readFile(inputPath, 'utf8');
    const ext = extname(inputPath).toLowerCase();
    const format = ext === '.json' ? 'json' : (ext === '.csv' || ext === '.tsv' ? 'csv' : 'auto');
    records = normalizeLiveStatsRecords(text, { format });
  }

  const store = externalStore || await openDaylineStore(workspaceDir, { rootDir });
  try {
    const { results: dbRecs } = await store.DB.prepare(
      `SELECT source, record_id, local_date, start_at, end_at, details_json FROM broadcast_records WHERE local_date IS NOT NULL ORDER BY start_at ASC`
    ).all();

    let importedRows = 0;
    const updatedRecordKeys = new Set();

    await store.withTransaction(async () => {
      for (const rec of records) {
        await store.DB.prepare(`
          INSERT INTO cva_dayline_imported_live_stats
            (channel_id, local_date, start_at, end_at, peak_viewers, avg_viewers, title, category, changes_json, source_format, imported_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(channel_id, local_date, start_at) DO UPDATE SET
            end_at = CASE WHEN excluded.end_at <> '' THEN excluded.end_at ELSE cva_dayline_imported_live_stats.end_at END,
            peak_viewers = COALESCE(excluded.peak_viewers, cva_dayline_imported_live_stats.peak_viewers),
            avg_viewers = COALESCE(excluded.avg_viewers, cva_dayline_imported_live_stats.avg_viewers),
            title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE cva_dayline_imported_live_stats.title END,
            category = CASE WHEN excluded.category <> '' THEN excluded.category ELSE cva_dayline_imported_live_stats.category END,
            changes_json = CASE WHEN excluded.changes_json <> '[]' THEN excluded.changes_json ELSE cva_dayline_imported_live_stats.changes_json END,
            imported_at = excluded.imported_at
        `).bind(
          channelId,
          rec.localDate,
          rec.startAt,
          rec.endAt,
          rec.peakViewers,
          rec.avgViewers,
          rec.title,
          rec.category,
          JSON.stringify(rec.changes),
          rec.sourceFormat,
          nowIso,
        ).run();
        importedRows += 1;

        const rStartMs = Date.parse(rec.startAt);
        const rEndMs = Date.parse(rec.endAt || rec.startAt);
        const hasExactRange = Number.isFinite(rStartMs) && !rec.startAt.endsWith('T00:00:00+09:00');
        const candidates = (dbRecs || []).filter((b) => {
          if (hasExactRange) {
            const bs = Date.parse(b.start_at);
            const be = Date.parse(b.end_at || b.start_at);
            if (Number.isFinite(bs) && Number.isFinite(be)) {
              const effEnd = Number.isFinite(rEndMs) && rEndMs > rStartMs ? rEndMs : rStartMs + 3_600_000;
              if (rStartMs < be + 1_800_000 && effEnd > bs - 1_800_000) return true;
            }
          }
          return b.local_date === rec.localDate;
        });
        if (!candidates.length) continue;
        // Prefer longest broadcast on local_date if exact time overlap wasn't provided
        candidates.sort((a, b) => {
          const da = (Date.parse(a.end_at) - Date.parse(a.start_at)) || 0;
          const db = (Date.parse(b.end_at) - Date.parse(b.start_at)) || 0;
          return db - da;
        });
        const target = candidates[0];
        let details = {};
        try { details = JSON.parse(target.details_json || '{}'); } catch { details = {}; }
        const prevMetrics = (details.metrics && typeof details.metrics === 'object') ? details.metrics : {};
        const nextMetrics = { ...prevMetrics };
        const prevPeak = Number(prevMetrics?.peakViewers?.value ?? details.peakViewers ?? 0) || 0;
        const prevAvg = Number(prevMetrics?.averageViewers?.value ?? details.averageViewers ?? 0) || 0;
        const peakVal = Math.max(prevPeak, rec.peakViewers || 0) || null;
        const avgVal = Math.max(prevAvg, rec.avgViewers || 0) || null;
        if (peakVal) {
          nextMetrics.peakViewers = {
            platform: 'CHZZK',
            provider: 'CHZZK Live',
            metricType: '최고 동시 시청자',
            kind: 'peak_viewers',
            unit: 'viewers',
            comparisonGroup: 'candidate-contract:peakViewers',
            coverage: {
              scope: 'provider_recorded_session',
              status: 'provider_completeness_unknown',
            },
            ...(prevMetrics.peakViewers || {}),
            value: peakVal,
            observedAt: nowIso,
            sourceId: 'imported_live_stats',
            sourceIds: ['imported_live_stats'],
          };
        }
        if (avgVal) {
          nextMetrics.averageViewers = {
            platform: 'CHZZK',
            provider: 'CHZZK Live',
            metricType: '평균 동시 시청자',
            kind: 'average_viewers',
            unit: 'viewers',
            comparisonGroup: 'candidate-contract:averageViewers',
            coverage: {
              scope: 'provider_recorded_session',
              status: 'provider_completeness_unknown',
            },
            ...(prevMetrics.averageViewers || {}),
            value: avgVal,
            observedAt: nowIso,
            sourceId: 'imported_live_stats',
            sourceIds: ['imported_live_stats'],
          };
        }
        const prevChanges = Array.isArray(details.changes) ? details.changes : [];
        const mergedChanges = prevChanges.length >= rec.changes.length ? prevChanges : rec.changes;
        const nextDetails = {
          ...details,
          ...(peakVal ? { peakViewers: peakVal } : {}),
          ...(avgVal ? { averageViewers: avgVal } : {}),
          ...(mergedChanges.length ? { changes: mergedChanges } : {}),
          ...(Object.keys(nextMetrics).length ? { metrics: nextMetrics } : {}),
        };
        target.details_json = JSON.stringify(nextDetails);
        await store.DB.prepare(
          `UPDATE broadcast_records SET details_json = ?, updated_at = ? WHERE source = ? AND record_id = ?`
        ).bind(target.details_json, nowIso, target.source, target.record_id).run();
        updatedRecordKeys.add(`${target.source}:${target.record_id}`);
      }
    });

    const quant = skipRecompute
      ? null
      : await computeAndSaveQuantitativeCurations(store, {
          channelId,
          nowMs,
          workspaceDir,
          rootDir,
        });

    return {
      ok: true,
      importedRows,
      matchedBroadcasts: updatedRecordKeys.size,
      quantitative: quant,
    };
  } finally {
    if (!externalStore) store.close();
  }
}
