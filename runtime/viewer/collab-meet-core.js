(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.DaylineCollabMeet = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_DATES = 21;
  const MAX_REPLIES = 32;
  const DEFAULT_START_HOUR = 18;
  const DEFAULT_END_HOUR = 26; // 18:00 ~ next day 03:00 (hours 18..26 fit cleanly in 32-bit unsigned bitmask)
  const MAX_HOUR_INDEX = 27;
  const KO_WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

  const GAME_PRESETS = [
    { key: 'minecraft', label: '마인크래프트', accent: '#3dd68c', badge: '⛏️' },
    { key: 'lol', label: '리그 오브 레전드', accent: '#60a5fa', badge: '⚔️' },
    { key: 'valorant', label: '발로란트', accent: '#f87171', badge: '🎯' },
    { key: 'overwatch', label: '오버워치', accent: '#fb923c', badge: '🛡️' },
    { key: 'horror', label: '공포게임', accent: '#a78bfa', badge: '👻' },
    { key: 'party', label: '파티 · 협동 게임', accent: '#fbbf24', badge: '🎲' },
    { key: 'talk', label: '소통 · 합방', accent: '#efa596', badge: '🎙️' },
  ];

  function clampInt(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  }

  function cleanText(val, maxLen = 120) {
    return String(val == null ? '' : val).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
  }

  function isIsoDate(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
  }

  function addDaysIso(isoDate, delta) {
    if (!isIsoDate(isoDate)) return String(isoDate || '');
    const [y, m, d] = isoDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + delta, 12, 0, 0));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  }

  function formatKoDate(isoDate) {
    if (!isIsoDate(isoDate)) return String(isoDate || '');
    const [y, m, d] = isoDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    const wd = KO_WEEKDAYS[dt.getUTCDay()] || '';
    return `${m}/${d}(${wd})`;
  }

  function formatHourLabel(hour) {
    const h = clampInt(hour, 0, MAX_HOUR_INDEX, 0);
    if (h >= 24) {
      return `익일 ${String(h - 24).padStart(2, '0')}:00`;
    }
    return `${String(h).padStart(2, '0')}:00`;
  }

  function formatStreamerHourLabel(hour) {
    const h = clampInt(hour, 0, MAX_HOUR_INDEX, 0);
    if (h === 24) return '🌙 자정 00:00';
    if (h > 24) return `🌙 새벽 ${h - 24}시`;
    if (h === 12) return '낮 12:00';
    if (h >= 18) return `저녁 ${h - 12}시 (${String(h).padStart(2, '0')}:00)`;
    if (h > 12) return `오후 ${h - 12}시 (${String(h).padStart(2, '0')}:00)`;
    return `새벽 ${String(h).padStart(2, '0')}:00`;
  }

  function isFullDayPoll(poll) {
    return poll.startHour === 0 && poll.endHour === 23;
  }

  function formatHourRangeText(startHour, endHour) {
    const sh = clampInt(startHour, 0, MAX_HOUR_INDEX, 18);
    const eh = clampInt(endHour, sh, MAX_DATES * 24, sh + 1);
    const fmt = (val) => {
      const days = Math.floor(val / 24);
      const time = String(val % 24).padStart(2, '0') + ':00';
      if (days === 0) return time;
      return (days === 1 ? '익일 ' : days + '일 뒤 ') + time;
    };
    return `${fmt(sh)} ~ ${fmt(eh)}`;
  }

  function resolveConfirmDateTime(isoDate, startHour) {
    const h = clampInt(startHour, 0, MAX_HOUR_INDEX, 18);
    if (h >= 24) {
      return {
        date: addDaysIso(isoDate, 1),
        time: `${String(h - 24).padStart(2, '0')}:00`,
      };
    }
    return {
      date: isoDate,
      time: `${String(h).padStart(2, '0')}:00`,
    };
  }

  function utf8ToBase64Url(text) {
    const str = String(text || '');
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(str, 'utf8').toString('base64url');
    }
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlToUtf8(b64url) {
    const raw = String(b64url || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!raw || raw.length > 64000) throw new Error('INVALID_COLLAB_TOKEN');
    const pad = raw.length % 4 ? '='.repeat(4 - (raw.length % 4)) : '';
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(raw + pad, 'base64').toString('utf8');
    }
    const bin = atob(raw + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  function slotsToMasks(dates, slots) {
    const dateIndex = new Map(dates.map((d, idx) => [d, idx]));
    const masks = new Array(dates.length).fill(0);
    for (const item of Array.isArray(slots) ? slots : []) {
      let date = '';
      let hour = -1;
      if (Array.isArray(item) && item.length >= 2) {
        if (typeof item[0] === 'number') date = dates[item[0]] || '';
        else date = String(item[0] || '');
        hour = clampInt(item[1], 0, MAX_HOUR_INDEX, -1);
      } else if (item && typeof item === 'object') {
        date = String(item.date || '');
        hour = clampInt(item.hour, 0, MAX_HOUR_INDEX, -1);
      } else if (typeof item === 'string') {
        const m = item.match(/^(\d{4}-\d{2}-\d{2})[@T:](\d{1,2})$/);
        if (m) {
          date = m[1];
          hour = clampInt(m[2], 0, MAX_HOUR_INDEX, -1);
        }
      }
      const idx = dateIndex.get(date);
      if (idx == null || hour < 0 || hour > MAX_HOUR_INDEX) continue;
      masks[idx] = (masks[idx] | (1 << hour)) >>> 0;
    }
    return masks;
  }

  function masksToSlotKeys(dates, masks) {
    const keys = [];
    for (let i = 0; i < dates.length; i++) {
      const mask = (Number(masks?.[i]) || 0) >>> 0;
      for (let h = 0; h <= MAX_HOUR_INDEX; h++) {
        if ((mask & (1 << h)) !== 0) {
          keys.push(`${dates[i]}@${h}`);
        }
      }
    }
    return keys;
  }

  function slotKey(date, hour) {
    return `${date}@${clampInt(hour, 0, MAX_HOUR_INDEX, 0)}`;
  }

  function isParticipantId(value) {
    return typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
  }

  function getReplyParticipantId(pollId) {
    const key = 'dayline-meet-guest-id:' + pollId;
    let fresh;
    for (const getStorage of [() => localStorage, () => sessionStorage]) {
      try {
        const storage = getStorage();
        const saved = storage.getItem(key);
        if (isParticipantId(saved)) return saved;
        fresh ||= Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
        storage.setItem(key, fresh);
        return fresh;
      } catch {
        // Try session-scoped storage if the browser rejects persistent storage.
      }
    }
    // Without storage the same open page may still send corrections.
    try {
      return fresh || Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      return '';
    }
  }

  function replyIdentity(reply) {
    return reply.participantId ? 'participant:' + reply.participantId : 'name:' + reply.name;
  }

  function normalizeReply(rawReply, dates) {
    if (!rawReply || typeof rawReply !== 'object') return null;
    const name = cleanText(rawReply.name || rawReply.n, 40);
    if (!name) return null;
    const participantId = rawReply.participantId || rawReply.p;
    const rawOk = rawReply.masks || rawReply.m;
    const rawFlex = rawReply.flexMasks || rawReply.fm;
    const masks = Array.isArray(rawOk)
      ? dates.map((_, idx) => (Number(rawOk[idx]) || 0) >>> 0)
      : slotsToMasks(dates, rawReply.slots || rawReply.s || []);
    const flexMasks = Array.isArray(rawFlex)
      ? dates.map((_, idx) => ((Number(rawFlex[idx]) || 0) >>> 0) & (~masks[idx]))
      : (Array.isArray(rawReply.flexSlots || rawReply.fs) ? slotsToMasks(dates, rawReply.flexSlots || rawReply.fs) : new Array(dates.length).fill(0));
    return {
      name,
      ...(isParticipantId(participantId) ? { participantId } : {}),
      masks,
      flexMasks,
      note: cleanText(rawReply.note || rawReply.o || '', 160),
      at: cleanText(rawReply.at || rawReply.a || '', 32),
    };
  }

  function normalizePoll(input) {
    const src = input && typeof input === 'object' ? input : {};
    const dateSet = new Set();
    for (const d of Array.isArray(src.dates || src.d) ? (src.dates || src.d) : []) {
      const iso = String(d || '').trim().slice(0, 10);
      if (isIsoDate(iso)) dateSet.add(iso);
      if (dateSet.size >= MAX_DATES) break;
    }
    const dates = [...dateSet].sort();
    const sh = clampInt(src.sh ?? src.startHour, 0, MAX_HOUR_INDEX, DEFAULT_START_HOUR);
    const ehRaw = clampInt(src.eh ?? src.endHour, 0, MAX_HOUR_INDEX, DEFAULT_END_HOUR);
    const eh = Math.max(sh, ehRaw);
    const rawMasks = src.masks || src.m;
    const rawFlexMasks = src.flexMasks || src.fm;
    const masks = Array.isArray(rawMasks)
      ? dates.map((_, idx) => (Number(rawMasks[idx]) || 0) >>> 0)
      : slotsToMasks(dates, src.slots || src.s || []);
    const flexMasks = Array.isArray(rawFlexMasks)
      ? dates.map((_, idx) => ((Number(rawFlexMasks[idx]) || 0) >>> 0) & (~masks[idx]))
      : (Array.isArray(src.flexSlots || src.fs) ? slotsToMasks(dates, src.flexSlots || src.fs) : new Array(dates.length).fill(0));
    const replies = [];
    for (const r of Array.isArray(src.replies || src.r) ? (src.replies || src.r) : []) {
      const norm = normalizeReply(r, dates);
      if (norm) replies.push(norm);
      if (replies.length >= MAX_REPLIES) break;
    }
    return {
      v: 2,
      id: cleanText(src.id || src.i || '', 24) || `m${Date.now().toString(36)}`,
      title: cleanText(src.title || src.t || '합방 시간 맞추기', 80) || '합방 시간 맞추기',
      game: cleanText(src.game || src.g || '', 60),
      gameKey: cleanText(src.gameKey || src.gk || '', 24),
      partySize: clampInt(src.partySize ?? src.ps, 2, 16, 4),
      minParticipants: clampInt(src.minParticipants ?? src.mp, 2, 16, 2),
      durationHours: clampInt(src.durationHours ?? src.dh, 1, 8, 3),
      host: cleanText(src.host || src.h || '호스트', 40) || '호스트',
      memo: cleanText(src.memo || src.o || '', 220),
      dates,
      startHour: sh,
      endHour: eh,
      masks,
      flexMasks,
      replies,
    };
  }

  function encodePollToken(input) {
    const poll = normalizePoll(input);
    const compact = {
      v: 2,
      i: poll.id,
      t: poll.title,
      h: poll.host,
      d: poll.dates,
      sh: poll.startHour,
      eh: poll.endHour,
      m: poll.masks,
      ps: poll.partySize,
      dh: poll.durationHours,
    };
    if (poll.minParticipants > 2) compact.mp = poll.minParticipants;
    if (poll.game) compact.g = poll.game;
    if (poll.gameKey) compact.gk = poll.gameKey;
    if (poll.flexMasks.some((x) => x > 0)) compact.fm = poll.flexMasks;
    if (poll.memo) compact.o = poll.memo;
    if (poll.replies.length) {
      compact.r = poll.replies.map((r) => ({
        n: r.name,
        ...(r.participantId ? { p: r.participantId } : {}),
        m: r.masks,
        ...(r.flexMasks?.some((x) => x > 0) ? { fm: r.flexMasks } : {}),
        ...(r.note ? { o: r.note } : {}),
        ...(r.at ? { a: r.at } : {}),
      }));
    }
    return utf8ToBase64Url(JSON.stringify(compact));
  }

  function decodePollToken(tokenOrHash) {
    let raw = String(tokenOrHash || '').trim();
    const hashMatch = raw.match(/(?:^|[?#&])collab=([A-Za-z0-9_-]+)/);
    if (hashMatch) raw = hashMatch[1];
    else if (raw.startsWith('#collab=')) raw = raw.slice('#collab='.length);
    const parsed = JSON.parse(base64UrlToUtf8(raw));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.d || parsed.dates)) {
      throw new Error('INVALID_COLLAB_POLL');
    }
    return normalizePoll(parsed);
  }

  function encodeReplyToken(replyInput, poll) {
    const dates = Array.isArray(poll?.dates) ? poll.dates : [];
    const norm = normalizeReply({ ...replyInput, at: replyInput?.at || new Date().toISOString() }, dates);
    if (!norm) throw new Error('RESPONDER_NAME_REQUIRED');
    const compact = {
      v: 2,
      id: cleanText(poll?.id || replyInput?.pollId || '', 24),
      n: norm.name,
      ...(norm.participantId ? { p: norm.participantId } : {}),
      d: dates,
      m: norm.masks,
      ...(norm.flexMasks?.some((x) => x > 0) ? { fm: norm.flexMasks } : {}),
      ...(norm.note ? { o: norm.note } : {}),
      a: norm.at,
    };
    return `DAYLINE-REPLY:${utf8ToBase64Url(JSON.stringify(compact))}`;
  }

  function decodeReplyToken(tokenOrText, pollDates) {
    const m = String(tokenOrText || '').match(/DAYLINE-REPLY:([A-Za-z0-9_-]+)/);
    const b64 = m ? m[1] : String(tokenOrText || '').trim();
    const parsed = JSON.parse(base64UrlToUtf8(b64));
    if (!parsed || typeof parsed !== 'object') throw new Error('INVALID_COLLAB_REPLY');
    const replyDates = Array.isArray(parsed.d) ? parsed.d.map((x) => String(x || '').slice(0, 10)) : [];
    const replyMasks = Array.isArray(parsed.m) ? parsed.m : [];
    const replyFlex = Array.isArray(parsed.fm) ? parsed.fm : [];
    let mappedMasks = replyMasks;
    let mappedFlex = replyFlex;
    if (Array.isArray(pollDates) && pollDates.length) {
      const okPairs = [];
      const flexPairs = [];
      for (let i = 0; i < replyDates.length; i++) {
        const okMask = (Number(replyMasks[i]) || 0) >>> 0;
        const flMask = (Number(replyFlex[i]) || 0) >>> 0;
        for (let h = 0; h <= MAX_HOUR_INDEX; h++) {
          if ((okMask & (1 << h)) !== 0) okPairs.push([replyDates[i], h]);
          else if ((flMask & (1 << h)) !== 0) flexPairs.push([replyDates[i], h]);
        }
      }
      mappedMasks = slotsToMasks(pollDates, okPairs);
      mappedFlex = slotsToMasks(pollDates, flexPairs);
    }
    const targetDates = Array.isArray(pollDates) && pollDates.length ? pollDates : replyDates;
    return {
      pollId: cleanText(parsed.id || '', 24),
      ...normalizeReply({
        name: parsed.n,
        participantId: parsed.p,
        masks: mappedMasks,
        flexMasks: mappedFlex,
        note: parsed.o || '',
        at: parsed.a || '',
      }, targetDates),
    };
  }

  function extractRepliesFromText(text, pollDates, pollId = '') {
    const raw = String(text || '');
    const re = /DAYLINE-REPLY:([A-Za-z0-9_-]+)/g;
    const participants = new Map();
    let match;
    while ((match = re.exec(raw)) !== null) {
      try {
        const decoded = decodeReplyToken(match[1], pollDates);
        if (pollId && decoded.pollId && decoded.pollId !== pollId) continue;
        if (!decoded?.name) continue;
        const identity = replyIdentity(decoded);
        const prev = participants.get(identity);
        if (!prev || String(decoded.at || '') >= String(prev.at || '')) {
          participants.set(identity, decoded);
        }
      } catch {}
    }
    return [...participants.values()];
  }

  function calendarDays(dates) {
    return dates.map(date => ({ date, start: Date.parse(date + 'T00:00:00+09:00') }));
  }

  function markBusyInterval(days, fullDay, start, end, reason, busyKeys, reasonByKey) {
    const hourMs = 3600000;
    const hours = fullDay ? 24 : MAX_HOUR_INDEX + 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    for (const day of days) {
      if (end <= day.start || start >= day.start + hours * hourMs) continue;
      const first = Math.max(0, Math.floor((start - day.start) / hourMs));
      const last = Math.min(hours, Math.ceil((end - day.start) / hourMs));
      for (let h = first; h < last; h++) {
        const key = slotKey(day.date, h);
        busyKeys.add(key);
        reasonByKey.set(key, reason);
      }
    }
  }

  function computeBusyInfoFromDayline(dates, scheduleData, { fullDay = false } = {}) {
    const offDates = new Set(), confirmedDates = new Set(), uncertainDates = new Set();
    const busyKeys = new Set(), flexSuggestedKeys = new Set();
    const reasonByKey = new Map(), reasonByDate = new Map();
    const days = calendarDays(dates);
    const dateSet = new Set(dates);
    const byDate = scheduleData?.schedules || {};
    const sourceEvents = scheduleData?.events || scheduleData?.schedule?.events;
    const events = Array.isArray(sourceEvents) ? sourceEvents : [
      ...Object.entries(byDate).map(([date, record]) => ({ ...record, date })),
      ...(Array.isArray(scheduleData?.items) ? scheduleData.items : []).filter(record => !byDate[record?.date]),
    ];
    for (const event of events) {
      const date = String(event?.date || '').slice(0, 10);
      if (!isIsoDate(date) || event.status === 'cancelled') continue;
      const dayStart = Date.parse(date + 'T00:00:00+09:00');
      const title = cleanText(event.title || event.offReason, 60);
      const visible = dateSet.has(date);
      if (event.kind === 'off' || event.status === 'off' || event.status === 'rest') {
        if (event.status === 'tentative' || event.status === 'pending') {
          if (visible) { uncertainDates.add(date); reasonByDate.set(date, '휴방 미정'); }
          continue;
        }
        const reason = title || '휴방';
        if (visible) { offDates.add(date); reasonByDate.set(date, reason); }
        markBusyInterval(days, fullDay, dayStart, dayStart + 86400000, reason, busyKeys, reasonByKey);
        continue;
      }
      const localTime = (time) => /^\d{2}:\d{2}$/.test(time || '') ? Date.parse(date + 'T' + time + ':00+09:00') : NaN;
      const start = event.startAt ? Date.parse(event.startAt) : localTime(event.startTime);
      let end = event.endAt ? Date.parse(event.endAt) : localTime(event.endTime);
      if (!event.endAt && end < start) end += 86400000;
      const tentative = ['tentative','pending'].includes(event.status);
      if (!tentative && visible) confirmedDates.add(date);
      const hasEnd = end > start;
      const timeNote = !Number.isFinite(start) ? '시간 미정' : !hasEnd ? '종료 미정' : '';
      const reason = [title || '방송 일정', tentative ? '미정' : '', timeNote].filter(Boolean).join(' · ');
      if (visible) reasonByDate.set(date, reason);
      if (timeNote && (visible || dateSet.has(addDaysIso(date, 1)))) uncertainDates.add(date);
      // A start without an end establishes just the containing hour. It cannot establish free time.
      const knownEnd = hasEnd ? end : Math.floor(start / 3600000 + 1) * 3600000;
      markBusyInterval(days, fullDay, start, knownEnd, reason, busyKeys, reasonByKey);
      if (tentative) markBusyInterval(days, fullDay, start, knownEnd, reason, flexSuggestedKeys, reasonByKey);
    }
    return { offDates, confirmedDates, uncertainDates, busyKeys, flexSuggestedKeys, reasonByKey, reasonByDate };
  }


  function parseIcsBusyInfo(dates, icsText, { fullDay = false } = {}) {
    const busyKeys = new Set();
    const reasonByKey = new Map();
    const hourMs = 3600000;
    const days = calendarDays(dates);
    let skipped = 0;

    function timestamp(line) {
      const match = line?.match(/^[^:]*:(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i);
      if (!match) return NaN;
      const [, y, m, d, h, min, sec, utc] = match;
      const zone = line.match(/;TZID="?(.*?)"?(?:;|:)/i)?.[1];
      if (zone && !['Asia/Seoul', 'Asia/Tokyo', 'UTC', 'Etc/UTC'].includes(zone)) return NaN;
      const offset = utc || zone === 'UTC' || zone === 'Etc/UTC' ? 0 : 9 * hourMs;
      return Date.UTC(+y, +m - 1, +d, +(h || 0), +(min || 0), +(sec || 0)) - offset;
    }

    const unfolded = String(icsText || '').replace(/\r?\n[ \t]/g, '');
    for (const match of unfolded.matchAll(/^BEGIN:VEVENT\s*$([\s\S]*?)^END:VEVENT\s*$/gim)) {
      const body = match[1];
      if (/^(TRANSP:TRANSPARENT|STATUS:CANCELLED)\s*$/im.test(body)) continue;
      const startLine = body.match(/^DTSTART(?:;[^:\r\n]*)?:[^\r\n]+/im)?.[0];
      const endLine = body.match(/^DTEND(?:;[^:\r\n]*)?:[^\r\n]+/im)?.[0];
      const start = timestamp(startLine);
      const end = endLine ? timestamp(endLine) : start + (/:\d{8}$/.test(startLine || '') ? 24 * hourMs : 0);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || /^(RRULE|RDATE|DURATION|RECURRENCE-ID)[:;]/im.test(body)) {
        skipped++;
        continue;
      }
      const summary = cleanText(body.match(/^SUMMARY[^:\r\n]*:([^\r\n]+)/im)?.[1] || '일정', 60);
      markBusyInterval(days, fullDay, start, end, summary, busyKeys, reasonByKey);
    }
    return { busyKeys, reasonByKey, skipped };
  }


  function summarizeMasksRanges(dates, masks, startHour = 0, endHour = MAX_HOUR_INDEX) {
    const out = [];
    for (let i = 0; i < dates.length; i++) {
      const date = dates[i];
      const mask = (Number(masks?.[i]) || 0) >>> 0;
      let runStart = null;
      for (let h = startHour; h <= endHour + 1; h++) {
        const on = h <= endHour && ((mask & (1 << h)) !== 0);
        if (on && runStart == null) {
          runStart = h;
        } else if (!on && runStart != null) {
          out.push({
            date,
            dateLabel: formatKoDate(date),
            startHour: runStart,
            endHour: h,
            hours: h - runStart,
            text: `${formatKoDate(date)} ${formatHourRangeText(runStart, h)}`,
          });
          runStart = null;
        }
      }
    }
    return out;
  }

  function formatReplyText(poll, name, note, masks, flexMasks, token) {
    const ranges = (values) => summarizeMasksRanges(poll.dates, values, poll.startHour, poll.endHour);
    const ok = ranges(masks);
    const flex = ranges(flexMasks);
    const header = [
      '[합방 가능 시간 응답] ' + (name || '(닉네임을 입력해 주세요)'),
      '- 모임: ' + poll.title + (poll.game ? ' (' + poll.game + ')' : ''),
    ];
    const line = (label, list) => {
      const shown = list.slice(0, 3).map((range) => range.text).join(', ');
      return '- ' + label + ': ' + shown + (list.length > 3 ? ' 외 ' + (list.length - 3) + '구간' : '');
    };
    const detail = [];
    if (ok.length) detail.push(line('가능', ok));
    if (flex.length) detail.push(line('조율 가능', flex));
    if (!detail.length) detail.push('- 참여 가능한 시간 없음');
    if (note) detail.push('- 메모: ' + note);
    const text = [...header, ...detail, token].join('\n');
    if (text.length <= 2000) return text;
    const compact = ['- 가능 ' + ok.length + '구간 · 조율 가능 ' + flex.length + '구간', token].join('\n');
    const title = ('- 모임: ' + poll.title).slice(0, Math.max(0, 2000 - header[0].length - compact.length - 2));
    return [header[0], title, compact].filter(Boolean).join('\n');
  }

  function restoreReplyDraft(poll, name, note, states) {
    const key = 'dayline-meet-guest-draft:' + poll.id;
    const offered = poll.masks.map((mask, index) => mask | poll.flexMasks[index]);
    const candidates = new Set(masksToSlotKeys(poll.dates, offered));
    let lastWritten;
    let draft;
    try {
      lastWritten = sessionStorage.getItem(key);
      draft = JSON.parse(lastWritten);
    } catch {
      // An unavailable storage area must not stop editing or copying.
    }
    name.value = typeof draft?.name === 'string' ? draft.name.slice(0, name.maxLength) : '';
    note.value = typeof draft?.note === 'string' ? draft.note.slice(0, note.maxLength) : '';
    states.clear();
    for (const entry of Array.isArray(draft?.slots) ? draft.slots : []) {
      if (!Array.isArray(entry)) continue;
      const [slot, state] = entry;
      if (candidates.has(slot) && (state === 1 || state === 2)) states.set(slot, state);
    }
    return () => {
      const next = JSON.stringify({ name: name.value, note: note.value, slots: [...states] });
      if (next === lastWritten) return;
      lastWritten = next;
      try {
        sessionStorage.setItem(key, next);
      } catch {
        // The visible draft remains available in the current document.
      }
    };
  }

  function computeAvailabilityMatrix(poll, extraReplies = []) {
    const normPoll = normalizePoll(poll);
    const mergedMap = new Map();
    for (const r of normPoll.replies) mergedMap.set(replyIdentity(r), r);
    for (const r of Array.isArray(extraReplies) ? extraReplies : []) {
      const norm = normalizeReply(r, normPoll.dates);
      if (!norm) continue;
      const identity = replyIdentity(norm);
      const prev = mergedMap.get(identity);
      if (!prev || String(norm.at || '') >= String(prev.at || '')) {
        mergedMap.set(identity, norm);
      }
    }
    const guests = [...mergedMap.values()];
    const nameCounts = new Map();
    const nameOrdinals = new Map();
    for (const { name } of guests) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    const participants = [
      {
        name: normPoll.host,
        isHost: true,
        masks: normPoll.masks,
        flexMasks: normPoll.flexMasks || new Array(normPoll.dates.length).fill(0),
        note: normPoll.memo || '',
      },
      ...guests.map((r) => {
        let name = r.name;
        if (nameCounts.get(name) > 1) {
          const ordinal = (nameOrdinals.get(name) || 0) + 1;
          nameOrdinals.set(name, ordinal);
          name += ' (' + ordinal + ')';
        } else if (name === normPoll.host) {
          name += ' (참여자)';
        }
        return { ...r, name, isHost: false };
      }),
    ];
    const totalParticipants = participants.length;
    const cells = new Map();
    let maxCount = 0;

    for (let dIdx = 0; dIdx < normPoll.dates.length; dIdx++) {
      const date = normPoll.dates[dIdx];
      for (let h = normPoll.startHour; h <= normPoll.endHour; h++) {
        const bit = 1 << h;
        const hostOk = ((normPoll.masks[dIdx] >>> 0) & bit) !== 0;
        const hostFlex = (((normPoll.flexMasks?.[dIdx] || 0) >>> 0) & bit) !== 0;
        const hostCandidate = hostOk || hostFlex;
        const okNames = [];
        const flexNames = [];
        const availableNames = [];
        const missingNames = [];
        let availabilitySignature = '';
        for (const p of participants) {
          const isOk = ((p.masks[dIdx] >>> 0) & bit) !== 0;
          const isFl = !isOk && (((p.flexMasks?.[dIdx] || 0) >>> 0) & bit) !== 0;
          availabilitySignature += isOk ? '2' : isFl ? '1' : '0';
          if (isOk) {
            okNames.push(p.name);
            availableNames.push(p.name);
          } else if (isFl) {
            flexNames.push(p.name);
            availableNames.push(p.name);
          } else {
            missingNames.push(p.name);
          }
        }
        const count = availableNames.length;
        const okCount = okNames.length;
        const flexCount = flexNames.length;
        if (hostCandidate && count > maxCount) maxCount = count;
        cells.set(slotKey(date, h), {
          date,
          hour: h,
          hostCandidate,
          count,
          okCount,
          flexCount,
          totalParticipants,
          allGreenAvailable: totalParticipants > 0 && okCount === totalParticipants,
          everyoneAvailable: totalParticipants > 0 && count === totalParticipants,
          availabilitySignature,
          okNames,
          flexNames,
          availableNames,
          missingNames,
        });
      }
    }

    return {
      poll: normPoll,
      participants,
      totalParticipants,
      maxCount,
      cells,
    };
  }

  function rankRecommendedBlocks(matrix, options = {}) {
    const minHours = clampInt(options.minHours, 1, 12, Math.min(2, matrix?.poll?.durationHours || 2));
    const limit = clampInt(options.limit, 1, 20, 6);
    const { poll, participants, totalParticipants, cells } = matrix;
    const desiredHours = Math.max(minHours, poll.durationHours);
    const fullDay = isFullDayPoll(poll);
    const blocks = [];

    // Keep the same people throughout a session, even when others arrive or leave.
    for (const date of poll.dates) {
      const nextDate = fullDay ? addDaysIso(date, 1) : null;
      for (let startHour = poll.startHour; startHour <= poll.endHour; startHour++) {
        const first = cells.get(slotKey(date, startHour));
        if (!first?.hostCandidate || first.count < 2) continue;
        let states = Array.from(first.availabilitySignature, Number);
        let hours = 1;
        for (; hours < desiredHours; hours++) {
          const hour = startHour + hours;
          const next = hour <= poll.endHour ? cells.get(slotKey(date, hour))
            : nextDate ? cells.get(slotKey(nextDate, hour - 24)) : null;
          if (!next?.hostCandidate) break;
          const shared = states.map((state, index) => Math.min(state, Number(next.availabilitySignature[index])));
          if (!shared.some((state, index) => index > 0 && state > 0)) break;
          states = shared;
        }
        const okNames = [], flexNames = [], missingNames = [];
        states.forEach((state, index) => {
          const names = state === 2 ? okNames : state === 1 ? flexNames : missingNames;
          names.push(participants[index].name);
        });
        const count = okNames.length + flexNames.length;
        let confirmIssue = '';
        if (hours < desiredHours) confirmIssue = '필요한 ' + desiredHours + '시간 중 ' + hours + '시간만 겹칩니다.';
        else if (states[0] !== 2) confirmIssue = '주최자 시간 조율이 필요합니다.';
        else if (okNames.length < poll.minParticipants) confirmIssue = '확정에 필요한 ' + poll.minParticipants + '명 중 ' + okNames.length + '명만 가능합니다.';
        const endHour = startHour + hours;
        const start = resolveConfirmDateTime(date, startHour);
        const endDate = addDaysIso(date, Math.floor(endHour / 24));
        const endTime = String(endHour % 24).padStart(2, '0') + ':00';
        const timeRangeText = start.time + ' ~ ' + (endDate === start.date ? '' : formatKoDate(endDate) + ' ') + endTime;
        blocks.push({
          date, dateLabel: formatKoDate(start.date), startHour, endHour,
          hours, count, okCount: okNames.length, flexCount: flexNames.length, totalParticipants,
          everyoneAvailable: count === totalParticipants, allGreenAvailable: okNames.length === totalParticipants,
          okNames, flexNames, availableNames: [...okNames, ...flexNames], missingNames, confirmIssue,
          timeRangeText,
        });
      }
    }
    blocks.sort((a, b) =>
      Number(Boolean(a.confirmIssue)) - Number(Boolean(b.confirmIssue))
      || Number(b.hours >= desiredHours) - Number(a.hours >= desiredHours)
      || b.okCount - a.okCount || b.count - a.count || b.hours - a.hours
      || a.date.localeCompare(b.date) || a.startHour - b.startHour);
    return blocks.slice(0, limit);
  }


  function renderParticipantComparison(matrix) {
    const { poll, participants, cells } = matrix;
    const section = document.createElement('section');
    section.className = 'collab-comparison';
    const heading = document.createElement('h3');
    heading.textContent = '사람별 시간 비교';
    const bar = document.createElement('div');
    bar.className = 'collab-comparison-tools';
    bar.append(heading);
    const dateIndexes = candidateGrid(poll).dateIndexes;
    const viewport = document.createElement('div');
    viewport.className = 'collab-comparison-scroll';
    viewport.setAttribute('role', 'region');
    viewport.setAttribute('aria-label', '사람별 가능한 시간표');
    viewport.tabIndex = 0;
    const table = document.createElement('table');
    viewport.append(table);
    section.append(bar, viewport);
    if (!dateIndexes.length) return section;
    const tableCell = (parent, tag, text, scope) => {
      const cell = document.createElement(tag);
      if (scope) cell.scope = scope;
      cell.textContent = text;
      parent.append(cell);
      return cell;
    };
    function showDate(date) {
      const offered = [];
      for (let hour = poll.startHour; hour <= poll.endHour; hour++) {
        const cell = cells.get(slotKey(date, hour));
        if (cell?.hostCandidate) offered.push(cell);
      }
      table.replaceChildren();
      table.setAttribute('aria-label', formatKoDate(date) + ' 시간별 응답 (KST)');
      const headers = table.createTHead().insertRow();
      tableCell(headers, 'th', '참가자', 'col');
      for (const cell of offered) tableCell(headers, 'th', formatHourLabel(cell.hour), 'col');
      const body = table.createTBody();
      participants.forEach((participant, index) => {
        const row = body.insertRow();
        tableCell(row, 'th', participant.name + (participant.isHost ? ' · 주최' : ''), 'row');
        for (const cell of offered) {
          const state = cell.availabilitySignature[index];
          const label = state === '2' ? '가능' : state === '1' ? '조율' : '미선택';
          tableCell(row, 'td', label).dataset.state = state;
        }
      });
      const total = table.createTFoot().insertRow();
      tableCell(total, 'th', '가능 인원', 'row');
      for (const cell of offered) tableCell(total, 'td', cell.okCount + '명');
      viewport.scrollLeft = 0;
    }
    const dates = dateIndexes.map(index => poll.dates[index]);
    const first = dates.find(date => {
      for (let hour = poll.startHour; hour <= poll.endHour; hour++) {
        const cell = cells.get(slotKey(date, hour));
        if (cell?.hostCandidate && cell.okCount > 1) return true;
      }
      return false;
    }) || dates[0];
    if (dates.length > 1) {
      const select = document.createElement('select');
      select.setAttribute('aria-label', '비교할 날짜');
      for (const date of dates) select.add(new Option(formatKoDate(date), date));
      select.value = first;
      select.addEventListener('change', () => showDate(select.value));
      bar.append(select);
    } else {
      const dateLabel = document.createElement('span');
      dateLabel.textContent = formatKoDate(first);
      bar.append(dateLabel);
    }
    showDate(first);
    return section;
  }

  function renderCollabSummaryCanvas(canvas, pollInput, matrix, recs) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    const poll = normalizePoll(pollInput);
    const width = 960;
    const height = 540;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const gamePreset = GAME_PRESETS.find((g) => g.key === poll.gameKey || g.label === poll.game) || GAME_PRESETS[6];
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, '#0f1b29');
    grad.addColorStop(1, '#18293d');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = `${gamePreset.accent}22`;
    ctx.beginPath();
    ctx.arc(width - 140, 110, 190, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = '#334a66';
    ctx.lineWidth = 2;
    ctx.strokeRect(20, 20, width - 40, height - 40);

    ctx.fillStyle = gamePreset.accent;
    ctx.font = 'bold 18px "Malgun Gothic", sans-serif';
    ctx.fillText(`DAYLINE 합방 브리핑 · ${gamePreset.badge} ${poll.game || gamePreset.label} · ${poll.partySize}인 · 약 ${poll.durationHours}시간`, 48, 66);

    ctx.fillStyle = '#f3f7fc';
    ctx.font = 'bold 34px "Malgun Gothic", sans-serif';
    ctx.fillText(poll.title.slice(0, 28), 48, 116);

    const names = (matrix?.participants || []).map((p) => (p.isHost ? `👑 ${p.name}` : p.name));
    ctx.fillStyle = '#9bb0c9';
    ctx.font = '18px "Malgun Gothic", sans-serif';
    ctx.fillText(`참여 현황 (${names.length}/${poll.partySize}명): ${names.join(' · ').slice(0, 56)}`, 48, 156);

    const topRecs = (recs || []).slice(0, 3);
    topRecs.forEach((b, idx) => {
      const y = 200 + idx * 96;
      ctx.fillStyle = b.allGreenAvailable ? 'rgba(39, 211, 140, 0.16)' : (b.everyoneAvailable ? 'rgba(250, 204, 21, 0.14)' : 'rgba(255, 255, 255, 0.05)');
      ctx.fillRect(48, y, width - 96, 80);
      ctx.strokeStyle = b.allGreenAvailable ? '#27d38c' : (b.everyoneAvailable ? '#facc15' : '#415a77');
      ctx.strokeRect(48, y, width - 96, 80);

      const badge = b.allGreenAvailable ? '🟢 전원 가능' : (b.everyoneAvailable ? '🟡 조율 포함 전원' : `${b.count}/${b.totalParticipants}명`);
      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 22px "Malgun Gothic", sans-serif';
      ctx.fillText(`${idx + 1}. ${b.dateLabel} ${b.timeRangeText} (${b.hours}시간)  —  ${badge}`, 68, y + 34);

      ctx.fillStyle = '#b4c6dc';
      ctx.font = '16px "Malgun Gothic", sans-serif';
      const flNote = b.flexNames?.length ? ` · 🟡 조율: ${b.flexNames.join(', ')}` : '';
      ctx.fillText(`가능: ${b.okNames.join(', ') || '없음'}${flNote}`.slice(0, 68), 68, y + 62);
    });

    if (!topRecs.length) {
      ctx.fillStyle = '#9bb0c9';
      ctx.font = '20px "Malgun Gothic", sans-serif';
      ctx.fillText('후보 시간과 참여자 응답을 선택하면 추천 시간표가 여기에 표시됩니다.', 48, 250);
    }

    ctx.fillStyle = '#7c92ac';
    ctx.font = '15px "Malgun Gothic", sans-serif';
    ctx.fillText('CVA-Dayline · 로그인 없이 가능한 시간 드래그 후 DAYLINE-REPLY 코드로 회신', 48, height - 38);
    return canvas;
  }

  function candidateGrid(poll) {
    const hours = [];
    for (let hour = poll.startHour; hour <= poll.endHour; hour++) hours.push(hour);
    const rangeMask = hours.reduce((mask, hour) => mask | (1 << hour), 0);
    const dateIndexes = [];
    let offeredHours = 0;
    poll.dates.forEach((_, index) => {
      const offered = (poll.masks[index] | poll.flexMasks[index]) & rangeMask;
      if (!offered) return;
      dateIndexes.push(index);
      offeredHours |= offered;
    });
    return { hours: hours.filter((hour) => offeredHours & (1 << hour)), dateIndexes };
  }

  function formatDiscordPollInvite(poll, shareUrl = '') {
    const norm = normalizePoll(poll);
    const mergedMasks = norm.dates.map((_, i) => ((norm.masks[i] || 0) | (norm.flexMasks?.[i] || 0)) >>> 0);
    const ranges = summarizeMasksRanges(norm.dates, mergedMasks, norm.startHour, norm.endHour);
    const lines = [
      `🎮 **[합방 모집] ${norm.title}**${norm.game ? ` (${norm.game})` : ''} · ${norm.partySize}인 · 약 ${norm.durationHours}시간 (호스트: ${norm.host})`,
      norm.memo ? `> ${norm.memo}` : null,
      ranges.length
        ? `• 후보 시간(${ranges.length}구간): ${ranges.slice(0, 5).map((r) => r.text).join(', ')}${ranges.length > 5 ? ` 외 ${ranges.length - 5}개` : ''}`
        : '• 후보 날짜와 시간을 선택해 주세요.',
      shareUrl
        ? `• 아래 링크를 눌러 🟢가능 / 🟡조율가능 시간을 드래그해 주세요!\n${shareUrl}`
        : '• 첨부한 시간표 파일을 열어 가능한 시간을 표시해 주세요.',
      '• [응답 복사]를 눌러 이 대화에 붙여넣어 주세요.',
    ].filter(Boolean);
    return lines.join('\n');
  }

  function formatDiscordConfirmMessage(poll, block) {
    const norm = normalizePoll(poll);
    if (!block || block.confirmIssue !== '') throw new Error(block?.confirmIssue || '확정할 수 있는 시간을 선택해 주세요.');
    const who = block.okNames.join(', ');
    const start = resolveConfirmDateTime(block.date, block.startHour);
    const endDate = addDaysIso(block.date, Math.floor(block.endHour / 24));
    const endTime = String(block.endHour % 24).padStart(2, '0') + ':00';
    const timeText = start.date + ' ' + start.time + ' ~ ' + (endDate === start.date ? '' : endDate + ' ') + endTime;
    return [
      `✅ **[합방 일정 확정] ${norm.title}**${norm.game ? ` (${norm.game})` : ''}`,
      `• 일시: **${timeText}** (${block.hours}시간 · KST)`,
      `• 참여 멤버: ${who}`,
      norm.memo ? `• 안내: ${norm.memo}` : null,
    ].filter(Boolean).join('\n');
  }

  function safeEmbedJson(obj) {
    return JSON.stringify(obj)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  function createReplyDayToggle(date, keys, states, getBrush, onChange) {
    const label = document.createElement('label');
    label.className = 'meet-day-toggle';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.dataset.wholeDate = date;
    check.disabled = !keys.length;
    label.append(check, formatKoDate(date));

    function selectedCount(brush) {
      let count = 0;
      for (const key of keys) {
        const value = states.get(key);
        if (brush ? value === brush : Boolean(value)) count++;
      }
      return count;
    }

    function refresh() {
      const brush = getBrush();
      const count = selectedCount(brush);
      check.checked = keys.length > 0 && count === keys.length;
      check.indeterminate = count > 0 && count < keys.length;
      const action = brush === 2 ? '가능' : brush === 1 ? '조율 가능' : '선택 지우기';
      check.setAttribute('aria-label', formatKoDate(date) + ' 이날 후보 전체 · ' + action);
    }

    check.addEventListener('change', () => {
      const brush = getBrush();
      const clear = !brush || selectedCount(brush) === keys.length;
      for (const key of keys) {
        if (clear) states.delete(key);
        else states.set(key, brush);
      }
      onChange();
    });
    refresh();
    return { label, refresh };
  }

  function buildStandaloneCollabHtml(pollInput) {
    const poll = normalizePoll(pollInput);
    const embeddedJson = safeEmbedJson(poll);
    return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${poll.title.replace(/[<>&"]/g, '')} · 합방 조율기</title>
<style>
  :root{--bg:#0b111b;--card:#131c2b;--line:rgba(148,163,184,.24);--text:#eef4ff;--muted:#9fb0c8;--accent:#28d18a;--flex:#facc15;}
  *{box-sizing:border-box}
  body{margin:0;background:radial-gradient(circle at 20% 0%,#16243a,#0b111b 60%);color:var(--text);font-family:"Pretendard Variable","Malgun Gothic",system-ui,sans-serif;line-height:1.5;padding:24px 16px 48px}
  .wrap{max-width:980px;margin:0 auto;display:grid;gap:16px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;box-shadow:0 16px 36px rgba(0,0,0,.35)}
  h1{margin:0 0 6px;font-size:1.35rem}
  p{margin:0;color:var(--muted);font-size:.92rem}
  .badges{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}
  .badge{font-size:.78rem;font-weight:700;padding:4px 10px;border-radius:999px;background:rgba(239,165,150,.14);border:1px solid rgba(239,165,150,.4);color:#ffd8cf}
  .row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr));gap:10px;margin-block-end:12px}
  .slot-controls{margin-block-end:10px}
  .meet-day-toggle{display:flex;align-items:center;justify-content:center;gap:6px;min-block-size:44px;padding-inline:6px;white-space:nowrap;cursor:pointer}
  .meet-day-toggle input{inline-size:16px;block-size:16px;flex:none;margin:0;accent-color:var(--accent)}
  .meet-day-toggle:focus-within{outline:2px solid var(--accent);outline-offset:-2px}
  th:has(.meet-day-toggle){padding:0}
  .grid-tip{margin-block-end:6px;font-size:.82rem}
  label{display:grid;gap:4px;min-width:0;font-size:.82rem;color:var(--muted)}
  input{background:#0b1220;border:1px solid var(--line);border-radius:10px;color:var(--text);padding:9px 12px;font:inherit;min-width:0;width:100%}
  .btn{border:1px solid rgba(40,209,138,.45);background:rgba(40,209,138,.18);color:#c8ffe8;border-radius:10px;padding:9px 14px;font-weight:700;cursor:pointer;font:inherit}
  .btn.secondary{border-color:var(--line);background:rgba(255,255,255,.04);color:var(--text);font-weight:600}
  .btn.is-active{border-color:#28d18a;background:rgba(40,209,138,.28);color:#fff}
  .grid-wrap{overflow:auto;max-block-size:clamp(260px,52vh,480px);border:1px solid var(--line);border-radius:12px;background:#0b111c;user-select:none}
  table{border-collapse:separate;border-spacing:0;width:100%;min-width:520px}
  table.is-candidates-only{min-width:0}
  table.is-candidates-only .no-candidate{display:none}
  th:not(:first-child){min-inline-size:70px}
  .card{min-inline-size:0}
  th,td{border:1px solid rgba(148,163,184,.14);text-align:center;padding:0;height:32px;font-size:.78rem}
  th{padding:6px 4px;background:#111927;color:var(--muted);position:sticky;top:0;z-index:2}
  th.hr{position:sticky;top:auto;left:0;z-index:1;width:90px;color:var(--muted);background:#101826;font-variant-numeric:tabular-nums;padding:0 6px;white-space:nowrap}
  td.slot{cursor:pointer;background:#0e1726;transition:background .08s}
  td.slot.off{background:#090d14;opacity:.35;cursor:not-allowed}
  td.slot.cand{background:rgba(59,130,246,.16)}
  .slot button{display:block;min-block-size:44px;width:100%;color:inherit;background:transparent;border:0;cursor:pointer;font:inherit}
  .slot button:focus-visible{outline:2px solid #eef4ff;outline-offset:-3px}
  td.slot.pick-ok{background:rgba(40,209,138,.7)!important;color:#052618;font-weight:700}
  td.slot.pick-flex{background:rgba(250,204,21,.68)!important;color:#271e03;font-weight:700}
  .status{font-size:.86rem;color:#86efac}
  .status:not(:empty){margin-bottom:8px}
  summary{color:var(--muted);font-size:.86rem;cursor:pointer}
  textarea{width:100%;min-height:84px;margin-block-start:6px;background:#09101a;border:1px solid var(--line);border-radius:10px;color:var(--text);padding:10px;font:12px/1.45 Consolas,monospace}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="badges" id="poll-badges"></div>
    <h1 id="poll-title"></h1>
    <p id="poll-sub"></p>
  </div>
  <div class="card">
    <div class="fields">
      <label>내 닉네임<input id="guest-name" maxlength="32" placeholder="예: 루나"></label>
      <label>조율 메모 (선택)<input id="guest-note" maxlength="120" placeholder="예: 1부 방송 당기면 9시 가능해요"></label>
    </div>
    <div class="row slot-controls" role="group" aria-label="시간 선택 도구">
      <button type="button" class="btn is-active" id="brush-ok" aria-pressed="true">가능</button>
      <button type="button" class="btn secondary" id="brush-flex" aria-pressed="false">조율 가능</button>
      <button type="button" class="btn secondary" id="brush-clear" aria-pressed="false">선택 지우기</button>
      <button type="button" class="btn secondary" id="btn-all-cand">전체 후보 가능</button>
      <button type="button" class="btn secondary" id="btn-all-hours" aria-controls="meet-grid" aria-pressed="false">전체 시간 표시</button>
    </div>
    <p class="grid-tip">날짜를 누르면 그날의 후보를 한꺼번에 선택합니다.</p>
    <div class="grid-wrap" role="region" aria-label="합방 응답 시간표"><table id="meet-grid"></table></div>
  </div>
  <div class="card">
    <div class="row" style="justify-content:space-between;margin-bottom:10px">
      <strong>응답 보내기</strong>
      <button type="button" class="btn" id="btn-copy-reply">응답 복사</button>
      <button type="button" class="btn secondary" id="btn-copy-unavailable">가능한 시간 없음</button>
    </div>
    <div class="status" id="reply-status" aria-live="polite"></div>
    <details id="reply-details">
      <summary>응답 미리보기</summary>
      <textarea id="reply-preview" readonly aria-label="응답 미리보기"></textarea>
    </details>
  </div>
</div>
<script id="collab-poll-data" type="application/json">${embeddedJson}</script>
<script>
(function(){
  const poll = JSON.parse(document.getElementById('collab-poll-data').textContent);
  const MAX_HOUR_INDEX = ${MAX_HOUR_INDEX};
  const MAX_DATES = ${MAX_DATES};
  const KO_WEEKDAYS = ${JSON.stringify(KO_WEEKDAYS)};
  ${[clampInt, isIsoDate, formatKoDate, formatHourRangeText, masksToSlotKeys, slotKey, summarizeMasksRanges, formatReplyText, restoreReplyDraft, isParticipantId, getReplyParticipantId, createReplyDayToggle].map((fn) => fn.toString()).join('\n')}
  function fmtHr(h){return (h>=24?'익일 ':'')+String(h%24).padStart(2,'0')+':00';}
  function b64u(s){const b=new TextEncoder().encode(s);let bin='';for(let i=0;i<b.length;i++)bin+=String.fromCharCode(b[i]);return btoa(bin).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/g,'');}
  document.getElementById('poll-title').textContent = '🎮 ' + (poll.title || '합방 시간 맞추기');
  document.getElementById('poll-sub').textContent = '호스트: ' + (poll.host || '호스트') + (poll.memo ? ' · ' + poll.memo : '');
  const badges = document.getElementById('poll-badges');
  [poll.game || '합방', (poll.partySize||4)+'인 모집', '약 '+(poll.durationHours||3)+'시간'].forEach(function(txt){
    const s = document.createElement('span'); s.className='badge'; s.textContent=txt; badges.appendChild(s);
  });
  let brush = 2; // 2=ok, 1=flex, 0=clear
  const dayControls = [];
  const states = new Map();
  const participantId = getReplyParticipantId(poll.id);
  const saveDraft = restoreReplyDraft(poll, document.getElementById('guest-name'), document.getElementById('guest-note'), states);
  function syncBrush(){
    document.getElementById('btn-all-cand').textContent = brush === 2 ? '전체 후보 가능' : brush === 1 ? '전체 후보 조율 가능' : '전체 후보 지우기';
    for (const control of dayControls) control.refresh();
    for (const [id, choice] of [['brush-ok', 2], ['brush-flex', 1], ['brush-clear', 0]]) {
      const button = document.getElementById(id);
      const active = brush === choice;
      button.className = active ? 'btn is-active' : 'btn secondary';
      button.setAttribute('aria-pressed', String(active));
    }
  }
  document.getElementById('brush-ok').addEventListener('click', function(){brush=2;syncBrush();});
  document.getElementById('brush-flex').addEventListener('click', function(){brush=1;syncBrush();});
  document.getElementById('brush-clear').addEventListener('click', function(){brush=0;syncBrush();});

  const table = document.getElementById('meet-grid');
  const compactView = ${JSON.stringify(candidateGrid(poll))};
  const showHours = document.getElementById('btn-all-hours');
  table.classList.toggle('is-candidates-only', compactView.hours.length > 0);
  showHours.hidden = !compactView.hours.length;
  showHours.addEventListener('click', () => {
    const compact = table.classList.toggle('is-candidates-only');
    showHours.setAttribute('aria-pressed', String(!compact));
    table.parentElement.scrollTo(0, 0);
  });
  const thead = document.createElement('thead');
  const htr = document.createElement('tr');
  const corner = document.createElement('th'); corner.scope='col'; corner.textContent='시간 (KST)'; htr.appendChild(corner);
  const columns = poll.dates.map((date, index) => {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = formatKoDate(date);
    th.classList.toggle('no-candidate', !compactView.dateIndexes.includes(index));
    htr.appendChild(th);
    return { date, th, keys: [] };
  });
  thead.appendChild(htr); table.appendChild(thead);

  let dragging=false, dragTarget=2;
  window.addEventListener('pointerup', function(){dragging=false;});
  window.addEventListener('pointercancel', function(){dragging=false;});
  const tbody = document.createElement('tbody');
  function refreshCells(){
    tbody.querySelectorAll('td.slot[data-key]').forEach(function(td){
      const k = td.getAttribute('data-key');
      const v = states.get(k) || 0;
      td.classList.toggle('pick-ok', v === 2);
      td.classList.toggle('pick-flex', v === 1);
      td.firstElementChild.textContent = v === 2 ? '가능' : v === 1 ? '조율' : '';
      td.firstElementChild.setAttribute('aria-pressed', String(Boolean(v)));
    });
    for (const control of dayControls) control.refresh();
    updatePreview();
  }
  for(let h = poll.startHour; h <= poll.endHour; h++){
    const tr=document.createElement('tr');
    tr.classList.toggle('no-candidate', !compactView.hours.includes(h));
    const hcell=document.createElement('th'); hcell.scope='row'; hcell.className='hr'; hcell.textContent=fmtHr(h); tr.appendChild(hcell);
    poll.dates.forEach(function(d, idx){
      const td=document.createElement('td');
      const cand = ((((Number(poll.masks[idx]||0)>>>0)|(Number((poll.flexMasks&&poll.flexMasks[idx])||0)>>>0)) & (1<<h))) !== 0;
      const key = d + '@' + h;
      if(!cand){
        td.className='slot off';
        td.classList.toggle('no-candidate', !compactView.dateIndexes.includes(idx));
        tr.appendChild(td);
        return;
      }
      columns[idx].keys.push(key);
      td.className='slot cand'; td.setAttribute('data-key', key);
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-label', formatKoDate(d) + ' ' + fmtHr(h));
      td.append(button);
      const pick = (draggingNow) => {
        dragging = draggingNow;
        dragTarget = brush && brush !== states.get(key) ? brush : 0;
        if (dragTarget) states.set(key, dragTarget);
        else states.delete(key);
        refreshCells();
      };
      button.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'touch' || event.button !== 0) return;
        event.preventDefault();
        pick(true);
      });
      button.addEventListener('click', (event) => {
        if (event.pointerType === 'touch' || event.detail === 0) pick(false);
      });
      td.addEventListener('pointerenter', function(){
        if(!dragging) return;
        if(dragTarget===0) states.delete(key); else states.set(key, dragTarget);
        refreshCells();
      });
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  for (const { date, th, keys } of columns) {
    if (!keys.length) continue;
    const control = createReplyDayToggle(date, keys, states, () => brush, refreshCells);
    th.replaceChildren(control.label);
    dayControls.push(control);
  }

  function buildReplyText(unavailable = false){
    const name=(document.getElementById('guest-name').value||'').trim();
    const note=(document.getElementById('guest-note').value||'').trim();
    const okM = poll.dates.map(function(d){let m=0;for(let h=poll.startHour;h<=poll.endHour;h++){if(!unavailable && states.get(d+'@'+h)===2)m=(m|(1<<h))>>>0;}return m;});
    const flM = poll.dates.map(function(d){let m=0;for(let h=poll.startHour;h<=poll.endHour;h++){if(!unavailable && states.get(d+'@'+h)===1)m=(m|(1<<h))>>>0;}return m;});
    const payload = { v:2, id:poll.id, n:name||'참여자', ...(participantId ? { p: participantId } : {}), d:poll.dates, m:okM, ...(flM.some(Boolean)?{fm:flM}:{}), o:note, a:new Date().toISOString() };
    const token = 'DAYLINE-REPLY:' + b64u(JSON.stringify(payload));
    return formatReplyText(poll, name, note, okM, flM, token);
  }
  function updatePreview(){
    saveDraft();
    document.getElementById('reply-preview').value = buildReplyText();
  }
  document.getElementById('guest-name').addEventListener('input', updatePreview);
  document.getElementById('guest-note').addEventListener('input', updatePreview);
  document.getElementById('btn-all-cand').addEventListener('click', function(){
    for (const { keys } of columns) {
      for (const key of keys) {
        if (brush) states.set(key, brush);
        else states.delete(key);
      }
    }
    refreshCells();
  });
  async function copyReply(unavailable) {
    const name = document.getElementById('guest-name');
    const status = document.getElementById('reply-status');
    const preview = document.getElementById('reply-preview');
    if (!name.value.trim()) {
      status.textContent = '닉네임을 먼저 입력해 주세요.';
      name.focus();
      return;
    }
    if (!unavailable && !states.size) {
      status.textContent = '시간을 선택하거나 [가능한 시간 없음]으로 응답해 주세요.';
      return;
    }
    const text = buildReplyText(unavailable);
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = unavailable ? '가능한 시간 없음 응답을 복사했어요.' : '응답을 복사했어요. 호스트에게 보내세요.';
    } catch {
      document.getElementById('reply-details').open = true;
      preview.value = text;
      preview.focus();
      preview.select();
      status.textContent = '선택된 응답을 복사해서 호스트에게 보내세요.';
    }
  }

  document.getElementById('btn-copy-reply').addEventListener('click', () => void copyReply(false));
  document.getElementById('btn-copy-unavailable').addEventListener('click', () => void copyReply(true));
  refreshCells();
})();
</script>
</body>
</html>`;
  }

  return {
    MAX_DATES,
    MAX_REPLIES,
    MAX_HOUR_INDEX,
    DEFAULT_START_HOUR,
    DEFAULT_END_HOUR,
    GAME_PRESETS,
    addDaysIso,
    formatKoDate,
    formatHourLabel,
    formatStreamerHourLabel,
    formatHourRangeText,
    isFullDayPoll,
    resolveConfirmDateTime,
    slotsToMasks,
    masksToSlotKeys,
    candidateGrid,
    createReplyDayToggle,
    slotKey,
    normalizePoll,
    encodePollToken,
    decodePollToken,
    encodeReplyToken,
    decodeReplyToken,
    getReplyParticipantId,
    replyIdentity,
    extractRepliesFromText,
    computeBusyInfoFromDayline,
    parseIcsBusyInfo,
    summarizeMasksRanges,
    formatReplyText,
    restoreReplyDraft,
    computeAvailabilityMatrix,
    rankRecommendedBlocks,
    renderParticipantComparison,
    renderCollabSummaryCanvas,
    formatDiscordPollInvite,
    formatDiscordConfirmMessage,
    buildStandaloneCollabHtml,
  };
}));
