import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLibraryNovelPath,
  buildLibraryReaderPath,
  buildRefinedPath,
  normalizePathname,
  resolveAppLocation,
  resolveAppRoute,
} from './app-routes';

test('normalizePathname keeps root and trims trailing slash', () => {
  assert.equal(normalizePathname('/'), '/');
  assert.equal(normalizePathname('/monitor/'), '/monitor');
  assert.equal(normalizePathname(' /settings/ '), '/settings');
});

test('resolveAppRoute matches known routes and falls back to control', () => {
  assert.equal(resolveAppRoute('/monitor').id, 'monitor');
  assert.equal(resolveAppRoute('/scheduling').id, 'scheduling');
  assert.equal(resolveAppRoute('/settings/').id, 'settings');
  assert.equal(resolveAppRoute('/library').id, 'library');
  assert.equal(resolveAppRoute('/unknown').id, 'control');
});

test('resolveAppLocation parses library detail and reader routes', () => {
  const detailLocation = resolveAppLocation('/library/syosetu/n1000lib');
  assert.equal(detailLocation.route.id, 'library');
  assert.equal(detailLocation.view, 'detail');
  assert.equal(detailLocation.sourceId, 'syosetu');
  assert.equal(detailLocation.novelId, 'n1000lib');
  assert.equal(detailLocation.chapterId, null);

  const readerLocation = resolveAppLocation('/library/syosetu/n1000lib/read/chapter-1');
  assert.equal(readerLocation.view, 'reader');
  assert.equal(readerLocation.editChapter, undefined);
  assert.equal(resolveAppLocation('/library/manual/book/read/chapter/edit').editChapter, true);
  assert.equal(readerLocation.chapterId, 'chapter-1');
  assert.equal(buildLibraryNovelPath('syosetu', 'n1000lib'), '/library/syosetu/n1000lib');
  assert.equal(
    buildLibraryReaderPath('syosetu', 'n1000lib', 'chapter-1'),
    '/library/syosetu/n1000lib/read/chapter-1',
  );
});
test('refined task links round-trip chapter IDs and tabs using ordinary URL encoding', () => {
  for (const tab of ['translation', 'glossary', 'review', 'log'] as const) {
    const position = { taskId: 'task +&=%/', chapterId: '第 2 章/a?b#c', tab, trash: false };
    const url = new URL(buildRefinedPath(position), 'http://localhost');
    const location = resolveAppLocation(url.pathname, url.search);
    assert.equal(location.route.id, 'refined-translation');
    assert.deepEqual(location.refined, position);
  }
});

test('refined list, trash and incomplete links have stable defaults', () => {
  const path = '/refined-translation';
  const list = { taskId: null, chapterId: null, tab: 'translation', trash: false } as const;
  assert.deepEqual(resolveAppLocation(path).refined, list);
  assert.deepEqual(resolveAppLocation(path, '?chapter=2&tab=review').refined, list);
  assert.deepEqual(resolveAppLocation(path, '?trash=1').refined, { ...list, trash: true });
  assert.equal(buildRefinedPath({ ...list, trash: true }), path + '?trash=1');
  assert.deepEqual(resolveAppLocation(path, '?task=a&tab=unknown&trash=1').refined, { ...list, taskId: 'a' });
  assert.equal(resolveAppLocation('/library', '?task=a').refined, undefined);
});
