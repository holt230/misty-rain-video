import type { CatalogItem } from '../types/catalog';
import type { MediaItem } from '../types/media';
import type { ResourceItem } from '../types/search';
import type { QuarkShareDetails } from './quarkStreamService';
import { isNonVideoResource } from './resourceFiltering';
import { compareResourceColors, matchResource, resourceEpisode } from './resourceMatching';
import { isExactWorkTitle, isLaterAnimeSeason, workFormat } from '../../server/searchTitles.js';
import { matchingShareFiles } from '../../server/libraryPolicy.js';

export type PlaybackWork = Pick<CatalogItem, 'title' | 'category'> & { year?: string };

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const escape = (value: string) => value.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
const year = (value: string) => value.match(/(?:19|20)\d{2}/)?.[0] || '';
const explicitSeason = (value: string): number | undefined => {
  const match = value.match(/第([一二三四五六七八九十\d]+)季|(?:^|[^a-z0-9])s0*(\d{1,2})(?=$|[^a-z0-9]|e\d)|(?:^|[^a-z0-9])season[ ._-]*0*(\d{1,2})(?=$|[^a-z0-9])/i);
  if (!match) return undefined;
  const raw = match[1] || match[2] || match[3] || '';
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits = '零一二三四五六七八九';
  if (raw.includes('十')) {
    const [a, b] = raw.split('十');
    return (a ? digits.indexOf(a) : 1) * 10 + (b ? digits.indexOf(b) : 0);
  }
  return digits.indexOf(raw);
};
const season = (value: string) => explicitSeason(value) ?? 1;
export function findCatalogMedia(item: CatalogItem, library: MediaItem[]) {
  const identities = new Set([item.catalogId, ...(item.catalogAliases || [])]);
  const linked = library.find(media => media.quarkFid && [media.catalogId, ...(media.catalogAliases || [])].some(id => id && identities.has(id)));
  if (linked) return linked;
  if (item.platforms?.length && !item.year) return undefined;
  const candidates = library.filter(media => media.quarkFid && media.category === item.category
    && normalize(media.title) === normalize(item.title) && (!item.year || media.year === item.year));
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** An unversioned personal copy is an explicit playback choice, not an edition match. */
export function findUnversionedCatalogMedia(item: CatalogItem, library: MediaItem[]) {
  if (findCatalogMedia(item, library)) return undefined;
  if (!item.year && item.platforms?.length) {
    const copies = library.filter(media => media.quarkFid && media.category === item.category && normalize(media.title) === normalize(item.title));
    return copies.length === 1 ? copies[0] : undefined;
  }
  if (!item.year) return undefined;
  const sameTitle = library.filter(media => media.quarkFid && media.category === item.category
    && normalize(media.title) === normalize(item.title));
  if (sameTitle.length !== 1 || sameTitle[0].year || sameTitle[0].catalogId) return undefined;
  return sameTitle[0];
}
export function matchesCatalogTitle(item: PlaybackWork, title: string, requireYear = true) {
  if (!item.title.trim() || isNonVideoResource(title, item.title) || /解说|混剪|沙雕|有声|合集|全季|多季/.test(title)) return false;
  if (requireYear && (!item.year || year(title) !== item.year)) return false;
  if (!requireYear && year(title) && item.year && year(title) !== item.year) return false;
  if (season(item.title) !== season(title)) return false;
  const pattern = new RegExp('(^|[^\\p{L}\\p{N}])' + escape(item.title).replace(/\s+/g, '\\s*') + '(?=$|[^\\p{L}\\p{N}])', 'iu');
  return pattern.test(title) || normalize(title) === normalize(item.title);
}
export function automaticCatalogCandidates(item: PlaybackWork, resources: ResourceItem[]) {
  const format = workFormat(item.title, item.category);
  return resources.filter(resource => /^https:\/\/pan\.quark\.cn\/s\/[a-zA-Z0-9]+(?:[/?#]|$)/.test(resource.url)
    && (resource.workTitle ? isExactWorkTitle(item.title, resource.workTitle) && (!item.year || item.year === resource.year || isLaterAnimeSeason(item, resource))
      && (!resource.category || workFormat(item.title, resource.category) === format) : matchesCatalogTitle(item, resource.title))
    && matchResource(item.title, resource.title, format).matches
    && !matchResource(item.title, resource.title, format).conflict
    && !(item.category === 'anime' && /短剧|真人/.test(resource.title)))
    .sort((a, b) => (format === 'movie' ? 0
      : (b.verification?.latestEpisode ?? b.latestEpisode ?? resourceEpisode(b.title))
        - (a.verification?.latestEpisode ?? a.latestEpisode ?? resourceEpisode(a.title)))
      || compareResourceColors(a, b));
}

export function matchedShareDetails(item: PlaybackWork, details: QuarkShareDetails, resource?: ResourceItem, allowUnspecifiedSeason = false, officialLatest = 0) {
  const files = matchingShareFiles(item, details, resource, { allowUnspecifiedSeason, officialLatest });
  const entries = [...details.entries.filter(entry => entry.isDirectory), ...files];
  return { ...details, entries, videoCount: files.filter(entry => entry.isVideo).length };
}

export function validatesCatalogShare(item: PlaybackWork, details: QuarkShareDetails, resource?: ResourceItem) {
  return matchedShareDetails(item, details, resource).videoCount > 0;
}

export function fileSelection(details: QuarkShareDetails, selectedFids: string[]) {
  const tags = new Map(details.entries.map(entry => [entry.fid, entry.identityTag]));
  const selectedTags = selectedFids.map(fid => tags.get(fid));
  return { selectedFids, fileChecks: selectedTags.every((tag): tag is string => Boolean(tag)) ? selectedTags : undefined };
}
