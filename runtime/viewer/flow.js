import { hasRecordRange, recordStartLabel } from './record-clock.js';
import { recordSegmentVisual } from './content.js';

function node(tag, cls, value) {
  const element = document.createElement(tag);
  element.className = cls;
  if (value) element.textContent = value;
  return element;
}

// Reuse the history and visual resolver from each DAYLINE record, including earlier months.
export function flowEvents(record,history,visual){
  if (!hasRecordRange(record)) return [];
  const first=Date.parse(record.startAt);
  const labels={start:'방송 시작',content:'콘텐츠 확인',title:'방송 제목 변경',change:'콘텐츠 변경 확인',end:'방송 종료'};
  const point=(at,kind)=>({at,kind,label:labels[kind],time:at===record.startAt ? recordStartLabel(record) : at.slice(11,16),
    nextDay:at.slice(0,10)>record.startAt.slice(0,10),
    offsetSeconds:Math.floor((Date.parse(at)-first)/1000)});
  let previousContent='',previousTitle='';
  const events=[point(record.startAt,'start')];
  for(const row of history){
    const identity=row.content+'|'+(row.category||'');
    const changed=previousContent && previousContent!==identity;
    const titleChanged=row.title!==previousTitle;
    const kind=!previousContent?'content':changed?'change':titleChanged?'title':'content';
    const segment=recordSegmentVisual(record,row,visual);
    events.push({...point(row.at,kind),name:segment.label,title:row.title,titleChanged,
      image:segment.preferredImage||segment.image,fallback:segment.image,tags:row.tags||[]});
    previousContent=identity;
    previousTitle=row.title;
  }
  events.push(point(record.endAt,'end'));
  return events;
}

function elapsedCaption({kind,offsetSeconds}) {
  if (kind === 'start') return '시작';
  if (offsetSeconds < 60) return offsetSeconds ? `+${offsetSeconds}초` : '시작 직후';
  const minutes = Math.floor(offsetSeconds/60);
  const h = Math.floor(minutes/60);
  return `+${h ? h+'시간' : ''}${minutes%60 ? minutes%60+'분' : ''}`;
}

const flowPaths = {
  content: 'M8.4 5.5h7.2c3 0 4.1 1.7 4.8 4.4l1.3 6.4c.6 3.1-2.5 4.6-4.6 2.3l-2.1-2.4H9l-2.1 2.4c-2.1 2.3-5.2.8-4.6-2.3l1.3-6.4c.7-2.7 1.8-4.4 4.8-4.4ZM6 11h4m-2-2v4m6.4-1.1h.2m2.4-2h.2',
  title: 'M14.5 5.5l4 4M4 20l4.7-1.1L20 7.6a2 2 0 0 0 0-2.8l-.8-.8a2 2 0 0 0-2.8 0L5.1 15.3 4 20Zm8 0h8',
  moon: 'M20.7 14.1A9 9 0 0 1 9.9 3.3a9 9 0 1 0 10.8 10.8Z'
};

function flowIcon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'dl-symbol');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', flowPaths[name]);
  svg.append(path);
  return svg;
}

function activityLabel(event) {
  const group = node('span', 'timeline-kind');
  const add = (kind, text) => {
    const label = node('span', 'dl-kind-' + kind, text);
    label.prepend(flowIcon(kind));
    group.append(label);
  };
  if (event.kind === 'change' && event.titleChanged) {
    add('content', '콘텐츠 변경');
    add('title', '제목 변경');
  } else {
    add(event.kind === 'title' ? 'title' : 'content', event.label);
  }
  return group;
}

function eventClock(event, vod) {
  const vodStartMs = vod?.start ? Date.parse(vod.start) : NaN;
  const eventAtMs = event?.at ? Date.parse(event.at) : NaN;
  const seconds = (Number.isFinite(vodStartMs) && Number.isFinite(eventAtMs))
    ? Math.floor((eventAtMs - vodStartMs) / 1000)
    : event.offsetSeconds;
  const seek = vod && event.kind !== 'end' && Number.isInteger(seconds) &&
    seconds >= 0 && seconds < vod.durationSeconds;
  const clock = node(seek ? 'a' : 'span', 'timeline-clock dl-clock');
  const time = node('time', 'dl-time', event.time);
  time.dateTime = event.at;
  const elapsed=elapsedCaption(event);
  if (seek) {
    const label = event.kind === 'change' && event.titleChanged ? '콘텐츠 및 방송 제목 변경' : event.label;
    const meaning = [event.nextDay && '다음날',event.time,elapsed,label,event.name].filter(Boolean).join(' ');
    clock.href = vod.url + '?currentTime=' + seconds;
    clock.target = '_blank';
    clock.rel = 'noopener noreferrer';
    clock.setAttribute('aria-label', meaning + '부터 치지직 다시보기 열기 · 새 탭');
    clock.title = meaning + '부터 재생';
  }
  clock.append(time,node('span','timeline-elapsed',elapsed));
  return clock;
}

function timelineRow(event, vod, repeatedTitle) {
  const kind={start:'start',end:'end',change:'transition',content:'observation',title:'observation'}[event.kind];
  const row = node('li', 'timeline-point timeline-'+kind+' dl-segment dl-'+event.kind);
  const dot = node('span', 'timeline-node');
  dot.setAttribute('aria-hidden', 'true');
  const copy = node('div', 'timeline-copy');
  if (!event.name) {
    copy.append(node('strong', '', event.label));
  } else {
    const caption = node('div', 'timeline-event-heading');
    const image = node('img', 'content-image');
    const cleanImg = typeof event.image === 'string' ? event.image.trim() : '';
    const cleanFb = typeof event.fallback === 'string' ? event.fallback.trim() : '';
    image.alt = '';
    if (!cleanImg && !cleanFb) {
      image.removeAttribute?.('src');
      image.hidden = true;
    } else {
      const initial = cleanImg || cleanFb;
      if (/^https?:\/\//i.test(initial)) image.referrerPolicy = 'no-referrer';
      image.addEventListener('error', () => {
        if (cleanImg && cleanFb && image.getAttribute('src') === cleanImg && cleanFb !== cleanImg) image.src = cleanFb;
        else { image.removeAttribute?.('src'); image.hidden = true; }
      });
      image.src = initial;
    }
    const text = node('div', '');
    const titleOnly = event.kind === 'title' && event.title;
    text.append(activityLabel(event),node('strong', '', titleOnly || event.name));
    if(titleOnly) text.append(node('span','timeline-content-context',event.name));
    caption.append(image, text);
    copy.append(caption);
    if (!titleOnly && event.titleChanged && event.title && !repeatedTitle) {
      copy.append(node('p', 'timeline-original-title', event.title));
    }
    if (event.tags.length) {
      const tags = node('div', 'record-tag-row timeline-seg-tags');
      for (const tag of event.tags) tags.append(node('span', 'record-tag-pill', '#' + tag));
      copy.append(tags);
    }
  }
  row.append(eventClock(event, vod), dot, copy);
  return row;
}

const dayTitle=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',month:'long',day:'numeric',weekday:'long'});
export function appendTimeline(card,record,history,visual,vod){
  card.classList.add('dl-session');
  if (!hasRecordRange(record)) return;
  const disclosure=node('details','record-history-details dl-history');
  const summary=node('summary','','방송 흐름');
  const list=node('ol','record-content-timeline flow-timeline dl-flow');
  list.setAttribute('role','list');
  list.setAttribute('aria-label','방송 흐름');
  let date=record.startAt.slice(0,10);
  const events=flowEvents(record,history,visual);
  for (const event of events){
    const next=event.at.slice(0,10);
    if(next!==date){
      date=next;
      const boundary=node('li','timeline-date');
      const dateLabel=node('span','dl-daybreak',dayTitle.format(new Date(event.at))+' · 자정 이후');
      dateLabel.prepend(flowIcon('moon'));
      boundary.append(dateLabel);
      list.append(boundary);
    }
    // A single unchanged title is already visible in the replay above.
    const duplicate=history.length===1 && event.title && event.title.trim()===vod?.title?.trim();
    list.append(timelineRow(event,vod,duplicate));
  }
  disclosure.append(summary,list);
  card.querySelector('.record-card-body').append(disclosure);
}

export function linkSummary(card, vod) {
  const group = card.querySelector('.day-summary-links');
  if (!group) return;
  const links = group.querySelectorAll('.public-summary-link');
  for (const link of links) {
    const badge = link.querySelector('.platform-badge');
    if (badge && !badge.querySelector('img')) {
      const icon = node('img', 'dl-cva');
      icon.src = './assets/cva-color.svg';
      icon.alt = '';
      badge.prepend(icon);
    }
    const title = link.querySelector('strong');
    if (title && vod?.title && title.textContent.replace(/[?!]/g,'')===vod.title.replace(/[?!]/g,'')) {
      title.classList.add('dl-same-title');
      link.title = title.textContent;
    }
    link.classList.add('dl-report');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', 'CVA 요약 보기 · ' + (title?.textContent || '방송 요약') + ' · 새 탭');
  }
  if (group.querySelector('.dl-report')) {
    group.classList.add('dl-summaries');

  }
}


