import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { selectArchiveEpisode, requireArchiveCapacity, supportedArchive, mergeArchiveMetadata } from '../server/archivePolicy.js';
import { parseForumResources } from '../server/forumResourceSearch.js';
import { ArchiveImportService } from '../server/archiveImport.js';

const publication={work_title:'仙逆',category:'anime',year:'2023'};
const input={title:'仙逆',category:'anime',episode:167,year:'2023'};
const episode={fid:'v167',fileName:'167.mkv',episodeNumber:167,sourcePath:'/167',size:100};
test('archive import requires supported format, valid account capability and enough space before copying anything',()=>{
 assert.equal(supportedArchive('167.zip'),true);assert.equal(supportedArchive('E167.RAR'),true);assert.equal(supportedArchive('E167.iso'),false);
 for(const cap of [{isAuthenticated:false},{isAuthenticated:true,isSvip:false},{isAuthenticated:true,isSvip:true},{isAuthenticated:true,isSvip:true,freeBytes:200}])assert.throws(()=>requireArchiveCapacity(cap,100));
 assert.doesNotThrow(()=>requireArchiveCapacity({isAuthenticated:true,isSvip:true,freeBytes:300},100));
});
test('补充压缩包时保留原片库的来源、封面和自动更新信息',()=>{
 const original={quarkFid:'old',quarkShareUrl:'https://pan.quark.cn/s/original',quarkPasscode:'1234',quarkSelectionFids:['keep'],poster:'old-poster',catalogId:'old-id'};
 const item={quarkFid:'old',quarkShareUrl:'https://pan.quark.cn/s/archive',quarkArchiveImported:true,quarkArchiveEpisode:1,poster:''};
 const merged=mergeArchiveMetadata(item,{poster:'new-poster',catalogId:'new-id'},original);
 assert.equal(merged.quarkShareUrl,original.quarkShareUrl);assert.equal(merged.quarkPasscode,'1234');
 assert.deepEqual(merged.quarkSelectionFids,['keep']);assert.equal(merged.poster,'old-poster');assert.equal(merged.catalogId,'old-id');
 assert.equal(merged.quarkArchiveImported,undefined);assert.equal(merged.quarkArchiveEpisode,undefined);
});
test('unpacked files must be actual requested episodes with fresh exact publication, correct year and no conflicting work or extras',()=>{
 assert.equal(selectArchiveEpisode([episode],input,publication).fid,'v167');
 for(const files of [[],[{...episode,episodeNumber:166}],[episode,{...episode,fid:'duplicate'}],[{...episode,fileName:'其他作品.E167.mkv'}],[{...episode,sourcePath:'/花絮'}]])assert.throws(()=>selectArchiveEpisode(files,input,publication));
 assert.throws(()=>selectArchiveEpisode([episode],input,{...publication,work_title:'其他作品'}));
 assert.throws(()=>selectArchiveEpisode([episode],input,{...publication,year:'2020'}));
});
test('解压只跳过与已核对压缩包同名的外层目录，正片与集号仍须核对', () => {
 const request={title:'多喜一家人',category:'tv',year:'2026',episode:13};
 const source={work_title:request.title,category:request.category,year:request.year,source:'erxiaopan'};
 const file={fid:'v13',fileName:'13 SDR.mkv',episodeNumber:13,sourcePath:'/13 SDR',duration:2809};
 const select=(episode, archive='13 SDR.zip')=>selectArchiveEpisode([episode],request,source,archive);
 assert.equal(select(file),file);
 assert.throws(()=>select(file,'13 HDR.zip'),{code:'ARCHIVE_EPISODE_UNCONFIRMED'});
 for (const changed of [{sourcePath:'/其他作品/13 SDR'},{sourcePath:'/13 SDR/其他作品'},
  {sourcePath:'/13 SDR/花絮'},{fileName:'其他作品.E13.mkv'},{episodeNumber:14}]) {
  assert.throws(()=>select({...file,...changed}),{code:'ARCHIVE_EPISODE_UNCONFIRMED'});
 }
});

test('完美世界分季压缩包保存时重新确认官方版本，并检查解压出的正片集号', async t => {
 const dir = await fs.mkdtemp('/tmp/misty-season-import-');
 t.after(() => fs.rm(dir, { recursive: true, force: true }));
 const user = {username: 'viewer'};
 const request = {title: '完美世界', category: 'anime', year: '2021', episode: 288,
  shareUrl: 'https://pan.quark.cn/s/season', archiveFid: 'packed'};
 const root = 'W 玩美师姐 4K 更新至288集';
 const source = {url: request.shareUrl, work_title: '完美世界 第五季', category: 'anime', year: '2024', source: 'quark4k'};
 const episode = {fid: 'ep288', fileName: '288.mp4', episodeNumber: 288, sourcePath: '/288'};
 let works = [{title: request.title, category: 'anime', year: '2021', latestEpisode: 289, platform: '腾讯视频'}];
 let prepared = 0, writes = 0;
 const service = new ArchiveImportService(dir, {
  gateway: {
   getShareDetails: async () => ({title: root, entries: [
    {fid: 'packed', name: '288.zip', isArchive: true, episodeNumber: 288}
   ]}),
   prepareArchiveImport: async () => { prepared++; return {state: {}}; },
   finalizeArchiveImport: async (result, input, row, _user, options) => {
    assert.equal(options.officialLatest, 289);
    assert.equal(selectArchiveEpisode([episode], input, row, '288.zip', options), episode);
    assert.throws(() => selectArchiveEpisode([{...episode, fileName: '完美世界 第四季 E288.mp4'}], input, row, '288.zip', options));
    return {item: {quarkFid: 'saved', title: input.title, year: input.year}, state: result.state};
   },
   cleanupArchiveStage: async () => {}
  },
  resourceSearch: {search: async () => ({merged_by_type: {quark: [source]}})},
  officialProgress: {lookup: async () => ({works})},
  userContext: () => ({mediaRepository: {save: item => { assert.equal(item.year, '2021'); writes++; }}})
 });
 const execute = async () => {
  const job = await service.start(request, user);
  await service.active.get(job.id);
  return service.get(job.id, user);
 };
 works.push({...works[0], year: '2024'});
 assert.equal((await execute()).status, 'failed');
 assert.equal(prepared, 0);
 works.pop();
 assert.equal((await execute()).status, 'success');
 assert.equal(writes, 1);
});
const forum=(title,url)=>({data:[{type:'discussions',id:'188',attributes:{title,createdAt:'2024-11-04T03:25:10Z'},relationships:{firstPost:{data:{id:'1'}}}}],included:[{type:'posts',id:'1',attributes:{contentHtml:'<p><a href="'+url+'">分享链接</a></p>'}}]});
test('绝世唐门可按验证过的别名识别论坛帖子，年份修正只作用于已核实帖子',()=>{
 const p=forum('动漫《斗罗大陆2 斗罗大陆之绝世唐门》 (2024) 4K 夸克网盘下载','https://pan.quark.cn/s/current');
 p.data[0].id='204';
 for(const q of ['斗罗大陆绝世唐门','斗罗大陆2绝世唐门','斗罗大陆Ⅱ绝世唐门','绝世唐门']){
  const [r]=parseForumResources(p,q,'anime');assert.equal(r.work_title,'斗罗大陆II绝世唐门');assert.equal(r.year,'2023');
 }
 for(const q of ['斗罗大陆','斗罗大陆3绝世唐门','斗罗大陆剧场版 剑道尘心'])assert.deepEqual(parseForumResources(p,q,'anime'),[]);
 p.data[0].id='205';assert.equal(parseForumResources(p,'绝世唐门','anime')[0].year,'2024');
});
test('发行论坛可识别没有分类标签的同名剧场版，排除连载和花絮',()=>{
 const title='斗破苍穹剧场版 双帝之战';
 const row=name=>forum(name,'https://pan.quark.cn/s/current');
 const post=row('斗破苍穹剧场版 双帝之战\u200b(2026) 4K 夸克网盘下载');
  assert.equal(parseForumResources(post,title,'movie')[0].work_title,title);
  assert.deepEqual(parseForumResources(post,'斗破苍穹','all'),[]);
  assert.deepEqual(parseForumResources(row(`${title}(2026) 4K 花絮`),title,'movie'),[]);
});
test('公开论坛新格式通过 Flarum 标签与方括号识别电视剧/电影/综艺分类',()=>{
  const tagged = {
    data: [{ type: 'discussions', id: '189', attributes: { title: '美顺与长生 (2026) 4K 高码率 SDR 夸克网盘资源', createdAt: '2026-12-28T10:44:40Z' },
      relationships: { firstPost: { data: { id: '195' } }, tags: { data: [{ type: 'tags', id: '1' }] } } }],
    included: [
      { type: 'tags', id: '1', attributes: { name: '电视剧资源', slug: '1-dianshijuziyuan' } },
      { type: 'posts', id: '195', attributes: { contentHtml: '<p><a href="https://pan.quark.cn/s/1a9a603d5ee4">链接</a></p>' } }
    ]
  };
  const tv = parseForumResources(tagged, '美顺与长生', 'tv');
  assert.equal(tv.length, 1);
  assert.equal(tv[0].work_title, '美顺与长生');
  assert.equal(tv[0].category, 'tv');
  assert.equal(tv[0].year, '2026');
  assert.equal(parseForumResources(tagged, '美顺与长生', 'movie').length, 0);
  const bracketed = parseForumResources(forum('[美剧] 镀金时代 第四季 (2026) 4K DV&HDR 夸克网盘下载', 'https://pan.quark.cn/s/gilded'), '镀金时代 第四季', 'tv');
  assert.equal(bracketed.length, 1);
  assert.equal(bracketed[0].category, 'tv');
});
test('restored forum source accepts exact anime publication and real share domain, rejects stage films, novels and impostor URLs',()=>{
 const rows=parseForumResources(forum('【动漫】仙逆 (2023) 4K 夸克网盘下载','https://pan.quark.cn/s/current'),'仙逆','anime');
 assert.equal(rows.length,1);assert.equal(rows[0].work_title,'仙逆');assert.equal(rows[0].year,'2023');
 for(const title of ['【动漫】仙逆剧场版 (2023) 4K','【动漫】仙逆小说 (2023)','【动漫】其他作品 (2023)'])assert.deepEqual(parseForumResources(forum(title,'https://pan.quark.cn/s/current'),'仙逆','anime'),[]);
 for(const url of ['https://pan.quark.cn.evil.test/s/fake','http://pan.quark.cn/s/fake','https://user@pan.quark.cn/s/fake'])assert.deepEqual(parseForumResources(forum('【动漫】仙逆 (2023)',url),'仙逆'),[]);
 assert.deepEqual(parseForumResources({data:[]},'仙逆'),[]);
});
test('archive jobs revalidate source, isolate users, coalesce clicks and only write the library after extraction validation',async t=>{
 await fs.mkdir('.local-runtime/tests',{recursive:true});const dir=await fs.mkdtemp('.local-runtime/tests/archive-jobs-');t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 let preparations=0,writes=0,release;
 const gate=new Promise(resolve=>release=resolve),user={username:'one'};
 const gateway={
  getShareDetails:async()=>({title:'仙逆',entries:[{fid:'a167',name:'167.zip',isArchive:true,archiveFormat:'zip',episodeNumber:167}]}),
  prepareArchiveImport:async(_input,_user,{state,checkpoint})=>{preparations++;await checkpoint({...state,owner:'one',stageFid:'tmp'});await gate;return {state:{...state,owner:'one'}};},
  finalizeArchiveImport:async()=>({item:{id:'quark:new',quarkFid:'new',title:'仙逆',category:'anime'},state:{owner:'one',published:true}}),
  cleanupArchiveStage:async()=>true
 };
 const original={quarkFid:'new',quarkPasscode:'1234'};
 const service=new ArchiveImportService(dir,{gateway,resourceSearch:{search:async()=>({merged_by_type:{quark:[{...publication,url:'https://pan.quark.cn/s/source'}]}})},userContext:()=>({mediaRepository:{all:()=>[original],save(item){assert.equal(item.quarkPasscode,'1234');writes++;}}})});
 const args={...input,shareUrl:'https://pan.quark.cn/s/source',archiveFid:'a167'};
 const [first,same]=await Promise.all([service.start(args,user),service.start(args,user)]);
 assert.equal(first.id,same.id);assert.equal(writes,0);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(preparations,1);
 await assert.rejects(service.get(first.id,{username:'other'}),{code:'ARCHIVE_JOB_NOT_FOUND'});
 release();await service.active.get(first.id);
 const finished=await service.get(first.id,user);assert.equal(finished.status,'success');assert.equal(writes,1);
 await service.start(args,user);assert.equal(preparations,1);assert.equal(writes,1);
 assert.doesNotMatch(JSON.stringify(finished),/stageFid|passcode|archivePassword|savedArchive/);
 assert.doesNotMatch(await fs.readFile(`${dir}/archive-jobs/${first.id}.json`,'utf8'),/quarkPasscode/);
});


test('解压后同集错片不会挡住有明确作品名的正片，但两个可确认版本仍需消歧', () => {
  const good = { ...episode, fileName: '仙逆.E167.2160p.mkv' };
  const wrong = { ...episode, fid: 'bad', fileName: '其他剧.E167.mkv', size: 100000 };
  assert.equal(selectArchiveEpisode([wrong, good], input, publication).fid, good.fid);
  assert.throws(() => selectArchiveEpisode([good, { ...good, fid: 'duplicate' }], input, publication), { code: 'ARCHIVE_EPISODE_UNCONFIRMED' });
});

test('跨年连载归档解压后只接受官方当集的唯一正片', () => {
 const request={title:'完美世界',category:'anime',year:'2021',episode:288};
 const row={work_title:request.title,category:'anime',year:'2025',latest_episode:288,source:'leoziyuan'};
 const video={...episode,fileName:'288 4K.mkv',episodeNumber:288,sourcePath:'/288'};
 const select=(files,archive='288.zip',latest=288)=>selectArchiveEpisode(files,request,row,archive,{officialLatest:latest});
 assert.equal(select([video]),video);
 for(const fn of [()=>select([video],'282-288.zip'),()=>select([video],'288.zip',287),()=>select([{...video,episodeNumber:287}]),()=>select([{...video,fileName:'288 预告.mp4'}]),()=>select([video,{...video,fid:'other'}])])assert.throws(fn);
});

test('跨年连载保存前重读发布、官方版本和实际目录，校验通过后才写片库', async t => {
 const dir = await fs.mkdtemp('/tmp/misty-packed-series-');
 t.after(() => fs.rm(dir,{recursive:true,force:true}));
 const user = {username:'viewer'}, root = 'W 綄 Meii. 丗 堺';
 const request = {title:'完美世界',year:'2021',category:'anime',episode:288,shareUrl:'https://pan.quark.cn/s/series',archiveFid:'selected'};
 const post = {url:request.shareUrl,work_title:request.title,year:'2025',category:'anime',latest_episode:288,source:'leoziyuan'};
 const entries = [['001-100.zip',1],['101-287.zip',101],['288.zip',288]].map(([name,n])=>({fid:n===288?'selected':String(n),name,episodeNumber:n,isArchive:true,size:100}));
 const works = [{title:request.title,year:'2021',category:'anime',platform:'腾讯视频',latestEpisode:289}];
 let preparations=0, written;
 const service=new ArchiveImportService(dir,{
  resourceSearch:{search:async()=>({merged_by_type:{quark:[post]}})},
  officialProgress:{lookup:async()=>({works})},
  gateway:{
   getShareDetails:async()=>({title:root,entries}),
   prepareArchiveImport:async input=>{assert.equal(input.archiveFid,'selected');preparations++;return {state:{}};},
   finalizeArchiveImport:async(prepared,input,row,user,options)=>{
    const f={fid:'video',fileName:'288 4K.mkv',episodeNumber:288,sourcePath:'/288'};
    assert.equal(selectArchiveEpisode([f],input,row,'288.zip',options),f);
    return {item:{title:input.title,year:input.year,quarkFid:'saved'},state:{}};
   },
   cleanupArchiveStage:async()=>{}
  },userContext:()=>({mediaRepository:{save:item=>{written=item;}}})
 });
 const run=async()=>{const j=await service.start(request,user);await service.active.get(j.id);return service.get(j.id,user);};
 works.push({...works[0],year:'2025'});
 assert.equal((await run()).status,'failed');assert.equal(preparations,0);
 works.pop();const range=entries.shift();
 assert.equal((await run()).status,'failed');assert.equal(preparations,0);
 entries.unshift(range);
 assert.equal((await run()).status,'success');assert.equal(preparations,1);assert.equal(written.year,'2021');
});
