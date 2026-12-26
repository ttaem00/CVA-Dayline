import { openDay } from './render.js';
import { boardMonth } from './board-data.js';
import { calendarArchiveLinks, loadCalendarArchive } from './dayline.js';
import { kstDate, observedDateRange, projectDayOutcome, calendarLiveState } from './plan-view.js';

const pack = globalThis.DAYLINE_CHANNEL_PACK?.streamer || {};
const isStaticMode = (document.querySelector('meta[name="dayline-data-mode"]')?.getAttribute('content') || '').trim() === 'static-json';
const rawBase = (document.querySelector('meta[name="dayline-base-path"]')?.content ?? pack.basePath ?? '').trim();
const apiRoot = (rawBase === '/' ? '' : rawBase.replace(/\/+$/, '')) + '/api/';

async function from(name) {
  const response = await fetch(apiRoot + name, { cache: 'no-store' });
  if (!response.ok) throw Error(name);
  return response.json();
}

export async function cafeMonth(m, today) {
  const data = await boardMonth(m, { today });
  const { schedule, records, observations, items, failures } = data;
  const linked = await loadCalendarArchive(m, schedule, records, failures.includes('archive') ? undefined : items);
  const dayOutcomes = Object.fromEntries(observations.days.map(o => [o.date, o]));
  const live = !isStaticMode && today === kstDate(new Date()) && m === today.slice(0, 7) ? calendarLiveState(observations) : null;
  const options = { dayOutcomes, live, restReady: data.restReady && linked, restRange: observedDateRange(dayOutcomes) };
  return { ...data, options };
}

let intent = 0;
window.openScheduleDate = async (date, button) => {
  const request = ++intent;
  const m = date.slice(0, 7), today = kstDate();
  try {
    const { schedule, records, options } = await cafeMonth(m, today);
    if (request !== intent) return;
    const events = schedule.events.filter(e => e.date === date);
    const broadcasts = records.filter(r => r.date === date);
    const links = calendarArchiveLinks(schedule.linksByDate, m)[date] || [];
    const { live, dayOutcomes, restReady, restRange } = options;
    const outcome = date === today && live
      ? { status: 'live', label: '방송 중', details: live.startDate === date ? live.startTime + ' 시작' : '전날부터' }
      : projectDayOutcome(events, broadcasts, date, records, dayOutcomes[date], { links, restReady, restRange });
    openDay(date, events, broadcasts, links, button, outcome);
  } catch (error) {
    console.error(error);
    const note = document.createElement('p');
    note.role = 'status';
    note.textContent = '방송 기록을 불러오지 못했어요. 전체 달력에서 다시 확인해 주세요.';
    document.querySelector('#week')?.append(note);
  }
};

function resolveLiveUrl() {
  const raw = pack.links?.chzzkUrl;
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') return parsed.href;
    } catch {}
  }
  return pack.channelId && /^[0-9a-f]{32}$/i.test(pack.channelId)
    ? `https://chzzk.naver.com/live/${pack.channelId}`
    : '';
}

async function air() {
  if (isStaticMode || document.hidden || kstDate(new Date()) !== kstDate()) return;
  const b = document.querySelector('#live-now-banner');
  if (!b) return;
  const state = await from('observations?month=' + kstDate().slice(0, 7)).then(data => calendarLiveState(data)).catch(() => null);
  window.refreshWeekStatus?.(state);
  b.hidden = !state;
  if (state) {
    const liveUrl = resolveLiveUrl();
    b.replaceChildren();
    const badge = document.createElement('b');
    badge.className = 'live-now-badge';
    badge.textContent = '● 지금 생방송 중';
    b.append(badge);
    if (liveUrl) {
      const link = document.createElement('a');
      link.className = 'live-now-link';
      link.href = liveUrl;
      link.rel = 'noopener noreferrer';
      link.target = '_blank';
      link.textContent = '치지직에서 보기 ↗';
      b.append(link);
    }
  }
}

if (!isStaticMode) {
  air();
  setInterval(air, 60000);
  document.addEventListener('visibilitychange', air);
}
