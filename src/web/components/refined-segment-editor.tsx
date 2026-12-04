import { useState } from 'react';
import { Alert, Button, Group, Stack, Text, Textarea } from '@mantine/core';
import type { RefinedSegment } from '../services/api';

interface SegmentDraft {
  source: string;
  baseline: string;
  text: string;
}

// Storage can be unavailable or full. Keep unsaved edits through in-app navigation in that case.
const memoryDrafts = new Map<string, SegmentDraft>();

function readDraft(key: string): SegmentDraft | null {
  const memory = memoryDrafts.get(key);
  if (memory) return memory;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && 'source' in value && typeof value.source === 'string'
      && 'baseline' in value && typeof value.baseline === 'string' && 'text' in value && typeof value.text === 'string') {
      return { source: value.source, baseline: value.baseline, text: value.text };
    }
  } catch { /* 浏览器可能禁用会话存储。 */ }
  return null;
}

function persistDraft(key: string, draft: SegmentDraft | null) {
  if (draft) memoryDrafts.set(key, draft);
  else memoryDrafts.delete(key);
  try {
    if (draft) window.sessionStorage.setItem(key, JSON.stringify(draft));
    else window.sessionStorage.removeItem(key);
  } catch { /* 同页导航仍可从内存恢复。 */ }
}

interface EditorProps {
  segment: RefinedSegment;
  recycleBin: boolean;
  canRetry?: boolean;
  onSave: (index: number, text: string) => Promise<void>;
  onRetry: (index: number) => Promise<void>;
}

export function TranslationEditor({ segment, recycleBin, onSave, onRetry, canRetry = true }: EditorProps) {
  const key = 'refined-paragraph:' + segment.id;
  const saved = segment.translatedText ?? '';
  const [draft, setDraft] = useState(() => readDraft(key));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const conflict = draft && (draft.source !== segment.sourceText || draft.baseline !== saved) && draft.text !== saved;

  function changeDraft(value: SegmentDraft | null) {
    persistDraft(key, value);
    setDraft(value);
    setError('');
  }

  async function save() {
    if (!draft || saving) return;
    if (conflict && !window.confirm('原文或已保存译文已更新。已对照当前版本，仍用这份草稿保存？')) return;
    setSaving(true);
    try {
      await onSave(segment.paragraphIndex, draft.text);
      // Another editor instance may have opened the same paragraph while the request was in flight.
      if (readDraft(key)?.text === draft.text) changeDraft(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    } finally { setSaving(false); }
  }

  return (
    <Stack gap="xs">
      <Textarea aria-label={`第 ${segment.paragraphIndex + 1} 段译文`} autosize minRows={2}
        value={draft?.text ?? saved} placeholder="在此写入译文…" disabled={recycleBin || saving}
        onChange={(event) => {
          const text = event.currentTarget.value;
          changeDraft(text === saved ? null : { source: draft?.source ?? segment.sourceText, baseline: draft?.baseline ?? saved, text });
        }} />
      {draft ? <Text size="xs" c="dimmed">当前标签页已保留草稿，点击保存后写入任务。</Text> : null}
      {conflict ? <Alert color="yellow" title="草稿编辑期间，任务内容已更新">
        当前已保存译文：{saved || '（空）'}。请对照本页原文后再保存。
      </Alert> : null}
      {error ? <Alert color="red" title="草稿尚未保存">{error}</Alert> : null}
      <Group gap="xs">
        <Button size="compact-xs" loading={saving} disabled={recycleBin || !draft} onClick={() => void save()}>保存</Button>
        <Button size="compact-xs" variant="default" disabled={recycleBin || saving || !draft} onClick={() => changeDraft(null)}>撤销未保存修改</Button>
        {segment.status === 'failed' && canRetry ? <Button color="orange" size="compact-xs" disabled={recycleBin || saving} onClick={() => void onRetry(segment.paragraphIndex)}>重试本段</Button>
          : segment.status === 'failed' ? <Text size="xs" c="orange">请在上方追加补译指令并继续 Agent。</Text> : null}
      </Group>
    </Stack>
  );
}
