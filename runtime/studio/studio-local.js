import { ACCENTS, CONTENT } from '../content.js';
import { linksFromText, linksToText } from '../links.js';
import { renderSchedule } from '../render.js';
import { mountStudioCurationTabs } from '../studio-curation-ui.js';

const $ = (s) => document.querySelector(s);
const el = (tag, className = '', text = '') => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== '') n.textContent = text;
  return n;
};
const kstToday = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

let csrfToken = '';
let publicBaseUrl = '';
let overview = null;
let editingEventId = null;
let editingRecord = null;
const studioChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cva-dayline-studio') : null;

function setStatus(msg, isErr = false) {
  const node = $('#studio-status');
  node.textContent = msg;
  node.classList.toggle('error', Boolean(isErr));
}

function notifyStudioMutated() {
  try { studioChannel?.postMessage({ type: 'mutated', at: Date.now() }); } catch {}
}

function toKoreanStudioError(code, fallback = '요청을 처리하지 못했습니다.') {
  const s = String(code || '').trim();
  if (!s) return fallback;
  if (s === 'INVALID_IMAGE_TYPE_SIZE' || s === 'IMAGE_UPLOAD_413') return 'JPG, PNG, WebP 이미지를 4MB 이하로 선택해 주세요.';
  if (s === 'BODY_TOO_LARGE') return '입력한 내용이 너무 깁니다. 조금 줄여서 다시 저장해 주세요.';
  if (s === 'STUDIO_LOOPBACK_ONLY' || s === 'FORBIDDEN_ORIGIN' || s === 'INVALID_CSRF_TOKEN') return '내 컴퓨터 전용 편집 화면 보안 확인에 실패했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.';
  if (s === 'LOCAL_CHROMIUM_OR_EDGE_NOT_FOUND') return '이 컴퓨터에서 크롬 또는 엣지 브라우저를 찾지 못했습니다.';
  if (s === 'CAFE_LOGIN_BROWSER_START_TIMEOUT') return '네이버 로그인 전용 브라우저 창을 여는 데 시간이 초과되었습니다.';
  if (s === 'NO_OPEN_CAFE_TAB_IN_CDP') return '전용 브라우저에서 네이버 카페 화면을 연 뒤 다시 시도해 주세요.';
  if (s === 'MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE') return '멤버 전용 글입니다. 먼저 [🔑 네이버 로그인 창 열기]로 로그인한 뒤 다시 가져와 주세요.';
  if (/^HTTP_\d+$/.test(s) || /^[A-Z0-9_]{3,64}(?::.*)?$/.test(s)) return fallback;
  return s;
}

async function studioFetch(route, opts = {}) {
  const clean = String(route || '').replace(/^\/+/, '');
  const isPost = (opts.method || 'GET').toUpperCase() !== 'GET';
  const hdrs = { ...(opts.headers || {}) };
  if (isPost) {
    if (!csrfToken) {
      const sess = await fetch('/api/studio/session', { cache: 'no-store' }).then((r) => r.json());
      csrfToken = sess.csrfToken || '';
    }
    hdrs['X-Dayline-Studio-Token'] = csrfToken;
    if (typeof opts.body === 'string' && !hdrs['Content-Type']) {
      hdrs['Content-Type'] = 'application/json';
    }
  }
  const res = await fetch('/api/' + clean, { cache: 'no-store', ...opts, headers: hdrs });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(toKoreanStudioError(data.error || `HTTP_${res.status}`, '서버에서 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.'));
  return data;
}

async function uploadLocalImage(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 4_000_000) {
    throw new Error('JPG, PNG, WebP 파일을 4MB 이하로 선택해 주세요.');
  }
  if (!csrfToken) {
    const sess = await fetch('/api/studio/session', { cache: 'no-store' }).then((r) => r.json());
    csrfToken = sess.csrfToken || '';
  }
  const res = await fetch('/api/studio/images', {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': file.type,
      'X-Dayline-Studio-Token': csrfToken,
    },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(toKoreanStudioError(data.error || `IMAGE_UPLOAD_${res.status}`, '이미지를 올리지 못했습니다.'));
  return data;
}

const curationUi = mountStudioCurationTabs({
  imageBase: '/images/',
  mode: 'local-loopback',
  curationContainer: $('#curation-panel'),
  collabContainer: $('#collab-panel'),
  cafeContainer: $('#cafe-panel'),
  artworkContainer: $('#artwork-panel'),
  getOverview: (params) => studioFetch('studio/overview' + (params?.toString() ? '?' + params.toString() : '')),
  getCafeStatus: () => studioFetch('studio/cafe-browser-status'),
  postAction: (route, body) => studioFetch(route, { method: 'POST', body: JSON.stringify(body) }),
  uploadImageFn: uploadLocalImage,
  onStatus: setStatus,
  onMutated: async () => {
    notifyStudioMutated();
  },
  onCafeApplied: async () => {
    await loadAll();
  },
  onOpenRecordForBroadcast: (b) => {
    openRecordDialog(b?.date, b);
  },
  onConfirmCollabSlot: async (block, poll) => {
    await studioFetch('studio/plan/upsert', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'broadcast',
        status: 'confirmed',
        date: block.date,
        time: `${String(block.startHour).padStart(2, '0')}:00`,
        title: poll?.title || '합방',
        details: `참여: ${(block.availableNames || []).join(', ')}${poll?.memo ? ` · ${poll.memo}` : ''}`,
        publish: true,
      }),
    });
    notifyStudioMutated();
    await loadAll();
  },
  getPublicBaseUrl: () => publicBaseUrl,
  onOpenScheduleMeta: (kind) => {
    if (kind === 'notice') $('#edit-notice')?.click();
    else $('#decorate-month')?.click();
  },
});

function activeTab(name) {
  const normalized = name === 'records' ? 'curation' : name;
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    const active = btn.dataset.tab === normalized;
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
  });
  const panelMap = {
    plans: '#plans-panel',
    curation: '#curation-panel-shell',
    collab: '#collab-panel',
    artwork: '#artwork-panel',
  };
  for (const [k, sel] of Object.entries(panelMap)) {
    const panel = $(sel);
    if (panel) panel.hidden = k !== normalized;
  }
  if (normalized === 'curation' || normalized === 'collab' || normalized === 'artwork') {
    void curationUi.refreshOverview().catch((err) => setStatus(err.message, true));
  }
}

document.querySelectorAll('[data-tab]').forEach((btn, idx, list) => {
  btn.addEventListener('click', () => activeTab(btn.dataset.tab));
  btn.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : (idx + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
    activeTab(list[next].dataset.tab);
    list[next].focus();
  });
});

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => $('#' + btn.dataset.close).close());
});

for (const [key, label] of Object.entries(ACCENTS)) {
  if (key === 'auto') continue;
  const opt = el('option', '', label);
  opt.value = key;
  $('#decoration-form').elements.theme.append(opt);
}

function renderPlans() {
  if (!overview) return;
  const sched = overview.scheduleState?.published || overview.scheduleState?.draft || { events: [] };
  const month = $('#plan-month').value;
  const calTarget = $('#manager-calendar');
  const scratch = el('div');
  scratch.id = 'preview-details';
  renderSchedule(calTarget, scratch, sched, month, [], { privateImages: false, compact: true });

  calTarget.querySelectorAll('.calendar-day').forEach((cell) => {
    const num = cell.querySelector('.day-number');
    if (!num) return;
    const addBtn = el('button', 'day-number day-add', num.textContent);
    addBtn.type = 'button';
    addBtn.setAttribute('aria-label', `${cell.dataset.date} 일정 추가`);
    addBtn.addEventListener('click', () => openEventDialog(cell.dataset.date));
    num.replaceWith(addBtn);
  });
  calTarget.querySelectorAll('[data-event-id]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      openEventDialog(null, link.dataset.eventId);
    });
  });

  const agenda = $('#manager-agenda');
  agenda.replaceChildren();
  const events = (sched.events || []).filter((e) => String(e.date || '').startsWith(month)).sort((a, b) => a.date.localeCompare(b.date));
  for (const ev of events) {
    const li = el('li');
    const btn = el('button', 'agenda-item');
    btn.type = 'button';
    btn.append(
      el('span', 'agenda-date', `${ev.date.slice(5).replace('-', '/')} · ${ev.kind === 'off' ? '휴방' : (ev.startAt?.slice(11, 16) || '시간 미정')}`),
      el('span', 'agenda-title', ev.visual?.displayName || ev.title),
      el('span', 'badge ' + ev.status, ev.status === 'confirmed' ? '확정' : '미확정'),
    );
    btn.addEventListener('click', () => openEventDialog(null, ev.id));
    li.append(btn);
    agenda.append(li);
  }
  if (!events.length) agenda.append(el('li', 'empty-state', '이 달에 등록된 일정이 없습니다. 달력 날짜를 눌러 일정을 추가하세요.'));
  $('#plan-count').textContent = `${events.length}개`;
}

function renderRecordsTab() {
  if (!overview) return;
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

function openEventDialog(date = null, id = null) {
  editingEventId = id;
  const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || { events: [] };
  const ev = id ? (sched.events || []).find((x) => x.id === id) : null;
  const form = $('#event-form');
  form.reset();
  $('#event-error').textContent = '';
  $('#event-dialog-title').textContent = ev ? '일정 수정' : '일정 만들기';
  form.elements.kind.value = ev?.kind === 'off' ? 'off' : 'broadcast';
  form.elements.title.value = ev?.title || '';
  form.elements.displayName.value = ev?.visual?.displayName || '';
  form.elements.date.value = ev?.date || date || kstToday();
  form.elements.time.value = ev?.startAt?.slice(11, 16) || '';
  form.elements.status.value = ev?.status === 'tentative' ? 'tentative' : 'confirmed';
  form.elements.condition.value = ev?.condition || '';
  form.elements.gameName.value = ev?.gameName || '';
  form.elements.details.value = ev?.details || '';
  $('#remove-event').hidden = !ev;
  $('#event-dialog').showModal();
  form.elements.title.focus();
}

function addChangeRow(row = {}) {
  const form = $('#record-form');
  const box = el('div', 'change-row');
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
  box._inputs = { atIn, titleIn, catIn, conSel };
  $('#change-rows').append(box);
}

function openRecordDialog(date = null, rec = null) {
  editingRecord = rec;
  const form = $('#record-form');
  form.reset();
  $('#record-error').textContent = '';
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
  $('#delete-record').hidden = !rec;
  $('#record-dialog').showModal();
  form.elements.title.focus();
}

$('#add-change').addEventListener('click', () => addChangeRow());
$('#add-event').addEventListener('click', () => openEventDialog(kstToday()));
$('#add-record').addEventListener('click', () => openRecordDialog(kstToday()));

$('#event-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    await studioFetch('studio/plan/upsert', {
      method: 'POST',
      body: JSON.stringify({
        ...(editingEventId ? { id: editingEventId } : {}),
        kind: form.elements.kind.value,
        title: form.elements.title.value,
        displayName: form.elements.displayName.value,
        date: form.elements.date.value,
        time: form.elements.time.value || null,
        status: form.elements.status.value,
        condition: form.elements.condition.value,
        gameName: form.elements.gameName.value,
        details: form.elements.details.value,
        publish: true,
      }),
    });
    $('#event-dialog').close();
    notifyStudioMutated();
    await loadAll();
    setStatus('예정 일정을 저장하고 반영했습니다.');
  } catch (err) {
    $('#event-error').textContent = err.message;
  }
});

$('#remove-event').addEventListener('click', async () => {
  if (!editingEventId) return;
  try {
    await studioFetch('studio/plan/remove', {
      method: 'POST',
      body: JSON.stringify({ id: editingEventId, publish: true }),
    });
    $('#event-dialog').close();
    notifyStudioMutated();
    await loadAll();
    setStatus('일정을 삭제했습니다.');
  } catch (err) {
    $('#event-error').textContent = err.message;
  }
});

$('#edit-notice').addEventListener('click', () => {
  const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || {};
  const form = $('#notice-form');
  form.elements.streamer.value = sched.streamer || 'Creator';
  form.elements.notice.value = sched.notice || '';
  $('#notice-error').textContent = '';
  $('#notice-dialog').showModal();
});

$('#notice-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    await studioFetch('studio/schedule/meta', {
      method: 'POST',
      body: JSON.stringify({
        streamer: form.elements.streamer.value,
        notice: form.elements.notice.value,
        publish: true,
      }),
    });
    $('#notice-dialog').close();
    notifyStudioMutated();
    await loadAll();
    setStatus('스트리머 · 시청 안내를 저장했습니다.');
  } catch (err) {
    $('#notice-error').textContent = err.message;
  }
});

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
  $('#decoration-dialog').showModal();
});

$('#decoration-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    let imageId = (overview?.scheduleState?.published || overview?.scheduleState?.draft)?.decorations?.[form.elements.month.value]?.imageId || '';
    const file = form.elements.imageFile.files?.[0];
    if (file) {
      const up = await uploadLocalImage(file);
      imageId = up.imageId;
    }
    await studioFetch('studio/schedule/meta', {
      method: 'POST',
      body: JSON.stringify({
        decoration: {
          month: form.elements.month.value,
          title: form.elements.title.value,
          theme: form.elements.theme.value,
          imageId,
        },
        publish: true,
      }),
    });
    $('#decoration-dialog').close();
    notifyStudioMutated();
    await loadAll();
    setStatus('이 달 꾸미기를 저장했습니다.');
  } catch (err) {
    $('#decoration-error').textContent = err.message;
  }
});

$('#remove-decoration').addEventListener('click', async () => {
  const form = $('#decoration-form');
  try {
    await studioFetch('studio/schedule/meta', {
      method: 'POST',
      body: JSON.stringify({ decoration: { month: form.elements.month.value, remove: true }, publish: true }),
    });
    $('#decoration-dialog').close();
    notifyStudioMutated();
    await loadAll();
    setStatus('월간 꾸미기 배너를 제거했습니다.');
  } catch (err) {
    $('#decoration-error').textContent = err.message;
  }
});

$('#edit-date-links').addEventListener('click', () => {
  const form = $('#date-links-form');
  const d = kstToday();
  form.elements.date.value = d;
  const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || {};
  form.elements.links.value = linksToText(sched.linksByDate?.[d] || []);
  $('#date-links-error').textContent = '';
  $('#date-links-dialog').showModal();
});

$('#date-links-form').elements.date.addEventListener('change', (e) => {
  const sched = overview?.scheduleState?.published || overview?.scheduleState?.draft || {};
  $('#date-links-form').elements.links.value = linksToText(sched.linksByDate?.[e.target.value] || []);
});

$('#date-links-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    const dt = form.elements.date.value;
    const links = linksFromText(form.elements.links.value);
    await studioFetch('studio/schedule/meta', {
      method: 'POST',
      body: JSON.stringify({ linksByDate: { [dt]: links }, publish: true }),
    });
    $('#date-links-dialog').close();
    notifyStudioMutated();
    await loadAll();
    setStatus(`${dt} 날짜별 링크를 저장했습니다.`);
  } catch (err) {
    $('#date-links-error').textContent = err.message;
  }
});

$('#record-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const ts = (v) => (v.length === 16 ? v + ':00' : v) + '+09:00';
  try {
    const changes = [...$('#change-rows').children].map((rowEl) => ({
      at: ts(rowEl._inputs.atIn.value),
      title: rowEl._inputs.titleIn.value.trim(),
      category: rowEl._inputs.catIn.value.trim(),
      visual: { content: rowEl._inputs.conSel.value },
    }));
    await studioFetch('studio/record/upsert', {
      method: 'POST',
      body: JSON.stringify({
        ...(editingRecord ? { existingSource: editingRecord.source, existingId: editingRecord.id, source: editingRecord.source } : { source: 'manual' }),
        startAt: ts(form.elements.startAt.value),
        endAt: ts(form.elements.endAt.value),
        title: form.elements.title.value,
        displayName: form.elements.displayName.value,
        category: form.elements.category.value,
        changes,
        managerLocked: form.elements.managerLocked.checked,
        withdrawn: form.elements.withdrawn.checked,
      }),
    });
    $('#record-dialog').close();
    notifyStudioMutated();
    await loadAll();
    setStatus('방송기록을 저장했습니다.');
  } catch (err) {
    $('#record-error').textContent = err.message;
  }
});

$('#delete-record').addEventListener('click', async () => {
  if (!editingRecord) return;
  try {
    const isManual = ['manual', 'csv'].includes(editingRecord.source);
    await studioFetch('studio/record/delete', {
      method: 'POST',
      body: JSON.stringify({ source: editingRecord.source, recordId: editingRecord.id, hardDelete: isManual }),
    });
    $('#record-dialog').close();
    notifyStudioMutated();
    await loadAll();
    setStatus(isManual ? '수동 방송기록을 삭제했습니다.' : '방송기록을 공개 화면에서 숨겼습니다.');
  } catch (err) {
    $('#record-error').textContent = err.message;
  }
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
$('#plan-today').addEventListener('click', () => { $('#plan-month').value = kstToday().slice(0, 7); renderPlans(); });
$('#plan-month').addEventListener('change', renderPlans);
$('#record-prev').addEventListener('click', () => shiftMonthInput($('#record-month'), -1));
$('#record-next').addEventListener('click', () => shiftMonthInput($('#record-month'), 1));
$('#record-month').addEventListener('change', renderRecordsTab);
$('#record-search').addEventListener('input', renderRecordsTab);

async function loadAll() {
  const sess = await studioFetch('studio/session');
  csrfToken = sess.csrfToken || '';
  publicBaseUrl = sess.publicBaseUrl || '';
  if (sess.streamerName) {
    $('#studio-heading-title').textContent = `${sess.streamerName} · 편집 화면`;
  }
  overview = await studioFetch('studio/overview');
  renderPlans();
  renderRecordsTab();
  await curationUi.refreshOverview(false);
  setStatus(`내 컴퓨터 전용 편집 화면 준비 완료 · 방송 ${overview.counts?.totalBroadcasts || 0}건 · 예정 ${overview.scheduleState?.published?.events?.length || 0}건`);
}

loadAll()
  .then(() => {
    const qs = new URLSearchParams(location.search);
    const qTab = qs.get('tab') || '';
    const qDate = qs.get('date') || '';
    const qBroadcast = qs.get('broadcast') || '';
    if (qTab) {
      activeTab(qTab);
      if (qTab === 'records' && $('#records-drawer')) $('#records-drawer').open = true;
    }
    if (qBroadcast) {
      activeTab('curation');
      curationUi.selectBroadcast(qBroadcast);
    } else if (qDate && /^20\d{2}-\d{2}-\d{2}$/.test(qDate) && (!qTab || qTab === 'plans')) {
      $('#plan-month').value = qDate.slice(0, 7);
      renderPlans();
      openEventDialog(qDate);
    }
  })
  .catch((err) => setStatus(err?.message || '편집 화면을 불러오지 못했습니다.', true));
