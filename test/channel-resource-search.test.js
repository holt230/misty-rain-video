import assert from 'node:assert/strict';
import test from 'node:test';
import https from 'node:https';
import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { ChannelResourceSearch, parseChannelResults } from '../server/channelResourceSearch.js';
import { ResourceSearchService } from '../server/resourceSearch.js';
import { configuredSearchChannels } from '../server/searchConfig.js';

const post = (heading, link, id = 1) => `<div class="tgme_widget_message" data-post="guoman4K/${id}"><div class="tgme_widget_message_text">${heading}<br><br>简介：仅此一条来源的描述<br><a href="${link}">链接</a><br>标签：#国漫</div><time datetime="2026-11-${String(id).padStart(2, '0')}T00:00:00Z"></time></div>`;
const page = (...posts) => `<main class="tgme_channel_history">${posts.join('')}</main>`;
const link = id => `https://pan.quark.cn/s/${id}`;
const empty = () => ({ total: 0, merged_by_type: { quark: [] } });
const createService=options=>new ResourceSearchService({channels:[],duoduoSearch:{search:async()=>empty()},forumSearch:{search:async()=>empty()},publicFeedSearch:{search:async()=>empty()},...options});

test('默认服务给频道的 TCP 连接留足时间，保留进程的网络默认值', async t => {
  const globalTimeout = getDefaultAutoSelectFamilyAttemptTimeout();
  const attempts = [];
  t.mock.method(https.globalAgent, 'createConnection', (options, callback) => {
    attempts.push([options.hostname || options.host, options.autoSelectFamily, options.autoSelectFamilyAttemptTimeout]);
    queueMicrotask(() => callback(new Error('test connection closed')));
  });
  const service = new ResourceSearchService();
  await assert.rejects(service.channelSearch.search('多喜一家人', { channel: 'Quark_Movies', category: 'tv' }), { code: 'RESOURCE_SEARCH_NETWORK_ERROR' });
  await assert.rejects(service.publicFeedSearch.search('沧元图', { category: 'anime' }), { code: 'RESOURCE_SEARCH_NETWORK_ERROR' });
  assert.deepEqual(attempts, [['t.me', true, 1500], ['tg.i-c-a.su', true, 1500]]);
  assert.equal(getDefaultAutoSelectFamilyAttemptTimeout(), globalTimeout);
});

test('公开消息只保留标题与本条分享，最新同链接去重，EP/SxxExx/话数均识别', () => {
  const rows = parseChannelResults(page(
    post('名称：斗破苍穹（2025）更至EP218', link('same'), 1),
    post('名称：斗破苍穹（2025）更至EP219', link('same'), 2),
    post('斗破苍穹 S01E01 - E220', link('next'), 3),
    post('【已停更】<br>完美世界 更新288话', link('wm'), 4),
    post('其他影片', 'https://pan.quark.cn.evil.example/s/fake', 5)
  ), 'guoman4K');
  assert.equal(rows.length, 3);
  assert.equal(rows.find(row => row.url === link('same')).latest_episode, 219);
  assert.equal(rows.find(row => row.url === link('next')).latest_episode, 220);
  assert.equal(rows.find(row => row.url === link('wm')).latest_episode, 288);
  for (const row of rows) {
    assert.doesNotMatch(row.note, /简介|仅此/);
    assert.equal(row.work_title, undefined);
    assert.equal(row.year, undefined);
    assert.equal(row.category, 'anime');
  }
});

test('公开来源空页面、响应结构改变、超时与非匹配分类分别处理', async () => {
  assert.deepEqual(parseChannelResults(page(), 'guoman4K'), []);
  assert.throws(() => parseChannelResults('<html>sign in</html>', 'guoman4K'), { code: 'RESOURCE_SEARCH_INVALID_RESPONSE' });
  let calls = 0;
  const source = new ChannelResourceSearch({ timeoutMs: 10, fetchImpl: async () => { calls++; return new Promise(() => {}); } });
  assert.equal((await source.search('斗破苍穹', { channel: 'guoman4K', category: 'tv' })).total, 0);
  assert.equal(calls, 0);
  await assert.rejects(source.search('斗破苍穹', { channel: 'guoman4K' }), { code: 'RESOURCE_SEARCH_TIMEOUT' });
  assert.equal(calls, 1);
});

test('默认来源在同一轮并行查原词，全部完成才返回，固定次序并跨来源去重', async () => {
  const calls = [], releases = [];
  const later = (source, keyword, category) => {
    calls.push({ source, keyword, category });
    return new Promise(resolve => releases.push(() => resolve({ total: 1, merged_by_type: { quark: [{ url: link(source === 'guoman4K' ? 'index' : source), note: '斗破苍穹' }] } })));
  };
  const service = createService({ urls: undefined,
    channels: ['Quark_Movies', 'guoman4K'],
    catalogSearch: { search: (keyword, { category }) => later('index', keyword, category) },
    channelSearch: { search: (keyword, { channel, category }) => later(channel, keyword, category) }
  });
  let completed = false;
  const pending = service.search('斗破苍穹', { category: 'anime' }).then(result => { completed = true; return result; });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.keyword === '斗破苍穹' && call.category === 'anime'));
  releases[2](); releases[1](); await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  releases[0]();
  const result = await pending;
  assert.deepEqual(result.merged_by_type.quark.map(row => row.url), [link('index'), link('Quark_Movies')]);
  assert.equal(result.partial, false);
});

test('默认来源部分失败不回旧结果：有新结果标记不完整，全部无结果明确查询未完成', async () => {
  let found = true;
  const service = createService({
    channels: ['Quark_Movies', 'guoman4K'],
    catalogSearch: { search: async () => found ? { total: 1, merged_by_type: { quark: [{ url: link('current'), note: '斗破苍穹' }] } } : empty() },
    channelSearch: { search: async () => { throw new Error('network'); } }
  });
  assert.equal((await service.search('斗破苍穹')).partial, true);
  found = false;
  await assert.rejects(service.search('斗破苍穹'), { code: 'RESOURCE_SEARCH_UNAVAILABLE' });
});

test('关闭频道时公开网页索引仍可独立查询',async()=>{
 assert.deepEqual(configuredSearchChannels(''),[]);
 assert.deepEqual(configuredSearchChannels('unknown,guoman4K,guoman4K'),['guoman4K']);
 let channels=0;
 const service=createService({channels:[],catalogSearch:{search:async()=>empty()},channelSearch:{search:async()=>{channels++;throw new Error('should not run');}}});
 const result=await service.search('斗破苍穹');
 assert.equal(channels,0);assert.equal(result.partial,false);
 assert.deepEqual(result.sources.map(source=>source.name),['erxiaopan','duoduo','public_guoman4K','quark4k']);
});

test('默认频道列表随空配置更新，none 与显式空列表可关闭',t=>{
 const previous=process.env.RESOURCE_SEARCH_CHANNELS;
 t.after(()=>{if(previous===undefined)delete process.env.RESOURCE_SEARCH_CHANNELS;else process.env.RESOURCE_SEARCH_CHANNELS=previous;});
 for(const value of [undefined,'']){
  if(value===undefined)delete process.env.RESOURCE_SEARCH_CHANNELS;else process.env.RESOURCE_SEARCH_CHANNELS=value;
  assert.deepEqual(configuredSearchChannels(),['Quark_Movies','guoman4K','leoziyuan']);
  assert.deepEqual(new ResourceSearchService().channels,['Quark_Movies','guoman4K','leoziyuan']);
 }
 process.env.RESOURCE_SEARCH_CHANNELS='none';
 assert.deepEqual(new ResourceSearchService().channels,[]);
 process.env.RESOURCE_SEARCH_CHANNELS='guoman4K';
 assert.deepEqual(new ResourceSearchService().channels,['guoman4K']);
 assert.deepEqual(new ResourceSearchService({channels:[]}).channels,[]);
});

test('TG同条消息的片名年份可参与核对，站内宽泛搜索命中的其他片不进入结果',async()=>{
 const urls=[];
 const source=new ChannelResourceSearch({fetchImpl:async url=>{
  urls.push(new URL(url));
  return new Response(page(
   post('古乐风华录（2026）4K S01E01 - E12',link('tv1'),1),
   post('古乐风华录/琴瑟缘 (2026) 4K SDR 更新12集',link('tv2'),2),
   post('美食令 第三季 (2025)',link('wrong'),3),
   post('古乐风华录壁纸 (2026)',link('wallpaper'),4)
  ).replaceAll('#国漫','#电视剧'));
 }});
 const result=await source.search('古乐风华录',{channel:'Quark_Movies',category:'tv'});
 assert.equal(urls.length,1);assert.equal(urls[0].searchParams.get('q'),'古乐风华录');
 assert.deepEqual(result.merged_by_type.quark.map(row=>row.url),[link('tv2'),link('tv1')]);
 for(const row of result.merged_by_type.quark){assert.equal(row.work_title,'古乐风华录');assert.equal(row.year,'2026');assert.equal(row.category,'tv');assert.equal(row.latest_episode,12);}
 const skipped=await source.search('古乐风华录',{channel:'guoman4K',category:'tv'});
 assert.equal(skipped.skipped,true);assert.equal(urls.length,1);
});

test('显式频道失败时返回稳定来源诊断，不把密钥和原始异常传给客户端',async t=>{
 t.mock.method(console,'warn',()=>{});
 const service=createService({channels:['guoman4K'],catalogSearch:{search:async()=>({total:1,merged_by_type:{quark:[{url:link('current'),note:'斗破苍穹年番'}]}})},channelSearch:{search:async()=>{throw Object.assign(new Error('http://user:private@proxy.invalid'),{code:'ECONNRESET'});}}});
 const result=await service.search('斗破苍穹');assert.equal(result.partial,true);
 assert.deepEqual(result.sources.map(({name,status,code})=>({name,status,code})),[{name:'erxiaopan',status:'success',code:undefined},{name:'duoduo',status:'success',code:undefined},{name:'public_guoman4K',status:'success',code:undefined},{name:'quark4k',status:'success',code:undefined},{name:'guoman4K',status:'failed',code:'RESOURCE_SEARCH_UNAVAILABLE'}]);
 assert.doesNotMatch(JSON.stringify(result),/private|proxy.invalid/);
});

test('新增动漫频道拒绝多剧分享合集和无动漫分类的帖子', async () => {
 const source=new ChannelResourceSearch({fetchImpl:async()=>new Response(page(
  post('名称：完美世界 (2025) 4K 更288集，国漫',link('serial'),1),
  post('完美世界 (2025) 国漫',link('mixed'),2).replace('简介：','<a href="'+link('other')+'">其他作品</a>简介：'),
  post('完美世界 (2025) 4K',link('film'),3).replace('#国漫','#电影')
 ))});
 const x=await source.search('完美世界',{channel:'leoziyuan',category:'anime'});
 assert.deepEqual(x.merged_by_type.quark.map(r=>[r.url,r.work_title,r.year,r.latest_episode]),[[link('serial'),'完美世界','2025',288]]);
 assert.equal((await source.search('冒牌王妃',{channel:'leoziyuan',category:'tv'})).skipped,true);
});
