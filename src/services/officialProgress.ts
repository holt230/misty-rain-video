import type { ResourceItem, SearchCategory } from '../types/search';
import type { OfficialProgress, OfficialWorkProgress } from '../types/search';
import { authFetch } from './authService';
import { apiUrl } from './appUrl';
import { hasConflictingOfficialEditions, isLaterAnimeSeason, isSerialArchivePost, sameWorkEdition, searchTitleKey, seasonQuery } from '../../server/searchTitles.js';
import { matchesResourceTitle } from './resourceTitles';

export async function readOfficialProgress(title: string, category: SearchCategory, signal: AbortSignal, includeEpisodeTitles = false): Promise<OfficialProgress> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) controller.abort();
  const timer = setTimeout(cancel, 4000);
  try {
    const result = await Promise.race([
      (async () => {
        const query = new URLSearchParams({ kw: title, category });
        if (includeEpisodeTitles) query.set('episodeTitles', '1');
        const response = await authFetch(`${apiUrl('/api/official-progress')}?${query}`, { signal: controller.signal, cache: 'no-store' });
        const body = await response.json();
        return response.ok && body.code === 0 && Array.isArray(body.data?.works) ? body.data as OfficialProgress : undefined;
      })(),
      new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(new Error('cancelled'));
        else controller.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      })
    ]);
    if (result) return result;
  } catch { /* Official availability must not hide verified resource results. */ }
  finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); }
  return { status: 'unavailable', works: [], checkedAt: '', message: '官方进度暂未确认。' };
}

export function confirmedEpisodeTitles(data: OfficialProgress, selected: OfficialWorkProgress | undefined, title: string) {
  if (!selected || selected.category !== 'tv' || !sameWorkEdition(title, selected.title)) return {};
  const matching = data.works.filter(work => work !== selected && work.category === 'tv' && work.year === selected.year
    && work.latestEpisode === selected.latestEpisode && sameWorkEdition(work.title, selected.title));
  const alternatives: Record<number, string> = {};
  const conflicts = new Set<number>();
  for (const work of matching) for (const [key, name] of Object.entries(work.episodeTitles || {})) {
    const number = Number(key);
    if (alternatives[number] && alternatives[number] !== name) conflicts.add(number);
    else alternatives[number] = name;
  }
  for (const number of conflicts) delete alternatives[number];
  return { ...alternatives, ...selected.episodeTitles };
}

export function chooseOfficialProgress(data: OfficialProgress, title: string, category: SearchCategory, resources: ResourceItem[], year?: string): OfficialWorkProgress | undefined {
  const resourceCategories = new Set(resources.map(item => item.category).filter(Boolean));
  const kind = category === 'all' && resourceCategories.size === 1 ? [...resourceCategories][0] : category;
  // The same edition can air on several platforms. Prefer the highest confirmed
  // release for that edition, while preserving distinct seasons, years and types.
  const editions = new Map<string, OfficialWorkProgress>();
  const editionKey = (work: OfficialWorkProgress) => {
    const season = seasonQuery(work.title);
    return `${searchTitleKey(season ? season.base + season.number : work.title)}:${work.category}:${work.year}`;
  };
  const chooseEdition = (work: OfficialWorkProgress) => {
    const same = data.works.filter(other => editionKey(other) === editionKey(work));
    if (hasConflictingOfficialEditions(same)) return undefined;
    if (work.totalEpisodes && work.totalEpisodes >= work.latestEpisode) return work;
    const totals = [...new Set(same.map(other => other.totalEpisodes).filter((count): count is number => typeof count === 'number' && Number.isInteger(count) && count >= work.latestEpisode))];
    return totals.length === 1 ? { ...work, totalEpisodes: totals[0] } : work;
  };
  for (const work of data.works) {
    const key = editionKey(work);
    const previous = editions.get(key);
    if (!previous || work.latestEpisode > previous.latestEpisode || (work.latestEpisode === previous.latestEpisode && work.platform.localeCompare(previous.platform) < 0)) editions.set(key, work);
  }
  const works = [...editions.values()].filter(work => (kind === 'all' || kind === work.category) && (!year || work.year === year));
  const structured = works.filter(work => resources.some(resource => resource.workTitle && sameWorkEdition(resource.workTitle, work.title)
    && (!resource.year || resource.year === work.year) && (!resource.category || resource.category === work.category)));
  if (structured.length === 1) return chooseEdition(structured[0]);
  if (structured.length > 1) return undefined;
  // A season post cannot distinguish two different premiere years of the same series.
  const series = [...editions.values()].filter(work => work.category === 'anime' && sameWorkEdition(work.title, title));
  if (series.length === 1 && works.includes(series[0]) && resources.some(resource => isLaterAnimeSeason(series[0], resource)
    || (isSerialArchivePost(series[0], resource) && (resource.latestEpisode ?? Infinity) <= series[0].latestEpisode))) {
    return chooseEdition(series[0]);
  }
  if (resources.some(resource => resource.workTitle)) return undefined;
  const named = works.filter(work => resources.some(resource => matchesResourceTitle(work.title, resource.title)));
  if (named.length === 1) return chooseEdition(named[0]);
  const exact = works.filter(work => sameWorkEdition(work.title, title));
  if (exact.length === 1 && (kind !== 'all' || works.length === 1)) return chooseEdition(exact[0]);
  return works.length === 1 ? chooseEdition(works[0]) : undefined;
}
