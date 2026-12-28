import { chapterContextOrigin } from './vodmatch-candidates.mjs';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSharedEngine } from './deps.mjs';
import { hashWithdrawnKey, isKeyWithdrawnByHash, resolveWorkspacePaths } from './store.mjs';
import { extractTitleDateCandidates, fitsContinuationDate, isCompilationEditTitle, isOffStreamReplayTitle, isStandaloneMusicOrOffstream, lastBroadcastDay, pairReplayToBroadcast, publishedBeforeStart, recordingEnd, recordingSession, replayDescriptionHeading, replayExceedsSource } from './vodmatch-vtt.mjs';

export function isLowInformationBroadcastTitle(title = '', streamerName = '') {
  const s = String(title || '').normalize('NFKC').trim();
  if (!s) return true;
  if (/^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|ㅎㅇ|하이|안녕(?:하세요|하세기|하세욤)?|안뇽|방제\s*미정|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/iu.test(s)) {
    return true;
  }
  const cleanName = String(streamerName || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  if (cleanName && s.replace(/\s+/g, '').toLowerCase() === cleanName) {
    return true;
  }
  const coreChars = s.match(/[\uAC00-\uD7A3\u3131-\u318E\u3040-\u30FF\u4E00-\u9FFFA-Za-z0-9]/g) || [];
  return coreChars.length < 2;
}

export function deriveQuantitativeWhatHappened({
  rawTitle = '',
  displayTitle = '',
  changes = [],
  categories = [],
  linkedEdits = [],
  activityTitles = [],
  durationSeconds = 0,
} = {}) {
  const parts = [];
  const normCmp = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const seenSeg = new Set();
  const flowLabels = [];
  for (const ch of Array.isArray(changes) ? changes : []) {
    const lbl = readableCategoryLabel(ch?.category || '');
    if (lbl && !seenSeg.has(lbl)) {
      seenSeg.add(lbl);
      flowLabels.push(lbl);
    }
  }
  if (flowLabels.length < 2) {
    for (const c of Array.isArray(categories) ? categories : []) {
      const lbl = readableCategoryLabel(c);
      if (lbl && !seenSeg.has(lbl)) {
        seenSeg.add(lbl);
        flowLabels.push(lbl);
      }
    }
  }
  if (flowLabels.length >= 2) {
    parts.push(`진행 흐름: ${flowLabels.slice(0, 4).join(' → ')}`);
  } else if (flowLabels.length === 1 && !normCmp(displayTitle || rawTitle).includes(normCmp(flowLabels[0]))) {
    parts.push(`${flowLabels[0]} 방송`);
  }
  const durSec = Number(durationSeconds || 0);
  if (parts.length === 0 && Number.isFinite(durSec) && durSec >= 1800) {
    const h = Math.floor(durSec / 3600);
    const m = Math.floor((durSec % 3600) / 60);
    const durLabel = h > 0 ? (m > 0 ? `${h}시간 ${m}분` : `${h}시간`) : `${m}분`;
    parts.push(`${durLabel} 방송`);
  }
  const validEdits = (Array.isArray(linkedEdits) ? linkedEdits : []).filter((e) => e?.title && !isLowInformationBroadcastTitle(e.title));
  if (validEdits.length > 0) {
    const topEdit = [...validEdits].sort((a, b) => Number(b.metrics?.views?.value || 0) - Number(a.metrics?.views?.value || 0))[0];
    const cleanEdit = String(topEdit.title || '').replace(/^【[^】]+】\s*[-–—]?\s*/, '').trim().slice(0, 52);
    if (cleanEdit && normCmp(cleanEdit) !== normCmp(displayTitle)) {
      parts.push(`연결 하이라이트: 「${cleanEdit}」${validEdits.length > 1 ? ` 외 ${validEdits.length - 1}편` : ''}`);
    }
  }
  const actClean = (Array.isArray(activityTitles) ? activityTitles : [])
    .map((t) => String(t || '').trim())
    .filter((t) => t && !normCmp(displayTitle).includes(normCmp(t)) && !normCmp(rawTitle).includes(normCmp(t)));
  if (actClean.length > 0 && parts.length < 2) {
    parts.push(`${actClean.slice(0, 2).join(' · ')} 참여 회차`);
  }
  return parts.join(' · ').slice(0, 140).trim();
}

function readableCategoryLabel(cat = '') {
  const raw = String(cat || '').trim();
  if (!raw || /^(?:unknown|미분류)$/i.test(raw)) return '';
  if (/^(?:talk|just\s*chatting)$/i.test(raw)) return '저챗 · 소통';
  if (/^(?:종합\s*게임)$/i.test(raw)) return '종합 게임';
  return raw;
}

export function deriveReadableBroadcastDisplayTitle({
  rawTitle = '',
  changes = [],
  categories = [],
  rawCategory = '',
  linkedReplayTitles = [],
  linkedEditTitles = [],
  streamerName = '',
} = {}) {
  const cleanTitle = String(rawTitle || '').trim();
  if (cleanTitle && !isLowInformationBroadcastTitle(cleanTitle, streamerName)) return cleanTitle;
  for (const ch of (Array.isArray(changes) ? changes : [])) {
    const t = String(ch?.title || '').trim();
    if (t && !isLowInformationBroadcastTitle(t, streamerName)) return t.slice(0, 120);
  }
  for (const et of (Array.isArray(linkedEditTitles) ? linkedEditTitles : [])) {
    const t = String(et || '').replace(/^【[^】]+】\s*[-–—]?\s*/, '').trim();
    if (t && !isLowInformationBroadcastTitle(t, streamerName)) return t.slice(0, 120);
  }
  for (const rt of (Array.isArray(linkedReplayTitles) ? linkedReplayTitles : [])) {
    const t = String(rt || '').trim();
    if (t && !isLowInformationBroadcastTitle(t, streamerName)) return t.slice(0, 120);
  }
  const catLabels = [];
  for (const c of [...(Array.isArray(categories) ? categories : []), rawCategory]) {
    const label = readableCategoryLabel(c);
    if (label && !catLabels.includes(label)) catLabels.push(label);
  }
  if (catLabels.length > 0) {
    return catLabels.slice(0, 3).join(' · ').slice(0, 120);
  }
  return '';
}

const DAY_MS = 86_400_000;
const THIRTY_DAYS_MS = 30 * DAY_MS;

function toKstDate(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function isValidKstCalendarDate(year, month, day, maxYear = new Date().getUTCFullYear() + 1) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2018 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function fmtDateIso(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function extractYoutubeBroadcastClues(video = {}, sources = editSourceList(video.description)) {
  const title = String(video?.title || '');
  const desc = String(video?.description || '');
  let officialSourceLinkVodId = String(video?.officialSourceLinkVodId || '').trim();
  if (!officialSourceLinkVodId && sources && !sources.invalid && !sources.youtube.size && sources.ids.size === 1) {
    const [id] = sources.ids;
    if (sources.listed.has(id)) officialSourceLinkVodId = id;
  }

  const broadcastStartAt = video?.broadcastStartAt || video?.actualStartTime || null;
  const pubOn = /^\d{4}-\d{2}-\d{2}$/.test(String(video?.publishedOn || ''))
    ? String(video.publishedOn)
    : toKstDate(video?.publishedAt || '');
  const pubMs = pubOn ? Date.parse(`${pubOn}T00:00:00Z`) : NaN;
  const pubYear = pubOn ? Number(pubOn.slice(0, 4)) : new Date().getUTCFullYear();
  const pubMonth = pubOn ? Number(pubOn.slice(5, 7)) : (new Date().getUTCMonth() + 1);

  const withinCausalWindow = (isoDate, maxDays = Infinity) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || '')) || !Number.isFinite(pubMs)) return false;
    const candMs = Date.parse(`${isoDate}T00:00:00Z`);
    if (!Number.isFinite(candMs)) return false;
    const diffDays = Math.round((pubMs - candMs) / DAY_MS);
    return diffDays >= 0 && diffDays <= maxDays;
  };

  const explicitDateSet = new Set(
    Array.isArray(video?.explicitDates)
      ? video.explicitDates.filter((d) => withinCausalWindow(d))
      : [],
  );

  const acceptCandidateDate = (y, m, d, maxDays = Infinity) => {
    if (!isValidKstCalendarDate(y, m, d)) return;
    const iso = fmtDateIso(y, m, d);
    if (!withinCausalWindow(iso, maxDays)) return;
    explicitDateSet.add(iso);
  };

  // Strip semver strings like v1.2.3 and week labels like 12월 3주차 before date scanning.
  // Only a full replay may add a date from an explicitly labelled description line.
  if (title) {
    const cleaned = title
      .normalize('NFKC')
      .replace(/^\[(20\d{2})\.[ \t]+(\d{1,2})\.[ \t]+(\d{1,2})(?=[ \t]*(?:\d+편)?\])/,
        (match, y, m, d) => video.videoKind === 'youtube_full_replay' ? '[' + y + '.' + m + '.' + d : match)
      .replace(/\bv\d+\.\d+(?:\.\d+)*\b/gi, (m) => ' '.repeat(m.length))
      .replace(/(?:패치|버전|ver\.?)\s*\d+\.\d+(?:\.\d+)*/gi, (m) => ' '.repeat(m.length))
      .replace(/\d{1,2}\s*월\s*\d\s*주차/g, (m) => ' '.repeat(m.length));

    // 1. Explicit full 4-digit year dates: 2026.05.29, 2026-05-29, 2026/05/29, or MM/DD/YYYY
    for (const m of cleaned.matchAll(/(?<![\d./-])(20\d{2})([.\-/])(\d{1,2})\2(\d{1,2})(?![\d./-])/g)) {
      const year = Number(m[1]);
      acceptCandidateDate(year, Number(m[3]), Number(m[4]));
    }
    for (const m of cleaned.matchAll(/(?<![\d./-])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d{2})(?![\d./-])/g)) {
      acceptCandidateDate(Number(m[3]), Number(m[1]), Number(m[2]));
    }
    // 2. Bracketed or full-replay 2-digit year dates with dot/hyphen: 【26.05.29】, [26-05-29]; loose unbracketed YY.MM.DD stay as candidateClues for host LLM.
    const isFullReplay = video?.videoKind === 'youtube_full_replay';
    const candidateClues = [];
    for (const m of cleaned.matchAll(/(?<![\d./-])([2-9]\d)([.\-])(\d{1,2})\2(\d{1,2})(?![\d./-])/g)) {
      const year = 2000 + Number(m[1]);
      const iso = fmtDateIso(year, Number(m[3]), Number(m[4]));
      const beforeChar = m.index > 0 ? cleaned[m.index - 1] : '';
      const afterChar = cleaned[m.index + m[0].length] || '';
      const bracketed = /[【\[(\s]/.test(beforeChar || ' ') && (/[】\])]/.test(afterChar) || /^[\s]*[\[【]?/.test(cleaned.slice(0, m.index)) && /[【\[]$/.test(cleaned.slice(0, m.index).trimEnd().slice(-1)));
      if ((isFullReplay || bracketed) && isValidKstCalendarDate(year, Number(m[3]), Number(m[4]))) {
        acceptCandidateDate(year, Number(m[3]), Number(m[4]));
      } else if (withinCausalWindow(iso)) {
        candidateClues.push(iso);
      }
    }
    // 3. Korean full year-month-day: 2026년 5월 29일
    for (const m of cleaned.matchAll(/(20\d{2})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) {
      acceptCandidateDate(Number(m[1]), Number(m[2]), Number(m[3]));
    }
    // A full replay channel may date the first line instead of its title.
    // Never apply a second, conflicting date or an incidental date in the body.
    if (isFullReplay && !explicitDateSet.size) {
      const description = desc.normalize('NFKC').trim();
      const labelled = replayDateLabels(description);
      const first = description.split(/\r?\n/, 1)[0].trim();
      let header = first.match(/^\[(?:20)?(\d{2})([./-])(\d{1,2})\2(\d{1,2})\]$/);
      // Some series put the episode's bracketed title next to the broadcast
      // date in the first line. A general dated announcement is insufficient.
      const episode = first.match(/^20(\d{2})(\.)(\d{2})\2(\d{2})[ \t]+(.{3,80})$/);
      if (episode && !/\n\s*\[?(?:20)?\d\d[./-]\s*\d{1,2}[./-]\s*\d{1,2}/.test(description)) {
        const topic = episode[5].replace(/\s+\d+화$/u, '').trim();
        const numbered = episode[5].match(/\s+(\d+)화$/u);
        const titleNumber = cleaned.match(/(?:\]|\s)\s*(\d+)화/u);
        if ((!numbered || !titleNumber || numbered[1] === titleNumber[1]) &&
            topic.length >= 3 && /\p{L}/u.test(topic) &&
            (cleaned.includes('[' + topic + ']') || cleaned.includes('[' + episode[5] + ']')) &&
            !/(?:협찬|광고|이벤트|예정|출시|공지|업데이트)/u.test(topic)) header = episode.slice(0, 5);
      }
      const date = labelled.length === 1 ? labelled[0] : !labelled.length ? header : null;
      if (date && (!header || date.slice(1).join('') === header.slice(1).join('')) &&
          !/(?:합본|모음집|총집편|하이라이트)/u.test(title) &&
          !(header && /^\[[\d./-]+\]\s*\n\s*\[[\d./-]+\]/.test(description))) {
        acceptCandidateDate(2000 + Number(date[1]), Number(date[3]), Number(date[4]), header ? 90 : Infinity);
      }
    }
    return {
      ...(officialSourceLinkVodId ? { officialSourceLinkVodId } : {}),
      ...(broadcastStartAt ? { broadcastStartAt } : {}),
      explicitDates: [...explicitDateSet].sort(),
      ...(candidateClues.length ? { candidateClues: [...new Set(candidateClues)].sort() } : {}),
    };
  }

  return {
    ...(officialSourceLinkVodId ? { officialSourceLinkVodId } : {}),
    ...(broadcastStartAt ? { broadcastStartAt } : {}),
    explicitDates: [...explicitDateSet].sort(),
  };
}

export async function recordVideoAvailabilityProbe(store, videoKey, probeResult, nowMs = Date.now(), options = {}) {
  const { advanceVideoAvailabilityState } = (await loadSharedEngine(options.rootDir)).collectorProvider;
  const row = await store.DB.prepare('SELECT * FROM cva_dayline_availability_state WHERE video_key = ?')
    .bind(videoKey)
    .first();
  const priorState = row ? {
    playbackStatus: row.availability_status,
    withdrawn: row.availability_status === 'withdrawn',
    strikeCount: row.consecutive_failures,
  } : { playbackStatus: 'playable', withdrawn: false, strikeCount: 0 };

  const normalizedProbe = {
    status: probeResult?.status || (probeResult?.ok ? 'playable' : 'missing_or_private'),
    restored: Boolean(probeResult?.restored || probeResult?.explicitRestore),
    reason: probeResult?.reason || probeResult?.failureCode || '',
  };
  const next = advanceVideoAvailabilityState(priorState, normalizedProbe, nowMs);
  await store.DB.prepare(`
    INSERT INTO cva_dayline_availability_state
      (video_key, availability_status, consecutive_failures, last_checked_ms, last_failure_code, withdrawn_at_ms, restored_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(video_key) DO UPDATE SET
      availability_status = excluded.availability_status,
      consecutive_failures = excluded.consecutive_failures,
      last_checked_ms = excluded.last_checked_ms,
      last_failure_code = excluded.last_failure_code,
      withdrawn_at_ms = excluded.withdrawn_at_ms,
      restored_at_ms = excluded.restored_at_ms
  `).bind(
    videoKey,
    next.playbackStatus,
    next.strikeCount || 0,
    nowMs,
    next.reason || null,
    next.withdrawn ? (row?.withdrawn_at_ms || nowMs) : row?.withdrawn_at_ms || null,
    (!next.withdrawn && priorState.withdrawn) ? nowMs : row?.restored_at_ms || null,
  ).run();

  const [platform, videoId] = String(videoKey || '').split(':');
  if (platform && videoId) {
    const existing = await store.DB.prepare(
      'SELECT playback_status, metadata_json FROM dayline_archive_videos WHERE platform = ? AND video_id = ?'
    ).bind(platform, videoId).first();
    if (existing) {
      let meta = {};
      try { meta = JSON.parse(existing.metadata_json || '{}'); } catch { meta = {}; }
      if (next.withdrawn || next.playbackStatus === 'withdrawn') {
        meta.withdrawn = true;
        meta.playbackStatus = 'withdrawn';
        await store.DB.prepare(
          `UPDATE dayline_archive_videos SET playback_status = 'withdrawn', metadata_json = ? WHERE platform = ? AND video_id = ?`
        ).bind(JSON.stringify(meta), platform, videoId).run();
      } else if (!next.withdrawn && priorState.withdrawn && normalizedProbe.restored) {
        delete meta.withdrawn;
        meta.playbackStatus = 'playable';
        await store.DB.prepare(
          `UPDATE dayline_archive_videos SET playback_status = 'playable', metadata_json = ? WHERE platform = ? AND video_id = ?`
        ).bind(JSON.stringify(meta), platform, videoId).run();
      }
    }
  }
  return next;
}

export async function expireStaleYoutubeObservations(store, nowMs = Date.now(), { ttlDays = 30 } = {}) {
  const cutoffIso = new Date(nowMs - ttlDays * 86_400_000).toISOString();
  const res = await store.DB.prepare(
    `DELETE FROM dayline_video_observations WHERE platform = 'youtube' AND (source_id LIKE 'yt_api:%' OR source_id = 'youtube_api') AND observed_at < ?`
  ).bind(cutoffIso).run();
  return { deletedCount: Number(res?.meta?.changes || 0), cutoffIso };
}

export async function upsertVideoSafely(store, videoInput, nowArg = Date.now()) {
  const nowMs = typeof nowArg === 'object' && nowArg !== null
    ? Number(nowArg.nowMs ?? Date.now())
    : Number(nowArg || Date.now());
  const platform = String(videoInput.platform || 'youtube');
  const videoId = String(videoInput.videoId || '');
  if (!videoId) throw new Error('VIDEO_ID_REQUIRED');
  const videoKey = `${platform}:${videoId}`;

  // Respect existing withdrawn tombstone unless explicitRestore is passed.
  const availRow = await store.DB.prepare(
    'SELECT availability_status FROM cva_dayline_availability_state WHERE video_key = ?'
  ).bind(videoKey).first();
  const videoRow = await store.DB.prepare(
    'SELECT channel_id, title, published_on, playback_status, metadata_json, match_status, search_text FROM dayline_archive_videos WHERE platform = ? AND video_id = ?'
  ).bind(platform, videoId).first();
  const isAlreadyWithdrawn = availRow?.availability_status === 'withdrawn'
    || videoRow?.playback_status === 'withdrawn'
    || await isKeyWithdrawnByHash(store.DB, [videoKey, videoId]);
  if (isAlreadyWithdrawn && !videoInput.explicitRestore) {
    return { videoKey, skipped: true, reason: 'withdrawn_preserved' };
  }

  let existingMeta = {};
  try { existingMeta = JSON.parse(videoRow?.metadata_json || '{}'); } catch { existingMeta = {}; }
  if (existingMeta.managerLocked && !videoInput.explicitManagerOverride) {
    return { videoKey, skipped: true, reason: 'manager_locked_preserved' };
  }

  // The listing can refresh views without replacing verified metadata, replay clocks or links.
  if (videoInput.observationOnly) {
    const existingChId = String(existingMeta.channelId || videoRow?.channel_id || '').trim();
    const inputChId = String(videoInput.channelId || '').trim();
    if (platform !== 'youtube' || !videoRow || existingMeta.withdrawn ||
        (existingChId && inputChId && existingChId !== inputChId)) {
      return { videoKey, skipped: true, reason: 'missing_observation_target' };
    }
    if (videoInput.metrics) {
      await saveYoutubeMetrics(
        store,
        videoInput,
        videoId,
        String(videoInput.metrics?.observedAt || videoInput.observedAt || new Date(nowMs).toISOString()),
      );
    }
    if (videoInput.statsCheckedAt) {
      const nextMeta = { ...existingMeta, statsCheckedAt: String(videoInput.statsCheckedAt) };
      if (videoInput.metrics?.zeroConfirmed === true && Number(videoInput.metrics?.viewCount) === 0) {
        nextMeta.statsZeroConfirmed = true;
      }
      await store.DB.prepare(
        `UPDATE dayline_archive_videos SET metadata_json = ? WHERE platform = ? AND video_id = ?`,
      ).bind(JSON.stringify(nextMeta), platform, videoId).run();
    }
    return { videoKey, skipped: false };
  }

  const isApproxOnly = Boolean(videoInput.isApproximate === true || videoInput.publishedAtApproximate === true || (videoInput.watchEnrichPending === true && !String(videoInput.publishedAt || '').trim()));
  const existingPubAt = String(existingMeta.publishedAt || '').trim();
  const existingPubOn = String(videoRow?.published_on || existingMeta.publishedOn || '').trim();
  const incomingPubAt = isApproxOnly ? '' : String(videoInput.publishedAt || '').trim();
  const incomingIsMidnight = /T00:00:00(?:\.000)?Z$/.test(incomingPubAt);
  const existingIsNonMidnight = Boolean(existingPubAt) && !/T00:00:00(?:\.000)?Z$/.test(existingPubAt);
  const publishedAt = (incomingPubAt && !(incomingIsMidnight && existingIsNonMidnight))
    ? incomingPubAt
    : (existingPubAt || incomingPubAt || (isApproxOnly ? '' : new Date(nowMs).toISOString()));
  const publishedOn = isApproxOnly
    ? existingPubOn
    : String(
        (!incomingIsMidnight && videoInput.publishedOn)
          ? videoInput.publishedOn
          : (toKstDate(publishedAt) || videoInput.publishedOn || existingPubOn || ''),
      );
  const existingTitle = String(videoRow?.title || existingMeta.title || '').trim();
  const incomingTitle = String(videoInput.title || '').trim();
  const title = (/[가-힣]/.test(existingTitle) && incomingTitle && !/[가-힣]/.test(incomingTitle) && videoInput.allowNonHangulTitle !== true)
    ? existingTitle
    : (incomingTitle || existingTitle || videoId);
  const rawKind = String(videoInput.videoKind || 'youtube_edit');
  const videoKind = rawKind === 'edit' ? 'youtube_edit' : (rawKind === 'full_replay' ? 'youtube_full_replay' : rawKind);
  const playbackStatus = String(videoInput.playbackStatus || 'playable');
  const existingMatchStatus = videoRow?.match_status || existingMeta.matchStatus || 'unmatched';
  const matchStatus = videoInput.matchStatus || existingMatchStatus;
  const existingSearchText = String(videoRow?.search_text || existingMeta.searchText || '').trim();
  const titleDowngradedGuard = /[가-힣]/.test(existingTitle) && incomingTitle && !/[가-힣]/.test(incomingTitle) && videoInput.allowNonHangulTitle !== true;
  const incomingSearchText = String(videoInput.searchText || '').trim();
  const resolvedSearchText = (!incomingSearchText || (titleDowngradedGuard && !/[가-힣]/.test(incomingSearchText)))
    ? (existingSearchText || title)
    : incomingSearchText;
  const nowIso = new Date(nowMs).toISOString();

  const mergedVerifiedBroadcastDates = Array.isArray(videoInput.verifiedBroadcastDates)
    ? videoInput.verifiedBroadcastDates
    : (Array.isArray(existingMeta.verifiedBroadcastDates) ? existingMeta.verifiedBroadcastDates : null);
  const mergedBroadcastDates = Array.isArray(videoInput.broadcastDates)
    ? videoInput.broadcastDates
    : (Array.isArray(existingMeta.broadcastDates) ? existingMeta.broadcastDates : null);
  const mergedBroadcastKeys = Array.isArray(videoInput.broadcastKeys)
    ? videoInput.broadcastKeys
    : (Array.isArray(existingMeta.broadcastKeys) ? existingMeta.broadcastKeys : null);
  const resolvedMatchProof = videoInput.matchProof || existingMeta.matchProof || null;
  const listedReplayId = existingMeta.matchProof === 'listed_replay_link'
    ? existingMeta.listedReplayId || [...(editSourceList(existingMeta.description)?.youtube || [])][0] : null;
  const resolvedExplicitBroadcastDate = videoInput.explicitBroadcastDate || existingMeta.explicitBroadcastDate || null;

  const meta = {
    schema: 'dayline.archive.v1',
    platform,
    videoId,
    channelId: String(videoInput.channelId || existingMeta.channelId || ''),
    url: String(videoInput.url || existingMeta.url || (platform === 'youtube'
      ? `https://www.youtube.com/watch?v=${videoId}`
      : `https://chzzk.naver.com/video/${videoId}`)),
    title,
    thumbnailUrl: String(videoInput.thumbnailUrl || existingMeta.thumbnailUrl || ''),
    durationSeconds: Number.isFinite(Number(videoInput.durationSeconds))
      ? Number(videoInput.durationSeconds)
      : (existingMeta.durationSeconds ?? null),
    publishedAt: publishedAt || null,
    // Legacy dates and collection timestamps must not eliminate same-day rivals.
    ...((publishedAt && ((videoInput.publicationFromFeed && publishedAt === incomingPubAt) ||
      (existingMeta.publicationFromFeed && publishedAt === existingPubAt))) ? { publicationFromFeed: true } : {}),
    publishedOn: publishedOn || null,
    broadcastStartAt: videoInput.broadcastStartAt || existingMeta.broadcastStartAt || null,
    actualStartTime: videoInput.actualStartTime || existingMeta.actualStartTime || null,
    actualEndTime: videoInput.actualEndTime ||
      (videoInput.actualStartTime && videoInput.actualStartTime !== existingMeta.actualStartTime ? null : existingMeta.actualEndTime || null),
    description: typeof videoInput.description === 'string' && (!titleDowngradedGuard || /[가-힣]/.test(videoInput.description) || !existingMeta.description)
      ? videoInput.description
      : (existingMeta.description || ''),
    isShort: Boolean(videoInput.isShort ?? existingMeta.isShort),
    ...(isApproxOnly ? { isApproximate: true } : {}),
    ...(videoInput.watchEnrichPending === true ? { watchEnrichPending: true } : {}),
    ...((videoInput.sourceId || existingMeta.sourceId) ? { sourceId: String(videoInput.sourceId || existingMeta.sourceId) } : {}),
    ...((videoInput.isPrivate ?? existingMeta.isPrivate) ? {isPrivate:true} : {}),
    ...((videoInput.isUnlisted ?? existingMeta.isUnlisted) ? {isUnlisted:true} : {}),
    ...((videoInput.statsCheckedAt || existingMeta.statsCheckedAt)
      ? { statsCheckedAt: String(videoInput.statsCheckedAt || existingMeta.statsCheckedAt) }
      : {}),
    ...(((videoInput.metrics?.zeroConfirmed === true && Number(videoInput.metrics?.viewCount) === 0) || videoInput.statsZeroConfirmed || existingMeta.statsZeroConfirmed)
      ? { statsZeroConfirmed: true }
      : {}),
    videoKind,
    playbackStatus,
    matchStatus,
    ...(existingMeta.agentStandaloneLocked && !videoInput.explicitManagerOverride ? { agentStandaloneLocked: true } : {}),
    ...(existingMeta.verifiedBroadcastDate ? { verifiedBroadcastDate: existingMeta.verifiedBroadcastDate } : {}),
    ...(mergedVerifiedBroadcastDates?.length ? { verifiedBroadcastDates: mergedVerifiedBroadcastDates } : {}),
    ...(mergedBroadcastDates?.length ? { broadcastDates: mergedBroadcastDates } : {}),
    ...(mergedBroadcastKeys?.length ? { broadcastKeys: mergedBroadcastKeys } : {}),
    ...(resolvedMatchProof ? { matchProof: resolvedMatchProof } : {}),
    ...(listedReplayId ? { listedReplayId } : {}),
    ...(resolvedExplicitBroadcastDate ? { explicitBroadcastDate: resolvedExplicitBroadcastDate } : {}),
    ...(existingMeta.officialSourceLinkVodId ? { officialSourceLinkVodId: existingMeta.officialSourceLinkVodId } : {}),
    ...(existingMeta.explicitDates ? { explicitDates: existingMeta.explicitDates } : {}),
    ...(existingMeta.verifiedIntervals ? { verifiedIntervals: existingMeta.verifiedIntervals } : {}),
    searchText: resolvedSearchText,
    searchFields: ['videoId', 'title'],
    observedAt: String(videoInput.observedAt || nowIso),
  };

  await store.DB.prepare(`
    INSERT INTO dayline_archive_videos
      (platform, video_id, channel_id, title, published_on, metadata_json,
       search_text, search_fields_json, video_kind, playback_status, match_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, video_id) DO UPDATE SET
      channel_id = CASE WHEN excluded.channel_id <> '' THEN excluded.channel_id ELSE dayline_archive_videos.channel_id END,
      title = excluded.title,
      published_on = CASE WHEN COALESCE(excluded.published_on, '') <> '' THEN excluded.published_on ELSE dayline_archive_videos.published_on END,
      metadata_json = excluded.metadata_json,
      search_text = excluded.search_text,
      video_kind = excluded.video_kind,
      playback_status = excluded.playback_status,
      match_status = excluded.match_status
  `).bind(
    platform,
    videoId,
    meta.channelId,
    title,
    publishedOn || null,
    JSON.stringify(meta),
    meta.searchText,
    JSON.stringify(meta.searchFields),
    videoKind,
    playbackStatus,
    matchStatus,
  ).run();

  if (publishedOn && !isApproxOnly) {
    await store.DB.prepare(
      `DELETE FROM dayline_archive_relations WHERE platform = ? AND video_id = ? AND relation = 'upload' AND local_date <> ?`
    ).bind(platform, videoId, publishedOn).run();
    await store.DB.prepare(`
      INSERT INTO dayline_archive_relations
        (platform, video_id, local_date, relation, source_url, evidence)
      VALUES (?, ?, ?, 'upload', ?, ?)
      ON CONFLICT(platform, video_id, local_date, relation) DO NOTHING
    `).bind(platform, videoId, publishedOn, meta.url, 'RSS/API 게시 시각의 한국 날짜').run();
  }

  if (platform === 'youtube') await saveYoutubeMetrics(store, videoInput, videoId, meta.observedAt);
  return { videoKey, skipped: false };
}

async function saveYoutubeMetrics(store, videoInput, videoId, observedAt) {
  const platform = 'youtube';
  if (videoInput.metrics) {
    const rawView = videoInput.metrics.viewCount;
    const rawLike = videoInput.metrics.likeCount;
    const rawComment = videoInput.metrics.commentCount;
    const viewCount = (rawView !== null && rawView !== undefined && rawView !== '' && Number.isFinite(Number(rawView)) && Number(rawView) >= 0)
      ? Math.round(Number(rawView))
      : null;
    const likeCount = (rawLike !== null && rawLike !== undefined && rawLike !== '' && Number.isFinite(Number(rawLike)) && Number(rawLike) >= 0)
      ? Math.round(Number(rawLike))
      : null;
    const commentCount = (rawComment !== null && rawComment !== undefined && rawComment !== '' && Number.isFinite(Number(rawComment)) && Number(rawComment) >= 0)
      ? Math.round(Number(rawComment))
      : null;
    const existingMaxRow = await store.DB.prepare(
      `SELECT MAX(view_count) AS max_views FROM dayline_video_observations WHERE platform = ? AND video_id = ? AND view_count IS NOT NULL`
    ).bind(platform, videoId).first();
    const hasPositiveViews = Number(existingMaxRow?.max_views || 0) > 0;
    const allowWrite = viewCount !== null && (viewCount > 0 || (!hasPositiveViews && videoInput.metrics.zeroConfirmed === true));
    if (allowWrite) {
      await store.DB.prepare(`
        INSERT INTO dayline_video_observations
          (platform, video_id, observed_at, source_id, view_count, like_count, comment_count)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, video_id, observed_at, source_id) DO UPDATE SET
          view_count = CASE
            WHEN excluded.view_count IS NULL OR (excluded.view_count = 0 AND COALESCE(dayline_video_observations.view_count, 0) > 0)
              THEN dayline_video_observations.view_count
            ELSE excluded.view_count
          END,
          like_count = COALESCE(excluded.like_count, dayline_video_observations.like_count),
          comment_count = COALESCE(excluded.comment_count, dayline_video_observations.comment_count)
      `).bind(
        platform,
        videoId,
        String(videoInput.metrics?.observedAt || videoInput.observedAt || observedAt),
        String(videoInput.metrics?.sourceId || videoInput.sourceId || 'local-sync'),
        viewCount,
        likeCount,
        commentCount,
      ).run();
    }
  }
}

// YouTube t/start are positions in the cited file, never in the CHZZK
// broadcast. Reject contradictory or out-of-range positions without inventing
// a verified subtitle interval or an offset between different recordings.
function replayPosition(url) {
  const hash = new URLSearchParams(url.hash.slice(1));
  const values = [...url.searchParams.getAll('t'), ...url.searchParams.getAll('start'), ...hash.getAll('t')];
  if (!values.length) return 0;
  if (values.length !== 1 || !values[0]) return NaN;
  const raw = values[0];
  if (/^\d+$/.test(raw)) return Number(raw);
  const units = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (!units) return NaN;
  return Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0);
}

// Only an explicit source heading can turn an external link into a broadcast.
export function editSourceList(description, { allowRepeatedDate = false } = {}) {
  const text = String(description || '').normalize('NFKC');
  const ids = new Set();
  const youtube = new Set();
  const positions = new Map();
  for (const match of text.matchAll(/https?:\/\/(?:www\.)?chzzk\.naver\.com\/video\/([1-9]\d{0,19})(?!\d)/gi)) {
    ids.add(match[1]);
  }
  const listed = new Map();
  const dates = [];
  const datedReplays = [];
  let otherDate = false;
  let inList = false;
  let invalid = false;
  for (const line of text.split(/\r?\n/)) {
    const plain = line.replace(/^[\s▶►•*#\uFE0F\p{Extended_Pictographic}-]+/u, '').trim();
    const labelled = plain.match(/^(?:원\s*)?방송\s*(?:일자?|날짜)\s*:{1,2}\s*(?:20)?(\d{2})([./-])(\d{1,2})\2(\d{1,2})$/u);
    if (labelled) {
      const year = 2000 + Number(labelled[1]);
      if (!isValidKstCalendarDate(year, +labelled[3], +labelled[4])) invalid = true;
      else dates.push(fmtDateIso(year, +labelled[3], +labelled[4]));
    }
    const day = plain.match(/^(20\d{2})년\s*(\d{1,2})월\s*(\d{1,2})(?:일(?:자)?)?\s*방송(?:분)?(?:입니다)?[.!]?$/u);
    if (day && !isValidKstCalendarDate(+day[1], +day[2], +day[3])) invalid = true;
    else if (day) {
      dates.push(fmtDateIso(+day[1], +day[2], +day[3]));
    }
    if (allowRepeatedDate && !labelled && !day && /(?:방송\s*(?:일자?|날짜)|\d\s*(?:년|월|[./~–-])\s*\d)/u.test(plain)) otherDate = true;
    const heading = plain.match(/^(?:(?:이\s*영상의\s*)?(?:치지직|유튜브|원본|생방송|방송)\s*)?(?:다시\s*보기|풀\s*영상(?:\s+[가-힣a-z0-9]{1,10}보기(?=\s*:))?|원방송|원본(?:\s*영상)?|VOD)(?:\s*링크)?\s*:{0,2}\s*/i);
    if (heading) inList = true;
    let row = plain.slice(heading?.[0].length || 0);
    if (!row || !inList) continue;
    // A publisher can label each source with its broadcast date and part.
    // Keep a recommendation outside this section out of the source set.
    const dated = row.match(/^(20\d{2})년\s*(\d{1,2})월\s*(\d{1,2})일\s*(?:([1-9]\d?)부\s*)?(?:생)?방송(?:분)?\s*:\s*(https?:\/\/\S+)$/iu);
    if (dated) {
      if (!isValidKstCalendarDate(+dated[1], +dated[2], +dated[3])) invalid = true;
      row = dated[5];
    }
    const link = row.match(/^https?:\/\/(?:www\.)?chzzk\.naver\.com\/video\/([1-9]\d{0,19})(?:[?#]\S*)?(?:\s+(\d{1,2})일)?$/i);
    const yt = row.match(/^https?:\/\/(?:youtu\.be\/|(?:www\.|m\.)?youtube\.com\/(?:watch\?v=|live\/))([\w-]{11})(?:[?&#]\S*)?$/i);
    if (dated && !yt) invalid = true;
    if (link) listed.set(link[1], link[2]?.padStart(2, '0'));
    else if (yt) {
      const url = new URL(row);
      if (url.searchParams.getAll('v').length > (row.includes('/watch?') ? 1 : 0)) invalid = true;
      const position = replayPosition(url);
      if (!Number.isSafeInteger(position)) invalid = true;
      positions.set(yt[1], Math.max(position, positions.get(yt[1]) || 0));
      // A bare second URL can be music or a recommendation. Only follow
      // multiple replays if the publisher labels each source separately.
      if (dated) {
        const date = fmtDateIso(+dated[1], +dated[2], +dated[3]);
        datedReplays.push({date, videoId:yt[1], ...(dated[4] ? {part:+dated[4]} : {})});
        dates.push(date);
      }
      if (!dated && !heading && youtube.size && !youtube.has(yt[1])) invalid = true;
      youtube.add(yt[1]);
    }
    else {
      if (/^https?:\/\//i.test(row)) invalid = true;
      inList = false;
    }
  }
  // A channel-supplied broadcast date can stand alone only if no source
  // link is present. Never turn a missing or foreign replay into a date match.
  if (!ids.size && !youtube.size) {
    if (invalid || !dates.length || /(?:youtu\.be\/|youtube\.com\/(?:watch|live\/)|chzzk\.naver\.com\/video\/)/i.test(text)) return null;
    // A duplicated description is a single claim, never independent corroboration.
    // Only the edit matcher can check the official replay before accepting it.
    if (dates.length > 1) {
      if (!allowRepeatedDate) return null;
      if (otherDate || dates.some(date => date !== dates[0])) return { ids, dates, listed, youtube, invalid: true };
      return { ids, dates: [dates[0]], listed, youtube, labelledDate: dates[0], repeatedDate: true };
    }
    return { ids, dates, listed, youtube, labelledDate: dates[0] };
  }
  // Publishers also place the broadcast date and the explicitly labelled
  // full-video link on separate lines. Preserve this as a citation, not proof.
  if (youtube.size === 1 && dates.length > 1) invalid = true;
  if (!datedReplays.length && dates.length === 1 && youtube.size === 1 && !ids.size) {
    datedReplays.push({date:dates[0],videoId:[...youtube][0]});
  }
  if (datedReplays.length > 1 || (datedReplays.length && (youtube.size > 1 || dates.length > 1 || ids.size))) invalid = true;
  return { ids, dates, listed, youtube, positions, invalid,
    ...(!invalid && datedReplays.length === 1 ? {datedReplay:datedReplays[0]} : {}) };
}

// Replays are processed before edits. Resolve only a single confirmed replay
// from this workspace, never a duration guess, upload day or LLM suggestion.
async function replaySource(store, id, streamer, broadcasts, position) {
  if (!streamer?.youtubeVodChannelId) return null;
  const { results } = await store.DB.prepare(
    `SELECT r.local_date, r.evidence, json_extract(v.metadata_json, '$.durationSeconds') AS duration
       FROM dayline_archive_videos v JOIN dayline_archive_relations r USING (platform, video_id)
       WHERE v.platform='youtube' AND v.video_id=? AND v.channel_id=?
         AND v.video_kind='youtube_full_replay' AND v.playback_status='playable'
         AND COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)=0
         AND v.match_status IN ('verified','verified_broadcast') AND r.relation='broadcast_replay'`
  ).bind(id, streamer.youtubeVodChannelId).all();
  if (results.length !== 1) return null;
  const { local_date: date, evidence, duration } = results[0];
  if (position && !(position < duration)) return null;
  if (!/^(?:strict_vodmatch_lite:(?:explicit_stated_date|exact_broadcast_start_at|official_source_link|verified_audio_or_subtitle_interval)|manager|vtt_replay_date_title)(?: target:chzzk:[0-9]+)?$/.test(evidence)) return null;
  const target = evidence.match(/ target:(chzzk:[0-9]+)$/)?.[1];
  const matches = broadcasts.filter(b => b.broadcastDate === date && (!target || b.targetKey === target));
  if (matches.length !== 1 || matches[0].withdrawn || matches[0].source !== 'chzzk_vod') return null;
  return matches[0].originalVodId;
}

async function confirmsRepeatedDate(store, streamer, origin, edit) {
  if (!streamer.youtubeVodChannelId || origin.managerLocked || origin.durationSeconds < 600 ||
      !Number.isSafeInteger(edit.durationSeconds) || edit.durationSeconds <= 0 || edit.durationSeconds > origin.durationSeconds ||
      !(Date.parse(edit.publishedAt) >= Date.parse(origin.endAt)) || edit.isPrivate || edit.isUnlisted ||
      extractTitleDateCandidates(edit.title, origin.broadcastDate.slice(0, 4)).some(date => date !== origin.broadcastDate) ||
      isCompilationEditTitle(edit.title) || /총집편|몰아보기|합본|모음|하이라이트|\d(?:일)?\s*[~–]\s*\d/u.test(edit.title)) return false;
  const rows = store.sqlite.prepare(`SELECT v.video_id, v.title, json_extract(v.metadata_json,'$.durationSeconds') AS seconds
    FROM dayline_archive_videos v JOIN dayline_archive_relations r USING(platform,video_id)
    WHERE v.platform='youtube' AND v.channel_id=? AND v.video_kind='youtube_full_replay'
      AND r.relation='broadcast_replay' AND r.local_date=?`).all(streamer.youtubeVodChannelId, origin.broadcastDate);
  if (rows.length !== 1) return false;
  const [full] = rows;
  const dates = extractTitleDateCandidates(full.title, null);
  return !isOffStreamReplayTitle(full.title) && !isCompilationEditTitle(full.title) && dates.length === 1 && dates[0] === origin.broadcastDate &&
    Number.isSafeInteger(full.seconds) && Math.abs(full.seconds - origin.durationSeconds) <= Math.min(60, origin.durationSeconds * 0.01) &&
    await replaySource(store, full.video_id, streamer, [origin], 0) === origin.originalVodId &&
    await replayIsAvailable(store, streamer.channelId, full.video_id, [origin.targetKey]) &&
    await replayIsAvailable(store, streamer.channelId, edit.videoId, [origin.targetKey]);
}

// A playlist cannot establish a replay relation. An official edit that names
// one listed video can, however, identify a likely original for review.
async function readReplayIndex(paths, channelId, listedIds) {
  const index = { videos: new Map(), parts: new Map(), available: false };
  if (!channelId || !paths?.stateDir) return index;
  let data;
  try { data = JSON.parse(await readFile(join(paths.stateDir, 'replay-titles.json'), 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  index.available = Boolean(data?.channelId && Array.isArray(data.titles));
  // Even a conflicting/duplicate listing prevents treating an ID as unknown.
  if (listedIds && index.available) for (const row of data.titles) if (row?.videoId) listedIds.add(row.videoId);
  if (index.available && data.channelId === channelId) {
    for (const row of data.titles) {
      if (!row?.videoId) continue;
      index.videos.set(row.videoId, index.videos.has(row.videoId) ? null : row);
      const marker = typeof row.title === 'string' && row.title.match(/^\[(20\d{2})[./-]\s*(\d{1,2})[./-]\s*(\d{1,2})\s+([1-9]\d*)편\]/u);
      if (!marker) continue;
      const date = fmtDateIso(+marker[1], +marker[2], +marker[3]);
      if (!index.parts.has(date)) index.parts.set(date, []);
      index.parts.get(date).push({ number: +marker[4], row });
    }
  }
  for (const parts of index.parts.values()) parts.sort((a, b) => a.number - b.number);
  return index;
}

// These are review clues only. A listing does not establish playback, start
// time or any verified relation. Prefer the detailed record when present.
export async function officialReplayHints(store, channelId, { includeDetails = false, reviewHeadings = false, listedIds } = {}) {
  const result = new Map();
  if (!channelId) return result;
  const index = await readReplayIndex(store.paths, channelId, listedIds);
  if (!index.videos.size && !includeDetails) return result;
  const { results: known } = await store.DB.prepare(
    "SELECT video_id,channel_id,video_kind,title,published_on,playback_status,match_status,metadata_json FROM dayline_archive_videos WHERE platform='youtube'"
  ).all();
  const records = new Map(known.map(row => [row.video_id, row]));
  const { results: withdrawn } = await store.DB.prepare("SELECT video_key FROM cva_dayline_availability_state WHERE availability_status='withdrawn'").all();
  const blocked = new Set(withdrawn.map(row => row.video_key));
  const { results: hashes } = await store.DB.prepare('SELECT key_hash FROM cva_dayline_withdrawn_hashes').all();
  const hidden = new Set(hashes.map(row => row.key_hash));
  // A publisher may date a replay in its description only. A playlist
  // is not required for a stored public replay. Never bypass a conflicting
  // or duplicate listing, nor manufacture a playing link from this clue.
  const descriptions = new Map();
  const headings = new Set();
  if (includeDetails) for (const row of known) {
    if (row.channel_id !== channelId || row.video_kind !== 'youtube_full_replay' ||
        row.playback_status !== 'playable' || row.match_status !== 'unmatched') continue;
    const meta = JSON.parse(row.metadata_json || '{}');
    const id = row.video_id;
    if (meta?.videoId !== id || meta.channelId !== channelId || meta.platform !== 'youtube' ||
        meta.videoKind !== row.video_kind || meta.playbackStatus !== 'playable' || meta.matchStatus !== 'unmatched' ||
        meta.title !== row.title || meta.isPrivate || meta.isUnlisted || meta.isShort ||
        meta.broadcastKeys?.length || meta.broadcastDates?.length) continue;
    const source = editSourceList(meta.description);
    let date = source?.labelledDate;
    // A leading date on a chapter is useful to the reviewer, never proof for auto-linking.
    if (reviewHeadings && !source && !meta.publishedAtApproximate && !meta.isApproximate) {
      const heading = replayDescriptionHeading(meta.description, row.title);
      if (heading) {
        date = heading.date;
        headings.add(id);
      }
    }
    // A saved public replay may have a dated title even when no playlist
    // index was available. Let only the first-pass reviewer see this clue.
    if (!date && reviewHeadings && !source && !meta.publishedAtApproximate && !meta.isApproximate &&
        !index.videos.has(id)) index.videos.set(id,{title:row.title,durationSeconds:meta.durationSeconds});
    if (!date || extractTitleDateCandidates(row.title, null).some(d => d !== date)) continue;
    descriptions.set(id, date);
    if (!index.videos.has(id)) index.videos.set(id, { title: row.title, durationSeconds: meta.durationSeconds });
  }
  for (const [videoId, row] of index.videos) {
    if (!row || !/^[\w-]{11}$/.test(videoId) || typeof row.title !== 'string' ||
        row.title.length > 180 || isOffStreamReplayTitle(row.title) ||
        /합본|모음집|총집편|하이라이트|몰아보기/u.test(row.title) ||
        !Number.isSafeInteger(row.durationSeconds) || row.durationSeconds < 600 ||
        (!descriptions.has(videoId) && !/^(?:\[20\d{2}[./-]|20\d{2}년\s*\d+월\s*\d+일\s*방송)|\d{2}[./-]\d{1,2}[./-]\d{1,2}\s*(?:풀영상|다시보기)/u.test(row.title))) continue;
    if ([videoId,'youtube:'+videoId,'record:youtube_replay:'+videoId]
        .some(key => blocked.has(key) || hidden.has(hashWithdrawnKey(key)))) continue;
    const dates = extractTitleDateCandidates(row.title, null);
    const stated = descriptions.get(videoId);
    if (!stated && dates.length !== 1) continue;
    const date = stated || dates[0];
    const saved = records.get(videoId);
    let actualStartTime, actualEndTime, originalKey;
    if (saved) {
      const meta = JSON.parse(saved.metadata_json || '{}');
      actualStartTime = meta.actualStartTime;
      actualEndTime = meta.actualEndTime;
      if (saved.channel_id !== channelId || saved.video_kind !== 'youtube_full_replay' ||
          saved.playback_status !== 'playable' || saved.match_status !== 'unmatched' ||
          saved.title !== row.title || !saved.published_on || saved.published_on < date ||
          meta.withdrawn || meta.managerLocked || meta.agentStandaloneLocked || meta.matchProof ||
          meta.verifiedBroadcastDate || meta.verifiedBroadcastDates?.length || meta.verifiedIntervals?.length ||
          (meta.durationSeconds && Math.abs(meta.durationSeconds - row.durationSeconds) > 2)) continue;
      const citation = editSourceList(meta.description);
      if (citation?.invalid || citation?.ids.size > 1 || citation?.dates.some(d => d !== date)) continue;
      if (citation?.ids.size) originalKey = 'chzzk:' + [...citation.ids][0];
    }
    result.set(videoId, { videoId, date, title: row.title, durationSeconds: row.durationSeconds,
      ...(originalKey ? {originalKey} : {}),
      ...(actualStartTime ? {actualStartTime} : {}),
      ...(actualEndTime ? {actualEndTime} : {}),
      ...(stated && !dates.length ? { dateOrigin: headings.has(videoId) ? 'heading' : 'description' } : {}) });
  }
  return result;
}

// An explicitly dated series of numbered files can corroborate the length
// of one session. Its individual clocks remain independent (VODMatch
// linking.py). This evidence is used only for an inferred edit relation.
async function corroboratesParts(store, index, row, date, origin, overnight) {
  const parts = index.parts.get(date) || [];
  if (parts.length < 2 || parts.length > 8 || origin.durationSeconds >= 86400) return false;
  let seconds = 0;
  for (const [i, part] of parts.entries()) {
    const file = part.row;
    if (part.number !== i + 1 || index.videos.get(file.videoId) !== file ||
        !Number.isSafeInteger(file.durationSeconds) || file.durationSeconds < 1 ||
        !/^[\w-]{11}$/.test(file.videoId) || isOffStreamReplayTitle(file.title) ||
        /합본|모음집|총집편|하이라이트|몰아보기/u.test(file.title) ||
        extractTitleDateCandidates(file.title, null).length !== 1) return false;
    seconds += file.durationSeconds;
  }
  if (!fitsContinuationDate(seconds, origin.durationSeconds, '') ||
      overnight.some(b => b.withdrawn || !b.durationSeconds || fitsContinuationDate(seconds, b.durationSeconds, ''))) return false;
  if (!parts.some(p => p.row === row)) {
    // A separate, shorter recording must actually name content in a part.
    const subject = row.title.replace(/^20\d{2}년\s*\d+월\s*\d+일\s*방송\s*/, '');
    const phrases = subject.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+(?:\s+[\p{L}\p{N}]+)*/gu) || [];
    if (!phrases.some(p => p.replace(/\s/g, '').length >= 6 && /\p{L}/u.test(p) &&
        parts.some(part => part.row.title.split(']').slice(1).join(']').normalize('NFKC').toLowerCase().includes(p)))) return false;
  }
  const ids = parts.map(p => p.row.videoId);
  // Never bypass a detailed record, its ownership or withdrawal state with
  // the coarser playlist entry.
  const blocked = await store.DB.prepare(
    "WITH ids AS (SELECT value id FROM json_each(?)) " +
    "SELECT 1 FROM dayline_archive_videos JOIN ids ON video_id=id WHERE platform='youtube' " +
    "UNION ALL SELECT 1 FROM cva_dayline_availability_state JOIN ids ON video_key='youtube:'||id WHERE availability_status='withdrawn'"
  ).bind(JSON.stringify(ids)).first();
  return !blocked && !await isKeyWithdrawnByHash(store.DB, ids.flatMap(id => [id, 'youtube:' + id, 'record:youtube_replay:' + id]));
}

function shortPartOfLongBroadcast(replay, total) {
  return total >= 8 * 3600 && replay < total * 0.55;
}

async function inferredReplayOrigin(store, index, edit, meta, broadcasts, replayId, streamer, sources) {
  const channel = streamer.youtubeVodChannelId;
  const statedDates = sources.dates;
  let row = index.videos.get(replayId);
  if (!channel || !(meta.durationSeconds > 0)) return;
  const stored = await store.DB.prepare(
    "SELECT channel_id, video_kind, title, metadata_json, playback_status, match_status, published_on FROM dayline_archive_videos WHERE platform='youtube' AND video_id=?"
  ).bind(replayId).first();
  // An unavailable cache is not evidence against a previous direct citation.
  // Still recheck the source identity, date, withdrawal and ownership below.
  if (!stored && !index.available && meta.matchProof === 'listed_replay_link' &&
      meta.channelId === edit.channelId && meta.videoId === edit.videoId && !meta.isShort &&
      !meta.actualStartTime && !meta.broadcastStartAt &&
      (!meta.listedReplayId || meta.listedReplayId === replayId) &&
      meta.broadcastKeys?.length === 1 && meta.broadcastDates?.length === 1) {
    const [key] = meta.broadcastKeys;
    const [date] = meta.broadcastDates;
    const origins = broadcasts.filter(b => b.broadcastDate === date);
    const [b] = origins;
    if (origins.length === 1 && b.targetKey === key && b.source === 'chzzk_vod' &&
        b.durationSeconds >= 1800 && !sources.dates.some(d => d !== date) &&
        !b.withdrawn && !b.managerLocked && !publishedBeforeStart(meta.publishedAt, b.startAt) &&
        !replayExceedsSource(meta.durationSeconds, b.durationSeconds) &&
        await replayIsAvailable(store, streamer.channelId, replayId, [key]) &&
        await replayIsAvailable(store, streamer.channelId, edit.videoId, [key])) return b.originalVodId;
    return;
  }
  let chapterKey;
  // Short official excerpts of a long stream may provide evidence for the
  // linked edit. Never upgrade the excerpt itself to a full broadcast.
  if (stored) {
    const source = JSON.parse(stored.metadata_json || '{}');
    if (stored.match_status === 'inferred' && source.matchProof === 'overnight_replay_chapter') {
      const origin = overnightReplayOrigin(source, broadcasts);
      if (!origin || meta.channelId !== edit.channelId || meta.videoId !== edit.videoId || meta.title !== edit.title ||
          meta.isShort || meta.agentStandaloneLocked || meta.broadcastStartAt || meta.actualStartTime ||
          source.broadcastStartAt || source.actualStartTime || source.officialSourceLinkVodId || source.isShort ||
          channel !== stored.channel_id || stored.video_kind !== 'youtube_full_replay' ||
          stored.playback_status !== 'playable' || source.videoId !== replayId || source.channelId !== channel ||
          source.title !== stored.title || source.withdrawn || source.managerLocked || source.agentStandaloneLocked ||
          source.verifiedBroadcastDate || source.verifiedBroadcastDates?.length || source.verifiedIntervals?.length ||
          source.broadcastDates?.length !== 1 || source.broadcastDates[0] !== origin.broadcastDate ||
          source.broadcastKeys?.length !== 1 || source.broadcastKeys[0] !== origin.targetKey ||
          sources.positions.get(replayId) >= source.durationSeconds || replayExceedsSource(meta.durationSeconds,source.durationSeconds) ||
          topicKey(String(meta.description || '').split(/\r?\n/)[0]) !== topicKey(origin.category) ||
          !(Date.parse(meta.publishedAt) >= Date.parse(origin.endAt)) || /합본|모음집|총집편|하이라이트|몰아보기/u.test(edit.title)) return;
      const links = store.sqlite.prepare(
        "SELECT relation, local_date, evidence FROM dayline_archive_relations WHERE platform='youtube' AND video_id=? AND relation<>'upload'"
      ).all(replayId);
      if (links.length !== 1 || links[0].relation !== 'broadcast_replay' || links[0].local_date !== origin.broadcastDate ||
          links[0].evidence !== 'strict_vodmatch_lite:overnight_replay_chapter target:' + origin.targetKey ||
          !await replayIsAvailable(store, streamer.channelId, replayId, [origin.targetKey]) ||
          !await replayIsAvailable(store, streamer.channelId, edit.videoId, [origin.targetKey])) return;
      return origin.originalVodId;
    }
    // A new chapter inference cannot certify an edit or invalidate its direct citation.
    // Recheck the edit independently and require the chapter's exact generated relation.
    if (stored.match_status === 'inferred' && source.matchProof === 'dated_replay_category' &&
        source.broadcastDates?.length === 1 && source.broadcastDates[0] === statedDates[0] &&
        source.broadcastKeys?.length === 1) chapterKey = source.broadcastKeys[0];
    if (stored.channel_id !== channel || stored.video_kind !== 'youtube_full_replay' ||
        stored.playback_status !== 'playable' || (!chapterKey && (stored.match_status !== 'unmatched' || source.matchProof)) ||
        source.withdrawn || source.managerLocked || source.agentStandaloneLocked || source.actualStartTime || source.verifiedBroadcastDate ||
        source.verifiedBroadcastDates?.length || source.verifiedIntervals?.length ||
        statedDates.length !== 1 || !stored.published_on || stored.published_on < statedDates[0]) return;
    const citation = editSourceList(source.description);
    if (citation?.labelledDate !== statedDates[0]) return;
    row = { videoId: replayId, title: stored.title, durationSeconds: source.durationSeconds, publishedAt: source.publishedAt };
  }
  if (!row || typeof row.title !== 'string' || row.title.length > 180 || isOffStreamReplayTitle(row.title)
      || /합본|모음집|총집편|하이라이트|몰아보기/u.test(row.title + ' ' + edit.title)
      || !Number.isSafeInteger(row.durationSeconds) || row.durationSeconds < 600 || sources.positions.get(replayId) >= row.durationSeconds
      || replayExceedsSource(meta.durationSeconds, row.durationSeconds)) return;
  const dates = extractTitleDateCandidates(row.title, null);
  if (dates.length !== 1 || (stored ? dates[0] !== statedDates[0] : !/^(?:\[20\d{2}[./-]|20\d{2}년\s*\d+월\s*\d+일\s*방송)/u.test(row.title))) return;
  const [date] = dates;
  const today = broadcasts.filter(b => b.broadcastDate === date);
  const [origin] = today;
  if (today.length !== 1 || origin.source !== 'chzzk_vod' || origin.durationSeconds < 1800 ||
      publishedBeforeStart(row.publishedAt, origin.startAt) ||
      origin.targetKey !== 'chzzk:' + origin.originalVodId || origin.withdrawn || origin.managerLocked ||
      replayExceedsSource(row.durationSeconds, origin.durationSeconds)) return;
  const part = /^\[20\d{2}[./-]\s*\d{1,2}[./-]\s*\d{1,2}\s+[1-9]\d*편\]/u.test(row.title);
  if (stored) {
    if (chapterKey && chapterKey !== origin.targetKey) return;
    const changes = origin.details.changes;
    const evidence = [origin.title, origin.category, ...(Array.isArray(changes) ? changes.map(c => c?.category) : [])];
    const normalize = text => String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/gu,'');
    const games = [...String(edit.title || '').matchAll(/\[([^\[\]]{3,80})\]/gu)].map(m => normalize(m[1]));
    if (!games.some(game => game.length >= 4 && evidence.some(s => normalize(s).includes(game))) ||
        !shortPartOfLongBroadcast(row.durationSeconds, origin.durationSeconds)) return;
  }
  const fits = b => (stored || part) ? !replayExceedsSource(row.durationSeconds, b.durationSeconds)
    : fitsContinuationDate(row.durationSeconds, b.durationSeconds, row.title);
  const overnight = broadcasts.filter(b => b.broadcastDate < date && b.endAt &&
    Date.parse(b.endAt) > Date.parse(date + 'T00:00:00+09:00'));
  if (!fits(origin) || overnight.some(fits)) {
    if (stored || !await corroboratesParts(store, index, row, date, origin, overnight)) return;
  }
  const id = row.videoId;
  const vod = origin.originalVodId;
  const links = store.sqlite.prepare(
    "SELECT relation, local_date, evidence FROM dayline_archive_relations WHERE platform='youtube' AND video_id=? AND relation<>'upload'"
  ).all(id);
  if (links.length !== (chapterKey ? 1 : 0)) return;
  if (chapterKey && (links[0].relation !== 'broadcast_replay' || links[0].local_date !== date ||
      links[0].evidence !== 'strict_vodmatch_lite:dated_replay_category target:' + chapterKey)) return;
  if (await store.DB.prepare(
    "SELECT 1 FROM cva_dayline_availability_state WHERE video_key IN (?,?,?) AND availability_status='withdrawn' " +
    "UNION ALL SELECT 1 FROM dayline_curations WHERE broadcast_key=? AND (manager_locked=1 OR withdrawn=1 OR curation_source='manager')"
  ).bind('youtube:' + id, 'youtube:' + edit.videoId, origin.targetKey, origin.targetKey).first()) return;
  if (await isKeyWithdrawnByHash(store.DB, [id, 'youtube:' + id, 'record:youtube_replay:' + id,
      edit.videoId, 'youtube:' + edit.videoId, vod, origin.targetKey, 'chzzk_vod:' + vod, 'record:chzzk_vod:' + vod])) return;
  return vod;
}

function matchesSourceDate(sources, id, broadcast) {
  const start = broadcast.broadcastDate;
  const end = lastBroadcastDay(broadcast.endAt, start);
  const day = sources.listed.get(id);
  if (day && start.slice(-2) !== day && end.slice(-2) !== day) return false;
  return !sources.dates.length || sources.dates.some(d => d >= start && d <= end);
}

// A YouTube archive can be a chapter cut from a longer broadcast, or a
// continuous recording of several platform VODs. A chapter never supplies
// an exact seek offset and must not create another broadcast record.
function replaySessions(broadcasts) {
  const groups = new Map();
  for (const b of broadcasts) {
    const detail = b.details;
    const key = b.source === 'chzzk_vod' ? 'chzzk:' + (detail.sessionPrimaryVodId || b.id) : b.targetKey;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({b, detail});
  }
  return Array.from(groups, ([key, parts]) => {
    const {b} = parts[0];
    const end = parts.at(-1).b.endAt;
    const duration = (Date.parse(end) - Date.parse(b.startAt)) / 1000;
    const contiguous = parts.every(({b:part, detail}, i) =>
      part.source === 'chzzk_vod' && !part.managerLocked && !part.withdrawn &&
      part.targetKey === 'chzzk:' + part.id && part.durationSeconds > 0 &&
      (!i || (Date.parse(detail.sessionLiveOpenAt) === Date.parse(b.startAt) &&
        Math.abs(Date.parse(part.startAt) - Date.parse(parts[i-1].b.endAt)) <= 2000)));
    return { b, parts, duration, end, valid:contiguous && key === b.targetKey };
  });
}

const topicKey = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');

// Some hosts keep the evening's date in their stream title after midnight.
// A labelled replay alone is never sufficient to shift its broadcast date.
export function overnightReplayOrigin(meta, broadcasts) {
  const date = editSourceList(meta.description)?.labelledDate;
  const heading = /^(?:【([^】]+)】|\[([^\]]+)\])/u.exec(meta.title);
  const game = topicKey(heading?.[1] || heading?.[2]);
  if (!date || game.length < 4 || !/\p{L}/u.test(game) ||
      /^(?:talk|종합게임|unknown|justchatting|저스트채팅|다시보기)$/.test(game) ||
      isOffStreamReplayTitle(meta.title) || /합본|모음집|총집편|하이라이트|몰아보기|편집본/u.test(meta.title) ||
      !Number.isSafeInteger(meta.durationSeconds) || meta.durationSeconds < 1800) return;
  const midnight = Date.parse(date + 'T00:00:00+09:00') + DAY_MS;
  const next = toKstDate(midnight);
  const days = broadcasts.filter(b => b.broadcastDate <= next && lastBroadcastDay(b.endAt, b.broadcastDate) >= date);
  const previous = days.filter(b => b.broadcastDate <= date);
  if (!previous.length || previous.some(b => !Array.isArray(b.details?.changes) || !b.details.changes.length || !(Date.parse(b.endAt) <= midnight)) ||
      days.some(b => b.withdrawn)) return;
  const mentions = item => topicKey(item?.category).includes(game) || topicKey(item?.title).includes(game);
  const matches = days.filter(b => mentions(b) || (Array.isArray(b.details?.changes) && b.details.changes.some(mentions)));
  if (matches.length !== 1) return;
  const [b] = matches;
  const start = Date.parse(b.startAt), end = Date.parse(b.endAt), posted = Date.parse(meta.publishedAt);
  if (b.broadcastDate !== next || !(start >= midnight && start < midnight + 4 * 3600000 && posted >= end && posted - end < 2 * DAY_MS) ||
      b.source !== 'chzzk_vod' || b.managerLocked || !/^[1-9]\d*$/.test(b.originalVodId) || b.targetKey !== 'chzzk:' + b.originalVodId ||
      b.details?.historySource !== 'chhez' || !Array.isArray(b.details.changes) || topicKey(b.category) !== game) return;
  const labels = [...String(b.title || '').matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/gu)];
  if (labels.length !== 1 || +labels[0][1] !== +date.slice(5,7) || +labels[0][2] !== +date.slice(8)) return;
  const changes = b.details.changes;
  const part = changes.at(-1);
  const at = Date.parse(part?.at);
  const span = (end - at) / 1000;
  if (topicKey(part?.category) !== game || !(at >= start && span >= meta.durationSeconds &&
      span - meta.durationSeconds <= Math.min(600, span * 0.025)) ||
      changes.slice(0,-1).some(c => !(Date.parse(c?.at) < at) || topicKey(c.category) === game)) return;
  // Require an independent, literal subject in addition to the game name.
  const words = meta.title.slice(heading[0].length).split(/[\[【|]/u)[0].match(/\p{L}{2,}/gu) || [];
  const subject = topicKey(part.title).replaceAll(game, '');
  if (!words.some((word, i) => {
    if (!words[i + 1] || game.includes(topicKey(word)) || game.includes(topicKey(words[i + 1]))) return false;
    const phrase = topicKey(word + words[i + 1]);
    return phrase.length >= 5 && subject.includes(phrase) &&
      topicKey(b.title).replaceAll(game, '').includes(phrase) && !previous.some(other =>
        [other, ...other.details.changes].some(c => topicKey(c?.title).includes(phrase)));
  })) return;
  return b;
}

// A title listing several chapters is not evidence that any one of them
// identifies the whole broadcast. Require distinct subjects in playback order.
function matchesChapterOrder(session, labels) {
  const {changes, historySource} = session.b.details;
  if (historySource !== 'chhez' || !Array.isArray(changes) || session.parts.length !== 1) return false;
  const words = text => String(text || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  let last = -Infinity;
  const parts = labels.map(words);
  for (const part of parts) {
    const terms = part.filter(word => word.length >= 3 && /\p{L}/u.test(word) &&
      !/^(?:talk|미분류|종합게임|저스트채팅|다시보기|풀영상|하이라이트|스트리머|치지직|생방송|unknown|justchatting)$/.test(word) &&
      !parts.some(other => other !== part && other.includes(word)));
    const point = changes.find(change => terms.some(term =>
      words(change?.title).includes(term) || topicKey(change?.category) === term));
    const at = Date.parse(point?.at);
    if (!(at > last && at >= Date.parse(session.b.startAt) && at < Date.parse(session.end))) return false;
    last = at;
  }
  return true;
}

// Repeated episode headings can carry yesterday's date. Do not treat
// two nearly full-length installments as chapters of a single recording.
function conflictingEpisodes(videos, channel, broadcasts, nowMs) {
  const groups = new Map();
  for (const v of videos) {
    if (!channel || v.channelId !== channel || v.videoKind !== 'youtube_full_replay' ||
        v.playbackStatus !== 'playable' || v.matchStatus === 'held') continue;
    const m = JSON.parse(v.metadataJson || '{}');
    if (m.channelId !== channel || m.title !== v.title || m.videoId !== v.videoId ||
        m.isShort || m.isPrivate || m.isUnlisted || m.isApproximate || m.publishedAtApproximate ||
        m.agentStandaloneLocked || m.managerLocked || m.actualStartTime || m.actualEndTime || m.broadcastStartAt ||
        m.officialSourceLinkVodId || m.verifiedIntervals?.length || m.verifiedBroadcastDates?.length ||
        !Number.isSafeInteger(m.durationSeconds) || m.durationSeconds < 1800 || !(Date.parse(m.publishedAt) <= nowMs) ||
        extractTitleDateCandidates(v.title, null).length || editSourceList(m.description)) continue;
    const head = replayDescriptionHeading(m.description, v.title);
    const ep = head?.topic.match(/^(.{3,80}?)\s+(?:ep\.?\s*(\d+)|(\d+)\s*(?:화|회차|일차))$/iu);
    if (!ep || !topicKey(v.title).includes(topicKey(head.topic))) continue;
    const subject = topicKey(ep[1]);
    if (subject.length < 4) continue;
    const key = head.date + ':' + subject;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({m,subject,date:head.date,number:Number(ep[2] || ep[3])});
  }
  const conflicts = new Map();
  for (const group of groups.values()) {
    if (group.length !== 2) continue;
    const [first, second] = group.sort((a,b)=>a.number-b.number);
    if (second.number !== first.number + 1 || Date.parse(first.m.publishedAt) >= Date.parse(second.m.publishedAt)) continue;
    const matches = (b, ep) => {
      const marker = b.title?.match(/(?:\bday\s*(\d+)|(\d+)\s*(?:days?|일차|회차|화))\s*$/iu);
      return marker && Number(marker[1] || marker[2]) === ep.number &&
        topicKey(b.title).includes(ep.subject) && b.details.historySource === 'chhez' &&
        b.source === 'chzzk_vod' && b.targetKey === 'chzzk:' + b.id && !b.details.startAtApproximate &&
        !b.details.isApproximate && Date.parse(b.endAt) <= Date.parse(ep.m.publishedAt) &&
        ep.m.durationSeconds >= b.durationSeconds * 0.9 && ep.m.durationSeconds <= b.durationSeconds;
    };
    const current = broadcasts.filter(b => b.date === first.date && matches(b,first));
    if (broadcasts.some(b => b.date === first.date && matches(b,second))) continue;
    if (current.length !== 1 || current[0].withdrawn || current[0].managerLocked ||
        first.m.durationSeconds + second.m.durationSeconds <= current[0].durationSeconds) continue;
    const nextDate = new Date(Date.parse(first.date) + DAY_MS).toISOString().slice(0,10);
    const next = broadcasts.filter(b => b.date === nextDate && matches(b,second) &&
      Date.parse(b.startAt) >= Date.parse(current[0].endAt) && topicKey(b.category) === topicKey(current[0].category));
    const candidate = next.length === 1 && !next[0].withdrawn && !next[0].managerLocked ? next[0] : null;
    conflicts.set(second.m.videoId, {original:current[0], candidate});
  }
  return conflicts;
}

// A channel may publish one timed chapter as several numbered episodes.
// A number or date alone cannot identify the stream or the cut points.
function episodeGroups(videos, channel) {
  const groups = new Map();
  for (const v of videos) {
    if (v.platform !== 'youtube' || v.channelId !== channel || v.videoKind !== 'youtube_full_replay') continue;
    const heading = /^\[([^\]]{3,70})\]\s*#([1-9]\d{0,3})(?!\d)/u.exec(v.title);
    if (!heading) continue;
    const dates = extractTitleDateCandidates(v.title, null);
    const topic = topicKey(heading[1].replace(/完$/u, ''));
    if (dates.length !== 1 || topic.length < 4 || !/\p{L}/u.test(topic)) continue;
    const key = dates[0] + ':' + topic;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({v, topic, number:Number(heading[2]), last:heading[1].endsWith('完')});
  }
  const byId = new Map();
  for (const group of groups.values()) {
    if (group.length < 2 || group.length > 8) continue;
    group.sort((a,b) => a.number - b.number);
    for (const {v} of group) byId.set(v.videoId, group);
  }
  return byId;
}

async function numberedReplayOrigin(store, streamer, sessions, date, group, nowMs, relations) {
  const candidates = sessions.filter(s => s.b.broadcastDate <= date && lastBroadcastDay(s.end, s.b.broadcastDate) >= date);
  const [session] = candidates;
  if (candidates.length !== 1 || !session.valid || session.parts.length !== 1 || session.b.broadcastDate !== date) return;
  const {b} = session;
  const {changes, historySource} = b.details;
  const topic = group[0].topic;
  if (historySource !== 'chhez' || !Array.isArray(changes) || !topicKey(b.title).includes(topic)) return;
  const chapters = changes.filter(c => topicKey(c.title) === topic);
  if (chapters.length !== 1) return;
  const start = Date.parse(chapters[0].at);
  const next = changes[changes.indexOf(chapters[0]) + 1];
  const end = Date.parse(next ? next.at : session.end);
  if (!(start >= Date.parse(b.startAt) && start < end && end <= Date.parse(session.end))) return;
  let seconds = 0, previous = Date.parse(session.end);
  for (const [i, {v, number, last}] of group.entries()) {
    const m = JSON.parse(v.metadataJson || '{}');
    const posted = Date.parse(m.publishedAt);
    const links = relations.get(v.videoId) || [];
    const prior = v.matchStatus === 'inferred' && m.matchProof === 'dated_replay_episodes' &&
      links.length === 1 && links[0].local_date === date && links[0].relation === 'broadcast_replay' &&
      links[0].evidence === 'strict_vodmatch_lite:dated_replay_episodes target:' + b.targetKey;
    if (number !== group[0].number + i || (last && i !== group.length - 1) ||
        (!prior && (v.matchStatus !== 'unmatched' || links.length || m.matchProof || m.broadcastDates?.length || m.broadcastKeys?.length)) ||
        m.videoId !== v.videoId || m.title !== v.title || m.channelId !== streamer.youtubeVodChannelId ||
        m.isPrivate || m.isUnlisted || m.isShort || m.withdrawn || m.managerLocked || m.agentStandaloneLocked ||
        m.broadcastStartAt || m.actualStartTime || m.officialSourceLinkVodId || m.verifiedIntervals?.length ||
        m.verifiedBroadcastDate || m.verifiedBroadcastDates?.length || isOffStreamReplayTitle(v.title) ||
        v.playbackStatus !== 'playable' || /합본|모음집|총집편|하이라이트|몰아보기|편집본/u.test(v.title) ||
        !Number.isSafeInteger(m.durationSeconds) || m.durationSeconds < 600 ||
        !(posted > previous && posted <= nowMs) || toKstDate(posted) !== v.publishedOn ||
        editSourceList(m.description)?.labelledDate !== date ||
        (m.explicitBroadcastDate && m.explicitBroadcastDate !== date) ||
        !await replayIsAvailable(store, streamer.channelId, v.videoId, [b.targetKey])) return;
    seconds += m.durationSeconds;
    previous = posted;
  }
  const span = (end-start)/1000;
  if (seconds >= span * 0.95 && seconds <= span) return {...session, proof:'dated_replay_episodes'};
}

function matchesSplitLength({b, parts, duration:total}, duration) {
  return parts.length > 1 && duration > b.durationSeconds &&
    Math.abs(duration-total) <= Math.min(600,total*0.025);
}

function replayDateLabels(description) {
  return [...description.matchAll(/^[ \t]*(?:생[ \t]*)?방송[ \t]*(?:일자?|날짜)[ \t]*:{1,2}[ \t]*(?:20)?(\d{2})([./-])[ \t]*(\d{1,2})\2[ \t]*(\d{1,2})[ \t]*$/gm)];
}

// A numbered file can be shorter than its chapter. Match the same guest
// list and part in a unique CHHEZ change, including the preceding night.
function guestChapter(video, meta, broadcasts, nowMs) {
  const guests = title => {
    const raw = /[(（]\s*(?:w\.|with\b|feat\.)\s*([^()（）]+)[)）]/iu.exec(title || '')?.[1];
    const names = raw?.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    return new Set(names).size >= 3 && names.join('').length >= 6 ? names.join(' ') : '';
  };
  const parts = title => [...String(title).matchAll(/(?:^|\s)([1-9]\d?)\s*부(?=\s|[:：]|$)/gu)].map(m=>+m[1]);
  const [number, extra] = parts(video.title);
  const cast = guests(video.title);
  if (!cast || !number || extra || meta.title !== video.title || meta.videoId !== video.videoId ||
      meta.channelId !== video.channelId || video.playbackStatus !== 'playable' ||
      meta.isShort || meta.isPrivate || meta.isUnlisted || meta.isApproximate || meta.publishedAtApproximate ||
      meta.actualStartTime || meta.broadcastStartAt || meta.officialSourceLinkVodId ||
      !Number.isSafeInteger(meta.durationSeconds) || meta.durationSeconds < 600 ||
      isOffStreamReplayTitle(video.title) || /합본|모음집|하이라이트|몰아보기|편집본/u.test(video.title)) return;
  const description = String(meta.description || '').normalize('NFKC');
  const [label, other] = replayDateLabels(description);
  if (!label || other || meta.actualEndTime ||
      /(?:원\s*)?방송\s*(?:일자?|날짜)\s*[:：]|chzzk\.naver\.com\/video\//iu.test(description.replace(label[0],''))) return;
  const date = fmtDateIso(2000 + Number(label[1]), Number(label[3]), Number(label[4]));
  const dates = extractYoutubeBroadcastClues({...video,description:''}).explicitDates;
  const posted = Date.parse(meta.publishedAt);
  if (!date || dates.length !== 1 || dates[0] !== date || !(posted <= nowMs) ||
      toKstDate(posted) !== video.publishedOn || (meta.explicitBroadcastDate && meta.explicitBroadcastDate !== date) ||
      meta.explicitDates?.some(d=>d!==date)) return;
  let match;
  for (const b of broadcasts) {
    if (b.broadcastDate > date || lastBroadcastDay(b.endAt,b.broadcastDate) < date) continue;
    const {historySource, changes} = b.details;
    if (historySource !== 'chhez' || !Array.isArray(changes) || !changes.length) return;
    for (const [i, change] of changes.entries()) {
      if (guests(change.title) !== cast) continue;
      const [part, other] = parts(change.title);
      if (other) return;
      if ((part || 1) !== number) continue;
      if (match || (!part && i !== 0)) return;
      const start = Date.parse(change.at);
      const end = Date.parse(changes[i+1]?.at || b.endAt);
      if (b.source !== 'chzzk_vod' || b.managerLocked || b.withdrawn || b.broadcastDate !== date ||
          !(start >= Date.parse(b.startAt) && end <= Date.parse(b.endAt) && posted >= end &&
            end - start >= meta.durationSeconds * 1000)) return;
      match = b;
    }
  }
  return match;
}

function replayChapterOrigin(sessions, date, video, duration, meta, nowMs) {
  const headings = [...(video.title || '').matchAll(/(?:^|\s)(\d{1,2})\s*부(?=\s|[:：])/gu)];
  if (headings.length > 1) {
    const dates = extractTitleDateCandidates(video.title, null);
    const posted = Date.parse(meta.publishedAt);
    if (headings.some((m,i) => Number(m[1]) !== i+1) || dates.length !== 1 || dates[0] !== date ||
        meta.title !== video.title || meta.actualStartTime || meta.broadcastStartAt || meta.isPrivate || meta.isUnlisted ||
        !Number.isSafeInteger(duration) || !(posted <= nowMs) || toKstDate(posted) !== video.publishedOn ||
        editSourceList(meta.description)) return null;
    // A previous night's broadcast is a competitor. Don't select an origin
    // if either clock could fit the full runtime within player rounding.
    const fits = sessions.filter(s => s.b.broadcastDate <= date && lastBroadcastDay(s.end, s.b.broadcastDate) >= date &&
      Math.abs(s.duration - duration) <= 5);
    const [session] = fits;
    if (fits.length !== 1 || !session.valid || session.b.broadcastDate !== date ||
        posted < Date.parse(session.end)) return null;
    const labels = headings.map((m,i) => video.title.slice(m.index + m[0].length, headings[i+1]?.index));
    return matchesChapterOrder(session, labels) ? { ...session, proof:'dated_replay_chapters' } : null;
  }
  const title = topicKey(video.title);
  const matches = [];
  for (const session of sessions) {
    const {b, parts, end, duration:total} = session;
    if (b.broadcastDate > date || lastBroadcastDay(end,b.broadcastDate) < date ||
        replayExceedsSource(duration,total)) continue;
    const split = matchesSplitLength(session,duration);
    const topic = parts.some(({detail}) => detail.historySource === 'chhez' &&
      Array.isArray(detail.changes) && detail.changes.some(change => {
        const category = topicKey(change?.category);
        return category.length >= 3 && /\p{L}/u.test(category) &&
          !/^(?:talk|미분류|종합게임|unknown|justchatting|저스트채팅|다시보기)$/.test(category) &&
          title.includes(category);
      }));
    if (topic || split) matches.push({session,split});
  }
  if (matches.length !== 1) return null;
  const {session,split} = matches[0];
  // A previous evening's session is a competitor, never an automatic date shift.
  if (!session.valid || session.b.broadcastDate !== date) return null;
  return { ...session, proof: split ? 'session_replay_duration' : 'dated_replay_category' };
}

// A main channel can also contain edits. Limit its fallback to a complete
// split session, corroborated by one CHHEZ stream and a dated public feed.
function mainChannelSplit(sessions, date, video, duration, meta, nowMs) {
  const dates = extractTitleDateCandidates(video.title, null);
  const posted = Date.parse(meta.publishedAt);
  if (dates.length !== 1 || dates[0] !== date || video.title !== meta.title ||
      !meta.publicationFromFeed || meta.isPrivate || meta.isUnlisted || meta.videoKind !== 'youtube_full_replay' ||
      meta.actualStartTime || meta.broadcastStartAt || editSourceList(meta.description) ||
      !Number.isSafeInteger(duration) || !(posted <= nowMs) || toKstDate(posted) !== video.publishedOn) return;
  const matches = sessions.filter(s => s.b.broadcastDate <= date && lastBroadcastDay(s.end,s.b.broadcastDate) >= date);
  if (matches.length !== 1) return;
  const match = replayChapterOrigin(matches, date, video, duration, meta, nowMs);
  if (match?.proof !== 'session_replay_duration' || posted < Date.parse(match.end)) return;
  const streamId = match.b.details.historyStreamId;
  if (!streamId || !match.parts.every(({detail,b}) =>
    detail.historySource === 'chhez' && detail.historyStreamId === streamId && duration > b.durationSeconds)) return;
  return {...match, proof:'main_channel_split'};
}

// The closing category can differ from the one being recorded. Only count
// a named category while that part of the stream overlaps the recording.
// CHHEZ changes are minute-granular. Title changes in the same category
// belong to one continuous block. A match identifies the session only.
function datedRecordingOrigin(records, video, heading, clock) {
  if (!heading || clock === null || (!clock && (video.actualStartTime || video.actualEndTime)) || video.isPrivate || video.isUnlisted ||
      video.publishedAtApproximate || video.isApproximate || !Number.isSafeInteger(video.durationSeconds)) return;
  const published = Date.parse(video.publishedAt);
  const tolerance = Math.min(120, video.durationSeconds * 0.02);
  if (heading.topic.length > 140) return;
  const words = heading.topic.match(/[\p{L}\p{N}]+/gu) || [];
  const prefixes = words.map((_, i) => topicKey(words.slice(0,i+1).join(' ')));
  const subject = topicKey(heading.topic.replace(/\s+(?:ep\.?\s*\d+|\d+(?:일차|화|회차))$/iu,''));
  const title = topicKey(video.title);
  let origin;
  for (const b of records) {
    if (b.date > heading.date || lastBroadcastDay(b.endAt, b.date) < heading.date) continue;
    const start = Date.parse(b.startAt);
    const end = Date.parse(b.endAt);
    if (start >= published) continue;
    const changes = b.details.changes;
    if (b.details.startAtApproximate || b.details.isApproximate || !(end > start) || b.details.historySource !== 'chhez' || !Array.isArray(changes) || !changes.length) return;
    const blocks = [];
    let previous = -Infinity;
    for (const c of changes) {
      const at = Date.parse(c?.at);
      const category = topicKey(c?.category);
      if (!category || !(start <= at && at < end && previous < at)) return;
      previous = at;
      if (category !== blocks.at(-1)?.category) blocks.push({at, category, titles:[]});
      blocks.at(-1).titles.push(topicKey(c.title));
    }
    for (const [i, block] of blocks.entries()) {
      const seconds = ((blocks[i+1]?.at ?? end) - block.at) / 1000;
      if (Math.abs(seconds - video.durationSeconds) > tolerance) continue;
      const {category, titles} = block;
      if (category.length < 3 || /^(?:talk|소통방송|저스트채팅|justchatting|종합게임|variety|\d+)$/u.test(category)) continue;
      // A shorter work name needs an exact word boundary and independent
      // agreement from both titles. Avoid substring collisions between sequels.
      const subtitle = prefixes.some(p => p.length >= 4 && category.startsWith(p) &&
        /[^\p{N}]/u.test(category[p.length] || '') && title.includes(p) && titles.some(t => t.includes(p)));
      const event = subject.length >= 5 && titles.some(t => t.startsWith(subject));
      if (!prefixes.includes(category) && !subtitle && !event) continue;
      if (clock && (clock !== b || Math.abs(Date.parse(video.actualStartTime)-block.at) > tolerance * 1000 ||
          Math.abs(recordingEnd(video, Date.parse(video.actualStartTime)) - (blocks[i+1]?.at ?? end)) > tolerance * 1000)) continue;
      if (origin || b.date !== heading.date || b.withdrawn || b.managerLocked ||
          b.source !== 'chzzk_vod' || b.targetKey !== 'chzzk:' + b.id ||
          !(published >= end && published - end <= 90 * DAY_MS)) return;
      origin = b;
    }
  }
  return origin;
}

function recordingDateMatches(video, dates, session, nowMs) {
  const last = lastBroadcastDay(session.endAt, session.date);
  for (const [,month,day] of (video.title + '\n' + (video.description || '')).matchAll(/(\d{1,2})월\s*(\d{1,2})일\s*(?:생)?방송/gu)) {
    if (![session.date,last].some(d => +d.slice(5,7) === +month && +d.slice(8) === +day)) return false;
  }
  if (dates.length) return dates.length === 1 && dates[0] >= session.date && dates[0] <= last;
  // An undated simulcast needs both recorded endpoints. Upload time and
  // player duration are not substitutes for a missing live clock.
  const start = Date.parse(video.actualStartTime), end = Date.parse(video.actualEndTime);
  if (!(end > start && end <= nowMs) || video.isApproximate || video.publishedAtApproximate ||
      video.explicitBroadcastDate || video.explicitDates?.length || video.broadcastStartAt ||
      replayExceedsSource(video.durationSeconds, (end-start)/1000) ||
      extractTitleDateCandidates(video.title, null).length ||
      extractTitleDateCandidates(video.description, null).length) return false;
  return Math.min(end,Date.parse(session.endAt)) - Math.max(start,Date.parse(session.startAt)) >= 0.9*(end-start);
}

function recordingTopicMatches(video, session) {
  const words = video.title.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const containsTopic = topic => words.some((word,i) => {
    let text = word;
    while (text.length < topic.length && i+1 < words.length) text += words[++i];
    return text === topic;
  });
  const start = Date.parse(video.actualStartTime);
  const end = recordingEnd(video, start);
  const until = Date.parse(session.endAt);
  const changes = (Array.isArray(session.details.changes) ? session.details.changes : [])
    .filter(c => c?.category && Date.parse(c.at) >= Date.parse(session.startAt) && Date.parse(c.at) < until)
    .sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
  if (!changes.length) changes.push({category:session.category, at:session.startAt});
  // A few seconds on either side of a category change are not evidence.
  // Accumulate overlaps so renaming a stream does not split the same game.
  let covered = 0;
  for (const [i,change] of changes.entries()) {
    const category = topicKey(change.category);
    if (category.length < 3 || /^(?:talk|소통|소통방송|저스트채팅|justchatting|종합게임|기타|variety|\d+)$/u.test(category) ||
        !containsTopic(category)) continue;
    covered += Math.max(0, Math.min(end,Date.parse(changes[i+1]?.at) || until) - Math.max(start,Date.parse(change.at)));
  }
  return covered >= Math.min(600_000, (end-start)/2);
}

export async function replayIsAvailable(store, channel, videoId, targets) {
  if (!channel || !targets.length) return false;
  const ids = [videoId, 'youtube:'+videoId, 'record:youtube_replay:'+videoId];
  const original = store.sqlite.prepare(`SELECT 1 FROM dayline_archive_videos v
    JOIN broadcast_records b ON b.source='chzzk_vod' AND b.record_id=v.video_id
    WHERE v.platform='chzzk' AND v.video_kind='chzzk_vod' AND v.video_id=? AND v.channel_id=?
      AND v.match_status IN ('verified','verified_broadcast') AND v.playback_status IN ('playable','restricted')
      AND NOT COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)
      AND NOT COALESCE(json_extract(v.metadata_json,'$.managerLocked'),0)`);
  for (const key of targets) {
    const id = /^chzzk:([0-9]+)$/.exec(key)?.[1];
    if (!id || !original.get(id, channel) || store.sqlite.prepare(
      'SELECT 1 FROM dayline_curations WHERE broadcast_key=? AND (manager_locked OR withdrawn OR curation_source=\'manager\')'
    ).get(key)) return false;
    ids.push(id, key, 'chzzk_vod:'+id, 'record:chzzk_vod:'+id);
  }
  const removed = store.sqlite.prepare("SELECT 1 FROM cva_dayline_availability_state WHERE availability_status='withdrawn' AND video_key IN (SELECT value FROM json_each(?))").get(JSON.stringify(ids));
  return !removed && !await isKeyWithdrawnByHash(store.DB,ids);
}

function isHostControlOrExcludedTarget(meta, { broadcastKey = '', vodId = '', replayId = '' } = {}) {
  const audit = meta?.reviewAudit;
  if (!audit || typeof audit !== 'object') return false;
  const ctrlBks = new Set(Array.isArray(audit.comparisonControlBroadcastKeys) ? audit.comparisonControlBroadcastKeys : []);
  const exclBks = new Set(Array.isArray(audit.excludedBroadcastKeys) ? audit.excludedBroadcastKeys : []);
  const ctrlIds = new Set(Array.isArray(audit.comparisonControlIds) ? audit.comparisonControlIds : []);
  const exclIds = new Set(Array.isArray(audit.excludedCandidateIds) ? audit.excludedCandidateIds : []);
  const roles = (audit.candidateRoles && typeof audit.candidateRoles === 'object') ? audit.candidateRoles : {};
  const check = (id, allowBk = false) => {
    if (!id) return false;
    const raw = String(id).trim();
    const bare = raw.includes(':') ? raw.split(':').slice(1).join(':') : raw;
    if (allowBk && (ctrlBks.has(raw) || exclBks.has(raw))) return true;
    if (ctrlIds.has(raw) || ctrlIds.has(bare) || exclIds.has(raw) || exclIds.has(bare)) return true;
    const role = roles[raw] || roles[bare];
    return role === 'comparison_control' || role === 'excluded';
  };
  return check(broadcastKey, true)
    || check(vodId ? `chzzk:${vodId}` : '', true)
    || check(vodId, false)
    || check(replayId ? `youtube:${replayId}` : '', false)
    || check(replayId, false);
}

export async function runVodMatchLite(store, options = {}) {
  const objectiveOnly = Boolean(options.objectiveOnly);
  const { evaluateStrictBroadcastVerification } = (await loadSharedEngine(options.rootDir)).collectorProvider;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const evidenceByVideoKey = options.evidenceByVideoKey || {};
  const { results: rawBroadcasts } = await store.DB.prepare(
    `SELECT source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt, details_json AS detailsJson, title, category
     FROM broadcast_records ORDER BY start_at ASC`
  ).all();
  const allBroadcasts = (rawBroadcasts || []).map((b) => {
    let details = {};
    try { details = JSON.parse(b.detailsJson || '{}') || {}; } catch { details = {}; }
    const clockKnown = details.clockKnown !== false && details.startApproximate !== true;
    const durationKnown = details.durationKnown !== false;
    const sMs = Date.parse(b.startAt);
    const eMs = Date.parse(b.endAt);
    const durationSeconds = durationKnown && Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs
      ? Math.round((eMs - sMs) / 1000)
      : (Number.isFinite(Number(details.knownDurationSeconds)) && Number(details.knownDurationSeconds) > 0 ? Math.round(Number(details.knownDurationSeconds)) : 0);
    return {
      ...b, details,
      clockKnown,
      durationKnown,
      broadcastDate: b.date,
      startedAt: clockKnown ? b.startAt : null,
      durationSeconds,
      withdrawn: details.withdrawn,
      managerLocked: details.managerLocked,
      categories: b.category ? [String(b.category)] : [],
      broadcastId: details.broadcastId || b.id,
      targetKey: details.broadcastId || (b.source === 'chzzk_vod' ? `chzzk:${details.originalVodId || b.id}` : ''),
      tierBTargetKey: details.broadcastId || (b.source === 'chzzk_vod' ? `chzzk:${details.originalVodId || b.id}` : (b.source && b.id ? `record:${b.source}:${b.id}` : '')),
      originalVodId: details.originalVodId || b.id,
    };
  });

  // A withdrawal must not turn an ambiguous day into an apparent single
  // match. Keep the occupied span for disambiguation, never for assignment.
  const withdrawn = allBroadcasts.filter(b => b.withdrawn);
  const broadcasts = allBroadcasts.filter(b => !b.withdrawn);
  const occupied = withdrawn.map(b => ({
    start: b.broadcastDate, end: lastBroadcastDay(b.endAt, b.broadcastDate), startMs: Date.parse(b.startAt),
  }));
  const touchesWithdrawal = date => occupied.some(span => span.start <= date && date <= span.end);

  const [{ results: videos }, { results: existingRelRows }, { results: verifiedIvRows }] = await Promise.all([
    store.DB.prepare(
      `SELECT platform, video_id AS videoId, channel_id AS channelId, title, video_kind AS videoKind, playback_status AS playbackStatus,
              match_status AS matchStatus, published_on AS publishedOn, metadata_json AS metadataJson
       FROM dayline_archive_videos
       WHERE COALESCE(playback_status, '') <> 'withdrawn'
         AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
       ORDER BY video_kind = 'youtube_full_replay' DESC`
    ).all(),
    store.DB.prepare(
      `SELECT video_id, local_date, relation, evidence FROM dayline_archive_relations
       WHERE platform = 'youtube' AND relation <> 'upload'`
    ).all(),
    store.DB.prepare(
      `SELECT DISTINCT edit_video_id FROM dayline_vodmatch_intervals
       WHERE edit_platform = 'youtube' AND status = 'verified' AND COALESCE(attribution_tier, '') <> 'held_media_mismatch'
       UNION SELECT source_video_id FROM dayline_vodmatch_intervals WHERE source_platform='youtube' AND status='verified'`
    ).all(),
  ]);

  const streamer = store.paths?.configPath && existsSync(store.paths.configPath)
    ? JSON.parse(await readFile(store.paths.configPath, 'utf8')).streamer : null;
  // Playback restrictions do not invalidate a public broadcast ID.
  // Link metadata only; keep the source's playback status and withdrawal guards.
  const vodChannels = new Map(videos.filter(v => v.platform === 'chzzk' && v.videoKind === 'chzzk_vod'
    && ['verified', 'verified_broadcast'].includes(v.matchStatus) && ['playable', 'restricted'].includes(v.playbackStatus))
    .map(v => [v.videoId, v.channelId]));
  const restrictedChzzkVodSet = new Set();
  for (const cv of videos) {
    if (cv.platform !== 'chzzk') continue;
    let cMeta = {};
    try { cMeta = JSON.parse(cv.metadataJson || '{}') || {}; } catch { cMeta = {}; }
    if (cv.playbackStatus === 'restricted' || cMeta.adult === true || Number(cMeta.ageLimit || 0) > 0) {
      restrictedChzzkVodSet.add(String(cv.videoId));
    }
  }
  const TIER_B_HARD_REJECT_RE = /비방(?:송|용)?|브이로그|\bvlog\b|숙제\s*영상|단독\s*(?:촬영|녹화|제작)|별도\s*(?:촬영|녹화)|티저|예고편|뮤직비디오|\bMV\b|\boriginal\s*song\b|\bofficial\s*mv\b|커버\s*곡|노래\s*커버|불렀|불러보|불러봤|노래방|karaoke|챌린지|\bchallenge\b|댄스|\bdance\b|안무|공지\s*영상|\bQ\s*&\s*A\b|모음집?|총정리|연말\s*결산|결산\s*영상|하이라이트\s*모음|핫클립\s*모음|\bcompilation\b/i;
  const TIER_B_GENERIC_CAT_RE = /^(?:talk|just\s*chatting|irl|소통|잡담|토크|저챗|종합\s*게임|게임|미분류|unknown|기타|노가리|라디오|음악|music)$/i;
  const TIER_B_STOPWORDS = new Set([
    '진짜', '정말', '너무', '완전', '오늘', '내일', '어제', '방송', '게임', '유튜브', '쇼츠', 'shorts',
    '다시보기', '편집', '편집본', '클립', '하이라이트', '핫클립', '라이브', '생방송', '치지직', '스트리머',
    '시청자', '레전드', '미쳤다', '실화', '결국', '갑자기', '아니', '근데', '이거', '저거', '그거', '이건',
    '여기', '거기', '누구', '무슨', '어떻게', '왜이래', '같이', '혼자', '함께', '처음', '마지막', '다시',
    '그냥', '일단', '바로', '계속', '제발', '잠깐', '잠시', '엄청', '대박', '역대급', '레전드급', '버튜버',
    'vtuber', 'full', 'live', 'clip', 'edit', 'vod', 'chzzk', 'youtube', 'new', 'the', 'and', 'for', 'with',
  ]);
  const streamerNameNorm = String(streamer?.name || '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const replayBracketTagsByTarget = new Map();
  for (const r of videos) {
    if (r.platform !== 'youtube' || r.videoKind !== 'youtube_full_replay') continue;
    const bracketMatches = [...String(r.title || '').matchAll(/[\[【]([^\]】]{2,60})[\]】]/g)];
    if (!bracketMatches.length) continue;
    const extracted = [];
    for (const m of bracketMatches) {
      for (const piece of m[1].split(/[+/|·]/)) {
        const clean = piece.normalize('NFKC').trim();
        if (!clean || clean.length < 2) continue;
        if (/^(?:20\d{2}|[1-9]\d)[.\-/]\d{1,2}[.\-/]\d{1,2}/.test(clean)) continue;
        if (/^\d+\s*(?:부|편|화|회|일차)$/.test(clean)) continue;
        if (TIER_B_GENERIC_CAT_RE.test(clean)) continue;
        extracted.push(clean);
      }
    }
    if (!extracted.length) continue;
    const rels = (existingRelRows || []).filter((rel) => rel.video_id === r.videoId && rel.relation === 'broadcast_replay');
    for (const rel of rels) {
      for (const tm of String(rel.evidence || '').matchAll(/target:(chzzk:[1-9]\d*)/g)) {
        if (!replayBracketTagsByTarget.has(tm[1])) replayBracketTagsByTarget.set(tm[1], new Set());
        for (const tag of extracted) replayBracketTagsByTarget.get(tm[1]).add(tag);
      }
    }
  }
  const getBroadcastCategoriesAll = (b) => {
    const out = new Set();
    const raw = [
      b?.category,
      ...(Array.isArray(b?.details?.changes) ? b.details.changes.map((c) => c?.category) : []),
      ...(b?.targetKey && replayBracketTagsByTarget.has(b.targetKey) ? [...replayBracketTagsByTarget.get(b.targetKey)] : []),
    ];
    for (const c of raw) {
      const s = String(c || '').normalize('NFKC').trim();
      if (!s || TIER_B_GENERIC_CAT_RE.test(s)) continue;
      out.add(s);
    }
    return [...out];
  };
  const extractDistinctiveTierBTokens = (text) => {
    const norm = String(text || '').normalize('NFKC').toLowerCase().replace(/#[^\s#]+/g, (m) => ` ${m.slice(1)} `);
    const toks = new Set();
    for (const m of norm.matchAll(/[a-z0-9\uac00-\ud7a3]{2,}/g)) {
      const t = m[0];
      if (t.length < 3 && !/[a-z]/.test(t)) continue;
      if (t.length < 2) continue;
      if (/^\d+$/.test(t)) continue;
      if (TIER_B_STOPWORDS.has(t)) continue;
      if (streamerNameNorm && t === streamerNameNorm) continue;
      toks.add(t);
    }
    return toks;
  };
  const matchOneCategoryPhrase = (catClean, textRaw) => {
    if (!catClean || TIER_B_GENERIC_CAT_RE.test(catClean)) return false;
    const textLower = String(textRaw || '').normalize('NFKC').toLowerCase();
    const catCompact = catClean.replace(/[:：\-–—·,!?.\s]+/g, '');
    if (catCompact.length < 2) return false;
    if (/^[a-z0-9]+$/.test(catCompact) && catCompact.length <= 4) {
      const exactRe = new RegExp(`(?<![a-z0-9])${catClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i');
      if (exactRe.test(textLower)) return true;
      const compactText = textLower.replace(/[\s\-_]+/g, '');
      const compactRe = new RegExp(`(?<![a-z0-9])${catCompact}(?![a-z0-9])`, 'i');
      return compactRe.test(compactText);
    }
    const textCompact = textLower.replace(/[:：\-–—·,!?.\s]+/g, '');
    if (catCompact.length >= 3) return textCompact.includes(catCompact);
    // 2-char Korean category allows attached Korean particles while blocking false substrings.
    const escCat = catCompact.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const josa = '(?:은|는|이|가|을|를|의|에|에서|도|만|랑|과|와|로|으로|부터|까지)?';
    const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escCat}${josa}(?:$|[^\\p{L}\\p{N}])`, 'u');
    return re.test(textLower);
  };
  const deriveCategoryStem = (catClean) => {
    let stem = catClean
      .replace(/\s*[:：\-–—]\s*.*$/, '')
      .replace(/\s*(?:리마스터|remastered|리아토마이즈드|황금\s*나무의\s*그림자|문제편|해답편|자유의\s*날개)\s*$/i, '')
      .replace(/\s*(?:[ivx]{1,4}|\d{1,2})$/i, '')
      .trim();
    const stemNoSpace = stem.replace(/\s+/g, '');
    const hangulCount = (stemNoSpace.match(/[\uac00-\ud7a3]/g) || []).length;
    const latinCount = (stemNoSpace.match(/[a-z]/g) || []).length;
    if ((hangulCount >= 2 && !TIER_B_GENERIC_CAT_RE.test(stem) && !TIER_B_STOPWORDS.has(stemNoSpace)) || latinCount >= 4) return stem;
    return '';
  };
  const matchCategoryInText = (catName, textRaw) => {
    const catClean = String(catName || '').normalize('NFKC').toLowerCase().trim();
    if (matchOneCategoryPhrase(catClean, textRaw)) return true;
    const stem = deriveCategoryStem(catClean);
    if (stem && stem !== catClean && matchOneCategoryPhrase(stem, textRaw)) return true;
    return false;
  };
  const isBroadcastAdultRestricted = (b) => {
    if (!b) return false;
    const vid = String(b.originalVodId || '').replace(/^chzzk:/, '');
    return Boolean(b.details?.adult === true || Number(b.details?.ageLimit || 0) > 0 || (vid && restrictedChzzkVodSet.has(vid)));
  };
  const hasPlayableLinkedYtReplay = new Set();
  for (const r of videos) {
    if (r.platform !== 'youtube' || r.videoKind !== 'youtube_full_replay' || r.playbackStatus !== 'playable') continue;
    const rels = (existingRelRows || []).filter((rel) => rel.video_id === r.videoId && rel.relation === 'broadcast_replay');
    for (const rel of rels) {
      for (const m of String(rel.evidence || '').matchAll(/target:(chzzk:[1-9]\d*)/g)) hasPlayableLinkedYtReplay.add(m[1]);
    }
  }
  const inferUniqueShortOrRestrictedOrigin = (v, meta, isShortItem) => {
    if (v.playbackStatus !== 'playable') return null;
    const rawTitle = String(v.title || '').trim();
    if (!rawTitle || TIER_B_HARD_REJECT_RE.test(rawTitle) || isStandaloneMusicOrOffstream(rawTitle)) return null;
    const pubDate = String(v.publishedOn || meta.publishedOn || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pubDate)) return null;
    const pubMs = Date.parse(String(meta.publishedAt || `${pubDate}T23:59:59+09:00`));
    const descFirst = String(meta.description || '').split(/\r?\n/, 2).join(' ').slice(0, 160);
    const clueText = `${rawTitle} ${descFirst}`;
    const videoTokens = extractDistinctiveTierBTokens(rawTitle);
    const weekdayMatch = rawTitle.match(/(월|화|수|목|금|토|일)요일/);
    const mdMatch = rawTitle.match(/(?<![\d.])(1[0-2]|0?[1-9])\s*[/월.]\s*(3[01]|[12]\d|0?[1-9])(?:일)?(?![\d.])/);
    const windowDays = isShortItem ? 7 : 14;
    const tierBKeyRe = isShortItem
      ? /^(?:chzzk:[1-9]\d*|record:[a-z0-9_-]+:[A-Za-z0-9_.:-]+)$/i
      : /^chzzk:[1-9]\d*$/;
    const effTierBKey = (b) => (isShortItem ? (b.targetKey || b.tierBTargetKey) : b.targetKey);
    const inWin = broadcasts.filter((b) => {
      const bKey = effTierBKey(b);
      if (!b.broadcastDate || !bKey || !tierBKeyRe.test(bKey)) return false;
      if (b.durationSeconds > 0 && b.durationSeconds < 1800) return false;
      const bMs = Date.parse(`${b.broadcastDate}T00:00:00Z`);
      const pMs = Date.parse(`${pubDate}T00:00:00Z`);
      if (!Number.isFinite(bMs) || !Number.isFinite(pMs)) return false;
      const lag = Math.round((pMs - bMs) / DAY_MS);
      if (lag < 0 || lag > windowDays) return false;
      if (b.clockKnown && Number.isFinite(pubMs) && Date.parse(b.startAt) > pubMs) return false;
      return true;
    });
    if (!inWin.length) return null;

    // Rule A (Shorts only): unique specific non-talk game/category in [pubDate - 7d, pubDate].
    if (isShortItem) {
      const catHits = [];
      for (const b of inWin) {
        const cats = getBroadcastCategoriesAll(b);
        const matchedCat = cats.find((cat) => matchCategoryInText(cat, clueText));
        if (matchedCat) catHits.push({ b, matchedCat });
      }
      if (catHits.length === 1 && !touchesWithdrawal(catHits[0].b.broadcastDate)) {
        const matchedKey = effTierBKey(catHits[0].b);
        return {
          broadcast: { ...catHits[0].b, targetKey: matchedKey },
          proof: 'short_unique_window_inferred',
          basis: `unique_game:${catHits[0].matchedCat}`,
        };
      }
    }

    // Rule B: unique distinctive topic token + 2nd independent clue.
    if (videoTokens.size > 0) {
      const tokenMatchesByBroadcast = new Map();
      for (const b of inWin) {
        const bKey = effTierBKey(b);
        const bText = `${b.title || ''} ${(Array.isArray(b.details?.changes) ? b.details.changes.map((c) => c?.title || '').join(' ') : '')} ${getBroadcastCategoriesAll(b).join(' ')}`;
        const bToks = extractDistinctiveTierBTokens(bText);
        const shared = [];
        for (const t of videoTokens) {
          if (bToks.has(t)) shared.push(t);
        }
        if (shared.length > 0) tokenMatchesByBroadcast.set(bKey, { b, bKey, shared });
      }
      const hits = [...tokenMatchesByBroadcast.values()];
      if (hits.length === 1) {
        const { b, bKey, shared } = hits[0];
        if (touchesWithdrawal(b.broadcastDate)) return null;
        const cats = getBroadcastCategoriesAll(b);
        const gameCorrob = cats.some((cat) => matchCategoryInText(cat, clueText));
        const bDayIdx = new Date(Date.parse(`${b.broadcastDate}T00:00:00Z`)).getUTCDay();
        const kstWeekdays = ['일', '월', '화', '수', '목', '금', '토'];
        const weekdayCorrob = Boolean(weekdayMatch && kstWeekdays[bDayIdx] === weekdayMatch[1]);
        const mdCorrob = Boolean(mdMatch && Number(mdMatch[1]) === Number(b.broadcastDate.slice(5, 7)) && Number(mdMatch[2]) === Number(b.broadcastDate.slice(8, 10)));
        const lag = Math.round((Date.parse(`${pubDate}T00:00:00Z`) - Date.parse(`${b.broadcastDate}T00:00:00Z`)) / DAY_MS);
        const twoTokensCorrob = shared.length >= 2;
        if (isShortItem && (gameCorrob || weekdayCorrob || mdCorrob || twoTokensCorrob)) {
          return {
            broadcast: { ...b, targetKey: bKey },
            proof: 'short_unique_window_inferred',
            basis: `unique_token:${shared.slice(0, 3).join(',')}`,
          };
        }
        if (!isShortItem && isBroadcastAdultRestricted(b) && !hasPlayableLinkedYtReplay.has(bKey) && (gameCorrob || weekdayCorrob || mdCorrob || twoTokensCorrob || lag <= 3)) {
          return {
            broadcast: { ...b, targetKey: bKey },
            proof: 'adult_vod_clue_inferred',
            basis: `adult_vod_unique_clue:${shared.slice(0, 3).join(',')}`,
          };
        }
      }
    }
    return null;
  };
  const conflicts = conflictingEpisodes(videos, streamer?.youtubeVodChannelId, allBroadcasts, nowMs);
  let replayIndex, sessions, episodes;
  const inferred = [];
  const nonUploadRelsByVideo = new Map();
  for (const r of existingRelRows || []) {
    if (!nonUploadRelsByVideo.has(r.video_id)) nonUploadRelsByVideo.set(r.video_id, []);
    nonUploadRelsByVideo.get(r.video_id).push(r);
  }
  const verifiedIntervalVideoIds = new Set((verifiedIvRows || []).map((r) => r.edit_video_id).filter(Boolean));
  const runTx = typeof store.withTransaction === 'function' ? (fn) => store.withTransaction(fn) : (fn) => fn();

  const verified = [];
  const candidates = [];
  const unmatched = [];

  for (const v of videos) {
    if (v.platform !== 'youtube') continue;
    const videoKey = `${v.platform}:${v.videoId}`;
    let meta = {};
    try { meta = JSON.parse(v.metadataJson || '{}'); } catch { meta = {}; }
    const videoRels = nonUploadRelsByVideo.get(v.videoId) || [];
    const editRels = videoRels.filter((r) => r.relation === 'broadcast_edit');
    const replayRels = videoRels.filter((r) => r.relation === 'broadcast_replay');
    const hasInterval = verifiedIntervalVideoIds.has(v.videoId);
    const isShort = v.videoKind === 'youtube_short' || Boolean(meta.isShort) || /\/shorts\//i.test(meta.url || '');

    if (meta.managerLocked || meta.withdrawn || v.matchStatus === 'held') {
      continue;
    }

    const priorEpisode = v.videoKind === 'youtube_full_replay' && meta.matchProof === 'recording_episode';
    const priorHeading = v.videoKind === 'youtube_full_replay' && meta.matchProof === 'recording_chapter';
    const priorClock = v.videoKind === 'youtube_full_replay' && meta.matchProof === 'recording_overlap';
    const priorOrderedReplay = v.videoKind === 'youtube_full_replay' &&
      ['dated_replay_chapters','dated_replay_episodes','main_channel_split','dated_guest_chapter'].includes(meta.matchProof);
    const priorTierBTargetRe = meta.matchProof === 'short_unique_window_inferred'
      ? /^strict_vodmatch_lite:short_unique_window_inferred target:(?:chzzk:[1-9]\d*|record:[a-z0-9_-]+:[A-Za-z0-9_.:-]+)$/i
      : /^strict_vodmatch_lite:adult_vod_clue_inferred target:chzzk:[1-9]\d*$/;
    const priorTierBInferred = !hasInterval && !meta.verifiedIntervals?.length && !meta.agentStandaloneLocked
      && ['short_unique_window_inferred', 'adult_vod_clue_inferred'].includes(String(meta.matchProof || ''))
      && videoRels.length === 1
      && videoRels[0].relation === 'broadcast_edit'
      && priorTierBTargetRe.test(String(videoRels[0].evidence || ''))
      && v.matchStatus === 'inferred';
    const priorChapter = !hasInterval && !meta.verifiedIntervals?.length && !meta.agentStandaloneLocked &&
      (meta.matchProof === 'chapter_context' || priorOrderedReplay || priorClock || priorHeading || priorEpisode) && videoRels.length === 1 &&
      videoRels[0].relation === (v.videoKind === 'youtube_edit' ? 'broadcast_edit' : 'broadcast_replay') &&
      videoRels[0].evidence?.startsWith(`strict_vodmatch_lite:${meta.matchProof} target:chzzk:`) &&
      /^strict_vodmatch_lite:[A-Za-z0-9_]+ target:chzzk:[1-9]\d*$/.test(videoRels[0].evidence) &&
      ['unmatched', 'inferred'].includes(v.matchStatus);
    const priorListed = videoRels.length === 1 && !hasInterval && !meta.verifiedIntervals?.length &&
      !meta.agentStandaloneLocked && meta.matchProof === 'listed_replay_link' &&
      editRels[0]?.evidence?.startsWith('strict_vodmatch_lite:listed_replay_link target:') &&
      ['unmatched','date_only','inferred'].includes(v.matchStatus);

    // Heal videos that already carry verified/llm broadcast_edit relations while match_status stayed unmatched/date_only.
    if (!priorChapter && !priorTierBInferred && !priorListed && v.matchStatus !== 'held' && ['unmatched', 'date_only', ''].includes(v.matchStatus) && editRels.length > 0 && !options.reverify && !evidenceByVideoKey[videoKey]) {
      const healedDates = [...new Set(editRels.map((r) => r.local_date).filter(Boolean))].sort();
      const isLlmOnly = editRels.every((r) => /llm_assist:/i.test(String(r.evidence || ''))) && !hasInterval;
      const hasListing = editRels.some(r => r.evidence?.startsWith('strict_vodmatch_lite:listed_replay_link'));
      const healedStatus = hasListing ? 'inferred' : healedDates.length > 1 ? 'multi_broadcast' : (isLlmOnly ? 'inferred' : 'verified_broadcast');
      const healedMeta = {
        ...meta,
        matchStatus: healedStatus,
        broadcastDates: healedDates,
        ...(isLlmOnly || hasListing ? { matchProof: meta.matchProof || (hasListing ? 'listed_replay_link' : 'llm_assist_high') } : {}),
      };
      await runTx(async () => {
        await store.DB.prepare(
          `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = ? AND video_id = ?`
        ).bind(healedStatus, JSON.stringify(healedMeta), v.platform, v.videoId).run();
      });
      if (healedStatus === 'inferred') {
        inferred.push({ videoKey, broadcastDate: healedDates[0], proof: healedMeta.matchProof });
      } else {
        verified.push({
          videoKey,
          broadcastDate: healedDates[0] || '',
          ...(healedDates.length > 1 ? { broadcastDates: healedDates } : {}),
          proof: healedMeta.matchProof || 'healed_existing_edit_relation',
        });
      }
      continue;
    }

    if (meta.agentStandaloneLocked && !options.reverify && !evidenceByVideoKey[videoKey]) {
      continue;
    }

    // Only migrate the first-link decision made by older versions of this
    // matcher. Preserve manager, agent, subtitle and pre-existing multi links.
    const legacyEdit = videoRels.length === 1 && editRels[0]?.evidence === 'strict_vodmatch_lite:official_source_link'
      && v.matchStatus === 'verified' && !meta.matchProof && !meta.broadcastDates?.length
      && !meta.broadcastKeys?.length && !meta.verifiedBroadcastDates?.length;
    let sources = v.videoKind === 'youtube_edit' && !hasInterval && !meta.verifiedIntervals?.length
      && !meta.agentStandaloneLocked && !evidenceByVideoKey[videoKey] && !meta.officialSourceLinkVodId
      && (!videoRels.length || legacyEdit || priorListed || priorChapter) ? editSourceList(meta.description, { allowRepeatedDate: true }) : null;
    if (priorListed && (!sources || sources.labelledDate) && !evidenceByVideoKey[videoKey]) {
      // Revoke the old inference atomically. A removed citation is not a date proof.
      sources = { invalid: true, ids: new Set(), youtube: new Set() };
    }

    const conflict = conflicts.get(v.videoId);
    const previousEpisode = conflict && videoRels.length === 1 && replayRels[0]?.local_date === conflict.original.date &&
      (!meta.verifiedBroadcastDate || meta.verifiedBroadcastDate === conflict.original.date) &&
      replayRels[0].evidence === 'strict_vodmatch_lite:explicit_stated_date target:' + conflict.original.targetKey &&
      v.matchStatus === 'verified' && !meta.matchProof && !meta.broadcastKeys?.length && !meta.broadcastDates?.length &&
      !hasInterval && !evidenceByVideoKey[videoKey] && replayRels[0];
    // Only supersede our own automatic date link when the real chapter
    // belongs to another stream that began on the labelled day.
    const oldDate = videoRels.length === 1 && v.matchStatus === 'verified' &&
      replayRels[0]?.evidence?.match(/^strict_vodmatch_lite:explicit_stated_date target:(chzzk:[1-9]\d*)$/)?.[1];
    const previousPart = oldDate && meta.verifiedBroadcastDate === replayRels[0].local_date &&
      !meta.matchProof && !meta.broadcastKeys?.length && !meta.broadcastDates?.length &&
      allBroadcasts.find(b=>b.targetKey === oldDate && b.date === meta.verifiedBroadcastDate && !b.managerLocked && !b.withdrawn);
    let chapter;
    if (!objectiveOnly && !isShort && v.videoKind === 'youtube_full_replay' && streamer?.youtubeVodChannelId && v.channelId === streamer.youtubeVodChannelId &&
        !hasInterval && !meta.verifiedIntervals?.length && !meta.verifiedBroadcastDates?.length &&
        !meta.agentStandaloneLocked && !evidenceByVideoKey[videoKey] &&
        (previousPart || (priorChapter && meta.matchProof === 'dated_guest_chapter') ||
          (!videoRels.length && v.matchStatus === 'unmatched' && !meta.verifiedBroadcastDate &&
            !meta.broadcastDates?.length && !meta.broadcastKeys?.length && !meta.matchProof))) {
      const origin = guestChapter(v,meta,allBroadcasts,nowMs);
      if (origin && (!previousPart || (previousPart.date < origin.date &&
          lastBroadcastDay(previousPart.endAt,previousPart.date) === origin.date)) &&
          await replayIsAvailable(store,streamer.channelId,v.videoId,previousPart ? [oldDate,origin.targetKey] : [origin.targetKey])) chapter = origin;
    }
    const effectivelyLocked = ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'].includes(v.matchStatus)
      && (videoRels.length > 0 || hasInterval || replayRels.length > 0);
    // Upgrade only the previous auto-generated, date-only replay evidence. Never
    // rewrite a manual decision, a verified interval or a multi-broadcast link.
    const legacyReplay = v.videoKind === 'youtube_full_replay' && v.matchStatus === 'verified'
      && !hasInterval && !meta.managerLocked && !meta.agentStandaloneLocked && !meta.matchProof
      && !meta.verifiedIntervals?.length && !meta.broadcastDates?.length && !meta.broadcastKeys?.length
      && videoRels.length === 1 && replayRels[0]?.evidence === 'strict_vodmatch_lite:explicit_stated_date'
      ? replayRels[0] : null;
    const weakReplay = v.videoKind === 'youtube_full_replay' && v.matchStatus === 'verified'
      && !hasInterval && !meta.agentStandaloneLocked && !meta.matchProof && !meta.verifiedIntervals?.length
      && !meta.broadcastDates?.length && !meta.broadcastKeys?.length && !meta.verifiedBroadcastDates?.length
      && videoRels.length === 1 && /^strict_vodmatch_lite:topic_duration_replay_pair(?: target:chzzk:[0-9]+)?$/.test(replayRels[0]?.evidence)
      ? replayRels[0] : null;
    if (effectivelyLocked && !chapter && !previousEpisode && !priorChapter && !legacyReplay && !weakReplay && !sources && !options.reverify && !evidenceByVideoKey[videoKey]) {
      const preservedDates = Array.isArray(meta.verifiedBroadcastDates) && meta.verifiedBroadcastDates.length
        ? meta.verifiedBroadcastDates
        : (Array.isArray(meta.broadcastDates) && meta.broadcastDates.length
            ? meta.broadcastDates
            : (meta.verifiedBroadcastDate ? [meta.verifiedBroadcastDate] : videoRels.map((r) => r.local_date).filter(Boolean)));
      if (v.matchStatus !== 'inferred') {
        verified.push({
          videoKey,
          broadcastDate: meta.verifiedBroadcastDate || preservedDates[0] || '',
          ...(preservedDates.length > 1 ? { broadcastDates: preservedDates } : {}),
          proof: meta.matchProof || 'existing_verified',
        });
      }
      continue;
    }
    const extracted = extractYoutubeBroadcastClues({
      ...v,
      ...meta,
      publishedOn: v.publishedOn || meta.publishedOn || '',
    }, v.videoKind === 'youtube_edit' ? sources : undefined);
    const manualEv = evidenceByVideoKey[videoKey] || {};
    const pubOnForWindow = v.publishedOn || meta.publishedOn || toKstDate(meta.publishedAt || '') || '';
    const pubMsForWindow = pubOnForWindow ? Date.parse(`${pubOnForWindow}T00:00:00Z`) : NaN;
    const withinWindow = (dt) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dt || '')) || !Number.isFinite(pubMsForWindow)) return false;
      const candMs = Date.parse(`${dt}T00:00:00Z`);
      const diff = Number.isFinite(candMs) ? Math.round((pubMsForWindow - candMs) / DAY_MS) : NaN;
      return Number.isFinite(diff) && diff >= 0;
    };
    const filteredExplicitDates = (
      manualEv.explicitDates
      || (extracted.explicitDates?.length ? extracted.explicitDates : (meta.explicitDates || (meta.explicitBroadcastDate ? [meta.explicitBroadcastDate] : [])))
    ).filter((d) => withinWindow(d));
    const ev = {
      ...extracted,
      officialSourceLinkVodId: manualEv.officialSourceLinkVodId || extracted.officialSourceLinkVodId || meta.officialSourceLinkVodId,
      explicitDates: filteredExplicitDates,
      verifiedIntervals: manualEv.verifiedIntervals || meta.verifiedIntervals,
      directProvenanceOnly: Boolean(objectiveOnly),
    };

    const videoForCheck = {
      ...v,
      ...meta,
      broadcastStartAt: manualEv.broadcastStartAt || ev.broadcastStartAt || meta.broadcastStartAt || meta.actualStartTime || null,
    };
    const verdict = evaluateStrictBroadcastVerification(
      videoForCheck,
      broadcasts,
      ev,
    );

    const withdrawnClue = !sources && occupied.length > 0 && (
      ev.explicitDates.some(touchesWithdrawal) ||
      (videoForCheck.broadcastStartAt && occupied.some(span =>
        Math.abs(Date.parse(videoForCheck.broadcastStartAt) - span.startMs) <= 60_000)) ||
      (v.videoKind === 'youtube_full_replay' && !ev.explicitDates.length &&
        extractTitleDateCandidates(v.title, null).some(touchesWithdrawal))
    );
    const ambiguousOrigin = !sources && (withdrawnClue || verdict.reason === 'AMBIGUOUS_ORIGIN_PROOF');
    if (!priorChapter && ambiguousOrigin) {
      candidates.push({ videoKey, reason: 'AMBIGUOUS_ORIGIN_PROOF' });
      continue;
    }
    let resolvedBroadcast = verdict.broadcastId
      ? broadcasts.find((b) => b.id === verdict.broadcastId)
      : null;
    let resolvedStatus = verdict.matchStatus;
    let resolvedRelation = verdict.relation;
    let resolvedProof = verdict.proof;
    let resolvedReason = verdict.reason;
    const resolvedDates = [];
    const isFullReplay = v.videoKind === 'youtube_full_replay' || v.videoKind === 'full_replay';

    const vDur = Number(meta.durationSeconds || 0);
    let overnight;
    if (!objectiveOnly && v.videoKind === 'youtube_full_replay' && !ambiguousOrigin && !hasInterval &&
        !meta.agentStandaloneLocked && !meta.verifiedIntervals?.length && !meta.verifiedBroadcastDates?.length &&
        !meta.isShort && !evidenceByVideoKey[videoKey] && !videoForCheck.broadcastStartAt && !ev.officialSourceLinkVodId &&
        ev.explicitDates.length === 1 && ev.explicitDates[0] === editSourceList(meta.description)?.labelledDate &&
        ((legacyReplay && legacyReplay.local_date === ev.explicitDates[0] &&
          (!meta.verifiedBroadcastDate || meta.verifiedBroadcastDate === legacyReplay.local_date)) ||
         (v.matchStatus === 'unmatched' && !videoRels.length && !meta.matchProof && !meta.verifiedBroadcastDate &&
          !meta.broadcastDates?.length && !meta.broadcastKeys?.length)) &&
        streamer?.channelId && streamer.youtubeVodChannelId && streamer.youtubeVodChannelId === v.channelId &&
        v.playbackStatus === 'playable' && meta.channelId === v.channelId && meta.videoId === v.videoId &&
        meta.title === v.title && Date.parse(meta.publishedAt) <= nowMs && toKstDate(meta.publishedAt) === pubOnForWindow) {
      const origin = overnightReplayOrigin(meta, allBroadcasts);
      if (origin && await replayIsAvailable(store, streamer.channelId, v.videoId, [origin.targetKey])) overnight = origin;
    }
    const isDedicatedReplayCh = Boolean(streamer?.youtubeVodChannelId && v.channelId === streamer.youtubeVodChannelId);
    const isExternalHistoryLowerBound = (b) => Boolean(b && b.source === 'collector' && (b.details?.historySource || /^history_/.test(String(b.id || ''))));
    const fitsHistoryReplayFallback = (b, dt) => {
      if (!(isFullReplay && isDedicatedReplayCh && ev.explicitDates?.length === 1 && b && dt && b.broadcastDate === dt && isExternalHistoryLowerBound(b))) return false;
      if (!(vDur >= 600 && vDur <= 86400) || touchesWithdrawal(b.broadcastDate)) return false;
      const lagDays = Number.isFinite(pubMsForWindow) ? Math.round((pubMsForWindow - Date.parse(`${b.broadcastDate}T00:00:00Z`)) / DAY_MS) : NaN;
      if (!Number.isFinite(lagDays) || lagDays < 0 || lagDays > 370) return false;
      return broadcasts.filter((x) => x.broadcastDate === b.broadcastDate).length === 1;
    };
    const invalidCarryover = isFullReplay && resolvedProof === 'explicit_stated_date' && resolvedBroadcast
      && (replayExceedsSource(vDur, resolvedBroadcast.durationSeconds)
        || (!ev.explicitDates.includes(resolvedBroadcast.broadcastDate)
          && !fitsContinuationDate(vDur, resolvedBroadcast.durationSeconds, v.title)));
    const historyCarryoverFallback = Boolean(
      invalidCarryover
      && ev.explicitDates.length === 1
      && resolvedBroadcast.broadcastDate === ev.explicitDates[0]
      && replayExceedsSource(vDur, resolvedBroadcast.durationSeconds)
      && fitsHistoryReplayFallback(resolvedBroadcast, ev.explicitDates[0]),
    );
    const detachCarryover = legacyReplay && invalidCarryover && !historyCarryoverFallback && ev.explicitDates.length === 1 &&
      resolvedBroadcast.broadcastDate === legacyReplay.local_date && resolvedBroadcast.durationSeconds > 0 && vDur > 0;
    let listed = false;
    const targetsByDate = new Map();
    const priorMainSplit = priorChapter && meta.matchProof === 'main_channel_split';
    const primaryReplay = isFullReplay && !streamer?.youtubeVodChannelId &&
      streamer?.youtubeChannelId && streamer.youtubeChannelId === v.channelId;
    // Never let a competing single file win by date alone on the *next*
    // refresh after a split-session inference has been withdrawn.
    let needsSplitCheck = false;
    if (!objectiveOnly && primaryReplay && !videoRels.length && ev.explicitDates.length === 1 &&
        !videoForCheck.broadcastStartAt && !ev.officialSourceLinkVodId && !hasInterval) {
      sessions ??= replaySessions(allBroadcasts);
      needsSplitCheck = sessions.some(s => s.b.broadcastDate === ev.explicitDates[0] && matchesSplitLength(s, vDur));
    }
    // A recording may begin before the stream or after a category change.
    // Independent clocks cannot certify a timestamp on the other platform.
    const clock = !objectiveOnly && isFullReplay && !hasInterval && !meta.verifiedIntervals?.length &&
      !evidenceByVideoKey[videoKey] && !ev.officialSourceLinkVodId ? recordingSession(meta, allBroadcasts) : undefined;
    const checkClock = clock !== undefined && (clock === null || (resolvedBroadcast && resolvedBroadcast !== clock) ||
      (resolvedProof !== 'exact_broadcast_start_at' && (priorClock || !resolvedBroadcast || invalidCarryover)));
    const checkEpisode = !objectiveOnly && conflict && !hasInterval && !evidenceByVideoKey[videoKey] && !ev.officialSourceLinkVodId &&
      !videoForCheck.broadcastStartAt && !meta.explicitBroadcastDate && !meta.explicitDates?.length &&
      (previousEpisode || (priorEpisode && priorChapter) || (!videoRels.length && v.matchStatus === 'unmatched' &&
        !meta.verifiedBroadcastDate && !meta.broadcastDates?.length && !meta.broadcastKeys?.length && !meta.matchProof)) &&
      await replayIsAvailable(store, streamer.channelId, v.videoId, [conflict.original.targetKey]);
    if (previousEpisode && !checkEpisode) continue;
    if (previousPart && chapter && (ev.officialSourceLinkVodId || checkEpisode)) continue;
    if (chapter && !ambiguousOrigin && !ev.officialSourceLinkVodId && !checkEpisode) {
      resolvedBroadcast = chapter;
      resolvedDates.push(chapter.date);
      targetsByDate.set(chapter.date,[chapter.targetKey]);
      resolvedStatus = 'inferred';
      resolvedProof = 'dated_guest_chapter';
      resolvedReason = null;
    } else if (ambiguousOrigin || ((priorMainSplit || needsSplitCheck) && !evidenceByVideoKey[videoKey])) {
      resolvedStatus = 'unverified_candidate';
      resolvedBroadcast = null;
      resolvedProof = null;
    } else if (checkEpisode || (priorEpisode && priorChapter && !evidenceByVideoKey[videoKey] && !ev.officialSourceLinkVodId && !clock)) {
      const next = checkEpisode && conflict.candidate;
      resolvedBroadcast = null;
      resolvedProof = null;
      resolvedStatus = 'unverified_candidate';
      resolvedReason = 'conflicting_episode_date';
      if (next && withinWindow(next.date) && await replayIsAvailable(store, streamer.channelId, v.videoId, [next.targetKey])) {
        resolvedDates.push(next.date);
        targetsByDate.set(next.date,[next.targetKey]);
        resolvedStatus = 'inferred';
        resolvedRelation = 'broadcast_replay';
        resolvedProof = 'recording_episode';
        resolvedReason = null;
      }
    } else if (checkClock || (priorClock && clock === undefined && !evidenceByVideoKey[videoKey])) {
      resolvedBroadcast = null;
      resolvedStatus = 'unverified_candidate';
      resolvedProof = null;
      resolvedReason = 'recording_clock_unresolved';
      if (clock && clock.source === 'chzzk_vod' && !meta.agentStandaloneLocked && !meta.isShort &&
          !meta.verifiedBroadcastDate && !meta.verifiedBroadcastDates?.length && !isOffStreamReplayTitle(v.title) &&
          (priorClock || (!videoRels.length && !meta.matchProof && !meta.broadcastKeys?.length && !meta.broadcastDates?.length)) &&
          (primaryReplay || (streamer?.youtubeVodChannelId && streamer.youtubeVodChannelId === v.channelId)) &&
          v.playbackStatus === 'playable' && meta.channelId === v.channelId && meta.videoId === v.videoId &&
          meta.title === v.title && Date.parse(meta.publishedAt) <= nowMs && Date.parse(meta.actualStartTime) <= nowMs &&
          !meta.isPrivate && !meta.isUnlisted && vDur >= 600 && withinWindow(clock.date) &&
          recordingDateMatches(meta, ev.explicitDates, clock, nowMs) &&
          recordingTopicMatches(meta, clock) && await replayIsAvailable(store, streamer.channelId, v.videoId, [clock.targetKey])) {
        resolvedBroadcast = clock;
        resolvedDates.push(clock.date);
        targetsByDate.set(clock.date, [clock.targetKey]);
        resolvedStatus = 'inferred';
        resolvedProof = 'recording_overlap';
        resolvedReason = null;
      }
    } else if (!objectiveOnly && sources?.labelledDate) {
      const date = sources.labelledDate;
      const matches = broadcasts.filter(b => b.broadcastDate <= date && date <= lastBroadcastDay(b.endAt, b.broadcastDate));
      const [origin] = matches;
      const hostConflict = Boolean(origin && isHostControlOrExcludedTarget(meta, { broadcastKey: origin.targetKey, vodId: origin.originalVodId }));
      if (!hostConflict && streamer?.youtubeChannelId && v.channelId === streamer.youtubeChannelId &&
          !touchesWithdrawal(date) && matches.length === 1 && origin.source === 'chzzk_vod' && origin.broadcastDate === date &&
          vodChannels.get(origin.originalVodId) === streamer.channelId && withinWindow(date) &&
          !/(합본|모음집|총집편|하이라이트)/u.test(v.title) &&
          (!ev.explicitDates.length || ev.explicitDates.every(d => d === date)) &&
          (!sources.repeatedDate || (v.playbackStatus === 'playable' && meta.videoId === v.videoId && meta.channelId === v.channelId &&
            meta.title === v.title && Date.parse(meta.publishedAt) <= nowMs && !videoForCheck.broadcastStartAt &&
            await confirmsRepeatedDate(store, streamer, origin, meta)))) {
        targetsByDate.set(date, [origin.targetKey]);
        resolvedDates.push(date);
      }
      resolvedStatus = resolvedDates.length ? 'verified' : ((hostConflict && v.matchStatus === 'unmatched') ? 'unmatched' : 'unverified_candidate');
      resolvedRelation = resolvedDates.length ? 'broadcast_edit' : ((hostConflict && v.matchStatus === 'unmatched') ? 'upload' : 'broadcast_edit');
      resolvedProof = hostConflict ? null : 'explicit_stated_date';
      resolvedReason = resolvedDates.length ? null : (hostConflict ? 'HOST_CONTROL_OR_EXCLUDED_CONFLICT' : 'AMBIGUOUS_ORIGIN_PROOF');
    } else if (sources) {
      let hostConflict = false;
      if (sources.youtube.size) {
        if (sources.ids.size) sources.invalid = true;
        for (const replay of sources.youtube) {
          if (sources.invalid) break;
          if (isHostControlOrExcludedTarget(meta, { replayId: replay })) {
            sources.invalid = true;
            hostConflict = true;
            break;
          }
          let id = await replaySource(store, replay, streamer, allBroadcasts, sources.positions.get(replay));
          if (!objectiveOnly && !id && sources.youtube.size === 1 && !legacyEdit && !sources.invalid &&
              streamer?.channelId && streamer.youtubeChannelId === v.channelId && v.playbackStatus === 'playable' &&
              !meta.verifiedBroadcastDate && !meta.verifiedBroadcastDates?.length &&
              (priorListed || (!meta.matchProof && !meta.broadcastKeys?.length && !meta.broadcastDates?.length))) {
            replayIndex ??= await readReplayIndex(store.paths, streamer.youtubeVodChannelId);
            id = await inferredReplayOrigin(store, replayIndex, v, meta, allBroadcasts, replay, streamer, sources);
            listed = Boolean(id);
            if (listed && (sources.dates.length > 1 || ev.explicitDates.length > 1)) sources.invalid = true;
          }
          if (id && isHostControlOrExcludedTarget(meta, { broadcastKey: `chzzk:${id}`, vodId: id, replayId: replay })) {
            sources.invalid = true;
            hostConflict = true;
          } else if (!id) {
            sources.invalid = true;
          } else {
            sources.ids.add(id);
          }
        }
      }
      if (streamer?.youtubeChannelId && v.channelId !== streamer.youtubeChannelId) sources.invalid = true;
      for (const id of sources.ids) {
        const check = id === ev.officialSourceLinkVodId ? verdict
          : evaluateStrictBroadcastVerification(videoForCheck, broadcasts, { ...ev, officialSourceLinkVodId: id });
        const origin = broadcasts.find(b => b.id === check.broadcastId);
        const date = origin?.broadcastDate;
        const targetConflict = isHostControlOrExcludedTarget(meta, { broadcastKey: origin?.targetKey || `chzzk:${id}`, vodId: id });
        if (targetConflict) hostConflict = true;
        if (sources.invalid || targetConflict || !origin || !withinWindow(date) || !matchesSourceDate(sources, id, origin)
            || (ev.explicitDates.length && !ev.explicitDates.some(d => d >= date && d <= lastBroadcastDay(origin.endAt, date)))
            || (streamer?.channelId && vodChannels.get(id) !== streamer.channelId)
            || (!sources.youtube.size && !sources.listed.has(id))) {
          targetsByDate.clear();
          break;
        }
        if (!targetsByDate.has(date)) targetsByDate.set(date, []);
        targetsByDate.get(date).push('chzzk:' + id);
      }
      resolvedDates.push(...[...targetsByDate.keys()].sort());
      resolvedStatus = resolvedDates.length ? (listed ? 'inferred' : 'verified') : ((hostConflict && v.matchStatus === 'unmatched') ? 'unmatched' : 'unverified_candidate');
      resolvedRelation = resolvedDates.length ? 'broadcast_edit' : ((hostConflict && v.matchStatus === 'unmatched') ? 'upload' : 'broadcast_edit');
      resolvedProof = resolvedDates.length ? (listed ? 'listed_replay_link' : 'official_source_link') : null;
      resolvedReason = resolvedDates.length ? null : (hostConflict ? 'HOST_CONTROL_OR_EXCLUDED_CONFLICT' : 'AMBIGUOUS_ORIGIN_PROOF');
    } else if (overnight) {
      resolvedBroadcast = overnight;
      resolvedDates.push(overnight.broadcastDate);
      targetsByDate.set(overnight.broadcastDate, [overnight.targetKey]);
      resolvedStatus = 'inferred';
      resolvedRelation = 'broadcast_replay';
      resolvedProof = 'overnight_replay_chapter';
      resolvedReason = null;
    } else if (historyCarryoverFallback) {
      const targetKey = resolvedBroadcast.tierBTargetKey || `record:collector:${resolvedBroadcast.id}`;
      resolvedDates.push(resolvedBroadcast.broadcastDate);
      targetsByDate.set(resolvedBroadcast.broadcastDate, [targetKey]);
      resolvedStatus = 'inferred';
      resolvedRelation = 'broadcast_replay';
      resolvedProof = 'explicit_date_history_replay';
      resolvedReason = null;
    } else if (invalidCarryover) {
      resolvedStatus = 'unverified_candidate';
      resolvedRelation = 'upload';
      resolvedReason = 'overnight_duration_mismatch';
      resolvedBroadcast = null;
      resolvedProof = null;
    } else if (isFullReplay && isOffStreamReplayTitle(v.title)) {
      resolvedStatus = 'unmatched';
      resolvedRelation = 'upload';
      resolvedBroadcast = null;
      resolvedProof = null;
      resolvedReason = 'offstream_replay';
    } else if (resolvedStatus === 'verified' && resolvedBroadcast) {
      if (withinWindow(resolvedBroadcast.broadcastDate)) {
        resolvedDates.push(resolvedBroadcast.broadcastDate);
      } else {
        resolvedStatus = 'unverified_candidate';
        resolvedRelation = 'upload';
        resolvedBroadcast = null;
        resolvedProof = null;
      }
    } else if (!objectiveOnly && !resolvedBroadcast && ev.explicitDates?.length >= 1) {
      const hasPartMarker = /(?:^|[\s([【_])(?:[1-9]\s*부|상편|하편|전편|후편|part\s*\d+|ep\.?\s*\d+)(?:$|[\s)\]】_])/i.test(String(v.title || ''));
      const spanOf = (b) => {
        const sDate = toKstDate(b.startAt) || b.broadcastDate;
        const eDate = lastBroadcastDay(b.endAt, sDate);
        return sDate && eDate && eDate >= sDate ? { start: sDate, end: eDate } : { start: b.broadcastDate, end: b.broadcastDate };
      };
      let usedHistoryReplayFallback = false;
      const passesReplayLengthGuard = (b, dt) => {
        if (!isFullReplay) return true;
        if (!(vDur > 0)) return false;
        if (replayExceedsSource(vDur, b.durationSeconds)) {
          if (fitsHistoryReplayFallback(b, dt)) {
            usedHistoryReplayFallback = true;
            return true;
          }
          return false;
        }
        const span = spanOf(b);
        if (span.end > span.start || hasPartMarker) return true;
        return !shortPartOfLongBroadcast(vDur || 0, b.durationSeconds);
      };
      // Check multi-date explicit matches & multi-day spans where each date resolves to one unambiguous main broadcast (>=30m).
      for (const dt of ev.explicitDates) {
        if (!withinWindow(dt)) continue;
        const dayMatches = broadcasts.filter((b) => {
          const span = spanOf(b);
          if (b.broadcastDate !== dt && isFullReplay && !fitsContinuationDate(vDur, b.durationSeconds, v.title)) return false;
          return (b.broadcastDate === dt || (span.start && span.end && dt >= span.start && dt <= span.end)) && passesReplayLengthGuard(b, dt);
        });
        // When yesterday's stream ran past midnight, prefer a unique same-day
        // start with an independently corroborating full replay length.
        if (isFullReplay && !hasPartMarker && dayMatches.length > 1 && vDur >= 1800) {
          const corroborated = dayMatches.filter(b => b.broadcastDate === dt &&
            b.source === 'chzzk_vod' && Math.abs(b.durationSeconds - vDur) <= Math.min(900, vDur * 0.04));
          if (corroborated.length === 1) {
            if (!resolvedDates.includes(dt)) resolvedDates.push(dt);
            if (!resolvedBroadcast) resolvedBroadcast = corroborated[0];
            continue;
          }
        }
        if (dayMatches.length === 1) {
          if (!resolvedDates.includes(dayMatches[0].broadcastDate)) resolvedDates.push(dayMatches[0].broadcastDate);
          if (!resolvedBroadcast) resolvedBroadcast = dayMatches[0];
        } else if (dayMatches.length > 1) {
          const major = dayMatches.filter((b) => {
            const s = Date.parse(b.startAt);
            const e = Date.parse(b.endAt);
            return Number.isFinite(s) && Number.isFinite(e) && (e - s) >= 1800_000;
          });
          if (major.length === 1) {
            if (!resolvedDates.includes(major[0].broadcastDate)) resolvedDates.push(major[0].broadcastDate);
            if (!resolvedBroadcast) resolvedBroadcast = major[0];
          }
        }
      }
      if (resolvedDates.length > 0) {
        if (usedHistoryReplayFallback && resolvedBroadcast && resolvedDates.length === 1 && isExternalHistoryLowerBound(resolvedBroadcast)) {
          const targetKey = resolvedBroadcast.tierBTargetKey || `record:collector:${resolvedBroadcast.id}`;
          targetsByDate.set(resolvedDates[0], [targetKey]);
          resolvedStatus = 'inferred';
          resolvedRelation = 'broadcast_replay';
          resolvedProof = 'explicit_date_history_replay';
          resolvedReason = null;
        } else {
          resolvedStatus = 'verified';
          resolvedRelation = isFullReplay ? 'broadcast_replay' : 'broadcast_edit';
          resolvedProof = resolvedDates.length > 1 ? 'explicit_multi_dates' : 'explicit_stated_date';
        }
      }
    } else if (!objectiveOnly && isFullReplay && !priorHeading && !resolvedBroadcast && (!ev.explicitDates || ev.explicitDates.length === 0)) {
      const paired = pairReplayToBroadcast({
        videoId: v.videoId, description: meta.description,
        publishedAtApproximate: meta.publishedAtApproximate || meta.isApproximate,
        title: v.title || '',
        publishedOn: pubOnForWindow,
        publishedAt: meta.publishedAt || null,
        startAt: meta.broadcastStartAt || meta.actualStartTime || null,
        durationSeconds: Number(meta.durationSeconds || 0),
      }, broadcasts);
      if (paired?.broadcast?.date && withinWindow(paired.broadcast.date)) {
        resolvedBroadcast = paired.broadcast;
        resolvedDates.push(paired.broadcast.date);
        resolvedStatus = 'verified';
        resolvedRelation = 'broadcast_replay';
        resolvedProof = paired.explicitDate ? 'explicit_stated_date' : 'topic_duration_replay_pair';
      } else {
        const hasPartMark = /(?:^|[\s([【_])(?:[1-9]\s*부|상편|하편|전편|후편|part\s*\d+|ep\.?\s*\d+)(?:$|[\s)\]】_])/i.test(String(v.title || ''));
        const isDedicatedReplayCh = Boolean(streamer?.youtubeVodChannelId && v.channelId === streamer.youtubeVodChannelId);
        if (isDedicatedReplayCh && !hasPartMark && !isOffStreamReplayTitle(v.title) && vDur >= 600 && pubOnForWindow) {
          const replayTitleNorm = String(v.title || '').normalize('NFKC').toLowerCase();
          const claimedVerifiedByOtherReplay = new Set();
          for (const rv of videos) {
            if (rv.videoId === v.videoId || rv.videoKind !== 'youtube_full_replay') continue;
            if (!['verified', 'verified_broadcast'].includes(rv.matchStatus)) continue;
            for (const rel of (nonUploadRelsByVideo.get(rv.videoId) || [])) {
              if (rel.relation !== 'broadcast_replay') continue;
              for (const tm of String(rel.evidence || '').matchAll(/(?:^|\s)target:(\S+)/g)) {
                if (tm[1]) claimedVerifiedByOtherReplay.add(tm[1]);
              }
            }
          }
          const inLagWindow = allBroadcasts.filter((b) => {
            if (!b?.broadcastDate || !(b.durationSeconds >= 600)) return false;
            if (claimedVerifiedByOtherReplay.has(b.targetKey)) return false;
            if (touchesWithdrawal(b.broadcastDate) || !withinWindow(b.broadcastDate)) return false;
            const lag = Math.round((Date.parse(`${pubOnForWindow}T00:00:00Z`) - Date.parse(`${b.broadcastDate}T00:00:00Z`)) / DAY_MS);
            if (!Number.isFinite(lag) || lag < 0 || lag > 10) return false;
            if (meta.publishedAt && b.startAt && publishedBeforeStart(meta.publishedAt, b.startAt)) return false;
            // Reject obvious category conflict when replay title explicitly names a different game/category.
            const bCats = getBroadcastCategoriesAll(b);
            if (bCats.length > 0) {
              const bMatchesTitle = bCats.some((c) => {
                const cn = c.toLowerCase().replace(/\s+/gu, '');
                return cn.length >= 2 && replayTitleNorm.replace(/\s+/gu, '').includes(cn);
              });
              if (!bMatchesTitle) {
                const otherCats = [...new Set(allBroadcasts
                  .filter((o) => o !== b && o.broadcastDate >= b.broadcastDate)
                  .flatMap((o) => getBroadcastCategoriesAll(o)))];
                const hitsOtherDistinctCat = otherCats.some((oc) => {
                  const ocn = oc.toLowerCase().replace(/\s+/gu, '');
                  return ocn.length >= 3 && !bCats.some((bc) => bc.toLowerCase().replace(/\s+/gu, '') === ocn)
                    && replayTitleNorm.replace(/\s+/gu, '').includes(ocn);
                });
                if (hitsOtherDistinctCat) return false;
              }
            }
            return true;
          }).map((b) => {
            const absDiff = Math.abs(Number(b.durationSeconds) - vDur);
            const relDiff = absDiff / Math.max(Number(b.durationSeconds), vDur);
            return { b, absDiff, relDiff };
          });
          const qualifying = inLagWindow.filter((c) => c.relDiff <= 0.03 || c.absDiff <= 300);
          if (qualifying.length === 1) {
            const winner = qualifying[0];
            const winnerTargetKey = winner.b.targetKey || winner.b.tierBTargetKey || '';
            const others = inLagWindow.filter((c) => c.b !== winner.b);
            const wellSeparated = others.every((o) => o.relDiff >= 0.20 && (o.relDiff - winner.relDiff) >= 0.20);
            const curLocked = winnerTargetKey && store.sqlite.prepare(
              "SELECT 1 FROM dayline_curations WHERE broadcast_key=? AND (manager_locked OR withdrawn OR curation_source='manager')",
            ).get(winnerTargetKey);
            const canLinkTarget = Boolean(winnerTargetKey) && !winner.b.withdrawn && !winner.b.managerLocked && !curLocked && (
              winner.b.source === 'chzzk_vod' || /^chzzk:[1-9]\d*$/.test(winnerTargetKey)
                ? await replayIsAvailable(store, streamer.channelId, v.videoId, [winnerTargetKey])
                : true
            );
            if (wellSeparated && canLinkTarget) {
              resolvedBroadcast = winner.b;
              resolvedDates.push(winner.b.broadcastDate);
              targetsByDate.set(winner.b.broadcastDate, [winnerTargetKey]);
              resolvedStatus = 'inferred';
              resolvedRelation = 'broadcast_replay';
              resolvedProof = 'session_replay_duration';
              resolvedReason = null;
            }
          }
        }
      }
    }

    if (!objectiveOnly && isFullReplay && !checkEpisode && !ambiguousOrigin && !resolvedDates.length && !resolvedBroadcast &&
        ((priorChapter && priorOrderedReplay) || (v.matchStatus === 'unmatched' && !videoRels.length &&
          !meta.matchProof && !meta.broadcastDates?.length && !meta.broadcastKeys?.length)) &&
        !hasInterval && !meta.verifiedBroadcastDate && !meta.verifiedBroadcastDates?.length && !meta.verifiedIntervals?.length &&
        !ev.broadcastStartAt && !ev.officialSourceLinkVodId && ev.explicitDates.length === 1 &&
        !meta.isShort && v.playbackStatus === 'playable' && meta.videoId === v.videoId &&
        streamer?.channelId && (primaryReplay || streamer.youtubeVodChannelId === v.channelId) && meta.channelId === v.channelId &&
        vDur >= 600 && !isOffStreamReplayTitle(v.title) &&
        !/(?:합본|모음집|총집편|하이라이트|몰아보기|편집본)/u.test(v.title)) {
      sessions ??= replaySessions(allBroadcasts);
      const [date] = ev.explicitDates;
      let match;
      if (primaryReplay) {
        match = mainChannelSplit(sessions, date, v, vDur, meta, nowMs);
      } else if (!priorMainSplit) {
        episodes ??= episodeGroups(videos, streamer.youtubeVodChannelId);
        const group = episodes.get(v.videoId);
        if (group) {
          match = await numberedReplayOrigin(store, streamer, sessions, date, group, nowMs, nonUploadRelsByVideo);
        } else if (meta.matchProof !== 'dated_replay_episodes') {
          match = replayChapterOrigin(sessions, date, v, vDur, meta, nowMs);
        }
      }
      if (match && Date.parse(match.end) <= nowMs && !publishedBeforeStart(meta.publishedAt, match.b.startAt) &&
          await replayIsAvailable(store, streamer.channelId, v.videoId, match.parts.map(({b}) => b.targetKey))) {
        resolvedDates.push(date);
        targetsByDate.set(date,[match.b.targetKey]);
        resolvedStatus = 'inferred';
        resolvedProof = match.proof;
      }
    }

    const officialChannel = isFullReplay ? streamer?.youtubeVodChannelId : streamer?.youtubeChannelId;
    const heading = isFullReplay && !resolvedDates.length && (!priorChapter || priorHeading) &&
      replayDescriptionHeading(meta.description, v.title);
    const consistentDates = dates => !dates?.length || (dates.length === 1 && heading?.date === dates[0]);
    if (!objectiveOnly && !checkEpisode && !priorEpisode && !resolvedDates.length && !resolvedBroadcast && !sources && !hasInterval && !ambiguousOrigin &&
        (!isFullReplay || !editSourceList(meta.description)) &&
        (priorChapter || (weakReplay && heading) || (v.matchStatus === 'unmatched' && !videoRels.length &&
          !meta.matchProof && !meta.broadcastDates?.length && !meta.broadcastKeys?.length)) &&
        (!meta.verifiedBroadcastDate || weakReplay?.local_date === meta.verifiedBroadcastDate) &&
        !meta.verifiedBroadcastDates?.length && !meta.verifiedIntervals?.length && !meta.agentStandaloneLocked && !meta.managerLocked &&
        !evidenceByVideoKey[videoKey] && (!videoForCheck.broadcastStartAt || (heading && clock && !meta.broadcastStartAt)) &&
        !ev.officialSourceLinkVodId && consistentDates(ev.explicitDates) && consistentDates(extracted.explicitDates) &&
        !meta.explicitBroadcastDate && !meta.explicitDates?.length &&
        (isFullReplay || v.videoKind === 'youtube_edit') && !meta.isShort &&
        v.playbackStatus === 'playable' && meta.videoId === v.videoId && meta.title === v.title &&
        streamer?.channelId && officialChannel && v.channelId === officialChannel && meta.channelId === officialChannel &&
        vDur >= (isFullReplay ? 600 : 60) && !isOffStreamReplayTitle(v.title) &&
        Date.parse(meta.publishedAt) <= nowMs && toKstDate(meta.publishedAt) === pubOnForWindow) {
      const b = heading || priorHeading ? datedRecordingOrigin(allBroadcasts, meta, heading, clock)
        : chapterContextOrigin(allBroadcasts, meta, isFullReplay);
      if (b && withinWindow(b.broadcastDate) &&
          await replayIsAvailable(store, streamer.channelId, v.videoId, [b.targetKey])) {
        resolvedDates.push(b.broadcastDate);
        targetsByDate.set(b.broadcastDate, [b.targetKey]);
        resolvedStatus = 'inferred';
        resolvedRelation = isFullReplay ? 'broadcast_replay' : 'broadcast_edit';
        resolvedProof = heading ? 'recording_chapter' : 'chapter_context';
      }
    }

    // Hold >=180d delayed uploads matching only via title text unless verified by VTT intervals, official source link, or LLM assist.
    const isTextOnlyEdit = !isFullReplay
      && v.videoKind === 'youtube_edit'
      && !hasInterval
      && !ev.officialSourceLinkVodId && !sources?.youtube.size
      && !ev.verifiedIntervals?.length
      && meta.matchProof !== 'llm_assist_high';
    if (resolvedStatus === 'verified' && isTextOnlyEdit && resolvedDates.some((d) => {
      const cMs = Date.parse(`${d}T00:00:00Z`);
      return Number.isFinite(pubMsForWindow) && Number.isFinite(cMs) && Math.round((pubMsForWindow - cMs) / DAY_MS) >= 180;
    })) {
      resolvedStatus = 'unverified_candidate';
      resolvedRelation = 'upload';
      resolvedBroadcast = null;
      resolvedDates.length = 0;
      resolvedProof = null;
      resolvedReason = 'delayed_upload_180d';
    }

    const allowShortExplicit = Boolean(
      isShort
      && streamer?.includeShorts !== false
      && v.playbackStatus === 'playable'
      && !ambiguousOrigin
      && (ev.officialSourceLinkVodId
        || (ev.explicitDates?.length === 1
          && broadcasts.filter((b) => b.broadcastDate === ev.explicitDates[0]).length === 1)),
    );
    let tierBInferredMatch = null;
    if (
      !isFullReplay
      && (!resolvedDates.length || (isShort && !allowShortExplicit))
      && (!videoRels.length || priorTierBInferred)
      && !hasInterval
      && !meta.verifiedIntervals?.length
      && !meta.agentStandaloneLocked
      && (!isShort || streamer?.includeShorts !== false)
    ) {
      tierBInferredMatch = inferUniqueShortOrRestrictedOrigin(v, meta, isShort);
    }
    const useTierBInferred = Boolean(tierBInferredMatch?.broadcast?.broadcastDate && tierBInferredMatch?.broadcast?.targetKey);
    const shortBlocked = isShort && !allowShortExplicit && !useTierBInferred;
    if (useTierBInferred) {
      resolvedStatus = 'inferred';
      resolvedRelation = 'broadcast_edit';
      resolvedBroadcast = tierBInferredMatch.broadcast;
      resolvedDates.length = 0;
      resolvedDates.push(tierBInferredMatch.broadcast.broadcastDate);
      targetsByDate.clear();
      targetsByDate.set(tierBInferredMatch.broadcast.broadcastDate, [tierBInferredMatch.broadcast.targetKey]);
      resolvedProof = tierBInferredMatch.proof;
      resolvedReason = tierBInferredMatch.basis;
    }
    const verifiedDate = (!shortBlocked && resolvedDates[0]) ? resolvedDates[0] : '';
    const dbMatchStatus = (!shortBlocked && ['verified','inferred'].includes(resolvedStatus)) ? resolvedStatus : 'unmatched';
    if (previousPart && chapter && (dbMatchStatus !== 'inferred' || verifiedDate !== chapter.date ||
        resolvedProof !== 'dated_guest_chapter')) continue;
    if (legacyReplay && !overnight && !detachCarryover && !options.reverify && !evidenceByVideoKey[videoKey] &&
        (resolvedDates.length !== 1 || verifiedDate !== legacyReplay.local_date)) {
      verified.push({ videoKey, broadcastDate: legacyReplay.local_date, proof: 'existing_verified' });
      continue;
    }
    const nextMeta = {
      ...meta,
      matchStatus: dbMatchStatus,
      ...(!shortBlocked && resolvedStatus === 'verified' && verifiedDate ? { verifiedBroadcastDate: verifiedDate } : {}),
      ...(!shortBlocked && resolvedStatus === 'verified' && resolvedDates.length > 1 ? { verifiedBroadcastDates: resolvedDates } : {}),
    };

    await runTx(async () => {
      if ((priorChapter || priorTierBInferred) && !resolvedDates.includes(videoRels[0].local_date)) {
        const old = videoRels[0];
        await store.DB.prepare(`DELETE FROM dayline_archive_relations
          WHERE platform='youtube' AND video_id=? AND relation=? AND local_date=? AND evidence=?`)
          .bind(v.videoId, old.relation, old.local_date, old.evidence).run();
      }
      if (priorListed || priorChapter || priorTierBInferred) {
        delete nextMeta.matchProof;
        delete nextMeta.listedReplayId;
        delete nextMeta.broadcastKeys;
        delete nextMeta.broadcastDates;
      }
      if (dbMatchStatus === 'inferred') {
        nextMeta.matchProof = resolvedProof;
        if (listed) [nextMeta.listedReplayId] = sources.youtube;
        nextMeta.broadcastDates = resolvedDates;
        nextMeta.broadcastKeys = targetsByDate.get(verifiedDate);
      }
      if ((priorListed || (sources && legacyEdit)) && !resolvedDates.includes(editRels[0].local_date)) {
        await store.DB.prepare(`DELETE FROM dayline_archive_relations
          WHERE platform='youtube' AND video_id=? AND relation='broadcast_edit' AND local_date=? AND evidence=?`)
          .bind(v.videoId, editRels[0].local_date, editRels[0].evidence).run();
        if (!verifiedDate) delete nextMeta.verifiedBroadcastDate;
      }
      const obsoleteReplay = previousPart && chapter ? replayRels[0]
        : (overnight || detachCarryover) ? legacyReplay : previousEpisode || weakReplay;
      if (obsoleteReplay && !resolvedDates.includes(obsoleteReplay.local_date)) {
        await store.DB.prepare(`DELETE FROM dayline_archive_relations
          WHERE platform='youtube' AND video_id=? AND relation='broadcast_replay' AND local_date=? AND evidence=?`)
          .bind(v.videoId, obsoleteReplay.local_date, obsoleteReplay.evidence).run();
        if (dbMatchStatus !== 'verified' || !verifiedDate) delete nextMeta.verifiedBroadcastDate;
        if (resolvedDates.length < 2) delete nextMeta.verifiedBroadcastDates;
      }
      await store.DB.prepare(
        `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = ? AND video_id = ?`
      ).bind(dbMatchStatus, JSON.stringify(nextMeta), v.platform, v.videoId).run();

      if (dbMatchStatus !== 'unmatched' && resolvedDates.length > 0) {
        const relation = isFullReplay
          ? 'broadcast_replay'
          : (resolvedRelation || 'broadcast_edit');
        const replayTarget = isFullReplay && resolvedDates.length === 1 && /^chzzk:[1-9]\d*$/.test(resolvedBroadcast?.targetKey)
          ? resolvedBroadcast.targetKey : '';
        for (const dStr of resolvedDates) {
          const keys = targetsByDate.get(dStr) || (replayTarget ? [replayTarget] : []);
          const target = keys.map(key => ' target:' + key).join('');
          await store.DB.prepare(`
            INSERT INTO dayline_archive_relations
              (platform, video_id, local_date, relation, source_url, evidence)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET
              evidence = excluded.evidence
          `).bind(
            v.platform,
            v.videoId,
            dStr,
            relation,
            String(meta.url || `https://www.youtube.com/watch?v=${v.videoId}`),
            `strict_vodmatch_lite:${resolvedProof}${target}`,
          ).run();
        }
      }
    });

    if (!shortBlocked && resolvedStatus === 'verified' && resolvedDates.length > 0) {
      verified.push({ videoKey, broadcastDate: verifiedDate, broadcastDates: resolvedDates, proof: resolvedProof });
    } else if (dbMatchStatus === 'inferred') {
      inferred.push({ videoKey, broadcastDate: verifiedDate, proof: resolvedProof });
    } else if (resolvedStatus === 'unmatched' && resolvedReason === 'offstream_replay') {
      unmatched.push({ videoKey, reason: resolvedReason });
    } else if (resolvedStatus === 'unverified_candidate' || verdict.matchStatus === 'unverified_candidate' || verdict.matchStatus === 'candidate') {
      candidates.push({ videoKey, reason: resolvedReason });
    } else {
      unmatched.push({ videoKey, reason: resolvedReason });
    }
  }

  return {
    verifiedCount: verified.length,
    inferredCount: inferred.length,
    inferred,
    candidateCount: candidates.length,
    unmatchedCount: unmatched.length,
    verified,
    candidates,
    unmatched,
    retentionCutoffMs: nowMs - THIRTY_DAYS_MS,
  };
}

export async function computeAndSaveQuantitativeCurations(store, {
  channelId = 'streamer',
  nowMs = Date.now(),
  workspaceDir = '',
  rootDir = undefined,
  scoringProfile = null,
} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  const engine = await loadSharedEngine(rootDir);
  const {
    computeConcaveAnnualKeyBudget,
    normalizeScoringProfile,
    scoreAdaptiveMetricCohort,
    scoreBroadcastOpenTailCohort,
    scoreEditOpenTailCohort,
    scoreShortOpenTailCohort,
  } = engine.adaptiveScoring;
  const { detectTextCategories, extractTimestampChapterCategories, canonicalCategory } = engine.categoryAliases || {};
  let loadedProfile = scoringProfile;
  let streamerDisplayName = '';
  if (workspaceDir) {
    const wsPaths = resolveWorkspacePaths(workspaceDir);
    if (!loadedProfile) {
      const profilePath = join(wsPaths.channelPackDir, 'scoring-profile.json');
      if (existsSync(profilePath)) {
        try { loadedProfile = JSON.parse(await readFile(profilePath, 'utf8')); } catch { loadedProfile = null; }
      }
    }
    if (existsSync(wsPaths.configPath)) {
      try { streamerDisplayName = String(JSON.parse(await readFile(wsPaths.configPath, 'utf8'))?.streamer?.name || '').trim(); } catch { streamerDisplayName = ''; }
    }
  }
  const activeProfile = normalizeScoringProfile(loadedProfile);

  const { results: records } = await store.DB.prepare(
    `SELECT source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
            details_json AS detailsJson, title, category
     FROM broadcast_records
     WHERE ended_ms <= ? AND COALESCE(json_extract(details_json, '$.withdrawn'), 0) <> 1
     ORDER BY start_at ASC`
  ).bind(nowMs).all();

  if (!records?.length) return { evaluated: 0, keyCount: 0, preservedLocked: 0 };

  const { results: chzzkObs } = await store.DB.prepare(`
    SELECT o.video_id, o.view_count, o.observed_at
    FROM (
      SELECT video_id, view_count, observed_at,
        ROW_NUMBER() OVER (PARTITION BY platform, video_id ORDER BY (CASE WHEN COALESCE(view_count, 0) > 0 THEN 1 ELSE 0 END) DESC, observed_at DESC) AS rn
      FROM dayline_video_observations WHERE platform = 'chzzk'
    ) o WHERE o.rn = 1
  `).all();
  const chzzkObsByNo = new Map(
    (chzzkObs || []).map((r) => [
      String(r.video_id),
      {
        views: Number.isFinite(Number(r.view_count)) ? Number(r.view_count) : null,
        observedAt: r.observed_at || null,
      },
    ]),
  );

  const { results: ytObs } = await store.DB.prepare(`
    SELECT o.video_id, o.view_count, o.like_count, o.observed_at
    FROM (
      SELECT video_id, view_count, like_count, observed_at,
        ROW_NUMBER() OVER (PARTITION BY platform, video_id ORDER BY (CASE WHEN COALESCE(view_count, 0) > 0 THEN 1 ELSE 0 END) DESC, observed_at DESC) AS rn
      FROM dayline_video_observations WHERE platform = 'youtube'
    ) o WHERE o.rn = 1
  `).all();
  const ytObsById = new Map(
    (ytObs || []).map((r) => [
      String(r.video_id),
      {
        views: Number.isFinite(Number(r.view_count)) ? Number(r.view_count) : null,
        likes: Number.isFinite(Number(r.like_count)) ? Number(r.like_count) : null,
        observedAt: r.observed_at || null,
      },
    ]),
  );

  const { results: verifiedYtRels } = await store.DB.prepare(`
    SELECT r.local_date, r.relation, r.evidence, v.video_id, v.title AS video_title, v.video_kind, v.match_status, v.published_on, v.metadata_json
    FROM dayline_archive_relations r
    JOIN dayline_archive_videos v ON v.platform = r.platform AND v.video_id = r.video_id
    WHERE r.platform = 'youtube'
      AND r.relation IN ('broadcast_edit', 'broadcast_replay')
      AND COALESCE(v.playback_status, '') <> 'withdrawn'
      AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1
  `).all();
  const { results: ytEditRows } = await store.DB.prepare(`
    SELECT video_id, title, published_on, metadata_json, match_status, playback_status, video_kind
    FROM dayline_archive_videos
    WHERE platform = 'youtube'
      AND COALESCE(video_kind, 'youtube_edit') IN ('youtube_edit', 'youtube_short')
      AND COALESCE(match_status, '') <> 'held'
      AND COALESCE(playback_status, '') <> 'withdrawn'
      AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
  `).all();
  let vodmatchIvRows = [];
  try {
    const ivRes = await store.DB.prepare(`
      SELECT edit_video_id, broadcast_id, source_start_sec, source_end_sec
      FROM dayline_vodmatch_intervals
      WHERE COALESCE(status, 'verified') = 'verified'
    `).all();
    vodmatchIvRows = ivRes?.results || [];
  } catch {
    vodmatchIvRows = [];
  }
  const ivByVideo = new Map();
  for (const iv of vodmatchIvRows || []) {
    if (!iv?.edit_video_id) continue;
    const list = ivByVideo.get(iv.edit_video_id) || [];
    list.push({
      broadcastId: iv.broadcast_id || null,
      sourceStart: Number(iv.source_start_sec) || 0,
      sourceEnd: Number(iv.source_end_sec) || 0,
    });
    ivByVideo.set(iv.edit_video_id, list);
  }
  const verifiedEditsByDate = new Map();
  const editRowsByDate = new Map();
  const shortRowsByDate = new Map();
  const replayDatesByVideoId = new Map();
  const replaysByDate = new Map();
  const ytEditMap = new Map();
  const ytShortMap = new Map();
  for (const row of ytEditRows || []) {
    let meta = {};
    try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
    if (meta.agentStandaloneLocked === true || row.match_status === 'standalone') continue;
    const isShort = row.video_kind === 'youtube_short' || meta.isShort === true;
    const obs = ytObsById.get(row.video_id) || null;
    const item = {
      videoId: row.video_id,
      title: row.title || '',
      description: meta.description || '',
      ownCategories: Array.isArray(meta.ownCategories) ? meta.ownCategories : (Array.isArray(meta.categories) ? meta.categories : []),
      publishedAt: meta.publishedAt || null,
      publishedOn: row.published_on || meta.publishedOn || null,
      videoKind: isShort ? 'youtube_short' : 'youtube_edit',
      isShort,
      matchStatus: row.match_status || 'unmatched',
      playbackStatus: row.playback_status || 'playable',
      verifiedIntervals: ivByVideo.get(row.video_id) || [],
      metrics: obs ? {
        ...(obs.views != null ? { views: { value: obs.views, observedAt: obs.observedAt } } : {}),
        ...(obs.likes != null ? { likes: { value: obs.likes, observedAt: obs.observedAt } } : {}),
      } : {},
    };
    if (isShort) ytShortMap.set(row.video_id, item);
    else ytEditMap.set(row.video_id, item);
  }
  for (const rel of verifiedYtRels || []) {
    if (rel.relation === 'broadcast_edit' && ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'].includes(rel.match_status)) {
      const editObj = ytEditMap.get(rel.video_id);
      if (editObj) {
        verifiedEditsByDate.set(rel.local_date, (verifiedEditsByDate.get(rel.local_date) || 0) + 1);
        const list = editRowsByDate.get(rel.local_date) || [];
        list.push(editObj);
        editRowsByDate.set(rel.local_date, list);
      } else {
        const shortObj = ytShortMap.get(rel.video_id);
        if (shortObj && shortObj.playbackStatus !== 'restricted') {
          const list = shortRowsByDate.get(rel.local_date) || [];
          list.push(shortObj);
          shortRowsByDate.set(rel.local_date, list);
        }
      }
    } else if (rel.relation === 'broadcast_replay' && rel.video_kind === 'youtube_full_replay') {
      let meta = {};
      try { meta = JSON.parse(rel.metadata_json || '{}'); } catch { meta = {}; }
      const entry = {
        videoId: rel.video_id,
        title: rel.video_title || '',
        evidence: rel.evidence || '',
        date: rel.local_date,
        publishedAt: meta.publishedAt || null,
        publishedOn: rel.published_on || meta.publishedOn || null,
        obs: ytObsById.get(rel.video_id) || null,
      };
      if (!replayDatesByVideoId.has(rel.video_id)) replayDatesByVideoId.set(rel.video_id, new Set());
      replayDatesByVideoId.get(rel.video_id).add(rel.local_date);
      if (!replaysByDate.has(rel.local_date)) replaysByDate.set(rel.local_date, []);
      replaysByDate.get(rel.local_date).push(entry);
    }
  }

  const { results: existingCurations } = await store.DB.prepare(
    `SELECT broadcast_key, curation_source, manager_locked, withdrawn, scenes_json, game_chapters_json,
            score_snapshot_json, display_title, what_happened, why_watch, role_label, is_key
     FROM dayline_curations`
  ).all();
  const curMap = new Map((existingCurations || []).map((r) => [r.broadcast_key, r]));

  const dateBroadcastCounts = new Map();
  for (const r of records) {
    const startMs = Date.parse(r.startAt);
    const endMs = Date.parse(r.endAt);
    const dur = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? (endMs - startMs) / 1000 : 0;
    if (dur >= 900) {
      dateBroadcastCounts.set(r.date, (dateBroadcastCounts.get(r.date) || 0) + 1);
    }
  }

  const items = [];
  for (const r of records) {
    let details = {};
    try { details = JSON.parse(r.detailsJson || '{}'); } catch { details = {}; }
    const vodId = String(details.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.id)) ? r.id : '') || '');
    const key = vodId ? `chzzk:${vodId}` : `record:${r.source}:${r.id}`;
    const existing = curMap.get(key) || curMap.get(`record:${r.source}:${r.id}`);
    if (details?.withdrawn === true || existing?.withdrawn === 1) continue;
    const startMs = Date.parse(r.startAt);
    const endMs = Date.parse(r.endAt);
    const durationSec = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.round((endMs - startMs) / 1000)
      : 0;
    const chzzkObsEntry = vodId && chzzkObsByNo.has(vodId) ? chzzkObsByNo.get(vodId) : null;
    const chzzkViews = chzzkObsEntry ? chzzkObsEntry.views : null;
    const chzzkObservedAt = chzzkObsEntry ? chzzkObsEntry.observedAt : null;

    // Single-broadcast attributed YouTube full replay (zero sharing across multi-broadcast days)
    const dayReplays = (dateBroadcastCounts.get(r.date) || 0) === 1
      ? (replaysByDate.get(r.date) || []).filter((rp) => (replayDatesByVideoId.get(rp.videoId)?.size || 0) === 1)
      : [];
    const primaryYtReplay = dayReplays.find((rp) => rp.obs && Number.isFinite(rp.obs.views)) || null;
    const ytReplayViews = primaryYtReplay?.obs?.views ?? null;
    const ytReplayLikes = primaryYtReplay?.obs?.likes ?? null;

    const peakRaw = details.metrics?.peakViewers?.value ?? details.peakViewers;
    const chatRaw = details.metrics?.chatPeak?.value ?? details.chatPeak;
    const peakVal = peakRaw != null && Number.isFinite(Number(peakRaw)) ? Number(peakRaw) : null;
    const chatVal = chatRaw != null && Number.isFinite(Number(chatRaw)) ? Number(chatRaw) : null;

    const editCount = verifiedEditsByDate.get(r.date) || 0;
    const dayEdits = editRowsByDate.get(r.date) || [];
    const multiDate = (dateBroadcastCounts.get(r.date) || 0) > 1;
    const linkedEdits = dayEdits.map((ed) => ({
      ...ed,
      attribution: multiDate ? 'same-day-unattributed' : 'single-broadcast-verified',
      attributionTier: multiDate ? 'same_day_shared' : 'single_broadcast_primary',
    }));
    let scenes = [];
    try { scenes = JSON.parse(existing?.scenes_json || '[]'); } catch { scenes = []; }
    const hasApprovedLokiScenes = Array.isArray(scenes) && scenes.some((s) => s?.approvalStatus === 'approved');
    const dayShorts = shortRowsByDate.get(r.date) || [];
    const eligible = durationSec >= 900 || editCount > 0 || dayShorts.length > 0 || hasApprovedLokiScenes || Number.isFinite(ytReplayViews);
    let gameChapters = [];
    try { gameChapters = JSON.parse(existing?.game_chapters_json || '[]'); } catch { gameChapters = []; }
    const categories = [];
    const pushCategory = (rawCat) => {
      const s = String(rawCat || '').trim();
      if (!s) return;
      const canon = canonicalCategory ? canonicalCategory(s) : s;
      if (canon && !categories.includes(canon)) categories.push(canon);
    };
    if (r.category) pushCategory(r.category);
    for (const c of (Array.isArray(details.categories) ? details.categories : [])) pushCategory(c);
    for (const ch of (Array.isArray(gameChapters) ? gameChapters : [])) {
      pushCategory(typeof ch === 'string' ? ch : (ch?.category || ch?.game || ''));
    }
    for (const ed of dayEdits) {
      for (const c of (Array.isArray(ed.ownCategories) ? ed.ownCategories : [])) {
        if (c !== 'talk' && c !== '종합 게임') pushCategory(c);
      }
      if (detectTextCategories) {
        for (const c of detectTextCategories(ed.title || '')) {
          if (c !== 'talk' && c !== '종합 게임') pushCategory(c);
        }
      }
      if (extractTimestampChapterCategories && ed.description) {
        for (const c of extractTimestampChapterCategories(ed.description)) {
          if (c !== 'talk' && c !== '종합 게임') pushCategory(c);
        }
      }
    }
    const contentChanges = Array.isArray(details.changes) ? details.changes : [];
    const ytReplayObjs = dayReplays.map((rp) => ({
      videoId: rp.videoId,
      matchStatus: 'verified',
      broadcastDates: [...(replayDatesByVideoId.get(rp.videoId) || [r.date])],
      publishedAt: rp.publishedAt || null,
      publishedOn: rp.publishedOn || r.date,
      metrics: rp.obs?.views != null ? { views: { value: rp.obs.views, observedAt: rp.obs.observedAt } } : {},
    }));
    items.push({
      id: key,
      key,
      vodId,
      date: r.date,
      startAt: r.startAt || null,
      endAt: r.endAt || null,
      title: r.title,
      rawCategory: r.category || '',
      linkedReplayTitles: dayReplays.map((rp) => rp.title).filter(Boolean),
      categories,
      contentChanges,
      durationSeconds: durationSec,
      durationSec,
      chzzkViews,
      chzzkObservedAt,
      primaryYtReplay,
      ytReplayViews,
      ytReplayLikes,
      peakVal,
      chatVal,
      editCount,
      hasApprovedLokiScenes,
      curationSource: existing?.curation_source || '',
      role: existing?.role_label || '',
      isKey: existing?.is_key === 1,
      recordManagerLocked: details?.managerLocked === true,
      eligible,
      existing,
      metrics: {
        ...(chzzkViews != null ? { vodViews: { value: chzzkViews, observedAt: chzzkObservedAt }, chzzkVodViews: { value: chzzkViews, observedAt: chzzkObservedAt } } : {}),
        ...(peakVal != null ? { peakViewers: { value: peakVal } } : {}),
        ...(chatVal != null ? { chatPeak: { value: chatVal } } : {}),
      },
      links: {
        ...(vodId ? { vod: { matchStatus: 'verified', playbackStatus: 'playable' } } : {}),
        edits: linkedEdits,
        youtubeReplays: ytReplayObjs,
      },
    });
    if (dayShorts.length) {
      Object.defineProperty(items[items.length - 1], '_linkedShorts', { value: dayShorts, configurable: true, enumerable: false });
      Object.defineProperty(items[items.length - 1], '_hasPlayableLinkedShort', { value: true, configurable: true, enumerable: false });
    }
  }

  const eligibleItems = items.filter((it) => it.eligible);
  const allEditList = [...ytEditMap.values()];
  const editViewMat = scoreAdaptiveMetricCohort(
    allEditList.filter((ed) => ed.metrics?.views?.value != null).map((ed) => ({
      key: ed.videoId,
      value: ed.metrics.views.value,
      publishedAt: ed.publishedAt,
      publishedOn: ed.publishedOn,
      observedAt: ed.metrics.views.observedAt,
    })),
    { tauHours: activeProfile.tauHours, profile: activeProfile, nowMs },
  );
  const editLikeMat = scoreAdaptiveMetricCohort(
    allEditList.filter((ed) => ed.metrics?.likes?.value != null).map((ed) => ({
      key: ed.videoId,
      value: ed.metrics.likes.value,
      publishedAt: ed.publishedAt,
      publishedOn: ed.publishedOn,
      observedAt: ed.metrics.likes.observedAt,
    })),
    { tauHours: activeProfile.tauHours, profile: activeProfile, nowMs },
  );
  for (const ed of allEditList) {
    const mv = editViewMat.matureValues.get(ed.videoId);
    const ml = editLikeMat.matureValues.get(ed.videoId);
    if (ed.metrics?.views && Number.isFinite(mv)) ed.metrics.views.matureValue = mv;
    if (ed.metrics?.likes && Number.isFinite(ml)) ed.metrics.likes.matureValue = ml;
  }
  const editOt = scoreEditOpenTailCohort(allEditList, {
    replayPoolCount: eligibleItems.length,
    scoringProfile: activeProfile,
  });
  const allShortList = [...ytShortMap.values()];
  const shortOt = (scoreShortOpenTailCohort && allShortList.length)
    ? scoreShortOpenTailCohort(allShortList, { scoringProfile: activeProfile })
    : null;

  const viewCohort = scoreAdaptiveMetricCohort(
    eligibleItems
      .filter((it) => Number.isFinite(it.chzzkViews))
      .map((it) => ({
        key: it.key,
        value: it.chzzkViews,
        publishedAt: it.endAt || it.startAt,
        publishedOn: it.date,
        observedAt: it.chzzkObservedAt,
      })),
    { tauHours: activeProfile.vodTauHours, profile: activeProfile, nowMs, priorKOverride: activeProfile.vodPriorK },
  );
  const ytRepViewCohort = scoreAdaptiveMetricCohort(
    eligibleItems
      .filter((it) => Number.isFinite(it.ytReplayViews))
      .map((it) => ({
        key: it.key,
        value: it.ytReplayViews,
        publishedAt: it.primaryYtReplay?.publishedAt || it.endAt || it.startAt,
        publishedOn: it.primaryYtReplay?.publishedOn || it.date,
        observedAt: it.primaryYtReplay?.obs?.observedAt || null,
      })),
    { tauHours: activeProfile.vodTauHours, profile: activeProfile, nowMs, priorKOverride: activeProfile.vodPriorK },
  );
  for (const it of eligibleItems) {
    const chzMat = viewCohort.matureValues.get(it.key);
    const ytMat = ytRepViewCohort.matureValues.get(it.key);
    if (Number.isFinite(chzMat)) {
      if (it.metrics.vodViews) it.metrics.vodViews.matureValue = chzMat;
      if (it.metrics.chzzkVodViews) it.metrics.chzzkVodViews.matureValue = chzMat;
    }
    if (Number.isFinite(ytMat) && it.links.youtubeReplays[0]?.metrics?.views) {
      it.links.youtubeReplays[0].metrics.views.matureValue = ytMat;
    }
    it.chzzkMatureViews = chzMat ?? null;
    it.ytReplayMatureViews = ytMat ?? null;
  }
  // Resolve channel-pack + SQLite watchparty signals so spectating relays do not occupy core key quota
  let loadedTax = null;
  let loadedCuration = null;
  if (workspaceDir) {
    const cpDir = resolveWorkspacePaths(workspaceDir).channelPackDir;
    try { loadedTax = JSON.parse(await readFile(join(cpDir, 'taxonomy.json'), 'utf8')); } catch { loadedTax = null; }
    try { loadedCuration = JSON.parse(await readFile(join(cpDir, 'curation-overrides.json'), 'utf8')); } catch { loadedCuration = null; }
  }
  const wpActivityIds = new Set(Array.isArray(loadedTax?.watchpartyActivityIds) ? loadedTax.watchpartyActivityIds : []);
  const wpExcludeActs = new Set(Array.isArray(loadedTax?.watchpartyExcludeActivityIds) ? loadedTax.watchpartyExcludeActivityIds : []);
  const wpCats = new Set(Array.isArray(loadedTax?.watchpartyCategories) ? loadedTax.watchpartyCategories : []);
  const wpRegexes = (Array.isArray(loadedTax?.watchpartyTitlePatterns) ? loadedTax.watchpartyTitlePatterns : [])
    .map((p) => { try { return p ? new RegExp(p, 'i') : null; } catch { return null; } })
    .filter(Boolean);
  const wpVodIds = new Set((loadedCuration?.watchpartyVodIds || []).map((v) => String(v || '').trim()).filter(Boolean));
  const origOverrideVodIds = new Set((loadedCuration?.originalOverrideVodIds || []).map((v) => String(v || '').trim()).filter(Boolean));
  const landmarkVodIds = new Set((loadedCuration?.timelineLandmarkVodIds || []).map((v) => String(v || '').trim()).filter(Boolean));

  const spectatingKeys = new Set();
  const actByBroadcastKey = new Map();
  const actTitleById = new Map();
  try {
    const { results: actRows } = await store.DB.prepare(
      `SELECT activity_id, title, source_ids_json FROM dayline_activities WHERE withdrawn = 0`
    ).all();
    for (const ar of actRows || []) {
      if (ar?.activity_id && ar?.title) actTitleById.set(ar.activity_id, String(ar.title).trim());
      let sIds = [];
      try { sIds = JSON.parse(ar.source_ids_json || '[]'); } catch { sIds = []; }
      if (sIds.includes('watchparty')) wpActivityIds.add(ar.activity_id);
    }
    const { results: memRows } = await store.DB.prepare(
      `SELECT activity_id, broadcast_key, participation_role FROM dayline_activity_memberships`
    ).all();
    for (const mr of memRows || []) {
      if (!mr?.broadcast_key) continue;
      if (!actByBroadcastKey.has(mr.broadcast_key)) actByBroadcastKey.set(mr.broadcast_key, []);
      actByBroadcastKey.get(mr.broadcast_key).push(mr.activity_id);
      if (mr.participation_role === 'spectating') spectatingKeys.add(mr.broadcast_key);
    }
  } catch {
    // Graceful no-op when activity tables are absent in minimal fixtures
  }
  for (const it of eligibleItems) {
    const vodId = String(it.vodId || '').trim();
    if (vodId && landmarkVodIds.has(vodId)) it.isLandmark = true;
    const roleStr = String(it.existing?.role_label || '').trim();
    const isSpecRole = /^(?:spectating|.*(?:입중계|같이\s*보기|관전|응원방).*)$/i.test(roleStr);
    const bActIds = actByBroadcastKey.get(it.key) || [];
    const itCats = Array.isArray(it.categories) ? it.categories : [];
    const primaryCat = itCats.find((c) => c && c !== 'talk' && c !== '종합 게임') || String(itCats[0] || it.category || '').trim();
    if (vodId && origOverrideVodIds.has(vodId)) it.isWatchparty = false;
    else if (vodId && wpVodIds.has(vodId)) it.isWatchparty = true;
    else if (isSpecRole || spectatingKeys.has(it.key)) it.isWatchparty = true;
    else if (bActIds.some((aid) => wpExcludeActs.has(aid))) it.isWatchparty = false;
    else if (bActIds.some((aid) => wpActivityIds.has(aid))) it.isWatchparty = true;
    else if (primaryCat && wpCats.has(primaryCat)) it.isWatchparty = true;
    else if (wpRegexes.some((re) => re.test(`${it.title || ''} ${it.existing?.display_title || ''}`))) it.isWatchparty = true;
  }

  // Compute _arcRank across non-watchparty activities so Chzzk-only expired VOD leads survive.
  const itemsByActId = new Map();
  for (const it of eligibleItems) {
    if (it.isWatchparty) continue;
    for (const aid of actByBroadcastKey.get(it.key) || []) {
      if (wpActivityIds.has(aid)) continue;
      if (!itemsByActId.has(aid)) itemsByActId.set(aid, []);
      itemsByActId.get(aid).push(it);
    }
  }
  for (const evMembers of itemsByActId.values()) {
    evMembers.sort((a, b) => {
      const ea = Math.max(0, ...(a.links?.edits || []).map((e) => Number(e.metrics?.views?.value) || 0), ...(a._linkedShorts || []).map((sh) => Number(sh.metrics?.views?.value) || 0));
      const eb = Math.max(0, ...(b.links?.edits || []).map((e) => Number(e.metrics?.views?.value) || 0), ...(b._linkedShorts || []).map((sh) => Number(sh.metrics?.views?.value) || 0));
      const sa = Number(a.chzzkViews || 0) + ea * 0.35 + Number(a.peakVal || 0) * 0.9 + (a.isKey ? 2000 : 0);
      const sb = Number(b.chzzkViews || 0) + eb * 0.35 + Number(b.peakVal || 0) * 0.9 + (b.isKey ? 2000 : 0);
      return sb - sa;
    });
    if (evMembers[0]) evMembers[0]._arcRank = Math.min(evMembers[0]._arcRank || 99, 1);
    if (evMembers.length >= 4 && evMembers[1]) evMembers[1]._arcRank = Math.min(evMembers[1]._arcRank || 99, 2);
  }

  const broadcastOt = scoreBroadcastOpenTailCohort(eligibleItems, {
    editResults: editOt.results,
    shortResults: shortOt?.results || null,
    totalEditCount: allEditList.length,
    scoringProfile: activeProfile,
  });

  for (const it of items) {
    if (!it.eligible) {
      it.score = null;
      it.chzzkMatureViews = null;
      it.ytReplayMatureViews = null;
      it.components = { zVod: null, zLive: null, zCore: null, bonusZ: 0, verifiedEdits: it.editCount };
      continue;
    }
    const ot = broadcastOt.results.get(it);
    it.score = (ot && ot.hasSignal !== false && ot.zCore != null && Number.isFinite(ot.score)) ? ot.score : null;
    it.isWatchpartyDamped = Boolean(ot?.isWatchpartyDamped);
    it.components = {
      chzzkViews: it.chzzkViews,
      chzzkMatureViews: it.chzzkMatureViews,
      ytReplayViews: it.ytReplayViews,
      ytReplayMatureViews: it.ytReplayMatureViews,
      peakViewers: it.peakVal,
      chatPeak: it.chatVal,
      zVod: ot?.zVod ?? null,
      zLive: ot?.zLive ?? null,
      zCore: ot?.zCore ?? null,
      bonusZ: ot?.bonusZ ?? 0,
      durationSeconds: it.durationSec,
      verifiedEdits: it.editCount,
    };
  }

  const scoredEligible = eligibleItems.filter((it) => Number.isFinite(it.score));
  const rankedEligible = [...scoredEligible].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  const ytEditCount = allEditList.length;
  const annualBudget = broadcastOt.budget || computeConcaveAnnualKeyBudget(
    { editCount: ytEditCount, replayCount: scoredEligible.length },
    activeProfile,
  );
  const keyQuota = rankedEligible.length
    ? Math.max(1, Math.min(rankedEligible.length, annualBudget.replayTarget || 1))
    : 0;
  const topKeySet = new Set(
    rankedEligible
      .filter((it) => !it.isWatchpartyDamped || it.hasApprovedLokiScenes)
      .slice(0, keyQuota)
      .map((it) => it.key),
  );

  let preservedLocked = 0;
  let keyCount = 0;
  const cohortSize = scoredEligible.length;

  for (const it of items) {
    const ex = it.existing;
    let prevSnapshot = {};
    if (ex?.score_snapshot_json) {
      try { prevSnapshot = JSON.parse(ex.score_snapshot_json || '{}') || {}; } catch { prevSnapshot = {}; }
    }
    const prevMetrics = (prevSnapshot.metrics && typeof prevSnapshot.metrics === 'object') ? prevSnapshot.metrics : {};
    const livePeakMetric = (it.metrics?.peakViewers && Number.isFinite(Number(it.metrics.peakViewers.value)))
      ? {
          platform: 'CHZZK',
          provider: 'CHZZK Live',
          metricType: '최고 동시 시청자',
          unit: 'viewers',
          comparisonGroup: 'candidate-contract:peakViewers',
          coverage: {
            scope: 'provider_recorded_session',
            status: 'provider_completeness_unknown',
          },
          targetId: it.key,
          sourceId: 'chzzk-live-stats',
          sourceIds: ['chzzk-live-stats'],
          observedAt: it.endAt || it.startAt || nowIso,
          ...prevMetrics.peakViewers,
          value: it.metrics.peakViewers.value,
        }
      : null;
    const freshMetrics = {
      ...prevMetrics,
      ...(Number.isFinite(it.chzzkViews)
        ? {
            vodViews: {
              platform: 'CHZZK',
              provider: 'CHZZK',
              metricType: 'vod_views',
              unit: 'views',
              value: it.chzzkViews,
              ...(Number.isFinite(it.chzzkMatureViews) ? { matureValue: it.chzzkMatureViews } : {}),
              observedAt: it.chzzkObservedAt || nowIso,
              sourceId: it.vodId ? `chzzk-vod:${it.vodId}` : it.key,
            },
          }
        : {}),
      ...(livePeakMetric ? { peakViewers: livePeakMetric } : {}),
    };

    if ((ex && (ex.manager_locked === 1 || ex.curation_source === 'manager' || ex.curation_source === 'llm_blind')) || it.recordManagerLocked) {
      const preserveScore = (ex?.manager_locked === 1 || ex?.curation_source === 'manager' || it.recordManagerLocked) && prevSnapshot.value != null;
      const mergedLockedSnapshot = {
        ...prevSnapshot,
        value: preserveScore ? prevSnapshot.value : (Number.isFinite(it.score) ? it.score : prevSnapshot.value),
        cohortSize,
        comparisonGroup: prevSnapshot.comparisonGroup || 'channel_12m_quantitative',
        formulaVersion: 'cva-dayline-open-tail-v1',
        metrics: freshMetrics,
        components: it.components,
      };
      if (ex) {
        await store.DB.prepare(
          `UPDATE dayline_curations SET score_snapshot_json = ?, manager_locked = CASE WHEN ? = 1 THEN 1 ELSE manager_locked END, updated_at = ? WHERE broadcast_key = ?`,
        ).bind(JSON.stringify(mergedLockedSnapshot), it.recordManagerLocked ? 1 : 0, nowIso, it.key).run();
      } else {
        await store.DB.prepare(
          `INSERT OR IGNORE INTO dayline_curations (broadcast_key, channel_id, is_key, curation_source, display_title, score_snapshot_json, manager_locked, withdrawn, updated_at)
           VALUES (?, ?, 0, 'manager', ?, ?, 1, 0, ?)`,
        ).bind(it.key, channelId, it.title || '', JSON.stringify(mergedLockedSnapshot), nowIso).run();
      }
      preservedLocked += 1;
      if (ex?.is_key === 1) keyCount += 1;
      continue;
    }
    const isKey = it.hasApprovedLokiScenes || (!it.isWatchpartyDamped && topKeySet.has(it.key));
    if (isKey) keyCount += 1;
    const scoreSnapshot = {
      ...prevSnapshot,
      value: Number.isFinite(it.score) ? it.score : null,
      cohortSize,
      comparisonGroup: 'channel_12m_quantitative',
      formulaVersion: 'cva-dayline-open-tail-v1',
      metrics: freshMetrics,
      components: it.components,
    };
    const nextSource = ex?.curation_source === 'hybrid' ? 'hybrid' : 'quantitative';
    const derivedDisplayTitle = deriveReadableBroadcastDisplayTitle({
      rawTitle: it.title || '',
      changes: it.contentChanges,
      categories: it.categories,
      rawCategory: it.rawCategory || '',
      linkedReplayTitles: it.linkedReplayTitles || [],
      linkedEditTitles: (it.links?.edits || []).map((ed) => ed?.title).filter(Boolean),
      streamerName: streamerDisplayName,
    });
    const derivedWhatHappened = deriveQuantitativeWhatHappened({
      rawTitle: it.title || '',
      displayTitle: derivedDisplayTitle,
      changes: it.contentChanges,
      categories: it.categories,
      linkedEdits: it.links?.edits || [],
      activityTitles: (actByBroadcastKey.get(it.key) || []).map((aid) => actTitleById.get(aid)).filter(Boolean),
      durationSeconds: it.durationSeconds || 0,
    });
    const prevDisplayStaleLowInfo = Boolean(
      ex?.curation_source === 'quantitative' && ex?.manager_locked !== 1 && isLowInformationBroadcastTitle(ex?.display_title || '', streamerDisplayName),
    );
    await store.DB.prepare(`
      INSERT INTO dayline_curations
        (broadcast_key, channel_id, is_key, curation_source, display_title, what_happened, score_snapshot_json, manager_locked, withdrawn, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
      ON CONFLICT(broadcast_key) DO UPDATE SET
        channel_id = excluded.channel_id,
        is_key = CASE WHEN dayline_curations.manager_locked = 1 THEN dayline_curations.is_key ELSE excluded.is_key END,
        curation_source = CASE
          WHEN dayline_curations.manager_locked = 1 OR dayline_curations.curation_source IN ('manager', 'llm_blind', 'hybrid')
            THEN dayline_curations.curation_source
          ELSE excluded.curation_source
        END,
        display_title = CASE
          WHEN ? = 1 AND excluded.display_title <> '' THEN excluded.display_title
          ELSE COALESCE(NULLIF(dayline_curations.display_title, ''), excluded.display_title)
        END,
        what_happened = CASE
          WHEN dayline_curations.manager_locked = 1 OR dayline_curations.curation_source IN ('manager', 'llm_blind', 'hybrid')
            THEN dayline_curations.what_happened
          WHEN COALESCE(dayline_curations.what_happened, '') = '' AND excluded.what_happened <> ''
            THEN excluded.what_happened
          ELSE dayline_curations.what_happened
        END,
        score_snapshot_json = excluded.score_snapshot_json,
        updated_at = excluded.updated_at
      WHERE dayline_curations.withdrawn = 0
    `).bind(
      it.key,
      channelId,
      isKey ? 1 : 0,
      nextSource,
      derivedDisplayTitle,
      derivedWhatHappened,
      JSON.stringify(scoreSnapshot),
      nowIso,
      prevDisplayStaleLowInfo ? 1 : 0,
    ).run();
  }

  return {
    evaluated: items.length,
    eligible: eligibleItems.length,
    keyCount,
    preservedLocked,
  };
}
