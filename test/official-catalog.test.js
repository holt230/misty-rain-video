import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { scriptData, artworkUrl, catalogIdFromPath } from '../server/officialCatalogData.js';
import {
  parseTencentCatalog, parseYoukuCatalog, parseIqiyiCatalog, parseMangoCatalog,
  parseTencentListPage, parseYoukuListPage, parseIqiyiListPage, parseMangoListPage,
  OfficialCatalogProviders
} from '../server/officialCatalogProviders.js';
import { OfficialCatalogService, mergeOfficialCatalog } from '../server/officialCatalog.js';
import { handleApiRequest } from '../server/api.js';

const art = 'https://pic1.iqiyipic.com/image/test.jpg';
const row = (platform, values = {}) => ({ catalogId: platform + ':source12345', providerId: 'source12345', platform, title: '同一作品', category: 'tv', year: '2026',
  posterUrl: art, backdropUrl: art, sourceUrl: 'https://www.iqiyi.com/v_12345678.html', actors: [], directors: [], genres: [], subtitle: '介绍', summary: '剧情介绍', status: '', ...values });
const html = data => '<script>window.__INITIAL_DATA__=' + JSON.stringify(data) + ';</script>';
async function directory(t) {
  await fs.mkdir('.local-runtime/tests', { recursive: true });
  const dir = await fs.mkdtemp('.local-runtime/tests/official-catalog-');
  t.after(() => fs.rm(dir, { recursive: true, force: true })); return dir;
}
test('SSR data reader supports serializer object initialization, undefined and split assignment without running JS', () => {
  const source = '<script>window.__data__={};window.__data__.value=(function(a){a.name="作品";a.list=[undefined,void 0];return {work:a}})({});</script>';
  assert.equal(scriptData(source, '__data__').value.work.name, '作品');
  for (const expression of [
    'fetch("https://evil.test")', '(function(){globalThis.modified=true;return {}})()',
    '(function(a){a.__proto__={polluted:true};return a})({})', '{get title(){return "bad"}}',
    '(function(a){a.constructor=1;return a})({})', 'window.location'
  ]) assert.throws(() => scriptData('<script>window.__data__=' + expression + '</script>', '__data__'));
  assert.equal(globalThis.modified, undefined); assert.equal({}.polluted, undefined);
});
test('Tencent uses the canonical work title, keeps channel identity, and does not use promotional copy as the query', () => {
  const body = '<script>window.__vikor__context__={};window.__vikor__context__.ssrPayloads={_piniaState:{rows:[' +
    '{type:"focus",reportType:"cid",cid:"mzc002001w361jz",categoryType:"2",mzTitle:"尚公主",sourceTitle:"人气大剧必看",coverPic:"https://tv.puui.qpic.cn/test.jpg"},' +
    '{type:"focus",reportType:"cid",cid:"mzc002001w361jy",categoryType:"1",mzTitle:"其他电影"}]}};</script>';
  assert.equal(parseTencentCatalog(body, 'tv')[0].title, '尚公主');
  assert.equal(parseTencentCatalog(body, 'tv').length, 1);
  assert.equal(parseTencentCatalog(body, 'movie')[0].title, '其他电影');
});
test('Youku accepts work actions and explicit categories, excludes advertising and upgrades only allowlisted artwork to HTTPS', () => {
  const item = { title: '测试动漫', action: { type: 'JUMP_TO_SHOW', value: 'ab1234567890', extra: { category: '动漫' } },
    img: 'http://liangcang-material.alicdn.com/test.jpg', hImg: 'https://evil.test/a.jpg', tags: [{ text: { title: '更新至18话' } }], desc: '简介' };
  const source = html({ moduleList: [{ items: [item, { ...item, title: '广告', mark: { text: '广告' } }] }], navList: [] });
  const rows = parseYoukuCatalog(source, 'anime');
  assert.equal(rows.length, 1); assert.match(rows[0].posterUrl, /^https:/); assert.equal(rows[0].backdropUrl, rows[0].posterUrl);
  assert.equal(parseYoukuCatalog(source, 'tv').length, 0);
});
test('Iqiyi only accepts actual album records, not ads, games, trailers or unrelated channel content', () => {
  const base = { album_id: 5033289882239001, title: '测试剧', channel_id: 2, content_type: 'FEATURE_FILM',
    date: { year: 2026 }, showDate: '2026-11-05', page_url: 'https://www.iqiyi.com/v_1nj820ys5vg.html',
    description: '真实简介', image_url: art, banner_image_url: 'https://evil.test/banner.jpg', starring: [{ name: '演员甲' }] };
  const data = { code: 0, items: [{ video: [{ data: [base, { ...base, isAd: true }, { ...base, isGame: true }, { ...base, content_type: 'TRAILER' }] }] }] };
  const rows = parseIqiyiCatalog(data, 'tv');
  assert.equal(rows.length, 1); assert.equal(rows[0].year, '2026'); assert.equal(rows[0].actors[0].name, '演员甲'); assert.equal(rows[0].backdropUrl, art);
  assert.equal(parseIqiyiCatalog(data, 'movie').length, 0);
});
test('Mango strips decorative promotion suffixes, skips previews, and retains a usable video URL for an album', () => {
  const base = { name: '测试剧🌦️', jumpKind: 1, videoUrl: 'https://www.mgtv.com/b/817372/', imageV: 'https://1img.hitv.com/test.jpg' };
  const data = { code: 200, data: [{ moduleTitle: '热播剧集', DSLList: [{ data: { items: [base,
    { ...base, jumpKind: 12, videoUrl: 'https://www.mgtv.com/b/817372/24769759.html', updateInfo: '更新至20集' },
    { ...base, name: '另一个预告', cornerType: { cornerTitle: '预告' } }] } }] }] };
  const rows = parseMangoCatalog(data, 'tv');
  assert.equal(rows.length, 1); assert.equal(rows[0].title, '测试剧'); assert.equal(rows[0].videoId, '24769759');
  assert.match(rows[0].sourceUrl, /24769759/); assert.equal(rows[0].status, '更新至20集');
});
test('same title releases merge with aliases while different years and seasons remain separate', () => {
  const same = mergeOfficialCatalog([[row('qq', { year: '', order: 1 })], [row('iqiyi', { order: 0 })]]);
  assert.equal(same.length, 1); assert.equal(same[0].year, '2026'); assert.equal(same[0].platforms.length, 2); assert.equal(same[0].catalogAliases.length, 2);
  assert.equal(mergeOfficialCatalog([[row('qq', { year: '' }), row('qq', { year: '2020' }), row('iqiyi')]]).length, 3);
  assert.equal(mergeOfficialCatalog([[row('qq', { title: '作品 第一季' }), row('iqiyi', { title: '作品 第二季' })]]).length, 2);
});
test('platform feeds coalesce, persist, paginate, and platform filtering never returns another platform as a substitute', async t => {
  const dir = await directory(t), calls = [];
  const providers = { fetch: async (platform, channel) => { calls.push(platform + ':' + channel); return Array.from({ length: 30 }, (_, n) => row(platform, { title: '作品' + n, providerId: 'source' + n, catalogId: platform + ':source' + n })); } };
  const service = new OfficialCatalogService(dir, { providers });
  const [a, b] = await Promise.all([service.get('tv'), service.get('tv')]);
  assert.equal(calls.length, 4); assert.equal(a.items.length, 24); assert.equal(a.total, 30); assert.equal(a.hasMore, true); assert.deepEqual(a, b);
  assert.equal('posterUrl' in a.items[0], false); assert.equal(a.items[0].platforms.length, 4);
  const next = await service.get('tv', 2, a.revision); assert.equal(next.items.length, 6); assert.equal(next.hasMore, false);
  const filtered = await service.get('tv', 1, '', 'mango'); assert.ok(filtered.items.every(item => item.platforms.some(source => source.id === 'mango')));
  const restart = new OfficialCatalogService(dir, { providers: { fetch() { assert.fail('fresh cache must not request upstream'); } } });
  assert.equal((await restart.get('tv')).total, 30);
  assert.equal((await restart.workItem(a.items[0].catalogId)).title, a.items[0].title);
  for (const args of [['bad'], ['tv', 0], ['tv', 1, '../bad'], ['tv', 1, '', 'evil']]) await assert.rejects(service.get(...args));
  assert.equal(calls.length, 4);
});
test('a failed platform remains explicitly unavailable without discarding healthy sources or mislabeling their contents', async t => {
  let now = 1700000000000, fail = false;
  const providers = { fetch: async platform => { if (fail && platform === 'mango') throw Error('offline'); return [row(platform, { title: platform })]; } };
  const service = new OfficialCatalogService(await directory(t), { providers, now: () => now });
  await service.get('tv'); fail = true; now += 61 * 60_000;
  const stale = await service.get('tv'); assert.equal(stale.stale, true);
  await Promise.all([...service.platformPending.values()]);
  const feed = await service.get('tv'); assert.equal(feed.total, 4); assert.equal(feed.sources.find(source => source.id === 'mango').status, 'unavailable');
  const selected = await service.get('tv', 1, '', 'mango'); assert.equal(selected.items.length, 1);
  assert.equal(selected.items[0].title, 'mango'); assert.match(selected.message, /暂未更新/);
});

test('已有片库卡片补用唯一匹配的官方海报，保留已有海报并拒绝同名年份歧义', async t => {
  const title = '多喜一家人', oldPoster = 'https://example.test/original.jpg';
  const service = new OfficialCatalogService(await directory(t), { providers: { fetch: async platform => [
    row(platform, { title }), row(platform, { title: '有海报' }),
    row(platform, { title: '同名作品', year: '2020', catalogId: platform + ':old' }),
    row(platform, { title: '同名作品', year: '2026', catalogId: platform + ':new' })
  ] } });
  const feed = await service.get('tv');
  const source = feed.items.find(work => work.title === title);
  const context = {
    authService: { authenticate: () => ({ username: 'viewer' }) },
    userContext: () => ({ mediaRepository: { all: () => [{ quarkFid: 'two', poster: oldPoster }] },
      libraryViewRepository: { categoryFor: () => undefined } }),
    quarkGateway: { listLibrary: async () => [title, '有海报', '同名作品'].map((title, index) => ({
      id: String(index), title, category: 'tv', quarkFid: ['one', 'two', 'three'][index], poster: ''
    })) },
    posterService: { enrich: async cards => cards },
    catalog: service
  };
  let body;
  const response = { setHeader() {}, end: text => { body = JSON.parse(text); } };
  await handleApiRequest({ method: 'GET', url: '/api/media-cards', headers: { host: 'localhost' } }, response, context);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(body.data.slice(0, 2).map(card => [card.quarkFid, card.poster]), [['one', source.poster], ['two', oldPoster]]);
  assert.match(body.data[2].poster, /images.unsplash.com/);
  assert.equal((await service.workItem(source.catalogId)).title, title);
});
test('first-load failures back off, remain distinct from empty feeds, and cannot be replaced by Douban recommendations', async t => {
  let calls = 0;
  const service = new OfficialCatalogService(await directory(t), { providers: { fetch: async () => { calls++; throw Error('offline'); } } });
  const feed = await service.get('anime'); assert.equal(feed.items.length, 0); assert.equal(feed.loadError, true); assert.equal(calls, 4);
  await service.get('anime'); assert.equal(calls, 4);
});
test('catalog image and ID validation reject user-controlled URLs, credentials, ports and traversal', async () => {
  for (const url of ['https://127.0.0.1/test.jpg', 'https://pic1.iqiyipic.com.evil.test/a.jpg', 'https://user@pic1.iqiyipic.com/a.jpg',
    'https://pic1.iqiyipic.com:8443/a.jpg', 'file:///secret', 'https://pic1.iqiyipic.com/a.svg']) assert.equal(artworkUrl(url), '');
  for (const id of ['../secret', 'work%3A..%2Fsecret', '%ZZ', 'https://evil.test']) assert.equal(catalogIdFromPath(id), '');
  assert.equal(catalogIdFromPath('work%3A' + 'a'.repeat(24)), 'work:' + 'a'.repeat(24));
  let calls = 0; const providers = new OfficialCatalogProviders({ fetcher: async () => { calls++; throw Error(); } });
  await assert.rejects(providers.request('http://127.0.0.1/test')); assert.equal(calls, 0);
});
test('work API accepts encoded new identifiers, preserves legacy identifiers, and forwards the requested platform', async () => {
  const seen = []; let body;
  const context = { authService: { authenticate: () => ({ username: 'test' }) }, userContext: () => ({}),
    catalog: { detail: async id => { seen.push(id); return { title: '测试' }; }, get: async (...args) => { seen.push(args); return { items: [] }; } } };
  for (const url of ['/api/catalog/works/work%3A' + 'a'.repeat(24) + '?category=tv', '/api/catalog/works/123?category=tv', '/api/catalog?channel=tv&platform=iqiyi']) {
    const res = { setHeader() {}, end(value) { body = JSON.parse(value); } };
    await handleApiRequest({ url, method: 'GET', headers: { host: 'localhost' } }, res, context); assert.equal(body.code, 0);
  }
  assert.equal(seen[0], 'work:' + 'a'.repeat(24)); assert.equal(seen[1], '123'); assert.equal(seen[2][3], 'iqiyi');
});
test('ambiguous enrichment never attaches another edition or its reviews', async t => {
  const service = new OfficialCatalogService(await directory(t), { providers: {
    fetch: async platform => [row(platform)], metadata: async () => ({}),
    request: async () => [{ title: '同一作品', year: '2026', episode: '20', id: '123' }, { title: '同一作品', year: '2026', episode: '12', id: '124' }]
  } });
  const feed = await service.get('tv'), id = feed.items[0].catalogId;
  const detail = await service.detail(id, 'tv'); assert.equal(detail.catalogId, id); assert.equal(detail.summary, '剧情介绍');
  const comments = await service.comments(id, 'tv'); assert.equal(comments.items.length, 0); assert.match(comments.message, /暂未确认/);
});

test('selecting one platform never waits for or requests another provider', async t => {
  const calls = [];
  const service = new OfficialCatalogService(await directory(t), { providers: { fetch: async platform => {
    calls.push(platform); assert.equal(platform, 'mango'); return [row(platform)];
  } } });
  const feed = await service.get('tv', 1, '', 'mango');
  assert.deepEqual(calls, ['mango']); assert.deepEqual(feed.sources.map(source => source.id), ['mango']);
  assert.equal(feed.items[0].sourceName, '芒果TV');
});


test('资源搜索只附带相同片名、分类和年份的资料别名，存在同年同名时不取别名', async t => {
  const movie = { id: '1292052', title: '肖申克的救赎', year: '1994', type: 'movie', durations: ['142分钟'], original_title: 'The Shawshank Redemption', aka: ['月黑高飞(港)'] };
  const series = { id: '36618936', title: '无声的回响', year: '2026', type: 'tv', genres: ['剧情'], aka: ['Silent Echoes'] };
  const ambiguous = { title: '同名作品', year: '2026' };
  const subjects = [movie, series];
  const catalog = new OfficialCatalogService(await directory(t), { fetcher: async input => {
    const url = new URL(input);
    if (url.pathname === '/j/subject_suggest') {
      const title = url.searchParams.get('q');
      if (title === ambiguous.title) return Response.json(['124', '125'].map(id => ({ ...ambiguous, id })));
      return Response.json(subjects.filter(work => work.title === title).map(work => ({ ...work, episode: work.type === 'tv' ? '14' : '' })));
    }
    assert.equal(url.hostname, 'm.douban.com');
    const id = url.pathname.split('/').at(-1);
    const subject = subjects.find(work => work.id === id);
    assert.ok(subject);
    return Response.json(subject);
  } });
  const rows = [
    { url: 'https://pan.quark.cn/s/movie1994', work_title: movie.title, category: 'movie', year: movie.year },
    { url: 'https://pan.quark.cn/s/movie2026', work_title: movie.title, category: 'movie', year: '2026' },
    { url: 'https://pan.quark.cn/s/ambiguous', work_title: ambiguous.title, category: 'movie', year: ambiguous.year }
  ];
  const context = { authService: { authenticate: () => ({ username: 'viewer' }) }, userContext: () => ({}), catalog,
    resourceSearch: { search: async () => ({ total: rows.length, merged_by_type: { quark: rows } }) } };
  let payload;
  const response = { setHeader() {}, end: text => { payload = JSON.parse(text); } };
  await handleApiRequest({ method: 'GET', url: '/api/resource-search?kw=' + encodeURIComponent(movie.title), headers: { host: 'localhost' } }, response, context);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(payload.data.merged_by_type.quark.map(row => row.runtime_minutes), [142, undefined, undefined]);
  assert.deepEqual(payload.data.merged_by_type.quark.map(row => row.work_title_aliases), [['The Shawshank Redemption', '月黑高飞'], undefined, undefined]);
  assert.deepEqual(await catalog.matchingAliases({ ...series, category: 'tv' }), ['Silent Echoes']);
  assert.deepEqual(await catalog.matchingAliases({ ...series, category: 'anime' }), []);
});

test('paginated list parsers decode Tencent, Mango, Youku and iQIYI list APIs and allow ykimg artwork', () => {
  assert.equal(artworkUrl('http://m.ykimg.com/0583000067890abc.jpg'), 'https://m.ykimg.com/0583000067890abc.jpg');

  const qq = parseTencentListPage({
    data: {
      has_next_page: true,
      page_context: { page_index: '2' },
      CardList: [{
        children_list: {
          list: {
            cards: [
              { params: { cid: 'mzc002001w361jz', title: '尚公主', second_title: '古装大剧', publish_date: '2026-04-10',
                new_pic_vt: 'http://puui.qpic.cn/vcover_vt_pic/0/test.jpg', new_pic_hz: 'https://puui.qpic.cn/vcover_hz_pic/0/test.jpg',
                main_genre: '古装/爱情', uni_imgtag: JSON.stringify({ tag_4: { text: '更新至16集' } }) } },
              { params: { cid: 'bad', title: '无效ID' } }
            ]
          }
        }
      }]
    }
  }, 'tv');
  assert.equal(qq.rows.length, 1);
  assert.equal(qq.rows[0].title, '尚公主');
  assert.equal(qq.rows[0].year, '2026');
  assert.equal(qq.rows[0].releaseDate, '2026-04-10');
  assert.equal(qq.rows[0].status, '更新至16集');
  assert.deepEqual(qq.rows[0].genres, ['古装', '爱情']);
  assert.equal(qq.hasNext, true);
  assert.deepEqual(qq.nextContext, { page_index: '2' });

  const mango = parseMangoListPage({
    code: 200,
    data: {
      totalHits: 120,
      hitDocs: [
        { clipId: '817372', playPartId: '24769759', title: '好剧🔥', year: '2026', img: 'https://1img.hitv.com/v.jpg',
          imgUrlH: 'https://1img.hitv.com/h.jpg', updateInfo: '更新至20集', story: '精彩剧情', subtitle: '演员甲,演员乙', kind: ['都市', '爱情'] },
        { clipId: '817373', title: '预告片', rightCorner: { text: '预告' } }
      ]
    }
  }, 'tv');
  assert.equal(mango.rows.length, 1);
  assert.equal(mango.rows[0].title, '好剧');
  assert.equal(mango.rows[0].videoId, '24769759');
  assert.equal(mango.rows[0].actors.length, 2);
  assert.equal(mango.totalHits, 120);

  const youku = parseYoukuListPage({
    data: {
      filterData: {
        session: { offset: 24 },
        listData: [
          { title: '优酷好剧', subTitle: '热血故事', summary: '更新至18集', img: '//m.ykimg.com/poster.jpg',
            videoLink: '//v.youku.com/v_nextstage/id_abc.html?s=efbfbd1234567890' },
          { title: '广告片', leftTopText: '广告', videoLink: '//v.youku.com/v_nextstage/id_ad.html?s=efbfbd1234567891' }
        ]
      }
    }
  }, 'tv');
  assert.equal(youku.rows.length, 1);
  assert.equal(youku.rows[0].providerId, 'efbfbd1234567890');
  assert.equal(youku.rows[0].posterUrl, 'https://m.ykimg.com/poster.jpg');
  assert.equal(youku.hasNext, true);

  const iqiyi = parseIqiyiListPage({
    code: 'A00000',
    data: {
      has_next: 1,
      list: [
        { albumId: 5033289882239001, name: '奇异好剧', playUrl: 'http://www.iqiyi.com/v_1nj820ys5vg.html',
          imageUrl: 'http://pic1.iqiyipic.com/image/test.jpg', period: '2026-04-08', focus: '悬疑烧脑',
          description: '完整简介', latestOrder: 12, videoCount: 24, people: { main_charactor: [{ name: '主角甲' }] } },
        { albumId: 5033289882239002, name: '即将上线', playUrl: 'https://www.iqiyi.com/v_1nj820ys5vh.html', isAdvance: true }
      ]
    }
  }, 'tv');
  assert.equal(iqiyi.rows.length, 1);
  assert.equal(iqiyi.rows[0].sourceUrl, 'https://www.iqiyi.com/v_1nj820ys5vg.html');
  assert.equal(iqiyi.rows[0].status, '更新至12集');
  assert.equal(iqiyi.rows[0].releaseDate, '2026-04-08');
  assert.equal(iqiyi.hasNext, true);
});

test('OfficialCatalogProviders paginates multi-page lists, tolerates later-page errors, and falls back to homepage on page 1 error', async () => {
  const requests = [];
  const providers = new OfficialCatalogProviders({
    fetcher: async (input, init) => {
      const url = new URL(input);
      requests.push({ host: url.hostname, path: url.pathname, query: url.search, body: init?.body || '' });
      if (url.hostname === 'pcw-api.iqiyi.com') {
        const page = Number(url.searchParams.get('page_id'));
        if (page === 2) return new Response('upstream error', { status: 502 });
        return Response.json({
          code: 'A00000',
          data: {
            has_next: 1,
            list: [{ albumId: 100000 + page, name: '爱奇艺剧' + page, playUrl: 'https://www.iqiyi.com/v_abc12345.html', imageUrl: art }]
          }
        });
      }
      if (url.hostname === 'www.youku.com' && url.pathname === '/category/data') {
        const page = Number(url.searchParams.get('pageNo'));
        if (page === 1) {
          assert.equal(url.searchParams.get('optionRefresh'), '1');
          return Response.json({ data: { filterData: { session: { next: 2 }, listData: [
            { title: '优酷剧1', videoLink: '//v.youku.com/v_show/id_1.html?s=abcdef123456', img: '//m.ykimg.com/1.jpg' }
          ] } } });
        }
        assert.equal(url.searchParams.get('optionRefresh'), null);
        assert.ok(url.searchParams.get('session'));
        return Response.json({ data: { filterData: { session: null, listData: [
          { title: '优酷剧2', videoLink: '//v.youku.com/v_show/id_2.html?s=abcdef123457', img: '//m.ykimg.com/2.jpg' }
        ] } } });
      }
      if (url.hostname === 'pbaccess.video.qq.com') return new Response('unavailable', { status: 503 });
      if (url.hostname === 'v.qq.com') {
        return new Response('<script>window.__vikor__context__={ssrPayloads:{_piniaState:{rows:[{type:"focus",reportType:"cid",cid:"mzc002001w361jz",categoryType:"2",mzTitle:"兜底剧"}]}}};</script>');
      }
      throw new Error('unexpected ' + input);
    }
  });

  const iqiyiRows = await providers.fetch('iqiyi', 'tv');
  assert.equal(iqiyiRows.length, 1);
  assert.equal(iqiyiRows[0].title, '爱奇艺剧1');

  const youkuRows = await providers.fetch('youku', 'tv');
  assert.deepEqual(youkuRows.map(row => row.title), ['优酷剧1', '优酷剧2']);

  const qqFallbackRows = await providers.fetch('qq', 'tv');
  assert.deepEqual(qqFallbackRows.map(row => row.title), ['兜底剧']);
});
