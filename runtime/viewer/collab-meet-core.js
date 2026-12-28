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
  const DEFAULT_START_HOUR = 12;
  const DEFAULT_END_HOUR = 23;
  const KO_WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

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

  function formatKoDate(isoDate) {
    if (!isIsoDate(isoDate)) return String(isoDate || '');
    const [y, m, d] = isoDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    const wd = KO_WEEKDAYS[dt.getUTCDay()] || '';
    return `${m}/${d}(${wd})`;
  }

  function formatHourLabel(hour) {
    const h = clampInt(hour, 0, 23, 0);
    return `${String(h).padStart(2, '0')}:00`;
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
        hour = clampInt(item[1], 0, 23, -1);
      } else if (item && typeof item === 'object') {
        date = String(item.date || '');
        hour = clampInt(item.hour, 0, 23, -1);
      } else if (typeof item === 'string') {
        const m = item.match(/^(\d{4}-\d{2}-\d{2})[@T:](\d{1,2})$/);
        if (m) {
          date = m[1];
          hour = clampInt(m[2], 0, 23, -1);
        }
      }
      const idx = dateIndex.get(date);
      if (idx == null || hour < 0 || hour > 23) continue;
      masks[idx] = (masks[idx] | (1 << hour)) >>> 0;
    }
    return masks;
  }

  function masksToSlotKeys(dates, masks) {
    const keys = [];
    for (let i = 0; i < dates.length; i++) {
      const mask = (Number(masks?.[i]) || 0) >>> 0;
      for (let h = 0; h < 24; h++) {
        if ((mask & (1 << h)) !== 0) {
          keys.push(`${dates[i]}@${h}`);
        }
      }
    }
    return keys;
  }

  function slotKey(date, hour) {
    return `${date}@${clampInt(hour, 0, 23, 0)}`;
  }

  function normalizeReply(rawReply, dates) {
    if (!rawReply || typeof rawReply !== 'object') return null;
    const name = cleanText(rawReply.name || rawReply.n, 40);
    if (!name) return null;
    const masks = Array.isArray(rawReply.masks || rawReply.m)
      ? dates.map((_, idx) => (Number((rawReply.masks || rawReply.m)[idx]) || 0) >>> 0)
      : slotsToMasks(dates, rawReply.slots || rawReply.s || []);
    return {
      name,
      masks,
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
    const sh = clampInt(src.sh ?? src.startHour, 0, 23, DEFAULT_START_HOUR);
    const ehRaw = clampInt(src.eh ?? src.endHour, 0, 23, DEFAULT_END_HOUR);
    const eh = Math.max(sh, ehRaw);
    const rawMasks = src.masks || src.m;
    const masks = Array.isArray(rawMasks)
      ? dates.map((_, idx) => (Number(rawMasks[idx]) || 0) >>> 0)
      : slotsToMasks(dates, src.slots || src.s || []);
    const replies = [];
    for (const r of Array.isArray(src.replies || src.r) ? (src.replies || src.r) : []) {
      const norm = normalizeReply(r, dates);
      if (norm) replies.push(norm);
      if (replies.length >= MAX_REPLIES) break;
    }
    return {
      v: 1,
      id: cleanText(src.id || src.i || '', 24) || `m${Date.now().toString(36)}`,
      title: cleanText(src.title || src.t || '합방 시간 맞추기', 80) || '합방 시간 맞추기',
      host: cleanText(src.host || src.h || '호스트', 40) || '호스트',
      memo: cleanText(src.memo || src.o || '', 220),
      dates,
      startHour: sh,
      endHour: eh,
      masks,
      replies,
    };
  }

  function encodePollToken(input) {
    const poll = normalizePoll(input);
    const compact = {
      v: 1,
      i: poll.id,
      t: poll.title,
      h: poll.host,
      d: poll.dates,
      sh: poll.startHour,
      eh: poll.endHour,
      m: poll.masks,
    };
    if (poll.memo) compact.o = poll.memo;
    if (poll.replies.length) {
      compact.r = poll.replies.map((r) => ({
        n: r.name,
        m: r.masks,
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
      v: 1,
      id: cleanText(poll?.id || replyInput?.pollId || '', 24),
      n: norm.name,
      d: dates,
      m: norm.masks,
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
    let mappedMasks = replyMasks;
    if (Array.isArray(pollDates) && pollDates.length) {
      const slotPairs = [];
      for (let i = 0; i < replyDates.length; i++) {
        const mask = (Number(replyMasks[i]) || 0) >>> 0;
        for (let h = 0; h < 24; h++) {
          if ((mask & (1 << h)) !== 0) slotPairs.push([replyDates[i], h]);
        }
      }
      mappedMasks = slotsToMasks(pollDates, slotPairs);
    }
    const targetDates = Array.isArray(pollDates) && pollDates.length ? pollDates : replyDates;
    return {
      pollId: cleanText(parsed.id || '', 24),
      ...normalizeReply({
        name: parsed.n,
        masks: mappedMasks,
        note: parsed.o || '',
        at: parsed.a || '',
      }, targetDates),
    };
  }

  function extractRepliesFromText(text, pollDates, pollId = '') {
    const raw = String(text || '');
    const re = /DAYLINE-REPLY:([A-Za-z0-9_-]+)/g;
    const byName = new Map();
    let match;
    while ((match = re.exec(raw)) !== null) {
      try {
        const decoded = decodeReplyToken(match[1], pollDates);
        if (pollId && decoded.pollId && decoded.pollId !== pollId) continue;
        if (!decoded?.name) continue;
        const prev = byName.get(decoded.name);
        if (!prev || String(decoded.at || '') >= String(prev.at || '')) {
          byName.set(decoded.name, decoded);
        }
      } catch {
        // Ignore malformed token inside chat paste
      }
    }
    return [...byName.values()];
  }

  function parseTimeHour(timeStr) {
    const m = String(timeStr || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const hh = clampInt(m[1], 0, 23, 0);
    return hh;
  }

  function computeBusyInfoFromDayline(dates, scheduleData) {
    const offDates = new Set();
    const confirmedDates = new Set();
    const busyKeys = new Set();
    const reasonByKey = new Map();
    const reasonByDate = new Map();

    const dateSet = new Set(Array.isArray(dates) ? dates : []);
    const schedulesMap = (scheduleData && typeof scheduleData === 'object' && scheduleData.schedules && typeof scheduleData.schedules === 'object')
      ? scheduleData.schedules
      : {};
    const items = Array.isArray(scheduleData?.items) ? scheduleData.items : [];
    const itemByDate = new Map();
    for (const item of items) {
      const d = String(item?.date || '').slice(0, 10);
      if (d) itemByDate.set(d, item);
    }

    for (const date of dateSet) {
      const rec = schedulesMap[date] || itemByDate.get(date) || null;
      if (!rec) continue;
      const status = String(rec.status || '').trim();
      const title = cleanText(rec.title || rec.offReason || '', 60);
      if (status === 'off' || status === 'rest') {
        offDates.add(date);
        reasonByDate.set(date, title ? `휴방 (${title})` : '휴방 예정');
        for (let h = 0; h < 24; h++) {
          const k = slotKey(date, h);
          busyKeys.add(k);
          reasonByKey.set(k, reasonByDate.get(date));
        }
      } else if (status === 'confirmed' || status === 'stream' || status === 'live') {
        confirmedDates.add(date);
        const startH = parseTimeHour(rec.startTime) ?? 19;
        const endH = Math.min(23, startH + 4);
        reasonByDate.set(date, `${String(startH).padStart(2, '0')}:00~ 방송 (${title || '일정'})`);
        for (let h = startH; h <= endH; h++) {
          const k = slotKey(date, h);
          busyKeys.add(k);
          reasonByKey.set(k, `내 방송 일정 (${title || `${startH}시`})`);
        }
      } else if (status === 'pending' || status === 'tentative') {
        reasonByDate.set(date, title ? `미정 (${title})` : '미정');
      }
    }

    return {
      offDates,
      confirmedDates,
      busyKeys,
      reasonByKey,
      reasonByDate,
    };
  }

  function parseIcsBusyInfo(dates, icsText) {
    const busyKeys = new Set();
    const reasonByKey = new Map();
    const dateSet = new Set(Array.isArray(dates) ? dates : []);
    const unfolded = String(icsText || '').replace(/\r?\n[ \t]/g, '');
    const blocks = unfolded.split(/BEGIN:VEVENT/i).slice(1);
    for (const block of blocks) {
      const endIdx = block.search(/END:VEVENT/i);
      const body = endIdx >= 0 ? block.slice(0, endIdx) : block;
      const summary = cleanText((body.match(/SUMMARY[^:]*:([^\r\n]+)/i)?.[1] || '일정'), 60);
      const dtStartRaw = body.match(/DTSTART[^:]*:(\d{8})(?:T(\d{2})\d{4}(Z)?)?/i);
      if (!dtStartRaw) continue;
      const rawDate = dtStartRaw[1];
      let iso = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
      let startHour = dtStartRaw[2] != null ? clampInt(dtStartRaw[2], 0, 23, 19) : 0;
      if (dtStartRaw[2] != null && dtStartRaw[3]) {
        const utcMs = Date.UTC(+rawDate.slice(0, 4), +rawDate.slice(4, 6) - 1, +rawDate.slice(6, 8), startHour, 0, 0) + 9 * 3600 * 1000;
        const kst = new Date(utcMs);
        iso = `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')}`;
        startHour = kst.getUTCHours();
      }
      if (!dateSet.has(iso)) continue;
      if (dtStartRaw[2] == null) {
        for (let h = 0; h < 24; h++) {
          const k = slotKey(iso, h);
          busyKeys.add(k);
          reasonByKey.set(k, summary);
        }
      } else {
        for (let h = startHour; h <= Math.min(23, startHour + 3); h++) {
          const k = slotKey(iso, h);
          busyKeys.add(k);
          reasonByKey.set(k, summary);
        }
      }
    }
    return { busyKeys, reasonByKey };
  }

  function summarizeMasksRanges(dates, masks, startHour = 0, endHour = 23) {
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
            text: `${formatKoDate(date)} ${runStart}~${h}시`,
          });
          runStart = null;
        }
      }
    }
    return out;
  }

  function computeAvailabilityMatrix(poll, extraReplies = []) {
    const normPoll = normalizePoll(poll);
    const mergedMap = new Map();
    for (const r of normPoll.replies) mergedMap.set(r.name, r);
    for (const r of Array.isArray(extraReplies) ? extraReplies : []) {
      const norm = normalizeReply(r, normPoll.dates);
      if (!norm) continue;
      const prev = mergedMap.get(norm.name);
      if (!prev || String(norm.at || '') >= String(prev.at || '')) {
        mergedMap.set(norm.name, norm);
      }
    }
    const participants = [
      { name: normPoll.host, isHost: true, masks: normPoll.masks, note: normPoll.memo || '' },
      ...[...mergedMap.values()].filter((r) => r.name !== normPoll.host).map((r) => ({ ...r, isHost: false })),
    ];
    const totalParticipants = participants.length;
    const cells = new Map();
    let maxCount = 0;

    for (let dIdx = 0; dIdx < normPoll.dates.length; dIdx++) {
      const date = normPoll.dates[dIdx];
      for (let h = normPoll.startHour; h <= normPoll.endHour; h++) {
        const hostOn = ((normPoll.masks[dIdx] >>> 0) & (1 << h)) !== 0;
        const availableNames = [];
        const missingNames = [];
        for (const p of participants) {
          const on = ((p.masks[dIdx] >>> 0) & (1 << h)) !== 0;
          if (on) availableNames.push(p.name);
          else missingNames.push(p.name);
        }
        const count = availableNames.length;
        if (hostOn && count > maxCount) maxCount = count;
        cells.set(slotKey(date, h), {
          date,
          hour: h,
          hostCandidate: hostOn,
          count,
          totalParticipants,
          everyoneAvailable: totalParticipants > 0 && count === totalParticipants,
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
    const minHours = clampInt(options.minHours, 1, 12, 2);
    const limit = clampInt(options.limit, 1, 20, 6);
    const { poll, totalParticipants, cells } = matrix;
    const blocks = [];

    for (const date of poll.dates) {
      let cur = null;
      for (let h = poll.startHour; h <= poll.endHour + 1; h++) {
        const cell = h <= poll.endHour ? cells.get(slotKey(date, h)) : null;
        const signature = cell && cell.hostCandidate && cell.count > 0
          ? `${cell.count}:${cell.availableNames.join('|')}`
          : '';
        if (cur && cur.signature === signature) {
          cur.endHour = h + 1;
          cur.hours += 1;
        } else {
          if (cur) blocks.push(cur);
          cur = signature
            ? {
                date,
                dateLabel: formatKoDate(date),
                startHour: h,
                endHour: h + 1,
                hours: 1,
                count: cell.count,
                totalParticipants,
                everyoneAvailable: cell.everyoneAvailable,
                availableNames: cell.availableNames,
                missingNames: cell.missingNames,
                signature,
              }
            : null;
        }
      }
    }

    const filtered = blocks.filter((b) => b.hours >= minHours);
    const pool = filtered.length ? filtered : blocks;
    pool.sort((a, b) => {
      if (a.everyoneAvailable !== b.everyoneAvailable) return a.everyoneAvailable ? -1 : 1;
      if (b.count !== a.count) return b.count - a.count;
      if (b.hours !== a.hours) return b.hours - a.hours;
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return a.startHour - b.startHour;
    });
    return pool.slice(0, limit).map(({ signature: _s, ...rest }) => rest);
  }

  function formatDiscordPollInvite(poll, shareUrl = '') {
    const norm = normalizePoll(poll);
    const ranges = summarizeMasksRanges(norm.dates, norm.masks, norm.startHour, norm.endHour);
    const lines = [
      `📅 **[합방 시간 맞추기] ${norm.title}** (제안: ${norm.host})`,
      norm.memo ? `> ${norm.memo}` : null,
      ranges.length
        ? `• 후보 시간(${ranges.length}구간): ${ranges.slice(0, 6).map((r) => r.text).join(', ')}${ranges.length > 6 ? ` 외 ${ranges.length - 6}개` : ''}`
        : '• 후보 날짜를 골라 주세요.',
      shareUrl
        ? `• 아래 링크를 눌러 가능한 시간을 드래그로 선택해 주세요!\n${shareUrl}`
        : '• 함께 첨부한 시간표 HTML 파일을 열거나 응답 코드를 복사해 답장해 주세요!',
      '• 다 고른 뒤 `[💬 내 가능 시간 복사]` 버튼을 눌러 여기 붙여넣으면 바로 합쳐집니다.',
    ].filter(Boolean);
    return lines.join('\n');
  }

  function formatDiscordConfirmMessage(poll, block) {
    const norm = normalizePoll(poll);
    const who = Array.isArray(block?.availableNames) && block.availableNames.length
      ? block.availableNames.join(', ')
      : norm.host;
    return [
      `✅ **[합방 일정 확정] ${norm.title}**`,
      `• 날짜·시간: **${block.date} (${formatKoDate(block.date)}) ${String(block.startHour).padStart(2, '0')}:00 ~ ${String(block.endHour).padStart(2, '0')}:00**`,
      `• 참여: ${who}`,
      norm.memo ? `• 메모: ${norm.memo}` : null,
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

  function buildStandaloneCollabHtml(pollInput) {
    const poll = normalizePoll(pollInput);
    const embeddedJson = safeEmbedJson(poll);
    return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${poll.title.replace(/[<>&"]/g, '')} · 합방 시간 맞추기</title>
<style>
  :root{--bg:#0b111b;--card:#131c2b;--line:rgba(148,163,184,.24);--text:#eef4ff;--muted:#9fb0c8;--accent:#28d18a;--busy:#f59e0b;}
  *{box-sizing:border-box}
  body{margin:0;background:radial-gradient(circle at 20% 0%,#16243a,#0b111b 60%);color:var(--text);font-family:"Pretendard Variable","Malgun Gothic",system-ui,sans-serif;line-height:1.5;padding:24px 16px 48px}
  .wrap{max-width:960px;margin:0 auto;display:grid;gap:16px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;box-shadow:0 16px 36px rgba(0,0,0,.35)}
  h1{margin:0 0 6px;font-size:1.35rem}
  p{margin:0;color:var(--muted);font-size:.92rem}
  .row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
  label{display:grid;gap:4px;font-size:.82rem;color:var(--muted)}
  input{background:#0b1220;border:1px solid var(--line);border-radius:10px;color:var(--text);padding:9px 12px;font:inherit;min-width:180px}
  .btn{border:1px solid rgba(40,209,138,.45);background:rgba(40,209,138,.18);color:#c8ffe8;border-radius:10px;padding:9px 14px;font-weight:700;cursor:pointer;font:inherit}
  .btn.secondary{border-color:var(--line);background:rgba(255,255,255,.04);color:var(--text);font-weight:600}
  .grid-wrap{overflow:auto;border:1px solid var(--line);border-radius:12px;background:#0b111c;user-select:none}
  table{border-collapse:collapse;width:100%;min-width:480px}
  th,td{border:1px solid rgba(148,163,184,.14);text-align:center;padding:0;height:30px;font-size:.78rem}
  th{padding:6px 4px;background:#111927;color:var(--muted);position:sticky;top:0}
  td.hr{width:62px;color:var(--muted);background:#101826;font-variant-numeric:tabular-nums}
  td.slot{cursor:pointer;background:#0e1726;transition:background .08s}
  td.slot.off{background:#090d14;opacity:.35;cursor:not-allowed}
  td.slot.cand{background:rgba(59,130,246,.16)}
  td.slot.pick{background:rgba(40,209,138,.65)!important;color:#052618;font-weight:700}
  .legend{display:flex;gap:14px;flex-wrap:wrap;font-size:.8rem;color:var(--muted)}
  .dot{display:inline-block;width:12px;height:12px;border-radius:4px;vertical-align:-2px;margin-right:5px}
  .status{font-size:.86rem;color:#86efac;min-height:1.3em}
  textarea{width:100%;min-height:84px;background:#09101a;border:1px solid var(--line);border-radius:10px;color:var(--text);padding:10px;font:12px/1.45 Consolas,monospace}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1 id="poll-title"></h1>
    <p id="poll-sub"></p>
  </div>
  <div class="card">
    <div class="row">
      <label>내 닉네임<input id="guest-name" maxlength="32" placeholder="예: 김철수"></label>
      <label>한마디 메모 (선택)<input id="guest-note" maxlength="120" placeholder="예: 밤 9시 이후가 좋아요"></label>
      <button type="button" class="btn secondary" id="btn-all-cand">후보 시간 모두 선택</button>
      <button type="button" class="btn secondary" id="btn-clear">선택 비우기</button>
    </div>
    <div class="legend" style="margin:12px 0 10px">
      <span><i class="dot" style="background:rgba(59,130,246,.3)"></i>제안자가 고른 후보 시간</span>
      <span><i class="dot" style="background:rgba(40,209,138,.7)"></i>내가 되는 시간 (클릭/드래그)</span>
      <span><i class="dot" style="background:#090d14;border:1px solid rgba(148,163,184,.3)"></i>이번 후보 아님</span>
    </div>
    <div class="grid-wrap"><table id="meet-grid"></table></div>
  </div>
  <div class="card">
    <div class="row" style="justify-content:space-between;margin-bottom:10px">
      <strong>다 골랐으면 아래 버튼으로 디스코드에 붙여넣으세요</strong>
      <button type="button" class="btn" id="btn-copy-reply">💬 내 가능 시간 복사</button>
    </div>
    <div class="status" id="reply-status"></div>
    <textarea id="reply-preview" readonly aria-label="응답 코드 미리보기"></textarea>
  </div>
</div>
<script id="collab-poll-data" type="application/json">${embeddedJson}</script>
<script>
(function(){
  const poll = JSON.parse(document.getElementById('collab-poll-data').textContent);
  const WD = ['일','월','화','수','목','금','토'];
  function fmtDate(iso){
    const p = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(p[0],p[1]-1,p[2],12,0,0));
    return p[1]+'/'+p[2]+'('+WD[dt.getUTCDay()]+')';
  }
  function b64u(s){
    const b = new TextEncoder().encode(s);
    let bin=''; for(let i=0;i<b.length;i++) bin+=String.fromCharCode(b[i]);
    return btoa(bin).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/g,'');
  }
  document.getElementById('poll-title').textContent = '📅 ' + (poll.title || '합방 시간 맞추기');
  document.getElementById('poll-sub').textContent = '제안자: ' + (poll.host || '호스트') + (poll.memo ? ' · ' + poll.memo : '');
  const picked = new Set();
  const table = document.getElementById('meet-grid');
  const thead = document.createElement('thead');
  const htr = document.createElement('tr');
  const corner = document.createElement('th');
  corner.textContent = '시간(KST)';
  htr.appendChild(corner);
  poll.dates.forEach(function(d){
    const th = document.createElement('th');
    th.textContent = fmtDate(d);
    htr.appendChild(th);
  });
  thead.appendChild(htr);
  table.appendChild(thead);

  let dragging = false;
  let dragMode = true;
  window.addEventListener('pointerup', function(){ dragging = false; });

  const tbody = document.createElement('tbody');
  function refreshCells(){
    tbody.querySelectorAll('td.slot[data-key]').forEach(function(td){
      const k = td.getAttribute('data-key');
      const on = picked.has(k);
      td.classList.toggle('pick', on);
      td.textContent = on ? '가능' : '';
    });
    updatePreview();
  }

  for(let h = poll.startHour; h <= poll.endHour; h++){
    const tr = document.createElement('tr');
    const hcell = document.createElement('td');
    hcell.className = 'hr';
    hcell.textContent = String(h).padStart(2,'0') + ':00';
    tr.appendChild(hcell);
    poll.dates.forEach(function(d, idx){
      const td = document.createElement('td');
      const cand = ((Number(poll.masks[idx]||0)>>>0) & (1<<h)) !== 0;
      const key = d + '@' + h;
      if(!cand){
        td.className = 'slot off';
        tr.appendChild(td);
        return;
      }
      td.className = 'slot cand';
      td.setAttribute('data-key', key);
      td.addEventListener('pointerdown', function(ev){
        ev.preventDefault();
        dragging = true;
        dragMode = !picked.has(key);
        if(dragMode) picked.add(key); else picked.delete(key);
        refreshCells();
      });
      td.addEventListener('pointerenter', function(){
        if(!dragging) return;
        if(dragMode) picked.add(key); else picked.delete(key);
        refreshCells();
      });
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  function buildReplyText(){
    const name = (document.getElementById('guest-name').value || '').trim();
    const note = (document.getElementById('guest-note').value || '').trim();
    const masks = poll.dates.map(function(d){
      let m = 0;
      for(let h = poll.startHour; h <= poll.endHour; h++){
        if(picked.has(d+'@'+h)) m = (m | (1<<h)) >>> 0;
      }
      return m;
    });
    const payload = { v:1, id:poll.id, n:name || '참여자', d:poll.dates, m:masks, o:note, a:new Date().toISOString() };
    const token = 'DAYLINE-REPLY:' + b64u(JSON.stringify(payload));
    return '[합방 가능 시간 응답] ' + (name || '(이름 입력 필요)') + '\\n'
      + '- 모임: ' + poll.title + '\\n'
      + '- 가능 시간: ' + picked.size + '칸 선택' + (note ? ('\\n- 메모: ' + note) : '') + '\\n'
      + token;
  }

  function updatePreview(){
    document.getElementById('reply-preview').value = buildReplyText();
  }

  document.getElementById('guest-name').addEventListener('input', updatePreview);
  document.getElementById('guest-note').addEventListener('input', updatePreview);
  document.getElementById('btn-all-cand').addEventListener('click', function(){
    poll.dates.forEach(function(d, idx){
      for(let h = poll.startHour; h <= poll.endHour; h++){
        if(((Number(poll.masks[idx]||0)>>>0)&(1<<h))!==0) picked.add(d+'@'+h);
      }
    });
    refreshCells();
  });
  document.getElementById('btn-clear').addEventListener('click', function(){
    picked.clear(); refreshCells();
  });
  document.getElementById('btn-copy-reply').addEventListener('click', async function(){
    const name = (document.getElementById('guest-name').value || '').trim();
    if(!name){
      document.getElementById('reply-status').textContent = '닉네임을 먼저 입력해 주세요.';
      document.getElementById('guest-name').focus();
      return;
    }
    const text = buildReplyText();
    document.getElementById('reply-preview').value = text;
    try{
      await navigator.clipboard.writeText(text);
      document.getElementById('reply-status').textContent = '복사 완료! 디스코드 채널에 바로 붙여넣어 전달해 주세요.';
    }catch{
      document.getElementById('reply-preview').select();
      document.getElementById('reply-status').textContent = '아래 응답 칸을 전체 복사(Ctrl+C)해서 디스코드로 보내주세요.';
    }
  });
  updatePreview();
})();
</script>
</body>
</html>`;
  }

  return {
    MAX_DATES,
    MAX_REPLIES,
    DEFAULT_START_HOUR,
    DEFAULT_END_HOUR,
    formatKoDate,
    formatHourLabel,
    slotsToMasks,
    masksToSlotKeys,
    slotKey,
    normalizePoll,
    encodePollToken,
    decodePollToken,
    encodeReplyToken,
    decodeReplyToken,
    extractRepliesFromText,
    computeBusyInfoFromDayline,
    parseIcsBusyInfo,
    summarizeMasksRanges,
    computeAvailabilityMatrix,
    rankRecommendedBlocks,
    formatDiscordPollInvite,
    formatDiscordConfirmMessage,
    buildStandaloneCollabHtml,
  };
}));
