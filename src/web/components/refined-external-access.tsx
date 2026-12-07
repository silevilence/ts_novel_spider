import { useEffect, useRef, useState } from 'react';
import { Button, Group, Modal, Paper, Stack, Text, TextInput, Title } from '@mantine/core';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { RefinedAgentSetup } from './refined-agent-setup';
import { rotateExternalToken } from '../services/api';

const guidePath = '/api/refined-translations/guide';

function ExternalGuide() {
  const [markdown, setMarkdown] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    async function load() {
      try {
        const response = await fetch(guidePath, { signal: controller.signal });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        setMarkdown(await response.text());
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '连接失败');
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt]);

  if (error) return <Stack><Text role="alert">无法读取接入说明（{error}）。</Text>
    <Button variant="light" onClick={() => setAttempt(value => value + 1)}>重新读取</Button></Stack>;
  if (!markdown) return <Text role="status">正在读取接入说明…</Text>;
  return <article className="refined-external-guide">
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
      table: ({ children }) => <div className="guide-table" tabIndex={0} role="region" aria-label="接入说明表格"><table>{children}</table></div>,
    }}>{markdown}</ReactMarkdown>
  </article>;
}

export function ExternalAccess({ taskId, configured }: { taskId: string; configured: boolean }) {
  const [guideOpen, setGuideOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const tokenInput = useRef<HTMLInputElement>(null);
  const hasToken = configured || Boolean(token);

  async function issue(replace: boolean) {
    setConfirmOpen(false);
    setBusy(true);
    setError('');
    setFeedback('');
    try { setToken((await rotateExternalToken(taskId, replace)).token); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '生成令牌失败，请重试。'); }
    finally { setBusy(false); }
  }

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(token);
      setFeedback('任务令牌已复制。');
    } catch {
      tokenInput.current?.focus();
      tokenInput.current?.select();
      setFeedback('请手动复制已选中的令牌。');
    }
  }

  return <Paper p="md" withBorder><Stack gap="sm">
    <Group justify="space-between">
      <Title order={3}>外部工具接入</Title>
      <Button variant="subtle" onClick={() => setGuideOpen(true)}>接入说明</Button>
    </Group>
    <Text size="sm" style={{ overflowWrap: 'anywhere' }}>任务 ID · {taskId}</Text>
    <Text size="sm">{hasToken ? '此任务已签发令牌。外部工具可用它读取材料和提交译文。' : '生成此任务的令牌后，按接入说明连接 HTTP 或 MCP 客户端。'}</Text>
    <Group><Button variant="light" loading={busy} onClick={() => hasToken ? setConfirmOpen(true) : void issue(false)}>
      {hasToken ? '更换任务令牌' : '生成任务令牌'}
    </Button></Group>
    {token && <><TextInput ref={tokenInput} label="任务令牌（仅本次显示）" readOnly value={token} onFocus={event => event.currentTarget.select()} />
      <Group><Button size="xs" variant="default" onClick={() => void copyToken()}>复制令牌</Button>
        <Text size="sm" role="status">{feedback}</Text></Group></>}
    {error && <Text c="red" role="alert">{error}</Text>}
    <Modal opened={guideOpen} onClose={() => setGuideOpen(false)} title="接入说明" size="xl" centered>
      {guideOpen && <Stack><RefinedAgentSetup taskId={taskId} token={token} /><ExternalGuide /></Stack>}
    </Modal>
    <Modal opened={confirmOpen} onClose={() => setConfirmOpen(false)} title="更换此任务的令牌？" centered>
      <Stack><Text>旧令牌会立即失效。正在使用它的外部工具需要更新配置，才能继续提交译文。</Text>
        <Group justify="flex-end"><Button data-autofocus variant="default" onClick={() => setConfirmOpen(false)}>保留旧令牌</Button>
          <Button onClick={() => void issue(true)}>确认更换</Button></Group>
      </Stack>
    </Modal>
  </Stack></Paper>;
}
