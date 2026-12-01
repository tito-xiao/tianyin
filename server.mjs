import http from 'node:http';
import { open, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, extname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { AppError, BILI_HEADERS, allowedMediaURL, createBilibiliClient, parseInput } from './lib/bilibili.mjs';
import { createCoverCache } from './lib/cover-cache.mjs';
import { createLocalLibrary } from './lib/local-library.mjs';
import { createWorkbookCatalog } from './lib/workbook-catalog.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = resolve(ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function mediaFetch(input, kind, signal, range) {
  let url = input;
  for (let count = 0; count <= 4; count++) {
    if (!allowedMediaURL(url, kind)) throw new AppError('媒体地址不受支持。', 502);
    const headerController = new AbortController();
    const timer = setTimeout(() => headerController.abort(), 15000);
    let response;
    try {
      response = await fetch(url, {
        headers: { ...BILI_HEADERS, ...(range ? { Range: range } : {}) },
        signal: AbortSignal.any([signal, headerController.signal]), redirect: 'manual',
      });
    } finally { clearTimeout(timer); }
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) break;
    url = new URL(location, url).href;
  }
  throw new AppError('媒体连接暂时不可用。', 502);
}

function audioByteRange(header, size) {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const [, first, last] = match;
  const a = Number(first), b = Number(last);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  if (!first) return b > 0 ? { start: Math.max(0, size - b), end: size - 1 } : null;
  const end = last ? Math.min(b, size - 1) : size - 1;
  return a <= end ? { start: a, end } : null;
}

async function serveLocalAudio(req, res, library, id) {
  const { filename, contentType } = await library.audio(id);
  if (res.destroyed) return;
  let file;
  try {
    file = await open(filename, 'r');
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw new AppError('无法读取这首本地歌曲，请重新扫描曲库。', 404, 'LOCAL_TRACK_MISSING');
    throw error;
  }
  try {
    const { size } = await file.stat();
    const range = audioByteRange(req.headers.range, size);
    res.setHeader('Accept-Ranges', 'bytes');
    if (!range) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return json(res, 416, { error: '音频范围无效。' });
    }
    const { start, end } = range;
    const headers = {
      'Content-Type': contentType, 'Content-Length': end - start + 1, 'Cache-Control': 'no-store',
    };
    if (req.headers.range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(req.headers.range ? 206 : 200, headers);
    if (req.method === 'HEAD' || !size) return res.end();
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res);
  } finally {
    await file.close();
  }
}

export function createApp(options = {}) {
  const { client = createBilibiliClient(), mediaFetcher = mediaFetch } = options;
  const getAudioSources = client.audioSources?.bind(client) || (async (...args) => [await client.audio(...args)]);
  const localLibrary = options.localLibrary || createLocalLibrary({ cacheDirectory: resolve(ROOT, 'cache', 'local-library') });
  const workbookCatalog = options.workbookCatalog || createWorkbookCatalog({ root: ROOT });
  const coverCache = options.coverCache || createCoverCache({
    directory: options.coverDirectory !== undefined ? options.coverDirectory : options.client || options.mediaFetcher ? null : resolve(ROOT, 'cache', 'covers'),
    client, mediaFetcher, intervalMs: options.coverIntervalMs ?? 800,
  });

  async function fetchAudio(identity, range, signal, refresh = false) {
    const sources = refresh ? await getAudioSources(identity, true) : await getAudioSources(identity);
    let expired = false;
    for (const source of sources) {
      signal.throwIfAborted();
      let response;
      try {
        response = await mediaFetcher(source, 'audio', signal, range);
      } catch (error) {
        if (signal.aborted) throw error;
        continue;
      }
      if (response.status === 416 || (response.ok && response.body)) return response;
      if ([401, 403, 410].includes(response.status)) expired = true;
      await response.body?.cancel();
    }
    if (expired && !refresh) return fetchAudio(identity, range, signal, true);
    throw new AppError('暂时连不上 B 站的音频服务器。请稍后重试或使用官方播放器。', 502, 'MEDIA_UNAVAILABLE');
  }

  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Local-only service: prevent unrelated web pages from reading or invoking its APIs.
    const host = req.headers.host?.split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host)) return json(res, 403, { error: '仅允许本机访问。' });
    if (req.headers.origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`].includes(req.headers.origin)) {
      return json(res, 403, { error: '请求来源不受支持。' });
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: '不支持跨站请求。' });
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const reveal = url.pathname === '/api/local/reveal';
      const refreshCatalog = url.pathname === '/api/catalog/refresh';
      const methods = reveal || refreshCatalog ? ['POST'] : ['GET', 'HEAD'];
      if (!methods.includes(req.method)) {
        res.setHeader('Allow', methods.join(', '));
        return json(res, 405, { error: '不支持此请求方式。' });
      }
      if (url.pathname === '/api/health') return json(res, 200, { ok: true, name: '天音', version: '1.0.0' });
      if (refreshCatalog) {
        if (req.headers.origin !== url.origin) return json(res, 403, { error: '请在天音中更新在线曲库。' });
        return json(res, 200, await workbookCatalog.refresh());
      }
      if (url.pathname.startsWith('/api/local/')) {
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        const id = url.searchParams.get('id') || '';
        if (reveal) {
          if (req.headers.origin !== url.origin) return json(res, 403, { error: '请在天音中打开文件位置。' });
          await localLibrary.reveal(id);
          return json(res, 200, { ok: true });
        }
        if (url.pathname === '/api/local/library') return json(res, 200, await localLibrary.catalog(url.searchParams.get('refresh') === '1'));
        if (url.pathname === '/api/local/lyrics') return json(res, 200, await localLibrary.lyrics(id));
        if (url.pathname === '/api/local/audio') return await serveLocalAudio(req, res, localLibrary, id);
        if (url.pathname === '/api/local/cover') {
          const { body, contentType } = await localLibrary.cover(id);
          if (res.destroyed) return;
          res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': body.length, 'Cache-Control': 'private, max-age=3600' });
          res.end(req.method === 'HEAD' ? undefined : body);
          return;
        }
      }
      if (url.pathname === '/api/resolve') {
        return json(res, 200, await client.resolve(url.searchParams.get('url'), { page: url.searchParams.get('page') ?? undefined }));
      }
      if (url.pathname === '/api/covers/status') return json(res, 200, await coverCache.stats());
      if (url.pathname === '/api/cover') {
        const input = url.searchParams.get('bvid') || (url.searchParams.has('aid') ? `av${url.searchParams.get('aid')}` : url.searchParams.get('id')) || '';
        const identity = await parseInput(input);
        const cover = await coverCache.get(identity);
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': cover.contentType, 'Content-Length': cover.body.length, 'Cache-Control': 'private, max-age=86400', 'X-Cover-Cache': cover.fromCache ? 'HIT' : 'MISS' });
        res.end(req.method === 'HEAD' ? undefined : cover.body);
        return;
      }
      if (url.pathname === '/api/audio') {
        const identity = await parseInput(url.searchParams.get('bvid') || '', { page: url.searchParams.get('page') ?? 1 });
        const range = req.headers.range;
        if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new AppError('不支持该范围请求。', 416);
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const upstream = await fetchAudio(identity, range, controller.signal);
        if (upstream.status === 416) {
          const contentRange = upstream.headers.get('content-range');
          if (contentRange) res.setHeader('Content-Range', contentRange);
          await upstream.body?.cancel();
          return json(res, 416, { error: '音频范围无效。' });
        }
        const headers = {
          'Content-Type': 'audio/mp4',
          'Cache-Control': 'no-store',
        };
        for (const key of ['content-length', 'content-range', 'accept-ranges']) {
          if (upstream.headers.has(key)) headers[key] = upstream.headers.get(key);
        }
        res.writeHead(upstream.status, headers);
        if (req.method === 'HEAD') { await upstream.body.cancel(); res.end(); return; }
        await pipeline(Readable.fromWeb(upstream.body), res);
        return;
      }
      if (url.pathname.startsWith('/api/')) throw new AppError('接口不存在。', 404);
      let path;
      try { path = decodeURIComponent(url.pathname); } catch { throw new AppError('网址格式不正确。'); }
      const file = resolve(PUBLIC, `.${path === '/' ? '/index.html' : path}`);
      if (!file.startsWith(`${PUBLIC}${sep}`)) throw new AppError('文件不存在。', 404);
      let body;
      try { body = await readFile(file); } catch { throw new AppError('文件不存在。', 404); }
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; frame-src https://player.bilibili.com; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      json(res, error instanceof AppError ? error.status : 502, {
        error: error instanceof AppError ? error.message : '连接暂时中断，请稍后重试。',
        code: error.code || 'SERVER_ERROR',
      });
    }
  });
}

export function openBrowser(url, { platform = process.platform, spawnProcess = spawn, reportError = console.error } = {}) {
  // This opener is only for the local player; never interpolate an arbitrary URL into cmd.
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(url)) return Promise.reject(new Error('不支持的本地播放器地址。'));
  const command = platform === 'win32' ? 'cmd.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'win32' ? ['/d', '/s', '/c', 'start', '""', url] : [url];
  return new Promise(resolve => {
    let finished = false;
    const finish = success => {
      if (finished) return;
      finished = true;
      if (!success) reportError(`未能自动打开浏览器，请手动打开：${url}`);
      resolve(success);
    };
    try {
      const child = spawnProcess(command, args, { stdio: 'ignore', windowsHide: true, ...(platform === 'win32' ? { windowsVerbatimArguments: true } : {}) });
      child.once('error', () => finish(false));
      child.once('exit', code => finish(code === 0));
    } catch { finish(false); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT || 3210);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是有效端口号。');
  const server = createApp();
  server.on('error', async error => {
    if (error.code === 'EADDRINUSE') {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
        if ((await response.json()).name === '天音') {
          console.log(`天音已在运行：http://127.0.0.1:${port}`);
          if (process.argv.includes('--open') && !await openBrowser(`http://127.0.0.1:${port}`)) process.exitCode = 1;
          return;
        }
      } catch {}
      console.error(`端口 ${port} 已被其他程序占用，请设置 PORT 后重试。`);
    } else console.error(`启动失败：${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', async () => {
    const url = `http://127.0.0.1:${port}`;
    console.log(`\n  天音\n  ${url}\n\n  粘贴哔哩哔哩链接，开始听歌。按 Ctrl+C 停止服务。\n`);
    if (process.argv.includes('--open')) await openBrowser(url);
  });
}
