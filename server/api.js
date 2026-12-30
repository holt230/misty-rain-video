import { ArchiveImportService } from './archiveImport.js';
import { ArchiveBatchService } from './archiveBatch.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRequestBody, readWebResponseText, sendError, sendJson, sendSuccess, pipeWebResponse } from './http.js';
import { AuthService } from './auth.js';
import { DanmakuService } from './danmaku/service.js';
import { LibraryConfigStore, LibraryViewRepository, MediaRepository, PlaybackCacheRepository, PlaybackHistoryRepository, PlayerPreferencesStore, QuarkCredentialStore, LibraryMaintenanceRepository } from './storage.js';
import { LibraryMaintenance } from './libraryMaintenance.js';
import { QUARK_LIBRARY_FOLDERS, QuarkGateway } from './quarkGateway.js';
import { stereoResponse } from './mp4Stereo.js';
import { isGenericPoster, LEGACY_DEFAULT_POSTER, PosterService } from './posterService.js';
import { ResourceSearchService } from './resourceSearch.js';
import { TvPlaybackClient } from './tvPlaybackClient.js';
import { OfficialCatalogService } from './officialCatalog.js';
import { catalogIdFromPath } from './officialCatalogData.js';
import { OfficialProgressService } from './officialProgress.js';

const requireCatalogId = value => {
  const id = catalogIdFromPath(value);
  if (!id) throw Object.assign(new Error('无效的作品标识'), { statusCode: 400 });
  return id;
};
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const createApiContext = ({ dataDir = path.resolve(__dirname, '..', 'data') } = {}) => {
  const authService = new AuthService(dataDir);
  const credentialStore = new QuarkCredentialStore(dataDir);
  const libraryConfigStore = new LibraryConfigStore(dataDir);
  const tvPlaybackClient = new TvPlaybackClient(credentialStore);
  const folderContexts = new Map();
  const profileContexts = new Map();
  const userContext = user => {
    const folderKey = user.folder;
    let folderState = folderContexts.get(folderKey);
    if (!folderState) {
      const libraryDataDir = path.resolve(dataDir, 'users', folderKey);
      const isAdminLibrary = user.role === 'admin' || authService.isAdminFolder(folderKey);
      folderState = {
        mediaRepository: new MediaRepository(libraryDataDir, {
          legacyFilePath: isAdminLibrary ? path.resolve(dataDir, 'media_cards.json') : ''
        }),
        libraryViewRepository: new LibraryViewRepository(libraryDataDir, {
          legacyFilePath: isAdminLibrary ? path.resolve(dataDir, 'library_view.json') : ''
        }),
        playbackCache: new PlaybackCacheRepository(libraryDataDir),
        maintenanceRepository: new LibraryMaintenanceRepository(libraryDataDir)
      };
      folderContexts.set(folderKey, folderState);
    }
    const usePrimary = authService.usesPrimaryProfileDir(user);
    const profileDir = usePrimary
      ? path.resolve(dataDir, 'users', folderKey)
      : path.resolve(dataDir, 'profiles', user.username);
    let profileState = profileContexts.get(profileDir);
    if (!profileState) {
      profileState = {
        playbackHistory: new PlaybackHistoryRepository(profileDir),
        playerPreferences: new PlayerPreferencesStore(profileDir)
      };
      profileContexts.set(profileDir, profileState);
    }
    return { ...folderState, ...profileState };
  };
  const context = {
    authService,
    userContext,
    credentialStore,
    posterService: new PosterService(dataDir),
    resourceSearch: new ResourceSearchService(),
    officialProgress: new OfficialProgressService(),
    catalog: new OfficialCatalogService(dataDir),
    danmaku: new DanmakuService(dataDir),
    tvPlaybackClient,
    quarkGateway: new QuarkGateway({ credentialStore, libraryConfigStore, tvPlaybackClient })
  };
  context.archiveImport = new ArchiveImportService(dataDir, { catalog: context.catalog, officialProgress: context.officialProgress, gateway: context.quarkGateway, resourceSearch: context.resourceSearch, userContext });
  context.archiveBatch = new ArchiveBatchService(dataDir, { gateway: context.quarkGateway, resourceSearch: context.resourceSearch,
    officialProgress: context.officialProgress, catalog: context.catalog, archiveImport: context.archiveImport, userContext });
  context.libraryMaintenance = new LibraryMaintenance(context);
  return context;
};

const setSecurityHeaders = response => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
};

const readLibrary = async (context, user, userData) => {
  const library = await context.quarkGateway.listLibrary(user);
  const metadata = userData.mediaRepository.all();
  const cards = library.map(item => {
    const saved = metadata.find(meta => meta.quarkFid === item.quarkFid)
      || metadata.find(meta => meta.title === item.title && meta.category === item.category)
      || {};
    return {
      ...saved,
      ...item,
      poster: saved.poster || item.poster || '',
      desc: saved.desc || item.desc,
      quarkShareUrl: saved.quarkShareUrl || item.quarkShareUrl
    };
  });
  const enriched = await context.posterService.enrich(cards);
  if (context.catalog?.libraryPoster) {
    await Promise.all(enriched.filter(card => isGenericPoster(card.poster)).map(async card => {
      card.poster = await context.catalog.libraryPoster(card).catch(() => '') || card.poster;
    }));
  }
  const grouped = new Map();
  const normalizeTitle = value => String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•:：—_.,，。!！?？《》“”'"【】\[\]()（）-]+/g, '');
  for (const item of enriched) {
    const key = normalizeTitle(item.title) || item.id;
    const group = grouped.get(key) || [];
    group.push(item);
    grouped.set(key, group);
  }

  return [...grouped.values()].map(group => {
    const categoryOverride = userData.libraryViewRepository.categoryFor(group[0].title);
    const exactAnime = group.find(item => item.category === 'anime'
      && item.posterSource === 'bangumi'
      && normalizeTitle(item.posterMatchedTitle) === normalizeTitle(item.title));
    const selected = group.find(item => item.category === categoryOverride)
      || exactAnime
      || group[0];
    return {
      ...selected,
      category: categoryOverride || selected.category,
      duplicateCount: group.length
    };
  }).map(item => ({
    ...item,
    poster: item.poster || LEGACY_DEFAULT_POSTER,
    desc: String(item.desc || '').replace(/夸克\s*(?:网盘)?/gi, '云端网盘').replace(/\bSVIP\b/gi, '高清播放')
  }));
};

const readLibrarySources = async (context, user, userData) => {
  const library = await context.quarkGateway.listLibrary(user);
  const metadata = userData.mediaRepository.all();
  return library.map(item => {
    const saved = metadata.find(meta => meta.quarkFid === item.quarkFid)
      || metadata.find(meta => meta.title === item.title && meta.category === item.category)
      || {};
    return {
      ...item,
      quarkShareUrl: saved.quarkShareUrl || item.quarkShareUrl || '',
      quarkPasscode: saved.quarkPasscode || item.quarkPasscode || '',
      quarkArchiveImported: saved.quarkFid === item.quarkFid && saved.quarkArchiveImported === true,
      quarkSelectionFids: saved.quarkSelectionFids
    };
  });
};

const persistablePoster = value => isGenericPoster(value) || /\/api\/media-posters\//.test(value) ? '' : value;

const publicPlaybackStatus = status => ({
  isConfigured: Boolean(status?.isConfigured),
  libraryConfigured: Boolean(status?.libraryConfigured),
  cookiePlaybackConfigured: Boolean(status?.cookiePlaybackConfigured),
  advancedPlaybackConfigured: Boolean(status?.advancedPlaybackConfigured),
  isAuthenticated: Boolean(status?.isAuthenticated),
  ...(status?.nickname ? { nickname: status.nickname } : {})
});

const forwardedPrefix = request => {
  const value = String(request.headers['x-forwarded-prefix'] || '').split(',')[0].trim();
  if (!value || value === '/' || !/^\/[a-zA-Z0-9._~/-]+$/.test(value) || value.includes('..')) return '';
  return value.replace(/\/+$/, '');
};

const rewriteHlsManifest = (manifest, baseUrl, session, gateway, publicPrefix = '', requestProfile = 'web', requestCookie = '') => {
  const register = value => {
    const upstreamUrl = new URL(value, baseUrl).toString();
    const assetId = gateway.registerAsset(session, upstreamUrl, requestProfile, requestCookie);
    return `${publicPrefix}/api/player/sessions/${encodeURIComponent(session.id)}/assets/${encodeURIComponent(assetId)}`;
  };

  return manifest.split(/\r?\n/).map(line => {
    if (!line) return line;
    if (!line.startsWith('#')) return register(line.trim());
    return line.replace(/URI=("|')([^"']+)(\1)/g, (_match, quote, uri) => `URI=${quote}${register(uri)}${quote}`);
  }).join('\n');
};

const isManifestResponse = (upstream, upstreamUrl, forceHls = false) => {
  const contentType = upstream.headers.get('content-type') || '';
  return forceHls || /mpegurl|m3u8/i.test(contentType) || /\.m3u8(?:$|\?)/i.test(upstreamUrl);
};

const createProxyRequestController = (request, response) => {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  const handleResponseClose = () => {
    if (!response.writableEnded) abort();
  };
  request.once?.('aborted', abort);
  response.once?.('close', handleResponseClose);
  return {
    signal: controller.signal,
    cleanup() {
      request.off?.('aborted', abort);
      response.off?.('close', handleResponseClose);
    }
  };
};

const proxyUpstream = async ({ request, response, gateway, session, upstreamUrl, forceHls = false, requestProfile = 'web', requestCookie = '' }) => {
  const proxyRequest = createProxyRequestController(request, response);
  try {
    const upstream = await gateway.fetchMedia(
      upstreamUrl,
      request.headers.range,
      requestProfile,
      requestCookie,
      { method: request.method, signal: proxyRequest.signal }
    );
    if (isManifestResponse(upstream, upstreamUrl, forceHls) && upstream.ok) {
      const manifest = await readWebResponseText(upstream);
      const rewritten = rewriteHlsManifest(manifest, upstreamUrl, session, gateway, forwardedPrefix(request), requestProfile, requestCookie);
      response.statusCode = upstream.status;
      response.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      response.setHeader('Cache-Control', 'no-store');
      response.end(rewritten);
      return;
    }
    await pipeWebResponse(upstream, response);
  } finally {
    proxyRequest.cleanup();
  }
};

const fetchStreamWithRefresh = async ({ gateway, sessionId, sourceId, source, range, method, signal, user }) => {
  let currentSource = source;
  let refreshed = false;
  while (true) {
    try {
      const upstream = await gateway.fetchMedia(
        currentSource.upstreamUrl,
        range,
        currentSource.requestProfile,
        currentSource.requestCookie,
        { method, signal }
      );
      // Media nodes also use 412 when a signed playback URL has expired or its
      // signature preconditions no longer match. Refresh the source once just
      // like the other expiry responses before returning an upstream error.
      const shouldRefresh = [401, 403, 410, 412].includes(upstream.status);
      if (!shouldRefresh || refreshed) return { source: currentSource, upstream };
      await upstream.body?.cancel().catch(() => {});
    } catch (error) {
      if (error?.code !== 'STREAM_NETWORK_ERROR' || refreshed) throw error;
    }
    currentSource = await gateway.refreshStreamSource(sessionId, sourceId, user);
    refreshed = true;
  }
};

export const handleApiRequest = async (request, response, context) => {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/')) return false;

  setSecurityHeaders(response);
  if (request.method === 'OPTIONS') {
    response.statusCode = 204;
    response.end();
    return true;
  }

  try {
    if (pathname === '/api/health' && request.method === 'GET') {
      sendSuccess(response, { status: 'ok' });
      return true;
    }

    if (pathname === '/api/auth/session' && request.method === 'GET') {
      const user = context.authService.authenticate(request, false);
      sendSuccess(response, {
        authenticated: Boolean(user),
        user: context.authService.publicUser(user)
      });
      return true;
    }

    if (pathname === '/api/auth/login' && request.method === 'POST') {
      context.authService.assertSameOrigin(request);
      const body = await readRequestBody(request, 16 * 1024);
      const { user, token } = context.authService.login(request, body.username, body.password);
      context.authService.setSessionCookie(request, response, token);
      sendSuccess(response, {
        authenticated: true,
        user: context.authService.publicUser(user)
      }, '登录成功');
      return true;
    }

    if (pathname === '/api/auth/logout' && request.method === 'POST') {
      context.authService.assertSameOrigin(request);
      context.authService.clearSessionCookie(request, response);
      sendSuccess(response, { authenticated: false }, '已退出登录');
      return true;
    }

    const user = context.authService.authenticate(request);
    const userData = context.userContext(user);
    const folderHistories = () => {
      const peers = typeof context.authService.usersForFolder === 'function'
        ? context.authService.usersForFolder(user.folder)
        : [user];
      const histories = peers.length ? peers.map(peer => context.userContext(peer).playbackHistory) : [userData.playbackHistory];
      return [...new Set(histories)];
    };
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method || '')) {
      context.authService.assertSameOrigin(request);
    }

    if (pathname === '/api/catalog' && request.method === 'GET') {
      const page = url.searchParams.get('page') || '1';
      if (!/^\d{1,2}$/.test(page)) throw Object.assign(new Error('无效的目录分页'), { statusCode: 400 });
      sendSuccess(response, await context.catalog.get(url.searchParams.get('channel') || 'tv', Number(page), url.searchParams.get('revision') || '', url.searchParams.get('platform') || 'all'));
      return true;
    }
    const catalogComments = pathname.match(/^\/api\/catalog\/works\/([^/]+)\/comments$/);
    if (catalogComments && request.method === 'GET') {
      const category = url.searchParams.get('category') || 'tv';
      if (!['tv', 'movie', 'anime', 'variety'].includes(category)) throw Object.assign(new Error('未知的影片类型'), { statusCode: 400 });
      const start = url.searchParams.get('start') || '0';
      if (!/^\d{1,2}$/.test(start)) throw Object.assign(new Error('无效的短评分页'), { statusCode: 400 });
      sendSuccess(response, await context.catalog.comments(requireCatalogId(catalogComments[1]), category, Number(start)));
      return true;
    }
    const catalogDetail = pathname.match(/^\/api\/catalog\/works\/([^/]+)$/);
    if (catalogDetail && request.method === 'GET') {
      const category = url.searchParams.get('category') || 'tv';
      if (!['tv', 'movie', 'anime', 'variety'].includes(category)) throw Object.assign(new Error('未知的影片类型'), { statusCode: 400 });
      sendSuccess(response, await context.catalog.detail(requireCatalogId(catalogDetail[1]), category));
      return true;
    }
    const catalogPerson = pathname.match(/^\/api\/catalog\/people\/(\d{1,20})$/);
    if (catalogPerson && request.method === 'GET') {
      sendSuccess(response, await context.catalog.person(catalogPerson[1]));
      return true;
    }
    const catalogPortrait = pathname.match(/^\/api\/catalog\/people\/(\d{1,20})\/portrait$/);
    if (catalogPortrait && request.method === 'GET') {
      const asset = await context.catalog.portrait(catalogPortrait[1]);
      if (!asset) sendJson(response, 404, { code: 'PORTRAIT_NOT_FOUND', message: '头像暂不可用' });
      else {
        response.setHeader('Content-Type', asset.contentType);
        response.setHeader('Cache-Control', 'private, max-age=86400');
        response.end(asset.buffer);
      }
      return true;
    }
    const catalogPoster = pathname.match(/^\/api\/catalog\/posters\/([^/]+)$/);
    if (catalogPoster && request.method === 'GET') {
      const asset = await context.catalog.poster(requireCatalogId(catalogPoster[1]), url.searchParams.get('kind') === 'backdrop' ? 'backdrop' : 'poster');
      if (!asset) sendJson(response, 404, { code: 'POSTER_NOT_FOUND', message: '海报暂不可用' });
      else {
        response.setHeader('Content-Type', asset.contentType);
        response.setHeader('Cache-Control', 'private, max-age=86400');
        response.end(asset.buffer);
      }
      return true;
    }

    if (pathname.startsWith('/api/danmaku/')) {
      const service = context.danmaku;
      if (pathname === '/api/danmaku/segment' && request.method === 'GET') {
        service.limit(user.username || user.folder, 'segment');
        sendSuccess(response, await service.segment(
          { platform: url.searchParams.get('platform'), id: url.searchParams.get('id') },
          Number(url.searchParams.get('index')), url.searchParams.get('refresh') === '1'
        ));
        return true;
      }
      if (request.method === 'POST' && ['/api/danmaku/match', '/api/danmaku/select'].includes(pathname)) {
        service.limit(user.username || user.folder, 'match');
        const input = await readRequestBody(request, 8 * 1024);
        const result = pathname.endsWith('/match') ? await service.match(user.folder, input) : await service.select(user.folder, input);
        sendSuccess(response, result);
        return true;
      }
    }

    if (pathname === '/api/resource-search' && request.method === 'GET') {
      const keyword = url.searchParams.get('kw');
      if (url.searchParams.get('cached') === '1') {
        throw Object.assign(new Error('搜索不再读取旧结果，请重新搜索'), { code: 'RESOURCE_SEARCH_CACHE_DISABLED', statusCode: 400 });
      }
      const category = url.searchParams.get('category') || 'all';
      const result = await context.resourceSearch.search(keyword, { category });
      const rows = result.merged_by_type?.quark || [];
      if (context.catalog?.matchingEdition && rows.length) {
        const key = row => JSON.stringify([row.work_title, row.category, row.year]);
        const editions = [...new Map(rows.filter(row => row.work_title && row.category && row.year)
          .map(row => [key(row), row])).values()].slice(0, 3);
        const evidence = new Map(await Promise.all(editions.map(async row => [key(row),
          await context.catalog.matchingEdition({ title: row.work_title, year: row.year, category: row.category })])));
        sendSuccess(response, { ...result, merged_by_type: { ...result.merged_by_type, quark: rows.map(row => {
          const edition = evidence.get(key(row));
          return { ...row, ...(edition?.aliases.length ? { work_title_aliases: edition.aliases } : {}),
            ...(edition?.runtimeMinutes ? { runtime_minutes: edition.runtimeMinutes } : {}) };
        }) } });
      } else sendSuccess(response, result);
      return true;
    }

    const posterMatch = pathname.match(/^\/api\/media-posters\/([^/]+)$/);
    if (posterMatch && (request.method === 'GET' || request.method === 'HEAD')) {
      const asset = context.posterService.getAsset(decodeURIComponent(posterMatch[1]));
      if (!asset) {
        sendJson(response, 404, { code: 'POSTER_NOT_FOUND', message: '封面不存在' });
        return true;
      }
      response.statusCode = 200;
      response.setHeader('Content-Type', asset.contentType);
      response.setHeader('Content-Length', asset.size);
      response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      if (request.method === 'HEAD') response.end();
      else fs.createReadStream(asset.filePath).pipe(response);
      return true;
    }

    if (pathname === '/api/quark/archive-capabilities' && request.method === 'GET') {
      sendSuccess(response, await context.quarkGateway.getArchiveCapabilities()); return true;
    }
    if (pathname === '/api/library/archive-jobs' && request.method === 'POST') {
      sendSuccess(response, await context.archiveImport.start(await readRequestBody(request, 16 * 1024), user)); return true;
    }
    if (pathname === '/api/library/archive-batches/preview' && request.method === 'POST') {
      sendSuccess(response, await context.archiveBatch.preview(await readRequestBody(request, 16 * 1024), user)); return true;
    }
    if (pathname === '/api/library/archive-batches' && request.method === 'POST') {
      sendSuccess(response, await context.archiveBatch.start(await readRequestBody(request, 16 * 1024), user)); return true;
    }
    if (pathname === '/api/library/archive-batches' && request.method === 'GET') {
      sendSuccess(response, await context.archiveBatch.list(user)); return true;
    }
    const archiveBatchAction = pathname.match(/^\/api\/library\/archive-batches\/([a-f0-9]{32})\/(stop|resume)$/);
    if (archiveBatchAction && request.method === 'POST') {
      const [, id, action] = archiveBatchAction;
      sendSuccess(response, await context.archiveBatch[action](id, user)); return true;
    }
    const archiveJob = pathname.match(/^\/api\/library\/archive-jobs\/([a-f0-9]{32})$/);
    if (archiveJob && request.method === 'GET') {
      sendSuccess(response, await context.archiveImport.get(archiveJob[1], user)); return true;
    }

    if (pathname === '/api/quark/share-details' && request.method === 'POST') {
      const input = await readRequestBody(request);
      const controller = createProxyRequestController(request, response);
      try { sendSuccess(response, await context.quarkGateway.getShareDetails(input, { signal: controller.signal })); }
      finally { controller.cleanup(); }
      return true;
    }

    if (pathname === '/api/official-progress' && request.method === 'GET') {
      const query = new URL(request.url, 'http://localhost');
      const keyword = String(query.searchParams.get('kw') || '').trim().slice(0, 80);
      const category = query.searchParams.get('category') || 'all';
      if (!keyword || !['all', 'anime', 'tv', 'movie', 'variety'].includes(category)) {
        throw Object.assign(new Error('请输入有效的片名与分类'), { statusCode: 400, code: 'INVALID_PROGRESS_QUERY' });
      }
      const controller = createProxyRequestController(request, response);
      try {
        const known = await context.catalog?.knownPlatforms?.(keyword, category) || [];
        const includeEpisodeTitles = category === 'tv' && query.searchParams.get('episodeTitles') === '1';
        sendSuccess(response, await context.officialProgress.lookup(keyword, { category, signal: controller.signal, known, includeEpisodeTitles }));
      }
      finally { controller.cleanup(); }
      return true;
    }

    if (pathname === '/api/media-cards') {
      if (request.method === 'GET') {
        sendSuccess(response, await readLibrary(context, user, userData));
        return true;
      }
      if (request.method === 'POST') {
        const item = await readRequestBody(request);
        if (!item?.id || !item?.title || !item?.category) {
          const error = new Error('片单数据缺少 id、title 或 category');
          error.statusCode = 400;
          throw error;
        }
        if (/pan\.quark\.cn\/s\/[a-zA-Z0-9]+/i.test(item.quarkShareUrl || '')) {
          const imported = await context.quarkGateway.importShare(item, user);
          const { quarkRequiredEpisodes, quarkVerifiedShareTitle, quarkFileChecks, ...persistentItem } = item;
          if (imported.replacedFid) {
            userData.mediaRepository.removeFid(imported.replacedFid);
            for (const history of folderHistories()) history.removeByMediaFid(imported.replacedFid);
          }
          userData.mediaRepository.save({
            ...persistentItem, ...imported.item, poster: persistablePoster(item.poster),
            // Explicitly clear a previous selection when the user switches back to saving everything.
            quarkSelectionFids: item.quarkSelectionFids
          });
          const message = imported.replacedFid
            ? imported.cleanupPending
              ? '换源完成；旧目录已保留为隐藏备份，可在网盘确认后清理'
              : '新片源已验证并完成替换'
            : imported.transferredCount
              ? '已转存到云端片库'
              : '片库中已存在该内容';
          sendSuccess(response, await readLibrary(context, user, userData), message);
        } else {
          userData.mediaRepository.save(item);
          sendSuccess(response, await readLibrary(context, user, userData), '元数据已保存');
        }
        return true;
      }
      if (request.method === 'DELETE') {
        const id = url.searchParams.get('id');
        const explicitFid = String(url.searchParams.get('quarkFid') || '').trim();
        const fidFromId = String(id || '').startsWith('quark:') ? String(id).slice('quark:'.length).trim() : '';
        const quarkFid = explicitFid || fidFromId;
        if (!quarkFid && !id) {
          const error = new Error('缺少影片目录或卡片标识');
          error.statusCode = 400;
          throw error;
        }
        if (quarkFid) {
          const result = await context.quarkGateway.trashLibraryItem(quarkFid, user);
          userData.mediaRepository.removeFid(quarkFid);
          for (const history of folderHistories()) history.removeByMediaFid(quarkFid);
          sendSuccess(response, result, '当前影片目录已移入回收站');
        } else {
          userData.mediaRepository.remove(id);
          for (const history of folderHistories()) history.removeByMediaId(id);
          sendSuccess(response, { deletedCount: 1 }, '已从片单移除');
        }
        return true;
      }
    }

    if (pathname === '/api/media-cards/category' && request.method === 'PATCH') {
      const body = await readRequestBody(request);
      if (!body?.title || !Object.hasOwn(QUARK_LIBRARY_FOLDERS, body.category)) {
        const error = new Error('片名或目标分类无效');
        error.statusCode = 400;
        throw error;
      }
      userData.libraryViewRepository.setCategory(body.title, body.category);
      sendSuccess(response, { title: body.title, category: body.category }, '分类已更新，同名内容已自动折叠');
      return true;
    }

    if (pathname === '/api/library-updates' && request.method === 'GET') {
      const cards = await readLibrarySources(context, user, userData);
      const items = await context.quarkGateway.checkLibraryUpdates(cards, user, {
        force: url.searchParams.get('force') === '1'
      });
      sendSuccess(response, { items, checkedAt: new Date().toISOString() });
      return true;
    }

    if (pathname === '/api/library-maintenance' && request.method === 'GET') {
      sendSuccess(response, context.libraryMaintenance.status(user));
      return true;
    }

    if (pathname === '/api/library-maintenance/run' && request.method === 'POST') {
      const result = context.libraryMaintenance.triggerUser(user);
      sendSuccess(response, result.status, result.started ? '已开始后台补集巡检' : result.status.running ? '后台补集正在运行中' : '自动追更未启用');
      return true;
    }

    if (pathname === '/api/library-updates/apply' && request.method === 'POST') {
      const body = await readRequestBody(request, 32 * 1024);
      const requestedFids = Array.isArray(body?.quarkFids)
        ? [...new Set(body.quarkFids.map(value => String(value || '').trim()).filter(Boolean))].slice(0, 100)
        : [];
      if (!requestedFids.length) {
        const error = new Error('请选择需要更新的影片');
        error.statusCode = 400;
        throw error;
      }
      const library = await readLibrarySources(context, user, userData);
      const cards = library.filter(item => requestedFids.includes(item.quarkFid));
      if (cards.length !== requestedFids.length) {
        const error = new Error('部分影片已不在当前用户片库中');
        error.statusCode = 403;
        throw error;
      }
      const result = await context.quarkGateway.applyLibraryUpdates(cards, user, {
        isCurrent: card => {
          const saved = userData.mediaRepository.all().find(item => item.quarkFid === card.quarkFid);
          return !saved || userData.mediaRepository.matchesSource(card);
        }
      });
      sendSuccess(response, result, result.transferredCount
        ? `已补充 ${result.transferredCount} 个正片文件`
        : result.failedCount ? '部分影片未能完成更新，请稍后重试' : '当前来源暂无待补剧集');
      return true;
    }

    if (pathname === '/api/player/preferences') {
      if (request.method === 'GET') { sendSuccess(response, userData.playerPreferences.get()); return true; }
      if (request.method === 'PUT') {
        sendSuccess(response, userData.playerPreferences.save(await readRequestBody(request, 4096)), '播放偏好已保存');
        return true;
      }
    }

    if (pathname === '/api/playback-history') {
      if (request.method === 'GET') {
        sendSuccess(response, userData.playbackHistory.all());
        return true;
      }
      if (request.method === 'PUT') {
        const body = await readRequestBody(request, 64 * 1024);
        const media = body?.media;
        if (!media?.id || !media?.title || !media?.category || !body?.episodeFid) {
          const error = new Error('播放记录缺少影片或剧集信息');
          error.statusCode = 400;
          throw error;
        }
        const safeMedia = {
          id: String(media.id).slice(0, 240),
          title: String(media.title).slice(0, 240),
          category: String(media.category).slice(0, 24),
          tag: String(media.tag || '').slice(0, 80),
          poster: String(media.poster || '').slice(0, 2048),
          status: String(media.status || '').slice(0, 80),
          desc: String(media.desc || '').slice(0, 500),
          quarkShareUrl: String(media.quarkShareUrl || '').slice(0, 2048),
          quarkPasscode: String(media.quarkPasscode || '').slice(0, 32),
          quarkFid: String(media.quarkFid || '').slice(0, 240),
          quarkQuality: String(media.quarkQuality || '').slice(0, 120)
        };
        if (body.playbackSessionId !== undefined) {
          if (typeof body.playbackSessionId !== 'string' || !body.playbackSessionId || body.playbackSessionId.length > 240) {
            throw Object.assign(new Error('播放会话标识无效'), { code: 'INVALID_HISTORY_SESSION', statusCode: 400 });
          }
          context.quarkGateway.validateHistorySession(body.playbackSessionId, safeMedia.quarkFid, user);
        }
        const duration = Math.max(0, Math.min(Number(body.duration) || 0, 60 * 60 * 48));
        const position = Math.max(0, Math.min(Number(body.position) || 0, duration || 60 * 60 * 48));
        const entry = userData.playbackHistory.save({
          media: safeMedia,
          episodeFid: String(body.episodeFid).slice(0, 240),
          episodeNumber: Math.max(0, Number(body.episodeNumber) || 0),
          episodeTitle: String(body.episodeTitle || '').slice(0, 240),
          position,
          duration,
          completed: Boolean(body.completed)
        });
        sendSuccess(response, entry, '播放进度已保存');
        return true;
      }
    }

    const historyMatch = pathname.match(/^\/api\/playback-history\/([^/]+)$/);
    if (historyMatch && request.method === 'DELETE') {
      const id = decodeURIComponent(historyMatch[1]);
      sendSuccess(response, userData.playbackHistory.remove(id), '播放记录已删除');
      return true;
    }

    if (pathname === '/api/library/import' && request.method === 'POST') {
      const item = await readRequestBody(request);
      const imported = await context.quarkGateway.importShare(item, user);
      const { quarkRequiredEpisodes, quarkVerifiedShareTitle, quarkFileChecks, ...persistentItem } = item;
      if (imported.replacedFid) {
        userData.mediaRepository.removeFid(imported.replacedFid);
        userData.playbackHistory.removeByMediaFid(imported.replacedFid);
      }
      userData.mediaRepository.save({
        ...persistentItem,
        ...imported.item,
        poster: persistablePoster(item.poster)
      });
      sendSuccess(response, {
        imported: imported.item,
        transferredCount: imported.transferredCount,
        reusedCount: imported.reusedCount,
        library: await readLibrary(context, user, userData)
      }, imported.replacedFid
        ? imported.cleanupPending
          ? '换源完成；旧目录已保留为隐藏备份，可在网盘确认后清理'
          : '新片源已验证并完成替换'
        : imported.transferredCount
          ? '已转存并加入云端片库'
          : '片库中已存在该内容');
      return true;
    }

    if (pathname === '/api/quark/config') {
      if (request.method === 'GET') {
        const status = await context.quarkGateway.getPlaybackStatus(true);
        const publicStatus = publicPlaybackStatus(status);
        if (user.role === 'admin') publicStatus.tvTokenExchangeOrigin = context.tvPlaybackClient.getExchangeOrigin();
        if (user.role !== 'admin') delete publicStatus.nickname;
        sendSuccess(response, publicStatus);
        return true;
      }
      if (request.method === 'POST') {
        if (user.role !== 'admin') {
          const error = new Error('只有管理员可以配置播放服务凭证');
          error.statusCode = 403;
          error.code = 'ADMIN_REQUIRED';
          throw error;
        }
        const body = await readRequestBody(request);
        await context.quarkGateway.saveCookie(body.cookie || '');
        const status = await context.quarkGateway.getPlaybackStatus();
        sendSuccess(response, publicPlaybackStatus(status), '片库与播放 Cookie 已验证并安全保存');
        return true;
      }
    }

    const tvQrMatch = pathname.match(/^\/api\/player\/tv-auth\/sessions(?:\/([^/]+))?$/);
    if (tvQrMatch && request.method === 'POST') {
      if (user.role !== 'admin') {
        const error = new Error('只有管理员可以配置播放认证');
        error.statusCode = 403;
        throw error;
      }
      const result = tvQrMatch[1]
        ? await context.tvPlaybackClient.pollQrSession(decodeURIComponent(tvQrMatch[1]), user.username)
        : await context.tvPlaybackClient.createQrSession(user.username);
      sendSuccess(response, result);
      return true;
    }

    if ((pathname === '/api/player/sessions' || pathname === '/api/quark/resolve') && request.method === 'POST') {
      const body = await readRequestBody(request);
      const session = await context.quarkGateway.createPlaybackSession(body, user);
      const preferences = pathname === '/api/player/sessions' ? userData.playerPreferences?.get() : undefined;
      sendSuccess(response, preferences ? { ...session, preferences } : session);
      return true;
    }

    const prepareMatch = pathname.match(/^\/api\/player\/sessions\/([^/]+)\/episodes\/([^/]+)\/(prepare|compatible-audio)$/);
    if (prepareMatch && request.method === 'POST') {
      const sessionId = decodeURIComponent(prepareMatch[1]);
      const episodeFid = decodeURIComponent(prepareMatch[2]);
      const capabilities = await readRequestBody(request, 4 * 1024);
      const audioCompatibility = prepareMatch[3] === 'compatible-audio';
      const controller = audioCompatibility ? createProxyRequestController(request, response) : undefined;
      try {
        const playback = await context.quarkGateway.prepareEpisode(sessionId, episodeFid, user, userData.playbackCache, {
          nativeHls: capabilities?.nativeHls === true,
          deferLibrarySubtitles: capabilities?.deferLibrarySubtitles === true,
          audioCompatibility,
          signal: controller?.signal
        });
        sendSuccess(response, playback);
      } finally {
        controller?.cleanup();
      }
      return true;
    }

    const episodeSubtitlesMatch = pathname.match(/^\/api\/player\/sessions\/([^/]+)\/episodes\/([^/]+)\/subtitles$/);
    if (episodeSubtitlesMatch && request.method === 'GET') {
      const controller = createProxyRequestController(request, response);
      try {
        const subtitles = await context.quarkGateway.getLibraryEpisodeSubtitles(
          decodeURIComponent(episodeSubtitlesMatch[1]), decodeURIComponent(episodeSubtitlesMatch[2]), user, controller.signal
        );
        sendSuccess(response, subtitles);
      } finally { controller.cleanup(); }
      return true;
    }

    const reconnectMatch = pathname.match(/^\/api\/player\/sessions\/([^/]+)\/streams\/([^/]+)\/reconnect$/);
    if (reconnectMatch && request.method === 'POST') {
      const controller = createProxyRequestController(request, response);
      try {
        const source = await context.quarkGateway.refreshStreamSource(
          decodeURIComponent(reconnectMatch[1]), decodeURIComponent(reconnectMatch[2]), user,
          { requireDirect: true, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]) }
        );
        sendSuccess(response, { revision: source.resolvedAt });
      } finally {
        controller.cleanup();
      }
      return true;
    }

    const stereoMatch = pathname.match(/^\/api\/player\/sessions\/([^/]+)\/streams\/([^/]+)\/stereo$/);
    if (stereoMatch && request.method === 'POST') {
      const { source } = context.quarkGateway.getStreamSource(decodeURIComponent(stereoMatch[1]), decodeURIComponent(stereoMatch[2]), user);
      const upstreamUrl = source.upstreamUrl;
      const inspection = await context.quarkGateway.inspectAudio(source);
      const plan = inspection?.plan;
      const unchanged = source.upstreamUrl === upstreamUrl;
      const available = Boolean(plan && unchanged);
      if (available) source.stereoPlayback = { upstreamUrl, plan };
      sendSuccess(response, { available, nativeStereo: unchanged && inspection?.nativeStereo === true });
      return true;
    }
    const streamMatch = pathname.match(/^\/api\/player\/sessions\/([^/]+)\/streams\/([^/]+)$/);
    if (streamMatch && (request.method === 'GET' || request.method === 'HEAD')) {
      const sessionId = decodeURIComponent(streamMatch[1]);
      const sourceId = decodeURIComponent(streamMatch[2]);
      const { session, source } = context.quarkGateway.getStreamSource(sessionId, sourceId, user);
      const stereo = url.searchParams.get('audio') === 'stereo';
      const preparedStereo = source.stereoPlayback;
      if (stereo && !preparedStereo) {
        throw Object.assign(new Error('请重新打开当前剧集'), { statusCode: 409, code: 'STEREO_NOT_PREPARED' });
      }
      if (!stereo && (source.directOnly || source.delivery === 'direct') && url.searchParams.get('delivery') !== 'proxy') {
        const location = await context.quarkGateway.getDirectStreamUrl(sessionId, sourceId, user);
        if (location) {
          response.statusCode = 302;
          response.setHeader('Location', location);
          response.setHeader('Referrer-Policy', 'no-referrer');
          response.setHeader('Cache-Control', 'no-store');
          response.end();
          return true;
        }
      }
      const proxyRequest = createProxyRequestController(request, response);
      try {
        const refreshed = await fetchStreamWithRefresh({
          gateway: context.quarkGateway,
          sessionId,
          sourceId,
          source,
          range: request.headers.range,
          method: request.method,
          signal: proxyRequest.signal,
          user
        });
        const upstream = refreshed.upstream;
        const activeSource = refreshed.source;

        if (stereo && upstream.ok) {
          const original = preparedStereo.plan;
          const current = preparedStereo.upstreamUrl === activeSource.upstreamUrl
            ? original : (await context.quarkGateway.inspectAudio(activeSource))?.plan;
          if (!current || current.offsets.length !== original.offsets.length || current.offsets.some((offset, i) => offset !== original.offsets[i])
            || current.size !== original.size || current.revision !== original.revision) {
            await upstream.body?.cancel();
            throw Object.assign(new Error('播放文件已变化，请重新连接'), { statusCode: 409, code: 'PLAY_SOURCE_CHANGED' });
          }
          await pipeWebResponse(stereoResponse(upstream, current), response);
        } else if (isManifestResponse(upstream, activeSource.upstreamUrl, activeSource.isHls) && upstream.ok) {
          const manifest = await readWebResponseText(upstream);
          response.statusCode = upstream.status;
          response.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          response.setHeader('Cache-Control', 'no-store');
          response.end(rewriteHlsManifest(
            manifest,
            activeSource.upstreamUrl,
            session,
            context.quarkGateway,
            forwardedPrefix(request),
            activeSource.requestProfile,
            activeSource.requestCookie
          ));
        } else {
          await pipeWebResponse(upstream, response);
        }
      } finally {
        proxyRequest.cleanup();
      }
      return true;
    }

    const subtitleMatch = pathname.match(/^\/api\/player\/sessions\/([^/]+)\/subtitles\/([^/]+)$/);
    if (subtitleMatch && request.method === 'GET') {
      const controller = createProxyRequestController(request, response);
      try {
        const content = await context.quarkGateway.getSubtitleContent(decodeURIComponent(subtitleMatch[1]), decodeURIComponent(subtitleMatch[2]), user, { signal: controller.signal });
        response.statusCode = 200;
        response.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        response.setHeader('Cache-Control', 'private, no-store');
        response.end(content);
      } finally { controller.cleanup(); }
      return true;
    }

    const assetMatch = pathname.match(/^\/api\/player\/sessions\/([^/]+)\/assets\/([^/]+)$/);
    if (assetMatch && (request.method === 'GET' || request.method === 'HEAD')) {
      const sessionId = decodeURIComponent(assetMatch[1]);
      const assetId = decodeURIComponent(assetMatch[2]);
      const { session, asset } = context.quarkGateway.getAsset(sessionId, assetId, user);
      await proxyUpstream({
        request,
        response,
        gateway: context.quarkGateway,
        session,
        upstreamUrl: asset.upstreamUrl,
        requestProfile: asset.requestProfile,
        requestCookie: asset.requestCookie
      });
      return true;
    }

    sendJson(response, 404, { code: 'API_NOT_FOUND', message: '接口不存在' });
    return true;
  } catch (error) {
    if (error?.retryAfter) response.setHeader('Retry-After', String(error.retryAfter));
    sendError(response, error);
    return true;
  }
};
