import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiContext, handleApiRequest } from '../server/api.js';
import { AuthService } from '../server/auth.js';

const withUsers = (t, users) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'misty-shared-lib-'));
  const previous = process.env.APP_USERS_JSON;
  process.env.APP_USERS_JSON = JSON.stringify(users);
  t.after(() => {
    if (previous === undefined) delete process.env.APP_USERS_JSON;
    else process.env.APP_USERS_JSON = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
};

const createResponse = () => ({
  statusCode: 0,
  headersSent: false,
  headers: new Map(),
  body: '',
  setHeader(name, value) { this.headers.set(String(name).toLowerCase(), value); },
  end(body = '') { this.body = String(body); this.headersSent = true; }
});

test('多账号共享 admin 片库目录时片库元数据共用，播放记录与偏好按账号独立保存', async t => {
  const dir = withUsers(t, [
    { username: 'admin', password: 'admin-password', role: 'admin', folder: 'admin' },
    { username: 'family', password: 'family-password', role: 'user', folder: 'admin' }
  ]);
  const ctx = createApiContext({ dataDir: dir });
  const admin = ctx.authService.userMap.get('admin');
  const family = ctx.authService.userMap.get('family');

  assert.equal(admin.role, 'admin');
  assert.equal(family.role, 'user');
  assert.equal(admin.includeLegacyRoot, true);
  assert.equal(family.includeLegacyRoot, true);
  assert.deepEqual(ctx.authService.publicUser(family), { username: 'family', folder: 'admin', role: 'user' });

  const adminData = ctx.userContext(admin);
  const familyData = ctx.userContext(family);

  // 片库级仓库共用
  assert.equal(adminData.mediaRepository, familyData.mediaRepository);
  assert.equal(adminData.libraryViewRepository, familyData.libraryViewRepository);
  assert.equal(adminData.playbackCache, familyData.playbackCache);
  assert.equal(adminData.maintenanceRepository, familyData.maintenanceRepository);

  // 播放记录与播放偏好隔离
  assert.notEqual(adminData.playbackHistory, familyData.playbackHistory);
  assert.notEqual(adminData.playerPreferences, familyData.playerPreferences);

  adminData.mediaRepository.save({ id: 'quark:fid1', quarkFid: 'fid1', title: '美顺与长生', category: 'tv' });
  assert.equal(familyData.mediaRepository.all().length, 1);
  assert.equal(familyData.mediaRepository.all()[0].title, '美顺与长生');

  adminData.playbackHistory.save({
    media: { id: 'quark:fid1', quarkFid: 'fid1', title: '美顺与长生', category: 'tv', poster: '' },
    episodeFid: 'ep1', episodeName: '第01集.mp4', episodeNumber: 1, position: 120, duration: 2700
  });
  familyData.playbackHistory.save({
    media: { id: 'quark:fid1', quarkFid: 'fid1', title: '美顺与长生', category: 'tv', poster: '' },
    episodeFid: 'ep3', episodeName: '第03集.mp4', episodeNumber: 3, position: 600, duration: 2700
  });
  adminData.playerPreferences.save({ skipIntroOutro: true, introSeconds: 120 });
  familyData.playerPreferences.save({ skipIntroOutro: false, introSeconds: 60 });

  assert.equal(adminData.playbackHistory.all().length, 1);
  assert.equal(adminData.playbackHistory.all()[0].episodeNumber, 1);
  assert.equal(familyData.playbackHistory.all().length, 1);
  assert.equal(familyData.playbackHistory.all()[0].episodeNumber, 3);
  assert.equal(adminData.playerPreferences.get().skipIntroOutro, true);
  assert.equal(adminData.playerPreferences.get().introSeconds, 120);
  assert.equal(familyData.playerPreferences.get().skipIntroOutro, false);
  assert.equal(familyData.playerPreferences.get().introSeconds, 60);

  // admin 保留原目录零迁移，共享账号独立存入 profiles/<username>
  assert.equal(fs.existsSync(path.join(dir, 'users', 'admin', 'playback_history.json')), true);
  assert.equal(fs.existsSync(path.join(dir, 'profiles', 'family', 'playback_history.json')), true);

  // 删除共享片库影片时同步清理两者的失效记录
  ctx.quarkGateway.trashLibraryItem = async fid => ({ deletedCount: 1, deletedFid: fid });
  const { token: familyToken } = ctx.authService.login({ headers: { host: 'localhost' } }, 'family', 'family-password');
  const response = createResponse();
  await handleApiRequest({
    method: 'DELETE',
    url: '/api/media-cards?quarkFid=fid1',
    headers: { host: 'localhost', origin: 'http://localhost', cookie: `misty_rain_session=${familyToken}` },
    socket: { remoteAddress: '127.0.0.1' }
  }, response, ctx);
  assert.equal(response.statusCode, 200);
  assert.equal(adminData.playbackHistory.all().length, 0);
  assert.equal(familyData.playbackHistory.all().length, 0);

  // 共享账号仍无管理员网盘认证修改权限
  const authResp = createResponse();
  await handleApiRequest({
    method: 'POST',
    url: '/api/quark/config',
    headers: { host: 'localhost', origin: 'http://localhost', cookie: `misty_rain_session=${familyToken}` },
    socket: { remoteAddress: '127.0.0.1' }
  }, authResp, ctx);
  assert.equal(authResp.statusCode, 403);
});

test('定时维护对共享片库目录去重，避免重复扫描同一网盘目录', async t => {
  const dir = withUsers(t, [
    { username: 'admin', password: 'admin-password', role: 'admin', folder: 'admin' },
    { username: 'family', password: 'family-password', role: 'user', folder: 'admin' },
    { username: 'other', password: 'other-password', role: 'user', folder: 'other' }
  ]);
  const ctx = createApiContext({ dataDir: dir });
  const scannedFolders = [];
  ctx.quarkGateway.listLibrary = async user => {
    scannedFolders.push({ username: user.username, folder: user.folder, includeLegacyRoot: user.includeLegacyRoot });
    return [];
  };
  await ctx.libraryMaintenance.runOnce({ force: true });
  assert.deepEqual(scannedFolders, [
    { username: 'admin', folder: 'admin', includeLegacyRoot: true },
    { username: 'other', folder: 'other', includeLegacyRoot: false }
  ]);
});

test('非管理员共享目录同样隔离播放记录，重复用户名仍拒绝启动', t => {
  const dir = withUsers(t, [
    { username: 'alice', password: 'pw1', role: 'user', folder: 'shared' },
    { username: 'bob', password: 'pw2', role: 'user', folder: 'shared' }
  ]);
  const ctx = createApiContext({ dataDir: dir });
  const alice = ctx.authService.userMap.get('alice');
  const bob = ctx.authService.userMap.get('bob');
  assert.equal(alice.includeLegacyRoot, false);
  assert.equal(bob.includeLegacyRoot, false);
  assert.equal(ctx.userContext(alice).mediaRepository, ctx.userContext(bob).mediaRepository);
  assert.notEqual(ctx.userContext(alice).playbackHistory, ctx.userContext(bob).playbackHistory);

  process.env.APP_USERS_JSON = JSON.stringify([
    { username: 'dup', password: 'pw1', role: 'user', folder: 'a' },
    { username: 'dup', password: 'pw2', role: 'user', folder: 'b' }
  ]);
  assert.throws(() => new AuthService(dir), /用户名重复/);
});
