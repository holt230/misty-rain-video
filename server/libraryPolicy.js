// Pure identity rules shared by storage and background source maintenance.
import { pinyin, polyphonic } from 'pinyin-pro';
import { isExactWorkTitle, isLaterAnimeSeason, isSerialArchivePost, isTheatricalTitle, searchTitleKey, seasonQuery, workFormat, workTitleKeys } from './searchTitles.js';

const chineseNumbers = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
export const seasonNumber = value => {
  const text = String(value || '').normalize('NFKC');
  const number = text.match(/(?:^|[^a-z])s(\d{1,2})(?=e\d|[^a-z0-9]|$)/i)?.[1]
    || text.match(/第\s*(\d{1,2}|[一二三四五六七八九十])\s*季/)?.[1];
  return Number(number) || chineseNumbers[number] || 0;
};

export const episodeKey = (episode, defaultSeason = 1) => episode.episodeNumber > 0
  ? `episode:${episode.seasonNumber || defaultSeason}:${episode.episodeNumber}:${episode.episodePart || ''}`
  : `file:${String(episode.fileName || '').normalize('NFKC').toLowerCase()}:${Number(episode.size) || 0}`;

export const missingLibraryEpisodes = (local, source, card) => {
  // A saved movie is kept as-is; an alternative encode is not a new episode.
  if (card.category === 'movie' && local.length) return [];
  const season = seasonNumber(card.title) || 1;
  const saved = new Set(local.map(item => episodeKey(item, season)));
  return source.filter(item => !saved.has(episodeKey(item, season)));
};

export const libraryVideoName = (episode, category) => {
  const extension = String(episode.fileName || '').match(/\.[a-z0-9]{2,5}$/i)?.[0] || '';
  // Unnumbered specials/movies retain their names so identity survives a restart.
  if (category === 'movie' || !episode.episodeNumber || !extension) return episode.fileName;
  const season = episode.seasonNumber ? `第${String(episode.seasonNumber).padStart(2, '0')}季 ` : '';
  const part = episode.episodePart ? `（${episode.episodePart}）` : '';
  return `${season}第${String(episode.episodeNumber).padStart(2, '0')}集${part}${extension}`;
};

export const isAncillaryVideoPath = value => String(value || '').split('/').some(part =>
  /(?:^|[\s._\-【\[(（])(?:预告片?|花絮|幕后花絮|宣传片|广告|推广|片头|片尾|资源说明)(?=[\s._\-】\])）\d]|$)/.test(part));

const cleanTitle = value => searchTitleKey(value);
const animeReleaseMonth = /((?:19|20)\d{2})[.-](?:0?[1-9]|1[0-2])$/u;
const isReadingTitle = value => /^(?=[\p{Script=Han}\d]{2,24}$)\p{Script=Han}+(?:[1-9]\p{Script=Han}+)?$/u.test(value);
const releaseTags = /^(?:(?:19|20)\d{2}|[248]k(?:k|[1-9])?|(?:360|480|576|720|1080|1440|2160)p|(?:8|10|12)bit|(?:24|25|30|48|50|60|120)(?:fps|帧率?)|hq|uhd|fhd|hdr(?:10plus|10|vivid)?|sdr|dv|dolbyvision|杜比视界|杜比全景声|atmos|ddp?(?:[1257][01])?|dtshdma|dts(?:[1257][01])?|aac(?:[1257][01])?|truehd|flac|ac3|eac3|h26[45]|x26[45]|hevc|avc|av1|webdl|webrip|bluray|bdrip|remux|web|正片|高清|超清|臻彩|蓝光|原盘|中字|中文字幕|国语|粤语|双语|简繁|无水印|全集|完结|更新至?\d+集?|全\d+集|\d+集全?|(?:每?周|星期)[一二三四五六日天](?:更新)?|(?:高|低)码率?)*$/i;
const titleMatches = (title, value) => {
  const expected = cleanTitle(title), actual = cleanTitle(value);
  return expected.length >= 2 && actual.startsWith(expected) && releaseTags.test(actual.slice(expected.length));
};
const supplemental = /预告|花絮|片头|片尾|主题曲|幕后|宣传片|解说|混剪|(?:^|[\s._-])(?:sample|trl|trailer|preview|op|ed|mv)(?:[\s._-]|$)/i;
const years = value => String(value || '').match(/(?<!\d)(?:19|20)\d{2}(?!\d)/g) || [];
const seasonMarker = /第\s*[\d零一二三四五六七八九十百]+\s*季|(?<![a-z])(?:season[ ._-]*|s)\d{1,2}(?=e\d|[^a-z0-9]|$)/ig;
const seasonValue = label => {
  const digits = label.match(/\d+/)?.[0];
  if (digits) return Number(digits);
  const han = label.replace(/[第季\s]/g, '');
  if (han.includes('十')) {
    const [tens, ones] = han.split('十');
    return (tens ? chineseNumbers[tens] : 1) * 10 + (ones ? chineseNumbers[ones] : 0);
  }
  return chineseNumbers[han] ?? NaN;
};
const seasonsIn = text => [...String(text || '').matchAll(seasonMarker)].map(match => seasonValue(match[0]));
const qualityFolder = name => releaseTags.test(cleanTitle(name.replace(seasonMarker, '')))
  // A resolution plus a short uppercase release mark remains a quality folder.
  || /^(?:[248]K|(?:720|1080|2160)P)[ ._-]+[A-Z]{2,4}$/u.test(name.normalize('NFKC').trim());
const episodeMarker = /(?:s\d{1,2}[ ._-]*)?(?:ep?|episode)[ ._-]*\d{1,4}|第\s*\d{1,4}\s*[集话期]/i;
const numericName = /^(?:\d{1,4}(?![\dkp])|(?:s\d{1,2}[ ._-]*)?(?:ep?|episode)[ ._-]*\d{1,4}|第\s*\d{1,4}\s*[集话期])/i;
const collectionMarker = /合集|全季|多季|大合集|合辑/;
const sequelDigits = text => {
  const normalized = String(text || '').normalize('NFKC');
  const roman = [...normalized.matchAll(/(?<=\p{Script=Han})(IV|III|II)(?=\p{Script=Han}|$)/gu)].map(m => ({ II: 2, III: 3, IV: 4 }[m[1]]));
  const arabic = [...normalized.matchAll(/(?<=\p{Script=Han})([2-9])(?=\p{Script=Han}|$)/gu)].map(m => Number(m[1]));
  return [...new Set([...roman, ...arabic])];
};

// Releases may spell each character as Han, pinyin or an initial. Require the
// complete title sequence and at least two Han characters in the directory.
function mixedReadingMatches(title, label, alternativeReading) {
  const hanCount = text => (text.match(/\p{Script=Han}/gu) || []).length;
  if (!/[a-z]/i.test(label) || hanCount(label) < 2) return false;
  const options = { type: 'array', toneType: 'none' };
  const readings = alternativeReading ? polyphonic(title, options) : pinyin(title, options).map(value => [value]);
  const spellings = readings.map(list => [...new Set(list.flatMap(value => [value, value[0]]))]);
  function matches(variantAt = -1, variants = []) {
    let positions = new Set([0]);
    for (let i = 0; i < readings.length; i++) {
      const next = new Set();
      const tokens = i === variantAt ? variants : spellings[i];
      for (const pos of positions) {
        const char = label[pos];
        if (i !== variantAt && char && /\p{Script=Han}/u.test(char)) {
          if (char === title[i] || (variantAt < 0 && polyphonic(char, options)[0].some(value => readings[i].includes(value)))) next.add(pos + 1);
        }
        for (const token of tokens) if (label.startsWith(token, pos)) next.add(pos + token.length);
      }
      if (!next.size) return false;
      positions = next;
    }
    return [...positions].some(pos => releaseTags.test(label.slice(pos)) && (variantAt < 0 || hanCount(label.slice(0, pos)) >= 3));
  }
  if (matches()) return true;
  // Verified TV publications sometimes repeat a complete syllable (JIAJIA) or
  // write "ho" for "huo". Permit one such spelling with three literal Han
  // characters in the matched title; abbreviations and homophones alone fail.
  if (!alternativeReading || hanCount(label) < 3) return false;
  return readings.some((list, i) => {
    const variants = list.filter(s => s.length >= 2).flatMap(s => [
      s + s, ...(s.endsWith('uo') && s.length > 2 ? [s.slice(0, -2) + 'o'] : [])
    ]).filter(token => label.includes(token));
    return variants.length > 0 && matches(i, variants);
  });
}

function romanizedPrefixMatches(syllables, text, index = 0, offset = 0, fullCount = 0) {
  if (index === syllables.length) return offset === text.length && fullCount >= 2;
  const syllable = syllables[index];
  if (!syllable) return false;
  if (text.startsWith(syllable, offset) && romanizedPrefixMatches(syllables, text, index + 1, offset + syllable.length, fullCount + 1)) return true;
  if (syllable.length > 1 && text[offset] === syllable[0] && romanizedPrefixMatches(syllables, text, index + 1, offset + 1, fullCount)) return true;
  return false;
}

// Strip only a complete release suffix. A numeric update label can legitimately differ
// between the share header and its newer directory listing.
function readingMatches(title, directory, year, allowRomanized, seasonScoped = false, datedDirectory = false, allowAlternativeReading = false) {
  const titleKey = cleanTitle(title);
  if (!isReadingTitle(titleKey)) return false;
  const expected = pinyin(titleKey, { type: 'array', toneType: 'none' });
  const marker = directory.match(/^(?:([A-Z])[\s._)）-]+|【([A-Z])】|([A-Z])(?=\p{Script=Han}))/iu);
  const marked = Boolean(marker && expected[0]?.startsWith((marker[1] || marker[2] || marker[3]).toLowerCase()));
  const label = cleanTitle((marked ? directory.slice(marker[0].length) : directory).replace(/丨/g, ''));
  const dated = years(directory).includes(year);
  // A leading letter may represent the first character (C元图) or a publisher
  // marker (G古乐FHLU). Try both complete readings instead of discarding it.
  const mixedLabels = marked ? [label, cleanTitle(directory.replace(/丨/g, ''))] : [label];
  if (allowRomanized && mixedLabels.some(value => mixedReadingMatches(titleKey, value, allowAlternativeReading))) return true;
  if (!marked && !dated && !datedDirectory) return false;
  if (allowRomanized && dated && (label === expected.join('') + year
    || (year && label.endsWith(year) && romanizedPrefixMatches(expected, label.slice(0, -year.length))))) return true;
  const chars = [...label], length = [...titleKey].length;
  const text = chars.slice(0, length).join('');
  if (chars.length < length || !isReadingTitle(text) || !releaseTags.test(chars.slice(length).join(''))) return false;
  const readings = polyphonic(text, { type: 'array', toneType: 'none' });
  const differences = expected.flatMap((syllable, i) => readings[i]?.includes(syllable) ? [] : [i]);
  if (!differences.length) return true;
  if (allowAlternativeReading && length >= 4 && differences.length === 1 && (marked || dated)) {
    const index = differences[0];
    const alternatives = polyphonic(titleKey[index], { type: 'array', toneType: 'none' })[0];
    if (alternatives.some(syllable => readings[index]?.includes(syllable))) return true;
  }
  // A near reading alone never identifies a series. This path also requires a matching release year,
  // an unchanged two-character prefix and the requested season on the actual file or enclosing folder.
  if (!seasonScoped || !dated || length < 4 || differences.length !== 1 || text.slice(0, 2) !== titleKey.slice(0, 2)) return false;
  const i = differences[0];
  return readings[i].some(value => value.replace(/ng$/, 'n') === expected[i].replace(/ng$/, 'n'));
}

// An independently dated series and a channel's release can have different
// years. Inspect the complete numbered collection before offering its last
// single-episode archive. A range label never supplies any playable episodes.
function verifiedSerialArchive(work, details, publication, officialLatest) {
  const last = publication.latest_episode ?? publication.latestEpisode;
  if (!/^(?:19|20)\d{2}$/.test(work.year || '') || publication.year < work.year
    || !Number.isInteger(officialLatest) || officialLatest > 5000 || last > officialLatest) return [];
  const root = String(details.title || '').normalize('NFKC').trim();
  if (seasonsIn(root).length || years(root).some(y => y !== work.year && y !== publication.year)) return [];
  if (!titleMatches(work.title, root)) {
    const marked = root.match(/^([a-z])\s+(.+)$/iu);
    const title = cleanTitle(work.title);
    if (!marked || !isReadingTitle(title) || !pinyin(title[0], { toneType: 'none' }).startsWith(marked[1].toLowerCase())) return [];
    const label = cleanTitle(marked[2]);
    if ((label.match(/\p{Script=Han}/gu) || []).length < 3) return [];
    // One repeated final vowel in a romanized syllable, e.g. Meii. Keep every
    // syllable in order and require the rest of the root to match the work.
    const repeat = [...label.matchAll(/([aeiou])\1(?=\p{Script=Han}|$)/gu)];
    const normalized = repeat.length === 1 ? label.slice(0, repeat[0].index) + label.slice(repeat[0].index + 1) : label;
    if (!mixedReadingMatches(title, normalized, false)) return [];
  }
  const folders = new Map(details.entries.filter(e => e.isDirectory).map(e => [e.fid, e.name]));
  const ranges = [], standalone = [];
  for (const e of details.entries) {
    if (!e.isArchive || e.isVideo || !(e.size > 0)) continue;
    const number = e.name.match(/^(\d{1,4})(?:\s*[-~至]\s*(\d{1,4}))?\.(?:zip|rar|7z)$/i);
    if (!number) continue;
    const lo = Number(number[1]), hi = Number(number[2] || number[1]);
    if (lo < 1 || hi < lo || hi > last) continue;
    const parents = e.pathNames || (e.ancestorFids || []).map(fid => folders.get(fid));
    if (!parents.every(name => {
      if (name === root) return true;
      const group = name?.match(/^(\d{1,4})\s*[-~至]\s*(\d{1,4})$/);
      return group && +group[1] <= lo && hi <= +group[2];
    })) continue;
    if (number[2] && hi > lo && hi < last) ranges.push([lo, hi]);
    else if (!number[2] && lo === last && e.episodeNumber === last) standalone.push(e);
  }
  let covered = 0, groups = 0;
  for (const [lo, hi] of ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (hi <= covered) continue;
    if (lo !== covered + 1) return [];
    covered = hi; groups++;
  }
  return groups >= 2 && covered === last - 1 ? standalone : [];
}

/** A share identifies the edition; only the returned files can contribute episodes or be selected. */
export function matchingShareFiles(work, details, publication = {}, { allowUnspecifiedSeason = false, officialLatest = 0 } = {}) {
  work = { ...work, category: workFormat(work.title, work.category) };
  if (isSerialArchivePost(work, publication)) return verifiedSerialArchive(work, details, publication, officialLatest);
  const theatrical = work.category === 'movie' && isTheatricalTitle(work.title);
  const publicationCategory = workFormat(work.title, publication.category);
  const postedTitle = publication.workTitle || publication.work_title || '';
  const share = String(details.title || '').normalize('NFKC').trim();
  const year = work.year || publication.year;
  const laterSeason = allowUnspecifiedSeason && isLaterAnimeSeason(work, publication);
  if ((postedTitle && !isExactWorkTitle(work.title, postedTitle)) || (publicationCategory && publicationCategory !== work.category)
    || (work.year && publication.year && work.year !== publication.year && !laterSeason)) return [];
  if (laterSeason && (!Number.isInteger(officialLatest) || officialLatest <= 0 || officialLatest > 5000)) return [];
  const wanted = seasonsIn(work.title)[0] ?? seasonsIn(postedTitle)[0];
  const trusted = Boolean(postedTitle && /^\d{4}$/.test(publication.year || '') && publicationCategory === work.category
    && ['erxiaopan', 'duoduo', 'quark4k', 'Quark_Movies', 'guoman4K'].includes(publication.source));
  const titles = [work.title, postedTitle, ...(trusted ? publication.workTitleAliases || [] : [])].filter(Boolean).flatMap(workTitleKeys);
  const named = text => titles.some(title => titleMatches(title, text) || titleMatches(title, text.replace(seasonMarker, '')));
  const postedReadings = work.category === 'anime'
    ? [...new Set([postedTitle, work.title].filter(Boolean).flatMap(value => {
      const base = String(value).replace(/\s*年番$/u, '').trim();
      return [...workTitleKeys(value), ...(base && base !== value ? workTitleKeys(base) : [])];
    }))]
    : [postedTitle];
  const releaseDirectoryTitles = new Map();
  const datedDirectoryTitle = name => {
    if (!trusted || work.category !== 'anime' || !animeReleaseMonth.test(name)) return name;
    if (releaseDirectoryTitles.has(name)) return releaseDirectoryTitles.get(name);
    const bare = name.replace(animeReleaseMonth, '').trim();
    const title = named(bare) || postedReadings.some(title => readingMatches(title, bare, year, false, false, true)) ? bare : name;
    releaseDirectoryTitles.set(name, title);
    return title;
  };
  const conflict = text => supplemental.test(text.replace(work.title, ''))
    || /特别篇|番外|外传/.test(text.replace(work.title, ''))
    || (!theatrical && isTheatricalTitle(text.replace(work.title, '')))
    || (year && years(text).some(y => y !== year && !work.title.includes(y)
      && !(laterSeason && y === publication.year && seasonsIn(text).includes(wanted))));
  if (conflict(datedDirectoryTitle(share))) return [];
  const rootSeasons = seasonsIn(share);
  const season = wanted ?? (allowUnspecifiedSeason && work.category !== 'tv' ? rootSeasons[0] : 1);
  const wrongSeason = list => new Set(list).size > 1 || (season !== undefined && list.some(n => n !== season));
  if (wrongSeason(rootSeasons)) return [];
  const seasonTitle = seasonQuery(work.title) || seasonQuery(postedTitle);
  const evidence = new Map();
  function directoryEvidence(name) {
    if (evidence.has(name)) return evidence.get(name);
    const datedTitle = datedDirectoryTitle(name);
    const prefixed = name.replace(/^(?:[a-z]\s+|【[a-z]】)\s*/i, '');
    const prefix = name.match(/^[A-Z]\s+([\p{Script=Han}]{2,})$/u)?.[1];
    const publicPrefix = publication.source === 'public_guoman4K' && prefix && work.title.startsWith(prefix)
      && prefix.length >= Math.ceil(work.title.length / 2) && titleMatches(work.title, (publication.title || '').replace(/^(?:【[^】]+】\s*)+/u, ''));
    let match = '';
    if (datedTitle !== name || named(name) || (postedTitle && named(prefixed)) || publicPrefix) match = 'title';
    else if (trusted && [...postedReadings, ...(theatrical ? [work.title] : [])].filter(Boolean).some(title => readingMatches(title, name, year, work.category !== 'movie', false, false, work.category === 'tv'))) {
      match = work.category !== 'movie' ? 'title' : theatrical && isTheatricalTitle(name) ? 'feature-reading' : 'verify-runtime';
    } else if (trusted && seasonTitle && (titleMatches(seasonTitle.base, prefixed) || readingMatches(seasonTitle.base, name, year, false, true))) {
      match = 'verify-season';
    }
    evidence.set(name, match);
    return match;
  }
  const rootMatch = directoryEvidence(share);
  const directoryEpisode = name => directoryEvidence(name) === 'title'
    ? Number(name.match(/更新至?\s*第?\s*(\d{1,4})\s*[集话]/u)?.[1] || 0) : 0;
  const singleFeature = theatrical && trusted && !publication.runtimeMinutes
    && details.entries.filter(entry => entry.isVideo && !supplemental.test(entry.name)).length === 1;
  const soleMovieVideo = trusted && work.category === 'movie' && rootMatch === 'title' && year
    && details.entries.filter(entry => entry.isVideo && !supplemental.test(entry.name.replace(work.title, ''))).length === 1;
  const folders = new Map(details.entries.filter(entry => entry.isDirectory).map(entry => [entry.fid, entry.name]));
  const isShareRoot = part => String(part || '').normalize('NFKC').trim() === share;
  const mediaSubdirs = new Set();
  for (const entry of details.entries) {
    if (!entry.isVideo && !entry.isArchive) continue;
    const parents = entry.pathNames || (entry.ancestorFids || []).map(id => folders.get(id));
    const sub = parents.filter(part => part && !isShareRoot(part) && !qualityFolder(part));
    if (sub.length) mediaSubdirs.add(sub[0]);
  }
  const expectedSequels = sequelDigits(postedTitle || work.title);
  const shareSequels = sequelDigits(share);
  const sequelConflict = expectedSequels.length > 0 && shareSequels.some(n => !expectedSequels.includes(n));
  const workSeason = seasonsIn(work.title)[0];
  const postedSeason = seasonsIn(postedTitle)[0];
  const seasonMismatch = Boolean(postedSeason && postedSeason !== (workSeason ?? 1));
  const opaqueSeriesRoot = trusted && ['tv', 'anime'].includes(work.category) && !laterSeason && !seasonMismatch
    && !collectionMarker.test(share) && !sequelConflict && mediaSubdirs.size === 0;
  const parentKey = entry => entry.parentFid || '0';
  const subtitledFolders = new Set(), ambiguousSubtitles = new Set();
  if (trusted && work.category === 'movie' && publication.runtimeMinutes) {
    for (const entry of details.entries) {
      if (!entry.isSubtitle || !/\.(?:srt|vtt|ass|ssa)$/i.test(entry.name)) continue;
      const name = entry.name.replace(/\.(?:srt|vtt|ass|ssa)$/i, '').replace(/[._-](?:chs|cht|eng|zh(?:-hans|-hant)?|en)$/i, '');
      if (!conflict(name) && named(name)) subtitledFolders.add(parentKey(entry));
      else ambiguousSubtitles.add(parentKey(entry));
    }
  }
  const viaSubtitle = new Set();
  // A variety directory may abbreviate the show title and call its season an anniversary.
  // Only an explicitly numbered published season and a dated issue can support that reading.
  const varietyRoot = trusted && work.category === 'variety' && postedTitle.match(/^(.+?)\s*第[一二三四五六七八九十\d]+季$/u);
  const anniversary = varietyRoot && share.match(/^([\p{Script=Han}]{2,})\s*(\d{1,2})年$/u);
  const varietyMatch = anniversary && varietyRoot[1].startsWith(anniversary[1]) && varietyRoot[1].length - anniversary[1].length <= 1
    && Number(anniversary[2]) === seasonNumber(postedTitle);
  const foundSeasons = new Set();
  const files = details.entries.filter(entry => {
    // An archive is eligible for extraction, never proof of playable contents.
    const archive = entry.isArchive;
    if (archive ? (!['anime', 'tv'].includes(work.category) || !postedTitle || !/\.(zip|rar|7z)$/i.test(entry.name)) : !entry.isVideo) return false;
    const stem = entry.name.normalize('NFKC').replace(/\.[a-z0-9]{2,5}$/i, '');
    const parents = entry.pathNames || (entry.ancestorFids || []).map(id => folders.get(id));
    if (parents.some(part => !part) || conflict(stem) || parents.some(part => conflict(datedDirectoryTitle(part)))) return false;
    const fileSeasons = [...rootSeasons, ...parents.flatMap(seasonsIn), ...seasonsIn(stem), ...(entry.seasonNumber ? [entry.seasonNumber] : [])];
    if (wrongSeason(fileSeasons)) return false;
    if (laterSeason) {
      const number = entry.episodeNumber;
      if (!Number.isInteger(number) || number <= 0 || number > officialLatest) return false;
      if (!fileSeasons.includes(wanted)) {
        // A verified series may use continuous numbering in a release with an older update label.
        const hasNumbering = [share, ...parents].some(name => {
          const latest = directoryEpisode(name);
          return latest >= number && latest <= officialLatest;
        });
        if (!hasNumbering) return false;
      }
    }
    let context = rootMatch;
    for (const part of parents) {
      if (isShareRoot(part) || qualityFolder(part)) continue;
      context = directoryEvidence(part);
    }
    const runtimeMatches = trusted && publication.runtimeMinutes > 0 && entry.duration > 0
      && Math.abs(entry.duration - publication.runtimeMinutes * 60) <= 90;
    const identified = context === 'title' || (context === 'verify-season' && fileSeasons.includes(seasonTitle.number))
      || (['verify-runtime', 'feature-reading'].includes(context) && runtimeMatches && years(stem).includes(year));
    const explicit = stem.match(episodeMarker);
    const prefix = explicit ? stem.slice(0, explicit.index) : stem;
    const ownTitle = named(work.category === 'movie' ? stem : prefix);
    const numbered = stem.match(numericName);
    const neutral = work.category === 'movie' ? releaseTags.test(cleanTitle(stem))
      : numbered && releaseTags.test(cleanTitle(stem.slice(numbered[0].length)));
    // A full marked homophone, matching release year and a sole feature-length video can corroborate an anonymous release filename.
    const theatricalFeature = singleFeature && context === 'feature-reading' && neutral && years(stem).includes(year)
      && !(entry.episodeNumber > 0) && entry.duration >= 40 * 60 && entry.duration <= 360 * 60;
    // A self-identifying file can live under an opaque folder. An anonymous numbered episode
    // inside a trusted single-series share relies on publication metadata, structure and video checks
    // rather than trying to decode anti-audit root folder names.
    const minDuration = work.category === 'tv' ? 300 : work.category === 'anime' ? 180 : 0;
    const durationOk = archive || !minDuration || !(entry.duration > 0) || entry.duration >= minDuration;
    const opaqueEpisode = opaqueSeriesRoot && neutral && parents.every(part => isShareRoot(part) || qualityFolder(part))
      && Number.isInteger(entry.episodeNumber) && entry.episodeNumber > 0
      && (!officialLatest || entry.episodeNumber <= officialLatest) && durationOk;
    const date = work.category === 'variety' && (identified || varietyMatch) && stem.match(/^((?:19|20)\d{2})[-.]?(\d{2})[-.]?(\d{2})[ ._-]*(?:(?:2160p|1080p|60fps)[ ._-]*)*\(?第\s*(\d{1,3})\s*期\s*[上中下]?\s*\)?(?:\s*[:：].+)?$/u);
    const datedIssue = date && (!year || date[1] === year) && Number(date[2]) >= 1 && Number(date[2]) <= 12 && Number(date[3]) >= 1
      && Number(date[3]) <= new Date(Date.UTC(+date[1], +date[2], 0)).getUTCDate() && Number(date[4]) === entry.episodeNumber
      && (identified || parents.every(part => isShareRoot(part) || qualityFolder(part)));
    // A foreign movie distributed inside an exact-title folder often uses its original Latin release name + year.
    const foreignMovieRelease = soleMovieVideo && identified && !/[\p{Script=Han}]/u.test(stem)
      && /^[a-z0-9][a-z0-9 ._-]{2,}/i.test(stem) && years(stem).includes(year);
    const corroborated = entry.sidecarTag && subtitledFolders.has(parentKey(entry)) && !ambiguousSubtitles.has(parentKey(entry)) && neutral && runtimeMatches;
    const accept = durationOk && ((ownTitle && (identified || (trusted && (work.category !== 'movie' || years(stem).includes(year)))))
      || ((identified || opaqueEpisode) && neutral) || foreignMovieRelease || theatricalFeature || datedIssue);
    if (!accept && corroborated) viaSubtitle.add(entry);
    if (accept || corroborated) for (const n of fileSeasons) foundSeasons.add(n);
    return accept || corroborated;
  });
  if (season === undefined && foundSeasons.size > 1) return [];
  return files.map(entry => {
    if (entry.isArchive && entry.isVideo) return { ...entry, isVideo: false };
    return viaSubtitle.has(entry) ? { ...entry, identityTag: entry.sidecarTag } : entry;
  });
}

export const validateSourceCandidate = ({ card, shareTitle, episodes, localEpisodes }) => {
  if (!episodes.length || !localEpisodes.length) return false;
  const evidence = [shareTitle, ...episodes.map(item => item.sourcePath?.split('/')[0]).filter(Boolean)];
  if (!evidence.some(value => titleMatches(card.title, value))) return false;
  const targetYear = String(card.year || card.title.match(/(?:19|20)\d{2}/)?.[0] || '');
  const otherYear = value => targetYear && (String(value || '').match(/(?:19|20)\d{2}/g) || []).some(year => year !== targetYear);
  if (otherYear(shareTitle)) return false;
  const season = seasonNumber(card.title) || 1;
  const otherSeason = value => {
    const found = seasonNumber(value);
    return found > 0 && found !== season;
  };
  if (episodes.some(item => item.seasonNumber && item.seasonNumber !== season)) return false;
  if (otherSeason(shareTitle)) return false;
  for (const episode of episodes) {
    const name = String(episode.fileName || '').replace(/\.[a-z0-9]{2,5}$/i, '');
    const prefix = name.split(/s\d{1,2}e\d|(?:ep?|episode)[\s._-]*\d|第\s*\d+\s*[集话期]|^\d+/i)[0];
    if (cleanTitle(prefix) && !titleMatches(card.title, prefix)) return false;
    // Each directory must identify this work or a release/season descriptor.
    // A correct root title does not make unrelated nested works safe.
    for (const part of String(episode.sourcePath || '').split('/').filter(Boolean)) {
      if (!titleMatches(card.title, part)
        && !qualityFolder(part)) return false;
    }
  }
  // Without episode identity, automatic association is too ambiguous.
  if (card.category === 'movie' || episodes.some(item => !item.episodeNumber)
    || localEpisodes.some(item => !item.episodeNumber)) return false;
  const available = new Set(episodes.map(item => episodeKey(item, season)));
  return localEpisodes.every(item => available.has(episodeKey(item, season)));
};
