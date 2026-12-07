import { useRef, useState } from 'react';
import { Button, Checkbox, Group, Paper, Stack, Text, Textarea, TextInput, Title } from '@mantine/core';

/** The MCP bridge resolves API paths from the origin of REFINED_EXTERNAL_URL. */
function externalOrigin(value: string) {
  if (!value.trim()) return '';
  try {
    const url = new URL(value.trim());
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* Show the expected format beside the input. */ }
  return null;
}

function setupInstructions(taskId: string, origin: string, token: string) {
  const address = origin
    ? '使用我指定的外部服务地址 REFINED_EXTERNAL_URL=' + origin + '。'
    : '从已有客户端配置或环境变量读取 REFINED_EXTERNAL_URL。同机部署可从服务端配置的 REFINED_EXTERNAL_PORT 确定地址，文档示例为 http://127.0.0.1:3001；跨机器部署使用该服务对 Agent 开放的地址。';
  const credential = token
    ? '我授权你使用此任务令牌作为 REFINED_TASK_TOKEN：' + token
    : '从当前环境或客户端的私有配置读取 REFINED_TASK_TOKEN。如果缺少令牌，请提示我通过客户端的密钥设置提供本任务令牌。';
  return [
    '请在你当前使用的客户端中实际配置 TS Novel Spider 精翻任务的外部接入，并验证连接。目标任务 ID 为 ' + taskId + '。',
    address + ' 先读取该地址下的 GET /api/refined-translations/guide，核对接入方式。地址无法确定时请向我确认。',
    credential + '\n将令牌保存在客户端的私有配置或密钥存储中，日志与回复中请隐藏令牌。',
    '如果客户端支持 MCP，请检查现有设置并保留其他服务。定位本机项目中的 dist/server/refined-external-mcp.js；若只有源码且已安装依赖，在项目根目录运行 npm run build:server。按客户端实际配置格式注册 stdio 服务，command 为 node，args 为入口文件的绝对路径，并传入 REFINED_EXTERNAL_URL 和 REFINED_TASK_TOKEN。使用已有的同任务配置时无需重复注册。',
    '重新加载连接后，用 tools/list 确认能发现 read_external_guide，再调用 list_tasks。客户端仅支持 HTTP 或本机缺少 MCP 入口时，使用 REFINED_TASK_TOKEN 的真实值作为 Bearer 令牌，请求 GET /api/refined-translations/tasks。如只验证了 HTTP，请明确说明。',
    '核对列表中返回的任务 ID 与目标 ID 完全一致，再报告连接方式、任务名和语言对。本次只做配置和只读验收，翻译、提交译文或更换令牌留待我另行指示。若验证失败，请说明失败的步骤和需要我提供的信息。',
  ].join('\n\n');
}

export function RefinedAgentSetup({ taskId, token }: { taskId: string; token: string }) {
  const [address, setAddress] = useState('');
  const [includeToken, setIncludeToken] = useState(false);
  const [feedback, setFeedback] = useState('');
  const preview = useRef<HTMLDetailsElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const origin = externalOrigin(address);
  const instructions = origin === null ? '' : setupInstructions(taskId, origin, includeToken ? token : '');

  async function copy() {
    try {
      await navigator.clipboard.writeText(instructions);
      setFeedback('配置指令已复制，可以发给 Agent。');
    } catch {
      if (preview.current) preview.current.open = true;
      field.current?.focus();
      field.current?.select();
      setFeedback('已选中配置指令，请手动复制。');
    }
  }

  return <Paper withBorder p="md"><Stack gap="xs">
    <Title order={3}>让 Agent 配置接入</Title>
    <Text size="sm">把指令发给能管理客户端配置的 Agent。指令已带上当前任务 ID，Agent 配置完成后会核对任务。</Text>
    <TextInput label="外部服务地址（可选）" value={address} placeholder="例如 http://127.0.0.1:3001"
      description="留空时由 Agent 读取已有配置。"
      error={origin === null ? '请输入 http 或 https 的服务地址，仅含主机和可选端口。' : undefined}
      onChange={event => { setAddress(event.currentTarget.value); setFeedback(''); }} />
    {token ? <Checkbox label="在指令中附上本次生成的任务令牌" description="勾选后，收到指令的 Agent 可以读写此任务。"
      checked={includeToken} onChange={event => { setIncludeToken(event.currentTarget.checked); setFeedback(''); }} />
      : <Text size="sm" c="dimmed">指令会让 Agent 读取私有配置中的任务令牌。只有本次在任务面板生成的令牌可以随指令附上。</Text>}
    <details ref={preview}><summary>预览配置指令</summary>
      <Textarea ref={field} mt="xs" aria-label="给 Agent 的配置指令" readOnly value={instructions} rows={7} />
    </details>
    <Group><Button disabled={!instructions} onClick={() => void copy()}>复制给 Agent 的配置指令</Button>
      <Text size="sm" role="status">{feedback}</Text></Group>
  </Stack></Paper>;
}
