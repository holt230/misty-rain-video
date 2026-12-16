import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { compileScript, parse } from 'vue/compiler-sfc';

const dom = new JSDOM('<div id="app"></div>', { url: 'https://app.test/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'Element', 'HTMLElement', 'HTMLMediaElement', 'SVGElement', 'Node', 'localStorage', 'AbortController', 'AbortSignal'])
  globalThis[key] = dom.window[key];
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' });
window.matchMedia = () => ({ matches: false });
HTMLElement.prototype.scrollIntoView = () => {};
const { createApp, h } = await import('vue');
const parent = 'src/components/player';
const file = path.join(parent, 'QuarkEmbedPlayerModal.vue');
const code = compileScript(parse(await fs.readFile(file, 'utf8')).descriptor, { id: 'startup-test', inlineTemplate: true }).content;
await fs.mkdir('.local-runtime/tests', { recursive: true });
const directory = await fs.mkdtemp('.local-runtime/tests/playback-startup-');
const output = path.resolve(directory, 'player.mjs');
await build({
  stdin: { contents: code, loader: 'ts', resolveDir: path.resolve(parent) },
  outfile: output, bundle: true, format: 'esm', external: ['vue'],
  define: { 'import.meta.env.BASE_URL': '"/"' }, logLevel: 'silent',
  plugins: [{ name: 'stub-unrelated-controls', setup(builder) {
    builder.onResolve({ filter: /\.vue$/ }, args => ({ path: args.path, namespace: 'controls' }));
    builder.onLoad({ filter: /.*/, namespace: 'controls' }, args => ({
      contents: args.path.endsWith('/MobilePlaybackControls.vue')
        ? `import { h } from 'vue'; export default {
          props: ['expanded', 'rotation'], emits: ['fullscreen'],
          render() { return h('button', { 'data-test': 'orientation-toggle', 'data-rotation': this.rotation,
            onClick: () => this.$emit('fullscreen') }); }
        };`
        : 'export default { render: () => null };'
    }));
  } }]
});
const Player = (await import(pathToFileURL(output))).default;
test.after(async () => { dom.window.close(); await fs.rm(directory, { recursive: true, force: true }); });

test('iPhone pre-reads the selected direct stream without playing unverified audio, then reuses the prepared next episode', async t => {
  const episodes = [1, 2].map(n => ({ fid: 'e' + n, episodeNumber: n, episodeTitle: `第 ${n} 集`, fileName: `E${n}.mp4`, duration: 1500 }));
  const media = { id: 'series', quarkFid: 'folder', title: '测试剧', category: 'tv' };
  const stream = n => '/api/player/sessions/session/streams/s' + n;
  const prepared = n => ({
    episode: episodes[n - 1],
    sources: [{ id: 's' + n, label: '超高清', resolution: 'super', url: stream(n), mimeType: 'video/mp4', delivery: 'direct', isHls: false }],
    audioTracks: [], subtitles: [], subtitlesDeferred: true
  });
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  let metadata = 0, paused = true;
  const playCalls = [], sourceAssignments = [], calls = [];
  const proto = HTMLMediaElement.prototype;
  const source = Object.getOwnPropertyDescriptor(proto, 'src');
  const descriptors = Object.fromEntries(['src', 'readyState', 'paused'].map(key => [key, Object.getOwnPropertyDescriptor(proto, key)]));
  Object.defineProperties(proto, {
    src: { ...source, set(value) { sourceAssignments.push(value); metadata = 0; source.set.call(this, value); } },
    readyState: { configurable: true, get: () => metadata },
    paused: { configurable: true, get: () => paused }
  });
  t.mock.method(proto, 'load', () => { metadata = 0; });
  t.mock.method(proto, 'pause', () => { paused = true; });
  t.mock.method(proto, 'play', async function() { playCalls.push(this.getAttribute('src')); paused = false; });
  const ok = data => Response.json({ code: 0, data });
  let resolveStereo, resolveNext, resolveSubtitles;
  const firstStereo = new Promise(resolve => { resolveStereo = resolve; });
  const secondPrepare = new Promise(resolve => { resolveNext = resolve; });
  const firstSubtitles = new Promise(resolve => { resolveSubtitles = resolve; });
  let subtitleSignal;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const pathname = new URL(input, window.location.href).pathname;
    calls.push(pathname);
    if (pathname === '/api/official-progress') return ok({ works: [] });
    if (pathname === '/api/player/sessions') return ok({ sessionId: 'session', episodes });
    if (pathname.endsWith('/e1/prepare')) return ok(prepared(1));
    if (pathname.endsWith('/e2/prepare')) return secondPrepare;
    if (pathname.endsWith('/e1/subtitles')) { subtitleSignal = options.signal; return firstSubtitles; }
    if (pathname.endsWith('/e2/subtitles')) return ok([{ id: 'new', label: '第二集中文字幕', origin: 'sidecar', url: '/new.vtt' }]);
    if (pathname === stream(1) + '/stereo') return firstStereo;
    if (pathname === stream(2) + '/stereo') return ok({ available: true });
    if (pathname.endsWith('/compatible-audio')) return ok({ ...prepared(1), sources: [] });
    if (pathname === '/api/playback-history') return ok({});
    throw new Error('Unexpected request ' + pathname);
  });
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
  const app = createApp({ render: () => h(Player, { isOpen: true, media }) });
  app.mount('#app');
  const video = document.querySelector('video');
  const tracks = Object.assign(new window.EventTarget(), { length: 0 });
  Object.defineProperty(video, 'audioTracks', { value: tracks });
  try {
    await flush();
    assert.equal(video.getAttribute('src'), stream(1));
    assert.equal(video.preload, 'metadata');
    assert.deepEqual(playCalls, []);
    metadata = 4;
    resolveStereo(ok({ available: false }));
    await flush();
    assert.deepEqual(sourceAssignments, [stream(1)]);
    assert.deepEqual(playCalls, [stream(1)], `state=${video.readyState}; preload=${video.preload}; stage=${video.parentElement.textContent}; requests=${calls.join(',')}`);
    assert.equal(subtitleSignal, undefined);

    video.dispatchEvent(new window.Event('playing'));
    now += 2400;
    video.currentTime = 2.4;
    video.dispatchEvent(new window.Event('timeupdate'));
    await flush();
    assert.ok(subtitleSignal && !subtitleSignal.aborted);
    assert.equal(calls.filter(url => url.endsWith('/e2/prepare')).length, 1);
    resolveNext(ok(prepared(2)));
    await flush();
    assert.deepEqual(sourceAssignments, [stream(1)]);
    assert.ok(calls.includes(stream(2) + '/stereo'));
    document.querySelectorAll('.episode-item')[1].click();
    await flush();
    assert.equal(subtitleSignal.aborted, true);
    resolveSubtitles(ok([{ id: 'old', label: '上一集字幕', origin: 'sidecar', url: '/old.vtt' }]));
    assert.equal(calls.filter(url => url.endsWith('/e2/prepare')).length, 1);
    assert.equal(calls.filter(url => url === stream(2) + '/stereo').length, 1);
    assert.equal(video.getAttribute('src'), stream(2) + '?audio=stereo');
    metadata = 4;
    video.dispatchEvent(new window.Event('loadedmetadata'));
    await flush();
    assert.deepEqual(playCalls, [stream(1), stream(2) + '?audio=stereo']);
    assert.equal(video.querySelector('track'), null);
    video.dispatchEvent(new window.Event('playing'));
    await flush();
    assert.equal(video.querySelector('track')?.getAttribute('src'), '/new.vtt');
    assert.deepEqual(playCalls, [stream(1), stream(2) + '?audio=stereo']);
  } finally {
    app.unmount();
    Object.defineProperties(proto, descriptors);
  }
});

test('iPhone 原生 HLS 复用打开播放器时的目录请求，首播立即启动，续播和跳片头先定位', async t => {
  const proto = HTMLMediaElement.prototype;
  const episode = { fid: 'e1', episodeNumber: 1, episodeTitle: '第 1 集', fileName: 'E1.mp4', duration: 1500 };
  const media = { id: 'series', quarkFid: 'folder', title: '测试剧', category: 'anime' };
  const source = { id: 's', resolution: 'super', delivery: 'direct', isHls: true, url: '/api/player/sessions/pre/streams/s' };
  const requests = [], starts = [];
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(proto, 'canPlayType', () => 'maybe');
  t.mock.method(proto, 'load', () => {});
  t.mock.method(proto, 'pause', () => {});
  t.mock.method(proto, 'play', async function() { starts.push(this.currentTime); });
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return Response.json({ code: 0, data: { episode, sources: [source], audioTracks: [], subtitles: [] } });
  });
  for (const [position, skipIntroOutro, expected] of [[0, false, 0], [95, false, 95], [0, true, 35]]) {
    localStorage.clear();
    requests.length = starts.length = 0;
    const initialSession = { startedAt: now, pending: Promise.resolve({ sessionId: 'pre', episodes: [episode],
      preferences: { skipIntroOutro, introSeconds: 35, outroSeconds: 30, autoNext: false } }) };
    now += 500;
    const historyEntry = { episodeFid: 'e1', completed: false, position };
    const app = createApp({ render: () => h(Player, { isOpen: true, media, initialSession, historyEntry }) });
    app.mount('#app');
    try {
      const video = document.querySelector('video');
      Object.defineProperty(video, 'audioTracks', { value: Object.assign(new window.EventTarget(), { length: 0 }) });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(requests, ['/api/player/sessions/pre/episodes/e1/prepare']);
      assert.equal(video.getAttribute('src'), source.url, video.parentElement.textContent);
      assert.deepEqual(starts, expected ? [] : [0]);
      Object.defineProperties(video, { readyState: { value: 1 }, duration: { value: 1500 } });
      video.dispatchEvent(new window.Event('loadedmetadata'));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(starts, [expected]);
      now += expected ? 500 : 3500;
      video.dispatchEvent(new window.Event('playing'));
      document.querySelector('button[aria-controls="playback-settings"]').click();
      await new Promise(resolve => setImmediate(resolve));
      const timing = document.querySelector('.startup-timing');
      if (expected) assert.equal(timing, null);
      else assert.match(timing.textContent, /本次起播用时 4.0 秒.*打开片库 0.5 秒.*加载画面 3.5 秒/);
    } finally {
      app.unmount();
      localStorage.clear();
    }
  }
});

test('iPhone 4K 缓冲仍在增长时继续等，缓冲耗尽时静默续签，再次失败才走同画质中转', async t => {
  const episodes = [{ fid: 'e1', episodeNumber: 1, episodeTitle: '第 1 集', fileName: 'E1.mp4', duration: 2400 }];
  const media = { id: 'series', quarkFid: 'folder', title: '测试剧', category: 'tv' };
  let prepareRound = 0;
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  let bufferedUntil = 120, refreshSignal, replyToRefresh;
  let reconnectCount = 0;
  const makePrepared = round => ({
    episode: episodes[0],
    sources: [
      { id: `s4k-${round}`, label: '4K', resolution: '4k', width: 3840, height: 2160, url: `/api/player/sessions/session/streams/s4k-${round}`, proxyUrl: `/api/player/sessions/session/streams/s4k-${round}?delivery=proxy`, mimeType: 'application/vnd.apple.mpegurl', delivery: 'direct', isHls: true },
      { id: `s1080-${round}`, label: '超高清', resolution: 'super', width: 1920, height: 1080, url: `/api/player/sessions/session/streams/s1080-${round}`, proxyUrl: `/api/player/sessions/session/streams/s1080-${round}?delivery=proxy`, mimeType: 'application/vnd.apple.mpegurl', delivery: 'direct', isHls: true }
    ],
    audioTracks: [], subtitles: []
  });
  localStorage.setItem('misty_rain_player_quality', '4k');
  localStorage.setItem('misty_rain_player_delivery', 'direct');
  let metadata = 4, paused = true, currentError = null;
  const sourceAssignments = [];
  const proto = HTMLMediaElement.prototype;
  const srcDesc = Object.getOwnPropertyDescriptor(proto, 'src');
  const descriptors = Object.fromEntries(['src', 'readyState', 'paused', 'error', 'duration', 'buffered'].map(key => [key, Object.getOwnPropertyDescriptor(proto, key)]));
  Object.defineProperties(proto, {
    src: { ...srcDesc, set(value) { sourceAssignments.push(value); srcDesc.set.call(this, value); } },
    readyState: { configurable: true, get: () => metadata },
    paused: { configurable: true, get: () => paused },
    error: { configurable: true, get: () => currentError },
    buffered: { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => bufferedUntil }) },
    duration: { configurable: true, get: () => 2400 }
  });
  t.mock.method(proto, 'canPlayType', () => 'maybe');
  t.mock.method(proto, 'load', () => {});
  t.mock.method(proto, 'pause', () => { paused = true; });
  t.mock.method(proto, 'play', async () => { paused = false; });
  const ok = data => Response.json({ code: 0, data });
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const pathname = new URL(input, window.location.href).pathname;
    if (pathname === '/api/official-progress') return ok({ works: [] });
    if (pathname === '/api/player/sessions') return ok({ sessionId: 'session', episodes });
    if (pathname.endsWith('/e1/prepare')) return ok(makePrepared(++prepareRound));
    if (pathname.endsWith('/s4k-1/reconnect')) {
      reconnectCount++;
      refreshSignal = options.signal;
      return new Promise(resolve => { replyToRefresh = resolve; });
    }
    if (pathname === '/api/playback-history') return ok({});
    throw new Error('Unexpected request ' + pathname);
  });
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
  const prevMediaError = globalThis.MediaError;
  const windowSize = Object.fromEntries(['innerWidth', 'innerHeight'].map(key => [key, Object.getOwnPropertyDescriptor(window, key)]));
  Object.defineProperties(window, {
    innerWidth: { configurable: true, value: 402 },
    innerHeight: { configurable: true, value: 874 }
  });
  globalThis.MediaError = { MEDIA_ERR_NETWORK: 2, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 };
  const app = createApp({ render: () => h(Player, { isOpen: true, media }) });
  app.mount('#app');
  const video = document.querySelector('video');
  const tracks = Object.assign(new window.EventTarget(), { length: 0 });
  Object.defineProperty(video, 'audioTracks', { value: tracks });
  try {
    await flush();
    // 手动选 4K 直连后开始播放到 120 秒
    let fullscreenExits = 0;
    Object.defineProperties(video, {
      webkitDisplayingFullscreen: { value: true },
      webkitExitFullscreen: { value: () => { fullscreenExits++; } }
    });
    video.currentTime = 120;
    video.dispatchEvent(new window.Event('playing'));
    await flush();
    const orientation = document.querySelector('[data-test="orientation-toggle"]');
    const beforeRotate = video.getAttribute('src');
    orientation.click();
    await flush();
    assert.ok(document.querySelector('.player-backdrop.landscape-inline.rotated-player'));
    assert.equal(orientation.getAttribute('data-rotation'), '90');
    orientation.click();
    await flush();
    assert.equal(document.querySelector('.player-backdrop.rotated-player'), null);
    assert.equal(document.querySelector('video'), video);
    assert.equal(video.getAttribute('src'), beforeRotate);
    assert.equal(video.currentTime, 120);
    // 展开播放设置再点击 4K 画质按钮
    const settingsBtn = document.querySelector('button[aria-controls="playback-settings"]');
    assert.ok(settingsBtn, 'expected settings toggle');
    settingsBtn.click();
    await flush();
    const fourK = [...document.querySelectorAll('[aria-label="画质选择"] button')].find(btn => btn.textContent?.includes('4K'));
    assert.ok(fourK, 'expected 4K quality button');
    fourK.click();
    await flush();
    assert.equal(video.getAttribute('src'), '/api/player/sessions/session/streams/s4k-1');

    video.currentTime = 120;
    video.dispatchEvent(new window.Event('playing'));
    metadata = 2;
    now += 11_000;
    bufferedUntil = 121;
    video.dispatchEvent(new window.Event('canplay'));
    await flush();
    assert.equal(reconnectCount, 0, 'buffer growth must not restart the source');
    assert.equal(fullscreenExits, 0);

    // The buffered range is exhausted, and no new data has arrived.
    video.currentTime = 121;
    video.dispatchEvent(new window.Event('timeupdate'));
    now += 16_000;
    video.dispatchEvent(new window.Event('canplay'));
    await flush();
    assert.equal(reconnectCount, 1);
    assert.equal(video.getAttribute('src'), '/api/player/sessions/session/streams/s4k-1');
    assert.match(document.querySelector('.playback-starting-pill').textContent, /正在恢复播放/);
    // Native playback briefly recovers on its own while the request is pending.
    const first = replyToRefresh;
    const firstSignal = refreshSignal;
    video.currentTime = 122;
    bufferedUntil = 122;
    video.dispatchEvent(new window.Event('timeupdate'));
    assert.equal(firstSignal.aborted, true);
    first(ok({ revision: 1 }));
    await flush();
    assert.equal(sourceAssignments.at(-1), '/api/player/sessions/session/streams/s4k-1');

    currentError = { code: 2 };
    video.dispatchEvent(new window.Event('error'));
    video.dispatchEvent(new window.Event('error'));
    await flush();
    assert.equal(reconnectCount, 2, 'repeated media events share one refresh');
    assert.equal(document.querySelector('.error-state'), null);
    metadata = 4;
    replyToRefresh(ok({ revision: 2 }));
    await flush();
    assert.equal(prepareRound, 1);
    assert.equal(video.currentTime, 122);
    assert.equal(video.getAttribute('src'), '/api/player/sessions/session/streams/s4k-1?revision=2');
    assert.equal(document.querySelector('.error-state'), null);

    // 第二次 4K 直连又失败：自动切换同画质 4K 中转（proxyUrl），不降画质、不弹报错页。
    video.dispatchEvent(new window.Event('error'));
    await flush();
    assert.equal(video.getAttribute('src'), '/api/player/sessions/session/streams/s4k-1?delivery=proxy');
    assert.equal(localStorage.getItem('misty_rain_player_delivery'), 'direct');
    assert.equal(document.querySelector('.error-state'), null);
    assert.equal(fullscreenExits, 0);

    // 第三次连 4K 中转也失败：展示错误页，并且仍提供「换个画质试试」按钮。
    video.dispatchEvent(new window.Event('error'));
    await flush();
    assert.ok(document.querySelector('.error-state'));
    assert.equal(fullscreenExits, 1);
    assert.match(document.querySelector('.error-state').textContent, /换个画质试试/);
  } finally {
    globalThis.MediaError = prevMediaError;
    localStorage.clear();
    app.unmount();
    Object.defineProperties(window, windowSize);
    for (const [key, desc] of Object.entries(descriptors)) {
      if (desc) Object.defineProperty(proto, key, desc);
      else delete proto[key];
    }
  }
});
