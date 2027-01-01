import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_ICO = join(HERE, 'dayline-widget.ico');

// Exact official CVA-Dayline calendar symbol geometry (viewBox 0 0 64 64)
const COL_BG = [16, 28, 37, 255];       // #101C25
const COL_BORDER = [113, 129, 142, 255]; // #71818E
const COL_CORAL = [239, 165, 150, 255];  // #EFA596
const COL_AMBER = [239, 150, 56, 255];   // #EF9638

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}

function encodeRgbaPng(size, rgba) {
  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sdRoundedBox(px, py, x, y, w, h, r) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hx = w / 2 - r;
  const hy = h / 2 - r;
  const dx = Math.abs(px - cx) - hx;
  const dy = Math.abs(py - cy) - hy;
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay || 1;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / denom));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function blendOver(dst, src, cov) {
  if (cov <= 0) return dst;
  const a = (src[3] / 255) * Math.min(1, cov);
  const inv = 1 - dst[3] * (1 - a);
  const outA = a + dst[3] * (1 - a);
  if (outA <= 0) return [0, 0, 0, 0];
  void inv;
  return [
    (src[0] * a + dst[0] * dst[3] * (1 - a)) / outA,
    (src[1] * a + dst[1] * dst[3] * (1 - a)) / outA,
    (src[2] * a + dst[2] * dst[3] * (1 - a)) / outA,
    outA,
  ];
}

function renderSymbolBitmap(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const ss = size <= 32 ? 8 : (size <= 64 ? 6 : 4);
  const scale = 64 / size;
  const aaWidth = Math.max(0.45, scale * 0.65);
  const outerStrokeHalf = Math.max(0.5, scale * 0.55); // ensures 1px sharp border even at 16px
  const strokeHalf = Math.max(1.5, scale * 0.72);      // keeps calendar stroke visible at 16px while exact 1.5 at >=32px
  const dotRadius = Math.max(3.0, scale * 1.1);        // exact 3 at >=32px, clear dot at 16px

  const smoothCoverage = (sd) => Math.max(0, Math.min(1, 0.5 - sd / aaWidth));

  for (let pyIdx = 0; pyIdx < size; pyIdx++) {
    for (let pxIdx = 0; pxIdx < size; pxIdx++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const ux = ((pxIdx + (sx + 0.5) / ss) / size) * 64;
          const uy = ((pyIdx + (sy + 0.5) / ss) / size) * 64;

          let col = [0, 0, 0, 0];

          // 1. Outer shield container (#101C25 fill + #71818E 1px stroke)
          const sdOuter = sdRoundedBox(ux, uy, 2, 2, 60, 60, 14);
          const outerFillCov = smoothCoverage(sdOuter);
          if (outerFillCov > 0) {
            col = blendOver(col, COL_BG, outerFillCov);
          }
          const outerBorderCov = smoothCoverage(Math.abs(sdOuter) - outerStrokeHalf);
          if (outerBorderCov > 0) {
            col = blendOver(col, COL_BORDER, outerBorderCov);
          }

          // 2. Coral calendar outline, divider line, and top rings (#EFA596)
          const sdFrame = Math.abs(sdRoundedBox(ux, uy, 16, 19, 32, 29, 3)) - strokeHalf;
          const sdHeader = sdSegment(ux, uy, 16, 28, 48, 28) - strokeHalf;
          const sdPinL = sdSegment(ux, uy, 25, 15, 25, 23) - strokeHalf;
          const sdPinR = sdSegment(ux, uy, 39, 15, 39, 23) - strokeHalf;
          const sdStrokes = Math.min(sdFrame, sdHeader, sdPinL, sdPinR);
          const strokeCov = smoothCoverage(sdStrokes);
          if (strokeCov > 0) {
            col = blendOver(col, COL_CORAL, strokeCov);
          }

          // 3. Highlight date block inside calendar (x=25, y=34, w=10, h=8, rx=1)
          const sdBlock = sdRoundedBox(ux, uy, 25, 34, 10, 8, 1);
          const blockCov = smoothCoverage(sdBlock);
          if (blockCov > 0) {
            col = blendOver(col, COL_CORAL, blockCov);
          }

          // 4. Signature amber status dot (cx=50, cy=14, r=3, #EF9638)
          const sdDot = Math.hypot(ux - 50, uy - 14) - dotRadius;
          const dotCov = smoothCoverage(sdDot);
          if (dotCov > 0) {
            col = blendOver(col, COL_AMBER, dotCov);
          }

          accR += col[0] * col[3];
          accG += col[1] * col[3];
          accB += col[2] * col[3];
          accA += col[3];
        }
      }

      const samples = ss * ss;
      const outA = accA / samples;
      const idx = (pyIdx * size + pxIdx) * 4;
      if (outA > 0.002) {
        rgba[idx] = Math.round(Math.max(0, Math.min(255, accR / accA)));
        rgba[idx + 1] = Math.round(Math.max(0, Math.min(255, accG / accA)));
        rgba[idx + 2] = Math.round(Math.max(0, Math.min(255, accB / accA)));
        rgba[idx + 3] = Math.round(Math.max(0, Math.min(255, outA * 255)));
      }
    }
  }

  return encodeRgbaPng(size, rgba);
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = sizes.map((s) => ({ size: s, png: renderSymbolBitmap(s) }));
const header = Buffer.alloc(6 + images.length * 16);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);

let offset = header.length;
for (let i = 0; i < images.length; i++) {
  const { size, png } = images[i];
  const off = 6 + i * 16;
  header[off] = size >= 256 ? 0 : size;
  header[off + 1] = size >= 256 ? 0 : size;
  header[off + 2] = 0;
  header[off + 3] = 0;
  header.writeUInt16LE(1, off + 4);
  header.writeUInt16LE(32, off + 6);
  header.writeUInt32LE(png.length, off + 8);
  header.writeUInt32LE(offset, off + 12);
  offset += png.length;
}

await writeFile(OUT_ICO, Buffer.concat([header, ...images.map((img) => img.png)]));
console.log(JSON.stringify({ ok: true, out: OUT_ICO, sizes, bytes: offset, symbol: 'dayline-symbol.svg' }));
