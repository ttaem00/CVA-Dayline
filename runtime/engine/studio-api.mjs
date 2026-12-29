import { canonicalCategory, detectTextCategories, normalizeCategoryKey } from '../viewer/category-aliases.js';
import { CONTENT, TYPES, ACCENTS, extractNamedActivityPrefix, gameArtworkKey, normalizeGameName, normalizeVisual } from '../viewer/content.js';
import { linksForDate, normalizeLinks } from '../viewer/links.js';
import { eventKind } from '../viewer/plan-view.js';
import { normalizeRecords } from '../viewer/records.js';
import { normalizeSchedule, preservedOutlook } from '../viewer/schedule-model.js';
import { contentHash, kstDate } from './model.mjs';

const VALID_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_MONTH_RE = /^20\d{2}-(?:0[1-9]|1[0-2])$/;
const VALID_IMAGE_ID_RE = /^(?:[a-f0-9-]{36}|[a-f0-9]{64})\.(?:webp|png|jpg)$/;
const VALID_ACTIVITY_TYPES = new Set(['server', 'collab', 'tournament', 'story', 'watchparty', 'event']);
const VALID_PARTICIPATION_ROLES = new Set(['actual_participation', 'practice', 'spectating', 'prep', 'recap', 'mention']);

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function cleanStr(val, maxLen = 200) {
  return String(val ?? '').trim().slice(0, maxLen);
}

function resolveBroadcastKeyFromRecord(row) {
  const details = safeJsonParse(row?.details_json || row?.detailsJson || '{}', {});
  if (details?.broadcastId) return String(details.broadcastId);
  const id = String(row?.record_id || row?.id || '');
  if (/^[1-9]\d{0,19}$/.test(id)) return `chzzk:${id}`;
  return `record:${row?.source || 'manual'}:${id}`;
}

export async function sha256WithdrawnKey(key) {
  const bytes = new TextEncoder().encode('cva-withdrawn:v1:' + String(key || '').trim());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function syncWithdrawnHash(db, keys, targetType, isWithdrawn, nowIso) {
  const list = [...new Set((Array.isArray(keys) ? keys : [keys]).map((k) => String(k || '').trim()).filter(Boolean))];
  if (!list.length) return;
  try {
    const exists = await db.prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'cva_dayline_withdrawn_hashes'`,
    ).first();
    if (!exists?.ok) return;
    for (const k of list) {
      const h = await sha256WithdrawnKey(k);
      if (isWithdrawn) {
        await db.prepare(
          `INSERT INTO cva_dayline_withdrawn_hashes (key_hash, target_type, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key_hash) DO UPDATE SET target_type = excluded.target_type`,
        ).bind(h, targetType, nowIso).run();
      } else {
        await db.prepare(`DELETE FROM cva_dayline_withdrawn_hashes WHERE key_hash = ?`).bind(h).run();
      }
    }
  } catch {
    // D1 deployments without cva_dayline_withdrawn_hashes safely skip local SQLite tombstones.
  }
}

async function ensureScheduleRow(db, streamerName = 'Creator') {
  const existing = await db.prepare('SELECT * FROM schedule_state WHERE id = 1').first();
  if (existing) return existing;
  const initDraft = {
    streamer: cleanStr(streamerName, 80) || 'Creator',
    timezone: 'Asia/Seoul',
    notice: '',
    events: [],
  };
  await db.prepare(
    `INSERT OR IGNORE INTO schedule_state (id, draft_version, draft_json, published_version, published_json, published_at)
     VALUES (1, 0, ?, 0, NULL, NULL)`,
  ).bind(JSON.stringify(initDraft)).run();
  return (await db.prepare('SELECT * FROM schedule_state WHERE id = 1').first()) || {
    id: 1,
    draft_version: 0,
    draft_json: JSON.stringify(initDraft),
    published_version: 0,
    published_json: null,
    published_at: null,
  };
}

async function bumpArchiveStateVersion(db) {
  try {
    await db.prepare('UPDATE dayline_archive_state SET version = version + 1 WHERE id = 1').run();
  } catch {
    // Ignore when archive state table has not been populated yet.
  }
}

async function readOptionalOverviewTable(db, table, sql, ...bindings) {
  try {
    return await db.prepare(sql).bind(...bindings).all();
  } catch (error) {
    const missingTable = /\bno such table:[ \t]+(?:main\.)?([a-z_][a-z0-9_]*)\b/i.exec(error?.message || '')?.[1];
    if (missingTable !== table) throw error;
    return { results: [] };
  }
}

const DAY_MS = 86_400_000;
const TALK_SUGGESTION = '저챗 · 소통';
const TALK_KEYS = new Set([
  TALK_SUGGESTION, CONTENT.talk.label, '저챗', '저스트채팅', '소통', '토크', 'Just Chatting', 'talk',
].map(normalizeCategoryKey));

function getQuickPlanSuggestions(broadcasts, plans, activities, artwork, today) {
  const todayMs = Date.parse(today);
  const ageOn = (date) => (todayMs - Date.parse(date)) / DAY_MS;
  const namesForPlan = (plan) => [plan.gameName, plan.title, extractNamedActivityPrefix(plan.title)].map(normalizeCategoryKey);
  const broadcastPlans = plans.filter((plan) => VALID_DATE_RE.test(plan?.date || '') && eventKind(plan) === 'broadcast' && !plan.outlook);
  const activityByAlias = new Map();
  const activityInfo = new Map();
  const activityNamesByBroadcast = new Map();

  for (const activity of activities) {
    if (activity.withdrawn) continue;
    const name = normalizeGameName(activity.title);
    if (!name) continue;
    const key = normalizeCategoryKey(name);
    const aliases = new Set([name, ...activity.aliases].map(normalizeCategoryKey).filter(Boolean));
    for (const alias of aliases) if (!activityByAlias.has(alias)) activityByAlias.set(alias, name);
    const ranges = activity.officialRanges.filter((range) => (
      VALID_DATE_RE.test(range?.startDate || '') && VALID_DATE_RE.test(range?.endDate || '') && range.startDate <= range.endDate
    ));
    const memberDates = new Set(activity.members.map((member) => member.date));
    // Legacy producers store participation dates as singleton ranges. An explicit
    // confirmed calendar entry can corroborate an otherwise ambiguous singleton.
    const hasOfficialRange = ranges.some(({ startDate, endDate }) => (
      startDate !== endDate || !memberDates.has(startDate) ||
      broadcastPlans.some((plan) => plan.date === startDate && plan.status === 'confirmed' &&
        namesForPlan(plan).some((alias) => aliases.has(alias)))
    ));
    const expired = hasOfficialRange && ranges.every(({ endDate }) => endDate < today);
    const recurring = activity.activityType === 'server' || activity.activityType === 'story' ||
      activity.sourceIds.includes('story');
    const ongoing = !expired && recurring && ranges.some(({ startDate, endDate }) => startDate <= today && today <= endDate);
    const recentParticipation = recurring && activity.members.some(({ role, date }) => {
      const age = ageOn(date);
      return role === 'actual_participation' && age >= 0 && age <= 90;
    });
    activityInfo.set(key, { name, expired, recurring, ongoing, recentParticipation, planned: false });

    for (const { broadcastKey, role } of activity.members) {
      if (role !== 'actual_participation' && role !== 'spectating') continue;
      const names = activityNamesByBroadcast.get(broadcastKey) || [];
      names.push(name);
      activityNamesByBroadcast.set(broadcastKey, names);
    }
  }

  const scores = new Map();
  const observedStarts = new Set();
  function countOccurrence(names, date, id, startAt, isPlan) {
    const age = ageOn(date);
    if (!Number.isFinite(age) || (isPlan ? age > 0 : age < 0 || age > 90)) return;
    const weight = Math.exp(-Math.max(age, 0) / 30);
    const startMs = Date.parse(startAt);
    for (const value of names) {
      const name = activityByAlias.get(normalizeCategoryKey(value)) || normalizeGameName(canonicalCategory(value));
      const key = normalizeCategoryKey(name);
      const info = activityInfo.get(key);
      if (!key || TALK_KEYS.has(key.replace(/[・•\/]/g, '')) || info?.expired) continue;
      if (isPlan && info?.recurring) info.planned = true;
      if (Number.isFinite(startMs)) {
        const startKey = key + ':' + startMs;
        if (isPlan && observedStarts.has(startKey)) continue;
        if (!isPlan) observedStarts.add(startKey);
      }
      const candidate = scores.get(key) || { key, name, score: 0, latest: '', seen: new Set() };
      if (candidate.seen.has(id)) continue;
      candidate.seen.add(id);
      candidate.score += weight;
      if (date > candidate.latest) candidate.latest = date;
      scores.set(key, candidate);
    }
  }

  for (const broadcast of broadcasts) {
    if (broadcast.withdrawn) continue;
    countOccurrence([
      broadcast.category,
      ...broadcast.changes.map((change) => change?.category),
      ...broadcast.gameChapters.map((chapter) => chapter?.category || chapter?.gameName),
      ...(activityNamesByBroadcast.get(broadcast.broadcastKey) || []),
    ], broadcast.date, broadcast.broadcastKey, broadcast.broadcastStartAt, false);
  }
  for (const plan of broadcastPlans) {
    if (plan.date < today) continue;
    const activityName = namesForPlan(plan).map((key) => activityByAlias.get(key)).find(Boolean);
    const names = plan.gameName || activityName ? [plan.gameName, activityName] : detectTextCategories(plan.title);
    countOccurrence(names, plan.date, 'plan:' + plan.id, plan.startAt, true);
  }

  const ranked = [...scores.values()].sort((a, b) => (
    b.score - a.score || b.latest.localeCompare(a.latest) || a.name.localeCompare(b.name, 'ko')
  ));
  const registeredNames = new Map();
  for (const { name } of artwork) {
    const artworkKey = normalizeCategoryKey(name);
    const contentKey = normalizeCategoryKey(activityByAlias.get(artworkKey) || canonicalCategory(name));
    if (!registeredNames.has(contentKey) || artworkKey === contentKey) registeredNames.set(contentKey, name);
  }
  const suggestionFor = (name) => ({ name, gameName: registeredNames.get(normalizeCategoryKey(name)) || name });
  const suggestions = ranked.filter(({ key }) => !activityInfo.get(key)?.recurring).slice(0, 4)
    .map(({ name }) => suggestionFor(name));
  const active = ranked.find(({ key }) => {
    const info = activityInfo.get(key);
    return info?.ongoing || (info?.recentParticipation && info.planned);
  }) || [...activityInfo.values()].find(({ ongoing }) => ongoing);
  if (active) suggestions.push(suggestionFor(active.name));
  return [...suggestions, { name: TALK_SUGGESTION, gameName: '' }];
}

export async function getStudioOverview(db, query = new URLSearchParams(), { streamerName = 'Creator', nowMs = Date.now() } = {}) {
  const quickPlanOnly = query?.get?.('view') === 'quick-plan';
  const qRaw = String(query?.get?.('q') || '').trim().toLowerCase();
  const monthFilter = String(query?.get?.('month') || '').trim();
  const filterMode = String(query?.get?.('filter') || 'all').trim().toLowerCase();
  const row = await ensureScheduleRow(db, streamerName);
  const draft = safeJsonParse(row.draft_json, { streamer: streamerName, timezone: 'Asia/Seoul', notice: '', events: [] });
  const published = row.published_json ? safeJsonParse(row.published_json, null) : null;

  // Keep the editorial list bounded while ranking from the complete recent date range.
  const today = kstDate(new Date(nowMs));
  const recommendationStartDate = new Date(Date.parse(today) - 90 * DAY_MS).toISOString().slice(0, 10);

  const recordScope = quickPlanOnly
    ? 'SELECT rowid AS row_id, 0 AS in_overview FROM broadcast_records WHERE local_date BETWEEN ? AND ?'
    : `SELECT row_id, MAX(in_overview) AS in_overview FROM (
         SELECT row_id, 1 AS in_overview FROM (
           SELECT rowid AS row_id FROM broadcast_records
           WHERE local_date IS NOT NULL
           ORDER BY start_at DESC LIMIT 600
         )
         UNION ALL
         SELECT rowid, 0 FROM broadcast_records WHERE local_date BETWEEN ? AND ?
       ) GROUP BY row_id`;

  const curationFields = quickPlanOnly
    ? 'broadcast_key, game_chapters_json, withdrawn'
    : `broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch,
       scenes_json, game_chapters_json, score_snapshot_json, manager_locked, withdrawn, updated_at`;
  const recordFields = quickPlanOnly ? '' : 'r.end_at AS endAt, r.title, r.visual_json AS visualJson, r.updated_at AS updatedAt,';

  const [recRes, actRes, memRes, vidRes, relRes, artRes] = await Promise.all([
    db.prepare(
      `WITH selected_record_ids AS (${recordScope})
       SELECT r.source, r.record_id AS id, r.local_date AS date, r.start_at AS startAt,
              ${recordFields}
              r.category, r.details_json AS detailsJson, s.in_overview AS inOverview
       FROM selected_record_ids AS s JOIN broadcast_records AS r ON r.rowid = s.row_id
       ORDER BY r.start_at DESC, r.rowid`,
    ).bind(recommendationStartDate, today).all(),
    readOptionalOverviewTable(db, 'dayline_activities',
      `SELECT activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at
       FROM dayline_activities ORDER BY withdrawn ASC, updated_at DESC`,
    ),
    readOptionalOverviewTable(db, 'dayline_activity_memberships',
      `SELECT activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at
       FROM dayline_activity_memberships ORDER BY local_date DESC`,
    ),
    quickPlanOnly ? null : readOptionalOverviewTable(db, 'dayline_archive_videos',
      `SELECT platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status
       FROM dayline_archive_videos
       WHERE platform = 'youtube' AND video_kind IN ('youtube_edit', 'youtube_short', 'youtube_full_replay')
       ORDER BY published_on DESC LIMIT 500`,
    ),
    quickPlanOnly ? null : readOptionalOverviewTable(db, 'dayline_archive_relations',
      `SELECT platform, video_id, local_date, relation, source_url, evidence
       FROM dayline_archive_relations WHERE platform = 'youtube'`,
    ),
    readOptionalOverviewTable(db, 'schedule_game_artwork',
      `SELECT game_key AS gameKey, game_name AS name, image_id AS imageId FROM schedule_game_artwork ORDER BY game_key`,
    ),
  ]);

  const recordRows = recRes.results || [];
  const broadcastKeys = recordRows.map(r =>
    resolveBroadcastKeyFromRecord({ source: r.source, record_id: r.id, details_json: r.detailsJson }));
  const curRes = await readOptionalOverviewTable(db, 'dayline_curations',
    `SELECT ${curationFields} FROM dayline_curations
     WHERE broadcast_key IN (SELECT value FROM json_each(?))`, JSON.stringify(broadcastKeys));

  const curationMap = new Map();
  for (const c of curRes.results || []) {
    if (c?.broadcast_key) curationMap.set(c.broadcast_key, c);
  }

  const actsByBroadcast = new Map();
  const actMembersMap = new Map();
  for (const m of memRes.results || []) {
    if (!m?.activity_id || !m?.broadcast_key) continue;
    if (!actMembersMap.has(m.activity_id)) actMembersMap.set(m.activity_id, []);
    actMembersMap.get(m.activity_id).push({
      broadcastKey: m.broadcast_key,
      date: m.local_date,
      role: m.participation_role,
      managerLocked: String(m.evidence || '').includes('manager_locked'),
    });
    if (!actsByBroadcast.has(m.broadcast_key)) actsByBroadcast.set(m.broadcast_key, []);
    actsByBroadcast.get(m.broadcast_key).push(m.activity_id);
  }

  const recommendationBroadcasts = recordRows.map((r, index) => {
    const details = safeJsonParse(r.detailsJson, {});
    const bKey = broadcastKeys[index];
    const cur = curationMap.get(bKey) || null;
    const gameChapters = safeJsonParse(cur?.game_chapters_json, []);
    const forSuggestions = {
      broadcastKey: bKey,
      date: r.date,
      category: r.category || '',
      changes: Array.isArray(details?.changes) ? details.changes : [],
      broadcastStartAt: details?.broadcastStartAt || r.startAt,
      gameChapters: Array.isArray(gameChapters) ? gameChapters : [],
      withdrawn: Boolean(details?.withdrawn === true || cur?.withdrawn === 1),
    };
    if (quickPlanOnly) return forSuggestions;
    const visual = safeJsonParse(r.visualJson, {});
    const scoreSnap = safeJsonParse(cur?.score_snapshot_json, {});
    return {
      ...forSuggestions,
      source: r.source,
      id: r.id,
      startAt: r.startAt,
      endAt: r.endAt,
      title: r.title,
      visual,
      links: Array.isArray(details?.links) ? details.links : [],
      originalVodId: details?.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.id)) ? String(r.id) : null),
      isKey: Boolean(cur?.is_key === 1),
      curationSource: cur?.curation_source || '',
      displayTitle: cur?.display_title || visual?.displayName || '',
      roleLabel: cur?.role_label || '',
      whatHappened: cur?.what_happened || '',
      whyWatch: cur?.why_watch || '',
      score: scoreSnap?.value ?? null,
      activityIds: [...new Set(actsByBroadcast.get(bKey) || [])],
      managerLocked: Boolean(details?.managerLocked === true || cur?.manager_locked === 1),
      updatedAt: cur?.updated_at || r.updatedAt,
    };
  });

  const allBroadcasts = recommendationBroadcasts.filter((_, index) => recordRows[index].inOverview === 1);

  const relsByVideo = new Map();
  for (const rel of relRes?.results || []) {
    if (!rel?.video_id) continue;
    if (!relsByVideo.has(rel.video_id)) relsByVideo.set(rel.video_id, []);
    relsByVideo.get(rel.video_id).push({
      localDate: rel.local_date,
      relation: rel.relation,
      evidence: rel.evidence || '',
    });
  }

  const allVideos = (vidRes?.results || []).map((v) => {
    const meta = safeJsonParse(v.metadata_json, {});
    const rels = relsByVideo.get(v.video_id) || [];
    const targetKeys = new Set();
    for (const rel of rels) {
      for (const m of String(rel.evidence || '').matchAll(/target:([^\s]+)/g)) {
        targetKeys.add(m[1]);
      }
    }
    const broadcastDates = [...new Set([
      ...(Array.isArray(meta.broadcastDates) ? meta.broadcastDates : []),
      ...rels.filter((r) => r.relation !== 'upload').map((r) => r.localDate),
    ].filter(Boolean))].sort();
    return {
      platform: v.platform,
      videoId: v.video_id,
      videoKind: v.video_kind,
      title: v.title || '',
      publishedOn: v.published_on || meta.publishedOn || '',
      durationSeconds: meta.durationSeconds ?? null,
      thumbnailUrl: meta.thumbnailUrl || `https://i.ytimg.com/vi/${v.video_id}/hqdefault.jpg`,
      playbackStatus: v.playback_status || 'playable',
      matchStatus: v.match_status || meta.matchStatus || 'unmatched',
      topicHint: meta.topicHint || '',
      explicitCategories: Array.isArray(meta.explicitCategories) ? meta.explicitCategories : [],
      explicitActivityIds: Array.isArray(meta.explicitActivityIds) ? meta.explicitActivityIds : [],
      broadcastDates,
      matchedBroadcastKeys: [...targetKeys],
      relations: rels,
      agentStandaloneLocked: meta.agentStandaloneLocked === true,
      managerLocked: meta.managerLocked === true,
      withdrawn: v.playback_status === 'withdrawn' || meta.withdrawn === true,
    };
  });

  const activities = (actRes.results || []).map((a) => {
    const rawSourceIds = safeJsonParse(a.source_ids_json, []);
    const srcIds = Array.isArray(rawSourceIds) ? rawSourceIds : [];
    const ranges = safeJsonParse(a.official_ranges_json, []);
    const aliases = safeJsonParse(a.aliases_json, []);
    const members = actMembersMap.get(a.activity_id) || [];
    return {
      activityId: a.activity_id,
      title: a.title,
      activityType: a.activity_type,
      semanticType: a.activity_type !== 'event' ? a.activity_type
        : srcIds.includes('watchparty') ? 'watchparty'
        : srcIds.includes('story') || (srcIds.includes('auto_extracted') && /^story-/.test(a.activity_id)) ? 'story' : 'event',
      summary: a.summary || '',
      aliases: Array.isArray(aliases) ? aliases : [],
      officialRanges: Array.isArray(ranges) ? ranges : [],
      sourceIds: srcIds,
      members,
      memberCount: members.length,
      managerLocked: srcIds.includes('manager_locked') || srcIds.includes('manager'),
      withdrawn: a.withdrawn === 1,
      updatedAt: a.updated_at,
    };
  });

  const quickPlanSuggestions = getQuickPlanSuggestions(
    recommendationBroadcasts, Array.isArray(draft?.events) ? draft.events : [], activities, artRes.results || [], today,
  );
  if (quickPlanOnly) return { quickPlanSuggestions };

  const matchesSearch = (text) => !qRaw || String(text || '').toLowerCase().includes(qRaw);
  const broadcasts = allBroadcasts.filter((b) => {
    if (monthFilter && VALID_MONTH_RE.test(monthFilter) && !String(b.date || '').startsWith(monthFilter)) return false;
    if (filterMode === 'locked' && !b.managerLocked) return false;
    if (filterMode === 'withdrawn' && !b.withdrawn) return false;
    if (filterMode === 'uncurated' && b.whatHappened) return false;
    return matchesSearch([b.date, b.title, b.displayTitle, b.category, b.roleLabel, b.whatHappened].join(' '));
  });
  const youtubeEdits = allVideos.filter((v) => {
    if (filterMode === 'locked' && !v.managerLocked) return false;
    if (filterMode === 'withdrawn' && !v.withdrawn) return false;
    if (filterMode === 'unmatched_edits' && (v.videoKind !== 'youtube_edit' || v.matchStatus !== 'unmatched' || v.withdrawn)) return false;
    return matchesSearch([v.publishedOn, v.title, v.topicHint, v.videoId, ...(v.explicitCategories || [])].join(' '));
  });

  return {
    nowIso: new Date(nowMs).toISOString(),
    scheduleState: {
      draft,
      draftVersion: row.draft_version || 0,
      draftHash: await contentHash(draft),
      published,
      publishedVersion: row.published_version || 0,
      publishedAt: row.published_at || null,
    },
    broadcasts,
    activities: activities.filter((a) => matchesSearch([a.title, a.summary, ...(a.aliases || [])].join(' '))),
    youtubeEdits,
    gameArtwork: artRes.results || [],
    quickPlanSuggestions,
    counts: {
      totalBroadcasts: allBroadcasts.length,
      lockedBroadcasts: allBroadcasts.filter((b) => b.managerLocked).length,
      withdrawnBroadcasts: allBroadcasts.filter((b) => b.withdrawn).length,
      uncuratedBroadcasts: allBroadcasts.filter((b) => !b.whatHappened && !b.withdrawn).length,
      totalActivities: activities.length,
      totalYoutubeVideos: allVideos.length,
      unmatchedEdits: allVideos.filter((v) => v.videoKind === 'youtube_edit' && v.matchStatus === 'unmatched' && !v.withdrawn).length,
      gameArtworkCount: (artRes.results || []).length,
    },
  };
}

async function applyScheduleMutation(db, {
  streamerName = 'Creator',
  baseVersion = null,
  publish = true,
  editorEmail = 'studio-manager',
  publishChangeOnly = false,
  mutateFn,
  nowMs = Date.now(),
}) {
  const row = await ensureScheduleRow(db, streamerName);
  const currentDraft = normalizeSchedule(safeJsonParse(row.draft_json, {
    streamer: streamerName,
    timezone: 'Asia/Seoul',
    notice: '',
    events: [],
  }));
  if (baseVersion != null && Number.isSafeInteger(Number(baseVersion)) && Number(baseVersion) !== row.draft_version) {
    throw new Error('SCHEDULE_DRAFT_VERSION_CONFLICT');
  }
  const nextDraft = normalizeSchedule(await mutateFn(structuredClone(currentDraft)));
  const draftJson = JSON.stringify(nextDraft);
  const nextDraftVersion = (row.draft_version || 0) + 1;
  const nowIso = new Date(nowMs).toISOString();

  if (!publish) {
    const res = await db.prepare(
      `UPDATE schedule_state SET draft_json = ?, draft_version = ? WHERE id = 1 AND draft_version = ?`,
    ).bind(draftJson, nextDraftVersion, row.draft_version || 0).run();
    if (res?.meta?.changes === 0) throw new Error('SCHEDULE_DRAFT_VERSION_CONFLICT');
    return {
      ok: true,
      published: false,
      draft: nextDraft,
      draftVersion: nextDraftVersion,
      draftHash: await contentHash(nextDraft),
      publishedVersion: row.published_version || 0,
    };
  }

  // A café approval authorizes this event only. Apply it separately to the
  // stored publication, including when the creator has never published a plan.
  const publicJson = publishChangeOnly
    ? JSON.stringify(normalizeSchedule(await mutateFn(normalizeSchedule(
      row.published_json ? JSON.parse(row.published_json) : { streamer: streamerName, events: [] },
    ))))
    : draftJson;
  const nextPubVersion = (row.published_version || 0) + 1;
  const batchRes = await db.batch([
    db.prepare(
      `UPDATE schedule_state
       SET draft_json = ?, draft_version = ?, published_json = ?, published_version = ?, published_at = ?
       WHERE id = 1 AND draft_version = ?`,
    ).bind(draftJson, nextDraftVersion, publicJson, nextPubVersion, nowIso, row.draft_version || 0),
    db.prepare(
      `INSERT INTO schedule_revisions (version, content_json, published_at, editor_email)
       SELECT ?, ?, ?, ? WHERE EXISTS (
         SELECT 1 FROM schedule_state WHERE id = 1 AND published_version = ? AND published_json = ?
       )`,
    ).bind(nextPubVersion, publicJson, nowIso, cleanStr(editorEmail, 120) || 'studio-manager', nextPubVersion, publicJson),
  ]);
  if (batchRes[0]?.meta?.changes === 0) throw new Error('SCHEDULE_DRAFT_VERSION_CONFLICT');
  await bumpArchiveStateVersion(db);
  return {
    ok: true,
    published: true,
    draft: nextDraft,
    draftVersion: nextDraftVersion,
    draftHash: await contentHash(nextDraft),
    publishedVersion: nextPubVersion,
    publishedAt: nowIso,
  };
}

export async function upsertSchedulePlanOp(db, input, opts = {}) {
  if (!input || typeof input !== 'object') throw new Error('INVALID_PLAN_INPUT');
  const date = cleanStr(input.date, 10);
  const title = cleanStr(input.title || (input.kind === 'off' ? '휴방' : ''), 160);
  const kind = input.kind === 'off' ? 'off' : 'broadcast';
  const status = input.status === 'tentative' ? 'tentative' : 'confirmed';
  if (!VALID_DATE_RE.test(date)) throw new Error('INVALID_DATE');
  if (!title) throw new Error('INVALID_TITLE');

  let startAt = null;
  if (kind !== 'off' && input.startAt) {
    startAt = cleanStr(input.startAt, 35);
  } else if (kind !== 'off' && input.time && /^\d{2}:\d{2}$/.test(String(input.time).trim())) {
    startAt = `${date}T${String(input.time).trim()}:00+09:00`;
  }

  const id = cleanStr(input.id, 80) || `event-${crypto.randomUUID()}`;
  const displayName = cleanStr(input.displayName, 160);
  const gameName = input.gameName ? normalizeGameName(String(input.gameName)) : null;
  const visualInput = input.visual && typeof input.visual === 'object' ? { ...input.visual } : {};
  if (displayName) visualInput.displayName = displayName;

  const entry = {
    id,
    date,
    kind,
    startAt,
    title,
    status,
    details: cleanStr(input.details ?? '', 1000),
    condition: status === 'tentative' ? cleanStr(input.condition ?? '', 180) : '',
    ...(gameName && kind !== 'off' ? { gameName } : {}),
    ...(Array.isArray(input.links) ? { links: linksForDate(input.links, date) } : {}),
    ...(kind !== 'off' && (Object.keys(visualInput).length > 0) ? { visual: normalizeVisual(visualInput) } : {}),
    ...(input.outlook != null ? { outlook: input.outlook } : {}),
  };

  const res = await applyScheduleMutation(db, {
    ...opts,
    baseVersion: input.baseVersion ?? null,
    publish: input.publish !== false,
    mutateFn(draft) {
      const prev = draft.events.find((e) => e.id === entry.id);
      if (!prev && draft.events.some((e) => e.date === entry.date && e.title === entry.title)) {
        throw new Error(`DUPLICATE_EVENT_ON_DATE:${entry.date}`);
      }
      if (prev?.outlook !== undefined && entry.outlook === undefined) {
        entry.outlook = preservedOutlook(prev, entry);
      }
      const nextEvents = draft.events.filter((e) => e.id !== entry.id);
      nextEvents.push(entry);
      return { ...draft, events: nextEvents };
    },
  });
  return { ...res, event: entry };
}

export async function removeSchedulePlanOp(db, input, opts = {}) {
  const removeId = cleanStr(input?.id, 80);
  if (!removeId) throw new Error('EVENT_ID_REQUIRED');
  let removed = null;
  const res = await applyScheduleMutation(db, {
    ...opts,
    baseVersion: input?.baseVersion ?? null,
    publish: input?.publish !== false,
    mutateFn(draft) {
      removed = draft.events.find((e) => e.id === removeId) || null;
      return { ...draft, events: draft.events.filter((e) => e.id !== removeId) };
    },
  });
  return { ...res, removedId: removeId, existed: Boolean(removed) };
}

export async function batchUpsertSchedulePlansOp(db, input, opts = {}) {
  const rawItems = Array.isArray(input?.items) ? input.items : [];
  if (!rawItems.length || rawItems.length > 31) {
    throw new Error('BATCH_ITEMS_REQUIRED');
  }
  const normalizedItems = rawItems.map((item) => {
    const date = cleanStr(item?.date, 10);
    const kind = item?.kind === 'off' ? 'off' : 'broadcast';
    const title = cleanStr(item?.title || (kind === 'off' ? '휴방' : ''), 160);
    const status = item?.status === 'tentative' ? 'tentative' : 'confirmed';
    if (!VALID_DATE_RE.test(date)) throw new Error(`INVALID_DATE:${date}`);
    if (!title) throw new Error('INVALID_TITLE');
    let startAt = null;
    if (kind !== 'off' && item?.startAt) {
      startAt = cleanStr(item.startAt, 35);
    } else if (kind !== 'off' && item?.time && /^\d{2}:\d{2}$/.test(String(item.time).trim())) {
      startAt = `${date}T${String(item.time).trim()}:00+09:00`;
    }
    const gameName = item?.gameName && kind !== 'off' ? normalizeGameName(String(item.gameName)) : null;
    return {
      id: cleanStr(item?.id, 80) && !String(item.id).startsWith('smart-') ? cleanStr(item.id, 80) : `event-${crypto.randomUUID()}`,
      date,
      kind,
      startAt,
      title,
      status,
      details: cleanStr(item?.details ?? '', 1000),
      condition: status === 'tentative' ? cleanStr(item?.condition ?? '', 180) : '',
      ...(gameName ? { gameName } : {}),
    };
  });

  let addedCount = 0;
  let updatedCount = 0;
  const savedEvents = [];
  const res = await applyScheduleMutation(db, {
    ...opts,
    baseVersion: input?.baseVersion ?? null,
    publish: input?.publish !== false,
    mutateFn(draft) {
      let nextEvents = [...draft.events];
      for (const entry of normalizedItems) {
        const dupIdx = nextEvents.findIndex((e) => e.id === entry.id || (e.date === entry.date && e.title === entry.title));
        if (dupIdx >= 0) {
          const prev = nextEvents[dupIdx];
          const merged = {
            ...entry,
            id: prev.id,
            ...(prev.links ? { links: prev.links } : {}),
            ...(prev.visual ? { visual: prev.visual } : {}),
          };
          nextEvents[dupIdx] = merged;
          savedEvents.push(merged);
          updatedCount += 1;
        } else {
          nextEvents.push(entry);
          savedEvents.push(entry);
          addedCount += 1;
        }
      }
      return { ...draft, events: nextEvents };
    },
  });
  return { ...res, addedCount, updatedCount, events: savedEvents };
}

export async function moveOrCloneSchedulePlanOp(db, input, opts = {}) {
  const id = cleanStr(input?.id, 80);
  if (!id) throw new Error('EVENT_ID_REQUIRED');
  const targetDate = input?.targetDate ? cleanStr(input.targetDate, 10) : '';
  if (targetDate && !VALID_DATE_RE.test(targetDate)) throw new Error('INVALID_DATE');
  const clone = Boolean(input?.clone);
  const cycleStatus = Boolean(input?.cycleStatus);

  let updatedEvent = null;
  let previousEvent = null;
  const res = await applyScheduleMutation(db, {
    ...opts,
    baseVersion: input?.baseVersion ?? null,
    publish: input?.publish !== false,
    mutateFn(draft) {
      const idx = draft.events.findIndex((e) => e.id === id);
      if (idx < 0) throw new Error('EVENT_NOT_FOUND');
      const prev = draft.events[idx];
      previousEvent = prev;
      const nextDate = targetDate || prev.date;
      let nextKind = input?.kind === 'off' ? 'off' : (input?.kind === 'broadcast' ? 'broadcast' : prev.kind);
      let nextStatus = input?.status === 'tentative' ? 'tentative' : (input?.status === 'confirmed' ? 'confirmed' : prev.status);
      if (cycleStatus) {
        if (prev.kind !== 'off' && prev.status === 'confirmed') {
          nextKind = 'broadcast';
          nextStatus = 'tentative';
        } else if (prev.kind !== 'off' && prev.status === 'tentative') {
          nextKind = 'off';
          nextStatus = 'confirmed';
        } else {
          nextKind = 'broadcast';
          nextStatus = 'confirmed';
        }
      }

      const prevTime = prev.startAt && prev.startAt.length >= 16 ? prev.startAt.slice(11, 16) : null;
      const nextStartAt = nextKind === 'off' ? null : (prevTime ? `${nextDate}T${prevTime}:00+09:00` : null);
      let nextTitle = prev.title;
      if (nextKind === 'off' && prev.kind !== 'off' && prev.title !== '휴방') {
        nextTitle = prev.title.includes('휴방') ? prev.title : `${prev.title} (휴방)`;
      } else if (nextKind === 'broadcast' && prev.kind === 'off') {
        nextTitle = prev.title.replace(/\s*\(휴방\)$/, '') || '방송';
      }

      const candidate = {
        ...prev,
        id: clone ? `event-${crypto.randomUUID()}` : prev.id,
        date: nextDate,
        kind: nextKind,
        status: nextStatus,
        startAt: nextStartAt,
        title: nextTitle,
      };
      if (candidate.links?.length) {
        candidate.links = candidate.links.filter((l) => l.relation !== 'upload' || !l.publishedOn || l.publishedOn === nextDate);
      }

      const nextEvents = [...draft.events];
      if (clone) {
        if (nextEvents.some((e) => e.date === candidate.date && e.title === candidate.title)) {
          candidate.title = `${candidate.title} (복제)`.slice(0, 160);
        }
        nextEvents.push(candidate);
      } else {
        if (nextDate !== prev.date && nextEvents.some((e, i) => i !== idx && e.date === candidate.date && e.title === candidate.title)) {
          throw new Error(`DUPLICATE_EVENT_ON_DATE:${candidate.date}`);
        }
        nextEvents[idx] = candidate;
      }
      updatedEvent = candidate;
      return { ...draft, events: nextEvents };
    },
  });
  return { ...res, event: updatedEvent, previousEvent };
}

export async function updateScheduleMetaOp(db, input, opts = {}) {
  if (!input || typeof input !== 'object') throw new Error('INVALID_SCHEDULE_META');
  return applyScheduleMutation(db, {
    ...opts,
    baseVersion: input.baseVersion ?? null,
    publish: input.publish !== false,
    mutateFn(draft) {
      const next = { ...draft };
      if (input.streamer !== undefined) next.streamer = cleanStr(input.streamer, 80) || next.streamer;
      if (input.notice !== undefined) next.notice = cleanStr(input.notice, 1000);
      if (input.inferredRestMode !== undefined) {
        const mode = cleanStr(input.inferredRestMode, 24);
        if (!['rest', 'likely_rest'].includes(mode)) throw new Error('INVALID_INFERRED_REST_MODE');
        next.inferredRestMode = mode;
      }
      if (input.decoration && typeof input.decoration === 'object') {
        const month = cleanStr(input.decoration.month, 7);
        if (!VALID_MONTH_RE.test(month)) throw new Error('INVALID_DECORATION_MONTH');
        const nextDecorations = { ...(next.decorations || {}) };
        if (input.decoration.remove) {
          delete nextDecorations[month];
        } else {
          const theme = cleanStr(input.decoration.theme || 'orange', 24);
          if (!ACCENTS[theme] || theme === 'auto') throw new Error('INVALID_DECORATION_THEME');
          const imageId = normalizeVisual({ imageId: input.decoration.imageId || '' }).imageId;
          nextDecorations[month] = {
            title: cleanStr(input.decoration.title || '', 80),
            theme,
            imageId,
          };
        }
        next.decorations = nextDecorations;
      }
      if (input.linksByDate && typeof input.linksByDate === 'object') {
        const nextLinks = { ...(next.linksByDate || {}) };
        for (const [dt, links] of Object.entries(input.linksByDate)) {
          if (!VALID_DATE_RE.test(dt)) throw new Error(`INVALID_LINK_DATE:${dt}`);
          if (Array.isArray(links) && links.length > 0) {
            nextLinks[dt] = linksForDate(links, dt);
          } else {
            delete nextLinks[dt];
          }
        }
        if (Object.keys(nextLinks).length) next.linksByDate = nextLinks;
        else delete next.linksByDate;
      }
      return next;
    },
  });
}

export async function upsertRecordStudioOp(db, input, { nowMs = Date.now() } = {}) {
  if (!input || typeof input !== 'object') throw new Error('INVALID_RECORD_INPUT');
  const existingSource = cleanStr(input.existingSource, 32);
  const existingId = cleanStr(input.existingId || input.id, 120);
  const source = cleanStr(existingSource || input.source || 'manual', 32);
  const startAt = cleanStr(input.startAt, 35);
  const endAt = cleanStr(input.endAt, 35);
  const title = cleanStr(input.title, 500);
  const category = cleanStr(input.category || '', 120);
  const displayName = input.displayName !== undefined ? cleanStr(input.displayName, 160) : undefined;
  const visualInput = {
    ...(input.visual && typeof input.visual === 'object' ? input.visual : {}),
    ...(displayName !== undefined ? { displayName } : {}),
  };

  let existingRow = null;
  if (existingId && existingSource) {
    existingRow = await db.prepare(
      `SELECT source, record_id, visual_json, details_json FROM broadcast_records WHERE source = ? AND record_id = ?`,
    ).bind(existingSource, existingId).first();
  }
  const prevDetails = safeJsonParse(existingRow?.details_json || '{}', {});
  const prevVisual = safeJsonParse(existingRow?.visual_json || '{}', {});

  const [validated] = normalizeRecords([{
    source: ['csv', 'collector', 'manual', 'chzzk_vod'].includes(source) ? source : 'manual',
    startAt,
    endAt,
    title,
    category,
    ...(prevDetails.broadcastId ? { broadcastId: prevDetails.broadcastId, broadcastStartAt: prevDetails.broadcastStartAt || startAt } : {}),
    ...(input.changes !== undefined ? { changes: input.changes } : (Array.isArray(prevDetails.changes) ? { changes: prevDetails.changes } : {})),
    ...(input.links !== undefined ? { links: input.links } : (Array.isArray(prevDetails.links) ? { links: prevDetails.links } : {})),
    visual: normalizeVisual({ ...prevVisual, ...visualInput }),
  }]);

  const recordId = existingRow ? existingRow.record_id : (existingId || validated.id);
  const broadcastKey = resolveBroadcastKeyFromRecord({
    source,
    record_id: recordId,
    details_json: JSON.stringify(prevDetails),
  });
  const localDate = startAt.slice(0, 10);
  const nowIso = new Date(nowMs).toISOString();
  const managerLocked = input.managerLocked !== undefined ? Boolean(input.managerLocked) : Boolean(prevDetails.managerLocked);
  const withdrawn = input.withdrawn !== undefined ? Boolean(input.withdrawn) : Boolean(prevDetails.withdrawn);
  const nextDetails = {
    ...prevDetails,
    broadcastId: prevDetails.broadcastId || broadcastKey,
    broadcastStartAt: prevDetails.broadcastId && existingRow ? (prevDetails.broadcastStartAt || startAt) : startAt,
    changes: validated.changes || [],
    ...(validated.links !== undefined ? { links: validated.links } : {}),
    managerLocked,
    withdrawn,
  };
  const nextVisual = normalizeVisual({ ...prevVisual, ...visualInput });

  await db.batch([
    db.prepare(`
      INSERT INTO broadcast_records
        (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, record_id) DO UPDATE SET
        local_date = excluded.local_date,
        start_at = excluded.start_at,
        end_at = excluded.end_at,
        ended_ms = excluded.ended_ms,
        title = excluded.title,
        category = excluded.category,
        visual_json = excluded.visual_json,
        details_json = excluded.details_json,
        updated_at = excluded.updated_at
    `).bind(
      source,
      recordId,
      localDate,
      startAt,
      endAt,
      Date.parse(endAt),
      validated.title,
      validated.category,
      JSON.stringify(nextVisual),
      JSON.stringify(nextDetails),
      nowIso,
    ),
  ]);

  if (displayName !== undefined || input.managerLocked !== undefined || input.withdrawn !== undefined) {
    const existingCur = await db.prepare(
      `SELECT channel_id, is_key, role_label, display_title, what_happened, why_watch, manager_locked, withdrawn
       FROM dayline_curations WHERE broadcast_key = ?`,
    ).bind(broadcastKey).first();
    if (existingCur || displayName !== undefined || input.managerLocked !== undefined || input.withdrawn !== undefined) {
      await db.prepare(`
        INSERT INTO dayline_curations
          (broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch, manager_locked, withdrawn, updated_at)
        VALUES (?, ?, ?, 'manager', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(broadcast_key) DO UPDATE SET
          curation_source = 'manager',
          display_title = CASE WHEN ? IS NOT NULL THEN ? ELSE dayline_curations.display_title END,
          manager_locked = ?,
          withdrawn = ?,
          updated_at = excluded.updated_at
      `).bind(
        broadcastKey,
        existingCur?.channel_id || '',
        existingCur?.is_key || 0,
        existingCur?.role_label || '',
        displayName !== undefined ? displayName : (existingCur?.display_title || ''),
        existingCur?.what_happened || '',
        existingCur?.why_watch || '',
        managerLocked ? 1 : 0,
        withdrawn ? 1 : 0,
        nowIso,
        displayName !== undefined ? 1 : null,
        displayName || '',
        managerLocked ? 1 : 0,
        withdrawn ? 1 : 0,
      ).run();
    }
  }
  await syncWithdrawnHash(db, [broadcastKey, `${source}:${recordId}`, `record:${source}:${recordId}`, recordId], 'broadcast', withdrawn, nowIso);
  await bumpArchiveStateVersion(db);
  return {
    ok: true,
    source,
    recordId,
    broadcastKey,
    date: localDate,
    managerLocked,
    withdrawn,
  };
}

export async function deleteOrWithdrawRecordOp(db, input, { nowMs = Date.now() } = {}) {
  const source = cleanStr(input?.source, 32);
  const recordId = cleanStr(input?.recordId || input?.id, 120);
  const hardDelete = Boolean(input?.hardDelete);
  if (!source || !recordId) throw new Error('RECORD_IDENTITY_REQUIRED');
  const existing = await db.prepare(
    `SELECT source, record_id, details_json FROM broadcast_records WHERE source = ? AND record_id = ?`,
  ).bind(source, recordId).first();
  if (!existing) return { ok: true, existed: false };
  const details = safeJsonParse(existing.details_json, {});
  const broadcastKey = resolveBroadcastKeyFromRecord(existing);
  const nowIso = new Date(nowMs).toISOString();

  if (hardDelete && (source === 'manual' || source === 'csv')) {
    await db.batch([
      db.prepare(`DELETE FROM broadcast_records WHERE source = ? AND record_id = ?`).bind(source, recordId),
      db.prepare(`DELETE FROM dayline_curations WHERE broadcast_key = ?`).bind(broadcastKey),
      db.prepare(`DELETE FROM dayline_activity_memberships WHERE broadcast_key = ?`).bind(broadcastKey),
    ]);
    await syncWithdrawnHash(db, [broadcastKey, `${source}:${recordId}`, `record:${source}:${recordId}`, recordId], 'broadcast', true, nowIso);
  } else {
    details.withdrawn = true;
    details.managerLocked = true;
    await db.batch([
      db.prepare(`UPDATE broadcast_records SET details_json = ?, updated_at = ? WHERE source = ? AND record_id = ?`)
        .bind(JSON.stringify(details), nowIso, source, recordId),
      db.prepare(`UPDATE dayline_curations SET withdrawn = 1, manager_locked = 1, updated_at = ? WHERE broadcast_key = ?`)
        .bind(nowIso, broadcastKey),
    ]);
    await syncWithdrawnHash(db, [broadcastKey, `${source}:${recordId}`, `record:${source}:${recordId}`, recordId], 'broadcast', true, nowIso);
  }
  await bumpArchiveStateVersion(db);
  return { ok: true, existed: true, source, recordId, broadcastKey, deleted: hardDelete && (source === 'manual' || source === 'csv') };
}

export async function editBroadcastCurationOp(db, input, { channelId = '', nowMs = Date.now() } = {}) {
  const broadcastKey = cleanStr(input?.broadcastKey, 160);
  if (!broadcastKey) throw new Error('BROADCAST_KEY_REQUIRED');
  const nowIso = new Date(nowMs).toISOString();

  const existing = await db.prepare(`SELECT * FROM dayline_curations WHERE broadcast_key = ?`).bind(broadcastKey).first();
  const displayTitle = input.displayTitle !== undefined ? cleanStr(input.displayTitle, 300) : (existing?.display_title || '');
  const roleLabel = input.roleLabel !== undefined ? cleanStr(input.roleLabel, 120) : (existing?.role_label || '');
  const whatHappened = input.whatHappened !== undefined ? cleanStr(input.whatHappened, 1000) : (existing?.what_happened || '');
  const whyWatch = input.whyWatch !== undefined ? cleanStr(input.whyWatch, 500) : (existing?.why_watch || '');
  const isKey = input.isKey !== undefined ? (input.isKey ? 1 : 0) : (existing?.is_key || 0);
  const managerLocked = input.managerLocked !== undefined ? (input.managerLocked ? 1 : 0) : 1;
  const withdrawn = input.withdrawn !== undefined ? (input.withdrawn ? 1 : 0) : (existing?.withdrawn || 0);
  const gameChaptersJson = Array.isArray(input.gameChapters)
    ? JSON.stringify(input.gameChapters.slice(0, 30))
    : (existing?.game_chapters_json || '[]');

  const statements = [
    db.prepare(`
      INSERT INTO dayline_curations
        (broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch,
         scenes_json, game_chapters_json, score_snapshot_json, llm_proposal_json, manager_locked, withdrawn, updated_at)
      VALUES (?, ?, ?, 'manager', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(broadcast_key) DO UPDATE SET
        is_key = excluded.is_key,
        curation_source = 'manager',
        role_label = excluded.role_label,
        display_title = excluded.display_title,
        what_happened = excluded.what_happened,
        why_watch = excluded.why_watch,
        game_chapters_json = excluded.game_chapters_json,
        manager_locked = excluded.manager_locked,
        withdrawn = excluded.withdrawn,
        updated_at = excluded.updated_at
    `).bind(
      broadcastKey,
      existing?.channel_id || channelId || '',
      isKey,
      roleLabel,
      displayTitle,
      whatHappened,
      whyWatch,
      existing?.scenes_json || '[]',
      gameChaptersJson,
      existing?.score_snapshot_json || '{}',
      existing?.llm_proposal_json || '{}',
      managerLocked,
      withdrawn,
      nowIso,
    ),
  ];

  if (Array.isArray(input.activityIds)) {
    const recRow = await db.prepare(
      `SELECT local_date FROM broadcast_records
       WHERE record_id = ? OR ('chzzk:' || record_id) = ? OR ('record:' || source || ':' || record_id) = ? OR json_extract(details_json, '$.broadcastId') = ?
       LIMIT 1`,
    ).bind(broadcastKey.replace(/^chzzk:/, ''), broadcastKey, broadcastKey, broadcastKey).first();
    const localDate = cleanStr(input.date || recRow?.local_date || '', 10);
    if (VALID_DATE_RE.test(localDate)) {
      const selected = new Set(input.activityIds.map(x => cleanStr(x, 80)).filter(Boolean));
      // Re-saving a title must not rewrite a practice or spectator as a player.
      const { results: prior } = await db.prepare(
        'SELECT DISTINCT activity_id FROM dayline_activity_memberships WHERE broadcast_key = ?'
      ).bind(broadcastKey).all();
      for (const { activity_id } of prior) {
        if (selected.delete(activity_id)) continue;
        statements.push(db.prepare(
          'DELETE FROM dayline_activity_memberships WHERE broadcast_key = ? AND activity_id = ?'
        ).bind(broadcastKey, activity_id));
      }
      for (const rawActId of selected) {
        const actRow = await db.prepare(`SELECT activity_type, source_ids_json FROM dayline_activities WHERE activity_id = ?`).bind(rawActId).first();
        if (!actRow) continue;
        const srcIds = safeJsonParse(actRow.source_ids_json, []);
        const role = srcIds.includes('watchparty') ? 'spectating' : 'actual_participation';
        statements.push(db.prepare(`
          INSERT INTO dayline_activity_memberships
            (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
          VALUES (?, ?, ?, ?, ?, 'manager_locked', ?, ?)
          ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO UPDATE SET
            is_actual_participation = excluded.is_actual_participation,
            evidence = 'manager_locked',
            source_ids_json = excluded.source_ids_json,
            updated_at = excluded.updated_at
        `).bind(rawActId, broadcastKey, localDate, role, role === 'actual_participation' ? 1 : 0, JSON.stringify(['manager', 'manager_locked']), nowIso));
      }
    }
  }

  await db.batch(statements);
  await syncWithdrawnHash(db, [broadcastKey], 'broadcast', Boolean(withdrawn), nowIso);
  await bumpArchiveStateVersion(db);
  return { ok: true, broadcastKey, displayTitle, isKey: Boolean(isKey), managerLocked: Boolean(managerLocked), withdrawn: Boolean(withdrawn) };
}

export async function upsertActivityGroupOp(db, input, { channelId = '', nowMs = Date.now() } = {}) {
  if (!input || typeof input !== 'object') throw new Error('INVALID_ACTIVITY_INPUT');
  const title = cleanStr(input.title, 200);
  const rawType = cleanStr(input.activityType || input.type || 'collab', 32).toLowerCase();
  if (!title) throw new Error('ACTIVITY_TITLE_REQUIRED');
  if (!VALID_ACTIVITY_TYPES.has(rawType)) throw new Error(`INVALID_ACTIVITY_TYPE:${rawType}`);
  const dbType = (rawType === 'story' || rawType === 'watchparty') ? 'event' : rawType;
  const nowIso = new Date(nowMs).toISOString();

  const activityId = cleanStr(input.activityId || input.id, 80)
    || `${rawType === 'tournament' ? 'trn' : rawType === 'server' ? 'srv' : rawType === 'collab' ? 'col' : rawType}-${crypto.randomUUID().slice(0, 8)}`;

  const existing = await db.prepare(`SELECT * FROM dayline_activities WHERE activity_id = ?`).bind(activityId).first();
  const prevSources = safeJsonParse(existing?.source_ids_json || '[]', []);
  const sourceSet = new Set([...(Array.isArray(prevSources) ? prevSources : []), 'manager', 'manager_locked', 'agent_curated']);
  // A manual decision supersedes both the earlier class and its legacy ID prefix.
  for (const tag of ['auto_extracted', 'watchparty', 'story']) sourceSet.delete(tag);
  if (rawType === 'watchparty') sourceSet.add('watchparty');
  if (rawType === 'story') sourceSet.add('story');
  const withdrawn = input.withdrawn !== undefined ? (input.withdrawn ? 1 : 0) : (existing?.withdrawn || 0);
  const aliases = [...new Set([
    title,
    ...(Array.isArray(input.aliases) ? input.aliases.map((a) => cleanStr(a, 120)).filter(Boolean) : []),
  ])];

  const statements = [];
  const mergeStatements = [];
  if (input.mergeFromActivityId && cleanStr(input.mergeFromActivityId, 80) !== activityId) {
    const mergeFromId = cleanStr(input.mergeFromActivityId, 80);
    const { results: srcMembers } = await db.prepare(
      `SELECT broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json
       FROM dayline_activity_memberships WHERE activity_id = ?`,
    ).bind(mergeFromId).all();
    for (const m of srcMembers || []) {
      mergeStatements.push(db.prepare(`
        INSERT INTO dayline_activity_memberships
          (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO NOTHING
      `).bind(activityId, m.broadcast_key, m.local_date, m.participation_role, m.is_actual_participation, m.evidence || 'manager_locked', m.source_ids_json || '["manager_locked"]', nowIso));
    }
    statements.push(db.prepare(`DELETE FROM dayline_activity_memberships WHERE activity_id = ?`).bind(mergeFromId));
    statements.push(db.prepare(`UPDATE dayline_activities SET withdrawn = 1, updated_at = ? WHERE activity_id = ?`).bind(nowIso, mergeFromId));
  }

  let effectiveMembers = [];
  if (Array.isArray(input.members) || Array.isArray(input.broadcastKeys)) {
    const rawMembers = Array.isArray(input.members) ? input.members : [];
    if (!Array.isArray(input.members)) {
      // A checkbox edit changes membership, not the role of a retained broadcast.
      const { results } = await db.prepare(`SELECT broadcast_key AS broadcastKey, participation_role AS role
        FROM dayline_activity_memberships WHERE activity_id = ?`).bind(activityId).all();
      const remaining = new Set(input.broadcastKeys);
      if (rawType !== 'watchparty' && !(Array.isArray(prevSources) && prevSources.includes('watchparty'))) {
        const prior = results.filter(m => remaining.has(m.broadcastKey));
        rawMembers.push(...prior);
        for (const m of prior) remaining.delete(m.broadcastKey);
      }
      for (const broadcastKey of remaining) rawMembers.push({ broadcastKey });
    }
    const { results: recRows } = await db.prepare(`SELECT source, record_id, local_date, details_json FROM broadcast_records`).all();
    const dateByKey = new Map();
    for (const r of recRows || []) {
      dateByKey.set(resolveBroadcastKeyFromRecord(r), r.local_date);
    }
    statements.push(db.prepare(`DELETE FROM dayline_activity_memberships WHERE activity_id = ?`).bind(activityId));
    for (const m of rawMembers) {
      const bk = cleanStr(typeof m === 'string' ? m : m?.broadcastKey, 160);
      if (!bk) continue;
      const dt = dateByKey.get(bk);
      if (!dt || (m?.date && dt !== m.date)) throw new Error('INVALID_ACTIVITY_MEMBER_DATE');
      if (m?.role && !VALID_PARTICIPATION_ROLES.has(m.role)) throw new Error('INVALID_ACTIVITY_MEMBER_ROLE');
      const role = rawType === 'watchparty' ? 'spectating' : m?.role || 'actual_participation';
      const isActual = role === 'actual_participation' ? 1 : 0;
      effectiveMembers.push({ broadcastKey: bk, localDate: dt, role });
      statements.push(db.prepare(`
        INSERT INTO dayline_activity_memberships
          (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
        VALUES (?, ?, ?, ?, ?, 'manager_locked', ?, ?)
        ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO UPDATE SET
          is_actual_participation = excluded.is_actual_participation,
          evidence = 'manager_locked',
          source_ids_json = excluded.source_ids_json,
          updated_at = excluded.updated_at
      `).bind(activityId, bk, dt, role, isActual, JSON.stringify(['manager', 'manager_locked']), nowIso));
    }
  } else {
    const { results: curMem } = await db.prepare(
      `SELECT broadcast_key AS broadcastKey, local_date AS localDate, participation_role AS role FROM dayline_activity_memberships WHERE activity_id = ?`,
    ).bind(activityId).all();
    effectiveMembers = curMem || [];
  }

  const dates = [...new Set(effectiveMembers.map((m) => m.localDate))].filter(Boolean).sort();
  statements.push(...mergeStatements);
  const officialRanges = Array.isArray(input.officialRanges)
    ? input.officialRanges
    : safeJsonParse(existing?.official_ranges_json || '[]', []);
  const summary = input.summary !== undefined
    ? cleanStr(input.summary, 500)
    : (existing?.summary || (dates.length ? `${dates[0]} ~ ${dates.at(-1)} (${dates.length}회)` : ''));

  const upsertActStmt = db.prepare(`
    INSERT INTO dayline_activities
      (activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(activity_id) DO UPDATE SET
      title = excluded.title,
      activity_type = excluded.activity_type,
      official_ranges_json = excluded.official_ranges_json,
      aliases_json = excluded.aliases_json,
      summary = excluded.summary,
      source_ids_json = excluded.source_ids_json,
      withdrawn = excluded.withdrawn,
      updated_at = excluded.updated_at
  `).bind(
    activityId,
    existing?.channel_id || channelId || '',
    title,
    dbType,
    JSON.stringify(officialRanges),
    JSON.stringify(aliases),
    summary,
    JSON.stringify([...sourceSet]),
    withdrawn,
    nowIso,
  );

  await db.batch([upsertActStmt, ...statements]);
  await syncWithdrawnHash(db, [`activity:${activityId}`], 'activity', Boolean(withdrawn), nowIso);
  await bumpArchiveStateVersion(db);
  return { ok: true, activityId, title, activityType: dbType, memberCount: effectiveMembers.length, withdrawn: Boolean(withdrawn) };
}

export async function relinkVideoStudioOp(db, input, { nowMs = Date.now() } = {}) {
  const platform = cleanStr(input?.platform || 'youtube', 32);
  const videoId = cleanStr(input?.videoId, 64);
  if (!videoId) throw new Error('VIDEO_ID_REQUIRED');
  const existing = await db.prepare(
    `SELECT platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status
     FROM dayline_archive_videos WHERE platform = ? AND video_id = ?`,
  ).bind(platform, videoId).first();
  if (!existing) throw new Error(`VIDEO_NOT_FOUND:${platform}:${videoId}`);

  const meta = safeJsonParse(existing.metadata_json, {});
  const nowIso = new Date(nowMs).toISOString();
  const mode = cleanStr(input?.mode || (input?.standalone ? 'standalone' : 'match'), 32).toLowerCase();
  const relationType = cleanStr(input?.relation || (existing.video_kind === 'youtube_full_replay' ? 'broadcast_replay' : 'broadcast_edit'), 32);
  const rawKeys = Array.isArray(input?.broadcastKeys)
    ? input.broadcastKeys.map((k) => cleanStr(k, 160)).filter(Boolean)
    : (input?.broadcastKey ? [cleanStr(input.broadcastKey, 160)] : []);

  const statements = [];
  let nextMatchStatus = existing.match_status;
  let nextDates = Array.isArray(meta.broadcastDates) ? meta.broadcastDates : [];

  if (mode === 'standalone' || mode === 'unlink' || (rawKeys.length === 0 && input.clearLinks === true)) {
    statements.push(db.prepare(
      `DELETE FROM dayline_archive_relations WHERE platform = ? AND video_id = ? AND relation IN ('broadcast_edit', 'broadcast_replay')`,
    ).bind(platform, videoId));
    statements.push(db.prepare(
      `DELETE FROM dayline_vodmatch_intervals WHERE edit_platform = ? AND edit_video_id = ?`,
    ).bind(platform, videoId));
    nextMatchStatus = 'unmatched';
    nextDates = [];
    meta.agentStandaloneLocked = mode === 'standalone';
    delete meta.intervalVerified;
  } else if (rawKeys.length > 0) {
    const { results: recRows } = await db.prepare(`SELECT source, record_id, local_date, details_json FROM broadcast_records`).all();
    const recMap = new Map();
    for (const r of recRows || []) {
      recMap.set(resolveBroadcastKeyFromRecord(r), r);
    }
    const matchedRecs = rawKeys.map((k) => ({ key: k, row: recMap.get(k) })).filter((x) => x.row?.local_date);
    if (!matchedRecs.length) throw new Error('MATCH_TARGET_BROADCAST_NOT_FOUND');

    statements.push(db.prepare(
      `DELETE FROM dayline_archive_relations WHERE platform = ? AND video_id = ? AND relation = ?`,
    ).bind(platform, videoId, relationType));
    statements.push(db.prepare(
      `DELETE FROM dayline_vodmatch_intervals WHERE edit_platform = ? AND edit_video_id = ? AND broadcast_id NOT IN (SELECT value FROM json_each(?))`,
    ).bind(platform, videoId, JSON.stringify(matchedRecs.map((m) => m.key))));

    const byDate = new Map();
    for (const m of matchedRecs) {
      if (!byDate.has(m.row.local_date)) byDate.set(m.row.local_date, []);
      byDate.get(m.row.local_date).push(m.key);
    }
    nextDates = [...byDate.keys()].sort();
    for (const [dt, bKeys] of byDate.entries()) {
      const targetTags = bKeys.map((k) => `target:${k}`).join(' ');
      const url = platform === 'youtube' ? `https://www.youtube.com/watch?v=${videoId}` : `https://chzzk.naver.com/video/${videoId}`;
      statements.push(db.prepare(
        `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence`,
      ).bind(platform, videoId, dt, relationType, url, `${targetTags} manager_manual_link`));
    }
    nextMatchStatus = matchedRecs.length > 1 || nextDates.length > 1 ? 'multi_broadcast' : 'verified_broadcast';
    meta.agentStandaloneLocked = false;
  }

  if (input.topicHint !== undefined) meta.topicHint = cleanStr(input.topicHint, 220);
  if (Array.isArray(input.explicitCategories)) {
    meta.explicitCategories = [...new Set(input.explicitCategories.map((c) => cleanStr(c, 80)).filter(Boolean))].slice(0, 8);
  }
  const managerLocked = input.managerLocked !== undefined ? Boolean(input.managerLocked) : true;
  const withdrawn = input.withdrawn !== undefined ? Boolean(input.withdrawn) : (existing.playback_status === 'withdrawn' || meta.withdrawn === true);
  meta.broadcastDates = nextDates;
  meta.matchStatus = nextMatchStatus;
  meta.managerLocked = managerLocked;
  meta.curationSource = 'manager';
  if (withdrawn) meta.withdrawn = true;
  else delete meta.withdrawn;

  statements.push(db.prepare(
    `UPDATE dayline_archive_videos
     SET match_status = ?, playback_status = ?, metadata_json = ?
     WHERE platform = ? AND video_id = ?`,
  ).bind(nextMatchStatus, withdrawn ? 'withdrawn' : (existing.playback_status === 'withdrawn' ? 'playable' : existing.playback_status), JSON.stringify(meta), platform, videoId));

  await db.batch(statements);
  await syncWithdrawnHash(db, [`${platform}:${videoId}`, videoId], 'video', withdrawn, nowIso);
  await bumpArchiveStateVersion(db);
  return { ok: true, platform, videoId, matchStatus: nextMatchStatus, broadcastDates: nextDates, managerLocked, withdrawn };
}

export async function setLockOrWithdrawOp(db, input, { nowMs = Date.now() } = {}) {
  const targetType = cleanStr(input?.targetType || 'broadcast', 32).toLowerCase();
  const targetKey = cleanStr(input?.targetKey || input?.key || input?.id, 160);
  if (!targetKey) throw new Error('TARGET_KEY_REQUIRED');
  const nowIso = new Date(nowMs).toISOString();

  if (targetType === 'broadcast') {
    const recRow = await db.prepare(
      `SELECT source, record_id, details_json FROM broadcast_records
       WHERE record_id = ? OR ('chzzk:' || record_id) = ? OR ('record:' || source || ':' || record_id) = ? OR json_extract(details_json, '$.broadcastId') = ?
       LIMIT 1`,
    ).bind(targetKey.replace(/^chzzk:/, ''), targetKey, targetKey, targetKey).first();
    const bKey = recRow ? resolveBroadcastKeyFromRecord(recRow) : targetKey;
    const prevCur = await db.prepare(`SELECT * FROM dayline_curations WHERE broadcast_key = ?`).bind(bKey).first();
    const managerLocked = input.managerLocked !== undefined ? Boolean(input.managerLocked) : Boolean(prevCur?.manager_locked);
    const withdrawn = input.withdrawn !== undefined ? Boolean(input.withdrawn) : Boolean(prevCur?.withdrawn);
    const statements = [
      db.prepare(`
        INSERT INTO dayline_curations
          (broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch, manager_locked, withdrawn, updated_at)
        VALUES (?, ?, ?, 'manager', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(broadcast_key) DO UPDATE SET
          manager_locked = ?, withdrawn = ?, updated_at = excluded.updated_at
      `).bind(
        bKey, prevCur?.channel_id || '', prevCur?.is_key || 0, prevCur?.role_label || '', prevCur?.display_title || '',
        prevCur?.what_happened || '', prevCur?.why_watch || '', managerLocked ? 1 : 0, withdrawn ? 1 : 0, nowIso,
        managerLocked ? 1 : 0, withdrawn ? 1 : 0,
      ),
    ];
    if (recRow) {
      const details = safeJsonParse(recRow.details_json, {});
      details.managerLocked = managerLocked;
      details.withdrawn = withdrawn;
      statements.push(db.prepare(`UPDATE broadcast_records SET details_json = ?, updated_at = ? WHERE source = ? AND record_id = ?`)
        .bind(JSON.stringify(details), nowIso, recRow.source, recRow.record_id));
    }
    await db.batch(statements);
    await syncWithdrawnHash(db, [bKey, ...(recRow ? [`${recRow.source}:${recRow.record_id}`, `record:${recRow.source}:${recRow.record_id}`, recRow.record_id] : [])], 'broadcast', withdrawn, nowIso);
    await bumpArchiveStateVersion(db);
    return { ok: true, targetType, broadcastKey: bKey, managerLocked, withdrawn };
  }

  if (targetType === 'video') {
    const [platRaw, idRaw] = targetKey.includes(':') ? targetKey.split(':', 2) : ['youtube', targetKey];
    const row = await db.prepare(
      `SELECT platform, video_id, playback_status, metadata_json FROM dayline_archive_videos WHERE platform = ? AND video_id = ?`,
    ).bind(platRaw, idRaw).first();
    if (!row) throw new Error(`VIDEO_NOT_FOUND:${platRaw}:${idRaw}`);
    const meta = safeJsonParse(row.metadata_json, {});
    const managerLocked = input.managerLocked !== undefined ? Boolean(input.managerLocked) : Boolean(meta.managerLocked);
    const withdrawn = input.withdrawn !== undefined ? Boolean(input.withdrawn) : (row.playback_status === 'withdrawn' || meta.withdrawn === true);
    meta.managerLocked = managerLocked;
    if (withdrawn) meta.withdrawn = true;
    else delete meta.withdrawn;
    const statements = [
      db.prepare(`UPDATE dayline_archive_videos SET playback_status = ?, metadata_json = ? WHERE platform = ? AND video_id = ?`)
        .bind(withdrawn ? 'withdrawn' : 'playable', JSON.stringify(meta), platRaw, idRaw),
    ];
    try {
      const hasAvail = await db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='cva_dayline_availability_state'`).first();
      if (hasAvail?.ok) {
        const vk = `${platRaw}:${idRaw}`;
        statements.push(db.prepare(`
          INSERT INTO cva_dayline_availability_state (video_key, availability_status, consecutive_failures, last_checked_ms, last_failure_code, withdrawn_at_ms, restored_at_ms)
          VALUES (?, ?, 0, ?, ?, ?, ?)
          ON CONFLICT(video_key) DO UPDATE SET
            availability_status = excluded.availability_status,
            last_checked_ms = excluded.last_checked_ms,
            last_failure_code = excluded.last_failure_code,
            withdrawn_at_ms = CASE WHEN excluded.availability_status = 'withdrawn' THEN COALESCE(cva_dayline_availability_state.withdrawn_at_ms, excluded.withdrawn_at_ms) ELSE cva_dayline_availability_state.withdrawn_at_ms END,
            restored_at_ms = CASE WHEN excluded.availability_status <> 'withdrawn' THEN excluded.restored_at_ms ELSE cva_dayline_availability_state.restored_at_ms END
        `).bind(vk, withdrawn ? 'withdrawn' : 'playable', nowMs, withdrawn ? 'manager_withdrawn' : null, withdrawn ? nowMs : null, withdrawn ? null : nowMs));
      }
    } catch {}
    await db.batch(statements);
    await syncWithdrawnHash(db, [`${platRaw}:${idRaw}`, idRaw], 'video', withdrawn, nowIso);
    await bumpArchiveStateVersion(db);
    return { ok: true, targetType, videoKey: `${platRaw}:${idRaw}`, managerLocked, withdrawn };
  }

  if (targetType === 'activity') {
    const withdrawn = input.withdrawn !== undefined ? Boolean(input.withdrawn) : false;
    await db.prepare(`UPDATE dayline_activities SET withdrawn = ?, updated_at = ? WHERE activity_id = ?`)
      .bind(withdrawn ? 1 : 0, nowIso, targetKey).run();
    await syncWithdrawnHash(db, [`activity:${targetKey}`], 'activity', withdrawn, nowIso);
    await bumpArchiveStateVersion(db);
    return { ok: true, targetType, activityId: targetKey, withdrawn };
  }

  throw new Error(`UNSUPPORTED_TARGET_TYPE:${targetType}`);
}

export async function setGameArtworkOp(db, input) {
  const gameName = normalizeGameName(cleanStr(input?.gameName || input?.name || '', 120));
  if (!gameName) throw new Error('INVALID_GAME_NAME');
  const gameKey = gameArtworkKey(gameName);
  const remove = Boolean(input?.remove);
  if (remove) {
    await db.prepare(`DELETE FROM schedule_game_artwork WHERE game_key = ?`).bind(gameKey).run();
    return { ok: true, removed: true, gameKey, gameName };
  }
  const imageId = cleanStr(input?.imageId, 120);
  if (!VALID_IMAGE_ID_RE.test(imageId)) throw new Error('INVALID_IMAGE_ID');
  const imgRow = await db.prepare(`SELECT id FROM schedule_images WHERE id = ?`).bind(imageId).first();
  if (!imgRow) throw new Error('INVALID_IMAGE_REFERENCE');
  await db.batch([
    db.prepare(`
      INSERT INTO schedule_game_artwork (game_key, game_name, image_id)
      VALUES (?, ?, ?)
      ON CONFLICT(game_key) DO UPDATE SET game_name = excluded.game_name, image_id = excluded.image_id
    `).bind(gameKey, gameName, imageId),
    db.prepare(`UPDATE schedule_images SET published = 1 WHERE id = ?`).bind(imageId),
  ]);
  return { ok: true, gameKey, gameName, imageId };
}
