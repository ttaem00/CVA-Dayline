const changes = new Map();
let expandAll = false;
let layout = 'grid';
let jumpTo = null;
let initialized = false;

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
        layout = toggle.dataset.dayView;
      }
      const grid = document.querySelector('#calendar .calendar');
      if (grid) syncGrid(grid);
    });
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('hashchange', () => {
      const date = location.hash.match(/^#expand-(\d{4}-\d{2}-\d{2})$/)?.[1];
      if (date) {
        changes.set(date, true);
        const cell = document.querySelector(`#calendar .can-expand[data-date="${date}"]`);
        if (cell) syncCell(cell);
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
  cell.querySelector?.('.parts-switch')?.setAttribute('aria-expanded', String(open));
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

function addContents(cell, link, rows, unit) {
  const date = cell.dataset.date;
  const list = element('span', 'skin-parts');
  list.id = 'parts-' + date;
  for (const { image, time, name, status } of rows) {
    const item = element('span', 'skin-item');
    if (image) {
      const thumb = element('img', 'skin-thumb');
      thumb.alt = '';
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
  link.append(list);
  if (rows.length === 1) {
    cell.classList.add('single-content');
    return;
  }
  const count = `${rows.length}${unit}`;
  const btn = element('button', 'parts-switch', count);
  btn.type = 'button';
  btn.setAttribute('aria-controls', list.id);
  btn.setAttribute('aria-label', `${Number(date.slice(5, 7))}월 ${Number(date.slice(8))}일 콘텐츠 ${count}`);
  btn.addEventListener('click', () => {
    changes.set(date, !cell.classList.contains('is-open'));
    syncCell(cell);
  });
  cell.classList?.add?.('can-expand');
  if (typeof cell.insertBefore === 'function') cell.insertBefore(btn, link);
  else cell.append?.(btn);
}

export function skinCalendar(grid, records, relevant, today, recordOverview, visualFor) {
  initState();
  if (!grid || typeof document === 'undefined') return;
  grid.classList?.add?.('skin-grid');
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
      const dayRecords = records.filter(r => r.date === date).sort((a, b) => a.startAt.localeCompare(b.startAt));
      if (!dayRecords.length) continue;
      const { contents } = recordOverview(dayRecords, events);
      if (title) {
        // Curated headlines can already carry a total. Derive the suffix from the expanded rows.
        labelName(title, title.textContent.replace(/\s+외\s*\d+종\s*$/, ''));
        if (contents.length > 1) {
          title.append(element('span', 'calendar-extra', ' 외 ' + (contents.length - 1) + '종'));
        }
        title.before?.(element('span', 'calendar-time', dayRecords[0].startAt.slice(11, 16)));
      }
      if (contents.length) {
        addContents(cell, link, contents.map(row => ({
          name: row.label,
          image: row.image,
          status: contents.length === 1 ? link.querySelector('.calendar-status')?.textContent : '',
          time: contents.length === 1 ? dayRecords[0].startAt.slice(11, 16)
            : (row.at.slice(0, 10) > date ? '다음날 ' : '') + row.at.slice(11, 16)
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
