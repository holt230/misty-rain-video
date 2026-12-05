export const searchTitleKey = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}\p{Cf}]+/gu, '');

export const isTheatricalTitle = title => /剧场版|动画电影/u.test(title);
export const workFormat = (title, category) => (category === 'anime' || category === 'all') && isTheatricalTitle(title) ? 'movie' : category;

// Verified title variants of this edition; the franchise name alone never matches.
const tangmen = {
  title: '斗罗大陆II绝世唐门', year: '2023', lookup: '绝世唐门',
  aliases: ['斗罗大陆II绝世唐门', '斗罗大陆2绝世唐门', '斗罗大陆绝世唐门', '绝世唐门', '斗罗大陆2 斗罗大陆之绝世唐门'].map(searchTitleKey)
};
export const knownAnimeEdition = (title, category) => ['all', 'anime'].includes(category) && tangmen.aliases.includes(searchTitleKey(title)) ? tangmen : undefined;

const romanNumerals = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii', 'xiii', 'xiv', 'xv', 'xvi', 'xvii', 'xviii', 'xix', 'xx'];
// Limit numeral conversion to a sequel marker after Han text, away from Latin words and years.
const sequelMarker = /(?<=\p{Script=Han})[\s\p{P}]*([1-9]|1\d|20|[ivx]{1,5})(?=[\s\p{P}]*(?:(?![集话期季部])\p{Script=Han}|$))/iu;

const digits = '零一二三四五六七八九';
export function seasonQuery(title) {
  const match = String(title || '').normalize('NFKC').trim().match(/^(.{2,}?)\s*第\s*(\d{1,2}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])\s*季$/u);
  if (!match) return undefined;
  const [tens, ones] = match[2].split('十');
  const number = /^\d+$/.test(match[2]) ? Number(match[2]) : ones === undefined ? digits.indexOf(tens)
    : (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0);
  if (number < 1 || number > 99) return undefined;
  const han = number < 10 ? digits[number] : (number < 20 ? '' : digits[Math.floor(number / 10)]) + '十' + (number % 10 ? digits[number % 10] : '');
  return { base: match[1].trim(), number, han };
}

// Compare edition names without weakening the distinction between an original and its numbered season.
export function sameWorkEdition(left, right) {
  const a = workTitleKeys(left), b = workTitleKeys(right);
  return Boolean(a[0] && a.some(key => b.includes(key)));
}

// This channel also publishes multi-year serial collections. The year in its
// heading alone cannot date the series. This predicate only admits inspection.
export function isSerialArchivePost(work, row) {
  const posted = row.work_title || row.workTitle || '';
  return row.source === 'leoziyuan' && work.category === 'anime' && row.category === 'anime'
    && /^(?:19|20)\d{2}$/.test(work.year || '') && row.year > work.year
    && /^(?:19|20)\d{2}$/.test(row.year || '') && !seasonQuery(work.title) && !seasonQuery(posted)
    && !isTheatricalTitle(work.title) && sameWorkEdition(work.title, posted)
    && Number.isInteger(row.latest_episode ?? row.latestEpisode) && (row.latest_episode ?? row.latestEpisode) > 1;
}

export function confirmedAnimeLatest(works, work) {
  if (!work?.year || work.category !== 'anime') return 0;
  const series = works.filter(w => w.category === 'anime' && sameWorkEdition(w.title, work.title));
  if (!series.length || series.some(w => w.year !== work.year || !Number.isInteger(w.latestEpisode) || w.latestEpisode < 1 || w.latestEpisode > 5000)
    || hasConflictingOfficialEditions(series)) return 0;
  return Math.max(...series.map(w => w.latestEpisode));
}

// A numbered season may carry its own release year in a series-level anime search.
// This admits a publication for inspection; its actual files still need edition evidence.
export function isLaterAnimeSeason(work, publication) {
  if (work.category !== 'anime' || publication.category !== 'anime' || isTheatricalTitle(work.title)
    || !['erxiaopan', 'quark4k'].includes(publication.source)
    || !/^(?:19|20)\d{2}$/.test(work.year || '') || !/^(?:19|20)\d{2}$/.test(publication.year || '')
    || Number(publication.year) <= Number(work.year)) return false;
  const posted = seasonQuery(publication.workTitle || publication.work_title || '');
  return Boolean(posted && posted.number > 1 && searchTitleKey(posted.base) === searchTitleKey(work.title));
}

export function workTitleKeys(title) {
  const text = String(title || '').normalize('NFKC');
  const key = searchTitleKey(text);
  const edition = knownAnimeEdition(text, 'anime');
  if (edition) return [...new Set([key, ...edition.aliases])];
  const feature = text.match(/^(.{2,}?)\s*(?:剧场版|动画电影)(.+)$/u);
  // Only drop the format label when the work still has its own distinctive subtitle.
  if (feature && [...searchTitleKey(feature[2])].length >= 2 && /\p{Script=Han}{2}/u.test(searchTitleKey(feature[2]))) {
    return [key, searchTitleKey(feature[1] + feature[2])];
  }
  const season = seasonQuery(title);
  if (season) return [...new Set([key, ...[`${season.base}第${season.number}季`, `${season.base}第${season.han}季`, `${season.base}${season.number}`].map(searchTitleKey)])];
  const number = text.match(sequelMarker)?.[1].toLowerCase();
  if (!number) return [key];
  const alternate = /^\d+$/.test(number) ? romanNumerals[Number(number)] : String(romanNumerals.indexOf(number));
  return alternate && alternate !== '-1' ? [key, searchTitleKey(text.replace(sequelMarker, alternate))] : [key];
}

export function hasConflictingOfficialEditions(works) {
  // 央视频 may carry a TV cut with different numbering from a streaming release.
  const comparable = works.some(work => work.platform === '央视频') ? works : works.filter(work => work.completed);
  return new Set(comparable.map(work => work.latestEpisode)).size > 1;
}

/** Source work titles, unlike full-text descriptions, must name the submitted work. */
export function isExactWorkTitle(keyword, title) {
  const wanted = searchTitleKey(keyword);
  const actual = searchTitleKey(title);
  if (!wanted || !actual) return false;
  if (knownAnimeEdition(keyword, 'anime')) return sameWorkEdition(keyword, title);
  return sameWorkEdition(keyword, title) || workTitleKeys(keyword).some(key => actual.startsWith(key)
    && /^(?:年番|第[\d一二三四五六七八九十百]+季|s\d+|国语版|粤语版|日语版|英语版)+$/i.test(actual.slice(key.length)));
}
