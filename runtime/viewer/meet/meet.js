import { CONTENT, setPublishedGameArtwork, sharedGameArtwork } from '../content.js';
import { createDataSource } from '../dayline-data-source.mjs';

(function () {
  'use strict';

  const core = window.DaylineCollabMeet;
  if (!core) return;

  const $ = (id) => document.getElementById(id);

  function kstTodayIso() {
    const kst = new Date(Date.now() + 9 * 3600 * 1000);
    return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')}`;
  }

  function addDaysIso(iso, delta) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + delta, 12, 0, 0));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  }

  function setStatus(el, msg, isErr = false) {
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('err', Boolean(isErr));
  }

  const creatorPanel = $('creator-panel');
  const responderPanel = $('responder-panel');
  const hostPanel = $('host-panel');
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  let hostPoll;
  let hostReplies = [];
  if (loopback) {
    const createCopy = $('btn-create-copy-discord');
    const createDownload = $('btn-create-download-html');
    createCopy.hidden = true;
    createDownload.classList.remove('secondary');
    createCopy.before(createDownload);

    const hostCopy = $('btn-host-copy-invite');
    const hostDownload = $('btn-host-download');
    hostDownload.classList.remove('secondary');
    hostCopy.replaceWith(hostDownload);
    $('host-share-options').querySelector('.meet-share').append(hostCopy);
    hostCopy.textContent = '파일 전달 안내 복사';
  }
  const heroArt = $('meet-hero-art');
  const viewerRoot = new URL('../', window.location.href);
  const dataSource = createDataSource({ basePath: viewerRoot.pathname });
  let heroGame;
  let activePoll = null;
  let localScheduleRead = 0;
  let brushMode = 2; // 2 = ok (🟢), 1 = flex (🟡), 0 = clear
  const guestStates = new Map(); // key -> 2 | 1
  let saveGuestDraft = () => {};
  let guestParticipantId = '';
  const creatorPicked = new Set();
  const emptyBusyInfo = () => core.computeBusyInfoFromDayline([], {});
  let busyInfo = emptyBusyInfo();
  let heatmapMode = false;
  let showAllHours = false;
  let responseMatrix;
  let paintResponseCells = () => {};
  let stopPainting;

  function endPainting() {
    stopPainting?.();
    stopPainting = undefined;
  }

  window.addEventListener('pointerup', endPainting);
  window.addEventListener('pointercancel', endPainting);

  function bindSlotPress(cell, date, hour, select) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'meet-slot-button';
    button.tabIndex = -1;
    button.dataset.slotLabel = core.formatKoDate(date) + ' ' + formatSlotHour(hour);
    button.setAttribute('aria-label', button.dataset.slotLabel);
    cell.append(button);
    cell.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'touch' || event.button !== 0) return;
      event.preventDefault();
      select(true);
    });
    cell.addEventListener('click', (event) => {
      if (event.pointerType === 'touch' || event.detail === 0) select(false);
    });
  }

  function paintSlotButton(button, label, pressed) {
    if (button.textContent !== label) button.textContent = label;
    const name = label ? button.dataset.slotLabel + ' · ' + label : button.dataset.slotLabel;
    if (button.getAttribute('aria-label') !== name) button.setAttribute('aria-label', name);
    const selected = String(pressed);
    if (button.getAttribute('aria-pressed') !== selected) button.setAttribute('aria-pressed', selected);
  }

  const slotDirections = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
  for (const table of [$('creator-grid'), $('responder-grid')]) {
    table.addEventListener('focusin', ({ target }) => {
      if (!target.matches('.meet-slot-button')) return;
      const current = table.querySelector('.meet-slot-button[tabindex="0"]');
      if (current && current !== target) current.tabIndex = -1;
      target.tabIndex = 0;
    });
    table.addEventListener('keydown', (event) => {
      if (!event.target.matches('.meet-slot-button')) return;
      const movement = slotDirections[event.key];
      if (!movement) return;
      event.preventDefault();
      const cell = event.target.parentElement;
      const [rowStep, colStep] = movement;
      for (let row = cell.parentElement.rowIndex + rowStep, col = cell.cellIndex + colStep;
        row > 0 && row < table.rows.length && col > 0 && col < table.rows[row].cells.length;
        row += rowStep, col += colStep) {
        const button = table.rows[row].cells[col].firstElementChild;
        if (!button) continue;
        button.focus({ preventScroll: true });
        button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        break;
      }
    });
  }

  async function tryAutoLoadLocalSchedule(dates, fullDay) {
    const read = ++localScheduleRead;
    try {
      const res = await fetch('../public-schedule.json', { cache: 'no-store' });
      if (res.ok) {
        const payload = await res.json();
        if (read === localScheduleRead) busyInfo = core.computeBusyInfoFromDayline(dates, payload, { fullDay });
      }
    } catch {
      // The time grid can still be used without schedule overlays.
    }
    return read === localScheduleRead;
  }

  function renderHeroArtwork() {
    if (!heroGame) return;
    const artwork = sharedGameArtwork(heroGame.name);
    const asset = CONTENT[heroGame.key]?.image;
    const path = artwork?.imageId
      ? `images/${artwork.imageId}`
      : asset && heroGame.key !== 'talk' && asset !== CONTENT.game.image
        ? `assets/${asset}`
        : '';
    const url = path ? new URL(path, viewerRoot).href : '';
    if (url === (heroArt.getAttribute('src') || '')) return;
    heroArt.hidden = true;
    if (url) heroArt.src = url;
    else heroArt.removeAttribute('src');
  }

  heroArt.addEventListener('load', () => { heroArt.hidden = false; });
  heroArt.addEventListener('error', () => { heroArt.hidden = true; });

  function renderHeroBriefing(poll, matrix = null) {
    const hero = $('poll-hero');
    const badges = $('meet-hero-badges');
    const slots = $('meet-member-slots');
    if (!hero || !badges || !slots) return;

    const preset = (core.GAME_PRESETS || []).find((g) => g.key === poll?.gameKey || g.label === poll?.game)
      || (core.GAME_PRESETS || [])[6]
      || { accent: '#efa596', badge: '🎙️', label: '합방' };
    hero.style.setProperty('--m-hero-accent', preset.accent);
    heroGame = { key: preset.key, name: poll?.game || preset.label };
    renderHeroArtwork();

    badges.textContent = '';
    const chipTexts = poll && matrix
      ? [
          poll.game || preset.label,
          `모집 목표 ${poll.partySize}명 · 약 ${poll.durationHours}시간`,
          ...(core.isFullDayPoll(poll) ? [] : [core.formatHourRangeText(poll.startHour, poll.endHour + 1)]),
        ]
      : [];
    for (const txt of chipTexts) {
      const span = document.createElement('span');
      span.className = 'meet-chip';
      span.textContent = txt;
      badges.appendChild(span);
    }

    slots.textContent = '';
    if (!poll || !matrix || poll === hostPoll) return;
    const members = matrix.participants;
    for (const m of members) {
      const sp = document.createElement('span');
      sp.className = `meet-slot-pill${m.isHost ? ' is-host' : ''}`;
      sp.textContent = m.isHost && m.name !== '호스트' ? `${m.name} · 호스트` : m.name;
      slots.appendChild(sp);
    }
    const emptySeats = Math.max(0, (poll.partySize || 4) - members.length);
    if (emptySeats) {
      const remaining = document.createElement('span');
      remaining.className = 'meet-slot-pill is-empty';
      remaining.textContent = `응답 ${members.length - 1}명 · 주최자 제외`;
      slots.appendChild(remaining);
    }
  }

  function buildCreatorDates() {
    const start = $('create-start-date').value || kstTodayIso();
    const count = Math.max(3, Math.min(21, Number($('create-days').value || 10)));
    const dates = [];
    for (let i = 0; i < count; i++) dates.push(addDaysIso(start, i));
    return dates;
  }

  function buildPollFromCreator() {
    const dates = buildCreatorDates();
    const gameKey = $('create-game')?.value || 'talk';
    const gamePreset = (core.GAME_PRESETS || []).find((g) => g.key === gameKey);
    const slots = [];
    for (const key of creatorPicked) {
      const [d, hStr] = key.split('@');
      const h = Number(hStr);
      if (dates.includes(d)) slots.push([d, h]);
    }
    return core.normalizePoll({
      title: $('create-title').value || '합방 시간 맞추기',
      gameKey,
      game: gamePreset?.label || '합방',
      partySize: Number($('create-party-size')?.value || 4),
      minParticipants: $('create-min-participants').value === 'target' ? Number($('create-party-size').value) : 2,
      durationHours: Number($('create-duration')?.value || 3),
      host: $('create-host').value || '호스트',
      memo: $('create-memo').value || '',
      dates,
      startHour: 0,
      endHour: 23,
      slots,
    });
  }

  function formatSlotHour(hour) {
    const clock = String(hour % 24).padStart(2, '0') + ':00';
    return hour >= 24 ? '익일 ' + clock : clock;
  }

  function createHourHeading(hour) {
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.className = 'hr';
    heading.textContent = formatSlotHour(hour);
    return heading;
  }

  function renderCreatorGrid() {
    const dates = buildCreatorDates();
    busyInfo = emptyBusyInfo();
    const table = $('creator-grid');
    const scroller = table.parentElement;
    const { scrollLeft, scrollTop } = scroller;
    const focusedKey = table.contains(document.activeElement) ? document.activeElement.parentElement.dataset.key : '';
    const focusedDate = table.contains(document.activeElement) ? document.activeElement.dataset.wholeDate : '';
    table.textContent = '';
    renderHeroBriefing(buildPollFromCreator());

    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    const corner = document.createElement('th');
    corner.scope = 'col';
    corner.textContent = '시간 (KST)';
    htr.appendChild(corner);
    const dayColumns = new Map();
    const notes = $('creator-day-notes');
    const noteList = notes.querySelector('dl');
    noteList.replaceChildren();
    notes.hidden = true;
    for (const date of dates) {
      const label = core.formatKoDate(date);
      const th = document.createElement('th');
      th.scope = 'col';
      const dayLabel = document.createElement('label');
      dayLabel.className = 'meet-day-toggle';
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.dataset.wholeDate = date;
      toggle.setAttribute('aria-label', label + ' 하루 전체');
      dayLabel.append(toggle, label);
      th.append(dayLabel);
      const column = { toggle, cells: [], count: 0 };
      dayColumns.set(date, column);
      toggle.addEventListener('change', () => {
        for (const cell of column.cells) {
          if (toggle.checked) creatorPicked.add(cell.dataset.key);
          else creatorPicked.delete(cell.dataset.key);
        }
        paintColumn(column);
        showCount();
      });
      htr.append(th);
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    let dragging = false;
    let dragAdd = true;
    endPainting();

    function showCount() {
      let selected = 0;
      let days = 0;
      for (const column of dayColumns.values()) {
        selected += column.count;
        if (column.count) days++;
      }
      $('creator-slot-summary').textContent = selected ? days + '일 · ' + selected + '시간 선택' : '선택한 후보 없음';
      $('btn-creator-clear').hidden = !selected;
    }

    function paintColumn(column) {
      let count = 0;
      for (const cell of column.cells) {
        const key = cell.dataset.key;
        const picked = creatorPicked.has(key);
        const busy = busyInfo.busyKeys.has(key);
        if (picked) count++;
        cell.classList.toggle('pick', picked);
        cell.classList.toggle('busy', busy);
        const text = busy ? (picked ? '✓ 겹침' : '일정') : (picked ? '✓ 후보' : '');
        paintSlotButton(cell.firstElementChild, text, picked);
      }
      column.count = count;
      column.toggle.checked = count === column.cells.length;
      column.toggle.indeterminate = count > 0 && count < column.cells.length;
    }

    for (let h = 0; h < 24; h++) {
      const tr = document.createElement('tr');
      tr.appendChild(createHourHeading(h));
      for (const d of dates) {
        const td = document.createElement('td');
        const key = core.slotKey(d, h);
        td.className = 'slot';
        td.setAttribute('data-key', key);
        const column = dayColumns.get(d);
        column.cells.push(td);
        bindSlotPress(td, d, h, (trackDrag) => {
          dragging = trackDrag;
          if (trackDrag) stopPainting = () => { dragging = false; };
          dragAdd = !creatorPicked.has(key);
          if (dragAdd) creatorPicked.add(key);
          else creatorPicked.delete(key);
          paintColumn(column);
          showCount();
        });
        td.addEventListener('pointerenter', () => {
          if (!dragging) return;
          if (dragAdd) creatorPicked.add(key);
          else creatorPicked.delete(key);
          paintColumn(column);
          showCount();
        });
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tbody.querySelector('.meet-slot-button')?.setAttribute('tabindex', '0');
    function paintGrid() {
      for (const column of dayColumns.values()) paintColumn(column);
      showCount();
    }
    paintGrid();
    $('btn-creator-clear').onclick = () => {
      creatorPicked.clear();
      paintGrid();
      table.querySelector('.meet-slot-button[tabindex="0"]')?.focus();
    };
    void tryAutoLoadLocalSchedule(dates, true).then(current => {
      if (!current) return;
      for (const date of dates) {
        const note = busyInfo.reasonByDate.get(date);
        if (!note) continue;
        const term = document.createElement('dt');
        term.textContent = core.formatKoDate(date);
        const description = document.createElement('dd');
        description.textContent = note;
        noteList.append(term, description);
      }
      notes.hidden = !noteList.childElementCount;
      paintGrid();
    });
    scroller.scrollTo(scrollLeft, scrollTop);
    if (focusedDate) dayColumns.get(focusedDate)?.toggle.focus({ preventScroll: true });
    if (focusedKey) table.querySelector('[data-key="' + focusedKey + '"] button')?.focus();
  }

  function buildGuestMasks() {
    const okSlots = [];
    const flexSlots = [];
    for (const [k, st] of guestStates.entries()) {
      const [d, hStr] = k.split('@');
      const h = Number(hStr);
      if (st === 2) okSlots.push([d, h]);
      else if (st === 1) flexSlots.push([d, h]);
    }
    return {
      masks: core.slotsToMasks(activePoll.dates, okSlots),
      flexMasks: core.slotsToMasks(activePoll.dates, flexSlots),
    };
  }

  function rankSharedTimes(matrix, limit) {
    return core.rankRecommendedBlocks(matrix, { minHours: Math.min(2, matrix.poll.durationHours), limit });
  }

  function refreshHeatmapSidebar(matrix) {
    const recs = rankSharedTimes(matrix, 6);

    const recList = $('meet-rec-list');
    recList.textContent = '';
    if (!recs.length) {
      const empty = document.createElement('p');
      empty.className = 'meet-sub';
      empty.textContent = matrix.totalParticipants > 1
        ? '호스트와 겹치는 응답이 아직 없어요.'
        : '응답이 모이면 겹치는 시간이 여기 표시됩니다.';
      recList.appendChild(empty);
      return;
    }
    for (const block of recs) {
      const card = document.createElement('div');
      card.className = `meet-rec-item${block.everyoneAvailable ? ' is-all' : ''}`;
      const title = document.createElement('strong');
      title.textContent = `${block.dateLabel} ${block.timeRangeText || `${block.startHour}~${block.endHour}시`} (${block.hours}시간)`;
      const badge = block.allGreenAvailable
        ? '🟢 전원 편하게 가능'
        : (block.everyoneAvailable ? `🟡 조율 포함 전원 가능 (조율 ${block.flexNames.length}명)` : `${block.count}/${block.totalParticipants}명 가능`);
      const meta = document.createElement('div');
      meta.className = 'meet-sub';
      meta.textContent = `${badge} · ${block.okNames.join(', ')}${block.flexNames?.length ? ` (조율: ${block.flexNames.join(', ')})` : ''}`;
      card.append(title, meta);
      recList.appendChild(card);
    }
  }

  function formatGuestReply(name, masks, flexMasks) {
    const note = $('guest-note').value.trim();
    let token = '';
    try {
      token = core.encodeReplyToken({ name: name || '참여자', participantId: guestParticipantId, masks, flexMasks, note }, activePoll);
    } catch {
      token = '';
    }
    return core.formatReplyText(activePoll, name, note, masks, flexMasks, token);
  }

  function updateReplyPreview() {
    if (!activePoll) return '';
    saveGuestDraft();
    const name = $('guest-name').value.trim();
    const { masks, flexMasks } = buildGuestMasks();
    const text = formatGuestReply(name, masks, flexMasks);
    $('reply-preview').value = text;
    const extraReplies = name ? [{ name, participantId: guestParticipantId, masks, flexMasks }] : [];
    responseMatrix = core.computeAvailabilityMatrix(activePoll, extraReplies);
    paintResponseCells();
    if (heatmapMode) refreshHeatmapSidebar(responseMatrix);
    const counts = [...guestStates.values()];
    $('guest-slot-summary').textContent = counts.length
      ? `가능 ${counts.filter(state => state === 2).length}칸 · 조율 ${counts.filter(state => state === 1).length}칸`
      : '선택한 시간 없음';
    return text;
  }

  function offeredReplyKeys(poll, index) {
    const keys = [];
    const mask = poll.masks[index] | poll.flexMasks[index];
    for (let hour = poll.startHour; hour <= poll.endHour; hour++) {
      if ((mask >>> hour) & 1) keys.push(core.slotKey(poll.dates[index], hour));
    }
    return keys;
  }

  function renderResponderGrid(firstView = false) {
    if (!activePoll) return;
    const table = $('responder-grid');
    const scroller = table.parentElement;
    const { scrollLeft, scrollTop } = scroller;
    const fullDay = core.isFullDayPoll(activePoll);
    const candidateView = core.candidateGrid(activePoll);
    const compact = !showAllHours && candidateView.hours.length > 0;
    const hours = compact ? candidateView.hours
      : Array.from({ length: activePoll.endHour - activePoll.startHour + 1 }, (_, i) => activePoll.startHour + i);
    const dateIndexes = compact ? candidateView.dateIndexes : activePoll.dates.keys();
    const columns = Array.from(dateIndexes, (index) => ({ date: activePoll.dates[index], index }));
    scroller.classList.toggle('is-full-day', fullDay);
    scroller.classList.toggle('is-candidates-only', compact);
    $('btn-toggle-all-hours').setAttribute('aria-pressed', String(showAllHours));
    $('responder-grid-tip').textContent = '날짜를 체크하면 그날의 후보 시간에 한꺼번에 응답합니다.';
    table.textContent = '';

    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    const corner = document.createElement('th');
    corner.scope = 'col';
    corner.textContent = '시간 (KST)';
    htr.appendChild(corner);
    const dayToggles = [];
    for (const { date: d, index } of columns) {
      const th = document.createElement('th');
      th.scope = 'col';
      const keys = offeredReplyKeys(activePoll, index);
      if (keys.length) {
        const toggle = core.createReplyDayToggle(d, keys, guestStates, () => brushMode, updateReplyPreview);
        dayToggles.push(toggle);
        th.append(toggle.label);
      } else {
        th.textContent = core.formatKoDate(d);
      }
      const dayNote = busyInfo.reasonByDate.get(d);
      if (dayNote) {
        const sub = document.createElement('span');
        sub.className = 'date-sub';
        sub.textContent = dayNote;
        th.appendChild(sub);
      }
      htr.appendChild(th);
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    let dragging = false;
    let dragTarget = 2;
    endPainting();

    const cells = new Map();
    paintResponseCells = () => {
      for (const toggle of dayToggles) toggle.refresh();
      for (const [key, td] of cells) {
        const state = guestStates.get(key);
        const result = heatmapMode ? responseMatrix?.cells.get(key) : null;
        let style = '';
        let label = '';
        if (result) {
          const { count, totalParticipants, allGreenAvailable } = result;
          if (allGreenAvailable && count > 1) style = 'heat-all';
          else if (count) style = `heat-${Math.ceil(count * 3 / totalParticipants)}`;
          label = `${count}/${totalParticipants}`;
        } else if (state === 2) {
          style = 'pick';
          label = '✓ 가능';
        } else if (state === 1) {
          style = 'pick-flex';
          label = '≈ 조율';
        } else if (busyInfo.busyKeys.has(key)) {
          style = 'busy';
          label = '기존 일정';
        }
        const className = style ? `slot cand ${style}` : 'slot cand';
        if (td.className !== className) td.className = className;
        paintSlotButton(td.firstElementChild, label, Boolean(state));
      }
    };

    const setState = (key, state) => {
      if ((guestStates.get(key) || 0) === state) return;
      if (state === 0) guestStates.delete(key);
      else guestStates.set(key, state);
      updateReplyPreview();
    };

    for (const h of hours) {
      const tr = document.createElement('tr');
      if (h >= 24) tr.className = 'is-overnight-row';
      tr.appendChild(createHourHeading(h));

      for (const { date: d, index: idx } of columns) {
        const td = document.createElement('td');
        const hostOk = ((Number(activePoll.masks[idx] || 0) >>> 0) & (1 << h)) !== 0;
        const hostFlex = ((Number(activePoll.flexMasks?.[idx] || 0) >>> 0) & (1 << h)) !== 0;
        const cand = hostOk || hostFlex;
        const key = core.slotKey(d, h);
        if (!cand) {
          td.className = 'slot off';
          tr.appendChild(td);
          continue;
        }
        td.className = 'slot cand';
        td.setAttribute('data-key', key);
        cells.set(key, td);
        const showDetail = () => {
          const cell = responseMatrix?.cells.get(key);
          const busyMsg = busyInfo.reasonByKey.get(key);
          const parts = [`${core.formatKoDate(d)} ${core.formatStreamerHourLabel ? core.formatStreamerHourLabel(h) : core.formatHourLabel(h)}`];
          if (busyMsg) parts.push(`내 일정: ${busyMsg}`);
          if (cell) {
            parts.push(`가능 ${cell.okNames.length}명${cell.okNames.length ? ` (${cell.okNames.join(', ')})` : ''}`);
            if (cell.flexNames.length) parts.push(`조율 ${cell.flexNames.length}명 (${cell.flexNames.join(', ')})`);
          }
          $('slot-hover-detail').textContent = parts.join(' · ');
        };
        bindSlotPress(td, d, h, (trackDrag) => {
          dragging = trackDrag;
          if (trackDrag) stopPainting = () => { dragging = false; };
          const cur = guestStates.get(key) || 0;
          dragTarget = brushMode === 0 ? 0 : (cur === brushMode ? 0 : brushMode);
          setState(key, dragTarget);
          showDetail();
        });
        td.addEventListener('pointerenter', () => {
          if (dragging) setState(key, dragTarget);
          showDetail();
        });
        td.firstElementChild.addEventListener('focus', showDetail);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    const entry = tbody.querySelector('.meet-slot-button');
    entry?.setAttribute('tabindex', '0');
    scroller.scrollTo(firstView ? 0 : scrollLeft, firstView ? 0 : scrollTop);
    if (firstView && fullDay && entry) {
      const bounds = scroller.getBoundingClientRect();
      const row = entry.closest('tr').getBoundingClientRect();
      if (row.bottom > bounds.bottom) scroller.scrollTop = row.top - bounds.top - thead.offsetHeight;
    }
    updateReplyPreview();
  }

  function syncBrushButtons() {
    const okBtn = $('btn-brush-ok');
    const flexBtn = $('btn-brush-flex');
    const clrBtn = $('btn-brush-clear');
    if (!okBtn || !flexBtn || !clrBtn) return;
    okBtn.className = brushMode === 2 ? 'meet-btn is-brush-active' : 'meet-btn secondary';
    flexBtn.className = brushMode === 1 ? 'meet-btn is-brush-flex' : 'meet-btn secondary';
    clrBtn.className = brushMode === 0 ? 'meet-btn is-brush-active' : 'meet-btn secondary';
    okBtn.setAttribute('aria-pressed', String(brushMode === 2));
    flexBtn.setAttribute('aria-pressed', String(brushMode === 1));
    clrBtn.setAttribute('aria-pressed', String(brushMode === 0));
    $('btn-pick-all-cand').textContent = ['전체 후보 지우기', '전체 후보 조율 가능', '전체 후보 가능'][brushMode];
    paintResponseCells();
  }

  async function copyOrDownloadSummaryPng(poll, matrix, recs, statusEl) {
    const canvas = $('collab-summary-canvas');
    if (!canvas || !core.renderCollabSummaryCanvas) return;
    core.renderCollabSummaryCanvas(canvas, poll, matrix, recs);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) return;
    try {
      if (navigator.clipboard && typeof window.ClipboardItem === 'function') {
        await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
        setStatus(statusEl, '브리핑 요약 카드 이미지(PNG)를 클립보드에 복사했습니다! 디스코드에 Ctrl+V로 바로 올리세요.');
        return;
      }
    } catch {}
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `합방브리핑-${poll.title.replace(/[\\/:*?"<>|]/g, '_')}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    setStatus(statusEl, '브리핑 요약 카드 PNG 이미지를 내려받았습니다. 디스코드에 바로 올려보세요.');
  }

  function showResponder(poll) {
    localScheduleRead++;
    activePoll = poll;
    busyInfo = emptyBusyInfo();
    $('btn-pick-free-cand').hidden = true;
    $('import-ics-file').value = '';
    $('import-dayline-url').value = '';
    setStatus($('import-status'), '');
    showAllHours = false;
    heatmapMode = false;
    syncHeatmapMode();
    guestParticipantId = core.getReplyParticipantId(poll.id);
    saveGuestDraft = core.restoreReplyDraft(poll, $('guest-name'), $('guest-note'), guestStates);
    creatorPanel.classList.add('hidden');
    hostPanel.classList.add('hidden');
    responderPanel.classList.remove('hidden');
    $('btn-new-poll').hidden = false;
    $('btn-new-poll').textContent = '새 시간표';
    $('meet-title').textContent = poll.title;
    $('meet-sub').textContent = poll.memo;
    $('meet-sub').hidden = !poll.memo;
    renderResponderGrid(true);
    renderHeroBriefing(poll, responseMatrix);
  }

  function showCreator() {
    activePoll = null;
    responderPanel.classList.add('hidden');
    hostPanel.classList.add('hidden');
    creatorPanel.classList.remove('hidden');
    $('btn-new-poll').hidden = true;
    $('meet-title').textContent = '합방 시간표 만들기';
    $('meet-sub').textContent = '후보 시간을 고른 뒤 모집 안내를 공유하세요.';
    $('meet-sub').hidden = false;
    if (!$('create-start-date').value) $('create-start-date').value = kstTodayIso();
    renderCreatorGrid();
  }

  function inviteText(poll) {
    if (loopback) return core.formatDiscordPollInvite(poll);
    const url = new URL(location.pathname, location.origin);
    url.hash = 'collab=' + core.encodePollToken(poll);
    return core.formatDiscordPollInvite(poll, url.href);
  }

  async function copyHostText(input, status, successMessage, details = null) {
    try {
      await navigator.clipboard.writeText(input.value);
      setStatus(status, successMessage);
    } catch {
      if (details) details.open = true;
      input.focus();
      input.select();
      setStatus(status, '선택된 내용을 직접 복사해 전달해 주세요.');
    }
  }

  function copyHostInvite() {
    const message = loopback
      ? '파일 전달 안내를 복사했어요. 시간표 파일을 함께 보내세요.'
      : '모집 링크를 복사했어요. 디스코드에 붙여넣어 보낼 수 있습니다.';
    return copyHostText($('host-invite-text'), $('host-share-status'), message, $('host-share-options'));
  }

  function hostRepliesKey() {
    return 'dayline-meet-replies:' + hostPoll.id;
  }

  function loadHostReplies(snapshot) {
    const merged = new Map(snapshot.map(reply => [core.replyIdentity(reply), reply]));
    try {
      const saved = JSON.parse(localStorage.getItem(hostRepliesKey()) || '[]');
      const replies = core.normalizePoll({ ...hostPoll, replies: saved }).replies;
      for (const reply of replies) {
        const id = core.replyIdentity(reply);
        const previous = merged.get(id);
        if (!previous || String(reply.at) >= String(previous.at)) merged.set(id, reply);
      }
    } catch {
      // A shared poll snapshot still works when browser storage is unavailable.
    }
    return [...merged.values()].slice(0, core.MAX_REPLIES);
  }

  function hostNote(text) {
    const node = document.createElement('p');
    node.className = 'meet-sub';
    node.textContent = text;
    return node;
  }

  function renderHostResults() {
    const results = $('host-results');
    const matrix = core.computeAvailabilityMatrix(hostPoll, hostReplies);
    renderHeroBriefing(hostPoll, matrix);
    results.replaceChildren();
    $('host-input-details').open = hostReplies.length === 0;
    $('host-confirm').hidden = true;
    setStatus($('host-confirm-status'), '');
    if (!hostReplies.length) {
      results.append(hostNote('아직 받은 응답이 없어요. 모집 링크 또는 시간표 파일로 모은 응답을 붙여넣으세요.'));
      return;
    }
    const unavailable = matrix.participants.filter((reply) => !reply.isHost && !reply.masks.some(Boolean) && !reply.flexMasks.some(Boolean));
    results.append(core.renderParticipantComparison(matrix));
    if (unavailable.length) {
      const noTime = hostNote('가능한 시간 없음 · ' + unavailable.map((reply) => reply.name).join(', '));
      noTime.classList.add('meet-host-no-time');
      results.append(noTime);
    }
    const heading = document.createElement('h3');
    heading.textContent = '함께할 수 있는 시간';
    results.append(heading);
    const blocks = rankSharedTimes(matrix, 6);
    if (!blocks.length) {
      results.append(hostNote('호스트와 겹치는 응답이 없어요.'));
      return;
    }
    for (const block of blocks) {
      const card = document.createElement('div');
      card.className = !block.confirmIssue && block.allGreenAvailable ? 'meet-rec-item is-all' : 'meet-rec-item';
      const content = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = block.dateLabel + ' ' + block.timeRangeText + ' (' + block.hours + '시간)';
      const detail = [
        '모집 목표 ' + hostPoll.partySize + '명 중 ' + block.okCount + '명 가능 (' + (block.okNames.join(', ') || '없음') + ')',
        block.flexNames.length ? '조율 ' + block.flexCount + '명 (' + block.flexNames.join(', ') + ')' : '',
        block.missingNames.length ? '일부 또는 전체 미선택 ' + block.missingNames.length + '명 (' + block.missingNames.join(', ') + ')' : '',
      ].filter(Boolean).join(' · ');
      content.append(title, hostNote(detail));
      if (block.confirmIssue) {
        content.append(hostNote(block.confirmIssue));
        card.append(content);
        results.append(card);
        continue;
      }
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'meet-btn secondary';
      pick.textContent = '확정 안내 작성';
      pick.addEventListener('click', () => {
        $('host-confirm-text').value = core.formatDiscordConfirmMessage(hostPoll, block);
        $('host-confirm').hidden = false;
        $('btn-host-copy-confirm').focus();
      });
      card.append(content, pick);
      results.append(card);
    }
  }

  function showHost(poll) {
    localScheduleRead++;
    activePoll = null;
    hostPoll = core.normalizePoll({ ...poll, replies: [] });
    hostReplies = loadHostReplies(poll.replies);
    responderPanel.classList.add('hidden');
    creatorPanel.classList.add('hidden');
    hostPanel.classList.remove('hidden');
    $('btn-new-poll').hidden = false;
    $('btn-new-poll').textContent = '새 시간표';
    $('meet-title').textContent = hostPoll.title;
    $('meet-sub').hidden = true;
    $('host-share-hint').hidden = !loopback;
    if (loopback) $('host-share-hint').textContent = '이 컴퓨터의 링크는 다른 사람이 열 수 없어요. 시간표 파일을 보내고 이 탭에서 응답을 모으세요.';
    $('host-reply-input').value = '';
    $('host-invite-text').value = inviteText(hostPoll);
    setStatus($('host-reply-status'), '');
    setStatus($('host-share-status'), '');
    renderHostResults();
  }

  function startHostManagement(poll) {
    const hash = '#manage=' + core.encodePollToken(poll);
    history.pushState(null, '', location.pathname + location.search + hash);
    showHost(poll);
    $(loopback ? 'btn-host-download' : 'btn-host-copy-invite').focus();
  }

  $('host-import-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!hostPoll) return;
    const input = $('host-reply-input');
    const replies = [];
    for (const token of input.value.match(/DAYLINE-REPLY:[A-Za-z0-9_-]+/g) || []) {
      try {
        const reply = core.decodeReplyToken(token, hostPoll.dates);
        if (reply.name && reply.pollId === hostPoll.id && Number.isFinite(Date.parse(reply.at))) replies.push(reply);
      } catch {
        // Other pasted text or damaged codes do not displace a valid response.
      }
    }
    if (!replies.length) {
      setStatus($('host-reply-status'), '이 모집 링크로 작성된 응답 코드를 찾지 못했어요.', true);
      return;
    }
    const merged = new Map(hostReplies.map((reply) => [core.replyIdentity(reply), reply]));
    const offeredMasks = hostPoll.masks.map((mask, index) => mask | hostPoll.flexMasks[index]);
    let changed = false;
    for (const reply of replies) {
      const identity = core.replyIdentity(reply);
      const previous = merged.get(identity);
      if (previous && Date.parse(reply.at) <= Date.parse(previous.at)) continue;
      merged.set(identity, {
        ...reply,
        masks: reply.masks.map((mask, index) => mask & offeredMasks[index]),
        flexMasks: reply.flexMasks.map((mask, index) => mask & offeredMasks[index]),
      });
      changed = true;
    }
    input.value = '';
    if (!changed) {
      setStatus($('host-reply-status'), '이미 모은 응답이거나 더 오래된 응답이에요.');
      return;
    }
    hostReplies = core.normalizePoll({ ...hostPoll, replies: [...merged.values()] }).replies;
    renderHostResults();
    $('host-input-details').querySelector('summary').focus({ preventScroll: true });
    try {
      localStorage.setItem(hostRepliesKey(), JSON.stringify(hostReplies));
      setStatus($('host-reply-status'), '참가자 응답 ' + hostReplies.length + '명 저장됨');
    } catch {
      setStatus($('host-reply-status'), '응답을 모았어요. 이 브라우저에 저장할 수 없어 페이지를 닫기 전에 필요한 안내를 복사해 주세요.');
    }
  });

  $('btn-host-copy-invite').addEventListener('click', copyHostInvite);
  $('btn-host-download').addEventListener('click', () => downloadPollFile(hostPoll, $('host-share-status')));
  $('btn-host-copy-confirm').addEventListener('click', () => void copyHostText(
    $('host-confirm-text'), $('host-confirm-status'), '확정 안내를 복사했어요. 참가자에게 전달해 주세요.',
  ));

  function resolveRouteFromHash() {
    const route = new URLSearchParams(location.hash.slice(1));
    const manage = route.get('manage');
    const guest = route.get('collab');
    if (manage || guest) {
      try {
        const poll = core.decodePollToken(manage || guest);
        if (poll.dates.length) {
          if (manage) showHost(poll);
          else void showResponder(poll);
          return;
        }
      } catch {}
      void showCreator();
      setStatus($('creator-status'), '시간표 링크를 읽지 못했어요. 전체 주소를 다시 복사해 주세요.', true);
      return;
    }
    setStatus($('creator-status'), '');
    void showCreator();
  }

  $('btn-new-poll').addEventListener('click', () => {
    history.pushState(null, '', location.pathname + location.search + (loopback ? '#offline' : ''));
    creatorPicked.clear();
    for (const input of creatorPanel.querySelectorAll('input')) input.value = input.defaultValue;
    for (const select of creatorPanel.querySelectorAll('select')) {
      select.selectedIndex = Math.max(0, Array.from(select.options).findIndex(option => option.defaultSelected));
    }
    setStatus($('creator-status'), '');
    void showCreator();
    $('create-title').focus();
  });

  for (const id of ['create-start-date', 'create-days']) {
    $(id).addEventListener('change', renderCreatorGrid);
  }
  $('create-game').addEventListener('change', () => renderHeroBriefing(buildPollFromCreator()));

  $('btn-create-copy-discord').addEventListener('click', async () => {
    const poll = buildPollFromCreator();
    const totalCand = core.masksToSlotKeys(poll.dates, poll.masks).length;
    if (!totalCand) {
      setStatus($('creator-status'), '먼저 시간표에서 후보 시간을 1칸 이상 선택해 주세요.', true);
      return;
    }
    startHostManagement(poll);
    await copyHostInvite();
  });

  $('btn-create-copy-png')?.addEventListener('click', () => {
    const poll = buildPollFromCreator();
    const matrix = core.computeAvailabilityMatrix(poll, []);
    const recs = core.rankRecommendedBlocks(matrix, { minHours: 2, limit: 3 });
    void copyOrDownloadSummaryPng(poll, matrix, recs, $('creator-status'));
  });

  function downloadPollFile(poll, status) {
    if (!poll) return;
    const html = core.buildStandaloneCollabHtml(poll);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `합방시간표-${poll.title.replace(/[\\/:*?"<>|]/g, '_')}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    setStatus(status, '시간표 파일을 내려받았어요. 다른 사람은 파일을 열어 응답할 수 있습니다.');
  }

  $('btn-create-download-html').addEventListener('click', () => {
    const poll = buildPollFromCreator();
    if (!core.masksToSlotKeys(poll.dates, poll.masks).length) {
      setStatus($('creator-status'), '먼저 시간표에서 후보 시간을 1칸 이상 선택해 주세요.', true);
      return;
    }
    startHostManagement(poll);
    downloadPollFile(hostPoll, $('host-share-status'));
  });

  $('btn-brush-ok')?.addEventListener('click', () => { brushMode = 2; syncBrushButtons(); });
  $('btn-brush-flex')?.addEventListener('click', () => { brushMode = 1; syncBrushButtons(); });
  $('btn-brush-clear')?.addEventListener('click', () => { brushMode = 0; syncBrushButtons(); });

  $('guest-name').addEventListener('input', () => {
    updateReplyPreview();
    renderHeroBriefing(activePoll, responseMatrix);
  });
  $('guest-note').addEventListener('input', updateReplyPreview);

  $('btn-pick-all-cand').addEventListener('click', () => {
    if (!activePoll) return;
    for (const index of activePoll.dates.keys()) {
      for (const key of offeredReplyKeys(activePoll, index)) {
        if (brushMode) guestStates.set(key, brushMode);
        else guestStates.delete(key);
      }
    }
    updateReplyPreview();
  });

  $('btn-pick-free-cand').addEventListener('click', () => {
    if (!activePoll) return;
    for (const index of activePoll.dates.keys()) {
      for (const key of offeredReplyKeys(activePoll, index)) {
        if (busyInfo.busyKeys.has(key)) guestStates.delete(key);
        else guestStates.set(key, 2);
      }
    }
    updateReplyPreview();
  });

  $('btn-pick-clear').addEventListener('click', () => {
    guestStates.clear();
    updateReplyPreview();
  });

  $('btn-toggle-all-hours').addEventListener('click', () => {
    showAllHours = !showAllHours;
    renderResponderGrid(true);
  });

  function syncHeatmapMode() {
    $('btn-toggle-heatmap').classList.toggle('is-active', heatmapMode);
    $('btn-toggle-heatmap').setAttribute('aria-pressed', String(heatmapMode));
    $('heatmap-side').hidden = !heatmapMode;
  }

  $('btn-toggle-heatmap').addEventListener('click', () => {
    heatmapMode = !heatmapMode;
    syncHeatmapMode();
    if (heatmapMode && responseMatrix) refreshHeatmapSidebar(responseMatrix);
    paintResponseCells();
  });

  $('btn-copy-summary-png')?.addEventListener('click', () => {
    if (!activePoll || !responseMatrix) return;
    const recs = rankSharedTimes(responseMatrix, 3);
    void copyOrDownloadSummaryPng(activePoll, responseMatrix, recs, $('reply-status'));
  });

  $('btn-fetch-dayline').addEventListener('click', async () => {
    if (!activePoll) return;
    const rawUrl = ($('import-dayline-url').value || '').trim();
    if (!rawUrl) {
      setStatus($('import-status'), 'Dayline 주소를 먼저 입력해 주세요.', true);
      return;
    }
    const read = ++localScheduleRead;
    try {
      const normalized = rawUrl.endsWith('.json')
        ? rawUrl
        : `${rawUrl.replace(/\/+$/, '')}/public-schedule.json`;
      const resp = await fetch(normalized, { mode: 'cors' });
      if (!resp.ok) throw new Error(`HTTP_${resp.status}`);
      const payload = await resp.json();
      if (read !== localScheduleRead || !activePoll) return;
      if (!Array.isArray(payload?.events) && !Array.isArray(payload?.schedule?.events) && !Array.isArray(payload?.items) && (!payload?.schedules || typeof payload.schedules !== 'object' || Array.isArray(payload.schedules))) throw new Error('INVALID_SCHEDULE');
      busyInfo = core.computeBusyInfoFromDayline(activePoll.dates, payload, { fullDay: core.isFullDayPoll(activePoll) });
      $('btn-pick-free-cand').hidden = busyInfo.uncertainDates.size > 0;
      const uncertain = busyInfo.uncertainDates.size ? ' 시작·종료 시각이 미정인 일정은 직접 확인해 주세요.' : '';
      setStatus($('import-status'), (payload.streamer?.name || '채널') + ' 일정 ' + busyInfo.busyKeys.size + '칸 표시.' + uncertain);
      renderResponderGrid();
    } catch {
      if (read !== localScheduleRead) return;
      setStatus($('import-status'), '주소를 직접 불러오지 못했습니다. 대신 아래 .ics 파일을 선택해 불러와 주세요.', true);
    }
  });

  $('import-ics-file').addEventListener('change', async (ev) => {
    if (!activePoll) return;
    const file = ev.target?.files?.[0];
    if (!file) return;
    const read = ++localScheduleRead;
    let text;
    try { text = await file.text(); }
    catch {
      if (read === localScheduleRead) setStatus($('import-status'), '파일을 열 수 없어요. 파일을 다시 선택해 주세요.', true);
      return;
    }
    if (read !== localScheduleRead || !activePoll) return;
    if (!/^BEGIN:VCALENDAR\s*$/im.test(text) || !/^END:VCALENDAR\s*$/im.test(text)) {
      setStatus($('import-status'), '캘린더(.ics) 파일을 선택해 주세요.', true);
      return;
    }
    const parsed = core.parseIcsBusyInfo(activePoll.dates, text, { fullDay: core.isFullDayPoll(activePoll) });
    busyInfo = emptyBusyInfo();
    for (const k of parsed.busyKeys) busyInfo.busyKeys.add(k);
    for (const [k, v] of parsed.reasonByKey) busyInfo.reasonByKey.set(k, v);
    $('btn-pick-free-cand').hidden = Boolean(parsed.skipped);
    const incomplete = parsed.skipped ? ' 반복 일정 등 확인이 필요한 ' + parsed.skipped + '건은 직접 확인해 주세요.' : '';
    setStatus($('import-status'), `기존 일정 ${parsed.busyKeys.size}칸 표시.` + incomplete);
    renderResponderGrid();
  });

  $('btn-clear-busy').addEventListener('click', () => {
    localScheduleRead++;
    busyInfo = emptyBusyInfo();
    $('btn-pick-free-cand').hidden = true;
    $('import-ics-file').value = '';
    setStatus($('import-status'), '불러온 일정 표시를 지웠습니다.');
    renderResponderGrid();
  });

  async function copyGuestReply(unavailable) {
    const name = ($('guest-name').value || '').trim();
    if (!name) {
      setStatus($('reply-status'), '먼저 내 닉네임을 입력해 주세요.', true);
      $('guest-name').focus();
      return;
    }
    if (!unavailable && !guestStates.size) {
      setStatus($('reply-status'), '시간을 선택하거나 [가능한 시간 없음]으로 응답해 주세요.', true);
      return;
    }
    const empty = activePoll.dates.map(() => 0);
    const text = unavailable ? formatGuestReply(name, empty, empty) : updateReplyPreview();
    try {
      await navigator.clipboard.writeText(text);
      setStatus($('reply-status'), unavailable
        ? '가능한 시간 없음 응답을 복사했어요.'
        : '응답을 복사했어요. 디스코드에서 호스트에게 보내세요.');
    } catch {
      $('reply-details').open = true;
      $('reply-preview').value = text;
      $('reply-preview').focus();
      $('reply-preview').select();
      setStatus($('reply-status'), '미리보기의 내용을 복사해 디스코드에서 호스트에게 보내세요.');
    }
  }

  $('btn-copy-reply').addEventListener('click', () => void copyGuestReply(false));
  $('btn-copy-unavailable').addEventListener('click', () => void copyGuestReply(true));

  window.addEventListener('hashchange', resolveRouteFromHash);
  resolveRouteFromHash();
  void dataSource.fetchGameArtwork()
    .then((payload) => {
      setPublishedGameArtwork(payload.games);
      renderHeroArtwork();
    })
    .catch(() => {
      // Artwork is optional; keep the preset color and any bundled cover.
    });
})();
