import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readActivityBuckets, syncTaxonomyAndPackFiles } from './activity-extractor.mjs';
import { getAutomationOverview } from './automation-templates.mjs';
import { applyApprovedCafeCandidates, pollCafeNoticeBoard, scanCafeNotices } from './cafe-notice-reader.mjs';
import { loadSharedEngine } from './deps.mjs';
import { refreshWorkspaceSeedSnapshot } from './export-static.mjs';
import { importWorkspaceImage } from './image-store.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { pathToFileURL } from 'node:url';

export const STUDIO_CLI_COMMANDS = new Set([
  'plan-list',
  'plan-upsert',
  'plan-smart-add',
  'plan-remove',
  'schedule-meta',
  'record-list',
  'record-upsert',
  'record-delete',
  'link-upsert',
  'link-remove',
  'curation-edit',
  'activity-upsert',
  'lock',
  'withdraw',
  'artwork-set',
  'cafe-scan',
  'cafe-watch',
  'cafe-apply',
  'automation-status',
]);

async function loadWorkspaceContext(workspaceDir, rootDir) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = existsSync(paths.configPath)
    ? JSON.parse(await readFile(paths.configPath, 'utf8'))
    : {};
  const engine = await loadSharedEngine(rootDir);
  const store = await openDaylineStore(workspaceDir, { rootDir });
  return { paths, wsCfg, engine, store };
}

function parseJsonOrValue(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    return JSON.parse(trimmed);
  }
  return trimmed;
}

async function readInputPayload(flags = {}) {
  if (flags.input || flags.in) {
    return JSON.parse(await readFile(String(flags.input || flags.in), 'utf8'));
  }
  return {};
}

export async function runStudioCliCommand(command, workspaceDir, flags = {}, { rootDir = undefined } = {}) {
  const { paths, wsCfg, engine, store } = await loadWorkspaceContext(workspaceDir, rootDir);
  const studioApi = engine.studioApi;
  if (!studioApi) throw new Error('STUDIO_API_MODULE_UNAVAILABLE');
  const streamerName = wsCfg?.streamer?.name || 'Creator';
  const channelId = wsCfg?.streamer?.channelId || '';
  let mutated = false;
  let taxRefreshNeeded = false;

  try {
    if (command === 'plan-list') {
      const overview = await studioApi.getStudioOverview(store.DB, new URLSearchParams(), { streamerName });
      const sched = overview.scheduleState.published || overview.scheduleState.draft;
      const monthFilter = String(flags.month || '').trim();
      const events = (sched?.events || []).filter((e) => !monthFilter || String(e.date || '').startsWith(monthFilter));
      return {
        ok: true,
        publishedVersion: overview.scheduleState.publishedVersion,
        draftVersion: overview.scheduleState.draftVersion,
        notice: sched?.notice || '',
        decorations: sched?.decorations || {},
        linksByDate: sched?.linksByDate || {},
        events,
      };
    }

    if (command === 'plan-upsert') {
      const body = await readInputPayload(flags);
      let visual = body.visual && typeof body.visual === 'object' ? { ...body.visual } : undefined;
      if (flags['image-file'] || flags.file) {
        const imported = await importWorkspaceImage(workspaceDir, store.DB, String(flags['image-file'] || flags.file));
        visual = { ...(visual || {}), imageId: imported.imageId };
      } else if (flags['image-id'] || flags.imageId) {
        visual = { ...(visual || {}), imageId: String(flags['image-id'] || flags.imageId) };
      }
      const gameFlag = flags.game ?? flags['game-name'] ?? flags.gameName;
      const input = {
        ...body,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags.date ? { date: String(flags.date) } : {}),
        ...(flags.kind ? { kind: String(flags.kind) } : {}),
        ...(flags.status ? { status: String(flags.status) } : {}),
        ...(flags.time ? { time: String(flags.time) } : {}),
        ...(flags['start-at'] ? { startAt: String(flags['start-at']) } : {}),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(flags['display-name'] !== undefined ? { displayName: String(flags['display-name']) } : {}),
        ...(flags.condition !== undefined ? { condition: String(flags.condition) } : {}),
        ...(flags.details !== undefined ? { details: String(flags.details) } : {}),
        ...(gameFlag !== undefined ? { gameName: String(gameFlag) } : {}),
        ...(visual ? { visual } : {}),
        publish: flags.draft === true ? false : (body.publish ?? true),
      };
      const res = await studioApi.upsertSchedulePlanOp(store.DB, input, { streamerName, editorEmail: 'cli' });
      mutated = true;
      return res;
    }

    if (command === 'plan-remove') {
      const id = String(flags.id || '');
      const res = await studioApi.removeSchedulePlanOp(
        store.DB,
        { id, publish: flags.draft === true ? false : true },
        { streamerName, editorEmail: 'cli' },
      );
      mutated = true;
      return res;
    }

    if (command === 'plan-smart-add') {
      const parserPath = join(engine.layout.viewerTemplateDir, 'smart-schedule-parser.js');
      const parser = await import(pathToFileURL(parserPath).href);
      const rawText = String(flags.text || flags.input || '');
      if (!rawText.trim()) throw new Error('SMART_SCHEDULE_TEXT_REQUIRED');
      const items = parser.parseSmartScheduleText(rawText, {
        baseDate: String(flags['base-date'] || ''),
      });
      if (flags['dry-run']) {
        return { ok: true, dryRun: true, count: items.length, items };
      }
      if (!items.length) {
        return { ok: true, addedCount: 0, updatedCount: 0, items: [] };
      }
      const res = await studioApi.batchUpsertSchedulePlansOp(
        store.DB,
        { items, publish: flags.draft === true ? false : true },
        { streamerName, editorEmail: 'cli-smart' },
      );
      mutated = true;
      return res;
    }

    if (command === 'schedule-meta') {
      const body = await readInputPayload(flags);
      let decoImageId = flags['deco-image'] ? String(flags['deco-image']) : (body.decoration?.imageId || '');
      if (flags['deco-file'] || flags.file) {
        const imported = await importWorkspaceImage(workspaceDir, store.DB, String(flags['deco-file'] || flags.file));
        decoImageId = imported.imageId;
      }
      const input = {
        ...body,
        ...(flags.notice !== undefined ? { notice: String(flags.notice) } : {}),
        ...(flags.streamer !== undefined ? { streamer: String(flags.streamer) } : {}),
        ...(flags['inferred-rest-mode'] !== undefined ? { inferredRestMode: String(flags['inferred-rest-mode']) } : {}),
        ...(flags['deco-month'] ? {
          decoration: {
            month: String(flags['deco-month']),
            title: String(flags['deco-title'] || ''),
            theme: String(flags['deco-theme'] || 'orange'),
            imageId: decoImageId,
            remove: Boolean(flags.remove),
          },
        } : {}),
        publish: flags.draft === true ? false : (body.publish ?? true),
      };
      const res = await studioApi.updateScheduleMetaOp(store.DB, input, { streamerName, editorEmail: 'cli' });
      mutated = true;
      return res;
    }

    if (command === 'record-list') {
      const q = new URLSearchParams();
      if (flags.month) q.set('month', String(flags.month));
      if (flags.q) q.set('q', String(flags.q));
      if (flags.filter) q.set('filter', String(flags.filter));
      const overview = await studioApi.getStudioOverview(store.DB, q, { streamerName });
      return {
        ok: true,
        count: overview.broadcasts.length,
        broadcasts: overview.broadcasts,
      };
    }

    if (command === 'record-upsert') {
      const body = await readInputPayload(flags);
      const input = {
        ...body,
        ...(flags.source ? { source: String(flags.source), existingSource: String(flags.source) } : {}),
        ...(flags.id ? { existingId: String(flags.id), id: String(flags.id) } : {}),
        ...(flags['start-at'] ? { startAt: String(flags['start-at']) } : {}),
        ...(flags['end-at'] ? { endAt: String(flags['end-at']) } : {}),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(flags.category !== undefined ? { category: String(flags.category) } : {}),
        ...(flags['display-name'] !== undefined ? { displayName: String(flags['display-name']) } : {}),
        ...(flags.changes ? { changes: parseJsonOrValue(flags.changes) } : {}),
        ...(flags.locked !== undefined ? { managerLocked: flags.locked !== 'false' && flags.locked !== false } : {}),
        ...(flags.withdrawn !== undefined ? { withdrawn: flags.withdrawn !== 'false' && flags.withdrawn !== false } : {}),
      };
      const res = await studioApi.upsertRecordStudioOp(store.DB, input);
      mutated = true;
      return res;
    }

    if (command === 'record-delete') {
      const res = await studioApi.deleteOrWithdrawRecordOp(store.DB, {
        source: String(flags.source || 'manual'),
        recordId: String(flags.id || ''),
        hardDelete: Boolean(flags.hard),
      });
      mutated = true;
      return res;
    }

    if (command === 'link-upsert' || command === 'link-remove') {
      if (flags.video) {
        const keys = flags.broadcast
          ? String(flags.broadcast).split(',').map((s) => s.trim()).filter(Boolean)
          : [];
        const resolvedMode = flags.standalone
          ? 'standalone'
          : (command === 'link-remove'
            ? (flags.mode ? String(flags.mode) : 'unlink')
            : (flags.mode ? String(flags.mode) : (keys.length ? 'match' : 'standalone')));
        const res = await studioApi.relinkVideoStudioOp(store.DB, {
          platform: String(flags.platform || 'youtube'),
          videoId: String(flags.video),
          broadcastKeys: keys,
          mode: resolvedMode,
          standalone: Boolean(flags.standalone),
          clearLinks: command === 'link-remove',
          ...(flags.relation ? { relation: String(flags.relation) } : {}),
          ...(flags.topic !== undefined ? { topicHint: String(flags.topic) } : {}),
        });
        mutated = true;
        return res;
      }
      const date = String(flags.date || '').trim();
      const url = String(flags.url || '').trim();
      if (!date) throw new Error('DATE_OR_VIDEO_REQUIRED');
      const overview = await studioApi.getStudioOverview(store.DB, new URLSearchParams(), { streamerName });
      const curLinks = overview.scheduleState.draft?.linksByDate?.[date] || [];
      let nextLinks;
      if (command === 'link-remove') {
        nextLinks = url ? curLinks.filter((l) => l.url !== url) : [];
      } else {
        if (!url) throw new Error('LINK_URL_REQUIRED');
        const entry = {
          url,
          ...(flags.label ? { label: String(flags.label) } : {}),
          ...(flags.relation ? { relation: String(flags.relation) } : {}),
          ...(flags['published-on'] ? { publishedOn: String(flags['published-on']) } : {}),
        };
        nextLinks = [...curLinks.filter((l) => l.url !== url), entry];
      }
      const res = await studioApi.updateScheduleMetaOp(
        store.DB,
        { linksByDate: { [date]: nextLinks }, publish: flags.draft === true ? false : true },
        { streamerName, editorEmail: 'cli' },
      );
      mutated = true;
      return res;
    }

    if (command === 'curation-edit') {
      const body = await readInputPayload(flags);
      const actIdsRaw = flags.activities !== undefined
        ? String(flags.activities).split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const input = {
        ...body,
        ...(flags.broadcast ? { broadcastKey: String(flags.broadcast) } : {}),
        ...(flags['display-title'] !== undefined ? { displayTitle: String(flags['display-title']) } : {}),
        ...(flags['role-label'] !== undefined ? { roleLabel: String(flags['role-label']) } : {}),
        ...(flags['what-happened'] !== undefined ? { whatHappened: String(flags['what-happened']) } : {}),
        ...(flags['why-watch'] !== undefined ? { whyWatch: String(flags['why-watch']) } : {}),
        ...(flags.key !== undefined ? { isKey: flags.key !== 'false' && flags.key !== false } : {}),
        ...(actIdsRaw !== undefined ? { activityIds: actIdsRaw } : {}),
        managerLocked: flags.locked !== undefined ? (flags.locked !== 'false' && flags.locked !== false) : (body.managerLocked ?? true),
      };
      const res = await studioApi.editBroadcastCurationOp(store.DB, input, { channelId });
      mutated = true;
      taxRefreshNeeded = Array.isArray(input.activityIds);
      return res;
    }

    if (command === 'activity-upsert') {
      const body = await readInputPayload(flags);
      const broadcastKeys = flags.broadcasts !== undefined
        ? String(flags.broadcasts).split(',').map((s) => s.trim()).filter(Boolean)
        : body.broadcastKeys;
      const aliases = flags.aliases !== undefined
        ? String(flags.aliases).split(',').map((s) => s.trim()).filter(Boolean)
        : body.aliases;
      const input = {
        ...body,
        ...(flags.id ? { activityId: String(flags.id) } : {}),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(flags.type ? { activityType: String(flags.type) } : {}),
        ...(flags.summary !== undefined ? { summary: String(flags.summary) } : {}),
        ...(flags['merge-from'] ? { mergeFromActivityId: String(flags['merge-from']) } : {}),
        ...(broadcastKeys !== undefined ? { broadcastKeys } : {}),
        ...(aliases !== undefined ? { aliases } : {}),
      };
      const res = await studioApi.upsertActivityGroupOp(store.DB, input, { channelId });
      mutated = true;
      taxRefreshNeeded = true;
      return res;
    }

    if (command === 'lock' || command === 'withdraw') {
      const targetType = String(flags.type || 'broadcast');
      const targetKey = String(flags.key || flags.id || flags.broadcast || flags.video || '');
      const enable = flags.off !== true && flags.restore !== true;
      const res = await studioApi.setLockOrWithdrawOp(store.DB, {
        targetType,
        targetKey,
        ...(command === 'lock' ? { managerLocked: enable } : { withdrawn: enable }),
      });
      mutated = true;
      taxRefreshNeeded = targetType === 'activity';
      return res;
    }

    if (command === 'artwork-set') {
      let imageId = String(flags['image-id'] || '');
      if (!flags.remove && flags.file) {
        const imported = await importWorkspaceImage(workspaceDir, store.DB, String(flags.file));
        imageId = imported.imageId;
      }
      const res = await studioApi.setGameArtworkOp(store.DB, {
        gameName: String(flags.game || flags.name || ''),
        imageId,
        remove: Boolean(flags.remove),
      });
      mutated = true;
      return res;
    }

    if (command === 'cafe-scan') {
      const explicitEnabled = flags.enabled === true || flags.enabled === 'true'
        ? true
        : ((flags.enabled === false || flags.enabled === 'false') ? false : undefined);
      const scanRes = await scanCafeNotices(workspaceDir, {
        enabled: explicitEnabled,
        articleUrl: flags.url || flags['article-url'] || flags['board-url'] || undefined,
        cdpPort: flags['cdp-port'] ? Number(flags['cdp-port']) : undefined,
        author: flags.author || undefined,
      });
      if (flags.out && scanRes.candidates) {
        await writeFile(String(flags.out), JSON.stringify(scanRes, null, 2) + '\n', 'utf8');
      }
      return scanRes;
    }

    if (command === 'cafe-watch') {
      if (flags.url || flags.author || flags['apply-mode']) {
        const nextCfg = {
          ...wsCfg,
          cafe: {
            ...(wsCfg.cafe || {}),
            enabled: flags.enabled === false ? false : true,
            ...(flags.url ? { noticeBoardUrl: String(flags.url) } : {}),
            ...(flags.author !== undefined ? { designatedAuthor: String(flags.author) } : {}),
            ...(flags['apply-mode'] ? { applyMode: String(flags['apply-mode']) } : {}),
          },
        };
        await writeFile(paths.configPath, JSON.stringify(nextCfg, null, 2) + '\n', 'utf8');
      }
      const watchRes = await pollCafeNoticeBoard(workspaceDir, {
        enabled: flags.enabled === false ? false : true,
        boardUrl: flags.url || flags['board-url'] || undefined,
        author: flags.author || undefined,
        applyMode: flags['apply-mode'] || undefined,
        cdpPort: flags['cdp-port'] ? Number(flags['cdp-port']) : undefined,
        forceRescan: Boolean(flags['force-rescan']),
        rootDir,
      });
      if (watchRes.autoAppliedCount > 0) mutated = true;
      return watchRes;
    }

    if (command === 'automation-status') {
      const ov = await studioApi.getStudioOverview(store.DB, new URLSearchParams(), { streamerName });
      const status = await getAutomationOverview(workspaceDir, { store, liveServerRunning: false });
      return {
        ...status,
        counts: ov.counts,
      };
    }

    if (command === 'cafe-apply') {
      const candidateIds = flags.ids
        ? String(flags.ids).split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const applyRes = await applyApprovedCafeCandidates(workspaceDir, {
        confirmApproved: flags.confirm === true || flags.confirm === 'true' || flags['confirm-approved'] === true || flags['confirm-approved'] === 'true',
        candidateIds,
        inputPath: flags.input || flags.in ? String(flags.input || flags.in) : '',
        publish: flags.draft === true ? false : true,
        rootDir,
      });
      return applyRes;
    }

    throw new Error(`UNKNOWN_STUDIO_CLI_COMMAND:${command}`);
  } finally {
    if (taxRefreshNeeded) {
      const buckets = await readActivityBuckets(store.DB);
      await syncTaxonomyAndPackFiles(paths.root, { ...buckets, exclusiveBuckets: true, rootDir });
    }
    store.close();
    if (mutated) {
      await refreshWorkspaceSeedSnapshot(workspaceDir, { rootDir }).catch(() => {});
    }
  }
}
