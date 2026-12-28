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
import { once } from 'node:events';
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

const ALLOWED_CHZZK_MEDIA_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:navercdn\.com|pstatic\.net|naver\.com)$/i;

/** Strict HTTPS allowlist for official Naver/Chzzk media playlists & segments. */
export function isAllowedChzzkMediaUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    return ALLOWED_CHZZK_MEDIA_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

function hasEncryptedHlsKey(playlistText) {
  for (const m of String(playlistText || '').matchAll(/^#EXT-X-KEY:([^\r\n]+)/gim)) {
    const attrs = m[1] || '';
    const method = attrs.match(/\bMETHOD=([^,\s]+)/i)?.[1]?.replace(/["']/g, '').toUpperCase() || '';
    if (method && method !== 'NONE') return true;
  }
  return false;
}

function parseHlsMediaPlaylist(playlistText, baseUrl) {
  if (hasEncryptedHlsKey(playlistText)) {
    return { ok: false, reason: 'encrypted_content_protection', metaRejected: true };
  }
  let initUrl = '';
  const mapMatch = String(playlistText || '').match(/^#EXT-X-MAP:[^\r\n]*URI="([^"]+)"/im);
  if (mapMatch?.[1]) {
    try {
      initUrl = new URL(mapMatch[1].trim(), baseUrl).href;
    } catch {
      return { ok: false, reason: 'disallowed_cdn_host', metaRejected: true };
    }
    if (!isAllowedChzzkMediaUrl(initUrl)) {
      return { ok: false, reason: 'disallowed_cdn_host', metaRejected: true };
    }
  }
  const lines = String(playlistText || '').split(/\r?\n/);
  const segments = [];
  let pendingDur = null;
  let cursorSec = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const dur = Number(line.slice('#EXTINF:'.length).split(',')[0]);
      pendingDur = Number.isFinite(dur) && dur > 0 ? dur : 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pendingDur == null) continue;
    let segUrl = '';
    try {
      segUrl = new URL(line, baseUrl).href;
    } catch {
      return { ok: false, reason: 'disallowed_cdn_host', metaRejected: true };
    }
    if (!isAllowedChzzkMediaUrl(segUrl)) {
      return { ok: false, reason: 'disallowed_cdn_host', metaRejected: true };
    }
    segments.push({ url: segUrl, durationSec: pendingDur, startSec: cursorSec });
    cursorSec += pendingDur;
    pendingDur = null;
  }
  if (!segments.length) {
    return { ok: false, reason: 'empty_hls_playlist', metaRejected: true };
  }
  return { ok: true, initUrl, segments, durationSec: cursorSec };
}

/**
 * Resolve lowest-bandwidth (144p) unencrypted HLS media playlist from Chzzk `liveRewindPlaybackJson`.
 * Rejects disallowed CDN hosts and any `#EXT-X-KEY` with METHOD != NONE.
 */
export async function resolveChzzkHls144pPlaylist(liveRewindPlaybackJson, {
  fetchFn = globalThis.fetch,
  timeoutMs = 15_000,
} = {}) {
  let pb = liveRewindPlaybackJson;
  if (typeof pb === 'string') {
    try {
      pb = JSON.parse(pb);
    } catch {
      return { ok: false, reason: 'invalid_hls_metadata', metaRejected: true };
    }
  }
  const mediaList = Array.isArray(pb?.media) ? pb.media : [];
  const hlsEntries = mediaList.filter((m) => {
    const tag = String(m?.protocol || m?.mediaId || '').toUpperCase();
    return tag === 'HLS' && m?.path;
  });
  if (!hlsEntries.length) {
    return { ok: false, reason: 'no_hls_stream', metaRejected: true };
  }
  let masterUrl = '';
  for (const entry of hlsEntries) {
    if (isAllowedChzzkMediaUrl(entry.path)) {
      masterUrl = String(entry.path);
      break;
    }
  }
  if (!masterUrl) {
    return { ok: false, reason: 'disallowed_cdn_host', metaRejected: true };
  }

  let masterResp;
  try {
    masterResp = await fetchFn(masterUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/vnd.apple.mpegurl,*/*' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: 'chzzk_hls_master_fetch_failed', metaRejected: true };
  }
  if (!masterResp.ok) {
    return { ok: false, reason: `chzzk_hls_http_${masterResp.status}`, metaRejected: true };
  }
  const masterText = await masterResp.text();
  if (hasEncryptedHlsKey(masterText)) {
    return { ok: false, reason: 'encrypted_content_protection', metaRejected: true };
  }

  const lines = masterText.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = line.slice('#EXT-X-STREAM-INF:'.length);
    const bandwidth = Number(attrs.match(/\bBANDWIDTH=(\d+)/i)?.[1] || 0);
    const resolution = attrs.match(/\bRESOLUTION=(\d+x\d+)/i)?.[1] || '';
    let nextUri = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (candidate.startsWith('#')) break;
      nextUri = candidate;
      i = j;
      break;
    }
    if (!nextUri) continue;
    let variantUrl = '';
    try {
      variantUrl = new URL(nextUri, masterUrl).href;
    } catch {
      continue;
    }
    if (!isAllowedChzzkMediaUrl(variantUrl)) continue;
    const is144p = /\b\d+x144\b/i.test(resolution) || /\/144p\//i.test(variantUrl);
    variants.push({ url: variantUrl, bandwidth: Number.isFinite(bandwidth) && bandwidth > 0 ? bandwidth : Number.MAX_SAFE_INTEGER, resolution, is144p });
  }

  if (!variants.length) {
    if (/^#EXTINF:/im.test(masterText)) {
      const parsedDirect = parseHlsMediaPlaylist(masterText, masterUrl);
      if (!parsedDirect.ok) return parsedDirect;
      return {
        ok: true,
        transport: 'hls',
        representationId: 'hls_144p',
        playlistUrl: masterUrl,
        url: masterUrl,
        bandwidth: 0,
        durationSec: parsedDirect.durationSec,
        initUrl: parsedDirect.initUrl,
        segments: parsedDirect.segments,
      };
    }
    const hadStreamInf = /^#EXT-X-STREAM-INF:/im.test(masterText);
    return {
      ok: false,
      reason: hadStreamInf ? 'disallowed_cdn_host' : 'no_hls_variant',
      metaRejected: true,
    };
  }

  const p144 = variants.filter((v) => v.is144p).sort((a, b) => a.bandwidth - b.bandwidth);
  const chosen = p144[0] || variants.slice().sort((a, b) => a.bandwidth - b.bandwidth)[0];

  let mediaResp;
  try {
    mediaResp = await fetchFn(chosen.url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/vnd.apple.mpegurl,*/*' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: 'chzzk_hls_media_fetch_failed', metaRejected: true };
  }
  if (!mediaResp.ok) {
    return { ok: false, reason: `chzzk_hls_media_http_${mediaResp.status}`, metaRejected: true };
  }
  const mediaText = await mediaResp.text();
  const parsed = parseHlsMediaPlaylist(mediaText, chosen.url);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    transport: 'hls',
    representationId: 'hls_144p',
    playlistUrl: chosen.url,
    url: chosen.url,
    bandwidth: chosen.bandwidth === Number.MAX_SAFE_INTEGER ? 0 : chosen.bandwidth,
    durationSec: parsed.durationSec,
    initUrl: parsed.initUrl,
    segments: parsed.segments,
  };
}

/**
 * Resolve anonymous public Chzzk 144p playback (DASH single-MP4 or non-partner HLS CMAF/fMP4).
 * Never persists signed URLs. Rejects adult VODs, invalid durations, and encrypted streams.
 */
export async function resolveChzzkPublicAudio(vodNo, { fetchFn = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  const cleanId = String(vodNo || '').trim();
  if (!/^[1-9]\d{0,15}$/.test(cleanId)) return { ok: false, reason: 'invalid_vod_id', metaRejected: true };
  const metaResp = await fetchFn(`https://api.chzzk.naver.com/service/v2/videos/${cleanId}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!metaResp.ok) return { ok: false, reason: `chzzk_meta_http_${metaResp.status}`, metaRejected: true };
  const metaJson = await metaResp.json();
  const c = metaJson?.content || {};
  if (c.adult === true) return { ok: false, reason: 'adult_vod_anonymous_audio_unavailable', metaRejected: true };
  const durationSec = Number(c.duration || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_AUDIO_DURATION_SEC) {
    return { ok: false, reason: 'invalid_duration', metaRejected: true };
  }

  let dashFailure = null;
  if (c.videoId && c.inKey) {
    const mpdUrl = `https://apis.naver.com/neonplayer/vodplay/v2/playback/${encodeURIComponent(c.videoId)}?key=${encodeURIComponent(c.inKey)}`;
    const mpdResp = await fetchFn(mpdUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/dash+xml' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (mpdResp.ok) {
      const xml = await mpdResp.text();
      if (/<ContentProtection\b/i.test(xml)) {
        return { ok: false, reason: 'encrypted_content_protection', metaRejected: true };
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
      if (reps.length) {
        return { ok: true, transport: 'dash', url: reps[0].url, durationSec, bandwidth: reps[0].bw };
      }
      dashFailure = { ok: false, reason: 'no_mp4_representation', metaRejected: true };
    } else {
      dashFailure = { ok: false, reason: `chzzk_mpd_http_${mpdResp.status}`, metaRejected: true };
    }
  }

  if (c.liveRewindPlaybackJson) {
    const hlsRes = await resolveChzzkHls144pPlaylist(c.liveRewindPlaybackJson, { fetchFn, timeoutMs });
    if (hlsRes.ok) {
      return {
        ...hlsRes,
        durationSec: durationSec || hlsRes.durationSec,
      };
    }
    return hlsRes;
  }

  return dashFailure || { ok: false, reason: 'no_dash_key', metaRejected: true };
}

/**
 * Stream unencrypted HLS CMAF/fMP4 segments concurrently in RAM directly to `ffmpeg -i pipe:0`.
 * Uses a bounded sliding window (<= 32 buffered segments) and 0 bytes of temporary video disk.
 */
export async function streamHlsSegmentsToFfmpeg({
  initUrl = '',
  segments = [],
  startSec = 0,
  durationSec = Infinity,
  ffmpegBin = 'ffmpeg',
  outputArgs = [],
  captureStdout = true,
  onStdoutChunk = null,
  maxStdoutBytes = 500 * 1024 * 1024,
  timeoutMs = 300_000,
  segmentTimeoutMs = 20_000,
  concurrency = 32,
  fetchFn = globalThis.fetch,
} = {}) {
  if (!Array.isArray(segments) || !segments.length) {
    return { ok: false, reason: 'empty_hls_playlist' };
  }
  const safeStart = Math.max(0, Number(startSec || 0));
  const hasFiniteDur = Number.isFinite(durationSec) && durationSec > 0;
  const winStart = Math.max(0, safeStart - 2);
  const winEnd = hasFiniteDur ? safeStart + durationSec + 2 : Infinity;
  const selected = [];
  for (const seg of segments) {
    const sStart = Number(seg.startSec || 0);
    const sEnd = sStart + Number(seg.durationSec || 0);
    if (sEnd >= winStart && sStart <= winEnd) {
      selected.push(seg);
    }
  }
  if (!selected.length) {
    return { ok: false, reason: 'hls_window_empty' };
  }
  if (initUrl && !isAllowedChzzkMediaUrl(initUrl)) {
    return { ok: false, reason: 'disallowed_cdn_host', metaRejected: true };
  }
  for (const seg of selected) {
    if (!isAllowedChzzkMediaUrl(seg.url)) {
      return { ok: false, reason: 'disallowed_cdn_host', metaRejected: true };
    }
  }

  const trimOffsetSec = safeStart > Number(selected[0].startSec || 0)
    ? Number((safeStart - Number(selected[0].startSec || 0)).toFixed(3))
    : 0;
  const ffArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    'pipe:0',
    ...(trimOffsetSec > 0 ? ['-ss', String(trimOffsetSec)] : []),
    ...(hasFiniteDur ? ['-t', String(Number(durationSec).toFixed(3))] : []),
    ...outputArgs,
  ];

  const abortCtrl = new AbortController();
  const child = spawn(ffmpegBin, ffArgs, {
    stdio: ['pipe', (captureStdout || onStdoutChunk) ? 'pipe' : 'ignore', 'pipe'],
    windowsHide: true,
  });

  let settled = false;
  let ffmpegErr = null;
  let stderrTail = '';
  const stdoutChunks = [];
  let stdoutBytes = 0;

  const timer = setTimeout(() => {
    if (settled) return;
    ffmpegErr = new Error('FFMPEG_TIMEOUT');
    abortCtrl.abort();
    try { child.kill(); } catch { /* noop */ }
  }, timeoutMs);

  const closePromise = new Promise((resolveClose) => {
    child.on('error', (err) => {
      if (!ffmpegErr) ffmpegErr = err;
      abortCtrl.abort();
      resolveClose(-1);
    });
    child.on('close', (code) => {
      resolveClose(code);
    });
  });

  child.stdin.on('error', () => {
    // Expected EPIPE if ffmpeg terminates early on -t limit or decode error.
    abortCtrl.abort();
  });

  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      if (onStdoutChunk) {
        try {
          onStdoutChunk(chunk);
        } catch (err) {
          if (!ffmpegErr) ffmpegErr = err;
          abortCtrl.abort();
          try { child.kill(); } catch { /* noop */ }
        }
        return;
      }
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxStdoutBytes) {
        if (!ffmpegErr) ffmpegErr = new Error('FFMPEG_STDOUT_LIMIT_EXCEEDED');
        abortCtrl.abort();
        try { child.kill(); } catch { /* noop */ }
        return;
      }
      stdoutChunks.push(chunk);
    });
  }
  child.stderr.on('data', (chunk) => {
    if (stderrTail.length < 1024) stderrTail += chunk.toString('utf8');
  });

  const fetchBuf = async (url) => {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (abortCtrl.signal.aborted) throw new Error('HLS_ABORTED');
      const sig = AbortSignal.any([abortCtrl.signal, AbortSignal.timeout(segmentTimeoutMs)]);
      try {
        const resp = await fetchFn(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: sig,
        });
        if (!resp.ok) throw new Error(`HLS_SEG_HTTP_${resp.status}`);
        return Buffer.from(await resp.arrayBuffer());
      } catch (err) {
        lastErr = err;
        if (abortCtrl.signal.aborted) break;
      }
    }
    throw lastErr || new Error('HLS_SEG_FETCH_FAILED');
  };

  let pumpErr = null;
  try {
    if (initUrl) {
      const initBuf = await fetchBuf(initUrl);
      if (!child.stdin.destroyed && child.stdin.writable) {
        if (!child.stdin.write(initBuf)) {
          await once(child.stdin, 'drain', { signal: abortCtrl.signal }).catch(() => {});
        }
      }
    }

    const windowSize = Math.min(64, Math.max(4, concurrency * 2));
    const ready = new Map();
    let nextFetchIdx = 0;
    let nextWriteIdx = 0;
    const waiters = [];
    const wake = () => {
      if (!waiters.length) return;
      const pending = waiters.splice(0, waiters.length);
      for (const fn of pending) fn();
    };
    const waitSignal = () => new Promise((resolve) => {
      if (pumpErr || abortCtrl.signal.aborted) {
        resolve();
        return;
      }
      waiters.push(resolve);
    });
    abortCtrl.signal.addEventListener('abort', () => wake(), { once: true });

    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), selected.length) }, async () => {
      while (!pumpErr && !abortCtrl.signal.aborted) {
        while (!pumpErr && !abortCtrl.signal.aborted && nextFetchIdx - nextWriteIdx >= windowSize && nextFetchIdx < selected.length) {
          await waitSignal();
        }
        if (pumpErr || abortCtrl.signal.aborted || nextFetchIdx >= selected.length) break;
        const myIdx = nextFetchIdx;
        nextFetchIdx += 1;
        try {
          const buf = await fetchBuf(selected[myIdx].url);
          if (!abortCtrl.signal.aborted) {
            ready.set(myIdx, buf);
          }
          wake();
        } catch (err) {
          if (!abortCtrl.signal.aborted && !pumpErr) {
            pumpErr = err;
            abortCtrl.abort();
          }
          wake();
          break;
        }
      }
    });

    const writer = (async () => {
      while (!pumpErr && !abortCtrl.signal.aborted && nextWriteIdx < selected.length) {
        if (!ready.has(nextWriteIdx)) {
          await waitSignal();
          continue;
        }
        const buf = ready.get(nextWriteIdx);
        ready.delete(nextWriteIdx);
        nextWriteIdx += 1;
        wake();
        if (child.stdin.destroyed || !child.stdin.writable) break;
        try {
          if (!child.stdin.write(buf)) {
            await once(child.stdin, 'drain', { signal: abortCtrl.signal }).catch(() => {});
          }
        } catch {
          break;
        }
      }
      try {
        if (!child.stdin.destroyed && child.stdin.writable) child.stdin.end();
      } catch { /* noop */ }
      wake();
    })();

    await Promise.all([writer, ...workers]);
  } catch (err) {
    if (!abortCtrl.signal.aborted && !pumpErr) pumpErr = err;
    try { if (!child.stdin.destroyed) child.stdin.end(); } catch { /* noop */ }
  }

  const exitCode = await closePromise;
  settled = true;
  clearTimeout(timer);

  if (ffmpegErr) {
    return { ok: false, reason: String(ffmpegErr.message || 'ffmpeg_error').slice(0, 160) };
  }
  if (pumpErr) {
    return { ok: false, reason: String(pumpErr.message || 'hls_pump_error').slice(0, 160) };
  }
  if (exitCode !== 0) {
    return { ok: false, reason: `FFMPEG_EXIT_${exitCode}:${stderrTail.slice(0, 160)}` };
  }
  return captureStdout && !onStdoutChunk
    ? { ok: true, stdout: Buffer.concat(stdoutChunks) }
    : { ok: true };
}

/**
 * Resolve anonymous public YouTube HTTPS audio-only stream URL via yt-dlp.
 * Rejects live/upcoming, non-public, and age-restricted videos.
 */
export async function resolveYoutubePublicAudio(videoId, { ytDlpBin = '', execFileFn = execFileAsync, timeoutMs = 25_000 } = {}) {
  const cleanId = String(videoId || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(cleanId)) return { ok: false, reason: 'invalid_video_id', metaRejected: true };
  if (!ytDlpBin) return { ok: false, reason: 'yt_dlp_unavailable', metaRejected: true };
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
    return { ok: false, reason: 'yt_dlp_meta_failed', metaRejected: true };
  }
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: 'yt_dlp_meta_invalid_json', metaRejected: true };
  }
  if (payload?.id !== cleanId) return { ok: false, reason: 'identity_mismatch', metaRejected: true };
  if (payload?.availability !== 'public' || payload?.is_live || ['is_live', 'is_upcoming', 'post_live'].includes(payload?.live_status)) {
    return { ok: false, reason: 'not_public_vod', metaRejected: true };
  }
  if (Number(payload?.age_limit || 0) > 0) return { ok: false, reason: 'adult_vod_anonymous_audio_unavailable', metaRejected: true };
  const durationSec = Number(payload?.duration || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_AUDIO_DURATION_SEC) {
    return { ok: false, reason: 'invalid_duration', metaRejected: true };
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
  resolvedInfo = null,
  ffmpegBin = 'ffmpeg',
  fetchFn = globalThis.fetch,
  timeoutMs = 25_000,
} = {}) {
  let info = resolvedInfo;
  if (!info && !resolvedUrl) {
    info = await resolveChzzkPublicAudio(vodNo, { fetchFn });
    if (!info.ok) return { ok: false, reason: info.reason, metaRejected: Boolean(info.metaRejected) };
  }
  const safeStart = Math.max(0, Number(startSec || 0));
  const safeDur = Math.max(4, Math.min(300, Number(durationSec || 90)));
  if (info?.transport === 'hls') {
    const builder = new StreamingPcmDescriptorBuilder();
    const res = await streamHlsSegmentsToFfmpeg({
      initUrl: info.initUrl,
      segments: info.segments,
      startSec: safeStart,
      durationSec: safeDur,
      ffmpegBin,
      captureStdout: false,
      onStdoutChunk: (chunk) => builder.pushChunk(chunk),
      outputArgs: ['-vn', '-ac', '1', '-ar', String(AUDIO_SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
      timeoutMs,
      fetchFn,
    });
    if (!res.ok) return { ok: false, reason: res.reason };
    return { ok: true, startSec: safeStart, desc: builder.finalize() };
  }
  const url = resolvedUrl || info?.url || '';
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
 * Load cached Int16 descriptors or fetch via parallel HTTP Range / concurrent HLS pipe -> stream-decode -> cache.
 * Always deletes any temporary downloaded media file in `finally`.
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
  if (!resolved.ok) {
    return { ok: false, cached: false, reason: resolved.reason, metaRejected: Boolean(resolved.metaRejected) };
  }

  await mkdir(cacheDir, { recursive: true });
  if (platform === 'chzzk' && resolved.transport === 'hls') {
    const hlsTimeoutMs = Math.min(
      900_000,
      Math.max(decodeTimeoutMs, downloadTimeoutMs, Math.ceil(Number(resolved.durationSec || 0) * 14)),
    );
    const builder = new StreamingPcmDescriptorBuilder();
    const res = await streamHlsSegmentsToFfmpeg({
      initUrl: resolved.initUrl,
      segments: resolved.segments,
      ffmpegBin,
      captureStdout: false,
      onStdoutChunk: (chunk) => builder.pushChunk(chunk),
      outputArgs: ['-vn', '-ac', '1', '-ar', String(AUDIO_SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
      timeoutMs: hlsTimeoutMs,
      fetchFn,
    });
    if (!res.ok) return { ok: false, cached: false, reason: res.reason };
    const desc = builder.finalize();
    if (desc.frameCount < 8) return { ok: false, cached: false, reason: 'too_short' };
    await writeCachedAudioDescriptors(cacheDir, platform, videoId, desc);
    return { ok: true, cached: false, desc };
  }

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
  if (mode === 'targeted' && isCompilation) {
    return dedupedByBroadcast.slice(0, maxMatches);
  }
  if (dedupedByBroadcast.length <= 1) {
    return dedupedByBroadcast;
  }

  // Physical disjointness invariant: the same edit timestamp cannot originate from two
  // different broadcasts. Suppress secondary matches whose hits overlap top1 (shared BGM bleed)
  // or contribute <5% of a non-compilation single-stream edit.
  const mergeRanges = (ranges) => {
    if (!ranges.length) return [];
    const sorted = ranges
      .map(([s, e]) => [Number(s), Number(e)])
      .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (!sorted.length) return [];
    const out = [sorted[0].slice()];
    for (let i = 1; i < sorted.length; i += 1) {
      const [s, e] = sorted[i];
      const last = out.at(-1);
      if (s <= last[1]) last[1] = Math.max(last[1], e);
      else out.push([s, e]);
    }
    return out;
  };
  const overlapWithMerged = (s, e, merged) => {
    let ov = 0;
    for (const [ms, me] of merged) {
      if (ms >= e) break;
      if (me <= s) continue;
      ov += Math.min(e, me) - Math.max(s, ms);
    }
    return ov;
  };

  const top1 = dedupedByBroadcast[0];
  const accepted = [top1];
  const claimed = top1.intervals.map((iv) => [iv.editStartSec, iv.editEndSec]);

  for (const cand of dedupedByBroadcast.slice(1)) {
    if (accepted.length >= maxMatches) break;
    const mergedClaimed = mergeRanges(claimed);
    const novelIntervals = cand.intervals.filter(
      (iv) => overlapWithMerged(iv.editStartSec, iv.editEndSec, mergedClaimed) < 0.5 * Math.max(0.1, iv.editEndSec - iv.editStartSec),
    );
    if (!novelIntervals.length) continue;

    const novelSpanSec = unionSpanSec(novelIntervals);
    const novelWindowCount = novelIntervals.reduce((acc, iv) => acc + (iv.hits || 1), 0);
    const novelScoreSum = Number(novelIntervals.reduce((acc, iv) => acc + (iv.hits || 1) * iv.meanScore, 0).toFixed(3));
    const novelMeanScore = Number((novelScoreSum / Math.max(1, novelWindowCount)).toFixed(3));

    const candHints = hintMap.get(cand.sourceId) || [];
    const hasHybridHint = cand.mode === 'hybrid'
      && candHints.length > 0
      && novelIntervals.some((iv) => candHints.some((ho) => Math.abs((iv.sourceStartSec - iv.editStartSec) - ho) <= 12) && iv.meanScore >= 0.78);
    const novelAnchors = novelIntervals.filter((iv) => (iv.hits || 1) >= 2 && iv.spanSec >= 7.5 && iv.meanScore >= 0.80);
    const strongAnchor = novelAnchors.length >= 2 || novelAnchors.some((iv) => (iv.hits || 1) >= 3 && iv.spanSec >= 9.5 && iv.meanScore >= 0.83);
    if (!hasHybridHint && !strongAnchor) continue;

    if (!isCompilation) {
      const minNovelSpan = Math.max(18, Math.min(90, top1.spanSec * 0.05));
      if (novelSpanSec < minNovelSpan || novelScoreSum < top1.scoreSum * 0.05) continue;
    }

    accepted.push({
      ...cand,
      intervals: novelIntervals,
      spanSec: novelSpanSec,
      windowCount: novelWindowCount,
      scoreSum: novelScoreSum,
      meanScore: novelMeanScore,
      indepWindows: novelAnchors.length || novelIntervals.length,
    });
    for (const iv of novelIntervals) {
      claimed.push([iv.editStartSec, iv.editEndSec]);
    }
  }
  return accepted;
}
