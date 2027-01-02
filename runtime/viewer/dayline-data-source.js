/* Unified data-source adapter shared across CHZZ Live (d1-api), CVA-Dayline loopback (local-api), and Static Export (static-json). */
(function (root, factory) {
  const api = factory();
  root.DaylineDataSource = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const PERIOD_BROADCAST_RE = /^(?:chzzk:[1-9]\d{0,19}|record:[a-z0-9_-]{1,32}:[A-Za-z0-9_-]{1,120})$/;
  const ISO_DATE_RE = /^20\d{2}-\d{2}-\d{2}$/;
  const VALID_MODES = new Set(["d1-api", "local-api", "static-json"]);

  function cleanBasePath(raw) {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "/") return "";
    return "/" + trimmed.replace(/^\/+|\/+$/g, "");
  }

  function detectSubpathFromScript(locPath = "") {
    if (typeof document !== "undefined") {
      const metaBase = document.querySelector('meta[name="dayline-base-path"]')?.getAttribute("content");
      if (metaBase != null) return cleanBasePath(metaBase);
    }
    const packBase = (typeof window !== "undefined" ? window : globalThis)?.DAYLINE_CHANNEL_PACK?.streamer?.basePath;
    if (packBase && locPath && (locPath === packBase || locPath.startsWith(packBase + "/"))) {
      return cleanBasePath(packBase);
    }
    const stripped = locPath.replace(/\/(?:period|timeline|admin|collab)(?:\/.*)?$/, "").replace(/\/index\.html$/, "");
    return cleanBasePath(stripped);
  }

  function resolveDataSourceConfig(overrides = {}) {
    const g = typeof window !== "undefined" ? window : globalThis;
    const globalCfg = (g && g.DAYLINE_DATA_SOURCE_CONFIG && typeof g.DAYLINE_DATA_SOURCE_CONFIG === "object")
      ? g.DAYLINE_DATA_SOURCE_CONFIG
      : {};
    const metaMode = typeof document !== "undefined"
      ? document.querySelector('meta[name="dayline-data-mode"]')?.getAttribute("content")
      : "";
    const locPath = typeof g?.location?.pathname === "string" ? g.location.pathname : "";
    const rawMode = String(overrides.mode || globalCfg.mode || metaMode || "").trim();
    const mode = VALID_MODES.has(rawMode) ? rawMode : "d1-api";
    const basePath = overrides.basePath !== undefined
      ? cleanBasePath(overrides.basePath)
      : (globalCfg.basePath !== undefined
          ? cleanBasePath(globalCfg.basePath)
          : detectSubpathFromScript(locPath));
    const staticBaseRaw = overrides.staticBase ?? globalCfg.staticBase ?? (basePath ? `${basePath}/data` : "/data");
    const staticBase = String(staticBaseRaw).replace(/\/+$/, "");
    return { mode, basePath, staticBase };
  }

  function validDay(value) {
    return ISO_DATE_RE.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
  }

  function calendarWindow(search) {
    if (resolveDataSourceConfig().mode !== "local-api") return null;
    const params = new URLSearchParams(search);
    const from = params.get("archiveFrom"), to = params.get("archiveEnd");
    return validDay(from) && validDay(to) && from <= to ? { from, to } : null;
  }

  // The API window and the user's zoom inside it are independent. Keep both on reload.
  function workspaceWindow(search, broadcasts) {
    if (resolveDataSourceConfig().mode !== "local-api") return null;
    const params = new URLSearchParams(search);
    const from = params.get("from"), end = params.get("end");
    if (!validDay(from) || !validDay(end) || from > end) return null;
    const last = (broadcasts || []).reduce((day, row) =>
      row.broadcastDate >= from && row.broadcastDate <= end && row.broadcastDate > day ? row.broadcastDate : day, "");
    return {
      calendar: "../?month=" + (last || end).slice(0, 7) + "&archiveFrom=" + from + "&archiveEnd=" + end,
      preserve(target) {
        target.set("from", from);
        target.set("end", end);
      },
      search(target) {
        target.set("view", "search");
        if (!target.has("month")) target.set("month", (last || end).slice(0, 7));
        target.set("archiveFrom", from);
        target.set("archiveEnd", end);
        if (!target.has("from")) target.set("from", from);
        if (!target.has("to")) target.set("to", end);
      }
    };
  }

  function buildPeriodQueryParams(searchStr = "", { isTimeline = false } = {}) {
    const q = new URLSearchParams(searchStr || "");
    const out = new URLSearchParams();
    // from/to selects a viewport. Only forward a historical lower bound outside the rolling year (370d cushion for leap/TZ).
    const from = q.get("from"), to = q.get("to"), qEnd = q.get("end");
    const effEnd = qEnd || to;
    const recentRange = from && effEnd && effEnd >= from && !qEnd && ISO_DATE_RE.test(effEnd)
      && Date.parse(from) >= Date.now() - 370 * 86_400_000
      && (Date.parse(effEnd) - Date.parse(from)) <= 370 * 86_400_000;
    const qFrom = recentRange ? null : from;
    const qBroadcast = q.get("broadcast");
    if (qFrom && ISO_DATE_RE.test(qFrom)) out.set("from", qFrom);
    if (!recentRange && effEnd && ISO_DATE_RE.test(effEnd)) out.set("end", effEnd);
    if (qBroadcast && PERIOD_BROADCAST_RE.test(qBroadcast)) out.set("broadcast", qBroadcast);
    if (isTimeline) {
      out.set("months", "12");
    } else if (qFrom || qEnd) {
      const explicitM = q.has("months") ? Number(q.get("months")) : NaN;
      if ([1, 3, 6, 12].includes(explicitM)) out.set("months", String(explicitM));
    } else {
      const explicitM = q.has("months") ? Number(q.get("months")) : NaN;
      const qMonths = [1, 3, 6, 12].includes(explicitM) ? explicitM : 12;
      out.set("months", String(qMonths));
    }
    return out;
  }

  function seekSecondFromInterval(startSec, endSec) {
    if (!Number.isFinite(startSec) || startSec < 0) return 0;
    let sec = Math.ceil(startSec - 1e-9);
    if (Number.isFinite(endSec) && endSec > startSec && sec >= endSec) {
      sec = Math.max(0, Math.floor(startSec));
    }
    return Math.max(0, sec);
  }

  function hydrateVerifiedInterval(raw, editVideoId, bLookup, arList = []) {
    if (!Array.isArray(raw)) {
      if (!raw || typeof raw !== "object") return raw;
      return raw;
    }
    const [intervalId, editStart, editEnd, sourceStart, sourceEnd, platCode, sourceVideoId, broadcastId, attributionTier, rawAr] = raw;
    const sourcePlatform = platCode === "y" ? "youtube" : "chzzk";
    const editSeekSec = seekSecondFromInterval(editStart, editEnd);
    const sourceSeekSec = seekSecondFromInterval(sourceStart, sourceEnd);
    const tb = (broadcastId && bLookup.get(broadcastId)) || (sourceVideoId ? bLookup.get(`${sourcePlatform}:${sourceVideoId}`) : null) || null;
    const assemblyRevision = typeof rawAr === "number" ? (arList[rawAr] || "") : (rawAr || "");
    return {
      intervalId,
      sceneId: `vodmatch-scene-${intervalId}`,
      editStart,
      editEnd,
      sourceStart,
      sourceEnd,
      editSeekSec,
      sourceSeekSec,
      sourcePlatform,
      sourceVideoId,
      ...(attributionTier ? { attributionTier } : {}),
      ...(assemblyRevision ? { assemblyRevision } : {}),
      broadcastId: tb?.id || broadcastId || null,
      broadcastTitle: tb?.displayTitle || tb?.title || null,
      broadcastDate: tb?.broadcastDate || null,
      sourceSeekUrl: sourcePlatform === "chzzk"
        ? `https://chzzk.naver.com/video/${sourceVideoId}?currentTime=${sourceSeekSec}`
        : `https://www.youtube.com/watch?v=${sourceVideoId}&t=${sourceSeekSec}s`,
      editSeekUrl: `https://www.youtube.com/watch?v=${editVideoId}&t=${editSeekSec}s`
    };
  }

  function hydrateVideoMetrics(metrics, videoId, url, tsList = []) {
    if (!metrics || typeof metrics !== "object") return metrics;
    const out = {};
    for (const key of ["views", "likes"]) {
      const m = metrics[key];
      if (!m) continue;
      if (Array.isArray(m)) {
        const [v, rawO, mv, mf, rawAb, a, u, s, sc] = m;
        const obsAt = typeof rawO === "number" ? (tsList[rawO] || null) : (rawO || null);
        const ageBucket = rawAb === 0 ? "lt7d" : (rawAb === 1 ? "7to30d" : (rawAb === 2 ? "ge30d" : (rawAb === 3 ? "all" : (rawAb || undefined))));
        out[key] = {
          platform: "YouTube",
          kind: key === "views" ? "video_views" : "video_likes",
          value: v,
          ...(ageBucket ? { ageBucket } : {}),
          targetVideoId: videoId,
          targetUrl: url || `https://www.youtube.com/watch?v=${videoId}`,
          observedAt: obsAt,
          sourceId: s || null,
          ...(Number.isFinite(mv) ? { matureValue: mv } : {}),
          ...(Number.isFinite(mf) ? { maturityFactor: mf } : {}),
          ...(a ? { attribution: a } : {}),
          ...(u !== undefined ? { usedForSelection: Boolean(u) } : {}),
          ...(sc ? { scope: sc } : {})
        };
        continue;
      }
      if ("value" in m && !("v" in m)) {
        out[key] = m;
        continue;
      }
      out[key] = {
        platform: "YouTube",
        kind: key === "views" ? "video_views" : "video_likes",
        value: m.v,
        ...(m.ab ? { ageBucket: m.ab } : {}),
        targetVideoId: videoId,
        targetUrl: url || `https://www.youtube.com/watch?v=${videoId}`,
        observedAt: m.o || null,
        sourceId: m.s || null,
        ...(Number.isFinite(m.mv) ? { matureValue: m.mv } : {}),
        ...(Number.isFinite(m.mf) ? { maturityFactor: m.mf } : {}),
        ...(m.a ? { attribution: m.a } : {}),
        ...(m.u !== undefined ? { usedForSelection: Boolean(m.u) } : {}),
        ...(m.sc ? { scope: m.sc } : {})
      };
    }
    return out;
  }

  function hydratePeriodPayload(payload) {
    if (!payload || typeof payload !== "object") return payload;
    if (payload._hydrated || !payload.compact) return payload;
    const arList = Array.isArray(payload._ar) ? payload._ar : [];
    const mtList = Array.isArray(payload._mt) ? payload._mt : [];
    const tsList = Array.isArray(payload._ts) ? payload._ts : [];
    const chMainId = payload.channel?.id || "";
    const ytMainCh = payload.channel?.youtubeChannelId || "";
    const ytVodCh = payload.channel?.youtubeVodChannelId || "";
    const broadcastsRaw = Array.isArray(payload.broadcasts) ? payload.broadcasts : [];
    const bLookup = new Map();
    for (const b of broadcastsRaw) {
      if (!b || typeof b !== "object") continue;
      if (b.id) bLookup.set(b.id, b);
      if (b.originalVodId) bLookup.set(`chzzk:${b.originalVodId}`, b);
      if (b.originalBroadcastId) bLookup.set(b.originalBroadcastId, b);
    }

    const hydrateCandidate = (cand, defaultKind, defaultChannel) => {
      if (!cand || typeof cand !== "object") return cand;
      const vid = cand.videoId;
      const isShort = (cand.videoKind || defaultKind) === "youtube_short" || Boolean(cand.isShort);
      const vidUrl = cand.url || (isShort ? `https://www.youtube.com/shorts/${vid}` : `https://www.youtube.com/watch?v=${vid}`);
      const thumbUrl = cand.thumbnailUrl || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
      const cats = Array.isArray(cand.categories) ? cand.categories : [];
      const ownCats = Array.isArray(cand.ownCategories) ? cand.ownCategories : cats;
      const verifiedIntervals = (cand.verifiedIntervals || []).map(iv => hydrateVerifiedInterval(iv, vid, bLookup, arList));
      const ivByBroadcastId = new Map();
      for (const iv of verifiedIntervals) {
        if (!iv?.broadcastId) continue;
        if (!ivByBroadcastId.has(iv.broadcastId)) ivByBroadcastId.set(iv.broadcastId, []);
        ivByBroadcastId.get(iv.broadcastId).push(iv);
      }
      const relatedBroadcasts = (cand.relatedBroadcasts || []).map(rb => {
        if (!Array.isArray(rb)) return rb;
        const [broadcastId, matchStatus, relationScope] = rb;
        const b = bLookup.get(broadcastId) || null;
        const firstRep = b?.links?.youtubeReplays?.[0] || null;
        const repVid = Array.isArray(firstRep) ? firstRep[0] : firstRep?.videoId;
        const repExact = Array.isArray(firstRep) ? Boolean((firstRep[1] || 0) & 1) : Boolean(firstRep?.exactClockVerified);
        const repUrl = (!Array.isArray(firstRep) && firstRep?.url) || (repVid ? `https://www.youtube.com/watch?v=${repVid}` : null);
        return {
          broadcastId,
          broadcastDate: b?.broadcastDate || null,
          broadcastTitle: b?.displayTitle || b?.title || null,
          categories: b?.categories || [],
          eventIds: b?.eventIds || [],
          vodUrl: b?.links?.vod === 1 && b?.originalVodId
            ? `https://chzzk.naver.com/video/${b.originalVodId}`
            : (b?.links?.vod?.url || (b?.originalVodId && b?.links?.vod ? `https://chzzk.naver.com/video/${b.originalVodId}` : null)),
          vodId: b?.originalVodId || null,
          youtubeReplayUrl: repUrl,
          youtubeReplayExactClock: repExact,
          matchStatus: matchStatus || cand.matchStatus || "date_only",
          relationScope: relationScope || "date_only",
          intervals: ivByBroadcastId.get(broadcastId) || []
        };
      });
      let pubDate = cand.publishedDate;
      if (!pubDate && cand.publishedAt) {
        const ms = Date.parse(cand.publishedAt);
        if (Number.isFinite(ms)) pubDate = new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
      }
      const out = {
        id: cand.id || `youtube:${vid}`,
        videoId: vid,
        channelId: cand.channelId || defaultChannel,
        ...cand,
        editRecommendationScore: cand.editRecommendationScore != null && Number.isFinite(Number(cand.editRecommendationScore)) ? Number(cand.editRecommendationScore) : null,
        shortRecommendationScore: cand.shortRecommendationScore != null && Number.isFinite(Number(cand.shortRecommendationScore)) ? Number(cand.shortRecommendationScore) : null,
        replayRecommendationScore: cand.replayRecommendationScore != null && Number.isFinite(Number(cand.replayRecommendationScore)) ? Number(cand.replayRecommendationScore) : null,
        ...(cand.isContentKey ? { isContentKey: true } : {}),
        ...(cand.agentStandaloneLocked ? { agentStandaloneLocked: true } : {}),
        ...(pubDate !== undefined ? { publishedDate: pubDate } : {}),
        url: vidUrl,
        thumbnailUrl: thumbUrl,
        videoKind: cand.videoKind || defaultKind,
        playbackStatus: cand.playbackStatus || "playable",
        categories: cats,
        ownCategories: ownCats,
        topicActivityIds: Array.isArray(cand.topicActivityIds) ? cand.topicActivityIds : [],
        verifiedIntervals,
        relatedBroadcasts,
        ...(cand.metrics ? { metrics: hydrateVideoMetrics(cand.metrics, vid, vidUrl, tsList) } : {})
      };
      if (defaultKind === "youtube_edit" || defaultKind === "youtube_short") {
        out.dateCandidateOnly = Boolean(cand.dateCandidateOnly);
        out.episodeVerified = Boolean(cand.episodeVerified);
        out.intervalVerified = Boolean(cand.intervalVerified);
        out.usedForSelection = Boolean(cand.usedForSelection);
      } else if (defaultKind === "youtube_full_replay") {
        out.broadcastDates = Array.isArray(cand.broadcastDates) ? cand.broadcastDates : [];
        out.exactClockVerified = Boolean(cand.exactClockVerified);
        out.episodeVerified = Boolean(cand.episodeVerified);
        out.dateCandidateOnly = Boolean(cand.dateCandidateOnly);
        out.usedForSelection = Boolean(cand.usedForSelection);
      }
      return out;
    };

    const editCandidates = (payload.editCandidates || []).map(e => hydrateCandidate(e, "youtube_edit", ytMainCh));
    const shortCandidates = (payload.shortCandidates || []).map(s => hydrateCandidate(s, "youtube_short", ytMainCh));
    const replayCandidates = (payload.replayCandidates || []).map(r => hydrateCandidate(r, "youtube_full_replay", ytVodCh));

    const editCandMap = new Map(editCandidates.map(e => [e.videoId, e]));
    const shortCandMap = new Map(shortCandidates.map(s => [s.videoId, s]));
    const replayCandMap = new Map(replayCandidates.map(r => [r.videoId, r]));

    const sourceMap = new Map((payload.sources || []).map(s => [s.id, s]));
    const ensureSource = (id, title, url) => {
      if (!id || sourceMap.has(id)) return;
      sourceMap.set(id, { id, title, url });
    };

    const broadcasts = broadcastsRaw.map(b => {
      if (!b || typeof b !== "object") return b;
      const defaultVodId = b.originalVodId || "";
      const rawMetrics = b.metrics || {};
      const metrics = {};
      for (const [k, m] of Object.entries(rawMetrics)) {
        if (k === "chzzkVodViews" && m === 1 && metrics.vodViews) {
          metrics.chzzkVodViews = { ...metrics.vodViews };
          continue;
        }
        if (Array.isArray(m)) {
          const [v, ti, rawO, t] = m;
          const tpl = (typeof ti === "number" && ti >= 0) ? (mtList[ti] || {}) : {};
          const obsAt = typeof rawO === "number" ? (tsList[rawO] || null) : (rawO || null);
          metrics[k] = {
            ...tpl,
            value: v,
            ...(obsAt ? { observedAt: obsAt } : {}),
            targetId: t || b.id
          };
          continue;
        }
        if (!m || typeof m !== "object") {
          metrics[k] = m;
          continue;
        }
        const tpl = (typeof m._ti === "number" && m._ti >= 0) ? (mtList[m._ti] || {}) : {};
        if ("_ti" in m || ("v" in m && !("value" in m))) {
          metrics[k] = {
            ...tpl,
            value: m.v,
            ...(m.o ? { observedAt: m.o } : {}),
            targetId: m.t || b.id
          };
        } else {
          metrics[k] = {
            ...m,
            targetId: m.targetId || b.id,
            ...((k === "vodViews" || k === "chzzkVodViews" || k === "editViews") && !m.unit ? { unit: "views" } : {}),
            ...(k === "peakViewers" && !m.unit ? { unit: "viewers" } : {})
          };
        }
      }
      if (metrics.chzzkVodViews === 1 && metrics.vodViews) {
        metrics.chzzkVodViews = { ...metrics.vodViews };
      }

      let recordKey = b.recordKey;
      if (!recordKey && b.startedAt && b.clockKnown !== false && !b.startApproximate) {
        const ms = Date.parse(b.startedAt);
        if (Number.isFinite(ms)) recordKey = `record:collector:${new Date(ms).toISOString()}`;
      }

      const activityObservations = Array.isArray(b.activityObservations)
        ? b.activityObservations.map(ao => Array.isArray(ao)
            ? {
                eventId: ao[0],
                activityDate: ao[1],
                ...(ao[2] ? { title: ao[2] } : {}),
                ...(ao[3] ? { role: ao[3] } : {}),
                sourceId: "collector"
              }
            : ao)
        : [];

      let scoreSnapshot = b.scoreSnapshot;
      if (Array.isArray(scoreSnapshot)) {
        const [value, cohortSize, rawCg, tier1, rawFv, components] = scoreSnapshot;
        const comparisonGroup = typeof rawCg === "number" ? (arList[rawCg] || "") : (rawCg || "");
        const formulaVersion = typeof rawFv === "number" ? (arList[rawFv] || "") : (rawFv || "");
        scoreSnapshot = {
          value,
          ...(cohortSize != null ? { cohortSize } : {}),
          ...(comparisonGroup ? { comparisonGroup } : {}),
          ...(Number.isFinite(tier1) ? { tier1MomentScore: tier1 } : {}),
          ...(formulaVersion ? { formulaVersion } : {}),
          ...(components ? { components } : {})
        };
      }

      const contentChanges = Array.isArray(b.contentChanges)
        ? b.contentChanges.map(c => Array.isArray(c)
            ? {
                at: c[0] || "",
                category: c[1] || "",
                title: c[2] || "",
                content: c[3] || "",
                ...(Number.isFinite(c[4]) ? { startOffsetSec: c[4] } : {}),
                ...(Number.isFinite(c[5]) ? { durationSec: c[5] } : {})
              }
            : c)
        : undefined;

      const contentSegments = Array.isArray(b.contentSegments)
        ? b.contentSegments.map(sg => Array.isArray(sg)
            ? {
                category: sg[1] || "",
                eventIds: Array.isArray(sg[2]) ? sg[2] : [],
                title: sg[0] || "",
                startOffsetSec: Number.isFinite(sg[4]) ? sg[4] : null,
                durationSec: Number.isFinite(sg[5]) ? sg[5] : null,
                source: sg[3] || "clause",
                ...(sg[6] ? { editTitleHint: sg[6] } : {})
              }
            : sg)
        : undefined;

      const edits = (b.links?.edits || []).map(rawEd => {
        const ed = Array.isArray(rawEd)
          ? {
              videoId: rawEd[0],
              dateCandidateOnly: Boolean((rawEd[1] || 0) & 1),
              episodeVerified: Boolean((rawEd[1] || 0) & 2),
              intervalVerified: Boolean((rawEd[1] || 0) & 4),
              usedForSelection: Boolean((rawEd[1] || 0) & 8),
              ...(rawEd[2] ? { matchStatus: rawEd[2] } : {}),
              ...(rawEd[3] ? { relationScope: rawEd[3] } : {}),
              ...(rawEd[4] ? { attribution: rawEd[4] } : {}),
              ...(rawEd[5] ? { attributionTier: rawEd[5] } : {}),
              ...(rawEd[6] ? { originalVodId: rawEd[6] } : {}),
              ...(rawEd[7] ? { totalVerifiedIntervalCount: rawEd[7] } : {}),
              ...(Array.isArray(rawEd[8]) ? { ivIds: rawEd[8] } : {})
            }
          : rawEd;
        if (!ed || typeof ed !== "object") return ed;
        const cand = editCandMap.get(ed.videoId) || shortCandMap.get(ed.videoId);
        const editSourceId = `youtube-edit:${ed.videoId}`;
        const url = ed.url || cand?.url || `https://www.youtube.com/watch?v=${ed.videoId}`;
        const title = ed.title || cand?.title || "YouTube 편집 영상";
        ensureSource(editSourceId, title, url);
        if (!cand && !Array.isArray(ed.ivIds)) {
          const verifiedIntervals = (ed.verifiedIntervals || []).map(iv => hydrateVerifiedInterval(iv, ed.videoId, bLookup, arList));
          return { ...ed, url, title, verifiedIntervals, sourceIds: ed.sourceIds || [editSourceId] };
        }
        const candIvs = cand?.verifiedIntervals || [];
        const ivIdSet = Array.isArray(ed.ivIds) ? new Set(ed.ivIds) : null;
        const verifiedIntervals = ivIdSet
          ? candIvs.filter(iv => ivIdSet.has(iv.intervalId))
          : (Array.isArray(ed.verifiedIntervals)
              ? ed.verifiedIntervals.map(iv => hydrateVerifiedInterval(iv, ed.videoId, bLookup, arList))
              : candIvs.filter(iv => iv.broadcastId === b.id || (defaultVodId && iv.sourceVideoId === defaultVodId)));
        const { ivIds: _dropIv, ...edRest } = ed;
        return {
          id: `youtube:${ed.videoId}`,
          videoId: ed.videoId,
          title,
          url,
          thumbnailUrl: cand?.thumbnailUrl ?? null,
          durationSeconds: cand?.durationSeconds ?? null,
          publishedOn: cand?.publishedDate ?? null,
          publishedAt: cand?.publishedAt ?? null,
          playbackStatus: cand?.playbackStatus || "unverified",
          originalVodId: ed.originalVodId || defaultVodId || null,
          attributionTier: ed.attributionTier || null,
          relationScope: ed.relationScope || "date_only",
          categories: cand?.categories || [],
          topicActivityIds: cand?.topicActivityIds || [],
          ...(cand?.topicHint ? { topicHint: cand.topicHint } : {}),
          ...(Array.isArray(cand?.excludedActivityIds) && cand.excludedActivityIds.length ? { excludedActivityIds: [...cand.excludedActivityIds] } : {}),
          ...(cand?.curationSource ? { curationSource: cand.curationSource } : {}),
          ...(cand?.managerLocked ? { managerLocked: true } : {}),
          ...(cand?.agentStandaloneLocked ? { agentStandaloneLocked: true } : {}),
          ...(cand?.editRecommendationScore != null ? { editRecommendationScore: cand.editRecommendationScore } : {}),
          ...(cand?.isKey ? { isKey: true } : {}),
          ...(cand?.isContentKey ? { isContentKey: true } : {}),
          ...(cand?.metrics ? { metrics: cand.metrics } : {}),
          sourceIds: [editSourceId],
          verificationScope: ed.verificationScope || "published-relation",
          attribution: ed.attribution || "same-day-unattributed",
          matchStatus: ed.matchStatus || "date_only",
          dateCandidateOnly: Boolean(ed.dateCandidateOnly),
          episodeVerified: Boolean(ed.episodeVerified),
          intervalVerified: Boolean(ed.intervalVerified),
          usedForSelection: Boolean(ed.usedForSelection),
          verifiedIntervals,
          ...edRest
        };
      });

      const youtubeReplays = (b.links?.youtubeReplays || []).map(rawRp => {
        const rp = Array.isArray(rawRp)
          ? {
              videoId: rawRp[0],
              exactClockVerified: Boolean((rawRp[1] || 0) & 1),
              dateCandidateOnly: Boolean((rawRp[1] || 0) & 2),
              episodeVerified: Boolean((rawRp[1] || 0) & 4),
              intervalVerified: Boolean((rawRp[1] || 0) & 8),
              usedForSelection: Boolean((rawRp[1] || 0) & 16),
              ...(rawRp[2] ? { matchStatus: rawRp[2] } : {}),
              ...(rawRp[3] ? { relationScope: rawRp[3] } : {}),
              ...(rawRp[4] ? { attribution: rawRp[4] } : {}),
              ...(Array.isArray(rawRp[5]) ? { verifiedIntervals: rawRp[5] } : {})
            }
          : rawRp;
        if (!rp || typeof rp !== "object") return rp;
        const cand = replayCandMap.get(rp.videoId);
        const verifiedIntervals = (rp.verifiedIntervals || []).map(iv => hydrateVerifiedInterval(iv, rp.videoId, bLookup, arList));
        if (!cand && !rp.verifiedIntervals?.some(Array.isArray)) return { ...rp, verifiedIntervals };
        const { verifiedIntervals: _rawVerifiedIntervals, ...rpRest } = rp;
        return {
          ...rpRest,
          id: `youtube:${rp.videoId}`,
          videoId: rp.videoId,
          ...(rp.channelId || cand?.channelId || ytVodCh ? { channelId: rp.channelId || cand?.channelId || ytVodCh } : {}),
          ...((rp.membershipOnly || cand?.membershipOnly) ? { membershipOnly: true } : {}),
          title: rp.title || cand?.title || "YouTube 다시보기",
          url: rp.url || cand?.url || `https://www.youtube.com/watch?v=${rp.videoId}`,
          thumbnailUrl: cand?.thumbnailUrl ?? null,
          durationSeconds: cand?.durationSeconds ?? null,
          publishedOn: cand?.publishedDate ?? null,
          publishedAt: cand?.publishedAt ?? null,
          playbackStatus: cand?.playbackStatus || "unverified",
          categories: cand?.categories || [],
          topicActivityIds: cand?.topicActivityIds || [],
          ...(cand?.topicHint ? { topicHint: cand.topicHint } : {}),
          ...(Array.isArray(cand?.excludedActivityIds) && cand.excludedActivityIds.length ? { excludedActivityIds: [...cand.excludedActivityIds] } : {}),
          ...(cand?.curationSource ? { curationSource: cand.curationSource } : {}),
          ...(cand?.managerLocked ? { managerLocked: true } : {}),
          ...(cand?.metrics ? { metrics: cand.metrics } : {}),
          relationScope: rp.relationScope || "date_only",
          attribution: rp.attribution || "date-only-unattributed",
          matchStatus: rp.matchStatus || "date_only",
          exactClockVerified: Boolean(rp.exactClockVerified),
          dateCandidateOnly: Boolean(rp.dateCandidateOnly),
          episodeVerified: Boolean(rp.episodeVerified),
          intervalVerified: Boolean(rp.intervalVerified),
          usedForSelection: Boolean(rp.usedForSelection),
          ...(verifiedIntervals.length ? { verifiedIntervals } : {})
        };
      });

      let hydratedVod = b.links?.vod;
      if (defaultVodId && hydratedVod) {
        if (hydratedVod === 1) {
          hydratedVod = {
            url: `https://chzzk.naver.com/video/${defaultVodId}`,
            title: b.title || "",
            matchStatus: "verified",
            playbackStatus: "playable"
          };
        } else if (typeof hydratedVod === "object" && !hydratedVod.url) {
          hydratedVod = {
            url: `https://chzzk.naver.com/video/${defaultVodId}`,
            title: hydratedVod.title !== undefined ? hydratedVod.title : (b.title || ""),
            matchStatus: hydratedVod.matchStatus || "verified",
            playbackStatus: hydratedVod.playbackStatus || "playable",
            ...hydratedVod
          };
        }
      }
      if (defaultVodId && hydratedVod?.url) {
        ensureSource(`chzzk-vod:${defaultVodId}`, "치지직 다시보기", hydratedVod.url);
      }

      const existingScenes = Array.isArray(b.links?.scenes) ? b.links.scenes : [];
      const existingSceneIds = new Set(existingScenes.map(s => s?.id).filter(Boolean));
      const replayIdSet = new Set((youtubeReplays || []).map(r => r?.videoId).filter(Boolean));
      const rebuiltVodmatchScenes = [];
      for (const e of edits) {
        const cleanTitle = String(e.title || "").replace(/^【[^】]+】\s*[-–—]?\s*/, "").trim() || e.title || "YouTube 편집 연결 구간";
        for (const iv of e.verifiedIntervals || []) {
          const isChzzkIv = iv.sourcePlatform === "chzzk" && Boolean(defaultVodId) && iv.sourceVideoId === defaultVodId;
          const isYoutubeIv = iv.sourcePlatform === "youtube" && Boolean(iv.sourceVideoId) && (iv.broadcastId ? iv.broadcastId === b.id : replayIdSet.has(iv.sourceVideoId));
          if (!isChzzkIv && !isYoutubeIv) continue;
          if (existingSceneIds.has(iv.sceneId)) continue;
          if (existingScenes.some(s =>
            (s.sourcePlatform || "chzzk") === iv.sourcePlatform &&
            String(s.sourceVideoId || s.originalVodId || defaultVodId) === String(iv.sourceVideoId) &&
            Math.abs(s.offsetSeconds - iv.sourceStart) <= 15)) continue;
          existingSceneIds.add(iv.sceneId);
          const editSourceId = `youtube-edit:${e.videoId}`;
          const srcRefId = isYoutubeIv ? `youtube-replay:${iv.sourceVideoId}` : `chzzk-vod:${defaultVodId}`;
          if (isYoutubeIv) {
            ensureSource(srcRefId, "YouTube 다시보기", `https://www.youtube.com/watch?v=${iv.sourceVideoId}`);
          }
          const origVodId = String(defaultVodId || `youtube:${iv.sourceVideoId}`);
          const srcSeekSec = iv.sourceSeekSec ?? seekSecondFromInterval(iv.sourceStart, iv.sourceEnd);
          const thumbUrl = e.thumbnailUrl || `https://i.ytimg.com/vi/${e.videoId}/hqdefault.jpg`;
          rebuiltVodmatchScenes.push({
            id: iv.sceneId,
            kind: "vodmatch-segment",
            title: cleanTitle,
            shortTitle: cleanTitle.length > 36 ? cleanTitle.slice(0, 35) + "…" : cleanTitle,
            whyWatch: "편집본 채택 구간",
            url: iv.sourceSeekUrl || (isYoutubeIv
              ? `https://www.youtube.com/watch?v=${iv.sourceVideoId}&t=${srcSeekSec}s`
              : `https://chzzk.naver.com/video/${defaultVodId}?currentTime=${srcSeekSec}`),
            sourcePlatform: iv.sourcePlatform,
            sourceVideoId: String(iv.sourceVideoId),
            editUrl: iv.editSeekUrl,
            editVideoId: e.videoId,
            editTitle: e.title,
            editStartSeconds: iv.editSeekSec ?? seekSecondFromInterval(iv.editStart, iv.editEnd),
            editEndSeconds: Math.ceil(iv.editEnd),
            offsetSeconds: srcSeekSec,
            endSeconds: Math.ceil(iv.sourceEnd),
            originalVodId: origVodId,
            approvalStatus: "approved",
            matchStatus: "verified",
            clock: "vod",
            thumbnail: {
              rightsStatus: "public-cdn",
              originalVodId: origVodId,
              sourceUrl: thumbUrl,
              sourceIds: [editSourceId]
            },
            sourceIds: [editSourceId, srcRefId],
            source_spans: [{ span_index: 0, start_sec: iv.sourceStart, end_sec: iv.sourceEnd, duration_sec: Math.max(0.1, iv.sourceEnd - iv.sourceStart) }]
          });
        }
      }
      const scenes = rebuiltVodmatchScenes.length ? [...existingScenes, ...rebuiltVodmatchScenes] : existingScenes;
      const sourceIds = Array.isArray(b.sourceIds) ? b.sourceIds : [
        ...(defaultVodId ? [`chzzk-vod:${defaultVodId}`] : []),
        ...scenes.flatMap(s => s?.sourceIds || [])
      ].filter((v, idx, arr) => arr.indexOf(v) === idx);

      const thumbObj = typeof b.thumbnail === "string"
        ? { rightsStatus: "public-cdn", origin: "chzzk_original", originalVodId: String(defaultVodId || b.id), sourceUrl: b.thumbnail, sourceIds: [] }
        : b.thumbnail;
      const vodThumbObj = b.vodThumbnail === 1
        ? thumbObj
        : (typeof b.vodThumbnail === "string"
            ? { rightsStatus: "public-cdn", origin: "chzzk_original", originalVodId: String(defaultVodId || b.id), sourceUrl: b.vodThumbnail, sourceIds: [] }
            : b.vodThumbnail);
      const thumbnailOrigin = b.thumbnailOrigin || thumbObj?.origin || (vodThumbObj ? "chzzk_original" : "none");

      const selectionReview = b.selectionReview === 1
        ? { status: "approved", sceneIds: scenes.map(s => s.id) }
        : b.selectionReview;

      return {
        ...b,
        recommendationScore: b.recommendationScore != null && Number.isFinite(Number(b.recommendationScore)) ? Number(b.recommendationScore) : null,
        unifiedRecommendationScore: b.unifiedRecommendationScore != null && Number.isFinite(Number(b.unifiedRecommendationScore)) ? Number(b.unifiedRecommendationScore) : null,
        ...(recordKey !== undefined ? { recordKey } : {}),
        channelId: b.channelId || chMainId,
        displayTitle: b.displayTitle || b.title,
        eventIds: Array.isArray(b.eventIds) ? b.eventIds : [],
        activityObservations,
        youtubeReaction: b.youtubeReaction || { hasSignal: false, score: 0 },
        metrics,
        ...(scoreSnapshot !== undefined ? { scoreSnapshot } : {}),
        ...(selectionReview !== undefined ? { selectionReview } : {}),
        ...(thumbObj !== undefined ? { thumbnail: thumbObj } : {}),
        ...(vodThumbObj !== undefined ? { vodThumbnail: vodThumbObj } : {}),
        thumbnailOrigin,
        ...(contentChanges ? { contentChanges } : {}),
        ...(contentSegments ? { contentSegments } : {}),
        links: {
          ...(b.links || {}),
          ...(hydratedVod !== undefined ? { vod: hydratedVod } : {}),
          edits,
          youtubeReplays,
          scenes
        },
        sourceIds
      };
    });

    // Rebuild otherBroadcasts for multi-broadcast edits so cross-broadcast cards render identically
    const entriesByEdit = new Map();
    for (const b of broadcasts) {
      for (const ed of b.links?.edits || []) {
        if (!entriesByEdit.has(ed.videoId)) entriesByEdit.set(ed.videoId, []);
        entriesByEdit.get(ed.videoId).push({ broadcast: b, edit: ed });
      }
    }
    for (const entries of entriesByEdit.values()) {
      if (entries.length < 2) continue;
      for (const { broadcast: b, edit: ed } of entries) {
        if (!Array.isArray(ed.otherBroadcasts)) {
          ed.otherBroadcasts = entries
            .filter(other => other.broadcast.id !== b.id)
            .map(other => ({
              broadcastId: other.broadcast.id,
              broadcastDate: other.broadcast.broadcastDate,
              startedAt: other.broadcast.startedAt,
              broadcastTitle: other.broadcast.displayTitle || other.broadcast.title,
              intervalCount: (other.edit.verifiedIntervals || []).length,
              ...(other.broadcast.links?.vod?.url ? { vodUrl: other.broadcast.links.vod.url } : {})
            }));
        }
      }
    }

    const events = (payload.events || []).map(ev => {
      if (!ev || !Array.isArray(ev.participations)) return ev;
      return {
        ...ev,
        participations: ev.participations.map(p => (p && typeof p === "object" && p.evidence === undefined ? { ...p, evidence: "" } : p))
      };
    });

    const { compact: _dropCompact, _ar: _dropAr, _mt: _dropMt, _ts: _dropTs, ...restPayload } = payload;
    const out = {
      ...restPayload,
      events,
      broadcasts,
      editCandidates,
      shortCandidates,
      replayCandidates,
      sources: [...sourceMap.values()]
    };
    Object.defineProperty(out, "_hydrated", { value: true, enumerable: false });
    return out;
  }

  function mergePeriodShards(basePayloadRaw, shardPayloadsRaw = []) {
    const basePayload = hydratePeriodPayload(basePayloadRaw);
    const shardPayloads = (shardPayloadsRaw || []).map(s => hydratePeriodPayload(s));
    if (!shardPayloads.length) return basePayload;
    const broadcastMap = new Map((basePayload.broadcasts || []).map(b => [b.id, b]));
    const editMap = new Map((basePayload.editCandidates || []).map(e => [e.videoId || e.id, e]));
    const shortMap = new Map((basePayload.shortCandidates || []).map(s => [s.videoId || s.id, s]));
    const replayMap = new Map((basePayload.replayCandidates || []).map(r => [r.videoId || r.id, r]));
    const eventMap = new Map((basePayload.events || []).map(ev => [ev.id, ev]));
    const sourceMap = new Map((basePayload.sources || []).map(s => [s.id, s]));
    for (const shard of shardPayloads) {
      if (!shard || typeof shard !== "object") continue;
      for (const b of shard.broadcasts || []) {
        if (!broadcastMap.has(b.id)) broadcastMap.set(b.id, b);
      }
      for (const e of shard.editCandidates || []) {
        const k = e.videoId || e.id;
        if (!editMap.has(k)) editMap.set(k, e);
      }
      for (const s of shard.shortCandidates || []) {
        const k = s.videoId || s.id;
        if (!shortMap.has(k)) shortMap.set(k, s);
      }
      for (const r of shard.replayCandidates || []) {
        const k = r.videoId || r.id;
        if (!replayMap.has(k)) replayMap.set(k, r);
      }
      for (const ev of shard.events || []) {
        if (!eventMap.has(ev.id)) eventMap.set(ev.id, ev);
      }
      for (const s of shard.sources || []) {
        if (!sourceMap.has(s.id)) sourceMap.set(s.id, s);
      }
    }
    const broadcasts = [...broadcastMap.values()].sort((a, b) =>
      String(a.startedAt || a.broadcastDate || "").localeCompare(String(b.startedAt || b.broadcastDate || ""))
    );
    return {
      ...basePayload,
      broadcasts,
      editCandidates: [...editMap.values()],
      shortCandidates: [...shortMap.values()],
      replayCandidates: [...replayMap.values()],
      events: [...eventMap.values()],
      sources: [...sourceMap.values()]
    };
  }

  function createDataSource(options = {}) {
    const cfg = resolveDataSourceConfig(options);
    const fetcher = options.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    const origin = options.origin || (typeof location !== "undefined" && location.origin && location.origin !== "null" ? location.origin : "http://127.0.0.1");

    const apiHref = (endpoint, params = null) => {
      if (options.relativeUrls) {
        const sp = params ? (params instanceof URLSearchParams ? params : new URLSearchParams(params)) : null;
        const qs = sp ? sp.toString() : "";
        return (cfg.basePath || "") + endpoint + (qs ? "?" + qs : "");
      }
      const url = new URL((cfg.basePath || "") + endpoint, origin);
      if (params) {
        const sp = params instanceof URLSearchParams ? params : new URLSearchParams(params);
        for (const [k, v] of sp.entries()) {
          if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
        }
      }
      return url.href;
    };

    const staticHref = (relPath) => {
      const cleanRel = String(relPath || "").replace(/^\/+/, "");
      const base = cfg.staticBase.startsWith("/") ? cfg.staticBase : "/" + cfg.staticBase;
      return new URL(base + "/" + cleanRel, origin).href;
    };

    let manifestPromise = null;
    async function loadManifest(signal) {
      if (!manifestPromise) {
        manifestPromise = fetcher(staticHref("manifest.json"), { cache: "no-store", signal })
          .then(res => (res.ok ? res.json() : null))
          .catch(() => null);
      }
      return manifestPromise;
    }

    async function loadStaticJson(relPath, signal, fallback = null) {
      try {
        const res = await fetcher(staticHref(relPath), { cache: "default", signal });
        if (!res.ok) return fallback;
        return await res.json();
      } catch {
        return fallback;
      }
    }

    function neededArchiveYears(manifest, queryParams) {
      const availYears = Array.isArray(manifest?.shards?.periodYears) ? manifest.shards.periodYears : [];
      if (!availYears.length) return [];
      const from = queryParams.get("from") || "";
      const end = queryParams.get("end") || "";
      const broadcastId = queryParams.get("broadcast") || "";
      if (broadcastId) {
        // Explicit broadcast deep link might reside in an older year shard.
        return availYears;
      }
      if (!from && !end) return [];
      const minY = ISO_DATE_RE.test(from) ? Number(from.slice(0, 4)) : availYears[0];
      const maxY = ISO_DATE_RE.test(end) ? Number(end.slice(0, 4)) : availYears[availYears.length - 1];
      return availYears.filter(y => y >= minY && y <= maxY);
    }

    async function loadStaticPeriod(queryParams, { signal, defaultMonths = 12 } = {}) {
      const manifest = await loadManifest(signal);
      const indexFile = manifest?.shards?.periodIndex || "period-index.json";
      const basePayload = await loadStaticJson(indexFile, signal, null);
      if (!basePayload) throw new Error("정적 기간 자료를 찾을 수 없습니다.");
      const years = neededArchiveYears(manifest, queryParams).filter(y => y !== manifest?.shards?.indexYear);
      const shards = years.length
        ? await Promise.all(years.map(y => loadStaticJson(`period-archive-${y}.json`, signal, null)))
        : [];
      const merged = mergePeriodShards(basePayload, shards);
      const qFrom = queryParams.get("from");
      const qEnd = queryParams.get("end");
      const qMonths = Number(queryParams.get("months"));
      return {
        ...merged,
        ...(qEnd ? { defaultEndDate: qEnd } : {}),
        ...(qFrom ? { requestedFrom: qFrom } : {}),
        defaultMonths: [1, 3, 6, 12].includes(qMonths) ? qMonths : (merged.defaultMonths || defaultMonths)
      };
    }

    async function buildStaticArchiveItems(signal) {
      const manifest = await loadManifest(signal);
      const indexPayload = await loadStaticJson(manifest?.shards?.periodIndex || "period-index.json", signal, { broadcasts: [], editCandidates: [], replayCandidates: [] });
      const availYears = Array.isArray(manifest?.shards?.periodYears) ? manifest.shards.periodYears : [];
      const extraYears = availYears.filter(y => y !== manifest?.shards?.indexYear);
      const shards = extraYears.length
        ? await Promise.all(extraYears.map(y => loadStaticJson(`period-archive-${y}.json`, signal, null)))
        : [];
      const merged = mergePeriodShards(indexPayload, shards);
      const videoMap = new Map();
      for (const b of merged.broadcasts || []) {
        if (b.links?.vod?.matchStatus === "verified" && b.links.vod.url) {
          const rawCandidateId = String(b.originalVodId || "").replace(/^chzzk:/, "");
          const fallbackId = String(b.id || "").startsWith("chzzk:") ? String(b.id).slice(6) : "";
          const id = /^[1-9]\d{0,19}$/.test(rawCandidateId) ? rawCandidateId : (/^[1-9]\d{0,19}$/.test(fallbackId) ? fallbackId : "");
          if (id) {
            videoMap.set("chzzk:" + id, {
              kind: "video",
              video: {
                key: "chzzk:" + id,
                platform: "chzzk",
                videoId: id,
                url: b.links.vod.url,
                title: b.links.vod.title || b.displayTitle || b.title,
                broadcastStartAt: b.startedAt || null,
                publishedOn: b.broadcastDate || "",
                publishedAt: b.startedAt || "",
                durationSeconds: b.durationSeconds ?? null,
                thumbnailUrl: b.vodThumbnail?.url || b.thumbnail?.url || null,
                categories: b.categories || [],
                activityIds: b.eventIds || [],
                videoKind: "chzzk_vod",
                playbackStatus: b.links.vod.playbackStatus || "playable",
                metrics: b.metrics || {},
                relations: [{ date: b.broadcastDate, relation: "broadcast_replay" }]
              }
            });
          }
        }
        for (const rep of b.links?.youtubeReplays || []) {
          if (!rep?.videoId) continue;
          const k = "youtube:" + rep.videoId;
          const existing = videoMap.get(k);
          const rel = { date: b.broadcastDate, relation: "broadcast_replay" };
          if (existing) {
            existing.video.relations.push(rel);
          } else {
            videoMap.set(k, {
              kind: "video",
              video: {
                key: k,
                platform: "youtube",
                videoId: rep.videoId,
                url: rep.url,
                title: rep.title || b.displayTitle || b.title,
                broadcastStartAt: b.startedAt || null,
                publishedOn: rep.publishedDate || b.broadcastDate || "",
                publishedAt: rep.publishedAt || b.startedAt || "",
                durationSeconds: rep.durationSeconds ?? null,
                thumbnailUrl: rep.thumbnailUrl || null,
                categories: b.categories || [],
                activityIds: b.eventIds || [],
                videoKind: "youtube_full_replay",
                playbackStatus: rep.playbackStatus || "playable",
                metrics: rep.metrics || {},
                relations: [rel]
              }
            });
          }
        }
      }
      for (const [list, kind] of [
        [merged.editCandidates || [], "youtube_edit"],
        [merged.shortCandidates || [], "youtube_short"],
      ]) {
        for (const e of list) {
          if (!e?.videoId) continue;
          const k = "youtube:" + e.videoId;
          if (videoMap.has(k)) continue;
          const rels = (e.relatedBroadcasts || [])
            .filter(rb => rb?.broadcastDate)
            .map(rb => ({ date: rb.broadcastDate, relation: "edit" }));
          if (e.publishedDate) rels.push({ date: e.publishedDate, relation: "upload" });
          const defaultUrl = kind === "youtube_short"
            ? `https://www.youtube.com/shorts/${e.videoId}`
            : `https://www.youtube.com/watch?v=${e.videoId}`;
          videoMap.set(k, {
            kind: "video",
            video: {
              key: k,
              platform: "youtube",
              videoId: e.videoId,
              url: e.url || defaultUrl,
              title: e.title || "",
              broadcastStartAt: e.broadcastStartAt || null,
              publishedOn: e.publishedDate || "",
              publishedAt: e.publishedAt || (e.publishedDate ? `${e.publishedDate}T00:00:00Z` : ""),
              durationSeconds: e.durationSeconds ?? null,
              thumbnailUrl: e.thumbnailUrl || null,
              categories: e.categories || e.ownCategories || [],
              activityIds: e.topicActivityIds || [],
              videoKind: kind,
              playbackStatus: e.playbackStatus || "playable",
              metrics: e.metrics || {},
              relations: rels
            }
          });
        }
      }
      return [...videoMap.values()];
    }

    let staticArchivePromise = null;
    async function loadStaticArchiveBundle(signal) {
      if (!staticArchivePromise) {
        staticArchivePromise = (async () => {
          const indexed = await loadStaticJson("archive-index.json", signal, null);
          if (indexed && Array.isArray(indexed.items)) {
            return {
              items: indexed.items,
              corpusRevision: indexed.corpusRevision || null,
              facets: indexed.facets || { activities: [], categories: [] }
            };
          }
          const manifest = await loadManifest(signal);
          return {
            items: await buildStaticArchiveItems(signal),
            corpusRevision: manifest?.corpusRevision || null,
            facets: { activities: [], categories: [] }
          };
        })();
      }
      return staticArchivePromise;
    }

    function staticItemDate(it) {
      if (it?.date) return String(it.date);
      if (it?.kind === "video") return String(it.video?.publishedOn || "");
      if (it?.kind === "summary") return String(it.summary?.broadcastDate || "");
      return "";
    }

    function staticItemTitle(it) {
      if (it?.kind === "video") return String(it.video?.title || "");
      if (it?.kind === "summary") return String(it.summary?.title || "");
      return String(it?.title || "");
    }

    function staticIsPlayableVideo(v) {
      if (!v || typeof v !== "object") return false;
      if (v.withdrawn === true || v.playbackStatus === "withdrawn") return false;
      if (v.playbackStatus === "playable") return true;
      return Boolean(
        v.platform === "youtube" &&
        v.playbackStatus === "unverified" &&
        v.thumbnailUrl &&
        v.metrics?.viewCount != null
      );
    }

    function staticItemCategories(it) {
      if (it?.kind === "video") return it.video?.categories || [];
      if (it?.kind === "summary") return it.summary?.categories || [];
      const out = [];
      if (it?.category) out.push(it.category);
      for (const ch of it?.changes || []) {
        if (ch?.category) out.push(ch.category);
      }
      return out;
    }

    function staticItemActivityIds(it) {
      if (it?.kind === "video") return it.video?.activityIds || [];
      if (it?.kind === "summary") return it.summary?.activityIds || [];
      return (it?.activities || []).map(a => (typeof a === "string" ? a : a?.id)).filter(Boolean);
    }

    function staticItemHasScenes(it) {
      if (it?.kind === "summary") return Array.isArray(it.summary?.scenes) && it.summary.scenes.length > 0;
      if (it?.kind === "record") {
        return Boolean(
          (it.curation?.scenesCount || 0) > 0 ||
          (it.curation?.gameChaptersCount || 0) > 0 ||
          (it.inlineTimeline || []).some(c => c?.verifiedSeek) ||
          (it.vodmatchIntervals || []).length > 0 ||
          (it.scenes || []).length > 0
        );
      }
      return false;
    }

    function staticItemMatchesVideoKind(it, targetKind) {
      if (!targetKind) return true;
      if (it?.kind === "video") return it.video?.videoKind === targetKind;
      if (it?.kind === "record") {
        if ((it.videos || []).some(v => v?.videoKind === targetKind)) return true;
        if ((it.broadcastReplays || []).some(r => (r?.videoKind || "youtube_full_replay") === targetKind)) return true;
        if ((it.broadcastEdits || []).some(e => (e?.videoKind || "youtube_edit") === targetKind)) return true;
        if (targetKind === "chzzk_vod") {
          return Boolean(it.source === "chzzk_vod" || (it.links || []).some(l => l?.kind === "chzzk"));
        }
        if (targetKind === "youtube_full_replay") {
          return (it.links || []).some(l => l?.kind === "youtube" && l?.relation === "broadcast_replay");
        }
        if (targetKind === "youtube_edit") {
          return (it.links || []).some(l => l?.kind === "youtube" && l?.relation !== "broadcast_replay" && !String(l?.url || "").includes("/shorts/"));
        }
        if (targetKind === "youtube_short") {
          return (it.links || []).some(l => l?.kind === "youtube" && String(l?.url || "").includes("/shorts/"));
        }
      }
      return false;
    }

    function staticItemSearchText(it) {
      if (it?.kind === "video") {
        const v = it.video || {};
        return [v.title, v.videoId, ...(v.categories || [])].filter(Boolean).join(" ").toLocaleLowerCase("ko-KR");
      }
      if (it?.kind === "summary") {
        const s = it.summary || {};
        return [s.videoNo, s.title, s.searchText, ...(s.categories || [])].filter(Boolean).join(" ").toLocaleLowerCase("ko-KR");
      }
      return [
        it?.title,
        it?.category,
        it?.visual?.displayName,
        ...(it?.changes || []).flatMap(c => [c?.title, c?.category])
      ].filter(Boolean).join(" ").toLocaleLowerCase("ko-KR");
    }

    async function getStaticArchiveItems(signal) {
      const bundle = await loadStaticArchiveBundle(signal);
      return bundle.items;
    }

    const CLIENT_CACHE_NAME = "dayline-client-v4";
    const EXPECTED_PERIOD_PV = 12;
    const isCompatiblePeriodPv = d => Boolean(d && (d._pv === EXPECTED_PERIOD_PV || (d._pv === undefined && !d.compact && !d.mode)));
    const REV_STORAGE_KEY = "dayline:corpusRevision";
    const hasCustomFetcher = typeof options.fetch === "function";
    const hasBrowserCacheStorage = () => typeof caches !== "undefined" && Boolean(caches?.open);
    const readStoredRevision = () => {
      try {
        if (typeof localStorage !== "undefined") {
          const v = localStorage.getItem(REV_STORAGE_KEY);
          if (v) return v;
        }
      } catch {}
      try { return typeof sessionStorage !== "undefined" ? (sessionStorage.getItem(REV_STORAGE_KEY) || "") : ""; } catch { return ""; }
    };
    const writeStoredRevision = rev => {
      if (!rev) return;
      const nextRev = String(rev);
      const prevRev = readStoredRevision();
      try { if (typeof localStorage !== "undefined") localStorage.setItem(REV_STORAGE_KEY, nextRev); } catch {}
      try { if (typeof sessionStorage !== "undefined") sessionStorage.setItem(REV_STORAGE_KEY, nextRev); } catch {}
      if (prevRev && prevRev !== nextRev && typeof window !== "undefined" && typeof CustomEvent === "function") {
        try {
          window.dispatchEvent(new CustomEvent("dayline:revision", { detail: { previousRevision: prevRev, corpusRevision: nextRev } }));
        } catch {}
      }
    };
    const resolveClientCacheUrl = urlOrHref => {
      const s = String(urlOrHref || "");
      if (/^https?:\/\//i.test(s)) return s;
      const origin = typeof location !== "undefined" && /^https?:/.test(location.origin || "") ? location.origin : "";
      return origin ? new URL(s, origin).href : s;
    };
    const CACHE_FRESH_MS = 60_000;
    const CACHE_SWR_MAX_MS = 7 * 86_400_000;
    const clientCacheRead = async (urlOrHref, maxAgeMs = CACHE_SWR_MAX_MS, onIncompatiblePv = null) => {
      if (typeof caches === "undefined" || !caches?.open) return null;
      try {
        const keyUrl = resolveClientCacheUrl(urlOrHref);
        if (!/^https?:\/\//i.test(keyUrl)) return null;
        const cache = await caches.open(CLIENT_CACHE_NAME);
        const hit = await cache.match(keyUrl);
        if (!hit) return null;
        const storedAt = Number(hit.headers.get("X-Dayline-Stored-At") || 0);
        const age = storedAt > 0 ? Math.max(0, Date.now() - storedAt) : maxAgeMs + 1;
        if (age > maxAgeMs) return null;
        const cachedRev = hit.headers.get("X-Corpus-Revision") || "";
        const etag = hit.headers.get("X-Dayline-ETag") || hit.headers.get("ETag") || "";
        const knownRev = readStoredRevision();
        const staleRev = Boolean(knownRev && cachedRev && cachedRev !== knownRev);
        const data = await hit.json();
        if (keyUrl.includes("/api/period") && !isCompatiblePeriodPv(data)) {
          onIncompatiblePv?.();
          if (typeof cache.delete === "function") void cache.delete(keyUrl).catch(() => {});
          return null;
        }
        return { data, age, cachedRev, etag, staleRev };
      } catch {
        return null;
      }
    };
    const superseded = rev => {
      const current = readStoredRevision();
      return Boolean(current && rev && current !== rev);
    };
    // Revision IDs are opaque. A reply can only advance the version it started from.
    const isOutdatedReply = (startedRev, rev) => {
      const current = readStoredRevision();
      return Boolean(current && current !== startedRev && current !== rev);
    };
    const clientCacheWrite = async (urlOrHref, dataOrBody, rev = "", etag = "") => {
      const isStr = typeof dataOrBody === "string";
      const effectiveRev = rev || (!isStr ? dataOrBody?.corpusRevision : "") || "";
      if (effectiveRev) writeStoredRevision(effectiveRev);
      if (!hasBrowserCacheStorage() || (!isStr && (!dataOrBody || typeof dataOrBody !== "object"))) return;
      try {
        const keyUrl = resolveClientCacheUrl(urlOrHref);
        if (!/^https?:\/\//i.test(keyUrl)) return;
        const cache = await caches.open(CLIENT_CACHE_NAME);
        if (superseded(effectiveRev)) return;
        await cache.put(keyUrl, new Response(isStr ? dataOrBody : JSON.stringify(dataOrBody), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Dayline-Stored-At": String(Date.now()),
            ...(effectiveRev ? { "X-Corpus-Revision": String(effectiveRev) } : {}),
            ...(etag ? { "X-Dayline-ETag": String(etag) } : {})
          }
        }));
      } catch {}
    };
    const parseJsonResponse = async res => {
      if (typeof res.text === "function") {
        const rawText = await res.text();
        return { rawText, data: JSON.parse(rawText) };
      }
      return { rawText: null, data: await res.json() };
    };

    return {
      config: cfg,
      mode: cfg.mode,
      basePath: cfg.basePath,
      apiHref,
      staticHref,
      buildPeriodApiUrl(searchStr = "", opts = {}) {
        const params = buildPeriodQueryParams(searchStr, opts);
        return apiHref("/api/period", params);
      },
      async fetchPeriod({ search = "", from = "", end = "", months = "", broadcast = "", isTimeline = false, signal = undefined } = {}) {
        if (signal?.aborted) {
          throw signal.reason || new DOMException("Aborted", "AbortError");
        }
        const q = search ? new URLSearchParams(search) : new URLSearchParams();
        if (from) q.set("from", from);
        if (end) q.set("end", end);
        if (months) q.set("months", String(months));
        if (broadcast) q.set("broadcast", broadcast);
        const queryParams = buildPeriodQueryParams(q.toString(), { isTimeline });
        if (cfg.mode === "static-json") {
          return loadStaticPeriod(queryParams, { signal, defaultMonths: isTimeline ? 12 : Number(queryParams.get("months") || 12) });
        }
        const href = apiHref("/api/period", queryParams);
        const resolvedHref = resolveClientCacheUrl(href);
        const g = typeof window !== "undefined" ? window : globalThis;
        const qBc = queryParams.get("broadcast") || "";
        const reqMonths = !queryParams.has("from") && !queryParams.has("end")
          ? Number(queryParams.get("months") || (q.has("viewStart") ? 3 : 0))
          : 0;
        let deletedIncompatiblePv = false;
        const fetchRawWire = (reqSignal, cachedHit = null) => {
          const startedRev = readStoredRevision();
          const hasValidator = Boolean(cachedHit?.etag);
          const forceNoCache = Boolean(cachedHit);
          const fetchOpts = {
            credentials: "same-origin",
            cache: forceNoCache ? "no-cache" : "default",
            ...(hasValidator ? { headers: { "If-None-Match": cachedHit.etag } } : {}),
            ...(reqSignal ? { signal: reqSignal } : {})
          };
          const handleFetchResponse = async res => {
            if (res.status === 304 && cachedHit?.data) {
              const rev304 = res.headers?.get?.("X-Corpus-Revision") || cachedHit.cachedRev || "";
              const etag304 = res.headers?.get?.("ETag") || cachedHit.etag || "";
              if (isOutdatedReply(startedRev, rev304)) return cachedHit.data;
              void clientCacheWrite(href, cachedHit.data, rev304, etag304);
              return cachedHit.data;
            }
            if (!res.ok) throw new Error(`HTTP_${res.status}`);
            let revHeader = res.headers?.get?.("X-Corpus-Revision") || "";
            let etagHeader = res.headers?.get?.("ETag") || "";
            let { rawText, data: rawJson } = await parseJsonResponse(res);
            if (!isCompatiblePeriodPv(rawJson)) {
              if (!forceNoCache) {
                const retryOpts = {
                  credentials: "same-origin",
                  cache: "no-cache",
                  ...(reqSignal ? { signal: reqSignal } : {})
                };
                const retryRes = await Promise.resolve(fetcher(href, retryOpts));
                if (!retryRes.ok) throw new Error(`HTTP_${retryRes.status}`);
                revHeader = retryRes.headers?.get?.("X-Corpus-Revision") || "";
                etagHeader = retryRes.headers?.get?.("ETag") || "";
                ({ rawText, data: rawJson } = await parseJsonResponse(retryRes));
              }
              if (!isCompatiblePeriodPv(rawJson)) return rawJson;
            }
            const rev = revHeader || rawJson?.corpusRevision || "";
            if (isOutdatedReply(startedRev, rev)) return rawJson;
            if (hasBrowserCacheStorage()) {
              void clientCacheWrite(href, rawText ?? rawJson, rev, etagHeader);
            } else if (rev) {
              writeStoredRevision(rev);
            }
            return rawJson;
          };
          if (!hasCustomFetcher && !reqSignal && g && /^https?:\/\//i.test(resolvedHref)) {
            const inflightMap = (g.__DAYLINE_PERIOD_INFLIGHT__ instanceof Map)
              ? g.__DAYLINE_PERIOD_INFLIGHT__
              : (g.__DAYLINE_PERIOD_INFLIGHT__ = new Map());
            const existing = inflightMap.get(resolvedHref);
            if (existing) return existing;
            const reqPromise = Promise.resolve(fetcher(href, fetchOpts))
              .then(handleFetchResponse)
              .finally(() => {
                if (inflightMap.get(resolvedHref) === reqPromise) inflightMap.delete(resolvedHref);
              });
            inflightMap.set(resolvedHref, reqPromise);
            return reqPromise;
          }
          return Promise.resolve(fetcher(href, fetchOpts)).then(handleFetchResponse);
        };
        const networkLoad = (reqSignal = signal, cachedHit = null) => {
          if (reqSignal?.aborted) {
            return Promise.reject(reqSignal.reason || new DOMException("Aborted", "AbortError"));
          }
          return fetchRawWire(reqSignal, cachedHit).then(hydratePeriodPayload);
        };
        const boot = g?.__DAYLINE_PERIOD_BOOT__;
        if (boot && (boot.href === href || resolvedHref === resolveClientCacheUrl(boot.href))) {
          delete g.__DAYLINE_PERIOD_BOOT__;
          try {
            // Boot owns the revision. Its cached payload can predate a completed revalidation.
            const bootData = await boot.promise;
            if (isCompatiblePeriodPv(bootData)) {
              return hydratePeriodPayload(bootData);
            }
            if (hasBrowserCacheStorage()) {
              try {
                const cache = await caches.open(CLIENT_CACHE_NAME);
                if (typeof cache.delete === "function") {
                  const m12Url = resolveClientCacheUrl(apiHref("/api/period", new URLSearchParams({ months: "12" })));
                  await Promise.all([cache.delete(resolvedHref), m12Url !== resolvedHref ? cache.delete(m12Url) : Promise.resolve()]);
                }
              } catch {}
            }
            return fetchRawWire(signal, { forceNoCache: true }).then(hydratePeriodPayload);
          } catch (err) {
            if (signal?.aborted) throw err;
          }
        }
        if (!hasBrowserCacheStorage()) {
          return networkLoad(signal);
        }
        return (async () => {
          const cached = await clientCacheRead(href, CACHE_SWR_MAX_MS, () => { deletedIncompatiblePv = true; });
          if (cached && !cached.staleRev) {
            if (cached.age > CACHE_FRESH_MS) void networkLoad(undefined, cached).catch(() => {});
            return hydratePeriodPayload(cached.data);
          }
          if (reqMonths) {
            const m12Href = apiHref("/api/period", new URLSearchParams({ months: "12" }));
            if (resolveClientCacheUrl(m12Href) !== resolvedHref) {
              const m12Cached = await clientCacheRead(m12Href, CACHE_SWR_MAX_MS, () => { deletedIncompatiblePv = true; });
              const year = m12Cached?.data?.periods?.find?.(p => p.months === 12);
              const start = Number(q.get("viewStart")), end = Number(q.get("viewEnd"));
              const coversView = !q.has("viewStart") || (start < end && start >= Date.parse(year?.startDate)
                && end <= Date.parse(year?.endDate) + 86_400_000);
              const hasBroadcast = !qBc || (Array.isArray(m12Cached?.data?.broadcasts) && m12Cached.data.broadcasts.some(b => b?.id === qBc));
              if (m12Cached?.data && !m12Cached.staleRev && coversView && hasBroadcast) {
                if (m12Cached.age > CACHE_FRESH_MS) void networkLoad(undefined, null).catch(() => {});
                return hydratePeriodPayload({ ...m12Cached.data, defaultMonths: reqMonths });
              }
            }
          }
          return networkLoad(signal, cached || (deletedIncompatiblePv ? { forceNoCache: true } : null));
        })();
      },
      async fetchSchedule({ signal = undefined } = {}) {
        if (cfg.mode === "static-json") {
          return loadStaticJson("schedule.json", signal, { schedule: { events: [], notice: "", linksByDate: {} }, version: 0 });
        }
        const startedRev = readStoredRevision();
        const res = await fetcher(apiHref("/api/schedule"), { cache: "no-store", signal });
        if (!res.ok) throw new Error("SCHEDULE_UNAVAILABLE");
        const revHeader = res.headers?.get?.("X-Corpus-Revision") || "";
        if (revHeader && !isOutdatedReply(startedRev, revHeader)) writeStoredRevision(revHeader);
        return res.json();
      },
      async fetchRecords(month, { signal = undefined } = {}) {
        if (cfg.mode === "static-json") {
          const manifest = await loadManifest(signal);
          const empty = { month, records: [] };
          if (Array.isArray(manifest?.recordMonths) && !manifest.recordMonths.includes(month)) return empty;
          return loadStaticJson(`records/${month}.json`, signal, empty);
        }
        const res = await fetcher(apiHref("/api/records", { month }), { cache: "no-store", signal });
        if (!res.ok) throw new Error("RECORDS_UNAVAILABLE");
        return res.json();
      },
      async fetchGameArtwork({ signal = undefined } = {}) {
        if (cfg.mode === "static-json") {
          return loadStaticJson("game-artwork.json", signal, { games: [] });
        }
        const res = await fetcher(apiHref("/api/game-artwork"), { cache: "no-store", signal: signal || AbortSignal.timeout(4000) });
        if (!res.ok) return { games: [] };
        return res.json();
      },
      async fetchArchive(params = {}, signal = undefined) {
        if (cfg.mode === "static-json") {
          const bundle = await loadStaticArchiveBundle(signal);
          const allItems = bundle.items;
          const reqKind = String(params.kind || "all").trim();
          const q = String(params.q || "").trim().toLocaleLowerCase("ko-KR");
          const qTerms = q ? q.split(/\s+/).filter(Boolean) : [];
          const from = String(params.from || "");
          const to = String(params.to || "");
          const category = String(params.category || "").trim();
          const normCat = category.toLocaleLowerCase("ko-KR");
          const activity = String(params.activity || "").trim();
          const videoKind = String(params.videoKind || "").trim();
          const playableOnly = params.playableOnly === "1" || params.playableOnly === true;
          const hasScenes = params.hasScenes === "1" || params.hasScenes === true;
          const keyOnly = params.keyOnly === "1" || params.keyOnly === true;
          const excludeShort = params.excludeShort === "1" || params.excludeShort === true;
          const rawSort = String(params.sort || "newest").trim();
          const sortDir = rawSort === "oldest" ? "oldest" : (rawSort === "views" ? "views" : "newest");

          const filtered = allItems.filter((it) => {
            if (!it || typeof it !== "object") return false;
            if (reqKind && reqKind !== "all" && it.kind !== reqKind) return false;
            if (it.kind === "video") {
              if (it.video?.withdrawn === true || it.video?.playbackStatus === "withdrawn") return false;
              if (playableOnly && !staticIsPlayableVideo(it.video)) return false;
            } else if (it.kind === "summary") {
              if (it.summary?.withdrawn === true) return false;
              if (playableOnly || videoKind) return false;
            } else if (it.kind === "record") {
              if (playableOnly) {
                const hasPlayableLink = Boolean(
                  it.source === "chzzk_vod" ||
                  (it.videos || []).some(v => v?.playbackStatus === "playable") ||
                  (it.broadcastReplays || []).some(r => r?.playbackStatus === "playable") ||
                  (it.broadcastEdits || []).some(e => e?.playbackStatus === "playable") ||
                  (it.links || []).some(l => l?.kind === "chzzk" || l?.kind === "youtube")
                );
                if (!hasPlayableLink) return false;
              }
            }
            if (hasScenes && !staticItemHasScenes(it)) return false;
            if (keyOnly && !(it.kind === "record" && Boolean(it.curation?.isKey || it.isKey))) return false;
            if (videoKind && !staticItemMatchesVideoKind(it, videoKind)) return false;
            if (normCat && !staticItemCategories(it).some(c => String(c || "").toLocaleLowerCase("ko-KR") === normCat)) {
              return false;
            }
            if (activity && !staticItemActivityIds(it).includes(activity)) return false;
            if (from || to) {
              const dates = [
                staticItemDate(it),
                ...(it.video?.relations || []).map(r => r?.date)
              ].filter(Boolean);
              if (!dates.some(d => (!from || d >= from) && (!to || d <= to))) return false;
            }
            if (qTerms.length) {
              const hay = staticItemSearchText(it);
              if (!qTerms.every(term => hay.includes(term))) return false;
            } else if (excludeShort) {
              if (it.kind === "video") {
                const vk = it.video?.videoKind || "";
                const dur = Number(it.video?.durationSeconds);
                if ((vk === "chzzk_vod" || vk === "youtube_full_replay") && Number.isFinite(dur) && dur > 0 && dur < 600) {
                  return false;
                }
              } else if (it.kind === "record" && it.clockKnown !== false && it.durationKnown !== false) {
                const rStart = Date.parse(it.startAt || "");
                const rEnd = Date.parse(it.endAt || "");
                const rDur = (Number.isFinite(rStart) && Number.isFinite(rEnd) && rEnd > rStart) ? (rEnd - rStart) / 1000 : 0;
                const repDurs = [
                  ...(it.videos || []).filter(v => v?.platform === "chzzk" || v?.videoKind === "youtube_full_replay").map(v => Number(v.durationSeconds)),
                  ...(it.broadcastReplays || []).map(r => Number(r?.durationSeconds))
                ].filter(d => Number.isFinite(d) && d > 0);
                const maxDur = Math.max(rDur, ...(repDurs.length ? repDurs : [0]));
                if (maxDur > 0 && maxDur < 600) return false;
              }
            }
            return true;
          });

          const staticItemViews = it => {
            if (!it || typeof it !== "object") return -1;
            if (it.kind === "video") {
              const v = it.video?.metrics?.views?.value ?? it.video?.viewCount ?? null;
              return Number.isFinite(Number(v)) ? Number(v) : -1;
            }
            if (it.kind === "record") {
              const nums = [
                ...(it.videos || []).map(v => v?.metrics?.views?.value),
                ...(it.broadcastReplays || []).map(r => r?.metrics?.views?.value),
                ...(it.broadcastEdits || []).map(e => e?.metrics?.views?.value)
              ].map(Number).filter(Number.isFinite);
              return nums.length ? Math.max(...nums) : -1;
            }
            return -1;
          };

          filtered.sort((a, b) => {
            if (sortDir === "views") {
              const va = staticItemViews(a);
              const vb = staticItemViews(b);
              if (vb !== va) return vb - va;
            }
            const da = staticItemDate(a);
            const db = staticItemDate(b);
            if (!da !== !db) return da ? -1 : 1;
            if (da !== db) return sortDir === "oldest" ? da.localeCompare(db) : db.localeCompare(da);
            const clockOrder = Number(a.clockKnown === false) - Number(b.clockKnown === false);
            if (clockOrder) return clockOrder;
            const ka = String(a.key || a.video?.key || "");
            const kb = String(b.key || b.video?.key || "");
            return ka.localeCompare(kb);
          });

          const cursorRaw = params.cursor ? String(params.cursor) : "";
          const offset = Math.max(0, Number(cursorRaw || 0) || 0);
          const limit = Math.max(1, Math.min(100, Number(params.limit || 30)));
          let matchedDates = null;
          if (!cursorRaw) {
            const dateMap = new Map();
            for (const it of filtered) {
              const d = staticItemDate(it);
              if (!d) continue;
              let row = dateMap.get(d);
              if (!row) {
                row = { date: d, count: 0, recordCount: 0, sampleTitle: staticItemTitle(it) };
                dateMap.set(d, row);
              }
              row.count += 1;
              if (it.kind === "record") {
                row.recordCount += 1;
                if (!row.sampleTitle) row.sampleTitle = staticItemTitle(it);
                else if (row._nonRecordSample) {
                  row.sampleTitle = staticItemTitle(it);
                  row._nonRecordSample = false;
                }
              } else if (!row.recordCount) {
                row._nonRecordSample = true;
              }
            }
            matchedDates = [...dateMap.values()]
              .map(({ _nonRecordSample, ...rest }) => rest)
              .sort((a, b) => a.date.localeCompare(b.date));
          }
          const slice = filtered.slice(offset, offset + limit);
          const nextCursor = offset + slice.length < filtered.length ? String(offset + slice.length) : null;
          return {
            items: slice,
            total: filtered.length,
            nextCursor,
            limit,
            corpusRevision: bundle.corpusRevision || null,
            facets: {
              activities: bundle.facets?.activities || [],
              categories: bundle.facets?.categories || [],
              matchedDates
            }
          };
        }
        const archiveHref = apiHref("/api/archive", params);
        const fetchArchiveNetwork = () => {
          if (signal?.aborted) {
            return Promise.reject(signal.reason || new DOMException("Aborted", "AbortError"));
          }
          const startedRev = readStoredRevision();
          return Promise.resolve(fetcher(archiveHref, { cache: "no-store", signal })).then(async res => {
            if (!res.ok) throw new Error("ARCHIVE_UNAVAILABLE");
            const page = await res.json();
            if (!params.cursor && hasBrowserCacheStorage() && !isOutdatedReply(startedRev, page?.corpusRevision)) {
              void clientCacheWrite(archiveHref, page, page?.corpusRevision || "");
            }
            return page;
          });
        };
        if (params.cursor || !hasBrowserCacheStorage()) {
          return fetchArchiveNetwork();
        }
        return (async () => {
          const hit = await clientCacheRead(archiveHref, 120_000);
          if (hit) {
            if (hit.age > 60_000) {
              void fetchArchiveNetwork().catch(() => {});
            }
            return hit.data;
          }
          return fetchArchiveNetwork();
        })();
      },
      async fetchArchiveVideos(ids = [], signal = undefined) {
        const unique = [...new Set(ids.filter(Boolean))];
        if (!unique.length) return [];
        if (cfg.mode === "static-json") {
          const idSet = new Set(unique);
          const allItems = await getStaticArchiveItems(signal);
          return allItems
            .filter(it => it?.kind === "video" && it.video)
            .map(it => it.video)
            .filter(v => idSet.has(v.key) || idSet.has(v.videoId));
        }
        const videos = [];
        for (let i = 0; i < unique.length; i += 50) {
          const res = await fetcher(apiHref("/api/archive/videos", { ids: unique.slice(i, i + 50).join(",") }), { cache: "no-store", signal });
          if (!res.ok) throw new Error("ARCHIVE_UNAVAILABLE");
          const page = await res.json();
          videos.push(...(page.videos || []));
        }
        return videos;
      },
      async fetchArchiveMonth(month, signal = undefined) {
        if (cfg.mode === "static-json") {
          const m = String(month || "").trim();
          const [yr, mo] = m.split("-").map(Number);
          const last = String(new Date(Date.UTC(yr, mo, 0)).getUTCDate()).padStart(2, "0");
          const from = `${m}-01`;
          const to = `${m}-${last}`;
          const bundle = await loadStaticArchiveBundle(signal);
          const items = (bundle.items || []).filter(it => {
            if (!it || (it.kind !== "video" && it.kind !== "summary")) return false;
            if (it.kind === "summary") {
              const bd = String(it.summary?.broadcastDate || it.date || "");
              return bd >= from && bd <= to;
            }
            if (it.video?.withdrawn === true || it.video?.playbackStatus === "withdrawn") return false;
            const pubOn = String(it.video?.publishedOn || "");
            const rels = Array.isArray(it.video?.relations) ? it.video.relations : [];
            const isVerifiedChzzkReplay = it.video?.platform === "chzzk" && it.video?.matchStatus === "verified_broadcast"
              && rels.some(r => r?.relation === "broadcast_replay");
            if (isVerifiedChzzkReplay) {
              return rels.some(r => r?.relation !== "upload" && r?.date >= from && r?.date <= to);
            }
            return (pubOn >= from && pubOn <= to) || rels.some(r => r?.date >= from && r?.date <= to);
          });
          return { month: m, items, nextCursor: null, limit: items.length };
        }
        const res = await fetcher(apiHref("/api/archive/month", { month }), { cache: "no-store", signal });
        if (!res.ok) throw new Error("ARCHIVE_UNAVAILABLE");
        return res.json();
      },
      watchCorpusRevision(currentRevision, onUpdate) {
        if (!currentRevision || cfg.mode === "static-json" || typeof window === "undefined") return;
        let last = currentRevision;
        const notify = next => {
          if (!next || next === last) return;
          last = next;
          if (next !== currentRevision) onUpdate(next);
        };
        window.addEventListener("dayline:revision", ev => notify(ev.detail?.corpusRevision));
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") this.checkCorpusRevision().then(notify).catch(() => {});
        });
        // A fast SWR response may have completed before the viewer attached its listener.
        notify(readStoredRevision());
      },
      async checkCorpusRevision({ signal = undefined } = {}) {
        if (cfg.mode === "static-json") {
          const m = await loadManifest(signal);
          return m?.corpusRevision || null;
        }
        const startedRev = readStoredRevision();
        const res = await fetcher(apiHref("/api/schedule"), { cache: "no-store", signal });
        if (!res.ok) return null;
        const revision = res.headers.get("X-Corpus-Revision") || (await res.json().catch(() => null))?.corpusRevision || null;
        // A reload from the update banner must revalidate even a newly cached period.
        if (isOutdatedReply(startedRev, revision)) return readStoredRevision();
        if (revision) writeStoredRevision(revision);
        return revision;
      }
    };
  }

  return {
    calendarWindow,
    workspaceWindow,
    resolveDataSourceConfig,
    buildPeriodQueryParams,
    hydratePeriodPayload,
    mergePeriodShards,
    createDataSource
  };
});
