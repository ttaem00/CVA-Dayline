import { adjacentObservedDays as findEdges, isObservedDay, observedDates, staticRestDates } from './observed-days.js';

export function adjacentObservedDays(month, outcomes, loadMonth, today=kstDate(), onlyDate=null, adjacent) {
  return findEdges(month, outcomes, loadMonth, today, onlyDate, adjacent);
}

import { kstTodayDate as kstDate, addDaysIso } from './kst-date.js';

export { kstDate };

// A calendar date passing archives an announcement; it never proves a broadcast ended.

// Freshness depends on the last observation, not how long the stream has been open.
export function calendarLiveState({current, liveNow} = {}, now = Date.now()) {
  if (current ? current.status !== 'OPEN' : liveNow?.active !== true) return null;
  const checked = current?.checkedAtMs ?? liveNow?.checkedAtMs;
  if (!Number.isSafeInteger(checked) || now - checked > 300_000 || checked > now + 60_000) return null;
  const start = current?.openedAtMs ?? Date.parse(liveNow?.startAt);
  if (!Number.isSafeInteger(start) || start <= 0 || start > checked) return {startDate:'', startTime:''};
  const stamp = new Date(start + 9 * 3_600_000).toISOString();
  return {startDate:stamp.slice(0,10), startTime:stamp.slice(11,16)};
}

export function partitionPlans(events, today = kstDate()) {
  return {
    upcoming: events.filter(event => event.date >= today),
    past: events.filter(event => event.date < today)
  };
}

export function dayPlanView(events, records, today = kstDate()) {
  const {upcoming, past} = partitionPlans(events, today);
  return {upcoming, past, calendar: upcoming.length ? upcoming : records.length ? [] :
    past.filter(event=>eventKind(event)==='off' && event.status==='confirmed')};
}

// Observations describe actual outcomes; announcements remain untouched in details.
export function pastDayOutcome(events, records, date, today = kstDate(), observation = null,
  {hasCarryover = false, replayStarted = false, showEmptyPastRest = false} = {}) {
  if(date>=today)return null;

  const confirmedOff=events.some(event=>eventKind(event)==='off' && event.status==='confirmed');
  const observedBroadcast=observation?.status==='broadcast';
  const overnight=hasCarryover || Boolean(observedBroadcast && observation.overnight);
  if(observedBroadcast && observation.started===null && !observation.overnight && !records.length && !replayStarted){
    return {status:'broadcast',label:'방송 확인',details:'이날 방송이 진행됐지만 시작 시각은 확인되지 않았어요.',overnight};
  }
  if(records.length || observation?.started || (observedBroadcast && !observation.overnight)){
    const details=confirmedOff ? '이날 휴방 공지와 방송 기록이 모두 있어요.' : '이날 시작한 방송이 확인됐습니다.';
    return {status:'broadcast',label:'방송 있었음',details,overnight};
  }
  if(replayStarted){
    const details=confirmedOff ? '당시 휴방 공지가 있었지만, 공개 다시보기에서 이날 방송 시작이 확인됐어요.'
      : '공개 다시보기에서 이날 방송 시작을 확인했어요.';
    return {status:'broadcast',label:'방송 있었음',details,overnight};
  }

  let restDetails;
  if(confirmedOff)restDetails='휴방 공지가 확인됐어요.';
  else if(observation?.status==='observed_off')restDetails='정상 관측에서 이날 시작한 방송이 없었어요.';
  // An announced stream may have no archived VOD. Silence cannot cancel the notice.
  else if(events.some(event=>eventKind(event)==='broadcast' && event.status==='confirmed'))
    return {status:'unverified',label:'방송 미확인',details:'방송 예고는 있지만 실제 시작 기록은 확인되지 않았어요.',overnight};
  else if(showEmptyPastRest && (!observation || isObservedDay(observation) ||
          (observation.staticSource==='days' && observation.reason==='between_broadcasts')))
    restDetails='확인한 자료에 이 날짜의 방송 시작 기록이 없어 휴방으로 표시했어요.';
  if(restDetails)return {status:'off',label:'휴방',details:restDetails,overnight};

  if(overnight)return {status:'unverified',label:'방송 미확인',
    details:'이날 시작한 방송기록을 아직 확인하지 못했어요.',overnight};
  return events.length || observation ? {status:'unverified',label:'방송 미확인',
    details:'방송 여부를 확인할 자료가 충분하지 않아요.'} : null;
}

export function observedDateRange(outcomes) {
  const dates=observedDates(outcomes);
  const staticDates=staticRestDates(outcomes);
  const firstRecordedDate=Object.keys(outcomes||{}).find(date=>outcomes[date]?.firstRecordedDate===date);

  if(!staticDates && !firstRecordedDate && dates.length<2)return null;
  return {first:dates[0],last:dates.at(-1),observed:dates,...(firstRecordedDate ? {firstRecordedDate} : {}),
    ...(staticDates ? {staticDates} : {})};
}

const kstClock = new Intl.DateTimeFormat('en-GB', {
  timeZone:'Asia/Seoul', hour:'2-digit', minute:'2-digit', hourCycle:'h23'
});

export function carryoverEnd(date, endAt) {
  const end = Date.parse(endAt);
  const midnight = Date.parse(date+'T00:00:00+09:00');
  if (!(end > midnight)) return null;
  const endDay = kstDate(end);
  return {date:endDay, clock:kstClock.format(end), spansDay:endDay > date};
}

export function projectDayOutcome(events, dayRecords, date, monthRecords, observation,
  {today = kstDate(), links = [], restReady = false, restRange = null, observedOutlooks = null, evidenceOnly = false, live = null, inferredRestMode = 'rest'} = {}) {
  if(live && date===today){
    const {startDate,startTime,liveUrl}=live;
    const details=startDate && startDate<today
      ? (startDate===addDaysIso(today,-1) ? '전날부터' : startDate.slice(5).replace('-','/')+'부터')
      : startTime ? startTime+' 시작' : '';
    return {status:'live',label:'방송 중',details,startedToday:startDate===today,liveUrl};
  }
  // The viewer may know the stream ended before a replay is published.
  // Keep the broadcast on its start day, not the day the VOD appears.
  if(evidenceOnly && date<=today && !dayRecords.length && observation?.status==='broadcast'){
    const {startAt,endAt}=observation.ended || {};
    if(Date.parse(endAt)>Date.parse(startAt) && kstDate(Date.parse(startAt))===date){
      const start=kstClock.format(Date.parse(startAt)),end=kstClock.format(Date.parse(endAt));
      const endDay=kstDate(Date.parse(endAt));
      const prefix=endDay===date ? '' : endDay===addDaysIso(date,1) ? '다음 날 ' : endDay.slice(5).replace('-','/')+' ';
      return {status:'broadcast',label:'방송 종료',startedToday:date===today,
        clock:start,details:start+' 시작 · '+prefix+end+' 종료'};
    }
    if(date===today && !observation.started && !events.length && observation.carryovers?.length){
      const rows=observation.carryovers;
      const last=rows.reduce((a,b)=>Date.parse(a.endAt)>Date.parse(b.endAt)?a:b);
      const end=carryoverEnd(date,last.endAt);
      const label=last.date===addDaysIso(date,-1)?'전날 방송':'이전 방송';
      const started=Date.parse(last.startAt);
      if(end && !end.spansDay && Number.isFinite(started) && kstDate(started)===last.date && last.date<date)
        return {status:'continuation',label,clock:end.clock,overnight:true,
        details:label+'이 '+end.clock+'까지 이어졌어요.',overnightRecords:rows};
    }
  }
  // A CLOSE can lack the end timestamp. Keep the proven start until the replay arrives.
  const confirmedStart=evidenceOnly && !dayRecords.length && observation?.status==='broadcast' && observation.started===true;
  if(date>=today)return date===today && (observedOutlooks?.size || confirmedStart)
    ? {status:'broadcast',label:'방송 확인',details:'이날 시작한 방송이 확인됐어요.'} : null;
  const midnight=Date.parse(date+'T00:00:00+09:00');
  const candidates=observation?.carryovers?.length ? observation.carryovers : monthRecords;
  const overnightRecords=candidates.filter(record=>record.date<date && Date.parse(record.endAt)>midnight);
  const replayStarted=links.some(link=>{
    const replay=link.kind==='chzzk' || (link.kind==='youtube' && link.relation==='broadcast_replay');
    if(!replay || !link.archiveBroadcastStartAt)return false;
    const start=Date.parse(link.archiveBroadcastStartAt);
    return start>=midnight && start<midnight+86_400_000;
  });
  const outcome=pastDayOutcome(events,dayRecords,date,today,observation,{
    replayStarted,hasCarryover:overnightRecords.length>0,
    showEmptyPastRest:!evidenceOnly && restReady && (restRange?.staticDates
      ? restRange.staticDates.includes(date)
      : Boolean(observation || overnightRecords.length || (restRange && date>restRange.first && date<restRange.last)))
  });
  // Do not turn an upload, a failed fetch or an empty archive into confirmed time off.
  if(evidenceOnly && restReady && !events.length && !dayRecords.length &&
     !outcome?.overnight && (!outcome || outcome.status==='unverified') && !observation?.started){
    const context={overnight:false,overnightRecords};
    if(observation?.reason==='dated_replay' || links.some(link=>link.relation==='replay_hint')){
      return {...context,status:'replay_hint',label:'다시보기',details:'다시보기 정보에 이날이 방송일로 표시돼 있어요. 원방송 시각은 확인되지 않았어요.'};
    }
    const uploaded=links.some(link=>link.kind==='youtube' && link.relation==='upload');
    const nearStart=offset=>monthRecords.some(record=>record.date===addDaysIso(date,offset)) ||
      restRange?.observed?.includes(addDaysIso(date,offset));
    const before=nearStart(-1) || nearStart(-2);
    const after=nearStart(1)||nearStart(2);
    // A short gap bounded by broadcast records is a suggestion, never an observation.
    if((!observation && before && after) || observation?.reason==='between_broadcasts'){
      const label = inferredRestMode === 'likely_rest' ? '휴방 추정' : '휴방';
      return {...context,status:'likely_rest',label,
        details:'이날 새로 시작한 방송 기록이 없어요. 휴방 공지나 하루 전체 관측으로 확인된 날은 아니에요.'};
    }
    if(uploaded)return {...context,status:'no_record',label:'휴방 미확인',
      details:'영상이 공개된 날이에요. 이날 방송이 있었는지는 확인되지 않았어요.'};
    // No recording does not establish time off. Leave an entirely unloaded
    // month alone, including months outside the archive.
    if(restRange?.firstRecordedDate && date<restRange.firstRecordedDate)return null;
    if(monthRecords.some(r=>r.date?.slice(0,7)===date.slice(0,7))){
      return {...context,status:'no_record',label:'기록 없음',
        details:'이날 시작한 방송 기록을 찾지 못했어요. 휴방 여부는 확인되지 않았어요.'};
    }
  }
  if(evidenceOnly && outcome?.status==='unverified'){
    if(!outcome.overnight)return events.length ? {...outcome,status:'announcement',label:'지난 공지'} : null;
    const latest=overnightRecords.reduce((last,row)=>!last || Date.parse(row.endAt)>Date.parse(last.endAt) ? row : last,null);
    const label=latest && latest.date!==addDaysIso(date,-1) ? '이전 방송' : '전날 방송';
    const end=latest && carryoverEnd(date,latest.endAt);
    const clock=end && !end.spansDay ? end.clock : '';
    const details=clock ? label+'이 '+clock+'까지 이어졌어요.' : label+'이 이날까지 이어졌어요.';
    return {status:'continuation',label,details,clock,overnight:true,overnightRecords};
  }
  return outcome?.overnight ? {...outcome,overnightRecords} : outcome;
}

// Exact legacy off-air labels remain compatible; explicit kind takes precedence.
export function eventKind(event) {
  return event.kind ?? (/^(휴방|방송 쉬는 날)$/.test((event.title || '').trim()) ? 'off' : 'broadcast');
}

const GENERIC_TENTATIVE_TITLE_RE = /^(?:방송\s*미정|일정\s*미정|미정|방송\s*여부\s*미정)$/i;
const GENERIC_BROADCAST_TITLE_RE = /^(?:방송|생방송|개인\s*방송|정규\s*방송|방송\s*예정)$/i;
const EXTERNAL_MILESTONE_ON_OFF_DAY_RE = /(?:참가자|명단|로스터|라인업|대진표|팀\s*편성|조\s*추첨)\s*(?:공개|발표)$/i;

function normScheduleTitle(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .replace(/[\s·ㆍ・\-–—:：()[\]]+/g, ' ')
    .trim()
    .toLowerCase();
}

function appendUniqueDetailLine(target, noteText) {
  const clean = String(noteText || '').trim();
  if (!clean) return;
  const existing = String(target.details || '').trim();
  if (existing && existing.includes(clean)) return;
  target.details = existing ? `${existing}\n${clean}` : clean;
}

function mergeUniqueEventLinks(target, source) {
  const srcLinks = Array.isArray(source?.links) ? source.links : [];
  if (!srcLinks.length) return;
  const existing = Array.isArray(target.links) ? [...target.links] : [];
  const seen = new Set(existing.map((l) => `${l?.kind || ''}|${l?.url || ''}`));
  let added = false;
  for (const l of srcLinks) {
    if (!l?.url) continue;
    const key = `${l?.kind || ''}|${l.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    existing.push(l);
    added = true;
  }
  if (added) target.links = existing;
}

// Suppress redundant same-day generic/prefix tentative rows, resolve timeless
// confirmed off-day conflicts with non-stream milestone notices, and fold stale
// past-date timeless tentative placeholders into confirmed broadcast plans.
export function coalesceRedundantScheduleEvents(events = [], { today = kstDate(), foldPastTentative = true } = {}) {
  if (!Array.isArray(events) || !events.length) return [];
  const byDate = new Map();
  const passthrough = [];
  for (const rawEv of events) {
    if (!rawEv || typeof rawEv !== 'object') continue;
    const ev = { ...rawEv };
    if (eventKind(ev) !== 'off' && ev.status === 'tentative' && !ev.startAt
      && GENERIC_BROADCAST_TITLE_RE.test(String(ev.title || '').trim())) {
      ev.title = '방송 미정';
    }
    const dt = String(ev.date || '').trim();
    if (!dt) {
      passthrough.push(ev);
      continue;
    }
    if (!byDate.has(dt)) byDate.set(dt, []);
    byDate.get(dt).push(ev);
  }
  const out = [...passthrough];
  for (const [dt, dayList] of byDate.entries()) {
    const isPastDate = Boolean(today && /^\d{4}-\d{2}-\d{2}$/.test(dt) && dt < today);
    const offEvents = [];
    let broadcastEvents = [];
    for (const ev of dayList) {
      if (eventKind(ev) === 'off') offEvents.push(ev);
      else broadcastEvents.push(ev);
    }
    const isGenericTentative = (ev) => ev.status === 'tentative' && GENERIC_TENTATIVE_TITLE_RE.test(String(ev.title || '').trim());
    const isGenericBroadcast = (ev) => GENERIC_BROADCAST_TITLE_RE.test(String(ev.title || '').trim());
    const isSpecificBroadcast = (ev) => !GENERIC_TENTATIVE_TITLE_RE.test(String(ev.title || '').trim()) && !isGenericBroadcast(ev);

    const confirmedOff = offEvents.find((ev) => ev.status === 'confirmed');
    if (confirmedOff && broadcastEvents.length > 0) {
      const remainingBroadcasts = [];
      for (const ev of broadcastEvents) {
        const titleTrim = String(ev.title || '').trim();
        if (!ev.startAt && (isGenericTentative(ev) || isGenericBroadcast(ev) || EXTERNAL_MILESTONE_ON_OFF_DAY_RE.test(titleTrim))) {
          mergeUniqueEventLinks(confirmedOff, ev);
          if (EXTERNAL_MILESTONE_ON_OFF_DAY_RE.test(titleTrim)) {
            const extra = String(ev.details || '').trim();
            appendUniqueDetailLine(confirmedOff, extra ? `참고 일정 · ${titleTrim} — ${extra}` : `참고 일정 · ${titleTrim}`);
          }
          continue;
        }
        remainingBroadcasts.push(ev);
      }
      broadcastEvents = remainingBroadcasts;
    }

    out.push(...offEvents);
    if (broadcastEvents.length <= 1) {
      out.push(...broadcastEvents);
      continue;
    }

    const specific = broadcastEvents.filter(isSpecificBroadcast);
    const confirmedSpecific = specific.filter((ev) => ev.status === 'confirmed');
    const confirmed = broadcastEvents.filter((ev) => ev.status === 'confirmed');

    if (foldPastTentative && isPastDate && confirmed.length > 0) {
      const confirmedLead = confirmedSpecific.find((ev) => ev.startAt)
        || confirmed.find((ev) => ev.startAt)
        || confirmedSpecific[0]
        || confirmed[0];
      const leadNorm = normScheduleTitle(confirmedLead.title);
      const foldedPast = [];
      for (const ev of broadcastEvents) {
        if (ev !== confirmedLead && ev.status === 'tentative' && !ev.startAt) {
          mergeUniqueEventLinks(confirmedLead, ev);
          if (isSpecificBroadcast(ev)) {
            const evTitle = String(ev.title || '').trim();
            const evNorm = normScheduleTitle(evTitle);
            if (evNorm && (!leadNorm || !leadNorm.includes(evNorm))) {
              const extra = String(ev.details || '').trim();
              appendUniqueDetailLine(confirmedLead, extra ? `사전 미확정 예고 · ${evTitle} — ${extra}` : `사전 미확정 예고 · ${evTitle}`);
            }
          }
          continue;
        }
        foldedPast.push(ev);
      }
      broadcastEvents = foldedPast;
      if (broadcastEvents.length <= 1) {
        out.push(...broadcastEvents);
        continue;
      }
    }

    let kept = [];
    if (specific.length > 0) {
      const lead = confirmedSpecific.find((ev) => ev.startAt)
        || confirmedSpecific[0]
        || specific[0];
      for (const ev of broadcastEvents) {
        if (ev !== lead && (ev.status !== 'confirmed' || lead.status === 'confirmed') && (isGenericTentative(ev) || (isGenericBroadcast(ev) && !ev.startAt))) {
          mergeUniqueEventLinks(lead, ev);
          continue;
        }
        if (ev.status === 'tentative' && !ev.startAt && confirmedSpecific.length > 0) {
          const normEv = normScheduleTitle(ev.title);
          const prefixParent = normEv.length >= 2
            ? confirmedSpecific.find((c) => {
                const normC = normScheduleTitle(c.title);
                return normC.length >= 2 && (normEv === normC || normEv.startsWith(normC + ' ') || normC.startsWith(normEv + ' '));
              })
            : null;
          if (prefixParent) {
            mergeUniqueEventLinks(prefixParent, ev);
            continue;
          }
        }
        kept.push(ev);
      }
    } else if (confirmed.length > 0) {
      const lead = confirmed.find((ev) => ev.startAt) || confirmed[0];
      const seenGenericTitle = new Set();
      for (const ev of broadcastEvents) {
        if (isGenericTentative(ev)) {
          mergeUniqueEventLinks(lead, ev);
          continue;
        }
        if (isGenericBroadcast(ev) && ev.status === 'confirmed') {
          const k = `${String(ev.title || '').trim()}|${ev.startAt || ''}`;
          if (seenGenericTitle.has(k)) {
            mergeUniqueEventLinks(lead, ev);
            continue;
          }
          seenGenericTitle.add(k);
        }
        kept.push(ev);
      }
    } else {
      kept = broadcastEvents;
    }
    out.push(...kept);
  }
  out.sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || ''))
    || String(a.startAt || 'z').localeCompare(String(b.startAt || 'z'))
    || String(a.id || '').localeCompare(String(b.id || '')),
  );
  return out;
}

export function outlookLabel(event) {
  if (event.outlook === 'likely_off') return '휴방 가능성 높음';
  if (event.outlook === 'possible_off') return '휴방 가능성';
  return '';
}

export function observedOutlookIds(dayEvents, records = [], observation = null, links = []) {
  const broadcasts = dayEvents.filter(event => eventKind(event) === 'broadcast');
  const liveStart = observation?.liveStartAtMs;
  const replayStarts = links.filter(link => link.kind === 'chzzk' ||
    (link.kind === 'youtube' && link.relation === 'broadcast_replay'))
    .map(link => Date.parse(link.archiveBroadcastStartAt)).filter(Number.isFinite);
  const observed = new Set();
  for (const event of broadcasts) {
    if (!outlookLabel(event)) continue;
    const dayRecords = records.filter(record => record.date === event.date);
    const start = Date.parse(event.startAt);
    const explicitStarts = [liveStart, ...replayStarts].filter(time =>
      Number.isFinite(time) && kstDate(new Date(time)) === event.date);
    const exactStart = broadcasts.filter(other => other.startAt === event.startAt).length === 1 &&
      (explicitStarts.includes(start) || dayRecords.some(record => Date.parse(record.broadcastStartAt || record.startAt) === start));
    const exactTitle = broadcasts.filter(other => other.title === event.title).length === 1 &&
      dayRecords.some(record => record.title === event.title && (!Number.isFinite(start) || Date.parse(record.endAt) > start));
    // A record earlier in the day cannot resolve a separate later plan.
    const onlyPlanObserved = broadcasts.length === 1 && (Number.isFinite(start)
      ? explicitStarts.some(time => time >= start) || dayRecords.some(record => Date.parse(record.endAt) > start) ||
        (explicitStarts.includes(liveStart) && observation?.liveCheckedAtMs >= start)
      : observation?.started === true || dayRecords.length > 0 || explicitStarts.length > 0);
    if (exactStart || exactTitle || onlyPlanObserved) observed.add(event.id);
  }
  return observed;
}

export function nextBroadcast(events, now = new Date()) {
  const today = kstDate(now);
  return events.filter(event => eventKind(event) !== 'off' && !outlookLabel(event) && event.date >= today &&
    (!event.startAt || Date.parse(event.startAt) > now.getTime()))
    .sort((a,b) => a.date.localeCompare(b.date) || (a.startAt || '').localeCompare(b.startAt || '') ||
      Number(a.status === 'tentative') - Number(b.status === 'tentative') || a.id.localeCompare(b.id))[0] || null;
}

// An announced match time alone cannot establish the start of a personal stream.
export function isCompetition(event) {
  if (!event || eventKind(event) === 'off') return false;
  if (event.timeRole) return event.timeRole === 'competition';
  const note = [event.condition, event.details].filter(Boolean).join(' ');
  const context = (event.title || '') + ' ' + note;
  const contest = /대회|경기|챔피언십|풀리그|플레이오프|결승|토너먼트|컵(?:\s|$)|\bvs\.?\s/i.test(context);
  const separate = /방송\s*(?:편성|시각|시간|시작(?:\s*(?:시각|시간))?)(?:은|는|이|가)?\s*(?:당일\s*공지|미정|별도\s*공지)/.test(note);
  return contest && separate;
}
