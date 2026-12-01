import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const base = new URL(process.env.COVER_BASE_URL || 'http://127.0.0.1:3210');
if (!['127.0.0.1', 'localhost'].includes(base.hostname)) throw new Error('封面缓存仅支持本地播放器服务。');
const catalog = JSON.parse(await readFile(join(root, 'public', 'catalog.json'), 'utf8'));
const tracks = [...new Map(catalog.tracks.map(track => [track.bvid || `av${track.aid}`, track])).values()];
const statusResponse = await fetch(new URL('/api/covers/status', base), { signal: AbortSignal.timeout(10000) });
if (!statusResponse.ok) throw new Error('请先启动更新后的播放器服务。');
const cached = await statusResponse.json();
const ready = new Set((cached.entries || []).filter(entry => entry.status === 'ready').map(entry => entry.id));
const report = { total: tracks.length, cached: 0, downloaded: 0, failed: [], skipped: [], finishedAt: null };
let stopped = false;

for (let index = 0; index < tracks.length; index++) {
  const track = tracks[index];
  const id = track.bvid || `av${track.aid}`;
  if (ready.has(id)) { report.cached++; continue; }
  if (stopped) { report.skipped.push({ id, title: track.title }); continue; }
  const url = new URL('/api/cover', base);
  url.searchParams.set(track.bvid ? 'bvid' : 'aid', track.bvid || track.aid);
  let lastError;
  let success = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        lastError = body.error || `HTTP ${response.status}`;
        if (body.code === 'BILI_RATE_LIMITED' || /限制了访问|请求过于频繁|412|风控/.test(lastError)) stopped = true;
        if (response.status === 404 || response.status === 403 || stopped) break;
        throw new Error(lastError);
      }
      const bytes = await response.arrayBuffer();
      if (!bytes.byteLength || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('未返回有效封面');
      success = true; report.downloaded++; break;
    } catch (error) {
      lastError = error.message;
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
  if (!success) {
    report.failed.push({ id, title: track.title, reason: lastError });
    console.log(`封面不可用：${track.title} (${id}) · ${lastError}`);
  }
  const processed = report.cached + report.downloaded + report.failed.length;
  if (processed % 25 === 0 || index === tracks.length - 1 || stopped) {
    console.log(`进度 ${processed}/${tracks.length}：已有 ${report.cached}，新增 ${report.downloaded}，失败 ${report.failed.length}${stopped ? '；平台限制，停止后续请求' : ''}`);
  }
  if (!stopped) await new Promise(resolve => setTimeout(resolve, 200));
}

report.finishedAt = new Date().toISOString();
await mkdir(join(root, 'cache'), { recursive: true });
await writeFile(join(root, 'cache', 'covers-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ total: report.total, ready: report.cached + report.downloaded, downloaded: report.downloaded, failed: report.failed.length, skipped: report.skipped.length }));
if (report.skipped.length) process.exitCode = 2;
