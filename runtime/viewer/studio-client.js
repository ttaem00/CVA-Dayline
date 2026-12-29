export { attachLightDismiss } from './dialog-utils.js';

const messages = {
  INVALID_IMAGE_TYPE_SIZE: 'JPG, PNG, WebP 이미지를 4MB 이하로 선택해 주세요.',
  IMAGE_UPLOAD_413: 'JPG, PNG, WebP 이미지를 4MB 이하로 선택해 주세요.',
  BODY_TOO_LARGE: '입력한 내용이 너무 깁니다. 조금 줄여서 다시 저장해 주세요.',
  LOCAL_CHROMIUM_OR_EDGE_NOT_FOUND: '이 컴퓨터에서 크롬 또는 엣지 브라우저를 찾지 못했습니다.',
  CAFE_LOGIN_BROWSER_START_TIMEOUT: '네이버 로그인 전용 브라우저 창을 여는 데 시간이 초과되었습니다.',
  NO_OPEN_CAFE_TAB_IN_CDP: '전용 브라우저에서 네이버 카페 화면을 연 뒤 다시 시도해 주세요.',
  MEMBER_ONLY_REQUIRES_LOCAL_BROWSER_PROFILE: '멤버 전용 글입니다. 먼저 [네이버 로그인 창 열기]로 로그인한 뒤 다시 가져와 주세요.',
  CAFE_URL_REQUIRED: '가져올 네이버 카페 글 주소를 입력해 주세요.',
  INVALID_NAVER_CAFE_URL: '올바른 네이버 카페 주소를 입력해 주세요.',
  INVALID_NAVER_URL: '올바른 네이버 카페 주소를 입력해 주세요.',
  CAFE_SOURCE_CHANGED: '원문이나 검토 목록이 바뀌었습니다. 공지를 다시 확인해 주세요.',
  CAFE_PLAN_CONFLICT: '기존 일정이 바뀌었거나 여러 건입니다. 일정 탭에서 직접 수정해 주세요.',
  CAFE_DRAFT_CONFLICT: '이날 공개하지 않은 변경이 있습니다. 일정 탭에서 먼저 확인해 주세요.',
  CAFE_CANDIDATES_REQUIRED: '반영할 일정 후보를 선택해 주세요.',
  CAFE_CANDIDATES_FILE_NOT_FOUND: '가져온 일정 후보를 찾지 못했습니다. 공지를 다시 가져와 주세요.',
  MATCH_TARGET_BROADCAST_NOT_FOUND: '연결할 방송기록을 찾지 못했습니다.',
  INVALID_LINK: '지원하는 YouTube, 치지직 다시보기 또는 네이버 카페 주소를 입력해 주세요.',
  LINK_UPLOAD_DATE_MISMATCH: '이날 업로드 영상은 게시일과 같은 날짜에만 연결할 수 있습니다. 방송 편집본을 선택해 보세요.',
  INVALID_EVENT_TITLE: '일정 제목을 입력해 주세요.',
  INVALID_EVENT_TIME: '시간을 다시 확인해 주세요.',
  INVALID_BROADCAST_TIME: '방송의 시작·종료 시간을 다시 확인해 주세요.',
};

export function toKoreanStudioError(code, fallback = '요청을 처리하지 못했습니다.') {
  const key = String(code?.message || code || '').trim();
  if (!key) return fallback;
  if (Object.hasOwn(messages, key)) return messages[key];
  if (['STUDIO_LOOPBACK_ONLY', 'FORBIDDEN_ORIGIN', 'FORBIDDEN_FETCH_SITE', 'INVALID_CSRF_TOKEN'].includes(key)) {
    return '내 컴퓨터 전용 편집 화면의 연결을 확인하지 못했습니다. 새로고침한 뒤 다시 시도해 주세요.';
  }
  if (key.startsWith('CDP_')) return '전용 브라우저 연결을 확인한 뒤 다시 시도해 주세요.';
  if (key.startsWith('DUPLICATE_EVENT_ON_DATE')) return '같은 날짜에 같은 제목의 일정이 이미 있습니다.';
  return /[가-힣]/.test(key) ? key : fallback;
}

export function createStudioClient({ base = '/api/studio/' } = {}) {
  let sessionRequest = null;

  async function request(path, options = {}) {
    const headers = new Headers(options.headers);
    if (typeof options.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const writes = Boolean(options.method && options.method.toUpperCase() !== 'GET');
    if (writes) headers.set('X-Dayline-Studio-Token', (await session()).csrfToken);
    let response;
    try {
      response = await fetch(base + path, { cache: 'no-store', ...options, headers });
    } catch {
      throw new Error('편집 화면 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
    const payload = await response.json().catch(() => null);
    if (response.status === 403 && payload?.error === 'INVALID_CSRF_TOKEN') sessionRequest = null;
    if (!response.ok || !payload || payload.ok === false) {
      const code = path === 'images' && response.status === 413 ? 'IMAGE_UPLOAD_413' : payload?.error;
      throw new Error(toKoreanStudioError(code, '서버에서 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.'));
    }
    return payload;
  }

  function session() {
    sessionRequest ??= request('session').then((payload) => {
      if (payload.mode !== 'local-loopback' || typeof payload.csrfToken !== 'string' || !payload.csrfToken) {
        throw new Error('로컬 편집 세션을 확인하지 못했습니다.');
      }
      return payload;
    }).catch((error) => {
      sessionRequest = null;
      throw error;
    });
    return sessionRequest;
  }

  return {
    request,
    session,
    mutate(path, data) {
      return request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
    },
  };
}
