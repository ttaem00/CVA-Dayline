import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyCuratedActivities, exportCurationCorpus } from '../src/curate.mjs';
import { initWorkspace } from '../src/init.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { exportVodMatchCandidates, planLocalSttVodMatch, runLocalSttVodMatch } from '../src/vodmatch-assist.mjs';
import { isStandaloneMusicOrOffstream } from '../src/vodmatch-vtt.mjs';

const CH_ID = '11112222333344445555666677778888';
const YT_MAIN = 'UCTestMainV3000000000001';

async function withTempWorkspace(fn) {
  const dir = join(tmpdir(), `cva-dayline-v3-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true });
  try {
    await initWorkspace(dir, {
      name: '테스트채널',
      chzzkChannelId: CH_ID,
      youtubeChannelId: YT_MAIN,
      provider: 'rss_public',
    });
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('isStandaloneMusicOrOffstream isolates standalone music/MV/cover/BGM and protects live broadcast clips', () => {
  assert.equal(isStandaloneMusicOrOffstream('바다의 유령 海の幽霊【COVER】'), true);
  assert.equal(isStandaloneMusicOrOffstream("Artist 'Encore' Official M/V"), true);
  assert.equal(isStandaloneMusicOrOffstream('42ㅣ【Sample Band Ver.】'), true);
  assert.equal(isStandaloneMusicOrOffstream('【2026 07 07 BGM】'), true);
  assert.equal(isStandaloneMusicOrOffstream('신곡 歌ってみた Full'), true);
  assert.equal(isStandaloneMusicOrOffstream('Album Teaser #1'), true);
  assert.equal(isStandaloneMusicOrOffstream('Original Song - Starlight'), true);
  assert.equal(isStandaloneMusicOrOffstream('Last Stardust / Aimer【합방서버 LIVE CLIP】'), false);
  assert.equal(isStandaloneMusicOrOffstream('여름 페스티벌 무대【페스 라이브】', { activityNames: ['페스'] }), false);
  assert.equal(isStandaloneMusicOrOffstream('오늘 합방 레전드 장면【핫클립】'), false);
});

test('applyCuratedActivities keeps unverified LLM match inferred, promotes pinpoint-verified to verified_broadcast, and supports seriesOnly', async () => {
  await withTempWorkspace(async (ws) => {
    const store = await openDaylineStore(ws);
    try {
      await store.DB.prepare(`
        INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
        VALUES ('chzzk_vod', '900001', '2026-10-10', '2026-10-10T10:00:00Z', '2026-10-10T14:00:00Z', ?, '가을 합방 대회 1일차', '게임', '2026-10-10T14:00:00Z', ?)
      `).bind(Date.parse('2026-10-10T14:00:00Z'), JSON.stringify({ broadcastId: 'chzzk:900001', originalVodId: '900001' })).run();
      await store.DB.prepare(`
        INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
        VALUES
          ('youtube', 'InfEdit0001', ?, '가을 합방 1일차 편집', '2026-10-12', '{}', '', '["title"]', 'youtube_edit', 'playable', 'unmatched'),
          ('youtube', 'PinEdit0002', ?, '가을 합방 1일차 핀포인트', '2026-10-12', '{}', '', '["title"]', 'youtube_edit', 'playable', 'unmatched'),
          ('youtube', 'SerEdit0003', ?, '가을 합방 모음', '2026-10-15', '{}', '', '["title"]', 'youtube_edit', 'playable', 'unmatched'),
          ('youtube', 'CovEdit0004', ?, '노래【COVER】', '2026-10-15', '{}', '', '["title"]', 'youtube_edit', 'playable', 'unmatched')
      `).bind(YT_MAIN, YT_MAIN, YT_MAIN, YT_MAIN).run();
    } finally {
      store.close();
    }

    await applyCuratedActivities(ws, {
      payload: {
        activities: [{
          id: 'autumn-collab',
          title: '가을 합방',
          type: 'collab',
          members: [{ broadcastKey: 'chzzk:900001', date: '2026-10-10', role: 'actual_participation', evidence: '1일차' }],
        }],
        editCurations: [
          { videoId: 'InfEdit0001', matchedBroadcastKeys: ['chzzk:900001'], matchConfidence: 'high', matchReason: '제목 일치' },
          { videoId: 'PinEdit0002', matchedBroadcastKeys: ['chzzk:900001'], matchConfidence: 'high', matchReason: '핀포인트' },
          { videoId: 'SerEdit0003', explicitActivityIds: ['autumn-collab'], seriesOnly: true, matchConfidence: 'none', matchReason: '회차 불명' },
          { videoId: 'CovEdit0004', matchedBroadcastKeys: [], matchConfidence: 'none', matchReason: '커버곡' },
        ],
      },
      replaceAuto: false,
      verifyPinpointFn: async (_ws, { editVideoId }) => {
        if (editVideoId === 'PinEdit0002') {
          return {
            verified: true,
            method: 'audio',
            matches: [{
              broadcastKey: 'chzzk:900001',
              broadcastDate: '2026-10-10',
              sourcePlatform: 'chzzk',
              sourceVideoId: '900001',
              meanScore: 0.91,
              intervals: [{ editStartSec: 10, editEndSec: 50, sourceStartSec: 100, sourceEndSec: 140 }],
            }],
          };
        }
        return { verified: false, reason: 'audio_no_match' };
      },
    });

    const check = await openDaylineStore(ws);
    try {
      const r1 = check.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id = 'InfEdit0001'`).get();
      assert.equal(r1.match_status, 'inferred');
      assert.equal(JSON.parse(r1.metadata_json).matchProof, 'llm_curation_inferred');
      assert.equal(check.sqlite.prepare(`SELECT COUNT(*) AS c FROM dayline_vodmatch_intervals WHERE edit_video_id = 'InfEdit0001'`).get().c, 0);

      const r2 = check.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id = 'PinEdit0002'`).get();
      assert.equal(r2.match_status, 'verified_broadcast');
      assert.equal(JSON.parse(r2.metadata_json).matchProof, 'pinpoint_audio');
      assert.equal(check.sqlite.prepare(`SELECT COUNT(*) AS c FROM dayline_vodmatch_intervals WHERE edit_video_id = 'PinEdit0002'`).get().c, 1);

      const r3 = check.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id = 'SerEdit0003'`).get();
      assert.equal(r3.match_status, 'unmatched');
      assert.equal(JSON.parse(r3.metadata_json).seriesAttributed, true);
      assert.equal(check.sqlite.prepare(`SELECT COUNT(*) AS c FROM dayline_archive_relations WHERE video_id = 'SerEdit0003'`).get().c, 0);

      const r4 = check.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id = 'CovEdit0004'`).get();
      assert.equal(r4.match_status, 'unmatched');
      assert.equal(JSON.parse(r4.metadata_json).agentStandaloneLocked, true);
      assert.equal(JSON.parse(r4.metadata_json).standaloneKind, 'music_or_offstream');
    } finally {
      check.close();
    }
  });
});

test('exportCurationCorpus and exportVodMatchCandidates include youtube_short, 600-char description, and forced date clues', async () => {
  await withTempWorkspace(async (ws) => {
    const longDesc = `원본 방송 2026.06.01 기준 설명란입니다. ${'설명내용 '.repeat(180)}`;
    const store = await openDaylineStore(ws);
    try {
      await store.DB.prepare(`
        INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
        VALUES ('chzzk_vod', '900101', '2026-06-01', '2026-06-01T10:00:00Z', '2026-06-01T13:00:00Z', ?, '초여름 특집 방송', '종합 게임', '2026-06-01T13:00:00Z', ?)
      `).bind(Date.parse('2026-06-01T13:00:00Z'), JSON.stringify({ broadcastId: 'chzzk:900101', originalVodId: '900101' })).run();
      await store.DB.prepare(`
        INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
        VALUES ('youtube', 'ShortV30001', ?, '초여름 특집 쇼츠 #shorts', '2026-10-15', ?, '', '["title"]', 'youtube_short', 'playable', 'unmatched')
      `).bind(YT_MAIN, JSON.stringify({ isShort: true, description: longDesc, durationSeconds: 45 })).run();
    } finally {
      store.close();
    }

    const corp = await exportCurationCorpus(ws, { incrementalOnly: true, nowMs: Date.parse('2026-12-27T00:00:00Z') });
    const sh = corp.corpus.youtubeEdits.find((e) => e.videoId === 'ShortV30001');
    assert.ok(sh, 'youtube_short must be included in exportCurationCorpus');
    assert.equal(sh.isShort, true);
    assert.equal(sh.description.length, 600);
    assert.ok(sh.candidateBroadcasts.some((b) => b.broadcastKey === 'chzzk:900101'), 'forced date clue outside 90d must be included');

    const assist = await exportVodMatchCandidates(ws, { nowMs: Date.parse('2026-12-27T00:00:00Z') });
    const ash = assist.items.find((e) => e.videoId === 'ShortV30001');
    assert.ok(ash, 'youtube_short must be included in exportVodMatchCandidates');
    assert.equal(ash.isShort, true);
    assert.ok(ash.descriptionExcerpt.length <= 600 && ash.descriptionExcerpt.length >= 200);
  });
});

test('planLocalSttVodMatch excludes expired/adult VODs, splits GPU/CPU hours, and runLocalSttVodMatch enforces confirm + cleans temp files', async () => {
  await withTempWorkspace(async (ws) => {
    const nowMs = Date.parse('2026-12-27T00:00:00Z');
    const store = await openDaylineStore(ws);
    try {
      await store.DB.prepare(`
        INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
        VALUES
          ('chzzk_vod', '1001', '2026-12-20', '2026-12-20T10:00:00Z', '2026-12-20T14:00:00Z', ?, '마인크래프트 농장 특집', '마인크래프트', '2026-12-20T14:00:00Z', ?),
          ('chzzk_vod', '1002', '2026-12-18', '2026-12-18T10:00:00Z', '2026-12-18T14:00:00Z', ?, '성인 게임 방송', '게임', '2026-12-18T14:00:00Z', ?),
          ('chzzk_vod', '1003', '2026-08-01', '2026-08-01T10:00:00Z', '2026-08-01T14:00:00Z', ?, '만료된 과거 방송', '게임', '2026-08-01T14:00:00Z', ?)
      `).bind(
        Date.parse('2026-12-20T14:00:00Z'), JSON.stringify({ originalVodId: '1001' }),
        Date.parse('2026-12-18T14:00:00Z'), JSON.stringify({ originalVodId: '1002', adult: true }),
        Date.parse('2026-08-01T14:00:00Z'), JSON.stringify({ originalVodId: '1003' }),
      ).run();
      await store.DB.prepare(`
        INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
        VALUES
          ('chzzk', '1001', ?, '마인크래프트 농장 특집', '2026-12-20', '{}', '', '["title"]', 'chzzk_vod', 'playable', 'unmatched'),
          ('chzzk', '1002', ?, '성인 게임 방송', '2026-12-18', '{"adult":true}', '', '["title"]', 'chzzk_vod', 'restricted', 'unmatched'),
          ('chzzk', '1003', ?, '만료된 과거 방송', '2026-08-01', '{"expired":true}', '', '["title"]', 'chzzk_vod', 'unavailable', 'unmatched'),
          ('youtube', 'FarmClip001', ?, '마인크래프트 농장 대폭발', '2026-12-21', '{}', '', '["title"]', 'youtube_edit', 'playable', 'unmatched')
      `).bind(CH_ID, CH_ID, CH_ID, YT_MAIN).run();
    } finally {
      store.close();
    }

    const planAll = await planLocalSttVodMatch(ws, { months: 12, sttScope: 'all', nowMs });
    assert.equal(planAll.playableChzzkVodCount, 1);
    assert.equal(planAll.adultVodCount, 1);
    assert.equal(planAll.expiredOrMissingVodCount, 1);
    assert.equal(planAll.estimatedWhisperGpuHours.length, 2);
    assert.equal(planAll.estimatedWhisperCpuHours.length, 2);
    assert.match(planAll.warningKo, /어마어마한 시간/);

    await assert.rejects(() => runLocalSttVodMatch(ws, { confirmHeavyStt: false, nowMs }), /HEAVY_STT_CONFIRMATION_REQUIRED/);

    const res = await runLocalSttVodMatch(ws, {
      confirmHeavyStt: true,
      months: 12,
      sttScope: 'nominated',
      nowMs,
      transcribeFn: async () => 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n테스트 전사\n',
    });
    assert.equal(res.ok, true);
    assert.equal(res.transcribedCount, 1);
    assert.equal(existsSync(join(ws, 'state', 'stt-audio-tmp')), false);
    const cp = JSON.parse(await readFile(join(ws, 'state', 'stt-checkpoint.json'), 'utf8'));
    assert.deepEqual(cp.completedVodIds, ['1001']);
  });
});

test('exportCurationCorpus packOverviewOnly keeps relatedBroadcasts compact without verifiedReplays bloat', async () => {
  await withTempWorkspace(async (ws) => {
    const store = await openDaylineStore(ws);
    try {
      for (let i = 0; i < 30; i += 1) {
        const day = String(1 + (i % 28)).padStart(2, '0');
        const month = i < 20 ? '08' : '09';
        const d = `2026-${month}-${day}`;
        await store.DB.prepare(`
          INSERT INTO broadcast_records (
            source, record_id, local_date, start_at, end_at, ended_ms, title, category, details_json, updated_at
          ) VALUES ('chzzk_vod', ?, ?, ?, ?, ?, ?, 'Minecraft', ?, ?)
        `).bind(
          `b${i}`,
          d,
          `${d}T10:00:00.000Z`,
          `${d}T15:00:00.000Z`,
          Date.parse(`${d}T15:00:00.000Z`),
          `[서버] 테스트 ${i}일차`,
          JSON.stringify({
            broadcastId: `chzzk:b${i}`,
            originalVodId: `b${i}`,
            changes: [{ title: `변경 제목 ${i}`, category: 'Minecraft', at: `${d}T11:00:00.000Z` }],
            verifiedReplays: [{ videoId: `rep${i}`, title: `풀 다시보기 ${i}`, url: `https://youtu.be/rep${i}` }],
          }),
          '2026-10-01T00:00:00.000Z',
        ).run();
      }
    } finally {
      store.close();
    }
    const res = await exportCurationCorpus(ws, { packOverviewOnly: true, maxBroadcasts: 20, maxEdits: 0 });
    assert.equal(res.hasWork, true);
    assert.ok(res.corpus.broadcasts.length <= 25);
    assert.ok(res.corpus.candidateSignals.relatedBroadcasts.length > 0);
    for (const rel of res.corpus.candidateSignals.relatedBroadcasts) {
      assert.equal(rel.verifiedReplays, undefined);
      assert.equal(rel.gameEvidence, undefined);
      assert.equal(rel.gameChapters, undefined);
    }
  });
});

test('dedicated replay channel rule excludes main-channel membership replays from viewer covers and sync classifyYoutubeKind', async () => {
  const { runInNewContext } = await import('node:vm');
  const vmSandbox = { URL, URLSearchParams };
  vmSandbox.window = vmSandbox;
  for (const file of ['core.js', 'response-score.js', 'view-model.js']) {
    const src = await readFile(new URL(`../viewer/period/${file}`, import.meta.url), 'utf8');
    runInNewContext(src, vmSandbox);
  }
  const V = vmSandbox.DAYLINE_VIEW;
  const ytMain = 'UCMAINCHANNEL00000000001';
  const ytVod = 'UCVODCHANNEL000000000002';
  const model = V.normalize({
    mode: 'report',
    defaultMonths: 12,
    defaultEndDate: '2026-12-27',
    dataThroughDate: '2026-12-27',
    channel: { id: 'ch1', name: '테스트', youtubeChannelId: ytMain, youtubeVodChannelId: ytVod },
    events: [],
    editCandidates: [],
    broadcasts: [
      {
        id: 'chzzk:2001',
        originalVodId: '2001',
        broadcastDate: '2026-11-21',
        startedAt: '2026-11-21T16:00:00+09:00',
        title: '테스트 합방',
        categories: ['talk'],
        durationSeconds: 21000,
        thumbnail: { sourceUrl: 'https://video-phinf.pstatic.net/native-2001.jpg', rightsStatus: 'public-cdn', originalVodId: '2001' },
        links: {
          vod: { url: 'https://chzzk.naver.com/video/2001', matchStatus: 'verified', playbackStatus: 'playable' },
          edits: [],
          youtubeReplays: [
            { videoId: 'MainLive001', channelId: ytMain, matchStatus: 'date_only', relationScope: 'single_day_broadcast', attribution: 'single-broadcast-verified', exactClockVerified: true, thumbnailUrl: 'https://i.ytimg.com/vi/MainLive001/hqdefault.jpg' },
            { videoId: 'DedRep00001', channelId: ytVod, matchStatus: 'verified_broadcast', relationScope: 'single_day_broadcast', attribution: 'single-broadcast-verified', exactClockVerified: false, thumbnailUrl: 'https://i.ytimg.com/vi/DedRep00001/hqdefault.jpg' },
          ],
          scenes: [],
        },
        eventIds: [],
      },
      {
        id: 'chzzk:2002',
        originalVodId: '2002',
        broadcastDate: '2026-11-27',
        startedAt: '2026-11-27T19:00:00+09:00',
        title: '메인채널 멤버십만 존재',
        categories: ['talk'],
        durationSeconds: 18000,
        thumbnail: { sourceUrl: 'https://video-phinf.pstatic.net/native-2002.jpg', rightsStatus: 'public-cdn', originalVodId: '2002' },
        links: {
          vod: { url: 'https://chzzk.naver.com/video/2002', matchStatus: 'verified', playbackStatus: 'playable' },
          edits: [],
          youtubeReplays: [
            { videoId: 'MainOnly002', channelId: ytMain, matchStatus: 'date_only', relationScope: 'single_day_broadcast', attribution: 'single-broadcast-verified', exactClockVerified: true, thumbnailUrl: 'https://i.ytimg.com/vi/MainOnly002/hqdefault.jpg' },
          ],
          scenes: [],
        },
        eventIds: [],
      },
    ],
  });
  const ctx = { protocol: 'https:', origin: 'https://example.test', pathname: '/', failedImageUrls: new Set(), preferYoutubeReplay: true };
  assert.equal(V.preferredBroadcastMedia(model.broadcastMap.get('chzzk:2001'), ctx)?.thumbUrl, 'https://i.ytimg.com/vi/DedRep00001/hqdefault.jpg');
  assert.equal(V.preferredBroadcastMedia(model.broadcastMap.get('chzzk:2002'), ctx), null);

  const tlSrc = await readFile(new URL('../viewer/timeline/timeline.js', import.meta.url), 'utf8');
  assert.match(tlSrc, /preferYoutubeReplay:[ ]*true/);
  const daylineSrc = await readFile(new URL('../viewer/dayline.js', import.meta.url), 'utf8');
  assert.match(daylineSrc, /isDedicatedReplayVideo/);
  const syncSrc = await readFile(new URL('../src/sync.mjs', import.meta.url), 'utf8');
  assert.match(syncSrc, /hasSeparateDedicatedVodChannel|hasSeparateVodChannel/);
});

test('adversarial review fixes: shortCandidates linkage, inferred multi-broadcast preservation, agentStandaloneLocked round-trip, story classification, and m12 query normalization', async () => {
  await withTempWorkspace(async (ws) => {
    const { publicPeriod, compactPeriodPayload } = await import('../engine/period-api.mjs');
    const ds = (await import('../viewer/dayline-data-source.mjs')).default;
    const { runInNewContext } = await import('node:vm');
    const vmSandbox = { URL, URLSearchParams };
    vmSandbox.window = vmSandbox;
    for (const file of ['core.js', 'response-score.js', 'view-model.js']) {
      runInNewContext(await readFile(new URL(`../viewer/period/${file}`, import.meta.url), 'utf8'), vmSandbox);
    }
    const V = vmSandbox.DAYLINE_VIEW;

    assert.equal(ds.buildPeriodQueryParams('?viewStart=1766793600000&viewEnd=1798329600000').toString(), 'months=12');
    assert.equal(ds.buildPeriodQueryParams('?viewStart=1766793600000&viewEnd=1769385600000').toString(), 'months=12');
    assert.equal(ds.buildPeriodQueryParams('?months=3&viewStart=1766793600000&viewEnd=1798329600000').toString(), 'months=3');

    const nowMs = Date.parse('2026-12-27T00:00:00Z');
    const store = await openDaylineStore(ws);
    try {
      await store.DB.prepare(`
        INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
        VALUES
          ('chzzk_vod', '7001', '2026-10-10', '2026-10-10T10:00:00Z', '2026-10-10T14:00:00Z', ?, '다크 소울 본편 1화', 'Dark Souls III', '2026-10-10T14:00:00Z', ?),
          ('chzzk_vod', '7002', '2026-10-11', '2026-10-11T10:00:00Z', '2026-10-11T14:00:00Z', ?, '다크 소울 본편 2화', 'Dark Souls III', '2026-10-11T14:00:00Z', ?)
      `).bind(
        Date.parse('2026-10-10T14:00:00Z'), JSON.stringify({ broadcastId: 'chzzk:7001', originalVodId: '7001' }),
        Date.parse('2026-10-11T14:00:00Z'), JSON.stringify({ broadcastId: 'chzzk:7002', originalVodId: '7002' }),
      ).run();
      await store.DB.prepare(`
        INSERT INTO dayline_activities (activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at)
        VALUES ('story-ds3', ?, '다크 소울 3 본편', 'event', '[]', '["다크 소울 3"]', '스토리 테스트', '["agent_curated","story"]', 0, '2026-10-12T00:00:00Z')
      `).bind(CH_ID).run();
      await store.DB.prepare(`
        INSERT INTO dayline_activity_memberships (activity_id, broadcast_key, local_date, participation_role, is_actual_participation, evidence, source_ids_json, updated_at)
        VALUES
          ('story-ds3', 'chzzk:7001', '2026-10-10', 'actual_participation', 1, '1화', '["agent_curated"]', '2026-10-12T00:00:00Z'),
          ('story-ds3', 'chzzk:7002', '2026-10-11', 'actual_participation', 1, '2화', '["agent_curated"]', '2026-10-12T00:00:00Z')
      `).run();
      await store.DB.prepare(`
        INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, search_text, search_fields_json, video_kind, playback_status, match_status)
        VALUES
          ('youtube', 'InfShOne01', ?, '다크 소울 명장면 #shorts', '2026-10-12', '{"isShort":true}', '', '["title"]', 'youtube_short', 'playable', 'inferred'),
          ('youtube', 'InfShTwo02', ?, '다크 소울 연속 명장면 #shorts', '2026-10-13', '{"isShort":true}', '', '["title"]', 'youtube_short', 'playable', 'inferred'),
          ('youtube', 'CovSolo003', ?, '노래【COVER】', '2026-10-14', '{"agentStandaloneLocked":true}', '', '["title"]', 'youtube_edit', 'playable', 'unmatched')
      `).bind(YT_MAIN, YT_MAIN, YT_MAIN).run();
      await store.DB.prepare(`
        INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
        VALUES
          ('youtube', 'InfShOne01', '2026-10-10', 'broadcast_edit', 'https://www.youtube.com/shorts/InfShOne01', 'target:chzzk:7001 llm_curation_inferred'),
          ('youtube', 'InfShTwo02', '2026-10-10', 'broadcast_edit', 'https://www.youtube.com/shorts/InfShTwo02', 'target:chzzk:7001 llm_curation_inferred'),
          ('youtube', 'InfShTwo02', '2026-10-11', 'broadcast_edit', 'https://www.youtube.com/shorts/InfShTwo02', 'target:chzzk:7002 llm_curation_inferred')
      `).run();

      // Reusing external store must NOT close it
      const reusedPlan = await planLocalSttVodMatch(ws, { months: 12, sttScope: 'all', store, nowMs });
      assert.equal(reusedPlan.nominatedPlayableCount, 0);
      assert.equal(typeof reusedPlan.nominatedPlayableHours, 'number');

      const pack = {
        streamer: JSON.parse(await readFile(join(ws, 'channel-pack/streamer.config.json'), 'utf8')),
        taxonomy: JSON.parse(await readFile(join(ws, 'channel-pack/taxonomy.json'), 'utf8')),
        curation: JSON.parse(await readFile(join(ws, 'channel-pack/curation-overrides.json'), 'utf8')),
      };
      const full = await publicPeriod(store.DB, new URLSearchParams({ months: '12' }), nowMs, { channelPack: pack });
      const hyd = ds.hydratePeriodPayload(compactPeriodPayload(full));

      const s1 = hyd.shortCandidates.find((s) => s.videoId === 'InfShOne01');
      assert.equal(s1.broadcastId, 'chzzk:7001');
      assert.equal(s1.relatedBroadcasts.length, 1);
      assert.equal(s1.matchStatus, 'inferred');
      assert.ok(s1.topicActivityIds.includes('story-ds3'));

      const s2 = hyd.shortCandidates.find((s) => s.videoId === 'InfShTwo02');
      assert.equal(s2.relatedBroadcasts.length, 2);
      assert.equal(s2.matchStatus, 'inferred', 'inferred short with 2 relatedBroadcasts must retain inferred status');

      const cov = hyd.editCandidates.find((e) => e.videoId === 'CovSolo003');
      assert.equal(cov.agentStandaloneLocked, true);

      const ev = hyd.events.find((e) => e.id === 'story-ds3');
      assert.equal(ev.activityType, 'story');
      assert.equal(ev.kind, '스토리');
      assert.equal(V.classifyTopicGroup(ev), 'story');
    } finally {
      store.close();
    }
  });
});
