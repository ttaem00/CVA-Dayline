import { compareDayRecords, hasRecordRange, recordStartLabel } from './record-clock.js';
import { appendTimeline } from './flow.js';
import { skinCalendar, selectCalendarDate, motionReduced } from './cells.js';
import { visualFor, recordContents, recordHistoryFor, recordOverview, recordSegmentVisual, usesGenericGameArtwork, setScheduleEventArtwork, enrichRecordWithDayPlan } from './content.js';
import { kstDate, partitionPlans, dayPlanView, eventKind, isCompetition, observedOutlookIds, outlookLabel, projectDayOutcome, coalesceRedundantScheduleEvents } from './plan-view.js';
import { replayFor, enhanceVideoLink, groupRecordLinks, decorateDayPanel, requestCalendarDate, calendarArchiveLinks, appendPublicSummaries, archiveDayPreview, archiveUploadPreview, archiveRecordThumbnail, cancelCalendarDateOpening } from './dayline.js';
import { setYouTubeThumbnailSources } from './archive-client.js';
const dateFormat = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "long"
});
const shortDateFormat = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", month: "long", day: "numeric"
});
const timeFormat = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", hour: "numeric", minute: "2-digit", hour12: true
});
const weekdays = ["일", "월", "화", "수", "목", "금", "토"];

function el(name, className = "", text = "") {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function eventTime(event) {
  if(eventKind(event) === 'off') return '방송 쉬는 날';
  if(!event.startAt) return '시간 미정';
  return (outlookLabel(event) ? '기존 예정 ' : '') + timeFormat.format(new Date(event.startAt));
}

function titleForDate(date) {
  return dateFormat.format(new Date(date + "T12:00:00+09:00"));
}

function artworkImage(source, className, preferred = null) {
  const cleanPreferred = typeof preferred === 'string' ? preferred.trim() : '';
  const cleanSource = typeof source === 'string' ? source.trim() : '';
  const initial = cleanPreferred || cleanSource;
  const image = el('img', className);
  image.alt = ''; image.loading = 'lazy'; image.decoding = 'async';
  if (!initial) {
    image.removeAttribute?.('src');
    image.hidden = true;
    return image;
  }
  if (cleanPreferred || /^https?:\/\//i.test(cleanSource)) image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => {
    if (cleanPreferred && image.getAttribute('src') === cleanPreferred && cleanSource && cleanSource !== cleanPreferred) {
      image.src = cleanSource;
    } else {
      image.removeAttribute?.('src');
      image.hidden = true;
    }
  });
  image.src = initial;
  return image;
}
function contentImage(item, privateImages = false) {
  return artworkImage(visualFor(item,privateImages).image, 'content-image');
}
function representativeRecordImage(records, visual, className) {
  const replay = usesGenericGameArtwork(visual)
    ? archiveRecordThumbnail(records, visual.category) : null;
  return artworkImage(visual.image, className, replay);
}
function contentLabel(item) {
  const visual = visualFor(item); return el('span','content-label tone-'+visual.tone, visual.label+' · '+visual.type);
}
const replayGroupHeading='이날 방송의 다시보기';

export function relatedLinkGroups(links = []) {
  return [
    ['이날 업로드한 영상',links.filter(link=>link.kind==='youtube' && link.relation==='upload')],
    ['이날 방송의 편집본',links.filter(link=>link.kind==='youtube' && link.relation==='broadcast_edit')],
    [replayGroupHeading,links.filter(link=>link.kind==='chzzk' || link.kind==='youtube' && link.relation==='broadcast_replay')],
    ['영상 · 날짜 관계 미확인',links.filter(link=>link.kind==='youtube' && !link.relation)],
    ['일정 원문',links.filter(link=>link.kind==='cafe')]
  ].filter(([,selected])=>selected.length);
}
function viewerAssetUrl(file) {
  const prefix = typeof location !== 'undefined'
    && /\/(?:admin|studio|period|timeline|meet|collab)(?:\/|$)/.test(location.pathname || '')
    ? '../assets/'
    : './assets/';
  return prefix + file;
}
function appendLinks(target, links = [], {dateDetail=false} = {}) {
  const buildLinkAnchor = (heading, link) => {
    const source=({youtube:'YouTube',chzzk:'치지직',cafe:'네이버 카페'})[link.kind];
    const name=link.label || ({youtube:'영상 보기',chzzk:'방송 다시보기',cafe:'일정 원문'})[link.kind];
    const anchor=el('a','related-link related-link-'+link.kind);
    const icon=el('img','related-link-icon');
    icon.src=viewerAssetUrl(link.kind==='cafe'?'naver.svg':link.kind+'-icon.png');
    icon.alt='';
    icon.setAttribute('aria-hidden','true');
    const publication=link.publishedOn?' · 업로드 '+link.publishedOn:'';
    const copy=el('span','related-link-copy');copy.append(el('span','related-link-source',source+publication),el('strong','related-link-title',name));
    const arrow=el('span','related-link-arrow','↗');arrow.setAttribute('aria-hidden','true');anchor.append(icon,copy,arrow);
    anchor.href=link.url;anchor.dataset.relation=link.relation||'';anchor.target='_blank';anchor.rel='noopener noreferrer';
    enhanceVideoLink(anchor,link);
    const duration=anchor.querySelector('.related-link-duration')?.getAttribute('aria-label');
    const title=anchor.querySelector('.related-link-title').textContent;
    anchor.setAttribute('aria-label',[heading,source+publication,title,duration,'새 탭'].filter(Boolean).join(' · '));
    anchor.addEventListener('click',event=>event.stopPropagation());
    return anchor;
  };
  for (const [groupHeading, selected] of relatedLinkGroups(links)) {
    const heading=dateDetail && groupHeading===replayGroupHeading ? '날짜에 연결된 다시보기' : groupHeading;
    const group=el('div','related-links'), label=el('strong','related-links-label',heading);
    group.append(label);
    const isReplayGroup = groupHeading === replayGroupHeading;
    const primaryLinks = isReplayGroup ? selected.filter(link => !link.isRestartFragment) : selected;
    const fragmentLinks = isReplayGroup ? selected.filter(link => link.isRestartFragment) : [];
    const mainList = (isReplayGroup && !primaryLinks.length) ? selected : primaryLinks;
    const foldedList = (isReplayGroup && primaryLinks.length) ? fragmentLinks : [];
    for (const link of mainList) group.append(buildLinkAnchor(heading, link));
    if (foldedList.length) {
      const details = el('details', 'related-links-fragments');
      details.append(el('summary', '', `짧은 재시작 다시보기 ${foldedList.length}편 보기`));
      for (const link of foldedList) details.append(buildLinkAnchor(heading, link));
      group.append(details);
    }
    target.append(group);
  }
}
function broadcastNotice(event, archived = false) {
  const item = el('li', 'broadcast-notice');
  item.id = 'event-' + event.id;
  item.append(el('h4', 'status-chip outlook', (archived ? '당시 ' : '') + outlookLabel(event)));
  if (event.condition) item.append(el('p', 'notice-condition', event.condition));
  const previous = el('p', 'notice-previous', '기존 예정 · ' + event.title);
  if (event.startAt) {
    const time = el('time', '', timeFormat.format(new Date(event.startAt)));
    time.dateTime = event.startAt;
    previous.append(el('span', '', ' · '), time);
  }
  item.append(previous);
  appendLinks(item, event.links);
  return item;
}

function eventCard(event, privateImages = false, archived = false) {
  if(eventKind(event) === 'off') {
    const item=el('li','event-card off');item.id='event-'+event.id;
    item.append(el('span','badge status-chip '+(event.status==='tentative'?'tentative':'off'),archived?'지난 휴방 공지':event.status==='tentative'?'휴방 미정':'휴방'),el('h4','','방송 쉬는 날'));
    if(event.details)item.append(el('p','event-details',event.details));
    if(event.condition)item.append(el('p','condition','조건 · '+event.condition));
    appendLinks(item,event.links);
    return item;
  }
  const item = el("li", "event-card " + event.status + ' tone-' + visualFor(event).tone);
  item.id = "event-" + event.id;
  const top = el("div", "event-top");
  const outlook = outlookLabel(event);
  const badge = el("span", "badge " + event.status,
    archived ? (outlook ? '당시 ' + outlook : '지난 공지') : outlook || (event.status === 'confirmed' ? '확정' : '미확정'));
  const time = el("time", "event-time", eventTime(event));
  if (event.startAt) time.dateTime = event.startAt;
  top.append(badge, time);
  item.append(contentImage(event,privateImages),top,contentLabel(event), el("h4", "", event.title));
  if (event.details) item.append(el("p", "event-details", event.details));
  if (event.condition) item.append(el("p", "condition", "조건 · " + event.condition));
  appendLinks(item,event.links);
  return item;
}

function detailGroup(events, status, title, privateImages, archived = false) {
  const group = el("section", "detail-group");
  group.append(el("h3", "", title));
  const list = el("ol", "event-list");
  for (const event of events.filter((item) => item.status === status)) {
    const wrapper = el("li", "day-event");
    wrapper.append(el("p", "day-label", titleForDate(event.date)));
    const cardList = el("ul", "single-event-list");
    cardList.append(eventCard(event,privateImages,archived));
    wrapper.append(cardList);
    list.append(wrapper);
  }
  if (!list.children.length) group.append(el("p", "empty-state", "이 달에는 해당 일정이 없습니다."));
  else group.append(list);
  return group;
}

function recordRange(record) {
  if (!hasRecordRange(record)) return recordStartLabel(record);
  const startDate=record.startAt.slice(0,10),endDate=record.endAt.slice(0,10);
  const delta=Math.round((Date.parse(endDate)-Date.parse(startDate))/86400000);
  const nextDay = delta===1 ? '다음날 ' : delta>1 ? endDate.slice(5).replace('-','/')+' ' : '';
  return recordStartLabel(record) + "–" + nextDay + record.endAt.slice(11, 16);
}

function effectiveRecordTitle(record, visual) {
  const isPlaceholder = t => /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보)$/.test(String(t || '').trim());
  const raw = String(record?.title || '').trim();
  if (raw && !isPlaceholder(raw)) return record.title;
  return visual?.displayName
    || (record?.changes || []).map(c => String(c?.title || '').trim()).find(t => t && !isPlaceholder(t))
    || visual?.label
    || record?.title
    || '';
}

function recordCard(record, privateImages = false, dayEvents = []) {
  record = enrichRecordWithDayPlan(record, dayEvents);
  const visual=visualFor(record,privateImages),item=el('li','record-card tone-'+visual.tone),recTitle=effectiveRecordTitle(record,visual);
  item.dataset.recordId=record.id;
  if(record.source)item.dataset.recordSource=record.source;
  const timeLabel = recordRange(record);
  item.append(privateImages ? artworkImage(visual.image,'content-image') : representativeRecordImage([record],visual,'content-image'),
    el('div','record-card-body'));
  item.lastChild.append(el('h4','record-content-title',visual.label),el('span',record.uploadDateInferred ? 'badge tentative' : 'badge actual',record.uploadDateInferred ? '추정' : '완료'),el('time','record-time',timeLabel),
    el('span','content-label',recordHistoryFor(record).length ? '콘텐츠 '+new Set(recordContents(record).map(row=>row.key==='game'?row.key+':'+row.category:row.key)).size+'종' : visual.type));
  if(record.clockKnown===false && record.continuedNextDay) item.lastChild.append(el('p','quiet','다음 날까지 이어진 방송이에요.'));
  const history=recordHistoryFor(record);
  const historyShowsTitle=hasRecordRange(record) && history.length>1 && history.some(row=>row.title===recTitle);
  if(recTitle && recTitle!==visual.label && !historyShowsTitle && !(record.links || []).some(link=>link.label===recTitle))item.lastChild.append(el('p','record-title',recTitle));
  if(Array.isArray(record.tags) && record.tags.length){
    const tagRow=el('div','record-tag-row');
    for(const t of record.tags.slice(0,8)){tagRow.append(el('span','record-tag-pill','#'+t));}
    item.lastChild.append(tagRow);
  }
  const isViewerPreviewCard = (typeof location !== 'undefined' && new URLSearchParams(location.search || '').get('viewer') === '1')
    || (document?.querySelector?.('meta[name="dayline-viewer-only"]')?.getAttribute('content') || '').trim() === 'true';
  const isLoopbackCard = typeof location !== 'undefined' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  const cardDataMode = (document?.querySelector?.('meta[name="dayline-data-mode"]')?.getAttribute('content') || '').trim();
  if (!isViewerPreviewCard && isLoopbackCard && cardDataMode === 'local-api') {
    const bKey = record.broadcastId || (/^[1-9]\d{0,19}$/.test(String(record.id || '')) && record.source === 'chzzk_vod' ? `chzzk:${record.id}` : `record:${record.source || 'manual'}:${record.id}`);
    const editBtn = el('a', 'record-edit-jump', '✏️ 이 방송 편집');
    editBtn.href = `./studio/?tab=curation&broadcast=${encodeURIComponent(bKey)}`;
    if (document?.documentElement?.dataset?.widget === '1') {
      editBtn.target = '_blank';
      editBtn.rel = 'noopener noreferrer';
    }
    item.lastChild.append(editBtn);
  }
  appendLinks(item.lastChild,record.links);
  appendTimeline(item,record,history,visual,replayFor(record));
  return item;
}
function dateLinksList(linksByDate, month) {
  const section=el('section','date-links-list');section.append(el('h3','','날짜별 영상 · 일정 원문'));
  for(const date of Object.keys(linksByDate).filter(date=>date.startsWith(month) && linksByDate[date].length).sort().reverse()) {
    const day=el('div','date-links-day');day.append(el('h4','day-label',titleForDate(date)));appendLinks(day,linksByDate[date]);section.append(day);
  }
  return section;
}

export function removeClosedDialog(dialog) {
  // Resolve the native action immediately; retain only its visual exit frame.
  const animated = CSS.supports('overlay','auto') && CSS.supports('transition-behavior','allow-discrete');
  if (!animated) { dialog.remove(); return; }
  const timer = setTimeout(() => dialog.remove(), 240);
  dialog.addEventListener('transitionend', event => {
    if (event.target === dialog && event.propertyName === 'transform') {
      clearTimeout(timer); dialog.remove();
    }
  });
}
let panelOrigin=null;
export function closeDayPanel(restoreFocus=false) {
  const panel=document.querySelector('#day-details-dialog');if(!panel)return;
  const origin=panelOrigin;
  const finish=()=>{if(!panel.isConnected)return;panel.close();panel.remove();
    document.querySelector('.calendar-stage')?.classList.remove('day-panel-open');
    if(restoreFocus && origin?.isConnected)origin.focus({preventScroll:true});panelOrigin=null;};
  if(restoreFocus && panel.animate && !motionReduced() && !panel.dataset.closing){
    panel.dataset.closing='true';panel.inert=true;
    const mobile=panel.matches(':modal');
    const animation=panel.animate([{opacity:1,transform:'none'},{opacity:0,transform:mobile?'translateY(12px)':'translateX(10px)'}],{duration:160,easing:'ease-out',fill:'forwards'});
    animation.finished.then(finish,finish);
  }else finish();
}
export function openDay(date, events, records, links=[], origin=document.activeElement, outcome=null, searchSelection=null, observedOutlooks=null) {
  events = coalesceRedundantScheduleEvents(events);
  ({records,links}=groupRecordLinks(records,links));
  records.sort(compareDayRecords);
  if(document.querySelector('#day-details-dialog')?.dataset.closing)closeDayPanel();
  panelOrigin=origin;
  let dialog=document.querySelector('#day-details-dialog');
  const fresh=!dialog;
  if(fresh){dialog=el('dialog','day-details-dialog day-panel');dialog.id='day-details-dialog';dialog.setAttribute('aria-labelledby','day-details-title');}
  dialog.replaceChildren();dialog.dataset.date=date; if(searchSelection)dialog.dataset.fromSearch='true';
  const heading=el('div','dialog-heading'),title=el('h2','',titleForDate(date));title.id='day-details-title';
  const close=el('button','dialog-close');close.type='button';close.setAttribute('aria-label','상세 일정 닫기');close.addEventListener('click',()=>closeDayPanel(true));
  const cross=document.createElementNS('http://www.w3.org/2000/svg','svg');
  cross.setAttribute('viewBox','0 0 24 24');cross.setAttribute('aria-hidden','true');cross.setAttribute('focusable','false');
  const stroke=document.createElementNS('http://www.w3.org/2000/svg','path');
  stroke.setAttribute('d','M6 6l12 12M18 6L6 18');stroke.setAttribute('stroke','currentColor');stroke.setAttribute('stroke-width','2');stroke.setAttribute('stroke-linecap','round');
  cross.append(stroke);close.append(cross);
  heading.append(title,close);dialog.append(heading);
  const content=el('div','day-panel-content');dialog.append(content);
  if(searchSelection?.exact&&!searchSelection.id)content.append(el('p','quiet','검색한 방송 회차를 확인하지 못했어요. 이날의 전체 기록을 표시합니다.'));
  if(outcome){
    if(outcome.status==='live'){
      const liveRow=el('div','day-live-summary');
      liveRow.append(el('strong','',outcome.label));
      if(outcome.details)liveRow.append(el('span','',outcome.details));
      const href=document.querySelector('#live-now-banner .live-now-link')?.href
        || document.querySelector('.cafe #header a[data-live-channel]')?.href;
      if(href){
        const watch=el('a','','방송 보러가기 ↗');
        watch.href=href;watch.target='_blank';watch.rel='noopener noreferrer';
        liveRow.append(watch);
      }
      content.append(liveRow);
    }else if(!records.length)content.append(el('h3','',outcome.label));
    const conflict=outcome.status==='broadcast' && events.some(event=>eventKind(event)==='off' && event.status==='confirmed');
    if(outcome.status!=='live' && (conflict || !records.length))content.append(el('p','quiet',outcome.details));
  }
  const {upcoming, past}=partitionPlans(events);
  const superseded=event=>observedOutlooks?.has(event.id) ||
    (outcome?.startedToday && eventKind(event)==='off');
  const active=upcoming.filter(event=>!superseded(event));
  const notices=active.filter(outlookLabel);
  const pending=active.filter(event=>!outlookLabel(event));
  const announcements=[...past,...upcoming.filter(superseded)];
  if(records.length){content.append(el('h3','archive-section-label','방송 기록'));const list=el('ol','day-detail-list');records.forEach(r=>list.append(recordCard(r,false,events)));content.append(list);}
  if(outcome?.overnight){
    const section=el('div','overnight-details');
    const carryovers=outcome.overnightRecords||[];
    const previousDay=new Date(Date.parse(date+'T00:00:00Z')-86_400_000).toISOString().slice(0,10);
    if(!carryovers.length)section.append(el('p','','이전 날짜에 시작한 방송이 이날까지 이어졌어요.'));
    for(const original of carryovers){
      const prefix=original.date===previousDay?'전날 방송':'이전 방송';
      const ending=original.endAt?.slice(0,10);
      const endLabel=original.clockKnown===false || !ending ? '이날'
        : (ending!==date?titleForDate(ending)+' ':'')+original.endAt.slice(11,16);
      const originalDay=shortDateFormat.format(new Date(original.date+'T12:00:00+09:00'));
      const jump=el('button','overnight-origin',originalDay+' 기록 보기 →');
      jump.type='button';jump.addEventListener('click',()=>requestCalendarDate(original.date));
      section.append(el('p','',prefix+'이 '+endLabel+'까지 이어졌어요.'),jump);
    }
    content.append(section);
  }
  if(notices.length){
    content.append(el('h3','','방송 공지'));
    const list=el('ul','day-detail-list');
    notices.forEach(event=>list.append(broadcastNotice(event)));
    content.append(list);
  }
  if(pending.length){content.append(el('h3','','예정 일정'));const list=el('ul','day-detail-list');pending.forEach(e=>list.append(eventCard(e)));content.append(list);}
  const noticeUrls=new Set(notices.flatMap(event=>(event.links || []).filter(link=>link.kind==='cafe').map(link=>link.url)));
  appendLinks(content,links.filter(link=>link.kind!=='cafe' || !noticeUrls.has(link.url)),{dateDetail:true});
  appendPublicSummaries(content,date);
  if(announcements.length){
    if(!records.length && !outcome)content.append(el('p','empty-state','지난 날짜의 공지입니다. 실제 방송기록은 아직 확인되지 않았어요.'));
    const archive=el('details','past-announcements');archive.append(el('summary','','당시 일정 공지 · '+announcements.length+'개'));
    const list=el('ul','day-detail-list');announcements.forEach(event=>list.append(outlookLabel(event) ? broadcastNotice(event,true) : eventCard(event,false,true)));archive.append(list);content.append(archive);
  }
  if(!events.length && !records.length && !links.length && !outcome)content.append(el('p','empty-state',date>=kstDate()?'아직 등록된 방송 일정이 없어요.':'확인된 방송기록이 없어요. 휴방으로 확정된 날짜는 아닙니다.'));
  const isViewerPreviewDay = (typeof location !== 'undefined' && new URLSearchParams(location.search || '').get('viewer') === '1')
    || (document?.querySelector?.('meta[name="dayline-viewer-only"]')?.getAttribute('content') || '').trim() === 'true';
  const isLoopback = typeof location !== 'undefined' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  const dataMode = (document?.querySelector?.('meta[name="dayline-data-mode"]')?.getAttribute('content') || '').trim();
  if (!isViewerPreviewDay && isLoopback && dataMode === 'local-api') {
    const studioJump = el('a', 'widget-day-edit-link', '✏️ 이 날짜 일정 추가·편집 ↗');
    studioJump.href = `./studio/?tab=plans&date=${encodeURIComponent(date)}`;
    if (document?.documentElement?.dataset?.widget === '1') {
      studioJump.target = '_blank';
      studioJump.rel = 'noopener noreferrer';
    }
    content.append(studioJump);
  }
  if(fresh){
    const stage=document.querySelector('.calendar-stage');stage.append(dialog);stage.classList.add('day-panel-open');
    dialog.addEventListener('cancel',event=>{event.preventDefault();closeDayPanel(true);});
    dialog.addEventListener('click',event=>{if(event.target!==dialog)return;const bounds=dialog.getBoundingClientRect();if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)closeDayPanel(true);});
    const controller=new AbortController();
    document.addEventListener('keydown',event=>{if(event.key==='Escape' && !dialog.matches(':modal')){event.preventDefault();closeDayPanel(true);}},{signal:controller.signal});
    dialog.addEventListener('close',()=>controller.abort(),{once:true});
    dialog.showModal();
  }else if (!motionReduced()) {
    content.animate?.([{opacity:.6},{opacity:1}],{duration:160,easing:'ease-out'});
  }
  dialog.dispatchEvent(new CustomEvent('dayline:day-panel-rendered', { bubbles: true }));
  decorateDayPanel(dialog,{date,records,links,events,contents:records.map(recordContents)});
  const originalPost=content.querySelector(':scope > .related-links:has(.related-link-cafe)');
  const pastGroup=content.querySelector('details.past-announcements');
  if(pastGroup && originalPost)pastGroup.querySelector('summary').after(originalPost);
  if(pastGroup?.querySelector('.related-link-cafe')){
    const mark=el('img','naver-stamp');
    mark.src=viewerAssetUrl('naver.svg');
    mark.alt='';
    const summary=pastGroup.querySelector('summary');
    summary.setAttribute('aria-label','네이버 카페 · '+summary.textContent);
    summary.prepend(mark);
  }
  for(const badge of content.querySelectorAll('.public-summary-link .platform-badge:not(:has(img))')){
    const logo=el('img','dl-cva');
    logo.src=viewerAssetUrl('cva-color.svg');
    logo.alt='';
    badge.prepend(logo);
  }
  const matches = pending.filter(event => event.startAt && isCompetition(event) && Number.isFinite(Date.parse(event.startAt)));
  if (matches.length) {
    const times = matches.map(event => event.title + ' · ' + timeFormat.format(new Date(event.startAt)) +
      (event.status === 'confirmed' ? ' 대회 시작' : ' 대회 시작 예정(미확정)'));
    const note = el('p', 'match-time-note', times.join(' / ') + '. 개인 방송 시작 시간은 당일 공지를 확인해 주세요.');
    const liveRow = content.querySelector('.day-live-summary');
    if (liveRow) liveRow.after(note);
    else content.prepend(note);
  }
  if(document.body?.classList?.contains('home')){
    const pager=el('nav','detail-pager');
    pager.setAttribute('aria-label','인접한 날짜');
    for(const delta of [-1,1]){
      const sibling=new Date(Date.parse(date+'T00:00:00Z')+delta*86400000).toISOString().slice(0,10);
      const jump=el('button','',delta<0?'‹  전날':'다음 날  ›');
      jump.disabled=!/^20\d{2}-/.test(sibling);
      jump.addEventListener('click',()=>window.openScheduleDate ? window.openScheduleDate(sibling) : requestCalendarDate(sibling));
      pager.append(jump);
    }
    content.append(pager);
  }else if(document.body?.classList?.contains('cafe')){
    const openHome = document.querySelector('.open-home');
    const more=el('a','goto-official','홈페이지에서 이 날짜 보기 ↗');
    const url=new URL(openHome?.href || './index.html', location.href);
    url.hash='day-'+date;
    more.href=url.href;
    more.target='_blank';
    more.rel='noopener noreferrer';
    content.append(more);
  }
  const cards=[...content.querySelectorAll('.record-card')];
  const selected=searchSelection?.id ? cards.find(card=>
    card.dataset.recordId===searchSelection.id && card.dataset.recordSource===searchSelection.source) : null;
  const leadHistory=(selected||cards[0])?.querySelector('.record-history-details');
  if(leadHistory) leadHistory.open=true;
  if(selected){
    selected.parentElement.prepend(selected);
    selected.classList.add('search-selected-record');
    const body=selected.querySelector('.record-card-body');
    const recordSectionTitle=selected.parentElement.previousElementSibling;
    if(cards.length===1 && recordSectionTitle?.classList.contains('archive-section-label')){
      recordSectionTitle.append(el('span','search-selected-label',' 검색한 방송'));
    }else body.prepend(el('p','search-selected-label','검색한 방송'));
    const replays=[...body.querySelectorAll('.related-link')];
    const replay=replays.find(link=>link.dataset.relation==='broadcast_replay')||replays.find(link=>link.classList.contains('related-link-chzzk'));
    if(replay)replay.classList.add('search-selected-replay');
    const heading=body.querySelector('.record-content-title');
    if(heading)heading.tabIndex=-1;
    (replay||heading||close).focus({preventScroll:true});
    const scrollArea=dialog.querySelector('.day-panel-content');
    const scrollTarget=recordSectionTitle?.getClientRects().length ? recordSectionTitle : selected;
    scrollArea.scrollTop+=scrollTarget.getBoundingClientRect().top-scrollArea.getBoundingClientRect().top-10;
    return;
  }
  close.focus({preventScroll:true});
}
export function renderSchedule(calendarTarget, detailsTarget, schedule, month, records = [], options = {}) {
  setScheduleEventArtwork(schedule?.events || []);
  const previousPanel=calendarTarget.id==='calendar' ? document.querySelector('#day-details-dialog:not([data-closing])') : null;
  const openedDate=previousPanel?.dataset.fromSearch ? null : previousPanel?.dataset.date;
  const previousOrigin = panelOrigin;
  const panelScroll=previousPanel?.querySelector('.day-panel-content').scrollTop||0;
  const disclosureState=new Map([...(previousPanel?.querySelectorAll('.record-card')||[])].map(card=>[card.dataset.recordId,card.querySelector('.record-history-details')?.open]));
  const focusedSummary=document.activeElement?.matches('.record-history-details > summary') ? document.activeElement.closest('.record-card').dataset.recordId : null;
  if(calendarTarget.id==='calendar'&&!previousPanel?.dataset.fromSearch)closeDayPanel();
  // Keep explicit user selection across data arrival, not the empty loading default.
  const selectedDate = calendarTarget.dataset.selectedDate;
  if (selectedDate && !selectedDate.startsWith(month)) selectCalendarDate(calendarTarget, '');
  calendarTarget.replaceChildren();
  detailsTarget?.replaceChildren();
  const [year, monthNumber] = month.split("-").map(Number);
  if (!year || monthNumber < 1 || monthNumber > 12) return;
  const firstDay = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const relevant = coalesceRedundantScheduleEvents((schedule?.events || []).filter((event) => event.date.startsWith(month + "-")));
  const linksByDate=calendarArchiveLinks(schedule?.linksByDate || {},month);
  const today = kstDate();
  const observedFor=(date,events,dayRecords)=>date===today
    ? observedOutlookIds(events,dayRecords,options.dayOutcomes?.[date],linksByDate[date]) : null;
  const live=calendarTarget.id==='calendar' ? options.live : null;
  const carried=live?.startDate && live.startDate<today;
  const began=carried ? (live.startDate===kstDate(new Date(Date.parse(today+'T00:00:00+09:00')-1))
    ? '전날부터' : live.startDate.slice(5).replace('-','/')+'부터') : live?.startTime ? live.startTime+' 시작' : '';
  const outcomeFor=(date,events,dayRecords,observedOutlooks)=>live && date===today
    ? {status:'live',label:'방송 중',details:began,startedToday:live.startDate===today}
    : projectDayOutcome(events,dayRecords,date,records,options.dayOutcomes?.[date],{
    today,links:linksByDate[date],restReady:options.restReady,restRange:options.restRange,observedOutlooks
  });
  const privateImages = Boolean(options.privateImages);
  const decoration=schedule?.decorations?.[month];
  const grid = el("div", "calendar theme-"+(decoration?.theme||'orange'));
  const overview = calendarTarget.id === 'calendar';
  const compact = overview || Boolean(options.compact);
  const selectDay = date => {
    cancelCalendarDateOpening();
    selectCalendarDate(calendarTarget, date);
  };
  const weekCount = String(Math.ceil((firstDay + dayCount) / 7));
  grid.style.setProperty('--week-count', weekCount);
  calendarTarget.style.setProperty('--week-count', weekCount);
  if(decoration?.title || decoration?.imageId){
    const banner=el('div','month-decoration tone-'+(decoration.theme||'orange'));
    banner.append(el('p','',decoration.title||'함께하는 이번 달'));
    if(decoration.imageId)banner.append(contentImage({visual:{imageId:decoration.imageId}},privateImages));
    calendarTarget.append(banner);
  }
  for (const day of weekdays) grid.append(el("div", "weekday", day));
  const adjacentDay = (day) => {
    const value = new Date(Date.UTC(year, monthNumber - 1, day));
    const date = value.toISOString().slice(0,10);
    const cell = el('div','calendar-blank adjacent-month');
    const number = el(options.onAdjacentDate ? 'button' : 'span','adjacent-date',String(value.getUTCDate()));
    number.setAttribute('aria-label',titleForDate(date)+' · 해당 달 보기');
    if (options.onAdjacentDate) {
      number.type='button'; number.addEventListener('click',()=>options.onAdjacentDate(date));
    }
    cell.append(number); return cell;
  };
  for (let i = 0; i < firstDay; i++) grid.append(adjacentDay(i - firstDay + 1));
  for (let day = 1; day <= dayCount; day++) {
    const date = month + "-" + String(day).padStart(2, "0");
    const cell = el("div", "calendar-day" + (date === today ? " today" : ""));
    cell.dataset.date = date;
    const dayEvents = relevant.filter((event) => event.date === date);
    const dayLinks=linksByDate[date] || [];
    const archivePreview=archiveDayPreview(date);
    cell.append(el("span", "day-number", String(day)));
    if (date === today) { cell.setAttribute("aria-label", "오늘 " + titleForDate(date)); cell.append(el("span", "today-label", "오늘")); }
    // A broadcast belongs to its KST start date, including all of its night segments.
    const dayRecords = records.filter((r) => r.date === date).sort(compareDayRecords);
    const observed=overview ? observedFor(date,dayEvents,dayRecords) : null;
    const planView=dayPlanView(dayEvents.filter(event=>!observed?.has(event.id)),dayRecords,today);
    const outcome=overview ? outcomeFor(date,dayEvents,dayRecords,observed) : null;
    const onAir=outcome?.status==='live';
    const archived=overview && date<today;
    const calendarEvents=overview ? (archived && outcome ? [] : planView.calendar) : dayEvents;
    const visibleEvents=overview && (onAir || dayRecords.length) ? [] : calendarEvents.slice(0,compact ? 1 : calendarEvents.length);
    const offEvent=calendarEvents.find(event=>eventKind(event)==='off');
    const hasPlan=calendarEvents.some(event=>eventKind(event)!=='off');
    const upload=overview && (onAir || (!dayRecords.length && !hasPlan)) ? archiveUploadPreview(date,dayLinks) : null;
    const offDay=outcome ? outcome.status==='off' : offEvent?.status==='confirmed';
    const unverified=outcome?.status==='unverified';
    const uploadOnly=upload && !outcome && !calendarEvents.length;
    const broadcastUpload=upload && outcome?.status==='broadcast';
    const specialCard=onAir ? 'date-live-card' : uploadOnly || broadcastUpload ? 'date-upload-card' : '';
    const overnightNote=Boolean(outcome?.overnight);
    function appendOvernightNote(target,short=false){
      if(overnightNote)target.append(el('span','date-overnight-note',short?'밤샘':'전날 이어짐'));
    }
    function appendRestStatus(target,short=false){
      const content=el('span','date-rest-content');
      const label=el('span','date-rest-label');
      const moon=el('span','date-rest-moon','☾');moon.setAttribute('aria-hidden','true');
      label.append(moon,el('span','','휴방'));
      content.append(label);
      appendOvernightNote(content,short);
      target.append(content);
    }
    function appendUnverifiedStatus(target,short=false){
      const content=el('span','date-rest-content');
      const label=el('span','date-rest-label');
      const mark=el('span','date-unverified-mark','?');mark.setAttribute('aria-hidden','true');
      label.append(mark,el('span','','미확인'));content.append(label);
      appendOvernightNote(content,short);target.append(content);
    }
    function appendOutcomeUpload(target){
      if(!upload?.image)return;
      const media=el('span','date-outcome-upload');
      media.setAttribute('aria-hidden','true');
      const caption=el('span','date-outcome-upload-caption');
      const platform=el('img','date-outcome-platform');
      platform.src=viewerAssetUrl('youtube-icon.png');platform.alt='';platform.width=16;platform.height=16;
      caption.append(platform,el('span','',uploadOnly?'유튜브 업로드':'업로드'));
      const thumbnail=el('span','date-outcome-thumbnail');
      const image=el('img','date-outcome-youtube-image');
      image.alt='';image.loading='lazy';image.decoding='async';image.width=96;image.height=54;
      setYouTubeThumbnailSources(image,upload.image,'(max-width: 760px) 52px, 96px',()=>{
        if(uploadOnly){thumbnail.remove();media.classList.add('no-thumbnail');}
        else {media.remove();target.classList.remove('has-outcome-upload');}
      });
      thumbnail.append(image);
      media.append(caption,thumbnail);target.append(media);
      target.classList.add('has-outcome-upload');
    }
    function appendSpecialCard(target){
      if(!uploadOnly){
        const content=el('span','date-rest-content');
        content.append(el('span','date-rest-label',onAir?'방송 중':'방송 확인'));
        if(onAir && began)content.append(el('span','date-live-start',began));
        appendOvernightNote(content);
        target.append(content);
      }else target.classList.add('upload-only');
      appendOutcomeUpload(target);
    }
    if(overview){
      const button=el('button','mobile-date',String(day));button.type='button';button.dataset.date=date;
      button.setAttribute('aria-pressed',String(selectedDate===date));
      const upcomingBroadcasts=planView.upcoming.filter(event=>eventKind(event)!=='off' && !outlookLabel(event));
      const noticeLabels=[...new Set(planView.upcoming.map(outlookLabel).filter(Boolean))];
      button.setAttribute('aria-label',`${titleForDate(date)}${outcome?' · '+outcome.label:!dayRecords.length && calendarEvents.some(e=>eventKind(e)==='off')?' · 휴방':''} · 확정 ${upcomingBroadcasts.filter(e=>e.status==='confirmed').length} · 미확정 ${upcomingBroadcasts.filter(e=>e.status==='tentative').length} · 방송기록 ${dayRecords.length}`+(noticeLabels.length?` · ${noticeLabels.join(' · ')}`:'')+(planView.past.length?` · 지난 공지 ${planView.past.length}`:'')+(dayLinks.length?` · ${relatedLinkGroups(dayLinks).map(([heading])=>heading).join(' · ')} ${dayLinks.length}개`:''));
      if(onAir && began)button.setAttribute('aria-label',button.getAttribute('aria-label')+' · '+began);
      if(date===today)button.setAttribute('aria-current','date');
      if (options.onQuickAdd && !dayEvents.length && !dayRecords.length && !dayLinks.length && !onAir && !outcome) {
        button.classList.add('quick-add-anchor');
        cell.classList.add('quick-add-cell');
        button.setAttribute('aria-label', titleForDate(date) + ' 일정 추가');
        button.setAttribute('aria-haspopup', 'dialog');
        button.addEventListener('click', () => { selectDay(date); options.onQuickAdd(date, button); });
      } else button.addEventListener('click',()=>{selectDay(date);openDay(date,dayEvents,dayRecords,dayLinks,document.activeElement,outcome,null,observed);});cell.append(button);
      if(overnightNote)button.setAttribute('aria-label',button.getAttribute('aria-label')+' · 전날 방송 이어짐');
      if(dayLinks.length) {
        const marker=el('span','day-replay-marker','↗');marker.setAttribute('aria-hidden','true');marker.title=relatedLinkGroups(dayLinks).map(([heading])=>heading).join(' · ');marker.append(el('span','day-replay-label',dayLinks.some(link=>link.kind!=='cafe')?'영상':'일정 원문'));button.append(marker);
      }
      const dots=el('span','mobile-date-dots');dots.setAttribute('aria-hidden','true');
      for(const status of ['confirmed','tentative','actual'])if(status==='actual'?dayRecords.length:upcomingBroadcasts.some(e=>e.status===status))dots.append(el('i','dot '+status));
      if(planView.past.length && !dayRecords.length)dots.append(el('i','dot past'));
      if(!dayRecords.length && calendarEvents.some(e=>eventKind(e)==='off'))dots.append(el('span','off-marker','☾'));
      const representative=visibleEvents[0];
      const chipKind=representative ? eventKind(representative)==='off'?'off':date<today?'off':representative.status : dayRecords.length?'actual':null;
      if(!specialCard && chipKind){
        const outlook=representative && outlookLabel(representative);
        const label=outlook || (representative && eventKind(representative)==='off' ? representative.status==='tentative'?'휴방 미정':'휴방' : date<today && representative?'지난 공지':chipKind==='actual'?'완료':chipKind==='confirmed'?'확정':'미확정');
        const extra=calendarEvents.length+dayRecords.length-1;
        button.append(el('span','mobile-status status-chip '+(outlook?'outlook':chipKind),label+(extra>0?' +'+extra:'')));
      }
      if(!specialCard && !chipKind && outcome)button.append(el('span','mobile-status status-chip '+(outcome.status==='broadcast'?'actual':unverified?'unverified':'off'),outcome.label));
      button.append(dots);
      if(archivePreview)button.setAttribute('aria-label',button.getAttribute('aria-label')+' · '+archivePreview.label+' '+archivePreview.count+'개');
      if(specialCard){
        const mini=el('span','mobile-record-content '+specialCard);mini.setAttribute('aria-hidden','true');
        appendSpecialCard(mini);button.append(mini);button.classList.add('has-rest-card');
      }else if(dayRecords.length){
        const visual=recordOverview(dayRecords, dayEvents).primary||visualFor(enrichRecordWithDayPlan(dayRecords[0], dayEvents)),mini=el('span','mobile-record-content');
        button.setAttribute('aria-label',button.getAttribute('aria-label')+' · '+visual.label);
        const art=representativeRecordImage(dayRecords.map(r=>enrichRecordWithDayPlan(r, dayEvents)),visual,'');art.width=96;art.height=96;
        mini.append(art,el('span','',visual.displayName||(visual.key==='lol'?'LoL':visual.label)));
        if(dayRecords.length>1)mini.append(el('small','',dayRecords.length+'회'));mini.setAttribute('aria-hidden','true');button.append(mini);button.classList.add('has-record');
      }else if((offDay || unverified) && !hasPlan){
        const mini=el('span','mobile-record-content '+(unverified?'date-unverified-card':'date-rest-plain'));
        mini.setAttribute('aria-hidden','true');
        if(unverified)appendUnverifiedStatus(mini,true);
        else appendRestStatus(mini,true);
        appendOutcomeUpload(mini);
        button.append(mini);button.classList.add('has-rest-card');
      }else if(outcome?.status==='broadcast' && !hasPlan){
        const mini=el('span','mobile-record-content archive-only-content');
        mini.append(el('span','','방송 확인'));mini.setAttribute('aria-hidden','true');button.append(mini);
      }else if(!outcome && !calendarEvents.length && archivePreview){
        const mini=el('span','mobile-record-content archive-only-content'),label=el('span','',archivePreview.label);mini.append(label);mini.setAttribute('aria-hidden','true');button.append(mini);
      }else if(representative && !outlookLabel(representative) && upcomingBroadcasts.length){
        const plan=upcomingBroadcasts[0];
        const mini=el('span','mobile-plan-content',plan.title);
        button.setAttribute('aria-label',button.getAttribute('aria-label')+' · '+upcomingBroadcasts.map(event=>
          event.title+' · '+(event.startAt ? event.startAt.slice(11,16) : '시간 미정')).join(' · '));
        if(plan.startAt)mini.prepend(el('time','',plan.startAt.slice(11,16)));
        button.append(mini);
      }
    }
    if(specialCard){
      const link=el('a','calendar-event '+specialCard);link.href='#day-'+date;
      link.setAttribute('aria-label',[outcome?.label,onAir && began,upload && '유튜브 업로드'].filter(Boolean).join(' · '));
      appendSpecialCard(link);cell.append(link);
    }else if(!dayRecords.length && !calendarEvents.length && (outcome || archivePreview)){
      const link=el('a','calendar-event '+(unverified?'date-unverified-card':outcome?'off':'archive-only tone-slate'));link.href='#day-'+date;
      if(!outcome && archivePreview?.image){
        const image=el('img','content-image');image.referrerPolicy='no-referrer';image.src=archivePreview.image;image.alt='';image.loading='lazy';image.decoding='async';link.append(image);
      }
      const label=outcome?.status==='broadcast'?'방송 확인':archivePreview?.label;
      if(offDay){
        link.classList.add('date-rest-card');appendRestStatus(link);appendOutcomeUpload(link);
      }else if(unverified){
        appendUnverifiedStatus(link);appendOutcomeUpload(link);
      }else{
        link.append(el('span','calendar-title',outcome?.label||archivePreview.title),el('span','calendar-status status-chip off',label));
        appendOvernightNote(link);
      }
      if(outcome)link.title=outcome.details;
      cell.append(link);
    }
    for (const event of visibleEvents) {
      if(eventKind(event)==='off'){
        const link=el('a','calendar-event off'+(archived?' past':''));link.href='#event-'+event.id;link.dataset.eventId=event.id;
        if(overview && offDay && !hasPlan){
          link.classList.add('date-rest-card');appendRestStatus(link);appendOutcomeUpload(link);
        }else{
          const title=el('span','calendar-title',archived?'휴방':'방송 쉬는 날');title.prepend(el('span','off-icon','☾'));
          link.append(title,el('span','calendar-status status-chip '+(event.status==='tentative'?'tentative':'off'),archived?'지난 휴방':event.status==='tentative'?'휴방 미정':'휴방'));
        }
        cell.append(link);continue;
      }
      const outlook=outlookLabel(event);
      if(overview && outlook){
        const link=el('a','calendar-event calendar-notice');
        link.href='#event-'+event.id;
        link.dataset.eventId=event.id;
        link.append(el('span','calendar-notice-label status-chip outlook',outlook));
        cell.append(link);
        continue;
      }
      const visual=visualFor(event,privateImages);
      const link = el("a", "calendar-event " + (archived?'past':event.status)+' tone-'+visual.tone);
      const status=archived ? '지난 공지' : outlook || (event.status==='confirmed'?'확정':'미확정');
      const time=archived ? '기록 미확인' : event.startAt ? (outlook?'기존 ':'')+event.startAt.slice(11,16) : '시간 미정';
      link.append(contentImage(event,privateImages),...(overview && visual.label===event.title?[]:[el('span','calendar-content',overview?event.title:visual.label)]),el('span','calendar-time',time),el('span','calendar-title',overview?visual.label:event.title),el('span','calendar-status status-chip '+(archived?'off':event.status),status));
      link.href = "#event-" + event.id;
      link.dataset.eventId = event.id;
      link.title = `${archived?'지난 공지 · 실제 기록 미확인':status} · ${eventTime(event)} · ${event.title}`;
      cell.append(link);
    }
    const visibleRecords = onAir ? 0 : compact ? (visibleEvents.length ? 0 : 1) : 2;
    for (const record of dayRecords.slice(0, visibleRecords)) {
      const overviewData=overview?recordOverview(dayRecords, dayEvents):null;
      const displayRecord=overview?record:enrichRecordWithDayPlan(record, dayEvents);
      const visual=overviewData?.primary || visualFor(displayRecord,privateImages),first=dayRecords[0]===record;
      const recTitle = effectiveRecordTitle(displayRecord, visual);
      const link = el("a", "calendar-event actual tone-"+visual.tone+(first?'':' compact-record')); link.href = (overview?"#day-":"#records-") + date;
      link.dataset.recordId = record.id; link.dataset.recordSource = record.source;
      const timeLabel = recordRange(record);
      const statusLabel = record.uploadDateInferred ? '추정' : '완료';
      const statusClass = record.uploadDateInferred ? 'calendar-status status-chip tentative' : 'calendar-status status-chip actual';
      link.title = "실제 방송 · " + timeLabel + " · " + recTitle;
      link.append(overview ? representativeRecordImage(dayRecords.map(r=>enrichRecordWithDayPlan(r, dayEvents)),visual,'content-image') : contentImage(displayRecord,privateImages));
      const count=overviewData?.contents.length||1;
      const headline=visual.displayName || (overview ? (visual.key==='lol'?'LoL':visual.label)+(count>1?' 외 '+(count-1)+'종':'') : recTitle);
      if(overview){if(dayRecords.length>1)link.append(el('span','calendar-content', '방송 '+dayRecords.length+'회'));}
      else link.append(el('span','calendar-content',visual.label+' · '+visual.type),el('span','calendar-time',timeLabel));
      link.append(el("span", "calendar-title", headline),el('span',statusClass,statusLabel));
      cell.append(link);
    }
    const visibleTotal=calendarEvents.length+dayRecords.length;
    const additional = compact ? visibleTotal - 1 : dayRecords.length - visibleRecords;
    if (!onAir && additional > 0 && !(overview && dayRecords.length && !calendarEvents.length)) {
      const more = el(overview ? "span" : "a", "more-records", `+${additional}개`);
      more.setAttribute('aria-label', titleForDate(date) + ` 추가 ${additional}개 전체 보기`);
      more.dataset.moreDate=date;
      if(overview)cell.querySelector(".calendar-event")?.append(more);
      else { more.href = "#records-" + date;cell.append(more); }
    }
    if(calendarTarget.id==='calendar')cell.querySelectorAll('a').forEach(link=>{link.tabIndex=-1;link.addEventListener('click',e=>{e.preventDefault();selectDay(date);openDay(date,dayEvents,dayRecords,dayLinks,grid.querySelector('.mobile-date[data-date="'+date+'"]'),outcome,null,observed);});});
    grid.append(cell);
  }
  const trailing = (7 - (firstDay + dayCount) % 7) % 7;
  for (let i = 1; i <= trailing; i++) grid.append(adjacentDay(dayCount + i));

  calendarTarget.append(grid);
  if(overview)skinCalendar(grid,records,relevant,today,recordOverview,visualFor);
  // A data refresh may update an already selected panel; never open one initially.
  if(openedDate?.startsWith(month)){
    const events=relevant.filter(e=>e.date===openedDate),dayRecords=records.filter(r=>r.date===openedDate);
    const observed=observedFor(openedDate,events,dayRecords);
    const origin = previousOrigin?.isConnected ? previousOrigin
      : (previousOrigin?.dataset.day ? document.querySelector(`#week-grid [data-day="${openedDate}"]`) : null)
        || (previousOrigin?.matches('.parts-switch') ? grid.querySelector(`.parts-switch[data-date="${openedDate}"]`) : null)
        || grid.querySelector(`.mobile-date[data-date="${openedDate}"]`);
    openDay(openedDate,events,dayRecords,linksByDate[openedDate] || [],origin,outcomeFor(openedDate,events,dayRecords,observed),null,observed);
    const panel=document.querySelector('#day-details-dialog');
    panel.querySelectorAll('.record-card').forEach(card=>{
      const history = card.querySelector('.record-history-details');
      if (!history) return;
      const wasOpen = disclosureState.get(card.dataset.recordId);
      if (wasOpen !== undefined) history.open = wasOpen;
      if (card.dataset.recordId === focusedSummary) history.querySelector('summary')?.focus({preventScroll:true});
    });
    panel.querySelector('.day-panel-content').scrollTop=panelScroll;
  }
  // ADMIN's draft preview still renders proposed schedules and linked sources.
  if(!detailsTarget)return;
  const hasMonthLinks=Object.entries(linksByDate).some(([date,links])=>date.startsWith(month+'-') && links.length);
  if(relevant.length || (!records.length && !hasMonthLinks))detailsTarget.append(
    detailGroup(relevant, "confirmed", "확정 일정",privateImages),
    detailGroup(relevant, "tentative", "미확정 일정",privateImages)
  );
  const ungroupedLinks=Object.fromEntries(Object.entries(linksByDate).filter(([date])=>!records.some(record=>record.date===date)));
  if(Object.entries(ungroupedLinks).some(([date,links])=>date.startsWith(month) && links.length))detailsTarget.append(dateLinksList(ungroupedLinks,month));
}
