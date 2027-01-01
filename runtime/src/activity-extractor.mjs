import {
  activityMentionOnly, attachExactActivityReplays, collectDeterministicActivityMemberships, normActivityToken,
} from '../engine/activity-memberships.mjs';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSharedEngine } from './deps.mjs';
import { writeChannelPackFiles } from './init.mjs';
import { resolveWorkspacePaths } from './store.mjs';

const KO_WORD_START = '(?<![가-힣A-Za-z0-9])';
const KO_WORD_END = '(?![가-힣A-Za-z0-9])';
const VALID_ACTIVITY_TYPES = new Set(['tournament', 'server', 'collab', 'event', 'story', 'watchparty']);
const GENERIC_BRACKET_RE = /^(?:\d{2,4}[.\-/]\d{1,2}[.\-/]\d{1,2}|다시보기|풀영상|하이라이트|핫클립|클립|공지|예고|티저|쇼츠|shorts|녹화|편집|재업|full|vod|\d+\s*[부화장편]?|day\s*\d+|live|생방(?:송)?)$/i;
// Keep deterministic tournament classification free of literal "월드컵" and tournament brand enumerations; host-LLM curation judges worldcup/watchparty/cup semantics.
const TOURNAMENT_RE = /대회|(?<![가-힣A-Za-z])컵(?![가-힣])|[가-힣A-Za-z]{2,}컵|리그|챔피언십|멸망전|토너먼트|결승|본선/i;
const isTournamentText = (text = '') => {
  const s = String(text || '');
  if (!s || /월드컵/.test(s.replace(/\s+/g, ''))) {
    const stripped = s.replace(/(?:[가-힣A-Za-z0-9]+\s*)?월드컵/gi, ' ');
    return TOURNAMENT_RE.test(stripped);
  }
  return TOURNAMENT_RE.test(s);
};
const SERVER_RE = /서버|\bserver\b/i;
const COLLAB_RE = /\bw\.\s*[가-힣A-Za-z0-9_]|(?:\bwith\s+[가-힣A-Za-z0-9_])|합방|내전|스크림|시참|듀오|스쿼드|어셈블/i;
const SPECTATING_RE = /입중계|같이\s*보기|관전|시청(?!자)|중계/i;
const PRACTICE_RE = /스크림|연습(?:경기|전|방송)?/;
const SHARED_WORLD_RE = /입주|길드|거점전|역할극|롤플레[이잉]|\bRP\b/i;
const gameKey = name => String(name || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const NON_GAME_CATEGORIES = new Set([
  'talk', '소통', '저챗', '저스트채팅', 'Just Chatting', '미분류', 'unclassified',
  '종합', '종합 게임', '종합게임', '기타',
  '음악/노래', '음악', '노래', '싱크룸', 'syncroom',
  '그림/아트', '아트', '과학/기술', '먹방', '요리', '쿡방', '야외방송', '여행', '일상',
  '운동/건강', '운세/타로', '독서', '공부', '예비군', 'asmr', '라디오', '시사/교양',
  '스포츠', '축구', '야구', '농구', '배구', '골프', '테니스', '격투기', 'f1',
  '애니메이션', '영화', '드라마', '예능', '같이보기',
  '올림픽', '동계올림픽', '하계올림픽', '아시안게임',
].map(gameKey));
const SPORTS_TOURNAMENT_CAT_RE = /(?:^|\s)(?:동계|하계)?\s*올림픽|\d{4}\s*아시안\s*게임|^아시안\s*게임$|(?:FIFA|북중미|카타르|\d{4})[^가-힣A-Za-z0-9]*.*월드컵|^월드컵$/i;
const isNonPlayableCategory = (rawCat = '') => {
  const trimmed = String(rawCat || '').trim();
  const gk = gameKey(trimmed);
  return !trimmed || !gk || NON_GAME_CATEGORIES.has(gk) || SPORTS_TOURNAMENT_CAT_RE.test(trimmed);
};

// Earlier auto-extractions used the generated id as the only subtype marker.
export function isStoryActivity(activityId, sourceIds) {
  return Array.isArray(sourceIds) && !sourceIds.includes('watchparty')
    && (sourceIds.includes('story') || (sourceIds.includes('auto_extracted') && /^story-/.test(activityId)));
}

// An episode number alone can refer to a server, a card count or a watch party.
// A dated chapter can extend a nearby confirmed campaign, never establish one.
function campaignCue(title) {
  if (!title || SPECTATING_RE.test(title) || SERVER_RE.test(title) || COLLAB_RE.test(title)
      || /롤플레[이잉]|역할극|\bRP\b|대회|토너먼트|예고편|리액션|티저|광고|후원|기부|홍보|리뷰|감상|정리|요약|이벤트|뽑기|카드\s*\d+\s*장/i.test(title)) return '';
  const story = /(?<![가-힣A-Za-z0-9])(?:메인\s*)?(?:스토리|캠페인|본편|메인\s*퀘스트)(?![가-힣A-Za-z])/i;
  const progress = /\d+\s*(?:화|장|막|챕터|회차)|시작|진행|도전|플레이|클리어|엔딩|마지막 장|결말|이어하기|달리|달려|정주행/;
  if ((story.test(title) && progress.test(title)) || /\d+\s*장\s*\d+\s*막/.test(title)) return 'anchor';
  return /\d+\s*(?:장|막)\s*(?:시작|진행|도전|마무리|클리어|엔딩|달리|달려|부터)/.test(title) ? 'continuation' : '';
}

export function broadcastChanges(record, details) {
  if (!Array.isArray(details?.changes)) return [];
  const start = Date.parse(record.start_at);
  const end = Date.parse(record.end_at);
  return details.changes.map(change => {
    const elapsed = (Date.parse(change?.at) - start) / 1000;
    const seconds = change?.startOffsetSec ?? elapsed;
    const within = Number.isFinite(seconds) && seconds >= 0
      && (!change?.at || (elapsed >= 0 && (!Number.isFinite(end) || elapsed * 1000 < end - start)))
      && (!Number.isFinite(end - start) || seconds * 1000 < end - start);
    return {
      category: String(change?.category || ''),
      title: String(change?.title || ''),
      ...(change?.at ? { at: change.at } : {}),
      startOffsetSec: within ? Math.floor(seconds) : null,
      durationSec: change?.durationSec ?? null,
    };
  });
}

// A title change in the same shared world is not a new game. A second
// program must have a timed, independently identifiable play segment.
function sharedProgram(title) {
  return SERVER_RE.test(title) || SHARED_WORLD_RE.test(title) || SPECTATING_RE.test(title)
    || isTournamentText(title) || COLLAB_RE.test(title);
}

export function allowsCampaignPart(broadcast, part, linked = false) {
  const category = gameKey(part?.category);
  if (isNonPlayableCategory(part?.category)) return false;
  const shared = [broadcast, ...(broadcast.changes || [])].filter(p => sharedProgram(p.title));
  if (!linked && !shared.length) return true;
  if (shared.some(p => gameKey(p.category) === category)) return false;
  const start = part.startOffsetSec ?? part.startSeconds;
  const end = part.endSeconds;
  const duration = broadcast.durationSec;
  return (shared.length > 0 || (Boolean(broadcast.category) && category !== gameKey(broadcast.category)))
    && Number.isFinite(start) && start > 0 && start < duration
    && (end == null || (Number.isFinite(end) && end > start && end <= duration))
    && !sharedProgram(part.title) && !!campaignCue(String(part.title || ''));
}

// The model can identify a quest in dialogue without a keyword in the
// stream title. Bare IDs, overlapping categories and attendance alone cannot.
export function campaignGames(broadcast, linked, evidence = '') {
  const games = new Set();
  for (const part of [broadcast, ...broadcast.changes]) {
    if (!allowsCampaignPart(broadcast, part, linked) || sharedProgram(part.title)) continue;
    if (campaignCue(part.title) || (part === broadcast && evidence.trim())) games.add(gameKey(part.category));
  }
  return games;
}

function makeActivityId(prefix, canonicalKey) {
  const ascii = String(canonicalKey || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const digest = createHash('sha1').update(String(canonicalKey || ''), 'utf8').digest('hex').slice(0, 6);
  return `${prefix}-${ascii ? `${ascii}-` : ''}${digest}`;
}

function cleanBracketTag(raw, streamerNames = []) {
  let t = String(raw || '').trim();
  if (!t || t.length < 2 || t.length > 36) return '';
  for (const sn of streamerNames) {
    if (sn && t.toLowerCase() === sn.toLowerCase()) return '';
  }
  if (GENERIC_BRACKET_RE.test(t)) return '';
  t = t
    .replace(/\s*[:\-|]\s*(?:\d+\s*(?:일차|화|부|경기|강|회차)|day\s*\d+|#?\d+)$/i, '')
    .replace(/\s+(?:1일차|2일차|3일차|마지막날|예선|본선|결승|드래프트|팀편성)$/i, '')
    .trim();
  if (!t || t.length < 2 || GENERIC_BRACKET_RE.test(t)) return '';
  return t;
}

function extractParenthesizedPartners(title = '') {
  const partners = [];
  for (const m of String(title || '').matchAll(/\(([^()]{3,60})\)/g)) {
    const inner = m[1].trim();
    if (/^\d{2,4}[.\-/]\d/.test(inner)) continue;
    const parts = inner.split(/\s*[,·/&]\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 6 && parts.every((p) => /^[가-힣A-Za-z0-9_]{2,10}$/.test(p) && !/^\d+$/.test(p))) {
      partners.push(...parts);
    }
  }
  for (const m of String(title || '').matchAll(/(?:\bw\.|\bwith)\s*([가-힣A-Za-z0-9_]{2,12}(?:\s*[,·/&]\s*[가-힣A-Za-z0-9_]{2,12})*)/gi)) {
    for (const p of m[1].split(/\s*[,·/&]\s*/)) {
      const clean = p.trim();
      if (clean.length >= 2) partners.push(clean);
    }
  }
  return [...new Set(partners)];
}

export function resolveRecordBroadcastKey(row) {
  let details = {};
  try { details = JSON.parse(row.details_json || row.detailsJson || '{}'); } catch { details = {}; }
  if (details.broadcastId) return String(details.broadcastId);
  const id = String(row.record_id || row.id || '');
  if (/^[1-9]\d{0,19}$/.test(id)) return `chzzk:${id}`;
  return `record:${row.source || 'auto'}:${id}`;
}

async function readJsonFileSafe(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

const WORKSPACE_ACTIVITY_LOCKS = new Map();

export async function withActivityLock(workspaceDir, fn) {
  const key = workspaceDir ? resolveWorkspacePaths(workspaceDir).root : '__default__';
  const prev = WORKSPACE_ACTIVITY_LOCKS.get(key) || Promise.resolve();
  let release;
  const current = new Promise((res) => { release = res; });
  const tail = prev.catch(() => {}).then(() => current);
  WORKSPACE_ACTIVITY_LOCKS.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (WORKSPACE_ACTIVITY_LOCKS.get(key) === tail) {
      WORKSPACE_ACTIVITY_LOCKS.delete(key);
    }
  }
}

function assertValidRegexPattern(pattern, label) {
  if (pattern == null || pattern === '') return;
  if (typeof pattern !== 'string') {
    throw new Error(`INVALID_PACK_REGEX:${label}:non_string`);
  }
  try {
    new RegExp(pattern);
  } catch (err) {
    throw new Error(`INVALID_PACK_REGEX:${label}:${err?.message || 'syntax'}`);
  }
}

function validatePackPatchRegexes({ taxonomyPatch = {}, streamerPatch = {} } = {}) {
  for (const [i, p] of (Array.isArray(streamerPatch.channelPrefixPatterns) ? streamerPatch.channelPrefixPatterns : []).entries()) {
    assertValidRegexPattern(p, `streamer.channelPrefixPatterns[${i}]`);
  }
  for (const [i, p] of (Array.isArray(taxonomyPatch.sharedEventHeaderPatterns) ? taxonomyPatch.sharedEventHeaderPatterns : []).entries()) {
    assertValidRegexPattern(p, `taxonomy.sharedEventHeaderPatterns[${i}]`);
  }
  for (const [i, p] of (Array.isArray(taxonomyPatch.watchpartyTitlePatterns) ? taxonomyPatch.watchpartyTitlePatterns : []).entries()) {
    assertValidRegexPattern(p, `taxonomy.watchpartyTitlePatterns[${i}]`);
  }
  for (const [i, rule] of (Array.isArray(taxonomyPatch.customTextCategoryRules) ? taxonomyPatch.customTextCategoryRules : []).entries()) {
    assertValidRegexPattern(rule?.pattern, `taxonomy.customTextCategoryRules[${i}]`);
  }
  for (const [i, pair] of (Array.isArray(taxonomyPatch.clauseEventMatchers) ? taxonomyPatch.clauseEventMatchers : []).entries()) {
    if (Array.isArray(pair)) assertValidRegexPattern(pair[0], `taxonomy.clauseEventMatchers[${i}]`);
  }
  for (const [i, rule] of (Array.isArray(taxonomyPatch.clauseCategoryRules) ? taxonomyPatch.clauseCategoryRules : []).entries()) {
    assertValidRegexPattern(rule?.pattern, `taxonomy.clauseCategoryRules[${i}]`);
  }
  if (taxonomyPatch.extraTalkFallbackPattern !== undefined) {
    assertValidRegexPattern(taxonomyPatch.extraTalkFallbackPattern, 'taxonomy.extraTalkFallbackPattern');
  }
  if (taxonomyPatch.timelineMatchers && typeof taxonomyPatch.timelineMatchers === 'object') {
    for (const [k, v] of Object.entries(taxonomyPatch.timelineMatchers)) {
      if (k.endsWith('Pattern')) assertValidRegexPattern(v, `taxonomy.timelineMatchers.${k}`);
    }
  }
}

export async function syncTaxonomyAndPackFiles(workspaceDir, {
  storyIds = [],
  collabIds = [],
  serverIds = [],
  tournamentIds = [],
  watchpartyIds = [],
  removeIds = [],
  replaceAutoManagedIds = false,
  previousManagedIds = [],
  exclusiveBuckets = false,
  streamerPatch = null,
  taxonomyPatch = null,
  curationPatch = null,
  rootDir = undefined,
} = {}) {
  if (!workspaceDir) return { updated: false };
  const sPatch = streamerPatch && typeof streamerPatch === 'object' ? streamerPatch : {};
  const tPatch = taxonomyPatch && typeof taxonomyPatch === 'object' ? taxonomyPatch : {};
  const cPatch = curationPatch && typeof curationPatch === 'object' ? curationPatch : {};
  validatePackPatchRegexes({ taxonomyPatch: tPatch, streamerPatch: sPatch });

  const paths = resolveWorkspacePaths(workspaceDir);
  const streamer = await readJsonFileSafe(join(paths.channelPackDir, 'streamer.config.json'));
  if (!streamer) return { updated: false };
  const taxonomy = (await readJsonFileSafe(join(paths.channelPackDir, 'taxonomy.json'))) || { schemaVersion: 1 };
  const curation = (await readJsonFileSafe(join(paths.channelPackDir, 'curation-overrides.json'))) || { schemaVersion: 1 };
  const scoringProfile = await readJsonFileSafe(join(paths.channelPackDir, 'scoring-profile.json'));

  const stale = new Set([...removeIds, ...(replaceAutoManagedIds ? previousManagedIds : [])]);
  const liveByBucket = {
    story: new Set(storyIds),
    collab: new Set(collabIds),
    server: new Set(serverIds),
    tournament: new Set(tournamentIds),
    watchparty: new Set(watchpartyIds),
  };
  const allProvided = new Set([...storyIds, ...collabIds, ...serverIds, ...tournamentIds, ...watchpartyIds]);
  const mergeUnique = (prev = [], add = [], bucketKey = '') => [
    ...new Set([
      ...(Array.isArray(prev)
        ? prev.filter((id) => !stale.has(id) && (!exclusiveBuckets || !allProvided.has(id) || liveByBucket[bucketKey]?.has(id)))
        : []),
      ...add,
    ]),
  ];
  const mergeEntriesByJson = (prev = [], add = []) => {
    const out = [];
    const seen = new Set();
    for (const item of [...(Array.isArray(prev) ? prev : []), ...(Array.isArray(add) ? add : [])]) {
      if (item == null) continue;
      const key = JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  };
  const mergeRecordShallow = (prev = {}, patch = {}) => {
    const out = { ...(prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}) };
    for (const [k, v] of Object.entries(patch && typeof patch === 'object' ? patch : {})) {
      if (v === null) {
        delete out[k];
      } else if (Array.isArray(v) && Array.isArray(out[k])) {
        out[k] = [...new Set([...out[k], ...v])];
      } else if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
        out[k] = { ...out[k], ...v };
      } else {
        out[k] = v;
      }
    }
    return out;
  };

  const nextStreamer = {
    ...streamer,
    ...sPatch,
    ...(Array.isArray(sPatch.channelPrefixPatterns)
      ? { channelPrefixPatterns: mergeEntriesByJson(streamer.channelPrefixPatterns, sPatch.channelPrefixPatterns) }
      : {}),
  };

  const retainStory = id => liveByBucket.story.has(id) || (!stale.has(id) && (!exclusiveBuckets || !allProvided.has(id)));
  const storyRules = mergeRecordShallow(taxonomy.storyActivityRules, tPatch.storyActivityRules);
  for (const id of Object.keys(storyRules)) {
    if (!retainStory(id)) delete storyRules[id];
  }
  const nextTaxonomy = {
    ...taxonomy,
    ...tPatch,
    schemaVersion: 1,
    timelineStoryEventIds: mergeUnique(taxonomy.timelineStoryEventIds, [...storyIds, ...(Array.isArray(tPatch.timelineStoryEventIds) ? tPatch.timelineStoryEventIds.filter(retainStory) : [])], 'story'),
    canonicalCollabIds: mergeUnique(taxonomy.canonicalCollabIds, [...collabIds, ...(Array.isArray(tPatch.canonicalCollabIds) ? tPatch.canonicalCollabIds : [])], 'collab'),
    timelineCollabEventIds: mergeUnique(taxonomy.timelineCollabEventIds, [...collabIds, ...(Array.isArray(tPatch.timelineCollabEventIds) ? tPatch.timelineCollabEventIds : [])], 'collab'),
    timelineServerEventIds: mergeUnique(taxonomy.timelineServerEventIds, [...serverIds, ...(Array.isArray(tPatch.timelineServerEventIds) ? tPatch.timelineServerEventIds : [])], 'server'),
    timelineTournamentEventIds: mergeUnique(taxonomy.timelineTournamentEventIds, [...tournamentIds, ...(Array.isArray(tPatch.timelineTournamentEventIds) ? tPatch.timelineTournamentEventIds : [])], 'tournament'),
    watchpartyActivityIds: mergeUnique(taxonomy.watchpartyActivityIds, [...watchpartyIds, ...(Array.isArray(tPatch.watchpartyActivityIds) ? tPatch.watchpartyActivityIds : [])], 'watchparty'),
    displayLabels: mergeRecordShallow(taxonomy.displayLabels, tPatch.displayLabels),
    categoryAliasAdditions: mergeEntriesByJson(taxonomy.categoryAliasAdditions, tPatch.categoryAliasAdditions),
    sharedEventHeaderPatterns: mergeEntriesByJson(taxonomy.sharedEventHeaderPatterns, tPatch.sharedEventHeaderPatterns),
    watchpartyTitlePatterns: mergeEntriesByJson(taxonomy.watchpartyTitlePatterns, tPatch.watchpartyTitlePatterns),
    customTextCategoryRules: mergeEntriesByJson(taxonomy.customTextCategoryRules, tPatch.customTextCategoryRules),
    clauseEventMatchers: mergeEntriesByJson(taxonomy.clauseEventMatchers, tPatch.clauseEventMatchers),
    clauseCategoryRules: mergeEntriesByJson(taxonomy.clauseCategoryRules, tPatch.clauseCategoryRules),
    storyActivityRules: storyRules,
    timelineMatchers: mergeRecordShallow(taxonomy.timelineMatchers, {
      ...(tPatch.timelineMatchers || {}),
      ...(Array.isArray(tPatch.timelineMatchers?.editStoryCategories)
        ? { editStoryCategories: mergeEntriesByJson(taxonomy.timelineMatchers?.editStoryCategories, tPatch.timelineMatchers.editStoryCategories) }
        : {}),
    }),
  };

  const nextCuration = {
    ...curation,
    schemaVersion: 1,
    explicitEditCategories: mergeRecordShallow(curation.explicitEditCategories, cPatch.explicitEditCategories),
    excludedEditCategories: mergeRecordShallow(curation.excludedEditCategories, cPatch.excludedEditCategories),
    inferredEpisodeVodTargets: mergeRecordShallow(curation.inferredEpisodeVodTargets, cPatch.inferredEpisodeVodTargets),
    rejectedFalseEditRelations: mergeRecordShallow(curation.rejectedFalseEditRelations, cPatch.rejectedFalseEditRelations),
    inferredPrecatalogReplayTargets: mergeRecordShallow(curation.inferredPrecatalogReplayTargets, cPatch.inferredPrecatalogReplayTargets),
    explicitEditCollabTopics: mergeRecordShallow(curation.explicitEditCollabTopics, cPatch.explicitEditCollabTopics),
    excludedEditCollabTopics: mergeRecordShallow(curation.excludedEditCollabTopics, cPatch.excludedEditCollabTopics),
    displayCopy: {
      ...(curation.displayCopy || {}),
      ...(cPatch.displayCopy || {}),
      broadcasts: mergeRecordShallow(curation.displayCopy?.broadcasts, cPatch.displayCopy?.broadcasts),
      edits: mergeRecordShallow(curation.displayCopy?.edits, cPatch.displayCopy?.edits),
    },
  };

  const engine = await loadSharedEngine(rootDir);
  const normalizedPack = engine.channelPackLib.normalizeChannelPack({
    schemaVersion: 1,
    streamer: nextStreamer,
    taxonomy: nextTaxonomy,
    curation: nextCuration,
    ...(scoringProfile ? { scoringProfile } : {}),
  });

  await writeChannelPackFiles(
    [paths.channelPackDir, join(paths.webDir, 'channel-pack')],
    normalizedPack,
  );
  return { updated: true, taxonomy: normalizedPack.taxonomy, curation: normalizedPack.curation, streamer: normalizedPack.streamer };
}

export const LOCKED_ACTIVITY_MEMBER = `EXISTS (
  SELECT 1 FROM dayline_activity_memberships m WHERE m.activity_id = dayline_activities.activity_id
    AND (instr(m.evidence, 'manager_locked') OR instr(m.source_ids_json, '"manager_locked"') OR instr(m.source_ids_json, '"manager"'))
) AS has_locked_member`;

export async function readActivityBuckets(db) {
  const storyIds = [], genericEventIds = [];
  const collabIds = [];
  const serverIds = [];
  const tournamentIds = [];
  const watchpartyIds = [];
  const { results: allLiveRows } = await db.prepare(
    `SELECT activity_id, activity_type, source_ids_json FROM dayline_activities WHERE withdrawn = 0`
  ).all();
  for (const row of allLiveRows || []) {
    let srcIds = [];
    try { srcIds = JSON.parse(row.source_ids_json || '[]'); } catch { srcIds = []; }
    if (!Array.isArray(srcIds)) srcIds = [];
    if (srcIds.includes('watchparty')) watchpartyIds.push(row.activity_id);
    else if (row.activity_type === 'story') storyIds.push(row.activity_id);
    else if (row.activity_type === 'event') {
      if (isStoryActivity(row.activity_id, srcIds)) storyIds.push(row.activity_id);
      else if (!srcIds.includes('series')) genericEventIds.push(row.activity_id);
    } else if (row.activity_type === 'collab') collabIds.push(row.activity_id);
    else if (row.activity_type === 'server') serverIds.push(row.activity_id);
    else if (row.activity_type === 'tournament') tournamentIds.push(row.activity_id);
  }
  return { storyIds, serverIds, collabIds, tournamentIds, watchpartyIds, removeIds: genericEventIds };
}

export async function extractAndSaveActivities(store, {
  workspaceDir = '',
  channelId = '',
  rootDir = undefined,
  nowMs = Date.now(),
  ignoreCuratedCutoff = false,
} = {}) {
  return withActivityLock(workspaceDir, async () => {
    const nowIso = new Date(nowMs).toISOString();
    const paths = workspaceDir ? resolveWorkspacePaths(workspaceDir) : null;
    const wsCfg = paths ? await readJsonFileSafe(paths.configPath) : null;
    const resolvedChannelId = channelId || wsCfg?.streamer?.channelId || 'streamer';
    const streamerNames = [wsCfg?.streamer?.name, wsCfg?.streamer?.shortName].filter(Boolean);

    const [{ results: recordRows }, { results: videoRows }, { results: existingActs }, { results: existingMembers }, daemonRow] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, category, details_json
         FROM broadcast_records WHERE local_date IS NOT NULL ORDER BY local_date ASC, start_at ASC`
      ).all(),
      store.DB.prepare(
        `SELECT platform, video_id, title, published_on, video_kind, metadata_json, playback_status, match_status
         FROM dayline_archive_videos
         WHERE ((platform = 'youtube' AND video_kind IN ('youtube_edit', 'youtube_full_replay')) OR platform = 'chzzk')
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, activity_type, title, aliases_json, source_ids_json, withdrawn, ${LOCKED_ACTIVITY_MEMBER} FROM dayline_activities`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, broadcast_key FROM dayline_activity_memberships`
      ).all(),
      store.DB.prepare(
        `SELECT activities_curated_through_date FROM cva_dayline_daemon_state WHERE id = 1`
      ).first().catch(() => null),
    ]);
    const curatedThroughDate = ignoreCuratedCutoff ? '' : String(daemonRow?.activities_curated_through_date || '').trim();

    const normActLabel = (v) => String(v || '').toLowerCase().replace(/\s+/g, '');
    const protectedIds = new Set();
    const withdrawnIds = [];
    const protectedLabels = new Set();
    const protectedBroadcastSets = [];
    const previousAutoIds = [];
    const membersByActId = new Map();
    for (const m of existingMembers || []) {
      if (!membersByActId.has(m.activity_id)) membersByActId.set(m.activity_id, new Set());
      membersByActId.get(m.activity_id).add(m.broadcast_key);
    }
    for (const row of existingActs || []) {
      let sources = [];
      try { sources = JSON.parse(row.source_ids_json || '[]'); } catch { sources = []; }
      if (row.withdrawn === 1) withdrawnIds.push(row.activity_id);
      const isProtected = row.withdrawn === 1 || row.has_locked_member === 1
        || sources.includes('agent_curated')
        || sources.includes('manager')
        || sources.includes('manager_locked')
        || sources.includes('loki_content_card');
      if (isProtected) {
        protectedIds.add(row.activity_id);
        const nt = normActLabel(row.title);
        if (nt) protectedLabels.add(nt);
        let aliases = [];
        try { aliases = JSON.parse(row.aliases_json || '[]'); } catch { aliases = []; }
        for (const a of aliases) {
          const na = normActLabel(a);
          if (na) protectedLabels.add(na);
        }
        const mSet = membersByActId.get(row.activity_id);
        if (mSet && mSet.size > 0) protectedBroadcastSets.push(new Set(mSet));
      } else if (sources.includes('auto_extracted')) {
        previousAutoIds.push(row.activity_id);
      }
    }

  const replays = (videoRows || []).filter(v => v.platform === 'chzzk').map(v => {
    const meta = JSON.parse(v.metadata_json || '{}');
    return { ...meta, videoId: v.video_id, platform: v.platform, title: v.title,
      playbackStatus: v.playback_status, matchStatus: v.match_status };
  });
  const allBroadcasts = attachExactActivityReplays((recordRows || []).map((r) => {
    let details = {};
    try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
    const changes = broadcastChanges(r, details);
    const broadcastKey = resolveRecordBroadcastKey(r);
    return {
      broadcastKey, id: broadcastKey, broadcastDate: r.local_date,
      startedAt: r.start_at, durationSeconds: (Date.parse(r.end_at) - Date.parse(r.start_at)) / 1000,
      withdrawn: details.withdrawn, managerLocked: details.managerLocked,
      date: r.local_date,
      title: String(r.title || ''),
      category: String(r.category || ''),
      durationSec: (Date.parse(r.end_at) - Date.parse(r.start_at)) / 1000,
      changes,
    };
  }), replays);
  // Preserve baseline curation: incremental sync only runs auto extraction on broadcasts AFTER curatedThroughDate.
  const broadcasts = curatedThroughDate
    ? allBroadcasts.filter((b) => b.date > curatedThroughDate)
    : allBroadcasts;

  const clusters = new Map();
  const ensureCluster = (id, title, type, alias = '') => {
    if (!clusters.has(id)) {
      clusters.set(id, {
        id,
        title,
        type, // 'tournament' | 'server' | 'collab' | 'story'
        aliases: new Set([title]),
        members: new Map(), // broadcastKey -> { broadcastKey, date, role, isActual, evidence }
        videoHits: 0,
      });
    }
    const c = clusters.get(id);
    if (alias) c.aliases.add(alias);
    return c;
  };
  const addBroadcastMember = (cluster, b, evidence = '') => {
    const role = cluster.type === 'story' ? 'actual_participation'
      : (cluster.type === 'watchparty' || SPECTATING_RE.test(b.title)) ? 'spectating'
      : cluster.type === 'tournament' && PRACTICE_RE.test(b.title) ? 'practice' : 'actual_participation';
    const key = `${b.broadcastKey}|${b.date}`;
    if (!cluster.members.has(key)) {
      cluster.members.set(key, {
        broadcastKey: b.broadcastKey,
        date: b.date,
        role,
        isActual: role === 'actual_participation' ? 1 : 0,
        evidence: evidence || b.title.slice(0, 80),
      });
    }
  };

  // Pass 1: Bracketed series tags [태그] / 【태그】 in broadcasts & YouTube titles
  const bracketStats = new Map();
  for (const b of broadcasts) {
    for (const m of b.title.matchAll(/[\[【]([^\]】]{2,36})[\]】]/g)) {
      const tag = cleanBracketTag(m[1], streamerNames);
      if (!tag) continue;
      const normKey = tag.toLowerCase().replace(/\s+/g, '');
      if (!bracketStats.has(normKey)) {
        bracketStats.set(normKey, { tag, broadcasts: [], videos: [] });
      }
      bracketStats.get(normKey).broadcasts.push(b);
    }
  }
  for (const v of videoRows || []) {
    if (v.platform !== 'youtube') continue;
    for (const m of String(v.title || '').matchAll(/[\[【]([^\]】]{2,36})[\]】]/g)) {
      const tag = cleanBracketTag(m[1], streamerNames);
      if (!tag) continue;
      const normKey = tag.toLowerCase().replace(/\s+/g, '');
      if (!bracketStats.has(normKey)) {
        bracketStats.set(normKey, { tag, broadcasts: [], videos: [] });
      }
      bracketStats.get(normKey).videos.push(v);
    }
  }

  for (const [normKey, entry] of bracketStats.entries()) {
    const distinctDates = new Set(entry.broadcasts.map((b) => b.date)).size;
    // Classify by tag or unanimous generic contest keywords in unbracketed title remainder (never brand regexes).
    const isTourney = isTournamentText(entry.tag) || (
      !/월드컵/.test(entry.tag)
      && (distinctDates >= 2 || entry.broadcasts.some(b => /출전|참가|스크림|연습전|(?:예선|본선)\s*\d+\s*일차/.test(b.title)))
      && entry.broadcasts.every((b) => /(?:본선|예선|결승|드래프트|토너먼트|대회)/.test(String(b.title || '').replace(/[\[【][^\]】]+[\]】]/g, '')))
    );
    const isServer = !isTourney && SERVER_RE.test(entry.tag);
    const isWatchpartyTag = !isTourney && !isServer && SPECTATING_RE.test(entry.tag) && distinctDates >= 2;
    const isCollabTag = !isTourney && !isServer && !isWatchpartyTag && COLLAB_RE.test(entry.tag) && distinctDates >= 2;
    if (!isTourney && !isServer && !isWatchpartyTag && !isCollabTag) continue;
    if (entry.broadcasts.length === 0) continue;
    if (!isTourney && distinctDates < 2) continue;

    const type = isTourney ? 'tournament' : (isServer ? 'server' : (isWatchpartyTag ? 'watchparty' : 'collab'));
    const prefix = type === 'tournament' ? 'trn' : (type === 'server' ? 'srv' : (type === 'watchparty' ? 'wp' : 'col'));
    const id = makeActivityId(prefix, `${prefix}:${normKey}`);
    const cluster = ensureCluster(id, entry.tag, type);
    entry.cluster = cluster;
    cluster.videoHits += entry.videos.length;
    for (const b of entry.broadcasts) addBroadcastMember(cluster, b, `[${entry.tag}] 태그`);
  }

  // Pass 2: Unbracketed named tournaments, watch-parties & survival servers (>=2 distinct dates)
  const namedTokenMap = new Map();
  const collectNamedToken = (rawName, typeHint, b) => {
    const clean = String(rawName || '').trim().replace(/\s+/g, ' ');
    if (clean.length < 3 || clean.length > 28) return;
    if (typeHint === 'tournament' && /월드컵/.test(clean)) return;
    const norm = `${typeHint}:${clean.toLowerCase().replace(/\s+/g, '')}`;
    if (!namedTokenMap.has(norm)) namedTokenMap.set(norm, { title: clean, type: typeHint, aliases: new Set(), broadcasts: [] });
    const entry = namedTokenMap.get(norm);
    entry.aliases.add(clean);
    entry.broadcasts.push(b);
  };
  const pass2TourneyRe = new RegExp(
    `([가-힣A-Za-z0-9]{2,12}\\s*(?:스트리머\\s*대회|멸망전|토너먼트|대회|리그|컵)(?:\\s*(?:시즌\\s*)?\\d+(?![0-9가-힣]))?)`,
    'gi',
  );
  const pass2WatchpartyRe = /([가-힣A-Za-z0-9]{2,16}(?:\s+[가-힣A-Za-z0-9]{1,12})?\s*(?:같이\s*보기|입중계|중계|응원))/gi;
  const watchpartyCategoryRe = /(?:FIFA|피파)?\s*(?:북중미\s*)?월드컵|동계\s*올림픽|하계\s*올림픽|올림픽|아시안\s*게임|더\s*게임\s*어워드|스테이트\s*오브\s*플레이/i;
  for (const b of broadcasts) {
    // A known bracket tag is one complete name. A shorter token inside it can lose the season.
    const plainTitle = b.title.replace(/[\[【]([^\]】]{2,36})[\]】]/g, (raw, tag) => {
      const tagged = bracketStats.get(normActLabel(cleanBracketTag(tag, streamerNames)))?.cluster;
      if (!tagged || tagged.type === 'collab') return raw;
      collectNamedToken(tagged.title, tagged.type, b);
      return ' ';
    });
    for (const m of plainTitle.matchAll(pass2TourneyRe)) {
      collectNamedToken(m[1], 'tournament', b);
    }
    for (const m of plainTitle.matchAll(/([가-힣A-Za-z0-9]{2,12}\s*서버(?:\s*시즌\s*\d+)?)/g)) {
      collectNamedToken(m[1], 'server', b);
    }
    for (const m of plainTitle.matchAll(pass2WatchpartyRe)) {
      const rawWp = m[1].trim();
      if (/이상형\s*월드컵|노래\s*월드컵/.test(rawWp)) continue;
      collectNamedToken(rawWp, 'watchparty', b);
    }
    const catClean = String(b.category || '').trim();
    if (catClean && watchpartyCategoryRe.test(catClean) && !/이상형\s*월드컵|노래\s*월드컵/.test(catClean)) {
      const wpLabel = /(?:같이\s*보기|응원|중계)$/.test(catClean) ? catClean : `${catClean} 같이보기`;
      collectNamedToken(wpLabel, 'watchparty', b);
    }
  }
  for (const [normKey, entry] of namedTokenMap.entries()) {
    const distinctDates = new Set(entry.broadcasts.map((b) => b.date)).size;
    if (distinctDates < 2) continue;
    const prefix = entry.type === 'tournament' ? 'trn' : (entry.type === 'watchparty' ? 'wp' : 'srv');
    const id = makeActivityId(prefix, normKey);
    const tagged = bracketStats.get(normActLabel(entry.title))?.cluster;
    // Different activities can appear in every one of the same broadcasts.
    const sameTag = tagged?.type === entry.type
      && entry.broadcasts.some((b) => tagged.members.has(`${b.broadcastKey}|${b.date}`));
    const cluster = sameTag ? tagged : ensureCluster(id, entry.title, entry.type);
    for (const alias of entry.aliases) cluster.aliases.add(alias);
    for (const b of entry.broadcasts) addBroadcastMember(cluster, b, entry.title);
  }

  // Pass 3: Collab broadcasts (grouped by recurring series/game if >=2 dates, plus consolidated general collab if >=2)
  const collabBroadcasts = [];
  for (const b of broadcasts) {
    if (b.withdrawn || b.managerLocked) continue;
    const parts = [b, ...b.changes.filter(c => c.startOffsetSec !== null), { title: b.activityReplayTitle }];
    const cue = parts.find(({ title: t }) => t && !activityMentionOnly(normActivityToken(t), false)
      && !SPECTATING_RE.test(t) && !(PRACTICE_RE.test(t) && isTournamentText(t))
      && (COLLAB_RE.test(t) || extractParenthesizedPartners(t).length));
    if (!cue) continue;
    const part = { ...b, title: cue.title, category: cue.category || 'talk' };
    collabBroadcasts.push({ b: part, partners: extractParenthesizedPartners(cue.title) });
  }
  const collabByCat = new Map();
  for (const item of collabBroadcasts) {
    const cat = item.b.category && item.b.category !== 'talk' ? item.b.category : '종합게임';
    if (!collabByCat.has(cat)) collabByCat.set(cat, []);
    collabByCat.get(cat).push(item);
  }
  const leftoverCollabs = [];
  for (const [cat, items] of collabByCat.entries()) {
    const distinctDates = new Set(items.map((x) => x.b.date)).size;
    if (distinctDates >= 2) {
      const title = cat === '종합게임' ? '종합게임 합방' : `${cat} 합방`;
      const id = makeActivityId('col', `col:${cat.toLowerCase()}`);
      const cluster = ensureCluster(id, title, 'collab', cat);
      for (const x of items) {
        const partnerHint = x.partners.length ? ` (${x.partners.slice(0, 4).join(', ')})` : '';
        addBroadcastMember(cluster, x.b, `${title}${partnerHint}`);
      }
    } else {
      leftoverCollabs.push(...items);
    }
  }
  if (leftoverCollabs.length >= 2) {
    const id = makeActivityId('col', 'col:general-variety-collab');
    const cluster = ensureCluster(id, '게스트·멀티 합방', 'collab', '합방');
    for (const x of leftoverCollabs) {
      const partnerHint = x.partners.length ? ` (${x.partners.slice(0, 4).join(', ')})` : '';
      addBroadcastMember(cluster, x.b, `합방${partnerHint}`);
    }
  }

  // Pass 4: pair each change with its own game, never the program's lead category.
  const storyByCat = new Map();
  const sharedKeys = new Set();
  for (const act of existingActs || []) {
    if (!act.withdrawn && protectedIds.has(act.activity_id) && ['server','tournament','collab'].includes(act.activity_type)) {
      for (const key of membersByActId.get(act.activity_id) || []) sharedKeys.add(key);
    }
  }
  for (const cluster of clusters.values()) {
    for (const member of cluster.members.values()) sharedKeys.add(member.broadcastKey);
  }
  for (const b of broadcasts) {
    const parts = [b, ...b.changes];
    for (const part of parts) {
      const category = String(part?.category || '').trim();
      const title = String(part?.title || '').trim();
      if (!allowsCampaignPart(b, part, sharedKeys.has(b.broadcastKey)) || sharedProgram(title)) continue;
      const cue = campaignCue(title);
      if (!cue) continue;
      if (!storyByCat.has(category)) storyByCat.set(category, []);
      storyByCat.get(category).push({ broadcast: b, title, cue });
    }
  }
  const isCrossYearSameMonth = (startA, startB) => Boolean(
    startA && startB && startA.slice(0, 4) !== startB.slice(0, 4) && startA.slice(5, 7) === startB.slice(5, 7),
  );
  const formatSeasonMonthSuffixes = (startDates) => {
    const months = startDates.map((d) => Number(String(d || '').slice(5, 7)));
    const years = startDates.map((d) => String(d || '').slice(2, 4));
    const hasDuplicateMonth = new Set(months).size < months.length;
    const hasMultipleYears = new Set(years).size > 1;
    return startDates.map((_d, idx) => {
      const m = months[idx];
      const yy = years[idx];
      return (hasDuplicateMonth && hasMultipleYears) ? `${yy}.${m}월` : `${m}월`;
    });
  };
  for (const [category, parts] of storyByCat) {
    const rawSessions = [];
    let series;
    for (const part of parts) {
      const previous = series?.at(-1);
      const gap = previous ? (Date.parse(part.broadcast.date) - Date.parse(previous.broadcast.date)) / 86400000 : Infinity;
      if (!series || gap >= 90) {
        if (part.cue !== 'anchor') continue;
        series = [];
        rawSessions.push(series);
      } else if (part.cue !== 'anchor' && gap > 30) continue;
      series.push(part);
    }
    const qualifiedRaw = rawSessions.filter(group => new Set(group.map(p => p.broadcast.date)).size >= 2);
    const campaigns = [];
    for (const group of qualifiedRaw) {
      const prev = campaigns.at(-1);
      if (prev) {
        const gapDays = (Date.parse(group[0].broadcast.date) - Date.parse(prev.at(-1).broadcast.date)) / 86400000;
        if (gapDays < 90 && !isCrossYearSameMonth(prev[0].broadcast.date, group[0].broadcast.date)) {
          prev.push(...group);
          continue;
        }
      }
      campaigns.push([...group]);
    }
    const monthSuffixes = formatSeasonMonthSuffixes(campaigns.map(group => group[0].broadcast.date));
    for (const [index, group] of campaigns.entries()) {
      const suffix = index ? ':' + group[0].broadcast.date : '';
      const id = makeActivityId('story', 'story:' + category.toLowerCase() + suffix);
      const title = category + ' 스토리' + (campaigns.length > 1 ? ` (${monthSuffixes[index]})` : '');
      const cluster = ensureCluster(id, title, 'story', category);
      for (const p of group) addBroadcastMember(cluster, p.broadcast, p.title.slice(0, 120));
    }
  }

  // Concentrated recurring game-series bursts: surface multi-day game arcs (>=3 distinct dates within 45d bursts, >21d gap splits).
  const LIVE_SERVICE_SERIES_RE = /리그\s*오브\s*레전드|\bLoL\b|배틀그라운드|\bPUBG\b|발로란트|VALORANT|오버워치|OVERWATCH|로스트아크|메이플스토리|마인크래프트|GTA\s*5|타르코프|마르코프|하스스톤|전략적\s*팀\s*전투|\bTFT\b|이터널\s*리턴|에이펙스|APEX|피파|FC\s*온라인|철권|스트리트\s*파이터|원신|붕괴|젠레스|명조/i;
  const seriesByGame = new Map();
  for (const b of broadcasts) {
    const rawCats = [b.category, ...(b.changes || []).map((ch) => ch?.category)];
    const seenGameKeys = new Set();
    for (const rawCat of rawCats) {
      const cat = String(rawCat || '').trim();
      const gk = gameKey(cat);
      if (isNonPlayableCategory(cat) || seenGameKeys.has(gk)) continue;
      seenGameKeys.add(gk);
      if (!seriesByGame.has(gk)) seriesByGame.set(gk, { label: cat, items: [] });
      seriesByGame.get(gk).items.push(b);
    }
  }
  const existingSeriesCoveredKeys = new Set();
  for (const c of clusters.values()) {
    for (const m of c.members.values()) existingSeriesCoveredKeys.add(m.broadcastKey);
  }
  for (const [gk, entry] of seriesByGame) {
    const sorted = [...entry.items].sort((a, b) => a.date.localeCompare(b.date));
    const allDates = [...new Set(sorted.map((b) => b.date))].sort();
    if (allDates.length < 3) continue;
    // Split into bursts whenever consecutive distinct play dates exceed 21 days.
    const bursts = [];
    let curDates = [allDates[0]];
    for (let i = 1; i < allDates.length; i += 1) {
      const prevMs = Date.parse(`${curDates.at(-1)}T00:00:00Z`);
      const curMs = Date.parse(`${allDates[i]}T00:00:00Z`);
      if ((curMs - prevMs) / 86_400_000 > 21) {
        bursts.push(curDates);
        curDates = [allDates[i]];
      } else {
        curDates.push(allDates[i]);
      }
    }
    bursts.push(curDates);
    const maxRecurringDates = Math.max(60, Math.round(broadcasts.length * 0.45));
    const eligibleSpanBursts = bursts.filter((dates) => {
      if (dates.length < 3) return false;
      const spanDays = (Date.parse(`${dates.at(-1)}T00:00:00Z`) - Date.parse(`${dates[0]}T00:00:00Z`)) / 86_400_000 + 1;
      return spanDays <= 45;
    });
    const isMultiBurstAnnual = eligibleSpanBursts.length >= 2 && allDates.length <= maxRecurringDates;
    const qualified = isMultiBurstAnnual
      ? eligibleSpanBursts
      : eligibleSpanBursts.filter((dates) => {
          const annualShare = dates.length / Math.max(1, allDates.length);
          return allDates.length <= 35 || (allDates.length <= 45 && annualShare >= 0.55);
        });
    if (!qualified.length) continue;

    const isStoryBurst = (qBroadcasts) => !LIVE_SERVICE_SERIES_RE.test(entry.label)
      && qBroadcasts.some((b) => [b.title, ...(b.changes || []).map((ch) => ch?.title)].some((t) => {
        const ts = String(t || '');
        return Boolean(campaignCue(ts))
          || (!sharedProgram(ts) && /(?:엔딩|진엔딩|스피드런|클리어\s*도전|하드코어.*도전|보스.*도전|모드\s*도전|조립\s*도전|\d+\s*성\s*도전|업보\s*청산\s*도전|본편|\bDLC\b)/i.test(ts));
      }));

    // Merge bursts separated by <90d unless they collide on the same calendar month across years (e.g. 25.12월 vs 26.12월).
    const mergedBursts = [];
    for (const qDates of qualified) {
      const prev = mergedBursts.at(-1);
      if (prev) {
        const gapDays = (Date.parse(`${qDates[0]}T00:00:00Z`) - Date.parse(`${prev.at(-1)}T00:00:00Z`)) / 86_400_000;
        if (gapDays < 90 && !isCrossYearSameMonth(prev[0], qDates[0])) {
          prev.push(...qDates);
          continue;
        }
      }
      mergedBursts.push([...qDates]);
    }
    const allQualifiedDates = new Set(mergedBursts.flat());
    const allQualifiedBroadcasts = sorted.filter((b) => allQualifiedDates.has(b.date));
    // Evaluate story type once across the entire game so separate seasons never split into event + story.
    const unifiedHasStoryCue = isStoryBurst(allQualifiedBroadcasts);
    const hasCrossYearMonthCollision = mergedBursts.some((b, i) =>
      mergedBursts.some((other, j) => j > i && isCrossYearSameMonth(b[0], other[0])),
    );
    const isSameCalendarYear = mergedBursts.length >= 2
      && mergedBursts[0][0].slice(0, 4) === mergedBursts.at(-1).at(-1).slice(0, 4);

    if ((qualified.length >= 2 && mergedBursts.length === 1)
      || (mergedBursts.length >= 2 && !hasCrossYearMonthCollision && isSameCalendarYear)
      || (mergedBursts.length >= 3 && !hasCrossYearMonthCollision)) {
      const uniqueKeys = [...new Set(allQualifiedBroadcasts.map((b) => b.broadcastKey))];
      const coveredCount = uniqueKeys.filter((bk) => existingSeriesCoveredKeys.has(bk)).length;
      if (uniqueKeys.length > 0 && coveredCount / uniqueKeys.length >= 0.5) continue;
      const protectedHit = uniqueKeys.filter((bk) => protectedBroadcastSets.some((s) => s.has(bk))).length;
      if (uniqueKeys.length > 0 && protectedHit / uniqueKeys.length >= 0.5) continue;
      const id = makeActivityId(unifiedHasStoryCue ? 'story' : 'arc', `series:${gk}`);
      const cluster = ensureCluster(id, entry.label, unifiedHasStoryCue ? 'story' : 'series', entry.label);
      const roleNote = mergedBursts.length >= 3 ? `${entry.label} 연간 시리즈` : `${entry.label} 연속 진행`;
      for (const b of allQualifiedBroadcasts) addBroadcastMember(cluster, b, roleNote.slice(0, 120));
      continue;
    }

    const monthLabels = formatSeasonMonthSuffixes(mergedBursts.map((d) => d[0]));
    for (let qIdx = 0; qIdx < mergedBursts.length; qIdx += 1) {
      const qDates = new Set(mergedBursts[qIdx]);
      const qBroadcasts = sorted.filter((b) => qDates.has(b.date));
      const uniqueKeys = [...new Set(qBroadcasts.map((b) => b.broadcastKey))];
      const coveredCount = uniqueKeys.filter((bk) => existingSeriesCoveredKeys.has(bk)).length;
      if (uniqueKeys.length > 0 && coveredCount / uniqueKeys.length >= 0.5) continue;
      // Also avoid duplicating protected tournament/server/collab/story clusters.
      const protectedHit = uniqueKeys.filter((bk) => protectedBroadcastSets.some((s) => s.has(bk))).length;
      if (uniqueKeys.length > 0 && protectedHit / uniqueKeys.length >= 0.5) continue;
      const suffix = mergedBursts.length > 1 ? `:${mergedBursts[qIdx][0]}` : '';
      const id = makeActivityId(unifiedHasStoryCue ? 'story' : 'arc', `series:${gk}${suffix}`);
      const title = mergedBursts.length > 1 ? `${entry.label} (${monthLabels[qIdx]})` : entry.label;
      const cluster = ensureCluster(id, title, unifiedHasStoryCue ? 'story' : 'series', entry.label);
      for (const b of qBroadcasts) addBroadcastMember(cluster, b, `${entry.label} 연속 진행`.slice(0, 120));
    }
  }

  // Split multi-season (>=90d gap) tournament/server clusters so distinct seasons (e.g. 2025 vs 2026) never form 200-364d bars.
  const splitGapDays = 90;
  const splitClusters = new Map();
  for (const cluster of clusters.values()) {
    const membersList = [...cluster.members.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (!membersList.length) continue;
    if (cluster.type === 'collab' || cluster.type === 'story' || cluster.type === 'series') {
      splitClusters.set(cluster.id, cluster);
      continue;
    }
    const groups = [];
    let cur = [membersList[0]];
    for (let i = 1; i < membersList.length; i += 1) {
      const prevMs = Date.parse(`${cur[cur.length - 1].date}T00:00:00Z`);
      const curMs = Date.parse(`${membersList[i].date}T00:00:00Z`);
      const gap = Math.round((curMs - prevMs) / 86_400_000);
      if (gap >= splitGapDays) {
        groups.push(cur);
        cur = [membersList[i]];
      } else {
        cur.push(membersList[i]);
      }
    }
    groups.push(cur);
    if (groups.length === 1) {
      splitClusters.set(cluster.id, cluster);
      continue;
    }
    const usedSeasonYears = new Set();
    for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
      const gMembers = groups[gIdx];
      const yr = gMembers[0].date.slice(0, 4);
      const seasonTag = !usedSeasonYears.has(yr) ? yr : `${yr}-S${gIdx + 1}`;
      usedSeasonYears.add(yr);
      const subId = `${cluster.id}-${seasonTag.toLowerCase()}`;
      const subTitle = `${cluster.title} (${seasonTag})`;
      const subMap = new Map();
      for (const m of gMembers) subMap.set(`${m.broadcastKey}|${m.date}`, m);
      splitClusters.set(subId, {
        ...cluster,
        id: subId,
        title: subTitle,
        aliases: new Set([...cluster.aliases, subTitle]),
        members: subMap,
      });
    }
  }

  // Only extend automatic groups. Curated memberships and official date windows stay untouched.
  const groups = [...splitClusters.values()].filter(c => !protectedIds.has(c.id)
    && ['collab', 'tournament', 'server', 'watchparty'].includes(c.type));
  const byKey = new Map(broadcasts.map(b => [b.broadcastKey, b]));
  const taxonomy = paths && await readJsonFileSafe(join(paths.channelPackDir, 'taxonomy.json'));
  const continuations = collectDeterministicActivityMemberships({
    broadcasts: broadcasts.map(b => ({ ...b, changes: b.changes.filter(ch => ch.startOffsetSec !== null) })),
    events: groups.map(c => ({ id: c.id, title: c.title, activityType: c.type,
      aliases: c.type === 'collab' ? [] : [...c.aliases], dates: [...c.members.values()].map(m => m.date) })),
    activityAliases: taxonomy?.activityAliases || {}, nowIso,
  });
  for (const match of continuations) {
    const c = splitClusters.get(match.activityId);
    if (c) addBroadcastMember(c, byKey.get(match.broadcastKey), match.evidence);
  }

  // Filter final clusters: require >=1 member, omit protectedIds and clusters already covered across ANY activity type
  const isSupersededByProtected = (cluster) => {
    if (protectedIds.has(cluster.id)) return true;
    const nt = normActLabel(cluster.title);
    if (nt && protectedLabels.has(nt)) return true;
    for (const a of cluster.aliases || []) {
      const na = normActLabel(a);
      if (na && protectedLabels.has(na)) return true;
    }
    const clusterKeys = [...new Set([...cluster.members.values()].map((m) => m.broadcastKey))];
    if (clusterKeys.length > 0) {
      for (const bkSet of protectedBroadcastSets) {
        const coveredCount = clusterKeys.filter((bk) => bkSet.has(bk)).length;
        if (coveredCount / clusterKeys.length >= 0.5) return true;
      }
      const unionCovered = clusterKeys.filter((bk) => protectedBroadcastSets.some((s) => s.has(bk))).length;
      if (unionCovered / clusterKeys.length >= 0.75) return true;
    }
    return false;
  };
  const activeClusters = [...splitClusters.values()].filter((c) => c.members.size > 0 && !isSupersededByProtected(c));
  const keepIds = new Set(activeClusters.map((c) => c.id));
  // When curatedThroughDate baseline is set, keep existing auto_extracted activities unless explicitly replaced by curate-apply.
  const deleteIds = curatedThroughDate ? [] : previousAutoIds.filter((id) => !keepIds.has(id) && !protectedIds.has(id));

    // An alias is evidence for the next curation, not authority to add members or revise official dates.
    const statements = [];
    for (const delId of deleteIds) {
      statements.push(store.DB.prepare('DELETE FROM dayline_activity_memberships WHERE activity_id = ?').bind(delId));
      statements.push(store.DB.prepare('DELETE FROM dayline_activities WHERE activity_id = ?').bind(delId));
    }

    for (const c of activeClusters) {
      const dbType = (c.type === 'watchparty' || c.type === 'series') ? 'event' : c.type;
      if (!VALID_ACTIVITY_TYPES.has(dbType)) continue;

      const dates = [...new Set([...c.members.values()].map((m) => m.date))].sort();
      // Observed attendance is evidence of a broadcast, never an official event window.
      const summary = `${dates[0]} ~ ${dates.at(-1)} (${dates.length}회 기록 기반 자동 추출)`;

      statements.push(store.DB.prepare(`
        INSERT INTO dayline_activities
          (activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(activity_id) DO UPDATE SET
          title = excluded.title,
          activity_type = excluded.activity_type,
          official_ranges_json = excluded.official_ranges_json,
          aliases_json = excluded.aliases_json,
          summary = excluded.summary,
          source_ids_json = excluded.source_ids_json,
          updated_at = excluded.updated_at
      `).bind(
        c.id,
        resolvedChannelId,
        c.title,
        dbType,
        '[]',
        JSON.stringify([...c.aliases]),
        summary,
        JSON.stringify(
          c.type === 'story'
            ? ['auto_extracted', 'story']
            : (c.type === 'watchparty'
                ? ['auto_extracted', 'watchparty']
                : (c.type === 'series' ? ['auto_extracted', 'series'] : ['auto_extracted'])),
        ),
        nowIso,
      ));

      statements.push(curatedThroughDate
        ? store.DB.prepare('DELETE FROM dayline_activity_memberships WHERE activity_id = ? AND local_date > ?').bind(c.id, curatedThroughDate)
        : store.DB.prepare('DELETE FROM dayline_activity_memberships WHERE activity_id = ?').bind(c.id));
      for (const m of c.members.values()) {
        statements.push(store.DB.prepare(`
          INSERT INTO dayline_activity_memberships
            (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO UPDATE SET
            is_actual_participation = excluded.is_actual_participation,
            evidence = excluded.evidence,
            updated_at = excluded.updated_at
        `).bind(
          c.id,
          m.broadcastKey,
          m.date,
          m.role,
          m.isActual,
          m.evidence,
          JSON.stringify(['auto_extracted']),
          nowIso,
        ));
      }
    }

    if (statements.length) {
      await store.DB.batch(statements);
    }

    const buckets = await readActivityBuckets(store.DB);
    const taxSync = await syncTaxonomyAndPackFiles(workspaceDir, {
      ...buckets,
      removeIds: [...deleteIds, ...withdrawnIds, ...buckets.removeIds],
      replaceAutoManagedIds: false,
      exclusiveBuckets: true,
      rootDir,
    });

    const cardsExport = await exportDaylineContentCards(store, workspaceDir, { nowMs });

    return {
      extractedCount: activeClusters.length,
      deletedAutoCount: deleteIds.length,
      preservedProtectedCount: protectedIds.size,
      taxonomyUpdated: Boolean(taxSync.updated),
      exportedContentCards: cardsExport.count,
      byType: {
        tournament: buckets.tournamentIds.length,
        server: buckets.serverIds.length,
        collab: buckets.collabIds.length,
        story: buckets.storyIds.length,
        watchparty: buckets.watchpartyIds.length,
      },
    };
  });
}

export async function exportDaylineContentCards(store, workspaceDir, { nowMs = Date.now() } = {}) {
  const dir = String(workspaceDir || '').trim();
  if (!dir) return { exported: false, path: '', count: 0 };
  const { writeFile, rename } = await import('node:fs/promises');
  const { results } = await store.DB.prepare(
    `SELECT activity_id, title, activity_type, official_ranges_json, aliases_json, summary, updated_at
     FROM dayline_activities WHERE withdrawn = 0 AND activity_type IN ('server', 'tournament', 'collab')
     ORDER BY updated_at DESC`,
  ).all().catch(() => ({ results: [] }));
  const cards = [];
  for (const row of results || []) {
    let ranges = [];
    let aliases = [];
    try { ranges = JSON.parse(row.official_ranges_json || '[]'); } catch { ranges = []; }
    try { aliases = JSON.parse(row.aliases_json || '[]'); } catch { aliases = []; }
    const dates = ranges
      .flatMap((r) => [r?.startDate, r?.endDate])
      .filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();
    cards.push({
      card_id: String(row.activity_id),
      status: 'approved',
      updated_at: String(row.updated_at || new Date(nowMs).toISOString()),
      canonical_name: String(row.title || ''),
      display_name: String(row.title || ''),
      activity_kind: String(row.activity_type || ''),
      activity_id: String(row.activity_id),
      content_type: row.activity_type === 'server' ? '스트리머 서버' : (row.activity_type === 'tournament' ? '대회' : '합방'),
      description: String(row.summary || '').slice(0, 500),
      aliases: [...new Set((aliases || []).map((a) => String(a || '').trim()).filter((a) => a && a !== row.title))],
      active_from: dates[0] || '',
      active_until: dates.at(-1) || '',
    });
  }
  const outPath = join(dir, 'content_cards.export.json');
  const tmpPath = join(dir, `.content_cards.export.${process.pid}.tmp`);
  const payload = {
    schema_version: 'cva.content_cards.v1',
    generated_at: new Date(nowMs).toISOString(),
    cards,
  };
  await writeFile(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  await rename(tmpPath, outPath);
  return { exported: true, path: outPath, count: cards.length };
}
