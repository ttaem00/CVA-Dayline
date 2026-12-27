/* DAYLINE 3D Elio-inspired chronological multi-lane timeline viewer. */
(function () {
  "use strict";
  const D = window.DAYLINE_CORE, V = window.DAYLINE_VIEW;
  const isMetaViewerOnlyTl = Boolean(typeof document !== "undefined" && document?.querySelector?.('meta[name="dayline-viewer-only"][content="true"]'));
  const isViewerPreviewQueryTl = typeof location !== "undefined" && new URLSearchParams(location.search).get("viewer") === "1";
  const isViewerOnlyTl = isMetaViewerOnlyTl || isViewerPreviewQueryTl;
  const isStaticTl = typeof document !== "undefined" && (document?.querySelector?.('meta[name="dayline-data-mode"]')?.getAttribute("content") || "").trim() === "static-json";
  const canToggleViewerTl = typeof location !== "undefined" && ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname) && !isStaticTl && !isMetaViewerOnlyTl;
  const isLoopbackEditorTl = canToggleViewerTl && !isViewerOnlyTl;
  const appendViewerParam = rawHref => {
    if (!isViewerPreviewQueryTl || !rawHref) return rawHref;
    try {
      const u = new URL(rawHref, location.href);
      u.searchParams.set("viewer", "1");
      return u.pathname + u.search + u.hash;
    } catch {
      return rawHref;
    }
  };
  const displayCopy = window.DAYLINE_DISPLAY_COPY || {};
  const mediaContext = { protocol: location.protocol, origin: location.origin, pathname: location.pathname, failedImageUrls: new Set(), preferYoutubeReplay: true };
  const displayThumbnail = (b, scene) => V.thumbnailFor(b, scene, mediaContext);
  const $ = id => document.getElementById(id), nf = new Intl.NumberFormat("ko-KR");
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const button = (cls, label, action) => { const n = el("button", cls, label); n.type = "button"; n.addEventListener("click", action); return n; };
  const dateLabel = time => { const d = new Date(time); return `${d.getUTCMonth() + 1}.${d.getUTCDate()}`; };
  const dateLong = time => D.iso(time).replaceAll("-", ".");
  const fullKoreanDate = isoDate => {
    const t = Date.parse(isoDate + "T12:00:00+09:00");
    if (!Number.isFinite(t)) return isoDate;
    return new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric", weekday: "long" }).format(new Date(t));
  };
  const activePack = window.DAYLINE_CHANNEL_PACK || window.DaylineCategoryAliases?.CHANNEL_PACK || { streamer: {}, taxonomy: {}, curation: {} };
  const compilePatternList = (list, flags = "") => (Array.isArray(list) ? list : []).map(p => { try { return new RegExp(p, flags); } catch { return null; } }).filter(Boolean);
  const compilePattern = (p, flags = "") => { if (!p) return null; try { return new RegExp(p, flags); } catch { return null; } };
  const CHANNEL_PREFIX_PATTERNS = compilePatternList(activePack.streamer?.channelPrefixPatterns);
  const stripChannelPrefix = text => {
    let out = String(text || "");
    for (const re of CHANNEL_PREFIX_PATTERNS) out = out.replace(re, "");
    const packName = String(activePack.streamer?.name || "").trim();
    if (packName) {
      const esc = packName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`^【\\s*${esc}(?:\\s*[\\/／|·]\\s*[^】]+)?\\s*】\\s*[-–—]?\\s*`), "");
    }
    return out.replace(/\s*٩?\([^)]*\)۶\s*$/g, "").trim() || String(text || "");
  };
  const displayCategoryName = cat => cat === "더 게임 오브 라이프 포 닌텐도 스위치" ? "인생게임" : V.categoryLabel(cat);
  const isPlaceholderTitle = text => {
    const s = stripChannelPrefix(text || "").normalize("NFKC");
    if (!s || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|방송\s*기록|방제\s*미정)$/.test(s)) return true;
    if (/^(?:ㅎㅇ|하이|하이하이|안녕(?:하세요|하세기|하세욤)?|안뇽|왔어요|켰어요|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(s)) return true;
    const core = s.match(/[\uAC00-\uD7A3\u3040-\u30FF\u4E00-\u9FFFA-Za-z0-9]/gu) || [];
    return core.length < 2;
  };
  const resolveBroadcastCardTitle = (b, copy) => {
    if (copy?.contextualSegment && copy.title && !isPlaceholderTitle(copy.title)) return stripChannelPrefix(copy.title);
    if (copy?.isWutheringStory && copy.title) return stripChannelPrefix(copy.title);
    const bTitle = stripChannelPrefix(b?.title || "");
    const cTitle = stripChannelPrefix(copy?.title || "");
    const dTitle = stripChannelPrefix(b?.displayTitle || "");
    if (dTitle && !isPlaceholderTitle(dTitle) && (dTitle !== bTitle || !cTitle || isPlaceholderTitle(cTitle))) return dTitle;
    if (cTitle && !isPlaceholderTitle(cTitle)) return cTitle;
    if (dTitle && !isPlaceholderTitle(dTitle)) return dTitle;
    if (bTitle && !isPlaceholderTitle(bTitle)) return bTitle;
    const vodTitle = stripChannelPrefix(b?.links?.vod?.title || "");
    if (vodTitle && !isPlaceholderTitle(vodTitle)) return vodTitle;
    if (Array.isArray(b?.contentChanges)) {
      const meaningful = b.contentChanges.map(ch => stripChannelPrefix(ch?.title || "")).find(t => t && !isPlaceholderTitle(t));
      if (meaningful) return meaningful;
    }
    return b?.broadcastDate ? `${b.broadcastDate.replaceAll("-", ".")} 방송` : (cTitle || bTitle || "방송 기록");
  };
  const cleanServerText = s => String(s || "").replace(/\s*서버 운영/g, "").trim();
  const cleanBroadcastWhy = (s, compareTitle = "") => {
    const t = cleanServerText(s)
      .replace(/^(?:조회\s*[\d.,]+(?:만|천)?\+?회?\s*[·|/-]\s*)+/g, "")
      .replace(/\s*\(\s*조회\s*[\d.,]+(?:만|천)?\+?회?\s*\)/g, "")
      .replace(/(?:\s*[·|/-]\s*조회\s*[\d.,]+(?:만|천)?\+?회?)+$/g, "")
      .replace(/[\d.,]+(?:만|천)?\s*회\s*이상\s*다시\s*본\s*/g, "")
      .replace(/\(\s*\)/g, "")
      .trim();
    if (!t || /\d+\s*(?:시간|분)(?:\s*\d+\s*분)?\s*방송\.?$/.test(t)) return "";
    if (compareTitle && stripChannelPrefix(t) === stripChannelPrefix(compareTitle)) return "";
    return t;
  };
  const formatViews = n => {
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n >= 10000) return `조회 ${String(Math.round(n / 1000) / 10).replace(/\.0$/, "")}만회`;
    return `조회 ${nf.format(n)}회`;
  };
  const formatLikesMeta = (views, likes) => {
    if (!Number.isFinite(likes) || likes <= 0) return "";
    const lkTxt = likes >= 10000 ? `${(likes / 10000).toFixed(1).replace(/\.0$/, "")}만` : nf.format(likes);
    const ratioPct = views >= 50000 ? (likes / views) * 100 : 0;
    const expPct = (V.expectedEditLikeRate ? V.expectedEditLikeRate(views) : 0.0094) * 100;
    return ratioPct >= Math.max(1.02, expPct * 1.22) ? `좋아요 ${lkTxt} (${ratioPct.toFixed(1)}%)` : `좋아요 ${lkTxt}`;
  };
  const compactSeconds = value => {
    if (!Number.isFinite(value) || value < 0) return "";
    const n = Math.floor(value), h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
  };
  const koreanDuration = sec => {
    if (!Number.isFinite(sec) || sec <= 0) return "";
    const mins = Math.round(sec / 60), h = Math.floor(mins / 60), m = mins % 60;
    return h ? `${h}시간 ${m}분` : `${m}분`;
  };
  function icon(name, cls = "") {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("class", "icon " + cls); s.setAttribute("aria-hidden", "true");
    const u = document.createElementNS(s.namespaceURI, "use");
    u.setAttribute("href", "#i-" + name); s.append(u); return s;
  }
  function svgEl(tag, attrs = {}) {
    const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  }
  function link(url, label, cls = "") {
    const safe = D.externalUrl(typeof url === "object" ? url?.url : url);
    if (!safe) return null;
    const a = el("a", cls, label); a.href = safe; a.target = "_blank"; a.rel = "noopener noreferrer";
    return a;
  }
  function crop(frame, thumbnail) {
    frame.classList.add("mt-img-frame"); frame.classList.remove("has-crop");
    const r = thumbnail?.displayCrop;
    if (r && [r.x, r.y, r.width, r.height, r.sourceWidth, r.sourceHeight].every(Number.isFinite) && r.width > 0 && r.height > 0 && r.sourceWidth > 0 && r.sourceHeight > 0) {
      const boxRatio = 16 / 9;
      let nw = r.width, nh = r.height;
      if (nw / nh > boxRatio) { nh = Math.min(r.height, r.sourceHeight); nw = nh * boxRatio; if (nw > r.sourceWidth) { nw = r.sourceWidth; nh = nw / boxRatio; } }
      else { nw = Math.min(r.width, r.sourceWidth); nh = nw / boxRatio; if (nh > r.sourceHeight) { nh = r.sourceHeight; nw = nh * boxRatio; } }
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const nx = Math.max(0, Math.min(r.sourceWidth - nw, cx - nw / 2)), ny = Math.max(0, Math.min(r.sourceHeight - nh, cy - nh / 2));
      frame.classList.add("has-crop");
      frame.style.setProperty("--frame-width", (r.sourceWidth / nw * 100) + "%");
      frame.style.setProperty("--frame-left", (-nx / nw * 100) + "%");
      frame.style.setProperty("--frame-top", (-ny / nh * 100) + "%");
    }
  }
  function imageFrame(thumbnail, alt, fallbackThumbnail = null, opts = null) {
    const path = V.imagePath(thumbnail, mediaContext);
    const activeThumb = path ? thumbnail : (fallbackThumbnail && V.imagePath(fallbackThumbnail, mediaContext) ? fallbackThumbnail : null);
    const activePath = activeThumb ? V.imagePath(activeThumb, mediaContext) : null;
    const initialFbUrl = !activePath && opts?.fallbackUrl && !mediaContext.failedImageUrls.has(opts.fallbackUrl)
      ? opts.fallbackUrl
      : null;
    if (!activePath && !initialFbUrl) return null;
    const basePath = activePath || initialFbUrl;
    const compactPath = V.compactThumbUrl ? V.compactThumbUrl(basePath, opts?.variant || "card") : basePath;
    const srcset = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(basePath) : "";
    const sizes = opts?.sizes || "136px";
    const frame = el("span", "mt-img-frame"), img = el("img");
    if (activeThumb) crop(frame, activeThumb);
    img.alt = alt; img.decoding = "async"; img.width = 320; img.height = 180; img.referrerPolicy = "no-referrer";
    if (opts?.defer) {
      img.dataset.deferSrc = compactPath;
      if (srcset) { img.dataset.deferSrcset = srcset; img.dataset.deferSizes = sizes; }
    } else {
      img.loading = opts?.priority === "high" ? "eager" : "lazy";
      if (opts?.priority === "high") img.fetchPriority = "high";
      img.src = compactPath;
      if (srcset) { img.srcset = srcset; img.sizes = sizes; }
    }
    let fbUrlTried = Boolean(initialFbUrl);
    let fbUrlRawTried = false;
    img.addEventListener("error", () => {
      const failed = img.getAttribute("src");
      if (!fbUrlTried && failed === compactPath && compactPath !== activePath) {
        img.removeAttribute("srcset");
        img.src = activePath;
        return;
      }
      if (failed) mediaContext.failedImageUrls.add(failed);
      if (!fbUrlTried && compactPath !== activePath) mediaContext.failedImageUrls.add(activePath);
      const fbPath = !fbUrlTried && fallbackThumbnail ? V.imagePath(fallbackThumbnail, mediaContext) : null;
      if (fbPath && fbPath !== failed) {
        const fbCompact = V.compactThumbUrl ? V.compactThumbUrl(fbPath, opts?.variant || "card") : fbPath;
        crop(frame, fallbackThumbnail);
        img.removeAttribute("srcset");
        img.src = fbCompact;
        return;
      }
      const fallbackUrl = opts?.fallbackUrl || "";
      if (fallbackUrl && !fbUrlTried && !mediaContext.failedImageUrls.has(fallbackUrl)) {
        fbUrlTried = true;
        const fbUrlCompact = V.compactThumbUrl ? V.compactThumbUrl(fallbackUrl, opts?.variant || "card") : fallbackUrl;
        frame.style.removeProperty("--frame-width");
        frame.style.removeProperty("--frame-left");
        frame.style.removeProperty("--frame-top");
        img.removeAttribute("srcset");
        img.src = fbUrlCompact;
        return;
      }
      if (fbUrlTried && fallbackUrl && !fbUrlRawTried && failed !== fallbackUrl && !mediaContext.failedImageUrls.has(fallbackUrl)) {
        fbUrlRawTried = true;
        img.removeAttribute("srcset");
        img.src = fallbackUrl;
        return;
      }
      if (fbUrlTried && fallbackUrl) mediaContext.failedImageUrls.add(fallbackUrl);
      frame.remove();
      opts?.onExhausted?.();
    });
    frame.append(img); return frame;
  }

  const templateMode = ["local-api", "static-json"].includes(document.querySelector('meta[name="dayline-data-mode"]')?.content);
  const standaloneEdit = edit => Boolean(edit?.agentStandaloneLocked || edit?.matchStatus === "standalone");
  const inferredEdit = edit => templateMode && !standaloneEdit(edit) && edit?.matchStatus === "inferred";
  const sourceLabel = edit => standaloneEdit(edit) ? "단독 영상" : (inferredEdit(edit) ? "추정 원방송" : "원방송");
  const SERVER_EVENT_IDS = new Set(activePack.taxonomy?.timelineServerEventIds || []);
  const STORY_EVENT_IDS = new Set(activePack.taxonomy?.timelineStoryEventIds || []);
  const COLLAB_EVENT_IDS = new Set(activePack.taxonomy?.timelineCollabEventIds || []);
  const TOURNAMENT_EVENT_IDS = new Set(activePack.taxonomy?.timelineTournamentEventIds || []);
  const TL_MATCHERS = activePack.taxonomy?.timelineMatchers || {};
  const STORY_TITLE_RE = compilePattern(TL_MATCHERS.storyPattern);
  const SERVER_TITLE_RE = compilePattern(TL_MATCHERS.serverPattern);
  const TOURNAMENT_TITLE_RE = compilePattern(TL_MATCHERS.tournamentPattern);
  const COLLAB_TITLE_RE = compilePattern(TL_MATCHERS.collabPattern, "i");
  const EDIT_STORY_CATS = new Set(TL_MATCHERS.editStoryCategories || []);
  const EDIT_STORY_EXCL_RE = compilePattern(TL_MATCHERS.editStoryExcludePattern);
  const EDIT_STORY_INCL_RE = compilePattern(TL_MATCHERS.editStoryIncludePattern);
  const STORY_ACTIVITY_RULES = activePack.taxonomy?.storyActivityRules && typeof activePack.taxonomy.storyActivityRules === "object"
    ? activePack.taxonomy.storyActivityRules : {};
  const PRIMARY_STORY_ENTRY = Object.entries(STORY_ACTIVITY_RULES).find(([, r]) => r?.isPrimaryStory) || null;
  const PRIMARY_STORY_ID = PRIMARY_STORY_ENTRY?.[0] || "";
  const PRIMARY_STORY_RULE = PRIMARY_STORY_ENTRY?.[1] || (PRIMARY_STORY_ID ? STORY_ACTIVITY_RULES[PRIMARY_STORY_ID] : null) || null;
  const HIDDEN_GENERIC_GAME_CATS = new Set(
    Object.values(STORY_ACTIVITY_RULES).filter(r => r?.hideCategoryFromGenericGameChips && r?.category).map(r => r.category)
  );
  const STORY_CATEGORIES = new Set(
    Object.values(STORY_ACTIVITY_RULES).map(r => r?.category).filter(Boolean)
  );
  const storyRuleFor = (evIds = [], isLegacyStory = false, b = null) => {
    for (const id of evIds) {
      if (!STORY_ACTIVITY_RULES[id]) continue;
      if (b && V.storyRuleMatchesBroadcast && !V.storyRuleMatchesBroadcast(b, id, STORY_ACTIVITY_RULES[id], activePack)) continue;
      return { id, ...STORY_ACTIVITY_RULES[id] };
    }
    if (isLegacyStory && PRIMARY_STORY_ID && (!templateMode || evIds.includes(PRIMARY_STORY_ID)) && (!b || !V.storyRuleMatchesBroadcast || V.storyRuleMatchesBroadcast(b, PRIMARY_STORY_ID, PRIMARY_STORY_RULE, activePack))) {
      return { id: PRIMARY_STORY_ID, ...(PRIMARY_STORY_RULE || {}) };
    }
    return null;
  };
  const isServerEvent = (evId, ev) => SERVER_EVENT_IDS.has(evId) || ev?.activityType === "server";
  const isStoryEvent = (evId, ev) => STORY_EVENT_IDS.has(evId) || Boolean(ev?.isStory) || ev?.activityType === "story" || ev?.type === "story" || ev?.kind === "스토리";
  const isCollabEvent = (evId, ev) =>
    COLLAB_EVENT_IDS.has(evId) || ev?.activityType === "collab" || Boolean(ev?.isDerivedCollab);
  const isTournamentEvent = (evId, ev) =>
    !isCollabEvent(evId, ev) && (TOURNAMENT_EVENT_IDS.has(evId) || ev?.activityType === "tournament");
  const isKindCompatibleWithEvent = (kind, evId, ev) => {
    if (!kind || kind === "hit" || kind === "replay" || kind === "youtube_edit") return true;
    if (kind === "story") return isStoryEvent(evId, ev);
    if (kind === "server") return isServerEvent(evId, ev);
    if (kind === "collab") return isCollabEvent(evId, ev);
    if (kind === "tournament") return isTournamentEvent(evId, ev);
    if (kind === "server_tournament") return isServerEvent(evId, ev) || isTournamentEvent(evId, ev);
    return true;
  };
  const PALETTE = ["#84CC99", "#7FB7FF", "#F1AC95", "#D9A7F0", "#68D3B8", "#E8C568", "#A7B5FF", "#F09CC4"];
  const CLASS_LABELS = {
    story: "스토리",
    server: "서버",
    collab: "합방",
    tournament: "대회·특집",
    edit: "편집 영상",
    replay: "다시보기",
    replayUpload: "YouTube 다시보기"
  };

  function stationLabel(station) {
    if (templateMode && station.classification === "replay" && !station.vodParts && !station.hasYtReplay) return "방송 기록";
    return CLASS_LABELS[station.classification] || "방송";
  }

  const isGenericTournamentTitle = title => {
    const cleaned = String(title || "").replace(/(?:[가-힣A-Za-z0-9]+\s*)?월드컵/g, "").trim();
    return Boolean(TOURNAMENT_TITLE_RE?.test(cleaned) || /대회|컵|월즈|올림픽|케스파/.test(cleaned));
  };

  const participationFor = (b, ev) => ev?.participations?.find(p => (p.broadcastId || p.broadcastKey) === b.id);

  function classifyStation(b, evId, ev, isEditCard, isWutheringStory, titleText, eventMap = null) {
    if (isEditCard) return "edit";
    if (templateMode) {
      const participation = participationFor(b, ev);
      if (participation?.participationRole === "spectating" || ev?.isWatchparty) return "replay";
      if (!participation && b && V.resolveWatchpartyFlag?.(b, activePack, eventMap)) return "replay";
      if (isStoryEvent(evId, ev)) return participation?.isActualParticipation === false ? "replay" : "story";
      if (isServerEvent(evId, ev)) return "server";
      if (isCollabEvent(evId, ev)) return "collab";
      if (isTournamentEvent(evId, ev)) return "tournament";
      return "replay";
    }
    if (isWutheringStory || isStoryEvent(evId, ev) || STORY_TITLE_RE?.test(titleText)) return "story";
    if (isServerEvent(evId, ev) || SERVER_TITLE_RE?.test(titleText)) return "server";
    if (isCollabEvent(evId, ev)) return "collab";
    const isWatchparty = Boolean(b && V.resolveWatchpartyFlag?.(b, activePack, eventMap));
    if (!isWatchparty && (isTournamentEvent(evId, ev) || isGenericTournamentTitle(titleText))) return "tournament";
    if (COLLAB_TITLE_RE?.test(titleText) || (b?.eventIds || []).some(id => COLLAB_EVENT_IDS.has(id))) return "collab";
    return "replay";
  }

  function editMatchesKindFilter(e, kind, model, hookText = "") {
    if (!kind || kind === "youtube_edit" || kind === "hit") return true;
    if (kind === "replay") return false;
    const isWeeklyHighlight = /하이라이트|핫클립/.test(e.title || "");
    const ownCats = Array.isArray(e.ownCategories) ? e.ownCategories : (Array.isArray(e.categories) ? e.categories : []);
    const ownGameCats = ownCats.filter(c => c !== "talk");
    const excludedEvIds = new Set(e.excludedActivityIds || []);
    const topicIds = new Set((e.topicActivityIds || []).filter(eid => !excludedEvIds.has(eid)));
    const relEventIds = new Set();
    for (const iv of (e.verifiedIntervals || [])) {
      const b = iv.broadcastId ? model.broadcastMap.get(iv.broadcastId) : null;
      for (const eid of (b?.eventIds || [])) {
        if (!excludedEvIds.has(eid)) relEventIds.add(eid);
      }
    }
    for (const rb of (e.relatedBroadcasts || [])) {
      if (rb.relationScope === "same_day_shared" && !(rb.intervals && rb.intervals.length)) continue;
      for (const eid of (rb.eventIds || [])) {
        if (!excludedEvIds.has(eid)) relEventIds.add(eid);
      }
    }
    const allEvIds = new Set([...topicIds, ...relEventIds]);
    const hay = [e.title, hookText, e.topicHint].filter(Boolean).join(" ");

    const matchesServer = () =>
      [...allEvIds].some(id => isServerEvent(id, model.eventMap.get(id)))
      || (!templateMode && Boolean(SERVER_TITLE_RE?.test(hay)));
    const matchesTournament = () => {
      if ([...allEvIds].some(id => isTournamentEvent(id, model.eventMap.get(id)))) return true;
      const isWatchparty = [...(e.verifiedIntervals || []), ...(e.relatedBroadcasts || [])].some(ref => {
        const b = ref?.broadcastId ? model.broadcastMap.get(ref.broadcastId) : ref;
        return Boolean(b && V.resolveWatchpartyFlag?.(b, activePack, model?.eventMap));
      });
      if (templateMode || isWatchparty) return false;
      const cleanedHay = String(hay || "").replace(/(?:[가-힣A-Za-z0-9]+\s*)?월드컵/g, "").trim();
      return Boolean(TOURNAMENT_TITLE_RE?.test(cleanedHay));
    };
    const matchesCollab = () =>
      [...allEvIds].some(id => isCollabEvent(id, model.eventMap.get(id)))
      || (!templateMode && Boolean(COLLAB_TITLE_RE?.test(hay)));

    if (kind === "server") return matchesServer();
    if (kind === "server_tournament") return matchesServer() || matchesTournament();
    if (kind === "collab") return matchesCollab();
    if (kind === "story") {
      if (EDIT_STORY_EXCL_RE?.test(hay)) return false;
      if ([...topicIds].some(id => isStoryEvent(id, model.eventMap.get(id)))) return true;
      const dynamicStoryCats = new Set([
        ...EDIT_STORY_CATS,
        ...(model?.events || []).filter(ev => isStoryEvent(ev.id, ev) && ev.category).map(ev => ev.category)
      ]);
      if (!isWeeklyHighlight && dynamicStoryCats.size > 0 && ownGameCats.length > 0 && !ownGameCats.some(c => dynamicStoryCats.has(c))) {
        return false;
      }
      if (templateMode) return [...relEventIds].some(id => isStoryEvent(id, model.eventMap.get(id)));
      return ownCats.some(c => dynamicStoryCats.has(c))
        || Boolean(EDIT_STORY_INCL_RE?.test(hay))
        || [...relEventIds].some(id => isStoryEvent(id, model.eventMap.get(id)));
    }
    if (kind === "tournament") return matchesTournament();
    return true;
  }

  const DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT = V.DEFAULT_REPLAY_KEY_WEIGHT || 70;
  const DEFAULT_TIMELINE_EDIT_HIT_WEIGHT = V.DEFAULT_EDIT_HIT_WEIGHT || 60;
  const parseHitWeight = (params, key, fallback) => {
    const raw = params.get(key);
    return raw !== null && raw !== "" ? V.normalizeKeyWeight(raw, fallback) : fallback;
  };
  function computeHitTier({
    isEditCard,
    viewCount,
    likeCount = 0,
    editWeight = 0,
    editScore,
    edit = null,
    broadcast,
    replayHitCut = DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT,
    editHitCut = DEFAULT_TIMELINE_EDIT_HIT_WEIGHT
  }) {
    if (isEditCard) {
      const hasCustomEdit = editHitCut !== DEFAULT_TIMELINE_EDIT_HIT_WEIGHT;
      if (edit && (edit.videoKind === "youtube_short" || edit.isShort) && V.shortHitTier) {
        return V.shortHitTier(edit, hasCustomEdit ? editHitCut : null);
      }
      if (edit && V.editHitTier) return V.editHitTier(edit, hasCustomEdit ? editHitCut : null);
      const delta = editHitCut - DEFAULT_TIMELINE_EDIT_HIT_WEIGHT;
      const megaCut = delta >= 0
        ? Math.max(editHitCut + 3.5, 86.0 + delta * 0.42)
        : Math.max(66.0, 86.0 + delta * 0.20);
      if (editWeight >= megaCut) return "mega";
      if (editWeight >= editHitCut) return "hit";
      return "";
    }
    const hasCustomReplay = replayHitCut !== DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT;
    if (broadcast && V.replayHitTier) {
      return V.replayHitTier(broadcast, hasCustomReplay ? V.replayScoreThreshold(replayHitCut) : null);
    }
    return "";
  }

  async function load() {
    const cached = window.DAYLINE_PERIOD_DATA || window.DAYLINE_REPORT_DATA;
    if (cached?.broadcasts) return cached;
    const ds = window.DaylineDataSource?.createDataSource ? window.DaylineDataSource.createDataSource() : null;
    if (ds) {
      return ds.fetchPeriod({ search: location.search, isTimeline: true });
    }
    const q = new URLSearchParams(location.search);
    const apiUrl = new URL("../api/period", location.href);
    // from/to selects a viewport. Only forward a historical lower bound outside the rolling year.
    const from = q.get("from"), to = q.get("to"), qEnd = q.get("end");
    const recentRange = from && to >= from && !qEnd && /^20\d{2}-\d{2}-\d{2}$/.test(to)
      && Date.parse(from) >= Date.now() - 366 * 86_400_000;
    const qFrom = recentRange ? null : from;
    const qBroadcast = q.get("broadcast");
    if (qFrom && /^20\d{2}-\d{2}-\d{2}$/.test(qFrom)) apiUrl.searchParams.set("from", qFrom);
    if (qEnd && /^20\d{2}-\d{2}-\d{2}$/.test(qEnd)) apiUrl.searchParams.set("end", qEnd);
    if (qBroadcast && /^(?:chzzk:[1-9]\d{0,19}|record:[a-z0-9_-]{1,32}:[A-Za-z0-9_-]{1,120})$/.test(qBroadcast)) {
      apiUrl.searchParams.set("broadcast", qBroadcast);
    }
    apiUrl.searchParams.set("months", "12");
    const boot = window.__DAYLINE_PERIOD_BOOT__;
    if (boot && boot.href === apiUrl.href) {
      delete window.__DAYLINE_PERIOD_BOOT__;
      return boot.promise;
    }
    const response = await fetch(apiUrl.href, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function init(rawData) {
    const yieldTask = () => typeof scheduler !== "undefined" && typeof scheduler.yield === "function"
      ? scheduler.yield()
      : new Promise(r => setTimeout(r, 0));
    const data = { ...rawData, defaultMonths: 12 };
    const dataForQuery = { ...data, defaultMonths: 12 };
    const model = V.normalize(data);
    const rawViewerCopy = b => displayCopy.broadcastText ? displayCopy.broadcastText(b, { mode: data.mode }) : { title: V.title(b), watchLead: V.why(b), reason: V.why(b), tag: "" };
    const viewerCopy = b => V.contextualBroadcastCopy ? V.contextualBroadcastCopy(b, rawViewerCopy(b), state, model.eventMap) : rawViewerCopy(b);
    const editHookText = (e, linkedBroadcast) => {
      const custom = displayCopy.editText ? displayCopy.editText(e)?.hook : "";
      if (custom) return cleanBroadcastWhy(custom, stripChannelPrefix(e?.title));
      if (e.topicHint && !/핵심 반응|확인한|관측|점수|(?:시간|분)\s*방송/.test(e.topicHint)) {
        const cleaned = cleanBroadcastWhy(e.topicHint, stripChannelPrefix(e?.title));
        if (cleaned) return cleaned;
      }
      if (/하이라이트|핫클립/.test(e?.title || "")) {
        const count = e?.relatedBroadcasts?.length || 0;
        if (count > 1) return `연결된 원방송 ${count}회차 주요 장면 모음`;
        if (linkedBroadcast) return `${sourceLabel(e)} · ${resolveBroadcastCardTitle(linkedBroadcast, rawViewerCopy(linkedBroadcast))}`;
        return "주간·월간 방송 핫클립 모음";
      }
      if (linkedBroadcast) {
        return `${sourceLabel(e)} · ${resolveBroadcastCardTitle(linkedBroadcast, rawViewerCopy(linkedBroadcast))}`;
      }
      return e.publishedDate ? `${e.publishedDate.replaceAll("-", ".")} 공개 YouTube 영상` : "YouTube 공개 영상";
    };
    const allEdits = V.collectEdits(data, model, { viewerCopy: rawViewerCopy });
    const allShorts = V.collectShorts ? V.collectShorts(data, model, { viewerCopy: rawViewerCopy }) : [];
    // Unlinked uploads belong on their publication day. They do not establish a broadcast.
    const replayUploads = [];
    if (templateMode) {
      const covered = new Set(model.catalog.flatMap(b => (b.links?.youtubeReplays || [])
        .filter(r => r.matchStatus !== "held").map(r => r.videoId)));
      for (const r of V.collectReplays(data, model)) {
        if (!r.videoId || covered.has(r.videoId) || !r.publishedDate || !D.externalUrl(r.url)) continue;
        if (r.matchStatus === "held" || r.playbackStatus === "withdrawn") continue;
        replayUploads.push(r);
        covered.add(r.videoId);
      }
    }
    const participationLabels = new Map();
    if (templateMode) {
      const groupLabel = $("mt-lane-pills")?.parentElement?.querySelector(".mt-pill-group-label");
      if (groupLabel) groupLabel.textContent = "주요 활동";
      const storyButton = document.querySelector('[data-mt-kind="story"]');
      if (storyButton) storyButton.textContent = "스토리 게임";
      for (const ev of model.events) {
        for (const p of V.activityScope(ev).participations) {
          if (!p.isActualParticipation) participationLabels.set(ev.id + ":" + (p.broadcastId || p.broadcastKey), p.roleLabel);
        }
      }
    }
    const domainClassificationFlags = (() => {
      let hasServerTournament = false, hasCollab = false, hasStory = false;
      for (const b of model.catalog) {
        const copy = rawViewerCopy(b);
        const evId = (b.eventIds || [])[0] || "";
        const ev = evId ? model.eventMap.get(evId) : null;
        const cls = classifyStation(b, evId, ev, false, Boolean(copy.isWutheringStory), b.title || "", model.eventMap);
        if (cls === "server" || cls === "tournament") hasServerTournament = true;
        else if (cls === "collab") hasCollab = true;
        else if (cls === "story") hasStory = true;
        if (hasServerTournament && hasCollab && hasStory) break;
      }
      if (!hasServerTournament || !hasCollab || !hasStory) {
        for (const ev of model.events) {
          if (isServerEvent(ev.id, ev) || isTournamentEvent(ev.id, ev)) hasServerTournament = true;
          if (isCollabEvent(ev.id, ev)) hasCollab = true;
          if (isStoryEvent(ev.id, ev)) hasStory = true;
        }
      }
      return {
        hasServerTournament,
        hasCollab,
        hasStory,
        hasEdits: allEdits.length > 0,
        hasShorts: allShorts.length > 0,
        hasReplays: model.catalog.length > 0 || replayUploads.length > 0
      };
    })();
    const eventColorMap = new Map();
    [...model.events].sort((a, b) => (a.ranges[0]?.start || 0) - (b.ranges[0]?.start || 0)).forEach((ev, idx) => {
      eventColorMap.set(ev.id, STORY_ACTIVITY_RULES[ev.id]?.accentColor || PALETTE[idx % PALETTE.length]);
    });

    const initParams = new URLSearchParams(location.search);
    const workspaceRange = window.DaylineDataSource?.workspaceWindow?.(location.search, data.broadcasts);
    if (workspaceRange) $("mt-calendar-link").href = workspaceRange.calendar;
    const noRecSignals = Boolean(templateMode && model.recommendationCapabilities?.overall === "none");
    let state = {
      ...V.stateFromQuery(dataForQuery, location.search, { library: templateMode }),
      replayWeight: V.DEFAULT_REPLAY_KEY_WEIGHT,
      customReplayWeight: false,
      youtubeWeight: V.DEFAULT_EDIT_KEY_WEIGHT,
      customYoutubeWeight: false
    };
    if (!initParams.has("months") && !initParams.has("viewStart") && !initParams.has("from") && !initParams.has("month")) {
      state = V.presetViewport(dataForQuery, state, 12);
    }
    const initDensity = initParams.get("density");
    let density = (initDensity === "key" || initDensity === "recommended" || initDensity === "all") ? initDensity : "all";
    if (noRecSignals) density = "all";
    let kindFilter = state.videoKind === "youtube_short" ? "youtube_short" : (state.videoKind === "youtube_edit" ? "youtube_edit" : "");
    if (templateMode && state.videoKind === "youtube_full_replay") kindFilter = "replay";
    let replayHitWeight = Math.max(20, parseHitWeight(initParams, "hrw", DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT));
    let youtubeHitWeight = Math.max(20, parseHitWeight(initParams, "hyw", DEFAULT_TIMELINE_EDIT_HIT_WEIGHT));
    const hasExplicitTargetParam = initParams.has("broadcast") || initParams.has("video") || initParams.has("scene");
    let viewLodMode = "detail";
    function requestedStationKey() {
      const video = state.focusedVideo;
      const editKey = video ? `edit:${video}` : "";
      // A video deep link can carry its parent broadcast as well.
      if (templateMode && video && (allEdits.some(e => e.videoId === video) || allShorts.some(e => e.videoId === video))) return editKey;
      return state.selected || editKey;
    }
    let activeStationKey = hasExplicitTargetParam ? requestedStationKey() : "";
    let selectedHighlightKey = activeStationKey || "";
    let savedDetailCamera = null;
    let flipTargetCamera = null;
    let win = null, currentStations = [], stationByKey = new Map();
  const recapSlug = String(
    model?.channelPack?.streamer?.slug
    || activePack.streamer?.slug
    || window.DAYLINE_CHANNEL_PACK?.streamer?.slug
    || data?.channelPack?.streamer?.slug
    || data?.channel?.id
    || "default"
  ).replace(/[^a-zA-Z0-9_-]/g, "_");
  const recapPicksStorageKey = `dayline:recapPicks:${recapSlug}`;
  const legacyRecapPicksStorageKey = data?.channel?.id
    ? `dayline:recapPicks:${String(data.channel.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`
    : "";
  const recapPicks = new Map();
  const visitedRandomKeys = new Set();
  let picksOnlyFilter = false;
  const parseRecapPicksArray = raw => {
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter(e => e && typeof e.id === "string" && e.id.trim()) : [];
    } catch {
      return [];
    }
  };
  const saveRecapPicks = () => {
    try { localStorage.setItem(recapPicksStorageKey, JSON.stringify([...recapPicks.values()].slice(0, 60))); } catch {}
  };
  const loadRecapState = () => {
    recapPicks.clear();
    try {
      for (const entry of parseRecapPicksArray(localStorage.getItem(recapPicksStorageKey))) {
        recapPicks.set(entry.id, entry);
      }
      if (legacyRecapPicksStorageKey && legacyRecapPicksStorageKey !== recapPicksStorageKey) {
        const legacyRaw = localStorage.getItem(legacyRecapPicksStorageKey);
        if (legacyRaw) {
          for (const entry of parseRecapPicksArray(legacyRaw)) {
            if (!recapPicks.has(entry.id)) recapPicks.set(entry.id, entry);
          }
          saveRecapPicks();
          try { localStorage.removeItem(legacyRecapPicksStorageKey); } catch {}
        }
      }
    } catch {}
    const urlPicks = (initParams.get("picks") || "").split(",").map(s => s.trim()).filter(Boolean).slice(0, 40);
    for (const pid of urlPicks) {
      if (!recapPicks.has(pid)) recapPicks.set(pid, { id: pid, kind: pid.startsWith("yt:") ? "edit" : "broadcast", label: pid, awardTag: "", at: Date.now() });
    }
  };
  const extractYoutubeVideoId = value => {
    const s = String(value || "").trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    const m = s.match(/(?:youtube\.com\/(?:watch\?.*?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
    return m ? m[1] : null;
  };
  const recapPickIdForStation = st => (st?.isEditCard && st?.edit?.videoId) ? `yt:${st.edit.videoId}` : (st?.broadcast?.id || st?.stationKey || "");
  const makePickEntryForStation = st => {
    const id = recapPickIdForStation(st);
    const vid = st?.edit?.videoId || extractYoutubeVideoId(st?.edits?.[0]?.url) || "";
    const thumbUrl = st?.thumbUrl || (vid ? `https://i.ytimg.com/vi/${vid}/mqdefault.jpg` : "");
    return {
      id,
      kind: st?.isEditCard ? "edit" : "broadcast",
      label: String(st?.title || id).slice(0, 80),
      broadcastId: st?.broadcast?.id || "",
      videoId: vid,
      date: st?.coordDate || st?.broadcast?.broadcastDate || "",
      views: Number(st?.viewCount || 0) || 0,
      thumbUrl,
      awardTag: "",
      at: Date.now()
    };
  };
  const AWARD_TAG_PRESETS = ["레전드", "최고의 합방", "올해의 게임", "웃음벨"];
  const resolvePickThumb = entry => {
    if (entry?.thumbUrl) return entry.thumbUrl;
    if (entry?.videoId) return `https://i.ytimg.com/vi/${entry.videoId}/mqdefault.jpg`;
    if (entry?.broadcastId && model.broadcastMap.has(entry.broadcastId)) {
      const b = model.broadcastMap.get(entry.broadcastId);
      return V.preferredBroadcastMedia?.(b, { ...mediaContext, allowEditThumb: false })?.thumbUrl
        || b?.thumbnail?.sourceUrl || b?.thumbnail?.url || b?.vodThumbnail?.sourceUrl || b?.vodThumbnail?.url || "";
    }
    return "";
  };
  const buildRecapPicksExportText = () => {
    const chName = data?.channel?.name || activePack.streamer?.name || "DAYLINE";
    const sorted = [...recapPicks.values()].sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")));
    const lines = [`[${chName} 올해의 결산 픽 (${sorted.length}선)]`];
    sorted.forEach((entry, idx) => {
      const dateStr = entry.date ? entry.date.replaceAll("-", ".") : (entry.kind === "edit" ? "편집본" : "방송");
      const tagStr = entry.awardTag ? `[${entry.awardTag}] ` : "";
      const u = new URL("../period/", location.href);
      if (entry.broadcastId) u.searchParams.set("broadcast", entry.broadcastId);
      if (entry.videoId) u.searchParams.set("video", entry.videoId);
      if (isViewerPreviewQueryTl) u.searchParams.set("viewer", "1");
      lines.push(`${idx + 1}. (${dateStr}) ${tagStr}${entry.label || entry.id}`);
      lines.push(`   ${u.href}`);
    });
    return lines.join("\n");
  };
  const syncRecapUi = () => {
    const picksPill = $("mt-picks-pill"), picksCount = $("mt-picks-count"), boardBtn = $("mt-picks-board-btn");
    if (picksCount) { picksCount.textContent = String(recapPicks.size); picksCount.hidden = recapPicks.size === 0; }
    if (picksPill) picksPill.setAttribute("aria-pressed", String(picksOnlyFilter));
    if (boardBtn) boardBtn.hidden = recapPicks.size === 0;
    for (const card of document.querySelectorAll(".mt-card[data-mt-station]")) {
      const st = stationByKey.get(card.dataset.mtStation);
      if (!st) continue;
      const pid = recapPickIdForStation(st);
      const picked = recapPicks.has(pid) || Boolean(st.broadcast?.id && recapPicks.has(st.broadcast.id));
      card.classList.toggle("is-recap-picked", picked);
      let badgeBox = card.querySelector(".mt-card-recap-badges");
      if (picked) {
        if (!badgeBox) {
          badgeBox = el("span", "mt-card-recap-badges");
          card.querySelector(".mt-card-frame")?.append(badgeBox);
        }
        badgeBox.replaceChildren(el("span", "mt-card-recap-badge is-pick", "★"));
      } else if (badgeBox) {
        badgeBox.remove();
      }
    }
  };
  const toggleRecapPickStation = st => {
    const pid = recapPickIdForStation(st);
    if (!pid) return false;
    if (recapPicks.has(pid)) recapPicks.delete(pid);
    else recapPicks.set(pid, makePickEntryForStation(st));
    if (recapPicks.size === 0 && picksOnlyFilter) { picksOnlyFilter = false; saveRecapPicks(); syncRecapUi(); render({ refit: false }); return false; }
    saveRecapPicks();
    syncRecapUi();
    if (picksOnlyFilter) render({ refit: false });
    return recapPicks.has(pid);
  };
  const openPicksBoardDialog = () => {
    const dlg = $("mt-picks-dialog");
    if (!dlg) return;
    dlg.replaceChildren();
    const head = el("div", "dialog-heading");
    const hCopy = el("div", "archive-day-heading-copy");
    const h2 = el("h2", "", `🏆 올해의 결산 픽 보드 (${recapPicks.size}개)`);
    h2.id = "mt-picks-dialog-title";
    hCopy.append(h2, el("p", "archive-day-count", "1월 → 12월 순서로 담은 명장면입니다. 부문 태그를 달아 텍스트나 링크로 공유할 수 있습니다."));
    const nav = el("div", "mt-modal-nav");
    const note = el("span", "mt-picks-board-note");
    const flashNote = msg => { note.textContent = msg; setTimeout(() => { if (note.textContent === msg) note.textContent = ""; }, 2200); };
    const copyTextBtn = button("mt-recap-action-btn is-pick is-award-copy", "📋 결산 목록 복사", async () => {
      try { await navigator.clipboard.writeText(buildRecapPicksExportText()); flashNote("목록 복사됨!"); }
      catch { flashNote("복사 실패"); }
    });
    const shareBtn = button("mt-recap-action-btn", "공유 링크 복사", async () => {
      const u = new URL("../period/", location.href);
      if (recapPicks.size) u.searchParams.set("picks", [...recapPicks.keys()].join(","));
      if (isViewerPreviewQueryTl) u.searchParams.set("viewer", "1");
      try { await navigator.clipboard.writeText(u.href); flashNote("링크 복사됨!"); }
      catch { flashNote("주소 복사 실패"); }
    });
    const closeBtn = button("dialog-close", null, () => { try { dlg.close(); } catch { dlg.removeAttribute("open"); } });
    closeBtn.setAttribute("aria-label", "결산 픽 보드 닫기");
    closeBtn.append(icon("close", "tiny"));
    nav.append(note, copyTextBtn, shareBtn, closeBtn);
    head.append(hCopy, nav);
    dlg.append(head);

    const body = el("div", "mt-picks-board-body");
    const sorted = [...recapPicks.values()].sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")));
    if (!sorted.length) {
      body.append(el("p", "record-title", "아직 담은 결산 픽이 없습니다. 카드 상세 창에서 '☆ 결산 픽'을 눌러 담아 보세요."));
    } else {
      const grid = el("div", "mt-picks-board-grid");
      for (const entry of sorted) {
        const card = el("article", "mt-picks-board-card");
        const thumbUrl = resolvePickThumb(entry);
        if (thumbUrl) {
          const img = el("img", "mt-picks-board-thumb");
          img.src = thumbUrl; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
          card.append(img);
        }
        const meta = el("div", "mt-picks-board-meta");
        const monthText = entry.date ? entry.date.replaceAll("-", ".") : (entry.kind === "edit" ? "YouTube 편집본" : "방송 기록");
        meta.append(el("span", "", monthText), el("span", "", entry.views > 0 ? formatViews(entry.views) : (entry.kind === "edit" ? "편집본" : "방송")));
        card.append(meta, el("h3", "mt-picks-board-title", entry.label || entry.id));
        const tagRow = el("div", "mt-award-tag-row");
        for (const preset of AWARD_TAG_PRESETS) {
          const chipBtn = button("mt-award-tag-chip", preset, () => {
            entry.awardTag = entry.awardTag === preset ? "" : preset;
            recapPicks.set(entry.id, entry);
            saveRecapPicks();
            openPicksBoardDialog();
          });
          chipBtn.setAttribute("aria-pressed", String(entry.awardTag === preset));
          tagRow.append(chipBtn);
        }
        const tagInput = document.createElement("input");
        tagInput.type = "text";
        tagInput.maxLength = 24;
        tagInput.className = "mt-award-tag-input";
        tagInput.placeholder = "부문·한줄 메모 (선택)";
        tagInput.value = entry.awardTag || "";
        tagInput.setAttribute("aria-label", `${entry.label || entry.id} 부문 태그`);
        tagInput.addEventListener("change", () => {
          entry.awardTag = tagInput.value.trim().slice(0, 24);
          recapPicks.set(entry.id, entry);
          saveRecapPicks();
          tagRow.querySelectorAll(".mt-award-tag-chip").forEach(b => b.setAttribute("aria-pressed", String(b.textContent === entry.awardTag)));
        });
        card.append(tagRow, tagInput);
        const acts = el("div", "mt-picks-board-actions");
        const jumpBtn = button("mt-recap-action-btn is-pick", "바로 보기", () => {
          try { dlg.close(); } catch { dlg.removeAttribute("open"); }
          const targetSt = currentStations.find(s => recapPickIdForStation(s) === entry.id || (entry.videoId && s.edit?.videoId === entry.videoId) || (entry.broadcastId && s.broadcast?.id === entry.broadcastId));
          if (targetSt) { focusStation(targetSt.stationKey, true); openPopover(targetSt, ensureStationCardMounted(targetSt.stationKey)); }
          else {
            const pUrl = new URL("../period/", location.href);
            if (entry.broadcastId) pUrl.searchParams.set("broadcast", entry.broadcastId);
            if (entry.videoId) pUrl.searchParams.set("video", entry.videoId);
            if (isViewerPreviewQueryTl) pUrl.searchParams.set("viewer", "1");
            location.href = pUrl.href;
          }
        });
        const rmBtn = button("mt-recap-action-btn", "제거", () => {
          recapPicks.delete(entry.id);
          saveRecapPicks();
          syncRecapUi();
          openPicksBoardDialog();
        });
        acts.append(jumpBtn, rmBtn);
        card.append(acts);
        grid.append(card);
      }
      body.append(grid);
    }
    dlg.append(body);
    if (typeof dlg.showModal === "function" && !dlg.open) { try { dlg.showModal(); } catch { dlg.setAttribute("open", ""); } }
    else dlg.setAttribute("open", "");
  };
  loadRecapState();
  window.addEventListener("storage", ev => {
    if (ev.key === recapPicksStorageKey || (legacyRecapPicksStorageKey && ev.key === legacyRecapPicksStorageKey)) {
      loadRecapState();
      syncRecapUi();
      if (picksOnlyFilter) render({ refit: false });
    }
  });
    let rulerTicks = [];
    let minimapState = { canvasW: 1200, canvasH: 480, minFitScale: 0.28, defaultDetailScale: 0.28, laneMeta: [], dividerY: null };
    let camera = { x: 0, y: 0, scale: 1 };
    let cameraRAF = 0, motionRAF = 0, drag = null, overviewDrag = null, suppressClickUntil = 0, popReturnEl = null;
    let tiltCard = null, tiltCardRect = null;
    let deferredCards = [], primaryLcpStationKey = "";
    let detailCardSlots = [], detailSlotByKey = new Map();
    let hasInitializedCamera = false;
    let lastOverviewSize = { w: 0, h: 0 };
    let lastMountSignature = "";
    let lastApplyCamSig = "";
    let zoomContrastBand = -1;
    let lastMiniSig = "";
    let minimapSvgWinEl = null;

    const viewport = $("mt-viewport"), camEl = $("mt-camera"), worldEl = $("mt-world"), popover = $("mt-popover"), ovPreview = $("mt-ov-preview");
    const fitBtnEl = $("mt-fit-btn"), overviewToggleEl = $("mt-overview-toggle"), zoomValueEl = $("mt-zoom-value");
    const minimapTrackEl = $("mt-minimap-track"), minimapWindowEl = $("mt-minimap-window");
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
    const finePointer = () => matchMedia("(hover: hover) and (pointer: fine)").matches;

    function syncLinks(pushHistory = false) {
      if (!win) return;
      const effectiveVideoKind = (kindFilter === "youtube_edit" || kindFilter === "youtube_short") ? kindFilter : "";
      const explicitSelected = state.explicitSelected ? state.selected : "";
      const explicitScene = state.explicitSelected ? state.scene : "";
      const periodQueryState = { ...state, selected: explicitSelected, scene: explicitScene, allRecords: false, replayWeight: V.DEFAULT_REPLAY_KEY_WEIGHT, customReplayWeight: false, youtubeWeight: V.DEFAULT_EDIT_KEY_WEIGHT, customYoutubeWeight: false, videoKind: effectiveVideoKind };
      const isDefaultAnnualViewport = Boolean(
        model?.domain &&
        Math.abs((state.viewStart ?? 0) - model.domain.start) < D.DAY &&
        Math.abs((state.viewEnd ?? 0) - model.domain.endExclusive) < D.DAY &&
        !state.monthScope
      );
      const hasScopedQuery = Boolean(
        !isDefaultAnnualViewport ||
        explicitSelected ||
        state.focusedVideo ||
        state.search ||
        state.category ||
        state.event ||
        state.monthScope ||
        effectiveVideoKind ||
        state.sceneOnly ||
        state.playableOnly ||
        (state.archiveKind && state.archiveKind !== "all") ||
        (state.sort && state.sort !== "recommended")
      );
      const q = hasScopedQuery ? V.queryFromState(periodQueryState) : new URLSearchParams();
      workspaceRange?.preserve(q);
      const pUrl = new URL("../period/", location.href);
      if (isViewerPreviewQueryTl) q.set("viewer", "1");
      pUrl.search = q.toString();
      $("mt-period-link").href = pUrl.href;
      const dUrl = new URL("../", location.href);
      const hasF = Boolean(state.search || state.category || state.event || effectiveVideoKind || explicitSelected || state.focusedVideo);
      if (hasF) {
        dUrl.searchParams.set("view", "search");
        if (win?.period?.startDate && win?.period?.endDate) { dUrl.searchParams.set("from", win.period.startDate); dUrl.searchParams.set("to", win.period.endDate); }
        if (state.search) dUrl.searchParams.set("q", state.search);
        if (state.category) dUrl.searchParams.set("category", state.category);
        if (state.event && !model.eventMap.get(state.event)?.isDerivedCollab) dUrl.searchParams.set("activity", state.event);
        if (effectiveVideoKind) dUrl.searchParams.set("videoKind", effectiveVideoKind);
        if (explicitSelected) dUrl.searchParams.set("broadcast", explicitSelected);
        if (state.focusedVideo) dUrl.searchParams.set("video", state.focusedVideo);
      }
      workspaceRange?.search(dUrl.searchParams);
      if (isViewerPreviewQueryTl) dUrl.searchParams.set("viewer", "1");
      $("mt-dayline-link").href = dUrl.href;
      try {
        const cur = new URL(location.href);
        const tlQ = new URLSearchParams(q.toString());
        if (density !== "all") tlQ.set("density", density);
        else tlQ.delete("density");
        if (replayHitWeight !== DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT) tlQ.set("hrw", String(replayHitWeight));
        if (youtubeHitWeight !== DEFAULT_TIMELINE_EDIT_HIT_WEIGHT) tlQ.set("hyw", String(youtubeHitWeight));
        if (isViewerPreviewQueryTl) tlQ.set("viewer", "1");
        cur.search = tlQ.toString();
        history[pushHistory ? "pushState" : "replaceState"](history.state, "", cur);
      } catch {}
    }

    function clampCamera(cam) {
      const vw = Math.max(240, viewport.clientWidth || 960);
      const vh = Math.max(180, viewport.clientHeight || 560);
      const cw = Math.max(1, minimapState.canvasW), ch = Math.max(1, minimapState.canvasH);
      if (viewLodMode === "overview") {
        const minY = ch <= vh ? 0 : (vh - ch - 28);
        const maxY = 0;
        return {
          scale: 1,
          x: 0,
          y: clamp(cam.y, Math.min(minY, maxY), Math.max(minY, maxY))
        };
      }
      const s = clamp(cam.scale, minimapState.minFitScale || 0.30, 2.5);
      const scaledW = cw * s, scaledH = ch * s;
      const minX = scaledW <= vw ? (vw - scaledW) / 2 : (vw - scaledW - 140);
      const maxX = scaledW <= vw ? (vw - scaledW) / 2 : 120;
      const minY = scaledH <= vh ? Math.max(10, (vh - scaledH) / 2) : (vh - scaledH - 64);
      const maxY = scaledH <= vh ? Math.max(10, (vh - scaledH) / 2) : 28;
      return {
        scale: s,
        x: clamp(cam.x, Math.min(minX, maxX), Math.max(minX, maxX)),
        y: clamp(cam.y, Math.min(minY, maxY), Math.max(minY, maxY))
      };
    }

    function hideOverviewPreview() {
      if (!ovPreview || (ovPreview.hidden && !ovPreview.childElementCount)) return;
      ovPreview.hidden = true;
      ovPreview.replaceChildren();
    }

    function showOverviewPreview(st, anchorEl) {
      if (!ovPreview || !st || viewLodMode !== "overview") return;
      ovPreview.replaceChildren();
      const frameEl = $("mt-frame");
      const frameRect = frameEl?.getBoundingClientRect();
      const anchorRect = anchorEl?.getBoundingClientRect();

      const thumbUrl = st.thumbUrl && !mediaContext.failedImageUrls.has(st.thumbUrl)
        ? (V.compactThumbUrl ? V.compactThumbUrl(st.thumbUrl, "card") : st.thumbUrl)
        : (st.thumbObj ? V.imagePath(st.thumbObj, mediaContext) : null);
      if (thumbUrl) {
        const thWrap = el("div", "mt-ov-preview-thumb");
        const im = el("img");
        im.src = thumbUrl;
        im.alt = "";
        im.width = 240;
        im.height = 135;
        im.referrerPolicy = "no-referrer";
        thWrap.append(im);
        ovPreview.append(thWrap);
      }

      const body = el("div", "mt-ov-preview-body");
      const badgeRow = el("div", "mt-ov-preview-badges");
      if (st.hitTier === "mega") badgeRow.append(el("span", "mt-ov-badge is-mega", "🔥 화제"));
      else if (st.hitTier === "hit") badgeRow.append(el("span", "mt-ov-badge is-hit", "인기"));
      if (st.broadcast?.isKey && !st.isEditCard) badgeRow.append(el("span", "mt-ov-badge is-key", "핵심"));
      badgeRow.append(el("span", "mt-ov-badge", cleanServerText(st.arcTitle || stationLabel(st))));
      body.append(badgeRow, el("strong", "mt-ov-preview-title", st.title));
      const metaParts = [st.longDate || st.dateText, formatViews(st.viewCount), compactSeconds(st.durationSeconds)].filter(Boolean);
      if (metaParts.length) body.append(el("p", "mt-ov-preview-meta", metaParts.join(" · ")));
      body.append(el("span", "mt-ov-preview-hint", "클릭하여 이 시점으로 확대 →"));
      ovPreview.append(body);
      ovPreview.hidden = false;

      if (frameRect && anchorRect) {
        const cardW = Math.min(288, Math.max(210, frameRect.width - 24));
        const cardH = ovPreview.offsetHeight || 190;
        let left = anchorRect.left - frameRect.left + anchorRect.width / 2 - cardW / 2;
        left = clamp(left, 12, Math.max(12, frameRect.width - cardW - 12));
        let top = anchorRect.top - frameRect.top - cardH - 12;
        if (top < 42) top = anchorRect.bottom - frameRect.top + 10;
        top = clamp(top, 42, Math.max(42, frameRect.height - cardH - 14));
        ovPreview.style.left = Math.round(left) + "px";
        ovPreview.style.top = Math.round(top) + "px";
      }
    }

    function ensureStationCardMounted(stationKey) {
      const slot = stationKey ? detailSlotByKey.get(stationKey) : null;
      if (!slot || viewLodMode !== "detail") return null;
      if (!slot.cardEl) {
        slot.cardEl = slot.makeCardFn();
        slot.laneEl.append(slot.cardEl);
      }
      return slot.cardEl;
    }

    function syncVisibleDetailCards() {
      if (viewLodMode !== "detail" || !detailCardSlots.length) return;
      const vw = Math.max(240, viewport.clientWidth || 960);
      const refCam = flipTargetCamera || camera;
      const sc = Math.max(0.25, refCam.scale || 1);
      const qLeft = Math.round((-refCam.x / sc) / 200);
      const qRight = Math.round(((vw - refCam.x) / sc) / 200);
      const curQLeft = flipTargetCamera ? Math.round((-camera.x / Math.max(0.25, camera.scale || 0.25)) / 200) : qLeft;
      const curQRight = flipTargetCamera ? Math.round(((vw - camera.x) / Math.max(0.25, camera.scale || 0.25)) / 200) : qRight;
      const popOpen = Boolean(popover?.open || popover?.hasAttribute("open"));
      const mountSig = `${vw}|${qLeft}|${qRight}|${curQLeft}|${curQRight}|${activeStationKey}|${flipTargetCamera ? 1 : 0}|${popOpen ? 1 : 0}`;
      if (mountSig === lastMountSignature) return;
      lastMountSignature = mountSig;

      let mountLeft = (-refCam.x / sc) - 1050;
      let mountRight = ((vw - refCam.x) / sc) + 1050;
      if (flipTargetCamera) {
        const curSc = Math.max(0.25, camera.scale || 0.25);
        mountLeft = Math.min(mountLeft, (-camera.x / curSc) - 600);
        mountRight = Math.max(mountRight, ((vw - camera.x) / curSc) + 600);
      }
      const unmountLeft = mountLeft - 1050;
      const unmountRight = mountRight + 1050;
      const focusedEl = document.activeElement;
      for (const slot of detailCardSlots) {
        const isPinned = slot.stationKey === activeStationKey;
        const inMountRange = slot.right >= mountLeft && slot.left <= mountRight;
        if (!slot.cardEl && (inMountRange || isPinned)) {
          slot.cardEl = slot.makeCardFn();
          slot.laneEl.append(slot.cardEl);
        } else if (slot.cardEl && !isPinned && !popOpen && slot.cardEl !== focusedEl) {
          if (slot.right < unmountLeft || slot.left > unmountRight) {
            for (let i = deferredCards.length - 1; i >= 0; i--) {
              if (deferredCards[i].stationKey === slot.stationKey) deferredCards.splice(i, 1);
            }
            slot.cardEl.remove();
            slot.cardEl = null;
          }
        }
      }
    }

    function syncRulerAndMinimap() {
      const vw = Math.max(1, viewport.clientWidth || 960);
      const vh = Math.max(1, viewport.clientHeight || 560);
      const placedPx = [];
      let lastMonthPx = -1000;
      for (const tick of rulerTicks) {
        if (!tick.isMonth) continue;
        const px = Math.round(camera.x + tick.x * camera.scale);
        if (px < -48 || px > vw - 24 || px - lastMonthPx < 64) {
          if (!tick.hidden) { tick.el.hidden = true; tick.hidden = true; }
          continue;
        }
        if (tick.hidden) { tick.el.hidden = false; tick.hidden = false; }
        if (tick.lastLeft !== px) { tick.el.style.left = px + "px"; tick.lastLeft = px; }
        lastMonthPx = px;
        placedPx.push(px);
      }
      let mIdx = 0;
      let lastDayPx = -1000;
      for (const tick of rulerTicks) {
        if (tick.isMonth) continue;
        const px = Math.round(camera.x + tick.x * camera.scale);
        if (camera.scale < 0.45 || px < 8 || px > vw - 36) {
          if (!tick.hidden) { tick.el.hidden = true; tick.hidden = true; }
          continue;
        }
        while (mIdx < placedPx.length && placedPx[mIdx] <= px - 58) mIdx++;
        const collidesMonth = (mIdx < placedPx.length && Math.abs(placedPx[mIdx] - px) < 58)
          || (mIdx > 0 && Math.abs(placedPx[mIdx - 1] - px) < 58);
        if (collidesMonth || px - lastDayPx < 58) {
          if (!tick.hidden) { tick.el.hidden = true; tick.hidden = true; }
          continue;
        }
        if (tick.hidden) { tick.el.hidden = false; tick.hidden = false; }
        if (tick.lastLeft !== px) { tick.el.style.left = px + "px"; tick.lastLeft = px; }
        lastDayPx = px;
      }

      const track = minimapTrackEl || $("mt-minimap-track"), winEl = minimapWindowEl || $("mt-minimap-window"), svgWin = minimapSvgWinEl || $("mt-mini-viewport-svg");
      if (!track || !svgWin) return;
      const cw = Math.max(1, minimapState.canvasW), ch = Math.max(1, minimapState.canvasH);
      const miniW = Math.max(180, minimapState.miniW || 262), miniH = Math.max(48, minimapState.miniH || 74);
      const padY = Number.isFinite(minimapState.padY) ? minimapState.padY : 5;
      const visX = clamp(-camera.x / camera.scale, 0, cw);
      const visY = clamp(-camera.y / camera.scale, 0, ch);
      const visW = Math.max(24, Math.min(cw - visX, vw / camera.scale));
      const visH = Math.max(24, Math.min(ch - visY, vh / camera.scale));
      const rx = (visX / cw) * miniW;
      const ry = clamp(padY + (visY / ch) * (miniH - padY * 2), 2, miniH - 6);
      const rw = clamp((visW / cw) * miniW, 8, Math.max(8, miniW - rx));
      const rh = clamp((visH / ch) * (miniH - padY * 2), 8, Math.max(8, miniH - ry - 1));
      const miniSig = `${rx.toFixed(1)}|${ry.toFixed(1)}|${rw.toFixed(1)}|${rh.toFixed(1)}`;
      if (miniSig === lastMiniSig) return;
      lastMiniSig = miniSig;
      svgWin.setAttribute("x", rx.toFixed(1));
      svgWin.setAttribute("y", ry.toFixed(1));
      svgWin.setAttribute("width", rw.toFixed(1));
      svgWin.setAttribute("height", rh.toFixed(1));
      if (winEl) {
        winEl.style.left = ((visX / cw) * 100).toFixed(2) + "%";
        winEl.style.width = ((visW / cw) * 100).toFixed(2) + "%";
      }
      track.setAttribute("aria-valuenow", String(Math.round((visX / Math.max(1, cw - visW)) * 100)));
    }

    function hydrateVisibleCardImages() {
      if (viewLodMode === "overview" || !deferredCards.length) return;
      const vw = Math.max(240, viewport.clientWidth || 960);
      const refCam = flipTargetCamera || camera;
      const sc = Math.max(0.2, refCam.scale || 1);
      const strictLeft = (-refCam.x / sc) - 80;
      const strictRight = ((vw - refCam.x) / sc) + 80;
      const visLeft = flipTargetCamera ? strictLeft - 360 : (-refCam.x / sc) - 900;
      const visRight = flipTargetCamera ? strictRight + 360 : ((vw - refCam.x) / sc) + 900;
      const remaining = [];
      for (const entry of deferredCards) {
        if (entry.right >= visLeft && entry.left <= visRight) {
          const img = entry.img;
          if (img && img.dataset.deferSrc) {
            const isHero = Boolean(primaryLcpStationKey && entry.stationKey === primaryLcpStationKey);
            const isInViewport = entry.right >= strictLeft && entry.left <= strictRight;
            img.loading = (isHero || isInViewport) ? "eager" : "lazy";
            if (isHero) img.fetchPriority = "high";
            if (img.dataset.deferSizes) { img.sizes = img.dataset.deferSizes; delete img.dataset.deferSizes; }
            if (img.dataset.deferSrcset) { img.srcset = img.dataset.deferSrcset; delete img.dataset.deferSrcset; }
            img.src = img.dataset.deferSrc;
            delete img.dataset.deferSrc;
          }
        } else {
          remaining.push(entry);
        }
      }
      deferredCards = remaining;
    }

    function applyCamera(opts = {}) {
      if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
      tiltCardRect = null;
      if (!opts.skipClamp && !flipTargetCamera) {
        camera = clampCamera(camera);
      }
      if (camEl) {
        camEl.style.setProperty("--cam-x", camera.x.toFixed(1) + "px");
        camEl.style.setProperty("--cam-y", camera.y.toFixed(1) + "px");
        camEl.style.setProperty("--cam-scale", camera.scale.toFixed(4));
      }
      const isOverview = viewLodMode === "overview";
      let nextZoomBand = 0;
      if (isOverview) {
        nextZoomBand = 1;
      } else if (zoomContrastBand === 2) {
        nextZoomBand = camera.scale >= 0.64 ? 0 : (camera.scale >= 0.42 ? 1 : 2);
      } else if (zoomContrastBand === 1) {
        nextZoomBand = camera.scale >= 0.64 ? 0 : (camera.scale < 0.39 ? 2 : 1);
      } else {
        nextZoomBand = camera.scale < 0.39 ? 2 : (camera.scale < 0.60 ? 1 : 0);
      }
      const zoomPct = Math.round(camera.scale * 100);
      const applyCamSig = `${viewLodMode}|${zoomPct}|${nextZoomBand}`;
      if (applyCamSig !== lastApplyCamSig) {
        lastApplyCamSig = applyCamSig;
        viewport.dataset.lodMode = viewLodMode;
        delete viewport.dataset.cardLod;
        fitBtnEl?.setAttribute("aria-pressed", String(isOverview));
        overviewToggleEl?.setAttribute("aria-pressed", String(isOverview));
        const ovSpan = overviewToggleEl?.querySelector("span");
        if (ovSpan) ovSpan.textContent = isOverview ? "최근 상세 보기" : "1년 전체 조망";
        if (zoomValueEl) {
          zoomValueEl.textContent = isOverview ? "전체 조망" : `최근 확대 · ${zoomPct}%`;
        }
        if (nextZoomBand !== zoomContrastBand) {
          zoomContrastBand = nextZoomBand;
          viewport.classList.toggle("is-zoom-overview", nextZoomBand >= 1);
          viewport.classList.toggle("is-zoom-deep", !isOverview && nextZoomBand === 2);
        }
      }
      if (!isOverview) {
        hideOverviewPreview();
        syncVisibleDetailCards();
        syncRulerAndMinimap();
        hydrateVisibleCardImages();
      } else {
        syncRulerAndMinimap();
      }
    }

    function stopMotion() {
      cancelAnimationFrame(motionRAF); motionRAF = 0;
      cancelAnimationFrame(cameraRAF); cameraRAF = 0;
      flipTargetCamera = null;
    }

    function moveCamera(target, animate = true) {
      stopMotion();
      const clamped = clampCamera(target);
      if (!animate || reduced()) {
        camera = clamped;
        applyCamera();
        return;
      }
      const start = { ...camera }, t0 = performance.now(), dur = 280;
      const step = now => {
        const p = clamp((now - t0) / dur, 0, 1);
        const ease = 1 - Math.pow(1 - p, 3);
        camera = {
          x: start.x + (clamped.x - start.x) * ease,
          y: start.y + (clamped.y - start.y) * ease,
          scale: start.scale + (clamped.scale - start.scale) * ease
        };
        applyCamera();
        if (p < 1) motionRAF = requestAnimationFrame(step);
        else motionRAF = 0;
      };
      motionRAF = requestAnimationFrame(step);
    }

    function animateFlipCamera(startCam, endCam) {
      stopMotion();
      flipTargetCamera = endCam;
      camera = { ...startCam };
      applyCamera({ skipClamp: true });
      const t0 = performance.now(), dur = 300;
      const step = now => {
        const p = clamp((now - t0) / dur, 0, 1);
        if (p < 1) {
          const ease = 1 - Math.pow(1 - p, 3);
          camera = {
            x: startCam.x + (endCam.x - startCam.x) * ease,
            y: startCam.y + (endCam.y - startCam.y) * ease,
            scale: startCam.scale + (endCam.scale - startCam.scale) * ease
          };
          applyCamera({ skipClamp: true });
          motionRAF = requestAnimationFrame(step);
        } else {
          flipTargetCamera = null;
          motionRAF = 0;
          camera = { ...endCam };
          applyCamera();
        }
      };
      motionRAF = requestAnimationFrame(step);
    }

    function zoomAt(factor, clientX, clientY) {
      stopMotion();
      if (viewLodMode === "overview") {
        if (factor > 1.01) {
          savedDetailCamera = null;
          enterDetailFromOverview({ stationKey: activeStationKey, clientX, clientY, mode: "wheel" });
        }
        return;
      }
      const r = viewport.getBoundingClientRect();
      const sx = Number.isFinite(clientX) ? clientX - r.left : r.width / 2;
      const sy = Number.isFinite(clientY) ? clientY - r.top : r.height / 2;
      const minScale = minimapState.minFitScale || 0.30;
      const nextScale = clamp(camera.scale * factor, minScale, 2.5);
      if (Math.abs(nextScale - camera.scale) < 0.002) return;
      const wx = (sx - camera.x) / camera.scale;
      const wy = (sy - camera.y) / camera.scale;
      camera = clampCamera({
        scale: nextScale,
        x: sx - wx * nextScale,
        y: sy - wy * nextScale
      });
      applyCamera();
    }

    function resolveVisibleActiveStationKey() {
      if (!currentStations.length) return "";
      const vw = Math.max(240, viewport.clientWidth || 960);
      const vh = Math.max(180, viewport.clientHeight || 560);
      const candidateKey = activeStationKey || selectedHighlightKey;
      if (candidateKey) {
        const cur = currentStations.find(s => s.stationKey === candidateKey);
        if (cur && Number.isFinite(cur.left) && Number.isFinite(cur.miniY)) {
          const sx = camera.x + (cur.left + (cur.cardW || 154) * 0.5) * camera.scale;
          const sy = camera.y + (cur.miniY + (cur.cardH || 136) * 0.5) * camera.scale;
          if (sx >= -80 && sx <= vw + 80 && sy >= -80 && sy <= vh + 80) {
            return cur.stationKey;
          }
        }
      }
      let best = currentStations[0], bestDist = Infinity;
      for (const st of currentStations) {
        if (!Number.isFinite(st.left) || !Number.isFinite(st.miniY)) continue;
        const sx = camera.x + (st.left + (st.cardW || 154) * 0.5) * camera.scale;
        const sy = camera.y + (st.miniY + (st.cardH || 136) * 0.5) * camera.scale;
        const d = Math.hypot(sx - vw * 0.5, sy - vh * 0.5);
        if (d < bestDist) { bestDist = d; best = st; }
      }
      return best?.stationKey || "";
    }

    function enterDetailFromOverview({
      stationKey = "",
      anchorEl = null,
      clientX = NaN,
      clientY = NaN,
      mode = "focus",
      targetScale = null,
      restoreCamera = null,
      animate = true
    } = {}) {
      stopMotion();
      hideOverviewPreview();
      const vpRect = viewport.getBoundingClientRect();
      const vw = Math.max(240, vpRect.width || viewport.clientWidth || 960);
      const vh = Math.max(180, vpRect.height || viewport.clientHeight || 560);
      const clickedNode = anchorEl?.closest?.(".mt-ov-node") || null;
      let ovSt = (stationKey && currentStations.find(s => s.stationKey === stationKey))
        || (clickedNode?.dataset?.mtStation ? currentStations.find(s => s.stationKey === clickedNode.dataset.mtStation) : null)
        || null;
      const hasClientCoords = Number.isFinite(clientX) && Number.isFinite(clientY) && (clientX !== 0 || clientY !== 0);
      if (!ovSt && currentStations.length) {
        if (hasClientCoords) {
          const localX = clientX - vpRect.left;
          const ovWorldY = (clientY - vpRect.top) - (camera.y || 0);
          let best = currentStations[0], bestDist = Infinity;
          for (const s of currentStations) {
            const dx = (s.ovX ?? localX) - localX;
            const dy = ((s.ovY ?? ovWorldY) - ovWorldY) * 1.4;
            const d = Math.hypot(dx, dy);
            if (d < bestDist) { bestDist = d; best = s; }
          }
          ovSt = best;
        } else {
          ovSt = currentStations.find(s => s.stationKey === activeStationKey) || currentStations.at(-1);
        }
      }

      const nodeEl = clickedNode
        || (ovSt ? $("mt-lanes")?.querySelector(`.mt-ov-node[data-mt-station="${CSS.escape(ovSt.stationKey)}"]`) : null);
      const nodeRect = nodeEl?.getBoundingClientRect();
      const ovCx = nodeRect && nodeRect.width > 0
        ? (nodeRect.left + nodeRect.width * 0.5 - vpRect.left)
        : (hasClientCoords ? (clientX - vpRect.left) : (ovSt?.ovX ?? vw * 0.5));
      const ovCy = nodeRect && nodeRect.height > 0
        ? (nodeRect.top + nodeRect.height * 0.5 - vpRect.top)
        : (hasClientCoords ? (clientY - vpRect.top) : ((ovSt?.ovY ?? vh * 0.5) + (camera.y || 0)));
      const ovW = nodeRect?.width || (ovSt?.cardW || 16);

      if (ovSt) {
        activeStationKey = ovSt.stationKey;
        selectedHighlightKey = ovSt.stationKey;
      }

      render({ lodMode: "detail", skipInitialCamera: true });
      hasInitializedCamera = true;

      const resolvedKey = (activeStationKey && currentStations.some(s => s.stationKey === activeStationKey))
        ? activeStationKey
        : (currentStations.at(-1)?.stationKey || "");
      const st = currentStations.find(s => s.stationKey === resolvedKey);
      if (!st || !Number.isFinite(st.left) || !Number.isFinite(st.miniY)) {
        applyCamera();
        return;
      }

      const cx = st.left + (st.cardW || 154) * 0.5;
      const cy = st.miniY + (st.cardH || 136) * 0.5;
      const startScale = clamp(ovW / Math.max(120, st.cardW || 154), 0.08, 0.24);
      const startCam = {
        scale: startScale,
        x: ovCx - cx * startScale,
        y: ovCy - cy * startScale
      };

      let endCam;
      if (restoreCamera && Number.isFinite(restoreCamera.scale)) {
        endCam = clampCamera({ scale: restoreCamera.scale, x: restoreCamera.x, y: restoreCamera.y });
      } else {
        const defScale = minimapState.defaultDetailScale || minimapState.minFitScale || 0.28;
        const rawScale = targetScale != null
          ? targetScale
          : (mode === "wheel" ? defScale : clamp(vw < 680 ? 0.78 : 0.90, 0.58, 1.08));
        const s1 = clamp(rawScale, minimapState.minFitScale || 0.30, 2.5);
        const halfW = (st.cardW || 154) * s1 * 0.5;
        const halfH = (st.cardH || 136) * s1 * 0.5;
        const padX = Math.min(32, vw * 0.05), padTop = 42, padBot = 64;
        const endSx = clamp(ovCx, halfW + padX, Math.max(halfW + padX, vw - halfW - padX));
        const endSy = clamp(ovCy, halfH + padTop, Math.max(halfH + padTop, vh - halfH - padBot));
        endCam = clampCamera({
          scale: s1,
          x: endSx - cx * s1,
          y: endSy - cy * s1
        });
      }

      const cardEl = ensureStationCardMounted(st.stationKey);
      if (cardEl) {
        for (const prev of document.querySelectorAll(".mt-card.is-selected-highlight")) {
          if (prev !== cardEl) prev.classList.remove("is-selected-highlight");
        }
        cardEl.classList.add("is-active", "is-selected-highlight");
        if (mode === "focus") cardEl.focus({ preventScroll: true });
      }

      if (!animate || reduced()) {
        flipTargetCamera = null;
        camera = endCam;
        applyCamera();
        return;
      }
      animateFlipCamera(startCam, endCam);
    }

    function fitBoard(animate = true) {
      if (viewLodMode !== "overview") {
        const resolvedKey = resolveVisibleActiveStationKey();
        if (resolvedKey) {
          activeStationKey = resolvedKey;
          selectedHighlightKey = resolvedKey;
        }
        savedDetailCamera = { scale: camera.scale, x: camera.x, y: camera.y, stationKey: activeStationKey };
        closePopover(false);
        hideOverviewPreview();
        render({ lodMode: "overview" });
        return;
      }
      hideOverviewPreview();
      const restore = savedDetailCamera;
      savedDetailCamera = null;
      const targetKey = (activeStationKey && currentStations.some(s => s.stationKey === activeStationKey))
        ? activeStationKey
        : (restore?.stationKey || currentStations.at(-1)?.stationKey || "");
      enterDetailFromOverview({
        stationKey: targetKey,
        mode: restore ? "restore" : "wheel",
        restoreCamera: restore,
        animate
      });
    }

    function focusStation(stationKey, animate = true, targetScale = null) {
      if (viewLodMode === "overview") {
        savedDetailCamera = null;
        enterDetailFromOverview({ stationKey, mode: "focus", targetScale: targetScale ?? 0.90, animate });
        return;
      }
      const st = currentStations.find(s => s.stationKey === stationKey) || currentStations[0];
      if (!st || !Number.isFinite(st.left) || !Number.isFinite(st.miniY)) { fitBoard(animate); return; }
      const vw = Math.max(240, viewport.clientWidth || 960);
      const vh = Math.max(180, viewport.clientHeight || 560);
      const s = targetScale != null ? clamp(targetScale, minimapState.minFitScale || 0.30, 2.5) : Math.max(0.88, Math.min(1.25, camera.scale));
      const cx = st.left + (st.cardW || 168) / 2;
      const cy = st.miniY + (st.cardH || 150) / 2;
      moveCamera({ x: vw / 2 - cx * s, y: vh / 2 - cy * s, scale: s }, animate);
    }

    function closePopover(restoreFocus = false) {
      popover.querySelectorAll(".mt-inline-player-wrap").forEach(n => n.remove());
      if (popover.open) { try { popover.close(); } catch {} }
      popover.removeAttribute("open");
      for (const n of document.querySelectorAll(".mt-card.is-active, .mt-card.is-near")) n.classList.remove("is-active", "is-near");
      for (const p of document.querySelectorAll(".mt-edge-path.is-near")) p.classList.remove("is-near");
      if (restoreFocus && popReturnEl?.isConnected) { popReturnEl.focus({ preventScroll: true }); popReturnEl = null; }
    }

    function buildClockBlock(b, fallbackDurationSec) {
      const clock = el("div", "archive-broadcast-clock");
      if (b?.clockKnown === false) {
        clock.append(el("span", "archive-clock-unknown", "시작 시각 미상 · 다시보기 복원"));
      } else {
        const hasTimes = b?.startedAt && b?.endedAt;
        if (hasTimes) {
          const range = el("div", "archive-clock-range");
          for (const [endKind, stamp] of [["시작", b.startedAt], ["종료", b.endedAt]]) {
            const point = el("span", "archive-clock-point");
            const val = el("span", "archive-clock-value");
            const startDay = b.startedAt.slice(0, 10), endDay = stamp.slice(0, 10);
            if (endKind === "종료" && endDay !== startDay) {
              const delta = Math.round((Date.parse(endDay + "T00:00:00Z") - Date.parse(startDay + "T00:00:00Z")) / 86400000);
              val.append(el("span", "archive-clock-day", delta === 1 ? "다음날" : endDay.slice(5).replace("-", "/")));
            }
            const tEl = el("time", "", stamp.slice(11, 16));
            tEl.dateTime = stamp;
            val.append(tEl);
            point.append(val);
            range.append(point);
            if (endKind === "시작") {
              const dash = el("span", "archive-clock-arrow", "–");
              dash.setAttribute("aria-hidden", "true");
              range.append(dash);
            }
          }
          clock.append(range);
        }
      }
      const durVal = b?.durationKnown === false ? null : (b?.durationSeconds || fallbackDurationSec);
      const durText = durVal ? koreanDuration(durVal) : "";
      if (durText) clock.append(el("span", "archive-session-duration", `총 ${durText}`));
      return clock;
    }

    function buildVideoCardAnchor({ target, label, sourceText, iconName, cls, thumbObj, fallbackThumb, thumbUrl, durationSec, ariaLabel }) {
      const safe = D.externalUrl(typeof target === "string" ? target : target?.url);
      if (!safe) return null;
      const a = el("a", "related-link enhanced-video " + cls);
      a.href = safe;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      if (ariaLabel) a.setAttribute("aria-label", ariaLabel);

      const thumbWrap = el("span", "mt-modal-thumb-wrap");
      let hasImg = false;
      if (thumbObj) {
        const imgFr = imageFrame(thumbObj, "", fallbackThumb, { fallbackUrl: thumbUrl });
        if (imgFr) { thumbWrap.append(imgFr); hasImg = true; }
      }
      if (!hasImg && thumbUrl) {
        const img = el("img");
        const compactUrl = V.compactThumbUrl ? V.compactThumbUrl(thumbUrl, "card") : thumbUrl;
        const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(thumbUrl) : "";
        img.src = compactUrl; img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.width = 320; img.height = 180; img.referrerPolicy = "no-referrer";
        if (ss) { img.srcset = ss; img.sizes = "160px"; }
        img.addEventListener("error", () => {
          if (img.getAttribute("src") === compactUrl && compactUrl !== thumbUrl) {
            img.removeAttribute("srcset");
            img.src = thumbUrl;
            return;
          }
          if (fallbackThumb) {
            const fbFr = imageFrame(fallbackThumb, "", null, null);
            if (fbFr) {
              img.replaceWith(fbFr);
              return;
            }
          }
          img.remove();
        });
        thumbWrap.append(img);
      }
      const compact = compactSeconds(durationSec);
      if (compact) thumbWrap.append(el("span", "mt-modal-thumb-dur", compact));
      a.append(thumbWrap);

      const copyBox = el("span", "related-link-copy");
      const srcLine = el("span", "related-link-source");
      srcLine.append(icon(iconName, "solid tiny platform-icon"), el("span", "", sourceText));
      copyBox.append(srcLine, el("strong", "related-link-title", label));
      a.append(copyBox);

      const arrow = el("span", "related-link-arrow", "↗");
      arrow.setAttribute("aria-hidden", "true");
      a.append(arrow);
      return a;
    }

    function buildFlowDetails(b) {
      const changes = Array.isArray(b?.contentChanges) ? b.contentChanges.filter(c => c.at) : [];
      const chapters = Array.isArray(b?.gameChapters) ? b.gameChapters : [];
      if (!changes.length && !chapters.length) return null;

      const details = el("details", "record-history-details");
      details.open = true;
      details.append(el("summary", "", changes.length ? `방송 흐름 · ${changes.length}개 구간` : `방송 챕터 · ${chapters.length}개`));
      const list = el("ol", "record-content-timeline");
      list.setAttribute("role", "list");

      if (changes.length && b.startedAt) {
        const startMs = Date.parse(b.startedAt);
        let prevDate = b.startedAt.slice(0, 10);
        let prevCat = "";
        for (const ch of changes) {
          const chDate = ch.at.slice(0, 10);
          if (chDate && prevDate && chDate !== prevDate) {
            prevDate = chDate;
            list.append(el("li", "timeline-date", `${fullKoreanDate(chDate)} · 자정 이후`));
          }
          const mins = Number.isFinite(startMs) && Number.isFinite(Date.parse(ch.at))
            ? Math.max(0, Math.floor((Date.parse(ch.at) - startMs) / 60000))
            : 0;
          const elapsedText = mins < 1 ? "시작" : `+${mins >= 60 ? Math.floor(mins / 60) + "시간 " : ""}${mins % 60 ? (mins % 60) + "분" : ""}`.trim();
          const li = el("li", "");
          const clock = el("div", "timeline-clock");
          const tm = el("time", "", ch.at.slice(11, 16));
          tm.dateTime = ch.at;
          clock.append(tm, el("span", "timeline-elapsed", elapsedText));
          const copyBox = el("div", "timeline-copy");
          const catLabel = ch.category ? V.categoryLabel(ch.category) : (ch.content || "방송 진행");
          copyBox.append(el("strong", "", catLabel));
          if (ch.title && (catLabel !== prevCat || ch.title !== b.title)) {
            copyBox.append(el("p", "timeline-original-title", ch.title));
          }
          prevCat = catLabel;
          li.append(clock, copyBox);
          list.append(li);
        }
      } else {
        for (const ch of chapters) {
          const li = el("li", "");
          const clock = el("div", "timeline-clock");
          clock.append(el("span", "", ch.category ? V.categoryLabel(ch.category) : "구간"));
          const copyBox = el("div", "timeline-copy");
          copyBox.append(el("strong", "", ch.title || (ch.category ? V.categoryLabel(ch.category) : "진행 구간")));
          li.append(clock, copyBox);
          list.append(li);
        }
      }
      details.append(list);
      return details;
    }

    function openPopover(station, cardEl) {
      closePopover(false);
      const targetCardEl = cardEl || ensureStationCardMounted(station.stationKey);
      targetCardEl?.classList.add("is-active");
      for (const p of document.querySelectorAll(`.mt-edge-path[data-lane="${CSS.escape(station.laneKey || "")}"]`)) {
        if (p.dataset.from === station.stationKey || p.dataset.to === station.stationKey) p.classList.add("is-near");
      }
      popReturnEl = targetCardEl;
      activeStationKey = station.stationKey;
      if (station.broadcast) {
        state.selected = station.broadcast.id;
        state.explicitSelected = true;
      }
      if (templateMode) {
        if (!station.broadcast) {
          state.selected = "";
          state.explicitSelected = false;
          state.scene = "";
        }
        state.focusedVideo = station.upload?.videoId || station.edit?.videoId || "";
      } else if (station.edit?.videoId) state.focusedVideo = station.edit.videoId;
      syncLinks();

      popover.replaceChildren();

      const orderedIdx = currentStations.findIndex(s => s.stationKey === station.stationKey);
      const editEntries = [];
      const seenEditUrls = new Set();
      for (const e of (station.edits || [])) {
        if (V.isUnplayableDeadVideo(e)) continue;
        const safeEditUrl = D.externalUrl(e.url);
        if (!safeEditUrl || seenEditUrls.has(safeEditUrl)) continue;
        seenEditUrls.add(safeEditUrl);
        editEntries.push(e);
        if (editEntries.length >= 6) break;
      }

      const b = station.broadcast;
      const sourceBroadcasts = [];
      const seenSourceIds = new Set();
      if (b) {
        sourceBroadcasts.push(b);
        seenSourceIds.add(b.id);
      }
      if (station.isEditCard && station.edit) {
        for (const iv of (station.edit.verifiedIntervals || [])) {
          if (iv.attributionTier !== "partial_interval_only" && iv.attributionTier !== "interval_only_clip" && iv.broadcastId && !seenSourceIds.has(iv.broadcastId) && model.broadcastMap.has(iv.broadcastId)) {
            sourceBroadcasts.push(model.broadcastMap.get(iv.broadcastId));
            seenSourceIds.add(iv.broadcastId);
          }
        }
        for (const rb of (station.edit.relatedBroadcasts || [])) {
          if (rb.broadcastId && !seenSourceIds.has(rb.broadcastId) && model.broadcastMap.has(rb.broadcastId)) {
            sourceBroadcasts.push(model.broadcastMap.get(rb.broadcastId));
            seenSourceIds.add(rb.broadcastId);
          }
        }
        sourceBroadcasts.sort((a, c) => (a.time || 0) - (c.time || 0));
      }

      const vodEntries = [];
      const seenVodUrls = new Set();
      const pushUniqueVod = entry => {
        const raw = typeof entry.target === "string" ? entry.target : entry.target?.url;
        const safe = D.externalUrl(raw);
        if (!safe || seenVodUrls.has(safe)) return;
        seenVodUrls.add(safe);
        vodEntries.push(entry);
      };
      if (station.upload && station.playable) {
        pushUniqueVod({
          target: station.upload.url, label: station.title,
          sourceText: ["YouTube 다시보기 채널", station.longDate, formatViews(station.viewCount)].filter(Boolean).join(" · "),
          iconName: "youtube", cls: "is-yt-replay", thumbUrl: station.thumbUrl, durationSec: station.durationSeconds
        });
      }
      const multiSource = sourceBroadcasts.length > 1;
      for (const sb of sourceBroadcasts.slice(0, 6)) {
        const sbCopy = viewerCopy(sb);
        const sbTitle = resolveBroadcastCardTitle(sb, sbCopy);
        const datePrefix = multiSource ? `${dateLabel(sb.time)} · ` : "";
        const targetInfo = V.resolveTargetVideo(sb, sb.id === b?.id ? state : { ...state, focusedVideo: "" });
        const verifiedVod = targetInfo.verifiedVod;
        const activeReplay = targetInfo.activeReplays.find(r => r.playbackStatus !== "restricted" && r.relationScope !== "same_day_shared" && (!V.isDedicatedReplayThumbEligible || V.isDedicatedReplayThumbEligible(r, sb)))
          || targetInfo.activeReplays.find(r => r.playbackStatus !== "restricted" && (!V.isDedicatedReplayThumbEligible || V.isDedicatedReplayThumbEligible(r, sb)))
          || null;
        const hasChzzkThumb = Boolean(V.hasNonYoutubeBroadcastThumbnail && V.hasNonYoutubeBroadcastThumbnail(sb, mediaContext));
        const sbChzzkSc = hasChzzkThumb ? V.representativeScene(sb, "") : null;
        const sbChzzkCtx = { ...mediaContext, preferYoutubeReplay: false };
        const sbChzzkThumb = hasChzzkThumb ? (sb.vodThumbnail || V.thumbnailFor(sb, sbChzzkSc, sbChzzkCtx) || sb.thumbnail) : null;
        const sbChzzkFallback = hasChzzkThumb ? (sb.vodThumbnail || sb.thumbnail || null) : null;
        if (targetInfo.kind === "youtube_full_replay" && targetInfo.primary?.playbackStatus !== "restricted" && targetInfo.primary?.url) {
          pushUniqueVod({
            target: targetInfo.primary.url,
            label: targetInfo.primary.title ? `${datePrefix}${stripChannelPrefix(targetInfo.primary.title)}` : `${datePrefix}${sbTitle} (YouTube 풀 다시보기)`,
            sourceText: ["YouTube 풀 다시보기", formatViews(targetInfo.primary.metrics?.views?.value)].filter(Boolean).join(" · "),
            iconName: "youtube",
            cls: "is-yt-replay",
            thumbObj: null,
            fallbackThumb: sbChzzkFallback,
            thumbUrl: V.youtubeThumbUrl(targetInfo.primary),
            durationSec: targetInfo.primary.durationSeconds || sb.durationSeconds
          });
        }
        const additionalPlayableVods = (sb.links?.additionalVods || []).filter(av => av && av.url && (av.playbackStatus === "playable" || av.playbackStatus === "restricted"));
        if (verifiedVod?.url && (verifiedVod.playbackStatus === "playable" || verifiedVod.playbackStatus === "restricted")) {
          const isRestrictedVod = verifiedVod.playbackStatus === "restricted";
          pushUniqueVod({
            target: verifiedVod,
            label: `${datePrefix}${additionalPlayableVods.length ? "1부 · " : ""}${stripChannelPrefix(verifiedVod.title || sb.title || sbTitle)}`,
            sourceText: [additionalPlayableVods.length ? "치지직 다시보기 1부" : "치지직 다시보기", isRestrictedVod ? "로그인·연령 확인" : "", formatViews(sb.metrics?.vodViews?.value || sb.metrics?.chzzkVodViews?.value)].filter(Boolean).join(" · "),
            iconName: "chzzk",
            cls: "is-chzzk",
            thumbObj: sbChzzkThumb || sb.vodThumbnail || sb.thumbnail,
            fallbackThumb: sb.vodThumbnail || sb.thumbnail || null,
            thumbUrl: activeReplay ? V.youtubeThumbUrl(activeReplay) : null,
            durationSec: sb.durationSeconds
          });
        }
        additionalPlayableVods.forEach((av, idx) => {
          const partLabel = av.partLabel || `${idx + 2}부`;
          const isRestrictedPart = av.playbackStatus === "restricted";
          pushUniqueVod({
            target: av,
            label: `${datePrefix}${partLabel} · ${stripChannelPrefix(av.title || sb.title || sbTitle)}`,
            sourceText: [`치지직 다시보기 ${partLabel}`, isRestrictedPart ? "로그인·연령 확인" : "", formatViews(av.metrics?.vodViews?.value || av.metrics?.chzzkVodViews?.value)].filter(Boolean).join(" · "),
            iconName: "chzzk",
            cls: "is-chzzk",
            thumbObj: sbChzzkThumb || sb.vodThumbnail || sb.thumbnail,
            fallbackThumb: sb.vodThumbnail || sb.thumbnail || null,
            thumbUrl: activeReplay ? V.youtubeThumbUrl(activeReplay) : null,
            durationSec: av.durationSeconds || sb.durationSeconds
          });
        });
        const visibleReplays = templateMode ? targetInfo.activeReplays : [activeReplay];
        for (const activeReplay of visibleReplays) {
          if (!activeReplay || activeReplay.playbackStatus === "restricted" || activeReplay.playbackStatus === "withdrawn") continue;
          pushUniqueVod({
            target: activeReplay,
            label: `${datePrefix}${stripChannelPrefix(activeReplay.title || `${sbTitle} (YouTube 풀 다시보기)`)}`,
            sourceText: [activeReplay.relationScope === "same_day_shared" ? "YouTube 풀 다시보기 (같은 날)" : "YouTube 풀 다시보기", formatViews(activeReplay.metrics?.views?.value)].filter(Boolean).join(" · "),
            iconName: "youtube",
            cls: "is-yt-replay",
            thumbObj: null,
            fallbackThumb: sbChzzkFallback,
            thumbUrl: V.youtubeThumbUrl(activeReplay),
            durationSec: activeReplay.durationSeconds || sb.durationSeconds
          });
        }
      }
      const sourceReplays = station.isEditCard
        ? (station.edit?.sourceReplays || []).filter(sr => {
            if (!sr?.url || sr.playbackStatus === "restricted") return false;
            const srDateMatches = sr.broadcastDate ? model.catalog.filter(cb => cb.broadcastDate === sr.broadcastDate) : [];
            const srBroadcast = (sr.broadcastId && model.broadcastMap.get(sr.broadcastId))
              || (srDateMatches.length === 1 ? srDateMatches[0] : null);
            return !V.isDedicatedReplayThumbEligible || V.isDedicatedReplayThumbEligible(sr, srBroadcast);
          })
        : [];
      const multiPreReplay = sourceReplays.length > 1;
      for (const sr of sourceReplays.slice(0, 6)) {
        const srShort = sr.broadcastDate ? sr.broadcastDate.slice(5).replace("-", ".").replace(/^0/, "").replace(/\.0/, ".") : "";
        const srPrefix = multiPreReplay && srShort ? `${srShort} · ` : "";
        const srThumb = sr.thumbnailUrl || (sr.videoId ? `https://i.ytimg.com/vi/${sr.videoId}/mqdefault.jpg` : null);
        const srDateMatches = sr.broadcastDate ? model.catalog.filter(cb => cb.broadcastDate === sr.broadcastDate) : [];
        const srBroadcast = (sr.broadcastId && model.broadcastMap.get(sr.broadcastId))
          || (srDateMatches.length === 1 ? srDateMatches[0] : null);
        const srHasChzzkThumb = Boolean(srBroadcast && V.hasNonYoutubeBroadcastThumbnail && V.hasNonYoutubeBroadcastThumbnail(srBroadcast, mediaContext));
        pushUniqueVod({
          target: sr.url,
          label: `${srPrefix}${stripChannelPrefix(sr.title || "YouTube 풀 다시보기")}`,
          sourceText: ["YouTube 풀 다시보기", sr.broadcastDate ? `방송 ${sr.broadcastDate.replaceAll("-", ".")}` : "", formatViews(sr.viewCount)].filter(Boolean).join(" · "),
          iconName: "youtube",
          cls: "is-yt-replay",
          thumbObj: null,
          fallbackThumb: srHasChzzkThumb ? (srBroadcast.vodThumbnail || srBroadcast.thumbnail || null) : null,
          thumbUrl: srThumb,
          durationSec: sr.durationSeconds
        });
      }
      const totalReplaySources = sourceBroadcasts.length || sourceReplays.length;
      const extraSourceCount = Math.max(0, totalReplaySources - 6);
      const uniqueVideos = editEntries.length + vodEntries.length;

      // 1. DAYLINE Calendar Dialog Heading
      const heading = el("div", "dialog-heading");
      const hCopy = el("div", "archive-day-heading-copy");
      const h2 = el("h2", "", fullKoreanDate(station.coordDate));
      h2.id = "mt-modal-title";
      const subCounts = [
        stationLabel(station),
        standaloneEdit(station.edit) ? "단독 영상" : inferredEdit(station.edit) ? sourceLabel(station.edit) : station.isUploadDateOnly ? "업로드일 기준" : (station.origBroadcastDate ? `원방송 ${station.origBroadcastDate.replaceAll("-", ".")} · 업로드일 위치` : "방송일"),
        uniqueVideos ? `영상 ${uniqueVideos}개` : null,
        orderedIdx >= 0 ? `${orderedIdx + 1} / ${currentStations.length}` : null
      ].filter(Boolean).join(" · ");
      hCopy.append(h2, el("p", "archive-day-count", subCounts));

      const navBox = el("div", "mt-modal-nav");
      const prevBtn = button("mt-modal-nav-btn", null, () => {
        if (orderedIdx > 0) {
          const prevSt = currentStations[orderedIdx - 1];
          focusStation(prevSt.stationKey, true);
          openPopover(prevSt, ensureStationCardMounted(prevSt.stationKey));
        }
      });
      prevBtn.setAttribute("aria-label", "이전 카드");
      prevBtn.disabled = orderedIdx <= 0;
      prevBtn.append(icon("chev", "tiny flip"));

      const nextBtn = button("mt-modal-nav-btn", null, () => {
        if (orderedIdx >= 0 && orderedIdx + 1 < currentStations.length) {
          const nextSt = currentStations[orderedIdx + 1];
          focusStation(nextSt.stationKey, true);
          openPopover(nextSt, ensureStationCardMounted(nextSt.stationKey));
        }
      });
      nextBtn.setAttribute("aria-label", "다음 카드");
      nextBtn.disabled = orderedIdx < 0 || orderedIdx + 1 >= currentStations.length;
      nextBtn.append(icon("chev", "tiny"));

      const closeBtn = button("dialog-close", null, () => closePopover(true));
      closeBtn.setAttribute("aria-label", "상세 일정 닫기");
      closeBtn.append(icon("close", "tiny"));
      navBox.append(prevBtn, nextBtn, closeBtn);
      heading.append(hCopy, navBox);
      popover.append(heading);

      // 2. DAYLINE Calendar Panel Content
      const content = el("div", "day-panel-content");
      const recCard = el("article", "record-card archive-record-card");

      const sesHead = el("div", "archive-session-heading");
      sesHead.append(el("span", `mt-modal-badge is-${station.classification}`, stationLabel(station)));
      if (station.hitTier === "mega") sesHead.append(el("span", "mt-modal-badge is-hit", "🔥 대표 인기 영상"));
      else if (station.hitTier === "hit") sesHead.append(el("span", "mt-modal-badge is-hit", "인기 영상"));
      if (b?.isKey && !station.isEditCard) sesHead.append(el("span", "mt-modal-badge", "핵심 방송"));
      if (station.arcTitle) sesHead.append(el("span", "", cleanServerText(station.arcTitle)));
      recCard.append(sesHead);

      recCard.append(el("h3", "record-content-title", station.title));
      if (b?.title && stripChannelPrefix(b.title) !== station.title) {
        recCard.append(el("p", "record-title", b.title));
      }
      recCard.append(buildClockBlock(b, station.durationSeconds));

      const tagsBox = el("div", "archive-content-tags");
      const cats = b?.categories?.length ? b.categories.map(V.categoryLabel) : (station.catText ? [station.catText] : []);
      for (const c of [...new Set(cats)].slice(0, 4)) tagsBox.append(el("span", "", c));
      const viewLabel = formatViews(station.viewCount);
      if (viewLabel) tagsBox.append(el("span", "", viewLabel));
      if (tagsBox.children.length) recCard.append(tagsBox);

      if (station.why && station.why !== station.title) {
        recCard.append(el("p", "mt-modal-why", station.why));
      }

      const inlinePlayerSlot = el("div", "mt-inline-player-slot");
      const openInlinePreviewInPopover = (vidOrUrl, startSec = 0, labelText = "") => {
        const vid = extractYoutubeVideoId(vidOrUrl);
        if (!vid) return;
        inlinePlayerSlot.replaceChildren();
        const wrap = el("div", "mt-inline-player-wrap");
        const bar = el("div", "mt-inline-player-bar");
        const s = Number.isFinite(startSec) && startSec > 0 ? Math.floor(startSec) : 0;
        bar.append(el("span", "", `${labelText ? `${labelText} · ` : ""}YouTube 미리보기${s ? ` (${compactSeconds(s)}부터)` : ""}`));
        const closePl = button("mt-inline-player-close", "닫기 ×", () => inlinePlayerSlot.replaceChildren());
        bar.append(closePl);
        const iframe = document.createElement("iframe");
        iframe.className = "mt-inline-player-frame";
        iframe.src = `https://www.youtube-nocookie.com/embed/${vid}?autoplay=1&rel=0${s ? `&start=${s}` : ""}`;
        iframe.title = "YouTube 인라인 미리보기 플레이어";
        iframe.loading = "eager";
        iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
        iframe.allowFullscreen = true;
        iframe.referrerPolicy = "strict-origin-when-cross-origin";
        wrap.append(bar, iframe);
        inlinePlayerSlot.append(wrap);
        inlinePlayerSlot.scrollIntoView({ behavior: "smooth", block: "nearest" });
      };

      const recapActionRow = el("div", "mt-recap-actions");
      const stPickId = recapPickIdForStation(station);
      const isPickedNow = recapPicks.has(stPickId) || Boolean(b?.id && recapPicks.has(b.id));
      const pickBtn = button("mt-recap-action-btn is-pick", isPickedNow ? "★ 픽 담김" : "☆ 결산 픽", () => {
        const nextPicked = toggleRecapPickStation(station);
        pickBtn.setAttribute("aria-pressed", String(nextPicked));
        pickBtn.textContent = nextPicked ? "★ 픽 담김" : "☆ 결산 픽";
      });
      pickBtn.setAttribute("aria-pressed", String(isPickedNow));
      recapActionRow.append(pickBtn);

      const primaryYtPreviewId = station.isEditCard
        ? extractYoutubeVideoId(station.edit?.videoId || station.edit?.url)
        : extractYoutubeVideoId(editEntries[0]?.videoId || editEntries[0]?.url || station.upload?.videoId);
      if (primaryYtPreviewId && !V.isUnplayableDeadVideo(station.edit)) {
        const previewBtn = button("mt-recap-action-btn is-preview", "▶ 여기서 미리보기", () => {
          openInlinePreviewInPopover(primaryYtPreviewId, 0, station.title);
        });
        recapActionRow.append(previewBtn);
      }
      recCard.append(recapActionRow);
      content.append(recCard, inlinePlayerSlot);

      const elioStoryInfo = station.elioStory
        || (b ? viewerCopy(b)?.elioStory : null)
        || sourceBroadcasts.map(sb => viewerCopy(sb)?.elioStory).find(Boolean)
        || null;
      const safeElioPrimary = elioStoryInfo ? D.externalUrl(elioStoryInfo.primaryUrl) : null;
      if (elioStoryInfo && safeElioPrimary) {
        const elioBox = el("section", "mt-elio-cta-card");
        elioBox.setAttribute("aria-label", "스토리 연결");
        const mainRow = el("div", "mt-elio-cta-main");
        const copyWrap = el("div", "mt-elio-cta-copy");
        const iconBox = el("span", "mt-elio-cta-icon");
        iconBox.append(icon("story", "tiny"));
        const textWrap = el("div", "");
        textWrap.append(
          el("strong", "", elioStoryInfo.primaryLabel),
          el("p", "", elioStoryInfo.hasExactUnit
            ? "장면별 스토리 정리·원문 대사·세계선 인과관계 이어 보기"
            : "명조: 워더링 웨이브 장·막 전체 스토리 타임라인 모음 열기")
        );
        copyWrap.append(iconBox, textWrap);
        const ctaBtn = el("a", "mt-elio-cta-btn", "스토리 ↗");
        ctaBtn.href = safeElioPrimary;
        ctaBtn.target = "_blank";
        ctaBtn.rel = "noopener noreferrer";
        ctaBtn.setAttribute("aria-label", `${elioStoryInfo.primaryLabel} 열기 (새 탭)`);
        mainRow.append(copyWrap, ctaBtn);
        elioBox.append(mainRow);

        const extraUnits = (elioStoryInfo.units || []).filter(u => D.externalUrl(u.url));
        if (extraUnits.length > 1) {
          const chips = el("div", "mt-elio-unit-chips");
          for (const u of extraUnits) {
            const uUrl = D.externalUrl(u.url);
            if (!uUrl) continue;
            const chip = el("a", "mt-elio-unit-chip", `${u.label} ↗`);
            chip.href = uUrl;
            chip.target = "_blank";
            chip.rel = "noopener noreferrer";
            chips.append(chip);
          }
          const workSafe = D.externalUrl(elioStoryInfo.workUrl);
          if (workSafe) {
            const allChip = el("a", "mt-elio-unit-chip", "전체 목차 ↗");
            allChip.href = workSafe;
            allChip.target = "_blank";
            allChip.rel = "noopener noreferrer";
            chips.append(allChip);
          }
          elioBox.append(chips);
        }
        content.append(elioBox);
      }

      // Edited Videos group
      if (editEntries.length) {
        const group = el("div", "related-links");
        group.append(el("strong", "related-links-label", b ? "이날 방송의 편집 영상" : "YouTube 편집 영상"));
        for (const e of editEntries) {
          const ytViews = Number.isFinite(e.metrics?.views?.value) ? formatViews(e.metrics.views.value) : "";
          const ytLikes = formatLikesMeta(e.metrics?.views?.value || 0, e.metrics?.likes?.value || 0);
          const pub = e.publishedDate ? `업로드 ${e.publishedDate.replaceAll("-", ".")}` : "";
          const srcTxt = ["YouTube", inferredEdit(e) && sourceLabel(e), pub, ytViews, ytLikes].filter(Boolean).join(" · ");
          const anchor = buildVideoCardAnchor({
            target: e.url,
            label: stripChannelPrefix(e.title),
            sourceText: srcTxt,
            iconName: "youtube",
            cls: "is-yt",
            thumbUrl: V.youtubeThumbUrl(e),
            durationSec: e.durationSeconds,
            ariaLabel: `YouTube ${inferredEdit(e) ? sourceLabel(e) + " · " : ""}${stripChannelPrefix(e.title)} (새 탭)`
          });
          if (anchor) {
            const eVid = extractYoutubeVideoId(e.videoId || e.url);
            if (eVid) {
              const row = el("div", "mt-edit-row");
              const pBtn = button("mt-edit-preview-btn", "▶ 미리보기", () => openInlinePreviewInPopover(eVid, 0, stripChannelPrefix(e.title)));
              row.append(anchor, pBtn);
              group.append(row);
            } else {
              group.append(anchor);
            }
          }
        }
        content.append(group);
      }

      // Scene Timestamp Deep-Links (verifiedIntervals + multi_broadcast bidirectional seek)
      const sceneRows = [];
      const rawIvs = station.isEditCard && station.edit?.verifiedIntervals?.length
        ? station.edit.verifiedIntervals.map(iv => ({ ...iv, _edit: station.edit }))
        : (b ? (station.edits || []).flatMap(ed => (ed.verifiedIntervals || []).filter(iv => !iv.broadcastId || iv.broadcastId === b.id).map(iv => ({ ...iv, _edit: ed }))) : []);
      for (const iv of rawIvs.slice(0, 8)) {
        const srcSec = Number(iv.sourceStartSec ?? iv.sourceStart ?? iv.sourceStartSeconds);
        const editSec = Number(iv.editStartSec ?? iv.editStart ?? iv.editStartSeconds);
        const edRef = iv._edit || station.edit;
        const sb = (iv.broadcastId && model.broadcastMap.get(iv.broadcastId)) || b || sourceBroadcasts[0] || null;
        const chzzkBase = sb?.links?.vod?.playbackStatus === "playable" || sb?.links?.vod?.playbackStatus === "restricted" ? sb.links.vod.url : "";
        const ytRepBase = (sb?.links?.youtubeReplays || []).find(r => r?.url && r.playbackStatus !== "restricted" && (!V.isDedicatedReplayThumbEligible || V.isDedicatedReplayThumbEligible(r, sb)))?.url || "";
        if (!Number.isFinite(srcSec) && !Number.isFinite(editSec)) continue;
        sceneRows.push({ srcSec, editSec, edRef, sb, chzzkBase, ytRepBase });
      }
      if (sceneRows.length) {
        const sjBox = document.createElement("details");
        sjBox.className = "mt-scene-jumps";
        sjBox.open = false;
        const sjSummary = document.createElement("summary");
        sjSummary.className = "mt-scene-jumps-summary";
        sjSummary.append(
          el("strong", "related-links-label", `검증된 장면 시점 이동 (${sceneRows.length}개 구간)`),
          el("span", "mt-scene-jumps-fold", "")
        );
        sjSummary.lastChild.setAttribute("aria-hidden", "true");
        sjBox.append(sjSummary);
        const sjList = el("div", "mt-scene-jumps-list");
        for (const sr of sceneRows) {
          const row = el("div", "mt-scene-jump-row");
          const meta = el("div", "mt-scene-jump-meta");
          const badgeTxt = [Number.isFinite(sr.editSec) ? `편집 ${compactSeconds(sr.editSec)}` : "", Number.isFinite(sr.srcSec) ? `원방송 ${compactSeconds(sr.srcSec)}` : ""].filter(Boolean).join(" ↔ ");
          meta.append(el("span", "mt-scene-time-badge", badgeTxt || "구간"));
          meta.append(el("span", "mt-scene-jump-title", stripChannelPrefix(sr.edRef?.title || sr.sb?.displayTitle || sr.sb?.title || "")));
          row.append(meta);
          const acts = el("div", "mt-scene-jump-actions");
          const eVid = extractYoutubeVideoId(sr.edRef?.videoId || sr.edRef?.url);
          if (eVid && Number.isFinite(sr.editSec)) {
            acts.append(button("mt-scene-seek-btn is-yt", `▶ 편집본 ${compactSeconds(sr.editSec)}`, () => openInlinePreviewInPopover(eVid, sr.editSec, stripChannelPrefix(sr.edRef?.title || ""))));
          }
          if (sr.chzzkBase && Number.isFinite(sr.srcSec)) {
            const sep = sr.chzzkBase.includes("?") ? "&" : "?";
            const a = link(`${sr.chzzkBase}${sep}currentTime=${Math.floor(sr.srcSec)}`, `치지직 원본 ${compactSeconds(sr.srcSec)} ↗`, "mt-scene-seek-btn is-chzzk");
            if (a) acts.append(a);
          }
          if (sr.ytRepBase && Number.isFinite(sr.srcSec)) {
            const sep = sr.ytRepBase.includes("?") ? "&" : "?";
            const a = link(`${sr.ytRepBase}${sep}t=${Math.floor(sr.srcSec)}s`, `YT 다시보기 ${compactSeconds(sr.srcSec)} ↗`, "mt-scene-seek-btn is-yt");
            if (a) acts.append(a);
          }
          if (acts.children.length) row.append(acts);
          sjList.append(row);
        }
        sjBox.append(sjList);
        content.append(sjBox);
      }

      if (!templateMode && editEntries.length && vodEntries.length) {
        const divEl = el("div", "mt-pop-divider");
        divEl.setAttribute("role", "separator");
        divEl.append(el("span", "", "다시보기 VOD"));
        content.append(divEl);
      }

      if (vodEntries.length) {
        const originDateStr = station.isEditCard && sourceBroadcasts[0]?.broadcastDate
          ? sourceBroadcasts[0].broadcastDate.replaceAll("-", ".")
          : "";
        const group = el("div", "related-links");
        group.append(el("strong", "related-links-label", templateMode
          ? (totalReplaySources > 1
              ? `원본 방송 · 다시보기 · ${totalReplaySources}회차`
              : (originDateStr ? `원본 방송 · 다시보기 (${originDateStr})` : "원본 다시보기"))
          : totalReplaySources > 1 ? `원본 다시보기 VOD (${totalReplaySources}회차)` : "다시보기 VOD"));
        for (const v of vodEntries) {
          const anchor = buildVideoCardAnchor({
            target: v.target,
            label: v.label,
            sourceText: v.sourceText,
            iconName: v.iconName,
            cls: v.cls,
            thumbObj: v.thumbObj,
            fallbackThumb: v.fallbackThumb ?? station.fallbackThumb,
            thumbUrl: v.thumbUrl,
            durationSec: v.durationSec,
            ariaLabel: `${v.sourceText} ${v.label} (새 탭)`
          });
          if (anchor) {
            group.append(anchor);
          }
        }
        if (station.isEditCard && sourceBroadcasts[0]) {
          const primarySb = sourceBroadcasts[0];
          const jumpRow = el("div", "mt-origin-actions");
          if (stationByKey.has(primarySb.id)) {
            const jumpBtn = button("secondary-link mt-jump-origin-btn", `원방송 회차 카드로 이동 (${dateLabel(primarySb.time)})`, () => {
              const targetSt = stationByKey.get(primarySb.id);
              focusStation(primarySb.id, true);
              openPopover(targetSt, ensureStationCardMounted(primarySb.id));
            });
            jumpRow.append(jumpBtn);
          }
          if (primarySb.broadcastDate) {
            const calHref = `../?month=${primarySb.broadcastDate.slice(0, 7)}&date=${primarySb.broadcastDate}${isViewerPreviewQueryTl ? "&viewer=1" : ""}`;
            const calLink = el("a", "secondary-link mt-origin-cal-link", "달력에서 이날 방송 보기 ↗");
            calLink.href = calHref;
            jumpRow.append(calLink);
          }
          if (jumpRow.children.length) group.append(jumpRow);
        }
        if (extraSourceCount > 0) {
          group.append(el("p", "mt-modal-extra-note", `외 ${extraSourceCount}개 원방송 회차가 연결되어 있습니다. 아래 기간 탐색 링크에서 전체 목록을 볼 수 있습니다.`));
        }
        content.append(group);
      } else if (b && editEntries.length === 0) {
        const recBox = el("section", "mt-memory-recovery-card");
        recBox.append(el("strong", "mt-memory-recovery-head", "기억 복원 기록 · 다시보기 미보존 회차"));
        recBox.append(el("p", "mt-memory-recovery-note", b.whatHappened || b.whyWatch || "저작권·같이보기 등으로 다시보기가 남아 있지 않은 방송입니다. 당시 방제와 전환 기록으로 회차 기억을 확인할 수 있습니다."));
        const segItems = Array.isArray(b.contentChanges) && b.contentChanges.length ? b.contentChanges : (Array.isArray(b.contentSegments) ? b.contentSegments : []);
        if (segItems.length) {
          const ul = el("ul", "mt-memory-change-list");
          for (const ch of segItems.slice(0, 8)) {
            const li = el("li");
            const timeRaw = Number.isFinite(ch.startSeconds) ? compactSeconds(ch.startSeconds) : (typeof ch.at === "string" && ch.at.includes("T") ? ch.at.slice(11, 16) : "");
            if (timeRaw) li.append(el("span", "mt-memory-change-time", timeRaw));
            li.append(el("span", "", [ch.category ? V.categoryLabel(ch.category) : "", ch.title || ch.gameTitle || ""].filter(Boolean).join(" · ") || "기록 변경"));
            ul.append(li);
          }
          recBox.append(ul);
        }
        content.append(recBox);
      } else if (station.upload || station.edit?.playbackStatus === "restricted") {
        content.append(el("p", "record-title", "이 영상은 현재 재생이 제한되어 있습니다."));
      } else if (station.edit && V.isUnplayableDeadVideo(station.edit)) {
        content.append(el("p", "record-title", "유튜브에서 비공개 전환되었거나 삭제되어 현재 재생·조회수를 확인할 수 없는 아카이브 기록입니다."));
      } else if (standaloneEdit(station.edit)) {
        content.append(el("p", "record-title", "단독 영상 · 방송 외 업로드(커버곡·MV·티저 등)로 분류된 영상입니다."));
      } else if (inferredEdit(station.edit) && station.edit.broadcastDate) {
        content.append(el("p", "record-title", `${station.edit.broadcastDate.replaceAll("-", ".")} 방송으로 추정됩니다. 연결된 다시보기가 없습니다.`));
      } else if (station.edit?.broadcastDate) {
        content.append(el("p", "record-title", `원방송일(${station.edit.broadcastDate.replaceAll("-", ".")})이 확인된 영상이며, 해당 회차의 풀 다시보기는 아직 업로드되지 않았습니다.`));
      }

      const lokiCandidates = [];
      const seenLokiUrls = new Set();
      for (const sb of (b ? [b, ...sourceBroadcasts] : sourceBroadcasts)) {
        if (sb?.links?.loki?.matchStatus !== "verified") continue;
        const safeLoki = D.externalUrl(sb.links.loki.url);
        if (!safeLoki || seenLokiUrls.has(safeLoki)) continue;
        seenLokiUrls.add(safeLoki);
        lokiCandidates.push({ sb, loki: sb.links.loki, url: safeLoki });
      }
      for (const { sb, loki, url: lokiUrl } of lokiCandidates.slice(0, 4)) {
        const lokiCard = el("a", "archive-summary-slot");
        lokiCard.href = lokiUrl; lokiCard.target = "_blank"; lokiCard.rel = "noopener noreferrer";
        const lokiCopy = el("div", "");
        const titlePrefix = lokiCandidates.length > 1 || (station.isEditCard && sb?.time) ? `${dateLabel(sb.time)} · ` : "";
        lokiCopy.append(el("strong", "", `${titlePrefix}${loki.title || "방송 요약 전체 보기"}`), el("p", "", "전체 포인트·스토리 타임라인·하이라이트 정리 열기"));
        lokiCard.append(lokiCopy, el("span", "related-link-arrow", "↗"));
        content.append(lokiCard);
      }

      const flowEl = buildFlowDetails(b);
      if (flowEl) content.append(flowEl);

      popover.append(content);

      // 3. Footer Navigation Links
      const foot = el("div", "mt-modal-footer");
      const detailUrl = new URL("../period/", location.href);
      const fq = V.queryFromState({ ...state, allRecords: false, videoKind: (kindFilter === "youtube_edit" || kindFilter === "youtube_short") ? kindFilter : "" });
      if (b) fq.set("broadcast", b.id);
      if (station.upload) {
        fq.set("video", station.upload.videoId);
        fq.set("videoKind", "youtube_full_replay");
      } else if (station.edit?.videoId) { fq.set("video", station.edit.videoId); if (!b) fq.set("videoKind", (station.edit.videoKind === "youtube_short" || station.edit.isShort) ? "youtube_short" : "youtube_edit"); }
      else if (state.focusedVideo) fq.set("video", state.focusedVideo);
      if (templateMode) workspaceRange?.preserve(fq);
      detailUrl.search = fq.toString();
      const detailLink = el("a", "mt-pop-period-btn is-primary", "기간 탐색에서 상세 열기 →");
      detailLink.href = detailUrl.href;

      const calUrl = new URL("../", location.href);
      if (station.coordDate) calUrl.searchParams.set("month", station.coordDate.slice(0, 7));
      const calLink = el("a", "mt-pop-period-btn", "방송 달력에서 이 달 보기 →");
      calLink.href = calUrl.href;

      if (isViewerPreviewQueryTl) {
        calLink.href = appendViewerParam(calLink.href);
        detailLink.href = appendViewerParam(detailLink.href);
      }
      foot.append(calLink, detailLink);
      if (isLoopbackEditorTl && b?.id) {
        const editLink = el("a", "mt-pop-period-btn", "✏️ 이 방송 편집 ↗");
        editLink.href = `../studio/?tab=curation&broadcast=${encodeURIComponent(b.id)}`;
        foot.append(editLink);
      }
      popover.append(foot);

      if (typeof popover.showModal === "function" && !popover.open) {
        try { popover.showModal(); } catch { popover.setAttribute("open", ""); }
      } else {
        popover.setAttribute("open", "");
      }
      renderMini();
    }

    function renderMini() {
      const svg = $("mt-minimap-svg");
      if (!svg) return;
      svg.replaceChildren();
      const cw = Math.max(1, minimapState.canvasW), ch = Math.max(1, minimapState.canvasH);
      const W = Math.max(180, Math.round(svg.clientWidth || 262));
      const H = Math.max(48, Math.round(svg.clientHeight || 74));
      const padY = 5;
      minimapState.miniW = W;
      minimapState.miniH = H;
      minimapState.padY = padY;
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
      svg.removeAttribute("preserveAspectRatio");

      const toX = wx => (wx / cw) * W;
      const toY = wy => padY + (wy / ch) * (H - padY * 2);

      const laneMap = new Map(minimapState.laneMeta.map(l => [l.laneKey, l]));
      for (const laneInfo of minimapState.laneMeta) {
        const yTop = clamp(toY(laneInfo.top + 32), 3, H - 6);
        const yBot = clamp(toY(laneInfo.top + laneInfo.height - 8), yTop + 4, H - 3);
        laneInfo._yTop = yTop;
        laneInfo._yBot = yBot;
        const yMid = (yTop + yBot) * 0.5;
        svg.append(svgEl("line", {
          x1: 0,
          y1: yMid.toFixed(1),
          x2: W,
          y2: yMid.toFixed(1),
          stroke: laneInfo.color || "#64748b",
          "stroke-width": 1,
          opacity: "0.18"
        }));
      }
      if (minimapState.dividerY != null) {
        const dy = toY(minimapState.dividerY).toFixed(1);
        svg.append(svgEl("line", { class: "mt-mini-divider", x1: 0, y1: dy, x2: W, y2: dy }));
      }
      const laneCount = minimapState.laneMeta.length;
      const singleLane = laneCount <= 1;
      const mw = singleLane ? 2.5 : 2.3;
      const mh = singleLane ? 7.0 : (laneCount <= 3 ? 5.2 : 3.8);
      const rx = 0.7;
      const tierOrder = st => (st.stationKey === activeStationKey ? 3 : (st.hitTier === "mega" ? 2 : (st.hitTier === "hit" ? 1 : 0)));
      const ordered = [...currentStations].sort((a, b) => tierOrder(a) - tierOrder(b));
      for (const st of ordered) {
        if (!Number.isFinite(st.left) || !Number.isFinite(st.miniY)) continue;
        const isSel = st.stationKey === activeStationKey;
        const hitCls = st.hitTier === "mega" ? " is-mega-hit" : (st.hitTier === "hit" ? " is-hit" : "");
        const clsName = `mt-mini-node is-${st.classification || "replay"}${hitCls}${isSel ? " is-active" : ""}`;
        const cx = clamp(toX(st.left + (st.cardW || 154) * 0.5), 2.0, W - 2.0);
        const lInfo = laneMap.get(st.laneKey);
        const cyRaw = lInfo
          ? (lInfo.hasSecondRow
            ? (st.stackRow === 1 ? lInfo._yTop + (lInfo._yBot - lInfo._yTop) * 0.74 : lInfo._yTop + (lInfo._yBot - lInfo._yTop) * 0.28)
            : (lInfo._yTop + lInfo._yBot) * 0.5)
          : toY(st.miniY + (st.cardH || 136) * 0.5);
        const cy = clamp(cyRaw, 4.0, H - 4.0);
        svg.append(svgEl("rect", {
          class: clsName,
          x: (cx - mw / 2).toFixed(1),
          y: (cy - mh / 2).toFixed(1),
          width: mw.toFixed(1),
          height: mh.toFixed(1),
          rx: rx.toFixed(1)
        }));
      }
      minimapSvgWinEl = svgEl("rect", { id: "mt-mini-viewport-svg", class: "mt-mini-viewport", x: 0, y: 0, width: W, height: H, rx: 4 });
      svg.append(minimapSvgWinEl);
      lastMiniSig = "";
      syncRulerAndMinimap();
    }

    function buildStations() {
      const hasCategoryOrSearch = Boolean(state.category || state.event || (state.search || "").trim());
      const rawPool = V.visible(win.candidates, { ...state, allRecords: true, videoKind: "" }, data, model.eventMap);
      const isCrashFragment = b =>
        (b.durationSeconds || 0) > 0 && (b.durationSeconds || 0) < 600 &&
        !b.isKey &&
        !(b.links?.edits || []).some(e => e.matchStatus !== "held") &&
        b.links?.loki?.matchStatus !== "verified" &&
        b.id !== state.selected;
      const chzzkDateTitles = new Set(
        rawPool.filter(b => b.id.startsWith("chzzk:")).map(b => `${D.iso(b.time)}|${stripChannelPrefix(b.title).toLowerCase()}`)
      );
      const basePool = rawPool.filter(b => {
        if (isCrashFragment(b)) return false;
        if (b.id.startsWith("record:") && b.id !== state.selected && !b.links?.vod?.url) {
          const sig = `${D.iso(b.time)}|${stripChannelPrefix(b.title).toLowerCase()}`;
          if (chzzkDateTitles.has(sig)) return false;
        }
        return true;
      });
      const pinSelectedBroadcast = pool => (
        state.selected && rawPool.some(b => b.id === state.selected) && !pool.some(b => b.id === state.selected)
          ? [...pool, rawPool.find(b => b.id === state.selected)]
          : pool
      );
      const keyPool = pinSelectedBroadcast(basePool.filter(b => V.isSurfacedKeyBroadcast(b)));
      const recPool = pinSelectedBroadcast(
        hasCategoryOrSearch
          ? basePool
          : basePool.filter(b => {
              if (V.isSurfacedKeyBroadcast(b)) return true;
              const copy = viewerCopy(b);
              return Boolean(copy.isWutheringStory && (copy.featuredStoryRank || b.isKey));
            })
      );

      const hasCustomYtHit = youtubeHitWeight !== DEFAULT_TIMELINE_EDIT_HIT_WEIGHT;
      const isShortsFilter = kindFilter === "youtube_short";
      const activeTargetEdits = isShortsFilter ? allShorts : allEdits;
      const editResLive = V.filterScopedEdits(
        activeTargetEdits,
        model,
        {
          ...state,
          replayWeight: V.DEFAULT_REPLAY_KEY_WEIGHT,
          customReplayWeight: false,
          youtubeWeight: hasCustomYtHit ? Math.max(25, Math.min(95, youtubeHitWeight + 10)) : V.DEFAULT_EDIT_KEY_WEIGHT,
          customYoutubeWeight: hasCustomYtHit,
          allRecords: Boolean((state.search || "").trim()),
          videoKind: isShortsFilter ? "youtube_short" : (kindFilter === "youtube_edit" ? "youtube_edit" : "")
        },
        win,
        {
          unifiedReplayOnly: kindFilter === "replay",
          activeRowIds: new Set(basePool.map(b => b.id)),
          ...(isShortsFilter ? { targetVideoKind: "youtube_short", isShortCohort: true } : {})
        }
      );
      const editResAll = V.filterScopedEdits(
        activeTargetEdits,
        model,
        {
          ...state,
          replayWeight: V.DEFAULT_REPLAY_KEY_WEIGHT,
          customReplayWeight: false,
          youtubeWeight: V.DEFAULT_EDIT_KEY_WEIGHT,
          customYoutubeWeight: false,
          allRecords: true,
          videoKind: isShortsFilter ? "youtube_short" : (kindFilter === "youtube_edit" ? "youtube_edit" : "")
        },
        win,
        {
          unifiedReplayOnly: kindFilter === "replay",
          activeRowIds: new Set(rawPool.map(b => b.id)),
          ...(isShortsFilter ? { targetVideoKind: "youtube_short", isShortCohort: true } : {})
        }
      );
      const keepPlayableEdit = e => !V.isUnplayableDeadVideo(e) || Boolean(state.focusedVideo && e.videoId === state.focusedVideo);
      const keyEditsLive = (editResLive.scopedKeys || editResLive.scopedAll).filter(keepPlayableEdit);
      const allEditsLive = editResLive.scopedAll.filter(keepPlayableEdit);
      const passesTimelineYtHit = e => Boolean((e.videoKind === "youtube_short" || e.isShort) ? V.shortHitTier(e, youtubeHitWeight) : V.editHitTier(e, youtubeHitWeight));
      const isStrictYtHit = youtubeHitWeight > DEFAULT_TIMELINE_EDIT_HIT_WEIGHT;
      const passesRecYoutubeGate = e => (
        (hasCustomYtHit ? passesTimelineYtHit(e) : (V.isSurfacedKeyEdit(e, allEdits.length) || passesTimelineYtHit(e)))
      );
      const recEditsLive = (kindFilter === "youtube_edit" || isShortsFilter)
        ? (hasCustomYtHit ? allEditsLive.filter(passesTimelineYtHit) : keyEditsLive)
        : (hasCategoryOrSearch
          ? (hasCustomYtHit ? allEditsLive.filter(passesTimelineYtHit) : allEditsLive)
          : allEditsLive.filter(passesRecYoutubeGate));
      const allEditsFull = editResAll.scopedAll;

      const assembleStations = (selectedBroadcasts, editsToPlace, fullMode = false) => {
        const broadcastSet = new Set(selectedBroadcasts.map(b => b.id));
        const editsByBroadcast = new Map();
        for (const e of editsToPlace) {
          const linkedIds = new Set();
          for (const iv of (e.verifiedIntervals || [])) {
            if (iv.attributionTier !== "partial_interval_only" && iv.attributionTier !== "interval_only_clip" && iv.broadcastId && broadcastSet.has(iv.broadcastId)) linkedIds.add(iv.broadcastId);
          }
          for (const rb of (e.relatedBroadcasts || [])) {
            if (!rb.broadcastId || !broadcastSet.has(rb.broadcastId)) continue;
            if (rb.relationScope === "same_day_shared" && !(rb.intervals && rb.intervals.length)) continue;
            linkedIds.add(rb.broadcastId);
          }
          if (!linkedIds.size && e.relatedBroadcasts?.[0]?.broadcastId && broadcastSet.has(e.relatedBroadcasts[0].broadcastId)) {
            linkedIds.add(e.relatedBroadcasts[0].broadcastId);
          }
          for (const pId of linkedIds) {
            if (!editsByBroadcast.has(pId)) editsByBroadcast.set(pId, []);
            editsByBroadcast.get(pId).push(e);
          }
        }

        const out = [];
        if (kindFilter !== "youtube_edit" && kindFilter !== "youtube_short") {
          for (const b of selectedBroadcasts) {
            const linkedEdits = editsByBroadcast.get(b.id) || [];
            const copy = viewerCopy(b), sc = V.representativeScene(b, "");
            const verifiedVod = b.links?.vod?.matchStatus === "verified" ? b.links.vod : null;
            const playableReplays = (b.links?.youtubeReplays || []).filter(r => r.matchStatus !== "held" && r.playbackStatus !== "restricted" && (!V.isDedicatedReplayThumbEligible || V.isDedicatedReplayThumbEligible(r, b)));
            const activeReplay = playableReplays.find(r => r.relationScope !== "same_day_shared" && r.relationScope !== "combined_day_broadcast")
              || (!verifiedVod || verifiedVod.playbackStatus !== "playable" ? playableReplays[0] : null)
              || null;
            const eventIds = (b.eventIds || []).filter(id => !model.eventMap.get(id)?.isDerivedCollab && !model.eventMap.get(id)?.isSuppressedMicroCollab);
            const requestedEvent = templateMode && kindFilter
              ? eventIds.find(id => isKindCompatibleWithEvent(kindFilter, id, model.eventMap.get(id))) : "";
            const evId = state.event && b.eventIds?.includes(state.event) ? state.event : requestedEvent || eventIds[0] || "";
            const ev = evId ? model.eventMap.get(evId) : null;
            // Only an explicitly configured primary episode belongs to the legacy story lane.
            // Other campaigns retain their own event, label, color and selection target.
            const isWutheringStory = Boolean(copy.isWutheringStory && (!templateMode || (PRIMARY_STORY_ID && evId === PRIMARY_STORY_ID)));
            const storyRule = storyRuleFor(templateMode ? [evId] : b.eventIds || [], isWutheringStory, b);
            const storyShortLabel = storyRule?.shortLabel || "";
            const storyCategory = storyRule?.category || "";
            const storyLaneColor = storyRule?.accentColor || PRIMARY_STORY_RULE?.accentColor || "#5ec9d6";
            const storyLaneKey = PRIMARY_STORY_ID ? `story:${PRIMARY_STORY_ID}` : "story:primary";
            const cleanTitle = resolveBroadcastCardTitle(b, copy);
            const classification = classifyStation(b, evId, ev, false, isWutheringStory, cleanTitle, model.eventMap);
            if (kindFilter === "server_tournament" && classification !== "server" && classification !== "tournament") continue;
            if (["story", "server", "collab", "tournament"].includes(kindFilter) && classification !== kindFilter) continue;

            const roleOrCat = participationLabels.get(evId + ":" + b.id) || cleanServerText(V.normalizeDisplayRole(copy.tag || b.role)) || (Array.isArray(b.categories) && b.categories[0] ? V.categoryLabel(b.categories[0]) : "");
            const coordDate = D.iso(b.time);
            const bViews = Math.max(
              0,
              ...[b.metrics?.vodViews?.value, b.metrics?.chzzkVodViews?.value, activeReplay?.metrics?.views?.value].filter(v => Number.isFinite(v))
            );
            const hitTier = computeHitTier({ isEditCard: false, viewCount: bViews, broadcast: b, replayHitCut: replayHitWeight });
            if (kindFilter === "hit" && !hitTier) continue;

            const partCount = templateMode ? (b.links?.additionalVods || []).filter(v => v.url && (v.playbackStatus === "playable" || v.playbackStatus === "restricted")).length : 0;
            const hasChzzkPlay = Boolean(verifiedVod?.url && (verifiedVod?.playbackStatus === "playable" || verifiedVod?.playbackStatus === "restricted")) || partCount > 0;
            const hasYtReplay = Boolean(activeReplay && activeReplay.relationScope !== "same_day_shared");
            const primaryPlatform = hasChzzkPlay ? "chzzk" : (activeReplay ? "youtube_replay" : (linkedEdits.length ? "youtube" : "chzzk"));
            const preferWuwaLane = isWutheringStory && (!state.event || !evId || state.event !== evId);
            out.push({
              stationKey: b.id,
              laneGroup: preferWuwaLane ? storyLaneKey : (evId ? `arc:${evId}` : "main"),
              classification,
              hitTier,
              isEditCard: false,
              isWutheringStory,
              storyShortLabel,
              storyCategory,
              elioStory: copy.elioStory || null,
              isUploadDateOnly: false,
              coordDate,
              dateOriginLabel: "방송일",
              primaryPlatform,
              hasYtReplay,
              hasEdits: linkedEdits.length > 0,
              vodParts: partCount + Number(Boolean(verifiedVod?.url && (verifiedVod?.playbackStatus === "playable" || verifiedVod?.playbackStatus === "restricted"))),
              hasLoki: Boolean(b.links?.loki?.matchStatus === "verified"),
              kindLabel: hasChzzkPlay ? "치지직 다시보기" : (hasYtReplay ? "YouTube 풀 다시보기" : templateMode ? "방송 기록" : "다시보기"),
              durationSeconds: b.durationSeconds || activeReplay?.durationSeconds || 0,
              partCount: copy.orderedSegments?.length || 0,
              broadcast: b, edit: null, edits: linkedEdits,
              time: b.time, sortTime: b.startedAt ? Date.parse(b.startedAt) : b.time,
              monthKey: coordDate.slice(0, 7), dateText: dateLabel(b.time), longDate: dateLong(b.time),
              title: cleanTitle,
              why: cleanBroadcastWhy(V.conciseWatchContext(b, copy, model.eventMap)),
              catText: roleOrCat,
              viewCount: bViews,
              playable: Boolean(hasChzzkPlay || activeReplay || linkedEdits.length),
              eventId: evId,
              arcTitle: preferWuwaLane ? (storyShortLabel || "스토리") : (ev ? cleanServerText(ev.title.split(" · ")[0]) : ""),
              arcType: ev?.activityType || "",
              arcColor: preferWuwaLane ? storyLaneColor : (evId ? (eventColorMap.get(evId) || "#F1AC95") : (classification === "collab" ? "#e88ca5" : (classification === "tournament" ? "#FFB44B" : "#9CAAB8"))),
              thumbObj: displayThumbnail(b, sc) || b.vodThumbnail || b.thumbnail,
              fallbackThumb: b.vodThumbnail || b.thumbnail || null,
              fallbackYtUrl: (V.fallbackYoutubeReplayThumbUrl ? V.fallbackYoutubeReplayThumbUrl(b, { ...mediaContext, activeCategory: state.category || "", activeEvent: model.eventMap.get(state.event) || null, activeEventId: state.event || "" }) : null) || ((activeReplay && (!V.videoMatchesActiveScope || V.videoMatchesActiveScope(activeReplay, b, { activeCategory: state.category || "", activeEvent: model.eventMap.get(state.event) || null }))) ? (activeReplay.thumbnailUrl || null) : null),
              thumbUrl: (V.preferredBroadcastMedia ? V.preferredBroadcastMedia(b, { ...mediaContext, allowEditThumb: false, activeCategory: state.category || "", activeEvent: model.eventMap.get(state.event) || null, activeEventId: state.event || "" })?.thumbUrl : null)
                || ((!(V.hasNonYoutubeBroadcastThumbnail && V.hasNonYoutubeBroadcastThumbnail(b, mediaContext)) && (!verifiedVod || verifiedVod.playbackStatus === "restricted") && activeReplay && (!V.videoMatchesActiveScope || V.videoMatchesActiveScope(activeReplay, b, { activeCategory: state.category || "", activeEvent: model.eventMap.get(state.event) || null }))) ? (activeReplay.thumbnailUrl || null) : null)
            });
          }
        }
        if (kindFilter !== "replay") {
          const editDispMap = V.resolveEditDisplayMap(editsToPlace, model, {
            activeEvent: model.eventMap.get(state.event) || null,
            period: win.viewport
          });
          for (const e of editsToPlace) {
            const disp = editDispMap.get(e.videoId || e.id || e.url);
            const verifiedDate = disp?.dateStr || e.broadcastDate || "";
            const coordDate = verifiedDate || e.publishedDate || "";
            const t = Number.isFinite(disp?.time) ? disp.time : D.day(coordDate);
            if (!coordDate || !Number.isFinite(t)) continue;
            const isUploadAnchored = Boolean(disp?.isUploadAnchoredInWindow);
            const isUploadDateOnly = !e.broadcastDate && !disp?.isSpanDistributed && !disp?.isActivityUploadAnchor;
            const pId = disp?.primaryBroadcast?.id
              || (e.verifiedIntervals || []).find(iv => iv.attributionTier !== "partial_interval_only" && iv.attributionTier !== "interval_only_clip" && iv.broadcastId && model.broadcastMap.has(iv.broadcastId))?.broadcastId
              || (e.relatedBroadcasts || []).find(rb => rb.broadcastId && model.broadcastMap.has(rb.broadcastId))?.broadcastId || null;
            const linkedB = pId ? model.broadcastMap.get(pId) : null;
            const hookText = editHookText(e, linkedB);
            if (["server", "story", "tournament", "server_tournament", "collab"].includes(kindFilter) && !editMatchesKindFilter(e, kindFilter, model, hookText)) {
              continue;
            }
            const ytViews = Number.isFinite(e.metrics?.views?.value) ? e.metrics.views.value : 0;
            const ytLikes = Number.isFinite(e.metrics?.likes?.value) ? e.metrics.likes.value : 0;
            const isShortItem = e.videoKind === "youtube_short" || Boolean(e.isShort);
            const editWeight = isShortItem && V.shortKeyWeight ? V.shortKeyWeight(e) : V.editKeyWeight(e);
            const hitTier = templateMode && !(ytViews || ytLikes) ? "" : computeHitTier({ isEditCard: true, viewCount: ytViews, likeCount: ytLikes, editWeight, editScore: (e.shortRecommendationScore ?? e.editRecommendationScore ?? -1), edit: e, editHitCut: youtubeHitWeight });
            if (kindFilter === "hit" && !hitTier) continue;
            const origBroadcastDate = isUploadAnchored ? (disp?.originalBroadcastDate || e.broadcastDate || "") : "";
            const shortDateStr = iso => {
              const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(iso || "");
              return m ? `${Number(m[1])}.${Number(m[2])}` : "";
            };
            const dateKindPrefix = (isUploadAnchored && !origBroadcastDate) || isUploadDateOnly
              ? "업로드 " : disp?.isSpanDistributed && !origBroadcastDate ? "기간 " : sourceLabel(e) + " ";
            const cardDateShort = (isUploadAnchored && origBroadcastDate) ? (shortDateStr(origBroadcastDate) || dateLabel(t)) : dateLabel(t);
            const cardDateLong = (isUploadAnchored && origBroadcastDate) ? `${origBroadcastDate.replaceAll("-", ".")} · 업로드 ${dateLabel(t)}` : dateLong(t);
            const deadEdit = V.isUnplayableDeadVideo(e);
            const editHasLoki = Boolean(
              linkedB?.links?.loki?.matchStatus === "verified" ||
              (e.verifiedIntervals || []).some(iv => iv.broadcastId && model.broadcastMap.get(iv.broadcastId)?.links?.loki?.matchStatus === "verified") ||
              (e.relatedBroadcasts || []).some(rb => rb.broadcastId && model.broadcastMap.get(rb.broadcastId)?.links?.loki?.matchStatus === "verified")
            );

            out.push({
              stationKey: `edit:${e.videoId || e.url}`,
              laneGroup: "edits",
              classification: "edit",
              hitTier,
              isEditCard: true,
              isWutheringStory: false,
              isUploadDateOnly: !origBroadcastDate && (isUploadDateOnly || isUploadAnchored),
              origBroadcastDate,
              isUnplayable: deadEdit,
              coordDate,
              dateOriginLabel: standaloneEdit(e) ? "단독 영상" : inferredEdit(e) ? sourceLabel(e) : (isUploadAnchored && origBroadcastDate) ? `원방송 ${origBroadcastDate.replaceAll("-", ".")} · 업로드 ${dateLabel(t)}` : (isUploadAnchored ? "최근 업로드 · 원방송 이전 구간" : (disp?.isSpanDistributed ? "활동 기간 배분" : (isUploadDateOnly ? "업로드일 · 원방송 미확인" : "원방송일 기준"))),
              primaryPlatform: "youtube",
              hasEdits: true,
              hasLoki: editHasLoki,
              kindLabel: standaloneEdit(e) ? (isShortItem ? "단독 쇼츠" : "단독 영상") : (isShortItem ? "YouTube 쇼츠" : "YouTube"),
              durationSeconds: e.durationSeconds || 0,
              broadcast: linkedB, edit: e, edits: [e],
              time: t, sortTime: Number.isFinite(disp?.plotTime) ? disp.plotTime : t, monthKey: coordDate.slice(0, 7),
              dateText: dateKindPrefix + cardDateShort,
              longDate: dateKindPrefix + cardDateLong,
              title: stripChannelPrefix(e.title),
              why: hookText,
              catText: "",
              viewCount: ytViews,
              likeCount: ytLikes,
              playable: !deadEdit && e.playbackStatus !== "restricted",
              eventId: "", arcTitle: "", arcType: "", arcColor: "#e96a6a",
              thumbObj: null, fallbackThumb: null,
              thumbUrl: V.youtubeThumbUrl(e)
            });
          }
        }
        if (fullMode && (!kindFilter || kindFilter === "replay")) {
          for (const upload of replayUploads) {
            const coordDate = upload.publishedDate;
            if (coordDate < win.period.startDate || coordDate > win.period.endDate) continue;
            if (!V.editMatchesScope(upload, model, { ...state, videoKind: "" }, {targetVideoKind: "youtube_full_replay"})) continue;
            const time = D.day(coordDate);
            if (!Number.isFinite(time)) continue;
            const playable = !V.isUnplayableDeadVideo(upload) && upload.playbackStatus !== "restricted";
            out.push({
              stationKey: "upload:" + upload.videoId, upload, laneGroup: "main", classification: "replayUpload",
              isUploadDateOnly: true, coordDate, time, sortTime: Date.parse(upload.publishedAt) || time,
              monthKey: coordDate.slice(0, 7), dateText: "업로드 " + dateLabel(time), longDate: "업로드 " + dateLong(time),
              title: stripChannelPrefix(upload.title), why: "원방송이 연결되지 않아 업로드한 날짜에 표시해요.",
              durationSeconds: upload.durationSeconds, viewCount: upload.metrics?.views?.value,
              primaryPlatform: "youtube_replay", thumbUrl: playable ? V.youtubeThumbUrl(upload) : null,
              playable, isUnplayable: !playable
            });
          }
        }
        return out;
      };

      const keyItems = assembleStations(keyPool, keyEditsLive, false);
      const recItems = assembleStations(recPool, recEditsLive, false);
      const allItems = assembleStations(rawPool, allEditsFull, true);

      $("mt-count-key").textContent = String(keyItems.length);
      $("mt-count-rec").textContent = String(recItems.length);
      $("mt-count-all").textContent = String(allItems.length);

      let items = density === "key" ? keyItems : (density === "all" ? allItems : recItems);

      const byGroupTitle = new Map();
      for (const st of items) {
        if (st.isEditCard || st.isWutheringStory || st.upload) continue;
        const gk = `${st.eventId || (st.isWutheringStory ? "wuwa" : "main")}|${st.title}`;
        if (!byGroupTitle.has(gk)) byGroupTitle.set(gk, []);
        byGroupTitle.get(gk).push(st);
      }
      for (const grp of byGroupTitle.values()) {
        if (grp.length < 2) continue;
        grp.sort((a, b) => a.sortTime - b.sortTime);
        const byDate = new Map();
        for (const st of grp) {
          if (!byDate.has(st.coordDate)) byDate.set(st.coordDate, []);
          byDate.get(st.coordDate).push(st);
        }
        const dateList = [...byDate.keys()].sort();
        grp.forEach((st, idx) => {
          const sameDayList = byDate.get(st.coordDate) || [st];
          const partIdx = sameDayList.indexOf(st);
          const dayIdx = dateList.indexOf(st.coordDate);
          const prev = idx > 0 ? grp[idx - 1] : null;
          const kstHour = Number((st.broadcast?.startedAt || "").slice(11, 13));
          const isMidnightCont = Boolean(prev && st.coordDate !== prev.coordDate && Number.isFinite(kstHour) && kstHour >= 0 && kstHour < 6 && (st.sortTime - prev.sortTime) < 36000000);
          if (dateList.length === 1) {
            st.title = `${st.title} (${partIdx + 1}부)`;
          } else if (sameDayList.length > 1) {
            st.title = `${st.title} (${dayIdx + 1}일차 · ${partIdx + 1}부)`;
          } else if (isMidnightCont) {
            st.title = `${st.title} (자정 이어방송)`;
          } else {
            st.title = `${st.title} (${dayIdx + 1}일차)`;
          }
        });
      }

      items.sort((a, b) => a.coordDate.localeCompare(b.coordDate) || a.sortTime - b.sortTime || a.stationKey.localeCompare(b.stationKey));
      if (picksOnlyFilter && recapPicks.size > 0) {
        const pickedPool = allItems.filter(st => recapPicks.has(recapPickIdForStation(st)) || Boolean(st.broadcast?.id && recapPicks.has(st.broadcast.id)));
        pickedPool.sort((a, b) => a.coordDate.localeCompare(b.coordDate) || a.sortTime - b.sortTime || a.stationKey.localeCompare(b.stationKey));
        items = pickedPool;
      }
      const verifiedEditsCount = items.filter(st => st.isEditCard).length;
      return { items, verifiedEditsCount };
    }

    function setupMtCategoryCombo() {
      const box = $("mt-category-combobox"), trigger = $("mt-category-filter"), clearBtn = $("mt-category-clear"), popoverEl = $("mt-category-popover"), searchInput = $("mt-category-search"), listbox = $("mt-category-options");
      if (!box || !trigger || !listbox) return { sync() {} };
      let visibleEntries = [], activeIdx = -1, cachedRows = null;

      function computeRows() {
        const curWin = win || V.windowFor(model, { ...state, allRecords: true });
        const targetVideos = kindFilter === "youtube_short" ? allShorts : allEdits;
        const videoKindScope = (kindFilter === "youtube_edit" || kindFilter === "youtube_short") ? kindFilter : "";
        const facets = V.categoryFacetCounts(data, model, targetVideos, curWin, { ...state, videoKind: videoKindScope }, { unifiedReplayOnly: kindFilter === "replay" });
        const rankedCats = V.rankCategoriesByPopularity(model.categories, model, targetVideos, facets);
        return rankedCats.map(({ cat }) => {
          const label = displayCategoryName(cat);
          const aliases = V.categoryNames?.get(cat) || [];
          const fc = facets.get(cat) || { windowCount: 0, annualCount: 0, isPartial: false };
          const meta = fc.isPartial ? `현재 ${fc.windowCount}편 · 1년 ${fc.annualCount}편` : `${fc.annualCount}편`;
          return { cat, label, meta, searchHay: `${label} ${cat} ${aliases.join(" ")}`.toLowerCase() };
        });
      }

      function setOpen(next) {
        popoverEl.hidden = !next;
        trigger.setAttribute("aria-expanded", String(next));
        if (next) {
          if (!cachedRows) cachedRows = computeRows();
          searchInput.value = "";
          renderOpts();
          const boxRect = box.getBoundingClientRect();
          const popW = Math.min(300, Math.max(220, window.innerWidth - 24));
          const maxLeft = Math.max(12, window.innerWidth - popW - 12);
          const desiredLeft = Math.max(12, Math.min(maxLeft, boxRect.left));
          popoverEl.style.width = popW + "px";
          popoverEl.style.left = Math.round(desiredLeft - boxRect.left) + "px";
          searchInput.focus({ preventScroll: true });
        }
      }
      function choose(val) {
        state.category = val || "";
        if (state.category) {
          state = { ...V.presetViewport(dataForQuery, state, 12), event: "" };
          if (["server", "tournament", "server_tournament", "collab"].includes(kindFilter) || (kindFilter === "story" && !STORY_CATEGORIES.has(state.category))) {
            kindFilter = "";
          }
        }
        activeStationKey = "";
        setOpen(false);
        render({ refit: true });
      }
      function renderOpts() {
        listbox.replaceChildren(); visibleEntries = []; activeIdx = -1;
        const rowsList = cachedRows || computeRows();
        const q = searchInput.value.trim().toLowerCase();
        if (!q) {
          const allLi = el("li", "mt-combo-opt", "모든 게임·카테고리");
          allLi.setAttribute("role", "option");
          allLi.setAttribute("aria-selected", String(!state.category));
          allLi.addEventListener("click", () => choose(""));
          listbox.append(allLi);
          visibleEntries.push({ node: allLi, choose: () => choose("") });
        }
        for (const r of rowsList) {
          if (q && !r.searchHay.includes(q)) continue;
          const li = el("li", "mt-combo-opt");
          li.setAttribute("role", "option");
          li.setAttribute("aria-selected", String(state.category === r.cat));
          li.append(el("span", "", r.label), el("span", "mt-combo-opt-meta", r.meta));
          li.addEventListener("click", () => choose(r.cat));
          listbox.append(li);
          visibleEntries.push({ node: li, choose: () => choose(r.cat) });
        }
        if (!visibleEntries.length) listbox.append(el("li", "mt-combo-empty", "일치하는 항목이 없습니다."));
      }
      trigger.addEventListener("click", e => { e.stopPropagation(); setOpen(popoverEl.hidden); });
      clearBtn.addEventListener("click", e => { e.stopPropagation(); choose(""); });
      searchInput.addEventListener("input", renderOpts);
      searchInput.addEventListener("keydown", e => {
        if (e.key === "Escape") { e.preventDefault(); setOpen(false); trigger.focus({ preventScroll: true }); }
        else if (e.key === "ArrowDown" && visibleEntries.length) { e.preventDefault(); activeIdx = (activeIdx + 1) % visibleEntries.length; visibleEntries.forEach((x, i) => x.node.classList.toggle("is-active", i === activeIdx)); visibleEntries[activeIdx].node.scrollIntoView({ block: "nearest" }); }
        else if (e.key === "ArrowUp" && visibleEntries.length) { e.preventDefault(); activeIdx = (activeIdx - 1 + visibleEntries.length) % visibleEntries.length; visibleEntries.forEach((x, i) => x.node.classList.toggle("is-active", i === activeIdx)); visibleEntries[activeIdx].node.scrollIntoView({ block: "nearest" }); }
        else if (e.key === "Enter" && visibleEntries.length) { e.preventDefault(); visibleEntries[activeIdx >= 0 ? activeIdx : 0].choose(); }
      });
      document.addEventListener("click", e => { if (!box.contains(e.target) && !popoverEl.hidden) setOpen(false); });
      return {
        sync() {
          cachedRows = null;
          const val = state.category || "";
          trigger.textContent = val ? V.categoryLabel(val) : "게임·카테고리";
          trigger.classList.toggle("has-value", Boolean(val));
          clearBtn.hidden = !val;
        }
      };
    }
    const mtCategoryCombo = setupMtCategoryCombo();

    function setSpotlight(laneKey = "") {
      if (!laneKey) {
        delete document.body.dataset.spotlightLane;
        for (const n of document.querySelectorAll(".is-spotlight-match")) n.classList.remove("is-spotlight-match");
        return;
      }
      document.body.dataset.spotlightLane = laneKey;
      for (const l of document.querySelectorAll(".mt-lane[data-lane]")) {
        l.classList.toggle("is-spotlight-match", l.dataset.lane === laneKey);
      }
      for (const p of document.querySelectorAll(".mt-edge-path[data-lane]")) {
        p.classList.toggle("is-spotlight-match", p.dataset.lane === laneKey);
      }
    }

    function renderLanePills() {
      const box = $("mt-lane-pills");
      box.replaceChildren();
      const hasCustomReplayHit = replayHitWeight !== DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT;
      const hasCustomEditHit = youtubeHitWeight !== DEFAULT_TIMELINE_EDIT_HIT_WEIGHT;
      const hasAnyFilter = Boolean(state.category || state.event || (state.search || "").trim() || kindFilter || hasCustomReplayHit || hasCustomEditHit);
      const filterCount = [state.category, state.event, kindFilter, hasCustomReplayHit, hasCustomEditHit].filter(Boolean).length;
      $("mt-filter-toggle").textContent = filterCount ? `세부 필터 · ${filterCount}개 적용` : "세부 필터";
      if (hasAnyFilter) {
        const resetPill = button("mt-reset-pill", "조건 초기화 ×", () => {
          state = { ...V.clearFilters(dataForQuery, state), explicitSelected: false, focusedVideo: "" };
          kindFilter = "";
          replayHitWeight = DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT;
          youtubeHitWeight = DEFAULT_TIMELINE_EDIT_HIT_WEIGHT;
          activeStationKey = "";
          if ($("mt-search")) $("mt-search").value = "";
          if ($("mt-search-clear")) $("mt-search-clear").hidden = true;
          closePopover(false);
          render({ refit: true });
        });
        box.append(resetPill);
      }
      const totalAllBtn = button("mt-lane-pill", null, () => { state.event = ""; closePopover(false); render({ refit: true }); });
      totalAllBtn.style.setProperty("--lane-color", "var(--accent)");
      totalAllBtn.setAttribute("aria-pressed", String(!state.event));
      totalAllBtn.append(el("span", "mt-pill-dot"), el("span", "", "전체 활동"));
      box.append(totalAllBtn);

      const buildActivityPill = ({ ev, totalCount: cnt }) => {
        const p = button("mt-lane-pill", null, () => {
          state.event = state.event === ev.id ? "" : ev.id;
          if (state.event) {
            state = { ...V.presetViewport(dataForQuery, state, 12), category: "" };
            if (!isKindCompatibleWithEvent(kindFilter, ev.id, ev)) {
              kindFilter = "";
            }
          }
          closePopover(false);
          render({ refit: true });
        });
        p.dataset.event = ev.id;
        p.style.setProperty("--lane-color", eventColorMap.get(ev.id) || (isCollabEvent(ev.id, ev) ? "#e88ca5" : "#F1AC95"));
        p.setAttribute("aria-pressed", String(state.event === ev.id));
        p.append(el("span", "mt-pill-dot"), el("span", "", cleanServerText(ev.title.split(" · ")[0])), el("span", "mt-pill-count", String(cnt)));
        return p;
      };

      const pillEditsPool = kindFilter === "youtube_short" ? allShorts : (kindFilter === "youtube_edit" ? allEdits : [...allEdits, ...allShorts]);
      const rankedEvents = V.rankActivitiesByPopularity(win.events, model, pillEditsPool, {
        broadcastPool: win.candidates,
        startDate: win.period.startDate,
        endDate: win.period.endDate,
        onlyEdits: kindFilter === "youtube_edit" || kindFilter === "youtube_short",
        onlyReplays: kindFilter === "replay"
      });
      const collabBox = $("mt-collab-pills");
      if (collabBox) collabBox.replaceChildren();
      let collabCount = 0;
      for (const item of rankedEvents) {
        if (!item.totalCount) continue;
        if (item.ev.isSuppressedMicroCollab && state.event !== item.ev.id) continue;
        if (isCollabEvent(item.ev.id, item.ev)) {
          if (collabBox) {
            collabBox.append(buildActivityPill(item));
            collabCount += 1;
          }
        } else {
          box.append(buildActivityPill(item));
        }
      }
      if (collabBox?.parentElement) {
        collabBox.parentElement.hidden = collabCount === 0;
      }
      const expandBtn = $("mt-pills-expand");
      const pillTotal = box.querySelectorAll(".mt-lane-pill[data-event]").length;
      if (expandBtn) {
        const isExpanded = box.classList.contains("is-expanded");
        expandBtn.hidden = pillTotal <= 6;
        expandBtn.setAttribute("aria-expanded", String(isExpanded));
        expandBtn.textContent = isExpanded ? "접기 ▴" : `펼치기 (${pillTotal}) ▾`;
      }
      if (box.parentElement) {
        box.parentElement.hidden = pillTotal === 0 && !hasAnyFilter;
      }

      const gameBox = $("mt-game-pills");
      if (gameBox) {
        gameBox.replaceChildren();
        const rankedCats = V.rankCategoriesByPopularity(model.categories.filter(c => !HIDDEN_GENERIC_GAME_CATS.has(c)), model, allEdits);
        const topGames = rankedCats.filter(r => r.annualCount >= 2 && (!r.isMinor || state.category === r.cat)).slice(0, 7);
        for (const { cat } of topGames) {
          const p = button("mt-lane-pill", null, () => {
            state.category = state.category === cat ? "" : cat;
            if (state.category) {
              state = { ...V.presetViewport(dataForQuery, state, 12), event: "" };
              if (["server", "tournament", "server_tournament", "collab"].includes(kindFilter) || (kindFilter === "story" && !STORY_CATEGORIES.has(cat))) {
                kindFilter = "";
              }
            }
            closePopover(false);
            render({ refit: true });
          });
          p.dataset.gameCategory = cat;
          p.style.setProperty("--lane-color", "#7FB7FF");
          p.setAttribute("aria-pressed", String(state.category === cat));
          p.append(el("span", "mt-pill-dot"), el("span", "", displayCategoryName(cat)));
          gameBox.append(p);
        }
        if (gameBox.parentElement) {
          gameBox.parentElement.hidden = gameBox.childElementCount === 0;
        }
      }
    }

    function syncWeightControls() {
      const rw = V.normalizeKeyWeight(replayHitWeight, DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT);
      const yw = V.normalizeKeyWeight(youtubeHitWeight, DEFAULT_TIMELINE_EDIT_HIT_WEIGHT);
      const customR = rw !== DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT;
      const customY = yw !== DEFAULT_TIMELINE_EDIT_HIT_WEIGHT;
      if ($("mt-replay-weight")) $("mt-replay-weight").value = String(rw);
      if ($("mt-replay-weight-val")) $("mt-replay-weight-val").textContent = String(rw);
      if ($("mt-youtube-weight")) $("mt-youtube-weight").value = String(yw);
      if ($("mt-youtube-weight-val")) $("mt-youtube-weight-val").textContent = String(yw);
      if ($("mt-replay-weight-box")) {
        $("mt-replay-weight-box").classList.toggle("is-custom", customR);
        $("mt-replay-weight-box").classList.toggle("is-muted", kindFilter === "youtube_edit" || kindFilter === "youtube_short");
      }
      if ($("mt-youtube-weight-box")) {
        $("mt-youtube-weight-box").classList.toggle("is-custom", customY);
        $("mt-youtube-weight-box").classList.toggle("is-muted", kindFilter === "replay");
      }
      if ($("mt-weight-reset")) $("mt-weight-reset").hidden = noRecSignals || !(customR || customY);
      if ($("mt-weight-controls")) $("mt-weight-controls").hidden = noRecSignals;
    }

    function render(opts = {}) {
      if (opts.lodMode === "overview" || opts.lodMode === "detail") {
        viewLodMode = opts.lodMode;
      }
      if (opts.refit) savedDetailCamera = null;
      hideOverviewPreview();
      if (noRecSignals) {
        density = "all";
        if (kindFilter === "hit") kindFilter = "";
      }
      const prevVw = Math.max(240, viewport.clientWidth || 960);
      const prevCenterRatioX = (prevVw * 0.5 - camera.x) / Math.max(1, (minimapState.canvasW || 1) * (camera.scale || 1));
      win = V.windowFor(model, { ...state, allRecords: true });
      $("mt-period-label").textContent = dateLong(win.period.start) + " – " + dateLong(win.period.end) + " · KST";
      for (const inp of document.querySelectorAll('input[name="mt-months"]')) inp.checked = Number(inp.value) === V.currentPreset(data, state);
      for (const b of document.querySelectorAll(".mt-density-btn")) {
        const dis = noRecSignals && b.dataset.mtDensity !== "all";
        b.disabled = dis;
        b.setAttribute("aria-pressed", String(b.dataset.mtDensity === density));
        if (dis) b.title = "조회수·반응 통계 또는 주요 방송 선별 근거가 확보되면 추천 선별을 사용할 수 있습니다";
      }
      for (const b of document.querySelectorAll(".mt-kind-btn")) {
        const k = b.dataset.mtKind || "";
        let hideBtn = false;
        if (k === "hit") hideBtn = noRecSignals && kindFilter !== k;
        else if (k === "server_tournament") hideBtn = !domainClassificationFlags.hasServerTournament && kindFilter !== k;
        else if (k === "collab") hideBtn = !domainClassificationFlags.hasCollab && kindFilter !== k;
        else if (k === "story") hideBtn = !domainClassificationFlags.hasStory && kindFilter !== k;
        else if (k === "youtube_edit") hideBtn = !domainClassificationFlags.hasEdits && kindFilter !== k;
        else if (k === "youtube_short") hideBtn = !domainClassificationFlags.hasShorts && kindFilter !== k;
        else if (k === "replay") hideBtn = !domainClassificationFlags.hasReplays && kindFilter !== k;
        b.hidden = hideBtn;
        b.setAttribute("aria-pressed", String(k === kindFilter));
      }
      syncWeightControls();
      mtCategoryCombo.sync();
      renderLanePills();
      syncRecapUi();

      const { items } = buildStations();
      currentStations = items;
      stationByKey = new Map(items.map(st => [st.stationKey, st]));
      lastMountSignature = "";
      lastApplyCamSig = "";
      lastMiniSig = "";
      $("mt-scroll-readout").textContent = `${items.length}편`;

      const ruler = $("mt-ruler"), grid = $("mt-grid"), lanesEl = $("mt-lanes"), canvas = $("mt-canvas"), connSvg = $("mt-connections");
      ruler.replaceChildren(); grid.replaceChildren(); lanesEl.replaceChildren(); connSvg?.replaceChildren();
      rulerTicks = [];
      deferredCards = [];
      detailCardSlots = [];
      detailSlotByKey = new Map();
      primaryLcpStationKey = "";
      setSpotlight("");
      closePopover(false);

      if (!items.length) {
        canvas.style.width = "100%";
        minimapState = { canvasW: Math.max(1, viewport.clientWidth || 960), canvasH: 220, minFitScale: 0.28, defaultDetailScale: 0.28, laneMeta: [], dividerY: null };
        const emptyBox = el("div", "mt-empty-box");
        emptyBox.append(el("p", "", "현재 조건에 해당하는 타임라인 영상이 없습니다."));
        const actRow = el("div", "mt-empty-actions");
        const recovery = V.emptyRecoveryOptions(
          data,
          model,
          kindFilter === "youtube_short" ? allShorts : allEdits,
          win,
          { ...state, videoKind: (kindFilter === "youtube_edit" || kindFilter === "youtube_short") ? kindFilter : "" },
          { unifiedReplayOnly: kindFilter === "replay", ...(kindFilter === "youtube_short" ? { targetVideoKind: "youtube_short", isShortCohort: true } : {}) }
        );
        if (recovery.canExpandAnnual) {
          actRow.append(button("mt-recovery-btn", `1년 전체에서 보기 (${recovery.annualCount}편)`, () => {
            state = { ...V.presetViewport(data, state, 12), monthScope: "", allRecords: false };
            render({ refit: true });
          }));
        }
        if (density !== "all") {
          actRow.append(button("mt-recovery-btn", "모든 기록 보기", () => {
            density = "all";
            render({ refit: true, pushHistory: true });
          }));
        }
        if (kindFilter) {
          actRow.append(button("mt-recovery-btn is-secondary", "전체 분류 보기", () => {
            kindFilter = "";
            render({ refit: true });
          }));
        }
        if (actRow.children.length) emptyBox.append(actRow);
        lanesEl.append(emptyBox);
        renderMini(); syncLinks(Boolean(opts.pushHistory)); applyCamera();
        return;
      }

      const compact = window.innerWidth <= 680;
      const baseW = compact ? 132 : 154, hitW = compact ? 168 : 204, megaW = compact ? 218 : 280;
      const baseH = compact ? 122 : 136, hitH = compact ? 148 : 174, megaH = compact ? 184 : 230;
      const subGap = compact ? 10 : 14;

      const uniqueDates = [...new Set(items.map(st => st.coordDate).filter(Boolean))].sort();
      const dateColMap = new Map(uniqueDates.map((d, i) => [d, i]));
      const colMaxW = new Array(uniqueDates.length).fill(baseW);

      items.forEach((st, idx) => {
        st.col = dateColMap.get(st.coordDate) ?? 0;
        st.num = idx + 1;
        st.cardW = st.hitTier === "mega" ? megaW : (st.hitTier === "hit" ? hitW : baseW);
        st.cardH = st.hitTier === "mega" ? megaH : (st.hitTier === "hit" ? hitH : baseH);
        if (st.cardW > colMaxW[st.col]) colMaxW[st.col] = st.cardW;
      });

      const rankedWinEvents = V.rankActivitiesByPopularity(win.events, model, allEdits, { broadcastPool: win.candidates });
      const evPopRankMap = new Map(rankedWinEvents.map(r => [r.ev.id, r]));
      const eventItemCounts = new Map();
      for (const st of items) {
        if (!st.isEditCard && !st.isWutheringStory && st.eventId) {
          eventItemCounts.set(st.eventId, (eventItemCounts.get(st.eventId) || 0) + 1);
        }
      }
      const arcBuckets = new Map(), wuwaItems = [], mainItems = [], editLaneItems = [];
      for (const st of items) {
        const evMeta = st.eventId ? evPopRankMap.get(st.eventId) : null;
        const isPinnedArc = st.arcType === "server" || st.arcType === "tournament" || (templateMode && st.classification === "story");
        const foldMinorToMain = !state.event && st.eventId && !isPinnedArc && evMeta?.isMinor && (eventItemCounts.get(st.eventId) || 0) <= 1;
        if (st.isEditCard) editLaneItems.push(st);
        else if (st.isWutheringStory && (!state.event || st.eventId !== state.event)) wuwaItems.push(st);
        else if (st.eventId && !foldMinorToMain) {
          if (!arcBuckets.has(st.eventId)) arcBuckets.set(st.eventId, []);
          arcBuckets.get(st.eventId).push(st);
        } else mainItems.push(st);
      }

      const clusterArcBuckets = [];
      for (const [eventId, list] of arcBuckets.entries()) {
        const sortedList = [...list].sort((a, b) => a.time - b.time || a.col - b.col);
        const arcType = sortedList[0].arcType;
        // Keep a reviewed campaign on one lane when there is a long break between chapters.
        const campaign = templateMode && isStoryEvent(eventId, model.eventMap.get(eventId));
        const gapSplitMs = !campaign && (arcType === "collab" || arcType === "event") ? 21 * D.DAY : Infinity;
        const clusters = [];
        for (const st of sortedList) {
          const prevC = clusters.at(-1);
          if (!prevC || (Number.isFinite(gapSplitMs) && (st.time - prevC.at(-1).time) > gapSplitMs)) {
            clusters.push([st]);
          } else {
            prevC.push(st);
          }
        }
        for (const sub of clusters) {
          clusterArcBuckets.push({
            eventId,
            title: cleanServerText(sub[0].arcTitle || eventId),
            color: sub[0].arcColor,
            arcType,
            popScore: evPopRankMap.get(eventId)?.popScore || 0,
            start: Math.min(...sub.map(x => x.col)),
            end: Math.max(...sub.map(x => x.col)) + 1,
            items: sub
          });
        }
      }
      const rawPackedArcs = D.intervals(clusterArcBuckets);
      const rowScoreMap = new Map();
      for (const seg of rawPackedArcs) {
        rowScoreMap.set(seg.row, Math.max(rowScoreMap.get(seg.row) || 0, seg.popScore || 0));
      }
      const sortedRows = [...rowScoreMap.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([r]) => r);
      const rowRemap = new Map(sortedRows.map((oldRow, newIdx) => [oldRow, newIdx]));
      const packedArcs = rawPackedArcs.map(seg => ({ ...seg, row: rowRemap.get(seg.row) ?? seg.row }));

      const expandLaneCols = list => {
        const byC = new Map();
        for (const st of list) {
          if (!byC.has(st.col)) byC.set(st.col, []);
          byC.get(st.col).push(st);
        }
        for (const [col, grp] of byC) {
          const subCols = Math.ceil(grp.length / 2);
          const maxCardW = Math.max(...grp.map(s => s.cardW));
          const reqW = subCols * maxCardW + Math.max(0, subCols - 1) * subGap;
          if (reqW > colMaxW[col]) colMaxW[col] = reqW;
        }
      };
      expandLaneCols(editLaneItems);
      const maxRow = packedArcs.reduce((mx, a) => Math.max(mx, a.row), -1);
      for (let r = 0; r <= maxRow; r++) {
        expandLaneCols(packedArcs.filter(a => a.row === r).flatMap(seg => seg.items));
      }
      expandLaneCols(wuwaItems);
      expandLaneCols(mainItems);

      const padLeft = 34, padRight = 84, colGap = compact ? 22 : 30;
      const colLefts = new Array(uniqueDates.length).fill(padLeft);
      for (let i = 1; i < uniqueDates.length; i++) {
        colLefts[i] = colLefts[i - 1] + colMaxW[i - 1] + colGap;
      }

      const assignLaneStacking = laneItems => {
        const byCol = new Map();
        for (const st of laneItems) {
          if (!byCol.has(st.col)) byCol.set(st.col, []);
          byCol.get(st.col).push(st);
        }
        let hasSecondRow = false;
        for (const group of byCol.values()) {
          group.forEach((st, stackIdx) => {
            st.stackRow = stackIdx % 2;
            st.subCol = Math.floor(stackIdx / 2);
            if (st.stackRow === 1) hasSecondRow = true;
          });
        }
        return { byCol, hasSecondRow };
      };

      if (viewLodMode === "overview") {
        const vw = Math.max(300, viewport.clientWidth || 960);
        const vh = Math.max(220, viewport.clientHeight || 560);
        const ovPadLeft = compact ? 98 : 156;
        const ovPadRight = compact ? 18 : 28;
        const spanW = Math.max(160, vw - ovPadLeft - ovPadRight);
        canvas.style.width = vw + "px";

        const minTime = Math.min(...items.map(s => s.time));
        const maxTime = Math.max(...items.map(s => s.time));
        const timeSpan = Math.max(D.DAY, maxTime - minTime);
        const xOfTime = t => ovPadLeft + clamp((t - minTime) / timeSpan, 0, 1) * spanW;

        const [startY, startM] = items[0].monthKey.split("-").map(Number);
        const [endY, endM] = items.at(-1).monthKey.split("-").map(Number);
        let cy = startY, cm = startM;
        while (cy < endY || (cy === endY && cm <= endM)) {
          const mk = `${cy}-${String(cm).padStart(2, "0")}`;
          const mMs = Date.parse(`${mk}-01T00:00:00+09:00`);
          const gx = Math.round(xOfTime(mMs));
          const label = (cy === startY && cm === startM) || cm === 1 ? `${String(cy).slice(2)}.${cm}월` : `${cm}월`;
          const tick = el("span", "mt-ruler-tick is-month", label);
          ruler.append(tick);
          rulerTicks.push({ el: tick, x: gx, isMonth: true });
          const gLine = el("span", "mt-grid-line is-month");
          gLine.style.left = gx + "px";
          grid.append(gLine);
          cm += 1;
          if (cm > 12) { cm = 1; cy += 1; }
        }

        const ovLaneSpecs = [];
        if (editLaneItems.length) {
          const isShortsLane = kindFilter === "youtube_short";
          ovLaneSpecs.push({
            laneKey: "edits",
            label: `${isShortsLane ? "YouTube 쇼츠" : "편집 영상"} (${editLaneItems.length})`,
            color: "#e96a6a",
            items: editLaneItems,
            isDashed: true,
            onToggle: () => {
              const targetKind = isShortsLane ? "youtube_short" : "youtube_edit";
              kindFilter = kindFilter === targetKind ? "" : targetKind;
              render({ refit: true });
            }
          });
        }
        const hasReplayLanes = maxRow >= 0 || wuwaItems.length > 0 || mainItems.length > 0;
        if (editLaneItems.length && hasReplayLanes) {
          ovLaneSpecs.push({ isDivider: true, editCount: editLaneItems.length });
        }
        for (let r = 0; r <= maxRow; r++) {
          const segs = packedArcs.filter(a => a.row === r);
          if (!segs.length) continue;
          const rowItems = segs.flatMap(s => s.items);
          ovLaneSpecs.push({
            laneKey: `row:${r}`,
            label: segs.length === 1 ? `${segs[0].title} (${rowItems.length})` : `활동 레인 ${r + 1} (${rowItems.length})`,
            color: segs[0]?.color || "#F1AC95",
            items: rowItems,
            segs,
            isArcRow: true,
            onToggle: segs.length === 1
              ? () => { state.event = state.event === segs[0].eventId ? "" : segs[0].eventId; render({ refit: true }); }
              : null
          });
        }
        if (wuwaItems.length && PRIMARY_STORY_ID) {
          const storyShort = PRIMARY_STORY_RULE?.shortLabel || wuwaItems[0]?.storyShortLabel || "스토리";
          const storyAccent = PRIMARY_STORY_RULE?.accentColor || "#5ec9d6";
          ovLaneSpecs.push({
            laneKey: `story:${PRIMARY_STORY_ID}`,
            label: `${storyShort} (${wuwaItems.length})`,
            color: storyAccent,
            items: wuwaItems,
            isStory: true,
            onToggle: () => { state.event = state.event === PRIMARY_STORY_ID ? "" : PRIMARY_STORY_ID; if (state.event) state.category = ""; render({ refit: true }); }
          });
        }
        if (mainItems.length) {
          ovLaneSpecs.push({
            laneKey: "main",
            label: `다시보기 VOD (${mainItems.length})`,
            color: "#FFB44B",
            items: mainItems,
            isDashed: true,
            onToggle: () => { kindFilter = kindFilter === "replay" ? "" : "replay"; render({ refit: true }); }
          });
        }

        let totalWeight = 0;
        let dividerCount = 0;
        let contentLaneCount = 0;
        for (const spec of ovLaneSpecs) {
          if (spec.isDivider) {
            dividerCount += 1;
            continue;
          }
          spec.stackInfo = assignLaneStacking(spec.items);
          spec.weight = spec.stackInfo.hasSecondRow ? 1.24 : 1.0;
          totalWeight += spec.weight;
          contentLaneCount += 1;
        }
        const unitH = clamp(
          Math.floor((vh - 54 - dividerCount * 32 - contentLaneCount * 8) / Math.max(1, totalWeight)),
          compact ? 42 : 48,
          82
        );

        const laneMeta = [];
        let laneCursorY = 18;
        let dividerY = null;

        for (const spec of ovLaneSpecs) {
          if (spec.isDivider) {
            dividerY = laneCursorY + 6;
            const divider = el("div", "mt-vod-divider is-overview-divider");
            divider.setAttribute("role", "separator");
            const divLabel = el("span", "mt-vod-divider-label");
            divLabel.append(icon("chzzk", "platform-icon"), el("span", "", `활동 · 다시보기 VOD (${items.length - spec.editCount}편)`));
            divider.append(divLabel);
            lanesEl.append(divider);
            laneCursorY += 32;
            continue;
          }

          const hasSecondRow = spec.stackInfo.hasSecondRow;
          const bandH = Math.round(unitH * spec.weight);
          const lane = el("div", "mt-lane is-overview-lane" + (spec.isStory ? " is-story" : ""));
          lane.dataset.lane = spec.laneKey;
          lane.style.height = bandH + "px";

          const headBtn = button("mt-ov-lane-head", null, () => { if (spec.onToggle) spec.onToggle(); });
          headBtn.style.setProperty("--lane-color", spec.color);
          if (!spec.onToggle) headBtn.tabIndex = -1;
          headBtn.append(el("span", "mt-pill-dot"), el("span", "mt-ov-lane-title", spec.label));
          headBtn.addEventListener("pointerenter", () => setSpotlight(spec.laneKey));
          headBtn.addEventListener("pointerleave", () => setSpotlight(""));
          lane.append(headBtn);

          let row0Y, row1Y;
          if (spec.isArcRow) {
            row0Y = hasSecondRow
              ? Math.round(clamp(bandH * 0.48, 24, bandH - 22))
              : Math.round(clamp(bandH * 0.64, 26, bandH - 11));
            row1Y = Math.round(clamp(bandH * 0.79, row0Y + 13, bandH - 9));
          } else {
            row0Y = hasSecondRow
              ? Math.round(bandH * 0.36)
              : Math.round(bandH * 0.52);
            row1Y = Math.round(clamp(bandH * 0.72, row0Y + 13, bandH - 9));
          }

          const baseRail = el("span", "mt-ov-rail" + (spec.isDashed ? " is-dashed" : ""));
          baseRail.style.left = ovPadLeft + "px";
          baseRail.style.width = spanW + "px";
          baseRail.style.top = row0Y + "px";
          baseRail.style.setProperty("--lane-color", spec.color);
          lane.append(baseRail);

          if (spec.isArcRow) {
            for (const seg of spec.segs) {
              const t0 = Math.min(...seg.items.map(s => s.time));
              const t1 = Math.max(...seg.items.map(s => s.time));
              const sx0 = xOfTime(t0), sx1 = Math.max(sx0 + 18, xOfTime(t1));
              const canvasRight = ovPadLeft + spanW;
              const barW = Math.max(18, Math.round(sx1 - sx0));
              const barLeft = Math.min(Math.round(sx0), Math.max(ovPadLeft, Math.round(canvasRight - barW)));
              const bar = el("span", "mt-ov-arc-bar");
              bar.style.left = barLeft + "px";
              bar.style.width = barW + "px";
              bar.style.top = (row0Y - 2) + "px";
              bar.style.setProperty("--lane-color", seg.color);
              lane.append(bar);
              if (spec.segs.length > 1 || sx1 - sx0 >= 44 || seg.arcType === "server") {
                const pillText = seg.arcType === "server" && !/서버/.test(seg.title) ? `${seg.title} · 서버` : seg.title;
                const segPill = button("mt-ov-arc-label", pillText, () => {
                  state.event = state.event === seg.eventId ? "" : seg.eventId;
                  render({ refit: true });
                });
                if (sx0 > canvasRight - 130) {
                  segPill.style.right = Math.max(6, Math.round(vw - canvasRight)) + "px";
                } else {
                  segPill.style.left = Math.round(clamp(sx0, ovPadLeft + 4, Math.max(ovPadLeft + 4, canvasRight - 130))) + "px";
                }
                segPill.style.top = "3px";
                segPill.style.setProperty("--lane-color", seg.color);
                lane.append(segPill);
              }
            }
          }

          spec.items.forEach(st => {
            st.laneKey = spec.laneKey;
            const px = clamp(xOfTime(st.time) + (st.subCol || 0) * (compact ? 5 : 7), ovPadLeft + 8, ovPadLeft + spanW - 6);
            const py = st.stackRow === 1 ? row1Y : row0Y;
            const nodeColor = st.isEditCard ? (st.isUploadDateOnly ? "#9CAAB8" : "#e96a6a") : (spec.isArcRow ? st.arcColor : spec.color);
            const isKeyCard = Boolean(st.broadcast?.isKey && !st.isEditCard);
            const miniW = compact
              ? (st.hitTier === "mega" ? 20 : (st.hitTier === "hit" ? 16 : (isKeyCard ? 14 : 12)))
              : (st.hitTier === "mega" ? 27 : (st.hitTier === "hit" ? 21 : (isKeyCard ? 18 : 16)));
            const miniH = compact
              ? (st.hitTier === "mega" ? 14 : (st.hitTier === "hit" ? 12 : (isKeyCard ? 10 : 9)))
              : (st.hitTier === "mega" ? 19 : (st.hitTier === "hit" ? 15 : (isKeyCard ? 13 : 12)));
            st.ovX = px;
            st.ovY = laneCursorY + py;
            st.left = px - miniW * 0.5;
            st.cardW = miniW;
            st.cardH = miniH;
            st.topPx = py - miniH * 0.5;
            st.miniY = laneCursorY + py - miniH * 0.5;

            const hitCls = st.hitTier === "mega" ? " is-mega-hit" : (st.hitTier === "hit" ? " is-hit" : "");
            const keyCls = isKeyCard ? " is-key-card" : "";
            const node = button(
              "mt-ov-node" + hitCls + keyCls + (st.stationKey === activeStationKey ? " is-active" : ""),
              null,
              ev => enterDetailFromOverview({
                stationKey: st.stationKey,
                anchorEl: node,
                clientX: ev.clientX,
                clientY: ev.clientY,
                mode: "focus"
              })
            );
            node.style.left = Math.round(px) + "px";
            node.style.top = py + "px";
            node.style.setProperty("--lane-color", nodeColor);
            node.dataset.mtStation = st.stationKey;
            node.dataset.mtClass = st.classification || "replay";
            node.setAttribute("aria-label", `${st.longDate} · ${st.title} (이 시점으로 확대)`);
            lane.append(node);
          });

          lanesEl.append(lane);
          laneMeta.push({ laneKey: spec.laneKey, color: spec.color, top: laneCursorY, height: bandH, hasSecondRow });
          laneCursorY += bandH + 8;
        }

        const canvasH = Math.max(vh - 10, laneCursorY + 124);
        canvas.style.height = canvasH + "px";
        lastOverviewSize = { w: vw, h: vh };
        const prevDetailScale = (Number.isFinite(minimapState.defaultDetailScale) && minimapState.defaultDetailScale > 0 && minimapState.defaultDetailScale < 0.9) ? minimapState.defaultDetailScale : 0.28;
        minimapState = {
          canvasW: vw,
          canvasH,
          minFitScale: 1,
          defaultDetailScale: prevDetailScale,
          ovPadLeft,
          ovSpanW: spanW,
          laneMeta,
          dividerY
        };
        const barsEl = $("mt-minimap-bars"), ticksEl = $("mt-minimap-ticks");
        barsEl.replaceChildren(); ticksEl.replaceChildren();
        camera = { x: 0, y: 0, scale: 1 };
        hasInitializedCamera = true;
        renderMini();
        syncLinks(Boolean(opts.pushHistory));
        applyCamera();
        return;
      }

      const canvasW = Math.max(viewport.clientWidth || 960, (colLefts.at(-1) || padLeft) + (colMaxW.at(-1) || baseW) + padRight);
      canvas.style.width = canvasW + "px";

      const seenMonths = new Set();
      uniqueDates.forEach((dateIso, colIdx) => {
        const leftPx = colLefts[colIdx];
        const mKey = dateIso.slice(0, 7);
        const isNewMonth = !seenMonths.has(mKey);
        seenMonths.add(mKey);
        const label = isNewMonth ? `${mKey.slice(2, 4)}.${Number(mKey.slice(5))}월` : `${Number(dateIso.slice(5, 7))}.${Number(dateIso.slice(8, 10))}`;
        const tick = el("span", "mt-ruler-tick" + (isNewMonth ? " is-month" : ""), label);
        ruler.append(tick);
        rulerTicks.push({ el: tick, x: leftPx, isMonth: isNewMonth });

        const gLine = el("span", "mt-grid-line" + (isNewMonth ? " is-month" : ""));
        gLine.style.left = leftPx + "px";
        grid.append(gLine);
      });

      items.forEach(st => { st.left = colLefts[st.col] ?? padLeft; });

      const makePlatformBadge = (platformName, cls, label) => {
        const chip = el("span", "mt-platform-chip " + cls);
        chip.setAttribute("aria-label", label);
        chip.title = label;
        chip.append(icon(platformName, "platform-icon"));
        return chip;
      };

      const makeCard = (st, color, topPx) => {
        const hitCls = st.hitTier === "mega" ? " is-mega-hit" : (st.hitTier === "hit" ? " is-hit" : "");
        const keyCls = st.broadcast?.isKey && !st.isEditCard ? " is-key-card" : "";
        const unavailCls = st.isUnplayable ? " is-unplayable" : "";
        const hlCls = selectedHighlightKey && st.stationKey === selectedHighlightKey ? " is-selected-highlight" : "";
        const card = button("mt-card" + hitCls + keyCls + unavailCls + hlCls + (st.stationKey === activeStationKey ? " is-active" : ""), null, () => {
          selectedHighlightKey = st.stationKey;
          activeStationKey = st.stationKey;
          for (const prev of document.querySelectorAll(".mt-card.is-selected-highlight")) {
            if (prev !== card) prev.classList.remove("is-selected-highlight");
          }
          card.classList.add("is-selected-highlight");
          openPopover(st, card);
        });
        card.style.left = st.left + "px";
        card.style.top = topPx + "px";
        card.style.width = st.cardW + "px";
        card.style.setProperty("--lane-color", color);
        card.dataset.mtStation = st.stationKey;
        card.dataset.mtClass = st.classification || "replay";
        card.dataset.coordDate = st.coordDate;
        const accessibleLabel = [`${st.num}. ${st.longDate}`, st.title];
        if (templateMode) {
          accessibleLabel.push(st.kindLabel || stationLabel(st));
          if (st.vodParts > 1) accessibleLabel.push(`다시보기 ${st.vodParts}편`);
          if (st.hitTier) accessibleLabel.push(st.hitTier === "mega" ? "화제" : "인기");
          if (st.viewCount) accessibleLabel.push(formatViews(st.viewCount));
        }
        card.setAttribute("aria-label", accessibleLabel.filter(Boolean).join(" · "));

        const inPort = el("span", "mt-port in"); inPort.setAttribute("aria-hidden", "true");
        const outPort = el("span", "mt-port out"); outPort.setAttribute("aria-hidden", "true");
        card.append(inPort, outPort);

        const surface = el("div", "mt-card-surface");
        surface.append(el("span", "mt-num", String(st.num)));

        const frame = el("div", "mt-card-frame");
        const showTextCard = () => surface.classList.add("is-text-only");
        const activeYtUrl = st.thumbUrl && !mediaContext.failedImageUrls.has(st.thumbUrl) ? st.thumbUrl : null;
        if (activeYtUrl) {
          const compactYt = V.compactThumbUrl ? V.compactThumbUrl(activeYtUrl, "card") : activeYtUrl;
          const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(activeYtUrl) : "";
          const img = el("img");
          img.alt = ""; img.decoding = "async"; img.width = 320; img.height = 180; img.referrerPolicy = "no-referrer";
          img.dataset.deferSrc = compactYt;
          if (ss) { img.dataset.deferSrcset = ss; img.dataset.deferSizes = `${st.cardW || 154}px`; }
          deferredCards.push({ img, left: st.left || 0, right: (st.left || 0) + (st.cardW || 154), stationKey: st.stationKey });
          img.addEventListener("error", () => {
            if (img.getAttribute("src") === compactYt && compactYt !== activeYtUrl) {
              img.removeAttribute("srcset");
              img.src = activeYtUrl;
              return;
            }
            mediaContext.failedImageUrls.add(activeYtUrl);
            if (fallbackThumb) {
            const fbFr = imageFrame(fallbackThumb, "", null, null);
            if (fbFr) {
              img.replaceWith(fbFr);
              return;
            }
          }
          img.remove();
            const imgFr = st.thumbObj ? imageFrame(st.thumbObj, "", st.fallbackThumb, {
              defer: false,
              sizes: `${st.cardW || 154}px`,
              fallbackUrl: st.fallbackYtUrl || null,
              onExhausted: showTextCard
            }) : null;
            if (imgFr) frame.prepend(imgFr);
            else showTextCard();
          });
          frame.append(img);
        } else if (st.thumbObj) {
          const imgFr = imageFrame(st.thumbObj, "", st.fallbackThumb, {
            defer: true,
            sizes: `${st.cardW || 154}px`,
            fallbackUrl: st.fallbackYtUrl || null,
            onExhausted: showTextCard
          });
          if (imgFr) {
            const innerImg = imgFr.querySelector("img");
            if (innerImg?.dataset?.deferSrc) {
              deferredCards.push({ img: innerImg, left: st.left || 0, right: (st.left || 0) + (st.cardW || 154), stationKey: st.stationKey });
            }
            frame.append(imgFr);
          } else {
            showTextCard();
          }
        } else if (st.isUnplayable) {
          const fb = el("span", "mt-card-fallback is-unavailable");
          fb.append(el("span", "mt-unavail-pill", "비공개·삭제됨"), el("span", "mt-unavail-title", st.title));
          frame.append(fb);
        } else {
          showTextCard();
        }

        const platforms = el("span", "mt-card-platforms");
        if (st.isEditCard) {
          platforms.append(makePlatformBadge("youtube", "is-yt", "YouTube"));
        } else if (st.primaryPlatform === "chzzk") {
          platforms.append(makePlatformBadge("chzzk", "is-chzzk", "치지직 다시보기"));
          if (st.hasYtReplay) platforms.append(makePlatformBadge("youtube", "is-yt-replay", "YouTube 풀 다시보기 있음"));
          if (st.hasEdits) platforms.append(makePlatformBadge("youtube", "is-yt", "YouTube 관련 영상 있음"));
        } else if (st.primaryPlatform === "youtube_replay") {
          platforms.append(makePlatformBadge("youtube", "is-yt-replay", "YouTube 풀 다시보기"));
          if (st.hasEdits) platforms.append(makePlatformBadge("youtube", "is-yt", "YouTube 관련 영상 있음"));
        } else {
          platforms.append(makePlatformBadge("youtube", "is-yt", "YouTube"));
        }
        frame.append(platforms);

        if (st.hitTier) {
          const hb = el("span", "mt-hit-badge" + (st.hitTier === "mega" ? " is-mega" : ""));
          hb.append(icon("flame"), el("span", "", st.hitTier === "mega" ? "화제" : "인기"));
          frame.append(hb);
        }
        if (Number.isFinite(st.durationSeconds) && st.durationSeconds > 0) {
          frame.append(el("span", "mt-card-duration", compactSeconds(st.durationSeconds)));
        }
        if (st.elioStory || st.hasLoki) {
          const cornerTags = el("span", "mt-card-corner-tags");
          if (st.elioStory) {
            const stTag = el("span", "mt-card-story-tag");
            stTag.append(icon("story"), el("span", "", "스토리"));
            cornerTags.append(stTag);
          }
          if (st.hasLoki) {
            const lkTag = el("span", "mt-card-loki-tag");
            lkTag.append(icon("list"), el("span", "", "AI 요약"));
            cornerTags.append(lkTag);
          }
          frame.append(cornerTags);
        }
        surface.append(frame);

        const cap = el("span", "mt-card-cap");
        cap.append(el("strong", "mt-card-title", st.title));
        const meta = el("span", "mt-card-meta", "");
        if (st.broadcast?.isKey && !st.isEditCard) meta.append(el("span", "mt-card-diamond"));
        meta.append(el("span", "mt-card-date", st.dateText));
        const gameHint = st.storyShortLabel && state.category !== st.storyCategory ? st.storyShortLabel : "";
        const partHint = !st.isEditCard && st.partCount >= 2 ? `외 ${st.partCount - 1}부` : "";
        const likesHint = st.isEditCard ? formatLikesMeta(st.viewCount, st.likeCount) : "";
        const unavailHint = st.isUnplayable ? "비공개·재생 불가" : "";
        const extraText = [st.vodParts > 1 ? `다시보기 ${st.vodParts}편` : "", gameHint, partHint, formatViews(st.viewCount), likesHint, unavailHint].filter(Boolean).join(" · ");
        if (extraText) meta.append(el("span", "mt-card-extra", ` · ${extraText}`));
        cap.append(meta);
        surface.append(cap);
        card.append(surface);
        const _pid = recapPickIdForStation(st);
        const _picked = recapPicks.has(_pid) || Boolean(st.broadcast?.id && recapPicks.has(st.broadcast.id));
        if (_picked) {
          card.classList.add("is-recap-picked");
          const rBadges = el("span", "mt-card-recap-badges");
          rBadges.append(el("span", "mt-card-recap-badge is-pick", "★"));
          frame.append(rBadges);
        }
        return card;
      };

      const laneMeta = [];
      let laneCursorY = 18;
      const edgeSegments = [];

      const placeLaneItems = (laneEl, laneItems, laneKey, laneColor, colorFn) => {
        laneEl.dataset.lane = laneKey;
        const { byCol, hasSecondRow } = assignLaneStacking(laneItems);
        for (const st of laneItems) st.laneKey = laneKey;
        let maxLaneBottom = 216;
        const colEntries = [...byCol.entries()].sort((a, b) => a[0] - b[0]);
        for (const [col, group] of colEntries) {
          const colBaseLeft = colLefts[col] ?? padLeft;
          const maxCardW = Math.max(...group.map(s => s.cardW));
          group.forEach((st, stackIdx) => {
            const rIdx = st.stackRow;
            const subCol = st.subCol;
            const topSt = group[subCol * 2];
            const stackY = rIdx === 0 ? 48 : (48 + (topSt?.cardH || baseH) + 16);
            st.left = colBaseLeft + subCol * (maxCardW + subGap);
            st.topPx = stackY;
            st.miniY = laneCursorY + stackY;
            if (rIdx === 1) {
              const stem = el("span", "mt-col-stem");
              stem.style.left = (st.left + 10) + "px";
              stem.style.top = "92px";
              stem.style.height = Math.max(10, (stackY + 40) - 92) + "px";
              stem.style.setProperty("--lane-color", colorFn(st));
              laneEl.append(stem);
            }
            const makeCardFn = () => makeCard(st, colorFn(st), stackY);
            const slot = {
              stationKey: st.stationKey,
              laneEl,
              cardEl: null,
              left: st.left,
              right: st.left + st.cardW,
              makeCardFn
            };
            detailCardSlots.push(slot);
            detailSlotByKey.set(st.stationKey, slot);
            const bottomY = stackY + st.cardH + 10;
            if (bottomY > maxLaneBottom) maxLaneBottom = bottomY;
          });
        }
        const laneH = maxLaneBottom + 10;
        laneEl.style.height = laneH + "px";
        laneMeta.push({ laneKey, color: laneColor, top: laneCursorY, height: laneH, hasSecondRow });
        for (let i = 0; i + 1 < colEntries.length; i++) {
          const a = colEntries[i][1][0], b = colEntries[i + 1][1][0];
          const x1 = Math.max(...colEntries[i][1].map(x => x.left + x.cardW));
          const y1 = laneCursorY + a.topPx + Math.round(a.cardH * 0.48);
          const x2 = b.left;
          const y2 = laneCursorY + b.topPx + Math.round(b.cardH * 0.48);
          const dx = Math.max(26, (x2 - x1) * 0.45);
          edgeSegments.push({
            laneKey,
            color: laneColor,
            from: a.stationKey,
            to: b.stationKey,
            d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`
          });
        }
        laneCursorY += laneH + 10;
      };

      // Place YouTube Edited Videos Lane FIRST (at top of timeline)
      if (editLaneItems.length) {
        const lane = el("div", "mt-lane");
        const badge = button("mt-lane-badge", null, () => { kindFilter = kindFilter === "youtube_edit" ? "" : "youtube_edit"; render({ refit: true }); });
        badge.style.setProperty("--lane-color", "#e96a6a");
        const editLaneLabel = kindFilter === "server"
          ? `서버 YouTube 편집 영상 (${editLaneItems.length})`
          : (kindFilter === "server_tournament"
            ? `서버·대회 YouTube 편집 영상 (${editLaneItems.length})`
            : (kindFilter === "collab"
              ? `합방 YouTube 편집 영상 (${editLaneItems.length})`
              : (kindFilter === "story"
                ? `스토리 YouTube 편집 영상 (${editLaneItems.length})`
                : (kindFilter === "tournament"
                  ? `대회·특집 YouTube 편집 영상 (${editLaneItems.length})`
                  : `편집 영상 (${editLaneItems.length})`))));
        badge.append(el("span", "mt-pill-dot"), el("span", "", editLaneLabel));
        badge.addEventListener("pointerenter", () => setSpotlight("edits"));
        badge.addEventListener("pointerleave", () => setSpotlight(""));
        lane.append(badge);
        const rail = el("span", "mt-rail is-dashed");
        rail.style.setProperty("--lane-color", "#e96a6a");
        lane.append(rail);
        placeLaneItems(lane, editLaneItems, "edits", "#e96a6a", st => (st.isUploadDateOnly ? "#9CAAB8" : "#e96a6a"));
        const firstLeft = Math.min(...editLaneItems.map(x => x.left));
        const lastRight = Math.max(...editLaneItems.map(x => x.left + x.cardW));
        rail.style.left = firstLeft + "px";
        rail.style.width = Math.max(40, lastRight - firstLeft) + "px";
        lanesEl.append(lane);
      }

      let dividerY = null;
      const hasReplayLanes = maxRow >= 0 || wuwaItems.length > 0 || mainItems.length > 0;
      if (editLaneItems.length && hasReplayLanes) {
        dividerY = laneCursorY + 14;
        const divider = el("div", "mt-vod-divider");
        divider.setAttribute("role", "separator");
        divider.setAttribute("aria-label", "편집 영상과 다시보기 VOD 구분선");
        const divLabel = el("span", "mt-vod-divider-label");
        divLabel.append(icon("chzzk", "platform-icon"), el("span", "", `활동 · 다시보기 VOD · 위는 편집 영상 (${editLaneItems.length}편)`));
        divider.append(divLabel);
        lanesEl.append(divider);
        laneCursorY += 66;
      }

      for (let r = 0; r <= maxRow; r++) {
        const segs = packedArcs.filter(a => a.row === r);
        const lane = el("div", "mt-lane");
        const hasServer = segs.some(seg => isServerEvent(seg.eventId, model.eventMap.get(seg.eventId)));
        const hasCollab = segs.some(seg => isCollabEvent(seg.eventId, model.eventMap.get(seg.eventId)));
        const hasTournament = segs.some(seg => isTournamentEvent(seg.eventId, model.eventMap.get(seg.eventId)));
        if (hasServer) lane.classList.add("is-server");
        else if (hasCollab) lane.classList.add("is-collab");
        else if (hasTournament) lane.classList.add("is-tournament");
        const laneKey = `row:${r}`;
        const laneItems = [];
        for (const seg of segs) {
          const leftPx = colLefts[seg.start] ?? padLeft;
          const endIdx = seg.end - 1;
          const rightPx = (colLefts[endIdx] ?? padLeft) + (colMaxW[endIdx] || baseW);
          const rail = el("span", "mt-rail" + (seg.arcType === "collab" || seg.arcType === "event" ? " is-dashed" : ""));
          rail.style.left = leftPx + "px";
          rail.style.width = Math.max(40, rightPx - leftPx) + "px";
          rail.style.setProperty("--lane-color", seg.color);
          lane.append(rail);

          const pill = button("mt-seg-pill", null, () => { state.event = state.event === seg.eventId ? "" : seg.eventId; render({ refit: true }); });
          pill.style.left = leftPx + "px";
          pill.style.setProperty("--lane-color", seg.color);
          const segEv = model.eventMap.get(seg.eventId);
          const clsLabel = templateMode && isStoryEvent(seg.eventId, segEv) ? "스토리"
            : isServerEvent(seg.eventId, segEv) ? "서버"
            : (isCollabEvent(seg.eventId, segEv) ? "합방" : (isTournamentEvent(seg.eventId, segEv) ? "대회" : ""));
          pill.append(el("span", "mt-pill-dot"), el("span", "", `${seg.title} (${seg.items.length})`));
          if (clsLabel) pill.append(el("span", "mt-class-tag", clsLabel));
          pill.addEventListener("pointerenter", () => setSpotlight(laneKey));
          pill.addEventListener("pointerleave", () => setSpotlight(""));
          lane.append(pill);

          for (const st of seg.items) laneItems.push(st);
        }
        placeLaneItems(lane, laneItems, laneKey, segs[0]?.color || "#F1AC95", st => st.arcColor);
        lanesEl.append(lane);
      }

      if (wuwaItems.length && PRIMARY_STORY_ID) {
        const storyShort = PRIMARY_STORY_RULE?.shortLabel || wuwaItems[0]?.storyShortLabel || "스토리";
        const storyAccent = PRIMARY_STORY_RULE?.accentColor || "#5ec9d6";
        const storyLaneKey = `story:${PRIMARY_STORY_ID}`;
        const lane = el("div", "mt-lane is-story");
        const headRow = el("div", "mt-lane-head-row");
        const badge = button("mt-lane-badge", null, () => {
          state.event = state.event === PRIMARY_STORY_ID ? "" : PRIMARY_STORY_ID;
          if (state.event) state.category = "";
          render({ refit: true });
        });
        badge.style.setProperty("--lane-color", storyAccent);
        badge.append(el("span", "mt-pill-dot"), el("span", "", `${storyShort} (${wuwaItems.length})`), el("span", "mt-class-tag", "스토리"));
        badge.addEventListener("pointerenter", () => setSpotlight(storyLaneKey));
        badge.addEventListener("pointerleave", () => setSpotlight(""));
        headRow.append(badge);
        const fallbackHub = activePack.streamer?.storyHubUrl || "";
        const hubUrl = D.externalUrl(displayCopy.resolveElioStory?.({ unitIds: [] })?.workUrl || fallbackHub);
        if (hubUrl) {
          const hubCta = el("a", "mt-lane-elio-cta");
          hubCta.href = hubUrl;
          hubCta.target = "_blank";
          hubCta.rel = "noopener noreferrer";
          hubCta.setAttribute("aria-label", `${storyShort} 스토리 전체 보기 (새 탭)`);
          hubCta.append(icon("story", "tiny"), el("span", "", "스토리 ↗"));
          headRow.append(hubCta);
        }
        lane.append(headRow);
        const rail = el("span", "mt-rail");
        rail.style.setProperty("--lane-color", storyAccent);
        lane.append(rail);
        placeLaneItems(lane, wuwaItems, storyLaneKey, storyAccent, () => storyAccent);
        const firstLeft = Math.min(...wuwaItems.map(x => x.left));
        const lastRight = Math.max(...wuwaItems.map(x => x.left + x.cardW));
        rail.style.left = firstLeft + "px";
        rail.style.width = Math.max(40, lastRight - firstLeft) + "px";
        lanesEl.append(lane);
      }

      if (mainItems.length) {
        const lane = el("div", "mt-lane");
        const badge = button("mt-lane-badge", null, () => { kindFilter = kindFilter === "replay" ? "" : "replay"; render({ refit: true }); });
        badge.style.setProperty("--lane-color", "#FFB44B");
        badge.append(el("span", "mt-pill-dot"), el("span", "", `다시보기 VOD (${mainItems.length})`));
        badge.addEventListener("pointerenter", () => setSpotlight("main"));
        badge.addEventListener("pointerleave", () => setSpotlight(""));
        lane.append(badge);
        const rail = el("span", "mt-rail is-dashed");
        rail.style.setProperty("--lane-color", "#FFB44B");
        lane.append(rail);
        placeLaneItems(lane, mainItems, "main", "#FFB44B", () => "#FFB44B");
        const firstLeft = Math.min(...mainItems.map(x => x.left));
        const lastRight = Math.max(...mainItems.map(x => x.left + x.cardW));
        rail.style.left = firstLeft + "px";
        rail.style.width = Math.max(40, lastRight - firstLeft) + "px";
        lanesEl.append(lane);
      }

      const canvasH = Math.max(280, laneCursorY + 80);
      canvas.style.height = canvasH + "px";
      if (connSvg) {
        connSvg.setAttribute("width", String(canvasW));
        connSvg.setAttribute("height", String(canvasH));
        connSvg.setAttribute("viewBox", `0 0 ${canvasW} ${canvasH}`);
        for (const seg of edgeSegments) {
          const p = svgEl("path", {
            class: "mt-edge-path" + ((seg.from === activeStationKey || seg.to === activeStationKey) ? " is-near" : ""),
            d: seg.d,
            "data-lane": seg.laneKey,
            "data-from": seg.from,
            "data-to": seg.to
          });
          p.style.setProperty("--lane-color", seg.color);
          connSvg.append(p);
        }
      }

      const vw = Math.max(240, viewport.clientWidth || 960), vh = Math.max(180, viewport.clientHeight || 560);
      const verticalFitScale = clamp((vh - 44) / Math.max(1, canvasH), 0.28, 0.92);
      const fullFitScale = Math.min((vw - 64) / Math.max(1, canvasW), verticalFitScale);
      const minFitScale = Math.max(0.28, Math.min(0.34, fullFitScale >= 0.28 ? fullFitScale * 0.95 : verticalFitScale * 0.72));
      const defaultDetailScale = minFitScale;
      minimapState = {
        canvasW,
        canvasH,
        minFitScale,
        defaultDetailScale,
        laneMeta,
        dividerY
      };

      const barsEl = $("mt-minimap-bars"), ticksEl = $("mt-minimap-ticks");
      barsEl.replaceChildren(); ticksEl.replaceChildren();
      let lastTickPct = -10;
      items.forEach((st, idx) => {
        if (idx === 0 || items[idx - 1].monthKey !== st.monthKey) {
          const pct = ((st.left - padLeft) / Math.max(1, canvasW - padLeft)) * 100;
          const minTickGap = window.innerWidth <= 680 ? 16 : 6;
          if (pct - lastTickPct >= minTickGap && pct <= 92) {
            lastTickPct = pct;
            const label = idx === 0 ? `${st.monthKey.slice(2, 4)}.${Number(st.monthKey.slice(5))}` : `${Number(st.monthKey.slice(5))}월`;
            const tick = el("span", "mt-minimap-tick", label);
            tick.style.left = pct.toFixed(2) + "%";
            ticksEl.append(tick);
          }
        }
      });

      renderMini();
      syncLinks(Boolean(opts.pushHistory));

      const targetStation = (activeStationKey && items.find(s => s.stationKey === activeStationKey))
        || (templateMode && state.focusedVideo && items.find(s => s.upload?.videoId === state.focusedVideo || s.broadcast?.links?.youtubeReplays?.some(r => r.videoId === state.focusedVideo)))
        || (state.focusedVideo && items.find(s => s.edit?.videoId === state.focusedVideo || (s.edits || []).some(e => e.videoId === state.focusedVideo)))
        || null;
      primaryLcpStationKey = (targetStation || items.at(-1))?.stationKey || "";

      const syncInitialCamera = () => {
        if (opts.preserveCamera && hasInitializedCamera) {
          camera = {
            ...camera,
            x: vw * 0.5 - prevCenterRatioX * Math.max(1, minimapState.canvasW) * camera.scale
          };
          applyCamera();
        } else if (!hasInitializedCamera || opts.refit) {
          hasInitializedCamera = true;
          savedDetailCamera = null;
          if (targetStation && (hasExplicitTargetParam || Boolean(state.explicitSelected) || Boolean(state.focusedVideo))) {
            focusStation(targetStation.stationKey, false, 0.92);
          } else {
            const firstTarget = items.at(-1);
            if (firstTarget) {
              camera = clampCamera({
                x: vw - 60 - (firstTarget.left + firstTarget.cardW) * defaultDetailScale,
                y: canvasH * defaultDetailScale <= vh ? Math.max(10, (vh - canvasH * defaultDetailScale) / 2) : 16,
                scale: defaultDetailScale
              });
              applyCamera();
            } else {
              fitBoard(false);
            }
          }
        } else {
          applyCamera();
        }
      };
      if (!opts.skipInitialCamera) {
        if (viewport.clientWidth > 0) syncInitialCamera();
        else requestAnimationFrame(syncInitialCamera);
      }
    }

    // Filter & UI Event Bindings
    const filterToggle = $("mt-filter-toggle");
    filterToggle.addEventListener("click", () => {
      filterToggle.setAttribute("aria-expanded", String(filterToggle.getAttribute("aria-expanded") !== "true"));
    });
    $("mt-filter-panel").addEventListener("keydown", event => {
      if (event.key !== "Escape" || filterToggle.getAttribute("aria-expanded") !== "true" || !filterToggle.offsetWidth) return;
      event.preventDefault();
      filterToggle.setAttribute("aria-expanded", "false");
      filterToggle.focus();
    });
    const lanePillsBox = $("mt-lane-pills");
    $("mt-pills-expand")?.addEventListener("click", () => {
      if (!lanePillsBox) return;
      const expanded = lanePillsBox.classList.toggle("is-expanded");
      $("mt-pills-expand").setAttribute("aria-expanded", String(expanded));
      const pillTotal = lanePillsBox.querySelectorAll(".mt-lane-pill[data-event]").length;
      $("mt-pills-expand").textContent = expanded ? "접기 ▴" : `펼치기 (${pillTotal}) ▾`;
    });
    const wirePillScroller = pillBox => {
      if (!pillBox) return;
      pillBox.addEventListener("wheel", e => {
        if (pillBox.classList.contains("is-expanded") || pillBox.scrollWidth <= pillBox.clientWidth) return;
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        if (!delta) return;
        e.preventDefault();
        pillBox.scrollLeft += delta;
      }, { passive: false });
      let pillDrag = null, suppressPillClickUntil = 0;
      pillBox.addEventListener("pointerdown", e => {
        if (e.button !== 0 || pillBox.classList.contains("is-expanded")) return;
        pillDrag = { id: e.pointerId, x: e.clientX, scrollLeft: pillBox.scrollLeft, moved: false };
      });
      pillBox.addEventListener("pointermove", e => {
        if (!pillDrag || pillDrag.id !== e.pointerId) return;
        const dx = e.clientX - pillDrag.x;
        if (!pillDrag.moved && Math.abs(dx) < 5) return;
        pillDrag.moved = true;
        pillBox.classList.add("is-dragging");
        pillBox.scrollLeft = pillDrag.scrollLeft - dx;
      });
      const endPillDrag = e => {
        if (!pillDrag || pillDrag.id !== e.pointerId) return;
        if (pillDrag.moved) suppressPillClickUntil = performance.now() + 220;
        pillDrag = null;
        pillBox.classList.remove("is-dragging");
      };
      pillBox.addEventListener("pointerup", endPillDrag);
      pillBox.addEventListener("pointercancel", endPillDrag);
      pillBox.addEventListener("click", e => {
        if (performance.now() < suppressPillClickUntil) { e.preventDefault(); e.stopImmediatePropagation(); }
      }, true);
    };
    wirePillScroller(lanePillsBox);
    wirePillScroller($("mt-collab-pills"));
    wirePillScroller($("mt-game-pills"));
    for (const inp of document.querySelectorAll('input[name="mt-months"]')) {
      inp.addEventListener("change", () => { state = V.presetViewport(data, state, Number(inp.value)); render({ refit: true }); });
    }
    for (const btn of document.querySelectorAll(".mt-density-btn")) {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        const nextDensity = noRecSignals ? "all" : (btn.dataset.mtDensity || "all");
        const changed = nextDensity !== density;
        density = nextDensity;
        state.allRecords = false;
        render({ refit: true, pushHistory: changed });
      });
    }
    for (const btn of document.querySelectorAll(".mt-kind-btn")) {
      btn.addEventListener("click", () => {
        const nextKind = btn.dataset.mtKind || "";
        kindFilter = nextKind;
        if (nextKind === "story") {
          const curEv = state.event ? model.eventMap.get(state.event) : null;
          if (state.event && !isStoryEvent(state.event, curEv)) state.event = "";
          if (state.category && !STORY_CATEGORIES.has(state.category)) state.category = "";
        } else if (["server", "tournament", "server_tournament", "collab"].includes(nextKind)) {
          if (state.category) state.category = "";
          const curEv = state.event ? model.eventMap.get(state.event) : null;
          if (state.event && !isKindCompatibleWithEvent(nextKind, state.event, curEv)) state.event = "";
        }
        render({ refit: true });
      });
    }
    let weightRenderRAF = 0;
    const scheduleWeightRender = () => {
      syncWeightControls();
      if (weightRenderRAF) return;
      weightRenderRAF = requestAnimationFrame(() => {
        weightRenderRAF = 0;
        render({ preserveCamera: true });
      });
    };
    $("mt-replay-weight")?.addEventListener("input", e => {
      replayHitWeight = Math.max(20, V.normalizeKeyWeight(e.target.value, DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT));
      if (kindFilter === "youtube_edit" || kindFilter === "youtube_short") kindFilter = "";
      scheduleWeightRender();
    });
    $("mt-youtube-weight")?.addEventListener("input", e => {
      youtubeHitWeight = Math.max(20, V.normalizeKeyWeight(e.target.value, DEFAULT_TIMELINE_EDIT_HIT_WEIGHT));
      if (kindFilter === "replay") kindFilter = "";
      scheduleWeightRender();
    });
    $("mt-weight-reset")?.addEventListener("click", () => {
      replayHitWeight = DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT;
      youtubeHitWeight = DEFAULT_TIMELINE_EDIT_HIT_WEIGHT;
      render({ preserveCamera: true });
    });
    const syncSearchClear = () => {
      if ($("mt-search-clear")) $("mt-search-clear").hidden = !($("mt-search")?.value || "").length;
    };
    $("mt-search").value = state.search || "";
    syncSearchClear();
    $("mt-search").addEventListener("input", e => {
      state.search = e.target.value;
      activeStationKey = "";
      syncSearchClear();
      render({ refit: true });
    });
    $("mt-search").addEventListener("keydown", e => {
      if (e.key === "Escape" && $("mt-search").value) {
        e.preventDefault();
        $("mt-search").value = "";
        state.search = "";
        activeStationKey = "";
        syncSearchClear();
        render({ refit: true });
      }
    });
    $("mt-search-clear")?.addEventListener("click", () => {
      $("mt-search").value = "";
      state.search = "";
      activeStationKey = "";
      syncSearchClear();
      $("mt-search").focus({ preventScroll: true });
      render({ refit: true });
    });

    const syncThemeAria = t => {
      $("mt-theme-btn").setAttribute("aria-label", t === "light" ? "다크 모드로 전환" : "라이트 모드로 전환");
      $("mt-theme-btn").title = t === "light" ? "다크 모드로 전환" : "라이트 모드로 전환";
    };
    syncThemeAria(window.DAYLINE_THEME ? window.DAYLINE_THEME.get() : (document.documentElement.dataset.theme === "light" ? "light" : "dark"));
    $("mt-theme-btn").addEventListener("click", () => {
      const next = window.DAYLINE_THEME ? window.DAYLINE_THEME.toggle() : (document.documentElement.dataset.theme === "light" ? "dark" : "light");
      if (!window.DAYLINE_THEME) {
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem(activePack.streamer?.themeStorageKey || "cva-dayline-theme", next); } catch {}
      }
      syncThemeAria(next);
    });
    const streamerMeta = model?.channelPack?.streamer || activePack?.streamer || window.DAYLINE_CHANNEL_PACK?.streamer || {};
    const resolveSubpageBrandAvatar = raw => {
      const s = String(raw || "").trim();
      if (!s || s.includes("..")) return "";
      if (/^\.\/(?:assets|images)\/[\w./-]+$/i.test(s)) return "." + s;
      if (/^(?:assets|images)\/[\w./-]+$/i.test(s)) return "../" + s;
      return "";
    };
    const compactChannelPillLabel = (rawLabel, fallbackShort) => {
      const t = String(rawLabel || "").trim();
      if (!t) return fallbackShort;
      if (t.length <= 6) return t;
      if (/유튜브|youtube/i.test(t)) return "유튜브";
      if (/다시보기/.test(t)) return "다시보기";
      if (/카페/.test(t)) return "팬카페";
      return t.slice(0, 6);
    };
    const mtBrandImg = document.querySelector("a.mt-brand > img");
    const mtSubAvatar = resolveSubpageBrandAvatar(streamerMeta.brandAvatar);
    if (mtBrandImg && mtSubAvatar && !/dayline-symbol\.svg$/i.test(mtSubAvatar)) {
      const isProfilePhoto = /(?:^|\/)images\//i.test(mtSubAvatar);
      mtBrandImg.classList.toggle("is-custom-mascot", !isProfilePhoto);
      mtBrandImg.classList.toggle("is-channel-avatar", isProfilePhoto);
      mtBrandImg.addEventListener("error", () => {
        mtBrandImg.src = "../period/assets/dayline-symbol.svg";
        mtBrandImg.classList.remove("is-custom-mascot", "is-channel-avatar");
      }, { once: true });
      mtBrandImg.src = mtSubAvatar;
    }
    const mtHeaderActions = document.querySelector(".mt-header-actions");
    if (mtHeaderActions && !document.getElementById("mt-channel-pills")) {
      const linksCfg = streamerMeta.links || {};
      const chzzkHref = linksCfg.chzzkUrl || streamerMeta.chzzkUrl || (streamerMeta.channelId ? `https://chzzk.naver.com/live/${streamerMeta.channelId}` : "");
      const ytHref = linksCfg.youtubeUrl || streamerMeta.youtubeUrl || "";
      const ytFullLbl = String(linksCfg.youtubeLabel || streamerMeta.youtubeLabel || "YouTube").trim() || "YouTube";
      const replayHref = linksCfg.replayUrl || streamerMeta.replayUrl || "";
      const replayFullLbl = String(linksCfg.replayLabel || streamerMeta.replayLabel || "다시보기").trim() || "다시보기";
      const cafeHref = linksCfg.cafeUrl || streamerMeta.cafeUrl || "";
      const cafeFullLbl = String(linksCfg.cafeLabel || streamerMeta.cafeLabel || "팬카페").trim() || "팬카페";
      const pillSpecs = [
        [chzzkHref, "chzzk", "치지직", "치지직 채널 (새 탭)"],
        [ytHref, "youtube", compactChannelPillLabel(ytFullLbl, "YouTube"), `${ytFullLbl} (새 탭)`],
        cafeHref
          ? [cafeHref, "cafe", compactChannelPillLabel(cafeFullLbl, "팬카페"), `${cafeFullLbl} (새 탭)`]
          : [replayHref, "youtube", compactChannelPillLabel(replayFullLbl, "다시보기"), `${replayFullLbl} (새 탭)`]
      ].filter(([url]) => Boolean(D.externalUrl(url)));
      if (pillSpecs.length) {
        const group = el("div", "mt-channel-pills");
        group.id = "mt-channel-pills";
        for (const [url, ic, shortLbl, ariaLbl] of pillSpecs) {
          const a = link(url, "", `mt-channel-pill is-${ic}`);
          if (a) {
            a.append(icon(ic, "tiny platform-icon"), el("span", "mt-channel-pill-label", shortLbl));
            a.setAttribute("aria-label", ariaLbl);
            a.title = ariaLbl.replace(/\s*\(새 탭\)$/, "");
            group.append(a);
          }
        }
        const themeBtn = $("mt-theme-btn");
        if (themeBtn) mtHeaderActions.insertBefore(group, themeBtn);
        else mtHeaderActions.prepend(group);
      }
    }
    if (canToggleViewerTl) {
      const mtActions = document.querySelector('.mt-header-actions');
      if (mtActions && !document.getElementById('timeline-viewer-toggle')) {
        const tu = new URL(location.href);
        const tgl = el('a', 'mt-nav-tab', isViewerPreviewQueryTl ? '편집 화면으로' : '시청자 화면');
        tgl.id = 'timeline-viewer-toggle';
        if (isViewerPreviewQueryTl) tu.searchParams.delete('viewer');
        else tu.searchParams.set('viewer', '1');
        tgl.href = tu.pathname + tu.search + tu.hash;
        mtActions.prepend(tgl);
      }
      if (isLoopbackEditorTl && mtActions && !document.getElementById('timeline-studio-link')) {
        const a = el('a', 'mt-nav-tab', 'Studio 편집');
        a.id = 'timeline-studio-link';
        a.href = '../studio/';
        mtActions.prepend(a);
      }
      if (isViewerPreviewQueryTl) {
        for (const id of ['mt-calendar-link', 'mt-dayline-link', 'mt-period-link']) {
          const navA = document.getElementById(id);
          if (navA?.getAttribute('href')) navA.setAttribute('href', appendViewerParam(navA.getAttribute('href')));
        }
        const brandA = document.querySelector('a.mt-brand');
        if (brandA?.getAttribute('href')) brandA.setAttribute('href', appendViewerParam(brandA.getAttribute('href')));
      }
    }

    $("mt-prev").addEventListener("click", () => moveCamera({ ...camera, x: camera.x + Math.max(240, Math.round(viewport.clientWidth * 0.7)) }, true));
    $("mt-next").addEventListener("click", () => moveCamera({ ...camera, x: camera.x - Math.max(240, Math.round(viewport.clientWidth * 0.7)) }, true));

    const heldMods = { ctrl: false, alt: false, meta: false };
    window.addEventListener("keydown", e => {
      if (e.key === "Control") heldMods.ctrl = true;
      if (e.key === "Alt") heldMods.alt = true;
      if (e.key === "Meta") heldMods.meta = true;
    });
    window.addEventListener("keyup", e => {
      if (e.key === "Control") heldMods.ctrl = false;
      if (e.key === "Alt") heldMods.alt = false;
      if (e.key === "Meta") heldMods.meta = false;
    });
    window.addEventListener("blur", () => { heldMods.ctrl = heldMods.alt = heldMods.meta = false; });

    // Wheel: Ctrl/Alt/Meta + Wheel (or wheel-up in overview) zooms at cursor; normal wheel pans smoothly in 2D
    viewport.addEventListener("wheel", e => {
      e.preventDefault();
      if (viewLodMode === "overview") {
        const hoveredNode = e.target instanceof Element ? e.target.closest(".mt-ov-node") : null;
        const isOverviewModZoom = e.ctrlKey || e.altKey || e.metaKey || heldMods.ctrl || heldMods.alt || heldMods.meta;
        const fitsVert = minimapState.canvasH <= (viewport.clientHeight || 560) + 4;
        if (e.deltaY < -2 && Math.abs(e.deltaY) >= Math.abs(e.deltaX) && (hoveredNode || isOverviewModZoom || fitsVert || camera.y >= -1)) {
          savedDetailCamera = null;
          enterDetailFromOverview({
            stationKey: hoveredNode?.dataset?.mtStation || "",
            anchorEl: hoveredNode,
            clientX: e.clientX,
            clientY: e.clientY,
            mode: "wheel"
          });
          return;
        }
        if (!fitsVert) {
          stopMotion();
          camera = clampCamera({ ...camera, y: camera.y - e.deltaY });
          applyCamera();
        }
        return;
      }
      const isModZoom = e.ctrlKey || e.altKey || e.metaKey || heldMods.ctrl || heldMods.alt || heldMods.meta;
      if (flipTargetCamera && e.deltaY < 0 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        return;
      }
      if (isModZoom) {
        zoomAt(Math.exp(-e.deltaY * 0.0024), e.clientX, e.clientY);
        return;
      }
      stopMotion();
      const vh = Math.max(180, viewport.clientHeight || 560);
      const fitsDetailVert = ((minimapState.canvasH || 0) * camera.scale) <= vh + 4;
      const panHorizFromVertWheel = !e.shiftKey && Math.abs(e.deltaX) < 1 && fitsDetailVert;
      const dx = (e.shiftKey || panHorizFromVertWheel) ? e.deltaY : e.deltaX;
      const dy = (e.shiftKey || panHorizFromVertWheel) ? 0 : e.deltaY;
      camera = clampCamera({ ...camera, x: camera.x - dx, y: camera.y - dy });
      applyCamera();
    }, { passive: false });

    // 2D Pointer Drag (X + Y) & Per-Card Aceternity-Elio 3D Tilt
    function clearCardTilt() {
      if (!tiltCard) return;
      tiltCard.dataset.tiltActive = "false";
      tiltCard.classList.remove("is-tilting");
      const surface = tiltCard.querySelector(".mt-card-surface");
      if (surface) {
        for (const prop of ["--card-turn-x", "--card-turn-y", "--card-light-x", "--card-light-y"]) surface.style.removeProperty(prop);
      }
      tiltCard = null;
      tiltCardRect = null;
    }

    viewport.addEventListener("pointerdown", e => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      if (e.target instanceof Element && e.target.closest("#mt-popover, .mt-seg-pill, .mt-lane-badge, .mt-lane-elio-cta, .mt-ov-node, .mt-ov-lane-head, .mt-ov-arc-label")) return;
      clearCardTilt();
      stopMotion();
      drag = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        camX: camera.x,
        camY: camera.y,
        moved: false
      };
    });

    viewport.addEventListener("pointermove", e => {
      if (drag && drag.pointerId === e.pointerId) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 6) return;
        if (!drag.moved) {
          drag.moved = true;
          viewport.classList.add("is-dragging");
          try { viewport.setPointerCapture?.(e.pointerId); } catch {}
        }
        e.preventDefault();
        camera = clampCamera({ ...camera, x: drag.camX + dx, y: drag.camY + dy });
        if (!cameraRAF) cameraRAF = requestAnimationFrame(() => { cameraRAF = 0; applyCamera(); });
        return;
      }

      if (e.pointerType === "touch" || camera.scale < 0.42) {
        clearCardTilt();
        return;
      }
      const card = e.target instanceof Element ? e.target.closest(".mt-card") : null;
      if (!card) { clearCardTilt(); return; }
      if (tiltCard && tiltCard !== card) clearCardTilt();
      if (tiltCard !== card) {
        tiltCard = card;
        tiltCardRect = card.getBoundingClientRect();
      }
      const surface = card.querySelector(".mt-card-surface");
      const b = tiltCardRect || card.getBoundingClientRect();
      if (!surface || !b.width || !b.height) return;
      const ux = clamp((e.clientX - b.left) / b.width, 0, 1);
      const uy = clamp((e.clientY - b.top) / b.height, 0, 1);
      const turnY = clamp((e.clientX - (b.left + b.width / 2)) / 12.5, -13.5, 13.5);
      const turnX = clamp(-((e.clientY - (b.top + b.height / 2)) / 10.5), -11.5, 11.5);
      card.dataset.tiltActive = "true";
      card.classList.add("is-tilting");
      surface.style.setProperty("--card-light-x", (ux * 100).toFixed(1) + "%");
      surface.style.setProperty("--card-light-y", (uy * 100).toFixed(1) + "%");
      surface.style.setProperty("--card-turn-x", turnX.toFixed(2) + "deg");
      surface.style.setProperty("--card-turn-y", turnY.toFixed(2) + "deg");
    });

    const endDrag = e => {
      if (!drag || drag.pointerId !== e.pointerId) return;
      if (drag.moved) suppressClickUntil = performance.now() + 260;
      if (viewport.hasPointerCapture?.(e.pointerId)) viewport.releasePointerCapture(e.pointerId);
      drag = null;
      viewport.classList.remove("is-dragging");
      applyCamera();
    };
    viewport.addEventListener("pointerup", endDrag);
    viewport.addEventListener("pointercancel", endDrag);
    viewport.addEventListener("pointerleave", clearCardTilt);
    viewport.addEventListener("click", e => {
      if (performance.now() < suppressClickUntil) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);

    // Keyboard Panning, Card Focus & Zoom
    viewport.addEventListener("keydown", e => {
      if (e.target instanceof Element && e.target.closest("input, select, textarea")) return;
      if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomAt(1.22); return; }
      if (e.key === "-") { e.preventDefault(); zoomAt(1 / 1.22); return; }
      if (e.key === "0") { e.preventDefault(); focusStation(activeStationKey || currentStations[0]?.stationKey, true, 1.0); return; }
      if (e.key === "Home") { e.preventDefault(); fitBoard(true); return; }
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
        const card = e.target instanceof Element ? e.target.closest(".mt-card") : null;
        if (card && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
          const ordered = [...$("mt-lanes").querySelectorAll(".mt-card")].sort((a, b) => Number(a.style.left.replace("px", "")) - Number(b.style.left.replace("px", "")));
          const idx = ordered.indexOf(card), next = ordered[idx + (e.key === "ArrowLeft" ? -1 : 1)];
          if (next) {
            e.preventDefault();
            focusStation(next.dataset.mtStation, true);
            next.focus({ preventScroll: true });
            return;
          }
        }
        e.preventDefault();
        const step = 96;
        const deltas = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
        const [dx, dy] = deltas[e.key];
        moveCamera({ ...camera, x: camera.x + dx, y: camera.y + dy }, false);
      }
    });

    // Native Dialog Modal Close Handlers
    popover.addEventListener("cancel", e => { e.preventDefault(); closePopover(true); });
    popover.addEventListener("click", e => {
      if (e.target !== popover) return;
      const r = popover.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closePopover(true);
    });

    const mtLanesEl = $("mt-lanes");
    if (mtLanesEl) {
      mtLanesEl.addEventListener("pointerover", e => {
        if (viewLodMode !== "overview") return;
        const node = e.target?.closest?.(".mt-ov-node");
        if (!node || !mtLanesEl.contains(node)) return;
        const st = stationByKey.get(node.dataset.mtStation);
        if (st) showOverviewPreview(st, node);
      });
      mtLanesEl.addEventListener("pointerout", e => {
        if (viewLodMode !== "overview") return;
        const node = e.target?.closest?.(".mt-ov-node");
        if (!node) return;
        if (e.relatedTarget?.closest?.(".mt-ov-node") === node) return;
        hideOverviewPreview();
      });
      mtLanesEl.addEventListener("focusin", e => {
        if (viewLodMode !== "overview") return;
        const node = e.target?.closest?.(".mt-ov-node");
        if (!node) return;
        const st = stationByKey.get(node.dataset.mtStation);
        if (st) showOverviewPreview(st, node);
      });
      mtLanesEl.addEventListener("focusout", e => {
        if (viewLodMode !== "overview") return;
        const node = e.target?.closest?.(".mt-ov-node");
        if (!node) return;
        if (e.relatedTarget?.closest?.(".mt-ov-node") === node) return;
        hideOverviewPreview();
      });
    }

    // Camera Controls
    $("mt-zoom-in")?.addEventListener("click", () => zoomAt(1.22));
    $("mt-zoom-out")?.addEventListener("click", () => zoomAt(1 / 1.22));
    $("mt-zoom-reset")?.addEventListener("click", () => {
      if (viewLodMode === "overview") {
        savedDetailCamera = null;
        enterDetailFromOverview({ stationKey: activeStationKey, mode: "focus", targetScale: 1.0 });
        return;
      }
      const vw = Math.max(240, viewport.clientWidth || 960), vh = Math.max(180, viewport.clientHeight || 560);
      zoomAt(1.0 / camera.scale, viewport.getBoundingClientRect().left + vw / 2, viewport.getBoundingClientRect().top + vh / 2);
    });
    $("mt-fit-btn")?.addEventListener("click", () => fitBoard(true));
    $("mt-overview-toggle")?.addEventListener("click", () => fitBoard(true));
    $("mt-random-memory-btn")?.addEventListener("click", () => {
      if (!currentStations.length) return;
      const pool = currentStations.filter(s => !visitedRandomKeys.has(s.stationKey));
      const priority = pool.filter(s => s.hitTier || s.broadcast?.isKey);
      const choices = priority.length ? priority : (pool.length ? pool : currentStations);
      const chosen = choices[Math.floor(Math.random() * choices.length)];
      if (!chosen) return;
      if (!pool.length) visitedRandomKeys.clear();
      visitedRandomKeys.add(chosen.stationKey);
      if (viewLodMode === "overview") {
        savedDetailCamera = null;
        enterDetailFromOverview({ stationKey: chosen.stationKey, mode: "focus", targetScale: 0.95 });
      } else {
        focusStation(chosen.stationKey, true, Math.max(0.92, camera.scale));
      }
      openPopover(chosen, ensureStationCardMounted(chosen.stationKey));
    });
    $("mt-picks-pill")?.addEventListener("click", () => {
      if (recapPicks.size === 0 && !picksOnlyFilter) {
        openPicksBoardDialog();
        return;
      }
      picksOnlyFilter = !picksOnlyFilter;
      syncRecapUi();
      render({ refit: true });
    });
    $("mt-picks-board-btn")?.addEventListener("click", () => openPicksBoardDialog());
    $("mt-center-selected")?.addEventListener("click", () => {
      const targetKey = (activeStationKey && currentStations.some(s => s.stationKey === activeStationKey))
        ? activeStationKey
        : currentStations.at(-1)?.stationKey;
      if (targetKey) {
        if (viewLodMode === "overview") {
          savedDetailCamera = null;
          enterDetailFromOverview({ stationKey: targetKey, mode: "focus", targetScale: 0.95 });
          return;
        }
        focusStation(targetKey, true, Math.max(0.95, camera.scale));
        ensureStationCardMounted(targetKey)?.focus({ preventScroll: true });
      }
    });
    // Floating 2D Minimap Collapse & 2D Scrubbing
    $("mt-minimap-toggle")?.addEventListener("click", () => {
      const hud = $("mt-minimap-hud");
      if (!hud) return;
      const collapsed = hud.classList.toggle("is-collapsed");
      $("mt-minimap-toggle").setAttribute("aria-expanded", String(!collapsed));
      $("mt-minimap-toggle").textContent = collapsed ? "지도 펴기" : "접기";
    });

    const mTrack = $("mt-minimap-track");
    const scrubTo = (clientX, clientY) => {
      stopMotion();
      const rect = ($("mt-minimap-svg") || mTrack).getBoundingClientRect();
      const vw = Math.max(240, viewport.clientWidth || 960), vh = Math.max(180, viewport.clientHeight || 560);
      const rx = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      const ry = clamp((clientY - rect.top) / Math.max(1, rect.height), 0, 1);
      if (viewLodMode === "overview" && currentStations.length) {
        const vpRect = viewport.getBoundingClientRect();
        savedDetailCamera = null;
        enterDetailFromOverview({
          clientX: vpRect.left + (minimapState.ovPadLeft ?? 156) + rx * (minimapState.ovSpanW ?? Math.max(160, vw - 184)),
          clientY: vpRect.top + ry * vh,
          mode: "wheel"
        });
        return;
      }
      const wx = rx * minimapState.canvasW;
      const wy = ry * minimapState.canvasH;
      camera = clampCamera({
        ...camera,
        x: vw / 2 - wx * camera.scale,
        y: vh / 2 - wy * camera.scale
      });
      applyCamera();
    };
    mTrack.addEventListener("pointerdown", e => { if (e.button !== 0) return; overviewDrag = e.pointerId; try { mTrack.setPointerCapture?.(e.pointerId); } catch {} scrubTo(e.clientX, e.clientY); e.preventDefault(); });
    mTrack.addEventListener("pointermove", e => { if (overviewDrag === e.pointerId) { e.preventDefault(); scrubTo(e.clientX, e.clientY); } });
    const endMini = e => { if (overviewDrag !== e.pointerId) return; if (mTrack.hasPointerCapture?.(e.pointerId)) mTrack.releasePointerCapture(e.pointerId); overviewDrag = null; };
    mTrack.addEventListener("pointerup", endMini);
    mTrack.addEventListener("pointercancel", endMini);
    mTrack.addEventListener("keydown", e => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const step = 140;
      if (e.key === "Home") fitBoard(true);
      else if (e.key === "End") moveCamera({ ...camera, x: -(minimapState.canvasW * camera.scale) + viewport.clientWidth }, true);
      else {
        const deltas = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
        const [dx, dy] = deltas[e.key];
        moveCamera({ ...camera, x: camera.x + dx, y: camera.y + dy }, false);
      }
    });

    window.addEventListener("popstate", () => {
      const popParams = new URLSearchParams(location.search);
      state = {
        ...V.stateFromQuery(dataForQuery, location.search, { library: templateMode }),
        replayWeight: V.DEFAULT_REPLAY_KEY_WEIGHT,
        customReplayWeight: false,
        youtubeWeight: V.DEFAULT_EDIT_KEY_WEIGHT,
        customYoutubeWeight: false
      };
      if (!popParams.has("months") && !popParams.has("viewStart") && !popParams.has("from") && !popParams.has("month")) {
        state = V.presetViewport(dataForQuery, state, 12);
      }
      const popDensity = popParams.get("density");
      density = noRecSignals ? "all" : ((popDensity === "key" || popDensity === "recommended" || popDensity === "all") ? popDensity : "all");
      kindFilter = (state.videoKind === "youtube_edit" || state.videoKind === "youtube_short") ? state.videoKind : "";
      if (templateMode && state.videoKind === "youtube_full_replay") kindFilter = "replay";
      replayHitWeight = Math.max(20, parseHitWeight(popParams, "hrw", DEFAULT_TIMELINE_REPLAY_HIT_WEIGHT));
      youtubeHitWeight = Math.max(20, parseHitWeight(popParams, "hyw", DEFAULT_TIMELINE_EDIT_HIT_WEIGHT));
      const hasPopTarget = popParams.has("broadcast") || popParams.has("video") || popParams.has("scene");
      activeStationKey = hasPopTarget ? requestedStationKey() : "";
      if (templateMode) selectedHighlightKey = activeStationKey;
      render({ lodMode: "detail", refit: true });
    });
    window.addEventListener("resize", () => {
      if (!viewport.clientWidth) return;
      const vw = Math.max(240, viewport.clientWidth || 960), vh = Math.max(180, viewport.clientHeight || 560);
      if (viewLodMode === "overview") {
        if (Math.abs(vw - lastOverviewSize.w) >= 24 || Math.abs(vh - lastOverviewSize.h) >= 24) {
          render({ lodMode: "overview" });
        }
        return;
      }
      if (minimapState.canvasW && minimapState.canvasH) {
        const verticalFitScale = clamp((vh - 44) / Math.max(1, minimapState.canvasH), 0.28, 0.92);
        const fullFitScale = Math.min((vw - 64) / Math.max(1, minimapState.canvasW), verticalFitScale);
        minimapState.minFitScale = Math.max(0.28, Math.min(0.34, fullFitScale >= 0.28 ? fullFitScale * 0.95 : verticalFitScale * 0.72));
        minimapState.defaultDetailScale = minimapState.minFitScale;
      }
      applyCamera();
    });

    const chName = data.channel?.name?.trim();
    if (chName) { $("mt-channel").textContent = chName; document.title = `${chName} · 타임라인 · DAYLINE`; }
    if ($("mt-cutoff-note") && data.defaultEndDate) { $("mt-cutoff-note").textContent = `자료 기준일 ${data.defaultEndDate.replaceAll("-", ".")}`; }
    $("mt-app")?.removeAttribute("data-loading");
    $("mt-app").hidden = false;
    $("mt-status").hidden = true;
    const reload = $("mt-reload-revision");
    if (reload && data.corpusRevision && !window.DAYLINE_PERIOD_DATA && !window.DAYLINE_REPORT_DATA) {
      const source = window.DaylineDataSource?.createDataSource?.();
      source?.watchCorpusRevision?.(data.corpusRevision, () => { reload.hidden = false; });
      reload.addEventListener("click", () => location.reload());
    }
    await yieldTask();
    render({ lodMode: "detail", fitWhole: false });
  }

  function boot() {
    $("mt-retry").hidden = true;
    $("mt-status-text").textContent = "타임라인 자료를 불러오고 있습니다.";
    $("mt-status").hidden = false;
    load().then(init).catch(err => {
      $("mt-status-text").textContent = err?.message || "자료를 불러오지 못했습니다.";
      $("mt-retry").hidden = false;
      $("mt-status").hidden = false;
      $("mt-app")?.removeAttribute("data-loading");
      $("mt-app").hidden = true;
      console.error(err);
    });
  }
  $("mt-retry")?.addEventListener("click", boot);
  boot();
})();
