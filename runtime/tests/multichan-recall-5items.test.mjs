import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  isAllowedChzzkMediaUrl,
  probeFfmpegAvailable,
  resolveChzzkHls144pPlaylist,
  resolveChzzkPublicAudio,
  streamHlsSegmentsToFfmpeg,
} from '../src/vodmatch-audio.mjs';
import { runVodMatchVtt } from '../src/vodmatch-vtt.mjs';
import { runVodMatchLite } from '../src/vodmatch-lite.mjs';
import { extractAndSaveActivities } from '../src/activity-extractor.mjs';
import { initWorkspace } from '../src/init.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { publicPeriod } from '../engine/period-api.mjs';

async function withTempWs(name, fn) {
  const dir = await mkdtemp(join(tmpdir(), `cva-5items-${name}-`));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('Fix 1: Chzzk CDN allowlist and liveRewindPlaybackJson 144p HLS resolution + encryption/host rejection', async () => {
  assert.equal(isAllowedChzzkMediaUrl('https://ex-nlive-slitvod-streaming.navercdn.com/a/vod_playlist.m3u8?hdnts=abc'), true);
  assert.equal(isAllowedChzzkMediaUrl('https://video.pstatic.net/hls/144p/seg.m4v'), true);
  assert.equal(isAllowedChzzkMediaUrl('http://ex-nlive-slitvod-streaming.navercdn.com/a/vod_playlist.m3u8'), false);
  assert.equal(isAllowedChzzkMediaUrl('https://user:pass@ex-nlive-slitvod-streaming.navercdn.com/a.m3u8'), false);
  assert.equal(isAllowedChzzkMediaUrl('https://evil.example.com/a/vod_playlist.m3u8'), false);

  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720',
    '720p/vod_chunklist.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=192000,RESOLUTION=256x144',
    '144p/vod_chunklist.m3u8',
  ].join('\n');
  const media = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="144p_0_0_0.m4s?type=hls"',
    '#EXTINF:2.000,',
    '144p_0_0_1.m4v',
    '#EXTINF:2.500,',
    '144p_0_0_2.m4v',
  ].join('\n');

  const okFetch = async (url) => {
    if (String(url).includes('vod_playlist.m3u8')) return new Response(master, { status: 200 });
    if (String(url).includes('144p/vod_chunklist.m3u8')) return new Response(media, { status: 200 });
    return new Response('missing', { status: 404 });
  };
  const hls = await resolveChzzkHls144pPlaylist(
    JSON.stringify({ media: [{ mediaId: 'HLS', protocol: 'HLS', path: 'https://ex-nlive-slitvod-streaming.navercdn.com/vod/vod_playlist.m3u8' }] }),
    { fetchFn: okFetch },
  );
  assert.equal(hls.ok, true);
  assert.equal(hls.transport, 'hls');
  assert.equal(hls.representationId, 'hls_144p');
  assert.equal(hls.bandwidth, 192000);
  assert.equal(hls.segments.length, 2);
  assert.equal(hls.durationSec, 4.5);
  assert.ok(hls.initUrl.includes('144p_0_0_0.m4s'));

  // Reject encrypted HLS (#EXT-X-KEY METHOD != NONE)
  const encRes = await resolveChzzkHls144pPlaylist(
    { media: [{ mediaId: 'HLS', protocol: 'HLS', path: 'https://ex-nlive-slitvod-streaming.navercdn.com/vod/vod_playlist.m3u8' }] },
    {
      fetchFn: async (url) => String(url).includes('vod_playlist.m3u8')
        ? new Response(master, { status: 200 })
        : new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://ex-nlive-slitvod-streaming.navercdn.com/k"\n#EXTINF:2,\nseg.m4v', { status: 200 }),
    },
  );
  assert.equal(encRes.ok, false);
  assert.equal(encRes.reason, 'encrypted_content_protection');
  assert.equal(encRes.metaRejected, true);

  // resolveChzzkPublicAudio falls back to HLS when inKey is null
  const resolved = await resolveChzzkPublicAudio('123456', {
    fetchFn: async (url) => {
      const s = String(url);
      if (s.includes('/service/v2/videos/123456')) {
        return new Response(JSON.stringify({
          content: {
            adult: false,
            duration: 3600,
            videoId: 'VID1',
            inKey: null,
            liveRewindPlaybackJson: JSON.stringify({
              media: [{ mediaId: 'HLS', protocol: 'HLS', path: 'https://ex-nlive-slitvod-streaming.navercdn.com/vod/vod_playlist.m3u8' }],
            }),
          },
        }), { status: 200 });
      }
      return okFetch(url);
    },
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.transport, 'hls');
  assert.equal(resolved.durationSec, 3600);

  // Fast metadata rejection sets metaRejected: true
  const adultRes = await resolveChzzkPublicAudio('123457', {
    fetchFn: async () => new Response(JSON.stringify({ content: { adult: true, duration: 3600 } }), { status: 200 }),
  });
  assert.equal(adultRes.ok, false);
  assert.equal(adultRes.reason, 'adult_vod_anonymous_audio_unavailable');
  assert.equal(adultRes.metaRejected, true);

  // Multi-waiter regression: 100 HLS segments (> windowSize=32, concurrency=16) with jittered delays must not deadlock
  if (await probeFfmpegAvailable()) {
    const segCount = 100;
    const pcmPerSeg = 1600; // 0.1s at 8kHz mono s16le
    const totalPcm = segCount * pcmPerSeg;
    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0);
    wavHeader.writeUInt32LE(36 + totalPcm, 4);
    wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12);
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20); // PCM
    wavHeader.writeUInt16LE(1, 22); // mono
    wavHeader.writeUInt32LE(8000, 24);
    wavHeader.writeUInt32LE(16000, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36);
    wavHeader.writeUInt32LE(totalPcm, 40);

    const segs = Array.from({ length: segCount }, (_, i) => ({
      url: `https://ex-nlive-slitvod-streaming.navercdn.com/hls/seg_${i}.pcm`,
      durationSec: 0.1,
      startSec: i * 0.1,
    }));
    const segBuf = Buffer.alloc(pcmPerSeg);
    const streamRes = await streamHlsSegmentsToFfmpeg({
      initUrl: 'https://ex-nlive-slitvod-streaming.navercdn.com/hls/init.wav',
      segments: segs,
      concurrency: 16,
      timeoutMs: 15_000,
      captureStdout: true,
      outputArgs: ['-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'],
      fetchFn: async (url) => {
        const s = String(url);
        if (s.endsWith('/init.wav')) return new Response(wavHeader, { status: 200 });
        const idx = Number(s.match(/seg_(\d+)\.pcm/)?.[1] || 0);
        await new Promise((r) => setTimeout(r, (idx * 7) % 13));
        return new Response(segBuf, { status: 200 });
      },
    });
    assert.equal(streamRes.ok, true, `100-segment HLS pipe failed: ${streamRes.reason}`);
    assert.equal(streamRes.stdout.length, totalPcm);
  }
});

test('Fix 2: legacy public_player runnerBlockedUntilMs does not poison yt-dlp cooldown', async () => {
  await withTempWs('cooldown', async (ws) => {
    await initWorkspace(ws, {
      name: 'CooldownTest',
      slug: 'cooldown-test',
      chzzkChannelId: '11112222333344445555666677778888',
      youtubeChannelId: 'UCCooldownTest0000000001',
      provider: 'rss_public',
    });
    const nowMs = Date.parse('2026-12-10T03:00:00Z');
    const vttDir = join(ws, 'state', 'vtt-cache');
    await mkdir(vttDir, { recursive: true });
    // Legacy poisoned ledger written by public_player (no blockedRoute: 'yt-dlp')
    await writeFile(
      join(vttDir, '.vtt-attempts.json'),
      JSON.stringify({
        _meta: {
          runnerBlockedUntilMs: nowMs + 6 * 3_600_000,
          blockedAtIso: new Date(nowMs).toISOString(),
        },
      }),
      'utf8',
    );
    const store = await openDaylineStore(ws);
    try {
      await store.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES ('chzzk', '9001', '2026-12-08', '2026-12-08T18:00:00+09:00', '2026-12-08T20:00:00+09:00', ?, '게임 방송', '테스트게임', ?, ?)`,
      ).bind(Date.parse('2026-12-08T20:00:00+09:00'), new Date(nowMs).toISOString(), JSON.stringify({ vodId: '9001', durationSec: 7200 })).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'EditCd00001', 'UCCooldownTest0000000001', '편집 테스트', '2026-12-09', '{"durationSeconds":600,"viewCount":100}', 'youtube_edit', 'playable', 'unmatched')`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'ReplCd00001', 'UCCooldownTest0000000001', '12.08 다시보기', '2026-12-09', '{"durationSeconds":7200,"viewCount":100}', 'youtube_full_replay', 'playable', 'verified_broadcast')`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
         VALUES ('youtube', 'ReplCd00001', '2026-12-08', 'broadcast_replay', 'https://www.youtube.com/watch?v=ReplCd00001', 'target:chzzk:9001 strict_vodmatch_lite:explicit_stated_date')`,
      ).run();
    } finally {
      store.close();
    }

    let ytDlpInvocations = 0;
    const fakeRunner = {
      binaryPath: 'yt-dlp',
      execFileFn: async (_bin, args, opts) => {
        ytDlpInvocations += 1;
        const url = args.at(-1) || '';
        const vid = url.includes('EditCd00001') ? 'EditCd00001' : 'ReplCd00001';
        await writeFile(
          join(opts.cwd, 'track.ko-orig.vtt'),
          'WEBVTT\n\n00:00:01.000 --> 00:00:05.000\n안녕하세요 반갑습니다 오늘도 달려봅시다\n\n00:00:06.000 --> 00:00:10.000\n이 장면 정말 재미있는 순간입니다\n\n00:00:11.000 --> 00:00:15.000\n마지막까지 함께해주셔서 감사합니다\n\n00:00:16.000 --> 00:00:20.000\n구독과 좋아요도 부탁드립니다\n',
          'utf8',
        );
        return { stdout: `${vid}|UCCooldownTest0000000001|public|ko|NA|NA\n`, stderr: '' };
      },
    };
    const res = await runVodMatchVtt(ws, {
      nowMs,
      enableAudio: false,
      incremental: true,
      skipDownload: true,
      recapWindow: { from: '2026-12-01', end: '2026-12-10', resume: true, runner: fakeRunner },
    });
    assert.equal(res.captionRoute, 'yt-dlp');
    assert.equal(Boolean(res.runnerBlocked), false);
    assert.ok(ytDlpInvocations >= 1, 'yt-dlp runner must not be blocked by legacy public_player cooldown');
  });
});

test('Fix 3: undated dedicated full-replay matches uniquely via session_replay_duration and unlinked replay joins VTT scan', async () => {
  await withTempWs('undated-replay', async (ws) => {
    await initWorkspace(ws, {
      name: 'ReplayUnit',
      slug: 'replay-unit',
      chzzkChannelId: '22223333444455556666777788889999',
      youtubeChannelId: 'UCMainReplay000000000001',
      youtubeVodChannelId: 'UCVodReplay0000000000002',
      provider: 'rss_public',
    });
    const store = await openDaylineStore(ws);
    try {
      // Unique duration broadcast (7200s vs 7100s replay -> 1.4% diff; expired >60d collector record)
      await store.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES ('collector', 'col_5001', '2026-12-01', '2026-12-01T18:00:00+09:00', '2026-12-01T20:00:00+09:00', ?, '드래곤 퀘스트 진행', 'RPG게임A', ?, ?)`,
      ).bind(Date.parse('2026-12-01T20:00:00+09:00'), '2026-12-02T00:00:00Z', JSON.stringify({ durationSec: 7200 })).run();
      // Well-separated broadcast (>20% diff: 3600s)
      await store.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES ('collector', 'col_5002', '2026-12-02', '2026-12-02T18:00:00+09:00', '2026-12-02T19:00:00+09:00', ?, '짧은 방송', 'RPG게임A', ?, ?)`,
      ).bind(Date.parse('2026-12-02T19:00:00+09:00'), '2026-12-02T20:00:00Z', JSON.stringify({ durationSec: 3600 })).run();
      // Undated dedicated full replay matching 5001
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'UndatedRp01', 'UCVodReplay0000000000002', '즐거운 모험 풀버전', '2026-12-03', ?, 'youtube_full_replay', 'playable', 'unmatched')`,
      ).bind(JSON.stringify({ durationSeconds: 7100, publishedAt: '2026-12-03T10:00:00Z', title: '즐거운 모험 풀버전', videoId: 'UndatedRp01', channelId: 'UCVodReplay0000000000002' })).run();
      // Multi-part unlinked replay (remains unmatched in lite, must still join VTT scan!)
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'UnlinkRp002', 'UCVodReplay0000000000002', '장시간 작업 1부', '2026-11-15', ?, 'youtube_full_replay', 'playable', 'unmatched')`,
      ).bind(JSON.stringify({ durationSeconds: 10800, publishedAt: '2026-11-15T10:00:00Z', title: '장시간 작업 1부', videoId: 'UnlinkRp002', channelId: 'UCVodReplay0000000000002' })).run();
      // Edit referencing UnlinkRp002 via transcript
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'EditUnlk001', 'UCMainReplay000000000001', '작업 하이라이트', '2026-11-16', '{"durationSeconds":300,"viewCount":500}', 'youtube_edit', 'playable', 'unmatched')`,
      ).run();

      const lite = await runVodMatchLite(store, { nowMs: Date.parse('2026-12-10T00:00:00Z') });
      const rpRow = store.sqlite.prepare(`SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id='UndatedRp01'`).get();
      assert.equal(rpRow.match_status, 'inferred');
      assert.equal(JSON.parse(rpRow.metadata_json).matchProof, 'session_replay_duration');
      assert.ok(lite.inferred.some((x) => x.videoKey === 'youtube:UndatedRp01' && x.broadcastDate === '2026-12-01'));
    } finally {
      store.close();
    }

    const lines = [
      '어제 새로 구매한 타블렛 펜촉을 꺼내서 감도 테스트를 먼저 해봤습니다',
      '처음에는 선이 조금 미끄러워서 브러시 필압 곡선을 천천히 조절했어요',
      '스케치 구도를 왼쪽으로 살짝 옮기니까 캐릭터 표정이 훨씬 살아나네요',
      '배경에 들어갈 창문 빛 방향도 오른쪽 상단으로 맞추기로 결정했습니다',
      '레이어를 깔끔하게 분리해서 머리카락 덩어리를 크게 나누어 그려줍니다',
      '의상 주름 부분이 조금 복잡한데 자료 사진을 참고해서 정리해보겠습니다',
      '채색 단계로 넘어가기 전에 전체 실루엣을 좌우 반전해서 확인해볼게요',
      '피부 톤에는 따뜻한 복숭아 계열을 깔고 볼터치를 은은하게 넣었습니다',
      '눈동자 하이라이트를 세밀하게 찍으니까 인상이 확 또렷해진 기분이에요',
      '악세서리 금속 질감은 명암 대비를 강하게 줘야 반짝이는 느낌이 납니다',
      '중간에 저장을 깜빡할 뻔해서 얼른 단축키로 백업 파일을 만들어뒀어요',
      '후반 작업에서는 외곽선 색을 주변 색상에 맞게 자연스럽게 풀어줍니다',
      '전체적인 색감 보정을 마치고 나니까 생각했던 분위기가 완벽히 나왔네요',
      '오늘 긴 시간 동안 함께 그림 지켜봐 주신 시청자분들 정말 감사합니다',
    ];
    const sharedVtt = [
      'WEBVTT',
      '',
      ...lines.map((line, i) => {
        const s = 10 + i * 10;
        const mm = String(Math.floor(s / 60)).padStart(2, '0');
        const ss = String(s % 60).padStart(2, '0');
        const es = s + 6;
        const emm = String(Math.floor(es / 60)).padStart(2, '0');
        const ess = String(es % 60).padStart(2, '0');
        return `00:${mm}:${ss}.000 --> 00:${emm}:${ess}.000\n${line}\n`;
      }),
    ].join('\n');
    const vttRes = await runVodMatchVtt(ws, {
      nowMs: Date.parse('2026-12-10T00:00:00Z'),
      enableAudio: false,
      skipDownload: true,
      vttByVideoId: {
        UnlinkRp002: sharedVtt,
        EditUnlk001: sharedVtt,
      },
    });
    assert.ok(vttRes.alignedEdits >= 1, 'unlinked full replay must serve as VTT comparison source');
    const checkStore = await openDaylineStore(ws);
    try {
      const iv = checkStore.sqlite.prepare(`SELECT broadcast_id, source_video_id FROM dayline_vodmatch_intervals WHERE edit_video_id='EditUnlk001'`).get();
      assert.ok(iv);
      assert.equal(iv.source_video_id, 'UnlinkRp002');
      assert.equal(iv.broadcast_id, 'record:youtube_replay:UnlinkRp002');
    } finally {
      checkStore.close();
    }
  });
});

test('Fix 4: migration 0022 allows story activity_type, merges >=3 monthly bursts, and disambiguates cross-year duplicate month', async () => {
  await withTempWs('story-series', async (ws) => {
    await initWorkspace(ws, {
      name: 'StoryTest',
      slug: 'story-test',
      chzzkChannelId: '33334444555566667777888899990000',
      provider: 'rss_public',
    });
    const store = await openDaylineStore(ws);
    try {
      // Verify legacy story-* event row upgrades/story insert works
      store.sqlite.prepare(`
        INSERT INTO dayline_activities (activity_id, channel_id, title, activity_type, official_ranges_json, aliases_json, summary, source_ids_json, withdrawn, updated_at)
        VALUES ('story-test-manual', '33334444555566667777888899990000', '테스트 스토리', 'story', '[]', '[]', '', '["story"]', 0, '2026-12-01T00:00:00Z')
      `).run();

      // 3 separate bursts for the same game across Apr, Aug, Dec -> must merge into 1 annual series
      const recurringDates = [
        '2026-04-01', '2026-04-03', '2026-04-05',
        '2026-08-01', '2026-08-03', '2026-08-05',
        '2026-12-01', '2026-12-03', '2026-12-05',
      ];
      for (let i = 0; i < recurringDates.length; i += 1) {
        const d = recurringDates[i];
        await store.DB.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
           VALUES ('chzzk', ?, ?, ?, ?, ?, '즐겜', '반복게임X', ?, '{}')`,
        ).bind(`710${i}`, d, `${d}T18:00:00+09:00`, `${d}T20:00:00+09:00`, Date.parse(`${d}T20:00:00+09:00`), `${d}T20:00:00Z`).run();
      }
      // 2 bursts in Dec 2025 & Dec 2026 -> must disambiguate year (25.12월 vs 26.12월)
      const crossYearDec = ['2025-12-26', '2025-12-27', '2025-12-28', '2026-12-10', '2026-12-11', '2026-12-12'];
      for (let i = 0; i < crossYearDec.length; i += 1) {
        const d = crossYearDec[i];
        await store.DB.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
           VALUES ('chzzk', ?, ?, ?, ?, ?, '생존', '교차연도게임Y', ?, '{}')`,
        ).bind(`720${i}`, d, `${d}T18:00:00+09:00`, `${d}T20:00:00+09:00`, Date.parse(`${d}T20:00:00+09:00`), `${d}T20:00:00Z`).run();
      }
      // Story campaign burst -> must store activity_type = 'story'
      const storyDates = ['2026-06-01', '2026-06-02', '2026-06-03'];
      for (let i = 0; i < storyDates.length; i += 1) {
        const d = storyDates[i];
        await store.DB.prepare(
          `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
           VALUES ('chzzk', ?, ?, ?, ?, ?, ?, '캠페인게임Z', ?, '{}')`,
        ).bind(`730${i}`, d, `${d}T18:00:00+09:00`, `${d}T20:00:00+09:00`, Date.parse(`${d}T20:00:00+09:00`), i === 2 ? '엔딩 도전!' : `스토리 진행 ${i + 1}일차`, `${d}T20:00:00Z`).run();
      }
    } finally {
      store.close();
    }

    const actStore = await openDaylineStore(ws);
    try {
      await extractAndSaveActivities(actStore, { workspaceDir: ws, nowMs: Date.parse('2026-12-20T00:00:00Z') });
    } finally {
      actStore.close();
    }
    const check = await openDaylineStore(ws);
    try {
      const acts = check.sqlite.prepare(`SELECT activity_id, title, activity_type FROM dayline_activities WHERE withdrawn = 0`).all();
      const recActs = acts.filter((a) => a.title.startsWith('반복게임X'));
      assert.equal(recActs.length, 1, `expected 1 merged annual series, got ${JSON.stringify(recActs)}`);
      assert.equal(recActs[0].title, '반복게임X');

      const decActs = acts.filter((a) => a.title.startsWith('교차연도게임Y')).map((a) => a.title).sort();
      assert.deepEqual(decActs, ['교차연도게임Y (25.12월)', '교차연도게임Y (26.12월)']);

      const storyAct = acts.find((a) => a.title.startsWith('캠페인게임Z'));
      assert.ok(storyAct, `expected story activity, got ${JSON.stringify(acts)}`);
      assert.equal(storyAct.activity_type, 'story');
    } finally {
      check.close();
    }
  });
});

test('Fix 5: publicPeriod().broadcasts stays strictly chronological after standalone replay append', async () => {
  await withTempWs('period-sort', async (ws) => {
    await initWorkspace(ws, {
      name: 'SortTest',
      slug: 'sort-test',
      chzzkChannelId: '44445555666677778888999900001111',
      youtubeChannelId: 'UCSortMain00000000000001',
      youtubeVodChannelId: 'UCSortVod000000000000002',
      provider: 'rss_public',
    });
    const store = await openDaylineStore(ws);
    try {
      await store.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES ('chzzk', '8101', '2026-02-01', '2026-02-01T18:00:00+09:00', '2026-02-01T20:00:00+09:00', ?, '2월 방송', '게임', ?, '{}')`,
      ).bind(Date.parse('2026-02-01T20:00:00+09:00'), '2026-02-01T20:00:00Z').run();
      await store.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, updated_at, details_json)
         VALUES ('chzzk', '8102', '2026-11-01', '2026-11-01T18:00:00+09:00', '2026-11-01T20:00:00+09:00', ?, '11월 방송', '게임', ?, '{}')`,
      ).bind(Date.parse('2026-11-01T20:00:00+09:00'), '2026-11-01T20:00:00Z').run();
      // Mid-year standalone replay (no matching broadcast_record)
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, published_on, metadata_json, video_kind, playback_status, match_status)
         VALUES ('youtube', 'MidYrRep001', 'UCSortVod000000000000002', '6월 다시보기', '2026-06-15', '{"durationSeconds":7200,"publishedAt":"2026-06-15T10:00:00Z"}', 'youtube_full_replay', 'playable', 'unmatched')`,
      ).run();

      const wsPack = JSON.parse(await readFile(join(ws, 'cva-dayline.workspace.json'), 'utf8'));
      const resp = await publicPeriod(
        store.DB,
        new URLSearchParams('months=12'),
        Date.parse('2026-12-10T00:00:00Z'),
        null,
        { channelPack: wsPack },
      );
      const body = resp?.broadcasts ? resp : await resp.json();
      const dates = body.broadcasts.map((b) => b.broadcastDate);
      assert.deepEqual(dates, ['2026-02-01', '2026-06-15', '2026-11-01']);
    } finally {
      store.close();
    }
  });
});
