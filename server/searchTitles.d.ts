export function searchTitleKey(value: string): string;
export function workTitleKeys(title: string): readonly string[];
export function hasConflictingOfficialEditions(works: { platform: string; latestEpisode: number; completed?: boolean }[]): boolean;
export function isExactWorkTitle(keyword: string, title: string): boolean;
export function isTheatricalTitle(title: string): boolean;
export function workFormat<T extends string>(title: string, category: T): T | 'movie';

export function sameWorkEdition(left: string, right: string): boolean;
export function confirmedAnimeLatest(works: { title: string; category: string; year: string; platform: string; latestEpisode: number; completed?: boolean }[],
  work?: { title: string; category: string; year?: string }): number;
export function isSerialArchivePost(work: { title: string; category?: string; year?: string },
  row: { source?: string; category?: string; work_title?: string; workTitle?: string; year?: string; latest_episode?: number; latestEpisode?: number }): boolean;
export function isLaterAnimeSeason(work: { title: string; category?: string; year?: string },
  publication: { workTitle?: string; work_title?: string; category?: string; year?: string; source?: string }): boolean;
export function seasonQuery(title: string): { base: string; number: number; han: string } | undefined;
