import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createApp } from '../server.mjs';
import { AppError } from '../lib/bilibili.mjs';

const BV = 'BV1B7411m7LV';

async function serve(t, options = {}) {
  const server = createApp(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function rawRequest(base, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(`${base}${path}`, { headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
  });
}

test('the workbook update button and startup use the same local POST endpoint', async t => {
  let calls = 0;
  const result = { catalog: { version: 'v1', tracks: [] }, updated: false };
  const base = await serve(t, { client: {}, workbookCatalog: { async refresh() { calls++; return result; } } });
  const url = base + '/api/catalog/refresh';
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, { method: 'POST', headers: { Origin: 'https://outside.example' } })).status, 403);
  assert.equal(calls, 0);
  assert.deepEqual(await (await fetch(url, { method: 'POST', headers: { Origin: base } })).json(), result);
  assert.equal(calls, 1);
});

test('API passes URL and explicit part to the resolver and preserves user-facing errors', async t => {
  const calls = [];
  const base = await serve(t, { client: {
    resolve: async (...args) => {
      calls.push(args);
      if (args[0] === 'deleted') throw new AppError('视频已删除', 404, 'VIDEO_NOT_FOUND');
      return { title: '曲目', mode: 'audio' };
    },
  } });
  const response = await fetch(`${base}/api/resolve?url=${BV}&page=2`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title: '曲目', mode: 'audio' });
  assert.deepEqual(calls, [[BV, { page: '2' }]]);
  const missing = await fetch(`${base}/api/resolve?url=deleted`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: '视频已删除', code: 'VIDEO_NOT_FOUND' });
});

test('audio proxy preserves byte ranges for seeking and sends only the requested data', async t => {
  const upstreamCalls = [];
  const clientCalls = [];
  const base = await serve(t, {
    client: { audio: async (...args) => { clientCalls.push(args); return 'https://media.bilivideo.com/audio.m4s'; } },
    mediaFetcher: async (...args) => {
      upstreamCalls.push(args);
      return new Response(new Uint8Array([4, 5, 6, 7]), { status: 206, headers: {
        'content-type': 'video/mp4', 'content-length': '4', 'content-range': 'bytes 4-7/100', 'accept-ranges': 'bytes',
      } });
    },
  });
  const response = await fetch(`${base}/api/audio?bvid=${BV}&page=2`, { headers: { Range: 'bytes=4-7' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-type'), 'audio/mp4');
  assert.equal(response.headers.get('content-range'), 'bytes 4-7/100');
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [4, 5, 6, 7]);
  assert.deepEqual(clientCalls, [[{ bvid: BV, page: 2 }]]);
  assert.equal(upstreamCalls[0][1], 'audio');
  assert.equal(upstreamCalls[0][3], 'bytes=4-7');
});

test('audio proxy renews an expired signed URL once before retrying the same range', async t => {
  const refreshed = [];
  const requested = [];
  const base = await serve(t, {
    client: { audio: async (_identity, refresh = false) => { refreshed.push(refresh); return `https://media.bilivideo.com/${refresh ? 'new' : 'old'}.m4s`; } },
    mediaFetcher: async (url, _kind, _signal, range) => {
      requested.push({ url, range });
      return url.endsWith('old.m4s') ? new Response('expired', { status: 403 }) : new Response('abcd', { status: 206, headers: { 'content-range': 'bytes 0-3/100' } });
    },
  });
  const response = await fetch(`${base}/api/audio?bvid=${BV}`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(response.status, 206);
  assert.equal(await response.text(), 'abcd');
  assert.deepEqual(refreshed, [false, true]);
  assert.deepEqual(requested.map(call => call.range), ['bytes=0-3', 'bytes=0-3']);
  assert.match(requested[1].url, /new\.m4s$/);
});

test('audio proxy retries the same byte range on mirrors after network and HTTP failures', async t => {
  const urls = ['primary', 'mirror1', 'mirror2'].map(name => `https://${name}.bilivideo.com/audio.m4s`);
  const requested = [];
  let resolutions = 0;
  const base = await serve(t, {
    client: { audioSources: async () => { resolutions++; return urls; } },
    mediaFetcher: async (url, _kind, _signal, range) => {
      requested.push({ url, range });
      if (url === urls[0]) throw new TypeError('connection timed out');
      if (url === urls[1]) return new Response('unavailable', { status: 403 });
      return new Response('abcd', { status: 206, headers: { 'content-range': 'bytes 4-7/100' } });
    },
  });
  const response = await fetch(`${base}/api/audio?bvid=${BV}`, { headers: { Range: 'bytes=4-7' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 4-7/100');
  assert.equal(await response.text(), 'abcd');
  assert.deepEqual(requested, urls.map(url => ({ url, range: 'bytes=4-7' })));
  assert.equal(resolutions, 1);
});

test('rejects malformed multi-ranges before accessing Bilibili and preserves upstream 416', async t => {
  let calls = 0;
  const base = await serve(t, {
    client: { audio: async () => { calls++; return 'https://media.bilivideo.com/audio.m4s'; } },
    mediaFetcher: async () => new Response(null, { status: 416, headers: { 'content-range': 'bytes */100' } }),
  });
  const invalid = await fetch(`${base}/api/audio?bvid=${BV}`, { headers: { Range: 'bytes=0-1,3-4' } });
  assert.equal(invalid.status, 416);
  assert.equal(calls, 0);
  await invalid.arrayBuffer();
  const beyond = await fetch(`${base}/api/audio?bvid=${BV}`, { headers: { Range: 'bytes=999-' } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get('content-range'), 'bytes */100');
  await beyond.arrayBuffer();
});

test('HEAD audio does not forward the body, and an HTML response cannot become a cover', async t => {
  const base = await serve(t, {
    client: {
      audio: async () => 'https://media.bilivideo.com/audio.m4s',
      cover: async () => 'https://i0.hdslb.com/cover.jpg',
    },
    mediaFetcher: async (_url, kind) => kind === 'audio' ? new Response('abcd', { headers: { 'content-length': '4' } }) : new Response('<html>blocked</html>', { headers: { 'content-type': 'text/html' } }),
  });
  const head = await fetch(`${base}/api/audio?bvid=${BV}`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '4');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const cover = await fetch(`${base}/api/cover?bvid=${BV}`);
  assert.equal(cover.status, 404);
  assert.match((await cover.json()).error, /封面/);
});

test('local API rejects foreign Origin, cross-site requests and non-local Host headers', async t => {
  const base = await serve(t);
  for (const headers of [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    const response = await fetch(`${base}/api/health`, { headers });
    assert.equal(response.status, 403);
    await response.arrayBuffer();
  }
  const foreignHost = await rawRequest(base, '/api/health', { Host: 'evil.example' });
  assert.equal(foreignHost.status, 403);
  const healthy = await fetch(`${base}/api/health`, { headers: { Origin: base } });
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).name, '天音');
});

test('encoded traversal never exposes workspace source files', async t => {
  const base = await serve(t);
  for (const path of ['/%2e%2e%5cpackage.json', '/%2e%2e%2fpackage.json', '/%2e%2e%5clib%5cbilibili.mjs']) {
    const response = await rawRequest(base, path);
    assert.equal(response.status, 404, path);
    assert.doesNotMatch(response.body, /"name": "tianyin"|createBilibiliClient/);
  }
});
