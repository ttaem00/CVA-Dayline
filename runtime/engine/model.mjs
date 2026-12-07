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
  return row?.published_json ? JSON.parse(row.published_json) : null;
}

export function kstDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric",
    month: "2-digit", day: "2-digit" }).format(now);
}
