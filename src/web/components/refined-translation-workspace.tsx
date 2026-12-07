import { agentConfigSchema, defaultAgentSkills, agentOperations, type AgentConfig } from '../../server/contracts/refined-agent';
import { RefinedAgentConfigFields } from './refined-agent-config';
import { RefinedAgentPanel } from './refined-agent-panel';
import { revisionLimitsError } from '../../server/contracts/refined-finalization';
import { reopenRefinedParagraph, fetchRefinedAgentSkills, saveRefinedAgentSkills } from '../services/api';
import { useEffect, useRef, useState } from 'react';
import {
  Badge,
  SegmentedControl,
  Button,
  Checkbox,
  Group,
  Modal,
  MultiSelect,
  Paper,
  Progress,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import {
  IconArchive,
  IconArrowRight,
  IconPlus,
} from '@tabler/icons-react';

import {
  createRefinedTask,
  syncRefinedSource,
  createRefinedTerm,
  bulkDeleteRefinedTerms,
  bulkUpdateRefinedTerms,
  chatWithRefinedChapterAgent,
  deleteRefinedTask,
  deleteRefinedTerm,
  extractRefinedTerms,
  fetchLibraryNovels,
  fetchLlmProvidersPreferences,
  fetchRefinedChapter,
  fetchRefinedPurgeStatus,
  fetchRefinedReviews,
  fetchRefinedTask,
  fetchRefinedTasks,
  fetchRefinedTerms,
  refinedTaskAction,
  rotateExternalToken,
  resolveRefinedReview,
  retryRefinedFailedSegments,
  suggestRefinedTranslationGlossaryRevision,
  updateRefinedSegment,
  updateRefinedChapterTitle,
  updateRefinedTask,
  updateRefinedTerm,
  purgeRefinedTask,
  type RefinedSegment,
  type RefinedReview,
  type RefinedTask,
  type RefinedTaskDetail,
  type RefinedTerm,
} from '../services/api';
import { buildRefinedPath, type RefinedPosition } from '../services/app-routes';
import { RefinedTranslationTaskPanel } from './refined-translation-task-panel';

interface Props {
  position: RefinedPosition;
  onNavigate: (path: string, replace?: boolean) => void;
  onNotify: (notice: { tone: 'info' | 'success' | 'error'; title: string; message: string }) => void;
}

interface PurgeStatus {
  canPurge: boolean;
  remainingDays: number;
  deletedAt: string | null;
}

type TaskAction = 'advance' | 'pause' | 'resume' | 'restore' | 'delete' | 'retry-failed' | 'purge';
type Review = RefinedReview;

const STAGE_LABEL: Record<string, string> = {
  glossary_setup: '确认术语候选',
  glossary_translation: '确认术语译法',
  translating: '正文初翻',
  checking: '遗漏检查',
  reviewing: '审核校对',
  revising: '审核修订',
  completed: '已完成',
};

export function RefinedTranslationWorkspace(props: Props) {
  const [taskQuery, setTaskQuery] = useState('');
  const [taskStatus, setTaskStatus] = useState('all');
  return <WorkspaceView key={props.position.taskId ?? (props.position.trash ? 'list:trash' : 'list:active')}
    {...props} taskQuery={taskQuery} setTaskQuery={setTaskQuery} taskStatus={taskStatus} setTaskStatus={setTaskStatus} />;
}

function WorkspaceView({ position, onNavigate, onNotify, taskQuery, setTaskQuery, taskStatus, setTaskStatus }: Props & {
  taskQuery: string;
  setTaskQuery: (query: string) => void;
  taskStatus: string;
  setTaskStatus: (status: string) => void;
}) {
  const selectedId = position.taskId;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const navigate = (next: RefinedPosition, replace = false) => {
    if (mounted.current) onNavigate(buildRefinedPath(next), replace);
  };
  const openTask = (taskId: string) => navigate({ taskId, chapterId: null, tab: 'translation', trash: false });
  const openList = (trash: boolean, replace = false) => navigate({ taskId: null, chapterId: null, tab: 'translation', trash }, replace);
  const [tasks, setTasks] = useState<RefinedTask[]>([]);
  const [purgeStatuses, setPurgeStatuses] = useState<Record<string, PurgeStatus>>({});
  const [detail, setDetail] = useState<RefinedTaskDetail | null>(null);
  const [terms, setTerms] = useState<RefinedTerm[]>([]);
  const chapterId = detail?.chapters.find((chapter) => chapter.chapterId === position.chapterId)?.chapterId ?? detail?.chapters[0]?.chapterId ?? null;
  const detailRequestVersionRef = useRef(0);
  const [detailError, setDetailError] = useState('');
  const [chapterError, setChapterError] = useState('');
  const [chapterRetry, setChapterRetry] = useState(0);
  const [loadedChapterId, setLoadedChapterId] = useState<string | null>(null);
  const [loadedSegments, setSegments] = useState<RefinedSegment[]>([]);
  const segments = loadedChapterId === chapterId ? loadedSegments : [];
  const [reviews, setReviews] = useState<Review[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [modeFilter, setModeFilter] = useState('all');
  const [executionMode, setExecutionMode] = useState<'workflow' | 'agent' | 'external'>('workflow');
  const [agentConfig, setAgentConfig] = useState<AgentConfig>({ initialCommand: '完成本任务的文学翻译、术语整理、审核修订与导出。保留叙事风格，遇到歧义或需确认的术语时等待我处理。', controller: { providerId: '', modelId: '' }, chapterIds: [], permissions: agentOperations.filter((operation) => operation !== 'confirm_terms'), skills: structuredClone(defaultAgentSkills), budget: { maxCalls: 300, maxMinutes: 120, maxRevisions: 30, maxNoProgress: 5 } });
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [reuseTasks, setReuseTasks] = useState<RefinedTask[]>([]);
  const [reuseTaskId, setReuseTaskId] = useState<string | null>(null);
  const recycleBin = position.trash || Boolean(detail?.task.deletedAt);
  const [novelOptions, setNovelOptions] = useState<Array<{ value: string; label: string; translationOnly?: boolean }>>([]);
  const [modelOptions, setModelOptions] = useState<Array<{ value: string; label: string; translationOnly?: boolean }>>([]);
  const [modelKeys, setModelKeys] = useState<Record<string, string>>({});
  const [modelThinking, setModelThinking] = useState<Record<string, boolean>>({});
  const [translationModelKeys, setTranslationModelKeys] = useState<string[]>([]);
  const [translationThinking, setTranslationThinking] = useState(false);
  const [newSource, setNewSource] = useState('');
  const [newName, setNewName] = useState('');
  const [newSourceLang, setNewSourceLang] = useState('');
  const [newTargetLang, setNewTargetLang] = useState('');
  const [newRevisionLimit, setNewRevisionLimit] = useState('3');
  const [newReviewRounds, setNewReviewRounds] = useState('5');
  const filteredTasks = tasks.filter((task) => (modeFilter === 'all' || (task.executionMode ?? 'workflow') === modeFilter) && (taskStatus === 'all' || task.status === taskStatus) && `${task.name} ${task.novelTitle} ${task.author}`.toLocaleLowerCase().includes(taskQuery.trim().toLocaleLowerCase()));

  const loadTasks = async () => {
    try {
      if (selectedId) {
        if (recycleBin) setPurgeStatuses({ [selectedId]: await fetchRefinedPurgeStatus(selectedId) });
        return;
      }
      const result = await fetchRefinedTasks(recycleBin);
      setTasks(result.tasks);
      if (recycleBin) {
        const entries = await Promise.all(result.tasks.map(async (task) => [task.id, await fetchRefinedPurgeStatus(task.id)] as const));
        setPurgeStatuses(Object.fromEntries(entries));
      } else {
        setPurgeStatuses({});
      }
    } catch (error) {
      onNotify({ tone: 'error', title: '无法读取精翻任务', message: error instanceof Error ? error.message : '请稍后重试。' });
    }
  };

  const loadDetail = async (taskId: string) => {
    const requestVersion = ++detailRequestVersionRef.current;
    try {
      const next = await fetchRefinedTask(taskId);
      if (!mounted.current || requestVersion !== detailRequestVersionRef.current) return;
      const [termResult, reviewResult] = await Promise.all([fetchRefinedTerms(taskId), fetchRefinedReviews(taskId)]);
      if (!mounted.current || requestVersion !== detailRequestVersionRef.current) return;
      setDetailError('');
      setTerms(termResult.terms);
      setReviews(reviewResult.reviews);
      setDetail(next);
    } catch (error) {
      if (!mounted.current || requestVersion !== detailRequestVersionRef.current) return;
      setDetail(null);
      setDetailError(error instanceof Error ? error.message : '请稍后重试。');
    }
  };

  useEffect(() => {
    if (!detail || position.chapterId === chapterId) return;
    if (position.chapterId) {
      onNotify({ tone: 'info', title: '链接中的章节不存在', message: chapterId ? '已打开此任务的第一章。' : '此任务暂无章节。' });
    }
    navigate({ ...position, chapterId }, true);
  }, [detail, position, chapterId]);

  useEffect(() => {
    if (!detail || !chapterId) return;
    let active = true;
    setChapterError('');
    void fetchRefinedChapter(detail.task.id, chapterId).then((chapter) => {
      if (!active) return;
      setLoadedChapterId(chapterId);
      setSegments(chapter.segments);
    }).catch((error: unknown) => {
      if (!active) return;
      setLoadedChapterId(null);
      setSegments([]);
      setChapterError(error instanceof Error ? error.message : '请稍后重试。');
    });
    return () => { active = false; };
  }, [detail, chapterId, chapterRetry]);

  useEffect(() => { void loadTasks(); }, [recycleBin]);
  useEffect(() => {
    void fetchLlmProvidersPreferences().then((providers) => setModelOptions(providers.providers.flatMap((provider) => provider.enabled ? provider.models.filter((model) => model.enabled && model.isConfigured && model.resolvedCapabilities.includes('chat')).map((model) => ({ value: `${provider.id}\u0000${model.modelId}`, label: `${provider.label} / ${model.modelId}${model.translationMessageFormat !== 'general' ? ' · 专用翻译' : ''}`, translationOnly: model.translationMessageFormat !== 'general' })) : [])));
  }, []);
  useEffect(() => { if (selectedId) void loadDetail(selectedId); return () => { detailRequestVersionRef.current++; }; }, [selectedId]);
  useEffect(() => {
    if (!selectedId) return undefined;
    const stream = new EventSource(`/api/refined-translations/tasks/${encodeURIComponent(selectedId)}/stream`);
    const refresh = () => { void loadDetail(selectedId); void loadTasks(); };
    stream.addEventListener('task_updated', refresh);
    stream.addEventListener('review_updated', refresh);
    stream.addEventListener('segment_updated', refresh);
    stream.onerror = () => { /* EventSource reconnects automatically; explicit refresh is reserved for next event. */ };
    return () => stream.close();
  }, [selectedId, recycleBin]);

  const openCreate = async () => {
    try {
      const [result, providers, availableTasks, defaults] = await Promise.all([fetchLibraryNovels(), fetchLlmProvidersPreferences(), fetchRefinedTasks(), fetchRefinedAgentSkills()]);
      setAgentConfig((current) => ({ ...current, skills: defaults.skills }));
      setReuseTasks(availableTasks.tasks);
      setReuseTaskId(null);
      setNovelOptions(result.novels.filter((item) => item.downloadedChapters > 0).map((item) => ({ value: `${item.sourceId}\u0000${item.metadata.novelId}`, label: `${item.metadata.title}（已采集 ${item.downloadedChapters} 章）` })));
      setModelOptions(providers.providers.flatMap((provider) => provider.enabled ? provider.models.filter((model) => model.enabled && model.isConfigured && model.resolvedCapabilities.includes('chat')).map((model) => ({ value: `${provider.id}\u0000${model.modelId}`, label: `${provider.label} / ${model.modelId}${model.translationMessageFormat !== 'general' ? ' · 专用翻译' : ''}`, translationOnly: model.translationMessageFormat !== 'general' })) : []));
      setCreateOpen(true);
    } catch (error) {
      onNotify({ tone: 'error', title: '无法加载创建配置', message: error instanceof Error ? error.message : '请稍后重试。' });
    }
  };

  const saveSegment = async (index: number, text: string) => {
    const target = segments.find((segment) => segment.paragraphIndex === index);
    if (!target || target.taskId !== selectedId || target.chapterId !== chapterId) throw new Error('章节已切换，请返回原段落保存。');
    await updateRefinedSegment(target.taskId, target.chapterId, index, text, text.trim() ? 'translated' : 'pending');
    setSegments((current) => current.map((segment) => segment.id === target.id ? { ...segment, translatedText: text, status: text.trim() ? 'translated' : 'pending' } : segment));
  };

  const runAction = async (action: TaskAction) => {
    if (!selectedId) return;
    try {
      if (action === 'delete') {
        await deleteRefinedTask(selectedId);
        openList(recycleBin, true);
        return;
      } else if (action === 'purge') {
        await purgeRefinedTask(selectedId);
        openList(recycleBin, true);
        return;
      } else if (action === 'retry-failed') {
        await retryRefinedFailedSegments(selectedId);
      } else {
        await refinedTaskAction(selectedId, action);
        if (action === 'restore') {
          openList(true, true);
          return;
        }
      }
    } catch (error) {
      onNotify({ tone: 'error', title: '操作未完成', message: error instanceof Error ? error.message : '请稍后重试。' });
      return;
    }
    await loadTasks();
    await loadDetail(selectedId);
  };

  if (selectedId && !detail) {
    return <Stack align="flex-start">
      <Button variant="subtle" onClick={() => openList(recycleBin)}>返回任务列表</Button>
      {detailError ? <><Text role="alert">无法打开精翻任务。{detailError}</Text>
        <Button variant="light" onClick={() => void loadDetail(selectedId)}>重新加载任务</Button></>
        : <Text role="status">正在打开精翻任务…</Text>}
    </Stack>;
  }

  return <Stack gap="lg" className="refined-workspace">
    {!detail && <Paper p="sm" radius="lg" style={{ background: 'linear-gradient(120deg, rgba(44,29,20,.92), rgba(25,18,15,.88))', border: '1px solid rgba(255,209,102,.25)' }}>
      <Group justify="space-between" align="flex-start">
        <Text size="sm" c="dimmed">{recycleBin ? '已删除任务可恢复；永久删除前会再次确认。' : '选择已有任务，或从已下载的小说创建独立精翻任务。'}</Text>
        <Group>
          <Button variant="subtle" color="gray" leftSection={<IconArchive size={16} />} onClick={() => openList(!recycleBin)}>{recycleBin ? '返回任务' : '回收站'}</Button>
          <Button leftSection={<IconPlus size={16} />} onClick={() => void openCreate()}>新建精翻任务</Button>
        </Group>
      </Group>
    </Paper>}
    {detail ?  <Stack gap="sm">
      <Group justify="space-between"><Button variant="subtle" leftSection={<IconArrowRight size={15} style={{ transform: 'rotate(180deg)' }} />} onClick={() => openList(recycleBin)}>返回任务列表</Button><Text size="sm" fw={600}>{detail.task.name}</Text></Group>
      {detail.task.executionMode === 'external' && !detail.task.deletedAt && <ExternalAccess key={detail.task.id} taskId={detail.task.id} />}
      {!detail.task.deletedAt && <Group justify="flex-end"><Button variant="light" disabled={detail.task.status === 'running' || !detail.task.sourceId || !detail.task.novelId} onClick={() => {
        void fetchRefinedTasks().then((result) => { setReuseTasks(result.tasks); setReuseTaskId(null); setSyncOpen(true); }).catch((error: unknown) => onNotify({ tone: 'error', title: '无法加载同步配置', message: error instanceof Error ? error.message : '请稍后重试。' }));
      }}>同步原文</Button></Group>}
      <Paper className="refined-task-surface" p="lg" radius="lg" style={{ background: 'rgba(31,21,16,.72)', border: '1px solid rgba(168,133,96,.18)' }}>
        <Stack gap="lg">{detail.agent && !recycleBin ? <RefinedAgentPanel key={detail.task.id} detail={detail} models={modelOptions} refresh={() => loadDetail(detail.task.id)} onNotify={onNotify} /> : null}
        {position.tab === 'translation' && chapterId && loadedChapterId !== chapterId && !chapterError &&
          <Text role="status" size="sm">正在读取章节…</Text>}
        {chapterError && <Group><Text role="alert">无法读取章节。{chapterError}</Text>
          <Button variant="light" onClick={() => setChapterRetry((count) => count + 1)}>重试章节</Button></Group>}
        <RefinedTranslationTaskPanel
          detail={detail}
          terms={terms}
          chapterId={chapterId}
          segments={segments}
          reviews={reviews}
          recycleBin={recycleBin}
          {...(purgeStatuses[detail.task.id] ? { purgeStatus: purgeStatuses[detail.task.id] } : {})}
          modelOptions={modelOptions}
          activeTab={position.tab}
          onPositionChange={(tab, nextChapterId = chapterId) => navigate({ ...position, tab, chapterId: nextChapterId })}
          onSaveSegment={saveSegment}
          onReopenSegment={async (index) => {
            if (!selectedId || !chapterId) return;
            try { await reopenRefinedParagraph(selectedId, chapterId, index); await loadDetail(selectedId); }
            catch (error) { onNotify({ tone: 'error', title: '无法重新开启', message: error instanceof Error ? error.message : '请稍后重试。' }); }
          }}
          onSaveChapterTitle={async (translatedTitle) => { if (!selectedId || !chapterId) return; await updateRefinedChapterTitle(selectedId, chapterId, translatedTitle); await loadDetail(selectedId); }}
          onRetrySegment={async (paragraphIndex) => { if (!selectedId || !chapterId) return; await retryRefinedFailedSegments(selectedId, chapterId, paragraphIndex); await loadDetail(selectedId); }}
          onResolveReview={async (reviewId, resolution, reason) => {
            if (!selectedId) return;
            await resolveRefinedReview(selectedId, reviewId, resolution, reason);
            setReviews((items) => items.map((item) => item.id === reviewId ? { ...item, resolution, resolved: resolution !== 'open' } : item));
          }}
          onApplyReviewReplacement={async (review) => {
            if (!selectedId || !review.replacementText || review.paragraphIndices.length !== 1) return;
            const paragraphIndex = review.paragraphIndices[0]!;
            await updateRefinedSegment(selectedId, review.chapterId, paragraphIndex, review.replacementText);
            await resolveRefinedReview(selectedId, review.id, 'resolved', '人工确认并应用审核建议译文。');
            setReviews((items) => items.map((item) => item.id === review.id ? { ...item, resolution: 'accepted', resolutionNote: '已一键接受结构化替换文本。', resolved: true } : item));
            setSegments((items) => items.map((segment) => segment.chapterId === review.chapterId && segment.paragraphIndex === paragraphIndex ? { ...segment, translatedText: review.replacementText!, status: 'translated' } : segment));
            onNotify({ tone: 'success', title: '已应用审核替换', message: `已替换第 ${paragraphIndex + 1} 段，并从待处理审核中移除。` });
          }}
          onUpdateTerm={async (termId, input) => {
            if (!selectedId) return;
            const result = await updateRefinedTerm(selectedId, termId, input);
            setTerms((current) => current.map((term) => term.id === termId ? result.term : term));
          }}
          onBulkUpdateTerms={async (termIds, status) => {
            if (!selectedId) return;
            const result = await bulkUpdateRefinedTerms(selectedId, termIds, status);
            setTerms((current) => current.map((term) => result.terms.find((updated) => updated.id === term.id) ?? term));
          }}
          onBulkDeleteTerms={async (termIds) => {
            if (!selectedId) return;
            const result = await bulkDeleteRefinedTerms(selectedId, termIds);
            setTerms((current) => current.filter((term) => !result.deletedIds.includes(term.id)));
          }}
          onCreateTerm={async (sourceTerm) => { if (!selectedId) return; const result = await createRefinedTerm(selectedId, { sourceTerm }); setTerms((current) => [...current, result.term]); }}
          onDeleteTerm={async (termId) => { if (!selectedId) return; await deleteRefinedTerm(selectedId, termId); setTerms((current) => current.filter((term) => term.id !== termId)); }}
          onExtractTerms={async () => {
            if (!selectedId) throw new Error('请先选择精翻任务。');
            const result = await extractRefinedTerms(selectedId);
            setTerms(result.terms);
            void loadDetail(selectedId);
            return result;
          }}
          onUpdateTask={async (input) => {
            if (!selectedId) return;
            await updateRefinedTask(selectedId, input);
            await loadDetail(selectedId);
            await loadTasks();
          }}
          onSuggestTerm={async (termId, feedback) => selectedId ? (await suggestRefinedTranslationGlossaryRevision(selectedId, termId, feedback)).suggestion : ''}
          onAgentChat={async (input) => {
            if (!selectedId || !chapterId) throw new Error('请先选择章节。');
            return chatWithRefinedChapterAgent(selectedId, chapterId, input);
          }}
          onAction={runAction}
        /></Stack>
      </Paper>
    </Stack> : <Stack gap="md">
      <Paper p="md" radius="lg" style={{ background: 'rgba(31,21,16,.54)', border: '1px solid rgba(168,133,96,.18)' }}>
        <Group justify="space-between" align="flex-end"><Stack gap={2}><Title order={3}>{recycleBin ? '精翻任务回收站' : '全部精翻任务'}</Title><Text size="sm" c="dimmed">按任务快速筛选；选择卡片后进入全宽工作区。</Text></Stack><Text size="sm" c="yellow">共 {filteredTasks.length} 个任务</Text></Group>
        <SimpleGrid cols={{ base: 1, sm: 3 }} mt="sm"><TextInput value={taskQuery} onChange={(event) => setTaskQuery(event.currentTarget.value)} label="搜索任务" placeholder="任务名、小说名或作者" /><Select label="按执行方式筛选" value={modeFilter} onChange={value => setModeFilter(value ?? 'all')} data={[{ value: 'all', label: '全部方式' }, { value: 'workflow', label: '固定流程' }, { value: 'agent', label: 'Agent 自主执行' }, { value: 'external', label: '外部执行' }]} /><Select label="任务状态" value={taskStatus} onChange={(value) => setTaskStatus(value ?? 'all')} data={[{ value: 'all', label: '全部状态' }, { value: 'running', label: '正在处理' }, { value: 'paused', label: '已暂停' }, { value: 'needs_attention', label: '需要处理' }, { value: 'completed', label: '已完成' }]} /></SimpleGrid>
      </Paper>
      <SimpleGrid cols={{ base: 1, sm: 2, xl: 3 }} spacing="lg">
        {filteredTasks.map((task) => <TaskCard key={task.id} task={task} selected={false} recycleBin={recycleBin} {...(purgeStatuses[task.id] ? { purgeStatus: purgeStatuses[task.id] } : {})} onClick={() => openTask(task.id)} />)}
      </SimpleGrid>
      {!filteredTasks.length ? <Paper p="xl" radius="md"><Text c="dimmed" ta="center">{tasks.length ? '没有符合当前筛选条件的任务。' : recycleBin ? '回收站为空。' : '还没有精翻任务。'}</Text></Paper> : null}
    </Stack>}
    <Modal opened={createOpen} onClose={() => setCreateOpen(false)} title="从已抓取小说创建精翻任务" centered size="lg">
      <Stack>
        <Stack gap="xs"><Text size="sm" fw={500}>执行方式</Text><SegmentedControl aria-label="执行方式" value={executionMode} onChange={(value) => setExecutionMode(value as 'workflow' | 'agent' | 'external')} data={[{ value: 'workflow', label: '固定流程' }, { value: 'agent', label: 'Agent 自主执行' }, { value: 'external', label: '外部执行' }]} /><Text size="sm" c="dimmed">{executionMode === 'workflow' ? '按术语、初翻、审核与修订的既定阶段推进。' : executionMode === 'external' ? '使用自己的翻译工具，通过任务令牌读取原文、提交译文。' : '主控根据目标自主选择工具。创建后先查看配置，再手动启动。'}</Text></Stack>
        <Select label="翻译源" data={novelOptions} value={newSource} onChange={(value) => { setNewSource(value ?? ''); setReuseTaskId(null); }} searchable />
        <TextInput label="任务名称（可留空）" value={newName} onChange={(event) => setNewName(event.currentTarget.value)} placeholder="默认：小说名 精翻任务 日期" />
        <SimpleGrid cols={{ base: 1, sm: 2 }}><TextInput label="源语言（留空继承偏好）" value={newSourceLang} onChange={(event) => setNewSourceLang(event.currentTarget.value)} placeholder="ja" /><TextInput label="目标语言（留空继承偏好）" value={newTargetLang} onChange={(event) => setNewTargetLang(event.currentTarget.value)} placeholder="zh-CN" /></SimpleGrid>
        <Select label="带入已有精翻译文（可选）" description="仅带入同源、同语言且原文一致的段落；保留术语确认步骤，带入译文重新审核。" clearable searchable value={reuseTaskId} data={reuseTasks.filter((task) => `${task.sourceId}\u0000${task.novelId}` === newSource).map((task) => ({ value: task.id, label: `${task.name}（${task.sourceLang} → ${task.targetLang}）` }))} onChange={(value) => {
          setReuseTaskId(value); const donor = reuseTasks.find((task) => task.id === value); if (donor) { setNewSourceLang(donor.sourceLang); setNewTargetLang(donor.targetLang); }
        }} />
        {executionMode === 'agent' ? <Stack><RefinedAgentConfigFields value={agentConfig} onChange={setAgentConfig} models={modelOptions} /><Button variant="subtle" onClick={() => void saveRefinedAgentSkills(agentConfig.skills).then(({ skills }) => { setAgentConfig((current) => ({ ...current, skills })); onNotify({ tone: 'success', title: '默认技能已更新', message: '仅用于之后创建的任务，已有任务继续使用自己的快照。' }); }).catch((error: unknown) => onNotify({ tone: 'error', title: '保存失败', message: error instanceof Error ? error.message : '请检查技能配置。' }))}>将这些技能保存为新任务默认值</Button></Stack> : null}
        {executionMode !== 'external' && <><Text size="xs" c="dimmed">未选择时自动继承全局翻译模型。可分别覆盖任务内各自动步骤。</Text>
        <SimpleGrid cols={{ base: 1, sm: 2 }}><TextInput label="同一段最多自动修订次数" value={newRevisionLimit} onChange={(event) => setNewRevisionLimit(event.currentTarget.value)} /><TextInput label="章节最大审核轮次" value={newReviewRounds} onChange={(event) => setNewReviewRounds(event.currentTarget.value)} /></SimpleGrid>
        {revisionLimitsError(Number(newRevisionLimit), Number(newReviewRounds)) ? <Text c="red" size="sm">{revisionLimitsError(Number(newRevisionLimit), Number(newReviewRounds))}</Text> : null}
        <SimpleGrid cols={{ base: 1, sm: 2 }}>{([['termExtractionModel', '术语提取'], ['termTranslationModel', '术语翻译'], ['omissionModel', '遗漏判定'], ['reviewModel', '审核校对']] as const).map(([key, label]) => <Stack key={key} gap={4}><Select label={label} data={modelOptions.filter((option) => !option.translationOnly)} clearable value={modelKeys[key] ?? null} onChange={(value) => setModelKeys((current) => ({ ...current, [key]: value ?? '' }))} /><Checkbox size="xs" label="启用模型思考" checked={modelThinking[key] ?? false} disabled={!modelKeys[key]} onChange={(event) => { const enabled = event.currentTarget.checked; setModelThinking((current) => ({ ...current, [key]: enabled })); }} /></Stack>)}</SimpleGrid><Stack gap={4}><MultiSelect label="正文初翻模型池" description="按段落轮转分配，配合任务并发数执行。" data={modelOptions} value={translationModelKeys} onChange={setTranslationModelKeys} clearable /><Checkbox size="xs" label="普通初翻模型启用思考（专用翻译模型始终关闭）" checked={translationThinking} disabled={!translationModelKeys.some((key) => !modelOptions.find((option) => option.value === key)?.translationOnly)} onChange={(event) => setTranslationThinking(event.currentTarget.checked)} /></Stack><Text size="xs" c="dimmed">仅在所选模型支持原生思考时开启；翻译、审核等步骤可分别设置。</Text></>}
        <Button loading={creating} disabled={!newSource || creating || (executionMode === 'agent' && !agentConfigSchema.safeParse(agentConfig).success)} onClick={() => {
          const [sourceId, novelId] = newSource.split('\u0000');
          if (!sourceId || !novelId) return;
          const route = (key: string) => {
            const [providerId, modelId] = (modelKeys[key] ?? '').split('\u0000');
            return providerId && modelId ? { providerId, modelId, ...(modelThinking[key] ? { thinkingEnabled: true } : {}) } : null;
          };
          const translationModels = translationModelKeys.flatMap((key) => { const [providerId, modelId] = key.split('\u0000'); return providerId && modelId ? [{ providerId, modelId, ...(translationThinking && !modelOptions.find((option) => option.value === key)?.translationOnly ? { thinkingEnabled: true } : {}) }] : []; });
          const limitsError = revisionLimitsError(Number(newRevisionLimit), Number(newReviewRounds));
          if (executionMode !== 'external' && limitsError) { onNotify({ tone: 'error', title: '配置无效', message: limitsError }); return; }
          setCreating(true);
          void createRefinedTask({ executionMode, ...(executionMode === 'agent' ? { agentConfig } : {}), sourceId, novelId, ...(reuseTaskId ? { reuseTaskId } : {}), ...(newName.trim() ? { name: newName.trim() } : {}), ...(newSourceLang.trim() ? { sourceLang: newSourceLang.trim() } : {}), ...(newTargetLang.trim() ? { targetLang: newTargetLang.trim() } : {}), ...(executionMode === 'external' ? {} : { modelConfig: { maxParagraphRevisions: Number(newRevisionLimit), maxReviewRounds: Number(newReviewRounds), termExtractionModel: route('termExtractionModel'), termTranslationModel: route('termTranslationModel'), translationModels, omissionModel: route('omissionModel'), reviewModel: route('reviewModel') } }) }).then(({ task }) => {
            setCreateOpen(false); setNewName(''); setNewSourceLang(''); setNewTargetLang(''); setModelKeys({}); setModelThinking({}); setTranslationModelKeys([]); setTranslationThinking(false); openTask(task.id);
            onNotify({ tone: 'success', title: '精翻任务已创建', message: '已将正文和术语候选快照到独立任务。' });
          }).catch((error: unknown) => onNotify({ tone: 'error', title: '创建失败', message: error instanceof Error ? error.message : '请稍后再试。' })).finally(() => setCreating(false));
        }}>{executionMode === 'agent' ? '创建并查看执行配置' : executionMode === 'external' ? '创建外部任务' : '创建并进入术语确认'}</Button>
      </Stack>
    </Modal>
    <Modal opened={syncOpen} onClose={() => { if (!syncing) setSyncOpen(false); }} title="同步任务原文" centered>
      <Stack>
        <Text size="sm">同步书库中最新已下载的原文与元数据。请先在书库完成抓取或编辑；新增、修改的段落待译，未变段落保留译文，受影响章节重新审核。源书缺失的章节仍保留在任务中。</Text>
        <Select label="同时带入其他精翻任务的译文（可选）" description="只填补原文一致的缺译段落，保留当前任务已有译文。" clearable searchable value={reuseTaskId} onChange={setReuseTaskId} disabled={syncing} data={reuseTasks.filter((task) => detail && task.id !== detail.task.id && task.sourceId === detail.task.sourceId && task.novelId === detail.task.novelId && task.sourceLang === detail.task.sourceLang && task.targetLang === detail.task.targetLang).map((task) => ({ value: task.id, label: task.name }))} />
        <Button loading={syncing} disabled={!detail || detail.task.status === 'running'} onClick={() => {
          if (!detail) return;
          const id = detail.task.id;
          setSyncing(true);
          void syncRefinedSource(id, reuseTaskId ? { reuseTaskId } : {}).then(async ({ summary }) => {
            setSyncOpen(false);
            await loadTasks(); await loadDetail(id);
            onNotify({ tone: 'success', title: '原文同步完成', message: `新增 ${summary.addedChapters} 章，更新 ${summary.updatedChapters} 章；保留 ${summary.preservedSegments} 段译文，带入 ${summary.reusedSegments} 段，待译 ${summary.pendingSegments} 段。${summary.metadataChanged ? '元数据已更新。' : ''}` });
          }).catch((error: unknown) => onNotify({ tone: 'error', title: '同步失败', message: error instanceof Error ? error.message : '请稍后重试。' })).finally(() => setSyncing(false));
        }}>确认同步</Button>
      </Stack>
    </Modal>
  </Stack>;
}

function TaskCard({ task, selected, recycleBin, purgeStatus, onClick }: { task: RefinedTask; selected: boolean; recycleBin: boolean; purgeStatus?: PurgeStatus; onClick: () => void }) {
  return <Paper p="md" radius="md" role="button" tabIndex={0} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onClick(); } }} onClick={onClick} style={{ cursor: 'pointer', border: selected ? '1px solid #ffd166' : '1px solid rgba(168,133,96,.18)', background: 'rgba(31,21,16,.72)' }}>
    <Group justify="space-between" wrap="wrap" align="flex-start"><Text fw={700} lineClamp={2} title={task.name} style={{ minWidth: 0, flex: '1 1 180px' }}>{task.name}</Text><Badge style={{ flexShrink: 0, whiteSpace: 'nowrap' }} color={task.deletedAt ? 'red' : task.status === 'completed' ? 'green' : task.status === 'needs_attention' ? 'orange' : 'yellow'}>{task.deletedAt ? '回收站' : task.status === 'completed' ? '已完成' : task.status === 'needs_attention' ? '需人工介入' : task.executionMode === 'agent' ? (task.status === 'running' ? '自主处理中' : 'Agent 未运行') : task.executionMode === 'external' ? '外部执行' : STAGE_LABEL[task.stage]}</Badge></Group>
    <Text size="xs" c="dimmed" mt={5}>{task.novelTitle}</Text>
    {task.progress ? <><Progress mt="xs" size="xs" value={task.progress.total ? task.progress.completed / task.progress.total * 100 : 0} color={task.progress.failed ? 'orange' : 'brand'} /><Text size="xs" c="dimmed" mt={3}>进度 {task.progress.completed}/{task.progress.total} 段{task.progress.failed ? ` · 失败 ${task.progress.failed}` : ''}</Text></> : null}
    {recycleBin && purgeStatus ? <Text size="xs" c={purgeStatus.canPurge ? 'red.3' : 'yellow.3'} mt={4}>标记于 {purgeStatus.deletedAt ? new Date(purgeStatus.deletedAt).toLocaleDateString() : '—'} · {purgeStatus.canPurge ? '已可永久删除' : `${purgeStatus.remainingDays} 天后可永久删除`}</Text> : null}
    <Text size="xs" c="dimmed" mt={4}>更新于 {new Date(task.updatedAt).toLocaleString()}</Text>
  </Paper>;
}

function ExternalAccess({ taskId }: { taskId: string }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Paper p="md"><Stack gap="xs">
    <Text fw={600}>外部工具授权</Text><Text size="sm">任务 ID · {taskId}</Text>
    <Text size="sm">为此任务生成访问令牌。重新生成后，旧令牌立即失效。</Text>
    <Button variant="light" loading={busy} onClick={async () => {
      setBusy(true); setError('');
      try { setToken((await rotateExternalToken(taskId)).token); }
      catch (cause) { setError(cause instanceof Error ? cause.message : '生成令牌失败'); }
      finally { setBusy(false); }
    }}>生成或更换任务令牌</Button>
    {token && <TextInput label="任务令牌（仅本次显示）" readOnly value={token} onFocus={event => event.currentTarget.select()} />}
    {error && <Text role="alert">{error}</Text>}
  </Stack></Paper>;
}
