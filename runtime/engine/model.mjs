import { coalesceRedundantScheduleEvents } from '../viewer/plan-view.js';
export { normalizeSchedule } from '../viewer/schedule-model.js';
export const BASE = "";

export const INITIAL_DRAFT = {
  streamer: "Creator",
  timezone: "Asia/Seoul",
  notice: "",
  events: []
};

export async function contentHash(schedule) {
  const bytes = new TextEncoder().encode(JSON.stringify(schedule));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function publicSchedule(row) {
  if (!row?.published_json) return null;
  const parsed = JSON.parse(row.published_json);
  if (parsed && Array.isArray(parsed.events)) {
    return { ...parsed, events: coalesceRedundantScheduleEvents(parsed.events, { foldPastTentative: false }) };
  }
  return parsed;
}

export function kstDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric",
    month: "2-digit", day: "2-digit" }).format(now);
}
