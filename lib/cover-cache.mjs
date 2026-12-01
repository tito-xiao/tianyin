import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError, allowedMediaURL } from './bilibili.mjs';

const LIMIT = 5 * 1024 * 1024;
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const FAILED_TTL = 5 * 60 * 1000;

function identityKey(identity) {
  if (/^BV[0-9A-Za-z]{10}$/.test(identity?.bvid)) return identity.bvid;
  const aid = String(identity?.aid || '');
  if (/^[1-9]\d{0,15}$/.test(aid)) return `av${aid}`;
  throw new AppError('视频标识不正确。');
}

export function imageSignature(body, type) {
  if (type === 'image/jpeg') return body.length >= 3 && body[0] === 255 && body[1] === 216 && body[2] === 255;
  if (type === 'image/png') return body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === 'image/webp') return body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP';
  if (type === 'image/gif') return /^GIF8[79]a$/.test(body.toString('ascii', 0, 6));
  if (type === 'image/avif') return body.toString('ascii', 4, 8) === 'ftyp' && /avif|avis/.test(body.toString('ascii', 8, 40));
  return false;
}

async function readBounded(response) {
  const stated = Number(response.headers.get('content-length'));
  if (stated > LIMIT) { await response.body?.cancel(); throw new AppError('封面图片过大。', 502, 'COVER_TOO_LARGE'); }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) {
        await reader.cancel();
        throw new AppError('封面图片过大。', 502, 'COVER_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

// Each video gets a stable disk file; callers never supply filesystem paths or remote URLs.
export function createCoverCache({ directory = null, client, mediaFetcher, now = Date.now, intervalMs = 800 } = {}) {
  const entries = new Map();
  const memory = new Map();
  const pending = new Map();
  let queue = Promise.resolve();
  let persistQueue = Promise.resolve();
  let lastStarted = -Infinity;
  let cooldownUntil = 0;
  const initialized = (async () => {
    if (!directory) return;
    await mkdir(directory, { recursive: true });
    try {
      const data = JSON.parse(await readFile(join(directory, 'index.json'), 'utf8'));
      for (const value of Array.isArray(data.entries) ? data.entries : []) {
        if (!value || !/^(BV[0-9A-Za-z]{10}|av[1-9]\d{0,15})$/.test(value.id)) continue;
        if (!Number.isFinite(value.updatedAt)) continue;
        if (value.status === 'ready' && TYPES.has(value.contentType) && value.size > 0 && value.size <= LIMIT) {
          entries.set(value.id, { id: value.id, status: 'ready', contentType: value.contentType, size: value.size, updatedAt: value.updatedAt });
        } else if (value.status === 'failed') {
          entries.set(value.id, { id: value.id, status: 'failed', error: String(value.error || '暂无封面。').slice(0, 300), code: String(value.code || 'COVER_UNAVAILABLE').slice(0, 80), httpStatus: [400, 403, 404, 502, 503].includes(value.httpStatus) ? value.httpStatus : 502, updatedAt: value.updatedAt });
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  })();

  function persist() {
    if (!directory) return Promise.resolve();
    const task = persistQueue.catch(() => {}).then(async () => {
      const target = join(directory, 'index.json');
      const temporary = join(directory, 'index.json.tmp');
      await writeFile(temporary, JSON.stringify({ version: 1, entries: [...entries.values()] }, null, 2) + '\n');
      await rename(temporary, target);
    });
    persistQueue = task;
    return task;
  }

  async function cached(id) {
    const entry = entries.get(id);
    if (!entry) return null;
    if (entry.status === 'failed') {
      if (now() - entry.updatedAt < (entry.code === 'BILI_RATE_LIMITED' ? 60000 : FAILED_TTL)) throw new AppError(entry.error, entry.httpStatus, entry.code);
      return null;
    }
    try {
      const body = directory ? await readFile(join(directory, `${id}.image`)) : memory.get(id);
      if (!body || body.length !== entry.size || !imageSignature(body, entry.contentType)) throw new Error('Invalid cached image');
      return { body, contentType: entry.contentType, fromCache: true };
    } catch {
      entries.delete(id);
      memory.delete(id);
      return null;
    }
  }

  async function download(id, identity) {
    if (now() < cooldownUntil) throw new AppError('B 站暂时限制了访问，请稍后重试封面。', 503, 'BILI_RATE_LIMITED');
    const wait = intervalMs - (now() - lastStarted);
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastStarted = now();
    try {
      const remote = await client.cover(identity);
      if (!allowedMediaURL(remote, 'image')) throw new AppError('封面地址不受支持。', 502, 'COVER_UNAVAILABLE');
      const response = await mediaFetcher(remote, 'image', AbortSignal.timeout(25000));
      if ([412, 429].includes(response.status)) {
        await response.body?.cancel();
        throw new AppError('B 站暂时限制了访问，请稍后重试封面。', 503, 'BILI_RATE_LIMITED');
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new AppError('暂无封面，请稍后重试。', response.status === 404 ? 404 : 502, 'COVER_UNAVAILABLE');
      }
      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!TYPES.has(contentType)) {
        await response.body.cancel();
        throw new AppError('暂无封面。', 404, 'COVER_UNAVAILABLE');
      }
      const body = await readBounded(response);
      if (!imageSignature(body, contentType)) throw new AppError('封面图片数据无效。', 502, 'COVER_UNAVAILABLE');
      if (directory) {
        const temporary = join(directory, `${id}.image.tmp`);
        await writeFile(temporary, body);
        await rename(temporary, join(directory, `${id}.image`));
      } else memory.set(id, body);
      entries.set(id, { id, status: 'ready', contentType, size: body.length, updatedAt: now() });
      await persist();
      return { body, contentType, fromCache: false };
    } catch (original) {
      const rateLimited = original.code === 'BILI_RATE_LIMITED' || /限制了?访问/.test(original.message || '');
      if (rateLimited) cooldownUntil = now() + 60000;
      const error = rateLimited ? new AppError('B 站暂时限制了访问，请稍后重试封面。', 503, 'BILI_RATE_LIMITED') : original instanceof AppError ? original : new AppError('暂时无法获取封面，请稍后重试。', 502, 'COVER_UNAVAILABLE');
      entries.set(id, { id, status: 'failed', error: error.message, code: error.code, httpStatus: error.status, updatedAt: now() });
      await persist();
      throw error;
    }
  }

  async function get(identity) {
    const id = identityKey(identity);
    await initialized;
    const hit = await cached(id);
    if (hit) return hit;
    if (pending.has(id)) return pending.get(id);
    const request = queue.catch(() => {}).then(async () => {
      const hit = await cached(id);
      return hit || download(id, identity);
    });
    pending.set(id, request);
    queue = request;
    try { return await request; } finally { pending.delete(id); }
  }

  async function stats() {
    await initialized;
    let changed = false;
    if (directory) for (const entry of entries.values()) {
      if (entry.status !== 'ready') continue;
      try {
        const info = await stat(join(directory, `${entry.id}.image`));
        if (!info.isFile() || info.size !== entry.size) throw new Error('Invalid cached image');
      } catch {
        entries.delete(entry.id);
        changed = true;
      }
    }
    if (changed) await persist();
    const values = [...entries.values()];
    return {
      ready: values.filter(entry => entry.status === 'ready').length,
      failed: values.filter(entry => entry.status === 'failed').length,
      pending: pending.size,
      entries: values.map(({ id, status, error, updatedAt, code }) => ({ id, status, updatedAt, ...(error ? { error, code } : {}) })),
    };
  }

  return { get, stats };
}
