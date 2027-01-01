// Generic activity evidence shared by the calendar and standalone discovery.
const DAY_MS = 86_400_000;

export function isScheduleOrFragmentBroadcast(b) {
  if (!b || typeof b !== 'object') return false;
  const dur = Number(b.durationSeconds || 0);
  if (dur > 0 && dur < 1800) return true;
  const title = String(b.title || '').trim();
  if (!title) return false;
  if (/^(?:\[[^\]]*\]\s*)?(?:짧방|휴방|공지|일정\s*공지|주간\s*일정|이번\s*주\s*일정|휴방\s*공지|잠깐\s*공지)(?:\s|$)/i.test(title)) return true;
  if (dur > 0 && dur < 3600 && /(?:오늘|이번\s*주|금주|내일)(?:의|으\s*ㅣ?)?\s*일정|일정\s*(?:공지|안내|표)|짧방|휴방|공지\s*만/i.test(title)) return true;
  return false;
}

export function normActivityToken(value = '') {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

export function leadingBracketHeader(title = '') {
  const m = String(title || '').trim().match(/^[\[【(]([^\]】)]{2,36})[\]】)]/);
  return m ? m[1].trim() : '';
}

export function addDaysIso(isoDate, deltaDays) {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10) : '';
}

export function canInferActivity(b) {
  return b?.id && b.broadcastDate && !b.withdrawn && !b.managerLocked && !b.managerOverride
    && b.curationSource !== 'manager' && !isScheduleOrFragmentBroadcast(b);
}

function activityVodId(b) {
  return String(b?.originalVodId || /^chzzk:(\d+)$/.exec(b?.id)?.[1] || '').trim();
}

function activityStart(b) {
  return Date.parse(b?.startedAt || b?.startAt || /^record:collector:(.+)$/.exec(b?.id)?.[1] || '');
}

function playableActivityReplay(v) {
  return v && !v.withdrawn && !v.membershipOnly && (!v.playbackStatus || v.playbackStatus === 'playable')
    && (!v.matchStatus || ['verified', 'verified_broadcast'].includes(v.matchStatus));
}

// Only a known VOD identity or a unique, unclaimed live-open instant may join
// a replay to a row. The public period can lag the initial VOD import.
export function attachExactActivityReplays(broadcasts = [], replayVideos = []) {
  const byId = new Map(), byStart = new Map(), owners = new Map(), starts = new Map();
  const index = (map, key, item) => map.set(key, map.has(key) ? null : item);
  for (const b of broadcasts) {
    const id = activityVodId(b);
    if (id) index(owners, id, b);
    const ms = activityStart(b);
    if (Number.isFinite(ms)) index(starts, ms, b);
  }
  for (const v of replayVideos) {
    if (v?.platform !== 'chzzk' || !playableActivityReplay(v) || !/^[1-9]\d{0,19}$/.test(v.videoId)) continue;
    index(byId, String(v.videoId), v);
    const ms = Date.parse(v.broadcastStartAt || '');
    if (Number.isFinite(ms)) index(byStart, ms, v);
  }
  return broadcasts.map(b => {
    if (!canInferActivity(b)) return b;
    const id = activityVodId(b);
    const ms = activityStart(b);
    const v = id ? byId.get(id) : (starts.get(ms) === b && byStart.get(ms));
    if (!v || (v.channelId && b.channelId && v.channelId !== b.channelId)) return b;
    const vid = String(v.videoId);
    if (owners.has(vid) && owners.get(vid) !== b) return b;
    if (v.broadcastStartAt && Number.isFinite(ms) && Date.parse(v.broadcastStartAt) !== ms) return b;
    return { ...b, originalVodId: vid, activityReplayTitle: v.title };
  });
}

function activityTitles(b) {
  const titles = [];
  const add = (source, title) => {
    const norm = normActivityToken(title);
    if (norm) titles.push({ source, norm, raw: String(title).normalize('NFKC'), header: normActivityToken(leadingBracketHeader(title)) });
  };
  if (!b.openingTitleWasLeftover) add('title', b.title);
  if (b.displayTitle !== b.title && !b.openingTitleWasLeftover) add('display', b.displayTitle);
  for (const change of b.contentChanges || b.changes || []) {
    if (!change?.isLeftoverSnapshot && !change?.withdrawn) add('change', change?.title);
  }
  if (!b.closingVodTitleBledToNext) {
    add('replay', b.activityReplayTitle);
    const vod = b.links?.vod;
    if (vod?.matchStatus === 'verified' && playableActivityReplay(vod)) {
      const id = /^https:\/\/chzzk\.naver\.com\/video\/(\d+)(?:[?#]|$)/.exec(vod.url)?.[1];
      const ms = activityStart(b);
      // A verified restart can be the main replay even when the first part was a short fragment.
      const start = Date.parse(vod.broadcastStartAt);
      const verifiedRestart = vod.partNumber > 1 && start > ms && start < Date.parse(b.endedAt)
        && b.links?.additionalVods?.some(part => part.partNumber === 1 && part.matchStatus === 'verified'
          && playableActivityReplay(part) && Date.parse(part.broadcastStartAt) === ms);
      if (id && id === activityVodId(b) && (!vod.broadcastStartAt || !Number.isFinite(ms) || start === ms || verifiedRestart)) {
        add('replay', vod.title);
      }
    }
  }
  return titles;
}

export function activityMentionOnly(text, watchparty) {
  return /언급|이야기|얘기|썰|후기|회상|추억|다시보기|다시보는|하이라이트|리뷰|클립|예정|예고|공지|취소|불참|안함|못함|아님|내일|다음주|어제|지난주|기다리며|기다리는/.test(text)
    || (!watchparty && /관전|중계|같이보기|시청|구경/.test(text));
}

function activityEvidence(entry, titles, outsideWindow) {
  for (const term of entry.terms) {
    for (const { source, norm, header, raw } of titles) {
      const start = norm.indexOf(term.norm);
      if (start < 0 || activityMentionOnly(norm, entry.isSpectating)) continue;
      // Use the adjacent words, not an unrelated collaboration elsewhere in the title.
      const before = norm.slice(0, start);
      const after = norm.slice(start + term.norm.length);
      const explicit = /(?:합방|어셈블|함께|모임|참여|출전)$/.test(before)
        || /^(?:와|과|멤버|팀|첫|정기|의|이랑|랑)?(?:합방|어셈블|모임|참여|출전|내전|모였다)/.test(after)
        || /(?:합방|어셈블|내전)$/.test(term.norm);
      const strong = source !== 'display' && explicit && entry.ev.activityType === 'collab';
      if (outsideWindow && !strong) continue;
      if (term.norm.length < 4 && !(term.norm.length === 3 && header.includes(term.norm)) && !strong) continue;
      if (term.norm.length === 2 && (!term.configured || !term.boundary.test(raw))) continue;
      return { term, source };
    }
  }
  return null;
}

export function collectDeterministicActivityMemberships({
  broadcasts = [],
  events = [],
  activityAliases = {},
  replayVideos = [],
  nowIso = new Date().toISOString(),
} = {}) {
  const activeEvents = [];
  for (const ev of events || []) {
    if (!ev?.id || ev.withdrawn || ev.managerLocked || ev.isDerivedCollab || ev.isSuppressedMicroCollab) continue;
    const dates = [];
    for (const r of ev.confirmedRanges || []) {
      if (r?.startDate) dates.push(r.startDate);
      if (r?.endDate) dates.push(r.endDate);
    }
    for (const d of ev.dates || []) if (d) dates.push(d);
    if (!dates.length) continue;
    dates.sort();
    const configured = Array.isArray(activityAliases?.[ev.id]) ? activityAliases[ev.id] : [];
    const rawTerms = [
      String(ev.title || '').split(' · ')[0].trim(),
      ...(Array.isArray(ev.aliases) ? ev.aliases : []),
      ...configured,
    ];
    const isSpectating = Boolean(ev.isWatchparty || ev.activityType === 'watchparty');
    // The same team can play in several tournaments. A fan-room alias alone
    // does not identify which competition was being watched.
    const competition = isSpectating ? normActivityToken(rawTerms[0])
      .replace(/^20\d{2}년?/, '').replace(/(?:같이보기|입중계|watchparty|응원방)$/, '') : '';
    const terms = [];
    const seenTerms = new Set();
    for (const t of rawTerms) {
      const raw = String(t || '').trim();
      const norm = normActivityToken(raw);
      if (norm.length < 2 || /^(?:합방|내전|대회|서버|스토리|방송|게임|이벤트|종합게임|소통|같이보기)$/.test(norm)) continue;
      if (competition && !norm.includes(competition) && !configured.includes(raw)) continue;
      if (!seenTerms.has(norm)) {
        seenTerms.add(norm);
        const boundary = norm.length === 2 ? new RegExp('(?:^|[^\\p{L}\\p{N}])' + norm, 'iu') : null;
        terms.push({ raw, norm, configured: configured.includes(raw), boundary });
      }
    }
    if (!terms.length) continue;
    activeEvents.push({
      ev,
      minWindow: addDaysIso(dates[0], -2),
      maxWindow: addDaysIso(dates.at(-1), 45),
      isSpectating,
      terms: terms.sort((a, b) => b.norm.length - a.norm.length),
    });
  }

  const out = [];
  const seenKey = new Set();
  const rows = replayVideos.length ? attachExactActivityReplays(broadcasts, replayVideos) : broadcasts;
  for (const b of rows) {
    if (!canInferActivity(b)) continue;
    const currentEvs = new Set([...(b.eventIds || []), ...(b.activityObservations || []).map(o => o.eventId)]);
    const titles = activityTitles(b);
    for (const entry of activeEvents) {
      if (currentEvs.has(entry.ev.id)) continue;
      const outside = b.broadcastDate < entry.minWindow || b.broadcastDate > entry.maxWindow;
      const hit = activityEvidence(entry, titles, outside);
      if (!hit) continue;
      const dedupKey = [entry.ev.id, b.id, b.broadcastDate].join(':');
      if (seenKey.has(dedupKey)) continue;
      seenKey.add(dedupKey);
      out.push({
        activityId: entry.ev.id,
        broadcastKey: b.id,
        localDate: b.broadcastDate,
        participationRole: entry.isSpectating ? 'spectating' : 'actual_participation',
        isActualParticipation: !entry.isSpectating,
        evidence: 'auto_alias_continuation:' + hit.term.raw.slice(0, 60) + ':' + hit.source,
        sourceIds: ['auto_continuation'],
        updatedAt: nowIso,
      });
    }
  }
  return out;
}
