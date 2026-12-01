const clean = (value, max = 2000) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const strings = value => [...new Set((Array.isArray(value) ? value : []).map(v => clean(String(v))).filter(Boolean))];
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const isYearSheet = value => /^\d{4}$/.test(String(value)) && Number(value) >= 2012 && Number(value) <= 2026;

export function coverURL(track) {
  if (/^BV[0-9A-Za-z]{10}$/.test(track?.bvid)) return `/api/cover?bvid=${track.bvid}`;
  if (Number.isSafeInteger(track?.aid) && track.aid > 0) return `/api/cover?aid=${track.aid}`;
  return '';
}

export function normalizeCatalog(value) {
  if (!value || typeof value !== 'object' || !clean(value.songTitle)) return null;
  const entries = Array.isArray(value.entries) ? value.entries.filter(v => v && typeof v.sheet === 'string' && Number.isInteger(v.row)) : [];
  const collections = strings(value.collections);
  const singers = strings(value.singers);
  // The user identifies the year worksheets as Luo Tianyi songs. Keep the
  // original Excel fields intact and apply the rule to older saved libraries too.
  const fromYearSheet = [...(value.sheetYears || []), ...collections, ...entries.map(entry => entry.sheet)].some(isYearSheet);
  if (fromYearSheet && !singers.some(singer => singer.includes('洛天依'))) singers.push('洛天依');
  return {
    ...value,
    songTitle: clean(value.songTitle),
    authors: strings(value.authors), voicebanks: strings(value.voicebanks), singers,
    dates: strings(value.dates), years: strings([...(value.years || []), ...(value.sheetYears || [])]).filter(v => /^\d{4}$/.test(v)),
    collections, series: strings(value.series),
    originalArtists: strings(value.originalArtists), originalUrls: strings(value.originalUrls),
    notes: strings(value.notes), fileFlags: strings(value.fileFlags), aliases: strings(value.aliases),
    entries,
  };
}

export function mergeTrack(previous, incoming) {
  const catalog = normalizeCatalog(incoming.catalog) || normalizeCatalog(previous?.catalog);
  const merged = { ...previous, ...incoming, catalog };
  merged.addedAt = previous?.addedAt ?? incoming.addedAt;
  merged.uploader = incoming.catalog ? incoming.uploader || previous?.uploader || '' : incoming.uploader || incoming.artist || previous?.uploader || '';
  merged.videoTitle = incoming.catalog ? incoming.videoTitle || previous?.videoTitle || '' : incoming.videoTitle || incoming.title || previous?.videoTitle || '';
  if (catalog) {
    merged.title = catalog.songTitle;
    merged.artist = catalog.authors.join(' / ') || catalog.singers.join(' / ') || '作者未注明';
  }
  return merged;
}

export function trackBanks(track) {
  return strings(track.catalog?.voicebanks);
}

export function trackSingers(track) {
  return strings(track.catalog?.singers);
}

export function folderCategory(folder) {
  return (folder || '.').split(/[\\/]/, 1)[0];
}

export function fieldValues(track, field) {
  if (field === 'category') return [folderCategory(track.folder)];
  if (field === 'folder') return [track.folder || '.'];
  if (field === 'album') return track.album ? [track.album] : [];
  if (field === 'bank') return trackBanks(track);
  // Preserve the source duet/group wording for display, but let each named
  // singer participate in the same facet/filter counts as a solo singer.
  if (field === 'singer') return strings(trackSingers(track).flatMap(singers => singers
    .replace(/(?<=\p{Script=Han})[xX](?=\p{Script=Han})/gu, '、')
    .split(/[、&＆/／×]/u)));
  if (field === 'author') return track.catalog?.authors || [];
  if (field === 'year') return track.catalog?.years || [];
  if (field === 'collection') return track.catalog?.collections || [];
  return [];
}

export function facets(tracks, field) {
  const counts = new Map();
  for (const track of tracks) for (const value of new Set(fieldValues(track, field))) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts].sort(([a], [b]) => field === 'year' ? Number(b) - Number(a) : collator.compare(a, b));
}

export function filterTracks(tracks, { query = '', year = '', bank = '', singer = '', author = '', collection = '', category = '', folder = '', album = '', sort = 'source' } = {}) {
  const filters = Object.entries({ year, bank, singer, author, collection, category, folder, album }).filter(([, value]) => value);
  let list = tracks.filter(track => {
    for (const [field, selected] of filters) {
      const values = fieldValues(track, field);
      const missing = selected === '__none' && ['year', 'bank', 'singer', 'author', 'collection'].includes(field);
      if (missing ? values.length > 0 : !values.includes(selected)) return false;
    }
    if (query.trim()) {
      const c = track.catalog;
      const haystack = [track.title, track.artist, track.uploader, track.bvid, track.aid, track.partTitle, track.videoTitle, track.album, track.folder, track.filename,
        ...(c ? [...c.authors, ...c.voicebanks, ...c.singers, ...c.dates, ...c.collections, ...c.series, ...c.originalArtists, ...c.notes, ...c.aliases] : []),
      ].join(' ').normalize('NFKC').toLocaleLowerCase();
      if (!query.normalize('NFKC').toLocaleLowerCase().trim().split(/\s+/).every(word => haystack.includes(word))) return false;
    }
    return true;
  });
  const order = track => Number.isFinite(track.catalog?.sourceIndex) ? track.catalog.sourceIndex : Number.MAX_SAFE_INTEGER;
  const date = track => Math.max(0, ...(track.catalog?.dates || []).map(v => /^\d{4}/.test(v) ? Number(v.slice(0, 4)) * 10000 + Number(v.slice(5, 7).replace(/\D/g, '') || 0) * 100 + Number(v.slice(8, 10).replace(/\D/g, '') || 0) : 0));
  list = [...list].sort((a, b) => {
    if (sort === 'title') return collator.compare(a.title, b.title);
    if (sort === 'author') return collator.compare(a.artist, b.artist) || collator.compare(a.title, b.title);
    if (sort === 'duration') return (b.duration || 0) - (a.duration || 0);
    if (sort === 'time') return date(b) - date(a) || order(a) - order(b);
    return order(a) - order(b) || (b.addedAt || 0) - (a.addedAt || 0);
  });
  return list;
}

export function mergeImportedLibrary(saved, dataset) {
  if (!dataset || !Array.isArray(dataset.tracks) || !dataset.version) throw new Error('曲库数据格式无效。');
  const catalogTracks = saved.tracks.filter(track => track?.catalog);
  const savedById = new Map(catalogTracks.map(t => [t.id, t]));
  const savedByAid = new Map(catalogTracks.filter(t => t.aid).map(t => [`${t.aid}-${t.page}`, t]));
  const current = new Map();
  for (const raw of dataset.tracks) {
    let bvid = /^BV[0-9A-Za-z]{10}$/.test(raw.bvid) ? raw.bvid : null;
    const aid = Number.isSafeInteger(raw.aid) && raw.aid > 0 ? raw.aid : null;
    if (!bvid && !aid) throw new Error('曲库中存在无效的视频标识。');
    const page = Number.isInteger(raw.page) && raw.page > 0 ? raw.page : 1;
    const previous = savedById.get(`${bvid || `av${aid}`}-${page}`) || (aid && savedByAid.get(`${aid}-${page}`));
    bvid ||= previous?.bvid || null;
    const id = `${bvid || `av${aid}`}-${page}`;
    current.set(id, mergeTrack(previous, { ...raw, ...previous, id, bvid, aid: aid || previous?.aid || null, page,
      catalog: raw.catalog, addedAt: previous?.addedAt ?? Date.now() }));
  }
  return { ...saved, tracks: [...current.values()], catalogVersion: dataset.version };
}

export function savedPlaybackMode(settings) {
  if (['off', 'all', 'one', 'shuffle'].includes(settings.playbackMode)) return settings.playbackMode;
  if (settings.repeat === 'one') return 'one';
  if (settings.shuffle === true) return 'shuffle';
  return settings.repeat === 'all' ? 'all' : 'off';
}

export function shuffledOrder(ids, first = null, previous = null) {
  const order = [...ids];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const position = order.indexOf(first);
  if (position >= 0) {
    [order[0], order[position]] = [order[position], order[0]];
  } else if (order.length > 1 && order[0] === previous) {
    const other = 1 + Math.floor(Math.random() * (order.length - 1));
    [order[0], order[other]] = [order[other], order[0]];
  }
  return order;
}
