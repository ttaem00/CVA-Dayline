import './dayline-data-source.mjs';
import './mast.js';
import { renderSchedule, closeDayPanel, openDay } from "./render.js";
import { coalesceRestartSplitRecords, projectBroadcastRecords } from './records.js';
import { enrichRecordWithDayPlan, loadPublishedGameArtwork, setScheduleEventArtwork, visualFor } from './content.js';
import { calendarLiveState, kstDate, partitionPlans, eventKind, nextBroadcast, observedDateRange, observedOutlookIds, outlookLabel, projectDayOutcome, coalesceRedundantScheduleEvents } from './plan-view.js';
import { initDayline, registerCalendarDateOpener, registerSearchDayOpener, calendarArchiveLinks, requestCalendarDate, loadCalendarArchive } from './dayline.js';
import { createDesktopWidgetShell } from './widget-shell.js';
import { attachLightDismiss } from './dialog-utils.js';
import { formatKstDateLabel } from './kst-date.js';
import { meetServiceRoot } from './meet/service-address.js';

initDayline();
attachLightDismiss();

const pack = globalThis.DAYLINE_CHANNEL_PACK?.streamer || {};
const rawPackBase = typeof pack.basePath === "string" ? pack.basePath.trim() : "";
const BASE = !rawPackBase ? "" : (rawPackBase === "/" ? "" : "/" + rawPackBase.replace(/^\/+|\/+$/g, ""));
const dataSource = globalThis.DaylineDataSource?.createDataSource
  ? globalThis.DaylineDataSource.createDataSource()
  : null;
const isLoopbackHost = typeof location !== 'undefined' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
const isStaticMode = dataSource?.mode === 'static-json' || (document?.querySelector?.('meta[name="dayline-data-mode"]')?.getAttribute('content') || '').trim() === 'static-json';
const isMetaViewerOnly = Boolean(document?.querySelector?.('meta[name="dayline-viewer-only"][content="true"]'));
const isViewerPreviewQuery = typeof location !== 'undefined' && new URLSearchParams(location.search).get('viewer') === '1';
const isViewerOnly = isMetaViewerOnly || isViewerPreviewQuery;
const isWidgetMode = document?.documentElement?.dataset?.widget === '1';
// Imported archives may be incomplete. A missing start is not an off-air announcement.
const evidenceOnly = isStaticMode || dataSource?.mode === 'local-api';
if (evidenceOnly) {
  const art=document.querySelector('.hero-art');
  const sticker=pack.heroSticker;
  if(art && typeof sticker==='string' && /^\.\/assets\/[\w./-]+$/i.test(sticker) && !sticker.includes('..') && !sticker.endsWith('/cva-logo.svg')){
    art.src=sticker;
    art.alt=pack.heroAlt||'';
  }
}
const canSwitchViewerMode = isLoopbackHost && !isStaticMode && !isMetaViewerOnly && !isWidgetMode && dataSource?.mode === 'local-api';
const localEditing = isLoopbackHost && !isStaticMode && !isViewerOnly && dataSource?.mode === 'local-api';
if (localEditing && !isWidgetMode) {
  document.querySelector('#calendar-hint').textContent = '빈 날짜를 눌러 일정을 추가하세요. 방송이 있는 날은 일정과 기록을 볼 수 있어요.';
}
const studioChannel = localEditing && typeof BroadcastChannel === 'function'
  ? new BroadcastChannel('cva-dayline-studio') : null;
let localClientPromise;
let quickPlanPromise;
let quickPlan;
let suggestionsRequest;

function getLocalStudioClient() {
  localClientPromise ??= import(new URL('./studio-client.js', import.meta.url).href)
    .then(({ createStudioClient }) => createStudioClient())
    .catch((error) => {
      localClientPromise = null;
      throw error;
    });
  return localClientPromise;
}

async function refreshAfterLocalSave(date) {
  suggestionsRequest = null;
  studioChannel?.postMessage({ type: 'mutated' });
  monthRecordsCache.clear();
  latestObservationRequest = null;
  await loadSchedule();
  if (date && document.activeElement === document.body && monthInput.value === date.slice(0, 7)) {
    calendar.querySelector(`.mobile-date[data-date="${date}"]`)?.focus({ preventScroll: true });
  }
}

async function openCalendarQuickPlan(date, anchor) {
  try {
    quickPlanPromise ??= Promise.all([
      import(new URL('./quick-plan.js', import.meta.url).href),
      getLocalStudioClient(),
    ]).then(([{ mountQuickPlan }, client]) => {
      quickPlan = mountQuickPlan({
        getSuggestions: () => {
          suggestionsRequest ??= client.request('overview?view=quick-plan')
            .then((overview) => overview.quickPlanSuggestions)
            .catch((error) => {
              suggestionsRequest = null;
              throw error;
            });
          return suggestionsRequest;
        },
        save: ({ date, title, time, status, gameName }) => client.mutate('plan/upsert', {
          date, title, time: time || null, gameName: gameName ?? '',
          kind: status === 'rest' ? 'off' : 'broadcast',
          status: status === 'rest' ? 'confirmed' : status,
          publish: true,
        }),
        onSaved: ({ date }) => refreshAfterLocalSave(date),
      });
      return quickPlan;
    }).catch((error) => {
      quickPlanPromise = null;
      throw error;
    });
    const editor = await quickPlanPromise;
    const target = anchor.isConnected ? anchor : calendar.querySelector(`.quick-add-anchor[data-date="${date}"]`);
    if (target) editor.open(date, target);
  } catch {
    scheduleError.hidden = false;
    scheduleError.textContent = '빠른 등록을 열지 못했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.';
  }
}

let widgetShell = null;
if (isWidgetMode) {
  widgetShell = createDesktopWidgetShell({
    onPrevMonth: () => moveMonth(-1),
    onNextMonth: () => moveMonth(1),
    onOpenDate: openCalendarDateWithFeedback,
    onToday: showTodayMonth,
    onSelectMonth: changeCalendarMonth,
    savePlans: localEditing ? async (items) => (await getLocalStudioClient()).mutate('plan/batch-upsert', { items, publish: true }) : null,
    onMutated: refreshAfterLocalSave,
  });
}

if (canSwitchViewerMode) {
  const tools = document.querySelector('.preview-header-tools') || document.querySelector('#header');
  const themeBtn = tools?.querySelector('#theme') || null;
  if (!isViewerOnly && tools && !document.querySelector('#preview-viewer-toggle')) {
    const toggleUrl = new URL(location.href);
    const toggleLink = document.createElement('a');
    toggleLink.id = 'preview-viewer-toggle';
    toggleLink.className = 'small';
    toggleUrl.searchParams.set('viewer', '1');
    toggleLink.textContent = '시청자 화면';
    toggleLink.href = toggleUrl.pathname + toggleUrl.search + toggleUrl.hash;
    if (themeBtn) tools.insertBefore(toggleLink, themeBtn);
    else tools.prepend(toggleLink);
  }
  if (!isViewerOnly && tools && !document.querySelector('#preview-studio-link')) {
    const studioLink = document.createElement('a');
    studioLink.id = 'preview-studio-link';
    studioLink.className = 'small studio-jump';
    studioLink.href = './studio/';
    studioLink.textContent = '✏️ 편집 화면';
    if (themeBtn) tools.insertBefore(studioLink, themeBtn);
    else tools.prepend(studioLink);
  }
  if (isViewerOnly) {
    document.querySelector('#preview-studio-link')?.remove();
    document.querySelector('#preview-viewer-toggle')?.remove();
  }
  if (isViewerPreviewQuery) {
    for (const sel of ['.brand', '.preview-brand', '#preview-period-nav', '#preview-timeline-nav', '#calendar-period-link', '.archive-open-period']) {
      const navNode = document.querySelector(sel);
      const rawHref = navNode?.getAttribute?.('href');
      if (rawHref && !rawHref.startsWith('#')) {
        try {
          const nu = new URL(rawHref, location.href);
          nu.searchParams.set('viewer', '1');
          navNode.setAttribute('href', nu.pathname + nu.search + nu.hash);
        } catch {}
      }
    }
  }
}

// Only Dayline exports and the local editor have a companion scheduling app.
if ((localEditing || isStaticMode) && !isWidgetMode) {
  const link = document.createElement('a');
  link.className = 'dayline-meet-link';
  link.href = localEditing ? './meet/' : meetServiceRoot(pack.meetServiceUrl)?.href || './meet/#offline';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label', 'DAYLINE 합방 열기 (새 창)');
  link.textContent = '합방 ↗';
  const tools = document.querySelector('.preview-header-tools') || document.querySelector('#header');
  const before = tools?.querySelector('.theme-toggle, #theme') || null;
  if (tools && before) tools.insertBefore(link, before);
  else tools?.append(link);
  const share = document.querySelector('#calendar-subscribe-dialog .subscribe-share-heading');
  if (share) {
    const open = link.cloneNode(false);
    open.textContent = '합방 열기 ↗';
    share.append(open);
  }
}

const widgetTopbar = document.querySelector('#widget-topbar');
const widgetStudioLink = document.querySelector('#widget-edit-studio');
if (isWidgetMode && widgetTopbar && !widgetShell) {
  widgetTopbar.hidden = false;
  if (widgetStudioLink) {
    widgetStudioLink.hidden = !localEditing;
  }
}

const notificationGuide = document.querySelector('#notification-guide');
document.querySelector('.alert-info')?.addEventListener('click', () => notificationGuide?.showModal());
const subscribeOpenBtn = document.querySelector('#calendar-subscribe-open');
const subscribeDialog = document.querySelector('#calendar-subscribe-dialog');
if (subscribeOpenBtn && subscribeDialog) {
  const pageBaseUrl = new URL('./', location.href.split('#')[0].split('?')[0]).href;
  const rawPublicBase = typeof pack.publicUrl === 'string' && pack.publicUrl.trim()
    ? pack.publicUrl.trim()
    : (typeof pack.siteUrl === 'string' ? pack.siteUrl.trim() : '');
  let externalBaseUrl = pageBaseUrl;
  if (rawPublicBase) {
    try {
      const parsed = new URL(rawPublicBase);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:')
        && !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
        externalBaseUrl = parsed.href.endsWith('/') ? parsed.href : parsed.href + '/';
      }
    } catch {}
  }
  const hasPublicOrigin = !isLoopbackHost || externalBaseUrl !== pageBaseUrl;
  const icsUrl = new URL('schedule.ics', externalBaseUrl).href;
  const localIcsUrl = new URL('schedule.ics', pageBaseUrl).href;
  const localFeedUrl = new URL(isStaticMode ? 'public-schedule.json' : 'api/public-schedule', pageBaseUrl).href;
  const feedUrl = externalBaseUrl !== pageBaseUrl
    ? new URL('public-schedule.json', externalBaseUrl).href
    : localFeedUrl;
  const webcalLink = document.querySelector('#subscribe-webcal-link');
  const dlIcsLink = document.querySelector('#subscribe-download-ics');
  const dlFeedLink = document.querySelector('#subscribe-download-feed');
  const feedUrlInput = document.querySelector('#subscribe-feed-url');
  const loopbackNote = document.querySelector('#subscribe-loopback-note');
  const subStatus = document.querySelector('#calendar-subscribe-status');

  if (dlIcsLink) dlIcsLink.href = localIcsUrl;
  if (dlFeedLink) dlFeedLink.href = localFeedUrl;
  if (feedUrlInput) feedUrlInput.value = feedUrl;
  if (webcalLink) {
    webcalLink.href = icsUrl.replace(/^https?:\/\//i, 'webcal://');
    webcalLink.removeAttribute('download');
  }
  if (loopbackNote) loopbackNote.hidden = hasPublicOrigin;

  subscribeOpenBtn.addEventListener('click', () => {
    if (subStatus) subStatus.textContent = '';
    subscribeDialog.showModal();
  });
  document.querySelector('#calendar-subscribe-close')?.addEventListener('click', () => subscribeDialog.close());
  function bindCopy(id, url, okMessage) {
    document.getElementById(id)?.addEventListener('click', async () => {
      try {
        await navigator.clipboard?.writeText?.(url);
        if (subStatus) subStatus.textContent = okMessage;
      } catch {
        if (subStatus) subStatus.textContent = url;
      }
    });
  }
  bindCopy('subscribe-copy-ics', icsUrl, 'Google 캘린더 구독용 .ics 주소를 복사했습니다.');
  bindCopy('subscribe-copy-feed', feedUrl, '합방 조율용 공개 일정 URL을 복사했습니다.');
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
let contrastQueued = false;
const compactCards = matchMedia('(max-width: 760px)');
function enhanceCardText() {
  // The narrow layout uses its own static scrim. Never measure hidden desktop cards.
  if (compactCards.matches || contrastQueued || !calendar.querySelector('.calendar-event:not(.off) .content-image')) return;
  contrastQueued = true;
  const analyze = () => {
    contrastQueued = false;
    if (compactCards.matches) return;
    contrastModule ||= import('./card-contrast.js').catch(() => null);
    void contrastModule.then(module => {
      if (!compactCards.matches) module?.enhanceCalendar(calendar);
    }).catch(() => {});
  };
  if (window.requestIdleCallback) window.requestIdleCallback(analyze, { timeout: 300 });
  else requestAnimationFrame(analyze);
}
compactCards.addEventListener('change', enhanceCardText);
let currentSchedule; // null is a successful load of a channel without published plans.
let scheduleFailed=false;
const scheduleError=document.createElement('p');scheduleError.className='calendar-load-error';scheduleError.hidden=true;scheduleError.setAttribute('role','status');document.querySelector('#calendar-section').prepend(scheduleError);
let scheduleRequest = 0;
let recordsRequest = 0;
let paintedMonth;
let paintedScheduleRequest;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let renderedKstDate = kstDate();
const nextButton=document.querySelector('#next-broadcast');
const archiveLink = evidenceOnly && document.querySelector('#calendar-period-link');
const calendarRange = localEditing && globalThis.DaylineDataSource?.calendarWindow?.(location.search);
let nextEvent=null,openingNext=false;
function updateNextBroadcast(){
  nextEvent=nextBroadcast(coalesceRedundantScheduleEvents(currentSchedule?.events || []));
  if(!nextButton)return;
  nextButton.disabled=!nextEvent || openingNext;
  const meta=document.querySelector('#next-broadcast-meta'),title=document.querySelector('#next-broadcast-title');
  if(!meta||!title)return;
  if (!nextEvent && !scheduleFailed && archiveLink) {
    meta.textContent = calendarRange
      ? calendarRange.from.replaceAll('-', '.') + ' – ' + calendarRange.to.replaceAll('-', '.')
      : '최근 12개월';
    title.textContent = '방송 기록 둘러보기';
    nextButton.disabled = false;
    nextButton.removeAttribute('title');
    return;
  }
  if(!nextEvent){meta.textContent='다음 방송';title.textContent=scheduleFailed?'일정을 불러오지 못했어요':currentSchedule?'아직 예정된 방송이 없어요':'등록된 일정을 기다리고 있어요';nextButton.removeAttribute('title');return;}
  const date=nextEvent.date===kstDate()?'오늘':formatKstDateLabel(nextEvent.date);
  const time=nextEvent.startAt ? nextEvent.startAt.slice(11,16) : '시간 미정';
  const status=nextEvent.status==='tentative'?'미확정':'';
  meta.textContent=['다음 방송',date,time,status].filter(Boolean).join(' · ');
  title.textContent=nextEvent.title;nextButton.title=meta.textContent+' · '+nextEvent.title;
}
async function openCalendarDateWithFeedback(date) {
  const opened = await requestCalendarDate(date).catch(() => false);
  if (opened !== false) return;
  scheduleError.hidden = false;
  scheduleError.textContent = '이 날짜를 불러오지 못했습니다. 달을 다시 선택해 주세요.';
}

if(nextButton) nextButton.addEventListener('click',async()=>{
  if (!nextEvent && !scheduleFailed && archiveLink) {
    const target = calendarRange
      ? `./period/?from=${calendarRange.from}&end=${calendarRange.to}&to=${calendarRange.to}`
      : archiveLink.href;
    location.assign(target);
    return;
  }
  if(!nextEvent || openingNext)return;
  const date=nextEvent.date;openingNext=true;nextButton.disabled=true;
  try {
    await openCalendarDateWithFeedback(date);
  } finally {
    openingNext=false;
    updateNextBroadcast();
  }
});
function currentKstMonth() {
  return kstDate().slice(0, 7);
}

function selectCalendarMonth(month) {
  monthInput.value = month;
  const url = new URL(location.href);
  if (url.searchParams.get('month') === month) return;
  url.searchParams.set('month', month);
  history.replaceState(history.state, '', url);
}

function changeCalendarMonth(value, focusOnDate = null) {
  const month = /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(value) ? value : currentKstMonth();
  const previous = paintedMonth;
  selectCalendarMonth(month);
  return render(month < previous ? -1 : 1, focusOnDate);
}

function showTodayMonth() {
  const today = kstDate();
  const month = today.slice(0, 7);
  if (monthInput.value !== month || paintedMonth !== month) return changeCalendarMonth(month, today);
  const day = calendar.querySelector(`.mobile-date[data-date="${today}"]`);
  day?.focus({ preventScroll: true });
  day?.closest('.calendar-day')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function moveMonth(offset) {
  const [year, month] = monthInput.value.split("-").map(Number);
  const moved = new Date(Date.UTC(year, month - 1 + offset, 1));
  selectCalendarMonth(moved.getUTCFullYear() + "-" + String(moved.getUTCMonth() + 1).padStart(2, "0"));
  render(offset);
}
function adjacentDate(date, focusOnly = false) {
  const month = date.slice(0, 7);
  const direction = month < monthInput.value ? -1 : 1;
  selectCalendarMonth(month);
  if (!focusOnly) calendar.dataset.selectedDate = date;
  calendar.dataset.keyboardDate = date;
  render(direction, date);
}

const MONTH_FETCH_TTL_MS = 30_000;
const monthRecordsCache = new Map();
// Each response also carries channel-wide live status. A different month's
// request supersedes the previous one even when its response is still in flight.
let latestObservationRequest;
const widgetRecordsRetry = isWidgetMode ? document.querySelector('#retry-widget-records') : null;
const widgetRecordsGuide = widgetRecordsRetry?.parentElement;

function setWidgetRecordsRetry(month) {
  if (!widgetRecordsRetry || !widgetRecordsGuide) return;
  const returnFocus = !month && document.activeElement === widgetRecordsRetry;
  if (month) widgetRecordsGuide.dataset.retryRecordsMonth = month;
  else delete widgetRecordsGuide.dataset.retryRecordsMonth;
  widgetRecordsRetry.hidden = !month;
  widgetRecordsRetry.setAttribute('aria-disabled', 'false');
  if (returnFocus) {
    const selected = calendar.querySelector('.mobile-date[aria-pressed="true"]');
    (selected || calendar.querySelector('.mobile-date'))?.focus({ preventScroll: true });
  }
}

widgetRecordsRetry?.addEventListener('click', () => {
  if (widgetRecordsRetry.getAttribute('aria-disabled') === 'true') return;
  monthRecordsCache.delete(monthInput.value);
  void render();
});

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
    return {records:coalesceRestartSplitRecords(projectBroadcastRecords(result.records)),complete,days:result.days};
  })();
  const recordEntry = { promise, settledAt: null };
  monthRecordsCache.set(month, recordEntry);
  promise.then(() => { recordEntry.settledAt = Date.now(); }, () => { if (monthRecordsCache.get(month) === recordEntry) monthRecordsCache.delete(month); });
  return promise;
}

function calendarLiveView(snapshot) {
  const state = snapshot && calendarLiveState(snapshot);
  if (!state) return null;
  const channel = pack.channelId;
  const liveUrl = snapshot.liveNow?.liveUrl ||
    (/^[0-9a-f]{32}$/i.test(channel) ? 'https://chzzk.naver.com/live/' + channel : '');
  return {...snapshot.liveNow, ...state, liveUrl};
}

function updateLiveNowBanner(liveNow) {
  const banner = document.querySelector('#live-now-banner');
  if (!banner) return;
  if (!liveNow) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  banner.replaceChildren();
  banner.hidden = false;
  const badge = document.createElement('span');
  badge.className = 'live-now-badge';
  badge.textContent = '생방송 중';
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
  const liveHref = liveNow.liveUrl;
  if (liveHref) {
    const anchor = document.createElement('a');
    anchor.className = 'live-now-link';
    anchor.href = liveHref;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = '시청하기 ↗';
    banner.append(anchor);
  }
}

async function loadMonthObservations(month, force = false) {
  if (isStaticMode) {
    const {days}=await loadMonthRecords(month);
    return {outcomes:Object.fromEntries((days||[]).map(day=>[day.date,day]))};
  }
  const entry = latestObservationRequest;
  if (entry?.month === month && (entry.settledAt == null || (!force && Date.now() - entry.settledAt < MONTH_FETCH_TTL_MS))) {
    return entry.promise;
  }
  const promise = (async () => {
    const response=await fetch(BASE+'/api/observations?month='+month,{cache:'no-store',signal:AbortSignal.timeout(8000)});
    if(!response.ok)throw new Error('OBSERVATIONS_UNAVAILABLE');
    const result=await response.json();
    if(result?.month!==month || !Array.isArray(result.days))throw new Error('INVALID_OBSERVATIONS');
    const outcomes=Object.fromEntries(result.days.map(day=>[day.date,day]));
    if(calendarLiveState(result) && result.current?.status==='OPEN' && Number.isSafeInteger(result.current.openedAtMs) && result.current.openedAtMs>0 && result.current.openedAtMs<=Date.now()){
      const date=kstDate(new Date(result.current.openedAtMs));
      if(date.startsWith(month+'-'))outcomes[date]={...outcomes[date],started:true,
        liveStartAtMs:result.current.openedAtMs,liveCheckedAtMs:result.current.checkedAtMs};
    }
    return {outcomes, current:result.current, liveNow:result.liveNow};
  })();
  const request = { month, promise, settledAt: null };
  latestObservationRequest = request;
  promise.then(
    () => { request.settledAt = Date.now(); },
    () => { if (latestObservationRequest === request) latestObservationRequest = null; }
  );
  return promise;
}

function dayEvidenceKey(outcomes) {
  return JSON.stringify(outcomes,(key,value)=>
    key==='checkedAtMs' || key==='liveCheckedAtMs' ? undefined : value);
}

let refreshObservations;
async function render(direction = 0, focusOnDate = null) {
  const focusOrigin = document.activeElement;
  const month = monthInput.value, request = ++recordsRequest;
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
  let latest, loading=false;
  let recordsSettled = false;
  let pendingPaint, commitPaint, paintFrame;
  const paint=()=>{
    if(request!==recordsRequest)return;
    paintedMonth = month;
    paintedScheduleRequest = scheduleRequest;
    const restReady = Boolean(!scheduleFailed && currentSchedule!==undefined && recordsComplete && observationsReady && archiveReady);
    const restRange = observedDateRange(dayOutcomes);
    const inferredRestMode = currentSchedule?.inferredRestMode === 'likely_rest' ? 'likely_rest' : 'rest';
    const missingMonth=evidenceOnly && restReady && month<currentKstMonth() && !monthRecords.length &&
      !Object.values(dayOutcomes).some(day=>day.status==='broadcast' || day.status==='observed_off');
    const coverage=document.querySelector('#calendar-coverage');
    if(coverage){
      const first = evidenceOnly && restReady && restRange?.firstRecordedDate;
      const startsPartway = first && first.startsWith(month+'-') && first.slice(-2)!=='01';
      coverage.hidden = !(missingMonth || startsPartway);
      if(!coverage.hidden){
        const mergedMonthLinks = calendarArchiveLinks(currentSchedule?.linksByDate || {}, month);
        const hasMonthUploads = Object.entries(mergedMonthLinks).some(([d, list]) => d.startsWith(month + '-') && Array.isArray(list) && list.length > 0);
        const isBeforeFirstRecord = Boolean(first && month < first.slice(0, 7));
        const note = startsPartway
          ? Number(month.slice(5))+'월 '+Number(first.slice(-2))+'일부터 방송 기록이 있어요. 이전 날짜는 휴방 여부를 알 수 없어요.'
          : (hasMonthUploads
              ? (isBeforeFirstRecord
                  ? '이 달은 수집된 방송 기록 이전 구간으로 유튜브 업로드 기록만 표시해요.'
                  : '이 달은 수집된 방송 기록이 없어 유튜브 업로드 기록만 표시해요. 휴방 여부는 알 수 없어요.')
              : '이 달은 수집된 방송 기록이 없어 휴방 여부를 알 수 없어요.');
        if(coverage.textContent!==note)coverage.textContent=note;
      }
    }
    const moveFocus = document.activeElement === focusOrigin ? focusOnDate : null;
    focusOnDate = null;
    renderSchedule(calendar,null,currentSchedule,month,monthRecords,{onAdjacentDate:adjacentDate,live,dayOutcomes,restReady,evidenceOnly,
      restRange, missingMonth, inferredRestMode, onQuickAdd: localEditing && (currentSchedule || !scheduleFailed) ? openCalendarQuickPlan : null});
    if (direction && recordsSettled) {
      const grid = calendar.querySelector('.calendar');
      if (!reducedMotion.matches && grid?.animate) {
        grid.animate([{opacity:.75,transform:`translateX(${Math.sign(direction)*6}px)`},
          {opacity:1,transform:'translateX(0)'}],{duration:180,easing:'cubic-bezier(.2,.7,.2,1)'});
      }
      direction = 0;
    }
    if (moveFocus) {
      const target = calendar.querySelector(`.mobile-date[data-date="${moveFocus}"]`);
      target?.focus({ preventScroll: true });
      target?.closest('.calendar-day').scrollIntoView({ block:'nearest', inline:'nearest' });
    }
    quickPlan?.restoreAnchor((date) => calendar.querySelector(`.mobile-date[data-date="${date}"]`));
    enhanceCardText();
    if (isWidgetMode && widgetShell) {
      widgetShell.update({
        schedule: currentSchedule,
        month,
        records: monthRecords,
        dayOutcomes,
        restReady,
        restRange,
        live,
        streamerName: currentSchedule?.streamer || pack.name || 'DAYLINE',
        isLoopback: isLoopbackHost,
        isStaticMode,
      });
    }
  };
  const queuePaint = () => {
    if (!pendingPaint) {
      pendingPaint = new Promise((resolve, reject) => {
        commitPaint = () => {
          pendingPaint = null;
          try { paint(); resolve(); } catch (error) { reject(error); }
        };
        paintFrame = requestAnimationFrame(commitPaint);
      });
    }
    const done = pendingPaint;
    if (recordsSettled && observationsReady && archiveReady) {
      cancelAnimationFrame(paintFrame);
      commitPaint();
    }
    return done;
  };
  // Fast local reads usually finish within one frame. Avoid building a blank
  // interactive month immediately before its records arrive.
  if (paintedMonth !== month) requestAnimationFrame(() => {
    if (request === recordsRequest && !recordsSettled) queuePaint();
  });
  // Fold early observations into the records paint without waiting for them.
  refreshObservations=async (force=false)=>{
    if(request!==recordsRequest || loading)return;
    if(live && !calendarLiveState(latest)){
      live=null;
      updateLiveNowBanner(null);
      window.refreshWeekStatus?.(null);
      if(recordsSettled)queuePaint();
    }
    loading=true;
    const snapshot=await loadMonthObservations(month,force).catch(()=>null);
    loading=false;
    if(request!==recordsRequest)return;
    const next=calendarLiveView(snapshot);
    const changed=next?.startDate!==live?.startDate || next?.startTime!==live?.startTime ||
      next?.liveUrl!==live?.liveUrl || next?.title!==live?.title;
    // Check changes in day evidence even when the live banner stays the same.
    // New poll timestamps alone must not destroy focus or redraw the grid.
    const daysChanged=snapshot && (!observationsReady ||
      dayEvidenceKey(snapshot.outcomes)!==dayEvidenceKey(dayOutcomes));
    const ended=live && !next && snapshot;
    latest=snapshot;
    live=next;
    if(snapshot){
      dayOutcomes=snapshot.outcomes;
      observationsReady=true;
    }
    updateLiveNowBanner(live);
    window.refreshWeekStatus?.(live);
    if(ended && month===currentKstMonth()){
      monthRecordsCache.delete(month);
      void render();
    }else if(recordsSettled && (daysChanged || changed))queuePaint();
  };
  void refreshObservations();
  const recordStatus = document.querySelector("#records-status");
  if (widgetRecordsGuide?.dataset.retryRecordsMonth === month) {
    widgetRecordsRetry.setAttribute('aria-disabled', 'true');
  } else {
    setWidgetRecordsRetry(null);
  }
  calendar.setAttribute('aria-busy','true');
  document.querySelector('#content-legend').replaceChildren();
  recordStatus.textContent = "방송기록을 불러오는 중입니다.";
  try {
    const {records,complete} = await loadMonthRecords(month);
    if (request !== recordsRequest) return false;
    monthRecords=records;
    recordsComplete=complete;
    if(!scheduleFailed){scheduleError.hidden=true;scheduleError.textContent='';}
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
    if (!complete) {
      recordStatus.textContent = isWidgetMode ? '일부 방송기록만 표시됩니다.' : '일부 방송기록만 표시됩니다. 달을 다시 선택해 주세요.';
      setWidgetRecordsRetry(month);
      setGuideOpen(true);
    } else {
      setWidgetRecordsRetry(null);
    }
    summary.textContent = monthSummary + ` · 방송기록 ${records.length}개`;
    return true;
  } catch {
    if (request === recordsRequest) {
      recordStatus.textContent = isWidgetMode ? '방송기록을 불러오지 못했습니다.' : '방송기록을 불러오지 못했습니다. 달을 다시 선택해 주세요.';
      setWidgetRecordsRetry(month);
      setGuideOpen(true);
    }
    return false;
  } finally {
    if (request === recordsRequest) {
      recordsSettled = true;
      calendar.setAttribute('aria-busy','false');
      void loadCalendarArchive(month,currentSchedule,monthRecords).then(loaded=>{
        if (request !== recordsRequest) return;
        archiveReady = loaded;
        queuePaint();
      });
      // A date opener needs its records in the DOM. Cached archive and
      // observation promises can finish before this same frame paints.
      await queuePaint();
    }
  }
}

async function loadSchedule() {
  const request = ++scheduleRequest;
  try {
    // Artwork is optional. Repaint only if this schedule was already drawn without it.
    void loadPublishedGameArtwork({ base: BASE }).then(loaded => {
      if (loaded && request === scheduleRequest && paintedScheduleRequest === request) void render();
    });
    const result = await (dataSource ? dataSource.fetchSchedule()
      : fetch(BASE + "/api/schedule", { cache: "no-store" }).then(res => {
          if (!res.ok) throw new Error("일정을 불러오지 못했습니다.");
          return res.json();
        }));
    if (request !== scheduleRequest) return;
    currentSchedule = result.schedule;
    scheduleFailed = false;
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
    await render();
  } catch {
    if (request !== scheduleRequest) return;
    scheduleFailed=true;scheduleError.hidden=false;scheduleError.textContent='예정 일정을 불러오지 못했습니다. 확인된 방송기록은 계속 볼 수 있습니다.';
    await render();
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

async function updateSubscriptionState() {
  if (!pushReady()) {
    notificationStatus.textContent = "이 브라우저에서는 웹 푸시 알림을 사용할 수 없습니다.";
    notificationForm.querySelector("button[type=submit]").disabled = true;
    return;
  }
  if (Notification.permission === "denied") {
    notificationStatus.textContent = "브라우저 설정에서 이 사이트의 알림 차단을 해제해 주세요.";
    notificationForm.querySelector("button[type=submit]").disabled = true;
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
    const outcome=projectDayOutcome(events,records,item.date,monthRecords,outcomes?.[item.date],{links,evidenceOnly,live:calendarLiveView(snapshot),restReady:Boolean(!scheduleFailed && currentSchedule!==undefined && complete && outcomes && archiveReady),
      restRange:observedDateRange(outcomes),observedOutlooks:observed,inferredRestMode:currentSchedule?.inferredRestMode==='likely_rest'?'likely_rest':'rest'});
    openDay(item.date,events,records,links,origin,outcome,{exact,id:selected?.id,source:selected?.source},observed);
    return true;
  } catch {return false;}
});
registerCalendarDateOpener(async (date,isCurrent)=>{
  closeDayPanel();
  const month=date.slice(0,7);
  const selector='.mobile-date[data-date="'+date+'"]';
  const hasScheduledContent=currentSchedule?.events.some(event=>event.date===date);
  selectCalendarMonth(month);
  let target=hasScheduledContent && paintedMonth===month ? calendar.querySelector(selector) : null;

  // An available plan can open while its month's archive is still loading.
  if(!target || target.classList.contains('quick-add-anchor')){
    const rendering = render();
    const request = recordsRequest;
    const stillCurrent = () => request === recordsRequest && monthInput.value === month && isCurrent();
    if (hasScheduledContent) {
      // The schedule is already known. The first frame builds its clickable
      // date even when this month's broadcast records are still in flight.
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (!stillCurrent()) return null;
      target = calendar.querySelector(selector);
    }
    if (!target || target.classList.contains('quick-add-anchor')) {
      const loaded = await rendering;
      if (!stillCurrent()) return null;
      if (!loaded && !hasScheduledContent) return false;
      target = calendar.querySelector(selector);
    }
  }
  if(!target)return false;
  target.focus({preventScroll:true});
  target.click();
  return true;
});
monthInput.value = currentKstMonth();
const selectedMonth=new URL(location.href).searchParams.get('month');
if(/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(selectedMonth||''))monthInput.value=selectedMonth;
monthInput.addEventListener("change", () => changeCalendarMonth(monthInput.value));
document.querySelector("#previous-month").addEventListener("click", () => moveMonth(-1));
document.querySelector("#next-month").addEventListener("click", () => moveMonth(1));
document.querySelector("#today-month").addEventListener("click", showTodayMonth);
const startupRequest = recordsRequest;
void loadMonthRecords(monthInput.value).then(() => {
  requestAnimationFrame(() => {
    if (recordsRequest === startupRequest) void render();
  });
}).catch(()=>{});
void loadMonthObservations(monthInput.value).catch(()=>{});
window.openScheduleDate = async (date, origin = null) => {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(date || '')) return false;
  const month = date.slice(0, 7);
  if (monthInput.value !== month) {
    selectCalendarMonth(month);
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
  const liveState = date === kstDate() && obsSnap ? calendarLiveState(obsSnap) : null;
  const outcome = liveState
    ? { status: 'live', label: '방송 중', details: liveState.startDate === date ? liveState.startTime + ' 시작' : '전날부터', startedToday: liveState.startDate === date }
    : projectDayOutcome(dayEvents, dayRecords, date, monthRecords, outcomes?.[date], {
        links: dayLinks,
        restReady: Boolean(!scheduleFailed && currentSchedule && recordsRes.complete && outcomes && archiveReady),
        restRange: observedDateRange(outcomes),
        observedOutlooks: observed,
        inferredRestMode: currentSchedule?.inferredRestMode === 'likely_rest' ? 'likely_rest' : 'rest',
      });
  openDay(date, dayEvents, dayRecords, dayLinks, origin || document.activeElement, outcome, null, observed);
  return true;
};
function openHashDay() {
  const hashDate = location.hash.match(/^#day-(20\d{2}-\d{2}-\d{2})$/)?.[1];
  if (hashDate) void window.openScheduleDate(hashDate);
}
window.addEventListener('hashchange', openHashDay);
document.addEventListener('dayline-schedule', event => {
  if (event?.detail) {
    currentSchedule = event.detail;
    updateNextBroadcast();
  }
});
void loadSchedule().then(() => openHashDay());
// Only the hosted API can register and deliver push notifications.
if (isStaticMode || dataSource?.mode === 'local-api') {
  notificationForm.closest('.notification-panel').remove();
  const footerLink = document.querySelector('footer a[href="#notification-title"]');
  if (footerLink) {
    footerLink.href = './schedule.ics';
    footerLink.download = 'schedule.ics';
    footerLink.textContent = '일정 파일 받기 (.ics)';
  }
} else {
  updateSubscriptionState();
}

// Open overnight tabs update at the next KST day without writes or republishing.
function refreshDay() {
  if (kstDate() !== renderedKstDate) {
    suggestionsRequest = null;
    if (monthInput.value===renderedKstDate.slice(0,7) && monthInput.value!==currentKstMonth()) {
      selectCalendarMonth(currentKstMonth());
    }
    void render();
  } else if (!isStaticMode) void refreshObservations?.(true);
}
setInterval(()=>{if(!document.hidden){refreshDay();updateNextBroadcast();}},60000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){refreshDay();updateNextBroadcast();}});
if (isWidgetMode || (isLoopbackHost && !isStaticMode)) {
  const triggerLiveReload = () => {
    suggestionsRequest = null;
    monthRecordsCache.clear();
    latestObservationRequest = null;
    void loadSchedule();
  };
  studioChannel?.addEventListener('message', (event) => {
    if (event.data?.type === 'mutated') triggerLiveReload();
  });
  if (isWidgetMode) {
    setInterval(triggerLiveReload, 300_000);
  }
}
