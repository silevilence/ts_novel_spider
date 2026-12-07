import assert from 'node:assert/strict';
import test from 'node:test';
import { Window, type HTMLButtonElement, type HTMLInputElement } from 'happy-dom';


test('copying Agent setup uses the current task and shares its token only on explicit opt-in', async () => {
  const window = new Window({ url: 'http://localhost' });
  const globals = { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), ResizeObserver: window.ResizeObserver, MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true };
  const descriptors = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createElement, act } = require('react') as typeof import('react');
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
  const { MantineProvider } = require('@mantine/core') as typeof import('@mantine/core');
  const { RefinedAgentSetup } = require('./refined-agent-setup') as typeof import('./refined-agent-setup');
  const host = window.document.createElement('div'); window.document.body.append(host); const root = createRoot(host as unknown as HTMLElement);

  const token = 'rfx_local_fixture';
  let copied = '';
  let denyClipboard = false;
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => {
      if (denyClipboard) throw new Error('denied');
      copied = value;
    },
  } });
  try {
    await act(async () => root.render(createElement(MantineProvider, null,
      createElement(RefinedAgentSetup, { taskId: 'task-123', token }))));
    const copy = host.querySelector<HTMLButtonElement>('button')!;
    const include = host.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    const address = host.querySelector<HTMLInputElement>('input:not([type=checkbox])')!;
    async function changeAddress(value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(address, value);
        address.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
    }
    await act(async () => copy.click());
    assert.match(copied, /task-123/);
    assert.match(copied, /list_tasks/);
    assert.ok(!copied.includes(token));

    await changeAddress('https://name:secret@example.invalid');
    assert.equal(copy.disabled, true);
    await changeAddress('https://external.example:8443/');
    await act(async () => include.click());
    await act(async () => copy.click());
    assert.match(copied, /REFINED_EXTERNAL_URL=https:\/\/external.example:8443/);
    assert.ok(copied.includes(token));

    await act(async () => include.click());
    denyClipboard = true;
    await act(async () => copy.click());
    const preview = host.querySelector('textarea')!;
    assert.ok(!preview.value.includes(token));
    assert.equal(preview.selectionEnd, preview.value.length);
    assert.equal(preview.selectionStart, 0);
    assert.match(host.textContent, /请手动复制/);
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
