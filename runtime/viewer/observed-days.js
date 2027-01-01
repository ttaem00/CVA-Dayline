export function isObservedDay(day) {
  return day?.status==='observed_off' || day?.started===true ||
    (day?.status==='broadcast' && (!day.overnight || day.started===false));
}

export function observedDates(outcomes) {
  return Object.keys(outcomes||{}).filter(date=>isObservedDay(outcomes[date])).sort();
}

// Extend only a populated month's exposed edges, never through an empty month.
// Keep the extra dates out of the cached response and never follow a second hop.
export async function adjacentObservedDays(month,outcomes,loadMonth,today,onlyDate=null) {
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
    const snapshot=await loadMonth(neighbor).catch(()=>null);
    const days=snapshot?.outcomes;
    const edge=observedDates(days).filter(date=>date.startsWith(neighbor+'-') && date<=today).at(side<0?-1:0);
    if(edge)edges[edge]=days[edge];
  }));
  return edges;
}
