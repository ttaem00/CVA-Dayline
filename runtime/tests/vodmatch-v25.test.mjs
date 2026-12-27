import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SPEED_DRIFT_RATIOS,
  alignAudioDescriptors,
  buildAudioShingleIndex,
  buildDescriptorsFromPcm,
  resolveChzzkPublicAudio,
  resolveYoutubePublicAudio,
  searchAudioSources,
} from '../src/vodmatch-audio.mjs';
import {
  buildVodmatchHonestSummary,
  extractDisjointAlignedMatches,
  indexSourceCaptionGrams,
  parseVttCues,
  runRecapCaptions,
  runVodMatchVtt,
  shiftIsoDate,
} from '../src/vodmatch-vtt.mjs';
import { runVodMatchLite } from '../src/vodmatch-lite.mjs';
import { initWorkspace } from '../src/init.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { runAnnualRecap } from '../src/recap.mjs';

const SR = 8000;

function makeSynthSpeech(seed, seconds) {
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

/** Linearly resample a PCM clip to simulate playback speed-up (e.g. 1.05x or 1.08x). */
function timeScalePcm(src, startSec, durSec, speedRatio) {
  const outLen = Math.floor((durSec / speedRatio) * SR);
  const srcStart = Math.floor(startSec * SR);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = srcStart + i * speedRatio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = src[Math.min(src.length - 1, idx)];
    const b = src[Math.min(src.length - 1, idx + 1)];
    out[i] = Math.round(a + (b - a) * frac);
  }
  return out;
}

test('speed-drift ratios cover [0.95..1.10] and align 1.05x/1.08x accelerated clips', () => {
  for (const r of [0.95, 0.98, 1.02, 1.05, 1.08, 1.10]) {
    assert.ok(DEFAULT_SPEED_DRIFT_RATIOS.includes(r), `missing speed ratio ${r}`);
  }
  const srcPcm = makeSynthSpeech(4242, 100);
  const srcDesc = buildDescriptorsFromPcm(srcPcm);
  const srcIndex = buildAudioShingleIndex(srcDesc);

  for (const ratio of [1.05, 1.08]) {
    const spedClip = timeScalePcm(srcPcm, 25, 22, ratio);
    const queryDesc = buildDescriptorsFromPcm(spedClip);
    // Provide approximate hint so we verify the speed-drift window scorer & speed-aware chaining directly.
    const res = alignAudioDescriptors(queryDesc, srcDesc, {
      sourceIndex: srcIndex,
      hintOffsetsSec: [25],
      allowSpeedDrift: true,
      minWindowScore: 0.72,
      minMargin: 0.06,
    });
    assert.ok(res.windows.length >= 1, `expected speed-drift alignment at ${ratio}x (maxScore=${res.maxScore})`);
    assert.ok(
      res.windows.some((w) => w.speedRatio >= ratio - 0.03 && w.speedRatio <= ratio + 0.03),
      `expected detected speed near ${ratio}x, got ${res.windows.map((w) => w.speedRatio)}`,
    );
    assert.ok(Math.abs(res.intervals[0].sourceStartSec - 25) <= 3.0);
  }
});

test('3-anchor micro-anchor mode passes monotone jump-cut Shorts with dominance and rejects weak/non-monotone traps', () => {
  const srcPcm = makeSynthSpeech(5150, 120);
  const rivalPcm = makeSynthSpeech(9191, 120);
  const srcDesc = buildDescriptorsFromPcm(srcPcm);
  const rivalDesc = buildDescriptorsFromPcm(rivalPcm);

  // Build 3 disjoint 3.8s jump-cut clips separated inside source [15s, 55s, 95s] (monotone).
  const monoPcm = new Int16Array(Math.floor(SR * 15));
  monoPcm.set(srcPcm.subarray(SR * 15, Math.floor(SR * 18.8)), 0);
  monoPcm.set(makeSynthSpeech(701, 1.2), Math.floor(SR * 3.8));
  monoPcm.set(srcPcm.subarray(SR * 55, Math.floor(SR * 58.8)), SR * 5);
  monoPcm.set(makeSynthSpeech(702, 1.2), Math.floor(SR * 8.8));
  monoPcm.set(srcPcm.subarray(SR * 95, Math.floor(SR * 98.8)), SR * 10);
  const monoDesc = buildDescriptorsFromPcm(monoPcm);

  const srcEntry = {
    sourceId: 'youtube:srcMain111',
    broadcastKey: 'chzzk:1001',
    broadcastDate: '2026-03-01',
    sourcePlatform: 'youtube',
    sourceVideoId: 'srcMain111',
    desc: srcDesc,
    index: buildAudioShingleIndex(srcDesc),
  };
  const rivalEntry = {
    sourceId: 'youtube:srcRival22',
    broadcastKey: 'chzzk:1002',
    broadcastDate: '2026-03-02',
    sourcePlatform: 'youtube',
    sourceVideoId: 'srcRival22',
    desc: rivalDesc,
    index: buildAudioShingleIndex(rivalDesc),
  };

  // Multi-source blind_short with 3 monotone hits (>=4s edit, >=15s source gap) must PASS with microAnchor: true.
  const passHits = searchAudioSources(monoDesc, [srcEntry, rivalEntry], { mode: 'blind_short', isShort: true });
  assert.equal(passHits.length, 1);
  assert.equal(passHits[0].sourceId, 'youtube:srcMain111');
  assert.equal(passHits[0].microAnchor, true);
  assert.ok(passHits[0].windowCount >= 3);

  // Same-SFX clustered source-offset trap: 4 edit cuts all hitting [40..48s] must return 0 matches.
  const sfxClip = srcPcm.subarray(SR * 40, Math.floor(SR * 43.8));
  const clusterPcm = new Int16Array(Math.floor(SR * 28));
  for (let i = 0; i < 4; i += 1) {
    clusterPcm.set(sfxClip, i * SR * 7);
    if (i < 3) clusterPcm.set(makeSynthSpeech(810 + i, 3.2), i * SR * 7 + Math.floor(SR * 3.8));
  }
  const clusterReject = searchAudioSources(buildDescriptorsFromPcm(clusterPcm), [srcEntry, rivalEntry], { mode: 'blind_short', isShort: true });
  assert.equal(clusterReject.length, 0, 'clustered SFX hits (<15s source gap) must be rejected');

  // Single-source blind_short with only 3 hits must REJECT (requires >=4 when single-source blind).
  const singleBlindReject = searchAudioSources(monoDesc, [srcEntry], { mode: 'blind_short', isShort: true });
  assert.equal(singleBlindReject.length, 0);

  // Non-monotone reversed clip order [95s -> 55s -> 15s] must REJECT micro-anchor gate.
  const revPcm = new Int16Array(Math.floor(SR * 15));
  revPcm.set(srcPcm.subarray(SR * 95, Math.floor(SR * 98.8)), 0);
  revPcm.set(makeSynthSpeech(703, 1.2), Math.floor(SR * 3.8));
  revPcm.set(srcPcm.subarray(SR * 55, Math.floor(SR * 58.8)), SR * 5);
  revPcm.set(makeSynthSpeech(704, 1.2), Math.floor(SR * 8.8));
  revPcm.set(srcPcm.subarray(SR * 15, Math.floor(SR * 18.8)), SR * 10);
  const revReject = searchAudioSources(buildDescriptorsFromPcm(revPcm), [srcEntry, rivalEntry], { mode: 'blind_short', isShort: true });
  assert.equal(revReject.length, 0);

  // Only 2 monotone hits must REJECT micro-anchor gate.
  const twoPcm = new Int16Array(Math.floor(SR * 12));
  twoPcm.set(srcPcm.subarray(SR * 15, Math.floor(SR * 18.8)), 0);
  twoPcm.set(makeSynthSpeech(705, 2.2), Math.floor(SR * 3.8));
  twoPcm.set(srcPcm.subarray(SR * 55, Math.floor(SR * 58.8)), SR * 6);
  const twoReject = searchAudioSources(buildDescriptorsFromPcm(twoPcm), [srcEntry, rivalEntry], { mode: 'blind_short', isShort: true });
  assert.equal(twoReject.length, 0);
});

test('opening-10m BGM cross-broadcast trap is rejected even on micro-anchor path', () => {
  const intro = makeSynthSpeech(8888, 16);
  const srcA = makeSynthSpeech(1111, 100);
  const srcB = makeSynthSpeech(2222, 100);
  srcA.set(intro, SR * 20);
  srcB.set(intro, SR * 25);
  const descA = buildDescriptorsFromPcm(srcA);
  const descB = buildDescriptorsFromPcm(srcB);
  const qDesc = buildDescriptorsFromPcm(intro);
  const hits = searchAudioSources(qDesc, [
    { sourceId: 'chzzk:101', broadcastKey: 'chzzk:101', sourcePlatform: 'chzzk', sourceVideoId: '101', desc: descA, index: buildAudioShingleIndex(descA) },
    { sourceId: 'chzzk:102', broadcastKey: 'chzzk:102', sourcePlatform: 'chzzk', sourceVideoId: '102', desc: descB, index: buildAudioShingleIndex(descB) },
  ], { mode: 'blind_short', isShort: true });
  assert.equal(hits.length, 0);
});

test('jump-cut Short VTT aggregates disjoint single-cue scenes and rejects ties', () => {
  const srcA = parseVttCues(
    'WEBVTT\n\n'
    + '00:10:00.000 --> 00:10:03.000\n우리 오늘 서울대 캠퍼스 무너뜨리는 게임 해볼까\n\n'
    + '00:45:10.000 --> 00:45:13.000\n여기에 커다란 폭탄 세 개 설치하면 바로 끝난다\n\n'
    + '01:12:30.000 --> 01:12:33.000\n이거 완전 물리엔진이 미쳐버린 거 아니냐고\n',
  );
  const srcB = parseVttCues(
    'WEBVTT\n\n'
    + '00:05:00.000 --> 00:05:03.000\n오늘은 맛있는 김치찌개 끓이는 법을 배워봅시다\n\n'
    + '00:25:00.000 --> 00:25:03.000\n양파랑 대파를 크게 썰어서 넣어주면 좋아요\n',
  );
  const shortCues = parseVttCues(
    'WEBVTT\n\n'
    + '00:00:00.000 --> 00:00:02.600\n우리 오늘 서울대 캠퍼스 무너뜨리는 게임 해볼까\n\n'
    + '00:00:03.000 --> 00:00:05.600\n여기에 커다란 폭탄 세 개 설치하면 바로 끝난다\n\n'
    + '00:00:06.000 --> 00:00:08.600\n이거 완전 물리엔진이 미쳐버린 거 아니냐고\n',
  );
  const idxUnique = indexSourceCaptionGrams({ repA: srcA, repB: srcB });
  const matches = extractDisjointAlignedMatches(shortCues, idxUnique, {
    sourceDates: new Map([['repA', '2026-12-01'], ['repB', '2026-12-02']]),
    publishedOn: '2026-12-03',
    isShort: true,
    rejectTies: true,
  });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].sourceId, 'repA');
  assert.ok(matches[0].nonOverlappingCues >= 3);
  assert.ok(matches[0].clusterDistinctGrams >= 20);

  // Tie between two distinct broadcasts must return [].
  const idxTie = indexSourceCaptionGrams({ repA: srcA, repTie: srcA });
  const tieMatches = extractDisjointAlignedMatches(shortCues, idxTie, {
    sourceDates: new Map([['repA', '2026-12-01'], ['repTie', '2026-12-02']]),
    publishedOn: '2026-12-03',
    isShort: true,
    rejectTies: true,
    broadcastKeys: new Map([['repA', 'chzzk:1'], ['repTie', 'chzzk:2']]),
  });
  assert.equal(tieMatches.length, 0);
});

test('adult Chzzk and age-restricted YouTube resolvers emit adult_vod_anonymous_audio_unavailable', async () => {
  const chRes = await resolveChzzkPublicAudio('123456', {
    fetchFn: async () => new Response(JSON.stringify({ content: { adult: true, duration: 3600 } }), { status: 200 }),
  });
  assert.equal(chRes.ok, false);
  assert.equal(chRes.reason, 'adult_vod_anonymous_audio_unavailable');

  const ytRes = await resolveYoutubePublicAudio('dQw4w9WgXcQ', {
    ytDlpBin: 'yt-dlp',
    execFileFn: async () => ({
      stdout: JSON.stringify({ id: 'dQw4w9WgXcQ', availability: 'public', age_limit: 18, duration: 3600, formats: [] }),
    }),
  });
  assert.equal(ytRes.ok, false);
  assert.equal(ytRes.reason, 'adult_vod_anonymous_audio_unavailable');
});

test('shiftIsoDate, Tier-B unique-game Short inferred, MV reject, minDate-45d padding, recap pre-init, and vodmatchSummary', async () => {
  assert.equal(shiftIsoDate('2026-01-01', -45), '2025-11-17');

  const dir = await mkdtemp(join(tmpdir(), 'cva-dayline-v25-'));
  try {
    // 1. Verify recap.mjs accepts state/gcp-consent.json pre-init entry cleanly.
    const preInitDir = join(dir, 'preinit');
    await mkdir(join(preInitDir, 'state'), { recursive: true });
    await writeFile(join(preInitDir, 'state', 'gcp-consent.json'), JSON.stringify({ ok: true }), 'utf8');
    await assert.rejects(
      () => runAnnualRecap([
        '--workspace', preInitDir,
        '--name', '테스트',
        '--chzzk', '0123456789abcdef0123456789abcdef',
        '--no-auto-curate',
      ], {
        fetchFn: async () => new Response(JSON.stringify({ code: 404 }), { status: 404 }),
      }),
      (err) => !String(err?.message || '').includes('RECAP_NEW_WORKSPACE_REQUIRED'),
    );

    // 2. Build isolated workspace with year-boundary replay (-20d), unique-game Short, MV Short, and adult VOD.
    const ws = join(dir, 'ws');
    await initWorkspace(ws, {
      name: '테스트스트리머',
      chzzkUrl: '0123456789abcdef0123456789abcdef',
      youtubeUrl: 'UCtestMain00000000000001',
      youtubeVodUrl: 'UCtestVod000000000000001',
      includeShorts: true,
    });
    const store = await openDaylineStore(ws);
    try {
      await store.withTransaction(async () => {
        // Year-boundary broadcast (Dec 20, 2025 — inside minDate - 45d for 2026-01-01 window).
        await store.DB.prepare(`
          INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, details_json, updated_at)
          VALUES ('chzzk_vod', '9001001', '2025-12-20', '2025-12-20T10:00:00+09:00', '2025-12-20T14:00:00+09:00', ?, '엘든링 보스전 도전', 'ELDEN RING', ?, '2026-05-01T00:00:00Z')
        `).bind(Date.parse('2025-12-20T14:00:00+09:00'), JSON.stringify({ broadcastId: 'chzzk:9001001', originalVodId: '9001001' })).run();
        await store.DB.prepare(`
          INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, video_kind, playback_status, match_status, published_on, metadata_json)
          VALUES ('youtube', 'repDec20AAA', 'UCtestVod000000000000001', '[2025.12.20] 엘든링 풀 다시보기', 'youtube_full_replay', 'playable', 'verified_broadcast', '2025-12-21', ?)
        `).bind(JSON.stringify({ durationSeconds: 14400 })).run();
        await store.DB.prepare(`
          INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
          VALUES ('youtube', 'repDec20AAA', '2025-12-20', 'broadcast_replay', 'https://www.youtube.com/watch?v=repDec20AAA', 'target:chzzk:9001001 strict_vodmatch_lite:explicit_stated_date')
        `).run();

        // Unique-game broadcast on 2026-03-10 for Short Rule A test.
        await store.DB.prepare(`
          INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, details_json, updated_at)
          VALUES ('chzzk_vod', '9002002', '2026-03-10', '2026-03-10T18:00:00+09:00', '2026-03-10T22:00:00+09:00', ?, '아침까지 달리는 슬레이 더 스파이어', 'Slay the Spire', ?, '2026-05-01T00:00:00Z')
        `).bind(Date.parse('2026-03-10T22:00:00+09:00'), JSON.stringify({ broadcastId: 'chzzk:9002002', originalVodId: '9002002' })).run();

        // Unrelated adult-restricted broadcast on 2026-04-05.
        await store.DB.prepare(`
          INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, details_json, updated_at)
          VALUES ('chzzk_vod', '9003003', '2026-04-05', '2026-04-05T20:00:00+09:00', '2026-04-05T23:00:00+09:00', ?, '공포 야간 탐방', 'Horror Night', ?, '2026-05-01T00:00:00Z')
        `).bind(Date.parse('2026-04-05T23:00:00+09:00'), JSON.stringify({ broadcastId: 'chzzk:9003003', originalVodId: '9003003', adult: true })).run();
        await store.DB.prepare(`
          INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, video_kind, playback_status, match_status, published_on, metadata_json)
          VALUES ('chzzk', '9003003', '0123456789abcdef0123456789abcdef', '공포 야간 탐방', 'chzzk_vod', 'restricted', 'verified', '2026-04-05', ?)
        `).bind(JSON.stringify({ adult: true })).run();

        // Playable Short matching unique game Slay the Spire in 0..7d -> should infer with ZERO fake intervals.
        await store.DB.prepare(`
          INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, video_kind, playback_status, match_status, published_on, metadata_json)
          VALUES ('youtube', 'shtSpire111', 'UCtestMain00000000000001', 'Slay the Spire 완벽한 덱으로 1턴 킬', 'youtube_short', 'playable', 'unmatched', '2026-03-12', ?)
        `).bind(JSON.stringify({ isShort: true, durationSeconds: 42, publishedAt: '2026-03-12T12:00:00+09:00' })).run();

        // MV/cover Short mentioning the same game must be HARD-REJECTED.
        await store.DB.prepare(`
          INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, video_kind, playback_status, match_status, published_on, metadata_json)
          VALUES ('youtube', 'shtMvCover2', 'UCtestMain00000000000001', 'Slay the Spire OST 커버곡 불러보았습니다 MV', 'youtube_short', 'playable', 'unmatched', '2026-03-12', ?)
        `).bind(JSON.stringify({ isShort: true, durationSeconds: 45, publishedAt: '2026-03-12T15:00:00+09:00' })).run();

        // Year-boundary compilation uploaded 2026-01-03 (references Dec 2025 replay).
        await store.DB.prepare(`
          INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, video_kind, playback_status, match_status, published_on, metadata_json)
          VALUES ('youtube', 'compJan03AA', 'UCtestMain00000000000001', '2025년 12월 엘든링 하이라이트 모음', 'youtube_edit', 'playable', 'unmatched', '2026-01-03', ?)
        `).bind(JSON.stringify({ durationSeconds: 600 })).run();

        // Out-of-window edit (2025-12-22) must NOT be mutated when minDate = 2026-01-01.
        await store.DB.prepare(`
          INSERT INTO dayline_archive_videos (platform, video_id, channel_id, title, video_kind, playback_status, match_status, published_on, metadata_json)
          VALUES ('youtube', 'oldEditDec2', 'UCtestMain00000000000001', '2025년 12월 일반 편집본', 'youtube_edit', 'playable', 'unmatched', '2025-12-22', ?)
        `).bind(JSON.stringify({ durationSeconds: 300 })).run();
      });

      const liteRes = await runVodMatchLite(store, { nowMs: Date.parse('2026-05-01T00:00:00Z') });
      assert.ok(liteRes.inferredCount >= 1);
      const spireRow = store.sqlite.prepare("SELECT match_status, metadata_json FROM dayline_archive_videos WHERE video_id='shtSpire111'").get();
      assert.equal(spireRow.match_status, 'inferred');
      const spireMeta = JSON.parse(spireRow.metadata_json);
      assert.equal(spireMeta.matchProof, 'short_unique_window_inferred');
      assert.deepEqual(spireMeta.broadcastDates, ['2026-03-10']);
      const spireIvs = store.sqlite.prepare("SELECT COUNT(*) AS c FROM dayline_vodmatch_intervals WHERE edit_video_id='shtSpire111'").get();
      assert.equal(spireIvs.c, 0, 'Tier-B inferred Short must have ZERO fake intervals');

      const mvRow = store.sqlite.prepare("SELECT match_status FROM dayline_archive_videos WHERE video_id='shtMvCover2'").get();
      assert.equal(mvRow.match_status, 'unmatched', 'MV/cover Short must be rejected');

      // Honest summary check.
      const summary = buildVodmatchHonestSummary(store, {
        from: '2026-01-01',
        end: '2026-12-31',
        runnerBlocked: true,
        ffmpegAvailable: true,
        ytDlpAvailable: true,
      });
      assert.equal(summary.inferredBroadcastCount, 1);
      assert.equal(summary.tools.vttCooldown, true);
      assert.match(summary.summaryKo, /추정 원방송 1편/);
      assert.match(summary.summaryKo, /자막 제한·예산으로 백그라운드 대기/);
    } finally {
      store.close();
    }

    // Verify minDate - 45d replay padding inside runVodMatchVtt without mutating out-of-window edit.
    const vttRes = await runVodMatchVtt(ws, {
      recapWindow: { from: '2026-01-01', end: '2026-12-31', runner: null, noToolDownloads: true },
      skipDownload: true,
      incremental: true,
      nowMs: Date.parse('2026-05-01T00:00:00Z'),
      vttByVideoId: {
        repDec20AAA: 'WEBVTT\n\n00:00:01.000 --> 00:00:06.000\n안녕하세요 엘든링 보스 패턴 완벽 공략 시작해보겠습니다\n\n00:00:07.000 --> 00:00:12.000\n지금 이 타이밍에 구르기 피하면 딜 타임이 길게 열립니다\n\n00:00:13.000 --> 00:00:18.000\n여기서 회복약을 마시지 말고 바로 강공격을 넣어야 합니다\n\n00:00:19.000 --> 00:00:25.000\n드디어 말레니아 1페이즈를 노히트로 깔끔하게 넘겼습니다\n\n00:00:26.000 --> 00:00:32.000\n이페이즈 개막 패턴은 오른쪽 대각선으로 뛰면 안전해요\n\n00:00:33.000 --> 00:00:40.000\n물새난격 세 번째 타격 직전에 뒤로 구르는 게 핵심입니다\n',
        compJan03AA: 'WEBVTT\n\n00:00:01.000 --> 00:00:06.000\n안녕하세요 엘든링 보스 패턴 완벽 공략 시작해보겠습니다\n\n00:00:07.000 --> 00:00:12.000\n지금 이 타이밍에 구르기 피하면 딜 타임이 길게 열립니다\n\n00:00:13.000 --> 00:00:18.000\n여기서 회복약을 마시지 말고 바로 강공격을 넣어야 합니다\n\n00:00:19.000 --> 00:00:25.000\n드디어 말레니아 1페이즈를 노히트로 깔끔하게 넘겼습니다\n\n00:00:26.000 --> 00:00:32.000\n이페이즈 개막 패턴은 오른쪽 대각선으로 뛰면 안전해요\n\n00:00:33.000 --> 00:00:40.000\n물새난격 세 번째 타격 직전에 뒤로 구르는 게 핵심입니다\n',
        oldEditDec2: 'WEBVTT\n\n00:00:01.000 --> 00:00:06.000\n안녕하세요 엘든링 보스 패턴 완벽 공략 시작해보겠습니다\n',
      },
      fetch: null,
    });
    assert.ok(vttRes.replaysScanned >= 1, 'Dec 2025 replay must be loaded via minDate - 45d padding');
    assert.ok(vttRes.vodmatchSummary, 'runVodMatchVtt must return vodmatchSummary');
    assert.ok(!vttRes.captionTargetIds.includes('oldEditDec2'), 'out-of-window edit must NOT enter captionTargetIds');

    // Verify runRecapCaptions surfaces vodmatchSummary cleanly.
    const recapCap = await runRecapCaptions(ws, {
      from: '2026-01-01',
      end: '2026-12-31',
      nowMs: Date.parse('2026-05-01T00:00:00Z'),
      fetchFn: null,
      noToolDownloads: true,
    });
    assert.ok(recapCap.vodmatchSummary?.summaryKo);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
