import { formatKstDateLabel } from './kst-date.js';
import { toKoreanStudioError } from './studio-client.js';

const defaultSuggestions = [{ name: '저챗 · 소통', gameName: '' }];
const timeOptions = [
  ['18:00', '18시'], ['19:00', '19시'], ['20:00', '20시'],
  ['21:00', '21시'], ['22:00', '22시'], ['', '미정'],
];

export function mountQuickPlan({ getSuggestions, getEntries, save, onSaved, onFullEdit } = {}) {
  const panel = document.createElement('div');
  panel.id = 'quick-plan-popover';
  panel.setAttribute('popover', 'auto');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'quick-plan-date-label');
  panel.innerHTML = `
    <form id="quick-plan-form">
      <div class="quick-plan-heading">
        <strong id="quick-plan-date-label"></strong>
        <button type="button" data-quick-close aria-label="빠른 일정 등록 닫기">×</button>
      </div>
      <div class="quick-plan-existing" hidden>
        <strong id="quick-existing-label"></strong>
        <div class="quick-plan-entry-list" role="group" aria-labelledby="quick-existing-label"></div>
      </div>
      <label for="quick-plan-title" class="quick-plan-add-label" hidden>같은 날 새 일정</label>
      <input id="quick-plan-title" name="title" aria-label="일정 제목" aria-describedby="quick-plan-error" placeholder="일정 제목을 입력하세요" maxlength="160" required>
      ${getSuggestions ? '<div class="quick-plan-chips" id="quick-game-pills" role="group" aria-label="추천 콘텐츠"></div>' : ''}
      <div id="quick-time-row" class="quick-plan-time">
        <div class="quick-plan-chips" role="group" aria-label="시간 바로 선택">
          ${timeOptions.map(([value, label]) => `<button type="button" data-quick-time="${value}">${label}</button>`).join('')}
        </div>
        <input name="time" type="time" aria-label="시간 직접 입력">
      </div>
      <div class="quick-plan-actions">
        <div class="quick-plan-chips" role="group" aria-label="일정 상태">
          <button type="button" data-quick-status="confirmed">확정</button>
          <button type="button" data-quick-status="tentative">미확정</button>
          <button type="button" data-quick-status="rest">☾ 휴방</button>
        </div>
        <button type="button" data-quick-detail hidden>상세 입력</button>
        <button type="submit" class="quick-plan-save">등록</button>
      </div>
      <p id="quick-plan-error" role="status"></p>
    </form>`;

  const form = panel.querySelector('form');
  const title = form.elements.title;
  const time = form.elements.time;
  const games = panel.querySelector('#quick-game-pills');
  const loading = document.createElement('span');
  loading.textContent = '추천 콘텐츠를 불러오는 중…';
  const timeRow = panel.querySelector('#quick-time-row');
  const feedback = panel.querySelector('#quick-plan-error');
  const submit = form.querySelector('[type="submit"]');
  const detail = form.querySelector('[data-quick-detail]');
  const existing = form.querySelector('.quick-plan-existing');
  const entryList = form.querySelector('.quick-plan-entry-list');
  const addLabel = form.querySelector('.quick-plan-add-label');
  const native = typeof panel.showPopover === 'function';
  const nativeAnchor = native && CSS.supports('position-area: block-end span-inline-end') &&
    CSS.supports('position-try-fallbacks: flip-inline');
  const drafts = new Map();
  const pendingDates = new Set();
  const defaultTime = '19:00';
  let current = null;
  panel.dataset.position = nativeAnchor ? 'anchor' : 'measured';
  if (!native) panel.hidden = true;
  document.body.append(panel);

  function applyPosition() {
    if (!current || nativeAnchor) return;
    const viewport = document.documentElement;
    const gap = 6;
    const inset = 8;
    const bounds = current.anchor.getBoundingClientRect();
    const { width, height } = panel.getBoundingClientRect();
    const roomBelow = viewport.clientHeight - bounds.bottom;
    const above = roomBelow < height + gap + inset && bounds.top > roomBelow;
    const inlineFlip = bounds.left + width > viewport.clientWidth - inset;
    const left = inlineFlip ? bounds.right - width : bounds.left;
    const top = above ? bounds.top - height - gap : bounds.bottom + gap;
    panel.style.left = `${Math.max(inset, Math.min(left, viewport.clientWidth - width - inset))}px`;
    panel.style.top = `${Math.max(inset, Math.min(top, viewport.clientHeight - height - inset))}px`;
  }

  function readDraft() {
    const { status, game } = current;
    return { title: title.value, time: time.value, status, game };
  }

  function clearAnchor(keepDraft = true) {
    if (!current) return;
    const { date } = current;
    if (keepDraft && !pendingDates.has(date)) {
      const draft = readDraft();
      if (draft.title || draft.time !== defaultTime || draft.status !== 'confirmed' || draft.game) {
        drafts.set(date, { ...draft, failure: drafts.get(date)?.failure });
      } else drafts.delete(date);
    }
    current.anchor.removeAttribute('data-quick-open');
    current.anchor.setAttribute('aria-expanded', 'false');
    current = null;
  }

  function close({ restoreFocus = false, keepDraft = true } = {}) {
    const anchor = current?.anchor;
    if (!keepDraft && current) drafts.delete(current.date);
    clearAnchor(keepDraft);
    if (native) panel.hidePopover();
    else panel.hidden = true;
    if (restoreFocus) anchor?.focus({ preventScroll: true });
  }

  function restoreAnchor(findAnchor) {
    if (!current) return;
    const anchor = findAnchor(current.date);
    if (!anchor) {
      close();
      return;
    }
    if (current.anchor === anchor) return;
    current.anchor.removeAttribute('data-quick-open');
    current.anchor.setAttribute('aria-expanded', 'false');
    current.anchor = anchor;
    anchor.setAttribute('data-quick-open', '');
    anchor.setAttribute('aria-expanded', 'true');
    applyPosition();
  }

  function pressed(control, active) {
    control.classList.toggle('is-active', active);
    control.setAttribute('aria-pressed', String(active));
  }

  function sync() {
    if (!current) return;
    const rest = current.status === 'rest';
    const pending = pendingDates.has(current.date);
    form.setAttribute('aria-busy', String(pending));
    title.readOnly = pending;
    title.required = !rest;
    title.setAttribute('aria-label', rest ? '휴방 사유 (선택)' : '일정 제목');
    title.placeholder = rest ? '휴방 사유 (선택)' : '일정 제목을 입력하세요';
    time.disabled = pending || rest;
    for (const button of form.querySelectorAll('button:not([data-quick-close])')) button.disabled = pending;
    submit.textContent = pending ? '저장 중' : existing.hidden ? '등록' : '추가';
    timeRow.hidden = rest;
    for (const button of form.querySelectorAll('[data-quick-status]')) {
      pressed(button, button.dataset.quickStatus === current.status);
    }
    for (const button of form.querySelectorAll('[data-quick-time]')) {
      pressed(button, button.dataset.quickTime === time.value);
    }
    if (games) {
      games.hidden = rest;
      for (const button of games.querySelectorAll('button')) {
        pressed(button, button.textContent === current.game?.name);
      }
    }
    applyPosition();
  }

  function populate(suggestions, opening) {
    if (current !== opening) return;
    const choices = Array.isArray(suggestions) && suggestions.length ? suggestions : defaultSuggestions;
    opening.presetNames = new Set(choices.map(choice => choice.name));
    games.setAttribute('aria-busy', 'false');
    games.replaceChildren(...choices.map((choice) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = choice.name;
      button.title = choice.name;
      button.addEventListener('click', () => {
        const matchesPreset = opening.presetNames.has(title.value.trim());
        opening.game = opening.game?.name === choice.name ? null : choice;
        if (!title.value.trim() || matchesPreset) title.value = opening.game?.name || '';
        sync();
      });
      return button;
    }));
    sync();
  }

  function showEntries(date) {
    const entries = getEntries?.(date) || [];
    existing.hidden = !entries.length;
    addLabel.hidden = !entries.length && !drafts.has(date);
    entryList.replaceChildren();
    if (!entries.length) return;
    existing.querySelector('strong').textContent = `등록된 일정·기록 ${entries.length}건`;
    for (const entry of entries) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('data-quick-entry', '');
      button.title = entry.title;
      for (const text of [entry.timeLabel, entry.title, '수정']) {
        const span = document.createElement('span');
        span.textContent = text;
        button.append(span);
      }
      button.addEventListener('click', () => {
        close({ restoreFocus: true });
        entry.edit();
      });
      entryList.append(button);
    }
  }

  function readPlan() {
    const { date, status, game } = current;
    return {
      date,
      title: title.value.trim() || (status === 'rest' ? '휴방' : ''),
      time: status === 'rest' ? '' : time.value,
      status,
      gameName: status === 'rest' ? '' : game?.gameName ?? game?.name,
    };
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!current || pendingDates.has(current.date)) return;
    const opening = current;
    const plan = readPlan();
    if (!plan.title) {
      feedback.textContent = '일정 제목을 입력해 주세요.';
      title.focus();
      return;
    }
    const submittedDraft = readDraft();
    drafts.set(plan.date, submittedDraft);
    pendingDates.add(plan.date);
    feedback.textContent = '';
    sync();
    try {
      await save(plan);
    } catch (error) {
      submittedDraft.failure = toKoreanStudioError(error?.message, '일정을 저장하지 못했습니다.');
      if (current?.date === plan.date) {
        feedback.textContent = submittedDraft.failure;
        if (current === opening) title.focus({ preventScroll: true });
      }
      return;
    } finally {
      pendingDates.delete(plan.date);
      if (current?.date === plan.date) sync();
    }
    drafts.delete(plan.date);
    if (current?.date === plan.date) close({ restoreFocus: true, keepDraft: false });
    onSaved?.(plan);
  });

  panel.querySelector('[data-quick-close]').addEventListener('click', () => close({ restoreFocus: true }));
  detail.hidden = !onFullEdit;
  detail.addEventListener('click', () => {
    if (!current) return;
    const plan = readPlan();
    close({ restoreFocus: true });
    onFullEdit?.(plan);
  });
  form.addEventListener('click', (event) => {
    if (!current || !(event.target instanceof HTMLButtonElement)) return;
    const { quickTime, quickStatus } = event.target.dataset;
    if (quickTime !== undefined) time.value = quickTime;
    if (quickStatus !== undefined) {
      current.status = quickStatus;
    }
    if (quickTime !== undefined || quickStatus !== undefined) sync();
  });
  time.addEventListener('input', sync);
  if (native) {
    panel.addEventListener('beforetoggle', (event) => {
      if (event.newState === 'closed') clearAnchor();
    });
  } else {
    document.addEventListener('pointerdown', (event) => {
      if (current && !panel.contains(event.target) && !current.anchor.contains(event.target)) close();
    });
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close({ restoreFocus: true });
    });
  }
  if (!nativeAnchor) {
    window.addEventListener('resize', applyPosition);
    window.addEventListener('scroll', (event) => {
      if (current && !panel.contains(event.target)) applyPosition();
    }, { capture: true, passive: true });
  }

  return {
    restoreAnchor,
    discardDraft(date) { drafts.delete(date); },
    open(date, anchor) {
      if (!anchor) return;
      if (current?.anchor === anchor) {
        close({ restoreFocus: true });
        return;
      }
      clearAnchor();
      const draft = drafts.get(date);
      const opening = { date, anchor, status: draft?.status ?? 'confirmed', game: draft?.game ?? null };
      current = opening;
      title.value = draft?.title ?? '';
      time.value = draft?.time ?? defaultTime;
      feedback.textContent = draft?.failure ?? '';
      addLabel.textContent = draft ? '작성 중인 일정' : '같은 날 새 일정';
      showEntries(date);
      panel.querySelector('#quick-plan-date-label').textContent = `${formatKstDateLabel(date)} ${existing.hidden ? '일정 추가' : '일정'}`;
      anchor.setAttribute('data-quick-open', '');
      anchor.setAttribute('aria-expanded', 'true');
      if (native) {
        if (!panel.matches(':popover-open')) panel.showPopover({ source: anchor });
      } else panel.hidden = false;
      if (games) {
        games.setAttribute('aria-busy', 'true');
        games.replaceChildren(loading);
        Promise.resolve().then(getSuggestions).then(
          (suggestions) => populate(suggestions, opening),
          () => populate(defaultSuggestions, opening),
        );
      }
      sync();
      const focusTarget = draft ? title : (entryList.firstElementChild || title);
      focusTarget.focus({ preventScroll: true });
      if (draft && !pendingDates.has(date)) title.setSelectionRange(title.value.length, title.value.length);
    },
  };
}
