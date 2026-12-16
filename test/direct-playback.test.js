import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { handleApiRequest } from '../server/api.js';
import { QuarkGateway } from '../server/quarkGateway.js';
import { TvPlaybackClient } from '../server/tvPlaybackClient.js';

const makeGateway = ({ format = 'mp4', download = true } = {}) => {
  const gateway = new QuarkGateway({
    credentialStore: { getCookie: () => 'private-cookie', getTvAuth: () => ({ refreshToken: 'private-token' }) },
    tvPlaybackClient: {
      getStreaming: async () => ({ video_list: [{ resolution: '4k', video_info: { url: `https://media.example.test/video.${format}`, format, width: 3840, height: 2160 } }] }),
      getDownload: async () => {
        if (!download) throw new Error('download denied');
        return { download_url: 'https://media.example.test/original.mkv', file_name: 'original.mkv' };
      }
    }
  });
  gateway.directPlaybackEnabled = true;
  gateway.sessions.set('session', {
    id: 'session', ownerUsername: 'admin', kind: 'drive', episodes: [{ fid: 'episode' }],
    sources: new Map(), assets: new Map(), assetIndex: new Map(), touchedAt: Date.now()
  });
  return gateway;
};

const responseSink = () => ({
  statusCode: 0, headersSent: false, headers: new Map(), body: '',
  setHeader(name, value) { this.headers.set(name.toLowerCase(), value); },
  end(body = '') { this.body = String(body); this.headersSent = true; }
});

const admin = { username: 'admin', role: 'admin', folder: 'admin' };
const api = async ({ gateway, url, method = 'GET', user = admin, tvPlaybackClient, body, userData = {} }) => {
  const response = responseSink();
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: { host: 'localhost' } });
  await handleApiRequest(request, response, {
    authService: { authenticate: () => user, assertSameOrigin() {} },
    userContext: () => userData, quarkGateway: gateway, tvPlaybackClient
  });
  return response;
};

test('播放会话携带当前用户的播放偏好，旧解析接口继续返回原结构', async () => {
  const session = { sessionId: 'session', title: '测试', episodes: [] };
  const preferences = { skipIntroOutro: true, autoNext: false, introSeconds: 42, outroSeconds: 0 };
  const options = {
    gateway: { async createPlaybackSession(body, user) {
      assert.equal(user.username, admin.username);
      assert.equal(body.quarkFid, 'owned-folder');
      return session;
    } },
    method: 'POST', body: { quarkFid: 'owned-folder' },
    userData: { playerPreferences: { get: () => preferences } }
  };
  const response = await api({ ...options, url: '/api/player/sessions' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body).data, { ...session, preferences });
  const legacy = await api({ ...options, url: '/api/quark/resolve' });
  assert.deepEqual(JSON.parse(legacy.body).data, session);
});

test('片库字幕目录与播放地址同时读取，返回直连和对应字幕', async t => {
  const gateway = makeGateway();
  Object.assign(gateway.sessions.get('session').episodes[0], { fileName: '第01集.mp4', parentFid: 'folder' });
  const original = gateway.tvPlaybackClient.getStreaming;
  let finishVideo, finishDirectory, directoryRequested = false;
  const videoPending = new Promise(resolve => { finishVideo = resolve; });
  const directoryPending = new Promise(resolve => { finishDirectory = resolve; });
  gateway.tvPlaybackClient.getStreaming = async fid => { await videoPending; return original(fid); };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).searchParams.get('pdir_fid'), 'folder');
    directoryRequested = true;
    await directoryPending;
    return Response.json({ code: 0, data: { list: [
      { fid: 'subtitle', file_name: '第01集.srt', file_type: 1 }
    ] } });
  });
  const prepared = gateway.prepareEpisode('session', 'episode');
  const overlaps = directoryRequested;
  finishVideo();
  finishDirectory();
  const result = await prepared;
  assert.equal(overlaps, true);
  assert.equal(result.sources[0].delivery, 'direct');
  assert.equal(result.subtitles[0].label, '第01集.srt');
  assert.equal(result.subtitles[0].origin, 'sidecar');
});

test('首次播放并行核对四个片库分类，完整确认归属后才读取剧集', async t => {
  const gateway = makeGateway();
  const user = { username: 'viewer', folder: 'viewer', role: 'user' };
  const dir = (fid, file_name) => ({ fid, file_name, file_type: 0 });
  const folders = {
    '0': [dir('root', '烟雨视频')],
    root: [dir('personal', 'viewer')],
    personal: [dir('tv', '电视剧'), dir('movie', '电影'), dir('variety', '综艺'), dir('anime', '动漫')],
    series: [{ fid: 'episode', file_name: '第01集.mp4', file_type: 1, size: 500000000 }]
  };
  const reads = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async url => {
    const fid = new URL(url).searchParams.get('pdir_fid');
    reads.push(fid);
    if (fid === 'tv') await pending;
    const list = folders[fid] ?? (fid === 'anime' ? [dir('series', '测试')] : []);
    return Response.json({ code: 0, data: { list } });
  });
  const opening = gateway.createPlaybackSession({ quarkFid: 'series' }, user);
  await new Promise(resolve => setImmediate(resolve));
  const concurrent = [...reads];
  release();
  const session = await opening;
  assert.deepEqual(concurrent, ['0', 'root', 'personal', 'tv', 'movie', 'variety', 'anime']);
  assert.equal(reads.at(-1), 'series');
  assert.equal(session.episodes[0].fid, 'episode');
  await assert.rejects(gateway.createPlaybackSession({ quarkFid: 'private' }, user), { code: 'MEDIA_FOLDER_FORBIDDEN' });
  assert.ok(!reads.includes('private'));
});

test('TV MP4 优先直连，公开数据不包含上游地址或网盘凭证', async () => {
  const gateway = makeGateway();
  const result = await gateway.prepareEpisode('session', 'episode');
  assert.equal(result.sources[0].delivery, 'direct');
  assert.equal(result.sources[0].isHls, false);
  assert.ok(result.sources[0].url.startsWith('/api/player/sessions/session/streams/'));
  assert.equal(result.sources[0].proxyUrl, `${result.sources[0].url}?delivery=proxy`);
  assert.doesNotMatch(JSON.stringify(result), /private-cookie|private-token|media\.example|upstreamUrl|requestCookie/);
});

test('片库字幕慢时仍立即返回直连地址，后取字幕沿用同一播放会话权限', async t => {
  const gateway = makeGateway();
  Object.assign(gateway.sessions.get('session').episodes[0], { fileName: '第01集.mp4', parentFid: 'folder' });
  let releaseDirectory;
  const pending = new Promise(resolve => { releaseDirectory = resolve; });
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).searchParams.get('pdir_fid'), 'folder');
    reads += 1;
    return pending;
  });
  const base = '/api/player/sessions/session/episodes/episode';
  const failed = await api({ gateway, url: base + '/subtitles', user: { username: 'other', role: 'user' } });
  assert.equal(failed.statusCode, 403);
  assert.equal(reads, 0);
  const prepared = await api({
    gateway, url: base + '/prepare', method: 'POST', body: { nativeHls: true, deferLibrarySubtitles: true }
  });
  const { sources, subtitlesDeferred, subtitles } = JSON.parse(prepared.body).data;
  assert.equal(subtitlesDeferred, true);
  assert.equal(reads, 0);
  assert.deepEqual(subtitles, []);
  const subtitlesRequest = api({ gateway, url: base + '/subtitles' });
  assert.equal(reads, 1);
  assert.equal((await api({ gateway, url: sources[0].url })).statusCode, 302);
  releaseDirectory(Response.json({ code: 0, data: { list: [
    { fid: 'subtitle', file_name: '第01集.srt', file_type: 1 }
  ] } }));
  const response = await subtitlesRequest;
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const [track] = JSON.parse(response.body).data;
  assert.equal(track.label, '第01集.srt');
  assert.equal(track.origin, 'sidecar');
  assert.match(track.url, /^\/api\/player\/sessions\/session\/subtitles\//);
});

test('播放准备按来源返回内嵌音轨，只标记 Dolby Vision Profile 5 的 H.264 转码', async () => {
  const gateway = makeGateway();
  const tracks = [
    { index: '1', codec_name: 'aac', channels: '6', lang: 'und' },
    { index: '2', codec_name: 'aac', channel_layout: 'stereo', lang: 'und' }
  ];
  let profile = 5;
  gateway.tvPlaybackClient.getStreaming = async () => ({ video_list: [
    { resolution: 'super', video_info: { url: 'https://media.example.test/multi.mp4', codec: 'h264', streams: { audio_stream_list: tracks } } },
    { resolution: 'high', video_info: { url: 'https://media.example.test/stereo.mp4', codec: 'avc1.640028', audio: { channels: 2, codec: 'aac' } } },
    { resolution: 'dolby_vision', video_info: { url: 'https://media.example.test/video.mkv', codec: 'hevc', dolby_vision: { profile } } }
  ] });
  const result = await gateway.prepareEpisode('session', 'episode');
  const source = resolution => result.sources.find(item => item.resolution === resolution);
  assert.deepEqual(source('super').audioTracks.map(track => [track.id, track.codec, track.channels]), [
    ['1', 'aac', '6'], ['2', 'aac', 'stereo']
  ]);
  assert.deepEqual(source('high').audioTracks.map(track => track.channels), ['2']);
  assert.equal(source('super').colorCompatibilityRisk, true);
  assert.equal(source('high').colorCompatibilityRisk, true);
  assert.equal(source('dolby_vision').colorCompatibilityRisk, undefined);
  assert.deepEqual(result.audioTracks, []);
  profile = 8;
  const hdr = await gateway.prepareEpisode('session', 'episode');
  assert.ok(hdr.sources.every(item => !item.colorCompatibilityRisk));
});

test('直连 GET 和 HEAD 只返回 302，不请求或转发媒体内容', async () => {
  const gateway = makeGateway();
  const result = await gateway.prepareEpisode('session', 'episode');
  gateway.fetchMedia = () => { throw new Error('must not proxy'); };
  for (const method of ['GET', 'HEAD']) {
    const response = await api({ gateway, url: result.sources[0].url, method });
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.get('location'), 'https://media.example.test/video.mp4');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.body, '');
  }
});

test('其他用户无法通过直连端点获取上游地址', async () => {
  const gateway = makeGateway();
  const result = await gateway.prepareEpisode('session', 'episode');
  const response = await api({ gateway, url: result.sources[0].url, user: { username: 'other', folder: 'other', role: 'user' } });
  assert.equal(response.statusCode, 403);
  assert.equal(response.headers.has('location'), false);
});

test('非 HTTPS 或本机上游地址不能作为直连目标', async () => {
  const gateway = makeGateway();
  const result = await gateway.prepareEpisode('session', 'episode');
  const { source } = gateway.getStreamSource('session', result.sources[0].id);
  for (const url of ['http://media.example.test/video.mp4', 'https://127.0.0.1/video.mp4']) {
    source.upstreamUrl = url;
    const response = await api({ gateway, url: result.sources[0].url });
    assert.equal(response.statusCode, 502);
    assert.equal(response.headers.has('location'), false);
  }
});

test('较旧的直连地址重新解析后再签发', async () => {
  const gateway = makeGateway();
  const result = await gateway.prepareEpisode('session', 'episode');
  const { source } = gateway.getStreamSource('session', result.sources[0].id);
  source.resolvedAt = Date.now() - 11 * 60 * 1000;
  gateway.tvPlaybackClient.getStreaming = async () => ({ video_list: [{ resolution: '4k', video_info: { url: 'https://media.example.test/fresh.mp4', format: 'mp4' } }] });
  assert.equal(await gateway.getDirectStreamUrl('session', source.id), 'https://media.example.test/fresh.mp4');
});

test('未声明原生 HLS 的设备保留中转，并单独提供原文件选项', async () => {
  const gateway = makeGateway({ format: 'm3u8' });
  const result = await gateway.prepareEpisode('session', 'episode');
  assert.equal(result.sources[0].isHls, true);
  assert.equal(result.sources[0].delivery, 'proxy');
  const original = result.sources.find(source => source.resolution === 'original');
  assert.equal(original.delivery, 'direct');
  assert.equal(original.mimeType, 'video/x-matroska');
  assert.equal(await gateway.getDirectStreamUrl('session', result.sources[0].id), null);
});

test('原生 HLS 能力经 API 传递，清单入口只返回 302，服务器不下载分片', async () => {
  const gateway = makeGateway({ format: 'm3u8' });
  gateway.tvPlaybackClient.getDownload = () => { throw new Error('native HLS should not request original'); };
  const prepared = await api({ gateway, method: 'POST', url: '/api/player/sessions/session/episodes/episode/prepare', body: { nativeHls: true } });
  assert.equal(prepared.statusCode, 200, prepared.body);
  const sources = JSON.parse(prepared.body).data.sources;
  assert.equal(sources.length, 1);
  assert.equal(sources[0].isHls, true);
  assert.equal(sources[0].delivery, 'direct');
  assert.equal(sources[0].proxyUrl, `${sources[0].url}?delivery=proxy`);
  gateway.fetchMedia = () => { throw new Error('direct HLS must not fetch media'); };
  for (const method of ['GET', 'HEAD']) {
    const response = await api({ gateway, method, url: sources[0].url });
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.get('location'), 'https://media.example.test/video.m3u8');
    assert.equal(response.body, '');
  }
});

test('直连续签只更新同画质同格式，保持其他画质及会话凭证不变', async () => {
  const gateway = makeGateway({ format: 'm3u8' });
  const playData = (resolution, format, revision) => ({
    video_list: [{ resolution, video_info: { url: `https://media.example.test/${revision}.${format}`, format } }]
  });
  gateway.tvPlaybackClient.getStreaming = async () => ({
    video_list: [...playData('4k', 'm3u8', 'old').video_list, ...playData('super', 'm3u8', 'other').video_list]
  });
  const prepared = await gateway.prepareEpisode('session', 'episode', admin, undefined, { nativeHls: true });
  const [source, other] = prepared.sources;
  const reconnect = user => api({ gateway, method: 'POST', url: source.url + '/reconnect', user });
  gateway.fetchMedia = () => { throw new Error('reconnect must not read any media bytes'); };
  gateway.tvPlaybackClient.getStreaming = async () => playData('4k', 'm3u8', 'fresh');
  assert.equal((await reconnect({ username: 'other', folder: 'other', role: 'user' })).statusCode, 403);
  const response = await reconnect(admin);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(Object.keys(JSON.parse(response.body).data), ['revision']);
  assert.equal(await gateway.getDirectStreamUrl('session', source.id), 'https://media.example.test/fresh.m3u8');
  assert.equal(await gateway.getDirectStreamUrl('session', other.id), 'https://media.example.test/other.m3u8');
  for (const bad of [playData('4k', 'm3u8', 'fresh'), playData('super', 'm3u8', 'lower'), playData('4k', 'mp4', 'other-format')]) {
    gateway.tvPlaybackClient.getStreaming = async () => bad;
    assert.equal((await reconnect(admin)).statusCode, 409);
    assert.equal(await gateway.getDirectStreamUrl('session', source.id), 'https://media.example.test/fresh.m3u8');
  }
});

test('旧客户端和非布尔能力值不能意外启用 HLS 直连', async () => {
  for (const body of [undefined, { nativeHls: 'true' }, { nativeHls: false }]) {
    const gateway = makeGateway({ format: 'm3u8' });
    const response = await api({ gateway, method: 'POST', url: '/api/player/sessions/session/episodes/episode/prepare', body });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(JSON.parse(response.body).data.sources[0].delivery, 'proxy');
  }
});

test('用户明确切换兼容播放后才改写 HLS 清单并中转，仍校验会话所属用户', async () => {
  const gateway = makeGateway({ format: 'm3u8' });
  const result = await gateway.prepareEpisode('session', 'episode', admin, undefined, { nativeHls: true });
  gateway.fetchMedia = async () => new Response('#EXTM3U\n#EXTINF:4,\nsegment.ts\n', { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  const response = await api({ gateway, url: result.sources[0].proxyUrl });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.has('location'), false);
  assert.match(response.body, /\/api\/player\/sessions\/session\/assets\//);
  const denied = await api({ gateway, url: result.sources[0].proxyUrl, user: { username: 'other', folder: 'other', role: 'user' } });
  assert.equal(denied.statusCode, 403);
});

test('HLS 地址刷新后保留客户端的原生直连能力', async () => {
  const gateway = makeGateway({ format: 'm3u8' });
  const result = await gateway.prepareEpisode('session', 'episode', admin, undefined, { nativeHls: true });
  const { source } = gateway.getStreamSource('session', result.sources[0].id);
  source.resolvedAt = Date.now() - 11 * 60 * 1000;
  gateway.tvPlaybackClient.getStreaming = async () => ({ video_list: [{ resolution: '4k', video_info: { url: 'https://media.example.test/fresh.m3u8', format: 'm3u8' } }] });
  assert.equal(await gateway.getDirectStreamUrl('session', source.id), 'https://media.example.test/fresh.m3u8');
  assert.equal(source.delivery, 'direct');
  assert.equal(source.nativeHls, true);
});

test('直连源刷新失败回退网页源时不静默中转，重复请求也不能绕过', async () => {
  const gateway = makeGateway();
  const result = await gateway.prepareEpisode('session', 'episode');
  const { source } = gateway.getStreamSource('session', result.sources[0].id);
  source.resolvedAt = Date.now() - 11 * 60 * 1000;
  gateway.tvPlaybackClient.getStreaming = async () => { throw new Error('TV unavailable'); };
  const originalFetch = globalThis.fetch;
  let mediaFetches = 0;
  globalThis.fetch = async () => Response.json({ code: 0, data: { video_list: [{ resolution: '4k', video_info: { url: 'https://media.example.test/web.m3u8', format: 'm3u8' } }] } });
  gateway.fetchMedia = async () => {
    mediaFetches += 1;
    return new Response('#EXTM3U\nsegment.ts\n', { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  };
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await api({ gateway, url: result.sources[0].url });
      assert.equal(response.statusCode, 409);
      assert.equal(JSON.parse(response.body).code, 'DIRECT_SOURCE_UNAVAILABLE');
    }
    assert.equal(mediaFetches, 0);
    const compatible = await api({ gateway, url: `${result.sources[0].url}?delivery=proxy` });
    assert.equal(compatible.statusCode, 200);
    assert.equal(mediaFetches, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('没有原文件下载权限时仍保留 HLS 播放源', async () => {
  const gateway = makeGateway({ format: 'm3u8', download: false });
  const result = await gateway.prepareEpisode('session', 'episode');
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].delivery, 'proxy');
});

test('TV MKV 保留真实媒体类型供原生播放，不冒充 MP4', async () => {
  const gateway = makeGateway({ format: 'mkv' });
  const result = await gateway.prepareEpisode('session', 'episode');
  assert.equal(result.sources[0].delivery, 'direct');
  assert.equal(result.sources[0].mimeType, 'video/x-matroska');
});

test('TV 失效时回退网页源且继续代理，绝不把 Cookie 地址当成直链', async () => {
  const gateway = makeGateway();
  gateway.tvPlaybackClient.getStreaming = async () => { throw new Error('TV expired'); };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ code: 0, data: { video_list: [{ resolution: 'super', video_info: { url: 'https://media.example.test/web.mp4', format: 'mp4' } }] } });
  try {
    const result = await gateway.prepareEpisode('session', 'episode');
    assert.equal(result.sources[0].delivery, 'proxy');
  } finally { globalThis.fetch = originalFetch; }
});

test('单集兼容音频只返回已确认的网页立体声来源，保留直连且刷新仍使用网页来源', async t => {
  const gateway = makeGateway();
  const request = (action, user = admin) => api({
    gateway, method: 'POST', url: '/api/player/sessions/session/episodes/episode/' + action, body: { nativeHls: true }, user
  });
  assert.equal((await request('compatible-audio')).statusCode, 409);
  const normal = JSON.parse((await request('prepare')).body).data.sources[0];
  assert.equal(normal.delivery, 'direct');
  assert.equal((await request('compatible-audio', { username: 'other', role: 'user' })).statusCode, 403);

  const audio = [
    { index: '1', codec_name: 'aac', channels: '6' },
    { index: '2', codec_name: 'aac', channels: '2' }
  ];
  let version = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0, data: { video_list: [
    { resolution: 'super', video_info: {
      url: `https://media.example.test/web.mp4?v=${++version}`, format: 'mp4', codec: 'h264',
      streams: { audio_stream_list: audio }
    } },
    { resolution: 'high', video_info: {
      url: 'https://media.example.test/missing-track.mp4', format: 'mp4', audio: { codec: 'aac', channels: 6 }
    } }
  ] } }));
  const compat = await request('compatible-audio');
  assert.equal(compat.statusCode, 200);
  const data = JSON.parse(compat.body).data;
  assert.equal(data.transferred, false);
  assert.equal(data.sources.length, 1);
  const [stereo] = data.sources;
  assert.equal(stereo.audioCompatibility, true);
  assert.equal(stereo.delivery, 'proxy');
  assert.deepEqual(stereo.audioTracks.map(item => item.channels), ['6', '2']);
  assert.equal(JSON.parse((await request('compatible-audio')).body).data.sources[0].id, stereo.id);
  assert.equal(await gateway.getDirectStreamUrl('session', normal.id, admin), 'https://media.example.test/video.mp4');
  const renewed = await gateway.refreshStreamSource('session', stereo.id, admin);
  assert.equal(renewed.requestProfile, 'web');
  assert.match(renewed.upstreamUrl, /web\.mp4\?v=3$/);
  audio.pop();
  const unavailable = await request('compatible-audio');
  assert.equal(unavailable.statusCode, 422);
  assert.equal(JSON.parse(unavailable.body).code, 'QUARK_STEREO_UNAVAILABLE');
  assert.ok(await gateway.getDirectStreamUrl('session', normal.id, admin));
});

test('强制代理模式不会优先使用 TV 或返回直连来源', async () => {
  const gateway = makeGateway();
  gateway.directPlaybackEnabled = false;
  gateway.tvPlaybackClient.getStreaming = async () => { throw new Error('must use web first'); };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ code: 0, data: { video_list: [{ resolution: 'super', video_info: { url: 'https://media.example.test/web.mp4', format: 'mp4' } }] } });
  try {
    const result = await gateway.prepareEpisode('session', 'episode');
    assert.equal(result.sources[0].delivery, 'proxy');
  } finally { globalThis.fetch = originalFetch; }
});

test('只有管理员可以创建与确认 TV 认证会话', async () => {
  for (const url of ['/api/player/tv-auth/sessions', '/api/player/tv-auth/sessions/qr']) {
    const response = await api({ url, method: 'POST', user: { username: 'user', role: 'user' }, tvPlaybackClient: {} });
    assert.equal(response.statusCode, 403);
  }
  const calls = [];
  const tvPlaybackClient = {
    createQrSession: async owner => { calls.push(['create', owner]); return { sessionId: 'qr' }; },
    pollQrSession: async (id, owner) => { calls.push(['poll', id, owner]); return { state: 'pending' }; }
  };
  await api({ url: '/api/player/tv-auth/sessions', method: 'POST', tvPlaybackClient });
  await api({ url: '/api/player/tv-auth/sessions/qr', method: 'POST', tvPlaybackClient });
  assert.deepEqual(calls, [['create', 'admin'], ['poll', 'qr', 'admin']]);
});

test('TV 二维码会话绑定管理员，过期会话不能兑换令牌', async () => {
  const client = new TvPlaybackClient({});
  client.authSessions.set('qr', { ownerUsername: 'admin', createdAt: Date.now() });
  await assert.rejects(client.pollQrSession('qr', 'other'), error => error.code === 'TV_QR_FORBIDDEN');
  client.authSessions.get('qr').createdAt -= 6 * 60 * 1000;
  assert.deepEqual(await client.pollQrSession('qr', 'admin'), { state: 'expired' });
});
