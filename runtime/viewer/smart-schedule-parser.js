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

// Consume complete date prefixes before separating clauses. A comma can join
// dates ("12/29, 30일 휴방"), or start a new plan ("화 방송, 수 휴방").
function readDate(text, anchor, cursor, previous) {
  const date = text.match(/^(?:(?:(20\d{2})\s*[./년-]\s*)?(\d{1,2})\s*[./월-]\s*)?(\d{1,2})(일)?(?:\s*\(([월화수목금토일])(?:요일)?\))?(?=$|[\s,;·&/은는도와과:!?-]|휴방)/);
  if (date) {
    const [, year, month, day, suffix, weekday] = date;
    if (!month && !suffix && /^\s*(?::|시|분)/.test(text.slice(date[0].length))) return null;
    const ref = previous || anchor;
    const mo = Number(month || ref.slice(5, 7));
    const refYear = Number(ref.slice(0, 4));
    const yr = year ? Number(year) : refYear + (mo < Number(ref.slice(5, 7)) - 6 ? 1 : 0);
    const iso = isValidIsoDate(yr, mo, Number(day));
    const mismatch = weekday && iso && WEEKDAYS[weekdayIndexOfIso(iso)] !== weekday;
    return { iso, length: date[0].length, bare: !month && !suffix, impliedMonth: !month, mismatch };
  }

  const rel = text.match(/^\[?(오늘|내일모레|내일|모레)\]?(?=$|[\s,;·&/은는도와과:!?-]|휴방)/);
  if (rel) {
    const offset = rel[1] === '오늘' ? 0 : rel[1] === '내일' ? 1 : 2;
    return { iso: addDaysIso(anchor, offset), length: rel[0].length };
  }

  // Single-letter weekdays need a token boundary. "일정" is not Sunday.
  const wd = text.match(/^(?:(이번|다음)\s*주\s*)?[\[【]?([월화수목금토일])(?:요일)?[\]】]?(?=$|[\s,;·&/은는도와과:!?-])/);
  if (!wd) return null;
  const target = WEEKDAYS.indexOf(wd[2]);
  const iso = wd[1]
    ? addDaysIso(anchor, (wd[1] === '다음' ? 7 : 0) + (target + 6) % 7 - (weekdayIndexOfIso(anchor) + 6) % 7)
    : nextWeekdayIso(previous || cursor, target);
  return { iso, length: wd[0].length };
}

function* scheduleSegments(rawText, anchor) {
  for (const raw of String(rawText || '').split(/[\r\n]+/)) {
    // Post titles often repeat the first sentence verbatim.
    let cursor = anchor;
    let line = raw.trim().replace(/\s+/g, ' ').replace(/^(?:\S+님의\s+|\[(?:공지|일정|방송\s*공지)\]\s*|[•*-]\s*|(?:방송\s*)?(?:일정|공지)\s*[:：]\s*)/, '');
    while (line) {
      const dates = [];
      let rest = line;
      let bare = false;
      let invalid = false;
      while (rest) {
        const token = readDate(rest, anchor, cursor, dates.at(-1));
        if (!token) break;
        if (!token.iso || token.mismatch || (token.impliedMonth && dates.length && token.iso < dates.at(-1))) invalid = true;
        dates.push(token.iso);
        bare ||= token.bare;
        rest = rest.slice(token.length).replace(/^[은는도]?[\s·,;&]*(?:와|과|및|\/)?\s*/, '');
      }
      const start = line.length - rest.length;
      let end = line.length;
      let depth = 0;
      for (let i = start; i < line.length; i++) {
        const ch = line[i];
        if ('([【'.includes(ch)) depth++;
        if (')]】'.includes(ch)) depth = Math.max(0, depth - 1);
        if (depth || !',;/'.includes(ch)) continue;
        if (ch === '/' && /\d/.test(line[i - 1]) && /\d/.test(line[i + 1])) continue;
        if (readDate(line.slice(i + 1).trimStart(), anchor, cursor)) {
          end = i;
          break;
        }
      }
      const sourceText = line.slice(0, end).trim();
      if (/^-\s*\d{1,2}(?:일|\s|$)/.test(rest)) invalid = true; // range without an explicit list
      const text = line.slice(start, end).replace(/^[\s·:-]+/, '').trim();
      if (dates.length && !invalid) cursor = dates.at(-1);
      yield { dates, text, sourceText, invalid, bare };
      line = line.slice(end + 1).trimStart();
    }
  }
}

const OFF = /휴방|쉬어(?:가|갑)|쉬는\s*날|쉬고|방송\s*없음|노방|휴식/;
const CANCEL_OFF = /휴방[은이을도]?\s*(?:취소|철회|아니[가-힣]*|아님|아닙니다|안\s*[해합하할][가-힣]*|말고|[xX])[\s,.!·-]*/;
const CLEAR_OFF = /^(?:휴방|쉬어갑니다|쉬는 날|방송 ?없음|노방|휴식)(?:이? ?확정(?:이 났습니다|됐습니다|되었습니다)?)?(?: ?(?:입니다|합니다|이에요|해요|할게요|쉬어갑니다))?[.!~]*$/;
const TENTATIVE = /미정|미확정|유동|아마|상황\s*보고|수도|여부|가능성|확정\s*X|예정|[?？]/i;

export function previewSmartSchedule(rawText = '', {
  baseDate = '',
  knownGames = [],
  cafe = false,
} = {}) {
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(baseDate) ? String(baseDate) : kstTodayDate();
  const items = [];
  const unresolved = [];
  const seen = new Set();
  const seenDates = new Set();
  const heldDates = new Set();
  let undatedCorrection = false;
  for (const { dates, text, sourceText, invalid, bare } of scheduleSegments(rawText, anchor)) {
    const cleanSeg = text.replace(CANCEL_OFF, '').trim();
    const cancelled = text !== cleanSeg;
    const retracted = /(?:방송|생방)[은는이가을를]?\s*(?:취소|철회|안\s*[해하합할]|못\s*[해하합할]|아님|아니|아닙)|^(?:취소|철회|정정|번복)/.test(cleanSeg);
    if (retracted || (!dates.length && /취소|정정|철회|번복/.test(text))) {
      if (!dates.length) undatedCorrection = true;
      for (const date of dates) heldDates.add(date);
      unresolved.push(sourceText);
      continue;
    }
    const isOff = OFF.test(cleanSeg);
    const isTentative = TENTATIVE.test(cleanSeg);
    const time = parseStreamTimeToken(cleanSeg);
    const mixed = isOff && (time || cancelled || /방송\s*(?:합니다|예정|진행)|아닐|아닙|아님|아니|취소/.test(cleanSeg));
    const secondDate = /(?:^|\s)\d{1,2}(?:월\s*|\/)\d{1,2}(?!\d)/.test(cleanSeg);
    if (invalid || !dates.length || !cleanSeg || mixed || secondDate || (cancelled && !/방송|생방/.test(cleanSeg))
      || (bare && (dates.length === 1 || (!isOff && !cancelled))) || /^(?:~|부터|까지)/.test(cleanSeg)
      || /방송[은는이가]?\s*없는데/.test(cleanSeg)) {
      if (cancelled || mixed || (dates.length && secondDate)) {
        if (!dates.length) undatedCorrection = true;
        for (const date of dates) heldDates.add(date);
      }
      unresolved.push(sourceText);
      continue;
    }

    const title = cleanSeg
      .replace(/(?:오전|오후|새벽|아침|낮|저녁|밤)?\s*(?:[01]?\d|2[0-3]):[0-5]\d/g, ' ')
      .replace(/(?:오전|오후|새벽|아침|낮|저녁|밤)?\s*\d{1,2}\s*시(?:\s*\d{1,2}\s*분|\s*반(?=$|[\s.,!~]))?/g, ' ')
      .replace(/\(\s*(?:미정|미확정|유동|예정)\s*\)/g, ' ')
      .replace(/(?:^|\s)(?:미정|미확정)(?=$|\s)/g, ' ')
      .replace(/^[\s·:-]+|[\s·:-]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140) || (isOff ? '휴방' : '방송');

    const kind = isOff ? 'off' : 'broadcast';
    const status = isTentative ? 'tentative' : 'confirmed';
    const gameName = isOff ? '' : inferGameNameFromTitle(title, knownGames);
    const unclear = isOff
      ? isTentative || !CLEAR_OFF.test(cleanSeg)
      : !time && !gameName && !/^(?:(?:방송|생방송?|합방|저챗)(?:\s*(?:합니다|예정|미정|확정))?|미정)[.!~]*$/.test(cleanSeg);
    for (const date of dates) {
      const key = JSON.stringify([date, kind, status, time, isOff ? '' : title]);
      if (seen.has(key)) {
        if (unclear) heldDates.add(date);
        continue;
      }
      seen.add(key);
      const item = {
        id: `smart-${date}-${items.length + 1}`,
        date,
        weekday: WEEKDAYS[weekdayIndexOfIso(date)],
        kind,
        status,
        time,
        startAt: time ? `${date}T${time}:00+09:00` : null,
        title,
        gameName,
        sourceText,
      };
      if (unclear || seenDates.has(date)) heldDates.add(date);
      seenDates.add(date);
      items.push(item);
    }
  }
  // A later clause can contradict a heading. Decide eligibility only after
  // processing the entire notice, so that input order cannot settle a conflict.
  if (cafe) {
    for (const item of items) {
      if (heldDates.has(item.date) || undatedCorrection) item.reviewOnly = true;
    }
  }
  return { items, unresolved };
}

export function parseSmartScheduleText(rawText, options) {
  return previewSmartSchedule(rawText, options).items;
}
