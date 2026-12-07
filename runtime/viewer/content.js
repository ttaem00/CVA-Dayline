const ASSETS = './assets/';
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
const publishedGameArtwork = new Map();
const artworkLoads = new Map();
export function normalizeGameName(value) {
  if (typeof value!=='string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return '';
  const name=value.normalize('NFKC').trim().replace(/\s+/gu,' ');
  return name.length<=120 && /[\p{L}\p{N}]/u.test(name) &&
    !/^(?:방송|게임|종합 게임|기타|휴방|합방|같이보기|광고|광고 방송|소통|토크|미정|talk|game|unknown)$/iu.test(name) ? name : '';
}
export const gameArtworkKey = value => normalizeGameName(value).toLowerCase();
export function setPublishedGameArtwork(games) {
  if (!Array.isArray(games)) return false;
  for (const game of games) {
    const {name,imageId}=game || {};
    const key=gameArtworkKey(name);
    if (key && typeof imageId==='string' && IMAGE_ID.test(imageId)) {
      publishedGameArtwork.set(key,{name,imageId,sourceUrl:'/images/'+imageId});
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
  const game = sharedGameForItem(item);
  if (game) return game;
  if (publishedGameArtwork.has(gameArtworkKey(item.gameName || category))) return 'game';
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
  return 'game';
}
export const usesGenericGameArtwork = visual => visual.image === ASSETS+'game.svg';

export function visualFor(item, privateImages = false) {
  const visual = normalizeVisual(item.visual), history = recordHistoryFor(item);
  const totals = new Map();
  history.forEach((row,index)=>{
    const end=history[index+1]?.at || item.endAt;
    const duration=Math.max(0,Math.min(Date.parse(item.endAt),Date.parse(end))-Math.max(Date.parse(item.startAt),Date.parse(row.at)));
    const identity=row.content==='game' ? row.content+':'+(row.category||'') : row.content;
    const total=totals.get(identity) || {...row,duration:0};
    total.duration+=duration;totals.set(identity,total);
  });
  const primary=[...totals.values()].sort((a,b)=>b.duration-a.duration)[0];
  const planName = !item.endAt ? item.gameName : null;
  const planArtwork = planName ? sharedGameArtwork(planName) : null;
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
  const registeredArtwork = key==='game' ? publishedGameArtwork.get(gameArtworkKey(planName || category)) : null;
  let type = visual.type;
  if (type === 'auto') type = /같이보기/.test(item.title) ? 'watch' : /합방|with\./i.test(item.title) ? 'collab' :
    ['lck','worlds','football','baseball','sports','archery','volleyball'].includes(key) || /중계/.test(item.title) ? 'relay' :
    key === 'ad' || ((content.artwork || registeredArtwork || planName) && /광고/.test(item.title)) ? 'ad' : key === 'talk' ? 'talk' : 'game';
  if (visual.type==='auto' && key==='lol' && /WatchParty|\bvs\b|결승|준결승|국대|국가대표|아시안게임/i.test(item.title)) type='relay';
  const label = visual.displayName || registeredArtwork?.name || (key==='game' && planName) || (key==='game' && item.date && !item.endAt && item.title ? item.title :
    key==='game' && visual.content==='auto' && category && category!=='종합 게임' ? category : content.label);
  const imageId=visual.imageId || planArtwork?.imageId || content.artwork?.imageId || registeredArtwork?.imageId;
  return {key,label,...(key==='game' && item.endAt ? {category:category||''} : {}),
    ...(visual.displayName ? {displayName:visual.displayName} : {}),type:TYPES[type],tone:visual.accent === 'auto' ? content.tone : visual.accent,
    image:imageId ? './' + (privateImages ? 'admin/api/images/' : 'images/') + imageId : ASSETS + content.image};
}

const CATEGORY_CONTENT = {
  'talk':'talk','리그 오브 레전드':'lol','메이플스토리':'maple','명조:워더링 웨이브':'waves',
  '구스 구스 덕':'goose','데드 바이 데이라이트':'dbd','봄바나나!':'banana','축구':'football',
  '한게임 섯다&맞고':'cards','완더버그':'wanderburg','덤 웨이즈 투 빌드':'dumbbuild',
  '빌스 머스트 비 페이드':'bills','애니모':'aniimo','요트 다이스':'yacht',
  '스타크래프트 : 리마스터':'starcraft','스타크래프트2':'starcraft','디피컬트':'difficult','종합 게임':'game'
};
export function recordHistoryFor(record) {
  return (record.changes || []).map(row=>{
    const selected=row.visual?.content && row.visual.content!=='auto' ? row.visual.content : tournamentContent(row) || CATEGORY_CONTENT[row.category] || inferContent(row);
    return {...row,content:selected==='lol' && row.visual?.type!=='game' ? tournamentContent(row) || selected : selected};
  });
}
export function recordSegmentVisual(record,row,recordVisual = visualFor(record),privateImages = false) {
  const segment={title:row.title,category:row.category,visual:{content:row.content,type:row.visual?.type}};
  const visual=visualFor(segment,privateImages);
  const shared=CONTENT[row.content].artwork;
  // Only a poster for the same game may carry over to a segment of a single source record.
  const sameLegacyCategory=recordVisual.key==='game' && row.category && row.category!=='종합 게임' &&
    row.category===recordVisual.category && (row.content==='game' || shared);
  const sameSharedGame=recordVisual.key===row.content && shared;
  const matchesRecordArtwork=record.visual?.imageId && !(record.sourceRecordCount>1) &&
    (sameLegacyCategory || sameSharedGame);
  const preferredImage=row.visual?.imageId
    ? visualFor({...segment,visual:{...segment.visual,imageId:row.visual.imageId}},privateImages).image
    : matchesRecordArtwork ? recordVisual.image : null;
  return {...visual,label:row.content==='game' && row.category ? row.category : visual.label,preferredImage};
}

export function recordContents(record) {
  const history=recordHistoryFor(record), result=[];
  const representative=visualFor(record);
  for(const row of history) {
    if(result.at(-1)?.key===row.content && (row.content!=='game'||result.at(-1)?.category===row.category)) continue;
    const visual=recordSegmentVisual(record,row,representative);
    const label=row.content==='game' && row.category && row.category!=='종합 게임'
      ? row.category : row.visual?.displayName || CONTENT[row.content].label;
    result.push({key:row.content,label,
      category:row.category,image:visual.preferredImage || visual.image,at:row.at,title:row.title});
  }
  if(!result.length)result.push({...representative,at:record.startAt,title:record.title});
  return result;
}

export function recordOverview(records) {
  const stats=new Map(),contents=new Map();
  for(const record of records) {
    for(const row of recordContents(record)){const identity=row.key==='game'?row.key+':'+(row.category||record.category||''):row.key;if(!contents.has(identity))contents.set(identity,row);}
    const history=recordHistoryFor(record);
    const forced=record.visual?.content && record.visual.content!=='auto';
    const points=history.length && !forced ? history : [{at:record.startAt,content:visualFor(record).key,category:record.category}];
    points.forEach((row,index)=>{
      const visual=visualFor({category:row.category,visual:{content:row.content}});
      const duration=Math.max(0,Math.min(Date.parse(record.endAt),Date.parse(points[index+1]?.at||record.endAt))-Math.max(Date.parse(record.startAt),Date.parse(row.at)));
      const category=visual.key==='game' ? row.category||'' : undefined;
      const identity=category===undefined ? visual.key : visual.key+':'+category;
      const stat=stats.get(identity)||{...visual,...(category===undefined?{}:{category}),
        label:category&&category!=='종합 게임'?category:visual.label,duration:0};
      stat.duration+=duration;stats.set(identity,stat);
    });
  }
  const primary=[...stats.values()].sort((a,b)=>b.duration-a.duration)[0];
  const matchesPrimary=record=>{
    const visual=visualFor(record);
    return visual.key===primary?.key && visual.category===primary.category;
  };
  const custom=records.find(record=>record.visual?.imageId && matchesPrimary(record));
  if(custom)Object.assign(primary,visualFor(custom));
  const named=records.find(record=>record.visual?.displayName && matchesPrimary(record));
  if(named){const visual=visualFor(named);primary.label=visual.label;primary.displayName=visual.displayName;}
  return {primary,contents:[...contents.values()],count:records.length};
}
