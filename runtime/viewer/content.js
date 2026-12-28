const ASSETS = (typeof location!=='undefined'&&/\/(?:period|timeline|studio|meet)\//.test(location.pathname)?'../assets/':'./assets/');
export const CONTENT = {
  lol: {label:'리그 오브 레전드', tone:'blue', image:'lol.jpg'},
  lck: {label:'LCK', tone:'purple', image:'lck.webp'},
  worlds: {label:'롤드컵', tone:'yellow', image:'worlds.webp'},
  maple: {label:'메이플스토리', tone:'orange', image:'maple.png'},
  waves: {label:'명조', tone:'purple', image:'waves.webp'},
  goose: {label:'구스구스덕', tone:'pink', image:'goose.webp'},
  dbd: {label:'데드 바이 데이라이트', tone:'slate', image:'dbd.webp'},
  banana: {label:'BOMBANANA!', tone:'yellow', image:'banana.webp'},
  football: {label:'축구 중계', tone:'green', image:'football.svg'},
  baseball: {label:'야구 중계', tone:'blue', image:'baseball.svg'},
  sports: {label:'아시안게임', tone:'green', image:'sports.svg'},
  eva: {label:'에반게리온 같이보기', tone:'purple', image:'eva.webp'},
  cards: {label:'섯다', tone:'pink', image:'cards.svg'},
  talk: {label:'소통 · 토크', tone:'orange', image:'cva-logo.svg'},
  ad: {label:'광고 방송', tone:'yellow', image:'ad.svg'},
  game: {label:'게임 · 콘텐츠', tone:'slate', image:'game.svg'},
  minecraft: {
    label:'마인크래프트', tone:'green', image:'game.svg',
    aliases:['Minecraft','Minecraft: Java & Bedrock Edition','Minecraft_Java_Edition']
  },
  tft: {
    label:'전략적 팀 전투', tone:'purple', image:'game.svg',
    aliases:['Teamfight Tactics','TFT','롤토체스','롤체']
  },
  'silver-palace': {
    label:'실버 팰리스', tone:'yellow', image:'game.svg', aliases:['Silver Palace']
  },
  wanderburg: {label:'완더버그',tone:'green',image:'wanderburg.webp'},
  dumbbuild: {label:'덤 웨이즈 투 빌드',tone:'yellow',image:'dumbbuild.webp'},
  bills: {label:'빌스 머스트 비 페이드',tone:'pink',image:'bills.webp'},
  aniimo: {label:'애니모',tone:'green',image:'aniimo.webp'},
  yacht: {label:'요트 다이스',tone:'blue',image:'yacht.webp'},
  starcraft: {label:'스타크래프트',tone:'blue',image:'starcraft.webp'},
  overwatch: {label:'오버워치',tone:'orange',image:'overwatch.webp'},
  oncehuman: {label:'원스휴먼',tone:'slate',image:'oncehuman.webp'},
  difficult: {label:'디피컬트',tone:'purple',image:'difficult.webp'},
  archery: {label:'양궁 중계',tone:'green',image:'sports.svg'},
  volleyball: {label:'배구 중계',tone:'pink',image:'sports.svg'}
};
export const TYPES = {auto:'자동',game:'게임',relay:'경기 중계',watch:'같이보기',collab:'합방',talk:'소통',ad:'광고'};
export const ACCENTS = {auto:'콘텐츠 기본색',blue:'파랑',orange:'주황',purple:'보라',pink:'분홍',green:'초록',yellow:'노랑',slate:'회색'};
const normalizedGameName = value => (value || '').normalize('NFKC').toLowerCase().replace(/[\s_]+/gu,'');
const SHARED_GAMES = new Map();
for (const [key,content] of Object.entries(CONTENT)) {
  if (!content.artwork) continue;
  for (const name of [content.label,...content.aliases]) SHARED_GAMES.set(normalizedGameName(name),key);
}
const sharedGame = name => SHARED_GAMES.get(normalizedGameName(name));
const sharedGameForItem = ({category,title = ''}) =>
  sharedGame(category) || sharedGame(title.replace(/\s+(?:(?:광고|합방)\s*)?방송$|\s+(?:합방|같이보기|중계|내전)$/u,''));
const sharedGameByImage = imageId => imageId && Object.entries(CONTENT)
  .find(([,content]) => content.artwork?.imageId === imageId)?.[0];
const IMAGE_ID = /^(?:[a-f0-9-]{36}|[a-f0-9]{64})\.(?:webp|png|jpg)$/;
const LEADING_TAG_RE = /^(?:[\[【][^\]】]{1,40}[\]】]\s*)+/u;
const SERVER_EVENT_SUFFIX_RE = /^(.{1,60}?)\s+서버(?:\s*(?:오픈|개장|종료|폐장|방송|합방|일정|시작|마무리|마지막|\d+\s*일차|첫날|막날|엔딩|모집|점검))?(?:\s|$)/u;
const LIFECYCLE_EVENT_SUFFIX_RE = /^(.{2,50}?)\s+(?:오픈|개장|종료|폐장|\d+\s*일차|첫날|막날|마지막\s*날)(?:\s*(?:방송|합방))?$/u;
const TOURNAMENT_EVENT_SUFFIX_RE = /^((?:.{1,50}?(?:컵|대회|리그|챔피언십|대전|대항전|올림픽)|.{0,50}?(?:자낳대|멸망전|끝장전))(?:\s*\d+)?)(?:\s+(?:스크림|연습|팀\s*연습|경매|드래프트|예선|본선|\d+\s*강|준결승|결승(?:전)?|매치|데이|\d+\s*일차|개막(?:전)?|폐막|방송|합방|내전))?$/u;
const GENERIC_ACTIVITY_PREFIX_RE = /^(?:서버|오늘|내일|모레|이번\s*주|다음\s*주|저녁|오후|오전|새벽|밤|낮|방송|정식|테스트|베타|시즌|신작|특집|기념|깜짝)$/iu;
const BUILTIN_TOURNAMENT_RE = /^(?:lck|worlds|롤드컵|월드\s*챔피언십|아시안게임)$/iu;
const PLAN_EVENT_SUFFIX_RE = /\s+(?:(?:광고|합방)\s*)?방송$|\s+(?:합방|같이보기|중계|내전)$/u;
const HOST_GAME_CATEGORIES = new Set(['minecraft', 'oncehuman']);
const SANDBOX_HOST_CATEGORY_RE = /^(?:rust|러스트|ark\b.*|아크\b.*|grand\s*theft\s*auto\b.*|gta\s*(?:5|v|online)\b.*|palworld|팰월드|garry'?s\s*mod|게리\s*모드|vrchat|roblox|로블록스|terraria|테라리아|project\s*zomboid|프로젝트\s*좀보이드|valheim|발하임|core\s*keeper|코어\s*키퍼|stardew\s*valley|스타듀\s*밸리)$/iu;
const publishedGameArtwork = new Map();
const scheduleEventArtwork = new Map();
const artworkLoads = new Map();
export function normalizeGameName(value) {
  if (typeof value!=='string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return '';
  const name=value.normalize('NFKC').trim().replace(/\s+/gu,' ');
  return name.length<=120 && /[\p{L}\p{N}]/u.test(name) &&
    !/^(?:방송|게임|종합 게임|기타|휴방|합방|같이보기|광고|광고 방송|소통|토크|미정|talk|game|unknown)$/iu.test(name) ? name : '';
}
export function extractNamedActivityPrefix(value) {
  if (typeof value !== 'string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return '';
  const cleaned = value.normalize('NFKC').trim().replace(/\s+/gu, ' ').replace(LEADING_TAG_RE, '').trim();
  if (!cleaned) return '';
  for (const re of [SERVER_EVENT_SUFFIX_RE, LIFECYCLE_EVENT_SUFFIX_RE, TOURNAMENT_EVENT_SUFFIX_RE]) {
    const match = cleaned.match(re);
    if (!match) continue;
    const candidate = normalizeGameName(match[1]);
    if (!candidate || GENERIC_ACTIVITY_PREFIX_RE.test(candidate) || BUILTIN_TOURNAMENT_RE.test(candidate) || sharedGame(candidate)) {
      return '';
    }
    return candidate;
  }
  return '';
}
export function extractNamedContentPrefix(value) {
  const structured = extractNamedActivityPrefix(value);
  if (structured) return structured;
  if (typeof value !== 'string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return '';
  const cleaned = value.normalize('NFKC').trim().replace(/\s+/gu, ' ').replace(LEADING_TAG_RE, '').trim();
  if (!cleaned) return '';
  return normalizeGameName(cleaned.replace(PLAN_EVENT_SUFFIX_RE, '').trim());
}
export const gameArtworkKey = value => normalizeGameName(value).toLowerCase();
export function setPublishedGameArtwork(games) {
  if (!Array.isArray(games)) return false;
  for (const game of games) {
    const {name,imageId}=game || {};
    const key=gameArtworkKey(name);
    if (key && typeof imageId==='string' && IMAGE_ID.test(imageId)) {
      publishedGameArtwork.set(key,{name,imageId,sourceUrl:'./images/'+imageId});
    }
  }
  return true;
}
export function setScheduleEventArtwork(events = []) {
  scheduleEventArtwork.clear();
  if (!Array.isArray(events)) return false;
  for (const event of events) {
    if (!event || event.kind === 'off') continue;
    const imageId = typeof event.visual?.imageId === 'string' ? event.visual.imageId : '';
    if (!imageId || !IMAGE_ID.test(imageId) || isSharedArtwork(imageId)) continue;
    const structuredPrefix = extractNamedActivityPrefix(event.title || '');
    for (const candidate of [event.gameName, event.visual?.displayName, structuredPrefix]) {
      const key = gameArtworkKey(candidate);
      if (!key || sharedGame(candidate) || scheduleEventArtwork.has(key)) continue;
      scheduleEventArtwork.set(key, {
        name: normalizeGameName(candidate),
        imageId,
        sourceUrl: './images/' + imageId
      });
    }
  }
  return true;
}
export function loadPublishedGameArtwork({base='',fetcher=globalThis.fetch}={}) {
  if (!artworkLoads.has(base)) {
    const ds = fetcher === globalThis.fetch && globalThis.DaylineDataSource?.createDataSource
      ? globalThis.DaylineDataSource.createDataSource()
      : null;
    artworkLoads.set(base,Promise.resolve()
      .then(()=> ds
        ? ds.fetchGameArtwork({signal:AbortSignal.timeout(4000)})
        : fetcher(base+'/api/game-artwork',{cache:'no-store',signal:AbortSignal.timeout(4000)})
            .then(async response=>response.ok ? await response.json() : null))
      .then(payload=>payload && setPublishedGameArtwork(payload.games))
      .catch(()=>false).finally(()=>artworkLoads.delete(base)));
  }
  return artworkLoads.get(base);
}
export const sharedGameArtwork = name => CONTENT[sharedGame(name)]?.artwork || publishedGameArtwork.get(gameArtworkKey(name));
export const isSharedArtwork = imageId => Boolean(sharedGameByImage(imageId));

function lookupCustomArtwork(name) {
  const key = gameArtworkKey(name);
  if (!key || sharedGame(name)) return null;
  return publishedGameArtwork.get(key) || scheduleEventArtwork.get(key) || null;
}

function isTalkCategory(category) {
  return /^(?:talk|토크|소통)$/i.test(typeof category === 'string' ? category.trim() : '');
}

function isHostOrGenericCategory(category) {
  const clean = typeof category === 'string' ? category.trim() : '';
  if (!clean || clean === '종합 게임') return true;
  const shared = sharedGame(clean);
  if (shared && HOST_GAME_CATEGORIES.has(shared)) return true;
  return SANDBOX_HOST_CATEGORY_RE.test(clean);
}

function categoryMatchesActivityName(category, activityName) {
  const actNorm = normalizedGameName(activityName);
  if (!actNorm) return false;
  const rawCat = typeof category === 'string' ? category.trim() : '';
  if (!rawCat || isTalkCategory(rawCat)) return false;
  const candidates = [rawCat];
  const sharedKey = sharedGame(rawCat) || categoryContent(rawCat);
  if (sharedKey && CONTENT[sharedKey]) {
    candidates.push(CONTENT[sharedKey].label, ...(CONTENT[sharedKey].aliases || []));
  }
  return candidates.some(c => {
    const cn = normalizedGameName(c);
    return cn.length >= 2 && (actNorm.includes(cn) || cn.includes(actNorm));
  });
}

function matchedCustomArtworkForItem(item = {}) {
  if (item._planArtwork?.name && !sharedGame(item._planArtwork.name)) {
    const looked = lookupCustomArtwork(item._planArtwork.name);
    const merged = item._planArtwork.imageId ? item._planArtwork : (looked || item._planArtwork);
    return item._planArtwork.fromDayPlanOnly
      ? { ...merged, fromDayPlanOnly: true }
      : { ...merged, fromDayPlanOnly: false };
  }
  const titlePrefix = extractNamedContentPrefix(item.title);
  const candidates = [
    { val: item.activityTitle, confirmed: true },
    { val: item.gameName, confirmed: true },
    { val: item.visual?.displayName, confirmed: true },
    { val: titlePrefix, confirmed: true },
    { val: item.category, confirmed: false }
  ];
  for (const { val, confirmed } of candidates) {
    const found = lookupCustomArtwork(val);
    if (found) return { ...found, fromDayPlanOnly: false, _titleMatchedCustom: confirmed };
  }
  const titleText = typeof item.title === 'string' ? item.title.normalize('NFKC').toLowerCase() : '';
  if (titleText) {
    const entries = [...publishedGameArtwork.entries(), ...scheduleEventArtwork.entries()]
      .sort((a, b) => b[0].length - a[0].length);
    for (const [key, entry] of entries) {
      if (key.length < 2) continue;
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp('(?:^|[\\s\\[【(·,/])' + escaped + '(?:[\\s\\]】)·,/]|$)', 'iu').test(titleText)) {
        return { ...entry, fromDayPlanOnly: false, _titleMatchedCustom: true };
      }
    }
  }
  if (item.activityTitle) {
    const activityName = normalizeGameName(item.activityTitle);
    if (activityName && !sharedGame(activityName)) {
      const looked = lookupCustomArtwork(activityName);
      return looked
        ? { ...looked, fromDayPlanOnly: false, _titleMatchedCustom: true }
        : { name: activityName, imageId: '', fromDayPlanOnly: false, _titleMatchedCustom: true };
    }
  }
  return null;
}

function recordCustomOverride(record = {}) {
  if (record.visual?.imageId || record.visual?.displayName) {
    if (record.visual?.content && record.visual.content !== 'auto') return null;
  }
  const direct = matchedCustomArtworkForItem(record);
  if (direct) {
    return { ...direct, confirmedByActivityOrTitle: !direct.fromDayPlanOnly };
  }
  for (const row of record.changes || []) {
    if (isTalkCategory(row?.category)) continue;
    const found = matchedCustomArtworkForItem({ title: row.title, category: row.category, gameName: row.gameName });
    if (found) return { ...found, confirmedByActivityOrTitle: true };
  }
  return null;
}

export function enrichRecordWithDayPlan(record, dayEvents = []) {
  if (!record || typeof record !== 'object') return record;
  const existing = matchedCustomArtworkForItem(record);
  if (existing?.imageId && !existing.fromDayPlanOnly) return record;
  const relevantEvents = Array.isArray(dayEvents)
    ? dayEvents.filter(ev => ev && ev.kind !== 'off' && !ev.outlook && !/^talk$/i.test(String(ev.visual?.content || '')))
    : [];
  if (!relevantEvents.length) return record;
  const hasHostOrGeneric = isHostOrGenericCategory(record.category)
    || (record.changes || []).some(row => isHostOrGenericCategory(row?.category));
  const hasMatchingCategory = Boolean(existing) && (
    categoryMatchesActivityName(record.category, existing.name)
    || (record.changes || []).some(row => categoryMatchesActivityName(row?.category, existing.name))
  );
  if (!existing && !hasHostOrGeneric) return record;
  for (const ev of relevantEvents) {
    const evImageId = typeof ev.visual?.imageId === 'string' && IMAGE_ID.test(ev.visual.imageId) && !isSharedArtwork(ev.visual.imageId)
      ? ev.visual.imageId : '';
    const structuredPrefix = extractNamedActivityPrefix(ev.title || '');
    const evName = normalizeGameName(ev.gameName || ev.visual?.displayName || structuredPrefix);
    const customName = existing?.name || evName;
    if (!customName || sharedGame(customName)) continue;
    if (!existing && !hasHostOrGeneric && !categoryMatchesActivityName(record.category, customName)
        && !(record.changes || []).some(row => categoryMatchesActivityName(row?.category, customName))) {
      continue;
    }
    const looked = lookupCustomArtwork(customName);
    const imageId = existing?.imageId || evImageId || looked?.imageId || '';
    if (!imageId && !existing) continue;
    return {
      ...record,
      ...(record.gameName ? {} : { gameName: customName }),
      _planArtwork: { name: customName, imageId, fromDayPlanOnly: !existing && !hasMatchingCategory }
    };
  }
  return record;
}

export function normalizeVisual(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('INVALID_VISUAL');
  const content = raw.content || 'auto', type = raw.type || 'auto', accent = raw.accent || 'auto', imageId = raw.imageId || '';
  if (raw.displayName !== undefined && typeof raw.displayName !== 'string') throw new Error('INVALID_VISUAL');
  const displayName = (raw.displayName || '').trim();
  if ((content !== 'auto' && !CONTENT[content]) || !TYPES[type] || !ACCENTS[accent] || typeof imageId !== 'string' ||
      displayName.length > 160 || (imageId && !IMAGE_ID.test(imageId))) throw new Error('INVALID_VISUAL');
  return {content,type,accent,imageId,...(displayName ? {displayName} : {})};
}
function tournamentContent(item) {
  const title = item.title || '';
  if (/^talk$/i.test((item.category || '').trim())) return null;
  // A player's gameplay or discussion about a league is not a tournament broadcast.
  if (/내전|솔랭|듀오|랭크|플레이(?:\s|$)|이야기|썰/.test(title) && !/같이보기|따로보기|중계|watch\s*party/i.test(title)) return null;
  const lolContext=/league of legends|리그\s*오브\s*레전드|\bLoL\b/i.test(title+' '+(item.category || ''));
  if (/롤드컵/.test(title) || lolContext && /월드\s*챔피언십|\bWorlds\b/i.test(title)) return 'worlds';
  if (/\bLCK(?:WatchParty)?\b/i.test(title)) return 'lck';
  return null;
}
function inferContent(item) {
  const title = item.title || '', category = item.category || '';
  // Explicit titles take priority over stale platform categories; raw categories stay intact.
  const text = title + ' ' + category;
  if (/^talk$/i.test(category.trim())) return 'talk';
  const tournament = tournamentContent(item);
  if (tournament) return tournament;
  const custom = matchedCustomArtworkForItem(item);
  if (custom && !isTalkCategory(category) && (
    isHostOrGenericCategory(category)
    || categoryMatchesActivityName(category, custom.name)
    || (!item.endAt)
    || (!custom.fromDayPlanOnly && Boolean(item.activityTitle || item.gameName || custom._titleMatchedCustom))
  )) {
    return 'game';
  }
  const measured = categoryContent(category);
  if (measured && measured !== 'game' && item.historySource === 'chhez') return measured;
  const game = sharedGameForItem(item);
  if (game) return game;
  if (/양궁/.test(title)) return 'archery';
  if (/배구/.test(title)) return 'volleyball';
  if (/(?:^|\s)롤(?:\s|$)|LoL/i.test(title)) return 'lol';
  if (/오버워치|\boverwatch\b/i.test(title)) return 'overwatch';
  if (/에반게리온|evangelion/i.test(text)) return 'eva';
  if (/구스\s*구스|goose/i.test(title)) return 'goose';
  if (/메이플|maple/i.test(title)) return 'maple';
  if (/야구|야알못/.test(title)) return 'baseball';
  if (/축구/.test(title)) return 'football';
  if (/양궁|아시안게임/.test(title) && !/롤|LoL/i.test(title)) return 'sports';
  if (/광고/.test(title)) return 'ad';
  if (/league of legends|리그 오브 레전드|LoL|롤 (?:결승|준결승)/i.test(text)) return 'lol';
  if (/오버워치|\boverwatch\b/i.test(text)) return 'overwatch';
  if (/메이플|maple/i.test(text)) return 'maple';
  if (/명조|wuthering/i.test(text)) return 'waves';
  if (/goose|구스\s*구스/i.test(text)) return 'goose';
  if (/dead by daylight|데드 바이|데바데/i.test(text)) return 'dbd';
  if (/bomban|봄바나|밤바나/i.test(text)) return 'banana';
  if (/섯다/.test(text)) return 'cards';
  if (/축구/.test(category)) return 'football';
  if (/아시안게임/.test(category)) return 'sports';
  if (/talk|토크|소통/i.test(category)) return 'talk';
  return measured || 'game';
}
export const usesGenericGameArtwork = visual => visual.image === ASSETS+'game.svg';

function coverName(record) {
  return record.visual?.displayName?.replace(/\s+외\s+\d+종$/u,'').trim();
}

export function visualFor(item, privateImages = false) {
  const visual = normalizeVisual(item.visual), history = recordHistoryFor(item);
  const totals = new Map();
  history.forEach((row,index)=>{
    const end=history[index+1]?.at || item.endAt;
    const duration=Math.max(0,Math.min(Date.parse(item.endAt),Date.parse(end))-Math.max(Date.parse(item.startAt),Date.parse(row.at)));
    const identity=row.content==='game' ? row.content+':'+(row.gameName||row.customArtwork?.name||row.category||'') : row.content;
    const total=totals.get(identity) || {...row,duration:0};
    total.duration+=duration;totals.set(identity,total);
  });
  const ranked=[...totals.values()].sort((a,b)=>b.duration-a.duration);
  const cover=visual.content==='auto' && (coverName(item) || item.coverCategory);
  const selectedSegment=cover && ranked.find(row=>row.duration>0 && (row.category===cover || CONTENT[row.content]?.label===cover));
  const primary=selectedSegment || ranked[0];
  const customCandidate = !primary ? matchedCustomArtworkForItem(item) : null;
  const allowCustom = customCandidate && (
    !item.endAt
    || isHostOrGenericCategory(item.category)
    || (!isTalkCategory(item.category) && (
      categoryMatchesActivityName(item.category, customCandidate.name)
      || (!customCandidate.fromDayPlanOnly && Boolean(item.activityTitle || item.gameName || customCandidate._titleMatchedCustom))
    ))
  );
  const itemCustom = allowCustom ? customCandidate : null;
  const planName = (!item.endAt ? item.gameName : null) || primary?.gameName || primary?.customArtwork?.name || itemCustom?.name || null;
  const planArtwork = (planName ? (primary?.customArtwork || (itemCustom?.imageId ? itemCustom : null) || lookupCustomArtwork(planName) || sharedGameArtwork(planName)) : null);
  const plannedGame = planName ? sharedGame(planName) || 'game' : (!item.endAt && visual.content==='game' && item.date
    ? visual.imageId ? sharedGameByImage(visual.imageId) : sharedGameForItem(item) : null);
  const selected = visual.content==='auto'
    ? primary?.content || (!item.endAt && sharedGameByImage(visual.imageId)) || plannedGame || inferContent(item)
    : visual.content==='game' && plannedGame ? plannedGame : visual.content;
  // Older entries selected the broad LoL category for both play and watch parties.
  let key = selected;
  if (selected==='lol' && visual.type!=='game') {
    if (primary) {
      if (['lol','lck','worlds'].includes(primary.content)) key=primary.content;
    } else key=tournamentContent(item) || selected;
  }
  const content = CONTENT[key];
  const category=visual.content==='auto' ? (primary?.category ?? item.category) : item.category;
  const registeredArtwork = key==='game' ? (lookupCustomArtwork(planName || category) || publishedGameArtwork.get(gameArtworkKey(planName || category))) : null;
  let type = visual.type;
  if (type === 'auto') type = /같이보기/.test(item.title) ? 'watch' : /합방|with\./i.test(item.title) ? 'collab' :
    ['lck','worlds','football','baseball','sports','archery','volleyball'].includes(key) || /중계/.test(item.title) ? 'relay' :
    key === 'ad' || ((content.artwork || registeredArtwork || planName) && /광고/.test(item.title)) ? 'ad' : key === 'talk' ? 'talk' : 'game';
  if (visual.type==='auto' && key==='lol' && /WatchParty|\bvs\b|결승|준결승|국대|국가대표|아시안게임/i.test(item.title)) type='relay';
  const label = visual.displayName || (key==='game' && (planName || registeredArtwork?.name)) || (key==='game' && item.date && !item.endAt && item.title ? item.title :
    key==='game' && visual.content==='auto' && category && category!=='종합 게임' ? category : content.label);
  const imageId=visual.imageId || selectedSegment?.visual?.imageId || (key==='game' ? (planArtwork?.imageId || registeredArtwork?.imageId) : '') || content.artwork?.imageId;
  return {key,label,...(key==='game' && item.endAt ? {category:category||''} : {}),
    ...(visual.displayName ? {displayName:visual.displayName} : {}),type:TYPES[type],tone:visual.accent === 'auto' ? content.tone : visual.accent,
    image:imageId ? (typeof location!=='undefined'&&/\/(?:period|timeline|studio|meet)\//.test(location.pathname)?'../images/':'./images/') + imageId : ASSETS + content.image};
}

const CATEGORY_CONTENT = new Map(Object.entries({
  'talk':'talk','리그 오브 레전드':'lol','메이플스토리':'maple','명조:워더링 웨이브':'waves',
  '구스 구스 덕':'goose','데드 바이 데이라이트':'dbd','봄바나나!':'banana','축구':'football',
  '한게임 섯다&맞고':'cards','완더버그':'wanderburg','덤 웨이즈 투 빌드':'dumbbuild',
  '빌스 머스트 비 페이드':'bills','애니모':'aniimo','요트 다이스':'yacht',
  '스타크래프트 : 리마스터':'starcraft','스타크래프트2':'starcraft','디피컬트':'difficult','종합 게임':'game'
}).map(([name, key]) => [normalizedGameName(name), key]));
const categoryContent = name => CATEGORY_CONTENT.get(normalizedGameName(name));
export function recordHistoryFor(record) {
  const override = recordCustomOverride(record);
  const rows = record.changes || [];
  let overrideIndices = null;
  if (override && rows.length) {
    const eligible = rows.map(row => {
      const explicit = row.visual?.content && row.visual.content!=='auto' ? row.visual.content : null;
      if (explicit || isTalkCategory(row.category)) return false;
      const builtInTourn = tournamentContent(row);
      if (builtInTourn && !(override.imageId && categoryMatchesActivityName(row.category, override.name))) return false;
      return true;
    });
    const tier1 = new Set();
    const tier2 = new Set();
    rows.forEach((row, idx) => {
      if (!eligible[idx]) return;
      if (categoryMatchesActivityName(row.category, override.name)) tier1.add(idx);
      else if (isHostOrGenericCategory(row.category)) tier2.add(idx);
    });
    if (tier1.size) {
      overrideIndices = tier1;
    } else if (tier2.size) {
      overrideIndices = tier2;
    } else if (override.confirmedByActivityOrTitle) {
      const distinctGames = new Set();
      rows.forEach((row, idx) => {
        if (!eligible[idx]) return;
        const gid = sharedGame(row.category) || categoryContent(row.category) || normalizedGameName(row.category);
        if (gid) distinctGames.add(gid);
      });
      if (distinctGames.size <= 1) {
        overrideIndices = new Set(rows.map((_, idx) => idx).filter(idx => eligible[idx]));
      }
    }
  }
  return rows.map((row, idx)=>{
    const explicit = row.visual?.content && row.visual.content!=='auto' ? row.visual.content : null;
    // A sponsor tag or another game's name in the stream title describes the
    // segment. It cannot change its measured category or split its duration.
    const category = row.category?.trim();
    const observed = record.historySource === 'chhez' && category && !isHostOrGenericCategory(category)
      && !/^(?:미분류|기타|unknown)$/iu.test(category);
    const customForRow = overrideIndices?.has(idx) && (!observed || categoryMatchesActivityName(category, override.name))
      ? override : null;
    if (observed && !explicit && !customForRow) {
      const content = isTalkCategory(category) ? 'talk' : categoryContent(category) || sharedGame(category) || 'game';
      return {...row, content};
    }
    const rowItem = customForRow ? {...row, gameName: row.gameName || customForRow.name, _planArtwork: customForRow} : row;
    const selected=explicit || (!customForRow && tournamentContent(rowItem)) || (!customForRow && categoryContent(row.category)) || inferContent(rowItem);
    return {
      ...row,
      ...(customForRow ? {gameName: customForRow.name, customArtwork: customForRow} : {}),
      content:selected==='lol' && row.visual?.type!=='game' ? tournamentContent(rowItem) || selected : selected
    };
  });
}
export function recordSegmentVisual(record,row,recordVisual = visualFor(record),privateImages = false) {
  const segment={
    title:row.title,
    category:row.category,
    ...(row.gameName ? {gameName:row.gameName} : {}),
    ...(row.customArtwork ? {_planArtwork:row.customArtwork} : {}),
    visual:{content:row.content,type:row.visual?.type}
  };
  const visual=visualFor(segment,privateImages);
  const shared=CONTENT[row.content].artwork;
  // Only a poster for the same game may carry over to a segment of a single source record.
  const rowEffectiveName = row.gameName || row.customArtwork?.name || row.category;
  const recordEffectiveName = recordVisual.label || recordVisual.category;
  const sameLegacyCategory=recordVisual.key==='game' && rowEffectiveName && rowEffectiveName!=='종합 게임' &&
    (rowEffectiveName===recordVisual.category || rowEffectiveName===recordEffectiveName) && (row.content==='game' || shared);
  const sameSharedGame=recordVisual.key===row.content && shared;
  const matchesRecordArtwork=record.visual?.imageId && !(record.sourceRecordCount>1) &&
    (sameLegacyCategory || sameSharedGame);
  const preferredImage=row.visual?.imageId
    ? visualFor({...segment,visual:{...segment.visual,imageId:row.visual.imageId}},privateImages).image
    : matchesRecordArtwork ? recordVisual.image : null;
  const label = row.content==='game' ? (row.gameName || row.customArtwork?.name || row.category || visual.label) : visual.label;
  return {...visual,label,preferredImage};
}

export function recordContents(record) {
  const history=recordHistoryFor(record), result=[];
  const representative=visualFor(record);
  for(const row of history) {
    const rowIdentityName = row.gameName || row.customArtwork?.name || row.category;
    if(result.at(-1)?.key===row.content && (row.content!=='game'||result.at(-1)?.category===rowIdentityName)) continue;
    const visual=recordSegmentVisual(record,row,representative);
    const label=row.content==='game'
      ? (row.gameName || row.customArtwork?.name || (row.category && row.category!=='종합 게임' ? row.category : visual.label))
      : row.visual?.displayName || CONTENT[row.content].label;
    result.push({key:row.content,label,
      category:rowIdentityName,image:visual.preferredImage || visual.image,at:row.at,title:row.title});
  }
  if(!result.length)result.push({...representative,at:record.startAt,title:record.title});
  return result;
}

export function recordOverview(records, dayEvents = []) {
  const resolvedRecords = Array.isArray(dayEvents) && dayEvents.length
    ? records.map(r => enrichRecordWithDayPlan(r, dayEvents))
    : records;
  const stats=new Map(),contents=new Map(),representatives=new Map(),covers=new Set(),manualCovers=new Set();
  for(const record of resolvedRecords) {
    for(const row of recordContents(record)){const identity=row.key==='game'?row.key+':'+(row.category||record.category||''):row.key;if(!contents.has(identity))contents.set(identity,row);}
    const history=recordHistoryFor(record);
    const forced=record.visual?.content && record.visual.content!=='auto';
    const points=history.length && !forced ? history : [{at:record.startAt,content:visualFor(record).key,category:record.category,gameName:record.gameName,customArtwork:record._planArtwork}];
    points.forEach((row,index)=>{
      const visual=visualFor({
        category:row.category,
        ...(row.gameName ? {gameName:row.gameName} : {}),
        ...(row.customArtwork ? {_planArtwork:row.customArtwork} : {}),
        visual:{content:row.content,imageId:row.visual?.imageId}
      });
      const duration=Math.max(0,Math.min(Date.parse(record.endAt),Date.parse(points[index+1]?.at||record.endAt))-Math.max(Date.parse(record.startAt),Date.parse(row.at)));
      const category=visual.key==='game' ? (row.gameName||row.customArtwork?.name||row.category||'') : undefined;
      const identity=category===undefined ? visual.key : visual.key+':'+category;
      const stat=stats.get(identity)||{...visual,...(category===undefined?{}:{category}),
        label:category&&category!=='종합 게임'?category:visual.label,duration:0};
      stat.duration+=duration;stats.set(identity,stat);
      if (duration > 0 && row.category) {
        if (record.coverCategory === row.category) covers.add(stat);
        const name=coverName(record);
        if (name && (name===row.category || name===stat.label)) manualCovers.add(stat);
      }
      // Rank the full day by game, then choose the recording contributing the most time to that game.
      if (!representatives.has(stat)) representatives.set(stat,new Map());
      const perRecord=representatives.get(stat);
      perRecord.set(record,(perRecord.get(record)||0)+duration);
    });
  }
  // A cover selects a measured segment. It cannot change durations or the segment list.
  const preferred=manualCovers.size ? manualCovers : covers;
  const primary=preferred.size===1 ? [...preferred][0] : [...stats.values()].sort((a,b)=>b.duration-a.duration)[0];
  const matchesPrimary=record=>{
    if (manualCovers.has(primary) && representatives.get(primary)?.has(record) &&
        coverName(record)===primary.label) return true;
    const visual=visualFor(record.visual?.displayName ? {...record, visual:{...record.visual, displayName:''}} : record);
    return visual.key===primary?.key && (visual.category===primary.category || (visual.key==='game' && visual.label===primary.label));
  };
  const custom=resolvedRecords.find(record=>record.visual?.imageId && matchesPrimary(record));
  if (custom) {
    // A record poster must not replace the selected segment with the longest game.
    const poster=visualFor(custom);
    primary.image=poster.image;
    if (custom.visual.accent && custom.visual.accent!=='auto') primary.tone=poster.tone;
  }
  const named=resolvedRecords.find(record=>record.visual?.displayName && matchesPrimary(record));
  if(named){const visual=visualFor(named);primary.label=visual.label;primary.displayName=visual.displayName;}
  const ranked=representatives.get(primary);
  const primaryRecord=ranked && [...ranked].sort((a,b)=>b[1]-a[1])[0]?.[0];
  // A list of games without per-game times does not identify a cover or the longest game.
  const games=primaryRecord?.reviewedGameNames;
  const manual=primaryRecord?.visual;
  if (games?.length>1 && !primaryRecord.changes?.length && !manual?.imageId && !manual?.displayName &&
      (!manual?.content || manual.content==='auto')) {
    const displayName=games[0]+' 외 '+(games.length-1)+'종';
    Object.assign(primary,{key:'game',label:displayName,displayName,image:ASSETS+CONTENT.game.image,tone:CONTENT.game.tone});
  }
  return {primary,primaryRecord,contents:[...contents.values()],count:resolvedRecords.length};
}
