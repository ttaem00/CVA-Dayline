import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSharedEngine } from './deps.mjs';
import { writeChannelPackFiles } from './init.mjs';
import { resolveWorkspacePaths } from './store.mjs';

const KO_WORD_START = '(?<![가-힣A-Za-z0-9])';
const KO_WORD_END = '(?![가-힣A-Za-z0-9])';
const VALID_ACTIVITY_TYPES = new Set(['tournament', 'server', 'collab', 'event', 'watchparty']);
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
const SERVER_RE = /서버|생존기|살아남기|밸리|타운|아일랜드|농장|캠프|시즌\s*\d+|랜드/i;
const COLLAB_RE = /\bw\.\s*[가-힣A-Za-z0-9_]|(?:\bwith\s+[가-힣A-Za-z0-9_])|합방|내전|스크림|시참|듀오|스쿼드|어셈블/i;
const STORY_RE = /스토리|캠페인|엔딩까지|(?<![가-힣A-Za-z0-9])엔딩(?![가-힣A-Za-z0-9])|\d+\s*(?:화|장|막|일차)(?![가-힣A-Za-z0-9])|초회차|파트\s*\d+/i;
const SPECTATING_RE = /입중계|같이\s*보기|관전|시청|중계/i;
const SANDBOX_CATEGORIES = new Set(['마인크래프트', 'Minecraft', '러스트', 'Rust', '팰월드', 'Palworld', 'GTA', 'Grand Theft Auto V', '아크', '원스휴먼']);
const PVP_NON_STORY_CATS = new Set([
  '리그 오브 레전드', 'League of Legends', '전략적 팀 전투', 'Teamfight Tactics',
  '발로란트', 'VALORANT', '오버워치 2', '오버워치', '배틀그라운드', 'PUBG',
  '스타크래프트 : 리마스터', 'Lost Ark', '메이플스토리', '서든어택', 'FC온라인', 'Apex Legends',
  'talk', '종합 게임', '음악/노래', 'Just Chatting',
]);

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

  const nextTaxonomy = {
    ...taxonomy,
    ...tPatch,
    schemaVersion: 1,
    timelineStoryEventIds: mergeUnique(taxonomy.timelineStoryEventIds, [...storyIds, ...(Array.isArray(tPatch.timelineStoryEventIds) ? tPatch.timelineStoryEventIds : [])], 'story'),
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
    storyActivityRules: mergeRecordShallow(taxonomy.storyActivityRules, tPatch.storyActivityRules),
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

export async function extractAndSaveActivities(store, {
  workspaceDir = '',
  channelId = '',
  rootDir = undefined,
  nowMs = Date.now(),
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
        `SELECT platform, video_id, title, published_on, video_kind, metadata_json
         FROM dayline_archive_videos
         WHERE platform = 'youtube' AND video_kind IN ('youtube_edit', 'youtube_full_replay')
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, activity_type, title, aliases_json, official_ranges_json, source_ids_json, withdrawn FROM dayline_activities`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, broadcast_key FROM dayline_activity_memberships`
      ).all(),
      store.DB.prepare(
        `SELECT activities_curated_through_date FROM cva_dayline_daemon_state WHERE id = 1`
      ).first().catch(() => null),
    ]);
    const curatedThroughDate = String(daemonRow?.activities_curated_through_date || '').trim();

    const normActLabel = (v) => String(v || '').toLowerCase().replace(/\s+/g, '');
    const protectedIds = new Set();
    const withdrawnIds = [];
    const protectedLabels = new Set();
    const protectedBroadcastSets = [];
    const previousAutoIds = [];
    const activeCuratedActivities = [];
    const membersByActId = new Map();
    for (const m of existingMembers || []) {
      if (!membersByActId.has(m.activity_id)) membersByActId.set(m.activity_id, new Set());
      membersByActId.get(m.activity_id).add(m.broadcast_key);
    }
    for (const row of existingActs || []) {
      let sources = [];
      try { sources = JSON.parse(row.source_ids_json || '[]'); } catch { sources = []; }
      if (row.withdrawn === 1) withdrawnIds.push(row.activity_id);
      const isProtected = row.withdrawn === 1
        || sources.includes('agent_curated')
        || sources.includes('manager')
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
        if (row.withdrawn !== 1) {
          activeCuratedActivities.push({
            activityId: row.activity_id,
            activityType: row.activity_type,
            isWatchparty: sources.includes('watchparty'),
            title: row.title || '',
            aliases: [...new Set([row.title, ...aliases].map((a) => String(a || '').trim()).filter((a) => a.length >= 2))],
          });
        }
      } else if (sources.includes('auto_extracted')) {
        previousAutoIds.push(row.activity_id);
      }
    }

  const allBroadcasts = (recordRows || []).map((r) => {
    let details = {};
    try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
    const changes = Array.isArray(details.changes) ? details.changes : [];
    return {
      broadcastKey: resolveRecordBroadcastKey(r),
      date: r.local_date,
      title: String(r.title || ''),
      category: String(r.category || ''),
      changeTitles: changes.map((c) => String(c?.title || '')).filter(Boolean),
    };
  });
  // Preserve baseline curation: incremental sync only runs auto extraction on broadcasts AFTER curatedThroughDate.
  const broadcasts = curatedThroughDate
    ? allBroadcasts.filter((b) => b.date > curatedThroughDate)
    : allBroadcasts;

  // For incremental broadcasts after curatedThroughDate, attach matching broadcasts to existing active curated activities without modifying baseline curation definitions.
  const curatedAttachmentStatements = [];
  if (curatedThroughDate && activeCuratedActivities.length && broadcasts.length) {
    for (const act of activeCuratedActivities) {
      const existingSet = membersByActId.get(act.activityId) || new Set();
      const bracketSet = new Set();
      const normAliases = act.aliases.map((a) => a.toLowerCase().replace(/\s+/g, '')).filter((a) => a.length >= 2);
      for (const b of broadcasts) {
        if (existingSet.has(b.broadcastKey)) continue;
        const bTags = [...b.title.matchAll(/[\[【]([^\]】]{2,36})[\]】]/g)]
          .map((m) => cleanBracketTag(m[1], streamerNames).toLowerCase().replace(/\s+/g, ''))
          .filter(Boolean);
        const normTitle = b.title.toLowerCase().replace(/\s+/g, '');
        const matched = normAliases.some((na) => bTags.includes(na) || (na.length >= 3 && normTitle.includes(na)));
        if (!matched) continue;
        const role = (act.isWatchparty || (act.activityType === 'tournament' && SPECTATING_RE.test(b.title))) ? 'spectating' : 'actual_participation';
        curatedAttachmentStatements.push(store.DB.prepare(`
          INSERT INTO dayline_activity_memberships
            (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO NOTHING
        `).bind(
          act.activityId,
          b.broadcastKey,
          b.date,
          role,
          role === 'actual_participation' ? 1 : 0,
          `incremental_sync:${act.title}`.slice(0, 120),
          JSON.stringify(['incremental_sync']),
          nowIso,
        ));
        bracketSet.add(b.date);
      }
      if (bracketSet.size > 0) {
        const rawAct = existingActs.find((r) => r.activity_id === act.activityId);
        let prevRanges = [];
        try { prevRanges = JSON.parse(rawAct?.official_ranges_json || '[]'); } catch { prevRanges = []; }
        const mergedDates = new Set(prevRanges.map((r) => r?.startDate).filter(Boolean));
        for (const d of bracketSet) mergedDates.add(d);
        const nextRanges = [...mergedDates].sort().map((d) => ({ startDate: d, endDate: d }));
        curatedAttachmentStatements.push(store.DB.prepare(
          `UPDATE dayline_activities SET official_ranges_json = ?, updated_at = ? WHERE activity_id = ?`
        ).bind(JSON.stringify(nextRanges), nowIso, act.activityId));
      }
    }
  }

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
    const isSpectating = cluster.type === 'tournament' && SPECTATING_RE.test(b.title);
    const role = isSpectating ? 'spectating' : 'actual_participation';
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
      && entry.broadcasts.length >= 1
      && entry.broadcasts.every((b) => /(?:본선|예선|결승|드래프트|토너먼트|대회)/.test(String(b.title || '').replace(/[\[【][^\]】]+[\]】]/g, '')))
    );
    const isServer = !isTourney && (
      SERVER_RE.test(entry.tag)
      || entry.broadcasts.some((b) => SANDBOX_CATEGORIES.has(b.category) && distinctDates >= 2)
    );
    const isCollabTag = !isTourney && !isServer && COLLAB_RE.test(entry.tag) && distinctDates >= 2;
    if (!isTourney && !isServer && !isCollabTag) continue;
    if (entry.broadcasts.length === 0) continue;
    if (!isTourney && distinctDates < 2) continue;

    const type = isTourney ? 'tournament' : (isServer ? 'server' : 'collab');
    const prefix = type === 'tournament' ? 'trn' : (type === 'server' ? 'srv' : 'col');
    const id = makeActivityId(prefix, `${prefix}:${normKey}`);
    const cluster = ensureCluster(id, entry.tag, type);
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
    if (!namedTokenMap.has(norm)) namedTokenMap.set(norm, { title: clean, type: typeHint, broadcasts: [] });
    namedTokenMap.get(norm).broadcasts.push(b);
  };
  const pass2TourneyRe = new RegExp(
    `([가-힣A-Za-z0-9]{2,12}\\s*(?:스트리머\\s*대회|멸망전|토너먼트|대회|리그|컵)(?:\\s*\\d+)?)`,
    'gi',
  );
  for (const b of broadcasts) {
    for (const m of b.title.matchAll(pass2TourneyRe)) {
      collectNamedToken(m[1], 'tournament', b);
    }
    for (const m of b.title.matchAll(/([가-힣A-Za-z0-9]{2,12}(?:에서\s*살아남기|\s*서버))/g)) {
      collectNamedToken(m[1], 'server', b);
    }
  }
  for (const [normKey, entry] of namedTokenMap.entries()) {
    const distinctDates = new Set(entry.broadcasts.map((b) => b.date)).size;
    if (distinctDates < 2) continue;
    const prefix = entry.type === 'tournament' ? 'trn' : 'srv';
    const id = makeActivityId(prefix, normKey);
    const alreadyCovered = [...clusters.values()].some((c) => {
      if (c.type !== entry.type) return false;
      const inter = entry.broadcasts.filter((b) => c.members.has(`${b.broadcastKey}|${b.date}`)).length;
      return inter >= entry.broadcasts.length;
    });
    if (alreadyCovered) continue;
    const cluster = ensureCluster(id, entry.title, entry.type);
    for (const b of entry.broadcasts) addBroadcastMember(cluster, b, entry.title);
  }

  // Pass 3: Collab broadcasts (grouped by recurring series/game if >=2 dates, plus consolidated general collab if >=2)
  const collabBroadcasts = [];
  for (const b of broadcasts) {
    const partners = extractParenthesizedPartners(b.title);
    const hasCollabCue = partners.length > 0 || COLLAB_RE.test(b.title);
    if (!hasCollabCue) continue;
    // Skip broadcasts already belonging solely to a tournament bracket unless explicit collab
    collabBroadcasts.push({ b, partners });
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

  // Pass 4: Single-player / campaign story playthroughs (>=2 dates with explicit story/episode cues)
  const storyByCat = new Map();
  for (const b of broadcasts) {
    const cat = b.category;
    if (!cat || PVP_NON_STORY_CATS.has(cat)) continue;
    if (!STORY_RE.test(b.title) && !b.changeTitles.some((t) => STORY_RE.test(t))) continue;
    if (!storyByCat.has(cat)) storyByCat.set(cat, []);
    storyByCat.get(cat).push(b);
  }
  for (const [cat, list] of storyByCat.entries()) {
    const distinctDates = new Set(list.map((b) => b.date)).size;
    if (distinctDates < 2) continue;
    const title = `${cat} 스토리`;
    const id = makeActivityId('story', `story:${cat.toLowerCase()}`);
    const cluster = ensureCluster(id, title, 'story', cat);
    for (const b of list) addBroadcastMember(cluster, b, `${cat} 스토리 진행`);
  }

  // Split multi-season (>=90d gap) tournament/server clusters so distinct seasons (e.g. 2025 vs 2026) never form 200-364d bars.
  const splitGapDays = 90;
  const splitClusters = new Map();
  for (const cluster of clusters.values()) {
    const membersList = [...cluster.members.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (!membersList.length) continue;
    if (cluster.type === 'collab' || cluster.type === 'story') {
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

    const statements = [...curatedAttachmentStatements];
    for (const delId of deleteIds) {
      statements.push(store.DB.prepare('DELETE FROM dayline_activity_memberships WHERE activity_id = ?').bind(delId));
      statements.push(store.DB.prepare('DELETE FROM dayline_activities WHERE activity_id = ?').bind(delId));
    }

    for (const c of activeClusters) {
      const dbType = c.type === 'story' ? 'event' : c.type;
      if (!VALID_ACTIVITY_TYPES.has(dbType)) continue;

      const dates = [...new Set([...c.members.values()].map((m) => m.date))].sort();
      const officialRanges = dates.map((d) => ({ startDate: d, endDate: d }));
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
        JSON.stringify(officialRanges),
        JSON.stringify([...c.aliases]),
        summary,
        JSON.stringify(['auto_extracted']),
        nowIso,
      ));

      statements.push(store.DB.prepare('DELETE FROM dayline_activity_memberships WHERE activity_id = ?').bind(c.id));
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

    const storyIds = [];
    const collabIds = [];
    const serverIds = [];
    const tournamentIds = [];
    const watchpartyIds = [];
    const { results: allLiveRows } = await store.DB.prepare(
      `SELECT activity_id, activity_type, source_ids_json FROM dayline_activities WHERE withdrawn = 0`
    ).all();
    for (const row of allLiveRows || []) {
      let srcIds = [];
      try { srcIds = JSON.parse(row.source_ids_json || '[]'); } catch { srcIds = []; }
      if (srcIds.includes('watchparty')) watchpartyIds.push(row.activity_id);
      else if (row.activity_type === 'event') storyIds.push(row.activity_id);
      else if (row.activity_type === 'collab') collabIds.push(row.activity_id);
      else if (row.activity_type === 'server') serverIds.push(row.activity_id);
      else if (row.activity_type === 'tournament') tournamentIds.push(row.activity_id);
    }

    const taxSync = await syncTaxonomyAndPackFiles(workspaceDir, {
      storyIds,
      collabIds,
      serverIds,
      tournamentIds,
      watchpartyIds,
      removeIds: [...deleteIds, ...withdrawnIds],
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
        tournament: tournamentIds.length,
        server: serverIds.length,
        collab: collabIds.length,
        story: storyIds.length,
        watchparty: watchpartyIds.length,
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
