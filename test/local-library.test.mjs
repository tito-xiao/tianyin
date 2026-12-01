import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createLocalLibrary } from '../lib/local-library.mjs';
import { decodeLrc, parseLyrics } from '../lib/local-lyrics.mjs';
import { createApp } from '../server.mjs';

test('lyrics use timestamp groups and offset, and keep untimed text readable', () => {
  const lyric = '[ti:样本]\n[offset:150]\n[00:05.25][00:06.2]第二句\n[00:01.00]第一句\n[00:05.25]翻译';
  assert.deepEqual(parseLyrics(lyric, 'lrc'), {
    source: 'lrc', text: '', lines: [
      { time: .85, text: '第一句' }, { time: 5.1, text: '第二句\n翻译' }, { time: 6.05, text: '第二句' },
    ],
  });
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('首行\r\n\r\n次行', 'utf16le')]);
  assert.deepEqual(parseLyrics(decodeLrc(utf16), 'embedded'), { source: 'embedded', text: '首行\n\n次行', lines: [] });
  assert.deepEqual(parseLyrics('[ti:没有歌词]', 'lrc'), { source: '', text: '', lines: [] });
});

async function fixture(t, { ext = 'MP3', selectFile } = {}) {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'tianyin-local-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(dir)), parent);
    assert.match(basename(dir), /^tianyin-local-/);
    await rm(dir, { recursive: true, force: true });
  });
  const music = join(dir, 'music');
  const album = join(music, '专辑');
  await mkdir(album, { recursive: true });
  const song = join(album, `文件曲名 - 文件歌手.${ext}`);
  const image = Buffer.from([255, 216, 255, 224, 0]);
  const audio = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);
  await Promise.all([
    writeFile(song, audio), writeFile(join(album, 'cover.jpg'), image),
    writeFile(join(album, '文件曲名 - 文件歌手.LRC'), '[00:01]同名歌词'),
    writeFile(join(album, '说明.txt'), '非音乐文件'),
  ]);
  const execute = async (command, args) => {
    assert.equal(command, 'ffprobe');
    if (args[0] === '-version') return { stdout: 'ffprobe' };
    assert.equal(args.at(-1), song);
    return { stdout: JSON.stringify({ format: { duration: '42.5', tags: {
      title: '标签曲名', artist: '标签歌手', album: '标签专辑', 'lyrics-zho': '内嵌歌词',
    } } }) };
  };
  return { dir, music, album, song, image, audio, library: createLocalLibrary({ directory: music, execute, selectFile }) };
}

test('local APIs list nested tracks, inherit tags and read cover, lyrics and seek bytes', async t => {
  const { library, audio, image, song } = await fixture(t);
  const server = createApp({ localLibrary: library, client: {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const api = `http://127.0.0.1:${server.address().port}/api/local`;
  const response = await fetch(`${api}/library`);
  assert.equal(response.status, 200);
  const { tracks } = await response.json();
  assert.equal(tracks.length, 1);
  const [track] = tracks;
  assert.deepEqual([track.title, track.artist, track.album, track.folder, track.duration], ['标签曲名', '标签歌手', '标签专辑', '专辑', 42.5]);
  assert.match(track.id, /^local-[a-f0-9]{64}$/);
  assert.equal(track.hasCover, true);
  assert.equal(track.hasLyrics, true);
  assert.doesNotMatch(JSON.stringify(track), /内嵌歌词/);
  const query = `?id=${track.id}`;
  const cover = await fetch(`${api}/cover${query}`);
  assert.equal(cover.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await cover.arrayBuffer()), image);
  const lyricsResponse = await fetch(`${api}/lyrics${query}`);
  assert.deepEqual(await lyricsResponse.json(), { source: 'lrc', lines: [{ time: 1, text: '同名歌词' }], text: '' });
  const partial = await fetch(`${api}/audio${query}`, { headers: { Range: 'bytes=-3' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-type'), 'audio/mpeg');
  assert.equal(partial.headers.get('content-range'), 'bytes 5-7/8');
  assert.equal(partial.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), audio.subarray(5));
  const beyond = await fetch(`${api}/audio${query}`, { headers: { Range: 'bytes=100-' } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get('content-range'), 'bytes */8');
  await beyond.arrayBuffer();
  const head = await fetch(`${api}/audio${query}`, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '8');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const foreign = await fetch(`${api}/lyrics${query}`, { headers: { Origin: 'https://outside.example' } });
  assert.equal(foreign.status, 403);
  await foreign.arrayBuffer();
  const unknown = await fetch(`${api}/audio?id=${encodeURIComponent(song)}`);
  assert.equal(unknown.status, 404);
  await unknown.arrayBuffer();
});

test('cached local IDs cannot read through a replaced folder and rescanning skips junctions', async t => {
  const { dir, album, song, audio, library } = await fixture(t);
  const { tracks: [track] } = await library.catalog();
  const outside = join(dir, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, basename(song)), audio);
  await rename(album, join(dir, 'old-album'));
  await symlink(outside, album, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(library.audio(track.id), { code: 'LOCAL_TRACK_MISSING' });
  await assert.rejects(library.reveal(track.id), { code: 'LOCAL_TRACK_MISSING' });
  assert.deepEqual((await library.catalog(true)).tracks, []);
});

test('startup serves playable cached tracks during a shared scan and refreshes changed files', async t => {
  const { dir, music, album, song, image } = await fixture(t);
  const options = { directory: music, cacheDirectory: join(dir, 'cache') };
  let suffix = '';
  let gate;
  const started = Promise.withResolvers();
  const probes = [];
  const execute = async (_exe, args) => {
    if (args[0] === '-version') return { stdout: 'ffprobe' };
    const name = basename(args.at(-1));
    probes.push(name);
    if (gate) { started.resolve(); await gate.promise; }
    return { stdout: JSON.stringify({ format: { tags: { title: name + suffix } } }) };
  };
  const oldName = join(album, '旧文件.mp3');
  await writeFile(oldName, 'old');
  const first = await createLocalLibrary({ ...options, execute }).catalog();
  const kept = first.tracks.find(track => track.filename === basename(song));
  const removed = first.tracks.find(track => track.filename === basename(oldName));
  await rename(oldName, join(album, '改名.mp3'));
  await writeFile(join(album, '新增.mp3'), 'new');
  await writeFile(song, 'changed contents');
  suffix = ' 已修改';
  probes.length = 0;
  gate = Promise.withResolvers();
  const restarted = createLocalLibrary({ ...options, execute });
  const cached = await restarted.catalog();
  assert.equal(cached.cached, true);
  assert.deepEqual(cached.tracks, first.tracks);
  assert.deepEqual(probes, []);
  const refresh = Promise.all([restarted.catalog(true), restarted.catalog(true)]);
  try {
    await started.promise;
    assert.deepEqual((await restarted.catalog()).tracks, first.tracks);
    assert.equal((await restarted.audio(kept.id)).filename, song);
    assert.deepEqual((await restarted.cover(kept.id)).body, image);
    assert.equal((await restarted.lyrics(kept.id)).source, 'lrc');
  } finally { gate.resolve(); }
  const [updated, same] = await refresh;
  assert.deepEqual(updated.tracks, same.tracks);
  assert.equal(probes.length, 3, 'concurrent refresh requests share the same scan');
  assert.deepEqual(updated.tracks.map(track => track.filename).sort(), [basename(song), '改名.mp3', '新增.mp3'].sort());
  assert(updated.tracks.every(track => track.title.endsWith(suffix)));
  await assert.rejects(restarted.audio(removed.id), { code: 'LOCAL_TRACK_MISSING' });
});

test('only a same-origin POST reveals an indexed song and AAC reveals the original file', async t => {
  const selected = [];
  const { library, song } = await fixture(t, { ext: 'AAC', selectFile: path => selected.push(path) });
  const { tracks: [track] } = await library.catalog();
  const server = createApp({ localLibrary: library, client: {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const endpoint = `${origin}/api/local/reveal?id=`;
  const post = { method: 'POST', headers: { Origin: origin } };
  for (const method of ['GET', 'HEAD']) {
    const response = await fetch(endpoint + track.id, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  }
  assert.equal((await fetch(endpoint + track.id, { method: 'POST' })).status, 403);
  assert.equal((await fetch(endpoint + track.id, { method: 'POST', headers: { Origin: 'https://outside.example' } })).status, 403);
  assert.equal((await fetch(endpoint + encodeURIComponent(song), post)).status, 404);
  assert.deepEqual(selected, []);
  assert.deepEqual(await (await fetch(endpoint + track.id, post)).json(), { ok: true });
  assert.deepEqual(selected, [song]);
  await rename(song, song + '.moved');
  assert.equal((await fetch(endpoint + track.id, post)).status, 404);
  assert.deepEqual(selected, [song]);
});
