import { compareDayRecords, recordStartLabel, segmentStartLabel } from './record-clock.js';

const changes = new Map();
let expandAll = false;
let layout = 'grid';
let jumpTo = null;
let initialized = false;

export function motionReduced() {
  const choice = document.documentElement?.dataset?.motion;
  return choice ? choice !== 'full' : matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function turnCalendar(panel, direction) {
  if (!direction || !panel?.animate || motionReduced()) return;
  panel.getAnimations().filter(a => a.id === 'calendar-turn').forEach(a => a.cancel());
  panel.animate([{ opacity: .75, transform: `translateX(${Math.sign(direction) * 14}px)` },
    { opacity: 1, transform: 'translateX(0)' }],
    { id: 'calendar-turn', duration: 240, easing: 'cubic-bezier(.2,.7,.2,1)' });
}

export function selectCalendarDate(calendar, date) {
  if (date) calendar.dataset.selectedDate = date;
  else delete calendar.dataset.selectedDate;
  calendar.querySelectorAll('.mobile-date').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.date === date));
    button.classList.toggle?.('picked', button.dataset.date === date);
  });
  calendar.dispatchEvent(new CustomEvent('dayline-date', { detail: date }));
}

function initState() {
  if (initialized || typeof location === 'undefined') return;
  initialized = true;
  const query = new URLSearchParams(location.search);
  expandAll = query.get('expand') === 'all' || location.hash === '#contents';
  layout = query.get('view') === 'list' ? 'list' : 'grid';
  jumpTo = location.hash.match(/^#expand-(\d{4}-\d{2}-\d{2})$/)?.[1] || null;
  if (jumpTo) changes.set(jumpTo, true);

  if (typeof document !== 'undefined') {
    document.addEventListener('click', event => {
      const toggle = event.target.closest?.('#contents-toggle,[data-day-view]');
      if (!toggle) return;
      if (toggle.id === 'contents-toggle') {
        expandAll = !expandAll;
        changes.clear();
      } else {
        if (layout === toggle.dataset.dayView) return;
        layout = toggle.dataset.dayView;
      }
      const grid = document.querySelector('#calendar .calendar');
      if (!grid) return;
      syncGrid(grid);
      if (!grid.closest('body.home')) return;
      const selected = grid.querySelector('.mobile-date[aria-pressed=true]');
      if (selected && toggle.dataset.dayView) {
        selected.focus({ preventScroll: true });
        selected.scrollIntoView({ block: 'nearest' });
      }
      if (toggle.dataset.dayView) turnCalendar(grid, layout === 'list' ? 1 : -1);
      else if (expandAll && !motionReduced()) {
        grid.querySelectorAll('.is-open .skin-parts').forEach(parts => {
          parts.animate?.([{ opacity: .45, translate: '0 -4px' }, { opacity: 1, translate: '0 0' }],
            { duration: 150, easing: 'ease-out' });
        });
      }
    });
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('hashchange', () => {
      const date = location.hash.match(/^#expand-(\d{4}-\d{2}-\d{2})$/)?.[1];
      if (date) {
        changes.set(date, true);
        const cell = document.querySelector(`#calendar .can-expand[data-date="${date}"]`);
        if (cell) syncGrid(cell.parentElement);
      } else if (location.hash === '#contents') {
        expandAll = true;
        changes.clear();
        const grid = document.querySelector('#calendar .skin-grid');
        if (grid) syncGrid(grid);
      }
    });
  }
}

function element(tag, cls, value) {
  const node = document.createElement(tag);
  node.className = cls;
  if (value != null) node.textContent = value;
  return node;
}

// Balance syllables only when a label has no natural word boundary.
function labelName(node, value) {
  if (!node) return node;
  node.textContent = (value ?? '').trim();
  node.classList?.toggle?.('single-word', !/\s/.test(node.textContent));
  return node;
}

function syncCell(cell) {
  const open = changes.get(cell.dataset.date) ?? expandAll;
  cell.classList?.toggle?.('is-open', open);
  const toggle = cell.querySelector?.('.parts-switch');
  if (!toggle?.hasAttribute?.('aria-haspopup')) toggle?.setAttribute('aria-expanded', String(open));
  const date = cell.querySelector?.('.mobile-date');
  const parts = cell.querySelector?.('.skin-parts');
  if (date && parts) {
    if (open) date.setAttribute('aria-describedby', parts.id);
    else date.removeAttribute?.('aria-describedby');
  }
}

function syncGrid(grid) {
  if (grid.dataset) grid.dataset.layout = layout;
  grid.querySelectorAll?.('.can-expand, .single-content')?.forEach(syncCell);
  document.querySelector?.('#contents-toggle')?.setAttribute('aria-checked', String(expandAll));
  document.querySelectorAll?.('[data-day-view]')?.forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.dayView === layout));
  });
}

function competitionTime(event) {
  return Boolean(event?.startAt && globalThis.daylineCompetition?.(event));
}

function fillContents(list, rows) {
  for (const { image, time, name, status } of rows) {
    const item = element('span', 'skin-item');
    if (image) {
      const thumb = element('img', 'skin-thumb');
      thumb.alt = '';
      thumb.referrerPolicy = 'no-referrer';
      thumb.loading = 'lazy';
      thumb.addEventListener('error', () => thumb.remove(), { once: true });
      thumb.src = image;
      item.append(thumb);
    }
    const info = element('span', 'skin-info');
    info.append(element('strong', 'skin-time', time), labelName(element('b', 'skin-name'), name));
    if (status) info.querySelector('strong').append(element('span', 'skin-state', ' ' + status));
    item.append(info);
    list.append(item);
  }
}

function addContents(cell, link, rows, unit) {
  const date = cell.dataset.date;
  const list = element('span', 'skin-parts');
  list.id = 'parts-' + date;
  fillContents(list, rows);
  link.append(list);
  if (rows.length === 1) {
    cell.classList.add('single-content');
    return;
  }
  const count = `${rows.length}${unit}`;
  const btn = element('button', 'parts-switch', count);
  btn.type = 'button';
  btn.dataset.date = date;
  const label = `${Number(date.slice(5, 7))}월 ${Number(date.slice(8))}일 콘텐츠 ${count}`;
  const dateButton = cell.closest?.('body.home') && cell.querySelector('.mobile-date');
  if (dateButton) {
    btn.setAttribute('aria-label', label + ', 이날 상세 보기');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.addEventListener('click', () => {
      btn.focus({ preventScroll: true });
      dateButton.click();
    });
  } else {
    btn.setAttribute('aria-controls', list.id);
    btn.setAttribute('aria-label', label);
    btn.addEventListener('click', () => {
      changes.set(date, btn.getAttribute('aria-expanded') !== 'true');
      syncGrid(cell.parentElement);
    });
  }
  cell.classList?.add?.('can-expand');
  if (typeof cell.insertBefore === 'function') cell.insertBefore(btn, link);
  else cell.append?.(btn);
}

export function skinCalendar(grid, records, relevant, today, recordOverview, visualFor) {
  initState();
  if (!grid || typeof document === 'undefined') return;
  grid.classList?.add?.('skin-grid');
  if (grid.closest?.('body.home')) {
    grid.addEventListener('keydown', event => {
      if (!event.target.matches('.mobile-date') || event.altKey || event.ctrlKey || event.metaKey) return;
      const vertical = layout === 'grid' ? 7 : 1;
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -vertical, ArrowDown: vertical }[event.key];
      if (!step) return;
      event.preventDefault();
      const dates = grid.querySelectorAll('.mobile-date');
      const index = Number(event.target.dataset.date.slice(8)) - 1;
      dates[index + step]?.focus();
    });
  }
  for (const cell of grid.querySelectorAll?.('.calendar-day') || []) {
    const date = cell.dataset.date;
    if (!date) continue;
    const weekday = new Date(date).getUTCDay();
    cell.dataset.weekday = '일월화수목금토'[weekday];
    const dateButton = cell.querySelector('.mobile-date');
    if (dateButton) dateButton.dataset.weekday = cell.dataset.weekday;
    const link = cell.querySelector('.calendar-event');
    if (!link) continue;

    const events = relevant.filter(e => e.date === date);
    const title = link.querySelector('.calendar-title');
    if (link.classList.contains('actual')) {
      const dayRecords = records.filter(r => r.date === date).sort(compareDayRecords);
      if (!dayRecords.length) continue;
      const { contents } = recordOverview(dayRecords, events);
      if (title) {
        // Curated headlines can already carry a total. Derive the suffix from the expanded rows.
        labelName(title, title.textContent.replace(/\s+외\s*\d+종\s*$/, ''));
        if (contents.length > 1) {
          title.append(element('span', 'calendar-extra', ' 외 ' + (contents.length - 1) + '종'));
        }
        title.before?.(element('span', 'calendar-time', recordStartLabel(dayRecords[0])));
      }
      if (contents.length) {
        addContents(cell, link, contents.map(row => ({
          name: row.label,
          image: row.image,
          status: contents.length === 1 ? link.querySelector('.calendar-status')?.textContent : '',
          time: contents.length === 1 ? recordStartLabel(dayRecords[0])
            : (row.at.slice(0, 10) > date ? '다음날 ' : '') + segmentStartLabel(dayRecords, row.at)
        })), '종');
      }
    } else if (date >= today && link.dataset.eventId && !link.classList.contains('off')) {
      const current = events.find(e => String(e.id) === link.dataset.eventId);
      const timeEl = link.querySelector('.calendar-time');
      const statusEl = link.querySelector('.calendar-status');
      if (current && title) {
        labelName(title, current.title);
        if (competitionTime(current) && timeEl) {
          timeEl.prepend('대회 ');
        }
      }
      if (current && title && !link.querySelector('.more-records')) {
        addContents(cell, link, [{
          name: current.title,
          time: timeEl?.textContent || '',
          status: statusEl?.textContent || '',
          image: visualFor(current).image
        }], '건');
      } else if (link.querySelector('.more-records') && events.length > 1) {
        const sorted = events.slice().sort((a, b) => (a.startAt || 'z').localeCompare(b.startAt || 'z'));
        addContents(cell, link, sorted.map(e => ({
          name: e.title,
          time: (competitionTime(e) ? '대회 ' : '') + (e.startAt?.slice(11, 16) || ''),
          status: e.status === 'confirmed' ? '확정' : '미확정',
          image: visualFor(e).image
        })), '건');
      }
    }
  }
  syncGrid(grid);
  if (jumpTo) {
    const target = grid.querySelector(`.can-expand[data-date="${jumpTo}"]`);
    if (target) {
      jumpTo = null;
      requestAnimationFrame(() => target.scrollIntoView({ block: 'center' }));
    }
  }
}

if (typeof window !== 'undefined') {
  window.skinCalendar = skinCalendar;
}
