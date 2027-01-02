import { compareDayRecords, hasRecordRange, recordStartLabel, segmentStartLabel } from './record-clock.js';
import { coalesceRestartSplitRecords, projectBroadcastRecords } from './records.js';
import { setPublishedGameArtwork, setScheduleEventArtwork, visualFor, recordOverview } from './content.js';
import { kstDate, eventKind, isCompetition, outlookLabel, observedDateRange, projectDayOutcome, coalesceRedundantScheduleEvents } from './plan-view.js';
import { calendarVideoRelations } from './archive-client.js';
import { adjacentObservedDays, observationSnapshot, recordedStarts } from './observed-days.js';

export { isCompetition };

const base = (globalThis.document?.querySelector('meta[name="dayline-base-path"]')?.content
  ?? globalThis.DAYLINE_CHANNEL_PACK?.streamer?.basePath ?? '').trim();
const api = (base === '/' ? '' : base.replace(/\/+$/, '')) + '/api/';
const cache = new Map();
const ttl = 30_000;
const CORPUS_TTL = 300_000;
let lastCorpusRevision = '';

function getDataSource() {
  return globalThis.DaylineDataSource?.createDataSource
    ? globalThis.DaylineDataSource.createDataSource()
    : null;
}

function cachedCall(key, refresh, loader, entryTtl = ttl) {
  const prev = cache.get(key);
  if (prev && (prev.pending || (!refresh && Date.now() < prev.expires))) return prev.promise;
  const entry = { pending: true };
  entry.promise = Promise.resolve()
    .then(loader)
    .then(value => {
      entry.pending = false;
      entry.expires = Date.now() + entryTtl;
      return value;
    })
    .catch(error => {
      cache.delete(key);
      throw error;
    });
  cache.set(key, entry);
  return entry.promise;
}

function hasFreshCorpusEntry(key) {
  const prev = cache.get(key);
  return Boolean(prev && !prev.pending && Date.now() < prev.expires);
}

function readCachedRevision() {
  try {
    return globalThis.sessionStorage?.getItem?.('dayline:corpusRevision')
      || globalThis.localStorage?.getItem?.('dayline:corpusRevision')
      || '';
  } catch {
    return '';
  }
}

function resource(path, refresh, parse, entryTtl = ttl) {
  return cachedCall('http:' + path, refresh, () =>
    fetch(api + path, { cache: 'no-store', signal: AbortSignal.timeout(6500) })
      .then(response => {
        if (!response.ok) throw new Error(path);
        const rev = response.headers?.get?.('X-Corpus-Revision') || '';
        if (rev) lastCorpusRevision = rev;
        return response.json();
      })
      .then(parse),
    entryTtl
  );
}

export function fetchLiveObservations(month, { refresh = false } = {}) {
  return resource('observations?month=' + month, refresh, p => checkRows(p, 'days', month), ttl);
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
  const isCurrentOrFutureMonth = month >= today.slice(0, 7);
  const scheduleKey = ds ? 'ds:schedule' : 'http:schedule';
  const artworkKey = ds ? 'ds:artwork' : 'http:game-artwork';
  const recordsKey = ds ? 'ds:records:' + month : 'http:records' + query;
  const archiveKey = ds ? 'ds:archive:' + month : 'http:archive/month' + query;

  const loadSchedule = () => ds
    ? cachedCall(scheduleKey, refresh, () => ds.fetchSchedule().then(p => {
        const rev = readCachedRevision() || p?.corpusRevision || '';
        if (rev) lastCorpusRevision = rev;
        return checkRows(p?.schedule, 'events');
      }), ttl)
    : resource('schedule', refresh, p => checkRows(p?.schedule, 'events'), ttl);
  const loadObs = (forceObs) => isStatic
    ? Promise.resolve({ month, days: [] })
    : fetchLiveObservations(month, { refresh: forceObs });
  const loadArtwork = (forceCorpus) => ds
    ? cachedCall(artworkKey, forceCorpus, () => ds.fetchGameArtwork().then(p => checkRows(p, 'games').games), CORPUS_TTL)
    : resource('game-artwork', forceCorpus, p => checkRows(p, 'games').games, CORPUS_TTL);
  const loadRecords = (forceCorpus, requestedMonth = month) => ds
    ? cachedCall('ds:records:' + requestedMonth, forceCorpus, () =>
        ds.fetchRecords(requestedMonth).then(p => {
          const { records, days } = checkRows(p, 'records', requestedMonth);
          return {
            days,
            records: coalesceRestartSplitRecords(projectBroadcastRecords(records)),
            complete: records.length < 2000 && p.complete !== false && !p.truncated && !p.partial
          };
        }),
        CORPUS_TTL
      )
    : resource('records' + query, forceCorpus, p => {
        const { records } = checkRows(p, 'records', month);
        return {
          records: coalesceRestartSplitRecords(projectBroadcastRecords(records)),
          complete: records.length < 2000 && p.complete !== false && !p.truncated && !p.partial
        };
      }, CORPUS_TTL);
  const loadArchive = (forceCorpus) => ds
    ? cachedCall(archiveKey, forceCorpus, () => ds.fetchArchiveMonth(month).then(p => checkRows(p, 'items', month)), CORPUS_TTL)
    : resource('archive/month' + query, forceCorpus, p => checkRows(p, 'items', month), CORPUS_TTL);

  let keys;
  let replies;
  const canGateByRevision = refresh && Boolean(lastCorpusRevision)
    && hasFreshCorpusEntry(artworkKey) && hasFreshCorpusEntry(recordsKey) && hasFreshCorpusEntry(archiveKey);
  if (canGateByRevision) {
    const prevRev = lastCorpusRevision;
    const [schedRes, obsRes] = await Promise.allSettled([loadSchedule(), loadObs(isCurrentOrFutureMonth)]);
    const corpusChanged = !lastCorpusRevision || lastCorpusRevision !== prevRev;
    const [artRes, recRes, arcRes] = await Promise.allSettled([
      loadArtwork(corpusChanged),
      loadRecords(corpusChanged),
      loadArchive(corpusChanged),
    ]);
    keys = ['schedule', 'artwork', 'records', 'observations', 'archive'];
    replies = [schedRes, artRes, recRes, obsRes, arcRes];
  } else {
    const requests = {
      schedule: loadSchedule(),
      artwork: loadArtwork(refresh),
      records: loadRecords(refresh),
      observations: loadObs(refresh),
      archive: loadArchive(refresh)
    };
    keys = Object.keys(requests);
    replies = await Promise.allSettled(Object.values(requests));
  }
  const failures = keys.filter((_, i) => replies[i].status === 'rejected');
  const data = Object.fromEntries(keys.map((key, i) => [key, replies[i].value]));
  const schedule = data.schedule || { events: [], linksByDate: {} };
  const cleanScheduleEvents = coalesceRedundantScheduleEvents(schedule.events || []);
  const cleanSchedule = { ...schedule, events: cleanScheduleEvents };
  const observations = data.observations || { days: [] };
  const records = data.records?.records || [];
  const items = data.archive?.items || [];
  const videos = items.filter(i => i.kind === 'video' && i.video).map(i => i.video);
  const snapshot = isStatic && data.records
    ? recordedStarts(month, data.records, kstDate)
    : observationSnapshot(month, observations);
  const { outcomes } = snapshot;
  const restReady = !!(data.schedule && data.records?.complete && data.observations && snapshot.complete &&
    data.archive && !data.archive.nextCursor && !data.archive.partial &&
    !data.archive.truncated && data.archive.complete !== false);
  const loadNeighbor = async neighbor => isStatic
    ? recordedStarts(neighbor, await loadRecords(false, neighbor), kstDate)
    : observationSnapshot(neighbor, await fetchLiveObservations(neighbor));
  const edges = restReady
    ? await adjacentObservedDays(month, outcomes, loadNeighbor, today, null, snapshot.adjacent)
    : {};
  const restRange = observedDateRange({ ...outcomes, ...edges });
  if (data.artwork?.length) setPublishedGameArtwork(data.artwork);
  if (data.schedule) setScheduleEventArtwork(cleanScheduleEvents);
  const agenda = byDate(cleanScheduleEvents.filter(event => event.date?.startsWith(month + '-')));
  const sessions = byDate(records);
  const replays = replayStarts(videos);
  const uploads = new Set();
  for (const video of videos) {
    if (video.platform !== 'youtube' || !Array.isArray(video.relations) ||
        video.withdrawn || video.playbackStatus === 'withdrawn') continue;
    for (const link of calendarVideoRelations(video)) {
      if (link.relation === 'upload') uploads.add(link.date);
    }
  }
  const days = {};
  const [year, number] = month.split('-').map(Number);
  const count = new Date(Date.UTC(year, number, 0)).getUTCDate();
  for (let i = 1; i <= count; i++) {
    const date = month + '-' + String(i).padStart(2, '0');
    const events = agenda.get(date) || [];
    const used = (sessions.get(date) || []).sort(compareDayRecords);
    const showRange = used.length > 0 && used.every(hasRecordRange);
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
      start: segmentStartLabel(used, row.at),
      nextDay: row.at?.slice(0, 10) > date
    }));
    const planned = status === 'confirmed' || status === 'tentative';
    const title = status === 'off' ? '휴방' : planned ? lead.title :
      overview?.primary?.label || games[0]?.name || links[0]?.title || '';
    days[date] = {
      date,
      status,
      title,
      hasUpload: uploads.has(date) || !!cleanSchedule.linksByDate?.[date]?.some(link =>
        link.kind === 'youtube' && link.relation === 'upload'),
      start: used.length ? recordStartLabel(used[0]) : links[0]?.time || '',
      end: showRange ? time(used.at(-1).endAt) : '',
      nextDay: showRange && used.at(-1).endAt.slice(0, 10) > date,
      eventTime: lead?.time || '',
      isCompetition: lead?.isCompetition || false,
      image: overview?.primary?.image || (planned ? lead.image : ''),
      games,
      plans
    };
  }
  return { days, videos, failures, schedule: cleanSchedule, records, observations, items, restReady, restRange, outcomes };
}
