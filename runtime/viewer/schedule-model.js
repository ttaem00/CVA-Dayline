import { eventKind } from './plan-view.js';
import { normalizeVisual, normalizeGameName, ACCENTS } from './content.js';
import { linksForDate } from './links.js';
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const statuses = new Set(["confirmed", "tentative"]);
const outlooks = new Set(["possible_off", "likely_off"]);
const string = (value, limit, label) => {
  if (typeof value !== "string" || value.length > limit) throw new Error(`INVALID_${label}`);
  return value.trim();
};
function validDate(date) {
  if(!dayPattern.test(date))return false;
  const day=new Date(date+'T00:00:00+09:00');
  return Number.isFinite(day.getTime()) && new Intl.DateTimeFormat('en-CA',{
    timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'
  }).format(day)===date;
}

export function preservedOutlook(previous, next) {
  return previous.date === next.date && next.status === "tentative" && eventKind(next) === "broadcast"
    ? previous.outlook : null;
}

export function normalizeSchedule(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_SCHEDULE");
  const streamer = string(input.streamer, 80, "STREAMER") || "Creator";
  const notice = string(input.notice ?? "", 1000, "NOTICE");
  if (!Array.isArray(input.events) || input.events.length > 150) throw new Error("INVALID_EVENTS");
  const seen = new Set();
  const events = input.events.map((raw) => {
    if (!raw || typeof raw !== "object") throw new Error("INVALID_EVENT");
    const id = string(raw.id, 80, "ID");
    const date = string(raw.date, 10, "DATE");
    const title = string(raw.title, 160, "TITLE");
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || seen.has(id)) throw new Error("INVALID_ID");
    seen.add(id);
    if (!validDate(date)) throw new Error("INVALID_DATE");
    if (!title) throw new Error("INVALID_TITLE");
    if (!statuses.has(raw.status)) throw new Error("INVALID_STATUS");
    const startAt = raw.startAt == null || raw.startAt === "" ? null : string(raw.startAt, 35, "START");
    if (startAt && (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00\+09:00$/.test(startAt) ||
        startAt.slice(0, 10) !== date || Number.isNaN(Date.parse(startAt)))) throw new Error("INVALID_START");
    if (raw.kind !== undefined && !['broadcast','off'].includes(raw.kind)) throw new Error('INVALID_KIND');
    const kind = eventKind({...raw, title});
    if (kind === 'off' && startAt) throw new Error('INVALID_OFF_START');
    const gameName=raw.gameName==null ? null : normalizeGameName(raw.gameName);
    if (raw.gameName!=null && (!gameName || kind==='off')) throw new Error('INVALID_GAME_NAME');
    if (raw.outlook != null && (!outlooks.has(raw.outlook) || raw.status !== 'tentative' || kind !== 'broadcast')) {
      throw new Error('INVALID_OUTLOOK');
    }
    const event = {
      id, date, startAt, title, status: raw.status,
      ...(raw.gameName===undefined ? {} : {gameName}),
      ...(raw.kind === undefined ? {} : {kind:raw.kind}),
      details: string(raw.details ?? "", 1000, "DETAILS"),
      condition: string(raw.condition ?? "", 180, "CONDITION"),
      ...(raw.links === undefined ? {} : {links:linksForDate(raw.links,date)}),
      ...(raw.visual === undefined ? {} : {visual:normalizeVisual(raw.visual)})
    };
    if (raw.outlook !== undefined) event.outlook = raw.outlook;
    return event;
  });
  events.sort((a, b) => a.date.localeCompare(b.date) ||
    (a.startAt || "z").localeCompare(b.startAt || "z") || a.id.localeCompare(b.id));
  const result = { streamer, timezone: "Asia/Seoul", notice, events };
  if(input.linksByDate !== undefined) {
    if(!input.linksByDate || typeof input.linksByDate!=='object' || Array.isArray(input.linksByDate) || Object.keys(input.linksByDate).length>1000)throw new Error('INVALID_LINK_DATES');
    result.linksByDate={};
    for(const [date,links] of Object.entries(input.linksByDate).sort(([a],[b])=>a.localeCompare(b))) {
      if(!validDate(date))throw new Error('INVALID_LINK_DATE');
      result.linksByDate[date]=linksForDate(links,date);
    }
    if(!Object.keys(result.linksByDate).length)delete result.linksByDate;
  }
  if (input.decorations !== undefined) {
    if (!input.decorations || typeof input.decorations !== 'object' || Array.isArray(input.decorations) || Object.keys(input.decorations).length > 36) throw new Error('INVALID_DECORATIONS');
    result.decorations = {};
    for (const [month, d] of Object.entries(input.decorations)) {
      if (!/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month) || !d || typeof d !== 'object') throw new Error('INVALID_DECORATIONS');
      const imageId = normalizeVisual({imageId:d.imageId}).imageId, theme = d.theme || 'orange';
      if (!ACCENTS[theme] || theme === 'auto') throw new Error('INVALID_DECORATIONS');
      result.decorations[month] = {title:string(d.title || '',80,'DECORATION_TITLE'),theme,imageId};
    }
  }
  if (input.inferredRestMode !== undefined) {
    if (input.inferredRestMode !== 'rest' && input.inferredRestMode !== 'likely_rest') throw new Error('INVALID_INFERRED_REST_MODE');
    result.inferredRestMode = input.inferredRestMode;
  }
  return result;
}


