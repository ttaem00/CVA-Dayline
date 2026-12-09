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

export function mountStudioCurationTabs({
  imageBase = '../images/',
  postAction,
  getOverview,
  uploadImageFn,
  mode = 'local-loopback',
  curationContainer,
  artworkContainer,
  onStatus = () => {},
  onMutated = async () => {},
  onCafeApplied = async () => {},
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

  async function refreshOverview(showBusy = true) {
    if (showBusy) onStatus('큐레이션 · 연결 데이터를 불러오는 중입니다.');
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
    renderCurationPanel();
    renderArtworkPanel();
    return overview;
  }

  function renderKpis(parent) {
    const c = overview?.counts || {};
    const bar = el('div', 'studio-kpi-bar');
    for (const [label, value] of [
      ['전체 방송', c.totalBroadcasts ?? 0],
      ['미큐레이션', c.uncuratedBroadcasts ?? 0],
      ['수동 잠금', c.lockedBroadcasts ?? 0],
      ['제외됨', c.withdrawnBroadcasts ?? 0],
      ['활동 그룹', c.totalActivities ?? 0],
      ['미연결 편집본', c.unmatchedEdits ?? 0],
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
      ['broadcasts', '1. 방송 카드 · 제목 다듬기'],
      ['activities', '2. 서버 · 합방 · 시리즈 그룹'],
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
    searchInput.placeholder = '방송 제목, 게임, 활동 이름, 유튜브 제목으로 찾기';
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
      ['uncurated', '미큐레이션'],
      ['locked', '수동 잠금'],
      ['withdrawn', '제외됨'],
      ['unmatched_edits', '미연결 편집본'],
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
        if (b.managerLocked) badges.append(el('span', 'studio-pill is-locked', '잠금'));
        if (b.withdrawn) badges.append(el('span', 'studio-pill is-withdrawn', '제외'));
        if (!b.whatHappened) badges.append(el('span', 'studio-pill', '미큐레이션'));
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
        mkCheck(chkKey, '핵심 방송 지정'),
        mkCheck(chkLocked, 'AI 자동 덮어쓰기 잠금 (managerLocked)'),
        mkCheck(chkWithdrawn, '공개 화면 노출 제외 (withdrawn)'),
      );

      const actWrap = el('div');
      actWrap.append(el('span', 'quiet', '소속 서버 · 합방 · 시리즈 그룹'));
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
      const saveBtn = el('button', 'primary', '큐레이션 수정 저장');
      saveBtn.type = 'submit';
      actions.append(saveBtn);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        saveBtn.disabled = true;
        try {
          onStatus('방송 큐레이션을 저장하고 있습니다.');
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
          onStatus('방송 큐레이션을 저장하고 공개 화면 캐시를 갱신했습니다.');
        } catch (err) {
          onStatus(err?.message || '큐레이션 저장에 실패했습니다.', true);
        } finally {
          saveBtn.disabled = false;
        }
      });

      form.append(
        wrapField('카드에 보여줄 제목 (displayTitle)', fieldDisplayTitle),
        wrapField('역할 · 부제 배지 (roleLabel)', fieldRoleLabel),
        wrapField('방송 요약 (whatHappened)', fieldWhat),
        wrapField('추천 포인트 (whyWatch)', fieldWhy),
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
      if (act.withdrawn) badges.append(el('span', 'studio-pill is-withdrawn', '제외됨'));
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
          onStatus(err?.message || '처리하지 못했습니다.', true);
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
        onStatus(err?.message || '활동 그룹 저장에 실패했습니다.', true);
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
    const onlyUnmatchedBtn = el('button', 'studio-chip-btn', '미연결 편집본만 보기');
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
      top.append(el('span', '', `${v.publishedOn || ''} · ${v.videoKind}`), el('span', '', v.matchStatus));
      const badges = el('div', 'studio-badge-row');
      if (v.agentStandaloneLocked) badges.append(el('span', 'studio-pill is-locked', '단독 잠금'));
      if (v.managerLocked) badges.append(el('span', 'studio-pill is-locked', '수동'));
      if (v.withdrawn) badges.append(el('span', 'studio-pill is-withdrawn', '제외'));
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
      const standaloneBtn = el('button', 'secondary', '단독 영상으로 잠금');
      standaloneBtn.type = 'button';
      const withdrawBtn = el('button', 'secondary', current.withdrawn ? '노출 복구' : '노출 제외');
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
          onStatus(err?.message || '영상 연결 변경에 실패했습니다.', true);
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
          onStatus(err?.message || '처리하지 못했습니다.', true);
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
        wrap('연결 유형', relSel),
        wrap('내용 한줄 메모 (topicHint)', topicIn),
        wrap('연결할 원방송 찾기', targetSearch),
        targetsGrid,
        actions,
      );
    }

    split.append(listPane, detailPane);
    parent.append(split);
  }

  function renderArtworkPanel() {
    if (!artworkContainer) return;
    artworkContainer.replaceChildren();
    if (!overview) {
      artworkContainer.append(el('p', 'quiet', '불러오는 중입니다.'));
      return;
    }

    // 1. Game Artwork Card
    const artCard = el('section', 'studio-section-card');
    artCard.append(el('h3', '', '게임 · 카테고리 대표 아트워크'), el('p', 'quiet', '같은 게임 이름의 일정과 방송기록에 공통으로 적용할 대표 이미지를 등록하거나 해제합니다.'));
    const artForm = el('form', 'studio-inline-form');
    const gameInput = el('input');
    gameInput.required = true;
    gameInput.placeholder = '게임 또는 카테고리 이름';
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/png,image/jpeg,image/webp';
    fileInput.required = true;
    const addArtBtn = el('button', 'primary', '아트워크 업로드 · 연결');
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
        onStatus(`"${gameInput.value.trim()}" 대표 아트워크를 저장했습니다.`);
      } catch (err) {
        onStatus(err?.message || '아트워크 등록에 실패했습니다.', true);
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
          onStatus(`"${item.name}" 대표 아트워크 연결을 해제했습니다.`);
        } catch (err) {
          onStatus(err?.message || '해제에 실패했습니다.', true);
        } finally {
          rm.disabled = false;
        }
      });
      box.append(img, el('strong', '', item.name), rm);
      artGrid.append(box);
    }
    if (!(overview.gameArtwork || []).length) {
      artGrid.append(el('p', 'quiet', '직접 등록된 게임 아트워크가 아직 없습니다.'));
    }
    artCard.append(artGrid);
    artworkContainer.append(artCard);

    // 2. Serverless Collab Free-Slot Finder
    const collabCard = el('section', 'studio-section-card');
    collabCard.append(
      el('h3', '', '무서버 합방 빈 시간 탐색'),
      el('p', 'quiet', '상대 스트리머의 Dayline 주소, public-schedule.json 또는 .ics 캘린더 주소를 한 줄에 하나씩 넣으면 전원 비는 시간대와 전달 문구를 뽑아 줍니다.'),
    );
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
    tentLbl.append(tentCheck, el('span', '', '미확정(조율 가능) 포함'));
    const findBtn = el('button', 'primary', '겹치는 빈 시간 찾기');
    findBtn.type = 'button';

    optGrid.append(
      wrapL('탐색 일수', daysInput),
      wrapL('최소 시간(분)', minMinInput),
      wrapL('선호 시간대 (KST)', winInput),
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
      for (const [label, key] of [['디스코드 제안 문구 복사', 'discordMessage'], ['카카오톡 문구 복사', 'kakaoMessage']]) {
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
        onStatus(err?.message || '합방 빈 시간을 찾지 못했습니다.', true);
      } finally {
        findBtn.disabled = false;
      }
    });
    collabCard.append(wrapL('상대 스트리머 Dayline / .ics 주소 (한 줄에 1개)', peerArea), optGrid, collabOut);
    renderCollabResult();
    artworkContainer.append(collabCard);

    // 3. Opt-in Naver Cafe Notice Candidate Reader (Local Loopback Only)
    const cafeCard = el('section', 'studio-section-card');
    cafeCard.append(
      el('h3', '', '선택형 네이버 카페 공지 일정 추출'),
      el('p', 'quiet', mode === 'local-loopback'
        ? '전체공개 공지 URL을 읽거나, 본인이 직접 로그인해 열어둔 로컬 브라우저 포트(--cdp-port)에서 본문 텍스트만 읽어 일정 후보를 뽑습니다. 쿠키·로그인 정보는 읽지 않습니다.'
        : '카페 로그인 프로필 연동은 로컬 Dayline Studio(또는 CLI cafe-scan)에서 실행해 후보를 확인한 뒤 반영하세요.'),
    );
    if (mode === 'local-loopback') {
      const cafeForm = el('form', 'studio-inline-form');
      const urlIn = el('input');
      urlIn.type = 'url';
      urlIn.required = true;
      urlIn.placeholder = 'https://cafe.naver.com/... 공지글 주소';
      const cdpIn = el('input');
      cdpIn.type = 'number';
      cdpIn.placeholder = '멤버 전용 글일 때만 CDP 포트 (예: 9222)';
      const scanBtn = el('button', 'secondary', '공지 일정 후보 추출');
      scanBtn.type = 'submit';
      cafeForm.append(wrapL('카페 공지 URL', urlIn), wrapL('로컬 브라우저 CDP 포트 (선택)', cdpIn), scanBtn);

      const cafeOut = el('div');
      const renderCafeOut = () => {
        cafeOut.replaceChildren();
        if (!latestCafeScan) return;
        const cands = latestCafeScan.candidates || [];
        if (!cands.length) {
          cafeOut.append(el('p', 'quiet', latestCafeScan.reason === 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE'
            ? '멤버 전용 글입니다. 직접 로그인한 로컬 브라우저 CDP 포트를 연결해 다시 읽어오세요.'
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
        const applyBtn = el('button', 'primary', '확인한 후보를 예정 일정에 반영');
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
            onStatus(`확인한 카페 일정 ${res.appliedCount || 0}건을 반영하고 공개했습니다.`);
          } catch (err) {
            onStatus(err?.message || '카페 후보 반영에 실패했습니다.', true);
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
            ...(cdpIn.value ? { cdpPort: Number(cdpIn.value) } : {}),
          });
          renderCafeOut();
          onStatus(`공지에서 일정 후보 ${latestCafeScan.candidates?.length || 0}건을 찾았습니다. 확인 후 반영하세요.`);
        } catch (err) {
          onStatus(err?.message || '공지 추출에 실패했습니다.', true);
        } finally {
          scanBtn.disabled = false;
        }
      });
      cafeCard.append(cafeForm, cafeOut);
    }
    artworkContainer.append(cafeCard);
  }

  return {
    refreshOverview,
    setFilter(nextFilter) {
      filterMode = nextFilter || 'all';
    },
    getOverviewData: () => overview,
  };
}
