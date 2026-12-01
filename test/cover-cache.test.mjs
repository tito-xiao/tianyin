import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCoverCache } from '../lib/cover-cache.mjs';
import { AppError } from '../lib/bilibili.mjs';

const BV = 'BV1B7411m7LV';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV2kAAAAASUVORK5CYII=', 'base64');
const response = () => new Response(PNG, { headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) } });
const remote = identity => `https://i0.hdslb.com/bfs/archive/${identity.bvid || identity.aid}.png`;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function temporaryCache(t) {
  const testRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'test-results');
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(join(testRoot, 'cover-unit-'));
  assert(directory.startsWith(testRoot + sep), 'cleanup must stay inside test-results');
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('same-video requests share one download across pages, then reuse the completed cover', async () => {
  const entered = deferred(), finish = deferred();
  let metadataCalls = 0, imageCalls = 0;
  const cache = createCoverCache({ intervalMs: 0,
    client: { cover: async identity => { metadataCalls++; return remote(identity); } },
    mediaFetcher: async (_url, kind, signal) => {
      imageCalls++; assert.equal(kind, 'image'); assert(signal instanceof AbortSignal);
      entered.resolve(); await finish.promise; return response();
    },
  });
  const first = cache.get({ bvid: BV, page: 1 });
  await entered.promise;
  const second = cache.get({ bvid: BV, page: 2 });
  assert.equal((await cache.stats()).pending, 1);
  finish.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a.body, PNG); assert.deepEqual(b.body, PNG);
  assert.equal(metadataCalls, 1); assert.equal(imageCalls, 1);
  assert.equal(a.contentType, 'image/png');
  assert.equal((await cache.get({ bvid: BV })).fromCache, true);
  assert.equal(imageCalls, 1);
  const stats = await cache.stats();
  assert.equal(stats.ready, 1); assert.equal(stats.pending, 0);
  assert.deepEqual(stats.entries.map(entry => [entry.id, entry.status]), [[BV, 'ready']]);
  assert(!JSON.stringify(stats).includes('https://'), 'status must not expose upstream signed addresses');
});

test('persisted BV and AV covers survive a new cache instance without any network access', async t => {
  const directory = await temporaryCache(t);
  const first = createCoverCache({ directory, intervalMs: 0,
    client: { cover: async identity => remote(identity) }, mediaFetcher: async () => response(),
  });
  await first.get({ bvid: BV });
  await first.get({ aid: '27836891' });
  const index = JSON.parse(await readFile(join(directory, 'index.json'), 'utf8'));
  assert.equal(index.entries.length, 2);
  let networkCalls = 0;
  const offline = createCoverCache({ directory, intervalMs: 0,
    client: { cover: async () => { networkCalls++; throw new Error('offline'); } },
    mediaFetcher: async () => { networkCalls++; throw new Error('offline'); },
  });
  for (const identity of [{ bvid: BV }, { aid: 27836891 }]) {
    const cover = await offline.get(identity);
    assert.equal(cover.fromCache, true); assert.deepEqual(cover.body, PNG);
  }
  assert.equal(networkCalls, 0);
  assert.equal((await offline.stats()).ready, 2);
});

test('rejects HTML, SVG and false image signatures instead of saving them as album covers', async () => {
  const bodies = [
    () => new Response('<html>blocked</html>', { headers: { 'content-type': 'text/html' } }),
    () => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/svg+xml' } }),
    () => new Response('<html>blocked</html>', { headers: { 'content-type': 'image/png' } }),
  ];
  let request = 0;
  const cache = createCoverCache({ intervalMs: 0,
    client: { cover: async identity => remote(identity) }, mediaFetcher: async () => bodies[request++](),
  });
  for (const aid of [101, 102, 103]) await assert.rejects(cache.get({ aid }), error => error.code === 'COVER_UNAVAILABLE');
  const stats = await cache.stats();
  assert.equal(stats.ready, 0); assert.equal(stats.failed, 3);
});

test('enforces the image byte limit for declared sizes and chunked responses', async () => {
  const tooLarge = 5 * 1024 * 1024 + 1;
  let index = 0, canceled = 0;
  const cache = createCoverCache({ intervalMs: 0,
    client: { cover: async identity => remote(identity) },
    mediaFetcher: async () => ++index === 1
      ? new Response(PNG, { headers: { 'content-type': 'image/png', 'content-length': String(tooLarge) } })
      : new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(tooLarge)); },
        cancel() { canceled++; },
      }), { headers: { 'content-type': 'image/png' } }),
  });
  await assert.rejects(cache.get({ aid: 201 }), error => error.code === 'COVER_TOO_LARGE');
  await assert.rejects(cache.get({ aid: 202 }), error => error.code === 'COVER_TOO_LARGE');
  assert.equal(canceled, 1, 'oversize streams should be canceled instead of drained');
  assert.equal((await cache.stats()).ready, 0);
});

test('temporary failures are negatively cached, expire, and can be replaced by a successful image', async () => {
  let clock = 1000, attempts = 0;
  const cache = createCoverCache({ now: () => clock, intervalMs: 0,
    client: { cover: async identity => remote(identity) },
    mediaFetcher: async () => {
      if (++attempts === 1) throw new DOMException('Timed out', 'TimeoutError');
      return response();
    },
  });
  await assert.rejects(cache.get({ bvid: BV }), error => error.code === 'COVER_UNAVAILABLE');
  await assert.rejects(cache.get({ bvid: BV }), error => error.code === 'COVER_UNAVAILABLE');
  assert.equal(attempts, 1, 'scrolling or refreshing must not immediately retry a failed upstream request');
  clock += 300001;
  assert.equal((await cache.get({ bvid: BV })).fromCache, false);
  assert.equal(attempts, 2);
  const stats = await cache.stats();
  assert.equal(stats.ready, 1); assert.equal(stats.failed, 0);
});

test('platform rate limits pause unrelated downloads and allow recovery after the cooldown', async () => {
  for (const source of ['metadata', 'image']) {
    let clock = 1000, metadataCalls = 0, imageCalls = 0;
    const cache = createCoverCache({ now: () => clock, intervalMs: 0,
      client: { cover: async identity => {
        metadataCalls++;
        if (source === 'metadata' && metadataCalls === 1) throw new AppError('B 站暂时限制了访问，请稍后重试。', 502, 'BILI_UNAVAILABLE');
        return remote(identity);
      } },
      mediaFetcher: async () => ++imageCalls === 1 && source === 'image' ? new Response(null, { status: 412 }) : response(),
    });
    await assert.rejects(cache.get({ aid: 301 }), error => error.code === 'BILI_RATE_LIMITED');
    await assert.rejects(cache.get({ aid: 302 }), error => error.code === 'BILI_RATE_LIMITED');
    assert.equal(metadataCalls, 1, `${source} rate limit should block further metadata lookups`);
    clock += 60001;
    assert.deepEqual((await cache.get({ aid: 301 })).body, PNG);
    assert.equal(metadataCalls, 2);
  }
});

test('new downloads are serialized and spaced while cached results stay immediate', async () => {
  const starts = [];
  let active = 0, maximum = 0;
  const cache = createCoverCache({ intervalMs: 30,
    client: { cover: async identity => {
      starts.push(performance.now()); active++; maximum = Math.max(active, maximum); return remote(identity);
    } },
    mediaFetcher: async () => {
      await new Promise(resolve => setTimeout(resolve, 8)); active--; return response();
    },
  });
  await Promise.all([401, 402, 403].map(aid => cache.get({ aid })));
  assert.equal(maximum, 1, 'prefetch and visible covers must share one queue');
  assert(starts[1] - starts[0] >= 20); assert(starts[2] - starts[1] >= 20);
  await cache.get({ aid: 401 });
  assert.equal(starts.length, 3, 'a cache hit must not join the outbound download queue');
});

test('deleted or corrupt cache files are repaired; status does not claim missing covers are ready', async t => {
  const directory = await temporaryCache(t);
  let downloads = 0;
  const cache = createCoverCache({ directory, intervalMs: 0,
    client: { cover: async identity => remote(identity) },
    mediaFetcher: async () => { downloads++; return response(); },
  });
  await cache.get({ bvid: BV });
  await unlink(join(directory, `${BV}.image`));
  assert.equal((await cache.stats()).ready, 0);
  assert.equal((await cache.get({ bvid: BV })).fromCache, false);
  await writeFile(join(directory, `${BV}.image`), Buffer.alloc(PNG.length));
  assert.equal((await cache.get({ bvid: BV })).fromCache, false);
  assert.equal(downloads, 3);
});

test('invalid identities and foreign media addresses never reach an image request', async () => {
  let images = 0;
  const cache = createCoverCache({ intervalMs: 0,
    client: { cover: async () => 'https://evil.example/cover.png' },
    mediaFetcher: async () => { images++; return response(); },
  });
  for (const identity of [{ bvid: '../outside' }, { aid: 0 }, { aid: '1/../../file' }]) {
    await assert.rejects(cache.get(identity), error => error.status === 400);
  }
  await assert.rejects(cache.get({ bvid: BV }), error => error.code === 'COVER_UNAVAILABLE');
  assert.equal(images, 0);
});
