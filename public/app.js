import { normalizeCatalog, mergeTrack, mergeImportedLibrary, filterTracks, facets, folderCategory, trackBanks, trackSingers, coverURL, savedPlaybackMode, shuffledOrder } from './library-model.mjs';
import { createLyricsPanel } from './lyrics-ui.mjs';

'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const audio = $('audioPlayer');
  // Reuse the old key so saving the catalog also clears retired personal entries.
  const storageKey = 'aftertone-library-v1';
  const icon = (name, extra = '') => `<svg class="icon ${extra}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const text = (value, length = 500) => typeof value === 'string' ? value.slice(0, length) : '';
  const validBvid = (value) => typeof value === 'string' && /^BV[0-9A-Za-z]{10}$/.test(value);
  const validAid = (value) => Number.isSafeInteger(value) && value > 0;
  const validLocalId = (value) => typeof value === 'string' && /^local-[a-f0-9]{64}$/.test(value);
  const identity = (track) => track.bvid || `av${track.aid}`;
  const time = (seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const whole = Math.floor(seconds);
    return whole >= 3600 ? `${Math.floor(whole / 3600)}:${String(Math.floor(whole / 60) % 60).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}` : `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  };
  function sanitizeTrack(value) {
    if (!value || (!validBvid(value.bvid) && !validAid(value.aid))) return null;
    const page = Number.isInteger(value.page) && value.page > 0 ? value.page : 1;
    const bvid = validBvid(value.bvid) ? value.bvid : null;
    const aid = validAid(value.aid) ? value.aid : null;
    const videoIdentity = bvid || `av${aid}`;
    return mergeTrack(null, {
      bvid, aid, page, id: `${videoIdentity}-${page}`, title: text(value.title) || videoIdentity,
      artist: text(value.artist, 150) || '哔哩哔哩', partTitle: text(value.partTitle),
      duration: Number.isFinite(value.duration) && value.duration > 0 ? value.duration : 0,
      sourceUrl: `https://www.bilibili.com/video/${videoIdentity}/?p=${page}`,
      cover: coverURL({ bvid, aid }),
      mode: bvid && value.mode === 'audio' ? 'audio' : 'embed',
      audioUrl: bvid && value.mode === 'audio' && value.audioUrl ? `/api/audio?bvid=${bvid}&page=${page}` : null,
      embedUrl: `https://player.bilibili.com/player.html?${bvid ? `bvid=${bvid}` : `aid=${aid}`}&p=${page}&autoplay=0&danmaku=0`,
      notice: text(value.notice, 1000),
      pages: Array.isArray(value.pages) ? value.pages.filter(p => p && Number.isInteger(p.page) && p.page > 0).slice(0, 2000).map(p => ({ page: p.page, title: text(p.title) || `第 ${p.page} P`, duration: Number.isFinite(p.duration) ? p.duration : 0 })) : [],
      addedAt: Number.isFinite(value.addedAt) ? value.addedAt : Date.now(),
      catalog: normalizeCatalog(value.catalog), uploader: text(value.uploader, 150), videoTitle: text(value.videoTitle),
    });
  }
  function localTrack(value) {
    if (!value || !validLocalId(value.id)) return null;
    const { id } = value;
    const version = /^[a-f0-9]{16}$/.test(value.coverVersion) ? `&v=${value.coverVersion}` : '';
    return {
      id, local: true, title: text(value.title) || '未命名曲目', artist: text(value.artist, 200),
      album: text(value.album), folder: text(value.folder), filename: text(value.filename), format: text(value.format, 12),
      duration: Number.isFinite(value.duration) && value.duration > 0 ? value.duration : 0,
      cover: value.hasCover === true ? `/api/local/cover?id=${id}${version}` : '',
      audioUrl: `/api/local/audio?id=${id}`, lyricsUrl: `/api/local/lyrics?id=${id}`, pages: [],
    };
  }
  function readState() {
    try {
      const raw = JSON.parse(localStorage.getItem(storageKey) || '{}');
      const savedCatalog = Array.isArray(raw.tracks) ? raw.tracks.filter(track => track?.catalog) : [];
      const tracks = savedCatalog.slice(0, 3000).map(sanitizeTrack).filter(track => track?.catalog);
      return {
        tracks: [...new Map(tracks.map(t => [t.id, t])).values()],
        volume: Number.isFinite(raw.volume) ? Math.max(0, Math.min(1, raw.volume)) : .7,
        playbackMode: savedPlaybackMode(raw),
        catalogVersion: text(raw.catalogVersion, 100), libraryView: raw.libraryView === 'cards' ? 'cards' : 'list',
      };
    } catch { return { tracks: [], volume: .7, playbackMode: 'off', catalogVersion: '', libraryView: 'list' }; }
  }
  const state = { ...readState(), view: 'catalog', query: '', current: null, mode: 'audio', playing: false, loading: false, audioFailed: false, playOrder: [], sourceOrder: [], filters: { year: '', bank: '', singer: '', author: '', collection: '' }, sort: 'source', pageIndex: 1 };
  const local = { tracks: new Map(), directory: 'D:\\Music', loading: false, error: '', notes: [], category: '', folder: '', album: '' };
  const lyricsPanel = createLyricsPanel({ audio, playerState: state, play: playFromView, artwork: artworkContent, onOpen: () => showNow(false) });
  let playbackVersion = 0;
  let activeController;
  let linkController;
  let temporaryTrack = null;
  let toastTimer;
  let storageWarningShown = false;
  let catalogLoading = false;
  let lastVolume = state.volume || .7;

  function persist() {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ tracks: state.tracks, volume: state.volume, playbackMode: state.playbackMode, catalogVersion: state.catalogVersion, libraryView: state.libraryView }));
    } catch {
      if (!storageWarningShown) { toast('浏览器暂时无法保存资料，当前会话仍可使用。'); storageWarningShown = true; }
    }
  }
  function toast(message) {
    clearTimeout(toastTimer);
    $('toast').textContent = message;
    $('toast').hidden = false;
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
  }
  function getTrack(id) {
    return local.tracks.get(id) || state.tracks.find(t => t.id === id) || (temporaryTrack?.id === id ? temporaryTrack : null);
  }
  function currentTrack() { return state.current ? getTrack(state.current) : null; }
  function setPlayOrder(ids, startId = null, previous = null) {
    state.sourceOrder = [...new Set(ids)].filter(id => getTrack(id));
    if (temporaryTrack && !state.sourceOrder.includes(temporaryTrack.id)) temporaryTrack = null;
    state.playOrder = state.playbackMode === 'shuffle' ? shuffledOrder(state.sourceOrder, startId, previous) : [...state.sourceOrder];
  }
  function getViewName() {
    if (state.view === 'local') return local.category ? `本地曲库-${localFolderName(local.category)}` : '本地曲库';
    const category = state.filters.collection;
    return category ? `在线曲库-${category === '__none' ? '未注明分类' : category}` : '在线曲库';
  }
  function visibleTracks() {
    if (state.view === 'local') {
      return filterTracks([...local.tracks.values()], {
        category: local.category, folder: local.folder, album: local.album, query: state.query, sort: state.sort,
      });
    }
    return filterTracks(state.tracks, { ...state.filters, query: state.query, sort: state.sort });
  }
  function artworkContent(track, { lazy = false, alt = '' } = {}) {
    if (!track.cover) return icon('music');
    return `<img src="${escape(track.cover)}" alt="${escape(alt)}"${lazy ? ' loading="lazy"' : ''} decoding="async" referrerpolicy="no-referrer">`;
  }
  function artworkButton(track, className, lazy = false) {
    return `<button class="${className} artwork-button local-artwork" type="button" data-action="lyrics" title="查看歌词" aria-label="查看《${escape(track.title)}》歌词">${artworkContent(track, { lazy })}</button>`;
  }
  function thumbnail(track, className) {
    if (track.local) return artworkButton(track, className, true);
    return `<div class="${className}">${artworkContent(track, { lazy: true })}</div>`;
  }
  function localFolderName(folder) {
    return folder && folder !== '.' ? folder.replaceAll('/', '\\') : '根目录';
  }
  function localMetadata(track) {
    const fields = [['歌手', track.artist], ['专辑', track.album], ['文件夹', localFolderName(track.folder)],
      ['文件名', track.filename], ['格式', track.format], ['时长', track.duration ? time(track.duration) : '']];
    return fields.filter(([, value]) => value).map(([label, value]) => `<dt>${label}</dt><dd>${escape(value)}</dd>`).join('');
  }
  function trackActions(track) {
    const title = escape(track.title);
    const sourceAction = track.local
      ? `<button class="icon-button" type="button" data-action="reveal" title="打开文件位置" aria-label="${title} 打开文件位置">${icon('folder')}</button>`
      : `<a class="icon-button" href="${escape(track.sourceUrl)}" target="_blank" rel="noopener noreferrer" title="打开原视频" aria-label="${title} 打开原视频">${icon('external')}</a>`;
    return `<div class="row-actions">
      <button class="icon-button" data-action="info" title="曲目信息" aria-label="${title} 曲目信息">${icon('info')}</button>
      ${sourceAction}</div>`;
  }
  function renderTrack(track, index, localView) {
    const title = escape(track.title);
    const banks = trackBanks(track).join(' / ') || '—';
    const singers = trackSingers(track).join(' / ') || '—';
    const dates = track.catalog?.dates.join(' / ') || '—';
    const current = track.id === state.current;
    const playing = current && state.playing && state.mode === 'audio';
    const playIcon = icon(playing ? 'pause' : 'play');
    const label = `${playing ? '暂停' : '播放'} ${title}`;
    const actions = trackActions(track);
    const titleButton = `<button class="track-title-button" data-action="play" title="${title}${track.pages.length > 1 ? ` · P${track.page}` : ''}"><strong>${title}</strong></button>`;
    const localColumns = [['歌手', track.artist], ['专辑', track.album], ['文件夹', localFolderName(track.folder)], ['时长', track.duration ? time(track.duration) : '']];

    if (state.libraryView === 'cards') {
      const fields = track.local ? localColumns : [['作者', track.artist], ['声库', banks], ['演唱', singers], ['时间', dates]];
      const metadata = fields.map(([name, value]) => `<div><dt>${name}</dt><dd>${escape(value || '—')}</dd></div>`).join('');
      const tags = (track.catalog?.collections || []).filter(value => !/^\d{4}$/.test(value)).slice(0, 2);
      return `<article class="music-card ${current ? 'current' : ''}" data-id="${track.id}">
        <div class="card-top">${thumbnail(track, 'card-art')}<button class="card-play icon-button" data-action="play" aria-label="${label}">${playIcon}</button></div>
        <div class="card-title">${titleButton}</div>
        <dl class="card-metadata">${metadata}</dl>
        <div class="card-tags">${tags.map(tag => `<span>${escape(tag)}</span>`).join('')}</div>
        <div class="card-actions">${actions}</div>
      </article>`;
    }

    const cell = (value, className) => `<span class="${className}" title="${escape(value || '—')}">${escape(value || '—')}</span>`;
    const metadata = localView ? localColumns.map(([, value], position) => cell(value, position === 3 ? 'local-column local-duration' : 'local-column')).join('') :
      cell(track.artist, 'track-author') + cell(banks, 'track-bank') + cell(singers, 'track-singer') + cell(dates, 'track-date');
    return `<div class="track-row ${current ? 'current' : ''}" data-id="${track.id}">
      <div class="track-number"><button class="row-play" data-action="play" aria-label="${label}"><span class="row-play-number">${index}</span>${playIcon}</button></div>
      <div class="track-description">${thumbnail(track, 'track-thumbnail')}${titleButton}</div>
      ${metadata}${actions}
    </div>`;
  }
  function renderLibrary() {
    const isLocal = state.view === 'local';
    $('categoryHeading').textContent = isLocal ? '本地曲库分类' : '在线曲库分类';
    $('catalogNav').hidden = isLocal;
    $('localNav').hidden = !isLocal;
    if (isLocal) renderLocalFilters();
    else renderFilters();
    const tracks = visibleTracks();
    document.querySelectorAll('[data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === state.view));
    $('libraryTitle').textContent = $('libraryTitle').title = getViewName();
    $('catalogCount').textContent = state.tracks.length;
    $('localCount').textContent = local.loading && !local.tracks.size ? '…' : local.tracks.size;
    $('queueCount').textContent = state.playOrder.length ? queueTracks().length : tracks.length;
    $('trackCount').textContent = `${tracks.length} 首`;
    $('playAll').disabled = !tracks.length;
    const selectedFolder = local.folder || local.category;
    const localPath = selectedFolder && selectedFolder !== '.' ? `${local.directory}\\${localFolderName(selectedFolder)}` : local.directory;
    $('localPath').hidden = !isLocal;
    $('localPath').textContent = $('localPath').title = isLocal ? localPath : '';
    const note = local.error || local.notes.join(' · ');
    $('localSummary').hidden = !isLocal || !note;
    $('localSummary').textContent = note;
    const refresh = $('refreshLibraryButton');
    refresh.disabled = isLocal ? local.loading : catalogLoading;
    refresh.setAttribute('aria-busy', String(refresh.disabled));
    refresh.textContent = isLocal ? (local.loading ? '扫描中…' : '重新扫描') : (catalogLoading ? '更新中…' : '更新曲库');
    $('filterBar').hidden = isLocal;
    $('localFilters').hidden = !isLocal;
    $('onlineTableHead').hidden = isLocal;
    $('localTableHead').hidden = !isLocal;
    $('trackTable').classList.toggle('is-local', isLocal);
    $('searchInput').placeholder = isLocal ? '搜索曲名、歌手、专辑、文件夹' : '搜索歌曲，或粘贴 B 站链接后按回车';
    $('searchInput').setAttribute('aria-label', isLocal ? '搜索本地曲库' : '搜索曲库或输入 B 站链接');
    updateSortOptions(isLocal);
    const pageSize = 50;
    const pageCount = Math.max(1, Math.ceil(tracks.length / pageSize));
    state.pageIndex = Math.max(1, Math.min(pageCount, state.pageIndex));
    const offset = (state.pageIndex - 1) * pageSize;
    $('trackTable').classList.toggle('is-cards', state.libraryView === 'cards');
    $('listViewButton').setAttribute('aria-pressed', String(state.libraryView !== 'cards'));
    $('cardsViewButton').setAttribute('aria-pressed', String(state.libraryView === 'cards'));
    $('listViewButton').classList.toggle('active', state.libraryView !== 'cards');
    $('cardsViewButton').classList.toggle('active', state.libraryView === 'cards');
    $('trackList').innerHTML = tracks.slice(offset, offset + pageSize).map((track, index) => renderTrack(track, offset + index + 1, isLocal)).join('');
    $('pagination').hidden = !tracks.length;
    $('pageInfo').textContent = `${state.pageIndex} / ${pageCount} 页 · ${tracks.length} 首`;
    $('prevPageButton').disabled = state.pageIndex <= 1;
    $('nextPageButton').disabled = state.pageIndex >= pageCount;
    $('emptyState').hidden = tracks.length > 0;
    if (!tracks.length) {
      const empty = $('emptyState');
      const filtered = hasFilters();
      empty.querySelector('h3').textContent = filtered ? '未找到匹配曲目' : '暂无音乐';
      empty.querySelector('p').textContent = filtered ? '调整关键词或清除筛选。' : isLocal ? '将音频文件放入本地曲库目录后重新扫描。' : '可在搜索框粘贴 B 站链接，按回车播放。';
      if (isLocal && local.loading && !local.tracks.size) {
        empty.querySelector('h3').textContent = '正在扫描本地曲库…';
        empty.querySelector('p').textContent = '首次扫描会读取文件中的封面和歌词标签。';
      } else if (isLocal && local.error && !local.tracks.size) {
        empty.querySelector('h3').textContent = '本地曲库暂时不可用';
        empty.querySelector('p').textContent = '';
      }
      $('emptyReset').hidden = !filtered;
    }
  }

  function hasFilters() {
    return Boolean(state.query || (state.view === 'local' ? local.category || local.folder || local.album : Object.values(state.filters).some(Boolean)));
  }
  function updateSortOptions(isLocal) {
    const select = $('sortSelect');
    select.querySelector('[value="source"]').textContent = isLocal ? '文件夹顺序' : '曲库顺序';
    select.querySelector('[value="author"]').textContent = isLocal ? '歌手' : '作者';
    for (const [value, hidden] of [['time', isLocal], ['duration', !isLocal]]) {
      const option = select.querySelector(`[value="${value}"]`);
      option.hidden = hidden;
      option.disabled = hidden;
    }
    select.value = state.sort;
  }
  function renderLocalFilters() {
    const tracks = [...local.tracks.values()];
    const categories = facets(tracks, 'category');
    if (local.category && !categories.some(([name]) => name === local.category)) local.category = '';
    const categoryTracks = local.category ? tracks.filter(t => folderCategory(t.folder) === local.category) : tracks;
    const folders = facets(categoryTracks, 'folder');
    if (local.folder && !folders.some(([name]) => name === local.folder)) local.folder = '';
    const folderTracks = local.folder ? categoryTracks.filter(t => (t.folder || '.') === local.folder) : categoryTracks;
    const albums = facets(folderTracks, 'album');
    if (local.album && !albums.some(([name]) => name === local.album)) local.album = '';
    const options = (id, label, entries, selected, display = value => value) => {
      $(id).innerHTML = `<option value="">${label}</option>${entries.map(([value, count]) => `<option value="${escape(value)}">${escape(display(value))} (${count})</option>`).join('')}`;
      $(id).value = selected;
    };
    options('localCategoryFilter', '全部分类', categories, local.category, localFolderName);
    options('localFolderFilter', '全部文件夹', folders, local.folder, localFolderName);
    options('localAlbumFilter', '全部专辑', albums, local.album);
    $('localNav').innerHTML = categories.map(([name, count]) => `<button type="button" class="nav-item${local.category === name ? ' active' : ''}" data-category="${escape(name)}" aria-pressed="${local.category === name}">${icon('folder')}<span class="playlist-name">${escape(localFolderName(name))}</span><span class="nav-count">${count}</span></button>`).join('');
  }

  function selectLocalCategory(category) {
    local.category = category;
    local.folder = '';
    local.album = '';
    state.pageIndex = 1;
    renderLibrary();
  }

  function renderFilters() {
    const options = (id, field, label) => {
      const selected = state.filters[field];
      const values = facets(state.tracks, field);
      if (selected && selected !== '__none' && !values.some(([v]) => v === selected)) values.push([selected, 0]);
      $(id).innerHTML = `<option value="">全部${label}</option>${values.map(([value, count]) => `<option value="${escape(value)}">${escape(value)} (${count})</option>`).join('')}<option value="__none">未注明${label}</option>`;
      $(id).value = selected;
    };
    options('yearFilter', 'year', '年份'); options('bankFilter', 'bank', '声库'); options('singerFilter', 'singer', '演唱'); options('authorFilter', 'author', '作者'); options('collectionFilter', 'collection', '分类');
    const collections = facets(state.tracks, 'collection');
    const years = collections.filter(([name]) => /^\d{4}$/.test(name)).sort(([a], [b]) => Number(b) - Number(a));
    const themes = collections.filter(([name]) => !/^\d{4}$/.test(name));
    const collectionButton = ([name, count]) => `<button class="nav-item ${state.filters.collection === name ? 'active' : ''}" data-collection="${escape(name)}">${/^\d{4}$/.test(name) ? '' : icon('music')}<span class="playlist-name">${escape(name)}</span><span class="nav-count">${count}</span></button>`;
    $('catalogNav').innerHTML = `${years.length ? `<div class="catalog-group-label">年份工作表</div><div class="year-sheet-nav">${years.map(collectionButton).join('')}</div>` : ''}${themes.length ? `<div class="catalog-group-label">主题分类</div>${themes.map(collectionButton).join('')}` : ''}`;
  }
  function renderCurrent() {
    const track = currentTrack();
    if (!track) return;
    $('nowTitle').textContent = track.title;
    $('miniTitle').textContent = track.title;
    $('openTrackDetails').disabled = false;
    $('nowArtwork').innerHTML = track.local ? artworkButton(track, 'current-artwork') :
      track.cover ? artworkContent(track, { alt: `${track.title} 专辑封面` }) : `<div class="default-art">${icon('music')}</div>`;
    $('miniArtwork').innerHTML = track.local ? artworkButton(track, 'current-artwork') : artworkContent(track);
    $('modeSwitcher').hidden = track.local === true;
    $('audioMode').disabled = state.loading || !track.audioUrl;
    $('embedMode').disabled = state.loading;
    $('audioMode').classList.toggle('active', state.mode === 'audio');
    $('embedMode').classList.toggle('active', state.mode === 'embed');
    $('trackInfo').hidden = false;
    $('sourceLink').hidden = track.local === true;
    $('localSourceButton').hidden = !track.local;
    if (track.local) $('sourceLink').removeAttribute('href');
    else $('sourceLink').href = track.sourceUrl;
    $('playbackModeLabel').textContent = track.local ? '本地播放' : state.mode === 'audio' ? '纯音频 · 在线播放' : 'B 站官方播放器';
    let metadata = $('nowMetadata');
    if (!metadata) { metadata = document.createElement('dl'); metadata.id = 'nowMetadata'; metadata.className = 'metadata-list'; $('trackInfo').after(metadata); }
    metadata.innerHTML = track.local ? localMetadata(track) : track.catalog ? metadataRows(track) : '';
    $('partContainer').hidden = track.pages.length < 2;
    $('partSelect').innerHTML = track.pages.map(p => `<option value="${p.page}" ${p.page === track.page ? 'selected' : ''}>P${p.page} · ${escape(p.title)}</option>`).join('');
    $('totalTime').textContent = time(track.duration);
    renderTransport();
  }
  function renderTransport() {
    const track = currentTrack();
    const isEmbed = state.mode === 'embed';
    $('playButton').disabled = !track || state.loading;
    $('prevButton').disabled = !track || state.loading;
    $('nextButton').disabled = !track || state.loading;
    $('seekInput').disabled = !track || isEmbed || state.loading || !Number.isFinite(audio.duration);
    $('volumeInput').disabled = isEmbed && !!track;
    $('muteButton').disabled = isEmbed && !!track;
    const modeSelect = $('playbackMode');
    modeSelect.disabled = isEmbed && !!track;
    modeSelect.value = state.playbackMode;
    modeSelect.parentElement.title = modeSelect.disabled ? '请使用官方播放器内的播放控件' : `播放模式 · ${modeSelect.selectedOptions[0].textContent}`;
    modeSelect.parentElement.dataset.mode = state.playbackMode;
    $('orderIcon').setAttribute('href', `#i-${({ off: 'arrow', all: 'repeat', one: 'repeat', shuffle: 'shuffle' })[state.playbackMode]}`);
    const playLabel = isEmbed ? '关闭官方播放器' : state.playing ? '暂停' : '播放';
    $('playButton').innerHTML = icon(state.loading ? 'clock' : isEmbed ? 'close' : state.playing ? 'pause' : 'play', state.loading ? 'loading-icon' : '');
    $('playButton').setAttribute('aria-label', playLabel);
    $('playButton').title = isEmbed ? playLabel : `${playLabel}（空格）`;
    $('nowBadge').textContent = state.loading ? (track?.local ? '正在读取' : '正在连接') : isEmbed ? '官方播放器' : state.audioFailed ? '音轨不可用' : state.playing ? '正在聆听' : track ? '已暂停' : '等待播放';
    $('nowBadge').classList.toggle('playing', !isEmbed && state.playing);
    $('audioQuality').textContent = track ? isEmbed ? '官方播放器' : state.audioFailed ? '音轨不可用' : track.local ? '本地音频' : '纯音频' : '';
    $('nowArtwork').classList.toggle('playing', !isEmbed && state.playing);
    lyricsPanel.update();
  }
  function rangePaint(input) {
    const min = Number(input.min) || 0, max = Number(input.max) || 100;
    input.style.setProperty('--value', `${100 * (Number(input.value) - min) / (max - min)}%`);
  }
  function renderProgress() {
    const track = currentTrack();
    const duration = state.mode === 'audio' && Number.isFinite(audio.duration) ? audio.duration : track?.duration || 0;
    const elapsed = state.mode === 'audio' ? audio.currentTime || 0 : 0;
    $('currentTime').textContent = time(elapsed);
    $('totalTime').textContent = time(duration);
    $('seekInput').value = duration ? Math.min(100, (elapsed / duration) * 100) : 0;
    rangePaint($('seekInput'));
    lyricsPanel.update();
  }
  function updateOnlineTrack(track) {
    const samePart = item => item && track.aid && item.aid === track.aid && item.page === track.page;
    const alias = state.tracks.find(item => item.id !== track.id && samePart(item));
    const previousId = alias?.id || (samePart(temporaryTrack) ? temporaryTrack.id : null);
    if (previousId && previousId !== track.id) {
      const replace = ids => [...new Set(ids.map(id => id === previousId ? track.id : id))];
      state.playOrder = replace(state.playOrder);
      state.sourceOrder = replace(state.sourceOrder);
      if (state.current === previousId) state.current = track.id;
    }
    const previous = state.tracks.find(item => item.id === track.id);
    const stored = previous || alias;
    if (!stored) {
      temporaryTrack = track;
      return track;
    }
    if (previous && alias) state.tracks = state.tracks.filter(item => item !== alias);
    Object.assign(stored, mergeTrack(stored, track));
    persist();
    return stored;
  }
  async function resolveTrack(url, page, signal) {
    const query = new URLSearchParams({ url });
    if (page) query.set('page', page);
    const response = await fetch(`/api/resolve?${query}`, { signal });
    let payload;
    try { payload = await response.json(); } catch { throw new Error('本地服务暂时没有返回有效数据，请稍后重试。'); }
    if (!response.ok) throw new Error(payload.error || '暂时无法解析这个链接，请检查后重试。');
    const track = sanitizeTrack(payload);
    if (!track) throw new Error('没有解析到有效的视频，请检查视频链接。');
    return track;
  }
  function stopMedia() {
    state.playing = false;
    state.audioFailed = false;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    $('embedContainer').replaceChildren();
    $('embedContainer').hidden = true;
  }
  function playbackNotice(message, fallback = false) {
    $('playbackNotice').hidden = !message;
    $('playbackNotice').innerHTML = `${escape(message)}${fallback ? ' <button type="button" id="fallbackEmbed">使用官方播放器</button>' : ''}`;
    if (fallback) $('fallbackEmbed').addEventListener('click', () => switchToEmbed());
  }
  function showAudioFailure(message) {
    if (!state.audioFailed) toast(message);
    state.audioFailed = true;
    state.playing = false;
    state.loading = false;
    playbackNotice(message, !currentTrack()?.local);
    renderTransport();
    renderLibrary();
  }
  function switchToEmbed() {
    const track = currentTrack();
    if (!track || track.local || state.loading || state.mode === 'embed') return;
    playbackVersion++;
    activeController?.abort();
    stopMedia();
    state.mode = 'embed';
    $('embedContainer').hidden = false;
    const iframe = document.createElement('iframe');
    iframe.src = track.embedUrl;
    iframe.title = `${track.title} · 哔哩哔哩官方播放器`;
    iframe.allow = 'fullscreen; encrypted-media; picture-in-picture';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.allowFullscreen = true;
    $('embedContainer').replaceChildren(iframe);
    playbackNotice('请使用官方播放器内的播放和音量控件。点击底部主按钮可关闭视频。');
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none';
    renderCurrent();
    renderProgress();
    renderLibrary();
  }
  async function playTrack(track, { resolved = false } = {}) {
    if (!track) return;
    const version = ++playbackVersion;
    activeController?.abort();
    activeController = new AbortController();
    stopMedia();
    state.current = track.id;
    state.mode = 'audio';
    state.loading = true;
    playbackNotice(track.local ? '正在读取本地音频…' : '正在连接视频音频…');
    lyricsPanel.followTrack(track);
    renderCurrent();
    renderLibrary();
    renderProgress();
    try {
      if (!track.local && !resolved) {
        const fresh = await resolveTrack(identity(track), track.page, activeController.signal);
        if (version !== playbackVersion) return;
        track = updateOnlineTrack(fresh);
        state.current = track.id;
      }
      state.loading = false;
      if (!track.audioUrl) {
        showAudioFailure(track.notice || '这首歌暂时没有可用的独立音轨。');
      } else {
        playbackNotice(track.local ? '' : track.notice || '纯音频模式支持进度、音量和媒体控制。');
        audio.src = track.audioUrl;
        audio.volume = state.volume;
        try { await audio.play(); }
        catch (error) {
          if (version !== playbackVersion) return;
          if (error.name === 'NotAllowedError') playbackNotice('音频已经准备好。点击底部播放键开始聆听。');
          else if (error.name !== 'AbortError') showAudioFailure(track.local ? '暂时无法播放这首本地歌曲，请检查文件或重新扫描。' : '音频连接暂时不可用。');
        }
      }
      if (version !== playbackVersion) return;
      renderCurrent();
      renderLibrary();
      updateMediaSession(track);
    } catch (error) {
      if (version !== playbackVersion || error.name === 'AbortError') return;
      showAudioFailure(error.message);
      renderCurrent();
    }
  }
  async function playLink(url) {
    linkController?.abort();
    const request = new AbortController();
    linkController = request;
    const previousPlayback = playbackVersion;
    toast('正在读取 B 站链接…');
    try {
      const resolved = await resolveTrack(url, undefined, request.signal);
      if (request.signal.aborted || previousPlayback !== playbackVersion) return;
      if (state.view === 'catalog' && $('searchInput').value.trim() === url) {
        state.query = '';
        state.pageIndex = 1;
        $('searchInput').value = '';
      }
      const track = updateOnlineTrack(resolved);
      const order = track.catalog ? state.tracks.map(item => item.id) : [track.id];
      setPlayOrder(order, track.id);
      await playTrack(track, { resolved: true });
    } catch (error) {
      if (!request.signal.aborted && previousPlayback === playbackVersion) toast(error.message || '无法读取这个视频链接。');
    } finally {
      if (linkController === request) linkController = null;
    }
  }
  function togglePlay() {
    const track = currentTrack();
    if (!track || state.loading) return;
    if (state.mode === 'embed') {
      stopMedia();
      state.mode = 'audio';
      playbackNotice('');
      renderCurrent();
      renderProgress();
      updateMediaSession(track);
      return;
    }
    if (audio.paused) {
      if (state.audioFailed || !audio.getAttribute('src')) { playTrack(track); return; }
      const version = playbackVersion;
      audio.play().catch(error => {
        if (version === playbackVersion && error.name !== 'AbortError') showAudioFailure('暂时无法播放音频。');
      });
    } else audio.pause();
  }
  function playFromView(track) {
    if (state.current === track.id) return togglePlay();
    const visible = visibleTracks();
    const tracks = visible.some(item => item.id === track.id) ? visible : track.local ? [...local.tracks.values()] : state.tracks;
    setPlayOrder(tracks.map(item => item.id), track.id);
    playTrack(track);
  }
  function queueTracks() {
    const order = state.playOrder.map(getTrack).filter(Boolean);
    if (order.length) return order;
    return visibleTracks();
  }
  function changeTrack(direction, automatic = false) {
    const order = queueTracks().map(track => track.id);
    if (!order.length) return;
    if (direction === -1 && state.mode === 'audio' && audio.currentTime > 3) { audio.currentTime = 0; return; }
    const index = order.indexOf(state.current);
    let nextIndex = index + direction;
    if (nextIndex >= order.length && state.playbackMode === 'shuffle') {
      setPlayOrder(state.sourceOrder, null, state.current);
      playTrack(getTrack(state.playOrder[0]));
      return;
    }
    if (automatic && nextIndex >= order.length && state.playbackMode !== 'all') { state.playing = false; renderTransport(); return; }
    nextIndex = ((nextIndex % order.length) + order.length) % order.length;
    playTrack(getTrack(order[nextIndex]));
  }
  function changeView(view) {
    state.view = view === 'local' ? 'local' : 'catalog';
    state.query = '';
    state.filters = { year: '', bank: '', singer: '', author: '', collection: '' };
    local.category = '';
    local.folder = '';
    local.album = '';
    if ((state.view === 'local' && state.sort === 'time') || (state.view !== 'local' && state.sort === 'duration')) state.sort = 'source';
    state.pageIndex = 1;
    $('searchInput').value = '';
    renderLibrary();
  }
  function openDialog(title, content) {
    $('dialogTitle').textContent = title;
    $('dialogBody').innerHTML = content;
    if (!$('appDialog').open) $('appDialog').showModal();
  }
  function metadataRows(track) {
    const c = track.catalog;
    if (!c) return '';
    const fields = [['作者', c.authors], ['声库', c.voicebanks], ['演唱', c.singers], ['时间', c.dates], ['分类', c.collections], ['分组', c.series], ['原唱', c.originalArtists], ['备注', c.notes], ['表内文件标记', c.fileFlags]];
    return fields.filter(([,values]) => values.length).map(([label,values]) => `<dt>${label}</dt><dd>${escape(values.join(' / '))}</dd>`).join('');
  }
  function safeExternal(value) {
    try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null; } catch { return null; }
  }
  function sourceRecord(entry) {
    return `<details class="source-record"><summary>${escape(entry.sheet)} · 第 ${entry.row} 行</summary><dl class="metadata-list">${Object.entries(entry.fields || {}).map(([label,value]) => `<dt>${escape(label)}</dt><dd>${value === '' || value == null ? '—' : escape(value)}</dd>`).join('')}</dl></details>`;
  }
  function showTrackInfo(id) {
    const track = getTrack(id);
    if (!track) return;
    if (track.local) {
      openDialog(track.title, `<dl class="metadata-list">${localMetadata(track)}</dl><button id="revealInfoFile" type="button" class="text-button">${icon('folder')}打开文件位置</button>`);
      $('revealInfoFile').addEventListener('click', () => revealTrack(track, $('revealInfoFile')));
      return;
    }
    const c = track.catalog;
    openDialog(track.title, `<dl class="metadata-list">${c ? metadataRows(track) : `<dt>UP 主</dt><dd>${escape(track.artist)}</dd>`}<dt>视频标识</dt><dd>${escape(identity(track))}${track.page > 1 ? ` · P${track.page}` : ''}</dd>${track.uploader ? `<dt>UP 主</dt><dd>${escape(track.uploader)}</dd>` : ''}${track.videoTitle ? `<dt>视频标题</dt><dd>${escape(track.videoTitle)}</dd>` : ''}${track.duration ? `<dt>音频时长</dt><dd>${time(track.duration)}</dd>` : ''}</dl><p class="dialog-copy"><a class="text-button" href="${escape(track.sourceUrl)}" target="_blank" rel="noopener noreferrer">打开 B 站视频 ${icon('external')}</a></p>${(c?.originalUrls || []).map(value => { const url = safeExternal(value); return url ? `<p class="dialog-copy"><a class="text-button" href="${escape(url)}" target="_blank" rel="noopener noreferrer">打开原唱链接 ${icon('external')}</a></p>` : ''; }).join('')}${c?.fileFlags.length ? '<p class="dialog-copy">文件标记为 Excel 中的记录，不表示播放器已有本地音频。</p>' : ''}${(c?.entries || []).map(sourceRecord).join('')}`);
  }
  async function revealTrack(track, button) {
    if (!track?.local || button.disabled) return;
    button.disabled = true;
    try {
      const response = await fetch(`/api/local/reveal?id=${encodeURIComponent(track.id)}`, { method: 'POST', mode: 'same-origin', referrerPolicy: 'same-origin' });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || '无法打开文件位置。');
      }
    } catch (error) {
      toast(error instanceof TypeError ? '无法连接本地服务，请重新启动天音。' : error.message);
    } finally {
      button.disabled = false;
    }
  }
  function showNow(open = true) {
    if (open) lyricsPanel.close(false);
    document.querySelector('.now-panel').classList.toggle('is-open', open);
    $('nowBackdrop').hidden = !open;
    $('openTrackDetails').setAttribute('aria-expanded', String(open));
    if (open) $('closeNowButton').focus();
  }
  function reconcilePlayback(wasInLibrary) {
    state.playOrder = state.playOrder.filter(getTrack);
    state.sourceOrder = state.sourceOrder.filter(getTrack);
    if (!wasInLibrary) return;
    const track = currentTrack();
    if (track) {
      renderCurrent();
      updateMediaSession(track);
      return;
    }
    playbackVersion++;
    activeController?.abort();
    stopMedia();
    state.current = null;
    state.loading = false;
    resetCurrent();
    renderTransport();
  }

  function applyCatalog(data) {
    const wasInLibrary = state.tracks.some(track => track.id === state.current);
    const merged = mergeImportedLibrary(state, data);
    const changed = state.catalogVersion !== data.version || state.tracks.length !== merged.tracks.length ||
      merged.tracks.some((track, i) => track.id !== state.tracks[i]?.id);
    state.tracks = merged.tracks.map(sanitizeTrack).filter(track => track?.catalog);
    state.catalogVersion = merged.catalogVersion;
    const category = state.filters.collection;
    if (category && category !== '__none' && !state.tracks.some(track => track.catalog.collections.includes(category))) {
      state.filters.collection = '';
    }
    if (changed) persist();
    reconcilePlayback(wasInLibrary);
    return changed;
  }

  async function loadCatalog(manual = false) {
    if (catalogLoading) return;
    catalogLoading = true;
    renderLibrary();
    try {
      const response = await fetch('/api/catalog/refresh', { method: 'POST', mode: 'same-origin', referrerPolicy: 'same-origin' });
      const result = await response.json();
      if (!response.ok) throw new Error(response.status === 405 || response.status === 404
        ? '请重新启动天音服务以启用在线曲库更新。' : result.error || '无法更新在线曲库。');
      const changed = applyCatalog(result.catalog);
      if (manual) toast(result.updated || changed ? `在线曲库已更新，共 ${state.tracks.length} 首。` : '在线曲库已是最新。');
    } catch (error) {
      if (!manual) {
        try {
          const saved = await fetch('/catalog.json', { cache: 'no-store' });
          if (saved.ok) applyCatalog(await saved.json());
        } catch { /* Keep the browser's last working catalog. */ }
      }
      toast(error instanceof TypeError || error instanceof SyntaxError ? '无法连接在线曲库服务。' : error.message);
    } finally {
      catalogLoading = false;
      renderLibrary();
    }
  }

  async function fetchLocalLibrary(refresh) {
    const response = await fetch(`/api/local/library${refresh ? '?refresh=1' : ''}`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '无法读取本地曲库。');
    if (!Array.isArray(result.tracks)) throw new Error('本地曲库返回了无效的数据。');
    return result;
  }

  function applyLocalLibrary(result) {
    const currentWasLocal = local.tracks.has(state.current);
    const displayed = lyricsPanel.displayedTrack();
    const tracks = result.tracks.map(localTrack).filter(Boolean);
    local.tracks = new Map(tracks.map(track => [track.id, track]));
    local.directory = text(result.directory) || local.directory;
    local.notes = [];
    if (result.metadataAvailable === false) local.notes.push('未找到 ffprobe，部分标签无法读取');
    if (result.metadataFailures) local.notes.push(`${result.metadataFailures} 首的标签读取失败`);
    if (result.unreadableFolders) local.notes.push(`${result.unreadableFolders} 个文件夹无法读取`);
    if (displayed && !local.tracks.has(displayed.id)) lyricsPanel.close(false);
    reconcilePlayback(currentWasLocal);
  }

  async function loadLocalLibrary(refresh = false) {
    if (local.loading) return;
    local.loading = true;
    local.error = '';
    renderLibrary();
    try {
      const result = await fetchLocalLibrary(refresh);
      applyLocalLibrary(result);
      if (!refresh && result.cached) {
        renderLibrary();
        applyLocalLibrary(await fetchLocalLibrary(true));
      }
      if (refresh) toast(`本地曲库已更新，共 ${local.tracks.size} 首。`);
    } catch (error) {
      local.error = error instanceof TypeError || error instanceof SyntaxError ? '无法连接本地曲库服务，请重新启动天音后再试。' : error.message;
    } finally {
      local.loading = false;
      renderLibrary();
    }
  }
  function showTools() {
    const isEmbed = state.mode === 'embed' && !!currentTrack();
    openDialog('音乐工具', `<div class="tools-controls"><label for="toolsVolume">音量${isEmbed ? '（请在官方播放器内调节）' : ''}</label><input id="toolsVolume" type="range" min="0" max="1" step="0.01" value="${state.volume}" ${isEmbed ? 'disabled' : ''}></div><button id="toolsHelp" class="text-button">${icon('help')}使用指南与快捷键</button>`);
    $('toolsVolume').addEventListener('input', event => setVolume(Number(event.target.value)));
    $('toolsHelp').addEventListener('click', showHelp);
  }
  function resetCurrent() {
    $('nowTitle').textContent = '暂无播放';
    $('miniTitle').textContent = '暂无播放';
    $('openTrackDetails').disabled = true;
    if ($('nowMetadata')) $('nowMetadata').innerHTML = '';
    $('miniArtwork').innerHTML = icon('music');
    $('nowArtwork').innerHTML = `<div class="default-art">${icon('music')}</div>`;
    ['modeSwitcher', 'partContainer', 'trackInfo', 'playbackNotice', 'embedContainer'].forEach(id => { $(id).hidden = true; });
    state.mode = 'audio';
    if ('mediaSession' in navigator) { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; }
    renderProgress();
  }
  function showQueue() {
    const order = queueTracks();
    openDialog(`播放队列 · ${order.length} 首`, order.length ? `<p class="dialog-copy">点击曲目播放。纯音频模式支持自动切歌。</p><div id="queueList" class="dialog-list">${order.map((t, i) => `<button data-queue-id="${escape(t.id)}" class="${t.id === state.current ? 'current' : ''}"><span>${String(i + 1).padStart(2, '0')}</span><span class="queue-title">${escape(t.title)}</span>${icon(t.id === state.current ? 'headphones' : 'play')}</button>`).join('')}</div>` : '<p class="dialog-copy">暂无曲目。</p>');
    $('queueList')?.addEventListener('click', event => { const button = event.target.closest('[data-queue-id]'); if (button) { if (!state.playOrder.length) setPlayOrder(order.map(t => t.id), button.dataset.queueId); playTrack(getTrack(button.dataset.queueId)); $('appDialog').close(); } });
  }
  function showHelp() {
    openDialog('使用指南', `<div class="help-step"><p><strong>在线曲库</strong>收录从《曲库.xlsx》导入的 B 站歌曲，可按分类、年份、声库、演唱和作者筛选。点击曲目旁的 ⓘ 可查看来源工作表和行号。在搜索框粘贴 B 站链接、分享短链或 BV / AV 号，按回车即可临时播放。</p></div>
      <div class="help-step"><p><strong>本地曲库</strong>选择一级文件夹可浏览该分类及其子文件夹。点击封面查看歌词，点击文件夹图标可在资源管理器中定位歌曲。</p></div>
      <div class="help-step"><p><strong>播放控制</strong>底部可选择播放模式。随机播放会打乱当前队列，每轮播完后重新打乱。点击底部曲名可查看播放详情、选择分 P 或手动打开官方播放器。</p></div>
      <div class="keyboard-shortcuts"><span>播放 / 暂停 <kbd>Space</kbd></span><span>前后 5 秒 <kbd>← / →</kbd></span><span>音量 <kbd>↑ / ↓</kbd></span><span>打开指南 <kbd>?</kbd></span></div>`);
  }
  function updateMediaSession(track) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: track.title, artist: track.artist, album: '天音 · 哔哩哔哩', artwork: track.cover ? [{ src: new URL(track.cover, location.href).href }] : [] });
    navigator.mediaSession.playbackState = state.mode === 'audio' ? state.playing ? 'playing' : 'paused' : 'none';
  }
  function setVolume(value) {
    state.volume = Math.max(0, Math.min(1, value));
    audio.volume = state.volume;
    $('volumeInput').value = state.volume;
    rangePaint($('volumeInput'));
    $('muteButton').innerHTML = icon(state.volume === 0 ? 'mute' : 'volume');
    $('muteButton').setAttribute('aria-label', state.volume === 0 ? '取消静音' : '静音');
    persist();
  }
  function clearFilters() {
    state.filters = { year: '', bank: '', singer: '', author: '', collection: '' }; state.query = ''; state.pageIndex = 1;
    local.category = '';
    local.folder = '';
    local.album = '';
    $('searchInput').value = ''; renderLibrary();
  }

  $('searchForm').addEventListener('submit', event => {
    event.preventDefault();
    const value = $('searchInput').value.trim();
    if (state.view === 'local') return;
    if (/^(?:BV[0-9a-z]{10}|av[1-9]\d{0,15})$/i.test(value) ||
        /(?:^|https?:\/\/)(?:(?:www\.|m\.|player\.)?bilibili\.com|(?:www\.)?(?:b23\.tv|bili2233\.cn))\//i.test(value)) {
      playLink(value);
    }
  });
  $('emptyReset').addEventListener('click', clearFilters);
  document.querySelector('.main-nav').addEventListener('click', event => { const button = event.target.closest('[data-view]'); if (button) changeView(button.dataset.view); });
  $('catalogNav').addEventListener('click', event => {
    const button = event.target.closest('[data-collection]'); if (!button) return;
    changeView('catalog'); state.filters.collection = button.dataset.collection; renderLibrary();
  });
  $('localNav').addEventListener('click', event => {
    const button = event.target.closest('[data-category]');
    if (button) selectLocalCategory(button.dataset.category);
  });
  $('localCategoryFilter').addEventListener('change', event => selectLocalCategory(event.target.value));
  $('trackList').addEventListener('click', event => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const id = button.closest('[data-id]')?.dataset.id;
    const track = getTrack(id);
    if (!track) return;
    if (button.dataset.action === 'play') playFromView(track);
    if (button.dataset.action === 'lyrics' && track.local) lyricsPanel.show(track, { trigger: button });
    if (button.dataset.action === 'info') showTrackInfo(id);
    if (button.dataset.action === 'reveal') revealTrack(track, button);
  });
  $('searchInput').addEventListener('input', event => { state.query = event.target.value.trim(); state.pageIndex = 1; renderLibrary(); });
  for (const [id, field] of [['yearFilter', 'year'], ['bankFilter', 'bank'], ['singerFilter', 'singer'], ['authorFilter', 'author'], ['collectionFilter', 'collection']]) $(id).addEventListener('change', event => { state.filters[field] = event.target.value; state.pageIndex = 1; renderLibrary(); });
  $('resetFiltersButton').addEventListener('click', clearFilters);
  $('resetLocalFilters').addEventListener('click', clearFilters);
  $('refreshLibraryButton').addEventListener('click', () => {
    if (state.view === 'local') loadLocalLibrary(true);
    else loadCatalog(true);
  });
  for (const [id, key] of [['localFolderFilter', 'folder'], ['localAlbumFilter', 'album']]) {
    $(id).addEventListener('change', event => {
      local[key] = event.target.value;
      state.pageIndex = 1;
      renderLibrary();
    });
  }
  $('sortSelect').addEventListener('change', event => { state.sort = event.target.value; state.pageIndex = 1; renderLibrary(); });
  for (const [id, mode] of [['listViewButton', 'list'], ['cardsViewButton', 'cards']]) $(id).addEventListener('click', () => { state.libraryView = mode; persist(); renderLibrary(); });
  for (const [id, direction] of [['prevPageButton', -1], ['nextPageButton', 1]]) $(id).addEventListener('click', () => { state.pageIndex += direction; renderLibrary(); $('libraryTitle').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  $('openTrackDetails').addEventListener('click', () => showNow(!$('nowPanel').classList.contains('is-open')));
  $('localSourceButton').addEventListener('click', event => revealTrack(currentTrack(), event.currentTarget));
  $('closeNowButton').addEventListener('click', () => showNow(false));
  $('nowBackdrop').addEventListener('click', () => showNow(false));
  for (const id of ['miniArtwork', 'nowArtwork']) {
    $(id).addEventListener('click', event => {
      const trigger = event.target.closest('[data-action="lyrics"]');
      const track = currentTrack();
      if (trigger && track?.local) lyricsPanel.show(track, { trigger });
    });
  }
  $('playAll').addEventListener('click', () => { const list = visibleTracks(); if (!list.length) return; setPlayOrder(list.map(t => t.id)); playTrack(getTrack(state.playOrder[0])); });
  $('playButton').addEventListener('click', togglePlay);
  $('prevButton').addEventListener('click', () => changeTrack(-1));
  $('nextButton').addEventListener('click', () => changeTrack(1));
  $('queueButton').addEventListener('click', showQueue);
  $('helpButton').addEventListener('click', showHelp);
  $('libraryToolsButton').addEventListener('click', showTools);
  $('closeDialog').addEventListener('click', () => $('appDialog').close());
  $('appDialog').addEventListener('click', event => { const rect = $('appDialog').getBoundingClientRect(); if (event.target === $('appDialog') && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) $('appDialog').close(); });
  $('playbackMode').addEventListener('change', event => {
    state.playbackMode = event.target.value;
    if (state.sourceOrder.length) setPlayOrder(state.sourceOrder, state.current);
    persist();
    renderTransport();
  });
  $('seekInput').addEventListener('input', event => { if (state.mode === 'audio' && Number.isFinite(audio.duration)) { audio.currentTime = audio.duration * Number(event.target.value) / 100; renderProgress(); } });
  $('volumeInput').addEventListener('input', event => setVolume(Number(event.target.value)));
  $('muteButton').addEventListener('click', () => { if (state.volume) { lastVolume = state.volume; setVolume(0); } else setVolume(lastVolume || .7); });
  $('embedMode').addEventListener('click', switchToEmbed);
  $('audioMode').addEventListener('click', () => { if (state.mode !== 'audio') playTrack(currentTrack()); });
  $('partSelect').addEventListener('change', event => {
    const track = currentTrack();
    if (!track) return;
    const page = Number(event.target.value);
    const part = track.pages.find(p => p.page === page);
    const next = sanitizeTrack({ ...track, page, catalog: null, title: part?.title || track.videoTitle || track.title,
      artist: track.uploader || track.artist, duration: part?.duration || 0, partTitle: part?.title || '' });
    if (!next) return;
    const order = state.sourceOrder.length ? state.sourceOrder : [track.id];
    const selected = updateOnlineTrack(next);
    setPlayOrder(order.map(id => id === track.id ? selected.id : id), selected.id);
    playTrack(selected);
  });
  audio.addEventListener('play', () => {
    if (state.mode !== 'audio') return;
    state.playing = true; state.loading = false;
    const track = currentTrack();
    if (track) updateMediaSession(track);
    renderTransport(); renderLibrary();
  });
  audio.addEventListener('pause', () => { state.playing = false; renderTransport(); renderLibrary(); if ('mediaSession' in navigator && state.mode === 'audio') navigator.mediaSession.playbackState = 'paused'; });
  audio.addEventListener('loadedmetadata', () => { renderProgress(); renderTransport(); });
  audio.addEventListener('durationchange', renderProgress);
  audio.addEventListener('timeupdate', renderProgress);
  audio.addEventListener('ended', () => {
    state.playing = false;
    if (state.playbackMode === 'one') { audio.currentTime = 0; audio.play().catch(() => renderTransport()); }
    else changeTrack(1, true);
  });
  audio.addEventListener('error', () => {
    const track = currentTrack();
    if (state.mode !== 'audio' || !audio.getAttribute('src') || !track) return;
    showAudioFailure(track.local ? '暂时无法播放这首本地歌曲，请检查文件或重新扫描。' : '音频连接暂时不可用，可能受网络、视频权限或平台限制影响。');
  });
  document.addEventListener('error', event => {
    const img = event.target;
    if (img instanceof HTMLImageElement) {
      img.hidden = true;
      const holder = img.parentElement;
      if (holder && !holder.querySelector('svg')) holder.insertAdjacentHTML('beforeend', icon('music'));
    }
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('appDialog').open) {
      if (lyricsPanel.isOpen()) lyricsPanel.close();
      else showNow(false);
    }
    if (event.target.closest('input,textarea,select,[contenteditable="true"]') || event.ctrlKey || event.metaKey || event.altKey || $('appDialog').open) return;
    if (event.key === '?') { event.preventDefault(); showHelp(); return; }
    if (state.mode !== 'audio' || !currentTrack()) return;
    if (event.code === 'Space' && !event.target.closest('button,a')) { event.preventDefault(); togglePlay(); }
    if (['ArrowLeft', 'ArrowRight'].includes(event.key) && Number.isFinite(audio.duration)) { event.preventDefault(); audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + (event.key === 'ArrowLeft' ? -5 : 5))); }
    if (['ArrowUp', 'ArrowDown'].includes(event.key)) { event.preventDefault(); setVolume(state.volume + (event.key === 'ArrowUp' ? .05 : -.05)); }
  });
  if ('mediaSession' in navigator) {
    const handlers = { play: () => { if (state.mode === 'audio' && audio.paused) togglePlay(); }, pause: () => { if (state.mode === 'audio') audio.pause(); }, previoustrack: () => { if (state.mode === 'audio') changeTrack(-1); }, nexttrack: () => { if (state.mode === 'audio') changeTrack(1); }, seekto: details => { if (state.mode === 'audio' && Number.isFinite(audio.duration) && Number.isFinite(details.seekTime)) audio.currentTime = Math.max(0, Math.min(audio.duration, details.seekTime)); } };
    for (const [name, handler] of Object.entries(handlers)) { try { navigator.mediaSession.setActionHandler(name, handler); } catch { /* Older browsers support a subset of media actions. */ } }
  }
  setVolume(state.volume);
  renderLibrary();
  renderTransport();
  rangePaint($('seekInput'));
  loadCatalog();
  loadLocalLibrary();
})();
