import { setupLocalCalendar } from './local-calendar.js';
import './dayline-data-source.mjs';
import './mast.js';
import { observationSnapshot, recordedStarts } from './observed-days.js';
import { selectCalendarDate, turnCalendar } from './cells.js';
import './dayline-install.js';
import { renderSchedule, closeDayPanel, openDay } from "./render.js";
import { coalesceRestartSplitRecords, projectBroadcastRecords } from './records.js';
import { enrichRecordWithDayPlan, loadPublishedGameArtwork, setScheduleEventArtwork, visualFor } from './content.js';
import { calendarLiveState, kstDate, partitionPlans, eventKind, nextBroadcast, adjacentObservedDays, observedDateRange, observedOutlookIds, outlookLabel, projectDayOutcome, coalesceRedundantScheduleEvents } from './plan-view.js';
import { initDayline, registerCalendarDateOpener, registerSearchDayOpener, calendarArchiveLinks, requestCalendarDate, loadCalendarArchive } from './dayline.js';

initDayline();

const pack = globalThis.DAYLINE_CHANNEL_PACK?.streamer || {};
const rawPackBase = typeof pack.basePath === "string" ? pack.basePath.trim() : "";
const BASE = !rawPackBase ? "" : (rawPackBase === "/" ? "" : "/" + rawPackBase.replace(/^\/+|\/+$/g, ""));
const dataSource = globalThis.DaylineDataSource?.createDataSource
  ? globalThis.DaylineDataSource.createDataSource()
  : null;
const isLoopbackHost = typeof location !== 'undefined' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
const isStaticMode = dataSource?.mode === 'static-json' || (document?.querySelector?.('meta[name="dayline-data-mode"]')?.getAttribute('content') || '').trim() === 'static-json';
const isWidgetMode = document?.documentElement?.dataset?.widget === '1';
const hasViewerQuery = typeof location !== 'undefined' && new URLSearchParams(location.search || '').get('viewer') === '1';
const isViewerOnly = hasViewerQuery || (document?.querySelector?.('meta[name="dayline-viewer-only"]')?.getAttribute('content') || '').trim() === 'true';

if (!isViewerOnly && isLoopbackHost && !isStaticMode && !isWidgetMode) {
  const tools = document.querySelector('.preview-header-tools');
  if (tools && !document.querySelector('#preview-studio-link')) {
    const studioLink = document.createElement('a');
    studioLink.id = 'preview-studio-link';
    studioLink.className = 'home-link';
    studioLink.href = './studio/';
    studioLink.textContent = '✏️ 편집 화면';
    tools.prepend(studioLink);
  }
} else if (isViewerOnly) {
  document.querySelector('#preview-studio-link')?.remove();
}

const widgetTopbar = document.querySelector('#widget-topbar');
const widgetStudioLink = document.querySelector('#widget-edit-studio');
if (isWidgetMode && widgetTopbar) {
  widgetTopbar.hidden = false;
  if (widgetStudioLink) {
    widgetStudioLink.hidden = !(!isViewerOnly && isLoopbackHost && !isStaticMode);
  }
}

const subscribeOpenBtn = document.querySelector('#calendar-subscribe-open');
const subscribeDialog = document.querySelector('#calendar-subscribe-dialog');
if (subscribeOpenBtn && subscribeDialog) {
  const pageBaseUrl = new URL('./', location.href.split('#')[0].split('?')[0]).href;
  const icsUrl = new URL('schedule.ics', pageBaseUrl).href;
  const feedUrl = new URL(isStaticMode ? 'public-schedule.json' : 'api/public-schedule', pageBaseUrl).href;
  const webcalLink = document.querySelector('#subscribe-webcal-link');
  const dlIcsLink = document.querySelector('#subscribe-download-ics');
  const feedUrlInput = document.querySelector('#subscribe-feed-url');
  const subStatus = document.querySelector('#calendar-subscribe-status');
  const loopbackNote = document.querySelector('#subscribe-loopback-note');

  if (dlIcsLink) dlIcsLink.href = icsUrl;
  if (feedUrlInput) feedUrlInput.value = feedUrl;
  if (webcalLink) {
    webcalLink.href = isLoopbackHost ? icsUrl : icsUrl.replace(/^https?:\/\//i, 'webcal://');
    if (isLoopbackHost) webcalLink.setAttribute('download', 'schedule.ics');
  }
  if (loopbackNote) loopbackNote.hidden = !isLoopbackHost;

  subscribeOpenBtn.addEventListener('click', () => {
    if (subStatus) subStatus.textContent = '';
    subscribeDialog.showModal();
  });
  document.querySelector('#calendar-subscribe-close')?.addEventListener('click', () => subscribeDialog.close());
  subscribeDialog.addEventListener('click', event => {
    if (event.target !== subscribeDialog) return;
    const b = subscribeDialog.getBoundingClientRect();
    if (event.clientX < b.left || event.clientX > b.right || event.clientY < b.top || event.clientY > b.bottom) {
      subscribeDialog.close();
    }
  });
  document.querySelector('#subscribe-copy-ics')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard?.writeText?.(icsUrl);
      if (subStatus) subStatus.textContent = 'Google 캘린더 구독용 .ics 주소를 복사했습니다.';
    } catch {
      if (subStatus) subStatus.textContent = icsUrl;
    }
  });
  document.querySelector('#subscribe-copy-feed')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard?.writeText?.(feedUrl);
      if (subStatus) subStatus.textContent = '합방 조율용 공개 일정 URL을 복사했습니다.';
    } catch {
      if (subStatus) subStatus.textContent = feedUrl;
    }
  });
}

// Notification guide modal wiring (.alert-info -> #notification-guide)
const alertInfoBtn = document.querySelector('.alert-info');
const notificationGuide = document.querySelector('#notification-guide');
if (alertInfoBtn && notificationGuide) {
  alertInfoBtn.addEventListener('click', () => notificationGuide.showModal());
  notificationGuide.addEventListener('click', event => {
    if (event.target !== notificationGuide) return;
    const b = notificationGuide.getBoundingClientRect();
    if (event.clientX < b.left || event.clientX > b.right || event.clientY < b.top || event.clientY > b.bottom) {
      notificationGuide.close();
    }
  });
}
const monthInput = document.querySelector("#month");
const calendar = document.querySelector("#calendar");
const summary = document.querySelector("#schedule-summary");
const notice = document.querySelector("#schedule-notice");
document.querySelector('#notice-slot').append(notice);
const calendarGuide = document.querySelector('#calendar-guidance');
const calendarGuideToggle = document.querySelector('#calendar-guide-toggle');
function setGuideOpen(open) {
  calendarGuide.hidden = !open;
  calendarGuideToggle.setAttribute('aria-expanded', String(open));
}
calendarGuideToggle.addEventListener('click', () => setGuideOpen(calendarGuide.hidden));
const notificationForm = document.querySelector("#notification-form");
const notificationStatus = document.querySelector("#notification-status");
const unsubscribeButton = document.querySelector("#unsubscribe");
const subscribeButton=notificationForm.querySelector('button[type=submit]');
function updateTentativeOption(){notificationForm.elements.tentative.disabled=!notificationForm.elements.changes.checked;}
notificationForm.elements.changes.addEventListener('change',updateTentativeOption);
updateTentativeOption();
document.querySelector('#test-notification').addEventListener('click',async(event)=>{
  const button=event.currentTarget;button.disabled=true;
  try{
    if(!pushReady()||Notification.permission!=='granted')throw new Error('먼저 이 브라우저에서 웹 알림을 허용해 주세요.');
    const reg=await registration();
    await navigator.serviceWorker.ready;
    const notifyTitle=`${pack.name||pack.shortName||'Creator'} 일정 · 알림 테스트`;
    const notifyIcon=BASE+'/'+String(pack.heroSticker||'./assets/cva-logo.svg').replace(/^\.?\//,'');
    const notifyTag=`${pack.slug||'creator'}-notification-test`;
    await reg.showNotification(notifyTitle,{body:'이 알림이 Windows 화면에 표시되는지 확인해 주세요.',
      icon:notifyIcon,tag:notifyTag,data:{url:BASE+'/'}});
    notificationStatus.textContent='브라우저에 테스트 알림 표시를 요청했습니다. 배너가 없으면 Windows 알림 설정을 확인해 주세요.';
  }catch(error){notificationStatus.textContent=error.message;}finally{button.disabled=false;}
});
// Optional artwork analysis never blocks schedule rendering if the bundle fails.
let contrastModule;
function enhanceCardText() {
  contrastModule ||= import('./card-contrast.js').catch(()=>null);
  void contrastModule.then(module=>module?.enhanceCalendar(calendar)).catch(()=>{});
}
let currentSchedule = null;
let scheduleFailed=false;
const scheduleError=document.createElement('p');scheduleError.className='calendar-load-error';scheduleError.hidden=true;scheduleError.setAttribute('role','status');document.querySelector('#calendar-section').prepend(scheduleError);
let recordsRequest = 0;
let renderedMonth;
let renderedKstDate = kstDate();
const nextButton=document.querySelector('#next-broadcast');
let nextEvent=null,openingNext=false;
function updateNextBroadcast(){
  nextEvent=nextBroadcast(coalesceRedundantScheduleEvents(currentSchedule?.events || []));
  if(!nextButton)return;
  nextButton.disabled=!nextEvent || openingNext;
  const meta=document.querySelector('#next-broadcast-meta'),title=document.querySelector('#next-broadcast-title');
  if(!meta||!title)return;
  if(!nextEvent){meta.textContent='다음 방송';title.textContent=scheduleFailed?'일정을 불러오지 못했어요':currentSchedule?'아직 예정된 방송이 없어요':'등록된 일정을 기다리고 있어요';nextButton.removeAttribute('title');return;}
  const date=nextEvent.date===kstDate()?'오늘':new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',weekday:'short'}).format(new Date(nextEvent.date+'T12:00:00+09:00'));
  const time=nextEvent.startAt ? nextEvent.startAt.slice(11,16) : '시간 미정';
  const status=nextEvent.status==='tentative'?'미확정':'';
  meta.textContent=['다음 방송',date,time,status].filter(Boolean).join(' · ');
  title.textContent=nextEvent.title;nextButton.title=meta.textContent+' · '+nextEvent.title;
}
if(nextButton){
  nextButton.addEventListener('click',async()=>{
    if(!nextEvent || openingNext)return;
    const date=nextEvent.date;openingNext=true;nextButton.disabled=true;
    try{const opened=await requestCalendarDate(date);if(opened===false){scheduleError.hidden=false;scheduleError.textContent='이 날짜를 불러오지 못했습니다. 달을 다시 선택해 주세요.';}
    }finally{openingNext=false;updateNextBroadcast();}
  });
}
const localCalendar = isLoopbackHost && !isViewerOnly && !isStaticMode && dataSource?.mode === 'local-api'
  ? setupLocalCalendar({
      calendar, scheduleError, widget: isWidgetMode,
      reload: async () => {
        monthRecordsCache.clear();
        monthObservationsCache.clear();
        await loadSchedule();
      },
      onPrevMonth: () => moveMonth(-1),
      onNextMonth: () => moveMonth(1),
      onOpenDate: date => window.openScheduleDate(date),
      onToday: () => document.querySelector('#today-month').click(),
      onSelectMonth: value => {
        monthInput.value = value;
        monthInput.dispatchEvent(new Event('change'));
      },
    })
  : null;

function currentKstMonth() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit"
  }).formatToParts(new Date());
  const year = parts.find((item) => item.type === "year").value;
  const month = parts.find((item) => item.type === "month").value;
  return year + "-" + month;
}

function moveMonth(offset) {
  const [year, month] = monthInput.value.split("-").map(Number);
  const moved = new Date(Date.UTC(year, month - 1 + offset, 1));
  monthInput.value = moved.getUTCFullYear() + "-" + String(moved.getUTCMonth() + 1).padStart(2, "0");
  render(true);
}
function adjacentDate(date) {
  monthInput.value = date.slice(0,7);
  selectCalendarDate(calendar, date);
  render(true);
  calendar.querySelector(`.mobile-date[data-date="${date}"]`)?.focus();
}

const MONTH_FETCH_TTL_MS = 30_000;
const monthRecordsCache = new Map();
const monthObservationsCache = new Map();

async function loadMonthRecords(month) {
  const entry = monthRecordsCache.get(month);
  if (entry && (entry.settledAt == null || Date.now() - entry.settledAt < MONTH_FETCH_TTL_MS)) {
    return entry.promise;
  }
  const promise = (async () => {
    const result = dataSource
      ? await dataSource.fetchRecords(month)
      : await (async () => {
          const response = await fetch(BASE + '/api/records?month=' + month, {cache:'no-store'});
          if (!response.ok) throw new Error('RECORDS_UNAVAILABLE');
          return response.json();
        })();
    if (result?.month !== month || !Array.isArray(result.records)) throw new Error('INVALID_RECORDS');
    // The Worker returns at most 2,000 rows. A capped result cannot establish absence.
    const complete = result.records.length < 2000 && result.complete !== false &&
      result.partial !== true && result.truncated !== true;
    return {records:coalesceRestartSplitRecords(projectBroadcastRecords(result.records)),days:result.days,complete};
  })();
  const recordEntry = { promise, settledAt: null };
  monthRecordsCache.set(month, recordEntry);
  promise.then(() => { recordEntry.settledAt = Date.now(); }, () => { if (monthRecordsCache.get(month) === recordEntry) monthRecordsCache.delete(month); });
  return promise;
}

function updateLiveNowBanner(liveNow, live) {
  const banner = document.querySelector('#live-now-banner');
  if (!banner) return;
  if (!live) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  banner.replaceChildren();
  banner.hidden = false;
  const badge = document.createElement('span');
  badge.className = 'live-now-badge';
  badge.textContent = '🔴 지금 생방송 중';
  const copy = document.createElement('div');
  copy.className = 'live-now-copy';
  const titleEl = document.createElement('strong');
  titleEl.textContent = liveNow?.title || '치지직 생방송 진행 중';
  const metaParts = [];
  if (liveNow?.category) metaParts.push(liveNow.category);
  if (Number.isFinite(Number(liveNow?.concurrentViewers)) && Number(liveNow.concurrentViewers) > 0) {
    metaParts.push(`${Number(liveNow.concurrentViewers).toLocaleString('ko-KR')}명 시청 중`);
  }
  copy.append(titleEl);
  if (metaParts.length) {
    const metaEl = document.createElement('span');
    metaEl.className = 'live-now-meta';
    metaEl.textContent = metaParts.join(' · ');
    copy.append(metaEl);
  }
  if (Array.isArray(liveNow?.tags) && liveNow.tags.length) {
    const tagRow = document.createElement('div');
    tagRow.className = 'record-tag-row live-now-tags';
    for (const tag of liveNow.tags.slice(0, 6)) {
      const chip = document.createElement('span');
      chip.className = 'record-tag-pill';
      chip.textContent = `#${tag}`;
      tagRow.append(chip);
    }
    copy.append(tagRow);
  }
  banner.append(badge, copy);
  const liveHref = liveNow?.liveUrl || (pack.channelId && /^[0-9a-f]{32}$/i.test(pack.channelId) ? `https://chzzk.naver.com/live/${pack.channelId}` : '');
  if (liveHref) {
    const anchor = document.createElement('a');
    anchor.className = 'live-now-link';
    anchor.href = liveHref;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = '방송 보러가기 ↗';
    banner.append(anchor);
  }
}

async function loadMonthObservations(month) {
  if (dataSource?.mode === 'static-json') {
    return recordedStarts(month,await loadMonthRecords(month),kstDate);
  }
  const entry = monthObservationsCache.get(month);
  if (entry && (entry.settledAt == null || Date.now() - entry.settledAt < MONTH_FETCH_TTL_MS)) {
    return entry.promise;
  }
  const promise = (async () => {
    const response=await fetch(BASE+'/api/observations?month='+month,{cache:'no-store',signal:AbortSignal.timeout(8000)});
    if(!response.ok)throw new Error('OBSERVATIONS_UNAVAILABLE');
    const result=await response.json();
    if(result?.month!==month || !Array.isArray(result.days))throw new Error('INVALID_OBSERVATIONS');
    const snapshot=observationSnapshot(month,result);
    const {outcomes}=snapshot;
    if(result.current?.status==='OPEN' && Number.isSafeInteger(result.current.openedAtMs) && result.current.openedAtMs>0 && result.current.openedAtMs<=Date.now()){
      const date=kstDate(new Date(result.current.openedAtMs));
      if(date.startsWith(month+'-'))outcomes[date]={...outcomes[date],started:true,
        liveStartAtMs:result.current.openedAtMs,liveCheckedAtMs:result.current.checkedAtMs};
    }
    return {...snapshot, current:result.current, liveNow:result.liveNow};
  })();
  const obsEntry = { promise, settledAt: null };
  monthObservationsCache.set(month, obsEntry);
  promise.then(() => { obsEntry.settledAt = Date.now(); }, () => { if (monthObservationsCache.get(month) === obsEntry) monthObservationsCache.delete(month); });
  return promise;
}

// A direct link or a search hit can open outside the visible calendar. Only a
// still-empty past date needs to wait for its own side of the month boundary.
async function openedDayOutcome(date,events,records,monthRecords,snapshot,options) {
  const outcomes=snapshot?.outcomes;
  const project=restRange=>projectDayOutcome(events,records,date,monthRecords,outcomes?.[date],{...options,restRange});
  const result=project(observedDateRange(outcomes));
  const today=kstDate();
  if(!options.restReady || date>=today || (result && !['unverified','no_record'].includes(result.status)))return result;
  const edges=await adjacentObservedDays(date.slice(0,7),outcomes,loadMonthObservations,today,date,snapshot.adjacent);
  return project(observedDateRange({...outcomes,...edges}));
}

let refreshObservations;
async function render(turn = false) {
  const month = monthInput.value, request = ++recordsRequest;
  const direction = turn && renderedMonth ? month.localeCompare(renderedMonth) : 0;
  renderedMonth = month;
  renderedKstDate=kstDate();
  const monthEvents = partitionPlans((currentSchedule?.events || []).filter(event => event.date.startsWith(month)),renderedKstDate).upcoming;
  const notices=monthEvents.filter(outlookLabel).length;
  const broadcasts=monthEvents.filter(event=>eventKind(event)!=='off' && !outlookLabel(event));
  const off=monthEvents.length-broadcasts.length-notices;
  const confirmed = broadcasts.filter(event => event.status === 'confirmed').length;
  const monthSummary = `확정 ${confirmed} · 미확정 ${broadcasts.length-confirmed}`+(off?` · 휴방 ${off}`:'')+(notices?` · 방송 공지 ${notices}`:'');
  updateNextBroadcast();
  summary.textContent = monthSummary;
  document.querySelector("#month-title").textContent = `${month.slice(0,4)}년 ${Number(month.slice(5))}월`;
  let monthRecords=[],dayOutcomes={},live=null,recordsComplete=false,observationsReady=false,archiveReady=false;
  const paint=()=>{
    if(request!==recordsRequest)return;
    const active = document.activeElement;
    const focusDate = calendar.contains(active) && active.dataset.date;
    renderSchedule(calendar,null,currentSchedule,month,monthRecords,{onAdjacentDate:adjacentDate,live,dayOutcomes,restReady:Boolean(!scheduleFailed && currentSchedule && recordsComplete && observationsReady && archiveReady),
      restRange:observedDateRange(dayOutcomes),
      onQuickAdd: localCalendar && currentSchedule && !scheduleFailed && recordsComplete
        ? localCalendar.openCalendarQuickPlan : null});
    localCalendar?.update({ schedule: currentSchedule, month, live, streamerName: currentSchedule?.streamer || pack.name });
    if (focusDate) {
      const control = active.classList.contains('parts-switch') ? 'parts-switch' : 'mobile-date';
      const target = calendar.querySelector(`.${control}[data-date="${focusDate}"]`) || calendar.querySelector(`.mobile-date[data-date="${focusDate}"]`);
      target?.focus({ preventScroll: true });
    }
    enhanceCardText();
  };
  paint();
  // Observation failures never hold up the independent broadcast-record view.
  let latest, loading=false, observedEdges={}, archiveSettled=false;
  refreshObservations=async ()=>{
    if(archiveSettled && (!archiveReady || !recordsComplete)){
      void render();
      return;
    }
    if(live && !calendarLiveState(latest)){
      live=null;
      updateLiveNowBanner(null,null);
      paint();
    }
    if(loading)return;
    loading=true;
    const snapshot=await loadMonthObservations(month).catch(()=>null);
    loading=false;
    if(request!==recordsRequest)return;
    const observationsChanged=snapshot && (snapshot.complete!==observationsReady ||
      JSON.stringify(snapshot.outcomes)!==JSON.stringify(latest?.outcomes));
    if(snapshot) {
      if(!snapshot.complete)observedEdges={};
      dayOutcomes={...snapshot.outcomes,...observedEdges};
      latest=snapshot;
    }
    const next=calendarLiveState(latest);
    const changed=next?.startDate!==live?.startDate || next?.startTime!==live?.startTime;
    if(changed || !observationsReady || latest?.liveNow)updateLiveNowBanner(latest?.liveNow,next);
    if(window.refreshWeekStatus)window.refreshWeekStatus(next);
    if(snapshot)observationsReady=snapshot.complete;
    // Retry missing boundaries on refresh. Never mix the previous month's
    // response with a new selection or a newer observation snapshot.
    if(snapshot?.complete && currentSchedule && !scheduleFailed){
      void adjacentObservedDays(month,snapshot.outcomes,loadMonthObservations,renderedKstDate,null,snapshot.adjacent).then(edges=>{
        if(request!==recordsRequest || latest!==snapshot || JSON.stringify(edges)===JSON.stringify(observedEdges))return;
        observedEdges=edges;
        dayOutcomes={...snapshot.outcomes,...edges};
        if(archiveReady && recordsComplete)paint();
      });
    }
    const ended=live && !next;
    live=next;
    if(ended && month===currentKstMonth()){
      monthRecordsCache.delete(month);
      void render();
    }else if(observationsChanged || changed)paint();
  };
  void refreshObservations();
  const recordStatus = document.querySelector("#records-status");
  calendar.setAttribute('aria-busy','true');
  document.querySelector('#content-legend').replaceChildren();
  recordStatus.textContent = "방송기록을 불러오는 중입니다.";
  try {
    const {records,complete} = await loadMonthRecords(month);
    if (request !== recordsRequest) return false;
    monthRecords=records;recordsComplete=complete;paint();
    if(!scheduleFailed){scheduleError.hidden=true;scheduleError.textContent='';}
    // Only decorate a user month change after its final data arrives.
    turnCalendar(calendar, direction);
    const legend=document.querySelector('#content-legend');legend.replaceChildren();
    setScheduleEventArtwork(currentSchedule?.events || []);
    const scheduleByDate = new Map();
    for (const ev of currentSchedule?.events || []) {
      if (!scheduleByDate.has(ev.date)) scheduleByDate.set(ev.date, []);
      scheduleByDate.get(ev.date).push(ev);
    }
    const items=[
      ...(currentSchedule?.events||[]).filter(e=>e.date.startsWith(month)),
      ...records.map(r => enrichRecordWithDayPlan(r, scheduleByDate.get(r.date) || []))
    ];
    const seen=new Set();
    for(const item of items){if(eventKind(item)==='off')continue;const visual=visualFor(item);const legendKey=visual.key==='game'?'game:'+visual.label:visual.key;if(seen.has(legendKey))continue;seen.add(legendKey);
      const label=document.createElement('span');label.className='content-label tone-'+visual.tone;label.textContent=visual.label;legend.append(label);}
    recordStatus.textContent = `${month.slice(0,4)}년 ${Number(month.slice(5))}월 · 완료 방송기록 ${records.length}개`;
    if(!complete){
      recordStatus.textContent = '일부 방송기록만 표시됩니다. 달을 다시 선택해 주세요.';
      setGuideOpen(true);
    }
    summary.textContent = monthSummary + ` · 방송기록 ${records.length}개`;
    return true;
  } catch {
    if (request === recordsRequest) {
      recordStatus.textContent = "방송기록을 불러오지 못했습니다. 달을 다시 선택해 주세요.";
      setGuideOpen(true);
    }
    return false;
  } finally {
    if (request === recordsRequest) {
      calendar.setAttribute('aria-busy','false');
      void loadCalendarArchive(month,currentSchedule,monthRecords).then(loaded=>{if(request===recordsRequest){archiveSettled=true;archiveReady=loaded;paint();}});
    }
  }
}

async function loadSchedule() {
  try {
    const [result] = await Promise.all([
      dataSource
        ? dataSource.fetchSchedule()
        : fetch(BASE + "/api/schedule", { cache: "no-store" }).then(res => {
            if (!res.ok) throw new Error("일정을 불러오지 못했습니다.");
            return res.json();
          }),
      loadPublishedGameArtwork({base:BASE})
    ]);
    currentSchedule = result.schedule;
    scheduleFailed=false;
    const widgetNameNode = document.querySelector('#widget-streamer-name');
    if (widgetNameNode) {
      widgetNameNode.textContent = currentSchedule?.streamer || pack.name || 'DAYLINE';
    }
    if (currentSchedule) {
      const upcoming = partitionPlans(currentSchedule.events).upcoming.filter(event=>eventKind(event)!=='off');
      const confirmed = upcoming.filter((event) => event.status === "confirmed").length;
      const tentative = upcoming.length - confirmed;
      summary.textContent = `확정 ${confirmed}건 · 미확정 ${tentative}건`;
      const noticeText = (currentSchedule.notice || '').trim();
      notice.hidden = !noticeText;
      notice.replaceChildren();
      if (noticeText) {
        notice.hidden = false;
        const heading = document.createElement("strong");
        heading.textContent = "시청 안내";
        const text = document.createElement("p");
        text.textContent = noticeText;
        notice.replaceChildren(heading, text);
      }
    } else {
      summary.textContent = "첫 일정 게시를 기다리고 있습니다.";
    }
    render();
  } catch {
    scheduleFailed=true;scheduleError.hidden=false;scheduleError.textContent='예정 일정을 불러오지 못했습니다. 확인된 방송기록은 계속 볼 수 있습니다.';
    updateNextBroadcast();
  }
}

function pushReady() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window &&
    window.isSecureContext;
}

function keyBytes(base64url) {
  const padded = base64url + "=".repeat((4 - base64url.length % 4) % 4);
  const value = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(value, (character) => character.charCodeAt(0));
}

async function registration() {
  return navigator.serviceWorker.register(BASE + "/sw.js", { scope: BASE + "/" });
}

function showPushFallback(message) {
  notificationStatus.textContent = message + ' ';
  if (subscribeDialog) {
    const linkBtn = document.createElement('button');
    linkBtn.type = 'button';
    linkBtn.className = 'inline-subscribe-link';
    linkBtn.textContent = '달력 구독(.ics) 열기';
    linkBtn.addEventListener('click', () => subscribeDialog.showModal());
    notificationStatus.append(linkBtn);
  }
  subscribeButton.disabled = true;
}

async function updateSubscriptionState() {
  if (isStaticMode) {
    showPushFallback('정적 공개 모드에서는 실시간 웹 푸시 알림을 지원하지 않아요.');
    return;
  }
  if (!pushReady()) {
    notificationStatus.textContent = "이 브라우저에서는 웹 푸시 알림을 사용할 수 없습니다.";
    subscribeButton.disabled = true;
    return;
  }
  if (Notification.permission === "denied") {
    notificationStatus.textContent = "브라우저 설정에서 이 사이트의 알림 차단을 해제해 주세요.";
    subscribeButton.disabled = true;
    return;
  }
  try {
    const reg = await registration();
    const subscription = await reg.pushManager.getSubscription();
    unsubscribeButton.hidden = !subscription;
    if (subscription) {
      const preferences=await action('/api/notifications/preferences',{subscription:subscription.toJSON()});
      if (preferences.subscribed) {
        notificationForm.elements.changes.checked=preferences.notifyChanges;
        notificationForm.elements.start.checked=preferences.notifyStart;
        notificationForm.elements.live.checked=preferences.notifyLive;
        notificationForm.elements.tentative.checked=preferences.notifyTentative;
        updateTentativeOption();
        subscribeButton.textContent='알림 설정 저장';
        notificationStatus.textContent = "이 기기에서 알림을 받고 있습니다. 변경 후 알림 설정을 저장해 주세요.";
      } else notificationStatus.textContent='이 기기의 알림 신청을 다시 저장해 주세요.';
    }
  } catch {
    notificationStatus.textContent = "알림 상태를 확인하지 못했습니다.";
  }
}

async function action(path, body) {
  const response = await fetch(BASE + path, {
    method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-TTaem-Schedule-Action": "1" },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "요청이 실패했습니다.");
  return result;
}

notificationForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!pushReady()) return;
  const changes = notificationForm.elements.changes.checked;
  const start = notificationForm.elements.start.checked;
  const live = notificationForm.elements.live.checked;
  if (!changes && !start && !live) {
    notificationStatus.textContent = "받을 알림 종류를 하나 이상 선택해 주세요.";
    return;
  }
  const button = notificationForm.querySelector("button[type=submit]");
  button.disabled = true;
  notificationStatus.textContent = "알림을 연결하는 중입니다.";
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error("알림이 허용되지 않았습니다. 브라우저 설정을 확인해 주세요.");
    const keyResponse = await fetch(BASE + "/api/notifications/key");
    if (keyResponse.status === 404 || keyResponse.status === 503) {
      showPushFallback("이 서버에서는 아직 웹 푸시 알림이 설정되지 않았어요.");
      return;
    }
    if (!keyResponse.ok) throw new Error("알림 기능을 준비 중입니다.");
    const { publicKey } = await keyResponse.json();
    const reg = await registration();
    let subscription = await reg.pushManager.getSubscription();
    if (!subscription) {
      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: keyBytes(publicKey)
      });
    }
    await action("/api/notifications/subscribe", {
      subscription: subscription.toJSON(), notifyChanges: changes, notifyStart: start,
      notifyLive: live,
      notifyTentative: notificationForm.elements.tentative.checked
    });
    notificationStatus.textContent = "알림 신청을 저장했습니다.";
    unsubscribeButton.hidden = false;
    subscribeButton.textContent='알림 설정 저장';
  } catch (error) {
    notificationStatus.textContent = error.message || "알림 신청에 실패했습니다.";
  } finally {
    button.disabled = false;
  }
});

unsubscribeButton.addEventListener("click", async () => {
  try {
    const reg = await registration();
    const subscription = await reg.pushManager.getSubscription();
    if (!subscription) return;
    await action("/api/notifications/unsubscribe", { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
    unsubscribeButton.hidden = true;
    subscribeButton.textContent='웹 알림 허용하기';
    notificationStatus.textContent = "이 기기의 알림을 해제했습니다.";
  } catch {
    notificationStatus.textContent = "알림 해제에 실패했습니다. 다시 시도해 주세요.";
  }
});

registerSearchDayOpener(async (item, origin, isCurrent, exact)=>{
  try {
    const month=item.date.slice(0,7);
    const observations=loadMonthObservations(month).catch(()=>null);
    const {records:monthRecords,complete}=await loadMonthRecords(month);
    if(!isCurrent())return null;
    const [snapshot,archiveReady]=await Promise.all([observations,loadCalendarArchive(month,currentSchedule,monthRecords)]);
    if(!isCurrent())return null;
    const records=monthRecords.filter(record=>record.date===item.date);
    const matching=exact ? records.filter(record=>{
      if(Array.isArray(record.mergedRecordKeys) && (record.mergedRecordKeys.includes(item.key) || (item.broadcastId && record.mergedRecordKeys.includes(item.broadcastId))))return true;
      if(record.source!==item.source)return false;
      if(item.broadcastId&&item.broadcastStartAt)return record.broadcastId===item.broadcastId &&
        Date.parse(record.broadcastStartAt)===Date.parse(item.broadcastStartAt);
      const id=/^\d{4}-\d{2}-\d{2}T/.test(record.id)&&Number.isFinite(Date.parse(record.id))
        ? new Date(record.id).toISOString() : record.id;
      return item.key==='record:'+record.source+':'+id;
    }) : [];
    const events=(currentSchedule?.events||[]).filter(event=>event.date===item.date);
    const links=calendarArchiveLinks(currentSchedule?.linksByDate||{},month)[item.date]||[];
    const selected=matching.length===1 ? matching[0] : null;
    const outcomes=snapshot?.outcomes;
    const observed=item.date===kstDate() ? observedOutlookIds(events,records,outcomes?.[item.date],links) : null;
    const outcome=await openedDayOutcome(item.date,events,records,monthRecords,snapshot,{
      links,restReady:Boolean(!scheduleFailed && currentSchedule && complete && snapshot?.complete && archiveReady),observedOutlooks:observed});
    if(!isCurrent())return null;
    openDay(item.date,events,records,links,origin,outcome,{exact,id:selected?.id,source:selected?.source},observed);
    return true;
  } catch {return false;}
});
registerCalendarDateOpener(async (date,isCurrent)=>{
  closeDayPanel();monthInput.value=date.slice(0,7);
  const rendering=render(),request=recordsRequest,loaded=await rendering;
  if(request!==recordsRequest || monthInput.value!==date.slice(0,7) || !isCurrent())return null;
  if(!loaded)return false;
  const target=calendar.querySelector('.mobile-date[data-date="'+date+'"]');
  if(!target)return false;
  target.focus({preventScroll:true});target.click();return true;
});
// Allow weekly ticket/day buttons and #day-YYYY-MM-DD links (e.g. from cafe.html) to open the detail panel.
window.openScheduleDate = async (date, origin = null) => {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(date || '')) return false;
  const month = date.slice(0, 7);
  selectCalendarDate(calendar, date);
  if (monthInput.value !== month) {
    monthInput.value = month;
    await render();
  }
  const [recordsRes, obsSnap] = await Promise.all([
    loadMonthRecords(month).catch(() => ({ records: [], complete: false })),
    loadMonthObservations(month).catch(() => null),
  ]);
  const monthRecords = recordsRes.records || [];
  const archiveReady = await loadCalendarArchive(month, currentSchedule, monthRecords);
  const dayRecords = monthRecords.filter(r => r.date === date);
  const dayEvents = (currentSchedule?.events || []).filter(e => e.date === date);
  const dayLinks = calendarArchiveLinks(currentSchedule?.linksByDate || {}, month)[date] || [];
  const outcomes = obsSnap?.outcomes;
  const observed = date === kstDate() ? observedOutlookIds(dayEvents, dayRecords, outcomes?.[date], dayLinks) : null;
  const live = date === kstDate() && obsSnap ? calendarLiveState(obsSnap) : null;
  if (monthInput.value !== month || calendar.dataset.selectedDate !== date) return false;
  const outcome = live
    ? { status: 'live', label: '방송 중', details: live.startDate === date ? live.startTime + ' 시작' : '전날부터', startedToday: live.startDate === date }
    : await openedDayOutcome(date, dayEvents, dayRecords, monthRecords, obsSnap, {
        links: dayLinks,
        restReady: Boolean(!scheduleFailed && currentSchedule && recordsRes.complete && obsSnap?.complete && archiveReady),
        observedOutlooks: observed,
      });
  if (monthInput.value !== month || calendar.dataset.selectedDate !== date) return false;
  const source = origin?.isConnected ? origin : document.querySelector(`#week-grid [data-day="${date}"]`);
  openDay(date, dayEvents, dayRecords, dayLinks, source || document.activeElement, outcome, null, observed);
  return true;
};
function openHashDay() {
  const hashDate = location.hash.match(/^#day-(20\d{2}-\d{2}-\d{2})$/)?.[1];
  if (hashDate) void window.openScheduleDate(hashDate);
}
window.addEventListener('hashchange', openHashDay);
document.addEventListener('dayline-schedule', event => {
  if (event?.detail) {
    const recover=scheduleFailed || !currentSchedule;
    const changed=recover || JSON.stringify(currentSchedule.events)!==JSON.stringify(event.detail.events) ||
      JSON.stringify(currentSchedule.linksByDate)!==JSON.stringify(event.detail.linksByDate);
    currentSchedule = event.detail;
    scheduleFailed=false;
    if(changed)void render();
    else updateNextBroadcast();
  }
});
monthInput.value = currentKstMonth();
const selectedMonth=new URL(location.href).searchParams.get('month');
if(/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(selectedMonth||''))monthInput.value=selectedMonth;
monthInput.addEventListener("change", () => {if(!/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(monthInput.value))monthInput.value=currentKstMonth();render(true);});
document.querySelector("#previous-month").addEventListener("click", () => moveMonth(-1));
document.querySelector("#next-month").addEventListener("click", () => moveMonth(1));
document.querySelector("#today-month").addEventListener("click", () => { monthInput.value = currentKstMonth(); selectCalendarDate(calendar, kstDate()); render(true); });
render();
loadSchedule().then(() => openHashDay());
updateSubscriptionState();

// Open overnight tabs update at the next KST day without writes or republishing.
function refreshDay(restored=false){
  if(kstDate()!==renderedKstDate){
    if(monthInput.value===renderedKstDate.slice(0,7))monthInput.value=currentKstMonth();
    void render();
  }else if(restored || !isStaticMode)void refreshObservations();
}
window.addEventListener('pageshow',event=>{if(event.persisted)refreshDay(true);});
setInterval(()=>{if(!document.hidden){refreshDay();updateNextBroadcast();}},60000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){refreshDay();updateNextBroadcast();}});
if (isWidgetMode || (isLoopbackHost && !isStaticMode)) {
  const triggerLiveReload = () => {
    monthRecordsCache.clear();
    monthObservationsCache.clear();
    void loadSchedule();
  };
  if (typeof BroadcastChannel === 'function') {
    const ch = new BroadcastChannel('cva-dayline-studio');
    ch.addEventListener('message', (e) => {
      if (e?.data?.type === 'mutated') triggerLiveReload();
    });
  }
  if (isWidgetMode) {
    setInterval(triggerLiveReload, 300_000);
  }
}
