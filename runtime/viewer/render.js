import { CONTENT, visualFor, recordContents, recordHistoryFor, recordOverview, recordSegmentVisual, usesGenericGameArtwork, setScheduleEventArtwork, enrichRecordWithDayPlan } from './content.js';
import { kstDate, partitionPlans, dayPlanView, eventKind, observedOutlookIds, outlookLabel, projectDayOutcome, carryoverEnd } from './plan-view.js';
import { enhanceVideoLink, groupRecordLinks, decorateDayPanel, requestCalendarDate, calendarArchiveLinks, appendPublicSummaries, archiveDayPreview, archiveUploadPreview, archiveRecordThumbnail, videoSource, cancelCalendarDateOpening } from './dayline.js';
import { setYouTubeThumbnailSources } from './archive-client.js';
import { skinCalendar } from './cells.js';
import { linkSummary } from './flow.js';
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

function prioritizeArtwork(image) {
  if (!image) return;
  image.fetchPriority = 'high';
  image.loading = 'eager';
}

function artworkImage(source, className, preferred = null, fallback = null) {
  const image = el('img', className);
  image.alt = ''; image.loading = 'lazy'; image.decoding = 'async';
  if (preferred || fallback) image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => {
    const current = image.getAttribute('src');
    if (/^https:\/\/video-phinf\.pstatic\.net\/[^?#]+\?type=w480$/.test(current)) {
      image.src = current.split('?')[0];
      return;
    }
    const next = preferred && current !== source ? source : fallback?.();
    fallback = null;
    if (next && next !== current) image.src = next;
    else image.hidden = true;
  });
  image.src = preferred || source;
  return image;
}
function contentImage(item, privateImages = false) {
  return artworkImage(visualFor(item,privateImages).image, 'content-image', null, () => viewerAssetUrl('game.svg'));
}
function isDaylinePackage() {
  return ['local-api','static-json'].includes(document.querySelector('meta[name="dayline-data-mode"]')?.content);
}
function representativeRecordImage(records, visual, className) {
  // A recording thumbnail describes the whole stream, not the game featured on the calendar.
  const replay = usesGenericGameArtwork(visual)
    ? archiveRecordThumbnail(records, visual.category, undefined, visual.key) : null;
  return artworkImage(visual.image, className, replay, () => viewerAssetUrl('game.svg'));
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
    ['제목에 이날이 표시된 다시보기',links.filter(link=>link.kind==='youtube' && link.relation==='replay_hint')],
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
  const groups=relatedLinkGroups(links);
  const packagedDetail=dateDetail && isDaylinePackage();
  // Show recordings of this broadcast before unrelated videos uploaded on this date.
  if(packagedDetail)groups.sort(([a],[b])=>Number(a==='이날 업로드한 영상')-Number(b==='이날 업로드한 영상'));
  for (const [groupHeading, selected] of groups) {
    const heading=dateDetail && !packagedDetail && groupHeading===replayGroupHeading ? '날짜에 연결된 다시보기' : groupHeading;
    const group=el('div','related-links'), label=el('strong','related-links-label',heading);
    group.append(label);
    for(const link of selected) {
      const source=videoSource(link);
      const name=link.label || ({youtube:'영상 보기',chzzk:'방송 다시보기',cafe:'일정 원문'})[link.kind];
      const anchor=el('a','related-link related-link-'+link.kind);
      const icon=el(link.kind==='cafe'?'span':'img','related-link-icon',link.kind==='cafe'?'N':'');
      if(link.kind!=='cafe'){icon.src=viewerAssetUrl(link.kind+'-icon.png');icon.alt='';}
      icon.setAttribute('aria-hidden','true');
      const publication=link.publishedOn?' · 업로드 '+link.publishedOn:'';
      const copy=el('span','related-link-copy');copy.append(el('span','related-link-source',source+publication),el('strong','related-link-title',name));
      const arrow=el('span','related-link-arrow','↗');arrow.setAttribute('aria-hidden','true');anchor.append(icon,copy,arrow);
      anchor.href=link.url;anchor.dataset.relation=link.relation||'';anchor.target='_blank';anchor.rel='noopener noreferrer';
      enhanceVideoLink(anchor,link);
      const duration=anchor.querySelector('.related-link-duration')?.getAttribute('aria-label');
      const title=anchor.querySelector('.related-link-title').textContent;
      anchor.setAttribute('aria-label',[heading,source+publication,title,duration,'새 탭'].filter(Boolean).join(' · '));
      anchor.addEventListener('click',event=>event.stopPropagation());group.append(anchor);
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

function appendStudioLink(parent, query, className, label) {
  if (typeof location === 'undefined' || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) return;
  if (document.querySelector('meta[name="dayline-data-mode"]')?.content !== 'local-api') return;
  if (document.querySelector('meta[name="dayline-viewer-only"][content="true"]') || new URLSearchParams(location.search).get('viewer') === '1') return;
  const link = el('a', className, label);
  link.href = './studio/?' + new URLSearchParams({ tab: 'plans', ...query });
  if (document.documentElement.dataset.widget === '1') {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  parent.append(link);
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
    const card = eventCard(event,privateImages,archived);
    if (!archived && event.id) appendStudioLink(card, {event: event.id}, 'event-edit-jump', '일정 수정');
    cardList.append(card);
    wrapper.append(cardList);
    list.append(wrapper);
  }
  if (!list.children.length) group.append(el("p", "empty-state", "이 달에는 해당 일정이 없습니다."));
  else group.append(list);
  return group;
}

export function calendarRecordLabel(visual, record) {
  if (visual.displayName) return visual.displayName;
  if (visual.key === 'game' && visual.label === CONTENT.game.label) {
    if (record.clockKnown === false) return '다시보기 복원';
    const start = record.startAt?.slice(11, 16);
    return start ? start + ' 시작' : '방송 기록';
  }
  return visual.key === 'lol' ? 'LoL' : visual.label;
}

function recordRange(record) {
  if (record?.clockKnown === false) {
    const minutes = Math.floor((Date.parse(record.endAt) - Date.parse(record.startAt)) / 60000);
    const durText = Number.isFinite(minutes) && minutes > 0
      ? (minutes >= 60 ? `${Math.floor(minutes / 60)}시간 ` : '') + (minutes % 60 ? `${minutes % 60}분` : '')
      : '';
    return durText ? `시작 시각 미상 · ${durText.trim()}` : '시작 시각 미상';
  }
  const startDate=record.startAt.slice(0,10),endDate=record.endAt.slice(0,10);
  const delta=Math.round((Date.parse(endDate)-Date.parse(startDate))/86400000);
  const nextDay = delta===1 ? '다음날 ' : delta>1 ? endDate.slice(5).replace('-','/')+' ' : '';
  return record.startAt.slice(11, 16) + "–" + nextDay + record.endAt.slice(11, 16);
}

const isPlaceholder = t => {
  const s = String(t || '').normalize('NFKC').replace(/^【[^】]{1,40}】\s*[-–—]?\s*/, '').trim();
  if (!s || /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|방송\s*기록|방제\s*미정)$/.test(s)) return true;
  if (/^(?:ㅎㅇ|하이|하이하이|안녕(?:하세요|하세기|하세욤)?|안뇽|왔어요|켰어요|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(s)) return true;
  const core = s.match(/[\uAC00-\uD7A3\u3040-\u30FF\u4E00-\u9FFFA-Za-z0-9]/gu) || [];
  return core.length < 2;
};

function effectiveRecordTitle(record, visual) {
  const raw = String(record?.title || '').trim();
  if (raw && !isPlaceholder(raw)) return record.title;
  return visual?.displayName
    || (record?.changes || []).map(c => String(c?.title || '').trim()).find(t => t && !isPlaceholder(t))
    || visual?.label
    || record?.title
    || '';
}

// Keep the original title independent of replay link labels and the calendar artwork.
export function daylineRecordDetail(record, visual) {
  const openingTitle = record.historySource === 'chhez' && record.changes?.[0]?.title;
  const raw = String(openingTitle || record.rawTitle || record.title || '').trim();
  const title = raw && !isPlaceholder(raw) ? raw : effectiveRecordTitle(record, visual);
  const history = recordHistoryFor(record).filter((row, index, rows) => {
    const prev = rows[index-1];
    return !prev || row.title !== prev.title || row.category !== prev.category ||
      row.gameName !== prev.gameName || row.content !== prev.content ||
      row.visual || prev.visual || row.tags?.length || prev.tags?.length;
  });
  return { title, history };
}

function recordCard(record, privateImages = false, dayEvents = []) {
  record = enrichRecordWithDayPlan(record, dayEvents);
  const visual=visualFor(record,privateImages),item=el('li','record-card tone-'+visual.tone),recTitle=effectiveRecordTitle(record,visual);
  item.dataset.recordId=record.id;
  if(record.source)item.dataset.recordSource=record.source;
  item.append(privateImages ? artworkImage(visual.image,'content-image') : representativeRecordImage([record],visual,'content-image'),
    el('div','record-card-body'));
  const detail=isDaylinePackage() ? daylineRecordDetail(record,visual) : null;
  const history=detail?.history ?? recordHistoryFor(record);
  const heading=visual.key==='game' && !visual.displayName && visual.label===CONTENT.game.label
    ? (recTitle && recTitle!==visual.label ? recTitle : '방송 기록') : visual.label;
  const isReconstructed = record?.clockKnown === false || record?.reconstructed === true || record?.source === 'youtube_replay';
  item.lastChild.append(el('h4','record-content-title',heading),el('span','badge actual' + (isReconstructed ? ' inferred-reconstructed' : ''),isReconstructed ? '다시보기 복원' : '완료'),el('time','record-time',recordRange(record)),
    el('span','content-label',history.length ? '콘텐츠 '+new Set(recordContents(record).map(row=>row.key==='game'?row.key+':'+row.category:row.key)).size+'종' : visual.type));
  const historyShowsTitle=history.length>1 && history.some(row=>row.title===recTitle);
  if (detail) {
    item.classList.add('dayline-record-detail');
    if (record.displayTitle && recTitle!==heading && recTitle!==detail.title) item.lastChild.append(el('p','record-title',recTitle));
    if (detail.title && detail.title !== heading) item.lastChild.append(el('p','record-title',detail.title));
  } else if(recTitle && recTitle!==heading && recTitle!==visual.label && !historyShowsTitle && !(record.links || []).some(link=>link.label===recTitle))item.lastChild.append(el('p','record-title',recTitle));
  if(Array.isArray(record.tags) && record.tags.length){
    const tagRow=el('div','record-tag-row');
    for(const t of record.tags.slice(0,8)){tagRow.append(el('span','record-tag-pill','#'+t));}
    item.lastChild.append(tagRow);
  }
  appendLinks(item.lastChild,record.links);
  {
    const disclosure=el('details','record-history-details');
    disclosure.append(el('summary','','방송 흐름'));
    const timeline=el('ol','record-content-timeline flow-timeline');
    timeline.setAttribute('role','list');
    const elapsed=at=>{const minutes=Math.floor((Date.parse(at)-Date.parse(record.startAt))/60000);return minutes<1?'시작 직후':'+'+(minutes>=60?Math.floor(minutes/60)+'시간':'')+(minutes%60?minutes%60+'분':'');};
    const point=(at,kind,label)=>{
      const line=el('li','timeline-point '+kind),clock=el('div','timeline-clock');
      if (record.clockKnown === false) {
        clock.append(el('span','timeline-elapsed',kind==='timeline-start'?'시각 미상':'다시보기'));
      } else {
        const time=el('time','',at.slice(11,16));time.dateTime=at;
        clock.append(time,el('span','timeline-elapsed',kind==='timeline-start'?'시작':elapsed(at)));
      }
      const dot=el('span','timeline-node');dot.setAttribute('aria-hidden','true');
      const copy=el('div','timeline-copy');if(label)copy.append(el('strong','',label));
      line.append(clock,dot,copy);return {line,copy};
    };
    const started=point(record.startAt,'timeline-start','방송 시작');timeline.append(started.line);
    let previousDate=record.startAt.slice(0,10),previousTitle='',previousContent='';
    const dateBoundary=at=>{if(at.slice(0,10)!==previousDate){previousDate=at.slice(0,10);const boundary=el('li','timeline-date'),label=el('span','',titleForDate(previousDate)+' · 자정 이후');boundary.append(label);timeline.append(boundary);}};
    for(const row of history) {
      dateBoundary(row.at);
      const segmentVisual=recordSegmentVisual(record,row,visual,privateImages);
      const identity=detail && row.category ? row.category : row.content+'|'+(row.category||'');
      const changed=Boolean(previousContent)&&identity!==previousContent;
      const titleChanged=row.title!==previousTitle,titleOnly=Boolean(previousContent)&&!changed&&titleChanged;
      const atStart=Date.parse(row.at)===Date.parse(record.startAt);
      const entry=atStart?started:point(row.at,changed?'timeline-transition':'timeline-observation');
      const heading=el('div','timeline-event-heading'),text=el('div','');
      const contentLabel=detail && row.category && row.category!=='talk' ? row.category : segmentVisual.label;
      const kind=detail
        ? (!previousContent ? '카테고리' : changed ? (titleChanged ? '카테고리 · 제목 변경' : '카테고리 변경') : titleChanged ? '방송 제목 변경' : '콘텐츠 확인')
        : (!previousContent?'콘텐츠 확인':changed?'콘텐츠 변경 확인':titleChanged?'방송 제목 변경':'콘텐츠 확인');
      text.append(el('span','timeline-kind',kind),el('strong','',titleOnly?row.title:contentLabel));
      if(titleOnly)text.append(el('span','timeline-content-context',contentLabel));
      heading.append(artworkImage(segmentVisual.image,'content-image',segmentVisual.preferredImage),text);entry.copy.append(heading);
      const repeatsHeader=detail && !previousContent && (row.title===detail.title || row.title===record.displayTitle);
      if(titleChanged && !titleOnly && !repeatsHeader)entry.copy.append(el('p','timeline-original-title',row.title));
      if(Array.isArray(row.tags) && row.tags.length){
        const segTags=el('div','record-tag-row timeline-seg-tags');
        for(const t of row.tags.slice(0,6)){segTags.append(el('span','record-tag-pill','#'+t));}
        entry.copy.append(segTags);
      }
      previousTitle=row.title;previousContent=identity;
      if(!atStart)timeline.append(entry.line);
    }
    dateBoundary(record.endAt);
    const ended=point(record.endAt,'timeline-end','방송 종료');timeline.append(ended.line);
    disclosure.append(timeline);item.lastChild.append(disclosure);
  }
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
function focusDayControl(target) {
  if (!target) return;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function navigateCalendarDate(event, grid, onAdjacentDate) {
  const from = event.target.closest('.mobile-date');
  if (!from || event.altKey || event.ctrlKey || event.metaKey) return;
  const date = new Date(from.dataset.date + 'T12:00:00Z');
  const weekday = date.getUTCDay();
  const offsets = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-7, ArrowDown:7, Home:-weekday, End:6-weekday};
  if (Object.hasOwn(offsets, event.key)) {
    date.setUTCDate(date.getUTCDate() + offsets[event.key]);
  } else if (event.key === 'PageUp' || event.key === 'PageDown') {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + (event.key === 'PageUp' ? -1 : 1) * (event.shiftKey ? 12 : 1));
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, last));
  } else return;
  event.preventDefault();
  const next = date.toISOString().slice(0,10);
  if (!next.startsWith('20')) return;
  const target = grid.querySelector(`.mobile-date[data-date="${next}"]`);
  if (target) focusDayControl(target);
  else onAdjacentDate?.(next, true);
}

let panelOrigin=null;
export function closeDayPanel(restoreFocus=false) {
  const panel=document.querySelector('#day-details-dialog');if(!panel)return;
  const origin=panelOrigin;
  const date=panel.dataset.date;
  const finish=()=>{
    if(!panel.isConnected)return;
    panel.close();
    panel.remove();
    document.querySelector('.calendar-stage')?.classList.remove('day-panel-open');
    panelOrigin=null;
    if(restoreFocus){
      // A schedule update can replace the calendar while the closing animation runs.
      const target=origin?.isConnected ? origin : document.querySelector('#calendar .mobile-date[data-date="'+date+'"]');
      focusDayControl(target);
    }
  };
  if(restoreFocus && panel.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches && !panel.dataset.closing){
    panel.dataset.closing='true';panel.inert=true;
    const mobile=panel.matches(':modal');
    const animation=panel.animate([{opacity:1,transform:'none'},{opacity:0,transform:mobile?'translateY(12px)':'translateX(10px)'}],{duration:160,easing:'ease-out',fill:'forwards'});
    animation.finished.then(finish,finish);
  }else finish();
}
export function openDay(date, events, records, links=[], origin=document.activeElement, outcome=null, searchSelection=null, observedOutlooks=null) {
  ({records,links}=groupRecordLinks(records,links));
  if(document.querySelector('#day-details-dialog')?.dataset.closing)closeDayPanel();
  panelOrigin=origin;
  let dialog=document.querySelector('#day-details-dialog');
  const fresh=!dialog;
  const priorFocus = dialog?.dataset.date === date && dialog.contains(document.activeElement)
    ? document.activeElement
    : null;
  if(fresh){
    dialog=el('dialog','day-details-dialog day-panel');
    dialog.id='day-details-dialog';
    dialog.setAttribute('aria-labelledby','day-details-title');
    dialog.setAttribute('closedby','any');
  }
  dialog.replaceChildren();dialog.dataset.date=date; if(searchSelection)dialog.dataset.fromSearch='true';
  const heading=el('div','dialog-heading'),title=el('h2','',titleForDate(date));title.id='day-details-title';
  const close=el('button','dialog-close');close.type='button';close.setAttribute('aria-label','상세 일정 닫기');close.addEventListener('click',()=>closeDayPanel(true));
  const cross=document.createElementNS('http://www.w3.org/2000/svg','svg');
  cross.setAttribute('viewBox','0 0 24 24');cross.setAttribute('aria-hidden','true');cross.setAttribute('focusable','false');
  const stroke=document.createElementNS('http://www.w3.org/2000/svg','path');
  stroke.setAttribute('d','M6 6l12 12M18 6L6 18');stroke.setAttribute('stroke','currentColor');stroke.setAttribute('stroke-width','2');stroke.setAttribute('stroke-linecap','round');
  cross.append(stroke);close.append(cross);
  heading.append(title);
  appendStudioLink(heading, {date}, 'widget-day-edit-link', 'Studio에서 편집');
  heading.append(close);
  dialog.append(heading);
  const content=el('div','day-panel-content');dialog.append(content);
  if(searchSelection?.exact&&!searchSelection.id)content.append(el('p','quiet','검색한 방송 회차를 확인하지 못했어요. 이날의 전체 기록을 표시합니다.'));
  if(outcome && outcome.status!=='continuation'){
    if(outcome.status==='live'){
      const liveRow=el('div','day-live-summary');
      liveRow.append(el('strong','',outcome.label));
      if(outcome.details)liveRow.append(el('span','',outcome.details));
      const href=outcome.liveUrl || document.querySelector('#live-now-banner .live-now-link')?.href;
      if(href){
        const watch=el('a','','방송 보러가기 ↗');
        watch.href=href;watch.target='_blank';watch.rel='noopener noreferrer';
        liveRow.append(watch);
      }
      content.append(liveRow);
    }else if(!records.length && !(outcome.status==='no_record' && links.some(l=>l.relation==='upload')))content.append(el('h3','',outcome.label));
    const conflict=outcome.status==='broadcast' && events.some(event=>eventKind(event)==='off' && event.status==='confirmed');
    if(outcome.status!=='live' && (conflict || !records.length))content.append(el('p','quiet',outcome.details));
  }
  const {upcoming, past}=partitionPlans(events);
  const superseded=event=>observedOutlooks?.has(event.id) ||
    (outcome?.startedToday && eventKind(event)==='off');
  const active=upcoming.filter(event=>!superseded(event));
  const notices=active.filter(outlookLabel);
  const pending=active.filter(event=>!outlookLabel(event)).sort((a,b)=>String(a.startAt||'99').localeCompare(String(b.startAt||'99')));
  const announcements=[...past,...upcoming.filter(superseded)];
  if(records.length){content.append(el('h3','archive-section-label','방송 기록'));const list=el('ol','day-detail-list');records.forEach(r=>list.append(recordCard(r,false,events)));content.append(list);}
  if(outcome?.overnight){
    const section=el('div','overnight-details');
    const carryovers=outcome.overnightRecords||[];
    const previousDay=new Date(Date.parse(date+'T00:00:00Z')-86_400_000).toISOString().slice(0,10);
    if(!carryovers.length)section.append(el('p','','이전 날짜에 시작한 방송이 새벽까지 이어졌어요.'));
    for(const original of carryovers){
      const prefix=original.date===previousDay?'전날 방송':'이전 방송';
      const end=carryoverEnd(date,original.endAt);
      if(!end)continue;
      const endLabel=(end.spansDay?titleForDate(end.date)+' ':'')+end.clock;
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
  linkSummary(content, null);
  if(announcements.length){
    if(!records.length && !outcome)content.append(el('p','empty-state','지난 날짜의 공지입니다. 실제 방송기록은 아직 확인되지 않았어요.'));
    const archive=el('details','past-announcements');archive.append(el('summary','','당시 일정 공지 · '+announcements.length+'개'));
    const list=el('ul','day-detail-list');announcements.forEach(event=>list.append(outlookLabel(event) ? broadcastNotice(event,true) : eventCard(event,false,true)));archive.append(list);content.append(archive);
  }
  if(!events.length && !records.length && !links.length && !outcome)content.append(el('p','empty-state',date>=kstDate()?'아직 등록된 방송 일정이 없어요.':'확인된 방송기록이 없어요. 휴방으로 확정된 날짜는 아닙니다.'));
  if(fresh){
    const stage=document.querySelector('.calendar-stage');stage.append(dialog);stage.classList.add('day-panel-open');
    dialog.addEventListener('cancel',event=>{event.preventDefault();closeDayPanel(true);});
    dialog.addEventListener('close',()=>{
      if(dialog.isConnected)closeDayPanel(true);
    },{once:true});
    dialog.showModal();
  }
  decorateDayPanel(dialog,{date,records,links,events,contents:records.map(recordContents)});
  if (fresh) prioritizeArtwork(content.querySelector('.related-link-thumb:not(details:not([open]) *)'));
  dialog.dispatchEvent(new Event('dayline:day-panel-rendered', { bubbles: true }));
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
  (priorFocus && dialog.contains(priorFocus) ? priorFocus : close).focus({preventScroll:true});
}
export function renderSchedule(calendarTarget, detailsTarget, schedule, month, records = [], options = {}) {
  setScheduleEventArtwork(schedule?.events || []);
  const previousPanel=calendarTarget.id==='calendar' ? document.querySelector('#day-details-dialog') : null;
  const closing=Boolean(previousPanel?.dataset.closing);
  const inRenderedMonth=previousPanel?.dataset.date?.startsWith(month + '-');
  const openedDate=closing || previousPanel?.dataset.fromSearch ? null : previousPanel?.dataset.date;
  const retainPanel=Boolean(openedDate && inRenderedMonth);
  const focusedDate=document.activeElement?.matches('.mobile-date') && calendarTarget.contains(document.activeElement)
    ? document.activeElement.dataset.date : null;
  const panelScroll=previousPanel?.querySelector('.day-panel-content').scrollTop||0;
  const disclosureState=new Map([...(previousPanel?.querySelectorAll('.record-card')||[])].map(card=>[card.dataset.recordId,card.querySelector('.record-history-details')?.open]));
  const focusedSummary=document.activeElement?.matches('.record-history-details > summary') ? document.activeElement.closest('.record-card').dataset.recordId : null;
  const activeLink = document.activeElement?.matches('.day-panel-content a[href]') &&
    previousPanel?.contains(document.activeElement) ? document.activeElement : null;
  const activeRecord = activeLink?.closest('.record-card');
  if(previousPanel && !previousPanel.dataset.fromSearch && !inRenderedMonth)closeDayPanel();
  // Keep explicit user selection across data arrival, not the empty loading default.
  const selectedDate = calendarTarget.dataset.selectedDate;
  if (!selectedDate?.startsWith(month)) delete calendarTarget.dataset.selectedDate;
  calendarTarget.replaceChildren();
  detailsTarget?.replaceChildren();
  const [year, monthNumber] = month.split("-").map(Number);
  if (!year || monthNumber < 1 || monthNumber > 12) return;
  const firstDay = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const relevant = (schedule?.events || []).filter((event) => event.date.startsWith(month + "-"));
  const linksByDate=calendarArchiveLinks(schedule?.linksByDate || {},month);
  const today = kstDate();
  const observedFor=(date,events,dayRecords)=>date===today
    ? observedOutlookIds(events,dayRecords,options.dayOutcomes?.[date],linksByDate[date]) : null;
  const live=calendarTarget.id==='calendar' ? options.live : null;
  const inferredRestMode = options.inferredRestMode === 'likely_rest' ? 'likely_rest' : 'rest';
  const showLikelyRestLabel = Boolean(options.evidenceOnly && inferredRestMode === 'likely_rest');
  const outcomeFor=(date,events,dayRecords,observedOutlooks)=>projectDayOutcome(events,dayRecords,date,records,options.dayOutcomes?.[date],{
    today,live,links:linksByDate[date],restReady:options.restReady,restRange:options.restRange,observedOutlooks,evidenceOnly:options.evidenceOnly,
    inferredRestMode
  });
  const privateImages = Boolean(options.privateImages);
  const decoration=schedule?.decorations?.[month];
  const grid = el("div", "calendar theme-"+(decoration?.theme||'orange'));
  const overview = calendarTarget.id === 'calendar';
  const entryDate = [focusedDate, calendarTarget.dataset.keyboardDate, selectedDate, today]
    .find(date => date?.startsWith(month + '-')) || month + '-01';
  if (overview) {
    grid.setAttribute('role','group');
    grid.setAttribute('aria-label', `${year}년 ${monthNumber}월 날짜`);
    grid.setAttribute('aria-description','방향키로 날짜 이동, Enter로 열기');
    grid.addEventListener('keydown', event => navigateCalendarDate(event, grid, options.onAdjacentDate));
    grid.addEventListener('focusin', event => {
      const button=event.target.closest('.mobile-date');
      if (!button) return;
      const previous=grid.querySelector('.mobile-date[tabindex="0"]');
      if (previous && previous !== button) previous.tabIndex=-1;
      button.tabIndex=0;
      calendarTarget.dataset.keyboardDate=button.dataset.date;
    });
  }
  const compact = overview || Boolean(options.compact);
  const selectDay = date => {
    cancelCalendarDateOpening();
    calendarTarget.dataset.selectedDate=date;
    grid.querySelectorAll('.mobile-date:not(.quick-add-anchor)').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.date===date)));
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
      number.type='button';
      if (overview) number.tabIndex=-1;
      number.addEventListener('click',()=>options.onAdjacentDate(date));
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
    cell.append(el("span", "day-number", String(day)));
    if (date === today) { cell.setAttribute("aria-label", "오늘 " + titleForDate(date)); cell.append(el("span", "today-label", "오늘")); }
    // A broadcast belongs to its KST start date, including all of its night segments.
    const dayRecords = records.filter((r) => r.date === date).sort((a,b)=>a.startAt.localeCompare(b.startAt));
    const observed=overview ? observedFor(date,dayEvents,dayRecords) : null;
    const planView=dayPlanView(dayEvents.filter(event=>!observed?.has(event.id)),dayRecords,today);
    const outcome=overview ? outcomeFor(date,dayEvents,dayRecords,observed) : null;
    const onAir=outcome?.status==='live';
    const began=onAir && outcome.details;
    const archived=overview && date<today;
    const calendarEvents=overview ? (archived && outcome ? [] : planView.calendar) : dayEvents;
    const visibleEvents=overview && (onAir || dayRecords.length) ? [] : calendarEvents.slice(0,compact ? 1 : calendarEvents.length);
    const offEvent=calendarEvents.find(event=>eventKind(event)==='off');
    const hasPlan=calendarEvents.some(event=>eventKind(event)!=='off');
    // Use the same card and archive marker in hosted, local and static calendars.
    // Broadcast evidence affects the status, not the thumbnail layout.
    const upload=overview && (onAir || (!dayRecords.length && !hasPlan)) ? archiveUploadPreview(date,dayLinks) : null;
    const archivePreview=archiveDayPreview(date);
    const uploadOnly=upload && !calendarEvents.length && (!outcome || outcome.status==='no_record');
    const outOfRecordCoverage = Boolean(options.missingMonth || (options.restRange?.firstRecordedDate && date < options.restRange.firstRecordedDate));
    const unknown=uploadOnly && options.evidenceOnly && date<=today && !outOfRecordCoverage
      ? (date===today ? '방송 미정' : '휴방 미확인') : '';
    const carryoverRest=archived && outcome?.status==='continuation' && options.restReady &&
      !dayEvents.length && !dayLinks.some(link=>link.relation==='replay_hint');
    const carryoverRestText = showLikelyRestLabel ? '휴방 추정' : '휴방';
    const offDay=outcome ? carryoverRest || ['off','likely_rest'].includes(outcome.status) : offEvent?.status==='confirmed';
    const unverified=outcome?.status==='unverified';
    const historyOnly=!offDay && !uploadOnly && ['continuation','announcement','no_record','replay_hint'].includes(outcome?.status);
    const observedBroadcast=outcome?.status==='broadcast' && !dayRecords.length && !calendarEvents.length;
    const specialCard=onAir ? 'date-live-card' : uploadOnly || observedBroadcast ? 'date-upload-card' : '';
    if(historyOnly && outcome.status==='no_record')cell.classList.add('history-gap');
    const overnightNote=Boolean(outcome?.overnight);
    function appendOvernightNote(target,short=false){
      if(overnightNote)target.append(el('span','date-overnight-note',short?'밤샘':'전날 이어짐'));
    }
    function appendRestStatus(target,short=false){
      const content=el('span','date-rest-content');
      const label=el('span','date-rest-label');
      const moon=el('span','date-rest-moon','☾');moon.setAttribute('aria-hidden','true');
      const inferred=outcome?.status==='likely_rest' || carryoverRest;
      const restText=inferred && showLikelyRestLabel ? '휴방 추정' : '휴방';
      label.append(moon,el('span','',restText));
      if(inferred){
        label.title=restText+' · 새 방송 시작 기록이 없는 날';
        label.setAttribute('aria-label',label.title);
      }
      content.append(label);
      if(inferred)target.classList.add('is-estimate');
      if(inferred && showLikelyRestLabel)target.classList.add('is-estimate-label');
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
    function appendHistoryStatus(target,compact=false){
      const line=el('span','date-history-content');
      const continuation=outcome.status==='continuation';
      let label=outcome.label;
      if(compact && continuation)label=outcome.clock ? outcome.label.replace(' 방송','') : '이어짐';
      if(compact && outcome.status==='no_record')label='기록\n없음';
      const caption=continuation ? (outcome.clock || '이어짐') : outcome.status==='announcement'?'기록 없음':'';
      line.append(el('span','',label));
      if(caption && (!compact || (continuation && outcome.clock))){
        const endTime=compact?'~'+caption:caption+' 종료';
        line.append(el('span','date-history-caption',outcome.clock?endTime:caption));
      }
      target.append(line);
    }
    function appendOutcomeUpload(target){
      if(!upload?.image)return;
      const media=el('span','date-outcome-upload');
      media.setAttribute('aria-hidden','true');
      const caption=el('span','date-outcome-upload-caption');
      const platform=el('img','date-outcome-platform');
      platform.src=viewerAssetUrl('youtube-icon.png');platform.alt='';platform.width=16;platform.height=16;
      const uploadTypeLabel = upload.videoKind==='youtube_full_replay' || upload.channel==='다시보기'
        ? '다시보기 업로드' : (upload.videoKind==='youtube_edit' ? '편집본 업로드' : '유튜브 업로드');
      caption.append(platform,el('span','',uploadOnly && !unknown ? uploadTypeLabel : '업로드'));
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
      if(unknown){
        target.classList.add('upload-status');
        const content=el('span','date-rest-content');
        const label=el('span','date-rest-label',unknown);
        label.title='업로드한 날과 방송한 날은 다를 수 있어요.';
        content.append(label);target.append(content);
      }else if(!uploadOnly){
        const content=el('span','date-rest-content');
        content.append(el('span','date-rest-label',onAir?'방송 중':outcome.clock?outcome.label:'방송 확인'));
        if(!onAir && outcome.clock)content.append(el('span','date-live-start',outcome.clock+' 시작'));
        if(onAir && began)content.append(el('span','date-live-start',began));
        appendOvernightNote(content);
        target.append(content);
      }else target.classList.add('upload-only');
      appendOutcomeUpload(target);
    }
    const overviewData=overview && dayRecords.length ? recordOverview(dayRecords, dayEvents) : null;
    if(overview){
      const button=el('button','mobile-date');button.type='button';button.dataset.date=date;
      const number=el('span','calendar-date-number',String(day));
      button.append(number);
      button.tabIndex=date===entryDate ? 0 : -1;
      if(date===today)button.setAttribute('aria-current','date');
      button.setAttribute('aria-pressed',String(selectedDate===date));
      const upcomingBroadcasts=planView.upcoming.filter(event=>eventKind(event)!=='off' && !outlookLabel(event));
      const noticeLabels=[...new Set(planView.upcoming.map(outlookLabel).filter(Boolean))];
      const counts = [
        ['확정',upcomingBroadcasts.filter(e=>e.status==='confirmed').length],
        ['미확정',upcomingBroadcasts.filter(e=>e.status==='tentative').length],
        ['방송기록',dayRecords.length],
      ];
      const dayLabel = [
        titleForDate(date),
        unknown || carryoverRest && carryoverRestText || !uploadOnly && outcome?.label || (!dayRecords.length && calendarEvents.some(e=>eventKind(e)==='off') && '휴방'),
        ...counts.filter(([,n])=>n || !options.evidenceOnly).map(([label,n])=>label+' '+n),
        onAir && began,
        ...noticeLabels,
        planView.past.length && '지난 공지 '+planView.past.length,
        dayLinks.length && !upload && relatedLinkGroups(dayLinks).map(([heading])=>heading).join(' · ')+' '+dayLinks.length+'개',
      ];
      button.setAttribute('aria-label',dayLabel.filter(Boolean).join(' · '));
      const canQuickAdd = options.onQuickAdd && date >= today &&
        !dayEvents.length && !dayRecords.length && !dayLinks.length && !archivePreview && !outcome;
      if (canQuickAdd) {
        cell.classList.add('quick-add-cell');
        button.classList.add('quick-add-anchor');
        button.removeAttribute('aria-pressed');
        button.setAttribute('aria-label', `${titleForDate(date)} 일정 추가`);
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-haspopup', 'dialog');
        button.addEventListener('click', () => {
          cancelCalendarDateOpening();
          options.onQuickAdd(date, button);
        });
      } else {
        button.addEventListener('click', () => {
          selectDay(date);
          openDay(date, dayEvents, dayRecords, dayLinks, button, outcome, null, observed);
        });
      }
      cell.append(button);
      if(historyOnly)button.setAttribute('aria-label',titleForDate(date)+' · '+outcome.details+(dayLinks.length && !upload?' · 관련 링크 '+dayLinks.length+'개':''));
      else if(carryoverRest)button.setAttribute('aria-label',button.getAttribute('aria-label')+' · '+outcome.details);
      else if(overnightNote)button.setAttribute('aria-label',button.getAttribute('aria-label')+' · 전날 방송 이어짐');
      if(upload)button.setAttribute('aria-label',button.getAttribute('aria-label')+' · 유튜브 '+upload.summary);
      if(dayLinks.length) {
        const marker=el('span','day-replay-marker','↗');
        marker.setAttribute('aria-hidden','true');
        marker.title=upload?.summary || relatedLinkGroups(dayLinks).map(([heading])=>heading).join(' · ');
        marker.append(el('span','day-replay-label',dayLinks.some(link=>link.kind!=='cafe')?'영상':'일정 원문'));
        button.append(marker);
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
      if(!specialCard && !chipKind && outcome && !historyOnly)button.append(el('span','mobile-status status-chip '+(outcome.status==='broadcast'?'actual':unverified?'unverified':'off'),outcome.label));
      button.append(dots);
      if(archivePreview && !upload && !dayLinks.length)button.setAttribute('aria-label',button.getAttribute('aria-label')+' · '+archivePreview.label+' '+archivePreview.count+'개');
      if(specialCard){
        const mini=el('span','mobile-record-content '+specialCard);mini.setAttribute('aria-hidden','true');
        appendSpecialCard(mini);button.append(mini);button.classList.add('has-rest-card');
      }else if(dayRecords.length){
        const visual=overviewData.primary||visualFor(enrichRecordWithDayPlan(dayRecords[0], dayEvents)),mini=el('span','mobile-record-content');
        const label=calendarRecordLabel(visual,overviewData.primaryRecord || dayRecords[0]);
        button.setAttribute('aria-label',button.getAttribute('aria-label')+' · '+label);
        const art=representativeRecordImage([overviewData.primaryRecord || dayRecords[0]],visual,'');art.width=96;art.height=96;
        mini.append(art,el('span','',label));
        if(dayRecords.length>1)mini.append(el('small','',dayRecords.length+'회'));mini.setAttribute('aria-hidden','true');button.append(mini);button.classList.add('has-record');
      }else if((offDay || unverified || historyOnly) && !hasPlan){
        const mini=el('span','mobile-record-content '+(historyOnly?'date-history-card':unverified?'date-unverified-card':'date-rest-plain'));
        mini.setAttribute('aria-hidden','true');
        if(historyOnly)appendHistoryStatus(mini,true);
        else if(unverified)appendUnverifiedStatus(mini,true);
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
        const mini=el('span','mobile-plan-content');
        for (const event of upcomingBroadcasts.slice(0,2)) {
          const time=el(event.startAt ? 'time' : 'span','mobile-plan-time',event.startAt ? event.startAt.slice(11,16) : '시간 미정');
          if(event.startAt)time.dateTime=event.startAt;
          mini.append(time);
        }
        const label = visualFor(plan, privateImages).label;
        const title = el('span','mobile-plan-title',plan.title);
        if (label && label !== plan.title) title.dataset.category = label.split(' · ')[0];
        mini.append(title);
        mini.setAttribute('aria-hidden','true');
        button.setAttribute('aria-label',button.getAttribute('aria-label')+' · '+upcomingBroadcasts.map(event=>
          event.title+' · '+(event.startAt ? event.startAt.slice(11,16) : '시간 미정')).join(' · '));
        button.append(mini);
      }
    }
    if(specialCard){
      const link=el('a','calendar-event '+specialCard);link.href='#day-'+date;
      link.setAttribute('aria-label',[unknown || !uploadOnly && outcome?.label,onAir && began,upload && '유튜브 업로드'].filter(Boolean).join(' · '));
      appendSpecialCard(link);cell.append(link);
    }else if(!dayRecords.length && !calendarEvents.length && (outcome || upload || archivePreview)){
      const link=el('a','calendar-event '+(historyOnly?'date-history-card':unverified?'date-unverified-card':outcome||upload?'off':'archive-only tone-slate'));link.href='#day-'+date;
      if(!outcome && archivePreview?.image){
        const image=el('img','content-image');image.src=archivePreview.image;image.alt='';image.loading='lazy';image.decoding='async';link.append(image);
      }
      const label=archivePreview?.label;
      if(offDay){
        link.classList.add('date-rest-card');appendRestStatus(link);appendOutcomeUpload(link);
      }else if(historyOnly){
        appendHistoryStatus(link);appendOutcomeUpload(link);
      }else if(unverified){
        appendUnverifiedStatus(link);appendOutcomeUpload(link);
      }else{
        link.append(el('span','calendar-title',outcome?.label||upload?.title||archivePreview.title),el('span','calendar-status status-chip off',label));
        appendOvernightNote(link);
      }
      if(outcome || upload)link.title=[carryoverRest && carryoverRestText,outcome?.details,upload?.summary].filter(Boolean).join(' · ');
      cell.append(link);
    }
    for (const event of visibleEvents) {
      if(eventKind(event)==='off'){
        const link=el('a','calendar-event off'+(archived?' past':''));link.href='#event-'+event.id;link.dataset.eventId=event.id;
        if(overview && offDay && !hasPlan){
          link.classList.add('date-rest-card');appendRestStatus(link);appendOutcomeUpload(link);
        }else{
          const title=el('span','calendar-title');
          const moon=el('span','off-icon','☾');moon.setAttribute('aria-hidden','true');
          title.append(moon,el('span','off-title',archived?'휴방':'방송 쉬는 날'));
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
      const displayRecord=overview ? (overviewData?.primaryRecord || record) : enrichRecordWithDayPlan(record, dayEvents);
      const visual=overviewData?.primary || visualFor(displayRecord,privateImages),first=dayRecords[0]===record;
      const recTitle = effectiveRecordTitle(displayRecord, visual);
      const link = el("a", "calendar-event actual tone-"+visual.tone+(first?'':' compact-record')); link.href = (overview?"#day-":"#records-") + date;
      link.dataset.recordId = displayRecord.id; link.dataset.recordSource = displayRecord.source;
      link.title = "실제 방송 · " + recordRange(displayRecord) + " · " + recTitle;
      link.append(overview ? representativeRecordImage([displayRecord],visual,'content-image') : contentImage(displayRecord,privateImages));
      const count=overviewData?.contents.length||1;
      const headline=visual.displayName || (overview ? calendarRecordLabel(visual,displayRecord)+(count>1?' 외 '+(count-1)+'종':'') : recTitle);
      if(overview){if(dayRecords.length>1)link.append(el('span','calendar-content', '방송 '+dayRecords.length+'회'));}
      else link.append(el('span','calendar-content',visual.label+' · '+visual.type),el('span','calendar-time',recordRange(record)));
      link.append(el("span", "calendar-title", headline),el('span','calendar-status status-chip actual','완료'));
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

  if (overview && options.onQuickAdd && options.restReady && month > today.slice(0,7) &&
      !grid.querySelector('.calendar-day:not(.quick-add-cell)')) {
    const note = el('p','calendar-empty-month');
    note.append(el('strong','',`${monthNumber}월 일정 없음`), el('span','','날짜를 눌러 일정을 추가하세요.'));
    calendarTarget.append(note);
  }
  // Prioritize a single cover near the top of the active layout.
  if (overview && calendarTarget.isConnected && !calendarTarget.closest('[hidden]')) {
    const compactLayout = globalThis.matchMedia?.('(max-width: 760px)').matches;
    const cover = compactLayout ? '.mobile-record-content > img' : '.calendar-event > img.content-image';
    prioritizeArtwork(grid.querySelector('.calendar-day:nth-child(-n+21) ' + cover));
  }
  if (calendarTarget.id === 'calendar') {
    skinCalendar(grid, records, relevant, today, recordOverview, visualFor);
  }
  calendarTarget.append(grid);
  if(focusedDate) grid.querySelector('.mobile-date[data-date="'+focusedDate+'"]')?.focus({preventScroll:true});
  // A data refresh may update an already selected panel; never open one initially.
  if(retainPanel){
    const events=relevant.filter(e=>e.date===openedDate),dayRecords=records.filter(r=>r.date===openedDate);
    const observed=observedFor(openedDate,events,dayRecords);
    openDay(openedDate,events,dayRecords,linksByDate[openedDate] || [],grid.querySelector('.mobile-date[data-date="'+openedDate+'"]'),outcomeFor(openedDate,events,dayRecords,observed),null,observed);
    const panel=document.querySelector('#day-details-dialog');
    panel.querySelectorAll('.record-card').forEach(card=>{
      const history=card.querySelector('.record-history-details');
      const open=disclosureState.get(card.dataset.recordId);
      if(history && open !== undefined)history.open=open;
      if(history && card.dataset.recordId===focusedSummary)history.querySelector('summary').focus({preventScroll:true});
    });
    panel.querySelector('.day-panel-content').scrollTop=panelScroll;
    if (activeLink) {
      const replacement = [...panel.querySelectorAll('.day-panel-content a[href]')].find(link => {
        const record = link.closest('.record-card');
        return link.href === activeLink.href &&
          record?.dataset.recordId === activeRecord?.dataset.recordId &&
          record?.dataset.recordSource === activeRecord?.dataset.recordSource;
      });
      focusDayControl(replacement);
    }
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
