import { nextBroadcast } from './plan-view.js';
import { parseSmartScheduleText } from './smart-schedule-parser.js';

function el(tag, className = '', text = '') {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== '') n.textContent = text;
  return n;
}

function postHost(msg) {
  try {
    if (window.chrome?.webview?.postMessage) {
      window.chrome.webview.postMessage(msg);
      return true;
    }
  } catch {}
  return false;
}

function openExternalInBrowser(rawHref, target = '') {
  const candidate = String(rawHref || '').trim();
  let absUrl = '';
  if (candidate) {
    try {
      absUrl = new URL(candidate, window.location.href).href;
    } catch {
      absUrl = '';
    }
  }
  const msg = { type: 'openExternal' };
  if (target) msg.target = target;
  if (absUrl) msg.url = absUrl;
  if (!postHost(msg) && absUrl) {
    window.open(absUrl, '_blank', 'noopener,noreferrer');
  }
}

export function createDesktopWidgetShell({
  onPrevMonth,
  onNextMonth,
  onOpenDate,
  onToday,
  onSelectMonth,
  onMutated,
  savePlans,
} = {}) {
  let root = null;
  let hostState = {
    opacity: 0.90,
    pinToDesktop: false,
    clickThrough: false,
    studioUrl: './studio/',
    fullUrl: './',
  };
  let latestState = null;
  let opacityPopoverOpen = false;
  let quickForm;
  let quickFormPanel;
  let quickFormDate;

  let topStreamerEl;
  let monthLabelEl;
  let livePillEl;
  let nextPillEl;
  let btnOpacityEl;
  let opacityPopEl;
  let opacityRangeEl;
  let opacityValEl;
  let btnPinEl;
  let btnLockEl;
  let btnEditEl;
  let btnMeetEl;
  let btnWebEl;

  function syncHostUi() {
    if (btnOpacityEl) {
      const pct = Math.round((Number(hostState.opacity) || 0.9) * 100);
      if (opacityRangeEl) opacityRangeEl.value = String(pct);
      if (opacityValEl) opacityValEl.textContent = `${pct}%`;
    }
    if (btnPinEl) {
      btnPinEl.classList.toggle('is-active', Boolean(hostState.pinToDesktop));
      btnPinEl.textContent = hostState.pinToDesktop ? '바탕화면 고정 해제' : '바탕화면에 고정';
      btnPinEl.setAttribute('aria-pressed', String(Boolean(hostState.pinToDesktop)));
    }
    if (btnLockEl) {
      btnLockEl.classList.toggle('is-active', Boolean(hostState.clickThrough));
      btnLockEl.textContent = hostState.clickThrough ? '클릭 잠금 해제' : '클릭 잠금';
      btnLockEl.setAttribute('aria-pressed', String(Boolean(hostState.clickThrough)));
    }
  }

  async function submitInlineQuickPlan(date, rawText, inputEl, statusEl) {
    const clean = String(rawText || '').trim();
    if (!clean) return;
    const baseText = /^(?:20\d{2}[./-]|\d{1,2}\s*[월/.]|[월화수목금토일]|오늘|내일|모레)/.test(clean)
      ? clean
      : `${date} ${clean}`;
    const parsed = parseSmartScheduleText(baseText, { baseDate: date });
    const items = parsed.length
      ? parsed
      : [{
          date,
          kind: /휴방|쉬는|없음/.test(clean) ? 'off' : 'broadcast',
          status: /미정|미확정/.test(clean) ? 'tentative' : 'confirmed',
          title: clean,
        }];
    await savePlans(items);
    inputEl.value = '';
    statusEl.textContent = '등록했습니다.';
    const cal = document.querySelector('#calendar');
    if (cal) cal.dataset.selectedDate = date;
    await onMutated?.(date);
  }

  function mountDayPanelEditor(event) {
    if (!savePlans || !latestState?.isLoopback || latestState?.isStaticMode) return;
    const dialog = event.target;
    const date = dialog.dataset.date;
    const content = dialog.querySelector('.day-panel-content');
    if (!date || !content) return;
    if (quickFormPanel === dialog && quickFormDate === date) {
      content.append(quickForm);
      return;
    }

    const disclosure = el('details', 'dw-quick-editor');
    const summary = el('summary', '', '이 날짜에 일정 추가');
    const form = el('form', 'dw-quick-form');
    const row = el('div', 'dw-quick-row');
    const inp = el('input', 'dw-quick-input');
    inp.type = 'text';
    inp.id = 'dw-quick-input';
    inp.required = true;
    inp.placeholder = '예: 14시 낮방 소통, 20시 합방, 휴방';
    inp.setAttribute('aria-label', `${date} 빠른 일정 추가`);
    const saveBtn = el('button', 'dw-quick-submit', '일정 추가');
    saveBtn.type = 'submit';
    const st = el('span', 'dw-quick-status');
    st.setAttribute('role', 'status');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      saveBtn.disabled = true;
      void submitInlineQuickPlan(date, inp.value, inp, st)
        .catch((err) => { st.textContent = err?.message || '등록 실패'; })
        .finally(() => { saveBtn.disabled = false; });
    });
    row.append(inp, saveBtn);
    form.append(row, st);
    disclosure.append(summary, form);
    quickForm = disclosure;
    quickFormPanel = dialog;
    quickFormDate = date;
    content.append(disclosure);
  }

  function ensureMounted() {
    if (root?.isConnected) return root;
    const main = document.querySelector('#main');
    const stage = document.querySelector('.calendar-stage');
    if (!main || !stage) return null;

    root = el('section', 'dw-shell');
    root.id = 'dw-shell';
    root.setAttribute('aria-label', 'DAYLINE 바탕화면 달력 위젯');

    const nativeWindow = Boolean(window.chrome?.webview?.postMessage);
    const topbar = el('header', 'dw-topbar');
    topbar.id = 'dw-topbar';
    const leftGroup = el('div', 'dw-top-left');
    const brandWrap = el('div', 'dw-brand');
    if (nativeWindow) {
      const handle = el('span', 'dw-drag-grip');
      handle.title = '드래그해 창 이동';
      handle.setAttribute('role', 'img');
      handle.setAttribute('aria-label', handle.title);
      brandWrap.append(handle);
      topbar.addEventListener('pointerdown', (e) => {
        if (!e.isPrimary || e.button !== 0 || e.target.closest('button, a, input, .dw-opacity-popover')) return;
        e.preventDefault();
        postHost({ type: 'startDrag' });
      });
    }
    const logo = el('img', 'dw-logo');
    logo.draggable = false;
    logo.src = './assets/dayline-symbol.svg';
    logo.alt = '';
    logo.width = 20;
    logo.height = 20;
    topStreamerEl = el('strong', 'dw-streamer', 'DAYLINE');
    brandWrap.append(logo, topStreamerEl);

    const monthNav = el('div', 'dw-month-nav');
    const prevBtn = el('button', 'dw-nav-btn', '‹');
    prevBtn.type = 'button';
    prevBtn.setAttribute('aria-label', '이전 달');
    prevBtn.addEventListener('click', () => onPrevMonth?.());
    monthLabelEl = el('input', 'dw-month-label');
    monthLabelEl.type = 'month';
    monthLabelEl.setAttribute('aria-label', '표시할 달');
    monthLabelEl.addEventListener('change', () => onSelectMonth?.(monthLabelEl.value));
    const nextBtn = el('button', 'dw-nav-btn', '›');
    nextBtn.type = 'button';
    nextBtn.setAttribute('aria-label', '다음 달');
    nextBtn.addEventListener('click', () => onNextMonth?.());
    const todayBtn = el('button', 'dw-today-btn', '오늘');
    todayBtn.type = 'button';
    todayBtn.addEventListener('click', () => onToday?.());
    monthNav.append(prevBtn, monthLabelEl, nextBtn, todayBtn);
    leftGroup.append(brandWrap, monthNav);

    livePillEl = el('button', 'dw-status-pill');
    livePillEl.type = 'button';
    livePillEl.hidden = true;
    livePillEl.addEventListener('click', () => {
      if (livePillEl.dataset.liveUrl) openExternalInBrowser(livePillEl.dataset.liveUrl);
    });
    nextPillEl = el('button', 'dw-status-pill is-next');
    nextPillEl.type = 'button';
    nextPillEl.hidden = true;
    nextPillEl.addEventListener('click', () => void onOpenDate?.(nextPillEl.dataset.nextDate));

    const controls = el('div', 'dw-top-controls');
    const opacityWrap = el('div', 'dw-opacity-wrap');
    btnOpacityEl = el('button', 'dw-ctl-btn', '창 설정');
    btnOpacityEl.id = 'dw-btn-opacity';
    btnOpacityEl.type = 'button';
    btnOpacityEl.title = '투명도, 바탕화면 고정, 클릭 잠금';
    btnOpacityEl.setAttribute('aria-controls', 'dw-opacity-popover');
    btnOpacityEl.setAttribute('aria-expanded', 'false');
    function setOpacityPopoverOpen(open) {
      opacityPopoverOpen = open;
      opacityPopEl.hidden = !open;
      btnOpacityEl.setAttribute('aria-expanded', String(open));
    }
    btnOpacityEl.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpacityPopoverOpen(!opacityPopoverOpen);
    });

    opacityPopEl = el('div', 'dw-opacity-popover');
    opacityPopEl.id = 'dw-opacity-popover';
    opacityPopEl.hidden = true;
    const popHead = el('div', 'dw-opacity-head');
    popHead.append(el('span', '', '창 투명도'));
    opacityValEl = el('strong', '', '90%');
    popHead.append(opacityValEl);
    opacityRangeEl = el('input', 'dw-opacity-range');
    opacityRangeEl.type = 'range';
    opacityRangeEl.min = '40';
    opacityRangeEl.max = '100';
    opacityRangeEl.step = '5';
    opacityRangeEl.value = '90';
    opacityRangeEl.setAttribute('aria-label', '바탕화면 위젯 투명도');
    opacityRangeEl.addEventListener('input', () => {
      const pct = Number(opacityRangeEl.value) || 90;
      hostState.opacity = pct / 100;
      syncHostUi();
      postHost({ type: 'setOpacity', opacity: pct / 100 });
    });
    opacityPopEl.append(popHead, opacityRangeEl);
    opacityWrap.append(btnOpacityEl, opacityPopEl);

    btnPinEl = el('button', 'dw-ctl-btn', '바탕화면에 고정');
    btnPinEl.id = 'dw-btn-pin';
    btnPinEl.type = 'button';
    btnPinEl.title = '바탕화면 레이어에 고정 (Win+D 유지)';
    btnPinEl.addEventListener('click', () => {
      hostState.pinToDesktop = !hostState.pinToDesktop;
      syncHostUi();
      postHost({ type: 'togglePin' });
    });

    btnLockEl = el('button', 'dw-ctl-btn', '클릭 잠금');
    btnLockEl.id = 'dw-btn-lock';
    btnLockEl.type = 'button';
    btnLockEl.title = '클릭 통과 잠금 (해제: Ctrl+Alt+D)';
    btnLockEl.addEventListener('click', () => {
      setOpacityPopoverOpen(false);
      hostState.clickThrough = !hostState.clickThrough;
      syncHostUi();
      postHost({ type: 'toggleLock' });
    });

    btnEditEl = el('button', 'dw-ctl-btn', 'Studio');
    btnEditEl.id = 'dw-btn-edit';
    btnEditEl.type = 'button';
    btnEditEl.title = 'Dayline Studio 열기';
    btnEditEl.addEventListener('click', () => {
      const dlg = document.querySelector('#day-details-dialog[open]');
      const activeDate = dlg?.dataset?.date || '';
      const rawUrl = activeDate
        ? `./studio/?tab=plans&date=${encodeURIComponent(activeDate)}`
        : './studio/';
      openExternalInBrowser(rawUrl, 'studio');
    });

    btnMeetEl = el('button', 'dw-ctl-btn', '합방');
    btnMeetEl.id = 'dw-btn-meet';
    btnMeetEl.type = 'button';
    btnMeetEl.title = 'DAYLINE 합방 열기';
    btnMeetEl.addEventListener('click', () => openExternalInBrowser('./studio/?tab=collab'));

    btnWebEl = el('button', 'dw-ctl-btn', '전체 달력 ↗');
    btnWebEl.id = 'dw-btn-web';
    btnWebEl.type = 'button';
    btnWebEl.title = '전체 브라우저 화면 열기';
    btnWebEl.addEventListener('click', () => {
      const url = new URL('./', window.location.href);
      if (latestState?.month) url.searchParams.set('month', latestState.month);
      openExternalInBrowser(url.href, 'full');
    });

    const minBtn = el('button', 'dw-ctl-btn is-icon', '─');
    minBtn.type = 'button';
    minBtn.setAttribute('aria-label', '최소화');
    minBtn.addEventListener('click', () => postHost({ type: 'minimize' }));

    const closeBtn = el('button', 'dw-ctl-btn is-icon is-close', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '닫기');
    closeBtn.addEventListener('click', () => postHost({ type: 'close' }));

    const appearance = el('div', 'dw-control-group');
    const lockHint = el('small', 'dw-lock-hint', '잠금 해제 · Ctrl+Alt+D');
    opacityPopEl.append(btnPinEl, btnLockEl, lockHint);
    appearance.append(opacityWrap);
    const navigation = el('div', 'dw-control-group');
    navigation.append(btnEditEl, btnMeetEl, btnWebEl);
    const windowControls = el('div', 'dw-control-group');
    windowControls.append(minBtn, closeBtn);
    if (nativeWindow) controls.append(appearance, windowControls);
    controls.prepend(navigation);
    topbar.append(leftGroup, nextPillEl, livePillEl, controls);

    const grip = el('button', 'dw-resize-grip', '◢');
    grip.type = 'button';
    grip.setAttribute('aria-label', '창 크기 조절');
    grip.title = '드래그해 창 크기 조절';
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      postHost({ type: 'startResize' });
    });

    main.prepend(root);
    root.append(topbar, stage);
    if (nativeWindow) root.append(grip);
    if (savePlans) stage.addEventListener('dayline:day-panel-rendered', mountDayPanelEditor);

    document.addEventListener('click', (e) => {
      if (opacityPopoverOpen && !opacityWrap.contains(e.target)) setOpacityPopoverOpen(false);
      const anchor = e.target?.closest?.('a');
      if (!anchor || anchor.closest('#calendar')) return;
      const rawAttr = anchor.getAttribute('href') || '';
      if (!rawAttr || rawAttr.startsWith('#')) return;
      const shouldExternal = anchor.target === '_blank'
        || anchor.matches('.widget-day-edit-link, .event-edit-jump, .related-link, #cva-dayline-attribution a');
      if (shouldExternal) {
        e.preventDefault();
        e.stopPropagation();
        openExternalInBrowser(anchor.href);
      }
    }, true);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && opacityPopoverOpen) {
        const restoreFocus = opacityPopEl.contains(document.activeElement);
        setOpacityPopoverOpen(false);
        if (restoreFocus) {
          e.preventDefault();
          btnOpacityEl.focus({ preventScroll: true });
        }
      }
    });

    window.chrome?.webview?.addEventListener?.('message', (evt) => {
      const msg = evt?.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'widgetState') {
        hostState = {
          opacity: Number.isFinite(Number(msg.opacity)) ? Number(msg.opacity) : hostState.opacity,
          pinToDesktop: Boolean(msg.pinToDesktop),
          clickThrough: Boolean(msg.clickThrough),
          studioUrl: msg.studioUrl || hostState.studioUrl,
          fullUrl: msg.fullUrl || hostState.fullUrl,
        };
        syncHostUi();
      }
    });
    postHost({ type: 'ready' });
    syncHostUi();
    return root;
  }

  function renderHeaderState() {
    ensureMounted();
    if (!latestState) return;
    const { month, schedule, live, streamerName, isLoopback, isStaticMode } = latestState;

    if (topStreamerEl) topStreamerEl.textContent = streamerName || schedule?.streamer || 'DAYLINE';
    if (monthLabelEl && month) monthLabelEl.value = month;
    if (btnEditEl) btnEditEl.hidden = !(isLoopback && !isStaticMode);
    if (btnMeetEl) btnMeetEl.hidden = !(isLoopback && !isStaticMode);

    livePillEl.hidden = !live;
    if (live) {
      livePillEl.className = 'dw-status-pill is-live';
      livePillEl.textContent = '생방송 중';
      livePillEl.title = live.title || '치지직 생방송';
      livePillEl.dataset.liveUrl = live.liveUrl || '';
      livePillEl.disabled = !livePillEl.dataset.liveUrl;
    }
    const nextEv = nextBroadcast(schedule?.events || []);
    nextPillEl.hidden = Boolean(live) || !nextEv;
    if (nextEv) {
      const time = nextEv.startAt ? nextEv.startAt.slice(11, 16) : '시간 미정';
      const status = nextEv.status === 'tentative' ? '다음 방송(미확정)' : '다음 방송';
      nextPillEl.textContent = `${status} · ${nextEv.date.slice(5).replace('-', '/')} ${time} · ${nextEv.title}`;
      nextPillEl.title = nextPillEl.textContent;
      nextPillEl.dataset.nextDate = nextEv.date;
    }
  }

  return {
    update(state) {
      latestState = state;
      renderHeaderState();
    },
  };
}
