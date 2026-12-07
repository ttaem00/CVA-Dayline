/* Viewer-facing copy engine driven by Channel Pack. Original titles, observations, selection decisions and evidence remain in data.json / D1. */
(function(root, factory){
  const copy = factory();
  if (typeof module === "object" && module.exports) module.exports = copy;
  else root.DAYLINE_DISPLAY_COPY = copy;
})(typeof window !== "undefined" ? window : globalThis, function(){
  "use strict";
  const FALLBACK_PACK = null;
  const plainText = value => typeof value === "string" ? value.trim() : "";
  function canonicalContent(value) {
    if (Array.isArray(value)) return value.map(canonicalContent);
    if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalContent(value[key])]));
    return value === undefined ? null : value;
  }
  function sourceContentSignature(b) {
    const fields = ["id", "title", "why", "whyWatch", "offsetSeconds", "originalVodId", "matchStatus", "approvalStatus", "localReadback", "source_spans"];
    const content = {
      schema: "dayline-viewer-source-content-v1",
      whatHappened: b?.whatHappened ?? null,
      whyWatch: b?.whyWatch ?? null,
      isKey: b?.isKey === true,
      eventIds: [...(b?.eventIds || [])].sort(),
      scenes: (b?.links?.scenes || []).map(scene => Object.fromEntries(fields.map(key => [key, scene[key] ?? null])))
    };
    return JSON.stringify(canonicalContent(content));
  }
  function readerDescription(value) {
    const text = plainText(value);
    const titleReceipt = /^공개 관측 제목에 [\s\S]+가 기록되어 있습니다\.?$/.test(text)
      || /^공식 다시보기 제목과 실제 방송 시작 날짜를 확인했습니다\.?$/.test(text);
    const internalRecord = /(?:source_spans|selectionObservationIds|selectionBasis|cohortId|localReadback|matchStatus|verificationScope|provider_session|(?:observation|snapshot|receipt|source)[:_][A-Za-z0-9]|\b(?:CVA|VODMatch|Point|Story|Highlight|JSON)\b)/i.test(text);
    return titleReceipt || internalRecord ? "" : text;
  }

  function buildCopyApi(channelPack) {
    const pack = channelPack && typeof channelPack === "object" ? channelPack : { streamer: {}, curation: {} };
    const streamer = pack.streamer || {};
    const dc = pack.curation?.displayCopy || {};
    const targetChannelId = String(streamer.channelId || "").trim();
    const broadcasts = dc.broadcasts && typeof dc.broadcasts === "object" ? dc.broadcasts : {};
    const edits = dc.edits && typeof dc.edits === "object" ? dc.edits : {};
    const scenes = dc.scenes && typeof dc.scenes === "object" ? dc.scenes : {};
    const wutheringEpisodes = dc.wutheringEpisodes && typeof dc.wutheringEpisodes === "object" ? dc.wutheringEpisodes : {};
    const activityEpisodes = dc.activityEpisodes && typeof dc.activityEpisodes === "object" ? dc.activityEpisodes : {};
    const PUBLISHED_WUWA_UNITS = dc.publishedStoryUnits && typeof dc.publishedStoryUnits === "object" ? dc.publishedStoryUnits : {};
    const storyBaseUrl = String(dc.storyTimelineBaseUrl || "").trim();
    const storyBoardUrl = String(dc.storyBoardUrl || "").trim();
    const storyLabelFallback = String(dc.storyPrimaryLabelFallback || "스토리").trim();
    const storyDefaultTag = String(dc.storyDefaultTag || "").trim();

    function resolveElioStory(wuwa) {
      if (!wuwa || !storyBaseUrl) return null;
      const units = (wuwa.unitIds || [])
        .filter(id => Object.prototype.hasOwnProperty.call(PUBLISHED_WUWA_UNITS, id))
        .map(id => ({ id, label: PUBLISHED_WUWA_UNITS[id], url: storyBaseUrl + id + "/" }));
      const hasExactUnit = units.length > 0;
      return {
        hasExactUnit,
        primaryUrl: hasExactUnit ? units[0].url : storyBaseUrl,
        primaryLabel: hasExactUnit
          ? (units.length === 1 ? `스토리 · ${wuwa.title}` : `스토리 · ${units[0].label}`)
          : storyLabelFallback,
        workUrl: storyBaseUrl,
        boardUrl: storyBoardUrl,
        units
      };
    }

    function wutheringEpisode(b, context = {}) {
      const fixture = context.mode === "fixture" || b?.mode === "fixture" || b?.isFixture === true;
      if (fixture || !b || (targetChannelId && b.channelId !== targetChannelId)) return null;
      const ep = wutheringEpisodes[b.id];
      if (!ep || !String(b.startedAt || "").startsWith(ep.date)) return null;
      return ep;
    }

    function activityEpisode(b, context = {}) {
      const fixture = context.mode === "fixture" || b?.mode === "fixture" || b?.isFixture === true;
      if (fixture || !b || (targetChannelId && b.channelId !== targetChannelId)) return null;
      const ep = activityEpisodes[b.id];
      if (!ep || !String(b.startedAt || "").startsWith(ep.date)) return null;
      return ep;
    }

    function broadcastText(b, context = {}) {
      const entry = broadcasts[b?.id];
      const wuwa = wutheringEpisode(b, context);
      const actEp = !wuwa ? activityEpisode(b, context) : null;
      const fixture = context.mode === "fixture" || b?.mode === "fixture" || b?.isFixture === true;
      const reviewed = !fixture && entry && (!entry.identity?.channelId || b?.channelId === entry.identity?.channelId);
      if (wuwa) {
        return {
          title: wuwa.title,
          watchLead: (reviewed && entry.watchLead) || wuwa.watchLead || readerDescription(b?.whyWatch),
          reason: (reviewed && entry.reason) || readerDescription(b?.whatHappened) || wuwa.watchLead,
          tag: storyDefaultTag,
          isWutheringStory: true,
          searchTerms: [wuwa.searchTerms, reviewed ? entry.title : "", b?.title].filter(Boolean).join(" "),
          unitIds: wuwa.unitIds || [],
          elioStory: resolveElioStory(wuwa)
        };
      }
      if (reviewed) return { title: entry.title, watchLead: entry.watchLead, reason: entry.reason, tag: entry.tag };
      if (actEp) {
        return {
          title: actEp.title,
          watchLead: actEp.watchLead,
          reason: readerDescription(b?.whatHappened) || actEp.watchLead,
          tag: actEp.tag || "",
          searchTerms: [actEp.title, b?.title].filter(Boolean).join(" ")
        };
      }
      const lead = readerDescription(b?.whyWatch), description = readerDescription(b?.whatHappened);
      return {
        title: (!fixture ? plainText(b?.displayTitle) : "") || plainText(b?.title) || "방송 정보",
        watchLead: lead || description,
        reason: description || lead || "방송 제목이 남아 있는 기록입니다. 자세한 내용과 장면은 아직 정리되지 않았습니다.",
        tag: ""
      };
    }

    function editText(e) {
      const vid = plainText(e?.videoId);
      if (vid && edits[vid]) return { hook: edits[vid] };
      const hint = readerDescription(e?.topicHint);
      return { hook: hint && !/핵심 반응|확인한|관측|점수|분\s*방송/.test(hint) ? hint : "" };
    }

    return {
      schema: "dayline-display-copy-v2",
      note: "시청자용 방송 소개와 지도 제목. 원문·선정·관측·출처는 원자료에 보존합니다.",
      broadcasts,
      edits,
      wutheringEpisodes,
      activityEpisodes,
      PUBLISHED_WUWA_UNITS,
      resolveElioStory,
      wutheringEpisode,
      activityEpisode,
      broadcastText,
      editText,
      sourceContentSignature,
      scenes,
      createDisplayCopy: buildCopyApi,
      withChannelPack: buildCopyApi
    };
  }

  const g = typeof window !== "undefined" ? window : globalThis;
  const activePack = g?.DAYLINE_CHANNEL_PACK || g?.DaylineCategoryAliases?.CHANNEL_PACK || FALLBACK_PACK;
  return buildCopyApi(activePack);
});
