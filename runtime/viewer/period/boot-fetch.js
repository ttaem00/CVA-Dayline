(() => {
  if (typeof window === "undefined" || location.protocol === "file:") return;
  const p = location.pathname || "";
  const isPeriod = /(?:^|\/)period\/(?:index\.html)?$/.test(p);
  const isTimeline = /(?:^|\/)timeline\/(?:index\.html)?$/.test(p);
  if (!isPeriod && !isTimeline) return;
  const q = new URLSearchParams(location.search);
  if (q.get("dataset") === "fixture") return;
  const doc = typeof document !== "undefined" ? document : null;
  const mode = (doc?.querySelector?.('meta[name="dayline-data-mode"]')?.getAttribute("content") || "").trim();
  if (mode === "static-json") return;
  const metaBase = doc?.querySelector?.('meta[name="dayline-base-path"]')?.getAttribute("content");
  const cleanBase = raw => (!raw || raw === "/") ? "" : "/" + raw.trim().replace(/^\/+|\/+$/g, "");
  const inferredBase = cleanBase(p.replace(/\/(?:period|timeline|admin|collab)(?:\/.*)?$/, "").replace(/\/index\.html$/, ""));
  const basePath = metaBase != null ? cleanBase(metaBase) : inferredBase;
  const apiUrl = new URL((basePath || "") + "/api/period", location.origin);
  // from/to selects a viewport. Only forward a historical lower bound outside the rolling year.
  const from = q.get("from"), to = q.get("to"), qEnd = q.get("end");
  const recentRange = from && to >= from && !qEnd && /^20\d{2}-\d{2}-\d{2}$/.test(to)
    && Date.parse(from) >= Date.now() - 366 * 86_400_000;
  const qFrom = recentRange ? null : from;
  const qBc = q.get("broadcast");
  if (qFrom && /^20\d{2}-\d{2}-\d{2}$/.test(qFrom)) apiUrl.searchParams.set("from", qFrom);
  if (qEnd && /^20\d{2}-\d{2}-\d{2}$/.test(qEnd)) apiUrl.searchParams.set("end", qEnd);
  if (qBc && /^(?:chzzk:[1-9]\d{0,19}|record:[a-z0-9_-]{1,32}:[A-Za-z0-9_-]{1,120})$/.test(qBc)) apiUrl.searchParams.set("broadcast", qBc);
  let reqMonths = null;
  if (isTimeline) {
    reqMonths = 12;
    apiUrl.searchParams.set("months", "12");
  } else {
    const hasExp = q.has("months") || q.has("viewStart") || qFrom || q.has("month");
    const m = q.has("months") ? Number(q.get("months")) : (hasExp ? NaN : 12);
    if ([1, 3, 6, 12].includes(m)) {
      reqMonths = m;
      apiUrl.searchParams.set("months", String(m));
    }
  }
  const href = apiUrl.href;
  const CLIENT_CACHE = "dayline-client-v4";
  const EXPECTED_PERIOD_PV = 12;
  const isCompatiblePeriodPv = d => Boolean(d && (d._pv === EXPECTED_PERIOD_PV || (d._pv === undefined && !d.compact && !d.mode)));
  const CACHE_FRESH_MS = 60_000;
  const CACHE_MAX_MS = 7 * 86_400_000;
  const REV_KEY = "dayline:corpusRevision";
  const inflightMap = (window.__DAYLINE_PERIOD_INFLIGHT__ instanceof Map)
    ? window.__DAYLINE_PERIOD_INFLIGHT__
    : (window.__DAYLINE_PERIOD_INFLIGHT__ = new Map());

  const readStoredRev = () => {
    try {
      if (typeof localStorage !== "undefined") {
        const v = localStorage.getItem(REV_KEY);
        if (v) return v;
      }
    } catch {}
    try {
      return typeof sessionStorage !== "undefined" ? (sessionStorage.getItem(REV_KEY) || "") : "";
    } catch {
      return "";
    }
  };
  const writeStoredRev = rev => {
    if (!rev) return;
    const nextRev = String(rev);
    const prevRev = readStoredRev();
    try { if (typeof localStorage !== "undefined") localStorage.setItem(REV_KEY, nextRev); } catch {}
    try { if (typeof sessionStorage !== "undefined") sessionStorage.setItem(REV_KEY, nextRev); } catch {}
    if (prevRev && prevRev !== nextRev && typeof CustomEvent === "function") {
      try {
        window.dispatchEvent(new CustomEvent("dayline:revision", { detail: { previousRevision: prevRev, corpusRevision: nextRev } }));
      } catch {}
    }
  };
  const scheduleIdleTask = fn => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => void fn(), { timeout: 1500 });
    else if (typeof setTimeout === "function") setTimeout(() => void fn(), 120);
    else void fn();
  };
  if (typeof caches !== "undefined" && typeof caches?.delete === "function") {
    scheduleIdleTask(() => Promise.all([
      caches.delete("dayline-client-v2"),
      caches.delete("dayline-client-v3"),
    ]).catch(() => {}));
  }
  // An idle writer can run after another request or tab has confirmed a new revision.
  const superseded = rev => {
    const current = readStoredRev();
    return Boolean(current && rev && current !== rev);
  };
  const cachePut = async (targetHref, data, rev, etag = "") => {
    const effectiveRev = rev || data?.corpusRevision || "";
    if (typeof caches === "undefined" || !caches?.open || !data || typeof data !== "object") return;
    try {
      const cache = await caches.open(CLIENT_CACHE);
      if (superseded(effectiveRev)) return;
      await cache.put(targetHref, new Response(JSON.stringify(data), {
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
  const cachePutResponse = async (targetHref, resClone, rev, etag = "") => {
    if (typeof caches === "undefined" || !caches?.open || !resClone) return;
    try {
      const cache = await caches.open(CLIENT_CACHE);
      if (superseded(rev)) return;
      const body = resClone.body || await resClone.text();
      await cache.put(targetHref, new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-Dayline-Stored-At": String(Date.now()),
          ...(rev ? { "X-Corpus-Revision": String(rev) } : {}),
          ...(etag ? { "X-Dayline-ETag": String(etag) } : {})
        }
      }));
    } catch {}
  };
  const matchCachedJson = async (targetHref, overrideMonths = null) => {
    if (typeof caches === "undefined" || !caches?.open) return null;
    try {
      const cache = await caches.open(CLIENT_CACHE);
      const hit = await cache.match(targetHref);
      if (!hit) return null;
      const storedAt = Number(hit.headers.get("X-Dayline-Stored-At") || 0);
      const age = storedAt > 0 ? Math.max(0, Date.now() - storedAt) : CACHE_MAX_MS + 1;
      if (age > CACHE_MAX_MS) return null;
      const cachedRev = hit.headers.get("X-Corpus-Revision") || "";
      const etag = hit.headers.get("X-Dayline-ETag") || hit.headers.get("ETag") || "";
      const knownRev = readStoredRev();
      const staleRev = Boolean(knownRev && cachedRev && cachedRev !== knownRev);
      const data = await hit.json();
      if (!isCompatiblePeriodPv(data)) {
        if (typeof cache.delete === "function") void cache.delete(targetHref).catch(() => {});
        return null;
      }
      if (overrideMonths && data && typeof data === "object") data.defaultMonths = overrideMonths;
      return { data, age, etag, cachedRev, staleRev, fromUrl: targetHref };
    } catch {
      return null;
    }
  };
  const networkFetch = (cachedHit = null, targetHref = href) => {
    const existing = inflightMap.get(targetHref);
    if (existing) return existing;
    const reqHeaders = {};
    if (cachedHit?.etag) reqHeaders["If-None-Match"] = cachedHit.etag;
    const reqInit = {
      credentials: "same-origin",
      cache: cachedHit ? "no-cache" : "default",
      ...(cachedHit?.etag ? { headers: reqHeaders } : {})
    };
    const startedRev = readStoredRev();
    const reqPromise = fetch(targetHref, reqInit)
      .then(async res => {
        if (res.status === 304 && cachedHit?.data) {
          const rev304 = res.headers?.get?.("X-Corpus-Revision") || cachedHit.cachedRev || "";
          const etag304 = res.headers?.get?.("ETag") || cachedHit.etag || "";
          if (readStoredRev() !== startedRev && superseded(rev304)) return cachedHit.data;
          if (rev304) writeStoredRev(rev304);
          scheduleIdleTask(() => cachePut(targetHref, cachedHit.data, rev304, etag304));
          return cachedHit.data;
        }
        if (!res.ok) throw new Error("HTTP_" + res.status);
        const revHeader = res.headers?.get?.("X-Corpus-Revision") || "";
        const etagHeader = res.headers?.get?.("ETag") || "";
        const resClone = hasCacheStorage && typeof res.clone === "function" ? res.clone() : null;
        const data = await res.json();
        const rev = revHeader || data?.corpusRevision || "";
        if (readStoredRev() !== startedRev && superseded(rev)) return data;
        if (rev) writeStoredRev(rev);
        if (!hasCacheStorage) return data;
        if (resClone) scheduleIdleTask(() => cachePutResponse(targetHref, resClone, rev, etagHeader));
        else scheduleIdleTask(() => cachePut(targetHref, data, rev, etagHeader));
        return data;
      })
      .finally(() => {
        if (inflightMap.get(targetHref) === reqPromise) inflightMap.delete(targetHref);
      });
    inflightMap.set(targetHref, reqPromise);
    return reqPromise;
  };

  const hasCacheStorage = typeof caches !== "undefined" && Boolean(caches?.open);
  const rawPromise = hasCacheStorage
    ? (async () => {
        const exactHit = await matchCachedJson(href);
        if (exactHit && !exactHit.staleRev) {
          if (exactHit.age > CACHE_FRESH_MS) void networkFetch(exactHit, href).catch(() => {});
          return exactHit.data;
        }
        // viewStart/viewEnd are UI state, not API parameters. Keep the deep-link URL intact.
        if (!qFrom && !qEnd && (reqMonths || q.has("viewStart"))) {
          const m12Url = new URL((basePath || "") + "/api/period?months=12", location.origin).href;
          if (m12Url !== href) {
            const m12Hit = await matchCachedJson(m12Url, reqMonths || 3);
            const year = m12Hit?.data?.periods?.find?.(p => p.months === 12);
            const start = Number(q.get("viewStart")), end = Number(q.get("viewEnd"));
            const coversView = !q.has("viewStart") || (start < end && start >= Date.parse(year?.startDate)
              && end <= Date.parse(year?.endDate) + 86_400_000);
            const hasBroadcast = !qBc || (Array.isArray(m12Hit?.data?.broadcasts) && m12Hit.data.broadcasts.some(b => b?.id === qBc));
            if (m12Hit && !m12Hit.staleRev && coversView && hasBroadcast) {
              if (m12Hit.age > CACHE_FRESH_MS) void networkFetch(null, href).catch(() => {});
              return m12Hit.data;
            }
          }
        }
        return networkFetch(exactHit || null, href);
      })()
    : networkFetch(null, href);

  window.__DAYLINE_PERIOD_BOOT__ = {
    href,
    promise: rawPromise.then(d => (window.DaylineDataSource?.hydratePeriodPayload ? window.DaylineDataSource.hydratePeriodPayload(d) : d))
  };
})();
