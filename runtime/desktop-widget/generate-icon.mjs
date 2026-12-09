import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_ICO = join(HERE, 'dayline-widget.ico');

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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paintPixel(rgba, size, x, y, [r, g, b, a]) {
  if (x < 0 || y < 0 || x >= size || y >= size || a <= 0) return;
  const idx = (y * size + x) * 4;
  if (a === 255 || rgba[idx + 3] === 0) {
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
    return;
  }
  const srcA = a / 255;
  const dstA = rgba[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  rgba[idx] = Math.round((r * srcA + rgba[idx] * dstA * (1 - srcA)) / outA);
  rgba[idx + 1] = Math.round((g * srcA + rgba[idx + 1] * dstA * (1 - srcA)) / outA);
  rgba[idx + 2] = Math.round((b * srcA + rgba[idx + 2] * dstA * (1 - srcA)) / outA);
  rgba[idx + 3] = Math.round(outA * 255);
}

function insideRoundedRect(x, y, rx, ry, rw, rh, rad) {
  if (x < rx || y < ry || x >= rx + rw || y >= ry + rh) return false;
  const cx = x < rx + rad ? rx + rad - x - 0.5 : (x >= rx + rw - rad ? x - (rx + rw - rad) + 0.5 : 0);
  const cy = y < ry + rad ? ry + rad - y - 0.5 : (y >= ry + rh - rad ? y - (ry + rh - rad) + 0.5 : 0);
  return cx * cx + cy * cy <= rad * rad;
}

function renderIconBitmap(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = Math.max(1, Math.round(size * 0.08));
  const bw = size - pad * 2;
  const bh = size - pad * 2;
  const rad = Math.max(2, Math.round(size * 0.2));
  const headerH = Math.round(bh * 0.28);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!insideRoundedRect(x, y, pad, pad, bw, bh, rad)) continue;
      const border = !insideRoundedRect(x, y, pad + Math.max(1, Math.round(size * 0.04)), pad + Math.max(1, Math.round(size * 0.04)), bw - Math.max(2, Math.round(size * 0.08)), bh - Math.max(2, Math.round(size * 0.08)), Math.max(1, rad - 1));
      if (y < pad + headerH) {
        paintPixel(rgba, size, x, y, border ? [72, 232, 168, 255] : [34, 197, 134, 255]);
      } else if (border) {
        paintPixel(rgba, size, x, y, [56, 86, 128, 255]);
      } else {
        paintPixel(rgba, size, x, y, [13, 21, 34, 255]);
      }
    }
  }

  // Two top calendar binding rings
  const ringW = Math.max(2, Math.round(size * 0.1));
  const ringH = Math.max(2, Math.round(size * 0.16));
  const ringY = Math.max(0, pad - Math.round(ringH * 0.45));
  for (const rx of [Math.round(size * 0.3), Math.round(size * 0.6)]) {
    for (let y = ringY; y < ringY + ringH; y++) {
      for (let x = rx; x < rx + ringW; x++) {
        paintPixel(rgba, size, x, y, [224, 244, 255, 255]);
      }
    }
  }

  // 3x2 calendar tiles inside dark area
  const gridLeft = pad + Math.round(bw * 0.16);
  const gridTop = pad + headerH + Math.round((bh - headerH) * 0.18);
  const cell = Math.max(2, Math.round(bw * 0.18));
  const gap = Math.max(1, Math.round(bw * 0.07));
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 3; col++) {
      const cx = gridLeft + col * (cell + gap);
      const cy = gridTop + row * (cell + gap);
      const color = (row === 0 && col === 1)
        ? [39, 211, 140, 255]
        : ((row === 1 && col === 2) ? [96, 165, 250, 255] : [45, 65, 95, 255]);
      for (let y = cy; y < cy + cell; y++) {
        for (let x = cx; x < cx + cell; x++) {
          paintPixel(rgba, size, x, y, color);
        }
      }
    }
  }

  return encodeRgbaPng(size, rgba);
}

const sizes = [16, 32, 48, 256];
const images = sizes.map((s) => ({ size: s, png: renderIconBitmap(s) }));
const header = Buffer.alloc(6 + images.length * 16);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2); // ICO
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
console.log(JSON.stringify({ ok: true, out: OUT_ICO, sizes, bytes: offset }));
