import { readChhezBrowser } from './chhez-browser.mjs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { broadcastTimestamp as timestamp, parseExplicitOfficialReplayDates, toKstDate, toKstIso } from './chzzk-sync.mjs';
import { resolveRuntimeLayout } from './deps.mjs';
import { hashWithdrawnKey } from './store.mjs';

const MAX_BYTES = 4_000_000;
const historyUrl = id => `https://chhez.org/channel/chzzk/${id}?tab=history`;

// Read the same public payload as the schedule browser export, without executing scripts,
// using a browser profile, following redirects or trying alternate routes on failure.
async function readPublicPage(url, channelId, fetchFn) {
  const response = await fetchFn(url, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (response.status !== 200 || response.headers.get('cf-mitigated') ||
      !response.headers.get('content-type')?.includes('text/html')) {
    await response.body?.cancel();
    throw new Error(response.status === 429 ? 'PUBLIC_HISTORY_RATE_LIMITED' : 'PUBLIC_HISTORY_UNAVAILABLE');
  }
  let html = '', bytes = 0;
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('PUBLIC_HISTORY_LIMIT');
    html += decoder.decode(chunk, { stream: true });
  }
  html += decoder.decode();
  return parsePublicPage(html, channelId);
}

function parsePublicPage(html, channelId) {
  if (/Vercel Security Checkpoint|cf-turnstile|__cf_chl|captcha|Just a moment/i.test(html.slice(0, 16_384))) {
    throw new Error('PUBLIC_HISTORY_UNAVAILABLE');
  }
  const chunks = [];
  for (const [, payload] of html.matchAll(/<script\b[^>]*>\s*self\.__next_f\.push\(([^<]*)\)\s*;?\s*<\/script>/gi)) {
    const packet = JSON.parse(payload);
    if (packet[0] === 1 && typeof packet[1] === 'string') chunks.push(packet[1]);
  }
  const years = new Map();
  for (const line of chunks.join('').split('\n')) {
    if (!/^[\da-f]+:[[{]/.test(line)) continue;
    const pending = [JSON.parse(line.slice(line.indexOf(':') + 1))];
    while (pending.length) {
      const node = pending.pop();
      if (node.platform === 'chzzk' && node.platformId === channelId &&
          Number.isInteger(node.year) && Array.isArray(node.streams)) {
        const prior = years.get(node.year);
        if (prior && JSON.stringify(prior.streams) !== JSON.stringify(node.streams)) {
          throw new Error('PUBLIC_HISTORY_CONFLICT');
        }
        years.set(node.year, node);
        continue;
      }
      for (const child of Object.values(node)) if (child && typeof child === 'object') pending.push(child);
    }
  }
  if (!years.size) throw new Error('PUBLIC_HISTORY_MISSING');
  return [...years.values()];
}

function toRecord(stream, year, normalizeRecords) {
  const start = timestamp(stream?.startedAt), finish = timestamp(stream?.updatedAt);
  if (stream?.isLive !== false || !(finish > start) || Number(toKstDate(start).slice(0, 4)) !== year ||
      !/^\d{1,32}$/.test(stream.streamId) || (stream.startKey !== undefined && timestamp(stream.startKey) !== start) ||
      typeof stream.name !== 'string' || typeof (stream.category ?? '') !== 'string') return null;
  const points = new Map();
  if (Array.isArray(stream.snapshots)) {
    for (const [index, point] of stream.snapshots.entries()) {
      let time = timestamp(point?.createdAt);
      // The first category observation has minute precision and can precede
      // the exact channel start. Only carry the same stream's opening title.
      if (time < start && index === 0 && point.name === stream.name && time % 60000 === 0 &&
          start - time < 5 * 60000) time = start;
      if (!(time >= start && time < finish) || typeof point.name !== 'string' ||
          typeof (point.category ?? '') !== 'string') continue;
      const at = toKstIso(time), title = point.name.trim(), category = (point.category ?? '').trim();
      if (!title || title.length > 500 || category.length > 120) continue;
      const prior = points.get(at);
      if (prior && (prior.title !== title || prior.category !== category)) return null;
      points.set(at, { at, title, category });
    }
  }
  const changes = [...points.values()].sort((a,b) => a.at.localeCompare(b.at))
    .filter((p,i,all) => !i || p.title !== all[i-1].title || p.category !== all[i-1].category);
  if (changes.length > 160) return null;
  const [record] = normalizeRecords([{
    source: 'collector', startAt: toKstIso(start), endAt: toKstIso(finish), title: stream.name,
    category: stream.category ?? '', changes,
  }]);
  return { ...record, streamId: String(stream.streamId) };
}

export async function preparePublicHistory({
  channelId, from, end, fetchFn = globalThis.fetch, historyFile = 'chhez', nowMs = Date.now(), rootDir,
  toolsDir, browserReader = fetchFn === globalThis.fetch ? readChhezBrowser : null,
}) {
  if (!/^[a-f0-9]{32}$/i.test(channelId) || toKstDate(from) !== from || toKstDate(end) !== end ||
      !from || !end || from > end || !Number.isFinite(nowMs)) throw new Error('INVALID_HISTORY_TARGET');
  const url = historyUrl(channelId);
  const { normalizeRecords, parseBroadcastCsv } = await import(pathToFileURL(
    join(resolveRuntimeLayout(rootDir).viewerTemplateDir, 'records.js'),
  ).href);
  const result = {
    channelId, from, end, source: 'chhez', records: [], skipped: 0, warnings: [], fetched: 0, status: 'empty',
    diagnostics: { stage: 'init', reader: null, rawYearCount: 0, rawStreamCount: 0, csvRows: 0, csvMatched: 0, failureReason: null },
  };
  let years, csvIndex, csvYear;
  if (/^https?:/i.test(historyFile) && historyFile !== url) throw new Error('INVALID_HISTORY_TARGET');
  if (historyFile === 'chhez' || historyFile === url) {
    try {
      let page = null;
      if (browserReader) {
        try {
          page = await browserReader(channelId, toolsDir);
        } catch (browserErr) {
          if (['PUBLIC_HISTORY_RATE_LIMITED', 'PUBLIC_HISTORY_MISSING', 'PUBLIC_HISTORY_UNAVAILABLE'].includes(browserErr?.message)) {
            throw browserErr;
          }
          result.warnings.push('CSV를 내려받을 브라우저 도구를 실행하지 못해 공개 페이지를 직접 조회합니다.');
          page = null;
        }
      }
      if (!page && browserReader && !result.warnings.length) {
        result.warnings.push('CSV를 내려받을 브라우저 도구가 없어 공개 페이지를 직접 조회합니다. 브라우저 준비에 필요한 네트워크와 실행 권한을 확인하세요.');
      }
      years = page ? parsePublicPage(page.html, channelId) : await readPublicPage(url, channelId, fetchFn);
      result.reader = page ? 'browser' : 'http';
      result.diagnostics.stage = 'parsed_page';
      result.diagnostics.reader = result.reader;
      result.diagnostics.rawYearCount = Array.isArray(years) ? years.length : 0;
      result.diagnostics.rawStreamCount = Array.isArray(years) ? years.reduce((sum, y) => sum + (Array.isArray(y?.streams) ? y.streams.length : 0), 0) : 0;
      if (page?.csv) {
        try {
          const csv = parseBroadcastCsv(page.csv);
          csvIndex = new Map(csv.records.map(record => [record.startAt, record]));
          // A download can cover only the selected year. A partial or mixed
          // file cannot establish a year boundary for the other page models.
          const yearsInCsv = new Set(csv.records.map(row => Number(row.date.slice(0,4))));
          if (!csv.skipped.length && yearsInCsv.size === 1) csvYear = yearsInCsv.values().next().value;
          result.csvRows = csv.records.length + csv.skipped.length;
          result.csvMatched = 0;
          result.diagnostics.csvRows = result.csvRows;
        } catch {
          result.diagnostics.failureReason = 'csv_parse_failed';
          result.warnings.push('CSV 형식을 확인하지 못해 공개 방송기록의 종료된 방송만 사용했습니다.');
        }
      } else if (page) {
        result.warnings.push('CSV를 받지 못해 같은 페이지의 공개 방송기록만 사용했습니다.');
      }
    } catch (error) {
      result.status = error.message === 'PUBLIC_HISTORY_RATE_LIMITED'
        ? 'limited'
        : (error.message === 'PUBLIC_HISTORY_MISSING' ? 'no_channel_data' : 'unavailable');
      result.diagnostics.stage = 'fetch_or_parse';
      result.diagnostics.failureReason = error.message || result.status;
      const cause = result.status === 'limited'
        ? 'Chhez 조회 횟수 제한으로 공개 이력을 가져오지 못했습니다 (HTTP 429).'
        : (result.status === 'no_channel_data'
            ? 'Chhez에 해당 채널의 공개 방송 이력이 아직 등록되지 않았습니다.'
            : 'Chhez 공개 이력을 확인할 수 없어 건너뛰었습니다.');
      result.warnings.push(cause + ' 채널의 CSV나 JSON 내보내기 파일로 보완할 수 있습니다.');
      return result;
    }
  } else {
    const info = await stat(historyFile);
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('INVALID_HISTORY_FILE');
    const text = (await readFile(historyFile, 'utf8')).replace(/^\uFEFF/, '');
    if (/\.csv$/i.test(historyFile)) {
      const csv = parseBroadcastCsv(text);
      result.source = 'csv';
      result.warnings.push('CSV에는 채널 식별자가 없어 지정한 채널의 기록으로 읽었습니다.');
      result.skipped += csv.skipped.length;
      result.records = csv.records;
    } else {
      const data = JSON.parse(text);
      years = data.exports ?? [data];
      if (!Array.isArray(years) || !years.length || !years.every(row =>
        row?.schema === 'chzz-schedule.chhez-export.v1' && row.sourceUrl === url &&
        row.channelId === channelId && Number.isInteger(row.year) && Array.isArray(row.streams) &&
        (!row.platform || row.platform === 'chzzk') && Number.isSafeInteger(row.checkedAtMs) &&
        row.checkedAtMs > 0 && row.checkedAtMs <= nowMs)) throw new Error('INVALID_CHHEZ_EXPORT');
    }
  }
  for (const { year, streams, checkedAtMs = nowMs } of years ?? []) {
    if (streams.length > 5000) throw new Error('PUBLIC_HISTORY_LIMIT');
    for (const item of streams) {
      let record;
      try {
        record = toRecord(item, year, normalizeRecords);
      } catch (error) {
        if (!error.message.startsWith('INVALID_')) throw error;
      }
      if (!record || Date.parse(record.endAt) > checkedAtMs) {
        result.skipped++;
        continue;
      }
      // The CSV can include a still-live row with a provisional end. Only the channel
      // model identifies completed sessions and supplies per-title timestamps.
      // Other years must still come from the very same channel's page, with
      // a closed session and explicit start and end checked by toRecord.
      if (csvIndex && (!csvYear || year === csvYear)) {
        const csv = csvIndex.get(record.startAt);
        if (!csv || csv.endAt !== record.endAt || csv.title !== record.title || csv.category !== record.category) {
          result.skipped++;
          continue;
        }
        // Preserve the validated CSV row fields and attach only the session evidence.
        record = { ...csv, source: 'collector', streamId: record.streamId, changes: record.changes };
        result.csvMatched++;
      }
      result.records.push(record);
    }
  }
  result.records = result.records.filter(r => {
    if (r.date >= from && r.date <= end && Date.parse(r.endAt) <= nowMs) return true;
    result.skipped++;
    return false;
  });
  if (csvIndex && !result.csvMatched && years.some(y => y.streams.some(s => s.isLive === false))) {
    result.status = 'unavailable';
    result.diagnostics.stage = 'csv_reconcile';
    result.diagnostics.failureReason = 'csv_mismatch';
    result.records = [];
    result.warnings.push('CSV와 공개 방송기록이 일치하지 않아 외부 이력을 적용하지 않았습니다.');
    return result;
  }
  result.fetched = result.records.length;
  result.diagnostics.stage = 'ready';
  result.diagnostics.csvMatched = result.csvMatched ?? 0;
  result.diagnostics.parsedRecords = result.fetched;
  if (result.fetched) result.status = 'ok';
  else result.warnings.push('선택한 기간에 종료 시각까지 확인된 외부 방송 이력이 없습니다.');
  return result;
}

// When a replay arrived before the history, only add changes to its existing
// clock. A second overlapping official stream makes the pairing ambiguous.
function officialReplayClocks(db, channel) {
  if (!channel) return [];
  const videos = db.prepare(`SELECT v.video_id, v.title, v.playback_status, v.match_status, v.metadata_json,
    r.local_date, r.evidence, a.availability_status FROM dayline_archive_videos v
    LEFT JOIN dayline_archive_relations r ON r.platform='youtube' AND r.video_id=v.video_id AND r.relation='broadcast_replay'
    LEFT JOIN cva_dayline_availability_state a ON a.video_key='youtube:'||v.video_id
    WHERE v.platform='youtube' AND v.video_kind='youtube_full_replay' AND v.channel_id=?`).all(channel);
  return videos.flatMap(video => {
    let meta;
    try { meta = JSON.parse(video.metadata_json); } catch { return []; }
    const start = timestamp(meta?.actualStartTime), seconds = meta?.durationSeconds;
    if (!Number.isFinite(start) || !Number.isSafeInteger(seconds) || seconds <= 0) return [];
    return [{video, meta, start, finish:start + seconds * 1000}];
  });
}

function replayCanTakeHistory(session, incoming, hashes, clocks, channel) {
  const {row, details} = session;
  const {start, finish} = incoming;
  const id = row.record_id, key = 'record:youtube_replay:' + id;
  if (!/^[\w-]{11}$/.test(id) || row.protected || details.managerLocked || details.withdrawn || details.changes?.length ||
      details.historySource || details.historyStreamId || !details.recoveredFromDeletedChzzk ||
      details.standaloneOffStream || details.broadcastId !== key || timestamp(details.broadcastStartAt) !== session.start ||
      [id,'youtube:'+id,'youtube_replay:'+id,key].some(k => hashes.has(hashWithdrawnKey(k)))) return false;
  const overlapping = clocks.filter(c => c.start < finish && c.finish > start);
  if (overlapping.length !== 1) return false;
  const {video,meta,start:open,finish:close} = overlapping[0];
  const day = toKstDate(start);
  if (open !== timestamp(row.start_at) || close !== session.finish || timestamp(row.end_at) !== close ||
      open < start || open - start > 600000 || Math.abs(close - finish) > 90000 ||
      Math.min(close,finish) - open < (close - open) * 0.99 || meta.durationSeconds < 1200 ||
      toKstDate(open) !== day || row.local_date !== day || video.local_date !== day ||
      (meta.broadcastStartAt && timestamp(meta.broadcastStartAt) !== open)) return false;
  if (video.video_id !== id || meta.videoId !== id || meta.channelId !== channel ||
      meta.platform !== 'youtube' || meta.videoKind !== 'youtube_full_replay' ||
      video.title !== row.title || meta.title !== row.title || video.availability_status === 'withdrawn' ||
      video.playback_status !== 'playable' || meta.playbackStatus !== 'playable' ||
      video.match_status !== 'verified_broadcast' || meta.matchStatus !== video.match_status ||
      video.evidence !== 'explicit_official_replay_date' || meta.verifiedBroadcastDate !== day ||
      meta.managerLocked || meta.agentStandaloneLocked || meta.withdrawn || meta.isPrivate || meta.isUnlisted ||
      meta.isShort || meta.matchProof || meta.broadcastKeys?.length || meta.broadcastDates?.length ||
      meta.verifiedBroadcastDates?.length || (meta.explicitBroadcastDate && meta.explicitBroadcastDate !== day) ||
      parseExplicitOfficialReplayDates(row.title).join() !== day ||
      /비방|합본|총집편|하이라이트|편집본|몰아보기|모음|(?:^|[\s(\[])\d+부(?=$|[\s)\]])/u.test(row.title)) return false;
  const words = s => String(s || '').normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const title = words(row.title);
  return incoming.row.changes.some(point => {
    const category = words(point.category).join('');
    const at = timestamp(point.at);
    if (!(open <= at && at < close) || category.length < 3 ||
        /^(?:talk|미분류|종합게임|드라마|unknown|justchatting|\d+)$/u.test(category)) return false;
    // Ignore punctuation and spacing but reject partial words and a separate sequel number.
    return title.some((word,i) => {
      while (word.length < category.length && title[i+1]) word += title[++i];
      return word === category && !/^\d$/.test(title[i+1] || '');
    });
  });
}

// A CSV fallback must match all four public fields. Split VODs also need
// an explicit shared primary ID and contiguous boundaries, never just proximity.
function canEnrich(matches, row, start, finish, hashes) {
  const first = matches[0];
  if (first.start !== start || first.original !== start) return false;
  return matches.every(({row: prior, details, start: at, finish: until, original}, i) => {
    if (!prior || prior.protected || details.managerLocked || details.withdrawn || details.changes?.length) return false;
    if (prior.source === 'collector') {
      return matches.length === 1 && prior.record_id === 'history_' + start && details.historySource === 'csv' &&
        until === finish && prior.title === row.title && (prior.category || '') === row.category;
    }
    const id = prior.verified_vod;
    if (!id || details.historySource || [id, 'chzzk:' + id, 'chzzk_vod:' + id, 'record:chzzk_vod:' + id]
      .some(k => hashes.has(hashWithdrawnKey(k)))) return false;
    return !i || (at === matches[i-1].finish && (original === at || original === start) &&
      String(details.sessionPrimaryVodId) === first.row.record_id && Date.parse(details.sessionLiveOpenAt) === start);
  });
}

function changesForPart(points, {start, finish, row}) {
  const visible = points.filter(p => Date.parse(p.at) >= start && Date.parse(p.at) < finish);
  const previous = points.findLast(p => Date.parse(p.at) < start);
  if (previous && visible[0]?.at !== row.start_at) visible.unshift({...previous, at:row.start_at});
  return visible;
}

export async function supplementPublicHistory(store, options) {
  const { channelId, from, end, nowMs = Date.now() } = options;
  const history = options.prepared ?? await preparePublicHistory(options);
  if (history.channelId !== channelId || history.from !== from || history.end !== end) throw new Error('INVALID_HISTORY_TARGET');
  const { source, warnings } = history;
  const result = { source, warnings, status: history.status, fetched: history.records.length,
    added: 0, enriched: 0, skipped: history.skipped,
    ...(history.reader ? {reader: history.reader} : {}),
    ...(history.csvRows != null ? { csvRows: history.csvRows, csvMatched: history.csvMatched } : {}) };
  if (!history.records.length) return result;

  await store.withTransaction(async () => {
    const db = store.sqlite;
    const hashes = new Set(db.prepare('SELECT key_hash FROM cva_dayline_withdrawn_hashes').all().map(r => r.key_hash));
    const seenStreams = new Set();
    const intervals = db.prepare(`SELECT b.source, b.record_id, b.local_date, b.start_at, b.end_at, b.ended_ms, b.title, b.category, b.details_json,
      v.video_id AS verified_vod, COALESCE(c.curation_source, '') = 'manager'
        OR (b.source='youtube_replay' AND c.curation_source <> 'quantitative')
        OR COALESCE(c.manager_locked,0) OR COALESCE(c.withdrawn,0) AS protected
      FROM broadcast_records b
      LEFT JOIN dayline_curations c ON c.broadcast_key = CASE WHEN b.source IN ('collector','youtube_replay')
        THEN 'record:' || b.source || ':' || b.record_id ELSE 'chzzk:' || b.record_id END
      LEFT JOIN dayline_archive_videos v ON b.source = 'chzzk_vod' AND v.platform = 'chzzk'
        AND v.video_id = b.record_id AND v.channel_id = ? AND v.match_status = 'verified_broadcast'
        AND v.playback_status <> 'withdrawn' AND NOT COALESCE(json_extract(v.metadata_json,'$.withdrawn'), 0)
        AND NOT COALESCE(json_extract(v.metadata_json,'$.managerLocked'), 0)`).all(channelId).map(row => {
      const details = JSON.parse(row.details_json || '{}');
      if (details?.historyStreamId) seenStreams.add(details.historyStreamId);
      return { row, details, start: Date.parse(row.start_at), finish: row.ended_ms, original: Date.parse(details?.broadcastStartAt) };
    });
    // Share the collector identity path so a later official VOD can take over this record.
    const insert = db.prepare(`INSERT INTO broadcast_records
      (source,record_id,local_date,start_at,end_at,ended_ms,title,category,visual_json,details_json,updated_at)
      VALUES ('collector',?,?,?,?,?,?,?,'{}',?,?) ON CONFLICT(source,record_id) DO NOTHING`);
    const updatedAt = new Date(nowMs).toISOString();
    const update = db.prepare(`UPDATE broadcast_records SET details_json = ?, updated_at = ?
      WHERE source = ? AND record_id = ?`);
    const incoming = history.records.map(row => ({ row, start: Date.parse(row.startAt), finish: Date.parse(row.endAt) }));
    let replayClocks;
    for (const item of incoming) {
      const { row, start, finish } = item;
      const id = 'history_' + start;
      const broadcastId = 'record:collector:' + id;
      const keys = [id, broadcastId, 'collector:' + id, row.id, 'record:manual:' + row.id, 'record:csv:' + row.id];
      if (seenStreams.has(row.streamId) || keys.some(k => hashes.has(hashWithdrawnKey(k)))) {
        result.skipped++;
        continue;
      }
      const matches = intervals.filter(r => r.original === start || (start < r.finish && finish > r.start));
      if (matches.length) {
        matches.sort((a,b) => a.start - b.start);
        const last = matches.at(-1);
        const replay = matches.length === 1 && last.row?.source === 'youtube_replay';
        const limit = replay ? Math.max(finish,last.finish) : last.finish;
        if (replay) replayClocks ??= officialReplayClocks(db, options.youtubeVodChannelId);
        if (source !== 'chhez' || !row.streamId || !row.changes?.length ||
            !(replay ? replayCanTakeHistory(last, item, hashes, replayClocks, options.youtubeVodChannelId)
              : canEnrich(matches, row, start, finish, hashes)) ||
            incoming.some(other => other.row !== row && (other.row.streamId === row.streamId ||
              (other.start < limit && other.finish > start)))) {
          result.skipped++;
          continue;
        }
        const parts = matches.map(m => changesForPart(row.changes, m));
        if (parts.some(points => !points.length || points.length > 160)) {
          result.skipped++;
          continue;
        }
        for (const [i, m] of matches.entries()) {
          const details = { ...m.details, historySource: source, historyStreamId: row.streamId, changes: parts[i] };
          if (m.details.historySource === 'csv') details.historyBaseSource = 'csv';
          update.run(JSON.stringify(details), updatedAt, m.row.source, m.row.record_id);
        }
        seenStreams.add(row.streamId);
        result.enriched++;
        continue;
      }
      const details = { broadcastId, broadcastStartAt: row.startAt, historySource: source,
        ...(row.streamId ? { historyStreamId: row.streamId } : {}), changes: row.changes || [] };
      const { changes } = insert.run(id, row.date, row.startAt, row.endAt, finish, row.title, row.category, JSON.stringify(details), updatedAt);
      if (changes) {
        result.added++;
        if (row.streamId) seenStreams.add(row.streamId);
        intervals.push({ start, finish });
      } else result.skipped++;
    }
    if (result.added || result.enriched) db.prepare('UPDATE dayline_archive_state SET version = version + 1 WHERE id = 1').run();
  });
  return result;
}
