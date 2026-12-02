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
    builder.onLoad({ filter: /.*/, namespace: 'controls' }, () => ({ contents: 'export default { render: () => null };' }));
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
