import { isKeyWithdrawnByHash } from './store.mjs';

const DAY_MS = 86_400_000;
const CHZZK_THUMB_HOST_RE = /(?:^|\.)pstatic\.net$/;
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
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2000) return '';
  try {
    const parsed = new URL(trimmed);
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
    return trimmed;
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
      if (res.status === 400 || res.status === 404 || res.status === 410) {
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

  const status = String(content.status || '').trim().toUpperCase() || 'CLOSE';
  const openDateRaw = String(content.openDate || '').trim();
  const openIso = openDateRaw ? (kstClockFromChzzkSpace(openDateRaw) || toKstIso(nowMs)) : toKstIso(nowMs);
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
    const snapLocalDate = toKstDate(nowMs) || toKstDate(openIso);
    const openDateKstDay = toKstDate(openIso) || snapLocalDate;
    const isOvernight = status === 'OPEN' && Boolean(openDateKstDay && snapLocalDate && openDateKstDay !== snapLocalDate);
    const openEpochMs = status === 'OPEN' && Number.isFinite(Date.parse(openIso)) ? Date.parse(openIso) : null;
    if (status === 'OPEN' && ccu != null) {
      const snapKey = openDateRaw || openIso.slice(0, 19).replace('T', ' ');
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
        WHERE excluded.checked_at_ms >= live_observation.checked_at_ms
      `).bind(status, liveId || null, openEpochMs, nowMs).run().catch(() => {});

      try {
        const existingDay = await store.DB.prepare(`SELECT evidence_json, had_open, overnight FROM live_observation_days WHERE date = ?`).bind(snapLocalDate).first();
        let ev = {};
        try { ev = existingDay?.evidence_json ? JSON.parse(existingDay.evidence_json) : {}; } catch { ev = {}; }
        const liveIds = new Set(Array.isArray(ev.liveIds) ? ev.liveIds : []);
        if (status === 'OPEN' && liveId) liveIds.add(liveId);
        const prevLast = Number(ev.lastCheckedAtMs || 0);
        const nextGap = prevLast > 0 && nowMs > prevLast ? Math.max(Number(ev.maxGapMs || 0), nowMs - prevLast) : Number(ev.maxGapMs || 0);
        const nextEv = {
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
        `).bind(snapLocalDate, JSON.stringify(nextEv), nowMs, Number(status === 'OPEN' || existingDay?.had_open > 0), Number(nextEv.overnight)).run();
      } catch {}
    }
  }

  return {
    status,
    liveId,
    openDate: openDateRaw || null,
    openDateKst: openIso,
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
  fetchFn = fetch,
} = {}) {
  if (!/^[0-9a-f]{32}$/i.test(String(channelId || ''))) {
    throw new Error(`INVALID_CHZZK_CHANNEL_ID:${channelId}`);
  }

  const cutoffMs = nowMs - 366 * DAY_MS;
  const cutoffDateKst = toKstDate(cutoffMs);
  const nowIso = new Date(nowMs).toISOString();

  // Check existing known VODs and broadcast_records so incremental mode detects deleted rows cleanly.
  const { results: existingVideos } = await store.DB.prepare(
    `SELECT video_id FROM dayline_archive_videos WHERE platform = 'chzzk'`
  ).all();
  const knownVideoNos = new Set((existingVideos || []).map((r) => String(r.video_id)));

  const { results: existingRecs } = await store.DB.prepare(
    `SELECT source, record_id, start_at FROM broadcast_records`
  ).all();
  const existingRecordIds = new Set((existingRecs || []).map((r) => String(r.record_id)));
  const existingRecordStartMs = new Set(
    (existingRecs || []).map((r) => Date.parse(r.start_at)).filter(Number.isFinite),
  );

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
  const pageSize = fullBackfill ? 50 : 30;
  let page = 0;
  let totalPages = 1;
  let totalCount = 0;
  let listPagesFetched = 0;

  while (page < totalPages) {
    const body = await fetchJsonWithRetry(listUrl(page, pageSize), fetchFn);
    listPagesFetched += 1;
    const content = body?.content;
    if (!content || !Array.isArray(content.data)) break;
    totalPages = Math.max(1, Number(content.totalPages || 1));
    totalCount = Number(content.totalCount || totalCount || 0);
    const rows = content.data;
    if (!rows.length) break;

    let sawKnown = false;
    let oldestPublishOnPage = Infinity;
    for (const row of rows) {
      const vno = String(row?.videoNo || '').trim();
      if (!/^[1-9]\d{0,19}$/.test(vno)) continue;
      v1Rows.push(row);
      if (knownVideoNos.has(vno) && existingRecordIds.has(vno)) sawKnown = true;
      const pubKst = kstClockFromChzzkSpace(row?.publishDate);
      const pubMs = pubKst ? Date.parse(pubKst) : NaN;
      if (Number.isFinite(pubMs) && pubMs < oldestPublishOnPage) {
        oldestPublishOnPage = pubMs;
      }
    }

    if (!fullBackfill && sawKnown) {
      break;
    }
    if (!fullBackfill && listPagesFetched >= 2) {
      break;
    }
    if (Number.isFinite(oldestPublishOnPage) && oldestPublishOnPage < (cutoffMs - 14 * DAY_MS)) {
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
    const needed = fullBackfill || !knownVideoNos.has(vno) || !existingRecordIds.has(vno) || pubMs >= recentCutoffMs;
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

  const detailByNo = new Map();
  for (let i = 0; i < needDetailNos.length; i += 3) {
    const batch = needDetailNos.slice(i, i + 3);
    const settled = await Promise.all(
      batch.map(async (vno) => {
        const res = await fetchJsonWithRetry(`https://api.chzzk.naver.com/service/v2/videos/${vno}`, fetchFn);
        return { vno, res };
      }),
    );
    for (const { vno, res } of settled) {
      detailByNo.set(vno, res);
    }
    if (i + 3 < needDetailNos.length) await sleep(60);
  }

  let liveDetail = null;
  try {
    const ld = await fetchJsonWithRetry(`https://api.chzzk.naver.com/service/v2/channels/${channelId}/live-detail`, fetchFn, { retries: 1 });
    if (ld?.content && ld.content.channel?.channelId === channelId) {
      const liveStatus = String(ld.content.status || '').trim();
      const openDateRaw = String(ld.content.openDate || '').trim();
      const ccu = Number.isFinite(Number(ld.content.concurrentUserCount)) ? Math.max(0, Math.round(Number(ld.content.concurrentUserCount))) : null;
      const acc = Number.isFinite(Number(ld.content.accumulateCount)) ? Math.max(0, Math.round(Number(ld.content.accumulateCount))) : null;
      const liveTitle = String(ld.content.liveTitle || '').trim();
      const liveCategory = String(ld.content.liveCategoryValue || ld.content.liveCategory || '').trim();
      const categoryType = String(ld.content.categoryType || '').trim();
      liveDetail = {
        liveId: ld.content.liveId || null,
        status: liveStatus || null,
        liveTitle,
        openDate: openDateRaw || null,
        concurrentUserCount: ccu,
        liveCategory: liveCategory || '',
      };
      if (liveStatus.toUpperCase() === 'OPEN' && ccu != null) {
        const openIso = kstClockFromChzzkSpace(openDateRaw) || toKstIso(nowMs);
        const snapLocalDate = toKstDate(openIso) || toKstDate(nowMs);
        const snapKey = openDateRaw || openIso.slice(0, 19).replace('T', ' ');
        await store.DB.prepare(`
          INSERT INTO cva_dayline_live_snapshots
            (channel_id, open_date_kst, observed_ms, local_date, concurrent_viewers, accumulate_count, live_title, live_category, category_type)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(channel_id, open_date_kst, observed_ms) DO UPDATE SET
            concurrent_viewers = excluded.concurrent_viewers,
            accumulate_count = COALESCE(excluded.accumulate_count, cva_dayline_live_snapshots.accumulate_count),
            live_title = excluded.live_title,
            live_category = excluded.live_category,
            category_type = excluded.category_type
        `).bind(
          channelId,
          snapKey,
          nowMs,
          snapLocalDate,
          ccu,
          acc,
          liveTitle,
          liveCategory,
          categoryType,
        ).run().catch(() => {});
      }
    }
  } catch {
    liveDetail = null;
  }

  // Filter & normalize in-window VODs.
  const inWindowVods = [];
  let outOfWindowCount = 0;
  let chzzkVideosUpserted = 0;

  for (const [vno, v1] of v1ByNo.entries()) {
    if (withdrawnSet.has(`chzzk:${vno}`) || await isKeyWithdrawnByHash(store.DB, [`chzzk:${vno}`, vno, `record:chzzk_vod:${vno}`, `chzzk_vod:${vno}`])) {
      skippedWithdrawn += 1;
      continue;
    }
    const v2Wrap = detailByNo.get(vno);
    const v2 = v2Wrap?.content || null;
    if (!v2) {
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
    const category = String(v2.videoCategoryValue || v1.videoCategoryValue || '').trim();
    const thumbnailUrl = sanitizeChzzkThumbnailUrl(v2.thumbnailImageUrl || v1.thumbnailImageUrl || '');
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
        videoKind: 'chzzk_vod',
        playbackStatus,
        matchStatus: 'unmatched',
        searchText: [title, category].filter(Boolean).join('\n'),
        searchFields: ['videoId', 'title'],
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
      liveOpenKst,
      startMs,
      broadcastDate,
      publishKst: resolvedPublishKst,
      publishedOn,
      durationSeconds,
      thumbnailUrl,
      readCount,
      playbackStatus,
    });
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
    allowExistingTitleFallback = false,
    isMultiDaySession = false,
  }) => {
    let collectorPreVod = null;
    const startEpoch = Date.parse(startKst);
    if (Number.isFinite(startEpoch)) {
      const { results: collectorRows } = await store.DB.prepare(
        `SELECT record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json
         FROM broadcast_records WHERE source = 'collector'`,
      ).all().catch(() => ({ results: [] }));
      collectorPreVod = (collectorRows || []).find((cr) => {
        const cs = Date.parse(cr.start_at);
        const ce = Date.parse(cr.end_at || cr.start_at);
        if (!Number.isFinite(cs)) return false;
        if (Math.abs(cs - startEpoch) <= 1_800_000) return true;
        return Number.isFinite(ce) && cs <= endMsCandidate + 1_800_000 && ce >= startEpoch - 1_800_000;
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
        `).bind(channelId, startEpoch - 900_000, effectiveEndMs + 900_000).all().catch(() => ({ results: [] }))
      : { results: [] };
    const snapRows = snapRowsRes?.results || [];
    const impRowsRes = await store.DB.prepare(`
      SELECT peak_viewers, avg_viewers, changes_json, tags_json, start_at, end_at
      FROM cva_dayline_imported_live_stats
      WHERE channel_id = ? AND local_date = ?
    `).bind(channelId, localDate).all().catch(() => ({ results: [] }));
    const impRows = (impRowsRes?.results || []).filter((ir) => {
      if (!ir.start_at || !Number.isFinite(startEpoch)) return true;
      const is = Date.parse(ir.start_at);
      const ie = Date.parse(ir.end_at || ir.start_at);
      return Number.isFinite(is) && is <= effectiveEndMs + 3_600_000 && (!Number.isFinite(ie) || ie >= startEpoch - 3_600_000);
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
        const oldCur = await store.DB.prepare(`SELECT * FROM dayline_curations WHERE broadcast_key = ?`).bind(oldKey).first().catch(() => null);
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
          ).run().catch(() => {});
          await store.DB.prepare(`DELETE FROM dayline_curations WHERE broadcast_key = ?`).bind(oldKey).run().catch(() => {});
        }
        await store.DB.prepare(`
          UPDATE OR IGNORE dayline_activity_memberships SET broadcast_key = ? WHERE broadcast_key = ?
        `).bind(newKey, oldKey).run().catch(() => {});
        await store.DB.prepare(`DELETE FROM dayline_activity_memberships WHERE broadcast_key = ?`).bind(oldKey).run().catch(() => {});
        await store.DB.prepare(`UPDATE dayline_vodmatch_intervals SET broadcast_id = ? WHERE broadcast_id = ?`).bind(newKey, oldKey).run().catch(() => {});
        const { results: matchedVidRows } = await store.DB.prepare(
          `SELECT platform, video_id, metadata_json FROM dayline_archive_videos WHERE metadata_json LIKE ?`,
        ).bind(`%${oldKey}%`).all().catch(() => ({ results: [] }));
        for (const mv of matchedVidRows || []) {
          try {
            const parsed = JSON.parse(mv.metadata_json || '{}');
            if (Array.isArray(parsed.matchedBroadcastKeys) && parsed.matchedBroadcastKeys.includes(oldKey)) {
              parsed.matchedBroadcastKeys = [...new Set(parsed.matchedBroadcastKeys.map((k) => (k === oldKey ? newKey : k)))];
              await store.DB.prepare(
                `UPDATE dayline_archive_videos SET metadata_json = ? WHERE platform = ? AND video_id = ?`,
              ).bind(JSON.stringify(parsed), mv.platform, mv.video_id).run().catch(() => {});
            }
          } catch {}
        }
      }
      await store.DB.prepare(`DELETE FROM broadcast_records WHERE source = 'collector' AND record_id = ?`).bind(collectorPreVod.record_id).run().catch(() => {});
    };

    if (isManagerLocked && prevRec) {
      const lockedDetails = {
        ...prevDetails,
        ...(mergedPeak ? { peakViewers: mergedPeak } : {}),
        ...(mergedAvg ? { averageViewers: mergedAvg } : {}),
        ...(allTags.size ? { tags: [...allTags].slice(0, 25) } : {}),
        ...(Object.keys(nextMetrics).length ? { metrics: nextMetrics } : {}),
        managerLocked: true,
      };
      await store.DB.prepare(
        `UPDATE broadcast_records SET details_json = ?, updated_at = ? WHERE source = 'chzzk_vod' AND record_id = ?`,
      ).bind(JSON.stringify(lockedDetails), nowIso, targetRecordId).run();
      await cleanupSupersededCollector();
      broadcastRecordsUpserted += 1;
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
    await cleanupSupersededCollector();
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
        videoKind: 'chzzk_vod',
        playbackStatus: vod.playbackStatus,
        matchStatus: 'verified_broadcast',
        searchText: [vod.title, vod.category].filter(Boolean).join('\n'),
        searchFields: ['videoId', 'title'],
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
    v1Candidates: v1ByNo.size,
    detailFetched: needDetailNos.length,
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

export async function recoverDeletedChzzkBroadcastsFromOfficialReplays(store, {
  nowMs = Date.now(),
  nowIso = new Date(nowMs).toISOString(),
} = {}) {
  const todayKst = toKstDate(nowMs);
  const { results: replayRows } = await store.DB.prepare(`
    SELECT video_id, title, published_on, metadata_json, match_status
    FROM dayline_archive_videos
    WHERE platform = 'youtube'
      AND video_kind = 'youtube_full_replay'
      AND COALESCE(playback_status, '') <> 'withdrawn'
      AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
    ORDER BY published_on DESC, video_id DESC
  `).all();
  if (!replayRows?.length) return { recoveredCount: 0, recoveredDates: [] };

  const { results: recRows } = await store.DB.prepare(`
    SELECT local_date, start_at, end_at FROM broadcast_records WHERE ended_ms <= ?
  `).bind(nowMs).all();
  const coveredDates = new Set();
  const chzzkVodDateSet = new Set();
  for (const r of recRows || []) {
    if (r.local_date) {
      coveredDates.add(String(r.local_date));
      chzzkVodDateSet.add(String(r.local_date));
    }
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
    const dur = Number(meta.durationSeconds || 0);
    if (dur > 0 && dur < 1200) continue;

    const explicitDates = parseExplicitOfficialReplayDates(row.title, pubOn);
    const isOffStream = isOffStreamTitle(row.title);
    const actualDate = meta.actualStartTime ? toKstDate(meta.actualStartTime) : '';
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
    if (!candidateDates.length) continue;

    for (const explicitDate of candidateDates) {
      if (!isOffStream && coveredDates.has(explicitDate)) continue;
      const slotKey = isOffStream ? `offstream:${row.video_id}:${explicitDate}` : `date:${explicitDate}`;
      const prev = bestByKey.get(slotKey);
      if (!prev || dur > prev.durationSeconds) {
        bestByKey.set(slotKey, { row, meta, explicitDate, allExplicitDates: candidateDates, durationSeconds: dur, isOffStream });
      }
    }
  }

  let recoveredCount = 0;
  const recoveredDates = [];
  const touchedReplayMeta = new Map();
  for (const { row, meta, explicitDate, allExplicitDates, durationSeconds, isOffStream } of bestByKey.values()) {
    const startMs = (() => {
      const actualMs = meta.actualStartTime ? Date.parse(meta.actualStartTime) : NaN;
      if (Number.isFinite(actualMs) && toKstDate(actualMs) === explicitDate) return actualMs;
      return Date.parse(`${explicitDate}T18:00:00+09:00`);
    })();
    const dur = Math.max(3600, durationSeconds || 3600);
    const endMs = Math.min(nowMs, startMs + dur * 1000);
    const startAt = toKstIso(startMs);
    const endAt = toKstIso(endMs);
    const url = meta.url || `https://www.youtube.com/watch?v=${row.video_id}`;
    const isPrimaryRecoveredDate = explicitDate === allExplicitDates[0];
    const recId = isPrimaryRecoveredDate ? row.video_id : `${row.video_id}_${explicitDate.replaceAll('-', '')}`;
    const details = {
      broadcastId: `record:youtube_replay:${recId}`,
      broadcastStartAt: startAt,
      recoveredFromDeletedChzzk: !isOffStream,
      standaloneOffStream: isOffStream,
      links: [{ kind: 'youtube', url, title: row.title }],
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

    for (const relDate of allExplicitDates) {
      await store.DB.prepare(`
        INSERT INTO dayline_archive_relations
          (platform, video_id, local_date, relation, source_url, evidence)
        VALUES ('youtube', ?, ?, 'broadcast_replay', ?, 'explicit_official_replay_date')
        ON CONFLICT(platform, video_id, local_date, relation) DO NOTHING
      `).bind(row.video_id, relDate, url).run();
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
