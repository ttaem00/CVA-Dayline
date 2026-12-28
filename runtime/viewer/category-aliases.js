// Shared canonical category & alias mapping across Archive API, Search UI, Period Viewer, and Timeline.
import { compileRegexList, DEFAULT_CHANNEL_PACK, normalizeChannelPack } from './channel-pack/index.js';

export const CATEGORY_ALIAS_GROUPS = [
  ['리그 오브 레전드', ['리그 오브 레전드', '롤', 'LoL', 'League of Legends', 'League_of_Legends', '케스파컵', 'KeSPA Cup']],
  ['데드 바이 데이라이트', ['데드 바이 데이라이트', '데바데', 'DbD', 'Dead by Daylight', 'Dead_by_Daylight']],
  ['명조:워더링 웨이브', ['명조:워더링 웨이브', '명조', 'Wuthering Waves', 'Wuthering_Waves']],
  ['메이플스토리', ['메이플스토리', '메이플', 'MapleStory']],
  ['구스 구스 덕', ['구스 구스 덕', '구스구스덕', 'Goose Goose Duck', 'Goose_Goose_Duck']],
  ['마인크래프트', ['마인크래프트', '마크', 'Minecraft']],
  ['오버워치', ['오버워치', '옵치', 'Overwatch']],
  ['스타크래프트2', ['스타크래프트2', '스타크래프트 2', '스타크래프트 II', '스타크래프트 II : 자유의 날개', '스타2', 'StarCraft II', 'StarCraft 2']],
  ['스타크래프트 : 리마스터', ['스타크래프트 : 리마스터', '스타크래프트', '스타', 'StarCraft']],
  ['원스휴먼', ['원스휴먼', '원스 휴먼', 'Once Human', 'Once_Human']],
  ['완더버그', ['완더버그', 'Wanderburg']],
  ['talk', ['talk', '소통', '토크', '저스트채팅', 'Just Chatting', 'Just_Chatting']],
  ['2026 아시안게임', ['2026 아시안게임', '아시안게임']],
  ['동계 올림픽', ['동계 올림픽', '동계올림픽', '밀라노 올림픽', '코르티나 올림픽', '2026 밀라노 코르티나 동계 올림픽']],
  ['한게임 섯다&맞고', ['한게임 섯다&맞고', '섯다']],
  ['봄바나나!', ['봄바나나!', '봄바나나', 'BOMBANANA!']],
  ['덤 웨이즈 투 빌드', ['덤 웨이즈 투 빌드', 'Dumb Ways to Build']],
  ['빌스 머스트 비 페이드', ['빌스 머스트 비 페이드', 'Bills Must Be Paid']],
  ['디피컬트', ['디피컬트', 'Difficult']],
  ['요트 다이스', ['요트 다이스', 'Yacht Dice', '야추']],
  ['애니모', ['애니모', 'Aniimo']],
  ['테트리오', ['테트리오', 'TETR.IO', 'tetrio', '테트리스']],
  ['아기와 나', ['아기와 나', 'Baby & Me']],
  ['더 캐빈 게임', ['더 캐빈 게임', 'the cabin game', '캐빈 게임']],
  ['하이드 앤 무!', ['하이드 앤 무!', '하이드 앤 무', 'Hide and Moo!', 'Hide and Moo', '동물 울음소리 따라하는']],
  ['볼트 프로토콜', ['볼트 프로토콜', 'V.A.U.L.T. PROTOCOL', 'VAULT PROTOCOL']],
  ['갓필드', ['갓필드', 'GodField']],
  ['크랙', ['크랙', 'CRACK']],
  ['메챠 카멜레온', ['메챠 카멜레온', '메챠카멜레온', 'MECCHA CHAMELEON', 'Meccha Chameleon']],
  ['전략적 팀 전투', ['전략적 팀 전투', '롤체', 'TFT', 'Teamfight Tactics']],
  ['더브 나이트 라이브', ['더브 나이트 라이브', '더빙 게임', '더빙하는 게임', 'Dub Night Live']],
  ['언레일드 2: 백 온 트랙', ['언레일드 2: 백 온 트랙', '언레일드 2', '언레일드2', 'Unrailed 2']],
  ['2026 FIFA 북중미 월드컵', ['2026 FIFA 북중미 월드컵', '북중미 월드컵', 'FIFA 월드컵']],
  ['슬레이 더 스파이어 2', ['슬레이 더 스파이어 2', '슬레이 더 스파이어2', '슬더스2', '슬더스', 'Slay the Spire 2']],
  ['FC온라인', ['FC온라인', 'FC 온라인']],
  ['두근두근타운', ['두근두근타운', '두두타', 'Heartopia']],
  ['배틀그라운드', ['배틀그라운드', '배그', 'PUBG']],
  ['도깨비의 세계', ['도깨비의 세계', '도깨비의세계']],
  ['마리오 카트 월드', ['마리오 카트 월드', '마리오 카트']],
  ['아이온2', ['아이온2', '아이온 2', 'AION 2']],
  ['마비노기 모바일', ['마비노기 모바일']],
  ['캡처드 2', ['캡처드 2', 'Captured 2']],
  ['팀파이트 매니저 2', ['팀파이트 매니저 2', 'Teamfight Manager 2']],
  ['빅 워크', ['빅 워크', '빅워크', 'Big Walk']],
  ['증강 윷놀이', ['증강 윷놀이']],
  ['VR챗', ['VR챗', 'VRChat', 'VR방탈출', 'VR 방탈출']],
  ['축구', ['축구']],
  ['카운터 스트라이크 온라인', ['카운터 스트라이크 온라인', '카스온라인', '카스 온라인']],
  ['음악/노래', ['음악/노래', '싱크룸', 'SYNCROOM']],
  ['이환', ['이환', 'NTE', 'Neverness to Everness']]
];

export function normalizeCategoryKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase('ko-KR')
    .replace(/[_:·\-!\s]+/g, '');
}

const SHORT_ALIAS_SUFFIX_EXCLUDES = {
  롤: '(?!링|러|케이|모델|플레|체)',
  스타: '(?!2|일|트|터|토치|벅스|디움|워즈|포스|레일|듀|필드|라이|더스|그램)'
};
const SHORT_ALIAS_JOSA_RE = '(?:은|는|이|가|을|를|의|도|만|랑|과|와|로|으로|에|에서|야|요|이나|나|부터|까지|처럼|보다|마다)';
const SHORT_ALIAS_ALLOWED_COMPOUNDS = {
  롤: '(?:내전|솔랭|듀오|자랭|칼바람|입중계|같이보기|관전|대회|스크림|스파링|전)',
  스타: '(?:1|원|유즈맵|생컨|내전|합방|밀리|빨무|투혼|헌터)',
  마크: '(?:서버|합방|하드코어|야생)',
  옵치: '(?:2|내전|합방|경쟁전|빠대)'
};
const SHORT_ALIAS_REGEX_CACHE = new Map();

export const IS_SHORT_ASCII_ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,5}$/i;
const ASCII_WORD_ALIAS_REGEX_CACHE = new Map();

export function buildAsciiWordAliasRegex(alias) {
  const clean = String(alias || '').trim().toLocaleLowerCase('ko-KR');
  let cached = ASCII_WORD_ALIAS_REGEX_CACHE.get(clean);
  if (cached) return cached;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  cached = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i');
  ASCII_WORD_ALIAS_REGEX_CACHE.set(clean, cached);
  return cached;
}

export function buildShortAliasRegex(alias) {
  const clean = String(alias || '').trim().toLocaleLowerCase('ko-KR');
  let cached = SHORT_ALIAS_REGEX_CACHE.get(clean);
  if (cached) return cached;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const negTail = SHORT_ALIAS_SUFFIX_EXCLUDES[clean] || '';
  const tailAllowed = [SHORT_ALIAS_JOSA_RE, SHORT_ALIAS_ALLOWED_COMPOUNDS[clean] || ''].filter(Boolean).join('|');
  const suffix = `(?:(?:${tailAllowed})(?=[^가-힣a-z0-9]|$)|[^가-힣a-z0-9]|$)`;
  cached = new RegExp(`(?:^|[^가-힣a-z0-9])${escaped}${negTail}${suffix}`, 'i');
  SHORT_ALIAS_REGEX_CACHE.set(clean, cached);
  return cached;
}

export const SC2_STRIP_RE = /스타\s*캠페인\s*1\s*같이\s*보기\s*후\s*2|스타\s*1\s*같이\s*보기\s*후\s*2|스타크래프트\s*(?:2|II(?:\s*[:：]\s*자유의\s*날개)?)|starcraft\s*(?:2|II)|스타\s*2|자유의\s*날개/gi;
export const FUTURE_WAIT_CLAUSE_RE = /(?:롤|스타\s*2?|스타크래프트(?:\s*2)?|마크|마인크래프트|옵치|오버워치|메이플(?:스토리)?|명조|데바데|구스\s*구스\s*덕|구구덕|디피컬트|배그|축구|월즈)\s*(?:전까지|기다리면서|기다리며|대기하면서)/gi;
export const LOL_WAIT_STRIP_RE = FUTURE_WAIT_CLAUSE_RE;
const DEFERRED_WAIT_TAIL_RE = /^\s*(?:(?:(?:경기|방송|시작)\s*)?(?:전까지|전에|기다리면서|기다리며|대기하면서|대기방)|(?:경기|방송|시작)\s*전(?=\s))(?=[^가-힣a-z0-9]|$)/i;

export function isAliasOnlyInDeferredWaitContext(rawText, aliases = []) {
  const raw = String(rawText || '').trim();
  if (!raw || !Array.isArray(aliases) || !aliases.length) return false;
  const cleaned = [...new Set(aliases.map(a => String(a || '').trim()).filter(a => a.length >= 1))]
    .sort((a, b) => b.length - a.length);
  if (!cleaned.length) return false;
  let totalMatches = 0;
  let waitMatches = 0;
  for (const alias of cleaned) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const shortExcl = SHORT_ALIAS_SUFFIX_EXCLUDES[alias.toLocaleLowerCase('ko-KR')] || '';
    const leftBound = alias.length <= 2 ? '(?:^|[^가-힣a-z0-9])' : '';
    const re = new RegExp(`${leftBound}(${escaped})${shortExcl}`, 'gi');
    let m;
    while ((m = re.exec(raw)) !== null) {
      const start = m.index + (m[0].length - m[1].length);
      const after = raw.slice(start + m[1].length);
      // Skip matches embedded inside a longer Korean/Latin word unless followed by a known wait/josa tail
      if (after && /^[가-힣a-z0-9]/i.test(after) && !DEFERRED_WAIT_TAIL_RE.test(after)) continue;
      totalMatches += 1;
      if (DEFERRED_WAIT_TAIL_RE.test(after)) waitMatches += 1;
    }
  }
  return totalMatches > 0 && waitMatches === totalMatches;
}

const SCHEDULE_TIMED_SLOT_RE = /\d{1,2}\s*시(?:\s*\d{1,2}\s*분)?\s+[가-힣a-z0-9]/gi;
export function isScheduleAnnouncementOnlyText(text, durationSec = null) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (durationSec !== null && durationSec !== undefined && Number(durationSec) > 2700) return false;
  const hasScheduleWord = /오늘\s*(?:의|으\s*ㅣ)?\s*일\s*정|방송\s*일정/.test(raw);
  const slotMatches = raw.match(SCHEDULE_TIMED_SLOT_RE) || [];
  return hasScheduleWord && (slotMatches.length >= 2 || raw.length <= 45);
}

const KAOMOJI_SUFFIX_STRIP_RE = /\s*٩?\([^)]*\)۶\s*$/g;

export function parseCompilationCalendarWindow(title, publishedOn) {
  const raw = String(title || '');
  const isCompilation = /하이라이트|핫클립|\d주차/.test(raw);
  if (!isCompilation || !publishedOn || !/^\d{4}-\d{2}-\d{2}$/.test(String(publishedOn))) {
    return { isCompilation, startDate: null, endDate: null };
  }
  const pubYear = Number(publishedOn.slice(0, 4));
  const pubMonth = Number(publishedOn.slice(5, 7));
  const DAY = 86_400_000;
  const inferYear = mo => (mo > pubMonth ? pubYear - 1 : pubYear);
  const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

  const mCross = raw.match(/(\d{1,2})월\s*(\d)주차\s*[~-]\s*(\d{1,2})월\s*(\d)주차/);
  if (mCross) {
    const [, mo1, w1, mo2, w2] = mCross.map(Number);
    if (mo1 >= 1 && mo1 <= 12 && mo2 >= 1 && mo2 <= 12) {
      const yr1 = inferYear(mo1);
      const yr2 = inferYear(mo2);
      const lastDay1 = new Date(Date.UTC(yr1, mo1, 0)).getUTCDate();
      const lastDay2 = new Date(Date.UTC(yr2, mo2, 0)).getUTCDate();
      const startDay1 = w1 <= 1 ? 1 : Math.min(lastDay1, Math.max(1, (w1 - 1) * 7 - 1));
      const endDay2 = w2 >= 5 ? lastDay2 : Math.min(lastDay2, w2 * 7 + 1);
      return {
        isCompilation: true,
        startDate: isoDay(Date.UTC(yr1, mo1 - 1, startDay1)),
        endDate: isoDay(Date.UTC(yr2, mo2 - 1, endDay2))
      };
    }
  }
  const mWk = raw.match(/(\d{1,2})월\s*(\d)(?:\s*[~-]\s*(\d))?주차/);
  if (mWk) {
    const mo = Number(mWk[1]);
    const w1 = Number(mWk[2]);
    const w2 = Number(mWk[3] || mWk[2]);
    if (mo >= 1 && mo <= 12) {
      const yr = inferYear(mo);
      const lastDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
      const startDay = w1 <= 1 ? 1 : Math.min(lastDay, Math.max(1, (w1 - 1) * 7 - 1));
      const endDay = w2 >= 5 ? lastDay : Math.min(lastDay, w2 * 7 + 1);
      return {
        isCompilation: true,
        startDate: isoDay(Date.UTC(yr, mo - 1, startDay)),
        endDate: isoDay(Date.UTC(yr, mo - 1, endDay))
      };
    }
  }
  const mMo = raw.match(/(\d{1,2})월\s*(?:하이라이트|핫클립|월간)/);
  if (mMo) {
    const mo = Number(mMo[1]);
    if (mo >= 1 && mo <= 12) {
      const yr = inferYear(mo);
      const startMs = Date.UTC(yr, mo - 1, 1);
      const endMs = Date.UTC(mo === 12 ? yr + 1 : yr, mo === 12 ? 0 : mo, 1) - DAY;
      return { isCompilation: true, startDate: isoDay(startMs), endDate: isoDay(endMs) };
    }
  }
  return { isCompilation: true, startDate: null, endDate: null };
}

export function createCategoryAliasEngine(rawPack = DEFAULT_CHANNEL_PACK) {
  const pack = normalizeChannelPack(rawPack);
  const displayLabels = new Map(Object.entries(pack.taxonomy.displayLabels || { talk: '소통' }));
  const aliasLookup = new Map();
  const canonicalGroupTerms = new Map();

  for (const [canonical, aliases] of CATEGORY_ALIAS_GROUPS) {
    const normCanonical = normalizeCategoryKey(canonical);
    canonicalGroupTerms.set(canonical, [...aliases]);
    aliasLookup.set(normCanonical, canonical);
    for (const alias of aliases) {
      aliasLookup.set(normalizeCategoryKey(alias), canonical);
    }
  }
  for (const entry of (Array.isArray(pack.taxonomy.categoryAliasAdditions) ? pack.taxonomy.categoryAliasAdditions : [])) {
    const [canonical, extraAliases] = Array.isArray(entry) ? entry : [];
    if (!canonical || !Array.isArray(extraAliases)) continue;
    const prev = canonicalGroupTerms.get(canonical) || [canonical];
    canonicalGroupTerms.set(canonical, [...new Set([...prev, ...extraAliases])]);
    aliasLookup.set(normalizeCategoryKey(canonical), canonical);
    for (const alias of extraAliases) {
      aliasLookup.set(normalizeCategoryKey(alias), canonical);
    }
  }

  // Alias lists are fixed for this channel pack. Prepare them once for every title and chapter.
  const categoryMatchers = [];
  for (const [canonical, aliases] of canonicalGroupTerms) {
    if (canonical === 'talk') continue;
    const terms = [];
    for (const alias of aliases) {
      const text = String(alias || '').trim();
      if (!text) continue;
      if (IS_SHORT_ASCII_ALIAS_RE.test(text)) terms.push(buildAsciiWordAliasRegex(text));
      else if (text.length <= 2) terms.push(buildShortAliasRegex(text));
      else {
        const key = normalizeCategoryKey(text);
        if (key.length >= 2) terms.push(key);
      }
    }
    categoryMatchers.push([canonical, terms]);
  }

  const compileSafeRe = (p, flags = '') => {
    if (!p || typeof p !== 'string') return null;
    try { return new RegExp(p, flags); } catch { return null; }
  };
  const channelPrefixRegexes = compileRegexList(pack.streamer.channelPrefixPatterns || []);
  const sharedEventHeaderRegexes = compileRegexList(pack.taxonomy.sharedEventHeaderPatterns || []);
  const customTextCategoryRules = (Array.isArray(pack.taxonomy.customTextCategoryRules) ? pack.taxonomy.customTextCategoryRules : [])
    .map(r => ({ category: r?.category || '', re: compileSafeRe(r?.pattern, r?.flags || '') }))
    .filter(r => r.category && r.re);
  const extraTalkFallbackRe = compileSafeRe(pack.taxonomy.extraTalkFallbackPattern, 'i');
  const activeEventMatchers = (Array.isArray(pack.taxonomy.clauseEventMatchers) ? pack.taxonomy.clauseEventMatchers : [])
    .map(pair => Array.isArray(pair) ? [compileSafeRe(pair[0]), pair[1]] : null)
    .filter(pair => pair && pair[0] && pair[1]);
  const clauseCategoryRules = (Array.isArray(pack.taxonomy.clauseCategoryRules) ? pack.taxonomy.clauseCategoryRules : [])
    .map(r => ({ ...r, re: compileSafeRe(r?.pattern) }))
    .filter(r => r.re);
  const storyRules = pack.taxonomy.storyActivityRules && typeof pack.taxonomy.storyActivityRules === 'object'
    ? pack.taxonomy.storyActivityRules : {};
  const primaryStoryEntry = Object.entries(storyRules).find(([, r]) => r?.isPrimaryStory) || null;
  const primaryStoryId = primaryStoryEntry?.[0] || '';
  const primaryStoryCategory = primaryStoryEntry?.[1]?.category || '';

  function canonicalCategory(input) {
    const raw = String(input || '').trim();
    if (!raw) return '';
    return aliasLookup.get(normalizeCategoryKey(raw)) || raw;
  }

  function categoryDisplayLabel(category) {
    const canonical = canonicalCategory(category);
    return displayLabels.get(canonical) || canonical;
  }

  function expandCategoryAliases(input) {
    const canonical = canonicalCategory(input);
    if (!canonical) return [];
    const aliases = canonicalGroupTerms.get(canonical) || [canonical];
    return [...new Set([canonical, ...aliases])];
  }

  function matchesCategoryFilter(filterInput, candidateValues) {
    const target = canonicalCategory(filterInput);
    if (!target) return true;
    const targetNorm = normalizeCategoryKey(target);
    const candidates = Array.isArray(candidateValues) ? candidateValues : [candidateValues];
    return candidates.some(value => {
      const raw = String(value || '').trim();
      if (!raw) return false;
      return normalizeCategoryKey(canonicalCategory(raw)) === targetNorm;
    });
  }

  function cleanSegmentClauseText(text) {
    let out = String(text || '');
    for (const re of channelPrefixRegexes) {
      out = out.replace(re, '');
    }
    if (pack.streamer.name) {
      const escapedName = pack.streamer.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`^【\\s*${escapedName}(?:\\s*[\\/／|·]\\s*[^】]+)?\\s*】\\s*[-–—]?\\s*`), '');
    }
    return out.replace(KAOMOJI_SUFFIX_STRIP_RE, '').trim();
  }

  function splitTopLevelClauses(text) {
    const clean = cleanSegmentClauseText(text);
    if (!clean) return [];
    const clauses = [];
    let buf = '';
    let depthParen = 0;
    let depthBracket = 0;
    let depthCorner = 0;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === '(') depthParen += 1;
      else if (ch === ')' && depthParen > 0) depthParen -= 1;
      else if (ch === '[' || ch === '【') depthBracket += 1;
      else if ((ch === ']' || ch === '】') && depthBracket > 0) depthBracket -= 1;
      else if (ch === '「' || ch === '『') depthCorner += 1;
      else if ((ch === '」' || ch === '』') && depthCorner > 0) depthCorner -= 1;

      const atTop = depthParen === 0 && depthBracket === 0 && depthCorner === 0;
      if (atTop) {
        const rest = clean.slice(i);
        const sepMatch = /^(?:\s*\+\s*|\s+\/\s+|\s+·\s+)/.exec(rest);
        if (sepMatch) {
          const piece = buf.trim();
          if (piece) clauses.push(piece);
          buf = '';
          i += sepMatch[0].length - 1;
          continue;
        }
      }
      buf += ch;
    }
    const tail = buf.trim();
    if (tail) clauses.push(tail);
    if (clauses.length >= 2 && sharedEventHeaderRegexes.some(re => re.test(clauses[0]))) {
      const header = clauses.shift();
      clauses[0] = `${header} · ${clauses[0]}`;
    }
    return clauses.filter(Boolean);
  }

  function detectTextCategories(text, options = {}) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    if (isScheduleAnnouncementOnlyText(raw, options.durationSeconds ?? null)) return [];
    const rawWithoutSc2 = raw.replace(SC2_STRIP_RE, ' ');
    const normWithoutSc2 = normalizeCategoryKey(rawWithoutSc2);
    const lowerWithoutSc2 = rawWithoutSc2.toLocaleLowerCase('ko-KR');
    const rawWithoutFutureWait = raw.replace(FUTURE_WAIT_CLAUSE_RE, ' ');
    const normWithoutFutureWait = normalizeCategoryKey(rawWithoutFutureWait);
    const lowerWithoutFutureWait = rawWithoutFutureWait.toLocaleLowerCase('ko-KR');
    const rawForSoccer = rawWithoutFutureWait.replace(/축구\s*(?:움짤|이상형|월드컵)|#?msi\s*20\d{2}/gi, ' ');
    const normForSoccer = normalizeCategoryKey(rawForSoccer);
    const lowerForSoccer = rawForSoccer.toLocaleLowerCase('ko-KR');
    const found = [];
    for (const [canonical, terms] of categoryMatchers) {
      const isSoccer = canonical === '축구';
      const isSc1 = canonical === '스타크래프트 : 리마스터';
      const targetRaw = isSc1 ? rawWithoutSc2 : (isSoccer ? rawForSoccer : rawWithoutFutureWait);
      const targetNorm = isSc1 ? normWithoutSc2 : (isSoccer ? normForSoccer : normWithoutFutureWait);
      const targetLower = isSc1 ? lowerWithoutSc2 : (isSoccer ? lowerForSoccer : lowerWithoutFutureWait);
      if (!targetRaw.trim()) continue;
      const hit = terms.some(term =>
        typeof term === 'string' ? targetNorm.includes(term) : term.test(targetLower)
      );
      if (hit && !isAliasOnlyInDeferredWaitContext(targetRaw, expandCategoryAliases(canonical))) {
        found.push(canonical);
      }
    }
    if (/인생\s*게임/.test(rawWithoutFutureWait) && !found.includes('더 게임 오브 라이프 포 닌텐도 스위치')) {
      found.push('더 게임 오브 라이프 포 닌텐도 스위치');
    }
    if (/(?:메푸리|메이푸르|레테\s*공주|레테\s*구려|샤타포스|익스우|메이플\s*(?:챌린저스|부띠끄|쇼핑|해방))/.test(rawWithoutFutureWait) && !found.includes('메이플스토리')) {
      found.push('메이플스토리');
    }
    if (/자유의\s*날개|스타\s*2|스타\s*캠페인\s*1\s*같이\s*보기\s*후\s*2/.test(rawWithoutFutureWait) && !found.includes('스타크래프트2')) {
      found.push('스타크래프트2');
    }
    for (const rule of customTextCategoryRules) {
      if (rule.re.test(rawWithoutFutureWait) && !found.includes(rule.category)) {
        found.push(rule.category);
      }
    }
    if (/(?:#lckwatchparty|\blck\s*(?:승자조|패자조|결승|플레이오프|컵|응원방)|대놓고\s*t1\s*(?:응원방|편파방)|케스파\s*컵|kespa\s*cup|#?msi\s*20\d{2}|\b(?:t1|gen|hle|dk|kt|blg|g2)\s*vs\s*(?:t1|gen|hle|dk|kt|blg|g2|lyon|fur|tsw)\b|\b(?:lyon|fur|tsw)\s*vs\s*(?:t1|gen|hle|dk|kt|blg|g2|lyon|fur|tsw)\b|(?:월즈|롤드컵)\s*(?:입중계|같이\s*보기|응원방|4강|결승))/i.test(raw) && !found.includes('리그 오브 레전드')) {
      found.push('리그 오브 레전드');
    }
    if (!found.length && (/(?:\b토크\b|저스트\s*채팅|썰|콘서트|연말\s*모임|뮤지컬|월드컵\s*탄생|이상형\s*월드컵|오늘의\s*아침밥|라볶이|위키\s*보기)/i.test(raw) || Boolean(extraTalkFallbackRe?.test(raw)))) {
      found.push('talk');
    }
    return [...new Set(found)];
  }

  function filterEffectiveBroadcastChanges(changes, { startMs = NaN, endMs = NaN, corroboratingTexts = [], prevBroadcast = null } = {}) {
    const valid = (Array.isArray(changes) ? changes : [])
      .filter(c => c && c.at && Number.isFinite(Date.parse(c.at)))
      .map(c => ({
        at: String(c.at),
        atMs: Date.parse(c.at),
        title: String(c.title || ''),
        category: canonicalCategory(c.category || '') || String(c.category || ''),
        content: String(c.content || '')
      }))
      .sort((a, b) => a.atMs - b.atMs);
    if (!valid.length) return { effective: [], ignoredLeftover: null };
    for (let i = 0; i < valid.length; i++) {
      const cur = valid[i];
      cur.startOffsetSec = Number.isFinite(startMs) ? Math.max(0, Math.round((cur.atMs - startMs) / 1000)) : 0;
      const nextMs = i + 1 < valid.length ? valid[i + 1].atMs : endMs;
      cur.durationSec = Number.isFinite(nextMs) && nextMs > cur.atMs ? Math.round((nextMs - cur.atMs) / 1000) : null;
    }

    let ignoredLeftover = null;
    const first = valid[0];
    if (valid.length >= 2 && first.startOffsetSec <= 90 && first.durationSec !== null && first.durationSec < 600) {
      const firstNonTalkCats = [canonicalCategory(first.category), ...detectTextCategories(first.title)].filter(c => c && c !== 'talk');
      if (firstNonTalkCats.length > 0) {
        const laterText = valid.slice(1).map(c => `${c.category} ${c.title}`).join(' ');
        const laterCats = new Set([
          ...valid.slice(1).map(c => canonicalCategory(c.category)),
          ...detectTextCategories(laterText)
        ].filter(c => c && c !== 'talk'));
        const externalText = (Array.isArray(corroboratingTexts) ? corroboratingTexts : []).filter(Boolean).join(' ');
        const externalCats = new Set(detectTextCategories(externalText).filter(c => c && c !== 'talk'));
        const prevCats = prevBroadcast
          ? new Set([
              canonicalCategory(prevBroadcast.category || ''),
              ...(prevBroadcast.changes || []).map(c => canonicalCategory(c.category || '')),
              ...detectTextCategories(`${prevBroadcast.title || ''} ${prevBroadcast.vodTitle || ''}`)
            ].filter(c => c && c !== 'talk'))
          : new Set();
        const corroborated = firstNonTalkCats.some(c => laterCats.has(c) || externalCats.has(c));
        const matchedPrev = firstNonTalkCats.some(c => prevCats.has(c));
        if (!corroborated || matchedPrev) {
          ignoredLeftover = { ...first, isLeftoverSnapshot: true };
        }
      }
    }

    const effective = (ignoredLeftover ? valid.slice(1) : valid).map(({ atMs: _atMs, ...rest }) => rest);
    return { effective, ignoredLeftover };
  }

  function buildBroadcastContentSegments({
    categories = [],
    eventIds = [],
    title = '',
    rawTitle = '',
    vodTitle = '',
    curationTitle = '',
    youtubeReplays = [],
    contentChanges = [],
    wutheringEpisode = null,
    closingVodTitleBledToNext = false
  } = {}) {
    const segments = [];
    const seenKeys = new Set();
    const safeChanges = (Array.isArray(contentChanges) ? contentChanges : []).filter(c => c && !c.isLeftoverSnapshot);

    const changeByCat = new Map();
    for (const ch of safeChanges) {
      const canon = canonicalCategory(ch.category || '');
      const textCats = detectTextCategories(ch.title || '').filter(c => c !== 'talk');
      const cats = [...new Set([canon, ...textCats].filter(Boolean))];
      for (const c of cats) {
        if (c === 'talk') continue;
        if (!changeByCat.has(c)) {
          changeByCat.set(c, {
            category: c,
            title: cleanSegmentClauseText(ch.title || ''),
            startOffsetSec: Number.isFinite(ch.startOffsetSec) ? ch.startOffsetSec : null,
            durationSec: Number.isFinite(ch.durationSec) ? ch.durationSec : 0
          });
        } else {
          const prev = changeByCat.get(c);
          if (Number.isFinite(ch.durationSec)) prev.durationSec += ch.durationSec;
          const nextTitle = cleanSegmentClauseText(ch.title || '');
          if (!prev.title && nextTitle) prev.title = nextTitle;
        }
      }
    }

    const addOrMergeSegment = ({ category = '', clauseEventIds = [], segTitle = '', startOffsetSec = null, durationSec = null, source = 'clause' }) => {
      const canon = canonicalCategory(category || '') || '';
      const cleanT = cleanSegmentClauseText(segTitle);
      if (!canon && !cleanT) return;
      const nonTalkBroadcastCats = [...new Set(
        (Array.isArray(categories) ? categories : []).map(c => canonicalCategory(c)).filter(c => c && c !== 'talk')
      )];
      let existing = canon ? segments.find(s => s.category === canon) : null;
      if (!existing && !canon && segments.length > 0) {
        const normCleanT = normalizeCategoryKey(cleanT);
        existing = segments.find(s => {
          const st = normalizeCategoryKey(s.title || '');
          return Boolean(st && normCleanT && (st.includes(normCleanT) || normCleanT.includes(st)));
        }) || (nonTalkBroadcastCats.length === 1 ? segments.find(s => s.category === nonTalkBroadcastCats[0]) : null) || null;
      }
      if (existing) {
        if (!existing.title && cleanT) existing.title = cleanT;
        else if (cleanT && existing.source === 'change' && source === 'clause') {
          existing.title = cleanT;
          existing.source = 'clause';
        }
        if (existing.startOffsetSec == null && Number.isFinite(startOffsetSec)) existing.startOffsetSec = startOffsetSec;
        if (!existing.durationSec && Number.isFinite(durationSec)) existing.durationSec = durationSec;
        for (const eid of clauseEventIds) {
          if (eid && !existing.eventIds.includes(eid)) existing.eventIds.push(eid);
        }
        return;
      }
      const dedupeKey = `${canon}|${normalizeCategoryKey(cleanT)}`;
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);
      const chInfo = canon ? changeByCat.get(canon) : null;
      segments.push({
        category: canon,
        eventIds: [...new Set(clauseEventIds.filter(Boolean))],
        title: cleanT || chInfo?.title || '',
        startOffsetSec: Number.isFinite(startOffsetSec) ? startOffsetSec : (chInfo?.startOffsetSec ?? null),
        durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : (chInfo?.durationSec || null),
        source
      });
    };

    const clauseSources = [
      curationTitle,
      ...(Array.isArray(youtubeReplays)
        ? youtubeReplays
            .filter(r => r && r.matchStatus !== 'held' && r.relationScope !== 'same_day_shared' && r.relationScope !== 'combined_day_broadcast')
            .map(r => r.title || '')
        : []),
      !closingVodTitleBledToNext ? vodTitle : '',
      rawTitle,
      title
    ].filter(Boolean);

    for (const srcText of clauseSources) {
      const clauses = splitTopLevelClauses(srcText);
      if (clauses.length < 2 && srcText !== curationTitle && srcText !== vodTitle && srcText !== rawTitle) continue;
      for (const clause of clauses) {
        let cats = detectTextCategories(clause).filter(c => c !== 'talk');
        for (const rule of clauseCategoryRules) {
          if (cats.length) break;
          if (!rule.re.test(clause)) continue;
          if (rule.targetCategory && (!rule.whenCategoryPresent || categories.includes(rule.whenCategoryPresent))) {
            cats = [rule.targetCategory];
          } else if (Array.isArray(rule.pickFirstPresentCategory)) {
            const matchedCat = categories.find(c => rule.pickFirstPresentCategory.includes(c));
            if (matchedCat) cats = [matchedCat];
          }
        }
        const clauseEvs = [];
        for (const [pattern, evId] of activeEventMatchers) {
          if (eventIds.includes(evId) && pattern.test(clause)) clauseEvs.push(evId);
        }

        if (cats.length === 1) {
          addOrMergeSegment({ category: cats[0], clauseEventIds: clauseEvs, segTitle: clause, source: 'clause' });
        } else if (!cats.length && clauseEvs.length) {
          addOrMergeSegment({ category: '', clauseEventIds: clauseEvs, segTitle: clause, source: 'clause' });
        }
      }
    }

    for (const [canon, chInfo] of changeByCat.entries()) {
      addOrMergeSegment({
        category: canon,
        segTitle: chInfo.title,
        startOffsetSec: chInfo.startOffsetSec,
        durationSec: chInfo.durationSec,
        source: 'change'
      });
    }

    if (wutheringEpisode?.title && primaryStoryId && primaryStoryCategory && (categories.includes(primaryStoryCategory) || segments.some(s => s.category === primaryStoryCategory))) {
      const existingStorySeg = segments.find(s => s.category === primaryStoryCategory);
      const cleanStoryTitle = cleanSegmentClauseText(wutheringEpisode.title);
      if (existingStorySeg) {
        existingStorySeg.title = cleanStoryTitle;
        if (!existingStorySeg.eventIds.includes(primaryStoryId)) existingStorySeg.eventIds.push(primaryStoryId);
      } else {
        segments.push({
          category: primaryStoryCategory,
          eventIds: [primaryStoryId],
          title: cleanStoryTitle,
          startOffsetSec: changeByCat.get(primaryStoryCategory)?.startOffsetSec ?? null,
          durationSec: changeByCat.get(primaryStoryCategory)?.durationSec ?? null,
          source: 'story'
        });
      }
    }

    return sortSegmentsChronologically(segments);
  }

  function sortSegmentsChronologically(list) {
    if (!Array.isArray(list) || list.length < 2) return list;
    const n = list.length;
    const eff = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = list[i]?.startOffsetSec;
      eff[i] = Number.isFinite(v) && v >= 0 ? v : null;
    }
    for (let i = 0; i < n; i++) {
      if (eff[i] !== null) continue;
      let prev = null;
      for (let p = i - 1; p >= 0; p--) { if (eff[p] !== null) { prev = eff[p]; break; } }
      let next = null;
      for (let q = i + 1; q < n; q++) { if (eff[q] !== null) { next = eff[q]; break; } }
      if (prev === null && next !== null) {
        eff[i] = next >= 600 ? 0 : 999999 + i;
      } else if (prev !== null && next !== null && next >= prev) {
        eff[i] = prev + (next - prev) * ((i + 1) / (n + 1));
      } else if (prev !== null) {
        eff[i] = prev + 999999 + i;
      } else {
        eff[i] = 999999 + i;
      }
    }
    return list
      .map((seg, idx) => ({ seg, key: eff[idx], idx }))
      .sort((a, c) => (a.key - c.key) || (a.idx - c.idx))
      .map(x => x.seg);
  }

  function parseTimestampChapters(text) {
    const lines = String(text || '').split(/\r?\n/);
    const chapters = [];
    for (const line of lines) {
      const m = /^\s*(?:[-*•]\s*)?\[?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]?\s+([^\n]{2,140})$/.exec(line);
      if (!m) continue;
      const hours = Number(m[1] || 0);
      const mins = Number(m[2] || 0);
      const secs = Number(m[3] || 0);
      if (!Number.isFinite(hours) || !Number.isFinite(mins) || !Number.isFinite(secs) || mins >= 60 || secs >= 60) continue;
      const startOffsetSec = hours * 3600 + mins * 60 + secs;
      const label = m[4].trim();
      if (!label) continue;
      const cats = detectTextCategories(label).map(c => canonicalCategory(c)).filter(c => c && c !== 'talk');
      chapters.push({ startOffsetSec, title: cleanSegmentClauseText(label) || label, categories: [...new Set(cats)] });
    }
    return chapters.length >= 2 ? chapters : [];
  }

  function extractTimestampChapterCategories(text) {
    const chapters = parseTimestampChapters(text);
    const out = [];
    for (const ch of chapters) {
      for (const canon of ch.categories) {
        if (canon && canon !== 'talk' && !out.includes(canon)) out.push(canon);
      }
    }
    return out;
  }

  return {
    CHANNEL_PACK: pack,
    CATEGORY_ALIAS_GROUPS,
    normalizeCategoryKey,
    canonicalCategory,
    categoryDisplayLabel,
    expandCategoryAliases,
    matchesCategoryFilter,
    buildShortAliasRegex,
    SC2_STRIP_RE,
    FUTURE_WAIT_CLAUSE_RE,
    LOL_WAIT_STRIP_RE,
    isScheduleAnnouncementOnlyText,
    cleanSegmentClauseText,
    splitTopLevelClauses,
    detectTextCategories,
    isAliasOnlyInDeferredWaitContext,
    parseTimestampChapters,
    extractTimestampChapterCategories,
    filterEffectiveBroadcastChanges,
    buildBroadcastContentSegments,
    parseCompilationCalendarWindow,
    REJECTED_FALSE_EDIT_RELATIONS: Object.freeze(pack.curation.rejectedFalseEditRelations || {}),
    INFERRED_EPISODE_VOD_TARGETS: Object.freeze(pack.curation.inferredEpisodeVodTargets || {}),
    INFERRED_PRECATALOG_REPLAY_TARGETS: Object.freeze(pack.curation.inferredPrecatalogReplayTargets || {}),
    EXPLICIT_EDIT_CATEGORIES: Object.freeze(pack.curation.explicitEditCategories || {}),
    EXCLUDED_EDIT_CATEGORIES: Object.freeze(pack.curation.excludedEditCategories || {}),
    EXPLICIT_EDIT_COLLAB_TOPICS: Object.freeze(pack.curation.explicitEditCollabTopics || {}),
    EXCLUDED_EDIT_COLLAB_TOPICS: Object.freeze(pack.curation.excludedEditCollabTopics || {})
  };
}

const defaultEngine = createCategoryAliasEngine(DEFAULT_CHANNEL_PACK);

export const CHANNEL_PACK = defaultEngine.CHANNEL_PACK;
export const canonicalCategory = defaultEngine.canonicalCategory;
export const categoryDisplayLabel = defaultEngine.categoryDisplayLabel;
export const expandCategoryAliases = defaultEngine.expandCategoryAliases;
export const matchesCategoryFilter = defaultEngine.matchesCategoryFilter;
export const cleanSegmentClauseText = defaultEngine.cleanSegmentClauseText;
export const splitTopLevelClauses = defaultEngine.splitTopLevelClauses;
export const detectTextCategories = defaultEngine.detectTextCategories;
export const parseTimestampChapters = defaultEngine.parseTimestampChapters;
export const extractTimestampChapterCategories = defaultEngine.extractTimestampChapterCategories;
export const filterEffectiveBroadcastChanges = defaultEngine.filterEffectiveBroadcastChanges;
export const buildBroadcastContentSegments = defaultEngine.buildBroadcastContentSegments;
export const REJECTED_FALSE_EDIT_RELATIONS = defaultEngine.REJECTED_FALSE_EDIT_RELATIONS;
export const INFERRED_EPISODE_VOD_TARGETS = defaultEngine.INFERRED_EPISODE_VOD_TARGETS;
export const INFERRED_PRECATALOG_REPLAY_TARGETS = defaultEngine.INFERRED_PRECATALOG_REPLAY_TARGETS;
export const EXPLICIT_EDIT_CATEGORIES = defaultEngine.EXPLICIT_EDIT_CATEGORIES;
export const EXCLUDED_EDIT_CATEGORIES = defaultEngine.EXCLUDED_EDIT_CATEGORIES;
export const EXPLICIT_EDIT_COLLAB_TOPICS = defaultEngine.EXPLICIT_EDIT_COLLAB_TOPICS;
export const EXCLUDED_EDIT_COLLAB_TOPICS = defaultEngine.EXCLUDED_EDIT_COLLAB_TOPICS;
