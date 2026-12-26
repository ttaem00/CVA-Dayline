import { boardMonth } from './board-data.js';
import { kstDate } from './plan-view.js';
import { cafeMonth } from './cafe.js';
import { renderSchedule } from './render.js';
import { icon, text, format, weekday, offset, mainTitle, month, activeWeek } from './mast.js';

const $ = s => document.querySelector(s);
const external = 'target="_blank" rel="noopener noreferrer"';
const home = () => new URL($('.open-home')?.href || './index.html', location.href);
const period = (m, delta) => {
  const [y, n] = m.split('-').map(Number);
  return new Date(Date.UTC(y, n - 1 + delta, 1)).toISOString().slice(0, 7);
};
const localDate = d => `${format(d)} ${weekday(d)}`;
const img = src => `<img alt="" src="${text(src || './assets/game.svg')}">`;

// Only the initiating control supplies a direction. Background updates stay still.
export function turnPage(panel, step) {
  if (!step || !panel?.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  panel.getAnimations().filter(a => a.id === 'cafe-turn').forEach(a => a.cancel());
  panel.animate([{ translate: (Math.sign(step) * 9) + 'px 0', opacity: .76 }, { translate: '0 0', opacity: 1 }],
    { id: 'cafe-turn', duration: 230, easing: 'cubic-bezier(.2,.8,.25,1)' });
}

let page = 0, weekKey = '', lastFeature = '';
function showHighlights(rows, today) {
  const upcoming = rows.filter(r => r.date >= today && ['tentative', 'confirmed'].includes(r.status));
  const records = rows.filter(r => r.status === 'broadcast').reverse();
  const source = upcoming.length ? upcoming : records;
  const caption = $('#feature-caption');
  const featured = $('.featured');
  const bar = $('#event-turn');
  if (!caption || !featured || !bar) return;
  caption.textContent = upcoming.length ? '예정 콘텐츠' : records.length ? '지난 방송' : '일정 안내';
  featured.hidden = false;
  bar.hidden = source.length <= 2;
  if (!source.length) {
    const off = rows.some(r => r.status === 'off');
    const missing = rows.some(r => r.status === 'unknown');
    lastFeature = '';
    const info = $('#feature-info');
    if (info) {
      info.innerHTML = `<div class="no-plans">${icon(off ? 'moon' : 'calendar')}<b>${missing ? '확인된 방송 기록이 없어요.' : off ? '등록된 일정은 휴방뿐이에요.' : '아직 등록된 일정이 없어요.'}</b><a href="${home().href}#calendar-section" ${external}>전체 달력 보기 ${icon('go')}</a></div>`;
    }
    return;
  }
  const entries = source.map(r => {
    const time = upcoming.length ? r.eventTime : r.start;
    const title = upcoming.length ? r.title : mainTitle(r);
    const note = upcoming.length
      ? [r.isCompetition ? '대회 시작' : '', r.status === 'tentative' ? '미확정' : '확정', r.plans.length > 1 ? `공지 ${r.plans.length}건` : ''].filter(Boolean).join(' · ')
      : '방송 기록 보기';
    return { day: r.date, art: r.image, title, note, time };
  });
  const count = Math.ceil(entries.length / 2);
  if (!bar.childElementCount) {
    bar.innerHTML = `<span aria-live="polite"></span><button class="icon" aria-label="이전 콘텐츠">${icon('prev')}</button><button class="icon" aria-label="다음 콘텐츠">${icon('next')}</button>`;
  }
  function move(index, step = 0) {
    page = (index + count) % count;
    bar.firstElementChild.textContent = `${page + 1} / ${count}`;
    const pair = entries.slice(2 * page, 2 * page + 2);
    const shared = pair.length === 1 || pair[0].art === pair[1].art;
    const markup = `<div class="matches">
      ${shared ? `<div class="trophy">${img(pair[0].art)}</div>` : ''}
      <div class="match-dates">${pair.map(p => `<button data-day="${p.day}">
      ${shared ? '' : img(p.art)}<span>${localDate(p.day)}<b>${text(p.time || '미정')}</b></span>
      <span class="match-name"><strong>${text(p.title)}</strong><small>${p.note}</small></span>${icon('next')}</button>`).join('')}</div></div>`;
    if (lastFeature !== markup) {
      const panel = $('#feature-info');
      if (!panel) return;
      const focused = panel.querySelector('button:focus')?.dataset.day;
      panel.innerHTML = markup;
      lastFeature = markup;
      if (focused) panel.querySelector('[data-day="' + focused + '"]')?.focus({ preventScroll: true });
      turnPage(panel, step);
    }
  }
  bar.querySelector('button').onclick = () => move(page - 1, -1);
  bar.lastElementChild.onclick = () => move(page + 1, 1);
  move(page);
}

const params = new URLSearchParams(location.search);
const validMonth = m => /^20\d\d-(0[1-9]|1[0-2])$/.test(m);
let mode = 'week', currentMonth = validMonth(params.get('month')) ? params.get('month') : month(kstDate());
let monthRequest = 0, lastMonthKey = '';
const controls = $('#gate-controls'), calendar = $('#calendar'), status = $('#gate-month-status');
const picker = $('#month');

function changeMonth(next) {
  if (validMonth(next)) drawMonth(next, next.localeCompare(currentMonth));
  else if (picker) picker.value = currentMonth;
}
if ($('#previous-month')) $('#previous-month').onclick = () => changeMonth(period(currentMonth, -1));
if ($('#next-month')) $('#next-month').onclick = () => changeMonth(period(currentMonth, 1));
if ($('#today-month')) $('#today-month').onclick = () => changeMonth(month(kstDate()));
if (picker) picker.onchange = () => changeMonth(picker.value);

async function drawMonth(m, step = 0) {
  if (!calendar || !status) return;
  const n = ++monthRequest, today = kstDate(), newPage = calendar.hidden || calendar.dataset.current !== m;
  const stale = () => n !== monthRequest || mode !== 'month';
  currentMonth = m;
  if (picker) picker.value = m;
  if ($('#month-title')) $('#month-title').textContent = m.slice(0, 4) + '년 ' + Number(m.slice(5)) + '월';
  if ($('#previous-month')) $('#previous-month').disabled = m === '2000-01';
  if ($('#next-month')) $('#next-month').disabled = m === '2099-12';
  if (newPage) {
    calendar.hidden = true;
    status.textContent = '방송 기록을 불러오는 중…';
  }
  calendar.setAttribute('aria-busy', 'true');
  try {
    const { days, records, schedule, items, failures, options } = await cafeMonth(m, today);
    if (stale() || (!newPage && $('#day-details-dialog[open]'))) return;
    const rows = Object.values(days);
    const key = JSON.stringify([m, today, records, schedule, items, options, days]);
    if (newPage || lastMonthKey !== key) {
      const focus = calendar.contains(document.activeElement) ? document.activeElement : null;
      const focusedDay = focus?.closest('.calendar-day')?.dataset.date;
      const focusedButton = focus?.classList.contains('parts-switch') ? '.parts-switch' : '.mobile-date';
      renderSchedule(calendar, null, schedule, m, records, {
        ...options, onAdjacentDate: date => changeMonth(month(date))
      });
      calendar.dataset.current = m;
      calendar.hidden = false;
      if (focusedDay) calendar.querySelector('[data-date="' + focusedDay + '"] ' + focusedButton)?.focus({ preventScroll: true });
      lastMonthKey = key;
      if (newPage) page = 0;
      turnPage(calendar, step);
    }
    status.textContent = failures.length ? '일부 자료를 불러오지 못해 확인된 일정만 표시합니다.' : '';
    showHighlights(rows, today);
  } catch (error) {
    if (stale()) return;
    console.error(error);
    status.textContent = '달력을 불러오지 못했습니다. 월간 달력을 다시 눌러 주세요.';
  } finally {
    if (n === monthRequest) calendar.removeAttribute('aria-busy');
  }
}

const query = $('.gate-query input');
let recent = [], latestDate = '', exactGame = '', historyKey = '';
function search() {
  if (!query) return;
  const term = query.value.trim(), normalize = t => t.toLowerCase().replace(/\s+/g, '');
  const list = recent.filter(r => exactGame
    ? r.games.some(g => g.name === exactGame)
    : [r.title, ...r.games.map(g => g.name), ...r.plans.map(p => p.title)].some(t => normalize(t || '').includes(normalize(term))));
  const link = home();
  link.searchParams.set('view', 'search');
  if (term) link.searchParams.set('q', term);
  const infoAnchor = $('.gate-result-info a');
  if (infoAnchor) infoAnchor.href = link.href;
  const infoSpan = $('.gate-result-info span');
  if (infoSpan) infoSpan.textContent = `최근 90일 · ${list.length}일`;
  const resultsEl = $('.gate-results');
  if (resultsEl) {
    resultsEl.innerHTML = list.map(r => `<button data-day="${r.date}">${img(r.image)}
      <span><b>${text(localDate(r.date))} · ${text(r.start || '방송')}</b><strong>${text(r.games.map(g => g.name).join(' · ') || mainTitle(r))}</strong></span>${icon('next')}</button>`).join('')
      || '<p>이 기간에 일치하는 기록이 없어요.</p>';
    resultsEl.scrollTop = 0;
  }
}

function switchMode(next) {
  mode = next;
  for (const btn of document.querySelectorAll('[data-mode]')) {
    const active = btn.dataset.mode === mode;
    btn.setAttribute('aria-pressed', String(active));
    const panel = document.getElementById(btn.getAttribute('aria-controls'));
    if (panel) panel.hidden = !active;
  }
  if ($('#week-controls')) $('#week-controls').hidden = mode !== 'week';
  if (controls) controls.hidden = mode !== 'month';
  if (mode === 'month') drawMonth(currentMonth);
  if (mode === 'find') { search(); query?.focus({ preventScroll: true }); }
  if (mode !== 'month' && activeWeek) weekChanged({ ...activeWeek, refresh: false });
}

for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => switchMode(b.dataset.mode);
$('.gate-query')?.addEventListener('submit', e => { e.preventDefault(); search(); });
query?.addEventListener('input', () => { exactGame = ''; search(); });
$('#recents')?.addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  exactGame = btn.dataset.game;
  if (query) query.value = exactGame;
  switchMode('find');
  $('#week')?.scrollIntoView({ block: 'start' });
});

function gameLog() {
  const indexed = new Map();
  for (const r of recent) for (const g of r.games) {
    if (!g.name || g.name === '소통 · 토크') continue;
    if (!indexed.has(g.name)) indexed.set(g.name, { ...g, days: new Set() });
    indexed.get(g.name).days.add(r.date);
  }
  const section = $('.game-log');
  if (section) section.hidden = !indexed.size;
  const recentsEl = $('#recents');
  if (recentsEl) {
    recentsEl.innerHTML = Array.from(indexed.values()).slice(0, 5)
      .map(g => `<button data-game="${text(g.name)}">${img(g.image)}<span>${text(g.name)}</span><b>${g.days.size}일</b></button>`).join('');
  }
}

let libraryRequest = 0;
async function library(today) {
  const token = ++libraryRequest, first = offset(today, -89);
  const loads = [];
  for (let m = month(first); m <= month(today); m = period(m, 1)) loads.push(boardMonth(m, { today }));
  const data = await Promise.all(loads);
  if (token !== libraryRequest) return;
  const records = data.flatMap(x => Object.values(x.days))
    .filter(r => r.status === 'broadcast' && r.date <= today && r.date >= first)
    .reverse();
  const section = $('.game-log');
  if (!records.length && section) section.hidden = true;
  if (JSON.stringify(records) === JSON.stringify(recent)) return;
  recent = records;
  gameLog();
  if (mode === 'find') search();
}

let fromWeek = '';
$('#week-controls')?.addEventListener('click', event => {
  if (event.target.closest('[data-week]')) fromWeek = activeWeek?.monday || '';
});

function weekChanged({ days, monday, today, refresh }) {
  if (latestDate && latestDate !== today && month(latestDate) === currentMonth) currentMonth = month(today);
  if (fromWeek && !refresh && mode === 'week') turnPage($('#week-grid'), monday.localeCompare(fromWeek));
  fromWeek = '';
  if (mode !== 'month') {
    const rows = Array.from({ length: 7 }, (_, i) => days[offset(monday, i)]).filter(Boolean);
    if (!refresh) page = 0;
    if (!refresh || weekKey !== JSON.stringify(rows)) {
      weekKey = JSON.stringify(rows);
      showHighlights(rows, today);
    }
  } else if (refresh && !$('#day-details-dialog[open]')) {
    drawMonth(currentMonth);
  }
  const key = JSON.stringify(days[today]);
  if (latestDate !== today || key !== historyKey) {
    historyKey = key;
    latestDate = today;
    library(today);
  }
}

document.addEventListener('dayline-week', e => weekChanged(e.detail));
if (activeWeek) weekChanged(activeWeek);
if (['month', 'list'].includes(params.get('view')) || params.get('expand') === 'all') switchMode('month');
const logHeading = $('.game-log h2');
if (logHeading) logHeading.insertAdjacentHTML('afterend', '<span>최근 90일</span>');
$('.schedule-bill')?.addEventListener('error', e => {
  const el = e.target;
  if (el.tagName === 'IMG' && el.closest('.game-log,#gate-find,.featured') && !el.src.endsWith('/assets/game.svg')) {
    el.src = './assets/game.svg';
  }
}, true);
