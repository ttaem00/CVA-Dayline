import { ACCENTS, CONTENT, setScheduleEventArtwork } from '../content.js';
import { renderSchedule } from '../render.js';
import { eventKind } from '../plan-view.js';
import { inferGameNameFromTitle, previewSmartSchedule } from '../smart-schedule-parser.js';
import { kstTodayDate as kstToday, weekdayIndexOfIso } from '../kst-date.js';
import { mountQuickPlan } from '../quick-plan.js';
import { attachLightDismiss, createStudioClient, toKoreanStudioError } from '../studio-client.js';
import { mountStudioCurationTabs } from '../studio-curation-ui.js';

const $ = (s) => document.querySelector(s);
const el = (tag, className = '', text = '') => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== '') n.textContent = text;
  return n;
};
const studioClient = createStudioClient();
attachLightDismiss();

let overview = null;
let renderedPlans = null;
let automationOverview = null;
let automationRead = null;
let pendingCafeCandidates = [];
let reviewingCafe = false;
let overviewRead = 0;
let studioTab = 'plans';
let editingEventId = null;
let quickDraftDate = '';
let editingRecord = null;
const editorBaselines = new WeakMap();
let hasUnsavedAutomation = () => false;
let smartDraftItems = [];
let unresolvedScheduleText = [];
const smartBroadcastDrafts = new WeakMap();
let dateLinkItems = [];
let dateLinksDate = '';
let dateLinksBaseline = '';
let dateLinkRequest = 0;

const studioChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cva-dayline-studio') : null;

let statusTimer;

function setStatus(msg, isErr = false, undoFn = null) {
  const node = $('#studio-status');
  const actions = isErr && $('#automation-panel:not([hidden]) .studio-auto-save:not([hidden])');
  if (actions) actions.prepend(node);
  else if (node.closest('.studio-auto-save')) $('#plans-panel').before(node);
  const message = String(msg || '');
  clearTimeout(statusTimer);
  node.textContent = message;
  node.classList.toggle('error', Boolean(isErr));
  if (typeof undoFn === 'function') {
    const button = el('button', 'studio-mini-pill-btn', '되돌리기');
    button.type = 'button';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await undoFn();
      } catch (error) {
        setStatus(error.message, true);
      } finally {
        button.disabled = false;
      }
    });
    node.append(button);
  } else if (message && !isErr) {
    statusTimer = setTimeout(() => setStatus(''), 6500);
  }
  if (isErr || typeof undoFn === 'function') {
    const dismiss = el('button', 'studio-mini-pill-btn', '×');
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label', '알림 닫기');
    dismiss.addEventListener('click', () => setStatus(''));
    node.append(dismiss);
  }
}

function notifyStudioMutated() {
  try { studioChannel?.postMessage({ type: 'mutated', at: Date.now() }); } catch {}
}

function studioFetch(route, options) {
  return studioClient.request(route.replace(/^studio\//, ''), options);
}

async function uploadLocalImage(file) {
  return studioClient.request('images', {
    method: 'POST',
    headers: { 'Content-Type': file.type },
    body: file,
  });
}

const curationUi = mountStudioCurationTabs({
  imageBase: '/images/',
  mode: 'local-loopback',
  curationContainer: $('#curation-panel'),
  cafeContainer: false,
  artworkContainer: $('#artwork-panel'),
  renderOnSelection: true,
  getOverview: (params) => studioFetch('studio/overview' + (params?.toString() ? '?' + params.toString() : '')),
  getSkin: () => studioFetch('studio/skin'),
  saveSkin: (body) => studioFetch('studio/skin', { method: 'POST', body: JSON.stringify(body) }),
  postAction: (route, body) => studioFetch(route, { method: 'POST', body: JSON.stringify(body) }),
  uploadImageFn: uploadLocalImage,
  maxArtworkBytes: 4_000_000,
  onStatus: setStatus,
  onMutated: async () => {
    notifyStudioMutated();
  },
  onCafeApplied: () => Promise.all([loadAll(), refreshCafeReview()]),
  onOpenRecordForBroadcast: (b) => {
    openRecordDialog(b?.date, b);
  },
  onOpenScheduleMeta: (kind) => {
    if (kind === 'notice') $('#edit-notice')?.click();
    else $('#decorate-month')?.click();
  },
});

window.addEventListener('beforeunload', (event) => {
  const editor = $('.editor-dialog[open] form');
  const smartText = $('#smart-schedule-input').value.trim();
  if (!smartText && !hasUnsavedEditor(editor) && !hasUnsavedAutomation() && !curationUi.hasUnsavedDrafts()) return;
  event.preventDefault();
  event.returnValue = '';
});

function knownGamesList() {
  const fromArtwork = (overview?.gameArtwork || []).map((g) => g.name).filter(Boolean);
  const fromContent = Object.values(CONTENT || {}).map((c) => c.label).filter(Boolean);
  return [...new Set([...fromArtwork, ...fromContent])];
}

function activeTab(name) {
  const panels = { plans: '#plans-panel', curation: '#curation-panel-shell',
    artwork: '#artwork-panel', automation: '#automation-panel' };
  const requested = name === 'records' ? 'curation' : name;
  const previous = studioTab;
  studioTab = Object.hasOwn(panels, requested) ? requested : 'plans';
  document.querySelectorAll('[data-tab]').forEach((button) => {
    const active = button.dataset.tab === studioTab;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
  });
  for (const [tab, panel] of Object.entries(panels)) $(panel).hidden = tab !== studioTab;
  curationUi.showSurface(studioTab);
  if (studioTab === 'plans' && previous !== studioTab && overview) renderPlans();
  if (studioTab === 'curation') renderRecordsTab();
  if (studioTab === 'automation' && !automationOverview) void refreshAutomationPanel();
}

function tabFromLocation() {
  const params = new URLSearchParams(location.search);
  const tab = params.has('broadcast') ? 'curation' : params.has('event') ? 'plans' : params.get('tab') || 'plans';
  activeTab(tab);
  if (tab === 'records') $('#records-drawer').open = true;
  return params;
}

function goToStudioTab(name) {
  if (name === studioTab) return;
  const url = new URL(location.href);
  for (const key of ['event', 'date', 'broadcast']) url.searchParams.delete(key);
  if (name === 'plans') url.searchParams.delete('tab');
  else url.searchParams.set('tab', name);
  history.pushState(null, '', url);
  activeTab(name);
}

window.addEventListener('popstate', () => {
  const previous = studioTab;
  tabFromLocation();
  if (studioTab !== previous && !$('.editor-dialog[open]')) {
    $(`[data-tab="${studioTab}"]`)?.focus({ preventScroll: true });
  }
});

document.querySelectorAll('[data-tab]').forEach((btn, idx, list) => {
  btn.addEventListener('click', () => goToStudioTab(btn.dataset.tab));
  btn.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : (idx + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
    goToStudioTab(list[next].dataset.tab);
    list[next].focus();
  });
});

document.addEventListener('click', (event) => {
  for (const menu of document.querySelectorAll('.studio-menu[open]')) {
    if (!menu.contains(event.target)) {
      menu.open = false;
      continue;
    }
    if (!event.target.closest('.studio-menu-actions :is(button, a)')) continue;
    const dialog = document.querySelector('.editor-dialog[open]');
    if (dialog) {
      const trigger = menu.querySelector('summary');
      dialog.addEventListener('close', () => trigger.focus({ preventScroll: true }), { once: true });
    }
    menu.open = false;
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const menu = event.target.closest('.studio-menu[open]');
  if (menu) {
    menu.open = false;
    menu.querySelector('summary').focus();
  }
});

function editorState(form) {
  if (form.id === 'date-links-form') return JSON.stringify([dateLinkItems, $('#url-linker-input').value]);
  return JSON.stringify(Array.from(new FormData(form), ([name, value]) => [
    name, value instanceof File ? (value.name ? [value.name, value.size, value.lastModified] : null) : value,
  ]));
}

function hasUnsavedEditor(form) {
  return Boolean(form && editorBaselines.has(form) && editorBaselines.get(form) !== editorState(form));
}

function openEditor(form) {
  editorBaselines.set(form, editorState(form));
  form.closest('dialog').showModal();
}

function canCloseEditor(form) {
  return form.getAttribute('aria-busy') !== 'true' &&
    (!hasUnsavedEditor(form) || window.confirm('저장하지 않은 변경 내용을 버릴까요?'));
}

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const dialog = $('#' + btn.dataset.close);
    if (canCloseEditor(dialog.querySelector('form'))) dialog.close();
  });
});

for (const [key, label] of Object.entries(ACCENTS)) {
  if (key === 'auto') continue;
  const opt = el('option', '', label);
  opt.value = key;
  $('#decoration-form').elements.theme.append(opt);
}

// ==========================================
// 1. One-Line Smart Schedule Batch Parser Bar
// ==========================================
for (const dialog of document.querySelectorAll('.editor-dialog')) {
  dialog.addEventListener('cancel', (event) => {
    if (!canCloseEditor(dialog.querySelector('form'))) event.preventDefault();
  });
}

function syncSmartInput(edited) {
  if (edited) {
    const title = edited.kind === 'off' && !edited.title.includes('휴방') ? '휴방 ' + edited.title : edited.title;
    edited.sourceText = [edited.date, edited.time, title, edited.status === 'tentative' ? '(미확정)' : '']
      .filter(Boolean).join(' ');
  }
  const parts = smartDraftItems.map((item) => item.sourceText);
  $('#smart-schedule-input').value = [...parts, ...unresolvedScheduleText].join(', ');
}

function renderSmartPreview() {
  const strip = $('#smart-preview-strip');
  const applyBtn = $('#smart-schedule-apply');
  if (!strip || !applyBtn) return;
  strip.replaceChildren();
  const note = $('#smart-unresolved');
  note.hidden = !unresolvedScheduleText.length;
  note.textContent = unresolvedScheduleText.length
    ? `날짜 확인 필요 ${unresolvedScheduleText.length}건 · ${unresolvedScheduleText.join(' / ')}` : '';
  if (!smartDraftItems.length) {
    strip.hidden = true;
    applyBtn.hidden = true;
    return;
  }
  strip.hidden = false;
  applyBtn.hidden = false;
  applyBtn.textContent = `${smartDraftItems.length}건${unresolvedScheduleText.length ? '만' : ''} 등록`;

  smartDraftItems.forEach((item, idx) => {
    const chip = el('div', `studio-smart-chip${item.kind === 'off' ? ' is-off' : (item.status === 'tentative' ? ' is-tentative' : '')}`);
    const dateSpan = el('strong', '', `${item.date.slice(5).replace('-', '/')}(${item.weekday})`);
    const isOff = item.kind === 'off';
    const titleSpan = el('span', 'studio-smart-title', isOff ? item.title.replace('휴방', '').trim() : item.title);
    titleSpan.title = item.title;
    chip.append(dateSpan, titleSpan);
    if (!isOff) {
      const time = el('input', 'studio-smart-time');
      time.type = 'time';
      time.value = item.time || '';
      time.ariaLabel = dateSpan.textContent + ' 시작 시간 (선택)';
      time.addEventListener('input', () => {
        if (!time.validity.valid) return;
        item.time = time.value || null;
        item.startAt = item.time ? item.date + 'T' + item.time + ':00+09:00' : null;
        syncSmartInput(item);
      });
      chip.append(time);
    }
    const status = el('select', 'studio-smart-status');
    status.ariaLabel = dateSpan.textContent + ' 방송 상태';
    status.add(new Option('확정', 'confirmed'));
    status.add(new Option('미확정', 'tentative'));
    status.add(new Option('휴방', 'off'));
    if (isOff && item.status === 'tentative') status.add(new Option('휴방 미확정', 'off-tentative'));
    status.value = !isOff ? item.status : item.status === 'tentative' ? 'off-tentative' : 'off';
    status.addEventListener('change', () => {
      if (status.value === 'off') {
        if (!isOff) {
          const { title, time, startAt, gameName } = item;
          smartBroadcastDrafts.set(item, { title, time, startAt, gameName });
          Object.assign(item, { kind: 'off', title: '휴방', time: null, startAt: null, gameName: '' });
        }
        item.status = 'confirmed';
      } else {
        if (isOff) {
          const saved = smartBroadcastDrafts.get(item);
          Object.assign(item, saved || { title: '방송', time: null, startAt: null, gameName: '' });
          smartBroadcastDrafts.delete(item);
        }
        item.kind = 'broadcast';
        item.status = status.value;
      }
      syncSmartInput(item);
      renderSmartPreview();
      strip.children[idx]?.querySelector('.studio-smart-status')?.focus();
    });
    const rmBtn = el('button', 'studio-mini-pill-btn', '✕');
    rmBtn.type = 'button';
    rmBtn.ariaLabel = `${dateSpan.textContent} ${item.title} 등록에서 제외`;
    rmBtn.addEventListener('click', () => {
      smartDraftItems.splice(idx, 1);
      // A bare weekday was relative to the previous entry. Keep its displayed
      // date when that anchor is removed, preserving the rest of the text.
      const nextItem = smartDraftItems[idx];
      if (nextItem) {
        nextItem.sourceText = nextItem.sourceText.replace(
          /^(?:\[\s*[월화수목금토일](?:요일)?\s*\]|[월화수목금토일](?:요일)?(?=\s|:|-|$))/,
          nextItem.date,
        );
      }
      syncSmartInput();
      renderSmartPreview();
      const next = strip.children[idx] || strip.lastElementChild;
      (next?.lastElementChild || $('#smart-schedule-input')).focus();
    });
    chip.append(status, rmBtn);
    strip.append(chip);
  });
}

async function submitSmartBatch() {
  const applyBtn = $('#smart-schedule-apply');
  if (!smartDraftItems.length || applyBtn.disabled) return;
  const input = $('#smart-schedule-input');
  const preview = $('#smart-preview-strip');
  const invalidTime = preview.querySelector('input:invalid');
  if (invalidTime && !invalidTime.reportValidity()) return;
  const restoreFocus = document.activeElement === applyBtn;
  applyBtn.disabled = true;
  applyBtn.textContent = '등록 중…';
  input.readOnly = true;
  preview.inert = true;
  try {
    const result = await studioClient.mutate('plan/batch-upsert', { items: smartDraftItems, publish: true });
    const count = (result.addedCount || 0) + (result.updatedCount || 0);
    input.value = unresolvedScheduleText.join(', ');
    smartDraftItems = [];
    renderSmartPreview();
    notifyStudioMutated();
    try {
      await loadAll();
      setStatus(`일정 ${count}건을 등록했습니다.`);
    } catch {
      setStatus(`일정 ${count}건을 등록했습니다. 목록을 새로고침해 반영을 확인해 주세요.`, true);
    }
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    input.readOnly = false;
    preview.inert = false;
    applyBtn.disabled = false;
    renderSmartPreview();
    if (restoreFocus && (document.activeElement === document.body || document.activeElement === applyBtn) && studioTab === 'plans') {
      (applyBtn.hidden ? input : applyBtn).focus();
    }
  }
}

$('#smart-schedule-input')?.addEventListener('input', (e) => {
  const val = e.target.value;
  const { items, unresolved } = previewSmartSchedule(val, {
    baseDate: kstToday(),
    knownGames: knownGamesList(),
  });
  smartDraftItems = items;
  unresolvedScheduleText = unresolved;
  renderSmartPreview();
});

$('#smart-schedule-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    if (smartDraftItems.length && !unresolvedScheduleText.length) void submitSmartBatch();
  }
});

$('#smart-schedule-apply')?.addEventListener('click', () => void submitSmartBatch());

const quickPlan = mountQuickPlan({
  getEntries: (date) => renderedPlans?.entriesByDate.get(date) || [],
  save: ({ date, title, time, status }) => studioClient.mutate('plan/upsert', {
    date,
    title,
    time: status === 'rest' ? null : (time || null),
    kind: status === 'rest' ? 'off' : 'broadcast',
    status: status === 'rest' ? 'confirmed' : status,
    publish: true,
  }),
  onFullEdit: ({ date, title, time, status }) => {
    openEventDialog(date);
    const form = $('#event-form');
    form.elements.kind.value = status === 'rest' ? 'off' : 'broadcast';
    form.elements.status.value = status === 'rest' ? 'confirmed' : status;
    form.elements.title.value = status === 'rest' && title === '휴방' ? '' : title;
    form.elements.time.value = time || '';
    updateEventFields();
    quickDraftDate = date;
    editorBaselines.set(form, editorState(form));
  },
  onSaved: async () => {
    notifyStudioMutated();
    try {
      await loadAll();
      setStatus('일정을 등록했습니다.');
    } catch {
      setStatus('일정을 등록했습니다. 목록을 새로고침해 반영을 확인해 주세요.', true);
    }
  },
});

async function runQuickMutate(payload, successMsg) {
  try {
    const res = await studioFetch('studio/plan/quick-mutate', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    notifyStudioMutated();
    await loadAll();
    const undoAction = res.previousEvent && !payload.clone
      ? async () => {
          await studioFetch('studio/plan/quick-mutate', {
            method: 'POST',
            body: JSON.stringify({
              id: res.previousEvent.id,
              targetDate: res.previousEvent.date,
              status: res.previousEvent.status,
              kind: res.previousEvent.kind,
              publish: true,
            }),
          });
          notifyStudioMutated();
          await loadAll();
          setStatus('방금 변경한 일정을 원래대로 되돌렸습니다.');
        }
      : null;
    setStatus(successMsg, false, undoAction);
  } catch (err) {
    setStatus(err.message, true);
  }
}

function monthEntry(date, entry) {
  const item = el('button', 'studio-entry');
  item.type = 'button';
  const clock = el('span', 'entry-clock', entry.timeLabel.replace('시간 미정', '미정'));
  const label = [date, entry.timeLabel];
  if (entry.record) {
    item.classList.add('studio-day-record');
    item.dataset.editorTrigger = 'month-record:' + entry.recordKey;
    // Use the compact label on narrow screens. Keep the exact time in the accessible name.
    clock.replaceChildren(el('span', 'entry-record-long', entry.timeLabel), el('span', 'entry-record-short', '기록'));
  } else {
    item.dataset.eventId = entry.eventId;
    item.dataset.editorTrigger = 'calendar:' + entry.eventId;
    item.classList.add(entry.tentative ? 'tentative' : 'confirmed');
    label.push(entry.tentative ? '미확정' : '확정');
    if (entry.off) item.classList.add('off');
    if (entry.tentative) clock.append(el('span', 'entry-pending', '미확정'));
    item.draggable = true;
    item.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData('text/dayline-event-id', entry.eventId);
      ev.dataTransfer.effectAllowed = 'copyMove';
    });
  }
  if (entry.cardTitle && entry.cardTitle !== entry.title) label.push(entry.cardTitle);
  if (entry.title !== entry.timeLabel) label.push(entry.title);
  item.title = label.join(' · ');
  item.setAttribute('aria-label', item.title + ' 수정');
  item.append(clock);
  if (!entry.off) item.append(el('span', 'entry-title', entry.cardTitle || entry.title));
  item.addEventListener('click', entry.edit);
  return item;
}

function appendDayEntries(cell, date, entries, expanded) {
  const items = entries.map(entry => monthEntry(date, entry));
  if (items.length === 1 && !entries[0].off && !entries[0].record) items[0].classList.add('solo-plan');
  cell.append(...items);
  if (items.length <= 2) return;

  // In a compact cell the second slot holds the disclosure instead of a second event.
  const more = el('button', 'studio-more');
  more.type = 'button';
  const wideCount = el('span', 'more-wide', '+' + (items.length - 2));
  const compactCount = el('span', 'more-compact', '+' + (items.length - 1));
  function toggle(open) {
    cell.classList.toggle('is-expanded', open);
    if (open) more.textContent = '접기';
    else more.replaceChildren(wideCount, compactCount);
    more.setAttribute('aria-label', date + (open ? ' 접기' : ' 전체 ' + items.length + '건 보기'));
    more.setAttribute('aria-expanded', String(open));
  }
  more.addEventListener('click', (ev) => {
    const open = !cell.classList.contains('is-expanded');
    const firstHidden = (open && ev.detail === 0) ? items.find(item => !item.getClientRects().length) : null;
    toggle(open);
    firstHidden?.focus();
  });
  toggle(expanded);
  cell.append(more);
}

function renderPlans() {
  if (!overview) return;
  const sched = overview.scheduleState?.published || overview.scheduleState?.draft || { events: [] };
  const month = $('#plan-month').value;
  const today = kstToday();
  $('.studio-smart-input-row label').textContent = month && !today.startsWith(month)
    ? '한 줄 일정 추가 · 요일은 오늘 기준' : '한 줄 일정 추가';
  if (renderedPlans?.overview === overview && renderedPlans.month === month && renderedPlans.today === today) return;
  const calTarget = $('#manager-calendar');
  // Reuse the month shell without creating viewer artwork for every editable item.
  const expanded = new Set([...calTarget.querySelectorAll('.calendar-day.is-expanded')].map(day => day.dataset.date));
  renderSchedule(calTarget, null, { decorations: sched.decorations }, month);
  setScheduleEventArtwork(sched.events || []);
  const note = $('#studio-month-note');
  const decoration = calTarget.querySelector('.month-decoration');
  note.hidden = !decoration;
  if (decoration) {
    const title = decoration.querySelector('p').textContent;
    note.replaceChildren(el('span', '', title));
    const image = decoration.querySelector('img');
    if (image) note.prepend(image);
    note.title = title + ' · 이 달 꾸미기';
    decoration.remove();
  } else {
    note.replaceChildren();
  }

  const events = (sched.events || []).filter((event) => String(event.date || '').startsWith(month))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.startAt || '미정').localeCompare(b.startAt || '미정'));
  const entriesByDate = new Map();
  function addEntry(date, entry) {
    if (!entriesByDate.has(date)) entriesByDate.set(date, []);
    entriesByDate.get(date).push(entry);
  }
  for (const event of events) {
    const off = eventKind(event) === 'off';
    addEntry(event.date, {
      eventId: event.id,
      off,
      tentative: event.status === 'tentative',
      title: event.title || event.visual?.displayName || '방송 일정',
      cardTitle: event.visual?.displayName,
      timeLabel: off ? '휴방' : (event.startAt?.slice(11, 16) || '시간 미정'),
      starts: event.startAt || '9999',
      edit: () => openEventDialog(event.date, event.id),
    });
  }
  for (const record of overview.broadcasts || []) {
    if (!record.date?.startsWith(month) || record.withdrawn) continue;
    addEntry(record.date, {
      title: record.displayTitle || record.title || '방송 기록',
      timeLabel: [record.startAt?.slice(11, 16), '기록'].filter(Boolean).join(' · '),
      starts: record.startAt || '9999',
      record: true,
      recordKey: record.source + ':' + record.id,
      edit: () => openRecordDialog(record.date, record),
    });
  }

  const datalist = $('#studio-game-list');
  if (datalist && renderedPlans?.overview !== overview) {
    datalist.replaceChildren(...knownGamesList().map((g) => {
      const o = el('option');
      o.value = g;
      return o;
    }));
  }

  calTarget.querySelectorAll('.calendar-day').forEach((cell) => {
    const dateStr = cell.dataset.date;
    const num = cell.querySelector('.day-number');
    if (num) {
      const addBtn = el('button', 'day-number day-add', num.textContent);
      addBtn.type = 'button';
      addBtn.dataset.editorTrigger = `day:${dateStr}`;
      const entries = entriesByDate.get(dateStr) || [];
      entries.sort((a, b) => a.starts.localeCompare(b.starts));
      addBtn.setAttribute('aria-label', entries.length
        ? `${dateStr} 일정·기록 ${entries.length}건 보기 및 추가` : `${dateStr} 빠른 일정 추가`);
      addBtn.setAttribute('aria-haspopup', 'dialog');
      addBtn.setAttribute('aria-controls', 'quick-plan-popover');
      cell.classList.add('studio-editable-day');
      if (dateStr === today) addBtn.setAttribute('aria-current', 'date');
      if (!entries.length) {
        cell.classList.add('quick-add-cell');
        addBtn.classList.add('quick-add-anchor');
        addBtn.replaceChildren(el('span', 'quick-add-date-number', num.textContent));
      }
      cell.replaceChildren(addBtn);
      appendDayEntries(cell, dateStr, entries, expanded.has(dateStr));
      addBtn.addEventListener('click', () => quickPlan.open(dateStr, addBtn));
      cell.addEventListener('click', (e) => {
        if (e.target !== cell) return;
        addBtn.focus({ preventScroll: true });
        quickPlan.open(dateStr, addBtn);
      });
    }

    cell.addEventListener('dragover', (ev) => {
      if (!ev.dataTransfer?.types?.includes('text/dayline-event-id')) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = ev.altKey || ev.ctrlKey ? 'copy' : 'move';
      cell.classList.add('is-drop-target');
    });
    cell.addEventListener('dragleave', () => cell.classList.remove('is-drop-target'));
    cell.addEventListener('drop', (ev) => {
      cell.classList.remove('is-drop-target');
      const eventId = ev.dataTransfer?.getData('text/dayline-event-id');
      if (!eventId || !dateStr) return;
      ev.preventDefault();
      const clone = Boolean(ev.altKey || ev.ctrlKey);
      void runQuickMutate(
        { id: eventId, targetDate: dateStr, clone, publish: true },
        clone ? `${dateStr}에 일정을 복제했습니다.` : `일정을 ${dateStr}(으)로 옮겼습니다.`,
      );
    });
  });

  const agenda = $('#manager-agenda');
  const pastOpen = agenda.querySelector('details')?.open || false;
  agenda.replaceChildren();
  const splitPast = month === today.slice(0, 7) && events.some((event) => event.date >= today);
  const highlight = $('#studio-day-preview');
  highlight.hidden = true;
  highlight.onclick = null;
  highlight.replaceChildren();
  const pastItems = el('ol', 'studio-agenda-past');
  for (const ev of events) {
    const li = el('li', 'agenda-item-row');
    const btn = el('button', 'agenda-item');
    btn.type = 'button';
    btn.dataset.editorTrigger = `agenda:${ev.id}`;
    const date = ev.date.slice(5).replace('-', '/');
    const isToday = ev.date === today;
    const weekday = '일월화수목금토'[weekdayIndexOfIso(ev.date)];
    const dateLabel = el('span', 'agenda-date', isToday ? '오늘 ' + date : date + ' (' + weekday + ')');
    if (isToday) dateLabel.setAttribute('aria-current', 'date');
    const off = eventKind(ev) === 'off';
    const clock = off ? '휴방' : (ev.startAt?.slice(11, 16) || '시간 미정');
    const time = el('span', 'agenda-clock', clock);
    if (off || !ev.startAt) time.classList.add('no-clock');
    const summary = el('span', 'agenda-summary');
    if (ev.status === 'tentative') summary.append(el('span', 'agenda-tentative', '미확정'));
    summary.append(el('span', 'agenda-title', ev.visual?.displayName || ev.title));
    btn.append(dateLabel, time, summary);
    // Show the first plan in full even when a busy day leaves room for times only.
    if (highlight.hidden && (!splitPast || ev.date >= today)) {
      highlight.hidden = false;
      highlight.dataset.editorTrigger = 'preview:' + ev.id;
      highlight.append(el('strong', '', (isToday ? '오늘' : date) + ' ' + clock),
        el('span', '', (ev.status === 'tentative' ? '미확정 · ' : '') + (ev.visual?.displayName || ev.title)));
      highlight.onclick = () => openEventDialog(ev.date, ev.id);
    }
    btn.addEventListener('click', () => openEventDialog(null, ev.id));
    li.append(btn);
    (splitPast && ev.date < today ? pastItems : agenda).append(li);
  }
  if (pastItems.childElementCount) {
    const earlier = el('details');
    earlier.open = pastOpen;
    earlier.append(el('summary', '', `지난 일정 ${pastItems.childElementCount}건`), pastItems);
    const row = el('li');
    row.append(earlier);
    agenda.append(row);
  }
  if (!events.length) agenda.append(el('li', 'empty-state', '이 달 일정이 없습니다.'));
  $('#plan-count').textContent = `${events.length}개`;
  renderedPlans = { overview, month, today, entriesByDate };
  quickPlan.restoreAnchor((date) => calTarget.querySelector(`.calendar-day[data-date="${date}"] .day-add`));
}

// ==========================================
// 4. Visual URL Card Linker (#date-links-dialog)
// ==========================================
function renderDateLinksCards() {
  const host = $('#date-links-cards');
  if (!host) return;
  host.replaceChildren();
  if (!dateLinkItems.length) {
    host.append(el('p', 'quiet', '이 날짜에 연결된 영상이나 글이 없습니다.'));
    return;
  }
  const relLabels = { broadcast_edit: '방송 편집본', broadcast_replay: '방송 다시보기', upload: '이날 업로드' };
  dateLinkItems.forEach((link, idx) => {
    const card = el('div', 'studio-link-card');
    if (link.kind === 'cafe') {
      card.append(el('div', 'studio-link-cafe-badge', '카페'));
    } else {
      const thumb = el('img');
      thumb.alt = '';
      thumb.src = link.thumbnailUrl || (link.kind === 'youtube' && link.videoId ? `https://i.ytimg.com/vi/${link.videoId}/hqdefault.jpg` : '../assets/youtube-icon.png');
      card.append(thumb);
    }
    const mid = el('div', 'studio-link-fields');
    const titleIn = el('input');
    titleIn.setAttribute('aria-label', '영상 또는 링크 제목');
    titleIn.value = link.label || '';
    titleIn.maxLength = 80;
    titleIn.placeholder = '영상 또는 링크 제목';
    titleIn.addEventListener('input', () => { link.label = titleIn.value; });
    mid.append(titleIn);
    if (link.kind === 'youtube') {
      const relation = el('select');
      relation.setAttribute('aria-label', '날짜와 영상의 관계');
      for (const [key, label] of Object.entries(relLabels)) relation.append(new Option(label, key));
      relation.value = link.relation || 'broadcast_edit';
      relation.addEventListener('change', () => { link.relation = relation.value; });
      mid.append(relation);
    }
    const rm = el('button', 'secondary', '제거');
    rm.type = 'button';
    rm.addEventListener('click', () => {
      dateLinkItems.splice(idx, 1);
      renderDateLinksCards();
    });
    card.append(mid, rm);
    host.append(card);
  });
}

async function resolveAndPreviewUrl() {
  const input = $('#url-linker-input');
  const rawUrl = (input?.value || '').trim();
  const dt = dateLinksDate;
  const btn = $('#url-linker-resolve');
  if (!rawUrl || !dt || btn.disabled) return;
  const request = ++dateLinkRequest;
  btn.disabled = true;
  $('#date-links-error').textContent = '';
  try {
    const res = await studioFetch('studio/resolve-link', {
      method: 'POST',
      body: JSON.stringify({ url: rawUrl, targetDate: dt }),
    });
    if (request !== dateLinkRequest || !$('#date-links-dialog').open) return;
    if (res?.link) {
      dateLinkItems.push(res.link);
      if (input.value.trim() === rawUrl) input.value = '';
      renderDateLinksCards();
    }
  } catch (err) {
    if (request === dateLinkRequest && $('#date-links-dialog').open) {
      $('#date-links-error').textContent = err.message;
    }
  } finally {
    if (request === dateLinkRequest) btn.disabled = false;
  }
}

$('#url-linker-resolve')?.addEventListener('click', () => void resolveAndPreviewUrl());
$('#url-linker-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    void resolveAndPreviewUrl();
  }
});

// ==========================================
// 5. Top 1-Click Cafe Approval Banner & Tab 5 Automation Hub
// ==========================================
function showCafeProposals() {
  goToStudioTab('plans');
  const review = $('#cafe-pending-banner');
  review.open = true;
  review.querySelector('summary').focus();
}

function updateCafeReviewLink() {
  const button = $('#studio-review-cafe');
  if (!button) return;
  button.hidden = !pendingCafeCandidates.length;
  button.textContent = `일정 제안 ${pendingCafeCandidates.length}건 검토하기`;
}

function renderCafePendingBanner() {
  updateCafeReviewLink();
  const banner = $('#cafe-pending-banner');
  banner.hidden = pendingCafeCandidates.length === 0;
  if (banner.hidden) {
    banner.open = false;
    return;
  }
  $('#cafe-banner-title').textContent = `${pendingCafeCandidates.length}건 확인`;
  const schedule = overview?.scheduleState;
  const events = (schedule?.published || schedule?.draft)?.events || [];
  $('#cafe-banner-list').replaceChildren(...pendingCafeCandidates.map((candidate) => {
    const day = candidate.date.slice(5).replace('-', '/');
    const time = candidate.kind === 'off' ? '휴방' : candidate.time || '시간 미정';
    const item = el('li');
    const content = el('div', 'studio-cafe-candidate');
    content.append(el('strong', '', candidate.title));
    const source = el('div', 'studio-cafe-source');
    if (candidate.sourceAuthor) source.append(el('span', '', candidate.sourceAuthor));
    if (/^https:\/\//i.test(candidate.sourceUrl || '')) {
      const link = el('a', '', '원문 보기');
      link.href = candidate.sourceUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      source.append(link);
    }
    if (source.childElementCount) content.append(source);
    if (candidate.previousTitle || candidate.previousStatus) {
      const previousStatus = candidate.previousStatus === 'tentative' ? '미정'
        : candidate.previousStatus === 'confirmed' ? '확정' : '';
      const previous = [candidate.previousTitle, previousStatus].filter(Boolean).join(' · ');
      content.append(el('small', '', `변경 전 · ${previous}`));
    } else {
      const sameDate = events.filter((event) => event.date === candidate.date);
      if (sameDate.length) content.append(el('small', '', '이날 일정 · ' + sameDate.map((event) => event.title).join(', ')));
    }
    if (candidate.blockedReason) {
      const reason = toKoreanStudioError(candidate.blockedReason, '원문과 이날 일정을 확인해 주세요.');
      content.append(el('small', 'studio-cafe-issue', reason));
    }
    const actions = el('div', 'studio-cafe-actions');
    for (const [apply, label] of [[true, '달력에 반영'], [false, '제외']]) {
      const button = el('button', apply ? 'primary' : 'secondary', label);
      button.type = 'button';
      button.disabled = apply && Boolean(candidate.blockedReason);
      button.setAttribute('aria-label', `${day} ${candidate.title} ${label}`);
      button.addEventListener('click', () => void resolveCafeReview(candidate.candidateId, apply));
      actions.append(button);
    }
    item.append(el('span', 'studio-cafe-date', `${day} · ${time}`), content, actions);
    return item;
  }));
}

async function refreshCafeReview() {
  try {
    const state = await studioFetch('studio/cafe-watch-state');
    pendingCafeCandidates = state.pendingCandidates || [];
    renderCafePendingBanner();
  } catch {
    // Keep the last known proposals visible if the server is temporarily unavailable.
  }
}

async function resolveCafeReview(id, apply) {
  if (!id || reviewingCafe) return;
  reviewingCafe = true;
  const list = $('#cafe-banner-list');
  list.inert = true;
  list.setAttribute('aria-busy', 'true');
  const candidateIds = [id];
  try {
    if (apply) {
      const result = await studioClient.mutate('cafe-apply', { confirmApproved: true, candidateIds, publish: true });
      notifyStudioMutated();
      setStatus(result.appliedCount ? '달력에 일정을 반영했습니다.' : '이미 처리된 일정입니다.');
    } else {
      await studioClient.mutate('cafe-watch-dismiss', { candidateIds });
      setStatus('검토 목록에서 제외했습니다.');
    }
    pendingCafeCandidates = pendingCafeCandidates.filter((candidate) => candidate.candidateId !== id);
    renderCafePendingBanner();
    await refreshCafeReview();
    if (apply) {
      try { await loadAll(); }
      catch { setStatus('반영 여부를 확인하려면 달력을 새로고침해 주세요.', true); }
    }
  } catch (error) {
    await refreshCafeReview();
    setStatus(error.message, true);
  } finally {
    list.inert = false;
    list.removeAttribute('aria-busy');
    reviewingCafe = false;
    if (document.activeElement === document.body && studioTab === 'plans') {
      (list.querySelector('button:not(:disabled)') || $('#smart-schedule-input')).focus();
    }
  }
}

const automationClock = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function automationDate(value) {
  return value && Number.isFinite(Date.parse(value)) ? automationClock.format(new Date(value)) : '기록 없음';
}

function cafeCheckSummary(watch, result) {
  const scanned = result?.scannedArticles ?? watch.lastScannedArticles ?? 0;
  const failed = result?.failedArticles ?? watch.failedArticles ?? 0;
  const reason = result?.reason || watch.lastError || '';
  const status = result?.lastStatus || (result?.blocked ? 'blocked'
    : result?.ok === false || result?.skipped ? 'failed' : watch.lastStatus);
  if (!status || status === 'idle') return { detail: '확인 기록 없음', issue: '' };
  const checked = automationDate(result?.lastCheckedAt || watch.lastCheckedAt);
  const counts = `${scanned}건 확인${failed ? ` · ${failed}건 실패` : ''}`;
  if (status === 'ok' && !failed) return { detail: `마지막 정상 확인 ${checked} · ${counts}`, issue: '' };
  const label = status === 'partial' ? '일부 확인' : status === 'blocked' ? '접근 제한' : '확인 실패';
  const detail = `${label} ${checked} · ${counts} · 마지막 정상 확인 ${automationDate(watch.lastSuccessfulAt)}`;
  let issue;
  if (reason === 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE' || /^CAFE_HTTP_(401|403)$/.test(reason)) {
    issue = '네이버 로그인 창에서 로그인과 카페 가입 상태를 확인한 뒤 다시 시도해 주세요.';
  } else if (reason === 'CAFE_AUTHOR_UNVERIFIED') {
    issue = '글 작성자를 확인하지 못했습니다. 로그인 상태와 작성자 설정을 확인해 주세요.';
  } else if (reason === 'CAFE_PARTIAL_READ' || reason === 'CAFE_READ_FAILED' || /^CAFE_HTTP_\d{3}$/.test(reason)) {
    issue = '읽지 못한 공지가 있습니다. 잠시 후 다시 확인해 주세요.';
  } else {
    issue = toKoreanStudioError(reason, '카페 게시판을 확인하지 못했습니다. 주소와 로그인을 확인해 주세요.');
  }
  return { detail, issue };
}

const aiToolNames = {
  codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity', gemini: 'Gemini CLI',
};

function renderAutomationPanel() {
  const host = $('#automation-panel');
  if (host.querySelector('#studio-status')) setStatus('');
  host.replaceChildren();
  hasUnsavedAutomation = () => false;
  const data = automationOverview;
  if (!data) {
    const retry = el('button', 'secondary', '다시 확인');
    retry.type = 'button';
    retry.addEventListener('click', () => void refreshAutomationPanel());
    host.append(el('p', 'quiet', '자동화 상태를 확인하지 못했습니다.'), retry);
    return;
  }

  const live = data.liveDaemon || {};
  const cafe = data.cafeWatch || {};
  const ai = data.llmDaily || {};
  const wrap = (label, control) => {
    const field = el('label', '', label);
    field.append(control);
    return field;
  };
  const check = (label, value) => {
    const input = el('input');
    input.type = 'checkbox';
    input.checked = Boolean(value);
    const field = el('label', 'studio-auto-check');
    field.append(input, el('span', '', label));
    return { input, field };
  };
  const section = (title, status, description) => {
    const root = el('section', 'studio-auto-card');
    const copy = el('div', 'studio-auto-head');
    const detail = el('p', 'quiet', description);
    const state = el('strong', 'studio-auto-state', status);
    copy.append(el('h3', '', title), state, detail);
    const controls = el('div', 'studio-auto-fields');
    root.append(copy, controls);
    return { root, controls, detail, state };
  };
  const action = (title, run) => {
    const button = el('button', 'secondary', title);
    button.type = 'button';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await run(button); }
      catch (error) { setStatus(error.message, true); }
      finally { button.disabled = false; }
    });
    return button;
  };
  const fieldPair = (...fields) => {
    const pair = el('div', 'studio-auto-field-pair');
    pair.append(...fields);
    return pair;
  };

  const liveStatus = (value) => value.liveActive ? '생방송 중' : value.active ? '최근 감시 신호 확인' : '최근 감시 신호 없음';
  const liveDetail = (value) => value.liveActive && value.liveTitle
    ? value.liveTitle : `마지막 전체 수집 ${automationDate(value.lastSyncAt)}`;
  const liveRow = section('방송 수집', liveStatus(live), liveDetail(live));
  const startup = check(live.startupAvailable === false
    ? 'Windows 위젯 자동 시작을 사용할 수 없습니다' : 'Windows 로그인 시 이 달력 위젯 열기', live.startupEnabled);
  startup.input.disabled = live.startupAvailable === false;
  const liveActions = el('div', 'studio-action-row');
  liveActions.append(action('지금 수집', async () => {
    setStatus('최신 방송·영상을 수집하고 있습니다.');
    const result = await studioClient.mutate('automation/run-now', { target: 'sync' });
    if (result.actionResult?.ok === false || result.actionResult?.skipped) {
      throw new Error(toKoreanStudioError(result.actionResult.reason, '전체 수집을 마치지 못했습니다. 잠시 후 다시 시도해 주세요.'));
    }
    const current = result.status.liveDaemon;
    liveRow.state.textContent = liveStatus(current);
    liveRow.detail.textContent = liveDetail(current);
    try {
      await loadAll();
      setStatus('최신 방송·영상 수집을 마쳤습니다.');
    } catch {
      setStatus('수집을 마쳤습니다. 목록을 새로고침해 반영을 확인해 주세요.', true);
    }
  }), action('✨ AI 활동·스토리 자동 분류', async () => {
    setStatus('대회·서버·합방·같이보기·스토리 활동을 분류하고 있습니다.');
    const result = await studioClient.mutate('automation/run-now', { target: 'auto-curate', llm: 'auto' });
    if (result.actionResult?.ok === false) {
      throw new Error(toKoreanStudioError(result.actionResult.reason, 'AI 활동 자동 분류를 실행하지 못했습니다.'));
    }
    await loadAll().catch(() => {});
    setStatus(result.actionResult?.skipped
      ? '새로 분류할 활동 후보가 없습니다.'
      : `AI 활동·스토리 자동 분류를 완료했습니다. (기간 탐색 이벤트 맵 갱신)`);
  }), action(live.cloudPollerGenerated ? '수집 템플릿 다시 만들기' : '클라우드 수집 템플릿 만들기', async (button) => {
    await studioClient.mutate('automation/run-now', { target: 'poller' });
    button.textContent = '수집 템플릿 다시 만들기';
    setStatus('클라우드 수집 템플릿을 저장했습니다.');
  }));
  liveRow.controls.append(startup.field, liveActions);


  const cafeInterval = cafe.pollIntervalMinutes || 30;
  const cafeSummary = cafeCheckSummary(cafe);
  const cafeRow = section('카페 공지 확인', cafe.enabled ? '자동 확인 설정됨' : '자동 확인 꺼짐', cafeSummary.detail);
  const cafeIssue = el('p', 'studio-cafe-issue', cafeSummary.issue);
  cafeIssue.hidden = !cafeIssue.textContent;
  const reviewCafe = el('button', 'studio-review-link');
  reviewCafe.id = 'studio-review-cafe';
  reviewCafe.type = 'button';
  reviewCafe.addEventListener('click', showCafeProposals);
  cafeRow.detail.after(cafeIssue, reviewCafe);

  const watch = check(`${cafeInterval}분마다 확인`, cafe.enabled);
  const board = el('input');
  board.type = 'url';
  board.value = cafe.noticeBoardUrl || '';
  board.placeholder = 'https://cafe.naver.com/…';
  const author = el('input');
  author.value = cafe.designatedAuthor || '';
  author.placeholder = '네이버 카페에 표시된 닉네임';
  const authorHint = el('p', 'quiet studio-cafe-hint', '닉네임이 정확히 일치한 글을 확인합니다.');
  authorHint.id = 'studio-cafe-author-hint';
  author.setAttribute('aria-describedby', authorHint.id);
  const nickname = el('div', 'studio-cafe-nickname');
  nickname.append(wrap('카페 닉네임', author), authorHint);
  const authorScope = el('fieldset', 'studio-cafe-scope');
  authorScope.append(el('legend', '', '확인할 작성자'));
  const scopeChoice = (label, value, checked) => {
    const field = el('label', 'studio-auto-check');
    const input = el('input');
    input.type = 'radio';
    input.name = 'studio-cafe-author-scope';
    input.value = value;
    input.checked = checked;
    field.append(input, el('span', '', label));
    authorScope.append(field);
    return input;
  };
  scopeChoice('모든 작성자', 'all', !cafe.designatedAuthor);
  const byNickname = scopeChoice('특정 닉네임', 'nickname', Boolean(cafe.designatedAuthor));
  authorScope.append(nickname);
  const scopeFields = el('div', 'studio-cafe-group');
  scopeFields.append(el('h4', '', '확인 범위'), wrap('네이버 카페 공지 게시판 주소', board), authorScope);
  const readCafeScope = () => ({
    noticeBoardUrl: board.value.trim(),
    designatedAuthor: byNickname.checked ? author.value.trim() : '',
  });
  const missingNickname = () => byNickname.checked && !author.value.trim();
  const cafeScopeChanged = () => {
    const scope = readCafeScope();
    return scope.noticeBoardUrl !== (cafe.noticeBoardUrl || '') ||
      scope.designatedAuthor !== (cafe.designatedAuthor || '');
  };

  const cafeCheck = el('div', 'studio-cafe-group studio-cafe-check');
  const cafeGuide = el('p', 'quiet studio-cafe-hint');
  cafeGuide.id = 'studio-cafe-check-guide';
  const syncCafeScope = () => {
    nickname.hidden = !byNickname.checked;
    cafeGuide.textContent = missingNickname() ? '확인할 닉네임을 입력해 주세요.'
      : cafeScopeChanged() ? '바뀐 게시판과 작성자 설정을 저장한 뒤 확인해 주세요.'
      : !cafe.noticeBoardUrl ? '공지 게시판 주소를 저장하면 바로 확인할 수 있습니다.'
      : '날짜·시간 표현으로 일정 후보를 만듭니다. 확인한 후보는 일정 탭에서 검토합니다.';
  };
  scopeFields.addEventListener('input', syncCafeScope);
  syncCafeScope();
  const cafeActions = el('div', 'studio-action-row studio-cafe-actions');
  const checkCafeNow = action('지금 공지 확인', async (button) => {
    if (missingNickname() || cafeScopeChanged() || !cafe.noticeBoardUrl) {
      setStatus(cafeGuide.textContent, true);
      (missingNickname() ? author : cafeScopeChanged() ? save : board).focus();
      return;
    }
    scopeFields.inert = true;
    button.textContent = '확인 중…';
    cafeIssue.hidden = true;
    try {
      const { actionResult, status } = await studioClient.mutate('automation/run-now', { target: 'cafe' });
      if (!actionResult) throw new Error('카페 확인 결과를 받지 못했습니다. 다시 시도해 주세요.');
      const current = status?.cafeWatch || cafe;
      const summary = cafeCheckSummary(current, actionResult);
      pendingCafeCandidates = actionResult.pendingCandidates || current.pendingCandidates || [];
      renderCafePendingBanner();
      cafeRow.detail.textContent = summary.detail;
      if (summary.issue) throw new Error(summary.issue);
      if (pendingCafeCandidates.length) showCafeProposals();
      setStatus(pendingCafeCandidates.length ? '카페 일정 제안을 불러왔습니다.' : '검토할 일정 후보가 없습니다.');
    } catch (error) {
      cafeIssue.textContent = error.message;
      cafeIssue.hidden = false;
      throw error;
    } finally {
      scopeFields.inert = false;
      button.textContent = '지금 공지 확인';
    }
  });
  checkCafeNow.classList.add('studio-cafe-run');
  checkCafeNow.setAttribute('aria-describedby', cafeGuide.id);
  cafeActions.append(checkCafeNow, action(cafe.browserOpen ? '로그인 창 다시 열기' : '네이버 로그인 창 열기', async (button) => {
    await studioClient.mutate('cafe-browser-open', { url: board.value.trim() || 'https://cafe.naver.com/' });
    button.textContent = '로그인 창 다시 열기';
    setStatus('네이버 로그인 창을 열었습니다.');
  }));
  cafeCheck.append(el('h4', '', '확인 방법'), cafeGuide, cafeActions);

  const applyMode = el('select');
  applyMode.append(new Option('검토 후 반영', 'banner_confirm'), new Option('빈 날짜에 자동 반영', 'auto_apply'),
    new Option('빈 날짜 채우기 및 휴방 정정', 'auto_correct'));
  applyMode.value = cafe.applyMode || 'banner_confirm';
  const correctionHint = el('p', 'quiet studio-cafe-hint', '같은 작성자가 원문을 수정해 휴방을 확정하면 자동 등록된 미정 일정만 바꿉니다. 직접 편집한 일정은 검토가 필요합니다.');
  correctionHint.id = 'studio-cafe-correction-hint';
  applyMode.setAttribute('aria-describedby', correctionHint.id);
  const syncCorrectionHint = () => { correctionHint.hidden = applyMode.value !== 'auto_correct'; };
  applyMode.addEventListener('input', syncCorrectionHint);
  syncCorrectionHint();
  const cafeAuto = el('div', 'studio-cafe-group');
  cafeAuto.append(el('h4', '', '자동 확인'), watch.field, wrap('자동 확인 결과 처리', applyMode), correctionHint);
  cafeRow.controls.append(scopeFields, cafeCheck, cafeAuto);
  const registered = ai.osTasksRegistered || [];
  const configured = ai.configuredLlms || [];
  const remaining = overview?.counts?.uncuratedBroadcasts || 0;
  const windowsTools = registered.map((tool) => aiToolNames[tool] || tool);
  const aiRow = section('AI 정리', windowsTools.length ? `Windows에 ${windowsTools.join(', ')} 예약됨` : configured.length ? '설정 파일 준비됨' : '설정 전',
    remaining ? `정리할 방송 ${remaining}건` : '방송 제목과 시리즈, 편집본 연결을 정리합니다.');
  const time = el('input');
  time.type = 'time';
  time.value = ai.dailyTime || '12:00';
  const llm = el('select');
  llm.append(new Option('도구 선택', ''), new Option('모든 도구 (설정 파일만)', 'all'));
  for (const [value, label] of Object.entries(aiToolNames)) llm.append(new Option(label, value));
  // Saving a different tool's configuration file doesn't change the running task.
  const selected = registered.length ? registered : configured;
  const single = selected.length === 1 && Object.hasOwn(aiToolNames, selected[0]);
  const configuredTool = single ? selected[0] :
    !registered.length && configured.length === Object.keys(aiToolNames).length ? 'all' : '';
  llm.value = configuredTool;
  const schedule = check('Windows에서 매일 실행', registered.length > 0);
  aiRow.controls.append(fieldPair(wrap('AI 도구', llm), wrap('시작 시각', time)), schedule.field);

  const rc = data.recapCounts || {};
  const oc = data.counts || overview?.counts || {};
  const bCount = rc.broadcasts ?? oc.totalBroadcasts ?? '?';
  const eCount = rc.edits ?? oc.totalYoutubeVideos ?? '?';
  const aCount = rc.activities ?? oc.totalActivities ?? '?';
  const releaseSummary = `${bCount}회 방송 · ${eCount}편 편집본 · ${aCount}개 활동`;
  const releaseRow = section('🚀 연말결산 공개 준비 & 배포', '배포 전 점검', `현재 집계: ${releaseSummary}. 시청자 화면으로 미리 본 뒤 정적 내보내기로 공개 배포본을 만드세요.`);
  const releaseOut = el('p', 'quiet studio-cafe-hint', '민감한 방송이나 제외할 기록이 있으면 숨김 처리 후 다시 내보내세요.');
  const releaseActions = el('div', 'studio-action-row');
  const previewRecapLink = el('a', 'secondary', '연말결산 미리보기 ↗');
  previewRecapLink.href = '/period/?viewer=1';
  previewRecapLink.target = '_blank';
  previewRecapLink.rel = 'noopener noreferrer';
  releaseActions.append(
    previewRecapLink,
    action('숨길 방송 고르기', () => {
      goToStudioTab('curation');
      const drawer = $('#records-drawer');
      if (drawer) {
        drawer.open = true;
        drawer.scrollIntoView({ block: 'nearest' });
      }
    }),
    action('정적 공개본 내보내기', async (button) => {
      button.textContent = '내보내는 중…';
      setStatus('연말결산 정적 공개본(public-export)을 생성하고 있습니다...');
      try {
        const res = await studioClient.mutate('export-static', {});
        const c = res?.counts || {};
        const countText = (c.broadcasts != null)
          ? ` (방송 ${c.broadcasts} · 편집본 ${c.edits ?? 0} · 활동 ${c.activities ?? 0})`
          : '';
        if (c.broadcasts != null) {
          releaseRow.detail.textContent = `현재 집계: ${c.broadcasts}회 방송 · ${c.edits ?? 0}편 편집본 · ${c.activities ?? 0}개 활동. 시청자 화면으로 미리 본 뒤 정적 내보내기로 공개 배포본을 만드세요.`;
        }
        releaseRow.state.textContent = '내보내기 완료';
        releaseOut.textContent = `저장 위치: ${res?.outDir || 'public-export'}${countText} — GitHub Pages / Cloudflare Pages에 바로 배포할 수 있습니다.`;
        setStatus(`정적 공개본 내보내기를 완료했습니다.${countText}`);
      } finally {
        button.textContent = '정적 공개본 내보내기';
      }
    }),
  );
  releaseRow.controls.append(releaseOut, releaseActions);

  const rows = el('form', 'studio-auto-grid');
  rows.append(releaseRow.root, liveRow.root, cafeRow.root, aiRow.root);
  const saveBar = el('div', 'studio-action-row studio-auto-save');
  const readPatch = () => {
    const patch = { configureLlm: false };
    if (startup.input.checked !== Boolean(live.startupEnabled)) patch.startupEnabled = startup.input.checked;
    const nextCafe = { enabled: watch.input.checked, ...readCafeScope(), applyMode: applyMode.value, pollIntervalMinutes: cafeInterval };
    if (nextCafe.enabled !== Boolean(cafe.enabled) || nextCafe.noticeBoardUrl !== (cafe.noticeBoardUrl || '') ||
        nextCafe.designatedAuthor !== (cafe.designatedAuthor || '') || nextCafe.applyMode !== (cafe.applyMode || 'banner_confirm')) patch.cafe = nextCafe;
    const enabled = schedule.input.checked;
    const taskChanged = enabled !== Boolean(registered.length);
    const toolChanged = llm.value !== configuredTool || time.value !== (ai.dailyTime || '12:00');
    if (toolChanged || (taskChanged && enabled)) {
      patch.configureLlm = true;
      patch.llm = llm.value;
      patch.dailyTime = time.value;
    }
    if (taskChanged || (toolChanged && enabled)) patch.windowsScheduleEnabled = enabled;
    return patch;
  };
  hasUnsavedAutomation = () => missingNickname() || Object.keys(readPatch()).length > 1;
  const save = el('button', 'primary', '설정 저장');
  save.type = 'submit';
  const discard = el('button', 'secondary', '변경 취소');
  discard.type = 'button';
  const defaults = Array.from(rows.querySelectorAll('input, select'), (control) => {
    const property = control.matches('input[type="radio"], input[type="checkbox"]') ? 'checked' : 'value';
    return { control, property, value: control[property] };
  });
  const syncSaveBar = () => {
    save.disabled = !hasUnsavedAutomation();
    saveBar.hidden = save.disabled;
  };
  discard.addEventListener('click', () => {
    const changed = defaults.filter(({ control, property, value }) => control[property] !== value);
    for (const { control, property, value } of changed) control[property] = value;
    syncCafeScope();
    syncCorrectionHint();
    syncSaveBar();
    const firstVisible = changed.find(({ control }) => control.getClientRects().length);
    firstVisible?.control.focus();
    setStatus('변경을 취소했습니다.');
  });
  rows.addEventListener('input', () => {
    if (saveBar.querySelector('#studio-status')) setStatus('');
    syncSaveBar();
  });
  syncSaveBar();
  rows.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled || rows.getAttribute('aria-busy') === 'true') return;
    const patch = readPatch();
    if (patch.configureLlm && (!patch.llm || !patch.dailyTime)) {
      (patch.llm ? time : llm).focus();
      setStatus('실행할 AI 도구와 시각을 선택해 주세요.', true);
      return;
    }
    if (patch.windowsScheduleEnabled && !['codex', 'claude', 'gemini'].includes(patch.llm)) {
      llm.focus();
      setStatus('Windows 예약에는 Codex, Claude Code, Gemini CLI 중 하나를 선택해 주세요.', true);
      return;
    }
    if (missingNickname()) {
      author.focus();
      setStatus('확인할 카페 닉네임을 입력해 주세요.', true);
      return;
    }
    if (patch.cafe?.enabled && !patch.cafe.noticeBoardUrl) {
      board.focus();
      setStatus('자동 확인에 사용할 게시판 주소를 입력해 주세요.', true);
      return;
    }
    const cards = [...rows.querySelectorAll('.studio-auto-card')];
    rows.setAttribute('aria-busy', 'true');
    cards.forEach((card) => { card.inert = true; });
    save.setAttribute('aria-disabled', 'true');
    discard.disabled = true;
    save.textContent = '저장 중…';
    try {
      automationOverview = await studioClient.mutate('automation/save', patch);
      const restoreFocus = document.activeElement === save;
      renderAutomationPanel();
      if (restoreFocus && !host.hidden) {
        host.tabIndex = -1;
        host.focus({ preventScroll: true });
      }
      setStatus('변경한 자동화 설정을 저장했습니다.');
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      rows.removeAttribute('aria-busy');
      cards.forEach((card) => { card.inert = false; });
      save.removeAttribute('aria-disabled');
      discard.disabled = false;
      save.textContent = '설정 저장';
    }
  });
  saveBar.append(el('span', 'studio-auto-unsaved', '저장 전 변경'), discard, save);
  rows.append(saveBar);
  if (automationOverview?.chzzkOnlyMatchChoice) {
    const ch = automationOverview.chzzkOnlyMatchChoice;
    const notice = el('div', 'studio-auto-card');
    notice.setAttribute('role', 'note');
    notice.append(
      el('strong', '', '치지직 다시보기 전용 채널 · 매칭 모드 안내'),
      el('p', 'quiet', ch.warningKo || ''),
      el('p', 'quiet', `재생 가능 VOD ${ch.playableChzzkVodCount ?? 0}편 (유력 후보 ${ch.nominatedPlayableCount ?? 0}편) · 만료·미보관 ${ch.expiredOrMissingVodCount ?? 0}편 · 19+ ${ch.adultVodCount ?? 0}편 · 기본 권장: record_ai`),
    );
    host.append(notice);
  }
  host.append(rows);
  updateCafeReviewLink();
}

function refreshAutomationPanel() {
  if (automationRead) return automationRead;
  const panel = $('#automation-panel');
  panel.setAttribute('aria-busy', 'true');
  if (!automationOverview) panel.replaceChildren(el('p', 'quiet', '자동화 상태를 확인하는 중입니다.'));
  automationRead = studioFetch('studio/automation/status?includeCounts=0').then((data) => {
    automationOverview = data;
  }).catch(() => {
    automationOverview = null;
  }).then(renderAutomationPanel).finally(() => {
    panel.removeAttribute('aria-busy');
    automationRead = null;
  });
  return automationRead;
}

// ==========================================
// 6. Existing Record / Detail Dialog Handlers
// ==========================================
function renderRecordsTab() {
  if (!overview || !$('#records-drawer').open || studioTab !== 'curation') return;
  const list = $('#record-list');
  list.replaceChildren();
  const month = $('#record-month').value;
  const q = $('#record-search').value.trim().toLowerCase();
  const items = (overview.broadcasts || []).filter((b) => (
    (!month || String(b.date || '').startsWith(month))
    && (!q || `${b.date} ${b.title} ${b.displayTitle} ${b.category}`.toLowerCase().includes(q))
  ));
  for (const rec of items) {
    const li = el('li');
    const btn = el('button', 'agenda-item record-agenda-item');
    btn.type = 'button';
    btn.dataset.editorTrigger = `record:${rec.source}:${rec.id}`;
    btn.append(
      el('span', 'agenda-date', `${rec.date} · ${rec.startAt?.slice(11, 16) || ''}–${rec.endAt?.slice(11, 16) || ''}`),
      el('span', 'agenda-title', rec.displayTitle || rec.title),
      el('span', 'quiet', `${rec.category || '카테고리 없음'}${rec.managerLocked ? ' · 수정 고정' : ''}${rec.withdrawn ? ' · 숨김' : ''}`),
    );
    btn.addEventListener('click', () => openRecordDialog(rec.date, rec));
    li.append(btn);
    list.append(li);
  }
  if (!items.length) list.append(el('li', 'empty-state', '해당 조건의 방송기록이 없습니다.'));
}

function updateEventFields() {
  const fields = $('#event-form').elements;
  const isRest = fields.kind.value === 'off';
  $('#event-title-label').textContent = isRest ? '휴방 사유 (선택)' : '일정 제목';
  fields.title.required = !isRest;
  fields.title.placeholder = isRest ? '비워두면 휴방으로 표시됩니다' : '어떤 방송을 하나요?';
  $('#event-time-field').hidden = fields.time.disabled = isRest;
  $('#event-game-field').hidden = fields.gameName.disabled = isRest;
  $('#event-condition-field').hidden = fields.status.value !== 'tentative' && !fields.condition.value;
}

$('#event-form').elements.kind.addEventListener('change', updateEventFields);
$('#event-form').elements.status.addEventListener('change', updateEventFields);

function editorTrigger(key) {
  return key ? $(`[data-editor-trigger="${CSS.escape(key)}"]`) : null;
}

async function commitEditor(form, mutate, message, { button = form.querySelector('button[type="submit"]'), pending = '저장 중…', onSaved } = {}) {
  if (form.getAttribute('aria-busy') === 'true') return;
  const error = form.querySelector('.form-error');
  const fields = form.querySelector('.studio-dialog-fields');
  const idleLabel = button.textContent;
  error.textContent = '';
  form.setAttribute('aria-busy', 'true');
  fields.inert = true;
  button.setAttribute('aria-disabled', 'true');
  button.textContent = pending;
  try {
    await mutate();
  } catch (cause) {
    error.textContent = cause.message;
    return;
  } finally {
    fields.inert = false;
    form.removeAttribute('aria-busy');
    button.removeAttribute('aria-disabled');
    button.textContent = idleLabel;
  }
  onSaved?.();
  form.closest('dialog').close();
  const opener = document.activeElement;
  const tab = studioTab;
  const savedDate = form.id === 'event-form' ? form.elements.date.value : '';
  notifyStudioMutated();
  try {
    await loadAll();
    setStatus(message);
  } catch {
    setStatus(message + ' 목록을 새로고침해 반영을 확인해 주세요.', true);
  } finally {
    if (opener && !opener.isConnected && document.activeElement === document.body && tab === studioTab) {
      const replacement = editorTrigger(opener.dataset.editorTrigger);
      const day = replacement?.closest('.calendar-day')?.querySelector('.day-add')
        || (savedDate && editorTrigger(`day:${savedDate}`));
      const fallback = tab === 'plans' ? $('#add-event') : $('#add-record');
      [replacement, day, fallback].find(target => target && target.getClientRects().length)?.focus();
    }
  }
}

function saveEditor(form, path, payload, message, options) {
  return commitEditor(form, () => studioClient.mutate(path, payload), message, options);
}

function openEventDialog(date = null, id = null) {
  editingEventId = id;
  quickDraftDate = '';
  const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || { events: [] };
  const ev = id ? (sched.events || []).find((x) => x.id === id) : null;
  const form = $('#event-form');
  form.reset();
  $('#event-error').textContent = '';
  $('#event-dialog-title').textContent = ev ? '일정 수정' : '새 일정';
  form.elements.kind.value = ev ? eventKind(ev) : 'broadcast';
  form.elements.title.value = form.elements.kind.value === 'off' && ev.title === '휴방' ? '' : ev?.title || '';
  form.elements.displayName.value = ev?.visual?.displayName || '';
  form.elements.date.value = ev?.date || date || kstToday();
  form.elements.time.value = ev?.startAt?.slice(11, 16) || '';
  form.elements.status.value = ev?.status === 'tentative' ? 'tentative' : 'confirmed';
  form.elements.condition.value = ev?.condition || '';
  form.elements.gameName.value = ev?.gameName || '';
  form.elements.details.value = ev?.details || '';
  $('#event-options').open = Boolean(ev?.visual?.displayName || ev?.details);
  updateEventFields();
  $('#remove-event').hidden = !ev;
  openEditor(form);
  form.elements.title.focus();
}

function addChangeRow(row = {}) {
  const form = $('#record-form');
  const box = el('div', 'change-row studio-record-segment');
  const atIn = el('input');
  atIn.type = 'datetime-local';
  atIn.step = '1';
  atIn.required = true;
  atIn.value = row.at?.slice(0, 19) || form.elements.startAt.value || '';
  const titleIn = el('input');
  titleIn.type = 'text';
  titleIn.required = true;
  titleIn.maxLength = 500;
  titleIn.value = row.title || form.elements.title.value || '';
  const catIn = el('input');
  catIn.type = 'text';
  catIn.maxLength = 120;
  catIn.value = row.category || form.elements.category.value || '';
  const conSel = el('select');
  for (const [k, label] of [['auto', '자동'], ...Object.entries(CONTENT).map(([id, c]) => [id, c.label])]) {
    const opt = el('option', '', label);
    opt.value = k;
    conSel.append(opt);
  }
  conSel.value = row.visual?.content || 'auto';
  const rmBtn = el('button', 'secondary', '구간 삭제');
  rmBtn.type = 'button';
  rmBtn.addEventListener('click', () => box.remove());

  const wrap = (lbl, n) => { const l = el('label', '', lbl); l.append(n); return l; };
  box.append(wrap('구간 시작', atIn), wrap('구간 제목', titleIn), wrap('카테고리', catIn), wrap('콘텐츠', conSel), rmBtn);
  atIn.name = 'changeAt';
  titleIn.name = 'changeTitle';
  catIn.name = 'changeCategory';
  conSel.name = 'changeContent';
  $('#change-rows').append(box);
  return atIn;
}

function openRecordDialog(date = null, rec = null) {
  editingRecord = rec;
  const form = $('#record-form');
  form.reset();
  $('#record-error').textContent = '';
  $('#record-title').textContent = rec ? '방송기록 수정' : '지난 방송 추가';
  const d = rec?.date || date || kstToday();
  form.elements.title.value = rec?.title || '';
  form.elements.displayName.value = rec?.displayTitle || rec?.visual?.displayName || '';
  form.elements.startAt.value = rec?.startAt?.slice(0, 19) || `${d}T19:00:00`;
  form.elements.endAt.value = rec?.endAt?.slice(0, 19) || `${d}T23:00:00`;
  form.elements.category.value = rec?.category || '';
  form.elements.managerLocked.checked = Boolean(rec?.managerLocked);
  form.elements.withdrawn.checked = Boolean(rec?.withdrawn);
  $('#change-rows').replaceChildren();
  (rec?.changes || []).forEach(addChangeRow);
  $('#record-changes').open = Boolean(rec?.changes?.length);
  const remove = $('#delete-record');
  remove.hidden = !rec;
  remove.textContent = canDeleteRecord(rec) ? '기록 삭제' : '기록 숨기기';
  openEditor(form);
  form.elements.title.focus();
}

$('#add-change').addEventListener('click', () => addChangeRow().focus());
$('#add-event').addEventListener('click', () => {
  const displayedMonth = $('#plan-month').value;
  const today = kstToday();
  openEventDialog(!displayedMonth || displayedMonth === today.slice(0, 7) ? today : displayedMonth + '-01');
});
$('#add-record').addEventListener('click', () => openRecordDialog(kstToday()));

$('#event-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const fields = form.elements;
  const isRest = fields.kind.value === 'off';
  const registeredDraft = !editingEventId && fields.date.value === quickDraftDate ? quickDraftDate : '';
  void saveEditor(form, 'plan/upsert', {
    ...(editingEventId ? { id: editingEventId } : {}),
    kind: fields.kind.value,
    title: isRest ? fields.title.value.trim() || '휴방' : fields.title.value,
    displayName: fields.displayName.value,
    date: fields.date.value,
    time: isRest ? null : (fields.time.value || null),
    status: fields.status.value,
    condition: fields.condition.value,
    gameName: isRest ? '' : fields.gameName.value,
    details: fields.details.value,
    publish: true,
  }, '일정을 저장했습니다.', {
    onSaved: registeredDraft ? () => quickPlan.discardDraft(registeredDraft) : undefined,
  });
});

$('#remove-event').addEventListener('click', (event) => {
  const form = $('#event-form');
  if (!editingEventId || form.getAttribute('aria-busy') === 'true' ||
      !window.confirm('이 일정을 삭제할까요?')) return;
  void saveEditor(form, 'plan/remove', { id: editingEventId, publish: true }, '일정을 삭제했습니다.',
    { button: event.currentTarget, pending: '삭제 중…' });
});

$('#open-skin-tuner')?.addEventListener('click', () => {
  goToStudioTab('artwork');
  curationUi.focusSkinTuner?.();
});

$('#edit-notice').addEventListener('click', () => {
  const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || {};
  const form = $('#notice-form');
  form.elements.streamer.value = sched.streamer || 'Creator';
  form.elements.notice.value = sched.notice || '';
  if (form.elements.inferredRestMode) {
    form.elements.inferredRestMode.value = sched.inferredRestMode === 'likely_rest' ? 'likely_rest' : 'rest';
  }
  $('#notice-error').textContent = '';
  openEditor(form);
});

$('#notice-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  void saveEditor(form, 'schedule/meta', {
    streamer: form.elements.streamer.value,
    notice: form.elements.notice.value,
    ...(form.elements.inferredRestMode ? { inferredRestMode: form.elements.inferredRestMode.value } : {}),
    publish: true,
  }, '채널 안내를 저장했습니다.');
});

$('#studio-month-note').addEventListener('click', () => $('#decorate-month').click());
$('#decorate-month').addEventListener('click', () => {
  const month = $('#plan-month').value;
  const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || {};
  const d = sched.decorations?.[month] || {};
  const form = $('#decoration-form');
  form.reset();
  form.elements.month.value = month;
  form.elements.title.value = d.title || '';
  form.elements.theme.value = d.theme || 'orange';
  $('#decoration-error').textContent = '';
  openEditor(form);
});

$('#decoration-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const { month, title, theme, imageFile } = form.elements;
  const decoration = { month: month.value, title: title.value, theme: theme.value };
  const file = imageFile.files?.[0];
  const saved = (overview?.scheduleState?.published || overview?.scheduleState?.draft)?.decorations?.[decoration.month];
  void commitEditor(form, async () => {
    const imageId = file ? (await uploadLocalImage(file)).imageId : saved?.imageId || '';
    await studioClient.mutate('schedule/meta', { decoration: { ...decoration, imageId }, publish: true });
  }, '이 달 꾸미기를 저장했습니다.');
});

$('#remove-decoration').addEventListener('click', (event) => {
  const form = $('#decoration-form');
  if (form.getAttribute('aria-busy') === 'true' || !form.reportValidity() ||
      !window.confirm(`${form.elements.month.value} 달력 꾸미기를 삭제할까요?`)) return;
  void saveEditor(form, 'schedule/meta', { decoration: { month: form.elements.month.value, remove: true }, publish: true },
    '이 달 꾸미기를 삭제했습니다.', { button: event.currentTarget, pending: '삭제 중…' });
});

function loadDateLinks(date) {
  dateLinkRequest += 1;
  $('#url-linker-resolve').disabled = false;
  dateLinksDate = date;
  const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || {};
  dateLinkItems = (sched.linksByDate?.[date] || []).map((item) => ({ ...item }));
  dateLinksBaseline = JSON.stringify(dateLinkItems);
  $('#date-links-error').textContent = '';
  renderDateLinksCards();
}

$('#edit-date-links').addEventListener('click', () => {
  const today = kstToday();
  $('#date-links-form').elements.date.value = today;
  $('#url-linker-input').value = '';
  loadDateLinks(today);
  openEditor($('#date-links-form'));
});

$('#date-links-form').elements.date.addEventListener('change', (event) => {
  const field = event.target;
  if (JSON.stringify(dateLinkItems) !== dateLinksBaseline) {
    field.value = dateLinksDate;
    $('#date-links-error').textContent = '이 날짜의 링크 변경을 먼저 저장해 주세요.';
    return;
  }
  loadDateLinks(field.value);
});

$('#date-links-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const dt = dateLinksDate;
  const resolve = $('#url-linker-resolve');
  if (resolve.disabled) {
    $('#date-links-error').textContent = '링크 확인이 끝나면 저장해 주세요.';
    return;
  }
  if ($('#url-linker-input').value.trim()) {
    $('#date-links-error').textContent = '입력한 링크를 불러온 뒤 저장해 주세요.';
    resolve.focus();
    return;
  }
  const links = dateLinkItems.map((l) => ({
    kind: l.kind,
    url: l.url,
    ...(l.label ? { label: String(l.label).trim().slice(0, 80) } : {}),
    ...(l.kind === 'youtube' && l.relation ? { relation: l.relation } : {}),
    ...(l.kind === 'youtube' && l.publishedOn ? { publishedOn: l.publishedOn } : {}),
  }));
  void saveEditor(form, 'schedule/meta', { linksByDate: { [dt]: links }, publish: true },
    dt + ' 날짜별 영상·링크를 저장했습니다.');
});

$('#record-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const fields = form.elements;
  const ts = (value) => (value.length === 16 ? value + ':00' : value) + '+09:00';
  const startAt = ts(fields.startAt.value);
  const endAt = ts(fields.endAt.value);
  if (!(Date.parse(startAt) < Date.parse(endAt))) {
    $('#record-error').textContent = '방송 종료 시간은 시작 시간보다 늦어야 합니다.';
    fields.endAt.focus();
    return;
  }

  const changes = [...$('#change-rows').children].map((row) => ({
    at: ts(row.querySelector('[name=changeAt]').value),
    title: row.querySelector('[name=changeTitle]').value.trim(),
    category: row.querySelector('[name=changeCategory]').value.trim(),
    visual: { content: row.querySelector('[name=changeContent]').value },
  }));
  void saveEditor(form, 'record/upsert', {
    ...(editingRecord ? { existingSource: editingRecord.source, existingId: editingRecord.id, source: editingRecord.source } : { source: 'manual' }),
    startAt,
    endAt,
    title: fields.title.value,
    displayName: fields.displayName.value,
    category: fields.category.value,
    changes,
    managerLocked: fields.managerLocked.checked,
    withdrawn: fields.withdrawn.checked,
  }, '방송기록을 저장했습니다.');
});

function canDeleteRecord(record) {
  return record?.source === 'manual' || record?.source === 'csv';
}

$('#delete-record').addEventListener('click', (event) => {
  const form = $('#record-form');
  if (!editingRecord || form.getAttribute('aria-busy') === 'true') return;
  const hardDelete = canDeleteRecord(editingRecord);
  if (!window.confirm(hardDelete ? '이 방송기록을 삭제할까요?' : '이 방송기록을 공개 화면에서 숨길까요?')) return;
  void saveEditor(form, 'record/delete', { source: editingRecord.source, recordId: editingRecord.id, hardDelete },
    hardDelete ? '수동 방송기록을 삭제했습니다.' : '방송기록을 공개 화면에서 숨겼습니다.',
    { button: event.currentTarget, pending: hardDelete ? '삭제 중…' : '숨기는 중…' });
});

function shiftMonthInput(input, delta) {
  const [y, m] = input.value.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  input.value = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  input.dispatchEvent(new Event('change'));
}

$('#plan-month').value = kstToday().slice(0, 7);
$('#record-month').value = kstToday().slice(0, 7);
$('#plan-prev').addEventListener('click', () => shiftMonthInput($('#plan-month'), -1));
$('#plan-next').addEventListener('click', () => shiftMonthInput($('#plan-month'), 1));
const monthViewButtons = document.querySelectorAll('[data-month-view]');
const monthViewKey = 'dayline-studio-month-view';
let preferredMonthView;
try {
  const saved = localStorage.getItem(monthViewKey);
  if (saved === 'calendar' || saved === 'agenda') preferredMonthView = saved;
} catch { /* Use the session preference when storage is unavailable. */ }
function showMonthView() {
  const view = preferredMonthView || 'calendar';
  $('.studio-workspace').dataset.view = view;
  for (const button of monthViewButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.monthView === view));
  }
}
for (const button of monthViewButtons) {
  button.addEventListener('click', () => {
    preferredMonthView = button.dataset.monthView;
    showMonthView();
    try { localStorage.setItem(monthViewKey, preferredMonthView); } catch { /* The choice still applies in this tab. */ }
  });
}
showMonthView();
$('#plan-today').addEventListener('click', () => {
  const today = kstToday();
  $('#plan-month').value = today.slice(0, 7);
  renderPlans();
  const day = $('#manager-calendar [data-date="' + today + '"] .day-add');
  const target = day?.getClientRects().length ? day : $('#manager-agenda [aria-current="date"]')?.closest('button') || $('#manager-agenda');
  if (!target) return;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest' });
});
$('#plan-month').addEventListener('change', renderPlans);
$('#record-prev').addEventListener('click', () => shiftMonthInput($('#record-month'), -1));
$('#record-next').addEventListener('click', () => shiftMonthInput($('#record-month'), 1));
$('#record-month').addEventListener('change', renderRecordsTab);
$('#record-search').addEventListener('input', renderRecordsTab);
$('#records-drawer').addEventListener('toggle', renderRecordsTab);

async function loadAll() {
  const request = ++overviewRead;
  const [session, data] = await Promise.all([studioClient.session(), studioClient.request('overview')]);
  if (request !== overviewRead) return;
  if (session.streamerName) $('#studio-heading-title').textContent = session.streamerName;
  overview = data;
  if (studioTab === 'plans') renderPlans();
  renderRecordsTab();
  await curationUi.useOverview(data);
}

const initialParams = tabFromLocation();
void refreshCafeReview();

loadAll()
  .then(() => {
    if (initialParams.toString() !== new URLSearchParams(location.search).toString()) return;
    const qs = initialParams;
    const qTab = qs.get('tab') || '';
    const qDate = qs.get('date') || '';
    const qEvent = qs.get('event') || '';
    const qBroadcast = qs.get('broadcast') || '';
    if (qBroadcast) {
      curationUi.selectBroadcast(qBroadcast);
    } else if (qEvent) {
      const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || { events: [] };
      const targetEv = (sched.events || []).find((x) => x.id === qEvent);
      if (targetEv) {
        if (targetEv.date) $('#plan-month').value = targetEv.date.slice(0, 7);
        renderPlans();
        openEventDialog(targetEv.date || null, targetEv.id);
      }
    } else if (qDate && /^20\d{2}-\d{2}-\d{2}$/.test(qDate) && (!qTab || qTab === 'plans')) {
      $('#plan-month').value = qDate.slice(0, 7);
      renderPlans();
      const targetCell = document.querySelector(`.calendar-day[data-date="${qDate}"] .day-add`);
      quickPlan.open(qDate, targetCell);
    }
  })
  .catch((err) => setStatus(err?.message || '편집 화면을 불러오지 못했습니다.', true));
