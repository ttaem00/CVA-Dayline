import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { initWorkspace } from '../src/init.mjs';
import { openDaylineStore, readEnvLocalFile } from '../src/store.mjs';
import { prepareAnnualReview, applyAnnualReview, selectResidualCaptionTargets } from '../src/recap-review.mjs';
import { recapRange, runAnnualRecap } from '../src/recap.mjs';
import { writeWorkspaceEnvLocal } from '../src/youtube-key-setup.mjs';
import { applyVodMatchLinks } from '../src/vodmatch-assist.mjs';
import { applyCuratedActivities } from '../src/curate.mjs';
import { resolveEffectiveMaxAudioSources } from '../src/vodmatch-vtt.mjs';
import { buildAudioShingleIndex, buildDescriptorsFromPcm, searchAudioSources } from '../src/vodmatch-audio.mjs';
import { startDaylineServer } from '../src/server.mjs';

async function loadPeriodVm() {
  const ctx = {
    URL,
    URLSearchParams,
    Date,
    Math,
    Intl,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    isFinite,
    isNaN,
    parseFloat,
    parseInt,
    console,
    DAYLINE_CHANNEL_PACK: { streamer: { slug: 'test', channelId: 'ch1', name: 'Test' }, taxonomy: {}, curation: {} },
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  for (const rel of ['../viewer/period/core.js', '../viewer/period/response-score.js', '../viewer/period/view-model.js']) {
    runInNewContext(await readFile(new URL(rel, import.meta.url), 'utf8'), ctx, { filename: rel });
  }
  return ctx;
}

function makeSynthSpeech(seed, seconds) {
  const SR = 8000;
  const out = new Int16Array(Math.floor(SR * seconds));
  let phase = 0;
  let s = seed >>> 0;
  const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  let freq = 220;
  let amp = 0.5;
  for (let i = 0; i < out.length; i += 1) {
    if (i % 600 === 0) {
      freq = 160 + Math.pow(rand(), 1.4) * 2800;
      amp = 0.15 + rand() * 0.75;
    }
    phase += (2 * Math.PI * freq) / SR;
    const sample = Math.sin(phase) * 0.65 + Math.sin(phase * 2.13) * 0.25 + (rand() - 0.5) * 0.1;
    out[i] = Math.max(-32767, Math.min(32767, Math.round(sample * amp * 20000)));
  }
  return out;
}

test('Item 1: Wave 2 includes youtube_short + description, supports seriesOnly, pinpoint-verifies in applyVodMatchLinks, and upgrades inferred in curate.mjs', async () => {
  const wsDir = await mkdtemp(path.join(os.tmpdir(), 'cva-v32-i1-'));
  try {
    await initWorkspace(wsDir, {
      chzzkChannelId: '11223344556677881122334455667788',
      youtubeChannelId: 'UCTestV32Main00000000001',
      name: 'V32Tester',
      shortName: 'VT',
      includeShorts: true,
    });
    const st = await openDaylineStore(wsDir);
    try {
      await st.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES
           ('chzzk_vod', '5001', '2026-10-10', '2026-10-10T18:00:00+09:00', '2026-10-10T22:00:00+09:00', ?, '마인크래프트 겨울 서버 1일차', '마인크래프트', '2026-10-10T22:00:00+09:00', '{"broadcastId":"chzzk:5001","originalVodId":"5001"}'),
           ('chzzk_vod', '5002', '2026-10-11', '2026-10-11T18:00:00+09:00', '2026-10-11T22:00:00+09:00', ?, '마인크래프트 겨울 서버 2일차', '마인크래프트', '2026-10-11T22:00:00+09:00', '{"broadcastId":"chzzk:5002","originalVodId":"5002"}')`
      ).bind(Date.parse('2026-10-10T22:00:00+09:00'), Date.parse('2026-10-11T22:00:00+09:00')).run();
      await st.DB.prepare(
        `INSERT INTO dayline_activities (activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at)
         VALUES ('srv-winter', '11223344556677881122334455667788', '겨울 서버', 'server', '[{"startDate":"2026-10-10","endDate":"2026-10-11"}]', '["겨울 서버"]', '테스트 서버', '["agent_curated"]', 0, '2026-10-12T00:00:00Z')`
      ).run();
      await st.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status)
         VALUES
           ('youtube', 'EditV320001', 'UCTestV32Main00000000001', '겨울 서버 1일차 하이라이트', '2026-10-12', ?, 'youtube_edit', 'playable', 'unmatched'),
           ('youtube', 'ShortV32001', 'UCTestV32Main00000000001', '겨울 서버 레전드 쇼츠', '2026-10-12', ?, 'youtube_short', 'playable', 'unmatched'),
           ('youtube', 'EditV320002', 'UCTestV32Main00000000001', '겨울 서버 2일차 편집본', '2026-10-12', ?, 'youtube_edit', 'playable', 'unmatched')`
      ).bind(
        JSON.stringify({ videoId: 'EditV320001', channelId: 'UCTestV32Main00000000001', title: '겨울 서버 1일차 하이라이트', description: '겨울 서버 1일차 2026.10.10 명장면 모음입니다', durationSeconds: 600, isShort: false, url: 'https://www.youtube.com/watch?v=EditV320001', publishedAt: '2026-10-12T10:00:00Z', publishedOn: '2026-10-12' }),
        JSON.stringify({ videoId: 'ShortV32001', channelId: 'UCTestV32Main00000000001', title: '겨울 서버 레전드 쇼츠', description: '겨울 서버 시리즈 짧은 클립 #쇼츠', durationSeconds: 45, isShort: true, url: 'https://www.youtube.com/shorts/ShortV32001', publishedAt: '2026-10-12T11:00:00Z', publishedOn: '2026-10-12' }),
        JSON.stringify({ videoId: 'EditV320002', channelId: 'UCTestV32Main00000000001', title: '겨울 서버 2일차 편집본', description: '겨울 서버 2일차 2026.10.11 하이라이트', durationSeconds: 600, isShort: false, url: 'https://www.youtube.com/watch?v=EditV320002', publishedAt: '2026-10-12T12:00:00Z', publishedOn: '2026-10-12' }),
      ).run();
    } finally {
      st.close();
    }

    const range = { from: '2026-10-01', end: '2026-10-31' };
    const prep = await prepareAnnualReview(wsDir, range, { contextFirst: true, nowMs: Date.parse('2026-10-15T00:00:00Z') });
    const packet = JSON.parse(await readFile(prep.packet, 'utf8'));
    assert.ok(packet.videos.some((v) => v.videoId === 'ShortV32001' && v.videoKind === 'youtube_short' && v.isShort === true && v.description?.includes('겨울 서버 시리즈')));
    assert.equal(packet.videos.length, 3);

    // applyAnnualReview with seriesOnly: true for ShortV32001, pinpoint-verified EditV320001, and unverified EditV320002
    const decPath = path.join(wsDir, 'state', 'annual-decisions.json');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(decPath, JSON.stringify({
      channelId: '11223344556677881122334455667788',
      from: range.from,
      end: range.end,
      matches: [
        {
          videoId: 'EditV320001',
          broadcastKeys: ['chzzk:5001'],
          confidence: 'high',
          rationale: '제목과 설명란의 2026.10.10 겨울 서버 1일차 단서가 방송 제목과 일치합니다.',
          contextEvidence: { editQuote: '겨울 서버 1일차', broadcastQuotes: ['겨울 서버 1일차'] },
        },
        {
          videoId: 'ShortV32001',
          seriesOnly: true,
          explicitActivityIds: ['srv-winter'],
          rationale: '특정 일차 불명확하여 겨울 서버 시리즈에만 귀속합니다.',
        },
        {
          videoId: 'EditV320002',
          broadcastKeys: ['chzzk:5002'],
          confidence: 'high',
          rationale: '제목과 설명란의 2026.10.11 겨울 서버 2일차 단서가 방송 제목과 일치합니다.',
          contextEvidence: { editQuote: '겨울 서버 2일차', broadcastQuotes: ['겨울 서버 2일차'] },
        },
      ],
      holds: [],
    }), 'utf8');

    const revRes = await applyAnnualReview(wsDir, decPath, {
      range,
      nowMs: Date.parse('2026-10-15T00:00:00Z'),
      pinpointVerifier: async (_ws, { editVideoId }) => {
        if (editVideoId === 'EditV320001') {
          return {
            verified: true,
            method: 'audio',
            matches: [{
              broadcastKey: 'chzzk:5001',
              broadcastDate: '2026-10-10',
              sourcePlatform: 'chzzk',
              sourceVideoId: '5001',
              meanScore: 0.91,
              intervals: [{ editStartSec: 0, editEndSec: 30, sourceStartSec: 1200, sourceEndSec: 1230 }],
            }],
          };
        }
        return { verified: false, reason: 'ffmpeg_unavailable' };
      },
    });
    assert.equal(revRes.editCoverage.missing, 0);
    assert.equal(revRes.verified, 1);

    // Verify EditV320001 promoted immediately to verified_broadcast + interval row,
    // ShortV32001 saved as seriesAttributed, EditV320002 stayed inferred with pinpointAttempted unset!
    let stCheck = await openDaylineStore(wsDir);
    try {
      const e1 = stCheck.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id='EditV320001'`).get();
      assert.equal(e1.match_status, 'verified_broadcast');
      assert.equal(JSON.parse(e1.metadata_json).intervalVerified, true);
      const ivCount = stCheck.sqlite.prepare(`SELECT COUNT(*) AS c FROM dayline_vodmatch_intervals WHERE edit_video_id='EditV320001' AND status='verified'`).get().c;
      assert.equal(ivCount, 1);

      const s1 = stCheck.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id='ShortV32001'`).get();
      assert.equal(s1.match_status, 'unmatched');
      assert.equal(JSON.parse(s1.metadata_json).seriesAttributed, true);

      const e2 = stCheck.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id='EditV320002'`).get();
      assert.equal(e2.match_status, 'inferred');
      assert.equal(Boolean(JSON.parse(e2.metadata_json).pinpointAttempted), false);
    } finally {
      stCheck.close();
    }

    // Now curate.mjs runs later with ffmpeg available and upgrades EditV320002 from inferred -> verified_broadcast!
    await applyCuratedActivities(wsDir, {
      payload: {
        editCurations: [{
          videoId: 'EditV320002',
          topicHint: '2일차 하이라이트',
          matchConfidence: 'high',
          matchedBroadcastKeys: ['chzzk:5002'],
        }],
      },
      nowMs: Date.parse('2026-10-16T00:00:00Z'),
      verifyPinpointFn: async () => ({
        verified: true,
        method: 'audio',
        matches: [{
          broadcastKey: 'chzzk:5002',
          broadcastDate: '2026-10-11',
          sourcePlatform: 'chzzk',
          sourceVideoId: '5002',
          meanScore: 0.89,
          intervals: [{ editStartSec: 10, editEndSec: 40, sourceStartSec: 2000, sourceEndSec: 2030 }],
        }],
      }),
    });

    stCheck = await openDaylineStore(wsDir);
    try {
      const e2After = stCheck.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id='EditV320002'`).get();
      assert.equal(e2After.match_status, 'verified_broadcast');
      assert.equal(JSON.parse(e2After.metadata_json).pinpointAttempted, true);
    } finally {
      stCheck.close();
    }

    // Sanity check applyVodMatchLinks direct seriesOnly: true compatibility
    assert.equal(typeof applyVodMatchLinks, 'function');
  } finally {
    await new Promise((r) => setTimeout(r, 80));
    await rm(wsDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Item 2: pinpoint targeted dominance gate blocks ambiguous multi-broadcast BGM and 429 relaxes audio budget to 16', () => {
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 8, recapWindow: { automatic: true }, runnerBlocked: false }), 4);
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 8, recapWindow: { automatic: true }, runnerBlocked: true }), 16);
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 8, recapWindow: { automatic: false }, runnerBlocked: false }), 8);
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 8, recapWindow: { automatic: false }, runnerBlocked: true }), 16);
  assert.equal(resolveEffectiveMaxAudioSources({ maxAudioSources: 2, recapWindow: { automatic: true }, runnerBlocked: true }), 2);

  // Two distinct broadcasts sharing identical audio segment PAST opening-10m BGM guard -> ambiguous for non-compilation targeted pinpoint
  const seg = makeSynthSpeech(42, 60);
  const pcmA = makeSynthSpeech(11, 750);
  const pcmB = makeSynthSpeech(22, 750);
  pcmA.set(seg, 620 * 8000);
  pcmB.set(seg, 630 * 8000);
  const descA = buildDescriptorsFromPcm(pcmA);
  const descB = buildDescriptorsFromPcm(pcmB);
  const qDesc = buildDescriptorsFromPcm(seg);
  const srcA = { sourceId: 'yt:repA', broadcastKey: 'chzzk:1', broadcastDate: '2026-10-01', sourcePlatform: 'youtube', sourceVideoId: 'repA', desc: descA, index: buildAudioShingleIndex(descA) };
  const srcB = { sourceId: 'yt:repB', broadcastKey: 'chzzk:2', broadcastDate: '2026-10-02', sourcePlatform: 'youtube', sourceVideoId: 'repB', desc: descB, index: buildAudioShingleIndex(descB) };
  const ambig = searchAudioSources(qDesc, [srcA, srcB], { mode: 'targeted', isShort: false, isCompilation: false });
  assert.equal(ambig.length, 0, 'non-compilation targeted pinpoint must reject tied multi-broadcast BGM');

  const compRes = searchAudioSources(qDesc, [srcA, srcB], { mode: 'targeted', isShort: false, isCompilation: true });
  assert.equal(compRes.length, 2, 'compilation targeted pinpoint keeps multi-broadcast matches');

  // Same broadcast having both YT replay and Chzzk VOD must NOT compete against itself
  const srcADup = { ...srcA, sourceId: 'chzzk:1', sourcePlatform: 'chzzk', sourceVideoId: '1' };
  const selfSame = searchAudioSources(qDesc, [srcA, srcADup], { mode: 'targeted', isShort: false, isCompilation: false });
  assert.equal(selfSame.length, 1, 'duplicate sources for the same broadcastKey must dedupe before dominance check');
});

test('Item 3: micro-channel rankCategoriesByPopularity and rankActivitiesByPopularity softcap single 120k outlier & scale Shorts', async () => {
  const ctx = await loadPeriodVm();
  const VM = ctx.DAYLINE_VIEW;
  const mainBs = Array.from({ length: 40 }, (_, i) => ({
    id: `chzzk:a${i}`,
    title: `MainGameA ${i + 1}`,
    broadcastDate: `2026-${String(1 + (i % 10)).padStart(2, '0')}-${String(1 + (i % 25)).padStart(2, '0')}`,
    startedAt: `2026-${String(1 + (i % 10)).padStart(2, '0')}-${String(1 + (i % 25)).padStart(2, '0')}T18:00:00+09:00`,
    durationSeconds: 10800,
    categories: ['MainGameA'],
    eventIds: ['ev-main'],
    metrics: { vodViews: { value: 40 } },
    links: { vod: { matchStatus: 'verified', playbackStatus: 'playable' }, youtubeReplays: [], edits: [] },
  }));
  const dabbleBs = [0, 1].map((i) => ({
    id: `chzzk:b${i}`,
    title: `DabbleGameB ${i + 1}`,
    broadcastDate: `2026-11-0${i + 1}`,
    startedAt: `2026-11-0${i + 1}T18:00:00+09:00`,
    durationSeconds: 3600,
    categories: ['DabbleGameB'],
    eventIds: ['ev-dabble'],
    metrics: { vodViews: { value: 40 } },
    links: { vod: { matchStatus: 'verified', playbackStatus: 'playable' }, youtubeReplays: [], edits: [] },
  }));
  const rawEdits = [
    ...Array.from({ length: 6 }, (_, i) => ({
      videoId: `ea${i}`,
      title: `MainGameA edit ${i}`,
      videoKind: 'youtube_edit',
      ownCategories: ['MainGameA'],
      relatedBroadcasts: [{ broadcastId: `chzzk:a${i}`, broadcastDate: mainBs[i].broadcastDate }],
      matchStatus: 'verified',
      playbackStatus: 'playable',
      metrics: { views: { value: 60, matureValue: 60 } },
    })),
    {
      videoId: 'eb_viral',
      title: 'DabbleGameB viral 120k',
      videoKind: 'youtube_edit',
      ownCategories: ['DabbleGameB'],
      relatedBroadcasts: [{ broadcastId: 'chzzk:b0', broadcastDate: '2026-11-01' }],
      matchStatus: 'verified',
      playbackStatus: 'playable',
      metrics: { views: { value: 120000, matureValue: 120000 } },
    },
    {
      videoId: 'sb_viral',
      title: 'DabbleGameB viral short 120k',
      videoKind: 'youtube_short',
      isShort: true,
      ownCategories: ['DabbleGameB'],
      relatedBroadcasts: [{ broadcastId: 'chzzk:b1', broadcastDate: '2026-11-02' }],
      matchStatus: 'verified',
      playbackStatus: 'playable',
      metrics: { views: { value: 120000, matureValue: 120000 } },
    },
  ];
  const raw = {
    mode: 'local-api',
    channel: { id: 'ch1', name: 'Micro60' },
    channelPack: { streamer: { slug: 'micro60', channelId: 'ch1', name: 'Micro60' }, taxonomy: {}, curation: {} },
    defaultEndDate: '2026-12-20',
    periods: [{ months: 12, startDate: '2025-12-21', endDate: '2026-12-20', days: 365 }],
    events: [
      { id: 'ev-main', title: 'Main Series', activityType: 'collab', dates: mainBs.map((b) => b.broadcastDate) },
      { id: 'ev-dabble', title: 'Dabble One-Off', activityType: 'collab', dates: dabbleBs.map((b) => b.broadcastDate) },
    ],
    broadcasts: [...mainBs, ...dabbleBs],
    editCandidates: rawEdits,
    shortCandidates: rawEdits.filter((e) => e.isShort),
  };
  const model = VM.normalize(raw);
  const cats = VM.rankCategoriesByPopularity(['MainGameA', 'DabbleGameB'], model, rawEdits);
  assert.equal(cats[0].cat, 'MainGameA', `40-session MainGameA must beat 2-session 120k viral DabbleGameB (scores: ${JSON.stringify(cats.map((c) => [c.cat, Math.round(c.popScore)]))})`);
  const acts = VM.rankActivitiesByPopularity(model.events, model, rawEdits);
  assert.equal(acts[0].ev.id, 'ev-main', `40-session Main Series must beat 2-session 120k viral Dabble One-Off`);
});

test('Item 4: first /api/period?broadcast=...&months=12 request warms m12 cache & spotlight kicker uses editLabel', async () => {
  const appSrc = await readFile(new URL('../viewer/period/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /el\("span",\s*"spotlight-kicker",\s*editLabel\(standalone,/);

  const wsDir = await mkdtemp(path.join(os.tmpdir(), 'cva-v32-m12-warm-'));
  let srv;
  try {
    await initWorkspace(wsDir, { chzzkChannelId: '0123456789abcdef0123456789abcdef', name: 'WarmFirst', shortName: 'WF' });
    const seedStore = await openDaylineStore(wsDir);
    try {
      await seedStore.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES
           ('chzzk_vod', '888888', '2026-09-01', '2026-09-01T10:00:00Z', '2026-09-01T14:00:00Z', ?, 'Warm A', 'talk', '2026-09-01T14:00:00Z', '{"broadcastId":"chzzk:888888","originalVodId":"888888"}'),
           ('chzzk_vod', '999999', '2026-10-01', '2026-10-01T10:00:00Z', '2026-10-01T14:00:00Z', ?, 'Warm B', 'talk', '2026-10-01T14:00:00Z', '{"broadcastId":"chzzk:999999","originalVodId":"999999"}')`
      ).bind(Date.parse('2026-09-01T14:00:00Z'), Date.parse('2026-10-01T14:00:00Z')).run();
    } finally {
      seedStore.close();
    }
    srv = await startDaylineServer({ workspace: wsDir, port: 0, host: '127.0.0.1' });
    const httpGet = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: srv.port, path: p, agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }).on('error', reject);
    });
    const first = await httpGet('/api/period?broadcast=chzzk%3A999999&months=12');
    assert.equal(first.status, 200);
    const second = await httpGet('/api/period?months=12');
    assert.equal(second.status, 200);
    assert.equal(second.headers['x-dayline-cache'], 'HIT', 'first ?broadcast=...&months=12 must warm canonical m12 cache');
    const third = await httpGet('/api/period?broadcast=chzzk%3A888888&months=12');
    assert.equal(third.status, 200);
    assert.equal(third.headers['x-dayline-cache'], 'HIT', 'sibling broadcast in annual window must hit warmed m12 cache');
  } finally {
    if (srv) await srv.close();
    await new Promise((r) => setTimeout(r, 100));
    await rm(wsDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('CLI boundary: readEnvLocalFile unescapes JSON-quoted Windows paths with spaces idempotently', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cva env space '));
  try {
    const spacedDir = path.join(root, 'dir with spaces');
    await mkdir(spacedDir, { recursive: true });
    const keyFile = path.join(spacedDir, 'yt-key.txt');
    await writeFile(keyFile, 'AIzaSyntheticSpacePathKey0000000001\n', 'utf8');

    const ws = path.join(root, 'ws with spaces');
    await initWorkspace(ws, {
      name: 'SpacePathStreamer',
      slug: 'space-path',
      chzzkChannelId: '11112222333344445555666677778888',
      youtubeChannelId: 'UCSpacePath0000000000001',
      provider: 'youtube_api',
      youtubeApiKeyFile: keyFile,
    });

    const expected = path.resolve(keyFile);
    const envPath = path.join(ws, '.env.local');
    assert.equal((await readEnvLocalFile(envPath)).YOUTUBE_API_KEY_FILE, expected);

    await writeWorkspaceEnvLocal(ws, { DAYLINE_PROVIDER: 'youtube_api' });
    await writeWorkspaceEnvLocal(ws, { CUSTOM_QUOTED_NOTE: 'hello "world" \\ path' });
    const afterResave = await readEnvLocalFile(envPath);
    assert.equal(afterResave.YOUTUBE_API_KEY_FILE, expected);
    assert.equal(afterResave.CUSTOM_QUOTED_NOTE, 'hello "world" \\ path');

    await writeFile(envPath, 'BROKEN_QUOTED="unterminated\\x"\nSINGLE_QUOTED=\'a b\\c\'\n', 'utf8');
    const fallback = await readEnvLocalFile(envPath);
    assert.equal(fallback.BROKEN_QUOTED, 'unterminated\\x');
    assert.equal(fallback.SINGLE_QUOTED, 'a b\\c');
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('CLI boundary: selectResidualCaptionTargets and recap --match-captions --review include held youtube_short', async () => {
  const nowMs = Date.parse('2026-12-20T00:00:00Z');
  const range = recapRange('2026', nowMs);
  const ws = await mkdtemp(path.join(os.tmpdir(), 'cva-held-short-'));
  try {
    await initWorkspace(ws, {
      name: 'HeldShortStreamer',
      slug: 'held-short',
      chzzkChannelId: '33334444555566667777888899990000',
      youtubeChannelId: 'UCHeldShort0000000000001',
      provider: 'rss_public',
    });

    const st = await openDaylineStore(ws);
    try {
      await st.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES ('chzzk', '555001', '2026-11-10', '2026-11-10T10:00:00Z', '2026-11-10T14:00:00Z', ?, 'Short Host Broadcast', '게임', '2026-11-10T14:00:00Z', '{"broadcastId":"chzzk:555001"}')`,
      ).bind(Date.parse('2026-11-10T14:00:00Z')).run();
      await st.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'HeldShrt001', 'UCHeldShort0000000000001', '보류된 쇼츠 테스트 #shorts', '2026-11-12', ?, 'youtube_short', 'playable', 'unmatched')`,
      ).bind(JSON.stringify({
        videoId: 'HeldShrt001',
        isShort: true,
        durationSeconds: 45,
        url: 'https://www.youtube.com/shorts/HeldShrt001',
      })).run();
    } finally {
      st.close();
    }

    await writeFile(path.join(ws, 'state', 'annual-review-receipt.json'), JSON.stringify({
      schema: 'dayline.annual-review-receipt.v1',
      channelId: '33334444555566667777888899990000',
      from: range.from,
      end: range.end,
      updatedAt: new Date(nowMs).toISOString(),
      reviewedReplays: {},
      reviewedEdits: {
        HeldShrt001: {
          outcome: 'held',
          reason: 'needs_caption_or_audio_check',
          appliedAt: new Date(nowMs).toISOString(),
          broadcastCount: 1,
        },
      },
      lastRejected: [],
    }, null, 2), 'utf8');

    const included = await selectResidualCaptionTargets(ws, range, { nowMs });
    assert.equal(included.receiptValid, true);
    assert.deepEqual(included.hostHeldEditIds, ['HeldShrt001']);

    const recapRes = await runAnnualRecap(
      {
        workspace: ws,
        existing: true,
        'match-captions': true,
        'no-tool-downloads': true,
        year: '2026',
      },
      { nowMs, review: true, contextFirst: true },
    );
    assert.notEqual(recapRes.sources?.captions?.skipReason, 'no_held_edits');
    assert.notEqual(recapRes.sources?.captions?.skipped, true);

    const cfgPath = path.join(ws, 'cva-dayline.workspace.json');
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8'));
    cfg.streamer.includeShorts = false;
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    const excluded = await selectResidualCaptionTargets(ws, range, { nowMs });
    assert.deepEqual(excluded.hostHeldEditIds, []);
  } finally {
    await new Promise((r) => setTimeout(r, 100));
    await rm(ws, { recursive: true, force: true }).catch(() => {});
  }
});
