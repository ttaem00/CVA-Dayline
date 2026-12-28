// A calendar date passing archives an announcement; it never proves a broadcast ended.
export function kstDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
}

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
  else if(showEmptyPastRest)
    restDetails='확인한 자료에 이 날짜의 방송 시작 기록이 없어 휴방으로 표시했어요.';
  if(restDetails)return {status:'off',label:'휴방',details:restDetails,overnight};

  if(overnight)return {status:'unverified',label:'방송 미확인',
    details:'이날 시작한 방송기록을 아직 확인하지 못했어요.',overnight};
  return events.length || observation ? {status:'unverified',label:'방송 미확인',
    details:'방송 여부를 확인할 자료가 충분하지 않아요.'} : null;
}

export function observedDateRange(outcomes) {
  const dates=Object.keys(outcomes||{}).sort();
  return dates.length>1 ? {first:dates[0],last:dates.at(-1)} : null;
}

export function projectDayOutcome(events, dayRecords, date, monthRecords, observation,
  {today = kstDate(), links = [], restReady = false, restRange = null, observedOutlooks = null} = {}) {
  if(date>=today)return date===today && observedOutlooks?.size
    ? {status:'broadcast',label:'방송 확인',details:'이날 시작한 방송이 확인됐어요.'} : null;
  const midnight=Date.parse(date+'T00:00:00+09:00');
  const overnightRecords=observation?.carryovers?.length ? observation.carryovers :
    monthRecords.filter(record=>record.date<date && Date.parse(record.endAt)>midnight);
  const replayStarted=links.some(link=>{
    const replay=link.kind==='chzzk' || (link.kind==='youtube' && link.relation==='broadcast_replay');
    if(!replay || !link.archiveBroadcastStartAt)return false;
    const start=Date.parse(link.archiveBroadcastStartAt);
    return start>=midnight && start<midnight+86_400_000;
  });
  const outcome=pastDayOutcome(events,dayRecords,date,today,observation,{
    replayStarted,hasCarryover:overnightRecords.length>0,
    showEmptyPastRest:restReady && Boolean(events.length || observation || overnightRecords.length ||
      (restRange && date>restRange.first && date<restRange.last))
  });
  return outcome?.overnight ? {...outcome,overnightRecords} : outcome;
}

// Exact legacy off-air labels remain compatible; explicit kind takes precedence.
export function eventKind(event) {
  return event.kind ?? (/^(휴방|방송 쉬는 날)$/.test((event.title || '').trim()) ? 'off' : 'broadcast');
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
