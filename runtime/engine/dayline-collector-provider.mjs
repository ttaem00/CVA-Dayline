/**
 * Dayline Collector Provider & Policy Helpers
 *
 * - Explicit single-provider configuration (youtube_api OR keyless rss_public + opt-in slow yt-dlp).
 *   Zero implicit 'auto' downgrades or mixing API key calls with yt-dlp scraping.
 * - HTTP 403 reason classification (quotaExceeded vs config/permission errors).
 * - Tiered <30d observation refresh planning for yt_api stats.
 * - Two-strike withdrawn availability state machine + ordinary-refresh tombstone lock.
 * - Strict broadcast origin verification (forbidding 45-day single-game heuristics).
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MIN_YTDLP_DELAY_MS = 5_000;

export function buildRssFeedUrl(channelId) {
  const id = String(channelId || '').trim();
  if (!/^UC[A-Za-z0-9_-]{20,24}$/.test(id)) throw new Error('INVALID_YOUTUBE_CHANNEL_ID');
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;
}

export function validateCollectorProviderConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('INVALID_COLLECTOR_PROVIDER_CONFIG');
  }
  const mode = String(config.mode || '').trim();
  if (!['youtube_api', 'rss_public'].includes(mode)) {
    throw new Error('INVALID_COLLECTOR_PROVIDER_MODE');
  }
  const ytdlp = config.ytdlpSlowEnrich && typeof config.ytdlpSlowEnrich === 'object' ? config.ytdlpSlowEnrich : null;
  if (mode === 'youtube_api') {
    const apiKey = String(config.apiKey || '').trim();
    if (!apiKey) throw new Error('YOUTUBE_API_KEY_REQUIRED');
    if (ytdlp?.enabled === true) throw new Error('CANNOT_MIX_API_AND_YTDLP');
    return { mode: 'youtube_api', apiKey, ytdlpSlowEnrich: null };
  }
  if (ytdlp?.enabled === true) {
    if (ytdlp.userConsented !== true) throw new Error('YTDLP_EXPLICIT_CONSENT_REQUIRED');
    const delayMs = Math.max(MIN_YTDLP_DELAY_MS, Number(ytdlp.minDelayMs) || MIN_YTDLP_DELAY_MS);
    return {
      mode: 'rss_public',
      apiKey: null,
      ytdlpSlowEnrich: { enabled: true, userConsented: true, minDelayMs: delayMs }
    };
  }
  return { mode: 'rss_public', apiKey: null, ytdlpSlowEnrich: null };
}

export function nextPacificMidnightMs(nowMs = Date.now()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(nowMs)).map(p => [p.type, Number(p.value)]));
  const elapsedTodayMs = ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000;
  let probe = nowMs + (DAY_MS - elapsedTodayMs) + HOUR_MS;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(probe)).map(x => [x.type, Number(x.value)]));
    const diffMs = ((p.hour * 60 + p.minute) * 60 + p.second) * 1000;
    if (diffMs === 0) return probe - (probe % 1000);
    probe -= diffMs;
  }
  return probe - (probe % 1000);
}

const QUOTA_REASONS = new Set([
  'quotaExceeded',
  'dailyLimitExceeded',
  'dailyLimitExceededUnreg',
  'quotaExceeded402',
  'rateLimitExceeded'
]);

const CONFIG_REASONS = new Set([
  'keyInvalid',
  'accessNotConfigured',
  'forbidden',
  'ipRefererBlocked',
  'API_KEY_INVALID',
  'developerKeyInvalid'
]);

export function classifyYoutubeApiHttpError(status, bodyJson, nowMs = Date.now()) {
  let parsed = bodyJson;
  if (typeof bodyJson === 'string') {
    try {
      parsed = JSON.parse(bodyJson);
    } catch {
      parsed = null;
    }
  }
  const firstReason = parsed?.error?.errors?.[0]?.reason || parsed?.error?.details?.[0]?.reason || '';
  const statusStr = parsed?.error?.status || '';
  const reason = String(firstReason || statusStr || '').trim();
  if (QUOTA_REASONS.has(reason)) {
    return {
      state: 'quota_hold',
      reason,
      retryAfterMs: nextPacificMidnightMs(nowMs),
      backoffAction: 'hold_until_reset'
    };
  }
  if (status === 404 || reason === 'videoNotFound' || reason === 'playlistNotFound') {
    return { state: 'not_found', reason: reason || 'notFound', retryAfterMs: null, backoffAction: 'mark_strike' };
  }
  if (status === 400 || status === 401 || status === 403 || CONFIG_REASONS.has(reason)) {
    return {
      state: 'config_error',
      reason: reason || `http_${status}`,
      retryAfterMs: null,
      backoffAction: 'halt_config_required'
    };
  }
  return {
    state: 'transient_error',
    reason: reason || `http_${status}`,
    retryAfterMs: nowMs + 300_000,
    backoffAction: 'retry_later'
  };
}

export function planYoutubeRefreshBatch(videos = [], observationsByKey = new Map(), nowMs = Date.now(), { batchLimit = 50 } = {}) {
  const candidates = [];
  for (const v of videos) {
    if (!v || v.platform !== 'youtube' || v.withdrawn === true || v.playbackStatus === 'withdrawn') continue;
    const pubMs = v.publishedOn && /^\d{4}-\d{2}-\d{2}$/.test(v.publishedOn) ? Date.parse(`${v.publishedOn}T00:00:00Z`) : NaN;
    const ageDays = Number.isFinite(pubMs) ? (nowMs - pubMs) / DAY_MS : 365;
    if (ageDays > 366) continue;
    const obs = observationsByKey instanceof Map ? observationsByKey.get(`youtube:${v.videoId}`) : observationsByKey?.[`youtube:${v.videoId}`];
    const lastObsMs = obs?.observedAt ? Date.parse(obs.observedAt) : (obs?.observed_at ? Date.parse(obs.observed_at) : NaN);
    const isHot = ageDays <= 7;
    const refreshIntervalMs = isHot ? DAY_MS : 7 * DAY_MS;
    if (!Number.isFinite(lastObsMs) || (nowMs - lastObsMs) >= refreshIntervalMs) {
      candidates.push({
        videoId: v.videoId,
        tier: isHot ? 'tier1_hot_daily' : 'tier2_weekly_rr',
        lastObsMs: Number.isFinite(lastObsMs) ? lastObsMs : -1,
        publishedOn: v.publishedOn || ''
      });
    }
  }
  candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === 'tier1_hot_daily' ? -1 : 1;
    return (a.lastObsMs - b.lastObsMs) || a.videoId.localeCompare(b.videoId);
  });
  const sliced = candidates.slice(0, Math.max(1, Math.min(200, batchLimit)));
  return {
    due: sliced,
    tier1Count: candidates.filter(c => c.tier === 'tier1_hot_daily').length,
    tier2Count: candidates.filter(c => c.tier === 'tier2_weekly_rr').length,
    totalDue: candidates.length
  };
}

export function advanceVideoAvailabilityState(priorState = {}, probeResult = {}, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const priorStrikes = Number.isInteger(priorState?.strikeCount) ? priorState.strikeCount : 0;
  const wasWithdrawn = priorState?.withdrawn === true || priorState?.playbackStatus === 'withdrawn';
  const status = String(probeResult?.status || 'transient_error');

  if (wasWithdrawn && probeResult?.restored !== true) {
    return {
      playbackStatus: 'withdrawn',
      withdrawn: true,
      strikeCount: Math.max(2, priorStrikes),
      lastCheckedAt: nowIso,
      lockReason: 'withdrawn_tombstone_locked'
    };
  }
  if (status === 'missing_or_private') {
    const nextStrikes = priorStrikes + 1;
    if (nextStrikes >= 2) {
      return {
        playbackStatus: 'withdrawn',
        withdrawn: true,
        strikeCount: nextStrikes,
        lastCheckedAt: nowIso,
        reason: probeResult.reason || 'confirmed_unavailable_2_strikes'
      };
    }
    return {
      playbackStatus: 'check_failed',
      withdrawn: false,
      strikeCount: nextStrikes,
      lastCheckedAt: nowIso,
      reason: probeResult.reason || 'first_missing_strike'
    };
  }
  if (status === 'transient_error') {
    return {
      playbackStatus: priorState?.playbackStatus || 'unverified',
      withdrawn: false,
      strikeCount: priorStrikes,
      lastCheckedAt: nowIso,
      reason: probeResult.reason || 'transient_probe_error'
    };
  }
  if (status === 'playable' || probeResult?.restored === true) {
    return {
      playbackStatus: probeResult?.restored === true ? 'restored' : 'playable',
      withdrawn: false,
      ...(probeResult?.restored === true ? { restored: true } : {}),
      strikeCount: 0,
      lastCheckedAt: nowIso
    };
  }
  return {
    playbackStatus: priorState?.playbackStatus || 'unverified',
    withdrawn: false,
    strikeCount: priorStrikes,
    lastCheckedAt: nowIso
  };
}

export function evaluateStrictBroadcastVerification(video = {}, candidateBroadcasts = [], evidence = {}) {
  const candidates = Array.isArray(candidateBroadcasts) ? candidateBroadcasts : [];
  // A title date cannot override or disambiguate evidence identifying the source.
  const ambiguous = {
    matchStatus: 'unverified_candidate', relation: 'upload', broadcastId: null,
    proof: null, reason: 'AMBIGUOUS_ORIGIN_PROOF'
  };
  let origin;
  let proof;
  if (evidence?.officialSourceLinkVodId) {
    const vodId = String(evidence.officialSourceLinkVodId);
    const matches = candidates.filter(b => b.id === `chzzk:${vodId}` || b.targetKey === `chzzk:${vodId}` ||
      ((!b.source || b.source === 'chzzk_vod') && String(b.originalVodId || b.broadcastId || b.id || '') === vodId));
    if (matches.length !== 1) return ambiguous;
    origin = matches[0];
    proof = 'official_source_link';
  }
  if (Array.isArray(evidence?.verifiedIntervals)) {
    for (const interval of evidence.verifiedIntervals) {
      const key = String(interval?.broadcastId ?? '');
      const matches = candidates.filter(b => key && [b.id, b.broadcastId, b.targetKey].some(id => String(id ?? '') === key));
      if (matches.length !== 1 || (origin && origin !== matches[0])) return ambiguous;
      origin = matches[0];
      if (interval.broadcastDate && origin.broadcastDate && interval.broadcastDate !== origin.broadcastDate) return ambiguous;
      proof ||= 'verified_audio_or_subtitle_interval';
    }
  }
  if (video?.broadcastStartAt) {
    const vStart = Date.parse(video.broadcastStartAt);
    if (Number.isFinite(vStart)) {
      const matches = candidates.filter(b => Math.abs(Date.parse(b.startedAt || b.startAt) - vStart) <= 60_000);
      if (matches.length > 1 || (origin && matches.length && origin !== matches[0])) return ambiguous;
      if (!origin && matches.length) {
        origin = matches[0];
        proof = 'exact_broadcast_start_at';
      }
    }
  }
  if (origin) {
    // Consumers resolve by record ID. A collision across providers must stay pending.
    if (!origin.id || candidates.some(b => b !== origin && b.id === origin.id)) return ambiguous;
    const relation = proof === 'exact_broadcast_start_at' ? 'broadcast_replay' : 'broadcast_edit';
    return { matchStatus: 'verified', relation, broadcastId: origin.id, proof };
  }
  const rawExplicitDates = Array.isArray(evidence?.explicitDates) ? evidence.explicitDates.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(String(d))) : [];
  const pubOn = /^\d{4}-\d{2}-\d{2}$/.test(String(video?.publishedOn || ''))
    ? String(video.publishedOn)
    : (video?.publishedAt && Number.isFinite(Date.parse(String(video.publishedAt)))
      ? new Date(Date.parse(String(video.publishedAt)) + 9 * 3_600_000).toISOString().slice(0, 10)
      : '');
  const pubMs = pubOn ? Date.parse(`${pubOn}T00:00:00Z`) : NaN;
  const maxLagDays = Number.isFinite(Number(evidence?.maxLagDays)) ? Math.max(0, Number(evidence.maxLagDays)) : 366;
  const explicitDates = Number.isFinite(pubMs)
    ? rawExplicitDates.filter(d => {
      const candMs = Date.parse(`${d}T00:00:00Z`);
      const diff = Number.isFinite(candMs) ? Math.round((pubMs - candMs) / 86_400_000) : NaN;
      return Number.isFinite(diff) && diff >= 0 && diff <= maxLagDays;
    })
    : rawExplicitDates;
  if (evidence?.directProvenanceOnly === true) {
    return {
      matchStatus: 'unverified_candidate',
      relation: 'upload',
      broadcastId: null,
      proof: null,
      reason: 'DEFERRED_TO_HOST_CONTEXT_REVIEW',
    };
  }

  if (explicitDates.length) {
    const toKstDateFromIso = (iso, offsetMs = 0) => {
      const ms = Date.parse(String(iso || ''));
      return Number.isFinite(ms) ? new Date(ms + offsetMs + 9 * 3_600_000).toISOString().slice(0, 10) : '';
    };
    const broadcastSpan = b => {
      const start = toKstDateFromIso(b?.startedAt || b?.startAt) || b?.broadcastDate || '';
      // The end instant is exclusive, including at midnight KST.
      const end = toKstDateFromIso(b?.endedAt || b?.endAt, -1) || start;
      return start && end && end >= start ? { start, end } : { start: b?.broadcastDate || '', end: b?.broadcastDate || '' };
    };
    const matched = candidates.filter(b => {
      const span = broadcastSpan(b);
      return explicitDates.some(d => d === b.broadcastDate || (span.start && span.end && d >= span.start && d <= span.end));
    });
    if (matched.length === 1) {
      const m = matched[0];
      const isFullReplay = video?.videoKind === 'youtube_full_replay' || video?.videoKind === 'full_replay';
      if (isFullReplay) {
        const span = broadcastSpan(m);
        const isSingleDay = !span.start || !span.end || span.start === span.end;
        const bStartMs = Date.parse(m?.startedAt || m?.startAt || '');
        const bEndMs = Date.parse(m?.endedAt || m?.endAt || '');
        const bDur = Number.isFinite(Number(m?.durationSeconds)) && Number(m.durationSeconds) > 0
          ? Number(m.durationSeconds)
          : ((Number.isFinite(bStartMs) && Number.isFinite(bEndMs) && bEndMs > bStartMs) ? Math.round((bEndMs - bStartMs) / 1000) : 0);
        const vDur = Number(video?.durationSeconds || 0);
        if (!(vDur > 0)) {
          return {
            matchStatus: 'unverified_candidate',
            relation: 'upload',
            broadcastId: null,
            proof: null,
            reason: 'REPLAY_DURATION_MISSING_FOR_DATE_PROOF',
          };
        }
        const hasPartMarker = /(?:^|[\s([【_])(?:[1-9]\s*부|상편|하편|전편|후편|part\s*\d+|ep\.?\s*\d+)(?:$|[\s)\]】_])/i.test(String(video?.title || ''));
        if (isSingleDay && bDur >= 28800 && !hasPartMarker) {
          const ratio = (vDur > 0 && bDur > 0) ? (Math.min(vDur, bDur) / Math.max(vDur, bDur)) : 0;
          if (ratio < 0.55) {
            return {
              matchStatus: 'unverified_candidate',
              relation: 'upload',
              broadcastId: null,
              proof: null,
              reason: 'REPLAY_TOO_SHORT_FOR_LONG_BROADCAST'
            };
          }
        }
      }
      return {
        matchStatus: 'verified',
        relation: isFullReplay ? 'broadcast_replay' : 'broadcast_edit',
        broadcastId: m.id,
        proof: 'explicit_stated_date'
      };
    }
  }
  return {
    matchStatus: 'unverified_candidate',
    relation: 'upload',
    broadcastId: null,
    proof: null,
    reason: 'REQUIRES_STRICT_ORIGIN_PROOF'
  };
}
