import assert from 'node:assert/strict';
import test from 'node:test';
import { Window, type HTMLButtonElement, type HTMLTextAreaElement } from 'happy-dom';
import type { RefinedSegment } from '../services/api';

test('paragraph drafts survive remount, remain isolated by segment and clear only after a successful save', async () => {
  const window = new Window({ url: 'http://localhost' });
  const globals = { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), ResizeObserver: window.ResizeObserver, MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true };
  const descriptors = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createElement, act } = require('react') as typeof import('react');
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
  const { MantineProvider } = require('@mantine/core') as typeof import('@mantine/core');
  const { TranslationEditor } = require('./refined-segment-editor') as typeof import('./refined-segment-editor');
  const host = window.document.createElement('div'); window.document.body.append(host); const root = createRoot(host as unknown as HTMLElement);
  const first: RefinedSegment = { id: 'first', taskId: 'task', chapterId: 'a', paragraphIndex: 0, sourceText: 'source', translatedText: '旧译', status: 'translated' };
  const second = { ...first, id: 'second', chapterId: 'b' };
  let fail = true;
  async function render(segment: RefinedSegment) {
    await act(async () => root.render(createElement(MantineProvider, null, createElement(TranslationEditor, {
      key: segment.id, segment, recycleBin: false, onRetry: async () => {},
      onSave: async (_index: number, value: string) => {
        if (fail) throw new Error('保存失败');
        segment.translatedText = value;
      },
    }))));
  }
  const input = () => host.querySelector<HTMLTextAreaElement>('textarea')!;
  const save = () => host.querySelector<HTMLButtonElement>('button')!;
  try {
    await render(first);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), '手工译稿');
      input().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await render(second);
    assert.equal(input().value, '旧译');
    await render(first);
    assert.equal(input().value, '手工译稿');
    await act(async () => save().click());
    assert.match(host.textContent, /保存失败/);
    assert.equal(input().value, '手工译稿');
    fail = false;
    await act(async () => save().click());
    await render(first);
    assert.equal(first.translatedText, '手工译稿');
    assert.equal(window.sessionStorage.getItem('refined-paragraph:first'), null);
    assert.equal(save().disabled, true);
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
