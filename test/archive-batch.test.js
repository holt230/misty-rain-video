import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArchiveBatchService } from '../server/archiveBatch.js';
import { ArchiveImportService } from '../server/archiveImport.js';

const user = { username: 'viewer', folder: 'viewer', role: 'user' };
const url = 'https://pan.quark.cn/s/verified';
const input = { title: '折月亮', category: 'tv', year: '2026', shareUrl: url, quarkFid: 'old-library' };
const row = { url, source: 'quark4k', work_title: '折月亮', category: 'tv', year: '2026' };
const official = { works: [{ title: '折月亮', category: 'tv', year: '2026', latestEpisode: 27, platform: '爱奇艺' }] };

async function fixture(t, { failEpisode = 0, holdFirst = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'misty-archive-batch-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const stored = new Set(Array.from({ length: 9 }, (_, index) => index + 19));
  const calls = [], saved = new Map(), active = new Map();
  const entries = [
    { fid: 'hdr', name: '4K HDR', isDirectory: true },
    { fid: 'dv', name: '4K DV', isDirectory: true },
    ...['hdr', 'dv'].flatMap(quality => Array.from({ length: 27 }, (_, index) => ({
      fid: `${quality}-${index + 1}`, parentFid: quality, ancestorFids: [quality], name: `${index + 1}.zip`,
      isArchive: true, episodeNumber: index + 1, size: quality === 'hdr' ? 10 : 20
    })))
  ];
  let release, markStarted;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { markStarted = resolve; });
  const gateway = {
    async describeArchiveLibrary(request, who) {
      assert.equal(who.username, user.username);
      if (request.quarkFid && request.quarkFid !== 'old-library') throw Object.assign(new Error('wrong folder'), { code: 'ARCHIVE_TARGET_CHANGED' });
      return { quarkFid: 'old-library', episodes: [...stored].map(episodeNumber => ({ episodeNumber })) };
    },
    async getArchiveCapabilities() { return { isAuthenticated: true, isSvip: true, freeBytes: 100000 }; },
    async getShareDetails() { return { title: 'Z 这越亮', entries }; }
  };
  const archiveImport = {
    active,
    async start(request) {
      calls.push(request); const id = `child-${request.episode}`;
      const task = (async () => {
        markStarted();
        if (holdFirst && request.episode === 1) await gate;
        if (request.episode === failEpisode && calls.filter(call => call.episode === failEpisode).length === 1) {
          saved.set(id, { id, status: 'failed', message: '解压失败', error: { code: 'QUARK_ARCHIVE_FAILED', message: '解压失败' } });
          return;
        }
        stored.add(request.episode);
        saved.set(id, { id, status: 'success', media: { quarkFid: 'old-library' }, cleanupPending: false });
      })().finally(() => active.delete(id));
      active.set(id, task);
      return { id, status: 'running' };
    },
    async get(id) { return saved.get(id) || { id, status: 'running' }; }
  };
  const service = new ArchiveBatchService(dir, { gateway, archiveImport,
    catalog: { knownPlatforms: async () => [] }, officialProgress: { lookup: async () => official },
    resourceSearch: { search: async () => ({ merged_by_type: { quark: [row] } }) } });
  return { service, gateway, archiveImport, entries, stored, calls, release, started, dir };
}

test('已有19～27集时只补1～18集，选择同一较小画质并保留原片库目录', async t => {
  const f = await fixture(t);
  const preview = await f.service.preview(input, user);
  assert.equal(preview.officialLatest, 27);
  assert.deepEqual(preview.existingEpisodes, Array.from({ length: 9 }, (_, index) => index + 19));
  assert.deepEqual(preview.plannedEpisodes, Array.from({ length: 18 }, (_, index) => index + 1));
  assert.equal(preview.totalArchiveBytes, 180);
  assert.deepEqual(preview.qualities, ['4K HDR']);
  assert.equal(preview.canStart, true);
  const job = await f.service.start({ ...input, token: preview.token }, user);
  await f.service.active.get(job.id);
  const result = await f.service.get(job.id, user);
  assert.equal(result.status, 'success'); assert.equal(result.targetFid, 'old-library');
  assert.equal(result.completedEpisodes.length, 18); assert.equal(f.stored.size, 27);
  assert.deepEqual(f.calls.map(call => call.episode), Array.from({ length: 18 }, (_, index) => index + 1));
  assert.ok(f.calls.every(call => call.quarkFid === 'old-library' && call.archiveFid.startsWith('hdr-')));
  assert.doesNotMatch(JSON.stringify(result), /archiveFid|shareUrl|passcode/);
});

test('TG发布标题与实际混写目录共同核对后，整剧计划可使用直接视频且仍需齐集',async t=>{
 const f=await fixture(t);
 f.service.resourceSearch.search=async()=>({merged_by_type:{quark:[{...row,source:'Quark_Movies'}]}});
 const entries=Array.from({length:27},(_,i)=>({fid:`v${i+1}`,name:`E${i+1}.mp4`,episodeNumber:i+1,isVideo:true,size:10,identityTag:`proof-${i+1}`}));
 f.gateway.getShareDetails=async()=>({title:'Z折Y亮',entries});
 const plan=await f.service.preview(input,user);
 assert.equal(plan.canStart,true);assert.deepEqual(plan.plannedEpisodes,Array.from({length:18},(_,i)=>i+1));
 assert.equal(plan.totalVideoBytes,180);assert.equal(plan.totalArchiveBytes,0);
 entries.splice(0,1);
 const missing=await f.service.preview(input,user);
 assert.equal(missing.canStart,false);assert.deepEqual(missing.missingEpisodes,[1]);
 assert.equal(f.calls.length,0);
});

test('来源缺一集或容量不足时只给出原因，不启动部分补集', async t => {
  const f = await fixture(t);
  for (let i = f.entries.length - 1; i >= 0; i--) if (f.entries[i].episodeNumber === 17) f.entries.splice(i, 1);
  const missing = await f.service.preview(input, user);
  assert.deepEqual(missing.missingEpisodes, [17]); assert.equal(missing.canStart, false);
  await assert.rejects(f.service.start({ ...input, token: missing.token }, user), { code: 'ARCHIVE_BATCH_INCOMPLETE' });
  assert.equal(f.calls.length, 0);
  f.gateway.getArchiveCapabilities = async () => ({ isAuthenticated: true, isSvip: true, freeBytes: 1 });
  f.entries.push({ fid: 'hdr-17', parentFid: 'hdr', ancestorFids: ['hdr'], name: '17.zip', isArchive: true, episodeNumber: 17, size: 10 });
  const noSpace = await f.service.preview(input, user);
  assert.equal(noSpace.canStart, false); assert.match(noSpace.reason, /空间/);
  assert.equal(f.calls.length, 0);
});

test('片库补集覆盖相同优先 SDR 标注，少一集时仍优先能找齐的版本', async t => {
  const f = await fixture(t);
  f.entries.find(item => item.fid === 'dv').name = '1080P SDR';
  const compatible = await f.service.preview(input, user);
  assert.deepEqual(compatible.qualities, ['1080P SDR']);
  assert.equal(compatible.totalArchiveBytes, 360);
  f.entries.splice(f.entries.findIndex(item => item.fid === 'dv-1'), 1);
  const complete = await f.service.preview(input, user);
  assert.deepEqual(complete.qualities, ['4K HDR']);
  assert.deepEqual(complete.missingEpisodes, []);
});

test('预览后片源变化必须重新核对，不能使用过时计划启动', async t => {
  const f = await fixture(t), preview = await f.service.preview(input, user);
  f.entries.find(entry => entry.fid === 'hdr-1').size = 11;
  await assert.rejects(f.service.start({ ...input, token: preview.token }, user), { code: 'ARCHIVE_PLAN_CHANGED' });
  assert.equal(f.calls.length, 0);
});

test('一集失败后可继续原任务，只补剩余剧集并保留进度', async t => {
  const f = await fixture(t, { failEpisode: 3 }), preview = await f.service.preview(input, user);
  const job = await f.service.start({ ...input, token: preview.token }, user);
  await f.service.active.get(job.id);
  const result = await f.service.get(job.id, user);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.completedEpisodes, [1, 2]);
  assert.deepEqual(f.calls.map(call => call.episode), [1, 2, 3]);
  const newUrl = 'https://pan.quark.cn/s/replacement';
  f.service.resourceSearch.search = async () => ({ merged_by_type: { quark: [{ ...row, url: newUrl }] } });
  f.service.officialProgress.lookup = async () => { throw Error('official temporarily unavailable'); };
  await assert.rejects(f.service.resume(job.id, { username: 'other' }), { code: 'ARCHIVE_JOB_NOT_FOUND' });
  const [resumed, duplicate] = await Promise.all([f.service.resume(job.id, user), f.service.resume(job.id, user)]);
  assert.equal(resumed.id, job.id); assert.equal(duplicate.id, job.id);
  assert.equal(resumed.total, 18); assert.deepEqual(resumed.completedEpisodes, [1, 2]);
  await f.service.active.get(job.id);
  const done = await f.service.get(job.id, user);
  assert.equal(done.status, 'success'); assert.equal(done.completedEpisodes.length, 18);
  assert.equal(f.stored.size, 27);
  assert.deepEqual(f.calls.slice(3).map(call => call.episode), Array.from({ length: 16 }, (_, index) => index + 3));
  assert.ok(f.calls.slice(3).every(call => call.shareUrl === newUrl && call.quarkFid === 'old-library'));
});

test('任务隔离账号，可在当前集完成后停止，重复点击不会开启第二个任务', async t => {
  const f = await fixture(t, { holdFirst: true }), preview = await f.service.preview(input, user);
  const [first, duplicate] = await Promise.all([
    f.service.start({ ...input, token: preview.token }, user), f.service.start({ ...input, token: preview.token }, user)
  ]);
  assert.equal(first.id, duplicate.id); await f.started;
  await assert.rejects(f.service.stop(first.id, { username: 'other' }), { code: 'ARCHIVE_JOB_NOT_FOUND' });
  await f.service.stop(first.id, user); f.release(); await f.service.active.get(first.id);
  const result = await f.service.get(first.id, user);
  assert.equal(result.status, 'paused'); assert.deepEqual(result.completedEpisodes, [1]);
  assert.equal(f.calls.length, 1); assert.equal(f.stored.has(1), true);
  const restarted = new ArchiveBatchService(f.dir, {
    gateway: f.gateway, archiveImport: f.archiveImport, catalog: f.service.catalog,
    officialProgress: f.service.officialProgress, resourceSearch: f.service.resourceSearch
  });
  const resumed = await restarted.resume(first.id, user);
  assert.equal(resumed.id, first.id); assert.deepEqual(resumed.completedEpisodes, [1]);
  await restarted.active.get(first.id);
  assert.equal((await restarted.get(first.id, user)).status, 'success');
  assert.deepEqual(f.calls.map(call => call.episode), Array.from({ length: 18 }, (_, index) => index + 1));
});

test('官方集数不能唯一确认时不会把资源标题当作全集证明', async t => {
  const f = await fixture(t);
  f.service.officialProgress.lookup = async () => ({ works: [official.works[0], { ...official.works[0], year: '2025' }] });
  await assert.rejects(f.service.preview({ ...input, year: '' }, user), { code: 'OFFICIAL_PROGRESS_UNAVAILABLE' });
  assert.equal(f.calls.length, 0);
});

test('央视频33集与只找到30集分别展示，不能启动缺集或版本不明的补集', async t => {
  const f = await fixture(t);
  const ysp = { ...official.works[0], platform: '央视频', latestEpisode: 33 };
  f.service.officialProgress.lookup = async () => ({ works: [ysp] });
  for (const number of [28, 29, 30]) {
    f.entries.push({ ...f.entries.find(item => item.fid === 'hdr-27'), fid: 'hdr-' + number, name: number + '.zip', episodeNumber: number });
  }
  const preview = await f.service.preview(input, user);
  assert.equal(preview.officialLatest, 33); assert.equal(preview.officialPlatform, '央视频');
  assert.deepEqual(preview.missingEpisodes, [31, 32, 33]); assert.equal(preview.canStart, false);
  await assert.rejects(f.service.start({ ...input, token: preview.token }, user), { code: 'ARCHIVE_BATCH_INCOMPLETE' });
  f.service.officialProgress.lookup = async () => ({ works: [ysp, { ...ysp, platform: '优酷', latestEpisode: 30 }] });
  await assert.rejects(f.service.preview(input, user), { code: 'OFFICIAL_EDITION_AMBIGUOUS' });
  assert.equal(f.calls.length, 0);
});

test('已移除目录的旧补集记录按 FID 退出列表，网盘暂时不可用时保留记录', async t => {
  const f = await fixture(t, { failEpisode: 1 });
  const preview = await f.service.preview(input, user);
  const job = await f.service.start({ ...input, token: preview.token }, user);
  await f.service.active.get(job.id);
  const visible = new Set(['old-library']);
  f.gateway.libraryFolderIds = async () => visible;
  assert.equal((await f.service.list(user))[0].status, 'failed');
  visible.delete('old-library');
  visible.add('different-folder');
  assert.deepEqual(await f.service.list(user), []);
  f.gateway.describeArchiveLibrary = async () => { throw Object.assign(new Error('原片库目录已变化'), { code: 'ARCHIVE_TARGET_CHANGED' }); };
  await assert.rejects(f.service.resume(job.id, user), { code: 'ARCHIVE_TARGET_CHANGED' });
  f.gateway.libraryFolderIds = async () => { throw new Error('temporarily unavailable'); };
  assert.equal((await f.service.list(user))[0].id, job.id);
});

test('同名同年的多个真实来源可以补齐缺口，其他年份不会混入', async t => {
  const f = await fixture(t), otherUrl = 'https://pan.quark.cn/s/other';
  for (let i = f.entries.length - 1; i >= 0; i--) if (f.entries[i].episodeNumber === 17) f.entries.splice(i, 1);
  let otherYear = '2026';
  f.service.resourceSearch.search = async () => ({ merged_by_type: { quark: [row, { ...row, url: otherUrl, year: otherYear }] } });
  f.gateway.getShareDetails = async ({ shareUrl }) => shareUrl === url ? { title: '折月亮', entries: f.entries } : { title: '折月亮', entries: [
    { fid: 'other-folder', name: '4K HDR', isDirectory: true },
    { fid: 'other-17', parentFid: 'other-folder', ancestorFids: ['other-folder'], name: '17.zip', isArchive: true, episodeNumber: 17, size: 11 }
  ] };
  const compatible = await f.service.preview(input, user);
  assert.equal(compatible.canStart, true); assert.deepEqual(compatible.missingEpisodes, []);
  assert.equal(compatible.plannedEpisodes.length, 18);
  otherYear = '2025';
  const differentEdition = await f.service.preview(input, user);
  assert.equal(differentEdition.canStart, false); assert.deepEqual(differentEdition.missingEpisodes, [17]);
});

test('继续查第九条直到补齐，搜索上限不会误报已查完', async t => {
  const f = await fixture(t);
  const urls = Array.from({ length: 37 }, (_, i) => `https://pan.quark.cn/s/verified${String(i + 1).padStart(2, '0')}`);
  const without17 = f.entries.filter(entry => entry.episodeNumber !== 17);
  const sourceRows = urls.map(url => ({ ...row, url }));
  let supplying = urls[8];
  f.service.resourceSearch.search = async () => ({ merged_by_type: { quark: sourceRows } });
  const calls = [];
  f.gateway.getShareDetails = async ({ shareUrl }) => {
    calls.push(shareUrl);
    return { title: '折月亮', entries: shareUrl === supplying ? f.entries : without17 };
  };
  const preview = () => f.service.preview({ ...input, shareUrl: 'https://pan.quark.cn/s/noLongerListed' }, user);
  const complete = await preview();
  assert.ok(calls.includes(urls[8]));
  assert.equal(complete.canStart, true);

  supplying = urls[36];
  calls.length = 0;
  const limited = await preview();
  assert.equal(calls.length, 36);
  assert.equal(limited.canStart, false);
  assert.deepEqual(limited.missingEpisodes, [17]);
  assert.equal(limited.searchIncomplete, true);
  assert.match(limited.reason, /未核对完/);

  sourceRows.pop();
  const exhausted = await preview();
  assert.deepEqual(exhausted.missingEpisodes, [17]);
  assert.equal(exhausted.searchIncomplete, false);
  assert.doesNotMatch(exhausted.reason, /未核对完/);
});

test('已核实目录别名的直接视频可与压缩包组合补全集，并追加到原目录', async t => {
  const f = await fixture(t), otherUrl = 'https://pan.quark.cn/s/video';
  for (let i = f.entries.length - 1; i >= 0; i--) if (f.entries[i].episodeNumber === 17) f.entries.splice(i, 1);
  f.service.resourceSearch.search = async () => ({ merged_by_type: { quark: [row, { ...row, source: 'erxiaopan', url: otherUrl }] } });
  const directory = '【Z】折丨Y越亮';
  const folder = { fid: 'folder-video', name: directory, isDirectory: true };
  f.gateway.getShareDetails = async ({ shareUrl }) => shareUrl === url ? { title: '折月亮', entries: f.entries } : { title: directory, entries: [
    folder,
    { fid: 'video-17', parentFid: 'folder-video', ancestorFids: ['folder-video'], name: '17-4K.mp4', isVideo: true, episodeNumber: 17, size: 15 }
  ] };
  let direct;
  f.gateway.importShare = async request => { direct = request; f.stored.add(17); return { item: { quarkFid: 'old-library', title: '折月亮', category: 'tv' } }; };
  let persisted;
  f.service.userContext = () => ({ mediaRepository: { all: () => [{ quarkFid: 'old-library', quarkShareUrl: 'old-source' }], save: item => { persisted = item; } } });
  folder.name = '其他电视剧';
  const mismatched = await f.service.preview(input, user);
  assert.equal(mismatched.canStart, false);
  assert.deepEqual(mismatched.missingEpisodes, [17]);
  folder.name = directory;
  const preview = await f.service.preview(input, user);
  assert.equal(preview.canStart, true); assert.equal(preview.totalVideoBytes, 15); assert.deepEqual(preview.missingEpisodes, []);
  const job = await f.service.start({ ...input, token: preview.token }, user); await f.service.active.get(job.id);
  assert.equal((await f.service.get(job.id, user)).status, 'success');
  assert.equal(direct.appendToFid, 'old-library'); assert.deepEqual(direct.quarkSelectionFids, ['video-17']);
  assert.deepEqual(direct.quarkRequiredEpisodes, [17]); assert.equal(persisted.quarkShareUrl, 'old-source');
  assert.equal(direct.quarkVerifiedShareTitle, directory);
});

test('服务重启后未完成任务标记暂停，已完成集数和原目录保留', async t => {
  const f = await fixture(t);
  const id = 'a'.repeat(32);
  await f.service.persist({ id, owner: user.username, input: { title: input.title, category: 'tv' }, targetFid: 'old-library',
    officialLatest: 27, items: [{ episode: 1 }, { episode: 2 }], completedEpisodes: [1], currentEpisode: 2,
    cleanupPendingCount: 0, status: 'running', message: '处理中' });
  const restored = new ArchiveBatchService(f.dir, { gateway: f.gateway, archiveImport: f.archiveImport,
    catalog: f.service.catalog, officialProgress: f.service.officialProgress, resourceSearch: f.service.resourceSearch });
  const job = await restored.get(id, user);
  assert.equal(job.status, 'paused'); assert.equal(job.targetFid, 'old-library');
  assert.deepEqual(job.completedEpisodes, [1]); assert.match(job.message, /已保存的剧集仍在片库/);
  assert.equal(f.calls.length, 0);
});

test('批量任务串联真实单集任务服务，逐集核对后保留原来源和目录', async t => {
  const f = await fixture(t);
  let copied = 0, cleaned = 0;
  let record = { quarkFid: 'old-library', title: '折月亮', category: 'tv', year: '2026',
    quarkShareUrl: 'https://pan.quark.cn/s/original', poster: 'old-poster' };
  const userContext = () => ({ mediaRepository: { all: () => [record], save: item => { record = { ...record, ...item }; } } });
  f.gateway.prepareArchiveImport = async (request, who, { state, checkpoint }) => {
    copied++; const next = { ...state, owner: who.username, prepared: true, episode: request.episode };
    await checkpoint(next); return { state: next };
  };
  f.gateway.finalizeArchiveImport = async (prepared, request, publication, _who, { checkpoint }) => {
    assert.equal(publication.work_title, '折月亮'); assert.equal(request.quarkFid, 'old-library');
    f.stored.add(request.episode);
    const state = { ...prepared.state, published: true, targetFid: 'old-library' }; await checkpoint(state);
    return { item: { quarkFid: 'old-library', title: '折月亮', category: 'tv', quarkShareUrl: url,
      quarkArchiveImported: true, quarkArchiveEpisode: request.episode }, state };
  };
  f.gateway.cleanupArchiveStage = async () => { cleaned++; return true; };
  f.service.userContext = userContext;
  f.service.archiveImport = new ArchiveImportService(f.dir, { gateway: f.gateway,
    resourceSearch: f.service.resourceSearch, userContext });
  const preview = await f.service.preview(input, user);
  const job = await f.service.start({ ...input, token: preview.token }, user); await f.service.active.get(job.id);
  assert.equal((await f.service.get(job.id, user)).status, 'success');
  assert.equal(copied, 18); assert.equal(cleaned, 18); assert.equal(f.stored.size, 27);
  assert.equal(record.quarkFid, 'old-library'); assert.equal(record.quarkShareUrl, 'https://pan.quark.cn/s/original');
  assert.equal(record.poster, 'old-poster'); assert.equal(record.quarkArchiveImported, undefined);
});

test('发布页与文件名均确认同一部剧时，无需完整分享目录名即可生成补集计划', async t => {
  const f = await fixture(t);
  f.service.resourceSearch.search = async () => ({ merged_by_type: { quark: [{ ...row, source: 'erxiaopan' }] } });
  const root = { fid: 'encoded', name: '匿名分享', isDirectory: true };
  const files = Array.from({ length: 27 }, (_, i) => ({ fid: 'episode-' + (i + 1),
    name: `折月亮.2026.E${i + 1}.mp4`, isVideo: true, size: 100, episodeNumber: i + 1, ancestorFids: [root.fid] }));
  f.gateway.getShareDetails = async () => ({ title: root.name, entries: [root, ...files] });
  const preview = await f.service.preview(input, user);
  assert.equal(preview.canStart, true);
  assert.equal(preview.totalVideoBytes, 1800);
  assert.deepEqual(preview.missingEpisodes, []);
  for (const name of ['其他作品.2026.E1.mp4', '折月亮.2026.S00E01.mp4', '折月亮.2026.S02E01.mp4']) {
    files[0].name = name;
    const blocked = await f.service.preview(input, user);
    assert.equal(blocked.canStart, false, name);
    assert.deepEqual(blocked.missingEpisodes, [1]);
    assert.deepEqual(blocked.plannedEpisodes, Array.from({ length: 17 }, (_, i) => i + 2));
  }
});


test('补集可从匹配到官方别名的目录读取编号文件，保持原有全集核对', async t => {
  const f = await fixture(t);
  f.service.catalog.matchingAliases = async work => {
    assert.deepEqual(work, { title: '折月亮', category: 'tv', year: '2026' });
    return ['Moonlight Contract'];
  };
  f.service.resourceSearch.search = async () => ({ merged_by_type: { quark: [{ ...row, source: 'erxiaopan' }] } });
  const root = { fid: 'series', name: 'Moonlight Contract 2026', isDirectory: true };
  const files = Array.from({ length: 27 }, (_, index) => ({
    fid: 'episode-' + (index + 1), parentFid: root.fid, ancestorFids: [root.fid],
    name: `E${index + 1}.mp4`, isVideo: true, size: 100, episodeNumber: index + 1
  }));
  f.gateway.getShareDetails = async () => ({ title: root.name, entries: [root, ...files] });
  const preview = await f.service.preview(input, user);
  assert.equal(preview.canStart, true);
  assert.deepEqual(preview.missingEpisodes, []);
  files.splice(5, 1);
  const incomplete = await f.service.preview(input, user);
  assert.equal(incomplete.canStart, false);
  assert.deepEqual(incomplete.missingEpisodes, [6]);
});


test('MP4 与 ZIP 覆盖和色彩相同，预览选择直接文件；修改已选文件须重做预览', async t => {
  const f = await fixture(t);
  const direct = f.entries.filter(entry => entry.parentFid === 'hdr').map(entry => ({ ...entry,
    fid: 'direct-' + entry.episodeNumber, identityTag: 'first', name: entry.episodeNumber + '.mp4', isArchive: false, isVideo: true, size: 50 }));
  f.entries.push(...direct);
  const preview = await f.service.preview(input, user);
  assert.equal(preview.canStart, true);
  assert.equal(preview.totalVideoBytes, 18 * 50);
  assert.equal(preview.totalArchiveBytes, 0);
  direct[0].identityTag = 'changed';
  await assert.rejects(f.service.start({ ...input, token: preview.token }, user), { code: 'ARCHIVE_PLAN_CHANGED' });
  assert.equal(f.calls.length, 0);
});

test('后台自动补集按官方进度增量补齐直传视频与压缩包，已同步跳过搜索并遵守空间与非SVIP限制', async t => {
  const f = await fixture(t);
  f.stored.clear();
  for (let ep = 1; ep <= 8; ep += 1) f.stored.add(ep);
  f.service.officialProgress = { lookup: async () => ({ works: [{ title: '折月亮', category: 'tv', year: '2026', latestEpisode: 12, totalEpisodes: 27, completed: false, platform: '爱奇艺' }] }) };
  let searchCount = 0;
  const importedVideos = [];
  f.service.userContext = () => ({ mediaRepository: { all: () => [], save: () => {} } });
  f.gateway.importShare = async req => {
    importedVideos.push(req);
    for (const ep of req.quarkRequiredEpisodes || []) f.stored.add(ep);
    return { item: { quarkFid: req.appendToFid, title: req.title, category: req.category } };
  };
  f.service.resourceSearch.search = async (_kw, opts) => {
    searchCount += 1;
    assert.equal(opts.priority, 'background');
    return { merged_by_type: { quark: [{ ...row, source: 'quark4k' }] } };
  };
  // 分享只有 9、10 直传视频和 11 压缩包，缺第 12 集：后台自动补集应先补 9~11 集，不因缺 12 集卡死。
  f.gateway.getShareDetails = async () => ({
    title: 'Z 这越亮',
    entries: [
      { fid: 'v9', name: 'E09.mp4', isVideo: true, episodeNumber: 9, size: 100, identityTag: 't9' },
      { fid: 'v10', name: 'E10.mp4', isVideo: true, episodeNumber: 10, size: 100, identityTag: 't10' },
      { fid: 'a11', name: '11.zip', isArchive: true, episodeNumber: 11, size: 200, identityTag: 't11' }
    ]
  });
  const card = { title: '折月亮', category: 'tv', year: '2026', quarkFid: 'old-library' };
  const partial = await f.service.catchUpAuto(card, user);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.addedCount, 3);
  assert.equal(partial.remainingCount, 1);
  assert.deepEqual(importedVideos.map(item => item.quarkRequiredEpisodes[0]), [9, 10]);
  assert.deepEqual(f.calls.map(item => item.episode), [11]);
  assert.deepEqual([...f.stored].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

  // 仅剩第 12 集且只出压缩包时，非 SVIP 不强行解压，空间不足时暂缓。
  f.gateway.getShareDetails = async () => ({
    title: 'Z 这越亮',
    entries: [{ fid: 'a12', name: '12.zip', isArchive: true, episodeNumber: 12, size: 500, identityTag: 't12' }]
  });
  f.gateway.getArchiveCapabilities = async () => ({ isAuthenticated: true, isSvip: false, freeBytes: 100000 });
  const noSvip = await f.service.catchUpAuto(card, user);
  assert.equal(noSvip.status, 'no_capability');

  f.gateway.getArchiveCapabilities = async () => ({ isAuthenticated: true, isSvip: true, freeBytes: 100 });
  const noSpace = await f.service.catchUpAuto(card, user);
  assert.equal(noSpace.status, 'no_space');

  // 空间充足时补齐第 12 集，完成后再次检查不再发起搜索。
  f.gateway.getArchiveCapabilities = async () => ({ isAuthenticated: true, isSvip: true, freeBytes: 100000 });
  const done = await f.service.catchUpAuto(card, user);
  assert.equal(done.status, 'updated');
  assert.equal(done.addedCount, 1);
  assert.equal(done.remainingCount, 0);
  const searchesBefore = searchCount;
  const synced = await f.service.catchUpAuto(card, user);
  assert.equal(synced.status, 'up_to_date');
  assert.equal(searchCount, searchesBefore);
});
