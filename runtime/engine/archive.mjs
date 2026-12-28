import { CHANNEL, digest } from '../viewer/operations.js';
import { DEFAULT_CHANNEL_PACK, normalizeChannelPack } from '../viewer/channel-pack/index.js';
import { normalizeLink } from '../viewer/links.js';
import { coalesceRestartSplitRecords, projectBroadcastRecords } from '../viewer/records.js';
import { createCategoryAliasEngine, isScheduleAnnouncementOnlyText, normalizeCategoryKey } from '../viewer/category-aliases.js';
import { computeCorpusRevision, isAllowedPublicUrl } from './discovery-store.mjs';

const MAX_PACK_CACHE = 8;
const archivePackCache = new Map();
const MAX_CTX_CACHE = 6;
const discoveryContextCache = new Map();
const RECORD_NOT_WITHDRAWN_JSON_SQL = `COALESCE(json_extract(details_json,'$.withdrawn'),0)<>1`;
const RECORD_NOT_WITHDRAWN_CURATION_SQL = `NOT EXISTS (SELECT 1 FROM dayline_curations dcw WHERE dcw.withdrawn=1 AND dcw.broadcast_key IN ('chzzk:'||broadcast_records.record_id,'record:'||broadcast_records.source||':'||broadcast_records.record_id,COALESCE(json_extract(broadcast_records.details_json,'$.broadcastId'),'')))`;
const dbCachedFingerprints = new WeakMap();
const dbInstanceIds = new WeakMap();
let nextDbInstanceId = 1;

function getDbIdentity(db) {
  if (!db || (typeof db !== 'object' && typeof db !== 'function')) return null;
  return typeof db.batch === 'function' ? db.batch : db;
}

function getDbCacheId(db) {
  const identity = getDbIdentity(db);
  if (!identity) return 'no-db';
  let id = dbInstanceIds.get(identity);
  if (!id) {
    id = nextDbInstanceId++;
    dbInstanceIds.set(identity, id);
  }
  return id;
}

function formatCtxFingerprint({ dbId, s_v, a_v, r_n, r_e, r_u, c_n, c_u, v_n, v_r, rel_n, act_n, mem_n, obs_n, packSig, includeRecords }) {
  return `${dbId}::s${s_v ?? 0}-a${a_v ?? 0}-r${r_n ?? 0}:${r_e ?? -1}:${r_u ?? ''}-c${c_n ?? 0}:${c_u ?? ''}-v${v_n ?? 0}:${v_r ?? 0}-rel${rel_n ?? 0}-act${act_n ?? 0}-mem${mem_n ?? 0}-obs${obs_n ?? 0}::${packSig}::${includeRecords ? 1 : 0}`;
}

function resolveArchivePackContext(rawPack = null) {
  const pack = normalizeChannelPack(rawPack || DEFAULT_CHANNEL_PACK);
  const packSig = JSON.stringify(pack);
  if (archivePackCache.has(packSig)) {
    const hit = archivePackCache.get(packSig);
    archivePackCache.delete(packSig);
    archivePackCache.set(packSig, hit);
    return hit;
  }
  const engine = createCategoryAliasEngine(pack);
  const escapedName = pack.streamer?.name
    ? pack.streamer.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    : '';
  const resolved = {
    pack,
    packSig,
    engine,
    explicitEditCategories: engine.EXPLICIT_EDIT_CATEGORIES || {},
    excludedEditCategories: engine.EXCLUDED_EDIT_CATEGORIES || {},
    inferredEpisodeVodTargets: engine.INFERRED_EPISODE_VOD_TARGETS || {},
    rejectedFalseEditRelations: engine.REJECTED_FALSE_EDIT_RELATIONS || {},
    streamerTagPattern: escapedName
      ? new RegExp(`^【\\s*${escapedName}\\s*】\\s*[-–—]?\\s*`)
      : /^【[^】]{1,24}】\s*[-–—]?\s*/,
    replaySuffixRe: escapedName ? new RegExp(`${escapedName}\\s*다시보기`) : null,
  };
  if (archivePackCache.size >= MAX_PACK_CACHE) {
    archivePackCache.delete(archivePackCache.keys().next().value);
  }
  archivePackCache.set(packSig, resolved);
  return resolved;
}

export const ARCHIVE_SCHEMA = 'dayline.archive.v1';
export const ARCHIVE_REVIEW_SCHEMA = 'dayline.archive-review.v1';
export const PUBLIC_CATALOGUE_ROOT = '';
export const PUBLIC_CATALOGUE_STREAMER = '';
const relations = new Set(['upload', 'broadcast_edit', 'broadcast_replay']);
const youtubeChannels = new Set();
const videoKinds = new Set(['chzzk_vod', 'youtube_full_replay', 'youtube_edit', 'youtube_short', 'unknown']);
const playbackStatuses = new Set(['playable', 'expired', 'restricted', 'unverified', 'check_failed', 'error', 'withdrawn', 'restored']);
const matchStatuses = new Set(['verified_broadcast', 'multi_broadcast', 'inferred', 'date_only', 'unmatched', 'held']);
const curationSources = new Set(['auto', 'llm', 'manager']);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const invalid = field => { throw new Error('INVALID_ARCHIVE_' + field); };
function normalizeCurationTagList(rawList, fieldName, { maxItems = 12, maxLen = 80 } = {}) {
  if (!Array.isArray(rawList) || rawList.length > maxItems) invalid(fieldName);
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string') invalid(fieldName);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLen || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(trimmed)) {
      invalid(fieldName);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}
const MIN_LOKI_VERSION_CODE = 3_000_007_000;
const hasHangulText = value => /[가-힣]/.test(String(value || ''));

function seekSecondInInterval(startSec, endSec) {
  if (!Number.isFinite(startSec) || startSec < 0) return 0;
  let sec = Math.ceil(startSec - 1e-9);
  if (Number.isFinite(endSec) && endSec > startSec && sec >= endSec) {
    sec = Math.max(0, Math.floor(startSec));
  }
  return Math.max(0, sec);
}

function versionParts(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){2,3}$/.test(value)) return null;
  return value.split('.').map(Number);
}

function versionCode(value) {
  const parts = versionParts(value);
  return parts ? [...parts, ...Array(4 - parts.length).fill(0)].reduce((code, part) => code * 1000 + part, 0) : null;
}

// Read the producer frozen into this artifact. The current default, requested
// version, publication date and producer Git hash never identify an old result.
function identityVersion(identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return null;
  const actual = typeof identity.actual_version === 'string' && /^loki_((?:0|[1-9]\d{0,2})(?:_(?:0|[1-9]\d{0,2})){2,3})$/.exec(identity.actual_version);
  if (!actual || identity.mechanism_name != null && identity.mechanism_name !== '' && (typeof identity.mechanism_name !== 'string' || identity.mechanism_name.toLowerCase() !== 'loki')) return null;
  const actualVersion = actual[1].replaceAll('_', '.');
  if (identity.mechanism_version == null || identity.mechanism_version === '') return actualVersion;
  const actualParts = versionParts(actualVersion), mechanismParts = versionParts(identity.mechanism_version);
  if (!mechanismParts || actualParts.some((part, i) => part !== mechanismParts[i])) return null;
  return identity.mechanism_version;
}

function htmlIdentity(html) {
  const marker = /<div\b(?=[^>]*\bid=["']summaryPipelineIdentity["'])[^>]*>/i.exec(html)?.[0];
  if (!marker) return null;
  const attrs = Object.fromEntries([...marker.matchAll(/\b(data-[a-z0-9-]+)\s*=\s*(["'])(.*?)\2/gis)].map(match => [match[1].toLowerCase(), match[3]]));
  return { actual_version: attrs['data-summary-pipeline'], mechanism_name: attrs['data-summary-mechanism'],
    mechanism_version: attrs['data-summary-mechanism-version'] };
}

function text(value, limit, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) invalid(field);
  return value.trim();
}

function date(value) {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) invalid('DATE');
  const at = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value) invalid('DATE');
  return value;
}

function timestamp(value, field) {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) invalid(field);
  date(value.slice(0, 10));
  return new Date(value).toISOString();
}

function thumbnail(value, platform) {
  if (value == null) return null;
  let url;
  try { url = new URL(value); } catch { invalid('THUMBNAIL'); }
  const allowed = platform === 'youtube' ? /^(?:i|img)\d*\.ytimg\.com$/ : /(?:^|\.)pstatic\.net$/;
  const resize = platform === 'chzzk' && url.searchParams.size === 1 && url.searchParams.getAll('type').length === 1 && /^[A-Za-z0-9_]{1,80}$/.test(url.searchParams.get('type') || '');
  if (url.protocol !== 'https:' || !allowed.test(url.hostname) || url.username || url.password || url.port || value.length > 2000 || url.search && !resize || url.hash) invalid('THUMBNAIL');
  return url.href;
}

// One external boundary: project public fields instead of persisting provider
// responses, signed URLs, descriptions, headers or private report metadata.
export function normalizeArchiveBatch(input, now = Date.now()) {
  if (!input || input.schema !== ARCHIVE_SCHEMA || input.channelId !== CHANNEL || !Array.isArray(input.videos) || input.videos.length > 50 ||
    input.summaries !== undefined && (!Array.isArray(input.summaries) || input.summaries.length > 10) ||
    !input.videos.length && !input.summaries?.length || input.videos.length + (input.summaries?.length || 0) > 50) invalid('BATCH');
  const seen = new Set();
  let relationCount = 0;
  const videos = input.videos.map(raw => {
    if (!raw || !['youtube', 'chzzk'].includes(raw.platform)) invalid('PLATFORM');
    const platform = raw.platform, videoId = text(raw.videoId, 32, 'VIDEO_ID');
    if (!(platform === 'youtube' ? /^[A-Za-z0-9_-]{11}$/ : /^[1-9]\d{0,19}$/).test(videoId)) invalid('VIDEO_ID');
    const channelId = text(raw.channelId, 80, 'CHANNEL');
    if (platform === 'chzzk' ? channelId !== CHANNEL : !youtubeChannels.has(channelId)) invalid('CHANNEL');
    const link = normalizeLink({ kind: platform, url: raw.url });
    const canonical = platform === 'youtube' ? 'https://www.youtube.com/watch?v=' + videoId : 'https://chzzk.naver.com/video/' + videoId;
    if (link.url !== canonical) invalid('VIDEO_URL');
    const key = platform + ':' + videoId;
    if (seen.has(key)) invalid('DUPLICATE_VIDEO');
    seen.add(key);
    const observedAt = timestamp(raw.observedAt, 'OBSERVED_AT');
    if (Date.parse(observedAt) > now + 30_000) invalid('OBSERVED_AT');
    const approxOnly = raw.isApproximate === true || raw.publishedAtApproximate === true;
    const publishedAt = approxOnly ? null : (raw.publishedAt == null ? null : timestamp(raw.publishedAt, 'PUBLISHED_AT'));
    const publishedOn = approxOnly ? null : (raw.publishedOn == null ? null : date(raw.publishedOn));
    if (approxOnly && (raw.publishedOn != null || (Array.isArray(raw.relations) && raw.relations.some(r => r?.relation === 'upload')))) invalid('APPROXIMATE_UPLOAD_DATE');
    if (publishedAt && (Date.parse(publishedAt) > now + 30_000 || publishedOn && new Date(Date.parse(publishedAt) + 9 * 3_600_000).toISOString().slice(0, 10) !== publishedOn)) invalid('PUBLISHED_AT');
    const durationSeconds = raw.durationSeconds ?? null;
    if (durationSeconds !== null && (!Number.isFinite(durationSeconds) || durationSeconds < 0 || durationSeconds > 7 * 86400)) invalid('DURATION');
    if (!Array.isArray(raw.relations) || raw.relations.length > 50 || !Array.isArray(raw.broadcastDates) || raw.broadcastDates.length > 31 ||
      raw.removeRelations !== undefined && (!Array.isArray(raw.removeRelations) || raw.removeRelations.length > 50)) invalid('RELATIONS');
    relationCount += raw.relations.length + (raw.removeRelations?.length || 0);
    if (relationCount > 100) invalid('RELATIONS');
    const dates = [...new Set(raw.broadcastDates.map(date))].sort();
    const relationKeys = new Set();
    const checkedRelations = raw.relations.map(relation => {
      if (!relation || !relations.has(relation.relation) || platform === 'chzzk' && relation.relation !== 'broadcast_replay') invalid('RELATION');
      const localDate = date(relation.date), relationKey = localDate + ':' + relation.relation;
      if (relationKeys.has(relationKey)) invalid('DUPLICATE_RELATION');
      relationKeys.add(relationKey);
      if (relation.relation === 'upload' && localDate !== publishedOn) invalid('UPLOAD_DATE');
      if (normalizeLink({ kind: platform, url: relation.sourceUrl }).url !== canonical) invalid('EVIDENCE_URL');
      return { date: localDate, relation: relation.relation, sourceUrl: canonical, evidence: text(relation.evidence, 300, 'EVIDENCE') };
    }).sort((a, b) => (a.date + a.relation).localeCompare(b.date + b.relation));
    const removalKeys = new Set();
    const checkedRemovals = (raw.removeRelations || []).map(relation => {
      if (!relation || !same(Object.keys(relation).sort(), ['date', 'evidence', 'relation', 'sourceUrl']) ||
        !['broadcast_edit', 'broadcast_replay'].includes(relation.relation) || platform === 'chzzk' && relation.relation !== 'broadcast_replay') invalid('RELATION_REMOVAL');
      const localDate = date(relation.date), relationKey = localDate + ':' + relation.relation;
      if (removalKeys.has(relationKey) || relationKeys.has(relationKey)) invalid('CONFLICTING_RELATION_REMOVAL');
      removalKeys.add(relationKey);
      if (normalizeLink({ kind: platform, url: relation.sourceUrl }).url !== canonical) invalid('EVIDENCE_URL');
      return { date: localDate, relation: relation.relation, sourceUrl: canonical, evidence: text(relation.evidence, 300, 'EVIDENCE') };
    }).sort((a, b) => (a.date + a.relation).localeCompare(b.date + b.relation));
    if (!same(dates, [...new Set(checkedRelations.filter(r => r.relation !== 'upload').map(r => r.date))].sort())) invalid('BROADCAST_DATES');
    // A supplied clock describes the original broadcast. The uploader must
    // obtain it from that source; upload time never supplies this field.
    const broadcastStartAt = raw.broadcastStartAt == null ? null : timestamp(raw.broadcastStartAt, 'BROADCAST_START');
    if (broadcastStartAt && (!dates.includes(new Date(Date.parse(broadcastStartAt) + 9 * 3_600_000).toISOString().slice(0, 10)) ||
      Date.parse(broadcastStartAt) > Date.parse(observedAt) + 30_000)) invalid('BROADCAST_START');
    const video = { platform, videoId, channelId, url: canonical, title: text(raw.title, 500, 'TITLE'),
      thumbnailUrl: raw.withdrawn === true ? null : thumbnail(raw.thumbnailUrl, platform), durationSeconds, publishedAt, publishedOn,
      broadcastDates: dates, broadcastStartAt };
    if (raw.withdrawn !== undefined) {
      if (typeof raw.withdrawn !== 'boolean') invalid('WITHDRAWN');
      if (raw.withdrawn) video.withdrawn = true;
    }
    if (raw.restored !== undefined) {
      if (typeof raw.restored !== 'boolean' || (raw.restored && raw.withdrawn === true)) invalid('RESTORED');
      if (raw.restored) video.restored = true;
    }
    if (raw.searchText !== undefined) {
      if (typeof raw.searchText !== 'string' || raw.searchText.length > 20_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(raw.searchText)) invalid('SEARCH_TEXT');
      video.searchText = raw.withdrawn ? '' : raw.searchText.trim();
    }
    if (raw.searchFields !== undefined) {
      if (!Array.isArray(raw.searchFields) || raw.searchFields.length > 20 || raw.searchFields.some(f => typeof f !== 'string' || !f.trim() || f.length > 40)) invalid('SEARCH_FIELDS');
      video.searchFields = raw.searchFields;
    }
    if (raw.videoKind !== undefined) {
      if (!videoKinds.has(raw.videoKind)) invalid('VIDEO_KIND');
      video.videoKind = raw.videoKind;
    }
    if (raw.playbackStatus !== undefined) {
      if (!playbackStatuses.has(raw.playbackStatus)) invalid('PLAYBACK_STATUS');
      if (raw.playbackStatus === 'restored') {
        if (raw.withdrawn === true) invalid('RESTORED');
        video.restored = true;
        video.playbackStatus = 'playable';
      } else {
        video.playbackStatus = raw.withdrawn ? 'withdrawn' : raw.playbackStatus;
      }
    }
    if (raw.matchStatus !== undefined) {
      if (!matchStatuses.has(raw.matchStatus)) invalid('MATCH_STATUS');
      video.matchStatus = raw.matchStatus;
    }
    if (raw.topicHint !== undefined) {
      if (raw.topicHint === null) {
        video.topicHint = '';
      } else {
        if (typeof raw.topicHint !== 'string' || raw.topicHint.length > 300 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(raw.topicHint)) {
          invalid('TOPIC_HINT');
        }
        video.topicHint = raw.withdrawn ? '' : raw.topicHint.trim().replace(/\s+/g, ' ');
      }
    }
    if (raw.explicitCategories !== undefined) {
      video.explicitCategories = normalizeCurationTagList(raw.explicitCategories, 'EXPLICIT_CATEGORIES');
    }
    if (raw.excludedCategories !== undefined) {
      video.excludedCategories = normalizeCurationTagList(raw.excludedCategories, 'EXCLUDED_CATEGORIES');
    }
    if (raw.explicitActivityIds !== undefined) {
      video.explicitActivityIds = normalizeCurationTagList(raw.explicitActivityIds, 'EXPLICIT_ACTIVITY_IDS');
    }
    if (raw.excludedActivityIds !== undefined) {
      video.excludedActivityIds = normalizeCurationTagList(raw.excludedActivityIds, 'EXCLUDED_ACTIVITY_IDS');
    }
    if (raw.curationSource !== undefined) {
      if (raw.curationSource !== null && !curationSources.has(raw.curationSource)) invalid('CURATION_SOURCE');
      if (raw.curationSource) video.curationSource = raw.curationSource;
    }
    if (raw.managerLocked !== undefined) {
      if (typeof raw.managerLocked !== 'boolean') invalid('MANAGER_LOCKED');
      video.managerLocked = raw.managerLocked;
    }
    if (raw.agentStandaloneLocked !== undefined) {
      if (typeof raw.agentStandaloneLocked !== 'boolean') invalid('STANDALONE_LOCKED');
      video.agentStandaloneLocked = raw.agentStandaloneLocked;
    }
    video.relations = checkedRelations;
    video.observedAt = observedAt;
    if (approxOnly) video.isApproximate = true;
    if (raw.allowNonHangulTitle === true) video.allowNonHangulTitle = true;
    if (raw.preserveExistingRelations === true) video.preserveExistingRelations = true;
    if (checkedRemovals.length) video.removeRelations = checkedRemovals;
    return video;
  }).sort((a, b) => (a.platform + ':' + a.videoId).localeCompare(b.platform + ':' + b.videoId));
  const normalized = { schema: ARCHIVE_SCHEMA, channelId: CHANNEL, videos };
  if (input.summaries?.length) {
    const proof = input.publicCatalogue;
    if (!proof || proof.rootUrl !== PUBLIC_CATALOGUE_ROOT || proof.streamerUrl !== PUBLIC_CATALOGUE_STREAMER ||
      !/^[a-f0-9]{64}$/.test(proof.rootSha256 || '') || !/^[a-f0-9]{64}$/.test(proof.streamerSha256 || '')) invalid('PUBLIC_CATALOGUE');
    const observedAt = timestamp(proof.observedAt, 'OBSERVED_AT');
    if (Date.parse(observedAt) > now + 30_000) invalid('OBSERVED_AT');
    normalized.publicCatalogue = { rootUrl: PUBLIC_CATALOGUE_ROOT, streamerUrl: PUBLIC_CATALOGUE_STREAMER,
      rootSha256: proof.rootSha256, streamerSha256: proof.streamerSha256, observedAt };
    const summaryIds = new Set();
    normalized.summaries = input.summaries.map(raw => {
      if (!raw || typeof raw.videoNo !== 'string' || !/^[1-9]\d{0,19}$/.test(raw.videoNo) || summaryIds.has(raw.videoNo) || raw.channelId !== CHANNEL ||
        raw.url !== './vods/' + raw.videoNo + '/report' || raw.publishedAt !== null) invalid('SUMMARY');
      summaryIds.add(raw.videoNo);
      const summaryObservedAt = timestamp(raw.observedAt, 'OBSERVED_AT');
      if (Date.parse(summaryObservedAt) > now + 30_000) invalid('OBSERVED_AT');
      if (raw.withdrawn !== undefined && typeof raw.withdrawn !== 'boolean') invalid('SUMMARY_WITHDRAWAL');
      const withdrawn = raw.withdrawn === true;
      const lokiVersionCode = withdrawn ? null : versionCode(raw.lokiVersion);
      if (withdrawn ? raw.lokiVersion !== null || raw.lokiVersionCode != null || raw.broadcastDate != null
        : lokiVersionCode === null || lokiVersionCode < MIN_LOKI_VERSION_CODE) invalid('SUMMARY_VERSION');
      const summary = { videoNo: raw.videoNo, channelId: CHANNEL, url: raw.url, title: text(raw.title, 500, 'TITLE'),
        broadcastDate: raw.broadcastDate == null ? null : date(raw.broadcastDate), publishedAt: null,
        lokiVersion: raw.lokiVersion, lokiVersionCode, observedAt: summaryObservedAt };
      const hasSearchText = raw.searchText !== undefined, hasSearchHash = raw.searchTextSha256 !== undefined;
      if (hasSearchText !== hasSearchHash || hasSearchText && (withdrawn || typeof raw.searchText !== 'string' || raw.searchText.length > 80_000 || typeof raw.searchTextSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(raw.searchTextSha256 || ''))) invalid('SUMMARY_SEARCH_TEXT');
      if (hasSearchText) { summary.searchText = raw.searchText; summary.searchTextSha256 = raw.searchTextSha256; }
      if (withdrawn) summary.withdrawn = true;
      return summary;
    }).sort((a, b) => a.videoNo.localeCompare(b.videoNo));
  }
  return normalized;
}

async function publicSource(url, request, { html = false, markdown = false, missing = false, role } = {}) {
  let response;
  // Workers rejects redirect:error before I/O. Manual plus !ok still refuses every 3xx.
  try { response = await request(url, { method: 'GET', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    headers: { 'User-Agent': 'CVA-Dayline-Public-Catalogue/1.0', Accept: html ? 'text/html' : markdown ? 'text/markdown' : 'application/json' } }); }
  catch { throw new Error('ARCHIVE_PUBLIC_SOURCE_UNAVAILABLE_' + role + '_FETCH'); }
  if (missing && [404, 410].includes(response.status)) return null;
  if (!response.ok) throw new Error('ARCHIVE_PUBLIC_SOURCE_UNAVAILABLE_' + role + '_HTTP_' + response.status);
  const contentType = response.headers.get('Content-Type') || '';
  if (markdown ? !['text/markdown', 'text/plain'].some(type => contentType.includes(type)) : !contentType.includes(html ? 'text/html' : 'application/json')) throw new Error('ARCHIVE_PUBLIC_SOURCE_UNAVAILABLE_' + role + '_CONTENT_TYPE');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > 2_000_000) invalid('PUBLIC_CATALOGUE');
  return bytes;
}

async function publicJson(url, request, options) {
  const bytes = await publicSource(url, request, options);
  if (bytes === null) return null;
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
  let value;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { invalid('PUBLIC_CATALOGUE'); }
  return { hash, value };
}

async function publicSummaryVersion(summary, request) {
  const metadata = await publicJson('./vods/' + summary.videoNo + '/metadata.json', request, { missing: true, role: 'METADATA' });
  if (metadata && (!metadata.value || typeof metadata.value !== 'object' || Array.isArray(metadata.value))) invalid('PUBLIC_CATALOGUE');
  let identity = metadata?.value?.summary_pipeline;
  // Missing legacy projection may use the exact public report badge. An
  // explicit old, malformed or conflicting identity may not be upgraded by it.
  if (identity == null) {
    const bytes = await publicSource(summary.url, request, { html: true, role: 'REPORT' });
    identity = htmlIdentity(new TextDecoder().decode(bytes));
  }
  const actual = identityVersion(identity);
  if (summary.withdrawn === true) {
    if (actual !== null && versionCode(actual) >= MIN_LOKI_VERSION_CODE) invalid('SUMMARY_WITHDRAWAL');
    return;
  }
  if (actual !== summary.lokiVersion || versionCode(actual) < MIN_LOKI_VERSION_CODE) invalid('SUMMARY_VERSION');
}

async function verifyPublicSummaries(batch, request) {
  if (!batch.summaries?.length) return;
  const [root, streamer] = await Promise.all([publicJson(PUBLIC_CATALOGUE_ROOT, request, { role: 'ROOT' }), publicJson(PUBLIC_CATALOGUE_STREAMER, request, { role: 'STREAMER' })]);
  if (root.hash !== batch.publicCatalogue.rootSha256 || streamer.hash !== batch.publicCatalogue.streamerSha256) throw new Error('STALE_ARCHIVE_PUBLIC_CATALOGUE');
  if (!Array.isArray(root.value?.streamers)) invalid('PUBLIC_CATALOGUE');
  const streamerId = 'channel-' + CHANNEL, matches = root.value.streamers.filter(row => row.channel_id === CHANNEL && row.platform === 'chzzk');
  if (matches?.length !== 1 || matches[0].streamer_id !== streamerId || streamer.value?.streamer?.streamer_id !== streamerId ||
    streamer.value.streamer.channel_id !== CHANNEL || streamer.value.streamer.platform !== 'chzzk') invalid('PUBLIC_CATALOGUE');
  const rows = streamer.value.reports ?? streamer.value.vods;
  if (!Array.isArray(rows)) invalid('PUBLIC_CATALOGUE');
  const matched = new Map();
  for (const summary of batch.summaries) {
    const candidates = rows.filter(row => row.kind === 'vod' && row.video_no === summary.videoNo && row.streamer_id === streamerId);
    if (candidates.length !== 1 || candidates[0].title?.trim() !== summary.title) invalid('PUBLIC_SUMMARY');
    await publicSummaryVersion(summary, request);
    if (summary.searchText !== undefined) {
      const bytes = await publicSource('./vods/' + summary.videoNo + '/report.md', request, { markdown: true, role: 'MARKDOWN' });
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
      let body;
      try { body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { invalid('SUMMARY_SEARCH_TEXT'); }
      if (body.length > 80_000 || hash !== summary.searchTextSha256 || body !== summary.searchText) invalid('SUMMARY_SEARCH_TEXT');
    }
    if (summary.broadcastDate !== null) {
      // Legacy catalogue published_at can fall back to VOD upload time. Only
      // the public provider's real liveOpenDate can establish a broadcast day.
      const url = 'https://api.chzzk.naver.com/service/v2/videos/' + summary.videoNo;
      if (!matched.has(url)) matched.set(url, await publicJson(url, request, { role: 'CLOCK' }));
      const content = matched.get(url).value?.content, start = content?.liveOpenDate;
      if (String(content?.videoNo) !== summary.videoNo || content?.channel?.channelId !== CHANNEL ||
        typeof start !== 'string' || !/^20\d{2}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(start) || date(start.slice(0, 10)) !== summary.broadcastDate) invalid('SUMMARY_BROADCAST_DATE');
    }
  }
}

async function lookupSummaries(db, summaries) {
  if (!summaries.length) return [];
  const rows = await db.batch(summaries.map(summary => db.prepare('SELECT metadata_json FROM dayline_archive_summaries WHERE video_no=?').bind(summary.videoNo)));
  return rows.map(row => row.results.length ? JSON.parse(row.results[0].metadata_json) : null);
}

function storedVideo(row, rows) {
  if (!row) return null;
  const { observedAt, ...metadata } = JSON.parse(row.metadata_json);
  return { ...metadata, broadcastStartAt: metadata.broadcastStartAt ?? null,
    relations: rows.map(r => ({ date: r.local_date, relation: r.relation, sourceUrl: r.source_url, evidence: r.evidence })), observedAt };
}

async function lookup(db, videos) {
  if (!videos.length) return [];
  const statements = [];
  for (const video of videos) {
    statements.push(db.prepare('SELECT metadata_json FROM dayline_archive_videos WHERE platform=? AND video_id=?').bind(video.platform, video.videoId));
    statements.push(db.prepare('SELECT local_date,relation,source_url,evidence FROM dayline_archive_relations WHERE platform=? AND video_id=? ORDER BY local_date,relation').bind(video.platform, video.videoId));
  }
  const result = await db.batch(statements);
  return videos.map((_, i) => storedVideo(result[i * 2].results[0], result[i * 2 + 1].results));
}

async function lookupVerifiedIntervalIds(db, videos) {
  const ytIds = [...new Set((videos || []).filter(v => v.platform === 'youtube').map(v => v.videoId))];
  const verifiedIds = new Set();
  if (!ytIds.length) return verifiedIds;
  try {
    const res = await db.batch(
      ytIds.map(id =>
        db.prepare(
          "SELECT edit_video_id FROM dayline_vodmatch_intervals WHERE edit_platform='youtube' AND edit_video_id=? AND status='verified' AND COALESCE(attribution_tier,'')<>'held_media_mismatch' LIMIT 1"
        ).bind(id)
      )
    );
    for (const r of res) {
      if (r?.results?.[0]?.edit_video_id) verifiedIds.add(r.results[0].edit_video_id);
    }
  } catch { /* pre-0017 schema may lack dayline_vodmatch_intervals */ }
  return verifiedIds;
}

  function mergedVideo(before, input, { hasVerifiedIntervals = false } = {}) {
  // Withdrawal commands belong to the reviewed job, never to stored public metadata.
  const {
    removeRelations = [],
    restored = false,
    isApproximate = false,
    publishedAtApproximate = false,
    allowNonHangulTitle = false,
    preserveExistingRelations = false,
    ...video
  } = input;
  const approxOnly = isApproximate === true || publishedAtApproximate === true;
  const kstDayOfIso = iso => new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, 10);
  const normalizeEmptyYoutubeStatus = target => {
    if (
      target?.platform === 'youtube' &&
      target.withdrawn !== true &&
      target.matchStatus !== 'held' &&
      !hasVerifiedIntervals &&
      ['verified_broadcast', 'multi_broadcast', 'inferred'].includes(target.matchStatus)
    ) {
      const hasNonUploadRel = (target.relations || []).some(r => r.relation !== 'upload');
      if (!hasNonUploadRel && !(Array.isArray(target.broadcastDates) && target.broadcastDates.length > 0)) {
        target.matchStatus = 'unmatched';
        target.broadcastDates = [];
      }
    }
    return target;
  };
  if (!before) {
    if (removeRelations.length) invalid('RELATION_TARGET');
    const isVerifiedChzzk = video.platform === 'chzzk' && video.broadcastStartAt && video.withdrawn !== true;
    if (!approxOnly && !isVerifiedChzzk) return normalizeEmptyYoutubeStatus({ ...video });
    const { relations: _r, observedAt: obsAt, ...rest } = video;
    const initialRels = isVerifiedChzzk
      ? (_r || []).filter(r => r.relation !== 'broadcast_replay' || r.date === kstDayOfIso(video.broadcastStartAt))
      : (_r || []);
    const initialDates = isVerifiedChzzk
      ? [...new Set(initialRels.filter(r => r.relation !== 'upload').map(r => r.date))].sort()
      : rest.broadcastDates;
    if (isVerifiedChzzk && rest.matchStatus !== 'held') rest.matchStatus = 'verified_broadcast';
    if (approxOnly) {
      return normalizeEmptyYoutubeStatus({
        ...rest,
        publishedAt: null,
        publishedOn: null,
        broadcastDates: initialDates,
        relations: initialRels.filter(r => r.relation !== 'upload'),
        observedAt: obsAt,
      });
    }
    return normalizeEmptyYoutubeStatus({
      ...rest,
      broadcastDates: initialDates,
      relations: initialRels,
      observedAt: obsAt,
    });
  }
  const wasWithdrawn = before.withdrawn === true || before.withdrawn === 1 || before.playbackStatus === 'withdrawn';
  if (wasWithdrawn && restored !== true && video.withdrawn !== true) {
    // Ordinary collector refreshes cannot overwrite or resurrect a withdrawn tombstone.
    return before;
  }
  const mergedRelations = new Map(before.relations.map(r => [r.date + ':' + r.relation, r]));
  const isAutoVttEvidence = ev => /3asset_vtt_aligned|auto_vtt_aligned/i.test(String(ev || ''));
  const isLowTrustSyncEvidence = ev => /^(?:existing_edit_link|existing_verified_edit|existing_verified_match|existing_multi_broadcast|existing_replay_pair|sync_replay_|chzzk_api_vod|youtube_rss_sync|youtube_api_sync|3asset_vtt_aligned|auto_vtt_aligned)/i.test(String(ev || '').trim());
  const isCompilationEditTitle = titleText => /하이라이트|핫클립|\d+\s*주차|월간\s*핫클립|주간\s*핫클립/i.test(String(titleText || ''));
  const hasVerifiedOriginEditRel = before.relations.some(r => r.relation === 'broadcast_edit' && !isAutoVttEvidence(r.evidence));
  const hasExistingBroadcastRel = before.relations.some(r => r.relation === 'broadcast_edit' || r.relation === 'broadcast_replay');
  const preserveRelLock = preserveExistingRelations === true && hasExistingBroadcastRel && removeRelations.length === 0;
  const compilationTitle = isCompilationEditTitle(video.title || before.title);
  for (const relation of removeRelations) {
    const key = relation.date + ':' + relation.relation, existing = mergedRelations.get(key);
    // An absent key was already withdrawn; a changed identity needs a new correction.
    if (existing && !same(existing, relation)) throw new Error('STALE_RELATION');
    mergedRelations.delete(key);
  }
  for (const relation of video.relations) {
    if (relation.relation === 'upload') {
      if (approxOnly) continue;
      for (const [k, existingRel] of mergedRelations.entries()) {
        if (existingRel.relation === 'upload' && existingRel.date !== relation.date) {
          mergedRelations.delete(k);
        }
      }
    } else if (preserveRelLock) {
      // Immutability guard: periodic discovery/view sync must never overwrite or delete existing verified broadcast relations.
      continue;
    } else {
      const existingSameDate = mergedRelations.get(relation.date + ':' + relation.relation);
      if (existingSameDate && isLowTrustSyncEvidence(relation.evidence) && !isLowTrustSyncEvidence(existingSameDate.evidence)) {
        continue;
      }
      if (relation.relation === 'broadcast_edit' && isAutoVttEvidence(relation.evidence)) {
        if (existingSameDate && !isAutoVttEvidence(existingSameDate.evidence)) {
          continue;
        }
        if (!compilationTitle && hasVerifiedOriginEditRel && !existingSameDate) {
          continue;
        }
      }
    }
    mergedRelations.set(relation.date + ':' + relation.relation, relation);
  }
  const { relations: _inputRels, observedAt: inputObservedAt, ...videoBody } = video;
  const after = { ...videoBody };
  // Invariant 1: Never allow non-Hangul English auto-translated titles to overwrite existing Hangul titles.
  if (hasHangulText(before.title) && !hasHangulText(after.title) && allowNonHangulTitle !== true && after.withdrawn !== true) {
    after.title = before.title;
  }
  // Invariant 2: Never let approximate flat-playlist dates overwrite confirmed publishedOn/publishedAt.
  if (approxOnly && after.withdrawn !== true) {
    after.publishedAt = before.publishedAt ?? null;
    after.publishedOn = before.publishedOn ?? null;
  }
  if (wasWithdrawn && restored === true) {
    delete after.withdrawn;
    if (!after.playbackStatus || after.playbackStatus === 'withdrawn') {
      after.playbackStatus = 'playable';
    }
  }
  for (const field of ['thumbnailUrl', 'durationSeconds', 'publishedAt', 'publishedOn', 'broadcastStartAt']) {
    if (after[field] === null && after.withdrawn !== true) after[field] = before[field];
  }
  const editCurationFields = ['topicHint', 'explicitCategories', 'excludedCategories', 'explicitActivityIds', 'excludedActivityIds', 'curationSource', 'managerLocked', 'agentStandaloneLocked'];
  const keepLockedEdit = before?.managerLocked === true && after.curationSource !== 'manager' && after.withdrawn !== true;
  if (keepLockedEdit) {
    for (const field of editCurationFields) {
      if (before[field] !== undefined) after[field] = before[field];
      else delete after[field];
    }
  }
  for (const field of ['searchText', 'searchFields', 'videoKind', 'playbackStatus', 'matchStatus', ...editCurationFields]) {
    if (after[field] === undefined && before[field] !== undefined && after.withdrawn !== true) {
      if (!(wasWithdrawn && restored === true && field === 'playbackStatus' && before[field] === 'withdrawn')) {
        after[field] = before[field];
      }
    }
  }
  if (after.withdrawn !== true) {
    if (before.playbackStatus === 'playable' && after.playbackStatus === 'unverified') {
      after.playbackStatus = 'playable';
    }
    if (preserveRelLock && before.matchStatus && before.matchStatus !== 'unmatched') {
      after.matchStatus = before.matchStatus;
    } else if (['verified_broadcast', 'multi_broadcast', 'inferred', 'held'].includes(before.matchStatus) && (!after.matchStatus || after.matchStatus === 'unmatched' || after.matchStatus === 'date_only')) {
      after.matchStatus = before.matchStatus;
    } else if (before.matchStatus === 'multi_broadcast' && ['verified_broadcast', 'inferred'].includes(after.matchStatus) && removeRelations.length === 0) {
      after.matchStatus = 'multi_broadcast';
    }
    const editRelDates = new Set([...mergedRelations.values()].filter(r => r.relation === 'broadcast_edit').map(r => r.date));
    if (after.matchStatus !== 'held' && (editRelDates.size >= 2 || (compilationTitle && editRelDates.size >= 1))) {
      after.matchStatus = 'multi_broadcast';
    }
  }
  if (after.withdrawn === true) {
    after.thumbnailUrl = null;
    after.searchText = '';
    after.playbackStatus = 'withdrawn';
    for (const field of editCurationFields) delete after[field];
  }
  // Invariant 3: At most one 'upload' relation per video, aligned with publishedOn when set.
  const uploadRels = [...mergedRelations.values()].filter(r => r.relation === 'upload');
  if (uploadRels.length > 1) {
    const keepDate = after.publishedOn || uploadRels[uploadRels.length - 1].date;
    let keptOne = false;
    for (const [k, r] of mergedRelations.entries()) {
      if (r.relation === 'upload') {
        if (!keptOne && r.date === keepDate) {
          keptOne = true;
        } else {
          mergedRelations.delete(k);
        }
      }
    }
  }
  // Invariant 4: CHZZK VODs with a confirmed broadcastStartAt (liveOpenDate) belong strictly to that single KST start date.
  if (after.platform === 'chzzk' && after.broadcastStartAt && after.withdrawn !== true) {
    const chzzkStartDay = kstDayOfIso(after.broadcastStartAt);
    const startRemoved = removeRelations.some(r => r.date === chzzkStartDay && r.relation === 'broadcast_replay');
    for (const [k, r] of mergedRelations.entries()) {
      if (r.relation === 'broadcast_replay' && r.date !== chzzkStartDay) {
        mergedRelations.delete(k);
      }
    }
    if (!startRemoved && !mergedRelations.has(chzzkStartDay + ':broadcast_replay')) {
      const startRel = video.relations.find(r => r.relation === 'broadcast_replay' && r.date === chzzkStartDay)
        || before.relations.find(r => r.relation === 'broadcast_replay' && r.date === chzzkStartDay);
      if (startRel) mergedRelations.set(chzzkStartDay + ':broadcast_replay', startRel);
    }
    if (after.matchStatus !== 'held') after.matchStatus = 'verified_broadcast';
  }
  after.relations = [...mergedRelations.values()].sort((a, b) => (a.date + a.relation).localeCompare(b.date + b.relation));
  after.observedAt = inputObservedAt;
  after.broadcastDates = [...new Set(after.relations.filter(r => r.relation !== 'upload').map(r => r.date))].sort();
  normalizeEmptyYoutubeStatus(after);
  if (removeRelations.length && after.broadcastStartAt &&
    !after.broadcastDates.includes(new Date(Date.parse(after.broadcastStartAt) + 9 * 3_600_000).toISOString().slice(0, 10))) invalid('BROADCAST_START');
  const comparable = v => ({ ...v, observedAt: null });
  if (same(comparable(before), comparable(after))) return before;
  if (Date.parse(input.observedAt) < Date.parse(before.observedAt)) throw new Error('STALE_ARCHIVE_OBSERVATION');
  return after;
}

export async function runArchiveOperation(db, input, { action = 'archive-preview', receipt = null, now = Date.now(), request = fetch } = {}) {
  if (!['archive-preview', 'archive-apply'].includes(action)) invalid('ACTION');
  const batch = normalizeArchiveBatch(input, now), jobHash = await digest(batch);
  await verifyPublicSummaries(batch, request);
  const [state, previous, previousSummaries, verifiedIntervalVideoIds] = await Promise.all([
    db.prepare('SELECT version FROM dayline_archive_state WHERE id=1').first(),
    lookup(db, batch.videos),
    lookupSummaries(db, batch.summaries || []),
    lookupVerifiedIntervalIds(db, batch.videos),
  ]);
  const changes = [];
  batch.videos.forEach((video, index) => {
    const before = previous[index],
      after = mergedVideo(before, video, {
        hasVerifiedIntervals: video.platform === 'youtube' && verifiedIntervalVideoIds.has(video.videoId),
      });
    if (!same(before, after)) changes.push({ action: before ? 'update' : 'add', before, after });
  });
  (batch.summaries || []).forEach((summary, index) => {
    const before = previousSummaries[index], after = { ...summary };
    if (summary.withdrawn === true && !before) return; // No hidden tombstone for a never-qualified VOD.
    if (before && after.broadcastDate === null) after.broadcastDate = before.broadcastDate;
    if (before && summary.withdrawn !== true && summary.searchText === undefined && before.searchText !== undefined) {
      after.searchText = before.searchText; after.searchTextSha256 = before.searchTextSha256;
    }
    if (before && same({ ...before, observedAt: null }, { ...after, observedAt: null })) return;
    if (before && Date.parse(after.observedAt) < Date.parse(before.observedAt)) throw new Error('STALE_ARCHIVE_OBSERVATION');
    changes.push({ kind: 'summary', action: before ? 'update' : 'add', before, after });
  });
  const review = { schema: ARCHIVE_REVIEW_SCHEMA, jobHash, baseVersion: state.version,
    baseline: await digest(batch.summaries?.length ? { videos: previous, summaries: previousSummaries } : previous), changes };
  if (action === 'archive-preview') return review;
  if (!receipt || !same(receipt, review)) throw new Error('STALE_OR_MISSING_ARCHIVE_REVIEW');
  if (!changes.length) return { status: 'NO_CHANGE', version: state.version, imported: 0 };
  const token = crypto.randomUUID(), nextVersion = state.version + 1;
  const statements = [db.prepare('UPDATE dayline_archive_state SET version=version+1,operation_token=? WHERE id=1 AND version=?').bind(token, state.version)];
  for (const { kind, before, after } of changes) {
    if (kind === 'summary') {
      statements.push(db.prepare(`INSERT INTO dayline_archive_summaries (video_no,channel_id,title,broadcast_date,metadata_json,catalogue_json)
        SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
        ON CONFLICT(video_no) DO UPDATE SET channel_id=excluded.channel_id,title=excluded.title,broadcast_date=excluded.broadcast_date,
          metadata_json=excluded.metadata_json,catalogue_json=excluded.catalogue_json`)
        .bind(after.videoNo, after.channelId, after.title, after.broadcastDate, JSON.stringify(after), JSON.stringify(batch.publicCatalogue), nextVersion, token));
      continue;
    }
    const { relations: videoRelations, ...metadata } = after;
    const searchTextCol = typeof after.searchText === 'string' ? after.searchText : '';
    const searchFieldsCol = JSON.stringify(Array.isArray(after.searchFields) ? after.searchFields : ['videoId', 'title']);
    const videoKindCol = after.videoKind || 'unknown';
    const playbackStatusCol = after.withdrawn ? 'withdrawn' : (after.playbackStatus || 'unverified');
    const matchStatusCol = after.matchStatus || 'unmatched';
    statements.push(db.prepare(`INSERT INTO dayline_archive_videos (platform,video_id,channel_id,title,published_on,metadata_json,search_text,search_fields_json,video_kind,playback_status,match_status)
      SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
      ON CONFLICT(platform,video_id) DO UPDATE SET channel_id=excluded.channel_id,title=excluded.title,published_on=excluded.published_on,metadata_json=excluded.metadata_json,
        search_text=excluded.search_text,search_fields_json=excluded.search_fields_json,video_kind=excluded.video_kind,playback_status=excluded.playback_status,match_status=excluded.match_status`)
      .bind(after.platform, after.videoId, after.channelId, after.title, after.publishedOn, JSON.stringify(metadata),
        searchTextCol, searchFieldsCol, videoKindCol, playbackStatusCol, matchStatusCol, nextVersion, token));
    for (const relation of before?.relations || []) {
      if (videoRelations.some(kept => kept.date === relation.date && kept.relation === relation.relation)) continue;
      statements.push(db.prepare(`DELETE FROM dayline_archive_relations
        WHERE platform=? AND video_id=? AND local_date=? AND relation=? AND source_url=? AND evidence=?
          AND EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)`)
        .bind(after.platform, after.videoId, relation.date, relation.relation, relation.sourceUrl, relation.evidence, nextVersion, token));
    }
    for (const relation of videoRelations) statements.push(db.prepare(`INSERT INTO dayline_archive_relations (platform,video_id,local_date,relation,source_url,evidence)
      SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM dayline_archive_state WHERE id=1 AND version=? AND operation_token=?)
      ON CONFLICT(platform,video_id,local_date,relation) DO UPDATE SET source_url=excluded.source_url,evidence=excluded.evidence`)
      .bind(after.platform, after.videoId, relation.date, relation.relation, relation.sourceUrl, relation.evidence, nextVersion, token));
  }
  // D1 batches are atomic transactions. The unique token guards every write if
  // another reviewed writer won between the read and this compare-and-swap.
  const result = await db.batch(statements);
  if (result[0].meta?.changes !== 1) throw new Error('STALE_OR_MISSING_ARCHIVE_REVIEW');
  const videoChanges = changes.filter(change => change.kind !== 'summary').map(change => change.after);
  const summaryChanges = changes.filter(change => change.kind === 'summary').map(change => change.after);
  const [actual, actualSummaries] = await Promise.all([lookup(db, videoChanges), lookupSummaries(db, summaryChanges)]);
  if (!same(actual, videoChanges) || !same(actualSummaries, summaryChanges)) throw new Error('ARCHIVE_PUBLIC_READBACK_MISMATCH');
  const resultValue = { status: 'ARCHIVE_UPDATED', version: nextVersion, imported: changes.length, videos: actual };
  if (batch.summaries?.length) resultValue.summaries = actualSummaries.map(publicSummary);
  return resultValue;
}

const QUERY_PARAMS = new Set([
  'q', 'from', 'to', 'kind', 'sort', 'view', 'limit', 'cursor',
  'category', 'activity', 'videoKind', 'keyOnly', 'hasScenes', 'playableOnly', 'excludeShort'
]);

function publicSummary(summary) {
  const { searchText, ...metadata } = summary;
  return metadata;
}

export function isPublicScene(scene, { withdrawnKeys, withdrawnUrls } = {}) {
  if (scene?.approvalStatus !== 'approved' || scene.localReadback === true ||
      scene.matchStatus === 'held' || scene.matchStatus === 'withdrawn' ||
      scene.withdrawn === true || scene.playbackStatus === 'withdrawn') return false;
  if (!withdrawnKeys?.size && !withdrawnUrls?.size) return true;
  const original = String(scene.originalVodId || '');
  if (original && withdrawnKeys?.has(original.includes(':') ? original : 'chzzk:' + original)) return false;
  if (scene.editVideoId && withdrawnKeys?.has('youtube:' + scene.editVideoId)) return false;
  if (scene.sourceVideoId && withdrawnKeys?.has((scene.sourcePlatform || 'youtube') + ':' + scene.sourceVideoId)) return false;
  if (scene.videoId && withdrawnKeys?.has((scene.platform || 'youtube') + ':' + scene.videoId)) return false;
  for (const url of [scene.url, scene.editUrl]) {
    if (!url) continue;
    if (withdrawnUrls?.has(url)) return false;
    const ytId = youtubeVideoId(url);
    if (ytId && withdrawnKeys?.has('youtube:' + ytId)) return false;
    const vodId = chzzkVodIdFromUrl(String(url).split(/[?#]/, 1)[0]);
    if (vodId && withdrawnKeys?.has('chzzk:' + vodId)) return false;
  }
  return true;
}

export function sanitizePublicRecordDetails(details) {
  if (!details || typeof details !== 'object') return details;
  const { reconstructionRationale: _privateNote, ...visible } = details;
  return visible;
}

export function sanitizePublicVideoMetadata(video) {
  if (!video || typeof video !== 'object') return video;
  const {
    searchText: _searchText,
    reviewAudit: _reviewAudit,
    reviewHoldReason: _reviewHoldReason,
    reviewHoldAt: _reviewHoldAt,
    standaloneRationale: _standaloneRationale,
    ...metadata
  } = video;
  return metadata;
}

function publicVideo(video) {
  return sanitizePublicVideoMetadata(video);
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function flagParam(params, key) {
  if (!params.has(key)) return false;
  const value = params.get(key);
  if (value !== '0' && value !== '1') invalid('QUERY');
  return value === '1';
}

function queryOptions(params) {
  for (const key of params.keys()) if (!QUERY_PARAMS.has(key) || params.getAll(key).length !== 1) invalid('QUERY');
  const q = (params.get('q') || '').trim(), kind = params.get('kind') || 'all';
  const sort = params.has('sort') ? params.get('sort') : 'newest';
  const view = params.has('view') ? params.get('view') : 'flat';
  const category = (params.get('category') || '').trim();
  const activity = (params.get('activity') || '').trim();
  const videoKind = (params.get('videoKind') || '').trim();
  const keyOnly = flagParam(params, 'keyOnly');
  const hasScenes = flagParam(params, 'hasScenes');
  const playableOnly = flagParam(params, 'playableOnly');
  const excludeShort = flagParam(params, 'excludeShort');
  if (q.length > 100 || /[\u0000-\u001f]/.test(q) ||
    !['all', 'record', 'video', 'summary'].includes(kind) ||
    !['newest', 'oldest', 'views'].includes(sort) ||
    !['flat', 'broadcast'].includes(view) ||
    category.length > 120 || /[\u0000-\u001f]/.test(category) ||
    activity.length > 80 || /[\u0000-\u001f]/.test(activity) ||
    (videoKind && !videoKinds.has(videoKind))) invalid('QUERY');
  const from = params.has('from') ? date(params.get('from')) : '', to = params.has('to') ? date(params.get('to')) : '2099-12-31';
  if (from > to) invalid('QUERY');
  const rawLimit = params.get('limit') || '25';
  if (!/^[1-9]\d?$/.test(rawLimit) || Number(rawLimit) > 50) invalid('QUERY');
  let cursor = null;
  if (params.has('cursor')) {
    const raw = params.get('cursor');
    if (raw.length > 1000 || !/^[A-Za-z0-9_-]+$/.test(raw)) invalid('CURSOR');
    try { cursor = JSON.parse(atob(raw.replace(/-/g, '+').replace(/_/g, '/'))); } catch { invalid('CURSOR'); }
    const cursorKeys = cursor ? Object.keys(cursor).sort() : [];
    const validKeyShape = same(cursorKeys, ['date', 'key', 'query']) || (same(cursorKeys, ['date', 'key', 'query', 'views']) && typeof cursor.views === 'number' && Number.isFinite(cursor.views));
    if (!cursor || !validKeyShape || typeof cursor.key !== 'string' || cursor.key.length > 240 || !/^(?:record|video|summary):[^\u0000-\u0020\u007f]+$/.test(cursor.key) || cursor.date !== '' && date(cursor.date) !== cursor.date) invalid('CURSOR');
  }
  return { q, kind, sort, view, from, to, limit: Number(rawLimit), cursor, category, activity, videoKind, keyOnly, hasScenes, playableOnly, excludeShort };
}

function findMatchedTerm(value, queries) {
  const lower = String(value || '').toLowerCase();
  const terms = Array.isArray(queries) ? queries : [queries];
  for (const term of terms) {
    if (typeof term !== 'string' || !term) continue;
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1) return { term, index: idx };
  }
  return { term: '', index: -1 };
}

function excerpt(value, queries) {
  const str = String(value || '');
  const { index } = findMatchedTerm(str, queries);
  const start = index === -1 ? 0 : Math.max(0, index - 30);
  const end = Math.min(str.length, start + 138);
  return (start ? '…' : '') + str.slice(start, end) + (end < str.length ? '…' : '');
}

function textMatchesAliases(textValue, category, packCtx = resolveArchivePackContext()) {
  if (!category) return true;
  const eng = packCtx.engine;
  const canonical = eng.canonicalCategory(category);
  const raw = String(textValue || '');
  const hay = canonical === '스타크래프트 : 리마스터' ? raw.replace(eng.SC2_STRIP_RE, ' ') : raw;
  if (!hay.trim()) return false;
  const lower = hay.toLocaleLowerCase('ko-KR');
  return eng.expandCategoryAliases(category).some(alias => {
    const clean = String(alias || '').trim().toLocaleLowerCase('ko-KR');
    if (!clean) return false;
    if (clean.length <= 2) {
      return eng.buildShortAliasRegex(clean).test(lower);
    }
    return lower.includes(clean);
  });
}

function chzzkVodIdFromUrl(url) {
  const match = typeof url === 'string' && /^https:\/\/chzzk\.naver\.com\/video\/([1-9]\d*)$/.exec(url);
  return match ? match[1] : null;
}

function youtubeVideoIdFromUrl(url) {
  const match = typeof url === 'string' && /^https:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(url);
  return match ? match[1] : null;
}

function filterActiveLinks(links, ctx) {
  if (!Array.isArray(links) || (!ctx.withdrawnUrls?.size && !ctx.withdrawnKeys?.size)) return links || [];
  return links.filter(link => {
    if (!link) return false;
    if (ctx.withdrawnUrls.has(link.url)) return false;
    const chzId = chzzkVodIdFromUrl(link.url);
    if (chzId && ctx.withdrawnKeys.has('chzzk:' + chzId)) return false;
    const ytId = youtubeVideoIdFromUrl(link.url);
    if (ytId && ctx.withdrawnKeys.has('youtube:' + ytId)) return false;
    return true;
  });
}

function buildSearchTerms(q, packCtx = resolveArchivePackContext()) {
  return q ? [...new Set([q, ...packCtx.engine.expandCategoryAliases(q)])] : [];
}

function videoMatchDetails(title, searchText, searchFields, qTerms, url) {
  const terms = Array.isArray(qTerms) ? qTerms : (qTerms ? [qTerms] : []);
  if (!terms.length) return null;
  const inTitle = findMatchedTerm(title || '', terms).index !== -1;
  const matchedField = inTitle ? 'title' : 'searchText';
  const sourceText = inTitle ? title : (searchText || title || '');
  return {
    source: 'video',
    matchedField,
    searchFields: Array.isArray(searchFields) && searchFields.length ? searchFields : ['videoId', 'title'],
    text: excerpt(sourceText, terms),
    sourceUrl: url
  };
}

// Hydrate the selected bundles in fixed set queries, rather than two D1 calls
// per attached video. Record links and exact start clocks alone form the join.
async function bundleVideos(db, keys) {
  if (!keys.length) return new Map();
  const ids = JSON.stringify([...new Set(keys)]);
  const result = await db.batch([
    db.prepare(`SELECT platform,video_id,metadata_json,search_fields_json,video_kind,playback_status,match_status FROM dayline_archive_videos
      WHERE platform||':'||video_id IN (SELECT value FROM json_each(?))
        AND COALESCE(playback_status,'')<>'withdrawn'
        AND COALESCE(json_extract(metadata_json,'$.withdrawn'),0)<>1`).bind(ids),
    db.prepare(`SELECT platform,video_id,local_date,relation,source_url,evidence FROM dayline_archive_relations
      WHERE platform||':'||video_id IN (SELECT value FROM json_each(?)) ORDER BY local_date,relation`).bind(ids)
  ]);
  const relationsByVideo = new Map();
  for (const row of result[1].results) {
    const key = row.platform + ':' + row.video_id;
    if (!relationsByVideo.has(key)) relationsByVideo.set(key, []);
    relationsByVideo.get(key).push(row);
  }
  const unverifiedYtIds = [];
  const preparedRows = result[0].results.map(row => {
    const key = row.platform + ':' + row.video_id;
    const base = storedVideo(row, relationsByVideo.get(key) || []);
    const rawPlayback = base.playbackStatus || row.playback_status || 'unverified';
    if (row.platform === 'youtube' && rawPlayback === 'unverified' && base.thumbnailUrl) {
      unverifiedYtIds.push(row.video_id);
    }
    return { row, key, base, rawPlayback };
  });
  let observedYtIds = new Set();
  if (unverifiedYtIds.length) {
    try {
      const obsRes = await db.prepare(
        `SELECT j.value AS video_id FROM json_each(?) j
         WHERE EXISTS (SELECT 1 FROM dayline_video_observations o WHERE o.platform='youtube' AND o.video_id=j.value AND o.view_count IS NOT NULL)`
      ).bind(JSON.stringify([...new Set(unverifiedYtIds)])).all();
      observedYtIds = new Set((obsRes.results || []).map(r => r.video_id));
    } catch { /* pre-0017 schema may lack dayline_video_observations */ }
  }
  return new Map(preparedRows.map(({ row, key, base, rawPlayback }) => {
    const searchFields = base.searchFields || safeJsonParse(row.search_fields_json, ['videoId', 'title']);
    const effectivePlayback = (
      rawPlayback === 'unverified' &&
      row.platform === 'youtube' &&
      Boolean(base.thumbnailUrl) &&
      observedYtIds.has(row.video_id)
    ) ? 'playable' : rawPlayback;
    return [key, publicVideo({
      ...base,
      searchFields,
      videoKind: base.videoKind || row.video_kind || 'unknown',
      playbackStatus: effectivePlayback,
      matchStatus: base.matchStatus || row.match_status || 'unmatched'
    })];
  }));
}

async function bundleSummaries(db, ids, q) {
  if (!ids.length) return new Map();
  const rows = await db.prepare(`WITH matched AS (SELECT video_no,title,json_remove(metadata_json,'$.searchText') AS metadata_json,
    COALESCE(json_extract(metadata_json,'$.searchText'),'') AS body,
    instr(lower(COALESCE(json_extract(metadata_json,'$.searchText'),'')),lower(?)) AS position FROM dayline_archive_summaries
    WHERE video_no IN (SELECT value FROM json_each(?)) AND json_type(metadata_json,'$.lokiVersionCode')='integer'
      AND json_extract(metadata_json,'$.lokiVersionCode')>=${MIN_LOKI_VERSION_CODE}
      AND COALESCE(json_extract(metadata_json,'$.withdrawn'),0)<>1)
    SELECT video_no,metadata_json,CASE WHEN ?<>'' AND position>0 THEN
      CASE WHEN position>30 THEN '…' ELSE '' END||substr(body,MAX(1,position-30),138)||
      CASE WHEN length(body)>MAX(1,position-30)+137 THEN '…' ELSE '' END ELSE title END AS match_text FROM matched`)
    .bind(q, JSON.stringify([...new Set(ids)]), q).all();
  return new Map(rows.results.map(row => [row.video_no, { summary: JSON.parse(row.metadata_json), text: row.match_text }]));
}

async function runBatchStatements(db, statements) {
  if (!statements.length) return [];
  if (typeof db?.batch === 'function') {
    const out = await db.batch(statements);
    if (Array.isArray(out) && out.length === statements.length) return out;
  }
  return Promise.all(statements.map(stmt => stmt.all()));
}

async function fetchPaginatedByRowid(db, buildStmt, pageSize = 1000) {
  const rows = [];
  let lastRowid = 0;
  for (;;) {
    const res = await buildStmt(lastRowid, pageSize).all();
    const batch = Array.isArray(res?.results) ? res.results : [];
    if (!batch.length) break;
    rows.push(...batch);
    if (batch.length < pageSize) break;
    lastRowid = Number(batch[batch.length - 1]._rowid ?? 0);
    if (!Number.isFinite(lastRowid) || lastRowid <= 0) break;
  }
  return rows;
}

async function loadDiscoveryContext(db, { includeRecords = false, now = Date.now(), packCtx = resolveArchivePackContext(), discoveryCtxMemo = null } = {}) {
  const dbId = getDbCacheId(db);
  const memoKey = discoveryCtxMemo ? `${dbId}:${includeRecords ? 1 : 0}:${packCtx.packSig}:${now}` : '';
  if (discoveryCtxMemo && discoveryCtxMemo.has(memoKey)) return discoveryCtxMemo.get(memoKey);
  const dbIdentity = getDbIdentity(db);
  let cacheFingerprint = '';
  if (dbIdentity && dbCachedFingerprints.get(dbIdentity)) {
    try {
      const fpRow = await db.prepare(`SELECT
        COALESCE((SELECT COALESCE(published_version, 0) FROM schedule_state WHERE id=1), 0) AS s_v,
        COALESCE((SELECT COALESCE(version, 0) FROM dayline_archive_state WHERE id=1), 0) AS a_v,
        ${includeRecords ? '(SELECT COUNT(*) FROM broadcast_records WHERE ended_ms<=?)' : '-1'} AS r_e,
        (SELECT COUNT(*) FROM broadcast_records) AS r_n,
        (SELECT COALESCE(MAX(updated_at), '') FROM broadcast_records) AS r_u,
        (SELECT COUNT(*) FROM dayline_curations) AS c_n,
        (SELECT COALESCE(MAX(updated_at), '') FROM dayline_curations) AS c_u,
        (SELECT COUNT(*) FROM dayline_archive_videos) AS v_n,
        (SELECT COALESCE(MAX(rowid), 0) FROM dayline_archive_videos) AS v_r,
        (SELECT COUNT(*) FROM dayline_archive_relations) AS rel_n,
        (SELECT COUNT(*) FROM dayline_activities WHERE withdrawn=0) AS act_n,
        (SELECT COUNT(*) FROM dayline_activity_memberships m JOIN dayline_activities a ON a.activity_id=m.activity_id WHERE a.withdrawn=0) AS mem_n,
        ((SELECT COALESCE(MAX(rowid), 0) FROM dayline_video_observations) || ':' || (SELECT COALESCE(MAX(observed_at), '') FROM dayline_video_observations)) AS obs_n`)
        .bind(...(includeRecords ? [now] : [])).first();
      if (fpRow) {
        cacheFingerprint = formatCtxFingerprint({ ...fpRow, dbId, packSig: packCtx.packSig, includeRecords });
      }
    } catch {
      cacheFingerprint = '';
    }
    if (cacheFingerprint && discoveryContextCache.has(cacheFingerprint)) {
      const cached = discoveryContextCache.get(cacheFingerprint);
      discoveryContextCache.delete(cacheFingerprint);
      discoveryContextCache.set(cacheFingerprint, cached);
      if (discoveryCtxMemo) discoveryCtxMemo.set(memoKey, cached);
      return cached;
    }
  }

  let hasDiscovery0017 = true;
  let curationsRows = [];
  let activitiesRows = [];
  let membershipsRows = [];
  let intervals = [];
  let videosRows = [];
  let observedYoutubeIds = new Set();
  let relationsRows = [];
  let recordRows = [];
  let metaRow = null;

  try {
    const [
      curRes,
      actRes,
      memRes,
      ivRes,
      metaRes,
      vidFirstRes,
      relFirstRes,
      recFirstRes
    ] = await runBatchStatements(db, [
      db.prepare(`SELECT broadcast_key, is_key, curation_source, role_label, display_title, what_happened, why_watch,
        scenes_json, game_chapters_json, manager_locked, updated_at FROM dayline_curations WHERE withdrawn=0`),
      db.prepare(`SELECT activity_id, title, activity_type, aliases_json FROM dayline_activities WHERE withdrawn=0 ORDER BY activity_id`),
      db.prepare(`SELECT m.activity_id, m.broadcast_key, m.local_date, m.participation_role, m.is_actual_participation,
        a.title AS activity_title, a.activity_type
        FROM dayline_activity_memberships m JOIN dayline_activities a ON a.activity_id=m.activity_id WHERE a.withdrawn=0`),
      db.prepare(`SELECT interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id,
        edit_start_sec, edit_end_sec, source_start_sec, source_end_sec, attribution_tier, assembly_revision
        FROM dayline_vodmatch_intervals WHERE status='verified' AND attribution_tier<>'held_media_mismatch'`),
      db.prepare(`SELECT
        COALESCE((SELECT COALESCE(published_version, 0) FROM schedule_state WHERE id=1), 0) AS s_v,
        COALESCE((SELECT COALESCE(version, 0) FROM dayline_archive_state WHERE id=1), 0) AS a_v,
        (SELECT COUNT(*) FROM broadcast_records) AS r_n,
        (SELECT COALESCE(MAX(updated_at), '') FROM broadcast_records) AS r_u,
        (SELECT COUNT(*) FROM dayline_curations) AS c_n,
        (SELECT COALESCE(MAX(updated_at), '') FROM dayline_curations) AS c_u,
        ((SELECT COALESCE(MAX(rowid), 0) FROM dayline_video_observations) || ':' || (SELECT COALESCE(MAX(observed_at), '') FROM dayline_video_observations)) AS obs_n`),
      db.prepare(`SELECT rowid AS _rowid, platform, video_id, title, published_on, metadata_json, search_text, search_fields_json,
        video_kind, playback_status, match_status FROM dayline_archive_videos ORDER BY rowid ASC LIMIT 1000`),
      db.prepare(`SELECT rowid AS _rowid, platform, video_id, local_date, relation, source_url, evidence
        FROM dayline_archive_relations ORDER BY rowid ASC LIMIT 2000`),
      ...(includeRecords
        ? [db.prepare(`SELECT rowid AS _rowid, source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
            title, category, visual_json AS visualJson, details_json AS detailsJson
            FROM broadcast_records WHERE ended_ms<=? AND ${RECORD_NOT_WITHDRAWN_JSON_SQL} AND ${RECORD_NOT_WITHDRAWN_CURATION_SQL} ORDER BY rowid ASC LIMIT 1000`).bind(now)]
        : [])
    ]);

    curationsRows = curRes.results || [];
    activitiesRows = actRes.results || [];
    membershipsRows = memRes.results || [];
    intervals = ivRes.results || [];
    metaRow = metaRes.results?.[0] || {};

    videosRows = vidFirstRes.results || [];
    if (videosRows.length === 1000) {
      let lastRowid = Number(videosRows[videosRows.length - 1]._rowid || 0);
      while (lastRowid > 0) {
        const nextPage = await db.prepare(`SELECT rowid AS _rowid, platform, video_id, title, published_on, metadata_json, search_text, search_fields_json,
          video_kind, playback_status, match_status FROM dayline_archive_videos WHERE rowid > ? ORDER BY rowid ASC LIMIT 1000`).bind(lastRowid).all();
        const batch = nextPage.results || [];
        if (!batch.length) break;
        videosRows.push(...batch);
        if (batch.length < 1000) break;
        lastRowid = Number(batch[batch.length - 1]._rowid || 0);
      }
    }

    const unverifiedYtIds = [];
    for (const v of videosRows) {
      if (v.platform !== 'youtube' || v.playback_status === 'withdrawn') continue;
      const meta = safeJsonParse(v.metadata_json, {});
      if (meta.withdrawn === true || meta.withdrawn === 1) continue;
      const rawPlay = meta.playbackStatus || v.playback_status || 'unverified';
      if (rawPlay === 'unverified' && meta.thumbnailUrl) unverifiedYtIds.push(v.video_id);
    }
    if (unverifiedYtIds.length) {
      const obsRes = await db.prepare(
        `SELECT j.value AS video_id FROM json_each(?) j
         WHERE EXISTS (SELECT 1 FROM dayline_video_observations o WHERE o.platform='youtube' AND o.video_id=j.value AND o.view_count IS NOT NULL)`
      ).bind(JSON.stringify(unverifiedYtIds)).all();
      observedYoutubeIds = new Set((obsRes.results || []).map(r => r.video_id));
    }

    relationsRows = relFirstRes.results || [];
    if (relationsRows.length === 2000) {
      let lastRowid = Number(relationsRows[relationsRows.length - 1]._rowid || 0);
      while (lastRowid > 0) {
        const nextPage = await db.prepare(`SELECT rowid AS _rowid, platform, video_id, local_date, relation, source_url, evidence
          FROM dayline_archive_relations WHERE rowid > ? ORDER BY rowid ASC LIMIT 2000`).bind(lastRowid).all();
        const batch = nextPage.results || [];
        if (!batch.length) break;
        relationsRows.push(...batch);
        if (batch.length < 2000) break;
        lastRowid = Number(batch[batch.length - 1]._rowid || 0);
      }
    }
    relationsRows.sort((a, b) => String(a.local_date || '').localeCompare(String(b.local_date || '')) || String(a.relation || '').localeCompare(String(b.relation || '')));

    if (includeRecords) {
      recordRows = recFirstRes?.results || [];
      if (recordRows.length === 1000) {
        let lastRowid = Number(recordRows[recordRows.length - 1]._rowid || 0);
        while (lastRowid > 0) {
          const nextPage = await db.prepare(`SELECT rowid AS _rowid, source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
            title, category, visual_json AS visualJson, details_json AS detailsJson
            FROM broadcast_records WHERE ended_ms<=? AND ${RECORD_NOT_WITHDRAWN_JSON_SQL} AND ${RECORD_NOT_WITHDRAWN_CURATION_SQL} AND rowid > ? ORDER BY rowid ASC LIMIT 1000`).bind(now, lastRowid).all();
          const batch = nextPage.results || [];
          if (!batch.length) break;
          recordRows.push(...batch);
          if (batch.length < 1000) break;
          lastRowid = Number(batch[batch.length - 1]._rowid || 0);
        }
      }
      recordRows.sort((a, b) => String(a.startAt || '').localeCompare(String(b.startAt || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    }
  } catch (error) {
    if (!/no such table|no such column/i.test(String(error?.message || ''))) throw error;
    hasDiscovery0017 = false;
    const [metaRes, vidRes, relRes, recRes] = await runBatchStatements(db, [
      db.prepare(`SELECT
        COALESCE((SELECT COALESCE(published_version, 0) FROM schedule_state WHERE id=1), 0) AS s_v,
        COALESCE((SELECT COALESCE(version, 0) FROM dayline_archive_state WHERE id=1), 0) AS a_v,
        (SELECT COUNT(*) FROM broadcast_records) AS r_n,
        (SELECT COALESCE(MAX(updated_at), '') FROM broadcast_records) AS r_u`),
      db.prepare(`SELECT rowid AS _rowid, platform, video_id, title, published_on, metadata_json,
        COALESCE(json_extract(metadata_json, '$.searchText'), '') AS search_text,
        '["videoId","title"]' AS search_fields_json,
        COALESCE(json_extract(metadata_json, '$.videoKind'), 'unknown') AS video_kind,
        COALESCE(json_extract(metadata_json, '$.playbackStatus'), 'unverified') AS playback_status,
        COALESCE(json_extract(metadata_json, '$.matchStatus'), 'unmatched') AS match_status
        FROM dayline_archive_videos ORDER BY rowid ASC LIMIT 1000`),
      db.prepare(`SELECT rowid AS _rowid, platform, video_id, local_date, relation, source_url, evidence
        FROM dayline_archive_relations ORDER BY rowid ASC LIMIT 2000`),
      ...(includeRecords
        ? [db.prepare(`SELECT rowid AS _rowid, source, record_id AS id, local_date AS date, start_at AS startAt, end_at AS endAt,
            title, category, visual_json AS visualJson, details_json AS detailsJson
            FROM broadcast_records WHERE ended_ms<=? AND ${RECORD_NOT_WITHDRAWN_JSON_SQL} ORDER BY start_at, record_id`).bind(now)]
        : [])
    ]);
    metaRow = { ...(metaRes.results?.[0] || {}), c_n: 0, c_u: '' };
    videosRows = vidRes.results || [];
    if (videosRows.length === 1000) {
      const more = await fetchPaginatedByRowid(db, (rid, lim) => db.prepare(`SELECT rowid AS _rowid, platform, video_id, title, published_on, metadata_json,
        COALESCE(json_extract(metadata_json, '$.searchText'), '') AS search_text,
        '["videoId","title"]' AS search_fields_json,
        COALESCE(json_extract(metadata_json, '$.videoKind'), 'unknown') AS video_kind,
        COALESCE(json_extract(metadata_json, '$.playbackStatus'), 'unverified') AS playback_status,
        COALESCE(json_extract(metadata_json, '$.matchStatus'), 'unmatched') AS match_status
        FROM dayline_archive_videos WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`).bind(rid, lim), 1000);
      const seenVid = new Set(videosRows.map(v => `${v.platform}:${v.video_id}`));
      for (const r of more) if (!seenVid.has(`${r.platform}:${r.video_id}`)) videosRows.push(r);
    }
    relationsRows = (relRes.results || []).slice().sort((a, b) => String(a.local_date || '').localeCompare(String(b.local_date || '')) || String(a.relation || '').localeCompare(String(b.relation || '')));
    recordRows = includeRecords ? (recRes?.results || []) : [];
  }

  const corpusRevision = `s${metaRow?.s_v ?? 0}-a${metaRow?.a_v ?? 0}-r${metaRow?.r_n ?? 0}:${metaRow?.r_u ?? ''}-c${metaRow?.c_n ?? 0}:${metaRow?.c_u ?? ''}`;

  const curationsByKey = new Map();
  for (const c of curationsRows) {
    curationsByKey.set(c.broadcast_key, {
      broadcastKey: c.broadcast_key,
      isKey: c.is_key === 1,
      curationSource: c.curation_source,
      roleLabel: c.role_label || '',
      displayTitle: c.display_title || '',
      whatHappened: c.what_happened || '',
      whyWatch: c.why_watch || '',
      scenes: safeJsonParse(c.scenes_json, []),
      gameChapters: safeJsonParse(c.game_chapters_json, []),
      managerLocked: c.manager_locked === 1,
      updatedAt: c.updated_at || ''
    });
  }

  const activityMemberKeys = new Map();
  const membershipsByKey = new Map();
  for (const m of membershipsRows) {
    if (!activityMemberKeys.has(m.activity_id)) activityMemberKeys.set(m.activity_id, new Set());
    activityMemberKeys.get(m.activity_id).add(m.broadcast_key);
    if (!membershipsByKey.has(m.broadcast_key)) membershipsByKey.set(m.broadcast_key, []);
    membershipsByKey.get(m.broadcast_key).push({
      activityId: m.activity_id,
      title: m.activity_title,
      activityType: m.activity_type,
      localDate: m.local_date,
      participationRole: m.participation_role,
      isActualParticipation: m.is_actual_participation === 1
    });
  }

  const activities = activitiesRows.map(a => ({
    id: a.activity_id,
    title: a.title,
    kind: a.activity_type || 'event',
    activityType: a.activity_type,
    aliases: safeJsonParse(a.aliases_json, []),
    count: activityMemberKeys.get(a.activity_id)?.size || 0
  }));

  const rejectedFalseEditRelations = packCtx.rejectedFalseEditRelations || {};
  const inferredEpisodeVodTargets = packCtx.inferredEpisodeVodTargets || {};
  const relationsByVideo = new Map();
  for (const r of relationsRows) {
    if (
      r.platform === 'youtube' &&
      r.relation === 'broadcast_edit' &&
      (rejectedFalseEditRelations[r.video_id] || []).includes(r.local_date || r.date)
    ) {
      continue;
    }
    const key = r.platform + ':' + r.video_id;
    if (!relationsByVideo.has(key)) relationsByVideo.set(key, []);
    relationsByVideo.get(key).push(r);
  }

  const videosByKey = new Map();
  const publicVideosByKey = new Map();
  const videosByStartMs = new Map();
  const videosByUrl = new Map();
  const youtubeByRelationDate = new Map();
  const withdrawnKeys = new Set();
  const withdrawnUrls = new Set();
  for (const v of videosRows) {
    const key = v.platform + ':' + v.video_id;
    const rels = relationsByVideo.get(key) || [];
    const base = storedVideo(v, rels);
    const defaultUrl = v.platform === 'youtube' ? 'https://www.youtube.com/watch?v=' + v.video_id : 'https://chzzk.naver.com/video/' + v.video_id;
    if (v.playback_status === 'withdrawn' || base.playbackStatus === 'withdrawn' || base.withdrawn === true || base.withdrawn === 1) {
      withdrawnKeys.add(key);
      withdrawnUrls.add(defaultUrl);
      if (base.url) withdrawnUrls.add(base.url);
      continue;
    }
    const searchFields = base.searchFields || safeJsonParse(v.search_fields_json, ['videoId', 'title']);
    const searchText = v.search_text || base.searchText || '';
    const rawPlayback = base.playbackStatus || v.playback_status || 'unverified';
    const effectivePlayback = (
      rawPlayback === 'unverified' &&
      v.platform === 'youtube' &&
      Boolean(base.thumbnailUrl) &&
      observedYoutubeIds.has(v.video_id)
    ) ? 'playable' : rawPlayback;
    const pub = publicVideo(base);
    if (base.searchFields !== undefined || v.search_fields_json !== '["videoId","title"]') pub.searchFields = searchFields;
    if (base.videoKind !== undefined || v.video_kind !== 'unknown') pub.videoKind = base.videoKind || v.video_kind;
    if (base.playbackStatus !== undefined || effectivePlayback !== 'unverified') pub.playbackStatus = effectivePlayback;
    if (base.matchStatus !== undefined || v.match_status !== 'unmatched') pub.matchStatus = base.matchStatus || v.match_status;
    publicVideosByKey.set(key, pub);
    const enriched = {
      key,
      ...pub,
      videoKind: base.videoKind || v.video_kind || 'unknown',
      playbackStatus: effectivePlayback,
      matchStatus: base.matchStatus || v.match_status || 'unmatched',
      searchFields,
      searchText
    };
    videosByKey.set(key, enriched);
    videosByUrl.set(enriched.url, enriched);
    if (v.platform === 'youtube' && enriched.matchStatus !== 'held' && !isDisqualifiedYoutubeFullReplay(enriched, packCtx)) {
      for (const rel of enriched.relations || []) {
        if (rel.relation !== 'broadcast_replay' && rel.relation !== 'broadcast_edit') continue;
        if (!youtubeByRelationDate.has(rel.local_date || rel.date)) youtubeByRelationDate.set(rel.local_date || rel.date, []);
        youtubeByRelationDate.get(rel.local_date || rel.date).push(enriched);
      }
    }
    const startMs = enriched.broadcastStartAt ? Date.parse(enriched.broadcastStartAt) : NaN;
    if (Number.isFinite(startMs)) {
      if (!videosByStartMs.has(startMs)) videosByStartMs.set(startMs, []);
      videosByStartMs.get(startMs).push(enriched);
    }
  }

  const recordRowsByDate = new Map();
  for (const r of recordRows) {
    if (!recordRowsByDate.has(r.date)) recordRowsByDate.set(r.date, []);
    recordRowsByDate.get(r.date).push(r);
  }
  const projectedAll = recordRows.length
    ? coalesceRestartSplitRecords(projectBroadcastRecords(recordRows.map(({ visualJson, detailsJson, ...record }) =>
        ({ ...record, ...JSON.parse(detailsJson), visual: JSON.parse(visualJson) }))))
    : [];
  const recordDateByChzzkVod = new Map();
  for (const r of projectedAll) {
    for (const l of r.links || []) {
      const vid = l && l.relation !== 'upload' ? chzzkVodIdFromUrl(l.url) : null;
      if (vid && !recordDateByChzzkVod.has(vid)) recordDateByChzzkVod.set(vid, r.date);
    }
    if (r.broadcastId?.startsWith('chzzk:') && !recordDateByChzzkVod.has(r.broadcastId.slice(6))) {
      recordDateByChzzkVod.set(r.broadcastId.slice(6), r.date);
    }
  }
  for (const enriched of videosByKey.values()) {
    if (enriched.platform !== 'youtube' || enriched.matchStatus === 'held' || enriched.videoKind !== 'youtube_edit') continue;
    if ((enriched.relations || []).some(r => r.relation === 'broadcast_edit')) continue;
    const targets = inferredEpisodeVodTargets[enriched.videoId];
    if (!Array.isArray(targets) || !targets.length) continue;
    const seenD = new Set();
    const matchedDates = [];
    for (const vodNo of targets) {
      const dt = recordDateByChzzkVod.get(vodNo);
      if (dt && !seenD.has(dt)) { seenD.add(dt); matchedDates.push(dt); }
    }
    if (matchedDates.length) {
      enriched._inferredTargets = targets;
      for (const dt of matchedDates) {
        if (!youtubeByRelationDate.has(dt)) youtubeByRelationDate.set(dt, []);
        youtubeByRelationDate.get(dt).push(enriched);
      }
    }
  }
  const claimedChzzkKeys = new Set();
  for (const record of projectedAll) {
    for (const sMs of record.mergedStartMsList || [Date.parse(record.startAt)]) {
      for (const v of videosByStartMs.get(sMs) || []) {
        if (v.platform === 'chzzk') claimedChzzkKeys.add(v.key);
      }
    }
    for (const link of record.links || []) {
      if (!link || link.relation === 'upload') continue;
      const v = videosByUrl.get(link.url);
      if (v && v.platform === 'chzzk') claimedChzzkKeys.add(v.key);
    }
  }
  const minuteAlignedVodByRecord = new Map();
  const projectedStartMsList = projectedAll.map(r => Date.parse(r.startAt)).filter(Number.isFinite);
  for (const record of projectedAll) {
    if (record.source !== 'manual' || record.broadcastId) continue;
    if (!/:00(?:\.000)?(?:Z|[+-]\d{2}:\d{2})$/.test(String(record.startAt || ''))) continue;
    const hasExplicitChzzk = (record.links || []).some(l => l && l.relation !== 'upload' && chzzkVodIdFromUrl(l.url));
    if (hasExplicitChzzk) continue;
    const sMs = Date.parse(record.startAt);
    if (!Number.isFinite(sMs)) continue;
    if ((videosByStartMs.get(sMs) || []).some(v => v.platform === 'chzzk')) continue;
    const candidates = [];
    for (const v of videosByKey.values()) {
      if (v.platform !== 'chzzk' || claimedChzzkKeys.has(v.key)) continue;
      if (!(v.broadcastDates || []).includes(record.date)) continue;
      const vStartMs = v.broadcastStartAt ? Date.parse(v.broadcastStartAt) : NaN;
      if (!Number.isFinite(vStartMs) || Math.abs(vStartMs - sMs) > 60_000) continue;
      const nearOtherRecord = projectedStartMsList.some(otherMs => otherMs !== sMs && Math.abs(otherMs - vStartMs) <= 300_000);
      if (!nearOtherRecord) candidates.push(v);
    }
    if (candidates.length === 1) {
      minuteAlignedVodByRecord.set(`record:${record.source}:${record.id}`, candidates[0]);
      claimedChzzkKeys.add(candidates[0].key);
    }
  }
  const activeIntervals = intervals.filter(i =>
    i.attribution_tier !== 'held_media_mismatch' &&
    !withdrawnKeys.has('youtube:' + i.edit_video_id) &&
    !withdrawnKeys.has(i.source_platform + ':' + i.source_video_id)
  );
  const intervalsByEditVideoId = new Map();
  for (const i of activeIntervals) {
    if (!intervalsByEditVideoId.has(i.edit_video_id)) intervalsByEditVideoId.set(i.edit_video_id, []);
    intervalsByEditVideoId.get(i.edit_video_id).push(i);
  }

  const resultCtx = { hasDiscovery0017, packCtx, curationsByKey, activities, membershipsByKey, intervals: activeIntervals, intervalsByEditVideoId, videosByKey, publicVideosByKey, videosByStartMs, videosByUrl, minuteAlignedVodByRecord, projectedAll, youtubeByRelationDate, recordRowsByDate, withdrawnKeys, withdrawnUrls, recordRows, corpusRevision };
  if (hasDiscovery0017 && dbIdentity) {
    const storeFingerprint = cacheFingerprint || formatCtxFingerprint({
      dbId,
      s_v: metaRow?.s_v ?? 0,
      a_v: metaRow?.a_v ?? 0,
      r_n: metaRow?.r_n ?? 0,
      r_e: includeRecords ? recordRows.length : -1,
      r_u: metaRow?.r_u ?? '',
      c_n: metaRow?.c_n ?? 0,
      c_u: metaRow?.c_u ?? '',
      v_n: videosRows.length,
      v_r: videosRows.length ? Number(videosRows[videosRows.length - 1]._rowid || 0) : 0,
      rel_n: relationsRows.length,
      act_n: activitiesRows.length,
      mem_n: membershipsRows.length,
      obs_n: metaRow?.obs_n ?? '',
      packSig: packCtx.packSig,
      includeRecords,
    });
    if (discoveryContextCache.size >= MAX_CTX_CACHE) {
      discoveryContextCache.delete(discoveryContextCache.keys().next().value);
    }
    discoveryContextCache.set(storeFingerprint, resultCtx);
    dbCachedFingerprints.set(dbIdentity, true);
  }
  if (discoveryCtxMemo) discoveryCtxMemo.set(memoKey, resultCtx);
  return resultCtx;
}

export function isShortYoutubeVideo(video) {
  return Boolean(
    video &&
    (video.platform === 'youtube' || video.videoKind === 'youtube_short' || video.isShort || video.url) &&
    (video.videoKind === 'youtube_short' || video.isShort || /\/shorts\//i.test(String(video.url || '')))
  );
}

const MEMBERS_ONLY_REPLAY_TITLE_RE = /\[\s*멤버십(?:\s*전용)?\s*\]|\(\s*멤버십\s*전용\s*\)|\bmembers[\s-]*only\b/i;

function isFullReplayVideo(video) {
  if (!video) return false;
  if (video.videoKind === 'youtube_full_replay') return true;
  const rels = Array.isArray(video.relations) ? video.relations : [];
  return rels.some(r => r.relation === 'broadcast_replay') && !rels.some(r => r.relation === 'broadcast_edit');
}

function isDisqualifiedYoutubeFullReplay(video, packCtx) {
  if (!video || video.platform !== 'youtube' || !isFullReplayVideo(video)) return false;
  if (video.playbackStatus === 'members_only' || video.membershipOnly === true) return true;
  if (MEMBERS_ONLY_REPLAY_TITLE_RE.test(video.title || '')) return true;
  const vodChId = String(packCtx?.pack?.streamer?.youtubeVodChannelId || '').trim();
  const mainChId = String(packCtx?.pack?.streamer?.youtubeChannelId || '').trim();
  if (vodChId && vodChId !== mainChId && video.channelId && String(video.channelId).trim() !== vodChId) return true;
  return false;
}

function isCombinedMultiDayReplay(video) {
  if (!isFullReplayVideo(video)) return false;
  const replayCount = (video.relations || []).filter(r => r.relation === 'broadcast_replay').length;
  return replayCount > 1 || /20\d{2}[./-]\d{1,2}[./-]\d{1,2}\s*[+,&~]\s*\d{1,2}\b/.test(String(video.title || ''));
}

function buildInlineTimeline({ changes, curation, vodmatchIntervals, chzzkVodIds, videosByKey, withdrawnKeys, withdrawnUrls, category, q, recordStartAt, recordCategory, packCtx = resolveArchivePackContext() }) {
  const eng = packCtx.engine;
  const chips = [];
  const defaultVodId = chzzkVodIds[0] || '';

  for (const chapter of curation?.gameChapters || []) {
    const vodId = chapter.originalVodId || defaultVodId;
    if (!vodId || !Number.isFinite(chapter.startSeconds) || chapter.startSeconds < 0) continue;
    if (withdrawnKeys?.has('chzzk:' + vodId)) continue;
    if (chapter.clock && chapter.clock !== 'vod') continue;
    chips.push({
      kind: 'game_chapter',
      verifiedSeek: true,
      label: chapter.title || eng.categoryDisplayLabel(chapter.category || '') || '게임 구간',
      category: chapter.category || '',
      startSeconds: chapter.startSeconds,
      ...(Number.isFinite(chapter.endSeconds) ? { endSeconds: chapter.endSeconds } : {}),
      seekUrl: `https://chzzk.naver.com/video/${vodId}?currentTime=${Math.floor(chapter.startSeconds)}`
    });
  }

  for (const scene of curation?.scenes || []) {
    if (scene.approvalStatus !== 'approved' || scene.matchStatus === 'held' || scene.matchStatus === 'withdrawn') continue;
    if (!Number.isFinite(scene.offsetSeconds) || scene.offsetSeconds < 0) continue;
    const vodId = scene.originalVodId || defaultVodId;
    if (!vodId || withdrawnKeys?.has('chzzk:' + vodId)) continue;
    if (scene.editVideoId && withdrawnKeys?.has('youtube:' + scene.editVideoId)) continue;
    if (scene.url && withdrawnUrls?.has(scene.url)) continue;
    const seekUrl = isAllowedPublicUrl(scene.url)
      ? scene.url
      : (vodId ? `https://chzzk.naver.com/video/${vodId}?currentTime=${seekSecondInInterval(scene.offsetSeconds)}` : '');
    if (!seekUrl || withdrawnUrls?.has(seekUrl)) continue;
    chips.push({
      kind: 'scene',
      verifiedSeek: true,
      label: scene.shortTitle || scene.title || '장면',
      category: scene.category || '',
      startSeconds: scene.offsetSeconds,
      seekUrl
    });
  }

  const streamerTagPattern = packCtx.streamerTagPattern;
  for (const interval of vodmatchIntervals) {
    const editVideo = videosByKey.get('youtube:' + interval.edit_video_id);
    const cleanTitle = (editVideo?.title || '').replace(streamerTagPattern, '').trim();
    const sourceSeekSec = seekSecondInInterval(interval.source_start_sec, interval.source_end_sec);
    const editSeekSec = seekSecondInInterval(interval.edit_start_sec, interval.edit_end_sec);
    const seekUrl = interval.source_platform === 'chzzk'
      ? `https://chzzk.naver.com/video/${interval.source_video_id}?currentTime=${sourceSeekSec}`
      : `https://www.youtube.com/watch?v=${interval.edit_video_id}&t=${sourceSeekSec}s`;
    chips.push({
      kind: 'vodmatch_interval',
      verifiedSeek: true,
      label: cleanTitle || 'YouTube 편집본 구간',
      startSeconds: interval.source_start_sec,
      endSeconds: interval.source_end_sec,
      sourceSeekSec,
      editStartSec: interval.edit_start_sec,
      editEndSec: interval.edit_end_sec,
      editSeekSec,
      editVideoId: interval.edit_video_id,
      seekUrl,
      editSeekUrl: `https://www.youtube.com/watch?v=${interval.edit_video_id}&t=${editSeekSec}s`
    });
  }

  const validChanges = (changes || [])
    .filter(change => change?.at && Number.isFinite(Date.parse(change.at)))
    .slice()
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const startMs = Date.parse(recordStartAt || '');
  const hasOpeningSnapshot = validChanges.length > 0 && Number.isFinite(startMs) &&
    Math.abs(Date.parse(validChanges[0].at) - startMs) <= 180_000;
  let prevCat = hasOpeningSnapshot
    ? eng.canonicalCategory(validChanges[0].category || recordCategory || '')
    : eng.canonicalCategory(recordCategory || '');
  for (let i = hasOpeningSnapshot ? 1 : 0; i < validChanges.length; i++) {
    const change = validChanges[i];
    const nextCat = eng.canonicalCategory(change.category || '');
    if (!nextCat || nextCat === prevCat) continue;
    prevCat = nextCat;
    chips.push({
      kind: 'content_transition',
      verifiedSeek: false,
      label: eng.categoryDisplayLabel(nextCat),
      category: nextCat,
      at: change.at
    });
  }

  const qLower = (q || '').toLowerCase();
  const scored = chips.map((chip, index) => {
    const matchCategory = Boolean(category) && eng.matchesCategoryFilter(category, [chip.category, chip.label]);
    const matchQuery = Boolean(qLower) && [chip.label, chip.category].filter(Boolean).join(' ').toLowerCase().includes(qLower);
    const matchesFilter = matchCategory || matchQuery;
    const tier = chip.verifiedSeek ? (matchesFilter ? 0 : 1) : (matchesFilter ? 2 : 3);
    return { chip, tier, index };
  });

  scored.sort((a, b) => a.tier - b.tier || a.index - b.index);
  return scored.slice(0, 4).map(entry => entry.chip);
}

function enrichRecordContext(record, ctx, { category, activity, videoKind, keyOnly, hasScenes, playableOnly, q }) {
  const recordKey = 'record:' + record.source + ':' + record.id;
  const activeLinks = filterActiveLinks(record.links || [], ctx);
  const linkedVideosMap = new Map();
  const startMs = Date.parse(record.startAt);
  for (const ms of record.mergedStartMsList || [startMs]) {
    for (const video of ctx.videosByStartMs.get(ms) || []) {
      linkedVideosMap.set(video.key, video);
    }
  }
  const minuteVod = ctx.minuteAlignedVodByRecord?.get(recordKey) || null;
  if (minuteVod && !linkedVideosMap.has(minuteVod.key)) {
    linkedVideosMap.set(minuteVod.key, minuteVod);
  }
  for (const link of activeLinks) {
    if (link.relation === 'upload') continue;
    const video = ctx.videosByUrl.get(link.url);
    if (video) linkedVideosMap.set(video.key, video);
  }
  const linkedVideos = [...linkedVideosMap.values()];
  const chzzkVodIds = [
    ...new Set([
      ...activeLinks.map(l => chzzkVodIdFromUrl(l.url)).filter(id => id && !ctx.withdrawnKeys?.has('chzzk:' + id)),
      ...linkedVideos.filter(v => v.platform === 'chzzk').map(v => v.videoId)
    ])
  ];
  const linkedYoutubeIds = linkedVideos.filter(v => v.platform === 'youtube').map(v => v.videoId);
  const candidateKeys = [...new Set([recordKey, record.broadcastId, ...(Array.isArray(record.mergedRecordKeys) ? record.mergedRecordKeys : []), ...chzzkVodIds.map(id => 'chzzk:' + id)].filter(Boolean))];

  const matchingCurations = candidateKeys.map(key => ctx.curationsByKey.get(key)).filter(Boolean);
  matchingCurations.sort((a, b) =>
    ((b.managerLocked ? 1 : 0) - (a.managerLocked ? 1 : 0)) ||
    ((/^chzzk:[1-9]\d*$/.test(b.broadcastKey) ? 1 : 0) - (/^chzzk:[1-9]\d*$/.test(a.broadcastKey) ? 1 : 0)) ||
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );
  const curation = matchingCurations[0] || null;

  const activitySeen = new Set();
  const activities = [];
  for (const key of candidateKeys) {
    for (const row of ctx.membershipsByKey.get(key) || []) {
      const uniq = row.activityId + ':' + row.localDate + ':' + row.participationRole;
      if (activitySeen.has(uniq)) continue;
      activitySeen.add(uniq);
      activities.push(row);
    }
  }

  const matchedIntervals = ctx.intervals.filter(interval =>
    interval.attribution_tier !== 'held_media_mismatch' &&
    !ctx.withdrawnKeys?.has('youtube:' + interval.edit_video_id) &&
    !ctx.withdrawnKeys?.has(interval.source_platform + ':' + interval.source_video_id) &&
    (
      (interval.broadcast_id && candidateKeys.includes(interval.broadcast_id)) ||
      (interval.source_platform === 'chzzk' && chzzkVodIds.includes(interval.source_video_id)) ||
      (interval.source_platform === 'youtube' && linkedYoutubeIds.includes(interval.source_video_id))
    )
  );
  const replayIntervalsByVideo = new Map();
  const vodmatchIntervals = [];
  for (const interval of matchedIntervals) {
    const video = ctx.videosByKey.get('youtube:' + interval.edit_video_id);
    if (video && (video.matchStatus === 'held' || isShortYoutubeVideo(video))) continue;
    if (isFullReplayVideo(video)) {
      if (!replayIntervalsByVideo.has(interval.edit_video_id)) replayIntervalsByVideo.set(interval.edit_video_id, []);
      replayIntervalsByVideo.get(interval.edit_video_id).push(interval);
    } else {
      vodmatchIntervals.push(interval);
    }
  }

  // Relation-linked YouTube full replays & edits for this date (without distorting SQL video_links)
  const dateYoutubeCandidates = new Map();
  const scopeByYtId = new Map();
  for (const video of linkedVideos) {
    if (video.platform === 'youtube' && video.matchStatus !== 'held' && video.playbackStatus !== 'withdrawn') {
      dateYoutubeCandidates.set(video.videoId, video);
      scopeByYtId.set(video.videoId, 'exact_start');
    }
  }
  const sameDayRows = ctx.recordRowsByDate?.get(record.date) || [];
  const isOffStreamReplayTitle = (t) => /\(\s*비방(?:송|용)?\s*\)|\[\s*비방(?:송|용)?\s*\]/.test(String(t || ''));
  for (const video of ctx.youtubeByRelationDate?.get(record.date) || []) {
    if (dateYoutubeCandidates.has(video.videoId)) continue;
    if (isFullReplayVideo(video) && isOffStreamReplayTitle(video.title) && record.source !== 'youtube_replay') continue;
    if (Array.isArray(video._inferredTargets) && video._inferredTargets.length) {
      if (!video._inferredTargets.some(vodNo => chzzkVodIds.includes(vodNo))) continue;
      dateYoutubeCandidates.set(video.videoId, video);
      scopeByYtId.set(video.videoId, video._inferredTargets.length > 1 ? 'inferred_episode_multi' : 'inferred_episode');
      continue;
    }
    const dayRels = (video.relations || []).filter(r => (r.local_date || r.date) === record.date && r.relation !== 'upload');
    const targetMatch = dayRels.map(r => /target:(chzzk:[1-9]\d*|record:[^\s]+)/.exec(String(r.evidence || ''))?.[1]).find(Boolean) || null;
    if (targetMatch) {
      const matchesHere = targetMatch === recordKey ||
        targetMatch === record.broadcastId ||
        (targetMatch.startsWith('chzzk:') && chzzkVodIds.includes(targetMatch.slice(6)));
      if (!matchesHere) continue;
      dateYoutubeCandidates.set(video.videoId, video);
      scopeByYtId.set(video.videoId, 'verified_source_vod');
      continue;
    }
    const ivsForVideo = ctx.intervalsByEditVideoId?.get(video.videoId) || [];
    if (ivsForVideo.length > 0) {
      const pointsHere = ivsForVideo.some(i =>
        (i.broadcast_id && candidateKeys.includes(i.broadcast_id)) ||
        (i.source_platform === 'chzzk' && chzzkVodIds.includes(i.source_video_id))
      );
      if (!pointsHere) continue;
    }
    if (sameDayRows.length <= 1) {
      dateYoutubeCandidates.set(video.videoId, video);
      scopeByYtId.set(video.videoId, isCombinedMultiDayReplay(video) ? 'combined_day_broadcast' : 'single_day_broadcast');
      continue;
    }
    if (isFullReplayVideo(video) && Number.isFinite(video.durationSeconds)) {
      const durations = sameDayRows.map(r => ({
        r,
        dur: (Date.parse(r.endAt) - Date.parse(r.startAt)) / 1000
      })).filter(x => Number.isFinite(x.dur) && x.dur > 0);
      const thisDur = (Date.parse(record.endAt) - Date.parse(record.startAt)) / 1000;
      const threshold = Number.isFinite(thisDur) ? Math.max(900, thisDur * 0.08) : 0;
      const thisMatch = Number.isFinite(thisDur) && Math.abs(video.durationSeconds - thisDur) <= threshold;
      const othersFar = durations.every(x =>
        (x.r.source === record.source && x.r.id === record.id) || Math.abs(video.durationSeconds - x.dur) > 1800
      );
      if (thisMatch && othersFar) {
        dateYoutubeCandidates.set(video.videoId, video);
        scopeByYtId.set(video.videoId, 'duration_aligned_day_broadcast');
        continue;
      }
    }
    dateYoutubeCandidates.set(video.videoId, video);
    scopeByYtId.set(video.videoId, 'same_day_shared');
  }
  for (const editVideoId of replayIntervalsByVideo.keys()) {
    const video = ctx.videosByKey.get('youtube:' + editVideoId);
    if (video && video.matchStatus !== 'held' && !dateYoutubeCandidates.has(editVideoId)) {
      dateYoutubeCandidates.set(editVideoId, video);
      scopeByYtId.set(editVideoId, 'vodmatch_replay');
    }
  }

  const broadcastReplays = [...dateYoutubeCandidates.values()]
    .filter(video => isFullReplayVideo(video) && !isDisqualifiedYoutubeFullReplay(video, ctx.packCtx))
    .map(video => {
      const hasInterval = replayIntervalsByVideo.has(video.videoId);
      const exactClockVerified = hasInterval || Boolean(video.broadcastStartAt);
      return {
        platform: 'youtube',
        videoId: video.videoId,
        ...(video.channelId ? { channelId: video.channelId } : {}),
        ...(video.membershipOnly ? { membershipOnly: true } : {}),
        url: video.url,
        title: video.title,
        thumbnailUrl: video.thumbnailUrl,
        durationSeconds: video.durationSeconds,
        publishedOn: video.publishedOn,
        videoKind: video.videoKind || 'youtube_full_replay',
        playbackStatus: video.playbackStatus || 'unverified',
        exactClockVerified,
        relationScope: scopeByYtId.get(video.videoId) || 'date_only',
        matchStatus: exactClockVerified ? 'verified_broadcast' : (video.matchStatus || 'date_only')
      };
    });

  const editsMap = new Map();
  for (const video of dateYoutubeCandidates.values()) {
    const isShort = isShortYoutubeVideo(video);
    const isEdit = !isFullReplayVideo(video) && !isShort && (video.videoKind === 'youtube_edit' || video.relations.some(r => r.date === record.date && r.relation === 'broadcast_edit'));
    if (isEdit) {
      editsMap.set(video.videoId, {
        platform: 'youtube',
        videoId: video.videoId,
        ...(video.channelId ? { channelId: video.channelId } : {}),
        ...(video.membershipOnly ? { membershipOnly: true } : {}),
        url: video.url,
        title: video.title,
        thumbnailUrl: video.thumbnailUrl,
        durationSeconds: video.durationSeconds,
        publishedOn: video.publishedOn,
        videoKind: video.videoKind || 'youtube_edit',
        playbackStatus: video.playbackStatus || 'unverified',
        matchStatus: video._inferredTargets ? (video._inferredTargets.length > 1 ? 'multi_broadcast' : 'date_only') : (video.matchStatus || 'unmatched'),
        relationScope: scopeByYtId.get(video.videoId) || 'date_only',
        intervals: []
      });
    }
  }
  for (const interval of vodmatchIntervals) {
    const video = ctx.videosByKey.get('youtube:' + interval.edit_video_id);
    if (video && (video.matchStatus === 'held' || isShortYoutubeVideo(video))) continue;
    const existing = editsMap.get(interval.edit_video_id) || {
      platform: 'youtube',
      videoId: interval.edit_video_id,
      url: video?.url || 'https://www.youtube.com/watch?v=' + interval.edit_video_id,
      title: video?.title || 'YouTube 편집 영상',
      thumbnailUrl: video?.thumbnailUrl ?? null,
      durationSeconds: video?.durationSeconds ?? null,
      publishedOn: video?.publishedOn ?? null,
      videoKind: video?.videoKind || 'youtube_edit',
      playbackStatus: video?.playbackStatus || 'unverified',
      matchStatus: video?.matchStatus || 'verified_broadcast',
      relationScope: 'vodmatch_interval',
      intervals: []
    };
    const sourceSeekSec = seekSecondInInterval(interval.source_start_sec, interval.source_end_sec);
    const editSeekSec = seekSecondInInterval(interval.edit_start_sec, interval.edit_end_sec);
    const sourceSeekUrl = interval.source_platform === 'chzzk'
      ? `https://chzzk.naver.com/video/${interval.source_video_id}?currentTime=${sourceSeekSec}`
      : `https://www.youtube.com/watch?v=${interval.source_video_id}&t=${sourceSeekSec}s`;
    existing.intervals.push({
      intervalId: interval.interval_id,
      editStartSec: interval.edit_start_sec,
      editEndSec: interval.edit_end_sec,
      editSeekSec,
      sourcePlatform: interval.source_platform,
      sourceVideoId: interval.source_video_id,
      sourceStartSec: interval.source_start_sec,
      sourceEndSec: interval.source_end_sec,
      sourceSeekSec,
      attributionTier: interval.attribution_tier,
      assemblyRevision: interval.assembly_revision,
      editSeekUrl: `https://www.youtube.com/watch?v=${interval.edit_video_id}&t=${editSeekSec}s`,
      sourceSeekUrl
    });
    editsMap.set(interval.edit_video_id, existing);
  }
  const broadcastEdits = [...editsMap.values()];

  const packCtx = ctx.packCtx || resolveArchivePackContext();
  const eng = packCtx.engine;
  const inlineTimeline = buildInlineTimeline({
    changes: record.changes,
    curation,
    vodmatchIntervals,
    chzzkVodIds,
    videosByKey: ctx.videosByKey,
    withdrawnKeys: ctx.withdrawnKeys,
    withdrawnUrls: ctx.withdrawnUrls,
    category,
    q,
    recordStartAt: record.startAt,
    recordCategory: record.category,
    packCtx
  });

  const endMs = Date.parse(record.endAt);
  const { effective: effectiveChanges, ignoredLeftover } = eng.filterEffectiveBroadcastChanges(record.changes || [], {
    startMs,
    endMs,
    corroboratingTexts: [curation?.displayTitle]
  });
  const isScheduleOnly = isScheduleAnnouncementOnlyText(record.title || '', Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.round((endMs - startMs) / 1000) : null)
    && effectiveChanges.length <= 1 && !curation?.gameChapters?.length;
  const replayCategories = [];
  for (const replay of broadcastReplays) {
    if (replay.matchStatus === 'held' || replay.relationScope === 'same_day_shared' || replay.relationScope === 'combined_day_broadcast') continue;
    for (const c of eng.detectTextCategories(replay.title || '')) {
      if (c && c !== 'talk') replayCategories.push(c);
    }
  }
  const chCats = effectiveChanges.map(c => c.category);
  const textChangeCats = isScheduleOnly ? [] : eng.detectTextCategories(effectiveChanges.map(c => c.title).filter(Boolean).join(' '));
  const recCatCanon = eng.canonicalCategory(record.category);
  const keepRecCat = !(ignoredLeftover && recCatCanon && eng.canonicalCategory(ignoredLeftover.category) === recCatCanon && !chCats.some(c => eng.canonicalCategory(c) === recCatCanon));
  const editBackpropCats = [];
  for (const edit of broadcastEdits) {
    if (!edit || edit.matchStatus === 'held' || edit.relationScope === 'same_day_shared') continue;
    if (/하이라이트|핫클립|총집편/.test(edit.title || '')) continue;
    const vidObj = ctx.videosByKey?.get(`youtube:${edit.videoId}`);
    const explicitEditCats = Object.hasOwn(packCtx.explicitEditCategories, edit.videoId)
      ? packCtx.explicitEditCategories[edit.videoId]
      : (Array.isArray(vidObj?.explicitCategories) && vidObj.explicitCategories.length ? vidObj.explicitCategories : null);
    const cats = explicitEditCats || eng.detectTextCategories(edit.title || '');
    for (const c of cats) {
      if (c && c !== 'talk') editBackpropCats.push(c);
    }
    const vidChapterText = [vidObj?.metadata?.description, vidObj?.searchText].filter(Boolean).join('\n');
    if (vidChapterText) {
      for (const c of eng.extractTimestampChapterCategories(vidChapterText)) {
        if (c && c !== 'talk') editBackpropCats.push(c);
      }
    }
  }
  const chapterTextCats = [
    ...eng.extractTimestampChapterCategories(curation?.whatHappened || ''),
    ...broadcastReplays
      .filter(r => r && r.matchStatus !== 'held' && r.relationScope !== 'same_day_shared')
      .flatMap(r => {
        const repObj = ctx.videosByKey?.get(`youtube:${r.videoId}`);
        return eng.extractTimestampChapterCategories([repObj?.metadata?.description, repObj?.searchText].filter(Boolean).join('\n'));
      })
  ];
  const categoryCandidates = [
    keepRecCat ? record.category : '',
    record.visual?.displayName,
    ...chCats,
    ...textChangeCats,
    ...(curation?.gameChapters || []).map(ch => ch.category),
    ...replayCategories,
    ...editBackpropCats,
    ...chapterTextCats
  ];
  const canonicalCategories = [...new Set(categoryCandidates.map(c => eng.canonicalCategory(c || '')).filter(Boolean))];
  const matchesCategory = !category || eng.matchesCategoryFilter(category, categoryCandidates);
  const matchesActivity = !activity || activities.some(a => a.activityId === activity);
  const matchesKey = !keyOnly || Boolean(curation?.isKey);
  const approvedScenes = (curation?.scenes || []).filter(s => {
    if (!s || s.approvalStatus !== 'approved' || s.matchStatus === 'held' || s.matchStatus === 'withdrawn') return false;
    const vodId = s.originalVodId || chzzkVodIds[0] || '';
    if (vodId && ctx.withdrawnKeys?.has('chzzk:' + vodId)) return false;
    if (s.editVideoId && ctx.withdrawnKeys?.has('youtube:' + s.editVideoId)) return false;
    if (s.url && ctx.withdrawnUrls?.has(s.url)) return false;
    return true;
  });
  const approvedChapters = (curation?.gameChapters || []).filter(ch => {
    const vodId = ch?.originalVodId || chzzkVodIds[0] || '';
    return vodId && !ctx.withdrawnKeys?.has('chzzk:' + vodId);
  });
  const hasAnyScene = inlineTimeline.some(chip => chip.verifiedSeek) ||
    approvedScenes.length > 0 ||
    approvedChapters.length > 0 ||
    vodmatchIntervals.length > 0;
  const matchesScenes = !hasScenes || hasAnyScene;
  const matchesVideoKind = !videoKind ||
    linkedVideos.some(v => v.videoKind === videoKind) ||
    broadcastReplays.some(r => r.videoKind === videoKind) ||
    broadcastEdits.some(e => e.videoKind === videoKind);
  const matchesPlayable = !playableOnly || (videoKind
    ? (
        linkedVideos.some(v => v.videoKind === videoKind && v.playbackStatus === 'playable') ||
        broadcastReplays.some(r => r.videoKind === videoKind && r.playbackStatus === 'playable') ||
        broadcastEdits.some(e => e.videoKind === videoKind && e.playbackStatus === 'playable')
      )
    : (
        linkedVideos.some(v => v.playbackStatus === 'playable') ||
        broadcastReplays.some(r => r.playbackStatus === 'playable') ||
        broadcastEdits.some(e => e.playbackStatus === 'playable')
      ));

  const attachedVideoKeys = [
    ...new Set([
      ...linkedVideos.map(v => v.key),
      ...broadcastReplays.map(r => 'youtube:' + r.videoId),
      ...broadcastEdits.map(e => 'youtube:' + e.videoId)
    ])
  ];

  return {
    recordKey,
    minuteAlignedVodUrl: minuteVod?.url || '',
    attachedVideoKeys,
    curation: curation ? {
      isKey: curation.isKey,
      curationSource: curation.curationSource,
      roleLabel: curation.roleLabel,
      displayTitle: curation.displayTitle,
      whatHappened: curation.whatHappened,
      whyWatch: curation.whyWatch,
      scenesCount: approvedScenes.length,
      gameChaptersCount: approvedChapters.length
    } : null,
    activities,
    broadcastReplays,
    broadcastEdits,
    vodmatchIntervals: vodmatchIntervals.map(i => ({
      intervalId: i.interval_id,
      editVideoId: i.edit_video_id,
      sourcePlatform: i.source_platform,
      sourceVideoId: i.source_video_id,
      editStartSec: i.edit_start_sec,
      editEndSec: i.edit_end_sec,
      sourceStartSec: i.source_start_sec,
      sourceEndSec: i.source_end_sec,
      attributionTier: i.attribution_tier,
      assemblyRevision: i.assembly_revision
    })),
    inlineTimeline,
    canonicalCategories,
    passesFilters: matchesCategory && matchesActivity && matchesKey && matchesScenes && matchesVideoKind && matchesPlayable
  };
}

function videoMatchesCategoryClean(video, category, recordCategoriesByVideoKey, packCtx = resolveArchivePackContext()) {
  if (!category) return true;
  if (!video) return false;
  const eng = packCtx.engine;
  const excludedCats = [
    ...(Array.isArray(packCtx.excludedEditCategories[video.videoId]) ? packCtx.excludedEditCategories[video.videoId] : []),
    ...(Array.isArray(video.excludedCategories) ? video.excludedCategories : [])
  ];
  if (excludedCats.length && excludedCats.some(c => eng.matchesCategoryFilter(category, c))) return false;
  const explicitCats = Object.hasOwn(packCtx.explicitEditCategories, video.videoId)
    ? packCtx.explicitEditCategories[video.videoId]
    : (Array.isArray(video.explicitCategories) && video.explicitCategories.length ? video.explicitCategories : null);
  if (Array.isArray(explicitCats) && explicitCats.length) {
    return explicitCats.some(c => eng.matchesCategoryFilter(category, c));
  }
  const titleText = video.title || '';
  if (textMatchesAliases(titleText, category, packCtx)) return true;
  if (/하이라이트|핫클립/.test(titleText)) return false;
  const replaySuffixRe = packCtx.replaySuffixRe;
  if (video.videoKind === 'youtube_full_replay' || (replaySuffixRe && replaySuffixRe.test(titleText))) return false;
  if (video.videoKind === 'youtube_edit') {
    if (recordCategoriesByVideoKey?.has(video.key)) {
      const nonTalk = (recordCategoriesByVideoKey.get(video.key) || []).filter(c => c !== 'talk');
      if (nonTalk.length === 1 && nonTalk[0] !== '종합 게임') {
        return eng.matchesCategoryFilter(category, nonTalk[0]);
      }
    }
    return false;
  }
  return textMatchesAliases(titleText + ' ' + (video.searchText || ''), category, packCtx);
}

function resolveScopedVideoFilter(ctx, allowedRecordVideoKeys, recordLinkedVideoKeys, { category, activity }, recordCategoriesByVideoKey = new Map()) {
  const packCtx = ctx.packCtx || resolveArchivePackContext();
  const selectedAct = activity ? ctx.activities.find(a => a.id === activity) : null;
  const rawActTerms = selectedAct
    ? [...new Set([selectedAct.title, ...(selectedAct.aliases || [])]
        .map(t => String(t || '').split(' · ')[0].replace(/서버 운영/g, '').trim())
        .filter(t => {
          const k = normalizeCategoryKey(t);
          return k.length >= 3 || /^[가-힣]{2}$/.test(k);
        }))]
    : [];
  const videoMatchesActivity = video => {
    if (!activity) return true;
    if (Array.isArray(video.excludedActivityIds) && video.excludedActivityIds.includes(activity)) return false;
    if (Array.isArray(video.explicitActivityIds) && video.explicitActivityIds.includes(activity)) return true;
    if (allowedRecordVideoKeys.has(video.key)) return true;
    const allowSearch = Array.isArray(video.searchFields) && video.searchFields.some(f => f === 'description' || f === 'summary' || f === 'topic');
    const rawTxt = [video.title, video.topicHint || '', allowSearch ? video.searchText : ''].filter(Boolean).join(' ');
    const normTxt = normalizeCategoryKey(rawTxt);
    return rawActTerms.some(term => {
      const k = normalizeCategoryKey(term);
      if (k.length >= 3) return normTxt.includes(k);
      const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[^가-힣a-z0-9])${esc}`, 'i').test(rawTxt);
    });
  };
  const matchingVideoKeys = [];
  if (category || activity) {
    for (const key of allowedRecordVideoKeys) {
      const v = ctx.videosByKey.get(key);
      if (!category || videoMatchesCategoryClean(v, category, recordCategoriesByVideoKey, packCtx)) matchingVideoKeys.push(key);
    }
    for (const video of ctx.videosByKey.values()) {
      if (recordLinkedVideoKeys.has(video.key)) continue;
      if (category && !videoMatchesCategoryClean(video, category, recordCategoriesByVideoKey, packCtx)) continue;
      if (activity && !videoMatchesActivity(video)) continue;
      matchingVideoKeys.push(video.key);
    }
  }
  return { matchingVideoKeys, hasScopedVideoFilter: Boolean(category || activity) };
}

function buildCategoryFacets(categoryCounts, packCtx = resolveArchivePackContext()) {
  return [...categoryCounts.entries()]
    .map(([id, count]) => ({ id, label: packCtx.engine.categoryDisplayLabel(id), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'ko'));
}

const isPlaceholderRecordTitle = text => /^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보)$/.test(String(text || '').trim());

function resolvePublicRecordTitle(item, enrichment, packCtx = resolveArchivePackContext()) {
  const raw = String(item?.title || '').trim();
  if (raw && !isPlaceholderRecordTitle(raw)) return item.title;
  const candidates = [
    item?.visual?.displayName,
    enrichment?.curation?.displayTitle,
    ...(item?.changes || []).map(c => c?.title),
    ...(enrichment?.broadcastReplays || []).filter(r => r?.relationScope !== 'same_day_shared').map(r => r?.title),
    ...(item?.videos || []).filter(v => v?.platform === 'chzzk').map(v => v?.title)
  ];
  for (const cand of candidates) {
    const t = String(cand || '').trim();
    if (t && !isPlaceholderRecordTitle(t)) return t;
  }
  const firstCat = item?.category || (item?.changes || []).map(c => c?.category).find(Boolean) || '';
  if (firstCat) return `${packCtx.engine.categoryDisplayLabel(firstCat)} 방송`;
  return item?.date ? `${item.date.replaceAll('-', '.')} 방송` : (raw || '방송 기록');
}

function compactArchiveVideoRef(video) {
  if (!video || typeof video !== 'object') return video;
  const { searchFields: _sf, searchText: _st, relations, ...rest } = video;
  return {
    ...rest,
    ...(Array.isArray(relations)
      ? { relations: relations.map(r => ({ date: r.date, relation: r.relation })) }
      : {})
  };
}

function mapMatchedDates(results, dateSampleFallback = null, options = null) {
  const rows = Array.isArray(results) ? results : [];
  const isLargeSet = rows.length > 180;
  const isUnboundedDefault = Boolean(
    isLargeSet &&
    options &&
    !options.q &&
    !options.category &&
    !options.activity &&
    !options.keyOnly &&
    !options.hasScenes &&
    !options.from &&
    (!options.to || options.to === '2099-12-31')
  );
  const sliced = isUnboundedDefault ? rows.slice(-365) : rows;
  return sliced.map(row => {
    let sampleTitle = '';
    if (!isLargeSet) {
      sampleTitle = String(row.sampleTagged || '').slice(2);
      if (isPlaceholderRecordTitle(sampleTitle) && dateSampleFallback?.has(row.date)) {
        sampleTitle = dateSampleFallback.get(row.date);
      }
      if (sampleTitle.length > 72) sampleTitle = sampleTitle.slice(0, 71).trimEnd() + '…';
    }
    return {
      date: row.date,
      count: Number(row.count) || 0,
      recordCount: Number(row.recordCount) || 0,
      ...(sampleTitle ? { sampleTitle } : {})
    };
  });
}

function attachEnrichment(item, enrichment, packCtx = resolveArchivePackContext()) {
  const resolvedTitle = resolvePublicRecordTitle(item, enrichment, packCtx);
  const resolvedCategory = item.category || (item.changes || []).map(c => c?.category).find(Boolean) || '';
  if (!enrichment) {
    if (resolvedTitle === item.title && resolvedCategory === item.category) return item;
    return {
      ...item,
      title: resolvedTitle,
      ...(resolvedCategory ? { category: resolvedCategory } : {})
    };
  }
  return {
    ...item,
    title: resolvedTitle,
    ...(resolvedCategory ? { category: resolvedCategory } : {}),
    inlineTimeline: enrichment.inlineTimeline,
    broadcastReplays: enrichment.broadcastReplays,
    broadcastEdits: enrichment.broadcastEdits,
    vodmatchIntervals: enrichment.vodmatchIntervals,
    ...(enrichment.curation ? { curation: enrichment.curation } : {}),
    ...(enrichment.activities.length ? { activities: enrichment.activities } : {})
  };
}

function collectRecordFilterState(ctx, options, from, to) {
  const enrichmentByKey = new Map();
  const categoryCounts = new Map();
  const recordLinkedVideoKeys = new Set();
  const allowedRecordVideoKeys = new Set();
  const recordCategoriesByVideoKey = new Map();
  const dateSampleFallback = new Map();
  const allowedRecordKeys = [];
  const projected = [];
  for (const record of ctx.projectedAll || []) {
    const enrichment = enrichRecordContext(record, ctx, options);
    for (const vKey of enrichment.attachedVideoKeys || []) {
      recordLinkedVideoKeys.add(vKey);
      if (enrichment.canonicalCategories?.length) {
        const set = recordCategoriesByVideoKey.get(vKey) || new Set();
        for (const c of enrichment.canonicalCategories) set.add(c);
        recordCategoriesByVideoKey.set(vKey, set);
      }
    }
    const inRange = record.date >= from && record.date <= to;
    if (inRange) {
      if (record.date && !dateSampleFallback.has(record.date)) {
        const cleanSample = resolvePublicRecordTitle(record, enrichment, ctx.packCtx || resolveArchivePackContext());
        if (cleanSample && !isPlaceholderRecordTitle(cleanSample)) dateSampleFallback.set(record.date, cleanSample);
      }
      for (const cat of enrichment.canonicalCategories) {
        categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
      }
      if (enrichment.passesFilters) {
        allowedRecordKeys.push(enrichment.recordKey);
        for (const vKey of enrichment.attachedVideoKeys || []) allowedRecordVideoKeys.add(vKey);
      }
      enrichmentByKey.set(enrichment.recordKey, enrichment);
      projected.push({
        source: record.source, record_id: record.id, local_date: record.date, start_at: record.startAt, end_at: record.endAt,
        title: record.title, category: record.category, visual_json: JSON.stringify(record.visual || {}),
        details_json: JSON.stringify({ changes: record.changes, links: filterActiveLinks(record.links, ctx), broadcastId: record.broadcastId, broadcastStartAt: record.broadcastStartAt, ...(record.clockKnown === false ? { clockKnown: false } : {}), ...(record.uploadDateInferred === true ? { uploadDateInferred: true } : {}), ...(record.primaryStartAt ? { primaryStartAt: record.primaryStartAt } : {}), ...(record.mergedStartMsList ? { mergedStartMsList: record.mergedStartMsList } : {}), ...(record.mergedRecordKeys ? { mergedRecordKeys: record.mergedRecordKeys } : {}), ...(record.fragmentStartMsList ? { fragmentStartMsList: record.fragmentStartMsList } : {}) }),
        near_vod_url: enrichment.minuteAlignedVodUrl || '',
        source_record_count: record.sourceRecordCount || 1,
        passes_filters: enrichment.passesFilters ? 1 : 0
      });
    }
  }
  const normalizedRecCats = new Map([...recordCategoriesByVideoKey.entries()].map(([k, s]) => [k, [...s]]));
  return { enrichmentByKey, categoryCounts, recordLinkedVideoKeys, allowedRecordVideoKeys, recordCategoriesByVideoKey: normalizedRecCats, dateSampleFallback, allowedRecordKeys, projected };
}

async function findCategorySummaryIds(db, { category, from, to }, packCtx) {
  const { results } = await db.prepare(`SELECT video_no,title,COALESCE(json_extract(metadata_json,'$.searchText'),'') AS body
    FROM dayline_archive_summaries
    WHERE (broadcast_date >= ? AND broadcast_date <= ? ${from ? '' : 'OR broadcast_date IS NULL'})
      AND json_type(metadata_json,'$.lokiVersionCode')='integer'
      AND json_extract(metadata_json,'$.lokiVersionCode')>=${MIN_LOKI_VERSION_CODE}
      AND COALESCE(json_extract(metadata_json,'$.withdrawn'),0)<>1`).bind(from, to).all();
  const ids = [];
  for (const row of results) {
    if (textMatchesAliases(row.title + ' ' + row.body, category, packCtx)) ids.push(row.video_no);
  }
  return ids;
}

function matchesSearchTerms(text, qTerms) {
  if (!qTerms.length) return true;
  const hay = String(text || '').toLowerCase();
  return qTerms.some(term => hay.includes(term.toLowerCase()));
}

function isShortArchiveEntry(row, ctx, qTerms) {
  if (!row) return false;
  if (row.kind === 'summary') return false;
  if (qTerms.length > 0 && (matchesSearchTerms(row.searchText, qTerms) || Boolean(row.matchedVideo) || Boolean(row.matchedSummary))) {
    return false;
  }
  if (row.kind === 'video') {
    const v = ctx.videosByKey.get(`${row.platform}:${row.videoId}`);
    const vk = v?.videoKind || '';
    if (vk !== 'chzzk_vod' && vk !== 'youtube_full_replay') return false;
    const dur = Number(v?.durationSeconds);
    return Number.isFinite(dur) && dur > 0 && dur < 600;
  }
  if (row.kind === 'record') {
    const recStart = Date.parse(row.startAt);
    const recEnd = Date.parse(row.endAt);
    const recDur = (Number.isFinite(recStart) && Number.isFinite(recEnd) && recEnd > recStart) ? (recEnd - recStart) / 1000 : 0;
    const replayDurs = (row.videoRefs || [])
      .map(vk => ctx.videosByKey.get(vk))
      .filter(v => v && (v.platform === 'chzzk' || v.videoKind === 'youtube_full_replay'))
      .map(v => Number(v.durationSeconds))
      .filter(d => Number.isFinite(d) && d > 0);
    const maxDur = Math.max(recDur, ...(replayDurs.length ? replayDurs : [0]));
    return maxDur > 0 && maxDur < 600;
  }
  return false;
}

async function broadcastArchive(db, options, queryHash, now, packCtx = resolveArchivePackContext(), discoveryCtxMemo = null) {
  const { q, kind, sort, from, to, limit, cursor, category, activity, videoKind, keyOnly, hasScenes, playableOnly, excludeShort } = options;
  const qTerms = buildSearchTerms(q, packCtx);
  const direction = sort === 'oldest' ? 1 : -1;
  const cursorDate = cursor?.date || '';
  const nonRecordRestricted = Boolean(activity || keyOnly || hasScenes);

  const ctx = await loadDiscoveryContext(db, { includeRecords: true, now, packCtx, discoveryCtxMemo });

  const { enrichmentByKey, categoryCounts, recordLinkedVideoKeys, allowedRecordVideoKeys, recordCategoriesByVideoKey, dateSampleFallback, projected } =
    collectRecordFilterState(ctx, options, from, to);

  const { matchingVideoKeys: matchingCategoryVideos, hasScopedVideoFilter } =
    resolveScopedVideoFilter(ctx, allowedRecordVideoKeys, recordLinkedVideoKeys, { category, activity }, recordCategoriesByVideoKey);
  const matchingCategoryVideoSet = hasScopedVideoFilter ? new Set(matchingCategoryVideos) : null;
  const blockStandaloneForRecordRestriction = Boolean(keyOnly || hasScenes || (activity && kind === 'record'));
  const includeStandaloneSummaries = kind === 'all' && !nonRecordRestricted && !videoKind && !playableOnly;
  const matchingCategorySummaries = category && includeStandaloneSummaries ? await findCategorySummaryIds(db, options, packCtx) : [];
  const matchingCategorySummarySet = category ? new Set(matchingCategorySummaries) : null;

  // Fetch only the compact summaries table (~24 rows) instead of re-scanning all archive videos/relations on D1.
  const summariesRes = await db.prepare(
    `SELECT video_no, broadcast_date, title, metadata_json FROM dayline_archive_summaries
     WHERE json_type(metadata_json,'$.lokiVersionCode')='integer'
       AND json_extract(metadata_json,'$.lokiVersionCode')>=${MIN_LOKI_VERSION_CODE}
       AND COALESCE(json_extract(metadata_json,'$.withdrawn'),0)<>1`
  ).all();
  const eligibleSummaries = (summariesRes.results || []).filter(s => !ctx.withdrawnKeys.has('chzzk:' + s.video_no));
  const summaryByNo = new Map(eligibleSummaries.map(s => [s.video_no, s]));

  // Build in-memory video lookup indexes from already-loaded ctx.videosByKey (non-withdrawn only).
  const vidsByExactUrl = new Map();
  const vidsByStartMsExact = new Map();
  for (const v of ctx.videosByKey.values()) {
    if (v.url) {
      if (!vidsByExactUrl.has(v.url)) vidsByExactUrl.set(v.url, []);
      vidsByExactUrl.get(v.url).push(v);
    }
    const startMs = v.broadcastStartAt ? Date.parse(v.broadcastStartAt) : NaN;
    if (Number.isFinite(startMs)) {
      if (!vidsByStartMsExact.has(startMs)) vidsByStartMsExact.set(startMs, []);
      vidsByStartMsExact.get(startMs).push(v);
    }
  }

  const linkedVideoKeys = new Set();
  const linkedSummaryNos = new Set();
  const recordEntries = [];

  for (const r of projected) {
    const recordKey = `record:${r.source}:${r.record_id}`;
    const details = safeJsonParse(r.details_json, {});
    const visual = safeJsonParse(r.visual_json, {});
    const changes = Array.isArray(details.changes) ? details.changes : [];
    const rLinks = Array.isArray(details.links) ? details.links : [];
    const vLinksMap = new Map();
    const rStartMsList = Array.isArray(details.mergedStartMsList) && details.mergedStartMsList.length
      ? details.mergedStartMsList
      : (r.start_at ? [Date.parse(r.start_at)] : []);
    for (const rStartMs of rStartMsList) {
      if (Number.isFinite(rStartMs)) {
        for (const v of vidsByStartMsExact.get(rStartMs) || []) vLinksMap.set(v.key, v);
      }
    }
    for (const l of rLinks) {
      if (!l || l.relation === 'upload' || !l.url) continue;
      for (const v of vidsByExactUrl.get(l.url) || []) vLinksMap.set(v.key, v);
    }
    if (r.near_vod_url) {
      for (const v of vidsByExactUrl.get(r.near_vod_url) || []) vLinksMap.set(v.key, v);
    }
    const vLinks = [...vLinksMap.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    for (const v of vLinks) linkedVideoKeys.add(v.key);

    const sNos = new Set();
    for (const l of rLinks) {
      const u = String(l?.url || '');
      if (u.startsWith('https://chzzk.naver.com/video/')) {
        const no = u.slice('https://chzzk.naver.com/video/'.length);
        if (summaryByNo.has(no)) sNos.add(no);
      }
    }
    for (const v of vLinks) {
      if (v.platform === 'chzzk' && summaryByNo.has(v.videoId)) sNos.add(v.videoId);
    }
    const summaryRefs = [...sNos].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    for (const no of summaryRefs) linkedSummaryNos.add(no);

    if (r.passes_filters !== 1) continue;
    const changeSearch = changes.map(c => `${c?.title || ''} ${c?.category || ''}`).join(' ');
    const searchText = `${r.title} ${r.category} ${visual.displayName || ''} ${changeSearch}`;
    const matchedVideo = q ? (vLinks.find(v => matchesSearchTerms(`${v.videoId} ${v.title} ${v.searchText || ''}`, qTerms))?.key || null) : null;
    const matchedSummary = q ? (summaryRefs.find(no => {
      const s = summaryByNo.get(no);
      const sm = s ? safeJsonParse(s.metadata_json, {}) : {};
      return matchesSearchTerms(`${no} ${s?.title || ''} ${sm.searchText || ''}`, qTerms);
    }) || null) : null;

    recordEntries.push({
      kind: 'record',
      key: recordKey,
      date: r.local_date,
      title: r.title,
      category: r.category,
      source: r.source,
      platform: null,
      videoId: null,
      metadataJson: null,
      startAt: r.start_at,
      endAt: r.end_at,
      visualJson: r.visual_json,
      detailsJson: r.details_json,
      searchText,
      rawSearchText: null,
      searchFieldsJson: null,
      videoRefs: vLinks.map(v => v.key),
      summaryRefs,
      matchedVideo,
      matchedSummary,
      sourceRecordCount: r.source_record_count,
      viewCount: 0,
    });
  }

  const standaloneVideoEntries = [];
  if (!blockStandaloneForRecordRestriction && (kind === 'all' || kind === 'video')) {
    for (const v of ctx.videosByKey.values()) {
      if (linkedVideoKeys.has(v.key)) continue;
      if (videoKind && v.videoKind !== videoKind) continue;
      if (playableOnly && v.playbackStatus !== 'playable') continue;
      if (matchingCategoryVideoSet && !matchingCategoryVideoSet.has(v.key)) continue;
      let date = '';
      for (const rel of v.relations || []) {
        const d = rel.local_date || rel.date || '';
        if (rel.relation !== 'upload' && d >= from && d <= to && (!date || d < date)) date = d;
      }
      const pubOn = v.publishedOn || '';
      if (!date && pubOn && pubOn >= from && pubOn <= to) date = pubOn;
      if (date < from || date > to) continue;
      const rawSearchText = v.searchText || '';
      standaloneVideoEntries.push({
        kind: 'video',
        key: `video:${v.platform}:${v.videoId}`,
        date,
        title: v.title,
        category: '',
        source: null,
        platform: v.platform,
        videoId: v.videoId,
        metadataJson: null,
        startAt: null,
        endAt: null,
        visualJson: null,
        detailsJson: null,
        searchText: `${v.videoId} ${v.title} ${rawSearchText}`,
        rawSearchText,
        searchFieldsJson: JSON.stringify(v.searchFields || ['videoId', 'title']),
        videoRefs: [],
        summaryRefs: [],
        matchedVideo: null,
        matchedSummary: null,
        sourceRecordCount: null,
        viewCount: -1,
      });
    }
  }

  const standaloneSummaryEntries = [];
  if (includeStandaloneSummaries) {
    for (const s of eligibleSummaries) {
      if (linkedSummaryNos.has(s.video_no)) continue;
      if (matchingCategorySummarySet && !matchingCategorySummarySet.has(s.video_no)) continue;
      const date = s.broadcast_date || '';
      if (date < from || date > to) continue;
      const sm = safeJsonParse(s.metadata_json, {});
      standaloneSummaryEntries.push({
        kind: 'summary',
        key: `summary:${s.video_no}`,
        date,
        title: s.title,
        category: '',
        source: null,
        platform: null,
        videoId: s.video_no,
        metadataJson: s.metadata_json,
        startAt: null,
        endAt: null,
        visualJson: null,
        detailsJson: null,
        searchText: `${s.video_no} ${s.title} ${sm.searchText || ''}`,
        rawSearchText: null,
        searchFieldsJson: null,
        videoRefs: [],
        summaryRefs: [],
        matchedVideo: null,
        matchedSummary: null,
        sourceRecordCount: null,
        viewCount: -1,
      });
    }
  }

  const filtered = [...recordEntries, ...standaloneVideoEntries, ...standaloneSummaryEntries].filter(row => {
    if (kind !== 'all' && row.kind !== kind) return false;
    if (row.date < from || row.date > to) return false;
    if (q && !matchesSearchTerms(row.searchText, qTerms) && !row.matchedVideo && !row.matchedSummary) return false;
    if (excludeShort && isShortArchiveEntry(row, ctx, qTerms)) return false;
    return true;
  });

  if (sort === 'views' && filtered.length) {
    const viewKeys = new Map();
    for (const row of filtered) {
      if (row.kind === 'record') {
        for (const vk of row.videoRefs) {
          const [platform, videoId] = vk.split(':');
          if (platform && videoId) viewKeys.set(vk, { platform, videoId });
        }
      } else if (row.kind === 'video') {
        viewKeys.set(`${row.platform}:${row.videoId}`, { platform: row.platform, videoId: row.videoId });
      }
    }
    if (viewKeys.size) {
      const obsSelectCols = `SELECT o.platform AS platform,
                o.video_id AS video_id,
                MAX(o.view_count) AS max_view_count,
                MAX((CASE WHEN o.view_count > 0 THEN '1' ELSE '0' END) || CHAR(1) || o.observed_at || CHAR(1) || CAST(o.view_count AS TEXT)) AS latest_packed,
                CASE WHEN COUNT(*) > COUNT(DISTINCT o.observed_at)
                  THEN json_group_array(json_array(o.observed_at, o.source_id, o.view_count))
                END AS tie_rows_json`;
      const obsViews = viewKeys.size <= 250
        ? await db.prepare(`${obsSelectCols}
            FROM json_each(?) j
            JOIN dayline_video_observations o
              ON o.platform = json_extract(j.value, '$.platform')
             AND o.video_id = json_extract(j.value, '$.videoId')
            WHERE o.view_count IS NOT NULL
            GROUP BY o.platform, o.video_id`).bind(JSON.stringify([...viewKeys.values()])).all()
        : await db.prepare(`${obsSelectCols}
            FROM dayline_video_observations o
            WHERE o.view_count IS NOT NULL
            GROUP BY o.platform, o.video_id`).all();
      const maxViewsByKey = new Map();
      const latestViewsByKey = new Map();
      const cmpStr = (a, b) => {
        const sa = String(a ?? '');
        const sb = String(b ?? '');
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      };
      const isSqlitePositive = (val) => typeof val === 'string' || Number(val || 0) > 0;
      for (const vr of obsViews.results || []) {
        const k = `${vr.platform}:${vr.video_id}`;
        if (!viewKeys.has(k)) continue;
        if (vr.max_view_count != null) maxViewsByKey.set(k, Number(vr.max_view_count));
        if (vr.tie_rows_json) {
          const tuples = safeJsonParse(vr.tie_rows_json, []);
          if (Array.isArray(tuples) && tuples.length) {
            tuples.sort((a, b) => {
              const av = isSqlitePositive(a[2]) ? 1 : 0;
              const bv = isSqlitePositive(b[2]) ? 1 : 0;
              if (bv !== av) return bv - av;
              const td = cmpStr(b[0], a[0]);
              if (td !== 0) return td;
              return cmpStr(a[1], b[1]);
            });
            if (tuples[0][2] != null) latestViewsByKey.set(k, Number(tuples[0][2]));
          }
        } else if (vr.latest_packed != null) {
          const lp = String(vr.latest_packed);
          const sep = lp.lastIndexOf('\x01');
          if (sep >= 0) {
            const parsed = Number(lp.slice(sep + 1));
            if (Number.isFinite(parsed)) latestViewsByKey.set(k, parsed);
          }
        }
      }
      for (const row of filtered) {
        if (row.kind === 'record') {
          let best = -1;
          for (const vk of row.videoRefs) {
            const v = maxViewsByKey.get(vk);
            if (v != null && v > best) best = v;
          }
          row.viewCount = best;
        } else if (row.kind === 'video') {
          const v = latestViewsByKey.get(`${row.platform}:${row.videoId}`);
          row.viewCount = v != null ? v : -1;
        }
      }
    }
  }

  const compareRows = (a, b) => {
    if (sort === 'views' && a.viewCount !== b.viewCount) return b.viewCount - a.viewCount;
    const aEmpty = a.date === '' ? 1 : 0;
    const bEmpty = b.date === '' ? 1 : 0;
    if (aEmpty !== bEmpty) return aEmpty - bEmpty;
    if (a.date !== b.date) return (a.date < b.date ? -1 : 1) * (sort === 'views' ? -1 : direction);
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  };
  filtered.sort(compareRows);

  let matchedDates = null;
  if (!cursor) {
    const byDate = new Map();
    for (const row of filtered) {
      if (!row.date) continue;
      const tagged = (row.kind === 'record' ? '0:' : '1:') + row.title;
      const cur = byDate.get(row.date);
      if (!cur) {
        byDate.set(row.date, { date: row.date, count: 1, recordCount: row.kind === 'record' ? 1 : 0, sampleTagged: tagged });
      } else {
        cur.count += 1;
        if (row.kind === 'record') cur.recordCount += 1;
        if (tagged < cur.sampleTagged) cur.sampleTagged = tagged;
      }
    }
    const dateRows = [...byDate.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    matchedDates = mapMatchedDates(dateRows, dateSampleFallback, options);
  }

  const pageCandidates = cursor
    ? filtered.filter(row => {
        if (sort === 'views') {
          const cv = cursor.views ?? -1;
          if (row.viewCount < cv) return true;
          if (row.viewCount > cv) return false;
          const rEmpty = row.date === '' ? 1 : 0;
          const cEmpty = cursorDate === '' ? 1 : 0;
          if (rEmpty !== cEmpty) return rEmpty > cEmpty;
          if (row.date !== cursorDate) return row.date < cursorDate;
          return row.key > cursor.key;
        }
        const rEmpty = row.date === '' ? 1 : 0;
        const cEmpty = cursorDate === '' ? 1 : 0;
        if (rEmpty !== cEmpty) return rEmpty > cEmpty;
        if (row.date !== cursorDate) return sort === 'oldest' ? row.date > cursorDate : row.date < cursorDate;
        return row.key > cursor.key;
      })
    : filtered;
  const pageRows = pageCandidates.slice(0, limit + 1);
  const selected = pageRows.slice(0, limit);
  const videos = ctx.publicVideosByKey;
  const summaries = await bundleSummaries(db, selected.flatMap(row => row.summaryRefs), q);
  const items = selected.map(row => {
    if (row.kind === 'video') {
      const video = videos.get(row.platform + ':' + row.videoId);
      const searchFields = video?.searchFields || safeJsonParse(row.searchFieldsJson, ['videoId', 'title']);
      return {
        kind: row.kind, key: row.key, date: row.date || null, video,
        match: videoMatchDetails(row.title, row.rawSearchText, searchFields, qTerms, video?.url)
      };
    }
    if (row.kind === 'summary') {
      const summary = JSON.parse(row.metadataJson);
      const summaryBody = findMatchedTerm(summary.title, qTerms).index !== -1 ? summary.title : summary.searchText || '';
      return {
        kind: row.kind, key: row.key, date: row.date || null, summary: publicSummary(summary),
        match: q ? { source: 'summary', text: excerpt(summaryBody, qTerms), sourceUrl: summary.url } : null
      };
    }
    const details = JSON.parse(row.detailsJson), changes = details.changes || [];
    const visual = JSON.parse(row.visualJson);
    let match = null;
    if (q) {
      if (findMatchedTerm(row.searchText, qTerms).index !== -1) {
        const fields = [{ text: visual.displayName }, { text: row.category }, { text: row.title },
          ...changes.flatMap(change => [{ text: change.title, at: change.at }, { text: change.category, at: change.at }])];
        const field = fields.find(field => typeof field.text === 'string' && findMatchedTerm(field.text, qTerms).index !== -1);
        match = { source: 'record', text: excerpt(field?.text || row.searchText, qTerms) };
        if (field?.at && Number.isFinite(Date.parse(field.at))) match.at = field.at;
      } else if (row.matchedVideo && videos.has(row.matchedVideo)) {
        const video = videos.get(row.matchedVideo);
        const ctxVideo = ctx.videosByKey.get(row.matchedVideo);
        match = videoMatchDetails(video.title, ctxVideo?.searchText || '', video.searchFields, qTerms, video.url);
      } else if (row.matchedSummary && summaries.has(row.matchedSummary)) {
        const found = summaries.get(row.matchedSummary);
        match = { source: 'summary', text: excerpt(found.text, qTerms), sourceUrl: found.summary.url };
      }
    }
    const item = {
      kind: row.kind, key: row.key, date: row.date, source: row.source, title: row.title, category: row.category,
      startAt: row.startAt, endAt: row.endAt, visual, changes, links: filterActiveLinks(details.links || [], ctx), sourceRecordCount: row.sourceRecordCount,
      ...(details.broadcastId === undefined ? {} : { broadcastId: details.broadcastId, broadcastStartAt: details.broadcastStartAt }),
      videos: row.videoRefs.map(key => compactArchiveVideoRef(videos.get(key))).filter(Boolean),
      summaries: row.summaryRefs.filter(id => summaries.has(id)).map(id => summaries.get(id).summary),
      match
    };
    return attachEnrichment(item, enrichmentByKey.get(row.key), packCtx);
  });
  const last = selected.at(-1), nextCursor = pageRows.length > limit
    ? btoa(JSON.stringify({
        date: last.date,
        key: last.key,
        query: queryHash,
        ...(sort === 'views' ? { views: Number(last.viewCount ?? -1) } : {}),
      })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null;
  return { items, nextCursor, limit, corpusRevision: ctx.corpusRevision, facets: { activities: ctx.activities, categories: buildCategoryFacets(categoryCounts, packCtx), matchedDates } };
}

// The existing record table remains authoritative. No corpus is copied into
// schedule_state, and no private local report/search index is consulted.
const RECORD_FLAT_VIEW_CTES_SQL = `chzzk_start_vc AS MATERIALIZED (
  SELECT json_extract(av.metadata_json,'$.broadcastStartAt') AS csv_start_at,
    MAX(COALESCE((SELECT MAX(o.view_count) FROM dayline_video_observations o WHERE o.platform='chzzk' AND o.video_id=av.video_id AND o.view_count IS NOT NULL), -1)) AS max_vc
  FROM dayline_archive_videos av
  WHERE av.platform='chzzk' AND json_extract(av.metadata_json,'$.broadcastStartAt') IS NOT NULL
  GROUP BY 1
),
yt_replay_vc AS MATERIALIZED (
  SELECT r.local_date AS yrv_local_date,
    MAX(COALESCE((SELECT MAX(o.view_count) FROM dayline_video_observations o WHERE o.platform='youtube' AND o.video_id=r.video_id AND o.view_count IS NOT NULL), -1)) AS max_vc
  FROM dayline_archive_relations r
  WHERE r.platform='youtube' AND r.relation='broadcast_replay'
  GROUP BY 1
), `;
const RECORD_FLAT_VIEW_JOINS_SQL = `LEFT JOIN chzzk_start_vc csv ON csv.csv_start_at = broadcast_records.start_at LEFT JOIN yt_replay_vc yrv ON yrv.yrv_local_date = broadcast_records.local_date`;
const RECORD_FLAT_VIEW_COUNT_SQL = `MAX(
  COALESCE((SELECT MAX(o.view_count) FROM dayline_video_observations o WHERE o.platform='chzzk' AND o.video_id=broadcast_records.record_id AND o.view_count IS NOT NULL), -1),
  COALESCE((SELECT MAX(o.view_count) FROM json_each(COALESCE(json_extract(broadcast_records.details_json,'$.links'),'[]')) l JOIN dayline_video_observations o ON o.platform = CASE WHEN SUBSTR(json_extract(l.value,'$.url'),1,30)='https://chzzk.naver.com/video/' THEN 'chzzk' WHEN SUBSTR(json_extract(l.value,'$.url'),1,32)='https://www.youtube.com/watch?v=' THEN 'youtube' END AND o.video_id = CASE WHEN SUBSTR(json_extract(l.value,'$.url'),1,30)='https://chzzk.naver.com/video/' THEN SUBSTR(json_extract(l.value,'$.url'),31) WHEN SUBSTR(json_extract(l.value,'$.url'),1,32)='https://www.youtube.com/watch?v=' THEN SUBSTR(json_extract(l.value,'$.url'),33) END WHERE o.view_count IS NOT NULL), -1),
  COALESCE(csv.max_vc, -1),
  COALESCE(yrv.max_vc, -1)
)`;

export async function publicArchive(db, params, now = Date.now(), opts = {}) {
  const packCtx = resolveArchivePackContext(opts?.channelPack);
  const options = queryOptions(params);
  const { q, kind, sort, view, from, to, limit, cursor, category, activity, videoKind, keyOnly, hasScenes, playableOnly, excludeShort } = options;
  // Keep already-issued newest cursors valid; oldest is a distinct query.
  const query = { q, kind, from, to };
  if (sort !== 'newest') query.sort = sort;
  if (view === 'broadcast') query.view = view;
  if (category) query.category = packCtx.engine.canonicalCategory(category);
  if (activity) query.activity = activity;
  if (videoKind) query.videoKind = videoKind;
  if (keyOnly) query.keyOnly = true;
  if (hasScenes) query.hasScenes = true;
  if (playableOnly) query.playableOnly = true;
  if (excludeShort) query.excludeShort = true;
  const queryHash = await digest(query);
  if (cursor && cursor.query !== queryHash) invalid('CURSOR');
  const discoveryCtxMemo = opts?.discoveryCtxMemo || null;
  if (view === 'broadcast' && ['all', 'record'].includes(kind)) return broadcastArchive(db, options, queryHash, now, packCtx, discoveryCtxMemo);

  // Fast SQL-scoped path for flat queries without full-text or record-enrichment filters:
  // avoids scanning all 1000+ videos, 2000+ relations, and all curations upfront.
  if (!q && !category && !activity && !keyOnly && !hasScenes && !excludeShort && view === 'flat') {
    const dateDirection = sort === 'oldest' ? 'ASC' : 'DESC', dateComparison = sort === 'oldest' ? '>' : '<';
    const cursorDate = cursor?.date || '';
    try {
      const [metaRes, actRes, memCountRes] = await runBatchStatements(db, [
        db.prepare(`SELECT
          COALESCE((SELECT COALESCE(published_version, 0) FROM schedule_state WHERE id=1), 0) AS s_v,
          COALESCE((SELECT COALESCE(version, 0) FROM dayline_archive_state WHERE id=1), 0) AS a_v,
          (SELECT COUNT(*) FROM broadcast_records) AS r_n,
          (SELECT COALESCE(MAX(updated_at), '') FROM broadcast_records) AS r_u,
          (SELECT COUNT(*) FROM dayline_curations) AS c_n,
          (SELECT COALESCE(MAX(updated_at), '') FROM dayline_curations) AS c_u`),
        db.prepare(`SELECT activity_id, title, activity_type, aliases_json FROM dayline_activities WHERE withdrawn=0 ORDER BY activity_id`),
        db.prepare(`SELECT m.activity_id, COUNT(DISTINCT m.broadcast_key) AS cnt
          FROM dayline_activity_memberships m JOIN dayline_activities a ON a.activity_id=m.activity_id WHERE a.withdrawn=0 GROUP BY m.activity_id`),
      ]);
      const metaRow = metaRes.results?.[0] || {};
      const corpusRevision = `s${metaRow.s_v ?? 0}-a${metaRow.a_v ?? 0}-r${metaRow.r_n ?? 0}:${metaRow.r_u ?? ''}-c${metaRow.c_n ?? 0}:${metaRow.c_u ?? ''}`;
      const actCounts = new Map((memCountRes.results || []).map(r => [r.activity_id, Number(r.cnt) || 0]));
      const activities = (actRes.results || []).map(a => ({
        id: a.activity_id,
        title: a.title,
        kind: a.activity_type || 'event',
        activityType: a.activity_type,
        aliases: safeJsonParse(a.aliases_json, []),
        count: actCounts.get(a.activity_id) || 0,
      }));

      const includeRecs = ['all', 'record'].includes(kind);
      const includeVids = ['all', 'video'].includes(kind);
      const includeSums = ['all', 'summary'].includes(kind) && !videoKind && !playableOnly;
      const branches = [];
      const binds = [];

      if (includeRecs && !videoKind && !playableOnly) {
        branches.push(`SELECT 'record' AS kind,'record:'||source||':'||record_id AS key,local_date AS date,
          title,category,source,NULL AS platform,NULL AS videoId,NULL AS metadataJson,
          start_at AS startAt,end_at AS endAt,visual_json AS visualJson,details_json AS detailsJson,
          NULL AS searchFieldsJson,
          ${sort === 'views' ? RECORD_FLAT_VIEW_COUNT_SQL : '0'} AS viewCount
          FROM broadcast_records ${sort === 'views' ? RECORD_FLAT_VIEW_JOINS_SQL : ''} WHERE ended_ms<=? AND local_date>=? AND local_date<=? AND ${RECORD_NOT_WITHDRAWN_JSON_SQL} AND ${RECORD_NOT_WITHDRAWN_CURATION_SQL}`);
        binds.push(now, from, to);
      } else if (includeRecs && (videoKind || playableOnly)) {
        // Defer videoKind/playableOnly record filtering to full path only when needed
        throw new Error('FALLBACK_FULL_ARCHIVE');
      }
      if (includeVids) {
        const vodChId = String(packCtx?.pack?.streamer?.youtubeVodChannelId || '').trim();
        const mainChId = String(packCtx?.pack?.streamer?.youtubeChannelId || '').trim();
        const hasSeparateVodCh = Boolean(vodChId && vodChId !== mainChId);
        const isYtReplaySql = `(v.platform='youtube' AND COALESCE(json_extract(v.metadata_json,'$.videoKind'),v.video_kind)='youtube_full_replay')`;
        const notDisqualifiedReplaySql = `NOT (${isYtReplaySql} AND (COALESCE(json_extract(v.metadata_json,'$.playbackStatus'),v.playback_status)='members_only' OR COALESCE(json_extract(v.metadata_json,'$.membershipOnly'),0)=1${hasSeparateVodCh ? ` OR (COALESCE(v.channel_id,'')<>'' AND v.channel_id<>?)` : ''}))`;
        const notChzzkRolloverSql = `NOT (v.platform='chzzk' AND COALESCE(json_extract(v.metadata_json,'$.matchStatus'),v.match_status)='verified_broadcast' AND EXISTS(SELECT 1 FROM dayline_archive_relations r2 WHERE r2.platform=v.platform AND r2.video_id=v.video_id AND r2.relation='broadcast_replay'))`;
        branches.push(`SELECT 'video' AS kind,'video:'||v.platform||':'||v.video_id AS key,
          COALESCE(mr.min_date, CASE WHEN ${notChzzkRolloverSql} AND v.published_on>=? AND v.published_on<=? THEN v.published_on END,'') AS date,
          v.title AS title,'' AS category,NULL AS source,v.platform AS platform,v.video_id AS videoId,
          NULL AS metadataJson,NULL AS startAt,NULL AS endAt,NULL AS visualJson,NULL AS detailsJson,
          v.search_fields_json AS searchFieldsJson,
          ${sort === 'views' ? `COALESCE((SELECT o.view_count FROM dayline_video_observations o WHERE o.platform=v.platform AND o.video_id=v.video_id AND o.view_count IS NOT NULL ORDER BY (CASE WHEN o.view_count > 0 THEN 1 ELSE 0 END) DESC, o.observed_at DESC, o.source_id ASC LIMIT 1), -1)` : '0'} AS viewCount
          FROM dayline_archive_videos v
          LEFT JOIN min_rel mr ON mr.platform=v.platform AND mr.video_id=v.video_id
          WHERE COALESCE(v.playback_status,'')<>'withdrawn' AND COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)<>1
            AND ${notDisqualifiedReplaySql}
            AND ((${notChzzkRolloverSql} AND v.published_on>=? AND v.published_on<=?) OR mr.min_date IS NOT NULL OR (?='' AND ?='2099-12-31'))
            AND (?='' OR COALESCE(json_extract(v.metadata_json,'$.videoKind'),v.video_kind)=?)
            AND (?=0 OR COALESCE(json_extract(v.metadata_json,'$.playbackStatus'),v.playback_status)='playable'
              OR (v.platform='youtube' AND COALESCE(json_extract(v.metadata_json,'$.playbackStatus'),v.playback_status)='unverified'
                AND COALESCE(json_extract(v.metadata_json,'$.thumbnailUrl'),'')<>''
                AND EXISTS(SELECT 1 FROM dayline_video_observations o WHERE o.platform=v.platform AND o.video_id=v.video_id AND o.view_count IS NOT NULL)))`);
        binds.push(from, ...(hasSeparateVodCh ? [to, vodChId] : [to]), from, to, from, to, videoKind, videoKind, playableOnly ? 1 : 0);
      }
      if (includeSums) {
        branches.push(`SELECT 'summary' AS kind,'summary:'||video_no AS key,COALESCE(broadcast_date,'') AS date,
          title AS title,'' AS category,NULL AS source,NULL AS platform,video_no AS videoId,
          metadata_json AS metadataJson,NULL AS startAt,NULL AS endAt,NULL AS visualJson,NULL AS detailsJson,
          NULL AS searchFieldsJson,-1 AS viewCount FROM dayline_archive_summaries
          WHERE json_type(metadata_json,'$.lokiVersionCode')='integer'
            AND json_extract(metadata_json,'$.lokiVersionCode')>=${MIN_LOKI_VERSION_CODE}
            AND COALESCE(json_extract(metadata_json,'$.withdrawn'),0)<>1
            AND (COALESCE(broadcast_date,'')='' OR (broadcast_date>=? AND broadcast_date<=?))
            AND NOT EXISTS (SELECT 1 FROM dayline_archive_videos wv WHERE wv.platform='chzzk' AND wv.video_id=dayline_archive_summaries.video_no AND (COALESCE(wv.playback_status,'')='withdrawn' OR COALESCE(json_extract(wv.metadata_json,'$.withdrawn'),0)=1))`);
        binds.push(from, to);
      }

      if (!branches.length) {
        return { items: [], nextCursor: null, limit, corpusRevision, facets: { activities, categories: [], matchedDates: cursor ? null : [] } };
      }
      const minRelCte = includeVids
        ? `min_rel AS (SELECT platform, video_id, MIN(local_date) AS min_date FROM dayline_archive_relations WHERE relation<>'upload' AND local_date>=? AND local_date<=? GROUP BY platform, video_id), `
        : '';
      const minRelBinds = includeVids ? [from, to] : [];
      const recViewCte = sort === 'views' && includeRecs && !videoKind && !playableOnly ? RECORD_FLAT_VIEW_CTES_SQL : '';
      const fastCte = `WITH ${recViewCte}${minRelCte}archive AS MATERIALIZED (${branches.join('\nUNION ALL\n')})`;
      const fastWhere = `WHERE date>=? AND date<=?`;
      const allBinds = [...minRelBinds, ...binds];
      let pageRows;
      let dateRowsRaw = [];
      let categoryRecordsRaw = [];
      if (!cursor) {
        const pageOrder = sort === 'views'
          ? `viewCount DESC, (date='') ASC, date DESC, key ASC`
          : `(date='') ASC, date ${dateDirection}, key ASC`;
        const combinedStmt = db.prepare(`${fastCte},
          page AS (SELECT * FROM archive ${fastWhere} ORDER BY ${pageOrder} LIMIT ?),
          dates AS (
            SELECT date, COUNT(*) AS count, SUM(CASE WHEN kind='record' THEN 1 ELSE 0 END) AS recordCount,
              MIN(CASE WHEN kind='record' THEN '0:'||title ELSE '1:'||title END) AS sampleTagged
            FROM archive ${fastWhere} AND date<>'' GROUP BY date
          )
          SELECT * FROM (
            SELECT page.*, NULL AS count, NULL AS recordCount, NULL AS sampleTagged FROM page
            UNION ALL
            SELECT NULL, NULL, date, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              count, recordCount, sampleTagged FROM dates
          ) ORDER BY count IS NOT NULL, CASE WHEN count IS NOT NULL THEN date END, ${pageOrder}`)
          .bind(...allBinds, from, to, limit + 1, from, to);
        const stmts = [combinedStmt];
        if (includeRecs && !videoKind && !playableOnly) {
          stmts.push(db.prepare(`SELECT category, details_json, visual_json FROM broadcast_records WHERE ended_ms<=? AND local_date>=? AND local_date<=? AND ${RECORD_NOT_WITHDRAWN_JSON_SQL} AND ${RECORD_NOT_WITHDRAWN_CURATION_SQL}`).bind(now, from, to));
        }
        const batchOut = await runBatchStatements(db, stmts);
        const combinedResults = batchOut[0].results || [];
        pageRows = combinedResults.filter(row => row.count === null);
        dateRowsRaw = combinedResults.filter(row => row.count !== null);
        categoryRecordsRaw = batchOut[1]?.results || [];
      } else {
        const pageStmt = sort === 'views'
          ? db.prepare(`${fastCte} SELECT * FROM archive ${fastWhere}
              AND (?='' OR viewCount < ? OR (viewCount = ? AND ((date='')>(?='') OR ((date='')=(?='') AND (date < ? OR (date = ? AND key > ?))))))
              ORDER BY viewCount DESC, (date='') ASC, date DESC, key ASC LIMIT ?`)
              .bind(...allBinds, from, to, cursor?.key || '', cursor?.views ?? -1, cursor?.views ?? -1, cursorDate, cursorDate, cursorDate, cursorDate, cursor?.key || '', limit + 1)
          : db.prepare(`${fastCte} SELECT * FROM archive ${fastWhere}
              AND (?='' OR (date='')>(?='') OR ((date='')=(?='') AND (date${dateComparison}? OR (date=? AND key>?))))
              ORDER BY (date='') ASC,date ${dateDirection},key ASC LIMIT ?`)
              .bind(...allBinds, from, to, cursor?.key || '', cursorDate, cursorDate, cursorDate, cursorDate, cursor?.key || '', limit + 1);
        const [pageOut] = await runBatchStatements(db, [pageStmt]);
        pageRows = pageOut.results || [];
      }
      const selected = pageRows.slice(0, limit);
      const selectedVideos = selected.filter(r => r.kind === 'video');
      const selectedRecords = selected.filter(r => r.kind === 'record');

      // Hydrate only the <= 30 returned items sequentially so single-connection SQLite drivers never overlap transactions!
      const rawVideoMetadata = await lookup(db, selectedVideos.map(r => ({ platform: r.platform, videoId: r.videoId })));
      const colStatusByKey = new Map();
      if (selectedVideos.length) {
        const colRows = await db.prepare(`SELECT v.platform, v.video_id, v.video_kind, v.playback_status, v.match_status
          FROM json_each(?) j
          JOIN dayline_archive_videos v
            ON v.platform = json_extract(j.value, '$.p')
           AND v.video_id = json_extract(j.value, '$.i')`)
          .bind(JSON.stringify(selectedVideos.map(r => ({ p: r.platform, i: r.videoId })))).all();
        for (const cr of colRows.results || []) {
          colStatusByKey.set(`${cr.platform}:${cr.video_id}`, cr);
        }
      }
      const mergedVideoMetadata = rawVideoMetadata.map((v, idx) => {
        if (!v) return v;
        const sel = selectedVideos[idx];
        const col = sel ? colStatusByKey.get(`${sel.platform}:${sel.videoId}`) : null;
        return {
          ...v,
          ...(v.videoKind === undefined && col?.video_kind && col.video_kind !== 'unknown' ? { videoKind: col.video_kind } : {}),
          ...(v.playbackStatus === undefined && col?.playback_status ? { playbackStatus: col.playback_status } : {}),
          ...(v.matchStatus === undefined && col?.match_status && col.match_status !== 'unmatched' ? { matchStatus: col.match_status } : {}),
        };
      });
      const unverifiedYtIds = [...new Set(mergedVideoMetadata.filter(v => v && v.platform === 'youtube' && (v.playbackStatus || 'unverified') === 'unverified' && v.thumbnailUrl).map(v => v.videoId))];
      let observedYtIds = new Set();
      if (unverifiedYtIds.length) {
        try {
          const obsRes = await db.prepare(
            `SELECT j.value AS video_id FROM json_each(?) j
             WHERE EXISTS (SELECT 1 FROM dayline_video_observations o WHERE o.platform='youtube' AND o.video_id=j.value AND o.view_count IS NOT NULL)`
          ).bind(JSON.stringify(unverifiedYtIds)).all();
          observedYtIds = new Set((obsRes.results || []).map(r => r.video_id));
        } catch { /* pre-0017 schema may lack dayline_video_observations */ }
      }
      const videoMetadata = mergedVideoMetadata.map(v => (
        v && v.platform === 'youtube' && (v.playbackStatus || 'unverified') === 'unverified' && v.thumbnailUrl && observedYtIds.has(v.videoId)
      ) ? { ...v, playbackStatus: 'playable' } : v);
      let recCurationsRes = null;
      const withdrawnKeys = new Set();
      const withdrawnUrls = new Set();
      if (selectedRecords.length) {
        const candKeys = new Set();
        const recDates = new Set();
        const vodIds = new Set();
        const candVideoMap = new Map();
        let hasCustomWithdrawnUrl = false;
        const addCandVideo = (p, i) => {
          if (p && i) candVideoMap.set(`${p}:${i}`, { p, i });
        };
        const inspectUrlForWithdrawn = (rawUrl) => {
          if (typeof rawUrl !== 'string' || !rawUrl) return;
          const chzMatch = /^https:\/\/chzzk\.naver\.com\/video\/([1-9]\d*)(?:[?#]|$)/.exec(rawUrl);
          if (chzMatch) { addCandVideo('chzzk', chzMatch[1]); return; }
          const ytId = youtubeVideoIdFromUrl(rawUrl);
          if (ytId) { addCandVideo('youtube', ytId); return; }
          hasCustomWithdrawnUrl = true;
        };
        for (const rr of selectedRecords) {
          const det = safeJsonParse(rr.detailsJson, {});
          candKeys.add(rr.key);
          if (det.broadcastId) candKeys.add(det.broadcastId);
          if (rr.date) recDates.add(rr.date);
          for (const l of det.links || []) {
            if (!l) continue;
            inspectUrlForWithdrawn(l.url);
            const vid = l.relation !== 'upload' ? chzzkVodIdFromUrl(l.url) : null;
            if (vid) { candKeys.add('chzzk:' + vid); vodIds.add(vid); }
          }
        }
        for (const ck of candKeys) {
          const m = /^chzzk:([1-9]\d*)$/.exec(ck);
          if (m) addCandVideo('chzzk', m[1]);
        }
        recCurationsRes = await runBatchStatements(db, [
          db.prepare(`SELECT broadcast_key, is_key, curation_source, role_label, display_title, what_happened, why_watch,
            scenes_json, game_chapters_json, manager_locked, updated_at FROM dayline_curations
            WHERE withdrawn=0 AND broadcast_key IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...candKeys])),
          db.prepare(`SELECT m.activity_id, m.broadcast_key, m.local_date, m.participation_role, m.is_actual_participation,
            a.title AS activity_title, a.activity_type FROM dayline_activity_memberships m
            JOIN dayline_activities a ON a.activity_id=m.activity_id WHERE a.withdrawn=0 AND m.broadcast_key IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...candKeys])),
          db.prepare(`SELECT interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id,
            edit_start_sec, edit_end_sec, source_start_sec, source_end_sec, attribution_tier, assembly_revision
            FROM dayline_vodmatch_intervals WHERE status='verified' AND attribution_tier<>'held_media_mismatch'
            AND (broadcast_id IN (SELECT value FROM json_each(?)) OR (source_platform='chzzk' AND source_video_id IN (SELECT value FROM json_each(?))))`)
            .bind(JSON.stringify([...candKeys]), JSON.stringify([...vodIds])),
          db.prepare(`WITH rel_keys AS (
              SELECT DISTINCT r.platform, r.video_id
              FROM json_each(?) d
              JOIN dayline_archive_relations r
                ON r.local_date = d.value AND r.relation <> 'upload'
            )
            SELECT v.platform, v.video_id, v.title, v.published_on, v.metadata_json, v.search_fields_json, v.video_kind, v.playback_status, v.match_status
            FROM rel_keys k
            JOIN dayline_archive_videos v ON v.platform = k.platform AND v.video_id = k.video_id
            WHERE COALESCE(v.playback_status,'')<>'withdrawn' AND COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)<>1`)
            .bind(JSON.stringify([...recDates])),
        ]);
        for (const c of recCurationsRes[0].results || []) {
          for (const s of safeJsonParse(c.scenes_json, [])) {
            if (!s) continue;
            if (s.originalVodId) addCandVideo('chzzk', String(s.originalVodId));
            if (s.editVideoId) addCandVideo('youtube', String(s.editVideoId));
            inspectUrlForWithdrawn(s.url);
          }
          for (const ch of safeJsonParse(c.game_chapters_json, [])) {
            if (ch?.originalVodId) addCandVideo('chzzk', String(ch.originalVodId));
          }
        }
        for (const i of recCurationsRes[2].results || []) {
          if (i.edit_video_id) addCandVideo('youtube', i.edit_video_id);
          if (i.source_platform && i.source_video_id) addCandVideo(i.source_platform, i.source_video_id);
        }
        let withdrawnRows = [];
        if (hasCustomWithdrawnUrl) {
          const withdrawnRes = await db.prepare(`SELECT platform, video_id, metadata_json FROM dayline_archive_videos
              WHERE playback_status='withdrawn' OR COALESCE(json_extract(metadata_json,'$.withdrawn'),0)=1`).all();
          withdrawnRows = withdrawnRes.results || [];
        } else if (candVideoMap.size > 0) {
          const withdrawnRes = await db.prepare(`SELECT v.platform, v.video_id, v.metadata_json
              FROM json_each(?) j
              JOIN dayline_archive_videos v
                ON v.platform = json_extract(j.value, '$.p')
               AND v.video_id = json_extract(j.value, '$.i')
              WHERE v.playback_status='withdrawn' OR COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)=1`)
              .bind(JSON.stringify([...candVideoMap.values()])).all();
          withdrawnRows = withdrawnRes.results || [];
        }
        for (const w of withdrawnRows) {
          const wm = safeJsonParse(w.metadata_json, {});
          const dk = `${w.platform}:${w.video_id}`;
          withdrawnKeys.add(dk);
          withdrawnUrls.add(w.platform === 'youtube' ? `https://www.youtube.com/watch?v=${w.video_id}` : `https://chzzk.naver.com/video/${w.video_id}`);
          if (wm.url) withdrawnUrls.add(wm.url);
        }
      }

      const categoryCounts = new Map();
      let matchedDates = null;
      if (!cursor) {
        for (const cr of categoryRecordsRaw) {
          const det = safeJsonParse(cr.details_json, {});
          const vis = safeJsonParse(cr.visual_json, {});
          const cats = [...new Set([cr.category, vis.displayName, ...(det.changes || []).map(c => c?.category)].map(c => packCtx.engine.canonicalCategory(c || '')).filter(Boolean))];
          for (const cat of cats) categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
        }
        matchedDates = mapMatchedDates(dateRowsRaw, null, options);
      }

      // Build lightweight miniCtx for only the selected page's records
      let miniCtx = null;
      if (recCurationsRes) {
        const curMap = new Map((recCurationsRes[0].results || []).map(c => [c.broadcast_key, {
          broadcastKey: c.broadcast_key, isKey: c.is_key === 1, curationSource: c.curation_source,
          roleLabel: c.role_label || '', displayTitle: c.display_title || '', whatHappened: c.what_happened || '',
          whyWatch: c.why_watch || '', scenes: safeJsonParse(c.scenes_json, []),
          gameChapters: safeJsonParse(c.game_chapters_json, []), managerLocked: c.manager_locked === 1, updatedAt: c.updated_at || '',
        }]));
        const memMap = new Map();
        for (const m of recCurationsRes[1].results || []) {
          if (!memMap.has(m.broadcast_key)) memMap.set(m.broadcast_key, []);
          memMap.get(m.broadcast_key).push({
            activityId: m.activity_id, title: m.activity_title, activityType: m.activity_type,
            localDate: m.local_date, participationRole: m.participation_role, isActualParticipation: m.is_actual_participation === 1,
          });
        }
        const ivs = recCurationsRes[2].results || [];
        const relVids = recCurationsRes[3].results || [];
        const relRowsForVids = relVids.length
          ? (await db.prepare(`SELECT r.platform, r.video_id, r.local_date, r.relation, r.source_url, r.evidence
              FROM json_each(?) j
              JOIN dayline_archive_relations r
                ON r.platform = json_extract(j.value, '$.platform')
               AND r.video_id = json_extract(j.value, '$.videoId')
              ORDER BY r.local_date, r.relation`)
              .bind(JSON.stringify(relVids.map(rv => ({ platform: rv.platform, videoId: rv.video_id })))).all()).results || []
          : [];
        const relByVid = new Map();
        for (const r of relRowsForVids) {
          if (r.platform === 'youtube' && r.relation === 'broadcast_edit' && (packCtx.rejectedFalseEditRelations[r.video_id] || []).includes(r.local_date)) continue;
          const vk = `${r.platform}:${r.video_id}`;
          if (!relByVid.has(vk)) relByVid.set(vk, []);
          relByVid.get(vk).push(r);
        }
        const videosByKey = new Map();
        const videosByUrl = new Map();
        const videosByStartMs = new Map();
        const youtubeByRelationDate = new Map();
        for (const v of relVids) {
          const vk = `${v.platform}:${v.video_id}`;
          const base = storedVideo(v, relByVid.get(vk) || []);
          const obj = { key: vk, ...publicVideo(base), videoKind: base.videoKind || v.video_kind || 'unknown', playbackStatus: base.playbackStatus || v.playback_status || 'unverified', matchStatus: base.matchStatus || v.match_status || 'unmatched' };
          videosByKey.set(vk, obj);
          videosByUrl.set(obj.url, obj);
          if (v.platform === 'youtube' && obj.matchStatus !== 'held' && !isDisqualifiedYoutubeFullReplay(obj, packCtx)) {
            for (const rel of obj.relations || []) {
              if (rel.relation !== 'broadcast_replay' && rel.relation !== 'broadcast_edit') continue;
              const d = rel.local_date || rel.date;
              if (!youtubeByRelationDate.has(d)) youtubeByRelationDate.set(d, []);
              youtubeByRelationDate.get(d).push(obj);
            }
          }
          const sMs = obj.broadcastStartAt ? Date.parse(obj.broadcastStartAt) : NaN;
          if (Number.isFinite(sMs)) {
            if (!videosByStartMs.has(sMs)) videosByStartMs.set(sMs, []);
            videosByStartMs.get(sMs).push(obj);
          }
        }
        const intervalsByEditVideoId = new Map();
        for (const i of ivs) {
          if (!intervalsByEditVideoId.has(i.edit_video_id)) intervalsByEditVideoId.set(i.edit_video_id, []);
          intervalsByEditVideoId.get(i.edit_video_id).push(i);
        }
        miniCtx = {
          packCtx,
          curationsByKey: curMap, membershipsByKey: memMap, intervals: ivs, intervalsByEditVideoId,
          videosByKey, videosByUrl, videosByStartMs, youtubeByRelationDate,
          withdrawnKeys, withdrawnUrls, recordRowsByDate: new Map(),
        };
      }

      let videoIndex = 0;
      const items = selected.map(row => {
        if (row.kind === 'video') {
          const meta = videoMetadata[videoIndex++];
          return {
            kind: row.kind, key: row.key, date: row.date || null,
            video: publicVideo({ ...meta, searchFields: meta?.searchFields || safeJsonParse(row.searchFieldsJson, ['videoId', 'title']) }),
          };
        }
        if (row.kind === 'summary') {
          return { kind: row.kind, key: row.key, date: row.date || null, summary: publicSummary(JSON.parse(row.metadataJson)) };
        }
        const details = safeJsonParse(row.detailsJson, {});
        const visual = safeJsonParse(row.visualJson, {});
        const enrichment = miniCtx
          ? enrichRecordContext({ source: row.source, id: row.key.split(':').slice(2).join(':'), date: row.date, startAt: row.startAt, endAt: row.endAt, title: row.title, category: row.category, visual, ...details }, miniCtx, options)
          : null;
        return attachEnrichment({
          kind: row.kind, key: row.key, date: row.date, source: row.source, title: row.title, category: row.category,
          startAt: row.startAt, endAt: row.endAt, visual, changes: details.changes || [],
          links: filterActiveLinks(details.links || [], { withdrawnKeys, withdrawnUrls }),
        }, enrichment, packCtx);
      });
      const last = selected.at(-1);
      const nextCursor = pageRows.length > limit
        ? btoa(JSON.stringify({
            date: last.date,
            key: last.key,
            query: queryHash,
            ...(sort === 'views' ? { views: Number(last.viewCount ?? -1) } : {}),
          })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        : null;
      return { items, nextCursor, limit, corpusRevision, facets: { activities, categories: buildCategoryFacets(categoryCounts, packCtx), matchedDates } };
    } catch (error) {
      if (String(error?.message || '') !== 'FALLBACK_FULL_ARCHIVE' && !/no such table|no such column/i.test(String(error?.message || ''))) {
        throw error;
      }
      // Fall through cleanly to the legacy full path on old fixture schemas or special filters
    }
  }

  const includesRecords = ['all', 'record'].includes(kind);
  const needsRecordFilterContext = Boolean(activity || category || keyOnly || hasScenes);
  const hasRecordFilters = includesRecords && Boolean(category || activity || videoKind || keyOnly || hasScenes || playableOnly);
  const nonRecordRestricted = Boolean(activity || keyOnly || hasScenes);
  const ctx = await loadDiscoveryContext(db, { includeRecords: includesRecords || needsRecordFilterContext, now, packCtx });
  const { enrichmentByKey, categoryCounts, recordLinkedVideoKeys, allowedRecordVideoKeys, recordCategoriesByVideoKey, dateSampleFallback, allowedRecordKeys } =
    (includesRecords || needsRecordFilterContext)
      ? collectRecordFilterState(ctx, options, from, to)
      : { enrichmentByKey: new Map(), categoryCounts: new Map(), recordLinkedVideoKeys: new Set(), allowedRecordVideoKeys: new Set(), recordCategoriesByVideoKey: new Map(), dateSampleFallback: new Map(), allowedRecordKeys: null };

  const { matchingVideoKeys: matchingCategoryVideos, hasScopedVideoFilter } =
    resolveScopedVideoFilter(ctx, allowedRecordVideoKeys, recordLinkedVideoKeys, { category, activity }, recordCategoriesByVideoKey);
  const includeStandaloneSummaries = ['all', 'summary'].includes(kind) && !nonRecordRestricted && !videoKind && !playableOnly;
  const matchingCategorySummaries = category && includeStandaloneSummaries ? await findCategorySummaryIds(db, options, packCtx) : [];

  const qTerms = buildSearchTerms(q, packCtx);
  const qTermsJson = JSON.stringify(qTerms);
  const vSearchCol = ctx.hasDiscovery0017 ? 'v.search_text' : "json_extract(v.metadata_json,'$.searchText')";
  const vFieldsCol = ctx.hasDiscovery0017 ? 'v.search_fields_json' : '\'["videoId","title"]\'';
  const vKindCol = ctx.hasDiscovery0017 ? 'v.video_kind' : "COALESCE(json_extract(v.metadata_json,'$.videoKind'),'unknown')";
  const vPlaybackCol = ctx.hasDiscovery0017 ? 'v.playback_status' : "COALESCE(json_extract(v.metadata_json,'$.playbackStatus'),'unverified')";
  const vMatchCol = ctx.hasDiscovery0017 ? 'v.match_status' : "COALESCE(json_extract(v.metadata_json,'$.matchStatus'),'unmatched')";
  // SQL fragments are fixed constants; unknown dates stay in the final bucket in either direction.
  const dateDirection = sort === 'oldest' ? 'ASC' : 'DESC', dateComparison = sort === 'oldest' ? '>' : '<';
  const cursorDate = cursor?.date || '';
  const flatArchiveCte = `WITH ${sort === 'views' ? RECORD_FLAT_VIEW_CTES_SQL : ''}archive AS (
    SELECT 'record' AS kind,'record:'||source||':'||record_id AS key,local_date AS date,
      title,category,source,NULL AS platform,NULL AS videoId,NULL AS metadataJson,
      start_at AS startAt,end_at AS endAt,visual_json AS visualJson,details_json AS detailsJson,
      title||' '||category||' '||COALESCE(json_extract(visual_json,'$.displayName'),'')||' '||COALESCE(json_extract(details_json,'$.changes'),'') AS searchText,
      NULL AS rawSearchText,NULL AS searchFieldsJson,
      ${sort === 'views' ? RECORD_FLAT_VIEW_COUNT_SQL : '0'} AS viewCount
      FROM broadcast_records ${sort === 'views' ? RECORD_FLAT_VIEW_JOINS_SQL : ''} WHERE ended_ms<=?
        AND ${RECORD_NOT_WITHDRAWN_JSON_SQL}
        ${ctx.hasDiscovery0017 ? `AND ${RECORD_NOT_WITHDRAWN_CURATION_SQL}` : ''}
        AND (?=0 OR ('record:'||source||':'||record_id) IN (SELECT value FROM json_each(?)))
    UNION ALL
    SELECT 'video','video:'||v.platform||':'||v.video_id,
      COALESCE((SELECT MIN(local_date) FROM dayline_archive_relations r WHERE r.platform=v.platform AND r.video_id=v.video_id AND r.relation<>'upload' AND r.local_date>=? AND r.local_date<=?),
        CASE WHEN NOT (
          v.platform='chzzk' AND COALESCE(json_extract(v.metadata_json,'$.matchStatus'),${vMatchCol})='verified_broadcast'
          AND EXISTS(SELECT 1 FROM dayline_archive_relations r2 WHERE r2.platform=v.platform AND r2.video_id=v.video_id AND r2.relation='broadcast_replay')
        ) AND v.published_on>=? AND v.published_on<=? THEN v.published_on END,''),
      v.title,'',NULL,v.platform,v.video_id,v.metadata_json,NULL,NULL,NULL,NULL,
      v.video_id||' '||v.title||' '||COALESCE(${vSearchCol},''),COALESCE(${vSearchCol},''),${vFieldsCol},
      ${sort === 'views' ? `COALESCE((SELECT o.view_count FROM dayline_video_observations o WHERE o.platform=v.platform AND o.video_id=v.video_id AND o.view_count IS NOT NULL ORDER BY (CASE WHEN o.view_count > 0 THEN 1 ELSE 0 END) DESC, o.observed_at DESC, o.source_id ASC LIMIT 1), -1)` : '0'} AS viewCount
      FROM dayline_archive_videos v
      WHERE COALESCE(${vPlaybackCol},'')<>'withdrawn' AND COALESCE(json_extract(v.metadata_json,'$.withdrawn'),0)<>1
        AND NOT (
          v.platform='youtube'
          AND COALESCE(json_extract(v.metadata_json,'$.videoKind'),${vKindCol})='youtube_full_replay'
          AND (
            COALESCE(json_extract(v.metadata_json,'$.playbackStatus'),${vPlaybackCol})='members_only'
            OR COALESCE(json_extract(v.metadata_json,'$.membershipOnly'),0)=1
            ${ctx.hasDiscovery0017 && packCtx?.pack?.streamer?.youtubeVodChannelId && packCtx.pack.streamer.youtubeVodChannelId !== packCtx.pack.streamer.youtubeChannelId
              ? `OR (COALESCE(v.channel_id,'')<>'' AND v.channel_id<>'${String(packCtx.pack.streamer.youtubeVodChannelId).replace(/'/g, "''")}')`
              : ''}
          )
        )
        AND (?=0 OR (v.platform||':'||v.video_id) IN (SELECT value FROM json_each(?)))
        AND (?='' OR COALESCE(json_extract(v.metadata_json,'$.videoKind'),${vKindCol})=?)
        AND (?=0 OR COALESCE(json_extract(v.metadata_json,'$.playbackStatus'),${vPlaybackCol})='playable'
          OR (v.platform='youtube' AND COALESCE(json_extract(v.metadata_json,'$.playbackStatus'),${vPlaybackCol})='unverified'
            AND COALESCE(json_extract(v.metadata_json,'$.thumbnailUrl'),'')<>''
            AND ${ctx.hasDiscovery0017 ? 'EXISTS(SELECT 1 FROM dayline_video_observations o WHERE o.platform=v.platform AND o.video_id=v.video_id AND o.view_count IS NOT NULL)' : '0=1'}))
        AND (?='' OR (v.platform||':'||v.video_id) IN (SELECT value FROM json_each(?)))
    UNION ALL
    SELECT 'summary','summary:'||video_no,COALESCE(broadcast_date,''),title,'',NULL,NULL,video_no,
      metadata_json,NULL,NULL,NULL,NULL,video_no||' '||title||' '||COALESCE(json_extract(metadata_json,'$.searchText'),''),NULL,NULL,-1 AS viewCount FROM dayline_archive_summaries
      WHERE json_type(metadata_json,'$.lokiVersionCode')='integer'
        AND json_extract(metadata_json,'$.lokiVersionCode')>=${MIN_LOKI_VERSION_CODE}
        AND COALESCE(json_extract(metadata_json,'$.withdrawn'),0)<>1
        AND NOT EXISTS (SELECT 1 FROM dayline_archive_videos wv WHERE wv.platform='chzzk' AND wv.video_id=dayline_archive_summaries.video_no AND (COALESCE(${ctx.hasDiscovery0017 ? 'wv.playback_status' : "json_extract(wv.metadata_json,'$.playbackStatus')"},'')='withdrawn' OR COALESCE(json_extract(wv.metadata_json,'$.withdrawn'),0)=1))
        AND ?=1 AND (?='' OR video_no IN (SELECT value FROM json_each(?)))
    )`;
  const flatWhereSql = `WHERE (?='all' OR kind=?) AND date>=? AND date<=?
      AND (?='' OR EXISTS(SELECT 1 FROM json_each(?) qt WHERE instr(lower(searchText),lower(qt.value))>0))
      AND (?=0 OR ?<>'' OR kind='summary'
        OR (kind='video' AND COALESCE(json_extract(metadataJson,'$.videoKind'),'unknown') NOT IN ('chzzk_vod','youtube_full_replay'))
        OR (kind='video' AND COALESCE(json_extract(metadataJson,'$.durationSeconds'),0)=0)
        OR (kind='video' AND json_extract(metadataJson,'$.durationSeconds')>=600)
        OR (kind='record' AND ((julianday(endAt)-julianday(startAt))*86400<=0 OR (julianday(endAt)-julianday(startAt))*86400>=600)))`;
  const flatBinds = [
    now, hasRecordFilters ? 1 : 0, JSON.stringify(allowedRecordKeys || []),
    from, to, from, to,
    nonRecordRestricted && activity && kind === 'record' ? 1 : 0, JSON.stringify([...allowedRecordVideoKeys]),
    videoKind, videoKind, playableOnly ? 1 : 0, hasScopedVideoFilter ? '1' : '', JSON.stringify(matchingCategoryVideos),
    includeStandaloneSummaries ? 1 : 0, category, JSON.stringify(matchingCategorySummaries),
    kind, kind, from, to, q, qTermsJson, excludeShort ? 1 : 0, q
  ];
  const rows = sort === 'views'
    ? await db.prepare(`${flatArchiveCte} SELECT * FROM archive ${flatWhereSql}
        AND (?='' OR viewCount < ? OR (viewCount = ? AND ((date='')>(?='') OR ((date='')=(?='') AND (date < ? OR (date = ? AND key > ?))))))
        ORDER BY viewCount DESC, (date='') ASC, date DESC, key ASC LIMIT ?`)
        .bind(...flatBinds, cursor?.key || '', cursor?.views ?? -1, cursor?.views ?? -1, cursorDate, cursorDate, cursorDate, cursorDate, cursor?.key || '', limit + 1)
        .all()
    : await db.prepare(`${flatArchiveCte} SELECT * FROM archive ${flatWhereSql}
        AND (?='' OR (date='')>(?='') OR ((date='')=(?='') AND (date${dateComparison}? OR (date=? AND key>?))))
        ORDER BY (date='') ASC,date ${dateDirection},key ASC LIMIT ?`)
        .bind(...flatBinds, cursor?.key || '', cursorDate, cursorDate, cursorDate, cursorDate, cursor?.key || '', limit + 1)
        .all();
  let matchedDates = null;
  if (!cursor) {
    const dateRows = await db.prepare(`${flatArchiveCte}
      SELECT date,
        COUNT(*) AS count,
        SUM(CASE WHEN kind='record' THEN 1 ELSE 0 END) AS recordCount,
        MIN(CASE WHEN kind='record' THEN '0:'||title ELSE '1:'||title END) AS sampleTagged
      FROM archive ${flatWhereSql} AND date<>''
      GROUP BY date ORDER BY date ASC`)
      .bind(...flatBinds)
      .all();
    matchedDates = mapMatchedDates(dateRows.results, dateSampleFallback, options);
  }
  const selected = rows.results.slice(0, limit), videoRows = selected.filter(row => row.kind === 'video');
  const videoMetadata = await lookup(db, videoRows.map(row => ({ platform: row.platform, videoId: row.videoId })));
  let videoIndex = 0;
  const items = selected.map(row => {
    if (row.kind === 'video') {
      const meta = videoMetadata[videoIndex++];
      const ctxVideo = ctx.videosByKey.get(row.platform + ':' + row.videoId);
      const video = publicVideo({
        ...meta,
        searchFields: meta?.searchFields || ctxVideo?.searchFields || safeJsonParse(row.searchFieldsJson, ['videoId', 'title']),
        videoKind: meta?.videoKind || ctxVideo?.videoKind || 'unknown',
        playbackStatus: (meta?.playbackStatus && meta.playbackStatus !== 'unverified') ? meta.playbackStatus : (ctxVideo?.playbackStatus || 'unverified'),
        matchStatus: meta?.matchStatus || ctxVideo?.matchStatus || 'unmatched'
      });
      return { kind: row.kind, key: row.key, date: row.date || null, video };
    }
    if (row.kind === 'summary') {
      return { kind: row.kind, key: row.key, date: row.date || null, summary: publicSummary(JSON.parse(row.metadataJson)) };
    }
    const baseItem = {
      kind: row.kind, key: row.key, date: row.date, source: row.source, title: row.title, category: row.category,
      startAt: row.startAt, endAt: row.endAt, visual: JSON.parse(row.visualJson),
      changes: JSON.parse(row.detailsJson).changes || [], links: filterActiveLinks(JSON.parse(row.detailsJson).links || [], ctx)
    };
    return attachEnrichment(baseItem, enrichmentByKey.get(row.key), packCtx);
  });
  if (q) selected.forEach((row, index) => {
    if (row.kind === 'video') {
      const video = items[index].video;
      items[index].match = videoMatchDetails(row.title, row.rawSearchText, video?.searchFields, qTerms, video?.url);
    } else if (row.kind === 'summary') {
      const summary = JSON.parse(row.metadataJson);
      const summaryBody = findMatchedTerm(summary.title, qTerms).index !== -1 ? summary.title : summary.searchText || '';
      items[index].match = { source: 'summary', text: excerpt(summaryBody, qTerms), sourceUrl: summary.url };
    } else if (row.kind === 'record') {
      const textSource = findMatchedTerm(row.title, qTerms).index !== -1 ? row.title : row.searchText || '';
      items[index].match = { source: 'record', text: excerpt(textSource, qTerms) };
    }
  });
  const last = selected.at(-1);
  const nextCursor = rows.results.length > limit
    ? btoa(JSON.stringify({
        date: last.date,
        key: last.key,
        query: queryHash,
        ...(sort === 'views' ? { views: Number(last.viewCount ?? -1) } : {}),
      })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null;
  return { items, nextCursor, limit, corpusRevision: ctx.corpusRevision, facets: { activities: ctx.activities, categories: buildCategoryFacets(categoryCounts, packCtx), matchedDates } };
}

export async function publicArchiveMonth(db, params, opts = {}) {
  const packCtx = resolveArchivePackContext(opts?.channelPack);
  for (const key of params.keys()) {
    if (key !== 'month' || params.getAll('month').length !== 1) invalid('QUERY');
  }
  const month = String(params.get('month') || '').trim();
  if (!/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month)) invalid('QUERY');
  const [yearNum, monthNum] = month.split('-').map(Number);
  const lastDay = String(new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate()).padStart(2, '0');
  const from = `${month}-01`;
  const to = `${month}-${lastDay}`;

  const monthVideoKeys = `WITH month_video_keys AS (
    SELECT v.platform, v.video_id FROM dayline_archive_videos v
    WHERE v.published_on >= ? AND v.published_on <= ?
      AND NOT (
        v.platform = 'chzzk' AND v.match_status = 'verified_broadcast'
        AND EXISTS (SELECT 1 FROM dayline_archive_relations r
          WHERE r.platform=v.platform AND r.video_id=v.video_id AND r.relation='broadcast_replay')
      )
    UNION
    SELECT r.platform, r.video_id FROM dayline_archive_relations r
    WHERE r.local_date >= ? AND r.local_date <= ? AND r.relation <> 'upload'
  )`;
  const monthBinds = [from, to, from, to];
  let vidRows = [];
  let relRows = [];
  let sumRows = [];
  try {
    const [vidRes, relRes, sumRes] = await runBatchStatements(db, [
      db.prepare(`${monthVideoKeys}
        SELECT v.platform, v.video_id, v.title, v.published_on, v.metadata_json,
          v.search_fields_json, v.video_kind, v.playback_status, v.match_status,
          EXISTS(SELECT 1 FROM dayline_video_observations o WHERE o.platform=v.platform AND o.video_id=v.video_id AND o.view_count IS NOT NULL) AS has_obs
        FROM month_video_keys k JOIN dayline_archive_videos v ON v.platform=k.platform AND v.video_id=k.video_id
        WHERE COALESCE(v.playback_status, '') <> 'withdrawn'
          AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1
        ORDER BY v.published_on DESC, v.platform ASC, v.video_id ASC`)
        .bind(...monthBinds),
      db.prepare(`${monthVideoKeys}
        SELECT r.platform, r.video_id, r.local_date, r.relation, r.source_url, r.evidence
        FROM month_video_keys k JOIN dayline_archive_relations r ON r.platform=k.platform AND r.video_id=k.video_id
        ORDER BY r.local_date, r.relation`)
        .bind(...monthBinds),
      db.prepare(`SELECT s.video_no, s.metadata_json FROM dayline_archive_summaries s
        WHERE s.broadcast_date >= ? AND s.broadcast_date <= ?
          AND json_type(s.metadata_json, '$.lokiVersionCode') = 'integer'
          AND json_extract(s.metadata_json, '$.lokiVersionCode') >= ${MIN_LOKI_VERSION_CODE}
          AND COALESCE(json_extract(s.metadata_json, '$.withdrawn'), 0) <> 1
          AND NOT EXISTS (SELECT 1 FROM dayline_archive_videos wv WHERE wv.platform='chzzk' AND wv.video_id=s.video_no
            AND (COALESCE(wv.playback_status, '')='withdrawn' OR COALESCE(json_extract(wv.metadata_json, '$.withdrawn'), 0)=1))
        ORDER BY s.broadcast_date DESC, s.video_no ASC`)
        .bind(from, to),
    ]);
    vidRows = vidRes.results || [];
    relRows = relRes.results || [];
    sumRows = sumRes.results || [];
  } catch (error) {
    if (!/no such table|no such column/i.test(String(error?.message || ''))) throw error;
    const [vidRes, relRes, sumRes] = await runBatchStatements(db, [
      db.prepare(`SELECT platform, video_id, title, published_on, metadata_json,
          '["videoId","title"]' AS search_fields_json,
          COALESCE(json_extract(metadata_json, '$.videoKind'), 'unknown') AS video_kind,
          COALESCE(json_extract(metadata_json, '$.playbackStatus'), 'unverified') AS playback_status,
          COALESCE(json_extract(metadata_json, '$.matchStatus'), 'unmatched') AS match_status,
          0 AS has_obs
        FROM dayline_archive_videos v
        WHERE COALESCE(json_extract(v.metadata_json, '$.playbackStatus'), '') <> 'withdrawn'
          AND COALESCE(json_extract(v.metadata_json, '$.withdrawn'), 0) <> 1
          AND (
            EXISTS (SELECT 1 FROM dayline_archive_relations r
              WHERE r.platform=v.platform AND r.video_id=v.video_id AND r.relation<>'upload' AND r.local_date >= ? AND r.local_date <= ?)
            OR (
              NOT (
                v.platform = 'chzzk' AND COALESCE(json_extract(v.metadata_json, '$.matchStatus'), '') = 'verified_broadcast'
                AND EXISTS (SELECT 1 FROM dayline_archive_relations r2
                  WHERE r2.platform=v.platform AND r2.video_id=v.video_id AND r2.relation='broadcast_replay')
              )
              AND v.published_on >= ? AND v.published_on <= ?
            )
          )`)
        .bind(from, to, from, to),
      db.prepare(`SELECT r.platform, r.video_id, r.local_date, r.relation, r.source_url, r.evidence
        FROM dayline_archive_relations r
        WHERE (r.local_date >= ? AND r.local_date <= ?)
          OR EXISTS (SELECT 1 FROM dayline_archive_videos v
            WHERE v.platform=r.platform AND v.video_id=r.video_id
              AND (
                (v.published_on >= ? AND v.published_on <= ?)
                OR EXISTS (SELECT 1 FROM dayline_archive_relations rx
                  WHERE rx.platform=v.platform AND rx.video_id=v.video_id AND rx.relation<>'upload' AND rx.local_date >= ? AND rx.local_date <= ?)
              ))
        ORDER BY r.local_date, r.relation`)
        .bind(from, to, from, to, from, to),
      db.prepare(`SELECT s.video_no, s.metadata_json FROM dayline_archive_summaries s
        WHERE s.broadcast_date >= ? AND s.broadcast_date <= ?
          AND json_type(s.metadata_json, '$.lokiVersionCode') = 'integer'
          AND json_extract(s.metadata_json, '$.lokiVersionCode') >= ${MIN_LOKI_VERSION_CODE}
          AND COALESCE(json_extract(s.metadata_json, '$.withdrawn'), 0) <> 1`)
        .bind(from, to),
    ]);
    vidRows = vidRes.results || [];
    relRows = relRes.results || [];
    sumRows = sumRes.results || [];
  }

  const rejectedFalseEditRelations = packCtx.rejectedFalseEditRelations || {};
  const relationsByVideo = new Map();
  for (const r of relRows) {
    if (
      r.platform === 'youtube' &&
      r.relation === 'broadcast_edit' &&
      (rejectedFalseEditRelations[r.video_id] || []).includes(r.local_date)
    ) {
      continue;
    }
    const key = `${r.platform}:${r.video_id}`;
    if (!relationsByVideo.has(key)) relationsByVideo.set(key, []);
    relationsByVideo.get(key).push(r);
  }

  const items = [];
  for (const row of vidRows) {
    const key = `${row.platform}:${row.video_id}`;
    const base = storedVideo(row, relationsByVideo.get(key) || []);
    if (base.withdrawn === true || base.withdrawn === 1 || base.playbackStatus === 'withdrawn') continue;
    const rawPlayback = base.playbackStatus || row.playback_status || 'unverified';
    const effectivePlayback = (
      rawPlayback === 'unverified' &&
      row.platform === 'youtube' &&
      Boolean(base.thumbnailUrl) &&
      Boolean(row.has_obs)
    ) ? 'playable' : rawPlayback;
    const pub = publicVideo({
      ...base,
      searchFields: base.searchFields || safeJsonParse(row.search_fields_json, ['videoId', 'title']),
      videoKind: base.videoKind || row.video_kind || 'unknown',
      playbackStatus: effectivePlayback,
      matchStatus: base.matchStatus || row.match_status || 'unmatched',
    });
    const isVerifiedChzzkReplay = pub.platform === 'chzzk' && pub.matchStatus === 'verified_broadcast'
      && (pub.relations || []).some(r => r.relation === 'broadcast_replay');
    if (isDisqualifiedYoutubeFullReplay(pub, packCtx)) continue;
    const inMonthBroadcastDate = (pub.relations || []).find(r => r.relation !== 'upload' && r.date >= from && r.date <= to)?.date || '';
    if (isVerifiedChzzkReplay && !inMonthBroadcastDate) continue;
    const relDate = isVerifiedChzzkReplay ? inMonthBroadcastDate : (inMonthBroadcastDate || pub.publishedOn || '');
    items.push({ kind: 'video', key: `video:${key}`, date: relDate || null, video: pub });
  }
  for (const row of sumRows) {
    const summary = publicSummary(JSON.parse(row.metadata_json));
    items.push({ kind: 'summary', key: `summary:${row.video_no}`, date: summary.broadcastDate || null, summary });
  }
  return { month, items, nextCursor: null, limit: items.length };
}

export async function publicArchiveVideos(db, params) {
  if ([...params.keys()].some(key => key !== 'ids') || params.getAll('ids').length !== 1) invalid('QUERY');
  const ids = params.get('ids').split(',');
  if (!ids.length || ids.length > 50 || new Set(ids).size !== ids.length) invalid('QUERY');
  const videos = ids.map(id => {
    const match = id.match(/^(youtube|chzzk):([A-Za-z0-9_-]+)$/);
    if (!match || !(match[1] === 'youtube' ? /^[A-Za-z0-9_-]{11}$/ : /^[1-9]\d{0,19}$/).test(match[2])) invalid('VIDEO_ID');
    return { platform: match[1], videoId: match[2] };
  });
  return { videos: (await lookup(db, videos)).filter(v => v && v.withdrawn !== true).map(publicVideo) };
}

export async function publicArchiveSummaries(db, params) {
  if ([...params.keys()].some(key => key !== 'ids') || params.getAll('ids').length !== 1) invalid('QUERY');
  const ids = params.get('ids').split(',');
  if (!ids.length || ids.length > 50 || new Set(ids).size !== ids.length || ids.some(id => !/^[1-9]\d{0,19}$/.test(id))) invalid('QUERY');
  const summaries = await lookupSummaries(db, ids.map(videoNo => ({ videoNo })));
  const chzzkVideos = await lookup(db, ids.map(videoNo => ({ platform: 'chzzk', videoId: videoNo })));
  const withdrawnVods = new Set(
    chzzkVideos.filter(v => v && (v.withdrawn === true || v.playbackStatus === 'withdrawn')).map(v => String(v.videoId))
  );
  return {
    summaries: summaries.filter(summary =>
      summary && summary.withdrawn !== true && !withdrawnVods.has(String(summary.videoNo)) &&
      versionCode(summary.lokiVersion) >= MIN_LOKI_VERSION_CODE && summary.lokiVersionCode === versionCode(summary.lokiVersion)
    ).map(publicSummary)
  };
}
