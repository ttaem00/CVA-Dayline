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

  function parseHourRange(val) {
    const [shRaw, ehRaw] = String(val || '12-23').split('-');
    const sh = Math.max(0, Math.min(23, Number(shRaw) || 12));
    const eh = Math.max(sh, Math.min(23, Number(ehRaw) || 23));
    return { sh, eh };
  }

  function setStatus(el, msg, isErr = false) {
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('err', Boolean(isErr));
  }

  const creatorPanel = $('creator-panel');
  const responderPanel = $('responder-panel');
  let activePoll = null;
  const guestPicked = new Set();
  const creatorPicked = new Set();
  let busyInfo = { offDates: new Set(), busyKeys: new Set(), reasonByKey: new Map(), reasonByDate: new Map() };
  let heatmapMode = false;

  function buildCreatorDates() {
    const start = $('create-start-date').value || kstTodayIso();
    const count = Math.max(3, Math.min(21, Number($('create-days').value || 10)));
    const dates = [];
    for (let i = 0; i < count; i++) dates.push(addDaysIso(start, i));
    return dates;
  }

  function buildPollFromCreator() {
    const dates = buildCreatorDates();
    const { sh, eh } = parseHourRange($('create-hours').value);
    const slots = [];
    for (const key of creatorPicked) {
      const [d, hStr] = key.split('@');
      const h = Number(hStr);
      if (dates.includes(d) && h >= sh && h <= eh) slots.push([d, h]);
    }
    return core.normalizePoll({
      title: $('create-title').value || '합방 시간 맞추기',
      host: $('create-host').value || '호스트',
      memo: $('create-memo').value || '',
      dates,
      startHour: sh,
      endHour: eh,
      slots,
    });
  }

  function renderCreatorGrid() {
    const dates = buildCreatorDates();
    const { sh, eh } = parseHourRange($('create-hours').value);
    const table = $('creator-grid');
    table.textContent = '';

    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    const corner = document.createElement('th');
    corner.textContent = '시간';
    htr.appendChild(corner);
    for (const d of dates) {
      const th = document.createElement('th');
      th.textContent = core.formatKoDate(d);
      htr.appendChild(th);
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    let dragging = false;
    let dragAdd = true;
    window.addEventListener('pointerup', () => { dragging = false; }, { once: false });

    const refresh = () => {
      tbody.querySelectorAll('td.slot[data-key]').forEach((td) => {
        const on = creatorPicked.has(td.getAttribute('data-key'));
        td.classList.toggle('pick', on);
        td.textContent = on ? '후보' : '';
      });
    };

    for (let h = sh; h <= eh; h++) {
      const tr = document.createElement('tr');
      const hr = document.createElement('td');
      hr.className = 'hr';
      hr.textContent = core.formatHourLabel(h);
      tr.appendChild(hr);
      for (const d of dates) {
        const td = document.createElement('td');
        const key = core.slotKey(d, h);
        td.className = 'slot';
        td.setAttribute('data-key', key);
        td.addEventListener('pointerdown', (ev) => {
          ev.preventDefault();
          dragging = true;
          dragAdd = !creatorPicked.has(key);
          if (dragAdd) creatorPicked.add(key);
          else creatorPicked.delete(key);
          refresh();
        });
        td.addEventListener('pointerenter', () => {
          if (!dragging) return;
          if (dragAdd) creatorPicked.add(key);
          else creatorPicked.delete(key);
          refresh();
        });
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    refresh();
  }

  function refreshHeatmapSidebar() {
    if (!activePoll) return;
    const myMasks = core.slotsToMasks(
      activePoll.dates,
      [...guestPicked].map((k) => {
        const [d, h] = k.split('@');
        return [d, Number(h)];
      }),
    );
    const guestName = ($('guest-name').value || '').trim();
    const extraReplies = guestName ? [{ name: guestName, masks: myMasks, note: $('guest-note').value || '' }] : [];
    const matrix = core.computeAvailabilityMatrix(activePoll, extraReplies);
    const recs = core.rankRecommendedBlocks(matrix, { minHours: 2, limit: 6 });

    const recList = $('meet-rec-list');
    recList.textContent = '';
    if (!recs.length) {
      const empty = document.createElement('p');
      empty.className = 'meet-sub';
      empty.textContent = '아직 모인 후보 시간 구간이 없습니다.';
      recList.appendChild(empty);
      return;
    }
    for (const block of recs) {
      const card = document.createElement('div');
      card.className = `meet-rec-item${block.everyoneAvailable ? ' is-all' : ''}`;
      const title = document.createElement('strong');
      title.textContent = `${block.dateLabel} ${block.startHour}~${block.endHour}시 (${block.hours}시간)`;
      const meta = document.createElement('div');
      meta.className = 'meet-sub';
      meta.textContent = `${block.everyoneAvailable ? '전원 가능 · ' : ''}${block.count}/${block.totalParticipants}명 (${block.availableNames.join(', ')})`;
      card.append(title, meta);
      recList.appendChild(card);
    }
  }

  function updateReplyPreview() {
    if (!activePoll) return '';
    const name = ($('guest-name').value || '').trim();
    const note = ($('guest-note').value || '').trim();
    const masks = core.slotsToMasks(
      activePoll.dates,
      [...guestPicked].map((k) => {
        const [d, h] = k.split('@');
        return [d, Number(h)];
      }),
    );
    const ranges = core.summarizeMasksRanges(activePoll.dates, masks, activePoll.startHour, activePoll.endHour);
    const summary = ranges.length ? ranges.map((r) => r.text).join(', ') : '선택 없음';
    let token = '';
    try {
      token = core.encodeReplyToken({ name: name || '참여자', masks, note }, activePoll);
    } catch {
      token = '';
    }
    const text = [
      `[합방 가능 시간 응답] ${name || '(닉네임을 입력해 주세요)'}`,
      `- 모임: ${activePoll.title}`,
      `- 가능 시간(${guestPicked.size}칸): ${summary}`,
      note ? `- 메모: ${note}` : null,
      token,
    ].filter(Boolean).join('\n');
    $('reply-preview').value = text;
    refreshHeatmapSidebar();
    return text;
  }

  function renderResponderGrid() {
    if (!activePoll) return;
    const table = $('responder-grid');
    table.textContent = '';

    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    const corner = document.createElement('th');
    corner.textContent = '시간(KST)';
    htr.appendChild(corner);
    for (const d of activePoll.dates) {
      const th = document.createElement('th');
      th.textContent = core.formatKoDate(d);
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
    let dragAdd = true;
    window.addEventListener('pointerup', () => { dragging = false; }, { once: false });

    const guestName = ($('guest-name').value || '').trim();
    const myMasks = core.slotsToMasks(
      activePoll.dates,
      [...guestPicked].map((k) => {
        const [d, h] = k.split('@');
        return [d, Number(h)];
      }),
    );
    const matrix = core.computeAvailabilityMatrix(
      activePoll,
      guestName ? [{ name: guestName, masks: myMasks }] : [],
    );

    const refresh = () => {
      const liveMatrix = heatmapMode
        ? core.computeAvailabilityMatrix(
            activePoll,
            ($('guest-name').value || '').trim()
              ? [{
                  name: ($('guest-name').value || '').trim(),
                  masks: core.slotsToMasks(activePoll.dates, [...guestPicked].map((k) => [k.split('@')[0], Number(k.split('@')[1])])),
                }]
              : [],
          )
        : matrix;
      tbody.querySelectorAll('td.slot[data-key]').forEach((td) => {
        const key = td.getAttribute('data-key');
        const on = guestPicked.has(key);
        const busy = busyInfo.busyKeys.has(key);
        td.classList.remove('pick', 'busy', 'heat-1', 'heat-2', 'heat-3', 'heat-all');
        if (heatmapMode) {
          const cell = liveMatrix.cells.get(key);
          const count = cell ? cell.count : 0;
          if (cell && cell.everyoneAvailable && count > 1) td.classList.add('heat-all');
          else if (count >= 3) td.classList.add('heat-3');
          else if (count === 2) td.classList.add('heat-2');
          else if (count >= 1) td.classList.add('heat-1');
          td.textContent = cell ? `${cell.count}/${cell.totalParticipants}` : '';
        } else {
          if (on) {
            td.classList.add('pick');
            td.textContent = '가능';
          } else if (busy) {
            td.classList.add('busy');
            td.textContent = '일정';
          } else {
            td.textContent = '';
          }
        }
      });
      updateReplyPreview();
    };

    for (let h = activePoll.startHour; h <= activePoll.endHour; h++) {
      const tr = document.createElement('tr');
      const hr = document.createElement('td');
      hr.className = 'hr';
      hr.textContent = core.formatHourLabel(h);
      tr.appendChild(hr);

      activePoll.dates.forEach((d, idx) => {
        const td = document.createElement('td');
        const cand = ((Number(activePoll.masks[idx] || 0) >>> 0) & (1 << h)) !== 0;
        const key = core.slotKey(d, h);
        if (!cand) {
          td.className = 'slot off';
          tr.appendChild(td);
          return;
        }
        td.className = 'slot cand';
        td.setAttribute('data-key', key);
        const showDetail = () => {
          const curMatrix = core.computeAvailabilityMatrix(
            activePoll,
            ($('guest-name').value || '').trim()
              ? [{
                  name: ($('guest-name').value || '').trim(),
                  masks: core.slotsToMasks(activePoll.dates, [...guestPicked].map((k) => [k.split('@')[0], Number(k.split('@')[1])])),
                }]
              : [],
          );
          const cell = curMatrix.cells.get(key);
          const busyMsg = busyInfo.reasonByKey.get(key);
          const parts = [`${core.formatKoDate(d)} ${core.formatHourLabel(h)}`];
          if (busyMsg) parts.push(`내 일정: ${busyMsg}`);
          if (cell) parts.push(`가능 (${cell.count}/${cell.totalParticipants}): ${cell.availableNames.join(', ') || '없음'}`);
          $('slot-hover-detail').textContent = parts.join(' · ');
        };
        td.addEventListener('pointerdown', (ev) => {
          ev.preventDefault();
          dragging = true;
          dragAdd = !guestPicked.has(key);
          if (dragAdd) guestPicked.add(key);
          else guestPicked.delete(key);
          refresh();
          showDetail();
        });
        td.addEventListener('pointerenter', () => {
          if (dragging) {
            if (dragAdd) guestPicked.add(key);
            else guestPicked.delete(key);
            refresh();
          }
          showDetail();
        });
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    refresh();
  }

  function showResponder(poll) {
    activePoll = poll;
    guestPicked.clear();
    creatorPanel.classList.add('hidden');
    responderPanel.classList.remove('hidden');
    $('meet-title').textContent = `📅 ${poll.title}`;
    $('meet-sub').textContent = `제안자: ${poll.host}${poll.memo ? ` · ${poll.memo}` : ''}`;
    renderResponderGrid();
  }

  function showCreator() {
    activePoll = null;
    responderPanel.classList.add('hidden');
    creatorPanel.classList.remove('hidden');
    $('meet-title').textContent = '📅 새 합방 시간 맞추기';
    $('meet-sub').textContent = '후보 날짜·시간을 드래그해 링크를 복사하거나 HTML 파일을 디스코드에 공유하세요.';
    if (!$('create-start-date').value) $('create-start-date').value = kstTodayIso();
    renderCreatorGrid();
  }

  function resolveRouteFromHash() {
    const hash = window.location.hash || '';
    if (hash.includes('collab=')) {
      try {
        const poll = core.decodePollToken(hash);
        if (poll.dates.length) {
          showResponder(poll);
          return;
        }
      } catch {
        setStatus($('reply-status'), '공유 링크 형식을 읽지 못했습니다. 새 시간표를 만들거나 링크를 다시 받아 주세요.', true);
      }
    }
    showCreator();
  }

  $('btn-new-poll').addEventListener('click', () => {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    showCreator();
  });

  ['create-start-date', 'create-days', 'create-hours'].forEach((id) => {
    $(id).addEventListener('change', renderCreatorGrid);
  });

  $('btn-creator-fill').addEventListener('click', () => {
    const dates = buildCreatorDates();
    const { sh, eh } = parseHourRange($('create-hours').value);
    for (const d of dates) {
      for (let h = Math.max(sh, 19); h <= Math.min(eh, 22); h++) creatorPicked.add(core.slotKey(d, h));
    }
    renderCreatorGrid();
  });

  $('btn-creator-clear').addEventListener('click', () => {
    creatorPicked.clear();
    renderCreatorGrid();
  });

  $('btn-create-copy-discord').addEventListener('click', async () => {
    const poll = buildPollFromCreator();
    const totalCand = core.masksToSlotKeys(poll.dates, poll.masks).length;
    if (!totalCand) {
      setStatus($('creator-status'), '먼저 시간표에서 후보 시간을 1칸 이상 선택해 주세요.', true);
      return;
    }
    const token = core.encodePollToken(poll);
    const shareUrl = `${window.location.origin}${window.location.pathname}#collab=${token}`;
    const msg = core.formatDiscordPollInvite(poll, shareUrl);
    try {
      await navigator.clipboard.writeText(msg);
      setStatus($('creator-status'), '디스코드 안내 문구와 공유 링크를 복사했습니다. 채널에 그대로 붙여넣으세요!');
    } catch {
      window.location.hash = `collab=${token}`;
      setStatus($('creator-status'), '클립보드 접근이 제한되어 현재 주소창에 링크를 열었습니다. 주소창 URL을 복사해 주세요.');
    }
  });

  $('btn-create-download-html').addEventListener('click', () => {
    const poll = buildPollFromCreator();
    const totalCand = core.masksToSlotKeys(poll.dates, poll.masks).length;
    if (!totalCand) {
      setStatus($('creator-status'), '먼저 시간표에서 후보 시간을 1칸 이상 선택해 주세요.', true);
      return;
    }
    const html = core.buildStandaloneCollabHtml(poll);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `합방시간표-${poll.title.replace(/[\\/:*?"<>|]/g, '_')}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    setStatus($('creator-status'), '단일 HTML 시간표 파일을 내려받았습니다. 디스코드에 파일로 올리면 상대방이 바로 열 수 있습니다.');
  });

  $('guest-name').addEventListener('input', updateReplyPreview);
  $('guest-note').addEventListener('input', updateReplyPreview);

  $('btn-pick-all-cand').addEventListener('click', () => {
    if (!activePoll) return;
    for (const k of core.masksToSlotKeys(activePoll.dates, activePoll.masks)) guestPicked.add(k);
    renderResponderGrid();
  });

  $('btn-pick-free-cand').addEventListener('click', () => {
    if (!activePoll) return;
    for (const k of core.masksToSlotKeys(activePoll.dates, activePoll.masks)) {
      if (!busyInfo.busyKeys.has(k)) guestPicked.add(k);
    }
    renderResponderGrid();
  });

  $('btn-pick-clear').addEventListener('click', () => {
    guestPicked.clear();
    renderResponderGrid();
  });

  $('btn-toggle-heatmap').addEventListener('click', () => {
    heatmapMode = !heatmapMode;
    $('btn-toggle-heatmap').classList.toggle('is-active', heatmapMode);
    renderResponderGrid();
  });

  $('btn-fetch-dayline').addEventListener('click', async () => {
    if (!activePoll) return;
    const rawUrl = ($('import-dayline-url').value || '').trim();
    if (!rawUrl) {
      setStatus($('import-status'), 'Dayline 주소를 먼저 입력해 주세요.', true);
      return;
    }
    try {
      const normalized = rawUrl.endsWith('.json')
        ? rawUrl
        : `${rawUrl.replace(/\/+$/, '')}/public-schedule.json`;
      const resp = await fetch(normalized, { mode: 'cors' });
      if (!resp.ok) throw new Error(`HTTP_${resp.status}`);
      const payload = await resp.json();
      busyInfo = core.computeBusyInfoFromDayline(activePoll.dates, payload);
      setStatus($('import-status'), `${payload?.streamer?.name || '채널'} 일정(휴방 ${busyInfo.offDates.size}일)을 불러와 표시했습니다.`);
      renderResponderGrid();
    } catch {
      setStatus($('import-status'), '주소를 직접 불러오지 못했습니다. 대신 아래 .ics 파일을 선택해 불러와 주세요.', true);
    }
  });

  $('import-ics-file').addEventListener('change', async (ev) => {
    if (!activePoll) return;
    const file = ev.target?.files?.[0];
    if (!file) return;
    const text = await file.text();
    const parsed = core.parseIcsBusyInfo(activePoll.dates, text);
    for (const k of parsed.busyKeys) busyInfo.busyKeys.add(k);
    for (const [k, v] of parsed.reasonByKey) busyInfo.reasonByKey.set(k, v);
    setStatus($('import-status'), `.ics 파일에서 ${parsed.busyKeys.size}칸의 기존 일정을 표시했습니다.`);
    renderResponderGrid();
  });

  $('btn-clear-busy').addEventListener('click', () => {
    busyInfo = { offDates: new Set(), busyKeys: new Set(), reasonByKey: new Map(), reasonByDate: new Map() };
    setStatus($('import-status'), '불러온 일정 표시를 지웠습니다.');
    renderResponderGrid();
  });

  $('btn-copy-reply').addEventListener('click', async () => {
    const name = ($('guest-name').value || '').trim();
    if (!name) {
      setStatus($('reply-status'), '먼저 내 닉네임을 입력해 주세요.', true);
      $('guest-name').focus();
      return;
    }
    const text = updateReplyPreview();
    try {
      await navigator.clipboard.writeText(text);
      setStatus($('reply-status'), '복사 완료! 디스코드에 그대로 붙여넣어 호스트에게 보내세요.');
    } catch {
      $('reply-preview').select();
      setStatus($('reply-status'), '아래 응답 상자 내용을 복사(Ctrl+C)해 디스코드로 보내주세요.');
    }
  });

  window.addEventListener('hashchange', resolveRouteFromHash);
  resolveRouteFromHash();
})();
