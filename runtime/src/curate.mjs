import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { exportDaylineContentCards, resolveRecordBroadcastKey, syncTaxonomyAndPackFiles, withActivityLock } from './activity-extractor.mjs';
import { loadSharedEngine } from './deps.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { isCompilationEditTitle, isScheduleOrFragmentBroadcast, parseCompilationCalendarWindow, parseVttCues } from './vodmatch-vtt.mjs';

const VALID_INPUT_TYPES = new Set(['tournament', 'server', 'collab', 'story', 'event', 'watchparty']);
const VALID_ROLES = new Set(['actual_participation', 'practice', 'spectating', 'prep', 'recap', 'mention']);

async function readCachedVttExcerptLocal(vttCacheDir, videoId, maxChars = 480, { multiScene = false, sceneWindows = 16 } = {}) {
  if (!vttCacheDir || !/^[A-Za-z0-9_-]{11}$/.test(String(videoId || '')) || !existsSync(vttCacheDir)) {
    return '';
  }
  const fmtClock = (sec) => {
    const total = Math.max(0, Math.floor(Number(sec || 0)));
    const mm = String(Math.floor(total / 60)).padStart(2, '0');
    const ss = String(total % 60).padStart(2, '0');
    return `@${mm}:${ss}`;
  };
  try {
    const candidates = [`${videoId}.ko.vtt`, `${videoId}.ko-orig.vtt`, `${videoId}.vtt`, `${videoId}.en.vtt`]
      .filter((name) => existsSync(join(vttCacheDir, name)));
    const files = candidates.length
      ? candidates
      : (await readdir(vttCacheDir)).filter((f) => f.startsWith(`${videoId}.`) && f.endsWith('.vtt')).sort();
    if (!files.length) return '';
    const raw = await readFile(join(vttCacheDir, files[0]), 'utf8');
    const cues = parseVttCues(raw);
    const items = [];
    let prevText = '';
    for (const cue of cues) {
      const text = String(cue?.text || '').replace(/\s+/g, ' ').trim();
      if (!text || text === prevText) continue;
      prevText = text;
      items.push({ startSec: cue.startSec, text });
    }
    if (!items.length) return '';
    if (multiScene && items.length > 20) {
      const sampleCount = Math.max(4, Math.min(20, Number(sceneWindows) || 16));
      const snippets = [];
      const seenIdx = new Set();
      for (let k = 0; k < sampleCount; k += 1) {
        const idx = Math.min(items.length - 1, Math.floor((k * (items.length - 1)) / (sampleCount - 1)));
        if (seenIdx.has(idx)) continue;
        seenIdx.add(idx);
        const parts = [];
        for (let j = idx; j < items.length && parts.join(' ').length < 140; j += 1) {
          parts.push(items[j].text);
        }
        snippets.push(`${fmtClock(items[idx].startSec)} ${parts.join(' ').slice(0, 145).trim()}`);
      }
      const joined = snippets.join(' | ').slice(0, maxChars).trim();
      if (joined) return joined;
    }
    const lines = [];
    for (const item of items) {
      lines.push(item.text);
      if (lines.join(' ').length >= maxChars) break;
    }
    return lines.join(' ').slice(0, maxChars).trim();
  } catch {
    return '';
  }
}

function sanitizeActivityId(rawId, title, type) {
  const clean = String(rawId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (/^[a-z0-9][a-z0-9_-]{1,63}$/.test(clean)) return clean;
  const prefix = type === 'tournament' ? 'trn' : (type === 'server' ? 'srv' : (type === 'collab' ? 'col' : (type === 'watchparty' ? 'wp' : 'story')));
  const hash = createHash('sha1').update(`${type}:${title}`, 'utf8').digest('hex').slice(0, 8);
  return `${prefix}-${hash}`;
}

export async function exportCurationCorpus(workspaceDir, {
  outPath = '',
  incrementalOnly = false,
  packOverviewOnly = false,
  excludeBroadcastKeys = [],
  excludeEditIds = [],
  maxBroadcasts = 25,
  maxEdits = 30,
  rootDir = undefined,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const excludedBroadcastSet = new Set(Array.isArray(excludeBroadcastKeys) ? excludeBroadcastKeys : [...(excludeBroadcastKeys || [])]);
  const excludedEditSet = new Set(Array.isArray(excludeEditIds) ? excludeEditIds : [...(excludeEditIds || [])]);
  const wsCfg = existsSync(paths.configPath)
    ? JSON.parse(await readFile(paths.configPath, 'utf8'))
    : {};
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: recordRows }, { results: editRows }, { results: relRows }, { results: actRows }, { results: memRows }, { results: curRows }, { results: summaryRows }] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, category, details_json
         FROM broadcast_records WHERE local_date IS NOT NULL ORDER BY local_date ASC, start_at ASC`
      ).all(),
      store.DB.prepare(
        `SELECT video_id, title, published_on, video_kind, match_status, metadata_json
         FROM dayline_archive_videos
         WHERE platform = 'youtube' AND video_kind IN ('youtube_edit', 'youtube_full_replay')
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(match_status, '') <> 'held'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
         ORDER BY published_on DESC LIMIT 400`
      ).all(),
      store.DB.prepare(
        `SELECT video_id, local_date, relation FROM dayline_archive_relations WHERE platform = 'youtube'`
      ).all().catch(() => ({ results: [] })),
      store.DB.prepare(
        `SELECT activity_id, title, activity_type, aliases_json, summary, source_ids_json
         FROM dayline_activities WHERE withdrawn = 0 ORDER BY activity_id ASC`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, broadcast_key, local_date, participation_role
         FROM dayline_activity_memberships ORDER BY local_date ASC`
      ).all(),
      store.DB.prepare(
        `SELECT broadcast_key, curation_source, display_title, role_label, what_happened, why_watch, manager_locked, withdrawn
         FROM dayline_curations`
      ).all(),
      store.DB.prepare(
        `SELECT video_no, title, broadcast_date, metadata_json FROM dayline_archive_summaries`
      ).all().catch(() => ({ results: [] })),
    ]);

    const curationByKey = new Map();
    for (const c of curRows || []) {
      if (c?.broadcast_key) curationByKey.set(c.broadcast_key, c);
    }
    const summaryByVodNo = new Map();
    for (const s of summaryRows || []) {
      let meta = {};
      try { meta = JSON.parse(s.metadata_json || '{}'); } catch { meta = {}; }
      summaryByVodNo.set(String(s.video_no), {
        title: s.title || '',
        headline: meta.headline || '',
        summary: String(meta.summary || '').slice(0, 500),
        topics: Array.isArray(meta.topics) ? meta.topics.slice(0, 8) : [],
      });
    }

    const allBroadcasts = (recordRows || []).map((r) => {
      let details = {};
      try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
      const sMs = Date.parse(r.start_at);
      const eMs = Date.parse(r.end_at);
      const durationHours = (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs)
        ? Math.round(((eMs - sMs) / 3_600_000) * 10) / 10
        : null;
      const changes = Array.isArray(details.changes)
        ? details.changes.slice(0, 8).map((c) => ({
            category: c?.category || '',
            title: String(c?.title || '').slice(0, 90),
            startOffsetSec: c?.startOffsetSec ?? null,
            durationSec: c?.durationSec ?? null,
          }))
        : [];
      const bKey = resolveRecordBroadcastKey(r);
      const cur = curationByKey.get(bKey) || null;
      const vodId = String(bKey).startsWith('chzzk:') ? String(bKey).slice(6) : '';
      const lokiSummary = vodId ? (summaryByVodNo.get(vodId) || null) : null;
      return {
        broadcastKey: bKey,
        date: r.local_date,
        durationHours,
        category: r.category || '',
        title: r.title || '',
        curationSource: cur?.curation_source || '',
        displayTitle: cur?.display_title || '',
        managerLocked: cur?.manager_locked === 1 || details?.managerLocked === true,
        withdrawn: cur?.withdrawn === 1 || details?.withdrawn === true,
        hasRichCuration: Boolean(
          cur
          && ['llm_blind', 'hybrid', 'manager'].includes(cur.curation_source)
          && String(cur.display_title || '').trim()
          && String(cur.what_happened || cur.why_watch || '').trim()
        ),
        peakViewers: details?.metrics?.peakViewers?.value ?? null,
        vodViews: details?.metrics?.vodViews?.value ?? null,
        ...(changes.length ? { changes } : {}),
        ...(lokiSummary ? { lokiSummary } : {}),
      };
    });

    const sameDayCounts = new Map();
    for (const b of allBroadcasts) {
      if (!b.date || b.withdrawn) continue;
      sameDayCounts.set(b.date, (sameDayCounts.get(b.date) || 0) + 1);
    }

    const broadcasts = packOverviewOnly
      ? allBroadcasts
          .filter((b) => !b.withdrawn)
          .slice()
          .sort((a, b) => String(b.date).localeCompare(String(a.date)))
          .slice(0, Math.max(maxBroadcasts, 40))
          .map((b) => ({
            broadcastKey: b.broadcastKey,
            date: b.date,
            category: b.category,
            title: b.title,
            ...(b.lokiSummary ? { lokiHeadline: b.lokiSummary.headline || b.lokiSummary.title || '' } : {}),
          }))
      : (incrementalOnly
          ? allBroadcasts
              .filter((b) => !b.withdrawn && !b.managerLocked && !b.hasRichCuration && !excludedBroadcastSet.has(b.broadcastKey))
              .slice()
              .sort((a, b) => String(b.date).localeCompare(String(a.date)))
              .slice(0, maxBroadcasts)
          : allBroadcasts.filter((b) => !b.withdrawn && !b.managerLocked && !excludedBroadcastSet.has(b.broadcastKey)));

    const relDatesByVideo = new Map();
    const hasEditLinkSet = new Set();
    for (const rel of relRows || []) {
      if (!rel?.video_id) continue;
      if (rel.relation === 'broadcast_edit') {
        hasEditLinkSet.add(rel.video_id);
        if (!relDatesByVideo.has(rel.video_id)) relDatesByVideo.set(rel.video_id, []);
        if (rel.local_date) relDatesByVideo.get(rel.video_id).push(rel.local_date);
      }
    }

    const allYoutubeEdits = (editRows || []).map((v) => {
      let meta = {};
      try { meta = JSON.parse(v.metadata_json || '{}'); } catch { meta = {}; }
      const bDates = relDatesByVideo.get(v.video_id) || (Array.isArray(meta.broadcastDates) ? meta.broadcastDates : []);
      const matchStatus = String(v.match_status || meta.matchStatus || 'unmatched');
      const primaryDate = bDates[0] || '';
      const sameDayCount = primaryDate ? (sameDayCounts.get(primaryDate) || 0) : 0;
      const compWin = parseCompilationCalendarWindow(v.title || '', v.published_on || '');
      const isCalendarWindowCompilation = Boolean(compWin.isCompilation && compWin.startDate && compWin.endDate);
      const effectivelyStandaloneLocked = meta.agentStandaloneLocked === true && !isCalendarWindowCompilation;
      const isAlreadyMatchedStatus = ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred', 'held'].includes(matchStatus);
      const needsBroadcastMatch = v.video_kind === 'youtube_edit'
        && meta.managerLocked !== true
        && !effectivelyStandaloneLocked
        && !meta.intervalVerified
        && !isAlreadyMatchedStatus
        && (!hasEditLinkSet.has(v.video_id) || matchStatus === 'unmatched' || (matchStatus === 'date_only' && sameDayCount > 1));
      return {
        videoId: v.video_id,
        videoKind: v.video_kind,
        publishedOn: v.published_on || '',
        broadcastDates: bDates,
        matchStatus,
        agentStandaloneLocked: meta.agentStandaloneLocked === true,
        needsBroadcastMatch,
        title: v.title || '',
        durationSeconds: meta.durationSeconds ?? null,
        topicHint: typeof meta.topicHint === 'string' ? meta.topicHint : '',
        explicitCategories: Array.isArray(meta.explicitCategories) ? meta.explicitCategories : [],
        explicitActivityIds: Array.isArray(meta.explicitActivityIds) ? meta.explicitActivityIds : [],
        curationSource: meta.curationSource || '',
        managerLocked: meta.managerLocked === true,
      };
    });
    const uncuratedEditOnly = allYoutubeEdits.filter((v) => (
      v.videoKind === 'youtube_edit'
      && !v.managerLocked
      && !excludedEditSet.has(v.videoId)
      && (
        ((!String(v.topicHint || '').trim() || !v.explicitCategories.length) && v.curationSource !== 'llm' && !v.agentStandaloneLocked)
        || v.needsBroadcastMatch
      )
    ));
    const selectedRawEdits = packOverviewOnly
      ? []
      : (incrementalOnly
          ? uncuratedEditOnly.slice(0, maxEdits)
          : allYoutubeEdits.filter((v) => !excludedEditSet.has(v.videoId)));
    const youtubeEdits = await Promise.all(selectedRawEdits.map(async (ed) => {
      if (!ed.needsBroadcastMatch) return ed;
      const pubOn = String(ed.publishedOn || '').trim();
      const compWin = parseCompilationCalendarWindow(ed.title, pubOn);
      const useCompWin = Boolean(compWin.isCompilation && compWin.startDate && compWin.endDate);
      const pubMs = pubOn ? Date.parse(`${pubOn}T23:59:59+09:00`) : NaN;
      const candidateBroadcasts = allBroadcasts
        .filter((b) => {
          if (b.withdrawn || isScheduleOrFragmentBroadcast(b)) return false;
          if (pubOn && b.date > pubOn) return false;
          if (useCompWin) {
            return b.date >= compWin.startDate && b.date <= compWin.endDate;
          }
          if (Number.isFinite(pubMs)) {
            const bMs = Date.parse(`${b.date}T00:00:00+09:00`);
            if (Number.isFinite(bMs) && (pubMs - bMs) > 90 * 86_400_000) return false;
          }
          return true;
        })
        .sort((a, b) => {
          const aSameDay = Array.isArray(ed.broadcastDates) && ed.broadcastDates.includes(a.date) ? 0 : 1;
          const bSameDay = Array.isArray(ed.broadcastDates) && ed.broadcastDates.includes(b.date) ? 0 : 1;
          return (aSameDay - bSameDay) || String(b.date).localeCompare(String(a.date));
        })
        .slice(0, useCompWin ? 35 : 10)
        .map((b) => ({
          broadcastKey: b.broadcastKey,
          date: b.date,
          title: b.title,
          category: b.category,
          ...(b.changes?.length ? { changes: b.changes.map((c) => c.title || c.category).filter(Boolean).slice(0, 5) } : {}),
          ...(b.lokiSummary ? { lokiHeadline: b.lokiSummary.headline || b.lokiSummary.title || '' } : {}),
        }));
      const isComp = isCompilationEditTitle(ed.title) || useCompWin;
      const transcriptExcerpt = await readCachedVttExcerptLocal(vttCacheDir, ed.videoId, isComp ? 2400 : 800, {
        multiScene: isComp,
        sceneWindows: isComp ? 16 : 10,
      });
      return {
        ...ed,
        ...(useCompWin ? { compilationWindow: { startDate: compWin.startDate, endDate: compWin.endDate } } : {}),
        candidateBroadcasts,
        ...(transcriptExcerpt ? { transcriptExcerpt } : {}),
      };
    }));

    const membersByAct = new Map();
    for (const m of memRows || []) {
      if (!membersByAct.has(m.activity_id)) membersByAct.set(m.activity_id, []);
      membersByAct.get(m.activity_id).push({
        broadcastKey: m.broadcast_key,
        date: m.local_date,
        role: m.participation_role,
      });
    }

    const currentActivities = (actRows || []).map((a) => {
      let srcIds = [];
      try { srcIds = JSON.parse(a.source_ids_json || '[]'); } catch { srcIds = []; }
      return {
        id: a.activity_id,
        title: a.title,
        type: a.activity_type === 'event' ? (srcIds.includes('watchparty') ? 'watchparty' : 'story') : a.activity_type,
        summary: a.summary || '',
        members: membersByAct.get(a.activity_id) || [],
      };
    });

    const signalBroadcasts = packOverviewOnly ? allBroadcasts.filter((b) => !b.withdrawn) : broadcasts;
    const signalEdits = packOverviewOnly ? allYoutubeEdits.filter((v) => !excludedEditSet.has(v.videoId)) : youtubeEdits;
    const bracketClusters = new Map();
    const worldcupMentions = [];
    const cupMentions = [];
    const watchpartyMentions = [];
    const serverMentions = [];
    const collabMentions = [];
    for (const b of signalBroadcasts) {
      for (const m of String(b.title || '').matchAll(/[\[【]([^\]】]{2,36})[\]】]/g)) {
        const tag = String(m[1] || '').trim();
        if (!tag || /^\d{2,4}[.\-/]\d{1,2}[.\-/]\d{1,2}$/.test(tag)) continue;
        if (wsCfg?.streamer?.name && tag.toLowerCase() === String(wsCfg.streamer.name).toLowerCase()) continue;
        const norm = tag.toLowerCase().replace(/\s+/g, '');
        if (!bracketClusters.has(norm)) bracketClusters.set(norm, { tag, dates: new Set(), count: 0 });
        bracketClusters.get(norm).dates.add(b.date);
        bracketClusters.get(norm).count += 1;
      }
      if (/월드컵/.test(b.title || '')) {
        worldcupMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
      if (/(?:대회|(?<![가-힣A-Za-z])컵(?![가-힣])|[가-힣A-Za-z]{2,}컵|내전|스크림|드래프트|결승|\bcup\b)/i.test(b.title || '')) {
        cupMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
      if (/같이\s*보기|입중계|중계방|응원방|watch\s*party|관전/i.test(b.title || '')) {
        watchpartyMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
      if (/서버|생존기|살아남기|밸리|타운|아일랜드|농장/.test(b.title || '')) {
        serverMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
      if (/합방|\bw\.|\bwith\b|내전|스크림/.test(b.title || '')) {
        collabMentions.push({ broadcastKey: b.broadcastKey, date: b.date, title: b.title });
      }
    }
    const candidateSignals = {
      bracketTags: [...bracketClusters.values()]
        .map((c) => ({ tag: c.tag, dates: [...c.dates].sort(), count: c.count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
        .slice(0, 60),
      worldcupMentions: worldcupMentions.slice(0, 40),
      cupMentions: cupMentions.slice(0, 60),
      watchpartyMentions: watchpartyMentions.slice(0, 80),
      serverMentions: serverMentions.slice(0, 80),
      collabMentions: collabMentions.slice(0, 80),
    };

    const hasWork = packOverviewOnly
      ? Boolean(broadcasts.length || allYoutubeEdits.length)
      : (incrementalOnly
          ? Boolean(broadcasts.length || uncuratedEditOnly.length)
          : Boolean(broadcasts.length || allYoutubeEdits.length));

    const corpus = {
      schema: 'cva-dayline.curation-corpus.v2',
      exportedAt: new Date(nowMs).toISOString(),
      incrementalOnly: Boolean(incrementalOnly),
      packOverviewOnly: Boolean(packOverviewOnly),
      hasWork,
      streamer: {
        name: wsCfg?.streamer?.name || '',
        channelId: wsCfg?.streamer?.channelId || '',
        youtubeChannelId: wsCfg?.streamer?.youtubeChannelId || '',
      },
      candidateSignals,
      llmOptimizationSignals: await (async () => {
        let aliasEngine = null;
        try {
          const eng = await loadSharedEngine(rootDir);
          let rawPack = null;
          const packCfgPath = `${paths.channelPackDir}/streamer.config.json`;
          if (existsSync(packCfgPath)) {
            const [s, t, c] = await Promise.all([
              readFile(packCfgPath, 'utf8').then(JSON.parse).catch(() => null),
              readFile(`${paths.channelPackDir}/taxonomy.json`, 'utf8').then(JSON.parse).catch(() => ({})),
              readFile(`${paths.channelPackDir}/curation-overrides.json`, 'utf8').then(JSON.parse).catch(() => ({})),
            ]);
            if (s) rawPack = { schemaVersion: 1, streamer: s, taxonomy: t, curation: c };
          }
          aliasEngine = rawPack && eng?.categoryAliases?.createCategoryAliasEngine
            ? eng.categoryAliases.createCategoryAliasEngine(rawPack)
            : eng?.categoryAliases;
        } catch {
          aliasEngine = null;
        }
        const uncategorizedEdits = [];
        for (const v of signalEdits) {
          if (v.videoKind !== 'youtube_edit') continue;
          const cats = aliasEngine?.detectTextCategories ? aliasEngine.detectTextCategories(v.title) : [];
          if (!cats.some((c) => c && c !== 'talk')) {
            uncategorizedEdits.push({ videoId: v.videoId, title: v.title, publishedOn: v.publishedOn });
          }
        }
        const crypticOrMultiPartBroadcasts = [];
        const rawCatCounts = new Map();
        const prefixCounts = new Map();
        for (const b of signalBroadcasts) {
          if (b.category) rawCatCounts.set(b.category, (rawCatCounts.get(b.category) || 0) + 1);
          for (const ch of b.changes || []) {
            if (ch?.category) rawCatCounts.set(ch.category, (rawCatCounts.get(ch.category) || 0) + 1);
          }
          const t = String(b.title || '').trim();
          const pm = /^(?:\[([^\]]{1,32})\]|【([^】]{1,32})】)/.exec(t);
          if (pm) {
            const pTxt = String(pm[1] || pm[2] || '').trim();
            if (pTxt) prefixCounts.set(pTxt, (prefixCounts.get(pTxt) || 0) + 1);
          }
          const isMultiPart = /\s(?:\+|·|\/)\s|(?:1부|2부|part\s*\d)/i.test(t) || (b.changes?.length || 0) >= 2;
          const isGeneric = /^(?:잡담|소통|겜|게임|방송|ㅎㅇ|하이|테스트|\?+)$/i.test(t);
          if (isMultiPart || isGeneric) {
            crypticOrMultiPartBroadcasts.push({
              broadcastKey: b.broadcastKey,
              date: b.date,
              title: b.title,
              category: b.category,
              changeCount: b.changes?.length || 0,
            });
          }
        }
        return {
          uncategorizedEdits: uncategorizedEdits.slice(0, 60),
          crypticOrMultiPartBroadcasts: crypticOrMultiPartBroadcasts.slice(0, 60),
          observedRawCategories: [...rawCatCounts.entries()]
            .map(([category, count]) => ({ category, count }))
            .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
          detectedTitlePrefixes: [...prefixCounts.entries()]
            .filter(([, count]) => count >= 2)
            .map(([prefix, count]) => ({ prefix, count }))
            .sort((a, b) => b.count - a.count || a.prefix.localeCompare(b.prefix))
            .slice(0, 40),
        };
      })(),
      broadcasts,
      youtubeEdits,
      currentActivities,
    };

    if (outPath) {
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify(corpus, null, 2) + '\n', 'utf8');
    }

    return {
      ok: true,
      hasWork,
      incrementalOnly: Boolean(incrementalOnly),
      workspace: paths.root,
      outPath: outPath || null,
      counts: {
        broadcasts: broadcasts.length,
        youtubeEdits: youtubeEdits.length,
        currentActivities: currentActivities.length,
      },
      corpus,
    };
  } finally {
    store.close();
  }
}

export async function applyCuratedActivities(workspaceDir, {
  inputPath = '',
  payload = null,
  replaceAuto = true,
  rootDir = undefined,
  nowMs = Date.now(),
} = {}) {
  return withActivityLock(workspaceDir, async () => {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = existsSync(paths.configPath)
    ? JSON.parse(await readFile(paths.configPath, 'utf8'))
    : {};
  const channelId = wsCfg?.streamer?.channelId || 'streamer';

  let raw = payload;
  if (!raw) {
    if (!inputPath) throw new Error('CURATE_INPUT_REQUIRED');
    raw = JSON.parse(await readFile(inputPath, 'utf8'));
  }
  const channelPackPatch = raw?.channelPackPatch && typeof raw.channelPackPatch === 'object' ? raw.channelPackPatch : null;
  const broadcastCurations = Array.isArray(raw?.broadcastCurations) ? raw.broadcastCurations : [];
  const editCurations = Array.isArray(raw?.editCurations) ? raw.editCurations : [];
  const hasActivitiesArray = Array.isArray(raw) || Array.isArray(raw?.activities);
  const activitiesIn = hasActivitiesArray
    ? (Array.isArray(raw) ? raw : raw.activities)
    : ((channelPackPatch || broadcastCurations.length || editCurations.length || Array.isArray(raw?.withdrawnIds)) ? [] : null);
  if (!activitiesIn) throw new Error('CURATE_ACTIVITIES_ARRAY_REQUIRED');
  const withdrawnIds = Array.isArray(raw?.withdrawnIds)
    ? raw.withdrawnIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];

  const nowIso = new Date(nowMs).toISOString();
  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: recordRows }, { results: existingActs }, { results: existingCurs }] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, details_json FROM broadcast_records WHERE local_date IS NOT NULL`
      ).all(),
      store.DB.prepare(
        `SELECT activity_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn FROM dayline_activities`
      ).all(),
      store.DB.prepare(
        `SELECT broadcast_key, manager_locked, withdrawn FROM dayline_curations`
      ).all(),
    ]);

    const lockedOrWithdrawnBroadcasts = new Set();
    for (const c of existingCurs || []) {
      if (c?.broadcast_key && (c.manager_locked === 1 || c.withdrawn === 1)) {
        lockedOrWithdrawnBroadcasts.add(c.broadcast_key);
      }
    }

    const recordByKey = new Map();
    const recordsByDate = new Map();
    for (const r of recordRows || []) {
      const broadcastKey = resolveRecordBroadcastKey(r);
      let rDetails = {};
      try { rDetails = JSON.parse(r.details_json || '{}'); } catch {}
      if (rDetails?.managerLocked === true || rDetails?.withdrawn === true) {
        lockedOrWithdrawnBroadcasts.add(broadcastKey);
        lockedOrWithdrawnBroadcasts.add(`record:${r.source}:${r.record_id}`);
      }
      const item = { broadcastKey, date: r.local_date };
      recordByKey.set(broadcastKey, item);
      if (!recordsByDate.has(r.local_date)) recordsByDate.set(r.local_date, []);
      recordsByDate.get(r.local_date).push(item);
    }

    const withdrawnExisting = new Set();
    const existingActById = new Map();
    const existingAutoIds = [];
    for (const row of existingActs || []) {
      let sources = [];
      try { sources = JSON.parse(row.source_ids_json || '[]'); } catch { sources = []; }
      if (row.withdrawn === 1) withdrawnExisting.add(row.activity_id);
      if (sources.includes('manager_locked') || sources.includes('manager')) {
        // Manager-locked activities stay untouched by automated culling.
      } else if (sources.includes('auto_extracted')) {
        existingAutoIds.push(row.activity_id);
      }
      existingActById.set(row.activity_id, row);
    }

    const statements = [];
    for (const wid of withdrawnIds) {
      statements.push(store.DB.prepare(
        `UPDATE dayline_activities SET withdrawn = 1, updated_at = ? WHERE activity_id = ?`
      ).bind(nowIso, wid));
      withdrawnExisting.add(wid);
    }

    const normalized = [];
    for (const item of activitiesIn) {
      if (!item || typeof item !== 'object') throw new Error('INVALID_CURATED_ACTIVITY_ENTRY');
      const title = String(item.title || '').trim();
      if (!title) throw new Error('CURATED_ACTIVITY_TITLE_REQUIRED');
      const rawType = String(item.type || item.activityType || '').trim().toLowerCase();
      if (!VALID_INPUT_TYPES.has(rawType)) {
        throw new Error(`INVALID_ACTIVITY_TYPE:${rawType}`);
      }
      const id = sanitizeActivityId(item.id || item.activityId, title, rawType);
      if (withdrawnExisting.has(id)) continue;

      const resolvedMembers = new Map();
      const addResolved = (broadcastKey, date, roleRaw = 'actual_participation', evidence = '') => {
        if (!broadcastKey || !date) return;
        const role = VALID_ROLES.has(roleRaw) ? roleRaw : 'actual_participation';
        const isActual = role === 'actual_participation' ? 1 : 0;
        const uniq = `${broadcastKey}|${date}|${role}`;
        if (!resolvedMembers.has(uniq)) {
          resolvedMembers.set(uniq, {
            broadcastKey,
            date,
            role,
            isActual,
            evidence: String(evidence || title).slice(0, 120),
          });
        }
      };

      for (const m of Array.isArray(item.members) ? item.members : []) {
        if (!m || typeof m !== 'object') continue;
        const rec = recordByKey.get(String(m.broadcastKey || ''));
        const date = String(m.date || rec?.date || '').trim();
        const bk = rec?.broadcastKey || String(m.broadcastKey || '').trim();
        addResolved(bk, date, String(m.role || 'actual_participation'), String(m.evidence || title));
      }
      for (const bkRaw of Array.isArray(item.broadcastKeys) ? item.broadcastKeys : []) {
        const rec = recordByKey.get(String(bkRaw || ''));
        if (rec) addResolved(rec.broadcastKey, rec.date, 'actual_participation', title);
      }
      const defaultRole = rawType === 'watchparty' ? 'spectating' : 'actual_participation';
      for (const dRaw of Array.isArray(item.dates) ? item.dates : []) {
        const dStr = String(dRaw || '').trim();
        for (const rec of recordsByDate.get(dStr) || []) {
          addResolved(rec.broadcastKey, rec.date, defaultRole, title);
        }
      }

      if (!resolvedMembers.size) continue;

      const dates = [...new Set([...resolvedMembers.values()].map((m) => m.date))].sort();
      const officialRanges = Array.isArray(item.officialRanges) && item.officialRanges.length
        ? item.officialRanges
        : dates.map((d) => ({ startDate: d, endDate: d }));
      const aliases = [...new Set([title, ...(Array.isArray(item.aliases) ? item.aliases.map((a) => String(a || '').trim()).filter(Boolean) : [])])];

      const semanticType = (rawType === 'story' || rawType === 'event') ? 'story' : rawType;
      normalized.push({
        id,
        title,
        semanticType,
        dbType: (semanticType === 'story' || semanticType === 'watchparty') ? 'event' : semanticType,
        aliases,
        officialRanges,
        summary: String(item.summary || `${dates[0]} ~ ${dates.at(-1)} (${dates.length}회)`),
        members: [...resolvedMembers.values()].map((m) => (
          semanticType === 'watchparty'
            ? { ...m, role: 'spectating', isActual: 0 }
            : m
        )),
      });
    }

    const appliedIds = new Set(normalized.map((a) => a.id));
    const deletedAutoIds = [];
    if (hasActivitiesArray && replaceAuto) {
      for (const autoId of existingAutoIds) {
        if (appliedIds.has(autoId) || withdrawnExisting.has(autoId)) continue;
        statements.push(store.DB.prepare('DELETE FROM dayline_activity_memberships WHERE activity_id = ?').bind(autoId));
        statements.push(store.DB.prepare('DELETE FROM dayline_activities WHERE activity_id = ?').bind(autoId));
        deletedAutoIds.push(autoId);
      }
    }

    for (const act of normalized) {
      const existingAct = !replaceAuto ? existingActById.get(act.id) : null;
      let mergedRanges = act.officialRanges;
      let mergedAliases = act.aliases;
      let mergedTitle = act.title;
      let mergedSummary = act.summary;
      let mergedSources = act.semanticType === 'watchparty'
        ? ['agent_curated', 'watchparty']
        : (act.semanticType === 'story' ? ['agent_curated', 'story'] : ['agent_curated']);
      let mergedDbType = act.dbType;
      if (existingAct && existingAct.withdrawn !== 1) {
        let prevRanges = [];
        let prevAliases = [];
        let prevSources = [];
        try { prevRanges = JSON.parse(existingAct.official_ranges_json || '[]'); } catch { prevRanges = []; }
        try { prevAliases = JSON.parse(existingAct.aliases_json || '[]'); } catch { prevAliases = []; }
        try { prevSources = JSON.parse(existingAct.source_ids_json || '[]'); } catch { prevSources = []; }
        const seenR = new Set();
        mergedRanges = [...(Array.isArray(prevRanges) ? prevRanges : []), ...(Array.isArray(act.officialRanges) ? act.officialRanges : [])]
          .filter((r) => r?.startDate && r?.endDate)
          .filter((r) => {
            const k = `${r.startDate}:${r.endDate}`;
            if (seenR.has(k)) return false;
            seenR.add(k);
            return true;
          })
          .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
        mergedAliases = [...new Set([...(Array.isArray(prevAliases) ? prevAliases : []), ...act.aliases])];
        if (String(existingAct.title || '').trim()) mergedTitle = existingAct.title;
        if (String(existingAct.summary || '').trim()) mergedSummary = existingAct.summary;
        mergedSources = [...new Set([...(Array.isArray(prevSources) ? prevSources : []), ...mergedSources])];
        if (existingAct.activity_type) mergedDbType = existingAct.activity_type;
      }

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
          withdrawn = 0,
          updated_at = excluded.updated_at
      `).bind(
        act.id,
        channelId,
        mergedTitle,
        mergedDbType,
        JSON.stringify(mergedRanges),
        JSON.stringify(mergedAliases),
        mergedSummary,
        JSON.stringify(mergedSources),
        nowIso,
      ));

      if (replaceAuto || !existingAct) {
        statements.push(store.DB.prepare(
          `DELETE FROM dayline_activity_memberships WHERE activity_id = ? AND COALESCE(evidence, '') NOT LIKE '%manager_locked%'`,
        ).bind(act.id));
      }
      for (const m of act.members) {
        statements.push(store.DB.prepare(`
          INSERT INTO dayline_activity_memberships
            (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(activity_id, broadcast_key, local_date, participation_role) DO UPDATE SET
            is_actual_participation = excluded.is_actual_participation,
            evidence = excluded.evidence,
            updated_at = excluded.updated_at
        `).bind(
          act.id,
          m.broadcastKey,
          m.date,
          m.role,
          m.isActual,
          m.evidence,
          JSON.stringify(['agent_curated']),
          nowIso,
        ));
      }
    }

    let broadcastCurationsApplied = 0;
    const broadcastDisplayOverrides = {};
    for (const bc of broadcastCurations) {
      const bKey = String(bc?.broadcastKey || '').trim();
      if (!bKey || lockedOrWithdrawnBroadcasts.has(bKey)) continue;
      const isKeyFlag = bc?.isKey === true ? 1 : (bc?.isKey === false ? 0 : null);
      const roleLabel = bc?.roleLabel != null ? String(bc.roleLabel).trim() : '';
      const displayTitle = bc?.displayTitle != null ? String(bc.displayTitle).trim() : '';
      let whatHappened = bc?.whatHappened != null ? String(bc.whatHappened).trim() : '';
      const whyWatch = bc?.whyWatch != null ? String(bc.whyWatch).trim() : '';
      if (displayTitle && !whatHappened && !whyWatch) {
        whatHappened = displayTitle;
      }
      const gameChaptersJson = Array.isArray(bc?.gameChapters) ? JSON.stringify(bc.gameChapters) : null;
      const scenesJson = Array.isArray(bc?.scenes) ? JSON.stringify(bc.scenes) : null;
      statements.push(store.DB.prepare(`
        INSERT INTO dayline_curations
          (broadcast_key, channel_id, is_key, curation_source, role_label, display_title, what_happened, why_watch, scenes_json, game_chapters_json, manager_locked, withdrawn, updated_at)
        VALUES (?, ?, COALESCE(?, 0), 'llm_blind', ?, ?, ?, ?, COALESCE(?, '[]'), COALESCE(?, '[]'), 0, 0, ?)
        ON CONFLICT(broadcast_key) DO UPDATE SET
          is_key = COALESCE(?, dayline_curations.is_key),
          curation_source = CASE WHEN dayline_curations.curation_source IN ('auto', 'quantitative', '') THEN 'llm_blind' ELSE dayline_curations.curation_source END,
          role_label = CASE WHEN ? <> '' THEN ? ELSE dayline_curations.role_label END,
          display_title = CASE WHEN ? <> '' THEN ? ELSE dayline_curations.display_title END,
          what_happened = CASE WHEN ? <> '' THEN ? ELSE dayline_curations.what_happened END,
          why_watch = CASE WHEN ? <> '' THEN ? ELSE dayline_curations.why_watch END,
          scenes_json = COALESCE(?, dayline_curations.scenes_json),
          game_chapters_json = COALESCE(?, dayline_curations.game_chapters_json),
          withdrawn = 0,
          updated_at = excluded.updated_at
        WHERE COALESCE(dayline_curations.manager_locked, 0) = 0
      `).bind(
        bKey, channelId, isKeyFlag, roleLabel, displayTitle, whatHappened, whyWatch, scenesJson, gameChaptersJson, nowIso,
        isKeyFlag, roleLabel, roleLabel, displayTitle, displayTitle, whatHappened, whatHappened, whyWatch, whyWatch, scenesJson, gameChaptersJson,
      ));
      if (displayTitle) {
        broadcastDisplayOverrides[bKey] = {
          title: displayTitle,
          ...(whyWatch ? { watchLead: whyWatch } : (whatHappened ? { watchLead: whatHappened } : {})),
          ...(roleLabel ? { tag: roleLabel } : {}),
        };
      }
      broadcastCurationsApplied += 1;
    }

    let editCurationsApplied = 0;
    const editDisplayOverrides = {};
    const explicitEditCategoriesPatch = {};
    const excludedEditCategoriesPatch = {};
    const explicitEditCollabPatch = {};
    const excludedEditCollabPatch = {};
    if (editCurations.length) {
      const [{ results: videoMetaRows }, { results: verifiedIntervalRows }] = await Promise.all([
        store.DB.prepare(
          `SELECT video_id, title, published_on, match_status, metadata_json, playback_status FROM dayline_archive_videos WHERE platform = 'youtube'`
        ).all(),
        store.DB.prepare(
          `SELECT DISTINCT edit_video_id FROM dayline_vodmatch_intervals WHERE edit_platform = 'youtube' AND status = 'verified'`
        ).all().catch(() => ({ results: [] })),
      ]);
      const verifiedIntervalSet = new Set((verifiedIntervalRows || []).map((r) => String(r?.edit_video_id || '').trim()).filter(Boolean));
      const metaByVideoId = new Map();
      for (const vr of videoMetaRows || []) {
        let meta = {};
        try { meta = JSON.parse(vr.metadata_json || '{}'); } catch { meta = {}; }
        metaByVideoId.set(vr.video_id, {
          meta,
          title: vr.title || '',
          publishedOn: vr.published_on || meta.publishedOn || '',
          matchStatus: vr.match_status || meta.matchStatus || 'unmatched',
          playbackStatus: vr.playback_status,
        });
      }
      const cleanStrList = (arr, limit = 8) => (
        Array.isArray(arr)
          ? [...new Set(arr.map((x) => String(x || '').trim().slice(0, 80)).filter(Boolean))].slice(0, limit)
          : null
      );
      for (const ec of editCurations) {
        const videoId = String(ec?.videoId || '').trim();
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
        const found = metaByVideoId.get(videoId);
        if (!found || found.playbackStatus === 'withdrawn' || found.meta?.managerLocked === true || found.meta?.withdrawn === true) {
          continue;
        }
        const topicHint = typeof ec?.topicHint === 'string' ? ec.topicHint.trim().replace(/\s+/g, ' ').slice(0, 220) : '';
        const explicitCats = cleanStrList(ec?.explicitCategories, 6);
        const excludedCats = cleanStrList(ec?.excludedCategories, 6);
        const explicitActs = cleanStrList(ec?.explicitActivityIds, 8);
        const excludedActs = cleanStrList(ec?.excludedActivityIds, 8);
        const matchConfidence = String(ec?.matchConfidence || '').trim().toLowerCase();
        const matchReason = typeof ec?.matchReason === 'string' ? ec.matchReason.trim().slice(0, 120) : '';
        const rawMatchedKeys = Array.isArray(ec?.matchedBroadcastKeys)
          ? ec.matchedBroadcastKeys
          : (ec?.matchedBroadcastKey ? [ec.matchedBroadcastKey] : []);
        const compWin = parseCompilationCalendarWindow(found.title || '', found.publishedOn || '');
        const isCalendarWindowCompilation = Boolean(compWin.isCompilation && compWin.startDate && compWin.endDate);
        const isImmutableMatch = Boolean(
          verifiedIntervalSet.has(videoId)
          || found.meta?.intervalVerified === true
          || ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred', 'held'].includes(found.matchStatus)
        );
        const validMatched = [];
        const confidenceAccepted = matchConfidence === 'high' || (isCalendarWindowCompilation && matchConfidence === 'medium');
        if (confidenceAccepted && !isImmutableMatch) {
          const seenKeys = new Set();
          for (const rawKey of rawMatchedKeys) {
            const bKey = String(rawKey || '').trim();
            if (!bKey || seenKeys.has(bKey)) continue;
            const rec = recordByKey.get(bKey);
            if (!rec?.date) continue;
            if (found.publishedOn && rec.date > found.publishedOn) continue;
            if (isCalendarWindowCompilation && (rec.date < compWin.startDate || rec.date > compWin.endDate)) continue;
            seenKeys.add(bKey);
            validMatched.push(rec);
          }
        }
        const hasCompCandidatesInWindow = isCalendarWindowCompilation && [...recordByKey.values()].some((r) => (
          r.date >= compWin.startDate
          && r.date <= compWin.endDate
          && (!found.publishedOn || r.date <= found.publishedOn)
        ));
        const clearStaleCompilationLock = isCalendarWindowCompilation && found.meta?.agentStandaloneLocked === true;
        const setStandaloneLock = matchConfidence === 'none' && !isCalendarWindowCompilation && !hasCompCandidatesInWindow && !isImmutableMatch;
        if (!topicHint && !explicitCats?.length && !excludedCats?.length && !explicitActs?.length && !excludedActs?.length && !validMatched.length && !setStandaloneLock && !clearStaleCompilationLock) {
          continue;
        }
        let nextMatchStatus = found.matchStatus;
        let nextBroadcastDates = Array.isArray(found.meta?.broadcastDates) ? found.meta.broadcastDates : [];
        const compilationEdit = isCompilationEditTitle(found.title);
        if (validMatched.length > 0) {
          nextBroadcastDates = [...new Set(validMatched.map((m) => m.date))].sort();
          nextMatchStatus = (compilationEdit || validMatched.length > 1 || nextBroadcastDates.length > 1) ? 'multi_broadcast' : 'verified_broadcast';
          statements.push(store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_edit'`,
          ).bind(videoId));
          const cleanReason = (matchReason || 'llm').replace(/[^\w\uAC00-\uD7A3:_-]+/g, '_');
          const keysByDate = new Map();
          for (const m of validMatched) {
            if (!keysByDate.has(m.date)) keysByDate.set(m.date, []);
            keysByDate.get(m.date).push(m.broadcastKey);
          }
          for (const [dt, bKeys] of keysByDate.entries()) {
            const targetTags = bKeys.map((k) => `target:${k}`).join(' ');
            statements.push(store.DB.prepare(
              `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
               VALUES ('youtube', ?, ?, 'broadcast_edit', ?, ?)
               ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence`,
            ).bind(videoId, dt, `https://www.youtube.com/watch?v=${videoId}`, `${targetTags} llm_curation_match:${cleanReason}`));
          }
        } else if (setStandaloneLock) {
          nextBroadcastDates = [];
          nextMatchStatus = 'unmatched';
          statements.push(store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_edit'`,
          ).bind(videoId));
        }
        const nextMeta = {
          ...found.meta,
          ...(topicHint ? { topicHint } : {}),
          ...(explicitCats?.length ? { explicitCategories: explicitCats } : {}),
          ...(excludedCats?.length ? { excludedCategories: excludedCats } : {}),
          ...(explicitActs?.length ? { explicitActivityIds: explicitActs } : {}),
          ...(excludedActs?.length ? { excludedActivityIds: excludedActs } : {}),
          ...(validMatched.length > 0
            ? { broadcastDates: nextBroadcastDates, matchStatus: nextMatchStatus, agentStandaloneLocked: false }
            : (clearStaleCompilationLock ? { agentStandaloneLocked: false } : {})),
          ...(setStandaloneLock ? { broadcastDates: [], matchStatus: 'unmatched', agentStandaloneLocked: true } : {}),
          curationSource: 'llm',
        };
        statements.push(store.DB.prepare(
          `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
        ).bind(nextMatchStatus, JSON.stringify(nextMeta), videoId));
        if (topicHint) editDisplayOverrides[videoId] = topicHint;
        if (explicitCats?.length) explicitEditCategoriesPatch[videoId] = explicitCats;
        if (excludedCats?.length) excludedEditCategoriesPatch[videoId] = excludedCats;
        if (explicitActs?.length) explicitEditCollabPatch[videoId] = explicitActs;
        if (excludedActs?.length) excludedEditCollabPatch[videoId] = excludedActs;
        editCurationsApplied += 1;
      }
    }

    if (statements.length) {
      await store.DB.batch(statements);
    }

    const maxBroadcastDate = (recordRows || [])
      .map((r) => String(r.local_date || ''))
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .at(-1) || '';
    if (maxBroadcastDate && (normalized.length > 0 || withdrawnIds.length > 0)) {
      await store.saveDaemonState({ activities_curated_through_date: maxBroadcastDate, updated_at: nowIso });
    }

    const storyIds = [];
    const collabIds = [];
    const serverIds = [];
    const tournamentIds = [];
    const watchpartyIds = [];
    const { results: liveActs } = await store.DB.prepare(
      `SELECT activity_id, activity_type, source_ids_json FROM dayline_activities WHERE withdrawn = 0`
    ).all();
    for (const row of liveActs || []) {
      let srcIds = [];
      try { srcIds = JSON.parse(row.source_ids_json || '[]'); } catch { srcIds = []; }
      if (srcIds.includes('watchparty')) watchpartyIds.push(row.activity_id);
      else if (row.activity_type === 'event') storyIds.push(row.activity_id);
      else if (row.activity_type === 'collab') collabIds.push(row.activity_id);
      else if (row.activity_type === 'server') serverIds.push(row.activity_id);
      else if (row.activity_type === 'tournament') tournamentIds.push(row.activity_id);
    }

    const mergedCurationPatch = {
      ...(channelPackPatch?.curation || {}),
      ...(Object.keys(explicitEditCategoriesPatch).length ? {
        explicitEditCategories: { ...(channelPackPatch?.curation?.explicitEditCategories || {}), ...explicitEditCategoriesPatch },
      } : {}),
      ...(Object.keys(excludedEditCategoriesPatch).length ? {
        excludedEditCategories: { ...(channelPackPatch?.curation?.excludedEditCategories || {}), ...excludedEditCategoriesPatch },
      } : {}),
      ...(Object.keys(explicitEditCollabPatch).length ? {
        explicitEditCollabTopics: { ...(channelPackPatch?.curation?.explicitEditCollabTopics || {}), ...explicitEditCollabPatch },
      } : {}),
      ...(Object.keys(excludedEditCollabPatch).length ? {
        excludedEditCollabTopics: { ...(channelPackPatch?.curation?.excludedEditCollabTopics || {}), ...excludedEditCollabPatch },
      } : {}),
      ...((Object.keys(broadcastDisplayOverrides).length || Object.keys(editDisplayOverrides).length || channelPackPatch?.curation?.displayCopy) ? {
        displayCopy: {
          ...(channelPackPatch?.curation?.displayCopy || {}),
          ...(Object.keys(broadcastDisplayOverrides).length ? {
            broadcasts: { ...(channelPackPatch?.curation?.displayCopy?.broadcasts || {}), ...broadcastDisplayOverrides },
          } : {}),
          ...(Object.keys(editDisplayOverrides).length ? {
            edits: { ...(channelPackPatch?.curation?.displayCopy?.edits || {}), ...editDisplayOverrides },
          } : {}),
        },
      } : {}),
    };

    const taxSync = await syncTaxonomyAndPackFiles(workspaceDir, {
      storyIds,
      collabIds,
      serverIds,
      tournamentIds,
      watchpartyIds,
      removeIds: [...withdrawnExisting],
      replaceAutoManagedIds: hasActivitiesArray && replaceAuto,
      previousManagedIds: deletedAutoIds,
      exclusiveBuckets: hasActivitiesArray,
      streamerPatch: channelPackPatch?.streamer || null,
      taxonomyPatch: channelPackPatch?.taxonomy || null,
      curationPatch: mergedCurationPatch,
      rootDir,
    });

    const cardsExport = await exportDaylineContentCards(store, workspaceDir, { nowMs });

    return {
      ok: true,
      appliedCount: normalized.length,
      deletedAutoCount: deletedAutoIds.length,
      withdrawnCount: withdrawnIds.length,
      broadcastCurationsApplied,
      editCurationsApplied,
      taxonomyUpdated: Boolean(taxSync.updated),
      packUpdated: Boolean(taxSync.updated),
      exportedContentCards: cardsExport.count,
      byType: {
        tournament: normalized.filter((a) => a.semanticType === 'tournament').length,
        server: normalized.filter((a) => a.semanticType === 'server').length,
        collab: normalized.filter((a) => a.semanticType === 'collab').length,
        story: normalized.filter((a) => a.semanticType === 'story').length,
        watchparty: normalized.filter((a) => a.semanticType === 'watchparty').length,
      },
    };
  } finally {
    store.close();
  }
  });
}
