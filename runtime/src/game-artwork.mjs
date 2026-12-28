import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { importWorkspaceImage, MAX_STUDIO_IMAGE_BYTES } from './image-store.mjs';
import { hashWithdrawnKey } from './store.mjs';

// Same sources and trust checks as CHAMCHAM's steam-thumbnails.mjs. This client
// stores public game artwork in the workspace. It has no publishing credentials.
const CATEGORIES = 'https://api.chzzk.naver.com/service/v1/categories/';
const SHOP = 'https://store.steampowered.com/api/';
const gameId = /^[A-Za-z0-9][A-Za-z0-9_]{0,117}$/;
const normalize = s => typeof s === 'string' ? s.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ') : '';

const nonGameCategories = new Set([
  'etc','sports','종합 게임','기타','talk','unknown','미분류','토크','소통','드라마','음악','음악/노래',
  '먹방','먹방/쿡방','그림/아트','야구','보드 게임','애니메이션','영화','동계 올림픽',
]);

// Validate punctuation before sending the original public label. Allow a Korean
// word pair within a longer title. A bare slash pair looks like a relative path.
function searchableCategory(name) {
  if (name.length > 80 || !/\p{L}/u.test(name) || /\d{2,4}[- ]?\d{3,4}[- ]?\d{4}/.test(name)) return false;
  if (name.includes('/') && !name.includes(' ')) return false;
  const words = name.replace(/(?<=\p{Script=Hangul})\/(?=\p{Script=Hangul})/u, ' ')
    .replace(/(?<=\p{L})\. (?=\p{L})/gu, ' ')
    .replace(/(?<=\p{L}) *· *(?=\p{L})/gu, ' ');
  return /^[\p{L}\p{N}][\p{L}\p{N} :!'&+()_-]+$/u.test(words);
}

// Only these local codes go into reports, never a request URL or response body.
class ArtworkError extends Error {}

async function readPublic(url, {request, signal, blocked}, image = false) {
  const origin = new URL(url).origin;
  if (blocked.has(origin)) throw new ArtworkError(blocked.get(origin));
  signal.throwIfAborted();
  const limit = image ? MAX_STUDIO_IMAGE_BYTES : 1_000_000;
  const res = await request(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]), redirect: 'error', credentials: 'omit',
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if ([401,403,429].includes(res.status)) blocked.set(origin,res.status===429 ? 'rateLimited' : 'accessDenied');
  const type = res.headers.get('content-type')?.split(';')[0].trim();
  if (!res.ok || res.redirected || Number(res.headers.get('content-length')) > limit ||
      !(image ? /^image\/(?:jpeg|png|webp)$/.test(type) : type === 'application/json')) {
    await res.body?.cancel();
    throw new ArtworkError(blocked.get(origin) || (res.status===404 ? 'notFound' : 'invalidResponse'));
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new ArtworkError('invalidResponse');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  return image ? bytes : JSON.parse(bytes.toString('utf8'));
}

// The public list is ranked by live viewers. Adjacent pages can repeat the cursor row.
async function liveGames(targets, opts) {
  const missing = new Set([...targets.values()].filter(item => !item.ids.size).map(item=>normalize(item.name)));
  const games = new Map(), visited = new Set();
  let query = 'size=50';
  // Low-audience games are often beyond the first 200 rows. Reserve
  // most of the artwork budget for fetching and verifying images.
  const signal = AbortSignal.any([opts.signal,AbortSignal.timeout(5000)]);
  for (let page=0; page<12 && !visited.has(query) && !signal.aborted; page++) {
    visited.add(query);
    const data = await readPublic(CATEGORIES + 'live?' + query, {...opts,signal}).catch(()=>null);
    const rows = data?.content?.data;
    if (!Array.isArray(rows) || rows.length>50) break;
    for (const row of rows) {
      if (row?.categoryType !== 'GAME' || typeof row.categoryId!=='string' || !gameId.test(row.categoryId)) continue;
      const key = normalize(row.categoryValue);
      games.set(key+'\n'+row.categoryId,row);
      missing.delete(key);
    }
    const next = data.content.page?.next;
    if (!missing.size || typeof next?.categoryId!=='string' || !gameId.test(next.categoryId) ||
        ![next.concurrentUserCount,next.openLiveCount].every(n=>Number.isSafeInteger(n) && n>=0)) break;
    query = new URLSearchParams({size:50, concurrentUserCount:next.concurrentUserCount,
      openLiveCount:next.openLiveCount, categoryId:next.categoryId}).toString();
  }
  return [...games.values()];
}

function poster(row, name) {
  if (row?.categoryType !== 'GAME' || normalize(row.categoryValue) !== normalize(name)) return;
  const url = URL.parse(row.posterImageUrl);
  if (!url || url.username || url.password || url.hash) return;
  if (url.origin === 'https://nng-phinf.pstatic.net') return url;
  if (url.origin === 'https://ssl.pstatic.net' && !url.search && typeof row.categoryId==='string' && gameId.test(row.categoryId) &&
      url.pathname === '/static/nng/glive/icon/category_poster_' + row.categoryId + '.png') return url;
}

// Only CHZZK's paired, official GAME fields can supply the English title.
// Short abbreviations, malformed slugs and arbitrary workspace aliases cannot.
function englishTitle(id) {
  return typeof id==='string' && /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/.test(id) &&
    id.replace(/[^a-z]/gi,'').length>=4 ? id.replaceAll('_',' ') : '';
}

async function steamHeader(name, categoryId, options) {
  // Compare complete catalogues. An app ID shared by locales is one match.
  const terms = ['l=koreana&cc=KR','l=koreana&cc=US','l=english&cc=US'];
  const english = englishTitle(categoryId);
  const names = new Map([[normalize(name),name]]);
  if (english && normalize(english)!==normalize(name)) names.set(normalize(english),english);
  const found = new Map();
  let id;
  for (const term of names.values()) {
    for (const catalogue of terms) {
      const query = new URLSearchParams({term}) + '&' + catalogue;
      const result = await readPublic(SHOP + 'storesearch/?' + query, options);
      if (!Array.isArray(result?.items) || result.items.length>10 || result.total !== result.items.length) {
        throw new ArtworkError('incompleteSearch');
      }
      for (const row of result.items) {
        const label = normalize(row?.name);
        if (!label || typeof row?.type!=='string' || (row.type==='app' && (!Number.isSafeInteger(row.id) || row.id<1))) {
          throw new ArtworkError('invalidResponse');
        }
        if (row.type!=='app' || !names.has(label)) continue;
        if (id && id!==row.id) throw new ArtworkError('ambiguous');
        id = row.id;
        if (!found.has(label)) found.set(label,catalogue);
      }
    }
  }
  if (!id) throw new ArtworkError('noExactMatch');
  async function details(catalogue, expected) {
    const detail = (await readPublic(SHOP + 'appdetails/?appids=' + id + '&' + catalogue, options))?.[id];
    const app = detail?.data;
    if (detail?.success!==true || app?.type!=='game' || app.steam_appid!==id || !expected.has(normalize(app.name))) {
      throw new ArtworkError('identityMismatch');
    }
    return app;
  }
  const direct = found.get(normalize(name));
  // An English-only listing can use the English title in Korea too, but an
  // explicitly different Korean name is a conflict even with a matching ID.
  let app;
  if (direct) app = await details(direct,new Set([normalize(name)]));
  if (names.size>1 && found.has(normalize(english))) {
    const original = await details(terms[2],new Set([normalize(english)]));
    if (!direct) await details(terms[0],names);
    app ??= original;
  }
  const url = URL.parse(app.header_image);
  const prefix = '/store_item_assets/steam/apps/' + id + '/';
  if (!['https://shared.akamai.steamstatic.com','https://shared.fastly.steamstatic.com'].includes(url?.origin) ||
      url.username || url.password || url.hash || !url.pathname.startsWith(prefix) ||
      !/^(?:[a-f0-9]+\/)?header(?:_[a-z]+)?\.jpg$/.test(url.pathname.slice(prefix.length))) throw new ArtworkError('invalidPoster');
  return url;
}

function restrictedVideo(video) {
  return video.isPrivate || video.isUnlisted || video.isMemberOnly || video.membersOnly || video.blindType || video.adult;
}

// Older archives predate categoryId. Every fallback must identify its own
// public recording and agree with the archived channel and category.
async function recordingCategory(videoId, name, opts) {
  const {content} = await readPublic('https://api.chzzk.naver.com/service/v2/videos/' + videoId, opts);
  if (String(content?.videoNo) !== videoId || content.channel?.channelId !== opts.channelId ||
      restrictedVideo(content) || content.categoryType !== 'GAME' || normalize(content.videoCategoryValue) !== normalize(name) ||
      typeof content.videoCategory !== 'string' || !gameId.test(content.videoCategory)) {
    throw new ArtworkError('identityMismatch');
  }
  return content.videoCategory;
}

// The live ranking omits games nobody is currently streaming. Public video
// search can supply a category ID hint, never an image or a title to display.
// findCover verifies both fields again with the official GAME detail.
async function searchCategory(name, opts) {
  const query = new URLSearchParams({keyword:name, offset:0, size:20});
  let rows;
  try {
    const data = await readPublic('https://api.chzzk.naver.com/service/v1/search/videos?' + query, opts);
    rows = data?.content?.data;
  } catch (error) {
    if (opts.signal.aborted || opts.blocked.has(new URL(CATEGORIES).origin)) throw error;
    return; // Optional discovery unavailable. Preserve the existing exact store lookup.
  }
  if (!Array.isArray(rows) || rows.length > 20) return;
  const videos = rows.map(row => row?.video).filter(v => v && !restrictedVideo(v) && v.categoryType === 'GAME' &&
    typeof v.videoCategory === 'string' && gameId.test(v.videoCategory));
  const label = normalize(name);
  const id = videos.find(v => normalize(v.videoCategoryValue) === label)?.videoCategory;
  if (id && videos.some(v => (v.videoCategory === id) !== (normalize(v.videoCategoryValue) === label))) {
    throw new ArtworkError('ambiguous');
  }
  return id;
}

async function findCover(item, live, opts) {
  const rows = live.filter(r => normalize(r.categoryValue) === normalize(item.name));
  // Public history may carry the English ID as a title even without a VOD.
  const reverse = item.publicTransition && !item.ids.size
    ? live.filter(r=>normalize(englishTitle(r.categoryId))===normalize(item.name) && normalize(r.categoryValue))
    : [];
  if (reverse.length>1 || (reverse.length && rows.length && rows[0].categoryId!==reverse[0].categoryId)) {
    throw new ArtworkError('ambiguous');
  }
  if (item.ids.size > 1 || rows.length > 1) throw new ArtworkError('ambiguous');
  let verifiedId = [...item.ids][0];
  const [first, alternate] = item.videoIds;
  if (!verifiedId && !rows.length && first) {
    try {
      verifiedId = await recordingCategory(first, item.name, opts);
    } catch (error) {
      // Only a missing recording permits a second source. Prefer a public
      // transition over probing another old recording.
      if (!(error instanceof ArtworkError) || error.message !== 'notFound' || opts.signal.aborted) throw error;
      if (!item.publicTransition) {
        if (!alternate) throw error;
        verifiedId = await recordingCategory(alternate, item.name, opts);
      }
    }
  }
  // An exact public category outranks a bundled alias, which may abbreviate a different edition.
  if (!verifiedId && !rows.length && !reverse.length && item.publicTransition) {
    verifiedId = await searchCategory(item.name, opts);
  }
  const id = verifiedId || (!rows.length && (reverse[0]?.categoryId || item.aliasId));
  const localized = reverse[0]?.categoryValue || item.name;
  let pairedId = rows[0]?.categoryId;
  // The localized label and ID must identify each other in both directions.
  const expectedId = id || pairedId;
  if (expectedId && live.some(row=>{
    const sameId = row.categoryId===expectedId;
    const sameLabel = normalize(row.categoryValue)===normalize(localized);
    return sameId!==sameLabel;
  })) throw new ArtworkError('identityMismatch');
  let url = poster(rows[0], item.name);
  if (rows[0]?.posterImageUrl && !url) throw new ArtworkError('invalidPoster');
  if (!url && id) {
    const hintOnly = !verifiedId && !rows.length && !reverse.length;
    let info;
    try {
      info = (await readPublic(CATEGORIES + 'GAME/' + id + '/info', opts))?.content;
    } catch (error) {
      if (!hintOnly || !(error instanceof ArtworkError) || error.message!=='notFound') throw error;
    }
    if (info?.categoryId === id && info.categoryType === 'GAME' && normalize(info.categoryValue) === normalize(localized)) {
      pairedId = id;
      url = poster(info, localized);
      if (!url && info.posterImageUrl) throw new ArtworkError('invalidPoster');
    } else if (!hintOnly || !item.publicTransition) throw new ArtworkError('identityMismatch');
  }
  if (url) return {url, source:'chzzk'};
  return {url:await steamHeader(localized, pairedId, opts), source:'steam'};
}

export async function collectGameArtwork(store, {from, end, channelId, viewer, aliasGroups = [], request = fetch,
  signal = AbortSignal.timeout(25000), limit = 48}) {
  const db = store.sqlite;
  const imagesDir = store.paths?.webDir ? join(store.paths.webDir, 'images') : '';
  const existing = new Set(
    db.prepare('SELECT game_key, image_id FROM schedule_game_artwork')
      .all()
      .filter((r) => r.image_id && (!imagesDir || existsSync(join(imagesDir, r.image_id))))
      .map((r) => r.game_key),
  );
  const targets = new Map();
  const stats = {chzzk:0, steam:0, skipped:0, unavailable:0, reasons:{}};
  // Only categories from public recordings and imported public transitions. Exclude
  // private Studio titles, LLM guesses, locked rows and the user's own image choices.
  const hashes = new Set(db.prepare('SELECT key_hash FROM cva_dayline_withdrawn_hashes').all().map(r=>r.key_hash));
  const records = db.prepare(`SELECT b.source,b.record_id,b.start_at,b.ended_ms,b.local_date,b.category,b.details_json,v.metadata_json,v.playback_status,v.match_status
    FROM broadcast_records b LEFT JOIN dayline_archive_videos v ON b.source='chzzk_vod' AND v.platform='chzzk'
      AND v.video_id=b.record_id AND v.channel_id=?
    WHERE b.local_date BETWEEN ? AND ?
      AND (b.source='chzzk_vod' AND v.playback_status IN ('playable','restricted') OR
           b.source='collector')
      AND NOT EXISTS (SELECT 1 FROM dayline_curations c WHERE (c.manager_locked OR c.withdrawn OR c.curation_source='manager')
        AND c.broadcast_key IN ('chzzk:'||b.record_id,'record:'||b.source||':'||b.record_id,json_extract(b.details_json,'$.broadcastId')))
      AND NOT EXISTS (SELECT 1 FROM cva_dayline_availability_state a WHERE a.availability_status='withdrawn'
        AND a.video_key='chzzk:'||b.record_id)
    ORDER BY b.local_date DESC,b.record_id`).all(channelId,from,end);
  const namesById = new Map();
  for (const rec of records) {
    const meta = JSON.parse(rec.metadata_json || '{}');
    const details = JSON.parse(rec.details_json || '{}');
    const id = rec.record_id;
    if (meta.withdrawn || meta.managerLocked || details.withdrawn || details.managerLocked ||
        [id,'chzzk:'+id,rec.source+':'+id,'record:'+rec.source+':'+id,details.broadcastId]
          .some(key=>key && hashes.has(hashWithdrawnKey(key)))) continue;
    const known = typeof meta.categoryId === 'string' && gameId.test(meta.categoryId) && viewer.normalizeGameName(meta.category);
    if (known) {
      const names = namesById.get(meta.categoryId) || new Set();
      names.add(known);
      namesById.set(meta.categoryId,names);
    }
    // Only observed public category fields may supply a search term. Ignore local
    // CSV, Studio edits, titles, private notes and guesses, even with a plausible name.
    const publicHistory = details.historySource==='chhez' && /^\d{1,32}$/.test(details.historyStreamId || '');
    const publicCollector = rec.source==='collector' && !details.historySource;
    const changes = (publicHistory || publicCollector || (rec.source==='chzzk_vod' && !details.historySource)) &&
      Array.isArray(details.changes) ? details.changes : [];
    for (const point of [null,...changes]) {
      if (point && (point.visual || !(Date.parse(point.at)>=Date.parse(rec.start_at) && Date.parse(point.at)<rec.ended_ms))) continue;
      const name = viewer.normalizeGameName(point ? point.category : (meta.category || rec.category));
      const key = viewer.gameArtworkKey(name);
      if (!key || existing.has(key) || nonGameCategories.has(key) || /(?:월드컵|아시안게임)$/u.test(key)) continue;
      const visual = viewer.visualFor({category:name});
      if (viewer.CONTENT[visual.key]?.image !== 'game.svg') continue;
      const item = targets.get(key) || {key,name,ids:new Set(),days:new Set(),latest:rec.local_date,videoIds:[]};
      if (!point && known) item.ids.add(meta.categoryId);
      if (!point && !known && item.videoIds.length < 2 && rec.source==='chzzk_vod' && /^\d{1,20}$/.test(id) &&
          rec.playback_status==='playable' && rec.match_status==='verified_broadcast' && !restrictedVideo(meta) &&
          meta.platform==='chzzk' && meta.videoId===id && meta.channelId===channelId &&
          meta.playbackStatus==='playable' && meta.matchStatus==='verified_broadcast') item.videoIds.push(id);
      if (point && (publicHistory || publicCollector || rec.source==='chzzk_vod') && searchableCategory(name)) item.publicTransition = true;
      item.days.add(rec.local_date);
      targets.set(key,item);
    }
  }
  // The same verified game may use the English ID in transitions and its
  // localized name on the VOD. Confirm the localized name again before saving.
  for (const [id,names] of namesById) {
    const item = targets.get(viewer.gameArtworkKey(id.replaceAll('_',' ')));
    if (!item?.publicTransition || names.size!==1) continue;
    item.ids.add(id);
    item.localized = [...names][0];
  }
  // A bundled alias is a lookup hint only. Never replace observed IDs, query a
  // nickname as a game title or choose between conflicting alias IDs.
  const hints = new Map();
  const labels = Object.values(viewer.CONTENT).map(c=>[c.label,c.aliases || []]);
  for (const [label,aliases] of [...labels,...aliasGroups]) {
    const item = targets.get(viewer.gameArtworkKey(label));
    if (!item || item.ids.size || normalize(item.name)!==normalize(label)) continue;
    for (const alias of aliases) {
      const id = alias.replaceAll(' ', '_');
      if (!gameId.test(id)) continue;
      const prior = hints.get(item);
      if (prior === undefined) hints.set(item,id);
      else if (prior && prior.toLowerCase()!==id.toLowerCase()) hints.set(item,null);
    }
  }
  for (const [item,id] of hints) if (id) item.aliasId=id;
  if (!targets.size) return stats;
  const opts = {request,signal,channelId,blocked:new Map()};
  const live = await liveGames(targets,opts);
  const active = new Set(live.map(r=>normalize(r.categoryValue)));
  const known = item=>Number(item.ids.size>0 || !!item.aliasId || active.has(normalize(item.name)));
  const current = item=>Number(item.latest.slice(0,7)===end.slice(0,7));
  const queue = [...targets.values()].filter(item=>item.ids.size<=1 && (known(item) || item.publicTransition || item.videoIds.length))
    .sort((a,b)=>known(b)-known(a) || current(b)-current(a) || b.days.size-a.days.size || b.latest.localeCompare(a.latest)).slice(0,limit);
  stats.skipped = targets.size - queue.length;
  const pending = new Map();
  async function load(item) {
    let asset,bytes;
    try {
      asset = await findCover(item,live,opts);
      bytes = await readPublic(asset.url,opts,true);
    } catch (error) {
      if (error instanceof ArtworkError) return {reason:error.message};
      return {reason:signal.aborted || error?.name==='TimeoutError' ? 'timeout' : 'requestFailed'};
    }
    try {
      const {imageId} = await importWorkspaceImage(store.paths.root,store.DB,bytes,{preserveUnpublished:true});
      return {source:asset.source,imageId};
    } catch (error) {
      if (!/^INVALID_IMAGE_/.test(error.message)) throw error;
      return {reason:'invalidImage'};
    }
  }
  const add = db.prepare('INSERT INTO schedule_game_artwork(game_key,game_name,image_id) VALUES (?,?,?) ON CONFLICT(game_key) DO UPDATE SET game_name=excluded.game_name, image_id=excluded.image_id');
  async function worker() {
    while (queue.length && !signal.aborted) {
      const item = queue.shift();
      const name = item.localized || item.name;
      const key = JSON.stringify([normalize(name),...item.ids]);
      if (!pending.has(key)) pending.set(key,load({...item,name}));
      const asset = await pending.get(key);
      if (asset.reason) {
        stats.unavailable++;
        stats.reasons[asset.reason] = (stats.reasons[asset.reason] || 0) + 1;
      } else if (!asset.imageId) stats.skipped++;
      else stats[asset.source] += add.run(item.key,item.name,asset.imageId).changes;
    }
  }
  await Promise.all([worker(),worker(),worker()]);
  stats.skipped += queue.length;
  return stats;
}

