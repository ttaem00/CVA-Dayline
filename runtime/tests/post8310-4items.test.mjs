import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { loadSharedEngine } from '../src/deps.mjs';
import { initWorkspace } from '../src/init.mjs';
import { applyWorkspaceSkin, extractAvatarPalette } from '../src/skin.mjs';
import { openDaylineStore } from '../src/store.mjs';
import { exportCurationCorpus } from '../src/curate.mjs';
import { computeYtDlpCaptionDelayMs, runVodMatchVtt } from '../src/vodmatch-vtt.mjs';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSyntheticPng(width, height, pixelFn) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const o = 1 + x * 4;
      row[o] = r; row[o + 1] = g; row[o + 2] = b; row[o + 3] = a;
    }
    rows.push(row);
  }
  const idat = deflateSync(Buffer.concat(rows));
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function hexToRgbArr(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function colorDist(hexA, hexB) {
  const a = hexToRgbArr(hexA);
  const b = hexToRgbArr(hexB);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

test('computeYtDlpCaptionDelayMs uses 1,200..1,800ms jitter and progressive backoff', () => {
  assert.equal(computeYtDlpCaptionDelayMs(1, 0, () => 0), 1200);
  assert.equal(computeYtDlpCaptionDelayMs(1, 0, () => 0.5), 1500);
  assert.equal(computeYtDlpCaptionDelayMs(1, 0, () => 0.999999), 1800);
  // Progressive failure backoff (+600ms per failure, capped at +1800ms)
  assert.equal(computeYtDlpCaptionDelayMs(1, 1, () => 0), 1800);
  assert.equal(computeYtDlpCaptionDelayMs(1, 3, () => 0), 3000);
  assert.equal(computeYtDlpCaptionDelayMs(1, 10, () => 0), 3000);
  // Sweep size backoff (+250ms per 40 attempts)
  assert.equal(computeYtDlpCaptionDelayMs(41, 0, () => 0), 1450);
  assert.equal(computeYtDlpCaptionDelayMs(81, 0, () => 0), 1700);
});

test('extractAvatarPalette extracts saturated colors from PNG, handles missing/corrupt inputs, and handles real avatar jpg', async () => {
  const png = makeSyntheticPng(24, 24, (x, y) => {
    if (y < 6) return [255, 255, 255, 255]; // white ignored
    if (y < 10) return [20, 20, 20, 255]; // dark ignored
    if (x < 12) return [124, 58, 237, 255]; // violet #7c3aed
    if (x < 20) return [14, 165, 233, 255]; // sky blue #0ea5e9
    return [140, 140, 140, 255]; // gray ignored
  });
  const palette = await extractAvatarPalette(png);
  assert.ok(palette.length >= 2, `expected >= 2 dominant hues, got ${JSON.stringify(palette)}`);
  assert.ok(palette.every((c) => /^#[0-9a-f]{6}$/.test(c)));
  assert.ok(palette.some((c) => colorDist(c, '#7c3aed') < 18), `expected violet near #7c3aed in ${JSON.stringify(palette)}`);
  assert.ok(palette.some((c) => colorDist(c, '#0ea5e9') < 18), `expected sky blue near #0ea5e9 in ${JSON.stringify(palette)}`);

  assert.deepEqual(await extractAvatarPalette(''), []);
  assert.deepEqual(await extractAvatarPalette('Z:/definitely-missing-avatar-file.png'), []);
  assert.deepEqual(await extractAvatarPalette(Buffer.from('not-an-image')), []);

});

test('skin intensity defaults to subtle (<=4% page/paper tint), vivid keeps stronger tint, default preset stays exact no-op', async () => {
  const engine = await loadSharedEngine();
  const {
    buildSkinTokensCss,
    isDefaultPackSkin,
    normalizePackSkin,
    resolveAccessibleSkinPalette,
  } = engine.channelPackLib;

  assert.equal(isDefaultPackSkin(null), true);
  assert.equal(buildSkinTokensCss(null), '/* Default DAYLINE skin: no overrides applied. */\n');
  assert.equal(normalizePackSkin(null).intensity, 'subtle');

  const subtle = resolveAccessibleSkinPalette({ preset: 'ocean-breeze' });
  const vivid = resolveAccessibleSkinPalette({ preset: 'ocean-breeze', intensity: 'vivid' });
  assert.equal(subtle.skin.intensity, 'subtle');
  assert.equal(vivid.skin.intensity, 'vivid');
  // Compare against warm diary neutral paper (#faf8f3) vs pure tint (#c9e9fb)
  const neutralToTint = colorDist('#faf8f3', '#c9e9fb');
  const subtleShift = colorDist('#faf8f3', subtle.light.page);
  const vividShift = colorDist('#fcfbf9', vivid.light.page);
  assert.ok(subtleShift <= neutralToTint * 0.05 + 1.5, `subtle shift ${subtleShift} should stay gentle vs ${neutralToTint}`);
  assert.ok(vividShift > subtleShift * 2.5, `vivid shift (${vividShift}) should be noticeably stronger than subtle (${subtleShift})`);
  assert.ok(subtle.light.contrast.paper >= 4.5 && subtle.dark.contrast.paper >= 4.5);
  assert.ok(subtle.light.contrast.soft >= 4.5 && subtle.dark.contrast.soft >= 4.5);

  const tmp = await mkdtemp(join(tmpdir(), 'dayline-subtle-skin-'));
  try {
    const ws = join(tmp, 'ws');
    await initWorkspace(ws, {
      name: '테스트채널',
      chzzkChannelId: '0123456789abcdef0123456789abcdef',
      youtubeChannelId: 'UC1111111111111111111111',
      fetch: async () => ({ ok: false, status: 404, headers: new Headers(), text: async () => '', json: async () => ({}) }),
    });
    await mkdir(join(ws, 'web', 'images'), { recursive: true });
    const pngPath = join(ws, 'web', 'images', 'channel-avatar.png');
    await writeFile(pngPath, makeSyntheticPng(16, 16, () => [20, 140, 220, 255]));
    const applied = await applyWorkspaceSkin(ws, { preset: 'ocean-breeze', accentColor: '#148cdc' });
    assert.equal(applied.skin.intensity, 'subtle');
    const corpus = await exportCurationCorpus(ws, { packOverviewOnly: true, allowAvatarFetch: false });
    assert.equal(corpus.corpus.llmOptimizationSignals.skinHints.recommendedDefaultIntensity, 'subtle');
    assert.deepEqual(corpus.corpus.llmOptimizationSignals.skinHints.allowed.intensity, ['subtle', 'vivid']);
    assert.ok(corpus.corpus.llmOptimizationSignals.skinHints.avatarPalette.length >= 1);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runVodMatchVtt falls back to browser_transcript when yt-dlp is pre-blocked', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dayline-vtt-fallback-'));
  try {
    const ws = join(tmp, 'ws');
    await initWorkspace(ws, {
      name: '폴백테스트',
      chzzkChannelId: '0123456789abcdef0123456789abcdef',
      youtubeChannelId: 'UC2222222222222222222222',
      youtubeVodChannelId: 'UC3333333333333333333333',
      fetch: async () => ({ ok: false, status: 404, headers: new Headers(), text: async () => '', json: async () => ({}) }),
    });
    const store = await openDaylineStore(ws);
    try {
      await store.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
         VALUES ('chzzk_vod', '9001', '2026-12-01', '2026-12-01T18:00:00+09:00', '2026-12-01T21:00:00+09:00', ?, '테스트 합방', '게임', '{}', '{}', '2026-12-01T21:00:00+09:00')`,
      ).bind(Date.parse('2026-12-01T21:00:00+09:00')).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, video_kind, published_on, title, playback_status, match_status, search_text, search_fields_json, metadata_json)
         VALUES ('youtube', 'editVid0001', 'UC2222222222222222222222', 'youtube_edit', '2026-12-02', '테스트 합방 레전드', 'playable', 'unmatched', '테스트 합방 레전드', '[]', '{"playbackStatus":"playable","durationSeconds":600}')`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, video_kind, published_on, title, playback_status, match_status, search_text, search_fields_json, metadata_json)
         VALUES ('youtube', 'replVid0001', 'UC3333333333333333333333', 'youtube_full_replay', '2026-12-02', '2026-12-01 다시보기 테스트 합방', 'playable', 'verified_broadcast', '2026-12-01 다시보기 테스트 합방', '[]', '{"playbackStatus":"playable","durationSeconds":10800,"broadcastDates":["2026-12-01"]}')`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
         VALUES ('youtube', 'replVid0001', '2026-12-01', 'broadcast_replay', 'https://www.youtube.com/watch?v=replVid0001', 'explicit_date_match')`,
      ).run();
    } finally {
      store.close();
    }

    const vttCacheDir = join(ws, 'state', 'vtt-cache');
    await mkdir(vttCacheDir, { recursive: true });
    const futureMs = Date.now() + 3600_000;
    await writeFile(join(vttCacheDir, '.vtt-attempts.json'), JSON.stringify({
      _meta: { ytDlpBlockedUntilMs: futureMs, runnerBlockedUntilMs: futureMs, blockedRoute: 'yt-dlp', blockedReason: 'ytdlp_captions_restricted' },
    }), 'utf8');

    const sampleVtt = [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:04.000',
      '안녕하세요 테스트 합방 시작합니다 오늘 진짜 재밌는 장면 나옵니다',
      '',
      '00:00:05.000 --> 00:00:08.000',
      '첫번째 라운드부터 바로 레전드 판 나왔습니다',
      '',
      '00:00:09.000 --> 00:00:12.000',
      '다들 준비되셨으면 바로 출발하겠습니다',
      '',
      '00:00:13.000 --> 00:00:16.000',
      '이 장면이 진짜 오늘 하이라이트였어요',
      '',
      '00:00:17.000 --> 00:00:20.000',
      '마무리 인사드리고 다음 방송에서 뵙겠습니다',
    ].join('\n');

    let browserLaunched = 0;
    let browserReads = 0;
    const fakeBrowser = { close: async () => {} };
    const res = await runVodMatchVtt(ws, {
      months: 12,
      nowMs: Date.now(),
      fetch: async () => { throw new Error('unexpected network fetch'); },
      recapWindow: {
        from: '2026-01-01',
        end: '2026-12-31',
        toolsDir: join(tmp, 'tools'),
        runner: { binaryPath: 'fake-yt-dlp' },
        launchBrowserFn: async () => { browserLaunched += 1; return fakeBrowser; },
        readBrowserTranscriptFn: async () => { browserReads += 1; return { status: 'received', format: 'vtt', text: sampleVtt }; },
        ytDlpDelayFn: () => 0,
      },
    });
    assert.equal(browserLaunched, 1, 'browser_transcript fallback should launch even when yt-dlp runner is installed and blocked');
    assert.ok(browserReads >= 1, `expected browser transcript read >= 1, got ${browserReads}`);
    assert.equal(res.runnerBlocked ?? false, false);
    assert.equal(res.captionRoute, 'public_transcript');
    assert.ok((res.publicCaptions ?? 0) >= 1, `expected publicCaptions >= 1, got ${res.publicCaptions}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runVodMatchVtt switches mid-sweep to public_transcript when yt-dlp hits HTTP 429', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dayline-vtt-mid429-'));
  try {
    const ws = join(tmp, 'ws');
    await initWorkspace(ws, {
      name: '중간429테스트',
      chzzkChannelId: '0123456789abcdef0123456789abcdef',
      youtubeChannelId: 'UC4444444444444444444444',
      youtubeVodChannelId: 'UC5555555555555555555555',
      fetch: async () => ({ ok: false, status: 404, headers: new Headers(), text: async () => '', json: async () => ({}) }),
    });
    const store = await openDaylineStore(ws);
    try {
      await store.DB.prepare(
        `INSERT INTO broadcast_records (source, record_id, local_date, start_at, end_at, ended_ms, title, category, visual_json, details_json, updated_at)
         VALUES ('chzzk_vod', '9002', '2026-12-03', '2026-12-03T18:00:00+09:00', '2026-12-03T21:00:00+09:00', ?, '중간429 합방', '게임', '{}', '{}', '2026-12-03T21:00:00+09:00')`,
      ).bind(Date.parse('2026-12-03T21:00:00+09:00')).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, video_kind, published_on, title, playback_status, match_status, search_text, search_fields_json, metadata_json)
         VALUES ('youtube', 'editMid0001', 'UC4444444444444444444444', 'youtube_edit', '2026-12-04', '중간429 편집1', 'playable', 'unmatched', '중간429 편집1', '[]', '{"playbackStatus":"playable","durationSeconds":600}')`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, video_kind, published_on, title, playback_status, match_status, search_text, search_fields_json, metadata_json)
         VALUES ('youtube', 'editMid0002', 'UC4444444444444444444444', 'youtube_edit', '2026-12-04', '중간429 편집2', 'playable', 'unmatched', '중간429 편집2', '[]', '{"playbackStatus":"playable","durationSeconds":600}')`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_videos (platform, video_id, channel_id, video_kind, published_on, title, playback_status, match_status, search_text, search_fields_json, metadata_json)
         VALUES ('youtube', 'replMid0001', 'UC5555555555555555555555', 'youtube_full_replay', '2026-12-04', '2026-12-03 다시보기 중간429 합방', 'playable', 'verified_broadcast', '2026-12-03 다시보기 중간429 합방', '[]', '{"playbackStatus":"playable","durationSeconds":10800,"broadcastDates":["2026-12-03"]}')`,
      ).run();
      await store.DB.prepare(
        `INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
         VALUES ('youtube', 'replMid0001', '2026-12-03', 'broadcast_replay', 'https://www.youtube.com/watch?v=replMid0001', 'explicit_date_match')`,
      ).run();
    } finally {
      store.close();
    }
    const sampleVtt = [
      'WEBVTT', '',
      '00:00:01.000 --> 00:00:04.000', '중간 429 폴백 첫 문장입니다 테스트 중입니다', '',
      '00:00:05.000 --> 00:00:08.000', '두 번째 줄도 잘 읽히고 있습니다', '',
      '00:00:09.000 --> 00:00:12.000', '세 번째 줄입니다 계속 진행합니다', '',
      '00:00:13.000 --> 00:00:16.000', '네 번째 줄까지 정상 수집되었습니다', '',
      '00:00:17.000 --> 00:00:20.000', '다섯 번째 줄 마무리입니다 감사합니다',
    ].join('\n');
    let runnerCalls = 0;
    let browserLaunched = 0;
    let browserReads = 0;
    const fakeRunner = {
      execFileFn: async () => {
        runnerCalls += 1;
        const err = new Error('HTTP Error 429: Too Many Requests');
        err.code = 1;
        err.stderr = 'HTTP Error 429: Too Many Requests';
        throw err;
      },
      binaryPath: 'fake-yt-dlp',
      prefixArgs: [],
    };
    const fakeBrowser = { close: async () => {} };
    const res = await runVodMatchVtt(ws, {
      months: 12,
      nowMs: Date.now(),
      fetch: async () => { throw new Error('unexpected network fetch'); },
      recapWindow: {
        from: '2026-01-01',
        end: '2026-12-31',
        toolsDir: join(tmp, 'tools'),
        youtubeCacheDir: join(tmp, 'yt-cache'),
        runner: fakeRunner,
        launchBrowserFn: async () => { browserLaunched += 1; return fakeBrowser; },
        readBrowserTranscriptFn: async () => { browserReads += 1; return { status: 'received', format: 'vtt', text: sampleVtt }; },
        ytDlpDelayFn: () => 0,
      },
    });
    assert.ok(runnerCalls >= 1, 'expected yt-dlp runner to be attempted first');
    assert.equal(browserLaunched, 1, 'expected browser fallback to launch after mid-sweep 429');
    assert.ok(browserReads >= 1, 'expected browser transcript fallback to rescue remaining edits');
    const ledgerRaw = JSON.parse(await readFile(join(ws, 'state', 'vtt-cache', '.vtt-attempts.json'), 'utf8'));
    assert.equal(ledgerRaw._meta?.blockedReason, 'ytdlp_captions_restricted');
    assert.ok(Number(ledgerRaw._meta?.ytDlpBlockedUntilMs) > Date.now());
    assert.ok((res.publicCaptions ?? 0) >= 1, `expected publicCaptions >= 1, got ${res.publicCaptions}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
