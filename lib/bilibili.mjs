const BVID = /^BV[0-9a-zA-Z]{10}$/;
const VIDEO_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 'player.bilibili.com']);
const SHORT_HOSTS = new Set(['b23.tv', 'www.b23.tv', 'bili2233.cn', 'www.bili2233.cn']);
export const BILI_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
  Origin: 'https://www.bilibili.com',
};

export class AppError extends Error {
  constructor(message, status = 400, code = 'INVALID_INPUT') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function pageNumber(value = '1') {
  if (!/^\d{1,5}$/.test(String(value)) || Number(value) < 1 || Number(value) > 10000) {
    throw new AppError('分 P 序号需要是 1 到 10000 之间的整数。');
  }
  return Number(value);
}

function safeLink(value) {
  let url;
  try { url = new URL(value); } catch { throw new AppError('请输入有效的哔哩哔哩视频网址或 BV / av 号。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      (!VIDEO_HOSTS.has(url.hostname) && !SHORT_HOSTS.has(url.hostname))) {
    throw new AppError('仅支持 bilibili.com 视频链接和 b23.tv 分享短链接。');
  }
  url.protocol = 'https:';
  return url;
}

export async function parseInput(input, { fetcher = fetch, page } = {}) {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096) {
    throw new AppError('请粘贴一个哔哩哔哩视频链接。');
  }
  const text = input.trim();
  const rawBV = /^bv[0-9a-zA-Z]{10}$/i.test(text) ? `BV${text.slice(2)}` : null;
  const rawAV = /^av([1-9]\d{0,15})$/i.exec(text);
  if (rawBV) return { bvid: rawBV, page: pageNumber(page ?? 1) };
  if (rawAV) return { aid: rawAV[1], page: pageNumber(page ?? 1) };
  const link = text.match(/https?:\/\/[^\s<>"“”]+/i)?.[0]?.replace(/[)\]）】。，,！!？?；;]+$/, '') ??
    (/^(?:(?:www\.|m\.)?bilibili\.com\/|(?:www\.)?b23\.tv\/)/i.test(text) ? `https://${text}` : null);
  if (!link) throw new AppError('未找到 B 站视频链接，请输入完整网址、BV 号或 av 号。');
  let url = safeLink(link);
  let redirects = 0;
  while (SHORT_HOSTS.has(url.hostname)) {
    if (++redirects > 5) throw new AppError('短链接跳转次数过多，请粘贴完整视频网址。');
    let response;
    try {
      response = await fetcher(url, { headers: BILI_HEADERS, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    } catch { throw new AppError('暂时无法展开短链接，请检查网络或粘贴完整的 BV 视频链接。', 502, 'SHORT_LINK_FAILED'); }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      throw new AppError('短链接没有指向可用视频，请粘贴完整视频网址。');
    }
    url = safeLink(new URL(location, url).href);
  }
  const id = /^\/video\/(BV[0-9a-zA-Z]{10}|av[1-9]\d{0,15})(?:\/|$)/i.exec(url.pathname)?.[1];
  const bvidParam = url.hostname === 'player.bilibili.com' ? url.searchParams.get('bvid') : null;
  const aidParam = url.hostname === 'player.bilibili.com' ? url.searchParams.get('aid') : null;
  const bvid = id && /^bv/i.test(id) ? `BV${id.slice(2)}` : bvidParam;
  const aid = id && /^av/i.test(id) ? id.slice(2) : aidParam;
  if (bvid && !BVID.test(bvid)) throw new AppError('BV 号格式不正确。');
  if (!bvid && (!aid || !/^[1-9]\d{0,15}$/.test(aid))) {
    throw new AppError('这个链接不是普通视频网址。请使用 bilibili.com/video/BV… 格式。');
  }
  return { ...(bvid ? { bvid } : { aid }), page: pageNumber(page ?? url.searchParams.get('p') ?? 1) };
}

export function allowedMediaURL(value, kind = 'audio') {
  let url;
  try { url = new URL(value); } catch { return null; }
  const suffixes = kind === 'image' ? ['hdslb.com'] : ['bilivideo.com', 'bilivideo.cn', 'bilivideo.net', 'hdslb.com'];
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      !suffixes.some(suffix => url.hostname === suffix || url.hostname.endsWith(`.${suffix}`))) return null;
  url.protocol = 'https:';
  return url.href;
}

function boundedSet(map, key, value) {
  if (map.size >= 100) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function createBilibiliClient({ fetcher = fetch, now = Date.now } = {}) {
  const metaCache = new Map();
  const streamCache = new Map();
  const pending = new Map();

  async function api(path, params) {
    const url = new URL(path, 'https://api.bilibili.com');
    url.search = new URLSearchParams(params).toString();
    let response;
    try { response = await fetcher(url, { headers: BILI_HEADERS, redirect: 'error', signal: AbortSignal.timeout(12000) }); }
    catch { throw new AppError('无法连接哔哩哔哩，请检查网络连接。', 502, 'BILI_NETWORK'); }
    if (!response.ok) {
      await response.body?.cancel();
      throw new AppError(response.status === 412 ? 'B 站暂时限制了访问，请稍后重试或使用官方播放器。' : 'B 站暂时没有响应，请稍后重试。', 502, 'BILI_UNAVAILABLE');
    }
    let data;
    try { data = await response.json(); } catch { throw new AppError('B 站返回了无法识别的数据。', 502, 'BILI_UNAVAILABLE'); }
    if (data.code !== 0 || !data.data) {
      if (data.code === -404 || data.code === 62002) throw new AppError('视频不存在或已被删除，请换一个链接。', 404, 'VIDEO_NOT_FOUND');
      throw new AppError('这个视频暂时无法直接播放，可能需要登录或受到访问限制。', 502, 'BILI_RESTRICTED');
    }
    return data.data;
  }

  async function metadata(identity) {
    const key = identity.bvid || `av${identity.aid}`;
    const cached = metaCache.get(key);
    if (cached && cached.expires > now()) return cached.data;
    if (pending.has(`meta:${key}`)) return pending.get(`meta:${key}`);
    const task = api('/x/web-interface/view', identity.bvid ? { bvid: identity.bvid } : { aid: identity.aid })
      .then(data => {
        boundedSet(metaCache, key, { data, expires: now() + 600000 });
        boundedSet(metaCache, data.bvid, { data, expires: now() + 600000 });
        return data;
      }).finally(() => pending.delete(`meta:${key}`));
    pending.set(`meta:${key}`, task);
    return task;
  }

  async function stream(bvid, cid, refresh = false) {
    const key = `${bvid}:${cid}`;
    const cached = streamCache.get(key);
    if (!refresh && cached && cached.expires > now()) return cached.urls;
    if (pending.has(`stream:${key}`)) return pending.get(`stream:${key}`);
    const task = (async () => {
      const data = await api('/x/player/playurl', { bvid, cid: String(cid), fnval: '16', fnver: '0', fourk: '0', qn: '16' });
      const tracks = (data.dash?.audio || [])
        .filter(track => track && (!track.codecs || track.codecs.startsWith('mp4a')))
        .sort((a, b) => b.bandwidth - a.bandwidth);
      if (!tracks.length) throw new AppError('B 站这次未返回天音支持的独立音轨，可使用官方播放器收听。', 502, 'NO_AUDIO');
      for (const track of tracks) {
        const candidates = [track.baseUrl, track.base_url].concat(track.backupUrl || [], track.backup_url || []);
        const urls = [...new Set(candidates.map(candidate => allowedMediaURL(candidate)).filter(Boolean))];
        if (urls.length) {
          // Byte offsets used for seeking apply only to mirrors of this encoding.
          boundedSet(streamCache, key, { urls, expires: now() + 1200000 });
          return urls;
        }
      }
      throw new AppError('已找到音轨，但 B 站返回的音频地址均不受支持。请重试或使用官方播放器。', 502, 'NO_AUDIO_URL');
    })().finally(() => pending.delete(`stream:${key}`));
    pending.set(`stream:${key}`, task);
    return task;
  }

  async function resolve(input, options = {}) {
    const identity = await parseInput(input, { fetcher, page: options.page });
    let meta;
    let notice;
    try { meta = await metadata(identity); }
    catch (error) {
      if (error.code === 'VIDEO_NOT_FOUND') throw error;
      notice = `${error.message} 你可以尝试官方播放器。`;
    }
    const bvid = meta?.bvid || identity.bvid;
    const aid = meta?.aid || (identity.aid ? Number(identity.aid) : undefined);
    const pages = meta?.pages?.map(p => ({ page: p.page, cid: p.cid, title: p.part, duration: p.duration })) || [];
    if (pages.length && !pages.some(p => p.page === identity.page)) throw new AppError(`这个视频只有 ${pages.length} 个分 P。`);
    const part = pages.find(p => p.page === identity.page);
    const cid = part?.cid || meta?.cid;
    const idQuery = bvid ? { bvid } : { aid: String(aid) };
    const embed = new URL('https://player.bilibili.com/player.html');
    embed.search = new URLSearchParams({ ...idQuery, p: String(identity.page), autoplay: '0', danmaku: '0', muted: '0' });
    let mode = 'embed';
    if (meta?.rights?.no_background === 1) {
      notice = '该视频限制后台播放，请使用官方播放器。';
    } else if (meta && cid) {
      try { await stream(meta.bvid, cid); mode = 'audio'; }
      catch (error) { notice = error.message; }
    }
    return {
      bvid, aid, title: meta?.title || `哔哩哔哩视频 · ${bvid || `av${aid}`}`,
      artist: meta?.owner?.name || '哔哩哔哩',
      cover: meta?.pic ? `/api/cover?bvid=${encodeURIComponent(meta.bvid)}` : '',
      duration: part?.duration || meta?.duration || 0,
      page: identity.page, pages, partTitle: part?.title || '',
      sourceUrl: `https://www.bilibili.com/video/${bvid || `av${aid}`}/?p=${identity.page}`,
      mode, audioUrl: mode === 'audio' ? `/api/audio?bvid=${encodeURIComponent(meta.bvid)}&page=${identity.page}` : null,
      embedUrl: embed.href, ...(notice ? { notice } : {}),
    };
  }

  async function audioSources(identity, refresh = false) {
    const meta = await metadata(identity);
    if (meta.rights?.no_background === 1) {
      throw new AppError('该视频限制后台播放，请使用官方播放器。', 403, 'BACKGROUND_RESTRICTED');
    }
    const part = meta.pages?.find(p => p.page === identity.page);
    if (!part) throw new AppError('该分 P 不存在。', 404);
    return stream(meta.bvid, part.cid, refresh);
  }

  async function audio(identity, refresh = false) {
    const [first] = await audioSources(identity, refresh);
    return first;
  }

  async function cover(identity) {
    const meta = await metadata(identity);
    const url = allowedMediaURL(meta.pic, 'image');
    if (!url) throw new AppError('暂无封面。', 404);
    return url;
  }

  return { resolve, audio, audioSources, cover };
}
