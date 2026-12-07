import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { RequestHandler } from 'express';

export const guideUri = 'refined://docs/external-execution';
export const guideTitle = '精翻外部执行接入说明';
export const guideHttpPath = '/api/refined-translations/guide';

// The production build places the same Markdown beside the compiled entry point.
export function readExternalGuide() {
  const file = __filename.endsWith('.ts') ? '../../docs/refined-external.md' : 'refined-external.md';
  return readFile(path.resolve(__dirname, file), 'utf8');
}

export const serveExternalGuide: RequestHandler = async (_request, response) => {
  response.type('text/markdown').send(await readExternalGuide());
};
