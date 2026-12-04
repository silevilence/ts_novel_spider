import { resolveNovelTarget } from '../../server/contracts/novel-target';
import { startTransition, useEffect, useEffectEvent, useRef, useState } from 'react';

import {
  controlBrowserTask,
  createControlTask,
  fetchControlSources,
  fetchHealth,
  fetchNovelPreview,
  fetchRecentTasks,
  fetchTask,
} from './api';
import { SseTaskLogBridge } from './task-log-bridge';
import { formatTaskStatus, isActiveTaskStatus } from './task-status';
import type { HealthPayload } from '../../server/routes/health';
import type {
  ApiTaskSnapshot,
  ControlPreviewPayload,
  ControlSourcesPayload,
} from '../../server/routes/control-center';

export type NoticeTone = 'success' | 'error' | 'info';

export interface NoticeInput {
  tone: NoticeTone;
  title: string;
  message: string;
}
interface TaskSubmissionTarget {
  sourceId: string;
  novelId: string;
  kind?: 'direct' | 'browser';
}

interface TaskSubmissionOptions {
  chapterIds?: string[];
  forceRefetch: boolean;
  chapterConcurrency: number;
  chapterRetryCount: number;
}

function readTaskDefaults() {
  const defaults = { forceRefetch: false, chapterConcurrency: 4, chapterRetryCount: 1 };
  try {
    const stored = JSON.parse(window.localStorage.getItem('capture-task-defaults') ?? 'null') as Partial<typeof defaults> | null;
    return {
      forceRefetch: stored?.forceRefetch === true,
      chapterConcurrency: validatedInteger(stored?.chapterConcurrency, 1, 12, defaults.chapterConcurrency),
      chapterRetryCount: validatedInteger(stored?.chapterRetryCount, 0, 5, defaults.chapterRetryCount),
    };
  } catch { return defaults; }
}

function validatedInteger(value: unknown, min: number, max: number, fallback: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

export interface ControlCenterModel {
  health: HealthPayload | null;
  errorMessage: string | null;
  preview: ControlPreviewPayload | null;
  previewError: string | null;
  sources: ControlSourcesPayload['sources'];
  selectedSource: ControlSourcesPayload['sources'][number] | null;
  selectedSourceId: string;
  novelId: string;
  targetHint: string | null;
  targetError: string | null;
  selectedChapterIds: string[];
  currentTask: ApiTaskSnapshot | null;
  recentTasks: ApiTaskSnapshot[];
  previewBusy: boolean;
  taskBusy: boolean;
  isBusy: boolean;
  streamState: 'idle' | 'connected' | 'reconnecting';
  forceRefetch: boolean;
  chapterConcurrency: number;
  chapterRetryCount: number;
  captureKind: 'direct' | 'browser';
  getSourceLabel: (sourceId: string) => string;
  setNovelId: (value: string) => void;
  setForceRefetch: (value: boolean) => void;
  setChapterConcurrency: (value: number) => void;
  setChapterRetryCount: (value: number) => void;
  setCaptureKind: (value: 'direct' | 'browser') => void;
  handleSourceChange: (sourceId: string) => void;
  handlePreviewSubmit: () => Promise<void>;
  handleCreateTask: () => Promise<void>;
  handlePickTask: (taskId: string) => Promise<void>;
  handleRetryFailed: () => Promise<void>;
  handleBrowserTaskControl: (action: 'pause' | 'continue' | 'abort') => Promise<void>;
  toggleChapterSelection: (chapterId: string) => void;
  selectAllChapters: () => void;
  selectPendingChapters: () => void;
  selectFailedChapters: () => void;
  clearSelectedChapters: () => void;
}

export function useControlCenterModel(onNotice: (notice: NoticeInput) => void): ControlCenterModel {
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState<ControlPreviewPayload | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [sources, setSources] = useState<ControlSourcesPayload['sources']>([]);
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [novelId, setNovelIdState] = useState('');
  const [targetHint, setTargetHint] = useState<string | null>(null);
  const [targetError, setTargetError] = useState<string | null>(null);
  const previewGeneration = useRef(0);
  const [selectedChapterIds, setSelectedChapterIds] = useState<string[]>([]);
  const [currentTask, setCurrentTask] = useState<ApiTaskSnapshot | null>(null);
  const [recentTasks, setRecentTasks] = useState<ApiTaskSnapshot[]>([]);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [taskBusy, setTaskBusy] = useState(false);
  const [streamState, setStreamState] = useState<'idle' | 'connected' | 'reconnecting'>('idle');
  const [taskDefaults, setTaskDefaults] = useState(readTaskDefaults);
  const { forceRefetch, chapterConcurrency, chapterRetryCount } = taskDefaults;
  useEffect(() => {
    try { window.localStorage.setItem('capture-task-defaults', JSON.stringify(taskDefaults)); }
    catch { /* 当前会话仍可使用选定的参数。 */ }
  }, [taskDefaults]);
  const [captureKind, setCaptureKindState] = useState<'direct' | 'browser'>('direct');
  const lastObservedTaskRef = useRef<{ id: string; status: ApiTaskSnapshot['status'] } | null>(null);
  const publishNotice = useEffectEvent(onNotice);

  const hydratePreview = useEffectEvent((payload: ControlPreviewPayload) => {
    startTransition(() => {
      setPreview(payload);
      setPreviewError(null);
      setSelectedChapterIds(defaultSelectedChapterIds(payload.chapters));
      if (payload.activeTask) {
        setCurrentTask(payload.activeTask);
      }
    });
  });

  const refreshRecentTasks = useEffectEvent(async () => {
    const payload = await fetchRecentTasks();

    startTransition(() => {
      setRecentTasks(payload.tasks);
    });
  });

  const refreshPreview = useEffectEvent(async (sourceId: string, targetNovelId: string) => {
    const generation = ++previewGeneration.current;
    setPreviewBusy(true);
    setPreviewError(null);

    try {
      const payload = await fetchNovelPreview(sourceId, targetNovelId, captureKind);
      if (generation !== previewGeneration.current) return;
      hydratePreview(payload);
      publishNotice({
        tone: 'success',
        title: '目录解析完成',
        message: `${payload.metadata.title} 共 ${payload.metadata.chapterCount} 章，待采集 ${defaultSelectedChapterIds(payload.chapters).length} 章。`,
      });
    } catch (error) {
      if (generation !== previewGeneration.current) return;
      const message = error instanceof Error ? error.message : 'Preview request failed.';
      setPreviewError(message);
    } finally {
      if (generation === previewGeneration.current) setPreviewBusy(false);
    }
  });

  const hydrateTask = useEffectEvent((task: ApiTaskSnapshot) => {
    startTransition(() => {
      setCurrentTask(task);
    });

    if (task.status === 'completed' || task.status === 'failed' || task.status === 'aborted') {
      void refreshRecentTasks();

      if (task.sourceId === selectedSourceId && task.novelId === novelId) {
        void refreshPreview(task.sourceId, task.novelId);
      }
    }
  });

  useEffect(() => {
    let active = true;

    void Promise.all([fetchHealth(), fetchControlSources(), fetchRecentTasks()])
      .then(([healthPayload, sourcesPayload, tasksPayload]) => {
        if (!active) {
          return;
        }

        setHealth(healthPayload);
        setSources(sourcesPayload.sources);
        setRecentTasks(tasksPayload.tasks);

        const defaultSource = sourcesPayload.sources[0];
        if (defaultSource) {
          setSelectedSourceId(defaultSource.sourceId);
          setNovelIdState(defaultSource.defaultNovelId);
        }

        const activeTask = tasksPayload.tasks.find((task) => isActiveTaskStatus(task.status));

        if (activeTask) {
          setCurrentTask(activeTask);
        }
      })
      .catch((error: unknown) => {
        if (active) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          setErrorMessage(message);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!currentTask || !isActiveTaskStatus(currentTask.status)) {
      setStreamState('idle');
      return;
    }

    const bridge = new SseTaskLogBridge();
    setStreamState('connected');

    const unsubscribe = bridge.subscribe(currentTask.id, {
      onTaskUpdate: (task) => {
        hydrateTask(task);
        setStreamState('connected');
      },
      onError: () => {
        setStreamState('reconnecting');
      },
    });

    const pollId = window.setInterval(() => {
      void fetchTask(currentTask.id)
        .then((payload) => {
          hydrateTask(payload.task);
        })
        .catch(() => {
          setStreamState('reconnecting');
        });
    }, 2500);

    return () => {
      unsubscribe();
      window.clearInterval(pollId);
    };
  }, [currentTask?.id, currentTask?.status]);

  useEffect(() => {
    if (!currentTask) {
      lastObservedTaskRef.current = null;
      return;
    }

    const previous = lastObservedTaskRef.current;
    if (
      previous &&
      previous.id === currentTask.id &&
      previous.status !== currentTask.status &&
      (currentTask.status === 'completed' || currentTask.status === 'failed' || currentTask.status === 'aborted')
    ) {
      publishNotice({
        tone: currentTask.status === 'completed' && currentTask.progress.failedChapters === 0 ? 'success' : 'error',
        title: formatTaskStatus(currentTask.status, currentTask.progress),
        message: `${currentTask.novelId} 已结束，成功 ${currentTask.progress.completedChapters} 章，失败 ${currentTask.progress.failedChapters} 章。`,
      });
    }

    lastObservedTaskRef.current = { id: currentTask.id, status: currentTask.status };
  }, [currentTask, publishNotice]);

  const selectedSource = sources.find((source) => source.sourceId === selectedSourceId) ?? null;
  const isBusy = previewBusy || taskBusy;
  const sourceLabelMap = new Map(sources.map((source) => [source.sourceId, source.label]));

  async function handlePreviewSubmit() {
    const trimmedNovelId = novelId.trim();

    if (selectedSourceId.length === 0 || trimmedNovelId.length === 0) {
      return;
    }

    try {
      const target = resolveNovelTarget(selectedSourceId, trimmedNovelId);
      await refreshPreview(target.sourceId, target.novelId);
    } catch (error) { setTargetError((error as Error).message); }
  }

  async function submitTask(target: TaskSubmissionTarget, chapterIds?: string[]) {
    setTaskBusy(true);

    try {
      const payload = await createControlTask(
        buildTaskSubmissionInput(target, {
          ...(chapterIds && chapterIds.length > 0 ? { chapterIds } : {}),
          forceRefetch,
          chapterConcurrency,
          chapterRetryCount,
        }),
      );

      hydrateTask(payload.task);
      await refreshRecentTasks();
      publishNotice({
        tone: 'success',
        title: '采集任务已启动',
        message: `${payload.task.novelId} 已进入 ${formatTaskStatus(payload.task.status)}，可前往任务大盘查看进度。`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Task creation failed.';
      setPreviewError(message);
      publishNotice({ tone: 'error', title: '任务下发失败', message });
    } finally {
      setTaskBusy(false);
    }
  }

  async function handleCreateTask() {
    if (preview && selectedChapterIds.length === 0) return;
    const trimmedNovelId = novelId.trim();
    if (selectedSourceId.length === 0 || trimmedNovelId.length === 0) {
      return;
    }

    try {
      const target = resolveNovelTarget(selectedSourceId, trimmedNovelId);
      await submitTask({ ...target, kind: captureKind }, preview ? selectedChapterIds : undefined);
    } catch (error) { setTargetError((error as Error).message); }
  }

  async function handlePickTask(taskId: string) {
    try {
      const payload = await fetchTask(taskId);
      hydrateTask(payload.task);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Task query failed.';
      setPreviewError(message);
      publishNotice({ tone: 'error', title: '任务查询失败', message });
    }
  }

  async function handleRetryFailed() {
    const retryTarget = resolveRetryTaskTarget(currentTask);

    if (!retryTarget) {
      return;
    }

    await submitTask(retryTarget, retryTarget.chapterIds);
  }

  async function handleBrowserTaskControl(action: 'pause' | 'continue' | 'abort') {
    if (!currentTask || currentTask.kind !== 'browser') return;
    try {
      const payload = await controlBrowserTask(currentTask.id, action);
      hydrateTask(payload.task);
    } catch (error) {
      publishNotice({
        tone: 'error',
        title: '浏览器采集控制失败',
        message: error instanceof Error ? error.message : 'Browser task control failed.',
      });
    }
  }

  function invalidatePreview() {
    previewGeneration.current += 1;
    setPreviewBusy(false);
    setPreview(null);
    setPreviewError(null);
    setSelectedChapterIds([]);
  }

  function setNovelId(value: string) {
    invalidatePreview();
    setNovelIdState(value);
    setTargetHint(null);
    setTargetError(null);
    if (!value.trim()) return;
    try {
      const target = resolveNovelTarget(selectedSourceId, value);
      if (target.fromUrl) {
        const source = sources.find((item) => item.sourceId === target.sourceId);
        if (!source) throw new Error('此站点尚未启用。');
        setSelectedSourceId(target.sourceId);
        if (captureKind === 'browser' && !source.transports.includes('browser')) setCaptureKindState('direct');
        setTargetHint(`已识别：${source.label} · ${target.novelId}，点击解析目录继续。`);
      }
      setNovelIdState(target.novelId);
    } catch (error) { setTargetError((error as Error).message); }
  }

  function handleSourceChange(nextSourceId: string) {
    invalidatePreview();
    setTargetHint(null);
    setTargetError(null);
    const nextSource = sources.find((source) => source.sourceId === nextSourceId);
    if (captureKind === 'browser' && !nextSource?.transports.includes('browser')) setCaptureKindState('direct');
    setSelectedSourceId(nextSourceId);
    setNovelIdState(nextSource?.defaultNovelId ?? '');
    setPreview(null);
    setSelectedChapterIds([]);
  }

  function toggleChapterSelection(chapterId: string) {
    setSelectedChapterIds((current) =>
      current.includes(chapterId)
        ? current.filter((item) => item !== chapterId)
        : [...current, chapterId],
    );
  }

  function selectAllChapters() {
    setSelectedChapterIds((preview?.chapters ?? []).map((chapter) => chapter.id));
  }

  function selectPendingChapters() {
    setSelectedChapterIds(defaultSelectedChapterIds(preview?.chapters ?? []));
  }

  function selectFailedChapters() {
    setSelectedChapterIds(
      (preview?.chapters ?? [])
        .filter((chapter) => chapter.status === 'failed')
        .map((chapter) => chapter.id),
    );
  }

  function clearSelectedChapters() {
    setSelectedChapterIds([]);
  }

  function getSourceLabel(sourceId: string): string {
    return sourceLabelMap.get(sourceId) ?? sourceId;
  }

  function setChapterConcurrency(value: number) {
    setTaskDefaults((current) => ({ ...current, chapterConcurrency: Math.min(12, Math.max(1, Math.trunc(value) || 1)) }));
  }

  function setChapterRetryCount(value: number) {
    setTaskDefaults((current) => ({ ...current, chapterRetryCount: Math.min(5, Math.max(0, Math.trunc(value) || 0)) }));
  }

  return {
    health,
    errorMessage,
    preview,
    previewError,
    sources,
    selectedSource,
    selectedSourceId,
    novelId,
    targetHint,
    targetError,
    selectedChapterIds,
    currentTask,
    recentTasks,
    previewBusy,
    taskBusy,
    isBusy,
    streamState,
    forceRefetch,
    chapterConcurrency,
    chapterRetryCount,
    captureKind,
    getSourceLabel,
    setNovelId,
    setForceRefetch: (value) => setTaskDefaults((current) => ({ ...current, forceRefetch: value })),
    setChapterConcurrency,
    setChapterRetryCount,
    setCaptureKind: (value) => {
      invalidatePreview();
      setCaptureKindState(value);
      setPreview(null);
      setSelectedChapterIds([]);
    },
    handleSourceChange,
    handlePreviewSubmit,
    handleCreateTask,
    handlePickTask,
    handleRetryFailed,
    handleBrowserTaskControl,
    toggleChapterSelection,
    selectAllChapters,
    selectPendingChapters,
    selectFailedChapters,
    clearSelectedChapters,
  };
}

function defaultSelectedChapterIds(chapters: Array<{ id: string; status: string }>): string[] {
  return chapters
    .filter((chapter) => chapter.status !== 'downloaded')
    .map((chapter) => chapter.id);
}

export function buildTaskSubmissionInput(
  target: TaskSubmissionTarget,
  options: TaskSubmissionOptions,
): Parameters<typeof createControlTask>[0] {
  return {
    sourceId: target.sourceId,
    novelId: target.novelId,
    ...(target.kind ? { kind: target.kind } : {}),
    ...(options.chapterIds && options.chapterIds.length > 0 ? { chapterIds: options.chapterIds } : {}),
    forceRefetch: options.forceRefetch,
    chapterConcurrency: options.chapterConcurrency,
    chapterRetryCount: options.chapterRetryCount,
  };
}

export function resolveRetryTaskTarget(
  currentTask: ApiTaskSnapshot | null,
): (TaskSubmissionTarget & { chapterIds: string[] }) | null {
  if (!currentTask) {
    return null;
  }

  const chapterIds = currentTask.failures.map((failure) => failure.chapterId);
  if (chapterIds.length === 0 && currentTask.kind !== 'browser') {
    return null;
  }

  return {
    sourceId: currentTask.sourceId,
    novelId: currentTask.novelId,
    kind: currentTask.kind,
    chapterIds: chapterIds.length > 0 ? chapterIds : currentTask.options.chapterIds,
  };
}
