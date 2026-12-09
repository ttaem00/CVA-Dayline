import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadSharedEngine } from './deps.mjs';
import { openDaylineStore, resolveWorkspacePaths } from './store.mjs';

async function resolvePeerSource(sourceSpec, engine, { allowLoopback = true, fetchFn = globalThis.fetch } = {}) {
  const raw = String(sourceSpec || '').trim();
  if (!raw) throw new Error('EMPTY_PEER_SOURCE');

  if (/^https?:\/\//i.test(raw)) {
    return engine.publicScheduleFeed.fetchRemoteScheduleFeed(raw, { allowLoopback, fetchFn });
  }

  const abs = resolve(raw);
  if (!existsSync(abs)) {
    throw new Error(`PEER_FILE_NOT_FOUND:${abs}`);
  }
  const text = await readFile(abs, 'utf8');
  if (abs.toLowerCase().endsWith('.ics') || text.trim().startsWith('BEGIN:VCALENDAR')) {
    return { ...engine.publicScheduleFeed.parseScheduleIcs(text), sourceUrl: abs };
  }
  const json = JSON.parse(text);
  if (json?.schema === 'cva.public-schedule.v1' || Array.isArray(json?.events)) {
    return {
      schema: 'cva.public-schedule.v1',
      streamer: json.streamer || { name: 'Peer', slug: 'peer' },
      timezone: json.timezone || 'Asia/Seoul',
      typicalStreamWindow: json.typicalStreamWindow || null,
      events: Array.isArray(json.events) ? json.events : [],
      sourceUrl: abs,
    };
  }
  if (json?.schedule && Array.isArray(json.schedule.events)) {
    return {
      schema: 'cva.public-schedule.v1',
      streamer: { name: json.schedule.streamer || 'Peer', slug: 'peer' },
      timezone: json.schedule.timezone || 'Asia/Seoul',
      events: json.schedule.events,
      sourceUrl: abs,
    };
  }
  throw new Error(`UNSUPPORTED_PEER_JSON:${abs}`);
}

export async function findCollabFreeSlots({
  workspace = '',
  includeSelf = true,
  peers = [],
  fromDate = undefined,
  days = 14,
  minMinutes = 120,
  windowKst = '18:00-24:00',
  includeTentative = true,
  allowLoopback = true,
  fetchFn = globalThis.fetch,
  rootDir = undefined,
} = {}) {
  const engine = await loadSharedEngine(rootDir);
  const participants = [];
  const errors = [];

  if (includeSelf && workspace) {
    const paths = resolveWorkspacePaths(workspace);
    if (existsSync(paths.dbPath)) {
      const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
      const store = await openDaylineStore(workspace, { rootDir });
      try {
        const localFeed = await engine.publicScheduleFeed.buildPublicScheduleFeed(store.DB, {
          streamer: wsCfg?.streamer?.name || 'Creator',
          slug: wsCfg?.streamer?.slug || 'creator',
          channelId: wsCfg?.streamer?.channelId || '',
          publicUrl: wsCfg?.streamer?.publicOrigin ? `${wsCfg.streamer.publicOrigin}${wsCfg.streamer.basePath || ''}/` : '',
        });
        participants.push(localFeed);
      } finally {
        store.close();
      }
    }
  }

  for (const spec of peers) {
    try {
      participants.push(await resolvePeerSource(spec, engine, { allowLoopback, fetchFn }));
    } catch (err) {
      errors.push({ source: spec, error: err?.message || 'PEER_LOAD_FAILED' });
    }
  }

  if (!participants.length) {
    throw new Error('NO_VALID_PARTICIPANT_SCHEDULES');
  }

  const slotsRes = engine.publicScheduleFeed.computeCollabFreeSlots(participants, {
    fromDate,
    days,
    minMinutes,
    windowKst,
    includeTentative,
  });
  return {
    ok: true,
    ...slotsRes,
    errors,
    ...engine.publicScheduleFeed.formatCollabProposalMessages(slotsRes),
  };
}

export async function runCollabFindCli(workspaceDir, flags = {}, { rootDir = undefined } = {}) {
  const peerArgs = [];
  if (Array.isArray(flags.peer)) peerArgs.push(...flags.peer);
  else if (typeof flags.peer === 'string') peerArgs.push(flags.peer);
  if (typeof flags.peers === 'string') {
    peerArgs.push(...flags.peers.split(',').map((s) => s.trim()).filter(Boolean));
  }
  const res = await findCollabFreeSlots({
    workspace: flags['no-self'] ? '' : workspaceDir,
    includeSelf: !Boolean(flags['no-self']),
    peers: peerArgs,
    fromDate: flags.from ? String(flags.from) : undefined,
    days: flags.days !== undefined ? Number(flags.days) : 14,
    minMinutes: flags['min-minutes'] !== undefined ? Number(flags['min-minutes']) : 120,
    windowKst: flags.window ? String(flags.window) : '18:00-24:00',
    includeTentative: !Boolean(flags['no-tentative']),
    allowLoopback: flags['allow-loopback'] !== 'false',
    rootDir,
  });
  if (flags.out) {
    await writeFile(String(flags.out), JSON.stringify(res, null, 2) + '\n', 'utf8');
  }
  return res;
}
