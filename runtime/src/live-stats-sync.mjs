import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { importLiveStats, normalizeLiveStatsRecords } from './live-stats-import.mjs';
import { resolveWorkspacePaths } from './store.mjs';

const DEFAULT_TIMEOUT_MS = 8000;
const CHALLENGE_BODY_RE = /Vercel Security Checkpoint|cf-turnstile|challenges\.cloudflare\.com\/turnstile|Just a moment|Checking your browser|__cf_chl|challenge-platform|g-recaptcha|hcaptcha|captcha/i;

function isGatedOrBlockedResponse(res, bodyText = '') {
  const status = Number(res?.status || 0);
  if ([401, 403, 429, 503].includes(status)) {
    return { gated: true, reason: `http_${status}` };
  }
  const cfMitigated = typeof res?.headers?.get === 'function' ? String(res.headers.get('cf-mitigated') || '') : '';
  if (cfMitigated) {
    return { gated: true, reason: `cf_mitigated_${cfMitigated}` };
  }
  if (CHALLENGE_BODY_RE.test(bodyText.slice(0, 16384))) {
    return { gated: true, reason: 'challenge_gate_detected' };
  }
  return { gated: false, reason: '' };
}

function stripHtmlTags(raw) {
  return String(raw || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function findStreamArraysInObject(root, maxDepth = 7) {
  const out = [];
  const seen = new Set();
  const stack = [{ node: root, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node) || depth > maxDepth) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      const candidates = node.filter((item) => item && typeof item === 'object' && !Array.isArray(item) && (
        item.startedAt !== undefined || item.startAt !== undefined || item.liveOpenDate !== undefined
        || item.broadcastDate !== undefined || item.date !== undefined || item.startDate !== undefined
      ) && (
        item.peakViewers !== undefined || item.maxViewerCount !== undefined || item.peak_viewers !== undefined
        || item.concurrentPeak !== undefined || item.viewerPeak !== undefined || item.avgViewers !== undefined
        || item.averageViewers !== undefined || item.averageViewerCount !== undefined
      ));
      if (candidates.length) out.push(...candidates);
      for (const item of node) {
        if (item && typeof item === 'object') stack.push({ node: item, depth: depth + 1 });
      }
      continue;
    }
    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') stack.push({ node: val, depth: depth + 1 });
    }
  }
  return out;
}

function extractRecordsFromHtmlTables(html) {
  const tables = String(html || '').match(/<table\b[\s\S]*?<\/table>/gi) || [];
  const extracted = [];
  for (const tbl of tables) {
    const rowMatches = tbl.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
    if (rowMatches.length < 2) continue;
    const grid = rowMatches.map((tr) => {
      const cells = tr.match(/<t[hd]\b[^>]*>[\s\S]*?<\/t[hd]>/gi) || [];
      return cells.map((cell) => stripHtmlTags(cell));
    }).filter((r) => r.some(Boolean));
    if (grid.length < 2) continue;
    const headers = grid[0];
    const headerIdx = { date: -1, start: -1, end: -1, title: -1, category: -1, peak: -1, avg: -1 };
    headers.forEach((h, idx) => {
      const norm = h.toLowerCase().replace(/\s+/g, '');
      if (headerIdx.start < 0 && /(?:시작|started|startat|broadcasttime)/.test(norm)) headerIdx.start = idx;
      else if (headerIdx.date < 0 && /(?:방송일|날짜|일시|date|day)/.test(norm)) headerIdx.date = idx;
      if (headerIdx.end < 0 && /(?:종료|ended|endat)/.test(norm)) headerIdx.end = idx;
      if (headerIdx.title < 0 && /(?:제목|방제|방송명|title|name)/.test(norm)) headerIdx.title = idx;
      if (headerIdx.category < 0 && /(?:카테고리|게임|category|game)/.test(norm)) headerIdx.category = idx;
      if (headerIdx.peak < 0 && /(?:최고|최대|피크|동접|peak|maxviewer|max)/.test(norm)) headerIdx.peak = idx;
      if (headerIdx.avg < 0 && /(?:평균|avg|average)/.test(norm)) headerIdx.avg = idx;
    });
    if ((headerIdx.date < 0 && headerIdx.start < 0) || (headerIdx.peak < 0 && headerIdx.avg < 0)) continue;
    for (const cells of grid.slice(1)) {
      const rowObj = {};
      if (headerIdx.date >= 0 && cells[headerIdx.date]) rowObj.date = cells[headerIdx.date];
      if (headerIdx.start >= 0 && cells[headerIdx.start]) rowObj.startedAt = cells[headerIdx.start];
      if (headerIdx.end >= 0 && cells[headerIdx.end]) rowObj.endedAt = cells[headerIdx.end];
      if (headerIdx.title >= 0 && cells[headerIdx.title]) rowObj.title = cells[headerIdx.title];
      if (headerIdx.category >= 0 && cells[headerIdx.category]) rowObj.category = cells[headerIdx.category];
      if (headerIdx.peak >= 0 && cells[headerIdx.peak]) rowObj.peakViewers = cells[headerIdx.peak];
      if (headerIdx.avg >= 0 && cells[headerIdx.avg]) rowObj.avgViewers = cells[headerIdx.avg];
      extracted.push(rowObj);
    }
  }
  return extracted;
}

export function parsePublicLiveStatsPayload(rawText, { contentType = '' } = {}) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return { gated: false, rows: [] };
  if (CHALLENGE_BODY_RE.test(trimmed.slice(0, 16384))) {
    return { gated: true, reason: 'challenge_gate_detected', rows: [] };
  }
  const looksJson = /json/i.test(contentType) || trimmed.startsWith('[') || trimmed.startsWith('{');
  if (looksJson) {
    try {
      const parsed = JSON.parse(trimmed);
      const direct = Array.isArray(parsed)
        ? parsed
        : (parsed?.streams || parsed?.history || parsed?.broadcasts || parsed?.data || parsed?.items || parsed?.records || null);
      const list = Array.isArray(direct) ? direct : findStreamArraysInObject(parsed);
      return { gated: false, rows: normalizeLiveStatsRecords(list, { format: 'json' }) };
    } catch {
      return { gated: false, rows: [] };
    }
  }
  const looksHtml = /html/i.test(contentType) || /^(?:<!doctype|<html|<head|<body|<div|<table|<script)/i.test(trimmed) || /<html[\s>]/i.test(trimmed);
  if (looksHtml) {
    const rawCandidates = [];
    // 1. __NEXT_DATA__ SSR payload
    const nextDataMatch = trimmed.match(/<script\b[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextDataMatch) {
      try {
        rawCandidates.push(...findStreamArraysInObject(JSON.parse(nextDataMatch[1])));
      } catch {
        // Ignore malformed script JSON and continue to table/RSC parsers.
      }
    }
    // 2. Embedded application/json scripts (JSON-LD / hydration islands), skipping __NEXT_DATA__ already parsed above
    const jsonScripts = trimmed.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi);
    for (const m of jsonScripts) {
      const attrs = m[1] || '';
      if (!/type\s*=\s*["']application\/json["']/i.test(attrs) || /\bid\s*=\s*["']__NEXT_DATA__["']/i.test(attrs)) continue;
      try {
        rawCandidates.push(...findStreamArraysInObject(JSON.parse(m[2])));
      } catch {
        // Ignore individual non-stream JSON blobs.
      }
    }
    // 3. RSC flight pushes containing viewer arrays
    const rscPushes = trimmed.matchAll(/self\.__next_f\.push\(\[\s*\d+\s*,\s*"([\s\S]*?)"\s*\]\)/g);
    for (const m of rscPushes) {
      if (!/peakViewers|maxViewerCount|concurrentPeak|averageViewerCount|avgViewers/i.test(m[1])) continue;
      try {
        const unescaped = JSON.parse(`"${m[1]}"`);
        const jsonSliceMatch = unescaped.match(/(\[[\s\S]*?\]|\{[\s\S]*\})/);
        if (jsonSliceMatch) {
          rawCandidates.push(...findStreamArraysInObject(JSON.parse(jsonSliceMatch[1])));
        }
      } catch {
        // Best-effort RSC parse only.
      }
    }
    if (rawCandidates.length) {
      const normalized = normalizeLiveStatsRecords(rawCandidates, { format: 'json' });
      if (normalized.length) return { gated: false, rows: normalized };
    }
    // 4. SSR HTML tables
    const tableRows = extractRecordsFromHtmlTables(trimmed);
    if (tableRows.length) {
      return { gated: false, rows: normalizeLiveStatsRecords(tableRows, { format: 'json' }) };
    }
    return { gated: false, rows: [] };
  }
  if (/csv|tab-separated/i.test(contentType) || /(?:시작|방송일|date|peak|max|viewers)/i.test(trimmed.split(/\r?\n/, 1)[0] || '')) {
    return { gated: false, rows: normalizeLiveStatsRecords(trimmed, { format: 'csv' }) };
  }
  return { gated: false, rows: [] };
}

export function buildPublicLiveStatsSources(channelId, options = {}) {
  const safeId = encodeURIComponent(String(channelId || '').trim());
  const providerUrls = options?.providerUrls || {};
  const explicitUrl = String(options?.liveStatsUrl || '').trim();
  const defs = [];
  if (explicitUrl) {
    defs.push({ provider: 'custom', url: explicitUrl });
  }
  defs.push(
    {
      provider: 'softcon',
      url: providerUrls.softcon || `https://viewership.softcon.co.kr/channel/chzzk/${safeId}`,
    },
    {
      provider: 'softberry',
      url: providerUrls.softberry || `https://softberry.kr/chzzk/channel/${safeId}`,
    },
    {
      provider: 'chhez',
      url: providerUrls.chhez || `https://chhez.org/channel/chzzk/${safeId}?tab=history`,
    },
  );
  return defs;
}

/**
 * Best-effort read-only sync of public historical live viewer stats.
 * Parses public SSR HTML / Next.js hydration / JSON / CSV endpoints and stops
 * immediately on HTTP 401/403/429/503, CAPTCHA, Vercel/Cloudflare gates, or network failures.
 */
export async function syncExternalLiveStats({
  workspaceDir,
  channelId = '',
  providers = ['softcon', 'softberry', 'chhez', 'custom'],
  providerUrls = {},
  liveStatsUrl = '',
  liveStatsFile = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  store = null,
  skipRecompute = false,
  rootDir = undefined,
  nowMs = Date.now(),
  logger = null,
} = {}) {
  let resolvedChannelId = String(channelId || '').trim();
  let configLiveStatsUrl = String(liveStatsUrl || '').trim();
  if (workspaceDir && (!resolvedChannelId || !configLiveStatsUrl)) {
    const paths = resolveWorkspacePaths(workspaceDir);
    if (existsSync(paths.configPath)) {
      try {
        const cfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
        if (!resolvedChannelId) resolvedChannelId = String(cfg?.streamer?.channelId || '').trim();
        if (!configLiveStatsUrl) configLiveStatsUrl = String(cfg?.collector?.liveStatsUrl || '').trim();
      } catch {
        // Ignore unreadable optional config fields.
      }
    }
  }

  const collected = [];
  const providerResults = [];
  const localFile = String(liveStatsFile || '').trim();
  if (localFile && existsSync(localFile)) {
    try {
      const raw = await readFile(localFile, 'utf8');
      const parsed = parsePublicLiveStatsPayload(raw, {
        contentType: localFile.endsWith('.json') ? 'application/json' : (localFile.endsWith('.html') ? 'text/html' : 'text/csv'),
      });
      if (parsed.rows.length) {
        collected.push(...parsed.rows);
        providerResults.push({ provider: 'local_file', ok: true, skipped: false, status: 'fetched', fetchedRows: parsed.rows.length });
      }
    } catch (err) {
      providerResults.push({ provider: 'local_file', ok: false, skipped: true, status: 'unavailable_or_gated', reason: err?.message || 'file_read_error' });
    }
  }

  if (!collected.length && (!resolvedChannelId || typeof fetchImpl !== 'function')) {
    return {
      ok: false,
      skipped: true,
      status: 'unavailable_or_gated',
      importedRows: 0,
      matchedBroadcasts: 0,
      providerResults,
      fallbackReason: !resolvedChannelId ? 'missing_channel_id' : 'fetch_unavailable',
    };
  }

  const wanted = new Set(Array.isArray(providers) ? providers : ['softcon', 'softberry', 'chhez', 'custom']);
  const endpoints = resolvedChannelId && typeof fetchImpl === 'function'
    ? buildPublicLiveStatsSources(resolvedChannelId, { providerUrls, liveStatsUrl: configLiveStatsUrl }).filter((ep) => wanted.has(ep.provider))
    : [];

  for (const ep of endpoints) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    try {
      const res = await fetchImpl(ep.url, {
        method: 'GET',
        headers: {
          Accept: 'text/html, application/json;q=0.95, text/csv;q=0.9, text/plain;q=0.5',
          'User-Agent': 'Mozilla/5.0 (compatible; CVA-Dayline/1.0)',
        },
        signal: ctrl.signal,
      });
      const bodyText = typeof res?.text === 'function' ? await res.text() : '';
      const gate = isGatedOrBlockedResponse(res, bodyText);
      if (gate.gated) {
        providerResults.push({ provider: ep.provider, ok: false, skipped: true, status: 'unavailable_or_gated', reason: gate.reason });
        continue;
      }
      if (!res?.ok) {
        providerResults.push({ provider: ep.provider, ok: false, skipped: true, status: 'unavailable_or_gated', reason: `http_${res?.status || 0}` });
        continue;
      }
      const cType = typeof res?.headers?.get === 'function' ? String(res.headers.get('content-type') || '') : '';
      const parsed = parsePublicLiveStatsPayload(bodyText, { contentType: cType });
      if (parsed.gated) {
        providerResults.push({ provider: ep.provider, ok: false, skipped: true, status: 'unavailable_or_gated', reason: parsed.reason || 'challenge_gate_detected' });
        continue;
      }
      if (!parsed.rows.length) {
        providerResults.push({ provider: ep.provider, ok: false, skipped: true, status: 'empty_or_unrecognized', reason: 'no_valid_records' });
        continue;
      }
      collected.push(...parsed.rows);
      providerResults.push({ provider: ep.provider, ok: true, skipped: false, status: 'fetched', fetchedRows: parsed.rows.length });
    } catch (err) {
      const reason = err?.name === 'AbortError' ? 'timeout' : (err?.message || 'network_error');
      if (typeof logger === 'function') logger(`live-stats-sync ${ep.provider}: ${reason}`);
      providerResults.push({ provider: ep.provider, ok: false, skipped: true, status: 'unavailable_or_gated', reason });
    } finally {
      clearTimeout(timer);
    }
  }

  if (!collected.length) {
    const reason = providerResults.map((r) => `${r.provider}:${r.reason}`).join(', ') || 'no_providers_enabled';
    return {
      ok: false,
      skipped: true,
      status: 'unavailable_or_gated',
      importedRows: 0,
      matchedBroadcasts: 0,
      providerResults,
      fallbackReason: reason,
    };
  }

  const imported = await importLiveStats(workspaceDir, {
    payload: collected,
    store,
    skipRecompute,
    rootDir,
    nowMs,
  });

  return {
    ok: true,
    skipped: false,
    status: 'synced',
    importedRows: imported.importedRows,
    matchedBroadcasts: imported.matchedBroadcasts,
    providerResults,
    fallbackReason: null,
  };
}
