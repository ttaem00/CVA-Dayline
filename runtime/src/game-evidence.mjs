import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { broadcastChanges } from './activity-extractor.mjs';
import { extractTitleDateCandidates, isOffStreamReplayTitle } from './vodmatch-vtt.mjs';

const indexPath = paths => join(paths.stateDir, 'replay-titles.json');
const normalized = s => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

// Public playlist dates are approximate. Titles may help a reviewer, but a
// listing alone must never create a video, a broadcast or a replay link.
export async function saveReplayTitles(paths, channelId, entries, { partial = false } = {}) {
  const titles = [];
  for (const row of entries) {
    if (!channelId || row?.channelId !== channelId || row.isShort || row.fromShortsTab || !/^[\w-]{11}$/.test(row.videoId)) continue;
    if (!row.title || typeof row.title !== 'string' || isOffStreamReplayTitle(row.title)) continue;
    const item = { videoId: row.videoId, title: row.title.slice(0, 180) };
    if (Number.isSafeInteger(row.durationSeconds) && row.durationSeconds > 0 && row.title.length <= 180) {
      item.durationSeconds = row.durationSeconds;
    }
    titles.push(item);
  }
  if (!channelId) return;
  const file = indexPath(paths);
  // A partial tab can seed a new workspace. It must never truncate a fuller scan.
  if (partial) {
    if (titles.length) {
      try { await writeFile(file, JSON.stringify({ channelId, titles }), {flag:'wx'}); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    return;
  }
  const tmp = file + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify({ channelId, titles }));
  await rename(tmp, file);
}

export const isVerifiedGame = source => source.kind === 'edit' || source.kind === 'replay';
const isBroadcastTitle = source => source.kind === 'chzzkTitle' || source.kind === 'historyTitle' || source.kind === 'replayTitle';
export const isReviewableKey = key => /^(?:chzzk:[0-9]+|record:collector:history_\d+|record:youtube_replay:[\w-]{11}(?:_p\d+)?)$/.test(key);
const historyKey = /^record:collector:history_\d+$/;

// Reuse the review packet's evidence ID field. A scoped record key cannot
// collide with a YouTube ID or be used to construct a replay URL.
function addBroadcastTitles(record, add) {
  const key = record.broadcastKey;
  const history = historyKey.test(key);
  if ((!history && !/^chzzk:[0-9]+$/.test(key)) || record.category || record.managerLocked || record.withdrawn) return;
  const titles = new Set();
  const cite = (videoId, kind, value) => {
    if (typeof value !== 'string') return;
    const title = value.trim().slice(0, 180);
    if (!title || titles.has(title)) return;
    titles.add(title);
    add(key, { videoId, kind, title });
  };
  cite(key, history ? 'historyTitle' : 'chzzkTitle', record.title);
  for (const change of (record.titleChanges ?? record.changes ?? []).slice(0, 32)) {
    if (Number.isSafeInteger(change.startOffsetSec) && change.startOffsetSec >= 0) {
      cite(key + '@' + change.startOffsetSec, 'historyTitle', change.title);
    }
  }
}

export async function gameEvidence(store, paths, streamer, records) {
  const byKey = new Map(), series = [], singleDay = new Map(), datesByKey = new Map();
  const add = (key, signal) => {
    if (!key) return;
    if (!byKey.has(key)) byKey.set(key, new Map());
    byKey.get(key).set(signal.videoId, signal);
  };
  for (const r of records) {
    addBroadcastTitles(r, add);
    datesByKey.set(r.broadcastKey, r.date);
    singleDay.set(r.date, singleDay.has(r.date) ? null : r.broadcastKey);
  }
  const replayChannel = streamer?.youtubeVodChannelId;
  let listing;
  if (replayChannel && paths) {
    try {
      listing = JSON.parse(await readFile(indexPath(paths), 'utf8'));
      // A partial tab may retain the previous title index. Do not use titles
      // of videos subsequently removed from public playback as review evidence.
      const catalog = await readFile(join(paths.stateDir,'youtube-catalog.json'),'utf8')
        .catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (catalog && Array.isArray(listing?.titles)) {
        const {checks} = JSON.parse(catalog);
        listing.titles = listing.titles.filter(row => {
          const held = checks?.[replayChannel + '/' + row?.videoId];
          return !held?.unavailable && !held?.absentSince;
        });
      }
    }
    // An incomplete optional index must not hide verified DB links.
    catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
      listing = null;
    }
  }
  const seen = new Set(), blocked = new Set();
  const rows = store.sqlite.prepare(
    "SELECT v.video_id, v.channel_id, v.video_kind, v.title, v.playback_status, v.match_status, json_extract(v.metadata_json,'$.withdrawn') AS withdrawn," +
    " json_extract(v.metadata_json,'$.matchProof') AS matchProof," +
    " json_extract(v.metadata_json,'$.description') AS description," +
    " date(json_extract(v.metadata_json,'$.actualStartTime'),'+9 hours') AS replayStartDate," +
    " r.relation, r.evidence, r.local_date FROM dayline_archive_videos v LEFT JOIN dayline_archive_relations r" +
    " ON v.platform = r.platform AND v.video_id = r.video_id AND r.relation IN ('broadcast_replay','broadcast_edit')" +
    " WHERE v.platform = 'youtube'"
  ).all();
  for (const row of rows) {
    const videoId = row.video_id;
    seen.add(videoId);
    // A replay may be the broadcast itself. Its explicit date establishes
    // identity only. A title quote is still just a hint, rechecked on read.
    const key = 'record:youtube_replay:' + videoId;
    const originalDay = row.evidence === 'explicit_official_replay_date' ||
      (row.evidence === 'youtube_actual_start_time' && row.replayStartDate === row.local_date);
    if (row.match_status === 'verified_broadcast' && row.video_kind === 'youtube_full_replay' &&
        row.relation === 'broadcast_replay' && originalDay &&
        replayChannel && row.channel_id === replayChannel && datesByKey.get(key) === row.local_date &&
        !row.withdrawn && row.playback_status === 'playable' && row.title && !isOffStreamReplayTitle(row.title)) {
      add(key, { videoId: key, title: row.title.slice(0, 180), kind: 'replayTitle' });
    }
    if (!row.withdrawn && row.playback_status === 'playable' && row.title && !isOffStreamReplayTitle(row.title) &&
        row.relation === 'broadcast_replay' && row.video_kind === 'youtube_full_replay' &&
        row.match_status === 'inferred' && ['llm_assist_high', 'llm_reconstructed_broadcast'].includes(row.matchProof)) {
      const targets = [...String(row.evidence || '').matchAll(/target:([^\s,;]+)/g)].map(m => m[1]);
      const targetKey = targets.length === 1 ? targets[0] : '';
      if (targetKey && datesByKey.get(targetKey) === row.local_date) {
        add(targetKey, { videoId, title: row.title.slice(0, 180), kind: 'hostReplay' });
      }
    }
    if (row.withdrawn || row.playback_status !== 'playable' || row.match_status !== 'verified' || !row.title) {
      blocked.add(videoId);
      continue;
    }
    const title = row.title.slice(0, 180);
    if (row.relation === 'broadcast_edit' && row.channel_id === streamer?.youtubeChannelId) {
      const ids = new Set([...String(row.description || '').matchAll(/https?:\/\/(?:www\.)?chzzk\.naver\.com\/video\/(\d+)\b/g)]
        .map(m => 'chzzk:' + m[1]));
      const targets = [...String(row.evidence || '').matchAll(/target:([^\s,;]+)/g)].map(m => m[1]);
      const key = targets.length ? (targets.length === 1 && targets[0]) : (ids.size === 1 && [...ids][0]);
      if (key && ids.has(key) && datesByKey.get(key) === row.local_date) {
        add(key, { videoId, title, kind: 'edit' });
      }
    } else if (row.relation === 'broadcast_replay' && row.channel_id === replayChannel) {
      const targets = String(row.evidence || '').match(/target:(?:chzzk:[0-9]+|record:collector:history_\d+)/g) || [];
      const key = targets.length === 1 && targets[0].slice(7);
      if (key && datesByKey.get(key) === row.local_date) add(key, { videoId, title, kind: 'replay' });
    }
  }
  const datedReplays = new Map();
  if (listing?.channelId && listing.channelId === replayChannel && Array.isArray(listing.titles)) {
    for (const video of listing.titles) {
      if (!/^[\w-]{11}$/.test(video?.videoId) || typeof video.title !== 'string' || isOffStreamReplayTitle(video.title)) continue;
      const { videoId, title } = video;
      if (blocked.has(videoId)) continue;
      // Episode names can show a campaign exists, never which day a chapter aired.
      if (series.length < 80 && /(?:\d+\s*(?:화|장|챕터)|엔딩|캠페인|\b(?:episode|chapter)\s*\d+)/i.test(title)) series.push(title);
      const dates = extractTitleDateCandidates(title, null);
      if (dates.length !== 1) continue;
      const key = singleDay.get(dates[0]);
      if (!key) continue;
      // A split or competing upload makes the duration comparison ambiguous.
      datedReplays.set(key, datedReplays.has(key) ? null : video);
      if (!seen.has(videoId)) add(key, { videoId, title, kind: 'datedTitle' });
    }
  }
  return { byKey, series, datedReplays };
}

export function reviewedCover(value, changes) {
  // A calendar cover is a presentation choice, never a replacement category.
  if (!Array.isArray(changes) || typeof value !== 'string' || !value.trim() || value.length > 120) return;
  const choices = new Set(changes.filter(r => Number.isSafeInteger(r?.startOffsetSec)
    && r.startOffsetSec >= 0 && r.category && !/^(?:talk|unknown|미분류|기타|종합 게임)$/iu.test(r.category)).map(r => r.category));
  if (choices.size > 1 && choices.has(value)) return value;
}

// Model-selected names must be quotes from evidence attached to this broadcast.
// Only store category membership. Do not invent timestamps or a primary game.
export function reviewedGames(proposal, evidence, streamerName) {
  const games = new Map();
  if (!Array.isArray(proposal) || !evidence) return [];
  for (const item of proposal) {
    const source = evidence.get(item?.videoId);
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const key = normalized(name);
    if (!source || key.length < 2 || name.length > 60 || key === normalized(streamerName || '') ||
        /^(?:[\d./:-]+(?:부|회|화|편|일|월|년|시|분)?|(?:방송)?(?:공지|안내|다시보기)|오늘|생방송|풀영상|종합게임)$/u.test(key) ||
        /[\r\n<>]|https?:\/\//i.test(name) || !normalized(source.title).includes(key)) continue;
    if (isBroadcastTitle(source) && (nonPlayTitle(source.title) || /^(?:방송|게임|플레이|시작|엔딩|도전|합방|잡담|소통|저챗|테스트|justchatting)$/u.test(key))) continue;
    if (!games.has(key) || (!isVerifiedGame(games.get(key)) && isVerifiedGame(source))) {
      games.set(key, { name, videoId: item.videoId, kind: source.kind });
    }
    if (games.size === 8) break;
  }
  return [...games.values()];
}

// Non-game programmes have their own labels and never enter the game taxonomy.
// Require a clue in the broadcast title or in a still-linked, verified replay.
const types = new Map([
  ['watch', ['같이 보기', /같이\s*보|동시\s*시청|관전|쇼케이스|게임쇼|중계|watch\s*party/iu]],
  ['test', ['테스트 방송', /테스트|시험\s*방송|\btest(?:ing)?\b/iu]],
  ['chat', ['소통', /저챗|소통|생존\s*신고|잡담|just chatting/iu]],
  ['notice', ['방송 공지', /방송\s*공지|공지\s*방송|휴방\s*(?:안내|공지)/u]],
  ['wait', ['대기 방송', /시작\s*전|대기/u]],
]);

function nonPlayTitle(title) {
  for (const [, pattern] of types.values()) if (pattern.test(title)) return true;
  return /예고편|트레일러|리액션|언박싱|감상회|\b(?:trailer|unboxing)\b/iu.test(title);
}

export function supportedType(kind, title, evidence) {
  const rule = types.get(kind);
  if (!rule) return '';
  if (rule[1].test(title)) return rule[0];
  for (const source of evidence?.values() ?? []) {
    if ((source.kind === 'replay' || source.kind === 'historyTitle') && rule[1].test(source.title)) return rule[0];
  }
  return '';
}

// A reviewed title is not a link. Only offer a labelled hint for one full,
// unsplit VOD matching one long replay on its start date. Use the same 75%
// duration signal as VODMatch, rejecting uploads longer than the broadcast.
function inferReplayGames(row, replay, hints, aliases) {
  if (!replay || row.sameDayCount !== 1 || row.parts !== 1 || row.vodDate !== row.date ||
      Date.parse(row.startAt) !== Date.parse(row.sessionOpenAt) ||
      Date.parse(row.endAt) - Date.parse(row.startAt) !== row.vodSeconds * 1000) return;
  const seconds = replay.durationSeconds;
  if (!Number.isSafeInteger(seconds) || seconds < 1800 || seconds < row.vodSeconds * 0.75 || seconds > row.vodSeconds) return;
  if (!/(?:다시\s*보기|풀\s*영상|풀\s*버전|\b(?:vod|full replay)\b)/iu.test(replay.title) ||
      /(?:\d+\s*부(?![가-힣])|상편|하편|전편|후편|\bpart\s*\d+|하이라이트|모음집|편집본|몰아보기)/iu.test(replay.title) ||
      types.get('watch')[1].test(replay.title)) return;
  const games = new Set();
  for (const hint of hints) {
    if (hint.kind === 'datedTitle' && hint.videoId === replay.videoId) games.add(aliases.get(normalized(hint.name)) || hint.name);
  }
  if (games.size) return { games: [...games], videoId: replay.videoId, basis: 'dated_replay_duration' };
}

// Project verified proposals into the existing CHAMCHAM field at read time.
// Manager categories win. A removed link must never leave a permanent game tag.
export async function withReviewedGames(store, pack) {
  if (!pack?.curation) return pack;
  const records = store.sqlite.prepare(`
    SELECT c.broadcast_key AS broadcastKey, b.local_date AS date, b.category, b.title, b.start_at AS startAt, b.end_at AS endAt,
           CASE WHEN json_type(b.details_json,'$.changes')='array' THEN json_extract(b.details_json,'$.changes') END AS history,
           (SELECT count(*) FROM broadcast_records other WHERE other.local_date=b.local_date AND other.source='chzzk_vod') AS sameDayCount,
           json_extract(v.metadata_json,'$.sessionOpenAt') AS sessionOpenAt,
           json_extract(v.metadata_json,'$.durationSeconds') AS vodSeconds,
           json_extract(v.metadata_json,'$.verifiedBroadcastDate') AS vodDate,
           json_extract(v.metadata_json,'$.partCount') AS parts,
           json_extract(c.llm_proposal_json,'$.gameHints') AS hints,
           json_extract(c.llm_proposal_json,'$.coverCategory') AS cover,
           json_extract(c.llm_proposal_json,'$.contentType') AS kind,
           json_extract(c.llm_proposal_json,'$.reviewedGames') AS games
    FROM dayline_curations c JOIN broadcast_records b
      ON c.broadcast_key = CASE
        WHEN b.source='chzzk_vod' THEN 'chzzk:' || b.record_id
        WHEN b.source='youtube_replay' THEN 'record:youtube_replay:' || b.record_id
        WHEN b.source='collector' AND b.record_id GLOB 'history_[0-9]*' THEN 'record:collector:' || b.record_id END
    LEFT JOIN dayline_archive_videos v ON b.source='chzzk_vod' AND v.platform='chzzk' AND v.video_id=b.record_id
      AND v.channel_id=c.channel_id AND v.playback_status='playable' AND v.match_status='verified_broadcast'
      AND NOT COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)
    WHERE c.channel_id=? AND c.withdrawn=0 AND c.manager_locked=0
      AND NOT COALESCE(json_extract(b.details_json,'$.managerLocked'),0)
      AND NOT COALESCE(json_extract(b.details_json,'$.withdrawn'),0)
      AND (json_type(c.llm_proposal_json,'$.coverCategory')='text' OR (COALESCE(b.category,'')='' AND (
        json_array_length(c.llm_proposal_json,'$.reviewedGames')>0 OR json_array_length(c.llm_proposal_json,'$.gameHints')>0
        OR json_extract(c.llm_proposal_json,'$.contentType') IS NOT NULL)))`
  ).all(pack.streamer.channelId);
  if (!records.length) return pack;
  for (const row of records) {
    if (row.history) row.changes = broadcastChanges({ start_at: row.startAt, end_at: row.endAt }, { changes: JSON.parse(row.history) });
  }
  const paths = records.some(row => row.hints?.includes('datedTitle') || row.games?.includes('datedTitle')) ? store.paths : null;
  const { byKey, datedReplays } = await gameEvidence(store, paths, pack.streamer, records);
  const categories = { ...pack.curation.explicitVodCategories };
  const programmeLabels = {}, coverCategories = {};
  const inferredVodCategories = {};
  const aliases = new Map();
  for (const entry of pack.taxonomy?.categoryAliasAdditions || []) {
    if (!Array.isArray(entry) || !Array.isArray(entry[1]) || typeof entry[0] !== 'string') continue;
    for (const name of entry[1]) if (typeof name === 'string') aliases.set(normalized(name), entry[0]);
  }
  for (const row of records) {
    const id = row.broadcastKey.replace(/^chzzk:/, '');
    const cover = reviewedCover(row.cover, row.changes);
    if (cover) coverCategories[id] = cover;
    if (row.category || Object.hasOwn(categories, id)) continue;
    const sources = byKey.get(row.broadcastKey);
    const prior = JSON.parse(row.games) || [];
    const pending = JSON.parse(row.hints) || [];
    // Older packs stored both types in reviewedGames. A removed verified
    // relation must not silently return as an inferred game.
    const guesses = reviewedGames([...pending, ...prior.filter(g => g.kind === 'datedTitle')], sources, pack.streamer.name);
    const confirmed = reviewedGames(prior, sources, pack.streamer.name).filter(isVerifiedGame);
    // A hint can become usable if the exact video later acquires a verified link.
    if (!confirmed.length) confirmed.push(...guesses.filter(isVerifiedGame));
    if (confirmed.length) {
      categories[id] = confirmed.map(g => g.name);
      continue;
    }
    const label = supportedType(row.kind, row.title, sources);
    if (label) programmeLabels[id] = label;
    else {
      const inferred = inferReplayGames(row, datedReplays.get(row.broadcastKey), guesses, aliases);
      if (inferred) inferredVodCategories[id] = inferred;
      else {
        const names = new Set();
        for (const hint of guesses) {
          if (isBroadcastTitle(hint)) names.add(aliases.get(normalized(hint.name)) || hint.name);
        }
        if (names.size) inferredVodCategories[id] = { games: [...names], basis: 'broadcast_title' };
      }
    }
  }
  return { ...pack, coverCategories, programmeLabels, inferredVodCategories, curation: { ...pack.curation, explicitVodCategories: categories } };
}

export function recordGameLabel(record, details, pack, visual) {
  const id = record.source === 'chzzk_vod' ? record.id : 'record:' + record.source + ':' + record.id;
  if (record.source !== 'chzzk_vod' && !isReviewableKey(id)) return {};
  if (details?.managerLocked || details?.gameName || details?.withdrawn) return {};
  const coverCategory = pack?.coverCategories?.[id];
  if (coverCategory && !visual?.displayName && !visual?.imageId && (!visual?.content || visual.content === 'auto')) {
    return { coverCategory };
  }
  if (record.category) return {};
  const label = pack?.programmeLabels?.[id];
  if (label && visual && !visual.displayName) return { visual: { ...visual, displayName: label } };
  const games = record.source === 'chzzk_vod' && pack?.curation?.explicitVodCategories?.[id];
  if (Array.isArray(games) && games.length) {
    return { category: games.join(' · '), ...(games.length > 1 ? { reviewedGameNames: games } : {}) };
  }
  const gameInference = pack?.inferredVodCategories?.[id];
  if (!gameInference?.games?.length) return {};
  const [first, ...rest] = gameInference.games;
  const displayName = '추정 · ' + first + (rest.length ? ' 외 ' + rest.length + '개' : '');
  return visual?.displayName ? { gameInference } : { gameInference, visual: { ...visual, displayName } };
}
