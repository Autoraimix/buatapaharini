import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordActivityLog } from '../activityLog.js';

const MAX_THREADS_IMAGE_BYTES = Math.floor(7.5 * 1024 * 1024);
const CACHE_TTL_MS = 45 * 60 * 1000;
const stagedUrlCache = new Map(); // sha1 -> { url, expiresAt }

export function isPublicHttpsUrl(rawUrl) {
  const val = String(rawUrl || '').trim();
  if (!val) return false;
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '0.0.0.0' ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function extractLocalUploadRelativePath(rawUrl) {
  const val = String(rawUrl || '').trim();
  if (!val) return null;
  let pathname = val;
  if (/^https?:\/\//i.test(val)) {
    try {
      pathname = new URL(val).pathname;
    } catch {
      return null;
    }
  }
  if (pathname.startsWith('/api/uploads/') || pathname.startsWith('/uploads/')) {
    return pathname;
  }
  return null;
}

export function resolveLocalUploadFile(rawUrl, uploadsDir = null) {
  const relPath = extractLocalUploadRelativePath(rawUrl);
  if (!relPath) return null;
  const filename = path.basename(relPath);
  if (!filename || filename === '.' || filename === '..') return null;

  const baseDir = path.resolve(uploadsDir || './public/uploads');
  const candidates = [
    path.join(baseDir, 'threads', filename),
    path.join(baseDir, filename),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return { filepath: candidate, filename };
    }
  }
  return null;
}

function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return 'unknown';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return 'other';
}

export function normalizeImageBufferForThreads(buffer, filename = 'image.jpg') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const kind = detectImageMagic(buf);

  if (kind === 'jpeg' && buf.length <= MAX_THREADS_IMAGE_BYTES) {
    return { buffer: buf, mime: 'image/jpeg', ext: '.jpg', converted: false };
  }
  if (kind === 'png' && buf.length <= MAX_THREADS_IMAGE_BYTES) {
    return { buffer: buf, mime: 'image/png', ext: '.png', converted: false };
  }

  // Convert WebP, oversized JPEG/PNG, or other image formats into <=1440px sRGB JPEG via Pillow
  const pyScript = [
    'import io, sys',
    'from PIL import Image, ImageOps',
    'raw = sys.stdin.buffer.read()',
    'im = Image.open(io.BytesIO(raw))',
    'im = ImageOps.exif_transpose(im)',
    'if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):',
    '    bg = Image.new("RGB", im.size, (255, 255, 255))',
    '    rgba = im.convert("RGBA")',
    '    bg.paste(rgba, mask=rgba.split()[3])',
    '    im = bg',
    'elif im.mode != "RGB":',
    '    im = im.convert("RGB")',
    'im.thumbnail((1440, 1440), Image.Resampling.LANCZOS)',
    'out = io.BytesIO()',
    'im.save(out, format="JPEG", quality=92, optimize=True)',
    'sys.stdout.buffer.write(out.getvalue())',
  ].join('\n');

  const pyRes = spawnSync('python', ['-c', pyScript], {
    input: buf,
    maxBuffer: 25 * 1024 * 1024,
  });

  if (pyRes.status !== 0 || !pyRes.stdout || pyRes.stdout.length < 100) {
    const stderr = (pyRes.stderr || Buffer.alloc(0)).toString('utf8').trim();
    throw new Error(
      `Failed converting "${filename}" (${kind}) to Threads-compatible JPEG${stderr ? `: ${stderr}` : '.'}`
    );
  }

  return {
    buffer: Buffer.from(pyRes.stdout),
    mime: 'image/jpeg',
    ext: '.jpg',
    converted: true,
  };
}

export async function verifyPublicMediaUrl(url, kind = 'image') {
  if (!isPublicHttpsUrl(url)) return false;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'facebookexternalhit/1.1',
        Range: 'bytes=0-64',
      },
      signal: AbortSignal.timeout(10000),
    });
    const ctype = String(res.headers.get('content-type') || '').toLowerCase();
    return (res.status === 200 || res.status === 206) && ctype.startsWith(`${kind}/`);
  } catch {
    return false;
  }
}

const VIDEO_MIMES = { '.mp4': 'video/mp4', '.mov': 'video/quicktime' };

// Threads wants the moov atom first and no edit lists; phone recordings often have neither
function prepareVideoForThreads(filepath, ext) {
  const out = path.join(os.tmpdir(), `bah_video_${crypto.randomUUID()}${ext}`);
  try {
    const res = spawnSync(
      'ffmpeg',
      ['-v', 'error', '-i', filepath, '-c', 'copy', '-movflags', '+faststart', '-use_editlist', '0', out],
      { windowsHide: true }
    );
    return fs.readFileSync(res.status === 0 ? out : filepath); // no ffmpeg: send the original
  } finally {
    fs.rmSync(out, { force: true });
  }
}

const uploadTimeoutMs = (mime) => (mime.startsWith('video/') ? 180_000 : 20_000);

async function uploadToImgbb(buffer, filename) {
  const apiKey = String(process.env.IMGBB_API_KEY || '').trim();
  if (!apiKey) throw new Error('IMGBB_API_KEY not configured');
  const fd = new FormData();
  fd.append('image', buffer.toString('base64'));
  fd.append('name', filename);
  const res = await fetch(
    `https://api.imgbb.com/1/upload?expiration=3600&key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      body: fd,
      signal: AbortSignal.timeout(20000),
    }
  );
  const json = await res.json().catch(() => null);
  const url = json?.data?.url || json?.data?.display_url || '';
  if (!res.ok || !url) {
    throw new Error(`ImgBB upload failed (${res.status})`);
  }
  return url;
}

async function uploadToCatbox(buffer, mime, filename) {
  const fd = new FormData();
  fd.append('reqtype', 'fileupload');
  fd.append('fileToUpload', new File([buffer], filename, { type: mime }));
  const res = await fetch('https://catbox.moe/user/api.php', {
    method: 'POST',
    headers: { 'User-Agent': 'BuatApaHarini/1.0' },
    body: fd,
    signal: AbortSignal.timeout(uploadTimeoutMs(mime)),
  });
  const txt = (await res.text()).trim();
  if (!res.ok || !/^https:\/\//i.test(txt)) {
    throw new Error(`Catbox upload failed (${res.status}): ${txt.slice(0, 120)}`);
  }
  return txt;
}

async function uploadToFreeimage(buffer) {
  const fd = new FormData();
  fd.append('key', '6d207e02198a847aa98d0a2a901485a5');
  fd.append('action', 'upload');
  fd.append('source', buffer.toString('base64'));
  fd.append('format', 'json');
  const res = await fetch('https://freeimage.host/api/1/upload', {
    method: 'POST',
    body: fd,
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => null);
  const url = json?.image?.url || json?.image?.display_url || '';
  if (!res.ok || !url) {
    throw new Error(`Freeimage upload failed (${res.status})`);
  }
  return url;
}

async function uploadToLitterbox(buffer, mime, filename) {
  const fd = new FormData();
  fd.append('reqtype', 'fileupload');
  fd.append('time', '1h');
  fd.append('fileToUpload', new File([buffer], filename, { type: mime }));
  const res = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
    method: 'POST',
    headers: { 'User-Agent': 'BuatApaHarini/1.0' },
    body: fd,
    signal: AbortSignal.timeout(uploadTimeoutMs(mime)),
  });
  const txt = (await res.text()).trim();
  if (!res.ok || !/^https:\/\//i.test(txt)) {
    throw new Error(`Litterbox upload failed (${res.status}): ${txt.slice(0, 120)}`);
  }
  return txt;
}

export async function ensurePublicMediaUrl(rawUrl, { uploadsDir = null, customUploader = null } = {}) {
  const val = String(rawUrl || '').trim();
  if (!val) return null;

  if (isPublicHttpsUrl(val)) {
    return val;
  }

  const publicBase = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');
  const localRel = extractLocalUploadRelativePath(val);
  if (publicBase && isPublicHttpsUrl(publicBase) && localRel) {
    return `${publicBase}${localRel}`;
  }

  const resolved = resolveLocalUploadFile(val, uploadsDir);
  if (!resolved) {
    throw new Error(
      `Local file "${val}" could not be found on disk for public Threads upload. Re-upload or regenerate it and try again.`
    );
  }

  const ext = path.extname(resolved.filename).toLowerCase();
  const kind = VIDEO_MIMES[ext] ? 'video' : 'image';
  const norm =
    kind === 'video'
      ? { buffer: prepareVideoForThreads(resolved.filepath, ext), mime: VIDEO_MIMES[ext], ext, converted: false }
      : normalizeImageBufferForThreads(fs.readFileSync(resolved.filepath), resolved.filename);
  const safeName = `${path.parse(resolved.filename).name}${norm.ext}`;

  if (typeof customUploader === 'function') {
    const customUrl = await customUploader({
      buffer: norm.buffer,
      mime: norm.mime,
      ext: norm.ext,
      filename: safeName,
      converted: norm.converted,
    });
    if (!isPublicHttpsUrl(customUrl)) {
      throw new Error('Custom media uploader did not return a valid public HTTPS URL.');
    }
    return customUrl;
  }

  const sha1 = crypto.createHash('sha1').update(norm.buffer).digest('hex');
  const cached = stagedUrlCache.get(sha1);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  const catbox = { name: 'catbox', fn: () => uploadToCatbox(norm.buffer, norm.mime, safeName) };
  const litterbox = { name: 'litterbox', fn: () => uploadToLitterbox(norm.buffer, norm.mime, safeName) };
  const providers = [];
  if (kind === 'video') {
    // Litterbox first: its copy deletes itself after an hour
    providers.push(litterbox, catbox);
  } else {
    if (String(process.env.IMGBB_API_KEY || '').trim()) {
      providers.push({ name: 'imgbb', fn: () => uploadToImgbb(norm.buffer, safeName) });
    }
    providers.push(catbox, { name: 'freeimage', fn: () => uploadToFreeimage(norm.buffer) }, litterbox);
  }

  const errors = [];
  for (const provider of providers) {
    try {
      const candidateUrl = await provider.fn();
      const verified = await verifyPublicMediaUrl(candidateUrl, kind);
      if (!verified) {
        errors.push(`${provider.name}: URL "${candidateUrl}" did not serve valid ${kind} bytes`);
        continue;
      }
      stagedUrlCache.set(sha1, { url: candidateUrl, expiresAt: Date.now() + CACHE_TTL_MS });
      recordActivityLog({
        status: 'success',
        category: 'threads',
        actor: 'media-hosting',
        action: `Staged ${kind === 'video' ? 'Video' : 'Image'} to Public HTTPS (${provider.name})`,
        message: `${resolved.filename}${norm.converted ? ' (converted WebP→JPEG)' : ''} -> ${candidateUrl}`,
        metadata: { provider: provider.name, converted: norm.converted, bytes: norm.buffer.length, url: candidateUrl },
      });
      return candidateUrl;
    } catch (err) {
      errors.push(`${provider.name}: ${err?.message || 'upload error'}`);
    }
  }

  const summary = errors.join(' | ').slice(0, 450);
  recordActivityLog({
    status: 'error',
    category: 'threads',
    actor: 'media-hosting',
    action: 'Public HTTPS Media Staging Failed',
    message: `Could not stage "${resolved.filename}" for Meta Threads: ${summary}`,
    metadata: { filename: resolved.filename },
  });
  throw new Error(
    `Could not upload local ${kind} "${resolved.filename}" to a public HTTPS host for Meta Threads (${summary}). You can also configure PUBLIC_BASE_URL${kind === 'image' ? ' or IMGBB_API_KEY' : ''} in .env.`
  );
}
