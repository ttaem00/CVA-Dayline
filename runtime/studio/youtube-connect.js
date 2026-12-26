// Consent-gated Google / API Key / Keyless YouTube connection controls & 6-stage pipeline tracker.
const isLocalLoopback = location.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
const isWidget = new URLSearchParams(location.search).get('widget') === '1';
const isStaticMode = Boolean(document.querySelector('meta[name="dayline-data-mode"][content="static-json"]'));
const isViewerOnly = Boolean(
  document.querySelector('meta[name="dayline-viewer-only"][content="true"]')
  || new URLSearchParams(location.search).get('viewer') === '1',
);

if (isLocalLoopback && !isWidget && !isStaticMode && !isViewerOnly) {
  void initYoutubeConnectUi();
}

async function clearPeriodClientCache() {
  try { localStorage.removeItem('dayline:corpusRevision'); } catch {}
  try { sessionStorage.removeItem('dayline:corpusRevision'); } catch {}
  if (typeof caches === 'undefined' || !caches?.delete) return;
  try {
    await caches.delete('dayline-client-v4');
  } catch {}
}

async function initYoutubeConnectUi() {
  if (
    document.querySelector('meta[name="dayline-viewer-only"][content="true"]')
    || new URLSearchParams(location.search).get('viewer') === '1'
  ) {
    return;
  }
  let csrfToken = '';
  let initialStatus;
  try {
    const res = await fetch('/api/studio/youtube-connect/status', { cache: 'no-store' });
    if (!res.ok) return;
    initialStatus = await res.json();
  } catch {
    return;
  }
  if (!initialStatus?.hasYoutube) return;

  async function ensureCsrfToken() {
    if (csrfToken) return csrfToken;
    const res = await fetch('/api/studio/session', { cache: 'no-store' });
    if (!res.ok) throw new Error('SESSION_UNAVAILABLE');
    const body = await res.json();
    csrfToken = String(body?.csrfToken || '');
    return csrfToken;
  }

  function el(tag, className = '', text = '') {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== '') n.textContent = text;
    return n;
  }

  // Header trigger button (mount cleanly on /period/, /timeline/, /studio/, or .cal-options on main / without squashing #header)
  const triggerBtn = el(
    'button',
    'yt-connect-btn',
    initialStatus.botLimited
      ? '유튜브 봇 제한 · API로 이어받기'
      : (initialStatus.phase === 'partial'
        ? '수집 일부 완료 · 상태 보기'
        : (!initialStatus.hasApiKey
          ? '유튜브 API 연결 (권장)'
          : (initialStatus.needsFullCollection ? '유튜브 연결 · 수집 상태' : '유튜브 수집 상태'))),
  );
  triggerBtn.type = 'button';
  if (initialStatus.hasApiKey && !initialStatus.needsFullCollection && initialStatus.phase !== 'partial') {
    triggerBtn.classList.add('is-complete');
  }

  const mountTarget =
    document.querySelector('.mt-header-actions') ||
    document.querySelector('.mt-header-right') ||
    document.querySelector('.header-actions') ||
    document.querySelector('.preview-header-tools') ||
    document.querySelector('.studio-workbench-head');
  const calOptionsTarget = !mountTarget ? document.querySelector('.cal-options') : null;
  if (mountTarget) mountTarget.prepend(triggerBtn);
  else if (calOptionsTarget) calOptionsTarget.append(triggerBtn);

  // Main / local-admin banner above .schedule-bill so 1-time API consent is immediately discoverable
  let homeBar = null;
  let homeBarText = null;
  let homeBarPrimary = null;
  let homeBarSecondary = null;
  const isMainCalendarPage = document.body?.classList?.contains('dayline-calendar');
  const scheduleBill = isMainCalendarPage ? document.querySelector('.calendar-stage .schedule-bill') : null;
  if (isMainCalendarPage && scheduleBill?.parentNode) {
    homeBar = el('aside', 'yt-connect-home-bar');
    homeBar.setAttribute('aria-label', '유튜브 공식 API 연결 안내');
    homeBar.hidden = true;
    const copyWrap = el('div', 'yt-connect-home-copy');
    const titleSpan = el('strong', 'yt-connect-home-title', '유튜브 전수 수집 연결');
    homeBarText = el('span', 'yt-connect-home-desc', '');
    copyWrap.append(titleSpan, homeBarText);
    const btnWrap = el('div', 'yt-connect-home-actions');
    homeBarPrimary = el('button', 'yt-action-primary yt-home-cta', 'Google 로그인으로 바로 연결');
    homeBarPrimary.type = 'button';
    homeBarSecondary = el('button', 'yt-action-secondary yt-home-cta', '수집 현황 · 자동 폴백 보기');
    homeBarSecondary.type = 'button';
    btnWrap.append(homeBarPrimary, homeBarSecondary);
    homeBar.append(copyWrap, btnWrap);
    scheduleBill.parentNode.insertBefore(homeBar, scheduleBill);
  }

  // Build explicit modal dialog
  const dialog = el('dialog', 'yt-connect-dialog');
  dialog.setAttribute('aria-labelledby', 'yt-connect-title');

  const head = el('div', 'yt-connect-head');
  const titleWrap = el('div');
  const titleEl = el('h2', 'yt-connect-title', '유튜브 연결 및 6단계 처리 현황');
  titleEl.id = 'yt-connect-title';
  const subEl = el('p', 'yt-connect-sub', '');
  titleWrap.append(titleEl, subEl);
  const closeBtn = el('button', 'yt-connect-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '창 닫기');
  closeBtn.addEventListener('click', () => dialog.close());
  head.append(titleWrap, closeBtn);

  const statusBanner = el('div', 'yt-connect-status');
  statusBanner.setAttribute('role', 'status');

  // 6-stage breakdown list
  const stagesSection = el('section', 'yt-stages-box');
  stagesSection.setAttribute('aria-label', '단계별 처리 상태');
  const stagesList = el('ul', 'yt-stages-list');
  stagesSection.append(stagesList);

  // 1-click Google Account approval box (advanced project selection collapsed by default)
  const consentBox = el('section', 'yt-consent-box');
  consentBox.hidden = true;
  const consentTitle = el('h3', 'yt-consent-title', 'Google 계정 원클릭 연결 확인');
  const consentAccount = el('p', 'yt-consent-account', '');
  const consentSummary = el('p', 'yt-consent-summary', '');
  const consentAdvanced = el('details', 'yt-consent-advanced');
  consentAdvanced.append(el('summary', '', '고급 설정 (사용할 프로젝트 직접 변경 · 세부 권한 보기)'));
  const consentSelect = el('select', 'yt-key-input');
  consentSelect.setAttribute('aria-label', '사용할 Google Cloud 프로젝트 선택');
  const consentActionsList = el('ul', 'yt-consent-actions-list');
  consentAdvanced.append(consentSelect, consentActionsList);
  const consentBtnRow = el('div', 'yt-option-actions');
  const btnConsentApprove = el('button', 'yt-action-primary', '승인하고 800편+ 전수 수집 시작');
  btnConsentApprove.type = 'button';
  const btnConsentCancel = el('button', 'yt-action-secondary', '취소');
  btnConsentCancel.type = 'button';
  consentBtnRow.append(btnConsentApprove, btnConsentCancel);
  consentBox.append(consentTitle, consentAccount, consentSummary, consentBtnRow, consentAdvanced);

  const optionsWrap = el('div', 'yt-connect-options');

  // Card 1 (Default Recommended — 1-Click Google Login Auto-Connect): Official YouTube Data API v3 / saved key
  const cardA = el('section', 'yt-option-card is-recommended');
  const headA = el('div', 'yt-option-head');
  const badgeA = el(
    'span',
    'yt-option-badge',
    initialStatus.hasApiKey
      ? '연결됨 · 원클릭 전수 수집'
      : (initialStatus.botLimited ? '봇 제한 즉시 해제 · 권장' : '기본 권장 · 원클릭 로그인'),
  );
  headA.append(el('h3', 'yt-option-title', '1. Google 로그인으로 원클릭 전수 수집 (기본 권장 · 800편+ 고속)'), badgeA);
  const descA = el(
    'p',
    'yt-option-desc',
    'Google 계정으로 한 번만 승인하면 기존 프로젝트를 건드리지 않고 DAYLINE 전용 무료 YouTube 읽기 연결을 자동 준비해 800편+ 전수를 수 초 내에 수집합니다. 이미 발급받은 API 키를 바로 붙여넣을 수도 있습니다.',
  );
  const actionsA = el('div', 'yt-option-actions');
  const btnReuseSavedKey = el('button', 'yt-action-primary', '저장된 연결로 바로 수집');
  btnReuseSavedKey.type = 'button';
  btnReuseSavedKey.hidden = !initialStatus.hasApiKey;
  const btnOptA = el(
    'button',
    initialStatus.hasApiKey ? 'yt-action-secondary' : 'yt-action-primary',
    initialStatus.hasApiKey
      ? '연결 계정 · 프로젝트 변경'
      : 'Google 로그인으로 바로 연결',
  );
  btnOptA.type = 'button';
  const btnShowKey = el('button', 'yt-action-secondary', 'API 키 직접 입력');
  btnShowKey.type = 'button';
  const btnRelogin = el('button', 'yt-action-secondary', '다른 Google 계정 로그인');
  btnRelogin.type = 'button';
  actionsA.append(btnReuseSavedKey, btnOptA, btnShowKey, btnRelogin);

  const keyBox = el('div', 'yt-key-box');
  keyBox.hidden = true;
  const keyHint = el('p', 'yt-option-desc', '이미 발급받은 YouTube Data API v3 키가 있으면 Google 로그인 없이 바로 입력해 수집할 수 있습니다.');
  const keyInput = el('input', 'yt-key-input');
  keyInput.type = 'password';
  keyInput.placeholder = 'YouTube Data API v3 키 (AIza...) 붙여넣기';
  keyInput.autocomplete = 'off';
  const btnSaveKey = el('button', 'yt-action-primary', '입력한 API 키로 수집');
  btnSaveKey.type = 'button';
  const consoleLink = el('a', 'yt-action-secondary', 'Google Cloud 키 발급 열기 ↗');
  consoleLink.href = initialStatus.consoleUrls?.credentials || 'https://console.cloud.google.com/apis/credentials';
  consoleLink.target = '_blank';
  consoleLink.rel = 'noopener noreferrer';
  keyBox.append(keyHint, keyInput, btnSaveKey, consoleLink);
  cardA.append(headA, descA, actionsA, keyBox, consentBox);

  // Card 2 (Automatic Multi-Tier Fallback + Tier 5 LLM Direct Collect)
  const cardB = el('section', 'yt-option-card');
  const headB = el('div', 'yt-option-head');
  const badgeB = el('span', 'yt-option-badge', initialStatus.botLimited ? '일시 봇 제한 대기 중' : '자동 폴백 · 무로그인');
  headB.append(el('h3', 'yt-option-title', '2. 무로그인 다단계 자동 폴백 + AI(LLM) 직접 보강'), badgeB);
  const descB = el(
    'p',
    'yt-option-desc',
    '로그인 없이 yt-dlp → 내장 스크립트 직접 수집 → 공개 RSS → AI(LLM) 미수집 직접 보강 순으로 자동 수집합니다. 요청 제한 시 중단 지점을 저장해 이어받습니다.',
  );
  const actionsB = el('div', 'yt-option-actions');
  const btnOptB = el('button', 'yt-action-secondary', '무로그인 폴백으로 1년 수집');
  btnOptB.type = 'button';
  const btnOptC = el('button', 'yt-action-secondary', '빠른 목록 먼저 열기 (25초)');
  btnOptC.type = 'button';
  const btnOptD = el('button', 'yt-action-secondary', '✨ AI(LLM)로 미수집 영상 보강');
  btnOptD.type = 'button';
  actionsB.append(btnOptB, btnOptC, btnOptD);
  cardB.append(headB, descB, actionsB);

  optionsWrap.append(cardA, cardB);
  dialog.append(head, statusBanner, stagesSection, optionsWrap);
  document.body.append(dialog);

  const BUSY_PHASES = ['checking_auth', 'awaiting_google_login', 'provisioning_key', 'syncing'];
  let pollTimer = null;
  let lastPhase = initialStatus.phase;
  let currentHasApiKey = Boolean(initialStatus.hasApiKey);
  let currentPreviewAccountFingerprint = '';

  function renderConsentPreview(preview, { preserveChecked = false } = {}) {
    if (!preview) {
      consentBox.hidden = true;
      currentPreviewAccountFingerprint = '';
      return;
    }
    const nextFp = String(preview.activeAccountFingerprint || '');
    const samePreviewAccount = !nextFp || !currentPreviewAccountFingerprint || nextFp === currentPreviewAccountFingerprint;
    currentPreviewAccountFingerprint = nextFp;
    const prevChecked = preserveChecked && samePreviewAccount && !consentBox.hidden && consentActionsList.childElementCount > 0
      ? new Set([...consentActionsList.querySelectorAll('input[type="checkbox"]:checked')].map((el) => el.value))
      : null;
    const prevSelectedProject = preserveChecked && samePreviewAccount && !consentBox.hidden ? consentSelect.value : '';
    consentBox.hidden = false;
    const pendingNote = preview.pendingCreatedProjectId
      ? ` · 이전 중단 프로젝트(${preview.pendingCreatedProjectId}) 재개 시 기존 키 확인 후 처리`
      : '';
    consentAccount.textContent = (preview.activeAccountMasked
      ? `활성 Google 계정: ${preview.activeAccountMasked}`
      : '활성 Google 계정을 확인한 뒤 사용할 프로젝트를 고르세요.') + pendingNote;
    consentSelect.replaceChildren();
    const updateConsentSummary = () => {
      const acctLabel = preview.activeAccountMasked || 'Google 계정';
      const val = consentSelect.value;
      if (val === '__NEW__' || !val) {
        consentSummary.textContent = `승인 시 활성 계정(${acctLabel})에 DAYLINE 전용 Google Cloud 프로젝트(cva-dayline-*) 1개를 자동 생성하고 무료 YouTube 읽기 API 키를 발급(.env.local 저장)해 800편+ 전수 수집을 시작합니다. (기존 다른 프로젝트는 변경하지 않음)`;
      } else {
        const pickedLabel = consentSelect.selectedOptions?.[0]?.textContent || val;
        consentSummary.textContent = `승인 시 활성 계정(${acctLabel})의 '${pickedLabel}' 프로젝트에서 무료 YouTube 읽기 API 키를 재사용(없으면 발급)해 새 프로젝트 생성 없이 800편+ 전수 수집을 시작합니다.`;
      }
    };
    const projs = Array.isArray(preview.projects) ? preview.projects : [];
    const chosenId = prevSelectedProject
      || preview.savedConsent?.projectId
      || preview.pendingCreatedProjectId
      || preview.dedicatedProjectId
      || '__NEW__';
    const createOpt = el('option', '', 'DAYLINE 전용 새 무료 연결 자동 생성 (기본 권장 · 기존 프로젝트 보호)');
    createOpt.value = '__NEW__';
    if (chosenId === '__NEW__') createOpt.selected = true;
    consentSelect.append(createOpt);
    for (const p of projs) {
      const opt = el('option', '', `${p.name || p.projectId} (${p.projectId})`);
      opt.value = p.projectId;
      if (p.projectId === chosenId) opt.selected = true;
      consentSelect.append(opt);
    }
    consentSelect.onchange = updateConsentSummary;
    updateConsentSummary();

    consentActionsList.replaceChildren();
    const approvedPrior = new Set(Array.isArray(preview.savedConsent?.approvedActions) ? preview.savedConsent.approvedActions : []);
    if (approvedPrior.has('force_create_restricted_key')) {
      approvedPrior.delete('reuse_existing_key');
      approvedPrior.delete('create_restricted_key');
    }
    const actionOptions = [
      { id: 'enable_youtube_api', label: '선택한 프로젝트에서 YouTube Data API v3 활성화', defaultChecked: true },
      { id: 'reuse_existing_key', label: '기존 CVA-Dayline API 키 목록 조회 및 있으면 재사용', defaultChecked: true },
      { id: 'create_restricted_key', label: '기존 키 조회 결과 키가 없을 경우에만 제한된 새 키 발급 및 로컬 저장(.env.local)', defaultChecked: true },
      { id: 'force_create_restricted_key', label: '기존 키 존재 여부와 무관하게(목록 조회 없이) 제한된 새 키 추가 발급', defaultChecked: false },
    ];
    const cbMap = new Map();
    for (const act of actionOptions) {
      const li = el('li', '');
      const lbl = el('label', 'yt-consent-check');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = act.id;
      cb.checked = prevChecked
        ? (prevChecked.has('force_create_restricted_key')
            ? (act.id === 'enable_youtube_api' ? prevChecked.has(act.id) : act.id === 'force_create_restricted_key')
            : prevChecked.has(act.id))
        : (approvedPrior.size ? approvedPrior.has(act.id) : (act.defaultChecked !== false));
      cbMap.set(act.id, cb);
      lbl.append(cb, el('span', '', ' ' + act.label));
      li.append(lbl);
      consentActionsList.append(li);
    }
    const syncKeyOptionExclusivity = (changedId) => {
      const forceCb = cbMap.get('force_create_restricted_key');
      const reuseCb = cbMap.get('reuse_existing_key');
      const condCb = cbMap.get('create_restricted_key');
      if (!forceCb || !reuseCb || !condCb) return;
      if (changedId === 'force_create_restricted_key' && forceCb.checked) {
        reuseCb.checked = false;
        condCb.checked = false;
      } else if ((changedId === 'reuse_existing_key' || changedId === 'create_restricted_key') && (reuseCb.checked || condCb.checked)) {
        forceCb.checked = false;
      }
    };
    for (const [actId, cb] of cbMap.entries()) {
      cb.addEventListener('change', () => syncKeyOptionExclusivity(actId));
    }
  }

  function renderStages(stages) {
    stagesList.replaceChildren();
    if (!stages) return;
    const order = ['catalog', 'details', 'broadcastRecovery', 'episodeMatching', 'captionVerification', 'viewProjection'];
    const badgeLabels = { completed: '완료', partial: '부분 완료', pending: '대기/미완료', skipped: '제외' };
    for (const key of order) {
      const s = stages[key];
      if (!s) continue;
      const li = el('li', 'yt-stage-item is-' + (s.status || 'pending'));
      const top = el('div', 'yt-stage-head');
      top.append(el('strong', 'yt-stage-label', s.label), el('span', 'yt-stage-badge', badgeLabels[s.status] || s.status));
      li.append(top, el('p', 'yt-stage-summary', s.summary || ''));
      stagesList.append(li);
    }
  }

  function renderStatus(st) {
    const c = st.counts || {};
    const countParts = [`편집본 ${c.edits || 0}편`, `다시보기 ${c.replays || 0}편`];
    if (c.shorts > 0) countParts.push(`쇼츠 ${c.shorts}편(필터 전환 시 열람)`);
    const winLabel = st.window?.from && st.window?.end ? ` · 기준 ${st.window.from.replaceAll('-', '.')}–${st.window.end.replaceAll('-', '.')}` : '';
    subEl.textContent = `저장 현황(${countParts.join(' · ')})${winLabel}`
      + (st.activeAccountMasked ? ` · Google 계정 ${st.activeAccountMasked}` : '');

    const allDone = st.stages
      ? ['catalog', 'details', 'broadcastRecovery', 'episodeMatching', 'captionVerification', 'viewProjection'].every((k) => ['completed', 'skipped'].includes(st.stages[k]?.status))
      : (!st.needsFullCollection && st.phase !== 'partial');
    triggerBtn.classList.toggle('is-complete', allDone && Boolean(st.hasApiKey));
    triggerBtn.textContent = st.botLimited
      ? '유튜브 봇 제한 · API로 이어받기'
      : (st.phase === 'partial'
        ? '수집 일부 완료 · 상태 보기'
        : (!st.hasApiKey
          ? '유튜브 API 연결 (권장)'
          : (allDone ? '유튜브 수집 · 연결 확인' : '유튜브 연결 · 수집 상태')));

    currentHasApiKey = Boolean(st.hasApiKey);
    const busy = BUSY_PHASES.includes(st.phase);
    cardA.classList.add('is-recommended');
    cardB.classList.remove('is-recommended');
    badgeA.textContent = st.hasApiKey
      ? '연결됨 · 원클릭 전수 수집'
      : (st.botLimited ? '봇 제한 즉시 해제 · 권장' : '기본 권장 · 1회 동의');
    badgeB.textContent = st.botLimited ? '일시 봇 제한 대기 중' : '자동 폴백 · 무로그인';
    btnOptA.className = st.hasApiKey ? 'yt-action-secondary' : 'yt-action-primary';
    btnOptB.className = 'yt-action-secondary';
    btnReuseSavedKey.hidden = !st.hasApiKey;
    btnReuseSavedKey.disabled = busy;
    btnOptA.textContent = st.hasApiKey
      ? '연결 계정 · 프로젝트 변경'
      : 'Google 로그인으로 바로 연결';
    btnOptA.disabled = busy;
    btnRelogin.disabled = busy;
    btnSaveKey.disabled = busy;
    btnOptB.disabled = busy;
    btnOptC.disabled = busy;
    btnOptD.disabled = busy;
    btnConsentApprove.disabled = busy;

    if (homeBar) {
      const showBanner = !allDone || !st.hasApiKey || Boolean(st.botLimited);
      homeBar.hidden = !showBanner;
      homeBar.classList.toggle('is-bot-limited', Boolean(st.botLimited));
      const missingCount = Number(c.unconfirmedMissingIdsCount ?? c.detailMissingCount ?? 0);
      if (st.botLimited) {
        homeBarText.textContent = `유튜브 공식 API 미연결 · 현재 편집본 ${c.edits || 0}편 저장${missingCount > 0 ? ` / 미확인 ${missingCount}편` : ''} (봇 제한 감지). Google 로그인으로 대기 없이 전수 수집하세요.`;
      } else if (!st.hasApiKey) {
        homeBarText.textContent = `원터치 전수 수집(800편+)을 위해 Google 로그인 연결을 권장합니다. (미연결 시 yt-dlp → 스크립트 직접 수집 → RSS → AI(LLM) 직접 보강)`;
      } else {
        homeBarText.textContent = `저장된 API 연결 활성 · 현재 편집본 ${c.edits || 0}편 / 다시보기 ${c.replays || 0}편. 남은 단계를 확인하거나 이어서 수집하세요.`;
      }
      homeBarPrimary.textContent = st.hasApiKey ? '저장된 연결로 수집 확인' : 'Google 로그인으로 바로 연결';
    }

    if (st.phase === 'manual_key_required') {
      keyBox.hidden = false;
    }
    renderStages(st.stages);
    renderConsentPreview(st.phase === 'awaiting_project_consent' ? st.consentPreview : null, { preserveChecked: Boolean(st.error) });
    if (st.phase === 'awaiting_project_consent' && st.error === 'PROJECT_QUOTA_EXCEEDED') {
      consentAdvanced.open = true;
    }

    statusBanner.className = 'yt-connect-status'
      + ((st.phase === 'error' || st.phase === 'partial' || st.botLimited) ? ' is-error' : st.phase === 'completed' ? ' is-ok' : '');
    if (st.message) {
      statusBanner.textContent = st.error && st.phase === 'error' ? `${st.message} (${st.error})` : st.message;
    } else if (st.botLimited) {
      statusBanner.textContent = '유튜브 무로그인 봇 제한이 감지되어 확보된 영상까지만 저장했습니다. 대기 없이 바로 이어받으려면 [1. Google 공식 무료 YouTube API 연결]을 진행해 주세요.';
    } else if (st.hasApiKey) {
      statusBanner.textContent = `저장된 API 키(${st.keyMasked})가 연결되어 있습니다. [저장된 API 키로 바로 수집]으로 즉시 실행할 수 있습니다.`;
    } else {
      statusBanner.textContent = '기본 권장: [1. Google 공식 무료 YouTube API 연결]을 1회 완료하면 800편+ 전수를 빠르게 수집합니다. 미연결 시 [2. 무로그인 다단계 자동 폴백]으로 진행됩니다.';
    }
  }

  async function pollOnce() {
    clearTimeout(pollTimer);
    try {
      const res = await fetch('/api/studio/youtube-connect/status', { cache: 'no-store' });
      if (!res.ok) return;
      const st = await res.json();
      const prev = lastPhase;
      lastPhase = st.phase;
      renderStatus(st);
      if ((st.phase === 'completed' || st.phase === 'partial') && prev !== st.phase) {
        await clearPeriodClientCache();
      }
      if (BUSY_PHASES.includes(st.phase)) {
        pollTimer = setTimeout(pollOnce, 1500);
      }
    } catch {
      pollTimer = setTimeout(pollOnce, 2500);
    }
  }

  async function triggerConnect(payload) {
    statusBanner.className = 'yt-connect-status';
    statusBanner.textContent = payload?.selectProject
      ? 'Google 인증 및 Cloud 프로젝트 목록을 확인하고 있습니다...'
      : '연결 요청을 확인하고 있습니다...';
    btnReuseSavedKey.disabled = true;
    btnOptA.disabled = true;
    btnRelogin.disabled = true;
    btnSaveKey.disabled = true;
    btnOptB.disabled = true;
    btnOptC.disabled = true;
    btnOptD.disabled = true;
    btnConsentApprove.disabled = true;
    try {
      const token = await ensureCsrfToken();
      const res = await fetch('/api/studio/youtube-connect/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-dayline-studio-token': token,
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`HTTP_${res.status}`);
      const st = await res.json();
      lastPhase = st.phase;
      renderStatus(st);
      if (st.phase === 'completed' || st.phase === 'partial') {
        await clearPeriodClientCache();
      }
      if (BUSY_PHASES.includes(st.phase)) {
        pollTimer = setTimeout(pollOnce, 1000);
      }
    } catch (err) {
      btnReuseSavedKey.disabled = false;
      btnOptA.disabled = false;
      btnRelogin.disabled = false;
      btnSaveKey.disabled = false;
      btnOptB.disabled = false;
      btnOptC.disabled = false;
      btnOptD.disabled = false;
      btnConsentApprove.disabled = false;
      statusBanner.className = 'yt-connect-status is-error';
      statusBanner.textContent = '연결 요청을 시작하지 못했습니다: ' + (err?.message || 'error');
    }
  }

  triggerBtn.addEventListener('click', async () => {
    renderStatus(initialStatus);
    if (!dialog.open) dialog.showModal();
    void pollOnce();
  });
  if (homeBarPrimary) {
    homeBarPrimary.addEventListener('click', () => {
      renderStatus(initialStatus);
      if (!dialog.open) dialog.showModal();
      if (!currentHasApiKey) {
        void triggerConnect({ mode: 'option_a_login', openLoginWindow: false, selectProject: false, confirmProjectSetup: false });
      } else {
        void pollOnce();
      }
    });
  }
  if (homeBarSecondary) {
    homeBarSecondary.addEventListener('click', () => {
      renderStatus(initialStatus);
      if (!dialog.open) dialog.showModal();
      void pollOnce();
    });
  }
  btnReuseSavedKey.addEventListener('click', () => triggerConnect({ mode: 'option_a_login', openLoginWindow: false, selectProject: false, confirmProjectSetup: false }));
  btnOptA.addEventListener('click', () => triggerConnect({ mode: 'option_a_login', openLoginWindow: true, selectProject: currentHasApiKey, confirmProjectSetup: false }));
  btnConsentApprove.addEventListener('click', () => {
    const val = consentSelect.value;
    if (!val) {
      statusBanner.className = 'yt-connect-status is-error';
      statusBanner.textContent = '사용할 Google Cloud 프로젝트를 먼저 선택하거나 "+ 새 Google Cloud 프로젝트 만들기"를 고르세요.';
      consentSelect.focus();
      return;
    }
    const checkedActions = [...consentActionsList.querySelectorAll('input[type="checkbox"]:checked')].map((el) => el.value);
    const projectAction = val === '__NEW__' ? 'create_new_project' : 'select_existing_project';
    const approvedActions = [projectAction, ...checkedActions];
    triggerConnect({
      mode: 'option_a_login',
      openLoginWindow: true,
      confirmProjectSetup: true,
      projectId: val === '__NEW__' ? '' : val,
      createNewProject: val === '__NEW__',
      accountFingerprint: currentPreviewAccountFingerprint,
      approvedActions,
    });
  });
  btnConsentCancel.addEventListener('click', () => {
    consentBox.hidden = true;
    statusBanner.className = 'yt-connect-status';
    statusBanner.textContent = 'Google Cloud 프로젝트 설정을 취소했습니다. 기존 자료를 계속 보거나 다른 수집 방식을 선택할 수 있습니다.';
  });
  btnRelogin.addEventListener('click', () => triggerConnect({ mode: 'option_a_login', openLoginWindow: true, forceRelogin: true, confirmProjectSetup: false }));
  btnShowKey.addEventListener('click', () => {
    keyBox.hidden = !keyBox.hidden;
    if (!keyBox.hidden) keyInput.focus();
  });
  btnSaveKey.addEventListener('click', () => {
    const val = keyInput.value.trim();
    if (!val) {
      statusBanner.className = 'yt-connect-status is-error';
      statusBanner.textContent = 'API 키를 입력해 주세요.';
      keyInput.focus();
      return;
    }
    void triggerConnect({ mode: 'option_a_login', apiKey: val, openLoginWindow: false });
  });
  btnOptB.addEventListener('click', () => triggerConnect({ mode: 'option_b_fast' }));
  btnOptC.addEventListener('click', () => triggerConnect({ mode: 'option_c_instant' }));
  btnOptD.addEventListener('click', () => triggerConnect({ mode: 'option_d_llm' }));

  renderStatus(initialStatus);
  if (BUSY_PHASES.includes(initialStatus.phase)) {
    pollTimer = setTimeout(pollOnce, 1500);
  }
}
