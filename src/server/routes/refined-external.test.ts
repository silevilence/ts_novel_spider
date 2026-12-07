import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import test, { type TestContext } from 'node:test';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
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
  t.after(async () => { await Promise.all([closeServer(admin), closeServer(external)]); service.close(); repository.close(); rmSync(dir, { recursive: true }); });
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

test('HTTP, MCP tool and MCP resource expose the same guide before authorization', async t => {
  const f = await fixture(t);
  const expected = readFileSync('docs/refined-external.md', 'utf8');
  for (const url of [f.base, f.adminUrl]) {
    const help = await fetch(new URL('guide', url));
    assert.equal(help.status, 200);
    assert.match(help.headers.get('content-type') ?? '', /text\/markdown/);
    assert.equal(await help.text(), expected);
  }
  const denied = await fetch(f.base);
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('link') ?? '', /guide.*service-doc/);
  const client = new Client({ name: 'discovery-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/server/refined-external-mcp.ts'],
    env: { REFINED_EXTERNAL_URL: new URL(f.base).origin, REFINED_TASK_TOKEN: '' },
  }));
  t.after(() => client.close());
  assert.match(client.getInstructions() ?? '', /read_external_guide/);
  const tool = (await client.listTools()).tools.find(tool => tool.name === 'read_external_guide');
  assert.equal(tool?.annotations?.readOnlyHint, true);
  const guide = await client.callTool({ name: 'read_external_guide', arguments: {} });
  assert.deepEqual(guide.content, [{ type: 'text', text: expected }]);
  const uri = 'refined://docs/external-execution';
  assert.ok((await client.listResources()).resources.some(resource => resource.uri === uri));
  assert.deepEqual((await client.readResource({ uri })).contents, [{ uri, mimeType: 'text/markdown', text: expected }]);
  assert.equal((await client.callTool({ name: 'list_tasks', arguments: {} })).isError, true);
});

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
  const adminHeaders = { Authorization: 'Bearer ' + f.a.token };
  assert.equal((await fetch(f.adminUrl + '/' + f.b.id, { headers: adminHeaders })).status, 403);
  assert.equal((await fetch(new URL('/api/health', f.adminUrl), { headers: adminHeaders })).status, 404);
  assert.equal((await fetch(f.adminUrl, { headers: { Authorization: 'Bearer unknown' } })).status, 401);
  const trusted = await fetch(f.adminUrl, { headers: { Authorization: 'Basic local-proxy' } });
  assert.equal((await trusted.json()).tasks.length, 2);
  await assert.rejects(f.service.applyRefinedTranslationChapterAgentEdits(f.a.id, f.chapterId, {
    mode: 'edit_review', edits: [{ paragraphIndex: 0, translatedText: '意外修改' }],
  }), /外部/);
  assert.equal(f.repository.getRefinedSegment(f.a.id, f.chapterId, 0)!.translatedText, null);
  const staleTab = await fetch(f.adminUrl + '/' + f.a.id + '/external-token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ replaceExisting: false }),
  });
  assert.equal(staleTab.status, 422);
  assert.equal((await f.request('')).status, 200);
  assert.equal((await (await f.request('/' + f.a.id)).json()).task.externalTokenConfigured, true);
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
  const reordered = Object.fromEntries(Object.entries(first[0]!).reverse());
  assert.equal((await (await submit('first', [reordered])).json()).results[0].status, 'saved');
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
  const invalid = await f.request(path + '/reviews/' + review.review.id, 'PUT', { resolution: 'typo' });
  assert.equal(invalid.status, 422);
  assert.equal((await (await f.request(path + '/completion')).json()).complete, true);
  assert.equal((await f.request(path + '/reviews/missing', 'PUT', { resolution: 'resolved' })).status, 404);
  const artifact = await f.request(path + '/export/txt?mode=translated');
  assert.equal(artifact.status, 200);
  const exported = await artifact.text();
  for (const expected of ['人工定稿', '第二段译文', '译书', '译卷', '译章']) assert.ok(exported.includes(expected), expected);
  const oldSource = latest.chapters[0].paragraphs[0];
  f.repository.saveManualChapter(f.novelId, { chapterId: f.chapterId, title: '第一章', volumeTitle: '第一卷', content: '变化后的原文\n\n原文乙' });
  f.service.syncRefinedTranslationSource(f.a.id, {});
  const stale = (await (await submit('after-sync', [update(oldSource, '针对旧原文的翻译')])).json()).results;
  assert.equal(stale[0].status, 'conflict');
  assert.equal(f.repository.getRefinedSegment(f.a.id, f.chapterId, 0)?.translatedText, null);
});

test('task glossary filters missing translations and protects manual edits and confirmation status', async t => {
  const f = await fixture(t), path = '/' + f.a.id;
  for (const [sourceTerm, status, targetTerm] of [['待', 'pending', null], ['排', 'excluded', null], ['缺', 'confirmed', null], ['有', 'confirmed', '已有']]) {
    const created = await f.request(path + '/terms', 'POST', { sourceTerm, status, targetTerm });
    assert.equal(created.status, 201);
  }
  const duplicate = await f.request(path + '/terms', 'POST', { sourceTerm: '缺' });
  assert.equal(duplicate.status, 409);
  assert.match((await duplicate.json()).message, /list_terms/);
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

test('stdio MCP client and HTTP script deliver identical glossary checks, materials and exported text', async t => {
  const f = await fixture(t);
  const client = new Client({ name: 'refined-acceptance', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/server/refined-external-mcp.ts'],
    env: { REFINED_EXTERNAL_URL: new URL(f.base).origin, REFINED_TASK_TOKEN: f.b.token },
  });
  await client.connect(transport);
  t.after(() => client.close());
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'export_task'));
  const denied = await client.callTool({ name: 'read_materials', arguments: { taskId: f.a.id } });
  assert.equal(denied.isError, true);
  const outcomes = [];
  for (const channel of ['http', 'mcp']) {
    const id = channel === 'http' ? f.a.id : f.b.id, prefix = '/' + id;
    async function run(tool: string, args: Record<string, unknown>, endpoint: string, method = 'GET', body?: unknown) {
      if (channel === 'http') {
        const resp = await f.request(endpoint, method, body);
        assert.ok(resp.ok, await (!resp.ok ? resp.text() : Promise.resolve('')));
        return tool === 'export_task' ? resp.text() : resp.json();
      }
      const result = await client.callTool({ name: tool, arguments: tool === 'list_tasks' ? args : { taskId: id, ...args } });
      assert.ok(!result.isError, JSON.stringify(result.content));
      const [content] = result.content as Array<{ text: string; resource: { blob: string } }>;
      if (tool === 'export_task') return Buffer.from(content!.resource.blob, 'base64').toString('utf8');
      return JSON.parse(content!.text);
    }
    const { tasks } = await run('list_tasks', {}, '');
    assert.deepEqual(tasks.map((task: { id: string }) => task.id), [id]);
    const term = { sourceTerm: '原文', status: 'pending' };
    await run('create_term', { term }, prefix + '/terms', 'POST', term);
    const created = (await run('list_terms', {}, prefix + '/terms')).terms[0];
    const update = { version: created.version, status: 'confirmed' };
    await run('edit_term', { termId: created.id, update }, prefix + '/terms/' + created.id, 'PUT', update);
    const missing = (await run('list_terms', { missingOnly: true }, prefix + '/terms?missingOnly=true')).terms[0];
    const terminology = { items: [{ termId: missing.id, version: missing.version, targetTerm: '本文' }] };
    const termResult = await run('submit_term_translations', terminology, prefix + '/term-translations', 'POST', terminology);
    assert.equal(termResult.results[0].status, 'saved');
    const material = await run('read_materials', {}, prefix + '/materials');
    const ch = material.chapters[0], vol = material.volumes[0];
    const titles = [
      { kind: 'metadata', version: material.metadata.version, translation: { title: '译书', author: '译者' } },
      { kind: 'chapter', chapterId: f.chapterId, version: ch.version, translation: '译章' },
      { kind: 'volume', source: vol.source, version: vol.version, translation: '译卷' },
    ];
    for (const title of titles) await run('submit_titles', { update: title }, prefix + '/titles', 'PUT', title);
    const check = { chapterId: f.chapterId, paragraphIndex: 0, draft: '本文一' };
    const { matches } = await run('check_terms', check, prefix + '/term-check', 'POST', check);
    const batch = { requestId: 'deliver', items: ch.paragraphs.map((p: { version: string; paragraphIndex: number }) => ({
      chapterId: f.chapterId, paragraphIndex: p.paragraphIndex, version: p.version, translatedText: p.paragraphIndex ? '本文二' : '本文一',
    })) };
    const saved = await run('submit_segments', batch, prefix + '/segments', 'POST', batch);
    assert.deepEqual(saved.results.map((r: { status: string }) => r.status), ['saved', 'saved']);
    const review = { chapterId: f.chapterId, paragraphIndices: [0], suggestion: '核对' };
    const issue = (await run('add_review', review, prefix + '/reviews', 'POST', review)).review;
    const decision = { resolution: 'resolved', resolutionNote: '已核对' };
    await run('resolve_review', { reviewId: issue.id, ...decision }, prefix + '/reviews/' + issue.id, 'PUT', decision);
    assert.deepEqual(await run('check_completion', {}, prefix + '/completion'), { complete: true, issues: [] });
    const final = await run('read_materials', { chapterId: f.chapterId }, prefix + '/materials?chapterId=' + f.chapterId);
    const txt = await run('export_task', { format: 'txt' }, prefix + '/export/txt');
    assert.match(txt, /本文二/);
    outcomes.push({ matches: matches.map(({ sourceTerm, targetTerm, result }: { sourceTerm: string; targetTerm: string; result: string }) => [sourceTerm, targetTerm, result]),
      paragraphs: final.chapters[0].paragraphs.map((p: { translatedText: string }) => p.translatedText), txt });
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
});
