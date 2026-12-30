import { archiveFormat, supportedArchive, archiveError, requireArchiveCapacity, selectArchiveEpisode } from './archivePolicy.js';
import dns from 'node:dns';
import { createOpaqueId } from './http.js';
import { inspectMp4Audio } from './mp4Stereo.js';
import { firstLabeledColor, sourceColorRank } from './sourceColor.js';
import { resolveShareSelection, entriesInSelection } from './shareSelection.js';
import { assertVerifiedImport, assertFileSelection, shareFileTag, sidecarEvidenceTags } from './verifiedImport.js';
import { includeSubtitleCompanions, isSubtitleFile, isTextSubtitleFile, subtitleMatchesVideo, subtitleLanguage, decodeSubtitle, subtitleToVtt } from './subtitles.js';
import { searchTitleKey } from './searchTitles.js';
import { episodeKey, isAncillaryVideoPath, libraryVideoName, missingLibraryEpisodes, seasonNumber, validateSourceCandidate } from './libraryPolicy.js';

dns.setDefaultResultOrder('ipv4first');

const API_HOST = 'https://drive-pc.quark.cn/1/clouddrive';
// 分享令牌、目录和转存必须使用同一个 PC 会话域。混用 drive.quark.cn
// 签发的 stoken 与 drive-pc.quark.cn 的保存接口，会在部分账号上返回 41020。
const SHARE_HOST = API_HOST;
const MEDIA_HOST = 'https://drive.quark.cn/1/clouddrive';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const ACCOUNT_CACHE_MS = 60 * 1000;
const API_REQUEST_TIMEOUT_MS = 15_000;
const MEDIA_RESPONSE_HEADER_TIMEOUT_MS = 8_000;
const MEDIA_REQUEST_ATTEMPTS = 2;
const DIRECTORY_EPISODE_CACHE_MS = 10 * 60 * 1000;
const LIBRARY_UPDATE_CACHE_MS = 5 * 60 * 1000;
const DIRECTORY_SCAN_CONCURRENCY = 6;
const RESERVED_LIBRARY_FOLDER_PREFIX = '_烟雨系统_';
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const QUARK_DESKTOP_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.14.2 Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 Channel/pckk_other_ch';

export const QUARK_LIBRARY_FOLDERS = {
  tv: '电视剧',
  movie: '电影',
  variety: '综艺',
  anime: '动漫'
};

const SYSTEM_USER = { username: 'admin', folder: 'admin', role: 'admin', includeLegacyRoot: true };
const normalizeUser = user => {
  const role = user?.role === 'admin' ? 'admin' : 'user';
  return {
    username: String(user?.username || SYSTEM_USER.username),
    folder: String(user?.folder || SYSTEM_USER.folder),
    role,
    includeLegacyRoot: Boolean(user?.includeLegacyRoot || role === 'admin')
  };
};
const libraryAccessKey = principal => `${principal.folder}:${principal.includeLegacyRoot ? 'legacy' : 'own'}`;

const videoExtensionPattern = /\.(mp4|mkv|mov|m4v|ts|avi|webm|flv|wmv|mpeg|mpg)$/i;
const nonVideoExtensionPattern = /\.(?:srt|ass|ssa|vtt|sub|idx|nfo|txt|md|pdf|jpe?g|png|gif|webp|bmp|svg|zip|rar|7z|torrent)$/i;
const ancillaryVideoPattern = /(?:^|[\s._\-【\[(（])(片头|片尾|预告片?|花絮|幕后|宣传片|主题曲|op|ed|mv)(?:\d{1,2})?(?=[\s._\-】\])）]|$)/i;

export class QuarkApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'QuarkApiError';
    this.code = options.code || 'QUARK_API_ERROR';
    this.statusCode = options.statusCode || 502;
    this.details = options.details;
  }
}

export const fetchWithResponseHeaderTimeout = async (
  fetcher,
  input,
  init = {},
  timeoutMs = MEDIA_RESPONSE_HEADER_TIMEOUT_MS
) => {
  const timeoutController = new AbortController();
  const timeoutError = Object.assign(new Error('等待媒体节点响应超时'), { name: 'TimeoutError' });
  const timeout = setTimeout(() => timeoutController.abort(timeoutError), timeoutMs);
  timeout.unref?.();

  const externalSignal = init.signal;
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, timeoutController.signal])
    : timeoutController.signal;

  try {
    // fetch 在响应头到达后便会返回。此处随即清除定时器，使较大的媒体响应体
    // 可以继续流式传输；客户端取消仍会通过 externalSignal 中止响应体。
    return await fetcher(input, { ...init, signal });
  } finally {
    clearTimeout(timeout);
  }
};

const isTransientLibraryReadError = error => {
  const code = String(error?.code || '');
  const statusCode = Number(error?.statusCode) || 0;
  return statusCode >= 500 && [
    'QUARK_NETWORK_ERROR',
    'QUARK_INVALID_RESPONSE',
    'QUARK_HTTP_ERROR',
    'QUARK_DRIVE_LIST_FAILED'
  ].includes(code);
};

export const waitForVideoEpisodes = async ({
  scan,
  attempts = 5,
  delay = attempt => new Promise(resolve => setTimeout(resolve, 350 * attempt))
}) => {
  const maxAttempts = Math.max(1, Math.min(10, Number(attempts) || 5));
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const episodes = await scan();
      lastError = null;
      if (episodes.length) return episodes;
    } catch (error) {
      if (!isTransientLibraryReadError(error)) throw error;
      lastError = error;
    }
    if (attempt < maxAttempts) await delay(attempt);
  }
  if (lastError) throw lastError;
  return [];
};

export const acquireLibraryMutationLocks = (locks, keys) => {
  const normalizedKeys = [...new Set(keys.map(value => String(value || '').trim()).filter(Boolean))];
  if (normalizedKeys.some(key => locks.has(key))) {
    throw new QuarkApiError('该影片正在转存、换源或删除，请等待当前操作完成', {
      code: 'LIBRARY_MUTATION_IN_PROGRESS',
      statusCode: 409
    });
  }
  for (const key of normalizedKeys) locks.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const key of normalizedKeys) locks.delete(key);
  };
};

export const switchLibrarySourceFolders = async ({
  replacementFid,
  stagedFid,
  mediaTitle,
  backupName,
  renameItem,
  trashItems
}) => {
  await renameItem(replacementFid, backupName);
  try {
    await renameItem(stagedFid, mediaTitle);
  } catch (switchError) {
    try {
      await renameItem(replacementFid, mediaTitle);
    } catch (rollbackError) {
      throw new QuarkApiError('换源切换失败且旧目录自动恢复失败，请暂时不要继续操作并前往网盘检查目录', {
        code: 'LIBRARY_REPLACEMENT_ROLLBACK_FAILED',
        statusCode: 502,
        details: {
          switchError: switchError instanceof Error ? switchError.message : String(switchError),
          rollbackError: rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
        }
      });
    }
    throw new QuarkApiError('新片源切换失败，旧片源已自动恢复', {
      code: 'LIBRARY_REPLACEMENT_FAILED',
      statusCode: 502,
      details: { cause: switchError instanceof Error ? switchError.message : String(switchError) }
    });
  }

  let cleanupPending = false;
  try {
    await trashItems([replacementFid]);
  } catch {
    // 新目录已经正式生效，不能因为旧备份清理失败而回滚成功的换源。
    cleanupPending = true;
  }
  return { cleanupPending };
};

const createAuthError = (message = '播放认证已失效，请重新认证', details) => new QuarkApiError(message, {
  code: 'QUARK_AUTH_REQUIRED',
  statusCode: 401,
  details
});

const isAuthResponse = result => {
  const code = Number(result?.code);
  const status = Number(result?.__upstreamStatus);
  return status === 401 || status === 403 || code === 401 || code === 32003 || code === 31001 || code === 41020;
};

const isCredentialAuthFailure = error => {
  if (error?.code !== 'QUARK_AUTH_REQUIRED') return false;
  const upstreamStatus = Number(error?.details?.upstreamStatus);
  const upstreamCode = Number(error?.details?.upstreamCode);
  return upstreamStatus === 401
    || upstreamStatus === 403
    || [401, 31001, 32003].includes(upstreamCode);
};

const isShareUnavailableMessage = message => /(?:取消|删除|撤销).*分享|分享.*(?:失效|过期|删除|不存在|取消|撤销)|不存在.*分享|文件.*(?:违规|已被屏蔽)|违规.*(?:文件|分享)|(?:分享者|分享用户|分享账号|分享人).*(?:封禁|封停|禁用|违规)/.test(String(message || ''));

const libraryUpdateFailureStatus = (card, error) => {
  const code = String(error?.code || '');
  const rawMessage = String(error instanceof Error ? error.message : '暂时无法检查更新');
  let message = rawMessage;
  if (code === 'QUARK_SHARE_UNAVAILABLE') {
    message = '原片源暂不可用；已保存的剧集不受影响，可在“我的”查看自动追更状态';
  } else if (code === 'QUARK_AUTH_REQUIRED') {
    message = '片源访问暂时受限，请稍后重试';
  } else if (code === 'MEDIA_FOLDER_FORBIDDEN') {
    message = '片库目录已变更，请刷新片库后重试';
  } else if (/转存|任务/.test(rawMessage)) {
    message = '补充内容暂未完成，请稍后重试';
  }
  return {
    quarkFid: card.quarkFid,
    title: card.title,
    localEpisodeCount: 0,
    sourceEpisodeCount: 0,
    latestEpisodeNumber: 0,
    latestEpisodeTitle: '',
    newEpisodeCount: 0,
    updateCheckedAt: new Date().toISOString(),
    updateCheckAvailable: false,
    code,
    message
  };
};

const createDriveOperationUrl = (path, params = {}) => {
  const url = new URL(`${API_HOST}/${String(path || '').replace(/^\/+/, '')}`);
  url.searchParams.set('pr', 'ucpro');
  url.searchParams.set('fr', 'pc');
  url.searchParams.set('uc_param_str', '');
  url.searchParams.set('app', 'clouddrive');
  url.searchParams.set('__dt', String(Math.floor(60_000 + Math.random() * 240_000)));
  url.searchParams.set('__t', String(Date.now() / 1000));
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, String(value));
  }
  return url;
};

const parseShareUrl = shareUrl => {
  const value = String(shareUrl || '').trim();
  const pwdId = value.match(/pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/i)?.[1] || '';
  if (!pwdId) {
    throw new QuarkApiError('这张卡片没有有效的网盘分享链接，请先换源', {
      code: 'INVALID_QUARK_SHARE',
      statusCode: 400
    });
  }
  return { pwdId, shareUrl: `https://pan.quark.cn/s/${pwdId}` };
};

const isVideoFile = item => {
  if (!item || item.file_type === 0 || item.dir) return false;
  if (nonVideoExtensionPattern.test(item.file_name || '')) return false;
  const formatType = String(item.format_type || '').toLowerCase();
  const category = String(item.category || item.obj_category || '').toLowerCase();
  if (formatType.startsWith('video') || category === 'video') return true;
  // A renamed suffix cannot turn a provider-confirmed image/audio file into video.
  if (/^(?:image|audio)\//.test(formatType) || ['image', 'audio'].includes(category)) return false;
  return videoExtensionPattern.test(item.file_name || '');
};

const extractEpisodeNumber = fileName => {
  const name = String(fileName || '').replace(/\.[a-z\d]{2,5}$/i, '');
  const explicit = [
    /s\d{1,2}e(\d{1,4})/i,
    /(?:ep?|episode)[\s._-]*(\d{1,4})/i,
    /第\s*(\d{1,4})\s*[集话期]/
  ];
  for (const pattern of explicit) {
    const match = name.match(pattern);
    if (match) return Number(match[1]);
  }

  // Numeric filenames are episode identifiers, including 264/265/1080.
  // Codec/resolution numbers are ignored only when they occur as metadata.
  const numberedFile = name.match(/^\s*(\d{1,4})(?:\s+(?:4k|1080p|2160p|720p)(?:\s.*)?)?\s*$/i);
  if (numberedFile && Number(numberedFile[1]) > 0 && Number(numberedFile[1]) <= 5000) return Number(numberedFile[1]);

  if (/^(?:19|20)\d{2}[\s._-]/.test(name)) return null;

  const bracketed = name.match(/[\[【(（]\s*(\d{1,4})\s*[\]】)）]/);
  if (bracketed) return Number(bracketed[1]);

  const ignored = new Set([2160, 1440, 1080, 720, 576, 480, 360, 266, 265, 264]);
  const leading = name.match(/^\s*(\d{1,4})(?=\D|$)/);
  if (leading) {
    const value = Number(leading[1]);
    if (value > 0 && value < 1900 && !ignored.has(value)) return value;
  }

  const fallbackName = name.replace(/[\[【(（]?(?:19|20)\d{2}[._/-]\d{1,2}[._/-]\d{1,2}[\]】)）]?/g, ' ');
  const candidates = [...fallbackName.matchAll(/\d{1,4}/g)].filter(match => {
    const value = Number(match[0]);
    if (!value || ignored.has(value) || (value >= 1900 && value <= 2100)) return false;
    const before = fallbackName.slice(Math.max(0, match.index - 3), match.index).toLowerCase();
    const after = fallbackName.slice(match.index + match[0].length, match.index + match[0].length + 5).toLowerCase();
    return !/(?:[hx]|ddp)$/.test(before) && !/^(?:p|k|bit|ch|audio|aac|\.\d)/.test(after);
  });
  return candidates.length === 1 ? Number(candidates[0][0]) : null;
};

const formatBytes = value => {
  const size = Number(value) || 0;
  if (!size) return '';
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(2)} GB`;
  return `${(size / 1024 ** 2).toFixed(1)} MB`;
};

const formatDuration = value => {
  const seconds = Math.max(0, Number(value) || 0);
  if (!seconds) return '';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours} 小时 ${minutes} 分` : `${minutes} 分钟`;
};

const qualityMeta = (resolution, width, height) => {
  const key = String(resolution || '').toLowerCase();
  const numericHeight = Number(height) || 0;
  const labelMap = {
    normal: '标清',
    low: '流畅',
    high: '高清',
    super: '超高清',
    '2k': '2K',
    '4k': '4K',
    source: '原画',
    original: '原画'
  };
  const inferredLabel = numericHeight >= 2160 ? '4K'
    : numericHeight >= 1440 ? '2K'
      : numericHeight >= 1080 ? '超高清'
        : numericHeight >= 720 ? '高清'
          : numericHeight ? `${numericHeight}P` : '原画';
  const rank = numericHeight || ({ normal: 360, low: 480, high: 720, super: 1080, '2k': 1440, '4k': 2160, source: 4320, original: 4320 }[key] || 0);
  return { key: key || `${numericHeight || 'source'}p`, label: labelMap[key] || inferredLabel, rank };
};

const arrayFrom = value => {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
};

const firstNonEmpty = (...values) => values.find(value => typeof value === 'string' && value.trim()) || '';

const normalizePlaybackAudioTracks = items => items.map((item, index) => ({
  id: String(item.id ?? item.audio_track_id ?? item.index ?? index),
  label: firstNonEmpty(item.name, item.label, item.title, item.language, item.lang) || `音轨 ${index + 1}`,
  language: firstNonEmpty(item.language, item.lang),
  codec: firstNonEmpty(item.codec, item.audio_codec, item.codec_name),
  channels: String(item.channels || item.channel_layout || '')
}));

const playbackVideoItems = data => [
  ...arrayFrom(data?.video_list),
  ...arrayFrom(data?.videos),
  ...arrayFrom(data?.transcoding_list)
];
const dolbyVisionProfile = item => Number(item?.video_info?.dolby_vision?.profile
  || item?.video?.dolby_vision?.profile || item?.dolby_vision?.profile) || 0;
const hasCompatibleStereo = source => !source.isHls && source.mimeType === 'video/mp4' && !source.colorCompatibilityRisk
  && source.audioTracks?.some(track => /^(?:2|stereo)$/i.test(track.channels) && /^(?:aac|mp4a)(?:\b|$)/i.test(track.codec));

const hasRawPlaybackSource = data => playbackVideoItems(data).some(item => {
  const info = item?.video_info || item?.video || {};
  return Boolean(firstNonEmpty(item?.m3u8_url, item?.play_url, item?.video_url, item?.url, info?.url));
});

const mergeCookieHeaders = (...headers) => {
  const cookies = new Map();
  for (const header of headers) {
    for (const part of String(header || '').split(/;\s*/)) {
      const separator = part.indexOf('=');
      if (separator <= 0) continue;
      const name = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();
      if (name) cookies.set(name, value);
    }
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
};

const responseCookieHeader = headers => {
  const values = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie()
    : String(headers?.get?.('set-cookie') || '').split(/,(?=\s*[!#$%&'*+\-.^_`|~\w]+=)/);
  return values.map(value => String(value).split(';', 1)[0].trim()).filter(Boolean).join('; ');
};

const getSavedFids = data => data?.save_as?.save_as_top_fids
  || data?.save_as_top_fids
  || data?.save_as?.top_fids
  || [];

const sanitizeFolderName = value => String(value || '')
  .replace(/[\\/:*?"<>|]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 120);

const normalizeLibraryTitle = value => sanitizeFolderName(value)
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[\s·•:：—_.,，。!！?？《》“”'"【】\[\]()（）-]+/g, '');

const libraryTitleMutationKey = (principal, category, title) =>
  `title:${principal.folder}:${category}:${normalizeLibraryTitle(title)}`;
const libraryFidMutationKey = (principal, fid) => `fid:${principal.folder}:${String(fid || '').trim()}`;

const genericMediaTitlePattern = /^(?:烟雨视频|我的网盘库|待识别片名|未命名影片|网盘影视资源)$/i;

const resolveMediaTitle = (requestedTitle, shareTitle) => {
  const requested = sanitizeFolderName(requestedTitle);
  const shared = sanitizeFolderName(shareTitle);
  if (!requested || genericMediaTitlePattern.test(requested)) return shared || '未命名影片';
  return requested;
};

const normalizeFileTimestamp = (...values) => {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const numeric = typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value).trim())
      ? Number(value)
      : Number.NaN;
    const timestamp = Number.isFinite(numeric)
      ? (numeric < 1_000_000_000_000 ? numeric * 1000 : numeric)
      : Date.parse(String(value));
    if (Number.isFinite(timestamp) && timestamp > 0) return new Date(timestamp).toISOString();
  }
  return '';
};

const serializeEpisode = item => {
  const episodeNumber = extractEpisodeNumber(item.file_name) ?? 0;
  const part = String(item.file_name || '').match(/\d{1,4}\s*(?:[集话期]\s*)?[（(]?([上中下])(?=\D|$)/)?.[1] || '';
  const season = seasonNumber(item.file_name)
    || String(item.source_path || '').split('/').reverse().map(seasonNumber).find(Boolean) || 0;
  return {
    fid: item.fid,
    shareFidToken: item.share_fid_token,
    parentFid: item.pdir_fid || '0',
    fileName: item.file_name || (episodeNumber ? `第 ${episodeNumber} 集` : '正片'),
    episodeNumber,
    seasonNumber: season,
    sourcePath: item.source_path || '',
    episodeTitle: episodeNumber ? `${season ? `第 ${season} 季 · ` : ''}第 ${episodeNumber} 集${part ? `（${part}）` : ''}` : '正片',
    episodePart: part,
    updatedAt: normalizeFileTimestamp(
      item.updated_at,
      item.update_time,
      item.modified_at,
      item.created_at
    ),
    size: Number(item.size) || 0,
    sizeFormatted: formatBytes(item.size),
    duration: Number(item.duration) || 0,
    durationFormatted: formatDuration(item.duration),
    formatType: item.format_type || 'video',
    width: Number(item.video_width) || 0,
    height: Number(item.video_height) || 0,
    fps: Number(item.fps) || 0,
    maxResolution: item.video_max_resolution || '',
    previewUrl: item.preview_url || ''
  };
};

const preferEpisode = (left, right, preferCompatibleColor) => {
  if (preferCompatibleColor) {
    const color = episode => firstLabeledColor([episode.fileName, ...episode.sourcePath.split('/').reverse()]);
    const difference = sourceColorRank(color(left)) - sourceColorRank(color(right));
    if (difference) return difference > 0 ? right : left;
  }
  const leftScore = [left.duration, left.height, left.width, left.size];
  const rightScore = [right.duration, right.height, right.width, right.size];
  for (let index = 0; index < leftScore.length; index += 1) {
    if (leftScore[index] !== rightScore[index]) return rightScore[index] > leftScore[index] ? right : left;
  }
  return collator.compare(right.fileName, left.fileName) > 0 ? right : left;
};

export const normalizePlaybackEpisodes = (items, { preferCompatibleColor = false } = {}) => {
  const playable = items
    .filter(isVideoFile)
    .filter(item => !ancillaryVideoPattern.test(String(item.file_name || ''))
      && !isAncillaryVideoPath(`${item.source_path || ''}/${item.file_name || ''}`))
    .map(serializeEpisode);
  const numbered = playable.filter(episode => episode.episodeNumber > 0);
  const candidates = numbered.length >= 2 ? numbered : playable;
  const unique = new Map();
  for (const episode of candidates) {
    const key = episode.episodeNumber > 0
      ? episodeKey(episode)
      : `file:${String(episode.fileName).normalize('NFKC').toLowerCase()}`;
    unique.set(key, unique.has(key) ? preferEpisode(unique.get(key), episode, preferCompatibleColor) : episode);
  }
  return [...unique.values()].sort((left, right) => {
    if ((left.seasonNumber || 1) !== (right.seasonNumber || 1)) return (right.seasonNumber || 1) - (left.seasonNumber || 1);
    if (left.episodeNumber !== right.episodeNumber) return right.episodeNumber - left.episodeNumber;
    return collator.compare(right.fileName, left.fileName);
  });
};

const publicUpdateStatus = status => ({
  quarkFid: status.quarkFid,
  title: status.title,
  localEpisodeCount: status.localEpisodeCount,
  ...(status.localEpisodeNumbers ? { localEpisodeNumbers: status.localEpisodeNumbers } : {}),
  sourceEpisodeCount: status.sourceEpisodeCount,
  latestEpisodeNumber: status.latestEpisodeNumber,
  latestEpisodeTitle: status.latestEpisodeTitle,
  newEpisodeCount: status.newEpisodeCount,
  updateCheckedAt: status.updateCheckedAt,
  updateCheckAvailable: status.updateCheckAvailable,
  ...(status.code ? { code: status.code } : {}),
  ...(status.message ? { message: status.message } : {})
});

export class QuarkGateway {
  constructor({ credentialStore, playbackCache, libraryConfigStore, tvPlaybackClient }) {
    this.credentialStore = credentialStore;
    this.playbackCache = playbackCache;
    this.libraryConfigStore = libraryConfigStore;
    this.tvPlaybackClient = tvPlaybackClient;
    this.directPlaybackEnabled = process.env.PLAYER_MEDIA_DELIVERY !== 'proxy';
    this.sessions = new Map();
    this.stereoProbes = new Map();
    this.accountCache = null;
    this.libraryRootCache = null;
    this.namedRootCache = new Map();
    this.userRootCache = new Map();
    this.libraryAccessCache = new Map();
    this.driveEpisodeCache = new Map();
    this.libraryUpdateCache = new Map();
    this.libraryMutationLocks = new Set();
    this.cleanupTimer = setInterval(() => this.#cleanupSessions(), 10 * 60 * 1000);
    this.cleanupTimer.unref?.();
  }

  async getAccountStatus(force = false) {
    const cookie = this.credentialStore.getCookie();
    if (!cookie) return { isConfigured: false, isAuthenticated: false, isSvip: false };
    if (!force && this.accountCache && Date.now() - this.accountCache.checkedAt < ACCOUNT_CACHE_MS) {
      return this.accountCache.value;
    }

    try {
      const value = await this.validateCookie(cookie);
      this.accountCache = { checkedAt: Date.now(), value };
      return value;
    } catch (error) {
      if (error.code === 'QUARK_AUTH_REQUIRED') {
        return { isConfigured: true, isAuthenticated: false, isSvip: false };
      }
      throw error;
    }
  }

  async getPlaybackStatus(force = false) {
    const storedTvAuth = this.credentialStore.getTvAuth?.();
    const [libraryStatus, playbackStatus] = await Promise.all([
      this.getAccountStatus(force).catch(() => ({
        isConfigured: this.credentialStore.isConfigured(),
        isAuthenticated: false
      })),
      this.tvPlaybackClient?.getStatus?.().catch(() => ({
        isConfigured: Boolean(storedTvAuth?.refreshToken),
        isAuthenticated: false
      })) || Promise.resolve({ isConfigured: false, isAuthenticated: false })
    ]);
    const cookiePlaybackConfigured = Boolean(libraryStatus.isAuthenticated);
    const advancedPlaybackConfigured = Boolean(playbackStatus.isAuthenticated);
    return {
      isConfigured: Boolean(libraryStatus.isConfigured || playbackStatus.isConfigured),
      libraryConfigured: cookiePlaybackConfigured,
      cookiePlaybackConfigured,
      advancedPlaybackConfigured,
      isAuthenticated: cookiePlaybackConfigured || advancedPlaybackConfigured,
      nickname: playbackStatus.nickname || libraryStatus.nickname || ''
    };
  }

  async validateCookie(cookie) {
    const cleanCookie = String(cookie || '').trim();
    if (!cleanCookie) throw createAuthError('请输入有效的播放服务凭证');

    const [account, member] = await Promise.all([
      this.#requestJson('https://pan.quark.cn/account/info', { cookie: cleanCookie }),
      this.#requestJson(`${API_HOST}/member?pr=ucpro&fr=pc`, { cookie: cleanCookie })
    ]);
    const accountValid = account?.code === 'OK' && account?.data;
    const memberValid = member?.code === 0 && member?.data;
    if (!accountValid || !memberValid) throw createAuthError();

    const memberData = member.data || {};
    const memberType = String(memberData.member_type || memberData.member_info?.member_type || '');
    const superVipExpiry = Number(memberData.super_vip_exp_at) || 0;
    const isSvip = /super|svip/i.test(memberType) || superVipExpiry * 1000 > Date.now();
    return {
      isConfigured: true,
      isAuthenticated: true,
      isSvip,
      memberType,
      nickname: account.data?.nickname || ''
    };
  }

  async saveCookie(cookie) {
    const status = await this.validateCookie(cookie);
    // 用户复制的完整 Cookie 中包含网盘写操作会话。保存时主动删除并重签
    // __puus 会把一个可用会话替换成服务端 IP 下的风险会话，造成目录可读、
    // 转存却被 41020 拒绝。原样保存，只有上游明确拒绝时才尝试刷新。
    this.credentialStore.saveCookie(String(cookie || '').trim());
    // 分享 stoken 与签发它的 Cookie 会话绑定。重新保存 Cookie 后继续复用
    // 之前“检查更新”的缓存，会让转存端点将新 Cookie 也判定为失效。
    this.libraryUpdateCache.clear();
    this.sessions.clear();
    this.accountCache = { checkedAt: Date.now(), value: status };
    return status;
  }

  async listLibrary(user = SYSTEM_USER) {
    const principal = normalizeUser(user);
    const cookie = this.#requireCookie();
    const roots = [];
    const userRoot = await this.#getUserRoot(cookie, principal, false);
    if (userRoot) roots.push(userRoot);
    if (principal.includeLegacyRoot) {
      const configuredRoot = await this.#getLibraryRoot(cookie, false);
      if (configuredRoot) roots.push(configuredRoot);
      const config = this.libraryConfigStore?.get?.() || {};
      if (config.legacyRootFolderName && config.legacyRootFolderName !== config.rootFolderName) {
        const legacyRoot = await this.#findOwnedRoot(cookie, config.legacyRootFolderName);
        if (legacyRoot) roots.push(legacyRoot);
      }
    }

    const items = [];
    const seenRoots = new Set();
    for (const root of roots) {
      if (!root?.fid || seenRoots.has(root.fid)) continue;
      seenRoots.add(root.fid);
      const rootChildren = await this.#listDriveFolder(root.fid, cookie);
      // Cold playback revalidates membership here. Read the four independent
      // categories together, preserving order and only caching complete results.
      const categories = await Promise.all(Object.entries(QUARK_LIBRARY_FOLDERS).map(async ([category, folderName]) => {
        const categoryFolder = rootChildren.find(item => (item.file_type === 0 || item.dir) && item.file_name === folderName);
        const mediaFolders = categoryFolder ? await this.#listDriveFolder(categoryFolder.fid, cookie) : [];
        return { category, folderName, mediaFolders };
      }));
      for (const { category, folderName, mediaFolders } of categories) {
        for (const folder of mediaFolders) {
          if (folder.file_type !== 0 && !folder.dir) continue;
          if (String(folder.file_name || '').startsWith(RESERVED_LIBRARY_FOLDER_PREFIX)) continue;
          items.push({
            id: `quark:${folder.fid}`,
            quarkFid: folder.fid,
            title: folder.file_name,
            category,
            tag: '云端片库',
            status: '已入库',
            desc: `已转存至云端网盘 · ${folderName}`,
            poster: '',
            quarkQuality: folder.video_max_resolution || ''
          });
        }
      }
    }
    const unique = [...new Map(items.map(item => [item.quarkFid, item])).values()]
      .sort((left, right) => collator.compare(left.title, right.title));
    this.libraryAccessCache.set(libraryAccessKey(principal), {
      checkedAt: Date.now(),
      fids: new Set(unique.map(item => item.quarkFid))
    });
    return unique;
  }

  async trashLibraryItem(quarkFid, user = SYSTEM_USER) {
    const principal = normalizeUser(user);
    const cookie = this.#requireCookie();
    const fid = String(quarkFid || '').trim();
    if (!fid || fid.length > 240) {
      throw new QuarkApiError('影片目录标识无效，无法删除', { code: 'INVALID_MEDIA_FID', statusCode: 400 });
    }

    const releaseMutation = acquireLibraryMutationLocks(this.libraryMutationLocks, [
      libraryFidMutationKey(principal, fid)
    ]);
    try {
      await this.#assertLibraryAccess(fid, principal);
      await this.#trashDriveFids([fid], cookie);
      this.driveEpisodeCache.delete(fid);
      for (const key of [...this.libraryAccessCache.keys()]) {
        if (key.startsWith(`${principal.folder}:`)) this.libraryAccessCache.delete(key);
      }
      this.libraryUpdateCache.clear();
      for (const [sessionId, session] of this.sessions.entries()) {
        if (session.kind === 'drive' && session.driveFid === fid) {
          this.sessions.delete(sessionId);
        }
      }
      return { deletedCount: 1, deletedFid: fid };
    } finally {
      releaseMutation();
    }
  }

  async libraryFolderIds(user) {
    const principal = normalizeUser(user);
    const cached = this.libraryAccessCache.get(libraryAccessKey(principal));
    if (cached && Date.now() - cached.checkedAt <= 60_000) return cached.fids;
    return new Set((await this.listLibrary(principal)).map(item => item.quarkFid));
  }

  async importShare({
    shareUrl,
    quarkShareUrl,
    title,
    category,
    passcode = '',
    quarkPasscode = '',
    quarkFid: replaceQuarkFid = '',
    appendToFid = '',
    quarkSelectionFids,
    quarkRequiredEpisodes,
    quarkVerifiedShareTitle, quarkFileChecks
  }, user = SYSTEM_USER) {
    const principal = normalizeUser(user);
    const cookie = this.#requireCookie();
    const resourceShareUrl = shareUrl || quarkShareUrl;
    const resourcePasscode = passcode || quarkPasscode;
    const folderName = QUARK_LIBRARY_FOLDERS[category];
    if (!folderName) {
      throw new QuarkApiError('影视类型无效', { code: 'INVALID_MEDIA_CATEGORY', statusCode: 400 });
    }
    const libraryConfig = this.libraryConfigStore?.get?.();
    if (libraryConfig?.rootShareUrl
      && parseShareUrl(libraryConfig.rootShareUrl).pwdId === parseShareUrl(resourceShareUrl).pwdId) {
      throw new QuarkApiError('该链接是片库根目录，不能作为影视资源转存', {
        code: 'LIBRARY_ROOT_CANNOT_IMPORT',
        statusCode: 400
      });
    }

    const share = await this.#resolveShareCredentials({
      shareUrl: resourceShareUrl,
      passcode: resourcePasscode,
      cookie
    });
    // Validate the complete selection before creating or replacing any library directory.
    const selectionTree = quarkSelectionFids === undefined
      ? null : await this.#readShareTree(share, cookie);
    const sidecars = Array.isArray(quarkFileChecks) && quarkFileChecks.some(tag => typeof tag === 'string' && tag.startsWith('s.'))
      ? sidecarEvidenceTags(selectionTree || [], isVideoFile, isTextSubtitleFile) : undefined;
    assertFileSelection(selectionTree || [], quarkSelectionFids, quarkFileChecks, sidecars);
    const selectedItems = selectionTree
      ? includeSubtitleCompanions(selectionTree, resolveShareSelection(selectionTree, quarkSelectionFids)) : null;
    const subtitleTree = selectionTree || await this.#readShareTree(share, cookie);
    const subtitleScope = selectedItems ? entriesInSelection(subtitleTree, selectedItems) : subtitleTree;
    share.extraSubtitles = subtitleScope.filter(isSubtitleFile);
    share.subtitleTree = subtitleTree;
    share.subtitleFolders = new Map();
    for (const item of subtitleTree) {
      const parent = item.parentFid || '0';
      if (!share.subtitleFolders.has(parent)) share.subtitleFolders.set(parent, []);
      share.subtitleFolders.get(parent).push(item);
    }
    const mediaTitle = resolveMediaTitle(title, share.title);
    const replacementFid = String(replaceQuarkFid || '').trim();
    const appendFid = String(appendToFid || '').trim();
    if (replacementFid.length > 240) {
      throw new QuarkApiError('原影片目录标识无效，无法换源', {
        code: 'INVALID_MEDIA_FID',
        statusCode: 400
      });
    }
    if (appendFid.length > 240 || (appendFid && replacementFid)) {
      throw new QuarkApiError('补集目标不正确', { code: 'INVALID_MEDIA_FID', statusCode: 400 });
    }
    const mutationKeys = [libraryTitleMutationKey(principal, category, mediaTitle)];
    if (replacementFid) mutationKeys.push(libraryFidMutationKey(principal, replacementFid));
    const releaseMutation = acquireLibraryMutationLocks(this.libraryMutationLocks, mutationKeys);
    let releaseFolder;

    try {
      const shareItems = selectionTree
        ? this.#selectedLibraryEpisodes(selectionTree, selectedItems, category)
        : await this.#walkShareDirectory({
        pwdId: share.pwdId,
        stoken: share.stoken,
        title: share.title,
        category,
        cookie
      });
      if (!shareItems.length) {
        throw new QuarkApiError('分享中没有可识别的正片视频，无法转存', { code: 'QUARK_SHARE_EMPTY', statusCode: 422 });
      }
      assertVerifiedImport({ expectedTitle: quarkVerifiedShareTitle, shareTitle: share.title, requiredEpisodes: quarkRequiredEpisodes },
        shareItems.filter(item => !ancillaryVideoPattern.test(item.fileName || item.file_name || '')).map(item => item.episodeNumber || extractEpisodeNumber(item.fileName || item.file_name)));
      const userRoot = appendFid ? null : await this.#getUserRoot(cookie, principal, true);
      const categoryFolder = userRoot ? await this.#ensureDriveFolder(userRoot.fid, folderName, cookie) : null;

      if (replacementFid) {
        return await this.#replaceLibrarySource({
          principal,
          cookie,
          category,
          categoryFolder,
          folderName,
          mediaTitle,
          replacementFid,
          share,
          shareItems,
          resourcePasscode
        });
      }

      const existingTarget = appendFid ? await this.describeArchiveLibrary({ title: mediaTitle, category, quarkFid: appendFid }, principal) : null;
      const mediaFolder = existingTarget ? { fid: existingTarget.quarkFid } : await this.#ensureDriveFolder(categoryFolder.fid, mediaTitle, cookie);
      releaseFolder = acquireLibraryMutationLocks(this.libraryMutationLocks, [libraryFidMutationKey(principal, mediaFolder.fid)]);
      const existing = await this.#walkDriveDirectory(mediaFolder.fid, cookie);
      const missing = missingLibraryEpisodes(existing, shareItems, { title: mediaTitle, category });
      const savedFids = await this.#transferSharedItems({
        share,
        items: missing,
        targetFolderFid: mediaFolder.fid,
        category,
        cookie,
        passcode: resourcePasscode
      });
      this.driveEpisodeCache.delete(mediaFolder.fid);
      this.libraryUpdateCache.clear();

      return {
        item: this.#libraryItem({
          fid: mediaFolder.fid,
          mediaTitle,
          category,
          folderName,
          pwdId: share.pwdId
        }),
        transferredCount: missing.length,
        reusedCount: shareItems.length - missing.length,
        savedFids
      };
    } finally {
      releaseFolder?.();
      releaseMutation();
    }
  }

  async checkLibraryUpdates(cards, user = SYSTEM_USER, { force = false } = {}) {
    const principal = normalizeUser(user);
    const cookie = this.#requireCookie();
    const candidates = cards.filter(card => card?.quarkFid);
    const results = new Array(candidates.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length) {
        const index = cursor;
        cursor += 1;
        try {
          results[index] = await this.#inspectLibraryUpdate(candidates[index], principal, cookie, force, owned => { results[index] = owned; });
        } catch (error) {
          // 仅在整个账号确实退出时中止检查。单个失效分享、风控或目录变化
          // 应只影响对应卡片，避免一次失败让整页更新功能不可用。
          if (isCredentialAuthFailure(error)) throw error;
          results[index] = { ...libraryUpdateFailureStatus(candidates[index], error), ...results[index] };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, candidates.length) }, worker));
    return results.map(publicUpdateStatus);
  }

  async applyLibraryUpdates(cards, user = SYSTEM_USER, { isCurrent = () => true } = {}) {
    const principal = normalizeUser(user);
    const cookie = this.#requireCookie();
    let transferredCount = 0;
    const failures = [];
    for (const card of cards) {
      if (!card?.quarkFid) continue;
      if (card.quarkArchiveImported) { failures.push({quarkFid:card.quarkFid,title:card.title,code:'ARCHIVE_UPDATE_REQUIRES_EXTRACTION',message:'请通过解压入库核对新集数。'});continue; }
      let releaseMutation;
      try {
        releaseMutation = acquireLibraryMutationLocks(this.libraryMutationLocks, [
          libraryTitleMutationKey(principal, card.category, card.title),
          libraryFidMutationKey(principal, card.quarkFid)
        ]);
        if (!isCurrent(card)) throw new QuarkApiError('影片来源已变更，等待下次检查', { code: 'LIBRARY_SOURCE_CHANGED', statusCode: 409 });
        await this.#assertLibraryAccess(card.quarkFid, principal);
        // 点击更新时重新签发分享 stoken，不使用页面自动检查留下的旧会话。
        const status = await this.#inspectLibraryUpdate(card, principal, cookie, true);
        if (!status.updateCheckAvailable) {
          failures.push({ title: card.title, code: status.code, message: status.message || '当前片源暂时无法更新' });
          continue;
        }
        if (!status.missingEpisodes.length) continue;
        if (!isCurrent(card)) throw new QuarkApiError('影片来源已变更，等待下次检查', { code: 'LIBRARY_SOURCE_CHANGED', statusCode: 409 });
        await this.#transferSharedItems({
          share: status, items: status.missingEpisodes, targetFolderFid: card.quarkFid, category: card.category,
          cookie, passcode: status.passcode
        });
        transferredCount += status.missingEpisodes.length;
      } catch (error) {
        if (isCredentialAuthFailure(error)) throw error;
        const failure = libraryUpdateFailureStatus(card, error);
        failures.push({ title: failure.title, code: failure.code, message: failure.message });
      } finally {
        this.driveEpisodeCache.delete(card.quarkFid);
        this.libraryUpdateCache.delete(this.#libraryUpdateCacheKey(card, principal));
        releaseMutation?.();
      }
    }
    const items = await this.checkLibraryUpdates(cards, principal, { force: true });
    return {
      transferredCount,
      failedCount: failures.length,
      failures,
      items,
      checkedAt: new Date().toISOString()
    };
  }

  async relinkLibrarySource(card, candidate, user, { isCurrent, commit }) {
    // Selected FIDs belong to the old share. A different share cannot safely
    // inherit them or silently expand the user's chosen scope to all episodes.
    if (card.quarkSelectionFids !== undefined) return false;
    const principal = normalizeUser(user);
    const release = acquireLibraryMutationLocks(this.libraryMutationLocks, [
      libraryTitleMutationKey(principal, card.category, card.title),
      libraryFidMutationKey(principal, card.quarkFid)
    ]);
    try {
      if (!isCurrent(card)) return false;
      await this.#assertLibraryAccess(card.quarkFid, principal);
      const cookie = this.#requireCookie();
      const share = await this.#resolveShareCredentials({ shareUrl: candidate.url, passcode: candidate.password, cookie });
      // Validate the complete set before deduplication can hide another work
      // with the same episode numbers in a mixed share.
      const episodes = await this.#walkShareDirectory({ ...share, title: share.title, cookie, rawEpisodes: true });
      const localEpisodes = await this.#walkDriveDirectory(card.quarkFid, cookie);
      if (!validateSourceCandidate({ card, shareTitle: share.title, episodes, localEpisodes }) || !isCurrent(card)) return false;
      // Commit only the source metadata. Folder and saved episode FIDs stay stable.
      const updated = commit(card, { quarkShareUrl: `https://pan.quark.cn/s/${share.pwdId}`, quarkPasscode: String(candidate.password || '') });
      this.libraryUpdateCache.clear();
      return updated;
    } finally {
      release();
    }
  }

  async createPlaybackSession({ quarkFid, shareUrl, title, passcode = '' }, user = SYSTEM_USER) {
    const principal = normalizeUser(user);
    if (quarkFid) {
      await this.#assertLibraryAccess(quarkFid, principal);
      return this.#createDrivePlaybackSession({ quarkFid, title }, principal);
    }
    return this.#createSharePlaybackSession({ shareUrl, title, passcode }, principal);
  }

  async getArchiveCapabilities() {
    const account = await this.getAccountStatus(true);
    if (!account.isAuthenticated) return { isAuthenticated: false, isSvip: false, supportedFormats: ['zip', 'rar', '7z'] };
    const member = await this.#requestJson(createDriveOperationUrl('member'), { cookie: this.#requireCookie() });
    const totalBytes = Number(member?.data?.total_capacity), usedBytes = Number(member?.data?.use_capacity);
    return { isAuthenticated: true, isSvip: account.isSvip, supportedFormats: ['zip', 'rar', '7z'],
      freeBytes: Number.isFinite(totalBytes) && Number.isFinite(usedBytes) ? Math.max(0, totalBytes - usedBytes) : undefined };
  }

  /** Resolve an existing movie folder without creating or replacing anything. */
  async describeArchiveLibrary({ title, category, quarkFid = '' }, user = SYSTEM_USER) {
    const name = sanitizeFolderName(title);
    if (!name || !QUARK_LIBRARY_FOLDERS[category] || typeof quarkFid !== 'string' || quarkFid.length > 240) {
      throw archiveError('影片目录信息不正确', 'INVALID_ARCHIVE_REQUEST', 400);
    }
    const library = await this.listLibrary(user);
    const matches = library.filter(item => item.category === category && searchTitleKey(item.title) === searchTitleKey(name));
    const target = quarkFid ? matches.find(item => item.quarkFid === quarkFid) : matches.length === 1 ? matches[0] : null;
    if (quarkFid && !target) throw archiveError('原片库目录已变化或不属于当前账号，请重新搜索。', 'ARCHIVE_TARGET_CHANGED', 409);
    if (!quarkFid && matches.length > 1) throw archiveError('片库存在多个同名目录，请先选择要补集的影片。', 'ARCHIVE_TARGET_AMBIGUOUS', 409);
    if (!target) return { quarkFid: '', episodes: [] };
    const episodes = await this.#walkDriveDirectory(target.quarkFid, this.#requireCookie());
    const seasons = new Set(episodes.filter(item => item.episodeNumber > 0).map(item => item.seasonNumber || 1));
    if (seasons.size > 1) throw archiveError('该片库包含多个季度，暂时无法安全确定要补充的集数。', 'ARCHIVE_SEASON_AMBIGUOUS', 409);
    const requestedSeason = seasonNumber(name), actualSeason = [...seasons][0];
    if ((requestedSeason && actualSeason && requestedSeason !== actualSeason) || (!requestedSeason && actualSeason > 1)) {
      throw archiveError('该片库的季度尚未确认，无法安全补集。', 'ARCHIVE_SEASON_AMBIGUOUS', 409);
    }
    return { quarkFid: target.quarkFid, episodes: episodes.map(item => ({ episodeNumber: item.episodeNumber, seasonNumber: item.seasonNumber || 0 })) };
  }

  /** Stage one archive in an account-owned system folder. No library record is created here. */
  async prepareArchiveImport({ shareUrl, archiveFid, fileCheck, episode = 0, passcode = '', archivePassword = '', operationId }, user = SYSTEM_USER,
    { state = {}, checkpoint = async () => {}, progress = () => {}, timeoutMs = 180000 } = {}) {
    const principal = normalizeUser(user);
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(operationId || '') || !archiveFid || archivePassword.length > 128) {
      throw archiveError('解压任务参数不正确', 'INVALID_ARCHIVE_REQUEST', 400);
    }
    if (state.owner && state.owner !== principal.username) throw archiveError('无权访问其他账号的解压任务', 'ARCHIVE_JOB_FORBIDDEN', 403);
    state.owner = principal.username;
    const persist = async () => checkpoint({ ...state });
    const cookie = this.#requireCookie();
    progress('checking', '正在检查网盘空间…');
    const capability = await this.getArchiveCapabilities();
    const share = await this.#resolveShareCredentials({ shareUrl, passcode, cookie });
    const tree = await this.#readShareTree(share, cookie);
    assertFileSelection(tree, [archiveFid], fileCheck ? [fileCheck] : undefined);
    const archive = tree.find(item => item.fid === archiveFid && item.file_type !== 0 && !item.dir);
    if (!archive || !supportedArchive(archive.file_name)) {
      throw archiveError(archiveFormat(archive?.file_name) === 'iso' ? '当前不支持自动解压 ISO，尚未转存；将继续使用可解压或可直播放的来源。' : '该文件不是支持的 ZIP、RAR 或7Z压缩包', 'QUARK_ARCHIVE_FORMAT_UNSUPPORTED');
    }
    if (episode && extractEpisodeNumber(archive.file_name) !== episode) throw archiveError('压缩包集号已变化，未开始转存。', 'QUARK_SOURCE_CHANGED', 409);
    if (state.fileCheck && state.fileCheck !== shareFileTag(archive)) throw archiveError('原压缩包已变化，请重新核对。', 'QUARK_SOURCE_CHANGED', 409);
    if (state.archiveFid && state.archiveFid !== archive.fid) throw archiveError('解压任务的来源已变化', 'QUARK_SOURCE_CHANGED', 409);
    requireArchiveCapacity(capability, Number(archive.size));
    state.fileCheck = shareFileTag(archive); state.archiveFid = archive.fid; state.sourceShareId = share.pwdId;
    state.archiveName = archive.file_name; state.archiveSize = Number(archive.size);
    const root = await this.#getUserRoot(cookie, principal, true);
    const area = await this.#ensureDriveFolder(root.fid, RESERVED_LIBRARY_FOLDER_PREFIX + '自动解压', cookie);
    const stage = await this.#ensureDriveFolder(area.fid, 'job_' + operationId, cookie);
    if (state.stageFid && state.stageFid !== stage.fid) throw archiveError('解压临时目录已变化，任务已停止', 'ARCHIVE_STAGE_CHANGED', 409);
    state.areaFid = area.fid; state.stageFid = stage.fid;
    const output = await this.#ensureDriveFolder(stage.fid, '解压内容', cookie);
    state.outputFid = output.fid;
    await persist();
    if (!state.savedArchiveFid) {
      progress('saving', '正在保存，请稍候…');
      const prior = (await this.#listDriveFolder(stage.fid, this.#requireCookie())).filter(item => item.file_name === archive.file_name && Number(item.size) === Number(archive.size));
      if (prior.length > 1) throw archiveError('临时目录中存在多个同名压缩包，请检查任务记录', 'ARCHIVE_STAGE_AMBIGUOUS', 409);
      state.savedArchiveFid = prior[0]?.fid;
      if (!state.savedArchiveFid) {
        const saved = await this.#saveSharedItems({ pwdId: share.pwdId, stoken: share.stoken, items: [archive], targetFolderFid: stage.fid,
          cookie: this.#requireCookie(), passcode });
        state.savedArchiveFid = saved[0];
      }
      if (!state.savedArchiveFid) throw archiveError('压缩包转存结果尚未确认，任务已停止以免重复转存。', 'ARCHIVE_SAVE_UNCONFIRMED', 502);
      await persist();
    }
    let episodes = await this.#walkDriveDirectory(output.fid, this.#requireCookie());
    if (!episodes.length) {
      if (!state.unarchiveTaskId) {
        if (state.submissionUnconfirmed) throw archiveError('上次解压提交结果未确认，已保留临时目录；请稍后重试检查，不会重复提交。', 'ARCHIVE_SUBMISSION_UNCONFIRMED', 409);
        progress('extracting', '正在保存，请稍候…');
        state.submissionUnconfirmed = true; await persist();
        const response = await this.#requestJson(createDriveOperationUrl('archive/unarchive'), {
          method: 'POST', cookie: this.#requireCookie(), userAgent: QUARK_DESKTOP_USER_AGENT,
          body: { fid: state.savedArchiveFid, to_pdir_fid: output.fid, conflict_mode: 3, suffix_type: 0, pwd: archivePassword, select_mode: 0 }
        });
        if (response?.code !== 0 || !response?.data?.task_id) {
          state.submissionUnconfirmed = false; await persist();
          throw archiveError(response?.message || '网盘未接受解压任务；已保留压缩包，未入库。', 'QUARK_ARCHIVE_UNAVAILABLE');
        }
        state.unarchiveTaskId = response.data.task_id; state.submissionUnconfirmed = false; await persist();
      }
      progress('extracting', '正在保存，请稍候…');
      const deadline = Date.now() + timeoutMs;
      let finished = false;
      for (let retry = 0; Date.now() < deadline; retry++) {
        const response = await this.#requestJson(createDriveOperationUrl('task', { task_id: state.unarchiveTaskId, retry_index: retry }), { cookie: this.#requireCookie() });
        if (response?.code !== 0) throw archiveError(response?.message || '暂时无法读取云端解压进度，临时文件已保留。', 'ARCHIVE_TASK_UNAVAILABLE', 502);
        const status = Number(response?.data?.status);
        if (status === 2) { finished = true; break; }
        if ([3, 4, -1].includes(status)) {
          state.unarchiveTaskId = ''; await persist();
          throw archiveError(response?.data?.message || response?.message || '云端解压失败，未入库。');
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (!finished) throw archiveError('云端解压仍在进行，任务和临时目录已保留，可稍后继续检查。', 'ARCHIVE_TASK_PENDING', 409);
      progress('verifying', '正在检查保存的剧集…');
      episodes = await this.#walkDriveDirectory(output.fid, this.#requireCookie());
    }
    state.prepared = true; await persist();
    return { state: { ...state }, shareTitle: share.title,
      archive: { fid: archive.fid, name: archive.file_name, size: Number(archive.size) },
      episodes, files: await this.#listDriveFolder(output.fid, this.#requireCookie()) };
  }

  async finalizeArchiveImport(prepared, input, publication, user = SYSTEM_USER, { officialLatest = 0, checkpoint = async () => {}, progress = () => {} } = {}) {
    const principal = normalizeUser(user), state = prepared.state;
    if (state.owner !== principal.username || !state.prepared) throw archiveError('解压任务尚未准备完成', 'ARCHIVE_JOB_FORBIDDEN', 403);
    const cookie = this.#requireCookie();
    const root = await this.#getUserRoot(cookie, principal, false);
    const area = root && (await this.#listDriveFolder(root.fid, cookie)).find(item => item.fid === state.areaFid
      && item.file_name === RESERVED_LIBRARY_FOLDER_PREFIX + '自动解压' && (item.dir || item.file_type === 0));
    const stage = area && (await this.#listDriveFolder(area.fid, cookie)).find(item => item.fid === state.stageFid && /^job_[a-zA-Z0-9_-]{8,80}$/.test(item.file_name || ''));
    const output = stage && (await this.#listDriveFolder(stage.fid, cookie)).find(item => item.fid === state.outputFid && item.file_name === '解压内容');
    if (!area || !stage || !output) throw archiveError('无权使用该临时目录，未入库。', 'ARCHIVE_JOB_FORBIDDEN', 403);
    const episodes = await this.#walkDriveDirectory(output.fid, cookie, { keepAllFiles: true });
    let selected;
    if (state.publishFid && state.targetFid) {
      const committed = await this.#walkDriveDirectory(state.targetFid, cookie);
      const found = committed.find(item => item.fid === state.publishFid && item.episodeNumber === input.episode);
      if (found) selected = found;
    }
    if (!selected) selected = selectArchiveEpisode(episodes, input, publication, prepared.archive.name, { officialLatest });
    const folderName = QUARK_LIBRARY_FOLDERS[input.category], mediaTitle = sanitizeFolderName(input.title);
    if (!folderName || !mediaTitle) throw archiveError('影片信息不正确', 'INVALID_ARCHIVE_REQUEST', 400);
    const releaseTitle = acquireLibraryMutationLocks(this.libraryMutationLocks, [libraryTitleMutationKey(principal, input.category, mediaTitle)]);
    let releaseFolder;
    try {
      progress('publishing', '正在加入片库…');
      const existingTarget = await this.describeArchiveLibrary({ title: mediaTitle, category: input.category,
        quarkFid: input.quarkFid || state.targetFid || '' }, principal);
      let target = existingTarget.quarkFid ? { fid: existingTarget.quarkFid } : null;
      if (!target) {
        const category = await this.#ensureDriveFolder(root.fid, folderName, this.#requireCookie());
        target = await this.#ensureDriveFolder(category.fid, mediaTitle, this.#requireCookie());
      }
      if (state.targetFid && state.targetFid !== target.fid) throw archiveError('目标片库目录已变化，任务已停止。', 'ARCHIVE_TARGET_CHANGED', 409);
      state.targetFid = target.fid;
      releaseFolder = acquireLibraryMutationLocks(this.libraryMutationLocks, [libraryFidMutationKey(principal, target.fid)]);
      const existing = await this.#walkDriveDirectory(target.fid, this.#requireCookie());
      const duplicates = existing.filter(item => item.episodeNumber === input.episode);
      if (duplicates.length > 1) throw archiveError('片库已有多个相同集号，请先确认季度。', 'ARCHIVE_EPISODE_UNCONFIRMED', 409);
      let saved = duplicates[0], moved = false;
      if (!saved) {
        state.publishFid = selected.fid; await checkpoint({ ...state });
        const response = await this.#requestJson(createDriveOperationUrl('file/move'), {
          method: 'POST', cookie: this.#requireCookie(), userAgent: QUARK_DESKTOP_USER_AGENT,
          body: { action_type: 1, filelist: [selected.fid], exclude_fids: [], to_pdir_fid: target.fid }
        });
        if (response?.code !== 0) throw archiveError(response?.message || '视频移动结果未确认，临时文件已保留。', 'ARCHIVE_PUBLISH_UNCONFIRMED', 502);
        for (let retry = 0; retry < 5; retry++) {
          const actual = await this.#walkDriveDirectory(target.fid, this.#requireCookie());
          saved = actual.find(item => item.fid === selected.fid && item.episodeNumber === input.episode);
          if (saved) break;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (!saved) throw archiveError('视频已提交移动，结果暂未确认；不会重复复制。', 'ARCHIVE_PUBLISH_UNCONFIRMED', 502);
        moved = true;
        const canonicalName = libraryVideoName(saved, input.category);
        const siblings = await this.#listDriveFolder(target.fid, this.#requireCookie());
        if (saved.fileName !== canonicalName && !siblings.some(item => item.fid !== saved.fid && item.file_name === canonicalName)) {
          await this.#renameDriveItem(saved.fid, canonicalName, this.#requireCookie());
        }
      }
      state.publishFid = saved.fid; state.published = true;
      await checkpoint({ ...state });
      this.driveEpisodeCache.delete(target.fid); this.libraryUpdateCache.clear();
      return { item: { ...this.#libraryItem({ fid: target.fid, mediaTitle, category: input.category, folderName, pwdId: state.sourceShareId }),
        year: input.year || publication.year || '', quarkArchiveImported: true, quarkArchiveEpisode: input.episode },
        transferredCount: moved ? 1 : 0, state: { ...state } };
    } finally { releaseFolder?.(); releaseTitle(); }
  }

  async cleanupArchiveStage(state, user = SYSTEM_USER, { discardFailed = false } = {}) {
    const principal = normalizeUser(user);
    if ((!state.published && !discardFailed) || state.owner !== principal.username || !state.stageFid) return false;
    const root = await this.#getUserRoot(this.#requireCookie(), principal, false);
    const area = root && (await this.#listDriveFolder(root.fid, this.#requireCookie())).find(item => item.fid === state.areaFid
      && item.file_name === RESERVED_LIBRARY_FOLDER_PREFIX + '自动解压');
    const stage = area && (await this.#listDriveFolder(area.fid, this.#requireCookie())).find(item => item.fid === state.stageFid && /^job_[a-zA-Z0-9_-]{8,80}$/.test(item.file_name || ''));
    if (!stage) return true;
    await this.#trashDriveFids([stage.fid], this.#requireCookie());
    return true;
  }

  async getShareDetails({ shareUrl, passcode = '' }, { signal } = {}) {
    const cookie = this.#requireCookie();
    const share = await this.#resolveShareCredentials({ shareUrl, passcode, cookie, signal });
    const entries = await this.#readShareTree(share, cookie, signal);
    const sidecars = sidecarEvidenceTags(entries, isVideoFile, isTextSubtitleFile);
    const videoCounts = new Map();
    for (const item of entries.filter(isVideoFile)) {
      for (const fid of item.ancestorFids) videoCounts.set(fid, (videoCounts.get(fid) || 0) + 1);
    }
    return {
      title: share.title,
      videoCount: entries.filter(isVideoFile).length,
      archiveCount: entries.filter(item => archiveFormat(item.file_name) && item.file_type !== 0 && !item.dir).length,
      episodeCount: entries.filter(item => isVideoFile(item) && !ancillaryVideoPattern.test(item.file_name)
        && extractEpisodeNumber(item.file_name) > 0).length,
      entries: entries.map(item => {
        const video = isVideoFile(item);
        const episode = video ? serializeEpisode(item) : null;
        return {
          ...(sidecars.has(item.fid) ? { sidecarTag: sidecars.get(item.fid) } : {}),
          ...(video ? { duration: Number(item.duration) || 0, ...(episode.episodePart ? { episodePart: episode.episodePart } : {}) } : {}),
          ...(video || archiveFormat(item.file_name) ? { identityTag: shareFileTag(item) } : {}),
          fid: item.fid, parentFid: item.parentFid, ancestorFids: item.ancestorFids,
          name: item.file_name, isDirectory: item.file_type === 0 || Boolean(item.dir),
          isVideo: video, isArchive: Boolean(archiveFormat(item.file_name) && item.file_type !== 0 && !item.dir), archiveFormat: archiveFormat(item.file_name), isSubtitle: isSubtitleFile(item), size: Number(item.size) || 0, sizeFormatted: formatBytes(item.size),
          episodeNumber: episode?.episodeNumber || (archiveFormat(item.file_name) ? extractEpisodeNumber(item.file_name) || 0 : 0), episodeTitle: episode?.episodeTitle || '',
          videoCount: videoCounts.get(item.fid) || 0
        };
      })
    };
  }

  async #readShareTree(share, cookie, signal) {
    const entries = [];
    const queue = [{ fid: '0', ancestorFids: [], path: share.title || '' }];
    const visited = new Set();
    while (queue.length) {
      signal?.throwIfAborted();
      if (visited.size >= 300) {
        throw new QuarkApiError('分享目录过大，暂时无法完整预览，请使用全部保存', {
          code: 'QUARK_SHARE_TOO_LARGE', statusCode: 422
        });
      }
      const parent = queue.shift();
      if (visited.has(parent.fid)) continue;
      visited.add(parent.fid);
      const list = await this.#listShareFolder({ ...share, parentFid: parent.fid, cookie, signal });
      if (entries.length + list.length > 5000) {
        throw new QuarkApiError('分享文件过多，暂时无法完整预览，请使用全部保存', {
          code: 'QUARK_SHARE_TOO_LARGE', statusCode: 422
        });
      }
      for (const item of list) {
        const entry = { ...item, parentFid: parent.fid, ancestorFids: parent.ancestorFids, source_path: parent.path };
        entries.push(entry);
        if (item.file_type === 0 || item.dir) queue.push({
          fid: item.fid, ancestorFids: [...parent.ancestorFids, item.fid], path: [parent.path, item.file_name].filter(Boolean).join('/')
        });
      }
    }
    return entries;
  }

  #selectedLibraryEpisodes(tree, selected, category) {
    const episodes = normalizePlaybackEpisodes(entriesInSelection(tree, selected).map(item => ({ ...item, pdir_fid: item.parentFid })), { preferCompatibleColor: true });
    const numbered = episodes.filter(episode => episode.episodeNumber > 0);
    return category !== 'movie' && numbered.length ? numbered : episodes;
  }

  async #createSharePlaybackSession({ shareUrl, title, passcode = '' }, user) {
    const cookie = this.#requireCookie();
    const share = await this.#resolveShareCredentials({ shareUrl, passcode, cookie });
    const episodes = await this.#walkShareDirectory({ pwdId: share.pwdId, stoken: share.stoken, cookie });
    if (!episodes.length) {
      throw new QuarkApiError('这个分享目录中没有找到可播放的视频文件', {
        code: 'QUARK_VIDEO_NOT_FOUND',
        statusCode: 404
      });
    }

    const sessionId = createOpaqueId();
    const session = {
      id: sessionId,
      ownerUsername: user.username,
      kind: 'share',
      pwdId: share.pwdId,
      stoken: share.stoken,
      passcode: String(passcode || ''),
      title: share.title || title || '云端视频',
      episodes,
      sources: new Map(),
      assets: new Map(),
      assetIndex: new Map(),
      createdAt: Date.now(),
      touchedAt: Date.now()
    };
    this.sessions.set(sessionId, session);

    return {
      sessionId,
      title: session.title,
      episodes: episodes.map(({ shareFidToken, parentFid, previewUrl, ...episode }) => episode)
    };
  }

  async #createDrivePlaybackSession({ quarkFid, title }, user) {
    const cookie = this.#requireCookie();
    const cached = this.driveEpisodeCache.get(quarkFid);
    const episodes = cached && Date.now() - cached.checkedAt < DIRECTORY_EPISODE_CACHE_MS
      ? cached.episodes
      : await this.#walkDriveDirectory(quarkFid, cookie);
    if (!episodes.length) {
      throw new QuarkApiError('这个片名目录中没有找到可播放的视频文件', {
        code: 'QUARK_VIDEO_NOT_FOUND',
        statusCode: 404
      });
    }
    if (!cached || cached.episodes !== episodes) {
      this.driveEpisodeCache.set(quarkFid, { checkedAt: Date.now(), episodes });
    }

    const sessionId = createOpaqueId();
    const session = {
      id: sessionId,
      ownerUsername: user.username,
      kind: 'drive',
      driveFid: quarkFid,
      title: title || '云端视频',
      episodes,
      sources: new Map(),
      assets: new Map(),
      assetIndex: new Map(),
      createdAt: Date.now(),
      touchedAt: Date.now()
    };
    this.sessions.set(sessionId, session);
    return {
      sessionId,
      title: session.title,
      episodes: episodes.map(({ shareFidToken, parentFid, previewUrl, ...episode }) => episode)
    };
  }

  async prepareEpisode(sessionId, episodeFid, user = SYSTEM_USER, playbackCache = this.playbackCache, capabilities = {}) {
    const principal = normalizeUser(user);
    const session = this.#getSession(sessionId, principal);
    const episode = session.episodes.find(item => item.fid === episodeFid);
    if (!episode) {
      throw new QuarkApiError('未找到指定剧集', { code: 'EPISODE_NOT_FOUND', statusCode: 404 });
    }

    const cookie = this.#requireCookie();
    const cacheKey = session.kind === 'share' ? `${session.pwdId}:${episode.fid}` : '';
    const audioCompatibility = capabilities?.audioCompatibility === true;
    const deferSidecars = session.kind === 'drive' && capabilities?.deferLibrarySubtitles === true;
    let savedFid = session.kind === 'drive' ? episode.fid : (playbackCache?.get(cacheKey)?.savedFid || '');
    let playData = null;

    if (audioCompatibility) {
      const directSource = [...session.sources.values()].find(source => source.episodeFid === episode.fid && source.delivery === 'direct');
      if (!directSource?.savedFid) {
        throw new QuarkApiError('请先打开当前剧集，再切换音轨', { code: 'AUDIO_PLAYBACK_NOT_READY', statusCode: 409 });
      }
      savedFid = directSource.savedFid;
    }

    let subtitleNotice = '';
    const findSidecars = () => this.#episodeSidecars(session, episode, cookie, principal, playbackCache).catch(error => {
      subtitleNotice = '同目录字幕暂时读取失败，可重新连接影片后重试';
      console.warn('[subtitles] directory discovery failed', { code: error?.code || 'SUBTITLE_DISCOVERY_FAILED' });
      return [];
    });
    // Library subtitles are read-only. They can be found while Quark prepares
    // the video. Share subtitles may transfer files, so retain their order.
    const sidecarTask = !deferSidecars && session.kind === 'drive' && !audioCompatibility ? findSidecars() : undefined;

    if (savedFid) {
      try {
        playData = await this.#loadPlayData(savedFid, audioCompatibility, capabilities.signal);
      } catch (error) {
        if (audioCompatibility) throw error;
        if (error.code === 'QUARK_FILE_NOT_FOUND') {
          if (cacheKey) playbackCache?.remove(cacheKey);
          if (session.kind === 'drive') throw error;
          savedFid = '';
        } else {
          throw error;
        }
      }
    }

    let transferred = false;
    if (!savedFid && session.kind === 'share') {
      const folder = await this.#ensurePlaybackFolder(cookie, principal);
      const existingFile = await this.#findSavedEpisode(folder.fid, episode, cookie);
      if (existingFile) {
        savedFid = existingFile.fid;
      } else {
        savedFid = await this.#saveSharedEpisode(session, episode, folder.fid, cookie);
        transferred = true;
      }
      playbackCache?.set(cacheKey, {
        savedFid,
        fileName: episode.fileName,
        size: episode.size,
        folderFid: folder.fid
      });
      playData = await this.#loadPlayData(savedFid);
    }

    const normalized = await this.#normalizePlayData(playData, savedFid, cookie, capabilities?.nativeHls === true);
    const candidates = audioCompatibility
      ? [...new Map(normalized.sources.filter(hasCompatibleStereo).map(source => [source.resolution, source])).values()]
      : normalized.sources;
    if (audioCompatibility && !candidates.length) {
      throw new QuarkApiError('当前剧集暂未找到兼容的立体声音轨', { code: 'QUARK_STEREO_UNAVAILABLE', statusCode: 422 });
    }
    if (!candidates.length) {
      throw new QuarkApiError('播放服务没有返回当前文件可用的播放地址', {
        code: 'QUARK_PLAY_SOURCE_EMPTY',
        statusCode: 502
      });
    }

    for (const [sourceId, source] of [...session.sources.entries()]) {
      if (!audioCompatibility && source.episodeFid === episode.fid) session.sources.delete(sourceId);
    }

    const sources = candidates.map(source => {
      const previous = audioCompatibility && [...session.sources.values()].find(item => item.audioCompatibility
        && item.episodeFid === episode.fid && item.resolution === source.resolution);
      const sourceId = previous ? previous.id : createOpaqueId();
      const streamUrl = `/api/player/sessions/${encodeURIComponent(sessionId)}/streams/${encodeURIComponent(sourceId)}`;
      session.sources.set(sourceId, {
        ...source,
        id: sourceId,
        audioCompatibility,
        directOnly: source.delivery === 'direct',
        episodeFid: episode.fid,
        savedFid,
        resolvedAt: Date.now(),
        touchedAt: Date.now()
      });
      return {
        id: sourceId,
        label: source.label,
        resolution: source.resolution,
        width: source.width,
        height: source.height,
        fps: source.fps,
        codec: source.codec,
        bitrate: source.bitrate,
        ...(source.audioTracks?.length ? { audioTracks: source.audioTracks } : {}),
        ...(audioCompatibility ? { audioCompatibility: true } : {}),
        ...(source.colorCompatibilityRisk ? { colorCompatibilityRisk: true } : {}),
        mimeType: source.mimeType,
        isHls: source.isHls,
        delivery: source.delivery,
        url: streamUrl,
        ...(source.delivery === 'direct' && source.resolution !== 'original' ? { proxyUrl: `${streamUrl}?delivery=proxy` } : {})
      };
    });

    const sidecars = deferSidecars ? [] : await (sidecarTask ?? findSidecars());
    const subtitles = [...normalized.subtitles.map(item => ({ ...item, origin: 'source' })), ...sidecars]
      .map(subtitle => this.#registerSubtitle(session, episode.fid, subtitle));

    return {
      episode: (({ shareFidToken, parentFid, previewUrl, ...publicEpisode }) => publicEpisode)(episode),
      sources,
      audioTracks: normalized.audioTracks,
      subtitles,
      subtitleNotice,
      ...(deferSidecars && !audioCompatibility && episode.fileName && episode.parentFid ? { subtitlesDeferred: true } : {}),
      transferred,
      expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString()
    };
  }

  getStreamSource(sessionId, sourceId, user = SYSTEM_USER) {
    const session = this.#getSession(sessionId, normalizeUser(user));
    const source = session.sources.get(sourceId);
    if (!source) {
      throw new QuarkApiError('播放地址已过期，请重新加载当前剧集', {
        code: 'PLAY_SOURCE_EXPIRED',
        statusCode: 410
      });
    }
    source.touchedAt = Date.now();
    return { session, source };
  }

  #registerSubtitle(session, episodeFid, subtitle) {
    session.subtitleSources ||= new Map();
    session.subtitleIndex ||= new Map();
    const key = `${episodeFid}:${subtitle.origin}:${subtitle.fid || subtitle.url}`;
    let id = session.subtitleIndex.get(key);
    if (!id) { id = createOpaqueId(); session.subtitleIndex.set(key, id); }
    session.subtitleSources.set(id, subtitle);
    return { id, label: subtitle.label, language: subtitle.language || '', origin: subtitle.origin,
      url: `/api/player/sessions/${encodeURIComponent(session.id)}/subtitles/${encodeURIComponent(id)}` };
  }

  async getLibraryEpisodeSubtitles(sessionId, episodeFid, user, signal) {
    const principal = normalizeUser(user);
    const session = this.#getSession(sessionId, principal);
    const episode = session.kind === 'drive' ? session.episodes.find(item => item.fid === episodeFid) : undefined;
    if (!episode) throw new QuarkApiError('未找到指定剧集', { code: 'EPISODE_NOT_FOUND', statusCode: 404 });
    const sidecars = await this.#episodeSidecars(session, episode, this.#requireCookie(), principal, undefined, signal);
    signal?.throwIfAborted();
    return sidecars.map(subtitle => this.#registerSubtitle(session, episode.fid, subtitle));
  }

  async #episodeSidecars(session, episode, cookie, user, playbackCache, signal) {
    if (!episode.fileName || !episode.parentFid) return [];
    session.subtitleFolders ||= new Map();
    const listFolder = async parentFid => {
      signal?.throwIfAborted();
      const cached = session.subtitleFolders.get(parentFid);
      if (cached && Date.now() - cached.checkedAt < 60_000) return cached.items;
      const items = session.kind === 'share'
        ? await this.#listShareFolder({ pwdId: session.pwdId, stoken: session.stoken, parentFid, cookie })
        : await this.#listDriveFolder(parentFid, cookie, signal);
      session.subtitleFolders.set(parentFid, { checkedAt: Date.now(), items });
      return items;
    };
    const siblings = await listFolder(episode.parentFid);
    let candidates = siblings.filter(isTextSubtitleFile);
    for (const folder of siblings.filter(item => (item.file_type === 0 || item.dir)
      && /^(?:subs?|subtitles?|.*字幕.*)$/i.test(item.file_name || '')).slice(0, 6)) {
      const items = await listFolder(folder.fid);
      candidates.push(...items.filter(isTextSubtitleFile));
      const nested = items.filter(item => item.file_type === 0 || item.dir).slice(0, 4);
      const children = await Promise.all(nested.map(item => listFolder(item.fid)));
      candidates.push(...children.flat().filter(isTextSubtitleFile));
    }
    const onlyVideo = siblings.filter(isVideoFile).length === 1;
    candidates = candidates.filter(item => subtitleMatchesVideo(episode.fileName, item.file_name, onlyVideo)).slice(0, 32);
    const subtitles = [];
    for (const item of candidates) {
      let fid = item.fid;
      if (session.kind === 'share') {
        const key = `subtitle:${session.pwdId}:${item.fid}`;
        fid = playbackCache?.get(key)?.savedFid;
        if (!fid) {
          const folder = await this.#ensurePlaybackFolder(cookie, user);
          const saved = await this.#saveSharedItems({ pwdId: session.pwdId, stoken: session.stoken, items: [item],
            targetFolderFid: folder.fid, cookie: this.#requireCookie(), passcode: session.passcode });
          fid = saved[0];
          playbackCache?.set(key, { savedFid: fid, fileName: item.file_name, folderFid: folder.fid });
        }
      }
      subtitles.push({ fid, label: item.file_name, fileName: item.file_name, origin: 'sidecar', language: subtitleLanguage(item.file_name) });
    }
    return subtitles;
  }

  validateHistorySession(sessionId, mediaFid, user = SYSTEM_USER) {
    const session = this.#getSession(sessionId, normalizeUser(user));
    if ((session.kind === 'drive' && session.driveFid !== mediaFid)
      || (session.kind === 'share' && mediaFid)) {
      throw new QuarkApiError('播放记录与当前影片会话不一致', { code: 'HISTORY_MEDIA_MISMATCH', statusCode: 403 });
    }
  }

  async getSubtitleContent(sessionId, subtitleId, user = SYSTEM_USER, { signal } = {}) {
    const session = this.#getSession(sessionId, normalizeUser(user));
    const subtitle = session.subtitleSources?.get(subtitleId);
    if (!subtitle) throw new QuarkApiError('字幕不存在或会话已过期', { code: 'SUBTITLE_NOT_FOUND', statusCode: 404 });
    let url = subtitle.url;
    let profile = subtitle.requestProfile || 'web';
    let cookie = subtitle.requestCookie || '';
    if (subtitle.fid) {
      if (this.tvPlaybackClient && this.credentialStore.getTvAuth?.()?.refreshToken) {
        const data = await this.tvPlaybackClient.getDownload(subtitle.fid);
        url = data.download_url; profile = 'tv';
      } else {
        const result = await this.#requestJson(`${API_HOST}/file/download?pr=ucpro&fr=pc`, {
          method: 'POST', cookie: this.#requireCookie(), body: { fids: [subtitle.fid] },
          userAgent: QUARK_DESKTOP_USER_AGENT
        });
        const data = Array.isArray(result?.data) ? result.data[0] : result?.data?.list?.[0] || result?.data;
        url = data?.download_url || data?.url;
        cookie = this.#requireCookie();
      }
    }
    if (!url) throw new QuarkApiError('暂时无法获取字幕文件', { code: 'SUBTITLE_DOWNLOAD_UNAVAILABLE', statusCode: 502 });
    const timeout = AbortSignal.timeout(15_000);
    const upstream = await this.fetchMedia(url, undefined, profile, cookie, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!upstream.ok || !upstream.body) throw new QuarkApiError('字幕文件读取失败', { code: 'SUBTITLE_DOWNLOAD_FAILED', statusCode: 502 });
    const reader = upstream.body.getReader(); const chunks = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > 2 * 1024 * 1024) throw new QuarkApiError('字幕文件超过2MB，暂时无法加载', { code: 'SUBTITLE_TOO_LARGE', statusCode: 413 });
        chunks.push(Buffer.from(value));
      }
    } finally { await reader.cancel().catch(() => {}); }
    return subtitleToVtt(decodeSubtitle(Buffer.concat(chunks, size)), subtitle.fileName || subtitle.label || '');
  }

  async refreshStreamSource(sessionId, sourceId, user = SYSTEM_USER, { requireDirect = false, signal } = {}) {
    const { source } = this.getStreamSource(sessionId, sourceId, user);
    const unavailable = () => new QuarkApiError('当前画质的直连暂不可用', {
      code: 'DIRECT_SOURCE_UNAVAILABLE', statusCode: 409
    });
    if (requireDirect && (source.delivery !== 'direct' || !this.directPlaybackEnabled || !this.tvPlaybackClient)) throw unavailable();
    signal?.throwIfAborted();
    if (requireDirect && source.resolution === 'original') {
      const download = await this.tvPlaybackClient.getDownload?.(source.savedFid);
      signal?.throwIfAborted();
      if (!download?.download_url) throw unavailable();
      const upstreamUrl = this.#assertRemoteUrl(download.download_url);
      if (upstreamUrl === source.upstreamUrl) throw unavailable();
      Object.assign(source, { upstreamUrl, resolvedAt: Date.now(), touchedAt: Date.now() });
      return source;
    }
    const cookie = this.#requireCookie();
    const playData = requireDirect
      ? { ...await this.tvPlaybackClient.getStreaming(source.savedFid), __playbackProfile: 'tv' }
      : await this.#loadPlayData(source.savedFid, source.audioCompatibility === true);
    signal?.throwIfAborted();
    const normalized = await this.#normalizePlayData(playData, source.savedFid, cookie, source.nativeHls === true);
    const candidates = source.audioCompatibility ? normalized.sources.filter(hasCompatibleStereo) : normalized.sources;
    const replacement = candidates.find(item => item.resolution === source.resolution
      && (!requireDirect || (item.delivery === 'direct' && item.isHls === source.isHls && item.mimeType === source.mimeType)))
      || (!source.directOnly && !requireDirect && (candidates.find(item => item.label === source.label)
        || (source.audioCompatibility ? undefined : candidates[0])));
    if (requireDirect && (!replacement || replacement.upstreamUrl === source.upstreamUrl)) throw unavailable();
    if (!replacement) return source;
    if (requireDirect) this.#assertRemoteUrl(replacement.upstreamUrl);
    signal?.throwIfAborted();
    Object.assign(source, replacement, { id: sourceId, resolvedAt: Date.now(), touchedAt: Date.now() });
    return source;
  }

  async inspectAudio(source) {
    if (source.isHls || source.mimeType !== 'video/mp4') return null;
    const key = JSON.stringify([source.savedFid, source.resolution, source.requestProfile, source.upstreamUrl]);
    let cached = this.stereoProbes.get(key);
    if (!cached || cached.expires <= Date.now()) {
      const url = source.upstreamUrl, profile = source.requestProfile, cookie = source.requestCookie;
      const deadline = AbortSignal.timeout(source.audioCompatibility ? 2700 : 1800);
      const pending = inspectMp4Audio((range, signal) => this.fetchMedia(url, range, profile, cookie, { signal }), deadline);
      cached = { pending, expires: Date.now() + 60_000 };
      this.stereoProbes.set(key, cached);
      if (this.stereoProbes.size > 256) this.stereoProbes.delete(this.stereoProbes.keys().next().value);
      if (await pending) cached.expires = Date.now() + SESSION_TTL_MS;
      else if (deadline.aborted && this.stereoProbes.get(key) === cached) this.stereoProbes.delete(key);
    }
    return cached.pending;
  }

  async getDirectStreamUrl(sessionId, sourceId, user = SYSTEM_USER) {
    let { source } = this.getStreamSource(sessionId, sourceId, user);
    const unavailable = () => new QuarkApiError('直连暂不可用，请重新连接或选择兼容画质', {
      code: 'DIRECT_SOURCE_UNAVAILABLE', statusCode: 409
    });
    if (source.delivery !== 'direct') {
      if (source.directOnly) throw unavailable();
      return null;
    }
    if (Date.now() - source.resolvedAt >= 10 * 60 * 1000) {
      source = await this.refreshStreamSource(sessionId, sourceId, user);
    }
    // 客户端仍显示直连时，不能因刷新回退而悄悄开始服务器中转。
    if (source.delivery !== 'direct') throw unavailable();
    return this.#assertRemoteUrl(source.upstreamUrl);
  }

  registerAsset(session, upstreamUrl, requestProfile = 'web', requestCookie = '') {
    const existingId = session.assetIndex.get(upstreamUrl);
    if (existingId && session.assets.has(existingId)) {
      Object.assign(session.assets.get(existingId), { requestProfile, requestCookie, touchedAt: Date.now() });
      return existingId;
    }
    const assetId = createOpaqueId();
    session.assets.set(assetId, { upstreamUrl, requestProfile, requestCookie, touchedAt: Date.now() });
    session.assetIndex.set(upstreamUrl, assetId);
    return assetId;
  }

  getAsset(sessionId, assetId, user = SYSTEM_USER) {
    const session = this.#getSession(sessionId, normalizeUser(user));
    const asset = session.assets.get(assetId);
    if (!asset) {
      throw new QuarkApiError('播放分片地址已过期，请重新加载', {
        code: 'PLAY_ASSET_EXPIRED',
        statusCode: 410
      });
    }
    asset.touchedAt = Date.now();
    return { session, asset };
  }

  async fetchMedia(upstreamUrl, rangeHeader, requestProfile = 'web', requestCookie = '', options = {}) {
    let currentUrl = this.#assertRemoteUrl(upstreamUrl);
    for (let redirect = 0; redirect < 4; redirect += 1) {
      const parsed = new URL(currentUrl);
      const headers = {
        'Accept': '*/*',
        'User-Agent': requestProfile === 'tv'
          ? 'Mozilla/5.0 (Linux; U; Android 13; zh-cn; M2004J7AC Build/UKQ1.231108.001) AppleWebKit/533.1 (KHTML, like Gecko) Mobile Safari/533.1'
          : QUARK_DESKTOP_USER_AGENT,
        ...(requestProfile === 'web' ? { Referer: 'https://pan.quark.cn/' } : {})
      };
      if (rangeHeader) headers.Range = rangeHeader;
      if (requestProfile === 'web' && /(^|\.)quark\.cn$/i.test(parsed.hostname)) {
        headers.Cookie = requestCookie || this.#requireCookie();
      }

      let response;
      let lastError;
      for (let attempt = 0; attempt < MEDIA_REQUEST_ATTEMPTS && !response; attempt += 1) {
        try {
          response = await fetchWithResponseHeaderTimeout(fetch, currentUrl, {
            method: options.method === 'HEAD' ? 'HEAD' : 'GET',
            headers,
            redirect: 'manual',
            signal: options.signal
          }, MEDIA_RESPONSE_HEADER_TIMEOUT_MS);
        } catch (error) {
          if (options.signal?.aborted) {
            throw new QuarkApiError('播放请求已取消', {
              code: 'STREAM_REQUEST_ABORTED',
              statusCode: 499
            });
          }
          lastError = error;
          // 同一个地址等待响应头超时后立即返回，让播放器按自身策略重试；
          // 连续等待两次只会把一次失败从 8 秒放大为 16 秒以上。
          if (error?.name === 'TimeoutError') break;
          if (attempt + 1 < MEDIA_REQUEST_ATTEMPTS) {
            await new Promise(resolve => setTimeout(resolve, 180 * (attempt + 1)));
          }
        }
      }
      if (!response) {
        if (lastError?.name === 'TimeoutError') {
          throw new QuarkApiError(`媒体节点响应超时（${parsed.hostname}）`, {
            code: 'STREAM_HEADER_TIMEOUT',
            statusCode: 504
          });
        }
        throw new QuarkApiError(`连接媒体节点失败（${parsed.hostname}）：${lastError?.cause?.code || lastError?.message || 'network error'}`, {
          code: 'STREAM_NETWORK_ERROR',
          statusCode: 502
        });
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) return response;
        currentUrl = this.#assertRemoteUrl(new URL(location, currentUrl).toString());
        continue;
      }
      return response;
    }
    throw new QuarkApiError('播放地址重定向次数过多', { code: 'STREAM_REDIRECT_ERROR', statusCode: 502 });
  }

  #getSession(sessionId, user) {
    const session = this.sessions.get(sessionId);
    if (!session || Date.now() - session.touchedAt > SESSION_TTL_MS) {
      if (session) this.sessions.delete(sessionId);
      throw new QuarkApiError('播放会话已过期，请重新打开影片', {
        code: 'PLAY_SESSION_EXPIRED',
        statusCode: 410
      });
    }
    if (session.ownerUsername !== user.username) {
      throw new QuarkApiError('无权访问其他用户的播放会话', {
        code: 'PLAY_SESSION_FORBIDDEN',
        statusCode: 403
      });
    }
    session.touchedAt = Date.now();
    return session;
  }

  #requireCookie() {
    const cookie = this.credentialStore.getCookie();
    if (!cookie) throw createAuthError();
    return cookie;
  }

  async #resolveShareCredentials({ shareUrl, passcode = '', cookie, signal }) {
    const { pwdId } = parseShareUrl(shareUrl);
    const tokenData = await this.#requestJson(`${SHARE_HOST}/share/sharepage/token?pr=ucpro&fr=pc`, {
      method: 'POST',
      cookie,
      userAgent: QUARK_DESKTOP_USER_AGENT,
      signal,
      body: { pwd_id: pwdId, passcode: String(passcode || '') }
    });
    if (tokenData?.code !== 0 || !tokenData?.data?.stoken) {
      const message = tokenData?.message || tokenData?.message_desc || '';
      throw new QuarkApiError(message || '暂时无法访问网盘分享，请稍后重试或核对提取码', {
        // Unknown provider failures (including throttling) must not trigger a
        // source change. Only explicit unavailability enters that policy.
        code: isShareUnavailableMessage(message) ? 'QUARK_SHARE_UNAVAILABLE' : 'QUARK_SHARE_ACCESS_FAILED',
        statusCode: 422
      });
    }
    return {
      pwdId,
      stoken: tokenData.data.stoken,
      title: tokenData.data.title || ''
    };
  }

  async #listShareFolder({ pwdId, stoken, parentFid, cookie, signal }) {
    const all = [], seen = new Set();
    const incomplete = () => new QuarkApiError('分享目录尚未完整读取，请重试，暂时无法确认剧集范围', {
      code: 'QUARK_SHARE_LIST_INCOMPLETE', statusCode: 502
    });
    for (let page = 1; page <= 100; page += 1) {
      signal?.throwIfAborted();
      const url = new URL(`${SHARE_HOST}/share/sharepage/detail`);
      url.searchParams.set('pr', 'ucpro');
      url.searchParams.set('fr', 'pc');
      url.searchParams.set('pwd_id', pwdId);
      url.searchParams.set('stoken', stoken);
      url.searchParams.set('pdir_fid', parentFid);
      // Quark ignores page/size and returns only the default first ten items.
      url.searchParams.set('_page', String(page));
      url.searchParams.set('_size', '100');
      const result = await this.#requestJson(url, { cookie, userAgent: QUARK_DESKTOP_USER_AGENT, signal });
      if (result?.code !== 0) {
        const message = result?.message || result?.message_desc || '';
        throw new QuarkApiError(message || '读取网盘分享目录失败', {
          code: isShareUnavailableMessage(message) ? 'QUARK_SHARE_UNAVAILABLE' : 'QUARK_SHARE_LIST_FAILED',
          statusCode: 502
        });
      }
      const list = arrayFrom(result?.data?.list);
      const metadata = result?.metadata || result?.data?.metadata || {};
      const total = metadata._total == null ? NaN : Number(metadata._total);
      const hasTotal = Number.isSafeInteger(total) && total >= 0;
      for (const item of list) {
        if (!item.fid || seen.has(item.fid)) throw incomplete();
        seen.add(item.fid); all.push(item);
      }
      const reportedSize = Number(metadata._size);
      const actualPageSize = Number.isSafeInteger(reportedSize) && reportedSize > 0 ? reportedSize : 100;
      // _total includes files Quark filters out of the public response. Advance
      // through every raw page, counting only the actual accessible files.
      if (hasTotal ? page * actualPageSize >= total : list.length < actualPageSize) return all;
    }
    throw incomplete();
  }

  async #walkDriveDirectory(rootFid, cookie, { keepAllFiles = false } = {}) {
    const queue = [{ fid: rootFid, path: '' }];
    const visited = new Set();
    const files = [];
    while (queue.length && visited.size < 300 && files.length < 5000) {
      const batch = [];
      while (queue.length && batch.length < DIRECTORY_SCAN_CONCURRENCY && visited.size < 300) {
        const parent = queue.shift();
        if (visited.has(parent.fid)) continue;
        visited.add(parent.fid);
        batch.push(parent);
      }
      const lists = await Promise.all(batch.map(parent => this.#listDriveFolder(parent.fid, cookie)));
      for (const [index, list] of lists.entries()) {
        for (const item of list) {
          if (item.file_type === 0 || item.dir) queue.push({ fid: item.fid, path: `${batch[index].path}/${item.file_name}` });
          else if (isVideoFile(item)) files.push({ ...item, source_path: batch[index].path, pdir_fid: batch[index].fid });
        }
      }
    }
    if (queue.length || files.length >= 5000) throw new QuarkApiError('影片目录过大，无法安全确认完整剧集', { code: 'LIBRARY_SCAN_LIMIT', statusCode: 422 });
    return keepAllFiles ? files.map(serializeEpisode) : normalizePlaybackEpisodes(files);
  }

  #libraryUpdateCacheKey(card, user) {
    return `${user.username}:${card.quarkFid}:${String(card.quarkShareUrl || '')}:${JSON.stringify(card.quarkSelectionFids || null)}`;
  }

  async #inspectLibraryUpdate(card, user, cookie, force, onLocal) {
    const cacheKey = this.#libraryUpdateCacheKey(card, user);
    const cached = this.libraryUpdateCache.get(cacheKey);
    if (!force && cached && Date.now() - cached.checkedAt < LIBRARY_UPDATE_CACHE_MS) return cached.status;

    await this.#assertLibraryAccess(card.quarkFid, user);
    const cachedLocal = this.driveEpisodeCache.get(card.quarkFid);
    const localEpisodes = !force && cachedLocal && Date.now() - cachedLocal.checkedAt < DIRECTORY_EPISODE_CACHE_MS
      ? cachedLocal.episodes
      : await this.#walkDriveDirectory(card.quarkFid, cookie);
    if (!cachedLocal || cachedLocal.episodes !== localEpisodes) {
      this.driveEpisodeCache.set(card.quarkFid, { checkedAt: Date.now(), episodes: localEpisodes });
    }

    // Keep the owned file list usable when the separate share lookup fails.
    const numbers = localEpisodes.map(item => item.episodeNumber);
    const owned = { localEpisodeCount: localEpisodes.length,
      ...(numbers.every(n => Number.isInteger(n) && n > 0) && new Set(localEpisodes.map(item => item.seasonNumber || 1)).size <= 1
        ? { localEpisodeNumbers: [...new Set(numbers)].sort((a, b) => a - b) } : {}) };
    onLocal?.(owned);
    if (card.quarkArchiveImported) {
      const latest = [...localEpisodes].sort((a,b)=>b.episodeNumber-a.episodeNumber)[0];
      return { quarkFid:card.quarkFid,title:card.title,...owned,sourceEpisodeCount:localEpisodes.length,
        latestEpisodeNumber:latest?.episodeNumber||0,latestEpisodeTitle:latest?.episodeTitle||'',newEpisodeCount:0,
        updateCheckedAt:new Date().toISOString(),updateCheckAvailable:false,code:'ARCHIVE_UPDATE_REQUIRES_EXTRACTION',
        missingEpisodes:[],message:'压缩包来源需重新解压核对；当前显示片库实际集数。' };
    }
    const shareUrl = String(card.quarkShareUrl || '');
    if (!/pan\.quark\.cn\/s\/[a-zA-Z0-9]+/i.test(shareUrl)) {
      const latest = localEpisodes[0];
      const status = {
        quarkFid: card.quarkFid,
        title: card.title,
        ...owned,
        sourceEpisodeCount: localEpisodes.length,
        latestEpisodeNumber: latest?.episodeNumber || 0,
        latestEpisodeTitle: latest?.episodeTitle || '',
        newEpisodeCount: 0,
        updateCheckedAt: new Date().toISOString(),
        updateCheckAvailable: false,
        code: 'LIBRARY_SOURCE_MISSING',
        missingEpisodes: [],
        message: '当前卡片没有可持续检查的原片源'
      };
      this.libraryUpdateCache.set(cacheKey, { checkedAt: Date.now(), status });
      return status;
    }

    const share = await this.#resolveShareCredentials({
      shareUrl,
      passcode: card.quarkPasscode || '',
      cookie
    });
    const selectionTree = card.quarkSelectionFids === undefined ? null : await this.#readShareTree(share, cookie);
    const sourceEpisodes = selectionTree
      ? this.#selectedLibraryEpisodes(selectionTree,
        resolveShareSelection(selectionTree, card.quarkSelectionFids, { allowMissing: true }), card.category)
      : await this.#walkShareDirectory({ pwdId: share.pwdId, stoken: share.stoken, title: share.title, category: card.category, cookie });
    if (!sourceEpisodes.length) throw new QuarkApiError('原片源中暂未找到正片视频', { code: 'QUARK_SHARE_EMPTY', statusCode: 422 });
    const missingEpisodes = missingLibraryEpisodes(localEpisodes, sourceEpisodes, card);
    const latest = sourceEpisodes[0] || localEpisodes[0];
    const status = {
      quarkFid: card.quarkFid,
      title: card.title,
      ...owned,
      sourceEpisodeCount: sourceEpisodes.length,
      latestEpisodeNumber: latest?.episodeNumber || 0,
      latestEpisodeTitle: latest?.episodeTitle || '',
      newEpisodeCount: missingEpisodes.length,
      updateCheckedAt: new Date().toISOString(),
      updateCheckAvailable: true,
      missingEpisodes,
      pwdId: share.pwdId,
      stoken: share.stoken,
      passcode: card.quarkPasscode || ''
    };
    this.libraryUpdateCache.set(cacheKey, { checkedAt: Date.now(), status });
    return status;
  }

  async #walkShareDirectory({ pwdId, stoken, cookie, title = '', category, rawEpisodes = false }) {
    const queue = [{ fid: '0', path: title }];
    const visited = new Set();
    const files = [];

    while (queue.length && visited.size < 300 && files.length < 5000) {
      const { fid: parentFid, path: sourcePath } = queue.shift();
      if (visited.has(parentFid)) continue;
      visited.add(parentFid);

      for (let page = 1; page <= 100; page += 1) {
        const url = new URL(`${SHARE_HOST}/share/sharepage/detail`);
        url.searchParams.set('pwd_id', pwdId);
        url.searchParams.set('stoken', stoken);
        url.searchParams.set('pdir_fid', parentFid);
        url.searchParams.set('page', String(page));
        url.searchParams.set('size', '100');
        const result = await this.#requestJson(url, { cookie, userAgent: QUARK_DESKTOP_USER_AGENT });
        if (result?.code !== 0) {
          const message = result?.message || result?.message_desc || '';
          throw new QuarkApiError(message || '读取网盘分享目录失败', {
            code: isShareUnavailableMessage(message) ? 'QUARK_SHARE_UNAVAILABLE' : 'QUARK_SHARE_LIST_FAILED',
            statusCode: 502
          });
        }
        const list = arrayFrom(result?.data?.list);
        for (const item of list) {
          if (item.file_type === 0 || item.dir) queue.push({ fid: item.fid, path: [sourcePath, item.file_name].filter(Boolean).join('/') });
          else if (isVideoFile(item)) files.push({ ...item, source_path: sourcePath, pdir_fid: parentFid });
        }
        if (list.length < 100) break;
      }
    }
    if (queue.length || files.length >= 5000) throw new QuarkApiError('分享目录过大，请选择单部影片的分享', { code: 'LIBRARY_SCAN_LIMIT', statusCode: 422 });
    if (rawEpisodes) return files.filter(item => !ancillaryVideoPattern.test(item.file_name || '')
      && !isAncillaryVideoPath(`${item.source_path}/${item.file_name}`)).map(serializeEpisode);
    const episodes = normalizePlaybackEpisodes(files, { preferCompatibleColor: true });
    const numbered = episodes.filter(episode => episode.episodeNumber > 0);
    return category && category !== 'movie' && numbered.length ? numbered : episodes;
  }

  async #ensurePlaybackFolder(cookie, user) {
    const userRoot = await this.#getUserRoot(cookie, user, true);
    return this.#ensureDriveFolder(userRoot.fid, '_临时播放', cookie);
  }

  async #assertLibraryAccess(quarkFid, user) {
    const key = libraryAccessKey(user);
    let access = this.libraryAccessCache.get(key);
    if (!access || Date.now() - access.checkedAt > 60 * 1000 || !access.fids.has(quarkFid)) {
      await this.listLibrary(user);
      access = this.libraryAccessCache.get(key);
    }
    if (!access?.fids?.has(quarkFid)) {
      throw new QuarkApiError('无权访问其他用户的影片目录', {
        code: 'MEDIA_FOLDER_FORBIDDEN',
        statusCode: 403
      });
    }
  }

  async #getUserRoot(cookie, user, createIfMissing) {
    const libraryRoot = await this.#getLibraryRoot(cookie, createIfMissing);
    if (!libraryRoot) return null;
    const cacheKey = `${libraryRoot.fid}:${user.folder}`;
    const cached = this.userRootCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAt < 10 * 60 * 1000) return cached.folder;
    const children = await this.#listDriveFolder(libraryRoot.fid, cookie);
    let folder = children.find(item => (item.file_type === 0 || item.dir) && item.file_name === user.folder);
    if (!folder && createIfMissing) folder = await this.#ensureDriveFolder(libraryRoot.fid, user.folder, cookie);
    if (folder) this.userRootCache.set(cacheKey, { checkedAt: Date.now(), folder });
    return folder || null;
  }

  async #findOwnedRoot(cookie, folderName) {
    const cached = this.namedRootCache.get(folderName);
    if (cached && Date.now() - cached.checkedAt < 10 * 60 * 1000) return cached.folder;
    const rootItems = await this.#listDriveFolder('0', cookie);
    const folder = rootItems.find(item => (item.file_type === 0 || item.dir) && item.file_name === folderName) || null;
    this.namedRootCache.set(folderName, { checkedAt: Date.now(), folder });
    return folder;
  }

  async #getLibraryRoot(cookie, createIfMissing) {
    if (this.libraryRootCache && Date.now() - this.libraryRootCache.checkedAt < 10 * 60 * 1000) {
      return this.libraryRootCache.folder;
    }
    const config = this.libraryConfigStore?.get?.() || { rootFolderName: '烟雨视频', rootShareUrl: '' };

    if (config.rootShareUrl) {
      try {
        const share = await this.#resolveShareCredentials({ shareUrl: config.rootShareUrl, cookie });
        const sharedItems = await this.#listShareFolder({
          pwdId: share.pwdId,
          stoken: share.stoken,
          parentFid: '0',
          cookie
        });
        const sharedRoot = sharedItems.find(item => (item.file_type === 0 || item.dir)
          && item.file_name === config.rootFolderName)
          || (!config.preferOwnedRoot && sharedItems.length === 1 && (sharedItems[0].file_type === 0 || sharedItems[0].dir)
            ? sharedItems[0]
            : null);
        if (sharedRoot) {
          await this.#listDriveFolder(sharedRoot.fid, cookie);
          this.libraryRootCache = { checkedAt: Date.now(), folder: sharedRoot };
          return sharedRoot;
        }
      } catch {
        // Fall through to locating the owned folder by name.
      }
    }

    const rootItems = await this.#listDriveFolder('0', cookie);
    let folder = rootItems.find(item => (item.file_type === 0 || item.dir) && item.file_name === config.rootFolderName);
    if (!folder && createIfMissing) folder = await this.#ensureDriveFolder('0', config.rootFolderName, cookie);
    if (folder) this.libraryRootCache = { checkedAt: Date.now(), folder };
    return folder || null;
  }

  #libraryItem({ fid, mediaTitle, category, folderName, pwdId }) {
    return {
      id: `quark:${fid}`,
      quarkFid: fid,
      title: mediaTitle,
      category,
      tag: '云端片库',
      status: '已入库',
      desc: `已转存至云端网盘 · ${folderName}`,
      poster: '',
      quarkShareUrl: `https://pan.quark.cn/s/${pwdId}`,
      quarkQuality: ''
    };
  }

  async #transferSharedItems({ share, items, targetFolderFid, category, cookie, passcode }) {
    const savedFids = [];
    for (let offset = 0; offset < items.length;) {
      const source = [];
      const names = new Set();
      // Different seasons often both contain E01.mkv. Transfer and rename each
      // such group separately, before Quark can auto-suffix duplicate names.
      while (offset < items.length && source.length < 50 && !names.has(items[offset].fileName)) {
        source.push(items[offset]);
        names.add(items[offset].fileName);
        offset += 1;
      }
      const before = await this.#listDriveFolder(targetFolderFid, this.#requireCookie());
      const beforeFids = new Set(before.map(item => item.fid));
      const batch = await this.#saveSharedItems({
        pwdId: share.pwdId,
        stoken: share.stoken,
        parentFid: '0',
        items: source,
        targetFolderFid,
        cookie,
        passcode
      });
      // Quark does not guarantee result ordering. Correlate only newly saved
      // FIDs by original filename + size, never rename an existing file.
      let listing = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        listing = await this.#listDriveFolder(targetFolderFid, this.#requireCookie());
        if (batch.every(fid => listing.some(item => item.fid === fid))) break;
        await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
      }
      const created = listing.filter(item => batch.includes(item.fid) && !beforeFids.has(item.fid));
      for (const episode of source) {
        const matches = created.filter(item => item.file_name === episode.fileName && Number(item.size || 0) === episode.size);
        if (matches.length !== 1) throw new QuarkApiError('视频已提交转存，暂未确认完整结果；稍后检查以免重复保存', { code: 'LIBRARY_TRANSFER_UNCONFIRMED', statusCode: 502 });
        const saved = matches[0];
        const name = libraryVideoName(episode, category);
        if (saved.file_name === name) continue;
        if (listing.some(item => item.fid !== saved.fid && item.file_name === name)) {
          throw new QuarkApiError('同集文件名称冲突，已保留原文件名', { code: 'LIBRARY_FILENAME_CONFLICT', statusCode: 409 });
        }
        await this.#renameDriveItem(saved.fid, name, this.#requireCookie());
        saved.file_name = name;
      }
      savedFids.push(...batch);
      for (const episode of source) await this.#transferEpisodeSubtitles({ share, episode, targetFolderFid, category, cookie, passcode });
    }
    await this.#transferExtraSubtitles(share, targetFolderFid, passcode);
    return savedFids;
  }

  async #transferEpisodeSubtitles({ share, episode, targetFolderFid, category, cookie, passcode }) {
    if (!episode.parentFid || !episode.fileName) return;
    share.subtitleFolders ||= new Map();
    const listFolder = async fid => {
      if (!share.subtitleFolders.has(fid)) {
        share.subtitleFolders.set(fid, await this.#listShareFolder({ pwdId: share.pwdId, stoken: share.stoken, parentFid: fid, cookie }));
      }
      return share.subtitleFolders.get(fid);
    };
    const siblings = await listFolder(episode.parentFid);
    let files = siblings.filter(isSubtitleFile);
    for (const folder of siblings.filter(item => (item.file_type === 0 || item.dir)
      && /^(?:subs?|subtitles?|.*字幕.*)$/i.test(item.file_name || '')).slice(0, 6)) {
      const children = await listFolder(folder.fid);
      files.push(...children.filter(isSubtitleFile));
      for (const nested of children.filter(item => item.file_type === 0 || item.dir).slice(0, 4)) files.push(...(await listFolder(nested.fid)).filter(isSubtitleFile));
    }
    const onlyVideo = siblings.filter(isVideoFile).length === 1;
    const candidates = files.filter(item => subtitleMatchesVideo(episode.fileName, item.file_name, onlyVideo));
    const targetStem = libraryVideoName(episode, category).replace(/\.[^.]+$/, '');
    const originalStem = episode.fileName.replace(/\.[^.]+$/, '');
    for (const item of candidates) {
      const extension = item.file_name.match(/\.[^.]+$/)?.[0] || '';
      const subtitleStem = item.file_name.slice(0, -extension.length);
      const suffix = subtitleStem.startsWith(originalStem) ? subtitleStem.slice(originalStem.length) : `.${subtitleStem}`;
      const targetName = `${targetStem}${suffix}${extension}`;
      const before = await this.#listDriveFolder(targetFolderFid, this.#requireCookie());
      share.copiedSubtitleFids ||= new Set();
      if (before.some(file => file.file_name === targetName)) { share.copiedSubtitleFids.add(item.fid); continue; }
      const saved = await this.#saveSharedItems({ pwdId: share.pwdId, stoken: share.stoken, items: [item], targetFolderFid, cookie: this.#requireCookie(), passcode });
      const listing = await this.#listDriveFolder(targetFolderFid, this.#requireCookie());
      const match = listing.find(file => saved.includes(file.fid) && file.file_name === item.file_name);
      if (!match) throw new QuarkApiError('字幕已提交转存，暂未确认结果', { code: 'SUBTITLE_TRANSFER_UNCONFIRMED', statusCode: 502 });
      if (match.file_name !== targetName) await this.#renameDriveItem(match.fid, targetName, this.#requireCookie());
      share.copiedSubtitleFids.add(item.fid);
    }
  }

  async #transferExtraSubtitles(share, targetFolderFid, passcode) {
    const extra = (share.extraSubtitles || []).filter(item => !share.copiedSubtitleFids?.has(item.fid));
    if (!extra.length) return;
    const folder = await this.#ensureDriveFolder(targetFolderFid, '字幕', this.#requireCookie());
    const byId = new Map((share.subtitleTree || []).map(item => [item.fid, item]));
    for (const item of extra) {
      const prefix = (item.ancestorFids || []).map(fid => byId.get(fid)?.file_name).filter(Boolean).join('_');
      const targetName = sanitizeFolderName(`${prefix ? `${prefix}_` : ''}${item.file_name}`);
      const existing = await this.#listDriveFolder(folder.fid, this.#requireCookie());
      if (existing.some(file => file.file_name === targetName)) continue;
      const saved = await this.#saveSharedItems({ pwdId: share.pwdId, stoken: share.stoken, items: [item],
        targetFolderFid: folder.fid, cookie: this.#requireCookie(), passcode });
      const listing = await this.#listDriveFolder(folder.fid, this.#requireCookie());
      const file = listing.find(entry => saved.includes(entry.fid) && entry.file_name === item.file_name);
      if (!file) throw new QuarkApiError('字幕已提交转存，暂未确认结果', { code: 'SUBTITLE_TRANSFER_UNCONFIRMED', statusCode: 502 });
      if (file.file_name !== targetName) await this.#renameDriveItem(file.fid, targetName, this.#requireCookie());
    }
  }

  async #replaceLibrarySource({
    principal,
    cookie,
    category,
    categoryFolder,
    folderName,
    mediaTitle,
    replacementFid,
    share,
    shareItems,
    resourcePasscode
  }) {
    await this.#assertLibraryAccess(replacementFid, principal);
    const targetItems = await this.#listDriveFolder(categoryFolder.fid, cookie);
    const conflictingFolder = targetItems.find(item => (item.file_type === 0 || item.dir)
      && item.file_name === mediaTitle
      && item.fid !== replacementFid);
    if (conflictingFolder) {
      throw new QuarkApiError('目标分类中已经存在另一个同名目录，请先处理该目录后再换源', {
        code: 'LIBRARY_REPLACEMENT_CONFLICT',
        statusCode: 409
      });
    }

    const operationId = createOpaqueId().slice(0, 8);
    const stagedName = sanitizeFolderName(`${RESERVED_LIBRARY_FOLDER_PREFIX}换源_${operationId}_${mediaTitle}`);
    const backupName = sanitizeFolderName(`${RESERVED_LIBRARY_FOLDER_PREFIX}备份_${operationId}_${mediaTitle}`);
    const stagedFolder = await this.#ensureDriveFolder(categoryFolder.fid, stagedName, cookie);
    let switched = false;

    try {
      const savedFids = await this.#transferSharedItems({
        share,
        items: shareItems,
        targetFolderFid: stagedFolder.fid,
        category,
        cookie,
        passcode: resourcePasscode
      });
      const activeCookie = this.#requireCookie();
      const episodes = await this.#waitForVideoEpisodes(stagedFolder.fid, activeCookie);
      if (!episodes.length) {
        throw new QuarkApiError('新片源中没有可播放的正片，旧片源保持不变', {
          code: 'QUARK_VIDEO_NOT_FOUND',
          statusCode: 422
        });
      }

      const { cleanupPending } = await switchLibrarySourceFolders({
        replacementFid,
        stagedFid: stagedFolder.fid,
        mediaTitle,
        backupName,
        renameItem: (fid, name) => this.#renameDriveItem(fid, name, activeCookie),
        trashItems: fids => this.#trashDriveFids(fids, activeCookie)
      });
      switched = true;

      this.driveEpisodeCache.delete(replacementFid);
      this.driveEpisodeCache.delete(stagedFolder.fid);
      for (const key of [...this.libraryAccessCache.keys()]) {
        if (key.startsWith(`${principal.folder}:`)) this.libraryAccessCache.delete(key);
      }
      this.libraryUpdateCache.clear();
      for (const [sessionId, session] of this.sessions.entries()) {
        if (session.kind === 'drive' && session.driveFid === replacementFid) {
          this.sessions.delete(sessionId);
        }
      }

      return {
        item: this.#libraryItem({
          fid: stagedFolder.fid,
          mediaTitle,
          category,
          folderName,
          pwdId: share.pwdId
        }),
        transferredCount: shareItems.length,
        reusedCount: 0,
        savedFids,
        replacedFid: replacementFid,
        cleanupPending
      };
    } catch (error) {
      if (!switched) {
        await this.#trashDriveFids([stagedFolder.fid], this.#requireCookie()).catch(() => {});
      }
      throw error;
    }
  }

  async #waitForVideoEpisodes(folderFid, cookie) {
    return waitForVideoEpisodes({
      scan: () => this.#walkDriveDirectory(folderFid, cookie)
    });
  }

  async #renameDriveItem(fid, fileName, cookie) {
    const safeName = sanitizeFolderName(fileName);
    if (!safeName) {
      throw new QuarkApiError('目录名称无效，无法完成换源', {
        code: 'INVALID_MEDIA_TITLE',
        statusCode: 400
      });
    }
    const { result } = await this.#requestJsonWithCookieRotation(createDriveOperationUrl('file/rename'), {
      method: 'POST',
      cookie,
      authStage: '片源目录重命名',
      userAgent: QUARK_DESKTOP_USER_AGENT,
      body: { fid, file_name: safeName }
    });
    if (result?.code !== 0) {
      throw new QuarkApiError(result?.message || '目录重命名失败，请稍后重试', {
        code: 'QUARK_RENAME_FOLDER_FAILED',
        statusCode: 502
      });
    }
    return result.data || {};
  }

  async #ensureDriveFolder(parentFid, folderName, cookie) {
    const items = await this.#listDriveFolder(parentFid, cookie);
    const existing = items.find(item => (item.file_type === 0 || item.dir) && item.file_name === folderName);
    if (existing) return existing;
    const result = await this.#requestJson(`${API_HOST}/file?pr=ucpro&fr=pc`, {
      method: 'POST',
      cookie,
      body: { pdir_fid: parentFid, file_name: folderName, dir_path: '', dir_init_lock: false }
    });
    if (result?.code !== 0 || !result?.data?.fid) {
      throw new QuarkApiError(result?.message || '无法创建播放专用目录', {
        code: 'QUARK_CREATE_FOLDER_FAILED',
        statusCode: 502
      });
    }
    return result.data;
  }

  async #trashDriveFids(fids, cookie) {
    const uniqueFids = [...new Set(fids.map(value => String(value || '').trim()).filter(Boolean))];
    for (let offset = 0; offset < uniqueFids.length; offset += 50) {
      const batch = uniqueFids.slice(offset, offset + 50);
      const { result } = await this.#requestJsonWithCookieRotation(createDriveOperationUrl('file/delete'), {
        method: 'POST',
        cookie,
        authStage: '片源目录删除',
        userAgent: QUARK_DESKTOP_USER_AGENT,
        body: { action_type: 2, filelist: batch, exclude_fids: [] }
      });
      if (result?.code !== 0) {
        throw new QuarkApiError(result?.message || '移入回收站失败，请稍后重试', {
          code: 'MEDIA_TRASH_FAILED',
          statusCode: 502
        });
      }
    }
  }

  async #listDriveFolder(parentFid, cookie, signal) {
    const all = [];
    for (let page = 1; page <= 50; page += 1) {
      signal?.throwIfAborted();
      const url = new URL(`${API_HOST}/file/sort`);
      url.searchParams.set('pr', 'ucpro');
      url.searchParams.set('fr', 'pc');
      url.searchParams.set('pdir_fid', parentFid);
      url.searchParams.set('_page', String(page));
      url.searchParams.set('_size', '100');
      url.searchParams.set('_fetch_total', '1');
      url.searchParams.set('_fetch_sub_dirs', '0');
      url.searchParams.set('_sort', 'file_type:asc,updated_at:desc');
      const result = await this.#requestJson(url, { cookie, signal });
      if (result?.code !== 0) {
        throw new QuarkApiError(result?.message || '读取个人网盘目录失败', {
          code: 'QUARK_DRIVE_LIST_FAILED',
          statusCode: 502
        });
      }
      const list = arrayFrom(result?.data?.list);
      all.push(...list);
      if (list.length < 100) break;
    }
    return all;
  }

  async #findSavedEpisode(folderFid, episode, cookie) {
    const files = await this.#listDriveFolder(folderFid, cookie);
    return files.find(item => item.file_type !== 0
      && item.file_name === episode.fileName
      && (!episode.size || Number(item.size) === episode.size));
  }

  async #saveSharedEpisode(session, episode, targetFolderFid, cookie) {
    const savedFids = await this.#saveSharedItems({
      pwdId: session.pwdId,
      stoken: session.stoken,
      parentFid: episode.parentFid || '0',
      items: [{ fid: episode.fid, share_fid_token: episode.shareFidToken }],
      targetFolderFid,
      cookie,
      passcode: session.passcode || ''
    });
    if (!savedFids[0]) {
      throw new QuarkApiError('转存任务没有返回文件标识', {
        code: 'QUARK_TRANSFER_RESULT_EMPTY',
        statusCode: 502
      });
    }
    return savedFids[0];
  }

  async #saveSharedItems({ pwdId, stoken, parentFid, items, targetFolderFid, cookie, passcode = '' }) {
    // 首次转存原样使用用户保存的 Cookie。上游拒绝时只重新签发 stoken，
    // 不主动替换 __puus；服务端 IP 重签 __puus 反而可能把可写 Cookie
    // 变成只能读取目录的风险会话。
    let activeCookie = cookie;
    let activeStoken = stoken;
    let saveResponse;
    const fidList = items.map(item => item?.fid).filter(Boolean);
    const fidTokenList = items.map(item => item?.shareFidToken || item?.share_fid_token || '');
    if (!fidList.length || fidList.length !== fidTokenList.length || fidTokenList.some(token => !token)) {
      throw new QuarkApiError('片源缺少可转存的文件凭证，请重新检查或更换资源', {
        code: 'QUARK_TRANSFER_TOKEN_MISSING',
        statusCode: 422
      });
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await this.#requestJson(createDriveOperationUrl('share/sharepage/save'), {
          method: 'POST',
          cookie: activeCookie,
          userAgent: QUARK_DESKTOP_USER_AGENT,
          captureResponseCookies: true,
          body: {
            fid_list: fidList,
            fid_token_list: fidTokenList,
            to_pdir_fid: targetFolderFid,
            pwd_id: pwdId,
            stoken: activeStoken,
            // Web 端保存任意层级 fid 时固定使用分享根目录。传入视频实际
            // 父目录会被部分分享风控判为无效上下文并返回 41020。
            pdir_fid: '0',
            scene: 'link'
          }
        });
        activeCookie = mergeCookieHeaders(activeCookie, result.__responseCookies);
        this.credentialStore.saveCookie(activeCookie);
        saveResponse = { result, cookie: activeCookie };
        break;
      } catch (error) {
        const upstreamCode = Number(error?.details?.upstreamCode);
        if (attempt > 0 || error?.code !== 'QUARK_AUTH_REQUIRED'
          || ![31001, 32003, 41020].includes(upstreamCode)) throw error;
        const refreshedShare = await this.#resolveShareCredentials({
          shareUrl: `https://pan.quark.cn/s/${pwdId}`,
          passcode,
          cookie: activeCookie
        });
        activeStoken = refreshedShare.stoken;
      }
    }
    if (!saveResponse) {
      throw createAuthError('片库转存会话建立失败，请稍后重试');
    }
    const result = saveResponse.result;
    activeCookie = saveResponse.cookie;
    if (result?.code !== 0) {
      throw new QuarkApiError(result?.message || '转存当前剧集失败', {
        code: 'QUARK_TRANSFER_FAILED',
        statusCode: 502
      });
    }

    let savedFids = getSavedFids(result.data);
    const taskId = result?.data?.task_id;
    for (let retry = 0; taskId && !savedFids.length && retry < 18; retry += 1) {
      await new Promise(resolve => setTimeout(resolve, 600));
      const url = createDriveOperationUrl('task', { task_id: taskId, retry_index: retry });
      const taskResponse = await this.#requestJsonWithCookieRotation(url, {
        cookie: activeCookie,
        authStage: '转存任务确认',
        userAgent: QUARK_DESKTOP_USER_AGENT
      });
      const task = taskResponse.result;
      activeCookie = taskResponse.cookie;
      savedFids = getSavedFids(task?.data);
    }
    if (!savedFids.length) {
      throw new QuarkApiError('转存任务超时，请稍后重试', {
        code: 'QUARK_TRANSFER_TIMEOUT',
        statusCode: 504
      });
    }
    return savedFids;
  }

  async #requestJsonWithCookieRotation(url, options = {}) {
    let activeCookie = options.cookie || this.#requireCookie();
    let lastAuthResult = null;
    const authStage = String(options.authStage || '网盘操作');
    const requestOptions = { ...options };
    delete requestOptions.authStage;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let result;
      try {
        result = await this.#requestJson(url, {
          ...requestOptions,
          cookie: activeCookie,
          captureResponseCookies: true,
          acceptAuthRefreshResponse: true
        });
      } catch (error) {
        if (error?.code !== 'QUARK_AUTH_REQUIRED') throw error;
        const upstreamCode = error?.details?.upstreamCode;
        console.warn('[quark-gateway] upstream auth rejected', {
          stage: authStage,
          status: error?.details?.upstreamStatus,
          code: upstreamCode
        });
        throw createAuthError(
          `${authStage}认证被上游拒绝${upstreamCode ? `（${upstreamCode}）` : ''}，请重新保存 Cookie 后重试`,
          { ...error.details, stage: authStage }
        );
      }

      const responseCookies = result?.__responseCookies || '';
      if (responseCookies) {
        const mergedCookie = mergeCookieHeaders(activeCookie, responseCookies);
        if (mergedCookie !== activeCookie) {
          activeCookie = mergedCookie;
          this.credentialStore.saveCookie(activeCookie);
        }
      }
      if (!isAuthResponse(result)) return { result, cookie: activeCookie };
      lastAuthResult = result;
      if (!responseCookies) break;
    }

    const upstreamCode = lastAuthResult?.code;
    console.warn('[quark-gateway] rotated cookie was rejected', {
      stage: authStage,
      status: lastAuthResult?.__upstreamStatus,
      code: upstreamCode
    });
    throw createAuthError(
      `${authStage}认证刷新失败${upstreamCode ? `（${upstreamCode}）` : ''}，请重新保存 Cookie 后重试`,
      { upstreamStatus: lastAuthResult?.__upstreamStatus, upstreamCode, stage: authStage }
    );
  }

  async #loadPlayData(savedFid, webOnly = false, signal) {
    const cookie = this.#requireCookie();
    let webData = { __playbackProfile: 'web' };

    // TV 的渐进式视频可免 Cookie 直连。片库管理仍保留原有网页认证。
    if (!webOnly && this.directPlaybackEnabled && this.credentialStore.getTvAuth?.()?.refreshToken && this.tvPlaybackClient) {
      try {
        const data = await this.tvPlaybackClient.getStreaming(savedFid);
        if (hasRawPlaybackSource(data)) return { ...data, __playbackProfile: 'tv' };
      } catch {
        // TV 认证或接口不可用时保留已有 Cookie 播放能力。
      }
    }

    // fmp4_av 要求上游返回同一时间轴的音视频复用流。旧 fmp4
    // 模式在部分 60 FPS/HDR 文件上会产生音频 PTS 偏移，表现为声音
    // 与画面内字幕逐渐不同步。保留旧参数仅作老文件兼容兜底。
    const supportProfiles = [
      'fmp4_av,m3u8,dolby_vision',
      'fmp4,m3u8'
    ];
    for (const supports of supportProfiles) {
      const requestBody = {
        fid: savedFid,
        resolutions: 'normal,low,high,super,2k,4k',
        supports
      };
      for (const endpoint of [
        `${MEDIA_HOST}/file/v2/play?pr=ucpro&fr=pc`,
        `${API_HOST}/file/v2/play?pr=ucpro&fr=pc`
      ]) {
        signal?.throwIfAborted();
        try {
          const result = await this.#requestJson(endpoint, {
            method: 'POST',
            cookie,
            body: requestBody,
            acceptErrorCodes: true,
            captureResponseCookies: true,
            userAgent: QUARK_DESKTOP_USER_AGENT,
            signal
          });
          if (Number(result?.code) === 0 && result?.data) {
            webData = {
              ...result.data,
              __playbackProfile: 'web',
              __mediaCookie: mergeCookieHeaders(cookie, result.__responseCookies)
            };
            if (hasRawPlaybackSource(webData)) return webData;
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (error?.code === 'QUARK_AUTH_REQUIRED') throw error;
          // Try the alternate host/profile, then the optional advanced profile.
        }
      }
    }

    const tvAuth = this.credentialStore.getTvAuth?.();
    if (!webOnly && tvAuth?.refreshToken && this.tvPlaybackClient) {
      try {
        const data = await this.tvPlaybackClient.getStreaming(savedFid);
        const advancedData = { ...data, __playbackProfile: 'tv' };
        if (hasRawPlaybackSource(advancedData)) return advancedData;
      } catch {
        // Advanced playback is optional; the Cookie/download path remains usable.
      }
    }

    return webData;
  }

  async #normalizePlayData(data, savedFid, cookie, nativeHls = false) {
    const rawSources = playbackVideoItems(data);
    const hasDolbyVisionProfile5 = rawSources.some(item => dolbyVisionProfile(item) === 5);
    const seen = new Set();
    const sources = [];

    for (const item of rawSources) {
      if (item?.accessable === false) continue;
      const info = item?.video_info || item?.video || {};
      const upstreamUrl = firstNonEmpty(item?.m3u8_url, item?.play_url, item?.video_url, item?.url, info?.url);
      if (!upstreamUrl || seen.has(upstreamUrl)) continue;
      seen.add(upstreamUrl);
      const width = Number(info.width || item.width) || 0;
      const height = Number(info.height || item.height) || 0;
      const resolution = item.resolution || item.resolution_name || info.resolution || '';
      const quality = qualityMeta(resolution, width, height);
      const formatHints = [
        item.support,
        item.format_type,
        item.mime_type,
        item.supports_format,
        info.hls_type,
        info.format,
        info.file_format
      ].flat().filter(Boolean).join(',');
      const isHls = /\.m3u8(?:$|\?)/i.test(upstreamUrl)
        || /m3u8|mpegurl|hls/i.test(formatHints);
      const embeddedAudio = arrayFrom(info.streams?.audio_stream_list);
      const audioTracks = normalizePlaybackAudioTracks(embeddedAudio.length
        ? embeddedAudio
        : arrayFrom(item.audio_list || item.audio_tracks || info.audio_list || info.audio_tracks || (info.audio ? [info.audio] : [])));
      const codec = firstNonEmpty(info.video_codec, info.codec, item.video_codec, item.codec);
      sources.push({
        upstreamUrl,
        requestProfile: data?.__playbackProfile || 'web',
        requestCookie: data?.__mediaCookie || '',
        resolution: quality.key,
        label: quality.label,
        rank: quality.rank,
        width,
        height,
        fps: Number(info.fps || item.fps) || 0,
        codec,
        colorCompatibilityRisk: hasDolbyVisionProfile5 && /^(?:h[.]?264|avc[13]?)(?:\b|$)/i.test(codec),
        bitrate: Number(info.bit_rate || info.bitrate || item.bit_rate || item.bitrate) || 0,
        audioTracks,
        mimeType: isHls ? 'application/vnd.apple.mpegurl' : (item.mime_type || (/mkv|matroska/i.test(formatHints) ? 'video/x-matroska' : 'video/mp4')),
        isHls,
        nativeHls,
        delivery: this.directPlaybackEnabled && data?.__playbackProfile === 'tv' && (!isHls || nativeHls) ? 'direct' : 'proxy'
      });
    }

    // 依赖 hls.js 的设备仍需要 CORS；原生 HLS 设备直接播放转码流，
    // 无需额外获取格式兼容性较差的原文件。
    if (!nativeHls && this.directPlaybackEnabled && data?.__playbackProfile === 'tv' && sources.length && sources.every(source => source.isHls)) {
      try {
        const download = await this.tvPlaybackClient?.getDownload?.(savedFid);
        if (download?.download_url) {
          sources.push({
            upstreamUrl: download.download_url, requestProfile: 'tv', requestCookie: '',
            resolution: 'original', label: '原画直连', rank: 0,
            width: 0, height: 0, fps: 0, codec: '', bitrate: 0,
            mimeType: /\.mkv$/i.test(download.file_name || '') ? 'video/x-matroska' : 'video/mp4',
            isHls: false, delivery: 'direct'
          });
        }
      } catch {
        // 原文件下载权限与转码播放权限可能不同。
      }
    }

    if (!sources.length && data?.__playbackProfile !== 'tv') {
      const download = await this.#requestJson(`${API_HOST}/file/download?pr=ucpro&fr=pc`, {
        method: 'POST',
        cookie,
        body: { fids: [savedFid], speedup_session: '' },
        acceptErrorCodes: true,
        captureResponseCookies: true,
        userAgent: QUARK_DESKTOP_USER_AGENT
      });
      const downloadData = download?.data;
      const downloadItem = Array.isArray(downloadData)
        ? (downloadData[0] || {})
        : (downloadData?.list?.[0] || downloadData || {});
      const upstreamUrl = firstNonEmpty(downloadItem.download_url, downloadItem.url);
      if (upstreamUrl) {
        sources.push({
          upstreamUrl,
          requestProfile: 'web',
          requestCookie: mergeCookieHeaders(cookie, download.__responseCookies),
          resolution: 'original',
          label: '原画',
          rank: 4320,
          width: 0,
          height: 0,
          fps: 0,
          codec: '',
          bitrate: 0,
          mimeType: 'video/mp4',
          isHls: false,
          delivery: 'proxy'
        });
      }
    }

    sources.sort((left, right) => right.rank - left.rank);
    const rawAudio = [
      ...arrayFrom(data?.audio_list),
      ...arrayFrom(data?.audio_tracks),
      ...rawSources.flatMap(item => arrayFrom(item?.audio_list || item?.audio_tracks))
    ];
    const audioTracks = normalizePlaybackAudioTracks(rawAudio);
    const subtitles = arrayFrom(data?.subtitle_list || data?.subtitles).map((item, index) => ({
      id: String(item.id ?? index),
      label: item.name || item.label || item.language || `字幕 ${index + 1}`,
      language: item.language || item.lang || '',
      url: firstNonEmpty(item.url, item.subtitle_url),
      requestProfile: data?.__playbackProfile || 'web',
      requestCookie: data?.__mediaCookie || ''
    })).filter(item => item.url);

    return { sources, audioTracks, subtitles };
  }

  async #requestJson(url, options = {}) {
    const cookie = options.cookie || this.#requireCookie();
    let response;
    try {
      response = await fetch(url, {
        method: options.method || 'GET',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': options.userAgent || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Referer': 'https://pan.quark.cn/',
          'Cookie': cookie
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(API_REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(API_REQUEST_TIMEOUT_MS)
      });
    } catch (error) {
      throw new QuarkApiError(`连接播放服务失败：${error.message}`, {
        code: 'QUARK_NETWORK_ERROR',
        statusCode: 502
      });
    }

    let result;
    try {
      result = await response.json();
    } catch {
      throw new QuarkApiError(`播放服务返回了无法解析的响应（HTTP ${response.status}）`, {
        code: 'QUARK_INVALID_RESPONSE',
        statusCode: 502
      });
    }
    if (options.captureResponseCookies && result && typeof result === 'object') {
      Object.defineProperty(result, '__responseCookies', {
        value: responseCookieHeader(response.headers),
        enumerable: false
      });
      Object.defineProperty(result, '__upstreamStatus', {
        value: response.status,
        enumerable: false
      });
    }
    const code = result?.code;
    const archiveMessage = result?.message || result?.message_desc || '';
    if (/\/archive\/unarchive$/.test(new URL(url).pathname) && Number(code) !== 0
      && /bad archive|invalid archive|unsupported|解压|压缩包|password|密码/i.test(archiveMessage)) {
      throw archiveError(archiveMessage, 'QUARK_ARCHIVE_UNAVAILABLE');
    }
    const shareMessage = result?.message || result?.message_desc || '';
    const unavailableShare = [200, 400, 401, 403, 404, 410, 422].includes(response.status)
      && Number(code) !== 0
      && /\/share\/sharepage\/(?:token|detail)$/.test(new URL(url).pathname)
      && isShareUnavailableMessage(shareMessage);
    if (unavailableShare) {
      // A banned share owner is a property of that share, not this account's
      // authentication. Do not poison the account cache or stop other sources.
      throw new QuarkApiError(shareMessage, { code: 'QUARK_SHARE_UNAVAILABLE', statusCode: 422,
        details: { upstreamStatus: response.status, upstreamCode: code } });
    }
    if (response.status === 401 || response.status === 403 || code === 401 || code === 32003 || code === 31001 || code === 41020) {
      if (options.acceptAuthRefreshResponse && result.__responseCookies) return result;
      // 41020 是单次写操作的风控/会话拒绝，并不代表账号 Cookie 已退出。
      // 将它写成全局未认证会导致更新失败后播放器也被错误地送回“我的”。
      if (Number(code) !== 41020) {
        this.accountCache = {
          checkedAt: Date.now(),
          value: { isConfigured: true, isAuthenticated: false, isSvip: false }
        };
      }
      throw createAuthError(result?.message || result?.message_desc || '播放认证已失效，请重新认证', {
        upstreamStatus: response.status,
        upstreamCode: code
      });
    }
    if (!options.acceptErrorCodes && !response.ok) {
      const message = result?.message || result?.message_desc || '';
      const unavailableShare = [400, 404, 410, 422].includes(response.status)
        && /\/share\/sharepage\/(?:token|detail)$/.test(new URL(url).pathname)
        && isShareUnavailableMessage(message);
      throw new QuarkApiError(message || `播放服务请求失败（HTTP ${response.status}）`, {
        code: unavailableShare ? 'QUARK_SHARE_UNAVAILABLE' : 'QUARK_HTTP_ERROR',
        statusCode: response.status >= 400 && response.status < 500 ? 422 : 502,
        details: { upstreamStatus: response.status, upstreamCode: code }
      });
    }
    return result;
  }

  #assertRemoteUrl(value) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new QuarkApiError('无效的上游播放地址', { code: 'INVALID_STREAM_URL', statusCode: 502 });
    }
    if (url.protocol !== 'https:') {
      throw new QuarkApiError('拒绝非 HTTPS 播放地址', { code: 'UNSAFE_STREAM_URL', statusCode: 502 });
    }
    const host = url.hostname.toLowerCase();
    const isPrivateIpv4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
    if (host === 'localhost' || host.endsWith('.local') || host === '::1' || isPrivateIpv4) {
      throw new QuarkApiError('拒绝访问本地网络播放地址', { code: 'UNSAFE_STREAM_URL', statusCode: 502 });
    }
    return url.toString();
  }

  #cleanupSessions() {
    const threshold = Date.now() - SESSION_TTL_MS;
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.touchedAt < threshold) this.sessions.delete(sessionId);
    }
  }
}
