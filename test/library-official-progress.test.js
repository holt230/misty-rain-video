import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { JSDOM } from 'jsdom';
import { parse, compileScript } from 'vue/compiler-sfc';
import { build } from 'esbuild';

const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['window', 'document', 'Document', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'CustomEvent']) globalThis[key] = dom.window[key];
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

const { createApp, h, nextTick, reactive, ref } = await import('vue');
fs.mkdirSync('.local-runtime/tests', { recursive: true });
const directory = fs.mkdtempSync('.local-runtime/tests/library-official-progress-');
after(() => { fs.rmSync(directory, { recursive: true, force: true }); dom.window.close(); });

const cardFile = 'src/components/media/MediaCard.vue';
const compiledCard = compileScript(parse(fs.readFileSync(cardFile, 'utf8')).descriptor, { id: 'media-card', inlineTemplate: true });
const cardOut = path.resolve(directory, 'card.mjs');
await build({
  stdin: { contents: compiledCard.content, loader: 'ts', resolveDir: path.resolve('src/components/media'), sourcefile: cardFile },
  bundle: true, outfile: cardOut, format: 'esm', platform: 'browser', external: ['vue'],
  define: { 'import.meta.env.BASE_URL': '"/"', 'process.env.NODE_ENV': '"test"' }, logLevel: 'silent',
  plugins: [{ name: 'visual-children', setup(builder) {
    builder.onLoad({ filter: /\.vue$/ }, () => ({ contents: 'import { h } from "vue"; export default { props: ["label"], render() { return this.label ? h("span", { class: "stub-badge" }, this.label) : null; } };', loader: 'js' }));
  } }]
});
const { default: MediaCard } = await import(pathToFileURL(cardOut).href);

const composableOut = path.resolve(directory, 'composable.mjs');
await build({
  entryPoints: ['src/composables/useLibraryOfficialProgress.ts'],
  bundle: true, outfile: composableOut, format: 'esm', platform: 'browser', external: ['vue'],
  define: { 'import.meta.env.BASE_URL': '"/"', 'process.env.NODE_ENV': '"test"' }, logLevel: 'silent'
});
const { useLibraryOfficialProgress } = await import(pathToFileURL(composableOut).href);

const mountCard = props => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const state = reactive(props);
  const app = createApp({ render: () => h(MediaCard, state) });
  app.mount(host);
  return { app, host, state };
};

test('片库电视剧/动漫/综艺卡片展示紧凑官方进度，消除重复数字并保留电影原有展示', async () => {
  const media = {
    id: 'tv-1', title: '此刻的生活', category: 'tv', tag: '4K', poster: '',
    localEpisodeCount: 8, localEpisodeNumbers: [1, 2, 3, 4, 5, 6, 7, 8]
  };
  const resume = { id: 'h1', media, episodeFid: 'e5', episodeNumber: 5, episodeTitle: '第5集', position: 120, duration: 2400, completed: false, updatedAt: '' };
  const view = mountCard({
    media,
    resume,
    officialProgress: { id: 'qq:1', title: '此刻的生活', category: 'tv', year: '2026', latestEpisode: 12, totalEpisodes: 30, completed: false, platform: '腾讯视频', sourceUrl: 'https://v.qq.com/x/cover/a/b.html' }
  });
  try {
    await nextTick();
    assert.equal(view.host.querySelector('.stub-badge').textContent, '已存 8 集');
    assert.equal(view.host.querySelector('.media-progress').textContent, '官方更至 12/30 集');
    assert.match(view.host.querySelector('.resume-label').textContent, /续看第 5 集/);

    // 片库已追平官方最新集时，不再重复展示集数。
    view.state.media = { ...media, localEpisodeCount: 12, localEpisodeNumbers: Array.from({ length: 12 }, (_, i) => i + 1) };
    await nextTick();
    assert.equal(view.host.querySelector('.stub-badge').textContent, '已存 12 集');
    assert.equal(view.host.querySelector('.media-progress').textContent, '已是最新 · 共 30 集');

    // 最新集等于总集数但平台未标完结（如爱奇艺 27/27）时，不重复写“更新至 27 · 全 27”。
    view.state.officialProgress = { ...view.state.officialProgress, latestEpisode: 27, totalEpisodes: 27, completed: false };
    await nextTick();
    assert.equal(view.host.querySelector('.media-progress').textContent, '全 27 集已更完');

    view.state.officialProgress = { ...view.state.officialProgress, latestEpisode: 27, totalEpisodes: 27, completed: true };
    await nextTick();
    assert.equal(view.host.querySelector('.media-progress').textContent, '全 27 集已完结');

    view.state.officialProgress = { ...view.state.officialProgress, latestEpisode: 29, totalEpisodes: undefined, completed: false };
    await nextTick();
    assert.equal(view.host.querySelector('.media-progress').textContent, '官方更至 29 集');

    // 动漫分段转存（如只存 163~170 集）时保留官方最新集数，不隐藏当前更新到哪集。
    view.state.media = { ...media, id: 'anime-1', title: '仙逆', category: 'anime', localEpisodeCount: 8, localEpisodeNumbers: [163, 164, 165, 166, 167, 168, 169, 170] };
    view.state.officialProgress = { id: 'qq:2', title: '仙逆', category: 'anime', year: '2023', latestEpisode: 170, totalEpisodes: 180, completed: false, platform: '腾讯视频', sourceUrl: 'https://v.qq.com/x/cover/a/b.html' };
    await nextTick();
    assert.equal(view.host.querySelector('.stub-badge').textContent, '已存 8 集');
    assert.equal(view.host.querySelector('.media-progress').textContent, '官方更至 170/180 集');

    // 综艺按「期」展示官方更新进度；已存满 1..latestEpisode 时显示已是最新。
    view.state.media = { ...media, id: 'var-1', title: '日落时分说爱你 第2季', category: 'variety', localEpisodeCount: 2, localEpisodeNumbers: [1, 2] };
    view.state.officialProgress = { id: 'qq:3', title: '日落时分说爱你 第2季', category: 'variety', year: '2026', latestEpisode: 4, totalEpisodes: 10, completed: false, platform: '腾讯视频', sourceUrl: 'https://v.qq.com/x/cover/a/b.html' };
    await nextTick();
    assert.equal(view.host.querySelector('.stub-badge').textContent, '已存 2 期');
    assert.equal(view.host.querySelector('.media-progress').textContent, '官方更至 4/10 期');

    view.state.media = { ...view.state.media, localEpisodeCount: 4, localEpisodeNumbers: [1, 2, 3, 4] };
    await nextTick();
    assert.equal(view.host.querySelector('.media-progress').textContent, '已是最新 · 共 10 期');

    view.state.officialProgress = { ...view.state.officialProgress, latestEpisode: 10, totalEpisodes: 10, completed: true };
    await nextTick();
    assert.equal(view.host.querySelector('.media-progress').textContent, '全 10 期已完结');

    // 电影为单部正片，不显示分集官方进度。
    view.state.media = { ...media, category: 'movie', localEpisodeCount: 1, localEpisodeNumbers: [1] };
    await nextTick();
    assert.equal(view.host.querySelector('.stub-badge').textContent, '正片');
    assert.equal(view.host.querySelector('.media-progress'), null);
  } finally {
    view.app.unmount();
    view.host.remove();
  }
});

test('片库官方进度为电视剧/动漫/综艺拉取进度、跳过电影、按类型复用缓存并支持手动刷新', async () => {
  const calls = [];
  let latest = 29;
  const loader = async (title, category) => {
    calls.push([title, category]);
    return {
      status: 'confirmed',
      checkedAt: '2026-12-07T10:00:00Z',
      message: '',
      works: [{
        id: `mzc-${category}`,
        title,
        category,
        year: '2026',
        latestEpisode: category === 'tv' ? latest : category === 'anime' ? 170 : 9,
        totalEpisodes: category === 'tv' ? 34 : category === 'anime' ? 180 : 10,
        completed: false,
        platform: '腾讯视频',
        sourceUrl: 'https://v.qq.com/x/cover/a/b.html'
      }]
    };
  };
  const items = ref([
    { id: 'tv-1', title: '多喜一家人', category: 'tv', year: '2026', tag: '', poster: '' },
    { id: 'anime-1', title: '仙逆', category: 'anime', year: '2026', tag: '', poster: '' },
    { id: 'var-1', title: '现在就出发 第4季', category: 'variety', year: '2026', tag: '', poster: '' },
    { id: 'movie-1', title: '某部电影', category: 'movie', year: '2026', tag: '', poster: '' }
  ]);
  const active = ref(false);
  const host = document.createElement('div');
  let api;
  const app = createApp({
    setup() {
      api = useLibraryOfficialProgress(items, active, loader);
      return () => null;
    }
  });
  app.mount(host);
  try {
    await nextTick();
    assert.equal(calls.length, 0);

    active.value = true;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(calls, [
      ['多喜一家人', 'tv'],
      ['仙逆', 'anime'],
      ['现在就出发 第4季', 'variety']
    ]);
    assert.equal(api.progressByMedia.value.get('tv-1')?.latestEpisode, 29);
    assert.equal(api.progressByMedia.value.get('tv-1')?.totalEpisodes, 34);
    assert.equal(api.progressByMedia.value.get('anime-1')?.latestEpisode, 170);
    assert.equal(api.progressByMedia.value.get('var-1')?.latestEpisode, 9);
    assert.equal(api.progressByMedia.value.get('movie-1'), undefined);

    // 切走再切回命中缓存，不重复请求。
    active.value = false; await nextTick();
    active.value = true; await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls.length, 3);

    // 手动刷新重新拉取最新进度。
    latest = 30;
    await api.refresh();
    assert.equal(calls.length, 6);
    assert.equal(api.progressByMedia.value.get('tv-1')?.latestEpisode, 30);
  } finally {
    app.unmount();
  }
});
