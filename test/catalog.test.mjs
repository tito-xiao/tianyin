import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  normalizeCatalog, mergeTrack, mergeImportedLibrary, facets, filterTracks, trackBanks, trackSingers, coverURL, savedPlaybackMode, shuffledOrder,
} from '../public/library-model.mjs';

const catalog = JSON.parse(await readFile(new URL('../public/catalog.json', import.meta.url), 'utf8'));
const library = catalog.tracks.map(track => mergeTrack(null, track));
const byTitle = title => library.find(track => track.title === title);
const manual = { id: 'BV1VpTszFExP-1', bvid: 'BV1VpTszFExP', page: 1, title: '原有曲目', artist: '原有 UP 主', addedAt: 123 };
const savedState = () => ({
  tracks: [structuredClone(manual)], volume: .4, playbackMode: 'one', libraryView: 'cards', catalogVersion: '',
});

test('every imported BV and AV video gets a local album-cover URL before playback metadata is fetched', () => {
  const urls = library.map(coverURL);
  assert.equal(urls.filter(Boolean).length, 350);
  assert.equal(urls.filter(url => url.startsWith('/api/cover?aid=')).length, 4);
  assert.equal(coverURL({ bvid: 'BV1B7411m7LV', aid: 123 }), '/api/cover?bvid=BV1B7411m7LV');
  assert.equal(coverURL({ aid: 27836891 }), '/api/cover?aid=27836891');
  for (const invalid of [null, {}, { bvid: 'https://evil.example' }, { aid: -1 }, { aid: '123' }]) assert.equal(coverURL(invalid), '');
});

test('catalog reconciles source workbook, all source rows, deduplicated videos and unresolved entries', async () => {
  const source = await readFile(new URL('../曲库.xlsx', import.meta.url));
  assert.equal(catalog.version, createHash('sha256').update(source).digest('hex'));
  assert.equal(catalog.stats.rowCount, 358);
  assert.equal(catalog.stats.validRowCount, 356);
  assert.equal(catalog.stats.uniqueCount, 350);
  assert.equal(catalog.stats.duplicateCount, 6);
  assert.equal(catalog.stats.issueCount, 2);
  const rows = catalog.tracks.flatMap(track => track.catalog.entries);
  assert.equal(rows.length, 356);
  assert.equal(rows.length + catalog.issues.length, catalog.stats.rowCount);
  assert.equal(new Set(catalog.tracks.map(track => track.id)).size, 350);
  assert.equal(new Set(rows.map(entry => `${entry.sheet}:${entry.row}`)).size, 356);
  assert.equal(catalog.sheets.length, 24);
  assert.equal(catalog.sheets.find(sheet => sheet.name === '模板').count, 0);
  assert.deepEqual(catalog.issues.map(issue => [issue.title, issue.sheet, issue.row]), [
    ['半死桐', '2016', 7], ['元素周期表', '2013', 15],
  ]);
  assert.match(catalog.issues[0].reason, /缺少/);
  assert.match(catalog.issues[1].fields['链接'], /v\.youku\.com/);
  assert.equal(catalog.issues[1].entries[0].fields['曲名'], '元素周期表');
});

test('duplicate videos retain all categories and explicit merged-cell authors retain provenance', () => {
  const duplicated = byTitle('漂亮面对');
  assert.deepEqual(duplicated.catalog.collections, ['合作曲', '官方']);
  assert.deepEqual(duplicated.catalog.entries.map(entry => [entry.sheet, entry.row]), [['合作曲', 5], ['官方', 4]]);
  const sameSheetDuplicate = byTitle('腐草为萤');
  assert.equal(sameSheetDuplicate.catalog.entries.length, 2);
  assert.deepEqual(sameSheetDuplicate.catalog.collections, ['翻唱']);
  const inherited = byTitle('唱给雅音宮羽Ⅱ');
  assert.deepEqual(inherited.catalog.authors, ['純白']);
  const entry = inherited.catalog.entries.find(entry => entry.sheet === '系列' && entry.row === 4);
  assert.equal(entry.rawFields['作者'], '');
  assert.equal(entry.fields['作者'], '純白');
  assert.deepEqual(entry.mergedFrom['作者'], { cell: 'E3', range: 'E3:E5' });
  assert.equal(catalog.stats.mergedCellInheritedCount, 61);
});

test('Excel time values remain date information, partial dates remain partial, and four AV links retain playable identities', () => {
  const survivor = byTitle('幸存者');
  assert.deepEqual(survivor.catalog.dates, ['2016-11-23']);
  assert.equal(survivor.catalog.entries[0].rawFields['时间'], 42697);
  assert.equal(survivor.duration, 0, 'Excel date serials must never become audio duration');
  assert.deepEqual(byTitle('最近你好吗').catalog.dates, ['2019-..-..']);
  assert.equal(library.filter(track => track.aid && !track.bvid).length, 4);
  const av = byTitle('夏日活荔');
  assert.equal(av.id, 'av27836891-1');
  assert.equal(av.aid, 27836891);
  assert.equal(av.sourceUrl, 'https://www.bilibili.com/video/av27836891/?p=1');
  assert(library.every(track => track.duration === 0 && track.audioUrl === null), 'audio is resolved on demand, not fabricated from the workbook');
});

test('first import discards personal tracks and preserves player settings', () => {
  const saved = savedState();
  const before = structuredClone(saved);
  const result = mergeImportedLibrary(saved, catalog);
  assert.deepEqual(saved, before, 'import must not mutate the existing state');
  assert.equal(result.tracks.length, catalog.tracks.length);
  assert(!Object.hasOwn(result, 'favorites'));
  assert(!Object.hasOwn(result, 'history'));
  assert(!result.tracks.some(track => track.id === manual.id));
  assert.equal(result.volume, .4);
  assert.equal(result.playbackMode, 'one');
  assert.equal(result.libraryView, 'cards');
  assert.equal(result.catalogVersion, catalog.version);
});

test('reloading the same workbook repairs an old browser list and drops stale entries', () => {
  const imported = mergeImportedLibrary(savedState(), catalog);
  const removed = catalog.tracks[0].id;
  const edited = {
    ...imported,
    tracks: imported.tracks.filter(track => track.id !== removed),
  };
  const stale = { ...edited.tracks[0], ...manual };
  const legacy = { ...edited, tracks: [...edited.tracks, stale, structuredClone(manual)] };
  const reopened = mergeImportedLibrary(legacy, catalog);
  assert.deepEqual(reopened.tracks.map(t => t.id), catalog.tracks.map(t => t.id));
  assert(!reopened.tracks.some(track => track.id === manual.id));
  assert.deepEqual(mergeImportedLibrary(reopened, catalog), reopened);
});

test('an updated catalog includes newly imported videos exactly once', () => {
  const imported = mergeImportedLibrary(savedState(), catalog);
  const newTrack = {
    ...catalog.tracks[0], id: 'BV1234567890-1', bvid: 'BV1234567890',
    catalog: { ...catalog.tracks[0].catalog, songTitle: '新条目' },
  };
  const updated = mergeImportedLibrary(imported, { ...catalog, version: `${catalog.version}-updated`, tracks: [...catalog.tracks, newTrack] });
  assert.equal(updated.tracks.length, catalog.tracks.length + 1);
  assert.equal(updated.tracks.filter(track => track.id === newTrack.id).length, 1);
});

test('workbook deletions, renames and part changes replace old rows while retaining playback details', () => {
  const saved = mergeImportedLibrary(savedState(), catalog);
  const [first, removed, multipart] = catalog.tracks;
  Object.assign(saved.tracks[0], { duration: 177, mode: 'audio', audioUrl: '/resolved', uploader: 'UP' });
  const renamed = { ...first, catalog: { ...first.catalog, songTitle: '新曲名', authors: ['新作者'] } };
  const part = { ...multipart, page: 2 };
  const next = mergeImportedLibrary(saved, { version: 'edited', tracks: [part, renamed] });
  assert.deepEqual(next.tracks.map(t => t.id), [`${part.bvid}-2`, first.id]);
  assert(!next.tracks.some(t => [removed.id, multipart.id].includes(t.id)));
  const track = next.tracks[1];
  assert.deepEqual([track.title, track.artist, track.duration, track.uploader, track.audioUrl], ['新曲名', '新作者', 177, 'UP', '/resolved']);
  assert.deepEqual(mergeImportedLibrary(next, { version: 'empty', tracks: [] }).tracks, []);
});

test('reimport recognizes an AV seed already resolved to a BV identity instead of duplicating its video', () => {
  const imported = mergeImportedLibrary(savedState(), catalog);
  const avId = 'av27836891-1';
  const resolvedId = 'BV1234567890-1';
  const av = imported.tracks.find(track => track.id === avId);
  const canonical = { ...av, id: resolvedId, bvid: 'BV1234567890' };
  const resolved = {
    ...imported,
    tracks: imported.tracks.map(track => track.id === avId ? canonical : track),
  };
  const restored = mergeImportedLibrary(resolved, catalog);
  assert.equal(restored.tracks.length, imported.tracks.length, 'one video must retain one identity after reimport');
  assert.equal(restored.tracks.filter(track => track.aid === av.aid && track.page === 1).length, 1);
  assert(restored.tracks.some(track => track.id === resolvedId));
  assert(!restored.tracks.some(track => track.id === avId));
});

test('live video metadata enriches playback without overwriting curated song names, authors or source information', () => {
  const original = byTitle('账号已注销');
  const refreshed = mergeTrack(original, {
    id: original.id, title: 'B 站上的完整视频标题', artist: '视频上传者', mode: 'audio',
    audioUrl: `/api/audio?bvid=${original.bvid}&page=1`, duration: 180,
  });
  assert.equal(refreshed.title, '账号已注销');
  assert.equal(refreshed.artist, 'SuyaOuO');
  assert.equal(refreshed.videoTitle, 'B 站上的完整视频标题');
  assert.equal(refreshed.uploader, '视频上传者');
  assert.equal(refreshed.duration, 180);
  assert.deepEqual(refreshed.catalog.originalArtists, ['太一']);
  assert.deepEqual(refreshed.catalog.entries, original.catalog.entries);
});

test('combined category, year, author and voice filters work and collection counts count videos instead of duplicate rows', () => {
  const matches = filterTracks(library, { collection: '翻唱', year: '2022', bank: 'AI*ACE', author: 'SuyaOuO' });
  assert.deepEqual(matches.map(track => track.title), ['账号已注销']);
  assert.equal(new Map(facets(library, 'collection')).get('翻唱'), 37);
  assert.deepEqual(trackBanks(byTitle('国道217')), []);
  assert.deepEqual(trackSingers(byTitle('国道217')), ['洛天依、雀河、文栗']);
  const yearOptions = facets(library, 'year').map(([year]) => year);
  assert(yearOptions.includes('2012'));
  assert.equal(yearOptions[0], '2026');
  assert(filterTracks(library, { author: '__none' }).every(track => !track.catalog.authors.length));
});

test('year worksheet singers are filled without changing Excel source fields or relying on release dates', () => {
  const yearTracks = library.filter(track => track.catalog.sheetYears.length);
  assert.equal(yearTracks.length, 236);
  assert(yearTracks.every(track => trackSingers(track).some(singer => singer.includes('洛天依'))));
  assert(catalog.tracks.filter(track => track.catalog.sheetYears.length).every(track => track.catalog.singers.some(singer => singer.includes('洛天依'))));
  for (const track of yearTracks) for (const entry of track.catalog.entries.filter(entry => /^\d{4}$/.test(entry.sheet))) {
    assert(!Object.hasOwn(entry.fields, '演唱'), 'user-provided worksheet defaults must not be fabricated as original Excel fields');
  }
  for (const provenance of [
    { sheetYears: [2026] }, { collections: ['2012'] }, { entries: [{ sheet: '2019', row: 3 }] },
  ]) assert.deepEqual(normalizeCatalog({ songTitle: '旧版已保存曲目', ...provenance }).singers, ['洛天依']);
  const datedTheme = normalizeCatalog({ songTitle: '只有发行年份的主题歌曲', years: [2024], dates: ['2024-01-01'], collections: ['V家'] });
  assert.deepEqual(datedTheme.singers, []);
  const chorus = normalizeCatalog({ songTitle: '合唱', sheetYears: [2023], singers: ['洛天依、雀河、文栗'] });
  assert.deepEqual(chorus.singers, ['洛天依、雀河、文栗']);
});

test('singer filters are independent from voicebanks and facet counts include named duet singers', () => {
  const luo = filterTracks(library, { singer: '洛天依' });
  const yearTracks = library.filter(track => track.catalog.sheetYears.length);
  assert(yearTracks.every(track => luo.includes(track)));
  assert(luo.some(track => track.title === '国道217'));
  assert.deepEqual(filterTracks(library, { singer: '雀河' }).map(track => track.title), ['国道217']);
  assert.equal(filterTracks(library, { bank: '洛天依' }).length, 0);
  const duet = byTitle('国道217');
  assert.deepEqual(filterTracks([duet], { singer: '__none' }), []);
  assert.deepEqual(filterTracks([duet], { bank: '__none' }), [duet]);
  for (const [singer, count] of facets(library, 'singer')) assert.equal(filterTracks(library, { singer }).length, count);
  assert.equal(new Map(facets(library, 'singer')).get('洛天依'), luo.length);
  const fixture = mergeTrack(null, { title: '合唱测试', catalog: { songTitle: '合唱测试', voicebanks: ['V4'], singers: ['洛天依x乐正绫x海伊x初音'] } });
  assert.deepEqual(facets([fixture], 'singer').map(([name]) => name).sort(), ['乐正绫', '初音', '洛天依', '海伊'].sort());
  assert.deepEqual(filterTracks([fixture], { singer: '海伊', bank: 'V4' }), [fixture]);
});

test('search includes notes, original artists, series, aliases and normalized text, with all query words required', () => {
  assert.deepEqual(filterTracks(library, { query: '装甲联盟' }).map(track => track.title), ['幸存者']);
  assert(filterTracks(library, { query: '太一' }).some(track => track.title === '账号已注销'));
  assert(filterTracks(library, { query: '唱给雅音宫羽' }).some(track => track.title === '唱给雅音宮羽Ⅱ'));
  assert.deepEqual(filterTracks(library, { query: 'ＳｕｙａＯｕＯ 太一' }).map(track => track.title), ['账号已注销']);
  assert.equal(filterTracks(library, { query: '装甲联盟 不存在的作者' }).length, 0);
  const aliased = mergeTrack(byTitle('幸存者'), { catalog: { ...byTitle('幸存者').catalog, aliases: ['别名甲'] } });
  assert.equal(filterTracks([aliased], { query: '别名甲' }).length, 1);
});

test('sorting honors Excel order, natural titles and date information', () => {
  const reversed = [...library].reverse();
  assert.deepEqual(filterTracks(reversed).slice(0, 3).map(track => track.title), ['幸存者', '勇士天下', '绝世唐门']);
  const fixture = [
    ['Song10', '2019-..-..', 1], ['Song2', '2022-01-01', 2], ['Song1', '', 3], ['Song3', '2019-03-01', 4],
  ].map(([title, date, sourceIndex]) => ({
    id: title, title, artist: '作者', catalog: normalizeCatalog({ songTitle: title, dates: date ? [date] : [], sourceIndex }),
  }));
  assert.deepEqual(filterTracks(fixture, { sort: 'title' }).map(track => track.title), ['Song1', 'Song2', 'Song3', 'Song10']);
  assert.deepEqual(filterTracks(fixture, { sort: 'time' }).map(track => track.title), ['Song2', 'Song3', 'Song10', 'Song1']);
});

test('local categories count descendants and combine with exact folders, albums and search', () => {
  const tracks = [
    { title: '首页', folder: '' }, { title: '明月', folder: '中文', album: '夜' },
    { title: '拂晓', folder: '中文/歌手/专辑', album: '夜' }, { title: '晨光', folder: '中文\\歌手' },
    { title: '另一首', folder: '中文翻唱', album: '夜' },
  ];
  assert.deepEqual(Object.fromEntries(facets(tracks, 'category')), { '.': 1, '中文': 3, '中文翻唱': 1 });
  assert.deepEqual(filterTracks(tracks, { category: '中文', album: '夜', query: '拂晓' }), [tracks[2]]);
  assert.deepEqual(filterTracks(tracks, { category: '.', folder: '.' }), [tracks[0]]);
});

test('shuffle preserves the current song and starts each new round with a different song', () => {
  assert.equal(savedPlaybackMode({ shuffle: true, repeat: 'off' }), 'shuffle');
  assert.equal(savedPlaybackMode({ shuffle: true, repeat: 'one' }), 'one');
  assert.equal(savedPlaybackMode({ playbackMode: 'all', shuffle: true }), 'all');
  const ids = ['a', 'b', 'c'];
  const order = shuffledOrder(ids, 'b');
  assert.deepEqual(ids, ['a', 'b', 'c']);
  assert.equal(order[0], 'b');
  const next = shuffledOrder(ids, null, order.at(-1));
  assert.notEqual(next[0], order.at(-1));
  assert.deepEqual([...next].sort(), ids);
  assert.deepEqual(shuffledOrder(['a'], null, 'a'), ['a']);
});

test('the project TXT report matches the import totals and lists every unresolved worksheet row', async () => {
  const report = await readFile(new URL('../曲库导入记录.txt', import.meta.url), 'utf8');
  assert(report.includes(`导入视频　${catalog.stats.uniqueCount} 个`));
  assert(report.includes(`重复已合并　${catalog.stats.duplicateCount} 条`));
  for (const issue of catalog.issues) assert(report.includes(`${issue.sheet} 工作表第 ${issue.row} 行　《${issue.title}》　${issue.reason}`));
});
