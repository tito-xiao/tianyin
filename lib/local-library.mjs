import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { AppError } from './bilibili.mjs';
import { imageSignature } from './cover-cache.mjs';
import { decodeLrc, parseLyrics } from './local-lyrics.mjs';

export const LOCAL_MUSIC_DIRECTORY = 'D:\\Music';
const AUDIO_TYPES = new Map([
  ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.aac', 'audio/aac'], ['.m4a', 'audio/mp4'],
  ['.flac', 'audio/flac'], ['.ogg', 'audio/ogg'], ['.opus', 'audio/ogg'],
]);
const IMAGE_TYPES = new Map([
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp'],
]);
const PICTURE_TYPES = new Map([['mjpeg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp']]);
const MAX_LYRICS = 512 * 1024;
const MAX_PICTURE = 12 * 1024 * 1024;
const run = promisify(execFile);
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const sortPaths = (a, b) => collator.compare(a, b) || a.localeCompare(b);
const hash = value => createHash('sha256').update(value).digest('hex');
const trackId = rel => `local-${hash(process.platform === 'win32' ? rel.toLowerCase() : rel)}`;
const clean = (value, limit = 500) => typeof value === 'string' ? value.replace(/\0/g, '').trim().slice(0, limit) : '';
const idPattern = /^local-[a-f0-9]{64}$/;
const durationOf = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const signature = info => `${info.size}:${info.mtimeMs}`;
const toolsOptions = { windowsHide: true, timeout: 15000, maxBuffer: 3 * 1024 * 1024 };

function localMissing() {
  return new AppError('找不到这首本地歌曲，请重新扫描曲库。', 404, 'LOCAL_TRACK_MISSING');
}

function isInside(root, filename) {
  const name = relative(root, filename);
  return name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

async function safeFile(root, filename) {
  try {
    const actual = await realpath(filename);
    if (isInside(root, actual) && (await lstat(actual)).isFile()) return actual;
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  }
  throw localMissing();
}

async function readLimited(filename, limit) {
  const file = await open(filename, 'r');
  try {
    const { size } = await file.stat();
    if (size > limit) return null;
    const data = Buffer.alloc(size);
    const { bytesRead } = await file.read(data, 0, size, 0);
    return data.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

function lyricTag(tags) {
  const candidates = Object.entries(tags).filter(([key]) => /^(?:lyrics(?:[-_][\w-]+)?|unsyncedlyrics|unsynced_lyrics|synchronizedlyrics|syncedlyrics|uslt|©lyr|wm\/lyrics)$/i.test(key));
  const values = [...new Set(candidates.map(([, value]) => clean(value, MAX_LYRICS)).filter(Boolean))];
  return values.find(value => /\[\d{1,4}:[0-5]\d/.test(value)) || values[0] || '';
}

function normalizeProbe(data = {}) {
  const audio = data.streams?.find(stream => stream.codec_type === 'audio');
  const tags = { ...audio?.tags, ...data.format?.tags };
  const normalized = Object.fromEntries(Object.entries(tags).map(([key, value]) => [key.toLowerCase(), value]));
  const cover = data.streams?.find(stream => stream.disposition?.attached_pic === 1 && Number.isSafeInteger(stream.index));
  return {
    title: clean(normalized.title), artist: clean(normalized.artist || normalized.album_artist), album: clean(normalized.album),
    duration: durationOf(data.format?.duration), lyrics: lyricTag(tags),
    picture: cover ? { index: cover.index, type: PICTURE_TYPES.get(cover.codec_name) || '' } : null,
  };
}

async function mapFiles(root) {
  const audio = [];
  const warnings = [];
  async function visit(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === root) throw error;
      warnings.push(relative(root, dir));
      return;
    }
    const files = new Map(entries.filter(entry => entry.isFile()).map(entry => [entry.name.toLowerCase(), entry.name]));
    const images = [...files.keys()].filter(name => IMAGE_TYPES.has(extname(name)));
    for (const entry of entries) {
      const pathname = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        // Do not follow junctions or other aliases to a new directory.
        const actual = await realpath(pathname).catch(() => '');
        if (actual && relative(pathname, actual) === '' && isInside(root, actual)) await visit(pathname);
      }
      const ext = extname(entry.name).toLowerCase();
      if (!entry.isFile() || !AUDIO_TYPES.has(ext)) continue;
      audio.push({ pathname, ext, dir, files, images, relativePath: relative(root, pathname) });
    }
  }
  await visit(root);
  audio.sort((a, b) => sortPaths(a.relativePath, b.relativePath));
  return { audio, warnings };
}

function coverSidecar(file, title, album) {
  const stem = basename(file.pathname, extname(file.pathname));
  const candidates = [stem, title, album, 'cover', 'folder', 'front'].filter(Boolean);
  for (const candidate of candidates) {
    const image = file.images.find(name => basename(name, extname(name)) === candidate.toLowerCase());
    if (image) return join(file.dir, file.files.get(image));
  }
  return null;
}

async function scanWithWorkers(items, worker) {
  let cursor = 0;
  const results = [];
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }));
  return results.filter(Boolean);
}

function selectInExplorer(filename) {
  if (process.platform !== 'win32') throw new AppError('打开文件位置需要 Windows 资源管理器。', 501, 'REVEAL_UNAVAILABLE');
  const explorer = join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
  return new Promise((resolve, reject) => {
    // Explorer takes a comma-separated /select argument. The quoted path comes from the index.
    const child = spawn(explorer, [`/select,"${filename}"`], { windowsVerbatimArguments: true, stdio: 'ignore' });
    child.once('error', () => reject(new AppError('无法打开 Windows 资源管理器。', 503, 'REVEAL_UNAVAILABLE')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

export function createLocalLibrary({ directory = LOCAL_MUSIC_DIRECTORY, cacheDirectory, execute = run, selectFile = selectInExplorer } = {}) {
  const cachePath = cacheDirectory && join(cacheDirectory, 'index.json');
  let index;
  let restoring;
  let scanInProgress;
  const conversions = new Map();
  const pictures = new Map();

  async function restoreIndex() {
    if (!cachePath) return;
    try {
      const saved = JSON.parse(await readFile(cachePath, 'utf8'));
      if (!Array.isArray(saved.entries)) return;
      if (saved.version === 1) {
        // The previous format cached audio tags but did not store the track list.
        index = { entries: new Map(saved.entries.map(entry => [entry.id, entry])) };
        return;
      }
      const root = await realpath(directory).catch(() => resolve(directory));
      if (saved.version !== 2 || saved.root !== root) return;
      const entries = saved.entries.map(({ track, fingerprint, tags, sideCover, sideLyrics }) => {
        const filename = join(root, track.folder, track.filename);
        const ext = extname(filename).toLowerCase();
        const rel = relative(root, filename).split(sep).join('/');
        if (!isInside(root, filename) || basename(track.filename) !== track.filename ||
            !AUDIO_TYPES.has(ext) || track.id !== trackId(rel)) throw new Error('无效的本地曲库缓存');
        const inFolder = name => name && name === basename(name) ? join(dirname(filename), name) : null;
        return { id: track.id, root, filename, ext, track, fingerprint, tags,
          sideCover: IMAGE_TYPES.has(extname(sideCover || '').toLowerCase()) ? inFolder(sideCover) : null,
          sideLyrics: extname(sideLyrics || '').toLowerCase() === '.lrc' ? inFolder(sideLyrics) : null };
      });
      const result = { ...saved.status, directory, tracks: entries.map(entry => entry.track) };
      index = { result, entries: new Map(entries.map(entry => [entry.id, entry])) };
    } catch { /* A missing or obsolete cache is rebuilt by the first scan. */ }
  }

  async function probe(filename) {
    const args = ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries',
      'format=duration:format_tags:stream=index,codec_name,codec_type:stream_disposition=attached_pic:stream_tags', '-of', 'json', filename];
    const { stdout } = await execute('ffprobe', args, toolsOptions);
    return normalizeProbe(JSON.parse(stdout));
  }

  async function indexFiles() {
    let root;
    let listing;
    try {
      root = await realpath(directory);
      listing = await mapFiles(root);
    } catch (error) {
      const missing = ['ENOENT', 'ENOTDIR'].includes(error.code);
      throw new AppError(missing ? `找不到音乐文件夹 ${directory}。` : `暂时无法读取音乐文件夹 ${directory}。`, missing ? 404 : 503, 'LOCAL_DIRECTORY_UNAVAILABLE');
    }

    const previous = index?.entries || new Map();
    let canProbe = true;
    if (listing.audio.length) {
      try { await execute('ffprobe', ['-version'], toolsOptions); } catch { canProbe = false; }
    }
    let metadataFailures = 0;
    const entries = await scanWithWorkers(listing.audio, async (file, order) => {
      const info = await lstat(file.pathname).catch(() => null);
      if (!info?.isFile() || info.size === 0) return null;
      const rel = file.relativePath.split(sep).join('/');
      const id = trackId(rel);
      const fingerprint = signature(info);
      const cached = previous.get(id);
      let tags = cached?.fingerprint === fingerprint ? cached.tags : null;
      if (!tags && canProbe) {
        try { tags = await probe(await safeFile(root, file.pathname)); } catch { metadataFailures++; }
      }
      const stem = basename(file.pathname, extname(file.pathname));
      const separator = stem.lastIndexOf(' - ');
      const title = tags?.title || (separator > 0 ? stem.slice(0, separator) : stem);
      const artist = tags?.artist || (separator > 0 ? stem.slice(separator + 3) : '');
      const album = tags?.album || '';
      const sideCover = coverSidecar(file, title, album);
      const sideLyricsName = file.files.get(`${stem.toLowerCase()}.lrc`);
      const sideLyrics = sideLyricsName ? join(file.dir, sideLyricsName) : null;
      const coverInfo = sideCover ? await lstat(sideCover).catch(() => null) : null;
      const coverVersion = hash(`${fingerprint}:${coverInfo?.isFile() ? signature(coverInfo) : ''}`).slice(0, 16);
      const track = {
        id, title, artist, album, duration: tags?.duration || 0, order,
        folder: dirname(rel).replace(/^\.$/, ''), filename: basename(file.pathname),
        format: file.ext.slice(1).toUpperCase(), hasCover: Boolean(tags?.picture || sideCover),
        hasLyrics: Boolean(tags?.lyrics || sideLyrics), coverVersion,
      };
      return { id, track, root, filename: file.pathname, fingerprint, ext: file.ext, tags, sideCover, sideLyrics };
    });
    const status = { metadataAvailable: canProbe, metadataFailures, unreadableFolders: listing.warnings.length };
    const result = { directory, tracks: entries.map(entry => entry.track), ...status };
    if (cachePath) {
      const temp = `${cachePath}.${randomUUID()}.tmp`;
      try {
        await mkdir(cacheDirectory, { recursive: true });
        const saved = entries.map(({ track, fingerprint, tags, sideCover, sideLyrics }) => ({
          track, fingerprint, tags, sideCover: sideCover && basename(sideCover), sideLyrics: sideLyrics && basename(sideLyrics),
        }));
        await writeFile(temp, JSON.stringify({ version: 2, root, status, entries: saved }), { flag: 'wx' });
        await rename(temp, cachePath);
      } catch { /* Audio files remain playable without a metadata cache. */ }
      finally { await unlink(temp).catch(() => {}); }
    }
    index = { result, entries: new Map(entries.map(entry => [entry.id, entry])) };
    return result;
  }

  async function catalog(refresh = false) {
    await (restoring ??= restoreIndex());
    if (index?.result && !refresh) return { ...index.result, cached: true };
    scanInProgress ??= indexFiles().finally(() => { scanInProgress = null; });
    return scanInProgress;
  }

  async function getEntry(id) {
    if (!idPattern.test(id)) throw localMissing();
    if (!index?.result) await catalog();
    const entry = index.entries.get(id);
    if (!entry) throw localMissing();
    return entry;
  }

  async function makeCompatible(entry, filename) {
    if (!cacheDirectory) throw new AppError('暂时无法准备 AAC 音频。', 503, 'LOCAL_AUDIO_UNAVAILABLE');
    const fingerprint = signature(await stat(filename));
    const key = hash(`${entry.id}:${fingerprint}`);
    const target = join(cacheDirectory, `${key}.m4a`);
    if (conversions.has(key)) return conversions.get(key);
    const task = (async () => {
      const existing = await lstat(target).catch(() => null);
      if (existing?.isFile() && existing.size) return target;
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        await mkdir(cacheDirectory, { recursive: true });
        await execute('ffmpeg', ['-v', 'error', '-nostdin', '-n', '-protocol_whitelist', 'file,pipe', '-i', filename,
          '-map', '0:a:0', '-vn', '-c:a', 'copy', '-map_metadata', '-1', '-movflags', '+faststart', '-f', 'ipod', temp],
        { ...toolsOptions, timeout: 120000 });
        await rename(temp, target);
        return target;
      } catch (error) {
        const message = error.code === 'ENOENT' ? '播放 AAC 需要 FFmpeg。' : '暂时无法准备这首 AAC 音频。';
        throw new AppError(message, 503, 'LOCAL_AUDIO_UNAVAILABLE');
      } finally {
        await unlink(temp).catch(() => {});
      }
    })().finally(() => conversions.delete(key));
    conversions.set(key, task);
    return task;
  }

  async function audio(id) {
    const entry = await getEntry(id);
    const filename = await safeFile(entry.root, entry.filename);
    if (entry.ext === '.aac') return { filename: await makeCompatible(entry, filename), contentType: 'audio/mp4' };
    return { filename, contentType: AUDIO_TYPES.get(entry.ext) };
  }

  async function reveal(id) {
    const entry = await getEntry(id);
    await selectFile(await safeFile(entry.root, entry.filename));
  }

  async function cover(id) {
    const entry = await getEntry(id);
    const key = `${id}:${entry.track.coverVersion}`;
    if (pictures.has(key)) return pictures.get(key);
    const task = (async () => {
      const filename = await safeFile(entry.root, entry.filename);
      const picture = entry.tags?.picture;
      if (picture && Number.isSafeInteger(picture.index) && picture.index >= 0) {
        const contentType = picture.type || 'image/png';
        try {
          const { stdout: body } = await execute('ffmpeg', ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', '-i', filename,
            '-map', `0:${picture.index}`, '-frames:v', '1', '-c:v', picture.type ? 'copy' : 'png', '-f', 'image2pipe', 'pipe:1'],
          { ...toolsOptions, maxBuffer: MAX_PICTURE, encoding: 'buffer' });
          if (imageSignature(body, contentType)) return { body, contentType };
        } catch { /* A matching image can still provide a cover. */ }
      }
      if (entry.sideCover) {
        const source = await safeFile(entry.root, entry.sideCover).catch(() => null);
        if (source) {
          const contentType = IMAGE_TYPES.get(extname(source).toLowerCase());
          const body = await readLimited(source, MAX_PICTURE).catch(() => null);
          if (body && imageSignature(body, contentType)) return { body, contentType };
        }
      }
      throw new AppError('这首歌没有可用的封面。', 404, 'LOCAL_COVER_MISSING');
    })().finally(() => pictures.delete(key));
    pictures.set(key, task);
    return task;
  }

  async function lyrics(id) {
    const entry = await getEntry(id);
    await safeFile(entry.root, entry.filename);
    if (entry.sideLyrics) {
      const source = await safeFile(entry.root, entry.sideLyrics).catch(() => null);
      if (source) {
        const bytes = await readLimited(source, MAX_LYRICS).catch(() => null);
        if (bytes) {
          const result = parseLyrics(decodeLrc(bytes), 'lrc');
          if (result.source) return result;
        }
      }
    }
    return parseLyrics(entry.tags?.lyrics || '', 'embedded');
  }

  return { catalog, audio, cover, lyrics, reveal };
}
