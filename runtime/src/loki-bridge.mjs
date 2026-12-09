import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const MIN_LOKI_VERSION_CODE = 3_000_007_000;
const CARD_ACTIVITY_TYPES = new Set(['server', 'tournament', 'collab']);

export function computeLokiVersionCode(versionStr = '') {
  const parts = String(versionStr || '').trim().split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n) || n < 0 || n >= 1000)) return 0;
  const [major, minor, patch, build = 0] = parts;
  return major * 1_000_000_000 + minor * 1_000_000 + patch * 1_000 + build;
}

const PRIVATE_EDITORIAL_KEYS = new Set([
  'source_spans',
  'sourceSpans',
  'rawTranscriptPath',
  'raw_transcript_path',
  'workDir',
  'work_dir',
  'internalNotes',
  'internal_notes',
  'draftNotes',
  'draft_notes',
  'adminComment',
  'admin_comment',
]);

export function sanitizeLokiPublicValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLokiPublicValue(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (PRIVATE_EDITORIAL_KEYS.has(key)) continue;
      out[key] = sanitizeLokiPublicValue(val);
    }
    return out;
  }
  return value;
}

const SKIP_SCAN_DIRS = new Set(['.git', '.tools', 'node_modules', 'web', 'state', '.cva-dayline-export-staging']);

async function collectJsonFilesRecursive(rootDir) {
  const found = [];
  async function walk(curDir) {
    const entries = await readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(curDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith('.cva-dayline-')) continue;
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        found.push(fullPath);
      }
    }
  }
  await walk(rootDir);
  return found.sort();
}

function cleanCardText(value = '', maxLen = 450) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function normCardText(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_/|·•()[\]{}]+/g, '');
}

function deriveShortTitle(canonicalName, aliases = []) {
  const clean = String(canonicalName || '').trim();
  const leaf = clean.includes('/') ? clean.split('/').pop().trim() : clean;
  if (leaf.length >= 2) return leaf;
  for (const a of aliases) {
    const t = String(a || '').trim();
    if (t.length >= 2) return t;
  }
  return clean || leaf;
}

function makeCardActivityId(kind, title, aliases = []) {
  const prefix = kind === 'server' ? 'srv' : (kind === 'tournament' ? 'trn' : 'clb');
  let asciiSlug = '';
  for (const cand of [title, ...aliases]) {
    const slug = String(cand || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28);
    if (slug.length >= 2) {
      asciiSlug = slug;
      break;
    }
  }
  const digest = createHash('sha1').update(normCardText(title || prefix), 'utf8').digest('hex').slice(0, 6);
  return `${prefix}-${asciiSlug ? `${asciiSlug}-` : ''}${digest}`.slice(0, 64);
}

function resolveBroadcastRowKey(row) {
  let details = {};
  try { details = JSON.parse(row.details_json || row.detailsJson || '{}'); } catch { details = {}; }
  if (details.broadcastId) return String(details.broadcastId);
  const id = String(row.record_id || row.id || '');
  if (/^[1-9]\d{0,19}$/.test(id)) return `chzzk:${id}`;
  return `record:${row.source || 'auto'}:${id}`;
}

function inDateRange(localDate, activeFrom, activeUntil) {
  const d = String(localDate || '').trim();
  if (!d) return false;
  if (activeFrom && d < activeFrom) return false;
  if (activeUntil && d > activeUntil) return false;
  return true;
}

function extractCardsFromDoc(rawDoc, collector, receiptHint = null) {
  if (!rawDoc || typeof rawDoc !== 'object') return;
  const pushCard = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const cname = String(entry.canonical_name || entry.canonicalName || '').trim();
    if (!cname) return;
    const rawAliases = Array.isArray(entry.aliases) ? entry.aliases : [];
    const aliases = [...new Set(rawAliases.map((a) => String(a || '').trim()).filter(Boolean))];
    const kind = String(entry.activity_kind || entry.activityKind || '').trim().toLowerCase();
    const displayName = String(entry.display_name || entry.displayName || deriveShortTitle(cname, aliases)).trim();
    const activityId = String(entry.activity_id || entry.activityId || '').trim().toLowerCase();
    const status = String(entry.status || 'approved').trim().toLowerCase();
    const activeFrom = String(entry.active_from || entry.activeFrom || '').trim();
    const activeUntil = String(entry.active_until || entry.activeUntil || '').trim();
    const participants = Array.isArray(entry.participants) ? entry.participants : [];
    const description = cleanCardText(entry.description || entry.summary || '', 450);
    const key = activityId || normCardText(displayName || cname);
    if (!key) return;
    const existing = collector.get(key);
    const receiptSet = existing ? existing.receipts : [];
    if (receiptHint && receiptHint.broadcastKey) {
      if (!receiptSet.some((r) => r.broadcastKey === receiptHint.broadcastKey && r.date === receiptHint.date)) {
        receiptSet.push(receiptHint);
      }
    }
    if (!existing || status === 'disabled' || (existing.status !== 'disabled' && activityId && !existing.activityId)) {
      collector.set(key, {
        canonicalName: cname,
        displayName: displayName || cname,
        activityKind: kind,
        activityId,
        status,
        aliases: existing ? [...new Set([...existing.aliases, ...aliases])] : aliases,
        activeFrom: activeFrom || existing?.activeFrom || '',
        activeUntil: activeUntil || existing?.activeUntil || '',
        description: description || existing?.description || '',
        participants: participants.length ? participants : (existing?.participants || []),
        receipts: receiptSet,
      });
    } else {
      if (aliases.length) existing.aliases = [...new Set([...existing.aliases, ...aliases])];
      if (!existing.description && description) existing.description = description;
    }
  };

  if (Array.isArray(rawDoc.cards)) {
    for (const entry of rawDoc.cards) pushCard(entry);
  }
  const used = rawDoc.content_cards_used || rawDoc.metadata?.content_cards_used;
  if (Array.isArray(used)) {
    for (const entry of used) pushCard(entry);
  }
}

async function syncContentCardsIntoDayline(store, discoveredCards, { nowIso, channelId = '', channelName = '' } = {}) {
  const syncedCardActivities = [];
  const withdrawnCardIds = [];
  if (!discoveredCards.size) {
    return { syncedCardActivities, withdrawnCardIds };
  }

  let channelOwnerNames = [];
  if (channelName) channelOwnerNames.push(String(channelName));
  try {
    const cfgPath = store?.paths?.configPath;
    if (cfgPath && existsSync(cfgPath)) {
      const wsCfg = JSON.parse((await readFile(cfgPath, 'utf8')).replace(/^\uFEFF/, ''));
      if (wsCfg?.streamer?.name) channelOwnerNames.push(String(wsCfg.streamer.name));
      if (wsCfg?.streamer?.displayName) channelOwnerNames.push(String(wsCfg.streamer.displayName));
      for (const alias of wsCfg?.streamer?.aliases || []) {
        if (alias) channelOwnerNames.push(String(alias));
      }
    }
  } catch { /* ignore unreadable workspace config */ }
  try {
    const chCfg = await store.DB.prepare(`SELECT title FROM dayline_channels LIMIT 1`).first().catch(() => null);
    if (chCfg?.title) channelOwnerNames.push(String(chCfg.title));
  } catch { /* optional table in synthetic stores */ }
  channelOwnerNames = [...new Set(channelOwnerNames.map((n) => n.trim()).filter(Boolean))];

  const [{ results: recordRows }, { results: videoRows }, { results: existingActs }] = await Promise.all([
    store.DB.prepare(
      `SELECT source, record_id, local_date, title, category, details_json FROM broadcast_records WHERE local_date IS NOT NULL`,
    ).all().catch(() => ({ results: [] })),
    store.DB.prepare(
      `SELECT platform, video_id, title, published_on, metadata_json FROM dayline_archive_videos WHERE COALESCE(playback_status, '') <> 'withdrawn'`,
    ).all().catch(() => ({ results: [] })),
    store.DB.prepare(
      `SELECT activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn FROM dayline_activities`,
    ).all().catch(() => ({ results: [] })),
  ]);

  const actById = new Map((existingActs || []).map((r) => [String(r.activity_id), r]));
  const broadcastsByKey = new Map();
  const broadcastsList = [];
  for (const r of recordRows || []) {
    const bKey = resolveBroadcastRowKey(r);
    let details = {};
    try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
    const changeTitles = (Array.isArray(details.changes) ? details.changes : [])
      .map((c) => String(c?.title || ''))
      .filter(Boolean);
    const entry = {
      broadcastKey: bKey,
      recordId: String(r.record_id || ''),
      date: String(r.local_date || ''),
      title: String(r.title || ''),
      normSurface: normCardText([r.title || '', ...changeTitles].join(' ')),
    };
    broadcastsByKey.set(bKey, entry);
    if (entry.recordId && !broadcastsByKey.has(`chzzk:${entry.recordId}`)) {
      broadcastsByKey.set(`chzzk:${entry.recordId}`, entry);
    }
    broadcastsList.push(entry);
  }
  for (const v of videoRows || []) {
    const bKey = `${v.platform}:${v.video_id}`;
    if (broadcastsByKey.has(bKey)) continue;
    let meta = {};
    try { meta = JSON.parse(v.metadata_json || '{}'); } catch { meta = {}; }
    const d = String(meta.broadcastDate || meta.broadcast_date || v.published_on || '').slice(0, 10);
    if (!d) continue;
    const entry = {
      broadcastKey: bKey,
      recordId: String(v.video_id || ''),
      date: d,
      title: String(v.title || ''),
      normSurface: normCardText(v.title || ''),
    };
    broadcastsByKey.set(bKey, entry);
    broadcastsList.push(entry);
  }

  for (const card of discoveredCards.values()) {
    const kind = CARD_ACTIVITY_TYPES.has(card.activityKind) ? card.activityKind : '';
    if (!kind) continue;

    const activityId = card.activityId && /^[a-z0-9][a-z0-9_-]{1,63}$/.test(card.activityId)
      ? card.activityId
      : makeCardActivityId(kind, card.displayName || card.canonicalName, card.aliases);

    const existing = actById.get(activityId);
    let existingSources = [];
    try { existingSources = JSON.parse(existing?.source_ids_json || '[]'); } catch { existingSources = []; }

    if (card.status === 'disabled') {
      if (existing && existingSources.includes('loki_content_card') && !existingSources.includes('agent_curated') && !existingSources.includes('manager')) {
        await store.DB.prepare(
          `UPDATE dayline_activities SET withdrawn = 1, updated_at = ? WHERE activity_id = ?`,
        ).bind(nowIso, activityId).run();
        withdrawnCardIds.push(activityId);
      }
      continue;
    }

    if (existing && Number(existing.withdrawn) === 1) {
      continue;
    }

    const searchTerms = [...new Set(
      [
        card.displayName,
        card.canonicalName,
        ...card.aliases,
      ]
        .map((raw) => {
          const text = String(raw || '').trim();
          const norm = normCardText(text);
          const hasHangul = /[가-힣]/.test(text);
          if (!norm || norm.length < (hasHangul ? 2 : 3)) return '';
          if (/^(?:합방|내전|대회|서버|스토리|방송|게임|이벤트|종합게임|소통|같이보기)$/.test(norm)) return '';
          return norm;
        })
        .filter(Boolean),
    )];

    const matchedMap = new Map();
    for (const rcpt of card.receipts || []) {
      const found = broadcastsByKey.get(rcpt.broadcastKey);
      const localDate = found?.date || rcpt.date || '';
      if (!localDate) continue;
      if (!matchedMap.has(`${rcpt.broadcastKey}|${localDate}`)) {
        matchedMap.set(`${rcpt.broadcastKey}|${localDate}`, {
          broadcastKey: found?.broadcastKey || rcpt.broadcastKey,
          date: localDate,
          evidence: `Loki 보고서 카드 연동 (${card.displayName})`,
        });
      }
    }
    for (const b of broadcastsList) {
      if ((card.activeFrom || card.activeUntil) && !inDateRange(b.date, card.activeFrom, card.activeUntil)) {
        continue;
      }
      if (!searchTerms.some((term) => b.normSurface.includes(term))) {
        continue;
      }
      const mk = `${b.broadcastKey}|${b.date}`;
      if (!matchedMap.has(mk)) {
        matchedMap.set(mk, {
          broadcastKey: b.broadcastKey,
          date: b.date,
          evidence: `제목·별칭 카드 일치 (${card.displayName})`,
        });
      }
    }

    if (!matchedMap.size) continue;

    let role = 'actual_participation';
    for (const p of card.participants || []) {
      const pName = normCardText(p?.streamer_name || p?.streamerName || '');
      const pAff = String(p?.affiliation_or_role || p?.role || '');
      if (pName && channelOwnerNames.some((cn) => normCardText(cn) === pName) && /관전|같이\s*보기|시청/i.test(pAff)) {
        role = 'spectating';
        break;
      }
    }

    const matchedDates = [...new Set([...matchedMap.values()].map((m) => m.date))].sort();
    const isProtectedCurated = existingSources.includes('agent_curated') || existingSources.includes('manager');
    const mergedSources = [...new Set([...existingSources, 'loki_content_card'])];

    let existingAliases = [];
    try { existingAliases = JSON.parse(existing?.aliases_json || '[]'); } catch { existingAliases = []; }
    const mergedAliases = [...new Set([...existingAliases, card.canonicalName, card.displayName, ...card.aliases].filter(Boolean))];

    let mergedRanges = matchedDates.map((d) => ({ startDate: d, endDate: d }));
    if (isProtectedCurated && existing?.official_ranges_json) {
      try {
        const parsedRanges = JSON.parse(existing.official_ranges_json);
        if (Array.isArray(parsedRanges) && parsedRanges.length) mergedRanges = parsedRanges;
      } catch { /* keep computed ranges */ }
    }

    const kindKo = kind === 'server' ? '스트리머 서버' : (kind === 'tournament' ? '대회' : '합방');
    const title = isProtectedCurated && existing?.title ? existing.title : card.displayName;
    const activityType = isProtectedCurated && existing?.activity_type ? existing.activity_type : kind;
    const cardSummary = cleanCardText(card.description || '', 450);
    const summary = isProtectedCurated && existing?.summary
      ? existing.summary
      : (cardSummary || `${matchedDates[0]} ~ ${matchedDates.at(-1)} (${matchedDates.length}회 · 카드 확인 ${kindKo})`);

    await store.DB.prepare(`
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
      activityId,
      String(existing?.channel_id || channelId || 'streamer'),
      title,
      activityType,
      JSON.stringify(mergedRanges),
      JSON.stringify(mergedAliases),
      summary,
      JSON.stringify(mergedSources),
      nowIso,
    ).run();

    for (const m of matchedMap.values()) {
      await store.DB.prepare(`
        INSERT INTO dayline_activity_memberships
          (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO UPDATE SET
          is_actual_participation = excluded.is_actual_participation,
          evidence = excluded.evidence,
          updated_at = excluded.updated_at
      `).bind(
        activityId,
        m.broadcastKey,
        m.date,
        role,
        role === 'actual_participation' ? 1 : 0,
        m.evidence,
        JSON.stringify(['loki_content_card']),
        nowIso,
      ).run();
    }

    syncedCardActivities.push({
      activityId,
      title,
      activityType,
      matchedBroadcasts: matchedMap.size,
    });
  }

  return { syncedCardActivities, withdrawnCardIds };
}

export async function importLokiReports(store, lokiReportsDir, options = {}) {
  const dir = String(lokiReportsDir || '').trim();
  const extraCardsPath = String(options.contentCardsPath || '').trim();
  const hasDir = Boolean(dir && existsSync(dir));
  const hasExtraCards = Boolean(extraCardsPath && existsSync(extraCardsPath));
  if (!hasDir && !hasExtraCards) {
    return { scanned: 0, imported: 0, rejected: [], syncedCardActivities: [], withdrawnCardIds: [] };
  }

  const nowIso = new Date(Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()).toISOString();
  const files = hasDir ? await collectJsonFilesRecursive(dir) : [];
  let imported = 0;
  const rejected = [];
  const discoveredCards = new Map();
  let lastChannelId = String(options.channelId || '');

  for (const candidatePath of [extraCardsPath, dir ? join(dir, 'content_cards.json') : '', dir ? join(dirname(dir), 'content_cards.json') : '']) {
    if (!candidatePath || !existsSync(candidatePath)) continue;
    try {
      const cardDoc = JSON.parse(await readFile(candidatePath, 'utf8'));
      extractCardsFromDoc(cardDoc, discoveredCards);
    } catch { /* ignore malformed standalone card cache */ }
  }

  for (const fullFilePath of files) {
    const filename = fullFilePath;
    let raw;
    try {
      raw = JSON.parse(await readFile(fullFilePath, 'utf8'));
    } catch (error) {
      rejected.push({ file: filename, reason: 'invalid_json', detail: error?.message || 'parse failed' });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (raw.schema_version === 'cva.content_cards.v1' || Array.isArray(raw.cards)) {
      extractCardsFromDoc(raw, discoveredCards);
      continue;
    }
    // Ignore non-Loki index/package/manifest JSON files cleanly during recursive tree scans.
    if (!raw.videoNo && !raw.video_no && !raw.lokiVersion && !raw.loki_version) continue;

    const versionStr = String(raw.lokiVersion || raw.loki_version || '');
    const versionCode = Number.isInteger(raw.lokiVersionCode)
      ? raw.lokiVersionCode
      : computeLokiVersionCode(versionStr);
    const approvalStatus = String(raw.approvalStatus || raw.approval_status || '').trim();
    const isWithdrawn = raw.withdrawn === true || Number(raw.withdrawn) === 1;

    if (isWithdrawn) {
      rejected.push({ file: filename, reason: 'withdrawn' });
      continue;
    }
    if (approvalStatus !== 'approved') {
      rejected.push({ file: filename, reason: 'not_approved', approvalStatus });
      continue;
    }
    if (versionCode < MIN_LOKI_VERSION_CODE) {
      rejected.push({ file: filename, reason: 'loki_version_below_min', versionCode });
      continue;
    }

    const videoNo = String(raw.videoNo || raw.video_no || '').trim();
    if (!/^[1-9]\d{0,19}$/.test(videoNo)) {
      rejected.push({ file: filename, reason: 'invalid_video_no' });
      continue;
    }

    const availWithdrawn = await store.DB.prepare(
      `SELECT 1 AS hit FROM cva_dayline_availability_state WHERE video_key IN (?, ?) AND availability_status = 'withdrawn' LIMIT 1`,
    ).bind(`chzzk:${videoNo}`, `summary:${videoNo}`).first();
    const vidWithdrawn = await store.DB.prepare(
      `SELECT 1 AS hit FROM dayline_archive_videos WHERE platform = 'chzzk' AND video_id = ? AND (playback_status = 'withdrawn' OR COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) = 1) LIMIT 1`,
    ).bind(videoNo).first();
    const curWithdrawn = await store.DB.prepare(
      `SELECT 1 AS hit FROM dayline_curations WHERE broadcast_key IN (?, ?) AND withdrawn = 1 LIMIT 1`,
    ).bind(`chzzk:${videoNo}`, String(raw.broadcastKey || `chzzk:${videoNo}`)).first();
    if (availWithdrawn || vidWithdrawn || curWithdrawn) {
      rejected.push({ file: filename, reason: 'withdrawn' });
      continue;
    }

    const approvedScenes = (Array.isArray(raw.scenes) ? raw.scenes : [])
      .filter((sc) => String(sc?.approvalStatus || sc?.approval_status || '').trim() === 'approved')
      .map((sc, idx) => {
        const cleanScene = sanitizeLokiPublicValue(sc);
        return {
          ...cleanScene,
          id: String(cleanScene.id || cleanScene.sceneId || `loki:${videoNo}:${idx + 1}`),
          originalVodId: videoNo,
          approvalStatus: 'approved',
        };
      });

    const sanitized = sanitizeLokiPublicValue(raw);
    if (Array.isArray(sanitized.scenes)) {
      sanitized.scenes = approvedScenes;
    }
    const channelId = String(sanitized.channelId || '');
    if (channelId) lastChannelId = channelId;
    const broadcastDate = String(sanitized.broadcastDate || sanitized.broadcast_date || '');
    const broadcastKey = String(sanitized.broadcastKey || `chzzk:${videoNo}`);
    extractCardsFromDoc(sanitized, discoveredCards, { broadcastKey, date: broadcastDate.slice(0, 10) });

    const metadataJson = JSON.stringify({
      ...sanitized,
      videoNo,
      channelId,
      url: String(sanitized.url || `https://chzzk.naver.com/video/${videoNo}`),
      lokiVersion: versionStr || '3.0.7.0',
      lokiVersionCode: versionCode,
      approvalStatus: 'approved',
      withdrawn: false,
    });
    const title = String(sanitized.title || '').trim() || `Loki ${videoNo}`;

    await store.DB.prepare(`
      INSERT INTO dayline_archive_summaries
        (video_no, channel_id, title, broadcast_date, metadata_json, catalogue_json)
      VALUES (?, ?, ?, ?, ?, '{}')
      ON CONFLICT(video_no) DO UPDATE SET
        channel_id = excluded.channel_id,
        title = excluded.title,
        broadcast_date = excluded.broadcast_date,
        metadata_json = excluded.metadata_json
    `).bind(
      videoNo,
      channelId,
      title,
      broadcastDate || null,
      metadataJson,
    ).run();

    if (approvedScenes.length) {
      await store.DB.prepare(`
        INSERT INTO dayline_curations
          (broadcast_key, channel_id, curation_source, display_title, scenes_json, withdrawn, updated_at)
        VALUES (?, ?, 'hybrid', ?, ?, 0, ?)
        ON CONFLICT(broadcast_key) DO UPDATE SET
          scenes_json = CASE
            WHEN dayline_curations.manager_locked = 1 OR dayline_curations.withdrawn = 1 THEN dayline_curations.scenes_json
            ELSE excluded.scenes_json
          END,
          display_title = CASE
            WHEN dayline_curations.manager_locked = 1 OR dayline_curations.withdrawn = 1 THEN dayline_curations.display_title
            ELSE COALESCE(NULLIF(dayline_curations.display_title, ''), excluded.display_title)
          END,
          updated_at = CASE
            WHEN dayline_curations.manager_locked = 1 OR dayline_curations.withdrawn = 1 THEN dayline_curations.updated_at
            ELSE excluded.updated_at
          END
      `).bind(
        broadcastKey,
        channelId || 'streamer',
        title,
        JSON.stringify(approvedScenes),
        nowIso,
      ).run();
    }

    imported += 1;
  }

  const cardSync = await syncContentCardsIntoDayline(store, discoveredCards, {
    nowIso,
    channelId: lastChannelId,
  });

  return {
    scanned: files.length,
    imported,
    rejected,
    syncedCardActivities: cardSync.syncedCardActivities,
    withdrawnCardIds: cardSync.withdrawnCardIds,
  };
}
