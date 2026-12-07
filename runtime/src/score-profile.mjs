import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadSharedEngine } from './deps.mjs';
import { writeChannelPackFiles } from './init.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { computeAndSaveQuantitativeCurations } from './vodmatch-lite.mjs';

async function readJsonSafe(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

export async function exportScoringDiagnostics(workspaceDir, {
  outPath = '',
  months = 12,
  rootDir = undefined,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const engine = await loadSharedEngine(rootDir);
  const {
    DEFAULT_SCORING_PROFILE,
    SCORING_PROFILE_BOUNDS,
    buildSuggestedScoringProfile,
    normalizeScoringProfile,
    summarizeCorpusDistribution,
  } = engine.adaptiveScoring;

  const wsCfg = (await readJsonSafe(paths.configPath)) || {};
  const streamerCfg = (await readJsonSafe(join(paths.channelPackDir, 'streamer.config.json'))) || wsCfg.streamer || {};
  const currentProfileRaw = await readJsonSafe(join(paths.channelPackDir, 'scoring-profile.json'));
  const currentProfile = normalizeScoringProfile(currentProfileRaw || DEFAULT_SCORING_PROFILE);

  const lookbackMonths = Math.max(1, Number(months) || 12);
  const lookbackDays = lookbackMonths === 12 ? 366 : Math.round(lookbackMonths * 30.5);
  const cutoffDate = new Date(nowMs + 9 * 3600_000 - lookbackDays * 86_400_000).toISOString().slice(0, 10);
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: videoRows }, { results: recordRows }, { results: obsRows }] = await Promise.all([
      store.DB.prepare(
        `SELECT platform, video_id, video_kind, title, published_on, metadata_json
         FROM dayline_archive_videos
         WHERE platform = 'youtube'
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND (published_on IS NULL OR published_on >= ?)
         ORDER BY published_on DESC LIMIT 1200`
      ).bind(cutoffDate).all(),
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, details_json
         FROM broadcast_records
         WHERE local_date >= ? AND ended_ms <= ?
         ORDER BY local_date DESC LIMIT 1200`
      ).bind(cutoffDate, nowMs).all(),
      store.DB.prepare(
        `SELECT o.platform, o.video_id, o.view_count, o.like_count, o.observed_at
         FROM (
           SELECT platform, video_id, view_count, like_count, observed_at,
             ROW_NUMBER() OVER (PARTITION BY platform, video_id ORDER BY observed_at DESC) AS rn
           FROM dayline_video_observations
         ) o WHERE o.rn = 1`
      ).all(),
    ]);

    const obsByKey = new Map();
    for (const row of obsRows || []) {
      obsByKey.set(`${row.platform}:${row.video_id}`, row);
    }

    const edits = [];
    const shorts = [];
    const replays = [];
    for (const v of videoRows || []) {
      let meta = {};
      try { meta = JSON.parse(v.metadata_json || '{}'); } catch { meta = {}; }
      const obs = obsByKey.get(`youtube:${v.video_id}`);
      const value = obs?.view_count != null ? Number(obs.view_count) : null;
      const item = {
        id: v.video_id,
        title: v.title || '',
        publishedOn: v.published_on || meta.publishedOn || null,
        publishedAt: meta.publishedAt || null,
        durationSeconds: meta.durationSeconds ?? null,
        value,
      };
      if (v.video_kind === 'youtube_short' || meta.isShort) shorts.push(item);
      else if (v.video_kind === 'youtube_full_replay' || v.video_kind === 'full_replay') replays.push(item);
      else edits.push(item);
    }

    const broadcasts = [];
    for (const r of recordRows || []) {
      let details = {};
      try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
      const vodId = String(details.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.record_id)) ? r.record_id : '') || '');
      const obs = vodId ? obsByKey.get(`chzzk:${vodId}`) : null;
      broadcasts.push({
        id: vodId || String(r.record_id),
        title: r.title || '',
        publishedOn: r.local_date || null,
        publishedAt: r.end_at || r.start_at || null,
        value: obs?.view_count != null ? Number(obs.view_count) : (details?.metrics?.vodViews?.value ?? null),
      });
    }

    const distribution = summarizeCorpusDistribution({ edits, shorts, replays, broadcasts });
    const suggestedProfile = buildSuggestedScoringProfile(distribution, currentProfile);

    const payload = {
      schema: 'cva-dayline.scoring-diagnostics.v1',
      generatedAt: new Date(nowMs).toISOString(),
      workspace: paths.root,
      streamer: {
        name: streamerCfg.name || '',
        slug: streamerCfg.slug || '',
        channelId: streamerCfg.channelId || '',
      },
      bounds: SCORING_PROFILE_BOUNDS,
      currentProfile,
      distribution,
      suggestedProfile,
    };

    if (outPath) {
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    }
    return payload;
  } finally {
    store.close();
  }
}

export async function applyScoringProfile(workspaceDir, inputOrPath, {
  rootDir = undefined,
  recomputeCurations = true,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const engine = await loadSharedEngine(rootDir);
  const { normalizeScoringProfile } = engine.adaptiveScoring;

  let rawInput = inputOrPath;
  if (typeof inputOrPath === 'string') {
    const text = await readFile(inputOrPath, 'utf8');
    rawInput = JSON.parse(text);
  }
  const candidate = rawInput?.scoringProfile || rawInput?.profile || rawInput?.suggestedProfile || rawInput || {};
  const normalizedProfile = normalizeScoringProfile({
    ...candidate,
    source: candidate.source && candidate.source !== 'default' ? candidate.source : 'llm_profile',
    updatedAt: new Date(nowMs).toISOString(),
  });

  const streamer = (await readJsonSafe(join(paths.channelPackDir, 'streamer.config.json'))) || { schemaVersion: 1 };
  const taxonomy = (await readJsonSafe(join(paths.channelPackDir, 'taxonomy.json'))) || { schemaVersion: 1 };
  const curation = (await readJsonSafe(join(paths.channelPackDir, 'curation-overrides.json'))) || { schemaVersion: 1 };

  const normalizedPack = engine.channelPackLib.normalizeChannelPack({
    schemaVersion: 1,
    streamer,
    taxonomy,
    curation,
    scoringProfile: normalizedProfile,
  });

  await writeChannelPackFiles(
    [paths.channelPackDir, join(paths.webDir, 'channel-pack')],
    normalizedPack,
  );

  let curationResult = null;
  if (recomputeCurations) {
    const store = await openDaylineStore(workspaceDir, { rootDir });
    try {
      curationResult = await computeAndSaveQuantitativeCurations(store, {
        channelId: streamer.channelId || 'streamer',
        nowMs,
        workspaceDir,
        rootDir,
        scoringProfile: normalizedProfile,
      });
    } finally {
      store.close();
    }
  }

  return {
    ok: true,
    scoringProfile: normalizedProfile,
    profilePath: join(paths.channelPackDir, 'scoring-profile.json'),
    ...(curationResult ? { quantitativeCuration: curationResult } : {}),
  };
}
