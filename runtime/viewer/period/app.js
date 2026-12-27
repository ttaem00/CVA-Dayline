/* Read-only DAYLINE viewer. Approved source-host images; no keys, remote scripts, raw chat or live collection. */
(function () {
  "use strict";
  const D = window.DAYLINE_CORE, V = window.DAYLINE_VIEW, H = window.DAYLINE_HEATMAP;
  const displayCopy=window.DAYLINE_DISPLAY_COPY||{};
  const mediaContext={protocol:location.protocol,origin:location.origin,pathname:location.pathname,failedImageUrls:new Set()};
  const $ = id => document.getElementById(id), nf = new Intl.NumberFormat("ko-KR");
  const tf = new Intl.DateTimeFormat("ko-KR", {dateStyle:"medium",timeStyle:"short",timeZone:"Asia/Seoul"});
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const button = (cls, label, action) => { const n = el("button",cls,label); n.type="button"; n.addEventListener("click",action); return n; };
  const dateLabel = time => { const d=new Date(time); return `${d.getUTCMonth()+1}.${d.getUTCDate()}`; };
  const dateLong = time => D.iso(time).replaceAll("-", ".");
  const observed = value => D.validTimestamp(value) ? tf.format(new Date(value))+" KST" : "자료 없음";
  const compactSeconds = value => {
    if (!Number.isFinite(value) || value < 0) return "";
    const n = Math.floor(value), h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
  };
  const stripChannelPrefix = text => {
    const raw = String(text || "").trim();
    if (mediaContext.library) {
      // Preserve bracketed server, campaign and tournament names in the template.
      const names = [mediaContext.streamer?.name, mediaContext.streamer?.shortName].filter(Boolean);
      return raw.replace(/^【([^】]+)】\s*[-–—]?\s*/, (match, tag) =>
        names.includes(tag.trim()) ? "" : match).trim() || raw;
    }
    const cleaned = raw
      .trim()
      .replace(/^【\s*[^】]+\s*】\s*[-–—]?\s*/g, "")
      .replace(/\s*٩?\([^)]*\)۶\s*$/g, "")
      .trim();
    return cleaned || raw;
  };
  const seekSec = V.seekSec;
  const hasPlayableChzzkVod = V.hasPlayableChzzkVod || (vod => Boolean(vod?.url && (vod.playbackStatus === "playable" || vod.playbackStatus == null)));
  function icon(name, cls="") { const s=document.createElementNS("http://www.w3.org/2000/svg","svg"); s.setAttribute("class","icon "+cls); s.setAttribute("aria-hidden","true"); const u=document.createElementNS(s.namespaceURI,"use"); u.setAttribute("href","#i-"+name); s.append(u); return s; }
  function link(url,label,cls="") { const safe=D.externalUrl(typeof url === "object" ? url?.url : url); if (!safe) return null; const a=el("a",cls,label); a.href=safe; a.target="_blank"; a.rel="noopener noreferrer"; return a; }
  function crop(frame, thumbnail) {
    frame.classList.add("frame-crop");
    frame.classList.remove("has-crop");
    for (const p of ["--frame-width","--frame-left","--frame-top"]) frame.style.removeProperty(p);
    const r=thumbnail?.displayCrop;
    if (r && [r.x,r.y,r.width,r.height,r.sourceWidth,r.sourceHeight].every(Number.isFinite) && r.width>0 && r.height>0 && r.sourceWidth>0 && r.sourceHeight>0) {
      const boxRatio = 16 / 9;
      let nw = r.width, nh = r.height;
      if (nw / nh > boxRatio) {
        nh = Math.min(r.height, r.sourceHeight);
        nw = nh * boxRatio;
        if (nw > r.sourceWidth) { nw = r.sourceWidth; nh = nw / boxRatio; }
      } else {
        nw = Math.min(r.width, r.sourceWidth);
        nh = nw / boxRatio;
        if (nh > r.sourceHeight) { nh = r.sourceHeight; nw = nh * boxRatio; }
      }
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const nx = Math.max(0, Math.min(r.sourceWidth - nw, cx - nw / 2));
      const ny = Math.max(0, Math.min(r.sourceHeight - nh, cy - nh / 2));
      frame.classList.add("has-crop");
      frame.style.setProperty("--frame-width", (r.sourceWidth / nw * 100) + "%");
      frame.style.setProperty("--frame-left", (-nx / nw * 100) + "%");
      frame.style.setProperty("--frame-top", (-ny / nh * 100) + "%");
    }
  }
  // Keep every card and its focus target in the DOM. Only queue the image bytes.
  const deferredThumbs = new WeakMap();
  const thumbObserver = typeof IntersectionObserver === "function"
    ? new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
          if (isIntersecting && target.isConnected) revealThumbnail(target);
        }
      }, { rootMargin: "240px 64px" })
    : null;

  // Start fetching while the rest of the map and lists are still being built.
  // Use the exact responsive candidates that the visible card will use.
  function preloadMapImage(src, srcset, sizes) {
    const hint = document.createElement("link");
    if (srcset && !("imageSrcset" in hint)) return;
    hint.rel = "preload";
    hint.as = "image";
    hint.fetchPriority = "high";
    hint.referrerPolicy = "no-referrer";
    if (srcset) {
      hint.imageSizes = sizes;
      hint.imageSrcset = srcset;
    }
    hint.href = src;
    document.head.append(hint);
  }

  function revealThumbnail(img) {
    const source = deferredThumbs.get(img);
    if (!source) return;
    thumbObserver?.unobserve(img);
    deferredThumbs.delete(img);
    if (source.srcset) {
      img.sizes = source.sizes;
      img.srcset = source.srcset;
    }
    img.src = source.src;
  }
  function forgetThumbnails(container) {
    if (!thumbObserver || !container) return;
    for (const img of container.querySelectorAll("img")) {
      if (!deferredThumbs.delete(img)) continue;
      thumbObserver.unobserve(img);
    }
  }
  function queueThumbnail(img, src, srcset, sizes, detail = false) {
    deferredThumbs.set(img, { src, srcset, sizes });
    if (detail) {
      if ($("selection-panel").classList.contains("is-sheet-open")) revealThumbnail(img);
    } else if (thumbObserver) {
      thumbObserver.observe(img);
    } else {
      revealThumbnail(img);
    }
  }

  function imageFrame(thumbnail, cls, alt, fallbackThumbnail = null, opts = null) {
    const path=V.imagePath(thumbnail,mediaContext);
    const activeThumb = path ? thumbnail : (fallbackThumbnail && V.imagePath(fallbackThumbnail, mediaContext) ? fallbackThumbnail : null);
    const activePath = activeThumb ? V.imagePath(activeThumb, mediaContext) : null;
    const initialFbUrl = !activePath && opts?.fallbackUrl && !mediaContext.failedImageUrls.has(opts.fallbackUrl)
      ? opts.fallbackUrl
      : null;
    if (!activePath && !initialFbUrl) return null;
    const basePath = activePath || initialFbUrl;
    const compactPath = V.compactThumbUrl ? V.compactThumbUrl(basePath, opts?.variant || "card") : basePath;
    const srcset = V.cardThumbSrcset(basePath);
    const frame=el("span",cls), img=el("img");
    if (activeThumb) crop(frame, activeThumb);
    img.alt=alt; img.loading="lazy"; img.decoding="async"; img.width=1280; img.height=720; img.referrerPolicy="no-referrer";
    queueThumbnail(img, compactPath, srcset, opts?.sizes || "(max-width: 720px) 112px, 144px");
    let fbUrlTried = Boolean(initialFbUrl);
    let fbUrlRawTried = false, triedFallbackThumb = false;
    img.addEventListener("error",()=>{
      const failed = img.getAttribute("src");
      if (!fbUrlTried && failed === compactPath && compactPath !== activePath) {
        img.removeAttribute("srcset");
        img.src = activePath;
        return;
      }
      if (failed) mediaContext.failedImageUrls.add(failed);
      if (!fbUrlTried && compactPath !== activePath) mediaContext.failedImageUrls.add(activePath);
      const fbPath = !triedFallbackThumb && !fbUrlTried && fallbackThumbnail ? V.imagePath(fallbackThumbnail, mediaContext) : null;
      if (fbPath && fbPath !== failed) {
        triedFallbackThumb = true;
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
        crop(frame, null);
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
      frame.closest(".broadcast-entry")?.classList.remove("has-row-thumb");
      frame.closest(".broadcast-row")?.classList.remove("has-thumb");
      frame.remove();
      opts?.onExhausted?.();
    });
    frame.append(img); return frame;
  }
  function ytThumbFrame(ytUrl, cls, alt, chzzkThumbObj, fallbackThumbObj, width, height, onEmpty) {
    if (!ytUrl || mediaContext.failedImageUrls.has(ytUrl)) return null;
    const compactUrl = V.compactThumbUrl ? V.compactThumbUrl(ytUrl, "card") : ytUrl;
    const srcset = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(ytUrl) : "";
    const box = el("span", cls), img = el("img");
    img.alt = alt || ""; img.loading = "lazy"; img.decoding = "async";
    img.width = width || 160; img.height = height || 90; img.referrerPolicy = "no-referrer";
    queueThumbnail(img, compactUrl, srcset, "(max-width: 720px) 112px, 160px");
    img.addEventListener("error", () => {
      mediaContext.failedImageUrls.add(ytUrl);
      const fb = imageFrame(chzzkThumbObj, cls, alt, fallbackThumbObj);
      if (fb) {
        for (const extra of [...box.children]) {
          if (extra !== img) fb.append(extra);
        }
        box.replaceWith(fb);
      } else {
        box.remove();
        onEmpty?.();
      }
    });
    box.append(img);
    return box;
  }
  async function loadScriptData() {
    await new Promise((resolve, reject) => {
      const script = el("script");
      script.src = "data.js";
      script.onload = resolve;
      script.onerror = () => reject(new Error("data.js 파일을 찾을 수 없습니다. ZIP 전체를 압축 해제해 주세요."));
      document.head.append(script);
    });
    return window.DAYLINE_REPORT_DATA;
  }
  async function load() {
    let data = window.DAYLINE_REPORT_DATA;
    let liveApi = false;
    const ds = window.DaylineDataSource?.createDataSource ? window.DaylineDataSource.createDataSource() : null;
    const isCanonicalPeriodRoute = /(?:^|\/)period\/(?:index\.html)?$/.test(location.pathname || "");
    if (!data) {
      if (location.protocol === "file:") {
        data = await loadScriptData();
      } else if (ds && ds.mode === "static-json") {
        data = await ds.fetchPeriod({ search: location.search, isTimeline: false });
        liveApi = true;
      } else if (isCanonicalPeriodRoute) {
        if (ds) {
          try {
            data = await ds.fetchPeriod({ search: location.search, isTimeline: false });
            liveApi = true;
          } catch {}
        }
        if (!data) {
          const fallback = await fetch("data.json", { cache: "no-store" }).catch(() => null);
          if (!fallback || !fallback.ok) throw new Error("방송 자료를 불러오지 못했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.");
          data = await fallback.json();
        }
      } else {
        const response = await fetch("data.json", { cache: "no-store" }).catch(() => null);
        if (response && response.ok) {
          data = await response.json();
        } else if (ds) {
          data = await ds.fetchPeriod({ months: 12, isTimeline: false }).catch(() => null);
          if (!data) throw new Error("방송 자료를 불러오지 못했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.");
          liveApi = true;
        } else {
          throw new Error("방송 자료를 불러오지 못했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.");
        }
      }
    }
    const query = new URLSearchParams(location.search);
    const hasExplicitWindow = query.has("months") || query.has("viewStart") || query.has("from") || query.has("month");
    if(data.mode==="evidence-limited"&&!data.refresh&&query.get("dataset")==="fixture"){
      await new Promise((resolve,reject)=>{
        const script=el("script");
        script.src="examples/fixture/data.js";
        script.onload=resolve;
        script.onerror=()=>reject(new Error("검증용 자료 파일을 찾을 수 없습니다."));
        document.head.append(script);
      });
      if(window.DAYLINE_REPORT_DATA?.mode!=="fixture")throw new Error("검증용 자료 형식이 올바르지 않습니다.");
      return {data:window.DAYLINE_REPORT_DATA, bundledFixture:true};
    }
    if (!hasExplicitWindow && data && data.mode !== "fixture") {
      data = { ...data, defaultMonths: 12 };
    }
    return {data, bundledFixture:false, source:liveApi && ds.mode !== "static-json" ? ds : null};
  }
  function init(data, bundledFixture, ds) {
    const dataMode = document.querySelector('meta[name="dayline-data-mode"]')?.content;
    // A new channel may have a playable library long before it has ranking metrics.
    const library = !bundledFixture && (dataMode === "local-api" || dataMode === "static-json");
    mediaContext.library = library;
    mediaContext.streamer = data.channelPack?.streamer || window.DAYLINE_CHANNEL_PACK?.streamer;
    $("period-map").classList.toggle("is-library", library);
    const workspaceRange = window.DaylineDataSource?.workspaceWindow?.(location.search, data.broadcasts);
    if (workspaceRange) $("calendar-nav-link").href = workspaceRange.calendar;
    const errors=D.validate(data); if (errors.length) throw new Error(errors.join("\n"));
    const model=V.normalize(data), heat=H.prepare(data), sourceMap=new Map((data.sources||[]).map(s=>[s.id,s]));
    const stripPrefix = s => library ? stripChannelPrefix(s) : String(s || "").replace(/^【\s*[^】]+\s*】\s*[-–—]?\s*/, "").trim();
    const isPlaceholderCopyTitle = s => {
      const cleaned = stripPrefix(s).normalize("NFKC");
      if (!cleaned || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|방송\s*기록|방제\s*미정)$/.test(cleaned)) return true;
      if (/^(?:ㅎㅇ|하이|하이하이|안녕(?:하세요|하세기|하세욤)?|안뇽|왔어요|켰어요|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(cleaned)) return true;
      const core = cleaned.match(/[\uAC00-\uD7A3\u3040-\u30FF\u4E00-\u9FFFA-Za-z0-9]/gu) || [];
      return core.length < 2;
    };
    const viewerCopyCache = new Map();
    const rawViewerCopy = b => {
      if (b?.id && viewerCopyCache.has(b.id)) return viewerCopyCache.get(b.id);
      const base = displayCopy.broadcastText
        ? displayCopy.broadcastText(b, { mode: data.mode })
        : { title: V.title(b), watchLead: b.whyWatch || b.whatHappened || "", reason: b.whatHappened || "", tag: "" };
      let resolved = base;
      if (base && !base.isWutheringStory) {
        const preferredTitle = V.resolveBroadcastCardTitle
          ? V.resolveBroadcastCardTitle(b, base)
          : base.title;
        const resolvedTitle = stripPrefix(preferredTitle);
        if (resolvedTitle && resolvedTitle !== base.title) {
          resolved = { ...base, title: resolvedTitle };
        } else if (isPlaceholderCopyTitle(base.title)) {
          const dTitle = stripPrefix(b?.displayTitle);
          const vTitle = stripPrefix(b?.links?.vod?.title);
          const chTitle = Array.isArray(b?.contentChanges) ? b.contentChanges.map(ch => stripPrefix(ch?.title)).find(t => t && !isPlaceholderCopyTitle(t)) : "";
          const best = (dTitle && !isPlaceholderCopyTitle(dTitle) && dTitle) || (vTitle && !isPlaceholderCopyTitle(vTitle) && vTitle) || chTitle || (b?.broadcastDate ? `${b.broadcastDate.replaceAll("-", ".")} 방송` : base.title);
          resolved = { ...base, title: best };
        }
      }
      if (b?.id) viewerCopyCache.set(b.id, resolved);
      return resolved;
    };
    const isUsefulProse = V.isUsableWatchProse;
    const isAccessibleChzzkVod = v => hasPlayableChzzkVod(v) || Boolean(v?.playbackStatus === "restricted" && D.externalUrl(v?.url));
    const chzzkActionLabel = (v, base = "다시보기") => (v?.playbackStatus === "restricted" ? `${base} (연령 확인)` : base);
    const channelDefaultNames = new Set(
      [
        data.channel?.name,
        model.channelPack?.streamer?.name,
        model.channelPack?.streamer?.shortName,
        window.DAYLINE_CHANNEL_PACK?.streamer?.name,
        window.DAYLINE_CHANNEL_PACK?.streamer?.shortName
      ].map(s => String(s || "").trim().toLowerCase()).filter(Boolean)
    );
    const formatTimeOfDayTitle = (b) => {
      const ds = b?.broadcastDate || (Number.isFinite(b?.time) ? D.iso(b.time) : "");
      const shortDate = ds ? ds.slice(5).replace("-", ".").replace(/^0/, "").replace(/\.0/, ".") : "방송";
      const isoStart = String(b?.startedAt || b?.startAt || b?.links?.vod?.broadcastStartAt || b?.contentChanges?.[0]?.at || "").trim();
      const mClock = isoStart.match(/T(\d{2}):(\d{2})/);
      let partOfDay = "";
      let clockStr = "";
      if (mClock) {
        const hh = Number(mClock[1]);
        clockStr = `${mClock[1]}:${mClock[2]}`;
        partOfDay = hh < 6 ? "새벽" : (hh < 12 ? "오전" : (hh < 18 ? "낮" : "저녁"));
      }
      const durSec = Number(b?.durationSeconds || b?.links?.vod?.durationSeconds || 0);
      const durStr = durSec >= 3600
        ? `${Math.floor(durSec / 3600)}시간${Math.round((durSec % 3600) / 60) > 0 ? ` ${Math.round((durSec % 3600) / 60)}분` : ""}`
        : (durSec >= 60 ? `${Math.round(durSec / 60)}분` : "");
      return {
        title: `${shortDate}${partOfDay ? ` ${partOfDay}` : ""} 방송`,
        lead: [clockStr ? `${clockStr} 시작` : "", durStr || "", "세부 기록 미상"].filter(Boolean).join(" · ")
      };
    };
    const isGenericBroadcastTitle = (rawTitle, b) => {
      const cleaned = stripPrefix(rawTitle).replace(/^\[[^\]]+\]\s*/g, "").replace(/\s+/g, " ").trim();
      if (!cleaned) return true;
      const lower = cleaned.toLowerCase();
      if (channelDefaultNames.has(lower)) return true;
      const meaningful = cleaned.replace(/[^가-힣a-zA-Z0-9]/g, "");
      if (meaningful.length < 3) return true;
      if (/^\d{4}[.-]\d{2}[.-]\d{2}\s*방송$/.test(cleaned)) return true;
      return false;
    };
    const enrichBroadcastMemoryCopy = (b, baseCopy) => {
      if (!b || !baseCopy) return baseCopy;
      const rawTitle = stripPrefix(baseCopy.title || "");
      const segs = Array.isArray(b.contentChanges) ? b.contentChanges.map(ch => stripPrefix(ch?.title || "")).filter(t => t && !isPlaceholderCopyTitle(t) && !isGenericBroadcastTitle(t, b)) : [];
      const uniqueSegs = [];
      for (const s of segs) if (!uniqueSegs.includes(s)) uniqueSegs.push(s);
      const bestEdit = (b.links?.edits || []).filter(e => e && e.matchStatus !== "held" && !V.isUnplayableDeadVideo(e) && e.title)
        .sort((a, c) => (Number(c.metrics?.views?.value) || 0) - (Number(a.metrics?.views?.value) || 0))[0] || null;
      const editTitle = bestEdit ? stripChannelPrefix(bestEdit.title) : "";
      if (!isGenericBroadcastTitle(rawTitle, b)) {
        const extraLead = (!baseCopy.watchLead && b.whatHappened && isUsefulProse(b.whatHappened)) ? String(b.whatHappened).trim() : baseCopy.watchLead;
        return extraLead === baseCopy.watchLead ? baseCopy : { ...baseCopy, watchLead: extraLead };
      }
      const flowText = uniqueSegs.slice(0, 3).join(" → ");
      const catClue = (b.categories || []).map(V.categoryLabel).find(c => c && !["소통", "저챗", "Just Chatting", "talk", "미분류"].includes(c)) || "";
      const tagClue = Array.isArray(b.tags) ? b.tags.map(t => String(t || "").trim()).filter(t => t && !channelDefaultNames.has(t.toLowerCase())).slice(0, 2).join(" · ") : "";
      const todFallback = (!flowText && !editTitle && !catClue && !tagClue) ? formatTimeOfDayTitle(b) : null;
      const nextTitle = flowText || editTitle || catClue || tagClue || todFallback?.title || baseCopy.title;
      const leadParts = [];
      if (flowText && editTitle && editTitle !== flowText) leadParts.push(`하이라이트: ${editTitle}`);
      if (!flowText && !editTitle && (catClue || tagClue) && tagClue && catClue) leadParts.push(`태그: ${tagClue}`);
      if (b.whatHappened && isUsefulProse(b.whatHappened)) leadParts.push(String(b.whatHappened).trim());
      else if (baseCopy.watchLead && isUsefulProse(baseCopy.watchLead)) leadParts.push(baseCopy.watchLead);
      else if (todFallback?.lead) leadParts.push(todFallback.lead);
      return {
        ...baseCopy,
        title: nextTitle,
        watchLead: leadParts.join(" · ") || baseCopy.watchLead,
        isEnrichedGeneric: nextTitle !== baseCopy.title
      };
    };
    const viewerCopy = b => {
      const base = V.contextualBroadcastCopy
        ? V.contextualBroadcastCopy(b, rawViewerCopy(b), state, model.eventMap)
        : rawViewerCopy(b);
      return enrichBroadcastMemoryCopy(b, base);
    };
    let viewerSearchTextReady = false;
    function ensureViewerSearchText() {
      if (viewerSearchTextReady) return;
      viewerSearchTextReady = true;
      for (const b of model.broadcasts) {
        const copy = rawViewerCopy(b);
        b.viewerSearchText = [copy.title, copy.watchLead, copy.searchTerms, copy.tag, ...(b.contentSegments || []).map(s => s.title), ...V.scenes(b).flatMap(s => [s.title, s.whyWatch || s.why])].filter(Boolean).join(" ");
      }
    }
    const scopedChartCache = new Map();
    const compactNf = new Intl.NumberFormat("ko-KR", { notation: "compact", maximumFractionDigits: 1 });
    const heatCellPool = new Map();
    let currentDayMap = new Map(), activeHeatFocusCell = null, cachedEdits = null, cachedShorts = null;
    const snapshotCohortSize=model.broadcasts.reduce((mx,b)=>Math.max(mx,b.responseScore?.cohortSize||0),0);
    const snapshotScores=new Map(model.broadcasts.filter(b=>b.responseScore&&Number.isFinite(b.responseScore.value)).map(b=>[b.id,{value:b.responseScore.value,cohortSize:snapshotCohortSize,version:"response-snapshot-v1"}]));
    const hasFullScore=()=>snapshotScores.size>0||model.scoreAudit.results.size>0;
    const scores=snapshotScores.size>0?snapshotScores:(model.scoreAudit.results.size>0?model.scoreAudit.results:model.discovery.results);
    const categoryCharts=new Map([["",{heat,reaction:H.reactionModel(heat,scores)}]]);
    function chartsFor(category) {
      if(!categoryCharts.has(category)){
        const filtered=H.prepare({...data,broadcasts:data.broadcasts.filter(b=>V.hasCategory(b,category))});
        categoryCharts.set(category,{heat:filtered,reaction:H.reactionModel(filtered,scores)});
      }
      return categoryCharts.get(category);
    }
    let scoreBasis="종합 점수";
    let activeChartMeta = { mode: "score", basis: "종합 점수", unit: "점", maxCeil: 100 };
    const cleanServerText = (value, evId = "") => V.cleanActivityDisplayTitle
      ? V.cleanActivityDisplayTitle(value, evId, model?.channelPack)
      : String(value || "").replace(/\s*서버 운영/g, "").replace(/([가-힣]{2,}(?:노래|이상형))월드컵/g, "$1 월드컵").trim();
    const cleanBroadcastWhy = (value, compareTitle = "") => {
      const t = cleanServerText(value)
        .replace(/^(?:조회\s*[\d.,]+(?:만|천)?\+?회?(?:\s*기록)?\s*[·|/-]\s*)+/g, "")
        .replace(/\s*\(\s*조회\s*[\d.,]+(?:만|천)?\+?회?\s*\)/g, "")
        .replace(/\s*\([^()]*\d+\s*(?:시간|분)[^()]*방송\)/g, "")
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
      if (n >= 10000) {
        const man = Math.round(n / 1000) / 10;
        return `조회 ${String(man).replace(/\.0$/, "")}만회`;
      }
      return `조회 ${nf.format(n)}회`;
    };
    const formatLikesMeta = (views, likes) => {
      if (!Number.isFinite(likes) || likes <= 0) return "";
      const lkTxt = likes >= 10000 ? `${(likes / 10000).toFixed(1).replace(/\.0$/, "")}만` : nf.format(likes);
      const ratioPct = views >= 50000 ? (likes / views) * 100 : 0;
      const expPct = (V.expectedEditLikeRate ? V.expectedEditLikeRate(views) : 0.0094) * 100;
      return ratioPct >= Math.max(1.02, expPct * 1.22) ? `좋아요 ${lkTxt} (${ratioPct.toFixed(1)}%)` : `좋아요 ${lkTxt}`;
    };
    const pureReplayViews = b => V.broadcastPureViews ? V.broadcastPureViews(b) : 0;
    const replayViewsBreakdown = b => V.broadcastReplayViewBreakdown
      ? V.broadcastReplayViewBreakdown(b)
      : { chzzkViews: null, ytReplayViews: null, hasBoth: false, effectiveViews: pureReplayViews(b), combinedRawViews: pureReplayViews(b) };
    const replayViewsTooltip = b => {
      const bd = replayViewsBreakdown(b);
      if (bd.hasBoth) {
        return `치지직 다시보기 ${nf.format(bd.chzzkViews)}회 + YouTube 다시보기 ${nf.format(bd.ytReplayViews)}회`;
      }
      if (bd.ytReplayViews != null && bd.ytReplayViews > 0 && !bd.chzzkViews) {
        return "YouTube 다시보기 조회수";
      }
      return "";
    };
    const maxBroadcastViews = b => {
      const pure = pureReplayViews(b);
      if (pure > 0) return pure;
      const vals = [
        b?.metrics?.editViews?.value,
        ...(b?.links?.edits || []).filter(e => e.attribution === "single-broadcast-verified").map(e => e.metrics?.views?.value)
      ].filter(v => Number.isFinite(v) && v >= 0);
      return vals.length ? Math.max(...vals) : 0;
    };
    const makeMetaChip = (label, cls = "", href = null, ariaLabel = "", titleAttr = "") => {
      if (!label) return null;
      if (href) {
        const a = link(href, label, `meta-chip ${cls}`.trim());
        if (a && ariaLabel) a.setAttribute("aria-label", ariaLabel);
        if (a && titleAttr) a.title = titleAttr;
        return a;
      }
      const span = el("span", `meta-chip ${cls}`.trim(), label);
      if (titleAttr) span.title = titleAttr;
      return span;
    };
    const formatPeakChip = peak => {
      if (!Number.isFinite(peak) || peak < 3000) return "";
      if (peak >= 10000) return `최고 동접 ${String(Math.round(peak / 1000) / 10).replace(/\.0$/, "")}만명`;
      return `최고 동접 ${nf.format(peak)}명`;
    };
    const buildMetricChips = ({ views = 0, viewsTitle = "", peak = 0, likes = 0, editsCount = 0, hasLoki = false } = {}) => {
      const chips = [];
      const viewsTxt = formatViews(views);
      if (viewsTxt) chips.push(makeMetaChip(viewsTxt, views >= 300000 ? "is-views is-views-high" : "is-views", null, "", viewsTitle));
      const peakTxt = formatPeakChip(peak);
      if (peakTxt) chips.push(makeMetaChip(peakTxt, "is-peak"));
      if (Number.isFinite(likes) && likes > 0) {
        const likesTxt = formatLikesMeta(views, likes);
        const ratioPct = views >= 50000 ? (likes / views) * 100 : 0;
        const expPct = (V.expectedEditLikeRate ? V.expectedEditLikeRate(views) : 0.0094) * 100;
        const highRatio = ratioPct >= Math.max(1.02, expPct * 1.22);
        if (likesTxt) chips.push(makeMetaChip(likesTxt, highRatio ? "is-like is-conviction" : "is-like"));
      }
      if (editsCount > 0) chips.push(makeMetaChip(`편집 ${editsCount}편`, "is-edits"));
      if (hasLoki) chips.push(makeMetaChip("AI 요약", "is-loki"));
      return chips.filter(Boolean);
    };
    const extractSegmentFlow = b => {
      const raw = Array.isArray(b?.contentChanges) ? b.contentChanges : [];
      const out = [];
      for (const ch of raw) {
        const rawTitle = stripChannelPrefix(ch?.title || "");
        if (!rawTitle || isPlaceholderCopyTitle(rawTitle)) continue;
        const seenFlowTitles = out._seenTitles || (out._seenTitles = new Set());
        if (seenFlowTitles.has(rawTitle)) continue;
        seenFlowTitles.add(rawTitle);
        const ts = typeof ch?.startOffsetSec === "number" ? compactSeconds(ch.startOffsetSec) : "";
        out.push({ title: rawTitle, label: ts ? `${ts} ${rawTitle}` : rawTitle });
        if (out.length >= 6) break;
      }
      return out;
    };
    const standaloneEdit = edit => Boolean(edit?.agentStandaloneLocked || edit?.matchStatus === "standalone");
    const inferredEdit = edit => library && !standaloneEdit(edit) && edit?.matchStatus === "inferred";
    const editLabel = (edit, label = "YouTube 편집본") => standaloneEdit(edit)
      ? label + " · 단독 영상"
      : (inferredEdit(edit) ? label + " · 추정 원방송" : label);
    const editHookText = (e, primaryBroadcast = null) => {
      if (inferredEdit(e) && primaryBroadcast) return `추정 원방송 · ${dateLabel(primaryBroadcast.time)} ${stripChannelPrefix(viewerCopy(primaryBroadcast).title)}`;
      const curated = displayCopy.editText ? displayCopy.editText(e)?.hook : "";
      if (curated) return cleanBroadcastWhy(curated, stripChannelPrefix(e?.title));
      const cleanHint = isUsefulProse(e?.topicHint)
        ? cleanBroadcastWhy(e.topicHint, stripChannelPrefix(e?.title))
        : "";
      if (cleanHint && !/시간\s*(?:\d+\s*분\s*)?방송/.test(cleanHint)) return cleanHint;
      if (/하이라이트|핫클립/.test(e?.title || "")) {
        const count = e?.relatedBroadcasts?.length || 0;
        if (count > 1) return `연결된 원방송 ${count}회차 주요 장면 모음`;
        if (primaryBroadcast) return `원방송 · ${dateLabel(primaryBroadcast.time)} ${stripChannelPrefix(viewerCopy(primaryBroadcast).title)}`;
        return "주간·월간 방송 핫클립 모음";
      }
      if (primaryBroadcast) {
        return `원방송 · ${dateLabel(primaryBroadcast.time)} ${stripChannelPrefix(viewerCopy(primaryBroadcast).title)}`;
      }
      return "";
    };
    const scoreOfBroadcast=b=>{const val=scores.get(b.id)?.value;if(Number.isFinite(val))return Math.round(val);if(b.hasUnifiedSignal&&Number.isFinite(b.unifiedRecommendationScore))return Math.round(b.unifiedRecommendationScore);return b.hasReactionSignal&&Number.isFinite(b.recommendationScore)?Math.round(b.recommendationScore):null;};
    const archiveByDate=new Map();
    for(const record of data.cvaArchiveDateRecords||[]){
      if(!archiveByDate.has(record.date))archiveByDate.set(record.date,[]);
      archiveByDate.get(record.date).push(record);
    }
    let searchHistoryOpen=false, unifiedReplayOnly=false, unifiedVisibleLimit=64, lastUnifiedShown=0, focusedEditVideoId="", focusedStandaloneEdit=null, lastRelaxedFilter=null, serverPillsExpanded=false, collabPillsExpanded=false, gamePillsExpanded=false;
    const replayUploads = library ? V.collectReplays(data, model) : [];
    const replayPicker = replayUploads.length ? button("section-jump-chip is-edit", null, () => {
      const members = V.replayUploadsInScope(replayUploads, model, state, win.period).map(edit => ({
        edit, primaryBroadcast: model.broadcastMap.get(edit.broadcastId),
        thumbUrl: V.youtubeThumbUrl(edit), maxViews: edit.metrics?.views?.value || 0, time: D.day(edit.publishedDate)
      }));
      if (members.length) openEditGroup(members, replayPicker, true);
    }) : null;
    if (replayPicker) {
      replayPicker.id = "replay-channel-uploads";
      replayPicker.setAttribute("aria-haspopup", "dialog");
      replayPicker.append(icon("youtube","platform-icon tiny"), "다시보기 채널", el("span","section-jump-count"));
      $("list-section-jumps").append(replayPicker);
    }
    let chronoMerged=new URLSearchParams(location.search).get("merged")==="1", prevSortBeforeActivity=null, prevViewportBeforeActivity=null, mobileEventsExpanded=false, spotlightDismissed=false, lastRenderedSceneBroadcastId="";
    const initParams = new URLSearchParams(location.search);
    let recapSummaryOpen = initParams.get("recap") !== "0";
    let recapEventsExpanded = false;
    let recapEventKindFilter = "all";
    let presenterMode = initParams.get("present") === "1";
    let picksOnlyFilter = false;
    const visitedRandomIds = new Set();
    const canonicalRecapSlug = String(
      model?.channelPack?.streamer?.slug
      || window.DAYLINE_CHANNEL_PACK?.streamer?.slug
      || data?.channelPack?.streamer?.slug
      || data?.channel?.id
      || "default"
    ).replace(/[^a-zA-Z0-9_-]/g, "_");
    const recapPicksStorageKey = `dayline:recapPicks:${canonicalRecapSlug}`;
    const legacyRecapPicksStorageKey = data?.channel?.id
      ? `dayline:recapPicks:${String(data.channel.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`
      : "";
    const recapPicks = new Map();
    const parseRecapPicksArray = raw => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(e => e && typeof e.id === "string" && e.id.trim()) : [];
      } catch {
        return [];
      }
    };
    const saveRecapPicks = () => {
      try { localStorage.setItem(recapPicksStorageKey, JSON.stringify([...recapPicks.values()].slice(0, 60))); } catch {}
    };
    const loadRecapPicks = () => {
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
        if (!recapPicks.has(pid)) recapPicks.set(pid, { id: pid, kind: pid.startsWith("yt:") ? "edit" : "broadcast", label: pid, at: Date.now() });
      }
    };
    loadRecapPicks();
    window.addEventListener("storage", ev => {
      if (ev.key === recapPicksStorageKey || (legacyRecapPicksStorageKey && ev.key === legacyRecapPicksStorageKey)) {
        loadRecapPicks();
        renderRecapPicksTray();
        document.querySelectorAll("[data-pick-id]").forEach(btn => syncPickBtnUi(btn, recapPicks.has(btn.dataset.pickId)));
        if (picksOnlyFilter) renderList();
      }
    });
    const extractYoutubeVideoId = value => {
      const s = String(value || "").trim();
      if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
      const m = s.match(/(?:youtube\.com\/(?:watch\?.*?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
      return m ? m[1] : null;
    };
    const setBtnIconLabel = (btn, iconName, label, iconCls = "tiny") => {
      btn.replaceChildren();
      if (iconName) btn.append(icon(iconName, iconCls));
      if (label) btn.append(el("span", "", label));
    };
    const createInlineYoutubePreviewControl = (videoIdOrUrl, startSec = 0, mountContainer = null, triggerCls = "spotlight-btn inline-yt-trigger") => {
      const vid = extractYoutubeVideoId(videoIdOrUrl);
      if (!vid || !mountContainer) return null;
      let activeWrap = null;
      const btn = button(triggerCls, null, () => {
        if (activeWrap && activeWrap.isConnected) {
          activeWrap.remove();
          activeWrap = null;
          setBtnIconLabel(btn, "play", "미리보기", "tiny");
          btn.setAttribute("aria-pressed", "false");
          return;
        }
        mountContainer.querySelectorAll(".inline-yt-player-wrap").forEach(n => n.remove());
        const wrap = el("div", "inline-yt-player-wrap");
        const bar = el("div", "inline-yt-player-bar");
        bar.append(el("span", "inline-yt-player-note", "YouTube 미리보기 (재생 제한 시 새 탭 열기 ↗ 이용)"));
        const closeBtn = button("inline-yt-player-close", "플레이어 닫기 ×", () => {
          wrap.remove();
          activeWrap = null;
          setBtnIconLabel(btn, "play", "미리보기", "tiny");
          btn.setAttribute("aria-pressed", "false");
        });
        bar.append(closeBtn);
        const iframe = document.createElement("iframe");
        iframe.className = "inline-yt-player-frame";
        const s = Number.isFinite(startSec) && startSec > 0 ? Math.floor(startSec) : 0;
        iframe.src = `https://www.youtube-nocookie.com/embed/${vid}?autoplay=1&rel=0${s ? `&start=${s}` : ""}`;
        iframe.title = "YouTube 인라인 미리보기 플레이어";
        iframe.loading = "eager";
        iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
        iframe.allowFullscreen = true;
        iframe.referrerPolicy = "strict-origin-when-cross-origin";
        wrap.append(bar, iframe);
        mountContainer.append(wrap);
        activeWrap = wrap;
        setBtnIconLabel(btn, "close", "미리보기 닫기", "tiny");
        btn.setAttribute("aria-pressed", "true");
      });
      setBtnIconLabel(btn, "play", "미리보기", "tiny");
      btn.setAttribute("aria-pressed", "false");
      return btn;
    };
    const AWARD_TAG_PRESETS = ["레전드", "최고의 합방", "올해의 게임", "웃음벨"];
    const resolvePickThumb = entry => {
      if (entry?.thumbUrl) return entry.thumbUrl;
      if (entry?.videoId) return `https://i.ytimg.com/vi/${entry.videoId}/mqdefault.jpg`;
      if (entry?.broadcastId && model.broadcastMap.has(entry.broadcastId)) {
        const b = model.broadcastMap.get(entry.broadcastId);
        return preferredBroadcastThumbUrl(b) || b?.vodThumbnail?.url || b?.thumbnail?.url || "";
      }
      return "";
    };
    const resolvePickTitle = entry => {
      if (!entry) return "";
      if (entry.kind === "edit") {
        if (entry.label && entry.label !== entry.id) return entry.label;
        const found = collectedEdits().find(x => x.videoId === entry.videoId) || collectedShorts().find(x => x.videoId === entry.videoId);
        return found?.title ? stripChannelPrefix(found.title) : entry.label;
      }
      if (entry.broadcastId && model.broadcastMap.has(entry.broadcastId)) {
        return stripChannelPrefix(viewerCopy(model.broadcastMap.get(entry.broadcastId)).title);
      }
      return entry.label || entry.id;
    };
    const buildRecapPicksExportText = () => {
      const chName = data.channel?.name || model.channelPack?.streamer?.name || "DAYLINE";
      const sorted = [...recapPicks.values()].sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")));
      const lines = [`[${chName} 올해의 결산 픽 (${sorted.length}선)]`];
      sorted.forEach((entry, idx) => {
        const dateStr = entry.date ? entry.date.replaceAll("-", ".") : (entry.kind === "edit" ? "편집본" : "방송");
        const tagStr = entry.awardTag ? `[${entry.awardTag}] ` : "";
        const titleStr = resolvePickTitle(entry);
        const u = new URL(location.href);
        u.search = "";
        if (entry.broadcastId) u.searchParams.set("broadcast", entry.broadcastId);
        if (entry.videoId) u.searchParams.set("video", entry.videoId);
        if (isViewerPreviewQuery) u.searchParams.set("viewer", "1");
        lines.push(`${idx + 1}. (${dateStr}) ${tagStr}${titleStr}`);
        lines.push(`   ${u.href}`);
      });
      return lines.join("\n");
    };
    const makePickMeta = (id, kind, label, broadcastId = "", videoId = "") => {
      const bObj = broadcastId && model.broadcastMap.has(broadcastId) ? model.broadcastMap.get(broadcastId) : null;
      const eObj = videoId ? (collectedEdits().find(x => x.videoId === videoId) || collectedShorts().find(x => x.videoId === videoId)) : null;
      const date = bObj?.broadcastDate || eObj?.publishedDate || "";
      const thumbUrl = videoId
        ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`
        : (bObj ? (preferredBroadcastThumbUrl(bObj) || bObj?.vodThumbnail?.url || bObj?.thumbnail?.url || "") : "");
      const views = kind === "edit"
        ? (Number(eObj?.metrics?.views?.value) || 0)
        : (bObj ? (pureReplayViews(bObj) || 0) : 0);
      return { id, kind, label: String(label || id).slice(0, 80), broadcastId, videoId, date, views, thumbUrl, awardTag: "", at: Date.now() };
    };
    const openRecapAwardsDialog = () => {
      let dlg = $("recap-awards-dialog");
      if (!dlg) {
        dlg = document.createElement("dialog");
        dlg.id = "recap-awards-dialog";
        dlg.className = "recap-awards-dialog";
        dlg.setAttribute("aria-labelledby", "recap-awards-title");
        dlg.addEventListener("click", ev => { if (ev.target === dlg) { try { dlg.close(); } catch { dlg.removeAttribute("open"); } } });
        document.body.append(dlg);
      }
      dlg.replaceChildren();
      const head = el("div", "recap-awards-head");
      const hCopy = el("div", "recap-awards-head-copy");
      const h2 = el("h2", "", `🏆 올해의 결산 픽 보드 (${recapPicks.size}개)`);
      h2.id = "recap-awards-title";
      hCopy.append(h2, el("p", "recap-awards-sub", "1월 → 12월 순서로 담은 명장면입니다. 부문 태그를 달아 텍스트나 링크로 공유할 수 있습니다."));
      const hActs = el("div", "recap-awards-head-actions");
      const note = el("span", "recap-picks-note");
      const flashNote = msg => { note.textContent = msg; setTimeout(() => { if (note.textContent === msg) note.textContent = ""; }, 2200); };
      const copyTextBtn = button("spotlight-btn is-award-btn", "📋 결산 목록 복사", async () => {
        try { await navigator.clipboard.writeText(buildRecapPicksExportText()); flashNote("목록 복사됨!"); }
        catch { flashNote("복사 실패"); }
      });
      const shareBtn = button("spotlight-btn", "공유 링크 복사", async () => {
        const u = new URL(location.href);
        if (recapPicks.size) u.searchParams.set("picks", [...recapPicks.keys()].join(","));
        else u.searchParams.delete("picks");
        if (isViewerPreviewQuery) u.searchParams.set("viewer", "1");
        try { await navigator.clipboard.writeText(u.href); flashNote("링크 복사됨!"); }
        catch { flashNote("복사 실패"); }
      });
      const closeBtn = button("spotlight-btn is-close", "닫기 ×", () => { try { dlg.close(); } catch { dlg.removeAttribute("open"); } });
      hActs.append(note, copyTextBtn, shareBtn, closeBtn);
      head.append(hCopy, hActs);
      dlg.append(head);
      const body = el("div", "recap-awards-body");
      const sorted = [...recapPicks.values()].sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")));
      if (!sorted.length) {
        body.append(el("p", "recap-awards-empty", "아직 담은 결산 픽이 없습니다. 카드나 미리보기에서 ‘☆ 결산 픽’을 눌러 담아 보세요."));
      } else {
        const grid = el("div", "recap-awards-grid");
        for (const entry of sorted) {
          const card = el("article", "recap-awards-card");
          const tUrl = resolvePickThumb(entry);
          if (tUrl) {
            const img = el("img", "recap-awards-thumb");
            img.src = tUrl; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
            card.append(img);
          }
          const meta = el("div", "recap-awards-meta");
          meta.append(
            el("span", "", entry.date ? entry.date.replaceAll("-", ".") : (entry.kind === "edit" ? "YouTube 편집본" : "방송 기록")),
            el("span", "", entry.views > 0 ? formatViews(entry.views) : (entry.kind === "edit" ? "편집본" : "방송"))
          );
          card.append(meta, el("h3", "recap-awards-title", resolvePickTitle(entry)));
          const tagRow = el("div", "recap-award-tag-row");
          for (const preset of AWARD_TAG_PRESETS) {
            const isSel = entry.awardTag === preset;
            const chipBtn = button("recap-award-tag-chip", preset, () => {
              entry.awardTag = entry.awardTag === preset ? "" : preset;
              recapPicks.set(entry.id, entry);
              saveRecapPicks();
              openRecapAwardsDialog();
            });
            chipBtn.setAttribute("aria-pressed", String(isSel));
            tagRow.append(chipBtn);
          }
          const tagInput = document.createElement("input");
          tagInput.type = "text";
          tagInput.maxLength = 24;
          tagInput.className = "recap-award-tag-input";
          tagInput.placeholder = "부문·한줄 메모 (선택)";
          tagInput.value = entry.awardTag || "";
          tagInput.setAttribute("aria-label", `${resolvePickTitle(entry)} 부문 태그`);
          tagInput.addEventListener("change", () => {
            entry.awardTag = tagInput.value.trim().slice(0, 24);
            recapPicks.set(entry.id, entry);
            saveRecapPicks();
            tagRow.querySelectorAll(".recap-award-tag-chip").forEach(b => b.setAttribute("aria-pressed", String(b.textContent === entry.awardTag)));
          });
          card.append(tagRow, tagInput);
          const acts = el("div", "recap-awards-actions");
          acts.append(button("spotlight-btn is-award-btn", "바로 보기", () => { try { dlg.close(); } catch { dlg.removeAttribute("open"); } jumpToPick(entry); }));
          acts.append(button("spotlight-btn", "제거", () => { toggleRecapPick(entry); if (recapPicks.size) openRecapAwardsDialog(); else try { dlg.close(); } catch {} }));
          card.append(acts);
          grid.append(card);
        }
        body.append(grid);
      }
      dlg.append(body);
      if (typeof dlg.showModal === "function" && !dlg.open) { try { dlg.showModal(); } catch { dlg.setAttribute("open", ""); } }
      else dlg.setAttribute("open", "");
    };
    const syncPickBtnUi = (btn, picked) => {
      btn.setAttribute("aria-pressed", String(picked));
      if (btn.classList.contains("qd-pick-btn")) {
        btn.replaceChildren(icon("bookmark", "tiny"));
        btn.title = picked ? "결산 픽 해제" : "결산 픽 담기";
      } else {
        setBtnIconLabel(btn, "bookmark", picked ? "픽 담김" : "결산 픽", "tiny");
      }
    };
    const toggleRecapPick = (meta) => {
      if (!meta?.id) return;
      if (recapPicks.has(meta.id)) recapPicks.delete(meta.id);
      else recapPicks.set(meta.id, meta);
      if (recapPicks.size === 0) picksOnlyFilter = false;
      saveRecapPicks();
      renderRecapPicksTray();
      document.querySelectorAll(`[data-pick-id="${CSS.escape ? CSS.escape(meta.id) : meta.id}"]`).forEach(btn => {
        syncPickBtnUi(btn, recapPicks.has(meta.id));
      });
      if (picksOnlyFilter) renderList();
    };
    const createPickToggleBtn = (meta, cls = "pick-toggle-btn") => {
      const picked = recapPicks.has(meta.id);
      const btn = button(cls, null, (ev) => {
        ev?.stopPropagation?.();
        ev?.preventDefault?.();
        toggleRecapPick(meta);
      });
      btn.dataset.pickId = meta.id;
      syncPickBtnUi(btn, picked);
      btn.setAttribute("aria-label", `${meta.label} 결산 픽 ${picked ? "해제" : "담기"}`);
      return btn;
    };
    const findYoutubeCandidateById = (videoId) => {
      if (!videoId) return null;
      return collectedEdits().find(x => x.videoId === videoId)
        || collectedShorts().find(x => x.videoId === videoId)
        || model.catalog.flatMap(b => b.links?.edits || []).find(x => x?.videoId === videoId)
        || null;
    };
    const jumpToPick = (entry) => {
      if (!entry) return;
      spotlightDismissed = false;
      if (entry.kind === "edit" && entry.videoId) {
        const pickedEd = findYoutubeCandidateById(entry.videoId);
        if (pickedEd) {
          selectStandaloneEdit(pickedEd, $("recap-picks-tray"), true, { sourceZone: "map" });
          return;
        }
      }
      if (entry.broadcastId && model.broadcastMap.has(entry.broadcastId)) {
        const b = model.broadcastMap.get(entry.broadcastId);
        if (win?.domain && (b.time < state.viewStart || b.time >= state.viewEnd)) {
          state = { ...V.presetViewport(data, state, 12), monthScope: "" };
          update(false);
        }
        selectBroadcast(b.id, $("recap-picks-tray"), "", entry.videoId || "", true, entry.videoId || "", { sourceZone: "map" });
        return;
      }
      const ed = entry.videoId ? findYoutubeCandidateById(entry.videoId) : null;
      if (ed) { selectStandaloneEdit(ed, $("recap-picks-tray"), true, { sourceZone: "map" }); return; }
      if (entry.id && model.broadcastMap.has(entry.id)) {
        selectBroadcast(entry.id, $("recap-picks-tray"), "", "", true, "", { sourceZone: "map" });
      }
    };
    const triggerRandomMemory = () => {
      const hasActiveFilter = Boolean(state.monthScope || state.category || state.event || (state.search || "").trim() || state.videoKind);
      const scopedPool = [];
      if (hasActiveFilter && win) {
        if (state.videoKind !== "youtube_edit" && state.videoKind !== "youtube_short") {
          for (const b of (win.candidates || [])) {
            if (b?.id) scopedPool.push({ kind: "broadcast", id: b.id, item: b });
          }
        }
        if (state.videoKind !== "replay" && !unifiedReplayOnly) {
          const isShort = state.videoKind === "youtube_short";
          const scopedRes = isShort ? shortsForCurrentScope(collectedShorts()) : editsForCurrentScope(collectedEdits());
          for (const e of (scopedRes.scopedAll || []).filter(x => x?.videoId && !standaloneEdit(x) && !V.isUnplayableDeadVideo(x)).slice(0, 80)) {
            scopedPool.push({ kind: "edit", id: `yt:${e.videoId}`, item: e });
          }
        }
      }
      let pool = scopedPool;
      if (!pool.length) {
        for (const b of (model.catalog || [])) {
          if (b?.id && (b.isKey || (b.links?.edits || []).some(e => !standaloneEdit(e)) || pureReplayViews(b) > 0)) {
            pool.push({ kind: "broadcast", id: b.id, item: b });
          }
        }
        const topEdits = collectedEdits().filter(e => e?.videoId && !standaloneEdit(e) && !V.isUnplayableDeadVideo(e)).slice(0, 60);
        for (const e of topEdits) {
          pool.push({ kind: "edit", id: `yt:${e.videoId}`, item: e });
        }
      }
      if (!pool.length) return;
      let choices = pool.filter(x => !visitedRandomIds.has(x.id));
      if (!choices.length) { visitedRandomIds.clear(); choices = pool; }
      const pick = choices[Math.floor(Math.random() * choices.length)];
      visitedRandomIds.add(pick.id);
      spotlightDismissed = false;
      if (pick.kind === "broadcast") {
        const b = pick.item;
        if (!hasActiveFilter && (b.time < state.viewStart || b.time >= state.viewEnd)) {
          state = { ...V.presetViewport(data, state, 12), monthScope: "" };
          update(false);
        }
        selectBroadcast(b.id, $("recap-month-bar"), "", "", true, "", { sourceZone: "map" });
      } else {
        selectStandaloneEdit(pick.item, $("recap-month-bar"), true, { sourceZone: "map" });
      }
      $("atlas-spotlight")?.scrollIntoView({ behavior: "smooth", block: "center" });
    };
    const stepRecapMonth = (delta) => {
      if (!win?.domain) return;
      const months = [];
      let cursor = D.monthStart(win.domain.start);
      while (cursor < win.domain.endExclusive && months.length < 16) {
        const d = new Date(cursor);
        months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
        d.setUTCMonth(d.getUTCMonth() + 1);
        cursor = d.getTime();
      }
      if (!months.length) return;
      const idx = state.monthScope ? months.indexOf(state.monthScope) : -1;
      let nextIdx = idx < 0 ? (delta > 0 ? 0 : months.length - 1) : idx + delta;
      nextIdx = Math.max(0, Math.min(months.length - 1, nextIdx));
      setMonth(months[nextIdx]);
    };
    function renderRecapPicksTray() {
      const tray = $("recap-picks-tray");
      if (!tray) return;
      if (recapPicks.size === 0 && !picksOnlyFilter) { tray.hidden = true; tray.replaceChildren(); return; }
      tray.hidden = false;
      tray.replaceChildren();
      const head = el("div", "recap-picks-head", `⭐ 올해의 결산 픽 ${recapPicks.size}개`);
      const list = el("div", "recap-picks-list");
      for (const entry of recapPicks.values()) {
        const chip = el("span", "recap-pick-chip");
        const resolvedLabel = entry.kind === "edit"
          ? (entry.label && entry.label !== entry.id ? entry.label : (findYoutubeCandidateById(entry.videoId)?.title ? stripChannelPrefix(findYoutubeCandidateById(entry.videoId).title) : entry.label))
          : ((entry.broadcastId && model.broadcastMap.has(entry.broadcastId))
            ? stripChannelPrefix(viewerCopy(model.broadcastMap.get(entry.broadcastId)).title)
            : entry.label);
        const jBtn = button("recap-pick-jump", resolvedLabel, () => jumpToPick(entry));
        jBtn.title = resolvedLabel;
        const rBtn = button("recap-pick-remove", "×", () => toggleRecapPick(entry));
        rBtn.setAttribute("aria-label", `${resolvedLabel} 픽 제거`);
        chip.append(jBtn, rBtn);
        list.append(chip);
      }
      const actions = el("div", "recap-picks-actions");
      const boardBtn = button("spotlight-btn is-award-btn", "🏆 결산 픽 보드", () => openRecapAwardsDialog());
      actions.append(boardBtn);
      const filterBtn = button("spotlight-btn", picksOnlyFilter ? "전체 영상 보기" : "픽만 모아보기", () => {
        picksOnlyFilter = !picksOnlyFilter;
        renderRecapPicksTray();
        renderActivityContext();
        renderList();
        $("broadcast-browse")?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      filterBtn.setAttribute("aria-pressed", String(picksOnlyFilter));
      const note = el("span", "recap-picks-note");
      const copyBtn = button("spotlight-btn", "공유 링크 복사", async () => {
        const u = new URL(location.href);
        if (recapPicks.size) u.searchParams.set("picks", [...recapPicks.keys()].join(","));
        else u.searchParams.delete("picks");
        try { await navigator.clipboard.writeText(u.href); note.textContent = "복사됨!"; }
        catch { note.textContent = "주소창에서 복사해 주세요"; }
        setTimeout(() => { note.textContent = ""; }, 2200);
      });
      const clearBtn = button("spotlight-btn", "비우기", () => {
        recapPicks.clear(); picksOnlyFilter = false; saveRecapPicks(); renderRecapPicksTray();
        renderActivityContext();
        document.querySelectorAll("[data-pick-id]").forEach(btn => syncPickBtnUi(btn, false));
        renderList();
      });
      actions.append(filterBtn, copyBtn, clearBtn, note);
      tray.append(head, list, actions);
    }
    function isEligibleReplay(r, b) {
      return Boolean(r && (!V.isDedicatedReplayThumbEligible || V.isDedicatedReplayThumbEligible(r, b)));
    }
    function broadcastReplayAssets(b) {
      const chzzkVods = [b?.links?.vod, ...(b?.links?.additionalVods || [])].filter(v => v && isAccessibleChzzkVod(v));
      const ytReplays = (b?.links?.youtubeReplays || []).filter(r => r && r.playbackStatus !== "restricted" && isEligibleReplay(r, b) && D.externalUrl(r.url));
      return { chzzkVods, ytReplays, hasReplay: chzzkVods.length > 0 || ytReplays.length > 0 };
    }
    function recapEventKindInfo(ev) {
      const id = String(ev?.id || "");
      const tax = model.channelPack?.taxonomy || {};
      const inList = arr => Array.isArray(arr) && arr.includes(id);
      if (inList(tax.watchpartyActivityIds)) return { label: "같이보기", cls: "is-watchparty" };
      if (inList(tax.timelineTournamentEventIds) || ev?.kind === "대회" || ev?.type === "tournament") return { label: "대회", cls: "is-tournament" };
      if (inList(tax.timelineServerEventIds) || ev?.kind === "서버" || ev?.type === "server") return { label: "서버", cls: "is-server" };
      if (inList(tax.timelineCollabEventIds) || inList(tax.canonicalCollabIds) || ev?.kind === "합방" || ev?.type === "collab") return { label: "합방", cls: "is-collab" };
      if (inList(tax.timelineStoryEventIds) || /^story-/.test(id) || ev?.type === "story" || ev?.activityType === "story" || ev?.kind === "스토리" || Boolean(ev?.isStory)) return { label: "스토리", cls: "is-story" };
      if (/^arc-/.test(id)) return { label: "시즌", cls: "is-series" };
      const rawKind = String(ev?.kind || "").trim();
      return { label: rawKind && rawKind !== "이벤트" ? rawKind : "활동", cls: "is-event" };
    }
    function makeSvgMeterBar(segments, maxTotal, clsName, heightPx = 6) {
      const NS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(NS, "svg");
      svg.setAttribute("class", clsName);
      svg.setAttribute("viewBox", `0 0 100 ${heightPx}`);
      svg.setAttribute("preserveAspectRatio", "none");
      svg.setAttribute("aria-hidden", "true");
      const bg = document.createElementNS(NS, "rect");
      bg.setAttribute("class", "recap-meter-track");
      bg.setAttribute("x", "0");
      bg.setAttribute("y", "0");
      bg.setAttribute("width", "100");
      bg.setAttribute("height", String(heightPx));
      bg.setAttribute("rx", String(heightPx / 2));
      svg.append(bg);
      const denom = Math.max(1, maxTotal);
      let cursor = 0;
      for (const seg of segments) {
        const val = Math.max(0, Number(seg.value) || 0);
        if (!val) continue;
        const w = Math.max(val > 0 ? 2 : 0, Math.min(100 - cursor, (val / denom) * 100));
        if (w <= 0) continue;
        const rect = document.createElementNS(NS, "rect");
        rect.setAttribute("class", seg.cls);
        rect.setAttribute("x", cursor.toFixed(2));
        rect.setAttribute("y", "0");
        rect.setAttribute("width", w.toFixed(2));
        rect.setAttribute("height", String(heightPx));
        rect.setAttribute("rx", String(heightPx / 2));
        svg.append(rect);
        cursor += w;
      }
      return svg;
    }
    function renderRecapStageBanner(curWin) {
      const box = $("recap-stage-banner");
      const toggleBtn = $("recap-summary-toggle");
      if (!box || !curWin) return;
      if (toggleBtn) toggleBtn.setAttribute("aria-expanded", String(recapSummaryOpen));
      if (!recapSummaryOpen) { box.hidden = true; return; }
      const bcasts = model.catalog || [];
      const startD = model.domain.startDate;
      const endD = model.domain.endDate;
      const allEdits = collectedEdits().filter(e => !V.isUnplayableDeadVideo(e) && (!e.publishedDate || (e.publishedDate >= startD && e.publishedDate <= endD)));
      const allShorts = collectedShorts().filter(s => !V.isUnplayableDeadVideo(s) && (!s.publishedDate || (s.publishedDate >= startD && s.publishedDate <= endD)));
      if (!bcasts.length && !allEdits.length) { box.hidden = true; return; }
      box.hidden = false;
      box.replaceChildren();

      const replayBcasts = [];
      const uniqueChzzkVods = new Set();
      const uniqueYtReplays = new Set();
      let totalReplayViews = 0;
      const countedReplayViewKeys = new Set();
      const daySet = new Set();
      const gameStats = new Map();

      for (const b of bcasts) {
        if (b.broadcastDate) daySet.add(b.broadcastDate);
        const assets = broadcastReplayAssets(b);
        if (assets.hasReplay) replayBcasts.push(b);
        for (const v of assets.chzzkVods) uniqueChzzkVods.add(v.videoId || v.url);
        for (const r of assets.ytReplays) {
          const rk = r.videoId || r.url;
          uniqueYtReplays.add(rk);
          if (!countedReplayViewKeys.has(rk)) {
            countedReplayViewKeys.add(rk);
            totalReplayViews += Number(r.metrics?.views?.value) || 0;
          }
        }
        const vodV = Number(b.metrics?.vodViews?.value ?? b.metrics?.chzzkVodViews?.value) || 0;
        if (vodV > 0) totalReplayViews += vodV;

        const seenCat = new Set();
        for (const rawC of (b.categories || [])) {
          if (V.isPlayableGameCategory ? !V.isPlayableGameCategory(rawC, model.channelPack) : ["소통", "저챗", "Just Chatting", "talk", "미분류", "종합 게임"].includes(V.categoryLabel(rawC))) continue;
          const lbl = V.categoryLabel(rawC);
          if (!lbl || seenCat.has(lbl)) continue;
          seenCat.add(lbl);
          const prev = gameStats.get(lbl) || { raw: rawC, playVodCount: 0, watchpartyVodCount: 0, editCount: 0 };
          const isPlay = V.isCategoryPlayInBroadcast ? V.isCategoryPlayInBroadcast(b, rawC, model.channelPack, model.eventMap) : !(V.resolveWatchpartyFlag ? V.resolveWatchpartyFlag(b, model.channelPack, model.eventMap) : false);
          if (isPlay) prev.playVodCount += 1;
          else prev.watchpartyVodCount += 1;
          gameStats.set(lbl, prev);
        }
      }
      for (const cat of model.categories) {
        if (V.isPlayableGameCategory && !V.isPlayableGameCategory(cat, model.channelPack)) continue;
        const lbl = V.categoryLabel(cat);
        if (!lbl) continue;
        const editCount = allEdits.filter(e => V.editMatchesCategory(e, model, cat)).length;
        if (!editCount && !gameStats.has(lbl)) continue;
        const prev = gameStats.get(lbl) || { raw: cat, playVodCount: 0, watchpartyVodCount: 0, editCount: 0 };
        prev.editCount = editCount;
        gameStats.set(lbl, prev);
      }
      for (const r of (data.replayCandidates || [])) {
        const rd = r?.broadcastDate || r?.publishedDate || "";
        if (rd && (rd < startD || rd > endD)) continue;
        if (r?.playbackStatus === "restricted") continue;
        const rk = r?.videoId || r?.url;
        if (!rk || uniqueYtReplays.has(rk)) continue;
        uniqueYtReplays.add(rk);
        if (!countedReplayViewKeys.has(rk)) {
          countedReplayViewKeys.add(rk);
          totalReplayViews += Number(r.metrics?.views?.value) || 0;
        }
      }

      const rankedActivities = V.rankActivitiesByPopularity(
        model.events.filter(ev => !ev.isSuppressedMicroCollab),
        model,
        allEdits
      );
      const activeEvents = rankedActivities
        .filter(item => item.totalCount > 0)
        .map(item => {
          const info = recapEventKindInfo(item.ev);
          return {
            ev: item.ev,
            id: item.ev.id,
            title: cleanServerText(String(item.ev.title || item.ev.name || item.ev.id).split(" · ")[0]),
            kindLabel: info.label,
            kindCls: info.cls,
            bCount: item.bCount,
            eCount: item.eCount,
            count: item.totalCount
          };
        });
      const eventHits = new Map(activeEvents.map(item => [item.id, item]));

      const playableGames = [...gameStats.entries()]
        .filter(([, st]) => (st.playVodCount + st.editCount) > 0)
        .sort((a, c) =>
          ((c[1].playVodCount + c[1].editCount) - (a[1].playVodCount + a[1].editCount))
          || ((c[1].playVodCount + c[1].watchpartyVodCount + c[1].editCount) - (a[1].playVodCount + a[1].watchpartyVodCount + a[1].editCount))
          || a[0].localeCompare(c[0], "ko")
        );
      const noReplayCount = Math.max(0, bcasts.length - replayBcasts.length);
      const broadcastEdits = allEdits.filter(e => !standaloneEdit(e));
      const standaloneEdits = allEdits.filter(standaloneEdit);
      const broadcastShorts = allShorts.filter(s => !standaloneEdit(s));
      const standaloneShorts = allShorts.filter(standaloneEdit);
      const standaloneTotal = standaloneEdits.length + standaloneShorts.length;
      const linkedEditsCount = broadcastEdits.filter(e => Boolean(e.broadcastId) || (Array.isArray(e.relatedBroadcasts) && e.relatedBroadcasts.length > 0)).length;
      const linkedShortsCount = broadcastShorts.filter(s => Boolean(s.broadcastId) || (Array.isArray(s.relatedBroadcasts) && s.relatedBroadcasts.length > 0)).length;
      const linkedTotalCount = linkedEditsCount + linkedShortsCount;
      const matchDenomCount = broadcastEdits.length + broadcastShorts.length;
      const broadcastEditViews = broadcastEdits.reduce((acc, e) => acc + (Number(e.metrics?.views?.value) || 0), 0);
      const broadcastShortViews = broadcastShorts.reduce((acc, s) => acc + (Number(s.metrics?.views?.value) || 0), 0);
      const standaloneViews = [...standaloneEdits, ...standaloneShorts].reduce((acc, x) => acc + (Number(x.metrics?.views?.value) || 0), 0);
      const totalYoutubeViews = broadcastEditViews + broadcastShortViews;
      const combinedViews = totalYoutubeViews + totalReplayViews;
      const isShortsOnlyChannel = broadcastEdits.length === 0 && broadcastShorts.length > 0;
      const topGames = playableGames.slice(0, 6);
      const longestReplay = replayBcasts.reduce((best, b) => {
        if (b.durationKnown === false || !(Number(b.durationSeconds) > 0)) return best;
        return (!best || Number(b.durationSeconds) > Number(best.durationSeconds)) ? b : best;
      }, null);
      const peakBcast = bcasts.reduce((best, b) => {
        const pk = Number(b.metrics?.peakViewers?.value) || 0;
        if (pk <= 0) return best;
        return (!best || pk > (Number(best.metrics?.peakViewers?.value) || 0)) ? b : best;
      }, null);

      const head = el("div", "recap-stage-head");
      const titleWrap = el("div", "recap-stage-title-group");
      const periodLbl = `${startD.replaceAll("-", ".")} – ${endD.replaceAll("-", ".")}`;
      titleWrap.append(
        el("h2", "recap-stage-title", `🎬 ${data.channel?.name || model.channelPack?.streamer?.name || "DAYLINE"} 연말결산 한눈에 보기`),
        el("span", "recap-stage-sub", `${periodLbl} · 보관된 영상·기록 기준`)
      );
      const headActs = el("div", "recap-stage-head-actions");
      headActs.append(
        button("spotlight-btn", "🎲 랜덤 추억", () => triggerRandomMemory()),
        button("spotlight-btn", "접기 ▴", () => { recapSummaryOpen = false; renderRecapStageBanner(win); })
      );
      head.append(titleWrap, headActs);

      const kpiGrid = el("div", "recap-kpi-grid");
      const mkKpi = (tag, label, val, detail, onClick, iconName = "") => {
        const card = el(tag, "recap-kpi-card");
        if (tag === "button") { card.type = "button"; card.addEventListener("click", onClick); }
        const lblRow = el("span", "recap-kpi-label");
        if (iconName) lblRow.append(icon(iconName, "tiny platform-icon"));
        lblRow.append(document.createTextNode(label));
        card.append(lblRow, el("strong", "recap-kpi-value", val), el("span", "recap-kpi-detail", detail));
        return card;
      };
      const replayDetail = [
        uniqueChzzkVods.size > 0 ? `치지직 VOD ${nf.format(uniqueChzzkVods.size)}개` : "",
        uniqueYtReplays.size > 0 ? `풀영상 ${nf.format(uniqueYtReplays.size)}편` : "",
        noReplayCount > 0 ? `미보관 기록 ${nf.format(noReplayCount)}건 별도` : ""
      ].filter(Boolean).join(" · ") || "보관된 다시보기 기준";
      const eventKindSummary = [...activeEvents.reduce((m, it) => m.set(it.kindLabel, (m.get(it.kindLabel) || 0) + 1), new Map()).entries()]
        .slice(0, 4).map(([k, n]) => `${k} ${n}`).join(" · ");

      kpiGrid.append(
        replayBcasts.length > 0
          ? mkKpi("button", "보관된 다시보기", `${nf.format(replayBcasts.length)}편`, replayDetail, () => { cancelGestures(); applyVideoVersionMode("replay"); $("broadcast-browse")?.scrollIntoView({ behavior: "smooth", block: "start" }); }, "chzzk")
          : mkKpi("div", "확인된 방송 기록", `${nf.format(bcasts.length)}건`, "보관된 다시보기 없음", null, "chzzk"),
        isShortsOnlyChannel
          ? mkKpi("button", "유튜브 쇼츠", `${nf.format(broadcastShorts.length)}편`,
              `원방송 연결 ${nf.format(linkedShortsCount)}/${nf.format(broadcastShorts.length)}편${standaloneTotal > 0 ? ` · 단독 ${nf.format(standaloneTotal)}편 별도` : ` · 활동일 ${nf.format(daySet.size)}일`}`,
              () => { cancelGestures(); applyVideoVersionMode("shorts"); $("broadcast-browse")?.scrollIntoView({ behavior: "smooth", block: "start" }); }, "youtube")
          : mkKpi("button", "유튜브 하이라이트", `${nf.format(broadcastEdits.length)}편`,
              matchDenomCount === 0
                ? (standaloneTotal > 0 ? `단독 영상 ${nf.format(standaloneTotal)}편 별도` : `활동일 ${nf.format(daySet.size)}일`)
                : (broadcastShorts.length > 0
                    ? `쇼츠 ${nf.format(broadcastShorts.length)}편 · 원방송 연결 ${nf.format(linkedTotalCount)}/${nf.format(matchDenomCount)}편${standaloneTotal > 0 ? ` · 단독 ${nf.format(standaloneTotal)}편 별도` : ""}`
                    : `원방송 연결 ${nf.format(linkedEditsCount)}/${nf.format(broadcastEdits.length)}편${standaloneTotal > 0 ? ` · 단독 ${nf.format(standaloneTotal)}편 별도` : ` · 활동일 ${nf.format(daySet.size)}일`}`),
              () => { cancelGestures(); applyVideoVersionMode("youtube"); $("broadcast-browse")?.scrollIntoView({ behavior: "smooth", block: "start" }); }, "youtube"),
        mkKpi("button", "누적 영상 조회수", combinedViews > 0 ? `${compactNf.format(combinedViews)}회` : `${nf.format(daySet.size)}일 기록`,
          combinedViews > 0 ? `유튜브 ${compactNf.format(totalYoutubeViews)} · 다시보기 ${compactNf.format(totalReplayViews)}${standaloneViews > 0 ? ` · 단독 ${compactNf.format(standaloneViews)} 별도` : ""}` : "조회수 수집 기록 없음",
          () => { cancelGestures(); state.sort = "recommended"; update(true); $("broadcast-browse")?.scrollIntoView({ behavior: "smooth", block: "start" }); }),
        mkKpi("button", "대형 활동 · 시리즈", `${nf.format(activeEvents.length)}개`,
          eventKindSummary || "등록된 활동 시리즈 없음",
          () => { $("topic-collections")?.scrollIntoView({ behavior: "smooth", block: "center" }); }),
        mkKpi("button", "확인된 게임", `${nf.format(playableGames.length)}종`,
          topGames[0] ? `1위 ${topGames[0][0]} (VOD ${topGames[0][1].playVodCount} · YT ${topGames[0][1].editCount})` : "방제·구간·유튜브 기준",
          () => { if (topGames[0]) selectCategoryFilter(topGames[0][1].raw, { toggle: true }); }),
        peakBcast
          ? mkKpi("button", "최고 화제 동접", `${compactNf.format(Number(peakBcast.metrics.peakViewers.value))}명`,
              `${dateLabel(peakBcast.time)} · ${stripChannelPrefix(viewerCopy(peakBcast).title)}`,
              () => { spotlightDismissed = false; selectBroadcast(peakBcast.id, box, "", "", true, "", { sourceZone: "map" }); $("atlas-spotlight")?.scrollIntoView({ behavior: "smooth", block: "center" }); })
          : (longestReplay
              ? mkKpi("button", "최장 다시보기 VOD", compactSeconds(longestReplay.durationSeconds),
                  `${dateLabel(longestReplay.time)} · ${stripChannelPrefix(viewerCopy(longestReplay).title)}`,
                  () => { spotlightDismissed = false; selectBroadcast(longestReplay.id, box, "", "", true, "", { sourceZone: "map" }); $("atlas-spotlight")?.scrollIntoView({ behavior: "smooth", block: "center" }); })
              : mkKpi("div", "최장 다시보기 VOD", "확인 중", "보관된 VOD 길이 정보 없음"))
      );

      const monthBlock = el("div", "recap-stage-block recap-monthly-section");
      const monthHead = el("div", "recap-block-head");
      monthHead.append(
        el("span", "recap-stage-block-label", "월별 활동 리듬 & 대표 키워드"),
        el("span", "recap-block-legend", "민트=다시보기 · 레드=유튜브 · 클릭 시 해당 월 이동")
      );
      monthBlock.append(monthHead);
      const monthBuckets = new Map();
      if (model.domain && Number.isFinite(model.domain.start) && Number.isFinite(model.domain.endExclusive)) {
        let cursor = D.monthStart(model.domain.start);
        while (cursor < model.domain.endExclusive && monthBuckets.size < 14) {
          const dt = new Date(cursor);
          const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
          monthBuckets.set(ym, { ym, replayCount: 0, editCount: 0, eventCounts: new Map(), gameCounts: new Map() });
          dt.setUTCMonth(dt.getUTCMonth() + 1);
          cursor = dt.getTime();
        }
      }
      for (const mb of monthBuckets.values()) {
        if (V.monthSummaryCounts) {
          const mc = V.monthSummaryCounts(data, model, allEdits, mb.ym);
          mb.replayCount = mc.vodCount;
          mb.editCount = mc.editCount;
          for (const b of mc.rows) {
            for (const evId of (b.eventIds || [])) {
              const info = eventHits.get(evId);
              if (info) mb.eventCounts.set(info.title, (mb.eventCounts.get(info.title) || 0) + 1);
            }
            for (const rawC of (b.categories || [])) {
              if (V.isPlayableGameCategory ? !V.isPlayableGameCategory(rawC, model.channelPack) : ["소통", "저챗", "Just Chatting", "talk", "미분류"].includes(V.categoryLabel(rawC))) continue;
              const isPlay = V.isCategoryPlayInBroadcast ? V.isCategoryPlayInBroadcast(b, rawC, model.channelPack, model.eventMap) : true;
              if (!isPlay) continue;
              const lbl = V.categoryLabel(rawC);
              if (!lbl) continue;
              mb.gameCounts.set(lbl, (mb.gameCounts.get(lbl) || 0) + 1);
            }
          }
        }
      }
      if (!V.monthSummaryCounts) {
        for (const b of replayBcasts) {
          const ym = (b.broadcastDate || "").slice(0, 7);
          const mb = monthBuckets.get(ym);
          if (!mb) continue;
          mb.replayCount += 1;
        }
        for (const e of allEdits) {
          const ym = (e.publishedDate || "").slice(0, 7);
          const mb = monthBuckets.get(ym);
          if (mb) mb.editCount += 1;
        }
      }
      const monthArr = [...monthBuckets.values()];
      const maxMonthTotal = Math.max(1, ...monthArr.map(m => m.replayCount + m.editCount));
      const monthlySigs = V.resolveMonthlySignatureKeywords ? V.resolveMonthlySignatureKeywords(data, model, allEdits) : null;
      const monthBoard = el("div", "recap-monthly-board");
      for (const mb of monthArr) {
        const total = mb.replayCount + mb.editCount;
        const mm = Number(mb.ym.slice(5, 7));
        const topEv = [...mb.eventCounts.entries()].sort((a, c) => c[1] - a[1])[0]?.[0] || "";
        const topGame = [...mb.gameCounts.entries()].sort((a, c) => c[1] - a[1])[0]?.[0] || "";
        const sig = monthlySigs?.get(mb.ym) || topEv || topGame || (total > 0 ? "방송 기록" : "기록 없음");
        const tile = button("recap-month-tile" + (total === maxMonthTotal && total > 0 ? " is-peak" : ""), null, () => {
          setMonth(state.monthScope === mb.ym ? "" : mb.ym);
        });
        tile.setAttribute("aria-pressed", String(state.monthScope === mb.ym));
        tile.title = `${mb.ym} · 다시보기 ${mb.replayCount}편 · 유튜브 편집본 ${mb.editCount}편 · 대표: ${sig}`;
        const tTop = el("span", "recap-month-tile-top");
        tTop.append(el("strong", "", `${mm}월`), el("span", "recap-month-tile-total", total > 0 ? `${total}` : "-"));
        const meter = makeSvgMeterBar([
          { value: mb.replayCount, cls: "recap-meter-replay" },
          { value: mb.editCount, cls: "recap-meter-edit" }
        ], maxMonthTotal, "recap-month-meter", 6);
        tile.append(
          tTop,
          meter,
          el("span", "recap-month-tile-counts", `VOD ${mb.replayCount} · YT ${mb.editCount}`),
          el("span", "recap-month-tile-sig", sig)
        );
        monthBoard.append(tile);
      }
      monthBlock.append(monthBoard);

      const memoryGrid = el("div", "recap-memory-grid" + (activeEvents.length ? "" : " is-single"));
      const gameBlock = el("div", "recap-stage-block");
      const gameHead = el("div", "recap-block-head");
      gameHead.append(
        el("span", "recap-stage-block-label", "기록이 많은 주요 게임 Top 6"),
        el("span", "recap-block-legend", "방제·구간·유튜브 태그 확인 기준")
      );
      gameBlock.append(gameHead);
      const gameList = el("div", "recap-game-bars");
      const maxGameTotal = Math.max(1, ...topGames.map(([, st]) => st.playVodCount + st.editCount));
      topGames.forEach(([lbl, info], idx) => {
        const total = info.playVodCount + info.editCount;
        const wpSuffix = info.watchpartyVodCount > 0 ? `(+관전 ${info.watchpartyVodCount})` : "";
        const countLabel = (info.playVodCount > 0 && info.editCount > 0)
          ? `VOD ${info.playVodCount}${wpSuffix} · YT ${info.editCount}`
          : (info.playVodCount > 0 ? `VOD ${info.playVodCount}${wpSuffix}편` : `YT ${info.editCount}편`);
        const rowBtn = button("recap-game-row", null, () => {
          selectCategoryFilter(info.raw, { toggle: true });
        });
        rowBtn.setAttribute("aria-pressed", String(state.category === info.raw));
        rowBtn.title = `${lbl} · 직접 플레이 다시보기 ${info.playVodCount}편 · 유튜브 편집본 ${info.editCount}편` + (info.watchpartyVodCount > 0 ? ` (같이보기·관전 ${info.watchpartyVodCount}편 별도 · 클릭 시 전체 ${info.playVodCount + info.watchpartyVodCount + info.editCount}편에서 구분 가능)` : ` (합계 ${total}편)`);
        rowBtn.append(
          el("span", "recap-game-rank", `#${idx + 1}`),
          el("span", "recap-game-name", lbl),
          makeSvgMeterBar([
            { value: info.playVodCount, cls: "recap-meter-replay" },
            { value: info.editCount, cls: "recap-meter-edit" }
          ], maxGameTotal, "recap-game-bar", 6),
          el("span", "recap-game-chip-count", countLabel)
        );
        gameList.append(rowBtn);
      });
      if (!topGames.length) gameList.append(el("span", "recap-stage-sub", "분류된 게임 기록이 없습니다."));
      gameBlock.append(gameList);
      memoryGrid.append(gameBlock);

      if (activeEvents.length) {
        const evBlock = el("div", "recap-stage-block");
        const isServerStory = it => ["server", "story"].includes(it.ev.activityType) || it.ev.kind === "서버" || it.ev.kind === "스토리" || Boolean(it.ev.isStory) || it.kindCls === "is-server" || it.kindCls === "is-story";
        const isTournament = it => it.ev.activityType === "tournament" || it.kindCls === "is-tournament";
        const isCollabOrWatch = it => !isServerStory(it) && !isTournament(it);
        const corePrioritySort = (a, b) => {
          const scoreTier = it => it.ev.isDerivedCollab ? 3 : (isServerStory(it) ? 0 : (isTournament(it) ? 1 : 2));
          return (scoreTier(a) - scoreTier(b)) || (b.count - a.count) || a.title.localeCompare(b.title, "ko");
        };
        const orderedAllEvents = [...activeEvents].sort(corePrioritySort);
        const filteredEvents = recapEventKindFilter === "server_story"
          ? orderedAllEvents.filter(isServerStory)
          : (recapEventKindFilter === "tournament"
            ? orderedAllEvents.filter(isTournament)
            : (recapEventKindFilter === "collab_watch" ? orderedAllEvents.filter(isCollabOrWatch) : orderedAllEvents));

        const evHead = el("div", "recap-ev-head");
        evHead.append(el("span", "recap-stage-block-label", `올해의 주요 활동 · 시리즈 (${activeEvents.length}개)`));
        const evTabs = el("div", "recap-ev-tabs");
        evTabs.setAttribute("role", "group");
        evTabs.setAttribute("aria-label", "활동 종류 필터");
        const ssCount = orderedAllEvents.filter(isServerStory).length;
        const trCount = orderedAllEvents.filter(isTournament).length;
        const cwCount = orderedAllEvents.filter(isCollabOrWatch).length;
        for (const [kVal, kLabel] of [
          ["all", `전체 ${activeEvents.length}`],
          ...(ssCount ? [["server_story", `서버·스토리 ${ssCount}`]] : []),
          ...(trCount ? [["tournament", `대회 ${trCount}`]] : []),
          ...(cwCount ? [["collab_watch", `합방·활동 ${cwCount}`]] : [])
        ]) {
          const tb = button("recap-ev-tab" + (recapEventKindFilter === kVal ? " is-active" : ""), kLabel, () => {
            recapEventKindFilter = kVal;
            renderRecapStageBanner(win);
          });
          tb.setAttribute("aria-pressed", String(recapEventKindFilter === kVal));
          evTabs.append(tb);
        }
        evHead.append(evTabs);
        evBlock.append(evHead);

        const defaultLimit = 16;
        const shownEvents = (recapEventsExpanded || recapEventKindFilter !== "all")
          ? filteredEvents
          : filteredEvents.slice(0, defaultLimit);
        const evList = el("div", "recap-event-pills");
        for (const item of shownEvents) {
          const pill = button("recap-event-pill " + item.kindCls, null, () => setEvent(item.id));
          pill.setAttribute("aria-pressed", String(state.event === item.id));
          pill.title = `${item.title} · 다시보기 ${item.bCount}편 · 유튜브 ${item.eCount}편`;
          pill.append(
            el("span", "recap-event-kind", item.kindLabel),
            el("span", "recap-event-name", item.title),
            el("span", "recap-game-chip-count", `${item.count}편`)
          );
          evList.append(pill);
        }
        if (recapEventKindFilter === "all" && filteredEvents.length > defaultLimit) {
          const hiddenCount = filteredEvents.length - defaultLimit;
          const expandBtn = button(
            "recap-ev-expand-btn",
            recapEventsExpanded ? "접기 ▴" : `+${hiddenCount}개 더 보기 ▾`,
            () => {
              recapEventsExpanded = !recapEventsExpanded;
              renderRecapStageBanner(win);
            }
          );
          expandBtn.setAttribute("aria-expanded", String(recapEventsExpanded));
          evList.append(expandBtn);
        }
        evBlock.append(evList);
        memoryGrid.append(evBlock);
      }

      const topEdits = [...allEdits].filter(e => Number(e.metrics?.views?.value) > 0).sort((a, c) => (Number(c.metrics?.views?.value) || 0) - (Number(a.metrics?.views?.value) || 0)).slice(0, 3);
      const topReplays = [...replayBcasts].sort((a, c) => {
        const sa = (Number(a.metrics?.peakViewers?.value) || 0) * 1.2 + pureReplayViews(a) + (V.replayKeyWeight ? V.replayKeyWeight(a) : 0);
        const sc = (Number(c.metrics?.peakViewers?.value) || 0) * 1.2 + pureReplayViews(c) + (V.replayKeyWeight ? V.replayKeyWeight(c) : 0);
        return sc - sa;
      }).slice(0, 3);
      const podiumGrid = el("div", "recap-podium-grid" + ((topEdits.length && topReplays.length) ? "" : " is-single"));

      if (topEdits.length) {
        const ytBlock = el("div", "recap-podium-block is-yt");
        const ytLbl = el("span", "recap-stage-block-label recap-podium-label");
        ytLbl.append(icon("youtube", "tiny platform-icon"), document.createTextNode("YouTube 최고 조회 하이라이트 Top 3"));
        const ytGrid = el("div", "recap-top-highlights");
        topEdits.forEach((e, idx) => {
          const card = button("recap-hl-card", null, () => {
            spotlightDismissed = false;
            const pb = e.broadcastId ? model.broadcastMap.get(e.broadcastId) : null;
            if (pb) selectBroadcast(pb.id, card, "", e.videoId || "", true, e.videoId || "", { sourceZone: "map" });
            else selectStandaloneEdit(e, card, true, { sourceZone: "map" });
            $("atlas-spotlight")?.scrollIntoView({ behavior: "smooth", block: "center" });
          });
          const tw = el("div", "recap-hl-thumb");
          const thumbUrl = V.youtubeThumbUrl(e);
          if (thumbUrl) {
            const img = el("img"); img.src = V.compactThumbUrl ? V.compactThumbUrl(thumbUrl, "card") : thumbUrl; img.alt = ""; img.referrerPolicy = "no-referrer"; img.loading = "lazy";
            tw.append(img);
          }
          tw.append(el("span", "recap-hl-rank is-rank-" + (idx + 1), `#${idx + 1}`));
          if (Number(e.durationSeconds) > 0) tw.append(el("span", "recap-hl-dur", compactSeconds(e.durationSeconds)));
          const likesTxt = Number(e.metrics?.likes?.value) > 0 ? `좋아요 ${compactNf.format(Number(e.metrics.likes.value))}` : "";
          const metaStr = [(e.publishedDate || "").slice(5).replace("-", "."), formatViews(Number(e.metrics?.views?.value) || 0), likesTxt].filter(Boolean).join(" · ");
          card.append(tw, el("span", "recap-hl-title", stripChannelPrefix(e.title)), el("span", "recap-hl-meta", metaStr));
          ytGrid.append(card);
        });
        ytBlock.append(ytLbl, ytGrid);
        podiumGrid.append(ytBlock);
      }

      if (topReplays.length) {
        const rpBlock = el("div", "recap-podium-block is-replay");
        const rpLbl = el("span", "recap-stage-block-label recap-podium-label");
        rpLbl.append(icon("chzzk", "tiny platform-icon"), document.createTextNode("다시보기 최고 화제 · 레전드 VOD Top 3"));
        const rpGrid = el("div", "recap-top-highlights");
        topReplays.forEach((b, idx) => {
          const card = button("recap-hl-card", null, () => {
            spotlightDismissed = false;
            selectBroadcast(b.id, card, "", "", true, "", { sourceZone: "map" });
            $("atlas-spotlight")?.scrollIntoView({ behavior: "smooth", block: "center" });
          });
          const tw = el("div", "recap-hl-thumb");
          const thumbObj = resolveSelectionThumb(b, null, V.resolveTargetVideo(b, state));
          if (thumbObj?.path) {
            const img = el("img"); img.src = V.compactThumbUrl ? V.compactThumbUrl(thumbObj.path, "card") : thumbObj.path; img.alt = ""; img.referrerPolicy = "no-referrer"; img.loading = "lazy";
            tw.append(img);
          }
          tw.append(el("span", "recap-hl-rank is-rank-" + (idx + 1), `#${idx + 1}`));
          if (b.durationKnown !== false && Number(b.durationSeconds) > 0) tw.append(el("span", "recap-hl-dur", compactSeconds(b.durationSeconds)));
          const pkVal = Number(b.metrics?.peakViewers?.value) || 0;
          const vVal = pureReplayViews(b);
          const metaStr = [
            dateLabel(b.time),
            pkVal > 0 ? `최고 동접 ${compactNf.format(pkVal)}명` : "",
            vVal > 0 ? `VOD 조회 ${compactNf.format(vVal)}회` : ""
          ].filter(Boolean).join(" · ");
          card.append(tw, el("span", "recap-hl-title", stripChannelPrefix(viewerCopy(b).title)), el("span", "recap-hl-meta", metaStr));
          rpGrid.append(card);
        });
        rpBlock.append(rpLbl, rpGrid);
        podiumGrid.append(rpBlock);
      }

      box.append(head, kpiGrid, monthBlock, memoryGrid, podiumGrid);
    }
    function renderRecapMonthChapter(curWin) {
      const box = $("recap-month-chapter");
      if (!box) return;
      if (!state.monthScope || !curWin) { box.hidden = true; return; }
      const [yy, mm] = state.monthScope.split("-");
      const allEdits = collectedEdits();
      const mc = V.monthSummaryCounts ? V.monthSummaryCounts(data, model, allEdits, state.monthScope) : null;
      const mBcasts = mc ? mc.rows : (curWin.candidates || []).filter(b => b.broadcastDate?.startsWith(state.monthScope));
      const mReplays = mc ? mc.rows : mBcasts.filter(b => broadcastReplayAssets(b).hasReplay);
      const mNoReplay = mc ? 0 : Math.max(0, mBcasts.length - mReplays.length);
      const mEdits = mc ? mc.edits : allEdits.filter(e => !V.isUnplayableDeadVideo(e) && e.publishedDate?.startsWith(state.monthScope));
      const monthlySig = V.resolveMonthlySignatureKeywords ? (V.resolveMonthlySignatureKeywords(data, model, allEdits).get(state.monthScope) || "") : "";
      const catCounts = new Map();
      for (const b of mBcasts) {
        for (const rc of (b.categories || [])) {
          const lbl = V.categoryLabel(rc);
          if (!lbl || ["소통", "저챗", "Just Chatting", "talk", "미분류"].includes(lbl)) continue;
          catCounts.set(lbl, (catCounts.get(lbl) || 0) + 1);
        }
      }
      const topCats = [...catCounts.entries()].sort((a, c) => c[1] - a[1]).slice(0, 3).map(([l]) => l).join(", ");
      box.hidden = false;
      box.replaceChildren();
      const copy = el("div", "recap-month-chapter-copy");
      copy.append(
        el("h3", "recap-month-chapter-title", `${yy}년 ${Number(mm)}월 결산`),
        el("p", "recap-month-chapter-sub", [
          `다시보기 ${mReplays.length}편${mNoReplay > 0 ? ` (미보관 기록 ${mNoReplay}건 별도)` : ""}`,
          mEdits.length > 0 ? `유튜브 편집본 ${mEdits.length}편` : "",
          monthlySig && monthlySig !== "방송 기록" && monthlySig !== "기록 없음" ? `대표 키워드: ${monthlySig}` : "",
          topCats ? `주요 게임: ${topCats}` : ""
        ].filter(Boolean).join(" · "))
      );
      const acts = el("div", "recap-month-chapter-actions");
      acts.append(
        button("spotlight-btn", "◀ 이전 달", () => stepRecapMonth(-1)),
        button("spotlight-btn", "다음 달 ▶", () => stepRecapMonth(1)),
        button("spotlight-btn", "전체 1년", () => { cancelGestures(); state = V.presetViewport(data, state, 12); update(true); })
      );
      box.append(copy, acts);
    }
    let state=V.stateFromQuery(data,location.search,{library}), win, rows=[], mapWidth=0, returnControl=null, returnContext=null, groupReturn=null, dialogReturn=null, lastUnifiedItems=[], currentMapBroadcastIds=[], lastSpotlightKey="";
    unifiedReplayOnly = Boolean(state.replayOnly);
    const recCaps = () => model.recommendationCapabilities || { replays: "popularity", edits: "popularity", shorts: "popularity", overall: "popularity" };
    const isEffectiveAll = () => (V.isEffectiveAllRecords ? V.isEffectiveAllRecords(state, model) : Boolean(state.allRecords || (library && recCaps().overall === "none")));
    const getActiveMediaContext=(extra={})=>({...mediaContext,activeCategory:state?.category||"",activeEvent:model.eventMap.get(state?.event)||null,activeEventId:state?.event||"",...extra});
    const displayThumbnail=(b,scene)=>V.thumbnailFor(b,scene,getActiveMediaContext());
    const preferredBroadcastMedia=(b,explicitScene=false)=>(!b||explicitScene||!V.preferredBroadcastMedia)?null:V.preferredBroadcastMedia(b,getActiveMediaContext());
    const preferredBroadcastThumbUrl=(b,explicitScene=false)=>preferredBroadcastMedia(b,explicitScene)?.thumbUrl||null;
    let mapKeyKind=state.videoKind==="youtube_edit"?"youtube":(state.videoKind==="youtube_short"?"shorts":(unifiedReplayOnly?"replay":"all"));
    let quickKindMode=mapKeyKind;
    function applyVideoVersionMode(mode, shouldUpdate = true) {
      const nextMode = (mode === "youtube" || mode === "replay" || mode === "shorts") ? mode : "all";
      state.videoKind = nextMode === "youtube" ? "youtube_edit" : (nextMode === "shorts" ? "youtube_short" : "");
      unifiedReplayOnly = nextMode === "replay";
      state.replayOnly = unifiedReplayOnly;
      mapKeyKind = nextMode;
      quickKindMode = nextMode;
      unifiedVisibleLimit = 64;
      state.explicitSelected = false;
      state.focusedVideo = "";
      focusedStandaloneEdit = null;
      if (shouldUpdate) update(true);
    }
    function ensureVersionModeFitsScope(candidateState) {
      if (candidateState.videoKind !== "youtube_edit" && candidateState.videoKind !== "youtube_short" && !unifiedReplayOnly) return candidateState;
      const nextWin = V.windowFor(model, candidateState);
      const nextRows = V.visible(nextWin.candidates, candidateState, data, model.eventMap);
      const nextRowIds = new Set(nextRows.map(b => b.id));
      const isShortMode = candidateState.videoKind === "youtube_short";
      const editRes = V.filterScopedEdits(
        isShortMode ? collectedShorts() : collectedEdits(),
        model,
        candidateState,
        nextWin,
        { unifiedReplayOnly: false, activeRowIds: nextRowIds, ...(isShortMode ? { targetVideoKind: "youtube_short", isShortCohort: true } : {}) }
      );
      const nextEdits = V.useAllEditsInScope(candidateState) ? editRes.scopedAll : (editRes.scopedKeys || editRes.scopedAll);
      if ((!V.hasCustomEditWeight(candidateState) && (candidateState.videoKind === "youtube_edit" || isShortMode) && nextEdits.length === 0 && nextRows.length > 0)
        || (unifiedReplayOnly && nextRows.length === 0 && nextEdits.length > 0)) {
        unifiedReplayOnly = false;
        mapKeyKind = "all";
        quickKindMode = "all";
        return { ...candidateState, videoKind: "" };
      }
      return candidateState;
    }
    let explicitSceneSelected = Boolean(state.scene && new URLSearchParams(location.search).has("scene"));
    const ACTIVITY_KIND_LABELS={server:"서버",tournament:"대회",collab:"합방",story:library?"스토리 게임":"스토리",watchparty:"같이보기",event:"활동"};
    const activityTabs=[["","전체"],["server","서버"],["tournament","대회"],["collab","합방"]];
    const activityKinds=new Map();
    if(library){
      const storyBox = $("story-collections");
      if (storyBox) {
        storyBox.setAttribute("aria-label","스토리 게임 모아보기");
        storyBox.previousElementSibling.textContent = "스토리 게임";
      }
      const tax=model.channelPack?.taxonomy || {};
      for(const [kind,ids] of [["story",tax.timelineStoryEventIds],["watchparty",tax.watchpartyActivityIds]]){
        const keys=new Set(ids||[]);
        for(const ev of model.events){
          if(keys.has(ev.id)||(kind==="story"?ev.isStory:ev.isWatchparty))activityKinds.set(ev.id,kind);
        }
        if([...activityKinds.values()].includes(kind))activityTabs.push([kind,ACTIVITY_KIND_LABELS[kind]]);
      }
    }
    const openCombos=[];
    const closeAllCombos=(except=null)=>{ for(const close of openCombos)close(except); };
    function setupCombo({boxId,triggerId,clearId,popoverId,searchId,listId,tabsId,emptyLabel,getItems,onSelect}){
      const box=$(boxId),trigger=$(triggerId),clearBtn=$(clearId),popover=$(popoverId),searchInput=$(searchId),listbox=$(listId),tabsEl=tabsId?$(tabsId):null;
      let activeKind="",activeIdx=-1,visibleEntries=[],currentVal="",suppressTriggerClickUntil=0,cachedItems=null;
      const kindBtns=[];
      if(tabsEl){
        for(const [k,label]of activityTabs){
          const b=button("filter-combo-tab",label,()=>{activeKind=k;for(const x of kindBtns)x.setAttribute("aria-pressed",String(x===b));render();searchInput.focus();});
          b.setAttribute("aria-pressed",String(k===""));kindBtns.push(b);tabsEl.append(b);
        }
      }
      function choose(val,viaKey=false){if(viaKey)suppressTriggerClickUntil=performance.now()+250;setOpen(false);onSelect(val);if(viaKey)requestAnimationFrame(()=>trigger.focus({preventScroll:true}));}
      function render(){
        listbox.replaceChildren();activeIdx=-1;visibleEntries=[];
        const q=searchInput.value.trim().toLowerCase();
        if(!q){
          const allLi=el("li","filter-combo-opt");allLi.setAttribute("role","option");allLi.setAttribute("aria-selected",String(!currentVal));
          allLi.append(el("span","filter-combo-opt-label",emptyLabel));
          allLi.addEventListener("click",()=>choose("",false));
          listbox.append(allLi);visibleEntries.push({node:allLi,choose:(viaKey=false)=>choose("",viaKey)});
        }
        const items=(cachedItems||getItems()).filter(item=>{
          if(activeKind&&item.kind!==activeKind)return false;
          if(!q)return true;
          return `${item.label} ${item.value} ${item.keywords||""} ${item.meta||""}`.toLowerCase().includes(q);
        });
        for(const item of items){
          const li=el("li","filter-combo-opt");li.setAttribute("role","option");li.setAttribute("aria-selected",String(currentVal===item.value));
          li.append(el("span","filter-combo-opt-label",item.label));
          if(item.meta)li.append(el("span","filter-combo-opt-meta",item.meta));
          li.addEventListener("click",()=>choose(item.value,false));
          listbox.append(li);visibleEntries.push({node:li,choose:(viaKey=false)=>choose(item.value,viaKey)});
        }
        if(!visibleEntries.length)listbox.append(el("li","filter-combo-empty","일치하는 항목이 없습니다."));
      }
      function setOpen(next){
        if(next)closeAllCombos(box);
        popover.hidden=!next;trigger.setAttribute("aria-expanded",String(next));
        if(next){cachedItems=getItems();searchInput.value="";render();searchInput.focus({preventScroll:true});}
      }
      openCombos.push(except=>{if(except!==box&&!popover.hidden)setOpen(false);});
      trigger.addEventListener("click",e=>{e.stopPropagation();if(performance.now()<suppressTriggerClickUntil)return;setOpen(popover.hidden);});
      clearBtn.addEventListener("click",e=>{e.stopPropagation();choose("",false);});
      searchInput.addEventListener("input",render);
      searchInput.addEventListener("keydown",e=>{
        if(e.key==="Escape"){e.preventDefault();e.stopPropagation();setOpen(false);trigger.focus();return;}
        if(e.key==="ArrowDown"){e.preventDefault();if(visibleEntries.length){activeIdx=(activeIdx+1)%visibleEntries.length;visibleEntries.forEach((x,i)=>x.node.classList.toggle("is-active",i===activeIdx));visibleEntries[activeIdx].node.scrollIntoView({block:"nearest"});}return;}
        if(e.key==="ArrowUp"){e.preventDefault();if(visibleEntries.length){activeIdx=(activeIdx-1+visibleEntries.length)%visibleEntries.length;visibleEntries.forEach((x,i)=>x.node.classList.toggle("is-active",i===activeIdx));visibleEntries[activeIdx].node.scrollIntoView({block:"nearest"});}return;}
        if(e.key==="Enter"){e.preventDefault();e.stopPropagation();if(activeIdx>=0&&visibleEntries[activeIdx])visibleEntries[activeIdx].choose(true);else if(visibleEntries.length)visibleEntries[0].choose(true);}
      });
      return {
        sync(val,display){
          currentVal=val||"";
          trigger.textContent=currentVal?(display||currentVal):emptyLabel;
          trigger.classList.toggle("has-value",Boolean(currentVal));
          clearBtn.hidden=!currentVal;
        },
        contains:target=>box?.contains(target),
        close:()=>setOpen(false)
      };
    }
    const displayCategoryName = cat => cat === "더 게임 오브 라이프 포 닌텐도 스위치" ? "인생게임" : V.categoryLabel(cat);
    const categoryCombo=setupCombo({
      boxId:"category-combobox",triggerId:"category-filter",clearId:"category-clear",popoverId:"category-popover",searchId:"category-search",listId:"category-options",
      emptyLabel:"모든 게임·카테고리",
      getItems:()=>{
        const allEdits = collectedActiveVideos();
        const curWin = win || V.windowFor(model, state);
        const facets = V.categoryFacetCounts(data, model, allEdits, curWin, state, { unifiedReplayOnly });
        const rankedCats = V.rankCategoriesByPopularity(model.categories, model, allEdits, facets);
        return rankedCats.map(({ cat })=>{
          const aliases=V.categoryNames?.get(cat)||[];
          const fc=facets.get(cat)||{windowCount:model.categoryCounts?.[cat]||0,annualCount:model.categoryCounts?.[cat]||0,isPartial:false};
          const meta=fc.isPartial ? `현재 ${fc.windowCount}편 · 1년 ${fc.annualCount}편` : (fc.annualCount ? `${fc.annualCount}편` : "0편");
          return {value:cat,label:displayCategoryName(cat),keywords:[cat,displayCategoryName(cat),...aliases].join(" "),meta};
        });
      },
      onSelect:val=>{
        selectCategoryFilter(val, { toggle: false });
        announce((state.category?displayCategoryName(state.category):"모든 게임·카테고리")+" · "+rows.length+"편");
      }
    });
    const eventCombo=setupCombo({
      boxId:"event-combobox",triggerId:"event-filter",clearId:"event-clear",popoverId:"event-popover",searchId:"event-search",listId:"event-options",tabsId:"event-kind-tabs",
      emptyLabel:"모든 활동",
      getItems:()=>V.rankActivitiesByPopularity(model.events, model, collectedActiveVideos())
        .filter(({ ev: e }) => !e.isSuppressedMicroCollab || state.event === e.id)
        .map(({ ev: e, totalCount })=>{
        const kindCode=activityKinds.get(e.id)||e.activityType||"event";
        const kindLabel=ACTIVITY_KIND_LABELS[kindCode]||e.kind||"활동";
        return {value:e.id,label:cleanServerText(e.title.split(" · ")[0]),kind:kindCode,keywords:`${cleanServerText(e.title)} ${kindLabel} ${(e.aliases||[]).map(cleanServerText).join(" ")}`,meta:[kindLabel,totalCount?`${totalCount}편`:""].filter(Boolean).join(" · ")};
      }),
      onSelect:val=>{
        lastRelaxedFilter=null;
        if(state.event===val)state.event="";
        setEvent(val);
      }
    });
    document.addEventListener("click",e=>{if(!categoryCombo.contains(e.target))categoryCombo.close();if(!eventCombo.contains(e.target))eventCombo.close();});
    let mapButtons=[], heatButtons=new Map(), heatFocus="", response=null, resizeHandle, zoomFrame, queuedZoom;
    let gestureTimer, gestureOpen=false, drag=null, overviewDrag=null, suppressClickUntil=0;
    const pointers=new Map();
    const scroller=$("map-scroller"), panel=$("selection-panel"), dialog=$("info-dialog");
    const isMetaViewerOnly = Boolean(typeof document !== "undefined" && document?.querySelector?.('meta[name="dayline-viewer-only"][content="true"]'));
    const isViewerPreviewQuery = typeof location !== "undefined" && new URLSearchParams(location.search).get("viewer") === "1";
    const isViewerOnly = isMetaViewerOnly || isViewerPreviewQuery;
    const isPeriodStaticMode = (document?.querySelector?.('meta[name="dayline-data-mode"]')?.getAttribute("content") || "").trim() === "static-json";
    const isLoopbackHostPeriod = typeof location !== "undefined" && ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
    const canToggleViewerPreview = isLoopbackHostPeriod && !isPeriodStaticMode && !isMetaViewerOnly;
    const isLoopbackStudio = canToggleViewerPreview && !isViewerOnly;
    const reduced=()=>window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const relationSelector="[data-relation-source]";
    let relationHover=null,relationInput="pointer",relationPointer=null,hadActiveRelation=false;
    const splitIds=value=>(value||"").split("|").filter(Boolean);
    function relationData(node,broadcastIds=[],eventIds=[],source=false,sceneIds=[]) {
      node.dataset.relationBroadcastIds=broadcastIds.join("|");node.dataset.relationEventIds=eventIds.join("|");node.dataset.relationSceneIds=sceneIds.join("|");
      if(source)node.dataset.relationSource="true";
      return node;
    }
    function paintRelations() {
      if(relationHover&&(!relationHover.isConnected||!relationHover.getClientRects().length))relationHover=null;
      const focused=document.activeElement,keyboard=focused?.matches?.(":focus-visible")?focused.closest(relationSelector):null;
      const source=relationInput==="keyboard"?keyboard:relationHover;
      const has=!!source;
      if(!has&&!hadActiveRelation)return;
      hadActiveRelation=has;
      const relation=has?V.relationFor(model.catalog,{broadcastIds:splitIds(source?.dataset.relationBroadcastIds),eventIds:splitIds(source?.dataset.relationEventIds)}):{broadcastIds:[],eventIds:[],activitySource:false};
      const ids=new Set(relation.broadcastIds),events=new Set(relation.eventIds),scenes=new Set(splitIds(source?.dataset.relationSceneIds));
      for(const node of document.querySelectorAll("[data-relation-broadcast-ids],[data-relation-event-ids]")){
        const ownIds=splitIds(node.dataset.relationBroadcastIds),ownEvents=splitIds(node.dataset.relationEventIds);
        const eventMatch=ownEvents.some(id=>events.has(id)),ownScenes=splitIds(node.dataset.relationSceneIds),sceneMatch=!scenes.size||!ownScenes.length||ownScenes.some(id=>scenes.has(id));
        const mark=node.matches(".activity-circle,.activity-range");
        const related=has&&sceneMatch&&(mark&&relation.activitySource?eventMatch:ownIds.some(id=>ids.has(id))||eventMatch&&node.classList.contains("activity-anchor"));
        node.classList.toggle("is-related",related);node.classList.toggle("is-relation-source",node===source);
        if(node.matches(".atlas-point,.atlas-bubble"))node.classList.toggle("is-peek",node===source);
      }
      if($("map-canvas"))$("map-canvas").classList.toggle("has-relation",has);
    }
    function relationNode(target){return target instanceof Element?target.closest(relationSelector):null;}
    document.addEventListener("pointerover",e=>{if(e.pointerType==="touch")return;const next=relationNode(e.target);if(next===relationHover)return;relationHover=next;paintRelations();});
    document.addEventListener("pointerout",e=>{if(e.pointerType==="touch")return;const next=relationNode(e.relatedTarget);if(next===relationHover)return;relationHover=next;paintRelations();});
    document.addEventListener("pointermove",e=>{if(e.pointerType==="touch")return;const moved=!relationPointer||Math.abs(e.clientX-relationPointer.x)+Math.abs(e.clientY-relationPointer.y)>1;relationPointer={x:e.clientX,y:e.clientY};if(moved&&relationInput!=="pointer"){relationInput="pointer";relationHover=relationNode(e.target);paintRelations();}});
    document.addEventListener("keydown",e=>{if(!["Shift","Control","Alt","Meta"].includes(e.key)){relationInput="keyboard";paintRelations();}});
    document.addEventListener("focusin",()=>{if(document.activeElement?.matches?.(":focus-visible"))relationInput="keyboard";paintRelations();});
    document.addEventListener("focusout",()=>queueMicrotask(paintRelations));
    window.addEventListener("blur",()=>{relationHover=null;relationInput="pointer";paintRelations();});
    function announce(text) { $("announcer").textContent=text; }
    function save(mode="replace") {
      try { const u=new URL(location.href); const qs=V.queryFromState(state);
        if (library && focusedStandaloneEdit && state.focusedVideo === focusedStandaloneEdit.videoId) {
          qs.delete("broadcast");
          qs.delete("scene");
        }
        workspaceRange?.preserve(qs); if (isViewerPreviewQuery) qs.set("viewer", "1"); u.search=qs.toString(); history[mode==="push"?"pushState":"replaceState"]({dayline:true},"",u); } catch { /* file: history support differs; controls still work */ }
    }
    function publicSource(source) {
      const safe=D.externalUrl(source?.url);if(!safe)return null;
      const url=new URL(safe);
      // API payloads and machine receipts remain in the evidence files, not the reading flow.
      if(/(^|\/)api(\/|$)/.test(url.pathname)||url.hostname.startsWith("api."))return null;
      let title=source.title;
      if(url.hostname==="chzzk.naver.com"&&url.pathname.startsWith("/video/"))title="치지직 다시보기";
      else if(url.hostname==="ttaem.com"&&/^\/vods\/[^/]+\/report/.test(url.pathname))title="방송 내용과 장면";
      else if(url.hostname==="chhez.org")title="방송 제목·시청자 기록 · chhez.org";
      if(!title||/^(?:source|observation|snapshot|receipt)[:_-]/i.test(title))return null;
      return {url:safe,title};
    }
    function sourceLinks(ids, target) {
      const list=el("ul","source-list"),seen=new Set([...target.querySelectorAll("a[href]")].map(a=>a.href));
      for(const id of [...new Set(ids||[])]){const s=publicSource(sourceMap.get(id));if(!s||seen.has(s.url))continue;seen.add(s.url);const li=el("li"),a=link(s.url,s.title);if(a){li.append(a);list.append(li);}}
      if(list.children.length)target.append(list);
    }
    function openDialog(title, content, trigger) { dialog.classList.toggle("discovery-dialog",content.classList.contains("discovery-chooser")); if(!dialog.open)dialogReturn=focusKey(trigger||document.activeElement); $("dialog-title").textContent=title; forgetThumbnails($("dialog-body")); $("dialog-body").replaceChildren(content); if (typeof dialog.showModal === "function") {if(!dialog.open)dialog.showModal();} else { dialog.setAttribute("open",""); dialog.setAttribute("role","dialog"); dialog.setAttribute("aria-modal","true"); $("report").inert=true; } dialog.scrollTop=0;$("dialog-body").scrollTop=0;$("dialog-close").focus({preventScroll:true}); }
    function closeDialog() { if(typeof dialog.close === "function") dialog.close(); else {dialog.removeAttribute("open"); $("report").inert=false;} }
    function restoreDialog() { $("report").inert=false; focusTarget(dialogReturn)?.focus({preventScroll:true}); }
    dialog.addEventListener("close",restoreDialog);
    $("dialog-close").addEventListener("click",()=>{ closeDialog(); if(typeof dialog.close!=="function")restoreDialog(); });
    dialog.addEventListener("click",e=>{if(e.target===dialog){const r=dialog.getBoundingClientRect(); if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeDialog();}});
    dialog.addEventListener("keydown",e=>{
      if(e.key==="Escape" && typeof dialog.showModal!=="function"){e.preventDefault();closeDialog();restoreDialog();}
      if(e.key!=="Tab")return; const f=[...dialog.querySelectorAll('button,a[href],input,select,summary,[tabindex="0"]')].filter(n=>!n.disabled&&!n.hidden&&n.getClientRects().length>0);
      const first=f[0],last=f.at(-1); if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}
    });
    function metricLabel(key) {
      return {peakViewers:"기록된 최고 동시 시청자",averageViewers:"기록된 평균 동시 시청자",vodViews:"치지직 다시보기 조회",vodLikes:"치지직 다시보기 좋아요",editViews:"관련 편집 영상 조회",editLikes:"관련 편집 영상 좋아요",chatPeak:"채팅이 가장 몰린 구간",chatTotal:"기록된 채팅 수"}[key]||"시청 반응";
    }
    function metricProvider(m) {
      const name=String(m.provider||m.source||m.platform||"");
      if(/chhez/i.test(name))return "chhez.org";
      if(/inbangmo|인방모/i.test(name))return "인방모";
      if(/youtube/i.test(name))return "YouTube";
      if(/chzzk|치지직/i.test(name))return "치지직";
      return "방송 기록";
    }
    function metricNote(m) {return `${metricProvider(m)} · ${observed(m.observedAt)} 확인`;}
    function videoEvidence(video, text) {
      const detail=el("details","viewer-detail");detail.append(el("summary","",text));
      for(const [name,label,unit] of [["views","조회","회"],["likes","좋아요","개"]]){
        const m=video.metrics?.[name];if(!Number.isFinite(m?.value))continue;
        detail.append(el("p","",label+" "+nf.format(m.value)+unit),el("p","small-note",m.observedAt?observed(m.observedAt)+" 확인":m.observedDate?m.observedDate+" 확인":"확인 시각이 남아 있지 않습니다."));
      }
      if(inferredEdit(video))detail.append(el("p","small-note","제목과 방송 기록을 대조해 원방송을 추정했습니다. 장면과 시각은 확인되지 않았습니다."));
      else if(video.matchStatus==="date_only")detail.append(el("p","small-note","같은 날 방송 기록과 연결된 영상입니다. 정확한 시작 초 동기화는 확인 중입니다."));
      else if(video.matchStatus==="multi_broadcast")detail.append(el("p","small-note","여러 방송이 포함된 영상으로 단일 방송 점수에는 합산하지 않습니다."));
      else if(video.matchStatus!=="verified"&&video.matchStatus!=="verified_broadcast")detail.append(el("p","small-note","어느 원방송에서 나온 영상인지는 아직 확인 중입니다."));
      else if(video.verificationScope==="published-relation")detail.append(el("p","small-note","이 방송과 구간·관계가 연결된 편집 영상입니다. 영상 전체가 이 방송 하나로 만들어졌는지는 구간별로 확인합니다."));
      detail.append(el("p","small-note","조회수와 좋아요는 이 YouTube 영상 전체에 쌓인 수치입니다."));
      const a=link(video,"YouTube에서 보기");if(a)detail.append(a);return detail;
    }
    function metricDetails(b, parent) {
      const list=el("div","all-metrics");
      for(const [key,,unit] of V.metricTypes){
        const m=V.metricForDisplay(b,key);if(!V.knownMetric(key,m))continue;
        const row=el("div"),label=el("span","",metricLabel(key)),value=el("strong","",nf.format(m.value)+" "+unit);
        row.append(label,value);list.append(row);
        const note=el("p","small-note",metricNote(m));list.append(note);
        if(key==="peakViewers"||key==="averageViewers")list.append(el("p","small-note","기록이 남은 구간의 수치로, 방송 전체를 빠짐없이 측정한 값은 아닐 수 있습니다."));
        if(key==="chatPeak")list.append(el("p","small-note",`${m.windowSeconds%60===0?m.windowSeconds/60+"분":m.windowSeconds+"초"} 동안의 채팅 수입니다. `+(Number.isFinite(m.offsetSeconds)?"방송 시작 후 "+D.seconds(m.offsetSeconds)+" 구간입니다.":"해당 구간의 정확한 시작과 끝은 확인되지 않았습니다.")));
      }
      if(list.children.length)parent.append(list);else parent.append(el("p","small-note","이 방송의 시청자·조회 수치는 아직 확인하지 못했습니다."));
    }
    function curationSourceLabel(src) {
      if (src === "llm_blind") return "장면·서사 LLM 발굴 (정량 순위 밖 추가 발견)";
      if (src === "hybrid") return "정량 반응 + 장면·서사 LLM 공동 선정";
      if (src === "manager") return "핵심 활동·관리자 선정";
      return "정량 반응 지표 기반 선정";
    }
    function showEvidence() {
      const b=model.broadcastMap.get(state.selected);if(!b)return;
      const copy=viewerCopy(b),body=el("div","viewer-reason");
      body.append(el("h3","",copy.title),el("p","viewer-summary",copy.reason||copy.watchLead));
      if (b.isKey) body.append(el("p","small-note","선정 경로 · "+curationSourceLabel(b.curationSource)));
      const sources=el("section","viewer-facts");sources.append(el("h3","","직접 확인하기"));
      if(b.links?.vod?.matchStatus==="verified"){const a=link(b.links.vod,"치지직 다시보기");if(a)sources.append(a);}sourceLinks(b.sourceIds,sources);
      if(sources.querySelector("a"))body.append(sources);
      const facts=el("details","viewer-detail");facts.append(el("summary","","방송 정보와 시청 반응"),el("p","","방송 시작 · "+observed(b.startedAt)),el("p","small-note","방송 원제 · "+b.title));
      if(Number.isFinite(b.durationSeconds)&&b.durationSeconds>0)facts.append(el("p","small-note","전체 길이 · "+D.seconds(b.durationSeconds)));
      metricDetails(b,facts);
      if(b.responseScore){
        const momentNote = Number(b.responseScore.tier1MomentScore) > 0 ? ` · 장면/서사 단서 ${nf.format(b.responseScore.tier1MomentScore)}점` : "";
        facts.append(el("p","small-note",`반응 점수 ${nf.format(b.responseScore.value)}점${momentNote} · 비교 가능 ${b.responseScore.cohortSize}편 코호트(${b.responseScore.comparisonGroup||"기본 코호트"}) 기준입니다.`));
      }
      else if(b.discoveryScore){const d=b.discoveryScore;facts.append(el("p","small-note",`동접·다시보기 비교 ${nf.format(d.value)}점 · ${d.cohortSize}편 안에서 비교한 값입니다. 전체 지표를 합친 점수는 아닙니다.`),el("p","small-note",`공개 후 ${d.ageDays[0]}일 이상 ${d.ageDays[1]}일 미만에 확인한 누적 조회를 사용했습니다. 모든 방송을 공개 후 정확히 같은 날 측정한 것은 아닙니다.`));}
      body.append(facts);
      const videos=[];
      for(const [key,label] of [["youtubeReplays","YouTube 전체 다시보기"],["edits","YouTube 편집 영상"]])for(const video of b.links?.[key]||[])if(video.matchStatus!=="held"&&(key!=="youtubeReplays"||isEligibleReplay(video,b)))videos.push(videoEvidence(video,editLabel(video,label)+" · "+video.title));
      if(videos.length){body.append(el("h3","","함께 볼 영상"),...videos);}
      openDialog(b.isKey?"이 방송을 고른 이유":"방송 내용과 출처",body,$("selection-evidence"));
    }
    function resolveSelectionThumb(b, scene, targetInfo = null) {
      if (!b) return null;
      const info = targetInfo || V.resolveTargetVideo(b, state);
      const ctxMedia = getActiveMediaContext();
      const hasChzzkThumb = Boolean(V.hasNonYoutubeBroadcastThumbnail && V.hasNonYoutubeBroadcastThumbnail(b, ctxMedia));
      const useTargetYoutubeThumb = info.kind === "youtube_edit" || (info.kind === "youtube_full_replay" && !hasChzzkThumb && (!V.videoMatchesActiveScope || V.videoMatchesActiveScope(info.primary, b, ctxMedia)));
      const activeYtTarget = (info.kind === "youtube_edit" || info.kind === "youtube_full_replay") ? info.primary : null;
      const prefMedia = preferredBroadcastMedia(b, Boolean(scene && explicitSceneSelected));
      const rawTargetYt = useTargetYoutubeThumb ? V.youtubeThumbUrl(activeYtTarget) : null;
      const validTargetYt = rawTargetYt && !mediaContext.failedImageUrls.has(rawTargetYt) ? rawTargetYt : null;
      const ytUrl = validTargetYt || (prefMedia?.thumbSource === "youtube" ? prefMedia.thumbUrl : null) || null;
      const ytSourceKind = validTargetYt ? info.kind : (prefMedia?.thumbSource === "youtube" ? prefMedia.sourceKind : null);
      const ytVideo = validTargetYt ? activeYtTarget : (prefMedia?.thumbSource === "youtube" ? prefMedia.video : null);
      const t = displayThumbnail(b, scene) || (scene ? displayThumbnail(b, null) : null) || b.thumbnail || b.vodThumbnail;
      const baseChzzk = b.vodThumbnail || b.thumbnail || null;
      const chzzkPath = V.imagePath(t, ctxMedia) || "";
      const baseChzzkPath = (t !== baseChzzk ? V.imagePath(baseChzzk, ctxMedia) : "") || "";
      const ytFallback = (V.fallbackYoutubeReplayThumbUrl ? V.fallbackYoutubeReplayThumbUrl(b, ctxMedia) : "") || "";
      const path = ytUrl || (prefMedia?.thumbSource === "chzzk" ? prefMedia.thumbUrl : "") || chzzkPath || baseChzzkPath;
      const fallbackUrl = ytUrl
        ? (chzzkPath || baseChzzkPath)
        : (baseChzzkPath && baseChzzkPath !== path ? baseChzzkPath : ytFallback);
      return {
        activeYtTarget,
        ytUrl,
        ytSourceKind,
        ytVideo,
        chzzkThumb: t || baseChzzk,
        path,
        fallbackUrl
      };
    }
    function showImageEvidence() {
      if (focusedStandaloneEdit) {
        const ytThumb = V.youtubeThumbUrl(focusedStandaloneEdit);
        if (!ytThumb) return;
        const body = el("div", "viewer-reason");
        body.append(el("p", "viewer-summary", "이 YouTube 편집 영상의 공개 대표 미리보기 이미지입니다."));
        const actions = el("div", "info-actions");
        const watchLink = link(focusedStandaloneEdit.url, "YouTube에서 보기");
        const imgLink = link(ytThumb, "이미지 출처");
        if (watchLink) actions.append(watchLink);
        if (imgLink) actions.append(imgLink);
        body.append(actions);
        openDialog("YouTube 썸네일 출처", body, $("image-info"));
        return;
      }
      const b=model.broadcastMap.get(state.selected),scene=V.scenes(b).find(s=>s.id===state.scene);
      const mediaInfo=resolveSelectionThumb(b,scene);
      if(mediaInfo?.ytUrl){
        const body=el("div","viewer-reason");
        const desc=mediaInfo.ytSourceKind==="youtube_edit"
          ? "이 방송과 연결된 단일 방송 YouTube 편집 영상의 공개 대표 미리보기 이미지입니다."
          : "이 방송과 연결된 YouTube 풀 다시보기의 공개 대표 미리보기 이미지입니다.";
        body.append(el("p","viewer-summary",desc));
        const actions=el("div","info-actions");
        const srcWatch=link(mediaInfo.ytVideo?.url||scene?.url||b?.links?.vod,"원본 영상에서 보기");
        const imageSource=link(mediaInfo.ytUrl,"이미지 출처");
        if(srcWatch)actions.append(srcWatch);if(imageSource)actions.append(imageSource);body.append(actions);
        openDialog("YouTube 썸네일 출처",body,$("image-info"));
        return;
      }
      const t=mediaInfo?.chzzkThumb||b?.thumbnail;if(!t)return;
      const body=el("div","viewer-reason"),thumbTs=t.timestampSeconds??t.offsetSeconds;
      const tOrigin = t.origin || b?.thumbnailOrigin || "";
      const summaryText = t.imageType === "synthetic-test-pattern"
        ? "화면 확인용 예시 이미지입니다. 실제 방송 장면이 아닙니다."
        : tOrigin === "game_artwork"
          ? "치지직 원본 VOD 썸네일을 확보할 수 없어 해당 방송의 게임 대표 아트워크를 표시합니다."
          : tOrigin === "youtube_replay"
            ? "치지직 원본 VOD 썸네일이 없어 확정 연결된 YouTube 풀 다시보기 썸네일을 표시합니다."
            : tOrigin === "youtube_edit"
              ? "치지직 원본 VOD 썸네일이 없어 확정 연결된 YouTube 편집본 썸네일을 표시합니다."
              : (Number.isFinite(thumbTs)
                  ? `${data.channel?.name||"방송"}의 원본 영상에서 ${D.seconds(thumbTs)}에 보이는 장면입니다.`
                  : "치지직 원본 VOD 썸네일 이미지입니다.");
      body.append(el("p","viewer-summary",summaryText));
      if(scene&&Number.isFinite(thumbTs)&&scene.offsetSeconds!==thumbTs)body.append(el("p","small-note","장면 보기 링크는 "+D.seconds(scene.offsetSeconds)+"부터 연결합니다. 이미지가 찍힌 시각과는 다릅니다."));
      const actions=el("div","info-actions"),original=link(scene?.url||b.links?.vod,"원본 방송에서 보기"),imageSource=link(t.sourceUrl,"이미지 출처");
      if(original)actions.append(original);if(imageSource)actions.append(imageSource);body.append(actions);
      openDialog(tOrigin==="game_artwork"?"게임 대표 아트워크 출처":"이미지 출처",body,$("image-info"));
    }

    function dateSettings() {
      const body=el("form","date-range-form");
      const grid=el("div","date-range-grid");
      const sField=el("label","date-range-field");sField.append(el("span","","시작 날짜 · 한국 시간"));
      const sInput=el("input");sInput.id="start-date";sInput.type="date";sInput.required=true;sInput.value=win.period.startDate;sInput.min=win.domain.startDate;sInput.max=data.defaultEndDate;sField.append(sInput);
      const eField=el("label","date-range-field");eField.append(el("span","","종료 날짜 · 한국 시간"));
      const eInput=el("input");eInput.id="end-date";eInput.type="date";eInput.required=true;eInput.value=win.period.endDate;eInput.min=win.domain.startDate;eInput.max=data.defaultEndDate;eField.append(eInput);
      grid.append(sField,eField);
      const presets=el("div","date-range-presets");
      const applyRange=(fromIso,toIso)=>{
        const start=D.day(fromIso),end=D.day(toIso)+D.DAY;
        if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return;
        cancelGestures();
        const vp=V.clampViewport(win.domain,start,end,D.DAY);
        state={...state,monthScope:"",viewStart:vp.start,viewEnd:vp.endExclusive};
        delete state.monthReturnStart;delete state.monthReturnEnd;
        closeDialog();update(true);
      };
      const domYear=win.period.endDate.slice(0,4);
      presets.append(
        button("recap-nav-btn","전체 1년",()=>{cancelGestures();state={...V.presetViewport(data,state,12),monthScope:""};delete state.monthReturnStart;delete state.monthReturnEnd;closeDialog();update(true);}),
        button("recap-nav-btn","상반기 (1~6월)",()=>applyRange(`${domYear}-01-01`,`${domYear}-06-30`)),
        button("recap-nav-btn","하반기 (7~12월)",()=>applyRange(`${domYear}-07-01`,data.defaultEndDate)),
        button("recap-nav-btn","최근 30일",()=>{cancelGestures();state={...V.presetViewport(data,state,1),monthScope:""};delete state.monthReturnStart;delete state.monthReturnEnd;closeDialog();update(true);})
      );
      const submit=el("button","primary-button","이 기간으로 이동");submit.type="submit";
      body.append(grid,presets,el("p","small-note","자료 기준일은 "+data.defaultEndDate+"입니다. 시작일과 종료일을 모두 지정해 원하는 구간만 살펴볼 수 있습니다."),submit);
      body.addEventListener("submit",e=>{
        e.preventDefault();
        const start=D.day(sInput.value),end=D.day(eInput.value)+D.DAY;
        if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return;
        const clampedEnd=Math.min(end,win.domain.endExclusive),clampedStart=Math.max(start,win.domain.start);
        if(clampedEnd<=clampedStart)return;
        cancelGestures();
        const vp=V.clampViewport(win.domain,clampedStart,clampedEnd,D.DAY);
        state={...state,monthScope:"",viewStart:vp.start,viewEnd:vp.endExclusive};
        delete state.monthReturnStart;delete state.monthReturnEnd;
        closeDialog();update(true);
      });
      openDialog("기간 선택 · 날짜로 이동",body,$("date-button"));
    }
    function selectionMethod(event) {
      const s=data.selectionSummary;
      const body=el("div","viewer-reason");body.append(el("p","viewer-summary","방송의 내용과 활동에서 맡은 역할, 실제 시청 반응(동접·다시보기·편집본)과 장면을 함께 살펴 골랐습니다."));
      if(s){
        const llmCount=(s.curationSourceCounts?.llm_blind||0)+(s.curationSourceCounts?.hybrid||0);
        body.append(el("p","",`핵심 ${nf.format(s.keyBroadcastCount)}편 구성: 정량 반응 상위 ${nf.format(s.curationSourceCounts?.quantitative||0)}편 + 블라인드 LLM 장면·서사 발굴 ${nf.format(llmCount)}편(이 중 ${nf.format(s.curationSourceCounts?.llm_blind||0)}편은 정량 순위 밖에서 추가 발굴)`));
        body.append(el("p","small-note",`실측 반영 코호트: 치지직 동접 ${nf.format(s.peakViewersCohortCount)}편 · 치지직 VOD 조회 ${nf.format(s.chzzkVodViewsCohortCount)}편 · 장면/서사 단서 ${nf.format(s.tier1MomentScoredCount)}편 · YouTube 풀 다시보기 ${nf.format(s.replayObservedCount)}편 · YouTube 편집본 관측 ${nf.format(s.editObservedCount)}편 · VODMatch 시점 검증 편집본 ${nf.format(s.vodmatchVerifiedEditCount)}편(${nf.format(s.vodmatchVerifiedIntervalCount)}개 구간).`));
        body.append(el("p","small-note","여러 방송이 섞인 YouTube 합본 편집본이나 날짜만 일치하는 영상의 조회·좋아요는 단일 방송 점수에 임의로 합산하지 않고, 검증된 단일 방송 코호트와 분리해 기록합니다."));
      }else{
        body.append(el("p","","서버 첫 참여와 마지막날, 대회의 주요 경기, 합방처럼 서로 다른 볼거리를 담았습니다. 조회나 시청자 수가 높다는 이유만으로 같은 내용의 방송을 반복해서 넣지는 않습니다."));
        body.append(el("p","small-note",hasFullScore()?"조건을 맞춰 비교할 수 있는 방송에는 여러 반응 지표를 함께 참고합니다.":`현재 수치 비교에는 ${model.discovery.results.size}편의 동시 시청자와 치지직 다시보기 조회를 비교했습니다.`));
      }
      body.append(el("p","small-note","비핵심 일반 방송도 게임·활동 필터, 검색, 기록 찾기 왕복에서 모두 찾을 수 있습니다."));
      openDialog("방송을 고르는 기준",body,event?.currentTarget||$("about-button"));
    }
    function graphAbout(event) {
      const s=data.selectionSummary;
      const body=el("div","viewer-reason");
      const guide=$("map-guide").cloneNode(true);guide.hidden=false;guide.className="viewer-map-guide";guide.removeAttribute("id");for(const n of guide.querySelectorAll("[id]"))n.removeAttribute("id");body.append(guide);
      if (activeChartMeta.mode === "duration") {
        body.append(el("p","viewer-summary","막대의 높이와 색은 수집된 방송의 실제 방송 시간(시간)을 보여 줍니다."));
        body.append(el("h3","","방송 시간 기록"),el("p","","조회수·반응 점수가 아직 없는 채널이므로 임의의 인기 점수를 만들지 않고, 확인된 방송 시간 기록을 표시합니다."));
        body.append(el("p","small-note","방송 시간 기록이 없는 날은 ‘방송 기록 없음’으로 표시되며 휴방을 뜻하지 않습니다."));
        body.append(el("h3","","지도 조작"),el("p","",$("map-gesture-help").textContent));
        openDialog("지도와 방송 시간 기록 안내",body,event?.currentTarget||$("heatmap-info"));
        return;
      }
      if (activeChartMeta.mode === "count") {
        body.append(el("p","viewer-summary","막대의 높이와 색은 확인된 날짜별 방송 기록과 유튜브 업로드 수(건)를 보여 줍니다."));
        body.append(el("h3","","방송·업로드 기록"),el("p","","반응 점수 통계가 없는 채널이므로 임의 점수를 계산하지 않고 실제 기록 건수만 표시합니다."));
        body.append(el("p","small-note","기록이 없는 날은 ‘기록 없음’으로 표시되며 휴방을 뜻하지 않습니다."));
        body.append(el("h3","","지도 조작"),el("p","",$("map-gesture-help").textContent));
        openDialog("지도와 방송·업로드 기록 안내",body,event?.currentTarget||$("heatmap-info"));
        return;
      }
      body.append(el("p","viewer-summary","막대의 높이와 색은 각 방송의 종합 점수(0–100)를 함께 보여 줍니다."));
      body.append(el("h3","",scoreBasis),el("p","",s?`전체 ${nf.format(s.totalBroadcastCount)}편 중 비교 조건이 맞는 ${nf.format(s.scoredBroadcastCount)}편에 대해 코호트 내 동접·치지직 VOD 조회·장면/서사 단서를 비교한 0–100점 상대 지표입니다. 단일 방송 YouTube 편집본·다시보기 반응은 코호트별로 분리해 확인합니다.`:(hasFullScore()?"종합 반응은 비교 조건이 맞는 방송들의 여러 지표를 함께 계산한 값입니다.":`${model.discovery.results.size}편의 동시 시청자와 치지직 다시보기 조회를 비교한 0–100점 값입니다.`)));
      body.append(el("p","small-note","자료가 없는 날은 0점으로 계산하지 않고 ‘관측 자료 없음’으로 표시합니다. 표시 기간을 바꿔도 같은 자료의 비교 기준을 유지합니다."));
      body.append(el("h3","","지도 조작"),el("p","",$("map-gesture-help").textContent));
      openDialog("지도와 종합 점수 안내",body,event?.currentTarget||$("heatmap-info"));
    }
    function about(event) {
      const body=el("div","viewer-reason");
      const packStreamer=model.channelPack?.streamer||{};
      const daylineRepoUrl=D.externalUrl(packStreamer.daylineRepoUrl||"")||"https://github.com/ttaem00/CVA-Dayline";
      const lokiRepoUrl=D.externalUrl(packStreamer.lokiRepoUrl||"")||"https://github.com/ttaem00/CVA-Loki";
      const cvaHomeUrl=D.externalUrl(packStreamer.cvaHomeUrl||"")||"https://ttaem.com";
      body.append(el("p","viewer-summary","CVA-Dayline은 GitHub에서 누구나 무료로 내려받아 자신의 채널 방송 달력·기간 탐색·타임라인으로 설치·운영할 수 있는 공개 도구입니다."));
      body.append(
        el("h3","","누구나 GitHub에서 사용 가능"),
        el("p","","개인·비영리 기록은 물론 수익 창출 채널을 포함한 스트리머 본인 채널(권한을 위임받은 편집자·매니저 포함)이라면 별도 허가나 비용 없이 설치·수정·웹 게시(GitHub Pages, Cloudflare Pages, 개인 도메인 등)에 사용할 수 있습니다.")
      );
      body.append(
        el("h3","","사용 정책 (TTaem CVA Source-Available License 1.1)"),
        el("p","","1. 허용: 개인·연구·보관 목적 및 스트리머 본인 채널(수익화 포함)용 직접 운영·배포."),
        el("p","","2. 제한: 사전 서면 합의 없이 여러 제3자 채널을 대신 모아 제공하는 멀티테넌트 SaaS, 유료 호스팅·관리 대행, 상업적 패키지 재판매는 허용되지 않습니다."),
        el("p","","3. 출처 유지 및 비공식 고지: 공개 빌드 하단의 Powered by TTaem CVA · ttaem.com 출처 푸터를 유지해야 하며, 본 뷰어는 치지직·유튜브 공개 기록 기반의 비공식 도구로 방송 플랫폼이나 게임사의 공식 서비스가 아닙니다.")
      );
      const repoActions=el("div","info-actions");
      const daylineLink=link(daylineRepoUrl,"GitHub (CVA-Dayline) ↗");
      const lokiLink=link(lokiRepoUrl,"CVA-Loki ↗");
      const homeLink=link(cvaHomeUrl,"ttaem.com ↗");
      if(daylineLink)repoActions.append(daylineLink);
      if(lokiLink)repoActions.append(lokiLink);
      if(homeLink)repoActions.append(homeLink);
      if(repoActions.children.length)body.append(repoActions);
      body.append(
        el("h3","","자료 기준"),
        el("p","small-note",`${data.defaultEndDate.replaceAll("-",".")} 한국 시간 기준으로 확인한 공개 방송 기록을 모았습니다. 누락된 방송이 있을 수 있으며 조회수와 좋아요는 수집 시점의 관측값으로 실시간 수치와 다를 수 있습니다.`)
      );
      const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
      const isStaticMode = (document.querySelector('meta[name="dayline-data-mode"]')?.getAttribute('content') || '').trim() === 'static-json';
      const baseRoot = new URL('../', location.href.split('#')[0].split('?')[0]).href;
      const icsHref = new URL('schedule.ics', baseRoot).href;
      const feedHref = new URL(isStaticMode ? 'public-schedule.json' : 'api/public-schedule', baseRoot).href;
      body.append(el('h3', '', '달력 구독 · 합방 조율 피드'));
      const subActions = el('div', 'info-actions');
      const icsLinkEl = el('a', '', '.ics 캘린더 파일 내려받기');
      icsLinkEl.href = icsHref;
      icsLinkEl.setAttribute('download', 'schedule.ics');
      const feedCopyBtn = button('text-button', '공개 일정 JSON URL 복사', async () => {
        try {
          await navigator.clipboard?.writeText?.(feedHref);
          feedCopyBtn.textContent = '복사됨: public-schedule.json';
        } catch {}
      });
      if (!isLoopback) {
        const webcalA = el('a', '', '기본 캘린더로 구독 (webcal) ↗');
        webcalA.href = icsHref.replace(/^https?:\/\//i, 'webcal://');
        subActions.append(webcalA);
      }
      subActions.append(icsLinkEl, feedCopyBtn);
      body.append(subActions);
      body.append(button("text-button","방송을 고르는 기준 보기",selectionMethod));
      openDialog("DAYLINE 안내 및 사용 정책",body,event?.currentTarget||$("about-button"));
    }

    function clearScope(preserveAllRecords = true) {
      lastRelaxedFilter=null;
      const wasInMonthScope = Boolean(state.monthScope || typeof state.monthReturnAllRecords === "boolean");
      const priorAllRecords = typeof state.monthReturnAllRecords === "boolean"
        ? state.monthReturnAllRecords
        : Boolean(state.allRecords);
      const cleared = V.clearFilters(data, state);
      const keepAll = preserveAllRecords ? (wasInMonthScope ? priorAllRecords : Boolean(state.allRecords)) : Boolean(library);
      state={...cleared,playMode:"",allRecords:keepAll,explicitSelected:false,focusedVideo:""};
      if(prevSortBeforeActivity){state.sort=prevSortBeforeActivity;prevSortBeforeActivity=null;}
      if(prevViewportBeforeActivity){const vp=V.clampViewport(win.domain,prevViewportBeforeActivity.start,prevViewportBeforeActivity.end);state={...state,viewStart:vp.start,viewEnd:vp.endExclusive};prevViewportBeforeActivity=null;}
      chronoMerged=false;
    }
    function expandActivityAll(event) {
      if (!event) return;
      lastRelaxedFilter=null;
      cancelGestures();
      const fw = V.activityFullWindow ? V.activityFullWindow(model, collectedEdits(), event.id) : null;
      const base = V.exitMonthScope ? V.exitMonthScope(state) : state;
      let next={...base,event:event.id,category:"",playMode:"",search:"",sceneOnly:false,monthScope:"",allRecords:Boolean(base.allRecords)};
      delete next.monthReturnStart;delete next.monthReturnEnd;
      if(fw){
        const expanded=V.clampViewport(win.domain,Math.min(next.viewStart,fw.minStart-2*D.DAY),Math.max(next.viewEnd,fw.maxEnd+2*D.DAY));
        next={...next,viewStart:expanded.start,viewEnd:expanded.endExclusive};
      }
      state=next;
      update(true);
    }
    function renderRelaxNotice() {
      const box=$("filter-relax-notice");
      if(!box)return;
      box.replaceChildren();
      if(lastRelaxedFilter){
        box.hidden=false;
        box.append(el("span","",lastRelaxedFilter.message));
        const undoBtn=button("text-button activity-expand-btn","이전 조건으로 되돌리기",()=>{
          const prev=lastRelaxedFilter.prevState;
          lastRelaxedFilter=null;
          cancelGestures();
          state={...state,...prev};
          update(true);
        });
        box.append(undoBtn);
        return;
      }
      if(state.unmatchedBroadcastKey){
        box.hidden=false;
        box.append(el("span","","요청한 방송은 최근 1년 기간 탐색 범위 밖의 이전 기록입니다. 상단의 ‘기록 찾기 · 달력’에서 전체 기록을 확인할 수 있습니다."));
        return;
      }
      const caps = recCaps();
      if (library && caps.overall === "none" && model.catalog.length > 0) {
        box.hidden = false;
        box.append(el("span", "", "조회수·반응 통계 등 추천 선별 근거가 아직 없어 기간 전체 영상을 표시합니다. 날짜·월·게임·활동 필터로 탐색할 수 있습니다."));
        return;
      }
      if (library && !state.allRecords && caps.overall === "content") {
        box.hidden = false;
        box.append(el("span", "", "반응 통계 대신 방송 내용·주요 회차 근거로 선별한 추천 영상을 표시합니다."));
        return;
      }
      box.hidden=true;
    }
    function scopeLabel() {
      const customRw = V.hasCustomReplayWeight(state) ? `다시보기 가중치 ${state.replayWeight}` : "";
      const customYw = V.hasCustomEditWeight(state) ? `유튜브 가중치 ${state.youtubeWeight}` : "";
      const kindLbl = state.videoKind === "youtube_edit"
        ? "YouTube 편집본"
        : (state.videoKind === "youtube_short" ? "YouTube 쇼츠" : (unifiedReplayOnly ? "원본 다시보기" : ""));
      return [state.monthScope ? Number(state.monthScope.slice(5))+"월" : "", cleanServerText(model.eventMap.get(state.event)?.title.split(" · ")[0]), state.category?V.categoryLabel(state.category):"", kindLbl, state.search?`‘${state.search}’`:"", customRw, customYw].filter(Boolean).join(" · ");
    }
    const storyRulesObj = model.channelPack?.taxonomy?.storyActivityRules && typeof model.channelPack.taxonomy.storyActivityRules === "object"
      ? model.channelPack.taxonomy.storyActivityRules : {};
    const COLLECTION_STORY_IDS = Array.isArray(model.channelPack?.taxonomy?.timelineStoryEventIds)
      ? model.channelPack.taxonomy.timelineStoryEventIds
      : Object.keys(storyRulesObj);
    const primaryStoryEntry = Object.entries(storyRulesObj).find(([, r]) => r?.isPrimaryStory) || null;
    const primaryStoryId = primaryStoryEntry?.[0] || (!library && COLLECTION_STORY_IDS[0]) || "";
    const primaryStoryCategory = primaryStoryEntry?.[1]?.category || "";
    const primaryStoryShort = primaryStoryEntry?.[1]?.shortLabel || "스토리";
    const hiddenStoryGameCats = new Set(
      Object.values(storyRulesObj).filter(r => r?.hideCategoryFromGenericGameChips && r?.category).map(r => r.category)
    );
    const storyRuleForBroadcast = (b = null) => {
      const evs = Array.isArray(b?.eventIds) ? b.eventIds : [];
      for (const id of evs) {
        if (!storyRulesObj[id] && !COLLECTION_STORY_IDS.includes(id)) continue;
        if (storyRulesObj[id] && V.storyRuleMatchesBroadcast && !V.storyRuleMatchesBroadcast(b, id, storyRulesObj[id], model.channelPack)) continue;
        return { id, ...storyRulesObj[id] };
      }
      return null;
    };
    const decorateStoryTitle = (copy, rawClean, b = null) => {
      if (!copy?.isWutheringStory) return rawClean;
      const sl = storyRuleForBroadcast(b)?.shortLabel || primaryStoryShort || "";
      if (!sl || sl === "스토리") return rawClean;
      return rawClean.startsWith(sl) ? rawClean : `${sl} · ${rawClean}`;
    };
    function itemHighlightTier(type, { viewCount = 0, likeCount = 0, editWeight = 0, edit = null, broadcast = null, isKey = false, isStory = false } = {}) {
      const effYwHit = V.hasCustomEditWeight(state)
        ? Math.max(20, (V.effectiveEditWeight ? V.effectiveEditWeight(state, win?.viewport?.days) : state.youtubeWeight) - 10)
        : null;
      if (type === "short") {
        const tier = edit && V.shortHitTier
          ? V.shortHitTier(edit, effYwHit)
          : (editWeight >= 84 ? "mega" : (editWeight >= 68 ? "hit" : ""));
        if (tier === "mega") return { tier: "mega", label: "🔥 화제" };
        if (tier === "hit") return { tier: "hit", label: "인기" };
        return { tier: "", label: "" };
      }
      if (type === "edit") {
        if (library && edit && !V.hasEditPopularitySignal?.(edit)) {
          if (V.isContentCuratedEdit?.(edit)) return { tier: "hit", label: "주요" };
          return isStory ? { tier: "story", label: "스토리" } : { tier: "", label: "" };
        }
        const tier = edit && V.editHitTier
          ? V.editHitTier(edit, effYwHit)
          : (editWeight >= 78.0 ? "mega" : (editWeight >= 60.0 ? "hit" : ""));
        if (tier === "mega") return { tier: "mega", label: "🔥 화제" };
        if (tier === "hit") return { tier: "hit", label: "인기" };
        if (isStory) return { tier: "story", label: "스토리" };
        return { tier: "", label: "" };
      }
      if (library && broadcast && !V.hasBroadcastPopularitySignal?.(broadcast)) {
        if (V.isContentCuratedBroadcast?.(broadcast)) return { tier: "hit", label: "주요" };
        return isStory ? { tier: "story", label: "스토리" } : { tier: "", label: "" };
      }
      const effRw = V.hasCustomReplayWeight(state)
        ? (V.effectiveReplayCutoff && win?.viewport?.days
          ? V.effectiveReplayCutoff(state, win.viewport.days)
          : (V.replayScoreThreshold ? V.replayScoreThreshold(state.replayWeight) : state.replayWeight))
        : null;
      const tier = broadcast && V.replayHitTier
        ? V.replayHitTier(broadcast, effRw)
        : (isKey ? "hit" : "");
      if (tier === "mega") return { tier: "mega", label: "🔥 화제" };
      if (tier === "hit") return { tier: "hit", label: "인기" };
      if (isStory) return { tier: "story", label: "스토리" };
      return { tier: "", label: "" };
    }
    let cachedAnnualCatFacets = null, cachedTopicRankings = null;
    function annualCategoryFacets() {
      if (!cachedAnnualCatFacets) {
        const annWin = V.windowFor(model, { viewStart: model.domain.start, viewEnd: model.domain.endExclusive, monthScope: "", category: "", event: "", search: "", videoKind: "", playableOnly: false, allRecords: true });
        cachedAnnualCatFacets = V.categoryFacetCounts(data, model, collectedEdits(), annWin, { category: "", event: "", search: "", videoKind: "", playableOnly: false, monthScope: "" });
      }
      return cachedAnnualCatFacets;
    }
    function getTopicRankings() {
      if (!cachedTopicRankings) {
        const allEdits = collectedEdits();
        const facets = annualCategoryFacets();
        const storySet = new Set(COLLECTION_STORY_IDS);
        const topicGroup = ev => V.classifyTopicGroup
          ? (library ? activityKinds.get(ev.id) || V.classifyTopicGroup(ev, model) : V.classifyTopicGroup(ev))
          : (storySet.has(ev.id) ? "story" : "server_tournament");
        const serverTournamentEvents = model.events.filter(ev => !ev.isSuppressedMicroCollab && topicGroup(ev) === "server_tournament");
        const collabEvents = model.events.filter(ev => !ev.isSuppressedMicroCollab && topicGroup(ev) === "collab");
        const storyEvents = model.events.filter(ev => !ev.isSuppressedMicroCollab && topicGroup(ev) === "story");
        const rankedActivities = V.rankActivitiesByPopularity(serverTournamentEvents, model, allEdits);
        const rankedCollabs = V.rankActivitiesByPopularity(collabEvents, model, allEdits);
        const rankedStories = V.rankActivitiesByPopularity(storyEvents, model, allEdits);
        const gameCats = model.categories.filter(c => !hiddenStoryGameCats.has(c));
        const rankedGames = V.rankCategoriesByPopularity(gameCats, model, allEdits, facets);
        const otherEvents = model.events.filter(ev => ["watchparty","event"].includes(topicGroup(ev)));
        const rankedOthers = V.rankActivitiesByPopularity(otherEvents, model, allEdits);
        cachedTopicRankings = { rankedActivities, rankedCollabs, rankedStories, rankedOthers, rankedGames };
      }
      return cachedTopicRankings;
    }
    function selectCategoryFilter(cat, { toggle = true, resetVersionMode = false } = {}) {
      lastRelaxedFilter = null;
      cancelGestures();
      if (resetVersionMode) {
        unifiedReplayOnly = false;
        state.replayOnly = false;
        mapKeyKind = "all";
        quickKindMode = "all";
      }
      focusedStandaloneEdit = null;
      prevSortBeforeActivity = null;
      prevViewportBeforeActivity = null;
      chronoMerged = false;
      const clearing = !cat || (toggle && state.category === cat);
      if (clearing) {
        state = { ...state, category: "", playMode: "", explicitSelected: false, focusedVideo: "", ...(resetVersionMode ? { videoKind: "" } : {}) };
        explicitSceneSelected = false;
        state = ensureVersionModeFitsScope(state);
        update(true);
        return;
      }
      let next = {
        ...V.presetViewport(data, state, 12),
        category: cat,
        playMode: "",
        event: "",
        search: "",
        sceneOnly: false,
        monthScope: "",
        ...(resetVersionMode ? { videoKind: "" } : {}),
        playableOnly: false,
        allRecords: Boolean((V.exitMonthScope ? V.exitMonthScope(state) : state).allRecords),
        explicitSelected: false,
        focusedVideo: ""
      };
      delete next.monthReturnAllRecords;
      delete next.monthReturnStart;
      delete next.monthReturnEnd;
      explicitSceneSelected = false;
      state = ensureVersionModeFitsScope(next);
      update(true);
    }
    function toggleServerCollection(ev) {
      unifiedReplayOnly = false;
      state.replayOnly = false;
      mapKeyKind = "all";
      quickKindMode = "all";
      state = { ...state, videoKind: "" };
      setEvent(ev.id);
    }
    function toggleGameCollection(cat) {
      selectCategoryFilter(cat, { toggle: true, resetVersionMode: true });
    }
    function renderTopicCollections() {
      const serverBox = $("server-collections"), collabBox = $("collab-collections"), storyBox = $("story-collections"), gameBox = $("game-collections");
      const { rankedActivities, rankedCollabs, rankedStories, rankedOthers, rankedGames } = getTopicRankings();
      let otherBox = $("other-collections");
      if (!otherBox && library && gameBox && rankedOthers.some(item => item.totalCount)) {
        const row = el("div", "collection-row");
        otherBox = el("div", "collection-pills");
        otherBox.id = "other-collections";
        otherBox.setAttribute("role", "group");
        otherBox.setAttribute("aria-label", "주력 시즌 · 같이보기 · 기타 활동 모아보기");
        row.append(el("span", "collection-label", "주력 시즌 · 기타"), otherBox);
        gameBox.closest(".collection-row").before(row);
      }
      if (otherBox) {
        otherBox.replaceChildren();
        for (const { ev, totalCount } of rankedOthers) {
          if (!totalCount) continue;
          const label = cleanServerText(ev.title.split(" · ")[0]);
          const btn = button("collection-pill", null, () => toggleServerCollection(ev));
          btn.dataset.collectionEvent = ev.id;
          btn.setAttribute("aria-pressed", String(state.event === ev.id));
          btn.append(el("span", "collection-pill-name", label), el("span", "collection-pill-count", String(totalCount)));
          otherBox.append(btn);
        }
      }
      if (serverBox) {
        serverBox.replaceChildren();
        const visibleActivities = rankedActivities.filter(({ ev, totalCount, isMinor }) => totalCount && (!isMinor || state.event === ev.id));
        let shownActivities = visibleActivities;
        if (!serverPillsExpanded && visibleActivities.length > 8) {
          shownActivities = visibleActivities.slice(0, 8);
          if (state.event && !shownActivities.some(x => x.ev.id === state.event)) {
            const activeItem = visibleActivities.find(x => x.ev.id === state.event);
            if (activeItem) shownActivities = [...shownActivities.slice(0, 7), activeItem];
          }
        }
        for (const { ev, totalCount } of shownActivities) {
          const label = cleanServerText(ev.title.split(" · ")[0]);
          const btn = button("collection-pill" + (ev.activityType === "server" ? " is-server" : " is-tournament"), null, () => toggleServerCollection(ev));
          btn.setAttribute("aria-pressed", String(state.event === ev.id));
          btn.dataset.collectionEvent = ev.id;
          btn.append(el("span", "collection-pill-name", label), el("span", "collection-pill-count", String(totalCount)));
          serverBox.append(btn);
        }
        if (visibleActivities.length > 8) {
          const hiddenCount = visibleActivities.length - shownActivities.length;
          const moreBtn = button("collection-pill is-more-toggle", serverPillsExpanded ? "접기" : `+${hiddenCount}개 더보기`, () => {
            serverPillsExpanded = !serverPillsExpanded;
            renderTopicCollections();
          });
          moreBtn.setAttribute("aria-expanded", String(serverPillsExpanded));
          serverBox.append(moreBtn);
        }
      }
      if (collabBox) {
        collabBox.replaceChildren();
        const visibleCollabs = rankedCollabs.filter(({ ev, totalCount, isMinor }) =>
          totalCount && (!isMinor || state.event === ev.id || Boolean(V.isCanonicalCollabEvent?.(ev.id)))
        );
        let shownCollabs = visibleCollabs;
        if (!collabPillsExpanded && visibleCollabs.length > 8) {
          shownCollabs = visibleCollabs.slice(0, 8);
          if (state.event && !shownCollabs.some(x => x.ev.id === state.event)) {
            const activeItem = visibleCollabs.find(x => x.ev.id === state.event);
            if (activeItem) shownCollabs = [...shownCollabs.slice(0, 7), activeItem];
          }
        }
        for (const { ev, totalCount } of shownCollabs) {
          const label = cleanServerText(ev.title.split(" · ")[0]);
          const btn = button("collection-pill is-collab", null, () => toggleServerCollection(ev));
          btn.setAttribute("aria-pressed", String(state.event === ev.id));
          btn.dataset.collectionEvent = ev.id;
          btn.append(el("span", "collection-pill-name", label), el("span", "collection-pill-count", String(totalCount)));
          collabBox.append(btn);
        }
        if (visibleCollabs.length > 8) {
          const hiddenCount = visibleCollabs.length - shownCollabs.length;
          const moreBtn = button("collection-pill is-more-toggle", collabPillsExpanded ? "접기" : `+${hiddenCount}개 더보기`, () => {
            collabPillsExpanded = !collabPillsExpanded;
            renderTopicCollections();
          });
          moreBtn.setAttribute("aria-expanded", String(collabPillsExpanded));
          collabBox.append(moreBtn);
        }
      }
      const storyHubHref = D.externalUrl(model.channelPack?.streamer?.storyHubUrl || "");
      if (storyBox) {
        storyBox.replaceChildren();
        for (const { ev, totalCount } of rankedStories) {
          if (!totalCount) continue;
          const sid = ev.id;
          const label = cleanServerText(ev.title.split(" · ")[0]);
          const pillCls = storyRulesObj[sid]?.pillClass ? ` ${storyRulesObj[sid].pillClass}` : "";
          const btn = button("collection-pill is-story" + pillCls, null, () => toggleServerCollection(ev));
          btn.setAttribute("aria-pressed", String(state.event === ev.id));
          btn.dataset.collectionEvent = ev.id;
          btn.append(el("span", "collection-pill-name", label), el("span", "collection-pill-count", String(totalCount)));
          storyBox.append(btn);
        }
        if (storyHubHref) {
          const hubLink = link(storyHubHref, "", "collection-pill is-story-hub");
          if (hubLink) {
            hubLink.append(icon("story", "tiny"), el("span", "collection-pill-name", "스토리 ↗"));
            hubLink.setAttribute("aria-label", "스토리 연표 (새 탭)");
            storyBox.append(hubLink);
          }
        }
      }
      if (gameBox) {
        gameBox.replaceChildren();
        const visibleGames = rankedGames.filter(r => r.annualCount >= 2 && (!r.isMinor || state.category === r.cat));
        let shownGames = visibleGames;
        if (!gamePillsExpanded && visibleGames.length > 10) {
          shownGames = visibleGames.slice(0, 10);
          if (state.category && !shownGames.some(x => x.cat === state.category)) {
            const activeGame = visibleGames.find(x => x.cat === state.category);
            if (activeGame) shownGames = [...shownGames.slice(0, 9), activeGame];
          }
        }
        for (const { cat, annualCount } of shownGames) {
          const label = displayCategoryName(cat);
          const btn = button("collection-pill is-game", null, () => toggleGameCollection(cat));
          btn.setAttribute("aria-pressed", String(state.category === cat));
          btn.dataset.collectionCategory = cat;
          btn.append(el("span", "collection-pill-name", label), el("span", "collection-pill-count", String(annualCount)));
          gameBox.append(btn);
        }
        if (visibleGames.length > 10) {
          const hiddenCount = visibleGames.length - shownGames.length;
          const moreBtn = button("collection-pill is-more-toggle", gamePillsExpanded ? "접기" : `+${hiddenCount}개 더보기`, () => {
            gamePillsExpanded = !gamePillsExpanded;
            renderTopicCollections();
          });
          moreBtn.setAttribute("aria-expanded", String(gamePillsExpanded));
          gameBox.append(moreBtn);
        }
      }
      const topicContainer = $("topic-collections");
      const collectionBoxes = [serverBox, collabBox, storyBox, otherBox, gameBox];
      let visibleCollectionRows = 0;
      for (const box of collectionBoxes) {
        if (!box) continue;
        const rowEl = box.closest(".collection-row");
        const isEmpty = box.childElementCount === 0;
        if (rowEl) rowEl.hidden = isEmpty;
        if (!isEmpty) visibleCollectionRows += 1;
      }
      if (topicContainer) {
        topicContainer.hidden = visibleCollectionRows === 0;
        const activeTopic = topicContainer.querySelector('[aria-pressed="true"] .collection-pill-name');
        $("topic-toggle").textContent = activeTopic ? "주제별 모아보기 · " + activeTopic.textContent : "주제별 모아보기";
        const wrapEl = topicContainer.closest(".topic-collections-wrap");
        if (wrapEl) wrapEl.hidden = visibleCollectionRows === 0;
      }
    }
    function applyReplayWeight(rawValue) {
      cancelGestures();
      const clampedRw = Math.max(V.MIN_PERIOD_KEY_WEIGHT || 25, V.normalizeKeyWeight(rawValue, V.DEFAULT_REPLAY_KEY_WEIGHT));
      state = { ...state, replayWeight: clampedRw, customReplayWeight: true, allRecords: false, explicitSelected: false };
      unifiedVisibleLimit = 64;
      update(false);
    }
    function applyYoutubeWeight(rawValue) {
      cancelGestures();
      const clampedYw = Math.max(V.MIN_PERIOD_KEY_WEIGHT || 25, V.normalizeKeyWeight(rawValue, V.DEFAULT_EDIT_KEY_WEIGHT));
      state = { ...state, youtubeWeight: clampedYw, customYoutubeWeight: true, allRecords: false, explicitSelected: false };
      unifiedVisibleLimit = 64;
      update(false);
    }
    function resetKeyWeights() {
      cancelGestures();
      state = { ...state, replayWeight: V.DEFAULT_REPLAY_KEY_WEIGHT, customReplayWeight: false, youtubeWeight: V.DEFAULT_EDIT_KEY_WEIGHT, customYoutubeWeight: false, allRecords: false, explicitSelected: false };
      unifiedVisibleLimit = 64;
      update(true);
    }
    function syncWeightControlsUI() {
      const rw = win.replayWeight;
      const yw = win.youtubeWeight;
      const customRw = V.hasCustomReplayWeight(state), customYw = V.hasCustomEditWeight(state);
      const caps = recCaps();
      const overallNone = library && caps.overall === "none";
      const effectiveAll = isEffectiveAll();
      const editBasis = state.videoKind === "youtube_short" ? caps.shorts : caps.edits;
      const replayHasSlider = !library || caps.replays === "popularity";
      const editHasSlider = !library || editBasis === "popularity";
      const replayMuted = state.videoKind === "youtube_edit" || state.videoKind === "youtube_short";
      const youtubeMuted = unifiedReplayOnly;
      const syncPair = (inputEl, valEl, boxEl, resetEl, weight, isCustom, isMuted, allowSlider = true) => {
        const wStr = String(weight);
        if (inputEl && inputEl.value !== wStr) inputEl.value = wStr;
        if (inputEl) inputEl.disabled = !allowSlider || effectiveAll;
        if (valEl) valEl.textContent = wStr;
        if (inputEl) inputEl.setAttribute("aria-valuetext", wStr);
        if (boxEl) {
          boxEl.hidden = !allowSlider;
          if (library) boxEl.title = "오른쪽으로 갈수록 높은 점수의 추천 영상만 표시 (25–95)";
          boxEl.classList.toggle("is-custom", isCustom);
          boxEl.classList.toggle("is-muted", isMuted);
        }
        if (resetEl) resetEl.hidden = !allowSlider || !isCustom;
      };
      const scopeBtns = document.querySelectorAll("#period-scope-switch [data-scope-mode]");
      for (const b of scopeBtns) {
        const mode = b.dataset.scopeMode;
        if (overallNone && mode === "recommended") {
          b.disabled = true;
          b.setAttribute("aria-disabled", "true");
          b.setAttribute("aria-pressed", "false");
          b.title = "조회수·반응 통계 또는 내용 선별 근거가 아직 없어 기간 전체 영상을 표시합니다";
        } else {
          b.disabled = false;
          b.removeAttribute("aria-disabled");
          b.setAttribute("aria-pressed", String(mode === "all" ? effectiveAll : !effectiveAll));
          b.title = mode === "all"
            ? "추천 가중치와 무관하게 선택한 기간 내 전체 영상·방송 탐색"
            : (caps.overall === "content" ? "방송 내용·주요 회차 근거 기반 추천 영상" : "반응·가중치 기준 추천 선별 영상");
        }
      }
      if ($("key-weight-controls")) {
        const hideBar = overallNone || (!replayHasSlider && !editHasSlider);
        const mapOnlyScope = Boolean(effectiveAll && !V.hasContentScope(state));
        $("key-weight-controls").hidden = hideBar;
        $("key-weight-controls").classList.toggle("is-muted", effectiveAll && !mapOnlyScope);
        $("key-weight-controls").classList.toggle("is-map-only-scope", mapOnlyScope);
        $("key-weight-controls").title = mapOnlyScope
          ? "현재 목록은 기간 전체 표시 중 · 지도 핵심 영상에 적용되며 슬라이더 조절 시 목록도 추천 선별로 전환됩니다"
          : "추천 선별 기준 가중치 (높을수록 핵심 영상만 선별)";
      }
      syncPair($("replay-weight-input"), $("replay-weight-value"), $("replay-weight-box"), null, rw, customRw, replayMuted || effectiveAll, replayHasSlider);
      syncPair($("youtube-weight-input"), $("youtube-weight-value"), $("youtube-weight-box"), null, yw, customYw, youtubeMuted || effectiveAll, editHasSlider);
      if ($("weight-reset-btn")) {
        $("weight-reset-btn").hidden = overallNone || (!(customRw && replayHasSlider) && !(customYw && editHasSlider) && !state.allRecords);
      }
      syncPair($("list-replay-weight-input"), $("list-replay-weight-value"), $("list-replay-weight-box"), $("list-replay-weight-reset"), rw, customRw, replayMuted || effectiveAll, replayHasSlider && !effectiveAll);
      syncPair($("list-youtube-weight-input"), $("list-youtube-weight-value"), $("list-youtube-weight-box"), $("list-youtube-weight-reset"), yw, customYw, youtubeMuted || effectiveAll, editHasSlider && !effectiveAll);
    }
    function renderFilters() {
      eventCombo.sync(state.event,cleanServerText(model.eventMap.get(state.event)?.title.split(" · ")[0]||""));
      categoryCombo.sync(state.category,state.category?V.categoryLabel(state.category):"");
      if (!composingSearch && !searchFrame && $("search").value !== state.search) $("search").value = state.search;
      syncWeightControlsUI();
      $("scene-filter").setAttribute("aria-pressed",String(state.sceneOnly));
      const baseForSceneCount=rows.length?rows:win.keys.filter(b=>(!state.category||V.hasCategory(b,state.category))&&(!state.event||(b.eventIds||[]).includes(state.event)));
      $("scene-filter-count").textContent=baseForSceneCount.filter(b=>V.scenes(b).length).length;
      for(const b of document.querySelectorAll("[data-sort]"))b.setAttribute("aria-pressed",String(b.dataset.sort===state.sort));
      const hasShorts=collectedShorts().length>0;
      const hasEdits=collectedEdits().length>0;
      const activeKindChip=state.videoKind==="youtube_short"?"youtube_short":(state.videoKind==="youtube_edit"?"youtube_edit":unifiedReplayOnly?"replay":"");
      for(const chip of document.querySelectorAll("#unified-kind-chips [data-u-kind]")){
        if(chip.dataset.uKind==="youtube_short")chip.hidden=!hasShorts;
        else if(chip.dataset.uKind==="youtube_edit")chip.hidden=!hasEdits&&activeKindChip!=="youtube_edit";
        chip.setAttribute("aria-pressed",String(chip.dataset.uKind===activeKindChip));
      }
      renderTopicCollections();
      const box=$("active-filter"),label=scopeLabel();box.hidden=!label;box.replaceChildren();
      if(label)box.append(el("span","sr-only",label),button("","필터 해제",()=>{cancelGestures();unifiedReplayOnly=false;mapKeyKind="all";quickKindMode="all";clearScope(true);unifiedVisibleLimit=64;update(true);$("search").focus();}));
      const scopeRecBtn=$("scope-recommended-btn"),scopeAllBtn=$("scope-all-btn");
      if(scopeRecBtn&&scopeAllBtn){
        const allEd=collectedActiveVideos();
        const isShortMode=state.videoKind==="youtube_short";
        const edRes=isShortMode?shortsForCurrentScope(allEd):editsForCurrentScope(allEd);
        const keyReplayCount=win.candidates.filter(b=>V.isSurfacedKeyBroadcast(b,V.effectiveReplayCutoff(state,win?.viewport?.days))).length;
        const allReplayCount=win.candidates.length;
        const keyEditCount=edRes.scopedKeys?edRes.scopedKeys.length:edRes.scopedAll.length;
        const allEditCount=edRes.scopedAll.length;
        const recTotal=(state.videoKind==="youtube_edit"||isShortMode?0:keyReplayCount)+(unifiedReplayOnly?0:keyEditCount);
        const allTotal=(state.videoKind==="youtube_edit"||isShortMode?0:allReplayCount)+(unifiedReplayOnly?0:allEditCount);
        scopeRecBtn.setAttribute("aria-pressed",String(!isEffectiveAll()));
        scopeAllBtn.setAttribute("aria-pressed",String(isEffectiveAll()));
        if($("scope-recommended-count"))$("scope-recommended-count").textContent=String(recTotal);
        if($("scope-all-count"))$("scope-all-count").textContent=String(allTotal);
      }
      const mergeBtn=$("chrono-merge-btn");
      if(mergeBtn)mergeBtn.setAttribute("aria-pressed",String(Boolean(chronoMerged)));
      const recapBar=$("recap-month-bar");
      if(recapBar){
        recapBar.replaceChildren();
        const months=[];
        let cursor=D.monthStart(win.domain.start);
        while(cursor<win.domain.endExclusive&&months.length<16){
          const d=new Date(cursor);
          const isoM=`${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,"0")}`;
          const mNum=d.getUTCMonth()+1;
          months.push({isoM,label:`${mNum}월`,full:`${d.getUTCFullYear()}년 ${mNum}월`});
          d.setUTCMonth(d.getUTCMonth()+1);
          cursor=d.getTime();
        }
        const curPreset=V.currentPreset(data,state);
        const isFullYear=curPreset===12&&!state.monthScope;
        const fullBtn=button("recap-nav-btn","전체 1년",()=>{cancelGestures();state=V.presetViewport(data,state,12);update(true);});
        fullBtn.setAttribute("aria-pressed",String(isFullYear));
        recapBar.append(fullBtn);
        const endYear=win.domain.endDate.slice(0,4);
        const h1Start=D.day(`${endYear}-01-01`),h1End=D.day(`${endYear}-07-01`);
        if(h1Start>=win.domain.start-D.DAY&&h1Start<win.domain.endExclusive){
          const isH1=!state.monthScope&&Math.abs(state.viewStart-h1Start)<2*D.DAY&&Math.abs(state.viewEnd-h1End)<2*D.DAY;
          const h1Btn=button("recap-nav-btn","상반기",()=>{cancelGestures();const base=V.exitMonthScope?V.exitMonthScope(state):state;const vp=V.clampViewport(win.domain,h1Start,h1End,D.DAY);state={...base,monthScope:"",viewStart:vp.start,viewEnd:vp.endExclusive};update(true);});
          h1Btn.setAttribute("aria-pressed",String(isH1));
          const h2Start=D.day(`${endYear}-07-01`),h2End=win.domain.endExclusive;
          const isH2=!state.monthScope&&Math.abs(state.viewStart-h2Start)<2*D.DAY&&Math.abs(state.viewEnd-h2End)<2*D.DAY;
          const h2Btn=button("recap-nav-btn","하반기",()=>{cancelGestures();const base=V.exitMonthScope?V.exitMonthScope(state):state;const vp=V.clampViewport(win.domain,h2Start,h2End,D.DAY);state={...base,monthScope:"",viewStart:vp.start,viewEnd:vp.endExclusive};update(true);});
          h2Btn.setAttribute("aria-pressed",String(isH2));
          recapBar.append(h1Btn,h2Btn);
        }
        recapBar.append(el("span","recap-bar-sep"));
        const curMIdx=state.monthScope?months.findIndex(m=>m.isoM===state.monthScope):-1;
        const prevMBtn=button("recap-nav-btn is-step","◀",()=>{
          if(curMIdx>0)setMonth(months[curMIdx-1].isoM);
          else if(months.length)setMonth(months[0].isoM);
        });
        prevMBtn.setAttribute("aria-label","이전 달로 이동");
        prevMBtn.disabled=curMIdx===0;
        recapBar.append(prevMBtn);
        for(const m of months){
          const mb=button("recap-nav-btn",m.label,()=>setMonth(m.isoM));
          mb.setAttribute("aria-pressed",String(state.monthScope===m.isoM));
          mb.setAttribute("aria-label",`${m.full} 정주행`);
          mb.title=`${m.full} 보기`;
          recapBar.append(mb);
        }
        const nextMBtn=button("recap-nav-btn is-step","▶",()=>{
          if(curMIdx>=0&&curMIdx<months.length-1)setMonth(months[curMIdx+1].isoM);
          else if(months.length)setMonth(months[months.length-1].isoM);
        });
        nextMBtn.setAttribute("aria-label","다음 달로 이동");
        nextMBtn.disabled=curMIdx>=0&&curMIdx===months.length-1;
        recapBar.append(nextMBtn);
        const rndBtn=button("recap-nav-btn is-random","🎲 랜덤 추억",triggerRandomMemory);
        rndBtn.title="핵심 방송·하이라이트 중 랜덤 추억 뽑기 (단축키 R)";
        recapBar.append(el("span","recap-bar-sep"),rndBtn);
      }
      const activeStoryHubUrl=D.externalUrl(model.channelPack?.streamer?.storyHubUrl||"");
      if (activeStoryHubUrl && ((primaryStoryId && state.event === primaryStoryId) || (primaryStoryCategory && state.category === primaryStoryCategory))) {
        const hubUrl=D.externalUrl(displayCopy.resolveElioStory?.({unitIds:[]})?.workUrl||activeStoryHubUrl);
        if(hubUrl){
          const hub=link(hubUrl,"스토리 ↗","topic-elio-hub-link");
          if(hub){hub.prepend(icon("story","tiny"));box.append(hub);box.hidden=false;}
        }
      }
    }
    function renderActivityContext() {
      const box=$("map-feedback");
      if(!box)return;
      box.replaceChildren();
      const event=model.eventMap.get(state.event);
      const q=(state.search||"").trim();
      const toolbarReset = $("toolbar-filter-reset");
      const activeScopeText = scopeLabel();
      const hasToolbarFilter = Boolean(picksOnlyFilter || event || state.category || q || state.monthScope || state.playMode || state.videoKind || unifiedReplayOnly || state.playableOnly || state.sceneOnly);
      if (toolbarReset) {
        toolbarReset.replaceChildren();
        toolbarReset.hidden = !hasToolbarFilter;
        if (hasToolbarFilter) {
          const resetLbl = picksOnlyFilter ? "⭐ 결산 픽 모아보기" : activeScopeText;
          if (resetLbl) toolbarReset.append(el("span", "toolbar-filter-reset-label", resetLbl));
          toolbarReset.append(button("toolbar-filter-reset-btn", picksOnlyFilter ? "픽 모아보기 해제 ×" : "필터 해제 ×", () => {
            cancelGestures();
            if (picksOnlyFilter) {
              picksOnlyFilter = false;
              renderRecapPicksTray();
              renderActivityContext();
              renderList();
              return;
            }
            unifiedReplayOnly = false;
            mapKeyKind = "all";
            quickKindMode = "all";
            clearScope(true);
            update(true);
          }));
        }
      }
      if(!event&&!state.category&&!q){
        box.hidden=true;
        return;
      }
      box.hidden=false;
      const allEdits=collectedEdits();
      const {scopedAll}=editsForCurrentScope(allEdits);
      const actions=el("div","activity-banner-actions");
      if(event){
        const title=cleanServerText(event.title.split(" · ")[0]);
        box.setAttribute("aria-label",title+" 활동 요약");
        box.append(el("strong","activity-banner-title",title));
        const allEventBroadcasts=model.catalog.filter(b=>(b.eventIds||[]).includes(event.id)).sort((a,b)=>a.time-b.time);
        const eCount=allEdits.filter(e=>V.editMatchesScope(e,model,{event:event.id,category:"",search:"",monthScope:"",videoKind:"",playableOnly:false})).length;
        const dates=[...new Set(allEventBroadcasts.map(b=>b.time))].sort((a,b)=>a-b);
        let spanText="";
        if(event.ranges?.length===1&&!event.ranges[0].single){
          spanText=V.dateRangeLabel(event.ranges[0].start,event.ranges[0].end);
        }else if(dates.length&&dates.length<=4){
          spanText=dates.map(dateLabel).join(" · ");
        }else if(dates.length>4){
          spanText=`${dateLabel(dates[0])} – ${dateLabel(dates.at(-1))} (${dates.length}일 진행)`;
        }else if(event.ranges?.length){
          spanText=`${V.dateRangeLabel(event.ranges[0].start,event.ranges.at(-1).end)} (${event.ranges.length}회)`;
        }
        const countText=[allEventBroadcasts.length?`다시보기 ${allEventBroadcasts.length}편`:"",eCount?`유튜브 ${eCount}편`:""].filter(Boolean).join(" · ");
        const metaParts=[spanText,countText].filter(Boolean).join(" · ");
        if(metaParts)box.append(el("span","activity-scope-summary",metaParts));
        const scope=V.activityScope(event);
        const hasSecondary=(event.participations||[]).some(p=>!p.isActualParticipation);
        if(hasSecondary&&scope.roleSummary){
          box.append(el("span","activity-scope-summary is-roles",scope.roleSummary));
        }
        const memberTimes=allEventBroadcasts.map(b=>b.time);
        const allStarts=[...(event.ranges||[]).map(r=>r.start),...memberTimes].filter(Number.isFinite);
        const allEnds=[...(event.ranges||[]).map(r=>r.end+D.DAY),...memberTimes.map(t=>t+D.DAY)].filter(Number.isFinite);
        const minStart=allStarts.length?Math.min(...allStarts):win.viewport.start;
        const maxEnd=allEnds.length?Math.max(...allEnds):win.viewport.endExclusive;
        const clipsRange=allStarts.length&&allEnds.length&&(minStart<win.viewport.start||maxEnd>win.viewport.endExclusive);
        if(rows.length<allEventBroadcasts.length){
          actions.append(button("text-button activity-expand-btn",`전체 회차 ${allEventBroadcasts.length}편 보기`,()=>expandActivityAll(event)));
        }
        if(win.viewport.days<win.domain.days-10){
          actions.append(button("text-button activity-expand-btn","1년 전체 범위로 보기",()=>{
            cancelGestures();
            state=V.presetViewport(data,state,12);
            update(true);
          }));
        }
        const activeStoryHubUrl = D.externalUrl(model.channelPack?.streamer?.storyHubUrl || "");
        if (primaryStoryId && event.id === primaryStoryId && activeStoryHubUrl) {
          const hubUrl = D.externalUrl(displayCopy.resolveElioStory?.({ unitIds: [] })?.workUrl || activeStoryHubUrl);
          if(hubUrl){
            const hub=link(hubUrl,"스토리 ↗","topic-elio-hub-link");
            if(hub){hub.prepend(icon("story","tiny"));actions.append(hub);}
          }
        }
      }else{
        const parts=[state.category?V.categoryLabel(state.category):"",q?`‘${q}’`:""].filter(Boolean).join(" · ");
        box.setAttribute("aria-label",parts+" 필터 요약");
        box.append(el("strong","activity-banner-title",parts));
        const playableRowCount=rows.filter(b=>(b.links?.vod?.matchStatus==="verified")||(b.links?.youtubeReplays||[]).some(r=>r.matchStatus!=="held"&&isEligibleReplay(r,b))).length;
        const counts=[playableRowCount?`다시보기 ${playableRowCount}편`:"",scopedAll.length?`유튜브 ${scopedAll.length}편`:""].filter(Boolean).join(" · ");
        if(counts)box.append(el("span","activity-scope-summary",counts));
        if(state.category&&V.isCategoryPlayInBroadcast){
          const catBaseState={...state,playMode:"",allRecords:true};
          const catBaseRows=V.visible(win.candidates,catBaseState,data,model.eventMap);
          const playCnt=catBaseRows.filter(b=>V.isCategoryPlayInBroadcast(b,state.category,model.channelPack,model.eventMap)).length;
          const wpCnt=catBaseRows.length-playCnt;
          if(playCnt>0&&wpCnt>0){
            const pmWrap=el("div","activity-playmode-pills");
            for(const [modeVal,modeLbl] of [["",`전체 ${catBaseRows.length}`],["play",`직접 플레이 ${playCnt}`],["watchparty",`같이보기 ${wpCnt}`]]){
              const pb=button("text-button activity-playmode-pill"+((state.playMode||"")===modeVal?" is-active":""),modeLbl,()=>{
                cancelGestures();
                state={...state,playMode:modeVal,explicitSelected:false,focusedVideo:""};
                update(true);
              });
              pb.setAttribute("aria-pressed",String((state.playMode||"")===modeVal));
              pmWrap.append(pb);
            }
            actions.append(pmWrap);
          }
        }
      }
      actions.append(button("text-button activity-expand-btn","필터 해제 ×",()=>{cancelGestures();unifiedReplayOnly=false;mapKeyKind="all";quickKindMode="all";clearScope(true);update(true);}));
      box.append(actions);
    }
    function setEvent(id,rangeKey="",fromMap=false) {
      lastRelaxedFilter = null;
      cancelGestures();
      const turningOff = state.event === id || !id;
      if (!turningOff && !state.event) {
        prevSortBeforeActivity = state.sort;
        prevViewportBeforeActivity = { start: state.viewStart, end: state.viewEnd };
      }
      state.event = turningOff ? "" : id;
      if(!fromMap){state.explicitSelected=false;state.focusedVideo="";focusedStandaloneEdit=null;}
      if(state.event){
        const fw = V.activityFullWindow ? V.activityFullWindow(model, collectedEdits(), state.event) : null;
        const base = V.exitMonthScope ? V.exitMonthScope(state) : state;
        state={...base,event:state.event,category:"",playMode:"",search:"",sceneOnly:false,monthScope:"",playableOnly:false,allRecords:Boolean(base.allRecords),sort:"oldest"};
        delete state.monthReturnStart;delete state.monthReturnEnd;
        if(fw){
          const span=Math.max(14*D.DAY,(fw.maxEnd-fw.minStart)+4*D.DAY);
          const center=(fw.minStart+fw.maxEnd)/2;
          const view=V.clampViewport(win.domain,center-span/2,center+span/2);
          state={...state,viewStart:view.start,viewEnd:view.endExclusive};
        }
        chronoMerged = true;
      }else{
        if(prevSortBeforeActivity){state.sort=prevSortBeforeActivity;prevSortBeforeActivity=null;}
        if(prevViewportBeforeActivity){const vp=V.clampViewport(win.domain,prevViewportBeforeActivity.start,prevViewportBeforeActivity.end);state={...state,viewStart:vp.start,viewEnd:vp.endExclusive};prevViewportBeforeActivity=null;}
        chronoMerged = false;
      }
      state=ensureVersionModeFitsScope(state);
      update(true);
      const e=model.eventMap.get(state.event);
      if(fromMap){
        const eventTargets=[...$("map-events").querySelectorAll("[data-event]")],replacement=eventTargets.find(n=>n.dataset.event===id&&n.dataset.range===rangeKey)||eventTargets.find(n=>n.dataset.event===id);
        (replacement||$("event-filter")).focus({preventScroll:true});
      }
      announce(`${e?.title||"전체 방송"}, ${rows.length}편`);
    }
    function setMonth(month) {
      cancelGestures();state=V.selectMonth(data,state,month);
      update(true);scroller.focus({preventScroll:true});announce((state.monthScope||"전체 월")+" · "+rows.length+"편");
    }
    function responseReadout(day) {
      if(!day)return;
      const ownerNames=(day.peakBroadcastIds||[]).map(id=>V.title(model.broadcastMap.get(id)||{title:id}));
      const value = day.value === null
        ? (activeChartMeta.mode === "duration" ? (day._uCount ? `방송 시간 미상 · 유튜브 ${day._uCount}편` : "방송 기록 없음") : (activeChartMeta.mode === "count" ? "기록 없음" : "비교 점수 없음"))
        : `${nf.format(day.value)}${activeChartMeta.unit}`;
      $("response-readout").textContent=`${day.date.replaceAll("-",".")} · ${activeChartMeta.basis} ${value}`;
      $("response-readout").title=ownerNames.join(" / ");
      $("response-readout").setAttribute("aria-label",$("response-readout").textContent+(ownerNames.length?" · "+ownerNames.join(" / "):""));
    }
    function setHeatFocus(date, move=false) {
      const targetCell = heatButtons.get(date);
      if (!targetCell) return;
      heatFocus = date;
      if (activeHeatFocusCell && activeHeatFocusCell !== targetCell) activeHeatFocusCell.tabIndex = -1;
      targetCell.tabIndex = 0;
      activeHeatFocusCell = targetCell;
      responseReadout(currentDayMap.get(date) || response?.days.find(d => d.date === date));
      if (move) targetCell.focus();
    }
    function responseTarget(day) {
      return H.ownerTarget(day);
    }
    function showDay(day,trigger) {
      const target=responseTarget(day);
      if(target){
        selectBroadcast(target.id,trigger,"","",true,"",{sourceZone:"map"});
        renderAtlasSpotlight({day});
        return;
      }
      const dateRecords=state.category?[]:archiveByDate.get(day.date)||[];
      const dayTitleSuffix = activeChartMeta.mode === "duration" ? "방송과 방송 시간" : (activeChartMeta.mode === "count" ? "방송과 업로드 기록" : "방송과 종합 점수");
      const root=openMapDetail(day.date.replaceAll("-",".")+" · "+dayTitleSuffix,trigger);
      const daySummaryLine = day.value === null
        ? (activeChartMeta.mode === "score" ? "공통 종합 점수 없음" : "이 날 확인된 기록 요약")
        : (activeChartMeta.mode === "duration"
            ? `이날 확인된 방송 시간 ${nf.format(day.value)}시간`
            : (activeChartMeta.mode === "count"
                ? `이날 방송 ${day._bCount || 0}건 · 유튜브 ${day._uCount || 0}편`
                : `이날 가장 높은 종합 점수 ${nf.format(day.value)}점`));
      root.append(el("p","small-note",daySummaryLine));
      if(!day.broadcasts.length&&!dateRecords.length)root.append(el("p","small-note",state.category?"이날 이 카테고리로 확인된 방송이 없어요.":"확보한 방송 기록이 없습니다. 방송 여부는 미확인입니다."));
      const peakIds=day.peakBroadcastIds||[];
      const ordered=[...day.broadcasts].sort((a,b)=>Number(peakIds.includes(b.id))-Number(peakIds.includes(a.id)));
      for(const b of ordered){
        const row=el("section","day-record");
        row.append(el("h4","",V.title(b)));
        if(scores.has(b.id))row.append(el("p","small-note",scoreBasis+" · "+nf.format(scores.get(b.id).value)+"점"));
        if(model.broadcastMap.has(b.id))row.append(button("text-button","이 방송 자세히",()=>{closeGroup(false);selectBroadcast(b.id,trigger);}));
        row.append(directPlay(b,"secondary-link")||el("p","small-note","다시보기 자료 없음"));
        for(const replay of b.links?.youtubeReplays||[]){
          if(replay.matchStatus==="held"||!isEligibleReplay(replay,b))continue;
          const label=(replay.exactClockVerified||replay.relationScope!=="same_day_shared")?"YouTube 전체 다시보기":"YouTube 다시보기 (같은 날)";
          const a=link(replay,label,"secondary-link");if(a)row.append(a);
          row.append(videoEvidence(replay,label+" 조회·좋아요"));
          if(b.latestOfficialVodObservation?.views!=null)row.append(el("p","small-note",
            "치지직 다시보기 조회 "+nf.format(b.latestOfficialVodObservation.views)+"회"));
        }
        for(const edit of b.links?.edits||[]){
          if(edit.matchStatus==="held")continue;
          const a=link(edit.url,`${editLabel(edit)} · ${edit.title}`,"secondary-link");if(a)row.append(a);
        }
        root.append(row);
      }
      if(dateRecords.length){
        const details=el("details","day-archive-records");
        details.append(el("summary","", "날짜 자료 "+dateRecords.length+"건"));
        for(const record of dateRecords)details.append(el("p","small-note",record.title+" · 원방송 연결 미확인"));
        root.append(details);
      }
      $("group-title").focus({preventScroll:true});
      $("group-panel").scrollIntoView({block:"nearest"});
    }
    function directPlay(b,cls="row-play") {
      const vod=b.links?.vod;
      const accessible=vod?.matchStatus==="verified"&&isAccessibleChzzkVod(vod);
      const a=accessible?link(vod,"",cls+" is-chzzk"+(vod.playbackStatus==="restricted"?" is-age-gated":"")):null;
      if(a){
        const lbl=chzzkActionLabel(vod,"치지직 다시보기");
        a.append(icon("chzzk","platform-icon tiny"),el("span","row-play-label",`${lbl} ↗`));
        a.setAttribute("aria-label",`${viewerCopy(b).title} ${lbl} (새 탭)`);
        a.title=vod.playbackStatus==="restricted"?"연령 확인이 필요한 치지직 다시보기 (새 탭)":"치지직 다시보기 새 탭에서 열기";
      }
      return a;
    }
    function focusKey(control) {
      if(!control||control===document.body)return null;
      if(control.dataset.returnKey)return {control,selector:`[data-return-key="${CSS.escape(control.dataset.returnKey)}"]`};
      if(control.dataset.event&&control.dataset.range)return {control,selector:control.localName+"."+CSS.escape(control.classList[0])+'[data-event="'+CSS.escape(control.dataset.event)+'"][data-range="'+CSS.escape(control.dataset.range)+'"]'};
      for(const key of ["heatmap-date","broadcast-ids","broadcast","scene","event","month"]){
        const value=control.getAttribute("data-"+key);
        if(value)return {control,selector:control.localName+"."+CSS.escape(control.classList[0])+"[data-"+key+'="'+CSS.escape(value)+'"]'};
      }
      return {control};
    }
    function openDetailSheet(trigger, zone = "quick") {
      const source = trigger || document.activeElement;
      const shouldSheet = true;
      const returnKey = source?.dataset?.returnKey || "";
      returnContext = {
        returnKey,
        sourceZone: zone,
        scrollX: window.scrollX,
        scrollY: window.scrollY
      };
      if (source && !panel.contains(source)) returnControl = focusKey(source);
      const backBtn = $("back-to-browse");
      if (backBtn) {
        backBtn.textContent = zone === "quick" ? "← 추천 카드로 돌아가기" : (zone === "map" ? "← 지도로 돌아가기" : "← 목록으로 돌아가기");
      }
      if (shouldSheet) {
        panel.classList.add("is-sheet-open");
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        revealThumbnail($("selected-image"));
        if ($("selection-backdrop")) $("selection-backdrop").hidden = false;
        if ($("selection-sheet-close")) $("selection-sheet-close").hidden = false;
        panel.scrollTop = 0;
        $("selected-title")?.focus({ preventScroll: true });
      } else {
        panel.classList.remove("is-sheet-open");
        panel.removeAttribute("role");
        panel.removeAttribute("aria-modal");
        if ($("selection-backdrop")) $("selection-backdrop").hidden = true;
        if ($("selection-sheet-close")) $("selection-sheet-close").hidden = true;
        $("selected-title")?.focus({ preventScroll: true });
      }
    }
    function closeDetailSheet(restore = true) {
      const wasOpen = panel.classList.contains("is-sheet-open");
      panel.classList.remove("is-sheet-open");
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
      if ($("selection-backdrop")) $("selection-backdrop").hidden = true;
      if ($("selection-sheet-close")) $("selection-sheet-close").hidden = true;
      if (!restore) return;
      const ctx = returnContext;
      if (ctx) {
        requestAnimationFrame(() => {
          window.scrollTo({ left: ctx.scrollX, top: ctx.scrollY, behavior: "auto" });
          const exactTarget = ctx.returnKey ? document.querySelector(`[data-return-key="${CSS.escape(ctx.returnKey)}"]`) : null;
          const fallbackTarget = exactTarget || focusTarget(returnControl) || (wasOpen ? $("quick-videos-title") : $("list-title"));
          fallbackTarget?.focus({ preventScroll: true });
        });
      } else {
        const target = focusTarget(returnControl) || $("list-title");
        target?.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "nearest" });
        target?.focus({ preventScroll: true });
      }
    }
    function focusTarget(key) {
      const target=key?.control.isConnected?key.control:key?.selector&&document.querySelector(key.selector);
      return target&&!target.closest("[hidden], details:not([open])")?target:null;
    }
    function openMapDetail(title,trigger) {
      groupReturn=focusKey(trigger);
      $("group-title").textContent=title;
      const list=$("group-items");
      list.replaceChildren();
      $("group-panel").hidden=false;
      return list;
    }
    function openGroup(items,trigger) {
      closeGroup(false);
      const ordered=[...items].sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id)),list=el("div","discovery-chooser");
      for(const b of ordered)list.append(chooserEntry(b,trigger));
      openDialog(V.dateRangeLabel(ordered[0].time,ordered.at(-1).time)+" · 방송 "+ordered.length+"편",list,trigger);
    }
    function chooserEntry(b,trigger,scene) {
      const fromMapContext=Boolean(trigger?.closest?.("#period-map")||trigger?.closest?.("#atlas-spotlight"));
      const copy=viewerCopy(b),row=el("div","chooser-entry"+(scene?" is-scene":"")),choice=button("chooser-choice",null,()=>{
        dialogReturn=null;closeDialog();selectBroadcast(b.id,trigger,scene?.id||"","",fromMapContext,"",{sourceZone:fromMapContext?"map":"list"});
      });
      choice.dataset.broadcast=b.id;if(scene)choice.dataset.scene=scene.id;
      relationData(row,[b.id],[],true,scene?[scene.id]:[]);
      choice.setAttribute("aria-controls","selection-panel");choice.setAttribute("aria-pressed",String(b.id===state.selected&&(!scene||scene.id===state.scene)));
      if(scene)choice.setAttribute("aria-label",(scene.title||scene.shortTitle)+" · 장면 살펴보기");
      const activeReplays=(b.links?.youtubeReplays||[]).filter(r=>r.matchStatus!=="held"&&r.playbackStatus!=="restricted"&&isEligibleReplay(r,b));
      const activeEdits=(b.links?.edits||[]).filter(e=>e.matchStatus!=="held"&&e.playbackStatus!=="restricted");
      const chzzkPlayable=b.links?.vod?.matchStatus==="verified"&&b.links?.vod?.playbackStatus!=="restricted";
      const cleanReplays=activeReplays.filter(r=>r.relationScope!=="same_day_shared");
      const thumbnail=displayThumbnail(b,scene);
      const hasChzzkThumb=Boolean(V.hasNonYoutubeBroadcastThumbnail&&V.hasNonYoutubeBroadcastThumbnail(b,getActiveMediaContext()));
      const ytThumbUrl=preferredBroadcastThumbUrl(b,Boolean(scene))||(!chzzkPlayable&&!hasChzzkThumb&&cleanReplays[0]?V.youtubeThumbUrl(cleanReplays[0]):null);
      const fallbackYtUrl=V.fallbackYoutubeReplayThumbUrl?V.fallbackYoutubeReplayThumbUrl(b,getActiveMediaContext()):null;
      const ytBox=ytThumbFrame(ytThumbUrl,"chooser-thumb","",thumbnail,b.thumbnail||b.vodThumbnail,288,162);
      if(ytBox){
        if(!scene&&Number.isFinite(b.durationSeconds)&&b.durationSeconds>0)ytBox.append(el("span","chooser-thumb-dur",compactSeconds(b.durationSeconds)));
        choice.append(ytBox);
      }else{
        const frame=thumbnail?imageFrame(thumbnail,"chooser-thumb","",b.thumbnail||b.vodThumbnail,{fallbackUrl:fallbackYtUrl}):null;
        if(frame){
          relationData(frame,[b.id],[],false,[scene?.id||thumbnail?.highlightId||"unassigned-frame"]);
          if(!scene&&Number.isFinite(b.durationSeconds)&&b.durationSeconds>0)frame.append(el("span","chooser-thumb-dur",compactSeconds(b.durationSeconds)));
          choice.append(frame);
        }
      }
      const text=el("span","chooser-copy");
      if(!scene){
        const metaRow=el("span","chooser-meta meta-chip-row");
        metaRow.append(el("span","chooser-date",dateLabel(b.time)));
        const catStr=(b.categories||[]).map(V.categoryLabel).filter(c=>c&&c!=="소통")[0]||((b.categories||[])[0]?V.categoryLabel(b.categories[0]):"");
        if(catStr)metaRow.append(el("span","meta-chip",catStr));
        const bPeak=Math.max(0,b?.metrics?.peakViewers?.value||0,b?.metrics?.concurrentPeak?.value||0);
        for(const chip of buildMetricChips({views:pureReplayViews(b),viewsTitle:replayViewsTooltip(b),peak:bPeak,editsCount:0,hasLoki:Boolean(b?.links?.loki?.matchStatus==="verified"&&!b?.links?.loki?.url)}))metaRow.append(chip);
        text.append(metaRow);
      }
      text.append(el("strong","chooser-title",scene?.title||scene?.shortTitle||stripChannelPrefix(copy.title)));
      const cleanLead=!scene?cleanBroadcastWhy(V.conciseWatchContext(b,copy,model.eventMap),stripChannelPrefix(copy.title)):"";
      if(cleanLead)text.append(el("span","chooser-lead",cleanLead));
      choice.append(text);row.append(choice);

      const actWrap=el("div","chooser-actions");
      const playVod=b.links?.vod?.matchStatus==="verified"&&b.links?.vod?.playbackStatus!=="restricted"
        ? link(b.links.vod,"","row-play is-chzzk") : null;
      if(playVod){
        playVod.append(icon("chzzk","platform-icon tiny"),el("span","row-play-label","치지직 다시보기 ↗"));
        playVod.setAttribute("aria-label",`${stripChannelPrefix(copy.title)} 치지직 다시보기 (새 탭)`);
        actWrap.append(playVod);
      }
      const primaryReplay=activeReplays[0]||null;
      if(primaryReplay){
        const repLink=link(primaryReplay,"","row-play is-yt-replay");
        if(repLink){
          repLink.append(icon("youtube","platform-icon tiny"),el("span","row-play-label","YouTube 풀 다시보기 ↗"));
          repLink.setAttribute("aria-label",`${stripChannelPrefix(copy.title)} YouTube 풀 다시보기 (새 탭)`);
          actWrap.append(repLink);
        }
      }
      if(activeEdits.length){
        const edLink=link(activeEdits[0].url,"","row-play is-yt-edit");
        if(edLink){
          const edLbl=activeEdits.length>1?`YouTube 편집본 (${activeEdits.length}) ↗`:"YouTube 편집본 ↗";
          edLink.append(icon("youtube","platform-icon tiny"),el("span","row-play-label",edLbl));
          edLink.setAttribute("aria-label",`${stripChannelPrefix(activeEdits[0].title)} YouTube 편집본 (새 탭)`);
          actWrap.append(edLink);
        }
      }
      if(b?.links?.loki?.matchStatus==="verified"&&b.links.loki.url){
        const lokiChooser=link(b.links.loki.url,"","row-play is-aux-action is-loki-action");
        if(lokiChooser){
          lokiChooser.append(icon("list","tiny"),el("span","row-play-label","AI 요약 ↗"));
          lokiChooser.setAttribute("aria-label",`${stripChannelPrefix(copy.title)} AI 요약 (새 탭)`);
          actWrap.append(lokiChooser);
        }
      }
      const elioChooser=viewerCopy(b).elioStory;
      if(elioChooser&&D.externalUrl(elioChooser.primaryUrl)){
        const stLink=link(elioChooser.primaryUrl,"","row-play is-aux-action is-elio-story");
        if(stLink){
          stLink.append(icon("story","tiny"),el("span","row-play-label","스토리 ↗"));
          stLink.setAttribute("aria-label",`${elioChooser.primaryLabel} (새 탭)`);
          actWrap.append(stLink);
        }
      }
      if(actWrap.children.length)row.append(actWrap);
      return row;
    }
    function closeGroup(restore=true) {
      $("group-panel").hidden=true;
      if(restore)(focusTarget(groupReturn)||scroller).focus({preventScroll:true});
    }
    function openHighlights(members, trigger) {
      closeGroup(false);const list=el("div","discovery-chooser");
      for(const {broadcast:b,scene:representative}of [...members].sort((a,b)=>a.broadcast.time-b.broadcast.time)){
        const section=el("section","chooser-section");section.append(el("h3","chooser-section-title",dateLabel(b.time)+" · "+viewerCopy(b).title));
        const available=V.scenes(b),ordered=[...available].sort((a,b)=>Number(b.id===representative?.id)-Number(a.id===representative?.id));
        for(const scene of ordered)section.append(chooserEntry(b,trigger,scene));list.append(section);
      }openDialog("장면으로 방송 고르기",list,trigger);
    }
    function addPointCount(choice, group, isYoutube = false) {
      const badge = el("span", "atlas-point-count" + (isYoutube ? " is-yt" : ""));
      if (library && group.items.length >= 100) badge.classList.add("is-dense");
      badge.style.left = library ? "50%" : Math.max(10, Math.min(group.width - 10, group.x - group.left)) + "px";
      badge.setAttribute("aria-hidden", "true");
      badge.append(el("i", "atlas-count-value", String(group.items.length)));
      choice.append(badge);
    }
    function appendSourceVodAction(actWrap, primaryBroadcast, editObj) {
      if (!actWrap || !primaryBroadcast) return;
      const firstIv = (editObj?.verifiedIntervals || []).find(iv => !iv.broadcastId || iv.broadcastId === primaryBroadcast.id) || null;
      const vodObj = primaryBroadcast.links?.vod?.matchStatus === "verified" && isAccessibleChzzkVod(primaryBroadcast.links.vod) ? primaryBroadcast.links.vod : null;
      const ytRepObj = (primaryBroadcast.links?.youtubeReplays || []).find(r => r?.url && r.playbackStatus !== "restricted" && r.matchStatus !== "held" && isEligibleReplay(r, primaryBroadcast)) || null;
      const ivSeek = firstIv ? resolveIntervalSourceUrl(firstIv, primaryBroadcast) : null;
      const srcUrl = ivSeek || vodObj?.url || ytRepObj?.url || "";
      if (!srcUrl) return;
      const isChzzk = /chzzk\.naver\.com/i.test(srcUrl);
      const srcA = link(srcUrl, "", isChzzk ? "row-play is-chzzk" : "row-play is-yt-replay");
      if (!srcA) return;
      const lbl = isChzzk ? "치지직 원방송 ↗" : "YT 원방송 ↗";
      srcA.append(icon(isChzzk ? "chzzk" : "youtube", "platform-icon tiny"), el("span", "row-play-label", lbl));
      srcA.setAttribute("aria-label", `${stripChannelPrefix(viewerCopy(primaryBroadcast).title)} ${lbl.replace(" ↗", "")} (새 탭)`);
      actWrap.append(srcA);
    }
    function openEditGroup(members, trigger, replayChannel = false) {
      closeGroup(false);
      const ordered = [...members].sort((a, b) => replayChannel ? b.time - a.time : (b.maxViews - a.maxViews) || (b.time - a.time));
      const kind = replayChannel ? "YouTube 다시보기" : "YouTube 편집본";
      const sourceZone = replayChannel ? "list" : "map";
      const list = el("div", "discovery-chooser");
      for (const m of ordered) {
        const e = m.edit, row = el("div", "chooser-entry");
        const firstScene = e.verifiedIntervals?.find(iv => iv.sceneId)?.sceneId || "";
        const fromMapContext = Boolean(trigger?.closest?.("#period-map") || trigger?.closest?.("#atlas-spotlight"));
        const choice = button("chooser-choice", null, () => {
          dialogReturn = null;
          closeDialog();
          if (m.primaryBroadcast) {
            selectBroadcast(m.primaryBroadcast.id, trigger, firstScene, e.videoId || "", fromMapContext, e.videoId || "", { sourceZone, explicitScene: false });
          } else {
            selectStandaloneEdit(e, trigger, fromMapContext, { sourceZone });
          }
          if (fromMapContext) requestAnimationFrame(() => flashSpotlightIntoView());
        });
        choice.setAttribute("aria-controls", "selection-panel");
        if (m.thumbUrl) {
          const box = el("span", "chooser-thumb");
          const img = el("img");
          img.src = V.compactThumbUrl ? V.compactThumbUrl(m.thumbUrl, "card") : m.thumbUrl;
          img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.width = 288; img.height = 162; img.referrerPolicy = "no-referrer";
          const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(m.thumbUrl) : "";
          if (ss) { img.srcset = ss; img.sizes = "144px"; }
          img.addEventListener("error", () => box.remove());
          box.append(img);
          if (Number.isFinite(e.durationSeconds) && e.durationSeconds > 0) box.append(el("span", "chooser-thumb-dur", compactSeconds(e.durationSeconds)));
          choice.append(box);
        }
        const text = el("span", "chooser-copy"), metaRow = el("span", "chooser-meta meta-chip-row");
        const eDateInfo = V.describeEditDate ? V.describeEditDate(e) : null;
        if (replayChannel) metaRow.append(el("span", "chooser-date", "업로드 " + dateLabel(m.time)));
        else if (eDateInfo?.inlineLabel) metaRow.append(el("span", "chooser-date", eDateInfo.inlineLabel));
        else if (Number.isFinite(m.time)) metaRow.append(el("span", "chooser-date", dateLabel(m.time)));
        metaRow.append(el("span", "meta-chip", replayChannel ? kind : editLabel(e, kind)));
        const eLikes = Number.isFinite(e.metrics?.likes?.value) ? e.metrics.likes.value : 0;
        for (const chip of buildMetricChips({ views: m.maxViews, likes: eLikes })) metaRow.append(chip);
        const itemTitle = replayChannel ? e.title : stripChannelPrefix(e.title);
        text.append(metaRow, el("strong", "chooser-title", itemTitle));
        const hook = replayChannel ? "" : editHookText(e, m.primaryBroadcast);
        if (hook) text.append(el("span", "chooser-lead", hook));
        choice.append(text);
        row.append(choice);
        const actWrap = el("div", "chooser-actions");
        if (e.url && e.playbackStatus !== "restricted") {
          const playA = link(e.url, "", "row-play is-yt-edit");
          if (playA) {
            playA.append(icon("youtube", "platform-icon tiny"), el("span", "row-play-label", "YouTube 재생 ↗"));
            playA.setAttribute("aria-label", `${itemTitle} YouTube 재생 (새 탭)`);
            actWrap.append(playA);
          }
        }
        if (!replayChannel) appendSourceVodAction(actWrap, m.primaryBroadcast, e);
        if (actWrap.children.length) row.append(actWrap);
        list.append(row);
      }
      openDialog(V.dateRangeLabel(ordered.at(-1).time, ordered[0].time) + " · " + kind + " " + ordered.length + "편", list, trigger);
    }
    function openCombinedGroup(members, trigger) {
      closeGroup(false);
      const edits = members.filter(m => m.entryKind === "youtube").sort((a, b) => (b.maxViews - a.maxViews) || (b.time - a.time));
      const replayMap = new Map();
      for (const m of members) {
        if (m.entryKind === "replay" && m.broadcast?.id && !replayMap.has(m.broadcast.id)) {
          replayMap.set(m.broadcast.id, m.broadcast);
        }
      }
      if (state.videoKind !== "youtube_edit" && state.videoKind !== "youtube_short") {
        for (const m of edits) {
          if (m.primaryBroadcast?.id && !replayMap.has(m.primaryBroadcast.id)) {
            replayMap.set(m.primaryBroadcast.id, m.primaryBroadcast);
          }
        }
      }
      const replayBroadcasts = [...replayMap.values()].sort((a, b) => (a.time - b.time) || a.id.localeCompare(b.id));
      const list = el("div", "discovery-chooser");
      if (edits.length) {
        if (replayBroadcasts.length) list.append(el("h3", "chooser-section-title", `YouTube 편집 영상 ${edits.length}편`));
        for (const m of edits) {
          const e = m.edit, row = el("div", "chooser-entry");
          const firstScene = e.verifiedIntervals?.find(iv => iv.sceneId)?.sceneId || "";
          const fromMapContext = Boolean(trigger?.closest?.("#period-map") || trigger?.closest?.("#atlas-spotlight"));
          const choice = button("chooser-choice", null, () => {
            dialogReturn = null;
            closeDialog();
            if (m.primaryBroadcast) {
              selectBroadcast(m.primaryBroadcast.id, trigger, firstScene, e.videoId || "", fromMapContext, e.videoId || "", { sourceZone: "map", explicitScene: false });
            } else {
              selectStandaloneEdit(e, trigger, fromMapContext, { sourceZone: "map" });
            }
            if (fromMapContext) requestAnimationFrame(() => flashSpotlightIntoView());
          });
          choice.setAttribute("aria-controls", "selection-panel");
          if (m.thumbUrl) {
            const box = el("span", "chooser-thumb");
            const img = el("img");
            img.src = V.compactThumbUrl ? V.compactThumbUrl(m.thumbUrl, "card") : m.thumbUrl;
            img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.width = 288; img.height = 162; img.referrerPolicy = "no-referrer";
            const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(m.thumbUrl) : "";
            if (ss) { img.srcset = ss; img.sizes = "144px"; }
            img.addEventListener("error", () => box.remove());
            box.append(img);
            if (Number.isFinite(e.durationSeconds) && e.durationSeconds > 0) box.append(el("span", "chooser-thumb-dur", compactSeconds(e.durationSeconds)));
            choice.append(box);
          }
          const text = el("span", "chooser-copy"), metaRow = el("span", "chooser-meta meta-chip-row");
          const eDateInfo = V.describeEditDate ? V.describeEditDate(e) : null;
          if (eDateInfo?.inlineLabel) metaRow.append(el("span", "chooser-date", eDateInfo.inlineLabel));
          else if (Number.isFinite(m.time)) metaRow.append(el("span", "chooser-date", dateLabel(m.time)));
          metaRow.append(el("span", "meta-chip", editLabel(e, "YouTube 편집본")));
          const eLikes = Number.isFinite(e.metrics?.likes?.value) ? e.metrics.likes.value : 0;
          for (const chip of buildMetricChips({ views: m.maxViews, likes: eLikes })) metaRow.append(chip);
          text.append(metaRow, el("strong", "chooser-title", stripChannelPrefix(e.title)));
          const hook = editHookText(e, m.primaryBroadcast);
          if (hook) text.append(el("span", "chooser-lead", hook));
          choice.append(text);
          row.append(choice);
          const actWrap = el("div", "chooser-actions");
          if (e.url && e.playbackStatus !== "restricted") {
            const playA = link(e.url, "", "row-play is-yt-edit");
            if (playA) {
              playA.append(icon("youtube", "platform-icon tiny"), el("span", "row-play-label", "YouTube 재생 ↗"));
              playA.setAttribute("aria-label", `${stripChannelPrefix(e.title)} YouTube 재생 (새 탭)`);
              actWrap.append(playA);
            }
          }
          appendSourceVodAction(actWrap, m.primaryBroadcast, e);
          if (actWrap.children.length) row.append(actWrap);
          list.append(row);
        }
      }
      if (replayBroadcasts.length) {
        if (edits.length) list.append(el("h3", "chooser-section-title", `다시보기 VOD ${replayBroadcasts.length}편`));
        for (const b of replayBroadcasts) list.append(chooserEntry(b, trigger));
      }
      const totalItems = edits.length + replayBroadcasts.length;
      const times = [...members.map(m => m.time), ...replayBroadcasts.map(b => b.time)].filter(Number.isFinite).sort((a, b) => a - b);
      const countText = (edits.length && replayBroadcasts.length)
        ? `편집 영상 ${edits.length}편 · 다시보기 ${replayBroadcasts.length}편`
        : `영상 ${totalItems}편`;
      const rangeTitle = times.length ? V.dateRangeLabel(times[0], times.at(-1)) + " · " + countText : countText;
      openDialog(rangeTitle, list, trigger);
    }
    let initialMap = true;
    function appendMapBubbles(plan, opts) {
      const images = $("map-thumbnails"), svgNS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("class", "atlas-connectors");
      svg.setAttribute("aria-hidden", "true");
      svg.setAttribute("viewBox", `0 0 ${Math.max(1, mapWidth)} ${plan.bubbleHeight + 24}`);
      svg.style.height = (plan.bubbleHeight + 24) + "px";
      const controls = [];
      const wireKeys = (control) => control.addEventListener("keydown", e => {
        let i = controls.indexOf(control);
        if (e.key === "ArrowRight") i++; else if (e.key === "ArrowLeft") i--; else if (e.key === "Home") i = 0; else if (e.key === "End") i = controls.length - 1; else return;
        e.preventDefault(); e.stopPropagation(); controls[Math.max(0, Math.min(controls.length - 1, i))]?.focus();
      });
      let firstMapImage = true;
      for (const bubble of plan.bubbles) {
        const spec = opts.describeBubble(bubble);
        if (!spec) continue;
        const isYtEdit = Boolean(spec.isYoutubeEdit ?? opts.isYoutube);
        const cardWrap = el("div", "atlas-bubble" + (isYtEdit ? " is-yt-bubble" : "") + (bubble.group ? " is-group" : "") + (bubble.selected ? " is-selected" : "") + (plan.rows > 1 ? " is-staggered" : ""));
        if (spec.broadcastIds.length) cardWrap.dataset.broadcastIds = spec.broadcastIds.join("|");
        cardWrap.style.left = bubble.left + "px";
        cardWrap.style.top = (bubble.top || 0) + "px";
        cardWrap.style.width = bubble.width + "px";
        const mainBtn = button("atlas-bubble-main", null, () => {
          if (bubble.selected && !spotlightDismissed && !$("atlas-spotlight")?.hidden) {
            openDetailSheet(mainBtn, "map");
          } else {
            spec.onSelect(mainBtn);
          }
        });
        mainBtn.dataset.returnKey = spec.returnKey;
        mainBtn.dataset.sourceZone = "map";
        if (spec.broadcastId) mainBtn.dataset.broadcast = spec.broadcastId;
        relationData(mainBtn, spec.broadcastIds, [], true);
        mainBtn.setAttribute("aria-controls", bubble.group ? "info-dialog" : "selection-panel");
        mainBtn.setAttribute("aria-pressed", String(bubble.selected));
        const bubbleLabel = bubble.group ? `${spec.aria} · 외 ${bubble.members.length - 1}편 함께 보기` : spec.aria;
        mainBtn.setAttribute("aria-label", bubbleLabel);
        mainBtn.title = bubbleLabel;
        if (bubble.thumbUrl) {
          const media = el("span", "atlas-bubble-media");
          const img = el("img", "atlas-image");
          const rawBubbleUrl = bubble.thumbUrl;
          const compactBubbleUrl = V.compactThumbUrl ? V.compactThumbUrl(rawBubbleUrl, "card") : rawBubbleUrl;
          const ss = V.cardThumbSrcset(rawBubbleUrl);
          img.alt = ""; img.loading = firstMapImage ? "eager" : "lazy"; img.decoding = "async";
          img.width = bubble.frameWidth || 96; img.height = bubble.imageHeight || 54; img.referrerPolicy = "no-referrer";
          if (firstMapImage) {
            img.fetchPriority = "high";
            img.setAttribute("elementtiming", "period-lead");
            if (initialMap) preloadMapImage(compactBubbleUrl, ss, "112px");
            firstMapImage = false;
          }
          if (ss) { img.sizes = "112px"; img.srcset = ss; }
          img.src = compactBubbleUrl;
          relationData(img, spec.broadcastIds);
          let fbTried = false;
          img.addEventListener("error", () => {
            if (img.getAttribute("src") === compactBubbleUrl && compactBubbleUrl !== rawBubbleUrl) {
              img.removeAttribute("srcset");
              img.src = rawBubbleUrl;
              return;
            }
            if (!fbTried) {
              mediaContext.failedImageUrls.add(rawBubbleUrl);
              if (bubble.fallbackUrl && bubble.fallbackUrl !== rawBubbleUrl && !mediaContext.failedImageUrls.has(bubble.fallbackUrl)) {
                fbTried = true;
                img.removeAttribute("srcset");
                img.src = V.compactThumbUrl ? V.compactThumbUrl(bubble.fallbackUrl, "card") : bubble.fallbackUrl;
                return;
              }
            } else if (bubble.fallbackUrl) {
              mediaContext.failedImageUrls.add(bubble.fallbackUrl);
            }
            media.classList.add("is-image-failed");
            img.remove();
          });
          media.append(img);
          const topTag = el("span", "atlas-bubble-top " + (spec.iconName === "youtube" ? (isYtEdit ? "is-yt-edit" : "is-yt-replay") : "is-chzzk"));
          topTag.append(icon(spec.iconName, "platform-icon tiny"), el("span", "", spec.dateShort));
          media.append(topTag);
          if (spec.statViews >= 10000) {
            const stat = el("span", "atlas-bubble-stat" + (spec.megaHit ? " is-mega" : ""), (spec.megaHit ? "🔥 " : "") + String(Math.round(spec.statViews / 1000) / 10).replace(/\.0$/, "") + "만");
            media.append(stat);
          }
          mainBtn.append(media);
        }
        mainBtn.append(el("span", "atlas-bubble-title", spec.title));
        cardWrap.append(mainBtn);
        if (bubble.group) {
          const noun = spec.groupNoun || opts.groupNoun;
          const moreBtn = button("atlas-bubble-more", `+${bubble.members.length - 1}`, () => spec.onGroup(moreBtn));
          moreBtn.setAttribute("aria-label", `${noun} ${bubble.members.length}편 모두 보기`);
          moreBtn.title = `같은 기간 ${noun} ${bubble.members.length}편 보기`;
          cardWrap.append(moreBtn);
        }
        const sx = bubble.left + bubble.width / 2, sy = Math.max(4, (bubble.top || 0) + (bubble.cardHeight || plan.cardHeight || 68) - 2);
        const tx = bubble.featured.x, ty = plan.bubbleHeight + 22, midY = Math.round((sy + ty) / 2);
        const pathEl = document.createElementNS(svgNS, "path");
        pathEl.setAttribute("d", `M ${sx.toFixed(1)} ${sy} C ${sx.toFixed(1)} ${midY}, ${tx.toFixed(1)} ${midY}, ${tx.toFixed(1)} ${ty}`);
        relationData(pathEl, spec.broadcastIds);
        svg.append(pathEl);
        wireKeys(mainBtn);
        controls.push(mainBtn);
        images.append(cardWrap);
      }
      images.prepend(svg);
    }
    function renderBroadcasts(plan, otherCount = 0) {
      const lane=$("map-points"),images=$("map-thumbnails");lane.replaceChildren();images.replaceChildren();mapButtons=[];
      lane.style.height=plan.pointHeight+"px";
      const showBubbles=Array.isArray(plan.bubbles)&&plan.bubbles.length>0;
      if(showBubbles){
        images.style.height=plan.bubbleHeight+"px";images.hidden=false;
        appendMapBubbles(plan,{
          isYoutube:false,
          groupNoun:"핵심 방송",
          describeBubble(bubble){
            const fb=bubble.featured?.broadcast;if(!fb)return null;
            const copy=viewerCopy(fb),rawClean=stripChannelPrefix(copy.title);
            const cleanTitle=decorateStoryTitle(copy,rawClean,fb);
            const useYt=(!fb.links?.vod||fb.links.vod.matchStatus!=="verified"||fb.links.vod.playbackStatus==="restricted")&&(fb.links?.youtubeReplays||[]).some(r=>r.matchStatus!=="held"&&r.relationScope!=="same_day_shared"&&isEligibleReplay(r,fb));
            return {
              broadcastIds:bubble.members.map(m=>m.broadcast.id),
              broadcastId:fb.id,
              returnKey:`map-bubble-${fb.id}`,
              iconName:useYt?"youtube":"chzzk",
              dateShort:dateLabel(fb.time),
              title:cleanTitle,
              statViews:bubble.featured.maxViews||0,
              megaHit:V.replayHitTier?V.replayHitTier(fb)==="mega":(bubble.featured.maxViews||0)>=20000,
              aria:[dateLabel(fb.time),cleanTitle,formatViews(bubble.featured.maxViews)].filter(Boolean).join(" · "),
              onSelect:mainBtn=>selectBroadcast(fb.id,mainBtn,bubble.featured.scene?.id||"","",true,"",{sourceZone:"map"}),
              onGroup:moreBtn=>openGroup(bubble.members.map(m=>m.broadcast),moreBtn)
            };
          }
        });
      }else if(otherCount>0){
        images.style.height="40px";images.hidden=false;
        const bar=el("div","map-empty-kind-switch");
        bar.append(el("span","","선택한 조건의 다시보기가 없습니다."),button("text-button","유튜브 버전 "+otherCount+"편 보기",()=>{applyVideoVersionMode("youtube");}));
        images.append(bar);
      }else{images.style.height="0px";images.hidden=true;}
      const wirePointKeys=(control,controls)=>control.addEventListener("keydown",e=>{
        let i=controls.indexOf(control);if(e.key==="ArrowRight")i++;else if(e.key==="ArrowLeft")i--;else if(e.key==="Home")i=0;else if(e.key==="End")i=controls.length-1;else return;
        e.preventDefault();e.stopPropagation();controls[Math.max(0,Math.min(controls.length-1,i))]?.focus();
      });
      const hitFloor=V.replayScoreThreshold?V.replayScoreThreshold(58):75;
      const effRw=V.effectiveReplayCutoff?V.effectiveReplayCutoff(state,win?.viewport?.days):(V.replayScoreThreshold?V.replayScoreThreshold(state.replayWeight):state.replayWeight);
      const pointCutoff=Math.min(effRw,hitFloor);
      for(const group of plan.points){
        const multi=group.items.length>1,only=group.items[0],choice=button("atlas-point"+(multi?" is-group":""),null,()=>{
          if(multi)return openGroup(group.items,choice);
          if(only.id===state.selected&&!focusedStandaloneEdit&&!spotlightDismissed&&!$("atlas-spotlight")?.hidden)return openDetailSheet(choice,"map");
          selectBroadcast(only.id,choice,"","",true,"",{sourceZone:"map"});
        });
        choice.dataset.returnKey=`map-point-${group.items.map(b=>b.id).join("_")}`;
        choice.dataset.sourceZone="map";
        choice.style.left=group.left+"px";choice.style.width=group.width+"px";choice.dataset.broadcastIds=group.items.map(b=>b.id).join("|");if(!multi)choice.dataset.broadcast=only.id;
        relationData(choice,group.items.map(b=>b.id),[],true);
        choice.setAttribute("aria-controls",multi?"info-dialog":"selection-panel");
        const title=group.items.map(b=>dateLabel(b.time)+" · "+viewerCopy(b).title).join(" / ");
        choice.setAttribute("aria-label",multi?"방송 "+group.items.length+"편 선택 · "+title:title);choice.title=title;
        for(const marker of group.markers){const diamond=el("span","atlas-diamond"+(marker.items.some(b=>b.id===state.selected&&!focusedStandaloneEdit)?" is-selected":"")+(marker.items.every(b=>!V.isSurfacedKeyBroadcast(b,pointCutoff))?" is-record":""));
          diamond.style.left=(marker.x-group.left)+"px";diamond.dataset.date=marker.date;diamond.dataset.markerIds=marker.items.map(b=>b.id).join("|");relationData(diamond,marker.items.map(b=>b.id));diamond.setAttribute("aria-hidden","true");choice.append(diamond);}
        if (multi) addPointCount(choice, group);
        const hint=el("span","atlas-point-label",multi?V.dateRangeLabel(group.start,group.end)+" · 방송 "+group.items.length+"편":dateLabel(only.time)+" · "+viewerCopy(only).title);
        const hintWidth=Math.min(264,mapWidth);hint.style.width=hintWidth+"px";hint.style.left=(Math.max(0,Math.min(mapWidth-hintWidth,group.x-hintWidth/2))-group.left)+"px";hint.setAttribute("aria-hidden","true");choice.append(hint);
        wirePointKeys(choice,mapButtons);mapButtons.push(choice);lane.append(choice);
      }
      const all=$("atlas-scenes");if(all)all.hidden=true;
    }
    function renderEditMap(plan, otherCount = 0) {
      const lane=$("map-points"),images=$("map-thumbnails");lane.replaceChildren();images.replaceChildren();mapButtons=[];
      lane.style.height=plan.pointHeight+"px";
      const showBubbles=Array.isArray(plan.bubbles)&&plan.bubbles.length>0;
      if(showBubbles){
        const bubbleHitThreshold=V.hasCustomEditWeight(state)?Math.max(45,Number(state.youtubeWeight)||V.DEFAULT_EDIT_KEY_WEIGHT):null;
        images.style.height=plan.bubbleHeight+"px";images.hidden=false;
        appendMapBubbles(plan,{
          isYoutube:true,
          groupNoun:state.videoKind==="youtube_short"?"YouTube 쇼츠":"YouTube 편집본",
          describeBubble(bubble){
            const fe=bubble.featured;if(!fe?.edit)return null;
            const e=fe.edit,cleanTitle=stripChannelPrefix(e.title);
            const firstScene=e.verifiedIntervals?.find(iv=>iv.sceneId)?.sceneId||"";
            const relIds=bubble.members.map(m=>m.primaryBroadcast?.id).filter(Boolean);
            const isShortItem=Boolean(e.videoKind==="youtube_short"||e.isShort);
            return {
              broadcastIds:relIds,
              broadcastId:fe.primaryBroadcast?.id||"",
              returnKey:`map-yt-${e.videoId||e.url}`,
              iconName:"youtube",
              dateShort:dateLabel(fe.time),
              title:cleanTitle,
              statViews:fe.maxViews||0,
              megaHit:(isShortItem?V.shortHitTier(e,bubbleHitThreshold):V.editHitTier(e,bubbleHitThreshold))==="mega",
              aria:[dateLabel(fe.time),cleanTitle,formatViews(fe.maxViews)].filter(Boolean).join(" · "),
              onSelect:mainBtn=>fe.primaryBroadcast
                ? selectBroadcast(fe.primaryBroadcast.id,mainBtn,firstScene,e.videoId||"",true,e.videoId||"",{sourceZone:"map",explicitScene:false})
                : selectStandaloneEdit(e,mainBtn,true,{sourceZone:"map"}),
              onGroup:moreBtn=>openEditGroup(bubble.members,moreBtn)
            };
          }
        });
      }else if(otherCount>0){
        images.style.height="40px";images.hidden=false;
        const bar=el("div","map-empty-kind-switch");
        bar.append(el("span","",state.videoKind==="youtube_short"?"선택한 조건의 쇼츠 영상이 없습니다.":"선택한 조건의 유튜브 편집 영상이 없습니다."),button("text-button","다시보기 버전 "+otherCount+"편 보기",()=>{applyVideoVersionMode("replay");}));
        images.append(bar);
      }else{images.style.height="0px";images.hidden=true;}
      const wirePointKeys=(control,controls)=>control.addEventListener("keydown",e=>{
        let i=controls.indexOf(control);if(e.key==="ArrowRight")i++;else if(e.key==="ArrowLeft")i--;else if(e.key==="Home")i=0;else if(e.key==="End")i=controls.length-1;else return;
        e.preventDefault();e.stopPropagation();controls[Math.max(0,Math.min(controls.length-1,i))]?.focus();
      });
      for(const group of plan.points){
        const multi=group.items.length>1,only=group.items[0];
        const firstScene=only.edit.verifiedIntervals?.find(iv=>iv.sceneId)?.sceneId||"";
        const relIds=[...new Set(group.items.map(m=>m.primaryBroadcast?.id).filter(Boolean))];
        const choice=button("atlas-point is-yt-point"+(multi?" is-group":""),null,()=>{
          if(multi)return openEditGroup(group.items,choice);
          if((focusedEditVideoId||state.focusedVideo)===only.edit.videoId&&!spotlightDismissed&&!$("atlas-spotlight")?.hidden)return openDetailSheet(choice,"map");
          if(only.primaryBroadcast)selectBroadcast(only.primaryBroadcast.id,choice,firstScene,only.edit.videoId||"",true,only.edit.videoId||"",{sourceZone:"map",explicitScene:false});
          else selectStandaloneEdit(only.edit,choice,true,{sourceZone:"map"});
        });
        choice.dataset.returnKey=`map-yt-pt-${group.items.map(m=>m.edit.videoId||m.dateStr).join("_")}`;
        choice.dataset.sourceZone="map";
        choice.style.left=group.left+"px";choice.style.width=group.width+"px";
        if(relIds.length)choice.dataset.broadcastIds=relIds.join("|");
        relationData(choice,relIds,[],true);
        choice.setAttribute("aria-controls",multi?"info-dialog":"selection-panel");
        const titleTxt=group.items.map(m=>dateLabel(m.time)+" · "+stripChannelPrefix(m.edit.title)).join(" / ");
        choice.setAttribute("aria-label",multi?`YouTube 편집본 ${group.items.length}편 · ${titleTxt}`:titleTxt);choice.title=titleTxt;
        for(const marker of group.markers){
          const activeSel=marker.items.some(m=>(focusedEditVideoId||state.focusedVideo)&&m.edit.videoId===(focusedEditVideoId||state.focusedVideo));
          const diamond=el("span","atlas-diamond is-yt-diamond"+(activeSel?" is-selected":""));
          diamond.style.left=(marker.x-group.left)+"px";diamond.dataset.date=marker.date;
          relationData(diamond,marker.items.map(m=>m.primaryBroadcast?.id).filter(Boolean));diamond.setAttribute("aria-hidden","true");choice.append(diamond);
        }
        if (multi) addPointCount(choice, group, true);
        const hint=el("span","atlas-point-label",multi?`${V.dateRangeLabel(group.start,group.end)} · 유튜브 ${group.items.length}편`:`${dateLabel(only.time)} · ${stripChannelPrefix(only.edit.title)}`);
        const hintWidth=Math.min(264,mapWidth);hint.style.width=hintWidth+"px";hint.style.left=(Math.max(0,Math.min(mapWidth-hintWidth,group.x-hintWidth/2))-group.left)+"px";hint.setAttribute("aria-hidden","true");choice.append(hint);
        wirePointKeys(choice,mapButtons);mapButtons.push(choice);lane.append(choice);
      }
      const all=$("atlas-scenes");if(all)all.hidden=true;
    }
    function renderCombinedMap(plan) {
      const lane=$("map-points"),images=$("map-thumbnails");lane.replaceChildren();images.replaceChildren();mapButtons=[];
      lane.style.height=plan.pointHeight+"px";
      const showBubbles=Array.isArray(plan.bubbles)&&plan.bubbles.length>0;
      if(showBubbles){
        images.style.height=plan.bubbleHeight+"px";images.hidden=false;
        appendMapBubbles(plan,{
          isYoutube:false,
          groupNoun:"핵심 영상",
          describeBubble(bubble){
            const ft=bubble.featured;if(!ft)return null;
            if(ft.entryKind==="youtube"&&ft.edit){
              const e=ft.edit,cleanTitle=stripChannelPrefix(e.title);
              const firstScene=e.verifiedIntervals?.find(iv=>iv.sceneId)?.sceneId||"";
              const relIds=[...new Set(bubble.members.map(m=>m.entryKind==="youtube"?m.primaryBroadcast?.id:m.broadcast?.id).filter(Boolean))];
              return {
                isYoutubeEdit:true,
                groupNoun:"유튜브·다시보기",
                broadcastIds:relIds,
                broadcastId:ft.primaryBroadcast?.id||"",
                returnKey:`map-yt-${e.videoId||e.url}`,
                iconName:"youtube",
                dateShort:dateLabel(ft.time),
                title:cleanTitle,
                statViews:ft.maxViews||0,
                megaHit:V.editHitTier(e)==="mega",
                aria:[dateLabel(ft.time),cleanTitle,formatViews(ft.maxViews)].filter(Boolean).join(" · "),
                onSelect:mainBtn=>ft.primaryBroadcast
                  ? selectBroadcast(ft.primaryBroadcast.id,mainBtn,firstScene,e.videoId||"",true,e.videoId||"",{sourceZone:"map",explicitScene:false})
                  : selectStandaloneEdit(e,mainBtn,true,{sourceZone:"map"}),
                onGroup:moreBtn=>openCombinedGroup(bubble.members,moreBtn)
              };
            }
            const fb=ft.broadcast;if(!fb)return null;
            const copy=viewerCopy(fb),rawClean=stripChannelPrefix(copy.title);
            const cleanTitle=decorateStoryTitle(copy,rawClean,fb);
            const useYt=(!fb.links?.vod||fb.links.vod.matchStatus!=="verified"||fb.links.vod.playbackStatus==="restricted")&&(fb.links?.youtubeReplays||[]).some(r=>r.matchStatus!=="held"&&r.relationScope!=="same_day_shared"&&isEligibleReplay(r,fb));
            const relIds=[...new Set(bubble.members.map(m=>m.entryKind==="youtube"?m.primaryBroadcast?.id:m.broadcast?.id).filter(Boolean))];
            return {
              isYoutubeEdit:false,
              groupNoun:"유튜브·다시보기",
              broadcastIds:relIds,
              broadcastId:fb.id,
              returnKey:`map-bubble-${fb.id}`,
              iconName:useYt?"youtube":"chzzk",
              dateShort:dateLabel(fb.time),
              title:cleanTitle,
              statViews:ft.maxViews||0,
              megaHit:V.replayHitTier?V.replayHitTier(fb)==="mega":(ft.maxViews||0)>=50000,
              aria:[dateLabel(fb.time),cleanTitle,formatViews(ft.maxViews)].filter(Boolean).join(" · "),
              onSelect:mainBtn=>selectBroadcast(fb.id,mainBtn,ft.scene?.id||"","",true,"",{sourceZone:"map"}),
              onGroup:moreBtn=>openCombinedGroup(bubble.members,moreBtn)
            };
          }
        });
      }else{images.style.height="0px";images.hidden=true;}
      const wirePointKeys=(control,controls)=>control.addEventListener("keydown",e=>{
        let i=controls.indexOf(control);if(e.key==="ArrowRight")i++;else if(e.key==="ArrowLeft")i--;else if(e.key==="Home")i=0;else if(e.key==="End")i=controls.length-1;else return;
        e.preventDefault();e.stopPropagation();controls[Math.max(0,Math.min(controls.length-1,i))]?.focus();
      });
      for(const group of plan.points){
        const multi=group.items.length>1,only=group.items[0];
        const hasYt=group.items.some(m=>m.entryKind==="youtube"),hasRep=group.items.some(m=>m.entryKind==="replay");
        const relIds=[...new Set(group.items.map(m=>m.entryKind==="youtube"?m.primaryBroadcast?.id:m.broadcast?.id).filter(Boolean))];
        const activateSingle=triggerEl=>{
          if(only.entryKind==="youtube"){
            if((focusedEditVideoId||state.focusedVideo)===only.edit.videoId&&!spotlightDismissed&&!$("atlas-spotlight")?.hidden)return openDetailSheet(triggerEl,"map");
            const firstScene=only.edit.verifiedIntervals?.find(iv=>iv.sceneId)?.sceneId||"";
            if(only.primaryBroadcast)selectBroadcast(only.primaryBroadcast.id,triggerEl,firstScene,only.edit.videoId||"",true,only.edit.videoId||"",{sourceZone:"map",explicitScene:false});
            else selectStandaloneEdit(only.edit,triggerEl,true,{sourceZone:"map"});
          }else{
            if(only.broadcast.id===state.selected&&!focusedStandaloneEdit&&!spotlightDismissed&&!$("atlas-spotlight")?.hidden)return openDetailSheet(triggerEl,"map");
            selectBroadcast(only.broadcast.id,triggerEl,"","",true,"",{sourceZone:"map"});
          }
        };
        const choice=button("atlas-point"+(hasYt&&!hasRep?" is-yt-point":"")+(multi?" is-group":""),null,()=>multi?openCombinedGroup(group.items,choice):activateSingle(choice));
        choice.dataset.returnKey=`map-mix-pt-${group.items.map(m=>m.entryKind==="youtube"?(m.edit.videoId||m.dateStr):m.broadcast.id).join("_")}`;
        choice.dataset.sourceZone="map";
        choice.style.left=group.left+"px";choice.style.width=group.width+"px";
        if(relIds.length)choice.dataset.broadcastIds=relIds.join("|");
        if(!multi&&only.entryKind==="replay")choice.dataset.broadcast=only.broadcast.id;
        relationData(choice,relIds,[],true);
        choice.setAttribute("aria-controls",multi?"info-dialog":"selection-panel");
        const titleTxt=group.items.map(m=>m.entryKind==="youtube"?`${dateLabel(m.time)} · ${stripChannelPrefix(m.edit.title)}`:`${dateLabel(m.broadcast.time)} · ${viewerCopy(m.broadcast).title}`).join(" / ");
        choice.setAttribute("aria-label",multi?`영상 ${group.items.length}편 · ${titleTxt}`:titleTxt);choice.title=titleTxt;
        for(const marker of group.markers){
          const markerHasYt=marker.items.some(m=>m.entryKind==="youtube");
          const markerSel=marker.items.some(m=>m.entryKind==="youtube"
            ? ((focusedEditVideoId||state.focusedVideo)&&m.edit.videoId===(focusedEditVideoId||state.focusedVideo))
            : (m.broadcast.id===state.selected&&!focusedStandaloneEdit));
          const effRw=V.effectiveReplayCutoff?V.effectiveReplayCutoff(state,win?.viewport?.days):(V.replayScoreThreshold?V.replayScoreThreshold(state.replayWeight):state.replayWeight);
          const hitFloor=V.replayScoreThreshold?V.replayScoreThreshold(58):75;
          const allRecOnly=marker.items.every(m=>m.entryKind==="replay"&&!V.isSurfacedKeyBroadcast(m.broadcast,Math.min(effRw,hitFloor)));
          const diamond=el("span","atlas-diamond"+(markerHasYt?" is-yt-diamond":"")+(markerSel?" is-selected":"")+(allRecOnly?" is-record":""));
          diamond.style.left=(marker.x-group.left)+"px";diamond.dataset.date=marker.date;
          relationData(diamond,marker.items.map(m=>m.entryKind==="youtube"?m.primaryBroadcast?.id:m.broadcast?.id).filter(Boolean));
          diamond.setAttribute("aria-hidden","true");choice.append(diamond);
        }
        if (multi) addPointCount(choice, group, hasYt && !hasRep);
        const singleLabel=only.entryKind==="youtube"?`${dateLabel(only.time)} · ${stripChannelPrefix(only.edit.title)}`:`${dateLabel(only.broadcast.time)} · ${viewerCopy(only.broadcast).title}`;
        const hint=el("span","atlas-point-label",multi?`${V.dateRangeLabel(group.start,group.end)} · 영상 ${group.items.length}편`:singleLabel);
        const hintWidth=Math.min(264,mapWidth);hint.style.width=hintWidth+"px";hint.style.left=(Math.max(0,Math.min(mapWidth-hintWidth,group.x-hintWidth/2))-group.left)+"px";hint.setAttribute("aria-hidden","true");choice.append(hint);
        wirePointKeys(choice,mapButtons);mapButtons.push(choice);lane.append(choice);
      }
      const all=$("atlas-scenes");if(all)all.hidden=true;
    }
    function renderOverview() {
      const domain=win.domain,span=domain.endExclusive-domain.start,track=$("overview-track");
      $("overview-window").style.left=((state.viewStart-domain.start)/span*100)+"%";
      $("overview-window").style.width=((state.viewEnd-state.viewStart)/span*100)+"%";
      track.setAttribute("aria-valuenow",String(Math.round(((state.viewStart+state.viewEnd)/2-domain.start)/span*100)));
      track.setAttribute("aria-valuetext",dateLong(win.period.start)+"–"+dateLong(win.period.end));
      $("overview-start").textContent=dateLong(domain.start);$("overview-end").textContent=dateLong(domain.end);
    }
    function renderMap() {
      const viewport=win.viewport,showReaction=true;
      const context=V.mapContext(win,state,data,model.eventMap,{unifiedReplayOnly});
      const scopeChartKey=context.active?`${state.event}|${state.category}|${state.monthScope}|${state.sceneOnly}|${state.playableOnly}|${(state.search||"").trim()}`:"";
      let scopedAllBroadcasts=model.catalog, chart;
      if (context.active) {
        let entry = scopedChartCache.get(scopeChartKey);
        if (!entry) {
          const filteredRows = V.visible(model.catalog, { ...state, monthScope: "" }, data, model.eventMap);
          entry = { broadcasts: filteredRows, idSet: new Set(filteredRows.map(b => b.id)), chart: H.reactionModel(H.prepare({ ...data, broadcasts: filteredRows }), scores) };
          if (scopedChartCache.size >= 24) scopedChartCache.delete(scopedChartCache.keys().next().value);
          scopedChartCache.set(scopeChartKey, entry);
        }
        scopedAllBroadcasts = entry.broadcasts;
        chart = entry.chart;
      } else {
        chart = chartsFor(state.category).reaction;
      }
      const scopedIdSet = context.active ? scopedChartCache.get(scopeChartKey).idSet : null;
      const isShortsMode=state.videoKind==="youtube_short";
      const effRw=V.effectiveReplayCutoff?V.effectiveReplayCutoff(state,viewport.days):(V.replayScoreThreshold?V.replayScoreThreshold(state.replayWeight):state.replayWeight);
      const governWideMapByWeights=!context.active&&viewport.days>=75&&recCaps().overall!=="none";
      const mapScopeState=governWideMapByWeights?{...state,allRecords:false}:state;
      const allCollectedVideos=isShortsMode?collectedShorts():collectedEdits();
      const {scopedAll:scopedEditsAll,scopedKeys:scopedEditsKeys,weight}=isShortsMode
        ? shortsForCurrentScope(allCollectedVideos,{stateOverride:mapScopeState})
        : editsForCurrentScope(allCollectedVideos,{stateOverride:mapScopeState});
      win.youtubeWeight = weight;
      const activeFocusedVid=focusedEditVideoId||state.focusedVideo||"";
      const mapEdits=(!governWideMapByWeights&&V.useAllEditsInScope(state))
        ? scopedEditsAll
        : (scopedEditsKeys
            ? (activeFocusedVid&&!scopedEditsKeys.some(e=>(e.videoId||e.id)===activeFocusedVid)
                ? [...scopedEditsKeys,...scopedEditsAll.filter(e=>(e.videoId||e.id)===activeFocusedVid)]
                : scopedEditsKeys)
            : scopedEditsAll);
      const hasAnyChannelScore = !library || scores.size > 0 || model.catalog.some(b => Number.isFinite(scoreOfBroadcast(b)));
      const hasAnyDuration = library && !hasAnyChannelScore && model.catalog.some(b => Number(b.durationSeconds) > 0);
      const chartMetricMode = hasAnyChannelScore ? "score" : (hasAnyDuration ? "duration" : "count");
      const unit = chartMetricMode === "duration" ? "시간" : (chartMetricMode === "count" ? "건" : "점");
      scoreBasis = chartMetricMode === "duration" ? "방송 시간" : (chartMetricMode === "count" ? "방송·업로드" : "종합 점수");

      response=H.responseRange(chart,win.period);
      let scale;
      let mappedCount = 0;
      if (chartMetricMode === "score") {
        for(const day of response.days){
          if(day.value==null&&day.broadcasts?.length){
            const best=day.broadcasts.reduce((mx,b)=>Math.max(mx,scoreOfBroadcast(b)??-1),-1);
            if(best>=0){
              day.value=best;
              day.peakBroadcastIds=day.broadcasts.filter(b=>scoreOfBroadcast(b)===best).map(b=>b.id);
            }
          }
        }
        mappedCount=(context.active?scopedAllBroadcasts.filter(b=>b.time+D.DAY/2>=viewport.start&&b.time+D.DAY/2<viewport.endExclusive):win.candidates).filter(b=>Number.isFinite(scoreOfBroadcast(b))).length;
        scale={maximum:100,thresholds:[25,50,75],height:v=>H.barPercent(v,100),ticks:[0,50,100].map(v=>({value:v,percent:v}))};
        activeChartMeta = { mode: "score", basis: "종합 점수", unit: "점", maxCeil: 100 };
      } else {
        const uploadsByDate = new Map();
        const uploadSource = context.active ? scopedEditsAll : allCollectedVideos;
        for (const item of uploadSource) {
          const ud = item.publishedDate || item.broadcastDate || "";
          if (ud) uploadsByDate.set(ud, (uploadsByDate.get(ud) || 0) + 1);
        }
        if (!context.active) {
          for (const rp of replayUploads) {
            const rd = rp.publishedDate || "";
            if (rd) uploadsByDate.set(rd, (uploadsByDate.get(rd) || 0) + 1);
          }
        }
        let maxVal = 0;
        let peakDay = null;
        let activeDaysCount = 0;
        for (const day of response.days) {
          const dayBroadcasts = context.active ? (day.broadcasts || []).filter(b => scopedIdSet.has(b.id)) : (day.broadcasts || []);
          const dayUploads = uploadsByDate.get(day.date) || 0;
          day._bCount = dayBroadcasts.length;
          day._uCount = dayUploads;
          if (chartMetricMode === "duration") {
            const totalSec = dayBroadcasts.reduce((sum, b) => sum + (Number(b.durationSeconds) > 0 ? Number(b.durationSeconds) : 0), 0);
            day.value = totalSec > 0 ? Math.round((totalSec / 3600) * 10) / 10 : null;
          } else {
            const totalCnt = dayBroadcasts.length + dayUploads;
            day.value = totalCnt > 0 ? totalCnt : null;
          }
          day.peakBroadcastIds = dayBroadcasts.map(b => b.id);
          if (day.value !== null && day.value > 0) {
            activeDaysCount += 1;
            if (day.value > maxVal) {
              maxVal = day.value;
              peakDay = day;
            }
          }
        }
        response.maximum = activeDaysCount ? maxVal : null;
        response.peakDay = peakDay;
        response.observedCount = activeDaysCount;
        mappedCount = activeDaysCount;
        if (chartMetricMode === "duration") {
          const maxCeil = Math.max(4, Math.ceil((maxVal || 8) / 2) * 2);
          scale = {
            maximum: maxCeil,
            thresholds: [0.25, 0.5, 0.75].map(q => Math.round(maxCeil * q * 10) / 10),
            height: v => H.barPercent(v, maxCeil),
            ticks: [0, maxCeil / 2, maxCeil].map(v => ({ value: v, percent: (v / maxCeil) * 100 })),
          };
          activeChartMeta = { mode: "duration", basis: "방송 시간", unit: "시간", maxCeil };
        } else {
          const maxCeil = Math.max(2, Math.ceil(maxVal || 2));
          scale = {
            maximum: maxCeil,
            thresholds: [0.25, 0.5, 0.75].map(q => Math.max(1, Math.round(maxCeil * q * 10) / 10)),
            height: v => H.barPercent(v, maxCeil),
            ticks: [...new Set([0, Math.round(maxCeil / 2), maxCeil])].map(v => ({ value: v, percent: (v / maxCeil) * 100 })),
          };
          activeChartMeta = { mode: "count", basis: "방송·업로드", unit: "건", maxCeil };
        }
      }
      $("response-title").textContent=scoreBasis;
      $("response-missing-label").textContent=chartMetricMode==="duration"?"방송 기록 없음":(chartMetricMode==="count"?"기록 없음":"미산정");
      const badgeEl = document.querySelector(".scale-tools .score-basis-badge");
      if (badgeEl) {
        badgeEl.textContent = chartMetricMode === "duration" ? "방송 시간 기록 (시간)" : (chartMetricMode === "count" ? "방송·업로드 기록 (건)" : "종합 점수 (0–100)");
      }
      if ($("map-heatmap")) {
        $("map-heatmap").setAttribute("aria-label", chartMetricMode === "duration" ? "날짜별 확인된 방송 시간" : (chartMetricMode === "count" ? "날짜별 확인된 방송·업로드 수" : "날짜별 종합 점수"));
      }
      const oldFocused=document.activeElement?.dataset.heatmapDate;
      const canvas=$("map-canvas");canvas.style.minWidth="0";canvas.style.width="100%";
      canvas.style.setProperty("--heat-gap",mapWidth/viewport.days>=3?"1px":"0px");
      const allMapEvents=context.active
        ? (state.event?win.events.filter(e=>e.id===state.event):win.events.filter(e=>model.catalog.some(b=>scopedIdSet.has(b.id)&&(b.eventIds||[]).includes(e.id))))
        : win.events;
      const mapEvents=allMapEvents.filter(e=>!e?.isDerivedCollab||e.id===state.event);
      const showMonths=true,laid=V.eventLayout(mapEvents,viewport,mapWidth,{activeEventId:state.event}),eventRows=Math.max(0,...laid.map(item=>item.row+1)),eventRowHeight=mapWidth<500?36:28,visibleEventRows=(mapWidth<640&&!mobileEventsExpanded&&eventRows>5)?5:eventRows,eventHeight=visibleEventRows*eventRowHeight;
      canvas.style.setProperty("--activity-row",eventRowHeight+"px");
      const visibleRows=governWideMapByWeights
        ? context.records.filter(b=>V.isSurfacedKeyBroadcast(b,effRw)||(state.explicitSelected&&b.id===state.selected))
        : context.records;
      const allPoolBroadcasts=context.active?V.visible(win.candidates,state,data,model.eventMap):win.candidates;
      const useStaggerRows=viewport.days>=150&&mapWidth>=700;
      const mapMediaCtx=getActiveMediaContext({staggerRows:useStaggerRows,state});
      const broadcastPlan=V.broadcastLayout(visibleRows,state.selected,state.scene,viewport,mapWidth,{...mapMediaCtx,allBroadcasts:allPoolBroadcasts});
      const editPlan=V.editBubbleLayout(mapEdits,activeFocusedVid,viewport,mapWidth,model,{...mapMediaCtx,allEdits:scopedEditsAll,totalEditCount:allCollectedVideos.length,isShortCohort:isShortsMode});
      const shortsPillState=isShortsMode?mapScopeState:{...mapScopeState,videoKind:"youtube_short"};
      const ytPillState=(!isShortsMode&&!unifiedReplayOnly)?mapScopeState:{...mapScopeState,videoKind:"youtube_edit"};
      const shortsScopeRes=isShortsMode
        ? {scopedAll:scopedEditsAll,scopedKeys:scopedEditsKeys}
        : shortsForCurrentScope(collectedShorts(),{stateOverride:shortsPillState,unifiedReplayOnly:false});
      const shortsFilteredCount=(!governWideMapByWeights&&V.useAllEditsInScope(shortsPillState))?shortsScopeRes.scopedAll.length:(shortsScopeRes.scopedKeys||shortsScopeRes.scopedAll).length;
      const ytScopeRes=(!isShortsMode&&!unifiedReplayOnly)
        ? {scopedAll:scopedEditsAll,scopedKeys:scopedEditsKeys}
        : editsForCurrentScope(collectedEdits(),{stateOverride:ytPillState,unifiedReplayOnly:false});
      const ytFilteredCount=(!governWideMapByWeights&&V.useAllEditsInScope(ytPillState))?ytScopeRes.scopedAll.length:(ytScopeRes.scopedKeys||ytScopeRes.scopedAll).length;
      const shortCountInScope=collectedShorts().length;
      const versionMode=isShortsMode?"shorts":(state.videoKind==="youtube_edit"?"youtube":(unifiedReplayOnly?"replay":"all"));
      const isCombinedMap=versionMode==="all"&&mapKeyKind!=="replay"&&mapKeyKind!=="youtube"&&mapKeyKind!=="shorts"&&broadcastPlan.candidateCount>0&&editPlan.candidateCount>0;
      const isYoutubeMap=!isCombinedMap&&(versionMode==="youtube"||versionMode==="shorts"||(versionMode==="all"&&mapKeyKind==="youtube")||(versionMode==="all"&&broadcastPlan.candidateCount===0&&editPlan.candidateCount>0));
      const combinedPlan=isCombinedMap
        ? V.combinedMapLayout(visibleRows,mapEdits,{...state,focusedVideo:activeFocusedVid},viewport,mapWidth,model,{...mapMediaCtx,allBroadcasts:allPoolBroadcasts,allEdits:scopedEditsAll,totalEditCount:collectedEdits().length})
        : null;
      currentMapBroadcastIds=isCombinedMap
        ? (combinedPlan?.mappedBroadcastIds||[])
        : (isYoutubeMap?(editPlan?.mappedBroadcastIds||[]):(broadcastPlan?.mappedBroadcastIds||[]));
      for(const btn of document.querySelectorAll("#map-key-switch [data-map-key-kind]")){
        if(btn.dataset.mapKeyKind==="shorts")btn.hidden=shortCountInScope===0&&!isShortsMode;
        btn.setAttribute("aria-pressed",String(btn.dataset.mapKeyKind===versionMode));
      }
      if($("map-key-replay-count"))$("map-key-replay-count").textContent=String(broadcastPlan.candidateCount);
      if($("map-key-youtube-count")){
        $("map-key-youtube-count").textContent=String(ytFilteredCount);
      }
      if($("map-key-shorts-count"))$("map-key-shorts-count").textContent=String(isShortsMode?editPlan.candidateCount:shortsFilteredCount);
      const showAllBoth=V.useAllReplaysInScope(state)&&V.useAllEditsInScope(state);
      const showAllPoints=governWideMapByWeights?false:(isCombinedMap?showAllBoth:(isYoutubeMap?V.useAllEditsInScope(state):V.useAllReplaysInScope(state)));
      $("map-points").setAttribute("aria-label",isCombinedMap?(showAllPoints?"영상 날짜":"핵심 영상 날짜"):(isYoutubeMap?(showAllPoints?"유튜브 편집본 날짜":"핵심 유튜브 편집본 날짜"):(showAllPoints?"방송 날짜":"핵심 방송 날짜")));
      $("map-months").hidden=!showMonths;$("map-events").hidden=!eventHeight;$("map-events").style.height=eventHeight+"px";$("map-labels").replaceChildren();
      const activeThumbHeight=isCombinedMap
        ? (combinedPlan.bubbles.length?combinedPlan.bubbleHeight:0)
        : (isYoutubeMap
          ? (editPlan.bubbles.length?editPlan.bubbleHeight:(broadcastPlan.candidateCount>0?40:0))
          : (broadcastPlan.bubbles.length?broadcastPlan.bubbleHeight:(editPlan.candidateCount>0?40:0)));
      for(const [name,label,height,show]of [
        ["thumbnails",recordsOnly?"방송명":isCombinedMap?"핵심 영상":(isYoutubeMap?"핵심 유튜브":"핵심 다시보기"),activeThumbHeight,activeThumbHeight>0],
        ["points",isCombinedMap?(showAllPoints?"영상 날짜":"핵심 날짜"):(isYoutubeMap?(showAllPoints?"유튜브 날짜":"핵심 유튜브 날짜"):(showAllPoints?"방송":"핵심 방송")),44,true],
        ["months","월",30,showMonths],
        ["events","활동",eventHeight,!!eventHeight],
        ["heatmap","",116,true],
        ["axis","날짜",28,true]
      ]){if(!show)continue;const n=el("span","lane-label",label);n.dataset.lane=name;n.style.height=height+"px";$("map-labels").append(n);}
      for(const id of ["map-thumbnails","map-points","map-months","map-events","map-heatmap","map-axis"])$(id).replaceChildren();
      const pos=time=>V.position(time,viewport,true);
      if(isCombinedMap)renderCombinedMap(combinedPlan);
      else if(isYoutubeMap)renderEditMap(editPlan,broadcastPlan.candidateCount);
      else renderBroadcasts(broadcastPlan,editPlan.candidateCount);
      if(showMonths){let time=D.monthStart(win.period.start);while(time<viewport.endExclusive){const next=new Date(time);next.setUTCMonth(next.getUTCMonth()+1);const left=Math.max(time,viewport.start),right=Math.min(next.getTime(),viewport.endExclusive),month=D.iso(time).slice(0,7);
        const monthPixels=(right-left)/(viewport.endExclusive-viewport.start)*mapWidth;
        const monthNumber = String(new Date(time).getUTCMonth()+1);
        const compactLabel = library && monthPixels >= (monthNumber.length === 1 ? 9 : 15);
        const n=button("month-band",monthPixels>=32?monthNumber+"월":compactLabel?monthNumber:"",()=>setMonth(month));n.dataset.month=month;n.setAttribute("aria-pressed",String(state.monthScope===month));n.setAttribute("aria-label",month+" 방송 선택");n.title=month+" 방송 선택";n.style.setProperty("--x",V.position(left,viewport)+"%");n.style.setProperty("--w",(right-left)/(viewport.endExclusive-viewport.start)*100+"%");$("map-months").append(n);time=next.getTime();}}
      const storyTrackItems=laid.filter(it=>it.isStoryTrack);
      // Do not connect unrelated campaigns into a single series.
      if(storyTrackItems.length && (!library || primaryStoryEntry)){
        const storyRowIdx=storyTrackItems[0].row;
        const minA=Math.min(...storyTrackItems.map(x=>x.startPx)),maxA=Math.max(...storyTrackItems.map(x=>x.endPx));
        const minL=Math.min(...storyTrackItems.map(x=>x.labelStart));
        const rail=el("div","atlas-story-rail");
        rail.setAttribute("aria-hidden","true");
        rail.style.top=(storyRowIdx*eventRowHeight)+"px";
        rail.style.height=eventRowHeight+"px";
        rail.style.left=Math.max(0,minA)+"px";
        rail.style.width=Math.max(12,maxA-minA)+"px";
        $("map-events").append(rail);
        if(minL>=42 && storyTrackItems.length>1){
          const prefix=el("span","atlas-story-track-tag",primaryStoryEntry?.[1]?.shortLabel ? primaryStoryShort+" 스토리" : "스토리");
          prefix.setAttribute("aria-hidden","true");
          prefix.style.top=(storyRowIdx*eventRowHeight)+"px";
          prefix.style.left=Math.max(0,minL-72)+"px";
          $("map-events").append(prefix);
        }
      }
      for(const item of laid){
        if(item.row>=visibleEventRows)continue;
        const e=item.event,rangeKey=item.ranges.map(r=>r.startDate+"/"+r.endDate).join("|"),c=button("activity-anchor"+(item.single?" is-day":" is-range")+(item.episodic?" is-episodic":"")+(item.isStoryTrack?" is-story-track":"")+(item.above?" label-above":"")+(item.inside?" label-inside":""),null,()=>setEvent(e.id,rangeKey,true));
        c.style.left=item.start+"px";c.style.width=(item.end-item.start)+"px";c.style.top=(item.row*eventRowHeight)+"px";c.dataset.event=e.id;c.dataset.kind=e.kind;if(item.isStoryTrack)c.dataset.storyTrack="true";c.dataset.range=rangeKey;c.setAttribute("aria-pressed",String(state.event===e.id));c.classList.toggle("label-before",item.before);
        relationData(c,[],[e.id],true);
        const scope=V.activityScope(e,item.ranges),name=el("span","activity-title");name.append(el("span","activity-name",cleanServerText(item.shortTitle||e.title.split(" · ")[0])));if(scope.badge&&!item.isStoryTrack)name.append(el("small","activity-scope-badge",cleanServerText(scope.badge)));
        name.style.left=(item.labelStart-item.start)+"px";name.style.width=item.labelWidth+"px";
        if(item.ranges.length>1){
          const firstX=(item.ranges[0].single?item.ranges[0].anchor:item.ranges[0].startPx)-item.start;
          const lastX=(item.ranges.at(-1).single?item.ranges.at(-1).anchor:item.ranges.at(-1).endPx)-item.start;
          const conn=el("span","activity-connector-line");conn.setAttribute("aria-hidden","true");
          conn.style.left=firstX+"px";conn.style.width=Math.max(0,lastX-firstX)+"px";
          c.append(conn);
        }
        for(const range of item.ranges){
          const marker=el("span",range.single?"activity-circle":"activity-range");marker.setAttribute("aria-hidden","true");marker.dataset.start=range.startDate;marker.dataset.end=range.endDate;
          relationData(marker,V.activityRelationIds(model.catalog,e,range),[e.id]);
          marker.style.left=((range.single?range.anchor:range.startPx)-item.start)+"px";if(!range.single)marker.style.width=Math.max(1,range.endPx-range.startPx)+"px";c.append(marker);
        }
        c.append(name);c.setAttribute("aria-label",[cleanServerText(e.title),cleanServerText(scope.rangeLabel),cleanServerText(scope.personalLabel)].filter(Boolean).join(" · "));c.title=c.getAttribute("aria-label");$("map-events").append(c);
      }
      const activityButton=$("atlas-activities");
      const showMobileCollapse=mapWidth<640&&eventRows>5;
      if(showMobileCollapse){
        activityButton.hidden=false;
        activityButton.textContent=mobileEventsExpanded?"활동 접기 ▴":`활동 ${mapEvents.length}개 전체 펼치기 ▾`;
        activityButton.setAttribute("aria-label",activityButton.textContent);
        activityButton.onclick=()=>{mobileEventsExpanded=!mobileEventsExpanded;renderMap();};
      }else{
        activityButton.hidden=!mapEvents.length;activityButton.textContent="활동 "+mapEvents.length+"개";
        activityButton.setAttribute("aria-label","활동 "+mapEvents.length+"개 모두 보기");
        activityButton.onclick=()=>{
          const list=openMapDetail("활동 "+mapEvents.length+"개와 확인 날짜",activityButton);
          for(const e of mapEvents){const row=el("div","group-entry activity-overflow-entry"),choice=button("group-choice",null,()=>{closeGroup(false);setEvent(e.id);});
            const scope=V.activityScope(e);choice.append(el("strong","",cleanServerText(e.title)),el("small","scene-overflow-detail",cleanServerText(scope.rangeLabel)));if(scope.personalLabel)choice.append(el("small","scene-overflow-detail",cleanServerText(scope.personalLabel)));choice.dataset.event=e.id;relationData(choice,[],[e.id],true);row.append(choice);list.append(row);}
          list.querySelector("button")?.focus({preventScroll:true});$("group-panel").scrollIntoView({block:"nearest"});
        };
      }
      const coreIds=new Set(visibleRows.filter(b=>V.isSurfacedKeyBroadcast(b,effRw)).map(b=>b.id));
      const peakDates=new Set(
        chartMetricMode==="score"
          ? response.days.filter(d=>Number.isFinite(d.value)&&d.value>=60)
              .sort((a,b)=>(b.value-a.value)||a.date.localeCompare(b.date))
              .slice(0,8)
              .map(d=>d.date)
          : []
      );
      heatButtons=new Map();currentDayMap=new Map();
      const heatFrag=document.createDocumentFragment();
      const widthPct=(100/viewport.days)+"%";
      for(const day of response.days){
        const time=D.day(day.date);
        let entry=heatCellPool.get(day.date);
        if(!entry){
          const cell=button("heat-cell",null,null);
          cell.dataset.heatmapDate=day.date;
          cell.tabIndex=-1;
          const bar=el("span","response-bar");
          bar.setAttribute("aria-hidden","true");
          entry={cell,bar};
          heatCellPool.set(day.date,entry);
        }
        const {cell:c,bar}=entry;
        c.className="heat-cell"+(day.value===null?" is-missing":"")+(day.value===0?" is-zero":"")+(peakDates.has(day.date)?" is-peak-landmark":"");
        c.tabIndex=-1;
        c.dataset.keyOwner=String(H.keyOwnsBar(day,coreIds));c.dataset.ownerIds=(day.peakBroadcastIds||[]).join("|");c.style.setProperty("--x",V.position(time,viewport)+"%");c.style.setProperty("--w",widthPct);
        relationData(c,day.peakBroadcastIds||[],[],true);
        const height=scale.height(day.value);
        if(height!==null&&day.value>0){
          bar.className="response-bar heat-"+H.level(day.value,scale.thresholds);
          bar.style.setProperty("--bar-height",height+"%");
          if(bar.parentNode!==c)c.append(bar);
        }else if(bar.parentNode===c){
          bar.remove();
        }
        const dayLabelText = day.value === null
          ? (chartMetricMode === "duration" ? (day._uCount ? `방송 시간 기록 없음 · 유튜브 ${day._uCount}편` : "방송 기록 없음") : (chartMetricMode === "count" ? "기록 없음" : "비교 가능한 자료 없음"))
          : (chartMetricMode === "duration" ? `${scoreBasis} ${nf.format(day.value)}시간${day._bCount ? ` (${day._bCount}건)` : ""}${day._uCount ? ` · 유튜브 ${day._uCount}편` : ""}` : (chartMetricMode === "count" ? `방송 ${day._bCount || 0}건 · 유튜브 ${day._uCount || 0}편` : `${scoreBasis} ${nf.format(day.value)}${unit}`));
        c.setAttribute("aria-label", `${day.date} · ${dayLabelText}`);
        c.title=c.getAttribute("aria-label");
        heatButtons.set(day.date,c);currentDayMap.set(day.date,day);heatFrag.append(c);
      }
      const heatmapEl=$("map-heatmap");
      heatmapEl.append(heatFrag);
      const axis=$("map-labels").querySelector('[data-lane="heatmap"]');
      if (chartMetricMode === "score") {
        for(const range of V.missingRanges(response.days,viewport,mapWidth)){
          const shade=el("span","atlas-missing-range");shade.style.left=range.left+"px";shade.style.width=range.width+"px";shade.setAttribute("aria-hidden","true");
          if(range.width>=100)shade.append(el("span","","관측 자료 없음"));heatmapEl.prepend(shade);
        }
      }
      for(const tick of scale.ticks){const bottom=`calc(8px + (100% - 24px) * ${tick.percent/100})`,line=el("span","response-grid-line");line.style.bottom=bottom;line.setAttribute("aria-hidden","true");heatmapEl.prepend(line);const label=el("span","response-axis-value",compactNf.format(tick.value));label.style.bottom=bottom;label.title=nf.format(tick.value)+unit;axis.append(label);}
      $("response-scale").textContent = chartMetricMode === "duration"
        ? `0–${nf.format(activeChartMeta.maxCeil)}시간 · ${mappedCount}일`
        : (chartMetricMode === "count" ? `0–${nf.format(activeChartMeta.maxCeil)}건 · ${mappedCount}일` : "0–100점 · "+mappedCount+"편");
      $("response-caption").textContent = chartMetricMode === "duration"
        ? "수집된 방송의 실제 방송 시간(시간) 기록입니다. 반응 통계가 없는 채널이므로 점수를 임의 생성하지 않고 확인된 시간만 표시합니다."
        : (chartMetricMode === "count"
            ? "확인된 날짜별 방송 기록과 유튜브 업로드 수(건)입니다. 반응 통계가 없는 채널이므로 인기 점수를 임의 생성하지 않습니다."
            : ((chart.comparisonConflict?"비교 조건이 다른 점수는 같은 막대로 합치지 않습니다.":hasFullScore()?"전체 지표 비교 기준의 종합 점수입니다.":"실측 반응·단서 기준의 종합 점수입니다.")+" 날짜에 초점을 두면 원 수치와 해당 방송을 확인할 수 있습니다."));
      $("heat-colors").hidden=!scale.thresholds.length;$("heat-colors").title="막대 높이와 같은 표시값의 4단계";
      const peak=$("response-peak");peak.hidden=!response.peakDay;
      if(response.peakDay){
        const peakPrefix = chartMetricMode === "duration" ? "기간 최장" : (chartMetricMode === "count" ? "기간 최다" : "기간 최고");
        peak.textContent=`${peakPrefix} · ${dateLabel(D.day(response.peakDay.date))} · ${nf.format(response.peakDay.value)}${unit}`;
      }
      const chosen=model.broadcastMap.get(state.selected),focus=oldFocused&&heatButtons.has(oldFocused)?oldFocused:chosen&&heatButtons.has(D.iso(chosen.time))?D.iso(chosen.time):heatButtons.has(heatFocus)?heatFocus:response.days.at(-1)?.date;setHeatFocus(focus,!!oldFocused);
      for(const t of V.axisTicks(win.period,mapWidth)){const x=pos(t);if(x<0||x>100)continue;const n=el("span","axis-label",dateLabel(t));n.style.setProperty("--x",x+"%");$("map-axis").append(n);}
      if($("data-cutoff-note") && win?.period?.startDate && win?.period?.endDate && data?.defaultEndDate){
        const latestRecDate = model.catalog.at(-1)?.broadcastDate || "";
        const latestSuffix = latestRecDate && latestRecDate !== data.defaultEndDate ? ` · 최신 방송 ${latestRecDate.replaceAll("-",".")}` : "";
        const vmSummarySuffix = (library && data?.vodmatchSummary?.summaryKo) ? ` · ${data.vodmatchSummary.summaryKo}` : "";
        $("data-cutoff-note").textContent=`탐색 ${win.period.startDate.replaceAll("-",".")}–${win.period.endDate.replaceAll("-",".")} · 자료 기준일 ${data.defaultEndDate.replaceAll("-",".")}${latestSuffix}${vmSummarySuffix}`;
      }
      $("map-count").textContent=recordsOnly ? `방송 기록 ${visibleRows.length}건 · 활동 ${mapEvents.length}개` : context.active
        ? `조건 일치 다시보기·방송 ${broadcastPlan.candidateCount}건 · 편집본 ${editPlan.candidateCount}편 · 활동 ${mapEvents.length}개`
        : (isEffectiveAll()
            ? `기간 전체 다시보기·방송 ${broadcastPlan.candidateCount}건 · 편집본 ${editPlan.candidateCount}편 · 활동 ${mapEvents.length}개`
            : `추천 다시보기·방송 ${broadcastPlan.candidateCount}건 · 추천 편집본 ${editPlan.candidateCount}편 · 활동 ${mapEvents.length}개`);
      $("zoom-out").disabled=state.viewEnd-state.viewStart>=win.domain.endExclusive-win.domain.start-1;$("zoom-in").disabled=state.viewEnd-state.viewStart<=win.domain.minSpan+1;
      renderOverview();markSelection(true);
    }
    function markSelection(mapOnly=false) {
      const root=mapOnly?($("period-map")||document):document;
      const context=V.mapContext(win,state,data,model.eventMap,{unifiedReplayOnly});
      const filterPoolIds=context.active?new Set(V.visible(win.candidates,state,data,model.eventMap).map(b=>b.id)):null;
      const inScopeMapIds=context.active?currentMapBroadcastIds.filter(id=>filterPoolIds.has(id)):currentMapBroadcastIds;
      const matching=new Set([...context.matchingIds,...(context.active?inScopeMapIds:[])]);
      const rowIdSet=new Set([...rows.map(b=>b.id),...inScopeMapIds]);
      for(const n of root.querySelectorAll("[data-broadcast]")){const yes=n.dataset.broadcast===state.selected&&(!n.dataset.scene||n.dataset.scene===state.scene)&&!focusedStandaloneEdit;n.classList.toggle("is-selected",yes);n.classList.toggle("is-outside-scope",!rowIdSet.has(n.dataset.broadcast));n.setAttribute("aria-pressed",String(yes));}
      for(const n of root.querySelectorAll("[data-broadcast-ids]")){const ids=n.dataset.broadcastIds.split("|"),yes=ids.includes(state.selected)&&!focusedStandaloneEdit;n.classList.toggle("is-selected",yes);n.classList.toggle("is-outside-scope",!ids.some(id=>rowIdSet.has(id)));if(n.tagName==="BUTTON"||n.getAttribute("role")==="button")n.setAttribute("aria-pressed",String(yes));}
      for(const n of $("map-canvas").querySelectorAll(".atlas-diamond,.atlas-image,.atlas-connectors line,.atlas-connectors path,.heat-cell")){
        const inScope=splitIds(n.dataset.relationBroadcastIds).some(id=>matching.has(id));
        n.classList.toggle("is-in-scope",context.active&&inScope);
        if(n.classList.contains("atlas-diamond")&&!n.classList.contains("is-yt-diamond"))n.classList.toggle("is-outside-scope",context.active&&!inScope);
      }
      const b=focusedStandaloneEdit?null:model.broadcastMap.get(state.selected),cursor=$("map-cursor");cursor.hidden=!b||b.time+D.DAY/2<state.viewStart||b.time+D.DAY/2>=state.viewEnd;if(!cursor.hidden)cursor.style.setProperty("--x",V.position(b.time,win.viewport,true)+"%");
      const selDate=b?D.iso(b.time):"";
      for(const [date,c]of heatButtons)c.setAttribute("aria-pressed",String(!!selDate&&date===selDate));
      paintRelations();
    }
    function buildUnifiedGroups() {
      const replayItems=[];
      const editItems=[];
      const isShortsMode=state.videoKind==="youtube_short";
      const allEdits=isShortsMode?collectedShorts():collectedEdits();
      const {scopedAll,scopedKeys}=isShortsMode?shortsForCurrentScope(allEdits):editsForCurrentScope(allEdits);
      const activeEdits=V.useAllEditsInScope(state)?scopedAll:(scopedKeys||scopedAll);
      const includeReplays=state.videoKind!=="youtube_edit"&&!isShortsMode;
      const includeEdits=!unifiedReplayOnly&&(!state.videoKind||state.videoKind==="youtube_edit"||isShortsMode);

      if(includeReplays){
        for(const b of rows){
          const copy=viewerCopy(b);
          const verifiedVod=b.links?.vod?.matchStatus==="verified"?b.links.vod:null;
          const activeReplay=(b.links?.youtubeReplays||[]).find(r=>r.matchStatus!=="held"&&r.playbackStatus==="playable"&&r.relationScope!=="same_day_shared"&&isEligibleReplay(r,b)&&(!V.videoMatchesActiveScope||V.videoMatchesActiveScope(r,b,getActiveMediaContext())))
            ||(b.links?.youtubeReplays||[]).find(r=>r.matchStatus!=="held"&&r.playbackStatus==="playable"&&isEligibleReplay(r,b)&&(!V.videoMatchesActiveScope||V.videoMatchesActiveScope(r,b,getActiveMediaContext())))
            ||(b.links?.youtubeReplays||[]).find(r=>r.matchStatus!=="held"&&isEligibleReplay(r,b)&&(!V.videoMatchesActiveScope||V.videoMatchesActiveScope(r,b,getActiveMediaContext())))||null;
          const useYoutubeReplay=Boolean(state.videoKind==="youtube_full_replay"&&activeReplay)||Boolean(activeReplay&&(!verifiedVod||!isAccessibleChzzkVod(verifiedVod)));
          const target=useYoutubeReplay?activeReplay:verifiedVod;
          const isAgeGatedChzzk=!useYoutubeReplay&&target?.playbackStatus==="restricted"&&Boolean(D.externalUrl(target?.url));
          const kindLabel=target?(useYoutubeReplay?(activeReplay.exactClockVerified||activeReplay.relationScope!=="same_day_shared"?"YouTube 풀 다시보기":"YouTube 다시보기"):(isAgeGatedChzzk?"치지직 (연령 확인)":"치지직 다시보기")):"기록만 있음";
          const kindCls=target?(useYoutubeReplay?"is-yt-replay":"is-chzzk"):"is-record-only";
          const playBtnCls=useYoutubeReplay?"is-yt-replay":(isAgeGatedChzzk?"is-chzzk is-age-gated":"is-chzzk");
          const playIcon=useYoutubeReplay?"youtube":"chzzk";
          const playText=isAgeGatedChzzk?"다시보기 (연령 확인)":"다시보기";
          const editsCount=(b.links?.edits||[]).filter(e=>e.matchStatus!=="held").length;
          const bViews=pureReplayViews(b);
          const tierInfo=itemHighlightTier("replay",{viewCount:bViews,isKey:V.isSurfacedKeyBroadcast(b,state.replayWeight),isStory:copy.isWutheringStory,broadcast:b});
          const rowCleanTitle=stripChannelPrefix(copy.title);
          const rowDateMain=dateLabel(b.time);
          const storyRule = copy.isWutheringStory ? storyRuleForBroadcast(b) : null;
          const storyShort = storyRule?.shortLabel || "";
          const storyCat = storyRule?.category || primaryStoryCategory;
          const rowDateSub = recordsOnly && b.durationSeconds > 0 ? compactSeconds(b.durationSeconds) : storyShort && state.category !== storyCat ? `방송 · ${storyShort}` : "방송일";
          const repScene=V.representativeScene(b,"");
          const rawPlayUrl=(useYoutubeReplay?target?.playbackStatus!=="restricted":isAccessibleChzzkVod(target))?target?.url:null;
          const segSeekSec=Number.isFinite(copy.segmentSeekSec)&&copy.segmentSeekSec>=60?Math.floor(copy.segmentSeekSec):null;
          const playUrl=(rawPlayUrl&&segSeekSec&&V.buildVodSeekUrl)?V.buildVodSeekUrl(rawPlayUrl,segSeekSec):rawPlayUrl;
          const effectivePlayText=segSeekSec?`${compactSeconds(segSeekSec)} 구간`:playText;
          const secondaryReplayRaw=(!useYoutubeReplay&&activeReplay&&activeReplay.playbackStatus!=="restricted"&&activeReplay.relationScope!=="same_day_shared")?activeReplay.url:null;
          const secondaryReplayUrl=(secondaryReplayRaw&&segSeekSec&&V.buildVodSeekUrl)?V.buildVodSeekUrl(secondaryReplayRaw,segSeekSec):secondaryReplayRaw;
          replayItems.push({
            kindGroup:"replay",
            id:b.id,
            broadcast:b,
            edit:null,
            time:b.time,
            dateText:[rowDateMain, rowDateSub].filter(Boolean).join(" · "),
            dateMain:rowDateMain,
            dateSub:rowDateSub,
            dateSubKind:"broadcast",
            isoDate:D.iso(b.time),
            title:rowCleanTitle,
            why:cleanBroadcastWhy(V.conciseWatchContext(b,copy,model.eventMap), rowCleanTitle),
            orderedSegments:copy.orderedSegments||null,
            kindLabel,
            kindCls,
            playBtnCls,
            playIcon,
            playText:effectivePlayText,
            tier:tierInfo.tier,
            tierLabel:tierInfo.label,
            score:null,
            viewCount:bViews,
            peakCount:Math.max(0,b?.metrics?.peakViewers?.value||0,b?.metrics?.concurrentPeak?.value||0),
            durationSeconds:Number.isFinite(b.durationSeconds)?b.durationSeconds:null,
            lokiUrl:b.links?.loki?.matchStatus==="verified"?b.links.loki.url:null,
            rankScore:V.replayKeyWeight(b),
            sceneCount:0,
            editsCount,
            isPlayable:Boolean(playUrl||secondaryReplayUrl),
            playUrl,
            secondaryReplayUrl,
            viewsTitle:replayViewsTooltip(b),
            segmentPlayUrl:segSeekSec?playUrl:null,
            segmentSeekSec:segSeekSec,
            thumbObj:displayThumbnail(b,repScene)||b.vodThumbnail||b.thumbnail,
            fallbackThumb:b.vodThumbnail||b.thumbnail||null,
            fallbackYtUrl:V.fallbackYoutubeReplayThumbUrl?V.fallbackYoutubeReplayThumbUrl(b,getActiveMediaContext()):null,
            thumbUrl:preferredBroadcastThumbUrl(b)||((useYoutubeReplay&&!(V.hasNonYoutubeBroadcastThumbnail&&V.hasNonYoutubeBroadcastThumbnail(b,getActiveMediaContext()))&&(!V.videoMatchesActiveScope||V.videoMatchesActiveScope(activeReplay,b,getActiveMediaContext())))?V.youtubeThumbUrl(activeReplay):null),
            elioStory:copy.elioStory||null
          });
        }
      }
      if(includeEdits){
        const editDispMap=currentEditDisplayMap(activeEdits);
        for(const e of activeEdits){
          const info=resolveEditPrimary(e,editDispMap);
          const primaryB=info.primaryBroadcast;
          if(state.sceneOnly&&(!primaryB||!V.scenes(primaryB).length))continue;
          const dDesc=V.describeEditDate?V.describeEditDate(e):null;
          const dStr=info.dispDateStr||e.broadcastDate||e.publishedDate||"";
          const t=D.day(dStr);
          const validT=Number.isFinite(t)?t:(primaryB?primaryB.time:0);
          const ytViews=Number.isFinite(e.metrics?.views?.value)?e.metrics.views.value:0;
          const ytLikes=Number.isFinite(e.metrics?.likes?.value)?e.metrics.likes.value:0;
          const isShortItem=isShortsMode||e.videoKind==="youtube_short"||Boolean(e.isShort);
          const eWeight=isShortItem?V.shortKeyWeight(e):V.editKeyWeight(e);
          const edMainDate=dDesc?.mainDate||(info.bDate||(e.publishedDate?e.publishedDate.slice(5).replace("-","."):""));
          const edSubDate=dDesc?.subLabel||"";
          const dateBadge=dDesc?.inlineLabel||[edSubDate,edMainDate].filter(Boolean).join(" ");
          const eCopy=primaryB?viewerCopy(primaryB):null;
          const eTier=itemHighlightTier(isShortItem?"short":"edit",{viewCount:ytViews,likeCount:ytLikes,editWeight:eWeight,edit:e,isStory:Boolean(eCopy?.isWutheringStory)});
          const deadEdit=V.isUnplayableDeadVideo(e);
          editItems.push({
            kindGroup:"edit",
            id:`edit:${e.videoId||e.url}`,
            broadcast:primaryB,
            edit:e,
            time:validT,
            dateText:dateBadge,
            dateMain:edMainDate,
            dateSub:edSubDate,
            dateSubKind:dDesc?.kind||"upload",
            isoDate:dDesc?.isoDate||dStr||e.publishedDate||"",
            title:stripChannelPrefix(e.title),
            why:editHookText(e, primaryB),
            kindLabel:editLabel(e,isShortItem?"YouTube 쇼츠":"YouTube 편집 영상"),
            kindCls:"is-edit",
            playBtnCls:"is-yt-edit",
            playIcon:"youtube",
            playText:"재생",
            tier:eTier.tier,
            tierLabel:eTier.label,
            score:null,
            viewCount:ytViews,
            likeCount:ytLikes,
            durationSeconds:Number.isFinite(e.durationSeconds)?e.durationSeconds:null,
            lokiUrl: resolveEditLokiUrl(e, primaryB),
            rankScore:eWeight,
            sceneCount:0,
            editsCount:0,
            isPlayable:!deadEdit&&Boolean(e.url),
            isDeadVideo:deadEdit,
            playUrl: !deadEdit ? D.externalUrl(e.url) : null,
            secondaryReplayUrl: (!primaryB && !deadEdit && e.sourceReplays?.[0]?.playbackStatus !== "restricted" && e.sourceReplays?.[0]?.url) ? D.externalUrl(e.sourceReplays[0].url) : null,
            segmentPlayUrl: null,
            segmentSeekSec:null,
            thumbObj:null,
            fallbackThumb:null,
            thumbUrl:V.youtubeThumbUrl(e),
            elioStory:eCopy?eCopy.elioStory||null:null
          });
        }
      }
      if (picksOnlyFilter) {
        const seenReplay = new Set();
        const seenEdit = new Set();
        const pickReplayRows = [];
        const pickEditRows = [];
        const allEditsPool = [...collectedEdits(), ...collectedShorts()];
        const editByVid = new Map();
        for (const e of allEditsPool) { if (e?.videoId && !editByVid.has(e.videoId)) editByVid.set(e.videoId, e); }
        for (const entry of recapPicks.values()) {
          if (entry.kind === "edit" && entry.videoId) {
            const e = editByVid.get(entry.videoId);
            if (e && !seenEdit.has(e.videoId)) {
              seenEdit.add(e.videoId);
              const primaryB = (entry.broadcastId && model.broadcastMap.get(entry.broadcastId)) || (e.broadcastId && model.broadcastMap.get(e.broadcastId)) || null;
              const dDesc = V.describeEditDate ? V.describeEditDate(e) : null;
              const dStr = entry.date || e.broadcastDate || e.publishedDate || "";
              const t = D.day(dStr);
              const ytViews = Number.isFinite(e.metrics?.views?.value) ? e.metrics.views.value : 0;
              const ytLikes = Number.isFinite(e.metrics?.likes?.value) ? e.metrics.likes.value : 0;
              const isShortItem = e.videoKind === "youtube_short" || Boolean(e.isShort);
              const eWeight = isShortItem ? V.shortKeyWeight(e) : V.editKeyWeight(e);
              const eCopy = primaryB ? viewerCopy(primaryB) : null;
              const eTier = itemHighlightTier(isShortItem ? "short" : "edit", { viewCount: ytViews, likeCount: ytLikes, editWeight: eWeight, edit: e, isStory: Boolean(eCopy?.isWutheringStory) });
              const deadEdit = V.isUnplayableDeadVideo(e);
              pickEditRows.push({
                kindGroup: "edit",
                id: `edit:${e.videoId || e.url}`,
                broadcast: primaryB,
                edit: e,
                time: Number.isFinite(t) ? t : (primaryB ? primaryB.time : 0),
                dateText: dDesc?.inlineLabel || dStr.replaceAll("-", "."),
                dateMain: dDesc?.mainDate || (dStr ? dStr.slice(5).replace("-", ".") : ""),
                dateSub: dDesc?.subLabel || "",
                dateSubKind: dDesc?.kind || "upload",
                isoDate: dDesc?.isoDate || dStr || e.publishedDate || "",
                title: stripChannelPrefix(e.title),
                why: entry.awardTag ? `[${entry.awardTag}] ${editHookText(e, primaryB)}` : editHookText(e, primaryB),
                kindLabel: isShortItem ? "YouTube 쇼츠" : "YouTube 편집 영상",
                kindCls: "is-edit",
                playBtnCls: "is-yt-edit",
                playIcon: "youtube",
                playText: "재생",
                tier: eTier.tier,
                tierLabel: eTier.label,
                score: null,
                viewCount: ytViews,
                likeCount: ytLikes,
                durationSeconds: Number.isFinite(e.durationSeconds) ? e.durationSeconds : null,
                lokiUrl: resolveEditLokiUrl(e, primaryB),
                rankScore: eWeight,
                sceneCount: 0,
                editsCount: 0,
                isPlayable: !deadEdit && Boolean(e.url),
                isDeadVideo: deadEdit,
                playUrl: !deadEdit ? D.externalUrl(e.url) : null,
                secondaryReplayUrl: (!primaryB && !deadEdit && e.sourceReplays?.[0]?.playbackStatus !== "restricted" && e.sourceReplays?.[0]?.url) ? D.externalUrl(e.sourceReplays[0].url) : null,
                segmentPlayUrl: null,
                segmentSeekSec: null,
                thumbObj: null,
                fallbackThumb: null,
                thumbUrl: V.youtubeThumbUrl(e),
                elioStory: eCopy ? eCopy.elioStory || null : null
              });
            }
          } else {
            const b = model.broadcastMap.get(entry.broadcastId || entry.id);
            if (b && !seenReplay.has(b.id)) {
              seenReplay.add(b.id);
              const copy = viewerCopy(b);
              const verifiedVod = b.links?.vod?.matchStatus === "verified" ? b.links.vod : null;
              const activeReplay = (b.links?.youtubeReplays || []).find(r => r.matchStatus !== "held" && r.playbackStatus === "playable" && r.relationScope !== "same_day_shared" && isEligibleReplay(r, b))
                || (b.links?.youtubeReplays || []).find(r => r.matchStatus !== "held" && r.playbackStatus === "playable" && isEligibleReplay(r, b))
                || (b.links?.youtubeReplays || []).find(r => r.matchStatus !== "held" && isEligibleReplay(r, b)) || null;
              const useYoutubeReplay = Boolean(activeReplay && !isAccessibleChzzkVod(verifiedVod));
              const target = useYoutubeReplay ? activeReplay : verifiedVod;
              const isAgeGatedChzzk = !useYoutubeReplay && target?.playbackStatus === "restricted" && Boolean(D.externalUrl(target?.url));
              const bViews = pureReplayViews(b);
              const tierInfo = itemHighlightTier("replay", { viewCount: bViews, isKey: V.isSurfacedKeyBroadcast(b, state.replayWeight), isStory: copy.isWutheringStory, broadcast: b });
              const rowCleanTitle = stripChannelPrefix(copy.title);
              const repScene = V.representativeScene(b, "");
              const playUrl = (useYoutubeReplay ? target?.playbackStatus !== "restricted" : isAccessibleChzzkVod(target)) ? target?.url : null;
              const secondaryReplayUrl = (!useYoutubeReplay && activeReplay && activeReplay.playbackStatus !== "restricted" && activeReplay.relationScope !== "same_day_shared") ? activeReplay.url : null;
              pickReplayRows.push({
                kindGroup: "replay",
                id: b.id,
                broadcast: b,
                edit: null,
                time: b.time,
                dateText: `${dateLabel(b.time)} · 방송일`,
                dateMain: dateLabel(b.time),
                dateSub: "방송일",
                dateSubKind: "broadcast",
                isoDate: D.iso(b.time),
                title: rowCleanTitle,
                why: entry.awardTag ? `[${entry.awardTag}] ${cleanBroadcastWhy(V.conciseWatchContext(b, copy, model.eventMap), rowCleanTitle)}` : cleanBroadcastWhy(V.conciseWatchContext(b, copy, model.eventMap), rowCleanTitle),
                orderedSegments: copy.orderedSegments || null,
                kindLabel: target ? (useYoutubeReplay ? "YouTube 다시보기" : (isAgeGatedChzzk ? "치지직 (연령 확인)" : "치지직 다시보기")) : "기록만 있음",
                kindCls: target ? (useYoutubeReplay ? "is-yt-replay" : "is-chzzk") : "is-record-only",
                playBtnCls: useYoutubeReplay ? "is-yt-replay" : (isAgeGatedChzzk ? "is-chzzk is-age-gated" : "is-chzzk"),
                playIcon: useYoutubeReplay ? "youtube" : "chzzk",
                playText: isAgeGatedChzzk ? "다시보기 (연령 확인)" : "다시보기",
                tier: tierInfo.tier,
                tierLabel: tierInfo.label,
                score: null,
                viewCount: bViews,
                peakCount: Math.max(0, b?.metrics?.peakViewers?.value || 0, b?.metrics?.concurrentPeak?.value || 0),
                durationSeconds: Number.isFinite(b.durationSeconds) ? b.durationSeconds : null,
                lokiUrl: b.links?.loki?.matchStatus === "verified" ? b.links.loki.url : null,
                rankScore: V.replayKeyWeight(b),
                sceneCount: 0,
                editsCount: (b.links?.edits || []).filter(e => e.matchStatus !== "held").length,
                isPlayable: Boolean(playUrl || secondaryReplayUrl),
                playUrl,
                secondaryReplayUrl,
                viewsTitle: replayViewsTooltip(b),
                segmentPlayUrl: null,
                segmentSeekSec: null,
                thumbObj: displayThumbnail(b, repScene) || b.vodThumbnail || b.thumbnail,
                fallbackThumb: b.vodThumbnail || b.thumbnail || null,
                fallbackYtUrl: V.fallbackYoutubeReplayThumbUrl ? V.fallbackYoutubeReplayThumbUrl(b, getActiveMediaContext()) : null,
                thumbUrl: preferredBroadcastThumbUrl(b) || (useYoutubeReplay ? V.youtubeThumbUrl(activeReplay) : null),
                elioStory: copy.elioStory || null
              });
            }
          }
        }
        const pSorter = (a, b) => (a.time - b.time) || a.id.localeCompare(b.id);
        pickEditRows.sort(pSorter);
        pickReplayRows.sort(pSorter);
        return { editItems: pickEditRows, replayItems: pickReplayRows, total: pickEditRows.length + pickReplayRows.length, totalAll: pickEditRows.length + pickReplayRows.length, sorter: pSorter };
      }
      const sorter=state.sort==="oldest"
        ? (a,b)=>(a.time-b.time)||(a.kindGroup===b.kindGroup?0:(a.kindGroup==="replay"?-1:1))||a.id.localeCompare(b.id)
        : state.sort==="date"
          ? (a,b)=>(b.time-a.time)||(b.viewCount-a.viewCount)||a.id.localeCompare(b.id)
          : state.sort==="views"
            ? (a,b)=>(b.viewCount-a.viewCount)||(b.time-a.time)||a.id.localeCompare(b.id)
            : (a,b)=>((b.isPlayable!==false?1:0)-(a.isPlayable!==false?1:0))||(b.rankScore-a.rankScore)||(b.viewCount-a.viewCount)||(b.time-a.time)||a.id.localeCompare(b.id);
      editItems.sort(sorter);
      replayItems.sort(sorter);
      const totalAll = (includeReplays ? win.candidates.length : 0) + (includeEdits ? scopedAll.length : 0);
      return { editItems, replayItems, total: editItems.length + replayItems.length, totalAll, sorter };
    }
    function renderListRow(it, ul) {
      const li=el("li","broadcast-entry"+(it.broadcast?.isKey?"":" is-record"));
      const c=button("broadcast-row",null,()=>{
        if(it.kindGroup==="replay"&&it.broadcast){
          selectBroadcast(it.broadcast.id,c,"","",false,"",{sourceZone:"list"});
        }else if(it.edit&&it.broadcast){
          const firstScene=it.edit.verifiedIntervals?.find(iv=>iv.sceneId)?.sceneId||"";
          selectBroadcast(it.broadcast.id,c,firstScene,it.edit.videoId||"",false,it.edit.videoId||"",{sourceZone:"list",explicitScene:false});
        }else if(it.edit){
          selectStandaloneEdit(it.edit,c,false,{sourceZone:"list"});
        }
      });
      c.dataset.returnKey = `row-${it.id}`;
      c.dataset.sourceZone = "list";
      if(it.broadcast)c.dataset.broadcast=it.broadcast.id;
      c.setAttribute("aria-controls","selection-panel");
      c.setAttribute("aria-label",[it.dateText,it.kindLabel,it.title].filter(Boolean).join(" · "));

      const dates=el("span","row-date");
      const timeEl=el("time","",it.dateMain||it.dateText);
      if(it.isoDate)timeEl.dateTime=it.isoDate;
      dates.append(timeEl);
      if(it.dateSub)dates.append(el("small",it.dateSubKind==="upload"?"row-date-sub is-upload":"row-date-sub",it.dateSub));
      c.append(dates);

      const ytRowBox=ytThumbFrame(it.thumbUrl,"row-thumb","",it.thumbObj,it.fallbackThumb,160,90,()=>{c.classList.remove("has-thumb");li.classList.remove("has-row-thumb");});
      if(ytRowBox){
        if(Number.isFinite(it.durationSeconds)&&it.durationSeconds>0)ytRowBox.append(el("span","row-thumb-dur",compactSeconds(it.durationSeconds)));
        c.classList.add("has-thumb");li.classList.add("has-row-thumb");c.append(ytRowBox);
      }else if(it.thumbObj){
        const image=imageFrame(it.thumbObj,"row-thumb","",it.fallbackThumb,{fallbackUrl:it.fallbackYtUrl});
        if(image){
          if(Number.isFinite(it.durationSeconds)&&it.durationSeconds>0)image.append(el("span","row-thumb-dur",compactSeconds(it.durationSeconds)));
          c.classList.add("has-thumb");li.classList.add("has-row-thumb");c.append(image);
        }else if(it.kindGroup==="replay"){
          const box=el("span","row-thumb is-record-only");
          box.append(el("span","row-thumb-placeholder","이미지 없음"));
          c.classList.add("has-thumb");li.classList.add("has-row-thumb");c.append(box);
        }
      }else if(it.kindGroup==="replay"){
        const box=el("span","row-thumb is-record-only");
        box.append(el("span","row-thumb-placeholder",recordsOnly?"이미지 없음":"다시보기 미확보"));
        c.classList.add("has-thumb");li.classList.add("has-row-thumb");c.append(box);
      }else if(it.kindGroup==="edit"){
        const box=el("span","row-thumb is-record-only");
        box.append(el("span","row-thumb-placeholder",it.isDeadVideo?"비공개·삭제됨":"썸네일 미확인"));
        c.classList.add("has-thumb");li.classList.add("has-row-thumb");c.append(box);
      }

      const text=el("span","row-copy");
      const titleLine=el("strong","row-title","");
      if (!recordsOnly) titleLine.append(icon(it.playIcon,"platform-icon row-platform-icon "+it.kindCls));
      if(it.tierLabel){
        titleLine.append(el("span","row-tier-chip is-"+it.tier,it.tierLabel));
      }
      titleLine.append(document.createTextNode(it.title));
      text.append(titleLine);
      if(Array.isArray(it.orderedSegments)&&it.orderedSegments.length>=2){
        const segStrip=el("div","row-segment-steps");
        it.orderedSegments.slice(0,4).forEach((sg,idx)=>{
          if(idx>0)segStrip.append(el("span","segment-step-arrow","→"));
          const shortNm=sg.title.length>20?sg.title.slice(0,19)+"…":sg.title;
          const lbl=`${sg.partIndex}부 ${shortNm}`;
          const segSeek=Number.isFinite(sg.startOffsetSec)&&sg.startOffsetSec>=60?sg.startOffsetSec:null;
          const segUrl=(segSeek&&it.broadcast?.links?.vod?.url&&isAccessibleChzzkVod(it.broadcast.links.vod)&&V.buildVodSeekUrl)
            ? V.buildVodSeekUrl(it.broadcast.links.vod.url,segSeek):null;
          const node=segUrl?link(segUrl,"","segment-step-pill"+(sg.isMatched?" is-matched":"")):el("span","segment-step-pill"+(sg.isMatched?" is-matched":""));
          node.title=`${sg.partIndex}부 · ${sg.title}`+(segSeek?` (${compactSeconds(segSeek)}~)`:"");
          node.append(el("span","",lbl));
          if(segSeek)node.append(el("span","seg-time",compactSeconds(segSeek)));
          segStrip.append(node);
        });
        text.append(segStrip);
      }
      if(it.why)text.append(el("span","row-why",it.why));

      const metricChips=buildMetricChips({
        views:it.viewCount,
        viewsTitle:it.viewsTitle||"",
        peak:it.peakCount||0,
        likes:it.kindGroup==="edit"?it.likeCount:0,
        editsCount:it.kindGroup==="replay"?it.editsCount:0,
        hasLoki:false
      });
      if(metricChips.length){
        const discWrap=el("span","row-discovery meta-chip-row");
        for(const chip of metricChips)discWrap.append(chip);
        text.append(discWrap);
      }
      c.append(text);

      li.append(c);
      const hasRowElio = Boolean(it.elioStory && D.externalUrl(it.elioStory.primaryUrl));
      if(it.playUrl||it.secondaryReplayUrl||hasRowElio||it.lokiUrl){
        const group=el("div","row-play-group");
        if(it.playUrl){
          const playA=link(it.playUrl,"","row-play is-full-dest "+it.playBtnCls);
          if(playA){
            playA.append(icon(it.playIcon,"platform-icon tiny"),el("span","row-play-label",it.playText+" ↗"));
            playA.setAttribute("aria-label",`${it.title} · ${it.kindLabel} 재생 (새 탭)`);
            group.append(playA);
          }
        }
        if(it.secondaryReplayUrl){
          const ytRepA=link(it.secondaryReplayUrl,"","row-play is-aux-action is-yt-replay");
          if(ytRepA){
            ytRepA.append(icon("youtube","platform-icon tiny"),el("span","row-play-label","YouTube ↗"));
            ytRepA.setAttribute("aria-label",`${it.title} · YouTube 풀 다시보기 재생 (새 탭)`);
            group.append(ytRepA);
          }
        }
        if(it.lokiUrl){
          const lokiA=link(it.lokiUrl,"","row-play is-aux-action is-loki-action");
          if(lokiA){
            lokiA.append(icon("list","tiny"),el("span","row-play-label","AI 요약 ↗"));
            lokiA.setAttribute("aria-label",`${it.title} AI 요약 (새 탭)`);
            group.append(lokiA);
          }
        }
        if(hasRowElio){
          const storyA=link(it.elioStory.primaryUrl,"","row-play is-aux-action is-elio-story");
          if(storyA){
            storyA.append(icon("story","tiny"),el("span","row-play-label","스토리 ↗"));
            storyA.setAttribute("aria-label",`${it.elioStory.primaryLabel} (새 탭)`);
            storyA.title=it.elioStory.primaryLabel;
            group.append(storyA);
          }
        }
        const pickMeta = it.kindGroup === "replay" && it.broadcast
          ? makePickMeta(it.broadcast.id, "broadcast", it.title, it.broadcast.id, "")
          : makePickMeta(it.edit?.videoId ? `yt:${it.edit.videoId}` : it.id, "edit", it.title, it.broadcast?.id || "", it.edit?.videoId || "");
        group.append(createPickToggleBtn(pickMeta, "pick-toggle-btn"));
        if(group.children.length){
          li.classList.add("has-row-actions");
          li.append(group);
        }
      }
      ul.append(li);
    }
    let listRenderToken = 0, listRenderRaf = 0;
    function scheduleRemainingRows(token, queues) {
      const hasMore = () => queues.some(q => q.idx < q.items.length);
      if (!hasMore()) return;
      if (typeof requestAnimationFrame !== "function") {
        for (const q of queues) {
          while (q.idx < q.items.length) renderListRow(q.items[q.idx++], q.container);
        }
        return;
      }
      const pump = () => {
        listRenderRaf = 0;
        if (token !== listRenderToken) return;
        let budget = 16;
        for (const q of queues) {
          if (budget <= 0) break;
          const frag = document.createDocumentFragment();
          while (q.idx < q.items.length && budget > 0) {
            renderListRow(q.items[q.idx++], frag);
            budget -= 1;
          }
          if (frag.childNodes.length) {
            q.container.append(frag);
            if (typeof q.container._carouselSync === "function") q.container._carouselSync();
          }
        }
        if (token === listRenderToken && hasMore()) {
          listRenderRaf = requestAnimationFrame(pump);
        }
      };
      listRenderRaf = requestAnimationFrame(pump);
    }
    function wireHorizontalCarousel(trackEl, prevBtn, nextBtn, navWrap = null) {
      if (!trackEl || !prevBtn || !nextBtn) return;
      const syncBtns = () => {
        const { scrollWidth, clientWidth, scrollLeft } = trackEl;
        const overflow = scrollWidth - clientWidth > 6;
        if (navWrap) navWrap.hidden = !overflow;
        prevBtn.disabled = !overflow || scrollLeft <= 2;
        nextBtn.disabled = !overflow || scrollLeft + clientWidth >= scrollWidth - 2;
      };
      const stepScroll = dir => {
        const dist = Math.max(250, Math.round((trackEl.clientWidth || 520) * 0.78));
        trackEl.scrollBy({ left: dir * dist, behavior: "smooth" });
      };
      prevBtn.onclick = () => stepScroll(-1);
      nextBtn.onclick = () => stepScroll(1);
      if (trackEl.dataset.carouselWired !== "1") {
        trackEl.dataset.carouselWired = "1";
        trackEl.addEventListener("scroll", () => {
          const ctrl = trackEl._carouselSync;
          if (ctrl) ctrl();
        }, { passive: true });
        trackEl.addEventListener("wheel", e => {
          if (trackEl.scrollWidth <= trackEl.clientWidth + 6) return;
          if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
            const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
            if (!dx) return;
            e.preventDefault();
            trackEl.scrollLeft += dx;
          }
        }, { passive: false });
      }
      trackEl._carouselSync = syncBtns;
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(syncBtns);
      else syncBtns();
    }
    let listSections = null;
    function ensureListSections() {
      if (listSections) return listSections;
      const makeInlineSlider = ({ boxId, inputId, valId, resetId, iconName, kindClass, labelText, ariaLabel, titleText, onInput }) => {
        const box = el("label", `weight-mini-ctrl is-list-inline ${kindClass}`);
        box.id = boxId;
        box.htmlFor = inputId;
        box.title = titleText;
        const lbl = el("span", "weight-mini-label");
        lbl.append(icon(iconName, `tiny platform-icon ${kindClass === "is-replay" ? "is-chzzk" : "is-youtube"}`), el("span", "", labelText));
        const input = el("input", "weight-mini-range");
        input.id = inputId;
        input.type = "range";
        input.min = String(V.MIN_PERIOD_KEY_WEIGHT || 25);
        input.max = "95";
        input.step = "1";
        input.value = "70";
        input.setAttribute("aria-label", ariaLabel);
        input.addEventListener("input", e => onInput(e.target.value));
        input.addEventListener("change", () => save("push"));
        const out = el("output", "weight-mini-val", "70");
        out.id = valId;
        out.htmlFor = inputId;
        box.append(lbl, input, out);
        const resetBtn = button("weight-reset-btn weight-inline-reset", "기본값", resetKeyWeights);
        resetBtn.id = resetId;
        resetBtn.setAttribute("aria-label", `${labelText} 가중치 기본값으로 복원`);
        resetBtn.hidden = true;
        return { box, input, out, resetBtn };
      };

      const edCol = el("li", "broadcast-column is-edit-col");
      edCol.id = "list-section-edits";
      const hEd = el("div", "broadcast-group-heading is-edit-group");
      hEd.tabIndex = -1;
      const edTitleWrap = el("span", "broadcast-group-title", "");
      const edTitleText = document.createTextNode("YouTube 편집 영상");
      edTitleWrap.append(icon("youtube", "platform-icon tiny"), edTitleText);
      const edSlider = makeInlineSlider({
        boxId: "list-youtube-weight-box",
        inputId: "list-youtube-weight-input",
        valId: "list-youtube-weight-value",
        resetId: "list-youtube-weight-reset",
        iconName: "youtube",
        kindClass: "is-youtube",
        labelText: "유튜브 기준",
        ariaLabel: "YouTube 노출 기준 가중치",
        titleText: "핵심 유튜브 기준 강도 (기본 70 · 낮출수록 더 많은 영상 노출)",
        onInput: applyYoutubeWeight
      });
      const edCount = el("span", "count-label", "0편");
      const edEnd = el("div", "broadcast-group-heading-end");
      edEnd.append(edSlider.box, edSlider.resetBtn, edCount);
      hEd.append(edTitleWrap, edEnd);
      const edSub = el("ul", "broadcast-sublist");
      edSub.setAttribute("role", "list");
      edCol.append(hEd, edSub);

      const divLi = el("li", "vod-list-divider");
      divLi.id = "list-section-divider";
      divLi.setAttribute("role", "separator");
      divLi.setAttribute("aria-hidden", "true");

      const repCol = el("li", "broadcast-column is-replay-col");
      repCol.id="list-section-replays";
      const hRep = el("div", "broadcast-group-heading is-replay-group");
      hRep.tabIndex = -1;
      const repTitleWrap = el("span", "broadcast-group-title", "");
      if (!recordsOnly) repTitleWrap.append(icon("chzzk", "platform-icon tiny"), document.createTextNode("다시보기 VOD"));
      const repSlider = makeInlineSlider({
        boxId: "list-replay-weight-box",
        inputId: "list-replay-weight-input",
        valId: "list-replay-weight-value",
        resetId: "list-replay-weight-reset",
        iconName: "chzzk",
        kindClass: "is-replay",
        labelText: "다시보기 기준",
        ariaLabel: "다시보기 VOD 노출 기준 가중치",
        titleText: "핵심 다시보기 기준 강도 (기본 70 · 낮출수록 더 많은 영상 노출)",
        onInput: applyReplayWeight
      });
      const repCount = el("span", "count-label", "0편");
      const repEnd = el("div", "broadcast-group-heading-end");
      repEnd.append(repSlider.box, repSlider.resetBtn, repCount);
      hRep.append(repTitleWrap, repEnd);
      hRep.hidden = recordsOnly;
      const repSub = el("ul", "broadcast-sublist");
      repSub.setAttribute("role", "list");
      repCol.append(hRep, repSub);

      listSections = { edCol, edTitleText, edCount, edSub, divLi, repCol, repCount, repSub };
      return listSections;
    }
    function renderList() {
      listRenderToken += 1;
      const renderToken = listRenderToken;
      if (listRenderRaf && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(listRenderRaf);
        listRenderRaf = 0;
      }
      const ul=$("broadcast-list");
      const { edCol, edTitleText, edCount, edSub, divLi, repCol, repCount, repSub }=ensureListSections();
      if(edCol.parentNode!==ul||divLi.parentNode!==ul||repCol.parentNode!==ul){
        ul.replaceChildren(edCol,divLi,repCol);
      }
      forgetThumbnails(edSub);
      forgetThumbnails(repSub);
      edSub.replaceChildren();
      repSub.replaceChildren();

      const qdWrap = $("quick-discovery");
      if (qdWrap) qdWrap.hidden = picksOnlyFilter;
      const { editItems, replayItems, total, totalAll, sorter }=buildUnifiedGroups();
      lastUnifiedItems=[...editItems,...replayItems];
      const isScoped=Boolean(picksOnlyFilter||state.category||state.event||(state.search||"").trim());
      const activeLimit=isScoped?Math.max(160,unifiedVisibleLimit):unifiedVisibleLimit;
      const includeReplays=picksOnlyFilter||(state.videoKind!=="youtube_edit"&&state.videoKind!=="youtube_short");
      const includeEdits=picksOnlyFilter||(!unifiedReplayOnly&&(!state.videoKind||state.videoKind==="youtube_edit"||state.videoKind==="youtube_short"));
      const hasCustomYw=!picksOnlyFilter&&V.hasCustomEditWeight(state);
      const hasCustomRw=!picksOnlyFilter&&V.hasCustomReplayWeight(state);
      const showEditSection=includeEdits&&(editItems.length>0||hasCustomYw);
      const showReplaySection=includeReplays&&(replayItems.length>0||(hasCustomRw&&win.candidates.length>0));
      const showBothGroups=showEditSection&&showReplaySection;
      if((chronoMerged||picksOnlyFilter)&&showBothGroups&&!recordsOnly){
        ul.classList.remove("is-split-columns");
        ul.classList.add("is-single-group");
        edCol.hidden=true;divLi.hidden=true;repCol.hidden=true;
        const merged=[...editItems,...replayItems].sort(sorter);
        const shown=merged.slice(0,activeLimit);
        let prevMonth="";
        const mergedUl=el("ul","chrono-merged-list");mergedUl.setAttribute("role","list");
        for(const it of shown){
          const mk=it.isoDate&&/^\d{4}-\d{2}/.test(it.isoDate)?it.isoDate.slice(0,7):"";
          if(mk&&mk!==prevMonth){
            prevMonth=mk;
            const [yy,mm]=mk.split("-");
            mergedUl.append(el("li","chrono-month-heading",`${yy}년 ${Number(mm)}월`));
          }
          renderListRow(it,mergedUl);
        }
        ul.replaceChildren(mergedUl);
        const jumpWrap=$("list-section-jumps");if(jumpWrap)jumpWrap.hidden=true;
        syncWeightControlsUI();
        lastUnifiedShown=shown.length;
        const moreBtn=$("unified-load-more");
        if(moreBtn){moreBtn.hidden=shown.length>=merged.length;moreBtn.textContent=`영상 더 보기 (${shown.length} / ${merged.length}편)`;}
        const scopedTitle=state.category?V.categoryLabel(state.category)+" 영상":scopeLabel()?(cleanServerText(model.eventMap.get(state.event)?.title.split(" · ")[0])||state.monthScope&&Number(state.monthScope.slice(5))+"월 영상"||"찾은 영상"):(isEffectiveAll()?"기간 전체 영상":"추천 영상");
        $("list-title").textContent=picksOnlyFilter?"⭐ 올해의 결산 픽 모아보기":`${scopedTitle} · 날짜순 통합`;
        $("list-count").textContent=`${total}편`;
        if($("unified-total-count"))$("unified-total-count").textContent=`총 ${total}편`;
        ul.hidden=total===0;
        const empty=$("no-results");if(empty)empty.hidden=total>0;
        markSelection();
        return;
      }
      ul.classList.remove("is-split-columns");
      ul.classList.toggle("is-single-group",!showBothGroups);
      const jumpWrap=$("list-section-jumps"),jumpEdBtn=$("jump-edits-btn"),jumpRepBtn=$("jump-replays-btn");
      if(jumpWrap&&jumpEdBtn&&jumpRepBtn){
        if (replayPicker) {
          const count = V.replayUploadsInScope(replayUploads, model, state, win.period).length;
          replayPicker.hidden = count === 0;
          replayPicker.querySelector(".section-jump-count").textContent = count + "편";
        }
        const hasAnyItems=editItems.length>0||replayItems.length>0||Boolean(replayPicker&&!replayPicker.hidden);
        jumpWrap.hidden=recordsOnly||!hasAnyItems;
        jumpEdBtn.hidden=!(showBothGroups||unifiedReplayOnly)&&editItems.length===0;
        jumpRepBtn.hidden=!(showBothGroups||state.videoKind==="youtube_edit")&&replayItems.length===0;
        if(showBothGroups){jumpEdBtn.hidden=false;jumpRepBtn.hidden=false;}
        if($("jump-edits-count"))$("jump-edits-count").textContent=`${editItems.length}편`;
        if($("jump-replays-count"))$("jump-replays-count").textContent=`${replayItems.length}편`;
        jumpEdBtn.classList.toggle("is-active",!unifiedReplayOnly&&editItems.length>0);
        jumpRepBtn.classList.toggle("is-active",Boolean(unifiedReplayOnly)&&replayItems.length>0);
      }

      const editCap=showBothGroups
        ?(isScoped?editItems.length:Math.min(editItems.length,Math.max(12,Math.ceil(activeLimit/2))))
        :(isScoped?editItems.length:Math.min(editItems.length,activeLimit));
      const replayCap=showBothGroups
        ?(isScoped?replayItems.length:Math.min(replayItems.length,Math.max(12,activeLimit-editCap)))
        :(isScoped?replayItems.length:Math.min(replayItems.length,activeLimit));
      const editsShown=showEditSection?editItems.slice(0,editCap):[];
      const replaysShown=showReplaySection?replayItems.slice(0,replayCap):[];

      edCol.hidden=!showEditSection;
      edTitleText.nodeValue=state.videoKind==="youtube_short"?"YouTube 쇼츠":"YouTube 편집 영상";
      edCount.textContent=`${editItems.length}편`;
      divLi.hidden=!showBothGroups;
      repCol.hidden=!showReplaySection;
      repCount.textContent=`${replayItems.length}편`;

      const deferredQueues=[];
      const caps = recCaps();
      const effectiveAll = isEffectiveAll();
      const editBasis = state.videoKind === "youtube_short" ? caps.shorts : caps.edits;
      const appendSublistRecovery = (liEl, isCustomW) => {
        if (effectiveAll || (!totalAll && !isCustomW)) return;
        const rowAct = el("div", "empty-recovery-actions");
        if (totalAll > 0) {
          rowAct.append(button("recovery-btn", `기간 전체 영상 보기 (${totalAll}편)`, () => {
            cancelGestures();
            state = { ...state, allRecords: true, explicitSelected: false };
            update(true);
          }));
        }
        if (isCustomW) {
          rowAct.append(button("recovery-btn is-secondary", "추천 기준 기본값(70) 복원", resetKeyWeights));
        }
        if (rowAct.children.length) liEl.append(rowAct);
      };
      if(showEditSection){
        if(editsShown.length){
          const initEditCount=Math.min(editsShown.length,showBothGroups?10:20);
          for(let k=0;k<initEditCount;k++)renderListRow(editsShown[k],edSub);
          if(initEditCount<editsShown.length)deferredQueues.push({items:editsShown,idx:initEditCount,container:edSub});
        }else{
          const emptyEditMsg = (library && editBasis === "none")
            ? "이 채널의 YouTube 영상에는 아직 추천 선별 근거가 없습니다."
            : `현재 유튜브 기준(${state.youtubeWeight})을 넘는 영상이 없습니다.`;
          const emptyEditLi = el("li", "broadcast-sublist-empty", emptyEditMsg);
          appendSublistRecovery(emptyEditLi, hasCustomYw);
          edSub.append(emptyEditLi);
        }
      }
      if(showReplaySection){
        if(replaysShown.length){
          const initReplayCount=Math.min(replaysShown.length,showBothGroups?10:20);
          for(let k=0;k<initReplayCount;k++)renderListRow(replaysShown[k],repSub);
          if(initReplayCount<replaysShown.length)deferredQueues.push({items:replaysShown,idx:initReplayCount,container:repSub});
        }else{
          const emptyRepMsg = (library && caps.replays === "none")
            ? "이 채널의 다시보기에는 아직 추천 선별 근거가 없습니다."
            : `현재 다시보기 기준(${state.replayWeight})을 넘는 영상이 없습니다.`;
          const emptyRepLi = el("li", "broadcast-sublist-empty", emptyRepMsg);
          appendSublistRecovery(emptyRepLi, hasCustomRw);
          repSub.append(emptyRepLi);
        }
      }
      syncWeightControlsUI();
      const shownCount=editsShown.length+replaysShown.length;
      if(deferredQueues.length)scheduleRemainingRows(renderToken,deferredQueues);

      lastUnifiedShown=shownCount;
      const moreBtn=$("unified-load-more");
      if(moreBtn){
        moreBtn.hidden=shownCount>=total;
        moreBtn.textContent=`${recordsOnly?"기록":"영상"} 더 보기 (${shownCount} / ${total}편)`;
      }
      const baseTitle=library ? "영상 목록" : "핵심 영상";
      const defaultTitle=baseTitle+(state.videoKind==="youtube_short"?" (YouTube 쇼츠)":state.videoKind==="youtube_edit"?" (YouTube 편집본)":unifiedReplayOnly?" (다시보기)":"");
      const scopedTitle=state.category?V.categoryLabel(state.category)+" 영상":scopeLabel()?(cleanServerText(model.eventMap.get(state.event)?.title.split(" · ")[0])||state.monthScope&&Number(state.monthScope.slice(5))+"월 영상"||"찾은 영상"):defaultTitle;
      $("list-title").textContent=picksOnlyFilter
        ? "⭐ 올해의 결산 픽 모아보기"
        : (recordsOnly ? "방송 기록" : state.videoKind==="youtube_short"
          ?(scopeLabel()?`${scopedTitle} (YouTube 쇼츠)`:defaultTitle)
          :((scopeLabel()&&state.videoKind==="youtube_edit")?`${scopedTitle} (YouTube 편집본)`:scopedTitle));
      $("list-count").textContent=`${total}${recordsOnly?"건":"편"}`;
      $("unified-total-count").textContent = recordsOnly && total
        ? `방송 ${total}건 보기`
        : total
          ? `${effectiveAll ? "전체 결과" : "추천 결과"} ${total}편 보기`
          : "검색 결과 없음 · 조건 확인";
      ul.hidden = total === 0;
      const empty=$("no-results");empty.hidden=total>0;empty.replaceChildren();
      if (picksOnlyFilter && !total) {
        empty.append(el("p", "", "아직 담은 결산 픽이 없습니다. 카드나 미리보기에서 ‘☆ 결산 픽’을 눌러 담아 보세요."));
        const actRow = el("div", "empty-recovery-actions");
        actRow.append(button("recovery-btn", "전체 영상 보기", () => {
          picksOnlyFilter = false;
          renderRecapPicksTray();
          renderActivityContext();
          renderList();
        }));
        empty.append(actRow);
        markSelection();
        return;
      }
      if(!total){
        const allEdits=collectedActiveVideos();
        const recovery=V.emptyRecoveryOptions(data,model,allEdits,win,state,{unifiedReplayOnly});
        const condDesc = scopeLabel();
        const message = condDesc
          ? `현재 조건(${condDesc})에 맞는 ${effectiveAll ? "영상" : "추천 영상"}이 없습니다.`
          : (state.category ? `이 기간에 선택한 조건의 ${V.categoryLabel(state.category)} 영상이 없습니다.` : "조건에 맞는 추천 영상이 없습니다.");
        empty.append(el("p","",message));
        const actRow=el("div","empty-recovery-actions");
        if (!effectiveAll && totalAll > 0) {
          actRow.append(button("recovery-btn", `기간 전체 영상 보기 (${totalAll}편)`, () => {
            cancelGestures();
            state = { ...state, allRecords: true, explicitSelected: false };
            unifiedVisibleLimit = 64;
            update(true);
            $("list-title")?.focus({ preventScroll: true });
          }));
        }
        if (hasCustomRw || hasCustomYw) {
          actRow.append(button("recovery-btn is-secondary", "추천 기준 기본값(70) 복원", resetKeyWeights));
        }
        const activeEvent=model.eventMap.get(state.event);
        const allEventBroadcasts=activeEvent?model.catalog.filter(b=>(b.eventIds||[]).includes(activeEvent.id)):[];
        if(activeEvent&&allEventBroadcasts.length&&rows.length<allEventBroadcasts.length){
          actRow.append(button("recovery-btn is-secondary",`‘${activeEvent.title.split(" · ")[0]}’ 전체 참여 회차 ${allEventBroadcasts.length}편 보기`,()=>expandActivityAll(activeEvent)));
        }
        if(recovery.canExpandAnnual){
          actRow.append(button("recovery-btn is-secondary",`1년 전체에서 보기 (${recovery.annualCount}편)`,()=>{
            cancelGestures();
            state={...V.presetViewport(data,state,12),monthScope:"",allRecords:false};
            delete state.monthReturnStart;delete state.monthReturnEnd;
            update(true);
            $("list-title")?.focus({preventScroll:true});
          }));
        }
        if(recovery.otherKind==="replay"||recovery.otherKind==="replay_annual"){
          actRow.append(button("recovery-btn is-secondary",`다른 영상 형태 보기 (다시보기 ${recovery.otherKindCount}편)`,()=>{
            cancelGestures();
            unifiedReplayOnly=false;
            state={...state,videoKind:"",replayOnly:false,allRecords:false};
            if(recovery.otherKind==="replay_annual"){state=V.presetViewport(data,state,12);state.monthScope="";}
            update(true);
          }));
        }else if(recovery.otherKind==="youtube_edit"){
          actRow.append(button("recovery-btn is-secondary",`다른 영상 형태 보기 (YouTube 편집본 ${recovery.otherKindCount}편)`,()=>{
            cancelGestures();
            unifiedReplayOnly=false;
            state={...state,videoKind:"youtube_edit",replayOnly:false,allRecords:false};
            update(true);
          }));
        }
        if(actRow.children.length)empty.append(actRow);
      }
      markSelection();
    }
    function resolveIntervalSourceUrl(iv, b) {
      return V.resolveIntervalSourceUrl(iv, b);
    }
    function resolveIntervalEditUrl(iv, videoId, fallbackUrl) {
      return V.resolveIntervalEditUrl(iv, videoId, fallbackUrl);
    }
    function replayLabelFor(r) {
      return (r?.exactClockVerified || r?.relationScope !== "same_day_shared")
        ? "YouTube 풀 다시보기"
        : "YouTube 다시보기 (같은 날)";
    }
    function renderPairedSegments(b, available, excludeVideoId = "") {
      const box = $("paired-segments"), list = $("paired-segments-list");
      const titleEl = $("paired-segments-title");
      if (!box || !list) return;
      list.replaceChildren();
      const rawPaired = (b.links?.edits || []).filter(e => e.matchStatus !== "held" && e.videoId !== excludeVideoId);
      const seenVid = new Set(rawPaired.map(e => e.videoId || e.url));
      let hasActivitySiblings = false;
      const targetActId = state.event || b.eventIds?.[0] || "";
      if (targetActId) {
        const actEdits = collectedEdits().filter(ce =>
          ce.videoId !== excludeVideoId &&
          !seenVid.has(ce.videoId || ce.url) &&
          (ce.topicActivityIds || []).includes(targetActId)
        );
        if (actEdits.length && (state.event === targetActId || excludeVideoId)) {
          hasActivitySiblings = true;
          for (const ae of actEdits.slice(0, 6)) {
            seenVid.add(ae.videoId || ae.url);
            rawPaired.push(ae);
          }
        }
      }
      const playablePaired = rawPaired.filter(e => !V.isUnplayableDeadVideo(e));
      if (!playablePaired.length) {
        box.hidden = true;
        return;
      }
      if (titleEl) {
        titleEl.textContent = hasActivitySiblings
          ? `같은 활동의 YouTube 편집본 ${playablePaired.length}편`
          : (excludeVideoId ? `다른 YouTube 편집본 ${playablePaired.length}편` : `연결된 YouTube 편집본 ${playablePaired.length}편`);
      }
      box.hidden = false;
      for (const e of playablePaired) {
        const card = el("article", "paired-edit-card" + (focusedEditVideoId && e.videoId === focusedEditVideoId ? " is-focused" : ""));
        const thumbUrl = V.youtubeThumbUrl(e);
        const playable = e.playbackStatus !== "restricted" && Boolean(e.url);
        const thumbEl = thumbUrl
          ? ((playable ? link(e.url, "", "paired-edit-thumb") : null) || el("span", "paired-edit-thumb"))
          : el("span", "paired-edit-thumb");
        if (thumbUrl) {
          const img = el("img");
          const compactUrl = V.compactThumbUrl(thumbUrl);
          img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.width = 208; img.height = 117; img.referrerPolicy = "no-referrer";
          const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(thumbUrl) : "";
          queueThumbnail(img, compactUrl, ss, "160px");
          img.addEventListener("error", () => thumbEl.remove());
          thumbEl.append(img);
          if (thumbEl.tagName === "A") thumbEl.setAttribute("aria-label", `${stripChannelPrefix(e.title)} YouTube 재생 (새 탭)`);
        }
        if (Number.isFinite(e.durationSeconds) && e.durationSeconds > 0) {
          thumbEl.append(el("span", "row-thumb-dur", compactSeconds(e.durationSeconds)));
        }
        card.append(thumbEl);

        const metaWrap = el("div", "paired-edit-meta");
        metaWrap.append(el("strong", "paired-edit-title", stripChannelPrefix(e.title)));
        const subMeta = el("div", "paired-edit-submeta");
        if (inferredEdit(e)) subMeta.append(el("span", "", "추정 원방송"));
        const eDateTxt = V.describeEditDate ? V.describeEditDate(e).inlineLabel : "";
        if (eDateTxt) subMeta.append(el("span", "", eDateTxt));
        const eViewsTxt = formatViews(e.metrics?.views?.value);
        if (eViewsTxt) subMeta.append(el("span", "paired-edit-views", eViewsTxt));
        const eLikesTxt = formatLikesMeta(e.metrics?.views?.value, e.metrics?.likes?.value);
        if (eLikesTxt) subMeta.append(el("span", "", eLikesTxt));
        if (subMeta.children.length) metaWrap.append(subMeta);

        if (e.otherBroadcasts?.length) {
          const sibRow = el("div", "paired-siblings");
          sibRow.append(el("span", "paired-sibling-label", "함께 묶인 회차:"));
          const seenSibIds = new Set([b.id]);
          for (const ob of e.otherBroadcasts) {
            if (!ob?.broadcastId || seenSibIds.has(ob.broadcastId) || !model.broadcastMap.has(ob.broadcastId)) continue;
            seenSibIds.add(ob.broadcastId);
            const dateStr = ob.broadcastDate ? ob.broadcastDate.slice(5).replace("-", ".").replace(/^0/, "").replace(/\.0/, ".") : "";
            const obCleanTitle = stripChannelPrefix(ob.broadcastTitle);
            const ivHint = Number.isFinite(ob.intervalCount) && ob.intervalCount > 1 ? ` · ${ob.intervalCount}곳` : "";
            const pillTxt = `${dateStr || obCleanTitle}${ivHint}`;
            const sibBtn = button("paired-sibling-btn", pillTxt, () => selectBroadcast(ob.broadcastId, sibBtn, "", e.videoId || ""));
            sibBtn.title = [dateStr, obCleanTitle].filter(Boolean).join(" · ");
            sibRow.append(sibBtn);
          }
          if (sibRow.querySelector("button")) metaWrap.append(sibRow);
        }
        card.append(metaWrap);

        if (playable) {
          const editBtn = link(e.url, "재생 ↗", "row-play is-yt-edit paired-play-cta");
          if (editBtn) {
            editBtn.setAttribute("aria-label", `${stripChannelPrefix(e.title)} YouTube 재생 (새 탭)`);
            editBtn.prepend(icon("youtube", "platform-icon tiny"));
            card.append(editBtn);
          }
        }
        list.append(card);
      }
    }
    function renderSelection() {
      forgetThumbnails(panel);
      const fillSelectionMetrics = (rowsList, flow = []) => {
        const host = $("selection-metrics");
        host.replaceChildren();
        if (rowsList.length) {
          const list = el("div", "selection-stat-list");
          for (const [label, value] of rowsList) {
            const row = el("div", "selection-stat-row");
            row.append(el("span", "selection-stat-label", label), el("strong", "selection-stat-value", value));
            list.append(row);
          }
          host.append(list);
        }
        if (flow.length > 1) {
          const strip = el("div", "selection-flow-strip");
          strip.append(el("span", "selection-flow-label", "진행 흐름"));
          for (const seg of flow) strip.append(el("span", "selection-flow-chip", seg.label));
          host.append(strip);
        }
        host.hidden = !host.children.length;
      };
      const renderVerifiedIntervalPicker = (entries, { isPartialOnly = false, fallbackBroadcast = null } = {}) => {
        const det = $("scene-picker-details");
        const nextSceneKey = fallbackBroadcast?.id || (focusedStandaloneEdit ? `yt:${focusedStandaloneEdit.videoId || focusedStandaloneEdit.url}` : "");
        if (det && nextSceneKey && lastRenderedSceneBroadcastId !== nextSceneKey) { det.open = false; lastRenderedSceneBroadcastId = nextSceneKey; }
        $("scene-context").hidden = true;
        $("scene-play-actions").replaceChildren();
        $("scene-list").replaceChildren();
        const picker = $("scene-picker");
        const countEl = $("scene-count");
        const valid = (entries || []).filter(entry =>
          entry?.iv && (Number.isFinite(entry.iv.editStart) || Number.isFinite(entry.iv.sourceStart))
        );
        if (!picker || !valid.length) {
          if (picker) picker.hidden = true;
          if (countEl) countEl.textContent = "";
          return;
        }
        const titlesEl = $("scenes-title");
        if (titlesEl) {
          titlesEl.textContent = isPartialOnly
            ? "부분 자막 일치 구간 (대표 원방송 미확정)"
            : "확인된 자막 일치 구간";
        }
        if (countEl) countEl.textContent = `${valid.length}곳`;
        picker.hidden = false;
        const listEl = $("scene-list");
        for (const entry of valid.slice(0, 12)) {
          const { iv } = entry;
          const row = el("div", "scene-choice-row");
          const body = el("div", "scene-choice-body");
          const eSec = Number.isFinite(iv.editSeekSec) ? iv.editSeekSec : seekSec(iv.editStart, iv.editEnd);
          const sSec = Number.isFinite(iv.sourceSeekSec) ? iv.sourceSeekSec : seekSec(iv.sourceStart, iv.sourceEnd);
          const eStartClk = compactSeconds(Number.isFinite(iv.editStart) ? iv.editStart : eSec);
          const eEndClk = compactSeconds(iv.editEnd);
          const sStartClk = compactSeconds(Number.isFinite(iv.sourceStart) ? iv.sourceStart : sSec);
          const sEndClk = compactSeconds(iv.sourceEnd);
          const editRange = eStartClk ? (eEndClk && eEndClk !== eStartClk ? `${eStartClk}–${eEndClk}` : eStartClk) : "";
          const srcRange = sStartClk ? (sEndClk && sEndClk !== sStartClk ? `${sStartClk}–${sEndClk}` : sStartClk) : "";
          const srcKind = iv.sourcePlatform === "chzzk" ? "치지직 VOD" : "원본 영상";
          const timeText = [
            editRange ? `편집본 ${editRange}` : "",
            srcRange ? `${srcKind} ${srcRange}` : "",
          ].filter(Boolean).join(" ↔ ");
          if (timeText) body.append(el("span", "scene-time", timeText));
          const ivPartial = isPartialOnly || iv.attributionTier === "partial_interval_only" || iv.attributionTier === "interval_only_clip";
          const noteText = ivPartial
            ? "비교 영상 구간 일치 · 대표 원방송 귀속 보류"
            : (entry.showEditTitle && entry.editTitle ? entry.editTitle : "");
          if (noteText) body.append(el("span", "scene-inline-why", noteText));
          row.append(body);
          const rowActions = el("div", "scene-row-actions");
          const editHref = resolveIntervalEditUrl(iv, entry.editVideoId, entry.editUrl);
          const srcTargetB = ivPartial ? null : (fallbackBroadcast || (iv.broadcastId ? model.broadcastMap.get(iv.broadcastId) : null));
          const srcHref = resolveIntervalSourceUrl(iv, srcTargetB);
          const editPlayLabel = eStartClk ? `편집본 ${eStartClk} ↗` : "편집본 시점 ↗";
          const editLink = link(editHref, editPlayLabel, "scene-play-btn is-edit");
          if (editLink) {
            editLink.setAttribute("aria-label", `${editPlayLabel.replace(" ↗", "")} YouTube 재생 (새 탭)`);
            rowActions.append(editLink);
          }
          const srcShort = iv.sourcePlatform === "chzzk" ? "치지직" : "원본";
          const srcPlayLabel = sStartClk ? `${srcShort} ${sStartClk} ↗` : `${srcShort} 시점 ↗`;
          const srcLink = link(srcHref, srcPlayLabel, "scene-play-btn");
          if (srcLink) {
            srcLink.setAttribute("aria-label", `${srcPlayLabel.replace(" ↗", "")} 재생 (새 탭)`);
            rowActions.append(srcLink);
          }
          if (rowActions.children.length) row.append(rowActions);
          listEl.append(row);
        }
      };
      const durBadge = $("selected-duration");
      if(focusedStandaloneEdit){
        const e=focusedStandaloneEdit;
        const deadEdit=V.isUnplayableDeadVideo(e);
        const replay = e.videoKind === "youtube_full_replay";
        const stIvs = Array.isArray(e.verifiedIntervals) ? e.verifiedIntervals : [];
        const isPartialClipOnly = !replay && stIvs.length > 0 && (
          e.attributionTier === "partial_interval_only"
          || e.relationScope === "vodmatch_interval_only"
          || stIvs.every(iv => iv.attributionTier === "partial_interval_only" || iv.attributionTier === "interval_only_clip")
        );
        const kind = replay ? "YouTube 다시보기" : editLabel(e);
        const badge=$("selection-kind-badge");if(badge)badge.textContent=kind;
        $("selection-empty").hidden=true;$("selection-content").hidden=false;
        $("previous-broadcast").disabled=true;$("next-broadcast").disabled=true;
        if($("return-to-map-point")){$("return-to-map-point").disabled=true;$("return-to-map-point").hidden=true;}
        $("selection-outside").hidden=true;
        $("selection-label").textContent=kind;
        const eDateDetail = V.describeEditDate ? V.describeEditDate(e).detailLabel : (e.publishedDate ? `업로드 ${e.publishedDate.replaceAll("-",".")}` : "");
        $("selected-meta").textContent=[eDateDetail, deadEdit?"비공개·삭제됨 (재생 불가)":""].filter(Boolean).join(" · ");
        const itemTitle = replay ? e.title : stripChannelPrefix(e.title);
        $("selected-title").textContent=itemTitle;
        const rawWhyTxt = replay ? "" : editHookText(e, null);
        const whyTxt = rawWhyTxt || (isPartialClipOnly ? "일부 자막 일치 구간이 확인되었으나 전체 편집본의 대표 원방송으로 확정하지 않고 구간 시점 링크만 보존합니다." : "");
        $("selected-why").textContent=whyTxt;$("selected-why").hidden=!whyTxt;$("scene-context").hidden=true;
        const thumbUrl=V.youtubeThumbUrl(e);
        $("selection-media").hidden=!thumbUrl;$("image-missing").hidden=!!thumbUrl;$("selection-content").classList.toggle("without-artwork",!thumbUrl);
        const stDur = Number.isFinite(e.durationSeconds) && e.durationSeconds > 0 ? compactSeconds(e.durationSeconds) : "";
        if(durBadge){durBadge.textContent=stDur;durBadge.hidden=!(thumbUrl&&stDur);}
        if(thumbUrl){
          crop($("selection-media"),null);
          $("selected-image-link").classList.remove("has-crop");
          const selImg = $("selected-image");
          selImg.referrerPolicy="no-referrer";
          selImg.loading="eager"; selImg.fetchPriority="high"; selImg.decoding="async";
          selImg.removeAttribute("srcset"); selImg.removeAttribute("sizes");
          selImg.dataset.fallbackSrc="";
          selImg.alt=itemTitle;
          const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(thumbUrl) : "";
          queueThumbnail(selImg, thumbUrl, ss, "(max-width: 900px) 92vw, 420px", true);
          const il=$("selected-image-link");il.href=e.url;il.setAttribute("aria-label",`${itemTitle} ${kind} 재생 (새 탭)`);il.removeAttribute("tabindex");
          il.querySelector(".scene-image-play").hidden=false;
          const imgLabel="YouTube 썸네일 출처";
          if($("image-info-label"))$("image-info-label").textContent=imgLabel;
          $("image-info").setAttribute("aria-label",imgLabel);$("image-info").title=imgLabel;
        }
        const stViews = Number.isFinite(e.metrics?.views?.value) ? formatViews(e.metrics.views.value).replace(/^조회\s*/, "") : "";
        const stLikes = formatLikesMeta(e.metrics?.views?.value, e.metrics?.likes?.value).replace(/^좋아요\s*/, "");
        fillSelectionMetrics([
          stViews ? ["조회수", stViews] : null,
          stLikes ? ["좋아요", stLikes] : null,
          (!thumbUrl && stDur) ? ["영상 길이", stDur] : null
        ].filter(Boolean));
        const actions=$("selected-actions");actions.replaceChildren();
        if(deadEdit){
          actions.append(el("span","unavailable-link","유튜브에서 비공개 전환되었거나 삭제되어 현재 재생할 수 없는 기록입니다"));
        }else{
          const ytBtn=link(e.url,kind+" 재생 ↗","primary-button is-yt-edit-btn");
          if(ytBtn){ytBtn.prepend(icon("youtube","platform-icon"));actions.append(ytBtn);}
          const stPreviewBtn = createInlineYoutubePreviewControl(e.videoId || e.url, 0, actions, "secondary-link inline-yt-trigger");
          if (stPreviewBtn) actions.append(stPreviewBtn);
          actions.append(createPickToggleBtn(makePickMeta(`yt:${e.videoId || e.url}`, "edit", stripChannelPrefix(e.title), "", e.videoId || "")));
          const seenOriginUrls=new Set();
          const originBtns=[];
          const playableSourceReplays=(e.sourceReplays||[]).filter(sr=>sr?.url&&sr.playbackStatus!=="restricted");
          for(const sr of playableSourceReplays.slice(0,4)){
            const srSafe=D.externalUrl(sr.url);
            if(!srSafe||seenOriginUrls.has(srSafe))continue;
            seenOriginUrls.add(srSafe);
            const srDate=sr.broadcastDate?sr.broadcastDate.slice(5).replace("-",".").replace(/^0/,"").replace(/\.0/,"."):"";
            const srLabel=playableSourceReplays.length>1&&srDate?`${srDate} YouTube 다시보기 ↗`:"YouTube 다시보기 ↗";
            const repBtn=link(sr.url,srLabel,"secondary-link is-yt-replay-btn");
            if(repBtn){repBtn.prepend(icon("youtube","platform-icon tiny"));originBtns.push(repBtn);}
          }
          const linkedRbs=(e.relatedBroadcasts||[]).slice(0,4);
          for(const rb of linkedRbs){
            const mappedB=rb?.broadcastId?model.broadcastMap.get(rb.broadcastId):null;
            const rbVod=mappedB?.links?.vod?.matchStatus==="verified"?mappedB.links.vod:null;
            const chzzkVodUrl=D.externalUrl(rbVod?.url||rb?.vodUrl||"");
            if(chzzkVodUrl&&!seenOriginUrls.has(chzzkVodUrl)){
              seenOriginUrls.add(chzzkVodUrl);
              const isRestr=rbVod?.playbackStatus==="restricted";
              const rbDate=rb?.broadcastDate||mappedB?.broadcastDate||"";
              const shortRbDate=rbDate?rbDate.slice(5).replace("-",".").replace(/^0/,"").replace(/\.0/,"."):"";
              const chzzkLabel=linkedRbs.length>1&&shortRbDate
                ? `${shortRbDate} 치지직 원본 다시보기${isRestr?" (연령 확인)":""} ↗`
                : `치지직 원본 다시보기${isRestr?" (연령 확인)":""} ↗`;
              const chzzkBtn=link(chzzkVodUrl,chzzkLabel,"secondary-link is-chzzk-btn");
              if(chzzkBtn){chzzkBtn.prepend(icon("chzzk","platform-icon tiny"));originBtns.push(chzzkBtn);}
            }
            const rbYtReplayUrl=D.externalUrl(rb?.youtubeReplayUrl||"");
            if(rbYtReplayUrl&&!seenOriginUrls.has(rbYtReplayUrl)){
              seenOriginUrls.add(rbYtReplayUrl);
              const repBtn2=link(rbYtReplayUrl,"YouTube 다시보기 ↗","secondary-link is-yt-replay-btn");
              if(repBtn2){repBtn2.prepend(icon("youtube","platform-icon tiny"));originBtns.push(repBtn2);}
            }
          }
          if(originBtns.length){
            const divEl=el("div","selection-vod-divider");divEl.setAttribute("role","separator");divEl.append(el("span","","원본 방송 · 다시보기 VOD"));actions.append(divEl);
            for(const ob of originBtns)actions.append(ob);
            if(playableSourceReplays.length>4){
              actions.append(el("span","unavailable-link",`외 ${playableSourceReplays.length-4}개 회차 풀 다시보기 포함`));
            }
          }else if(!replay && e.broadcastDate){
            actions.append(el("span","unavailable-link",`${inferredEdit(e)?"추정 원방송":"원방송"} ${e.broadcastDate.replaceAll("-",".")} · 다시보기 미업로드`));
          }else if(isPartialClipOnly){
            actions.append(el("span","unavailable-link","일부 구간 자막 일치 · 대표 원방송 미확정"));
          }else if(standaloneEdit(e)){
            actions.append(el("span","unavailable-link","단독 영상 · 방송 외 업로드"));
          }else{
            if (!library) actions.append(el("span","unavailable-link","원방송 연결 확인 중"));
          }
          const primaryRbId=(e.relatedBroadcasts||[]).find(rb=>rb?.broadcastId&&model.broadcastMap.has(rb.broadcastId))?.broadcastId||"";
          if(primaryRbId){
            const jumpBBtn=button("secondary-link","원방송 회차 상세 보기",()=>{
              state={...state,selected:primaryRbId,explicitSelected:true,focusedVideo:""};
              update(true);
            });
            actions.append(jumpBBtn);
          }
        }
        if($("paired-segments"))$("paired-segments").hidden=true;
        renderVerifiedIntervalPicker(
          stIvs.map(iv => ({ iv, editVideoId: e.videoId, editUrl: e.url, editTitle: itemTitle, showEditTitle: false })),
          { isPartialOnly: isPartialClipOnly, fallbackBroadcast: null }
        );
        const stStep = getStepperState();
        $("selection-position").textContent = stStep.total > 0 ? `${stStep.index + 1} / ${stStep.total}` : (replay ? "다시보기" : "편집본");
        $("previous-broadcast").disabled = !stStep.prev;
        $("next-broadcast").disabled = !stStep.next;
        $("previous-broadcast").title = stStep.prev ? `이전 · ${stStep.prev.label}` : "이전 항목 없음";
        $("next-broadcast").title = stStep.next ? `다음 · ${stStep.next.label}` : "다음 항목 없음";
        panel.setAttribute("aria-labelledby","selected-title");
        paintRelations();
        return;
      }
      const b=model.broadcastMap.get(state.selected);
      const targetInfo=V.resolveTargetVideo(b,state);
      const badge=$("selection-kind-badge");
      if(badge){
        badge.textContent=targetInfo.kind==="youtube_edit"?"YouTube 편집본":(targetInfo.kind==="youtube_full_replay"?"YouTube 풀 다시보기":"원본 방송");
      }
      $("selection-empty").hidden=!!b;$("selection-content").hidden=!b;$("previous-broadcast").disabled=!b;$("next-broadcast").disabled=!b;
      if(!b){if(durBadge)durBadge.hidden=true;if($("return-to-map-point"))$("return-to-map-point").hidden=true;$("selection-outside").hidden=true;$("selected-meta").textContent="";$("selection-position").textContent="";$("next-broadcast-hint").textContent="";$("selection-label").textContent=scopeLabel()||"살펴보는 방송";if($("paired-segments"))$("paired-segments").hidden=true;panel.setAttribute("aria-labelledby","empty-title");return;}panel.setAttribute("aria-labelledby","selected-title");
      for(const id of ["selected-title","selected-why"])relationData($(id),[b.id],[],true);
      const copy=viewerCopy(b),available=V.scenes(b),scene=available.find(s=>s.id===state.scene);
      const selThumb=resolveSelectionThumb(b,scene,targetInfo);
      const activeYtTarget=selThumb.activeYtTarget;
      if(badge && targetInfo.kind==="youtube_edit") badge.textContent=editLabel(activeYtTarget);
      const ytThumbFallback=selThumb.ytUrl;
      const t=selThumb.chzzkThumb;
      const path=selThumb.path;
      const primaryCat=(state.category&&V.hasCategory(b,state.category))
        ? V.categoryLabel(state.category)
        : (copy.contextualSegment?.category
          ? V.categoryLabel(copy.contextualSegment.category)
          : (b.categories||[]).map(V.categoryLabel).find(c=>c&&c!=="소통")||"");
      const actLabel=b.eventIds?.[0]?cleanServerText(model.eventMap.get(b.eventIds[0])?.title.split(" · ")[0]):"";
      $("selection-label").textContent=scopeLabel()||"살펴보는 방송";
      $("selected-meta").textContent=targetInfo.kind==="youtube_edit"&&activeYtTarget
        ? (V.describeEditDate?V.describeEditDate((activeYtTarget.broadcastDate||(Array.isArray(activeYtTarget.broadcastDates)&&activeYtTarget.broadcastDates.length))?activeYtTarget:{...activeYtTarget,broadcastDate:b.broadcastDate}).detailLabel:dateLong(b.time))
        : [`방송 ${dateLong(b.time)}`,primaryCat||actLabel].filter(Boolean).join(" · ");
      const selCleanTitle=(targetInfo.kind==="youtube_edit"&&activeYtTarget?.title)?stripChannelPrefix(activeYtTarget.title):stripChannelPrefix(copy.title);
      $("selected-title").textContent=selCleanTitle;
      const contextWhy=cleanBroadcastWhy(V.conciseWatchContext(b,copy,model.eventMap),selCleanTitle);
      const cleanWatchLead=targetInfo.kind==="youtube_edit"?(editHookText(activeYtTarget,b)||`원방송: ${stripChannelPrefix(copy.title)}`):(isUsefulProse(contextWhy)?contextWhy:"");
      $("selected-why").textContent=cleanWatchLead;$("selected-why").hidden=!cleanWatchLead;
      $("scene-context").hidden=true;
      $("selected-scene-title").textContent="";$("selected-scene-why").textContent="";
      $("selection-media").hidden=!path;$("image-missing").hidden=!!path||library;$("selection-content").classList.toggle("without-artwork",!path);
      const targetDurSec=targetInfo.kind==="youtube_edit"&&Number.isFinite(activeYtTarget?.durationSeconds)?activeYtTarget.durationSeconds:b.durationSeconds;
      const durTxt=Number.isFinite(targetDurSec)&&targetDurSec>0?compactSeconds(targetDurSec):"";
      if(durBadge){durBadge.textContent=durTxt;durBadge.hidden=!(path&&durTxt);}
      const imageTarget=D.externalUrl(activeYtTarget?.url||(b.links?.vod?.matchStatus==="verified"&&b.links?.vod?.url?b.links.vod.url:"")),imageLink=$("selected-image-link");
      relationData(imageLink,[b.id],[],true,[]);relationData($("scene-context"),[b.id],[],true,[]);
      if(path&&imageTarget){imageLink.href=imageTarget;imageLink.setAttribute("aria-label",stripChannelPrefix(activeYtTarget?.title||copy.title)+" 재생 (새 탭)");imageLink.removeAttribute("tabindex");}else{imageLink.removeAttribute("href");imageLink.removeAttribute("aria-label");imageLink.tabIndex=-1;}
      imageLink.querySelector(".scene-image-play").hidden=!imageTarget;
      if(path){
        const selImg = $("selected-image");
        selImg.referrerPolicy="no-referrer";
        selImg.loading="eager"; selImg.fetchPriority="high"; selImg.decoding="async";
        selImg.removeAttribute("srcset"); selImg.removeAttribute("sizes");
        selImg.dataset.fallbackSrc=(selThumb.fallbackUrl&&selThumb.fallbackUrl!==path)?selThumb.fallbackUrl:"";
        if(ytThumbFallback){
          crop($("selection-media"),null);$("selected-image-link").classList.remove("has-crop");
          selImg.alt=stripChannelPrefix(selThumb.ytVideo?.title||activeYtTarget?.title||copy.title);
          const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(path) : "";
          queueThumbnail(selImg, path, ss, "(max-width: 900px) 92vw, 420px", true);
        } else {
          crop($("selection-media"),t);
          queueThumbnail(selImg, path, "", "", true);
          selImg.alt=`${t?.imageType==="synthetic-test-pattern"?"화면 확인용 예시 · ":""}${copy.title} · 방송 대표 썸네일`;
        }
        const imgLabel=ytThumbFallback?"YouTube 썸네일 출처":"이미지 출처";
        if($("image-info-label"))$("image-info-label").textContent=imgLabel;
        $("image-info").setAttribute("aria-label",imgLabel);$("image-info").title=imgLabel;
      }else {
        $("selected-image").dataset.fallbackSrc="";
        $("selected-image").removeAttribute("src");
        $("selected-image").removeAttribute("srcset");
      }
      const evidenceAction=$("selection-evidence"),actions=$("selected-actions");actions.replaceChildren();
      const verifiedVod=targetInfo.verifiedVod;
      const vodPlayable=verifiedVod&&verifiedVod.playbackStatus!=="restricted";
      const additionalPlayableVods=(b.links?.additionalVods||[]).filter(v=>v&&v.url&&v.playbackStatus!=="restricted");
      const activeReplays=targetInfo.activeReplays;
      const replayActionLabel=r=>{
        if(!library || activeReplays.length<2)return "YouTube 다시보기 ↗";
        const part=String(r.title||"").match(/(?:^|[\s[(【])(\d{1,2})\s*(편|부)(?=$|[\s\])】.,:])/u);
        const index=activeReplays.findIndex(item=>item.url===r.url);
        const label=part ? part[1]+part[2] : index<0 ? "선택한 영상" : "영상 "+(index+1);
        const duration=Number.isFinite(r.durationSeconds)&&r.durationSeconds>0 ? " · "+compactSeconds(r.durationSeconds) : "";
        return "YouTube "+label+duration+" ↗";
      };
      const currentEditId=targetInfo.kind==="youtube_edit"&&activeYtTarget?activeYtTarget.videoId:"";
      renderPairedSegments(b, available, currentEditId);
      const bPeak=Math.max(0,b?.metrics?.peakViewers?.value||0,b?.metrics?.concurrentPeak?.value||0);
      const bd=V.broadcastReplayViewBreakdown(b);
      const pvVal=pureReplayViews(b);
      const peakTxt=formatPeakChip(bPeak).replace(/^최고 동접\s*/,"");
      const weightScore=Math.round(V.replayKeyWeight(b));
      const pairedVisible=Boolean($("paired-segments")&&!$("paired-segments").hidden);
      const selStatRows=targetInfo.kind==="youtube_edit"&&activeYtTarget
        ? [
            activeYtTarget.metrics?.views?.value?["편집본 조회",formatViews(activeYtTarget.metrics.views.value).replace(/^조회\s*/,"")]:null,
            activeYtTarget.metrics?.likes?.value?["좋아요",formatLikesMeta(activeYtTarget.metrics.views?.value,activeYtTarget.metrics.likes.value).replace(/^좋아요\s*/,"")]:null,
            pvVal>0?["원방송 조회",formatViews(pvVal).replace(/^조회\s*/,"")]:null,
            peakTxt?["최고 동접",peakTxt]:null
          ].filter(Boolean)
        : [
            ...(bd.hasBoth
              ? [
                  ["치지직 조회",formatViews(bd.chzzkViews).replace(/^조회\s*/,"")],
                  ["YouTube 다시보기",formatViews(bd.ytReplayViews).replace(/^조회\s*/,"")]
                ]
              : [
                  pvVal>0?[bd.ytReplayViews>0?"YouTube 다시보기":"다시보기 조회",formatViews(pvVal).replace(/^조회\s*/,"")]:null
                ]),
            peakTxt?["최고 동접",peakTxt]:null,
            (!path&&durTxt)?["방송 길이",durTxt]:null,
            !pairedVisible&&targetInfo.activeEdits?.length?["연결 편집본",`${targetInfo.activeEdits.length}편`]:null,
            weightScore>0?["추천 지수",`${weightScore}점`]:null
          ].filter(Boolean);
      fillSelectionMetrics(selStatRows,extractSegmentFlow(b));
      const seenUrls=new Set();
      const appendUniquePlay=(targetOrUrl,label,cls="secondary-link",isPrimary=false,platformIcon="play")=>{
        const rawUrl=typeof targetOrUrl==="string"?targetOrUrl:targetOrUrl?.url;
        const safe=D.externalUrl(rawUrl);
        if(!safe||seenUrls.has(safe))return;
        seenUrls.add(safe);
        const btn=link(targetOrUrl,label,cls);
        if(btn){
          if(library&&platformIcon==="youtube"&&targetOrUrl?.title&&activeReplays.length>1){
            btn.title=targetOrUrl.title;
            btn.setAttribute("aria-label",label.replace(" ↗","")+" · "+targetOrUrl.title+" (새 탭)");
          }
          if(isPrimary)relationData(btn,[b.id],[],true);
          btn.prepend(icon(platformIcon,"platform-icon"+(isPrimary?"":" tiny")));
          actions.append(btn);
        }
      };
      const appendAdditionalVods=()=>{
        additionalPlayableVods.forEach((av,idx)=>{
          const partLabel=av.partLabel||`${idx+2}부`;
          appendUniquePlay(av,`치지직 다시보기 ${partLabel} ↗`,"secondary-link is-chzzk-btn",false,"chzzk");
        });
      };

      if(targetInfo.kind==="youtube_full_replay"&&activeYtTarget){
        if(activeYtTarget.playbackStatus==="restricted"){
          actions.append(el("span","unavailable-link","YouTube 풀 다시보기 재생 제한됨"));
        }else{
          appendUniquePlay(activeYtTarget,replayActionLabel(activeYtTarget),"primary-button is-yt-replay-btn",true,"youtube");
        }
        if(vodPlayable)appendUniquePlay(verifiedVod,"치지직 다시보기 ↗","secondary-link is-chzzk-btn",false,"chzzk");
        appendAdditionalVods();
      }else if(targetInfo.kind==="youtube_edit"&&activeYtTarget){
        if(activeYtTarget.playbackStatus==="restricted"){
          actions.append(el("span","unavailable-link","YouTube 영상 재생 제한됨"));
        }else{
          appendUniquePlay(activeYtTarget.url,"YouTube 보기 ↗","primary-button is-yt-edit-btn",true,"youtube");
        }
        if(vodPlayable||additionalPlayableVods.length||activeReplays.some(r=>r!==activeYtTarget&&r.playbackStatus!=="restricted")){
          const divEl=el("div","selection-vod-divider");divEl.setAttribute("role","separator");divEl.append(el("span","","다시보기 VOD"));actions.append(divEl);
        }
        if(vodPlayable)appendUniquePlay(verifiedVod,"치지직 다시보기 ↗","secondary-link is-chzzk-btn",false,"chzzk");
        appendAdditionalVods();
      }else if(vodPlayable){
        appendUniquePlay(verifiedVod,"치지직 다시보기 ↗","primary-button is-chzzk-btn",true,"chzzk");
        appendAdditionalVods();
      }else if(additionalPlayableVods.length){
        appendAdditionalVods();
      }else if(verifiedVod?.playbackStatus==="restricted"&&verifiedVod?.url){
        appendUniquePlay(verifiedVod,"치지직 다시보기 (연령 확인) ↗","secondary-link is-chzzk-btn",false,"chzzk");
      }else if(verifiedVod?.playbackStatus==="restricted"){
        actions.append(el("span","unavailable-link","치지직 다시보기 재생 제한됨"));
      }else if(!activeReplays.length){
        actions.append(el("span","unavailable-link","다시보기 링크를 아직 찾지 못했어요"));
      }

      const directLoki = b.links?.loki?.matchStatus === "verified" ? b.links.loki : null;
      const fallbackLokiUrl = !directLoki && activeYtTarget ? resolveEditLokiUrl(activeYtTarget, b) : null;
      const resolvedLoki = directLoki || (fallbackLokiUrl ? { url: fallbackLokiUrl, matchStatus: "verified" } : null);
      if(resolvedLoki?.matchStatus==="verified"){const more=link(resolvedLoki,"방송 요약 ↗","secondary-link is-summary-btn");if(more){more.prepend(icon("list","tiny"));more.setAttribute("aria-label","방송 요약 (새 탭)");actions.append(more);}}
      for (const r of activeReplays){
        if(r===activeYtTarget)continue;
        if(r.playbackStatus==="restricted"){actions.append(el("span","unavailable-link",`${replayLabelFor(r)} 재생 제한됨`));continue;}
        appendUniquePlay(r,replayActionLabel(r),"secondary-link is-yt-replay-btn",false,"youtube");
      }
      if(copy.elioStory&&D.externalUrl(copy.elioStory.primaryUrl)){
        const multiUnits=(copy.elioStory.units||[]).filter(u=>D.externalUrl(u.url));
        if(multiUnits.length>1){
          for(const u of multiUnits){
            appendUniquePlay(u.url,`스토리 · ${u.label} ↗`,"secondary-link is-elio-story-btn",false,"story");
          }
        }else{
          appendUniquePlay(copy.elioStory.primaryUrl,"스토리 ↗","secondary-link is-elio-story-btn",false,"story");
        }
      }
      if(evidenceAction){evidenceAction.hidden=true;actions.append(evidenceAction);}
      const selYtId = activeYtTarget ? (activeYtTarget.videoId || extractYoutubeVideoId(activeYtTarget.url)) : (activeReplays[0] ? extractYoutubeVideoId(activeReplays[0].url) : null);
      if (selYtId) {
        const prevBtnEl = createInlineYoutubePreviewControl(selYtId, 0, actions, "secondary-link inline-yt-trigger");
        if (prevBtnEl) actions.append(prevBtnEl);
      }
      actions.append(createPickToggleBtn(makePickMeta(b.id, "broadcast", stripChannelPrefix(copy.title), b.id, selYtId || "")));
      if (isLoopbackStudio && b?.id) {
        const editBtn = el("a", "secondary-link", "✏️ 이 방송 편집 ↗");
        editBtn.href = `../studio/?tab=curation&broadcast=${encodeURIComponent(b.id)}`;
        actions.append(editBtn);
      }
      if (targetInfo.kind === "youtube_edit" && activeYtTarget && (activeYtTarget.verifiedIntervals || []).length > 0) {
        renderVerifiedIntervalPicker(
          (activeYtTarget.verifiedIntervals || []).map(iv => ({
            iv,
            editVideoId: activeYtTarget.videoId,
            editUrl: activeYtTarget.url,
            editTitle: stripChannelPrefix(activeYtTarget.title),
            showEditTitle: false,
          })),
          { isPartialOnly: false, fallbackBroadcast: b }
        );
      } else {
        const epEntries = [];
        for (const ed of (b.links?.edits || [])) {
          if (ed.matchStatus === "held") continue;
          const edTitle = stripChannelPrefix(ed.title);
          for (const iv of (ed.verifiedIntervals || [])) {
            if (iv.attributionTier === "partial_interval_only" || iv.attributionTier === "interval_only_clip") continue;
            epEntries.push({ iv, editVideoId: ed.videoId, editUrl: ed.url, editTitle: edTitle, showEditTitle: true });
          }
        }
        renderVerifiedIntervalPicker(epEntries, { isPartialOnly: false, fallbackBroadcast: b });
      }
      const chapterItems=Array.isArray(b.gameChapters)?b.gameChapters.filter(ch=>Number.isFinite(ch?.startSeconds)&&ch.startSeconds>=0):[];
      if(chapterItems.length){
        $("scene-picker").hidden=false;
        const det=$("scene-picker-details");
        if(det&&lastRenderedSceneBroadcastId!==b.id){det.open=false;lastRenderedSceneBroadcastId=b.id;}
        const chWrap=el("div","chapter-list");
        for(const ch of chapterItems.slice(0,14)){
          const row=el("div","chapter-row");
          const meta=el("div","chapter-row-meta");
          meta.append(el("span","chapter-time-badge",compactSeconds(ch.startSeconds)));
          const chTitle=ch.title||ch.gameTitle||(ch.category?V.categoryLabel(ch.category):"")||"구간";
          meta.append(el("span","chapter-title-text",stripChannelPrefix(chTitle)));
          row.append(meta);
          const chActs=el("div","chapter-actions");
          if(ch.playbackAvailable!==false){
            const chVodUrl=verifiedVod?.url&&isAccessibleChzzkVod(verifiedVod)?`${verifiedVod.url}${verifiedVod.url.includes("?")?"&":"?"}currentTime=${Math.floor(ch.startSeconds)}`:null;
            if(chVodUrl){const a=link(chVodUrl,"치지직 이동 ↗","chapter-seek-link is-chzzk");if(a)chActs.append(a);}
            const ytRep=activeReplays.find(r=>r?.url&&r.playbackStatus!=="restricted");
            if(ytRep&&Number.isFinite(ch.startSeconds)){
              const sep=ytRep.url.includes("?")?"&":"?";
              const ya=link(`${ytRep.url}${sep}t=${Math.floor(ch.startSeconds)}s`,"YT 이동 ↗","chapter-seek-link is-yt");
              if(ya)chActs.append(ya);
            }
          }
          if(chActs.children.length)row.append(chActs);
          chWrap.append(row);
        }
        $("scene-list").prepend(chWrap);
      }
      if($("scene-picker").hidden && !verifiedVod && !(b.links?.youtubeReplays||[]).some(r=>r?.url&&r.playbackStatus!=="restricted"&&isEligibleReplay(r,b)) && !(b.links?.edits||[]).some(ed=>ed&&ed.matchStatus!=="held")){
        $("scene-picker").hidden=false;
        $("scenes-title").textContent="기억 복원 기록";
        $("scene-count").textContent="다시보기 미보존";
        const recBox=el("div","recap-memory-recovery");
        recBox.append(el("p","recap-memory-recovery-note",b.whatHappened||b.whyWatch||"저작권·같이보기 등으로 다시보기가 남아 있지 않은 회차입니다. 당시 방제·전환 기록으로 추억을 확인하세요."));
        const segItems=Array.isArray(b.contentChanges)&&b.contentChanges.length?b.contentChanges:(Array.isArray(b.contentSegments)?b.contentSegments:[]);
        if(segItems.length){
          const ul=el("ul","recap-memory-list");
          for(const ch of segItems.slice(0,8)){
            const li=el("li");
            const tRaw=Number.isFinite(ch.startSeconds)?compactSeconds(ch.startSeconds):(typeof ch.at==="string"&&ch.at.includes("T")?ch.at.slice(11,16):"");
            if(tRaw)li.append(el("span","recap-memory-time",tRaw));
            li.append(el("span","",[ch.category?V.categoryLabel(ch.category):"",ch.title||ch.gameTitle||""].filter(Boolean).join(" · ")||"기록 변경"));
            ul.append(li);
          }
          recBox.append(ul);
        }
        $("scene-list").replaceChildren(recBox);
      }
      panel.classList.toggle("is-compact-sheet",!pairedVisible&&$("scene-picker").hidden);
      const outside=b.time+D.DAY/2<state.viewStart||b.time+D.DAY/2>=state.viewEnd;$("selection-outside").hidden=!outside;if($("return-to-map-point")){$("return-to-map-point").disabled=!outside;$("return-to-map-point").hidden=!outside;}
      const stStep = getStepperState();
      $("selection-position").textContent=stStep.total ? `${stStep.index + 1} / ${stStep.total}` : "";
      $("previous-broadcast").disabled=!stStep.prev;
      $("next-broadcast").disabled=!stStep.next;
      $("previous-broadcast").title=stStep.prev?`이전 · ${stStep.prev.label}`:"이전 항목 없음";
      $("next-broadcast").title=stStep.next?`다음 · ${stStep.next.label}`:"다음 항목 없음";
      $("next-broadcast-hint").textContent=stStep.next?"다음 · "+stStep.next.label:"";
      $("next-broadcast-hint").title=stStep.next?stStep.next.label:"";
      paintRelations();
    }
    function getStepperState() {
      if (picksOnlyFilter || chronoMerged || focusedStandaloneEdit) {
        const { editItems, replayItems, sorter } = buildUnifiedGroups();
        const rawSeq = (picksOnlyFilter || chronoMerged)
          ? [...editItems, ...replayItems].sort(sorter)
          : [...editItems, ...replayItems];
        const seq = rawSeq.filter(it => !it.isDeadVideo).map(it => it.kindGroup === "edit" && it.edit
          ? { kind: "edit", edit: it.edit, broadcast: it.broadcast || null, label: it.title }
          : { kind: "broadcast", broadcast: it.broadcast, label: it.title });
        const curIdx = focusedStandaloneEdit
          ? seq.findIndex(s => s.kind === "edit" && s.edit.videoId === focusedStandaloneEdit.videoId)
          : (focusedEditVideoId
            ? seq.findIndex(s => s.kind === "edit" && s.edit.videoId === focusedEditVideoId)
            : seq.findIndex(s => s.kind === "broadcast" && s.broadcast?.id === state.selected));
        return {
          total: seq.length,
          index: curIdx >= 0 ? curIdx : 0,
          prev: curIdx > 0 ? seq[curIdx - 1] : null,
          next: curIdx >= 0 && curIdx < seq.length - 1 ? seq[curIdx + 1] : null
        };
      }
      const curIdx = rows.findIndex(x => x.id === state.selected);
      const prevB = curIdx > 0 ? rows[curIdx - 1] : null;
      const nextB = curIdx >= 0 && curIdx < rows.length - 1 ? rows[curIdx + 1] : null;
      return {
        total: rows.length,
        index: curIdx >= 0 ? curIdx : 0,
        prev: prevB ? { kind: "broadcast", broadcast: prevB, label: stripChannelPrefix(viewerCopy(prevB).title) } : null,
        next: nextB ? { kind: "broadcast", broadcast: nextB, label: stripChannelPrefix(viewerCopy(nextB).title) } : null
      };
    }
    function stepSelectionBy(delta, triggerEl, fromSpotlight = false) {
      const st = getStepperState();
      const target = delta < 0 ? st.prev : st.next;
      if (!target) return false;
      spotlightDismissed = false;
      if (target.kind === "edit") {
        if (target.broadcast?.id && !picksOnlyFilter && !chronoMerged) {
          const firstScene = target.edit.verifiedIntervals?.find(iv => iv.sceneId)?.sceneId || "";
          selectBroadcast(target.broadcast.id, triggerEl, firstScene, target.edit.videoId || "", fromSpotlight, target.edit.videoId || "", { sourceZone: fromSpotlight ? "map" : "list", explicitScene: false });
        } else {
          selectStandaloneEdit(target.edit, triggerEl, fromSpotlight, { sourceZone: fromSpotlight ? "map" : "list" });
        }
        return true;
      }
      if (target.broadcast?.id) {
        selectBroadcast(target.broadcast.id, triggerEl, "", "", fromSpotlight, "", { sourceZone: fromSpotlight ? "map" : "list" });
        return true;
      }
      return false;
    }

    function appendSpotlightSegmentFlow(body, orderedSegments, activeVod) {
      if (!Array.isArray(orderedSegments) || orderedSegments.length < 2) return;
      const strip = el("div", "spotlight-segment-flow");
      orderedSegments.slice(0, 4).forEach((sg, idx) => {
        if (idx > 0) strip.append(el("span", "segment-step-arrow", "→"));
        const shortNm = sg.title.length > 22 ? sg.title.slice(0, 21) + "…" : sg.title;
        const segSeek = Number.isFinite(sg.startOffsetSec) && sg.startOffsetSec >= 60 ? sg.startOffsetSec : null;
        const segUrl = (segSeek && activeVod?.url && V.buildVodSeekUrl) ? V.buildVodSeekUrl(activeVod.url, segSeek) : null;
        const pill = segUrl
          ? link(segUrl, "", "segment-step-pill" + (sg.isMatched ? " is-matched" : ""))
          : el("span", "segment-step-pill" + (sg.isMatched ? " is-matched" : ""));
        pill.title = `${sg.partIndex}부 · ${sg.title}` + (segSeek ? ` (${compactSeconds(segSeek)}~)` : "");
        pill.append(el("span", "", `${sg.isMatched ? "★ " : ""}${sg.partIndex}부 ${shortNm}`));
        if (segSeek) pill.append(el("span", "seg-time", compactSeconds(segSeek)));
        strip.append(pill);
      });
      body.append(strip);
    }
    function flashSpotlightIntoView() {
      const box = $("atlas-spotlight");
      if (!box || box.hidden) return;
      box.classList.remove("is-spotlight-flash");
      void box.offsetWidth;
      box.classList.add("is-spotlight-flash");
      const rect = box.getBoundingClientRect();
      if (rect.bottom > window.innerHeight - 16 || rect.top < 64) {
        box.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "nearest" });
      }
    }
    function renderAtlasSpotlight(opts = {}) {
      const box = $("atlas-spotlight");
      if (!box) return;
      if (spotlightDismissed && !opts.force) { box.hidden = true; return; }
      const standalone = focusedStandaloneEdit;
      const b = standalone ? null : ((state.explicitSelected || opts.force) ? model.broadcastMap.get(state.selected) : null);
      if (!standalone && !b) {
        box.hidden = true;
        lastSpotlightKey = "";
        return;
      }
      const curSpotlightKey = standalone
        ? `yt:${standalone.videoId || standalone.url}`
        : `b:${b.id}|c:${state.category || ""}|e:${state.event || ""}|v:${state.focusedVideo || ""}|vk:${state.videoKind || ""}`;
      if (curSpotlightKey === lastSpotlightKey && !opts.day && !box.hidden && box.childElementCount > 0) {
        return;
      }
      lastSpotlightKey = curSpotlightKey;
      box.replaceChildren();
      box.hidden = false;
      if (standalone) {
        const thumbUrl = V.youtubeThumbUrl(standalone);
        if (thumbUrl) {
          const tw = (standalone.url && !V.isUnplayableDeadVideo(standalone)) ? link(standalone.url, "", "atlas-spotlight-thumb") : el("div", "atlas-spotlight-thumb");
          const img = el("img"); img.src = V.compactThumbUrl ? V.compactThumbUrl(thumbUrl, "card") : thumbUrl; img.alt = ""; img.referrerPolicy = "no-referrer";
          tw.append(img);
          const pBadge = el("span", "atlas-spotlight-thumb-platform"); pBadge.append(icon("youtube", "platform-icon")); tw.append(pBadge);
          if (tw.tagName === "A") { const pOv = el("span", "atlas-spotlight-thumb-play"); pOv.setAttribute("aria-hidden", "true"); pOv.append(icon("play", "icon solid")); tw.append(pOv); }
          if (Number.isFinite(standalone.durationSeconds) && standalone.durationSeconds > 0) tw.append(el("span", "atlas-spotlight-dur", compactSeconds(standalone.durationSeconds)));
          box.append(tw);
        }
        const body = el("div", "atlas-spotlight-body");
        const meta = el("div", "atlas-spotlight-meta");
        meta.append(el("span", "spotlight-kicker", editLabel(standalone, (standalone.videoKind === "youtube_short" || standalone.isShort) ? "YouTube 쇼츠" : "YouTube 편집본")), el("span", "", V.describeEditDate ? V.describeEditDate(standalone).inlineLabel : (standalone.publishedDate || "")));
        if (Number.isFinite(standalone.metrics?.views?.value) && standalone.metrics.views.value > 0) meta.append(el("span", "meta-chip is-views", formatViews(standalone.metrics.views.value)));
        body.append(meta, el("h3", "atlas-spotlight-title", stripChannelPrefix(standalone.title)));
        const hook = editHookText(standalone, null);
        if (hook) body.append(el("p", "atlas-spotlight-why", hook));
        box.append(body);
        const acts = el("div", "atlas-spotlight-actions");
        const navRow = el("div", "spotlight-nav-row");
        const stStep = getStepperState();
        const stSteps = el("div", "spotlight-step-group");
        const stPrev = button("spotlight-btn", "◀", () => stepSelectionBy(-1, stPrev, true));
        stPrev.disabled = !stStep.prev; stPrev.setAttribute("aria-label", "이전 영상"); stPrev.title = stStep.prev ? `이전 · ${stStep.prev.label}` : "이전 영상 없음";
        const stNext = button("spotlight-btn", "▶", () => stepSelectionBy(1, stNext, true));
        stNext.disabled = !stStep.next; stNext.setAttribute("aria-label", "다음 영상"); stNext.title = stStep.next ? `다음 · ${stStep.next.label}` : "다음 영상 없음";
        stSteps.append(stPrev, stNext);
        navRow.append(stSteps);
        navRow.append(createPickToggleBtn(makePickMeta(`yt:${standalone.videoId || standalone.url}`, "edit", stripChannelPrefix(standalone.title), "", standalone.videoId || "")));
        const closeBtn = button("spotlight-btn is-close", null, () => { spotlightDismissed = true; box.hidden = true; });
        closeBtn.setAttribute("aria-label", "미리보기 닫기"); closeBtn.append(icon("close", "tiny"));
        navRow.append(closeBtn);
        const ctaRow = el("div", "spotlight-cta-row");
        if (standalone.url && !V.isUnplayableDeadVideo(standalone)) {
          const playA = link(standalone.url, "", "spotlight-btn is-yt-edit-cta");
          if (playA) { playA.append(icon("youtube", "platform-icon"), el("span", "", "YouTube 재생 ↗")); ctaRow.append(playA); }
          const ytPrev = createInlineYoutubePreviewControl(standalone.videoId || standalone.url, 0, box);
          if (ytPrev) ctaRow.append(ytPrev);
        }
        const detailBtn = button("spotlight-btn is-detail-cta", null, () => openDetailSheet($("atlas-spotlight"), "map"));
        setBtnIconLabel(detailBtn, "list", "상세·구간 열기", "tiny");
        ctaRow.append(detailBtn);
        acts.append(navRow, ctaRow);
        box.append(acts);
        return;
      }
      const ctxMedia = getActiveMediaContext();
      const copy = viewerCopy(b);
      const targetInfo = V.resolveTargetVideo(b, state);
      const segVod = V.resolveContextualVod ? V.resolveContextualVod(b, state, model.eventMap) : null;
      const activeVod = (segVod && isAccessibleChzzkVod(segVod))
        ? segVod
        : (b.links?.vod?.matchStatus === "verified" && isAccessibleChzzkVod(b.links.vod) ? b.links.vod : null);
      const scopedReplays = (b.links?.youtubeReplays || []).filter(r =>
        r?.url && r.playbackStatus !== "restricted" && isEligibleReplay(r, b) && (!V.videoMatchesActiveScope || V.videoMatchesActiveScope(r, b, ctxMedia))
      );
      const scopedEdits = (b.links?.edits || []).filter(e =>
        e && e.matchStatus !== "held" && (!V.videoMatchesActiveScope || V.videoMatchesActiveScope(e, b, ctxMedia))
      );
      const segSeekSec = Number.isFinite(copy.segmentSeekSec) && copy.segmentSeekSec >= 60 ? Math.floor(copy.segmentSeekSec) : null;
      const vodPlayHref = activeVod?.url ? ((segSeekSec && V.buildVodSeekUrl) ? V.buildVodSeekUrl(activeVod.url, segSeekSec) : activeVod.url) : null;
      const rep = scopedReplays[0] || null;
      const repHref = rep?.url ? ((segSeekSec && V.buildVodSeekUrl) ? V.buildVodSeekUrl(rep.url, segSeekSec) : rep.url) : null;
      const topEdit = scopedEdits[0] || null;
      const thumbHref = vodPlayHref || (state.videoKind === "youtube_edit" ? topEdit?.url : null) || repHref || topEdit?.url || null;
      const selThumb = resolveSelectionThumb(b, V.representativeScene(b, state.scene), targetInfo);
      const displayDur = (segVod && Number.isFinite(segVod.durationSeconds) && segVod.durationSeconds > 0)
        ? segVod.durationSeconds
        : b.durationSeconds;
      if (selThumb?.path) {
        const tw = thumbHref ? link(thumbHref, "", "atlas-spotlight-thumb") : el("div", "atlas-spotlight-thumb");
        const img = el("img"); img.src = V.compactThumbUrl ? V.compactThumbUrl(selThumb.path, "card") : selThumb.path; img.alt = ""; img.referrerPolicy = "no-referrer";
        tw.append(img);
        const thumbIconName = (selThumb.ytUrl && !activeVod) ? "youtube" : "chzzk";
        const pBadge = el("span", "atlas-spotlight-thumb-platform"); pBadge.append(icon(thumbIconName, "platform-icon")); tw.append(pBadge);
        if (tw.tagName === "A") { const pOv = el("span", "atlas-spotlight-thumb-play"); pOv.setAttribute("aria-hidden", "true"); pOv.append(icon("play", "icon solid")); tw.append(pOv); }
        if (segSeekSec) {
          tw.append(el("span", "atlas-spotlight-dur is-seek", `▶ ${compactSeconds(segSeekSec)}~`));
        } else if (Number.isFinite(displayDur) && displayDur > 0) {
          tw.append(el("span", "atlas-spotlight-dur", compactSeconds(displayDur)));
        }
        box.append(tw);
      }
      const body = el("div", "atlas-spotlight-body");
      const meta = el("div", "atlas-spotlight-meta");
      const kickerText = copy.contextualSegment?.partIndex
        ? `★ ${copy.contextualSegment.partIndex}부 구간 매칭`
        : "선택한 방송";
      meta.append(
        el("span", "spotlight-kicker" + (copy.contextualSegment?.partIndex ? " is-matched-part" : ""), kickerText),
        el("span", "", `방송 ${dateLong(b.time)}`)
      );
      const ctxCat = (state.category && V.hasCategory(b, state.category))
        ? V.categoryLabel(state.category)
        : (copy.contextualSegment?.category
          ? V.categoryLabel(copy.contextualSegment.category)
          : (b.categories || []).map(V.categoryLabel).find(c => c && c !== "소통"));
      if (ctxCat) meta.append(el("span", "meta-chip", ctxCat));
      const pv = pureReplayViews(b);
      if (pv > 0) meta.append(el("span", "meta-chip is-views", formatViews(pv)));
      if ((b.gameChapters || []).length) meta.append(el("span", "meta-chip", `챕터 ${b.gameChapters.length}개`));
      if (scopedEdits.length) {
        const ytChip = el("span", "meta-chip is-yt-chip");
        ytChip.append(icon("youtube", "platform-icon"), el("span", "", `편집 ${scopedEdits.length}편`));
        meta.append(ytChip);
      }
      body.append(meta, el("h3", "atlas-spotlight-title", stripChannelPrefix(copy.title)));
      appendSpotlightSegmentFlow(body, copy.orderedSegments, activeVod);
      const rawWhy = copy.orderedSegments?.length >= 2 ? (b.whatHappened || "") : (copy.watchLead || b.whatHappened || "");
      const why = cleanBroadcastWhy(rawWhy, stripChannelPrefix(copy.title));
      if (why) body.append(el("p", "atlas-spotlight-why", why));
      box.append(body);
      const acts = el("div", "atlas-spotlight-actions");
      const navRow = el("div", "spotlight-nav-row");
      const steps = el("div", "spotlight-step-group");
      const spStep = getStepperState();
      const prevBtn = button("spotlight-btn", "◀", () => stepSelectionBy(-1, prevBtn, true));
      prevBtn.disabled = !spStep.prev; prevBtn.setAttribute("aria-label", "이전 영상"); prevBtn.title = spStep.prev ? `이전 · ${spStep.prev.label}` : "이전 영상 없음";
      const nextBtn = button("spotlight-btn", "▶", () => stepSelectionBy(1, nextBtn, true));
      nextBtn.disabled = !spStep.next; nextBtn.setAttribute("aria-label", "다음 영상"); nextBtn.title = spStep.next ? `다음 · ${spStep.next.label}` : "다음 영상 없음";
      steps.append(prevBtn, nextBtn);
      navRow.append(steps);
      const spYt = topEdit?.videoId || extractYoutubeVideoId(topEdit?.url) || rep?.videoId || extractYoutubeVideoId(rep?.url) || null;
      navRow.append(createPickToggleBtn(makePickMeta(b.id, "broadcast", stripChannelPrefix(copy.title), b.id, spYt || "")));
      const closeBtn = button("spotlight-btn is-close", null, () => { spotlightDismissed = true; box.hidden = true; });
      closeBtn.setAttribute("aria-label", "미리보기 닫기"); closeBtn.append(icon("close", "tiny"));
      navRow.append(closeBtn);

      const ctaRow = el("div", "spotlight-cta-row");
      if (opts.day?.broadcasts?.length > 1) {
        ctaRow.append(button("spotlight-btn", `이날 ${opts.day.broadcasts.length}편 모두 보기`, () => openGroup(opts.day.broadcasts, box)));
      }
      if (activeVod && vodPlayHref) {
        const va = link(vodPlayHref, "", "spotlight-btn is-chzzk-cta");
        if (va) {
          va.append(icon("chzzk", "platform-icon"), el("span", "", segSeekSec ? `${compactSeconds(segSeekSec)} 구간 재생 ↗` : `${chzzkActionLabel(activeVod, "치지직 다시보기")} ↗`));
          ctaRow.append(va);
        }
      }
      if (topEdit?.url && !V.isUnplayableDeadVideo(topEdit)) {
        const ea = link(topEdit.url, "", "spotlight-btn is-yt-edit-cta");
        if (ea) {
          ea.append(icon("youtube", "platform-icon"), el("span", "", scopedEdits.length > 1 ? `YT 편집본 (${scopedEdits.length}) ↗` : "YT 편집본 ↗"));
          ctaRow.append(ea);
        }
      }
      if (rep && repHref) {
        const ra = link(repHref, "", "spotlight-btn is-yt-replay-cta");
        if (ra) {
          ra.append(icon("youtube", "platform-icon"), el("span", "", segSeekSec ? "YT 구간 재생 ↗" : "YT 풀영상 ↗"));
          ctaRow.append(ra);
        }
      }
      if (spYt) {
        const spPrev = createInlineYoutubePreviewControl(spYt, (spYt === rep?.videoId && segSeekSec) ? segSeekSec : 0, box);
        if (spPrev) ctaRow.append(spPrev);
      }
      if (b.links?.loki?.matchStatus === "verified" && b.links.loki.url) {
        const la = link(b.links.loki.url, "", "spotlight-btn is-loki-cta");
        if (la) {
          la.append(icon("story", "tiny"), el("span", "", "AI 요약 ↗"));
          ctaRow.append(la);
        }
      }
      const detailBtn = button("spotlight-btn is-detail-cta", null, () => openDetailSheet(box, "map"));
      setBtnIconLabel(detailBtn, "list", "상세·구간 열기", "tiny");
      ctaRow.append(detailBtn);
      acts.append(navRow, ctaRow);
      box.append(acts);
    }
    function selectStandaloneEdit(editObj, trigger, fromMapOrContext = false, opts = {}) {
      if (!editObj) return;
      cancelGestures();
      const zone = opts.sourceZone || trigger?.dataset?.sourceZone || "quick";
      const source = trigger || document.activeElement;
      if (source && !panel.contains(source)) returnControl = focusKey(source);
      focusedStandaloneEdit = editObj;
      focusedEditVideoId = editObj.videoId || "";
      explicitSceneSelected = false;
      spotlightDismissed = false;
      state = { ...state, focusedVideo: editObj.videoId || "" };
      renderSelection();
      renderAtlasSpotlight({ force: true });
      markSelection();
      save("replace");
      if (!fromMapOrContext) {
        openDetailSheet(trigger, zone);
      } else {
        flashSpotlightIntoView();
      }
      announce(stripChannelPrefix(editObj.title) + " 선택.");
    }
    function selectBroadcast(id,trigger,sceneId="",focusEditId="",fromMapOrContext=false,videoId="",opts={}) {
      focusedStandaloneEdit=null;
      const zone=opts.sourceZone||trigger?.dataset?.sourceZone||(trigger?.closest?.("#period-map")?"map":(trigger?.closest?.("#quick-videos-list")?"quick":"list"));
      const prevSnapshot={category:state.category,event:state.event,search:state.search,sceneOnly:state.sceneOnly,monthScope:state.monthScope,allRecords:state.allRecords,videoKind:state.videoKind,playableOnly:state.playableOnly,viewStart:state.viewStart,viewEnd:state.viewEnd,selected:state.selected,explicitSelected:state.explicitSelected,focusedVideo:state.focusedVideo,scene:state.scene};
      const next=V.selectInContext(data,model,state,id,sceneId,videoId||focusEditId),b=model.broadcastMap.get(id);if(!next||!b)return;
      const dropped=[];
      if(prevSnapshot.category&&!next.category)dropped.push(`‘${V.categoryLabel(prevSnapshot.category)}’ 게임`);
      if(prevSnapshot.event&&!next.event)dropped.push(`‘${model.eventMap.get(prevSnapshot.event)?.title.split(" · ")[0]||prevSnapshot.event}’ 활동`);
      if((prevSnapshot.search||"").trim()&&!(next.search||"").trim())dropped.push(`‘${prevSnapshot.search.trim()}’ 검색어`);
      if(prevSnapshot.sceneOnly&&!next.sceneOnly)dropped.push("장면 있는 방송 조건");
      if(prevSnapshot.monthScope&&!next.monthScope)dropped.push(`${Number(prevSnapshot.monthScope.slice(5))}월 범위`);
      if(dropped.length){
        lastRelaxedFilter={
          message:`선택한 ‘${stripChannelPrefix(viewerCopy(b).title)}’ 방송을 열기 위해 기존 ${dropped.join(", ")} 조건을 해제했습니다.`,
          prevState:prevSnapshot
        };
      }else{
        lastRelaxedFilter=null;
      }
      cancelGestures();const source=trigger||document.activeElement;if(source&&!panel.contains(source))returnControl=focusKey(source);
      focusedEditVideoId=focusEditId||"";
      explicitSceneSelected = Boolean(opts.explicitScene && sceneId);
      spotlightDismissed=false;
      state=next;update(true);
      if(fromMapOrContext){
        renderAtlasSpotlight({ force: true });
        flashSpotlightIntoView();
      }else{
        openDetailSheet(trigger, zone);
      }
      announce(viewerCopy(b).title+" 선택. 영상과 확인된 구간을 살펴볼 수 있습니다.");
    }
    function backToMap() {
      closeDetailSheet(false);
      const target=focusTarget(returnControl);
      if(target&&target.closest("#period-map")){ $("period-map").scrollIntoView({behavior:reduced()?"auto":"smooth",block:"center"}); target.focus({preventScroll:true}); return; }
      const map=$("period-map"), b=model.broadcastMap.get(state.selected);
      const exact=state.selected&&map.querySelector(`.atlas-point[data-broadcast="${CSS.escape(state.selected)}"]`);
      const grouped=state.selected&&[...map.querySelectorAll(".atlas-point[data-broadcast-ids]")].find(n=>n.dataset.broadcastIds.split("|").includes(state.selected));
      const bubble=state.selected&&[...map.querySelectorAll(".atlas-bubble[data-relation-broadcast-ids]")].find(n=>splitIds(n.dataset.relationBroadcastIds).includes(state.selected));
      const heatCell=b&&map.querySelector(`.heat-cell[data-heatmap-date="${CSS.escape(D.iso(b.time))}"]`);
      const fallback=exact||grouped||bubble||heatCell||scroller;
      if(fallback?.closest("#period-map"))map.scrollIntoView({behavior:reduced()?"auto":"smooth",block:"center"});
      else fallback?.scrollIntoView({behavior:reduced()?"auto":"smooth",block:"nearest"});
      fallback?.focus({preventScroll:true});
    }
    function collectedEdits() {
      if (!cachedEdits) cachedEdits = V.collectEdits(data, model, { viewerCopy: rawViewerCopy });
      return cachedEdits;
    }
    function collectedShorts() {
      if (!cachedShorts) cachedShorts = V.collectShorts ? V.collectShorts(data, model, { viewerCopy: rawViewerCopy }) : [];
      return cachedShorts;
    }
    function collectedActiveVideos() {
      return state.videoKind === "youtube_short" ? collectedShorts() : collectedEdits();
    }
    function editBroadcastDates(e) {
      return V.editBroadcastDates(e);
    }
    function editsForCurrentScope(allItems, options = {}) {
      const activeRowIds = new Set(rows.map(b => b.id));
      const scopeState = options.stateOverride || state;
      const replayOnly = options.unifiedReplayOnly !== undefined ? options.unifiedReplayOnly : unifiedReplayOnly;
      return V.filterScopedEdits(allItems, model, scopeState, win, { unifiedReplayOnly: replayOnly, activeRowIds });
    }
    function shortsForCurrentScope(allShorts, options = {}) {
      const activeRowIds = new Set(rows.map(b => b.id));
      const scopeState = options.stateOverride || state;
      const replayOnly = options.unifiedReplayOnly !== undefined ? options.unifiedReplayOnly : unifiedReplayOnly;
      return V.filterScopedEdits(allShorts, model, scopeState, win, { unifiedReplayOnly: replayOnly, activeRowIds, targetVideoKind: "youtube_short", isShortCohort: true });
    }
    function currentEditDisplayMap(editsList = null) {
      return V.resolveEditDisplayMap(editsList || collectedEdits(), model, {
        activeEvent: model.eventMap.get(state.event) || null,
        period: win?.viewport
      });
    }
    function resolveEditLokiUrl(e, primaryB = null) {
      if (primaryB?.links?.loki?.matchStatus === "verified" && primaryB.links.loki.url) {
        return primaryB.links.loki.url;
      }
      if (!e) return null;
      for (const iv of (e.verifiedIntervals || [])) {
        const b = iv.broadcastId ? model.broadcastMap.get(iv.broadcastId) : null;
        if (b?.links?.loki?.matchStatus === "verified" && b.links.loki.url) return b.links.loki.url;
      }
      for (const rb of (e.relatedBroadcasts || [])) {
        const b = rb.broadcastId ? model.broadcastMap.get(rb.broadcastId) : null;
        if (b?.links?.loki?.matchStatus === "verified" && b.links.loki.url) return b.links.loki.url;
      }
      return null;
    }
    function resolveEditPrimary(e, dispMap = null) {
      const key = e.videoId || e.id || e.url;
      const disp = key && dispMap ? dispMap.get(key) : null;
      const ivs = e.verifiedIntervals || [];
      const rbList = e.relatedBroadcasts || [];
      const primaryId = disp?.primaryBroadcast?.id
        || (ivs.find(iv => iv.attributionTier !== "partial_interval_only" && iv.attributionTier !== "interval_only_clip" && iv.broadcastId && model.broadcastMap.has(iv.broadcastId))?.broadcastId)
        || (rbList.find(rb => rb.broadcastId && model.broadcastMap.has(rb.broadcastId))?.broadcastId)
        || null;
      const primaryBroadcast = primaryId ? model.broadcastMap.get(primaryId) : null;
      const firstSceneId = ivs.find(iv => iv.broadcastId === primaryId && iv.sceneId)?.sceneId || "";
      const firstIv = ivs[0] || null;
      const editPlayUrl = firstIv ? resolveIntervalEditUrl(firstIv, e.videoId, e.url) : e.url;
      const bDates = editBroadcastDates(e);
      const dispDateStr = disp?.dateStr || "";
      const bDate = dispDateStr
        ? dispDateStr.slice(5).replace("-", ".").replace(/^0/, "").replace(/\.0/, ".")
        : (primaryBroadcast ? dateLabel(primaryBroadcast.time) : (bDates[0] ? bDates[0].slice(5).replace("-", ".") : ""));
      const pubDate = e.publishedDate ? e.publishedDate.replaceAll("-", ".") : "";
      const origBDate = disp?.originalBroadcastDate
        ? disp.originalBroadcastDate.slice(5).replace("-", ".").replace(/^0/, "").replace(/\.0/, ".")
        : "";
      return { ivs, ivCount: ivs.length, rbList, primaryId, primaryBroadcast, firstSceneId, editPlayUrl, bDate, dispDateStr, origBDate, isUploadAnchoredInWindow: Boolean(disp?.isUploadAnchoredInWindow), isSpanDistributed: Boolean(disp?.isSpanDistributed), pubDate, connected: Boolean(primaryId || bDates.length) };
    }
    function renderQuickDiscovery() {
      if (recordsOnly) return;
      const box = $("quick-videos-list");
      const editsBox = $("quick-edits-list");
      const editsGroup = $("quick-edits-group");
      const replaysGroup = $("quick-replays-group");
      if (!box) return;
      forgetThumbnails(box);
      forgetThumbnails(editsBox);
      box.replaceChildren();
      editsBox?.replaceChildren();

      const stableRows = rows.filter(b => b.time + D.DAY / 2 >= win.viewport.start && b.time + D.DAY / 2 < win.viewport.endExclusive);
      const isShortsMode = state.videoKind === "youtube_short";
      const broadcastVideos = [];
      if (state.videoKind !== "youtube_edit" && !isShortsMode) {
        for (const b of stableRows) {
          const targetInfo = V.resolveTargetVideo(b, b.id === state.selected ? state : { ...state, focusedVideo: "" });
          const useYoutubeReplay = targetInfo.kind === "youtube_full_replay";
          const target = useYoutubeReplay
            ? targetInfo.primary
            : (targetInfo.verifiedVod || targetInfo.activeReplays?.[0] || null);
          const isReplay = useYoutubeReplay || Boolean(!targetInfo.verifiedVod && target && targetInfo.activeReplays?.includes(target));
          if (!target?.url) continue;
          const copy=viewerCopy(b);
          const isAgeGatedChzzk = !isReplay && target.playbackStatus === "restricted" && Boolean(D.externalUrl(target.url));
          const kindLabel = isReplay
            ? (target.exactClockVerified || target.relationScope !== "same_day_shared" ? "YouTube 풀 다시보기" : "YouTube 다시보기 · 같은 날")
            : (isAgeGatedChzzk ? "치지직 (연령 확인)" : "치지직 다시보기");
          const kindCls = isReplay ? "is-yt-replay" : "is-chzzk";
          const playable = isAgeGatedChzzk || target.playbackStatus !== "restricted";
          const sc = V.representativeScene(b, "");
          const thumb = displayThumbnail(b, sc) || b.vodThumbnail || b.thumbnail;
          const qTitle=stripChannelPrefix(copy.title);
          const cleanLead = cleanBroadcastWhy(V.conciseWatchContext(b, copy, model.eventMap), qTitle);
          const bViews = pureReplayViews(b);
          const bTier = itemHighlightTier("replay", { viewCount: bViews, isKey: V.isSurfacedKeyBroadcast(b, state.replayWeight), isStory: copy.isWutheringStory, broadcast: b });
          const storyRule = copy.isWutheringStory ? storyRuleForBroadcast(b) : null;
          const storyShort = storyRule?.shortLabel || "";
          const storyCat = storyRule?.category || primaryStoryCategory;
          broadcastVideos.push({
            type: "broadcast_video",
            key: `${b.id}:${target.url}`,
            broadcastId: b.id,
            sceneId: "",
            title: qTitle,
            rawTitle: copy.title,
            why: cleanLead,
            meta: ["방송 " + dateLabel(b.time), storyShort && state.category !== storyCat ? storyShort : ""].filter(Boolean).join(" · "),
            thumb,
            fallbackThumb: b.vodThumbnail || b.thumbnail || null,
            fallbackYtUrl: V.fallbackYoutubeReplayThumbUrl ? V.fallbackYoutubeReplayThumbUrl(b, mediaContext) : null,
            thumbUrl: preferredBroadcastThumbUrl(b) || ((isReplay && !(V.hasNonYoutubeBroadcastThumbnail && V.hasNonYoutubeBroadcastThumbnail(b, mediaContext))) ? V.youtubeThumbUrl(target) : null),
            kindLabel,
            kindCls,
            playBtnCls: isReplay ? "is-yt-replay" : (isAgeGatedChzzk ? "is-chzzk is-age-gated" : "is-chzzk"),
            playIcon: isReplay ? "youtube" : "chzzk",
            tier: bTier.tier,
            tierLabel: bTier.label,
            duration: b.durationSeconds,
            viewCount: bViews,
            viewsTitle: replayViewsTooltip(b),
            peakCount: Math.max(0, b?.metrics?.peakViewers?.value || 0, b?.metrics?.concurrentPeak?.value || 0),
            editsCount: (b.links?.edits || []).filter(e => e.matchStatus !== "held" && e.playbackStatus !== "restricted").length,
            lokiUrl: b.links?.loki?.matchStatus === "verified" ? b.links.loki.url : null,
            primaryCat: (b.categories || []).find(c => c && c !== "talk") || "",
            arcKey: (copy.isWutheringStory && (storyRule?.id || primaryStoryId)) ? (storyRule?.id || primaryStoryId) : ((b.eventIds && b.eventIds[0]) || b.broadcastDate || b.id),
            rankScore: V.replayKeyWeight(b),
            time: b.time,
            playUrl: playable ? target.url : null,
            playLabel: isAgeGatedChzzk ? "다시보기 (연령 확인) ↗" : (playable ? "다시보기 ↗" : "재생 제한됨"),
            playable,
            elioStory: copy.elioStory || null
          });
        }
      }

      const allEdits = isShortsMode ? collectedShorts() : collectedEdits();
      const { periodOutsideFilter, scopedAll, scopedKeys } = isShortsMode
        ? shortsForCurrentScope(allEdits)
        : editsForCurrentScope(allEdits);
      const activeQuickEdits = V.useAllEditsInScope(state) ? scopedAll : (scopedKeys || scopedAll);
      const qkDispMap = currentEditDisplayMap(activeQuickEdits);
      const editVideos = unifiedReplayOnly ? [] : activeQuickEdits.map(e => {
        const info = resolveEditPrimary(e, qkDispMap);
        const cleanTitle = stripChannelPrefix(e.title);
        const thumbUrl = V.youtubeThumbUrl(e);
        const eViews = Number.isFinite(e.metrics?.views?.value) ? e.metrics.views.value : 0;
        const eLikes = Number.isFinite(e.metrics?.likes?.value) ? e.metrics.likes.value : 0;
        const isShortItem = isShortsMode || e.videoKind === "youtube_short" || Boolean(e.isShort);
        const eWeight = isShortItem ? V.shortKeyWeight(e) : V.editKeyWeight(e);
        const eCopy = info.primaryBroadcast ? viewerCopy(info.primaryBroadcast) : null;
        const eTier = itemHighlightTier(isShortItem ? "short" : "edit", { viewCount: eViews, likeCount: eLikes, editWeight: eWeight, edit: e, isStory: Boolean(eCopy?.isWutheringStory) });
        const dateBadge = V.describeEditDate
          ? V.describeEditDate(e).inlineLabel
          : (info.bDate ? `방송 ${info.bDate}` : (info.pubDate ? `업로드 ${info.pubDate}` : ""));
        return {
          type: "edit_video",
          rawEdit: e,
          key: `yt:${e.videoId || e.url}`,
          videoId: e.videoId || "",
          broadcastId: info.primaryId || "",
          sceneId: "",
          title: cleanTitle,
          rawTitle: e.title,
          why: editHookText(e, info.primaryBroadcast),
          meta: dateBadge,
          primaryCat: (e.ownCategories || e.categories || []).find(c => c && c !== "talk") || (info.primaryBroadcast?.categories || []).find(c => c && c !== "talk") || "",
          thumbUrl,
          kindLabel: editLabel(e, isShortItem ? "YouTube 쇼츠" : "YouTube 편집본"),
          kindCls: "is-yt",
          playBtnCls: "is-yt-edit",
          playIcon: "youtube",
          tier: eTier.tier,
          tierLabel: eTier.label,
          duration: e.durationSeconds,
          viewCount: eViews,
          likeCount: eLikes,
          lokiUrl: resolveEditLokiUrl(e, info.primaryBroadcast),
          arcKey: (e.topicActivityIds && e.topicActivityIds[0]) || (info.primaryBroadcast?.eventIds?.[0]) || e.broadcastDate || e.publishedDate || e.videoId,
          rankScore: eWeight,
          time: D.day(e.broadcastDate || e.publishedDate || "") || 0,
          playUrl: e.playbackStatus !== "restricted" ? e.url : null,
          playLabel: e.playbackStatus !== "restricted" ? "재생 ↗" : "재생 제한됨",
          playable: e.playbackStatus !== "restricted",
          elioStory: eCopy ? (eCopy.elioStory || null) : null
        };
      });

      if (state.sort === "views") {
        broadcastVideos.sort((a, b) => (b.viewCount - a.viewCount) || (b.time - a.time));
        editVideos.sort((a, b) => (b.viewCount - a.viewCount) || (b.time - a.time));
      } else if (state.sort === "oldest") {
        broadcastVideos.sort((a, b) => (a.time - b.time) || (b.viewCount - a.viewCount));
        editVideos.sort((a, b) => (a.time - b.time) || (b.viewCount - a.viewCount));
      } else if (state.sort === "date") {
        broadcastVideos.sort((a, b) => (b.time - a.time) || (b.viewCount - a.viewCount));
        editVideos.sort((a, b) => (b.time - a.time) || (b.viewCount - a.viewCount));
      } else {
        broadcastVideos.sort((a, b) => (b.rankScore - a.rankScore) || (b.viewCount - a.viewCount) || (b.time - a.time));
        editVideos.sort((a, b) => (b.rankScore - a.rankScore) || (b.viewCount - a.viewCount) || (b.time - a.time));
      }

      const uniqueCards = (list, limit, diversifyArcs = false) => {
        const picked = [], seenIds = new Set(), seenUrls = new Set(), seenArcs = new Set();
        const tryAdd = (it, requireFreshArc) => {
          if (it.playUrl && seenUrls.has(it.playUrl)) return false;
          const uid = it.type === "edit_video" ? it.videoId : it.broadcastId;
          if (uid && seenIds.has(uid)) return false;
          if (requireFreshArc && it.arcKey && seenArcs.has(it.arcKey)) return false;
          if (it.playUrl) seenUrls.add(it.playUrl);
          if (uid) seenIds.add(uid);
          if (it.arcKey) seenArcs.add(it.arcKey);
          picked.push(it);
          return true;
        };
        if (diversifyArcs) {
          for (const it of list) {
            if (picked.length >= limit) break;
            tryAdd(it, true);
          }
        }
        for (const it of list) {
          if (picked.length >= limit) break;
          tryAdd(it, false);
        }
        return picked;
      };

      const activeVersion = state.videoKind === "youtube_short" ? "shorts" : (state.videoKind === "youtube_edit" ? "youtube" : (unifiedReplayOnly ? "replay" : "all"));
      quickKindMode = activeVersion;
      const hasShortsInShelf = collectedShorts().length > 0;
      for (const qk of document.querySelectorAll("#quick-kind-switch [data-quick-kind]")) {
        if (qk.dataset.quickKind === "shorts") qk.hidden = !hasShortsInShelf && !isShortsMode;
        qk.setAttribute("aria-pressed", String(qk.dataset.quickKind === activeVersion));
      }
      const onlyEdits = state.videoKind === "youtube_edit" || isShortsMode || activeVersion === "youtube" || activeVersion === "shorts";
      const onlyReplays = unifiedReplayOnly || Boolean(state.videoKind && state.videoKind !== "youtube_edit" && !isShortsMode) || activeVersion === "replay";
      const useDiversity = !state.event && state.sort === "recommended";
      const pickedReplays = onlyEdits ? [] : uniqueCards(broadcastVideos, onlyReplays ? 6 : 10, useDiversity);
      const pickedEdits = onlyReplays ? [] : uniqueCards(editVideos, onlyEdits ? 6 : 3, useDiversity);
      const isQuickReplayCarousel = !onlyReplays && pickedEdits.length > 0 && pickedReplays.length > 0;

      const quickBody = $("quick-videos-body");
      if (quickBody) quickBody.classList.toggle("is-single-kind", !(pickedReplays.length && pickedEdits.length));

      const qkTitle = $("quick-videos-title");
      if (qkTitle) {
        const caps = recCaps();
        if (library && caps.overall === "none") qkTitle.textContent = "최근 편집 영상 · 다시보기";
        else if (isEffectiveAll()) qkTitle.textContent = "기간 내 편집 영상 · 다시보기";
        else if (library && caps.overall === "content") qkTitle.textContent = "주요 회차 · 편집 영상 · 다시보기";
        else qkTitle.textContent = "인기 편집 영상 · 다시보기";
      }
      if ($("quick-videos-count")) {
        const bTotal = onlyEdits ? 0 : broadcastVideos.length, eTotal = unifiedReplayOnly ? 0 : activeQuickEdits.length;
        $("quick-videos-count").textContent = [eTotal ? `${isShortsMode ? "쇼츠" : "편집본"} ${eTotal}편` : "", bTotal ? `다시보기 ${bTotal}편` : ""].filter(Boolean).join(" · ") || "0편";
      }
      if ($("quick-edits-subcount")) $("quick-edits-subcount").textContent = `${editVideos.length}편 중 ${pickedEdits.length}편`;
      if ($("quick-replays-subcount")) $("quick-replays-subcount").textContent = `${broadcastVideos.length}편 중 ${pickedReplays.length}편`;
      if ($("quick-edits-expand-year")) {
        const showYearExpand = periodOutsideFilter > 0 && win.viewport.days < 360;
        $("quick-edits-expand-year").hidden = !showYearExpand;
        $("quick-edits-expand-year").textContent = `1년 전체 보기 (${allEdits.length}편)`;
      }

      const vodDivider = $("quick-vod-divider");
      if (!pickedEdits.length && !pickedReplays.length) {
        if (editsGroup) editsGroup.hidden = true;
        if (vodDivider) vodDivider.hidden = true;
        if (replaysGroup) replaysGroup.hidden = false;
        const recovery = V.emptyRecoveryOptions(data, model, allEdits, win, state, { unifiedReplayOnly });
        const conflictReasons = [
          state.event ? `‘${model.eventMap.get(state.event)?.title.split(" · ")[0] || state.event}’ 활동` : "",
          state.category ? `‘${V.categoryLabel(state.category)}’ 게임` : "",
          state.videoKind ? "영상 형태" : "",
          (state.search || "").trim() ? `‘${state.search.trim()}’ 검색어` : ""
        ].filter(Boolean);
        const emptyLi = el("li", "quick-empty");
        emptyLi.append(el("p", "", conflictReasons.length
          ? `${conflictReasons.join(" + ")} 조건에 맞는 영상이 없습니다.`
          : (periodOutsideFilter > 0 ? "이 기간에 연결된 영상이 없습니다." : "표시할 추천 영상이 없습니다.")));
        const actWrap = el("div", "quick-empty-recovery");
        const quickAllTotal = (onlyEdits ? 0 : win.candidates.length) + (onlyReplays ? 0 : scopedAll.length);
        if (!isEffectiveAll() && quickAllTotal > 0) {
          actWrap.append(button("recovery-btn", `기간 전체 영상 보기 (${quickAllTotal}편)`, () => {
            cancelGestures();
            state = { ...state, allRecords: true, explicitSelected: false };
            unifiedVisibleLimit = 64;
            update(true);
          }));
        }
        if (V.hasCustomReplayWeight(state) || V.hasCustomEditWeight(state)) {
          actWrap.append(button("recovery-btn is-secondary", "추천 기준 기본값(70) 복원", resetKeyWeights));
        }
        if (recovery.canExpandAnnual) {
          actWrap.append(button("recovery-btn", `1년 전체에서 보기 (${recovery.annualCount}편)`, () => {
            cancelGestures();
            state = { ...V.presetViewport(data, state, 12), monthScope: "", allRecords: false };
            update(true);
          }));
        }
        if (recovery.otherKind === "replay" || recovery.otherKind === "replay_annual") {
          actWrap.append(button("recovery-btn is-secondary", `다른 영상 형태 보기 (다시보기 ${recovery.otherKindCount}편)`, () => {
            cancelGestures();
            unifiedReplayOnly = false;
            state = { ...state, videoKind: "", allRecords: false };
            if (recovery.otherKind === "replay_annual") { state = V.presetViewport(data, state, 12); state.monthScope = ""; }
            update(true);
          }));
        } else if (recovery.otherKind === "youtube_edit") {
          actWrap.append(button("recovery-btn is-secondary", `다른 영상 형태 보기 (YouTube 편집본 ${recovery.otherKindCount}편)`, () => {
            cancelGestures();
            unifiedReplayOnly = false;
            state = { ...state, videoKind: "youtube_edit", allRecords: false };
            update(true);
          }));
        }
        if (actWrap.children.length) emptyLi.append(actWrap);
        box.append(emptyLi);
        return;
      }

      const appendQuickCard = (item, targetUl, idx = 0) => {
        const isSel = Boolean(
          (item.type === "edit_video" && state.focusedVideo && state.focusedVideo === item.videoId) ||
          (!state.focusedVideo && item.broadcastId && item.broadcastId === state.selected)
        );
        const li = el("li", "quick-card" + (idx === 0 ? " is-lead" : "") + (item.tier ? " is-tier-" + item.tier : "") + (isSel ? " is-selected" : ""));
        li.dataset.videoKindCard = item.type;
        const mediaWrap = (item.playUrl ? link(item.playUrl, "", "quick-card-media") : null) || el("div", "quick-card-media");
        if (item.type === "broadcast_video") {
          const ytQuickUrl = item.thumbUrl && !mediaContext.failedImageUrls.has(item.thumbUrl) ? item.thumbUrl : null;
          const quickFallbackOpts = {
            sizes: "(max-width: 720px) 180px, 280px",
            fallbackUrl: item.fallbackYtUrl || null,
            onExhausted: () => {
              mediaWrap.classList.add("is-empty-media");
              if (!mediaWrap.querySelector("span")) mediaWrap.prepend(el("span", "", "미리보기 없음"));
            }
          };
          const fallbackFrame = !ytQuickUrl ? imageFrame(item.thumb, "quick-card-img-frame", item.title, item.fallbackThumb, quickFallbackOpts) : null;
          if (ytQuickUrl) {
            const img = el("img");
            const compactUrl = V.compactThumbUrl(ytQuickUrl);
            img.alt = item.title; img.loading = "lazy"; img.decoding = "async"; img.width = 320; img.height = 180; img.referrerPolicy = "no-referrer";
            const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(ytQuickUrl) : "";
            queueThumbnail(img, compactUrl, ss, "(max-width: 720px) 160px, 240px");
            img.addEventListener("error", () => {
              mediaContext.failedImageUrls.add(ytQuickUrl);
              img.remove();
              const fb = imageFrame(item.thumb, "quick-card-img-frame", item.title, item.fallbackThumb, quickFallbackOpts);
              if (fb) {
                mediaWrap.prepend(fb);
              } else {
                mediaWrap.classList.add("is-empty-media");
                mediaWrap.append(el("span", "", "미리보기 없음"));
              }
            });
            mediaWrap.append(img);
          } else if (fallbackFrame) {
            mediaWrap.append(fallbackFrame);
          } else {
            mediaWrap.classList.add("is-empty-media");
            mediaWrap.append(el("span", "", "미리보기 없음"));
          }
        } else if (item.thumbUrl) {
          const img = el("img");
          const compactUrl = V.compactThumbUrl(item.thumbUrl);
          img.alt = item.title; img.loading = "lazy"; img.decoding = "async"; img.width = 320; img.height = 180; img.referrerPolicy = "no-referrer";
          const ss = V.youtubeThumbSrcset ? V.youtubeThumbSrcset(item.thumbUrl) : "";
          queueThumbnail(img, compactUrl, ss, "(max-width: 720px) 160px, 240px");
          img.addEventListener("error", () => { img.remove(); mediaWrap.classList.add("is-empty-media"); mediaWrap.append(el("span", "", "YouTube 썸네일 없음")); });
          mediaWrap.append(img);
        } else {
          mediaWrap.classList.add("is-empty-media");
          mediaWrap.append(el("span", "", item.kindLabel));
        }
        const platformBadge = el("span", "quick-card-platform " + (item.playIcon === "chzzk" ? "is-chzzk" : (item.kindCls === "is-yt-replay" ? "is-yt-replay" : "is-yt")));
        platformBadge.setAttribute("aria-hidden", "true");
        platformBadge.append(icon(item.playIcon, "platform-icon"));
        mediaWrap.append(platformBadge);
        if (item.tierLabel) {
          mediaWrap.append(el("span", "quick-tier-badge is-" + item.tier, item.tierLabel));
        }
        if (Number.isFinite(item.duration) && item.duration > 0) {
          mediaWrap.append(el("span", "quick-card-badge", compactSeconds(item.duration)));
        }
        const qPickMeta = item.type === "edit_video"
          ? makePickMeta(`yt:${item.videoId || item.playUrl}`, "edit", item.title, item.broadcastId || "", item.videoId || "")
          : makePickMeta(item.broadcastId, "broadcast", item.title, item.broadcastId, "");
        mediaWrap.append(createPickToggleBtn(qPickMeta, "qd-pick-btn"));
        if (mediaWrap.tagName === "A") {
          mediaWrap.setAttribute("aria-label", `${item.title} · ${item.kindLabel} 재생 (새 탭)`);
        }
        li.append(mediaWrap);

        const body = el("div", "quick-card-body");
        if (item.meta) body.append(el("span", "quick-card-meta", item.meta));
        const qChips = buildMetricChips({
          views: item.viewCount,
          viewsTitle: item.viewsTitle || "",
          peak: item.peakCount || 0,
          likes: item.type === "edit_video" ? (item.likeCount || 0) : 0,
          editsCount: item.type === "broadcast_video" ? (item.editsCount || 0) : 0,
          hasLoki: false
        });
        if (qChips.length) {
          const chipRow = el("div", "meta-chip-row");
          for (const chip of qChips) chipRow.append(chip);
          body.append(chipRow);
        }
        const titleEl = el("h3", "quick-card-title", item.title);
        titleEl.title = item.rawTitle || item.title;
        body.append(titleEl);
        if (item.why && item.why !== item.title) body.append(el("p", "quick-card-why", item.why));

        const act = el("div", "quick-card-actions");
        if (item.playUrl) {
          const playBtn = link(item.playUrl, item.playLabel, "qd-play-btn " + item.playBtnCls);
          if (playBtn) {
            playBtn.setAttribute("aria-label", `${item.title} · ${item.kindLabel} (새 탭)`);
            playBtn.prepend(icon(item.playIcon, "platform-icon tiny"));
            act.append(playBtn);
          }
        } else {
          act.append(el("span", "qd-play-btn is-disabled", item.playLabel));
        }
        if (item.elioStory && D.externalUrl(item.elioStory.primaryUrl)) {
          const stBtn = link(item.elioStory.primaryUrl, "스토리 ↗", "qd-elio-btn");
          if (stBtn) {
            stBtn.setAttribute("aria-label", `${item.elioStory.primaryLabel} (새 탭)`);
            stBtn.title = item.elioStory.primaryLabel;
            stBtn.prepend(icon("story", "tiny"));
            act.append(stBtn);
          }
        }
        if (item.lokiUrl) {
          const lokiBtn = link(item.lokiUrl, "AI 요약 ↗", "qd-elio-btn is-loki-btn");
          if (lokiBtn) {
            lokiBtn.setAttribute("aria-label", `${item.title} AI 요약 (새 탭)`);
            lokiBtn.prepend(icon("list", "tiny"));
            act.append(lokiBtn);
          }
        }
        if (item.broadcastId && model.broadcastMap.has(item.broadcastId)) {
          const selBtn = button("qd-select-btn", "상세", () => selectBroadcast(item.broadcastId, selBtn, item.sceneId, item.videoId || "", false, item.videoId || "", { sourceZone: "quick", explicitScene: false }));
          selBtn.dataset.returnKey = `qd-${item.key}`;
          selBtn.dataset.sourceZone = "quick";
          act.append(selBtn);
        } else if (item.type === "edit_video" && item.rawEdit) {
          const selBtn = button("qd-select-btn", "상세", () => selectStandaloneEdit(item.rawEdit, selBtn, false, { sourceZone: "quick" }));
          selBtn.dataset.returnKey = `qd-${item.key}`;
          selBtn.dataset.sourceZone = "quick";
          act.append(selBtn);
        }
        body.append(act);
        li.append(body);
        targetUl.append(li);
      };

      if (editsGroup && editsBox) {
        editsGroup.hidden = !pickedEdits.length;
        pickedEdits.forEach((it, idx) => appendQuickCard(it, editsBox, idx));
      }
      if (vodDivider) {
        vodDivider.hidden = !(pickedEdits.length && pickedReplays.length);
      }
      if (replaysGroup) {
        replaysGroup.hidden = !pickedReplays.length;
        if (isQuickReplayCarousel) replaysGroup.dataset.layout = "carousel";
        else delete replaysGroup.dataset.layout;
      }
      pickedReplays.forEach((it, idx) => appendQuickCard(it, box, idx));
      if (isQuickReplayCarousel) {
        wireHorizontalCarousel(box, $("quick-replays-prev"), $("quick-replays-next"), $("quick-replays-nav"));
      } else if ($("quick-replays-nav")) {
        $("quick-replays-nav").hidden = true;
      }
    }
    let viewportSettleTimer = 0, lastRenderedSelectionKey = "";
    function settleViewportUpdate() {
      clearTimeout(viewportSettleTimer);
      viewportSettleTimer = 0;
      renderQuickDiscovery();
      renderList();
      markSelection(false);
      syncDaylineLink();
      save("replace");
    }
    function update(push=false, opts={}) {
      // Read before changing the filters, shelf or map to avoid forcing a layout mid-render.
      mapWidth=Math.max(1,scroller.clientWidth||600);
      if((state.search||"").trim())ensureViewerSearchText();
      if (recordsOnly) state.allRecords = true;
      const derived=V.derive(data,model,state);state=derived.state;win=derived.win;rows=derived.rows;
      $("period-label").textContent=dateLong(win.period.start)+" – "+dateLong(win.period.end)+" · KST";
      $("range-readout").textContent=dateLong(win.period.start)+" – "+dateLong(win.period.end)+" · KST";
      const preset=V.currentPreset(data,state);
      if($("map-zoom-label")){$("map-zoom-label").hidden=!!preset;$("map-zoom-label").textContent=preset?"":"약 "+Math.round(win.viewport.days)+"일";}
      for(const input of document.querySelectorAll('input[name="months"]'))input.checked=Number(input.value)===preset;
      $("group-panel").hidden=true;
      if(opts.viewportOnly){
        renderMap();
        const selKey=focusedStandaloneEdit?`|${focusedStandaloneEdit.videoId||""}`:`${state.selected}|${state.scene}|${state.focusedVideo}|`;
        if(selKey!==lastRenderedSelectionKey)renderSelection();
        return;
      }
      clearTimeout(viewportSettleTimer);
      viewportSettleTimer=0;
      // Start the real, filtered map thumbnail before computing recommendations and rows.
      renderMap();
      renderFilters();renderRelaxNotice();renderActivityContext();renderQuickDiscovery();
      renderList();renderSelection();renderAtlasSpotlight();renderRecapStageBanner(win);renderRecapMonthChapter(win);renderRecapPicksTray();syncDaylineLink();save(push?"push":"replace");
      lastRenderedSelectionKey=focusedStandaloneEdit?`|${focusedStandaloneEdit.videoId||""}`:`${state.selected}|${state.scene}|${state.focusedVideo}|`;
    }
    $("quick-edits-expand-year")?.addEventListener("click",()=>{cancelGestures();state=V.presetViewport(data,state,12);update(true);});
    (() => {
      const toggleBtn=$("quick-videos-toggle"), bodyBox=$("quick-videos-body"), shelf=$("quick-videos");
      if(!toggleBtn||!bodyBox||!shelf)return;
      const syncQuickCollapse=collapsed=>{
        bodyBox.hidden=collapsed;
        shelf.classList.toggle("is-collapsed",collapsed);
        toggleBtn.setAttribute("aria-expanded",String(!collapsed));
        toggleBtn.textContent=collapsed?"펼치기 ▾":"접기 ▴";
      };
      let initCollapsed=false;
      try{initCollapsed=sessionStorage.getItem("dayline-quick-collapsed")==="1";}catch{}
      syncQuickCollapse(initCollapsed);
      toggleBtn.addEventListener("click",()=>{
        const next=!bodyBox.hidden;
        syncQuickCollapse(next);
        try{sessionStorage.setItem("dayline-quick-collapsed",next?"1":"0");}catch{}
      });
    })();
    $("topic-toggle").addEventListener("click", event => {
      const trigger = event.currentTarget;
      trigger.setAttribute("aria-expanded", String(trigger.getAttribute("aria-expanded") !== "true"));
    });
    $("unified-total-count").addEventListener("click", () => {
      const heading = $("list-title");
      heading.focus({preventScroll:true});
      heading.scrollIntoView({block:"start"});
    });
    $("selected-image").addEventListener("error",()=>{
      const imgEl=$("selected-image");
      const path=imgEl.getAttribute("src");
      if(path)mediaContext.failedImageUrls.add(path);
      const fbUrl=imgEl.dataset.fallbackSrc||"";
      if(fbUrl&&fbUrl!==path&&!mediaContext.failedImageUrls.has(fbUrl)){
        imgEl.dataset.fallbackSrc="";
        crop($("selection-media"),null);
        $("selected-image-link")?.classList.remove("has-crop");
        imgEl.removeAttribute("srcset");
        imgEl.src=fbUrl;
        return;
      }
      if($("selection-media"))$("selection-media").hidden=true;
      if($("image-missing"))$("image-missing").hidden=false;
    });
    for(const btn of document.querySelectorAll("#map-key-switch [data-map-key-kind]")){
      btn.addEventListener("click",()=>{
        const kind=btn.dataset.mapKeyKind;
        if(!["all","replay","youtube","shorts"].includes(kind))return;
        cancelGestures();
        applyVideoVersionMode(kind);
      });
    }
    for(const btn of document.querySelectorAll("#quick-kind-switch [data-quick-kind]")){
      btn.addEventListener("click",()=>{
        const kind=btn.dataset.quickKind;
        if(!["all","youtube","replay","shorts"].includes(kind))return;
        cancelGestures();
        applyVideoVersionMode(kind);
      });
    }
    for(const chip of document.querySelectorAll("#unified-kind-chips [data-u-kind]")){
      chip.addEventListener("click",()=>{
        cancelGestures();
        const k=chip.dataset.uKind||"";
        applyVideoVersionMode(k==="youtube_short"?"shorts":(k==="youtube_edit"?"youtube":(k==="replay"?"replay":"all")));
      });
    }
    const scrollToListSection=(targetId,fallbackMode)=>{
      const elSec=$(targetId);
      if(elSec&&!elSec.hidden){
        const behavior=window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches?"auto":"smooth";
        elSec.scrollIntoView({behavior,block:"start"});
        elSec.querySelector(".broadcast-group-heading")?.focus({preventScroll:true});
        return;
      }
      cancelGestures();
      applyVideoVersionMode(fallbackMode);
      requestAnimationFrame(()=>{
        const nextEl=$(targetId);
        if(nextEl&&!nextEl.hidden){
          nextEl.scrollIntoView({behavior:"auto",block:"start"});
          nextEl.querySelector(".broadcast-group-heading")?.focus({preventScroll:true});
        }
      });
    };
    $("jump-edits-btn")?.addEventListener("click",()=>scrollToListSection("list-section-edits","all"));
    $("jump-replays-btn")?.addEventListener("click",()=>scrollToListSection("list-section-replays","all"));
    $("unified-load-more")?.addEventListener("click",()=>{
      unifiedVisibleLimit+=64;
      renderList();
    });
    for(const btn of document.querySelectorAll("#period-scope-switch [data-scope-mode]")){
      btn.addEventListener("click",()=>{
        if(btn.disabled || btn.getAttribute("aria-disabled")==="true")return;
        const mode=btn.dataset.scopeMode;
        if(mode!=="all"&&mode!=="recommended")return;
        cancelGestures();
        state={...state,allRecords:mode==="all",explicitSelected:false};
        unifiedVisibleLimit=64;
        update(true);
      });
    }
    $("replay-weight-input")?.addEventListener("input", e => applyReplayWeight(e.target.value));
    $("replay-weight-input")?.addEventListener("change", () => save("push"));
    $("youtube-weight-input")?.addEventListener("input", e => applyYoutubeWeight(e.target.value));
    $("youtube-weight-input")?.addEventListener("change", () => save("push"));
    $("weight-reset-btn")?.addEventListener("click", resetKeyWeights);
    $("return-to-map-point")?.addEventListener("click",()=>backToMap());
    $("back-to-browse")?.addEventListener("click",()=>closeDetailSheet(true));
    $("selection-sheet-close")?.addEventListener("click",()=>closeDetailSheet(true));
    $("selection-backdrop")?.addEventListener("click",()=>closeDetailSheet(true));
    document.addEventListener("keydown",e=>{if(e.key==="Escape"&&panel.classList.contains("is-sheet-open")){e.preventDefault();closeDetailSheet(true);}});
    $("chrono-merge-btn")?.addEventListener("click",()=>{cancelGestures();chronoMerged=!chronoMerged;state={...state,merged:chronoMerged};save("push");renderList();renderFilters();});
    const syncPresenterMode = on => {
      presenterMode = Boolean(on);
      document.body.classList.toggle("is-presenter-mode", presenterMode);
      const pBtn = $("presenter-mode-btn");
      if (pBtn) pBtn.setAttribute("aria-pressed", String(presenterMode));
      if (presenterMode) recapSummaryOpen = true;
      if (win) renderRecapStageBanner(win);
    };
    $("recap-summary-toggle")?.addEventListener("click", () => { recapSummaryOpen = !recapSummaryOpen; renderRecapStageBanner(win); });
    $("presenter-mode-btn")?.addEventListener("click", () => syncPresenterMode(!presenterMode));
    if (presenterMode) syncPresenterMode(true);
    document.addEventListener("keydown", e => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t instanceof Element && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
      if (e.key === "Escape" && presenterMode && !panel.classList.contains("is-sheet-open") && !document.querySelector("dialog[open], .group-panel:not([hidden]), .filter-combo-popover:not([hidden])")) {
        e.preventDefault();
        syncPresenterMode(false);
        return;
      }
      if (e.key === "[") { e.preventDefault(); stepRecapMonth(-1); return; }
      if (e.key === "]") { e.preventDefault(); stepRecapMonth(1); return; }
      if (e.key === "r" || e.key === "R") { if (presenterMode) { e.preventDefault(); triggerRandomMemory(); } return; }
      if (e.key === "p" || e.key === "P") {
        if (presenterMode && (state.selected || focusedStandaloneEdit)) {
          e.preventDefault();
          if (focusedStandaloneEdit) toggleRecapPick(makePickMeta(`yt:${focusedStandaloneEdit.videoId || focusedStandaloneEdit.url}`, "edit", stripChannelPrefix(focusedStandaloneEdit.title), "", focusedStandaloneEdit.videoId || ""));
          else if (model.broadcastMap.has(state.selected)) toggleRecapPick(makePickMeta(state.selected, "broadcast", stripChannelPrefix(viewerCopy(model.broadcastMap.get(state.selected)).title), state.selected, ""));
        }
        return;
      }
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && presenterMode && !(t instanceof Element && t.closest("#map-scroller,#map-heatmap"))) {
        if (stepSelectionBy(e.key === "ArrowRight" ? 1 : -1, $("atlas-spotlight"), true)) e.preventDefault();
      }
    });
    for(const input of document.querySelectorAll('input[name="months"]')){
      input.addEventListener("change",()=>{cancelGestures();state=V.presetViewport(data,state,Number(input.value));update(true);});
      input.addEventListener("click",()=>{if(state.monthScope){cancelGestures();state=V.presetViewport(data,state,Number(input.value));update(true);}});
    }
    for(const b of document.querySelectorAll("[data-sort]"))b.addEventListener("click",()=>{cancelGestures();state.sort=b.dataset.sort;update(true);});
    const searchInput = $("search");
    let searchFrame = 0;
    let composingSearch = false;
    function applySearchInput() {
      cancelAnimationFrame(searchFrame);
      searchFrame = 0;
      if (composingSearch || state.search === searchInput.value) return;
      cancelGestures();
      state.search = searchInput.value;
      state.explicitSelected = false;
      state.focusedVideo = "";
      focusedStandaloneEdit = null;
      update(!searchHistoryOpen);
      searchHistoryOpen = true;
      announce(rows.length + "편");
    }
    function scheduleSearch() {
      if (!searchFrame) searchFrame = requestAnimationFrame(applySearchInput);
    }
    searchInput.addEventListener("compositionstart", () => { composingSearch = true; });
    searchInput.addEventListener("compositionend", () => {
      composingSearch = false;
      scheduleSearch();
    });
    searchInput.addEventListener("input", event => {
      if (!composingSearch && !event.isComposing) scheduleSearch();
    });
    searchInput.addEventListener("blur", () => {
      applySearchInput();
      searchHistoryOpen = false;
    });
    $("scene-filter").addEventListener("click",()=>{cancelGestures();state.sceneOnly=!state.sceneOnly;state.explicitSelected=false;state.focusedVideo="";focusedStandaloneEdit=null;update(true);});
    $("close-group").addEventListener("click",()=>closeGroup());$("group-panel").addEventListener("keydown",e=>{if(e.key==="Escape"){e.stopPropagation();closeGroup();}});
    panel.addEventListener("keydown",e=>{if(e.key==="Escape"){if(panel.classList.contains("is-sheet-open")){e.stopPropagation();closeDetailSheet(true);}else backToMap();}});
    $("selection-evidence").addEventListener("click",showEvidence);$("image-info").addEventListener("click",showImageEvidence);
    $("about-button")?.addEventListener("click",about);$("heatmap-info").addEventListener("click",graphAbout);$("date-button").addEventListener("click",dateSettings);
    if (canToggleViewerPreview) {
      const actions = document.querySelector('.header-actions');
      if (actions && !document.getElementById('period-viewer-toggle')) {
        const toggleUrl = new URL(location.href);
        const toggleLink = el('a', 'header-nav-link', isViewerPreviewQuery ? '편집 화면으로' : '시청자 화면');
        toggleLink.id = 'period-viewer-toggle';
        if (isViewerPreviewQuery) toggleUrl.searchParams.delete('viewer');
        else toggleUrl.searchParams.set('viewer', '1');
        toggleLink.href = toggleUrl.pathname + toggleUrl.search + toggleUrl.hash;
        actions.prepend(toggleLink);
      }
      if (isLoopbackStudio && actions && !document.getElementById('period-studio-link')) {
        const a = el('a', 'header-nav-link', 'Studio 편집');
        a.id = 'period-studio-link';
        a.href = '../studio/';
        actions.prepend(a);
      }
      if (isViewerPreviewQuery) {
        for (const id of ['calendar-nav-link']) {
          const navA = document.getElementById(id);
          if (navA?.getAttribute('href')) {
            const nu = new URL(navA.getAttribute('href'), location.href);
            nu.searchParams.set('viewer', '1');
            navA.setAttribute('href', nu.pathname + nu.search + nu.hash);
          }
        }
        const brandA = document.querySelector('a.brand');
        if (brandA?.getAttribute('href')) {
          const bu = new URL(brandA.getAttribute('href'), location.href);
          bu.searchParams.set('viewer', '1');
          brandA.setAttribute('href', bu.pathname + bu.search + bu.hash);
        }
      }
    }
    $("response-peak").addEventListener("click",()=>{if(response?.peakDay){setHeatFocus(response.peakDay.date,true);showDay(response.peakDay,heatButtons.get(response.peakDay.date));}});
    for(const [id,delta]of [["previous-broadcast",-1],["next-broadcast",1]])$(id).addEventListener("click",()=>stepSelectionBy(delta,$(id),false));
    $("map-heatmap")?.addEventListener("click",e=>{
      const c=e.target instanceof Element?e.target.closest(".heat-cell"):null;
      const day=c?currentDayMap.get(c.dataset.heatmapDate):null;
      if(!day)return;
      setHeatFocus(day.date);showDay(day,c);
    });
    $("map-heatmap")?.addEventListener("pointerover",e=>{
      const c=e.target instanceof Element?e.target.closest(".heat-cell"):null;
      if(c)responseReadout(currentDayMap.get(c.dataset.heatmapDate));
    });
    $("map-heatmap")?.addEventListener("focusin",e=>{
      const c=e.target instanceof Element?e.target.closest(".heat-cell"):null;
      if(c)responseReadout(currentDayMap.get(c.dataset.heatmapDate));
    });
    $("map-heatmap")?.addEventListener("keydown",e=>{
      const c=e.target instanceof Element?e.target.closest(".heat-cell"):null;
      if(!c)return;
      let t=D.day(c.dataset.heatmapDate);
      if(!Number.isFinite(t))return;
      if(e.key==="ArrowRight")t+=D.DAY;
      else if(e.key==="ArrowLeft")t-=D.DAY;
      else if(e.key==="Home")t=win.period.start;
      else if(e.key==="End")t=win.period.end;
      else return;
      e.preventDefault();e.stopPropagation();
      setHeatFocus(D.iso(Math.max(win.period.start,Math.min(win.period.end,t))),true);
    });
    function cancelGestures(){if(zoomFrame)cancelAnimationFrame(zoomFrame);zoomFrame=0;queuedZoom=null;clearTimeout(gestureTimer);clearTimeout(viewportSettleTimer);viewportSettleTimer=0;gestureOpen=false;drag=null;for(const id of pointers.keys())if(scroller.hasPointerCapture?.(id))scroller.releasePointerCapture(id);pointers.clear();scroller.classList.remove("is-dragging");if(overviewDrag&&$("overview-track").hasPointerCapture?.(overviewDrag.pointerId))$("overview-track").releasePointerCapture(overviewDrag.pointerId);overviewDrag=null;}
    function applyViewport(next,gesture=false){if(Math.abs(next.viewStart-state.viewStart)<.5&&Math.abs(next.viewEnd-state.viewEnd)<.5)return;if(gesture&&!gestureOpen){save("push");gestureOpen=true;}state=next;update(!gesture,{viewportOnly:gesture});if(gesture){clearTimeout(viewportSettleTimer);viewportSettleTimer=setTimeout(settleViewportUpdate,120);clearTimeout(gestureTimer);gestureTimer=setTimeout(()=>{if(!drag&&!overviewDrag)gestureOpen=false;},220);}}
    function queueViewport(next){queuedZoom=next;if(zoomFrame)return;zoomFrame=requestAnimationFrame(()=>{const pending=queuedZoom;queuedZoom=null;zoomFrame=0;if(pending)applyViewport(pending,true);});}
    function flushViewport(){if(zoomFrame)cancelAnimationFrame(zoomFrame);zoomFrame=0;const pending=queuedZoom;queuedZoom=null;if(pending)applyViewport(pending,true);}
    for(const [id,factor]of [["zoom-out",1.5],["zoom-in",1/1.5]])$(id).addEventListener("click",()=>{cancelGestures();applyViewport(V.zoomViewport(data,state,factor,.5));});
    $("show-selected-date").addEventListener("click",()=>{cancelGestures();const b=model.broadcastMap.get(state.selected);if(!b)return;const span=state.viewEnd-state.viewStart,center=b.time+D.DAY/2,v=V.clampViewport(win.domain,center-span/2,center+span/2);applyViewport({...state,viewStart:v.start,viewEnd:v.endExclusive});scroller.focus({preventScroll:true});});
    const heldMods={ctrl:false,alt:false,meta:false};
    const syncMods=ev=>{heldMods.ctrl=Boolean(ev.ctrlKey);heldMods.alt=Boolean(ev.altKey);heldMods.meta=Boolean(ev.metaKey);};
    window.addEventListener("keydown",syncMods,{capture:true});
    window.addEventListener("keyup",syncMods,{capture:true});
    window.addEventListener("blur",()=>{heldMods.ctrl=false;heldMods.alt=false;heldMods.meta=false;});
    const zoomSurface=$("period-map")?.querySelector(".atlas-surface")||scroller;
    zoomSurface.addEventListener("wheel",e=>{if(!(e.ctrlKey||e.altKey||e.metaKey||heldMods.ctrl||heldMods.alt||heldMods.meta)||!e.deltaY)return;e.preventDefault();const rect=scroller.getBoundingClientRect(),ratio=Math.max(0,Math.min(1,(e.clientX-rect.left)/Math.max(1,rect.width))),unit=e.deltaMode===1?16:e.deltaMode===2?rect.height:1;queueViewport(V.zoomViewport(data,queuedZoom||state,Math.exp(Math.max(-1000,Math.min(1000,e.deltaY*unit))*.0025),ratio));},{passive:false});
    scroller.addEventListener("keydown",e=>{if(e.target!==scroller||e.metaKey)return;const span=state.viewEnd-state.viewStart;if(["+","=","-","0","ArrowLeft","ArrowRight","Home","End"].includes(e.key)){e.preventDefault();cancelGestures();}if(["+","=","-"].includes(e.key))applyViewport(V.zoomViewport(data,state,e.key==="-"?1.5:1/1.5,.5));else if(e.key==="0")applyViewport(V.presetViewport(data,state,12));else if(e.key==="ArrowLeft"||e.key==="ArrowRight")applyViewport(V.panViewport(data,state,span*(e.key==="ArrowLeft"?-.2:.2)));else if(e.key==="Home")applyViewport(V.panViewport(data,state,win.domain.start-state.viewStart));else if(e.key==="End")applyViewport(V.panViewport(data,state,win.domain.endExclusive-state.viewEnd));});
    const pair=()=>[...pointers.values()].slice(0,2);
    scroller.addEventListener("pointerdown",e=>{if(e.pointerType==="mouse"&&e.button!==0||e.target.closest("input,select,textarea,a"))return;flushViewport();pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});if(pointers.size===1)drag={kind:"pan",x:e.clientX,y:e.clientY,state:{...state},moved:false};else if(pointers.size===2){const[a,b]=pair();drag={kind:"pinch",x:(a.x+b.x)/2,distance:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y)),state:{...state},moved:false};for(const id of pointers.keys())scroller.setPointerCapture?.(id);}});
    scroller.addEventListener("pointermove",e=>{if(!pointers.has(e.pointerId)||!drag)return;pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});const rect=scroller.getBoundingClientRect(),width=Math.max(1,rect.width);if(drag.kind==="pinch"&&pointers.size>=2){const[a,b]=pair(),center=(a.x+b.x)/2,distance=Math.max(1,Math.hypot(a.x-b.x,a.y-b.y)),ratio=Math.max(0,Math.min(1,(drag.x-rect.left)/width));let next=V.zoomViewport(data,drag.state,drag.distance/distance,ratio);next=V.panViewport(data,next,(drag.x-center)/width*(next.viewEnd-next.viewStart));drag.moved=true;e.preventDefault();queueViewport(next);}else{const dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(!drag.moved&&(Math.abs(dx)<6||Math.abs(dx)<Math.abs(dy)))return;drag.moved=true;e.preventDefault();scroller.setPointerCapture?.(e.pointerId);scroller.classList.add("is-dragging");queueViewport(V.panViewport(data,drag.state,-dx/width*(drag.state.viewEnd-drag.state.viewStart)));}},{passive:false});
    function endPointer(e){if(!pointers.has(e.pointerId))return;const moved=drag?.moved;flushViewport();pointers.delete(e.pointerId);if(scroller.hasPointerCapture?.(e.pointerId))scroller.releasePointerCapture(e.pointerId);if(moved)suppressClickUntil=performance.now()+350;if(pointers.size===1){const a=pair()[0];drag={kind:"pan",x:a.x,y:a.y,state:{...state},moved:false};}else if(!pointers.size){drag=null;gestureOpen=false;scroller.classList.remove("is-dragging");}}
    scroller.addEventListener("pointerup",endPointer);scroller.addEventListener("pointercancel",endPointer);scroller.addEventListener("click",e=>{if(performance.now()<suppressClickUntil){e.preventDefault();e.stopImmediatePropagation();}},true);
    const overview=$("overview-track");
    function overviewMove(x,base,offset=0){const rect=overview.getBoundingClientRect(),ratio=Math.max(0,Math.min(1,(x-rect.left)/Math.max(1,rect.width))),center=win.domain.start+ratio*(win.domain.endExclusive-win.domain.start);return V.panViewport(data,base,center-offset-(base.viewStart+base.viewEnd)/2);}
    overview.addEventListener("pointerdown",e=>{if(e.button!==0)return;cancelGestures();const rect=overview.getBoundingClientRect(),position=win.domain.start+(e.clientX-rect.left)/Math.max(1,rect.width)*(win.domain.endExclusive-win.domain.start),inside=position>=state.viewStart&&position<=state.viewEnd;overviewDrag={state:{...state},pointerId:e.pointerId,offset:inside?position-(state.viewStart+state.viewEnd)/2:0};overview.setPointerCapture(e.pointerId);applyViewport(overviewMove(e.clientX,overviewDrag.state,overviewDrag.offset),true);e.preventDefault();});
    overview.addEventListener("pointermove",e=>{if(overviewDrag){e.preventDefault();queueViewport(overviewMove(e.clientX,overviewDrag.state,overviewDrag.offset));}});
    const endOverview=e=>{if(!overviewDrag)return;flushViewport();overviewDrag=null;gestureOpen=false;if(overview.hasPointerCapture?.(e.pointerId))overview.releasePointerCapture(e.pointerId);};overview.addEventListener("pointerup",endOverview);overview.addEventListener("pointercancel",endOverview);
    overview.addEventListener("keydown",e=>{if(!["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;e.preventDefault();cancelGestures();applyViewport(V.panViewport(data,state,e.key==="Home"?win.domain.start-state.viewStart:e.key==="End"?win.domain.endExclusive-state.viewEnd:(state.viewEnd-state.viewStart)*(e.key==="ArrowLeft"?-.2:.2)));});
    const syncThemeAria = t => {
      $("theme-button").setAttribute("aria-label", t === "light" ? "다크 모드로 전환" : "라이트 모드로 전환");
      $("theme-button").title = t === "light" ? "다크 모드로 전환" : "라이트 모드로 전환";
    };
    const initialTheme = window.DAYLINE_THEME ? window.DAYLINE_THEME.get() : (document.documentElement.dataset.theme === "light" ? "light" : "dark");
    syncThemeAria(initialTheme);
    $("theme-button").addEventListener("click", () => {
      const next = window.DAYLINE_THEME ? window.DAYLINE_THEME.toggle() : (document.documentElement.dataset.theme === "light" ? "dark" : "light");
      if (!window.DAYLINE_THEME) {
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem(globalThis.DAYLINE_CHANNEL_PACK?.streamer?.themeStorageKey || "cva-dayline-theme", next); } catch {}
      }
      syncThemeAria(next);
    });
    const isNestedPeriodPage = /\/period\/(?:index\.html)?$/.test(location.pathname);
    const daylineUrl = isNestedPeriodPage
      ? new URL("../", location.href).href : D.externalUrl(data.daylineUrl);
    const timelineBaseUrl = isNestedPeriodPage
      ? new URL("../timeline/", location.href).href : (daylineUrl ? new URL("timeline/", daylineUrl).href : "");
    function syncDaylineLink() {
      const a=$("dayline-link");
      if(a&&daylineUrl&&win){
        const u=new URL(daylineUrl);
        const hasSearchOrFilter=Boolean(state.search||state.category||state.event||state.monthScope||state.selected||state.allRecords||state.videoKind||unifiedReplayOnly||state.playableOnly||state.sceneOnly||V.hasCustomReplayWeight(state)||V.hasCustomEditWeight(state));
        if(hasSearchOrFilter){
          u.searchParams.set("view","search");
          if(win.period?.startDate&&win.period?.endDate){
            u.searchParams.set("from",win.period.startDate);
            u.searchParams.set("to",win.period.endDate);
          }
          if(state.search)u.searchParams.set("q",state.search);
          if(state.category)u.searchParams.set("category",state.category);
          if(state.event&&!model.eventMap.get(state.event)?.isDerivedCollab)u.searchParams.set("activity",state.event);
          if(state.videoKind)u.searchParams.set("videoKind",state.videoKind);
          if(state.archiveKind&&state.archiveKind!=="all")u.searchParams.set("kind",state.archiveKind);
          if(state.playableOnly)u.searchParams.set("playableOnly","1");
          if(state.sceneOnly)u.searchParams.set("hasScenes","1");
          if(state.selected)u.searchParams.set("broadcast",state.selected);
          if(state.focusedVideo)u.searchParams.set("video",state.focusedVideo);
          if(V.hasCustomReplayWeight(state))u.searchParams.set("rw",String(state.replayWeight));
          if(V.hasCustomEditWeight(state))u.searchParams.set("yw",String(state.youtubeWeight));
          if(state.sort==="date")u.searchParams.set("sort","oldest");
        }
        if(state.monthScope)u.searchParams.set("month",state.monthScope);
        if(isViewerPreviewQuery)u.searchParams.set("viewer","1");
        workspaceRange?.search(u.searchParams);
        a.href=u.href;
      }
      if(timelineBaseUrl){
        const tu=new URL(timelineBaseUrl);
        const isDefaultAnnualViewport=Boolean(model?.domain&&Math.abs((state.viewStart??0)-model.domain.start)<D.DAY&&Math.abs((state.viewEnd??0)-model.domain.endExclusive)<D.DAY&&!state.monthScope);
        const hasTimelineScope=Boolean(!isDefaultAnnualViewport||state.explicitSelected||state.focusedVideo||state.search||state.category||state.event||state.monthScope||state.videoKind||unifiedReplayOnly||state.playableOnly||state.sceneOnly);
        if(hasTimelineScope){
          const tlState={...state,selected:state.explicitSelected?state.selected:"",scene:state.explicitSelected?state.scene:""};
          tu.search=V.queryFromState(tlState).toString();
        }else{
          tu.search="";
        }
        if(isViewerPreviewQuery)tu.searchParams.set("viewer","1");
        workspaceRange?.preserve(tu.searchParams);
        for(const tid of ["timeline-link","map-timeline-link"]){
          const tl=$(tid);
          if(tl)tl.href=tu.href;
        }
      }
    }
    if(daylineUrl){
      const a=$("dayline-link");a.href=daylineUrl;a.hidden=false;
      for(const ev of ["focus","pointerdown","contextmenu","click"])a.addEventListener(ev,syncDaylineLink);
    }
    for(const tid of ["timeline-link","map-timeline-link"]){
      const tl=$(tid);
      if(tl)for(const ev of ["focus","pointerdown","contextmenu","click"])tl.addEventListener(ev,syncDaylineLink);
    }
    if(ds&&data.corpusRevision){
      const showUpdate = () => { $("revision-banner").hidden = false; };
      ds.watchCorpusRevision?.(data.corpusRevision, showUpdate);
      if(state.sourceRev){
        const hadStaleRev=state.sourceRev!==data.corpusRevision;
        state={...state,sourceRev:""};
        save("replace");
        if(hadStaleRev && document.visibilityState === "visible"){
          ds.checkCorpusRevision().then(next => {
            if(next && next!==data.corpusRevision) showUpdate();
          }).catch(()=>{});
        }
      }
      $("reload-revision")?.addEventListener("click",()=>{
        const u=new URL(location.href);
        if(u.searchParams.has("rev")){
          u.searchParams.delete("rev");
          location.replace(u.href);
        }else{
          location.reload();
        }
      });
    }
    window.addEventListener("popstate",()=>{
      cancelGestures();overviewDrag=null;
      const active=focusKey(document.activeElement);
      const wasScene=!!active?.control.dataset.scene;
      focusedStandaloneEdit=null;
      cancelAnimationFrame(searchFrame);
      searchFrame = 0;
      searchHistoryOpen=false;state=V.stateFromQuery(data,location.search,{library});chronoMerged=Boolean(state.merged);unifiedReplayOnly=Boolean(state.replayOnly);mapKeyKind=state.videoKind==="youtube_edit"?"youtube":(state.videoKind==="youtube_short"?"shorts":(unifiedReplayOnly?"replay":"all"));quickKindMode=mapKeyKind;update();
      const currentScene=wasScene&&$("scene-list").querySelector('[aria-pressed="true"]');
      const target=currentScene||focusTarget(active)||(wasScene?$("selected-title"):null);
      target?.focus({preventScroll:true});
    });
    window.addEventListener("resize",()=>{clearTimeout(resizeHandle);resizeHandle=setTimeout(()=>{mapWidth=Math.max(1,scroller.clientWidth||600);renderMap();},100);});
    // Imports can consist entirely of verified broadcast dates without any video.
    const recordsOnly = library
      && model.catalog.length > 0 && model.catalog.every(V.isLinklessRecordOnly)
      && !collectedEdits().length && !collectedShorts().length && !replayUploads.length;
    if (library) {
      const heading = document.querySelector("#key-weight-controls .weight-group-heading");
      if (heading) heading.textContent = "추천 필터";
    }
    if (recordsOnly) {
      for (const id of ["quick-discovery","map-key-switch","key-weight-controls","unified-kind-chips"]) $(id).hidden = true;
      document.querySelector(".report-title-suffix").textContent = " · 방송 기록";
      document.querySelector(".skip-link").textContent = "방송 목록으로 건너뛰기";
      $("search").placeholder = "게임·방송 제목 찾기";
      $("search").setAttribute("aria-label","게임·방송 제목 찾기");
      $("map-title").textContent = "방송과 활동 흐름";
      document.querySelector(".sort-switch").hidden = true;
      document.querySelector(".response-status").hidden = true;
    }
    const channelName=data.channel?.name?.trim();
    if(channelName){$("report-channel").textContent=channelName;document.title=channelName+(recordsOnly?" · 방송 기록":" · 다시 볼 영상")+" · DAYLINE";}
    const headerActions=document.querySelector(".header-actions");
    const streamerMeta=model.channelPack?.streamer||window.DAYLINE_CHANNEL_PACK?.streamer||{};
    const resolveSubpageBrandAvatar=raw=>{
      const s=String(raw||"").trim();
      if(!s||s.includes(".."))return "";
      if(/^\.\/(?:assets|images)\/[\w./-]+$/i.test(s))return "."+s;
      if(/^(?:assets|images)\/[\w./-]+$/i.test(s))return "../"+s;
      return "";
    };
    const compactChannelPillLabel=(rawLabel,fallbackShort)=>{
      const t=String(rawLabel||"").trim();
      if(!t)return fallbackShort;
      if(t.length<=6)return t;
      if(/유튜브|youtube/i.test(t))return "유튜브";
      if(/다시보기/.test(t))return "다시보기";
      if(/카페/.test(t))return "팬카페";
      return t.slice(0,6);
    };
    const brandImg=document.querySelector("a.brand > img");
    const subAvatar=resolveSubpageBrandAvatar(streamerMeta.brandAvatar);
    if(brandImg&&subAvatar&&!/dayline-symbol\.svg$/i.test(subAvatar)){
      const isProfilePhoto=/(?:^|\/)images\//i.test(subAvatar);
      brandImg.classList.toggle("is-custom-mascot",!isProfilePhoto);
      brandImg.classList.toggle("is-channel-avatar",isProfilePhoto);
      brandImg.addEventListener("error",()=>{
        brandImg.src="assets/dayline-symbol.svg";
        brandImg.classList.remove("is-custom-mascot","is-channel-avatar");
      },{once:true});
      brandImg.src=subAvatar;
    }
    if(headerActions&&!document.getElementById("header-channel-pills")){
      const linksCfg=streamerMeta.links||{};
      const chzzkHref=linksCfg.chzzkUrl||streamerMeta.chzzkUrl||(streamerMeta.channelId?`https://chzzk.naver.com/live/${streamerMeta.channelId}`:"");
      const ytHref=linksCfg.youtubeUrl||streamerMeta.youtubeUrl||"";
      const ytFullLbl=String(linksCfg.youtubeLabel||streamerMeta.youtubeLabel||"YouTube").trim()||"YouTube";
      const replayHref=linksCfg.replayUrl||streamerMeta.replayUrl||"";
      const replayFullLbl=String(linksCfg.replayLabel||streamerMeta.replayLabel||"다시보기").trim()||"다시보기";
      const cafeHref=linksCfg.cafeUrl||streamerMeta.cafeUrl||"";
      const cafeFullLbl=String(linksCfg.cafeLabel||streamerMeta.cafeLabel||"팬카페").trim()||"팬카페";
      const pillSpecs=[
        [chzzkHref,"chzzk","치지직","치지직 채널 (새 탭)"],
        [ytHref,"youtube",compactChannelPillLabel(ytFullLbl,"YouTube"),`${ytFullLbl} (새 탭)`],
        cafeHref
          ? [cafeHref,"cafe",compactChannelPillLabel(cafeFullLbl,"팬카페"),`${cafeFullLbl} (새 탭)`]
          : [replayHref,"youtube",compactChannelPillLabel(replayFullLbl,"다시보기"),`${replayFullLbl} (새 탭)`]
      ].filter(([url])=>Boolean(D.externalUrl(url)));
      if(pillSpecs.length){
        const group=el("div","header-channel-pills");group.id="header-channel-pills";
        for(const [url,ic,shortLbl,ariaLbl] of pillSpecs){
          const a=link(url,"",`channel-icon-pill has-label is-${ic}`);
          if(a){
            a.append(icon(ic,"tiny platform-icon"),el("span","channel-pill-label",shortLbl));
            a.setAttribute("aria-label",ariaLbl);
            a.title=ariaLbl.replace(/\s*\(새 탭\)$/,"");
            group.append(a);
          }
        }
        const themeBtn=$("theme-button");
        if(themeBtn)headerActions.insertBefore(group,themeBtn);
        else headerActions.prepend(group);
      }
    }
    const notice=$("data-notice"), fixture=data.mode==="fixture";
    if(!bundledFixture)state.dataset="report";
    if(data.refresh||data.mode==="legacy-readback")$("fixture-link").hidden=true;
    notice.hidden=false;
    if(fixture){
      const subjectName = data.channelPack?.streamer?.fixtureSubjectName || window.DAYLINE_CHANNEL_PACK?.streamer?.fixtureSubjectName || data.channel?.name || "스트리머";
      notice.classList.add("is-fixture");notice.append(el("strong","","검증용 가상 사례"),el("p","",`방송·수치·활동·장면은 기능 검증을 위한 가상 자료입니다. 실제 ${subjectName} 방송이나 실제 프레임으로 인용하지 마세요.`));
      if(bundledFixture){const a=el("a","","실제 자료 화면으로 돌아가기");a.href="index.html";notice.append(a);}
      $("data-download").href=state.dataset==="fixture"?"examples/fixture/data.json":"data.json";$("fixture-link").hidden=true;
      document.querySelector(".brand").href=state.dataset==="fixture"?"index.html?dataset=fixture":"index.html";
    }else if(library && !data.broadcasts.length){
      const hasUploads = replayUploads.length || collectedEdits().length || collectedShorts().length;
      const message = hasUploads ? "방송 기록이 없어 유튜브 업로드 날짜로 표시합니다." : "이 기간에 수집된 방송이나 영상이 없습니다.";
      notice.append(el("p","",message));
      $("empty-description").textContent=message;
    }else if(data.mode==="evidence-limited" || !data.broadcasts.length){
      notice.append(el("strong","","자료 확보 범위 확인 필요"),el("p","",data.coverageNote||data.limitations?.summary||"첨부본에는 운영 export가 없습니다. 확보하지 못한 방송·활동·반응을 휴방이나 0으로 표시하지 않습니다."));
      $("empty-description").textContent="확인된 방송 자료를 연결하면 이곳에서 원본과 장면을 고를 수 있습니다. 아래의 검증용 가상 사례에서 화면 동작을 확인할 수 있습니다.";
    }else if(data.mode==="legacy-readback"){
      notice.classList.add("is-record-note");notice.append(el("span","","저장된 방송 기록"));
    }else notice.hidden=true;
    const comparisonNote=$("map-comparison-note");
    if(comparisonNote&&heat.comparisonConflict){comparisonNote.textContent="같은 비교군 안에 다른 제공자·집계 조건이 있어 반응 막대를 보류했습니다. 각 방송의 원 수치는 근거에서 확인할 수 있습니다.";comparisonNote.hidden=false;}
    else if(comparisonNote&&heat.excluded.length){comparisonNote.textContent="원본 연결·출처·집계 조건을 확인하지 못한 "+heat.excluded.length+"개 관측은 막대에서 보류했습니다.";comparisonNote.hidden=false;}
    if($("data-cutoff-note"))$("data-cutoff-note").textContent=`탐색 범위 준비 중 · 자료 기준일 ${data.defaultEndDate.replaceAll("-",".")}`;
    $("generated-note").textContent=`${data.defaultEndDate} KST 기준 · ${fixture?"검증용 가상 자료":ds&&!library?"공개 방송 기록 (실시간)":"저장된 방송 기록"}`;
    const initSearchParams=new URLSearchParams(location.search);
    if(state.focusedVideo&&(!state.selected||!initSearchParams.has("broadcast"))){
      const matchedEdit=collectedEdits().find(e=>e.videoId===state.focusedVideo)||collectedShorts().find(s=>s.videoId===state.focusedVideo)
        ||replayUploads.find(r=>r.videoId===state.focusedVideo&&r.matchStatus!=="held"&&r.playbackStatus==="playable"&&D.externalUrl(r.url));
      if(matchedEdit){
        if((matchedEdit.videoKind==="youtube_short"||matchedEdit.isShort)&&state.videoKind!=="youtube_short"){
          state={...state,videoKind:"youtube_short"};
          mapKeyKind="shorts";
          quickKindMode="shorts";
        }
        const pInfo=resolveEditPrimary(matchedEdit);
        if(matchedEdit.videoKind==="youtube_full_replay"&&!matchedEdit.broadcastId)state.videoKind="";
        if(pInfo?.primaryBroadcast){
          state={...V.selectInContext(data,model,state,pInfo.primaryBroadcast.id,pInfo.firstSceneId||"",matchedEdit.videoId||""),explicitSelected:true};
        }else if(!initSearchParams.has("broadcast")){
          focusedStandaloneEdit=matchedEdit;
          focusedEditVideoId=matchedEdit.videoId||"";
        }
      }
    }
    $("report")?.removeAttribute("data-loading");$("report").hidden=false;$("app-status").hidden=true;update();
    initialMap = false;
    if (library && focusedStandaloneEdit) openDetailSheet($("list-title"), "list");
    if (!viewerSearchTextReady) {
      const warmSearch = () => { try { ensureViewerSearchText(); } catch {} };
      if (typeof requestIdleCallback === "function") requestIdleCallback(warmSearch, { timeout: 2500 });
      else setTimeout(warmSearch, 250);
    }
  }
  function boot() {
    $("app-retry").hidden=true;
    $("app-status-text").textContent="방송 기록을 불러오고 있습니다.";
    $("app-status").hidden=false;
    load().then(({data,bundledFixture,source})=>init(data,bundledFixture,source)).catch(error=>{
      const statusText=$("app-status-text"),retryBtn=$("app-retry");
      const fallbackMsg=location.protocol==="file:" ? "자료를 읽지 못했습니다. ZIP 전체를 압축 해제해 주세요." : "방송 자료를 불러오지 못했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.";
      if(statusText)statusText.textContent=error.message||fallbackMsg;
      if(retryBtn)retryBtn.hidden=location.protocol==="file:";
      $("report")?.removeAttribute("data-loading");
      $("app-status").hidden=false;$("report").hidden=true;console.error(error);
    });
  }
  $("app-retry")?.addEventListener("click",boot);
  boot();
})();
