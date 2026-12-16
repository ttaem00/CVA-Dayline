import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { resolveWorkspacePaths } from './store.mjs';

export const MAX_STUDIO_IMAGE_BYTES = 4_000_000;

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
});

export function detectImageFormat(rawBytes, hintMime = '') {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (bytes.byteLength < 16 || bytes.byteLength > MAX_STUDIO_IMAGE_BYTES) {
    throw new Error('INVALID_IMAGE_TYPE_SIZE');
  }
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  if (isPng) return { ext: 'png', mime: 'image/png' };

  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (isJpg) return { ext: 'jpg', mime: 'image/jpeg' };

  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff === 'RIFF' && webp === 'WEBP') return { ext: 'webp', mime: 'image/webp' };

  throw new Error(`INVALID_IMAGE_FORMAT:${String(hintMime || 'unknown')}`);
}

export async function importWorkspaceImage(workspaceDir, db, bytesOrPath, { contentType = '', preserveUnpublished = false } = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  let buf;
  let mimeHint = contentType;
  if (typeof bytesOrPath === 'string') {
    const filePath = bytesOrPath;
    if (!existsSync(filePath)) throw new Error(`IMAGE_FILE_NOT_FOUND:${filePath}`);
    buf = await readFile(filePath);
    if (!mimeHint) mimeHint = MIME_BY_EXT[extname(filePath).toLowerCase()] || '';
  } else {
    buf = Buffer.from(bytesOrPath);
  }
  const { ext, mime } = detectImageFormat(buf, mimeHint);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const imageId = `${sha256}.${ext}`;
  const imagesDir = join(paths.webDir, 'images');
  await mkdir(imagesDir, { recursive: true });
  const dstPath = join(imagesDir, imageId);
  if (!existsSync(dstPath)) {
    await writeFile(dstPath, buf);
  }
  const nowIso = new Date().toISOString();
  const saved = await db.prepare(
    `INSERT INTO schedule_images (id, mime, size, published, created_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET published = 1
     WHERE ? = 0 OR schedule_images.published = 1`,
  ).bind(imageId, mime, buf.byteLength, nowIso, preserveUnpublished ? 1 : 0).run();
  if (preserveUnpublished && !saved.meta.changes) return {ok: false};

  return {
    ok: true,
    imageId,
    mime,
    size: buf.byteLength,
    path: dstPath,
  };
}
