// Compare completed sessions, not calendar occupancy. A stream that started
// yesterday can cover the morning without accounting for an evening session.
const MINUTE = 60_000;
const matches = (a,b) => Math.abs(Date.parse(a)-Date.parse(b)) <= 3*MINUTE;
function overlaps(a,b) {
  return matches(a.startAt,b.startAt) ||
    (Date.parse(a.startAt)<Date.parse(b.endAt) && Date.parse(b.startAt)<Date.parse(a.endAt));
}

function keywords(title) {
  return (title.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)||[])
    .filter(word=>!/^(\d+|오늘|내일|방송|방송시간|저녁|오후|오전|예정|공지|시작|시청|함께|같이|시청자|따로|방송일정|같이보기|따로보기|입중계|중계|상영회|예고|방송예고|방송예정|다시보기|오뱅|미정|예상|결승|준결승|결승전|예선|경기|리그|대회|시리즈|후기|감상|정주행|극장판|영화|애니|오늘의|정규|저녁방송|방송합니다|합방|저스트|채팅|토크|게임|[0-9]+[화기시분])$/u.test(word));
}

function watched(line) {
  return !/[?？]|못\s*봤|안\s*봤|취소|휴방|했으면|보고\s*싶|다른\s*방|유튜브|다시보기/.test(line)
    && /잘\s*봤|다\s*봤|같이\s*봤|같이\s*보[고다니]|같이\s*보기.*(?:재밌|재미있)|상영회.*(?:봤|재밌|재미있)|방송.*(?:봤|재밌|재미있)|오래\s*봤/.test(line);
}

// A discussion, an upload, an announcement or a day-level category cannot
// establish a new start in isolation. Never store participant text.
export function reviewConfirms(title, reviews, chat) {
  const topics=keywords(title);
  return topics.length>0 && topics.every(topic=>{
    const about = text => typeof text==='string' && text.normalize('NFKC').toLowerCase().includes(topic) && watched(text);
    return reviews.some(about) && chat.some(text=>about(text) && /어제|어젯/.test(text));
  });
}

export function reconcileHistory({dates, sessions, categories, records, events, reviews={}, chats={}, now}) {
  const accepted=[], pending=[];
  for(const date of dates){
    const day=Date.parse(date+'T00:00:00+09:00');
    if(!Number.isFinite(day)||day+86400000>now)continue;
    const plans=events.filter(e=>e.date===date && e.status==='confirmed');
    const off=plans.some(e=>e.kind==='off');
    const announcements=plans.filter(e=>e.kind==='broadcast');
    const coverage=categories[date]||[];
    const local=records.filter(r=>r.date===date);
    const overnight=[...records,...sessions].some(r=>r.date<date && (Date.parse(r.endAt)>day ||
      (r.continuedNextDay && Date.parse(r.date+'T00:00:00+09:00')===day-86400000)));
    // A timed independent session and an activity trace are stronger than a
    // scheduled rest day. Keep its notice, even when a broadcast took place.
    for(const row of sessions.filter(s=>s.date===date)){
      const start=Date.parse(row.startAt), end=Date.parse(row.endAt);
      if(!Number.isFinite(start)||!Number.isFinite(end)||start<day||start>=day+86400000||
         end>now||end-start<MINUTE||end-start>48*60*MINUTE||!row.title?.trim()||
         row.title.length>500||!coverage.length||local.some(r=>r.clockKnown===false)||
         records.some(r=>overlaps(row,r))||accepted.some(r=>overlaps(row,r)))continue;
      accepted.push({date,title:row.title,category:row.category||'',startAt:row.startAt,endAt:row.endAt,
        startApproximate:true,proof:'session+activity'});
    }
    if(accepted.some(s=>s.date===date)||local.length||off||announcements.length!==1)continue;
    const title=announcements[0].title;
    if(overnight||!coverage.length||!reviewConfirms(title,reviews[date]||[],chats[date]||[])){
      pending.push({date,overnight});
      continue;
    }
    const boundary=date+'T00:00:00+09:00';
    accepted.push({date,title:title.replace(/\s*(예고|예정)$/u,'').trim()||title,category:'',
      startAt:boundary,endAt:boundary,clockKnown:false,durationKnown:false,proof:'notice+activity+review+chat'});
  }
  return {accepted,pending};
}
