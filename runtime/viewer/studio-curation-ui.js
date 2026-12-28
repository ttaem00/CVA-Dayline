const el = (tag, className = '', text = '') => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== '') n.textContent = text;
  return n;
};

const ACTIVITY_TYPE_LABELS = {
  collab: '합방',
  server: '게임 서버',
  tournament: '대회 · 이벤트',
  story: '스토리 · 장기',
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

function toKoreanStudioError(err, fallback = '요청을 처리하지 못했습니다.') {
  const code = String(err?.message || err || '').trim();
  if (!code) return fallback;
  if (code === 'LOCAL_CHROMIUM_OR_EDGE_NOT_FOUND') return '이 컴퓨터에서 크롬 또는 엣지 브라우저를 찾지 못했습니다.';
  if (code === 'CAFE_LOGIN_BROWSER_START_TIMEOUT') return '네이버 로그인 전용 브라우저 창을 여는 데 시간이 초과되었습니다.';
  if (code === 'NO_OPEN_CAFE_TAB_IN_CDP') return '전용 브라우저에서 네이버 카페 화면을 연 뒤 다시 시도해 주세요.';
  if (code === 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE') return '멤버 전용 글입니다. 먼저 [🔑 네이버 로그인 창 열기]로 로그인한 뒤 다시 가져와 주세요.';
  if (code === 'CAFE_URL_REQUIRED') return '네이버 카페 공지 또는 게시판 주소를 먼저 입력해 주세요.';
  if (code === 'INVALID_NAVER_CAFE_URL' || code === 'INVALID_NAVER_URL') return '올바른 네이버 카페 주소(https://cafe.naver.com/...)를 입력해 주세요.';
  if (code === 'CAFE_CANDIDATES_REQUIRED') return '등록할 일정 후보를 1개 이상 선택해 주세요.';
  if (code === 'CAFE_CANDIDATES_FILE_NOT_FOUND') return '가져온 카페 일정 후보를 찾지 못했습니다. 먼저 공지를 다시 읽어 주세요.';
  if (code === 'MATCH_TARGET_BROADCAST_NOT_FOUND') return '연결하려는 방송 기록을 찾지 못했습니다.';
  if (code === 'INVALID_IMAGE_TYPE_SIZE' || code === 'IMAGE_UPLOAD_413') return 'JPG, PNG, WebP 이미지를 4MB 이하로 선택해 주세요.';
  if (code === 'BODY_TOO_LARGE') return '입력한 내용이 너무 깁니다. 조금 줄여서 다시 저장해 주세요.';
  if (code === 'STUDIO_LOOPBACK_ONLY' || code === 'FORBIDDEN_ORIGIN' || code === 'INVALID_CSRF_TOKEN') return '내 컴퓨터 전용 편집 화면 보안 확인에 실패했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.';
  if (code.startsWith('CDP_CALL_TIMEOUT') || code === 'CDP_CONNECTION_CLOSED' || code.startsWith('CDP_')) return '전용 브라우저와의 연결이 끊겼습니다. [🔑 네이버 로그인 창 열기]를 다시 눌러 주세요.';
  if (/^HTTP_\d+$/.test(code) || /^[A-Z0-9_]{3,64}(?::.*)?$/.test(code)) return fallback;
  return code;
}

export function mountStudioCurationTabs({
  imageBase = '../images/',
  postAction,
  getOverview,
  getCafeStatus = null,
  uploadImageFn,
  mode = 'local-loopback',
  curationContainer,
  artworkContainer,
  collabContainer = null,
  cafeContainer = undefined,
  onStatus = () => {},
  onMutated = async () => {},
  onCafeApplied = async () => {},
  onOpenRecordForBroadcast = null,
  onConfirmCollabSlot = null,
  getPublicBaseUrl = null,
  onOpenScheduleMeta = null,
}) {
  let overview = null;
  let subMode = 'broadcasts';
  let searchQuery = '';
  let filterMode = 'all';
  let selectedBroadcastKey = '';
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
  let collabHourRange = '12-23';
  let collabTitle = '합방 시간 맞추기';
  let collabMemo = '';

  async function refreshCafeStatus() {
    if (mode !== 'local-loopback' || typeof getCafeStatus !== 'function') return;
    try {
      cafeBrowserStatus = await getCafeStatus();
    } catch {
      cafeBrowserStatus = { active: false, cdpPort: null };
    }
  }

  async function refreshOverview(showBusy = true) {
    if (showBusy) onStatus('방송기록 · 내용 정리 데이터를 불러오는 중입니다.');
    const params = new URLSearchParams();
    if (searchQuery) params.set('q', searchQuery);
    if (filterMode !== 'all') params.set('filter', filterMode);
    overview = await getOverview(params);
    if (!selectedBroadcastKey && overview.broadcasts?.length) {
      selectedBroadcastKey = overview.broadcasts[0].broadcastKey;
    }
    if (!selectedActivityId && overview.activities?.length) {
      selectedActivityId = overview.activities[0].activityId;
    }
    if (!selectedVideoId && overview.youtubeEdits?.length) {
      selectedVideoId = overview.youtubeEdits[0].videoId;
    }
    await refreshCafeStatus();
    renderCurationPanel();
    renderArtworkPanel();
    renderCollabPanel();
    renderCafePanel();
    return overview;
  }

  function renderKpis(parent) {
    const c = overview?.counts || {};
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

  function renderCurationPanel() {
    if (!curationContainer) return;
    curationContainer.replaceChildren();
    if (!overview) {
      curationContainer.append(el('p', 'quiet', '데이터를 불러오는 중입니다.'));
      return;
    }

    renderKpis(curationContainer);

    const subTabRow = el('div', 'studio-subtabs');
    for (const [id, label] of [
      ['broadcasts', '1. 방송 제목 · 내용 다듬기'],
      ['activities', '2. 합방 · 서버 · 시리즈 묶음'],
      ['videos', '3. 유튜브 편집본 연결'],
    ]) {
      const btn = el('button', 'studio-subtab-btn', label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(subMode === id));
      btn.addEventListener('click', () => {
        subMode = id;
        renderCurationPanel();
      });
      subTabRow.append(btn);
    }
    curationContainer.append(subTabRow);

    const filterBar = el('div', 'studio-filter-bar');
    const searchInput = el('input');
    searchInput.type = 'search';
    searchInput.placeholder = '방송 제목, 게임, 합방 이름, 유튜브 제목으로 찾기';
    searchInput.value = searchQuery;
    searchInput.addEventListener('change', () => {
      searchQuery = searchInput.value.trim();
      void refreshOverview(false);
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        searchQuery = searchInput.value.trim();
        void refreshOverview(false);
      }
    });
    const searchBtn = el('button', 'secondary', '검색');
    searchBtn.type = 'button';
    searchBtn.addEventListener('click', () => {
      searchQuery = searchInput.value.trim();
      void refreshOverview(false);
    });
    const chipGroup = el('div', 'studio-chip-group');
    for (const [id, label] of [
      ['all', '전체'],
      ['uncurated', 'AI 정리 전'],
      ['locked', '내 수정 고정'],
      ['withdrawn', '화면에서 숨김'],
      ['unmatched_edits', '연결 전 편집본'],
    ]) {
      const chip = el('button', 'studio-chip-btn', label);
      chip.type = 'button';
      chip.setAttribute('aria-pressed', String(filterMode === id));
      chip.addEventListener('click', () => {
        filterMode = id;
        if (id === 'unmatched_edits') subMode = 'videos';
        void refreshOverview(false);
      });
      chipGroup.append(chip);
    }
    filterBar.append(searchInput, searchBtn, chipGroup);
    curationContainer.append(filterBar);

    if (subMode === 'broadcasts') renderBroadcastCurationView(curationContainer);
    else if (subMode === 'activities') renderActivityGroupsView(curationContainer);
    else renderVideoRelinkView(curationContainer);
  }

  function renderBroadcastCurationView(parent) {
    const split = el('div', 'studio-split-grid');
    const listPane = el('div', 'studio-list-pane');
    const items = overview.broadcasts || [];
    if (!items.length) {
      listPane.append(el('p', 'empty-state', '조건에 맞는 방송이 없습니다.'));
    } else {
      for (const b of items.slice(0, 120)) {
        const card = el('button', 'studio-list-card' + (b.broadcastKey === selectedBroadcastKey ? ' is-selected' : ''));
        card.type = 'button';
        const top = el('div', 'studio-card-top');
        top.append(el('span', '', `${b.date} · ${b.category || '카테고리 없음'}`), el('span', '', b.score != null ? `점수 ${b.score}` : ''));
        const title = el('div', 'studio-card-title', b.displayTitle || b.title || '(제목 없음)');
        const badges = el('div', 'studio-badge-row');
        if (b.isKey) badges.append(el('span', 'studio-pill is-key', '핵심'));
        if (b.managerLocked) badges.append(el('span', 'studio-pill is-locked', '수정 고정'));
        if (b.withdrawn) badges.append(el('span', 'studio-pill is-withdrawn', '숨김'));
        if (!b.whatHappened) badges.append(el('span', 'studio-pill', 'AI 정리 전'));
        card.append(top, title, badges);
        card.addEventListener('click', () => {
          selectedBroadcastKey = b.broadcastKey;
          renderCurationPanel();
        });
        listPane.append(card);
      }
    }

    const detailPane = el('div', 'studio-detail-pane');
    const current = items.find((b) => b.broadcastKey === selectedBroadcastKey) || items[0] || null;
    if (!current) {
      detailPane.append(el('p', 'quiet', '왼쪽에서 다듬을 방송을 선택하세요.'));
    } else {
      selectedBroadcastKey = current.broadcastKey;
      const previewBox = el('div', 'studio-preview-card');
      const previewEye = el('span', 'studio-preview-eyebrow');
      const previewTitle = el('h4');
      const previewSummary = el('p');
      const previewWhy = el('p', 'quiet');
      previewBox.append(previewEye, previewTitle, previewSummary, previewWhy);

      const form = el('form');
      form.className = 'studio-detail-form';

      const fieldDisplayTitle = el('input');
      fieldDisplayTitle.maxLength = 300;
      fieldDisplayTitle.value = current.displayTitle || '';
      fieldDisplayTitle.placeholder = current.title || '카드에 보여줄 깔끔한 제목';

      const fieldRoleLabel = el('input');
      fieldRoleLabel.maxLength = 120;
      fieldRoleLabel.value = current.roleLabel || '';
      fieldRoleLabel.placeholder = '예: 본편 · 1부 마크 · 결승';

      const fieldWhat = el('textarea');
      fieldWhat.rows = 3;
      fieldWhat.maxLength = 1000;
      fieldWhat.value = current.whatHappened || '';

      const fieldWhy = el('textarea');
      fieldWhy.rows = 2;
      fieldWhy.maxLength = 500;
      fieldWhy.value = current.whyWatch || '';

      const chkKey = el('input');
      chkKey.type = 'checkbox';
      chkKey.checked = Boolean(current.isKey);

      const chkLocked = el('input');
      chkLocked.type = 'checkbox';
      chkLocked.checked = current.curationSource ? Boolean(current.managerLocked) : true;

      const chkWithdrawn = el('input');
      chkWithdrawn.type = 'checkbox';
      chkWithdrawn.checked = Boolean(current.withdrawn);

      const selectedActs = new Set(current.activityIds || []);

      const syncPreview = () => {
        const effTitle = fieldDisplayTitle.value.trim() || current.title || '(제목 없음)';
        const role = fieldRoleLabel.value.trim();
        previewEye.textContent = `${current.date} · ${role || current.category || '방송'}${chkKey.checked ? ' · ★ 핵심 추천' : ''}`;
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

      const actWrap = el('div');
      actWrap.append(el('span', 'quiet', '소속 서버 · 합방 · 시리즈 묶음'));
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
        const recEditBtn = el('button', 'secondary', '🕒 방송 시각 · 1/2/3부 구간 수정');
        recEditBtn.type = 'button';
        recEditBtn.addEventListener('click', () => onOpenRecordForBroadcast(current));
        actions.append(recEditBtn);
      }
      const saveBtn = el('button', 'primary', '수정 내용 바로 저장');
      saveBtn.type = 'submit';
      actions.append(saveBtn);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        saveBtn.disabled = true;
        try {
          onStatus('방송 내용을 저장하고 있습니다.');
          await postAction('studio/curation/edit', {
            broadcastKey: current.broadcastKey,
            date: current.date,
            displayTitle: fieldDisplayTitle.value.trim(),
            roleLabel: fieldRoleLabel.value.trim(),
            whatHappened: fieldWhat.value.trim(),
            whyWatch: fieldWhy.value.trim(),
            isKey: chkKey.checked,
            managerLocked: chkLocked.checked,
            withdrawn: chkWithdrawn.checked,
            activityIds: [...selectedActs],
          });
          await onMutated();
          await refreshOverview(false);
          onStatus('방송 내용을 저장하고 화면을 최신 상태로 업데이트했습니다.');
        } catch (err) {
          onStatus(toKoreanStudioError(err, '내용 저장에 실패했습니다.'), true);
        } finally {
          saveBtn.disabled = false;
        }
      });

      form.append(
        wrapField('카드에 보여줄 제목', fieldDisplayTitle),
        wrapField('부제 · 역할 배지', fieldRoleLabel),
        wrapField('방송 한줄 요약', fieldWhat),
        wrapField('추천 포인트', fieldWhy),
        flagGrid,
        actWrap,
        actions,
      );
      detailPane.append(
        el('h3', '', `${current.date} · 원본 제목: ${current.title}`),
        previewBox,
        form,
      );
    }

    split.append(listPane, detailPane);
    parent.append(split);
  }

  function renderActivityGroupsView(parent) {
    const split = el('div', 'studio-split-grid');
    const listPane = el('div', 'studio-list-pane');
    const newBtn = el('button', 'primary', '+ 새 서버 · 합방 · 시리즈 그룹 만들기');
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
    const isNew = selectedActivityId === '__NEW__';
    const current = isNew ? null : (acts.find((a) => a.activityId === selectedActivityId) || acts[0] || null);
    if (current && !isNew) selectedActivityId = current.activityId;

    const form = el('form');
    const titleIn = el('input');
    titleIn.required = true;
    titleIn.maxLength = 200;
    titleIn.value = current?.title || '';
    titleIn.placeholder = '예: 마크 생존 서버, FPS 내전 합방';

    const typeSel = el('select');
    for (const [val, label] of Object.entries(ACTIVITY_TYPE_LABELS)) {
      const opt = el('option', '', label);
      opt.value = val;
      typeSel.append(opt);
    }
    typeSel.value = current?.semanticType || current?.activityType || 'collab';

    const aliasesIn = el('input');
    aliasesIn.value = (current?.aliases || []).join(', ');
    aliasesIn.placeholder = '별명들을 쉼표(,)로 구분해 입력';

    const summaryIn = el('textarea');
    summaryIn.rows = 2;
    summaryIn.maxLength = 500;
    summaryIn.value = current?.summary || '';

    const mergeSel = el('select');
    mergeSel.append(el('option', '', '합칠 중복 그룹 없음'));
    for (const other of acts) {
      if (!other.withdrawn && other.activityId !== current?.activityId) {
        const opt = el('option', '', `${other.title} (${other.memberCount || 0}회)`);
        opt.value = other.activityId;
        mergeSel.append(opt);
      }
    }

    const memberSearch = el('input');
    memberSearch.type = 'search';
    memberSearch.placeholder = '소속 방송 고르기 (날짜나 제목으로 필터)';
    const selectedMemberKeys = new Set((current?.members || []).map((m) => m.broadcastKey));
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
          await refreshOverview(false);
          onStatus(current.withdrawn ? '활동 그룹을 복구했습니다.' : '활동 그룹을 공개 화면에서 숨겼습니다.');
        } catch (err) {
          onStatus(toKoreanStudioError(err, '처리하지 못했습니다.'), true);
        } finally {
          withdrawBtn.disabled = false;
        }
      });
      actions.append(withdrawBtn);
    }
    const saveBtn = el('button', 'primary', isNew ? '새 그룹 저장' : '그룹 변경 저장');
    saveBtn.type = 'submit';
    actions.append(saveBtn);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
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
        if (res?.activityId) selectedActivityId = res.activityId;
        await onMutated();
        await refreshOverview(false);
        onStatus(`활동 그룹 "${titleIn.value.trim()}"을(를) 저장했습니다.`);
      } catch (err) {
        onStatus(toKoreanStudioError(err, '활동 그룹 저장에 실패했습니다.'), true);
      } finally {
        saveBtn.disabled = false;
      }
    });

    form.append(
      el('h3', '', isNew ? '새 활동 그룹 만들기' : `그룹 수정: ${current?.title || ''}`),
      wrap('그룹 이름', titleIn),
      wrap('활동 성격', typeSel),
      wrap('같은 뜻 별명 (쉼표 구분)', aliasesIn),
      wrap('그룹 설명', summaryIn),
      wrap('다른 중복 그룹을 이 그룹으로 합치기 (선택)', mergeSel),
      wrap('포함할 방송 검색 · 선택', memberSearch),
      memberGrid,
      actions,
    );
    detailPane.append(form);
    split.append(listPane, detailPane);
    parent.append(split);
  }

  function renderVideoRelinkView(parent) {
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

    const split = el('div', 'studio-split-grid');
    const listPane = el('div', 'studio-list-pane');
    const videos = (overview.youtubeEdits || []).filter((v) => !onlyUnmatchedVideos || (v.videoKind === 'youtube_edit' && v.matchStatus === 'unmatched' && !v.withdrawn));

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
          await refreshOverview(false);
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
          await refreshOverview(false);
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
    const kstToday = () => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const addDays = (iso, delta) => {
      const [y, m, d] = iso.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d + delta, 12, 0, 0));
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    };
    if (!collabStartDate) collabStartDate = kstToday();

    const hostName = overview.streamerName || '내 채널';
    const sched = overview.scheduleState?.published || overview.scheduleState?.draft || { events: [] };
    const schedForMeet = normalizeScheduleForMeet(sched);

    if (core) {
      const wrapL = (txt, n) => { const l = el('label', '', txt); l.append(n); return l; };

      // Card 1: When2meet visual grid + Discord invite
      const pollCard = el('section', 'studio-section-card');
      pollCard.append(
        el('h3', '', '1. 합방 후보 시간 고르고 디스코드에 공유하기'),
        el('p', 'quiet', '달력 시간표에서 합방할 수 있는 시간을 마우스로 드래그해 고르세요. 내 휴방·예정 방송은 자동으로 표시됩니다.'),
      );

      const metaRow = el('div', 'studio-inline-form');
      const titleIn = el('input');
      titleIn.value = collabTitle;
      titleIn.maxLength = 80;
      titleIn.addEventListener('input', () => { collabTitle = titleIn.value; });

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

      const rangeSel = el('select');
      for (const [val, lbl] of [['12-23', '오후 12시 ~ 밤 11시'], ['17-23', '저녁 5시 ~ 밤 11시'], ['0-23', '하루 전체 (00~23시)']]) {
        const o = el('option', '', lbl);
        o.value = val;
        rangeSel.append(o);
      }
      rangeSel.value = collabHourRange;

      const memoIn = el('input');
      memoIn.value = collabMemo;
      memoIn.maxLength = 180;
      memoIn.placeholder = '예: 2~3시간 정도 진행 예정 · 편한 시간 눌러주세요!';
      memoIn.addEventListener('input', () => { collabMemo = memoIn.value; });

      metaRow.append(
        wrapL('합방 제목', titleIn),
        wrapL('시작 날짜', startIn),
        wrapL('며칠 볼까요', daysSel),
        wrapL('시간대', rangeSel),
      );
      pollCard.append(metaRow, wrapL('전달 메모 (선택)', memoIn));

      const gridHost = el('div', 'studio-meet-grid-wrap');
      const table = el('table', 'studio-meet-grid');
      gridHost.append(table);

      const legend = el('div', 'studio-meet-legend');
      legend.innerHTML = '';
      for (const [cls, text] of [['cand', '후보로 고른 시간'], ['busy', '내 기존 방송·휴방'], ['heat-all', '모두 되는 추천 시간']]) {
        const item = el('span', 'studio-meet-leg-item');
        const dot = el('i', `studio-meet-dot ${cls}`);
        item.append(dot, document.createTextNode(text));
        legend.append(item);
      }

      const replyCard = el('section', 'studio-section-card');
      replyCard.append(
        el('h3', '', '2. 친구 응답 모아서 가장 좋은 시간 확정하기'),
        el('p', 'quiet', '디스코드에서 상대방이 보내준 응답을 아래에 그대로 붙여넣으세요. 여러 명을 한꺼번에 붙여넣어도 자동으로 합쳐집니다.'),
      );
      const replyArea = el('textarea');
      replyArea.rows = 4;
      replyArea.value = collabPasteText;
      replyArea.placeholder = '친구가 보내준 [합방 가능 시간 응답] ... DAYLINE-REPLY:... 메시지를 여기에 붙여넣으세요.';
      const heatOut = el('div', 'studio-meet-heatmap-box');

      const buildCurrentPoll = () => {
        const dates = [];
        for (let i = 0; i < collabDays; i++) dates.push(addDays(collabStartDate, i));
        const [shRaw, ehRaw] = collabHourRange.split('-');
        const sh = Number(shRaw) || 12;
        const eh = Math.max(sh, Number(ehRaw) || 23);
        const slots = [];
        for (const k of collabCandidateSlots) {
          const [d, hStr] = k.split('@');
          const h = Number(hStr);
          if (dates.includes(d) && h >= sh && h <= eh) slots.push([d, h]);
        }
        return core.normalizePoll({
          id: 'studio-' + collabStartDate.replace(/-/g, ''),
          title: collabTitle || '합방 시간 맞추기',
          host: hostName,
          memo: collabMemo,
          dates,
          startHour: sh,
          endHour: eh,
          slots,
        });
      };

      const renderHeatmapAndRecs = () => {
        heatOut.replaceChildren();
        const poll = buildCurrentPoll();
        const replies = core.extractRepliesFromText(collabPasteText, poll.dates, '');
        if (!replies.length) {
          heatOut.append(el('p', 'quiet', '아직 붙여넣은 응답이 없습니다. 위에서 후보를 골라 디스코드에 링크나 파일을 공유해 보세요.'));
          return;
        }
        const matrix = core.computeAvailabilityMatrix(poll, replies);
        const recs = core.rankRecommendedBlocks(matrix, { minHours: 2, limit: 6 });

        const namesBar = el('p', 'quiet', `총 ${matrix.totalParticipants}명 비교 (${matrix.participants.map((p) => p.name).join(', ')})`);
        heatOut.append(namesBar);

        const recList = el('ul', 'studio-slot-list');
        for (const block of recs) {
          const li = el('li', 'studio-slot-item ' + (block.everyoneAvailable ? 'is-clear' : 'is-tentative'));
          const info = el('div');
          info.append(
            el('strong', '', `${block.dateLabel} ${String(block.startHour).padStart(2, '0')}:00~${String(block.endHour).padStart(2, '0')}:00 (${block.hours}시간)`),
            el('div', 'quiet', `${block.everyoneAvailable ? '전원 가능 · ' : ''}${block.count}/${block.totalParticipants}명 가능 (${block.availableNames.join(', ')})`),
          );
          const btnGroup = el('div', 'studio-action-row');
          btnGroup.style.borderTop = '0';
          btnGroup.style.paddingTop = '0';

          const copyConfirmBtn = el('button', 'secondary', '💬 확정 안내 디코 복사');
          copyConfirmBtn.type = 'button';
          copyConfirmBtn.addEventListener('click', async () => {
            const msg = core.formatDiscordConfirmMessage(poll, block);
            await navigator.clipboard?.writeText?.(msg);
            onStatus('합방 확정 안내 문구를 클립보드에 복사했습니다.');
          });
          btnGroup.append(copyConfirmBtn);

          if (typeof onConfirmCollabSlot === 'function') {
            const lockScheduleBtn = el('button', 'primary', '📅 이 시간으로 내 일정에 확정 등록');
            lockScheduleBtn.type = 'button';
            lockScheduleBtn.addEventListener('click', async () => {
              lockScheduleBtn.disabled = true;
              try {
                await onConfirmCollabSlot(block, poll);
                await onMutated();
                onStatus(`${block.date} ${String(block.startHour).padStart(2, '0')}:00 일정으로 등록했습니다!`);
              } catch (err) {
                onStatus(err?.message || '일정 등록에 실패했습니다.', true);
              } finally {
                lockScheduleBtn.disabled = false;
              }
            });
            btnGroup.append(lockScheduleBtn);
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
        const busyInfo = core.computeBusyInfoFromDayline(poll.dates, schedForMeet);
        const replies = core.extractRepliesFromText(collabPasteText, poll.dates, '');
        const matrix = replies.length ? core.computeAvailabilityMatrix(poll, replies) : null;

        table.replaceChildren();
        const thead = document.createElement('thead');
        const htr = document.createElement('tr');
        htr.append(el('th', '', '시간'));
        for (const d of poll.dates) {
          const th = document.createElement('th');
          th.append(document.createTextNode(core.formatKoDate(d)));
          const dayReason = busyInfo.reasonByDate.get(d);
          if (dayReason) th.append(el('span', 'studio-meet-date-sub', dayReason));
          htr.append(th);
        }
        thead.append(htr);
        table.append(thead);

        const tbody = document.createElement('tbody');
        let dragging = false;
        let dragAdd = true;

        const repaint = () => {
          const livePoll = buildCurrentPoll();
          const liveMatrix = replies.length ? core.computeAvailabilityMatrix(livePoll, replies) : null;
          tbody.querySelectorAll('td.slot[data-key]').forEach((td) => {
            const key = td.getAttribute('data-key');
            const on = collabCandidateSlots.has(key);
            const busy = busyInfo.busyKeys.has(key);
            td.classList.remove('pick', 'busy', 'heat-all', 'heat-some');
            if (liveMatrix && on) {
              const c = liveMatrix.cells.get(key);
              if (c?.everyoneAvailable && c.count > 1) td.classList.add('heat-all');
              else if ((c?.count || 0) >= 2) td.classList.add('heat-some');
              else td.classList.add('pick');
              td.textContent = c ? `${c.count}/${c.totalParticipants}` : '후보';
            } else if (on) {
              td.classList.add('pick');
              td.textContent = '후보';
            } else if (busy) {
              td.classList.add('busy');
              td.textContent = '일정';
            } else {
              td.textContent = '';
            }
          });
          renderHeatmapAndRecs();
        };

        for (let h = poll.startHour; h <= poll.endHour; h++) {
          const tr = document.createElement('tr');
          tr.append(el('td', 'hr', core.formatHourLabel(h)));
          for (const d of poll.dates) {
            const td = document.createElement('td');
            const key = core.slotKey(d, h);
            td.className = 'slot';
            td.setAttribute('data-key', key);
            if (busyInfo.reasonByKey.has(key)) td.title = busyInfo.reasonByKey.get(key);
            td.addEventListener('pointerdown', (ev) => {
              ev.preventDefault();
              dragging = true;
              window.addEventListener('pointerup', () => { dragging = false; }, { once: true });
              dragAdd = !collabCandidateSlots.has(key);
              if (dragAdd) collabCandidateSlots.add(key);
              else collabCandidateSlots.delete(key);
              repaint();
            });
            td.addEventListener('pointerenter', () => {
              if (!dragging) return;
              if (dragAdd) collabCandidateSlots.add(key);
              else collabCandidateSlots.delete(key);
              repaint();
            });
            tr.append(td);
          }
          tbody.append(tr);
        }
        table.append(tbody);
        repaint();
      };

      startIn.addEventListener('change', () => { collabStartDate = startIn.value || kstToday(); renderStudioMeetGrid(); });
      daysSel.addEventListener('change', () => { collabDays = Number(daysSel.value) || 10; renderStudioMeetGrid(); });
      rangeSel.addEventListener('change', () => { collabHourRange = rangeSel.value || '12-23'; renderStudioMeetGrid(); });
      replyArea.addEventListener('input', () => { collabPasteText = replyArea.value; renderStudioMeetGrid(); });

      const toolbar = el('div', 'studio-action-row');
      toolbar.style.justifyContent = 'flex-start';
      const fillEvenBtn = el('button', 'secondary', '내 일정 비는 저녁(19~22시) 자동 채우기');
      fillEvenBtn.type = 'button';
      fillEvenBtn.addEventListener('click', () => {
        const poll = buildCurrentPoll();
        const busyInfo = core.computeBusyInfoFromDayline(poll.dates, schedForMeet);
        for (const d of poll.dates) {
          for (let h = Math.max(poll.startHour, 19); h <= Math.min(poll.endHour, 22); h++) {
            const k = core.slotKey(d, h);
            if (!busyInfo.busyKeys.has(k)) collabCandidateSlots.add(k);
          }
        }
        renderStudioMeetGrid();
      });
      const clearGridBtn = el('button', 'secondary', '선택 비우기');
      clearGridBtn.type = 'button';
      clearGridBtn.addEventListener('click', () => {
        collabCandidateSlots.clear();
        renderStudioMeetGrid();
      });
      const copyInviteBtn = el('button', 'primary', '📋 디스코드 공유 링크 + 문구 복사');
      copyInviteBtn.type = 'button';
      copyInviteBtn.addEventListener('click', async () => {
        const poll = buildCurrentPoll();
        if (!core.masksToSlotKeys(poll.dates, poll.masks).length) {
          onStatus('먼저 시간표에서 후보 시간을 1칸 이상 선택해 주세요.', true);
          return;
        }
        const token = core.encodePollToken(poll);
        const pubBase = typeof getPublicBaseUrl === 'function' ? String(getPublicBaseUrl() || '').replace(/\/+$/, '') : '';
        const baseForShare = pubBase || (typeof window !== 'undefined'
          ? window.location.href.replace(/\/(?:studio|admin)\/.*$/i, '')
          : '');
        const shareUrl = `${baseForShare}/meet/#collab=${token}`;
        const invite = core.formatDiscordPollInvite(poll, shareUrl);
        await navigator.clipboard?.writeText?.(invite);
        onStatus('디스코드 안내 문구와 응답 링크를 복사했습니다! 채널에 그대로 붙여넣으세요.');
      });
      const dlHtmlBtn = el('button', 'secondary', '📄 단일 HTML 파일 내려받기');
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
        onStatus('단일 HTML 시간표를 내려받았습니다. 디스코드에 올리면 상대방이 바로 열 수 있습니다.');
      });

      toolbar.append(fillEvenBtn, clearGridBtn, copyInviteBtn, dlHtmlBtn);
      pollCard.append(legend, toolbar, gridHost);
      replyCard.append(replyArea, heatOut);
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

  function renderArtworkPanel() {
    if (!artworkContainer) return;
    artworkContainer.replaceChildren();
    if (!overview) {
      artworkContainer.append(el('p', 'quiet', '불러오는 중입니다.'));
      return;
    }

    if (typeof onOpenScheduleMeta === 'function') {
      const channelCard = el('section', 'studio-section-card');
      channelCard.append(
        el('h3', '', '채널 정보 · 월간 달력 꾸미기'),
        el('p', 'quiet', '달력 상단에 표시되는 채널 이름, 시청 안내, 이번 달 배너와 색상을 바꿉니다.'),
      );
      const row = el('div', 'studio-action-row');
      row.style.justifyContent = 'flex-start';
      row.style.borderTop = '0';
      row.style.paddingTop = '0';
      const noticeBtn = el('button', 'secondary', '채널 이름 · 시청 안내 수정');
      noticeBtn.type = 'button';
      noticeBtn.addEventListener('click', () => onOpenScheduleMeta('notice'));
      const decoBtn = el('button', 'secondary', '이 달 배너 · 색상 꾸미기');
      decoBtn.type = 'button';
      decoBtn.addEventListener('click', () => onOpenScheduleMeta('decoration'));
      row.append(noticeBtn, decoBtn);
      channelCard.append(row);
      artworkContainer.append(channelCard);
    }

    const artCard = el('section', 'studio-section-card');
    artCard.append(el('h3', '', '게임 · 카테고리 대표 아트워크'), el('p', 'quiet', '같은 게임 이름의 일정과 방송기록에 공통으로 보여줄 대표 이미지를 등록하거나 해제합니다.'));
    const artForm = el('form', 'studio-inline-form');
    const gameInput = el('input');
    gameInput.required = true;
    gameInput.placeholder = '게임 또는 카테고리 이름';
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/png,image/jpeg,image/webp';
    fileInput.required = true;
    const addArtBtn = el('button', 'primary', '이미지 올리기 · 연결');
    addArtBtn.type = 'submit';
    const wrapL = (txt, n) => { const l = el('label', '', txt); l.append(n); return l; };
    artForm.append(wrapL('게임 이름', gameInput), wrapL('이미지 파일 (JPG/PNG/WebP)', fileInput), addArtBtn);
    artForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const file = fileInput.files?.[0];
      if (!file) return;
      addArtBtn.disabled = true;
      try {
        onStatus('아트워크 이미지를 등록하는 중입니다.');
        const up = await uploadImageFn(file, gameInput.value.trim());
        await postAction('studio/artwork', { gameName: gameInput.value.trim(), imageId: up.imageId });
        await onMutated();
        await refreshOverview(false);
        onStatus(`"${gameInput.value.trim()}" 대표 이미지를 저장했습니다.`);
      } catch (err) {
        onStatus(toKoreanStudioError(err, '아트워크 등록에 실패했습니다.'), true);
      } finally {
        addArtBtn.disabled = false;
      }
    });
    artCard.append(artForm);

    const artGrid = el('div', 'studio-artwork-grid');
    for (const item of overview.gameArtwork || []) {
      const box = el('div', 'studio-artwork-item');
      const img = el('img');
      img.src = `${imageBase}${item.imageId}`;
      img.alt = item.name;
      img.loading = 'lazy';
      const rm = el('button', 'secondary', '연결 해제');
      rm.type = 'button';
      rm.addEventListener('click', async () => {
        rm.disabled = true;
        try {
          await postAction('studio/artwork', { gameName: item.name, remove: true });
          await onMutated();
          await refreshOverview(false);
          onStatus(`"${item.name}" 대표 이미지 연결을 해제했습니다.`);
        } catch (err) {
          onStatus(toKoreanStudioError(err, '해제에 실패했습니다.'), true);
        } finally {
          rm.disabled = false;
        }
      });
      box.append(img, el('strong', '', item.name), rm);
      artGrid.append(box);
    }
    if (!(overview.gameArtwork || []).length) {
      artGrid.append(el('p', 'quiet', '직접 등록된 게임 이미지가 아직 없습니다.'));
    }
    artCard.append(artGrid);
    artworkContainer.append(artCard);

    if (!collabContainer) renderCollabPanel();
    if (cafeContainer === undefined) renderCafePanel();
  }

  return {
    refreshOverview,
    setFilter(nextFilter) {
      filterMode = nextFilter || 'all';
    },
    setSubMode(nextSubMode) {
      subMode = nextSubMode || 'broadcasts';
    },
    selectBroadcast(broadcastKey) {
      if (!broadcastKey) return false;
      selectedBroadcastKey = broadcastKey;
      subMode = 'broadcasts';
      filterMode = 'all';
      renderCurationPanel();
      return true;
    },
    getOverviewData: () => overview,
  };
}
