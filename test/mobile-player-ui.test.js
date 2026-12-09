import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { parse, compileScript } from 'vue/compiler-sfc';
import { build } from 'esbuild';

const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'Element', 'HTMLElement', 'SVGElement', 'Node']) globalThis[key] = dom.window[key];
globalThis.localStorage = dom.window.localStorage;
const { createApp, nextTick, reactive, markRaw, h } = await import('vue');
fs.mkdirSync('.local-runtime/tests', { recursive: true });
const folder = fs.mkdtempSync('.local-runtime/tests/mobile-player-');
const file = 'src/components/player/MobilePlaybackControls.vue';
const compiled = compileScript(parse(fs.readFileSync(file, 'utf8')).descriptor, { id: 'mobile-player-test', inlineTemplate: true });
const output = path.resolve(folder, 'controls.mjs');
await build({ stdin: { contents: compiled.content, loader: 'ts', resolveDir: path.resolve('src/components/player') }, outfile: output, bundle: true, format: 'esm', external: ['vue'], logLevel: 'silent' });
const Controls = (await import(pathToFileURL(output))).default;
const layoutOutput = path.resolve(folder, 'landscape.mjs');
await build({ entryPoints: ['src/composables/useMobileLandscape.ts'], outfile: layoutOutput, bundle: true, format: 'esm', external: ['vue'], logLevel: 'silent' });
const { useMobileLandscape } = await import(pathToFileURL(layoutOutput));
const chromeOutput = path.resolve(folder, 'chrome.mjs');
await build({ entryPoints: ['src/composables/usePlaybackChrome.ts'], outfile: chromeOutput, bundle: true, format: 'esm', external: ['vue'], logLevel: 'silent' });
const { usePlaybackChrome } = await import(pathToFileURL(chromeOutput));
const button = label => document.querySelector(`button[aria-label="${label}"]`);
const event = name => new dom.window.Event(name);

function video() {
  const element = document.createElement('video');
  let paused = true;
  Object.defineProperty(element, 'paused', { get: () => paused });
  Object.defineProperty(element, 'duration', { configurable: true, value: 120 });
  element.play = async () => { paused = false; element.dispatchEvent(event('play')); };
  element.pause = () => { paused = true; element.dispatchEvent(event('pause')); };
  const tracks = [{ kind: 'subtitles', label: '中文', mode: 'showing' }, { kind: 'metadata', mode: 'hidden' }];
  const events = new dom.window.EventTarget();
  tracks.addEventListener = events.addEventListener.bind(events);
  tracks.removeEventListener = events.removeEventListener.bind(events);
  Object.defineProperty(element, 'textTracks', { value: tracks });
  return element;
}
function mount() {
  document.body.innerHTML = '<div class="video-stage"><div id="mount"></div></div>';
  const media = video(); media.tabIndex = 0; document.querySelector('.video-stage').appendChild(media);
  const props = reactive({ video: markRaw(media), expanded: false, danmakuEnabled: false });
  let toggles = 0;
  const app = createApp({ render: () => h(Controls, { ...props, onFullscreen: () => { toggles++; props.expanded = !props.expanded; }, onDanmaku: () => { props.danmakuEnabled = !props.danmakuEnabled; } }) });
  app.mount('#mount');
  return { app, props, media, get toggles() { return toggles; } };
}

test('video loading hides the center controls but keeps the player mounted', async () => {
  const view = mount();
  try {
    view.props.loading = true;
    await nextTick();
    assert.equal(document.querySelector('.playback-actions'), null);
    view.props.loading = false;
    await nextTick();
    assert.ok(document.querySelector('.playback-actions'));
    assert.equal(document.querySelector('video'), view.media);
  } finally { view.app.unmount(); }
});

test('seek bar shows separate buffered ranges and clears them when the stream is unloaded', async () => {
  const view = mount();
  try {
    const slider = document.querySelector('.seek-slider');
    Object.defineProperty(view.media, 'buffered', { value: {
      length: 2,
      start: index => [0, 60][index],
      end: index => [24, 84][index]
    } });
    view.media.currentTime = 12;
    view.media.dispatchEvent(event('progress'));
    await nextTick();
    assert.equal(slider.style.getPropertyValue('--played'), '10%');
    const ranges = slider.style.getPropertyValue('--seek-buffered');
    assert.match(ranges, /var\(--seek-buffer-color\) 0\.000% 20\.000%, transparent 20\.000%/);
    assert.match(ranges, /transparent 50\.000%, var\(--seek-buffer-color\) 50\.000% 70\.000%/);
    view.media.dispatchEvent(event('emptied'));
    await nextTick();
    assert.equal(slider.style.getPropertyValue('--seek-buffered'), '');
  } finally { view.app.unmount(); }
});

test('mobile controls play, pause, seek without time updates overriding a drag, and toggle one fullscreen entry', async () => {
  const view = mount();
  try {
    button('播放').click(); await nextTick(); assert.equal(view.media.paused, false);
    button('暂停').click(); await nextTick(); assert.equal(view.media.paused, true);
    const range = document.querySelector('input');
    range.value = '65'; range.dispatchEvent(event('input')); await nextTick();
    view.media.currentTime = 10; view.media.dispatchEvent(event('timeupdate')); await nextTick();
    assert.equal(range.value, '65');
    range.dispatchEvent(event('change')); await nextTick(); assert.equal(view.media.currentTime, 65);
    range.value = '80'; range.dispatchEvent(event('input')); await nextTick();
    range.dispatchEvent(event('pointercancel')); await nextTick(); assert.equal(range.value, '65');
    button('横屏播放').click(); await nextTick(); assert.ok(button('返回竖屏'));
    button('弹幕').click(); await nextTick(); assert.equal(button('弹幕').getAttribute('aria-checked'), 'true');
    button('返回竖屏').click(); await nextTick(); assert.equal(view.toggles, 2);
    assert.equal(button('弹幕'), null); assert.equal(view.props.danmakuEnabled, true);
    assert.ok(button('横屏播放'));
  } finally { view.app.unmount(); }
});
test('subtitle selection leaves metadata tracks alone; mute can restore zero volume', async () => {
  const view = mount();
  try {
    const select = document.querySelector('select');
    select.value = 'off'; select.dispatchEvent(event('change')); await nextTick();
    assert.equal(view.media.textTracks[0].mode, 'disabled');
    assert.equal(view.media.textTracks[1].mode, 'hidden');
    select.value = 'native:0'; select.dispatchEvent(event('change')); await nextTick();
    assert.equal(view.media.textTracks[0].mode, 'showing');
    view.media.volume = 0; view.media.dispatchEvent(event('volumechange')); await nextTick();
    button('取消静音').click(); await nextTick();
    assert.equal(view.media.volume, 1); assert.equal(view.media.muted, false);
  } finally { view.app.unmount(); }
});
test('ten-second buttons seek immediately, preserve pause and speed, clamp boundaries and cancel pending scrubs', async () => {
  const view = mount();
  try {
    view.media.currentTime = 40;
    button('快进10秒').click(); await nextTick();
    assert.equal(view.media.currentTime, 50); assert.equal(view.media.paused, true);
    assert.equal(document.querySelector('.seek-slider').value, '50');
    assert.match(document.querySelector('[role="status"]').textContent, /快进 10 秒/);
    button('快退10秒').click(); assert.equal(view.media.currentTime, 40);
    await view.media.play(); view.media.playbackRate = 1.5;
    button('快进10秒').click(); assert.equal(view.media.currentTime, 50); assert.equal(view.media.paused, false); assert.equal(view.media.playbackRate, 1.5);
    const slider = document.querySelector('.seek-slider');
    slider.value = '90'; slider.dispatchEvent(event('input'));
    button('快进10秒').click(); slider.dispatchEvent(event('change'));
    assert.equal(view.media.currentTime, 60);
    view.media.currentTime = 117; button('快进10秒').click(); assert.equal(view.media.currentTime, 120);
    button('快进10秒').click(); await nextTick(); assert.match(document.querySelector('[role="status"]').textContent, /片尾/);
    view.media.currentTime = 3; button('快退10秒').click(); assert.equal(view.media.currentTime, 0);
    button('快退10秒').click(); await nextTick(); assert.match(document.querySelector('[role="status"]').textContent, /片头/);
  } finally { view.app.unmount(); }
});
test('skip buttons are disabled without metadata and hidden while locked, then work after unlocking', async () => {
  const view = mount();
  try {
    Object.defineProperty(view.media, 'duration', { configurable: true, value: NaN });
    view.media.dispatchEvent(event('durationchange')); await nextTick();
    assert.equal(button('快进10秒').disabled, true); assert.equal(button('快退10秒').disabled, true);
    button('快进10秒').click(); assert.equal(view.media.currentTime, 0);
    Object.defineProperty(view.media, 'duration', { configurable: true, value: 120 });
    view.media.dispatchEvent(event('loadedmetadata')); await nextTick();
    assert.equal(button('快进10秒').disabled, false);
    view.props.expanded = true; await nextTick(); button('锁定播放控制').click(); await nextTick();
    assert.equal(button('快进10秒'), null); assert.equal(button('快退10秒'), null);
    view.media.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    assert.equal(view.media.currentTime, 0);
    button('解锁播放控制').click(); await nextTick(); button('快进10秒').click(); assert.equal(view.media.currentTime, 10);
  } finally { view.app.unmount(); }
});

test('expanded swipes adjust the originating side without seeking or toggling playback, and unexpanded or locked controls ignore them', async () => {
  const userAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)' });
  const view = mount();
  const brightness = [];
  view.props.onBrightness = level => brightness.push(level);
  view.media.getBoundingClientRect = () => ({ left: 0, width: 850, height: 400 });
  const swipe = (x, fromY, toY, toX = x) => {
    for (const [type, clientX, clientY] of [['pointerdown', x, fromY], ['pointermove', toX, toY], ['pointerup', toX, toY], ['pointerleave', toX, toY]]) {
      view.media.dispatchEvent(Object.assign(new dom.window.Event(type, { cancelable: true }), { pointerType: 'touch', pointerId: 7, clientX, clientY }));
    }
  };
  try {
    view.props.title = '测试剧'; view.props.episodeTitle = '第 2 集 · 重逢';
    await nextTick();
    await view.media.play(); view.media.currentTime = 60;
    swipe(120, 180, 240); await nextTick(); assert.deepEqual(brightness, []);
    view.props.expanded = true; await nextTick();
    assert.equal(document.querySelector('.playing-title small').textContent, '第 2 集 · 重逢');
    swipe(120, 180, 240); await nextTick();
    assert.ok(brightness[0] < 1 && brightness[0] >= 0.2); assert.match(document.querySelector('.gesture-feedback').textContent, /亮度/);
    swipe(700, 180, 240); await nextTick();
    assert.ok(view.media.volume < 1); assert.match(document.querySelector('.gesture-feedback').textContent, /音量/);
    assert.equal(view.media.currentTime, 60); assert.equal(view.media.paused, false);
    const initialVolume = view.media.volume;
    swipe(700, 200, 170); await nextTick();
    const volume = view.media.volume;
    assert.ok(volume > initialVolume && volume < 1);
    swipe(700, 180, 180, 790); await nextTick(); assert.equal(view.media.volume, volume);
    Object.defineProperty(view.media, 'volume', { get: () => 1, set: () => {} });
    swipe(700, 180, 255); await nextTick();
    assert.match(document.querySelector('.gesture-feedback').textContent, /音量由系统控制.*控制中心/);
    assert.equal(view.media.muted, false);
    view.media.muted = true; view.media.dispatchEvent(event('volumechange'));
    swipe(700, 230, 140); await nextTick();
    assert.match(document.querySelector('.gesture-feedback').textContent, /视频已静音/);
    assert.equal(view.media.muted, true);
    button('锁定播放控制').click(); await nextTick();
    swipe(120, 180, 70); await nextTick(); assert.equal(brightness.length, 1);
    assert.equal(document.querySelector('.gesture-feedback'), null);
  } finally {
    view.app.unmount();
    if (userAgent) Object.defineProperty(navigator, 'userAgent', userAgent);
    else delete navigator.userAgent;
  }
});
test('playing fades controls, tapping the video reveals them, and pausing keeps controls visible', async () => {
  const originalTimeout = globalThis.setTimeout;
  let hide;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay === 3500) { hide = callback; return 0; }
    return originalTimeout(callback, delay, ...args);
  };
  const view = mount();
  try {
    button('播放').click(); await nextTick();
    assert.equal(typeof hide, 'function'); hide(); await nextTick();
    assert.ok(document.querySelector('.mobile-controls').classList.contains('concealed'));
    view.media.dispatchEvent(event('click')); await nextTick();
    assert.ok(!document.querySelector('.mobile-controls').classList.contains('concealed'));
    hide = null; button('暂停').click(); await nextTick();
    assert.equal(hide, null);
    assert.ok(!document.querySelector('.mobile-controls').classList.contains('concealed'));
  } finally { view.app.unmount(); globalThis.setTimeout = originalTimeout; }
});
test('play rejection is visible and replaced video no longer controls the UI', async () => {
  const view = mount();
  try {
    view.media.play = async () => { throw new Error('blocked'); };
    button('播放').click(); await nextTick(); await nextTick();
    assert.match(document.querySelector('[role="status"]').textContent, /未能开始播放/);
    const replacement = video(); replacement.currentTime = 20;
    view.props.video = markRaw(replacement); await nextTick();
    view.media.currentTime = 100; view.media.dispatchEvent(event('timeupdate')); await nextTick();
    assert.equal(document.querySelector('input').value, '20');
    assert.equal(document.querySelector('[role="status"]'), null);
    button('播放').click(); await nextTick();
    assert.equal(replacement.paused, false);
  } finally { view.app.unmount(); }
});
test('锁定方向时按钮切换播放器横竖屏，真实旋转时不重复旋转', async () => {
  document.body.innerHTML = '<div id="mount"></div>';
  const resize = (width, height) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
    window.dispatchEvent(event('resize'));
  };
  resize(402, 874);
  const rootStyle = document.documentElement.style;
  const screenOrientation = Object.getOwnPropertyDescriptor(window.screen, 'orientation');
  const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const orientation = Object.assign(new window.EventTarget(), { angle: 90 });
  Object.defineProperty(window.screen, 'orientation', { configurable: true, value: orientation });
  rootStyle.setProperty('--safe-area-top', '59px');
  rootStyle.setProperty('--safe-area-bottom', '34px');
  const props = reactive({ open: true }); let layout;
  const app = createApp({ setup() { layout = useMobileLandscape(true, () => props.open); return () => h('div'); } }); app.mount('#mount');
  try {
    assert.equal(layout.immersive.value, false);
    layout.toggleWebFullscreen(); assert.equal(layout.immersive.value, true);
    assert.equal(layout.rotation.value, 90);
    assert.equal(layout.immersiveStyle.value['--player-content-height'], '402px');
    assert.equal(layout.immersiveStyle.value['--player-inset-left'], '59px');
    assert.equal(layout.immersiveStyle.value['--player-inset-right'], '34px');
    resize(402, 810); // Browser chrome changes while orientation is still locked.
    assert.equal(layout.rotation.value, 90);
    const visual = Object.assign(new window.EventTarget(), {width: 402, height: 350});
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
    window.dispatchEvent(event('resize'));
    assert.equal(layout.rotation.value, 90, 'a temporarily shortened visible area must not cancel the override');
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined });
    resize(874, 402);
    assert.equal(layout.rotation.value, 0);
    assert.equal(layout.immersive.value, true);
    resize(402, 874); // After unlock, returning upright must exit without another tap.
    assert.equal(layout.immersive.value, false);
    assert.equal(layout.rotation.value, 0);
    resize(874, 402);
    assert.equal(layout.immersive.value, true);
    layout.toggleWebFullscreen(); assert.equal(layout.immersive.value, false);
    assert.equal(layout.rotation.value, -90);
    resize(874, 380); assert.equal(layout.rotation.value, -90);
    layout.toggleWebFullscreen(); assert.equal(layout.rotation.value, 0);
    layout.toggleWebFullscreen(); assert.equal(layout.rotation.value, -90);
    orientation.angle = 270; orientation.dispatchEvent(event('change'));
    assert.equal(layout.rotation.value, 90);
    assert.equal(layout.immersive.value, false);
    resize(402, 874); resize(874, 402); assert.equal(layout.immersive.value, true);
    resize(402, 874); layout.toggleWebFullscreen();
    props.open = false; await nextTick(); assert.equal(layout.immersive.value, false); assert.equal(layout.rotation.value, 0);
    props.open = true; await nextTick(); assert.equal(layout.immersive.value, false);
  } finally {
    app.unmount();
    rootStyle.removeProperty('--safe-area-top');
    rootStyle.removeProperty('--safe-area-bottom');
    if (screenOrientation) Object.defineProperty(window.screen, 'orientation', screenOrientation);
    else delete window.screen.orientation;
    if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport);
    else delete window.visualViewport;
  }
  const before = layout.immersiveStyle.value;
  resize(874, 402); assert.equal(layout.immersiveStyle.value, before);
});

test('站内旋转后手势按播放器坐标识别，左侧调亮度、右侧双击快进', async () => {
  const view = mount();
  const brightness = [];
  view.props.onBrightness = level => brightness.push(level);
  view.props.expanded = true;
  view.props.rotation = 90;
  view.media.getBoundingClientRect = () => ({ left: 10, top: 20, width: 400, height: 800 });
  const touch = (type, clientX, clientY) => Object.assign(new dom.window.Event(type, { cancelable: true }),
    { pointerType: 'touch', pointerId: 9, clientX, clientY });
  try {
    await nextTick();
    await view.media.play();
    view.media.currentTime = 60;
    view.media.dispatchEvent(touch('pointerdown', 240, 120));
    view.media.dispatchEvent(touch('pointermove', 170, 120));
    view.media.dispatchEvent(touch('pointerup', 170, 120));
    assert.ok(brightness[0] < 1 && brightness[0] >= .2);
    assert.equal(view.media.currentTime, 60);
    view.media.dispatchEvent(new dom.window.MouseEvent('dblclick', { clientX: 110, clientY: 740, cancelable: true }));
    assert.equal(view.media.currentTime, 70);
    assert.equal(view.media.paused, false);
  } finally { view.app.unmount(); }
});
test('speed selection persists, long press restores the selected speed and locking prevents video gestures', async () => {
  localStorage.clear();
  const originalTimeout = globalThis.setTimeout;
  let hold;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay === 450) { hold = callback; return 0; }
    return originalTimeout(callback, delay, ...args);
  };
  const view = mount();
  try {
    const speed = document.querySelector('select[aria-label="播放倍速"]');
    speed.value = '1.5'; speed.dispatchEvent(event('change')); await nextTick();
    assert.equal(view.media.playbackRate, 1.5);
    assert.equal(localStorage.getItem('misty_playback_speed:guest'), '1.5');
    view.media.playbackRate = 1; // A real media load can reset the instantaneous rate.
    view.media.dispatchEvent(event('loadedmetadata'));
    assert.equal(view.media.playbackRate, 1.5);
    assert.equal(view.media.defaultPlaybackRate, 1.5);
    await view.media.play(); await nextTick();
    view.media.dispatchEvent(event('pointerdown')); assert.equal(typeof hold, 'function');
    hold(); await nextTick(); assert.equal(view.media.playbackRate, 2);
    view.media.dispatchEvent(event('pointerup')); await nextTick(); assert.equal(view.media.playbackRate, 1.5);
    view.props.expanded = true; await nextTick();
    button('锁定播放控制').click(); await nextTick();
    assert.equal(document.querySelector('.transport').style.display, 'none');
    view.media.dispatchEvent(event('dblclick')); await nextTick(); assert.equal(view.media.paused, false);
    button('解锁播放控制').click(); await nextTick();
    view.media.dispatchEvent(event('dblclick')); await nextTick(); assert.equal(view.media.paused, true);
    assert.notEqual(document.querySelector('.transport').style.display, 'none');
  } finally { view.app.unmount(); globalThis.setTimeout = originalTimeout; localStorage.clear(); }
});

test('desktop pointer wakes hidden controls, focuses the video and never starts touch hold acceleration', async () => {
  const originalTimeout = globalThis.setTimeout;
  let hide, holdCalls = 0;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay === 3500) { hide = callback; return 0; }
    if (delay === 450) { holdCalls++; return 0; }
    return originalTimeout(callback, delay, ...args);
  };
  const view = mount();
  const pointer = name => { const value = event(name); Object.defineProperty(value, 'pointerType', { value: 'mouse' }); return value; };
  try {
    await view.media.play(); hide(); await nextTick();
    assert.ok(document.querySelector('.mobile-controls.concealed'));
    document.querySelector('.video-stage').dispatchEvent(pointer('pointermove')); await nextTick();
    assert.equal(document.querySelector('.mobile-controls.concealed'), null);
    view.media.dispatchEvent(pointer('pointerdown'));
    assert.equal(document.activeElement, view.media);
    assert.equal(holdCalls, 0);
  } finally { view.app.unmount(); globalThis.setTimeout = originalTimeout; }
});

test('desktop volume and keyboard controls work without intercepting form fields or surviving unmount', async () => {
  const view = mount();
  const key = (target, value, options = {}) => target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options }));
  try {
    const volume = document.querySelector('input[aria-label="音量"]');
    volume.value = '0'; volume.dispatchEvent(event('input')); await nextTick();
    assert.equal(view.media.volume, 0); assert.equal(view.media.muted, true);
    volume.value = '0.45'; volume.dispatchEvent(event('input')); await nextTick();
    assert.equal(view.media.volume, 0.45); assert.equal(view.media.muted, false);
    key(view.media, ' '); await nextTick(); assert.equal(view.media.paused, false);
    view.media.currentTime = 40;
    key(view.media, 'ArrowRight'); assert.equal(view.media.currentTime, 50);
    key(volume, 'ArrowRight'); assert.equal(view.media.currentTime, 50);
    key(document.querySelector('select'), 'k'); await nextTick(); assert.equal(view.media.paused, false);
    key(view.media, 'k', { ctrlKey: true }); await nextTick(); assert.equal(view.media.paused, false);
    key(view.media, 'f'); await nextTick(); assert.equal(view.toggles, 1);
    key(view.media, 'm'); assert.equal(view.media.muted, true);
    view.app.unmount();
    key(view.media, 'ArrowRight'); assert.equal(view.media.currentTime, 50);
  } finally { if (document.querySelector('.mobile-controls')) view.app.unmount(); }
});

test('desktop portrait windows expand without applying the phone rotation transform', async () => {
  document.body.innerHTML = '<div id="mount"></div>';
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1200 });
  let layout;
  const app = createApp({ setup() { layout = useMobileLandscape(false, () => true); return () => h('div'); } });
  app.mount('#mount');
  try {
    layout.toggleWebFullscreen(); assert.equal(layout.immersive.value, true);
    layout.toggleWebFullscreen(); assert.equal(layout.immersive.value, false);
  } finally { app.unmount(); }
});

test('触摸长按阻止浏览器选字菜单，松手保留倍速并继续支持轻触显示控件', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const view = mount();
  const pointer = (type, extra = {}) => {
    const e = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, { pointerType: 'touch', clientX: 100, clientY: 100, button: 0, ...extra });
    return e;
  };
  try {
    await view.media.play(); view.media.playbackRate = 1.5;
    const down = pointer('pointerdown'); view.media.dispatchEvent(down);
    const touch = new dom.window.Event('touchstart', { bubbles: true, cancelable: true });
    Object.assign(touch, { touches: [{}] }); view.media.dispatchEvent(touch);
    assert.equal(down.defaultPrevented, true); assert.equal(touch.defaultPrevented, true);
    for (const name of ['selectstart', 'contextmenu', 'dragstart']) {
      const e = new dom.window.Event(name, { bubbles: true, cancelable: true });
      view.media.dispatchEvent(e); assert.equal(e.defaultPrevented, true, name);
    }
    t.mock.timers.tick(450); await nextTick();
    assert.equal(view.media.playbackRate, 2);
    view.media.dispatchEvent(pointer('pointerup')); await nextTick();
    assert.equal(view.media.playbackRate, 1.5); assert.equal(view.media.paused, false);
    view.media.dispatchEvent(pointer('pointerdown')); view.media.dispatchEvent(pointer('pointerup')); await nextTick();
    assert.ok(document.querySelector('.mobile-controls.concealed'));
    // A pointer-generated compatibility click must not toggle twice.
    view.media.dispatchEvent(pointer('click')); await nextTick();
    assert.ok(document.querySelector('.mobile-controls.concealed'));
    t.mock.timers.tick(300);
    view.media.dispatchEvent(pointer('pointerdown')); view.media.dispatchEvent(pointer('pointerup')); await nextTick();
    assert.equal(document.querySelector('.mobile-controls.concealed'), null);
  } finally { view.app.unmount(); }
  const releasedTouch = new dom.window.Event('touchstart', { cancelable: true });
  view.media.dispatchEvent(releasedTouch); assert.equal(releasedTouch.defaultPrevented, false);
});

test('拦截系统触摸后仍可双击画面左右快退快进，控件按钮不参与手势', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  const view = mount();
  t.mock.method(view.media, 'getBoundingClientRect', () => ({ left: 0, width: 320 }));
  const tapAt = x => {
    for (const name of ['pointerdown', 'pointerup']) {
      const e = new dom.window.Event(name, { bubbles: true, cancelable: true });
      Object.assign(e, { pointerType: 'touch', clientX: x, clientY: 100 });
      view.media.dispatchEvent(e);
    }
  };
  try {
    await view.media.play(); view.media.currentTime = 40;
    tapAt(300); t.mock.timers.tick(150); tapAt(300);
    assert.equal(view.media.currentTime, 50);
    t.mock.timers.tick(300); tapAt(20); t.mock.timers.tick(150); tapAt(20);
    assert.equal(view.media.currentTime, 40); assert.equal(view.media.paused, false);
    t.mock.timers.tick(300); tapAt(160); t.mock.timers.tick(150); tapAt(160);
    assert.equal(view.media.paused, true);
  } finally { view.app.unmount(); }
});

test('手势取消、滑动、暂停和锁定均停止临时加速，单击设置仍保持正常', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = mount();
  const pointer = (type, extra = {}) => {
    const e = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, { pointerType: 'touch', clientX: 100, clientY: 100, ...extra });
    return e;
  };
  try {
    await view.media.play(); view.media.playbackRate = 1.5;
    for (const type of ['pointercancel', 'pointerleave', 'touchcancel']) {
      view.media.dispatchEvent(pointer('pointerdown')); t.mock.timers.tick(450);
      assert.equal(view.media.playbackRate, 2);
      view.media.dispatchEvent(pointer(type)); assert.equal(view.media.playbackRate, 1.5);
    }
    view.media.dispatchEvent(pointer('pointerdown'));
    view.media.dispatchEvent(pointer('pointermove', { clientX: 140 })); t.mock.timers.tick(450);
    assert.equal(view.media.playbackRate, 1.5);
    view.media.dispatchEvent(pointer('pointerdown')); t.mock.timers.tick(450);
    view.media.pause(); assert.equal(view.media.playbackRate, 1.5);
    await view.media.play(); view.props.expanded = true; await nextTick();
    view.media.dispatchEvent(pointer('pointerdown')); t.mock.timers.tick(450);
    button('锁定播放控制').click(); await nextTick(); assert.equal(view.media.playbackRate, 1.5);
    view.media.dispatchEvent(pointer('pointerdown')); t.mock.timers.tick(450); assert.equal(view.media.playbackRate, 1.5);
    button('解锁播放控制').click(); await nextTick();
    const touch = new dom.window.Event('touchstart', { bubbles: true, cancelable: true });
    button('打开播放设置').dispatchEvent(touch); assert.equal(touch.defaultPrevented, false);
  } finally { view.app.unmount(); }
});

test('进入横屏立即设置黑色浏览器状态，退出、关闭和组件卸载均释放', async () => {
  document.body.innerHTML = '<div id="mount"></div>';
  const active = reactive({ value: false });
  const app = createApp({ setup() { usePlaybackChrome(() => active.value); return () => h('div'); } });
  app.mount('#mount');
  try {
    active.value = true;
    assert.equal(document.documentElement.classList.contains('immersive-playback'), true);
    assert.equal(document.documentElement.style.colorScheme, 'dark');
    active.value = false;
    assert.equal(document.documentElement.classList.contains('immersive-playback'), false);
    active.value = true;
  } finally { app.unmount(); }
  assert.equal(document.documentElement.classList.contains('immersive-playback'), false);
});

test.after(() => { dom.window.close(); fs.rmSync(folder, { recursive: true, force: true }); });
