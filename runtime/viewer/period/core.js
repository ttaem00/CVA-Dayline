/* DAYLINE period report: calendar and layout rules shared by UI and checks. */
(function (root) {
  "use strict";
  const DAY = 86400000;
  const MONTHS = [1, 3, 6, 12];
  const kst = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" });
  function iso(value) { return new Date(value).toISOString().slice(0, 10); }
  function day(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
    const time = Date.parse(value + "T00:00:00Z");
    return Number.isFinite(time) && iso(time) === value ? time : NaN;
  }
  function validTimestamp(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
    return Number.isFinite(day(value.slice(0, 10))) && Number.isFinite(Date.parse(value));
  }
  function kstDay(value) { return validTimestamp(value) ? day(kst.format(new Date(value))) : NaN; }
  function broadcastDay(item) { return validTimestamp(item.startedAt) ? kstDay(item.startedAt) : day(item.broadcastDate); }
  function addMonths(time, count) {
    const original = new Date(time), first = new Date(time);
    first.setUTCDate(1);
    first.setUTCMonth(first.getUTCMonth() + count);
    const last = new Date(first);
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    first.setUTCDate(Math.min(original.getUTCDate(), last.getUTCDate()));
    return first.getTime();
  }
  function periodRange(endDate, months) {
    const end = day(endDate);
    if (!Number.isFinite(end) || !MONTHS.includes(months)) return null;
    const start = addMonths(end + DAY, -months);
    return { months, start, end, startDate: iso(start), endDate: endDate, days: (end - start) / DAY + 1 };
  }
  function monthStart(time) { const date = new Date(time); date.setUTCDate(1); return date.getTime(); }
  function externalUrl(value) {
    if (typeof value !== "string" || !value) return null;
    try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password ? url.href : null; }
    catch { return null; }
  }
  function imagePath(value) {
    if (typeof value !== "string") return null;
    if (/^\.\.\/(?:images|assets)\/[\w.-]+\.(?:avif|gif|jpg|jpeg|png|webp|svg)$/i.test(value)) return value;
    return /^(?:\.\/)?(?:[\w-]+\/)*[\w.-]+\.(?:avif|gif|jpg|jpeg|png|webp|svg)$/i.test(value) && !value.split("/").includes("..") ? value : null;
  }
  function eventRanges(event) {
    // Boundary dates alone do not prove continuous participation.
    const input = Array.isArray(event.confirmedRanges) ? event.confirmedRanges : [];
    return input.map((r) => ({ ...r, start: day(r.startDate), end: day(r.endDate) }))
      .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start)
      .sort((a, b) => a.start - b.start);
  }
  function intervals(items) {
    const rowEnds = [];
    return [...items].sort((a, b) => a.start - b.start || a.end - b.end).map((item) => {
      let row = rowEnds.findIndex((end) => end < item.start);
      if (row < 0) row = rowEnds.length;
      rowEnds[row] = item.end;
      return { ...item, row };
    });
  }
  function clusters(items, position, minPixels = 112) {
    const result = [];
    for (const item of items) {
      const x = position(item);
      const last = result.at(-1);
      if (last && x - last.firstX < minPixels) { last.items.push(item); last.lastX = x; }
      else result.push({ firstX: x, lastX: x, items: [item] });
    }
    return result;
  }
  function seconds(value) {
    if (!Number.isFinite(value) || value < 0) return "시점 자료 없음";
    const n = Math.floor(value);
    return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(v => String(v).padStart(2, "0")).join(":");
  }
  function validate(data) {
    const errors = [];
    if (!data || ![1, 2].includes(data.version)) return ["지원하지 않는 데이터 버전입니다."];
    if (!Number.isFinite(day(data.defaultEndDate))) errors.push("기준일이 올바르지 않습니다.");
    if (!Array.isArray(data.broadcasts) || !Array.isArray(data.events)) return [...errors, "방송 또는 활동 배열이 없습니다."];
    const ids = new Set();
    for (const item of data.broadcasts) {
      if (!item?.id || ids.has(item.id)) errors.push("누락되거나 중복된 방송 ID: " + item?.id);
      ids.add(item?.id);
      if (item.startedAt != null && !validTimestamp(item.startedAt)) errors.push("시간대를 포함한 원 방송 시작 시각이 필요합니다: " + item?.id);
      if (!Number.isFinite(broadcastDay(item))) errors.push("확인된 방송 날짜가 필요합니다: " + item?.id);
      for (const [name, metric] of Object.entries(item.metrics || {})) {
        if (metric?.value !== null && metric?.value !== undefined && (!Number.isFinite(metric.value) || metric.value < 0)) errors.push("잘못된 지표 값: " + item.id + "/" + name);
      }
    }
    const eventIds = new Set();
    for (const event of data.events) {
      if (!event?.id || eventIds.has(event.id)) errors.push("누락되거나 중복된 활동 ID: " + event?.id);
      eventIds.add(event?.id);
      if (!eventRanges(event).length) errors.push("확인된 날짜 범위가 없는 활동: " + event.id);
    }
    for (const item of data.broadcasts) for (const id of item.eventIds || []) if (!eventIds.has(id)) errors.push("없는 활동 참조: " + id);
    return errors;
  }
  const api = { DAY, MONTHS, day, iso, validTimestamp, kstDay, broadcastDay, addMonths, periodRange, monthStart, externalUrl, imagePath, eventRanges, intervals, clusters, seconds, validate };
  root.DAYLINE_CORE = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
