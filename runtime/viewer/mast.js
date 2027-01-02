import { boardMonth, isCompetition } from './board-data.js';
import { kstDate } from './plan-view.js';
import { turnCalendar } from './cells.js';

const $ = selector => document.querySelector(selector);
const cafe = document.body.classList.contains('cafe');
const pack = globalThis.DAYLINE_CHANNEL_PACK?.streamer || {};
const isLoopbackHost = typeof location !== 'undefined' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
const isStaticMode = (document.querySelector('meta[name="dayline-data-mode"]')?.getAttribute('content') || '').trim() === 'static-json';
const isLocalStudioMode = (document.querySelector('meta[name="dayline-data-mode"]')?.getAttribute('content') || '').trim() === 'local-api';
const isWidgetMode = document.documentElement?.dataset?.widget === '1';
const hasViewerQuery = typeof location !== 'undefined' && new URLSearchParams(location.search || '').get('viewer') === '1';
const isViewerOnly = hasViewerQuery || (document.querySelector('meta[name="dayline-viewer-only"]')?.getAttribute('content') || '').trim() === 'true';
const withViewerParam = href => {
  if (!hasViewerQuery) return href;
  try {
    const u = new URL(href, location.href);
    u.searchParams.set('viewer', '1');
    if (href.startsWith('./') || href.startsWith('../')) {
      const baseDir = location.pathname.replace(/[^/]*$/, '');
      if (href.startsWith('./') && u.pathname.startsWith(baseDir)) {
        return `./${u.pathname.slice(baseDir.length)}${u.search}${u.hash}`;
      }
      return `${u.pathname}${u.search}${u.hash}`;
    }
    return u.href;
  } catch {
    return href;
  }
};

let today = kstDate();
window.daylineCompetition = isCompetition;

const dow = ['일', '월', '화', '수', '목', '금', '토'];
const dateOf = d => new Date(d + 'T00:00:00Z');
const offset = (d, n) => new Date(+dateOf(d) + n * 86400000).toISOString().slice(0, 10);
const num = d => Number(d.slice(8, 10));
const weekday = d => dow[dateOf(d).getUTCDay()];
const label = d => `${Number(d.slice(5, 7))}월 ${num(d)}일 ${weekday(d)}요일`;
const format = d => d.slice(5).replace('-', '.');
const text = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const glyphs = {
  prev: 'M15 5l-7 7 7 7', next: 'M9 5l7 7-7 7', down: 'M5 9l7 7 7-7',
  arrow: 'M4 12h16m-7-7 7 7-7 7', go: 'M6 18 18 6M6 6h12v12',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
  calendar: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM3 10h18M8 3v4m8-4v4M9 15h6m-3-2v4',
  month: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM3 10h18M8 3v4m8-4v4M8 13.5h.1m4 0h.1m4 0h.1M8 17h.1m4 0h.1m4 0h.1',
  week: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM3 10h18M8 3v4m8-4v4M7.8 15h.1m4 0h.1m4 0h.1',
  check: 'M5 12l4.5 4.5L19 7', close: 'M6 6l12 12M6 18 18 6',
  moon: 'M21 13A9 9 0 1 1 11 3a7.5 7.5 0 0 0 10 10Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v1M12 21v1M2 12h1m18 0h1M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
  cup: 'M6 3h12v5a6 6 0 0 1-12 0ZM6 5H2q0 7 5 7m11-7h4q0 7-5 7M12 14v6m-5 1h10',
  play: 'M9 6l9 6-9 6Z', video: 'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM10.5 9l4 3-4 3Z',
  coffee: 'M3 8h14v5a6 6 0 0 1-6 6H9a6 6 0 0 1-6-6ZM17 9h2a3 3 0 0 1 0 6h-2M7 3v1m4-1v1m4-1v1M3 21h15',
  info: 'M21.4 12a9.4 9.4 0 1 1-18.8 0 9.4 9.4 0 1 1 18.8 0ZM12 11v5m0-9v.3',
  bell: 'M6 10a6 6 0 1 1 12 0c0 4 2 5 2 7H4c0-2 2-3 2-7ZM10 20a2.4 2.4 0 0 0 4 0M12 2v2',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  sliders: 'M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  star: 'M12 3l2.9 5.8 6.4.9-4.7 4.6 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.7-4.6 6.4-.9Z',
  scene: 'M4 4h16v16H4zM4 9h16M8 4l-2 5M14 4l-2 5M20 4l-2 5',
  chart:'M4 19V9m5 10V4m6 15v-6m5 6V7',
  pulse: 'M3 12h4l3-8 4 16 3-8h4',
  sound: 'M3 10v4M8 6v12M13 3v18M18 7v10M23 10v4',
  top: 'M5 14l7-7 7 7M12 7v14'
};
const icon = id => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${glyphs[id] || glyphs.info}"/></svg>`;
const blank = 'target="_blank" rel="noopener noreferrer"';

function safeUrl(raw) {
  try {
    const u = new URL(String(raw || ''), location.href);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
  } catch {
    return '';
  }
}

const linksCfg = pack.links || {};
const chzzkLiveUrl = safeUrl(linksCfg.chzzkUrl) ||
  (pack.channelId && /^[0-9a-f]{32}$/i.test(pack.channelId) ? `https://chzzk.naver.com/live/${pack.channelId}` : '');
const youtubeUrl = safeUrl(linksCfg.youtubeUrl);
const youtubeLabel = linksCfg.youtubeLabel || 'YouTube';
const replayUrl = safeUrl(linksCfg.replayUrl);
const replayLabel = linksCfg.replayLabel || '풀 다시보기';
const cafeUrl = safeUrl(linksCfg.cafeUrl);
const cafeLabel = linksCfg.cafeLabel || '팬카페';

const channelItems = [];
if (chzzkLiveUrl) {
  channelItems.push(`<a aria-label="치지직" data-live-channel href="${text(chzzkLiveUrl)}" ${blank}><img src="./assets/chzzk-icon.png" alt="">치지직</a>`);
}
if (youtubeUrl) {
  channelItems.push(`<a aria-label="${text(youtubeLabel)}" href="${text(youtubeUrl)}" ${blank}><img src="./assets/youtube-icon.png" alt="">${text(youtubeLabel)}</a>`);
}
if (replayUrl && replayUrl !== youtubeUrl) {
  channelItems.push(`<a aria-label="${text(replayLabel)}" href="${text(replayUrl)}" ${blank}>${icon('video')}${text(replayLabel)}</a>`);
}
if (!cafe && cafeUrl) {
  channelItems.push(`<a aria-label="${text(cafeLabel)}" href="${text(cafeUrl)}" ${blank}>${icon('coffee')}${text(cafeLabel)}</a>`);
}
const channelName = pack.name || 'DAYLINE';
const channels = channelItems.length
  ? `<nav class="channels" aria-label="${text(channelName)} 채널">${channelItems.join('')}</nav>`
  : '';

const avatarSrc = (typeof pack.brandAvatar === 'string' && pack.brandAvatar.trim()) || './assets/dayline-symbol.svg';
const viewerSuffix = hasViewerQuery ? '?viewer=1' : '';
const brand = `<a class="brand" href="./${viewerSuffix}" ${cafe ? blank : ''}><img src="${text(avatarSrc)}" alt=""><span>CVA <b>DAYLINE</b></span></a>`;
const nav = `<nav class="nav" aria-label="DAYLINE 탐색"><button class="current" id="preview-calendar-nav" aria-pressed="true">방송 달력</button><button id="preview-archive-nav" aria-pressed="false">기록 찾기</button><a id="preview-period-nav" href="./period/${viewerSuffix}" title="기간 탐색" aria-label="기간 탐색">기간 탐색</a><a id="preview-timeline-nav" href="./timeline/${viewerSuffix}" title="타임라인" aria-label="타임라인">타임라인</a></nav>`;
const studioBtn = (!cafe && !isViewerOnly && isLoopbackHost && isLocalStudioMode && !isWidgetMode)
  ? `<a id="preview-studio-link" class="small studio-jump" href="./studio/">✏️ 편집 화면</a>`
  : '';

const cafeTitle = cafe && $('.cafe-title');
const headerEl = $('#header');
if (headerEl) {
  if (cafe) {
    const cafeBrand = cafeTitle ? '' : brand;
    headerEl.innerHTML = cafeBrand + `${channels}<a class="open-home" href="./index.html${viewerSuffix}" ${blank}>전체 달력 열기 ${icon('go')}</a>`;
  } else if (headerEl.querySelector('#preview-calendar-nav')) {
    // Preserve pre-rendered navigation nodes so listeners stay attached and CLS stays 0.
    const existingBrand = headerEl.querySelector('.brand');
    const brandImg = existingBrand?.querySelector('img');
    if (brandImg) brandImg.src = avatarSrc;
    if (hasViewerQuery) {
      if (existingBrand) existingBrand.setAttribute('href', withViewerParam(existingBrand.getAttribute('href') || './'));
      const pNav = headerEl.querySelector('#preview-period-nav');
      const tNav = headerEl.querySelector('#preview-timeline-nav');
      if (pNav) pNav.setAttribute('href', withViewerParam(pNav.getAttribute('href') || './period/'));
      if (tNav) tNav.setAttribute('href', withViewerParam(tNav.getAttribute('href') || './timeline/'));
    }
    const navEl = headerEl.querySelector('.nav');
    if (channels && !headerEl.querySelector('.channels')) {
      navEl?.insertAdjacentHTML('afterend', channels);
    }
    const themeBtn = headerEl.querySelector('#theme');
    const existingStudioBtn = headerEl.querySelector('#preview-studio-link');
    if (isViewerOnly && existingStudioBtn) {
      existingStudioBtn.remove();
    } else if (studioBtn && !existingStudioBtn) {
      themeBtn?.insertAdjacentHTML('beforebegin', studioBtn);
    }
    if (themeBtn && !themeBtn.querySelector('svg')) {
      themeBtn.innerHTML = icon('moon');
    }
  } else {
    headerEl.innerHTML = brand + `${nav}${channels}${studioBtn}<button class="icon" id="theme" data-theme-toggle aria-label="다크 모드로 전환">${icon('moon')}</button>`;
  }
}

// Keep the illustrated cafe title intact. Other viewers use the channel skin.
const billEl = document.querySelector('.poster .bill');
if (billEl && !cafeTitle) {
  const heroSkin = pack.heroSkin || {};
  const isIllustrated = heroSkin.variant === 'illustrated' && heroSkin.titleImage;
  const posterEl = document.querySelector('.poster');
  if (posterEl) posterEl.classList.toggle('is-default-skin', !isIllustrated);
  if (isIllustrated) {
    const titleAlt = `${channelName} 방송 달력`;
    const actors = Array.isArray(heroSkin.actors)
      ? heroSkin.actors.map(a => `<img src="${text(a.src)}" class="${text(a.className || '')}" alt="${text(a.alt || '')}">`).join('')
      : '';
    billEl.innerHTML = `<h1 id="hero-title"><img src="${text(heroSkin.titleImage)}" alt="${text(titleAlt)}"></h1>${actors ? `<div class="actors" aria-hidden="true">${actors}</div>` : ''}`;
  } else {
    const desc = (pack.description || '확정 일정과 미확정 일정, 방송 기록을 한눈에 확인하세요.').trim();
    const sticker = typeof pack.heroSticker === 'string' && pack.heroSticker.trim() ? pack.heroSticker.trim() : '';
    billEl.innerHTML = `<div class="hero-copy"><p class="hero-eyebrow">CVA DAYLINE</p><h1 id="hero-title" class="hero-heading">${text(channelName)}<span>방송 달력</span></h1><p class="hero-desc">${text(desc)}</p></div>${sticker ? `<img class="hero-sticker" src="${text(sticker)}" alt="${text(pack.heroAlt || '')}">` : ''}`;
  }
}

// Cafe gate footer strictly from channel-pack attribution.
const cafeFooter = $('#cva-dayline-attribution') || $('#cafe-footer');
if (cafe && cafeFooter) {
  const attr = pack.attribution || {};
  const homeUrl = safeUrl(attr.homeUrl || pack.cvaHomeUrl) || 'https://ttaem.com';
  const poweredLabel = attr.poweredByLabel || 'Powered by TTaem CVA';
  const daylineRepoUrl = safeUrl(attr.daylineRepoUrl || pack.daylineRepoUrl) || 'https://github.com/ttaem00/CVA-Dayline';
  const lokiRepoUrl = safeUrl(attr.lokiRepoUrl || pack.lokiRepoUrl) || 'https://github.com/ttaem00/CVA-Loki';
  cafeFooter.innerHTML = `<a class="gate-brand cva-attribution-home" href="${text(homeUrl)}" ${blank}><img src="./assets/cva-logo.svg" width="20" height="20" alt="" aria-hidden="true"><span>${text(poweredLabel)}</span></a><nav class="cva-attribution-links sr-only" aria-label="CVA 프로젝트 링크"><a href="${text(daylineRepoUrl)}" rel="noopener noreferrer">CVA-Dayline</a><a href="${text(lokiRepoUrl)}" rel="noopener noreferrer">CVA-Loki</a></nav><a class="cafe-archive" href="./index.html${viewerSuffix}#calendar-section" ${blank}>월간 달력과 방송 기록 ${icon('go')}</a>`;
}
if (cafe && hasViewerQuery) {
  document.querySelectorAll('a[href^="./index.html"]').forEach(a => {
    a.setAttribute('href', withViewerParam(a.getAttribute('href') || './index.html'));
  });
}

document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });
window.daylineIcon = icon;

// Sync header theme toggle icon cleanly with current data-theme.
function syncThemeIcon() {
  const btn = $('#theme');
  if (!btn) return;
  const dark = document.documentElement.dataset.theme === 'dark';
  btn.innerHTML = icon(dark ? 'sun' : 'moon');
  btn.setAttribute('aria-label', dark ? '라이트 모드로 전환' : '다크 모드로 전환');
  btn.title = dark ? '라이트 모드로 전환' : '다크 모드로 전환';
}
syncThemeIcon();
document.addEventListener('DOMContentLoaded', () => {
  syncThemeIcon();
  new MutationObserver(syncThemeIcon).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
});

const startOfWeek = d => offset(d, -((dateOf(d).getUTCDay() + 6) % 7));
const month = d => d.slice(0, 7);
const planned = r => r?.status === 'confirmed' || r?.status === 'tentative';
// A generic tentative day already says the broadcast itself is undecided.
const showPlanDetails = r => planned(r) &&
  !(cafeTitle && r.status === 'tentative' && !r.eventTime && r.title === '방송 미정');
const names = r => r?.games?.length > 1 ? ` 외 ${r.games.length - 1}종` : '';
const mainTitle = r => {
  if (!r) return '확인 중';
  if (r.status === 'empty') return '일정 미정';
  if (r.status === 'unknown') return '기록 미확인';
  if (r.status === 'off' && r.hasUpload) return '휴방 · 업로드';
  if (r.status === 'broadcast') {
    const linked = r.plans.find(p => p.isCompetition && p.status === 'confirmed');
    return (linked?.title || r.title || '방송 기록').replace('리그 오브 레전드', 'LoL') + names(r);
  }
  return r.title;
};

let monday = startOfWeek(today), airState = null, request = 0;
export let activeWeek = null;
export { icon, text, format, weekday, offset, mainTitle, month };
let days = {};

function ticket() {
  const btn = $('#today');
  if (!btn) return;
  const r = days[today];
  const done = r?.status === 'broadcast', off = r?.status === 'off', match = planned(r) && r.isCompetition;
  const badge = airState ? '방송 중' : done ? '완료' : showPlanDetails(r) ? (r.status === 'confirmed' ? '확정' : '미확정') : '';
  const title = airState ? '치지직 생방송' : mainTitle(r);
  const time = airState ? (airState.startDate && airState.startDate < today ? '전날부터' : airState.startTime)
    : done ? r.start : planned(r) ? r.eventTime : '';
  const kind = airState ? (time === '전날부터' ? '진행 중' : '방송 시작') : match ? '대회 시작' : done ? '방송 시작' : '일정 시작';
  const detail = airState ? '방송 중인 채널은 치지직에서 볼 수 있어요.'
    : !r ? '오늘 방송 소식을 확인하고 있어요.'
    : match ? '개인 방송 시간은 당일 공지를 확인해 주세요.'
      : done ? '방송 흐름과 다시보기를 확인해 보세요.'
        : off ? '오늘은 방송을 쉬어요.'
          : planned(r) ? (r.plans.length > 1 ? `오늘 일정과 공지 ${r.plans.length}건 보기` : '자세한 내용은 당일 공지에서 확인해 주세요.')
            : r?.status === 'unknown' ? '일정 자료를 확인하지 못했어요.' : '새 일정은 공지가 올라오면 표시됩니다.';
  btn.dataset.day = today;
  btn.setAttribute('aria-label', `${label(today)} 오늘 일정 자세히 보기 · ${title} ${badge} ${time} ${time ? kind : ''}`);
  btn.innerHTML = `<span class="pins" aria-hidden="true"></span>
    <span class="ticket-head"><b>${icon('sound')}오늘 일정</b><time datetime="${today}">${label(today)}</time></span>
    <span class="event"><span class="event-title" title="${text(title)}">${text(title)}</span>${badge ? `<em class="${airState ? 'hot' : ''}">${badge}</em>` : ''}</span>
    ${time ? `<span class="event-time">${icon('clock')}<b>${text(time)}</b> ${kind}</span>` : showPlanDetails(r) ? `<span class="event-time">${icon('clock')} 시간 미정</span>` : ''}
    <span class="note">${text(detail)}</span><span class="ticket-arrow">${icon('next')}</span>`;
}

function drawWeek() {
  const rangeEl = $('#week-range');
  const gridEl = $('#week-grid');
  if (!rangeEl || !gridEl) return;
  const focused = !cafe && gridEl.contains(document.activeElement) && document.activeElement.dataset.day;
  const picked = !cafe && $('#calendar')?.dataset.selectedDate;
  rangeEl.textContent = `${format(monday)} – ${format(offset(monday, 6))}`;
  gridEl.innerHTML = Array.from({ length: 7 }, (_, i) => {
    const d = offset(monday, i), r = days[d], current = d === today;
    const airing = current && airState, done = r?.status === 'broadcast';
    const badge = current ? '<em>오늘</em>' : done ? `<span class="complete" aria-label="방송 완료">${icon('check')}</span>`
      : showPlanDetails(r) ? `<em>${r.status === 'confirmed' ? '확정' : '미확정'}</em>` : '';
    const time = done ? r.start : planned(r) ? r.eventTime : '';
    const event = planned(r) && r.isCompetition;
    const when = airing?.startDate && airing.startDate < today ? '전날부터' : airing?.startTime ? airing.startTime + ' 시작' : '';
    const title = airing ? when : !r && cafeTitle ? '' : mainTitle(r);
    const start = airing ? '<span class="on-air">방송 중</span>' : time ? text(time) + (event ? '<small>대회</small>' : '') : r?.status === 'off' ? icon('moon') : showPlanDetails(r) ? '시간 미정' : '–';
    return `<button class="wday ${current ? 'now' : ''} ${event ? 'match' : ''}" data-day="${d}" ${cafe ? '' : `aria-pressed="${picked === d}"`} ${current ? 'aria-current="date"' : ''} title="${text(title)}">
      <span class="wdate"><span class="d${i}">${weekday(d)} <b>${num(d)}</b></span>${badge}</span>
      <strong>${start}</strong><span class="what">${text(title)}</span></button>`;
  }).join('');
  if (focused) {
    gridEl.querySelector(`[data-day="${focused}"]`)?.focus({ preventScroll: true });
  }
}

let lastBoardRefreshAt = Date.now();
async function loadWeek(refresh = false) {
  lastBoardRefreshAt = Date.now();
  const token = ++request;
  const months = [...new Set([month(today), month(monday), month(offset(monday, 6))])];
  const loads = months.map(m => boardMonth(m, { today, refresh }));
  // On a split week, today's ticket does not depend on the neighbouring month.
  if (cafeTitle && !days[today] && loads.length > 1) {
    const current = await loads[0];
    if (token !== request) return;
    days = current.days;
    ticket();
    drawWeek();
  }
  const results = await Promise.all(loads);
  if (token !== request) return;
  const next = Object.assign({}, ...results.map(r => r.days));
  const changed = JSON.stringify(next) !== JSON.stringify(days);
  days = next;

  if (changed || !refresh) { ticket(); drawWeek(); }
  if (!cafe && !refresh && activeWeek) turnCalendar($('#week-grid'), monday.localeCompare(activeWeek.monday));
  $('#week-grid')?.removeAttribute('aria-busy');
  activeWeek = { days, monday, today, refresh };
  if (refresh && !results[0].failures.includes('schedule')) {
    document.dispatchEvent(new CustomEvent('dayline-schedule', { detail: results[0].schedule }));
  }
  document.dispatchEvent(new CustomEvent('dayline-week', { detail: activeWeek }));
}

function goWeek(date) {
  monday = startOfWeek(date);
  $('#week-grid')?.setAttribute('aria-busy', 'true');
  loadWeek();
}

if (!cafe) $('#calendar')?.addEventListener('dayline-date', ({ detail: date }) => {
  if (date && startOfWeek(date) !== monday) goWeek(date);
  document.querySelectorAll('#week-grid .wday').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.day === date));
    button.classList.toggle('picked', button.dataset.day === date);
  });
});

const subOpen = !cafe && $('#calendar-subscribe-open');
if (subOpen && !subOpen.querySelector('svg')) subOpen.insertAdjacentHTML('afterbegin', icon('calendar'));

document.querySelector('.schedule-bill')?.addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.week) goWeek(btn.dataset.week === '0' ? today : offset(monday, Number(btn.dataset.week) * 7));
  if (btn.dataset.day) {
    if (window.openScheduleDate) window.openScheduleDate(btn.dataset.day, btn);
    else window.addEventListener('load', () => window.openScheduleDate?.(btn.dataset.day, btn), { once: true });
  }
});

window.refreshWeekStatus = function (began) {
  if (JSON.stringify(airState) === JSON.stringify(began)) return;
  airState = began;
  if (days[today] || cafeTitle) { ticket(); drawWeek(); }
};

function refreshBoard(ev) {
  if (document.hidden) return;
  const next = kstDate();
  if (ev?.type === 'visibilitychange' && next === today && Date.now() - lastBoardRefreshAt < 30_000) return;
  if (next !== today) {
    if (monday === startOfWeek(today)) monday = startOfWeek(next);
    today = next;
    airState = null;
    days = {};
  }
  loadWeek(true);
}

setInterval(refreshBoard, 60000);
document.addEventListener('visibilitychange', refreshBoard);
window.addEventListener?.('pageshow', event => { if (event.persisted) refreshBoard(); });
if ($('#week-grid')) $('#week-grid').setAttribute('aria-busy', 'true');
if (cafeTitle) { ticket(); drawWeek(); }
else if ($('#today')) $('#today').textContent = '일정을 불러오는 중…';
loadWeek();
