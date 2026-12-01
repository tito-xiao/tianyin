import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError, allowedMediaURL, createBilibiliClient, parseInput } from '../lib/bilibili.mjs';

const BV = 'BV1B7411m7LV';
const META = {
  bvid: BV, aid: 98647868, cid: 1001, title: '测试视频', duration: 300,
  owner: { name: '测试创作者' }, pic: 'http://i0.hdslb.com/bfs/archive/cover.jpg',
  pages: [
    { page: 1, cid: 1001, part: '第一首', duration: 120 },
    { page: 2, cid: 1002, part: '第二首', duration: 180 },
  ],
};

function fixture({ metadata = META, audio, viewCode = 0 } = {}) {
  const calls = [];
  const fetcher = async (input, options) => {
    const url = new URL(input);
    calls.push({ url, options });
    if (url.pathname === '/x/web-interface/view') return Response.json({ code: viewCode, data: metadata });
    if (url.pathname === '/x/player/playurl') {
      const tracks = typeof audio === 'function' ? audio(url, calls) : audio;
      return Response.json({ code: 0, data: { dash: { audio: tracks ?? [{ codecs: 'mp4a.40.2', bandwidth: 192000, baseUrl: 'https://test.bilivideo.com/audio.m4s' }] } } });
    }
    throw new Error(`Unexpected request ${url}`);
  };
  return { calls, fetcher };
}

test('accepts user-facing BV, av, shared text and multi-part URLs without changing ID case', async () => {
  const cases = [
    [BV, { bvid: BV, page: 1 }],
    [`bv${BV.slice(2)}`, { bvid: BV, page: 1 }],
    ['AV98647868', { aid: '98647868', page: 1 }],
    [`www.bilibili.com/video/${BV}/?p=2&share_source=copy_web`, { bvid: BV, page: 2 }],
    [`【分享一首歌】 https://www.bilibili.com/video/${BV}/?p=2。`, { bvid: BV, page: 2 }],
    ['https://m.bilibili.com/video/av98647868?p=2', { aid: '98647868', page: 2 }],
    [`https://player.bilibili.com/player.html?bvid=${BV}&p=2`, { bvid: BV, page: 2 }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(await parseInput(input), expected);
  assert.deepEqual(await parseInput(`https://www.bilibili.com/video/${BV}?p=2`, { page: 1 }), { bvid: BV, page: 1 });
});

test('unfolds a B23 share redirect manually while preserving its selected part', async () => {
  let requested;
  const result = await parseInput('https://b23.tv/example', {
    fetcher: async (url, options) => {
      requested = { url: String(url), options };
      return new Response(null, { status: 302, headers: { location: `https://www.bilibili.com/video/${BV}/?p=2` } });
    },
  });
  assert.deepEqual(result, { bvid: BV, page: 2 });
  assert.equal(requested.options.redirect, 'manual');
  assert.equal(requested.url, 'https://b23.tv/example');
});

test('rejects foreign URLs, credential tricks and unsafe redirects before making a second request', async () => {
  for (const input of [
    `https://bilibili.com.evil.example/video/${BV}`,
    `https://bilibili.com@127.0.0.1/video/${BV}`,
    `https://www.bilibili.com:1234/video/${BV}`,
    `https://127.0.0.1/video/${BV}`,
    'https://www.bilibili.com/bangumi/play/ep1234',
  ]) await assert.rejects(parseInput(input), AppError);
  let count = 0;
  await assert.rejects(parseInput('https://b23.tv/example', {
    fetcher: async () => {
      count++;
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    },
  }), AppError);
  assert.equal(count, 1);
});

test('bounds short-link loops and distinguishes short-link network failures', async () => {
  let count = 0;
  await assert.rejects(parseInput('https://b23.tv/loop', {
    fetcher: async () => {
      count++;
      return new Response(null, { status: 302, headers: { location: '/loop' } });
    },
  }), /跳转次数过多/);
  assert.equal(count, 5);
  await assert.rejects(parseInput('https://b23.tv/failure', {
    fetcher: async () => { throw new Error('offline'); },
  }), error => error.status === 502 && error.code === 'SHORT_LINK_FAILED');
});

test('rejects invalid page numbers instead of silently selecting another part', async () => {
  for (const page of ['0', '-1', '1.5', '10001', '1e2', 'abc']) {
    await assert.rejects(parseInput(BV, { page }), /分 P 序号/);
  }
  const { fetcher } = fixture();
  await assert.rejects(createBilibiliClient({ fetcher }).resolve(BV, { page: 3 }), /只有 2 个分 P/);
});

test('audio metadata resolves the requested part and selects a playable AAC track', async () => {
  const { fetcher, calls } = fixture({ audio: [
    { codecs: 'ec-3', bandwidth: 400000, baseUrl: 'https://test.bilivideo.com/dolby.m4s' },
    { codecs: 'mp4a.40.2', bandwidth: 200000, baseUrl: 'https://evil.example/audio.m4s' },
    { codecs: 'mp4a.40.2', bandwidth: 192000, baseUrl: 'http://test.bilivideo.com/aac.m4s' },
    { codecs: 'mp4a.40.2', bandwidth: 64000, baseUrl: 'https://test.bilivideo.com/low.m4s' },
  ] });
  const client = createBilibiliClient({ fetcher });
  const track = await client.resolve(BV, { page: 2 });
  assert.equal(track.mode, 'audio');
  assert.equal(track.partTitle, '第二首');
  assert.equal(track.duration, 180);
  assert.equal(track.artist, '测试创作者');
  assert.equal(track.audioUrl, `/api/audio?bvid=${BV}&page=2`);
  assert.equal(track.cover, `/api/cover?bvid=${BV}`);
  assert.equal(calls.find(call => call.url.pathname.endsWith('playurl')).url.searchParams.get('cid'), '1002');
  assert.equal(await client.audio({ bvid: BV, page: 2 }), 'https://test.bilivideo.com/aac.m4s');
  assert.equal(new URL(track.embedUrl).searchParams.get('autoplay'), '0');
  assert.equal(new URL(track.embedUrl).searchParams.get('p'), '2');
});

test('deduplicates concurrent resolution and refreshes expired stream URLs on demand', async () => {
  let clock = 1000;
  let streamCalls = 0;
  const { fetcher, calls } = fixture({ audio: () => [{
    codecs: 'mp4a.40.2', bandwidth: 192000,
    baseUrl: `https://test.bilivideo.com/audio-${++streamCalls}.m4s`,
  }] });
  const client = createBilibiliClient({ fetcher, now: () => clock });
  const tracks = await Promise.all([client.resolve(BV), client.resolve(BV)]);
  assert.equal(tracks[0].mode, 'audio');
  assert.equal(calls.length, 2, 'concurrent resolve shares metadata and playurl requests');
  assert.equal(await client.audio({ bvid: BV, page: 1 }), 'https://test.bilivideo.com/audio-1.m4s');
  assert.equal(await client.audio({ bvid: BV, page: 1 }, true), 'https://test.bilivideo.com/audio-2.m4s');
  clock += 1200001;
  assert.equal(await client.audio({ bvid: BV, page: 1 }), 'https://test.bilivideo.com/audio-3.m4s');
  assert.equal(streamCalls, 3);
});

test('AAC tracks with unsupported primary addresses use a validated Bilibili backup', async () => {
  const primary = 'https://edge.mcdn.bilivideo.cn:8082/audio.m4s';
  for (const backupField of ['backupUrl', 'backup_url']) {
    const { fetcher } = fixture({ audio: [
      { codecs: 'ec-3', bandwidth: 400000, baseUrl: 'https://test.bilivideo.com/dolby.m4s' },
      { codecs: 'mp4a.40.2', bandwidth: 192000, baseUrl: primary, [backupField]: [
        'https://other.example/audio.m4s', 'http://mirror.bilivideo.com/audio.m4s',
        'https://mirror.bilivideo.com/audio.m4s', 'https://mirror2.bilivideo.com/audio.m4s',
      ] },
      { codecs: 'mp4a.40.2', bandwidth: 64000, base_url: primary, backup_url: ['https://mirror.bilivideo.com/low.m4s'] },
    ] });
    const client = createBilibiliClient({ fetcher });
    assert.equal((await client.resolve(BV)).mode, 'audio');
    assert.equal(await client.audio({ bvid: BV, page: 1 }), 'https://mirror.bilivideo.com/audio.m4s');
    assert.deepEqual(await client.audioSources({ bvid: BV, page: 1 }), [
      'https://mirror.bilivideo.com/audio.m4s', 'https://mirror2.bilivideo.com/audio.m4s',
    ]);
  }
});

test('audio tracks with no supported address report an address error', async () => {
  const { fetcher } = fixture({ audio: [{
    codecs: 'mp4a.40.2', baseUrl: 'https://edge.bilivideo.cn:8082/audio.m4s',
    backupUrl: ['https://other.example/audio.m4s'],
  }] });
  const client = createBilibiliClient({ fetcher });
  const track = await client.resolve(BV);
  assert.equal(track.audioUrl, null);
  assert.match(track.notice, /音频地址/);
  await assert.rejects(client.audio({ bvid: BV, page: 1 }), { code: 'NO_AUDIO_URL' });
});

test('offers a real embed fallback on network restrictions, with no fake audio URL', async () => {
  const client = createBilibiliClient({ fetcher: async () => { throw new Error('offline'); } });
  const track = await client.resolve(BV);
  assert.equal(track.mode, 'embed');
  assert.equal(track.audioUrl, null);
  assert.match(track.notice, /网络/);
  assert.equal(new URL(track.embedUrl).hostname, 'player.bilibili.com');
  assert.equal(new URL(track.embedUrl).searchParams.get('bvid'), BV);
});

test('deleted videos are rejected while videos lacking an independent track retain metadata', async () => {
  const missing = fixture({ viewCode: -404, metadata: null });
  await assert.rejects(createBilibiliClient({ fetcher: missing.fetcher }).resolve(BV), error => error.status === 404 && error.code === 'VIDEO_NOT_FOUND');
  const noAudio = fixture({ audio: [] });
  const track = await createBilibiliClient({ fetcher: noAudio.fetcher }).resolve(BV);
  assert.equal(track.mode, 'embed');
  assert.equal(track.title, META.title);
  assert.match(track.notice, /独立音轨/);
});

test('videos with restricted background playback use the official player without requesting audio', async () => {
  const { fetcher, calls } = fixture({ metadata: { ...META, rights: { no_background: 1 } } });
  const client = createBilibiliClient({ fetcher });
  const track = await client.resolve(BV);
  assert.equal(track.mode, 'embed');
  assert.equal(track.audioUrl, null);
  assert.match(track.notice, /限制后台播放/);
  await assert.rejects(client.audio({ bvid: BV, page: 1 }), error => error.status === 403 && error.code === 'BACKGROUND_RESTRICTED');
  assert.equal(calls.length, 1, 'the app must not request a standalone audio stream for this video');
  assert.equal(new URL(track.embedUrl).hostname, 'player.bilibili.com');
});

test('media allowlist restricts credentials, ports and deceptive domain suffixes', () => {
  assert.equal(allowedMediaURL('http://a.bilivideo.cn/track.m4s'), 'https://a.bilivideo.cn/track.m4s');
  assert.equal(allowedMediaURL('http://i0.hdslb.com/cover.jpg', 'image'), 'https://i0.hdslb.com/cover.jpg');
  for (const input of [
    'https://bilivideo.com.evil.example/audio.m4s',
    'https://evilbilivideo.com/audio.m4s',
    'https://user:password@a.bilivideo.com/audio.m4s',
    'https://a.bilivideo.com:8443/audio.m4s',
    'file:///tmp/audio.m4s',
  ]) assert.equal(allowedMediaURL(input), null);
  assert.equal(allowedMediaURL('https://a.bilivideo.com/cover.jpg', 'image'), null);
});
