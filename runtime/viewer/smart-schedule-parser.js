import { addDaysIso, kstTodayDate, weekdayIndexOfIso } from './kst-date.js';

export { addDaysIso, kstTodayDate, weekdayIndexOfIso };
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

const GAME_KEYWORD_HINTS = [
  { gameName: '마인크래프트', re: /\b(?:minecraft|마크|마인크래프트)\b|마크/iu },
  { gameName: '리그 오브 레전드', re: /(?:^|\s)(?:롤|lol|솔랭|자랭|칼바람|내전)(?=$|\s|[().,!])/iu },
  { gameName: '발로란트', re: /발로(?:란트)?|valorant/iu },
  { gameName: '오버워치', re: /오버워치|옵치|overwatch/iu },
  { gameName: '전략적 팀 전투', re: /롤체|롤토체스|\btft\b/iu },
  { gameName: '스타크래프트', re: /스타(?:크래프트)?|\bsc1?\b/iu },
  { gameName: '메이플스토리', re: /메이플(?:스토리)?/iu },
  { gameName: '명조', re: /명조|wuthering/iu },
  { gameName: '구스구스덕', re: /구스구스덕|구덕/iu },
  { gameName: '데드 바이 데이라이트', re: /데바데|dead by daylight/iu },
  { gameName: '소통 · 토크', re: /저챗|저스트\s*채팅|노가리|라디오|수다|잡담|소통/iu },
  { gameName: '공포게임', re: /공겜|공포\s*게임|공포/iu },
];

export function isValidIsoDate(year, month, day) {
  if (year < 2018 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return '';
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : '';
}

function nextWeekdayIso(anchorIso, targetWd) {
  const curWd = weekdayIndexOfIso(anchorIso);
  let diff = (targetWd - curWd + 7) % 7;
  return addDaysIso(anchorIso, diff);
}

export function parseStreamTimeToken(text = '') {
  const s = String(text || '');
  const hhmm = s.match(/(?:^|\s)([01]?\d|2[0-3]):([0-5]\d)(?=\s|$|[~시])/);
  if (hhmm) {
    return `${String(Number(hhmm[1])).padStart(2, '0')}:${hhmm[2]}`;
  }
  const ko = s.match(/(오전|오후|새벽|아침|낮|저녁|밤)?\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|\s*반(?=$|[\s.,!~]))?/);
  if (!ko) return null;
  const meridiem = ko[1] || '';
  let hour = Number(ko[2]);
  const minute = ko[3] ? Number(ko[3]) : (/시\s*반/.test(ko[0]) ? 30 : 0);
  if (!Number.isInteger(hour) || hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;

  if (meridiem === '새벽') {
    if (hour === 12 || hour === 24) hour = 0;
  } else if (meridiem === '오전' || meridiem === '아침') {
    if (hour === 12 || hour === 24) hour = 0;
  } else if (meridiem === '오후' || meridiem === '저녁' || meridiem === '밤' || meridiem === '낮') {
    if (hour >= 1 && hour <= 11 && !(meridiem === '낮' && hour === 12)) {
      if (!(meridiem === '낮' && hour >= 11)) {
        hour += 12;
      }
    } else if ((meridiem === '밤' && hour === 12) || hour === 24) {
      hour = 0;
    }
  } else if (hour >= 1 && hour <= 11) {
    // Streamers writing bare "7시 저챗", "8시 합방" predominantly mean evening PM (19:00, 20:00).
    hour += 12;
  } else if (hour === 24) {
    hour = 0;
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function inferGameNameFromTitle(title = '', knownGames = []) {
  const clean = String(title || '').trim();
  if (!clean) return '';
  const norm = clean.toLowerCase().replace(/\s+/g, '');
  for (const g of Array.isArray(knownGames) ? knownGames : []) {
    const label = String(g || '').trim();
    if (!label) continue;
    const gNorm = label.toLowerCase().replace(/\s+/g, '');
    if (gNorm.length >= 2 && norm.includes(gNorm)) return label;
  }
  for (const hint of GAME_KEYWORD_HINTS) {
    if (hint.re.test(clean)) return hint.gameName;
  }
  return '';
}

function splitSmartSegments(rawText = '') {
  const lines = String(rawText || '')
    .replace(/\r/g, '\n')
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  for (const line of lines) {
    // Split commas/semicolons that look like separate scheduled items (avoiding inside parentheses like "(루나, A)").
    let buf = '';
    let depth = 0;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '(' || ch === '[' || ch === '【') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '】') depth = Math.max(0, depth - 1);
      if (depth === 0 && (ch === ',' || ch === ';' || ch === '/')) {
        const nextSeg = line.slice(i + 1).trim();
        const looksLikeNewItem = /^(?:20\d{2}[./-]|(?:\d{1,2}\s*[월/.]\s*\d{1,2})|(?:오늘|내일|모레|(?:이번|다음)\s*주)|\[?[월화수목금토일](?:요일)?(?=\s|\]|:|-|$))/.test(nextSeg);
        if (ch !== '/' || looksLikeNewItem) {
          if (buf.trim()) out.push(buf.trim());
          buf = '';
          continue;
        }
      }
      buf += ch;
    }
    if (buf.trim()) out.push(buf.trim());
  }
  return out;
}

export function previewSmartSchedule(rawText = '', {
  baseDate = '',
  knownGames = [],
} = {}) {
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(String(baseDate || '')) ? String(baseDate) : kstTodayDate();
  const anchorYear = Number(anchor.slice(0, 4));
  const anchorMonth = Number(anchor.slice(5, 7));
  const segments = splitSmartSegments(rawText);
  const items = [];
  const unresolved = [];
  let cursorDate = anchor;

  for (const seg of segments) {
    let resolvedDate = '';
    let remainder = seg;

    const fullIso = remainder.match(/(20\d{2})[./-](\d{1,2})[./-](\d{1,2})(?:\s*\([월화수목금토일]\))?/);
    if (fullIso) {
      resolvedDate = isValidIsoDate(Number(fullIso[1]), Number(fullIso[2]), Number(fullIso[3]));
      if (resolvedDate) remainder = remainder.replace(fullIso[0], ' ');
    }

    if (!resolvedDate) {
      const md = remainder.match(/(?:^|\s)(0?[1-9]|1[0-2])\s*(?:월\s*|\/|\.)\s*(0?[1-9]|[12]\d|3[01])\s*일?(?:\s*\([월화수목금토일]\))?(?=$|\s|:|-)/);
      if (md) {
        const mo = Number(md[1]);
        const da = Number(md[2]);
        const yr = mo < anchorMonth - 6 ? anchorYear + 1 : anchorYear;
        resolvedDate = isValidIsoDate(yr, mo, da);
        if (resolvedDate) remainder = remainder.replace(md[0], ' ');
      }
    }

    if (!resolvedDate) {
      if (/^(?:\[?\s*오늘\s*\]?|오늘(?=\s|:|-|$))/.test(remainder)) {
        resolvedDate = anchor;
        remainder = remainder.replace(/^\[?\s*오늘[은는]?\s*\]?[:\s-]*/, ' ');
      } else if (/^(?:\[?\s*내일\s*\]?|내일(?=\s|:|-|$))/.test(remainder)) {
        resolvedDate = addDaysIso(anchor, 1);
        remainder = remainder.replace(/^\[?\s*내일[은는]?\s*\]?[:\s-]*/, ' ');
      } else if (/^(?:\[?\s*모레\s*\]?|모레(?=\s|:|-|$))/.test(remainder)) {
        resolvedDate = addDaysIso(anchor, 2);
        remainder = remainder.replace(/^\[?\s*모레[은는]?\s*\]?[:\s-]*/, ' ');
      }
    }

    if (!resolvedDate) {
      const week = remainder.match(/^(이번|다음)\s*주\s*([월화수목금토일])(?:요일)?(?=\s|:|-|$)/);
      if (week) {
        const monday = addDaysIso(anchor, -((weekdayIndexOfIso(anchor) + 6) % 7));
        const dayOfWeek = (WEEKDAYS.indexOf(week[2]) + 6) % 7;
        resolvedDate = addDaysIso(monday, (week[1] === '다음' ? 7 : 0) + dayOfWeek);
        remainder = remainder.slice(week[0].length);
      }
    }

    if (!resolvedDate) {
      const wdMatch = remainder.match(/^(?:\[\s*([월화수목금토일])(?:요일)?\s*\]|([월화수목금토일])(?:요일)?(?:\s*\([^)]+\))?(?=\s|:|-|$))/);
      if (wdMatch) {
        const ch = wdMatch[1] || wdMatch[2];
        const targetWd = WEEKDAYS.indexOf(ch);
        if (targetWd >= 0) {
          resolvedDate = nextWeekdayIso(cursorDate, targetWd);
          remainder = remainder.replace(wdMatch[0], ' ');
        }
      }
    }

    if (!resolvedDate) {
      unresolved.push(seg);
      continue;
    }
    cursorDate = resolvedDate;

    const cleanSeg = remainder.replace(/^[\s·:-]+/, '').trim();
    const isOff = /(?:휴방|쉬어가|쉬는\s*날|방송\s*없음|노방|휴식)/.test(cleanSeg);
    const isTentative = /\(\s*(?:미정|미확정|유동|예정)\s*\)|(?:^|\s)(?:미정|미확정|유동적|할\s*수도|아마|상황\s*보고)(?=$|\s|[.,!])/.test(cleanSeg);
    const time = isOff ? null : parseStreamTimeToken(cleanSeg);

    let title = cleanSeg
      .replace(/(?:오전|오후|새벽|아침|낮|저녁|밤)?\s*(?:[01]?\d|2[0-3]):[0-5]\d/g, ' ')
      .replace(/(?:오전|오후|새벽|아침|낮|저녁|밤)?\s*\d{1,2}\s*시(?:\s*\d{1,2}\s*분|\s*반(?=$|[\s.,!~]))?/g, ' ')
      .replace(/\(\s*(?:미정|미확정|유동|예정)\s*\)/g, ' ')
      .replace(/(?:^|\s)(?:미정|미확정)(?=$|\s)/g, ' ')
      .replace(/^[\s·:-]+|[\s·:-]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);

    if (isOff && !title) title = '휴방';
    if (!isOff && !title) title = '방송';

    const kind = isOff ? 'off' : 'broadcast';
    const status = isTentative ? 'tentative' : 'confirmed';
    const gameName = kind === 'off' ? '' : inferGameNameFromTitle(title, knownGames);
    const wdLabel = WEEKDAYS[weekdayIndexOfIso(resolvedDate)];

    items.push({
      id: `smart-${resolvedDate}-${items.length + 1}`,
      date: resolvedDate,
      weekday: wdLabel,
      kind,
      status,
      time,
      startAt: kind === 'broadcast' && time ? `${resolvedDate}T${time}:00+09:00` : null,
      title,
      gameName,
      sourceText: seg,
    });
  }

  return { items, unresolved };
}

export function parseSmartScheduleText(rawText, options) {
  return previewSmartSchedule(rawText, options).items;
}
