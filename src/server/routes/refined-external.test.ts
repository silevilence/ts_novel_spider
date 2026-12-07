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

test('HTTP resumes a partial chapter and preserves concurrent human edits and durable receipts', async t => {
  const f = await fixture(t), path = '/' + f.a.id;
  const read = async (query = '') => (await f.request(path + '/materials' + query)).json();
  const initial = await read();
  const [one, two] = initial.chapters[0].paragraphs;
  const update = (p: typeof one, translatedText: string) => ({
    chapterId: f.chapterId, paragraphIndex: p.paragraphIndex, version: p.version, translatedText,
  });
  const submit = (requestId: string, items: unknown[]) => f.request(path + '/segments', 'POST', { requestId, items });
  const first = [update(one, '第一段译文')];
  assert.equal((await (await submit('first', first)).json()).results[0].status, 'saved');
  const remaining = await read('?pendingOnly=true');
  assert.deepEqual(remaining.chapters[0].paragraphs.map((row: typeof two) => row.paragraphIndex), [1]);
  await fetch(f.adminUrl + path + '/chapters/' + f.chapterId + '/segments/0', { method: 'PUT',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ translatedText: '人工定稿' }) });
  const mixed = [update(one, '旧稿'), update(two, '第二段译文'), {}];
  const results = (await (await submit('second', mixed)).json()).results;
  assert.deepEqual(results.map((r: { status: string }) => r.status), ['conflict', 'saved', 'invalid']);
  assert.deepEqual((await (await submit('second', mixed)).json()).results, results);
  assert.equal((await submit('second', first)).status, 409);
  assert.equal((await (await submit('first', first)).json()).results[0].status, 'saved');
  const latest = await read();
  assert.deepEqual(latest.chapters[0].paragraphs.map((r: typeof two) => r.translatedText), ['人工定稿', '第二段译文']);
  const title = (body: object) => f.request(path + '/titles', 'PUT', body);
  assert.equal((await title({ kind: 'metadata', version: initial.metadata.version, translation: { title: '译书', author: '作者' } })).status, 200);
  assert.equal((await title({ kind: 'chapter', version: initial.chapters[0].version, chapterId: f.chapterId, translation: '译章' })).status, 200);
  assert.equal((await title({ kind: 'volume', source: initial.volumes[0].source, version: initial.volumes[0].version, translation: '译卷' })).status, 200);
  assert.equal((await (await f.request(path + '/completion')).json()).complete, true);
  const review = await (await f.request(path + '/reviews', 'POST', { chapterId: f.chapterId, paragraphIndices: [0], suggestion: '核对人名' })).json();
  assert.equal((await (await f.request(path + '/completion')).json()).complete, false);
  await f.request(path + '/reviews/' + review.review.id, 'PUT', { resolution: 'resolved' });
  assert.equal((await (await f.request(path + '/completion')).json()).complete, true);
  const artifact = await f.request(path + '/export/txt?mode=translated');
  assert.equal(artifact.status, 200);
  const exported = await artifact.text();
  for (const expected of ['人工定稿', '第二段译文', '译书', '译卷', '译章']) assert.ok(exported.includes(expected), expected);
});

test('task glossary filters missing translations and protects manual edits and confirmation status', async t => {
  const f = await fixture(t), path = '/' + f.a.id;
  for (const [sourceTerm, status, targetTerm] of [['待', 'pending', null], ['排', 'excluded', null], ['缺', 'confirmed', null], ['有', 'confirmed', '已有']]) {
    const created = await f.request(path + '/terms', 'POST', { sourceTerm, status, targetTerm });
    assert.equal(created.status, 201);
  }
  const other = f.service.createRefinedTranslationTerm(f.b.id, { sourceTerm: '缺', targetTerm: '独立译名' })!;
  const { terms } = await (await f.request(path + '/terms?missingOnly=true')).json();
  assert.deepEqual(terms.map((term: { sourceTerm: string }) => term.sourceTerm), ['缺']);
  const all = (await (await f.request(path + '/terms')).json()).terms;
  const pending = all.find((term: { status: string }) => term.status === 'pending');
  f.service.updateRefinedTranslationTerm(f.a.id, pending.id, { targetTerm: '人工更新' });
  const items = [terms[0], pending, other].map(term => ({ termId: term.id, version: term.version ?? 'unknown', targetTerm: '译名' }));
  const result = await (await f.request(path + '/term-translations', 'POST', { items })).json();
  assert.deepEqual(result.results.map((row: { status: string }) => row.status), ['saved', 'conflict', 'missing']);
  assert.deepEqual((await (await f.request(path + '/terms?missingOnly=true')).json()).terms, []);
  const saved = f.repository.getRefinedTerm(f.a.id, terms[0].id)!;
  assert.equal(saved.targetTerm, '译名'); assert.equal(saved.status, 'confirmed');
  assert.equal(f.repository.getRefinedTerm(f.b.id, other.id)?.targetTerm, '独立译名');
  assert.equal(f.repository.getRefinedTerm(f.a.id, pending.id)?.targetTerm, '人工更新');
  assert.equal((await f.request(path + '/terms/' + pending.id, 'PUT', { status: 'excluded', version: pending.version })).status, 409);
});

test('paragraph glossary checks use saved or draft text and leave task materials untouched', async t => {
  const f = await fixture(t), id = f.a.id, location = { chapterId: f.chapterId, paragraphIndex: 0 };
  for (const [sourceTerm, targetTerm, status] of [
    ['原文甲', '甲译', 'confirmed'], ['甲', '甲名', 'confirmed'], ['文甲', null, 'confirmed'],
    ['原文', '忽略', 'pending'], ['文', '排除', 'excluded'],
  ] as const) f.service.createRefinedTranslationTerm(id, { sourceTerm, targetTerm, status });
  f.service.writeRefinedTranslationSegment(id, f.chapterId, 0, { translatedText: '甲译' });
  const before = f.service.getRefinedTranslationTask(id), terms = f.service.listRefinedTranslationTerms(id);
  const chapter = f.service.getRefinedTranslationChapter(id, f.chapterId);
  async function check(body: object) {
    const { matches } = await (await f.request('/' + id + '/term-check', 'POST', body)).json();
    return Object.fromEntries(matches.map((m: { sourceTerm: string; result: string }) => [m.sourceTerm, m.result]));
  }
  assert.deepEqual(await check(location), { 原文甲: 'found', 甲: 'not_found', 文甲: 'missing_translation' });
  assert.deepEqual(await check({ ...location, draft: '甲名' }), { 原文甲: 'not_found', 甲: 'found', 文甲: 'missing_translation' });
  assert.deepEqual(await check({ ...location, paragraphIndex: 1 }), {});
  assert.deepEqual(f.service.getRefinedTranslationTask(id), before);
  assert.deepEqual(f.service.listRefinedTranslationTerms(id), terms);
  assert.deepEqual(f.service.getRefinedTranslationChapter(id, f.chapterId), chapter);
});
