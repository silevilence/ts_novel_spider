import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlCenterService } from '../core/control-center';
import { SqliteNovelRepository } from '../core/novel-repository';
import { SystemPreferencesService } from '../core/system-preferences';
import { createExternalTranslationApp } from './refined-external';
import { createServerApp } from '../app';
import { closeServer, waitForServerListening } from './library-test-helpers';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'external-translation-'));
  const repository = new SqliteNovelRepository(':memory:');
  const service = new ControlCenterService({ repository, spiders: [], exportStoragePath: dir,
    offlineAssetStoragePath: dir, systemPreferences: new SystemPreferencesService({ storageFilePath: join(dir, 'prefs.json') }) });
  const admin = createServerApp({ controlCenter: service }).listen(0, '127.0.0.1');
  const external = createExternalTranslationApp(service).listen(0, '127.0.0.1');
  const prefix = '/api/refined-translations/tasks';
  const [adminOrigin, externalOrigin] = await Promise.all([waitForServerListening(admin), waitForServerListening(external)]);
  const adminUrl = adminOrigin + prefix, base = externalOrigin + prefix;
  t.after(async () => { await Promise.all([closeServer(admin), closeServer(external)]); service.close(); rmSync(dir, { recursive: true }); });
  const novelId = repository.createManualNovel('原书').metadata.novelId;
  const chapterId = repository.saveManualChapter(novelId, { title: '第一章', volumeTitle: '第一卷', content: '原文甲\n\n原文乙' }).chapter.id;
  async function create() {
    const resp = await fetch(adminUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ executionMode: 'external', sourceId: 'manual', novelId }) });
    assert.equal(resp.status, 201);
    const { task } = await resp.json();
    const grant = await fetch(`${adminUrl}/${task.id}/external-token`, { method: 'POST' });
    assert.equal(grant.status, 200);
    return { id: task.id as string, token: (await grant.json()).token as string };
  }
  const a = await create(), b = await create();
  function request(path: string, method = 'GET', body?: unknown) {
    return fetch(base + path, { method, headers: { Authorization: 'Bearer ' + a.token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  return { service, repository, novelId, chapterId, a, b, request, base, adminUrl };
}

test('external API creates model-free tasks and confines a renewable token to its task', async t => {
  const f = await fixture(t);
  assert.notEqual(f.a.id, f.b.id);
  const { tasks } = await (await f.request('?executionMode=external')).json();
  assert.deepEqual(tasks.map((task: { id: string }) => task.id), [f.a.id]);
  assert.equal(tasks[0].progress.total, 2);
  assert.deepEqual((await (await f.request('?executionMode=agent')).json()).tasks, []);
  assert.equal((await fetch(f.base)).status, 401);
  assert.equal((await f.request('/' + f.b.id)).status, 403);
  assert.equal((await f.request('/' + f.b.id + '/external-token', 'POST')).status, 403);
  assert.equal((await f.request('/' + f.a.id + '/external-token', 'POST')).status, 404);
  assert.throws(() => f.service.resumeRefinedTranslationTask(f.a.id), /外部/);
  f.service.rotateExternalToken(f.a.id);
  assert.equal((await f.request('')).status, 401);
});
