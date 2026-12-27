/**
 * Zero-dependency pure-JS 8 kHz spectral + 3-curve PCM audio matcher.
 * Ported from CHZZ `pipeline/replay_continuity/audio_evidence.py` (`local_audio_evidence.v5`)
 * and `pipeline/audio_search_index.py` (`_spectral_profile`).
 *
 * - Strictly anonymous public HTTPS acquisition (no cookies, no browser profiles, no auth).
 * - Never persists raw audio or signed playback URLs; caches only compact Int16 descriptors (~0.69 MB/hr).
 * - Safe to share across both `CVA-Dayline` public runtime and `ttaem-schedule` maintenance scripts.
 */
import { randomUUID } from 'node:crypto';
import { execFile as nodeExecFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

export const AUDIO_SAMPLE_RATE = 8000;
export const AUDIO_FRAME_SAMPLES = 2000; // 0.25s window
export const AUDIO_HOP_SAMPLES = 1000;   // 0.125s hop (dual phase: 0.0s & +0.125s)
export const AUDIO_HOP_SEC = AUDIO_HOP_SAMPLES / AUDIO_SAMPLE_RATE; // 0.125
export const AUDIO_STRIDE_HOPS = 2;      // 0.25s frame spacing for shingles/scoring
export const AUDIO_FRAME_DIM = 12;       // 8 bandProfile + log1p(rms) + zcr + delta + variation
export const AUDIO_CACHE_HEADER_BYTES = 32;
export const AUDIO_CACHE_MAGIC = 'CVAAUD01';
export const AUDIO_CACHE_VERSION = 1;
export const MAX_AUDIO_DURATION_SEC = 24 * 3600;
export const MAX_AUDIO_BYTES = 1024 * 1024 * 1024; // 1 GiB safety cap

const FFT_SIZE = 2048;
const BAND_EDGES = [2, 5, 11, 24, 53, 116, 255, 560, 1024];

const HANN_WINDOW = new Float64Array(AUDIO_FRAME_SAMPLES);
for (let i = 0; i < AUDIO_FRAME_SAMPLES; i += 1) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (AUDIO_FRAME_SAMPLES - 1)));
}

const BIT_REV = new Uint16Array(FFT_SIZE);
{
  const bits = 11; // 2^11 = 2048
  for (let i = 0; i < FFT_SIZE; i += 1) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    BIT_REV[i] = r;
  }
}

const TWIDDLE_COS = new Float64Array(FFT_SIZE / 2);
const TWIDDLE_SIN = new Float64Array(FFT_SIZE / 2);
for (let k = 0; k < FFT_SIZE / 2; k += 1) {
  const angle = (-2 * Math.PI * k) / FFT_SIZE;
  TWIDDLE_COS[k] = Math.cos(angle);
  TWIDDLE_SIN[k] = Math.sin(angle);
}

const SAFE_YTDLP_BASE_ARGS = [
  '--ignore-config',
  '--no-cookies',
  '--no-cookies-from-browser',
  '--no-warnings',
];

function clampInt16(val) {
  const r = Math.round(val);
  if (r > 32767) return 32767;
  if (r < -32768) return -32768;
  return r;
}

/** In-place radix-2 Cooley-Tukey complex FFT of length 2048. */
function fft2048(re, im) {
  for (let i = 0; i < FFT_SIZE; i += 1) {
    const j = BIT_REV[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k += 1) {
        const tw = k * step;
        const wr = TWIDDLE_COS[tw];
        const wi = TWIDDLE_SIN[tw];
        const idx1 = start + k;
        const idx2 = idx1 + half;
        const xr = re[idx2] * wr - im[idx2] * wi;
        const xi = re[idx2] * wi + im[idx2] * wr;
        re[idx2] = re[idx1] - xr;
        im[idx2] = im[idx1] - xi;
        re[idx1] += xr;
        im[idx1] += xi;
      }
    }
  }
}

/**
 * Compute one 12-dim Int16 descriptor frame from `AUDIO_FRAME_SAMPLES` mono 8 kHz s16le samples.
 */
function computeFrameDescriptor(samples, startIdx, outInt16, outOffset, re, im, bandEnergies) {
  let sum = 0;
  for (let i = 0; i < AUDIO_FRAME_SAMPLES; i += 1) {
    sum += samples[startIdx + i];
  }
  const mean = sum / AUDIO_FRAME_SAMPLES;

  let sqSum = 0;
  let absSum = 0;
  let diffAbsSum = 0;
  let zcrCount = 0;
  let prevCentered = samples[startIdx] - mean;
  re[0] = prevCentered * HANN_WINDOW[0];
  im[0] = 0;
  sqSum += prevCentered * prevCentered;
  absSum += Math.abs(prevCentered);

  for (let i = 1; i < AUDIO_FRAME_SAMPLES; i += 1) {
    const c = samples[startIdx + i] - mean;
    sqSum += c * c;
    absSum += Math.abs(c);
    diffAbsSum += Math.abs(c - prevCentered);
    if ((prevCentered < 0) !== (c < 0)) zcrCount += 1;
    prevCentered = c;
    re[i] = c * HANN_WINDOW[i];
    im[i] = 0;
  }
  for (let i = AUDIO_FRAME_SAMPLES; i < FFT_SIZE; i += 1) {
    re[i] = 0;
    im[i] = 0;
  }

  fft2048(re, im);

  let bMean = 0;
  for (let b = 0; b < 8; b += 1) {
    const lo = BAND_EDGES[b];
    const hi = BAND_EDGES[b + 1];
    let magSum = 0;
    for (let k = lo; k < hi; k += 1) {
      magSum += Math.hypot(re[k], im[k]);
    }
    const e = Math.log1p(magSum / (hi - lo));
    bandEnergies[b] = e;
    bMean += e;
  }
  bMean /= 8;

  let normSq = 0;
  for (let b = 0; b < 8; b += 1) {
    const centered = bandEnergies[b] - bMean;
    bandEnergies[b] = centered;
    normSq += centered * centered;
  }
  const invNorm = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 0;
  for (let b = 0; b < 8; b += 1) {
    outInt16[outOffset + b] = clampInt16(bandEnergies[b] * invNorm * 16384);
  }

  const rms = Math.sqrt(sqSum / AUDIO_FRAME_SAMPLES);
  const variation = Math.min(1, rms / 32768);
  const zcr = zcrCount / (AUDIO_FRAME_SAMPLES - 1);
  const delta = diffAbsSum / Math.max(1, absSum);

  outInt16[outOffset + 8] = clampInt16(Math.log1p(rms) * 2048);
  outInt16[outOffset + 9] = clampInt16(zcr * 16384);
  outInt16[outOffset + 10] = clampInt16(Math.min(2, delta) * 8192);
  outInt16[outOffset + 11] = clampInt16(variation * 32767);
}

/**
 * Incremental streaming builder: accepts arbitrary PCM s16le Buffer chunks
 * without retaining the full decoded PCM buffer in memory.
 */
export class StreamingPcmDescriptorBuilder {
  constructor() {
    this._ring = new Int16Array(AUDIO_FRAME_SAMPLES * 2);
    this._ringLen = 0;
    this._oddByte = null;
    this._totalSamples = 0;
    this._chunks = [];
    this._frameCount = 0;
    this._re = new Float64Array(FFT_SIZE);
    this._im = new Float64Array(FFT_SIZE);
    this._bandEnergies = new Float64Array(8);
    this._currentBlock = new Int16Array(4096 * AUDIO_FRAME_DIM);
    this._currentBlockFrames = 0;
  }

  _pushFrameFromRing() {
    if (this._currentBlockFrames >= 4096) {
      this._chunks.push(this._currentBlock);
      this._currentBlock = new Int16Array(4096 * AUDIO_FRAME_DIM);
      this._currentBlockFrames = 0;
    }
    computeFrameDescriptor(
      this._ring,
      0,
      this._currentBlock,
      this._currentBlockFrames * AUDIO_FRAME_DIM,
      this._re,
      this._im,
      this._bandEnergies,
    );
    this._currentBlockFrames += 1;
    this._frameCount += 1;
  }

  pushChunk(buf) {
    if (!buf || !buf.length) return;
    let src = buf;
    if (this._oddByte !== null) {
      const merged = Buffer.allocUnsafe(1 + buf.length);
      merged[0] = this._oddByte;
      buf.copy(merged, 1);
      src = merged;
      this._oddByte = null;
    }
    let usableBytes = src.length;
    if (usableBytes & 1) {
      this._oddByte = src[usableBytes - 1];
      usableBytes -= 1;
    }
    const sampleCount = usableBytes >> 1;
    this._totalSamples += sampleCount;
    let pos = 0;
    while (pos < sampleCount) {
      const space = this._ring.length - this._ringLen;
      const take = Math.min(space, sampleCount - pos);
      for (let i = 0; i < take; i += 1) {
        this._ring[this._ringLen + i] = src.readInt16LE((pos + i) * 2);
      }
      this._ringLen += take;
      pos += take;
      while (this._ringLen >= AUDIO_FRAME_SAMPLES) {
        this._pushFrameFromRing();
        this._ring.copyWithin(0, AUDIO_HOP_SAMPLES, this._ringLen);
        this._ringLen -= AUDIO_HOP_SAMPLES;
      }
    }
  }

  finalize() {
    const data = new Int16Array(this._frameCount * AUDIO_FRAME_DIM);
    let offset = 0;
    for (const blk of this._chunks) {
      data.set(blk, offset);
      offset += blk.length;
    }
    if (this._currentBlockFrames > 0) {
      data.set(this._currentBlock.subarray(0, this._currentBlockFrames * AUDIO_FRAME_DIM), offset);
    }
    return {
      version: AUDIO_CACHE_VERSION,
      hopSec: AUDIO_HOP_SEC,
      frameCount: this._frameCount,
      durationSec: Number((this._totalSamples / AUDIO_SAMPLE_RATE).toFixed(3)),
      data,
    };
  }
}

/** Build descriptors directly from an in-memory Int16Array of 8 kHz mono samples (used by tests). */
export function buildDescriptorsFromPcm(samples) {
  const buf = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const builder = new StreamingPcmDescriptorBuilder();
  builder.pushChunk(buf);
  return builder.finalize();
}

export function encodeDescriptorCache(desc) {
  const header = Buffer.alloc(AUDIO_CACHE_HEADER_BYTES);
  header.write(AUDIO_CACHE_MAGIC, 0, 8, 'ascii');
  header.writeUInt32LE(AUDIO_CACHE_VERSION, 8);
  header.writeUInt32LE(Math.round((desc.hopSec || AUDIO_HOP_SEC) * 1000), 12);
  header.writeUInt32LE(desc.frameCount, 16);
  header.writeFloatLE(Number(desc.durationSec || 0), 20);
  const payload = Buffer.from(desc.data.buffer, desc.data.byteOffset, desc.data.byteLength);
  return Buffer.concat([header, payload]);
}

export function decodeDescriptorCache(rawBuf) {
  if (!rawBuf || rawBuf.length < AUDIO_CACHE_HEADER_BYTES) return null;
  if (rawBuf.subarray(0, 8).toString('ascii') !== AUDIO_CACHE_MAGIC) return null;
  const version = rawBuf.readUInt32LE(8);
  const hopMs = rawBuf.readUInt32LE(12);
  const frameCount = rawBuf.readUInt32LE(16);
  const durationSec = rawBuf.readFloatLE(20);
  if (version !== AUDIO_CACHE_VERSION || hopMs !== 125 || frameCount < 0) return null;
  const expectedBytes = AUDIO_CACHE_HEADER_BYTES + frameCount * AUDIO_FRAME_DIM * 2;
  if (rawBuf.length !== expectedBytes) return null;
  const aligned = Buffer.allocUnsafe(frameCount * AUDIO_FRAME_DIM * 2);
  rawBuf.copy(aligned, 0, AUDIO_CACHE_HEADER_BYTES, expectedBytes);
  return {
    version,
    hopSec: hopMs / 1000,
    frameCount,
    durationSec: Number.isFinite(durationSec) ? Number(durationSec.toFixed(3)) : frameCount * AUDIO_HOP_SEC,
    data: new Int16Array(aligned.buffer, aligned.byteOffset, frameCount * AUDIO_FRAME_DIM),
  };
}

export function audioCachePathFor(cacheDir, platform, videoId) {
  const safePlat = platform === 'chzzk' ? 'chzzk' : 'youtube';
  const safeId = String(videoId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) return '';
  return join(cacheDir, `${safePlat}-${safeId}.v1.bin`);
}

export async function readCachedAudioDescriptors(cacheDir, platform, videoId) {
  const p = audioCachePathFor(cacheDir, platform, videoId);
  if (!p || !existsSync(p)) return null;
  try {
    const st = await lstat(p);
    if (!st.isFile() || st.size < AUDIO_CACHE_HEADER_BYTES || st.size > 64 * 1024 * 1024) return null;
    const raw = await readFile(p);
    return decodeDescriptorCache(raw);
  } catch {
    return null;
  }
}

export async function writeCachedAudioDescriptors(cacheDir, platform, videoId, desc) {
  const p = audioCachePathFor(cacheDir, platform, videoId);
  if (!p) return null;
  await mkdir(cacheDir, { recursive: true });
  const tmp = join(cacheDir, `.tmp-${randomUUID()}.bin`);
  const encoded = encodeDescriptorCache(desc);
  try {
    await writeFile(tmp, encoded);
    await rename(tmp, p);
    return p;
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** Check if ffmpeg is executable on PATH or provided path. */
export async function probeFfmpegAvailable(ffmpegBin = 'ffmpeg') {
  try {
    await execFileAsync(ffmpegBin, ['-version'], { timeout: 6000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve anonymous public Chzzk 144p MP4 playback URL (never persists signed URL).
 * Rejects adult VODs, invalid durations, and any MPD containing ContentProtection.
 */
export async function resolveChzzkPublicAudio(vodNo, { fetchFn = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  const cleanId = String(vodNo || '').trim();
  if (!/^[1-9]\d{0,15}$/.test(cleanId)) return { ok: false, reason: 'invalid_vod_id' };
  const metaResp = await fetchFn(`https://api.chzzk.naver.com/service/v2/videos/${cleanId}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!metaResp.ok) return { ok: false, reason: `chzzk_meta_http_${metaResp.status}` };
  const metaJson = await metaResp.json();
  const c = metaJson?.content || {};
  if (c.adult === true) return { ok: false, reason: 'adult_vod_anonymous_audio_unavailable' };
  const durationSec = Number(c.duration || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_AUDIO_DURATION_SEC) {
    return { ok: false, reason: 'invalid_duration' };
  }
  if (!c.videoId || !c.inKey) return { ok: false, reason: 'no_dash_key' };

  const mpdUrl = `https://apis.naver.com/neonplayer/vodplay/v2/playback/${encodeURIComponent(c.videoId)}?key=${encodeURIComponent(c.inKey)}`;
  const mpdResp = await fetchFn(mpdUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/dash+xml' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!mpdResp.ok) return { ok: false, reason: `chzzk_mpd_http_${mpdResp.status}` };
  const xml = await mpdResp.text();
  if (/<ContentProtection\b/i.test(xml)) {
    return { ok: false, reason: 'encrypted_content_protection' };
  }
  const reps = [];
  for (const m of xml.matchAll(/<Representation([^>]*)>[\s\S]*?<BaseURL>([^<]+)<\/BaseURL>/gi)) {
    const attrs = m[1] || '';
    const url = String(m[2] || '').replace(/&amp;/g, '&').trim();
    const bw = Number(attrs.match(/\bbandwidth="(\d+)"/i)?.[1] || 0);
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue;
      if (!parsed.pathname.toLowerCase().endsWith('.mp4')) continue;
      reps.push({ bw, url });
    } catch { /* skip malformed URL */ }
  }
  reps.sort((a, b) => a.bw - b.bw);
  if (!reps.length) return { ok: false, reason: 'no_mp4_representation' };
  return { ok: true, url: reps[0].url, durationSec, bandwidth: reps[0].bw };
}

/**
 * Resolve anonymous public YouTube HTTPS audio-only stream URL via yt-dlp.
 * Rejects live/upcoming, non-public, and age-restricted videos.
 */
export async function resolveYoutubePublicAudio(videoId, { ytDlpBin = '', execFileFn = execFileAsync, timeoutMs = 25_000 } = {}) {
  const cleanId = String(videoId || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(cleanId)) return { ok: false, reason: 'invalid_video_id' };
  if (!ytDlpBin) return { ok: false, reason: 'yt_dlp_unavailable' };
  let stdout = '';
  try {
    const res = await execFileFn(
      ytDlpBin,
      [
        ...SAFE_YTDLP_BASE_ARGS,
        '--dump-single-json',
        '--skip-download',
        `https://www.youtube.com/watch?v=${cleanId}`,
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs, windowsHide: true },
    );
    stdout = res.stdout || '';
  } catch {
    return { ok: false, reason: 'yt_dlp_meta_failed' };
  }
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: 'yt_dlp_meta_invalid_json' };
  }
  if (payload?.id !== cleanId) return { ok: false, reason: 'identity_mismatch' };
  if (payload?.availability !== 'public' || payload?.is_live || ['is_live', 'is_upcoming', 'post_live'].includes(payload?.live_status)) {
    return { ok: false, reason: 'not_public_vod' };
  }
  if (Number(payload?.age_limit || 0) > 0) return { ok: false, reason: 'adult_vod_anonymous_audio_unavailable' };
  const durationSec = Number(payload?.duration || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_AUDIO_DURATION_SEC) {
    return { ok: false, reason: 'invalid_duration' };
  }
  const formats = (Array.isArray(payload?.formats) ? payload.formats : []).filter((f) => {
    if (!f || f.protocol !== 'https') return false;
    if (!f.acodec || f.acodec === 'none') return false;
    if (f.vcodec && f.vcodec !== 'none') return false;
    const url = String(f.url || '');
    if (!url.startsWith('https://')) return false;
    if (f.filesize && Number(f.filesize) > MAX_AUDIO_BYTES) return false;
    return true;
  });
  if (!formats.length) return { ok: false, reason: 'no_https_audio_format' };
  // Prefer compact audio-only HTTPS streams (139/249 m4a/webm ~48kbps, non-DRC when equal).
  const prefRank = (f) => {
    const id = String(f.format_id || '');
    if (id === '139') return 0;
    if (id === '249') return 1;
    if (id.startsWith('139')) return 2;
    if (id.startsWith('249')) return 3;
    if (f.ext === 'm4a') return 4;
    if (f.ext === 'webm') return 5;
    return 6;
  };
  formats.sort((a, b) => prefRank(a) - prefRank(b) || (Number(a.abr || 999) - Number(b.abr || 999)));
  const chosen = formats[0];
  const headers = (chosen.http_headers && typeof chosen.http_headers === 'object')
    ? Object.fromEntries(Object.entries(chosen.http_headers).filter(([k, v]) =>
        typeof k === 'string' && typeof v === 'string' && !/^cookie$/i.test(k)))
    : {};
  return {
    ok: true,
    url: chosen.url,
    durationSec,
    ext: String(chosen.ext || 'm4a').replace(/[^a-z0-9]/gi, '') || 'm4a',
    formatId: String(chosen.format_id || ''),
    filesize: Number(chosen.filesize || chosen.filesize_approx || 0) || null,
    headers,
  };
}

/**
 * Fast parallel bounded HTTP Range downloader into a temporary local file.
 * Beats single-connection ffmpeg URL throttling (~80 KB/s -> 10-46 MB/s).
 */
export async function downloadWithParallelRange(url, destPath, {
  fetchFn = globalThis.fetch,
  headers = {},
  expectedTotalBytes = 0,
  chunkBytes = 2 * 1024 * 1024,
  concurrency = 8,
  maxBytes = MAX_AUDIO_BYTES,
  timeoutMs = 180_000,
  chunkTimeoutMs = 45_000,
} = {}) {
  const baseHeaders = { 'User-Agent': 'Mozilla/5.0', ...headers };
  const deadline = Date.now() + timeoutMs;
  let totalBytes = Number(expectedTotalBytes || 0);
  let acceptRanges = totalBytes > 0;
  try {
    const head = await fetchFn(url, {
      method: 'HEAD',
      headers: baseHeaders,
      signal: AbortSignal.timeout(Math.min(10_000, Math.max(2000, deadline - Date.now()))),
    });
    if (head.ok) {
      const hLen = Number(head.headers?.get?.('content-length') || 0);
      if (hLen > 0) totalBytes = hLen;
      acceptRanges = String(head.headers?.get?.('accept-ranges') || '').toLowerCase().includes('bytes');
    }
  } catch { /* use expectedTotalBytes or probe Range 0-0 */ }

  if (totalBytes > maxBytes) {
    throw new Error('AUDIO_SIZE_LIMIT_EXCEEDED');
  }

  // Fast bounded Range GET for small files (<= 12 MB): raw GET without Range can stall on googlevideo.
  if (!acceptRanges || totalBytes <= 12 * 1024 * 1024) {
    const reqHeaders = totalBytes > 0
      ? { ...baseHeaders, Range: `bytes=0-${totalBytes - 1}` }
      : baseHeaders;
    const resp = await fetchFn(url, {
      headers: reqHeaders,
      signal: AbortSignal.timeout(Math.min(60_000, Math.max(10_000, deadline - Date.now()))),
    });
    if (resp.status !== 200 && resp.status !== 206) throw new Error(`AUDIO_HTTP_${resp.status}`);
    const fh = await open(destPath, 'w');
    let written = 0;
    try {
      const reader = resp.body?.getReader?.();
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          written += value.byteLength;
          if (written > maxBytes) throw new Error('AUDIO_SIZE_LIMIT_EXCEEDED');
          await fh.write(value);
        }
      } else {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > maxBytes) throw new Error('AUDIO_SIZE_LIMIT_EXCEEDED');
        await fh.write(buf);
        written = buf.length;
      }
    } finally {
      await fh.close();
    }
    if (written <= 0) throw new Error('AUDIO_EMPTY_BODY');
    return written;
  }

  const ranges = [];
  for (let start = 0; start < totalBytes; start += chunkBytes) {
    ranges.push([start, Math.min(totalBytes - 1, start + chunkBytes - 1)]);
  }
  const fh = await open(destPath, 'w+');
  let nextIdx = 0;
  let writtenTotal = 0;
  let workerErr = null;
  try {
    const worker = async () => {
      while (!workerErr) {
        const myIdx = nextIdx;
        nextIdx += 1;
        if (myIdx >= ranges.length) break;
        const [start, end] = ranges[myIdx];
        const expectedLen = end - start + 1;
        let ok = false;
        let lastErr = null;
        for (let attempt = 0; attempt < 2 && !ok; attempt += 1) {
          const remaining = deadline - Date.now();
          if (remaining <= 1000) throw new Error('AUDIO_DOWNLOAD_TIMEOUT');
          try {
            const resp = await fetchFn(url, {
              headers: {
                ...baseHeaders,
                Range: `bytes=${start}-${end}`,
              },
              signal: AbortSignal.timeout(Math.min(chunkTimeoutMs, remaining)),
            });
            if (resp.status !== 206 && !(resp.status === 200 && start === 0 && end === totalBytes - 1)) {
              throw new Error(`AUDIO_RANGE_HTTP_${resp.status}`);
            }
            const ab = await resp.arrayBuffer();
            if (ab.byteLength !== expectedLen) {
              throw new Error(`AUDIO_RANGE_SHORT:${ab.byteLength}/${expectedLen}`);
            }
            const buf = Buffer.from(ab);
            let pos = 0;
            while (pos < buf.length) {
              const { bytesWritten } = await fh.write(buf, pos, buf.length - pos, start + pos);
              pos += bytesWritten;
            }
            writtenTotal += buf.length;
            ok = true;
          } catch (err) {
            lastErr = err;
          }
        }
        if (!ok) {
          workerErr = lastErr || new Error('AUDIO_RANGE_FAILED');
          break;
        }
      }
    };
    const count = Math.min(Math.max(1, concurrency), ranges.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
    if (workerErr) throw workerErr;
    if (writtenTotal !== totalBytes) throw new Error(`AUDIO_INCOMPLETE:${writtenTotal}/${totalBytes}`);
    return writtenTotal;
  } finally {
    await fh.close();
  }
}

/**
 * Stream-decode audio from a local media file or bounded remote window into descriptors.
 * Never buffers full decoded PCM in RAM.
 */
export function extractAudioDescriptorsWithFfmpeg(input, {
  ffmpegBin = 'ffmpeg',
  startSec = null,
  durationSec = null,
  timeoutMs = 240_000,
} = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
    if (startSec != null && Number.isFinite(startSec) && startSec >= 0) {
      args.push('-ss', String(startSec.toFixed(2)));
    }
    args.push('-i', String(input));
    // Place -t AFTER -i so HTTP Range seek works accurately on MP4 inputs.
    if (durationSec != null && Number.isFinite(durationSec) && durationSec > 0) {
      args.push('-t', String(durationSec.toFixed(2)));
    }
    args.push('-vn', '-ac', '1', '-ar', String(AUDIO_SAMPLE_RATE), '-f', 's16le', 'pipe:1');

    const child = spawn(ffmpegBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const builder = new StreamingPcmDescriptorBuilder();
    let stderrTail = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(new Error('FFMPEG_TIMEOUT'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      try {
        builder.pushChunk(chunk);
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill();
          rejectPromise(err);
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderrTail.length < 1024) stderrTail += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`FFMPEG_EXIT_${code}:${stderrTail.slice(0, 160)}`));
        return;
      }
      resolvePromise(builder.finalize());
    });
  });
}

/** Fast targeted Chzzk window probe (~1.5s per 90s window, zero full-VOD download). */
export async function extractChzzkWindowDescriptors(vodNo, startSec, durationSec, {
  resolvedUrl = '',
  ffmpegBin = 'ffmpeg',
  fetchFn = globalThis.fetch,
  timeoutMs = 25_000,
} = {}) {
  let url = resolvedUrl;
  if (!url) {
    const info = await resolveChzzkPublicAudio(vodNo, { fetchFn });
    if (!info.ok) return { ok: false, reason: info.reason };
    url = info.url;
  }
  const safeStart = Math.max(0, Number(startSec || 0));
  const safeDur = Math.max(4, Math.min(300, Number(durationSec || 90)));
  try {
    const desc = await extractAudioDescriptorsWithFfmpeg(url, {
      ffmpegBin,
      startSec: safeStart,
      durationSec: safeDur,
      timeoutMs,
    });
    return { ok: true, startSec: safeStart, desc };
  } catch (err) {
    return { ok: false, reason: String(err?.message || 'window_probe_failed').slice(0, 120) };
  }
}

/**
 * Load cached Int16 descriptors or fetch via parallel HTTP Range -> stream-decode -> cache.
 * Always deletes the temporary downloaded media file in `finally`.
 */
export async function ensureAudioDescriptors({
  platform,
  videoId,
  cacheDir,
  ytDlpBin = '',
  ffmpegBin = 'ffmpeg',
  fetchFn = globalThis.fetch,
  execFileFn = execFileAsync,
  maxBytes = MAX_AUDIO_BYTES,
  downloadTimeoutMs = 180_000,
  decodeTimeoutMs = 240_000,
} = {}) {
  const cached = await readCachedAudioDescriptors(cacheDir, platform, videoId);
  if (cached) return { ok: true, cached: true, desc: cached };

  const resolved = platform === 'chzzk'
    ? await resolveChzzkPublicAudio(videoId, { fetchFn })
    : await resolveYoutubePublicAudio(videoId, { ytDlpBin, execFileFn });
  if (!resolved.ok) return { ok: false, cached: false, reason: resolved.reason };

  await mkdir(cacheDir, { recursive: true });
  const ext = platform === 'chzzk' ? 'mp4' : (resolved.ext || 'm4a');
  const tmpMediaPath = join(cacheDir, `.tmp-${randomUUID()}.${ext}`);
  try {
    let decodedDesc = null;
    try {
      await downloadWithParallelRange(resolved.url, tmpMediaPath, {
        fetchFn,
        headers: resolved.headers || {},
        expectedTotalBytes: resolved.filesize || 0,
        maxBytes,
        timeoutMs: downloadTimeoutMs,
      });
    } catch (dlErr) {
      const errMsg = String(dlErr?.message || '');
      // Direct ffmpeg streaming fallback for public Chzzk 144p MP4 when file exceeds maxBytes or range fails.
      if (platform === 'chzzk' && (errMsg === 'AUDIO_SIZE_LIMIT_EXCEEDED' || /^AUDIO_(RANGE|HTTP)_/.test(errMsg))) {
        await rm(tmpMediaPath, { force: true }).catch(() => {});
        decodedDesc = await extractAudioDescriptorsWithFfmpeg(resolved.url, {
          ffmpegBin,
          timeoutMs: Math.max(decodeTimeoutMs, downloadTimeoutMs),
        });
      // Fallback to native yt-dlp download for anonymous YouTube URLs that return 403/timeout on raw fetch.
      } else if (platform === 'youtube' && ytDlpBin) {
        await rm(tmpMediaPath, { force: true }).catch(() => {});
        await execFileFn(
          ytDlpBin,
          [
            ...SAFE_YTDLP_BASE_ARGS,
            '-f', resolved.formatId || '139/249/bestaudio[protocol=https]',
            '--no-part',
            '--no-playlist',
            '--max-filesize', String(maxBytes),
            '--http-chunk-size', '10M',
            '-o', tmpMediaPath,
            `https://www.youtube.com/watch?v=${videoId}`,
          ],
          { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: downloadTimeoutMs, windowsHide: true },
        );
      } else {
        throw dlErr;
      }
    }
    const desc = decodedDesc || await extractAudioDescriptorsWithFfmpeg(tmpMediaPath, {
      ffmpegBin,
      timeoutMs: decodeTimeoutMs,
    });
    if (desc.frameCount < 8) return { ok: false, cached: false, reason: 'too_short' };
    await writeCachedAudioDescriptors(cacheDir, platform, videoId, desc);
    return { ok: true, cached: false, desc };
  } catch (err) {
    return { ok: false, cached: false, reason: String(err?.message || 'audio_fetch_failed').slice(0, 120) };
  } finally {
    await rm(tmpMediaPath, { force: true }).catch(() => {});
  }
}

// ---------- Acoustic Shingle Seeding & Multi-Cut Alignment ----------

function frameTop2Bot1(data, off) {
  let top1 = 0, v1 = -32769;
  let top2 = 1, v2 = -32769;
  let bot1 = 0, vb = 32769;
  for (let b = 0; b < 8; b += 1) {
    const v = data[off + b];
    if (v > v1) { v2 = v1; top2 = top1; v1 = v; top1 = b; }
    else if (v > v2) { v2 = v; top2 = b; }
    if (v < vb) { vb = v; bot1 = b; }
  }
  return ((top1 << 6) | (top2 << 3) | bot1);
}

function frameTop2(data, off) {
  let top1 = 0, v1 = -32769;
  let top2 = 1, v2 = -32769;
  for (let b = 0; b < 8; b += 1) {
    const v = data[off + b];
    if (v > v1) { v2 = v1; top2 = top1; v1 = v; top1 = b; }
    else if (v > v2) { v2 = v; top2 = b; }
  }
  return (top1 << 3) | top2;
}

function frameTop1(data, off) {
  let top1 = 0, v1 = -32769;
  for (let b = 0; b < 8; b += 1) {
    const v = data[off + b];
    if (v > v1) { v1 = v; top1 = b; }
  }
  return top1;
}

function emitShinglesAt(data, frameCount, h, outKeys) {
  const o0 = h * AUDIO_FRAME_DIM;
  if (data[o0 + 11] < 26) return 0; // variation < 0.0008 (silence)
  let n = 0;
  // Key A: 3-frame (0, +0.25s, +0.50s) top2+bot1 -> 27 bits
  if (h + 4 < frameCount) {
    const o1 = (h + 2) * AUDIO_FRAME_DIM;
    const o2 = (h + 4) * AUDIO_FRAME_DIM;
    if (data[o1 + 11] >= 26 && data[o2 + 11] >= 26) {
      outKeys[n++] = (frameTop2Bot1(data, o0) << 18) | (frameTop2Bot1(data, o1) << 9) | frameTop2Bot1(data, o2);
    }
  }
  // Key B: 4-frame (0, +0.5s, +1.0s, +1.5s) top2 (DRC-tolerant) -> 24 bits + 0x40000000 tag
  if (h + 12 < frameCount) {
    const o1 = (h + 4) * AUDIO_FRAME_DIM;
    const o2 = (h + 8) * AUDIO_FRAME_DIM;
    const o3 = (h + 12) * AUDIO_FRAME_DIM;
    if (data[o1 + 11] >= 26 && data[o2 + 11] >= 26 && data[o3 + 11] >= 26) {
      outKeys[n++] = 0x40000000 | (frameTop2(data, o0) << 18) | (frameTop2(data, o1) << 12) | (frameTop2(data, o2) << 6) | frameTop2(data, o3);
    }
  }
  // Key C: 7-frame (0..+1.5s step 0.25s) top1 sequence -> 21 bits + 0x60000000 tag
  if (h + 12 < frameCount) {
    let ok = true;
    let packed = 0;
    for (let k = 0; k < 7; k += 1) {
      const okOff = (h + k * 2) * AUDIO_FRAME_DIM;
      if (data[okOff + 11] < 26) { ok = false; break; }
      packed = (packed << 3) | frameTop1(data, okOff);
    }
    if (ok) {
      outKeys[n++] = 0x60000000 | packed;
    }
  }
  return n;
}

/** Build a DRC-tolerant acoustic shingle index for one source descriptor. */
export function buildAudioShingleIndex(sourceDesc, { maxPostingsPerHour = 24 } = {}) {
  const { data, frameCount } = sourceDesc;
  const hours = Math.max(0.25, (frameCount * AUDIO_HOP_SEC) / 3600);
  const cap = Math.max(24, Math.ceil(hours * maxPostingsPerHour));
  const postings = new Map();
  const keyBuf = new Int32Array(3);
  for (let h = 0; h < frameCount; h += 1) {
    const cnt = emitShinglesAt(data, frameCount, h, keyBuf);
    for (let i = 0; i < cnt; i += 1) {
      const k = keyBuf[i];
      let arr = postings.get(k);
      if (arr === null) continue; // capped BGM/repeating token
      if (!arr) {
        postings.set(k, [h]);
      } else if (arr.length >= cap) {
        postings.set(k, null);
      } else {
        arr.push(h);
      }
    }
  }
  return { frameCount, postings };
}

function pearsonCurve(qData, qStartHop, sData, sStartHop, count, strideHops, speedRatio, ch) {
  let qSum = 0, sSum = 0;
  for (let k = 0; k < count; k += 1) {
    const qOff = (qStartHop + k * strideHops) * AUDIO_FRAME_DIM + ch;
    const sHop = Math.round(sStartHop + k * strideHops * speedRatio);
    const sOff = sHop * AUDIO_FRAME_DIM + ch;
    qSum += qData[qOff];
    sSum += sData[sOff];
  }
  const qMean = qSum / count;
  const sMean = sSum / count;
  let num = 0, qVar = 0, sVar = 0;
  for (let k = 0; k < count; k += 1) {
    const qOff = (qStartHop + k * strideHops) * AUDIO_FRAME_DIM + ch;
    const sHop = Math.round(sStartHop + k * strideHops * speedRatio);
    const sOff = sHop * AUDIO_FRAME_DIM + ch;
    const dq = qData[qOff] - qMean;
    const ds = sData[sOff] - sMean;
    num += dq * ds;
    qVar += dq * dq;
    sVar += ds * ds;
  }
  const denom = Math.sqrt(qVar * sVar);
  return denom > 1e-6 ? num / denom : 0;
}

/**
 * Score a query window (`qCount` frames spaced by `AUDIO_STRIDE_HOPS` = 0.25s)
 * against a source window starting at `sStartHop`.
 */
function scoreWindowAtHop(qData, qStartHop, sData, sStartHop, sFrameCount, qCount, speedRatio = 1.0) {
  const lastSHop = Math.round(sStartHop + (qCount - 1) * AUDIO_STRIDE_HOPS * speedRatio);
  if (sStartHop < 0 || lastSHop >= sFrameCount) return null;

  let specSum = 0;
  for (let k = 0; k < qCount; k += 1) {
    const qOff = (qStartHop + k * AUDIO_STRIDE_HOPS) * AUDIO_FRAME_DIM;
    const sOff = Math.round(sStartHop + k * AUDIO_STRIDE_HOPS * speedRatio) * AUDIO_FRAME_DIM;
    let dot = 0;
    for (let b = 0; b < 8; b += 1) {
      dot += qData[qOff + b] * sData[sOff + b];
    }
    specSum += dot / (16384 * 16384);
  }
  const meanSpec = specSum / qCount;
  if (meanSpec < 0.45) return { score: meanSpec * 0.75, meanSpec, meanCurve: 0, quarterOk: 0, informativeQuarters: 0 };

  const cRms = pearsonCurve(qData, qStartHop, sData, sStartHop, qCount, AUDIO_STRIDE_HOPS, speedRatio, 8);
  const cZcr = pearsonCurve(qData, qStartHop, sData, sStartHop, qCount, AUDIO_STRIDE_HOPS, speedRatio, 9);
  const cDel = pearsonCurve(qData, qStartHop, sData, sStartHop, qCount, AUDIO_STRIDE_HOPS, speedRatio, 10);
  const meanCurve = (cRms + cZcr + cDel) / 3;
  const score = 0.75 * meanSpec + 0.25 * meanCurve;

  // Sub-block consistency gate across 4 quarters (rejects loud partial hits over changed audio).
  const qLen = Math.max(2, Math.floor(qCount / 4));
  let quarterOk = 0;
  let informativeQuarters = 0;
  for (let q = 0; q < 4; q += 1) {
    const startK = q * qLen;
    const endK = q === 3 ? qCount : Math.min(qCount, startK + qLen);
    const len = endK - startK;
    if (len < 2) continue;
    let qMaxVar = 0, qMinVar = 1, qSpec = 0;
    for (let k = startK; k < endK; k += 1) {
      const qOff = (qStartHop + k * AUDIO_STRIDE_HOPS) * AUDIO_FRAME_DIM;
      const sOff = Math.round(sStartHop + k * AUDIO_STRIDE_HOPS * speedRatio) * AUDIO_FRAME_DIM;
      const qv = qData[qOff + 11] / 32767;
      const sv = sData[sOff + 11] / 32767;
      if (qv > qMaxVar) qMaxVar = qv;
      if (sv > qMaxVar) qMaxVar = sv;
      if (qv < qMinVar) qMinVar = qv;
      if (sv < qMinVar) qMinVar = sv;
      let dot = 0;
      for (let b = 0; b < 8; b += 1) dot += qData[qOff + b] * sData[sOff + b];
      qSpec += dot / (16384 * 16384);
    }
    qSpec /= len;
    const informative = qMaxVar >= 0.0005;
    if (informative) {
      informativeQuarters += 1;
      if (qMinVar >= 0.0003 && qSpec >= 0.65) quarterOk += 1;
    }
  }

  return { score, meanSpec, meanCurve, quarterOk, informativeQuarters };
}

/** Reject looped BGM / repetitive sinusoids using self-similarity at lags +1.0s..+3.5s. */
function computeWindowSelfRepeat(qData, qStartHop, qFrameCount, qCount) {
  const half = Math.max(4, Math.floor(qCount / 2));
  let maxSim = 0;
  for (let lagHops = 8; lagHops <= 28; lagHops += 2) {
    const sHop = qStartHop + lagHops;
    if (sHop + (half - 1) * AUDIO_STRIDE_HOPS >= qFrameCount) break;
    let dotSum = 0;
    for (let k = 0; k < half; k += 1) {
      const aOff = (qStartHop + k * AUDIO_STRIDE_HOPS) * AUDIO_FRAME_DIM;
      const bOff = (sHop + k * AUDIO_STRIDE_HOPS) * AUDIO_FRAME_DIM;
      let dot = 0;
      for (let b = 0; b < 8; b += 1) dot += qData[aOff + b] * qData[bOff + b];
      dotSum += dot / (16384 * 16384);
    }
    const sim = dotSum / half;
    if (sim > maxSim) maxSim = sim;
  }
  return maxSim;
}

/**
 * Align a query (edit or Short) audio descriptor against one source audio descriptor.
 * Returns verified matched intervals, window hits, and summary scores.
 */
export const DEFAULT_SPEED_DRIFT_RATIOS = [0.95, 0.98, 1.02, 1.05, 1.08, 1.10];

export function alignAudioDescriptors(queryDesc, sourceDesc, {
  sourceIndex = null,
  sourceOffsetBaseSec = 0,
  isShort = false,
  microAnchor = false,
  hintOffsetsSec = [],
  topCandidates = 20,
  allowSpeedDrift = true,
  speedRatios = DEFAULT_SPEED_DRIFT_RATIOS,
  minWindowScore = microAnchor ? 0.88 : 0.75,
  minMargin = microAnchor ? 0.14 : 0.07,
  maxSelfRepeat = microAnchor ? 0.80 : 0.86,
  requireAllQuarters = false,
} = {}) {
  const effAllowSpeedDrift = microAnchor ? false : allowSpeedDrift;
  const qCount = microAnchor ? 12 : (isShort && queryDesc.durationSec <= 25 ? 16 : 24); // 3.0s / 4.0s / 6.0s
  const qStepHops = microAnchor ? 4 : (isShort ? 8 : 16); // 0.5s / 1.0s / 2.0s stride
  const qSpanHops = (qCount - 1) * AUDIO_STRIDE_HOPS;
  if (queryDesc.frameCount <= qSpanHops || sourceDesc.frameCount <= qSpanHops) {
    return { windows: [], intervals: [], maxScore: 0, meanScore: 0 };
  }

  const idx = sourceIndex || buildAudioShingleIndex(sourceDesc);
  const { data: qData, frameCount: qFrames } = queryDesc;
  const { data: sData, frameCount: sFrames } = sourceDesc;
  const keyBuf = new Int32Array(3);

  const windowStarts = [];
  for (let qh = 0; qh + qSpanHops < qFrames; qh += qStepHops) {
    windowStarts.push(qh);
  }
  const lastQh = qFrames - qSpanHops - 1;
  if (windowStarts.length && lastQh > windowStarts.at(-1) + 4) {
    windowStarts.push(lastQh);
  }

  const hintBins = (Array.isArray(hintOffsetsSec) ? hintOffsetsSec : [])
    .filter((v) => Number.isFinite(v))
    .map((v) => v - sourceOffsetBaseSec);

  const windows = [];
  for (const qh of windowStarts) {
    const selfRepeat = computeWindowSelfRepeat(qData, qh, qFrames, qCount);
    if (selfRepeat >= maxSelfRepeat) continue;

    // Collect offset-bin votes from shingle matches inside this query window.
    const binVotes = new Map();
    for (let h = qh; h < qh + qSpanHops; h += AUDIO_STRIDE_HOPS) {
      const cnt = emitShinglesAt(qData, qFrames, h, keyBuf);
      for (let i = 0; i < cnt; i += 1) {
        const posts = idx.postings.get(keyBuf[i]);
        if (!posts) continue;
        for (let p = 0; p < posts.length; p += 1) {
          const offsetHops = posts[p] - h;
          if (offsetHops < -qh || offsetHops + qh + qSpanHops >= sFrames) continue;
          const bin = Math.round(offsetHops / 8); // 1.0s bin
          binVotes.set(bin, (binVotes.get(bin) || 0) + 1);
        }
      }
    }

    const candHops = [];
    const rankedBins = [...binVotes.entries()].sort((a, b) => b[1] - a[1]).slice(0, topCandidates);
    for (const [bin] of rankedBins) {
      candHops.push({ center: qh + bin * 8, radius: 12 }); // ±1.5s
    }
    for (const hintOff of hintBins) {
      const center = Math.round((qh * AUDIO_HOP_SEC + hintOff) / AUDIO_HOP_SEC);
      if (center + qSpanHops >= -40 && center < sFrames + 40) {
        candHops.push({ center, radius: 160 }); // ±20s around caption hint
      }
    }
    if (!candHops.length) continue;

    let best = null;
    let bestHop = -1;
    let secondBestScore = 0;

    // Coarse-to-fine scan across candidate centers (step 2 hops first if radius is wide).
    for (const cand of candHops) {
      const step = cand.radius > 24 ? 4 : 1;
      const lo = Math.max(0, cand.center - cand.radius);
      const hi = Math.min(sFrames - qSpanHops - 1, cand.center + cand.radius);
      for (let sh = lo; sh <= hi; sh += step) {
        const res = scoreWindowAtHop(qData, qh, sData, sh, sFrames, qCount, 1.0);
        if (!res) continue;
        if (!best || res.score > best.score) {
          if (best && Math.abs(sh - bestHop) >= 80 && best.score > secondBestScore) {
            secondBestScore = best.score;
          }
          best = res;
          bestHop = sh;
        } else if (Math.abs(sh - bestHop) >= 80 && res.score > secondBestScore) {
          secondBestScore = res.score;
        }
      }
    }
    if (!best) continue;

    // 1-hop refinement around bestHop.
    let bestSpeed = 1.0;
    {
      const lo = Math.max(0, bestHop - 6);
      const hi = Math.min(sFrames - qSpanHops - 1, bestHop + 6);
      for (let sh = lo; sh <= hi; sh += 1) {
        const res = scoreWindowAtHop(qData, qh, sData, sh, sFrames, qCount, 1.0);
        if (res && res.score > best.score) {
          best = res;
          bestHop = sh;
        }
      }
    }

    // Speed-drift check across [0.95..1.10] when 1.0x is borderline (0.64..0.80).
    // Disabled on 3.0s micro-anchors and requires curve correlation >= 0.64 so
    // spectral-only noise cannot overfit across 6 speed hypotheses.
    if (effAllowSpeedDrift && best.score >= 0.64 && best.score < 0.80) {
      const baseScore = best.score;
      const baseHop = bestHop;
      for (const ratio of speedRatios) {
        if (!Number.isFinite(ratio) || ratio <= 0 || Math.abs(ratio - 1) < 0.005) continue;
        const requiredGain = Math.abs(ratio - 1) >= 0.04 ? 0.022 : 0.015;
        const lo = Math.max(0, baseHop - 10);
        const hi = Math.min(sFrames - Math.ceil(qSpanHops * ratio) - 1, baseHop + 10);
        for (let sh = lo; sh <= hi; sh += 1) {
          const res = scoreWindowAtHop(qData, qh, sData, sh, sFrames, qCount, ratio);
          if (res && res.meanCurve >= 0.64 && res.score > baseScore + requiredGain && res.score > best.score) {
            best = res;
            bestHop = sh;
            bestSpeed = ratio;
          }
        }
      }
    }

    const margin = best.score - secondBestScore;
    const minQuarters = requireAllQuarters ? best.informativeQuarters : Math.max(3, Math.ceil(best.informativeQuarters * 0.75));
    const microCurveOk = !microAnchor || best.meanCurve >= 0.78;
    if (
      best.score >= minWindowScore
      && margin >= minMargin
      && microCurveOk
      && best.informativeQuarters >= 3
      && best.quarterOk >= minQuarters
    ) {
      const editStartSec = Number((qh * AUDIO_HOP_SEC).toFixed(2));
      const editEndSec = Number((editStartSec + qSpanHops * AUDIO_HOP_SEC).toFixed(2));
      const sourceStartSec = Number((sourceOffsetBaseSec + bestHop * AUDIO_HOP_SEC).toFixed(2));
      const sourceEndSec = Number((sourceStartSec + qSpanHops * AUDIO_HOP_SEC * bestSpeed).toFixed(2));
      windows.push({
        editStartSec,
        editEndSec,
        sourceStartSec,
        sourceEndSec,
        offsetSec: Number((sourceStartSec - editStartSec).toFixed(2)),
        score: Number(best.score.toFixed(3)),
        meanSpec: Number(best.meanSpec.toFixed(3)),
        meanCurve: Number(best.meanCurve.toFixed(3)),
        margin: Number(margin.toFixed(3)),
        selfRepeat: Number(selfRepeat.toFixed(3)),
        speedRatio: bestSpeed,
      });
    }
  }

  // Chain monotone speed-aware consistent-offset windows into intervals.
  windows.sort((a, b) => a.editStartSec - b.editStartSec || b.score - a.score);
  const intervals = [];
  for (const w of windows) {
    const prev = intervals.at(-1);
    const editGap = prev ? w.editStartSec - prev.editEndSec : Infinity;
    const avgSpeed = prev ? (prev.speedSum / prev.hits) : 1.0;
    const dtEdit = prev ? (w.editStartSec - prev.editStartSec) : 0;
    const driftErr = prev ? Math.abs(w.sourceStartSec - (prev.sourceStartSec + dtEdit * avgSpeed)) : Infinity;
    const speedCompat = prev ? Math.abs((w.speedRatio || 1.0) - avgSpeed) <= 0.06 : true;
    if (prev && editGap <= 15 && driftErr <= 1.85 && speedCompat) {
      prev.editEndSec = Math.max(prev.editEndSec, w.editEndSec);
      prev.sourceEndSec = Math.max(prev.sourceEndSec, w.sourceEndSec);
      prev.hits += 1;
      prev.scoreSum += w.score;
      prev.speedSum += (w.speedRatio || 1.0);
      prev.speedRatio = Number((prev.speedSum / prev.hits).toFixed(3));
      prev.maxScore = Math.max(prev.maxScore, w.score);
      prev.minMargin = Math.min(prev.minMargin, w.margin);
      prev.spanSec = Number((prev.editEndSec - prev.editStartSec).toFixed(2));
      prev.meanScore = Number((prev.scoreSum / prev.hits).toFixed(3));
    } else {
      intervals.push({
        editStartSec: w.editStartSec,
        editEndSec: w.editEndSec,
        sourceStartSec: w.sourceStartSec,
        sourceEndSec: w.sourceEndSec,
        offsetSec: w.offsetSec,
        hits: 1,
        scoreSum: w.score,
        speedSum: w.speedRatio || 1.0,
        speedRatio: Number((w.speedRatio || 1.0).toFixed(3)),
        maxScore: w.score,
        meanScore: w.score,
        minMargin: w.margin,
        spanSec: Number((w.editEndSec - w.editStartSec).toFixed(2)),
      });
    }
  }

  const maxScore = windows.length ? Math.max(...windows.map((w) => w.score)) : 0;
  const meanScore = windows.length ? Number((windows.reduce((s, w) => s + w.score, 0) / windows.length).toFixed(3)) : 0;
  return { windows, intervals, maxScore: Number(maxScore.toFixed(3)), meanScore };
}

function countIndependentWindows(windows, minGapSec) {
  const ordered = [...windows].sort((a, b) => a.editStartSec - b.editStartSec);
  let count = 0;
  let lastStart = -Infinity;
  for (const w of ordered) {
    if (w.editStartSec - lastStart >= minGapSec) {
      count += 1;
      lastStart = w.editStartSec;
    }
  }
  return count;
}

function unionSpanSec(intervals) {
  if (!intervals.length) return 0;
  const sorted = [...intervals].sort((a, b) => a.editStartSec - b.editStartSec);
  const merged = [[sorted[0].editStartSec, sorted[0].editEndSec]];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const last = merged.at(-1);
    if (cur.editStartSec <= last[1]) last[1] = Math.max(last[1], cur.editEndSec);
    else merged.push([cur.editStartSec, cur.editEndSec]);
  }
  return Number(merged.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0).toFixed(2));
}

/**
 * Select the strongest non-overlapping chronologically monotone micro-anchor chain
 * contained within `maxSourceSpanSec` (default 45m).
 * Prevents a single 4s clip from counting as multiple hits at 0.5s stride.
 */
function selectMonotoneMicroChain(windows, {
  minEditGapSec = 4.0,
  minSourceGapSec = 15.0,
  maxSourceSpanSec = 2700,
  minSourceStartSec = 0,
} = {}) {
  const eligible = (windows || [])
    .filter((w) => w.sourceStartSec >= minSourceStartSec && w.score >= 0.88 && w.meanCurve >= 0.78)
    .sort((a, b) => b.score - a.score)
    .slice(0, 220)
    .sort((a, b) => a.editStartSec - b.editStartSec || a.sourceStartSec - b.sourceStartSec);
  if (eligible.length < 3) return [];

  let bestChain = [];
  let bestScoreSum = 0;

  // Evaluate each candidate start as the chain anchor so the 45-minute span bound is exact.
  for (let s = 0; s < eligible.length; s += 1) {
    const startW = eligible[s];
    const spanHi = startW.sourceStartSec + maxSourceSpanSec;
    const sub = [startW];
    for (let i = s + 1; i < eligible.length; i += 1) {
      const w = eligible[i];
      if (w.sourceStartSec > startW.sourceStartSec && w.sourceStartSec <= spanHi && w.editStartSec >= startW.editStartSec + minEditGapSec) {
        sub.push(w);
      }
    }
    if (sub.length < 3) continue;
    const m = sub.length;
    const dpLen = new Int32Array(m);
    const dpSum = new Float64Array(m);
    const prevIdx = new Int32Array(m).fill(-1);
    dpLen[0] = 1;
    dpSum[0] = sub[0].score;
    for (let i = 1; i < m; i += 1) {
      dpLen[i] = 0;
      dpSum[i] = 0;
      for (let j = 0; j < i; j += 1) {
        if (dpLen[j] === 0) continue;
        if (sub[i].editStartSec - sub[j].editStartSec < minEditGapSec) continue;
        if (sub[i].sourceStartSec - sub[j].sourceStartSec < minSourceGapSec) continue;
        const candLen = dpLen[j] + 1;
        const candSum = dpSum[j] + sub[i].score;
        if (candLen > dpLen[i] || (candLen === dpLen[i] && candSum > dpSum[i] + 1e-6)) {
          dpLen[i] = candLen;
          dpSum[i] = candSum;
          prevIdx[i] = j;
        }
      }
    }
    for (let i = 0; i < m; i += 1) {
      if (dpLen[i] > bestChain.length || (dpLen[i] === bestChain.length && dpSum[i] > bestScoreSum + 1e-6)) {
        const chain = [];
        for (let k = i; k >= 0; k = prevIdx[k]) chain.push(sub[k]);
        chain.reverse();
        bestChain = chain;
        bestScoreSum = dpSum[i];
      }
    }
  }
  return bestChain;
}

/**
 * Search one edit/Short against one or more candidate sources and apply strict
 * zero-false-positive verification gates matching the mode:
 * - `hybrid`: caption hint (>=6 distinct grams) confirmed by audio within ±12s
 * - `targeted`: known broadcast date/VOD (e.g. Chzzk-only pre-July edit)
 * - `blind_short`: public-only Short (<=45d) with 1.35x dominance gate
 * - `blind_edit`: blind multi-source edit search with 1.35x dominance gate
 */
export function searchAudioSources(queryDesc, sources, {
  mode = 'blind_edit',
  captionHints = [],
  isShort = false,
  isCompilation = false,
  maxMatches = 4,
  allowMicroAnchor = true,
  forceMicroAnchor = false,
} = {}) {
  const hintMap = new Map();
  for (const h of captionHints || []) {
    if (!h?.sourceId || !Number.isFinite(h.offsetSeconds)) continue;
    if (!hintMap.has(h.sourceId)) hintMap.set(h.sourceId, []);
    hintMap.get(h.sourceId).push(Number(h.offsetSeconds));
  }

  const singleSourceBlind = (sources?.length || 0) === 1 && (mode === 'blind_edit' || mode === 'blind_short');
  const queryDur = Number(queryDesc?.durationSec || 0);
  const shortQuery = Boolean(isShort || mode === 'blind_short');

  const rawResults = [];
  const preGateOpeningSpans = [];
  const microFallbackCandidates = [];
  for (const src of sources || []) {
    if (!src?.sourceId || !src?.desc) continue;
    const hints = hintMap.get(src.sourceId) || [];
    const aligned = alignAudioDescriptors(queryDesc, src.desc, {
      sourceIndex: src.index || null,
      sourceOffsetBaseSec: Number(src.offsetBaseSec || 0),
      isShort: shortQuery,
      hintOffsetsSec: hints,
      minWindowScore: mode === 'blind_short' ? 0.80 : 0.74,
      minMargin: mode === 'blind_short' ? 0.09 : 0.07,
      maxSelfRepeat: mode === 'blind_short' ? 0.84 : 0.86,
      requireAllQuarters: mode === 'hybrid',
    });
    if (!aligned.windows.length) {
      if (allowMicroAnchor && (forceMicroAnchor || shortQuery || queryDur <= 180)) {
        microFallbackCandidates.push(src);
      }
      continue;
    }

    // Track pre-gate opening-10m matches (score >= 0.74) so asymmetric repeated intro BGM
    // (e.g. 0.844 on broadcast A vs 0.815 on broadcast B) is still caught across broadcasts.
    const srcBroadcastKey = src.broadcastKey || src.sourceId;
    for (const iv of aligned.intervals) {
      if (iv.sourceStartSec < 600 && iv.maxScore >= 0.74) {
        preGateOpeningSpans.push({
          broadcastKey: srcBroadcastKey,
          editStartSec: iv.editStartSec,
          editEndSec: iv.editEndSec,
        });
      }
    }

    const hybridMatchedIvs = (mode === 'hybrid' && hints.length > 0)
      ? aligned.intervals.filter((iv) =>
          hints.some((ho) => Math.abs(iv.offsetSec - ho) <= 12)
          && (iv.maxScore >= 0.82 || (iv.hits >= 2 && iv.meanScore >= 0.78)),
        )
      : [];
    const hybridConfirmed = hybridMatchedIvs.length > 0;

    // Multi-hit anchor gate eliminates isolated BGM/coincidence 1-hit matches.
    const multiHitAnchors = aligned.intervals.filter((iv) =>
      iv.hits >= 2 && iv.spanSec >= 7.5 && iv.meanScore >= 0.80 && iv.maxScore >= 0.82,
    );
    const strongSoloAnchor = multiHitAnchors.some((iv) =>
      iv.hits >= 3 && iv.spanSec >= 9.5 && iv.meanScore >= 0.83,
    );

    let pass = false;
    if (hybridConfirmed) {
      pass = true;
    } else if (mode === 'targeted' || mode === 'blind_edit' || mode === 'blind_short') {
      pass = multiHitAnchors.length >= 2 || strongSoloAnchor;
    }

    if (pass) {
      const anchorList = multiHitAnchors.length ? multiHitAnchors : hybridMatchedIvs;
      const prunedIntervals = aligned.intervals.filter((iv) => {
        if (iv.hits >= 2 && iv.meanScore >= 0.78) return true;
        if (hybridConfirmed && hints.some((ho) => Math.abs(iv.offsetSec - ho) <= 12) && iv.maxScore >= 0.79) return true;
        if (iv.hits === 1 && iv.meanScore >= 0.82 && anchorList.length > 0) {
          // Keep high-confidence 1-hit intervals only when chronologically monotone within 30m of a multi-hit anchor.
          return anchorList.some((anc) => {
            if (iv.editEndSec <= anc.editStartSec) {
              const gap = anc.sourceStartSec - iv.sourceStartSec;
              return gap >= 0 && gap <= 1800;
            }
            if (iv.editStartSec >= anc.editEndSec) {
              const gap = iv.sourceStartSec - anc.sourceEndSec;
              return gap >= 0 && gap <= 1800;
            }
            return false;
          });
        }
        return false;
      });
      if (!prunedIntervals.length) continue;

      const prunedSpanSec = unionSpanSec(prunedIntervals);
      const prunedWindowCount = prunedIntervals.reduce((acc, iv) => acc + iv.hits, 0);
      const prunedScoreSum = Number(prunedIntervals.reduce((acc, iv) => acc + iv.scoreSum, 0).toFixed(3));
      const prunedMeanScore = Number((prunedScoreSum / Math.max(1, prunedWindowCount)).toFixed(3));
      const prunedMaxScore = Number(Math.max(...prunedIntervals.map((iv) => iv.maxScore)).toFixed(3));

      rawResults.push({
        sourceId: src.sourceId,
        broadcastKey: srcBroadcastKey,
        broadcastDate: src.broadcastDate || '',
        sourcePlatform: src.sourcePlatform || 'youtube',
        sourceVideoId: src.sourceVideoId || src.sourceId,
        sourceDurationSec: Number(src.desc.durationSec || 0),
        mode: hybridConfirmed ? 'hybrid' : mode,
        microAnchor: false,
        indepWindows: multiHitAnchors.length || prunedIntervals.length,
        windowCount: prunedWindowCount,
        spanSec: prunedSpanSec,
        meanScore: prunedMeanScore,
        maxScore: prunedMaxScore,
        scoreSum: prunedScoreSum,
        offsetSec: prunedIntervals[0]?.offsetSec ?? 0,
        intervals: prunedIntervals.map((iv) => ({
          editStartSec: iv.editStartSec,
          editEndSec: iv.editEndSec,
          sourceStartSec: iv.sourceStartSec,
          sourceEndSec: iv.sourceEndSec,
          hits: iv.hits,
          spanSec: iv.spanSec,
          meanScore: iv.meanScore,
          speedRatio: iv.speedRatio ?? 1.0,
          supported: true,
        })),
      });
    } else if (allowMicroAnchor && (forceMicroAnchor || shortQuery || queryDur <= 180)) {
      microFallbackCandidates.push(src);
    }
  }

  // Micro-anchor 3.0s fallback for jump-cut Shorts/short clips (<=180s) when standard 4s/6s anchors found no match.
  // Never runs on long-form edits (>180s) without forceMicroAnchor.
  // Requires >= 3 non-overlapping monotone hits separated by >= 4s edit / >= 15s source within 45m
  // (>= 4 if single-source blind), meanScore >= 0.90, maxScore >= 0.92, meanCurve >= 0.78, no speed drift,
  // and keeps opening-10m BGM protection.
  if (!rawResults.length && allowMicroAnchor && microFallbackCandidates.length > 0 && (mode === 'blind_short' || mode === 'blind_edit' || mode === 'targeted')) {
    const minMicroHits = singleSourceBlind ? 4 : 3;
    for (const src of microFallbackCandidates) {
      const srcBroadcastKey = src.broadcastKey || src.sourceId;
      const srcDur = Number(src.desc.durationSec || 0);
      const hints = hintMap.get(src.sourceId) || [];
      const microAligned = alignAudioDescriptors(queryDesc, src.desc, {
        sourceIndex: src.index || null,
        sourceOffsetBaseSec: Number(src.offsetBaseSec || 0),
        isShort: shortQuery,
        microAnchor: true,
        allowSpeedDrift: false,
        hintOffsetsSec: hints,
        minWindowScore: 0.88,
        minMargin: 0.14,
        maxSelfRepeat: 0.80,
        requireAllQuarters: false,
      });
      if (!microAligned.windows.length) continue;

      for (const w of microAligned.windows) {
        if (w.sourceStartSec < 600 && w.score >= 0.74) {
          preGateOpeningSpans.push({
            broadcastKey: srcBroadcastKey,
            editStartSec: w.editStartSec,
            editEndSec: w.editEndSec,
          });
        }
      }

      const chain = selectMonotoneMicroChain(microAligned.windows, {
        minEditGapSec: 4.0,
        minSourceGapSec: 15.0,
        maxSourceSpanSec: 2700,
        minSourceStartSec: srcDur >= 3600 ? 300 : 0,
      });
      if (chain.length < minMicroHits) continue;
      const chainScoreSum = Number(chain.reduce((s, w) => s + w.score, 0).toFixed(3));
      const chainMeanScore = Number((chainScoreSum / chain.length).toFixed(3));
      const chainMaxScore = Number(Math.max(...chain.map((w) => w.score)).toFixed(3));
      if (chainMeanScore < 0.90 || chainMaxScore < 0.92) continue;

      const intervals = chain.map((w) => ({
        editStartSec: w.editStartSec,
        editEndSec: w.editEndSec,
        sourceStartSec: w.sourceStartSec,
        sourceEndSec: w.sourceEndSec,
        hits: 1,
        spanSec: Number((w.editEndSec - w.editStartSec).toFixed(2)),
        meanScore: w.score,
        speedRatio: w.speedRatio ?? 1.0,
        supported: true,
        microAnchor: true,
      }));
      rawResults.push({
        sourceId: src.sourceId,
        broadcastKey: srcBroadcastKey,
        broadcastDate: src.broadcastDate || '',
        sourcePlatform: src.sourcePlatform || 'youtube',
        sourceVideoId: src.sourceVideoId || src.sourceId,
        sourceDurationSec: srcDur,
        mode: `${mode}_micro`,
        microAnchor: true,
        indepWindows: chain.length,
        windowCount: chain.length,
        spanSec: unionSpanSec(intervals),
        meanScore: chainMeanScore,
        maxScore: chainMaxScore,
        scoreSum: chainScoreSum,
        offsetSec: chain[0]?.offsetSec ?? 0,
        intervals,
      });
    }
  }

  // Waiting-room / intro BGM guard:
  // 1) Reject <=5m clips matching exclusively inside the opening 5m of a >=1h stream.
  // 2) Reject matches confined to the opening 10m that overlap a pre-gate opening-10m hit on another broadcast.
  const openingBgmFiltered = rawResults.filter((res) => {
    if (queryDur > 0 && queryDur <= 300 && res.sourceDurationSec >= 3600 && res.intervals.every((iv) => iv.sourceStartSec < 300)) {
      return false;
    }
    if (res.intervals.every((iv) => iv.sourceStartSec < 600)) {
      const overlapsOtherOpening = preGateOpeningSpans.some((o) =>
        o.broadcastKey !== res.broadcastKey
        && res.intervals.some((riv) => Math.min(o.editEndSec, riv.editEndSec) > Math.max(o.editStartSec, riv.editStartSec)),
      );
      if (overlapsOtherOpening) return false;
    }
    return true;
  });

  openingBgmFiltered.sort((a, b) =>
    b.scoreSum - a.scoreSum
    || b.indepWindows - a.indepWindows
    || b.spanSec - a.spanSec
    || b.meanScore - a.meanScore,
  );

  // Deduplicate by broadcastKey (keeping the strongest source per broadcast) so a broadcast with
  // both a YouTube replay and a Chzzk VOD never competes against itself or produces duplicate rows.
  const dedupedByBroadcast = [];
  const seenBroadcastKeys = new Set();
  for (const res of openingBgmFiltered) {
    const bk = String(res.broadcastKey || res.sourceId || '');
    if (bk && seenBroadcastKeys.has(bk)) continue;
    if (bk) seenBroadcastKeys.add(bk);
    dedupedByBroadcast.push(res);
  }

  // Dominance gate across distinct broadcasts for blind modes and non-compilation targeted pinpoint.
  const requireSingleDominant = mode === 'blind_edit'
    || mode === 'blind_short'
    || (mode === 'targeted' && !isCompilation);
  if (requireSingleDominant && dedupedByBroadcast.length > 1) {
    const top1 = dedupedByBroadcast[0];
    const rival = dedupedByBroadcast[1];
    const dominatesBySum = top1.scoreSum >= rival.scoreSum * 1.35;
    const dominatesByMicro = top1.microAnchor
      ? (dominatesBySum && (top1.meanScore >= rival.meanScore + 0.03 || top1.windowCount > rival.windowCount))
      : false;
    const dominatesByMean = !top1.microAnchor && top1.meanScore - rival.meanScore >= 0.08 && top1.indepWindows >= rival.indepWindows;
    if (top1.microAnchor) {
      return dominatesByMicro ? [top1] : [];
    }
    if (isShort || mode === 'blind_short') {
      return dominatesBySum ? [top1] : [];
    }
    if (!dominatesBySum && !dominatesByMean) {
      return [];
    }
    if (mode === 'targeted') {
      return [top1];
    }
  }

  if (mode === 'blind_short' || (mode === 'targeted' && !isCompilation)) {
    return dedupedByBroadcast.slice(0, 1);
  }
  return dedupedByBroadcast.slice(0, maxMatches);
}
