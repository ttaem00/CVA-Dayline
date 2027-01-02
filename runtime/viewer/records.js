import { normalizeVisual } from './content.js';
import { linksForDate } from './links.js';
// Shared by the browser import preview and the server's input validation.
export function normalizeRecords(records) {
  if (!Array.isArray(records) || !records.length || records.length > 50) throw new Error("INVALID_RECORD_COUNT");
  const seen = new Set();
  return records.map((record) => {
    const source = record.source;
    if (!["csv", "collector", "manual", "chzzk_vod", "history"].includes(source)) throw new Error("INVALID_RECORD_SOURCE");
    const start = parseKst(record.startAt), end = parseKst(record.endAt);
    // A verified day with no clock uses the existing zero-width storage convention.
    // It is not a midnight stream, an interval, or a replay identity.
    const dayOnly = record.clockKnown === false;
    if (dayOnly ? !['manual','history'].includes(source) || start !== end || !record.startAt.endsWith('T00:00:00+09:00')
        || record.broadcastId !== undefined || record.changes !== undefined || record.startApproximate
        : end <= start) throw new Error("INVALID_RECORD_RANGE");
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
      ...(dayOnly ? {clockKnown:false, durationKnown:false,
        ...(record.continuedNextDay === true ? {continuedNextDay:true} : {})}
        : record.startApproximate === true ? {startApproximate:true} : {}),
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

function normalizeRestartSplitTitle(title) {
  return String(title || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*(?:\(\s*\d+\s*\)|\[\s*\d+\s*\]|#\d+|\d+부|재접(?:속)?)\s*$/i, '')
    .trim()
    .toLowerCase();
}

function stripChzzkAutoSplitPrefix(title) {
  return String(title || '').replace(/^20\d{2}년\s*\d{1,2}월\s*\d{1,2}일\s*\d+\s*부\s+/, '').trim();
}

function isRestartPlaceholderTitle(title) {
  const s = stripChzzkAutoSplitPrefix(title);
  return !s || s.length < 4 || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|재접|테스트|안녕(?:하세요|하세기|하세욤)?|안뇽|ㅎㅇ|하이)[!~.\s]*$/i.test(s);
}

function chzzkVodUrlId(url) {
  const m = typeof url === 'string' && /^https:\/\/chzzk\.naver\.com\/video\/([1-9]\d*)$/.exec(url);
  return m ? m[1] : null;
}

function normalizeSimpleCategory(value) {
  return String(value || '').normalize('NFKC').trim().toLowerCase().replace(/[\s_]+/gu, '');
}

/**
 * Coalesces adjacent mid-stream crash/restart fragments (e.g., 12:56 1m58s -> 13:02 12h04m)
 * into one canonical broadcast record for calendar/search views while keeping source DB rows intact.
 * Preserves original KST (+09:00) startAt/endAt strings for direct slicing in renderers.
 */
export function coalesceRestartSplitRecords(records) {
  const list = Array.isArray(records) ? records.slice() : [];
  if (list.length <= 1) return list;
  list.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt) || String(a.id).localeCompare(String(b.id)));
  const groups = [];
  for (const curr of list) {
    const prevGroup = groups.at(-1);
    if (!prevGroup) {
      groups.push([curr]);
      continue;
    }
    const prevLast = prevGroup.at(-1);
    if ([prevLast,curr].some(item => item.clockKnown === false || item.startApproximate)) {
      groups.push([curr]);
      continue;
    }
    const prevEndMs = Date.parse(prevLast.endAt);
    const currStartMs = Date.parse(curr.startAt);
    const gapSec = (Number.isFinite(prevEndMs) && Number.isFinite(currStartMs))
      ? (currStartMs - prevEndMs) / 1000
      : Infinity;
    const sameMultiDayMarathonAcrossDates =
      curr.date !== prevLast.date &&
      Boolean(
        (curr.sessionLiveOpenAt && (
          curr.sessionLiveOpenAt === prevLast.sessionLiveOpenAt ||
          curr.sessionLiveOpenAt === prevLast.startAt ||
          curr.sessionLiveOpenAt === prevGroup[0].startAt
        )) ||
        (curr.sessionPrimaryVodId && (
          curr.sessionPrimaryVodId === prevLast.sessionPrimaryVodId ||
          curr.sessionPrimaryVodId === String(prevLast.id) ||
          curr.sessionPrimaryVodId === String(prevGroup[0].id)
        ))
      );
    let shouldMerge = false;
    if (!sameMultiDayMarathonAcrossDates && gapSec >= -120 && gapSec <= 600) {
      const normA = normalizeRestartSplitTitle(prevLast.title || prevGroup[0].title);
      const normB = normalizeRestartSplitTitle(curr.title);
      const minLen = Math.min(normA.length, normB.length);
      const titleSimilar = Boolean(normA && normB && (
        normA === normB ||
        (minLen >= 4 && (normA.startsWith(normB) || normB.startsWith(normA)))
      ));
      const prevDurSec = (Date.parse(prevLast.endAt) - Date.parse(prevLast.startAt)) / 1000;
      const currDurSec = (Date.parse(curr.endAt) - Date.parse(curr.startAt)) / 1000;
      const catA = normalizeSimpleCategory(prevLast.category);
      const catB = normalizeSimpleCategory(curr.category);
      const shortSegmentRestart = gapSec <= 300 &&
        curr.date === prevLast.date &&
        ((Number.isFinite(prevDurSec) && prevDurSec >= 0 && prevDurSec <= 900) ||
          (Number.isFinite(currDurSec) && currDurSec >= 0 && currDurSec <= 900)) &&
        (titleSimilar ||
          isRestartPlaceholderTitle(curr.title) ||
          isRestartPlaceholderTitle(prevLast.title) ||
          Boolean(catA && catA === catB));
      shouldMerge = titleSimilar || shortSegmentRestart;
    }
    if (shouldMerge) prevGroup.push(curr);
    else groups.push([curr]);
  }
  return groups.map(group => {
    if (group.length === 1) return group[0];
    const segDurSec = s => Math.max(0, (Date.parse(s.endAt) - Date.parse(s.startAt)) / 1000 || 0);
    const maxGroupDurSec = Math.max(...group.map(segDurSec));
    const isFragmentSeg = s => {
      const dur = segDurSec(s);
      return dur < 900 && maxGroupDurSec >= Math.max(900, dur * 3);
    };
    const scoreSegment = s => {
      const dur = segDurSec(s);
      const hasChzzk = Boolean((s.broadcastId && s.broadcastId.startsWith('chzzk:')) ||
        (s.links || []).some(l => l && l.relation !== 'upload' && chzzkVodUrlId(l.url)));
      return ((hasChzzk && !isFragmentSeg(s)) ? 1e9 : 0) + dur;
    };
    const primary = group.reduce((best, s) => (scoreSegment(s) > scoreSegment(best) ? s : best), group[0]);
    const first = group[0];
    const maxEndSeg = group.reduce((best, s) => (Date.parse(s.endAt) > Date.parse(best.endAt) ? s : best), primary);
    const primaryLinkUrls = new Set((primary.links || []).map(l => l?.url).filter(Boolean));
    const orderedSegs = [primary, ...group.filter(s => s !== primary)];
    const linkSeen = new Map();
    const mergedLinks = [];
    for (const seg of orderedSegs) {
      const fromFragment = seg !== primary && isFragmentSeg(seg);
      for (const l of seg.links || []) {
        if (!l || !l.url) continue;
        const key = JSON.stringify([l.url, l.relation ?? null, l.publishedOn ?? null]);
        if (linkSeen.has(key)) continue;
        const tagged = (fromFragment && !primaryLinkUrls.has(l.url))
          ? { ...l, isRestartFragment: true }
          : l;
        linkSeen.set(key, tagged);
        mergedLinks.push(tagged);
      }
    }
    const changeSeen = new Set();
    const mergedChanges = [];
    for (const seg of group) {
      const rawChanges = Array.isArray(seg.changes) && seg.changes.length
        ? seg.changes
        : [{ at: seg.startAt, title: seg.title, category: seg.category, ...(seg.visual ? { visual: seg.visual } : {}) }];
      for (const c of rawChanges) {
        if (!c || !c.at) continue;
        const ck = `${c.at}|${c.category || ''}|${c.title || ''}`;
        if (changeSeen.has(ck)) continue;
        changeSeen.add(ck);
        mergedChanges.push(c);
      }
    }
    mergedChanges.sort((a, b) => Date.parse(a.at || '') - Date.parse(b.at || ''));
    const mergedRecordKeys = [...new Set(group.flatMap(s => [
      `record:${s.source}:${s.id}`,
      ...(Array.isArray(s.mergedRecordKeys) ? s.mergedRecordKeys : []),
      s.broadcastId || null
    ]).filter(Boolean))];
    const mergedStartMsList = [...new Set([
      Date.parse(primary.startAt),
      ...group.flatMap(s => [
        ...(Array.isArray(s.mergedStartMsList) ? s.mergedStartMsList : []),
        Date.parse(s.startAt),
        s.broadcastStartAt ? Date.parse(s.broadcastStartAt) : NaN
      ])
    ].filter(Number.isFinite))];
    const fragmentStartMsList = [...new Set(
      group.filter(s => s !== primary && isFragmentSeg(s))
        .flatMap(s => [Date.parse(s.startAt), s.broadcastStartAt ? Date.parse(s.broadcastStartAt) : NaN])
        .filter(Number.isFinite)
    )];
    const activityRecord = group.find(s => s.activityTitle);
    const displayName = group.find(s => s.visual?.displayName)?.visual.displayName;
    const pickTitle = () => {
      const candidates = [primary.title, ...group.map(s => s.title), first.title]
        .map(t => stripChzzkAutoSplitPrefix(t))
        .filter(Boolean);
      return candidates.find(t => !isRestartPlaceholderTitle(t)) || stripChzzkAutoSplitPrefix(primary.title || first.title);
    };
    const hasLinks = group.some(s => s.links !== undefined);
    return {
      ...primary,
      date: first.date,
      startAt: first.startAt,
      endAt: maxEndSeg.endAt,
      primaryStartAt: primary.startAt,
      title: pickTitle(),
      category: primary.category || first.category,
      changes: mergedChanges,
      sourceRecordCount: group.reduce((sum, s) => sum + (s.sourceRecordCount || 1), 0),
      mergedRecordKeys,
      mergedStartMsList,
      ...(fragmentStartMsList.length ? { fragmentStartMsList } : {}),
      ...(activityRecord ? { activityTitle: activityRecord.activityTitle, ...(activityRecord.activityType ? { activityType: activityRecord.activityType } : {}) } : {}),
      ...(displayName ? { visual: { ...primary.visual, displayName } } : {}),
      ...(hasLinks ? { links: mergedLinks } : {}),
    };
  });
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
