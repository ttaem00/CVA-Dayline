import { addDaysIso as addDays, kstTodayDate as kstToday } from './kst-date.js';
import { toKoreanStudioError } from './studio-client.js';

const el = (tag, className = '', text = '') => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== '') n.textContent = text;
  return n;
};

const ACTIVITY_TYPE_LABELS = {
  collab: '합방',
  server: '게임 서버',
  tournament: '대회',
  story: '스토리 게임',
  event: '일반 행사',
  watchparty: '같이보기',
};

const VIDEO_KIND_LABELS = {
  youtube_edit: '편집 영상',
  youtube_full_replay: '풀 다시보기',
  youtube_short: '쇼츠',
};

const MATCH_STATUS_LABELS = {
  verified_broadcast: '원방송 연결됨',
  multi_broadcast: '여러 방송 연결됨',
  date_only: '날짜 연결됨',
  unmatched: '연결 전',
  standalone: '단독 영상',
};



export function mountStudioCurationTabs({
  imageBase = '../images/',
  postAction,
  getOverview,
  getCafeStatus = null,
  getSkin = null,
  saveSkin = null,
  uploadImageFn,
  maxArtworkBytes = 8_000_000,
  mode = 'local-loopback',
  curationContainer,
  artworkContainer,
  collabContainer = null,
  cafeContainer = undefined,
  onStatus = () => {},
  onMutated = async () => {},
  onCafeApplied = async () => {},
  onOpenRecordForBroadcast = null,
  onReviewCollabPlan = null,
  getPublicBaseUrl = null,
  onOpenScheduleMeta = null,
  renderOnSelection = false,
}) {
  let overview = null;
  let skinState = null;
  let skinDraft = null;
  let skinLoaded = false;
  let skinLoading = false;
  let skinSaving = false;
  let overviewRead = 0;
  let surface = 'plans';
  let refreshFiltersWhenVisible = false;
  const painted = new Map();
  const broadcastDrafts = new Map();
  let hasArtworkDraft = () => false;
  const activityDrafts = new Map();
  const savingActivities = new Set();
  let displayedQuery = '';
  let filterError = '';
  const savingBroadcasts = new Set();
  let broadcastSaveView = null;
  let subMode = 'broadcasts';
  let searchQuery = '';
  let filterMode = 'all';
  let selectedBroadcastKey = '';
  let openBroadcastKey = '';
  let selectedActivityId = '';
  let selectedVideoId = '';
  let onlyUnmatchedVideos = false;
  let latestCollabResult = null;
  let latestCafeScan = null;
  let cafeBrowserStatus = { active: false, cdpPort: null };
  const collabCandidateSlots = new Set();
  let collabPasteText = '';
  let collabStartDate = '';
  let collabDays = 10;
  let collabTitle = '';
  let collabGameKey = 'minecraft';
  let collabPartySize = 4;
  let collabMinParticipants = 2;
  let collabDurationHours = 3;
  let collabMemo = '';
  let collabRoomId = '';
  let collabRoomSignature = '';

  async function refreshCafeStatus() {
    if (mode !== 'local-loopback' || typeof getCafeStatus !== 'function') return;
    try {
      cafeBrowserStatus = await getCafeStatus();
    } catch {
      cafeBrowserStatus = { active: false, cdpPort: null };
    }
  }

  function paintSelectedSurface() {
    const render = {
      curation: renderCurationPanel, artwork: renderArtworkPanel, collab: renderCollabPanel,
    }[surface];
    if (!render || !overview || painted.get(surface) === overview) return;
    render();
    painted.set(surface, overview);
  }

  function showSurface(next) {
    surface = next;
    if (surface === 'curation' && refreshFiltersWhenVisible) {
      refreshFiltersWhenVisible = false;
      applyOverviewFilters();
      return;
    }
    paintSelectedSurface();
  }

  function renderOverview(data) {
    overview = data;
    if (!selectedBroadcastKey && overview.broadcasts?.length) {
      selectedBroadcastKey = overview.broadcasts[0].broadcastKey;
    }
    if (!selectedActivityId && overview.activities?.length) {
      selectedActivityId = overview.activities[0].activityId;
    }
    if (!selectedVideoId && overview.youtubeEdits?.length) {
      selectedVideoId = overview.youtubeEdits[0].videoId;
    }
    if (renderOnSelection) {
      paintSelectedSurface();
      return overview;
    }
    renderCurationPanel();
    renderArtworkPanel();
    renderCollabPanel();
    renderCafePanel();
    if (mode === 'local-loopback' && cafeContainer !== false && typeof getCafeStatus === 'function') {
      void refreshCafeStatus().then(renderCafePanel);
    }
    return overview;
  }

  async function refreshOverview() {
    const request = ++overviewRead;
    const params = new URLSearchParams();
    if (searchQuery) params.set('q', searchQuery);
    if (filterMode !== 'all') params.set('filter', filterMode);
    curationContainer?.setAttribute('aria-busy', 'true');
    try {
      const data = await getOverview(params);
      if (request !== overviewRead) return overview;
      filterError = '';
      displayedQuery = params.get('q') || '';
      return renderOverview(data);
    } catch (error) {
      if (request === overviewRead) throw error;
      return overview;
    } finally {
      if (request === overviewRead) curationContainer?.removeAttribute('aria-busy');
    }
  }

  function useOverview(data) {
    if (searchQuery || filterMode !== 'all') {
      if (!renderOnSelection || surface === 'curation') return refreshOverview();
      refreshFiltersWhenVisible = true;
    }
    overviewRead += 1;
    curationContainer?.removeAttribute('aria-busy');
    filterError = '';
    displayedQuery = '';
    return renderOverview(data);
  }

  function applyOverviewFilters() {
    void refreshOverview().catch((error) => {
      filterError = toKoreanStudioError(error, '검색 결과를 불러오지 못했습니다.');
      renderCurationPanel();
    });
  }

  function renderKpis(parent) {
    const c = overview?.counts || {};
    if (renderOnSelection) {
      const values = [
        ['정리 전', c.uncuratedBroadcasts],
        ['편집본 연결 전', c.unmatchedEdits],
      ].filter(([, value]) => value > 0);
      if (values.length) parent.append(el('p', 'studio-work-count', values.map(([label, value]) => `${label} ${value}건`).join(' · ')));
      return;
    }
    const bar = el('div', 'studio-kpi-bar');
    for (const [label, value] of [
      ['전체 방송', c.totalBroadcasts ?? 0],
      ['AI 정리 전', c.uncuratedBroadcasts ?? 0],
      ['내 수정 고정', c.lockedBroadcasts ?? 0],
      ['숨겨진 방송', c.withdrawnBroadcasts ?? 0],
      ['합방 · 시리즈 묶음', c.totalActivities ?? 0],
      ['연결 안 된 편집본', c.unmatchedEdits ?? 0],
    ]) {
      const card = el('div', 'studio-kpi-card');
      card.append(el('span', 'studio-kpi-label', label), el('strong', 'studio-kpi-value', String(value)));
      bar.append(card);
    }
    parent.append(bar);
  }

  function selectRecordFilter(id, query) {
    openBroadcastKey = '';
    filterMode = id;
    if (renderOnSelection && id !== 'locked') onlyUnmatchedVideos = false;
    searchQuery = query.trim();
    if (id === 'unmatched_edits') subMode = 'videos';
    applyOverviewFilters();
  }

  function createRecordFilters() {
    const filterBar = el('div', 'studio-filter-bar');
    const searchInput = el('input');
    searchInput.type = 'search';
    searchInput.placeholder = renderOnSelection ? '제목·게임 검색' : '방송 제목, 게임, 합방 이름, 유튜브 제목으로 찾기';
    searchInput.setAttribute('aria-label', '방송기록 검색');
    searchInput.value = searchQuery;
    const submitSearch = () => {
      const query = searchInput.value.trim();
      if (query === searchQuery && !filterError) return;
      searchQuery = query;
      openBroadcastKey = '';
      applyOverviewFilters();
    };
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        submitSearch();
      }
    });
    searchInput.addEventListener('input', (e) => {
      if (!e.isComposing && !searchInput.value && searchQuery) submitSearch();
    });
    const searchBtn = el('button', 'secondary', '검색');
    searchBtn.type = 'button';
    searchBtn.addEventListener('click', submitSearch);
    const filters = [
      ['all', '모든 상태'],
      ['uncurated', '정리 전'],
      ['locked', '수정 고정'],
      ['withdrawn', '숨김'],
      ['unmatched_edits', '편집본 연결 전'],
    ];
    filterBar.append(searchInput, searchBtn);
    if (renderOnSelection) {
      const status = el('select', 'studio-filter-select');
      status.setAttribute('aria-label', '방송기록 상태');
      for (const [id, label] of filters) status.append(new Option(label, id));
      status.value = filterMode;
      status.addEventListener('change', () => selectRecordFilter(status.value, searchInput.value));
      filterBar.append(status);
    } else {
      const chips = el('div', 'studio-chip-group');
      for (const [id, label] of filters) {
        const chip = el('button', 'studio-chip-btn', label);
        chip.type = 'button';
        chip.dataset.recordFilter = id;
        chip.setAttribute('aria-pressed', String(filterMode === id));
        chip.addEventListener('click', () => selectRecordFilter(id, searchInput.value));
        chips.append(chip);
      }
      filterBar.append(chips);
    }
    return filterBar;
  }

  function renderCurationPanel() {
    if (!curationContainer) return;
    if (!overview) {
      curationContainer.replaceChildren(el('p', 'quiet', '데이터를 불러오는 중입니다.'));
      return;
    }

    const hadSubtabFocus = curationContainer.contains(document.activeElement) && document.activeElement.matches('.studio-subtab-btn');
    // Keep the active search field in the document while a response updates the results.
    const filterBar = curationContainer.querySelector('.studio-filter-bar') || createRecordFilters();
    for (const child of Array.from(curationContainer.children)) {
      if (child !== filterBar) child.remove();
    }
    if (!filterBar.isConnected) curationContainer.append(filterBar);
    const heading = document.createDocumentFragment();
    renderKpis(heading);

    const subTabRow = el('div', 'studio-subtabs');
    for (const [id, label] of [
      ['broadcasts', '방송 내용'],
      ['activities', '서버·시리즈'],
      ['videos', '편집본 연결'],
    ]) {
      const btn = el('button', 'studio-subtab-btn', label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(subMode === id));
      btn.addEventListener('click', () => {
        openBroadcastKey = '';
        subMode = id;
        if (renderOnSelection && filterMode === 'unmatched_edits' && id !== 'videos') {
          filterMode = 'all';
          applyOverviewFilters();
        } else renderCurationPanel();
      });
      subTabRow.append(btn);
    }
    heading.append(subTabRow);
    filterBar.before(heading);
    if (hadSubtabFocus) subTabRow.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });

    const status = filterBar.querySelector('select');
    if (status) {
      status.value = filterMode;
      const search = filterBar.querySelector('input');
      search.placeholder = subMode === 'videos' ? '영상 제목 검색' : '제목·게임 검색';
    }
    for (const chip of filterBar.querySelectorAll('[data-record-filter]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.recordFilter === filterMode));
    }
    if (filterError) {
      const notice = el('p', 'studio-filter-error');
      notice.setAttribute('role', 'alert');
      notice.textContent = `${filterError} 이전 조회 결과(${displayedQuery || '전체'})를 표시하고 있습니다.`;
      curationContainer.append(notice);
    }

    const noBroadcasts = subMode === 'broadcasts' && !overview.broadcasts?.length;
    const videos = overview.youtubeEdits || [];
    const visibleVideos = subMode === 'videos' && onlyUnmatchedVideos
      ? videos.filter((v) => v.videoKind === 'youtube_edit' && v.matchStatus === 'unmatched' && !v.withdrawn)
      : videos;
    const noVideos = subMode === 'videos' && !visibleVideos.length;
    if (renderOnSelection && (noBroadcasts || noVideos)) {
      const empty = el('div', 'studio-record-empty');
      const filtered = Boolean(searchQuery || filterMode !== 'all' || (noVideos && onlyUnmatchedVideos));
      const item = noVideos ? '영상' : '방송';
      const message = filtered ? `조건에 맞는 ${item}이 없습니다.` : `아직 등록된 ${item}이 없습니다.`;
      const notice = el('p', '', message);
      notice.setAttribute('role', 'status');
      empty.append(notice);
      if (filtered) {
        const clear = el('button', 'secondary', `전체 ${item} 보기`);
        clear.type = 'button';
        clear.addEventListener('click', () => {
          const search = filterBar.querySelector('input');
          search.value = '';
          search.focus();
          selectRecordFilter('all', '');
        });
        empty.append(clear);
      }
      curationContainer.append(empty);
    } else if (subMode === 'broadcasts') renderBroadcastCurationView(curationContainer);
    else if (subMode === 'activities') renderActivityGroupsView(curationContainer);
    else renderVideoRelinkView(curationContainer, visibleVideos);
  }

  function renderBroadcastCurationView(parent) {
    const split = el('div', 'studio-split-grid studio-broadcast-view');
    const listPane = el('div', 'studio-list-pane');
    const items = overview.broadcasts || [];
    const detailPane = el('div', 'studio-detail-pane');
    const initial = items.find((broadcast) => broadcast.broadcastKey === selectedBroadcastKey) || items[0] || null;
    selectedBroadcastKey = initial?.broadcastKey || '';
    if (openBroadcastKey !== selectedBroadcastKey) openBroadcastKey = '';
    const cards = new Map();
    const work = el('div', 'studio-broadcast-work');
    const back = el('button', 'studio-record-back', '← 방송 목록');
    back.type = 'button';
    back.addEventListener('click', () => {
      openBroadcastKey = '';
      split.classList.remove('is-editing');
      cards.get(selectedBroadcastKey)?.focus();
    });
    work.append(back, detailPane);
    split.classList.toggle('is-editing', Boolean(openBroadcastKey));
    if (!items.length) {
      listPane.append(el('p', 'empty-state', '조건에 맞는 방송이 없습니다.'));
    } else {
      for (const b of items.slice(0, 120)) {
        const card = el('button', 'studio-list-card' + (b.broadcastKey === selectedBroadcastKey ? ' is-selected' : ''));
        card.type = 'button';
        card.setAttribute('aria-pressed', String(b.broadcastKey === selectedBroadcastKey));
        cards.set(b.broadcastKey, card);
        const top = el('div', 'studio-card-top');
        top.append(el('span', '', `${b.date} · ${b.category || '카테고리 없음'}`));
        if (!renderOnSelection && b.score != null) top.append(el('span', '', `점수 ${b.score}`));
        const title = el('div', 'studio-card-title', b.displayTitle || b.title || '(제목 없음)');
        const badges = el('div', 'studio-badge-row');
        if (b.isKey) badges.append(el('span', 'studio-pill is-key', '핵심'));
        if (b.managerLocked) badges.append(el('span', 'studio-pill is-locked', '수정 고정'));
        if (b.withdrawn) badges.append(el('span', 'studio-pill is-withdrawn', '숨김'));
        if (!b.whatHappened) badges.append(el('span', 'studio-pill', 'AI 정리 전'));
        let draftMark = null;
        if (renderOnSelection) {
          draftMark = el('strong', 'studio-row-draft', '저장 전 변경');
          draftMark.hidden = !broadcastDrafts.has(b.broadcastKey);
          badges.prepend(draftMark);
          top.append(badges);
          card.append(title, top);
        } else {
          card.append(top, title);
          if (badges.childElementCount) card.append(badges);
        }
        card.addEventListener('click', () => {
          if (selectedBroadcastKey !== b.broadcastKey) {
            const previous = cards.get(selectedBroadcastKey);
            previous?.classList.remove('is-selected');
            previous?.setAttribute('aria-pressed', 'false');
            selectedBroadcastKey = b.broadcastKey;
            card.classList.add('is-selected');
            card.setAttribute('aria-pressed', 'true');
            renderBroadcastEditor(detailPane, b, draftMark);
          }
          openBroadcastKey = b.broadcastKey;
          split.classList.add('is-editing');
          const heading = detailPane.querySelector('h3');
          const bounds = heading.getBoundingClientRect();
          if (back.offsetHeight || bounds.top < 0 || bounds.bottom > window.innerHeight) {
            if (back.offsetHeight) back.scrollIntoView({ block: 'nearest' });
            else detailPane.scrollIntoView({ block: 'start' });
            heading.focus({ preventScroll: true });
          }
        });
        listPane.append(card);
      }
    }

    renderBroadcastEditor(detailPane, initial, cards.get(selectedBroadcastKey)?.querySelector('.studio-row-draft'));
    split.append(listPane, work);
    parent.append(split);
  }

  function renderBroadcastEditor(detailPane, current, draftMark) {
    broadcastSaveView = null;
    detailPane.replaceChildren();
    if (!current) {
      detailPane.append(el('p', 'quiet', '왼쪽에서 다듬을 방송을 선택하세요.'));
    } else {
      const previewBox = el('div', 'studio-preview-card');
      const previewEye = el('span', renderOnSelection ? 'quiet' : 'studio-preview-eyebrow');
      const previewTitle = el('h4');
      const previewSummary = el('p');
      const previewWhy = el('p', 'quiet');
      previewBox.append(previewEye, previewTitle, previewSummary, previewWhy);

      const form = el('form');
      form.className = 'studio-detail-form';

      const stored = {
        displayTitle: current.displayTitle || '',
        roleLabel: current.roleLabel || '',
        whatHappened: current.whatHappened || '',
        whyWatch: current.whyWatch || '',
        isKey: Boolean(current.isKey),
        managerLocked: current.curationSource ? Boolean(current.managerLocked) : true,
        withdrawn: Boolean(current.withdrawn),
        activityIds: [...(current.activityIds || [])].sort(),
      };
      const key = current.broadcastKey;
      const draft = broadcastDrafts.get(key) || stored;
      const fieldDisplayTitle = el('input');
      fieldDisplayTitle.maxLength = 300;
      fieldDisplayTitle.value = draft.displayTitle;
      fieldDisplayTitle.placeholder = current.title || '카드에 보여줄 깔끔한 제목';

      const fieldRoleLabel = el('input');
      fieldRoleLabel.maxLength = 120;
      fieldRoleLabel.value = draft.roleLabel;
      fieldRoleLabel.placeholder = '예: 본편 · 1부 마크 · 결승';

      const fieldWhat = el('textarea');
      fieldWhat.rows = 3;
      fieldWhat.maxLength = 1000;
      fieldWhat.value = draft.whatHappened;

      const fieldWhy = el('textarea');
      fieldWhy.rows = 2;
      fieldWhy.maxLength = 500;
      fieldWhy.value = draft.whyWatch;

      const chkKey = el('input');
      chkKey.type = 'checkbox';
      chkKey.checked = draft.isKey;

      const chkLocked = el('input');
      chkLocked.type = 'checkbox';
      chkLocked.checked = draft.managerLocked;

      const chkWithdrawn = el('input');
      chkWithdrawn.type = 'checkbox';
      chkWithdrawn.checked = draft.withdrawn;

      const selectedActs = new Set(draft.activityIds);

      const syncPreview = () => {
        const effTitle = fieldDisplayTitle.value.trim() || current.title || '(제목 없음)';
        const role = fieldRoleLabel.value.trim();
        previewEye.textContent = [current.date, role || current.category || '방송', chkKey.checked && '대표 방송'].filter(Boolean).join(' · ');
        previewTitle.textContent = effTitle;
        previewSummary.textContent = fieldWhat.value.trim() || '방송 요약이 아직 비어 있습니다.';
        previewWhy.textContent = fieldWhy.value.trim() ? `볼거리: ${fieldWhy.value.trim()}` : '';
      };
      [fieldDisplayTitle, fieldRoleLabel, fieldWhat, fieldWhy].forEach((n) => n.addEventListener('input', syncPreview));
      chkKey.addEventListener('change', syncPreview);
      syncPreview();

      const wrapField = (labelText, node) => {
        const l = el('label', '', labelText);
        l.append(node);
        return l;
      };

      const flagGrid = el('div', 'studio-checkbox-grid');
      const mkCheck = (input, text) => {
        const l = el('label', 'studio-check-pill');
        l.append(input, el('span', '', text));
        return l;
      };
      flagGrid.append(
        mkCheck(chkKey, '대표 추천 방송'),
        mkCheck(chkLocked, '내 수정 내용 고정 (AI 덮어쓰기 방지)'),
        mkCheck(chkWithdrawn, '화면에서 숨기기'),
      );

      const actWrap = el('details', 'studio-record-options');
      actWrap.append(el('summary', '', '연결된 서버·시리즈'));
      actWrap.open = selectedActs.size > 0;
      const actGrid = el('div', 'studio-checkbox-grid');
      for (const act of (overview.activities || []).filter((a) => !a.withdrawn)) {
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = selectedActs.has(act.activityId);
        cb.addEventListener('change', () => {
          if (cb.checked) selectedActs.add(act.activityId);
          else selectedActs.delete(act.activityId);
        });
        actGrid.append(mkCheck(cb, `${act.title} (${ACTIVITY_TYPE_LABELS[act.semanticType || act.activityType] || act.activityType})`));
      }
      actWrap.append(actGrid);

      const actions = el('div', 'studio-action-row');
      if (typeof onOpenRecordForBroadcast === 'function') {
        const recEditBtn = el('button', 'secondary', '방송 시각과 구간 수정');
        recEditBtn.type = 'button';
        recEditBtn.addEventListener('click', () => onOpenRecordForBroadcast(current));
        actions.append(recEditBtn);
      }
      const saveBtn = el('button', 'primary', '방송 내용 저장');
      saveBtn.type = 'submit';
      const draftNote = el('p', 'quiet studio-draft-note', '저장하지 않은 변경');
      actions.append(draftNote, saveBtn);

      const readDraft = () => ({
        displayTitle: fieldDisplayTitle.value,
        roleLabel: fieldRoleLabel.value,
        whatHappened: fieldWhat.value,
        whyWatch: fieldWhy.value,
        isKey: chkKey.checked,
        managerLocked: chkLocked.checked,
        withdrawn: chkWithdrawn.checked,
        activityIds: [...selectedActs].sort(),
      });
      const syncDraftNote = () => {
        draftNote.hidden = !broadcastDrafts.has(key);
        if (draftMark) draftMark.hidden = draftNote.hidden;
      };
      const storedDraft = JSON.stringify(stored);
      const rememberDraft = () => {
        const edited = readDraft();
        if (JSON.stringify(edited) === storedDraft) broadcastDrafts.delete(key);
        else broadcastDrafts.set(key, edited);
        syncDraftNote();
      };
      const syncSave = () => {
        const saving = savingBroadcasts.has(key);
        saveBtn.setAttribute('aria-disabled', String(saving));
        saveBtn.textContent = saving ? '저장 중…' : '방송 내용 저장';
      };
      syncDraftNote();
      broadcastSaveView = { key, syncSave };
      syncSave();
      form.addEventListener('input', rememberDraft);
      form.addEventListener('change', rememberDraft);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (savingBroadcasts.has(key)) return;
        const submitted = readDraft();
        savingBroadcasts.add(key);
        syncSave();
        try {
          const { activityIds, ...fields } = submitted;
          const changed = JSON.stringify(activityIds) !== JSON.stringify(stored.activityIds);
          await postAction('studio/curation/edit', {
            ...fields,
            ...(changed ? { activityIds } : {}),
            broadcastKey: key,
            date: current.date,
            displayTitle: submitted.displayTitle.trim(),
            roleLabel: submitted.roleLabel.trim(),
            whatHappened: submitted.whatHappened.trim(),
            whyWatch: submitted.whyWatch.trim(),
          });
        } catch (err) {
          onStatus(toKoreanStudioError(err, '내용 저장에 실패했습니다.'), true);
          return;
        } finally {
          savingBroadcasts.delete(key);
          if (broadcastSaveView?.key === key) broadcastSaveView.syncSave();
        }
        const latest = broadcastDrafts.get(key);
        if (JSON.stringify(latest) === JSON.stringify(submitted)) broadcastDrafts.delete(key);
        syncDraftNote();
        const restoreFocus = document.activeElement === saveBtn;
        try {
          await onMutated();
          await refreshOverview();
          if (restoreFocus && document.activeElement === document.body && selectedBroadcastKey === key) {
            curationContainer?.querySelector('.studio-detail-pane h3')?.focus({ preventScroll: true });
          }
          onStatus('방송 내용을 저장했습니다.');
        } catch {
          onStatus('방송 내용을 저장했습니다. 목록을 새로고침해 반영을 확인해 주세요.', true);
        }
      });

      form.append(
        wrapField('표시 제목', fieldDisplayTitle),
        wrapField('부제', fieldRoleLabel),
        wrapField('방송 요약', fieldWhat),
        wrapField('볼거리', fieldWhy),
        flagGrid,
        actWrap,
        actions,
      );
      const heading = el('h3', '', current.title);
      heading.tabIndex = -1;
      if (renderOnSelection) {
        const preview = el('details', 'studio-record-options');
        preview.append(el('summary', '', '카드 미리보기'), previewBox);
        detailPane.append(heading, form, preview);
        return;
      }

      const quickPills = el('div', 'studio-badge-row');
      const quickLockBtn = el('button', 'studio-mini-pill-btn' + (current.managerLocked ? ' is-active' : ''), current.managerLocked ? '📌 수정 고정됨' : '📌 내 수정 고정');
      quickLockBtn.type = 'button';
      quickLockBtn.addEventListener('click', async () => {
        quickLockBtn.disabled = true;
        try {
          await postAction('studio/lock', {
            targetType: 'broadcast',
            targetKey: current.broadcastKey,
            managerLocked: !current.managerLocked,
          });
          await onMutated();
          await refreshOverview();
          onStatus(current.managerLocked ? '수정 고정을 해제했습니다.' : '내 수정 내용을 고정했습니다(AI 덮어쓰기 방지).');
        } catch (err) {
          onStatus(toKoreanStudioError(err, '상태 변경에 실패했습니다.'), true);
        } finally {
          quickLockBtn.disabled = false;
        }
      });
      const quickHideBtn = el('button', 'studio-mini-pill-btn' + (current.withdrawn ? ' is-active' : ''), current.withdrawn ? '👁️ 화면 숨김됨 (복구)' : '👁️ 화면에서 숨기기');
      quickHideBtn.type = 'button';
      quickHideBtn.addEventListener('click', async () => {
        quickHideBtn.disabled = true;
        try {
          await postAction('studio/lock', {
            targetType: 'broadcast',
            targetKey: current.broadcastKey,
            withdrawn: !current.withdrawn,
          });
          await onMutated();
          await refreshOverview();
          onStatus(current.withdrawn ? '방송을 다시 공개 목록에 복구했습니다.' : '방송을 공개 화면에서 숨겼습니다.');
        } catch (err) {
          onStatus(toKoreanStudioError(err, '상태 변경에 실패했습니다.'), true);
        } finally {
          quickHideBtn.disabled = false;
        }
      });
      quickPills.append(quickLockBtn, quickHideBtn);

      detailPane.append(heading, quickPills, previewBox, form);
    }
  }

  function renderActivityGroupsView(parent) {
    const split = el('div', 'studio-split-grid');
    const listPane = el('div', 'studio-list-pane');
    const newBtn = el('button', 'secondary', '서버·시리즈 추가');
    newBtn.type = 'button';
    newBtn.addEventListener('click', () => {
      selectedActivityId = '__NEW__';
      renderCurationPanel();
    });
    listPane.append(newBtn);

    const acts = overview.activities || [];
    for (const act of acts) {
      const btn = el('button', 'studio-list-card' + (act.activityId === selectedActivityId ? ' is-selected' : ''));
      btn.type = 'button';
      const top = el('div', 'studio-card-top');
      top.append(
        el('span', '', ACTIVITY_TYPE_LABELS[act.semanticType || act.activityType] || act.activityType),
        el('span', '', `${act.memberCount || 0}회 방송`),
      );
      const badges = el('div', 'studio-badge-row');
      if (act.withdrawn) badges.append(el('span', 'studio-pill is-withdrawn', '숨김'));
      btn.append(top, el('div', 'studio-card-title', act.title), badges);
      btn.addEventListener('click', () => {
        selectedActivityId = act.activityId;
        renderCurationPanel();
      });
      listPane.append(btn);
    }

    const detailPane = el('div', 'studio-detail-pane');
    const isNew = selectedActivityId === '__NEW__' || !acts.length;
    const current = isNew ? null : (acts.find((a) => a.activityId === selectedActivityId) || acts[0] || null);
    if (current && !isNew) selectedActivityId = current.activityId;

    const form = el('form');
    const draftKey = current?.activityId || '__NEW__';
    const stored = {
      title: current?.title || '',
      type: current?.semanticType || current?.activityType || 'collab',
      aliases: (current?.aliases || []).join(', '),
      summary: current?.summary || '',
      merge: '',
      members: (current?.members || []).map((member) => member.broadcastKey).sort(),
    };
    const draft = activityDrafts.get(draftKey) || stored;
    const titleIn = el('input');
    titleIn.required = true;
    titleIn.maxLength = 200;
    titleIn.value = draft.title;
    titleIn.placeholder = '예: 마크 생존 서버, FPS 내전 합방';

    const typeSel = el('select');
    for (const [val, label] of Object.entries(ACTIVITY_TYPE_LABELS)) {
      const opt = el('option', '', label);
      opt.value = val;
      typeSel.append(opt);
    }
    typeSel.value = draft.type;

    const aliasesIn = el('input');
    aliasesIn.value = draft.aliases;
    aliasesIn.placeholder = '별명들을 쉼표(,)로 구분해 입력';

    const summaryIn = el('textarea');
    summaryIn.rows = 2;
    summaryIn.maxLength = 500;
    summaryIn.value = draft.summary;

    const mergeSel = el('select');
    mergeSel.append(new Option('선택 안 함', ''));
    for (const other of acts) {
      if (!other.withdrawn && other.activityId !== current?.activityId) {
        const opt = el('option', '', `${other.title} (${other.memberCount || 0}회)`);
        opt.value = other.activityId;
        mergeSel.append(opt);
      }
    }

    mergeSel.value = draft.merge;
    const memberSearch = el('input');
    memberSearch.type = 'search';
    memberSearch.placeholder = '소속 방송 고르기 (날짜나 제목으로 필터)';
    const selectedMemberKeys = new Set(draft.members);
    const memberGrid = el('div', 'studio-checkbox-grid');
    const renderMembers = () => {
      memberGrid.replaceChildren();
      const q = memberSearch.value.trim().toLowerCase();
      const cands = (overview.broadcasts || [])
        .filter((b) => !b.withdrawn && (!q || `${b.date} ${b.displayTitle} ${b.title} ${b.category}`.toLowerCase().includes(q)))
        .slice(0, 36);
      for (const b of cands) {
        const lbl = el('label', 'studio-check-pill');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = selectedMemberKeys.has(b.broadcastKey);
        cb.addEventListener('change', () => {
          if (cb.checked) selectedMemberKeys.add(b.broadcastKey);
          else selectedMemberKeys.delete(b.broadcastKey);
        });
        lbl.append(cb, el('span', '', `${b.date} · ${(b.displayTitle || b.title || '').slice(0, 26)}`));
        memberGrid.append(lbl);
      }
    };
    memberSearch.addEventListener('input', renderMembers);
    renderMembers();

    const wrap = (label, node) => {
      const l = el('label', '', label);
      l.append(node);
      return l;
    };

    const actions = el('div', 'studio-action-row');
    if (current) {
      const withdrawBtn = el('button', 'secondary', current.withdrawn ? '그룹 복구' : '그룹 숨기기');
      withdrawBtn.type = 'button';
      withdrawBtn.addEventListener('click', async () => {
        withdrawBtn.disabled = true;
        try {
          await postAction('studio/lock', {
            targetType: 'activity',
            targetKey: current.activityId,
            withdrawn: !current.withdrawn,
          });
          await onMutated();
          await refreshOverview();
          onStatus(current.withdrawn ? '활동 그룹을 복구했습니다.' : '활동 그룹을 공개 화면에서 숨겼습니다.');
        } catch (err) {
          onStatus(toKoreanStudioError(err, '처리하지 못했습니다.'), true);
        } finally {
          withdrawBtn.disabled = false;
        }
      });
      actions.append(withdrawBtn);
    }
    const saveBtn = el('button', 'primary', isNew ? '새 그룹 저장' : '변경 저장');
    saveBtn.type = 'submit';
    const draftNote = el('span', 'quiet studio-draft-note', '저장하지 않은 변경');
    const remember = () => {
      const value = {
        title: titleIn.value, type: typeSel.value, aliases: aliasesIn.value,
        summary: summaryIn.value, merge: mergeSel.value, members: [...selectedMemberKeys].sort(),
      };
      if (JSON.stringify(value) === JSON.stringify(stored)) activityDrafts.delete(draftKey);
      else activityDrafts.set(draftKey, value);
      draftNote.hidden = !activityDrafts.has(draftKey);
    };
    form.addEventListener('input', remember);
    form.addEventListener('change', remember);
    draftNote.hidden = !activityDrafts.has(draftKey);
    saveBtn.disabled = savingActivities.has(draftKey);
    actions.append(draftNote, saveBtn);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (savingActivities.has(draftKey)) return;
      if (mergeSel.value && !window.confirm(`‘${mergeSel.selectedOptions[0].textContent}’ 그룹을 ‘${titleIn.value}’에 합칠까요?`)) return;
      savingActivities.add(draftKey);
      const submitted = activityDrafts.get(draftKey);
      saveBtn.disabled = true;
      try {
        const res = await postAction('studio/activity/upsert', {
          ...(current && !isNew ? { activityId: current.activityId } : {}),
          title: titleIn.value.trim(),
          activityType: typeSel.value,
          aliases: aliasesIn.value.split(',').map((s) => s.trim()).filter(Boolean),
          summary: summaryIn.value.trim(),
          broadcastKeys: [...selectedMemberKeys],
          ...(mergeSel.value ? { mergeFromActivityId: mergeSel.value } : {}),
        });
        const latest = activityDrafts.get(draftKey);
        if (latest === submitted) activityDrafts.delete(draftKey);
        else if (latest && res?.activityId && res.activityId !== draftKey) {
          activityDrafts.set(res.activityId, latest);
          activityDrafts.delete(draftKey);
        }
        if ((selectedActivityId === draftKey || !selectedActivityId) && res?.activityId) selectedActivityId = res.activityId;
        try {
          await onMutated();
          await refreshOverview();
          onStatus('서버·시리즈를 저장했습니다.');
        } catch {
          onStatus('저장했습니다. 최신 목록을 확인하려면 새로고침해 주세요.', true);
        }
      } catch (err) {
        onStatus(toKoreanStudioError(err, '활동 그룹 저장에 실패했습니다.'), true);
      } finally {
        savingActivities.delete(draftKey);
        saveBtn.disabled = false;
        if (surface === 'curation' && subMode === 'activities' && !saveBtn.isConnected) renderCurationPanel();
      }
    });

    form.append(
      el('h3', '', isNew ? '새 서버·시리즈' : current.title),
      wrap('그룹 이름', titleIn),
      wrap('활동 성격', typeSel),
      wrap('별명 (쉼표로 구분)', aliasesIn),
      wrap('그룹 설명', summaryIn),
      wrap('합칠 중복 그룹', mergeSel),
      wrap('포함할 방송 검색 · 선택', memberSearch),
      memberGrid,
      actions,
    );
    detailPane.append(form);
    split.append(listPane, detailPane);
    parent.append(split);
  }

  function renderVideoRelinkView(parent, videos) {
    // The local status menu already filters unmatched edits. Keep their intersection with locked edits.
    if (!renderOnSelection || filterMode === 'locked') {
      const toggleRow = el('div', 'studio-action-row');
      toggleRow.style.justifyContent = 'flex-start';
      toggleRow.style.borderTop = '0';
      toggleRow.style.paddingTop = '0';
      const onlyUnmatchedBtn = el('button', 'studio-chip-btn', '방송 연결 안 된 편집본만 보기');
      onlyUnmatchedBtn.type = 'button';
      onlyUnmatchedBtn.setAttribute('aria-pressed', String(onlyUnmatchedVideos));
      onlyUnmatchedBtn.addEventListener('click', () => {
        onlyUnmatchedVideos = !onlyUnmatchedVideos;
        renderCurationPanel();
      });
      toggleRow.append(onlyUnmatchedBtn);
      parent.append(toggleRow);
    }

    const split = el('div', 'studio-split-grid');
    const listPane = el('div', 'studio-list-pane');

    for (const v of videos.slice(0, 120)) {
      const btn = el('button', 'studio-list-card' + (v.videoId === selectedVideoId ? ' is-selected' : ''));
      btn.type = 'button';
      const row = el('div', 'studio-video-row');
      const img = el('img', 'studio-video-thumb');
      img.src = v.thumbnailUrl;
      img.alt = '';
      img.loading = 'lazy';
      const metaBox = el('div');
      const top = el('div', 'studio-card-top');
      const kindLabel = VIDEO_KIND_LABELS[v.videoKind] || '유튜브 영상';
      const matchLabel = MATCH_STATUS_LABELS[v.matchStatus] || '연결 확인';
      top.append(el('span', '', `${v.publishedOn || ''} · ${kindLabel}`), el('span', '', matchLabel));
      const badges = el('div', 'studio-badge-row');
      if (v.agentStandaloneLocked) badges.append(el('span', 'studio-pill is-locked', '단독 영상'));
      if (v.managerLocked) badges.append(el('span', 'studio-pill is-locked', '고정'));
      if (v.withdrawn) badges.append(el('span', 'studio-pill is-withdrawn', '숨김'));
      metaBox.append(top, el('div', 'studio-card-title', v.title || v.videoId), badges);
      row.append(img, metaBox);
      btn.append(row);
      btn.addEventListener('click', () => {
        selectedVideoId = v.videoId;
        renderCurationPanel();
      });
      listPane.append(btn);
    }
    if (!videos.length) listPane.append(el('p', 'empty-state', '표시할 유튜브 영상이 없습니다.'));

    const detailPane = el('div', 'studio-detail-pane');
    const current = videos.find((v) => v.videoId === selectedVideoId) || videos[0] || null;
    if (!current) {
      detailPane.append(el('p', 'quiet', '왼쪽에서 연결을 관리할 유튜브 영상을 선택하세요.'));
    } else {
      selectedVideoId = current.videoId;
      const relSel = el('select');
      for (const [val, label] of [['broadcast_edit', '방송 편집본 연결'], ['broadcast_replay', '방송 다시보기 연결']]) {
        const opt = el('option', '', label);
        opt.value = val;
        relSel.append(opt);
      }
      relSel.value = current.videoKind === 'youtube_full_replay' ? 'broadcast_replay' : 'broadcast_edit';

      const topicIn = el('input');
      topicIn.value = current.topicHint || '';
      topicIn.maxLength = 220;
      topicIn.placeholder = '예: 마크 생존 1일차 합방 하이라이트';

      const targetSearch = el('input');
      targetSearch.type = 'search';
      targetSearch.placeholder = '연결할 원방송 날짜 또는 제목 검색';
      const selectedTargetKeys = new Set(current.matchedBroadcastKeys || []);
      const targetsGrid = el('div', 'studio-checkbox-grid');
      const renderTargets = () => {
        targetsGrid.replaceChildren();
        const q = targetSearch.value.trim().toLowerCase();
        const cands = (overview.broadcasts || [])
          .filter((b) => !b.withdrawn && (!q || `${b.date} ${b.displayTitle} ${b.title} ${b.category}`.toLowerCase().includes(q)))
          .slice(0, 36);
        for (const b of cands) {
          const lbl = el('label', 'studio-check-pill');
          const cb = el('input');
          cb.type = 'checkbox';
          cb.checked = selectedTargetKeys.has(b.broadcastKey);
          cb.addEventListener('change', () => {
            if (cb.checked) selectedTargetKeys.add(b.broadcastKey);
            else selectedTargetKeys.delete(b.broadcastKey);
          });
          lbl.append(cb, el('span', '', `${b.date} · ${(b.displayTitle || b.title || '').slice(0, 26)}`));
          targetsGrid.append(lbl);
        }
      };
      targetSearch.addEventListener('input', renderTargets);
      renderTargets();

      const wrap = (label, node) => {
        const l = el('label', '', label);
        l.append(node);
        return l;
      };

      const actions = el('div', 'studio-action-row');
      const unlinkBtn = el('button', 'secondary', '잘못된 연결만 해제');
      unlinkBtn.type = 'button';
      const standaloneBtn = el('button', 'secondary', '원방송 없는 단독 영상');
      standaloneBtn.type = 'button';
      const withdrawBtn = el('button', 'secondary', current.withdrawn ? '다시 보이기' : '화면에서 숨기기');
      withdrawBtn.type = 'button';
      const saveBtn = el('button', 'primary', '선택한 방송과 연결 저장');
      saveBtn.type = 'button';

      const runRelink = async (payload, okMsg) => {
        [unlinkBtn, standaloneBtn, withdrawBtn, saveBtn].forEach((b) => { b.disabled = true; });
        try {
          await postAction('studio/video/relink', payload);
          await onMutated();
          await refreshOverview();
          onStatus(okMsg);
        } catch (err) {
          onStatus(toKoreanStudioError(err, '영상 연결 변경에 실패했습니다.'), true);
        } finally {
          [unlinkBtn, standaloneBtn, withdrawBtn, saveBtn].forEach((b) => { b.disabled = false; });
        }
      };

      unlinkBtn.addEventListener('click', () => runRelink({
        platform: current.platform,
        videoId: current.videoId,
        mode: 'unlink',
        clearLinks: true,
        topicHint: topicIn.value.trim(),
      }, '기존 방송 연결을 해제했습니다.'));

      standaloneBtn.addEventListener('click', () => runRelink({
        platform: current.platform,
        videoId: current.videoId,
        mode: 'standalone',
        clearLinks: true,
        topicHint: topicIn.value.trim(),
      }, '원방송 없는 단독 영상으로 잠갔습니다.'));

      withdrawBtn.addEventListener('click', async () => {
        withdrawBtn.disabled = true;
        try {
          await postAction('studio/lock', {
            targetType: 'video',
            targetKey: `${current.platform}:${current.videoId}`,
            withdrawn: !current.withdrawn,
          });
          await onMutated();
          await refreshOverview();
          onStatus(current.withdrawn ? '영상을 다시 노출하도록 복구했습니다.' : '영상을 공개 화면에서 제외했습니다.');
        } catch (err) {
          onStatus(toKoreanStudioError(err, '처리하지 못했습니다.'), true);
        } finally {
          withdrawBtn.disabled = false;
        }
      });

      saveBtn.addEventListener('click', () => runRelink({
        platform: current.platform,
        videoId: current.videoId,
        mode: 'match',
        relation: relSel.value,
        broadcastKeys: [...selectedTargetKeys],
        topicHint: topicIn.value.trim(),
        managerLocked: true,
      }, '유튜브 영상과 원방송 연결을 저장했습니다.'));

      actions.append(withdrawBtn, unlinkBtn, standaloneBtn, saveBtn);
      detailPane.append(
        el('h3', '', current.title || current.videoId),
        el('p', 'quiet', `게시일 ${current.publishedOn || '미상'} · 현재 연결 방송: ${(current.broadcastDates || []).join(', ') || '없음'}`),
        wrap('연결 방식', relSel),
        wrap('영상 한줄 설명', topicIn),
        wrap('연결할 원방송 찾기', targetSearch),
        targetsGrid,
        actions,
      );
    }

    split.append(listPane, detailPane);
    parent.append(split);
  }

  function normalizeScheduleForMeet(sched) {
    const schedules = {};
    for (const ev of sched?.events || []) {
      const date = String(ev?.date || '').slice(0, 10);
      if (!date) continue;
      if (ev.kind === 'off') {
        schedules[date] = { status: 'off', title: ev.title || '휴방' };
      } else if (ev.status === 'confirmed') {
        schedules[date] = {
          status: 'confirmed',
          title: ev.visual?.displayName || ev.title || '방송',
          startTime: ev.startAt?.slice(11, 16) || '19:00',
        };
      } else if (!schedules[date]) {
        schedules[date] = { status: 'pending', title: ev.title || '미정' };
      }
    }
    return { schedules };
  }

  function renderCollabPanel() {
    const target = collabContainer || artworkContainer;
    if (!target) return;
    if (collabContainer) collabContainer.replaceChildren();
    if (!overview) {
      if (collabContainer) collabContainer.append(el('p', 'quiet', '불러오는 중입니다.'));
      return;
    }

    const core = typeof window !== 'undefined' ? window.DaylineCollabMeet : null;
    if (!collabStartDate) collabStartDate = kstToday();

    const hostName = overview.streamerName || '내 채널';
    const sched = overview.scheduleState?.published || overview.scheduleState?.draft || { events: [] };
    const schedForMeet = normalizeScheduleForMeet(sched);

    if (core) {
      const wrapL = (txt, n) => { const l = el('label', '', txt); l.append(n); return l; };

      const publicBase = typeof getPublicBaseUrl === 'function' ? String(getPublicBaseUrl() || '').replace(/\/+$/, '') : '';
      const shareBase = publicBase || window.location.href.replace(/\/(?:studio|admin)\/.*$/i, '');
      const localShare = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)/i.test(shareBase);

      const pollCard = el('section', 'studio-section-card studio-meet-poll');
      pollCard.append(el('h3', '', '합방 모집'));

      const metaRow = el('div', 'studio-meet-fields');
      const titleIn = el('input');
      titleIn.value = collabTitle;
      titleIn.maxLength = 80;
      titleIn.placeholder = '예: 마크 4인 생존 합방';

      const gameSel = el('select');
      for (const gp of (core.GAME_PRESETS || [])) {
        const o = el('option', '', `${gp.badge} ${gp.label}`);
        o.value = gp.key;
        gameSel.append(o);
      }
      gameSel.value = collabGameKey;

      const partySel = el('select');
      for (const [val, lbl] of [['2', '2인 합방'], ['4', '4인 풀파티'], ['5', '5인 스쿼드'], ['6', '6인'], ['8', '8인 내전'], ['10', '10인 내전']]) {
        const o = el('option', '', lbl);
        o.value = val;
        partySel.append(o);
      }
      partySel.value = String(collabPartySize);

      const minimumSel = el('select');
      for (let n = 2; n <= 16; n++) {
        minimumSel.add(new Option(n + '명', String(n)));
      }
      minimumSel.value = String(collabMinParticipants);
      const durSel = el('select');
      for (const [val, lbl] of [['2', '약 2시간'], ['3', '약 3시간'], ['4', '약 4시간'], ['5', '5시간+']]) {
        const o = el('option', '', lbl);
        o.value = val;
        durSel.append(o);
      }
      durSel.value = String(collabDurationHours);

      const startIn = el('input');
      startIn.type = 'date';
      startIn.value = collabStartDate;

      const daysSel = el('select');
      for (const [val, lbl] of [['7', '7일 (1주)'], ['10', '10일'], ['14', '14일 (2주)']]) {
        const o = el('option', '', lbl);
        o.value = val;
        daysSel.append(o);
      }
      daysSel.value = String(collabDays);

      const memoIn = el('input');
      memoIn.value = collabMemo;
      memoIn.maxLength = 180;
      memoIn.placeholder = '예: 1부 개인방송 후 밤 8시쯤 모여 3시간 정도 진행 예정입니다!';
      memoIn.addEventListener('input', () => { collabMemo = memoIn.value; repaintMeet(); });

      const basics = el('div', 'studio-meet-basics');
      basics.append(wrapL('합방 제목', titleIn), wrapL('시작 날짜', startIn));
      const settings = el('details', 'studio-record-options studio-meet-settings');
      const settingsSummary = el('summary', '', '모집 조건');
      const settingsMeta = el('span', 'studio-meet-settings-meta');
      settingsSummary.append(settingsMeta);
      settings.append(settingsSummary);
      metaRow.append(
        wrapL('게임 · 콘텐츠', gameSel),
        wrapL('모집 희망 인원', partySel),
        wrapL('확정 최소 인원', minimumSel),
        wrapL('예상 시간', durSel),
        wrapL('후보 기간', daysSel),
      );
      settings.append(metaRow, wrapL('참여 안내 메모 (선택)', memoIn));
      pollCard.append(basics, settings);

      const candidates = el('div', 'studio-meet-candidates');
      const candidateCopy = el('div');
      const candidateTitle = el('h4', '', '후보 시간');
      candidateTitle.id = 'studio-meet-table-title';
      const candidateState = el('p', 'quiet');
      candidateState.setAttribute('role', 'status');
      candidateCopy.append(candidateTitle, candidateState);
      const clearGridBtn = el('button', 'secondary', '선택 지우기');
      clearGridBtn.type = 'button';
      candidates.append(candidateCopy, clearGridBtn);

      const gridHost = el('div', 'studio-meet-grid-wrap');
      const table = el('table', 'studio-meet-grid');
      table.setAttribute('aria-labelledby', candidateTitle.id);
      gridHost.append(table);
      const focusCandidate = (button) => {
        if (!button) return;
        button.focus({ preventScroll: true });
        button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      };

      const legend = el('div', 'studio-meet-legend');
      for (const [cls, text] of [['cand', '후보'], ['busy', '기존 방송 · 휴방']]) {
        const item = el('span', 'studio-meet-leg-item');
        const dot = el('i', `studio-meet-dot ${cls}`);
        item.append(dot, document.createTextNode(text));
        legend.append(item);
      }

      const replyCard = el('section', 'studio-section-card');
      replyCard.append(
        el('h3', '', '받은 응답'),
      );
      const replyArea = el('textarea');
      replyArea.rows = 4;
      replyArea.value = collabPasteText;
      replyArea.placeholder = '참가자가 보낸 응답 메시지 전체를 붙여넣으세요.';
      const heatOut = el('div', 'studio-meet-heatmap-box');
      const copyField = el('textarea', 'studio-share-copy');
      copyField.readOnly = true;
      copyField.rows = 4;
      copyField.hidden = true;
      copyField.setAttribute('aria-label', '직접 복사할 합방 안내');
      const copyText = async (text, field, successMessage) => {
        try {
          await navigator.clipboard.writeText(text);
          field.hidden = true;
          onStatus(successMessage);
        } catch {
          field.value = text;
          field.hidden = false;
          field.focus();
          field.select();
          onStatus('자동 복사를 사용할 수 없습니다. 선택된 내용을 복사해 주세요.', true);
        }
      };
      const confirmField = copyField.cloneNode(false);
      confirmField.setAttribute('aria-label', '직접 복사할 확정 안내');

      let repaintMeet;
      const buildCurrentPoll = () => {
        const dates = [];
        for (let i = 0; i < collabDays; i++) dates.push(addDays(collabStartDate, i));
        const gp = (core.GAME_PRESETS || []).find((g) => g.key === collabGameKey);
        const poll = core.normalizePoll({
          id: collabRoomId || 'studio',
          title: collabTitle || '합방 시간 맞추기',
          gameKey: collabGameKey,
          game: gp?.label || '합방',
          partySize: collabPartySize,
          minParticipants: collabMinParticipants,
          durationHours: collabDurationHours,
          host: hostName,
          memo: collabMemo,
          dates,
          startHour: 0,
          endHour: 23,
          slots: [...collabCandidateSlots],
        });
        const signature = JSON.stringify([poll.title, poll.gameKey, poll.host, poll.dates, poll.masks,
          poll.partySize, poll.minParticipants, poll.durationHours, poll.memo]);
        if (signature !== collabRoomSignature) {
          collabRoomSignature = signature;
          collabRoomId = crypto.randomUUID().replaceAll('-', '').slice(0, 24);
        }
        poll.id = collabRoomId;
        return poll;
      };

      const repliesFor = (poll) => core.extractRepliesFromText(collabPasteText, poll.dates, poll.id)
        .filter(reply => reply.pollId === poll.id);


      const renderHeatmapAndRecs = (poll, matrix) => {
        heatOut.replaceChildren();
        settingsMeta.textContent = poll.game + ' · 모집 ' + poll.partySize + '명 · 약 ' + poll.durationHours + '시간';

        if (!matrix) {
          if (collabPasteText.trim()) heatOut.append(el('p', 'quiet', '이 모집에 맞는 응답을 찾지 못했습니다. 받은 메시지 전체를 확인해 주세요.'));
          return;
        }
        const recs = core.rankRecommendedBlocks(matrix, { minHours: poll.durationHours || 2, limit: 6 });

        heatOut.append(core.renderParticipantComparison(matrix));

        const recList = el('ul', 'studio-slot-list');
        for (const block of recs) {
          const li = el('li', 'studio-slot-item ' + (block.everyoneAvailable ? 'is-clear' : 'is-tentative'));
          const info = el('div');
          info.append(
            el('strong', '', `${block.dateLabel} ${block.timeRangeText}`),
            el('div', 'quiet', `가능 ${block.okNames.length}명 · ${block.okNames.join(', ') || '없음'}${block.flexNames.length ? ' / 조율 필요 ' + block.flexNames.join(', ') : ''}`),
          );
          const btnGroup = el('div', 'studio-action-row');
          if (block.confirmIssue) {
            info.append(el('div', 'quiet', block.confirmIssue));
          } else {
            const copyConfirmBtn = el('button', 'secondary', '확정 안내 복사');
            copyConfirmBtn.type = 'button';
            copyConfirmBtn.addEventListener('click', () => copyText(
              core.formatDiscordConfirmMessage(poll, block), confirmField, '확정 안내를 복사했습니다.',
            ));
            btnGroup.append(copyConfirmBtn);

            if (onReviewCollabPlan) {
              const reviewBtn = el('button', 'primary', '달력에 등록…');
              reviewBtn.type = 'button';
              reviewBtn.addEventListener('click', () => {
                try {
                  onReviewCollabPlan({
                    ...core.resolveConfirmDateTime(block.date, block.startHour),
                    title: poll.title || '합방',
                    gameName: poll.game || '',
                  });
                } catch (error) {
                  onStatus(error.message, true);
                }
              });
              btnGroup.append(reviewBtn);
            }
          }
          li.append(info, btnGroup);
          recList.append(li);
        }
        if (!recs.length) {
          recList.append(el('li', 'empty-state', '겹치는 시간대가 아직 없습니다. 후보 시간을 더 넓게 선택해 보세요.'));
        }
        heatOut.append(recList);
      };

      const renderStudioMeetGrid = () => {
        const poll = buildCurrentPoll();
        const busyInfo = core.computeBusyInfoFromDayline(poll.dates, schedForMeet, { fullDay: true });

        table.replaceChildren();
        table.style.setProperty('--studio-meet-days', String(poll.dates.length));
        const thead = document.createElement('thead');
        const htr = document.createElement('tr');
        const timeHeading = el('th', '', 'KST');
        timeHeading.scope = 'col';
        htr.append(timeHeading);
        for (const d of poll.dates) {
          const th = document.createElement('th');
          th.scope = 'col';
          th.append(document.createTextNode(core.formatKoDate(d)));
          const dayReason = busyInfo.reasonByDate.get(d);
          if (dayReason) {
            const label = busyInfo.offDates.has(d) ? '휴방' : busyInfo.confirmedDates.has(d) ? '방송 있음' : '미정';
            const note = el('span', 'studio-meet-date-sub', label);
            note.title = dayReason;
            th.append(note);
          }
          htr.append(th);
        }
        thead.append(htr);
        table.append(thead);

        const tbody = document.createElement('tbody');
        let dragAdd = null;
        tbody.addEventListener('focusin', (event) => {
          const button = event.target.closest('button');
          if (!button || button.tabIndex === 0) return;
          const previous = tbody.querySelector('button[tabindex="0"]');
          if (previous) previous.tabIndex = -1;
          button.tabIndex = 0;
        });
        tbody.addEventListener('keydown', (event) => {
          const offsets = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
          const offset = offsets[event.key];
          const cell = event.target.closest('td');
          if (!cell || !offset) return;
          event.preventDefault();
          const row = cell.parentElement.sectionRowIndex + offset[0];
          const column = cell.cellIndex + offset[1];
          if (row >= 0 && column >= 1) focusCandidate(tbody.rows[row]?.cells[column]?.firstElementChild);
        });
        const setCandidate = (key, selected) => {
          if (collabCandidateSlots.has(key) === selected) return;
          if (selected) collabCandidateSlots.add(key);
          else collabCandidateSlots.delete(key);
          repaintMeet();
        };

        repaintMeet = () => {
          const livePoll = buildCurrentPoll();
          const selectedCount = core.masksToSlotKeys(livePoll.dates, livePoll.masks).length;
          const caption = selectedCount ? selectedCount + '개 시간 선택' : '가능한 시간 칸을 선택하세요.';
          if (candidateState.textContent !== caption) candidateState.textContent = caption;
          clearGridBtn.disabled = !selectedCount;
          copyInviteBtn.disabled = !selectedCount;
          copyPngBtn.disabled = !selectedCount;
          dlHtmlBtn.disabled = !selectedCount;
          moreSharing.hidden = !selectedCount;
          const replies = repliesFor(livePoll);
          const liveMatrix = replies.length ? core.computeAvailabilityMatrix(livePoll, replies) : null;
          manageLink.hidden = !selectedCount;
          if (selectedCount) {
            const snapshot = core.encodePollToken({ ...livePoll, replies });
            manageLink.href = new URL('../meet/#manage=' + snapshot, location.href).href;
          } else {
            manageLink.removeAttribute('href');
          }
          tbody.querySelectorAll('td.slot[data-key]').forEach((td) => {
            const key = td.getAttribute('data-key');
            const on = collabCandidateSlots.has(key);
            const button = td.firstElementChild;
            button.setAttribute('aria-pressed', String(on));
            const busy = busyInfo.busyKeys.has(key);
            td.classList.remove('pick', 'busy', 'heat-all', 'heat-some');
            if (liveMatrix && on) {
              const c = liveMatrix.cells.get(key);
              if (c?.everyoneAvailable && c.count > 1) td.classList.add('heat-all');
              else if ((c?.count || 0) >= 2) td.classList.add('heat-some');
              else td.classList.add('pick');
              button.textContent = c ? `${c.count}/${c.totalParticipants}` : '후보';
            } else if (on) {
              td.classList.add('pick');
              button.textContent = '후보';
            } else if (busy) {
              td.classList.add('busy');
              button.textContent = '일정';
            } else {
              button.textContent = '';
            }
          });
          renderHeatmapAndRecs(livePoll, liveMatrix);
        };

        for (let h = poll.startHour; h <= poll.endHour; h++) {
          const tr = document.createElement('tr');
          const hourLabel = core.formatHourLabel(h);
          const hourHeading = el('th', 'hr', hourLabel);
          hourHeading.scope = 'row';
          tr.append(hourHeading);
          for (const d of poll.dates) {
            const td = document.createElement('td');
            const key = core.slotKey(d, h);
            td.className = 'slot';
            td.setAttribute('data-key', key);
            const reason = busyInfo.reasonByKey.get(key);
            const button = el('button');
            button.type = 'button';
            button.setAttribute('aria-label', [core.formatKoDate(d), hourLabel, reason].filter(Boolean).join(' '));
            button.tabIndex = h === poll.startHour && d === poll.dates[0] ? 0 : -1;
            if (reason) button.title = reason;
            button.addEventListener('pointerdown', (event) => {
              if (event.pointerType !== 'mouse' || event.button !== 0) return;
              dragAdd = !collabCandidateSlots.has(key);
              setCandidate(key, dragAdd);
            });
            button.addEventListener('pointerenter', (event) => {
              if (event.pointerType === 'mouse' && event.buttons === 1 && dragAdd !== null) setCandidate(key, dragAdd);
            });
            button.addEventListener('click', (event) => {
              if (event.pointerType !== 'mouse' || event.detail === 0) setCandidate(key, !collabCandidateSlots.has(key));
            });
            td.append(button);
            tr.append(td);
          }
          tbody.append(tr);
        }
        table.append(tbody);
        repaintMeet();
      };

      titleIn.addEventListener('input', () => { collabTitle = titleIn.value; repaintMeet(); });
      gameSel.addEventListener('change', () => { collabGameKey = gameSel.value; repaintMeet(); });
      partySel.addEventListener('change', () => { collabPartySize = Number(partySel.value) || 4; repaintMeet(); });
      minimumSel.addEventListener('change', () => { collabMinParticipants = Number(minimumSel.value); repaintMeet(); });
      durSel.addEventListener('change', () => { collabDurationHours = Number(durSel.value) || 3; repaintMeet(); });
      startIn.addEventListener('change', () => { collabStartDate = startIn.value || kstToday(); renderStudioMeetGrid(); });
      daysSel.addEventListener('change', () => { collabDays = Number(daysSel.value) || 10; renderStudioMeetGrid(); });
      replyArea.addEventListener('input', () => { collabPasteText = replyArea.value; repaintMeet(); });

      clearGridBtn.addEventListener('click', () => {
        collabCandidateSlots.clear();
        renderStudioMeetGrid();
        focusCandidate(table.querySelector('button[tabindex="0"]'));
      });
      const copyInviteBtn = el('button', localShare ? 'secondary' : 'primary', localShare ? '이 기기용 링크 복사' : '모집 링크 복사');
      copyInviteBtn.type = 'button';
      copyInviteBtn.addEventListener('click', async () => {
        const poll = buildCurrentPoll();
        if (!core.masksToSlotKeys(poll.dates, poll.masks).length) {
          onStatus('먼저 시간표에서 후보 시간을 1칸 이상 선택해 주세요.', true);
          return;
        }
        const token = core.encodePollToken(poll);
        const shareUrl = shareBase + '/meet/#collab=' + token;
        const invite = core.formatDiscordPollInvite(poll, shareUrl);
        await copyText(invite, copyField, localShare ? '이 기기용 링크를 복사했습니다.' : '모집 링크와 안내를 복사했습니다.');
      });
      const copyPngBtn = el('button', 'secondary', '요약 이미지');
      copyPngBtn.type = 'button';
      copyPngBtn.addEventListener('click', async () => {
        const poll = buildCurrentPoll();
        const matrix = core.computeAvailabilityMatrix(poll, repliesFor(poll));
        const recs = core.rankRecommendedBlocks(matrix, { minHours: poll.durationHours || 2, limit: 3 });
        const canvas = document.createElement('canvas');
        if (!core.renderCollabSummaryCanvas) return;
        core.renderCollabSummaryCanvas(canvas, poll, matrix, recs);
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
        if (!blob) return;
        try {
          if (navigator.clipboard && typeof window.ClipboardItem === 'function') {
            await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
            onStatus('합방 브리핑 요약 카드(PNG)를 클립보드에 복사했습니다!');
            return;
          }
        } catch {}
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `합방브리핑-${poll.title.replace(/[\\/:*?"<>|]/g, '_')}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        onStatus('합방 브리핑 요약 카드(PNG)를 내려받았습니다.');
      });
      const dlHtmlBtn = el('button', localShare ? 'primary' : 'secondary', '참가자용 시간표 받기');
      dlHtmlBtn.type = 'button';
      dlHtmlBtn.addEventListener('click', () => {
        const poll = buildCurrentPoll();
        if (!core.masksToSlotKeys(poll.dates, poll.masks).length) {
          onStatus('먼저 시간표에서 후보 시간을 1칸 이상 선택해 주세요.', true);
          return;
        }
        const html = core.buildStandaloneCollabHtml(poll);
        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `합방시간표-${poll.title.replace(/[\\/:*?"<>|]/g, '_')}.html`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        onStatus('참가자용 시간표를 내려받았습니다.');
      });

      const shareActions = el('div', 'studio-meet-share-actions');
      const manageLink = el('a', 'studio-meet-manage', '주최자용 응답 보기');
      manageLink.target = '_blank';
      manageLink.rel = 'noopener noreferrer';
      const moreSharing = el('details', 'studio-record-options studio-meet-share-more');
      moreSharing.append(el('summary', '', '다른 공유 방법'));
      const extraShareActions = el('div', 'studio-meet-share-extra');
      extraShareActions.append(localShare ? copyInviteBtn : dlHtmlBtn, copyPngBtn);
      moreSharing.append(extraShareActions);
      shareActions.append(localShare ? dlHtmlBtn : copyInviteBtn, manageLink, moreSharing);
      if (localShare) shareActions.append(el('p', 'quiet studio-meet-share-note', '받은 파일을 참가자에게 보내세요.'));
      pollCard.append(candidates, legend, gridHost, shareActions, copyField);
      replyCard.append(wrapL('참가자 응답', replyArea), heatOut, confirmField);
      target.append(pollCard, replyCard);
      renderStudioMeetGrid();
    }

    // Advanced fallback: legacy Dayline URL / .ics comparison collapsed inside details
    const advDetails = el('details', 'studio-details-box');
    advDetails.append(el('summary', '', '고급: 상대방 Dayline 주소나 .ics 캘린더 파일 주소로 빈 시간만 계산하기'));
    const collabCard = el('div', 'studio-section-card');
    collabCard.style.marginTop = '12px';
    collabCard.style.marginBottom = '0';
    const wrapL = (txt, n) => { const l = el('label', '', txt); l.append(n); return l; };
    const peerArea = el('textarea');
    peerArea.rows = 3;
    peerArea.placeholder = 'https://example.github.io/peer-dayline/\nhttps://other-streamer.pages.dev/schedule.ics';

    const optGrid = el('div', 'studio-inline-form');
    const daysInput = el('input');
    daysInput.type = 'number';
    daysInput.min = '1';
    daysInput.max = '45';
    daysInput.value = '14';
    const minMinInput = el('input');
    minMinInput.type = 'number';
    minMinInput.min = '30';
    minMinInput.max = '600';
    minMinInput.value = '120';
    const winInput = el('input');
    winInput.value = '18:00-24:00';
    const tentCheck = el('input');
    tentCheck.type = 'checkbox';
    tentCheck.checked = true;
    const tentLbl = el('label', 'studio-check-pill');
    tentLbl.append(tentCheck, el('span', '', '미확정 포함'));
    const findBtn = el('button', 'secondary', '겹치는 빈 시간 계산');
    findBtn.type = 'button';

    optGrid.append(
      wrapL('탐색 일수', daysInput),
      wrapL('최소 시간(분)', minMinInput),
      wrapL('선호 시간대', winInput),
      tentLbl,
      findBtn,
    );

    const collabOut = el('div');
    const renderCollabResult = () => {
      collabOut.replaceChildren();
      if (!latestCollabResult) return;
      const summary = el('p', 'quiet', `참여자 ${latestCollabResult.participants?.length || 0}명 · 전원 가능 ${latestCollabResult.clearCount || 0}건 · 조율 가능 ${latestCollabResult.tentativeCount || 0}건`);
      const list = el('ul', 'studio-slot-list');
      for (const s of (latestCollabResult.slots || []).slice(0, 8)) {
        const li = el('li', 'studio-slot-item ' + (s.availability === 'clear' ? 'is-clear' : 'is-tentative'));
        const note = s.availability === 'clear'
          ? '전원 비어 있음'
          : `조율 가능 (${(s.tentativeConflicts || []).map((c) => `${c.streamer}: ${c.title}`).join(', ')})`;
        li.append(el('strong', '', `${s.date} (${s.weekday}) ${s.startTimeKst}~${s.endTimeKst}`), el('span', 'quiet', note));
        list.append(li);
      }
      const copyRow = el('div', 'studio-action-row');
      for (const [label, key] of [['디스코드 문구 복사', 'discordMessage'], ['카카오톡 문구 복사', 'kakaoMessage']]) {
        const cBtn = el('button', 'secondary', label);
        cBtn.type = 'button';
        cBtn.addEventListener('click', async () => {
          await navigator.clipboard?.writeText?.(latestCollabResult[key] || '');
          onStatus(`${label}를 클립보드에 복사했습니다.`);
        });
        copyRow.append(cBtn);
      }
      collabOut.append(summary, list, copyRow);
    };

    findBtn.addEventListener('click', async () => {
      const peers = peerArea.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      findBtn.disabled = true;
      try {
        onStatus('참여 스트리머 일정을 비교하고 있습니다.');
        latestCollabResult = await postAction('studio/collab-find', {
          peers,
          days: Number(daysInput.value || 14),
          minMinutes: Number(minMinInput.value || 120),
          windowKst: winInput.value.trim() || '18:00-24:00',
          includeTentative: tentCheck.checked,
        });
        renderCollabResult();
        onStatus(`합방 후보 시간 ${latestCollabResult.slots?.length || 0}건을 찾았습니다.`);
      } catch (err) {
        onStatus(toKoreanStudioError(err, '합방 빈 시간을 찾지 못했습니다.'), true);
      } finally {
        findBtn.disabled = false;
      }
    });
    collabCard.append(wrapL('상대 스트리머 Dayline / .ics 주소 (한 줄에 1개)', peerArea), optGrid, collabOut);
    renderCollabResult();
    advDetails.append(collabCard);
    target.append(advDetails);
  }

  function renderCafePanel() {
    if (cafeContainer === false || cafeContainer === null) return;
    const target = cafeContainer || artworkContainer;
    if (!target) return;
    if (cafeContainer) cafeContainer.replaceChildren();
    if (!overview) return;
    if (mode !== 'local-loopback') return;

    const wrapL = (txt, n) => { const l = el('label', '', txt); l.append(n); return l; };
    const cafeCard = el('section', 'studio-section-card');
    cafeCard.append(
      el('h3', '', '네이버 카페 공지 일정 가져오기 (선택)'),
      el('p', 'quiet', '카페 공지글 주소를 넣으면 날짜·휴방·시간 후보를 뽑아 미리 보여줍니다. 멤버 전용 글은 아래 [네이버 로그인 창 열기]를 누른 뒤 다시 가져오세요. (로그인 정보와 쿠키는 읽지 않습니다)'),
    );

    const browserRow = el('div', 'studio-action-row');
    browserRow.style.justifyContent = 'flex-start';
    browserRow.style.borderTop = '0';
    browserRow.style.paddingTop = '0';

    const openLoginBtn = el('button', 'secondary', '🔑 네이버 로그인 창 열기');
    openLoginBtn.type = 'button';
    const connBadge = el(
      'span',
      'studio-pill ' + (cafeBrowserStatus.active ? 'is-key' : ''),
      cafeBrowserStatus.active ? '전용 브라우저 연결됨' : '전체공개 글 모드',
    );

    const cafeForm = el('form', 'studio-inline-form');
    const urlIn = el('input');
    urlIn.type = 'url';
    urlIn.required = true;
    urlIn.placeholder = 'https://cafe.naver.com/... 공지글 또는 게시판 주소';
    const scanBtn = el('button', 'secondary', '공지 일정 후보 가져오기');
    scanBtn.type = 'submit';
    cafeForm.append(wrapL('카페 공지 URL', urlIn), scanBtn);

    openLoginBtn.addEventListener('click', async () => {
      openLoginBtn.disabled = true;
      try {
        onStatus('네이버 로그인 전용 브라우저 창을 여는 중입니다.');
        const res = await postAction('studio/cafe-browser-open', {
          url: urlIn.value.trim() || 'https://cafe.naver.com/',
        });
        cafeBrowserStatus = { active: Boolean(res?.active), cdpPort: res?.cdpPort || null };
        renderCafePanel();
        onStatus('새 브라우저 창에서 네이버 로그인을 완료한 뒤, 위 칸에 공지 주소를 넣고 후보를 가져오세요.');
      } catch (err) {
        onStatus(toKoreanStudioError(err, '로그인 브라우저 창을 열지 못했습니다.'), true);
      } finally {
        openLoginBtn.disabled = false;
      }
    });
    browserRow.append(openLoginBtn, connBadge);

    const cafeOut = el('div');
    const renderCafeOut = () => {
      cafeOut.replaceChildren();
      if (!latestCafeScan) return;
      const cands = latestCafeScan.candidates || [];
      if (!cands.length) {
        cafeOut.append(el('p', 'quiet', latestCafeScan.reason === 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE'
          ? '멤버 전용 글입니다. 위의 [🔑 네이버 로그인 창 열기]로 로그인한 뒤 다시 공지 일정 후보를 가져오세요.'
          : '추출된 일정 후보가 없습니다.'));
        return;
      }
      const checked = new Set(cands.map((c) => c.candidateId));
      const list = el('ul', 'studio-cafe-list');
      for (const c of cands) {
        const li = el('li', 'studio-cafe-item');
        const lbl = el('label', 'studio-check-pill');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.addEventListener('change', () => {
          if (cb.checked) checked.add(c.candidateId);
          else checked.delete(c.candidateId);
        });
        lbl.append(cb, el('span', '', `${c.date} · ${c.kind === 'off' ? '휴방' : (c.time || '시간 미정')} · ${c.title} (${c.status === 'tentative' ? '미확정' : '확정'})`));
        li.append(lbl, el('span', 'quiet', `원문: ${c.excerpt || ''}`));
        list.append(li);
      }
      const applyBtn = el('button', 'primary', '선택한 일정을 내 달력에 등록');
      applyBtn.type = 'button';
      applyBtn.addEventListener('click', async () => {
        if (!checked.size) {
          onStatus('반영할 후보를 1개 이상 선택해 주세요.', true);
          return;
        }
        applyBtn.disabled = true;
        try {
          const res = await postAction('studio/cafe-apply', {
            confirmApproved: true,
            candidateIds: [...checked],
            publish: true,
          });
          latestCafeScan = null;
          await onCafeApplied();
          await onMutated();
          onStatus(`확인한 카페 일정 ${res.appliedCount || 0}건을 달력에 등록했습니다.`);
        } catch (err) {
          onStatus(toKoreanStudioError(err, '카페 일정 등록에 실패했습니다.'), true);
        } finally {
          applyBtn.disabled = false;
        }
      });
      cafeOut.append(list, applyBtn);
    };

    cafeForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      scanBtn.disabled = true;
      try {
        latestCafeScan = await postAction('studio/cafe-scan', {
          articleUrl: urlIn.value.trim(),
        });
        renderCafeOut();
        onStatus(`공지에서 일정 후보 ${latestCafeScan.candidates?.length || 0}건을 찾았습니다. 확인 후 등록하세요.`);
      } catch (err) {
        onStatus(toKoreanStudioError(err, '공지 추출에 실패했습니다.'), true);
      } finally {
        scanBtn.disabled = false;
      }
    });

    cafeCard.append(browserRow, cafeForm, cafeOut);
    renderCafeOut();
    target.append(cafeCard);
  }

  function makeSwatchSvg(hex, size = 14) {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'studio-skin-swatch-svg');
    const c = document.createElementNS(svgNS, 'circle');
    c.setAttribute('cx', '8');
    c.setAttribute('cy', '8');
    c.setAttribute('r', '7');
    c.setAttribute('fill', /^#[0-9a-fA-F]{6}$/.test(String(hex || '')) ? hex : '#9b4315');
    c.setAttribute('stroke', 'rgba(15, 23, 42, 0.22)');
    c.setAttribute('stroke-width', '1');
    svg.append(c);
    return svg;
  }

  async function ensureSkinLoaded(force = false) {
    if (mode !== 'local-loopback' || typeof getSkin !== 'function') return null;
    if (skinLoading || (skinLoaded && !force)) return skinState;
    skinLoading = true;
    try {
      skinState = await getSkin();
      skinDraft = skinState?.skin ? { ...skinState.skin } : null;
      skinLoaded = true;
    } catch {
      skinState = null;
    } finally {
      skinLoading = false;
    }
    return skinState;
  }

  function renderSkinTunerCard(parent) {
    if (mode !== 'local-loopback' || typeof getSkin !== 'function' || typeof saveSkin !== 'function') return;
    if (!skinLoaded && !skinLoading) {
      void ensureSkinLoaded(false).then(() => renderArtworkPanel());
    }
    const card = el('section', 'studio-section-card studio-skin-card');
    card.id = 'studio-skin-card';
    const head = el('div', 'studio-skin-head');
    head.append(el('h3', '', '채널 스킨 · 톤앤매너'));
    const curLightContrast = skinState?.contrast?.light?.paper;
    const statusText = !skinState
      ? '불러오는 중…'
      : (skinState.active ? `맞춤 스킨 적용됨${curLightContrast ? ` · 대비 ${curLightContrast}:1` : ''}` : '기본 DAYLINE 스킨');
    head.append(el('span', 'studio-pill' + (skinState?.active ? ' is-key' : ''), statusText));
    card.append(head);
    card.append(el('p', 'quiet', '프로필 대표색과 방송 분위기에 맞춰 5개 화면(달력·카페·기간 탐색·타임라인·합방)의 포인트색·라운드·여백·아이콘을 은은하게 바꿉니다. 유튜브·치지직 공식 로고 색상은 보존됩니다.'));

    if (!skinState || !skinDraft) {
      const loadingRow = el('div', 'studio-action-row');
      loadingRow.append(el('span', 'quiet', skinLoading ? '스킨 설정을 불러오는 중입니다.' : '스킨 정보를 불러오지 못했습니다.'));
      card.append(loadingRow);
      parent.append(card);
      return;
    }

    const applySkinPayload = async (payload, okMsg) => {
      if (skinSaving) return;
      skinSaving = true;
      card.querySelectorAll('button, input, select').forEach((n) => { n.disabled = true; });
      try {
        onStatus('채널 스킨을 적용하고 5개 화면을 갱신하는 중입니다.');
        const res = await saveSkin(payload);
        skinState = res;
        skinDraft = res?.skin ? { ...res.skin } : null;
        skinLoaded = true;
        await onMutated();
        renderArtworkPanel();
        onStatus(okMsg);
      } catch (err) {
        onStatus(toKoreanStudioError(err, '스킨 설정 저장에 실패했습니다.'), true);
      } finally {
        skinSaving = false;
        renderArtworkPanel();
      }
    };

    const quickRow = el('div', 'studio-skin-quick-row');
    const autoBtn = el('button', 'secondary', '프로필 색으로 자동 맞춤');
    autoBtn.type = 'button';
    autoBtn.id = 'studio-skin-auto-btn';
    autoBtn.addEventListener('click', () => void applySkinPayload({ auto: true, managerLocked: true }, '프로필 대표색과 주력 카테고리에 맞춰 은은한 맞춤 스킨을 저장했습니다.'));
    const resetBtn = el('button', 'secondary', '기본값 초기화');
    resetBtn.type = 'button';
    resetBtn.id = 'studio-skin-reset-btn';
    resetBtn.addEventListener('click', () => void applySkinPayload({ reset: true }, '기본 DAYLINE 스킨으로 복원했습니다.'));
    quickRow.append(autoBtn, resetBtn);
    card.append(quickRow);

    const paletteRow = el('div', 'studio-skin-row');
    paletteRow.append(el('span', 'studio-skin-label', '포인트 색상'));
    const chipWrap = el('div', 'studio-chip-group');
    const avatarPalette = Array.isArray(skinState.avatarPalette) ? skinState.avatarPalette : [];
    for (const hex of avatarPalette) {
      const btn = el('button', 'studio-chip-btn studio-skin-color-chip');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(String(skinDraft.accentColor || '').toLowerCase() === hex.toLowerCase()));
      btn.append(makeSwatchSvg(hex, 14), el('span', '', `프로필 ${hex}`));
      btn.addEventListener('click', () => {
        skinDraft = { ...skinDraft, accentColor: hex, preset: skinDraft.preset === 'default' ? 'warm-amber' : skinDraft.preset };
        renderArtworkPanel();
      });
      chipWrap.append(btn);
    }
    const pickerWrap = el('label', 'studio-skin-picker-label');
    const picker = el('input');
    picker.type = 'color';
    picker.id = 'studio-skin-accent-input';
    picker.value = /^#[0-9a-fA-F]{6}$/.test(String(skinDraft.accentColor || '')) ? skinDraft.accentColor : '#9b4315';
    picker.setAttribute('aria-label', '직접 포인트 색상 선택');
    picker.addEventListener('input', () => {
      skinDraft = { ...skinDraft, accentColor: picker.value, preset: skinDraft.preset === 'default' ? 'warm-amber' : skinDraft.preset };
    });
    picker.addEventListener('change', () => renderArtworkPanel());
    pickerWrap.append(el('span', 'quiet', '직접 선택'), picker);
    chipWrap.append(pickerWrap);
    paletteRow.append(chipWrap);
    card.append(paletteRow);

    const presetRow = el('div', 'studio-skin-row');
    presetRow.append(el('span', 'studio-skin-label', '프리셋'));
    const presetGroup = el('div', 'studio-chip-group');
    for (const p of (Array.isArray(skinState.presets) ? skinState.presets : [])) {
      const btn = el('button', 'studio-chip-btn studio-skin-color-chip');
      btn.type = 'button';
      btn.dataset.skinPreset = p.id;
      btn.setAttribute('aria-pressed', String(skinDraft.preset === p.id));
      btn.append(makeSwatchSvg(p.accentColor, 12), el('span', '', p.label || p.id));
      btn.addEventListener('click', () => {
        skinDraft = {
          ...skinDraft,
          preset: p.id,
          accentColor: p.accentColor,
          surfaceTint: p.surfaceTint || '',
          intensity: skinDraft.intensity || p.intensity || 'subtle',
          radius: p.radius || skinDraft.radius,
          density: p.density || skinDraft.density,
          iconStyle: p.iconStyle || skinDraft.iconStyle,
          heroPattern: p.heroPattern || skinDraft.heroPattern,
          defaultTheme: p.defaultTheme || skinDraft.defaultTheme,
        };
        renderArtworkPanel();
      });
      presetGroup.append(btn);
    }
    presetRow.append(presetGroup);
    card.append(presetRow);

    const makePillRow = (label, field, items) => {
      const row = el('div', 'studio-skin-row');
      row.append(el('span', 'studio-skin-label', label));
      const grp = el('div', 'studio-chip-group');
      for (const [val, text] of items) {
        const btn = el('button', 'studio-chip-btn', text);
        btn.type = 'button';
        btn.dataset.skinField = field;
        btn.dataset.skinValue = val;
        btn.setAttribute('aria-pressed', String(skinDraft[field] === val));
        btn.addEventListener('click', () => {
          skinDraft = { ...skinDraft, [field]: val };
          renderArtworkPanel();
        });
        grp.append(btn);
      }
      row.append(grp);
      return row;
    };

    card.append(
      makePillRow('배경 강도', 'intensity', [['subtle', '은은하게 (기본)'], ['vivid', '선명하게']]),
      makePillRow('모서리', 'radius', [['sharp', '각진'], ['balanced', '균형'], ['soft', '부드러운'], ['bubble', '둥근']]),
      makePillRow('여백 밀도', 'density', [['compact', '촘촘하게'], ['comfortable', '편안하게'], ['airy', '여유롭게']]),
      makePillRow('아이콘', 'iconStyle', [['duotone', '듀오톤'], ['line', '라인'], ['soft-chip', '소프트 칩']]),
    );

    const selectRow = el('div', 'studio-inline-form');
    const heroSel = el('select');
    heroSel.id = 'studio-skin-hero-select';
    for (const [val, lbl] of [['sunburst', '선버스트'], ['sparkles', '반짝임'], ['notebook', '노트북 격자'], ['minimal', '미니멀']]) {
      const o = el('option', '', lbl);
      o.value = val;
      heroSel.append(o);
    }
    heroSel.value = skinDraft.heroPattern || 'sunburst';
    heroSel.addEventListener('change', () => { skinDraft = { ...skinDraft, heroPattern: heroSel.value }; });

    const themeSel = el('select');
    themeSel.id = 'studio-skin-theme-select';
    for (const [val, lbl] of [['light', '라이트 (기본)'], ['dark', '다크'], ['system', '기기 설정 따름']]) {
      const o = el('option', '', lbl);
      o.value = val;
      themeSel.append(o);
    }
    themeSel.value = skinDraft.defaultTheme || 'light';
    themeSel.addEventListener('change', () => { skinDraft = { ...skinDraft, defaultTheme: themeSel.value }; });

    const wrapLbl = (txt, n) => { const l = el('label', '', txt); l.append(n); return l; };
    selectRow.append(wrapLbl('상단 패턴', heroSel), wrapLbl('기본 테마', themeSel));
    card.append(selectRow);

    const preview = el('div', 'studio-skin-preview');
    preview.dataset.previewRadius = skinDraft.radius || 'balanced';
    preview.dataset.previewDensity = skinDraft.density || 'comfortable';
    preview.dataset.previewIntensity = skinDraft.intensity || 'subtle';
    preview.append(
      makeSwatchSvg(skinDraft.accentColor, 18),
      el('strong', '', `${skinDraft.preset} · ${skinDraft.accentColor}`),
      el('span', 'quiet', `${skinDraft.intensity === 'vivid' ? '선명' : '은은'} / ${skinDraft.radius} / ${skinDraft.density} / ${skinDraft.iconStyle} / ${skinDraft.heroPattern}`),
    );
    card.append(preview);

    const actions = el('div', 'studio-action-row');
    const saveBtn = el('button', 'primary', '스킨 저장 · 전체 화면 반영');
    saveBtn.type = 'button';
    saveBtn.id = 'studio-skin-save-btn';
    saveBtn.addEventListener('click', () => {
      if (skinDraft.preset === 'default') {
        void applySkinPayload({ reset: true }, '기본 DAYLINE 스킨을 저장했습니다.');
        return;
      }
      void applySkinPayload({
        preset: skinDraft.preset,
        accentColor: skinDraft.accentColor,
        surfaceTint: skinDraft.surfaceTint,
        intensity: skinDraft.intensity,
        defaultTheme: skinDraft.defaultTheme,
        radius: skinDraft.radius,
        density: skinDraft.density,
        iconStyle: skinDraft.iconStyle,
        heroPattern: skinDraft.heroPattern,
        managerLocked: true,
      }, '맞춤 채널 스킨을 저장하고 5개 화면에 반영했습니다.');
    });
    actions.append(saveBtn);
    card.append(actions);
    parent.append(card);
  }

  function renderArtworkPanel() {
    if (!artworkContainer || hasArtworkDraft()) return;
    const shown = overview;
    artworkContainer.replaceChildren();
    if (!overview) {
      artworkContainer.append(el('p', 'quiet', '불러오는 중입니다.'));
      return;
    }

    renderSkinTunerCard(artworkContainer);

    const artCard = el('section', 'studio-section-card studio-artwork-section');
    const heading = el('div', 'studio-artwork-heading');
    const create = el('button', 'secondary', '이미지 추가');
    create.type = 'button';
    const caption = el('h3', '', '게임 대표 이미지');
    heading.append(caption, create);
    artCard.append(heading);

    const artForm = el('form', 'studio-artwork-form');
    artForm.hidden = true;
    const gameInput = el('input');
    gameInput.required = true;
    gameInput.placeholder = '게임 또는 카테고리 이름';
    const fileInput = el('input', 'studio-file-input');
    fileInput.type = 'file';
    fileInput.accept = 'image/png,image/jpeg,image/webp';
    fileInput.required = true;
    const fileGuide = `JPG, PNG, WebP · 최대 ${maxArtworkBytes / 1_000_000}MB`;
    const fileName = el('span', 'studio-file-name', fileGuide);
    let uploadedImage = null;
    let editing = null;
    let trigger = create;
    let previewUrl = '';
    hasArtworkDraft = () => !artForm.hidden && (
      fileInput.files.length > 0 || (!editing && Boolean(gameInput.value.trim()))
    );
    const preview = el('img', 'studio-artwork-preview');
    const figure = el('figure', 'studio-artwork-figure');
    const previewCaption = el('figcaption', '', '현재 이미지');
    figure.append(previewCaption, preview);
    preview.alt = '';
    figure.hidden = true;

    function clearPreview() {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = '';
      preview.removeAttribute('src');
      figure.hidden = true;
    }
    function fileError(message = '') {
      fileInput.setCustomValidity(message);
      if (message) fileInput.setAttribute('aria-invalid', 'true');
      else fileInput.removeAttribute('aria-invalid');
      error.textContent = message;
    }
    function showCurrentImage() {
      if (!editing?.imageId) return;
      previewCaption.textContent = '현재 이미지';
      preview.src = imageBase + editing.imageId;
    }
    preview.addEventListener('load', () => {
      if (!preview.complete || !preview.naturalWidth) return;
      figure.hidden = false;
      if (previewUrl) addArtBtn.disabled = false;
    });
    preview.addEventListener('error', () => {
      if (!preview.hasAttribute('src')) return;
      if (previewUrl) fileError('이미지를 읽을 수 없습니다. 다른 파일을 선택해 주세요.');
      clearPreview();
    });
    fileInput.addEventListener('change', () => {
      clearPreview();
      fileError();
      uploadedImage = null;
      addArtBtn.disabled = true;
      const file = fileInput.files?.[0];
      fileName.textContent = file?.name || fileGuide;
      fileName.title = file?.name || '';
      if (!file) return showCurrentImage();
      if (!fileInput.accept.split(',').includes(file.type)) return fileError('JPG, PNG, WebP 파일을 선택해 주세요.');
      if (file.size > maxArtworkBytes) return fileError(`이미지는 ${maxArtworkBytes / 1_000_000}MB까지 연결할 수 있습니다.`);
      previewUrl = URL.createObjectURL(file);
      previewCaption.textContent = '선택한 이미지';
      preview.src = previewUrl;
    });
    const fileLabel = el('label', 'studio-file-field');
    const filePicker = el('span', 'studio-file-picker');
    filePicker.append(fileInput, el('span', 'studio-file-button', '이미지 선택'), fileName);
    fileLabel.append(el('span', '', '이미지 파일'), filePicker);
    const gameLabel = el('label', '', '게임 이름');
    gameLabel.append(gameInput);
    const addArtBtn = el('button', 'primary', '이미지 연결');
    addArtBtn.type = 'submit';
    const cancel = el('button', 'secondary', '취소');
    const remove = el('button', 'text-danger', '연결 해제');
    cancel.type = remove.type = 'button';
    const formTitle = el('h4');
    const error = el('p', 'studio-artwork-error');
    error.setAttribute('role', 'alert');
    error.id = 'studio-artwork-file-error';
    fileInput.setAttribute('aria-describedby', error.id);
    const actions = el('div', 'studio-artwork-actions');
    actions.append(remove, cancel, addArtBtn);
    artForm.append(formTitle, gameLabel, fileLabel, figure, error, actions);
    function closeForm() {
      clearPreview();
      artForm.reset();
      trigger.setAttribute('aria-expanded', 'false');
      artForm.hidden = true;
      if (shown !== overview) {
        renderArtworkPanel();
        focusArtwork(editing?.name);
      } else {
        trigger.focus();
      }
    }
    function focusArtwork(name) {
      const button = Array.from(artworkContainer.querySelectorAll('[data-edit-artwork]'))
        .find((item) => item.dataset.editArtwork === name);
      (button || artworkContainer.querySelector('.studio-artwork-heading button'))?.focus({ preventScroll: true });
    }
    function openForm(item, button) {
      if (artForm.getAttribute('aria-busy') === 'true') return;
      if (hasArtworkDraft() &&
          !window.confirm('저장하지 않은 이미지 변경을 버릴까요?')) return;
      if (!artForm.hidden && trigger === button) {
        closeForm();
        return;
      }
      trigger.setAttribute('aria-expanded', 'false');
      trigger = button;
      editing = item;
      trigger.setAttribute('aria-expanded', 'true');
      artForm.reset();
      clearPreview();
      uploadedImage = null;
      gameInput.value = item?.name || '';
      gameLabel.hidden = Boolean(item);
      fileName.textContent = fileGuide;
      fileName.title = '';
      fileError();
      addArtBtn.disabled = true;
      showCurrentImage();
      formTitle.textContent = item ? item.name + ' 이미지 바꾸기' : '새 대표 이미지';
      addArtBtn.textContent = item ? '변경 저장' : '이미지 연결';
      remove.hidden = !item;
      artForm.hidden = false;
      (item ? fileInput : gameInput).focus();
    }
    create.setAttribute('aria-expanded', 'false');
    create.addEventListener('click', () => openForm(null, create));
    cancel.addEventListener('click', closeForm);
    function setSaving(busy) {
      artForm.setAttribute('aria-busy', String(busy));
      for (const field of [gameInput, fileInput, addArtBtn, remove, cancel]) field.disabled = busy;
      addArtBtn.disabled = busy || !previewUrl || !preview.naturalWidth;
    }
    remove.addEventListener('click', async () => {
      if (!editing || !window.confirm(`‘${editing.name}’ 일정과 방송기록에서 대표 이미지 연결을 해제할까요?`)) return;
      const name = editing.name;
      setSaving(true);
      try {
        await postAction('studio/artwork', { gameName: name, remove: true });
      } catch (err) {
        error.textContent = toKoreanStudioError(err, '해제에 실패했습니다.');
        return;
      } finally {
        setSaving(false);
      }
      closeForm();
      try {
        await onMutated();
        await refreshOverview();
        onStatus(name + ' 대표 이미지 연결을 해제했습니다.');
        artworkContainer.querySelector('.studio-artwork-heading button')?.focus();
      } catch {
        onStatus(name + ' 이미지 연결을 해제했습니다. 목록을 새로고침해 확인해 주세요.', true);
      }
    });
    artForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const file = fileInput.files?.[0];
      const gameName = gameInput.value.trim();
      if (!file) return;
      if (!gameName) {
        gameInput.value = '';
        gameInput.reportValidity();
        return;
      }
      if (addArtBtn.disabled || artForm.getAttribute('aria-busy') === 'true') return;
      setSaving(true);
      error.textContent = '';
      addArtBtn.textContent = '저장 중…';
      try {
        onStatus('이미지를 연결하고 있습니다.');
        if (uploadedImage?.file !== file) {
          const { imageId } = await uploadImageFn(file, gameName);
          uploadedImage = { file, imageId };
        }
        await postAction('studio/artwork', { gameName, imageId: uploadedImage.imageId });
      } catch (err) {
        const message = uploadedImage?.file === file
          ? '이미지는 올렸지만 연결하지 못했습니다. 다시 저장해 주세요.'
          : toKoreanStudioError(err, '이미지를 올리지 못했습니다.');
        error.textContent = message;
        onStatus(message, true);
        return;
      } finally {
        setSaving(false);
        addArtBtn.textContent = editing ? '변경 저장' : '이미지 연결';
      }
      closeForm();
      try {
        await onMutated();
        await refreshOverview();
        focusArtwork(gameName);
        onStatus(gameName + ' 대표 이미지를 연결했습니다.');
      } catch {
        onStatus(gameName + ' 대표 이미지를 연결했습니다. 목록을 새로고침해 확인해 주세요.', true);
      }
    });
    artCard.append(artForm);

    const artGrid = el('ul', 'studio-artwork-grid');
    for (const item of overview.gameArtwork || []) {
      const box = el('li', 'studio-artwork-item');
      const img = el('img');
      img.src = `${imageBase}${item.imageId}`;
      img.alt = '';
      img.loading = 'lazy';
      const change = el('button', 'secondary studio-artwork-change');
      change.type = 'button';
      change.dataset.editArtwork = item.name;
      change.setAttribute('aria-label', item.name + ' 대표 이미지 바꾸기');
      change.setAttribute('aria-expanded', 'false');
      change.append(img, el('strong', '', item.name), el('span', 'studio-artwork-edit-label', '바꾸기'));
      change.addEventListener('click', () => openForm(item, change));
      box.append(change);
      artGrid.append(box);
    }
    if (!(overview.gameArtwork || []).length) {
      artGrid.append(el('li', 'quiet', '연결된 이미지가 없습니다.'));
    }
    artCard.append(artGrid);
    artworkContainer.append(artCard);

    if (mode === 'local-loopback') {
      const brand = overview.channelBranding || {};
      const brandCard = el('section', 'studio-section-card studio-branding-section');
      const brandHead = el('div', 'studio-artwork-heading');
      brandHead.append(el('h3', '', '채널 브랜딩 · 배너 · 카페 대문 꾸미기'));
      const cafePreviewLink = el('a', 'secondary', '카페 대문 미리보기 ↗');
      cafePreviewLink.href = '../cafe.html';
      cafePreviewLink.target = '_blank';
      cafePreviewLink.rel = 'noopener noreferrer';
      brandHead.append(cafePreviewLink);
      brandCard.append(brandHead);
      brandCard.append(el('p', 'quiet', '치지직·유튜브에서 자동으로 가져온 프로필 아이콘과 채널 링크, 상단 배너 모양, 네이버 카페 대문 탭 이름을 여기서 바로 바꿀 수 있습니다.'));

      const bForm = el('form', 'studio-dialog-fields');
      const wrapB = (txt, node) => { const l = el('label', '', txt); l.append(node); return l; };

      let draftAvatar = String(brand.brandAvatar || '');
      let draftSticker = String(brand.heroSticker || '');
      let draftTitleImg = String(brand.heroSkin?.titleImage || '');
      let draftActorSrc = String(brand.heroSkin?.actors?.[0]?.src || '');

      const avatarRow = el('div', 'studio-action-row');
      avatarRow.style.justifyContent = 'flex-start';
      avatarRow.style.borderTop = '0';
      const avatarPrev = el('img', 'studio-artwork-preview');
      avatarPrev.style.width = '56px';
      avatarPrev.style.height = '56px';
      avatarPrev.style.borderRadius = '14px';
      avatarPrev.style.objectFit = 'cover';
      avatarPrev.alt = '';
      const syncAvatarPrev = () => {
        if (draftAvatar && draftAvatar.startsWith('./images/')) avatarPrev.src = imageBase + draftAvatar.slice('./images/'.length);
        else if (draftAvatar) avatarPrev.src = '../' + draftAvatar.replace(/^\.\//, '');
        else avatarPrev.src = '../assets/dayline-symbol.svg';
      };
      syncAvatarPrev();
      const avatarFile = el('input');
      avatarFile.type = 'file';
      avatarFile.accept = 'image/png,image/jpeg,image/webp';
      avatarFile.addEventListener('change', async () => {
        const f = avatarFile.files?.[0];
        if (!f) return;
        try {
          onStatus('프로필 아이콘을 올리고 있습니다.');
          const { imageId } = await uploadImageFn(f, 'channel-avatar');
          draftAvatar = `./images/${imageId}`;
          syncAvatarPrev();
          onStatus('아이콘을 불러왔습니다. 아래 [브랜딩 저장 · 바로 반영]을 눌러 적용하세요.');
        } catch (err) {
          onStatus(toKoreanStudioError(err, '프로필 아이콘을 올리지 못했습니다.'), true);
        }
      });
      const resetAvatarBtn = el('button', 'secondary', '기본 아이콘 사용');
      resetAvatarBtn.type = 'button';
      resetAvatarBtn.addEventListener('click', () => {
        draftAvatar = '';
        syncAvatarPrev();
      });
      avatarRow.append(avatarPrev, wrapB('프로필 아이콘 변경', avatarFile), resetAvatarBtn);

      const descIn = el('input');
      descIn.maxLength = 200;
      descIn.value = String(brand.description || '');
      descIn.placeholder = '예: 매일 저녁 7시 종합 게임 방송 일정과 다시보기';

      const ytUrlIn = el('input');
      ytUrlIn.type = 'url';
      ytUrlIn.value = String(brand.links?.youtubeUrl || '');
      ytUrlIn.placeholder = 'https://www.youtube.com/@handle';
      const ytLblIn = el('input');
      ytLblIn.maxLength = 32;
      ytLblIn.value = String(brand.links?.youtubeLabel || 'YouTube');

      const rpUrlIn = el('input');
      rpUrlIn.type = 'url';
      rpUrlIn.value = String(brand.links?.replayUrl || '');
      rpUrlIn.placeholder = 'https://www.youtube.com/@replay';
      const rpLblIn = el('input');
      rpLblIn.maxLength = 32;
      rpLblIn.value = String(brand.links?.replayLabel || '풀 다시보기');

      const cfUrlIn = el('input');
      cfUrlIn.type = 'url';
      cfUrlIn.value = String(brand.links?.cafeUrl || '');
      cfUrlIn.placeholder = 'https://cafe.naver.com/...';
      const cfLblIn = el('input');
      cfLblIn.maxLength = 32;
      cfLblIn.value = String(brand.links?.cafeLabel || '팬카페');

      const heroSel = el('select');
      for (const [val, txt] of [
        ['default', '기본 배너 (채널명 타이포 + 선택 스티커 이미지)'],
        ['illustrated', '커스텀 일러스트 배너 (타이틀 이미지 + 캐릭터 이미지)'],
      ]) {
        const o = el('option', '', txt);
        o.value = val;
        heroSel.append(o);
      }
      heroSel.value = brand.heroSkin?.variant === 'illustrated' ? 'illustrated' : 'default';

      const makeUploadHelper = (labelText, onDone, clearFn) => {
        const row = el('div', 'studio-action-row');
        row.style.justifyContent = 'flex-start';
        row.style.borderTop = '0';
        const inp = el('input');
        inp.type = 'file';
        inp.accept = 'image/png,image/jpeg,image/webp';
        inp.addEventListener('change', async () => {
          const f = inp.files?.[0];
          if (!f) return;
          try {
            onStatus(`${labelText} 파일을 올리고 있습니다.`);
            const { imageId } = await uploadImageFn(f, labelText);
            onDone(`./images/${imageId}`);
            onStatus(`${labelText} 이미지를 준비했습니다. 저장 버튼을 눌러 반영하세요.`);
          } catch (err) {
            onStatus(toKoreanStudioError(err, `${labelText} 업로드에 실패했습니다.`), true);
          }
        });
        const clr = el('button', 'secondary', '지우기');
        clr.type = 'button';
        clr.addEventListener('click', () => { clearFn(); inp.value = ''; });
        row.append(wrapB(labelText, inp), clr);
        return row;
      };

      const defaultExtra = el('div', '');
      defaultExtra.append(makeUploadHelper('배너 우측 스티커 PNG (선택)', (p) => { draftSticker = p; }, () => { draftSticker = ''; }));
      const illExtra = el('div', '');
      illExtra.append(
        makeUploadHelper('커스텀 타이틀 이미지', (p) => { draftTitleImg = p; }, () => { draftTitleImg = ''; }),
        makeUploadHelper('커스텀 캐릭터 이미지', (p) => { draftActorSrc = p; }, () => { draftActorSrc = ''; }),
      );
      const syncHeroFields = () => {
        const isIll = heroSel.value === 'illustrated';
        defaultExtra.hidden = isIll;
        illExtra.hidden = !isIll;
      };
      heroSel.addEventListener('change', syncHeroFields);
      syncHeroFields();

      const tabEditIn = el('input');
      tabEditIn.maxLength = 24;
      tabEditIn.value = String(brand.cafe?.videoTabLabels?.edited || '편집 영상');
      const tabReplayIn = el('input');
      tabReplayIn.maxLength = 24;
      tabReplayIn.value = String(brand.cafe?.videoTabLabels?.replays || '풀 다시보기');
      const tabChzzkIn = el('input');
      tabChzzkIn.maxLength = 24;
      tabChzzkIn.value = String(brand.cafe?.videoTabLabels?.chzzk || '치지직');

      const tabRow = el('div', 'studio-inline-form');
      tabRow.append(
        wrapB('카페 탭 1 (편집본)', tabEditIn),
        wrapB('카페 탭 2 (풀 다시보기)', tabReplayIn),
        wrapB('카페 탭 3 (치지직)', tabChzzkIn),
      );

      const bActions = el('div', 'studio-action-row');
      const copyEmbedBtn = el('button', 'secondary', '카페 대문 삽입 주소 복사');
      copyEmbedBtn.type = 'button';
      copyEmbedBtn.addEventListener('click', async () => {
        const pubBase = typeof getPublicBaseUrl === 'function' ? String(getPublicBaseUrl() || '').replace(/\/+$/, '') : '';
        const cafeUrl = (pubBase || location.origin) + '/cafe.html';
        try {
          await navigator.clipboard?.writeText?.(cafeUrl);
          onStatus(`카페 대문 주소를 복사했습니다: ${cafeUrl}`);
        } catch {
          onStatus(cafeUrl);
        }
      });
      const saveBrandBtn = el('button', 'primary', '브랜딩 저장 · 바로 반영');
      saveBrandBtn.type = 'submit';
      bActions.append(copyEmbedBtn, saveBrandBtn);

      bForm.append(
        avatarRow,
        wrapB('채널 한 줄 소개', descIn),
        el('div', 'studio-inline-form'),
      );
      const linksRow1 = el('div', 'studio-inline-form');
      linksRow1.append(wrapB('상단 유튜브 링크', ytUrlIn), wrapB('유튜브 버튼 이름', ytLblIn));
      const linksRow2 = el('div', 'studio-inline-form');
      linksRow2.append(wrapB('다시보기 채널 링크', rpUrlIn), wrapB('다시보기 버튼 이름', rpLblIn));
      const linksRow3 = el('div', 'studio-inline-form');
      linksRow3.append(wrapB('네이버 팬카페 링크', cfUrlIn), wrapB('팬카페 버튼 이름', cfLblIn));
      bForm.append(
        linksRow1,
        linksRow2,
        linksRow3,
        wrapB('상단 배너 스타일', heroSel),
        defaultExtra,
        illExtra,
        tabRow,
        bActions,
      );

      bForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        saveBrandBtn.disabled = true;
        try {
          onStatus('채널 브랜딩 설정을 저장하고 있습니다.');
          await postAction('studio/channel-branding', {
            description: descIn.value.trim(),
            brandAvatar: draftAvatar,
            heroSticker: draftSticker,
            links: {
              youtubeUrl: ytUrlIn.value.trim(),
              youtubeLabel: ytLblIn.value.trim() || 'YouTube',
              replayUrl: rpUrlIn.value.trim(),
              replayLabel: rpLblIn.value.trim() || '풀 다시보기',
              cafeUrl: cfUrlIn.value.trim(),
              cafeLabel: cfLblIn.value.trim() || '팬카페',
            },
            heroSkin: {
              variant: heroSel.value,
              titleImage: draftTitleImg,
              actors: draftActorSrc ? [{ src: draftActorSrc, className: 'ttaem', alt: '' }] : [],
            },
            cafe: {
              videoTabLabels: {
                edited: tabEditIn.value.trim() || '편집 영상',
                replays: tabReplayIn.value.trim() || '풀 다시보기',
                chzzk: tabChzzkIn.value.trim() || '치지직',
              },
            },
          });
          await onMutated();
          await refreshOverview();
          onStatus('채널 브랜딩과 카페 대문 설정을 저장했습니다. 방송 달력을 새로고침해 확인하세요.');
        } catch (err) {
          onStatus(toKoreanStudioError(err, '브랜딩 설정 저장에 실패했습니다.'), true);
        } finally {
          saveBrandBtn.disabled = false;
        }
      });

      brandCard.append(bForm);
      artworkContainer.append(brandCard);
    }

    if (typeof onOpenScheduleMeta === 'function') {
      const pageLook = el('section', 'studio-artwork-tools');
      const title = el('h3', '', '달력 모양');
      const channel = el('button', 'secondary', '채널 안내');
      const banner = el('button', 'secondary', '이 달 배너');
      channel.type = banner.type = 'button';
      channel.addEventListener('click', () => onOpenScheduleMeta('notice'));
      banner.addEventListener('click', () => onOpenScheduleMeta('decoration'));
      pageLook.append(title, channel, banner);
      artworkContainer.append(pageLook);
    }

    if (!collabContainer && mode !== 'local-loopback') renderCollabPanel();
    if (cafeContainer === undefined) renderCafePanel();
  }

  return {
    refreshOverview,
    useOverview,
    showSurface,
    setFilter(nextFilter) {
      filterMode = nextFilter || 'all';
    },
    setSubMode(nextSubMode) {
      subMode = nextSubMode || 'broadcasts';
    },
    selectBroadcast(broadcastKey) {
      if (!broadcastKey) return false;
      selectedBroadcastKey = broadcastKey;
      openBroadcastKey = broadcastKey;
      subMode = 'broadcasts';
      filterMode = 'all';
      renderCurationPanel();
      return true;
    },
    getOverviewData: () => overview,
    hasUnsavedDrafts: () => broadcastDrafts.size > 0 || activityDrafts.size > 0 || hasArtworkDraft(),
    focusSkinTuner() {
      surface = 'artwork';
      void ensureSkinLoaded(false).then(() => {
        renderArtworkPanel();
        if (overview) painted.set('artwork', overview);
        document.getElementById('studio-skin-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    },
  };
}
