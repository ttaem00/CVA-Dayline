import { projectBroadcastRecords } from './records.js';
import { setPublishedGameArtwork, setScheduleEventArtwork, visualFor, recordOverview } from './content.js';
import { kstDate, eventKind, isCompetition, outlookLabel, observedDateRange, projectDayOutcome } from './plan-view.js';
import { calendarVideoRelations } from './archive-client.js';

export { isCompetition };

const base = (globalThis.document?.querySelector('meta[name="dayline-base-path"]')?.content
  ?? globalThis.DAYLINE_CHANNEL_PACK?.streamer?.basePath ?? '').trim();
const api = (base === '/' ? '' : base.replace(/\/+$/, '')) + '/api/';
const cache = new Map();
const ttl = 30_000;

function getDataSource() {
  return globalThis.DaylineDataSource?.createDataSource
    ? globalThis.DaylineDataSource.createDataSource()
    : null;
}

function cachedCall(key, refresh, loader) {
  const prev = cache.get(key);
  if (prev && (prev.pending || (!refresh && Date.now() < prev.expires))) return prev.promise;
  const entry = { pending: true };
  entry.promise = Promise.resolve()
    .then(loader)
    .then(value => {
      entry.pending = false;
      entry.expires = Date.now() + ttl;
      return value;
    })
    .catch(error => {
      cache.delete(key);
      throw error;
    });
  cache.set(key, entry);
  return entry.promise;
}

function resource(path, refresh, parse) {
  return cachedCall('http:' + path, refresh, () =>
    fetch(api + path, { cache: 'no-store', signal: AbortSignal.timeout(6500) })
      .then(response => {
        if (!response.ok) throw new Error(path);
        return response.json();
      })
      .then(parse)
  );
}

const time = stamp => stamp?.slice(11, 16) || '';
function plan(event) {
  const off = eventKind(event) === 'off';
  return {
    title: event.title,
    image: off ? '' : visualFor(event).image,
    status: event.status,
    time: time(event.startAt),
    isCompetition: isCompetition(event),
    off,
    outlook: event.outlook || '',
    outlookLabel: outlookLabel(event),
    condition: event.condition || '',
    details: event.details || ''
  };
}

function checkRows(payload, field, month) {
  if ((month && payload?.month !== month) || !Array.isArray(payload?.[field])) throw new Error(field);
  return payload;
}

function byDate(rows) {
  const result = new Map();
  for (const row of rows) {
    if (!result.has(row.date)) result.set(row.date, []);
    result.get(row.date).push(row);
  }
  return result;
}

function replayStarts(videos) {
  const starts = [];
  for (const video of videos) {
    if (!video.broadcastStartAt || (video.playbackStatus && video.playbackStatus !== 'playable')) continue;
    const ms = Date.parse(video.broadcastStartAt);
    if (!Number.isFinite(ms)) continue;
    const kst = new Date(ms + 9 * 3600_000).toISOString();
    const date = kst.slice(0, 10);
    if (calendarVideoRelations(video).some(r => r.date === date && r.relation === 'broadcast_replay')) {
      starts.push({
        date,
        kind: video.platform,
        relation: 'broadcast_replay',
        archiveBroadcastStartAt: video.broadcastStartAt,
        time: time(kst),
        title: video.title
      });
    }
  }
  return byDate(starts.sort((a, b) => a.time.localeCompare(b.time)));
}

function statusFor(date, today, actual, outcome, lead, scheduleMissing) {
  if (actual || outcome?.status === 'broadcast') return 'broadcast';
  if (outcome?.status === 'off') return 'off';
  if (date < today) return 'unknown';
  if (!lead) return scheduleMissing ? 'unknown' : 'empty';
  if (lead.outlookLabel || lead.status !== 'confirmed') return 'tentative';
  return lead.off ? 'off' : 'confirmed';
}

export async function boardMonth(month, { today = kstDate(new Date()), refresh = false } = {}) {
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) throw new RangeError('Invalid month');
  const ds = getDataSource();
  const isStatic = ds?.mode === 'static-json';
  const query = '?month=' + month;
  const requests = {
    schedule: ds
      ? cachedCall('ds:schedule', refresh, () => ds.fetchSchedule().then(p => checkRows(p?.schedule, 'events')))
      : resource('schedule', refresh, p => checkRows(p?.schedule, 'events')),
    artwork: ds
      ? cachedCall('ds:artwork', refresh, () => ds.fetchGameArtwork().then(p => checkRows(p, 'games').games))
      : resource('game-artwork', refresh, p => checkRows(p, 'games').games),
    records: ds
      ? cachedCall('ds:records:' + month, refresh, () =>
          ds.fetchRecords(month).then(p => {
            const { records } = checkRows(p, 'records', month);
            return {
              records: projectBroadcastRecords(records),
              complete: records.length < 2000 && p.complete !== false && !p.truncated && !p.partial
            };
          })
        )
      : resource('records' + query, refresh, p => {
          const { records } = checkRows(p, 'records', month);
          return {
            records: projectBroadcastRecords(records),
            complete: records.length < 2000 && p.complete !== false && !p.truncated && !p.partial
          };
        }),
    observations: isStatic
      ? Promise.resolve({ month, days: [] })
      : resource('observations' + query, refresh, p => checkRows(p, 'days', month)),
    archive: ds
      ? cachedCall('ds:archive:' + month, refresh, () => ds.fetchArchiveMonth(month).then(p => checkRows(p, 'items', month)))
      : resource('archive/month' + query, refresh, p => checkRows(p, 'items', month))
  };
  const keys = Object.keys(requests);
  const replies = await Promise.allSettled(Object.values(requests));
  const failures = keys.filter((_, i) => replies[i].status === 'rejected');
  const data = Object.fromEntries(keys.map((key, i) => [key, replies[i].value]));
  const schedule = data.schedule || { events: [], linksByDate: {} };
  const observations = data.observations || { days: [] };
  const records = data.records?.records || [];
  const items = data.archive?.items || [];
  const videos = items.filter(i => i.kind === 'video' && i.video).map(i => i.video);
  const outcomes = Object.fromEntries(observations.days.map(row => [row.date, row]));
  const restRange = observedDateRange(outcomes);
  const restReady = !!(data.schedule && data.records?.complete && !isStatic && data.observations &&
    data.archive && !data.archive.nextCursor);
  if (data.artwork?.length) setPublishedGameArtwork(data.artwork);
  if (data.schedule) setScheduleEventArtwork(schedule.events);
  const agenda = byDate(schedule.events.filter(event => event.date?.startsWith(month + '-')));
  const sessions = byDate(records);
  const replays = replayStarts(videos);
  const days = {};
  const [year, number] = month.split('-').map(Number);
  const count = new Date(Date.UTC(year, number, 0)).getUTCDate();
  for (let i = 1; i <= count; i++) {
    const date = month + '-' + String(i).padStart(2, '0');
    const events = agenda.get(date) || [];
    const used = sessions.get(date) || [];
    const links = replays.get(date) || [];
    const plans = events.map(plan).sort((a, b) =>
      Number(b.status === 'confirmed') - Number(a.status === 'confirmed') ||
      (a.time || 'z').localeCompare(b.time || 'z'));
    const lead = plans[0];
    const outcome = projectDayOutcome(events, used, date, records, outcomes[date], { today, restReady, restRange, links });
    const actual = used.length || links.length;
    const status = statusFor(date, today, actual, outcome, lead, !data.schedule);
    const overview = used.length ? recordOverview(used, events) : null;
    const games = (overview?.contents || []).map(row => ({
      name: row.label,
      image: row.image,
      start: time(row.at),
      nextDay: row.at?.slice(0, 10) > date
    }));
    const planned = status === 'confirmed' || status === 'tentative';
    const title = status === 'off' ? '휴방' : planned ? lead.title :
      overview?.primary?.label || games[0]?.name || links[0]?.title || '';
    days[date] = {
      date,
      status,
      title,
      start: time(used[0]?.startAt) || links[0]?.time || '',
      end: time(used.at(-1)?.endAt),
      nextDay: !!used.length && used.at(-1).endAt.slice(0, 10) > date,
      eventTime: lead?.time || '',
      isCompetition: lead?.isCompetition || false,
      image: overview?.primary?.image || (planned ? lead.image : ''),
      games,
      plans
    };
  }
  return { days, videos, failures, schedule, records, observations, items, restReady };
}
