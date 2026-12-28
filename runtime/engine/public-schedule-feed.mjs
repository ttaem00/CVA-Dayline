import { coalesceRedundantScheduleEvents } from '../viewer/plan-view.js';
const VALID_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function kstDateFromMs(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function addCalendarDays(isoDate, deltaDays) {
  const ms = Date.parse(`${isoDate}T12:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function formatKstWallClockFromMs(ms) {
  const iso = new Date(ms + 9 * 3_600_000).toISOString();
  return iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + 'T' + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19);
}

function formatUtcStampFromMs(ms) {
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + 'T' + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + 'Z';
}

function escapeIcsText(raw = '') {
  return String(raw || '')
    .replaceAll('\\', '\\\\')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll('\n', '\\n')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,');
}

function unescapeIcsText(raw = '') {
  return String(raw || '')
    .replaceAll('\\n', '\n')
    .replaceAll('\\N', '\n')
    .replaceAll('\\,', ',')
    .replaceAll('\\;', ';')
    .replaceAll('\\\\', '\\');
}

export function foldIcsLine(line = '') {
  const raw = String(line || '');
  const encoder = new TextEncoder();
  if (encoder.encode(raw).length <= 75) return raw;
  const chunks = [];
  let cur = '';
  let curBytes = 0;
  let limit = 75;
  for (const ch of raw) {
    const chBytes = encoder.encode(ch).length;
    if (curBytes + chBytes > limit && cur.length > 0) {
      chunks.push(cur);
      cur = ' ' + ch;
      curBytes = 1 + chBytes;
      limit = 75;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur) chunks.push(cur);
  return chunks.join('\r\n');
}

function medianNumber(values = []) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function minutesSinceKstMidnight(isoTs) {
  const ms = Date.parse(String(isoTs || ''));
  if (!Number.isFinite(ms)) return null;
  const kstIso = new Date(ms + 9 * 3_600_000).toISOString();
  const hh = Number(kstIso.slice(11, 13));
  const mm = Number(kstIso.slice(14, 16));
  return hh * 60 + mm;
}

function fmtHhMm(totalMinutes) {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export async function buildPublicScheduleFeed(db, {
  streamer = 'Creator',
  slug = 'creator',
  channelId = '',
  publicUrl = '',
  nowMs = Date.now(),
  pastDays = 7,
  futureDays = 90,
} = {}) {
  const todayKst = kstDateFromMs(nowMs);
  const minDate = addCalendarDays(todayKst, -Math.max(0, pastDays));
  const maxDate = addCalendarDays(todayKst, Math.max(1, futureDays));
  const statsCutoffMs = nowMs - 60 * DAY_MS;

  const [schedRow, recRes] = await Promise.all([
    db.prepare(`SELECT published_version, published_json, published_at FROM schedule_state WHERE id = 1`).first().catch(() => null),
    db.prepare(
      `SELECT local_date, start_at, end_at, details_json
       FROM broadcast_records
       WHERE ended_ms >= ? AND ended_ms <= ?
       ORDER BY start_at DESC LIMIT 120`,
    ).bind(statsCutoffMs, nowMs).all().catch(() => ({ results: [] })),
  ]);

  const published = schedRow?.published_json ? safeJsonParse(schedRow.published_json, null) : null;
  const rawEvents = coalesceRedundantScheduleEvents(Array.isArray(published?.events) ? published.events : []);
  const events = rawEvents
    .filter((ev) => ev && VALID_DATE_RE.test(String(ev.date || '')) && ev.date >= minDate && ev.date <= maxDate)
    .map((ev) => {
      const kind = ev.kind === 'off' || /^(휴방|방송 쉬는 날)$/.test(String(ev.title || '').trim()) ? 'off' : 'broadcast';
      return {
        id: String(ev.id || `${ev.date}-${kind}`),
        date: String(ev.date),
        startAt: kind === 'off' ? null : (ev.startAt || null),
        kind,
        status: ev.status === 'tentative' ? 'tentative' : 'confirmed',
        title: String(ev.title || (kind === 'off' ? '휴방' : '방송')),
        ...(ev.visual?.displayName ? { displayName: String(ev.visual.displayName) } : {}),
        ...(ev.condition ? { condition: String(ev.condition) } : {}),
        ...(ev.details ? { details: String(ev.details) } : {}),
        ...(ev.gameName ? { gameName: String(ev.gameName) } : {}),
      };
    });

  const startMins = [];
  const durMins = [];
  const dayCounts = new Map();
  for (const r of recRes.results || []) {
    const details = safeJsonParse(r.details_json, {});
    if (details?.withdrawn === true) continue;
    const sm = minutesSinceKstMidnight(r.start_at);
    const sMs = Date.parse(String(r.start_at || ''));
    const eMs = Date.parse(String(r.end_at || ''));
    if (sm != null) startMins.push(sm);
    if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) {
      durMins.push(Math.min(720, Math.round((eMs - sMs) / 60_000)));
    }
    if (VALID_DATE_RE.test(String(r.local_date || ''))) {
      const wd = new Date(`${r.local_date}T12:00:00Z`).getUTCDay();
      dayCounts.set(wd, (dayCounts.get(wd) || 0) + 1);
    }
  }
  const medStart = medianNumber(startMins);
  const medDur = medianNumber(durMins) ?? 240;
  const preferredDays = [...dayCounts.entries()]
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => a[0] - b[0])
    .map(([wd]) => wd);

  return {
    schema: 'cva.public-schedule.v1',
    generatedAt: new Date(nowMs).toISOString(),
    streamer: {
      name: String(published?.streamer || streamer || 'Creator'),
      slug: String(slug || 'creator'),
      ...(channelId ? { channelId: String(channelId) } : {}),
      ...(publicUrl ? { publicUrl: String(publicUrl) } : {}),
    },
    timezone: 'Asia/Seoul',
    typicalStreamWindow: {
      startTimeKst: medStart != null ? fmtHhMm(medStart) : '19:00',
      endTimeKst: medStart != null ? fmtHhMm(medStart + medDur) : '23:00',
      typicalDurationMinutes: medDur,
      preferredDays: preferredDays.length ? preferredDays : [0, 1, 2, 3, 4, 5, 6],
      sampleSize: startMins.length,
    },
    version: schedRow?.published_version || 0,
    publishedAt: schedRow?.published_at || null,
    notice: published?.notice ? String(published.notice) : '',
    events,
  };
}

export function buildScheduleIcs(feed, { nowMs = Date.now(), defaultDurationMinutes = 240 } = {}) {
  const streamerName = String(feed?.streamer?.name || 'Creator');
  const slug = String(feed?.streamer?.slug || 'creator').replace(/[^a-zA-Z0-9_-]+/g, '-');
  const calName = `${streamerName} 방송 일정 (DAYLINE)`;
  const dtStamp = formatUtcStampFromMs(nowMs);
  const publicUrl = String(feed?.streamer?.publicUrl || '').trim();

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//TTaem CVA//CVA-Dayline 1.2//KO',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(calName)}`,
    'X-WR-TIMEZONE:Asia/Seoul',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Seoul',
    'X-LIC-LOCATION:Asia/Seoul',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0900',
    'TZOFFSETTO:+0900',
    'TZNAME:KST',
    'DTSTART:19700101T000000',
    'END:STANDARD',
    'END:VTIMEZONE',
  ];

  for (const ev of Array.isArray(feed?.events) ? feed.events : []) {
    if (!ev || !VALID_DATE_RE.test(String(ev.date || ''))) continue;
    const rawId = String(ev.id || `${ev.date}-event`).replace(/[^A-Za-z0-9._-]+/g, '-');
    const isOff = ev.kind === 'off';
    const isTentative = ev.status === 'tentative';
    const labelBase = ev.displayName || ev.title || (isOff ? '휴방' : '방송');
    const prefix = isOff ? '[휴방] ' : (isTentative ? '[미확정] ' : '');
    const summary = prefix + labelBase;
    const descParts = [];
    if (ev.condition) descParts.push(`진행 조건: ${ev.condition}`);
    if (ev.details) descParts.push(ev.details);
    if (ev.gameName) descParts.push(`콘텐츠: ${ev.gameName}`);
    if (publicUrl) descParts.push(`자세히 보기: ${publicUrl}`);

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${rawId}@dayline.${slug || 'creator'}`);
    lines.push(`DTSTAMP:${dtStamp}`);
    const startMs = ev.startAt ? Date.parse(String(ev.startAt)) : NaN;
    if (isOff || !Number.isFinite(startMs)) {
      const compactDate = ev.date.replaceAll('-', '');
      const nextCompact = addCalendarDays(ev.date, 1).replaceAll('-', '');
      lines.push(`DTSTART;VALUE=DATE:${compactDate}`);
      lines.push(`DTEND;VALUE=DATE:${nextCompact}`);
    } else {
      const endMs = startMs + defaultDurationMinutes * 60_000;
      lines.push(`DTSTART;TZID=Asia/Seoul:${formatKstWallClockFromMs(startMs)}`);
      lines.push(`DTEND;TZID=Asia/Seoul:${formatKstWallClockFromMs(endMs)}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(summary)}`);
    lines.push(`STATUS:${isTentative ? 'TENTATIVE' : 'CONFIRMED'}`);
    lines.push(`TRANSP:${isTentative ? 'TRANSPARENT' : 'OPAQUE'}`);
    if (descParts.length) {
      lines.push(`DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`);
    }
    if (publicUrl) {
      lines.push(`URL:${escapeIcsText(publicUrl)}`);
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

function parseIcsDateValue(rawVal = '', paramStr = '') {
  const val = String(rawVal || '').trim();
  const isDateOnly = /VALUE=DATE\b/i.test(paramStr) || /^\d{8}$/.test(val);
  if (isDateOnly && /^\d{8}$/.test(val)) {
    const date = `${val.slice(0, 4)}-${val.slice(4, 6)}-${val.slice(6, 8)}`;
    return { date, startAt: null, ms: Date.parse(`${date}T00:00:00+09:00`), isDateOnly: true };
  }
  const m = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!m) return null;
  const isoCore = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  if (m[7] === 'Z') {
    const ms = Date.parse(`${isoCore}Z`);
    const date = kstDateFromMs(ms);
    const kstWall = new Date(ms + 9 * 3_600_000).toISOString().slice(0, 19) + '+09:00';
    return { date, startAt: kstWall, ms, isDateOnly: false };
  }
  const kstIso = `${isoCore}+09:00`;
  const ms = Date.parse(kstIso);
  return { date: `${m[1]}-${m[2]}-${m[3]}`, startAt: kstIso, ms, isDateOnly: false };
}

export function parseScheduleIcs(icsText = '') {
  const unfolded = String(icsText || '')
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '');
  const rawLines = unfolded.split(/\r?\n/);
  let calName = '';
  const events = [];
  let cur = null;

  for (const line of rawLines) {
    if (line === 'BEGIN:VEVENT') {
      cur = {};
      continue;
    }
    if (line === 'END:VEVENT') {
      if (cur && cur.dtstart) {
        const title = unescapeIcsText(cur.summary || '일정');
        const isOff = /^\[휴방\]/.test(title) || /^(휴방|방송 쉬는 날)$/.test(title);
        const status = String(cur.status || '').toUpperCase() === 'TENTATIVE' || /^\[미확정\]/.test(title)
          ? 'tentative'
          : 'confirmed';
        events.push({
          id: cur.uid || `${cur.dtstart.date}-${events.length}`,
          date: cur.dtstart.date,
          startAt: cur.dtstart.isDateOnly ? null : cur.dtstart.startAt,
          endAt: cur.dtend && !cur.dtend.isDateOnly ? cur.dtend.startAt : null,
          kind: isOff ? 'off' : 'broadcast',
          status,
          title: title.replace(/^\[(?:휴방|미확정)\]\s*/, ''),
        });
      }
      cur = null;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const left = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const [propRaw, ...paramParts] = left.split(';');
    const prop = propRaw.trim().toUpperCase();
    const paramStr = paramParts.join(';');

    if (!cur) {
      if (prop === 'X-WR-CALNAME') calName = unescapeIcsText(value).replace(/\s*방송 일정.*$/, '').trim();
      continue;
    }
    if (prop === 'UID') cur.uid = value.trim();
    else if (prop === 'SUMMARY') cur.summary = value;
    else if (prop === 'STATUS') cur.status = value.trim();
    else if (prop === 'DTSTART') cur.dtstart = parseIcsDateValue(value, paramStr);
    else if (prop === 'DTEND') cur.dtend = parseIcsDateValue(value, paramStr);
  }

  return {
    schema: 'cva.public-schedule.v1',
    streamer: { name: calName || 'Streamer', slug: 'ics-peer' },
    timezone: 'Asia/Seoul',
    events,
  };
}

export function isBlockedPrivateHost(hostname = '', { allowLoopback = false } = {}) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');
  if (!host) return true;
  const isLoopback = host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1' || host === '::ffff:7f00:1';
  if (isLoopback) return !allowLoopback;
  if (host === '0.0.0.0' || host === '::' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [, a, b, c, d] = ipv4.map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return true;
    if (a === 127) return !allowLoopback;
    if (a === 0 || a === 10) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (host.includes(':')) {
    const v4Hex = host.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4Hex) {
      const hi = parseInt(v4Hex[1], 16);
      const lo = parseInt(v4Hex[2], 16);
      const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedPrivateHost(mapped, { allowLoopback });
    }
    const v4Dot = host.match(/^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
    if (v4Dot) {
      return isBlockedPrivateHost(v4Dot[1], { allowLoopback });
    }
    if (/^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{0,2}:/i.test(host) || /^ff[0-9a-f]{2}:/i.test(host) || host.startsWith('::ffff:')) {
      return true;
    }
  }
  return false;
}

export function assertSafePeerUrl(rawUrl, { allowLoopback = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`INVALID_PEER_URL:${rawUrl}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`UNSUPPORTED_PEER_PROTOCOL:${u.protocol}`);
  }
  if (u.username || u.password) {
    throw new Error('PEER_URL_CREDENTIALS_FORBIDDEN');
  }
  if (isBlockedPrivateHost(u.hostname, { allowLoopback })) {
    throw new Error(`BLOCKED_PRIVATE_OR_LOOPBACK_HOST:${u.hostname}`);
  }
  return u.href;
}

export async function safeFetchPeerText(rawUrl, { allowLoopback = false, fetchFn = globalThis.fetch, maxBytes = 1_000_000, timeoutMs = 10_000 } = {}) {
  let current = assertSafePeerUrl(rawUrl, { allowLoopback });
  for (let hop = 0; hop < 4; hop += 1) {
    const res = await fetchFn(current, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'manual',
      headers: { Accept: 'application/json, text/calendar, text/html, */*' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location') || '';
      if (!loc) throw new Error(`HTTP_REDIRECT_NO_LOCATION:${res.status}`);
      current = assertSafePeerUrl(new URL(loc, current).href, { allowLoopback });
      continue;
    }
    if (!res.ok) {
      throw new Error(`HTTP_${res.status}:${current}`);
    }
    const contentLength = Number(res.headers?.get?.('content-length') || 0);
    if (contentLength > maxBytes) {
      throw new Error(`PEER_RESPONSE_TOO_LARGE:${contentLength}`);
    }
    let buf;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`PEER_RESPONSE_TOO_LARGE:${total}`);
          }
          chunks.push(value);
        }
      }
      buf = new Uint8Array(total);
      let offset = 0;
      for (const ch of chunks) {
        buf.set(ch, offset);
        offset += ch.byteLength;
      }
    } else {
      buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error(`PEER_RESPONSE_TOO_LARGE:${buf.byteLength}`);
      }
    }
    return {
      url: current,
      contentType: String(res.headers?.get?.('content-type') || ''),
      text: new TextDecoder().decode(buf),
    };
  }
  throw new Error(`TOO_MANY_REDIRECTS:${rawUrl}`);
}

export async function fetchRemoteScheduleFeed(rawUrl, opts = {}) {
  const safeUrl = assertSafePeerUrl(rawUrl, opts);
  const directLower = safeUrl.toLowerCase();
  const candidates = [];
  if (directLower.endsWith('.ics') || directLower.includes('/schedule.ics') || directLower.endsWith('.json') || directLower.includes('/api/public-schedule')) {
    candidates.push(safeUrl);
  } else {
    const u = new URL(safeUrl);
    const basePath = u.pathname.replace(/\/(?:index\.html)?$/, '');
    candidates.push(`${u.origin}${basePath}/public-schedule.json`);
    candidates.push(`${u.origin}${basePath}/api/public-schedule`);
    candidates.push(`${u.origin}${basePath}/schedule.ics`);
  }
  let lastErr = null;
  for (const cand of candidates) {
    try {
      const { text, contentType, url } = await safeFetchPeerText(cand, opts);
      const trimmed = text.trim();
      if (trimmed.startsWith('BEGIN:VCALENDAR') || contentType.includes('text/calendar') || url.toLowerCase().endsWith('.ics')) {
        const parsed = parseScheduleIcs(text);
        return { ...parsed, sourceUrl: url };
      }
      if (trimmed.startsWith('{')) {
        const json = JSON.parse(trimmed);
        if (json?.schema === 'cva.public-schedule.v1' || Array.isArray(json?.events)) {
          return {
            schema: 'cva.public-schedule.v1',
            streamer: json.streamer || { name: 'Streamer', slug: 'peer' },
            timezone: json.timezone || 'Asia/Seoul',
            typicalStreamWindow: json.typicalStreamWindow || null,
            events: Array.isArray(json.events) ? json.events : [],
            sourceUrl: url,
          };
        }
        if (json?.schedule && Array.isArray(json.schedule.events)) {
          return {
            schema: 'cva.public-schedule.v1',
            streamer: { name: json.schedule.streamer || 'Streamer', slug: 'peer' },
            timezone: json.schedule.timezone || 'Asia/Seoul',
            events: json.schedule.events,
            sourceUrl: url,
          };
        }
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`PEER_FEED_NOT_FOUND:${rawUrl}`);
}

function parseWindowRangeMinutes(windowKst = '18:00-24:00') {
  const m = String(windowKst || '18:00-24:00').trim().match(/^(\d{1,2}):(\d{2})\s*[-~]\s*(\d{1,2}):(\d{2})$/);
  if (!m) return { startMin: 18 * 60, endMin: 24 * 60 };
  const startMin = Math.min(23 * 60 + 59, Math.max(0, Number(m[1]) * 60 + Number(m[2])));
  let endMin = Math.min(30 * 60, Math.max(0, Number(m[3]) * 60 + Number(m[4])));
  if (endMin <= startMin) endMin += 24 * 60;
  return { startMin, endMin };
}

function subtractIntervals(baseStart, baseEnd, blockers = []) {
  let intervals = [{ start: baseStart, end: baseEnd }];
  for (const blk of blockers) {
    const next = [];
    for (const seg of intervals) {
      if (blk.end <= seg.start || blk.start >= seg.end) {
        next.push(seg);
      } else {
        if (blk.start > seg.start) next.push({ start: seg.start, end: blk.start });
        if (blk.end < seg.end) next.push({ start: blk.end, end: seg.end });
      }
    }
    intervals = next;
    if (!intervals.length) break;
  }
  return intervals;
}

export function computeCollabFreeSlots(participants = [], {
  fromDate = kstDateFromMs(),
  days = 14,
  minMinutes = 120,
  windowKst = '18:00-24:00',
  defaultEventMinutes = 240,
  includeTentative = true,
} = {}) {
  const startDate = VALID_DATE_RE.test(fromDate) ? fromDate : kstDateFromMs();
  const totalDays = Math.max(1, Math.min(60, Number(days) || 14));
  const minDurMs = Math.max(30, Number(minMinutes) || 120) * 60_000;
  const defEvtMs = Math.max(60, Number(defaultEventMinutes) || 240) * 60_000;
  const { startMin, endMin } = parseWindowRangeMinutes(windowKst);

  const slots = [];
  for (let i = 0; i < totalDays; i += 1) {
    const date = addCalendarDays(startDate, i);
    const dayMidnightMs = Date.parse(`${date}T00:00:00+09:00`);
    const winStartMs = dayMidnightMs + startMin * 60_000;
    const winEndMs = dayMidnightMs + endMin * 60_000;
    const weekday = new Date(dayMidnightMs + 12 * 3_600_000).getUTCDay();

    const confirmedBlockers = [];
    const tentativeConflicts = [];
    let hardOffStreamer = null;

    for (const p of participants) {
      const name = String(p?.streamer?.name || p?.name || 'Streamer');
      const dayEvents = (p?.events || []).filter((ev) => ev?.date === date);
      for (const ev of dayEvents) {
        const isOff = ev.kind === 'off';
        const isTent = ev.status === 'tentative';
        const hasTimes = ev.startAt && Number.isFinite(Date.parse(ev.startAt));
        const sMs = hasTimes ? Date.parse(ev.startAt) : winStartMs;
        const eMs = hasTimes
          ? (ev.endAt && Number.isFinite(Date.parse(ev.endAt)) ? Date.parse(ev.endAt) : sMs + defEvtMs)
          : winEndMs;

        if (!isTent) {
          if (isOff && !hasTimes) {
            hardOffStreamer = { streamer: name, title: ev.title || '휴방' };
            confirmedBlockers.push({ start: winStartMs, end: winEndMs });
          } else {
            confirmedBlockers.push({ start: sMs, end: eMs });
          }
        } else {
          tentativeConflicts.push({
            streamer: name,
            title: ev.title || (isOff ? '휴방(미확정)' : '미정 일정'),
            kind: isOff ? 'off' : 'broadcast',
            condition: ev.condition || '',
            start: sMs,
            end: eMs,
          });
        }
      }
    }

    if (hardOffStreamer) continue;

    const allBlockers = [
      ...confirmedBlockers,
      ...tentativeConflicts.map((t) => ({ start: t.start, end: t.end })),
    ];
    const clearSegs = subtractIntervals(winStartMs, winEndMs, allBlockers).filter((s) => s.end - s.start >= minDurMs);
    for (const seg of clearSegs) {
      const durationMinutes = Math.round((seg.end - seg.start) / 60_000);
      let score = durationMinutes + (weekday === 5 || weekday === 6 || weekday === 0 ? 40 : 0) + 100;
      for (const p of participants) {
        const prefs = p?.typicalStreamWindow?.preferredDays;
        if (Array.isArray(prefs) && prefs.includes(weekday)) score += 15;
      }
      slots.push({
        date,
        weekday: ['일', '월', '화', '수', '목', '금', '토'][weekday],
        startAt: new Date(seg.start + 9 * 3_600_000).toISOString().slice(0, 19) + '+09:00',
        endAt: new Date(seg.end + 9 * 3_600_000).toISOString().slice(0, 19) + '+09:00',
        startTimeKst: fmtHhMm(Math.round((seg.start - dayMidnightMs) / 60_000)),
        endTimeKst: fmtHhMm(Math.round((seg.end - dayMidnightMs) / 60_000)),
        durationMinutes,
        availability: 'clear',
        tentativeConflicts: [],
        score,
      });
    }

    if (includeTentative && tentativeConflicts.length > 0) {
      const softSegs = subtractIntervals(winStartMs, winEndMs, confirmedBlockers).filter((s) => s.end - s.start >= minDurMs);
      for (const seg of softSegs) {
        const overlappingTent = tentativeConflicts.filter((t) => t.end > seg.start && t.start < seg.end);
        if (!overlappingTent.length) continue;
        const durationMinutes = Math.round((seg.end - seg.start) / 60_000);
        slots.push({
          date,
          weekday: ['일', '월', '화', '수', '목', '금', '토'][weekday],
          startAt: new Date(seg.start + 9 * 3_600_000).toISOString().slice(0, 19) + '+09:00',
          endAt: new Date(seg.end + 9 * 3_600_000).toISOString().slice(0, 19) + '+09:00',
          startTimeKst: fmtHhMm(Math.round((seg.start - dayMidnightMs) / 60_000)),
          endTimeKst: fmtHhMm(Math.round((seg.end - dayMidnightMs) / 60_000)),
          durationMinutes,
          availability: 'tentative_adjustable',
          tentativeConflicts: overlappingTent.map(({ streamer, title, kind, condition }) => ({ streamer, title, kind, condition })),
          score: durationMinutes + (weekday === 5 || weekday === 6 || weekday === 0 ? 25 : 0),
        });
      }
    }
  }

  slots.sort((a, b) => (a.availability === b.availability ? b.score - a.score || a.date.localeCompare(b.date) : (a.availability === 'clear' ? -1 : 1)));
  return {
    schema: 'cva.collab-free-slots.v1',
    fromDate: startDate,
    days: totalDays,
    windowKst,
    minMinutes: Math.max(30, Number(minMinutes) || 120),
    participants: participants.map((p) => ({
      name: String(p?.streamer?.name || p?.name || 'Streamer'),
      slug: String(p?.streamer?.slug || ''),
      sourceUrl: p?.sourceUrl || p?.streamer?.publicUrl || '',
      eventCount: (p?.events || []).length,
    })),
    clearCount: slots.filter((s) => s.availability === 'clear').length,
    tentativeCount: slots.filter((s) => s.availability === 'tentative_adjustable').length,
    slots: slots.slice(0, 20),
  };
}

export function formatCollabProposalMessages(result) {
  const names = (result?.participants || []).map((p) => p.name).join(' × ');
  const top = (result?.slots || []).slice(0, 5);
  if (!top.length) {
    const empty = `[합방 일정 조율] ${names || '참여 스트리머'} 기준으로 ${result.fromDate}부터 ${result.days}일간 겹치는 빈 시간대(${result.windowKst})를 찾지 못했습니다. 선호 시간대나 미확정 일정을 넓혀 다시 확인해 주세요.`;
    return { discordMessage: empty, kakaoMessage: empty };
  }
  const discordLines = [
    `**[합방 후보 시간 안내 · ${names}]** (${result.windowKst} KST 기준)`,
    ...top.map((s, idx) => {
      const note = s.availability === 'clear'
        ? '전원 비어 있음'
        : `조율 가능 (${s.tentativeConflicts.map((c) => `${c.streamer}: ${c.title}`).join(', ')})`;
      return `${idx + 1}. \`${s.date} (${s.weekday}) ${s.startTimeKst}~${s.endTimeKst}\` · ${note}`;
    }),
    '가능한 날짜 번호 알려주시면 일정에 바로 확정 등록할게요!',
  ];
  const kakaoLines = [
    `[합방 시간 조율] ${names}`,
    ...top.slice(0, 3).map((s, idx) => (
      `${idx + 1}) ${s.date.slice(5).replace('-', '/')}(${s.weekday}) ${s.startTimeKst}~${s.endTimeKst} ${s.availability === 'clear' ? '(전원 가능)' : '(미정 조율 시 가능)'}`
    )),
    '괜찮은 날짜 있으실까요?',
  ];
  return {
    discordMessage: discordLines.join('\n'),
    kakaoMessage: kakaoLines.join('\n'),
  };
}
