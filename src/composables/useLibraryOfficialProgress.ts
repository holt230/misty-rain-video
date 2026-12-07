import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import type { MediaItem } from '../types/media';
import type { OfficialWorkProgress } from '../types/search';
import { chooseOfficialProgress, readOfficialProgress } from '../services/officialProgress';

interface CacheEntry {
  work?: OfficialWorkProgress;
  fetchedAt: number;
}

const CACHE_TTL_MS = 10 * 60_000;
const CONCURRENCY = 3;
const supportsProgress = (category: MediaItem['category']) => category === 'tv' || category === 'anime' || category === 'variety';

const cacheKey = (item: Pick<MediaItem, 'category' | 'title' | 'year'>) => `${item.category}:${item.title.trim()}:${item.year || ''}`;

export function useLibraryOfficialProgress(
  items: Ref<MediaItem[]>,
  active: Ref<boolean>,
  loader = readOfficialProgress
) {
  const progressByMedia = ref<Map<string, OfficialWorkProgress>>(new Map());
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<OfficialWorkProgress | undefined>>();
  let controller: AbortController | null = null;

  const publish = () => {
    const next = new Map<string, OfficialWorkProgress>();
    for (const item of items.value) {
      if (!supportsProgress(item.category)) continue;
      const entry = cache.get(cacheKey(item));
      if (entry?.work) next.set(item.id, entry.work);
    }
    progressByMedia.value = next;
  };

  const sync = async (force = false) => {
    if (!active.value) return;
    const eligibleItems = items.value.filter(item => supportsProgress(item.category) && item.title.trim());
    if (!eligibleItems.length) {
      progressByMedia.value = new Map();
      return;
    }
    const now = Date.now();
    if (force) {
      controller?.abort();
      controller = null;
      inflight.clear();
      for (const item of eligibleItems) cache.delete(cacheKey(item));
    }
    publish();

    const uniquePending: MediaItem[] = [];
    const seen = new Set<string>();
    for (const item of eligibleItems) {
      const key = cacheKey(item);
      if (seen.has(key) || inflight.has(key)) continue;
      const cached = cache.get(key);
      if (cached && now - cached.fetchedAt < CACHE_TTL_MS) continue;
      seen.add(key);
      uniquePending.push(item);
    }
    if (!uniquePending.length) return;

    if (!controller || controller.signal.aborted) controller = new AbortController();
    const signal = controller.signal;

    for (let start = 0; start < uniquePending.length && !signal.aborted; start += CONCURRENCY) {
      const batch = uniquePending.slice(start, start + CONCURRENCY);
      await Promise.all(batch.map(item => {
        const key = cacheKey(item);
        const task = (async () => {
          const data = await loader(item.title, item.category, signal);
          if (signal.aborted) return undefined;
          const work = chooseOfficialProgress(data, item.title, item.category, [], item.year);
          if (data.status !== 'unavailable') {
            cache.set(key, { work, fetchedAt: Date.now() });
          }
          return work;
        })().finally(() => {
          inflight.delete(key);
          if (!signal.aborted) publish();
        });
        inflight.set(key, task);
        return task;
      }));
    }
  };

  const clear = () => {
    controller?.abort();
    controller = null;
    inflight.clear();
    cache.clear();
    progressByMedia.value = new Map();
  };

  const refresh = () => sync(true);

  watch([items, active], () => {
    if (active.value) void sync(false);
    else publish();
  }, { immediate: true });

  onBeforeUnmount(() => {
    controller?.abort();
    controller = null;
    inflight.clear();
  });

  return { progressByMedia, refresh, clear };
}
