import { execFile as nodeExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { loadSharedEngine } from './deps.mjs';
import { rewriteViewerHtmlForPack, writeChannelPackFiles } from './init.mjs';
import { resolveWorkspacePaths } from './store.mjs';

const execFileAsync = promisify(nodeExecFile);
const TRUSTED_AVATAR_HOST_RE = /^(?:(?:[a-z0-9-]+\.)*pstatic\.net|(?:[a-z0-9-]+\.)*ytimg\.com|yt3\.ggpht\.com|yt3\.googleusercontent\.com)$/i;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngSamplesRgba(buf) {
  if (!buf || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idatParts = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) return null;
    const chunk = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR' && len >= 13) {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === 'PLTE') {
      plte = chunk;
    } else if (type === 'tRNS') {
      trns = chunk;
    } else if (type === 'IDAT') {
      idatParts.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }
  if (!width || !height || width > 4096 || height > 4096 || interlace !== 0 || bitDepth !== 8) return null;
  if (colorType !== 2 && colorType !== 6 && colorType !== 3) return null;
  if (colorType === 3 && !plte) return null;
  if (!idatParts.length) return null;
  const raw = inflateSync(Buffer.concat(idatParts));
  const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 1);
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const totalPixels = width * height;
  const step = Math.max(1, Math.floor(Math.sqrt(totalPixels / 2048)));
  const samples = [];
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos++];
    for (let i = 0; i < stride; i += 1) {
      const x = raw[pos + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      if (filter === 0) cur[i] = x;
      else if (filter === 1) cur[i] = (x + a) & 0xff;
      else if (filter === 2) cur[i] = (x + b) & 0xff;
      else if (filter === 3) cur[i] = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) cur[i] = (x + paethPredictor(a, b, c)) & 0xff;
      else return null;
    }
    pos += stride;
    if (y % step === 0) {
      for (let x = 0; x < width; x += step) {
        const si = x * bpp;
        if (colorType === 6) {
          samples.push(cur[si], cur[si + 1], cur[si + 2], cur[si + 3]);
        } else if (colorType === 2) {
          samples.push(cur[si], cur[si + 1], cur[si + 2], 255);
        } else {
          const idx = cur[si];
          const pi = idx * 3;
          if (pi + 2 < plte.length) {
            const alpha = trns && idx < trns.length ? trns[idx] : 255;
            samples.push(plte[pi], plte[pi + 1], plte[pi + 2], alpha);
          }
        }
      }
    }
    prev.set(cur);
  }
  return samples;
}

function rgbToHslLocal(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h * 360, s, l];
}

function toHex(r, g, b) {
  const c = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function clusterPaletteFromSamples(samples, { channels = 4, maxColors = 3 } = {}) {
  const numBins = 18;
  const bins = Array.from({ length: numBins }, () => ({ w: 0, r: 0, g: 0, b: 0, hSum: 0, hSin: 0, hCos: 0 }));
  let totalWeight = 0;
  for (let i = 0; i + channels - 1 < samples.length; i += channels) {
    const r = samples[i];
    const g = samples[i + 1];
    const b = samples[i + 2];
    const a = channels === 4 ? samples[i + 3] : 255;
    if (a < 128) continue;
    const [h, s, l] = rgbToHslLocal(r, g, b);
    if (l > 0.88 || l < 0.14 || s < 0.18) continue;
    const weight = Math.pow(s, 1.25);
    const binIdx = Math.min(numBins - 1, Math.floor(h / (360 / numBins)));
    const bin = bins[binIdx];
    const rad = (h * Math.PI) / 180;
    bin.w += weight;
    bin.r += r * weight;
    bin.g += g * weight;
    bin.b += b * weight;
    bin.hSin += Math.sin(rad) * weight;
    bin.hCos += Math.cos(rad) * weight;
    totalWeight += weight;
  }
  if (totalWeight <= 0) return [];
  const ranked = bins
    .filter((bin) => bin.w >= totalWeight * 0.04)
    .map((bin) => {
      const avgHue = ((Math.atan2(bin.hSin, bin.hCos) * 180) / Math.PI + 360) % 360;
      return {
        weight: bin.w,
        hue: avgHue,
        hex: toHex(bin.r / bin.w, bin.g / bin.w, bin.b / bin.w),
      };
    })
    .sort((a, b) => b.weight - a.weight);
  const picked = [];
  for (const cand of ranked) {
    const farEnough = picked.every((p) => {
      const diff = Math.abs(p.hue - cand.hue);
      return Math.min(diff, 360 - diff) >= 30;
    });
    if (!farEnough) continue;
    picked.push(cand);
    if (picked.length >= maxColors) break;
  }
  return picked.map((p) => p.hex);
}

/**
 * Extract 2-3 saturated dominant HEX colors from a channel avatar image
 * (local file path, Buffer/Uint8Array, or trusted HTTPS URL).
 * Uses zero-dependency pure-JS PNG decoding and falls back to ffmpeg 32x32 RGB24
 * pipe for JPEG/WebP; returns [] cleanly on any decode/network failure.
 */
export async function extractAvatarPalette(avatarInput, { ffmpegBin = '', fetchFn = null, maxColors = 3 } = {}) {
  try {
    let rawBuf = null;
    let localPath = '';
    if (Buffer.isBuffer(avatarInput) || avatarInput instanceof Uint8Array) {
      rawBuf = Buffer.from(avatarInput);
    } else if (typeof avatarInput === 'string' && avatarInput.trim()) {
      const trimmed = avatarInput.trim();
      if (/^https:\/\//i.test(trimmed)) {
        let parsed;
        try { parsed = new URL(trimmed); } catch { return []; }
        if (parsed.protocol !== 'https:' || !TRUSTED_AVATAR_HOST_RE.test(parsed.hostname)) return [];
        const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
        if (typeof doFetch !== 'function') return [];
        const res = await doFetch(parsed.href, {
          headers: { 'User-Agent': 'CVA-Dayline/1.1', Accept: 'image/webp,image/png,image/jpeg' },
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) return [];
        const arr = new Uint8Array(await res.arrayBuffer());
        if (!arr.byteLength || arr.byteLength > 2_000_000) return [];
        rawBuf = Buffer.from(arr);
      } else {
        if (!existsSync(trimmed)) return [];
        localPath = trimmed;
        rawBuf = await readFile(trimmed);
      }
    } else {
      return [];
    }

    if (rawBuf && rawBuf.length >= 33 && rawBuf.subarray(0, 8).equals(PNG_SIG)) {
      const samples = decodePngSamplesRgba(rawBuf);
      if (samples && samples.length >= 4) {
        return clusterPaletteFromSamples(samples, { channels: 4, maxColors });
      }
    }

    // Fallback via ffmpeg 32x32 raw RGB24 pipe for JPEG/WebP (or non-standard PNG).
    const bin = ffmpegBin || 'ffmpeg';
    if (localPath) {
      const ext = extname(localPath).toLowerCase();
      if (ext && !['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) return [];
      const { stdout } = await execFileAsync(
        bin,
        ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', localPath, '-vf', 'scale=32:32', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
        { encoding: 'buffer', maxBuffer: 65536, timeout: 6000 },
      );
      if (stdout && stdout.length >= 3) {
        return clusterPaletteFromSamples(stdout, { channels: 3, maxColors });
      }
    }
    return [];
  } catch {
    return [];
  }
}

const VIEWER_HTML_TARGETS = [
  { rel: 'index.html', isRootIndex: true, isCafePage: false },
  { rel: 'cafe.html', isRootIndex: false, isCafePage: true },
  { rel: 'period/index.html', isRootIndex: false, isCafePage: false },
  { rel: 'timeline/index.html', isRootIndex: false, isCafePage: false },
  { rel: 'meet/index.html', isRootIndex: false, isCafePage: false },
];

export async function listSkinPresets({ rootDir } = {}) {
  const engine = await loadSharedEngine(rootDir);
  const { SKIN_PRESETS, resolveAccessibleSkinPalette } = engine.channelPackLib;
  return Object.values(SKIN_PRESETS).map((preset) => {
    const pal = resolveAccessibleSkinPalette(preset);
    return {
      ...preset,
      lightAccentText: pal.light.accentText,
      darkAccentText: pal.dark.accentText,
      lightContrast: pal.light.contrast.paper,
      darkContrast: pal.dark.contrast.paper,
    };
  });
}

async function readWorkspacePackRaw(paths) {
  const scPath = join(paths.channelPackDir, 'streamer.config.json');
  const taxPath = join(paths.channelPackDir, 'taxonomy.json');
  const curPath = join(paths.channelPackDir, 'curation-overrides.json');
  const spPath = join(paths.channelPackDir, 'scoring-profile.json');
  const skinPath = join(paths.channelPackDir, 'skin.json');
  const streamer = existsSync(scPath) ? JSON.parse(await readFile(scPath, 'utf8')) : {};
  const taxonomy = existsSync(taxPath) ? JSON.parse(await readFile(taxPath, 'utf8')) : { schemaVersion: 1 };
  const curation = existsSync(curPath) ? JSON.parse(await readFile(curPath, 'utf8')) : { schemaVersion: 1 };
  const scoringProfile = existsSync(spPath) ? JSON.parse(await readFile(spPath, 'utf8')) : undefined;
  const skin = existsSync(skinPath) ? JSON.parse(await readFile(skinPath, 'utf8')) : undefined;
  return {
    schemaVersion: 1,
    streamer,
    taxonomy,
    curation,
    ...(scoringProfile ? { scoringProfile } : {}),
    ...(skin ? { skin } : {}),
  };
}

export async function getWorkspaceSkin(workspaceDir, { rootDir } = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  if (!existsSync(paths.configPath)) throw new Error('WORKSPACE_CONFIG_NOT_FOUND');
  const engine = await loadSharedEngine(rootDir);
  const { normalizeChannelPack, resolveAccessibleSkinPalette } = engine.channelPackLib;
  const pack = normalizeChannelPack(await readWorkspacePackRaw(paths));
  const palette = resolveAccessibleSkinPalette(pack.skin || null);
  return {
    ok: true,
    workspace: paths.root,
    active: palette.active,
    skin: palette.skin,
    contrast: {
      light: palette.light.contrast,
      dark: palette.dark.contrast,
    },
    themeColors: {
      light: palette.light.themeColor,
      dark: palette.dark.themeColor,
    },
  };
}

export async function applyWorkspaceSkin(workspaceDir, patch = {}, { rootDir } = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  if (!existsSync(paths.configPath)) throw new Error('WORKSPACE_CONFIG_NOT_FOUND');
  const engine = await loadSharedEngine(rootDir);
  const {
    SKIN_PRESETS,
    isDefaultPackSkin,
    normalizeChannelPack,
    normalizePackSkin,
    resolveAccessibleSkinPalette,
  } = engine.channelPackLib;

  const rawPack = await readWorkspacePackRaw(paths);
  const wsCfg = JSON.parse(await readFile(paths.configPath, 'utf8'));

  let nextSkin;
  if (patch.reset) {
    nextSkin = normalizePackSkin({ preset: 'default' });
  } else {
    const base = normalizePackSkin(rawPack.skin || wsCfg.skin || null);
    const presetKey = patch.preset !== undefined ? String(patch.preset || '').trim().toLowerCase() : base.preset;
    if (patch.preset !== undefined && !Object.hasOwn(SKIN_PRESETS, presetKey)) {
      throw new Error(`INVALID_SKIN_PRESET:${presetKey}`);
    }
    const seed = patch.preset !== undefined && patch.preset !== base.preset
      ? normalizePackSkin({ preset: presetKey })
      : base;
    if (patch.accentColor !== undefined) {
      const a = String(patch.accentColor || '').trim();
      if (a && !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(a)) {
        throw new Error(`INVALID_SKIN_ACCENT_COLOR:${a}`);
      }
    }
    if (patch.surfaceTint !== undefined) {
      const t = String(patch.surfaceTint || '').trim().toLowerCase();
      if (t && t !== 'none' && t !== 'auto' && !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(t)) {
        throw new Error(`INVALID_SKIN_SURFACE_TINT:${t}`);
      }
    }
    if (patch.intensity !== undefined) {
      const it = String(patch.intensity || '').trim().toLowerCase();
      if (it && it !== 'subtle' && it !== 'vivid') {
        throw new Error(`INVALID_SKIN_INTENSITY:${it}`);
      }
    }
    nextSkin = normalizePackSkin({
      ...seed,
      ...(patch.accentColor !== undefined ? { accentColor: patch.accentColor } : {}),
      ...(patch.surfaceTint !== undefined ? { surfaceTint: patch.surfaceTint } : {}),
      ...(patch.intensity !== undefined ? { intensity: patch.intensity } : {}),
      ...(patch.defaultTheme !== undefined ? { defaultTheme: patch.defaultTheme } : {}),
      ...(patch.radius !== undefined ? { radius: patch.radius } : {}),
      ...(patch.density !== undefined ? { density: patch.density } : {}),
      ...(patch.iconStyle !== undefined ? { iconStyle: patch.iconStyle } : {}),
      ...(patch.heroPattern !== undefined ? { heroPattern: patch.heroPattern } : {}),
    });
  }

  const nextPack = normalizeChannelPack({
    ...rawPack,
    ...(isDefaultPackSkin(nextSkin) ? { skin: undefined } : { skin: nextSkin }),
  });

  await writeChannelPackFiles(
    [paths.channelPackDir, join(paths.webDir, 'channel-pack')],
    nextPack,
    { channelPackLib: engine.channelPackLib, preserveExistingSkin: false },
  );

  const nextCfg = { ...wsCfg };
  if (isDefaultPackSkin(nextSkin)) delete nextCfg.skin;
  else nextCfg.skin = nextSkin;
  await writeFile(paths.configPath, JSON.stringify(nextCfg, null, 2) + '\n', 'utf8');

  const palette = resolveAccessibleSkinPalette(nextSkin);
  const skinCssHash = createHash('sha256').update(engine.channelPackLib.buildSkinTokensCss(nextSkin)).digest('hex').slice(0, 10);
  const tplDir = engine.layout.viewerTemplateDir;
  const updatedHtml = [];
  for (const target of VIEWER_HTML_TARGETS) {
    const srcHtml = join(tplDir, target.rel);
    const dstHtml = join(paths.webDir, target.rel);
    if (!existsSync(srcHtml)) continue;
    await mkdir(join(dstHtml, '..'), { recursive: true });
    const rawHtml = await readFile(srcHtml, 'utf8');
    const rewritten = rewriteViewerHtmlForPack(rawHtml, {
      pack: nextPack,
      dataMode: 'local-api',
      basePath: '',
      isRootIndex: target.isRootIndex,
      isCafePage: target.isCafePage,
      skinPalette: palette,
      skinCssHash,
    });
    await writeFile(dstHtml, rewritten, 'utf8');
    updatedHtml.push(target.rel);
  }
  return {
    ok: true,
    workspace: paths.root,
    active: palette.active,
    skin: palette.skin,
    contrast: {
      light: palette.light.contrast,
      dark: palette.dark.contrast,
    },
    themeColors: {
      light: palette.light.themeColor,
      dark: palette.dark.themeColor,
    },
    updatedHtml,
    skinTokensPath: join(paths.webDir, 'channel-pack', 'skin-tokens.css'),
  };
}
