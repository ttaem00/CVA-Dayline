export function isObservedDay(day) {
  return day?.status==='observed_off' || day?.started===true ||
    (day?.status==='broadcast' && (!day.overnight || day.started===false));
}

export function observedDates(outcomes) {
  return Object.keys(outcomes||{}).filter(date=>isObservedDay(outcomes[date])).sort();
}

// A confirmed date uses a zero-width KST day marker. Neither an upload date
// nor an older unverified timestamp is enough evidence for a broadcast.
function confirmedDateOnly(row) {
  return row.clockKnown === false && !row.uploadDateInferred &&
    row.startAt === row.date + 'T00:00:00+09:00' && row.startAt === row.endAt;
}

export function carriesIntoDay(record, date, midnight) {
  if (!record.date || record.date >= date || record.uploadDateInferred) return false;
  if (record.clockKnown !== false) return Date.parse(record.endAt) > midnight;
  return confirmedDateOnly(record) && record.continuedNextDay === true &&
    Date.parse(record.startAt) + 86_400_000 === midnight;
}

// Static exports have no observation endpoint. Publication dates are not starts.
export function recordedStarts(month, { records, days, complete }, kstDate) {
  const exported=Array.isArray(days);
  const outcomes=exported ? observationSnapshot(month,{days}).outcomes : {};
  if(days!==undefined && !exported)complete=false;
  if(complete)for(const row of records){
    if(row.uploadDateInferred || !row.date?.startsWith(month+'-'))continue;
    if(row.clockKnown===false && !confirmedDateOnly(row))continue;
    const start=Date.parse(row.startAt);
    if(!Number.isFinite(start) || kstDate(new Date(start))!==row.date)continue;
    const day={...outcomes[row.date],status:'broadcast',started:true};
    delete day.reason;
    outcomes[row.date]=day;
  }
  for(const date of Object.keys(outcomes)){
    outcomes[date]={...outcomes[date],staticSource:exported ? 'days' : 'records'};
  }
  // The exporter already considers both neighboring months, including replay hints.
  return {outcomes,complete,adjacent:exported ? [] : undefined};
}

// Static month exports make explicit gap decisions. Only older files without
// days need a local fallback, bounded by the same seven-day start interval.
export function staticRestDates(outcomes) {
  const rows=Object.keys(outcomes||{});
  const source=outcomes?.[rows[0]]?.staticSource;
  if(!source)return null;
  if(source==='days')return rows.filter(date=>outcomes[date].reason==='between_broadcasts');
  const starts=rows.filter(date=>outcomes[date].started===true).sort();
  const inferred=[], dayMs=86_400_000;
  for(let i=1;i<starts.length;i++){
    const previous=Date.parse(starts[i-1]), next=Date.parse(starts[i]);
    if(next-previous>7*dayMs)continue;
    for(let ms=previous+dayMs;ms<next;ms+=dayMs)
      inferred.push(new Date(ms).toISOString().slice(0,10));
  }
  return inferred;
}

export function observationSnapshot(month, payload) {
  const outcomes={};
  for(const day of payload.days){
    if(typeof day?.date==='string' && day.date.startsWith(month+'-'))outcomes[day.date]=day;
  }
  const complete=payload.complete!==false && !payload.partial && !payload.truncated;
  return {outcomes,complete,adjacent:payload.adjacent};
}

// Extend only a populated month's exposed edges, never through an empty month.
// Keep the extra dates out of the cached response and never follow a second hop.
export async function adjacentObservedDays(month,outcomes,loadMonth,today,onlyDate=null,adjacent) {
  const dates=observedDates(outcomes).filter(date=>date.startsWith(month+'-') && date<=today);
  if(!dates.length)return {};
  const [year,number]=month.split('-').map(Number);
  const last=new Date(Date.UTC(year,number,0)).toISOString().slice(0,10);
  const sides=[];
  // Explicit gaps already have an answer (unverified). Look for blank dates only.
  const candidates=onlyDate ? [onlyDate] : Array.from({length:Number(last.slice(-2))},
    (_,index)=>month+'-'+String(index+1).padStart(2,'0'));
  const blanks=candidates.filter(date=>date<today && !outcomes[date]);
  if(blanks.some(date=>date<dates[0]))sides.push(-1);
  if(last<today && blanks.some(date=>date>dates.at(-1)))sides.push(1);
  const edges={};
  await Promise.all(sides.map(async side=>{
    const neighbor=new Date(Date.UTC(year,number-1+side,1)).toISOString().slice(0,7);
    // An array, including [], answers the boundary query in the same response.
    const snapshot=Array.isArray(adjacent)
      ? observationSnapshot(neighbor,{days:adjacent})
      : await loadMonth(neighbor).catch(()=>null);
    if(!snapshot || snapshot.complete===false)return;
    const days=snapshot.outcomes;
    const edge=observedDates(days).filter(date=>{
      if(!date.startsWith(neighbor+'-') || date>today || days[date].status==='unverified')return false;
      const ms=Date.parse(date+'T00:00:00Z');
      return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10)===date;
    }).at(side<0?-1:0);
    if(edge)edges[edge]=days[edge];
  }));
  return edges;
}
