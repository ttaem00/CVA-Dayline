/* Daily response model: one provider and metric definition; missing is not zero. */
(function (root, factory) {
  const api = factory(typeof module === "object" && module.exports ? require("./core.js") : root.DAYLINE_CORE);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DAYLINE_HEATMAP = api;
})(typeof window !== "undefined" ? window : globalThis, function (D) {
  "use strict";
  const nf = new Intl.NumberFormat("ko-KR");
  function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
    return value;
  }
  function metricIdentity(b, metric) {
    const ids = [b.id, b.originalBroadcastId, b.originalVodId, b.providerSessionId, ...(b.providerSessionIds || [])].filter(x => x != null).map(String);
    return metric?.targetId != null && ids.includes(String(metric.targetId));
  }
  function comparisonSignature(metric) {
    // Absolute timestamps/sample counts are observations; the policy describing
    // coverage is the cohort contract. A free group label cannot override it.
    const coverage = metric?.coverage;
    const policy = coverage && typeof coverage === "object"
      ? (coverage.comparisonPolicy || {scope: coverage.scope, status: coverage.status, completeness: coverage.completeness,
          samplingIntervalSeconds: coverage.samplingIntervalSeconds, aggregationWindowSeconds: coverage.aggregationWindowSeconds}) : coverage;
    return JSON.stringify(stable({platform: metric?.platform, provider: metric?.provider, metricType: metric?.metricType,
      unit: metric?.unit, coverage: policy, windowSeconds: metric?.windowSeconds ?? null,
      samplingIntervalSeconds: metric?.samplingIntervalSeconds ?? null}));
  }
  function prepare(data) {
    const metricKey = data.heatmap?.metricKey || "peakViewers";
    const group = metricKey === "peakViewers" ? data.heatmap?.comparisonGroup || data.selectionAudit?.primaryComparisonGroup || null : null;
    const knownSources = new Set((data.sources || []).map(s => s.id));
    const candidates = [], excluded = [];
    for (const b of data.broadcasts || []) {
      const m = b.metrics?.[metricKey], refs = m?.sourceIds || [m?.sourceId].filter(Boolean);
      if (!m || m.value == null) continue;
      const valid = Boolean(group) && m.comparisonGroup === group && Number.isFinite(m.value) && m.value >= 0
        && (m.value !== 0 || m.zeroConfirmed === true) && metricIdentity(b, m) && D.validTimestamp(m.observedAt)
        && refs.length && refs.every(id => knownSources.has(id)) && m.platform && m.provider && m.metricType && m.unit && m.coverage;
      if (valid) candidates.push({b, m, signature: comparisonSignature(m)});
      else excluded.push({broadcastId:b.id, reason:"identity-source-or-comparison-unverified"});
    }
    const signatures = new Set(candidates.map(c => c.signature));
    const comparisonConflict = signatures.size > 1;
    const accepted = new Map((comparisonConflict ? [] : candidates).map(c => [c.b.id,c.m]));
    if (comparisonConflict) excluded.push(...candidates.map(c => ({broadcastId:c.b.id,reason:"comparison-contract-conflict"})));
    const days = new Map();
    for (const b of data.broadcasts || []) {
      const time = D.broadcastDay(b);
      if (!Number.isFinite(time)) continue;
      const date = D.iso(time);
      if (!days.has(date)) days.set(date, { date, value: null, broadcasts: [], keys: [], providerTargets: [], peakBroadcastIds: [] });
      const day = days.get(date); day.broadcasts.push(b);
      if (b.isKey) day.keys.push(b);
      const m = accepted.get(b.id);
      if (!m) continue;
      if (day.value === null || m.value > day.value) {
        day.value = m.value;
        day.peakBroadcastIds = [b.id];
      } else if (m.value === day.value && !day.peakBroadcastIds.includes(b.id)) {
        day.peakBroadcastIds.push(b.id);
      }
      day.providerTargets.push(m.targetId);
    }
    const values = [...days.values()].map(d => d.value).filter(v => v !== null).sort((a, b) => a - b);
    const positives = values.filter(v => v > 0);
    const thresholds = positives.length >= 4 ? [.25, .5, .75].map(q => positives[Math.max(0, Math.ceil(positives.length * q) - 1)]) : [];
    return { days, values, thresholds, comparisonGroup: group, excluded, comparisonConflict };
  }
  function ownerTarget(day) {
    if (day.value === null) return day.keys.length === 1 ? day.keys[0] : null;
    return day.peakBroadcastIds?.length === 1 ? day.broadcasts.find(b => b.id === day.peakBroadcastIds[0]) || null : null;
  }
  function keyOwnsBar(day, ids) {
    return Number.isFinite(day?.value)&&day.peakBroadcastIds?.length===1&&ids.has(day.peakBroadcastIds[0]);
  }
  function reactionModel(model,scores) {
    const contracts=new Set([...scores.values()].map(s=>JSON.stringify(stable({cohortId:s.cohortId||null,version:s.version||null,ageDays:s.ageDays||null,cohortSize:s.cohortSize,weights:s.weights||null}))));
    const comparisonConflict=contracts.size>1,days=new Map();
    for(const [date,group] of model.days){
      const computed=comparisonConflict?[]:group.broadcasts.filter(b=>scores.has(b.id)).map(b=>({id:b.id,value:scores.get(b.id).value}));
      const value=computed.length?Math.max(...computed.map(r=>r.value)):null;
      days.set(date,{...group,value,peakBroadcastIds:computed.filter(r=>r.value===value).map(r=>r.id)});
    }
    return {days,comparisonConflict};
  }
  function responseRange(model, period) {
    if (!period || !Number.isFinite(period.start) || !Number.isFinite(period.end) || period.end < period.start) {
      throw new Error("Invalid response period");
    }
    const days = [];
    let maximum = null, observedCount = 0, peakDay = null;
    for (let time = period.start; time <= period.end; time += D.DAY) {
      const date = D.iso(time);
      const day = model.days.get(date) || { date, value: null, keys: [], broadcasts: [], peakBroadcastIds: [] };
      days.push(day);
      // prepare() already enforces the source cohort and confirmed-zero rule.
      // Keep those day objects and their source records; do not infer missing values.
      if (!Number.isFinite(day.value) || day.value < 0) continue;
      observedCount++;
      if (maximum === null || day.value > maximum) {
        maximum = day.value;
        peakDay = day;
      }
    }
    return { days, maximum, observedCount, peakDay };
  }
  function barPercent(value, maximum) {
    if (!Number.isFinite(value) || value < 0 || !Number.isFinite(maximum) || maximum < 0) return null;
    if (value === 0) return 0;
    if (maximum === 0) return null;
    return Math.min(100, Math.max(0, value / maximum * 100));
  }
  function reactionScale(model,mode="compressed") {
    const positives=model.values.filter(v=>v>0),maximum=model.values.at(-1)??null,middle=Math.floor(positives.length/2);
    const median=positives.length?(positives[middle]+positives[Math.floor((positives.length-1)/2)])/2:null;
    const p95=positives.length?positives[Math.ceil(positives.length*.95)-1]:null;
    // Existing 78/22 display split: the main observed distribution stays legible while the tail keeps its full value.
    const tailStart=mode!=="linear"&&positives.length>=20&&maximum>=p95*2?p95:null;
    const top=median?Math.log1p(maximum/median):0,tail=tailStart?Math.log1p(tailStart/median):0;
    const height=value=>{
      const linear=barPercent(value,maximum);if(!linear||!top||mode==="linear")return linear;
      const transformed=Math.log1p(value/median);
      return tailStart?(value<=tailStart?transformed/tail*78:78+(transformed-tail)/(top-tail)*22):transformed/top*100;
    };
    const invert=percent=>mode==="linear"?maximum*percent/100:median*Math.expm1(tailStart?(percent<=78?tail*percent/78:tail+(top-tail)*(percent-78)/22):top*percent/100);
    const thresholds=maximum>0?[25,50,75].map(invert):[];
    const tickValues=maximum===null?[]:maximum===0?[0]:[0,Math.round(invert(50)),...(tailStart?[tailStart]:[]),maximum];
    const ticks=[...new Set(tickValues)].map(value=>({value,percent:height(value)}));
    return {maximum,median,thresholds,height,ticks,tailStart,mode,colorBasis:"same-transformed-height",scaleScope:"full-snapshot",rawValuesPreserved:true};
  }
  function level(value, thresholds) {
    if (!Number.isFinite(value) || value < 0) return 0;
    if (!thresholds.length) return 3;
    for (let i = 0; i < thresholds.length; i++) if (value <= thresholds[i]) return i + 1;
    return 4;
  }
  function calendar(startDate, endDate) {
    const start = D.day(startDate), end = D.day(endDate);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error("Invalid heatmap period");
    const weekStart = start - ((new Date(start).getUTCDay() + 6) % 7) * D.DAY;
    const weeks = Math.ceil((end - weekStart + D.DAY) / (D.DAY * 7));
    return { start, end, weekStart, weeks };
  }
  function mount({ container, data, onSelect }) {
    if (!container) return { update() {}, setSelected() {} };
    const model = prepare(data), doc = container.ownerDocument;
    let range, months = 3, selected = "", focusDate = null, buttons = new Map();
    function node(tag, className, text) {
      const n = doc.createElement(tag); if (className) n.className = className;
      if (text !== undefined) n.textContent = text; return n;
    }
    function control(text, action, className = "") {
      const b = node("button", className, text); b.type = "button"; b.addEventListener("click", action); return b;
    }
    function dateText(date) { const [,m,d] = date.split("-"); return Number(m) + "." + Number(d); }
    container.classList.add("reaction-heatmap");
    container.setAttribute("aria-label", "날짜별 관측 최고 동시 시청자");
    const head = node("div", "hm-heading"), copy = node("div");
    copy.append(node("h2", "", "반응이 컸던 날"), node("p", "", "날짜별 관측 최고 동시 시청자"));
    const count = node("span", "hm-count"); head.append(copy, count);
    const board = node("div", "hm-board");
    const legend = node("div", "hm-legend");
    legend.append(node("span", "", "낮음"));
    for (let i = 1; i <= 4; i++) legend.append(node("span", "hm-swatch is-level-" + i));
    legend.append(node("span", "", "높음"), node("span", "hm-swatch is-missing"), node("span", "", "자료 없음"), node("span", "hm-key-symbol", "◦"), node("span", "", "핵심 VOD"));
    const note = node("p", "hm-note", (data.heatmap?.sourceLabel || "같은 출처의 관측") + " · 같은 날 여러 방송은 최고값 · 색 기준은 네 기간에서 동일");
    const picked = node("div", "hm-picked"); picked.hidden = true; picked.setAttribute("role", "status");
    container.replaceChildren(head, board, legend, note, picked);
    function setFocus(date, move) {
      if (!buttons.has(date)) return;
      focusDate = date;
      for (const [key, b] of buttons) b.tabIndex = key === date ? 0 : -1;
      if (move) buttons.get(date).focus({ preventScroll: false });
    }
    function detailFor(day, button) {
      picked.replaceChildren(); picked.hidden = true;
      const target = ownerTarget(day);
      if (target) { setSelected(target.id); onSelect?.(target.id, button); return; }
      picked.hidden = false;
      const text = `${dateText(day.date)} · ${day.value === null ? "시청자 자료 없음" : "관측 최고 " + nf.format(day.value) + "명"}`;
      picked.append(node("strong", "", text));
      if (day.keys.length) {
        for (const b of day.keys) {
          const c = control(b.displayTitle || b.title, () => { setSelected(b.id); onSelect?.(b.id, c); }); picked.append(c);
        }
      } else {
        let linked = 0;
        for (const b of day.broadcasts) {
          const url = b.links?.vod?.matchStatus === "verified" && D.externalUrl(b.links.vod.url);
          if (!url) continue;
          const a = node("a", "", "원본 VOD 보기"); a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
          a.title = b.title; picked.append(a); linked++;
        }
        if (!linked) picked.append(node("span", "", day.broadcasts.length ? "이날의 대표 VOD는 연결 준비 중" : "확보한 방송 기록이 없습니다. 휴방을 뜻하지 않습니다."));
      }
      picked.append(control("닫기", () => { picked.hidden = true; if (button.isConnected) button.focus(); }, "hm-close"));
    }
    function setSelected(id) {
      selected = id || "";
      for (const [date, b] of buttons) b.setAttribute("aria-pressed", String(!!selected && (model.days.get(date)?.keys || []).some(k => k.id === selected)));
    }
    function update({ startDate, endDate, months: periodMonths, selectedId }) {
      const oldActiveDate = doc.activeElement?.dataset.heatmapDate;
      const oldRange = range;
      range = calendar(startDate, endDate); months = periodMonths; selected = selectedId || "";
      container.classList.toggle("hm-one-month", months === 1);
      const known = [...model.days.values()].filter(d => d.value !== null && d.date >= startDate && d.date <= endDate);
      count.textContent = `관측된 ${known.length}일`;
      const table = node("table", "hm-table"); table.setAttribute("role", "grid");
      table.setAttribute("aria-label", `${startDate}부터 ${endDate}까지. 방향키로 날짜 이동, Enter로 VOD 열기.`);
      const thead = node("thead"), tr = node("tr"); tr.append(node("th"));
      let previousMonth = null;
      for (let w = 0; w < range.weeks; w++) {
        const first = Math.max(range.start, range.weekStart + w * 7 * D.DAY), date = D.iso(first), month = date.slice(0,7);
        const label = months === 1 ? dateText(date) : previousMonth !== month ? Number(date.slice(5,7)) + "월" : "";
        const th = node("th", "hm-month", label); th.scope = "col"; tr.append(th); previousMonth = month;
      }
      thead.append(tr); table.append(thead);
      const tbody = node("tbody"), weekdays = ["월", "화", "수", "목", "금", "토", "일"];
      buttons = new Map();
      for (let row = 0; row < 7; row++) {
        const line = node("tr"), label = node("th", "hm-weekday", weekdays[row]); label.scope = "row"; line.append(label);
        for (let col = 0; col < range.weeks; col++) {
          const time = range.weekStart + (col * 7 + row) * D.DAY, td = node("td");
          if (time < range.start || time > range.end) { td.append(node("span", "hm-empty")); line.append(td); continue; }
          const date = D.iso(time), day = model.days.get(date) || { date, value: null, broadcasts: [], keys: [] };
          const responseLevel = level(day.value, model.thresholds);
          const b = control("", () => { setFocus(date, false); detailFor(day, b); }, "hm-cell " + (responseLevel ? "is-level-" + responseLevel : "is-missing") + (day.keys.length ? " has-key" : ""));
          b.dataset.heatmapDate = date; b.dataset.level = String(responseLevel);
          b.dataset.value = day.value === null ? "" : String(day.value);
          b.dataset.broadcastIds = day.keys.map(k => k.id).join("|");
          const accessible = `${date} · ${day.value === null ? "시청자 자료 없음" : "관측 최고 동시 시청자 " + nf.format(day.value) + "명"}${day.keys.length ? " · 핵심 VOD " + day.keys.length + "편 열기" : " · 날짜 정보 열기"}`;
          b.setAttribute("aria-label", accessible); b.title = accessible; b.tabIndex = -1;
          b.addEventListener("keydown", event => {
            let target = time;
            if (event.key === "ArrowRight") target += D.DAY * 7;
            else if (event.key === "ArrowLeft") target -= D.DAY * 7;
            else if (event.key === "ArrowDown") target += D.DAY;
            else if (event.key === "ArrowUp") target -= D.DAY;
            else if (event.key === "Home") target = event.ctrlKey ? range.start : range.weekStart + col * 7 * D.DAY;
            else if (event.key === "End") target = event.ctrlKey ? range.end : range.weekStart + (col * 7 + 6) * D.DAY;
            else if (event.key === "Escape") { picked.hidden = true; return; }
            else return;
            event.preventDefault(); setFocus(D.iso(Math.min(range.end, Math.max(range.start, target))), true);
          });
          td.append(b); line.append(td); buttons.set(date, b);
        }
        tbody.append(line);
      }
      table.append(tbody); board.replaceChildren(table); picked.hidden = true;
      const selectedDate = [...model.days.values()].find(d => d.keys.some(k => k.id === selected))?.date;
      const latestKeyDate = [...model.days.values()].filter(d => d.keys.length && buttons.has(d.date)).map(d => d.date).sort().pop();
      const defaultDate = selectedDate && buttons.has(selectedDate) ? selectedDate : latestKeyDate || endDate;
      setFocus(oldActiveDate && buttons.has(oldActiveDate) ? oldActiveDate : defaultDate, !!oldActiveDate);
      setSelected(selected);
      if (!oldRange || oldRange.start !== range.start || oldRange.end !== range.end) board.scrollLeft = board.scrollWidth;
    }
    return { update, setSelected };
  }
  return { prepare, metricIdentity, comparisonSignature, ownerTarget, keyOwnsBar, reactionModel, responseRange, barPercent, reactionScale, level, calendar, mount };
});
