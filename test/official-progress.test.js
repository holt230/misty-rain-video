import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'esbuild';
import { OfficialProgressService, parseOfficialProgress, confirmOfficialLatest } from '../server/officialProgress.js';
const doupo=JSON.parse(fs.readFileSync('test/fixtures/official-progress/doupo.json','utf8'));
const xianni=JSON.parse(fs.readFileSync('test/fixtures/official-progress/xianni.json','utf8'));
const compiled=await build({entryPoints:['src/services/officialProgress.ts'],bundle:true,write:false,format:'esm',define:{'import.meta.env.BASE_URL':'"/"'},logLevel:'silent'});
const {chooseOfficialProgress,confirmedEpisodeTitles,readOfficialProgress}=await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);

test('分季发布帖保留唯一同名动漫的官方进度，不替同名翻拍选择版本', () => {
 const word = '完美世界';
 const original = {id: 'series', title: word, category: 'anime', year: '2021', platform: '腾讯视频', latestEpisode: 288};
 const post = {title: word + ' 第五季 (2024)', workTitle: word + ' 第五季', category: 'anime', year: '2024', source: 'quark4k'};
 assert.equal(chooseOfficialProgress({works: [original]}, word, 'anime', [post], '2021'), original);
 assert.equal(chooseOfficialProgress({works: [original, {...original, id: 'remake', year: '2024'}]}, word, 'anime', [post], '2021'), undefined);
});

test('真实腾讯目录：斗破为219正片而非230目录条目，仙逆168为预告只取167',()=>{
 const finished=parseOfficialProgress(doupo,'斗破苍穹','anime');
 assert.equal(finished.length,1);assert.equal(finished[0].latestEpisode,219);assert.equal(finished[0].totalEpisodes,219);assert.equal(finished[0].completed,true);
 const ongoing=parseOfficialProgress(xianni,'仙逆','anime');
 assert.equal(ongoing[0].latestEpisode,167);assert.equal(ongoing[0].totalEpisodes,undefined);assert.equal(ongoing[0].completed,false);
 assert.match(ongoing[0].sourceUrl,/^https:\/\/v\.qq\.com\//);
 const withTotal=structuredClone(xianni);withTotal.data.areaBoxList[0].itemList[0].videoInfo.subjectDoc={videoNum:180};
 assert.equal(parseOfficialProgress(withTotal,'仙逆','anime')[0].totalEpisodes,180);
});

test('不把同名电视剧、短视频、外站剧集和别的专辑当作官方动漫进度',()=>{
 assert.deepEqual(parseOfficialProgress(doupo,'斗破苍穹','tv'),[]);
 for(const mutate of [r=>r.doc.dataType=1,r=>r.videoInfo.title='斗破苍穹总集篇',r=>r.videoInfo.episodeSites[0].enName='qiyi',r=>r.videoInfo.episodeSites[0].episodeInfoList.forEach(e=>e.url=e.url.replace('v.qq.com','evil.example'))]){
  const d=structuredClone(doupo);mutate(d.data.areaBoxList[0].itemList[0]);assert.deepEqual(parseOfficialProgress(d,'斗破苍穹'),[]);
 }
});

test('多个官方版本按实际作品名与类型对应，不拿真人剧或旧季度进度替代年番',()=>{
 const work=parseOfficialProgress(doupo,'斗破苍穹')[0];
 const other={...work,id:'other',title:'斗破苍穹',category:'tv',latestEpisode:45,year:'2018'};
 const data={works:[work,other]};
 assert.equal(chooseOfficialProgress(data,'斗破苍穹','all',[{workTitle:'斗破苍穹年番',title:'斗破苍穹年番',category:'anime',year:'2022'}]).id,work.id);
 assert.equal(chooseOfficialProgress(data,'斗破苍穹','all',[]),undefined);
 assert.equal(chooseOfficialProgress(data,'斗破苍穹','tv',[]).id,'other');
 assert.equal(chooseOfficialProgress({works:[{...work,title:'斗破苍穹 第1季'}]},'斗破苍穹','anime',[{workTitle:'斗破苍穹年番',category:'anime',title:'斗破苍穹年番'}]),undefined);
});

test('官方搜索只给出前11集时读取最后分页，不把第一页或预告当作最新',async()=>{
 const work={id:'324olz7ilvo2j5f',title:'吞噬星空',latestEpisode:11,completed:false};
 const context=`cid=${work.id}&episode_begin=241&episode_end=250`;
 const episode=(n,trailer='0')=>({item_params:{cid:work.id,title:String(n),vid:`x${String(n).padStart(10,'0')}`,is_trailer:trailer}});
 const first={module_list_datas:[{module_datas:[{module_params:{desk_module_type:'episode_list',is_all_data:'true',has_next:'false',sub_title:'更新至249集',tabs:JSON.stringify([{begin:1,end:30,selected:true,page_context:`cid=${work.id}`},{begin:241,end:250,page_context:context}])},item_data_lists:{item_datas:[episode(1),episode(11)]}}]}]};
 const last={module_list_datas:[{module_datas:[{item_data_lists:{item_datas:[episode(248),episode(249),episode(250,'1')]}}]}]};
 const calls=[];
 const confirmed=await confirmOfficialLatest({page:async(_id,selected)=>{calls.push(selected);return selected===context?last:first;}},work);
 assert.equal(confirmed.latestEpisode,249);assert.equal(calls.length,2);
 await assert.rejects(confirmOfficialLatest({page:async(_id,selected)=>{if(selected===context)throw new Error('network');return first;}},work));
});

test('官方访问失败不回旧进度，不制造总集数，也不无限阻塞搜索',async()=>{
 let ok=true;
 const service=new OfficialProgressService({timeoutMs:10,fetchImpl:async()=>ok?Response.json(doupo):new Promise(()=>{})});
 assert.equal((await service.lookup('斗破苍穹')).works[0].latestEpisode,219);
 ok=false;const failed=await service.lookup('斗破苍穹');assert.equal(failed.status,'unavailable');assert.deepEqual(failed.works,[]);
});

test('客户端官方接口挂起也受限，取消后返回未知且不阻塞新搜索',async t=>{
 const controller=new AbortController();let upstreamSignal;
 t.mock.method(globalThis,'fetch',async(_url,init)=>{upstreamSignal=init.signal;return new Promise(()=>{});});
 const pending=readOfficialProgress('斗破苍穹','anime',controller.signal);
 controller.abort();const result=await pending;
 assert.equal(upstreamSignal.aborted,true);assert.equal(result.status,'unavailable');assert.deepEqual(result.works,[]);
});

test('播放页按腾讯已确认正片编号读取副标题，预告及错误版本不能提供名字', async () => {
 const id='mzc002006266llu', title='多喜一家人', vid='abcde123456';
 const search={ret:0,data:{normalList:{itemList:[{doc:{id,dataType:2},videoInfo:{title,typeName:'电视剧',year:2026,
   imgTag:{tag:{text:'全2集'}},episodeSites:[{enName:'qq',episodeInfoList:[{id:vid,title:'2',url:`https://v.qq.com/x/cover/${id}/${vid}.html`}]}]}}]}}};
 const full={ret:0,data:{module_list_datas:[{module_datas:[{item_data_lists:{item_datas:[
   {item_params:{cid:id,title:'01',vid:'uvwxyz12345',play_title:title+' 第01集',video_subtitle:'家里来了新消息'}},
   {item_params:{cid:id,title:'02',vid,play_title:title+' 第02集',video_subtitle:''}},
   {item_params:{cid:id,title:'02',vid:'klmno123456',is_trailer:'1',video_subtitle:'不该显示的标题'}}
 ]}}]}]}};
 const calls=[];
 const service=new OfficialProgressService({fetchImpl:async url=>{
   const details=url.includes('/GetPageData');calls.push(details);return Response.json(details?full:search);
 }});
 const normal=await service.lookup(title,{category:'tv'});
 assert.deepEqual(calls,[false]);assert.equal(normal.works[0].episodeTitles,undefined);
 const enriched=await service.lookup(title,{category:'tv',includeEpisodeTitles:true});
 assert.deepEqual(enriched.works[0].episodeTitles,{1:'家里来了新消息'});
 const different={...enriched.works[0],year:'2015',episodeTitles:{2:'旧版标题'}};
 assert.deepEqual(confirmedEpisodeTitles({works:[...enriched.works,different]},enriched.works[0],title),{1:'家里来了新消息'});
 assert.deepEqual(confirmedEpisodeTitles(enriched,enriched.works[0],title+' 第二季'),{});
});

test('跨年连载合订发布需要唯一的官方版本且不能超过已播进度', () => {
 const original={id:'a',title:'完美世界',category:'anime',year:'2021',platform:'腾讯视频',latestEpisode:289};
 const row={title:'完美世界 (2025) 更288集',workTitle:'完美世界',category:'anime',year:'2025',latestEpisode:288,source:'leoziyuan'};
 const check=(works,post=row)=>chooseOfficialProgress({works},original.title,'anime',[post],'2021');
 assert.equal(check([original]),original);
 assert.equal(check([original,{...original,id:'b',year:'2023'}]),undefined);
 assert.equal(check([original],{...row,latestEpisode:290}),undefined);
});

test('腾讯综艺按正片期数提取最新与总期数，排除加更/先导/预告并读取末分页', async () => {
 const id='mzc002001bk7moh', title='现在就出发 第4季';
 const search={ret:0,data:{normalList:{itemList:[{doc:{id,dataType:2},videoInfo:{title,typeName:'综艺',year:2026,
   subjectDoc:{videoNum:10},episodeSites:[{enName:'qq',episodeInfoList:[
     {id:'a1234567890',title:'第3期下：正片内容',url:`https://v.qq.com/x/cover/${id}/a1234567890.html`},
     {id:'b1234567890',title:'第4期加更：花絮',url:`https://v.qq.com/x/cover/${id}/b1234567890.html`},
     {id:'c1234567890',title:'第5期上：预告',is_trailer:'1',url:`https://v.qq.com/x/cover/${id}/c1234567890.html`}
   ]}]}}]}}};
 const parsed=parseOfficialProgress(search,title,'variety');
 assert.equal(parsed.length,1);
 assert.equal(parsed[0].category,'variety');
 assert.equal(parsed[0].latestEpisode,3);
 assert.equal(parsed[0].totalEpisodes,10);

 const ctx2=`cid=${id}&page_num=1`;
 const page1={module_list_datas:[{module_datas:[{module_params:{desk_module_type:'episode_list',is_all_data:'false',has_next:'true',
   tabs:JSON.stringify([{begin:1,end:30,selected:true,page_context:`cid=${id}&page_num=0`},{begin:31,end:39,selected:false,page_context:ctx2}])},
   item_data_lists:{item_datas:[{item_params:{cid:id,vid:'a1234567890',title:'第1期上：开始',is_trailer:'0'}}]}}]}]};
 const page2={module_list_datas:[{module_datas:[{module_params:{desk_module_type:'episode_list',is_all_data:'true',has_next:'false'},
   item_data_lists:{item_datas:[
     {item_params:{cid:id,vid:'d1234567890',title:'第9期下：正片',is_trailer:'0'}},
     {item_params:{cid:id,vid:'e1234567890',title:'第10期加更：衍生',is_trailer:'0'}},
     {item_params:{cid:id,vid:'f1234567890',title:'第10期上：预告',is_trailer:'1'}}
   ]}}]}]};
 const confirmed=await confirmOfficialLatest({page:async(_id,ctx)=>ctx===ctx2?page2:page1},parsed[0]);
 assert.equal(confirmed.latestEpisode,9);
 assert.equal(confirmed.totalEpisodes,10);
 assert.equal(confirmed.sourceUrl,`https://v.qq.com/x/cover/${id}/d1234567890.html`);
});
