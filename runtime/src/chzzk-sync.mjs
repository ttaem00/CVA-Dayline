import { isKeyWithdrawnByHash } from './store.mjs';
import { extractTitleDateCandidates, isOffStreamReplayTitle } from './vodmatch-vtt.mjs';

const DAY_MS = 86_400_000;
const CHZZK_THUMB_HOST_RE = /^(?:(?:[a-z0-9-]+\.)*pstatic\.net|livecloud-thumb\.akamaized\.net)$/i;
const CHZZK_THUMB_TYPE_RE = /^[A-Za-z0-9_]{1,80}$/;

function sleep(ms) {
  if (ms > 0) return new Promise((resolve) => setTimeout(resolve, ms));
  return Promise.resolve();
}

export function kstClockFromChzzkSpace(value) {
  const s = String(value || '').trim();
  if (!/^20\d{2}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(s)) return null;
  return s.replace(' ', 'T') + '+09:00';
}

export function broadcastTimestamp(value) {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return NaN;
  const offset = value.endsWith('Z') ? 0 : (value.at(-6) === '-' ? -1 : 1) *
    (Number(value.slice(-5, -3)) * 60 + Number(value.slice(-2)));
  return new Date(ms + offset * 60_000).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

export function toKstDate(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

export function toKstIso(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms)).replace(' ', 'T') + '+09:00';
}

export function sanitizeChzzkThumbnailUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2000) return '';
  try {
    let parsed = new URL(trimmed);
    if ((parsed.hostname || '').toLowerCase() === 'livecloud-thumb.akamaized.net') {
      trimmed = trimmed.replace(/\{type\}|%7Btype%7D/gi, '480');
      parsed = new URL(trimmed);
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hash) {
      return '';
    }
    if (!CHZZK_THUMB_HOST_RE.test(parsed.hostname || '')) return '';
    if (parsed.search) {
      const keys = [...parsed.searchParams.keys()];
      const typeVal = parsed.searchParams.get('type') || '';
      if (keys.length !== 1 || keys[0] !== 'type' || !CHZZK_THUMB_TYPE_RE.test(typeVal)) {
        return '';
      }
    }
    return parsed.href;
  } catch {
    return '';
  }
}

async function fetchJsonWithRetry(url, fetchFn, { retries = 3 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const res = await fetchFn(url, {
        headers: {
          'User-Agent': 'CVA-Dayline/1.0',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(20_000),
      });
      if ([400, 401, 403, 404, 410, 429].includes(res.status)) {
        return { _httpStatus: res.status, content: null };
      }
      if (!res.ok) {
        throw new Error(`CHZZK_HTTP_${res.status}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      await sleep(300 * (attempt + 1));
    }
  }
  throw lastErr || new Error(`CHZZK_FETCH_FAILED:${url}`);
}

export async function pollChzzkLiveStatus(channelId, {
  store = null,
  fetchFn = fetch,
  nowMs = Date.now(),
} = {}) {
  if (!/^[0-9a-f]{32}$/i.test(String(channelId || ''))) {
    return null;
  }
  const nowIso = new Date(nowMs).toISOString();
  let content = null;
  try {
    const ld = await fetchJsonWithRetry(
      `https://api.chzzk.naver.com/service/v2/channels/${channelId}/live-detail`,
      fetchFn,
      { retries: 1 },
    );
    if ([401, 403, 429].includes(ld?._httpStatus)) return null;
    if (ld?.content && (!ld.content.channel?.channelId || ld.content.channel.channelId === channelId)) {
      content = ld.content;
    }
  } catch {
    content = null;
  }
  if (!content) {
    try {
      const ls = await fetchJsonWithRetry(
        `https://api.chzzk.naver.com/service/v1/channels/${channelId}/live-status`,
        fetchFn,
        { retries: 1 },
      );
      if (ls?.content) content = ls.content;
    } catch {
      content = null;
    }
  }
  if (!content) return null;

  const status = String(content.status || '').trim().toUpperCase();
  if (!['OPEN','CLOSE'].includes(status) || (content.channel?.channelId && content.channel.channelId !== channelId)) return null;
  const openDateRaw = String(content.openDate || '').trim();
  const parsedOpen = kstClockFromChzzkSpace(openDateRaw);
  let openIso = broadcastTimestamp(parsedOpen) <= nowMs ? parsedOpen : null;
  const close = status === 'CLOSE' ? kstClockFromChzzkSpace(content.closeDate) : null;
  const endMs = broadcastTimestamp(close);
  const closeIso = endMs > broadcastTimestamp(openIso) && endMs <= nowMs ? close : null;
  const ccu = Number.isFinite(Number(content.concurrentUserCount))
    ? Math.max(0, Math.round(Number(content.concurrentUserCount)))
    : null;
  const acc = Number.isFinite(Number(content.accumulateCount))
    ? Math.max(0, Math.round(Number(content.accumulateCount)))
    : null;
  const liveTitle = String(content.liveTitle || '').trim();
  const liveCategory = String(content.liveCategoryValue || content.liveCategory || '').trim();
  const categoryType = String(content.categoryType || '').trim();
  const liveId = content.liveId ? String(content.liveId) : '';
  const tags = Array.isArray(content.tags)
    ? [...new Set(content.tags.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 20)
    : [];

  if (store) {
    // A status-only poll may omit the opening time after midnight.
    if (!openIso && status === 'OPEN' && liveId) {
      const prior = await store.DB.prepare(
        "SELECT opened_at_ms FROM live_observation WHERE id=1 AND status='OPEN' AND live_id=? AND checked_at_ms<=? AND opened_at_ms BETWEEN 1 AND checked_at_ms"
      ).bind(liveId, nowMs).first();
      if (prior?.opened_at_ms) openIso = toKstIso(prior.opened_at_ms);
    }
    const snapLocalDate = toKstDate(nowMs) || toKstDate(openIso);
    const openDateKstDay = toKstDate(openIso) || snapLocalDate;
    const isOvernight = status === 'OPEN' && Boolean(openDateKstDay && snapLocalDate && openDateKstDay !== snapLocalDate);
    const openEpochMs = status === 'OPEN' && Number.isFinite(Date.parse(openIso)) ? Date.parse(openIso) : null;
    if (status === 'OPEN' && ccu != null) {
      const snapKey = (openIso || toKstIso(nowMs)).slice(0, 19).replace('T', ' ');
      await store.DB.prepare(`
        INSERT INTO cva_dayline_live_snapshots
          (channel_id, open_date_kst, observed_ms, local_date, concurrent_viewers, accumulate_count, live_title, live_category, category_type, live_tags_json, live_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel_id, open_date_kst, observed_ms) DO UPDATE SET
          concurrent_viewers = excluded.concurrent_viewers,
          accumulate_count = COALESCE(excluded.accumulate_count, cva_dayline_live_snapshots.accumulate_count),
          live_title = excluded.live_title,
          live_category = excluded.live_category,
          category_type = excluded.category_type,
          live_tags_json = excluded.live_tags_json,
          live_id = excluded.live_id
      `).bind(channelId, snapKey, nowMs, openDateKstDay, ccu, acc, liveTitle, liveCategory, categoryType, JSON.stringify(tags), liveId).run().catch(() => {});
    }
    if (snapLocalDate) {
      await store.DB.prepare(`
        INSERT INTO live_observation (id, status, live_id, opened_at_ms, checked_at_ms)
        VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          live_id = excluded.live_id,
          opened_at_ms = excluded.opened_at_ms,
          checked_at_ms = excluded.checked_at_ms
        WHERE excluded.checked_at_ms > live_observation.checked_at_ms
           OR (excluded.checked_at_ms = live_observation.checked_at_ms
               AND (excluded.status = 'CLOSE' OR live_observation.status <> 'CLOSE'))
      `).bind(status, liveId || null, openEpochMs, nowMs).run().catch(() => {});

      // A first poll after midnight can still prove the previous day's start.
      // Keep this separate from full-day offline coverage counters.
      if (openIso && (status === 'OPEN' || closeIso) &&
          (openDateKstDay !== snapLocalDate || closeIso)) {
        const span = { startAt:openIso, endAt:closeIso };
        await store.DB.prepare(`
          INSERT INTO live_observation_days (date, evidence_json, checked_at_ms, had_open, overnight)
          VALUES (?, json_object('broadcast',json(?)), ?, 1, 0)
          ON CONFLICT(date) DO UPDATE SET
            evidence_json = json_set(evidence_json,'$.broadcast',json(?)), had_open = 1,
            checked_at_ms = MAX(checked_at_ms,excluded.checked_at_ms)
          WHERE excluded.checked_at_ms >= live_observation_days.checked_at_ms
            AND (COALESCE(json_extract(evidence_json,'$.broadcast.startAt'),'') < ?
                 OR (json_extract(evidence_json,'$.broadcast.startAt') = ?
                     AND json_extract(evidence_json,'$.broadcast.endAt') IS NULL AND ? IS NOT NULL))
        `).bind(openDateKstDay, JSON.stringify(span), nowMs, JSON.stringify(span), openIso, openIso, closeIso).run();
      }
      try {
        const existingDay = await store.DB.prepare(`SELECT evidence_json, had_open, overnight FROM live_observation_days WHERE date = ?`).bind(snapLocalDate).first();
        let ev = {};
        try { ev = existingDay?.evidence_json ? JSON.parse(existingDay.evidence_json) : {}; } catch { ev = {}; }
        const liveIds = new Set(Array.isArray(ev.liveIds) ? ev.liveIds : []);
        if (status === 'OPEN' && liveId) liveIds.add(liveId);
        const prevLast = Number(ev.lastCheckedAtMs || 0);
        const nextGap = prevLast > 0 && nowMs > prevLast ? Math.max(Number(ev.maxGapMs || 0), nowMs - prevLast) : Number(ev.maxGapMs || 0);
        const nextEv = {
          ...(ev.broadcast ? { broadcast:ev.broadcast } : {}),
          // A status-only OPEN proves presence, not which KST day the stream started.
          startedHere: Boolean(ev.startedHere || (status === 'OPEN' && openIso && !isOvernight)),
          day: snapLocalDate,
          firstCheckedAtMs: Number(ev.firstCheckedAtMs || 0) > 0 ? Math.min(Number(ev.firstCheckedAtMs), nowMs) : nowMs,
          lastCheckedAtMs: Math.max(Number(ev.lastCheckedAtMs || 0), nowMs),
          successfulChecks: Number(ev.successfulChecks || 0) + 1,
          unknownChecks: Number(ev.unknownChecks || 0),
          openChecks: Number(ev.openChecks || 0) + (status === 'OPEN' ? 1 : 0),
          closeChecks: Number(ev.closeChecks || 0) + (status === 'CLOSE' ? 1 : 0),
          maxGapMs: nextGap,
          overnight: Boolean(ev.overnight || isOvernight),
          liveIds: [...liveIds].slice(0, 32),
        };
        await store.DB.prepare(`
          INSERT INTO live_observation_days (date, evidence_json, checked_at_ms, had_open, overnight)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(date) DO UPDATE SET
            evidence_json = excluded.evidence_json,
            checked_at_ms = excluded.checked_at_ms,
            had_open = MAX(live_observation_days.had_open, excluded.had_open),
            overnight = MAX(live_observation_days.overnight, excluded.overnight)
          WHERE excluded.checked_at_ms >= live_observation_days.checked_at_ms
        `).bind(snapLocalDate, JSON.stringify(nextEv), nowMs, Number(status === 'OPEN' || existingDay?.had_open > 0), Number(nextEv.overnight)).run();
      } catch {}
    }
  }

  return {
    status,
    liveId,
    openDate: openDateRaw || null,
    openDateKst: openIso,
    closeDateKst: closeIso,
    concurrentUserCount: ccu,
    accumulateCount: acc,
    liveTitle,
    liveCategoryValue: liveCategory,
    categoryType,
    tags,
    observedAtIso: nowIso,
  };
}

export async function syncChzzkChannel(store, {
  channelId,
  nowMs = Date.now(),
  fullBackfill = false,
  rescanList = false,
  repairThumbnails = false,
  cutoffMs = nowMs - 366 * DAY_MS,
  requireList = false,
  fetchFn = fetch,
} = {}) {
  if (!/^[0-9a-f]{32}$/i.test(String(channelId || ''))) {
    throw new Error(`INVALID_CHZZK_CHANNEL_ID:${channelId}`);
  }

  const cutoffDateKst = toKstDate(cutoffMs);
  const nowIso = new Date(nowMs).toISOString();

  // Check existing known VODs and broadcast_records so incremental mode detects deleted or missing-thumbnail rows cleanly.
  const { results: existingVideos } = await store.DB.prepare(
    `SELECT video_id, playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'chzzk'`
  ).all();
  const knownVideoNos = new Set();
  const existingMetaByNo = new Map();
  for (const r of existingVideos || []) {
    const vno = String(r.video_id || '').trim();
    if (!vno) continue;
    knownVideoNos.add(vno);
    let meta = {};
    try { meta = JSON.parse(r.metadata_json || '{}'); } catch { meta = {}; }
    existingMetaByNo.set(vno, meta);
  }

  const { results: existingRecs } = await store.DB.prepare(
    `SELECT source, record_id, start_at, details_json FROM broadcast_records`
  ).all();
  const existingRecordIds = new Set((existingRecs || []).map((r) => String(r.record_id)));
  const existingRecordStartMs = new Set(
    (existingRecs || []).map((r) => Date.parse(r.start_at)).filter(Number.isFinite),
  );
  const lockedRecordIds = new Set();
  for (const er of existingRecs || []) {
    try {
      const det = JSON.parse(er.details_json || '{}');
      if (det?.managerLocked === true) lockedRecordIds.add(String(er.record_id));
    } catch {}
  }
  const repairNeededVideoNos = new Set();
  for (const [vno, rowMeta] of existingMetaByNo.entries()) {
    const r = (existingVideos || []).find((x) => String(x.video_id || '').trim() === vno);
    if (!r) continue;
    const hasValidThumb = Boolean(sanitizeChzzkThumbnailUrl(rowMeta?.thumbnailUrl || ''));
    if (!hasValidThumb && (repairThumbnails || !rowMeta?.thumbChecked) &&
        !lockedRecordIds.has(vno) && !rowMeta?.managerLocked &&
        r.playback_status !== 'restricted' && rowMeta?.adult !== true &&
        !rowMeta?.withdrawn && r.playback_status !== 'withdrawn') {
      repairNeededVideoNos.add(vno);
    }
  }

  // Respect withdrawn lock.
  const { results: availWithdrawn } = await store.DB.prepare(
    `SELECT video_key FROM cva_dayline_availability_state WHERE availability_status = 'withdrawn'`
  ).all();
  const withdrawnSet = new Set((availWithdrawn || []).map((r) => String(r.video_key)));

  const { results: videoWithdrawn } = await store.DB.prepare(
    `SELECT platform, video_id FROM dayline_archive_videos
     WHERE playback_status = 'withdrawn' OR COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) = 1`
  ).all();
  for (const row of videoWithdrawn || []) {
    withdrawnSet.add(`${row.platform}:${row.video_id}`);
  }

  const listUrl = (page, size) =>
    `https://api.chzzk.naver.com/service/v1/channels/${channelId}/videos?sortType=LATEST&pagingType=PAGE&page=${page}&size=${size}&videoType=REPLAY`;

  const v1Rows = [];
  // Recovery must pass the first known page, but can reuse incremental detail and split-VOD handling.
  const scanHistory = fullBackfill || rescanList;
  const pageSize = scanHistory ? 50 : 30;
  let page = 0;
  let totalPages = 1;
  let totalCount = 0;
  let listPagesFetched = 0;
  let listIncomplete = false;

  while (page < totalPages) {
    const body = await fetchJsonWithRetry(listUrl(page, pageSize), fetchFn);
    listPagesFetched += 1;
    const content = body?.content;
    if (!Array.isArray(content?.data)) {
      if (requireList || [401, 403, 429].includes(body?._httpStatus)) {
        throw new Error(`CHZZK_LIST_FAILED_${body?._httpStatus || 'INVALID_RESPONSE'}: 방송 목록 조회에 실패했습니다. 주소를 확인하거나 기존 기록만 보려면 --existing을 사용하세요.`);
      }
      listIncomplete = true;
      break;
    }
    totalCount = Number(content.totalCount || totalCount || 0);
    totalPages = Math.max(1, Number(content.totalPages) || Math.ceil(totalCount / pageSize) || totalPages);
    const rows = content.data;
    if (!rows.length) {
      listIncomplete = page + 1 < totalPages || v1Rows.length < totalCount;
      break;
    }

    let sawKnown = false;
    let allOlderThanCutoff = true;
    for (const row of rows) {
      const vno = String(row?.videoNo || '').trim();
      if (!/^[1-9]\d{0,19}$/.test(vno)) continue;
      v1Rows.push(row);
      if (knownVideoNos.has(vno) && existingRecordIds.has(vno)) sawKnown = true;
      const pubKst = kstClockFromChzzkSpace(row?.publishDate);
      const pubMs = pubKst ? Date.parse(pubKst) : NaN;
      // An old pinned item does not establish the end of the chronological list.
      if (!Number.isFinite(pubMs) || pubMs >= cutoffMs - 14 * DAY_MS) allOlderThanCutoff = false;
    }

    if (!scanHistory && ((sawKnown && repairNeededVideoNos.size === 0) || listPagesFetched >= 2)) {
      if (repairNeededVideoNos.size === 0 || listPagesFetched >= 10) {
        break;
      }
    }
    if (allOlderThanCutoff) {
      break;
    }
    page += 1;
    await sleep(60);
  }

  // Deduplicate v1 rows cleanly while preserving order.
  const v1ByNo = new Map();
  for (const row of v1Rows) {
    const vno = String(row.videoNo);
    if (!v1ByNo.has(vno)) v1ByNo.set(vno, row);
  }

  const candidateNos = [...v1ByNo.keys()];
  const recentCutoffMs = nowMs - 7 * DAY_MS;
  const activeOpenDates = new Set();
  const baseNeedSet = new Set();
  let skippedWithdrawn = 0;
  for (const vno of candidateNos) {
    if (withdrawnSet.has(`chzzk:${vno}`) || await isKeyWithdrawnByHash(store.DB, [`chzzk:${vno}`, vno, `record:chzzk_vod:${vno}`, `chzzk_vod:${vno}`])) {
      skippedWithdrawn += 1;
      withdrawnSet.add(`chzzk:${vno}`);
      continue;
    }
    const row = v1ByNo.get(vno);
    const pubKst = kstClockFromChzzkSpace(row?.publishDate);
    const pubMs = pubKst ? Date.parse(pubKst) : 0;
    const needed = fullBackfill || !knownVideoNos.has(vno) || !existingRecordIds.has(vno) || repairNeededVideoNos.has(vno) || pubMs >= recentCutoffMs;
    if (needed) {
      baseNeedSet.add(vno);
      if (row?.liveOpenDate) activeOpenDates.add(String(row.liveOpenDate).trim());
    }
  }
  const needDetailNos = candidateNos.filter((vno) => {
    if (withdrawnSet.has(`chzzk:${vno}`)) return false;
    if (baseNeedSet.has(vno)) return true;
    const lo = String(v1ByNo.get(vno)?.liveOpenDate || '').trim();
    return Boolean(lo && activeOpenDates.has(lo));
  });
  // Queue any remaining missing-thumbnail VODs not seen in recent v1 list pages (capped per run).
  const candidateNoSet = new Set(candidateNos);
  const directRepairNos = [];
  for (const vno of repairNeededVideoNos) {
    if (directRepairNos.length >= 40) break;
    if (candidateNoSet.has(vno) || withdrawnSet.has(`chzzk:${vno}`)) continue;
    if (/^[1-9]\d{0,19}$/.test(vno)) {
      directRepairNos.push(vno);
      needDetailNos.push(vno);
    }
  }

  const detailByNo = new Map();
  let detailLimited = false;
  for (let i = 0; i < needDetailNos.length; i += 3) {
    const batch = needDetailNos.slice(i, i + 3);
    const settled = await Promise.all(
      batch.map(async (vno) => {
        const res = await fetchJsonWithRetry(`https://api.chzzk.naver.com/service/v2/videos/${vno}`, fetchFn);
        return { vno, res };
      }),
    );
    for (const { vno, res } of settled) {
      if ([401, 403, 429].includes(res?._httpStatus)) detailLimited = true;
      detailByNo.set(vno, res);
    }
    if (detailLimited) {
      if (!requireList) throw new Error('CHZZK_DETAIL_LIMITED');
      break;
    }
    if (i + 3 < needDetailNos.length) await sleep(60);
  }

  const sample = detailLimited ? null : await pollChzzkLiveStatus(channelId, {store, fetchFn, nowMs});
  const liveDetail = sample && {
    liveId:sample.liveId || null, status:sample.status, liveTitle:sample.liveTitle,
    openDate:sample.openDate, concurrentUserCount:sample.concurrentUserCount,
    liveCategory:sample.liveCategoryValue,
  };

  // Filter & normalize in-window VODs.
  const inWindowVods = [];
  let outOfWindowCount = 0;
  let chzzkVideosUpserted = 0;
  let missingDetails = 0;

  for (const [vno, v1] of v1ByNo.entries()) {
    if (withdrawnSet.has(`chzzk:${vno}`) || await isKeyWithdrawnByHash(store.DB, [`chzzk:${vno}`, vno, `record:chzzk_vod:${vno}`, `chzzk_vod:${vno}`])) {
      skippedWithdrawn += 1;
      continue;
    }
    const v2Wrap = detailByNo.get(vno);
    const v2 = v2Wrap?.content || null;
    if (!v2 || (v2.videoNo && String(v2.videoNo) !== vno) ||
        (v2.channel?.channelId && v2.channel.channelId !== channelId)) {
      if (baseNeedSet.has(vno)) missingDetails++;
      // Incremental known unchanged VOD (>7d old): only refresh observation counter from v1 row.
      if (!fullBackfill && knownVideoNos.has(vno) && existingRecordIds.has(vno) && v1.readCount != null && Number(v1.readCount) > 0) {
        await store.DB.prepare(`
          INSERT INTO dayline_video_observations
            (platform, video_id, observed_at, source_id, view_count, like_count, comment_count)
          VALUES ('chzzk', ?, ?, 'chzzk_v1:videos', ?, NULL, NULL)
          ON CONFLICT(platform, video_id, observed_at, source_id) DO UPDATE SET
            view_count = CASE WHEN excluded.view_count > 0 THEN excluded.view_count ELSE dayline_video_observations.view_count END
        `).bind(vno, nowIso, Number(v1.readCount)).run();
      }
      continue;
    }

    if (v2.isPrivate || v2.isMemberOnly || v2.membersOnly || v2.blindType) continue;
    const liveOpenKst = kstClockFromChzzkSpace(v2.liveOpenDate);
    const publishKst = kstClockFromChzzkSpace(v2.publishDate || v1.publishDate);
    const title = String(v2.videoTitle || v1.videoTitle || `다시보기 ${vno}`).trim();
    const category = String(v2.videoCategoryValue || v1.videoCategoryValue || v2.liveCategoryValue || v1.liveCategoryValue || '').trim();
    const vodTags = Array.isArray(v2.tags)
      ? [...new Set(v2.tags.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 12)
      : (Array.isArray(v1.tags)
          ? [...new Set(v1.tags.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 12)
          : []);
    const categoryId = category && v2.categoryType === 'GAME' && v2.videoCategoryValue === category &&
      typeof v2.videoCategory === 'string' && /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/.test(v2.videoCategory)
      ? v2.videoCategory : null;
    const thumbnailUrl = sanitizeChzzkThumbnailUrl(v2.thumbnailImageUrl || '')
      || sanitizeChzzkThumbnailUrl(v1.thumbnailImageUrl || '')
      || sanitizeChzzkThumbnailUrl(existingMetaByNo.get(vno)?.thumbnailUrl || '')
      || '';
    const readCount = Number.isFinite(Number(v2.readCount ?? v1.readCount))
      ? Number(v2.readCount ?? v1.readCount)
      : null;
    const playbackStatus = v2.adult ? 'restricted' : 'playable';
    const durationSeconds = Math.max(0, Math.round(Number(v2.duration ?? v1.duration ?? 0)));

    if (!liveOpenKst) {
      // Never infer broadcast_replay or broadcast_records dates from publishDate when v2.liveOpenDate is absent.
      const pubOnMissing = publishKst ? toKstDate(Date.parse(publishKst)) : '';
      if (!pubOnMissing || pubOnMissing < cutoffDateKst) {
        outOfWindowCount += 1;
        continue;
      }
      const url = `https://chzzk.naver.com/video/${vno}`;
      const meta = {
        schema: 'dayline.archive.v1',
        platform: 'chzzk',
        videoId: vno,
        channelId,
        url,
        title,
        thumbnailUrl,
        durationSeconds,
        publishedAt: publishKst,
        publishedOn: pubOnMissing,
        broadcastStartAt: null,
        category,
        ...(categoryId ? { categoryId } : {}),
        ...(vodTags.length ? { tags: vodTags } : {}),
        videoKind: 'chzzk_vod',
        playbackStatus,
        matchStatus: 'unmatched',
        searchText: [title, category, ...vodTags].filter(Boolean).join('\n'),
        searchFields: ['videoId', 'title'],
        thumbChecked: true,
        observedAt: nowIso,
      };
      const existingUnmatched = await store.DB.prepare(
        `SELECT playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'chzzk' AND video_id = ?`,
      ).bind(vno).first();
      let exUnmatchedMeta = {};
      try { exUnmatchedMeta = JSON.parse(existingUnmatched?.metadata_json || '{}'); } catch {}
      const isExistingUnmatchedWithdrawn = existingUnmatched?.playback_status === 'withdrawn' || exUnmatchedMeta.withdrawn === true;
      const isExistingUnmatchedLocked = exUnmatchedMeta.managerLocked === true;
      if (!isExistingUnmatchedWithdrawn && !isExistingUnmatchedLocked) {
        await store.DB.prepare(`
          INSERT INTO dayline_archive_videos
            (platform, video_id, channel_id, title, published_on, metadata_json,
             search_text, search_fields_json, video_kind, playback_status, match_status)
          VALUES ('chzzk', ?, ?, ?, ?, ?, ?, ?, 'chzzk_vod', ?, 'unmatched')
          ON CONFLICT(platform, video_id) DO UPDATE SET
            channel_id = excluded.channel_id,
            title = excluded.title,
            published_on = excluded.published_on,
            metadata_json = excluded.metadata_json,
            search_text = excluded.search_text,
            video_kind = excluded.video_kind,
            playback_status = excluded.playback_status,
            match_status = CASE WHEN dayline_archive_videos.match_status IN ('verified_broadcast', 'held') THEN dayline_archive_videos.match_status ELSE 'unmatched' END
          WHERE COALESCE(json_extract(dayline_archive_videos.metadata_json, '$.managerLocked'), 0) <> 1
            AND COALESCE(dayline_archive_videos.playback_status, '') <> 'withdrawn'
        `).bind(
          vno,
          channelId,
          title,
          pubOnMissing,
          JSON.stringify(meta),
          meta.searchText,
          JSON.stringify(meta.searchFields),
          playbackStatus,
        ).run();
      }
      if (!isExistingUnmatchedWithdrawn && readCount != null && Number(readCount) > 0) {
        await store.DB.prepare(`
          INSERT INTO dayline_video_observations
            (platform, video_id, observed_at, source_id, view_count, like_count, comment_count)
          VALUES ('chzzk', ?, ?, 'chzzk_v2:videos', ?, NULL, NULL)
          ON CONFLICT(platform, video_id, observed_at, source_id) DO UPDATE SET
            view_count = CASE WHEN excluded.view_count > 0 THEN excluded.view_count ELSE dayline_video_observations.view_count END
        `).bind(vno, nowIso, readCount).run();
      }
      chzzkVideosUpserted += 1;
      continue;
    }

    const startMs = Date.parse(liveOpenKst);
    const broadcastDate = toKstDate(startMs);
    if (!broadcastDate || broadcastDate < cutoffDateKst) {
      outOfWindowCount += 1;
      continue;
    }

    const resolvedPublishKst = publishKst || liveOpenKst;
    const publishedOn = toKstDate(Date.parse(resolvedPublishKst)) || broadcastDate;

    inWindowVods.push({
      videoNo: vno,
      title,
      category,
      categoryId,
      liveOpenKst,
      startMs,
      broadcastDate,
      publishKst: resolvedPublishKst,
      publishedOn,
      durationSeconds,
      thumbnailUrl,
      readCount,
      playbackStatus,
      ...(vodTags.length ? { tags: vodTags } : {}),
    });
  }

  // Repair missing thumbnails on older DB VODs (>7d) via direct v2 lookup when omitted from recent list pages.
  for (const vno of directRepairNos) {
    if (withdrawnSet.has(`chzzk:${vno}`) || await isKeyWithdrawnByHash(store.DB, [`chzzk:${vno}`, vno, `record:chzzk_vod:${vno}`, `chzzk_vod:${vno}`])) {
      continue;
    }
    const v2Wrap = detailByNo.get(vno);
    const v2 = v2Wrap?.content || null;
    if (!v2 || (v2.videoNo && String(v2.videoNo) !== vno) || (v2.channel?.channelId && v2.channel.channelId !== channelId)) {
      continue;
    }
    if (v2.isPrivate || v2.isMemberOnly || v2.membersOnly || v2.blindType) continue;
    const repairedThumb = sanitizeChzzkThumbnailUrl(v2.thumbnailImageUrl || '');
    const exMeta = existingMetaByNo.get(vno) || {};
    if (!repairedThumb || exMeta.managerLocked === true || exMeta.withdrawn === true) continue;
    const nextMeta = { ...exMeta, thumbnailUrl: repairedThumb };
    await store.DB.prepare(`
      UPDATE dayline_archive_videos
      SET metadata_json = ?,
          playback_status = ?
      WHERE platform = 'chzzk' AND video_id = ?
        AND COALESCE(json_extract(metadata_json, '$.managerLocked'), 0) <> 1
        AND COALESCE(playback_status, '') <> 'withdrawn'
    `).bind(JSON.stringify(nextMeta), v2.adult ? 'restricted' : 'playable', vno).run();
    chzzkVideosUpserted += 1;
  }

  // Hydrate previously synced sibling split VODs matching any liveOpenDate epoch in this pass so rolling windows never orphan continuation parts.
  if (inWindowVods.length > 0 && !fullBackfill) {
    const activeStarts = new Set(inWindowVods.map((v) => v.startMs));
    const seenNos = new Set(inWindowVods.map((v) => v.videoNo));
    const { results: storedVods } = await store.DB.prepare(
      `SELECT video_id, title, published_on, metadata_json, playback_status
       FROM dayline_archive_videos
       WHERE platform = 'chzzk' AND video_kind = 'chzzk_vod' AND COALESCE(playback_status, '') <> 'withdrawn'`,
    ).all();
    for (const sv of storedVods || []) {
      const svNo = String(sv?.video_id || '').trim();
      if (!svNo || seenNos.has(svNo) || withdrawnSet.has(`chzzk:${svNo}`)) continue;
      let svMeta = {};
      try { svMeta = JSON.parse(sv.metadata_json || '{}'); } catch { svMeta = {}; }
      const sesOpenKst = svMeta.sessionOpenAt || svMeta.broadcastStartAt || '';
      const sesStartMs = sesOpenKst ? Date.parse(sesOpenKst) : NaN;
      if (!Number.isFinite(sesStartMs) || !activeStarts.has(sesStartMs)) continue;
      const sesDate = toKstDate(sesStartMs);
      if (!sesDate) continue;
      seenNos.add(svNo);
      inWindowVods.push({
        videoNo: svNo,
        title: String(svMeta.title || sv.title || `다시보기 ${svNo}`),
        category: String(svMeta.category || ''),
        categoryId: svMeta.categoryId,
        liveOpenKst: sesOpenKst,
        startMs: sesStartMs,
        broadcastDate: sesDate,
        publishKst: svMeta.publishedAt || sesOpenKst,
        publishedOn: sv.published_on || svMeta.publishedOn || sesDate,
        durationSeconds: Math.max(0, Math.round(Number(svMeta.durationSeconds) || 0)),
        thumbnailUrl: svMeta.thumbnailUrl || '',
        readCount: null,
        playbackStatus: sv.playback_status || svMeta.playbackStatus || 'playable',
      });
    }
  }

  // Group VODs sharing exact liveOpenDate epoch (17h CHZZK split VODs).
  const byStartEpoch = new Map();
  for (const vod of inWindowVods) {
    if (!byStartEpoch.has(vod.startMs)) byStartEpoch.set(vod.startMs, []);
    byStartEpoch.get(vod.startMs).push(vod);
  }

  let broadcastRecordsUpserted = 0;

  const upsertChzzkBroadcastRecord = async ({
    targetRecordId,
    localDate,
    startKst,
    endMsCandidate,
    endIsoCandidate,
    title,
    category,
    groupLinks,
    sessionPrimaryVodId,
    sessionLiveOpenAt,
    groupTags = [],
    allowExistingTitleFallback = false,
    isMultiDaySession = false,
  }) => {
    let collectorPreVod = null;
    const startEpoch = Date.parse(startKst);
    if (Number.isFinite(startEpoch)) {
      const { results: collectorRows } = await store.DB.prepare(
        `SELECT record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json
         FROM broadcast_records WHERE source = 'collector'`,
      ).all();
      const vodDurMs = Number.isFinite(endMsCandidate) && Number.isFinite(startEpoch)
        ? Math.max(0, endMsCandidate - startEpoch)
        : 0;
      collectorPreVod = (collectorRows || []).find((cr) => {
        const cs = Date.parse(cr.start_at);
        const ce = Date.parse(cr.end_at || cr.start_at);
        if (!Number.isFinite(cs)) return false;
        const colDurMs = Number.isFinite(ce) && ce > cs ? ce - cs : 0;
        if (vodDurMs > 0 && vodDurMs < 900_000 && colDurMs >= 3_600_000 && colDurMs >= vodDurMs * 3) {
          return false;
        }
        if (String(cr.record_id).startsWith('history_')) {
          // Adjacent public-history rows represent independent broadcasts.
          return Math.abs(cs - startEpoch) <= 1_800_000 && cs < endMsCandidate && ce > startEpoch;
        }
        return cs === startEpoch || (Number.isFinite(ce) && cs < endMsCandidate && ce > startEpoch);
      }) || null;
    }
    let collectorDetails = {};
    let collectorVisual = {};
    if (collectorPreVod) {
      try { collectorDetails = JSON.parse(collectorPreVod.details_json || '{}'); } catch { collectorDetails = {}; }
      try { collectorVisual = JSON.parse(collectorPreVod.visual_json || '{}'); } catch { collectorVisual = {}; }
    }

    const prevRec = await store.DB.prepare(
      `SELECT end_at, ended_ms, title, category, visual_json, details_json FROM broadcast_records WHERE source = 'chzzk_vod' AND record_id = ?`,
    ).bind(targetRecordId).first();
    let prevDetails = {};
    let prevVisual = {};
    try { prevDetails = JSON.parse(prevRec?.details_json || '{}'); } catch { prevDetails = {}; }
    try { prevVisual = JSON.parse(prevRec?.visual_json || '{}'); } catch { prevVisual = {}; }
    if (prevDetails.withdrawn === true || collectorDetails.withdrawn === true || await isKeyWithdrawnByHash(store.DB, [`chzzk:${targetRecordId}`, `chzzk_vod:${targetRecordId}`, targetRecordId])) {
      return;
    }
    const isManagerLocked = prevDetails.managerLocked === true || collectorDetails.managerLocked === true;
    const mergedLinksMap = new Map();
    for (const link of Array.isArray(collectorDetails.links) ? collectorDetails.links : []) {
      if (!link?.url) continue;
      if (isMultiDaySession && (link.kind === 'chzzk' || /chzzk\.naver\.com\/video\//i.test(link.url))) continue;
      mergedLinksMap.set(link.url, link);
    }
    for (const link of Array.isArray(prevDetails.links) ? prevDetails.links : []) {
      if (!link?.url) continue;
      // When upgrading a multi-day marathon record from legacy unsplit sync, drop stale cross-day CHZZK VOD links.
      if (isMultiDaySession && (link.kind === 'chzzk' || /chzzk\.naver\.com\/video\//i.test(link.url))) continue;
      mergedLinksMap.set(link.url, link);
    }
    for (const link of groupLinks) {
      mergedLinksMap.set(link.url, link);
    }
    const prevEndMs = Number(prevRec?.ended_ms || collectorPreVod?.ended_ms || 0);
    const effectiveEndMs = isMultiDaySession
      ? endMsCandidate
      : Math.max(endMsCandidate, Number.isFinite(prevEndMs) ? prevEndMs : 0);
    const effectiveEndIso = (!isMultiDaySession && effectiveEndMs > endMsCandidate && (prevRec?.end_at || collectorPreVod?.end_at))
      ? (prevRec?.end_at || collectorPreVod?.end_at)
      : endIsoCandidate;
    const effectiveTitle = (allowExistingTitleFallback && (prevRec?.title || collectorPreVod?.title))
      ? (prevRec?.title || collectorPreVod?.title)
      : title;

    const snapRowsRes = Number.isFinite(startEpoch)
      ? await store.DB.prepare(`
          SELECT observed_ms, concurrent_viewers, live_title, live_category, live_tags_json
          FROM cva_dayline_live_snapshots
          WHERE channel_id = ? AND (observed_ms BETWEEN ? AND ?)
          ORDER BY observed_ms ASC
        `).bind(channelId, startEpoch, effectiveEndMs - 1).all().catch(() => ({ results: [] }))
      : { results: [] };
    const snapRows = snapRowsRes?.results || [];
    const impRowsRes = await store.DB.prepare(`
      SELECT peak_viewers, avg_viewers, changes_json, tags_json, start_at, end_at, live_id
      FROM cva_dayline_imported_live_stats
      WHERE channel_id = ? AND local_date = ?
    `).bind(channelId, localDate).all().catch(() => ({ results: [] }));
    const impRows = (impRowsRes?.results || []).filter((ir) => {
      const liveId = prevDetails.liveId || collectorDetails.liveId;
      if (liveId && ir.live_id && String(liveId) !== String(ir.live_id)) return false;
      if (ir.start_at === localDate) return true;
      const start = Date.parse(ir.start_at);
      if (!(start < effectiveEndMs)) return false;
      return ir.end_at ? Date.parse(ir.end_at) > startEpoch : start >= startEpoch;
    });

    const snapPeak = snapRows.length ? Math.max(...snapRows.map((s) => Number(s.concurrent_viewers || 0))) : null;
    const snapAvg = snapRows.length ? Math.round(snapRows.reduce((acc, s) => acc + Number(s.concurrent_viewers || 0), 0) / snapRows.length) : null;
    const impPeak = impRows.length ? Math.max(...impRows.map((ir) => Number(ir.peak_viewers || 0)).filter((v) => v > 0), 0) || null : null;
    const impAvg = impRows.length ? Math.max(...impRows.map((ir) => Number(ir.avg_viewers || 0)).filter((v) => v > 0), 0) || null : null;

    const existingPeak = Number(prevDetails?.metrics?.peakViewers?.value ?? prevDetails?.peakViewers ?? collectorDetails?.metrics?.peakViewers?.value ?? collectorDetails?.peakViewers ?? 0) || 0;
    const existingAvg = Number(prevDetails?.metrics?.averageViewers?.value ?? prevDetails?.averageViewers ?? collectorDetails?.metrics?.averageViewers?.value ?? collectorDetails?.averageViewers ?? 0) || 0;
    const mergedPeak = Math.max(existingPeak, snapPeak || 0, impPeak || 0) || null;
    const mergedAvg = Math.max(existingAvg, snapAvg || 0, impAvg || 0) || null;

    const prevChanges = Array.isArray(prevDetails.changes) ? prevDetails.changes : [];
    const collectorChanges = Array.isArray(collectorDetails.changes) ? collectorDetails.changes : [];
    const snapChanges = [];
    const allTags = new Set([
      ...(Array.isArray(prevDetails.tags) ? prevDetails.tags : []),
      ...(Array.isArray(collectorDetails.tags) ? collectorDetails.tags : []),
    ]);
    for (const t of groupTags || []) {
      const s = String(t || '').trim();
      if (s) allTags.add(s);
    }
    for (const chg of collectorChanges) {
      if (Array.isArray(chg?.tags)) chg.tags.forEach((t) => allTags.add(t));
    }
    for (const s of snapRows) {
      const sCat = String(s.live_category || '').trim();
      const sTit = String(s.live_title || '').trim();
      let sTags = [];
      try { sTags = JSON.parse(s.live_tags_json || '[]'); } catch { sTags = []; }
      sTags = Array.isArray(sTags) ? sTags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 20) : [];
      sTags.forEach((t) => allTags.add(t));
      const tagSig = sTags.join('|');
      if (!sCat && !sTit && !sTags.length) continue;
      const last = snapChanges[snapChanges.length - 1];
      const lastTagSig = Array.isArray(last?.tags) ? last.tags.join('|') : '';
      if (!last || last.category !== sCat || last.title !== sTit || lastTagSig !== tagSig) {
        snapChanges.push({
          at: toKstIso(Math.max(Number(s.observed_ms), Number.isFinite(startEpoch) ? startEpoch : Number(s.observed_ms))),
          category: sCat,
          title: sTit || effectiveTitle,
          ...(sTags.length ? { tags: sTags } : {}),
          source: 'live_snapshot',
        });
      }
    }
    const candidatesChanges = isManagerLocked
      ? (prevChanges.length ? [prevChanges] : (collectorChanges.length ? [collectorChanges] : [snapChanges]))
      : [prevChanges, collectorChanges, snapChanges].sort((a, b) => b.length - a.length);
    const mergedChanges = candidatesChanges[0] || [];
    const prevMetrics = (prevDetails.metrics && typeof prevDetails.metrics === 'object') ? prevDetails.metrics : {};
    const nextMetrics = { ...prevMetrics };
    if (mergedPeak && mergedPeak > 0) {
      const peakSrc = impPeak && (!snapPeak || impPeak >= snapPeak) ? 'imported_live_stats' : (snapPeak ? 'chzzk:live-detail' : (prevMetrics.peakViewers?.sourceId || 'chzzk:live-detail'));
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
        value: mergedPeak,
        observedAt: nowIso,
        sourceId: peakSrc,
        sourceIds: [peakSrc],
      };
    }
    if (mergedAvg && mergedAvg > 0) {
      const avgSrc = impAvg && (!snapAvg || impAvg >= snapAvg) ? 'imported_live_stats' : (snapAvg ? 'chzzk:live-detail' : (prevMetrics.averageViewers?.sourceId || 'chzzk:live-detail'));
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
        value: mergedAvg,
        observedAt: nowIso,
        sourceId: avgSrc,
        sourceIds: [avgSrc],
      };
    }

    const details = {
      ...collectorDetails,
      ...prevDetails,
      broadcastId: `chzzk:${targetRecordId}`,
      originalVodId: targetRecordId,
      broadcastStartAt: startKst,
      ...(sessionPrimaryVodId && sessionPrimaryVodId !== targetRecordId ? { sessionPrimaryVodId } : {}),
      ...(sessionLiveOpenAt && sessionLiveOpenAt !== startKst ? { sessionLiveOpenAt } : {}),
      ...(mergedPeak ? { peakViewers: mergedPeak } : {}),
      ...(mergedAvg ? { averageViewers: mergedAvg } : {}),
      ...(allTags.size ? { tags: [...allTags].slice(0, 25) } : {}),
      ...(mergedChanges.length ? { changes: mergedChanges } : {}),
      ...(Object.keys(nextMetrics).length ? { metrics: nextMetrics } : {}),
      links: [...mergedLinksMap.values()],
    };
    if (collectorPreVod) details.replacedCollectorId = collectorPreVod.record_id;
    delete details.livePreVod;
    const visual = (prevVisual && Object.keys(prevVisual).length > 0)
      ? prevVisual
      : ((collectorVisual && Object.keys(collectorVisual).length > 0)
          ? collectorVisual
          : { content: 'auto', type: 'auto', accent: 'auto' });

    const cleanupSupersededCollector = async () => {
      if (!collectorPreVod) return;
      const newKey = `chzzk:${targetRecordId}`;
      const oldKeys = [
        `record:collector:${collectorPreVod.record_id}`,
        collectorDetails?.broadcastId,
      ].filter((k) => k && k !== newKey);
      for (const oldKey of [...new Set(oldKeys)]) {
        const oldCur = await store.DB.prepare(`SELECT * FROM dayline_curations WHERE broadcast_key = ?`).bind(oldKey).first();
        if (oldCur) {
          await store.DB.prepare(`
            INSERT INTO dayline_curations
              (broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch, scenes_json, game_chapters_json, score_snapshot_json, llm_proposal_json, manager_locked, withdrawn, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(broadcast_key) DO UPDATE SET
              is_key = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.is_key ELSE excluded.is_key END,
              curation_source = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.curation_source ELSE excluded.curation_source END,
              role_label = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.role_label ELSE excluded.role_label END,
              display_title = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.display_title ELSE excluded.display_title END,
              what_happened = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.what_happened ELSE excluded.what_happened END,
              why_watch = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.why_watch ELSE excluded.why_watch END,
              scenes_json = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.scenes_json ELSE excluded.scenes_json END,
              game_chapters_json = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.game_chapters_json ELSE excluded.game_chapters_json END,
              score_snapshot_json = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.score_snapshot_json ELSE excluded.score_snapshot_json END,
              llm_proposal_json = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.llm_proposal_json ELSE excluded.llm_proposal_json END,
              manager_locked = MAX(dayline_curations.manager_locked, excluded.manager_locked),
              withdrawn = MAX(dayline_curations.withdrawn, excluded.withdrawn),
              updated_at = excluded.updated_at
            WHERE dayline_curations.manager_locked = 0 OR excluded.manager_locked = 1
          `).bind(
            newKey, oldCur.channel_id, oldCur.is_key, oldCur.curation_source, oldCur.role_label,
            oldCur.display_title, oldCur.what_happened, oldCur.why_watch, oldCur.scenes_json, oldCur.game_chapters_json,
            oldCur.score_snapshot_json, oldCur.llm_proposal_json, oldCur.manager_locked, oldCur.withdrawn, nowIso,
          ).run();
          await store.DB.prepare(`DELETE FROM dayline_curations WHERE broadcast_key = ?`).bind(oldKey).run();
        }
        await store.DB.prepare(`
          UPDATE OR IGNORE dayline_activity_memberships SET broadcast_key = ? WHERE broadcast_key = ?
        `).bind(newKey, oldKey).run();
        await store.DB.prepare(`DELETE FROM dayline_activity_memberships WHERE broadcast_key = ?`).bind(oldKey).run();
        await store.DB.prepare(`UPDATE dayline_vodmatch_intervals SET broadcast_id = ? WHERE broadcast_id = ?`).bind(newKey, oldKey).run();
        const { results: matchedVidRows } = await store.DB.prepare(
          `SELECT platform, video_id, metadata_json FROM dayline_archive_videos WHERE metadata_json LIKE ?`,
        ).bind(`%${oldKey}%`).all();
        for (const mv of matchedVidRows || []) {
          const parsed = JSON.parse(mv.metadata_json || '{}');
          if (Array.isArray(parsed.matchedBroadcastKeys) && parsed.matchedBroadcastKeys.includes(oldKey)) {
            parsed.matchedBroadcastKeys = [...new Set(parsed.matchedBroadcastKeys.map((k) => (k === oldKey ? newKey : k)))];
            await store.DB.prepare(
              `UPDATE dayline_archive_videos SET metadata_json = ? WHERE platform = ? AND video_id = ?`,
            ).bind(JSON.stringify(parsed), mv.platform, mv.video_id).run();
          }
        }
      }
      await store.DB.prepare(`DELETE FROM broadcast_records WHERE source = 'collector' AND record_id = ?`).bind(collectorPreVod.record_id).run();
    };

    const saveBroadcast = async () => {
      if (isManagerLocked && prevRec) {
        const lockedDetails = {
          ...prevDetails,
          ...(collectorPreVod ? { replacedCollectorId: collectorPreVod.record_id } : {}),
          ...(mergedPeak ? { peakViewers: mergedPeak } : {}),
          ...(mergedAvg ? { averageViewers: mergedAvg } : {}),
          ...(allTags.size ? { tags: [...allTags].slice(0, 25) } : {}),
          ...(Object.keys(nextMetrics).length ? { metrics: nextMetrics } : {}),
          managerLocked: true,
        };
        await store.DB.prepare(
          `UPDATE broadcast_records SET details_json = ?, updated_at = ? WHERE source = 'chzzk_vod' AND record_id = ?`,
        ).bind(JSON.stringify(lockedDetails), nowIso, targetRecordId).run();
        return;
      }
      if (isManagerLocked) {
        details.managerLocked = true;
      }

      const effectiveLockedTitle = isManagerLocked
        ? (prevRec?.title || collectorPreVod?.title || effectiveTitle)
        : effectiveTitle;
      const effectiveLockedCategory = isManagerLocked
        ? (prevRec?.category || collectorPreVod?.category || category || '')
        : (category || prevRec?.category || collectorPreVod?.category || '');

      await store.DB.prepare(`
        INSERT INTO broadcast_records
          (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
        VALUES ('chzzk_vod', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, record_id) DO UPDATE SET
          local_date = excluded.local_date,
          start_at = excluded.start_at,
          end_at = excluded.end_at,
          ended_ms = excluded.ended_ms,
          title = excluded.title,
          category = excluded.category,
          details_json = excluded.details_json,
          updated_at = excluded.updated_at
      `).bind(
        targetRecordId,
        localDate,
        startKst,
        effectiveEndIso,
        effectiveEndMs,
        effectiveLockedTitle,
        effectiveLockedCategory,
        JSON.stringify(visual),
        JSON.stringify(details),
        nowIso,
      ).run();
    };
    // A failed transfer must leave the pre-VOD record and all its associations intact.
    if (collectorPreVod) {
      await store.withTransaction(async () => {
        await saveBroadcast();
        await cleanupSupersededCollector();
      });
    } else {
      await saveBroadcast();
    }
    broadcastRecordsUpserted += 1;
  };

  for (const [startMs, group] of [...byStartEpoch.entries()].sort((a, b) => a[0] - b[0])) {
    group.sort((a, b) => Number(a.videoNo) - Number(b.videoNo));
    const primary = group[0];

    let offsetSec = 0;
    const partEntries = [];
    for (let partIdx = 0; partIdx < group.length; partIdx += 1) {
      const vod = group[partIdx];
      const partStartMs = startMs + offsetSec * 1000;
      const partStartKst = offsetSec > 0 ? toKstIso(partStartMs) : vod.liveOpenKst;
      const partBroadcastDate = offsetSec > 0 ? (toKstDate(partStartMs) || vod.broadcastDate) : vod.broadcastDate;
      const durSec = Math.max(0, Number(vod.durationSeconds) || 0);
      const partEndMs = Math.min(nowMs, partStartMs + Math.max(60, durSec) * 1000);
      partEntries.push({
        vod,
        partIdx,
        offsetSec,
        partStartMs,
        partStartKst,
        partBroadcastDate,
        partEndMs,
      });
      offsetSec += durSec;
    }

    const dayBuckets = new Map();
    for (const pe of partEntries) {
      const dKey = pe.partBroadcastDate || primary.broadcastDate;
      if (!dayBuckets.has(dKey)) dayBuckets.set(dKey, []);
      dayBuckets.get(dKey).push(pe);
    }

    // If a single long split part covers >= 6h of an uncovered intermediate calendar date (>=28h part), emit a continuation bucket.
    const sortedBucketDates = [...dayBuckets.keys()].sort();
    const lastPart = partEntries[partEntries.length - 1];
    if (lastPart && partEntries.some((pe) => (pe.partEndMs - pe.partStartMs) >= 28 * 3_600_000)) {
      const firstEpoch = Date.parse(`${sortedBucketDates[0]}T00:00:00Z`);
      const lastDateStr = toKstDate(lastPart.partEndMs) || sortedBucketDates.at(-1);
      const lastEpoch = Date.parse(`${lastDateStr}T00:00:00Z`);
      const spanDays = Number.isFinite(firstEpoch) && Number.isFinite(lastEpoch)
        ? Math.min(14, Math.max(0, Math.round((lastEpoch - firstEpoch) / DAY_MS)))
        : 0;
      for (let d = 1; d <= spanDays; d += 1) {
        const midDate = new Date(firstEpoch + d * DAY_MS).toISOString().slice(0, 10);
        if (dayBuckets.has(midDate)) continue;
        const midStartMs = Date.parse(`${midDate}T00:00:00+09:00`);
        const covering = partEntries.find((pe) => pe.partStartMs < midStartMs && pe.partEndMs >= midStartMs + 6 * 3_600_000);
        if (covering) {
          dayBuckets.set(midDate, [{
            ...covering,
            partStartMs: midStartMs,
            partStartKst: `${midDate}T00:00:00+09:00`,
            partBroadcastDate: midDate,
            isSyntheticContinuation: true,
          }]);
        }
      }
    }

    const orderedBuckets = [...dayBuckets.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const isMultiDaySession = orderedBuckets.length > 1;

    for (const [bucketDate, bucket] of orderedBuckets) {
      const lead = bucket[0];
      const baseRecordId = lead.isSyntheticContinuation
        ? `${lead.vod.videoNo}_${bucketDate.replaceAll('-', '')}`
        : lead.vod.videoNo;
      const dayStartMs = lead.partStartMs;
      const dayStartKst = bucketDate === primary.broadcastDate ? primary.liveOpenKst : lead.partStartKst;
      const dayEndMs = isMultiDaySession
        ? Math.min(nowMs, Math.max(...bucket.map((pe) => pe.partEndMs)))
        : Math.min(nowMs, startMs + Math.max(60, group.reduce((sum, item) => sum + (item.durationSeconds || 0), 0)) * 1000);
      const dayEndIso = toKstIso(dayEndMs);
      const groupLinks = (isMultiDaySession ? bucket.map((pe) => pe.vod) : group).map((x) => ({
        kind: 'chzzk',
        url: `https://chzzk.naver.com/video/${x.videoNo}`,
        title: x.title,
      }));

      const existingOther = await store.DB.prepare(
        `SELECT record_id FROM broadcast_records WHERE start_at = ? AND source = 'chzzk_vod' AND record_id <> ?`
      ).bind(dayStartKst, baseRecordId).first();
      const targetRecordId = existingOther ? String(existingOther.record_id) : baseRecordId;
      const existingManualOrCsv = await store.DB.prepare(
        `SELECT record_id FROM broadcast_records WHERE start_at = ? AND source IN ('manual', 'csv')`
      ).bind(dayStartKst).first();
      if (!existingOther && existingManualOrCsv && !existingRecordIds.has(baseRecordId)) {
        // An explicit manual/csv record owns this exact start timestamp, still upsert archive videos below.
      } else {
        await upsertChzzkBroadcastRecord({
          targetRecordId,
          localDate: bucketDate,
          startKst: dayStartKst,
          endMsCandidate: dayEndMs,
          endIsoCandidate: dayEndIso,
          title: lead.vod.title || primary.title,
          category: lead.vod.category || primary.category || '',
          groupLinks,
          sessionPrimaryVodId: primary.videoNo,
          sessionLiveOpenAt: primary.liveOpenKst,
          groupTags: [...new Set((isMultiDaySession ? bucket.map((pe) => pe.vod) : group).flatMap((x) => Array.isArray(x.tags) ? x.tags : []))].slice(0, 16),
          allowExistingTitleFallback: Boolean(existingOther),
          isMultiDaySession,
        });
      }
    }

    for (const pe of partEntries) {
      const vod = pe.vod;
      const relationDates = isMultiDaySession && pe.partIdx > 0 && pe.partBroadcastDate !== primary.broadcastDate
        ? [pe.partBroadcastDate]
        : [...new Set([vod.broadcastDate, pe.partBroadcastDate].filter(Boolean))];
      const url = `https://chzzk.naver.com/video/${vod.videoNo}`;
      const meta = {
        schema: 'dayline.archive.v1',
        platform: 'chzzk',
        videoId: vod.videoNo,
        channelId,
        url,
        title: vod.title,
        thumbnailUrl: vod.thumbnailUrl,
        durationSeconds: vod.durationSeconds,
        publishedAt: vod.publishKst,
        publishedOn: vod.publishedOn,
        broadcastStartAt: pe.partStartKst || vod.liveOpenKst,
        sessionOpenAt: vod.liveOpenKst,
        partOffsetSeconds: pe.offsetSec,
        partIndex: pe.partIdx + 1,
        partCount: group.length,
        verifiedBroadcastDate: pe.partBroadcastDate,
        category: vod.category,
        ...(vod.categoryId ? { categoryId: vod.categoryId } : {}),
        ...(Array.isArray(vod.tags) && vod.tags.length ? { tags: vod.tags } : {}),
        videoKind: 'chzzk_vod',
        playbackStatus: vod.playbackStatus,
        matchStatus: 'verified_broadcast',
        searchText: [vod.title, vod.category, ...(Array.isArray(vod.tags) ? vod.tags : [])].filter(Boolean).join('\n'),
        searchFields: ['videoId', 'title'],
        thumbChecked: true,
        observedAt: nowIso,
      };
      const existingMatched = await store.DB.prepare(
        `SELECT playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'chzzk' AND video_id = ?`,
      ).bind(vod.videoNo).first();
      let exMatchedMeta = {};
      try { exMatchedMeta = JSON.parse(existingMatched?.metadata_json || '{}'); } catch {}
      const isExistingWithdrawn = existingMatched?.playback_status === 'withdrawn'
        || exMatchedMeta.withdrawn === true
        || await isKeyWithdrawnByHash(store.DB, [`chzzk:${vod.videoNo}`, vod.videoNo, `record:chzzk_vod:${vod.videoNo}`]);
      if (isExistingWithdrawn) continue;

      if (exMatchedMeta.managerLocked !== true) {
        await store.DB.prepare(`
          INSERT INTO dayline_archive_videos
            (platform, video_id, channel_id, title, published_on, metadata_json,
             search_text, search_fields_json, video_kind, playback_status, match_status)
          VALUES ('chzzk', ?, ?, ?, ?, ?, ?, ?, 'chzzk_vod', ?, 'verified_broadcast')
          ON CONFLICT(platform, video_id) DO UPDATE SET
            channel_id = excluded.channel_id,
            title = excluded.title,
            published_on = excluded.published_on,
            metadata_json = excluded.metadata_json,
            search_text = excluded.search_text,
            video_kind = excluded.video_kind,
            playback_status = excluded.playback_status,
            match_status = excluded.match_status
          WHERE COALESCE(json_extract(dayline_archive_videos.metadata_json, '$.managerLocked'), 0) <> 1
            AND COALESCE(dayline_archive_videos.playback_status, '') <> 'withdrawn'
        `).bind(
          vod.videoNo,
          channelId,
          vod.title,
          vod.publishedOn,
          JSON.stringify(meta),
          meta.searchText,
          JSON.stringify(meta.searchFields),
          vod.playbackStatus,
        ).run();

        const { results: oldRelRows } = await store.DB.prepare(
          `SELECT local_date FROM dayline_archive_relations WHERE platform = 'chzzk' AND video_id = ? AND relation = 'broadcast_replay'`
        ).bind(vod.videoNo).all();
        for (const oldRel of oldRelRows || []) {
          if (!relationDates.includes(oldRel.local_date)) {
            await store.DB.prepare(
              `DELETE FROM dayline_archive_relations WHERE platform = 'chzzk' AND video_id = ? AND relation = 'broadcast_replay' AND local_date = ?`
            ).bind(vod.videoNo, oldRel.local_date).run();
          }
        }
        for (const relDate of relationDates) {
          await store.DB.prepare(`
            INSERT INTO dayline_archive_relations
              (platform, video_id, local_date, relation, source_url, evidence)
            VALUES ('chzzk', ?, ?, 'broadcast_replay', ?, 'chzzk_v2_liveOpenDate')
            ON CONFLICT(platform, video_id, local_date, relation) DO NOTHING
          `).bind(vod.videoNo, relDate, url).run();
        }
      }

      if (vod.readCount != null && Number(vod.readCount) > 0) {
        await store.DB.prepare(`
          INSERT INTO dayline_video_observations
            (platform, video_id, observed_at, source_id, view_count, like_count, comment_count)
          VALUES ('chzzk', ?, ?, 'chzzk_v2:videos', ?, NULL, NULL)
          ON CONFLICT(platform, video_id, observed_at, source_id) DO UPDATE SET
            view_count = CASE WHEN excluded.view_count > 0 THEN excluded.view_count ELSE dayline_video_observations.view_count END
        `).bind(vod.videoNo, nowIso, vod.readCount).run();
      }
      chzzkVideosUpserted += 1;
    }
  }

  return {
    ok: true,
    channelId,
    mode: fullBackfill ? 'full_backfill' : 'incremental',
    totalCountReported: totalCount,
    listPagesFetched,
    listIncomplete,
    v1Candidates: v1ByNo.size,
    detailFetched: detailByNo.size,
    detailLimited,
    missingDetails,
    inWindowVods: inWindowVods.length,
    outOfWindowSkipped: outOfWindowCount,
    skippedWithdrawn,
    broadcastRecordsUpserted,
    chzzkVideosUpserted,
    liveDetail,
  };
}

function isValidIsoCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return '';
  if (year < 2018 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return '';
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const check = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(check.getTime()) && check.toISOString().slice(0, 10) === iso ? iso : '';
}

export function parseExplicitOfficialReplayDates(title = '', publishedOn = '') {
  const s = String(title || '').normalize('NFKC').trim();
  if (!s || /합본|총집편|하이라이트|모음/.test(s)) return [];
  if (/20\d{2}[./-]\d{1,2}[./-]\d{1,2}\s*[~\-–]\s*(?:20\d{2}[./-])?\d{1,2}[./-]\d{1,2}/.test(s)) {
    return [];
  }
  let baseYear = 0;
  let baseMonth = 0;
  let baseDay = 0;
  let matchStart = 0;
  const primaryRe = /(?:^|[^\d])((?:20)?\d{2})(?:년\s*|[./-])(0?[1-9]|1[0-2])(?:월\s*|[./-])(0?[1-9]|[12]\d|3[01])(?:일)?(?=$|[^\d])/;
  const usRe = /(?:^|[^\d])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d{2})(?=$|[^\d])/;
  const m = s.match(primaryRe);
  if (m) {
    const rawYr = Number(m[1]);
    baseYear = m[1].length === 2 ? (rawYr >= 18 ? 2000 + rawYr : 0) : rawYr;
    baseMonth = Number(m[2]);
    baseDay = Number(m[3]);
    matchStart = (m.index || 0) + m[0].length;
  } else {
    const mu = s.match(usRe);
    if (!mu) return [];
    baseMonth = Number(mu[1]);
    baseDay = Number(mu[2]);
    baseYear = Number(mu[3]);
    matchStart = (mu.index || 0) + mu[0].length;
  }
  const baseIso = isValidIsoCalendarDate(baseYear, baseMonth, baseDay);
  if (!baseIso) return [];
  const pubOn = /^\d{4}-\d{2}-\d{2}$/.test(String(publishedOn || '')) ? String(publishedOn) : '';
  const pubMonth = pubOn ? Number(pubOn.slice(5, 7)) : null;

  const out = [];
  const pushValid = (iso) => {
    if (!iso) return;
    if (pubOn && iso > pubOn) return;
    if (!out.includes(iso)) out.push(iso);
  };
  pushValid(baseIso);

  const after = s.slice(matchStart);
  const trail = after.match(/^(?:\s*\(\d+\)|\s*\d+\s*부)?((?:\s*[+,&]\s*(?:(?:20\d{2}[./-])?\d{1,2}[.\-/월]\s*)?\d{1,2}(?:일)?(?=$|[^\d]))+)/);
  if (trail) {
    for (const seg of trail[1].matchAll(/[+,&]\s*(?:(20\d{2})[./-])?(?:(0?[1-9]|1[0-2])[.\-/월]\s*)?(3[01]|[12]\d|0?[1-9])(?:일)?(?=$|[^\d])/g)) {
      const yr = seg[1]
        ? Number(seg[1])
        : (seg[2] && pubMonth != null && Number(seg[2]) > pubMonth && baseMonth <= pubMonth ? baseYear - 1 : baseYear);
      const mo = seg[2] ? Number(seg[2]) : baseMonth;
      const da = Number(seg[3]);
      pushValid(isValidIsoCalendarDate(yr, mo, da));
    }
  }
  return out;
}

export function parseExplicitOfficialReplayDate(title = '', publishedOn = '') {
  return parseExplicitOfficialReplayDates(title, publishedOn)[0] || null;
}

// Preserve conflicting dates (even after publication) until the clock is
// checked. The VODMATCH parser also handles month/day notation in Korean.
function replayTitleDates(title, day) {
  return [...new Set([...parseExplicitOfficialReplayDates(title),
    ...extractTitleDateCandidates(title, day.slice(0, 4))])];
}

export async function recoverDeletedChzzkBroadcastsFromOfficialReplays(store, {
  requireReplayClock = false,
  youtubeVodChannelId, from, end,
  nowMs = Date.now(),
  nowIso = new Date(nowMs).toISOString(),
} = {}) {
  const todayKst = toKstDate(nowMs);
  const { results: replayRows } = await store.DB.prepare(`
    SELECT video_id, channel_id, title, published_on, metadata_json, match_status, playback_status
    FROM dayline_archive_videos v
    WHERE platform = 'youtube'
      AND video_kind = 'youtube_full_replay'
      AND COALESCE(playback_status, '') <> 'withdrawn'
      AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
      AND NOT EXISTS (SELECT 1 FROM cva_dayline_availability_state a
        WHERE a.video_key='youtube:'||v.video_id AND a.availability_status='withdrawn')
      AND NOT EXISTS (SELECT 1 FROM dayline_curations c
        WHERE c.broadcast_key='record:youtube_replay:'||v.video_id
          AND (c.manager_locked OR c.withdrawn OR c.curation_source='manager'))
    ORDER BY published_on DESC, video_id DESC
  `).all();
  if (!replayRows?.length) return { recoveredCount: 0, recoveredDates: [] };

  const { results: recRows } = await store.DB.prepare(`
    SELECT local_date, start_at, end_at, ended_ms FROM broadcast_records
  `).all();
  const coveredDates = new Set();
  const occupied = [];
  for (const r of recRows || []) {
    occupied.push([Date.parse(r.start_at), r.ended_ms]);
    if (r.ended_ms > nowMs) continue;
    if (r.local_date) coveredDates.add(String(r.local_date));
    const sDate = toKstDate(r.start_at);
    const eDate = toKstDate(r.end_at);
    if (sDate && eDate && sDate <= eDate) {
      const sEpoch = Date.parse(`${sDate}T00:00:00Z`);
      const eEpoch = Date.parse(`${eDate}T00:00:00Z`);
      const spanDays = Math.min(14, Math.round((eEpoch - sEpoch) / DAY_MS));
      for (let d = 0; d <= spanDays; d += 1) {
        coveredDates.add(new Date(sEpoch + d * DAY_MS).toISOString().slice(0, 10));
      }
    }
  }
  const { results: linkedReplayRelRows } = await store.DB.prepare(
    `SELECT DISTINCT video_id FROM dayline_archive_relations WHERE platform = 'youtube' AND relation = 'broadcast_replay'`,
  ).all();
  const linkedReplayVideoSet = new Set((linkedReplayRelRows || []).map((r) => String(r.video_id)));
  const isOffStreamTitle = (title) => /\(\s*비방(?:송|용)?\s*\)|\[\s*비방(?:송|용)?\s*\]/.test(String(title || ''));

  const bestByKey = new Map();
  for (const row of replayRows) {
    const pubOn = row.published_on ? String(row.published_on) : '';
    let meta = {};
    try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
    if (youtubeVodChannelId && (row.channel_id!==youtubeVodChannelId || meta?.channelId!==youtubeVodChannelId ||
        row.playback_status!=='playable' || row.match_status!=='unmatched')) continue;
    const dur = Number(meta.durationSeconds || 0);
    // Duration is only a heuristic for legacy title-based imports. A short,
    // completed stream can be restored from its own official player clock.
    if (dur > 0 && dur < 1200 && !(youtubeVodChannelId && requireReplayClock)) continue;

    const isOffStream = isOffStreamTitle(row.title);
    const actualMs = broadcastTimestamp(meta.actualStartTime);
    const actualDate = toKstDate(actualMs);
    const explicitDates = requireReplayClock && youtubeVodChannelId
      ? replayTitleDates(row.title, actualDate) : parseExplicitOfficialReplayDates(row.title, pubOn);
    if (requireReplayClock && youtubeVodChannelId) {
      const published = broadcastTimestamp(meta.publishedAt);
      if (explicitDates.length > 1 || explicitDates[0] > pubOn) continue;
      if (isOffStream || isOffStreamReplayTitle(row.title) || meta.isShort || meta.videoId !== row.video_id || meta.platform !== 'youtube' ||
          meta.videoKind !== 'youtube_full_replay' || meta.playbackStatus !== 'playable' ||
          meta.matchStatus !== 'unmatched' || !(published >= actualMs && published <= nowMs) ||
          toKstDate(published) !== pubOn || (meta.broadcastStartAt && broadcastTimestamp(meta.broadcastStartAt) !== actualMs) ||
          (meta.explicitBroadcastDate && meta.explicitBroadcastDate !== actualDate)) continue;
    }
    let candidateDates = explicitDates.filter((d) => (!todayKst || d <= todayKst) && (!pubOn || d <= pubOn));

    // General >=180d delayed-upload / potential year-typo guard: if pubOn - explicitDate >= 330d
    // and an existing broadcast sits on the same month-day in pubYear within 14d of upload,
    // leave unresolved for LLM batch review instead of fabricating a ghost prior-year record.
    if (candidateDates.length && pubOn) {
      candidateDates = candidateDates.filter((d) => {
        const lagDays = Math.round((Date.parse(`${pubOn}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / DAY_MS);
        if (lagDays >= 330 && lagDays <= 395) {
          const sameMdInPubYr = `${pubOn.slice(0, 4)}${d.slice(4)}`;
          const curDiff = Math.round((Date.parse(`${pubOn}T00:00:00Z`) - Date.parse(`${sameMdInPubYr}T00:00:00Z`)) / DAY_MS);
          if (curDiff >= 0 && curDiff <= 14 && coveredDates.has(sameMdInPubYr) && !coveredDates.has(d)) {
            return false;
          }
        }
        return true;
      });
    }

    // Dateless confirmed standalone or genuinely unmatched replays (e.g. off-stream (비방) or expired CHZZK)
    if (!candidateDates.length && (isOffStream || meta.matchProof === 'llm_null_standalone' || !linkedReplayVideoSet.has(row.video_id))) {
      const fallbackDate = actualDate || (meta.matchProof === 'llm_null_standalone' || isOffStream ? pubOn : '');
      if (fallbackDate && (!todayKst || fallbackDate <= todayKst)) {
        candidateDates = [fallbackDate];
      }
    }
    if (requireReplayClock) {
      // The player identifies a completed session. A title can refer to the next day,
      // and an upload date or a date alone never supplies a start or an end clock.
      if (!actualDate || !Number.isSafeInteger(dur) || dur <= 0 || actualMs + dur * 1000 > nowMs ||
          meta.managerLocked || meta.agentStandaloneLocked || linkedReplayVideoSet.has(row.video_id) ||
          (pubOn && actualDate > pubOn)) continue;
      if (!candidateDates.includes(actualDate) && (isOffStream || row.match_status !== 'unmatched' ||
          row.playback_status !== 'playable' || meta.verifiedBroadcastDate ||
          explicitDates.length !== 1 || Math.abs(Date.parse(explicitDates[0]) - Date.parse(actualDate)) !== DAY_MS)) continue;
      candidateDates = [actualDate];
    }
    if (!candidateDates.length) continue;

    for (const explicitDate of candidateDates) {
      if ((from && explicitDate<from) || (end && explicitDate>end)) continue;
      const hasReplayClock = actualDate === explicitDate && dur > 0;
      if (!requireReplayClock && !isOffStream && coveredDates.has(explicitDate)) continue;
      const partMatch = !hasReplayClock ? String(row.title || '').match(/(?:^|[\s(\[【])(\d+)\s*[부편화](?=$|[\s)\]】])/) : null;
      const slotKey = isOffStream ? `offstream:${row.video_id}:${explicitDate}` :
        requireReplayClock ? `start:${actualMs}` : `date:${explicitDate}${partMatch ? `:p${partMatch[1]}` : ''}`;
      const prev = bestByKey.get(slotKey);
      if (!prev || dur > prev.durationSeconds) {
        const evidence = requireReplayClock && !explicitDates.includes(explicitDate)
          ? 'youtube_actual_start_time' : 'explicit_official_replay_date';
        bestByKey.set(slotKey, { row, meta, explicitDate, allExplicitDates: candidateDates,
          durationSeconds: dur, isOffStream, hasReplayClock, evidence });
      }
    }
  }

  let recoveredCount = 0;
  const recoveredDates = [];
  const touchedReplayMeta = new Map();
  for (const { row, meta, explicitDate, allExplicitDates, durationSeconds, isOffStream, hasReplayClock, evidence } of bestByKey.values()) {
    const actualMs = meta.actualStartTime ? Date.parse(meta.actualStartTime) : NaN;
    const hasActualOnDate = Number.isFinite(actualMs) && toKstDate(actualMs) === explicitDate;
    const startMs = hasActualOnDate ? actualMs : Date.parse(`${explicitDate}T00:00:00+09:00`);
    const knownDur = Number(durationSeconds || 0);
    const dur = requireReplayClock ? knownDur : (knownDur > 0 ? knownDur : 0);
    const durationKnown = dur > 0;
    const clampedDur = hasReplayClock ? dur : Math.min(dur, 86399);
    const endMs = durationKnown ? Math.min(nowMs, startMs + clampedDur * 1000) : startMs;
    // Separate completed streams may share a KST day, including the tail of an overnight show.
    if (requireReplayClock && !isOffStream && occupied.some(([start, end]) => startMs < end && endMs > start)) continue;
    const startAt = toKstIso(startMs);
    const endAt = toKstIso(endMs);
    const url = meta.url || `https://www.youtube.com/watch?v=${row.video_id}`;
    const isPrimaryRecoveredDate = explicitDate === allExplicitDates[0];
    const recId = isPrimaryRecoveredDate ? row.video_id : `${row.video_id}_${explicitDate.replaceAll('-', '')}`;
    const replayLink = { kind: 'youtube', url, title: row.title };
    if (hasReplayClock && !isOffStream && row.match_status !== 'held') replayLink.relation = 'broadcast_replay';
    const details = {
      broadcastId: `record:youtube_replay:${recId}`,
      broadcastStartAt: hasReplayClock ? startAt : null,
      recoveredFromDeletedChzzk: !isOffStream,
      standaloneOffStream: isOffStream,
      ...(hasReplayClock ? {
        durationKnown: true,
        knownDurationSeconds: dur,
      } : {
        clockKnown: false,
        startApproximate: true,
        durationKnown,
        knownDurationSeconds: durationKnown ? dur : null,
        verificationStatus: 'inferred',
        reconstructedFrom: 'youtube_replay',
      }),
      links: [replayLink],
    };
    if (await isKeyWithdrawnByHash(store.DB, [`youtube_replay:${recId}`, `record:youtube_replay:${recId}`, `youtube:${row.video_id}`, row.video_id])) {
      continue;
    }
    const existingReplayRec = await store.DB.prepare(
      `SELECT details_json FROM broadcast_records WHERE source = 'youtube_replay' AND record_id = ?`,
    ).bind(recId).first();
    if (existingReplayRec) {
      let exDetails = {};
      try { exDetails = JSON.parse(existingReplayRec.details_json || '{}'); } catch {}
      if (exDetails.withdrawn === true || exDetails.managerLocked === true) {
        continue;
      }
    }

    await store.DB.prepare(`
      INSERT INTO broadcast_records
        (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
      VALUES ('youtube_replay', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, record_id) DO UPDATE SET
        local_date = excluded.local_date,
        start_at = excluded.start_at,
        end_at = excluded.end_at,
        ended_ms = excluded.ended_ms,
        title = excluded.title,
        details_json = excluded.details_json,
        updated_at = excluded.updated_at
    `).bind(
      recId,
      explicitDate,
      startAt,
      endAt,
      endMs,
      row.title,
      meta.category || '',
      JSON.stringify({ content: 'auto', type: 'auto', accent: 'auto' }),
      JSON.stringify(details),
      nowIso,
    ).run();

    occupied.push([startMs, endMs]);
    for (const relDate of allExplicitDates) {
      await store.DB.prepare(`
        INSERT INTO dayline_archive_relations
          (platform, video_id, local_date, relation, source_url, evidence)
        VALUES ('youtube', ?, ?, 'broadcast_replay', ?, ?)
        ON CONFLICT(platform, video_id, local_date, relation) DO NOTHING
      `).bind(row.video_id, relDate, url, evidence).run();
    }

    if (!touchedReplayMeta.has(row.video_id)) {
      touchedReplayMeta.set(row.video_id, { row, meta, allExplicitDates });
    }
    coveredDates.add(explicitDate);
    recoveredCount += 1;
    recoveredDates.push(explicitDate);
  }

  for (const { row, meta, allExplicitDates } of touchedReplayMeta.values()) {
    const nextStatus = allExplicitDates.length > 1
      ? 'multi_broadcast'
      : (row.match_status === 'unmatched' ? 'verified_broadcast' : row.match_status);
    const nextMeta = {
      ...meta,
      verifiedBroadcastDate: meta.verifiedBroadcastDate || allExplicitDates[0],
      ...(allExplicitDates.length > 1 ? { broadcastDates: [...new Set([...(Array.isArray(meta.broadcastDates) ? meta.broadcastDates : []), ...allExplicitDates])].sort() } : {}),
      matchStatus: nextStatus,
    };
    await store.DB.prepare(`
      UPDATE dayline_archive_videos
      SET match_status = ?,
          metadata_json = ?
      WHERE platform = 'youtube' AND video_id = ?
    `).bind(nextStatus, JSON.stringify(nextMeta), row.video_id).run();
  }

  return { recoveredCount, recoveredDates: [...new Set(recoveredDates)].sort() };
}

// A simulcast may start several minutes after the collecting platform.
// Require near-complete containment, a matching end and independent title
// evidence. A title date alone cannot select one of several same-day sessions.
function hasHistoryTopic(title, source, history) {
  const compact = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
  const replay = compact(title);
  const changes = Array.isArray(history.changes) ? history.changes : [];
  return [source,...changes].some(point => {
    if (point !== source) {
      const at=broadcastTimestamp(point?.at);
      if (!(at>=source.start && at<source.ended_ms)) return false;
    }
    const topic = compact(point.category);
    if (topic.length>=3 && !/^(?:talk|미분류|종합게임|드라마|unknown|justchatting)$/.test(topic) && replay.includes(topic)) return true;
    return (String(point.title || '').match(/[\p{L}\p{N}]{4,}/gu) || []).some(word =>
      !/^(?:다시보기|풀영상|같이보기|하이라이트|방송입니다|안녕하세요|\d+)$/u.test(word) && replay.includes(compact(word)));
  });
}

export async function recoverPublicHistoryReplayLinks(store, {youtubeVodChannelId, nowMs=Date.now(), from, end}={}) {
  if (!youtubeVodChannelId) return {inferredCount:0};
  return store.withTransaction(async ()=>{
    const db=store.sqlite;
    const sessions=db.prepare(`SELECT source,record_id,local_date,start_at,end_at,ended_ms,title,category,details_json
      FROM broadcast_records`).all().map(row=>({...row,start:broadcastTimestamp(row.start_at)}));
    const replayRows=db.prepare(`SELECT video_id,title,published_on,metadata_json FROM dayline_archive_videos v
      WHERE platform='youtube' AND video_kind='youtube_full_replay' AND channel_id=?
      AND playback_status='playable' AND match_status='unmatched'
      AND NOT EXISTS (SELECT 1 FROM dayline_archive_relations r WHERE r.platform='youtube' AND r.video_id=v.video_id AND r.relation<>'upload')
      AND NOT EXISTS (SELECT 1 FROM cva_dayline_availability_state a WHERE a.video_key='youtube:'||v.video_id AND a.availability_status='withdrawn')
      AND NOT EXISTS (SELECT 1 FROM dayline_vodmatch_intervals i WHERE i.edit_platform='youtube' AND i.edit_video_id=v.video_id)`).all(youtubeVodChannelId);
    const protectedRecord=db.prepare(`SELECT 1 FROM dayline_curations WHERE broadcast_key IN (?,?)
      AND (manager_locked OR withdrawn OR curation_source='manager')`);
    const paired=db.prepare(`SELECT 1 FROM dayline_archive_relations WHERE platform='youtube' AND relation='broadcast_replay' AND local_date=?`);
    const matches=new Map();
    for (const row of replayRows) {
      const id=row.video_id;
      let meta;
      try { meta=JSON.parse(row.metadata_json); } catch { continue; }
      if (!/^[\w-]{11}$/.test(id) || meta?.videoId!==id || meta.channelId!==youtubeVodChannelId ||
          meta.platform!=='youtube' || meta.videoKind!=='youtube_full_replay' ||
          meta.playbackStatus!=='playable' || meta.matchStatus!=='unmatched' ||
          meta.managerLocked || meta.agentStandaloneLocked || meta.withdrawn || meta.matchProof ||
          meta.verifiedBroadcastDate || meta.verifiedBroadcastDates?.length || meta.broadcastKeys?.length ||
          meta.broadcastDates?.length || meta.verifiedIntervals?.length || meta.isShort ||
          /비방|합본|총집편|하이라이트|편집본|몰아보기|모음|(?:^|[\s(\[])\d+부(?=$|[\s)\]])/i.test(row.title)) continue;
      const start=broadcastTimestamp(meta.actualStartTime), seconds=meta.durationSeconds;
      if (!Number.isFinite(start) || !Number.isSafeInteger(seconds) || seconds<1200 || seconds>=86400 ||
          (meta.broadcastStartAt && broadcastTimestamp(meta.broadcastStartAt)!==start)) continue;
      const finish=start+seconds*1000, day=toKstDate(start);
      const explicit = replayTitleDates(row.title, day);
      const [titleDate] = explicit;
      const published=broadcastTimestamp(meta.publishedAt);
      if (!(published>=start && published<=nowMs) || toKstDate(published)!==row.published_on ||
          finish>nowMs || (from && day<from) || (end && day>end) || !row.published_on || day>row.published_on ||
          explicit.length > 1 || (titleDate && (titleDate > row.published_on || Math.abs(Date.parse(titleDate)-Date.parse(day)) > DAY_MS)) ||
          (meta.explicitBroadcastDate && meta.explicitBroadcastDate!==day)) continue;
      const overlaps=sessions.filter(b=>b.start<finish && b.ended_ms>start);
      if (overlaps.length!==1) continue;
      const b=overlaps[0];
      // Without a date in the title require identical opening times and allow only
      // the player's one-second duration rounding, in addition to the topic check.
      if (!titleDate && (start !== b.start || Math.abs(finish-b.ended_ms)>1000)) continue;
      if (b.source!=='collector' || b.local_date!==day || toKstDate(b.start)!==day || b.record_id!=='history_'+b.start ||
          b.ended_ms>nowMs || broadcastTimestamp(b.end_at)!==b.ended_ms || start<b.start || start-b.start>600000 ||
          Math.abs(finish-b.ended_ms)>90000 || Math.min(finish,b.ended_ms)-start<seconds*1000*0.99) continue;
      const key='record:collector:'+b.record_id;
      let history;
      try { history=JSON.parse(b.details_json); } catch { continue; }
      if (history?.historySource!=='chhez' || !/^\d{1,32}$/.test(history.historyStreamId) ||
          history.broadcastId!==key || broadcastTimestamp(history.broadcastStartAt)!==b.start ||
          history.managerLocked || history.withdrawn || protectedRecord.get(key,'record:youtube_replay:'+id) || paired.get(day) ||
          !hasHistoryTopic(row.title,b,history)) continue;
      if (await isKeyWithdrawnByHash(store.DB,[id,'youtube:'+id,'youtube_replay:'+id,'record:youtube_replay:'+id,
        b.record_id,'collector:'+b.record_id,key])) continue;
      matches.set(key,matches.has(key) ? null : {id,day,meta});
    }
    let inferredCount=0;
    for (const [key,match] of matches) {
      if (!match) continue;
      const {id,day,meta}=match;
      const proof='public_history_replay_clock';
      db.prepare(`INSERT INTO dayline_archive_relations(platform,video_id,local_date,relation,source_url,evidence)
        VALUES ('youtube',?,?,'broadcast_replay',?,?)`).run(id,day,'https://www.youtube.com/watch?v='+id,'target:'+key+' '+proof);
      db.prepare(`UPDATE dayline_archive_videos SET match_status='inferred',metadata_json=? WHERE platform='youtube' AND video_id=?`)
        .run(JSON.stringify({...meta,matchStatus:'inferred',matchProof:proof,broadcastDates:[day],broadcastKeys:[key]}),id);
      inferredCount++;
    }
    if (inferredCount) db.exec('UPDATE dayline_archive_state SET version=version+1 WHERE id=1');
    return {inferredCount};
  });
}

// Fill pre-history gaps before the earliest Chzzk/history record using unlinked dedicated
// replay-channel uploads so calendar and period views are not blank for earlier months.
// Every record without a verified player clock is explicitly marked approximate/inferred.
export async function recoverPreHistoryDedicatedReplays(store, {
  youtubeVodChannelId,
  from,
  end,
  maxExplicitLookbackDays = 370,
  nowMs = Date.now(),
  nowIso = new Date(nowMs).toISOString(),
} = {}) {
  if (!youtubeVodChannelId) return { recoveredCount: 0, recoveredDates: [], inferredUploadDateCount: 0 };
  const todayKst = toKstDate(nowMs);
  const earliestRow = await store.DB.prepare(
    `SELECT MIN(local_date) AS min_date FROM broadcast_records
     WHERE source <> 'youtube_replay'
       AND COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1`,
  ).first();
  const earliestPrimaryDate = earliestRow?.min_date ? String(earliestRow.min_date) : null;

  const { results: replayRows } = await store.DB.prepare(`
    SELECT video_id, channel_id, title, published_on, metadata_json, match_status, playback_status
    FROM dayline_archive_videos v
    WHERE platform = 'youtube'
      AND video_kind = 'youtube_full_replay'
      AND channel_id = ?
      AND playback_status = 'playable'
      AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
      AND NOT EXISTS (SELECT 1 FROM cva_dayline_availability_state a
        WHERE a.video_key = 'youtube:' || v.video_id AND a.availability_status = 'withdrawn')
      AND NOT EXISTS (SELECT 1 FROM dayline_archive_relations r
        WHERE r.platform = 'youtube' AND r.video_id = v.video_id AND r.relation = 'broadcast_replay')
      AND NOT EXISTS (SELECT 1 FROM dayline_curations c
        WHERE c.broadcast_key = 'record:youtube_replay:' || v.video_id
          AND (c.manager_locked OR c.withdrawn OR c.curation_source = 'manager'))
    ORDER BY published_on ASC, video_id ASC
  `).bind(youtubeVodChannelId).all();
  if (!replayRows?.length) return { recoveredCount: 0, recoveredDates: [], inferredUploadDateCount: 0 };

  const existingRecRes = await store.DB.prepare(
    `SELECT source, record_id, local_date FROM broadcast_records WHERE COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1`,
  ).all();
  const existingPrimaryDates = new Set(
    (existingRecRes.results || []).filter((r) => r.source !== 'youtube_replay').map((r) => String(r.local_date || '')).filter(Boolean),
  );
  const existingReplayIds = new Set(
    (existingRecRes.results || []).filter((r) => r.source === 'youtube_replay').map((r) => String(r.record_id || '')),
  );

  let recoveredCount = 0;
  let inferredUploadDateCount = 0;
  const recoveredDates = [];

  for (const row of replayRows) {
    const id = String(row.video_id || '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || existingReplayIds.has(id)) continue;
    let meta = {};
    try { meta = JSON.parse(row.metadata_json || '{}'); } catch { continue; }
    if (meta.channelId && meta.channelId !== youtubeVodChannelId) continue;
    if (meta.managerLocked || meta.agentStandaloneLocked || meta.withdrawn || meta.isShort) continue;
    if (row.match_status === 'held') continue;
    const title = String(row.title || '');
    if (isOffStreamReplayTitle(title)) continue;
    if (/(?:합본|모음집|총집편|하이라이트|몰아보기|편집본)/u.test(title)) continue;
    const dur = Number(meta.durationSeconds || 0);
    if (dur > 0 && dur < 600) continue;

    const pubOn = row.published_on ? String(row.published_on) : (meta.publishedOn ? String(meta.publishedOn) : '');
    const explicitDates = parseExplicitOfficialReplayDates(title, pubOn);
    let chosenDate = '';
    let uploadDateInferred = false;
    let evidence = '';
    if (explicitDates.length === 1) {
      const ed = explicitDates[0];
      const lagDays = pubOn ? Math.round((Date.parse(`${pubOn}T00:00:00Z`) - Date.parse(`${ed}T00:00:00Z`)) / DAY_MS) : 0;
      if (Number.isFinite(lagDays) && lagDays >= 0 && lagDays <= maxExplicitLookbackDays) {
        chosenDate = ed;
        evidence = 'explicit_official_replay_date';
      }
    }
    if (!chosenDate && explicitDates.length === 0 && pubOn && /^\d{4}-\d{2}-\d{2}$/.test(pubOn)) {
      chosenDate = pubOn;
      uploadDateInferred = true;
      evidence = 'inferred_prehistory_replay_upload_date';
    }
    if (!chosenDate || (todayKst && chosenDate > todayKst)) continue;
    if (earliestPrimaryDate && chosenDate >= earliestPrimaryDate) continue;
    if ((from && chosenDate < from) || (end && chosenDate > end)) continue;
    if (existingPrimaryDates.has(chosenDate)) continue;
    if (await isKeyWithdrawnByHash(store.DB, [id, `youtube:${id}`, `youtube_replay:${id}`, `record:youtube_replay:${id}`])) {
      continue;
    }

    const startMs = Date.parse(`${chosenDate}T00:00:00+09:00`);
    const clampedDur = dur > 0 ? Math.min(dur, 86399) : 0;
    const endMs = clampedDur > 0 ? Math.min(nowMs, startMs + clampedDur * 1000) : startMs;
    const startAt = toKstIso(startMs);
    const endAt = toKstIso(endMs);
    const url = meta.url || `https://www.youtube.com/watch?v=${id}`;
    const details = {
      broadcastId: `record:youtube_replay:${id}`,
      broadcastStartAt: null,
      recoveredFromDeletedChzzk: true,
      clockKnown: false,
      startApproximate: true,
      durationKnown: dur > 0,
      knownDurationSeconds: dur > 0 ? dur : null,
      verificationStatus: 'inferred',
      reconstructedFrom: 'youtube_replay',
      ...(uploadDateInferred ? { uploadDateInferred: true } : {}),
      links: [{ kind: 'youtube', url, title, relation: 'broadcast_replay' }],
    };

    await store.DB.prepare(`
      INSERT INTO broadcast_records
        (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
      VALUES ('youtube_replay', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, record_id) DO NOTHING
    `).bind(
      id,
      chosenDate,
      startAt,
      endAt,
      endMs,
      title,
      meta.category || '',
      JSON.stringify({ content: 'auto', type: 'auto', accent: 'auto' }),
      JSON.stringify(details),
      nowIso,
    ).run();

    await store.DB.prepare(`
      INSERT INTO dayline_archive_relations
        (platform, video_id, local_date, relation, source_url, evidence)
      VALUES ('youtube', ?, ?, 'broadcast_replay', ?, ?)
      ON CONFLICT(platform, video_id, local_date, relation) DO NOTHING
    `).bind(id, chosenDate, url, evidence).run();

    const nextStatus = uploadDateInferred ? 'inferred' : 'verified_broadcast';
    const nextMeta = {
      ...meta,
      matchStatus: nextStatus,
      matchProof: evidence,
      ...(uploadDateInferred ? { uploadDateInferred: true, inferredBroadcastDate: chosenDate } : { verifiedBroadcastDate: meta.verifiedBroadcastDate || chosenDate }),
      broadcastDates: [...new Set([...(Array.isArray(meta.broadcastDates) ? meta.broadcastDates : []), chosenDate])].sort(),
    };
    await store.DB.prepare(`
      UPDATE dayline_archive_videos
      SET match_status = ?, metadata_json = ?
      WHERE platform = 'youtube' AND video_id = ?
        AND COALESCE(json_extract(metadata_json, '$.managerLocked'), 0) <> 1
    `).bind(nextStatus, JSON.stringify(nextMeta), id).run();

    recoveredCount += 1;
    if (uploadDateInferred) inferredUploadDateCount += 1;
    recoveredDates.push(chosenDate);
  }

  if (recoveredCount > 0) {
    await store.DB.prepare(`UPDATE dayline_archive_state SET version = version + 1 WHERE id = 1`).run().catch(() => {});
  }
  return { recoveredCount, inferredUploadDateCount, recoveredDates: [...new Set(recoveredDates)].sort() };
}
