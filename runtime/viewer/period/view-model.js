/* Presentation rules, shared by the offline viewer and data-driven checks. */
(function (root, factory) {
  const cjs = typeof module === "object" && module.exports;
  const api = factory(cjs ? require("./core.js") : root.DAYLINE_CORE, cjs ? require("./response-score.js") : root.DAYLINE_SCORE);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DAYLINE_VIEW = api;
})(typeof window !== "undefined" ? window : globalThis, function (D, S) {
  "use strict";
  const metricTypes = [
    ["peakViewers", "관측 최고 동접", "명"], ["averageViewers", "관측 평균 동접", "명"],
    ["vodViews", "VOD 조회", "회"], ["vodLikes", "VOD 좋아요", "개"],
    ["editViews", "연결 편집본 조회", "회"], ["editLikes", "연결 편집본 좋아요", "개"],
    ["chatPeak", "채팅 최고 구간", "건"], ["chatTotal", "수집 채팅", "건"]
  ];
  const stripBroadcasterWrap = t => String(t || "")
    .replace(/^【[^】]{1,40}】\s*[-–—]?\s*/, "")
    .replace(/\s*٩?\([●•·'▿▽▾˘ω^*oO0\-_.\s]+\)۶\s*$/u, "")
    .trim();
  const isGreetingOrVagueTitle = t => /^(?:ㅎㅇ|하이|하이하이|안녕(?:하세요|하세기|하세욤)?|안뇽|왔어요|켰어요|방제\s*미정|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(stripBroadcasterWrap(t));
  const isPlaceholderRecordTitle = t => {
    const s = stripBroadcasterWrap(t).normalize("NFKC");
    if (!s || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|방송\s*기록|방제\s*미정)$/.test(s)) return true;
    if (isGreetingOrVagueTitle(s)) return true;
    const core = s.match(/[\uAC00-\uD7A3\u3040-\u30FF\u4E00-\u9FFFA-Za-z0-9]/gu) || [];
    return core.length < 2;
  };
  const resolveBroadcastCardTitle = (b, copy = null) => {
    if (!b) return "방송 정보";
    if (copy?.contextualSegment && copy.title && !isPlaceholderRecordTitle(copy.title)) return stripBroadcasterWrap(copy.title);
    if (copy?.isWutheringStory && copy.title) return stripBroadcasterWrap(copy.title);
    const rawTitle = stripBroadcasterWrap(b.title);
    const copyTitle = stripBroadcasterWrap(copy?.title);
    const dispTitle = stripBroadcasterWrap(b.displayTitle);
    const vodTitle = stripBroadcasterWrap(b.links?.vod?.title);
    if (dispTitle && !isPlaceholderRecordTitle(dispTitle) && (dispTitle !== rawTitle || !rawTitle || isPlaceholderRecordTitle(rawTitle))) {
      return dispTitle;
    }
    if (copyTitle && !isPlaceholderRecordTitle(copyTitle) && (copyTitle !== rawTitle || !rawTitle || isPlaceholderRecordTitle(rawTitle))) {
      return copyTitle;
    }
    if (dispTitle && !isPlaceholderRecordTitle(dispTitle)) return dispTitle;
    if (rawTitle && !isPlaceholderRecordTitle(rawTitle)) return rawTitle;
    if (vodTitle && !isPlaceholderRecordTitle(vodTitle)) return vodTitle;
    const singleRep = (b.links?.youtubeReplays || []).find(r => r && r.matchStatus !== "held" && r.relationScope !== "same_day_shared" && r.title);
    if (singleRep?.title) {
      const repClean = stripBroadcasterWrap(singleRep.title)
        .replace(/^\d{4}\.\d{2}\.\d{2}\s*(?:\/\s*)?/, "")
        .replace(/\s*[-–—]?\s*다시보기\s*$/, "")
        .trim();
      if (repClean && !isPlaceholderRecordTitle(repClean) && (!rawTitle || isPlaceholderRecordTitle(rawTitle))) {
        return repClean;
      }
    }
    const changeAlt = (b.contentChanges || []).map(c => stripBroadcasterWrap(c?.title)).find(t => t && !isPlaceholderRecordTitle(t));
    if (changeAlt && (!rawTitle || isPlaceholderRecordTitle(rawTitle))) {
      return changeAlt;
    }
    if (copyTitle && !isPlaceholderRecordTitle(copyTitle)) return copyTitle;
    return b.broadcastDate ? `${b.broadcastDate.replaceAll("-", ".")} 방송` : "방송 정보";
  };
  const title = b => resolveBroadcastCardTitle(b, null);
  const why = b => b.whyWatch || b.whatHappened || (b.isKey ? b.selectionReason : null) || "확보한 방송 기록 · 원본에서 내용을 확인하세요";
  const seekSec = (start, end) => {
    if (!Number.isFinite(start) || start < 0) return 0;
    let s = Math.ceil(start - 1e-9);
    if (Number.isFinite(end) && end > start && s >= end) s = Math.max(0, Math.floor(start));
    return Math.max(0, s);
  };
  function hasPlayableChzzkVod(vod) {
    return Boolean(vod?.url && (vod.playbackStatus === "playable" || vod.playbackStatus == null));
  }
  function isUnplayableDeadVideo(v) {
    if (!v) return true;
    if (v.playbackStatus === "restricted") return true;
    if (v.playbackStatus === "unverified" && !v.thumbnailUrl && v.metrics?.views?.value == null) return true;
    return false;
  }
  function isStandaloneVideo(v) {
    return Boolean(v && (v.agentStandaloneLocked === true || v.matchStatus === "standalone"));
  }
  function hasMeasuredLikes(likesMetric) {
    if (!likesMetric || typeof likesMetric !== "object") return false;
    const mv = likesMetric.matureValue;
    if (mv !== null && mv !== undefined && mv !== "" && Number.isFinite(Number(mv)) && Number(mv) >= 0) return true;
    const v = likesMetric.value;
    if (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0) return true;
    return false;
  }
  function hasPlayableLinkedHighlight(b) {
    if (!b) return false;
    if ((b.links?.edits || []).some(e => e && !isStandaloneVideo(e) && e.matchStatus !== "held" && e.playbackStatus !== "withdrawn" && !isUnplayableDeadVideo(e))) return true;
    return Boolean(b._hasPlayableLinkedShort);
  }
  function isLandmarkLeadBroadcast(b) {
    return Boolean(b && !b.isWatchparty && (b.isLandmark || (Number.isFinite(b._arcRank) && b._arcRank <= 2)));
  }
  function youtubeThumbUrl(v) {
    if (!v) return null;
    if (v.thumbnailUrl) return v.thumbnailUrl;
    if (!isUnplayableDeadVideo(v) && v.videoId) {
      return `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`;
    }
    return null;
  }
  function compactThumbUrl(url, variant = "card") {
    if (typeof url !== "string" || !url || variant !== "card") return url;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" && /(?:^|[.-])phinf\.pstatic\.net$/i.test(parsed.hostname) && !parsed.search) {
        return url + "?type=w480";
      }
      if (parsed.protocol === "https:" && /^(?:i|img)\d*\.ytimg\.com$/i.test(parsed.hostname) && /\/hqdefault\.jpg$/.test(parsed.pathname)) {
        return url.replace(/\/hqdefault\.jpg$/, "/mqdefault.jpg");
      }
    } catch {}
    return url;
  }
  function cardThumbSrcset(url) {
    // Only request alternate widths for the unsigned Pstatic card URLs we already resize.
    if (typeof url !== "string" || /[\u0000-\u0020\u007f]/.test(url)) return "";
    const compact = compactThumbUrl(url);
    if (compact !== url && compact.endsWith("?type=w480")) {
      return `${url}?type=w320 320w, ${compact} 480w`;
    }
    return youtubeThumbSrcset(url);
  }
  function youtubeThumbSrcset(urlOrId) {
    if (typeof urlOrId !== "string" || !urlOrId) return "";
    let videoId = /^[A-Za-z0-9_-]{11}$/.test(urlOrId) ? urlOrId : "";
    if (!videoId) {
      const m = /^https:\/\/(?:i|img)\d*\.ytimg\.com\/vi\/([A-Za-z0-9_-]{11})\/(?:mq|hq|sd|maxres)default\.jpg$/.exec(urlOrId);
      if (m) videoId = m[1];
    }
    if (!videoId) return "";
    return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg 320w, https://i.ytimg.com/vi/${videoId}/hqdefault.jpg 480w`;
  }
  function resolveIntervalEditUrl(iv, videoId, fallbackUrl = null) {
    if (!iv) return fallbackUrl || null;
    if (iv.editSeekUrl) {
      const s = Number.isFinite(iv.editStart) ? seekSec(iv.editStart, iv.editEnd) : null;
      if (s != null && Number.isFinite(iv.editSeekSec) && iv.editSeekSec < s && videoId) {
        return `https://www.youtube.com/watch?v=${videoId}&t=${s}s`;
      }
      return iv.editSeekUrl;
    }
    if (videoId && Number.isFinite(iv.editStart)) {
      return `https://www.youtube.com/watch?v=${videoId}&t=${seekSec(iv.editStart, iv.editEnd)}s`;
    }
    return fallbackUrl || null;
  }
  function resolveIntervalSourceUrl(iv, b = null) {
    if (!iv) return null;
    const s = seekSec(iv.sourceStart, iv.sourceEnd);
    if (iv.sourceSeekUrl && (!Number.isFinite(iv.sourceSeekSec) || iv.sourceSeekSec >= s)) {
      return iv.sourceSeekUrl;
    }
    if (iv.sourcePlatform === "chzzk" && iv.sourceVideoId) {
      return `https://chzzk.naver.com/video/${iv.sourceVideoId}?currentTime=${s}`;
    }
    if (iv.sourcePlatform === "youtube" && iv.sourceVideoId) {
      return `https://www.youtube.com/watch?v=${iv.sourceVideoId}&t=${s}s`;
    }
    if (b?.links?.vod?.matchStatus === "verified" && b.links?.vod?.url) {
      return `${b.links.vod.url}?currentTime=${s}`;
    }
    return null;
  }
  function normalizeDisplayRole(role) {
    const trimmed = String(role || "").trim();
    return !trimmed || /^(?:핵심\s*반응|정량\s*후보|반응\s*후보|실측\s*후보)$/.test(trimmed) ? "" : trimmed;
  }
  function isUsableWatchProse(text) {
    const t = String(text || "").trim();
    if (!t) return false;
    if (/^(?:핵심\s*반응|정량\s*후보|반응\s*후보|실측\s*후보)$/.test(t)) return false;
    return !t.includes("아직 정리되지 않았습니다") && !t.includes("남아 있는 기록");
  }
  function conciseWatchContext(b, copy = {}, eventMap = null) {
    const lead = isUsableWatchProse(copy.watchLead) ? String(copy.watchLead).trim()
      : (isUsableWatchProse(b?.whyWatch) ? String(b.whyWatch).trim()
        : (isUsableWatchProse(b?.whatHappened) ? String(b.whatHappened).trim() : ""));
    const durMin = Number.isFinite(b?.durationSeconds) && b.durationSeconds > 0 ? Math.round(b.durationSeconds / 60) : 0;
    const durH = Math.floor(durMin / 60);
    const durM = durMin % 60;
    const durText = durH > 0 ? (durM > 0 ? `${durH}시간 ${durM}분` : `${durH}시간`) : (durM > 0 ? `${durM}분` : "");
    const cats = Array.isArray(b?.categories) ? b.categories.map(categoryLabel).filter(Boolean) : [];
    const nonTalkCats = cats.filter(c => c !== "소통");
    const catList = nonTalkCats.length ? nonTalkCats : cats;
    const catSummary = catList.slice(0, 3).join(" · ") + (catList.length > 3 ? ` 외 ${catList.length - 3}개` : "");
    const eventTitle = b?.eventIds?.[0] && eventMap ? (eventMap.get(b.eventIds[0])?.title.split(" · ")[0] || "") : "";
    const autoContext = String(b?.viewerContext || "").trim() || (
      catSummary && durText ? `${catSummary} · ${durText} 방송`
        : (eventTitle && durText ? `${eventTitle} · ${durText} 방송`
          : (catSummary || durText ? `${catSummary || durText} 다시보기` : ""))
    );
    if (!lead) return autoContext;
    const rawCats = Array.isArray(b?.categories) ? b.categories : [];
    const seenTitleLeadNorm = categoryKey(`${copy?.title || ""} ${b?.displayTitle || ""} ${b?.title || ""} ${lead}`);
    const extraGameLabels = [];
    for (const c of rawCats) {
      const canon = CANONICAL_BY_ALIAS_KEY.get(categoryKey(c)) || c;
      if (!canon || canon === "talk" || canon === "종합 게임") continue;
      const lbl = categoryLabel(canon);
      const aliases = categoryAliasesFor(canon);
      const covered = aliases.some(a => {
        const ak = categoryKey(a);
        return ak.length >= 2 && seenTitleLeadNorm.includes(ak);
      });
      if (!covered && !extraGameLabels.includes(lbl)) {
        extraGameLabels.push(lbl);
      }
    }
    const enrichedLead = extraGameLabels.length
      ? `${lead} · ${extraGameLabels.slice(0, 2).join(" · ")} 포함`
      : lead;
    if (b?.durationSeconds >= 36000 && !/[시간분]/.test(enrichedLead) && autoContext) {
      return `${enrichedLead} (${autoContext})`;
    }
    return enrichedLead;
  }
  function resolveTargetVideo(b, state = {}) {
    if (!b) return { kind: "none", primary: null, secondary: [] };
    const focusedId = String(state.focusedVideo || "").trim();
    const verifiedVod = b.links?.vod?.matchStatus === "verified" ? b.links.vod : null;
    const activeReplays = (b.links?.youtubeReplays || []).filter(r => r.matchStatus !== "held" && isDedicatedReplayThumbEligible(r, b));
    const activeEdits = (b.links?.edits || []).filter(e => e.matchStatus !== "held");
    const playableReplays = activeReplays.filter(r => r.playbackStatus !== "restricted");
    const matchedReplay = focusedId ? activeReplays.find(r => r.videoId === focusedId) : null;
    const matchedEdit = focusedId ? activeEdits.find(e => e.videoId === focusedId) : null;
    const matchesVod = focusedId && b.originalVodId && String(b.originalVodId) === focusedId;

    let primaryKind = "chzzk_vod";
    let primaryVideo = verifiedVod;
    if (matchedReplay) {
      primaryKind = "youtube_full_replay";
      primaryVideo = matchedReplay;
    } else if (matchedEdit) {
      primaryKind = "youtube_edit";
      primaryVideo = matchedEdit;
    } else if (matchesVod && verifiedVod) {
      primaryKind = "chzzk_vod";
      primaryVideo = verifiedVod;
    } else if (state.videoKind === "youtube_edit" && activeEdits.length) {
      primaryKind = "youtube_edit";
      primaryVideo = activeEdits[0];
    } else if (state.videoKind === "youtube_full_replay" && (playableReplays[0] || activeReplays[0])) {
      primaryKind = "youtube_full_replay";
      primaryVideo = playableReplays[0] || activeReplays[0];
    } else if ((!verifiedVod || verifiedVod.playbackStatus === "restricted") && playableReplays[0]) {
      primaryKind = "youtube_full_replay";
      primaryVideo = playableReplays[0];
    } else if (!verifiedVod && activeReplays[0]) {
      primaryKind = "youtube_full_replay";
      primaryVideo = activeReplays[0];
    }
    return {
      kind: primaryVideo ? primaryKind : "none",
      primary: primaryVideo,
      verifiedVod,
      activeReplays,
      activeEdits
    };
  }
  const approvedPreviewOrigin = "";
  function isAllowedPublicImageUrl(url) {
    if (typeof url !== "string" || !url) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return false;
      return /^(?:(?:i|img)\d*\.ytimg\.com|(?:[a-z0-9-]+\.)*pstatic\.net|livecloud-thumb\.akamaized\.net)$/i.test(parsed.hostname);
    } catch {
      return false;
    }
  }
  function imagePath(thumbnail, context = {}) {
    if (!thumbnail) return null;
    const local=D.imagePath(thumbnail.localPath);if(local&&!context.failedImageUrls?.has(local))return local;
    const rawUrl = thumbnail.sourceUrl || thumbnail.url || "";
    if (thumbnail.rightsStatus === "public-cdn" && isAllowedPublicImageUrl(rawUrl) && !context.failedImageUrls?.has(rawUrl)) {
      return rawUrl;
    }
    const right = thumbnail?.rightsStatus === "confirmed" ||
      (thumbnail?.rightsStatus === "provided-for-local-report" && thumbnail?.localReadback === true);
    const provenance = right && /^[a-f0-9]{64}$/i.test(thumbnail.sha256 || "")
      && thumbnail.originalVodId && Number.isFinite(thumbnail.timestampSeconds) && thumbnail.timestampSeconds >= 0
      && thumbnail.sourceIds?.length;
    if (!provenance) {
      if (isAllowedPublicImageUrl(rawUrl) && !context.failedImageUrls?.has(rawUrl)) return rawUrl;
      return null;
    }
    // User approved original-host image display for this private preview, not redistribution.
    const stagedLocal=context.protocol==="http:" && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]+)?$/.test(context.origin)
      && /(?:^|\/)(?:period|timeline)\/(?:index\.html)?$/.test(context.pathname);
    const packOrigin = activePack()?.streamer?.publicOrigin || "";
    const samePublicSite=context.protocol==="https:" && ((approvedPreviewOrigin && context.origin===approvedPreviewOrigin) || (packOrigin && context.origin===packOrigin) || context.origin==="https://ttaem.com");
    const allowedContext=context.protocol==="file:" || stagedLocal || samePublicSite;
    const expected=`https://ttaem.com/vods/${thumbnail.originalVodId}/images/${thumbnail.sha256}.webp`;
    return allowedContext&&(thumbnail.rightsStatus==="confirmed" || (thumbnail.rightsStatus==="provided-for-local-report"&&thumbnail.localReadback===true))
      && /^[0-9]+$/.test(String(thumbnail.originalVodId))&&thumbnail.sourceUrl===expected
      && !context.failedImageUrls?.has(expected)?expected:null;
  }
  function sceneMatchesBroadcastSource(b, s) {
    if (!b || !s) return false;
    if (b.originalVodId && String(s.originalVodId || "") === String(b.originalVodId)) return true;
    const isYtSource = s.sourcePlatform === "youtube"
      || String(s.originalVodId || "").startsWith("youtube:")
      || /^https:\/\/(?:www\.|m\.)?youtube\.com\/watch\?/.test(String(s.url || ""));
    if (!isYtSource) return false;
    const ytRepIds = new Set((b.links?.youtubeReplays || []).map(r => r?.videoId).filter(Boolean));
    if (s.sourceVideoId && ytRepIds.has(String(s.sourceVideoId))) return true;
    const orig = String(s.originalVodId || "");
    if (orig.startsWith("youtube:") && ytRepIds.has(orig.slice(8))) return true;
    return (s.sourceIds || []).some(sid => typeof sid === "string" && sid.startsWith("youtube-replay:") && ytRepIds.has(sid.slice(15)));
  }
  function scenes(b) {
    return (b?.links?.scenes || []).filter(s => s.id && D.externalUrl(s.url)
      && s.approvalStatus === "approved" && s.matchStatus === "verified" && s.clock === "vod"
      && sceneMatchesBroadcastSource(b, s)
      && Number.isFinite(s.offsetSeconds) && s.offsetSeconds >= 0 && s.sourceIds?.length
      && Array.isArray(s.source_spans) && s.source_spans.length);
  }
  function isYoutubeCdnThumbUrl(url) {
    if (typeof url !== "string" || !url) return false;
    try {
      const parsed = new URL(url);
      return /^(?:(?:i|img)\d*\.ytimg\.com)$/i.test(parsed.hostname);
    } catch {
      return false;
    }
  }
  function hasNonYoutubeBroadcastThumbnail(b, imageContext = {}) {
    if (!b) return false;
    const candidates = [
      b.vodThumbnail,
      b.thumbnail,
      ...scenes(b).filter(s => s && s.kind !== "vodmatch-segment").map(s => s.thumbnail)
    ];
    for (const t of candidates) {
      if (!t) continue;
      if (t.origin === "game_artwork") continue;
      if (!t.origin && typeof t.localPath === "string" && /^\.\.\/(?:images|assets)\//.test(t.localPath) && !t.localReadback && !t.displayCrop) {
        continue;
      }
      const resolved = imagePath(t, imageContext);
      if (
        resolved && !isYoutubeCdnThumbUrl(resolved)
        && (!t.originalVodId || !b.originalVodId || String(t.originalVodId) === String(b.originalVodId) || String(t.originalVodId).startsWith("youtube:"))
      ) {
        return true;
      }
    }
    return false;
  }
  function thumbnailFor(b, scene, context = {}) {
    const segVod = resolveContextualVod(b, context);
    if (segVod && segVod !== b?.links?.vod && segVod.thumbnailUrl && isAllowedPublicImageUrl(segVod.thumbnailUrl) && !context.failedImageUrls?.has(segVod.thumbnailUrl)) {
      return { rightsStatus: "public-cdn", originalVodId: String(segVod.videoId || b.originalVodId || ""), sourceUrl: segVod.thumbnailUrl, sourceIds: [] };
    }
    const activeCat = String(context?.activeCategory || "").trim();
    let allowScThumb = Boolean(scene && scene.kind !== "vodmatch-segment" && scene.thumbnail);
    if (allowScThumb && activeCat && Number.isFinite(scene?.offsetSeconds)) {
      const nonTalkCats = (b?.categories || []).filter(c => c && c !== "talk");
      if (nonTalkCats.length > 1) {
        const targetKey = canonicalCategoryKey(activeCat);
        const seg = broadcastSegments(b).find(s => s.category && canonicalCategoryKey(s.category) === targetKey);
        if (seg && Number.isFinite(seg.startOffsetSec)) {
          const segEnd = Number.isFinite(seg.durationSec) && seg.durationSec > 0 ? seg.startOffsetSec + seg.durationSec : Infinity;
          if (scene.offsetSeconds < seg.startOffsetSec - 120 || scene.offsetSeconds > segEnd + 120) {
            allowScThumb = false;
          }
        }
      }
    }
    const scThumb = allowScThumb ? scene.thumbnail : null;
    const ytReplayIds = new Set((b?.links?.youtubeReplays || []).map(r => r?.videoId).filter(Boolean));
    const scSrc = String(scThumb?.sourceUrl || scThumb?.url || "");
    const scIsYtReplayThumb = Boolean(
      scThumb && isYoutubeCdnThumbUrl(scSrc)
      && ([...ytReplayIds].some(id => scSrc.includes(`/${id}/`))
        || (scThumb.sourceIds || []).some(sid => typeof sid === "string" && sid.startsWith("youtube-replay:")))
    );
    const hasChzzkBaseThumb = Boolean(
      (b?.vodThumbnail && imagePath(b.vodThumbnail, context) && !isYoutubeCdnThumbUrl(imagePath(b.vodThumbnail, context)))
      || (b?.thumbnail && imagePath(b.thumbnail, context) && !isYoutubeCdnThumbUrl(imagePath(b.thumbnail, context)))
    );
    const preferYtReplay = !context?.explicitScene && context?.preferYoutubeReplay !== false;
    const isUncroppedEarlyFrame = Boolean(
      scThumb && !scThumb.displayCrop && Number.isFinite(scene?.offsetSeconds) && scene.offsetSeconds < 600
      && b?.vodThumbnail && imagePath(b.vodThumbnail, context)
    );
    const bThumbIsYtReplay = Boolean(b?.thumbnail && isYoutubeCdnThumbUrl(imagePath(b.thumbnail, context) || ""));
    const bThumbSrc = bThumbIsYtReplay ? String(imagePath(b.thumbnail, context) || "") : "";
    const bThumbReplayRow = bThumbIsYtReplay
      ? (b?.links?.youtubeReplays || []).find(r => r?.videoId && bThumbSrc.includes(`/${r.videoId}/`))
      : null;
    const bThumbDisqualified = Boolean(bThumbReplayRow && !isDedicatedReplayThumbEligible(bThumbReplayRow, b));
    const candidates = (bThumbDisqualified && hasChzzkBaseThumb)
      ? [b.vodThumbnail, scThumb, b.thumbnail].filter(Boolean)
      : preferYtReplay
        ? ((scIsYtReplayThumb || bThumbIsYtReplay)
            ? [b.thumbnail, scThumb, b.vodThumbnail].filter(Boolean)
            : (isUncroppedEarlyFrame ? [b.vodThumbnail, b.thumbnail, scThumb].filter(Boolean) : [scThumb, b.thumbnail, b.vodThumbnail].filter(Boolean)))
        : ((((scIsYtReplayThumb || bThumbIsYtReplay) && hasChzzkBaseThumb) || isUncroppedEarlyFrame)
            ? [b.vodThumbnail, b.thumbnail, scThumb].filter(Boolean)
            : [scThumb, b.thumbnail, b.vodThumbnail].filter(Boolean));
    for (const t of candidates) {
      if (imagePath(t, context) && (!t.originalVodId || !b.originalVodId || String(t.originalVodId) === String(b.originalVodId) || String(t.originalVodId).startsWith("youtube:"))) {
        return t;
      }
    }
    return null;
  }
  function knownMetric(key, metric) {
    if (!Number.isFinite(metric?.value) || metric.value < 0) return false;
    if (["peakViewers", "averageViewers"].includes(key) && metric.value === 0 && metric.zeroConfirmed !== true) return false;
    if (["editViews", "editLikes"].includes(key) && metric.attribution !== "single-broadcast-verified") return false;
    if (key === "chatPeak") {
      const located = Number.isFinite(metric.offsetSeconds) || (metric.timestampMeaning === "provider-bin-label-start-end-unverified"
        && D.validTimestamp(metric.bucketLabelAt) && Number.isFinite(metric.bucketLabelOffsetSeconds));
      if (!located || !Number.isFinite(metric.windowSeconds) || metric.windowSeconds <= 0) return false;
    }
    return true;
  }
  function metricForDisplay(b, key) {
    const metric=b.metrics?.[key];if(!metric)return metric;
    const selectionUse=b.selectionReview?.metricUse?.[key]||null;
    return {...metric,usedForSelection:b.selectionReview?selectionUse?.used===true:metric.usedForSelection===true,selectionUse};
  }
  function metrics(b, limit = 2) {
    const keys = [...new Set([...(b.quickMetricKeys || []), ...metricTypes.map(m => m[0])])];
    return keys.filter(k => metricTypes.some(m => m[0] === k) && knownMetric(k, b.metrics?.[k]))
      .sort((a, c) => Number(metricForDisplay(b,c).usedForSelection) - Number(metricForDisplay(b,a).usedForSelection))
      .slice(0, limit).map(key => {
        const [, label, unit] = metricTypes.find(m => m[0] === key), metric = metricForDisplay(b,key);
        return { key, label: key === "chatPeak" ? `${metric.windowSeconds}초 채팅 최고` : label, unit, ...metric, displayUnit: unit };
      });
  }
  function editEvidence(broadcast, sourceIds) {
    if (broadcast.links?.vod?.matchStatus !== "verified" || !broadcast.originalVodId) return [];
    return (broadcast.links.edits || []).filter(edit => {
      const {views, likes} = edit.metrics || {};
      const url = D.externalUrl(edit.url);
      const watch = url && new URL(url);
      return edit.matchStatus === "verified" && edit.verificationScope === "published-relation"
        && edit.originalVodId === broadcast.originalVodId && watch?.hostname === "www.youtube.com"
        && watch.pathname === "/watch" && /^[A-Za-z0-9_-]{11}$/.test(edit.videoId)
        && watch.searchParams.getAll("v").join(",") === edit.videoId
        && edit.sourceIds?.length >= 3 && edit.sourceIds.every(id => sourceIds.has(id))
        && edit.verifiedIntervals?.some(interval =>
          [interval.editStart, interval.editEnd, interval.sourceStart, interval.sourceEnd].every(Number.isFinite)
          && interval.editStart >= 0 && interval.sourceStart >= 0
          && interval.editEnd > interval.editStart && interval.sourceEnd > interval.sourceStart)
        && [["views", views], ["likes", likes]].every(([key, metric]) => Number.isInteger(metric?.value)
          && metric.value >= 0 && metric.targetVideoId === edit.videoId && metric.targetUrl === edit.url
          && metric.platform === "YouTube" && metric.kind === "video_" + key && metric.scope === "whole-video-only"
          && D.validTimestamp(metric.observedAt) && edit.sourceIds.includes(metric.sourceId))
        && views.metricSnapshotId && views.metricSnapshotId === likes.metricSnapshotId
        && views.observedAt === likes.observedAt && views.sourceId === likes.sourceId;
    });
  }
  function domainFor(data) {
    const range = D.periodRange(data.defaultEndDate, 12);
    const month = D.periodRange(data.defaultEndDate, 1);
    if (!range || !month) throw new Error("Invalid snapshot reference date");
    return { ...range, endExclusive: range.end + D.DAY, minSpan: Math.min(month.days, 7) * D.DAY };
  }
  function clampViewport(domain, start, endExclusive, minSpanOverride = null) {
    const first = domain.start, last = domain.endExclusive ?? domain.end + D.DAY;
    const total = last - first, baseMin = minSpanOverride != null && minSpanOverride > 0 ? minSpanOverride : (domain.minSpan || D.DAY);
    const minimum = Math.min(total, baseMin);
    if (!Number.isFinite(start) || !Number.isFinite(endExclusive) || endExclusive <= start) {
      start = first; endExclusive = last;
    }
    const requested = endExclusive - start;
    const span = Math.max(minimum, Math.min(total, requested));
    const centered = start + (requested - span) / 2;
    const left = Math.max(first, Math.min(last - span, centered));
    return { start: left, endExclusive: left + span, end: left + span - D.DAY, days: span / D.DAY };
  }
  function initialViewport(data, months = data.defaultMonths) {
    const range = D.periodRange(data.defaultEndDate, D.MONTHS.includes(months) ? months : 3);
    return clampViewport(domainFor(data), range.start, range.end + D.DAY);
  }
  function viewportFor(data, state = {}) {
    const initial = initialViewport(data);
    return clampViewport(domainFor(data), state.viewStart ?? initial.start, state.viewEnd ?? initial.endExclusive, state.customMinSpan || null);
  }
  function withViewport(state, viewport, preserveCustomMin = false) {
    const { months, end, zoom, pan, customMinSpan, ...rest } = state;
    const span = viewport.endExclusive - viewport.start;
    const next = { ...rest, viewStart: viewport.start, viewEnd: viewport.endExclusive };
    if (preserveCustomMin && Number.isFinite(customMinSpan) && customMinSpan > 0 && span <= customMinSpan + 1) {
      next.customMinSpan = customMinSpan;
    }
    return next;
  }
  function fraction(value, fallback = .5) {
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
  }
  function presetViewport(data, state, months, anchorFraction = .5) {
    const current = viewportFor(data, state), domain = domainFor(data);
    const baseState = (state?.monthScope || typeof state?.monthReturnAllRecords === "boolean") ? exitMonthScope(state) : state;
    const preset = D.periodRange(data.defaultEndDate, months);
    if (!preset) return withViewport(baseState, current);
    // Keep the latest edge when already there; elsewhere a preset changes scale at the current anchor.
    const ratio = Math.abs(current.endExclusive - domain.endExclusive) <= 1 ? 1 : fraction(anchorFraction);
    const anchor = current.start + ratio * current.days * D.DAY;
    const span = preset.days * D.DAY;
    return withViewport(baseState, clampViewport(domain, anchor - ratio * span, anchor + (1 - ratio) * span));
  }
  function zoomViewport(data, state, factor, anchorFraction = .5) {
    const current = viewportFor(data, state), domain = domainFor(data);
    const amount = typeof factor === "number" && factor >= 0 ? factor : 1;
    const span = Math.max(domain.minSpan, Math.min(domain.endExclusive - domain.start, current.days * D.DAY * amount));
    const ratio = fraction(anchorFraction), anchor = current.start + ratio * current.days * D.DAY;
    return withViewport(state, clampViewport(domain, anchor - ratio * span, anchor + (1 - ratio) * span));
  }
  function panViewport(data, state, deltaMs) {
    const current = viewportFor(data, state), delta = Number.isFinite(deltaMs) ? deltaMs : 0;
    return withViewport(state, clampViewport(domainFor(data), current.start + delta, current.endExclusive + delta, state.customMinSpan || null), true);
  }
  function currentPreset(data, state) {
    const span = viewportFor(data, state).days * D.DAY;
    return D.MONTHS.find(months => Math.abs(D.periodRange(data.defaultEndDate, months).days * D.DAY - span) <= 2) ?? null;
  }
  function periodForViewport(domain, viewport) {
    const start = Math.max(domain.start, Math.floor(viewport.start / D.DAY) * D.DAY);
    const endExclusive = Math.min(domain.endExclusive, Math.ceil(viewport.endExclusive / D.DAY) * D.DAY);
    const end = endExclusive - D.DAY;
    return { start, end, endExclusive, startDate: D.iso(start), endDate: D.iso(end), days: (endExclusive - start) / D.DAY };
  }
  const categoryNames = new Map([
    ["talk", ["소통", "talk", "토크", "저스트채팅", "Just Chatting", "Just_Chatting"]],
    ["리그 오브 레전드", ["리그 오브 레전드", "롤", "LoL", "League of Legends", "League_of_Legends"]],
    ["데드 바이 데이라이트", ["데드 바이 데이라이트", "데바데", "DbD", "Dead by Daylight", "Dead_by_Daylight"]],
    ["명조:워더링 웨이브", ["명조:워더링 웨이브", "명조", "Wuthering Waves", "Wuthering_Waves"]],
    ["메이플스토리", ["메이플스토리", "메이플", "MapleStory"]],
    ["구스 구스 덕", ["구스 구스 덕", "구스구스덕", "Goose Goose Duck", "Goose_Goose_Duck"]],
    ["마인크래프트", ["마인크래프트", "마크", "Minecraft"]],
    ["오버워치", ["오버워치", "옵치", "Overwatch"]],
    ["스타크래프트2", ["스타크래프트2", "스타크래프트 2", "스타크래프트 II", "스타크래프트 II : 자유의 날개", "스타2", "StarCraft II", "StarCraft 2"]],
    ["스타크래프트 : 리마스터", ["스타크래프트 : 리마스터", "스타크래프트", "스타", "StarCraft"]],
    ["원스휴먼", ["원스휴먼", "원스 휴먼", "Once Human", "Once_Human"]],
    ["완더버그", ["완더버그", "Wanderburg"]],
    ["한게임 섯다&맞고", ["한게임 섯다&맞고", "섯다"]],
    ["봄바나나!", ["봄바나나!", "봄바나나", "BOMBANANA!"]],
    ["덤 웨이즈 투 빌드", ["덤 웨이즈 투 빌드", "Dumb Ways to Build"]],
    ["빌스 머스트 비 페이드", ["빌스 머스트 비 페이드", "Bills Must Be Paid"]],
    ["디피컬트", ["디피컬트", "Difficult"]],
    ["요트 다이스", ["요트 다이스", "Yacht Dice", "야추"]],
    ["애니모", ["애니모", "Aniimo"]],
    ["테트리오", ["테트리오", "TETR.IO", "tetrio", "테트리스"]],
    ["아기와 나", ["아기와 나", "Baby & Me"]],
    ["더 캐빈 게임", ["더 캐빈 게임", "the cabin game", "캐빈 게임"]],
    ["하이드 앤 무!", ["하이드 앤 무!", "하이드 앤 무", "Hide and Moo!", "Hide and Moo", "동물 울음소리 따라하는"]],
    ["볼트 프로토콜", ["볼트 프로토콜", "V.A.U.L.T. PROTOCOL", "VAULT PROTOCOL"]],
    ["갓필드", ["갓필드", "GodField"]],
    ["크랙", ["크랙", "CRACK"]],
    ["메챠 카멜레온", ["메챠 카멜레온", "메챠카멜레온", "MECCHA CHAMELEON", "Meccha Chameleon"]],
    ["전략적 팀 전투", ["전략적 팀 전투", "롤체", "TFT", "Teamfight Tactics"]],
    ["더브 나이트 라이브", ["더브 나이트 라이브", "더빙 게임", "더빙하는 게임", "Dub Night Live"]],
    ["언레일드 2: 백 온 트랙", ["언레일드 2: 백 온 트랙", "언레일드 2", "언레일드2", "Unrailed 2"]],
    ["슬레이 더 스파이어 2", ["슬레이 더 스파이어 2", "슬레이 더 스파이어2", "슬더스2", "슬더스", "Slay the Spire 2"]],
    ["FC온라인", ["FC온라인", "FC 온라인"]],
    ["두근두근타운", ["두근두근타운", "두두타", "Heartopia"]],
    ["배틀그라운드", ["배틀그라운드", "배그", "PUBG"]],
    ["도깨비의 세계", ["도깨비의 세계", "도깨비의세계"]],
    ["마리오 카트 월드", ["마리오 카트 월드", "마리오 카트"]],
    ["아이온2", ["아이온2", "아이온 2", "AION 2"]],
    ["마비노기 모바일", ["마비노기 모바일"]],
    ["캡처드 2", ["캡처드 2", "Captured 2"]],
    ["팀파이트 매니저 2", ["팀파이트 매니저 2", "Teamfight Manager 2"]],
    ["빅 워크", ["빅 워크", "빅워크", "Big Walk"]],
    ["증강 윷놀이", ["증강 윷놀이"]],
    ["VR챗", ["VR챗", "VRChat", "VR방탈출", "VR 방탈출"]],
    ["축구", ["축구"]],
    ["카운터 스트라이크 온라인", ["카운터 스트라이크 온라인", "카스온라인", "카스 온라인", "CSO"]],
    ["음악/노래", ["음악/노래", "싱크룸", "SYNCROOM"]],
    ["이환", ["이환", "NTE", "Neverness to Everness"]]
  ]);
  const CATEGORY_KEY_CACHE = new Map();
  const categoryKey = value => {
    const raw = String(value || "");
    if (!raw) return "";
    let cached = CATEGORY_KEY_CACHE.get(raw);
    if (cached !== undefined) return cached;
    cached = raw.normalize("NFKC").toLowerCase().replace(/[_:·\-!\s]+/g, "");
    if (CATEGORY_KEY_CACHE.size >= 4096) {
      CATEGORY_KEY_CACHE.delete(CATEGORY_KEY_CACHE.keys().next().value);
    }
    CATEGORY_KEY_CACHE.set(raw, cached);
    return cached;
  };
  const CANONICAL_BY_ALIAS_KEY = new Map();
  const CATEGORY_ALIASES_CACHE = new Map();
  for (const [canonical, aliases] of categoryNames.entries()) {
    const ck = categoryKey(canonical);
    if (ck) CANONICAL_BY_ALIAS_KEY.set(ck, canonical);
    for (const a of aliases) {
      const ak = categoryKey(a);
      if (ak && !CANONICAL_BY_ALIAS_KEY.has(ak)) CANONICAL_BY_ALIAS_KEY.set(ak, canonical);
    }
  }
  function packCategoryAliasMaps(pack = null) {
    const p = pack || activePack();
    const additions = Array.isArray(p?.taxonomy?.categoryAliasAdditions) ? p.taxonomy.categoryAliasAdditions : [];
    const byAlias = new Map();
    const byCanon = new Map();
    for (const entry of additions) {
      const [canon, extra] = Array.isArray(entry) ? entry : [];
      if (!canon || !Array.isArray(extra)) continue;
      const base = categoryNames.get(canon) || [canon];
      byCanon.set(canon, [...new Set([...base, ...extra])]);
      const ck = categoryKey(canon);
      if (ck) byAlias.set(ck, canon);
      for (const a of extra) {
        const ak = categoryKey(a);
        if (ak && !byAlias.has(ak)) byAlias.set(ak, canon);
      }
    }
    return { byAlias, byCanon };
  }
  function canonicalCategoryKey(value, pack = null) {
    const q = categoryKey(value);
    if (!q) return "";
    const canon = CANONICAL_BY_ALIAS_KEY.get(q) || packCategoryAliasMaps(pack).byAlias.get(q);
    return canon ? categoryKey(canon) : q;
  }
  const categoryLabel = category => categoryNames.get(category)?.[0] || category;
  const hasCategory = (b, category, model = null) => {
    if (!category) return true;
    const pack = activePack(model);
    const targetKey = canonicalCategoryKey(category, pack);
    if (!targetKey) return false;
    const cats = b?.categories;
    if (!Array.isArray(cats) || !cats.length) return false;
    if (!b._catKeySet || b._catRef !== cats || b._catLen !== cats.length || b._catPack !== pack) {
      b._catRef = cats;
      b._catLen = cats.length;
      b._catPack = pack;
      b._catKeySet = new Set(cats.map(c => canonicalCategoryKey(c, pack)).filter(Boolean));
    }
    return b._catKeySet.has(targetKey);
  };
  function categoryChapter(b, category, sources) {
    const number=b?.originalVodId, vod=b?.links?.vod;
    if(!category || !hasCategory(b,category) || !/^[1-9][0-9]*$/.test(number || "")
      || vod?.matchStatus!=="verified" || vod.url!=="https://chzzk.naver.com/video/"+number) return null;
    const choices=Array.isArray(b.gameChapters)?b.gameChapters:[];
    const chapter=choices.find(item=>{
      const source=sources.get(item.sourceId);
      return item.category===category && item.clock==="vod" && item.originalVodId===number
        && source?.url==="https://ttaem.com/vods/"+number+"/loki-page.json" && /^[a-f0-9]{64}$/.test(source.sha256)
        && Number.isInteger(item.startSeconds) && Number.isInteger(item.endSeconds)
        && item.startSeconds>=0 && item.startSeconds<item.endSeconds && item.endSeconds<=b.durationSeconds;
    });
    return chapter?{...chapter,url:vod.url+"?currentTime="+chapter.startSeconds}:null;
  }
  function resolveCategory(choices, input) {
    const targetKey = canonicalCategoryKey(input);
    if (!targetKey) return "";
    const list = Array.isArray(choices) ? choices : [];
    const matched = list.find(c => canonicalCategoryKey(c) === targetKey);
    return matched || CANONICAL_BY_ALIAS_KEY.get(targetKey) || packCategoryAliasMaps().byAlias.get(targetKey) || "";
  }
  function categoryAliasesFor(category) {
    const k = String(category || "");
    const { byAlias, byCanon } = packCategoryAliasMaps();
    const canon = CANONICAL_BY_ALIAS_KEY.get(canonicalCategoryKey(k)) || byAlias.get(canonicalCategoryKey(k)) || k;
    const list = byCanon.get(canon) || categoryNames.get(canon) || [canon];
    return [...new Set([canon, ...list].filter(Boolean))];
  }
  function computeConcaveAnnualKeyBudget(editCount = 0, replayCount = 0, sp = {}) {
    const rawTarget = Number(sp?.targetAnnualKeyCount);
    const target = Number.isFinite(rawTarget) ? Math.min(80, Math.max(36, Math.round(rawTarget))) : 56;
    const ne = Math.max(0, Math.round(Number(editCount) || 0));
    const nr = Math.max(0, Math.round(Number(replayCount) || 0));
    const totalPlayable = ne + nr;
    const scale = target / 56;
    const fallbackRatio = Number.isFinite(Number(sp?.keyQuotaRatio)) ? Math.min(0.45, Math.max(0.15, Number(sp.keyQuotaRatio))) : 0.28;
    if (totalPlayable <= 0) {
      return { totalPlayable: 0, budget: 0, editCount: 0, replayCount: 0, editTarget: 0, replayTarget: 0, editKeyRatio: fallbackRatio, replayKeyRatio: fallbackRatio };
    }
    const minB = Math.round(18 * scale);
    const maxB = Math.min(80, Math.round(64 * scale));
    const rawB = Math.round(Math.min(maxB, Math.max(minB, scale * 3.85 * Math.pow(totalPlayable, 0.435))));
    const cap45 = Math.max(1, Math.round(totalPlayable * 0.45));
    const budget = Math.min(totalPlayable, cap45, rawB);
    let editTarget = 0;
    let replayTarget = 0;
    if (ne === 0) {
      replayTarget = budget;
    } else if (nr === 0) {
      editTarget = budget;
    } else {
      const we = Math.pow(ne, 0.65);
      const wr = Math.pow(nr, 0.65);
      const maxE = Math.max(1, Math.round(ne * 0.45));
      const maxR = Math.max(1, Math.round(nr * 0.45));
      editTarget = Math.min(ne, maxE, Math.max(1, Math.round((budget * we) / (we + wr))));
      replayTarget = Math.min(nr, maxR, Math.max(0, budget - editTarget));
      if (editTarget + replayTarget < budget) {
        editTarget = Math.min(ne, maxE, budget - replayTarget);
      }
    }
    const r4 = v => Math.round(v * 10000) / 10000;
    return {
      totalPlayable,
      budget: editTarget + replayTarget,
      editCount: ne,
      replayCount: nr,
      editTarget,
      replayTarget,
      editKeyRatio: ne > 0 ? r4(Math.min(0.45, Math.max(0.04, editTarget / ne))) : fallbackRatio,
      replayKeyRatio: nr > 0 ? r4(Math.min(0.45, Math.max(0.04, replayTarget / nr))) : fallbackRatio
    };
  }
  function collectEdits(data, model, options = {}) {
    const byId = new Map();
    const viewerCopyFn = options.viewerCopy || (b => ({ title: title(b), watchLead: b.whyWatch || b.whatHappened || "" }));
    const normalizeInterval = (iv, videoId, b) => ({
      ...iv,
      broadcastId: iv.broadcastId || b?.id || null,
      broadcastTitle: iv.broadcastTitle || (b ? viewerCopyFn(b).title : null),
      broadcastDate: iv.broadcastDate || b?.broadcastDate || null,
      editSeekSec: Number.isFinite(iv.editStart) ? seekSec(iv.editStart, iv.editEnd) : iv.editSeekSec,
      sourceSeekSec: Number.isFinite(iv.sourceStart) ? seekSec(iv.sourceStart, iv.sourceEnd) : iv.sourceSeekSec,
      editSeekUrl: resolveIntervalEditUrl(iv, videoId),
      sourceSeekUrl: resolveIntervalSourceUrl(iv, b)
    });
    for (const e of data.editCandidates || []) {
      if ((!e?.videoId && !e?.url) || e.matchStatus === "held" || e.playbackStatus === "withdrawn") continue;
      if (e.videoKind === "youtube_short" || e.isShort) continue;
      const key = e.videoId || e.url;
      const related = Array.isArray(e.relatedBroadcasts) ? e.relatedBroadcasts : [];
      const normIvs = (e.verifiedIntervals || []).map(iv => {
        const tb = model.broadcastMap.get(iv.broadcastId) || (iv.sourceVideoId ? model.broadcastMap.get(`chzzk:${iv.sourceVideoId}`) : null);
        return normalizeInterval(iv, e.videoId, tb);
      });
      byId.set(key, {
        ...e,
        _cohortBounds: model?.editCohortBounds || lastEditCohortBounds || null,
        categories: Array.isArray(e.categories) ? [...e.categories] : [],
        ownCategories: Array.isArray(e.ownCategories) ? [...e.ownCategories] : (Array.isArray(e.categories) ? [...e.categories] : []),
        broadcastDates: Array.isArray(e.broadcastDates) ? [...e.broadcastDates] : undefined,
        sourceReplays: Array.isArray(e.sourceReplays) ? e.sourceReplays.map(sr => ({ ...sr })) : undefined,
        verifiedIntervals: normIvs,
        relatedBroadcasts: related.map(rb => ({
          ...rb,
          intervals: (rb.intervals || []).map(iv => normalizeInterval(iv, e.videoId, model.broadcastMap.get(rb.broadcastId)))
        }))
      });
    }
    for (const b of model.broadcasts) {
      for (const e of b.links?.edits || []) {
        if (e.matchStatus === "held") continue;
        const key = e.videoId || e.url;
        const bIvs = (e.verifiedIntervals || []).map(iv => normalizeInterval(iv, e.videoId, b));
        const firstReplay = (b.links?.youtubeReplays || []).find(r => r.matchStatus !== "held") || null;
        const rbEntry = {
          broadcastId: b.id,
          broadcastDate: b.broadcastDate,
          broadcastTitle: viewerCopyFn(b).title,
          categories: b.categories || [],
          eventIds: b.eventIds || [],
          vodUrl: b.links?.vod?.matchStatus === "verified" ? b.links.vod.url : null,
          vodId: b.originalVodId || null,
          youtubeReplayUrl: firstReplay?.url || null,
          youtubeReplayExactClock: Boolean(firstReplay?.exactClockVerified),
          matchStatus: e.matchStatus,
          relationScope: e.relationScope || (bIvs.length ? "vodmatch_interval" : "date_only"),
          intervals: bIvs
        };
        const existing = byId.get(key);
        const bNonTalk = (b.categories || []).filter(c => c !== "talk");
        const bSingleGame = bNonTalk.length === 1 && bNonTalk[0] !== "종합 게임" ? [bNonTalk[0]] : [];
        const initCats = (rbEntry.relationScope !== "same_day_shared" || bIvs.length)
          ? bSingleGame
          : [];
        if (!existing) {
          byId.set(key, {
            ...e,
            _cohortBounds: model?.editCohortBounds || lastEditCohortBounds || null,
            publishedDate: e.publishedOn || null,
            broadcastId: b.id,
            broadcastDate: b.broadcastDate,
            categories: initCats,
            ownCategories: [],
            verifiedIntervals: bIvs,
            relatedBroadcasts: [rbEntry]
          });
        } else {
          if (!existing.relatedBroadcasts.some(r => r.broadcastId === b.id)) {
            existing.relatedBroadcasts.push(rbEntry);
          }
          const isWeeklyHighlight = /하이라이트|핫클립/.test(existing.title || "");
          const ownGames = (existing.ownCategories || []).filter(c => c !== "talk");
          const canInherit = (rbEntry.relationScope !== "same_day_shared" || bIvs.length)
            && !ownGames.length
            && (isWeeklyHighlight || (!(existing.ownCategories || []).includes("talk") && bSingleGame.length === 1));
          if (canInherit) {
            existing.categories = [...new Set([...(existing.categories || []), ...(isWeeklyHighlight ? (b.categories || []) : bSingleGame)])];
          }
          for (const iv of bIvs) {
            if (!existing.verifiedIntervals.some(x => x.intervalId && x.intervalId === iv.intervalId)) {
              existing.verifiedIntervals.push(iv);
            }
          }
        }
      }
    }
    const hasDerivedModelEvents = (model.events || []).some(ev => ev.isDerivedCollab);
    const isLinked = e => (e.verifiedIntervals?.length || 0) > 0 || (e.relatedBroadcasts?.length || 0) > 0 || (e.sourceReplays?.length || 0) > 0;
    const resultList = [...byId.values()];
    const derivedIds = hasDerivedModelEvents ? new Set(model.events.filter(ev => ev.isDerivedCollab).map(ev => ev.id)) : new Set();
    const aliasMod = (typeof window !== "undefined" ? window : globalThis)?.DaylineCategoryAliases || null;
    const derivedIdSet = taxSet(model, "derivedCollabIds");
    const foldMap = taxObj(model, "collabEventFoldMap");
    const explicitCollabMap = Object.keys(curObj(model, "explicitEditCollabTopics")).length
      ? curObj(model, "explicitEditCollabTopics")
      : (aliasMod?.EXPLICIT_EDIT_COLLAB_TOPICS || {});
    const excludedCollabMap = Object.keys(curObj(model, "excludedEditCollabTopics")).length
      ? curObj(model, "excludedEditCollabTopics")
      : (aliasMod?.EXCLUDED_EDIT_COLLAB_TOPICS || {});
    for (const e of resultList) {
      const ownGames = (e.ownCategories || []).filter(c => c !== "talk");
      const directBroadcastIds = new Set();
      for (const iv of (e.verifiedIntervals || [])) if (isEpisodeInterval(iv) && iv.broadcastId) directBroadcastIds.add(iv.broadcastId);
      for (const rb of (e.relatedBroadcasts || [])) {
        if (rb.relationScope !== "same_day_shared" || (rb.intervals && rb.intervals.length)) {
          if (rb.broadcastId) directBroadcastIds.add(rb.broadcastId);
        }
      }
      const matchedTopics = new Set(e.topicActivityIds || []);
      for (const tid of explicitCollabMap[e.videoId] || []) {
        if (!derivedIdSet.has(tid) || derivedIds.has(tid)) matchedTopics.add(tid);
      }
      if (hasDerivedModelEvents && !/하이라이트|핫클립/.test(e.title || "")) {
        for (const bid of directBroadcastIds) {
          const b = model.broadcastMap.get(bid);
          if (!b) continue;
          const bEvs = (b.eventIds || []).filter(eid => derivedIds.has(eid));
          for (const eid of bEvs) {
            if (ownGames.length && !editCollabGameCompatible(eid, ownGames, e.title || "", e.videoId, model)) continue;
            matchedTopics.add(eid);
          }
        }
      }
      for (const eid of [...matchedTopics]) {
        const folded = foldMap[eid];
        if (folded && (!derivedIdSet.has(folded) || derivedIds.has(folded))) matchedTopics.add(folded);
      }
      for (const exId of [...(excludedCollabMap[e.videoId] || []), ...(e.excludedActivityIds || [])]) {
        matchedTopics.delete(exId);
      }
      if (matchedTopics.size) e.topicActivityIds = [...matchedTopics];
    }

    // Streamer-adaptive concave annual key budget + Open-Tail Log-Z edit scoring.
    if (data?.mode !== "fixture" && resultList.length >= 1) {
      const sp = activePack(model, data).scoringProfile || {};
      const playableEdits = resultList.filter(e => !isUnplayableDeadVideo(e));
      const highlightEdits = playableEdits.filter(e => !isStandaloneVideo(e));
      const replayPoolCount = Number.isFinite(model?._playableReplayCount) ? model._playableReplayCount : (model?.catalog?.length || 0);
      if (S?.openTail?.scoreEditOpenTailCohort && highlightEdits.length >= 2) {
        const editOt = S.openTail.scoreEditOpenTailCohort(playableEdits, { replayPoolCount, scoringProfile: sp });
        for (const e of playableEdits) {
          const entry = editOt.results.get(e);
          const rb = rawEditScoreBreakdown(e);
          if (entry && entry.hasSignal !== false && Number.isFinite(entry.score)) {
            e._rawBreakdown = rb;
            e._calibratedTotal = entry.score;
            e._otMeta = entry;
            e._hitAnchor = entry.hitAnchor;
            e._megaAnchor = entry.megaAnchor;
          }
        }
      } else if (highlightEdits.length === 1) {
        const only = highlightEdits[0];
        const rb = rawEditScoreBreakdown(only);
        const rec = Number.isFinite(only.editRecommendationScore) && only.editRecommendationScore > 0 ? only.editRecommendationScore : 0;
        const hasViews = Number(only?.metrics?.views?.matureValue ?? only?.metrics?.views?.value) > 0;
        only._rawBreakdown = rb;
        only._calibratedTotal = hasViews ? Math.max(82, rec) : (rec || 10);
        only._hitAnchor = 60;
        only._megaAnchor = 86;
      } else {
        const megaQ = Number.isFinite(Number(sp.megaQuotaRatio)) ? Math.min(0.18, Math.max(0.10, Number(sp.megaQuotaRatio))) : 0.14;
        const hitQ = Number.isFinite(Number(sp.hitQuotaRatio)) ? Math.min(0.44, Math.max(0.34, Number(sp.hitQuotaRatio))) : 0.40;
        const megaPlusHit = Math.min(0.58, Math.max(0.50, megaQ + hitQ));
        const editBudget = computeConcaveAnnualKeyBudget(highlightEdits.length, replayPoolCount, sp);
        const keyQ = editBudget.editKeyRatio;
        const effMegaQ = Math.min(megaQ, Math.max(0.04, keyQ * 0.58));
        const rawMap = new Map();
        for (const e of highlightEdits) rawMap.set(e, rawEditScoreBreakdown(e));
        const nonWeeklyRaw = highlightEdits.filter(e => !/하이라이트|핫클립/.test(e.title || "")).map(e => rawMap.get(e).total).filter(Number.isFinite);
        const allRaw = highlightEdits.map(e => rawMap.get(e).total).filter(Number.isFinite).sort((a, b) => a - b);
        const qSrc = (nonWeeklyRaw.length >= 2 ? nonWeeklyRaw : allRaw).sort((a, b) => a - b);
        if (qSrc.length >= 2 && allRaw.length >= 2) {
          let qKey = Math.max(8, sortedQuantile(allRaw, 1 - keyQ));
          let qMega = Math.max(qKey + 0.6, sortedQuantile(qSrc, 1 - effMegaQ));
          let qHit = Math.min(qKey - 0.8, sortedQuantile(allRaw, 1 - megaPlusHit));
          if (qHit < 2) qHit = Math.max(1, qKey * 0.5);
          const maxRaw = Math.max(99, qMega + 0.8, allRaw[allRaw.length - 1] || 99);
          const anchors = [[0, 0], [qHit, 60], [qKey, 80], [qMega, 86], [maxRaw, 99]];
          for (const e of highlightEdits) {
            const rb = rawMap.get(e);
            const calTotal = Math.round(piecewiseLinearCalibrate(rb.total, anchors) * 10) / 10;
            e._rawBreakdown = rb;
            e._calibratedTotal = calTotal;
            e._hitAnchor = 60;
            e._megaAnchor = 86;
          }
        }
      }
    }

    return resultList.sort((a, b) =>
      ((b.verifiedIntervals?.length > 0 ? 1 : 0) - (a.verifiedIntervals?.length > 0 ? 1 : 0)) ||
      ((isLinked(b) ? 1 : 0) - (isLinked(a) ? 1 : 0)) ||
      ((b.editRecommendationScore ?? -1) - (a.editRecommendationScore ?? -1)) ||
      String(b.publishedDate || "").localeCompare(String(a.publishedDate || "")) ||
      String(a.videoId || a.id || "").localeCompare(String(b.videoId || b.id || ""))
    );
  }
  const isEpisodeInterval = iv => Boolean(iv && iv.attributionTier !== "partial_interval_only" && iv.attributionTier !== "interval_only_clip");
  function editBroadcastDates(e) {
    const dates = new Set();
    if (e.broadcastDate) dates.add(e.broadcastDate);
    for (const d of e.broadcastDates || []) if (d) dates.add(d);
    for (const sr of e.sourceReplays || []) if (sr?.broadcastDate) dates.add(sr.broadcastDate);
    for (const rb of e.relatedBroadcasts || []) if (rb?.broadcastDate) dates.add(rb.broadcastDate);
    for (const iv of e.verifiedIntervals || []) if (isEpisodeInterval(iv) && iv?.broadcastDate) dates.add(iv.broadcastDate);
    return [...dates].sort();
  }
  function describeEditDate(e) {
    const shortMd = iso => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
      return m ? `${Number(m[2])}.${Number(m[3])}` : "";
    };
    const bDates = editBroadcastDates(e);
    const pubIso = e?.publishedDate || e?.publishedOn || "";
    if (bDates.length === 1) {
      const mainDate = shortMd(bDates[0]);
      const fullB = bDates[0].replaceAll("-", ".");
      const fullPub = pubIso ? pubIso.replaceAll("-", ".") : "";
      return {
        kind: "broadcast",
        mainDate,
        subLabel: "방송일",
        inlineLabel: mainDate ? `방송 ${mainDate}` : "",
        detailLabel: fullPub && pubIso !== bDates[0] ? `방송 ${fullB} · 업로드 ${fullPub}` : `방송 ${fullB}`,
        isoDate: bDates[0]
      };
    }
    if (bDates.length >= 2) {
      const first = bDates[0], last = bDates.at(-1);
      const sameMonth = first.slice(0, 7) === last.slice(0, 7);
      const spanShort = sameMonth ? `${shortMd(first)}~${Number(last.slice(8, 10))}` : `${shortMd(first)}~${shortMd(last)}`;
      const fullPub = pubIso ? pubIso.replaceAll("-", ".") : "";
      return {
        kind: "broadcast_span",
        mainDate: spanShort,
        subLabel: "방송일",
        inlineLabel: `방송 ${spanShort}`,
        detailLabel: `방송 ${first.replaceAll("-", ".")}~${last.replaceAll("-", ".")}` + (fullPub ? ` · 업로드 ${fullPub}` : ""),
        isoDate: first
      };
    }
    const pubShort = shortMd(pubIso);
    const fullPub = pubIso ? pubIso.replaceAll("-", ".") : "";
    const hasIntervalOnlyClip = (e?.verifiedIntervals?.length || 0) > 0;
    return {
      kind: "upload",
      mainDate: pubShort,
      subLabel: pubShort ? "업로드" : "",
      inlineLabel: pubShort ? (hasIntervalOnlyClip ? `업로드 ${pubShort} · 일부 구간 일치` : `업로드 ${pubShort}`) : "",
      detailLabel: fullPub
        ? (hasIntervalOnlyClip ? `업로드 ${fullPub} (일부 구간 자막 일치 · 대표 원방송 미확정)` : `업로드 ${fullPub} (원방송 날짜 미연결)`)
        : "",
      isoDate: pubIso
    };
  }
  function editInPeriod(e, startDate, endDate, activeEvent = null, domainStartDate = "") {
    if (activeEvent && (e.topicActivityIds || []).includes(activeEvent.id)) {
      const ranges = activeEvent.confirmedRanges || activeEvent.ranges || [];
      if (ranges.some(r => {
        const rs = r.startDate || (Number.isFinite(r.start) ? D.iso(r.start) : "");
        const re = r.endDate || (Number.isFinite(r.end) ? D.iso(r.end) : rs);
        return rs && re && rs <= endDate && re >= startDate;
      })) return true;
    }
    const bDates = editBroadcastDates(e);
    if (bDates.length) {
      if (bDates.some(d => d >= startDate && d <= endDate)) return true;
      if (domainStartDate && bDates.every(d => d < domainStartDate)) {
        return Boolean(e.publishedDate && e.publishedDate >= startDate && e.publishedDate <= endDate);
      }
      return false;
    }
    return Boolean(e.publishedDate && e.publishedDate >= startDate && e.publishedDate <= endDate);
  }
  const IS_SHORT_ASCII_ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,5}$/i;
  const asciiWordAliasRegexCache = new Map();
  function buildAsciiWordAliasRegex(alias) {
    const clean = String(alias || "").trim().toLocaleLowerCase("ko-KR");
    let re = asciiWordAliasRegexCache.get(clean);
    if (!re) {
      const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      re = new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, "i");
      asciiWordAliasRegexCache.set(clean, re);
    }
    return re;
  }
  function buildVodSeekUrl(rawUrl, seekSec) {
    const clean = D.externalUrl(rawUrl);
    if (!clean) return null;
    const sec = Math.floor(Number(seekSec));
    if (!Number.isFinite(sec) || sec < 60) return clean;
    try {
      const u = new URL(clean);
      const host = u.hostname.toLowerCase();
      if (host === "chzzk.naver.com" && u.pathname.startsWith("/video/")) {
        u.searchParams.set("currentTime", String(sec));
        return u.href;
      }
      if (host === "www.youtube.com" || host === "youtube.com" || host === "m.youtube.com" || host === "youtu.be") {
        u.searchParams.set("t", `${sec}s`);
        return u.href;
      }
    } catch {}
    return clean;
  }
  const shortAliasRegexCache = new Map();
  const shortAliasExcludes = {
    "롤": "(?!링|러|케이|모델|플레|체)",
    "스타": "(?!2|일|트|터|토치|벅스|디움|워즈|포스|레일|듀|필드|라이|더스|그램)"
  };
  const shortAliasJosa = "(?:은|는|이|가|을|를|의|도|만|랑|과|와|로|으로|에|에서|야|요|이나|나|부터|까지|처럼|보다|마다)";
  const shortAliasAllowedCompounds = {
    "롤": "(?:내전|솔랭|듀오|자랭|칼바람|입중계|같이보기|관전|대회|스크림|스파링|전)",
    "스타": "(?:1|원|유즈맵|생컨|내전|합방|밀리|빨무|투혼|헌터)",
    "마크": "(?:서버|합방|하드코어|야생)",
    "옵치": "(?:2|내전|합방|경쟁전|빠대)"
  };
  const sc2StripForSc1Re = /스타\s*캠페인\s*1\s*같이\s*보기\s*후\s*2|스타\s*1\s*같이\s*보기\s*후\s*2|스타크래프트\s*(?:2|II(?:\s*[:：]\s*자유의\s*날개)?)|starcraft\s*(?:2|II)|스타\s*2|자유의\s*날개/gi;
  const lolWaitStripRe = /롤\s*(?:전까지|기다리면서)/gi;
  let customChannelPack = null;
  let lastActivePack = null;
  let lastEditCohortBounds = null;
  let lastShortCohortBounds = null;
  let lastRecommendationCapabilities = null;
  const DEFAULT_LONG_EDIT_BOUNDS = Object.freeze({ viewLogMin: 3.6, viewLogMax: 5.4, likeLogMin: 2.0, likeLogMax: 3.5 });
  const DEFAULT_SHORT_BOUNDS = Object.freeze({ viewLogMin: 4.0, viewLogMax: 5.8, likeLogMin: 2.6, likeLogMax: 4.2 });
  function piecewiseLinearCalibrate(val, anchors) {
    const x = Number(val);
    if (!Number.isFinite(x) || !anchors?.length) return 0;
    if (x <= anchors[0][0]) return anchors[0][1];
    for (let i = 0; i < anchors.length - 1; i++) {
      const [x0, y0] = anchors[i];
      const [x1, y1] = anchors[i + 1];
      if (x <= x1) {
        if (x1 <= x0) return y1;
        return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
      }
    }
    return anchors[anchors.length - 1][1];
  }
  function sortedQuantile(sortedArr, q) {
    if (!sortedArr.length) return 0;
    const pos = Math.max(0, Math.min(1, q)) * (sortedArr.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sortedArr[lo];
    return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (pos - lo);
  }
  function computeVideoCohortBounds(items = [], fallback = DEFAULT_LONG_EDIT_BOUNDS, { minQ = 0.20, maxQ = 0.96 } = {}) {
    const viewLogs = [];
    const likeLogs = [];
    const viewsList = [];
    const rawViewsList = [];
    const likeRates = [];
    for (const it of items) {
      if (!it || it.playbackStatus === "withdrawn" || it.matchStatus === "held" || isStandaloneVideo(it)) continue;
      const v = Number(it?.metrics?.views?.matureValue ?? it?.metrics?.views?.value);
      const lRaw = hasMeasuredLikes(it?.metrics?.likes) ? Number(it?.metrics?.likes?.matureValue ?? it?.metrics?.likes?.value) : null;
      const rawV = Number(it?.metrics?.views?.value);
      const rawL = hasMeasuredLikes(it?.metrics?.likes) ? Number(it?.metrics?.likes?.value ?? it?.metrics?.likes?.matureValue) : null;
      if (Number.isFinite(rawV) && rawV > 0) rawViewsList.push(rawV);
      if (Number.isFinite(v) && v > 0) {
        viewLogs.push(Math.log10(v));
        viewsList.push(v);
      }
      if (lRaw != null && Number.isFinite(lRaw) && lRaw >= 0) likeLogs.push(Math.log10(lRaw + 1));
      if (Number.isFinite(rawV) && rawV > 0 && rawL != null && Number.isFinite(rawL) && rawL >= 0) {
        likeRates.push(rawL / rawV);
      }
    }
    viewLogs.sort((a, b) => a - b);
    likeLogs.sort((a, b) => a - b);
    viewsList.sort((a, b) => a - b);
    rawViewsList.sort((a, b) => a - b);
    likeRates.sort((a, b) => a - b);
    let viewLogMin = fallback.viewLogMin;
    let viewLogMax = fallback.viewLogMax;
    if (viewLogs.length >= 2) {
      const rawMin = Math.round(sortedQuantile(viewLogs, minQ) * 1000) / 1000;
      const rawMax = Math.round(sortedQuantile(viewLogs, maxQ) * 1000) / 1000;
      viewLogMax = Math.max(rawMin + 0.35, rawMax);
      viewLogMin = Math.round(Math.min(rawMin, viewLogMax - 0.6) * 1000) / 1000;
    }
    let likeLogMin = fallback.likeLogMin;
    let likeLogMax = fallback.likeLogMax;
    if (likeLogs.length >= 2) {
      const rawLMin = Math.round(sortedQuantile(likeLogs, minQ) * 1000) / 1000;
      const rawLMax = Math.round(sortedQuantile(likeLogs, maxQ) * 1000) / 1000;
      likeLogMax = Math.max(rawLMin + 0.35, rawLMax);
      likeLogMin = Math.round(Math.min(rawLMin, likeLogMax - 0.55) * 1000) / 1000;
    }
    const medianViews = viewsList.length >= 2 ? Math.round(sortedQuantile(viewsList, 0.5)) : null;
    const medianLikeRate = likeRates.length >= 2 ? Math.max(0.002, sortedQuantile(likeRates, 0.5)) : null;
    const p88Views = rawViewsList.length >= 2 ? Math.round(sortedQuantile(rawViewsList, 0.88)) : null;
    return {
      viewLogMin,
      viewLogMax,
      likeLogMin,
      likeLogMax,
      ...(medianViews ? { medianViews } : {}),
      ...(medianLikeRate ? { medianLikeRate } : {}),
      ...(p88Views ? { p88Views } : {})
    };
  }
  function activePack(model = null, data = null) {
    const g = typeof window !== "undefined" ? window : globalThis;
    const raw = data?.channelPack || model?.channelPack || customChannelPack || lastActivePack || g?.DAYLINE_CHANNEL_PACK || g?.DaylineCategoryAliases?.CHANNEL_PACK || null;
    if (!raw || typeof raw !== "object") {
      return { streamer: {}, taxonomy: {}, curation: {} };
    }
    return {
      streamer: raw.streamer || {},
      taxonomy: raw.taxonomy || {},
      curation: raw.curation || {},
      scoringProfile: data?.scoringProfile || raw.scoringProfile || raw.streamer?.scoringProfile || null
    };
  }
  function withChannelPack(pack) {
    customChannelPack = pack || null;
    lastActivePack = pack || null;
    return apiRef;
  }
  const taxSet = (model, key) => new Set(activePack(model).taxonomy?.[key] || []);
  const taxObj = (model, key) => activePack(model).taxonomy?.[key] || {};
  const curObj = (model, key) => activePack(model).curation?.[key] || {};
  const isCanonicalCollabEvent = (id, model = null) =>
    taxSet(model, "canonicalCollabIds").has(id) || model?.eventMap?.get?.(id)?.activityType === "collab";
  const compileSafeRe = (pat, flags = "i") => {
    if (!pat || typeof pat !== "string") return null;
    try { return new RegExp(pat, flags); } catch { return null; }
  };
  function editCollabGameCompatible(eid, ownGames = [], title = "", videoId = "", model = null) {
    const excluded = curObj(model, "excludedEditCollabTopics");
    if (videoId && (excluded[videoId] || []).includes(eid)) return false;
    if (!ownGames.length) return true;
    const compat = taxObj(model, "editCollabCompatRules")?.[eid];
    if (!compat) return true;
    const cats = new Set([
      ...(compat.categories || []),
      ...(compat.extraCategories || []),
      ...(compat.useVarietyCollabCats ? (activePack(model).taxonomy?.varietyGameCollabCats || []) : []),
      ...(compat.useGonggemdongCats ? (activePack(model).taxonomy?.gonggemdongCats || []) : [])
    ]);
    const t = String(title || "");
    const re = compileSafeRe(compat.titlePattern);
    return ownGames.some(g => cats.has(g)) || Boolean(re && re.test(t));
  }
  function compilationWindowDates(title, publishedOn) {
    const raw = String(title || "");
    const pub = String(publishedOn || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pub)) return null;
    const pubYear = Number(pub.slice(0, 4));
    const pubMonth = Number(pub.slice(5, 7));
    const inferYear = mo => (mo > pubMonth ? pubYear - 1 : pubYear);
    const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
    const mCross = raw.match(/(\d{1,2})월\s*(\d)주차\s*[~-]\s*(\d{1,2})월\s*(\d)주차/);
    if (mCross) {
      const [, mo1, w1, mo2, w2] = mCross.map(Number);
      if (mo1 >= 1 && mo1 <= 12 && mo2 >= 1 && mo2 <= 12) {
        const yr1 = inferYear(mo1);
        const yr2 = inferYear(mo2);
        const lastDay1 = new Date(Date.UTC(yr1, mo1, 0)).getUTCDate();
        const lastDay2 = new Date(Date.UTC(yr2, mo2, 0)).getUTCDate();
        const startDay1 = w1 <= 1 ? 1 : Math.min(lastDay1, Math.max(1, (w1 - 1) * 7 - 1));
        const endDay2 = w2 >= 5 ? lastDay2 : Math.min(lastDay2, w2 * 7 + 1);
        return { startDate: isoDay(Date.UTC(yr1, mo1 - 1, startDay1)), endDate: isoDay(Date.UTC(yr2, mo2 - 1, endDay2)) };
      }
    }
    const mWk = raw.match(/(\d{1,2})월\s*(\d)(?:\s*[~-]\s*(\d))?주차/);
    if (mWk) {
      const mo = Number(mWk[1]);
      const w1 = Number(mWk[2]);
      const w2 = Number(mWk[3] || mWk[2]);
      if (mo >= 1 && mo <= 12) {
        const yr = inferYear(mo);
        const lastDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
        const startDay = w1 <= 1 ? 1 : Math.min(lastDay, Math.max(1, (w1 - 1) * 7 - 1));
        const endDay = w2 >= 5 ? lastDay : Math.min(lastDay, w2 * 7 + 1);
        return { startDate: isoDay(Date.UTC(yr, mo - 1, startDay)), endDate: isoDay(Date.UTC(yr, mo - 1, endDay)) };
      }
    }
    const mMo = raw.match(/(\d{1,2})월\s*(?:하이라이트|핫클립|월간)/);
    if (mMo) {
      const mo = Number(mMo[1]);
      if (mo >= 1 && mo <= 12) {
        const yr = inferYear(mo);
        const lastDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
        return { startDate: isoDay(Date.UTC(yr, mo - 1, 1)), endDate: isoDay(Date.UTC(yr, mo - 1, lastDay)) };
      }
    }
    return null;
  }
  function editMatchesCategory(e, model, category) {
    if (!category) return true;
    const ownCats = Array.isArray(e.ownCategories) ? e.ownCategories : [];
    const isWeeklyHighlight = /하이라이트|핫클립/.test(e.title || "");
    if (isWeeklyHighlight) {
      if (!ownCats.length) return false;
      if (!e._ownCatHolder || e._ownCatHolder.categories !== ownCats) e._ownCatHolder = { categories: ownCats };
      return hasCategory(e._ownCatHolder, category);
    }
    if (ownCats.length > 0) {
      if (!e._ownCatHolder || e._ownCatHolder.categories !== ownCats) e._ownCatHolder = { categories: ownCats };
      return hasCategory(e.categories?.length ? e : e._ownCatHolder, category);
    }
    if (Array.isArray(e.categories) && e.categories.length) {
      return hasCategory(e, category);
    }
    const verifiedBroadcasts = [];
    for (const iv of e.verifiedIntervals || []) {
      const b = iv.broadcastId ? model.broadcastMap.get(iv.broadcastId) : null;
      if (b && !verifiedBroadcasts.includes(b)) verifiedBroadcasts.push(b);
    }
    for (const rb of e.relatedBroadcasts || []) {
      if (rb.relationScope === "same_day_shared" && !(rb.intervals && rb.intervals.length)) continue;
      const b = model.broadcastMap.get(rb.broadcastId);
      if (b && !verifiedBroadcasts.includes(b)) verifiedBroadcasts.push(b);
    }
    if (verifiedBroadcasts.length) {
      return verifiedBroadcasts.some(b => {
        const nonTalk = (b.categories || []).filter(c => c !== "talk");
        return nonTalk.length === 1 && nonTalk[0] !== "종합 게임" && hasCategory(b, category);
      });
    }
    if (e._rawTitleHint === undefined) {
      const txt = [e.title, e.topicHint].filter(Boolean).join(" ");
      e._rawTitleHint = txt;
      e._normTitleHint = categoryKey(txt);
      e._lowerTitleHint = txt.toLocaleLowerCase("ko-KR");
      const stripped = txt.replace(sc2StripForSc1Re, " ");
      e._normTitleHintNoSc2 = categoryKey(stripped);
      e._lowerTitleHintNoSc2 = stripped.toLocaleLowerCase("ko-KR");
      const strippedLolWait = txt.replace(lolWaitStripRe, " ");
      e._normTitleHintNoLolWait = categoryKey(strippedLolWait);
      e._lowerTitleHintNoLolWait = strippedLolWait.toLocaleLowerCase("ko-KR");
    }
    const canonCat = canonicalCategoryKey(category);
    const isSc1 = canonCat === canonicalCategoryKey("스타크래프트 : 리마스터");
    const isLol = canonCat === canonicalCategoryKey("리그 오브 레전드");
    const normTxt = isSc1 ? e._normTitleHintNoSc2 : (isLol ? e._normTitleHintNoLolWait : e._normTitleHint);
    const lowerTxt = isSc1 ? e._lowerTitleHintNoSc2 : (isLol ? e._lowerTitleHintNoLolWait : e._lowerTitleHint);
    return categoryAliasesFor(category).some(alias => {
      const cleanRaw = String(alias || "").trim();
      if (!cleanRaw) return false;
      if (IS_SHORT_ASCII_ALIAS_RE.test(cleanRaw)) {
        return buildAsciiWordAliasRegex(cleanRaw).test(lowerTxt);
      }
      if (cleanRaw.length <= 2) {
        const cleanAlias = cleanRaw.toLocaleLowerCase("ko-KR");
        let re = shortAliasRegexCache.get(cleanAlias);
        if (!re) {
          const esc = cleanAlias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const negTail = shortAliasExcludes[cleanAlias] || "";
          const tailAllowed = [shortAliasJosa, shortAliasAllowedCompounds[cleanAlias] || ""].filter(Boolean).join("|");
          re = new RegExp(`(?:^|[^가-힣a-z0-9])${esc}${negTail}(?:(?:${tailAllowed})(?=[^가-힣a-z0-9]|$)|[^가-힣a-z0-9]|$)`, "i");
          shortAliasRegexCache.set(cleanAlias, re);
        }
        return re.test(lowerTxt);
      }
      const k = categoryKey(cleanRaw);
      return k.length >= 2 && normTxt.includes(k);
    });
  }
  function editMatchesScope(e, model, state, options = {}) {
    if (options.unifiedReplayOnly) return false;
    const targetKind = options.targetVideoKind || "youtube_edit";
    if (state.videoKind && state.videoKind !== targetKind) return false;
    if (state.archiveKind === "record") return false;
    if (state.playableOnly && e.playbackStatus !== "playable") return false;
    const linkedBroadcasts = [];
    for (const rb of e.relatedBroadcasts || []) {
      const b = model.broadcastMap.get(rb.broadcastId);
      if (b && !linkedBroadcasts.includes(b)) linkedBroadcasts.push(b);
    }
    for (const iv of e.verifiedIntervals || []) {
      if (iv.broadcastId) {
        const b = model.broadcastMap.get(iv.broadcastId);
        if (b && !linkedBroadcasts.includes(b)) linkedBroadcasts.push(b);
      }
    }
    if (state.event) {
      const exMap = Object.keys(curObj(model, "excludedEditCollabTopics")).length
        ? curObj(model, "excludedEditCollabTopics")
        : ((typeof window !== "undefined" ? window : globalThis)?.DaylineCategoryAliases?.EXCLUDED_EDIT_COLLAB_TOPICS || {});
      const exList = [...(exMap[e.videoId] || []), ...(e.excludedActivityIds || [])];
      if (exList.includes(state.event)) return false;
      const hasExplicitTopic = (e.topicActivityIds || []).includes(state.event);
      const isWeeklyHighlight = /하이라이트|핫클립/.test(e.title || "");
      const compWin = isWeeklyHighlight ? compilationWindowDates(e.title, e.publishedDate) : null;
      const ownCats = Array.isArray(e.ownCategories) ? e.ownCategories : [];
      const ownGames = ownCats.filter(c => c !== "talk");
      const ownTalkOnly = ownCats.includes("talk") && ownGames.length === 0;
      const storyRules = taxObj(model, "storyActivityRules");
      const storyRule = storyRules[state.event] || null;
      const linkedMatchesEvent = linkedBroadcasts.some(b => {
        if (!(b.eventIds || []).includes(state.event)) return false;
        if (storyRule) {
          const allowedCats = Array.isArray(storyRule.allowAliasCategories) && storyRule.allowAliasCategories.length
            ? storyRule.allowAliasCategories
            : (storyRule.category ? [storyRule.category] : []);
          const inclRe = compileSafeRe(storyRule.titleIncludePattern);
          const exclRe = compileSafeRe(storyRule.titleExcludePattern);
          if (isWeeklyHighlight && (!inclRe || !inclRe.test(e.title || ""))) return false;
          if ((allowedCats.length > 0 && ownGames.length > 0 && !ownGames.some(g => allowedCats.includes(g))) || (exclRe && exclRe.test(e.title || ""))) {
            return false;
          }
        }
        if (isWeeklyHighlight && !hasExplicitTopic) {
          if (taxSet(model, "derivedCollabIds").has(state.event)) return false;
          if (!compWin || !b.broadcastDate || b.broadcastDate < compWin.startDate || b.broadcastDate > compWin.endDate) {
            return false;
          }
        }
        if (!isWeeklyHighlight && taxSet(model, "derivedCollabIds").has(state.event) && ownGames.length > 0 && !editCollabGameCompatible(state.event, ownGames, e.title || "", e.videoId, model)) {
          return false;
        }
        if (!isWeeklyHighlight && !hasExplicitTopic && (b.categories || []).length > 1) {
          const ivOnB = (e.verifiedIntervals || []).some(iv => iv.broadcastId === b.id);
          if (!ivOnB) {
            if (ownTalkOnly) return false;
            if (taxSet(model, "lolTournamentEvents").has(state.event) && ownGames.length > 0 && !ownGames.includes("리그 오브 레전드")) {
              return false;
            }
            const guardCats = taxObj(model, "specialEventCategoryGuards")?.[state.event];
            if (Array.isArray(guardCats) && guardCats.length > 0 && ownGames.length > 0 && !ownGames.some(g => guardCats.includes(g))) {
              return false;
            }
          }
        }
        return true;
      });
      if (!hasExplicitTopic && !linkedMatchesEvent) return false;
    }
    if (state.sceneOnly && !linkedBroadcasts.some(b => scenes(b).length)) return false;
    if (!editMatchesCategory(e, model, state.category)) return false;
    if (state.monthScope) {
      const bDates = editBroadcastDates(e);
      const targetDates = bDates.length ? bDates : (e.publishedDate ? [e.publishedDate] : []);
      if (!targetDates.some(d => d.startsWith(state.monthScope))) return false;
    }
    const qLower = (state.search || "").trim().toLocaleLowerCase("ko-KR");
    if (qLower) {
      const selfMatch = [e.title, e.topicHint, e.videoId].filter(Boolean).join(" ").toLocaleLowerCase("ko-KR").includes(qLower);
      const activeRowIds = options.activeRowIds;
      const linkedMatch = activeRowIds
        ? linkedBroadcasts.some(b => activeRowIds.has(b.id))
        : linkedBroadcasts.some(b => searchableText(b, model.eventMap).includes(qLower));
      if (!selfMatch && !linkedMatch) return false;
    }
    return true;
  }
  const DEFAULT_REPLAY_KEY_WEIGHT = 70;
  const DEFAULT_EDIT_KEY_WEIGHT = 70;
  const DEFAULT_REPLAY_SCORE_CUTOFF = 88;
  const DEFAULT_EDIT_SCORE_CUTOFF = 80;
  const MIN_PERIOD_KEY_WEIGHT = 25;
  function normalizeKeyWeight(value, fallback) {
    if (value === null || value === undefined || value === "") return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(95, Math.round(n))) : fallback;
  }
  function normalizeScoreCutoff(value, fallback) {
    if (value === null || value === undefined || value === "") return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : fallback;
  }
  function interpPiecewise(x, pts) {
    if (x <= pts[0][0]) return pts[0][1];
    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
      if (x <= x1) return Math.round((y0 + ((x - x0) / (x1 - x0)) * (y1 - y0)) * 100) / 100;
    }
    return pts[pts.length - 1][1];
  }
  function replayScoreThreshold(weight) {
    const w = normalizeKeyWeight(weight, DEFAULT_REPLAY_KEY_WEIGHT);
    if (w <= 0) return 0;
    return interpPiecewise(w, [[0, 0], [25, 25], [50, 68], [58, 75], [62, 80], [66, 84], [70, 88], [82, 94], [95, 98.8]]);
  }
  function editScoreThreshold(weight) {
    const w = normalizeKeyWeight(weight, DEFAULT_EDIT_KEY_WEIGHT);
    if (w <= 0) return 0;
    return interpPiecewise(w, [[0, 0], [25, 42], [50, 63], [58, 68], [62, 72], [66, 76], [70, 80], [82, 88.5], [95, 95]]);
  }
  function shortScoreThreshold(weight) {
    const w = normalizeKeyWeight(weight, DEFAULT_EDIT_KEY_WEIGHT);
    if (w <= 0) return 0;
    return interpPiecewise(w, [[0, 0], [25, 20], [35, 38], [50, 56], [58, 65], [62, 69], [66, 73], [70, 78], [82, 86.5], [90, 91.5], [95, 94.5]]);
  }
  function hasCustomReplayWeight(state = {}) {
    if (typeof state?.customReplayWeight === "boolean") {
      return state.customReplayWeight && Number.isFinite(state.replayWeight);
    }
    return Number.isFinite(state.replayWeight) && normalizeKeyWeight(state.replayWeight, DEFAULT_REPLAY_KEY_WEIGHT) !== DEFAULT_REPLAY_KEY_WEIGHT;
  }
  function hasCustomEditWeight(state = {}) {
    if (typeof state?.customYoutubeWeight === "boolean") {
      return state.customYoutubeWeight && Number.isFinite(state.youtubeWeight);
    }
    return Number.isFinite(state.youtubeWeight) && normalizeKeyWeight(state.youtubeWeight, DEFAULT_EDIT_KEY_WEIGHT) !== DEFAULT_EDIT_KEY_WEIGHT;
  }
  function effectiveReplayWeight(state = {}, viewportDays = 365) {
    if (hasCustomReplayWeight(state)) return normalizeKeyWeight(state?.replayWeight, DEFAULT_REPLAY_KEY_WEIGHT);
    if (!Number.isFinite(viewportDays) || viewportDays > 210) return DEFAULT_REPLAY_KEY_WEIGHT;
    if (viewportDays > 105) return 66;
    if (viewportDays > 45) return 62;
    return 58;
  }
  function effectiveEditWeight(state = {}, viewportDays = 365) {
    if (hasCustomEditWeight(state)) return normalizeKeyWeight(state?.youtubeWeight, DEFAULT_EDIT_KEY_WEIGHT);
    if (!Number.isFinite(viewportDays) || viewportDays > 210) return DEFAULT_EDIT_KEY_WEIGHT;
    if (viewportDays > 105) return 66;
    if (viewportDays > 45) return 62;
    return 58;
  }
  // Start at the public cutoff. Only relax an empty, automatic track, leaving
  // the other track and explicit URL weights untouched. The floor means "all".
  function populatedWeight(weight, accepts) {
    let lower = MIN_PERIOD_KEY_WEIGHT, upper = weight - 1;
    while (lower < upper) {
      const mid = Math.ceil((lower + upper) / 2);
      if (accepts(mid)) lower = mid;
      else upper = mid - 1;
    }
    return lower;
  }
  function effectiveReplayCutoff(state = {}, viewportDays = 365) {
    return replayScoreThreshold(effectiveReplayWeight(state, viewportDays));
  }
  function effectiveEditCutoff(state = {}, viewportDays = 365) {
    return editScoreThreshold(effectiveEditWeight(state, viewportDays));
  }
  function effectiveShortCutoff(state = {}, viewportDays = 365) {
    return shortScoreThreshold(effectiveEditWeight(state, viewportDays));
  }
  function isEffectiveAllRecords(state = {}, model = null) {
    if (state?.allRecords) return true;
    const caps = model?.recommendationCapabilities || state?._recCaps || lastRecommendationCapabilities || null;
    return Boolean(state?.library && caps && caps.overall === "none");
  }
  function useAllReplaysInScope(state = {}, model = null) {
    if (isEffectiveAllRecords(state, model)) return true;
    const rw = normalizeKeyWeight(state.replayWeight, DEFAULT_REPLAY_KEY_WEIGHT);
    if (rw <= 0) return true;
    if (hasCustomReplayWeight(state)) return false;
    if (state.library) return false;
    return includeAllMatching(state, model);
  }
  function useAllEditsInScope(state = {}, model = null) {
    if (isEffectiveAllRecords(state, model)) return true;
    const yw = normalizeKeyWeight(state.youtubeWeight, DEFAULT_EDIT_KEY_WEIGHT);
    if (yw <= 0) return true;
    if (hasCustomEditWeight(state)) return false;
    if (state.library) return false;
    return includeAllMatching(state, model);
  }
  function hasContentScope(state = {}) {
    return Boolean(
      state.category
      || state.event
      || state.monthScope
      || state.sceneOnly
      || state.playableOnly
      || (state.search || "").trim()
      || (state.videoKind && state.videoKind !== "youtube_edit" && state.videoKind !== "youtube_short")
    );
  }
  function expectedEditLikeRate(views, bounds = null) {
    const b = bounds || lastEditCohortBounds || DEFAULT_LONG_EDIT_BOUNDS;
    const refViews = Number.isFinite(Number(b?.medianViews)) && Number(b.medianViews) > 0
      ? Number(b.medianViews)
      : Math.round(Math.pow(10, ((Number(b?.viewLogMin) || DEFAULT_LONG_EDIT_BOUNDS.viewLogMin) + (Number(b?.viewLogMax) || DEFAULT_LONG_EDIT_BOUNDS.viewLogMax)) / 2));
    const refRate = Number.isFinite(Number(b?.medianLikeRate)) && Number(b.medianLikeRate) > 0
      ? Number(b.medianLikeRate)
      : 0.012;
    const minRefFloor = Math.max(25, Math.round(refViews * 0.25));
    const v = Math.max(Number.isFinite(views) ? views : 0, minRefFloor);
    return Math.min(refRate * 1.45, Math.max(refRate * 0.55, refRate * Math.pow(refViews / v, 0.25)));
  }
  const softCap99 = raw => raw <= 90 ? Math.max(0, raw) : 90 + 9.5 * Math.tanh((raw - 90) / 14);
  function wilsonLowerBound(likes, views, z = 1.96) {
    if (!(views > 0) || !(likes > 0)) return 0;
    const p = Math.min(1, likes / views), n = views, z2 = z * z;
    return Math.max(0, (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / (1 + z2 / n));
  }
  function resolveEditScoringBounds(e) {
    const packBounds = activePack()?.streamer?.editScoringBounds;
    const explicit = e?._cohortBounds || (
      packBounds &&
      Number.isFinite(Number(packBounds.viewLogMin)) &&
      Number.isFinite(Number(packBounds.viewLogMax)) &&
      Number.isFinite(Number(packBounds.likeLogMin)) &&
      Number.isFinite(Number(packBounds.likeLogMax))
        ? packBounds
        : null
    );
    return explicit || lastEditCohortBounds || DEFAULT_LONG_EDIT_BOUNDS;
  }
  function hasEditPopularitySignal(e) {
    if (!e || isUnplayableDeadVideo(e)) return false;
    const views = Number.isFinite(e?.metrics?.views?.value) ? e.metrics.views.value : Number(e?.viewCount);
    const likes = Number.isFinite(e?.metrics?.likes?.value) ? e.metrics.likes.value : Number(e?.likeCount);
    if ((Number.isFinite(views) && views > 0) || (Number.isFinite(likes) && likes > 0)) return true;
    if (e?._otMeta && e._otMeta.hasSignal !== false && Number.isFinite(e._otMeta.score)) return true;
    if (Number.isFinite(e?._calibratedTotal) && e._calibratedTotal > 0) return true;
    if (Number.isFinite(e?.editRecommendationScore) && e.editRecommendationScore > 0 && Boolean(e?.metrics || Number.isFinite(views) || Number.isFinite(likes))) return true;
    return false;
  }
  function hasShortPopularitySignal(s) {
    if (!s || isUnplayableDeadVideo(s)) return false;
    const views = Number.isFinite(s?.metrics?.views?.value) ? s.metrics.views.value : Number(s?.viewCount);
    const likes = Number.isFinite(s?.metrics?.likes?.value) ? s.metrics.likes.value : Number(s?.likeCount);
    if ((Number.isFinite(views) && views > 0) || (Number.isFinite(likes) && likes > 0)) return true;
    if (Number.isFinite(s?._calibratedTotal) && s._calibratedTotal > 0) return true;
    const rawRec = Number.isFinite(s?.shortRecommendationScore) ? s.shortRecommendationScore : s?.editRecommendationScore;
    if (Number.isFinite(rawRec) && rawRec > 0 && Boolean(s?.metrics || Number.isFinite(views) || Number.isFinite(likes))) return true;
    return false;
  }
  function hasBroadcastPopularitySignal(b) {
    if (!b) return false;
    if (broadcastPureViews(b) > 0) return true;
    if (Math.max(0, Number(b?.metrics?.vodViews) || 0, Number(b?.metrics?.peakViewers) || 0, Number(b?.metrics?.chatCount) || 0) > 0) return true;
    if (Math.max(0, Number(b?.metrics?.peakViewers?.value) || 0, Number(b?.metrics?.concurrentPeak?.value) || 0, Number(b?.metrics?.chatPeak?.value) || 0) > 0) return true;
    if (b?._otBroadcastMeta?.hasSignal && b?._otBroadcastMeta?.zCore != null) return true;
    if (b?.hasUnifiedSignal && Number.isFinite(b?.unifiedRecommendationScore) && b.unifiedRecommendationScore > 0) return true;
    if (b?.hasReactionSignal && Number.isFinite(b?.recommendationScore) && b.recommendationScore > 0) return true;
    if (Number.isFinite(b?.scoreSnapshot?.value) && b.scoreSnapshot.value > 0) return true;
    for (const e of (b?.links?.edits || [])) {
      if (e && e.matchStatus !== "held" && (e.attribution === "single-broadcast-verified" || e.attribution === "same-day-unattributed") && (Number(e?.metrics?.views?.value) > 0 || Number(e?.viewCount) > 0)) {
        return true;
      }
    }
    return false;
  }
  function isContentCuratedBroadcast(b) {
    if (!b || b.isWatchparty || isLinklessRecordOnly(b) || !b.isKey) return false;
    return Boolean(
      ["llm_blind", "manager", "hybrid", "agent_curated"].includes(b.curationSource) ||
      (typeof b.role === "string" && b.role.trim() && b.role !== "일반 방송")
    );
  }
  function isContentCuratedEdit(e) {
    if (!e || isUnplayableDeadVideo(e)) return false;
    return Boolean(e.isContentKey || (e.isKey && ["llm_blind", "manager", "agent_curated"].includes(e.curationSource)));
  }
  function rawEditScoreBreakdown(e) {
    if (!hasEditPopularitySignal(e)) {
      return { total: 0, viewScore: 0, likeScore: 0, ratioScore: 0, adjRatio: 0, ratioLift: 0, hasLikes: false, hasSignal: false };
    }
    const bounds = resolveEditScoringBounds(e);
    const vMin = Number(bounds.viewLogMin);
    const vSpan = Math.max(0.4, Number(bounds.viewLogMax) - vMin);
    const lMin = Number(bounds.likeLogMin);
    const lSpan = Math.max(0.4, Number(bounds.likeLogMax) - lMin);
    const views = Number.isFinite(e?.metrics?.views?.value) ? e.metrics.views.value : (Number.isFinite(Number(e?.viewCount)) && Number(e.viewCount) > 0 ? Number(e.viewCount) : 0);
    const hasLikes = hasMeasuredLikes(e?.metrics?.likes) || (e?.likeCount !== null && e?.likeCount !== undefined && e?.likeCount !== "" && Number.isFinite(Number(e.likeCount)) && Number(e.likeCount) >= 0);
    const likes = hasLikes
      ? (e?.metrics?.likes?.value !== null && e?.metrics?.likes?.value !== undefined && e?.metrics?.likes?.value !== "" && Number.isFinite(Number(e.metrics.likes.value))
        ? Number(e.metrics.likes.value)
        : (e?.likeCount !== null && e?.likeCount !== undefined && e?.likeCount !== "" && Number.isFinite(Number(e.likeCount)) ? Number(e.likeCount) : 0))
      : 0;
    const matureViews = Number.isFinite(e?.metrics?.views?.matureValue) ? e.metrics.views.matureValue : views;
    const matureLikes = hasLikes
      ? (e?.metrics?.likes?.matureValue !== null && e?.metrics?.likes?.matureValue !== undefined && e?.metrics?.likes?.matureValue !== "" && Number.isFinite(Number(e.metrics.likes.matureValue))
        ? Number(e.metrics.likes.matureValue)
        : likes)
      : 0;
    const rec = Number.isFinite(e?.editRecommendationScore) ? e.editRecommendationScore : 0;
    const isWeekly = /하이라이트|핫클립/.test(e.title || "");
    const contextBonus = isWeekly ? -2.2 : (((e.verifiedIntervals?.length || 0) > 0 || (e.topicActivityIds?.length || 0) > 0) ? 0.8 : 0);
    const clamp100 = v => Math.min(100, Math.max(0, v));
    const refViews = Number.isFinite(Number(bounds?.medianViews)) && Number(bounds.medianViews) > 0
      ? Number(bounds.medianViews)
      : Math.round(Math.pow(10, (vMin + Number(bounds.viewLogMax)) / 2));
    const hasCohortStats = Boolean(e?._cohortBounds && Number.isFinite(bounds.medianViews) && Number.isFinite(bounds.medianLikeRate));
    if (hasLikes) {
      const viewScore = matureViews > 0 ? clamp100(((Math.log10(matureViews) - vMin) / vSpan) * 100) : 0;
      const likeScore = matureLikes >= 0 ? clamp100(((Math.log10(matureLikes + 1) - lMin) / lSpan) * 100) : 0;
      const expRate = expectedEditLikeRate(views, bounds);
      const bayesScale = Math.max(25, Math.round(refViews * 0.25));
      const wilsonScale = Math.max(12, Math.round(bayesScale * 0.5));
      // Empirical Bayes shrinkage + Wilson lower-bound confidence blend
      const bayesRatio = views > 0 ? (likes + bayesScale * expRate) / (views + bayesScale) : expRate;
      const wilsonRate = wilsonLowerBound(likes, views + wilsonScale);
      const adjRatio = bayesRatio * 0.65 + wilsonRate * 0.35;
      const ratioLift = expRate > 0 ? (adjRatio / expRate) : 1;
      const liftScore = clamp100(((ratioLift - 0.48) / (1.38 - 0.48)) * 100);
      const rateLo = hasCohortStats ? expRate * 0.45 : 0.0038;
      const rateHi = hasCohortStats ? expRate * 1.55 : 0.0140;
      const rawRateScore = clamp100(((adjRatio - rateLo) / Math.max(0.002, rateHi - rateLo)) * 100);
      const ratioScore = liftScore * 0.72 + rawRateScore * 0.28;
      // Strict priority: 1st Views (55%), 2nd Likes (30%), 3rd Likes-to-Views Ratio (15%) + smooth continuous synergy
      const viralSynergy = !isWeekly && viewScore >= 70 && likeScore >= 60
        ? ((viewScore - 70) / 30) * ((likeScore - 60) / 40) * 24.0
        : 0;
      const convictionSynergy = !isWeekly && viewScore >= 60 && ratioScore >= 82 && likeScore >= 82
        ? ((ratioScore - 82) / 18) * ((likeScore - 82) / 18) * 14.0
        : 0;
      const baseLocalRaw = viewScore * 0.55 + likeScore * 0.30 + ratioScore * 0.15 + contextBonus + viralSynergy + convictionSynergy;
      const peakViews = Math.max(views, matureViews);
      const peakViewScore = peakViews > 0 ? clamp100(((Math.log10(peakViews) - vMin) / vSpan) * 100) : viewScore;
      const isTopViewDominant = !isWeekly && (peakViewScore >= 86 || (Number.isFinite(bounds.p88Views) && bounds.p88Views > 0 && peakViews >= bounds.p88Views));
      const effDomLike = Math.max(likeScore, peakViewScore * 0.65);
      const viewDomFloor = isTopViewDominant ? (peakViewScore * 0.94 + effDomLike * 0.06 + Math.max(0, contextBonus) + 12.0) : 0;
      const localRaw = Math.max(baseLocalRaw, viewDomFloor);
      // Never ignore backend adaptive editRecommendationScore when normalized channel data provides it.
      const effectiveRec = isTopViewDominant ? Math.max(rec, localRaw) : rec;
      const raw = (hasCohortStats && effectiveRec > 0) ? (localRaw * 0.72 + effectiveRec * 0.28) : localRaw;
      const total = Math.round(softCap99(raw) * 10) / 10;
      return { total, viewScore, likeScore, ratioScore, adjRatio, ratioLift, hasLikes: true };
    }
    const viewScore = matureViews > 0 ? clamp100(((Math.log10(matureViews) - vMin) / vSpan) * 100) : 0;
    const raw = (rec > 0 ? viewScore * 0.65 + rec * 0.35 : viewScore) + contextBonus;
    const total = Math.round(softCap99(raw) * 10) / 10;
    return { total, viewScore, likeScore: 0, ratioScore: 0, adjRatio: 0, ratioLift: 0, hasLikes: false };
  }
  function editScoreBreakdown(e) {
    if (!e || isUnplayableDeadVideo(e)) {
      return { total: 0, viewScore: 0, likeScore: 0, ratioScore: 0, adjRatio: 0, ratioLift: 0, hasLikes: false };
    }
    if (Number.isFinite(e._calibratedTotal)) {
      const rb = e._rawBreakdown || {};
      return { ...rb, total: e._calibratedTotal };
    }
    return rawEditScoreBreakdown(e);
  }
  const DEFAULT_SHORT_HIT_WEIGHT = 68;
  const DEFAULT_SHORT_SCORE_CUTOFF = 84;
  function rawShortScoreBreakdown(s) {
    if (!hasShortPopularitySignal(s)) {
      return { total: 0, viewScore: 0, likeScore: 0, ratioScore: 0, adjRatio: 0, ratioLift: 0, hasLikes: false, hasSignal: false };
    }
    const bounds = s?._cohortBounds || lastShortCohortBounds || DEFAULT_SHORT_BOUNDS;
    const vMin = Number(bounds.viewLogMin);
    const vSpan = Math.max(0.4, Number(bounds.viewLogMax) - vMin);
    const lMin = Number(bounds.likeLogMin);
    const lSpan = Math.max(0.4, Number(bounds.likeLogMax) - lMin);
    const views = Number.isFinite(s?.metrics?.views?.value) ? s.metrics.views.value : (Number.isFinite(Number(s?.viewCount)) && Number(s.viewCount) > 0 ? Number(s.viewCount) : 0);
    const hasLikes = hasMeasuredLikes(s?.metrics?.likes) || (s?.likeCount !== null && s?.likeCount !== undefined && s?.likeCount !== "" && Number.isFinite(Number(s.likeCount)) && Number(s.likeCount) >= 0);
    const likes = hasLikes
      ? (s?.metrics?.likes?.value !== null && s?.metrics?.likes?.value !== undefined && s?.metrics?.likes?.value !== "" && Number.isFinite(Number(s.metrics.likes.value))
        ? Number(s.metrics.likes.value)
        : (s?.likeCount !== null && s?.likeCount !== undefined && s?.likeCount !== "" && Number.isFinite(Number(s.likeCount)) ? Number(s.likeCount) : 0))
      : 0;
    const matureViews = Number.isFinite(s?.metrics?.views?.matureValue) ? s.metrics.views.matureValue : views;
    const matureLikes = hasLikes
      ? (s?.metrics?.likes?.matureValue !== null && s?.metrics?.likes?.matureValue !== undefined && s?.metrics?.likes?.matureValue !== "" && Number.isFinite(Number(s.metrics.likes.matureValue))
        ? Number(s.metrics.likes.matureValue)
        : likes)
      : 0;
    const rec = Number.isFinite(s?.shortRecommendationScore) ? s.shortRecommendationScore : (Number.isFinite(s?.editRecommendationScore) ? s.editRecommendationScore : 0);
    const clamp100 = v => Math.min(100, Math.max(0, v));
    const refViews = Number.isFinite(Number(bounds?.medianViews)) && Number(bounds.medianViews) > 0
      ? Number(bounds.medianViews)
      : Math.round(Math.pow(10, (vMin + Number(bounds.viewLogMax)) / 2));
    const hasCohortStats = Boolean(s?._cohortBounds && Number.isFinite(bounds.medianViews) && Number.isFinite(bounds.medianLikeRate));
    if (hasLikes) {
      const viewScore = matureViews > 0 ? clamp100(((Math.log10(matureViews) - vMin) / vSpan) * 100) : 0;
      const likeScore = matureLikes >= 0 ? clamp100(((Math.log10(matureLikes + 1) - lMin) / lSpan) * 100) : 0;
      const expRate = hasCohortStats ? Math.min(bounds.medianLikeRate * 1.4, Math.max(bounds.medianLikeRate * 0.6, bounds.medianLikeRate)) : 0.026;
      const bayesScale = Math.max(25, Math.round(refViews * 0.25));
      const wilsonScale = Math.max(12, Math.round(bayesScale * 0.5));
      const bayesRatio = views > 0 ? (likes + bayesScale * expRate) / (views + bayesScale) : expRate;
      const wilsonRate = wilsonLowerBound(likes, views + wilsonScale);
      const adjRatio = bayesRatio * 0.65 + wilsonRate * 0.35;
      const ratioLift = expRate > 0 ? (adjRatio / expRate) : 1;
      const liftScore = clamp100(((ratioLift - 0.50) / (1.45 - 0.50)) * 100);
      const rateLo = hasCohortStats ? expRate * 0.42 : 0.010;
      const rateHi = hasCohortStats ? expRate * 1.55 : 0.040;
      const rawRateScore = clamp100(((adjRatio - rateLo) / Math.max(0.004, rateHi - rateLo)) * 100);
      const ratioScore = liftScore * 0.70 + rawRateScore * 0.30;
      const viralSynergy = viewScore >= 72 && likeScore >= 62
        ? ((viewScore - 72) / 28) * ((likeScore - 62) / 38) * 20.0
        : 0;
      const localRaw = viewScore * 0.55 + likeScore * 0.30 + ratioScore * 0.15 + viralSynergy;
      const raw = (hasCohortStats && rec > 0) ? (localRaw * 0.72 + rec * 0.28) : localRaw;
      const total = Math.round(softCap99(raw) * 10) / 10;
      return { total, viewScore, likeScore, ratioScore, adjRatio, ratioLift, hasLikes: true };
    }
    const viewScore = matureViews > 0 ? clamp100(((Math.log10(matureViews) - vMin) / vSpan) * 100) : 0;
    const viewSpike = viewScore >= 75 ? ((viewScore - 75) / 25) * 14.0 : 0;
    const raw = (rec > 0 ? viewScore * 0.68 + rec * 0.32 : viewScore) + viewSpike;
    const total = Math.round(softCap99(raw) * 10) / 10;
    return { total, viewScore, likeScore: 0, ratioScore: 0, adjRatio: 0, ratioLift: 0, hasLikes: false };
  }
  function shortScoreBreakdown(s) {
    if (!s || isUnplayableDeadVideo(s)) {
      return { total: 0, viewScore: 0, likeScore: 0, ratioScore: 0, adjRatio: 0, ratioLift: 0, hasLikes: false };
    }
    if (Number.isFinite(s._calibratedTotal)) {
      const rb = s._rawBreakdown || {};
      return { ...rb, total: s._calibratedTotal };
    }
    return rawShortScoreBreakdown(s);
  }
  function shortKeyWeight(s) {
    return shortScoreBreakdown(s).total;
  }
  function shortHitTier(s, minHitWeight = null) {
    if (!s || isUnplayableDeadVideo(s)) return "";
    const bd = shortScoreBreakdown(s);
    const defaultHit = Number.isFinite(s?._hitAnchor) ? s._hitAnchor : DEFAULT_SHORT_HIT_WEIGHT;
    const baseMega = Number.isFinite(s?._megaAnchor) ? s._megaAnchor : DEFAULT_SHORT_SCORE_CUTOFF;
    const baseHit = (minHitWeight === null || minHitWeight === undefined)
      ? defaultHit
      : Math.min(95, Math.max(20, normalizeKeyWeight(minHitWeight, DEFAULT_EDIT_HIT_WEIGHT) + (defaultHit - DEFAULT_EDIT_HIT_WEIGHT)));
    const delta = baseHit - defaultHit;
    const megaCut = delta >= 0
      ? Math.max(baseHit + 3.5, baseMega + delta * 0.35)
      : Math.max(68.0, baseMega + delta * 0.22);
    if (bd.total >= megaCut) return "mega";
    if (bd.total >= baseHit) return "hit";
    return "";
  }
  function editKeyWeight(e) {
    return editScoreBreakdown(e).total;
  }
  const DEFAULT_EDIT_HIT_WEIGHT = 60;
  function editHitTier(e, minHitWeight = null) {
    if (!e || isUnplayableDeadVideo(e)) return "";
    const bd = editScoreBreakdown(e);
    const defaultHit = Number.isFinite(e?._hitAnchor) ? e._hitAnchor : DEFAULT_EDIT_HIT_WEIGHT;
    const baseMega = Number.isFinite(e?._megaAnchor) ? e._megaAnchor : 78.0;
    const w = minHitWeight === null || minHitWeight === undefined
      ? defaultHit
      : normalizeKeyWeight(minHitWeight, defaultHit);
    const isWeekly = /하이라이트|핫클립/.test(e.title || "");
    const delta = w - defaultHit;
    const megaCut = delta >= 0
      ? Math.max(w + 3.5, baseMega + delta * 0.42)
      : Math.max(66.0, baseMega + delta * 0.20);
    if (!isWeekly && bd.total >= megaCut) return "mega";
    if (bd.total >= w) return "hit";
    return "";
  }
  function isSurfacedKeyEdit(e, totalCorpusCount = 0, minWeight = null, isCustom = null) {
    if (!e || isUnplayableDeadVideo(e) || isStandaloneVideo(e)) return false;
    const w = minWeight === null || minWeight === undefined ? DEFAULT_EDIT_SCORE_CUTOFF : normalizeScoreCutoff(minWeight, DEFAULT_EDIT_SCORE_CUTOFF);
    if (w <= 0) return true;
    if (!hasEditPopularitySignal(e)) return false;
    return editKeyWeight(e) >= w;
  }
  function isSurfacedKeyShort(s, totalCorpusCount = 0, minWeight = null, isCustom = null) {
    if (!s || isUnplayableDeadVideo(s) || isStandaloneVideo(s)) return false;
    const defCut = shortScoreThreshold(DEFAULT_EDIT_KEY_WEIGHT);
    const w = minWeight === null || minWeight === undefined ? defCut : normalizeScoreCutoff(minWeight, defCut);
    if (w <= 0) return true;
    if (!hasShortPopularitySignal(s)) return false;
    return shortKeyWeight(s) >= w;
  }
  function filterScopedEdits(allEdits, model, state, win, options = {}) {
    if (state && model?.recommendationCapabilities) state._recCaps = model.recommendationCapabilities;
    const unifiedReplayOnly = Boolean(options.unifiedReplayOnly);
    const isShortCohort = Boolean(options.isShortCohort);
    const trackBasis = state?.library
      ? ((isShortCohort ? model?.recommendationCapabilities?.shorts : model?.recommendationCapabilities?.edits) || "none")
      : "popularity";
    let weight = effectiveEditWeight(state, win?.viewport?.days);
    const threshold = isShortCohort ? shortScoreThreshold : editScoreThreshold;
    const customEdit = hasCustomEditWeight(state);
    const allowDeadArchive = isEffectiveAllRecords(state, model) || Boolean((state?.search || "").trim());
    const hasFilter = Boolean(state.category || state.event || state.monthScope || state.sceneOnly || state.videoKind || unifiedReplayOnly || state.playableOnly || (state.search || "").trim());
    const activeEvent = state.event ? model.eventMap.get(state.event) : null;
    const domainStartDate = model?.domain?.startDate || (Number.isFinite(model?.domain?.start) ? D.iso(model.domain.start) : "");
    const strictInPeriod = allEdits.filter(e =>
      editInPeriod(e, win.period.startDate, win.period.endDate, activeEvent, domainStartDate)
      && (allowDeadArchive || !isUnplayableDeadVideo(e) || Boolean(state?.focusedVideo && e.videoId === state.focusedVideo))
    );
    const allowUploadFallback = strictInPeriod.length === 0 && !activeEvent && !state?.monthScope && win.viewport.days <= 45;
    const inPeriod = allowUploadFallback
      ? allEdits.filter(e =>
          Boolean(e.publishedDate && e.publishedDate >= win.period.startDate && e.publishedDate <= win.period.endDate)
          && (allowDeadArchive || !isUnplayableDeadVideo(e) || Boolean(state?.focusedVideo && e.videoId === state.focusedVideo))
        )
      : strictInPeriod;
    const periodOutsideFilter = allEdits.length - inPeriod.length;
    const scopedAll = hasFilter
      ? inPeriod.filter(e => editMatchesScope(e, model, state, options))
      : inPeriod;
    const matches = isShortCohort ? isSurfacedKeyShort : isSurfacedKeyEdit;
    const atWeight = w => {
      const cutoff = threshold(w);
      return e => matches(e, allEdits.length, cutoff, customEdit);
    };
    const useAllEdits = useAllEditsInScope(state, model);
    let eligible = atWeight(weight);
    if (state.library && !customEdit && !hasFilter && trackBasis === "popularity" && !useAllEdits && scopedAll.length > 0 && !scopedAll.some(eligible)) {
      const relaxedW = populatedWeight(weight, w => w >= 45 && scopedAll.some(atWeight(w)));
      const relaxedCount = relaxedW >= 45 ? scopedAll.filter(atWeight(relaxedW)).length : 0;
      if (relaxedW >= 45 && relaxedCount > 0 && relaxedCount < scopedAll.length) {
        weight = relaxedW;
        eligible = atWeight(weight);
      }
    }
    const rawKeys = scopedAll.filter(e => eligible(e) || Boolean(state?.focusedVideo && e.videoId === state.focusedVideo));
    let scopedKeys;
    if (useAllEdits) {
      scopedKeys = scopedAll;
    } else if (state.library && trackBasis === "content") {
      scopedKeys = scopedAll.filter(e => isContentCuratedEdit(e) || Boolean(state?.focusedVideo && e.videoId === state.focusedVideo));
    } else if (state.library && trackBasis === "none") {
      scopedKeys = model?.recommendationCapabilities?.overall === "none"
        ? scopedAll
        : scopedAll.filter(e => Boolean(state?.focusedVideo && e.videoId === state.focusedVideo));
    } else {
      scopedKeys = rawKeys;
    }
    const scopedLinked = scopedAll.filter(e => (e.verifiedIntervals?.length || 0) > 0 || (e.relatedBroadcasts?.length || 0) > 0 || (e.sourceReplays?.length || 0) > 0);
    return { allItems: allEdits, inPeriod, periodOutsideFilter, scopedAll, scopedKeys, scopedLinked, hasFilter, weight, trackBasis };
  }
  function categoryFacetCounts(data, model, allEdits, win, state, options = {}) {
    const result = new Map();
    const isPartial = win.viewport.days < model.domain.days - 1;
    const annualWin = { period: periodForViewport(model.domain, model.domain), viewport: { ...model.domain, days: model.domain.days } };
    const winPeriodSet = win.candidates || [];
    const baseScope = { ...state, category: "", monthScope: "", search: "" };
    const isShortMode = state.videoKind === "youtube_short";
    const includeReplays = !options.unifiedReplayOnly && state.videoKind !== "youtube_edit" && !isShortMode;
    const includeEdits = !options.unifiedReplayOnly && (!state.videoKind || state.videoKind === "youtube_edit" || isShortMode);
    const facetEditOptions = isShortMode ? { ...options, targetVideoKind: "youtube_short" } : options;
    const winBaseReplays = includeReplays
      ? winPeriodSet.filter(b => (!state.event || (b.eventIds || []).includes(state.event)) && broadcastHasVideoKind(b, state.videoKind) && (!state.playableOnly || broadcastIsPlayable(b)))
      : [];
    const activeEvt = baseScope.event ? model.eventMap.get(baseScope.event) : null;
    const domainStartDate = model?.domain?.startDate || (Number.isFinite(model?.domain?.start) ? D.iso(model.domain.start) : "");
    const winBaseEdits = includeEdits
      ? allEdits.filter(e => editInPeriod(e, win.period.startDate, win.period.endDate, activeEvt, domainStartDate) && editMatchesScope(e, model, baseScope, facetEditOptions))
      : [];
    const annBaseReplays = (isPartial && includeReplays)
      ? model.catalog.filter(b => (!state.event || (b.eventIds || []).includes(state.event)) && broadcastHasVideoKind(b, state.videoKind) && (!state.playableOnly || broadcastIsPlayable(b)))
      : [];
    const annBaseEdits = (isPartial && includeEdits)
      ? allEdits.filter(e => editInPeriod(e, annualWin.period.startDate, annualWin.period.endDate, activeEvt, domainStartDate) && editMatchesScope(e, model, baseScope, facetEditOptions))
      : [];
    for (const cat of model.categories) {
      const winReplays = winBaseReplays.filter(b => hasCategory(b, cat)).length;
      const winEdits = winBaseEdits.filter(e => editMatchesCategory(e, model, cat)).length;
      const windowCount = winReplays + winEdits;
      let annualCount = windowCount;
      if (isPartial) {
        const annReplays = annBaseReplays.filter(b => hasCategory(b, cat)).length;
        const annEdits = annBaseEdits.filter(e => editMatchesCategory(e, model, cat)).length;
        annualCount = annReplays + annEdits;
      }
      result.set(cat, { windowCount, annualCount, isPartial });
    }
    return result;
  }
  function emptyRecoveryOptions(data, model, allEdits, win, state, options = {}) {
    const unifiedReplayOnly = Boolean(options.unifiedReplayOnly);
    const isShortMode = state.videoKind === "youtube_short";
    const isYoutubeOnlyMode = state.videoKind === "youtube_edit" || isShortMode;
    const recoveryEditOpts = isShortMode ? { ...options, targetVideoKind: "youtube_short", isShortCohort: true } : options;
    const out = { annualCount: 0, canExpandAnnual: false, otherKindCount: 0, otherKind: "" };
    const isPartial = win.viewport.days < model.domain.days - 1 || Boolean(state.monthScope);
    if (isPartial) {
      const annWin = windowFor(model, { ...state, viewStart: model.domain.start, viewEnd: model.domain.endExclusive, monthScope: "", allRecords: true });
      const annRows = unifiedReplayOnly || !isYoutubeOnlyMode
        ? visible(annWin.keys, { ...state, viewStart: model.domain.start, viewEnd: model.domain.endExclusive, monthScope: "", allRecords: true }, data, model.eventMap)
        : [];
      const annEdits = filterScopedEdits(allEdits, model, { ...state, monthScope: "" }, annWin, recoveryEditOpts).scopedAll;
      const annCount = (isYoutubeOnlyMode ? 0 : annRows.length) + annEdits.length;
      if (annCount > 0) {
        out.canExpandAnnual = true;
        out.annualCount = annCount;
      }
    }
    if (isYoutubeOnlyMode) {
      const replayRows = visible(win.candidates, { ...state, videoKind: "", allRecords: true }, data, model.eventMap);
      if (replayRows.length > 0) {
        out.otherKind = "replay";
        out.otherKindCount = replayRows.length;
      } else if (out.canExpandAnnual === false) {
        const annReplayRows = visible(model.catalog, { ...state, videoKind: "", monthScope: "", allRecords: true }, data, model.eventMap);
        if (annReplayRows.length > 0) {
          out.otherKind = "replay_annual";
          out.otherKindCount = annReplayRows.length;
        }
      }
    } else if (unifiedReplayOnly || state.videoKind === "chzzk_vod" || state.videoKind === "youtube_full_replay") {
      const editMatches = filterScopedEdits(allEdits, model, { ...state, videoKind: "youtube_edit" }, win, { unifiedReplayOnly: false }).scopedAll;
      if (editMatches.length > 0) {
        out.otherKind = "youtube_edit";
        out.otherKindCount = editMatches.length;
      }
    }
    return out;
  }
  function normalize(data) {
    let cachedScoreAudit = null;
    let cachedDiscovery = null;
    const getScoreAudit = () => (cachedScoreAudit || (cachedScoreAudit = S.evaluate(data)));
    const getDiscovery = () => (cachedDiscovery || (cachedDiscovery = S.discover(data)));
    const domain = domainFor(data);
    const events = data.events.map(e => ({ ...e, ranges: D.eventRanges(e) }));
    const eventMap = new Map(events.map(e => [e.id, e]));
    const sourceIds = new Set(data.sources?.map(s => s.id));
    const _vodChannelId = String(data?.channel?.youtubeVodChannelId || data?.channelPack?.streamer?.youtubeVodChannelId || "").trim();
    const _mainChannelId = String(data?.channel?.youtubeChannelId || data?.channelPack?.streamer?.youtubeChannelId || "").trim();
    const broadcasts = data.broadcasts.map(b => {
      const snapshotScore = Number.isFinite(b.scoreSnapshot?.value) && b.scoreSnapshot.value >= 0 && b.scoreSnapshot.value <= 100
        ? {
            value: b.scoreSnapshot.value,
            cohortSize: b.scoreSnapshot.cohortSize || 0,
            comparisonGroup: b.scoreSnapshot.comparisonGroup || "",
            ...(Number.isFinite(b.scoreSnapshot.tier1MomentScore) ? { tier1MomentScore: b.scoreSnapshot.tier1MomentScore } : {}),
            ...(b.scoreSnapshot.formulaVersion ? { formulaVersion: b.scoreSnapshot.formulaVersion } : {}),
            ...(b.scoreSnapshot.components ? { components: b.scoreSnapshot.components } : {})
          }
        : null;
      const item = { ...b, _vodChannelId, _mainChannelId, time: D.broadcastDay(b), _domainEndMs: domain.endExclusive - D.DAY, eventIds: b.eventIds || [],
        editEvidence: editEvidence(b, sourceIds),
        featuredOrder:(data.featuredIds||[]).indexOf(b.id),
        activityLabel: eventMap.get(b.eventIds?.[0])?.title.split(" · ")[0] || "방송" };
      Object.defineProperties(item, {
        responseScore: {
          enumerable: true,
          configurable: true,
          get() { return snapshotScore || getScoreAudit().results.get(b.id) || null; }
        },
        discoveryScore: {
          enumerable: true,
          configurable: true,
          get() { return getDiscovery().results.get(b.id) || null; }
        },
        isResponseCandidate: {
          enumerable: true,
          configurable: true,
          get() { return getDiscovery().results.get(b.id)?.nominated === true; }
        }
      });
      return item;
    }).sort((a, b) => a.time - b.time || (a.startedAt || "").localeCompare(b.startedAt || "") || a.id.localeCompare(b.id));
    const resolvedPack = activePack(null, data);
    lastActivePack = resolvedPack;
    const explicitEditBounds = (
      resolvedPack.streamer?.editScoringBounds &&
      Number.isFinite(Number(resolvedPack.streamer.editScoringBounds.viewLogMin)) &&
      Number.isFinite(Number(resolvedPack.streamer.editScoringBounds.viewLogMax)) &&
      Number.isFinite(Number(resolvedPack.streamer.editScoringBounds.likeLogMin)) &&
      Number.isFinite(Number(resolvedPack.streamer.editScoringBounds.likeLogMax))
    ) ? resolvedPack.streamer.editScoringBounds : null;
    const computedEditBounds = computeVideoCohortBounds(
      (data.editCandidates || []).filter(e => e?.videoKind !== "youtube_short" && !e?.isShort),
      DEFAULT_LONG_EDIT_BOUNDS,
      { minQ: 0.20, maxQ: 0.96 }
    );
    const editCohortBounds = explicitEditBounds ? { ...computedEditBounds, ...explicitEditBounds } : computedEditBounds;
    const shortCohortBounds = computeVideoCohortBounds(
      data.shortCandidates || [],
      DEFAULT_SHORT_BOUNDS,
      { minQ: 0.25, maxQ: 0.98 }
    );
    lastEditCohortBounds = editCohortBounds;
    lastShortCohortBounds = shortCohortBounds;
    const activeChannelId = resolvedPack.streamer?.channelId || "";
    const applyPackDerivation = data.mode !== "fixture" && (!activeChannelId || broadcasts.some(b => b.channelId === activeChannelId));
    const suppressedSet = new Set(resolvedPack.taxonomy?.suppressedMicroCollabIds || []);
    const varietyCollabCatSet = new Set(resolvedPack.taxonomy?.varietyGameCollabCats || []);
    if (data.mode !== "fixture") {
      // Client defense-in-depth: prune guarded story-activity memberships that contradict the broadcast itself
      // (e.g., same-day sibling leaks from older cached/rolled-back /api/period payloads).
      const storyRules = resolvedPack.taxonomy?.storyActivityRules && typeof resolvedPack.taxonomy.storyActivityRules === "object"
        ? resolvedPack.taxonomy.storyActivityRules : {};
      const guardedStoryIds = Object.keys(storyRules);
      if (guardedStoryIds.length) {
        const broadcastById = new Map(broadcasts.map(b => [b.id, b]));
        for (const b of broadcasts) {
          if (!Array.isArray(b.eventIds) || !b.eventIds.length) continue;
          const filtered = b.eventIds.filter(eid => !storyRules[eid] || storyRuleMatchesBroadcast(b, eid, storyRules[eid], resolvedPack));
          if (filtered.length !== b.eventIds.length) b.eventIds = filtered;
        }
        for (const ev of events) {
          if (!storyRules[ev.id]) continue;
          if (Array.isArray(ev.members)) {
            ev.members = ev.members.filter(m => {
              const bid = typeof m === "string" ? m : (m?.broadcastId || m?.id || "");
              const b = bid ? broadcastById.get(bid) : null;
              return !b || (Array.isArray(b.eventIds) && b.eventIds.includes(ev.id));
            });
          }
          if (Array.isArray(ev.broadcastIds)) {
            ev.broadcastIds = ev.broadcastIds.filter(bid => {
              const b = broadcastById.get(bid);
              return !b || (Array.isArray(b.eventIds) && b.eventIds.includes(ev.id));
            });
          }
        }
      }
      // Template-universal client defense-in-depth (handles rolled-back /api/period or static snapshots):
      // 1) Prune text-inferred categories that appear ONLY inside a deferred-wait phrase
      //    when neither contentChanges nor non-shared replays/edits corroborate them.
      // 2) Mirror Guard C when a 0-change broadcast has a 1:1 duration-aligned full replay
      //    with structured '+' / '/' clauses that never mention the uncorroborated category.
      // 3) Deduplicate same-day sibling edit leaks (proper-subset ownCategories or disjoint same_day_shared).
      const { byAlias } = packCategoryAliasMaps();
      const canonCat = c => CANONICAL_BY_ALIAS_KEY.get(canonicalCategoryKey(c)) || byAlias.get(canonicalCategoryKey(c)) || String(c || "").trim();
      const textHasCatAlias = (txt, cat) => {
        const lowerTxt = String(txt || "").toLocaleLowerCase("ko-KR");
        const normTxt = categoryKey(txt);
        if (!normTxt) return false;
        return categoryAliasesFor(cat).some(a => {
          const al = String(a || "").trim();
          if (!al) return false;
          if (IS_SHORT_ASCII_ALIAS_RE.test(al)) {
            return buildAsciiWordAliasRegex(al).test(lowerTxt);
          }
          if (al.length <= 2) {
            const esc = al.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return new RegExp(`(?:^|[^가-힣a-z0-9])${esc}(?:$|[^가-힣a-z0-9]|은|는|이|가|을|를|도|만|내전|솔랭|듀오|입중계|관전|대회)`, "i").test(lowerTxt);
          }
          const ak = categoryKey(al);
          return ak.length >= 2 && normTxt.includes(ak);
        });
      };
      const byDayMap = new Map();
      for (const b of broadcasts) {
        if (Array.isArray(b.categories) && b.categories.length) {
          const titleCorpus = [b.title, b.displayTitle, b.links?.vod?.title].filter(Boolean).join(" | ");
          const hasChanges = Array.isArray(b.contentChanges) && b.contentChanges.length > 0;
          const changeCatSet = new Set((b.contentChanges || []).map(ch => canonCat(ch?.category)).filter(Boolean));
          const alignedReplays = (b.links?.youtubeReplays || []).filter(r =>
            r && r.matchStatus !== "held"
            && r.relationScope !== "same_day_shared"
            && r.relationScope !== "combined_day_broadcast"
          );
          const replayText = alignedReplays.map(r => r.title || "").join(" | ");
          const editCats = new Set((b.links?.edits || []).flatMap(e => e?.ownCategories || e?.categories || []).map(canonCat).filter(Boolean));
          const hasStructuredReplayMismatch = !hasChanges && alignedReplays.some(r => {
            const rt = String(r.title || "");
            return Boolean(rt && (/\s\+\s/.test(rt) || (rt.match(/\s\/\s/g) || []).length >= 1));
          });
          const nextCats = b.categories.filter(rawC => {
            const cc = canonCat(rawC);
            if (!cc || cc === "talk") return true;
            if (changeCatSet.has(cc)) return true;
            if (editCats.has(cc)) return true;
            if (alignedReplays.some(r => textHasCatAlias(r.title || "", cc))) return true;
            if (isAliasOnlyInDeferredWaitContext(titleCorpus, categoryAliasesFor(cc))) return false;
            if (hasStructuredReplayMismatch && !textHasCatAlias(titleCorpus, cc) && !textHasCatAlias(replayText, cc)) return false;
            return true;
          });
          if (nextCats.length !== b.categories.length) {
            const keepSet = new Set(nextCats.map(canonCat));
            b.categories = nextCats.length ? nextCats : ["talk"];
            if (Array.isArray(b.contentSegments)) {
              b.contentSegments = b.contentSegments.filter(seg => !seg?.category || seg.category === "talk" || keepSet.has(canonCat(seg.category)));
            }
          }
        }
        if (b.broadcastDate) {
          if (!byDayMap.has(b.broadcastDate)) byDayMap.set(b.broadcastDate, []);
          byDayMap.get(b.broadcastDate).push(b);
        }
      }
      const ecById = new Map((data.editCandidates || []).map(ec => [ec.videoId, ec]));
      for (const sibs of byDayMap.values()) {
        if (sibs.length < 2) continue;
        const editOwners = new Map();
        for (const b of sibs) {
          for (const ed of (b.links?.edits || [])) {
            if (!ed?.videoId) continue;
            if (!editOwners.has(ed.videoId)) editOwners.set(ed.videoId, []);
            editOwners.get(ed.videoId).push({ b, ed });
          }
        }
        for (const [vidId, hits] of editOwners.entries()) {
          if (hits.length < 2) continue;
          if (hits.every(h => Array.isArray(h.ed.verifiedIntervals) && h.ed.verifiedIntervals.length > 0)) continue;
          const ec = ecById.get(vidId);
          const rawOwn = (ec?.ownCategories?.length ? ec.ownCategories : (hits[0].ed.ownCategories || []));
          const ownNonTalk = [...new Set(rawOwn.map(canonCat).filter(c => c && c !== "talk" && c !== "종합 게임"))];
          if (ownNonTalk.length > 0) {
            const matching = hits.filter(h => ownNonTalk.some(c => (h.b.categories || []).map(canonCat).includes(c)));
            if (matching.length > 0 && matching.length < hits.length) {
              const dropIds = new Set(hits.filter(h => !matching.includes(h)).map(h => h.b.id));
              for (const b of sibs) {
                if (dropIds.has(b.id) && Array.isArray(b.links?.edits)) {
                  b.links.edits = b.links.edits.filter(ed => ed.videoId !== vidId);
                }
              }
              if (ec && Array.isArray(ec.relatedBroadcasts)) {
                ec.relatedBroadcasts = ec.relatedBroadcasts.filter(rb => !dropIds.has(rb.broadcastId));
              }
            }
          } else if (hits.every(h => h.ed.relationScope === "same_day_shared")) {
            const catSets = hits.map(h => new Set((h.b.categories || []).map(canonCat).filter(c => c && c !== "talk")));
            const hasDisjointPair = catSets.some((sA, i) => sA.size > 0 && catSets.some((sB, j) => j > i && sB.size > 0 && ![...sA].some(c => sB.has(c))));
            if (hasDisjointPair) {
              const dropIds = new Set(hits.map(h => h.b.id));
              for (const b of sibs) {
                if (dropIds.has(b.id) && Array.isArray(b.links?.edits)) {
                  b.links.edits = b.links.edits.filter(ed => ed.videoId !== vidId);
                }
              }
              if (ec && Array.isArray(ec.relatedBroadcasts)) {
                ec.relatedBroadcasts = ec.relatedBroadcasts.filter(rb => !dropIds.has(rb.broadcastId));
              }
            }
          }
        }
      }
    }
    if (applyPackDerivation) {
      const specialRules = resolvedPack.curation?.specialBroadcastEventRules || {};
      const addEventDates = (evId, newDates) => {
        const ev = eventMap.get(evId);
        if (!ev) return;
        const nextDates = [...new Set([...(ev.dates || []), ...newDates.filter(Boolean)])].sort();
        ev.dates = nextDates;
        ev.confirmedRanges = nextDates.map(d => ({ startDate: d, endDate: d }));
        ev.ranges = D.eventRanges(ev);
      };
      const removeByVod = specialRules.removeEventIdsByVod || {};
      const addByVod = specialRules.addEventIdsByVod || {};
      for (const b of broadcasts) {
        const rmList = removeByVod[b.originalVodId];
        if (Array.isArray(rmList) && rmList.length) {
          b.eventIds = (b.eventIds || []).filter(eid => !rmList.includes(eid));
        }
        const addList = addByVod[b.originalVodId];
        if (Array.isArray(addList) && addList.length) {
          for (const eid of addList) {
            if (eventMap.has(eid) && !(b.eventIds || []).includes(eid)) {
              b.eventIds = [...(b.eventIds || []), eid];
            }
          }
        }
      }
      for (const [evId, extraDates] of Object.entries(specialRules.extraEventDates || {})) {
        if (Array.isArray(extraDates)) addEventDates(evId, extraDates);
      }
      for (const supId of suppressedSet) {
        const supEv = eventMap.get(supId);
        if (supEv) supEv.isSuppressedMicroCollab = true;
      }
      const ignoreTitleVodSet = new Set(specialRules.forceIgnoreTitleVodIds || []);
      const deriveSpecs = resolvedPack.taxonomy?.derivedCollabSpecs || [];
      for (const spec of deriveSpecs) {
        if (!spec?.id || eventMap.has(spec.id)) continue;
        const exclEv = new Set(spec.excludeEventIds || []);
        const inclEv = new Set(spec.includeEventIds || []);
        const forceVod = new Set(spec.forceVodIds || []);
        const exclVod = new Set(spec.excludeVodIds || []);
        const titleRe = compileSafeRe(spec.titlePattern);
        const exclTitleRe = compileSafeRe(spec.excludeTitlePattern);
        const catTextRules = (spec.categoryTextRules || []).map(r => ({ category: r.category, re: compileSafeRe(r.pattern) }));
        const matchedBroadcasts = [];
        for (const b of broadcasts) {
          const evIds = Array.isArray(b.eventIds) ? b.eventIds : [];
          const cleanReplayTitles = (b.links?.youtubeReplays || [])
            .filter(r => r && r.matchStatus !== "held" && r.relationScope !== "same_day_shared")
            .map(r => r.title || "");
          const hay = [
            ignoreTitleVodSet.has(b.originalVodId) ? "" : b.title,
            b.displayTitle,
            b.links?.vod?.title,
            ...(b.contentChanges || []).filter(c => !c?.isLeftoverSnapshot).map(c => c.title || ""),
            ...cleanReplayTitles
          ].filter(Boolean).join(" | ");
          let matched = false;
          if (evIds.some(id => inclEv.has(id))) matched = true;
          else if (exclVod.has(b.originalVodId)) matched = false;
          else if (evIds.some(id => exclEv.has(id))) matched = false;
          else if ((spec.excludeEventUnlessTitle || []).some(rule => evIds.includes(rule.eventId) && !compileSafeRe(rule.pattern)?.test(hay))) matched = false;
          else if (forceVod.has(b.originalVodId)) matched = true;
          else if (exclTitleRe && exclTitleRe.test(hay)) matched = false;
          else if (Array.isArray(spec.requireAnyCategories) && spec.requireAnyCategories.length) {
            const hasReq = spec.requireAnyCategories.some(c => hasCategory(b, c));
            matched = hasReq && Boolean(titleRe && titleRe.test(hay));
          } else {
            const cats = Array.isArray(b.categories) ? b.categories : [];
            if (spec.useVarietyCollabCats && cats.some(c => varietyCollabCatSet.has(c) && !(c === "더 게임 오브 라이프 포 닌텐도 스위치" && /혼자|솔플/.test(hay)))) matched = true;
            else if (Array.isArray(spec.includeAnyCategories) && spec.includeAnyCategories.some(c => hasCategory(b, c))) matched = true;
            else if (catTextRules.some(r => hasCategory(b, r.category) && r.re?.test(hay))) matched = true;
            else if (titleRe && titleRe.test(hay)) matched = true;
          }
          if (matched) {
            matchedBroadcasts.push(b);
            if (!evIds.includes(spec.id)) b.eventIds = [...evIds, spec.id];
          }
        }
        const minRequired = spec.minBroadcasts ?? 2;
        if (matchedBroadcasts.length >= minRequired) {
          const dates = [...new Set(matchedBroadcasts.map(b => b.broadcastDate || D.iso(b.time)).filter(Boolean))].sort();
          const rawEv = {
            id: spec.id,
            title: spec.title,
            activityType: "collab",
            isDerivedCollab: true,
            aliases: spec.aliases || [],
            dates,
            confirmedRanges: dates.map(d => ({ startDate: d, endDate: d }))
          };
          const evObj = { ...rawEv, ranges: D.eventRanges(rawEv) };
          events.push(evObj);
          eventMap.set(spec.id, evObj);
        } else {
          for (const b of matchedBroadcasts) {
            b.eventIds = (b.eventIds || []).filter(eid => eid !== spec.id);
          }
        }
      }
      for (const b of broadcasts) {
        const primaryEvId = (b.eventIds || []).find(eid => !suppressedSet.has(eid)) || b.eventIds?.[0];
        b.activityLabel = eventMap.get(primaryEvId)?.title.split(" · ")[0] || "방송";
      }
    }
    const catalog = broadcasts.filter(b => b.time >= domain.start && b.time < domain.endExclusive);
    const isPlayableOrReplay = b => (b.links?.vod?.matchStatus === "verified" && b.links?.vod?.playbackStatus !== "restricted")
      || (b.links?.youtubeReplays || []).some(r => r.matchStatus !== "held");
    const playableCatalog = catalog.filter(b => isPlayableOrReplay(b) && broadcastPureViews(b) > 0);
    let leftIdx = 0, rightIdx = 0;
    for (let i = 0; i < playableCatalog.length; i++) {
      const cur = playableCatalog[i];
      while (leftIdx < playableCatalog.length && cur.time - playableCatalog[leftIdx].time > 24 * D.DAY) leftIdx++;
      while (rightIdx < playableCatalog.length && playableCatalog[rightIdx].time - cur.time <= 24 * D.DAY) rightIdx++;
      const winLen = rightIdx - leftIdx;
      if (winLen >= 6) {
        const pv = broadcastPureViews(cur);
        let le = 0;
        for (let j = leftIdx; j < rightIdx; j++) {
          if (broadcastPureViews(playableCatalog[j]) <= pv) le++;
        }
        cur._eraVodPct = Math.round((le / winLen) * 1000) / 10;
      }
    }
    const landmarkVods = new Set((resolvedPack?.curation?.timelineLandmarkVodIds || []).map(v => String(v || "").trim()).filter(Boolean));
    for (const b of broadcasts) {
      const vodId = String(b.originalVodId || (String(b.id || "").startsWith("chzzk:") ? String(b.id).slice(6) : "")).trim();
      if (vodId && landmarkVods.has(vodId)) b.isLandmark = true;
      if (resolveWatchpartyFlag(b, resolvedPack, eventMap)) b.isWatchparty = true;
    }
    const linkedShortsByBroadcastId = new Map();
    for (const s of data.shortCandidates || []) {
      if (!s || isStandaloneVideo(s) || s.matchStatus === "held" || s.playbackStatus === "withdrawn" || isUnplayableDeadVideo(s)) continue;
      const relIds = new Set();
      for (const rb of s.relatedBroadcasts || []) {
        if (rb?.broadcastId) relIds.add(rb.broadcastId);
      }
      if (s.broadcastId) relIds.add(s.broadcastId);
      for (const bid of relIds) {
        if (!linkedShortsByBroadcastId.has(bid)) linkedShortsByBroadcastId.set(bid, []);
        linkedShortsByBroadcastId.get(bid).push(s);
      }
    }
    for (const b of broadcasts) {
      const linkedShorts = linkedShortsByBroadcastId.get(b.id);
      if (linkedShorts && linkedShorts.length) {
        Object.defineProperty(b, "_linkedShorts", { value: linkedShorts, configurable: true, enumerable: false });
        Object.defineProperty(b, "_hasPlayableLinkedShort", { value: true, configurable: true, enumerable: false });
        const bestShort = [...linkedShorts].sort((a, c) => (Number(c?.metrics?.views?.value) || 0) - (Number(a?.metrics?.views?.value) || 0))[0];
        const bestShortThumb = youtubeThumbUrl(bestShort);
        if (bestShortThumb) {
          Object.defineProperty(b, "_bestLinkedShortThumbUrl", { value: bestShortThumb, configurable: true, enumerable: false });
        }
      }
    }
    const arcRefMed = Math.max(30, (cohortReferenceMedians(null, playableCatalog).pvMed || 200) * 0.4);
    for (const ev of events) {
      if (taxSet(resolvedPack, "watchpartyActivityIds").has(ev.id) || ev.isWatchparty || ev.activityType === "watchparty") continue;
      const members = catalog
        .filter(b => !b.isWatchparty && (b.eventIds || []).includes(ev.id))
        .sort((a, b) => {
          const ea = Math.max(0, ...(a.links?.edits || []).filter(e => !isStandaloneVideo(e)).map(e => Number(e.metrics?.views?.value) || 0), ...(a._linkedShorts || []).map(sh => Number(sh.metrics?.views?.value) || 0));
          const eb = Math.max(0, ...(b.links?.edits || []).filter(e => !isStandaloneVideo(e)).map(e => Number(e.metrics?.views?.value) || 0), ...(b._linkedShorts || []).map(sh => Number(sh.metrics?.views?.value) || 0));
          const sa = broadcastPureViews(a) + ea * 0.35 + (a.metrics?.peakViewers?.value || 0) * 0.9 + (a.isKey ? arcRefMed : 0);
          const sb = broadcastPureViews(b) + eb * 0.35 + (b.metrics?.peakViewers?.value || 0) * 0.9 + (b.isKey ? arcRefMed : 0);
          return sb - sa;
        });
      if (members[0]) members[0]._arcRank = Math.min(members[0]._arcRank || 99, 1);
      if (members.length >= 4 && members[1]) members[1]._arcRank = Math.min(members[1]._arcRank || 99, 2);
    }
    const categoryCounts = new Map();
    for(const b of catalog)for(const category of new Set(Array.isArray(b.categories)?b.categories:[])){
      if(typeof category==="string"&&category.trim())categoryCounts.set(category,(categoryCounts.get(category)||0)+1);
    }
    const categories=[...categoryCounts.keys()].sort((a,b)=>categoryCounts.get(b)-categoryCounts.get(a)||categoryLabel(a).localeCompare(categoryLabel(b),"ko"));
    const seenPlayableEditKeys = new Set();
    const seenPlayableEditList = [];
    for (const e of data.editCandidates || []) {
      if ((!e?.videoId && !e?.url) || e.matchStatus === "held" || e.playbackStatus === "withdrawn" || isStandaloneVideo(e)) continue;
      if (e.videoKind === "youtube_short" || e.isShort || isUnplayableDeadVideo(e)) continue;
      const k = e.videoId || e.url;
      if (!seenPlayableEditKeys.has(k)) {
        seenPlayableEditKeys.add(k);
        seenPlayableEditList.push(e);
      }
    }
    for (const b of catalog) {
      for (const e of b.links?.edits || []) {
        if ((!e?.videoId && !e?.url) || e.matchStatus === "held" || e.playbackStatus === "withdrawn" || isStandaloneVideo(e)) continue;
        if (e.videoKind === "youtube_short" || e.isShort || isUnplayableDeadVideo(e)) continue;
        const k = e.videoId || e.url;
        if (!seenPlayableEditKeys.has(k)) {
          seenPlayableEditKeys.add(k);
          seenPlayableEditList.push(e);
        }
      }
    }
    const eligiblePoolCount = catalog.filter(b => isPlayableOrReplay(b) || hasPlayableLinkedHighlight(b) || isLandmarkLeadBroadcast(b)).length;
    const modelObj = { events, eventMap, broadcasts, catalog, categories, categoryCounts: Object.fromEntries(categoryCounts), domain, broadcastMap: new Map(broadcasts.map(b => [b.id, b])), channelPack: resolvedPack, editCohortBounds, shortCohortBounds, _playableEditCount: seenPlayableEditKeys.size, _playableReplayCount: eligiblePoolCount };

    // Streamer-adaptive replay cohort bounds + Open-Tail Log-Z & concave annual key budget calibration
    const calPool = playableCatalog.length >= 2 ? playableCatalog : catalog;
    if (data?.mode !== "fixture" && calPool.length >= 2) {
      const pvLogs = calPool.map(b => broadcastPureViews(b)).filter(v => v > 0).map(v => Math.log10(v)).sort((a, b) => a - b);
      const peakLogs = calPool.map(b => Math.max(0, b?.metrics?.peakViewers?.value || 0, b?.metrics?.concurrentPeak?.value || 0)).filter(v => v > 0).map(v => Math.log10(v)).sort((a, b) => a - b);
      const editViewsArr = calPool.flatMap(b => (b?.links?.edits || []).filter(e => e.matchStatus !== "held" && !isStandaloneVideo(e)).map(e => e?.metrics?.views?.value || 0)).filter(v => v > 0).sort((a, b) => a - b);
      const broadcastCohortBounds = {
        pvLogMin: pvLogs.length >= 2 ? sortedQuantile(pvLogs, 0.12) : (pvLogs.length === 1 ? Math.max(0, pvLogs[0] - 0.45) : 2.0),
        pvLogMax: pvLogs.length >= 2 ? Math.max(sortedQuantile(pvLogs, 0.12) + 0.45, sortedQuantile(pvLogs, 0.96)) : (pvLogs.length === 1 ? pvLogs[0] + 0.45 : 4.0),
        pvQ35: pvLogs.length >= 2 ? Math.pow(10, sortedQuantile(pvLogs, 0.35)) : (pvLogs.length === 1 ? Math.pow(10, pvLogs[0]) : 100),
        pvMedian: pvLogs.length >= 1 ? Math.pow(10, sortedQuantile(pvLogs, 0.50)) : 200,
        pvP75: pvLogs.length >= 2 ? Math.pow(10, sortedQuantile(pvLogs, 0.75)) : (pvLogs.length === 1 ? Math.pow(10, pvLogs[0]) : 400),
        peakLogMin: peakLogs.length >= 2 ? sortedQuantile(peakLogs, 0.20) : (peakLogs.length === 1 ? Math.max(0, peakLogs[0] - 0.45) : 2.0),
        peakLogMax: peakLogs.length >= 2 ? Math.max(sortedQuantile(peakLogs, 0.20) + 0.45, sortedQuantile(peakLogs, 0.96)) : (peakLogs.length === 1 ? peakLogs[0] + 0.45 : 4.0),
        peakLogP88: peakLogs.length >= 2 ? sortedQuantile(peakLogs, 0.88) : (peakLogs.length === 1 ? peakLogs[0] : 3.5),
        peakP75: peakLogs.length >= 2 ? Math.pow(10, sortedQuantile(peakLogs, 0.75)) : (peakLogs.length === 1 ? Math.pow(10, peakLogs[0]) : 300),
        peakP88: peakLogs.length >= 2 ? Math.pow(10, sortedQuantile(peakLogs, 0.88)) : (peakLogs.length === 1 ? Math.pow(10, peakLogs[0]) : 500),
        editP80: editViewsArr.length >= 2 ? sortedQuantile(editViewsArr, 0.80) : (editViewsArr.length === 1 ? editViewsArr[0] : 500),
        editP90: editViewsArr.length >= 2 ? sortedQuantile(editViewsArr, 0.90) : (editViewsArr.length === 1 ? editViewsArr[0] : 1000),
      };
      modelObj.broadcastCohortBounds = broadcastCohortBounds;
      for (const b of broadcasts) b._broadcastBounds = broadcastCohortBounds;

      const sp = resolvedPack?.scoringProfile || {};
      if (S?.openTail?.scoreBroadcastOpenTailCohort) {
        const highlightEditList = seenPlayableEditList.filter(e => !isStandaloneVideo(e));
        const editOtForBroadcasts = (S.openTail.scoreEditOpenTailCohort && highlightEditList.length)
          ? S.openTail.scoreEditOpenTailCohort(highlightEditList, { replayPoolCount: eligiblePoolCount, scoringProfile: sp })
          : null;
        const shortListForBroadcasts = (data.shortCandidates || []).filter(s => s && !isStandaloneVideo(s) && s.matchStatus !== "held" && s.playbackStatus !== "withdrawn" && !isUnplayableDeadVideo(s));
        const shortOtForBroadcasts = (S.openTail.scoreShortOpenTailCohort && shortListForBroadcasts.length)
          ? S.openTail.scoreShortOpenTailCohort(shortListForBroadcasts, { scoringProfile: sp })
          : null;
        const broadcastOt = S.openTail.scoreBroadcastOpenTailCohort(broadcasts, {
          editResults: editOtForBroadcasts?.results || null,
          shortResults: shortOtForBroadcasts?.results || null,
          totalEditCount: highlightEditList.length,
          scoringProfile: sp,
        });
        modelObj.annualKeyBudget = broadcastOt.budget;
        for (const b of broadcasts) {
          const otEntry = broadcastOt.results.get(b);
          if (!otEntry) continue;
          if (otEntry.isLowRetention) b._isLowRetentionRelay = true;
          if (otEntry.zCore != null) b._calibratedReplayWeight = otEntry.score;
          b._otBroadcastMeta = otEntry;
          b._hitAnchor = otEntry.hitAnchor;
          b._megaAnchor = otEntry.megaAnchor;
        }
      } else {
        const megaQ = Number.isFinite(Number(sp.megaQuotaRatio)) ? Math.min(0.18, Math.max(0.10, Number(sp.megaQuotaRatio))) : 0.14;
        const hitQ = Number.isFinite(Number(sp.hitQuotaRatio)) ? Math.min(0.44, Math.max(0.34, Number(sp.hitQuotaRatio))) : 0.40;
        const megaPlusHit = Math.min(0.58, Math.max(0.50, megaQ + hitQ));
        const annualBudget = computeConcaveAnnualKeyBudget(seenPlayableEditKeys.size, playableCatalog.length, sp);
        modelObj.annualKeyBudget = annualBudget;
        const keyQ = annualBudget.replayKeyRatio;
        const effMegaQ = Math.min(megaQ, Math.max(0.04, keyQ * 0.58));

        const rawMap = new Map();
        const rawScores = [];
        for (const b of playableCatalog) {
          const raw = rawReplayKeyWeight(b, true);
          rawMap.set(b.id, raw);
          rawScores.push(raw);
        }
        rawScores.sort((a, b) => a - b);
        if (rawScores.length >= 2) {
          let qKey = Math.max(10, sortedQuantile(rawScores, 1 - keyQ));
          let qMega = Math.max(qKey + 0.6, sortedQuantile(rawScores, 1 - effMegaQ));
          let qHit = Math.min(qKey - 0.8, sortedQuantile(rawScores, 1 - megaPlusHit));
          if (qHit < 2) qHit = Math.max(1, qKey * 0.5);
          const loPivot = Math.min(50, Math.max(3, qHit * 0.72));
          const maxRaw = Math.max(99, qMega + 0.8, (rawScores[rawScores.length - 1] || 99) + 0.5);
          const anchors = [[0, 0], [loPivot, Math.min(50, loPivot)], [qHit, 76], [qKey, 88], [qMega, 94], [maxRaw, 99]];
          for (const b of broadcasts) {
            const raw = rawMap.has(b.id) ? rawMap.get(b.id) : rawReplayKeyWeight(b, true);
            const cal = b._isLowRetentionRelay ? Math.min(48, raw) : Math.round(piecewiseLinearCalibrate(raw, anchors) * 10) / 10;
            b._calibratedReplayWeight = Math.min(99, cal);
            b._hitAnchor = 76;
            b._megaAnchor = 94;
          }
        }
      }
    }
    let recCaps;
    if (data?.mode === "fixture") {
      recCaps = { replays: "popularity", edits: "popularity", shorts: "popularity", overall: "popularity" };
    } else {
      const nonLinklessBroadcasts = catalog.filter(b => !isLinklessRecordOnly(b));
      const popBroadcasts = nonLinklessBroadcasts.filter(hasBroadcastPopularitySignal);
      const bWeightSet = new Set(popBroadcasts.map(b => replayKeyWeight(b)).filter(Number.isFinite));
      const contentBroadcasts = nonLinklessBroadcasts.filter(isContentCuratedBroadcast);
      const replaysBasis = (popBroadcasts.length >= 2 && bWeightSet.size >= 2)
        ? "popularity"
        : (contentBroadcasts.length > 0 && contentBroadcasts.length < nonLinklessBroadcasts.length ? "content" : "none");

      const popEdits = seenPlayableEditList.filter(hasEditPopularitySignal);
      const distinctEditSignals = new Set(popEdits.map(e => `${e?.metrics?.views?.value ?? ""}:${e?.metrics?.likes?.value ?? ""}:${e?.editRecommendationScore ?? ""}`)).size;
      const contentEdits = seenPlayableEditList.filter(isContentCuratedEdit);
      const editsBasis = (popEdits.length >= 2 && distinctEditSignals >= 2)
        ? "popularity"
        : (contentEdits.length > 0 && contentEdits.length < seenPlayableEditList.length ? "content" : "none");

      const playableShortsList = (data.shortCandidates || []).filter(s => s && s.matchStatus !== "held" && s.playbackStatus !== "withdrawn" && !isUnplayableDeadVideo(s));
      const popShorts = playableShortsList.filter(hasShortPopularitySignal);
      const distinctShortSignals = new Set(popShorts.map(s => `${s?.metrics?.views?.value ?? ""}:${s?.metrics?.likes?.value ?? ""}:${s?.shortRecommendationScore ?? ""}`)).size;
      const shortsBasis = (popShorts.length >= 2 && distinctShortSignals >= 2) ? "popularity" : "none";

      const overall = [replaysBasis, editsBasis, shortsBasis].includes("popularity")
        ? "popularity"
        : ([replaysBasis, editsBasis].includes("content") ? "content" : "none");
      recCaps = { replays: replaysBasis, edits: editsBasis, shorts: shortsBasis, overall };
    }
    modelObj.recommendationCapabilities = recCaps;
    lastRecommendationCapabilities = recCaps;
    Object.defineProperties(modelObj, {
      scoreAudit: { enumerable: true, configurable: true, get: getScoreAudit },
      discovery: { enumerable: true, configurable: true, get: getDiscovery }
    });
    return modelObj;
  }
  function searchableText(b, eventMap) {
    const g = typeof window !== "undefined" ? window : globalThis;
    const wuwa = g?.DAYLINE_DISPLAY_COPY?.wutheringEpisode ? g.DAYLINE_DISPLAY_COPY.wutheringEpisode(b, { mode: b?.mode }) : null;
    const copy = (!b?.viewerSearchText && g?.DAYLINE_DISPLAY_COPY?.broadcastText) ? g.DAYLINE_DISPLAY_COPY.broadcastText(b, { mode: b?.mode }) : null;
    return [
      b.title,
      title(b),
      copy?.title,
      copy?.watchLead,
      copy?.searchTerms,
      wuwa?.title,
      wuwa?.watchLead,
      wuwa?.searchTerms,
      b.viewerSearchText || why(b),
      b.originalVodId,
      b.links?.vod?.title,
      b.links?.loki?.title,
      ...(b.links?.youtubeReplays || []).flatMap(r => [r.title, r.videoId]),
      ...(b.links?.edits || []).flatMap(e => [e.title, e.videoId]),
      ...(b.gameChapters || []).map(ch => ch.title),
      ...(Array.isArray(b.categories) ? b.categories.flatMap(c => categoryAliasesFor(c)) : []),
      ...scenes(b).flatMap(s => [s.title, s.shortTitle, s.whyWatch || s.why]),
      ...(b.eventIds || []).map(id => eventMap.get(id)?.title)
    ].filter(Boolean).join(" ").toLocaleLowerCase("ko-KR");
  }
  function broadcastHasVideoKind(b, videoKind) {
    if (!videoKind) return true;
    if (videoKind === "chzzk_vod") return Boolean(b.links?.vod);
    if (videoKind === "youtube_full_replay") return (b.links?.youtubeReplays || []).some(r => r.matchStatus !== "held");
    if (videoKind === "youtube_edit") return (b.links?.edits || []).some(e => e.matchStatus !== "held");
    return true;
  }
  function broadcastIsPlayable(b) {
    if (b.links?.vod?.playbackStatus === "playable") return true;
    if ((b.links?.youtubeReplays || []).some(r => r.playbackStatus === "playable")) return true;
    if ((b.links?.edits || []).some(e => e.playbackStatus === "playable")) return true;
    return false;
  }
  function stateFromQuery(data, query, { library = false } = {}) {
    const p = new URLSearchParams(query), domain = domainFor(data);
    const requestedCategory=p.get("category");
    const category=requestedCategory
      ? resolveCategory([...new Set(data.broadcasts.flatMap(b=>Array.isArray(b.categories)?b.categories:[]))].filter(x=>typeof x==="string"),requestedCategory)
      : "";
    const explicit=p.has("viewStart")&&p.has("viewEnd")&&Number.isFinite(Number(p.get("viewStart")))&&Number.isFinite(Number(p.get("viewEnd")))&&Number(p.get("viewEnd"))>Number(p.get("viewStart"));
    const fromDay=D.day(p.get("from")), toDay=D.day(p.get("to"));
    const hasFromTo=Number.isFinite(fromDay)&&Number.isFinite(toDay)&&toDay>=fromDay;
    const rawBroadcast=p.get("broadcast")||"", rawVideo=p.get("video")||"";
    const rawVer = p.get("ver") || "";
    const replayOnly = rawVer === "replay" || p.get("videoKind") === "replay";
    const initialVideoKind = replayOnly ? "" : (p.get("videoKind") || (p.get("tab") === "edits" ? "youtube_edit" : ""));
    const hasCustomScope=Boolean(explicit||hasFromTo||p.get("month")||category||(p.get("event")||p.get("activity"))||(p.get("q")||"").trim()||initialVideoKind||replayOnly||p.get("playable")==="1");
    let state = { selected:rawBroadcast || (!hasCustomScope && !rawVideo ? (data.defaultBroadcastId || "") : ""),
      explicitSelected:Boolean(rawBroadcast || rawVideo), focusedVideo:rawVideo, scene:p.get("scene") || "",
      event:p.get("event") || p.get("activity") || "", category, playMode:["play","watchparty"].includes(p.get("playMode"))?p.get("playMode"):"", search:p.get("q") || "", sceneOnly:p.get("scenes")==="1",
      library, allRecords:p.has("scope") ? p.get("scope")==="all" : Boolean(library), videoKind:initialVideoKind, replayOnly, playableOnly:p.get("playable")==="1", merged:p.get("merged")==="1",
      replayWeight: p.has("rw") ? Math.max(MIN_PERIOD_KEY_WEIGHT, normalizeKeyWeight(p.get("rw"), DEFAULT_REPLAY_KEY_WEIGHT)) : DEFAULT_REPLAY_KEY_WEIGHT,
      customReplayWeight: p.has("rw"),
      youtubeWeight: p.has("yw") ? Math.max(MIN_PERIOD_KEY_WEIGHT, normalizeKeyWeight(p.get("yw"), DEFAULT_EDIT_KEY_WEIGHT)) : DEFAULT_EDIT_KEY_WEIGHT,
      customYoutubeWeight: p.has("yw"),
      archiveKind:p.get("kind")||"", sourceRev:p.get("rev")||"",
      monthScope:/^\d{4}-(?:0[1-9]|1[0-2])$/.test(p.get("month")||"")?p.get("month"):"",
      sort:["date","oldest","score","signal","views"].includes(p.get("sort"))?p.get("sort"):"recommended", dataset:"report",
      graphMetric:"reaction", scale:"compressed" };
    let view;
    if(explicit){
      view=clampViewport(domain,Number(p.get("viewStart")),Number(p.get("viewEnd")),D.DAY);
      if(view.endExclusive-view.start<domain.minSpan)state.customMinSpan=view.endExclusive-view.start;
    }else if(hasFromTo){
      view=clampViewport(domain,fromDay,toDay+D.DAY,D.DAY);
      if(view.endExclusive-view.start<domain.minSpan)state.customMinSpan=view.endExclusive-view.start;
    }else {
      const months=D.MONTHS.includes(Number(p.get("months")))?Number(p.get("months")):data.defaultMonths;
      const end=Number.isFinite(D.day(p.get("end")))&&p.get("end")<=data.defaultEndDate?p.get("end"):data.defaultEndDate;
      const range=D.periodRange(end,months),zoom=Math.max(0,Math.min(6,Number(p.get("zoom"))||0)),pan=fraction(Number(p.get("pan"))||0,0);
      const span=range.days*D.DAY/(1.5**zoom),start=range.start+pan*(range.days*D.DAY-span);
      view=clampViewport(domain,start,start+span);
    }
    state=withViewport(state,view,true);
    if(state.monthScope&&p.has("monthFrom")&&p.has("monthTo")&&Number.isFinite(Number(p.get("monthFrom")))&&Number(p.get("monthTo"))>Number(p.get("monthFrom"))){
      const before=clampViewport(domain,Number(p.get("monthFrom")),Number(p.get("monthTo")));state.monthReturnStart=before.start;state.monthReturnEnd=before.endExclusive;
    }
    const requested=rawBroadcast
      ? (data.broadcasts.find(b=>b.id===rawBroadcast) || data.broadcasts.find(b=>b.originalBroadcastId===rawBroadcast||b.recordKey===rawBroadcast||"chzzk:"+b.originalVodId===rawBroadcast))
      : (rawVideo ? data.broadcasts.find(b=>String(b.originalVodId||"")===rawVideo||(b.links?.youtubeReplays||[]).some(r=>r.videoId===rawVideo)||(b.links?.edits||[]).some(e=>e.videoId===rawVideo)) : null);
    if(rawBroadcast&&!requested)state.unmatchedBroadcastKey=rawBroadcast;
    if(requested){state.selected=requested.id;state.explicitSelected=true;const center=D.broadcastDay(requested)+D.DAY/2;
      if(!explicit&&!hasFromTo&&(center<view.start||center>=view.endExclusive)){const span=view.endExclusive-view.start;state=withViewport(state,clampViewport(domain,center-span/2,center+span/2));}}
    else if(!explicit&&!hasFromTo&&state.event){
      const actBroadcasts=data.broadcasts.filter(b=>(b.eventIds||[]).includes(state.event));
      const evt=data.events.find(e=>e.id===state.event);
      const actRanges=evt?D.eventRanges(evt):[];
      const times=[...actBroadcasts.map(b=>D.broadcastDay(b)),...actRanges.flatMap(r=>[r.start,r.end])].filter(Number.isFinite);
      if(times.length&&!actBroadcasts.some(b=>{const c=D.broadcastDay(b)+D.DAY/2;return c>=view.start&&c<view.endExclusive;})){
        const first=Math.min(...times)-2*D.DAY,last=Math.max(...times)+3*D.DAY;
        state=withViewport(state,clampViewport(domain,first,Math.max(last,first+(view.endExclusive-view.start))));
      }
    }else if(!explicit&&!hasFromTo&&!p.has("months")&&!p.has("month")&&(state.search||"").trim()){
      const qLower=state.search.trim().toLocaleLowerCase("ko-KR");
      const eventMap=new Map((data.events||[]).map(e=>[e.id,e]));
      const period=periodForViewport(domain,view);
      const inViewMatch=data.broadcasts.some(b=>{
        const c=D.broadcastDay(b)+D.DAY/2;
        if(c<view.start||c>=view.endExclusive)return false;
        return searchableText(b,eventMap).includes(qLower);
      })||(data.editCandidates||[]).some(e=>{
        const d=e.broadcastDate||e.publishedDate||"";
        if(!d||d<period.startDate||d>period.endDate)return false;
        return [e.title,e.topicHint,e.videoId].filter(Boolean).join(" ").toLocaleLowerCase("ko-KR").includes(qLower);
      });
      if(!inViewMatch){
        const inDomainMatch=data.broadcasts.some(b=>searchableText(b,eventMap).includes(qLower))
          ||(data.editCandidates||[]).some(e=>[e.title,e.topicHint,e.videoId].filter(Boolean).join(" ").toLocaleLowerCase("ko-KR").includes(qLower));
        if(inDomainMatch){
          state=withViewport(state,domain);
          state.autoExpandedForQuery=true;
        }
      }
    }
    return state;
  }
  function queryFromState(stateOrData, maybeState) {
    const state = (maybeState && typeof maybeState === "object") ? maybeState : (stateOrData || {});
    const p=new URLSearchParams({viewStart:String(Math.round(state.viewStart)),viewEnd:String(Math.round(state.viewEnd))});
    for(const [key,value] of [["broadcast",state.selected],["video",state.focusedVideo],["scene",state.scene],["event",state.event],["category",state.category],["playMode",state.category?state.playMode:""],["videoKind",state.videoKind],["q",state.search],["month",state.monthScope]])if(value)p.set(key,value);
    if(state.allRecords && !state.library)p.set("scope","all");
    else if(!state.allRecords && state.library)p.set("scope","recommended");
    if(state.replayOnly && !state.videoKind)p.set("ver","replay");
    if(state.monthScope&&Number.isFinite(state.monthReturnStart)&&Number.isFinite(state.monthReturnEnd)){p.set("monthFrom",String(Math.round(state.monthReturnStart)));p.set("monthTo",String(Math.round(state.monthReturnEnd)));}
    if(state.sceneOnly)p.set("scenes","1");if(state.playableOnly)p.set("playable","1");if(state.merged)p.set("merged","1");if(hasCustomReplayWeight(state))p.set("rw",String(Math.max(MIN_PERIOD_KEY_WEIGHT,normalizeKeyWeight(state.replayWeight,DEFAULT_REPLAY_KEY_WEIGHT))));if(hasCustomEditWeight(state))p.set("yw",String(Math.max(MIN_PERIOD_KEY_WEIGHT,normalizeKeyWeight(state.youtubeWeight,DEFAULT_EDIT_KEY_WEIGHT))));if(state.archiveKind&&state.archiveKind!=="all")p.set("kind",state.archiveKind);if(state.sort!=="recommended")p.set("sort",state.sort);
    return p;
  }
  function exitMonthScope(input) {
    if (!input || typeof input !== "object") return input;
    const next = { ...input, monthScope: "" };
    if (typeof next.monthReturnAllRecords === "boolean") {
      next.allRecords = next.monthReturnAllRecords;
      delete next.monthReturnAllRecords;
    }
    delete next.monthReturnStart;
    delete next.monthReturnEnd;
    return next;
  }
  function selectMonth(data,input,month) {
    const state={...input},domain=domainFor(data);
    if(!month||month===state.monthScope){
      const previous=Number.isFinite(state.monthReturnStart)&&Number.isFinite(state.monthReturnEnd)?clampViewport(domain,state.monthReturnStart,state.monthReturnEnd):initialViewport(data);
      state.monthScope="";
      if(typeof state.monthReturnAllRecords==="boolean"){state.allRecords=state.monthReturnAllRecords;delete state.monthReturnAllRecords;}
      delete state.monthReturnStart;delete state.monthReturnEnd;
      return withViewport(state,previous);
    }
    if(!state.monthScope){
      state.monthReturnStart=state.viewStart;
      state.monthReturnEnd=state.viewEnd;
      state.monthReturnAllRecords=Boolean(state.allRecords);
    }
    state.monthScope=month;
    state.allRecords=true;
    const start=D.day(month+"-01"),next=new Date(start);next.setUTCMonth(next.getUTCMonth()+1);
    return withViewport(state,clampViewport(domain,start,next.getTime()));
  }
  const NON_GAME_CATEGORY_KEYS = new Set([
    "talk", "소통", "저챗", "저스트채팅", "justchatting", "미분류", "종합게임",
    "음악/노래", "음악", "노래", "싱크룸", "syncroom",
    "그림/아트", "아트", "과학/기술", "먹방", "요리", "쿡방", "야외방송", "여행",
    "운동/건강", "운세/타로", "독서", "공부", "예비군", "asmr", "라디오", "시사/교양",
    "스포츠", "축구", "야구", "농구", "배구", "골프", "테니스", "격투기", "f1",
    "애니메이션", "영화", "드라마", "같이보기", "올림픽", "동계올림픽", "하계올림픽", "아시안게임"
  ].map(k => categoryKey(k)));
  const SPORTS_TOURNAMENT_CAT_RE = /(?:^|\s)(?:동계|하계)?\s*올림픽|\d{4}\s*아시안\s*게임|^아시안\s*게임$|(?:FIFA|북중미|카타르|\d{4})[^가-힣A-Za-z0-9]*.*월드컵|^월드컵$/i;
  function isPlayableGameCategory(cat, pack = null) {
    if (!cat || typeof cat !== "string") return false;
    const raw = cat.trim();
    if (!raw) return false;
    const lbl = categoryLabel(raw);
    const nonGameSet = nonGameOrWatchCats(pack);
    if (nonGameSet.has(raw) || nonGameSet.has(lbl)) return false;
    if (NON_GAME_CATEGORY_KEYS.has(categoryKey(raw)) || NON_GAME_CATEGORY_KEYS.has(categoryKey(lbl))) return false;
    if (SPORTS_TOURNAMENT_CAT_RE.test(raw) || SPORTS_TOURNAMENT_CAT_RE.test(lbl)) return false;
    return true;
  }
  function storyRuleMatchesBroadcast(b, ruleId, rule, pack = null) {
    if (!b || !rule) return false;
    const allowed = (Array.isArray(rule.allowAliasCategories) && rule.allowAliasCategories.length
      ? rule.allowAliasCategories
      : (rule.category ? [rule.category] : [])).filter(Boolean);
    if (allowed.length > 0 && allowed.some(c => hasCategory(b, c))) return true;
    const inclRe = compileSafeRe(rule.titleIncludePattern);
    const exclRe = compileSafeRe(rule.titleExcludePattern);
    const text = [
      b.title,
      b.displayTitle,
      b.links?.vod?.title,
      ...(b.contentChanges || []).map(c => c?.title),
      ...(b.gameChapters || []).map(c => c?.title)
    ].filter(Boolean).join(" ");
    if (allowed.length > 0) {
      return Boolean(inclRe && inclRe.test(text) && !(exclRe && exclRe.test(text)));
    }
    return Boolean((b.eventIds || []).includes(ruleId));
  }
  const DEFERRED_WAIT_TAIL_RE = /^\s*(?:(?:(?:경기|방송|시작)\s*)?(?:전까지|전에|기다리면서|기다리며|대기하면서|대기방)|(?:경기|방송|시작)\s*전(?=\s))(?=[^가-힣a-z0-9]|$)/i;
  const WAIT_SHORT_EXCLUDES = { "롤": "(?!링|러|케이|모델|플레|체)", "스타": "(?!2|일|트|터|토치|벅스|디움|워즈|포스|레일|듀|필드|라이|더스|그램)" };
  function isAliasOnlyInDeferredWaitContext(rawText, aliases = []) {
    const raw = String(rawText || "").trim();
    if (!raw || !Array.isArray(aliases) || !aliases.length) return false;
    const cleaned = [...new Set(aliases.map(a => String(a || "").trim()).filter(Boolean))]
      .sort((a, b) => b.length - a.length);
    if (!cleaned.length) return false;
    let totalMatches = 0;
    let waitMatches = 0;
    for (const alias of cleaned) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const shortExcl = WAIT_SHORT_EXCLUDES[alias.toLocaleLowerCase("ko-KR")] || "";
      const leftBound = alias.length <= 2 ? "(?:^|[^가-힣a-z0-9])" : "";
      const re = new RegExp(`${leftBound}(${escaped})${shortExcl}`, "gi");
      let m;
      while ((m = re.exec(raw)) !== null) {
        const start = m.index + (m[0].length - m[1].length);
        const after = raw.slice(start + m[1].length);
        if (after && /^[가-힣a-z0-9]/i.test(after) && !DEFERRED_WAIT_TAIL_RE.test(after)) continue;
        totalMatches += 1;
        if (DEFERRED_WAIT_TAIL_RE.test(after)) waitMatches += 1;
      }
    }
    return totalMatches > 0 && waitMatches === totalMatches;
  }
  const GENERIC_WATCHPARTY_SEGMENT_RE = /(?:같이\s*보기|입중계|응원방|편파방|watch\s*party|co-?stream|(?:플레이오프|결승전?|4강|8강|16강|32강)\s*(?:관전|구경))/i;
  const ESPORTS_MATCH_HEADER_RE = /(?:\bvs\b|플레이오프|승자조|패자조|결승전?|브래킷|본선|4강|8강|16강|32강|예선|Road\s*to\s*EWC|#?(?:LCK|MSI|EWC|WORLDS)\b)/i;
  const DIRECT_GAMEPLAY_CUE_RE = /(?:내전|솔랭|솔로\s*랭크|듀오|자랭|칼바람|스크림|스파링|1대1|보스|숙제|육성|챌린저스)/i;
  function isCategoryPlayInBroadcast(b, cat, pack = null, evMap = null) {
    if (!b || !cat || !hasCategory(b, cat) || !isPlayableGameCategory(cat, pack)) return false;
    if (!resolveWatchpartyFlag(b, pack, evMap)) return true;
    const rp = pack || activePack(null);
    const patterns = Array.isArray(rp?.taxonomy?.watchpartyTitlePatterns) ? rp.taxonomy.watchpartyTitlePatterns : [];
    const matchesWpText = txt => {
      const s = String(txt || "");
      if (!s) return false;
      if (GENERIC_WATCHPARTY_SEGMENT_RE.test(s)) return true;
      for (const pat of patterns) {
        try { if (pat && new RegExp(pat, "i").test(s)) return true; } catch {}
      }
      return false;
    };
    const isWpSegmentTitle = (txt, isMultiCat) => {
      const s = String(txt || "");
      if (!s) return false;
      if (DIRECT_GAMEPLAY_CUE_RE.test(s) && !matchesWpText(s)) return false;
      if (matchesWpText(s)) return true;
      if (ESPORTS_MATCH_HEADER_RE.test(s) && !DIRECT_GAMEPLAY_CUE_RE.test(s)) return true;
      return !isMultiCat && matchesWpText(`${b.title || ""} ${b.displayTitle || ""}`);
    };
    const bCats = Array.isArray(b.categories) ? b.categories : [];
    const nonTalkCats = [...new Set(bCats.map(c => canonicalCategoryKey(c)).filter(k => k && k !== "talk"))];
    const isMultiCat = nonTalkCats.length >= 2;
    const targetKey = canonicalCategoryKey(cat);
    const wholeDisp = String(b.displayTitle || "").trim();
    const rawSegs = [
      ...(Array.isArray(b.contentSegments) ? b.contentSegments : []),
      ...(Array.isArray(b.contentChanges) ? b.contentChanges : [])
    ].filter(s => s && s.category && canonicalCategoryKey(s.category) === targetKey);
    const distinctSegs = isMultiCat
      ? rawSegs.filter(s => String(s.title || "").trim() !== wholeDisp)
      : rawSegs;
    if (distinctSegs.length > 0) {
      return distinctSegs.some(s => !isWpSegmentTitle(s.title || "", isMultiCat));
    }
    const titleStr = `${b.title || ""} ${b.displayTitle || ""}`;
    const catAliases = categoryAliasesFor(cat);
    const pairsWithWp = catAliases.some(a => {
      const ak = String(a || "").trim();
      return ak.length >= 2 && new RegExp(`${ak.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^|·/+]{0,16}(?:같이\\s*보기|입중계|응원방|관전|watch\\s*party|co-?stream)`, "i").test(titleStr);
    });
    const hasOtherWpCarrier = bCats.some(c => {
      if (!c || c === "talk" || canonicalCategoryKey(c) === targetKey) return false;
      if (!isPlayableGameCategory(c, rp)) return true;
      const oKey = canonicalCategoryKey(c);
      const oSegs = [
        ...(Array.isArray(b.contentSegments) ? b.contentSegments : []),
        ...(Array.isArray(b.contentChanges) ? b.contentChanges : [])
      ].filter(s => s && s.category && canonicalCategoryKey(s.category) === oKey);
      return oSegs.some(s => isWpSegmentTitle(s.title || "", true));
    });
    if (hasOtherWpCarrier && !pairsWithWp) return true;
    if (isMultiCat && !pairsWithWp && !DIRECT_GAMEPLAY_CUE_RE.test(titleStr) && ESPORTS_MATCH_HEADER_RE.test(titleStr)) {
      const isCatExplicitlyInTitle = catAliases.some(a => {
        const ak = categoryKey(a);
        return ak.length >= 2 && categoryKey(titleStr).includes(ak);
      });
      if (!isCatExplicitlyInTitle) return true;
    }
    return false;
  }
  function nonGameOrWatchCats(pack) {
    const out = new Set(["talk", "종합 게임"]);
    for (const c of taxSet(pack, "nonGameCategories")) out.add(c);
    for (const c of taxSet(pack, "watchpartyCategories")) out.add(c);
    return out;
  }
  function resolveWatchpartyFlag(b, pack, evMap = null) {
    if (!b) return false;
    if (typeof b.isWatchparty === "boolean") return b.isWatchparty;
    const rp = pack || activePack(null);
    const vodId = String(b.originalVodId || (String(b.id || "").startsWith("chzzk:") ? String(b.id).slice(6) : "")).trim();
    const overrideSet = new Set((rp?.curation?.originalOverrideVodIds || []).map(v => String(v || "").trim()).filter(Boolean));
    if (vodId && overrideSet.has(vodId)) return false;
    const watchVodSet = new Set((rp?.curation?.watchpartyVodIds || []).map(v => String(v || "").trim()).filter(Boolean));
    if (vodId && watchVodSet.has(vodId)) return true;
    const roleStr = String(b.role || "").trim();
    if (/^(?:spectating|.*(?:입중계|같이\s*보기|관전|응원방).*)$/i.test(roleStr)) return true;
    const evIds = Array.isArray(b.eventIds) ? b.eventIds : [];
    const excludeActs = taxSet(rp, "watchpartyExcludeActivityIds");
    if (evIds.some(id => excludeActs.has(id))) return false;
    const wpActs = taxSet(rp, "watchpartyActivityIds");
    if (evIds.some(id => wpActs.has(id))) return true;
    if (evMap && evIds.some(id => evMap.get(id)?.isWatchparty || evMap.get(id)?.activityType === "watchparty")) return true;
    const wpCats = taxSet(rp, "watchpartyCategories");
    const bCats = Array.isArray(b.categories) ? b.categories : [];
    const primaryCat = bCats.find(c => c && c !== "talk" && c !== "종합 게임") || bCats[0] || "";
    if (wpCats.size && primaryCat && wpCats.has(primaryCat)) return true;
    const patterns = Array.isArray(rp?.taxonomy?.watchpartyTitlePatterns) ? rp.taxonomy.watchpartyTitlePatterns : [];
    if (patterns.length) {
      const titleStr = `${b.title || ""} ${b.displayTitle || ""}`;
      for (const pat of patterns) {
        try { if (pat && new RegExp(pat, "i").test(titleStr)) return true; } catch {}
      }
    }
    return false;
  }
  function rawReplayKeyWeight(b, uncalibrated = false) {
    if (!b) return 0;
    if (b.mode !== "fixture" && b.isFixture !== true && !hasBroadcastPopularitySignal(b)) return 0;
    const hasUnified = Boolean(b?.hasUnifiedSignal && Number.isFinite(b?.unifiedRecommendationScore));
    if (hasUnified && !uncalibrated) {
      return Math.min(99, Math.max(0, Math.round(b.unifiedRecommendationScore * 10) / 10));
    }
    const cb = b._broadcastBounds || null;
    const pv = broadcastPureViews(b);
    const rec = hasUnified
      ? b.unifiedRecommendationScore
      : (Number.isFinite(b?.unifiedRecommendationScore) && b.unifiedRecommendationScore > 0
        ? b.unifiedRecommendationScore
        : (Number.isFinite(b?.recommendationScore)
          ? b.recommendationScore
          : (Number.isFinite(b?.responseScore?.value)
            ? b.responseScore.value
            : (Number.isFinite(b?.scoreSnapshot?.value) ? b.scoreSnapshot.value : 0))));
    const peak = Math.max(0, b?.metrics?.peakViewers?.value || 0, b?.metrics?.concurrentPeak?.value || 0);

    let directEditViews = 0, sharedEditViews = 0, maxLinkedEditViews = 0;
    for (const e of (b?.links?.edits || [])) {
      if (e.matchStatus === "held") continue;
      const ev = e?.metrics?.views?.value || 0;
      if (ev > maxLinkedEditViews) maxLinkedEditViews = ev;
      if (e.attribution === "single-broadcast-verified") directEditViews = Math.max(directEditViews, ev);
      else if (e.attribution === "same-day-unattributed") directEditViews = Math.max(directEditViews, ev * 0.72);
      else sharedEditViews = Math.max(sharedEditViews, ev * 0.5);
    }
    const effectiveEditViews = Math.max(directEditViews, (b._arcRank <= 2 || b.isKey) ? sharedEditViews : 0);

    const highEditOverrideCut = cb ? Math.max(cb.editP90 * 1.4, 250000) : 250000;
    const isSportsOrMatchRelay = resolveWatchpartyFlag(b, null, null);
    const retentionRatio = peak > 0 ? (pv / peak) : 1;
    const lowPvRelayCut = cb ? cb.pvQ35 : 8500;
    const isLowRetentionRelay = isSportsOrMatchRelay && maxLinkedEditViews < highEditOverrideCut && (pv < lowPvRelayCut || retentionRatio < 0.18);
    if (isLowRetentionRelay) b._isLowRetentionRelay = true;

    const pvLog = cb
      ? (pv > 0 ? Math.min(100, Math.max(0, ((Math.log10(pv) - cb.pvLogMin) / Math.max(0.45, cb.pvLogMax - cb.pvLogMin)) * 100)) : 0)
      : (pv > 0 ? Math.min(100, Math.max(0, (Math.log10(pv) - 3.35) * 62)) : 0);
    const peakSpike = cb
      ? ((!isLowRetentionRelay && cb.peakP88 > 0 && peak >= cb.peakP88)
        ? Math.min(96, 78 + ((Math.log10(peak) - cb.peakLogP88) / Math.max(0.25, cb.peakLogMax - cb.peakLogP88)) * 18)
        : 0)
      : ((!isLowRetentionRelay && peak >= 14500) ? Math.min(96, 78 + (Math.log10(peak) - 4.16) * 22) : 0);
    const eraPvCut = cb ? cb.pvQ35 : 8500;
    const eraVod = (!isLowRetentionRelay && Number.isFinite(b._eraVodPct) && pv >= eraPvCut && b._eraVodPct >= 80)
      ? Math.max(pvLog, pvLog * 0.48 + b._eraVodPct * 0.52)
      : pvLog;
    const vodSignal = Math.max(eraVod, peakSpike);

    const bestCohortPct = Math.max(
      b?.cohortBreakdown?.peakPercentile || 0,
      b?.cohortBreakdown?.vodPercentile || 0,
      b?.cohortBreakdown?.chatPercentile || 0,
      b?.cohortBreakdown?.platformReplayPercentile || 0,
      b?.youtubeReaction?.replayPercentile || 0
    );
    const peakLog = cb
      ? ((!isLowRetentionRelay && peak > 0 && cb.peakLogMax > cb.peakLogMin)
        ? Math.min(100, Math.max(0, ((Math.log10(peak) - cb.peakLogMin) / Math.max(0.45, cb.peakLogMax - cb.peakLogMin)) * 100))
        : 0)
      : ((!isLowRetentionRelay && peak > 0) ? Math.min(100, Math.max(0, (Math.log10(peak) - 3.5) * 80)) : 0);
    let reactionSignal = rec;
    if (bestCohortPct >= 88 && !isLowRetentionRelay) reactionSignal = Math.max(reactionSignal, rec * 0.48 + bestCohortPct * 0.52);
    const evIds = Array.isArray(b.eventIds) ? b.eventIds : [];
    const primaryStoryEntry = Object.entries(taxObj(null, "storyActivityRules")).find(([, r]) => r?.isPrimaryStory) || null;
    const primaryStoryId = primaryStoryEntry?.[0] || "";
    const isWutheringStory = Boolean(primaryStoryId && evIds.includes(primaryStoryId));
    const wuwaPvCut = cb ? cb.pvMedian : 8800;
    if (!isLowRetentionRelay && (peak === 0 || isWutheringStory) && Number.isFinite(b._eraVodPct) && pv >= wuwaPvCut && b._eraVodPct >= 82) {
      reactionSignal = Math.max(reactionSignal, reactionSignal * 0.42 + b._eraVodPct * 0.58);
    }
    if (peakLog > reactionSignal) reactionSignal = reactionSignal * 0.62 + peakLog * 0.38;
    if (peakSpike > reactionSignal) reactionSignal = Math.max(reactionSignal, peakSpike);

    const editBonusMin = cb ? Math.max(40000, cb.editP80) : 180000;
    const editBonus = effectiveEditViews >= editBonusMin
      ? Math.min(6.2, Math.max(0, ((Math.log10(effectiveEditViews) - Math.log10(editBonusMin)) / 0.72) * 6.2))
      : 0;

    const eraPct = b._eraVodPct || 0;
    const pvHiCut = cb ? cb.pvP75 : 15500;
    const peakMidCut = cb ? cb.peakP75 : 11000;
    const isKeyWuwaChapter = isWutheringStory && b.isKey && rec >= 74 && (pv >= pvHiCut || (peak >= peakMidCut && eraPct >= 88));
    const isPeakEventLead = !isLowRetentionRelay && b._arcRank === 1 && b.isKey && peak >= (cb ? cb.peakP88 : 14500) && pv < pvHiCut;
    const isLandmarkEditOrigin = !isLowRetentionRelay && rec < 89 && pv >= (cb ? cb.pvMedian : 12500) && eraPct >= 84 && (
      (b.isKey && maxLinkedEditViews >= (cb ? cb.editP90 : 260000) && eraPct >= 95) ||
      (maxLinkedEditViews >= (cb ? cb.editP90 * 1.4 : 400000) && pv >= pvHiCut) ||
      (b._arcRank <= 2 && maxLinkedEditViews >= editBonusMin && eraPct >= 96)
    );

    const hasCuratedRole = Boolean(
      b.curationSource === "hybrid" || b.curationSource === "manager" || b.curationSource === "llm_blind"
      || (Number(b?.scoreSnapshot?.tier1MomentScore) >= 40)
      || (typeof b.role === "string" && b.role.trim() && b.role !== "일반 방송")
    );
    const engagementGate = !isLowRetentionRelay && (pv >= (cb ? cb.pvMedian : 9000) || peak >= peakMidCut || reactionSignal >= 80 || directEditViews >= (cb ? cb.editP90 : 260000));
    let milestoneBonus = 0;
    if (engagementGate) {
      if (isPeakEventLead || isKeyWuwaChapter) milestoneBonus = 13.5;
      else if (isLandmarkEditOrigin) milestoneBonus = (b.isKey && pv >= pvHiCut) ? 13.5 : 8.5;
      else if (b._arcRank === 1) milestoneBonus = 5.2;
      else if (b._arcRank === 2 || (b.isKey && hasCuratedRole)) milestoneBonus = 3.6;
      else if (b.isKey) milestoneBonus = 1.2;
    }

    const isRoutineWatchparty = !evIds.length && directEditViews < highEditOverrideCut && isSportsOrMatchRelay;
    const watchPenalty = isLowRetentionRelay ? 22.0 : (isRoutineWatchparty ? 6.8 : 0);

    const score = vodSignal * 0.55 + reactionSignal * 0.45 + editBonus + milestoneBonus - watchPenalty;
    if (uncalibrated) return Math.max(0, Math.round(score * 100) / 100);
    return Math.min(99, Math.max(0, Math.round(score * 10) / 10));
  }
  function replayKeyWeight(b) {
    if (!b) return 0;
    if (Number.isFinite(b._calibratedReplayWeight)) return b._calibratedReplayWeight;
    return rawReplayKeyWeight(b);
  }
  function replayHitTier(b, minReplayWeight = null) {
    if (!b) return "";
    const defaultHit = (minReplayWeight === null || minReplayWeight === undefined) && Number.isFinite(b?._hitAnchor)
      ? b._hitAnchor
      : DEFAULT_REPLAY_SCORE_CUTOFF;
    const w = (minReplayWeight === null || minReplayWeight === undefined)
      ? defaultHit
      : normalizeScoreCutoff(minReplayWeight, defaultHit);
    const score = replayKeyWeight(b);
    const baseMega = Number.isFinite(b?._megaAnchor) ? b._megaAnchor : 94.0;
    const delta = w - DEFAULT_REPLAY_SCORE_CUTOFF;
    const megaCut = (minReplayWeight === null || minReplayWeight === undefined) && Number.isFinite(b?._megaAnchor)
      ? b._megaAnchor
      : Math.max(w + 4.5, baseMega + delta * 0.35);
    if (score >= megaCut) return "mega";
    if (score >= w) return "hit";
    return "";
  }
  function isSurfacedKeyBroadcast(b, minWeight = null) {
    if (!b) return false;
    const w = minWeight === null || minWeight === undefined ? DEFAULT_REPLAY_SCORE_CUTOFF : normalizeScoreCutoff(minWeight, DEFAULT_REPLAY_SCORE_CUTOFF);
    if (w <= 0) return true;
    if (b.mode === "fixture" || b.isFixture === true) return Boolean(b.isKey);
    const activeCid = activePack(null, b).streamer?.channelId || "";
    if (activeCid && b.channelId !== activeCid) return Boolean(b.isKey);
    const chzzkPlayable = b.links?.vod?.matchStatus === "verified" && b.links?.vod?.playbackStatus !== "restricted";
    const hasReplay = (b.links?.youtubeReplays || []).some(r => r.matchStatus !== "held");
    const playable = chzzkPlayable || hasReplay;
    const hasExpiredContinuity = hasPlayableLinkedHighlight(b) || isLandmarkLeadBroadcast(b);
    if (!playable && !hasExpiredContinuity) return false;
    if (!hasBroadcastPopularitySignal(b) && !hasExpiredContinuity) return false;
    return replayKeyWeight(b) >= w;
  }
  function clearFilters(data,input) {
    const state=(input.monthScope||typeof input.monthReturnAllRecords==="boolean")?selectMonth(data,input,""):{...input};
    delete state.monthReturnAllRecords;delete state.monthReturnStart;delete state.monthReturnEnd;
    return {...state,event:"",category:"",monthScope:"",sceneOnly:false,allRecords:false,replayOnly:false,search:"",videoKind:"",playableOnly:false,merged:false,replayWeight:DEFAULT_REPLAY_KEY_WEIGHT,customReplayWeight:false,youtubeWeight:DEFAULT_EDIT_KEY_WEIGHT,customYoutubeWeight:false};
  }
  function isLinklessRecordOnly(b) {
    if (!b || !String(b.id || "").startsWith("record:")) return false;
    if (b.links?.vod?.matchStatus === "verified" && b.links?.vod?.playbackStatus !== "restricted") return false;
    if ((b.links?.youtubeReplays || []).some(r => r.matchStatus !== "held" && r.playbackStatus !== "restricted")) return false;
    if ((b.links?.edits || []).some(e => !isStandaloneVideo(e) && e.matchStatus !== "held" && !isUnplayableDeadVideo(e))) return false;
    if (b._hasPlayableLinkedShort || isLandmarkLeadBroadcast(b)) return false;
    if (b.links?.loki?.matchStatus === "verified") return false;
    return true;
  }
  function includeAllMatching(state, model = null) {
    return isEffectiveAllRecords(state, model) || Boolean(state.category || state.event || (state.search || "").trim() || (state.videoKind && state.videoKind !== "youtube_edit" && state.videoKind !== "youtube_short"));
  }
  function windowFor(model,state) {
    if (state && model?.recommendationCapabilities) state._recCaps = model.recommendationCapabilities;
    const viewport=clampViewport(model.domain,state.viewStart,state.viewEnd,state.customMinSpan || null),period=periodForViewport(model.domain,viewport);
    const rawCandidates=model.catalog.filter(b=>b.time+D.DAY/2>=viewport.start&&b.time+D.DAY/2<viewport.endExclusive);
    const effectiveAll = isEffectiveAllRecords(state, model);
    const candidates=(effectiveAll && !state?.playableOnly)
      ? rawCandidates
      : rawCandidates.filter(b=>!isLinklessRecordOnly(b)||(state?.selected&&b.id===state.selected));
    let replayWeight = effectiveReplayWeight(state, viewport.days);
    const showAll = useAllReplaysInScope(state, model);
    const replaysBasis = state?.library ? (model?.recommendationCapabilities?.replays || "none") : "popularity";
    const atWeight = w => {
      const cutoff = replayScoreThreshold(w);
      return b => isSurfacedKeyBroadcast(b, cutoff);
    };
    let keys;
    if (showAll) {
      keys = candidates;
    } else if (state?.library && replaysBasis === "content") {
      keys = candidates.filter(b => isContentCuratedBroadcast(b) || (state?.selected && state?.explicitSelected && b.id === state.selected));
    } else if (state?.library && replaysBasis === "none") {
      keys = model?.recommendationCapabilities?.overall === "none" ? candidates : [];
    } else {
      keys = candidates.filter(atWeight(replayWeight));
      if (state.library && !hasCustomReplayWeight(state) && !hasContentScope(state) && !state.monthScope && candidates.length && !keys.length) {
        const relaxedW = populatedWeight(replayWeight, w => w >= 45 && candidates.some(atWeight(w)));
        const relaxedKeys = relaxedW >= 45 ? candidates.filter(atWeight(relaxedW)) : [];
        if (relaxedW >= 45 && relaxedKeys.length > 0 && relaxedKeys.length < candidates.length) {
          replayWeight = relaxedW;
          keys = relaxedKeys;
        }
      }
    }
    return {domain:model.domain,viewport,period,catalog:model.catalog,candidates,keys,replayWeight,replaysBasis,
      events:model.events.filter(e=>e.ranges.some(r=>r.end>=period.start&&r.start<=period.end))};
  }
  function visible(candidates,state,data,eventMap) {
    const q=(state.search||"").trim().toLocaleLowerCase("ko-KR"),featured=data.featuredIds||[];
    const order=b=>featured.includes(b.id)?featured.indexOf(b.id):1000;
    const viewMax = b => {
      const candidates = [
        b.metrics?.vodViews?.value,
        b.metrics?.chzzkVodViews?.value,
        b.metrics?.editViews?.value,
        ...(b.links?.youtubeReplays || []).map(r => r.metrics?.views?.value),
        ...(b.links?.edits || []).map(e => e.metrics?.views?.value)
      ].filter(v => Number.isFinite(v) && v >= 0);
      return candidates.length ? Math.max(...candidates) : -1;
    };
    const scoreOf=b=>(Number.isFinite(b._calibratedReplayWeight)?b._calibratedReplayWeight:(b.hasUnifiedSignal&&Number.isFinite(b.unifiedRecommendationScore)?b.unifiedRecommendationScore:Number.isFinite(b.recommendationScore)?b.recommendationScore:Number.isFinite(b.responseScore?.value)?b.responseScore.value:Number.isFinite(b.scoreSnapshot?.value)?b.scoreSnapshot.value:-1));
    const recommended=(a,b)=>Number(isSurfacedKeyBroadcast(b))-Number(isSurfacedKeyBroadcast(a))||order(a)-order(b)||scoreOf(b)-scoreOf(a)||b.time-a.time||a.id.localeCompare(b.id);
    const packForPlay = data?.channelPack || activePack(null, data);
    const playMode = (state.category && (state.playMode === "play" || state.playMode === "watchparty")) ? state.playMode : "";
    return candidates.filter(b=>hasCategory(b,state.category)
      &&(!playMode||(playMode==="play"?isCategoryPlayInBroadcast(b,state.category,packForPlay,eventMap):!isCategoryPlayInBroadcast(b,state.category,packForPlay,eventMap)))
      &&(!state.event||b.eventIds.includes(state.event))&&(!state.monthScope||D.iso(b.time).slice(0,7)===state.monthScope)&&(!state.sceneOnly||scenes(b).length)
      &&broadcastHasVideoKind(b,state.videoKind)&&(!state.playableOnly||broadcastIsPlayable(b))
      &&(!q||searchableText(b,eventMap).includes(q)))
      .sort(state.sort==="oldest"?(a,b)=>a.time-b.time||a.id.localeCompare(b.id):state.sort==="date"?(a,b)=>b.time-a.time||a.id.localeCompare(b.id):state.sort==="views"?(a,b)=>(broadcastPureViews(b)-broadcastPureViews(a))||(viewMax(b)-viewMax(a))||(b.time-a.time)||a.id.localeCompare(b.id):(a,b)=>(state.sort==="score"?(b.responseScore?.value??-1)-(a.responseScore?.value??-1):state.sort==="signal"?(b.discoveryScore?.value??-1)-(a.discoveryScore?.value??-1):0)||recommended(a,b));
  }
  function mapContext(win,state,data,eventMap,options={}) {
    // When filters are active, focus the period map on the matching records while retaining win.keys as period context.
    const active=hasContentScope(state);
    const useAll=useAllReplaysInScope(state);
    const source=useAll?win.candidates:win.keys;
    const matchingRecords=active?visible(source,state,data,eventMap):win.keys;
    return {records:matchingRecords,backgroundRecords:win.keys,active,matchingIds:matchingRecords.map(b=>b.id)};
  }
  function selectInContext(data,model,input,id,sceneId="",videoId="") {
    const b=model.broadcastMap.get(id)||model.catalog.find(b=>b.id===id);if(!b)return null;
    const category=hasCategory(b,input.category)?input.category:"";
    const event=input.event&&b.eventIds.includes(input.event)?input.event:"";
    const search=input.search&&visible([b],{search:input.search},data,model.eventMap).length?input.search:"";
    let state={...input,category,event,search,selected:id,explicitSelected:true,focusedVideo:videoId||"",scene:sceneId,allRecords:Boolean(input.allRecords)};
    if(state.sceneOnly&&!scenes(b).length)state.sceneOnly=false;
    if(state.monthScope&&D.iso(b.time).slice(0,7)!==state.monthScope){state=exitMonthScope(state);}
    // Do not restore an earlier month viewport when choosing a visible context mark.
    return state;
  }
  function resolveSelection(candidates,data,selected,sceneId) {
    const b=candidates.find(b=>b.id===selected)||(!selected?null:candidates.find(b=>b.id===data.defaultBroadcastId))||candidates.find(b=>b.id===data.defaultBroadcastId)||[...candidates].sort((a,b)=>b.time-a.time)[0];
    if(!b)return {selected:"",scene:""};const available=scenes(b);
    return {selected:b.id,scene:available.find(s=>s.id===sceneId)?.id||available.find(s=>s.id===b.defaultSceneId)?.id||available[0]?.id||""};
  }
  function derive(data,model,input) {
    const state={...withViewport(input,viewportFor(data,input),true)};
    if (model?.recommendationCapabilities) state._recCaps = model.recommendationCapabilities;
    state.category=resolveCategory(model.categories,state.category);
    const win=windowFor(model,state);
    if(state.sort==="score"&&!model.scoreAudit.results.size)state.sort="recommended";
    if(state.sort==="signal"&&!model.discovery.results.size)state.sort="recommended";
    if(state.event&&!model.eventMap.has(state.event))state.event="";
    const rw = effectiveReplayCutoff(state, win?.viewport?.days);
    const showAll = useAllReplaysInScope(state, model);
    const hasFilter = Boolean(state.event || state.category || state.monthScope || state.sceneOnly || state.videoKind || state.playableOnly || (state.search || "").trim());
    const rows=visible(win.keys,state,data,model.eventMap),eligible=visible(win.catalog.filter(b=>showAll||isSurfacedKeyBroadcast(b,rw)),state,data,model.eventMap);
    if(state.explicitSelected&&state.selected&&!rows.some(b=>b.id===state.selected)){
      const rawSel=model.broadcastMap.get(state.selected);
      const explicitTarget=eligible.find(b=>b.id===state.selected)
        ||(rawSel&&visible([rawSel],state,data,model.eventMap).length?rawSel:(!hasFilter?rawSel:null));
      if(explicitTarget)rows.unshift(explicitTarget);
    }
    const resolved=resolveSelection(rows,data,state.selected,state.scene);
    Object.assign(state,resolved);
    const selected=model.broadcastMap.get(state.selected),center=selected&&selected.time+D.DAY/2;
    return {state,win,rows,selectedOutsideViewport:!!selected&&(center<win.viewport.start||center>=win.viewport.endExclusive)};
  }
  function adjacent(rows,selected,delta){const i=rows.findIndex(b=>b.id===selected);return i>=0?rows[i+delta]?.id||null:null;}
  function listSummary(rows,viewport){
    const visible=rows.filter(b=>b.time+D.DAY/2>=viewport.start&&b.time+D.DAY/2<viewport.endExclusive).length,pinned=rows.length-visible;
    return {visible,pinned,total:rows.length,label:pinned?`범위 내 ${visible}편 · 선택 유지 ${pinned}편`:`${visible}편`};
  }
  function dateRangeLabel(first,last=first){
    const acrossYear=new Date(first).getUTCFullYear()!==new Date(last).getUTCFullYear();
    const label=time=>{const d=new Date(time);return (acrossYear?String(d.getUTCFullYear()).slice(-2)+".":"")+(d.getUTCMonth()+1)+"."+d.getUTCDate();};
    return label(first)+(last!==first?"–"+label(last):"");
  }
  const ROLE_LABELS = {
    actual_participation: "실제 참여",
    practice: "연습",
    spectating: "관전",
    prep: "준비",
    recap: "후기",
    mention: "언급"
  };
  function activityScope(event, ranges = event.ranges || D.eventRanges(event)) {
    const scope=typeof event.periodScope==="string"&&event.periodScope.trim()?event.periodScope.trim():"확인 범위";
    const dates=[...new Set((event.personalConfirmedDates||[]).filter(date=>Number.isFinite(D.day(date))))].sort();
    const operating=["server-operation","server-participation","official-operation"].includes(event.periodScopeCode)&&!!event.periodScope;
    const participations = Array.isArray(event.participations) ? event.participations : [];
    const actualParticipations = participations.filter(p => p.isActualParticipation);
    const secondaryParticipations = participations.filter(p => !p.isActualParticipation);
    const roleGroups = new Map();
    for (const p of participations) {
      const rLabel = ROLE_LABELS[p.participationRole] || p.participationRole || "참여";
      if (!roleGroups.has(rLabel)) roleGroups.set(rLabel, new Set());
      if (Number.isFinite(D.day(p.localDate))) roleGroups.get(rLabel).add(p.localDate);
    }
    const roleDetails = [...roleGroups.entries()].map(([roleLabel, dateSet]) => {
      const sortedDates = [...dateSet].sort();
      return { roleLabel, dates: sortedDates, count: sortedDates.length, label: `${roleLabel} ${sortedDates.length}회 (${sortedDates.map(d => dateRangeLabel(D.day(d))).join("·")})` };
    });
    const roleSummary = participations.length
      ? [
          actualParticipations.length ? `실제 참여 ${actualParticipations.length}회` : "",
          secondaryParticipations.length
            ? [...new Set(secondaryParticipations.map(p => ROLE_LABELS[p.participationRole] || p.participationRole))].join("·") + ` ${secondaryParticipations.length}회`
            : ""
        ].filter(Boolean).join(" · ")
      : "";
    return {scope,badge:"",
      rangeLabel:scope+" · "+ranges.map(r=>dateRangeLabel(r.start,r.end)).join(" · "),personalDates:dates,
      personalLabel:dates.length?(operating?"개인 참여 확인 · ":"개인 확인 날짜 · ")+dates.map(date=>dateRangeLabel(D.day(date))).join(" · "):"",
      roleSummary,
      roleDetails,
      participations: participations.map(p => ({ ...p, roleLabel: ROLE_LABELS[p.participationRole] || p.participationRole }))
    };
  }
  function representativeScene(b, requestedId = "") {
    const available=scenes(b);
    if(!available.length)return null;
    if(b.isKey&&b.selectionReview?.status==="approved"){
      const ids=new Set(b.selectionReview.sceneIds||[]),approved=available.filter(s=>ids.has(s.id));
      if(approved.length)return approved.find(s=>s.id===requestedId)||approved.find(s=>s.id===b.defaultSceneId)||approved[0];
    }
    return available.find(s=>s.id===requestedId)||available.find(s=>s.id===b.defaultSceneId)||available[0]||null;
  }
  function sceneLabel(scene, copy = {}) {
    return copy.scenes?.[scene.id]?.mapTitle || scene.shortTitle || scene.title || "장면";
  }
  function cohortReferenceMedians(model = null, records = null) {
    const editMed = Math.max(
      30,
      Number(model?.editCohortBounds?.medianViews || lastEditCohortBounds?.medianViews) || 200
    );
    let empPvMed = Number(model?.broadcastCohortBounds?.pvMedian || records?.[0]?._broadcastBounds?.pvMedian);
    if (!(empPvMed > 0) && Array.isArray(records) && records.length) {
      const vals = records.map(b => broadcastPureViews(b)).filter(v => v > 0).sort((a, b) => a - b);
      if (vals.length) empPvMed = vals[Math.floor((vals.length - 1) / 2)];
    }
    const pvMed = Math.max(15, empPvMed || 100);
    const vodToEditScale = Math.max(1.5, Math.min(20, editMed / Math.max(1, pvMed)));
    const empShortMed = Number(model?.shortCohortBounds?.medianViews || lastShortCohortBounds?.medianViews);
    const shortMed = empShortMed > 0 ? Math.max(30, empShortMed) : Math.max(editMed * 2.5, 25000);
    const shortToEditScale = empShortMed > 0
      ? Math.min(0.75, Math.max(0.08, editMed / Math.max(1, empShortMed)))
      : 0.4;
    return { editMed, pvMed, vodToEditScale, shortMed, shortToEditScale };
  }
  function softCapPopularityViews(v, med, capMult = 5) {
    const val = Number(v);
    if (!(val > 0)) return 0;
    const ref = Math.max(15, Number(med) || 0);
    const cap = ref * capMult;
    if (val <= cap) return val;
    return cap + ref * 2.0 * Math.log1p((val - cap) / cap);
  }
  function editPopularityViews(e, editMed, shortToEditScale = 0.4) {
    if (!e || e.agentStandaloneLocked === true || e.matchStatus === "standalone") return { raw: 0, scaled: 0, effective: 0 };
    const raw = Number.isFinite(e.metrics?.views?.matureValue)
      ? e.metrics.views.matureValue
      : (Number.isFinite(e.metrics?.views?.value) ? e.metrics.views.value : 0);
    if (!(raw > 0)) return { raw: 0, scaled: 0, effective: 0 };
    const isShort = e.videoKind === "youtube_short" || Boolean(e.isShort);
    const scaled = isShort ? raw * shortToEditScale : raw;
    return { raw, scaled, effective: softCapPopularityViews(scaled, editMed, 5) };
  }
  const rankActivitiesCache = new WeakMap();
  const rankCategoriesCache = new WeakMap();
  function rankActivitiesByPopularity(events, model, allEdits = [], opts = {}) {
    const cacheable = Boolean(model && typeof model === "object");
    let modelMap = cacheable ? rankActivitiesCache.get(model) : null;
    const pool = opts.broadcastPool || model?.catalog || [];
    const evList = events || [];
    const edList = allEdits || [];
    const cacheKey = cacheable
      ? `${evList.length}:${evList[0]?.id || ""}:${pool.length}:${pool[0]?.id || ""}:${edList.length}:${edList[0]?.videoId || edList[0]?.id || ""}:${opts.startDate || ""}:${opts.endDate || ""}:${opts.onlyEdits ? 1 : 0}:${opts.onlyReplays ? 1 : 0}`
      : "";
    if (modelMap && modelMap.has(cacheKey)) return modelMap.get(cacheKey);
    const { editMed, pvMed, vodToEditScale, shortToEditScale } = cohortReferenceMedians(model, pool);
    const ranked = evList.map(ev => {
      const bs = pool.filter(b => (b.eventIds || []).includes(ev.id));
      const domainStartDate = model?.domain?.startDate || (Number.isFinite(model?.domain?.start) ? D.iso(model.domain.start) : "");
      const es = edList.filter(e =>
        e?.agentStandaloneLocked !== true && e?.matchStatus !== "standalone" &&
        editMatchesScope(e, model, { event: ev.id, category: "", search: "", monthScope: "", videoKind: "", playableOnly: false }) &&
        (!opts.startDate || editInPeriod(e, opts.startDate, opts.endDate, ev, domainStartDate))
      );
      const bCount = opts.onlyEdits ? 0 : bs.length;
      const eCount = opts.onlyReplays ? 0 : es.length;
      const totalCount = bCount + eCount;
      const vodViews = bs.reduce((s, b) => s + broadcastPureViews(b), 0);
      const effVodViews = bs.reduce((s, b) => s + softCapPopularityViews(broadcastPureViews(b), pvMed, 5), 0);
      let ytViews = 0, scaledYtViews = 0, effYtViews = 0;
      for (const e of es) {
        const pv = editPopularityViews(e, editMed, shortToEditScale);
        ytViews += pv.raw;
        scaledYtViews += pv.scaled;
        effYtViews += pv.effective;
      }
      const keyCount = bs.filter(b => isSurfacedKeyBroadcast(b)).length;
      const isPinnedActivity = ev.activityType === "server"
        || (ev.activityType === "tournament" && Array.isArray(ev.ranges) && ev.ranges.some(r => Number.isFinite(r?.start) && Number.isFinite(r?.end) && (r.end - r.start) >= D.DAY));
      const isMinor = !isPinnedActivity && ((bs.length + es.length <= 1 && scaledYtViews < editMed * 0.85) || (keyCount === 0 && es.length === 0 && vodViews < pvMed * 3.5));
      const popScore = effYtViews + effVodViews * vodToEditScale + bs.length * (pvMed * 2.4) + es.length * (editMed * 0.35) + keyCount * (pvMed * 2.2);
      return { ev, bCount, eCount, totalCount, vodViews, ytViews, keyCount, isMinor, popScore };
    }).sort((a, b) =>
      (Number(a.isMinor) - Number(b.isMinor)) ||
      (b.popScore - a.popScore) ||
      (b.totalCount - a.totalCount) ||
      String(a.ev.id).localeCompare(String(b.ev.id))
    );
    if (cacheable) {
      if (!modelMap) { modelMap = new Map(); rankActivitiesCache.set(model, modelMap); }
      if (modelMap.size >= 16) modelMap.clear();
      modelMap.set(cacheKey, ranked);
    }
    return ranked;
  }
  function rankCategoriesByPopularity(categories, model, allEdits = [], facets = null) {
    const cacheable = Boolean(model && typeof model === "object");
    let modelMap = cacheable ? rankCategoriesCache.get(model) : null;
    const pool = model?.catalog || [];
    const catList = categories || [];
    const edList = allEdits || [];
    const facetsSig = facets
      ? [...facets.entries()].map(([k, v]) => `${k}:${v?.annualCount ?? ""}`).join("|")
      : "nf";
    const cacheKey = cacheable
      ? `${catList.length}:${catList[0] || ""}:${pool.length}:${edList.length}:${edList[0]?.videoId || edList[0]?.id || ""}:${facetsSig}`
      : "";
    if (modelMap && modelMap.has(cacheKey)) return modelMap.get(cacheKey);
    const { editMed, pvMed, vodToEditScale, shortToEditScale } = cohortReferenceMedians(model, pool);
    const minorCatSet = nonGameOrWatchCats(model?.channelPack || null);
    const ranked = catList.map(cat => {
      const bs = pool.filter(b => hasCategory(b, cat));
      const distinctDates = new Set(bs.map(b => b.broadcastDate || D.iso(b.time)).filter(Boolean)).size;
      const playableCount = bs.filter(b =>
        (b.links?.vod?.matchStatus === "verified" && b.links?.vod?.playbackStatus !== "restricted") ||
        (b.links?.youtubeReplays || []).some(r => r.matchStatus !== "held")
      ).length;
      const es = edList.filter(e =>
        e?.agentStandaloneLocked !== true && e?.matchStatus !== "standalone" &&
        editMatchesCategory(e, model, cat)
      );
      const vodViews = bs.reduce((s, b) => s + broadcastPureViews(b), 0);
      const effVodViews = bs.reduce((s, b) => s + softCapPopularityViews(broadcastPureViews(b), pvMed, 5), 0);
      let ytViews = 0, scaledYtViews = 0, effYtViews = 0;
      for (const e of es) {
        const pv = editPopularityViews(e, editMed, shortToEditScale);
        ytViews += pv.raw;
        scaledYtViews += pv.scaled;
        effYtViews += pv.effective;
      }
      const keyCount = bs.filter(b => isSurfacedKeyBroadcast(b)).length;
      const annualCount = facets?.get(cat)?.annualCount ?? (bs.length + es.length);
      const isMinor = minorCatSet.has(cat)
        || !isPlayableGameCategory(cat, model?.channelPack)
        || distinctDates < 2
        || (distinctDates < 3 && keyCount === 0 && es.length === 0)
        || (playableCount + es.length < 3 && scaledYtViews < editMed * 2.0 && vodViews < pvMed * 4.5);
      const popScore = effYtViews + effVodViews * (vodToEditScale * 0.8) + playableCount * (pvMed * 2.2) + es.length * (editMed * 0.40) + keyCount * (pvMed * 2.0);
      return { cat, distinctDates, playableCount, eCount: es.length, vodViews, ytViews, keyCount, annualCount, isMinor, popScore };
    }).sort((a, b) =>
      (Number(a.isMinor) - Number(b.isMinor)) ||
      (b.popScore - a.popScore) ||
      (b.annualCount - a.annualCount) ||
      String(a.cat).localeCompare(String(b.cat))
    );
    if (cacheable) {
      if (!modelMap) { modelMap = new Map(); rankCategoriesCache.set(model, modelMap); }
      if (modelMap.size >= 16) modelMap.clear();
      modelMap.set(cacheKey, ranked);
    }
    return ranked;
  }
  function resolveEditDisplayMap(edits, model, opts = {}) {
    const out = new Map();
    const records = [];
    const spanGroups = new Map();
    const takenByGroup = new Map();
    const endExcl = opts.period ? (opts.period.endExclusive ?? (opts.period.end + D.DAY)) : Infinity;

    for (const e of edits || []) {
      const key = e.videoId || e.id || e.url;
      if (!key) continue;
      const ivB = (e.verifiedIntervals || []).find(iv => isEpisodeInterval(iv) && iv.broadcastId && model.broadcastMap?.has(iv.broadcastId))?.broadcastId || null;
      const distinctByDate = [];
      const seenDates = new Set();
      const nonSharedRbs = (e.relatedBroadcasts || [])
        .filter(rb => rb.relationScope !== "same_day_shared" && rb.broadcastId && model.broadcastMap?.has(rb.broadcastId))
        .map(rb => model.broadcastMap.get(rb.broadcastId))
        .filter(Boolean)
        .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
      for (const b of nonSharedRbs) {
        const dStr = b.broadcastDate || D.iso(b.time);
        if (!dStr || seenDates.has(dStr)) continue;
        seenDates.add(dStr);
        distinctByDate.push(b);
      }
      const fallbackRb = (e.relatedBroadcasts || []).find(rb => rb.broadcastId && model.broadcastMap?.has(rb.broadcastId))?.broadcastId || null;
      const primaryId = ivB || distinctByDate[0]?.id || fallbackRb || null;
      const primaryBroadcast = primaryId && model.broadcastMap ? model.broadcastMap.get(primaryId) : null;
      const bDates = editBroadcastDates(e);
      let dateStr = primaryBroadcast?.broadcastDate || bDates[0] || e.publishedDate || "";
      let time = primaryBroadcast ? primaryBroadcast.time : D.day(dateStr);

      if (!ivB && distinctByDate.length >= 2) {
        const groupKey = (e.topicActivityIds?.[0] ? `act:${e.topicActivityIds[0]}` : "") || `span:${distinctByDate[0].broadcastDate}..${distinctByDate.at(-1).broadcastDate}`;
        if (!spanGroups.has(groupKey)) spanGroups.set(groupKey, []);
        const rec = { key, e, primaryBroadcast, dateStr, time, spanBroadcasts: distinctByDate, isSpanDistributed: false, spanStartDate: distinctByDate[0].broadcastDate, spanEndDate: distinctByDate.at(-1).broadcastDate, isActivityUploadAnchor: false };
        spanGroups.get(groupKey).push(rec);
        records.push(rec);
        continue;
      }
      if (e.topicActivityIds?.[0] && dateStr) {
        const gk = `act:${e.topicActivityIds[0]}`;
        if (!takenByGroup.has(gk)) takenByGroup.set(gk, new Set());
        takenByGroup.get(gk).add(dateStr);
      }
      records.push({ key, e, primaryBroadcast, dateStr, time, spanBroadcasts: distinctByDate, isSpanDistributed: false, spanStartDate: "", spanEndDate: "", isActivityUploadAnchor: false });
    }

    for (const [groupKey, list] of spanGroups.entries()) {
      list.sort((a, b) => String(a.e.publishedDate || "").localeCompare(String(b.e.publishedDate || "")) || String(a.e.videoId || "").localeCompare(String(b.e.videoId || "")));
      const taken = takenByGroup.get(groupKey) || new Set();
      const K = list.length;
      for (let k = 0; k < K; k++) {
        const rec = list[k];
        const rbs = rec.spanBroadcasts;
        const M = rbs.length;
        const ideal = K === 1 ? Math.floor((M - 1) / 2) : Math.round((k * (M - 1)) / (K - 1));
        let chosenIdx = ideal;
        let bestDist = Infinity;
        for (let j = 0; j < M; j++) {
          const dStr = rbs[j].broadcastDate || D.iso(rbs[j].time);
          if (taken.has(dStr)) continue;
          const dist = Math.abs(j - ideal);
          if (dist < bestDist) { bestDist = dist; chosenIdx = j; }
        }
        const chosen = rbs[chosenIdx];
        rec.primaryBroadcast = chosen;
        rec.dateStr = chosen.broadcastDate || D.iso(chosen.time);
        rec.time = chosen.time;
        rec.isSpanDistributed = true;
        taken.add(rec.dateStr);
      }
    }

    if (opts.activeEvent && opts.period && Number.isFinite(opts.period.start)) {
      const evId = opts.activeEvent.id;
      const evBroadcasts = (model.catalog || [])
        .filter(b => (b.eventIds || []).includes(evId) && b.time + D.DAY / 2 >= opts.period.start && b.time + D.DAY / 2 < endExcl)
        .sort((a, b) => a.time - b.time);
      const takenDates = new Set(records.map(r => r.dateStr).filter(Boolean));
      for (const rec of records) {
        if (rec.primaryBroadcast || editBroadcastDates(rec.e).length) continue;
        if (!(rec.e.topicActivityIds || []).includes(evId)) continue;
        const pubTime = D.day(rec.e.publishedDate || "");
        if (Number.isFinite(pubTime) && pubTime + D.DAY / 2 >= opts.period.start && pubTime + D.DAY / 2 < endExcl) continue;
        const anchorB = evBroadcasts.find(b => !takenDates.has(b.broadcastDate || D.iso(b.time))) || evBroadcasts[Math.floor(evBroadcasts.length / 2)] || null;
        if (anchorB) {
          rec.dateStr = anchorB.broadcastDate || D.iso(anchorB.time);
          rec.time = anchorB.time;
          rec.isActivityUploadAnchor = true;
          takenDates.add(rec.dateStr);
        } else {
          const ov = (opts.activeEvent.ranges || []).find(r => r.end >= opts.period.start && r.start < endExcl);
          if (ov) {
            const mid = D.day(D.iso(Math.round((Math.max(ov.start, opts.period.start) + Math.min(ov.end, endExcl - D.DAY)) / 2)));
            if (Number.isFinite(mid)) {
              rec.dateStr = D.iso(mid);
              rec.time = mid;
              rec.isActivityUploadAnchor = true;
            }
          }
        }
      }
    }

    if (opts.period && Number.isFinite(opts.period.start)) {
      const domainStart = model?.domain?.start;
      for (const rec of records) {
        if (rec.isUploadAnchoredInWindow || rec.isSpanDistributed || rec.isActivityUploadAnchor) continue;
        if (Number.isFinite(rec.time) && rec.time + D.DAY / 2 >= opts.period.start && rec.time + D.DAY / 2 < endExcl) continue;
        const isPreCatalogEdit = Number.isFinite(domainStart) && Number.isFinite(rec.time) && rec.time < domainStart;
        if (opts.activeEvent && !isPreCatalogEdit) continue;
        const pubTime = D.day(rec.e.publishedDate || "");
        if (Number.isFinite(pubTime) && pubTime + D.DAY / 2 >= opts.period.start && pubTime + D.DAY / 2 < endExcl) {
          rec.originalBroadcastDate = rec.dateStr || "";
          rec.dateStr = rec.e.publishedDate;
          rec.time = pubTime;
          rec.isUploadAnchoredInWindow = true;
        }
      }
    }

    const byDate = new Map();
    for (const rec of records) {
      if (!rec.dateStr) continue;
      if (!byDate.has(rec.dateStr)) byDate.set(rec.dateStr, []);
      byDate.get(rec.dateStr).push(rec);
    }
    for (const [dStr, group] of byDate.entries()) {
      const baseDay = D.day(dStr);
      if (group.length === 1) {
        group[0].plotTime = Number.isFinite(baseDay) ? baseDay : group[0].time;
        continue;
      }
      group.sort((a, b) =>
        String(a.e.publishedDate || "").localeCompare(String(b.e.publishedDate || "")) ||
        ((Number(b.e.metrics?.views?.value) || 0) - (Number(a.e.metrics?.views?.value) || 0)) ||
        String(a.e.videoId || "").localeCompare(String(b.e.videoId || ""))
      );
      const G = group.length;
      for (let i = 0; i < G; i++) {
        const offset = (((i + 1) / (G + 1)) - 0.5) * 0.72 * D.DAY;
        group[i].plotTime = Number.isFinite(baseDay) ? baseDay + offset : group[i].time;
      }
    }
    for (const rec of records) out.set(rec.key, rec);
    return out;
  }
  function binMarkersByTime(datedItems, period, width, opts = {}) {
    const safeWidth = Math.max(1, width);
    // A 20px rotated count badge spans 28px. Leave space for adjacent dates to stay tappable.
    const cells = opts.library ? Math.max(1, Math.floor(safeWidth / 40)) : Math.ceil(safeWidth / 32);
    const cellWidth = safeWidth / cells, days = new Map();
    for (const entry of datedItems) {
      const xTime = Number.isFinite(entry.plotTime) ? entry.plotTime : entry.time;
      const x = position(xTime, period, true) * safeWidth / 100;
      if (x < 0 || x >= safeWidth) continue;
      const date = D.iso(entry.time);
      const dayKey = opts.splitSubDay && entry.markerKey ? entry.markerKey : date;
      if (!days.has(dayKey)) days.set(dayKey, { date, time: entry.time, x, items: [] });
      days.get(dayKey).items.push(entry.item);
    }
    const bins = new Map();
    for (const marker of [...days.values()].sort((a, b) => a.time - b.time || a.x - b.x)) {
      const index = Math.floor(marker.x / cellWidth);
      if (!bins.has(index)) bins.set(index, []);
      bins.get(index).push(marker);
    }
    return [...bins].map(([index, markers]) => {
      const left = index * cellWidth, right = Math.min(safeWidth, left + cellWidth), first = markers[0], last = markers.at(-1);
      return { markers, left, width: right - left, items: markers.flatMap(m => m.items), start: first.time, end: last.time, x: (first.x + last.x) / 2, maxSpan: cellWidth };
    });
  }
  function keyDateMarkers(records, period, width, coreOnly = true, library = false) {
    // A fixed, local screen cell limits each group. Nearby pairs cannot chain across the map.
    const items = [];
    for (const b of records) {
      if (coreOnly && !isSurfacedKeyBroadcast(b)) continue;
      items.push({ time: b.time, item: b });
    }
    return binMarkersByTime(items, period, width, { library });
  }
  function mergeCollidingBubbles(bubbles, makeBubble, gap = 7) {
    const list = [...bubbles];
    for (;;) {
      let pair = -1, distance = Infinity;
      for (let i = 0; i < list.length - 1; i++) {
        if (list[i].end + gap > list[i + 1].left) {
          const d = list[i + 1].x - list[i].x;
          if (d < distance) { distance = d; pair = i; }
        }
      }
      if (pair < 0) break;
      list.splice(pair, 2, makeBubble([...list[pair].members, ...list[pair + 1].members]));
    }
    return list;
  }
  function titleMatchesCategoryAlias(rawTitle, category) {
    const txt = String(rawTitle || "");
    if (!txt || !category) return false;
    const canonCat = canonicalCategoryKey(category);
    const isSc1 = canonCat === canonicalCategoryKey("스타크래프트 : 리마스터");
    const isLol = canonCat === canonicalCategoryKey("리그 오브 레전드");
    const targetTxt = isSc1 ? txt.replace(sc2StripForSc1Re, " ") : (isLol ? txt.replace(lolWaitStripRe, " ") : txt);
    const normTxt = categoryKey(targetTxt);
    const lowerTxt = targetTxt.toLocaleLowerCase("ko-KR");
    const aliases = [...new Set([...categoryAliasesFor(category), ...String(category).split(/\s+/).filter(tok => tok.length >= 2 && !/^\d{4}$/.test(tok) && tok !== "FIFA" && tok !== "더" && tok !== "게임")])];
    for (const alias of aliases) {
      const cleanRaw = String(alias || "").trim();
      if (!cleanRaw) continue;
      if (IS_SHORT_ASCII_ALIAS_RE.test(cleanRaw)) {
        if (buildAsciiWordAliasRegex(cleanRaw).test(lowerTxt)) return true;
      } else if (cleanRaw.length <= 2) {
        const cleanAlias = cleanRaw.toLocaleLowerCase("ko-KR");
        let re = shortAliasRegexCache.get(cleanAlias);
        if (!re) {
          const esc = cleanAlias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const negTail = shortAliasExcludes[cleanAlias] || "";
          const tailAllowed = [shortAliasJosa, shortAliasAllowedCompounds[cleanAlias] || ""].filter(Boolean).join("|");
          re = new RegExp(`(?:^|[^가-힣a-z0-9])${esc}${negTail}(?:(?:${tailAllowed})(?=[^가-힣a-z0-9]|$)|[^가-힣a-z0-9]|$)`, "i");
          shortAliasRegexCache.set(cleanAlias, re);
        }
        if (re.test(lowerTxt)) return true;
      } else {
        const k = categoryKey(cleanRaw);
        if (k.length >= 2 && normTxt.includes(k)) return true;
      }
    }
    return false;
  }
  function videoMatchesActiveScope(video, b, imageContext = {}) {
    if (!video || !b) return true;
    const activeCat = String(imageContext?.activeCategory || "").trim();
    const activeEv = imageContext?.activeEvent || null;
    const activeEvId = String(activeEv?.id || imageContext?.activeEventId || "").trim();
    if (!activeCat && !activeEvId) return true;
    const nonTalkCats = (b?.categories || []).filter(c => c && c !== "talk");
    const nonTalkSegs = broadcastSegments(b).filter(s => s.category && s.category !== "talk");
    const isMulti = nonTalkCats.length > 1 || nonTalkSegs.length > 1;
    if (!isMulti) return true;

    const vTitle = String(video.title || "");
    const titleMatchedCats = nonTalkCats.filter(c => titleMatchesCategoryAlias(vTitle, c));
    const hasOwnCats = Array.isArray(video.ownCategories) && video.ownCategories.length > 0;
    const rawVCats = (video.categories || []).filter(c => c && c !== "talk");
    const ownNonTalkCats = hasOwnCats
      ? video.ownCategories.filter(c => c && c !== "talk")
      : (rawVCats.length > 0 && rawVCats.length < nonTalkCats.length ? rawVCats : titleMatchedCats);

    if (activeCat) {
      const targetKey = canonicalCategoryKey(activeCat);
      if (video.videoKind === "youtube_edit") {
        if (hasOwnCats || rawVCats.length < nonTalkCats.length) {
          return editMatchesCategory(video, { broadcastMap: new Map() }, activeCat);
        }
      }
      const matchesCatDirect = ownNonTalkCats.some(c => canonicalCategoryKey(c) === targetKey)
        || titleMatchesCategoryAlias(vTitle, activeCat);
      if (matchesCatDirect) return true;
      if (ownNonTalkCats.length > 0 || titleMatchedCats.length > 0) return false;
      const seg = nonTalkSegs.find(s => s.category && canonicalCategoryKey(s.category) === targetKey);
      if (seg && Number.isFinite(seg.startOffsetSec) && seg.startOffsetSec >= 3600
        && Number.isFinite(video.durationSeconds) && video.durationSeconds > 0
        && Number.isFinite(b.links?.vod?.durationSeconds) && b.links.vod.durationSeconds > 0) {
        const durRatio = Math.abs(video.durationSeconds - b.links.vod.durationSeconds) / Math.max(video.durationSeconds, b.links.vod.durationSeconds);
        if (durRatio <= 0.15 && seg.startOffsetSec >= video.durationSeconds - 300) return false;
      }
      return true;
    }

    if (activeEvId) {
      if ((video.topicActivityIds || []).includes(activeEvId)) return true;
      const matchingSegs = nonTalkSegs.filter(s => segmentMatchesEvent(s, activeEvId, activeEv));
      if (matchingSegs.length > 0 && matchingSegs.length < nonTalkSegs.length) {
        const matchCatKeys = new Set(matchingSegs.map(s => canonicalCategoryKey(s.category)).filter(Boolean));
        if (ownNonTalkCats.length > 0 || titleMatchedCats.length > 0) {
          const detected = ownNonTalkCats.length > 0 ? ownNonTalkCats : titleMatchedCats;
          return detected.some(c => matchCatKeys.has(canonicalCategoryKey(c)));
        }
      }
    }
    return true;
  }
  function resolveContextualVod(b, stateOrCtx = {}, eventMap = null) {
    if (!b) return null;
    const activeCat = String(stateOrCtx?.category || stateOrCtx?.activeCategory || "").trim();
    const activeEv = stateOrCtx?.activeEvent || (eventMap && stateOrCtx?.event ? eventMap.get(stateOrCtx.event) : null);
    const activeEvId = String(activeEv?.id || stateOrCtx?.event || stateOrCtx?.activeEventId || "").trim();
    if (!activeCat && !activeEvId) return null;
    const additional = Array.isArray(b.links?.additionalVods) ? b.links.additionalVods : [];
    if (!additional.length) return null;
    const nonTalkSegs = broadcastSegments(b).filter(s => s.category && s.category !== "talk");
    const targetKey = activeCat ? canonicalCategoryKey(activeCat) : "";
    const ctxSeg = activeCat
      ? nonTalkSegs.find(s => s.category && canonicalCategoryKey(s.category) === targetKey)
      : (activeEvId ? nonTalkSegs.find(s => segmentMatchesEvent(s, activeEvId, activeEv)) : null);
    const segTokens = ctxSeg?.title
      ? [...new Set(String(ctxSeg.title).toLocaleLowerCase("ko-KR").split(/[^가-힣a-z0-9]+/).filter(t => t.length >= 2))]
      : [];
    const scoreVod = vod => {
      const vt = String(vod?.title || "");
      if (!vt) return 0;
      const vtLow = vt.toLocaleLowerCase("ko-KR");
      const vtKey = categoryKey(vt);
      let sc = 0;
      if (activeCat) {
        if (vtKey.includes(categoryKey(activeCat))) sc += 12;
        else if (categoryAliasesFor(activeCat).some(a => a.length >= 2 && vtKey.includes(categoryKey(a)))) sc += 8;
        else if (titleMatchesCategoryAlias(vt, activeCat)) sc += 5;
      }
      if (activeEv && !activeCat) {
        const evTitle = String(activeEv.title || "").split(" · ")[0].trim();
        if (evTitle && vtKey.includes(categoryKey(evTitle))) sc += 10;
        for (const al of (activeEv.aliases || [])) {
          if (al && al.length >= 2 && vtKey.includes(categoryKey(al))) sc += 6;
        }
      }
      if (segTokens.length) {
        let hits = 0;
        for (const tok of segTokens) if (vtLow.includes(tok)) hits += 1;
        sc += Math.min(10, hits * 2);
      }
      return sc;
    };
    const primaryScore = b.links?.vod ? scoreVod(b.links.vod) : 0;
    let bestVod = null;
    let bestScore = primaryScore;
    for (const av of additional) {
      const s = scoreVod(av);
      if (s > bestScore && s >= 5) {
        bestScore = s;
        bestVod = av;
      }
    }
    return bestVod;
  }
  const YT_EDIT_SINGLE_SCOPES = new Set(["exact_start", "verified_source_vod", "inferred_episode", "vodmatch_interval", "single_day_broadcast", "record_link"]);
  const REPLAY_SHARED_SCOPES = new Set(["same_day_shared", "combined_day_broadcast", "date_only"]);
  const MEMBERS_ONLY_REPLAY_TITLE_RE = /\[\s*멤버십(?:\s*전용)?\s*\]|\(\s*멤버십\s*전용\s*\)|\bmembers[\s-]*only\b/i;
  function isDedicatedReplayThumbEligible(r, b) {
    if (!r || r.matchStatus === "held" || r.playbackStatus === "restricted" || r.playbackStatus === "members_only" || r.membershipOnly === true) return false;
    if (MEMBERS_ONLY_REPLAY_TITLE_RE.test(r.title || "")) return false;
    const streamer = (typeof lastActivePack !== "undefined" && lastActivePack?.streamer) || globalThis.DAYLINE_CHANNEL_PACK?.streamer || {};
    const vodChId = String(b?._vodChannelId || streamer.youtubeVodChannelId || "").trim();
    const mainChId = String(b?._mainChannelId || streamer.youtubeChannelId || "").trim();
    if (vodChId && vodChId !== mainChId && r.channelId && String(r.channelId).trim() !== vodChId) return false;
    return true;
  }
  function fallbackYoutubeReplayThumbUrl(b, imageContext = {}) {
    if (!b) return null;
    const isPrimarySingleDayCombinedReplay = r =>
      r.relationScope === "combined_day_broadcast"
      && !hasNonYoutubeBroadcastThumbnail(b, imageContext)
      && (!Array.isArray(r.broadcastDates) || r.broadcastDates.length <= 1)
      && !/【[^】]*\d{1,2}\.\d{1,2}(?:\s*\(\d+\))?\s*\+\s*\d{1,2}\b/.test(r.title || "")
      && Number.isFinite(b.durationSeconds) && Number.isFinite(r.durationSeconds) && r.durationSeconds > 0
      && b.durationSeconds >= r.durationSeconds * 0.5;
    const replays = (b.links?.youtubeReplays || [])
      .filter(r => isDedicatedReplayThumbEligible(r, b)
        && r.relationScope
        && ((!REPLAY_SHARED_SCOPES.has(r.relationScope) && r.attribution !== "same-day-unattributed")
          || isPrimarySingleDayCombinedReplay(r))
        && videoMatchesActiveScope(r, b, imageContext))
      .sort((a, c) => (Number(Boolean(c.exactClockVerified)) - Number(Boolean(a.exactClockVerified)))
        || ((c.metrics?.views?.value || 0) - (a.metrics?.views?.value || 0)));
    for (const r of replays) {
      const u = youtubeThumbUrl(r);
      if (u && isAllowedPublicImageUrl(u) && !imageContext?.failedImageUrls?.has(u)) return u;
    }
    return null;
  }
  function preferredBroadcastMedia(b, imageContext = {}) {
    if (!b) return null;
    const allowEditThumb = imageContext?.allowEditThumb === true;
    const activeCategory = String(imageContext?.activeCategory || "").trim();
    const activeEventId = String(imageContext?.activeEvent?.id || imageContext?.activeEventId || "").trim();
    const allowedYtUrl = v => {
      const u = youtubeThumbUrl(v);
      return u && isAllowedPublicImageUrl(u) && !imageContext?.failedImageUrls?.has(u) ? u : null;
    };
    const segVod = resolveContextualVod(b, imageContext);
    if (segVod && segVod !== b.links?.vod && segVod.thumbnailUrl && isAllowedPublicImageUrl(segVod.thumbnailUrl) && !imageContext?.failedImageUrls?.has(segVod.thumbnailUrl)) {
      const scopedCover = fallbackYoutubeReplayThumbUrl(b, imageContext);
      if (scopedCover && !hasNonYoutubeBroadcastThumbnail(b, imageContext)) {
        const replays = (b.links?.youtubeReplays || []).filter(r => youtubeThumbUrl(r) === scopedCover);
        return { thumbUrl: scopedCover, thumbSource: "youtube", sourceKind: "youtube_full_replay", video: replays[0] || null };
      }
      return { thumbUrl: segVod.thumbnailUrl, thumbSource: "chzzk", sourceKind: "chzzk_segment_vod", video: segVod };
    }
    // Default to confirmed 1:1 YouTube full replay covers across Period & Timeline unless explicitly opted out.
    if (imageContext?.preferYoutubeReplay !== false || !hasNonYoutubeBroadcastThumbnail(b, imageContext)) {
      const fallbackYt = fallbackYoutubeReplayThumbUrl(b, imageContext);
      if (fallbackYt) {
        const replays = (b.links?.youtubeReplays || []).filter(r => youtubeThumbUrl(r) === fallbackYt);
        return { thumbUrl: fallbackYt, thumbSource: "youtube", sourceKind: "youtube_full_replay", video: replays[0] || null };
      }
    }
    if (!allowEditThumb) return null;
    const isMultiGame = (b.categories || []).filter(c => c !== "talk").length > 1;
    const editMatchesActiveCat = e => activeCategory && editMatchesCategory(e, { broadcastMap: new Map() }, activeCategory);
    const edits = (b.links?.edits || [])
      .filter(e => e && e.matchStatus !== "held" && e.playbackStatus !== "restricted"
        && !isUnplayableDeadVideo(e) && !/하이라이트|핫클립/.test(e.title || "")
        && e.relationScope && YT_EDIT_SINGLE_SCOPES.has(e.relationScope)
        && e.attribution !== "multi-broadcast-shared"
        && (!((activeCategory || activeEventId) && isMultiGame) || videoMatchesActiveScope(e, b, imageContext)))
      .sort((a, c) => ((activeCategory && isMultiGame) ? (Number(editMatchesActiveCat(c)) - Number(editMatchesActiveCat(a))) : 0)
        || ((c.metrics?.views?.value || 0) - (a.metrics?.views?.value || 0)));
    for (const e of edits) {
      const u = allowedYtUrl(e);
      if (u) return { thumbUrl: u, thumbSource: "youtube", sourceKind: "youtube_edit", video: e };
    }
    return null;
  }
  function broadcastLandmarkMedia(b, scene, imageContext = {}) {
    if (!(scene && imageContext?.explicitScene)) {
      const pref = preferredBroadcastMedia(b, imageContext);
      if (pref?.thumbUrl) {
        const nativeUrl = imagePath(b.vodThumbnail, imageContext)
          || imagePath(thumbnailFor(b, scene, { ...imageContext, preferYoutubeReplay: false }), imageContext);
        return { thumbObj: null, thumbUrl: pref.thumbUrl, fallbackUrl: nativeUrl === pref.thumbUrl ? null : nativeUrl, thumbSource: "youtube", sourceKind: pref.sourceKind };
      }
    }
    const ytFallbackUrl = fallbackYoutubeReplayThumbUrl(b, imageContext);
    const thumbObj = thumbnailFor(b, scene, imageContext);
    if (thumbObj) {
      const p = imagePath(thumbObj, imageContext);
      const isNativeChzzk = (thumbObj.origin === "chzzk_original" || thumbObj.origin === "user_custom")
        || (!thumbObj.origin && !thumbObj.localPath && !isYoutubeCdnThumbUrl(p || ""));
      const thumbSource = isYoutubeCdnThumbUrl(p || "")
        ? "youtube"
        : (thumbObj.origin === "game_artwork" || (!thumbObj.origin && thumbObj.localPath) ? "artwork" : (isNativeChzzk ? "chzzk" : "artwork"));
      if (p) return { thumbObj, thumbUrl: p, fallbackUrl: thumbSource === "youtube" ? null : ytFallbackUrl, thumbSource };
    }
    const chzzkPlayable = b.links?.vod?.matchStatus === "verified" && b.links?.vod?.playbackStatus !== "restricted";
    const activeReplays = !chzzkPlayable
      ? (b.links?.youtubeReplays || []).filter(r => isDedicatedReplayThumbEligible(r, b) && r.relationScope !== "same_day_shared" && r.relationScope !== "date_only" && videoMatchesActiveScope(r, b, imageContext))
      : [];
    const linkedEditThumb = !chzzkPlayable
      ? youtubeThumbUrl((b.links?.edits || []).find(e => e && !isStandaloneVideo(e) && e.matchStatus !== "held" && e.playbackStatus !== "restricted" && !isUnplayableDeadVideo(e)
          && e.relationScope !== "same_day_shared" && e.relationScope !== "date_only"
          && e.attribution !== "same-day-unattributed" && e.attribution !== "multi-broadcast-shared"
          && (e.attribution === "single-broadcast-verified" || e.episodeVerified === true || e.intervalVerified === true || (Array.isArray(e.verifiedIntervals) && e.verifiedIntervals.length > 0))))
      : null;
    const urls = [
      b.vodThumbnail?.sourceUrl,
      b.thumbnail?.sourceUrl,
      youtubeThumbUrl(activeReplays[0]),
      linkedEditThumb,
      !chzzkPlayable ? b._bestLinkedShortThumbUrl : null
    ];
    for (const u of urls) {
      if (u && isAllowedPublicImageUrl(u) && !imageContext.failedImageUrls?.has(u)) {
        const isYt = u === youtubeThumbUrl(activeReplays[0]) || u === linkedEditThumb || u === b._bestLinkedShortThumbUrl || isYoutubeCdnThumbUrl(u);
        return { thumbObj: null, thumbUrl: u, fallbackUrl: isYt ? null : ytFallbackUrl, thumbSource: isYt ? "youtube" : "chzzk" };
      }
    }
    return { thumbObj: null, thumbUrl: null, fallbackUrl: null, thumbSource: null };
  }
  function broadcastReplayViewBreakdown(b) {
    const chzzkVals = [
      b?.metrics?.vodViews?.value,
      b?.metrics?.chzzkVodViews?.value
    ].filter(v => Number.isFinite(v) && v >= 0);
    const chzzkViews = chzzkVals.length ? Math.max(...chzzkVals) : null;
    const ytRepVals = (b?.links?.youtubeReplays || [])
      .filter(r =>
        r &&
        r.matchStatus !== "held" &&
        r.relationScope !== "same_day_shared" &&
        r.relationScope !== "combined_day_broadcast" &&
        r.attribution !== "same-day-unattributed" &&
        (
          !r.attribution ||
          r.usedForSelection === true ||
          r.attribution === "single-broadcast-verified" ||
          r.relationScope === "single_day_broadcast" ||
          r.relationScope === "duration_aligned_day_broadcast" ||
          r.relationScope === "category_aligned_day_broadcast" ||
          r.relationScope === "exact_start" ||
          r.relationScope === "record_link" ||
          r.relationScope === "vodmatch_replay"
        )
      )
      .map(r => r.metrics?.views?.value)
      .filter(v => Number.isFinite(v) && v >= 0);
    const ytReplayViews = ytRepVals.length ? Math.max(...ytRepVals) : null;
    const hasBoth = chzzkViews != null && chzzkViews > 0 && ytReplayViews != null && ytReplayViews > 0;
    const effectiveViews = hasBoth
      ? Math.round(Math.max(chzzkViews, ytReplayViews) + 0.35 * Math.min(chzzkViews, ytReplayViews))
      : Math.max(0, chzzkViews ?? 0, ytReplayViews ?? 0);
    const combinedRawViews = (chzzkViews ?? 0) + (ytReplayViews ?? 0);
    return { chzzkViews, ytReplayViews, hasBoth, effectiveViews, combinedRawViews };
  }
  function broadcastPureViews(b) {
    return broadcastReplayViewBreakdown(b).effectiveViews;
  }
  function broadcastMaxViews(b) {
    const vals = [
      b?.metrics?.vodViews?.value,
      b?.metrics?.chzzkVodViews?.value,
      b?.metrics?.editViews?.value,
      ...(b?.links?.youtubeReplays || []).filter(r => r.relationScope !== "same_day_shared").map(r => r.metrics?.views?.value),
      ...(b?.links?.edits || []).filter(e => e.attribution === "single-broadcast-verified").map(e => e.metrics?.views?.value)
    ].filter(v => Number.isFinite(v) && v >= 0);
    return vals.length ? Math.max(...vals) : 0;
  }
  function placeStaggeredLandmarkBubbles(entries, { safeWidth, bubbleWidth, gap, maxBubbles, rowCount = 2, period = null, isSelectedFn, standbyPenaltyFn, maxMemberDistancePx }) {
    if (!entries.length) return [];
    const rows = Math.max(1, Math.min(2, rowCount));
    const maxCount = Math.max(1, maxBubbles);
    const standbyPenalty = typeof standbyPenaltyFn === "function" ? standbyPenaltyFn : (() => 0);
    const enriched = entries.map(c => ({
      ...c,
      _isSel: Boolean(isSelectedFn(c)),
      _layoutScore: (isSelectedFn(c) ? 2000 : 0) + (Number(c._priorityBoost) || 0) + (Number(c._weight) || 0) - standbyPenalty(c),
      _monthKey: Number.isFinite(c.plotTime ?? c.time) ? D.iso(c.plotTime ?? c.time).slice(0, 7) : ""
    }));
    const monthChampions = new Set();
    if (period && period.days >= 120) {
      const byMonth = new Map();
      for (const item of enriched) {
        if (!item._monthKey) continue;
        const prev = byMonth.get(item._monthKey);
        if (!prev || item._layoutScore > prev._layoutScore || (item._layoutScore === prev._layoutScore && (item.maxViews || 0) > (prev.maxViews || 0))) {
          byMonth.set(item._monthKey, item);
        }
      }
      for (const champ of byMonth.values()) monthChampions.add(champ);
    }
    const rowPlaced = Array.from({ length: rows }, () => []);
    const fitsRow = (rIdx, left) => {
      const end = left + bubbleWidth;
      if (left < -0.5 || end > safeWidth + 0.5) return false;
      return !rowPlaced[rIdx].some(p => !(end + gap <= p.left || p.end + gap <= left));
    };
    const tryPlaceInRow = (rIdx, cand) => {
      const idealLeft = Math.max(0, Math.min(safeWidth - bubbleWidth, cand.x - bubbleWidth / 2));
      if (fitsRow(rIdx, idealLeft)) return idealLeft;
      const minElastic = Math.max(0, cand.x - bubbleWidth * 0.92);
      const maxElastic = Math.min(safeWidth - bubbleWidth, cand.x - bubbleWidth * 0.08);
      const tries = [idealLeft, minElastic, maxElastic];
      for (const p of rowPlaced[rIdx]) tries.push(p.end + gap, p.left - gap - bubbleWidth);
      let best = null, bestDist = Infinity;
      for (const tl of tries) {
        const cl = Math.max(0, Math.min(safeWidth - bubbleWidth, tl));
        if (cl < minElastic - 0.5 || cl > maxElastic + 0.5) continue;
        if (fitsRow(rIdx, cl)) {
          const d = Math.abs(cl - idealLeft);
          if (d < bestDist) { bestDist = d; best = cl; }
        }
      }
      return best;
    };
    const used = new Set();
    const placed = [];
    const pickBestRow = (cand, preferRow = -1) => {
      const order = preferRow >= 0 && preferRow < rows
        ? [preferRow, ...Array.from({ length: rows }, (_, i) => i).filter(i => i !== preferRow)]
        : [...Array.from({ length: rows }, (_, i) => i)].sort((a, b) => rowPlaced[a].length - rowPlaced[b].length);
      let chosen = null, bestShift = Infinity;
      for (const rIdx of order) {
        const left = tryPlaceInRow(rIdx, cand);
        if (left === null) continue;
        const shift = Math.abs(left + bubbleWidth / 2 - cand.x) + (preferRow >= 0 && rIdx !== preferRow ? 18 : 0);
        if (shift < bestShift) { bestShift = shift; chosen = { rIdx, left }; }
        if (shift < 8 && (preferRow < 0 || rIdx === preferRow)) break;
      }
      return chosen;
    };
    const monthOrdered = [...enriched].filter(c => c._isSel || monthChampions.has(c))
      .sort((a, b) => (Number(b._isSel) - Number(a._isSel)) || (a.x - b.x));
    let monthTurn = 0;
    for (const cand of monthOrdered) {
      if (placed.length >= maxCount && !cand._isSel) continue;
      if (used.has(cand)) continue;
      const hit = pickBestRow(cand, monthTurn % rows);
      if (hit) {
        const slot = { featured: cand, members: [cand], left: hit.left, end: hit.left + bubbleWidth, row: hit.rIdx };
        rowPlaced[hit.rIdx].push(slot);
        placed.push(slot);
        used.add(cand);
        monthTurn += 1;
      }
    }
    const rest = [...enriched].filter(c => !used.has(c)).sort((a, b) =>
      (Number(b._priorityBoost || 0) - Number(a._priorityBoost || 0))
      || (b._layoutScore - a._layoutScore)
      || ((b.maxViews || 0) - (a.maxViews || 0))
    );
    for (const cand of rest) {
      if (placed.length >= maxCount) break;
      const hit = pickBestRow(cand, -1);
      if (hit) {
        const slot = { featured: cand, members: [cand], left: hit.left, end: hit.left + bubbleWidth, row: hit.rIdx };
        rowPlaced[hit.rIdx].push(slot);
        placed.push(slot);
        used.add(cand);
      }
    }
    if (rows === 2 && rowPlaced[0].length === 0 && rowPlaced[1].length > 0) {
      for (const p of placed) p.row = 0;
    }
    placed.sort((a, b) => (a.row - b.row) || (a.left - b.left));
    const chosenPrimary = new Set(placed.map(p => p.featured));
    for (const cand of enriched) {
      if (chosenPrimary.has(cand) || !placed.length) continue;
      let bestP = null, bestDist = Infinity;
      for (const p of placed) {
        const withinRange = Number.isFinite(maxMemberDistancePx)
          ? Math.abs(cand.x - p.featured.x) <= maxMemberDistancePx
          : (cand.x >= p.left - 10 && cand.x <= p.end + 10);
        if (cand._isSel || withinRange) {
          const d = Math.abs(cand.x - p.featured.x);
          if (d < bestDist) { bestDist = d; bestP = p; }
        }
      }
      if (bestP) bestP.members.push(cand);
    }
    return placed;
  }
  function placeLandmarkBubbles(entries, { safeWidth, bubbleWidth, gap, maxBubbles, isSelectedFn, standbyPenaltyFn, maxMemberDistancePx }) {
    if (!entries.length) return [];
    const maxCount = Math.max(1, maxBubbles);
    const macroCount = Math.max(3, Math.min(maxCount, 10));
    const macroW = Math.max(1, safeWidth) / macroCount;
    const standbyPenalty = typeof standbyPenaltyFn === "function" ? standbyPenaltyFn : (() => 0);

    const enriched = entries.map(c => ({
      ...c,
      _isSel: Boolean(isSelectedFn(c)),
      _layoutScore: (isSelectedFn(c) ? 2000 : 0) + (Number(c._priorityBoost) || 0) + (Number(c._weight) || 0) - standbyPenalty(c),
      _macroIdx: Math.min(macroCount - 1, Math.max(0, Math.floor(c.x / macroW)))
    }));

    const macroChampions = new Set();
    for (let m = 0; m < macroCount; m++) {
      let best = null;
      for (const item of enriched) {
        if (item._macroIdx === m && (!best || item._layoutScore > best._layoutScore)) best = item;
      }
      if (best) macroChampions.add(best);
    }

    const ordered = [...enriched].sort((a, b) =>
      (Number(b._isSel) - Number(a._isSel))
      || (Number(macroChampions.has(b)) - Number(macroChampions.has(a)))
      || (b._layoutScore - a._layoutScore)
      || ((b.maxViews || 0) - (a.maxViews || 0))
    );

    const fitsWithoutCollision = (placedList, left) => {
      const end = left + bubbleWidth;
      if (left < -0.5 || end > safeWidth + 0.5) return false;
      return !placedList.some(p => !(end + gap <= p.left || p.end + gap <= left));
    };

    const tryFitElastic = (placedList, cand) => {
      const idealLeft = Math.max(0, Math.min(safeWidth - bubbleWidth, cand.x - bubbleWidth / 2));
      if (fitsWithoutCollision(placedList, idealLeft)) return idealLeft;
      const minElastic = Math.max(0, cand.x - bubbleWidth * 0.74);
      const maxElastic = Math.min(safeWidth - bubbleWidth, cand.x - bubbleWidth * 0.26);
      const candidatesLeft = [minElastic, maxElastic];
      for (const p of placedList) {
        candidatesLeft.push(p.end + gap, p.left - gap - bubbleWidth);
      }
      let chosenLeft = null, bestNudgeDist = Infinity;
      for (const tryLeft of candidatesLeft) {
        if (tryLeft < minElastic - 0.5 || tryLeft > maxElastic + 0.5) continue;
        const clampedLeft = Math.max(0, Math.min(safeWidth - bubbleWidth, tryLeft));
        if (fitsWithoutCollision(placedList, clampedLeft)) {
          const d = Math.abs(clampedLeft - idealLeft);
          if (d < bestNudgeDist) { bestNudgeDist = d; chosenLeft = clampedLeft; }
        }
      }
      return chosenLeft;
    };

    const placed = [];
    const used = new Set();
    const placedMacros = new Set();

    // Pass A: selected item + 1 champion per populated macro era so wide timelines do not starve middle months
    for (const cand of ordered) {
      if (!cand._isSel && !macroChampions.has(cand)) continue;
      if (!cand._isSel && placedMacros.has(cand._macroIdx)) continue;
      if (placed.length >= maxCount && !cand._isSel) continue;
      const chosenLeft = tryFitElastic(placed, cand);
      if (chosenLeft !== null) {
        placed.push({ featured: cand, members: [cand], left: chosenLeft, end: chosenLeft + bubbleWidth });
        used.add(cand);
        placedMacros.add(cand._macroIdx);
      }
    }

    // Pass B: wide-gap fill so adjacent empty months (e.g. March gap) receive their best available card
    const byScoreDesc = [...enriched].filter(c => !used.has(c)).sort((a, b) =>
      (b._layoutScore - a._layoutScore) || ((b.maxViews || 0) - (a.maxViews || 0))
    );
    while (placed.length < maxCount) {
      const sortedPlaced = [...placed].sort((a, b) => a.left - b.left);
      const intervals = [];
      if (!sortedPlaced.length) {
        intervals.push({ start: 0, end: safeWidth, hasLeft: false, hasRight: false });
      } else {
        intervals.push({ start: 0, end: sortedPlaced[0].left, hasLeft: false, hasRight: true });
        for (let i = 0; i < sortedPlaced.length - 1; i++) {
          intervals.push({ start: sortedPlaced[i].end, end: sortedPlaced[i + 1].left, hasLeft: true, hasRight: true });
        }
        intervals.push({ start: sortedPlaced.at(-1).end, end: safeWidth, hasLeft: true, hasRight: false });
      }
      intervals.sort((a, b) => (b.end - b.start) - (a.end - a.start));

      let filledGap = false;
      for (const iv of intervals) {
        const minL = iv.start + (iv.hasLeft ? gap : 0);
        const maxR = iv.end - (iv.hasRight ? gap : 0);
        if (maxR - minL < bubbleWidth) continue;
        for (const cand of byScoreDesc) {
          if (used.has(cand)) continue;
          const ideal = Math.max(0, Math.min(safeWidth - bubbleWidth, cand.x - bubbleWidth / 2));
          if (cand.x < iv.start - bubbleWidth * 0.25 || cand.x > iv.end + bubbleWidth * 0.25) continue;
          const chosenLeft = tryFitElastic(placed, cand);
          if (chosenLeft !== null && chosenLeft >= minL - 0.5 && chosenLeft + bubbleWidth <= maxR + 0.5) {
            placed.push({ featured: cand, members: [cand], left: chosenLeft, end: chosenLeft + bubbleWidth });
            used.add(cand);
            filledGap = true;
            break;
          } else if (ideal >= minL - 0.5 && ideal + bubbleWidth <= maxR + 0.5 && fitsWithoutCollision(placed, ideal)) {
            placed.push({ featured: cand, members: [cand], left: ideal, end: ideal + bubbleWidth });
            used.add(cand);
            filledGap = true;
            break;
          }
        }
        if (filledGap) break;
      }
      if (!filledGap) break;
    }

    // Pass C: fill any remaining non-colliding budget by descending score
    for (const cand of byScoreDesc) {
      if (placed.length >= maxCount) break;
      if (used.has(cand)) continue;
      const chosenLeft = tryFitElastic(placed, cand);
      if (chosenLeft !== null) {
        placed.push({ featured: cand, members: [cand], left: chosenLeft, end: chosenLeft + bubbleWidth });
        used.add(cand);
      }
    }

    const ensureEntryKinds = arguments[1]?.ensureEntryKinds;
    if (Array.isArray(ensureEntryKinds) && maxCount >= 2) {
      for (const reqKind of ensureEntryKinds) {
        if (placed.some(p => p.featured.entryKind === reqKind)) continue;
        const kindCands = ordered.filter(c => c.entryKind === reqKind && !used.has(c));
        let satisfied = false;
        if (placed.length < maxCount) {
          for (const kc of kindCands) {
            const left = tryFitElastic(placed, kc);
            if (left !== null) {
              placed.push({ featured: kc, members: [kc], left, end: left + bubbleWidth });
              used.add(kc);
              satisfied = true;
              break;
            }
          }
        }
        if (!satisfied && kindCands.length) {
          const kindCounts = new Map();
          for (const p of placed) {
            const k = p.featured.entryKind;
            kindCounts.set(k, (kindCounts.get(k) || 0) + 1);
          }
          const victims = placed
            .filter(p => !p.featured._isSel && (kindCounts.get(p.featured.entryKind) || 0) >= 2)
            .sort((a, b) => a.featured._layoutScore - b.featured._layoutScore);
          for (const kc of kindCands) {
            for (const victim of victims) {
              const others = placed.filter(p => p !== victim);
              const left = tryFitElastic(others, kc);
              if (left !== null) {
                placed.splice(placed.indexOf(victim), 1, { featured: kc, members: [kc], left, end: left + bubbleWidth });
                used.add(kc);
                satisfied = true;
                break;
              }
            }
            if (satisfied) break;
          }
        }
      }
    }

    placed.sort((a, b) => a.left - b.left);
    const chosenPrimary = new Set(placed.map(p => p.featured));
    for (const cand of enriched) {
      if (chosenPrimary.has(cand) || !placed.length) continue;
      let bestP = null, bestDist = Infinity;
      for (const p of placed) {
        const withinRange = Number.isFinite(maxMemberDistancePx)
          ? Math.abs(cand.x - p.featured.x) <= maxMemberDistancePx
          : (cand.x >= p.left - 10 && cand.x <= p.end + 10);
        if (cand._isSel || withinRange) {
          const d = Math.abs(cand.x - p.featured.x);
          if (d < bestDist) { bestDist = d; bestP = p; }
        }
      }
      if (bestP) bestP.members.push(cand);
    }
    return placed;
  }
  function supplementMapEraCoverage({
    records = [],
    allBroadcasts = null,
    edits = [],
    allEdits = null,
    totalEditCount = 0,
    isShortCohort = false,
    state = {},
    period,
    model = null,
    imageContext = {},
    mode = "combined",
  } = {}) {
    if (!period || !Number.isFinite(period.start) || Number(period.days) < 75 || state?.sceneOnly) {
      return { records: records || [], edits: edits || [] };
    }
    const canSuppReplays = mode !== "edit"
      && Array.isArray(allBroadcasts) && allBroadcasts.length > (records || []).length
      && !hasCustomReplayWeight(state) && !useAllReplaysInScope(state);
    const canSuppEdits = mode !== "replay"
      && Array.isArray(allEdits) && allEdits.length > (edits || []).length
      && !hasCustomEditWeight(state) && !useAllEditsInScope(state);
    if (!canSuppReplays && !canSuppEdits) {
      return { records: records || [], edits: edits || [] };
    }

    const endExcl = period.endExclusive ?? (period.end + D.DAY);
    const repFloor = replayScoreThreshold(58);
    const editFloor = isShortCohort ? shortScoreThreshold(58) : editScoreThreshold(58);
    const editMatcher = isShortCohort ? isSurfacedKeyShort : isSurfacedKeyEdit;
    const editWeightFn = isShortCohort ? shortKeyWeight : editKeyWeight;
    const corpusCount = totalEditCount || allEdits?.length || edits.length;

    const monthDays = new Map();
    for (let t = Math.floor(period.start / D.DAY) * D.DAY; t < endExcl; t += D.DAY) {
      const m = D.iso(t).slice(0, 7);
      monthDays.set(m, (monthDays.get(m) || 0) + 1);
    }

    const dispAll = (allEdits?.length || edits?.length)
      ? resolveEditDisplayMap(allEdits || edits, model || { broadcastMap: new Map() }, { activeEvent: imageContext?.activeEvent || null, period })
      : new Map();
    const editAnchor = e => {
      const k = e.videoId || e.id || e.url;
      const disp = k ? dispAll.get(k) : null;
      const dateStr = disp?.dateStr || e.publishedDate || "";
      const time = Number.isFinite(disp?.time) ? disp.time : D.day(dateStr);
      return {
        key: k,
        primaryId: disp?.primaryBroadcast?.id || "",
        time,
        month: Number.isFinite(time) ? D.iso(time).slice(0, 7) : "",
      };
    };

    const repOut = [...(records || [])];
    const editOut = [...(edits || [])];
    const repSeen = new Set(repOut.map(b => b.id));
    const editSeen = new Set(editOut.map(e => e.videoId || e.id || e.url).filter(Boolean));

    for (const [m, days] of monthDays.entries()) {
      const minTarget = days >= 18 ? 2 : (days >= 6 ? 1 : 0);
      if (!minTarget) continue;
      const existingTimes = [];
      const monthRepIds = new Set();
      if (mode !== "edit") {
        for (const b of repOut) {
          if (b.time + D.DAY / 2 < period.start || b.time + D.DAY / 2 >= endExcl) continue;
          if (D.iso(b.time).slice(0, 7) === m) {
            existingTimes.push(b.time);
            monthRepIds.add(b.id);
          }
        }
      }
      if (mode !== "replay") {
        for (const e of editOut) {
          const info = editAnchor(e);
          if (!Number.isFinite(info.time) || info.time + D.DAY / 2 < period.start || info.time + D.DAY / 2 >= endExcl) continue;
          if (info.month !== m) continue;
          if (mode === "combined" && info.primaryId && monthRepIds.has(info.primaryId)) continue;
          existingTimes.push(info.time);
        }
      }
      if (existingTimes.length >= minTarget) continue;

      const cands = [];
      if (canSuppReplays) {
        for (const b of allBroadcasts) {
          if (!b || repSeen.has(b.id)) continue;
          if (b.time + D.DAY / 2 < period.start || b.time + D.DAY / 2 >= endExcl) continue;
          if (D.iso(b.time).slice(0, 7) !== m) continue;
          if (!isSurfacedKeyBroadcast(b, repFloor)) continue;
          const scene = representativeScene(b, "");
          const hasThumb = Boolean(broadcastLandmarkMedia(b, scene, imageContext).thumbUrl);
          const w = replayKeyWeight(b);
          const norm = (w - repFloor) / Math.max(1, 99 - repFloor) + (hasThumb ? 0.04 : 0);
          cands.push({ kind: "replay", b, time: b.time, norm, views: broadcastPureViews(b) });
        }
      }
      if (canSuppEdits) {
        for (const e of allEdits) {
          const info = editAnchor(e);
          if (!info.key || editSeen.has(info.key)) continue;
          if (!Number.isFinite(info.time) || info.time + D.DAY / 2 < period.start || info.time + D.DAY / 2 >= endExcl) continue;
          if (info.month !== m) continue;
          if (!editMatcher(e, corpusCount, editFloor, false)) continue;
          const hasThumb = Boolean(youtubeThumbUrl(e));
          const w = editWeightFn(e);
          const norm = (w - editFloor) / Math.max(1, 99 - editFloor) + (hasThumb ? 0.04 : 0);
          cands.push({ kind: "edit", key: info.key, e, time: info.time, norm, views: e.metrics?.views?.value || 0 });
        }
      }
      cands.sort((a, c) => (c.norm - a.norm) || (c.views - a.views));
      let count = existingTimes.length;
      while (count < minTarget && cands.length) {
        let idx = cands.findIndex(c => existingTimes.every(et => Math.abs(et - c.time) >= 4 * D.DAY));
        if (idx < 0) idx = cands.findIndex(c => existingTimes.every(et => et !== c.time));
        if (idx < 0 && count === 0) idx = 0;
        if (idx < 0) break;
        const chosen = cands.splice(idx, 1)[0];
        existingTimes.push(chosen.time);
        count += 1;
        if (chosen.kind === "replay") {
          repSeen.add(chosen.b.id);
          repOut.push(chosen.b);
        } else {
          editSeen.add(chosen.key);
          editOut.push(chosen.e);
        }
      }
    }

    repOut.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
    return { records: repOut, edits: editOut };
  }
  function broadcastLayout(records, selectedId, sceneId, period, width, imageContext = {}) {
    const safeWidth=Math.max(1,width),gap=7;
    const endExcl = period.endExclusive ?? (period.end + D.DAY);
    const primaryCandidates=records.filter(b=>b.time+D.DAY/2>=period.start&&b.time+D.DAY/2<endExcl)
      .sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id));
    const candidates = imageContext?.allBroadcasts
      ? supplementMapEraCoverage({
          records: primaryCandidates,
          allBroadcasts: imageContext.allBroadcasts,
          state: imageContext.state || {},
          period,
          imageContext,
          mode: "replay",
        }).records
      : primaryCandidates;
    const maxBubbles = Math.max(4, Math.min(10, Math.floor(safeWidth / 102)));
    const bubbleWidth = candidates.length > 0 && candidates.length <= 6
      ? Math.max(96, Math.min(132, Math.floor(safeWidth / Math.max(4, candidates.length + 1)) || 114))
      : Math.max(86, Math.min(96, Math.floor(safeWidth / 11.2) || 92));
    const drawable = [];
    for (const b of candidates) {
      const scene = representativeScene(b, b.id === selectedId ? sceneId : "");
      const media = broadcastLandmarkMedia(b, scene, imageContext);
      if (!media.thumbUrl && b.id !== selectedId) continue;
      drawable.push({
        broadcast: b,
        scene,
        thumbObj: media.thumbObj,
        thumbUrl: media.thumbUrl,
        fallbackUrl: media.fallbackUrl || null,
        maxViews: broadcastPureViews(b),
        _weight: replayKeyWeight(b),
        x: position(b.time, period, true) * safeWidth / 100
      });
    }
    const { pvMed } = cohortReferenceMedians(null, candidates);
    const standbyCut = Math.max(40, pvMed * 2.5);
    const isStandby = c => (c.maxViews || 0) < standbyCut && Boolean(c.thumbUrl && /_01\.jpg(?:\?|$)/i.test(c.thumbUrl));
    const useStagger = Boolean(imageContext?.staggerRows && safeWidth >= 700 && drawable.length >= 6);
    const effMaxBubbles = useStagger ? Math.max(8, Math.min(12, Math.floor(safeWidth / 92))) : Math.min(maxBubbles, 11);
    const effBubbleWidth = useStagger ? Math.max(92, Math.min(112, Math.floor(safeWidth / 10.6) || 100)) : bubbleWidth;
    const placed = useStagger
      ? placeStaggeredLandmarkBubbles(drawable, {
        safeWidth,
        bubbleWidth: effBubbleWidth,
        gap: 8,
        maxBubbles: effMaxBubbles,
        rowCount: 2,
        period,
        isSelectedFn: c => c.broadcast.id === selectedId,
        standbyPenaltyFn: c => (isStandby(c) ? 7.5 : 0)
      })
      : placeLandmarkBubbles(drawable, {
        safeWidth,
        bubbleWidth: effBubbleWidth,
        gap,
        maxBubbles: effMaxBubbles,
        isSelectedFn: c => c.broadcast.id === selectedId,
        standbyPenaltyFn: c => (isStandby(c) ? 7.5 : 0)
      });
    const bubbles = placed.map(p => {
      const members = [...p.members].sort((a, b) => a.broadcast.time - b.broadcast.time || a.broadcast.id.localeCompare(b.broadcast.id));
      const effRec = item => (item?.hasUnifiedSignal && Number.isFinite(item?.unifiedRecommendationScore))
        ? item.unifiedRecommendationScore
        : (Number(item?.recommendationScore) || 0);
      const ordered = [...members].sort((a, b) =>
        Number(b.broadcast.id === selectedId) - Number(a.broadcast.id === selectedId)
        || (Number(Boolean(b.thumbUrl)) - Number(Boolean(a.thumbUrl)))
        || (Number(isStandby(a)) - Number(isStandby(b)))
        || (b._weight - a._weight)
        || (b.maxViews - a.maxViews)
        || (effRec(b.broadcast) - effRec(a.broadcast))
        || (a.broadcast.time - b.broadcast.time)
      );
      const featured = ordered[0];
      return {
        members,
        featured,
        firstX: members[0].x,
        lastX: members.at(-1).x,
        x: featured.x,
        left: p.left,
        width: effBubbleWidth,
        end: p.end,
        row: p.row || 0,
        group: members.length > 1,
        selected: members.some(c => c.broadcast.id === selectedId),
        thumbnail: featured.thumbObj,
        thumbUrl: featured.thumbUrl,
        fallbackUrl: featured.fallbackUrl || null,
        anchors: members.map(c => ({ id: c.broadcast.id, sceneId: c.scene?.id || "", x: c.x }))
      };
    });
    const sceneCandidates = placed.map(p => p.featured);
    const hasImages=bubbles.some(b=>b.thumbUrl||b.thumbnail),frameWidth=Math.max(68,effBubbleWidth-6),imageHeight=Math.round(frameWidth*9/16),cardHeight=hasImages?imageHeight+(useStagger?30:36):34;
    const rowCount = bubbles.length ? (Math.max(...bubbles.map(b => b.row || 0)) + 1) : 0;
    const rowGap = rowCount > 1 ? 6 : 0;
    for(const bubble of bubbles){bubble.imageHeight=bubble.thumbUrl?imageHeight:0;bubble.frameWidth=frameWidth;bubble.cardHeight=cardHeight;bubble.top=(bubble.row||0)*(cardHeight+rowGap);}
    const bubbleHeight = bubbles.length ? (rowCount * cardHeight + Math.max(0, rowCount - 1) * rowGap + 14) : 0;
    return {points:keyDateMarkers(candidates,period,safeWidth,false,imageContext.library),bubbles,sceneCandidates,
      sceneCount:sceneCandidates.reduce((n,c)=>n+scenes(c.broadcast).length,0),sceneOmitted:[],
      bubbleHeight,cardHeight,pointHeight:44,rows:rowCount,
      candidateCount:primaryCandidates.length,mappedBroadcastIds:candidates.map(b=>b.id),unplaced:0,maxPointSpan:32};
  }
  function editBubbleLayout(edits, selectedVideoId, period, width, model, imageContext = {}) {
    const safeWidth = Math.max(1, width), gap = 7;
    const endExcl = period.endExclusive ?? (period.end + D.DAY);
    const countEditsInPeriod = list => {
      const dm = resolveEditDisplayMap(list, model, { activeEvent: imageContext.activeEvent || null, period });
      let count = 0;
      for (const e of list || []) {
        const key = e.videoId || e.id || e.url;
        const disp = key ? dm.get(key) : null;
        const dateStr = disp?.dateStr || e.publishedDate || "";
        const time = Number.isFinite(disp?.time) ? disp.time : D.day(dateStr);
        if (Number.isFinite(time) && time + D.DAY / 2 >= period.start && time + D.DAY / 2 < endExcl) count += 1;
      }
      return count;
    };
    const primaryCount = countEditsInPeriod(edits);
    const mapEdits = imageContext?.allEdits
      ? supplementMapEraCoverage({
          edits,
          allEdits: imageContext.allEdits,
          totalEditCount: imageContext.totalEditCount || 0,
          isShortCohort: Boolean(imageContext.isShortCohort),
          state: imageContext.state || {},
          period,
          model,
          imageContext,
          mode: "edit",
        }).edits
      : (edits || []);
    const dispMap = resolveEditDisplayMap(mapEdits, model, { activeEvent: imageContext.activeEvent || null, period });
    const dated = [];
    const { editMed } = cohortReferenceMedians(model);
    for (const e of mapEdits) {
      if (isStandaloneVideo(e) && !(selectedVideoId && e.videoId === selectedVideoId)) continue;
      const key = e.videoId || e.id || e.url;
      const disp = key ? dispMap.get(key) : null;
      const primaryBroadcast = disp?.primaryBroadcast || null;
      const dateStr = disp?.dateStr || e.publishedDate || "";
      const time = Number.isFinite(disp?.time) ? disp.time : D.day(dateStr);
      if (!Number.isFinite(time) || time + D.DAY / 2 < period.start || time + D.DAY / 2 >= endExcl) continue;
      const plotTime = Number.isFinite(disp?.plotTime) ? disp.plotTime : time;
      const maxViews = Number.isFinite(e.metrics?.views?.matureValue)
        ? e.metrics.views.matureValue
        : (Number.isFinite(e.metrics?.views?.value) ? e.metrics.views.value : 0);
      const rawUrl = [youtubeThumbUrl(e)]
        .find(u => u && isAllowedPublicImageUrl(u) && !imageContext.failedImageUrls?.has(u)) || null;
      dated.push({ edit: e, primaryBroadcast, dateStr, time, plotTime, markerKey: e.videoId || e.id || dateStr, maxViews, thumbUrl: rawUrl, _weight: editKeyWeight(e) + maxViews / Math.max(50, editMed * 1.3) });
    }
    dated.sort((a, b) => (a.plotTime - b.plotTime) || (a.time - b.time) || (b.maxViews - a.maxViews) || String(a.edit.videoId || "").localeCompare(String(b.edit.videoId || "")));
    const maxBubbles = Math.max(4, Math.min(10, Math.floor(safeWidth / 102)));
    const bubbleWidth = dated.length > 0 && dated.length <= 6
      ? Math.max(96, Math.min(132, Math.floor(safeWidth / Math.max(4, dated.length + 1)) || 114))
      : Math.max(86, Math.min(96, Math.floor(safeWidth / 11.2) || 92));
    const candidates = dated
      .filter(c => c.thumbUrl || (selectedVideoId && c.edit.videoId === selectedVideoId))
      .map(c => ({
        ...c,
        x: position(c.plotTime ?? c.time, period, true) * safeWidth / 100
      }));
    const useStagger = Boolean(imageContext?.staggerRows && safeWidth >= 700 && candidates.length >= 6);
    const effMaxBubbles = useStagger ? Math.max(8, Math.min(12, Math.floor(safeWidth / 92))) : Math.min(maxBubbles, 11);
    const effBubbleWidth = useStagger ? Math.max(92, Math.min(112, Math.floor(safeWidth / 10.6) || 100)) : bubbleWidth;
    const placed = useStagger
      ? placeStaggeredLandmarkBubbles(candidates, {
        safeWidth,
        bubbleWidth: effBubbleWidth,
        gap: 8,
        maxBubbles: effMaxBubbles,
        rowCount: 2,
        period,
        isSelectedFn: c => Boolean(selectedVideoId && c.edit.videoId === selectedVideoId),
        standbyPenaltyFn: () => 0
      })
      : placeLandmarkBubbles(candidates, {
        safeWidth,
        bubbleWidth: effBubbleWidth,
        gap,
        maxBubbles: effMaxBubbles,
        isSelectedFn: c => Boolean(selectedVideoId && c.edit.videoId === selectedVideoId),
        standbyPenaltyFn: () => 0
      });
    const bubbles = placed.map(p => {
      const members = [...p.members].sort((a, b) => (a.plotTime - b.plotTime) || (a.time - b.time) || (b.maxViews - a.maxViews));
      const ordered = [...members].sort((a, b) =>
        Number(Boolean(selectedVideoId && b.edit.videoId === selectedVideoId)) - Number(Boolean(selectedVideoId && a.edit.videoId === selectedVideoId))
        || (Number(Boolean(b.thumbUrl)) - Number(Boolean(a.thumbUrl)))
        || (b._weight - a._weight)
        || (b.maxViews - a.maxViews)
        || ((Number(b.edit.editRecommendationScore) || 0) - (Number(a.edit.editRecommendationScore) || 0))
        || (a.time - b.time)
      );
      const featured = ordered[0];
      return {
        members,
        featured,
        firstX: members[0].x,
        lastX: members.at(-1).x,
        x: featured.x,
        left: p.left,
        width: effBubbleWidth,
        end: p.end,
        row: p.row || 0,
        group: members.length > 1,
        selected: Boolean(selectedVideoId && members.some(c => c.edit.videoId === selectedVideoId)),
        thumbnail: null,
        thumbUrl: featured.thumbUrl,
        anchors: members.map(c => ({ id: c.primaryBroadcast?.id || "", videoId: c.edit.videoId || "", x: c.x }))
      };
    });
    const hasImages = bubbles.some(b => b.thumbUrl), frameWidth = Math.max(68, effBubbleWidth - 6), imageHeight = Math.round(frameWidth * 9 / 16), cardHeight = hasImages ? imageHeight + (useStagger ? 30 : 36) : 34;
    const rowCount = bubbles.length ? (Math.max(...bubbles.map(b => b.row || 0)) + 1) : 0;
    const rowGap = rowCount > 1 ? 6 : 0;
    for (const bubble of bubbles) {
      bubble.imageHeight = bubble.thumbUrl ? imageHeight : 0;
      bubble.frameWidth = frameWidth;
      bubble.cardHeight = cardHeight;
      bubble.top = (bubble.row || 0) * (cardHeight + rowGap);
    }
    const bubbleHeight = bubbles.length ? (rowCount * cardHeight + Math.max(0, rowCount - 1) * rowGap + 14) : 0;
    const points = binMarkersByTime(
      dated.map(c => ({ time: c.time, plotTime: c.plotTime, markerKey: c.markerKey, item: c })),
      period,
      safeWidth,
      { splitSubDay: period.days <= 40, library: imageContext.library }
    );
    return {
      points,
      bubbles,
      editCandidates: placed.map(p => p.featured),
      bubbleHeight,
      cardHeight,
      pointHeight: 44,
      rows: rowCount,
      candidateCount: primaryCount,
      mappedBroadcastIds: dated.map(c => c.primaryBroadcast?.id).filter(Boolean)
    };
  }
  function combinedMapLayout(records, edits, state, period, width, model, imageContext = {}) {
    const safeWidth = Math.max(1, width), gap = 18;
    const endExcl = period.endExclusive ?? (period.end + D.DAY);
    const selectedId = state?.selected || "";
    const selectedVideoId = state?.focusedVideo || "";
    const sceneId = state?.scene || "";

    const primaryBroadcasts = (records || [])
      .filter(b => b.time + D.DAY / 2 >= period.start && b.time + D.DAY / 2 < endExcl)
      .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
    const supplemented = (imageContext?.allBroadcasts || imageContext?.allEdits)
      ? supplementMapEraCoverage({
          records: primaryBroadcasts,
          allBroadcasts: imageContext.allBroadcasts || null,
          edits: edits || [],
          allEdits: imageContext.allEdits || null,
          totalEditCount: imageContext.totalEditCount || 0,
          state: imageContext.state || state || {},
          period,
          model,
          imageContext,
          mode: "combined",
        })
      : { records: primaryBroadcasts, edits: edits || [] };
    const broadcastCandidates = supplemented.records;
    const mapEdits = supplemented.edits;
    const isStandby = () => false;
    const replayDrawable = [];
    for (const b of broadcastCandidates) {
      const scene = representativeScene(b, b.id === selectedId ? sceneId : "");
      const media = broadcastLandmarkMedia(b, scene, imageContext);
      if (!media.thumbUrl && b.id !== selectedId) continue;
      replayDrawable.push({
        entryKind: "replay",
        broadcast: b,
        scene,
        thumbObj: media.thumbObj,
        thumbUrl: media.thumbUrl,
        fallbackUrl: media.fallbackUrl || null,
        hasYoutubeThumb: media.thumbSource === "youtube",
        time: b.time,
        plotTime: b.time,
        markerKey: b.id,
        maxViews: broadcastPureViews(b),
        rawKeyWeight: replayKeyWeight(b),
        x: position(b.time, period, true) * safeWidth / 100
      });
    }

    const dispMap = resolveEditDisplayMap(mapEdits, model, { activeEvent: imageContext.activeEvent || null, period });
    const primaryEditSet = new Set(edits || []);
    let primaryEditCount = 0;
    const editDrawable = [];
    for (const e of mapEdits) {
      if (isStandaloneVideo(e) && !(selectedVideoId && e.videoId === selectedVideoId)) continue;
      const key = e.videoId || e.id || e.url;
      const disp = key ? dispMap.get(key) : null;
      const primaryBroadcast = disp?.primaryBroadcast || null;
      const dateStr = disp?.dateStr || e.publishedDate || "";
      const time = Number.isFinite(disp?.time) ? disp.time : D.day(dateStr);
      if (!Number.isFinite(time) || time + D.DAY / 2 < period.start || time + D.DAY / 2 >= endExcl) continue;
      if (primaryEditSet.has(e)) primaryEditCount += 1;
      const plotTime = Number.isFinite(disp?.plotTime) ? disp.plotTime : time;
      const maxViews = Number.isFinite(e.metrics?.views?.value) ? e.metrics.views.value : 0;
      const thumbUrl = [youtubeThumbUrl(e)]
        .find(u => u && isAllowedPublicImageUrl(u) && !imageContext.failedImageUrls?.has(u)) || null;
      if (!thumbUrl && !(selectedVideoId && e.videoId === selectedVideoId)) continue;
      editDrawable.push({
        entryKind: "youtube",
        edit: e,
        primaryBroadcast,
        dateStr,
        time,
        plotTime,
        markerKey: e.videoId || e.id || dateStr,
        maxViews,
        thumbUrl,
        hasYoutubeThumb: Boolean(thumbUrl),
        rawKeyWeight: editKeyWeight(e),
        x: position(plotTime, period, true) * safeWidth / 100
      });
    }

    const applyPlatformNorm = list => {
      const sorted = [...list].sort((a, b) => (b.rawKeyWeight - a.rawKeyWeight) || (b.maxViews - a.maxViews));
      const n = sorted.length;
      sorted.forEach((item, idx) => {
        const pctRank = n > 1 ? (1 - idx / (n - 1)) : 1;
        item._weight = 0.62 * item.rawKeyWeight + 38 * pctRank;
      });
    };
    applyPlatformNorm(replayDrawable);
    applyPlatformNorm(editDrawable);

    const totalCandidates = primaryBroadcasts.length + primaryEditCount;
    const maxBubbles = Math.max(3, Math.min(6, Math.floor(safeWidth / 172)));
    const bubbleWidth = (replayDrawable.length + editDrawable.length) > 0 && (replayDrawable.length + editDrawable.length) <= 4
      ? Math.max(104, Math.min(132, Math.floor((safeWidth - gap * 4) / 4.4) || 114))
      : Math.max(96, Math.min(116, Math.floor((safeWidth - gap * maxBubbles) / (maxBubbles + 0.6)) || 104));

    if (editDrawable.length > 0) {
      const replayQuota = replayDrawable.length > 0 ? Math.min(replayDrawable.length, Math.max(2, Math.floor(maxBubbles / 3))) : 0;
      const editQuota = Math.max(2, maxBubbles - replayQuota);
      const boostSpread = (list, quota, baseBoost) => {
        if (quota <= 0) return [];
        const ranked = [...list].sort((a, b) => (b._weight - a._weight) || (b.maxViews - a.maxViews));
        const pickedXs = [];
        for (const item of ranked) {
          if (pickedXs.length >= quota) break;
          if (pickedXs.some(px => Math.abs(px - item.x) < bubbleWidth + gap)) continue;
          item._priorityBoost = Math.max(item._priorityBoost || 0, baseBoost);
          pickedXs.push(item.x);
        }
        return pickedXs;
      };
      // Gentle tie-breaker boosts keep top replays & edits balanced within each macro era without crowding out middle months.
      boostSpread(replayDrawable, replayQuota, 16);
      const { editMed } = cohortReferenceMedians(model, records);
      const landmarkEditCut = Math.max(
        60,
        Number(model?.editCohortBounds?.p88Views) > 0 ? model.editCohortBounds.p88Views * 1.8 : editMed * 4.0
      );
      for (const item of editDrawable) {
        if ((item.maxViews || 0) >= landmarkEditCut) item._priorityBoost = Math.max(item._priorityBoost || 0, 12);
      }
      boostSpread(editDrawable, editQuota, 10);
    }

    const combined = [...replayDrawable, ...editDrawable].sort((a, b) =>
      ((a.plotTime ?? a.time) - (b.plotTime ?? b.time)) || (b._weight - a._weight)
    );
    const isItemSelected = c => c.entryKind === "youtube"
      ? Boolean(selectedVideoId && c.edit.videoId === selectedVideoId)
      : Boolean(!selectedVideoId && state?.explicitSelected && c.broadcast.id === selectedId);

    const useStagger = Boolean(imageContext?.staggerRows && safeWidth >= 700 && combined.length >= 6);
    const effMaxBubbles = useStagger ? Math.max(8, Math.min(12, Math.floor(safeWidth / 92))) : maxBubbles;
    const effBubbleWidth = useStagger ? Math.max(92, Math.min(112, Math.floor(safeWidth / 10.6) || 100)) : bubbleWidth;
    const placed = useStagger
      ? placeStaggeredLandmarkBubbles(combined, {
        safeWidth,
        bubbleWidth: effBubbleWidth,
        gap: 8,
        maxBubbles: effMaxBubbles,
        rowCount: 2,
        period,
        maxMemberDistancePx: Math.min(18, Math.round(effBubbleWidth * 0.18)),
        isSelectedFn: isItemSelected
      })
      : placeLandmarkBubbles(combined, {
        safeWidth,
        bubbleWidth: effBubbleWidth,
        gap,
        maxBubbles: effMaxBubbles,
        maxMemberDistancePx: Math.min(18, Math.round(effBubbleWidth * 0.18)),
        isSelectedFn: isItemSelected,
        ensureEntryKinds: replayDrawable.length > 0 && editDrawable.length > 0 ? ["replay", "youtube"] : null
      });

    const bubbles = placed.map(p => {
      const broadcastIdOf = c => c.entryKind === "youtube" ? (c.primaryBroadcast?.id || "") : (c.broadcast?.id || "");
      const uniqueMemberKeyOf = c => c.entryKind === "youtube"
        ? `yt:${c.edit?.videoId || c.edit?.id || c.edit?.url || ""}`
        : `b:${c.broadcast?.id || ""}`;
      const ordered = [...p.members].sort((a, b) =>
        (Number(isItemSelected(b)) - Number(isItemSelected(a)))
        || ((b._priorityBoost || 0) - (a._priorityBoost || 0))
        || (Number(Boolean(b.thumbUrl)) - Number(Boolean(a.thumbUrl)))
        || (broadcastIdOf(a) && broadcastIdOf(a) === broadcastIdOf(b) ? (Number(Boolean(b.hasYoutubeThumb)) - Number(Boolean(a.hasYoutubeThumb))) : 0)
        || (Number(a.entryKind === "replay" && isStandby(a)) - Number(b.entryKind === "replay" && isStandby(b)))
        || (b._weight - a._weight)
        || (b.maxViews - a.maxViews)
        || (a.time - b.time)
      );
      const featured = ordered[0];
      const seenMemberKeys = new Set();
      const deduped = [];
      for (const m of ordered) {
        const mKey = uniqueMemberKeyOf(m);
        if (mKey && seenMemberKeys.has(mKey)) continue;
        if (mKey) seenMemberKeys.add(mKey);
        deduped.push(m);
      }
      const members = deduped.sort((a, b) => ((a.plotTime ?? a.time) - (b.plotTime ?? b.time)) || (b._weight - a._weight));
      return {
        members,
        featured,
        firstX: members[0].x,
        lastX: members.at(-1).x,
        x: featured.x,
        left: p.left,
        width: effBubbleWidth,
        end: p.end,
        row: p.row || 0,
        group: members.length > 1,
        selected: members.some(isItemSelected),
        thumbnail: featured.thumbObj || null,
        thumbUrl: featured.thumbUrl,
        fallbackUrl: featured.fallbackUrl || null,
        anchors: members.map(c => ({
          id: c.entryKind === "youtube" ? (c.primaryBroadcast?.id || "") : c.broadcast.id,
          videoId: c.entryKind === "youtube" ? (c.edit.videoId || "") : "",
          x: c.x
        }))
      };
    });

    const hasImages = bubbles.some(b => b.thumbUrl || b.thumbnail);
    const frameWidth = Math.max(68, effBubbleWidth - 6);
    const imageHeight = Math.round(frameWidth * 9 / 16);
    const cardHeight = hasImages ? imageHeight + (useStagger ? 30 : 36) : 34;
    const rowCount = bubbles.length ? (Math.max(...bubbles.map(b => b.row || 0)) + 1) : 0;
    const rowGap = rowCount > 1 ? 6 : 0;
    for (const bubble of bubbles) {
      bubble.imageHeight = bubble.thumbUrl ? imageHeight : 0;
      bubble.frameWidth = frameWidth;
      bubble.cardHeight = cardHeight;
      bubble.top = (bubble.row || 0) * (cardHeight + rowGap);
    }
    const bubbleHeight = bubbles.length ? (rowCount * cardHeight + Math.max(0, rowCount - 1) * rowGap + 14) : 0;

    const editCoveredBroadcastIds = new Set(editDrawable.map(c => c.primaryBroadcast?.id).filter(Boolean));
    const filteredReplayPoints = broadcastCandidates.filter(b => !editCoveredBroadcastIds.has(b.id));
    const pointEntries = [
      ...filteredReplayPoints.map(b => ({ time: b.time, plotTime: b.time, markerKey: b.id, item: { entryKind: "replay", broadcast: b, time: b.time, plotTime: b.time } })),
      ...editDrawable.map(c => ({ time: c.time, plotTime: c.plotTime, markerKey: `yt:${c.markerKey}`, item: c }))
    ];
    const points = binMarkersByTime(pointEntries, period, safeWidth, { splitSubDay: period.days <= 40, library: imageContext.library });
    return {
      points,
      bubbles,
      bubbleHeight,
      cardHeight,
      pointHeight: 44,
      rows: rowCount,
      candidateCount: totalCandidates,
      replayCount: primaryBroadcasts.length,
      editCount: primaryEditCount,
      mappedBroadcastIds: [...new Set([
        ...broadcastCandidates.map(b => b.id),
        ...editDrawable.map(c => c.primaryBroadcast?.id).filter(Boolean)
      ])]
    };
  }
  function missingRanges(days, period, width) {
    const end=period.endExclusive??period.end+D.DAY,ranges=[];
    for(const day of days){if(day.value!==null)continue;const start=Math.max(period.start,D.day(day.date)),stop=Math.min(end,D.day(day.date)+D.DAY);
      if(stop<=start)continue;const last=ranges.at(-1);
      if(last&&Math.abs(last.endExclusive-start)<1){last.endExclusive=stop;last.days++;}
      else ranges.push({start,endExclusive:stop,days:1});
    }
    return ranges.map(r=>({...r,left:position(r.start,period)*width/100,width:(r.endExclusive-r.start)/(end-period.start)*width}));
  }
  function relationFor(catalog, input = {}) {
    const requested = new Set(input.broadcastIds || []), events = new Set(input.eventIds || []);
    const matches = catalog.filter(b => requested.has(b.id) || (b.eventIds || []).some(id => events.has(id)));
    return { broadcastIds: matches.map(b => b.id), eventIds: events.size ? [...events] : [...new Set(matches.flatMap(b => b.eventIds || []))], activitySource: events.size > 0 };
  }
  function activityRelationIds(catalog, event, range) {
    return catalog.filter(b => {
      if (!(b.eventIds || []).includes(event.id)) return false;
      let dates = (b.activityObservations || []).filter(o => o.eventId === event.id && Number.isFinite(D.day(o.activityDate))).map(o => o.activityDate);
      if (!dates.length && D.validTimestamp(event.confirmedParticipationStartedAt) && D.validTimestamp(b.startedAt)
          && Number.isFinite(event.confirmedParticipationOffsetSeconds)
          && Math.abs(Date.parse(b.startedAt) + event.confirmedParticipationOffsetSeconds * 1000 - Date.parse(event.confirmedParticipationStartedAt)) < 1000) {
        dates = [D.iso(D.kstDay(event.confirmedParticipationStartedAt))];
      }
      if (range.sourceBroadcastId) return range.sourceBroadcastId === b.id;
      if (!dates.length) dates = [D.iso(Number.isFinite(b.time) ? b.time : D.broadcastDay(b))];
      return dates.some(date => date >= range.startDate && date <= range.endDate);
    }).map(b => b.id);
  }
  function position(time, period, centered = false) {
    const days = period.days || (((period.endExclusive ?? (period.end + D.DAY)) - period.start) / D.DAY) || 1;
    return ((time - period.start) / D.DAY + (centered ? .5 : 0)) / days * 100;
  }
  function axisTicks(period, width) {
    const candidates = [], ticks = [period.start], minGap = 56;
    if (period.days <= 31) {
      for (let t = period.start + 7 * D.DAY; t < period.end; t += 7 * D.DAY) candidates.push(t);
    } else {
      const d = new Date(D.monthStart(period.start)); d.setUTCMonth(d.getUTCMonth() + 1);
      while (d.getTime() < period.end) { candidates.push(d.getTime()); d.setUTCMonth(d.getUTCMonth() + 1); }
    }
    for (const time of candidates) {
      if ((time - ticks.at(-1)) / D.DAY / period.days * width >= minGap
          && (period.end - time) / D.DAY / period.days * width >= minGap) ticks.push(time);
    }
    if (period.end !== period.start) ticks.push(period.end);
    return ticks;
  }
  function isWutheringStoryEvent(event, model = null) {
    const storyRules = taxObj(model, "storyActivityRules");
    const primary = Object.entries(storyRules).find(([, r]) => r?.isPrimaryStory)?.[0] || "";
    if (primary) return event?.id === primary;
    return false;
  }
  function classifyTopicGroup(ev, model = null) {
    if (!ev) return "server_tournament";
    const storyIds = taxSet(model, "timelineStoryEventIds");
    const canonCollabs = taxSet(model, "canonicalCollabIds");
    const derivedCollabs = taxSet(model, "derivedCollabIds");
    if (model && (ev.isWatchparty || ev.activityType === "watchparty")) return "watchparty";
    if (storyIds.has(ev.id) || ev.activityType === "story" || ev.type === "story" || ev.kind === "스토리" || Boolean(ev.isStory)) return "story";
    if (model && ev.activityType === "event") return "event";
    if (ev.activityType === "collab" || canonCollabs.has(ev.id) || derivedCollabs.has(ev.id)) return "collab";
    return "server_tournament";
  }
  function sortSegmentsChronologically(list) {
    if (!Array.isArray(list) || list.length < 2) return list;
    const n = list.length;
    const eff = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = list[i]?.startOffsetSec;
      eff[i] = Number.isFinite(v) && v >= 0 ? v : null;
    }
    for (let i = 0; i < n; i++) {
      if (eff[i] !== null) continue;
      let prev = null;
      for (let p = i - 1; p >= 0; p--) { if (eff[p] !== null) { prev = eff[p]; break; } }
      let next = null;
      for (let q = i + 1; q < n; q++) { if (eff[q] !== null) { next = eff[q]; break; } }
      if (prev === null && next !== null) {
        eff[i] = next >= 600 ? 0 : 999999 + i;
      } else if (prev !== null && next !== null && next >= prev) {
        eff[i] = prev + (next - prev) * ((i + 1) / (n + 1));
      } else if (prev !== null) {
        eff[i] = prev + 999999 + i;
      } else {
        eff[i] = 999999 + i;
      }
    }
    return list
      .map((seg, idx) => ({ seg, key: eff[idx], idx }))
      .sort((a, c) => (a.key - c.key) || (a.idx - c.idx))
      .map(x => x.seg);
  }
  function broadcastSegments(b) {
    if (!b) return [];
    const rawList = (Array.isArray(b.contentSegments) && b.contentSegments.length)
      ? b.contentSegments
      : (Array.isArray(b.contentChanges) ? b.contentChanges : []).filter(ch => ch?.category && ch.category !== "talk").map(ch => ({
          category: ch.category,
          eventIds: [],
          title: String(ch.title || "").trim(),
          startOffsetSec: Number.isFinite(ch.startOffsetSec) ? ch.startOffsetSec : null,
          durationSec: Number.isFinite(ch.durationSec) ? ch.durationSec : null,
          source: "change"
        }));
    const nonTalkBroadcastCats = [...new Set((Array.isArray(b.categories) ? b.categories : []).filter(c => c && c !== "talk").map(c => canonicalCategoryKey(c)))];
    const deduped = [];
    for (const rawSeg of rawList) {
      if (!rawSeg) continue;
      const cat = String(rawSeg.category || "").trim();
      const catKey = cat ? canonicalCategoryKey(cat) : "";
      const titleText = String(rawSeg.title || "").trim();
      const normT = categoryKey(titleText);
      const evIds = Array.isArray(rawSeg.eventIds) ? [...rawSeg.eventIds] : [];
      let existing = catKey ? deduped.find(s => s.category && canonicalCategoryKey(s.category) === catKey) : null;
      if (!existing && !catKey && deduped.length > 0) {
        existing = deduped.find(s => {
          const st = categoryKey(s.title || "");
          return Boolean(st && normT && (st.includes(normT) || normT.includes(st)));
        }) || (nonTalkBroadcastCats.length === 1 ? deduped.find(s => s.category && canonicalCategoryKey(s.category) === nonTalkBroadcastCats[0]) : null) || null;
      }
      if (existing) {
        if (!existing.title && titleText) existing.title = titleText;
        else if (titleText && existing.source === "change" && rawSeg.source === "clause") {
          existing.title = titleText;
          existing.source = "clause";
        }
        if (existing.startOffsetSec == null && Number.isFinite(rawSeg.startOffsetSec)) existing.startOffsetSec = Math.floor(rawSeg.startOffsetSec);
        if (!existing.durationSec && Number.isFinite(rawSeg.durationSec)) existing.durationSec = rawSeg.durationSec;
        if (!existing.editTitleHint && rawSeg.editTitleHint) existing.editTitleHint = rawSeg.editTitleHint;
        for (const eid of evIds) if (eid && !existing.eventIds.includes(eid)) existing.eventIds.push(eid);
      } else {
        deduped.push({
          ...rawSeg,
          category: cat,
          title: titleText,
          eventIds: [...new Set(evIds.filter(Boolean))],
          startOffsetSec: Number.isFinite(rawSeg.startOffsetSec) ? Math.floor(rawSeg.startOffsetSec) : null,
          durationSec: Number.isFinite(rawSeg.durationSec) ? rawSeg.durationSec : null,
        });
      }
    }
    // Backfill missing startOffsetSec from gameChapters or single-category verifiedIntervals
    for (const seg of deduped) {
      if (!seg.category || seg.category === "talk" || Number.isFinite(seg.startOffsetSec)) continue;
      const segKey = canonicalCategoryKey(seg.category);
      const chMatch = (b.gameChapters || []).find(ch => ch?.category && canonicalCategoryKey(ch.category) === segKey && Number.isFinite(ch?.offsetSeconds) && ch.offsetSeconds >= 0);
      if (chMatch) {
        seg.startOffsetSec = Math.floor(chMatch.offsetSeconds);
        continue;
      }
      const ivStarts = [];
      for (const ed of (b.links?.edits || [])) {
        if (!ed || ed.matchStatus === "held" || !Array.isArray(ed.verifiedIntervals) || !ed.verifiedIntervals.length) continue;
        const rawCats = [...new Set([...(ed.ownCategories || []), ...(ed.categories || [])].filter(c => c && c !== "talk").map(c => canonicalCategoryKey(c)))];
        if (rawCats.length === 1 && rawCats[0] === segKey) {
          for (const iv of ed.verifiedIntervals) {
            const sec = Number.isFinite(iv?.sourceSeekSec) ? iv.sourceSeekSec : (Number.isFinite(iv?.sourceStart) ? Math.floor(iv.sourceStart) : null);
            if (sec != null && sec >= 0) ivStarts.push(sec);
          }
        }
      }
      if (ivStarts.length) seg.startOffsetSec = Math.min(...ivStarts);
    }
    return sortSegmentsChronologically(deduped);
  }
  function isWatchpartySegmentTitle(txt) {
    const s = String(txt || "");
    if (!s) return false;
    if (DIRECT_GAMEPLAY_CUE_RE.test(s) && !GENERIC_WATCHPARTY_SEGMENT_RE.test(s)) return false;
    return GENERIC_WATCHPARTY_SEGMENT_RE.test(s) || (ESPORTS_MATCH_HEADER_RE.test(s) && !DIRECT_GAMEPLAY_CUE_RE.test(s));
  }
  function scoreSegmentForEvent(seg, evId, ev, model = null) {
    if (!seg || !evId) return 0;
    const t = String(seg.title || "");
    const cat = seg.category || "";
    const wpEventIds = taxSet(model, "watchpartyActivityIds");
    const isWpEvent = wpEventIds.has(evId) || /(?:watchparty|costream|watch)/i.test(evId) || GENERIC_WATCHPARTY_SEGMENT_RE.test(String(ev?.title || ""));
    if (!isWpEvent && isWatchpartySegmentTitle(t)) return 0;
    if (Array.isArray(seg.eventIds) && seg.eventIds.includes(evId)) return 100;
    if (ev?.category && cat && canonicalCategoryKey(cat) === canonicalCategoryKey(ev.category)) return 80;
    let score = 0;
    const foldedId = taxObj(model, "collabEventFoldMap")[evId] || evId;
    const compat = taxObj(model, "editCollabCompatRules")?.[foldedId] || taxObj(model, "editCollabCompatRules")?.[evId];
    if (compat) {
      const re = compileSafeRe(compat.titlePattern);
      const titleHit = Boolean(re && re.test(t));
      if (titleHit) score = Math.max(score, 70);
      else if (cat) {
        const cats = new Set([
          ...(compat.categories || []),
          ...(compat.extraCategories || []),
          ...(compat.useVarietyCollabCats ? (activePack(model).taxonomy?.varietyGameCollabCats || []) : []),
          ...(compat.useGonggemdongCats ? (activePack(model).taxonomy?.gonggemdongCats || []) : [])
        ]);
        if ([...cats].some(c => canonicalCategoryKey(c) === canonicalCategoryKey(cat))) {
          score = Math.max(score, re ? 15 : 45);
        }
      }
    }
    const segRule = taxObj(model, "segmentEventRules")?.[evId];
    if (segRule) {
      const re = compileSafeRe(segRule.titlePattern);
      if (re && re.test(t)) score = Math.max(score, 75);
      else if (cat && (Array.isArray(segRule.categories) ? segRule.categories : []).some(c => canonicalCategoryKey(c) === canonicalCategoryKey(cat))) {
        score = Math.max(score, re ? 15 : 40);
      }
    }
    return score;
  }
  function segmentMatchesEvent(seg, evId, ev, model = null) {
    return scoreSegmentForEvent(seg, evId, ev, model) > 0;
  }
  function findBestMatchingSegment(segs, evId, ev, model = null) {
    let best = null;
    let bestScore = 0;
    for (const s of segs) {
      const sc = scoreSegmentForEvent(s, evId, ev, model);
      if (sc > bestScore) {
        bestScore = sc;
        best = s;
      }
    }
    return best;
  }
  function formatOffsetHint(sec) {
    if (!Number.isFinite(sec) || sec < 60) return "";
    const m = Math.round(sec / 60);
    const h = Math.floor(m / 60), rem = m % 60;
    return h > 0 ? (rem > 0 ? `${h}시간 ${rem}분경 진행` : `${h}시간경 진행`) : `${m}분경 진행`;
  }
  function buildOrderedSegmentsMeta(nonTalkSegs, matchedSeg = null) {
    return nonTalkSegs.map((s, idx) => ({
      partIndex: idx + 1,
      totalParts: nonTalkSegs.length,
      category: s.category || "",
      categoryLabel: s.category ? categoryLabel(s.category) : "",
      title: String(s.title || (s.category ? categoryLabel(s.category) : "")).trim(),
      startOffsetSec: Number.isFinite(s.startOffsetSec) ? Math.floor(s.startOffsetSec) : null,
      editTitleHint: s.editTitleHint || "",
      isMatched: Boolean(matchedSeg && s === matchedSeg)
    }));
  }
  function contextualBroadcastCopy(b, baseCopy, state = {}, eventMap = null) {
    if (!b || !baseCopy) return baseCopy;
    const cat = String(state?.category || "").trim();
    const evId = String(state?.event || "").trim();
    const segs = broadcastSegments(b);
    const nonTalkCats = (b.categories || []).filter(c => c !== "talk");
    const nonTalkSegs = segs.filter(s => s.category !== "talk");
    const orderedBase = nonTalkSegs.length >= 2 ? buildOrderedSegmentsMeta(nonTalkSegs, null) : [];
    const withOrder = obj => (orderedBase.length >= 2 && !obj.orderedSegments ? { ...obj, orderedSegments: orderedBase } : obj);
    if (!cat && !evId) return withOrder(baseCopy);
    const isMultiContent = nonTalkSegs.length >= 2 || nonTalkCats.length >= 2 || Boolean(baseCopy.isWutheringStory);
    const storyRules = taxObj(null, "storyActivityRules");
    const primaryStoryEntry = Object.entries(storyRules).find(([, r]) => r?.isPrimaryStory) || null;
    const primaryStoryId = primaryStoryEntry?.[0] || "";
    const primaryStoryCategory = primaryStoryEntry?.[1]?.category || "";

    const formatFlowWatchLead = (matchedSeg, partIndex) => {
      const offsetHint = formatOffsetHint(matchedSeg?.startOffsetSec);
      if (nonTalkSegs.length >= 2) {
        const flowParts = nonTalkSegs.slice(0, 4).map((s, i) => {
          const nm = String(s.title || categoryLabel(s.category) || "").trim();
          const shortNm = nm.length > 22 ? nm.slice(0, 21) + "…" : nm;
          return s === matchedSeg ? `★ ${i + 1}부 ${shortNm}` : `${i + 1}부 ${shortNm}`;
        });
        return [partIndex ? `${partIndex}부` : "", offsetHint, `순서: ${flowParts.join(" → ")}`].filter(Boolean).join(" · ");
      }
      return offsetHint || baseCopy.watchLead;
    };

    if (cat) {
      if (!hasCategory(b, cat)) return withOrder(baseCopy);
      const targetKey = canonicalCategoryKey(cat);
      const isPrimaryStoryCat = Boolean(primaryStoryCategory && targetKey === canonicalCategoryKey(primaryStoryCategory));
      if (!isMultiContent && !(baseCopy.isWutheringStory && !isPrimaryStoryCat)) return withOrder(baseCopy);
      const seg = segs.find(s => s.category && canonicalCategoryKey(s.category) === targetKey) || null;
      if (isPrimaryStoryCat) return withOrder(baseCopy);
      const fallbackTitle = !baseCopy.isWutheringStory ? "" : (segs.find(s => !s.category || !primaryStoryCategory || canonicalCategoryKey(s.category) !== canonicalCategoryKey(primaryStoryCategory))?.title || categoryLabel(cat));
      const chosenTitle = String(seg?.title || fallbackTitle || "").trim();
      const orderedSegments = nonTalkSegs.length >= 2 ? buildOrderedSegmentsMeta(nonTalkSegs, seg) : [];
      const matchedIdx = seg ? nonTalkSegs.indexOf(seg) : -1;
      const partIndex = matchedIdx >= 0 ? matchedIdx + 1 : null;
      const segmentSeekSec = Number.isFinite(seg?.startOffsetSec) && seg.startOffsetSec >= 60 ? Math.floor(seg.startOffsetSec) : null;
      if (!chosenTitle || chosenTitle === baseCopy.title) {
        return {
          ...baseCopy,
          ...(orderedSegments.length >= 2 ? { orderedSegments } : {}),
          ...(segmentSeekSec != null ? { segmentSeekSec } : {}),
        };
      }
      return {
        ...baseCopy,
        title: chosenTitle,
        watchLead: formatFlowWatchLead(seg, partIndex) || baseCopy.watchLead,
        isWutheringStory: false,
        contextualSegment: seg ? { ...seg, partIndex, totalParts: nonTalkSegs.length } : null,
        ...(orderedSegments.length >= 2 ? { orderedSegments } : {}),
        ...(segmentSeekSec != null ? { segmentSeekSec } : {}),
      };
    }

    const ctxOverride = b.originalVodId ? curObj(null, "contextualBroadcastOverrides")?.[String(b.originalVodId)]?.[evId] : null;
    if (evId && evId !== primaryStoryId && (isMultiContent || Boolean(ctxOverride))) {
      const ev = eventMap?.get?.(evId) || null;
      const seg = findBestMatchingSegment(segs, evId, ev);
      const orderedSegments = nonTalkSegs.length >= 2 ? buildOrderedSegmentsMeta(nonTalkSegs, seg) : [];
      const matchedIdx = seg ? nonTalkSegs.indexOf(seg) : -1;
      const partIndex = matchedIdx >= 0 ? matchedIdx + 1 : null;
      const segmentSeekSec = Number.isFinite(seg?.startOffsetSec) && seg.startOffsetSec >= 60 ? Math.floor(seg.startOffsetSec) : null;
      const chosenTitle = String(seg?.title || "").trim();
      if (ctxOverride && (!chosenTitle || chosenTitle === baseCopy.title)) {
        return {
          ...baseCopy,
          title: ctxOverride.title || baseCopy.title,
          watchLead: ctxOverride.watchLead || formatFlowWatchLead(seg, partIndex) || baseCopy.watchLead,
          isWutheringStory: false,
          contextualSegment: seg ? { ...seg, partIndex, totalParts: nonTalkSegs.length } : null,
          ...(orderedSegments.length >= 2 ? { orderedSegments } : {}),
          ...(segmentSeekSec != null ? { segmentSeekSec } : {}),
        };
      }
      if (!chosenTitle || chosenTitle === baseCopy.title) {
        return {
          ...baseCopy,
          ...(orderedSegments.length >= 2 ? { orderedSegments } : {}),
          ...(segmentSeekSec != null ? { segmentSeekSec } : {}),
        };
      }
      return {
        ...baseCopy,
        title: chosenTitle,
        watchLead: formatFlowWatchLead(seg, partIndex) || baseCopy.watchLead,
        isWutheringStory: false,
        contextualSegment: seg ? { ...seg, partIndex, totalParts: nonTalkSegs.length } : null,
        ...(orderedSegments.length >= 2 ? { orderedSegments } : {}),
        ...(segmentSeekSec != null ? { segmentSeekSec } : {}),
      };
    }
    return withOrder(baseCopy);
  }
  function eventLayout(events, period, width, opts = {}) {
    // V4's event-level interval layout + dedicated single-line Wuthering Story track.
    const activeEventId = opts?.activeEventId || "";
    const visibleEvents = (events || []).filter(ev =>
      (!ev?.isDerivedCollab && !ev?.isSuppressedMicroCollab) || ev.id === activeEventId
    );
    const right=period.endExclusive??period.end+D.DAY,labelGap=10,externalGap=10;
    const textWidth=text=>[...text].reduce((n,c)=>n+(c===" "?5:c.charCodeAt(0)>255?14.5:8),0);
    const storyTextWidth=text=>[...text].reduce((n,c)=>n+(c===" "?3.5:c.charCodeAt(0)>255?12.2:6.5),0);
    const allGroups=visibleEvents.map(event=>{
      const ranges=event.ranges.filter(r=>r.end+D.DAY>period.start&&r.start<right).map(r=>{
        const clippedStart=Math.max(r.start,period.start),clippedEndExclusive=Math.min(r.end+D.DAY,right);
        const startPx=position(clippedStart,period)*width/100,endPx=position(clippedEndExclusive,period)*width/100;
        const single=r.start===r.end,anchor=position(r.start+D.DAY/2,period)*width/100;
        return {...r,clippedStart,clippedEndExclusive,clippedEnd:clippedEndExclusive-D.DAY,single,anchor,startPx,endPx,
          markStart:single?anchor-4:startPx,markEnd:single?anchor+4:endPx};
      });
      if(!ranges.length)return null;
      const isWuwaStory=isWutheringStoryEvent(event);
      const fullTitle=cleanActivityDisplayTitle(event.title, event.id, activePack());
      const storyShort = activePack()?.taxonomy?.storyActivityRules?.[event.id]?.shortLabel || "";
      const strippedStory = storyShort ? fullTitle.replace(new RegExp(`^${storyShort.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+`), "").trim() : fullTitle;
      const shortTitle=isWuwaStory ? (strippedStory || fullTitle) : fullTitle;
      const badge=isWuwaStory ? "" : activityScope(event).badge;
      const labelWidth=isWuwaStory
        ? Math.min(Math.max(44, Math.floor(width * 0.22)), Math.max(48, Math.min(114, Math.ceil(storyTextWidth(shortTitle) + 16))))
        : Math.min(Math.max(1,width-12),Math.max(88,Math.min(264,Math.ceil(textWidth(fullTitle)+10+(badge?textWidth(badge)+8:0)))));
      const startPx=Math.min(...ranges.map(r=>r.markStart)),endPx=Math.max(...ranges.map(r=>r.markEnd));
      const episodic=ranges.length>1&&ranges.every(r=>r.single);
      const single=ranges.length===1&&ranges[0].single,inside=!isWuwaStory&&ranges.length===1&&!single&&endPx-startPx>=labelWidth+14;
      let before=false,above=false,labelStart;
      if(isWuwaStory){
        if(endPx+labelGap+labelWidth<=width)labelStart=endPx+labelGap;
        else if(startPx-labelGap-labelWidth>=0){before=true;labelStart=startPx-labelGap-labelWidth;}
        else labelStart=Math.max(0,Math.min(width-labelWidth,(single?ranges[0].anchor:(startPx+endPx)/2)-labelWidth/2));
      }else if(inside)labelStart=startPx+8;
      else if(episodic){
        let gapStart=null;
        for(let i=0;i<ranges.length-1;i++){
          const cand=ranges[i].markEnd+6;
          if(cand+labelWidth<=ranges[i+1].markStart-6){gapStart=cand;break;}
        }
        if(gapStart!=null)labelStart=gapStart;
        else if(endPx+labelGap+labelWidth<=width)labelStart=endPx+labelGap;
        else if(startPx-labelGap-labelWidth>=0){before=true;labelStart=startPx-labelGap-labelWidth;}
        else{above=true;labelStart=Math.max(0,Math.min(width-labelWidth,(startPx+endPx-labelWidth)/2));}
      }else if(endPx+labelGap+labelWidth<=width)labelStart=endPx+labelGap;
      else if(startPx-labelGap-labelWidth>=0){before=true;labelStart=startPx-labelGap-labelWidth;}
      else{above=true;labelStart=Math.max(0,Math.min(width-labelWidth,(startPx+endPx-labelWidth)/2));}
      return {key:event.id,event,ranges,single,episodic,inside,above,before,isStoryTrack:isWuwaStory,shortTitle,labelWidth,labelStart,labelGap,
        start:Math.min(startPx,labelStart),end:Math.max(endPx,labelStart+labelWidth),startPx,endPx,
        anchor:single?ranges[0].anchor:(startPx+endPx)/2};
    }).filter(Boolean);

    const normalGroups=allGroups.filter(item=>!item.isStoryTrack);
    const wuwaGroups=allGroups.filter(item=>item.isStoryTrack).sort((a,b)=>a.anchor-b.anchor||a.key.localeCompare(b.key));
    const packedNormal=D.intervals(normalGroups.map(item=>({...item,end:item.end+externalGap})))
      .map(item=>({...item,end:item.end-externalGap,gap:externalGap}));
    if(!wuwaGroups.length)return packedNormal;

    const storyRow=packedNormal.length?Math.max(...packedNormal.map(item=>item.row))+1:0;
    const minPillGap=4;
    // Scale down pill widths proportionally only on cramped viewports so every milestone stays on 1 line with zero overlap.
    const rawTotalW=wuwaGroups.reduce((sum,it)=>sum+it.labelWidth,0)+(wuwaGroups.length-1)*minPillGap;
    const availW=Math.max(60,width-8);
    const scaleFactor=rawTotalW>availW?availW/rawTotalW:1;
    const placedStory=wuwaGroups.map(it=>{
      const w=scaleFactor<1?Math.max(38,Math.floor(it.labelWidth*scaleFactor)):it.labelWidth;
      const left=Math.max(0,Math.min(width-w,it.anchor-w/2));
      return {...it,labelWidth:w,labelStart:left,row:storyRow};
    });
    for(let i=1;i<placedStory.length;i++){
      const prev=placedStory[i-1];
      if(placedStory[i].labelStart<prev.labelStart+prev.labelWidth+minPillGap){
        placedStory[i].labelStart=prev.labelStart+prev.labelWidth+minPillGap;
      }
    }
    const overflow=(placedStory.at(-1).labelStart+placedStory.at(-1).labelWidth)-(width-2);
    if(overflow>0){
      placedStory.at(-1).labelStart=Math.max(0,placedStory.at(-1).labelStart-overflow);
      for(let i=placedStory.length-2;i>=0;i--){
        const maxRight=placedStory[i+1].labelStart-minPillGap;
        if(placedStory[i].labelStart+placedStory[i].labelWidth>maxRight){
          placedStory[i].labelStart=Math.max(0,maxRight-placedStory[i].labelWidth);
        }
      }
    }
    for(const it of placedStory){
      it.above=true;
      it.before=false;
      it.inside=false;
      it.start=Math.min(it.startPx,it.labelStart);
      it.end=Math.max(it.endPx,it.labelStart+it.labelWidth);
      it.gap=minPillGap;
    }
    return [...packedNormal,...placedStory];
  }
  function compactEvents(items) {
    // Compatibility for existing consumers: no row limit and no hidden activity fragments.
    const rows=Math.max(0,...items.map(item=>item.row+1));
    return {shown:items,omitted:[],rows,limit:rows};
  }
  function collectShorts(data, model, options = {}) {
    const raw = Array.isArray(data.shortCandidates) ? data.shortCandidates : [];
    const viewerCopyFn = options.viewerCopy || (b => ({ title: title(b), watchLead: b.whyWatch || b.whatHappened || "" }));
    const normalizeInterval = (iv, videoId, b) => ({
      ...iv,
      broadcastId: iv.broadcastId || b?.id || null,
      broadcastTitle: iv.broadcastTitle || (b ? viewerCopyFn(b).title : null),
      broadcastDate: iv.broadcastDate || b?.broadcastDate || null,
      editSeekSec: Number.isFinite(iv.editStart) ? seekSec(iv.editStart, iv.editEnd) : iv.editSeekSec,
      sourceSeekSec: Number.isFinite(iv.sourceStart) ? seekSec(iv.sourceStart, iv.sourceEnd) : iv.sourceSeekSec,
      editSeekUrl: resolveIntervalEditUrl(iv, videoId),
      sourceSeekUrl: resolveIntervalSourceUrl(iv, b)
    });
    const out = [];
    const seen = new Set();
    for (const s of raw) {
      if ((!s?.videoId && !s?.url) || s.matchStatus === "held" || s.playbackStatus === "withdrawn") continue;
      const key = s.videoId || s.url;
      if (seen.has(key)) continue;
      seen.add(key);
      const related = Array.isArray(s.relatedBroadcasts) ? s.relatedBroadcasts : [];
      const normIvs = (s.verifiedIntervals || []).map(iv => {
        const tb = model.broadcastMap.get(iv.broadcastId) || (iv.sourceVideoId ? model.broadcastMap.get(`chzzk:${iv.sourceVideoId}`) : null);
        return normalizeInterval(iv, s.videoId, tb);
      });
      out.push({
        ...s,
        videoKind: "youtube_short",
        isShort: true,
        _cohortBounds: model?.shortCohortBounds || lastShortCohortBounds || DEFAULT_SHORT_BOUNDS,
        categories: Array.isArray(s.categories) ? [...s.categories] : [],
        ownCategories: Array.isArray(s.ownCategories) ? [...s.ownCategories] : (Array.isArray(s.categories) ? [...s.categories] : []),
        verifiedIntervals: normIvs,
        relatedBroadcasts: related.map(rb => ({
          ...rb,
          intervals: (rb.intervals || []).map(iv => normalizeInterval(iv, s.videoId, model.broadcastMap.get(rb.broadcastId)))
        }))
      });
    }
    if (data?.mode !== "fixture" && out.length >= 1) {
      const sp = activePack(model, data).scoringProfile || {};
      const highlightShorts = out.filter(s => hasShortPopularitySignal(s) && !isStandaloneVideo(s));
      if (S?.openTail?.scoreShortOpenTailCohort && highlightShorts.length >= 2) {
        const shortOt = S.openTail.scoreShortOpenTailCohort(out, { scoringProfile: sp });
        for (const s of out) {
          const entry = shortOt.results.get(s);
          const rb = rawShortScoreBreakdown(s);
          if (entry && entry.hasSignal !== false && Number.isFinite(entry.score)) {
            s._rawBreakdown = rb;
            s._calibratedTotal = entry.score;
            s._otMeta = entry;
            s._hitAnchor = entry.hitAnchor;
            s._megaAnchor = entry.megaAnchor;
          }
        }
      } else if (highlightShorts.length === 1) {
        const only = highlightShorts[0];
        const rb = rawShortScoreBreakdown(only);
        const rec = Number.isFinite(only.shortRecommendationScore) && only.shortRecommendationScore > 0 ? only.shortRecommendationScore : 0;
        const hasViews = Number(only?.metrics?.views?.matureValue ?? only?.metrics?.views?.value) > 0;
        only._rawBreakdown = rb;
        only._calibratedTotal = hasViews ? Math.max(80, rec) : (rec || 10);
        only._hitAnchor = 68;
        only._megaAnchor = 85;
      } else if (highlightShorts.length >= 2) {
        const megaQ = Number.isFinite(Number(sp.megaQuotaRatio)) ? Math.min(0.18, Math.max(0.10, Number(sp.megaQuotaRatio))) : 0.14;
        const hitQ = Number.isFinite(Number(sp.hitQuotaRatio)) ? Math.min(0.44, Math.max(0.34, Number(sp.hitQuotaRatio))) : 0.40;
        const keyQ = Number.isFinite(Number(sp.keyQuotaRatio)) ? Math.min(0.45, Math.max(0.15, Number(sp.keyQuotaRatio))) : 0.28;
        const megaPlusHit = Math.min(0.58, Math.max(0.50, megaQ + hitQ));
        const rawMap = new Map();
        const rawScores = [];
        for (const s of highlightShorts) {
          const rb = rawShortScoreBreakdown(s);
          rawMap.set(s, rb);
          if (Number.isFinite(rb.total)) rawScores.push(rb.total);
        }
        rawScores.sort((a, b) => a - b);
        if (rawScores.length >= 2) {
          let qMega = Math.max(10, sortedQuantile(rawScores, 1 - megaQ));
          let qKey = Math.min(qMega - 1.5, sortedQuantile(rawScores, 1 - keyQ));
          let qHit = Math.min(qKey - 1.5, sortedQuantile(rawScores, 1 - megaPlusHit));
          if (qHit < 2) qHit = Math.max(1, sortedQuantile(rawScores, 1 - megaPlusHit));
          const maxRaw = Math.max(99, rawScores[rawScores.length - 1] || 99);
          const anchors = [[0, 0], [qHit, 68], [qKey, 78], [qMega, 85], [maxRaw, 99]];
          for (const s of highlightShorts) {
            const rb = rawMap.get(s);
            s._rawBreakdown = rb;
            s._calibratedTotal = Math.round(piecewiseLinearCalibrate(rb.total, anchors) * 10) / 10;
            s._hitAnchor = 68;
            s._megaAnchor = 85;
          }
        }
      }
    }
    return out;
  }
  function collectReplays(data, model) {
    const raw = Array.isArray(data.replayCandidates) ? data.replayCandidates : [];
    return raw.map(r => {
      const b = r.broadcastId ? model.broadcastMap.get(r.broadcastId) : null;
      const ownCategories = Array.isArray(r.ownCategories) ? [...r.ownCategories] : (Array.isArray(r.categories) ? [...r.categories] : []);
      return {
        ...r,
        ownCategories,
        categories: [...new Set([...(r.categories || []), ...(b?.categories || [])])],
        topicActivityIds: [...new Set([...(r.topicActivityIds || []), ...(b?.eventIds || [])])]
      };
    });
  }
  function cleanActivityDisplayTitle(rawTitle, evId = "", pack = null, opts = {}) {
    const rp = pack || activePack(null);
    const override = evId ? rp?.curation?.activityTitleOverrides?.[evId] : "";
    let t = String(override || rawTitle || "").split(" · ")[0].replace(/\s*서버 운영/g, "").trim();
    if (!t) return "";
    // Normalize compound *노래월드컵 / *이상형월드컵 -> "* 월드컵" for natural Korean spacing (e.g. 애니노래월드컵 -> 애니노래 월드컵)
    t = t.replace(/([가-힣]{2,}(?:노래|이상형))월드컵/g, "$1 월드컵");
    if (opts.stripTrailingMonthParen) {
      t = t.replace(/\s*\(\d{1,2}월\)\s*$/, "").trim();
    }
    return t;
  }
  function isCharSubsequence(needle, haystack) {
    let i = 0, j = 0;
    while (i < needle.length && j < haystack.length) {
      if (needle[i] === haystack[j]) i += 1;
      j += 1;
    }
    return i === needle.length;
  }
  function resolveMonthlySignatureKeywords(data, model, allEdits = []) {
    const result = new Map();
    if (!model?.domain || !Number.isFinite(model.domain.start) || !Number.isFinite(model.domain.endExclusive)) return result;
    const ymList = [];
    let cursor = D.monthStart(model.domain.start);
    while (cursor < model.domain.endExclusive && ymList.length < 16) {
      const dt = new Date(cursor);
      ymList.push(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`);
      dt.setUTCMonth(dt.getUTCMonth() + 1);
      cursor = dt.getTime();
    }
    const pack = activePack(model, data);
    const { editMed, pvMed } = cohortReferenceMedians(model, model?.catalog || []);
    const wpSet = taxSet(model, "watchpartyActivityIds");
    const isWatchpartyEv = ev => Boolean(ev && (ev.isWatchparty || ev.activityType === "watchparty" || wpSet.has(ev.id) || GENERIC_WATCHPARTY_SEGMENT_RE.test(String(ev.title || ""))));

    const candidateEvents = [];
    for (const ev of (model.events || [])) {
      if (!ev || ev.isDerivedCollab || ev.isSuppressedMicroCollab) continue;
      const evBs = (model.catalog || []).filter(b => (b.eventIds || []).includes(ev.id));
      const activeMonths = new Set(evBs.map(b => (b.broadcastDate || D.iso(b.time)).slice(0, 7)).filter(Boolean));
      const isWp = isWatchpartyEv(ev);
      candidateEvents.push({ ev, annualB: evBs.length, isWp, isRoutineWp: isWp && activeMonths.size >= 3 });
    }

    const shortGameCollabName = rawCat => {
      const fullLbl = categoryLabel(rawCat);
      const hay = fullLbl.replace(/\s+/g, "").toLocaleLowerCase("ko-KR");
      const aliases = categoryAliasesFor(rawCat)
        .map(a => String(a || "").trim())
        .filter(a => /[가-힣]/.test(a))
        .map(a => ({ raw: a, compact: a.replace(/\s+/g, "") }))
        .filter(a => a.compact.length >= 2 && a.compact.length <= 5 && isCharSubsequence(a.compact.toLocaleLowerCase("ko-KR"), hay))
        .sort((a, b) => a.compact.length - b.compact.length);
      if (aliases.length) return aliases[0].raw;
      return fullLbl;
    };

    const isCollabLikeBroadcast = b => {
      if ((b.eventIds || []).some(id => {
        const ev = model.eventMap?.get(id);
        return Boolean(ev?.isDerivedCollab || ev?.activityType === "collab" || isCanonicalCollabEvent(id, model));
      })) return true;
      const txt = [b.title, b.displayTitle, b.whyWatch, b.whatHappened].filter(Boolean).join(" ");
      return /(?:합방|내전|스크림|시참|듀오|트리오|스쿼드|파티|\bw\.|\bwith\b)/i.test(txt);
    };

    const hasDedicatedNonWpEvent = b => (b.eventIds || []).some(id => {
      const ev = model.eventMap?.get(id);
      if (!ev || ev.isDerivedCollab || ev.isSuppressedMicroCollab) return false;
      return !isWatchpartyEv(ev);
    });

    const isNonDerivedEditEvent = e => (e.topicActivityIds || []).some(id => {
      const ev = model.eventMap?.get(id);
      return Boolean(ev && !ev.isDerivedCollab && !ev.isSuppressedMicroCollab);
    });

    for (const ym of ymList) {
      const packOverride = pack?.curation?.monthlyKeywordOverrides?.[ym];
      if (packOverride) {
        result.set(ym, String(packOverride).trim());
        continue;
      }
      const mc = monthSummaryCounts(data, model, allEdits, ym);
      const mNonCompEdits = mc.edits.filter(e => !/(?:하이라이트|핫클립|총집편|모음)/.test(e.title || ""));
      let bestLabel = "";
      let bestScore = -1;

      for (const { ev, annualB, isRoutineWp } of candidateEvents) {
        const mBs = mc.rows.filter(b => (b.eventIds || []).includes(ev.id));
        const mBIds = new Set(mBs.map(b => b.id));
        const mEs = mNonCompEdits.filter(e =>
          (e.topicActivityIds || []).includes(ev.id)
          || (e.broadcastId && mBIds.has(e.broadcastId))
          || (e.relatedBroadcasts || []).some(rb => rb.relationScope !== "same_day_shared" && mBIds.has(rb.broadcastId))
        );
        if (!mBs.length && !mEs.length) continue;
        if (mBs.length === 0 && mEs.length < 2) continue;
        const conc = annualB > 0 ? (mBs.length / annualB) : 0;
        const typeMult = isRoutineWp ? 0.25 : (["server", "tournament"].includes(ev.activityType) ? 1.15 : 1.0);
        const concMult = (!isRoutineWp && conc >= 0.7 && (mBs.length + mEs.length) >= 3)
          ? 1.42
          : (!isRoutineWp && conc >= 0.45 && (mBs.length + mEs.length) >= 3 ? 1.18 : 1.0);
        const maxVod = mBs.reduce((mx, b) => Math.max(mx, broadcastPureViews(b)), 0);
        const maxYt = mEs.reduce((mx, e) => Math.max(mx, Number(e.metrics?.views?.matureValue || e.metrics?.views?.value) || 0), 0);
        const impactBonus = isRoutineWp ? 0 : (
          Math.min(4.5, Math.max(0, Math.log2(Math.max(1, maxVod / Math.max(1, pvMed))))) * 0.9
          + Math.min(4.5, Math.max(0, Math.log2(Math.max(1, maxYt / Math.max(1, editMed))))) * 1.05
        );
        const score = (mBs.length + mEs.length * 0.65) * typeMult * concMult + impactBonus;
        if (score > bestScore) {
          bestScore = score;
          bestLabel = cleanActivityDisplayTitle(ev.title, ev.id, pack, { stripTrailingMonthParen: true });
        }
      }

      const gameGroups = new Map();
      for (const b of mc.rows) {
        if (hasDedicatedNonWpEvent(b)) continue;
        const seenCats = new Set();
        for (const rawC of (b.categories || [])) {
          if (!isPlayableGameCategory(rawC, model.channelPack)) continue;
          if (!isCategoryPlayInBroadcast(b, rawC, model.channelPack, model.eventMap)) continue;
          const ck = canonicalCategoryKey(rawC);
          if (!ck || seenCats.has(ck)) continue;
          seenCats.add(ck);
          if (!gameGroups.has(ck)) gameGroups.set(ck, { rawC, bList: [] });
          gameGroups.get(ck).bList.push(b);
        }
      }

      for (const { rawC, bList } of gameGroups.values()) {
        const gBs = bList;
        const collabCount = gBs.filter(isCollabLikeBroadcast).length;
        const gEs = mNonCompEdits.filter(e => editMatchesCategory(e, model, rawC) && !isNonDerivedEditEvent(e));
        const maxVod = gBs.reduce((mx, b) => Math.max(mx, broadcastPureViews(b)), 0);
        const maxYt = gEs.reduce((mx, e) => Math.max(mx, Number(e.metrics?.views?.matureValue || e.metrics?.views?.value) || 0), 0);
        const impactBonus = Math.min(3.5, Math.max(0, Math.log2(Math.max(1, maxVod / Math.max(1, pvMed))))) * 0.55
          + Math.min(3.5, Math.max(0, Math.log2(Math.max(1, maxYt / Math.max(1, editMed))))) * 0.65;
        const isCollabSeries = collabCount >= 4 && (collabCount / Math.max(1, gBs.length)) >= 0.5;
        const score = (gBs.length + gEs.length * 0.55) * (isCollabSeries ? 1.12 : 0.96) + impactBonus;
        if (score > bestScore) {
          bestScore = score;
          bestLabel = isCollabSeries ? `${shortGameCollabName(rawC)} 합방` : categoryLabel(rawC);
        }
      }

      result.set(ym, bestLabel || (mc.totalCount > 0 ? "방송 기록" : "기록 없음"));
    }
    return result;
  }
  function monthSummaryCounts(data, model, allEdits, ym) {
    const mState = selectMonth(data, { viewStart: model.domain.start, viewEnd: model.domain.endExclusive, allRecords: true, videoKind: "", category: "", event: "", search: "", sceneOnly: false, playableOnly: false, replayOnly: false }, ym);
    const mWin = windowFor(model, mState);
    const mRows = visible(mWin.keys, mState, data, model.eventMap);
    const mEdits = filterScopedEdits(allEdits, model, mState, mWin).scopedAll;
    return { vodCount: mRows.length, editCount: mEdits.length, totalCount: mRows.length + mEdits.length, rows: mRows, edits: mEdits };
  }
  function activityFullWindow(model, allEdits, evId) {
    const ev = model?.eventMap?.get(evId);
    const memberBs = (model?.catalog || []).filter(b => (b.eventIds || []).includes(evId));
    const matchedEdits = (allEdits || []).filter(e => editMatchesScope(e, model, { event: evId, category: "", search: "", monthScope: "", videoKind: "", playableOnly: false }));
    const starts = [...(ev?.ranges || []).map(r => r.start), ...memberBs.map(b => b.time)];
    const ends = [...(ev?.ranges || []).map(r => r.end + D.DAY), ...memberBs.map(b => b.time + D.DAY)];
    for (const e of matchedEdits) {
      const ds = editBroadcastDates(e);
      const useDates = ds.length ? ds : (e.publishedDate ? [e.publishedDate] : []);
      for (const iso of useDates) {
        const ms = D.day(iso);
        if (Number.isFinite(ms)) {
          starts.push(Math.max(model.domain.start, ms));
          ends.push(Math.min(model.domain.endExclusive, ms + D.DAY));
        }
      }
    }
    const validStarts = starts.filter(Number.isFinite);
    const validEnds = ends.filter(Number.isFinite);
    if (!validStarts.length || !validEnds.length) return null;
    const minStart = Math.max(model.domain.start, Math.min(...validStarts));
    const maxEnd = Math.min(model.domain.endExclusive, Math.max(...validEnds));
    return { minStart, maxEnd, memberBroadcasts: memberBs, matchedEdits };
  }
  // The upload library is keyed by publication date. It must not create broadcasts
  // or move an old replay onto a new broadcast just because the date matches.
  function replayUploadsInScope(replays, model, state, period) {
    const scope = { ...state, videoKind: "youtube_full_replay", monthScope: "" };
    return replays.filter(r =>
      r.publishedDate && r.publishedDate >= period.startDate && r.publishedDate <= period.endDate
      && (!state.monthScope || r.publishedDate.startsWith(state.monthScope))
      && r.matchStatus !== "held" && r.playbackStatus === "playable" && D.externalUrl(r.url)
      && editMatchesScope(r, model, scope, { targetVideoKind: "youtube_full_replay" })
    );
  }
  const apiRef = { metricTypes, title, resolveBroadcastCardTitle, why, categoryLabel, categoryNames, hasCategory, categoryAliasesFor, categoryChapter, approvedPreviewOrigin, imagePath, thumbnailFor, scenes, knownMetric, metricForDisplay, metrics, normalize, stateFromQuery, queryFromState,
    withChannelPack,
    seekSec, buildVodSeekUrl, hasPlayableChzzkVod, isUnplayableDeadVideo, isStandaloneVideo, hasMeasuredLikes, hasPlayableLinkedHighlight, isLandmarkLeadBroadcast, youtubeThumbUrl, compactThumbUrl, cardThumbSrcset, youtubeThumbSrcset, resolveIntervalEditUrl, resolveIntervalSourceUrl, normalizeDisplayRole, isUsableWatchProse, conciseWatchContext, resolveTargetVideo,
    collectEdits, collectShorts, collectReplays, replayUploadsInScope, computeConcaveAnnualKeyBudget, editBroadcastDates, describeEditDate, editInPeriod, editMatchesCategory, editMatchesScope, filterScopedEdits, categoryFacetCounts, emptyRecoveryOptions, monthSummaryCounts, activityFullWindow,
    DEFAULT_REPLAY_KEY_WEIGHT, DEFAULT_EDIT_KEY_WEIGHT, DEFAULT_REPLAY_SCORE_CUTOFF, DEFAULT_EDIT_SCORE_CUTOFF, DEFAULT_EDIT_HIT_WEIGHT, DEFAULT_SHORT_HIT_WEIGHT, DEFAULT_SHORT_SCORE_CUTOFF, MIN_PERIOD_KEY_WEIGHT, normalizeKeyWeight, normalizeScoreCutoff, replayScoreThreshold, editScoreThreshold, shortScoreThreshold, hasCustomReplayWeight, hasCustomEditWeight, effectiveReplayWeight, effectiveEditWeight, effectiveReplayCutoff, effectiveEditCutoff, effectiveShortCutoff, isEffectiveAllRecords, useAllReplaysInScope, useAllEditsInScope,
    resolveWatchpartyFlag, isPlayableGameCategory, isAliasOnlyInDeferredWaitContext, isCategoryPlayInBroadcast, storyRuleMatchesBroadcast, videoMatchesActiveScope, resolveContextualVod, isSurfacedKeyBroadcast, isSurfacedKeyEdit, isSurfacedKeyShort, hasEditPopularitySignal, hasShortPopularitySignal, hasBroadcastPopularitySignal, isContentCuratedBroadcast, isContentCuratedEdit, replayKeyWeight, replayHitTier, editKeyWeight, editScoreBreakdown, shortScoreBreakdown, shortKeyWeight, shortHitTier, expectedEditLikeRate, wilsonLowerBound, editHitTier, hasContentScope, rankActivitiesByPopularity, rankCategoriesByPopularity, softCapPopularityViews, resolveEditDisplayMap,
    isCanonicalCollabEvent, classifyTopicGroup, broadcastSegments, contextualBroadcastCopy,
    domainFor, clampViewport, viewportFor, presetViewport, zoomViewport, panViewport, currentPreset, exitMonthScope, selectMonth, clearFilters, includeAllMatching, isLinklessRecordOnly, windowFor, visible, mapContext, selectInContext, resolveSelection, derive, adjacent, listSummary, dateRangeLabel, activityScope, representativeScene, hasNonYoutubeBroadcastThumbnail, isDedicatedReplayThumbEligible, fallbackYoutubeReplayThumbUrl, preferredBroadcastMedia, broadcastLandmarkMedia, sceneLabel, keyDateMarkers, supplementMapEraCoverage, broadcastReplayViewBreakdown, broadcastPureViews, broadcastLayout, editBubbleLayout, combinedMapLayout, missingRanges, relationFor, activityRelationIds, position, axisTicks, eventLayout, compactEvents, cleanActivityDisplayTitle, resolveMonthlySignatureKeywords };
  return apiRef;
});
