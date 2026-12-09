import { normalizeVisual } from './content.js';
import { linksForDate } from './links.js';
// Shared by the browser import preview and the server's input validation.
export function normalizeRecords(records) {
  if (!Array.isArray(records) || !records.length || records.length > 50) throw new Error("INVALID_RECORD_COUNT");
  const seen = new Set();
  return records.map((record) => {
    const source = record.source;
    if (!["csv", "collector", "manual", "chzzk_vod"].includes(source)) throw new Error("INVALID_RECORD_SOURCE");
    const start = parseKst(record.startAt), end = parseKst(record.endAt);
    if (end <= start) throw new Error("INVALID_RECORD_RANGE");
    const id = new Date(start).toISOString();
    if (seen.has(source + id)) throw new Error("INVALID_RECORD_DUPLICATE");
    seen.add(source + id);
    const title = String(record.title || "").trim();
    const category = String(record.category || "").trim();
    if (!title || title.length > 500 || category.length > 120) throw new Error("INVALID_RECORD_TEXT");
    const {broadcastId,broadcastStartAt}=record;
    if (broadcastId !== undefined || broadcastStartAt !== undefined) {
      if (typeof broadcastId !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/.test(broadcastId) || parseKst(broadcastStartAt)>start) throw new Error('INVALID_BROADCAST_IDENTITY');
    }
    const changes=record.changes===undefined ? undefined : normalizeChanges(record.changes,start,end);
    const date=(broadcastStartAt || record.startAt).slice(0,10);
    const tags = Array.isArray(record.tags)
      ? [...new Set(record.tags.map(t => String(t || '').trim()).filter(Boolean))].slice(0, 20)
      : undefined;
    return { id, source, startAt: record.startAt, endAt: record.endAt,
      date, title, category,
      ...(tags?.length ? {tags} : {}),
      ...(broadcastId===undefined ? {} : {broadcastId,broadcastStartAt}),
      ...(changes===undefined ? {} : {changes}),
      ...(record.links===undefined ? {} : {links:linksForDate(record.links,date)}),
      ...(record.visual === undefined ? {} : {visual:normalizeVisual(record.visual)}) };
  });
}

function normalizeChanges(changes,start,end) {
  if(!Array.isArray(changes) || changes.length>160)throw new Error('INVALID_CONTENT_HISTORY');
  let previous=-Infinity;
  return changes.map(row=>{
    const at=parseKst(row.at),title=String(row.title||'').trim(),category=String(row.category||'').trim();
    if(at<start || at>=end || at<=previous || !title || title.length>500 || category.length>120)throw new Error('INVALID_CONTENT_HISTORY');
    previous=at;
    const tags = Array.isArray(row.tags)
      ? [...new Set(row.tags.map(t => String(t || '').trim()).filter(Boolean))].slice(0, 20)
      : undefined;
    return {at:row.at,title,category,...(tags?.length?{tags}:{}),...(row.visual===undefined?{}:{visual:normalizeVisual(row.visual)})};
  });
}

// Group only a verified original broadcast identity. Nearness in time is not evidence.
// This projection is for the public view; admin editing keeps each source record intact.
export function projectBroadcastRecords(records) {
  const groups=new Map(),single=[];
  for(const raw of records) {
    const record={...raw,date:(raw.broadcastStartAt||raw.startAt).slice(0,10)};
    if(!record.broadcastId || !record.broadcastStartAt){single.push(record);continue;}
    const identity=record.source+':'+record.broadcastId+':'+record.broadcastStartAt;
    if(!groups.has(identity))groups.set(identity,[]);
    groups.get(identity).push(record);
  }
  for(const group of groups.values()) {
    group.sort((a,b)=>a.startAt.localeCompare(b.startAt));
    const startAt=group.map(r=>r.broadcastStartAt).sort()[0],endAt=group.map(r=>r.endAt).sort().at(-1);
    const points=new Map();
    for(const r of group)for(const change of r.changes?.length?r.changes:[{at:r.startAt,title:r.title,category:r.category,visual:r.visual}])points.set(change.at,change);
    const retainedLinks=new Map();
    // Segments are validated independently. Conflicting publication facts must
    // remain visible without breaking the whole calendar or replacing a name.
    for(const record of group)for(const link of record.links || []) {
      const key=JSON.stringify([link.url,link.relation ?? null,link.publishedOn ?? null]);
      retainedLinks.set(key,{...link,...retainedLinks.get(key)});
    }
    const links=[...retainedLinks.values()];
    const displayName=group.find(record=>record.visual?.displayName)?.visual.displayName;
    const activityRecord=group.find(record=>record.activityTitle);
    single.push({...group[0],startAt,endAt,date:startAt.slice(0,10),changes:[...points.values()].sort((a,b)=>a.at.localeCompare(b.at)),sourceRecordCount:group.length,
      ...(activityRecord ? {activityTitle:activityRecord.activityTitle,...(activityRecord.activityType ? {activityType:activityRecord.activityType} : {})} : {}),
      ...(displayName ? {visual:{...group[0].visual,displayName}} : {}),
      ...(group.some(record=>record.links!==undefined) ? {links} : {})});
  }
  return single.sort((a,b)=>a.startAt.localeCompare(b.startAt));
}

function parseKst(value) {
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\+09:00$/.test(value)) {
    throw new Error("INVALID_RECORD_TIME");
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("INVALID_RECORD_TIME");
  const local = new Date(time + 9 * 3600_000).toISOString().slice(0, 19);
  if (local !== value.slice(0, 19)) throw new Error("INVALID_RECORD_TIME");
  return time;
}

function csvRows(text) {
  const rows = []; let row = [], field = "", quoted = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else if (quoted || !field) quoted = !quoted;
      else throw new Error("CSV 따옴표 형식을 확인하세요.");
    } else if (!quoted && (c === "," || c === "\n" || c === "\r")) {
      row.push(field); field = "";
      if (c !== ",") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else field += c;
  }
  if (quoted) throw new Error("CSV 따옴표가 닫히지 않았습니다.");
  row.push(field); if (row.some(Boolean)) rows.push(row);
  return rows;
}

export function parseBroadcastCsv(text) {
  if (text.length > 2_000_000) throw new Error("CSV는 2MB 이하로 선택하세요.");
  const rows = csvRows(text), headers = rows.shift() || [];
  const columns = ["시작(KST)", "종료(KST)", "제목", "카테고리"].map((name) => headers.indexOf(name));
  if (columns.some((index) => index < 0)) throw new Error("시작(KST), 종료(KST), 제목, 카테고리 열이 필요합니다.");
  if (!rows.length || rows.length > 5000) throw new Error("CSV에는 1~5,000개 기록이 필요합니다.");
  const records = rows.map((row) => ({ source: "csv",
    startAt: row[columns[0]]?.trim().replace(" ", "T") + "+09:00",
    endAt: row[columns[1]]?.trim().replace(" ", "T") + "+09:00",
    title: row[columns[2]], category: row[columns[3]] }));
  // Each server write is deliberately bounded; preview validates the whole file.
  const valid = [], skipped = [];
  for (const record of records) {
    try { valid.push(...normalizeRecords([record])); }
    catch (error) {
      if (error.message !== "INVALID_RECORD_RANGE") throw error;
      skipped.push({ startAt: record.startAt, reason: "종료가 시작보다 늦지 않은 기록" });
    }
  }
  if (!valid.length) throw new Error("종료 시간이 확인된 유효한 기록이 없습니다.");
  if (new Set(valid.map((r) => r.source + r.id)).size !== valid.length) throw new Error("CSV에 시작 시간이 같은 중복 기록이 있습니다.");
  return { records: valid, skipped };
}
