import { scriptData } from './officialCatalogData.js';
import { isExactWorkTitle } from './searchTitles.js';

const clean = value => String(value || '').replace(/<[^>]*>/g, '').normalize('NFKC').trim().slice(0, 160);
const kindOf = value => /^(?:动漫|动画)$/.test(value) ? 'anime' : value === '电视剧' ? 'tv' : undefined;
const episodeNumber = value => Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) <= 5000 ? Number(value) : 0;
const ancillary = /预告|花絮|片花|彩蛋|幕后|采访|抢先预览/;
const platforms = { qiyi: '爱奇艺', youku: '优酷', hunantv: '芒果TV', yangshipin: '央视频' };
const unavailable = () => new Error('官方正片进度暂未确认');

/** Canonicalize known official links only. Search redirects are decoded, never followed. */
export function officialPlatformUrl(value, platform) {
  try {
    let url = new URL(value);
    if (url.hostname === 'v.qq.com' && url.pathname === '/search_redirect.html') {
      if (url.searchParams.getAll('url').length !== 1) return undefined;
      url = new URL(url.searchParams.get('url'));
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password) return undefined;
    if (platform === 'qiyi' && ['www.iqiyi.com', 'iqiyi.com'].includes(url.hostname) && /^\/v_[a-z0-9]{5,20}\.html$/i.test(url.pathname)) {
      return `https://www.iqiyi.com${url.pathname}`;
    }
    if (platform === 'youku' && ['v.youku.com', 'm.youku.com'].includes(url.hostname)) {
      const id = url.pathname.match(/^\/(?:v_show|video|alipay_video)\/id_(X[a-zA-Z0-9=]{4,79})\.html$/)?.[1];
      if (id) return `https://v.youku.com/v_show/id_${id}.html`;
    }
    if (platform === 'hunantv' && url.hostname === 'www.mgtv.com' && /^\/b\/\d{1,12}\/\d{1,12}\.html$/.test(url.pathname)) {
      return `https://www.mgtv.com${url.pathname}`;
    }
    if (platform === 'yangshipin' && url.hostname === 'm.yangshipin.cn' && url.pathname === '/video'
      && url.searchParams.get('type') === '0' && url.searchParams.getAll('vid').length === 1) {
      const vid = url.searchParams.get('vid');
      if (/^[a-z0-9]{11}$/i.test(vid)) return `https://m.yangshipin.cn/video?type=0&vid=${vid}`;
    }
  } catch { /* No external or malformed URLs enter the official request queue. */ }
  return undefined;
}

/** The search catalog only locates a work; its episode totals never establish progress. */
export function discoverOfficialPlatforms(result, keyword, category = 'all') {
  if (result?.ret !== 0 || !result.data) throw unavailable();
  const rows = [...(result.data.normalList?.itemList || []), ...(result.data.areaBoxList || []).flatMap(box => box.itemList || [])];
  const found = new Map();
  for (const row of rows) {
    const info = row.videoInfo, title = clean(info?.title), kind = kindOf(info?.typeName);
    if (row.doc?.dataType !== 2 || !kind || (category !== 'all' && category !== kind) || !isExactWorkTitle(keyword, title)) continue;
    for (const site of [...(info.episodeSites || []), ...(info.playSites || [])]) {
      if (!Object.hasOwn(platforms, site.enName)) continue;
      if (site.enName === 'yangshipin' && kind !== 'tv') continue;
      for (const episode of site.episodeInfoList || []) {
        const url = officialPlatformUrl(episode.url, site.enName);
        if (!url) continue;
        const key = `${site.enName}:${title}:${info.year || ''}`;
        if (!found.has(key)) found.set(key, { title, category: kind, year: /^\d{4}$/.test(String(info.year)) ? String(info.year) : '', provider: site.enName, url });
        break;
      }
    }
  }
  return [...found.values()];
}

function matchesWork(candidate, keyword, title, category) {
  // Discovery years can be stale; return the official page's year so the caller
  // can match the requested edition. Discovery totals/years are not authority.
  return category === candidate.category && isExactWorkTitle(keyword, title)
    && (isExactWorkTitle(candidate.title, title) || isExactWorkTitle(title, candidate.title));
}

export function parseYoukuProgress(html, candidate, keyword) {
  const data = scriptData(html, '__INITIAL_DATA__');
  const info = data?.pageMap?.extra;
  const category = kindOf(info?.showCategory), title = clean(info?.showName), year = String(info?.showReleaseTime || '').match(/^(?:19|20)\d{2}/)?.[0] || '';
  if (!info || !matchesWork(candidate, keyword, title, category, year) || !/^[a-z0-9]{10,40}$/i.test(info.showId || '')) throw unavailable();
  if (candidate.albumId && info.showId !== candidate.albumId) throw unavailable();
  const requestedId = candidate.albumId ? info.videoId : candidate.url.match(/id_([^/]+)\.html$/)?.[1];
  if (info.videoId !== requestedId || info.videoType !== '正片') throw unavailable();
  const standardLatest = episodeNumber(info.episodeLast);
  if (!standardLatest) throw unavailable();
  const components = (data.moduleList || []).flatMap(module => module.components || []);
  const list = components.find(component => component.type === 10013 && Array.isArray(component.itemList));
  if (!list) throw unavailable();
  const subtitle = clean(list.subtitle);
  const updatedMatch = subtitle.match(/更新至\s*(\d+)\s*(?:\/\s*(\d+))?\s*[集话]/);
  const updated = episodeNumber(updatedMatch?.[1]);
  const slashTotal = episodeNumber(updatedMatch?.[2]);
  const latest = updated || standardLatest;
  const full = subtitle.match(/(\d+)\s*[集话]全|全\s*(\d+)\s*[集话]/);
  const total = Number(full?.[1] || full?.[2] || 0);
  if (updated ? updated < standardLatest : !total || latest > total) throw unavailable();
  // Paged anime lists may contain 1..60 while episodeLast describes the current
  // release. Use the explicit update marker, never lastStage or episodeTotal
  // (both may include unreleased trailers).
  const episode = list.itemList.find(item => Number(item.stage) === latest && item.videoType === '正片'
    && item.episodeInfo?.isZp === true && item.action?.type === 'JUMP_TO_VIDEO'
    && (!item.action.extra?.showId || item.action.extra.showId === info.showId));
  const lastUrl = episode && officialPlatformUrl(`https://v.youku.com/v_show/id_${episode.action.value}.html`, 'youku');
  // Preview schedules can differ from the normal VIP count. An advance only counts if the same album lists it as a full episode.
  if (!lastUrl && (latest !== standardLatest || !list.more || (!updated && total !== latest))) throw unavailable();
  const completed = info.completed === true && episodeNumber(info.episodeTotal) === latest;
  const totalEpisodes = total >= latest ? total : slashTotal >= latest ? slashTotal : completed ? latest : undefined;
  return { id: `youku:${info.showId}`, title, category, year, latestEpisode: latest,
    ...(totalEpisodes ? { totalEpisodes } : {}), completed,
    platform: platforms.youku, sourceUrl: lastUrl || candidate.url };
}

export function iqiyiVideoId(url) {
  const canonical = officialPlatformUrl(url, 'qiyi');
  if (!canonical) throw unavailable();
  const encoded = canonical.match(/\/v_([a-z0-9]+)\.html$/i)[1];
  let value = 0n;
  for (const digit of encoded.toLowerCase()) value = value * 36n + BigInt(parseInt(digit, 36));
  value ^= 0x75706971676cn;
  if (value < 900000n) value = 100n * (value + 900000n);
  if (value < 1n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw unavailable();
  return String(value);
}

export function parseIqiyiWork(response, candidate, keyword) {
  const info = response?.data;
  const title = clean(info?.albumName), category = Number(info?.channelId) === 2 ? 'tv' : Number(info?.channelId) === 4 ? 'anime' : undefined;
  const year = String(info?.formatIssueTime || info?.period || '').match(/^(?:19|20)\d{2}/)?.[0] || '';
  if (response?.code !== 'A00000' || !matchesWork(candidate, keyword, title, category, year)
    || String(info.tvId) !== iqiyiVideoId(candidate.url) || !/^\d{5,17}$/.test(String(info.albumId))
    || info.effective !== true || Number(info.contentType) !== 1 || info.pagePublishStatus !== 'PAGE_ONLINE') throw unavailable();
  const latest = episodeNumber(info.latestOrder);
  if (!latest) throw unavailable();
  return { id: String(info.albumId), title, category, year, latest, total: episodeNumber(info.videoCount) };
}

export function collectEpisodeTitles(episodes, work) {
  const titles = new Map(), conflicts = new Set();
  for (const { number, subtitle } of episodes) {
    const title = clean(subtitle).replace(/\s+/gu, ' ');
    if (!Number.isInteger(number) || number < 1 || number > work.latestEpisode || !title || title.length > 80
      || /^(?:第?\s*\d+\s*[集话期]?|[正全]片|暂无标题)$/u.test(title) || title === work.title || ancillary.test(title)) continue;
    if (titles.has(number) && titles.get(number) !== title) conflicts.add(number);
    else titles.set(number, title);
  }
  for (const number of conflicts) titles.delete(number);
  return Object.fromEntries(titles);
}

const isIqiyiFullEpisode = episode => {
  if (Number(episode?.contentType) !== 1 || episode.effective !== true || ancillary.test(clean(episode.name))
    || !/^\d{5,17}$/.test(String(episode.tvId)) || !officialPlatformUrl(episode.playUrl, 'qiyi')) return false;
  try { return iqiyiVideoId(episode.playUrl) === String(episode.tvId); }
  catch { return false; }
};

export function parseIqiyiProgress(response, work, includeEpisodeTitles = false) {
  const data = response?.data;
  if (response?.code !== 'A00000' || String(data?.albumId) !== work.id || !Array.isArray(data.epsodelist)
    || Number(data.latestOrder) !== work.latest) throw unavailable();
  const last = data.epsodelist.find(episode => Number(episode.order) === work.latest && isIqiyiFullEpisode(episode));
  if (!last) throw unavailable();
  const progress = { id: `qiyi:${work.id}`, title: work.title, category: work.category, year: work.year,
    latestEpisode: work.latest, ...(work.total >= work.latest ? { totalEpisodes: work.total } : {}),
    completed: false, platform: platforms.qiyi, sourceUrl: officialPlatformUrl(last.playUrl, 'qiyi') };
  return includeEpisodeTitles && work.category === 'tv' ? { ...progress, episodeTitles: iqiyiEpisodeTitles([response], work) } : progress;
}

function iqiyiEpisodeTitles(pages, work) {
  const episodes = pages.flatMap(page => page?.code === 'A00000' && String(page.data?.albumId) === work.id
    && Array.isArray(page.data.epsodelist) ? page.data.epsodelist : []);
  return collectEpisodeTitles(episodes.filter(isIqiyiFullEpisode).map(episode => ({ number: Number(episode.order), subtitle: episode.subtitle })),
    { title: work.title, latestEpisode: work.latest });
}
export function parseMangoWork(response, candidate, keyword) {
  const info = response?.data?.info;
  const title = clean(info?.clipName), category = kindOf(info?.fstlvlType), year = String(info?.detail?.releaseTime || '').match(/^(?:19|20)\d{2}/)?.[0] || '';
  const [, clip, video] = candidate.url.match(/\/b\/(\d+)\/(\d+)\.html$/) || [];
  if (response?.code !== 200 || !info || !matchesWork(candidate, keyword, title, category, year)
    || String(info.clipId) !== clip || String(info.videoId) !== video || String(info.isIntact) !== '1') throw unavailable();
  const update = clean(info.detail?.updateInfo), latest = episodeNumber(update.match(/更新至\s*(\d+)\s*[集话]/)?.[1]);
  const total = episodeNumber(update.match(/(?:共|全)\s*(\d+)\s*[集话]/)?.[1]);
  if (!latest) throw unavailable();
  return { id: clip, video, title, category, year, latest, total };
}

const isMangoFullEpisode = (episode, work) => String(episode?.clip_id) === work.id
  && String(episode.isIntact) === '1'
  && /^\d+$/.test(String(episode.t1))
  && !ancillary.test(clean(episode.t3))
  && /^\d{1,12}$/.test(String(episode.video_id))
  && episode.url === `/b/${work.id}/${episode.video_id}.html`;

function mangoEpisodeTitles(pages, work) {
  const episodes = pages.flatMap(page => page?.code === 200 && Array.isArray(page.data?.list) && clean(page.data.info?.title) === work.title
    ? page.data.list : []);
  return collectEpisodeTitles(
    episodes.filter(episode => isMangoFullEpisode(episode, work)).map(episode => ({ number: Number(episode.t1), subtitle: episode.t2 })),
    { title: work.title, latestEpisode: work.latest }
  );
}

export function parseMangoProgress(response, work, includeEpisodeTitles = false) {
  const data = response?.data;
  if (response?.code !== 200 || !Array.isArray(data?.list) || clean(data.info?.title) !== work.title) throw unavailable();
  const last = data.list.find(episode => isMangoFullEpisode(episode, work) && Number(episode.t1) === work.latest);
  if (!last) throw unavailable();
  const progress = { id: `hunantv:${work.id}`, title: work.title, category: work.category, year: work.year,
    latestEpisode: work.latest, ...(work.total >= work.latest ? { totalEpisodes: work.total } : {}),
    completed: Boolean(work.total && work.total === work.latest),
    platform: platforms.hunantv, sourceUrl: `https://www.mgtv.com${last.url}` };
  return includeEpisodeTitles && work.category === 'tv' ? { ...progress, episodeTitles: mangoEpisodeTitles([response], work) } : progress;
}

export function parseYangshipinProgress(html, candidate, keyword) {
  const vid = new URL(candidate.url).searchParams.get('vid');
  const video = scriptData(html, '__STATE_video__')?.payloads?.sharevideo;
  const episodeTitle = value => clean(value).match(/^《(.+)》\s*第\s*(\d{1,4})\s*集$/u);
  const [, title, number] = episodeTitle(video?.title) || [];
  const year = String(video?.checkup_time || '').match(/^(?:19|20)\d{2}(?=-)/)?.[0] || '';
  const episodes = video?.shareLongVideoRec?.episodes;
  if (video?.errcode !== 0 || video.ShowVideo !== true || video.status !== 1 || video.om_info?.isVidQuickView !== false || video.vid !== vid
    || !/^[a-z0-9]{10,40}$/i.test(video.cid || '') || !matchesWork(candidate, keyword, title, 'tv')
    || (candidate.year && year !== candidate.year) || !Array.isArray(episodes?.videoList) || episodes.videoList.length > 5000
    || episodes.paging?.hasNextPage !== 0 || episodes.paging?.hasPrePage !== 0) throw unavailable();
  const found = new Map();
  for (const episode of episodes.videoList) {
    const [, work, label] = episodeTitle(episode.showTitle) || [];
    const index = episodeNumber(episode.title);
    const url = officialPlatformUrl(episode.shareItem?.shareUrl, 'yangshipin');
    if (work !== title || index !== Number(label) || !index || episode.isQuickView !== false || episode.videoFlag !== 0
      || !url || new URL(url).searchParams.get('vid') !== episode.vid
      || new URL(episode.shareItem.shareUrl).searchParams.get('cid') !== video.cid) continue;
    if (found.has(index) && found.get(index) !== url) throw unavailable();
    found.set(index, url);
  }
  const latest = Math.max(0, ...found.keys());
  if (found.size !== latest || found.get(Number(number)) !== candidate.url) throw unavailable();
  return { id: `yangshipin:${video.cid}`, title, category: 'tv', year, latestEpisode: latest,
    completed: false, platform: platforms.yangshipin, sourceUrl: found.get(latest) };
}

export class OfficialPlatformCatalog {
  constructor(request) { this.request = request; }
  async confirm(candidate, keyword, { includeEpisodeTitles = false, confirmed } = {}) {
    if (candidate.provider === 'youku') return parseYoukuProgress(await this.request(candidate.url, {}, 'text'), candidate, keyword);
    if (candidate.provider === 'yangshipin') return parseYangshipinProgress(await this.request(candidate.url, {}, 'text'), candidate, keyword);
    if (candidate.provider === 'qiyi') {
      const info = await this.request(`https://pcw-api.iqiyi.com/video/video/baseinfo/${iqiyiVideoId(candidate.url)}`);
      const work = parseIqiyiWork(info, candidate, keyword);
      const page = Math.ceil(work.latest / 50);
      const load = page => this.request(`https://pcw-api.iqiyi.com/albums/album/avlistinfo?${new URLSearchParams({ aid: work.id, page: String(page), size: '50' })}`);
      const data = await load(page);
      const progress = parseIqiyiProgress(data, work, includeEpisodeTitles);
      // Very long lists keep a bounded fan-out. The confirmed progress and titles
      // from the current page remain usable even if an earlier page times out.
      if (includeEpisodeTitles && work.category === 'tv' && page > 1) {
        confirmed?.(progress);
        const pages = await Promise.allSettled(Array.from({ length: Math.min(page - 1, 3) }, (_, index) => load(index + 1)));
        progress.episodeTitles = iqiyiEpisodeTitles([data, ...pages.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])], work);
      }
      return progress;
    }
    if (candidate.provider === 'hunantv') {
      const vid = candidate.url.match(/\/(\d+)\.html$/)?.[1];
      const work = parseMangoWork(await this.request(`https://pcweb.api.mgtv.com/video/info?vid=${vid}`), candidate, keyword);
      const load = page => this.request(`https://pcweb.api.mgtv.com/episode/list?video_id=${vid}&page=${page}`);
      const first = await load(1);
      const pages = Number(first?.data?.total_page);
      if (!Number.isInteger(pages) || pages < 1 || pages > 200) throw unavailable();
      const data = pages > 1 ? await load(pages) : first;
      const progress = parseMangoProgress(data, work, includeEpisodeTitles);
      if (includeEpisodeTitles && work.category === 'tv' && pages > 1) {
        confirmed?.(progress);
        const middle = pages > 2
          ? await Promise.allSettled(Array.from({ length: Math.min(pages - 2, 3) }, (_, index) => load(index + 2)))
          : [];
        progress.episodeTitles = mangoEpisodeTitles(
          [first, ...middle.flatMap(result => result.status === 'fulfilled' ? [result.value] : []), data],
          work
        );
      }
      return progress;
    }
    throw unavailable();
  }
}
