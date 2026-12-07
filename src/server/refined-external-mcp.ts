import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { guideTitle, guideUri, readExternalGuide } from './refined-external-guide';
import { z } from 'zod';
import { checkTerms, createTerm, editTerm, segmentUpdate, termTranslation, titleUpdate } from './contracts/refined-external';

function createTranslationMcp(base: URL, token: string | undefined) {
  const server = new McpServer({ name: 'refined-external', version: '1.0.0' }, {
    instructions: '首次接入请调用 read_external_guide，或读取 ' + guideUri + '。取得令牌后调用 list_tasks 查找任务。',
  });
  server.registerResource('external_execution_guide', guideUri, {
    title: guideTitle, description: '连接设置、HTTP 接口、工具参数、冲突处理与导出步骤。', mimeType: 'text/markdown',
  }, async uri => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: await readExternalGuide() }] }));
  server.registerTool('read_external_guide', {
    title: guideTitle, description: '读取接入说明、配置示例和翻译步骤。无需任务 ID 或令牌。',
    inputSchema: {}, annotations: { readOnlyHint: true },
  }, async () => ({ content: [{ type: 'text', text: await readExternalGuide() }] }));
  const taskId = z.string().min(1).describe('list_tasks 返回的任务 ID');
  const chapterId = z.string().min(1);
  const taskPath = (id: string) => '/tasks/' + encodeURIComponent(id);

  async function call(path: string, method = 'GET', body?: unknown) {
    if (!token) throw new Error('请按 read_external_guide 配置 REFINED_TASK_TOKEN，再重新连接客户端。');
    const response = await fetch(new URL('/api/refined-translations' + path, base), {
      method, redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new Error('HTTP ' + response.status + ' · ' + (error?.message ?? response.statusText));
    }
    return response;
  }
  async function json(path: string, method = 'GET', body?: unknown) {
    return { content: [{ type: 'text' as const, text: await (await call(path, method, body)).text() }] };
  }

  server.registerTool('list_tasks', { description: '列出当前令牌授权的精翻任务与进度。', inputSchema: {
    executionMode: z.enum(['external', 'workflow', 'agent']).optional(),
  } }, ({ executionMode }) => json('/tasks' + (executionMode ? '?executionMode=' + executionMode : '')));
  server.registerTool('read_materials', { description: '读取作品、卷、章、段落原文及译文。保存 version 供写回使用。', inputSchema: {
    taskId, chapterId: chapterId.optional(), pendingOnly: z.boolean().optional(),
  } }, ({ taskId, chapterId, pendingOnly }) => {
    const query = new URLSearchParams({ pendingOnly: String(!!pendingOnly) });
    if (chapterId) query.set('chapterId', chapterId);
    return json(taskPath(taskId) + '/materials?' + query);
  });
  server.registerTool('submit_titles', { description: '用读取到的版本提交作品信息、卷名或章名。', inputSchema: { taskId, update: titleUpdate } },
    ({ taskId, update }) => json(taskPath(taskId) + '/titles', 'PUT', update));
  server.registerTool('submit_segments', { description: '逐段保存译文。重试相同批次时沿用 requestId。', inputSchema: {
    taskId, requestId: z.string().min(1), items: z.array(segmentUpdate).min(1),
  } }, ({ taskId, ...batch }) => json(taskPath(taskId) + '/segments', 'POST', batch));
  server.registerTool('list_terms', { description: '读取术语、确认状态和版本。missingOnly 只列出已确认且缺少译名的词。', inputSchema: {
    taskId, missingOnly: z.boolean().optional(),
  } }, ({ taskId, missingOnly }) => json(taskPath(taskId) + '/terms?missingOnly=' + String(!!missingOnly)));
  server.registerTool('create_term', { description: '为指定任务新增术语。', inputSchema: { taskId, term: createTerm } },
    ({ taskId, term }) => json(taskPath(taskId) + '/terms', 'POST', term));
  server.registerTool('edit_term', { description: '编辑、确认或排除一个术语。使用最近读取的版本。', inputSchema: {
    taskId, termId: z.string().min(1), update: editTerm,
  } }, ({ taskId, termId, update }) => json(taskPath(taskId) + '/terms/' + encodeURIComponent(termId), 'PUT', update));
  server.registerTool('submit_term_translations', { description: '批量提交术语译名并检查逐条结果。', inputSchema: { taskId, items: z.array(termTranslation).min(1) } },
    ({ taskId, items }) => json(taskPath(taskId) + '/term-translations', 'POST', { items }));
  server.registerTool('check_terms', { description: '检查指定段落使用的已确认术语。提供 draft 可预检草稿。', inputSchema: { taskId, ...checkTerms.shape } },
    ({ taskId, ...input }) => json(taskPath(taskId) + '/term-check', 'POST', input));
  server.registerTool('list_reviews', { description: '读取该任务的审核意见。', inputSchema: { taskId } },
    ({ taskId }) => json(taskPath(taskId) + '/reviews'));
  server.registerTool('add_review', { description: '记录指定章节或段落的审核意见。', inputSchema: {
    taskId, chapterId, paragraphIndices: z.array(z.number().int().nonnegative()), suggestion: z.string().min(1),
    severity: z.string().optional(), replacementText: z.string().optional(),
  } }, ({ taskId, ...input }) => json(taskPath(taskId) + '/reviews', 'POST', input));
  server.registerTool('resolve_review', { description: '记录对审核意见的处理结果。', inputSchema: {
    taskId, reviewId: z.string(), resolution: z.enum(['accepted', 'partially_accepted', 'rejected', 'resolved', 'ignored', 'open']),
    resolutionNote: z.string().optional(),
  } }, ({ taskId, reviewId, ...input }) => json(taskPath(taskId) + '/reviews/' + encodeURIComponent(reviewId), 'PUT', input));
  server.registerTool('check_completion', { description: '检查交付缺项，返回 complete 和逐项原因。', inputSchema: { taskId } },
    ({ taskId }) => json(taskPath(taskId) + '/completion'));
  server.registerTool('export_task', { description: '导出任务成果，返回包含 Base64 文件内容的 MCP 资源。Markdown 格式为 ZIP。', inputSchema: {
    taskId, format: z.enum(['epub', 'markdown', 'txt']), mode: z.enum(['original', 'translated', 'bilingual']).default('translated'),
    includeIncomplete: z.boolean().default(false),
  } }, async ({ taskId, format, mode, includeIncomplete }) => {
    const response = await call(taskPath(taskId) + '/export/' + format + '?' + new URLSearchParams({ mode, includeIncomplete: String(includeIncomplete) }));
    const blob = Buffer.from(await response.arrayBuffer()).toString('base64');
    return { content: [{ type: 'resource', resource: { uri: 'refined-export:///' + encodeURIComponent(taskId) + '/' + mode + '.' + (format === 'markdown' ? 'md.zip' : format),
      mimeType: response.headers.get('content-type')?.split(';')[0] ?? 'application/octet-stream', blob } }] };
  });
  return server;
}

async function main() {
  const token = process.env.REFINED_TASK_TOKEN;
  const server = createTranslationMcp(new URL(process.env.REFINED_EXTERNAL_URL ?? 'http://127.0.0.1:3001'), token);
  await server.connect(new StdioServerTransport());
}

if (require.main === module) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
