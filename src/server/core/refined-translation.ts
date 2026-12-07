import { paragraphRevisionLimit, revisionLimitsError } from '../contracts/refined-finalization';
import { reviseRefinedChapter } from './refined-revision';
import { refinedModelFormat, resolveRefinedChatRoute, validateRefinedModelRoles } from './refined-translation-models';
import { buildIndexTranslatePrompt, detectIndexTranslatePromptEcho } from './translation/nodes/index-translate-messages';
import { buildHyMt2Prompt, detectHyMt2PromptEcho, normalizeHyMt2Response } from './translation/nodes/hy-mt2-messages';
import { hasTranslationGlossaryEcho, hasTranslationBackgroundEcho } from './translation/nodes/translation-prompt-materials';
import { buildGlossaryExtractionPrompt, buildGlossarySourceWindows, parseGlossaryCandidates, GLOSSARY_EXTRACTION_SOURCE_LIMIT } from './glossary-extraction';
import crypto from 'node:crypto';
import { ExternalTranslationService } from './refined-external';
import { RefinedAgentRuntime } from './refined-agent';
import { modelContextLimit, textRequestFits, splitTextForContext, batchForContext, contextOutputReserve } from './llm-context-budget';

import { Annotation, END, START, StateGraph } from '@langchain/langgraph';

import type { GeneratedLibraryExport, LibraryExportFormat, LibraryExportTranslationMode, LocalExportEngine, TranslatedParagraph } from './export-engine';
import type { RefinedTranslationModelConfig, RefinedTranslationReviewResolution, RefinedTranslationSegmentStatus, RefinedTranslationStage, RefinedTranslationTaskStatus, RefinedTranslationTermStatus, SqliteNovelRepository, StoredRefinedTranslationReviewRow, StoredRefinedTranslationTaskRow } from './novel-repository';
import type { SystemPreferencesService } from './system-preferences';
import type { StoredChapterRecord, StoredNovelSnapshot } from './spider';
import { createRefinedTranslationTools } from './refined-translation-tools';
import { splitChapterParagraphs } from './translation/nodes/segment-node';
import { generateRefinedTranslationText, runRefinedTranslationToolAgent } from './translation/nodes/translate-node';
import { resolveTranslationModel } from './translation-pipeline';

export const REFINED_TRANSLATION_STAGES: Array<{ id: RefinedTranslationStage; label: string; automatic: boolean }> = [
  { id: 'glossary_setup', label: '术语表建立', automatic: false },
  { id: 'glossary_translation', label: '术语翻译确认', automatic: false },
  { id: 'translating', label: '正文初翻', automatic: true },
  { id: 'checking', label: '遗漏检查', automatic: true },
  { id: 'reviewing', label: '审核校对', automatic: true },
  { id: 'revising', label: '审核修订', automatic: true },
  { id: 'completed', label: '完成', automatic: false },
];

const DEFAULT_MAX_REVIEW_ROUNDS = 5;
const GRAPH_ENTITY_PRIORITY_SCALE = 10;
const TRANSLATION_CONTEXT_SEGMENTS = 3;

type RefinedTextGenerator = (preferences: SystemPreferencesService, route: { providerId: string; modelId: string; thinkingEnabled?: boolean }, system: string, prompt: string, signal?: AbortSignal) => Promise<string>;
type RefinedToolAgentRunner = (preferences: SystemPreferencesService, route: { providerId: string; modelId: string; thinkingEnabled?: boolean }, system: string, prompt: string, tools: import('ai').ToolSet, firstToolName?: string, signal?: AbortSignal) => Promise<{ text: string; toolCallCount: number; toolCalls: Array<{ toolName: string; input: unknown }> }>;
type WorkflowDecision = 'pause' | 'retranslate' | 'review' | 'reuse_review' | 'revise' | 'next_chapter' | 'complete' | 'needs_attention';
export type RefinedChapterAgentMode = 'read' | 'edit_review' | 'edit_skip_review';
export interface RefinedChapterAgentEdit { paragraphIndex: number; translatedText: string; }

interface RefinedWorkflowStateValue {
  taskId: string;
  stage: RefinedTranslationStage;
  chapterId: string | null;
  decision: WorkflowDecision;
}

/** 任务状态图的状态完全由任务专属 SQLite checkpoint 镜像，服务重启后可重新执行。 */
const RefinedWorkflowState = Annotation.Root({
  taskId: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  stage: Annotation<RefinedTranslationStage>({ reducer: (_previous, next) => next, default: () => 'glossary_setup' }),
  chapterId: Annotation<string | null>({ reducer: (_previous, next) => next, default: () => null }),
  decision: Annotation<WorkflowDecision>({ reducer: (_previous, next) => next, default: () => 'pause' }),
});

export interface RefinedTranslationTaskDetail {
  agent: import('../contracts/refined-agent').AgentState | null;
  task: StoredRefinedTranslationTaskRow;
  chapters: ReturnType<SqliteNovelRepository['listRefinedTranslationChapters']>;
  progress: { total: number; translated: number; pending: number; failed: number; skipped: number; reviewedChapters: number; currentRound: number };
  stepProgress: { glossary: { total: number; confirmed: number; excluded: number }; chapters: { total: number; reviewed: number; needsAttention: number } };
  logs: ReturnType<SqliteNovelRepository['listRefinedTranslationLogs']>;
  checkpoints: ReturnType<SqliteNovelRepository['listRefinedTranslationCheckpoints']>;
  transitions: ReturnType<SqliteNovelRepository['listRefinedTranslationTransitions']>;
  revisions: ReturnType<SqliteNovelRepository['listRefinedRevisions']>;
  workflow: typeof REFINED_TRANSLATION_STAGES;
}

export interface RefinedTranslationStreamEvent {
  type: 'task_updated' | 'log' | 'segment_updated' | 'review_updated';
  taskId: string;
  chapterId?: string;
  paragraphIndex?: number;
}

export interface RefinedGlossaryExtractionResult {
  terms: ReturnType<SqliteNovelRepository['listRefinedTranslationTerms']>;
  candidates: number;
  added: number;
  total: number;
}

export class RefinedTranslationService {
  readonly agent: RefinedAgentRuntime;
  #agentChapterScope: readonly string[] | undefined;
  /** Validate all effective executor roles before charging the controller. */
  validateAgentExecution(taskId: string) {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task) throw new Error('任务不存在。');
    this.#validateStart(task);
    if (!this.#resolveRoute(task, 'translationModels')) throw new Error('请配置可用的正文翻译模型。');
    for (const key of ['termExtractionModel', 'termTranslationModel', 'omissionModel', 'reviewModel'] as const) this.#chatRoute(task.modelConfig[key]);
  }
  /** Execute a domain operation on a caller-owned isolated draft, never the state graph. */
  async executeAgentDomain(taskId: string, operation: import('../contracts/refined-agent').AgentOperation, chapterId: string | null, signal: AbortSignal, chapterScope?: readonly string[]) {
    this.#agentChapterScope = chapterScope;
    signal.throwIfAborted();
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task || task.deletedAt) throw new Error('任务不存在。');
    if (chapterId && !this.#repository.getRefinedTranslationChapter(taskId, chapterId)) throw new Error('章节不属于当前任务。');
    switch (operation) {
      case 'extract_terms': return this.extractGlossaryCandidates(taskId, signal, chapterId ? [chapterId] : undefined);
      case 'translate_terms': return this.#translateGlossary(taskId, signal);
      case 'confirm_terms': return this.bulkUpdateTerms(taskId, this.listTerms(taskId).filter((term) => term.status === 'pending' && term.targetTerm?.trim()).map((term) => term.id), 'confirmed');
      case 'translate_metadata': return this.#translateMetadata(taskId, signal);
      case 'translate_chapter': if (chapterId) return this.#translateChapter(taskId, chapterId, signal); break;
      case 'check_chapter': if (chapterId) return this.#checkChapter(taskId, chapterId, signal); break;
      case 'review_chapter': if (chapterId) return this.#reviewChapter(taskId, chapterId, signal); break;
      case 'revise_chapter': if (chapterId) return this.#reviseChapter(taskId, chapterId, signal); break;
    }
    throw new Error('请选择章节或使用专用导出入口。');
  }

  /** Reuse specialized translation templates for a volume heading. */
  async translateAgentVolume(taskId: string, title: string, signal: AbortSignal): Promise<string> {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task) throw new Error('任务不存在。');
    const route = this.#resolveRoute(task, 'translationModels');
    if (!route) throw new Error('缺少翻译模型。');
    const glossary = this.listTerms(taskId).filter((term) => term.status === 'confirmed' && term.targetTerm).map((term) => `${term.sourceTerm} = ${term.targetTerm}`).join('\n');
    return this.#translateText(route, `将卷标题从${task.sourceLang}翻译为${task.targetLang}，只输出译文。`, title, glossary, '', signal, task);
  }
  readonly #listeners = new Map<string, Set<(event: RefinedTranslationStreamEvent) => void>>();
  readonly external: ExternalTranslationService;
  readonly #repository: SqliteNovelRepository;
  readonly #preferences: SystemPreferencesService;
  readonly #exportEngine: LocalExportEngine;
  readonly #generateText: RefinedTextGenerator;
  readonly #runToolAgent: RefinedToolAgentRunner | null;
  readonly #abortControllers = new Map<string, AbortController>();

  constructor(repository: SqliteNovelRepository, preferences: SystemPreferencesService, exportEngine: LocalExportEngine, generateText: RefinedTextGenerator = generateRefinedTranslationText, toolAgentRunner?: RefinedToolAgentRunner) {
    this.#repository = repository;
    this.external = new ExternalTranslationService(repository, (id, message) => this.#touch(id, message));
    this.#preferences = preferences;
    this.#exportEngine = exportEngine;
    this.#generateText = generateText;
    this.agent = new RefinedAgentRuntime(repository, preferences, exportEngine, this, (taskId) => this.#emit(taskId, { type: 'task_updated', taskId }), undefined, generateText);
    this.#runToolAgent = toolAgentRunner ?? (generateText === generateRefinedTranslationText ? async (runnerPreferences, route, system, prompt, tools, firstToolName, signal) => {
      const result = await runRefinedTranslationToolAgent(runnerPreferences, route, system, prompt, tools, firstToolName, signal);
      return { ...result, toolCalls: result.toolCalls };
    } : null);
  }

  recoverInterruptedTasks(): void {
    this.agent.recover();
    const resumedTaskIds = new Set<string>();
    for (const task of this.#repository.listResumableRefinedTranslationTasks()) {
      if (task.executionMode !== 'workflow') continue;
      resumedTaskIds.add(task.id);
      this.#log(task.id, 'info', '服务重启后从最近 checkpoint 恢复任务。');
      void this.#run(task.id);
    }
    // Older versions could mark a task as needing attention while the workflow still
    // had later chapters to process. Repair that persisted mismatch on startup so the
    // user is not asked to intervene before the automatic pass reaches the final chapter.
    for (const task of this.#repository.listRefinedTranslationTasks()) {
      if (task.executionMode !== 'workflow') continue;
      if (resumedTaskIds.has(task.id) || task.status !== 'needs_attention' || task.stage === 'completed') continue;
      this.#resumeRemainingAutomaticWork(task.id, '服务重启时检测到旧状态错配');
    }
  }

  createTask(sourceId: string, novelId: string, input: { executionMode?: StoredRefinedTranslationTaskRow['executionMode']; agentConfig?: unknown; name?: string | undefined; sourceLang?: string | undefined; targetLang?: string | undefined; reuseTaskId?: string; modelConfig?: Partial<RefinedTranslationModelConfig> | undefined }): StoredRefinedTranslationTaskRow {
    const agentConfig = input.executionMode === 'agent' ? this.agent.validate(input.agentConfig) : null;
    if (input.executionMode && !['workflow', 'agent', 'external'].includes(input.executionMode)) throw new Error('执行模式无效。');
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);
    if (!snapshot) throw new Error(`Library novel ${sourceId}/${novelId} was not found.`);
    const chapters = snapshot.chapters.filter((chapter) => chapter.status === 'downloaded' && chapter.content?.trim()).map((chapter) => ({ id: chapter.id, index: chapter.index, title: chapter.title, volumeTitle: chapter.volumeTitle ?? null, content: chapter.content!, paragraphs: splitChapterParagraphs(chapter.content!) }));
    if (!chapters.length) throw new Error('请先至少采集一章正文，再创建精翻任务。');
    const preferences = this.#preferences.getTranslationState().config;
    const modelConfig: RefinedTranslationModelConfig = {
      termExtractionModel: toRoute(preferences.termExtractionModel), termTranslationModel: null,
      translationModels: preferences.translationModels.flatMap((route) => { const item = toRoute(route); return item ? [item] : []; }),
      omissionModel: null, reviewModel: null, concurrency: preferences.translationConcurrency, maxReviewRounds: DEFAULT_MAX_REVIEW_ROUNDS, ...input.modelConfig,
    };
    if (input.executionMode !== 'external') Object.assign(modelConfig, validateRefinedModelRoles(this.#preferences, modelConfig));
    const termMap = new Map<string, { sourceTerm: string; targetTerm: string | null; entityType: string | null; priority: number; suggestion: string | null }>();
    for (const term of this.#repository.listTranslationTerms(sourceId, novelId, 'confirmed')) termMap.set(term.sourceTerm, { sourceTerm: term.sourceTerm, targetTerm: term.targetTerm, entityType: term.entityType, priority: term.priority, suggestion: null });
    for (const entity of this.#repository.listKnowledgeGraphEntities(sourceId, novelId)) if (!termMap.has(entity.name)) termMap.set(entity.name, { sourceTerm: entity.name, targetTerm: null, entityType: entity.entityType, priority: Math.round(entity.prominence * GRAPH_ENTITY_PRIORITY_SCALE), suggestion: '来自知识图谱实体，建议人工确认。' });
    const today = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short' }).format(new Date());
    if (agentConfig?.chapterIds.some((id) => !chapters.some((chapter) => chapter.id === id))) throw new Error('章节范围不属于当前小说。');
    const task = this.#repository.refinedAgentTransaction(() => {
    const created = this.#repository.createRefinedTranslationTask({ executionMode: input.executionMode === 'external' ? 'external' : 'workflow', id: crypto.randomUUID(), sourceId, novelId, name: input.name?.trim() || `${snapshot.metadata.title} 精翻任务 ${today}`, novelTitle: snapshot.metadata.title, author: snapshot.metadata.author, sourceMetadata: { title: snapshot.metadata.title, author: snapshot.metadata.author, description: snapshot.metadata.description, tags: [...snapshot.metadata.tags], infoPageUrl: snapshot.metadata.infoPageUrl }, sourceLang: input.sourceLang ?? preferences.sourceLang, targetLang: input.targetLang ?? preferences.targetLang, modelConfig, chapters, terms: [...termMap.values()], ...(input.reuseTaskId ? { reuseTaskId: input.reuseTaskId } : {}) });
    if (agentConfig) { this.agent.create(created.id, agentConfig); created.executionMode = 'agent'; }
    return created;
    });
    this.#checkpoint(task.id, 'glossary_setup', { event: 'created', chapters: chapters.length, terms: termMap.size });
    this.#repository.appendRefinedTranslationTransition({ taskId: task.id, fromStage: null, toStage: 'glossary_setup', condition: '创建精翻任务并保存原文快照', chapterId: null, reviewRound: null });
    this.#emit(task.id, { type: 'task_updated', taskId: task.id });
    return task;
  }

  /** Refresh the independent snapshot without fetching remotely or starting model work. */
  syncSource(taskId: string, input: { reuseTaskId?: string } = {}) {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task || task.deletedAt) throw new Error('精翻任务不存在或已在回收站。');
    if (task.status === 'running' || this.#abortControllers.has(taskId) || this.agent.isActive(taskId)) throw new Error('请先暂停任务，并等待当前模型调用结束后再同步原文。');
    if (!task.sourceId || !task.novelId || this.#repository.getNovelPurgeStatus(task.sourceId, task.novelId)?.deletedAt) throw new Error('源小说不存在或已在回收站。');
    const snapshot = this.#repository.getSnapshot(task.sourceId, task.novelId);
    if (!snapshot) throw new Error('源小说不存在，无法同步原文。');
    const { title, author, description, tags, infoPageUrl } = snapshot.metadata;
    const summary = this.#repository.syncRefinedTranslationSource(taskId, {
      metadata: { title, author, description, tags: [...tags], infoPageUrl },
      chapters: snapshot.chapters.filter((chapter) => chapter.status === 'downloaded' && chapter.content?.trim()).map((chapter) => ({ id: chapter.id, index: chapter.index, title: chapter.title, volumeTitle: chapter.volumeTitle ?? null, content: chapter.content!, paragraphs: splitChapterParagraphs(chapter.content!) })),
      ...input,
    });
    this.#touch(taskId, `原文同步完成：新增 ${summary.addedChapters} 章，更新 ${summary.updatedChapters} 章，保留 ${summary.preservedSegments} 段译文，带入 ${summary.reusedSegments} 段译文，待译 ${summary.pendingSegments} 段。`);
    return { task: this.#repository.getRefinedTranslationTask(taskId)!, summary };
  }

  listTasks(recycleBin = false, allowedTaskId?: string) {
    return this.#repository.listRefinedTranslationTasks(recycleBin)
      .filter(task => !allowedTaskId || task.id === allowedTaskId)
      .filter((task) => recycleBin ? task.deletedAt !== null : task.deletedAt === null)
      .map((task) => {
        const segments = this.#repository.listRefinedTranslationChapters(task.id)
          .flatMap((chapter) => this.#repository.listRefinedTranslationSegments(task.id, chapter.chapterId));
        const completed = segments.filter((segment) => segment.status === 'translated' || segment.status === 'skipped').length;
        return { ...task, progress: { total: segments.length, completed, failed: segments.filter((segment) => segment.status === 'failed').length } };
      });
  }

  updateTaskConfiguration(taskId: string, input: { name?: string | undefined; sourceLang?: string | undefined; targetLang?: string | undefined; modelConfig?: RefinedTranslationModelConfig | undefined }): StoredRefinedTranslationTaskRow | null {
    if (!this.#editable(taskId)) return null;
    if (this.agent.isActive(taskId)) throw new Error('请先暂停 Agent 并等待在途调用结束。');
    if (input.modelConfig) input = { ...input, modelConfig: validateRefinedModelRoles(this.#preferences, input.modelConfig) };
    const updated = this.#repository.updateRefinedTranslationTask(taskId, input);
    if (updated) this.#touch(taskId, '任务配置已更新；尚未发起的模型调用将使用新配置，进行中的单次调用保持原配置。');
    return updated;
  }

  getTaskDetail(taskId: string): RefinedTranslationTaskDetail | null {
    this.#resumeRemainingAutomaticWork(taskId, '读取任务状态时发现仍有未完成章节');
    const agent = this.agent.snapshot(taskId);
    const task = this.#repository.getRefinedTranslationTask(taskId); if (!task) return null;
    const chapters = this.#repository.listRefinedTranslationChapters(taskId);
    const all = chapters.flatMap((chapter) => this.#repository.listRefinedTranslationSegments(taskId, chapter.chapterId));
    const terms = this.listTerms(taskId);
    const activeCheckpoint = this.#repository.getRefinedTranslationCheckpoint(taskId, task.stage)?.state;
    const activeChapterId = typeof activeCheckpoint?.chapterId === 'string' ? activeCheckpoint.chapterId : null;
    const activeChapter = activeChapterId ? chapters.find((chapter) => chapter.chapterId === activeChapterId) ?? null : null;
    return {
      agent,
      task,
      chapters,
      progress: { total: all.length, translated: all.filter((item) => item.status === 'translated').length, pending: all.filter((item) => item.status === 'pending').length, failed: all.filter((item) => item.status === 'failed').length, skipped: all.filter((item) => item.status === 'skipped').length, reviewedChapters: chapters.filter((chapter) => chapter.status === 'reviewed').length, currentRound: activeChapter?.reviewRound ?? 0 },
      stepProgress: { glossary: { total: terms.length, confirmed: terms.filter((term) => term.status === 'confirmed').length, excluded: terms.filter((term) => term.status === 'excluded').length }, chapters: { total: chapters.length, reviewed: chapters.filter((chapter) => chapter.status === 'reviewed').length, needsAttention: chapters.filter((chapter) => chapter.status === 'needs_attention' || chapter.status === 'failed').length } },
      logs: this.#repository.listRefinedTranslationLogs(taskId),
      checkpoints: this.#repository.listRefinedTranslationCheckpoints(taskId),
      transitions: this.#repository.listRefinedTranslationTransitions(taskId),
      revisions: this.#repository.listRefinedRevisions(taskId),
      workflow: REFINED_TRANSLATION_STAGES,
    };
  }

  getChapter(taskId: string, chapterId: string) { const chapter = this.#repository.getRefinedTranslationChapter(taskId, chapterId); return chapter ? { chapter, segments: this.#repository.listRefinedTranslationSegments(taskId, chapterId), reviews: this.#repository.listRefinedTranslationReviews(taskId, chapterId) } : null; }
  readOriginalChapter(taskId: string, chapterId: string) { const chapter = this.getChapter(taskId, chapterId); const task = this.#repository.getRefinedTranslationTask(taskId); return chapter ? { metadata: task?.sourceMetadata ?? null, chapter: chapter.chapter, title: chapter.chapter.title, paragraphs: chapter.segments.map(({ paragraphIndex, sourceText }) => ({ paragraphIndex, sourceText })) } : null; }
  readOriginalChapters(taskId: string, chapterIds?: string[]) { const wanted = chapterIds?.length ? new Set(chapterIds) : null; return this.#repository.listRefinedTranslationChapters(taskId).filter((chapter) => !wanted || wanted.has(chapter.chapterId)).flatMap((chapter) => { const result = this.readOriginalChapter(taskId, chapter.chapterId); return result ? [result] : []; }); }
  readCurrentTranslation(taskId: string, chapterId: string) { return this.getChapter(taskId, chapterId); }
  readCurrentTranslations(taskId: string, chapterIds?: string[]) { const wanted = chapterIds?.length ? new Set(chapterIds) : null; return this.#repository.listRefinedTranslationChapters(taskId).filter((chapter) => !wanted || wanted.has(chapter.chapterId)).flatMap((chapter) => { const result = this.getChapter(taskId, chapter.chapterId); return result ? [result] : []; }); }
  readChapterTranslation(taskId: string, chapterId: string) { return this.getChapter(taskId, chapterId); }
  readUntranslatedSegments(taskId: string, chapterId?: string) { const chapters = chapterId ? [this.#repository.getRefinedTranslationChapter(taskId, chapterId)].filter((item): item is NonNullable<typeof item> => item !== null) : this.#repository.listRefinedTranslationChapters(taskId); return chapters.flatMap((chapter) => this.#repository.listRefinedTranslationSegments(taskId, chapter.chapterId).filter((segment) => segment.status === 'pending' || segment.status === 'failed')); }
  readContextChapters(taskId: string, chapterId: string) { const chapters = this.#repository.listRefinedTranslationChapters(taskId); const index = chapters.findIndex((chapter) => chapter.chapterId === chapterId); return [chapters[index - 1], chapters[index + 1]].filter((chapter): chapter is NonNullable<typeof chapter> => Boolean(chapter) && (!this.#agentChapterScope || this.#agentChapterScope.includes(chapter!.chapterId))).map((chapter) => this.getChapter(taskId, chapter.chapterId)!); }
  listTerms(taskId: string) { return this.#repository.listRefinedTranslationTerms(taskId); }
  createTerm(taskId: string, input: { sourceTerm: string; targetTerm?: string | null; entityType?: string | null; priority?: number; suggestion?: string | null; status?: RefinedTranslationTermStatus }) { if (!this.#editable(taskId)) return null; if (!input.sourceTerm.trim()) throw new Error('源术语不能为空。'); const term = this.#repository.createRefinedTranslationTerm(taskId, input); this.#touch(taskId, `已新增术语“${term.sourceTerm}”。`); return term; }
  updateTerm(taskId: string, termId: string, input: { targetTerm?: string | null; entityType?: string | null; priority?: number; suggestion?: string | null; status?: RefinedTranslationTermStatus }) { if (!this.#editable(taskId)) return null; const term = this.#repository.updateRefinedTranslationTerm(taskId, termId, input); if (term) this.#touch(taskId, '已更新术语表。'); return term; }
  deleteTerm(taskId: string, termId: string) { if (!this.#editable(taskId)) return false; const ok = this.#repository.deleteRefinedTranslationTerm(taskId, termId); if (ok) this.#touch(taskId, '已删除术语。'); return ok; }
  deleteTerms(taskId: string, termIds: string[]) {
    if (!this.#editable(taskId)) return [];
    const deletedIds = this.#repository.deleteRefinedTranslationTerms(taskId, termIds);
    if (deletedIds.length) this.#touch(taskId, `已批量删除 ${deletedIds.length} 条术语。`);
    return deletedIds;
  }
  bulkUpdateTerms(taskId: string, termIds: string[], status: Extract<RefinedTranslationTermStatus, 'confirmed' | 'excluded'>) { if (!this.#editable(taskId)) return []; return termIds.flatMap((termId) => { const term = this.#repository.updateRefinedTranslationTerm(taskId, termId, { status }); return term ? [term] : []; }); }
  writeSegment(taskId: string, chapterId: string, paragraphIndex: number, input: { translatedText: string | null; status?: RefinedTranslationSegmentStatus }) {
    if (!this.#editable(taskId)) return null;
    const status = input.status ?? (input.translatedText?.trim() ? 'translated' : 'pending');
    if (status === 'pending' && !input.translatedText) { const existing = this.#repository.listRefinedTranslationSegments(taskId, chapterId).find((row) => row.paragraphIndex === paragraphIndex); if (existing) this.#repository.resetParagraphRevisionState(taskId, existing.id); }
    const segment = this.#repository.updateRefinedTranslationSegment(taskId, chapterId, paragraphIndex, input.translatedText, status);
    if (segment) { this.#checkpoint(taskId, this.#repository.getRefinedTranslationTask(taskId)?.stage ?? 'translating', { chapterId, paragraphIndex, segmentStatus: segment.status }); this.#touch(taskId, `已保存第 ${paragraphIndex + 1} 段译文。`); this.#emit(taskId, { type: 'segment_updated', taskId, chapterId, paragraphIndex }); }
    return segment;
  }
  /** Explicitly reopen a finalized paragraph; editing text alone keeps its finalization marker. */
  reopenParagraph(taskId: string, chapterId: string, paragraphIndex: number, fromScratch = false) {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task || task.deletedAt) return null;
    if (task.status === 'running' || this.#abortControllers.has(taskId) || this.agent.isActive(taskId)) throw new Error('请先暂停任务并等待当前调用结束后重新开启段落。');
    const segment = this.#repository.listRefinedTranslationSegments(taskId, chapterId).find((row) => row.paragraphIndex === paragraphIndex);
    if (!segment) return null;
    this.#repository.resetParagraphRevisionState(taskId, segment.id);
    for (const other of this.#repository.listRefinedTranslationSegments(taskId, chapterId).filter((row) => row.id !== segment.id)) {
      const state = this.#repository.getParagraphRevisionState(taskId, other.id);
      this.#repository.saveParagraphRevisionState(taskId, other.id, { ...state, epoch: state.epoch + 1, lastCycle: null });
    }
    if (fromScratch) this.#repository.updateRefinedTranslationSegment(taskId, chapterId, paragraphIndex, null, 'pending');
    for (const review of this.#repository.listRefinedTranslationReviews(taskId, chapterId).filter((item) => item.paragraphIndices.includes(paragraphIndex))) this.#repository.updateRefinedTranslationReview(taskId, review.id, 'superseded', '用户重新开启段落，将重新审核。');
    this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound: 0, reviewScore: null, status: fromScratch ? 'pending' : 'translated' });
    const stage = fromScratch ? 'translating' : 'reviewing';
    this.#repository.updateRefinedTranslationTask(taskId, { status: 'paused', stage });
    this.#checkpoint(taskId, stage, { chapterId, event: 'paragraph_reopened', paragraphIndex, fromScratch });
    this.#touch(taskId, `已重新开启第 ${paragraphIndex + 1} 段，修订计数已清零，等待继续。`);
    return this.#repository.listRefinedTranslationSegments(taskId, chapterId).find((row) => row.paragraphIndex === paragraphIndex)!;
  }
  writeSegments(taskId: string, updates: Array<{ chapterId: string; paragraphIndex: number; translatedText: string; status?: RefinedTranslationSegmentStatus }>) {
    return updates.flatMap((update) => { const saved = this.writeSegment(taskId, update.chapterId, update.paragraphIndex, { translatedText: update.translatedText, ...(update.status ? { status: update.status } : {}) }); return saved ? [saved] : []; });
  }
  updateChapterTitle(taskId: string, chapterId: string, translatedTitle: string | null) {
    if (!this.#editable(taskId)) return null;
    const chapter = this.#repository.updateRefinedTranslationChapterTitle(taskId, chapterId, translatedTitle);
    if (chapter) this.#touch(taskId, `已保存第 ${chapter.chapterIndex} 章标题译文。`);
    return chapter;
  }
  readGlossary(taskId: string) { return this.listTerms(taskId); }
  async extractGlossaryCandidates(taskId: string, signal?: AbortSignal, chapterIds?: string[]): Promise<RefinedGlossaryExtractionResult> {
    if (!this.#editable(taskId)) throw new Error('回收站任务仅可查看与导出。');
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task) throw new Error('精翻任务不存在。');
    const route = this.#chatRoute(task.modelConfig.termExtractionModel);
    if (!route) throw new Error('未配置术语提取模型；请先在任务配置中选择模型。');
    const windows = buildGlossarySourceWindows(this.#repository.listRefinedTranslationChapters(taskId).filter((chapter) => !chapterIds || chapterIds.includes(chapter.chapterId))
      .map((chapter) => ({ id: chapter.chapterId, index: chapter.chapterIndex, title: chapter.title, content: chapter.sourceContent })), GLOSSARY_EXTRACTION_SOURCE_LIMIT, chapterIds ? Infinity : 1);
    if (!windows.length) throw new Error('任务中没有可用于提取术语的原文快照。');
    // Extraction is one bounded prompt over a local snapshot. A tool agent may repeatedly
    // read all chapters and spend up to eight tool steps, which turns a short glossary pass
    // into minutes of work before any candidate is added.
    const system = buildGlossaryExtractionPrompt(task.sourceLang);
    const candidates: ReturnType<typeof parseGlossaryCandidates> = [];
    for (const part of windows.flatMap(({ source }) => splitTextForContext(source, (text) => textRequestFits(modelContextLimit(this.#preferences, route), system, text)))) {
      const response = await this.#generateText(this.#preferences, route, system, part, signal);
      signal?.throwIfAborted();
      candidates.push(...parseGlossaryCandidates(response, Boolean(chapterIds)));
    }
    const existing = new Map(this.listTerms(taskId).map((term) => [term.sourceTerm, term]));
    let added = 0;
    for (const candidate of candidates) {
      const known = existing.get(candidate.sourceTerm);
      if (known) {
        this.#repository.updateRefinedTranslationTerm(taskId, known.id, { entityType: candidate.entityType ?? known.entityType, priority: candidate.priority, suggestion: candidate.suggestion ?? known.suggestion });
        continue;
      }
      const term = this.#repository.createRefinedTranslationTerm(taskId, { ...candidate, status: 'pending' });
      existing.set(term.sourceTerm, term);
      added += 1;
    }
    this.#checkpoint(taskId, 'glossary_setup', { event: 'ai_term_extraction', candidates: candidates.length, added });
    this.#touch(taskId, added ? `术语 AI 已提取 ${added} 条新候选，请人工确认。` : '术语 AI 未发现新的候选术语。');
    const terms = this.listTerms(taskId);
    return { terms, candidates: candidates.length, added, total: terms.length };
  }
  updateGlossaryTerm(taskId: string, termId: string, input: Parameters<RefinedTranslationService['updateTerm']>[2]) { return this.updateTerm(taskId, termId, input); }
  async suggestGlossaryRevision(taskId: string, termId: string, feedback: string): Promise<string> { const task = this.#repository.getRefinedTranslationTask(taskId); const term = this.listTerms(taskId).find((item) => item.id === termId); if (!task || !term) throw new Error('术语或任务不存在。'); const route = this.#chatRoute(task.modelConfig.termTranslationModel); if (!route) throw new Error('未配置可用的术语翻译模型。'); return this.#generateText(this.#preferences, route, `根据用户意见修改术语译法。只输出建议译文。用户意见：${feedback}`, `原术语：${term.sourceTerm}\n当前译文：${term.targetTerm ?? '（空）'}`); }
  async suggestSegmentRevision(taskId: string, chapterId: string, paragraphIndex: number, feedback: string): Promise<string> { const task = this.#repository.getRefinedTranslationTask(taskId); const segment = this.#repository.listRefinedTranslationSegments(taskId, chapterId).find((item) => item.paragraphIndex === paragraphIndex); if (!task || !segment) throw new Error('段落或任务不存在。'); const route = this.#resolveRoute(task, 'reviewModel'); if (!route) throw new Error('未配置可用的正文初翻模型。'); return this.#generateText(this.#preferences, route, `根据用户意见修改文学译文。只输出修改后的译文。用户意见：${feedback}`, `原文：${segment.sourceText}\n当前译文：${segment.translatedText ?? '（空）'}`); }
  async chatAboutChapter(taskId: string, chapterId: string, input: { message: string; mode: RefinedChapterAgentMode; paragraphIndices?: number[]; history?: Array<{ role: 'user' | 'assistant'; content: string }> }) {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (task?.executionMode === 'external') throw new Error('外部任务由外部工具编辑与审核。');
    const chapter = this.#repository.getRefinedTranslationChapter(taskId, chapterId);
    if (!task || !chapter) throw new Error('任务或章节不存在。');
    if (input.mode !== 'read' && (!this.#editable(taskId) || task.status === 'running')) throw new Error(task.status === 'running' ? '任务正在自动处理；请先暂停后再允许 Agent 编辑。' : '回收站任务仅支持只读问答。');
    const route = this.#resolveRoute(task, 'reviewModel');
    if (!route) throw new Error('未配置可用的章节 Agent 模型。');
    const selected = new Set((input.paragraphIndices ?? []).filter((index) => Number.isInteger(index) && index >= 0));
    const rows = this.#repository.listRefinedTranslationSegments(taskId, chapterId);
    const visibleRows = selected.size ? rows.filter((row) => selected.has(row.paragraphIndex)) : rows;
    const history = (input.history ?? []).slice(-8).map((item) => `${item.role === 'user' ? '用户' : 'Agent'}：${item.content}`).join('\n');
    const locator = `当前工具定位信息：task_id=${taskId}，chapter_id=${chapterId}，章节序号=${chapter.chapterIndex}。工具已经绑定到此任务和章节，不需要也不能自行传 task_id。`;
    const editInstruction = input.mode === 'read'
      ? '你处于只读模式：必须先按需调用 read_original_chapter、read_current_translation、read_glossary 读取任务物料；不能调用写入工具。随后直接以自然语言回答用户问题。'
      : '你处于编辑模式：必须先读取当前译文和术语表。每个确有必要的段落修改都必须调用 write_translation_segment。该工具会生成待用户批准的修改请求，调用后不要自行声称已经写入；不要修改未提供的段落。';
    const toolResult = await this.#tryRunToolAgent(taskId, route,
      `你是精翻工作区的章节 Agent。${editInstruction}\n${locator}`,
      `章节：${chapter.title}\n用户问题：${input.message}\n${history ? `历史对话：\n${history}\n` : ''}当前选中段落索引：${[...selected].join(', ') || '全部'}。`,
      createRefinedTranslationTools(this, { taskId, chapterIds: [chapterId], writable: input.mode !== 'read', requireWriteApproval: input.mode !== 'read' }),
    );
    const limit = modelContextLimit(this.#preferences, route);
    const system = `你是精翻工作区的章节 Agent。${input.mode === 'read' ? '你处于只读模式：不能提出或执行任何写入。直接以自然语言回答用户问题。' : '你处于编辑模式。仅返回 JSON：{"reply":"给用户的简短说明","edits":[{"paragraphIndex":0,"translatedText":"修改后的完整译文"}]}。只提交确有必要的段落修改；不要修改未提供的段落。'}\n${locator}`;
    const historyEntries = [...(input.history ?? []).slice(-8)];
    const render = (batch: typeof visibleRows) => `章节：${chapter.title}\n当前标题译文：${chapter.translatedTitle ?? '（未译）'}\n用户问题：${input.message}\n历史对话：\n${historyEntries.map((entry) => entry.role + '：' + entry.content).join('\n')}\n可用段落：\n${batch.map((row) => `段落 #${row.paragraphIndex + 1}（paragraphIndex=${row.paragraphIndex}）\n原文：${row.sourceText}\n当前译文：${row.translatedText ?? '（未译）'}`).join('\n\n')}`;
    while (historyEntries.length && !textRequestFits(limit, system, render(visibleRows))) historyEntries.shift();
    let response = toolResult?.text ?? '';
    if (!response) {
      const replies: string[] = [];
      const batches = visibleRows.length ? batchForContext(visibleRows, (batch) => textRequestFits(limit, system, render(batch))) : [[]];
      for (const batch of batches) replies.push(await this.#generateText(this.#preferences, route, system, render(batch)));
      if (input.mode === 'read') response = replies.join('\n\n');
      else {
        const parsed = replies.map(parseChapterAgentResponse);
        response = JSON.stringify({ reply: parsed.map((entry) => entry.reply).join('\n\n'), edits: parsed.flatMap((entry) => entry.edits) });
      }
    }
    if (input.mode === 'read') return { reply: response.trim(), mode: input.mode, appliedParagraphIndices: [] as number[], proposedEdits: [] as RefinedChapterAgentEdit[] };
    const toolEdits = toolResult?.toolCalls.flatMap((call) => {
      if (call.toolName !== 'write_translation_segment' || !call.input || typeof call.input !== 'object') return [];
      const value = call.input as { chapterId?: unknown; paragraphIndex?: unknown; translatedText?: unknown };
      return value.chapterId === chapterId && typeof value.paragraphIndex === 'number' && typeof value.translatedText === 'string' ? [{ paragraphIndex: value.paragraphIndex, translatedText: value.translatedText.trim() }] : [];
    }) ?? [];
    if (toolEdits.length) return { reply: response.trim() || '已生成待确认的章节修改请求。', mode: input.mode, appliedParagraphIndices: [] as number[], proposedEdits: toolEdits };
    const parsed = parseChapterAgentResponse(response);
    const proposedEdits = parsed.edits.filter((edit) => rows.some((row) => row.paragraphIndex === edit.paragraphIndex) && edit.translatedText.trim()).map((edit) => ({ paragraphIndex: edit.paragraphIndex, translatedText: edit.translatedText.trim() }));
    return { reply: parsed.reply || '已生成修改提案，请确认后再写入任务。', mode: input.mode, appliedParagraphIndices: [] as number[], proposedEdits };
  }
  async applyChapterAgentEdits(taskId: string, chapterId: string, input: { mode: Exclude<RefinedChapterAgentMode, 'read'>; edits: RefinedChapterAgentEdit[] }) {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (task?.executionMode === 'external') throw new Error('外部任务由外部工具编辑与审核。');
    const chapter = this.#repository.getRefinedTranslationChapter(taskId, chapterId);
    if (!task || !chapter || !this.#editable(taskId)) throw new Error('任务或章节不可编辑。');
    if (task.status === 'running') throw new Error('任务正在自动处理；请先暂停后再确认修改。');
    const rows = this.#repository.listRefinedTranslationSegments(taskId, chapterId);
    const appliedParagraphIndices: number[] = [];
    for (const edit of input.edits) {
      if (!rows.some((row) => row.paragraphIndex === edit.paragraphIndex) || !edit.translatedText.trim()) continue;
      this.writeSegment(taskId, chapterId, edit.paragraphIndex, { translatedText: edit.translatedText.trim(), status: 'translated' });
      appliedParagraphIndices.push(edit.paragraphIndex);
    }
    if (appliedParagraphIndices.length && input.mode === 'edit_review') {
      // Explicit review approval reopens edited finalizations before the review filter runs.
      for (const row of rows) {
        if (appliedParagraphIndices.includes(row.paragraphIndex) && row.revisionState?.status === 'finalized') {
          this.#repository.resetParagraphRevisionState(taskId, row.id);
        }
      }
      const nextReviewRound = task.status === 'needs_attention' ? 0 : chapter.reviewRound;
      this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound: nextReviewRound, reviewScore: null, status: 'translated' });
      this.#repository.updateRefinedTranslationTask(taskId, { stage: 'checking', status: 'running' });
      this.#checkpoint(taskId, 'checking', { event: 'agent_edit_requires_review', chapterId, paragraphIndices: appliedParagraphIndices, transitionCondition: '用户确认章节 Agent 修改，重新执行遗漏检查与审核' });
      this.#repository.appendRefinedTranslationTransition({ taskId, fromStage: task.stage, toStage: 'checking', condition: '用户确认章节 Agent 修改，重新执行遗漏检查与审核', chapterId, reviewRound: nextReviewRound });
      this.#touch(taskId, `章节 Agent 已修改 ${appliedParagraphIndices.length} 段，正在重新检查并审核。`);
      void this.#run(taskId);
    } else if (appliedParagraphIndices.length) {
      this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound: chapter.reviewRound, reviewScore: chapter.reviewScore, status: 'reviewed' });
      if (task.status === 'needs_attention') {
        const allReviewed = this.#repository.listRefinedTranslationChapters(taskId).every((item) => item.status === 'reviewed');
        this.#repository.updateRefinedTranslationTask(taskId, allReviewed ? { stage: 'completed', status: 'completed' } : { stage: 'translating', status: 'paused' });
      }
      this.#repository.appendRefinedTranslationTransition({ taskId, fromStage: task.stage, toStage: task.status === 'needs_attention' ? 'translating' : task.stage, condition: '用户确认章节 Agent 修改并跳过审核', chapterId, reviewRound: chapter.reviewRound });
      this.#touch(taskId, `章节 Agent 已直接应用 ${appliedParagraphIndices.length} 段修改（已跳过审核）。`);
    }
    return { appliedParagraphIndices };
  }
  listReviews(taskId: string, chapterId?: string) { return this.#repository.listRefinedTranslationReviews(taskId, chapterId); }
  readReviewIssues(taskId: string, chapterId?: string) { return this.listReviews(taskId, chapterId); }
  writeReview(taskId: string, input: Omit<StoredRefinedTranslationReviewRow, 'id' | 'taskId' | 'createdAt'>) { if (!this.#editable(taskId)) throw new Error('回收站任务仅可查看与导出。'); const review = this.#repository.createRefinedTranslationReview({ ...input, taskId }); this.#touch(taskId, `已写入第 ${input.reviewRound} 轮审核意见。`); this.#emit(taskId, { type: 'review_updated', taskId, chapterId: input.chapterId }); return review; }
  markSegmentIssue(taskId: string, input: Omit<StoredRefinedTranslationReviewRow, 'id' | 'taskId' | 'createdAt' | 'paragraphIndices'> & { paragraphIndex: number }) { return this.writeReview(taskId, { ...input, paragraphIndices: [input.paragraphIndex] }); }
  resolveReview(taskId: string, reviewId: string, resolution: RefinedTranslationReviewResolution, resolutionNote: string | null = null) {
    if (!this.#editable(taskId)) return false;
    if (this.#repository.getRefinedTranslationTask(taskId)?.executionMode === 'agent' && ['rejected', 'ignored', 'resolved'].includes(resolution) && !resolutionNote?.trim()) throw new Error('人工处理审核意见必须填写原因。');
    const ok = this.#repository.updateRefinedTranslationReview(taskId, reviewId, resolution, resolutionNote, this.#repository.getRefinedTranslationTask(taskId)?.executionMode === 'agent' && ['accepted', 'partially_accepted'].includes(resolution) ? false : resolution !== 'open');
    if (!ok) return false;
    this.#touch(taskId, resolution === 'rejected' || resolution === 'ignored' ? '已拒绝审核意见。' : resolution === 'accepted' || resolution === 'resolved' ? '已接受审核意见。' : resolution === 'partially_accepted' ? '已部分接受审核意见。' : '已重新打开审核意见。');
    return true;
  }

  retryFailedSegments(taskId: string, chapterId?: string, paragraphIndex?: number): StoredRefinedTranslationTaskRow | null {
    this.#requireWorkflow(taskId);
    if (!this.#editable(taskId)) return null;
    const taskBeforeRetry = this.#repository.getRefinedTranslationTask(taskId);
    const chapters = chapterId ? [this.#repository.getRefinedTranslationChapter(taskId, chapterId)].filter((item): item is NonNullable<typeof item> => item !== null) : this.#repository.listRefinedTranslationChapters(taskId);
    let firstRetriedChapterId: string | null = null;
    let firstReviewRevisionChapterId: string | null = null;
    let hasFailedSegments = false;
    for (const chapter of chapters) {
      let retried = false;
      const openReviews = this.#repository.listRefinedTranslationReviews(taskId, chapter.chapterId).filter((review) => !review.resolved);
      if (openReviews.length) firstReviewRevisionChapterId ??= chapter.chapterId;
      for (const segment of this.#repository.listRefinedTranslationSegments(taskId, chapter.chapterId)) {
        const explicitlyRequested = paragraphIndex === undefined || segment.paragraphIndex === paragraphIndex;
        if (!explicitlyRequested || segment.status !== 'failed') continue;
        this.#repository.updateRefinedTranslationSegment(taskId, chapter.chapterId, segment.paragraphIndex, segment.translatedText, 'pending');
        retried = true;
        hasFailedSegments = true;
      }
      if (retried || openReviews.length || chapter.status === 'needs_attention') {
        this.#repository.updateRefinedTranslationChapterReview(taskId, chapter.chapterId, { reviewRound: chapter.reviewRound, reviewScore: chapter.reviewScore, status: 'pending' });
        firstRetriedChapterId ??= chapter.chapterId;
      }
    }
    const stage: RefinedTranslationStage = firstReviewRevisionChapterId && !hasFailedSegments ? 'revising' : 'translating';
    const targetChapterId = stage === 'revising' ? firstReviewRevisionChapterId : firstRetriedChapterId;
    const updated = this.#repository.updateRefinedTranslationTask(taskId, { stage, status: 'running' });
    this.#checkpoint(taskId, stage, { event: 'retry_failed', chapterId: targetChapterId });
    this.#repository.appendRefinedTranslationTransition({ taskId, fromStage: taskBeforeRetry?.stage ?? null, toStage: stage, condition: stage === 'revising' ? '用户要求 Agent 按开放审核意见逐段修订' : '用户重试失败段落', chapterId: targetChapterId, reviewRound: targetChapterId ? this.#repository.getRefinedTranslationChapter(taskId, targetChapterId)?.reviewRound ?? null : null });
    this.#touch(taskId, targetChapterId ? stage === 'revising' ? '审核修订 Agent 已入队，将只处理审核意见关联段落。' : '失败段落已重新入队，将先补译后重新审核。' : '没有找到可重试的段落。'); void this.#run(taskId); return updated;
  }

  advance(taskId: string): StoredRefinedTranslationTaskRow | null {
    this.#requireWorkflow(taskId);
    const task = this.#repository.getRefinedTranslationTask(taskId); if (!task || task.deletedAt) return null;
    if (task.stage === 'glossary_translation') {
      const pendingTerms = this.listTerms(taskId).filter((term) => term.status === 'pending');
      if (pendingTerms.length) throw new Error(`请先确认或排除全部术语译法（仍有 ${pendingTerms.length} 条待确认）。`);
    }
    const next: Partial<Record<RefinedTranslationStage, RefinedTranslationStage>> = { glossary_setup: 'glossary_translation', glossary_translation: 'translating' };
    this.#validateStart(task);
    const stage = next[task.stage];
    if (!stage) return task;
    const updated = this.#repository.updateRefinedTranslationTask(taskId, { stage, status: 'running' });
    this.#checkpoint(taskId, task.stage, { event: 'advanced', stage });
    this.#repository.appendRefinedTranslationTransition({ taskId, fromStage: task.stage, toStage: stage, condition: '用户确认当前人工步骤', chapterId: null, reviewRound: null });
    this.#touch(taskId, `已进入${REFINED_TRANSLATION_STAGES.find((item) => item.id === stage)?.label ?? stage}。`);
    void this.#run(taskId);
    return updated;
  }

  pause(taskId: string) { this.#requireWorkflow(taskId); this.#abortControllers.get(taskId)?.abort(); const current = this.#repository.getRefinedTranslationTask(taskId); if (!current || current.deletedAt) return current; const task = this.#repository.updateRefinedTranslationTask(taskId, { status: 'paused' }); if (task) this.#touch(taskId, '任务已暂停。'); return task; }
  resume(taskId: string) { this.#requireWorkflow(taskId); const task = this.#repository.getRefinedTranslationTask(taskId); if (!task || task.deletedAt) return null; this.#validateStart(task); const updated = this.#repository.updateRefinedTranslationTask(taskId, { status: 'running' }); if (updated) { this.#touch(taskId, '任务已恢复。'); void this.#run(taskId); } return updated; }
  markDeleted(taskId: string) { if (this.agent.isActive(taskId)) throw new Error('请先暂停 Agent 并等待在途调用结束。'); this.#abortControllers.get(taskId)?.abort(); const task = this.#repository.markRefinedTranslationTaskDeleted(taskId); if (task) this.#emit(taskId, { type: 'task_updated', taskId }); return task; }
  restore(taskId: string) { const task = this.#repository.restoreRefinedTranslationTask(taskId); if (task) this.#emit(taskId, { type: 'task_updated', taskId }); return task; }
  getPurgeStatus(taskId: string) { return this.#repository.getRefinedTranslationPurgeStatus(taskId); }
  purge(taskId: string) { const status = this.getPurgeStatus(taskId); if (!status) return false; if (!status.canPurge) throw new Error(`任务仍在回收站保留期内，${status.remainingDays} 天后才能永久删除。`); return this.#repository.purgeRefinedTranslationTask(taskId); }

  async exportTask(taskId: string, format: LibraryExportFormat, mode: LibraryExportTranslationMode, includeIncomplete: boolean, chapterIds?: readonly string[]): Promise<GeneratedLibraryExport | null> {
    const task = this.#repository.getRefinedTranslationTask(taskId); if (!task) return null;
    const allChapters = this.#repository.listRefinedTranslationChapters(taskId).filter((chapter) => !chapterIds || chapterIds.includes(chapter.chapterId));
    const chapters = includeIncomplete ? allChapters : allChapters.filter((chapter) => chapter.status === 'reviewed' || chapter.status === 'translated');
    if (!chapters.length) throw new Error('没有可导出的已完成章节。');
    const records: StoredChapterRecord[] = chapters.map((chapter) => ({ id: chapter.chapterId, index: chapter.chapterIndex, title: chapter.title, ...(chapter.volumeTitle ? { volumeTitle: chapter.volumeTitle } : {}), url: `refined://${taskId}/${chapter.chapterId}`, content: chapter.sourceContent, status: 'downloaded', errorMessage: null, downloadedAt: task.createdAt, updatedAt: chapter.updatedAt }));
    const snapshot: StoredNovelSnapshot = { sourceId: `refined-${taskId}`, metadata: { novelId: taskId, title: task.sourceMetadata.title, author: task.sourceMetadata.author, description: task.sourceMetadata.description, tags: task.sourceMetadata.tags, chapterCount: records.length, infoPageUrl: task.sourceMetadata.infoPageUrl }, chapters: records, updatedAt: task.updatedAt };
    const translatedParagraphsByChapterId = new Map<string, TranslatedParagraph[]>();
    for (const chapter of chapters) {
      const segments = this.#repository.listRefinedTranslationSegments(taskId, chapter.chapterId).filter((item) => includeIncomplete || item.status === 'translated' || item.status === 'skipped');
      translatedParagraphsByChapterId.set(chapter.chapterId, segments.map((item) => ({ paragraphIndex: item.paragraphIndex, sourceText: item.sourceText, translatedText: item.translatedText, confidence: null })));
    }
    const descriptionSource = task.sourceMetadata.description;
    const translatedDescriptionParagraphs = task.translatedMetadata.description && descriptionSource ? [{ paragraphIndex: 0, sourceText: descriptionSource, translatedText: task.translatedMetadata.description, confidence: null }] : [];
    return this.#exportEngine.generate(snapshot, format, { mode, translatedParagraphsByChapterId, translatedNovelTitle: task.translatedMetadata.title, translatedAuthor: task.translatedMetadata.author, translatedTags: task.translatedMetadata.tags, translatedDescriptionParagraphs, translatedVolumeTitles: task.executionMode === 'external' ? this.#repository.externalVolumes(taskId) : new Map(Object.entries(this.#repository.getRefinedAgentState(taskId)?.volumes ?? {})), translatedChapterTitles: new Map(chapters.flatMap((chapter) => chapter.translatedTitle?.trim() ? [[chapter.chapterId, chapter.translatedTitle] as const] : [])) });
  }

  subscribe(taskId: string, listener: (event: RefinedTranslationStreamEvent) => void): () => void { const listeners = this.#listeners.get(taskId) ?? new Set(); listeners.add(listener); this.#listeners.set(taskId, listeners); return () => { listeners.delete(listener); if (!listeners.size) this.#listeners.delete(taskId); }; }

  async #run(taskId: string): Promise<void> {
    if (this.#repository.getRefinedTranslationTask(taskId)?.executionMode !== 'workflow') return;
    if (this.#abortControllers.has(taskId)) return;
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task || task.deletedAt || task.status !== 'running') return;
    try { this.#validateStart(task); } catch (error) { this.#repository.updateRefinedTranslationTask(taskId, { status: 'needs_attention' }); this.#log(taskId, 'error', toMessage(error)); return; }
    const controller = new AbortController(); this.#abortControllers.set(taskId, controller);
    try {
      const checkpoint = this.#repository.getRefinedTranslationCheckpoint(taskId, task.stage)?.state;
      const chapterId = typeof checkpoint?.chapterId === 'string' ? checkpoint.chapterId : this.#findNextChapter(taskId)?.chapterId ?? null;
      await this.#createWorkflow(controller.signal).invoke({ taskId, stage: task.stage, chapterId, decision: 'pause' });
    } catch (error) {
      if (controller.signal.aborted || !this.#automaticRunActive(taskId)) return;
      const message = error instanceof Error ? error.message : '精翻执行失败。';
      const checkpoint = this.#repository.getRefinedTranslationCheckpoint(taskId, task.stage)?.state;
      const chapterId = typeof checkpoint?.chapterId === 'string' ? checkpoint.chapterId : null;
      if (chapterId) {
        const chapter = this.#repository.getRefinedTranslationChapter(taskId, chapterId);
        if (chapter && chapter.status !== 'reviewed') this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound: chapter.reviewRound, reviewScore: chapter.reviewScore, status: 'needs_attention' });
      }
      this.#repository.updateRefinedTranslationTask(taskId, { status: 'needs_attention' });
      this.#log(taskId, 'error', message);
      this.#resumeRemainingAutomaticWork(taskId, '当前章节发生未捕获错误，已隔离并继续后续章节');
    } finally {
      this.#abortControllers.delete(taskId);
      const after = this.#repository.getRefinedTranslationTask(taskId);
      if (after && !after.deletedAt && after.status === 'running') void this.#run(taskId);
    }
  }

  #createWorkflow(signal: AbortSignal) {
    return new StateGraph(RefinedWorkflowState)
      .addNode('glossary_setup', async (state: RefinedWorkflowStateValue) => this.#runGlossarySetup(state, signal))
      .addNode('glossary_translation', async (state: RefinedWorkflowStateValue) => this.#runGlossaryTranslation(state, signal))
      .addNode('translating', async (state: RefinedWorkflowStateValue) => this.#runTranslating(state, signal))
      .addNode('checking', async (state: RefinedWorkflowStateValue) => this.#runChecking(state, signal))
      .addNode('reviewing', async (state: RefinedWorkflowStateValue) => this.#runReviewing(state, signal))
      .addNode('revising', async (state: RefinedWorkflowStateValue) => this.#runRevising(state, signal))
      .addNode('completed', async (state: RefinedWorkflowStateValue) => this.#runCompleted(state, signal))
      .addNode('needs_attention', async (state: RefinedWorkflowStateValue) => this.#runNeedsAttention(state, signal))
      .addConditionalEdges(START, (state: RefinedWorkflowStateValue) => state.stage, { glossary_setup: 'glossary_setup', glossary_translation: 'glossary_translation', translating: 'translating', checking: 'checking', reviewing: 'reviewing', revising: 'revising', completed: 'completed' })
      .addEdge('glossary_setup', END)
      .addConditionalEdges('glossary_translation', (state: RefinedWorkflowStateValue) => state.stage, { glossary_translation: END, translating: 'translating' })
      .addConditionalEdges('translating', (state: RefinedWorkflowStateValue) => state.decision, { pause: END, review: 'checking', reuse_review: 'reviewing', complete: 'completed', needs_attention: 'needs_attention' })
      .addConditionalEdges('checking', (state: RefinedWorkflowStateValue) => state.decision, { pause: END, retranslate: 'translating', review: 'reviewing', next_chapter: 'translating', complete: 'completed', needs_attention: 'needs_attention' })
      .addConditionalEdges('reviewing', (state: RefinedWorkflowStateValue) => state.decision, { pause: END, revise: 'revising', next_chapter: 'translating', complete: 'completed', needs_attention: 'needs_attention' })
      .addConditionalEdges('revising', (state: RefinedWorkflowStateValue) => state.decision, { pause: END, review: 'checking', needs_attention: 'needs_attention' })
      .addEdge('completed', END)
      .addEdge('needs_attention', END)
      .compile();
  }

  async #runGlossarySetup(state: RefinedWorkflowStateValue, signal: AbortSignal): Promise<Partial<RefinedWorkflowStateValue>> {
    if (this.#automaticRunActive(state.taskId, signal)) await this.#suggestGlossary(state.taskId, signal);
    return { stage: 'glossary_setup', decision: 'pause' };
  }
  async #runGlossaryTranslation(state: RefinedWorkflowStateValue, signal: AbortSignal): Promise<Partial<RefinedWorkflowStateValue>> {
    if (this.#automaticRunActive(state.taskId, signal)) await this.#translateGlossary(state.taskId, signal);
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'glossary_translation', decision: 'pause' };
    this.#repository.updateRefinedTranslationTask(state.taskId, { stage: 'glossary_translation', status: 'paused' });
    this.#checkpoint(state.taskId, 'glossary_translation', { output: 'initial translations generated', transitionCondition: '术语初译已生成，等待人工确认术语译法' });
    this.#touch(state.taskId, '术语初译已生成，请人工确认或排除全部术语；确认后将自动完成后续流程。');
    return { stage: 'glossary_translation', decision: 'pause' };
  }
  async #runTranslating(state: RefinedWorkflowStateValue, signal: AbortSignal): Promise<Partial<RefinedWorkflowStateValue>> {
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'translating', chapterId: state.chapterId, decision: 'pause' };
    // Metadata belongs to the normal glossary-confirmed flow. Recovery/retry jobs
    // that begin directly at translating should only repair their chapter work.
    if (this.#repository.getRefinedTranslationCheckpoint(state.taskId, 'glossary_translation')) await this.#translateMetadata(state.taskId, signal);
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'translating', chapterId: state.chapterId, decision: 'pause' };
    const chapter = state.chapterId ? this.#repository.getRefinedTranslationChapter(state.taskId, state.chapterId) : this.#findNextChapter(state.taskId);
    if (!chapter) return { stage: 'reviewing', chapterId: null, decision: this.#hasFailures(state.taskId) ? 'needs_attention' : 'complete' };
    const segments = this.#repository.listRefinedTranslationSegments(state.taskId, chapter.chapterId);
    if (this.#repository.hasRefinedTranslationReuse(state.taskId, chapter.chapterId) && segments.length && segments.every((segment) => segment.status === 'translated' && segment.translatedText?.trim())) {
      // Title translation is independent; no paragraph translation calls are made for imported text.
      await this.#translateChapter(state.taskId, chapter.chapterId, signal);
      if (!this.#automaticRunActive(state.taskId, signal)) return { decision: 'pause' };
      return { stage: 'reviewing', chapterId: chapter.chapterId, decision: 'reuse_review' };
    }
    if (!this.#setStage(state.taskId, 'translating', { chapterId: chapter.chapterId, chapterIndex: chapter.chapterIndex, transitionCondition: `调度第 ${chapter.chapterIndex} 章正文初翻（注入术语表与已译上下文）` })) return { stage: 'translating', chapterId: chapter.chapterId, decision: 'pause' };
    await this.#translateChapter(state.taskId, chapter.chapterId, signal);
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'translating', chapterId: chapter.chapterId, decision: 'pause' };
    return { stage: 'checking', chapterId: chapter.chapterId, decision: 'review' };
  }
  async #runChecking(state: RefinedWorkflowStateValue, signal: AbortSignal): Promise<Partial<RefinedWorkflowStateValue>> {
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'checking', chapterId: state.chapterId, decision: 'pause' };
    if (!state.chapterId) return { decision: this.#hasFailures(state.taskId) ? 'needs_attention' : 'complete' };
    if (!this.#setStage(state.taskId, 'checking', { chapterId: state.chapterId, transitionCondition: '正文初翻完成，检查段落对齐、空译文与未翻译内容' })) return { stage: 'checking', chapterId: state.chapterId, decision: 'pause' };
    const result = await this.#checkChapter(state.taskId, state.chapterId, signal);
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'checking', chapterId: state.chapterId, decision: 'pause' };
    if (result.retranslate) {
      const chapter = this.#repository.getRefinedTranslationChapter(state.taskId, state.chapterId);
      this.#repository.appendRefinedTranslationTransition({ taskId: state.taskId, fromStage: 'checking', toStage: 'translating', condition: '发现需补译段落，回到正文初翻补译', chapterId: state.chapterId, reviewRound: chapter?.reviewRound ?? null });
      return { stage: 'translating', chapterId: state.chapterId, decision: 'retranslate' };
    }
    if (result.failed) {
      const nextChapter = this.#findNextChapter(state.taskId);
      return nextChapter ? { stage: 'translating', chapterId: nextChapter.chapterId, decision: 'next_chapter' } : { stage: 'checking', chapterId: null, decision: 'needs_attention' };
    }
    return { stage: 'reviewing', chapterId: state.chapterId, decision: 'review' };
  }
  async #runReviewing(state: RefinedWorkflowStateValue, signal: AbortSignal): Promise<Partial<RefinedWorkflowStateValue>> {
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'reviewing', chapterId: state.chapterId, decision: 'pause' };
    if (!state.chapterId) return { decision: this.#hasFailures(state.taskId) ? 'needs_attention' : 'complete' };
    const existingChapter = this.#repository.getRefinedTranslationChapter(state.taskId, state.chapterId);
    const task = this.#repository.getRefinedTranslationTask(state.taskId);
    const pendingReviewRevision = this.#repository.listRefinedTranslationReviews(state.taskId, state.chapterId).some((review) => review.resolution === 'open');
    if (pendingReviewRevision) {
      this.#repository.appendRefinedTranslationTransition({ taskId: state.taskId, fromStage: 'reviewing', toStage: 'revising', condition: '检测到上一轮开放审核意见，先逐段修订后再复审', chapterId: state.chapterId, reviewRound: existingChapter?.reviewRound ?? null });
      return { stage: 'revising', chapterId: state.chapterId, decision: 'revise' };
    }
    if (existingChapter && task && existingChapter.reviewRound >= task.modelConfig.maxReviewRounds) {
      this.#repository.updateRefinedTranslationChapterReview(state.taskId, state.chapterId, { reviewRound: existingChapter.reviewRound, reviewScore: existingChapter.reviewScore, status: 'reviewed' });
      this.#repository.appendRefinedTranslationTransition({ taskId: state.taskId, fromStage: 'reviewing', toStage: 'translating', condition: `审核轮次已达上限 ${task.modelConfig.maxReviewRounds}；跳过重复审核并继续下一章`, chapterId: state.chapterId, reviewRound: existingChapter.reviewRound });
      this.#log(state.taskId, 'warn', `第 ${existingChapter.chapterIndex} 章已超过审核轮次上限，跳过重复审核并保留历史意见。`);
      const nextChapter = this.#findNextChapter(state.taskId);
      return nextChapter ? { stage: 'translating', chapterId: nextChapter.chapterId, decision: 'next_chapter' } : { stage: 'completed', chapterId: null, decision: 'complete' };
    }
    if (!this.#setStage(state.taskId, 'reviewing', { chapterId: state.chapterId, transitionCondition: '遗漏检查通过，按章节审核译文、术语与相邻章节一致性' })) return { stage: 'reviewing', chapterId: state.chapterId, decision: 'pause' };
    const result = await this.#reviewChapter(state.taskId, state.chapterId, signal);
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'reviewing', chapterId: state.chapterId, decision: 'pause' };
    if (result.needsRevision) {
      if (result.reviewRound >= result.maxReviewRounds) {
        const chapter = this.#repository.getRefinedTranslationChapter(state.taskId, state.chapterId);
        this.#repository.updateRefinedTranslationChapterReview(state.taskId, state.chapterId, { reviewRound: result.reviewRound, reviewScore: chapter?.reviewScore ?? null, status: 'reviewed' });
        this.#repository.appendRefinedTranslationTransition({ taskId: state.taskId, fromStage: 'reviewing', toStage: 'translating', condition: `已达到第 ${result.reviewRound} 轮审核上限；保留待处理意见供任务完成后人工复核，自动继续下一章`, chapterId: state.chapterId, reviewRound: result.reviewRound });
        this.#log(state.taskId, 'warn', `第 ${chapter?.chapterIndex ?? '?'} 章达到审核轮次上限，已保留审核意见并自动继续后续章节。`);
        const nextChapter = this.#findNextChapter(state.taskId);
        return nextChapter ? { stage: 'translating', chapterId: nextChapter.chapterId, decision: 'next_chapter' } : { stage: 'completed', chapterId: null, decision: 'complete' };
      }
      const score = this.#repository.getRefinedTranslationChapter(state.taskId, state.chapterId)?.reviewScore;
      this.#repository.appendRefinedTranslationTransition({ taskId: state.taskId, fromStage: 'reviewing', toStage: 'revising', condition: `第 ${result.reviewRound} 轮审核未通过（${score === null || score === undefined ? '模型未返回有效评分' : `评分 ${score}`}；存在强制修改项或评分低于 80），仅修订关联段落`, chapterId: state.chapterId, reviewRound: result.reviewRound });
      return { stage: 'revising', chapterId: state.chapterId, decision: 'revise' };
    }
    const nextChapter = this.#findNextChapter(state.taskId);
    return nextChapter ? { stage: 'translating', chapterId: nextChapter.chapterId, decision: 'next_chapter' } : { stage: 'completed', chapterId: null, decision: this.#hasFailures(state.taskId) ? 'needs_attention' : 'complete' };
  }
  async #runRevising(state: RefinedWorkflowStateValue, signal: AbortSignal): Promise<Partial<RefinedWorkflowStateValue>> {
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'revising', chapterId: state.chapterId, decision: 'pause' };
    if (!state.chapterId) return { stage: 'checking', chapterId: null, decision: this.#hasFailures(state.taskId) ? 'needs_attention' : 'complete' };
    const chapter = this.#repository.getRefinedTranslationChapter(state.taskId, state.chapterId);
    const openReviews = this.#repository.listRefinedTranslationReviews(state.taskId, state.chapterId).filter((review) => review.resolution === 'open');
    if (!this.#setStage(state.taskId, 'revising', {
      chapterId: state.chapterId,
      reviewRound: chapter?.reviewRound ?? null,
      transitionCondition: `第 ${chapter?.chapterIndex ?? '?'} 章审核未通过；仅按 ${openReviews.length} 条关联意见修订，不重翻全章`,
    })) return { stage: 'revising', chapterId: state.chapterId, decision: 'pause' };
    const result = await this.#reviseChapter(state.taskId, state.chapterId, signal);
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: 'revising', chapterId: state.chapterId, decision: 'pause' };
    this.#checkpoint(state.taskId, 'revising', {
      chapterId: state.chapterId,
      reviewRound: chapter?.reviewRound ?? null,
      output: result,
      transitionCondition: `审核修订完成：处理 ${result.processed} 条意见，未处理 ${result.unresolved} 条`,
    });
    if (result.unresolved) {
      this.#repository.updateRefinedTranslationChapterReview(state.taskId, state.chapterId, { reviewRound: chapter?.reviewRound ?? 0, reviewScore: chapter?.reviewScore ?? null, status: 'needs_attention' });
      this.#log(state.taskId, 'warn', `第 ${chapter?.chapterIndex ?? '?'} 章有 ${result.unresolved} 条审核意见无法自动修订，保留至最终人工复核。`);
      return { stage: 'revising', chapterId: state.chapterId, decision: 'needs_attention' };
    }
    return { stage: 'checking', chapterId: state.chapterId, decision: 'review' };
  }
  async #runCompleted(state: RefinedWorkflowStateValue, signal: AbortSignal): Promise<Partial<RefinedWorkflowStateValue>> { if (!this.#automaticRunActive(state.taskId, signal)) return { stage: state.stage, decision: 'pause' }; const before = this.#repository.getRefinedTranslationTask(state.taskId); const openReviews = this.#repository.listRefinedTranslationReviews(state.taskId).filter((review) => review.resolution === 'open').length; this.#repository.updateRefinedTranslationTask(state.taskId, { stage: 'completed', status: 'completed' }); this.#repository.appendRefinedTranslationTransition({ taskId: state.taskId, fromStage: before?.stage ?? null, toStage: 'completed', condition: openReviews ? `自动流程已完成，保留 ${openReviews} 条意见供最终人工复核` : '所有章节达到审核通过条件', chapterId: state.chapterId, reviewRound: null }); this.#checkpoint(state.taskId, 'completed', { output: openReviews ? 'automatic processing completed with final review items' : 'all eligible chapters passed review', openReviews }); this.#touch(state.taskId, openReviews ? `精翻自动流程已完成，保留 ${openReviews} 条意见供最终复核。` : '精翻任务已完成。'); return { stage: 'completed', decision: 'complete' }; }
  async #runNeedsAttention(state: RefinedWorkflowStateValue, signal: AbortSignal): Promise<Partial<RefinedWorkflowStateValue>> {
    if (!this.#automaticRunActive(state.taskId, signal)) return { stage: state.stage, chapterId: state.chapterId, decision: 'pause' };
    const before = this.#repository.getRefinedTranslationTask(state.taskId);
    const nextChapter = this.#findNextChapter(state.taskId);
    if (nextChapter) {
      this.#repository.updateRefinedTranslationTask(state.taskId, { stage: 'translating', status: 'running' });
      this.#repository.appendRefinedTranslationTransition({ taskId: state.taskId, fromStage: before?.stage ?? null, toStage: 'translating', condition: '当前章节存在不可自动恢复项，保留至最终复核并自动继续下一章', chapterId: nextChapter.chapterId, reviewRound: null });
      this.#checkpoint(state.taskId, 'translating', { event: 'defer_manual_review', chapterId: nextChapter.chapterId, transitionCondition: '当前章节保留至最终复核，自动继续下一章' });
      this.#touch(state.taskId, `当前章节已保留至最终复核，自动继续第 ${nextChapter.chapterIndex} 章。`);
      return { stage: 'translating', chapterId: nextChapter.chapterId, decision: 'next_chapter' };
    }
    this.#repository.updateRefinedTranslationTask(state.taskId, { status: 'needs_attention' });
    this.#repository.appendRefinedTranslationTransition({ taskId: state.taskId, fromStage: before?.stage ?? null, toStage: 'reviewing', condition: '所有章节已处理；存在不可自动恢复项，等待最终人工复核', chapterId: state.chapterId, reviewRound: state.chapterId ? this.#repository.getRefinedTranslationChapter(state.taskId, state.chapterId)?.reviewRound ?? null : null });
    this.#checkpoint(state.taskId, 'reviewing', { chapterId: state.chapterId, output: 'final manual review required' });
    this.#touch(state.taskId, '自动流程已处理全部章节，存在失败段落或未收敛审核意见，等待最终复核。');
    return { decision: 'needs_attention' };
  }

  async #tryRunToolAgent(taskId: string, route: { providerId: string; modelId: string }, system: string, prompt: string, tools: import('ai').ToolSet, firstToolName?: string, signal?: AbortSignal): Promise<{ text: string; toolCallCount: number; toolCalls: Array<{ toolName: string; input: unknown }> } | null> {
    if (!this.#runToolAgent || refinedModelFormat(this.#preferences, route) !== 'general') return null;
    try {
      return await this.#runToolAgent(this.#preferences, route, system, prompt, tools, firstToolName, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      this.#log(taskId, 'warn', `模型未完成工具调用，已回退到确定性工作流：${toMessage(error)}`);
      return null;
    }
  }
  #chatRoute(configured: import('./novel-repository').RefinedModelRoute | null) {
    const route = resolveRefinedChatRoute(this.#preferences, configured);
    if (!route) throw new Error('精翻需要可用的普通对话模型用于术语、检查、审核与聊天；请配置后继续。');
    return route;
  }
  #validateStart(task: StoredRefinedTranslationTaskRow) {
    this.#chatRoute(task.modelConfig.reviewModel);
    const warning = revisionLimitsError(paragraphRevisionLimit(task.modelConfig.maxParagraphRevisions, task.modelConfig.maxReviewRounds), task.modelConfig.maxReviewRounds);
    if (warning) this.#log(task.id, 'warn', `存量任务配置：${warning}`);
    for (const route of task.modelConfig.translationModels) {
      const provider = this.#preferences.getLlmState().providers.find((item) => item.id === route.providerId && item.enabled);
      if (!provider?.models.some((model) => model.enabled && model.isConfigured && (model.id === route.modelId || model.modelId === route.modelId))) throw new Error('正文初翻模型配置已失效，请重新选择可用模型。');
    }
  }
  #resolveRoute(task: StoredRefinedTranslationTaskRow, kind: 'translationModels' | 'omissionModel' | 'reviewModel') {
    return kind === 'translationModels' ? task.modelConfig.translationModels[0] ?? resolveTranslationModel(this.#preferences) : this.#chatRoute(task.modelConfig[kind]);
  }
  /** Split plain translation losslessly; only relevant glossary entries and fitting recent context travel with each part. */
  async #translateText(route: { providerId: string; modelId: string }, instruction: string, source: string, glossary: string, context = '', signal?: AbortSignal, languages?: { sourceLang: string; targetLang: string }): Promise<string> {
    if (refinedModelFormat(this.#preferences, route) !== 'general') return this.#translateIndex(route, source, glossary, context, languages ?? { sourceLang: 'auto', targetLang: 'zh-CN' }, signal);
    const limit = modelContextLimit(this.#preferences, route);
    const history = context.split('\n\n').filter(Boolean);
    const systemFor = (text: string) => `${instruction}\n术语表：\n${(limit > 0 ? relevantGlossary(glossary, text) : glossary) || '（无）'}\n前文上下文：\n${history.join('\n\n') || '（无）'}`;
    const fits = (text: string) => textRequestFits(limit, systemFor(text), text)
      && (!limit || text.length * 3 <= contextOutputReserve(limit));
    while (history.length && !fits(source)) history.shift();
    const parts = splitTextForContext(source, fits);
    if (parts.length > 1 && /^\s*\|.*\|\s*$/m.test(source)) throw new Error('表格超过模型上下文预算，无法安全拆分；请增大模型上下文上限。');
    const translations: string[] = [];
    for (const part of parts) {
      signal?.throwIfAborted();
      translations.push(await this.#generateText(this.#preferences, route, systemFor(part), part, signal));
    }
    return translations.join('\n');
  }
  /** Index 只接收程序构造的翻译材料，预算包含实际消息，重试不会切回对话格式。 */
  async #translateIndex(route: { providerId: string; modelId: string }, source: string, glossary: string, context: string, languages: { sourceLang: string; targetLang: string }, signal?: AbortSignal): Promise<string> {
    const terms = glossary.split('\n').flatMap((line, index) => { const split = line.indexOf(' = '); return split < 0 ? [] : [{ id: String(index), sourceTerm: line.slice(0, split), targetTerm: line.slice(split + 3), entityType: null, priority: 0 }]; });
    const previous = context.split('\n\n').filter(Boolean).slice(-2).map((sourceText) => ({ sourceText }));
    const limit = modelContextLimit(this.#preferences, route);
    const hyMt2 = refinedModelFormat(this.#preferences, route) === 'hy-mt2';
    const promptFor = (sourceText: string) => hyMt2 ? buildHyMt2Prompt([{ sourceText }], languages.targetLang, terms, previous) : buildIndexTranslatePrompt([{ sourceText }], { ...languages, glossary: terms, previousParagraphs: previous });
    const fits = (text: string) => textRequestFits(limit, '', promptFor(text)) && (!limit || text.length * 3 <= contextOutputReserve(limit));
    while (previous.length && !fits(source)) previous.shift();
    const parts = splitTextForContext(source, fits);
    if (parts.length > 1 && /^\s*\|.*\|\s*$/m.test(source)) throw new Error('表格超过模型上下文预算，无法安全拆分。');
    const results: string[] = [];
    for (const part of parts) {
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        signal?.throwIfAborted();
        try {
          const raw = (await this.#generateText(this.#preferences, { ...route, thinkingEnabled: false }, '', promptFor(part), signal)).trim();
          const output = hyMt2 ? normalizeHyMt2Response(raw, part) : raw;
          signal?.throwIfAborted();
          if (!output) throw new Error('模型返回空文本。');
          if (Object.values((hyMt2 ? detectHyMt2PromptEcho : detectIndexTranslatePromptEcho)(output, part)).some(Boolean) || hasTranslationGlossaryEcho(output, part, terms) || hasTranslationBackgroundEcho(output, [{ sourceText: part }], previous)) throw new Error('模型回显提示材料，未保存译文。');
          results.push(output); lastError = null; break;
        } catch (error) { lastError = error; if (signal?.aborted) throw error; }
      }
      if (lastError) throw lastError;
    }
    return results.join('\n');
  }
  /** A long unchanged paragraph is skippable only if every budgeted piece is skippable. */
  async #canKeepOriginal(route: { providerId: string; modelId: string }, source: string, signal: AbortSignal): Promise<boolean> {
    const system = '判断原文是否可不翻译并原样保留。只能回答 YES 或 NO。';
    const limit = modelContextLimit(this.#preferences, route);
    for (const part of splitTextForContext(source, (text) => textRequestFits(limit, system, text))) {
      signal.throwIfAborted();
      const answer = await this.#generateText(this.#preferences, route, system, part, signal);
      if (!/^yes\b/i.test(answer)) return false;
    }
    return true;
  }
  #resolveSegmentRoute(task: StoredRefinedTranslationTaskRow, paragraphIndex: number) { const routes = task.modelConfig.translationModels; return routes.length ? routes[paragraphIndex % routes.length] ?? null : resolveTranslationModel(this.#preferences) ?? null; }
  #findNextChapter(taskId: string) { return this.#repository.listRefinedTranslationChapters(taskId).find((chapter) => chapter.status !== 'reviewed' && chapter.status !== 'failed' && chapter.status !== 'needs_attention') ?? null; }
  #resumeRemainingAutomaticWork(taskId: string, reason: string): boolean {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task || task.executionMode !== 'workflow' || task.deletedAt || task.status !== 'needs_attention' || task.stage === 'completed') return false;
    const nextChapter = this.#findNextChapter(taskId);
    if (!nextChapter) return false;
    this.#repository.updateRefinedTranslationTask(taskId, { stage: 'translating', status: 'running' });
    this.#repository.appendRefinedTranslationTransition({ taskId, fromStage: task.stage, toStage: 'translating', condition: `${reason}；自动恢复第 ${nextChapter.chapterIndex} 章`, chapterId: nextChapter.chapterId, reviewRound: null });
    this.#checkpoint(taskId, 'translating', { event: 'recover_stale_needs_attention', chapterId: nextChapter.chapterId, transitionCondition: reason });
    this.#log(taskId, 'warn', `${reason}，自动恢复第 ${nextChapter.chapterIndex} 章处理。`);
    void this.#run(taskId);
    return true;
  }
  #hasFailures(taskId: string) { return this.#repository.listRefinedTranslationChapters(taskId).some((chapter) => chapter.status === 'failed' || chapter.status === 'needs_attention'); }
  async #suggestGlossary(taskId: string, signal: AbortSignal): Promise<void> {
    const task = this.#repository.getRefinedTranslationTask(taskId); if (!task) return;
    const route = this.#chatRoute(task.modelConfig.termExtractionModel);
    if (!route) { this.#repository.updateRefinedTranslationTask(taskId, { status: 'paused' }); this.#touch(taskId, '未配置术语提取模型，请人工确认术语候选。'); return; }
    if (!this.listTerms(taskId).length && !signal.aborted) {
      this.#touch(taskId, '现有术语候选为空，术语 AI 正在从任务原文提取候选。');
      try { await this.extractGlossaryCandidates(taskId, signal); } catch (error) { if (signal.aborted) return; this.#log(taskId, 'warn', `术语 AI 提取失败：${toMessage(error)}`); }
    }
    // The extraction response already carries a contextual suggestion per candidate. Do not
    // immediately re-read the full glossary once per term: it produces no new candidates and
    // was the source of the long tail seen on medium-sized novels.
    this.#repository.updateRefinedTranslationTask(taskId, { status: 'paused', stage: 'glossary_setup' }); this.#checkpoint(taskId, 'glossary_setup', { output: 'suggestions generated' }); this.#touch(taskId, '术语筛选建议已生成，请确认后进入术语翻译。');
  }
  async #translateGlossary(taskId: string, signal: AbortSignal): Promise<void> {
    const task = this.#repository.getRefinedTranslationTask(taskId); if (!task) return;
    const route = this.#chatRoute(task.modelConfig.termTranslationModel);
    if (!route) { this.#log(taskId, 'warn', '未配置术语翻译模型，将保留空术语译文并自动继续正文初翻。'); return; }
    for (const term of this.listTerms(taskId)) {
      if (signal.aborted) return;
      if (term.status === 'excluded' || term.targetTerm) continue;
      try {
        // A tool agent can stop after read_glossary and answer with prose such as
        // “术语 X 的译法已更新…”. For this scalar field, use the deterministic one-shot
        // generator so only the actual target-language term can reach targetTerm.
        const translated = await this.#generateText(this.#preferences, route, `将术语从${task.sourceLang}翻译成${task.targetLang}。仅输出术语译文，不加解释。实体类型：${term.entityType ?? '未知'}。`, term.sourceTerm, signal);
        if (!signal.aborted) this.updateTerm(taskId, term.id, { targetTerm: translated, status: 'pending' });
      } catch (error) { if (signal.aborted) return; this.#log(taskId, 'warn', `术语“${term.sourceTerm}”翻译失败：${toMessage(error)}`); }
    }
    this.#checkpoint(taskId, 'glossary_translation', { output: 'initial translations generated' }); this.#touch(taskId, '术语初译已生成，等待人工确认术语译法。');
  }
  async #translateMetadata(taskId: string, signal: AbortSignal): Promise<void> {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task) return;
    const route = this.#resolveRoute(task, 'translationModels');
    if (!route) return;
    const source = task.sourceMetadata;
    const translated = task.translatedMetadata;
    const glossary = this.listTerms(taskId).filter((term) => term.status === 'confirmed' && term.targetTerm).map((term) => `${term.sourceTerm} = ${term.targetTerm}`).join('\n');
    const translate = async (kind: string, text: string) => this.#translateText(route, `将小说${kind}从${task.sourceLang}翻译为${task.targetLang}。只输出译文，不添加说明。专有名词必须遵循术语表。`, text, glossary, '', signal, task);
    try {
      const update: Partial<typeof translated> = {};
      if (!translated.title && source.title.trim()) update.title = await translate('标题', source.title);
      if (!signal.aborted && !translated.author && source.author.trim()) update.author = await translate('作者/笔名', source.author);
      if (!signal.aborted && !translated.description && source.description.trim()) update.description = await translate('简介', source.description);
      if (!signal.aborted && !translated.tags.length && source.tags.length) update.tags = await Promise.all(source.tags.map((tag) => translate('标签', tag)));
      if (!signal.aborted && Object.keys(update).length) {
        this.#repository.updateRefinedTranslationMetadata(taskId, update);
        this.#touch(taskId, '作品元数据（标题、作者、简介与标签）已纳入翻译。');
      }
    } catch (error) { if (signal.aborted) return; this.#log(taskId, 'warn', `作品元数据翻译失败，正文将继续：${toMessage(error)}`); }
  }
  async #translateChapter(taskId: string, chapterId: string, signal: AbortSignal): Promise<void> {
    const task = this.#repository.getRefinedTranslationTask(taskId); const chapter = this.#repository.getRefinedTranslationChapter(taskId, chapterId); if (!task || !chapter) return;
    const glossary = this.listTerms(taskId).filter((term) => term.status === 'confirmed' && term.targetTerm).map((term) => `${term.sourceTerm} = ${term.targetTerm}`).join('\n');
    if (!chapter.translatedTitle?.trim() && chapter.title.trim() && !signal.aborted) {
      try {
        const route = this.#resolveSegmentRoute(task, 0);
        if (route) { const translatedTitle = await this.#translateText(route, `将章节标题翻译为${task.targetLang}，只输出标题译文。`, chapter.title, glossary, '', signal, task); if (!signal.aborted) this.#repository.updateRefinedTranslationChapterTitle(taskId, chapterId, translatedTitle); }
      } catch (error) { if (signal.aborted) return; this.#log(taskId, 'warn', `第 ${chapter.chapterIndex} 章标题翻译失败，正文将继续：${toMessage(error)}`); }
    }
    const pending = this.#repository.listRefinedTranslationSegments(taskId, chapterId).filter((segment) => segment.status !== 'translated' && segment.status !== 'skipped');
    let nextIndex = 0;
    const translateNext = async (): Promise<void> => {
      while (!signal.aborted) {
        const segment = pending[nextIndex++];
        if (!segment) return;
      const route = this.#resolveSegmentRoute(task, segment.paragraphIndex);
      if (!route) { this.writeSegment(taskId, chapterId, segment.paragraphIndex, { translatedText: null, status: 'failed' }); this.#log(taskId, 'warn', `第 ${chapter.chapterIndex} 章缺少正文初翻模型。`); continue; }
      try {
        const context = this.#translationContext(taskId, chapterId, segment.paragraphIndex);
        const toolResult = await this.#tryRunToolAgent(taskId, route,
          `你是专业文学译者。必须先调用 read_original_chapter、read_current_translation 和 read_glossary，确认 task_id=${taskId}、chapter_id=${chapterId}、paragraphIndex=${segment.paragraphIndex} 的快照与术语。然后只输出该段从${task.sourceLang}到${task.targetLang}的译文，不得输出解释或调用写入工具。`,
          `翻译任务定位：chapter_id=${chapterId}，paragraphIndex=${segment.paragraphIndex}。`,
          createRefinedTranslationTools(this, { taskId, chapterIds: [chapterId], writable: false, abortSignal: signal }),
          undefined,
          signal,
        );
        if (signal.aborted) return;
        const text = toolResult?.text || await this.#translateText(route, `你是专业文学译者。将${task.sourceLang}翻译成${task.targetLang}。保持段落格式，只输出译文。`, segment.sourceText, glossary, context, signal, task);
        if (!signal.aborted) this.writeSegment(taskId, chapterId, segment.paragraphIndex, { translatedText: text || null, status: text ? 'translated' : 'pending' });
      } catch (error) { if (!signal.aborted) { this.writeSegment(taskId, chapterId, segment.paragraphIndex, { translatedText: segment.translatedText, status: 'failed' }); this.#log(taskId, 'warn', `第 ${chapter.chapterIndex} 章第 ${segment.paragraphIndex + 1} 段失败：${toMessage(error)}`); } }
    }
    };
    const concurrency = Math.max(1, Math.min(Math.floor(task.modelConfig.concurrency || 1), pending.length));
    await Promise.all(Array.from({ length: concurrency }, () => translateNext()));
    const translatedSegments = this.#repository.listRefinedTranslationSegments(taskId, chapterId);
    if (translatedSegments.length > 0 && translatedSegments.every((segment) => segment.status === 'translated' || segment.status === 'skipped')) {
      this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound: chapter.reviewRound, reviewScore: null, status: 'translated' });
    }
  }
  /**
   * 审核修订是一个独立的深模块：它只暴露“处理当前章开放意见”的输入，
   * 不会进入章节标题或全文初翻路径，因此不会重置未经意见关联的段落。
   */
  async #reviseChapter(taskId: string, chapterId: string, signal: AbortSignal): Promise<{ processed: number; unresolved: number }> {
    const task = this.#repository.getRefinedTranslationTask(taskId);
    if (!task) return { processed: 0, unresolved: 0 };
    const result = await reviseRefinedChapter({ repository: this.#repository, preferences: this.#preferences, task, chapterId, signal, generate: this.#generateText, segmentRoute: (index) => this.#resolveSegmentRoute(task, index) });
    this.#emit(taskId, { type: 'review_updated', taskId, chapterId });
    return result;
  }

  #translationContext(taskId: string, chapterId: string, paragraphIndex: number) { return this.#repository.listRefinedTranslationSegments(taskId, chapterId).filter((segment) => segment.paragraphIndex < paragraphIndex && segment.translatedText?.trim()).slice(-TRANSLATION_CONTEXT_SEGMENTS).map((segment) => `原文：${segment.sourceText}\n译文：${segment.translatedText}`).join('\n\n'); }
  async #checkChapter(taskId: string, chapterId: string, signal: AbortSignal): Promise<{ retranslate: boolean; failed: boolean }> {
    const task = this.#repository.getRefinedTranslationTask(taskId); const chapter = this.#repository.getRefinedTranslationChapter(taskId, chapterId); if (!task || !chapter) return { retranslate: false, failed: true };
    const segments = this.#repository.listRefinedTranslationSegments(taskId, chapterId);
    const expectedParagraphCount = splitChapterParagraphs(chapter.sourceContent).length;
    if (segments.length !== expectedParagraphCount) {
      this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound: chapter.reviewRound, reviewScore: null, status: 'needs_attention' });
      this.#log(taskId, 'error', `第 ${chapter.chapterIndex} 章段落快照不完整：应有 ${expectedParagraphCount} 段，实际为 ${segments.length} 段。`);
      this.#checkpoint(taskId, 'checking', { chapterId, output: { expectedParagraphCount, actualParagraphCount: segments.length, failed: true } });
      return { retranslate: false, failed: true };
    }
    const route = this.#resolveRoute(task, 'omissionModel'); let retranslate = false;
    for (const segment of segments) {
      if (signal.aborted) return { retranslate: false, failed: false };
      if (segment.status === 'translated' && !segment.translatedText?.trim()) this.writeSegment(taskId, chapterId, segment.paragraphIndex, { translatedText: null, status: 'pending' });
      if (segment.status !== 'pending') continue;
      const safeToCopy = /^\s*(?:https?:\/\/\S+|[\d０-９.,%\-+ ]+)\s*$/.test(segment.sourceText);
      if (safeToCopy) { this.writeSegment(taskId, chapterId, segment.paragraphIndex, { translatedText: segment.sourceText, status: 'skipped' }); continue; }
      if (route) {
        try { const keepOriginal = await this.#canKeepOriginal(route, segment.sourceText, signal); if (signal.aborted) return { retranslate: false, failed: false }; if (keepOriginal) { this.writeSegment(taskId, chapterId, segment.paragraphIndex, { translatedText: segment.sourceText, status: 'skipped' }); continue; } } catch (error) { if (signal.aborted) return { retranslate: false, failed: false }; this.#log(taskId, 'warn', `第 ${chapter.chapterIndex} 章第 ${segment.paragraphIndex + 1} 段遗漏判定失败，将回到初翻：${toMessage(error)}`); }
      }
      retranslate = true;
    }
    const failed = this.#repository.listRefinedTranslationSegments(taskId, chapterId).some((segment) => segment.status === 'failed');
    if (failed) this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound: chapter.reviewRound, reviewScore: null, status: 'failed' });
    this.#checkpoint(taskId, 'checking', { chapterId, output: { retranslate, failed } });
    return { retranslate, failed };
  }
  async #reviewChapter(taskId: string, chapterId: string, signal: AbortSignal): Promise<{ needsRevision: boolean; reviewRound: number; maxReviewRounds: number }> {
    const task = this.#repository.getRefinedTranslationTask(taskId); const chapter = this.#repository.getRefinedTranslationChapter(taskId, chapterId); if (!task || !chapter) return { needsRevision: true, reviewRound: 1, maxReviewRounds: 1 };
    const reviewRound = chapter.reviewRound + 1; const route = this.#resolveRoute(task, 'reviewModel');
    if (!route) { this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound, reviewScore: null, status: 'needs_attention' }); this.#log(taskId, 'warn', `第 ${chapter.chapterIndex} 章未配置审核模型。`); return { needsRevision: true, reviewRound, maxReviewRounds: reviewRound }; }
    const rows = this.#repository.listRefinedTranslationSegments(taskId, chapterId).filter((row) => row.revisionState?.status !== 'finalized');
    if (!rows.length) {
      this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound: chapter.reviewRound, reviewScore: chapter.reviewScore, status: 'reviewed' });
      return { needsRevision: false, reviewRound: chapter.reviewRound, maxReviewRounds: task.modelConfig.maxReviewRounds };
    }
    const content = rows.map((row) => `【${row.paragraphIndex + 1}】原文：${row.sourceText}\n译文：${row.translatedText ?? '（缺失）'}`).join('\n');
    const glossary = this.listTerms(taskId).filter((term) => term.status === 'confirmed' && term.targetTerm).map((term) => `${term.sourceTerm} = ${term.targetTerm}`).join('\n');
    const adjacent = this.readContextChapters(taskId, chapterId).map((item) => `${item.chapter.title}\n${item.segments.map((segment) => segment.translatedText ?? segment.sourceText).join('\n')}`).join('\n\n');
    const rejectedDirections = this.#repository.listRefinedTranslationReviews(taskId, chapterId).filter((review) => review.resolution === 'rejected' || review.resolution === 'ignored').map((review) => `段落 #${review.paragraphIndices.map((index) => index + 1).join('、')}：${review.suggestion}${review.resolutionNote ? `（理由：${review.resolutionNote}）` : ''}`).join('\n');
    try {
      const toolResult = await this.#tryRunToolAgent(taskId, route,
        `你是文学翻译审核 Agent。必须先调用 read_chapter_translation、read_context_chapters、read_glossary 和 read_review_issues，审核 chapter_id=${chapterId}。用户已拒绝的修改方向（除非出现新的严重错误，不要再次提出相同方向）：\n${rejectedDirections || '（无）'}\n随后只返回 JSON：{"score":0-100,"severity":"low|medium|high","issues":[{"paragraphIndex":0,"sourceExcerpt":"该段原文的连续短句","translationExcerpt":"该段当前译文的连续短句","suggestion":"简明说明问题与修改理由","replacementText":"可直接替换的完整目标译文；无法安全给出则为 null","forceChange":false}],"scores":{"fluency":0,"consistency":0,"termAccuracy":0,"format":0}}。paragraphIndex 只是提示；服务端只会以 sourceExcerpt 与 translationExcerpt 的唯一双锚点定位。每条意见必须给出这两个连续短句；无法可靠定位则不要输出该意见。`,
        `审核任务定位：task_id=${taskId}，chapter_id=${chapterId}，第 ${chapter.chapterIndex} 章。`,
        createRefinedTranslationTools(this, { taskId, chapterIds: [chapterId], writable: false, abortSignal: signal }),
        undefined,
        signal,
      );
      if (signal.aborted) return { needsRevision: false, reviewRound, maxReviewRounds: task.modelConfig.maxReviewRounds };
      const limit = modelContextLimit(this.#preferences, route);
      const references = adjacent.split('\n\n').filter(Boolean);
      const systemFor = (material: string) => `审核文学翻译。术语表：\n${relevantGlossary(glossary, material) || '（无）'}\n相邻章节译文（仅作一致性参考）：\n${references.join('\n\n') || '（无）'}\n用户已拒绝的修改方向（除非出现新的严重错误，不要再次提出相同方向）：\n${rejectedDirections || '（无）'}\n仅返回 JSON：{"score":0-100,"severity":"low|medium|high","issues":[{"paragraphIndex":0,"sourceExcerpt":"该段原文的连续短句","translationExcerpt":"该段当前译文的连续短句","suggestion":"简明说明问题与修改理由","replacementText":"可直接替换的完整目标译文；无法安全给出则为 null","forceChange":false}],"scores":{"fluency":0,"consistency":0,"termAccuracy":0,"format":0}}。paragraphIndex 只是提示；服务端只会以 sourceExcerpt 与 translationExcerpt 的唯一双锚点定位。每条意见必须给出这两个连续短句；无法可靠定位则不要输出该意见。`;
      const renderRows = (batch: typeof rows) => batch.map((row) => `【${row.paragraphIndex + 1}】原文：${row.sourceText}\n译文：${row.translatedText ?? '（缺失）'}`).join('\n');
      while (references.length && !textRequestFits(limit, systemFor(content), content)) references.shift();
      const reviews: ReturnType<typeof parseReviewJson>[] = [];
      if (toolResult?.text) reviews.push(parseReviewJson(toolResult.text));
      else {
        const batches = batchForContext(rows, (batch) => {
          const material = renderRows(batch);
          return textRequestFits(limit, systemFor(material), material);
        });
        for (const batch of batches) {
          signal.throwIfAborted();
          const material = renderRows(batch);
          reviews.push(parseReviewJson(await this.#generateText(this.#preferences, route, systemFor(material), material, signal)));
        }
      }
      const parsed = (reviews.length ? reviews : [parseReviewJson('{}')]).reduce((combined, review) => ({
        ...combined, score: Math.min(combined.score, review.score),
        severity: combined.severity === 'high' || review.severity === 'high' ? 'high' : combined.severity === 'medium' || review.severity === 'medium' ? 'medium' : 'low',
        issues: [...combined.issues, ...review.issues],
        scores: { fluency: Math.min(combined.scores.fluency ?? combined.score, review.scores.fluency ?? review.score), consistency: Math.min(combined.scores.consistency ?? combined.score, review.scores.consistency ?? review.score), termAccuracy: Math.min(combined.scores.termAccuracy ?? combined.score, review.scores.termAccuracy ?? review.score), format: Math.min(combined.scores.format ?? combined.score, review.scores.format ?? review.score) },
      }));
      if (signal.aborted) return { needsRevision: false, reviewRound, maxReviewRounds: task.modelConfig.maxReviewRounds };
      const needsRevision = parsed.score < 80 || parsed.issues.some((issue) => issue.forceChange);
      const superseded = this.#repository.supersedeOpenRefinedTranslationReviews(taskId, chapterId);
      if (superseded) this.#log(taskId, 'info', `第 ${chapter.chapterIndex} 章上一轮 ${superseded} 条未处理审核意见已由本轮复审归档替代。`);
      const issues = parsed.issues.length || !needsRevision ? parsed.issues : [{ paragraphIndex: 0, sourceExcerpt: rows[0]?.sourceText ?? '', translationExcerpt: rows[0]?.translatedText ?? '', suggestion: '审核评分未达标，请重新润色本章译文。', replacementText: null, forceChange: true }];
      for (const issue of issues) {
        const paragraphIndex = resolveReviewIssueParagraphIndex(issue, rows);
        if (paragraphIndex === null) { this.#log(taskId, 'warn', `第 ${chapter.chapterIndex} 章审核意见缺少可靠段落锚点，已忽略以避免错挂到其他段落。`); continue; }
        this.markSegmentIssue(taskId, { chapterId, reviewRound, severity: parsed.severity, scores: parsed.scores, suggestion: issue.suggestion, replacementText: issue.replacementText, forceChange: issue.forceChange || parsed.score < 80, resolved: false, resolution: 'open', resolutionNote: null, paragraphIndex });
      }
      this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound, reviewScore: parsed.score, status: needsRevision ? 'pending' : 'reviewed' });
      this.#checkpoint(taskId, 'reviewing', { chapterId, input: { reviewRound }, output: { score: parsed.score, needsRevision, issueCount: issues.length } });
      return { needsRevision, reviewRound, maxReviewRounds: task.modelConfig.maxReviewRounds };
    } catch (error) { if (signal.aborted) return { needsRevision: false, reviewRound, maxReviewRounds: task.modelConfig.maxReviewRounds }; this.#repository.updateRefinedTranslationChapterReview(taskId, chapterId, { reviewRound, reviewScore: null, status: 'needs_attention' }); this.#log(taskId, 'warn', `第 ${chapter.chapterIndex} 章审核失败：${toMessage(error)}`); return { needsRevision: true, reviewRound, maxReviewRounds: reviewRound }; }
  }

  #setStage(taskId: string, stage: RefinedTranslationStage, checkpoint: Record<string, unknown>): boolean { const before = this.#repository.getRefinedTranslationTask(taskId); if (!before || before.deletedAt || before.status !== 'running') return false; this.#repository.updateRefinedTranslationTask(taskId, { stage }); this.#repository.appendRefinedTranslationTransition({ taskId, fromStage: before.stage, toStage: stage, condition: typeof checkpoint.transitionCondition === 'string' ? checkpoint.transitionCondition : typeof checkpoint.input === 'string' ? checkpoint.input : '自动调度到下一流程节点', chapterId: typeof checkpoint.chapterId === 'string' ? checkpoint.chapterId : null, reviewRound: typeof checkpoint.reviewRound === 'number' ? checkpoint.reviewRound : null }); this.#checkpoint(taskId, stage, checkpoint); this.#emit(taskId, { type: 'task_updated', taskId }); return true; }
  #checkpoint(taskId: string, stage: RefinedTranslationStage, state: Record<string, unknown>) { this.#repository.saveRefinedTranslationCheckpoint(taskId, stage, { ...state, at: new Date().toISOString() }); }
  #requireWorkflow(taskId: string) {
    const mode = this.#repository.getRefinedTranslationTask(taskId)?.executionMode;
    if (mode === 'external') throw new Error('外部任务由外部工具执行。');
    if (mode === 'agent') throw new Error('Agent 任务请使用自主执行控制入口。');
  }
  #editable(taskId: string) { const task = this.#repository.getRefinedTranslationTask(taskId); return Boolean(task && !task.deletedAt); }
  #automaticRunActive(taskId: string, signal?: AbortSignal) { if (signal?.aborted) return false; const task = this.#repository.getRefinedTranslationTask(taskId); return Boolean(task && !task.deletedAt && task.status === 'running'); }
  #log(taskId: string, level: 'info' | 'warn' | 'error', message: string) { this.#repository.appendRefinedTranslationLog(taskId, level, message); this.#emit(taskId, { type: 'log', taskId }); }
  #touch(taskId: string, message: string) { this.#log(taskId, 'info', message); this.#emit(taskId, { type: 'task_updated', taskId }); }
  #emit(taskId: string, event: RefinedTranslationStreamEvent) { this.#listeners.get(taskId)?.forEach((listener) => listener(event)); }
}

function toRoute(value: { providerId?: string; modelId?: string; thinkingEnabled?: boolean } | null | undefined) { return value?.providerId && value.modelId ? { providerId: value.providerId, modelId: value.modelId, ...(value.thinkingEnabled ? { thinkingEnabled: true } : {}) } : null; }
function toMessage(error: unknown) { return error instanceof Error ? error.message : '未知错误'; }
function parseReviewJson(text: string): { score: number; severity: string; scores: Record<string, number>; issues: Array<{ paragraphIndex: number; sourceExcerpt: string; translationExcerpt: string; suggestion: string; replacementText: string | null; forceChange: boolean }> } { try { const match = text.match(/\{[\s\S]*\}/); const parsed = JSON.parse(match?.[0] ?? '{}') as Record<string, unknown>; const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : []; return { score: typeof parsed.score === 'number' ? parsed.score : 0, severity: typeof parsed.severity === 'string' ? parsed.severity : 'medium', scores: parsed.scores && typeof parsed.scores === 'object' ? Object.fromEntries(Object.entries(parsed.scores as Record<string, unknown>).filter((entry): entry is [string, number] => typeof entry[1] === 'number')) : {}, issues: rawIssues.flatMap((item) => { if (!item || typeof item !== 'object') return []; const value = item as Record<string, unknown>; return typeof value.paragraphIndex === 'number' && typeof value.suggestion === 'string' && typeof value.sourceExcerpt === 'string' && typeof value.translationExcerpt === 'string' ? [{ paragraphIndex: value.paragraphIndex, sourceExcerpt: value.sourceExcerpt.trim(), translationExcerpt: value.translationExcerpt.trim(), suggestion: value.suggestion, replacementText: typeof value.replacementText === 'string' && value.replacementText.trim() ? value.replacementText.trim() : null, forceChange: value.forceChange === true }] : []; }) }; } catch { return { score: 0, severity: 'medium', scores: {}, issues: [] }; } }
function resolveReviewIssueParagraphIndex(issue: { paragraphIndex: number; sourceExcerpt: string; translationExcerpt: string }, rows: Array<{ paragraphIndex: number; sourceText: string; translatedText: string | null }>): number | null { const normalize = (value: string) => value.replace(/[\s\p{P}]/gu, '').toLocaleLowerCase(); const source = normalize(issue.sourceExcerpt); const translation = normalize(issue.translationExcerpt); const matches = (row: { sourceText: string; translatedText: string | null }) => Boolean(source) && normalize(row.sourceText).includes(source) && Boolean(translation) && normalize(row.translatedText ?? '').includes(translation); const anchored = rows.filter(matches); return anchored.length === 1 ? anchored[0]!.paragraphIndex : null; }
function parseChapterAgentResponse(text: string): { reply: string; edits: Array<{ paragraphIndex: number; translatedText: string }> } {
  try {
    const match = text.match(/\{[\s\S]*\}/);
    const value = JSON.parse(match?.[0] ?? '{}') as Record<string, unknown>;
    const edits = Array.isArray(value.edits) ? value.edits.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const entry = item as Record<string, unknown>;
      return typeof entry.paragraphIndex === 'number' && typeof entry.translatedText === 'string' ? [{ paragraphIndex: entry.paragraphIndex, translatedText: entry.translatedText }] : [];
    }) : [];
    return { reply: typeof value.reply === 'string' ? value.reply : '', edits };
  } catch { return { reply: text.trim(), edits: [] }; }
}
function parseGlossarySuggestion(text: string): { status: RefinedTranslationTermStatus; entityType: string | null; priority: number; suggestion: string | null } { try { const match = text.match(/\{[\s\S]*\}/); const value = JSON.parse(match?.[0] ?? '{}') as Record<string, unknown>; return { status: value.status === 'excluded' ? 'excluded' : 'pending', entityType: typeof value.entityType === 'string' ? value.entityType : null, priority: typeof value.priority === 'number' ? Math.max(0, Math.min(10, Math.round(value.priority))) : 0, suggestion: typeof value.suggestion === 'string' ? value.suggestion : null }; } catch { return { status: 'pending', entityType: null, priority: 0, suggestion: null }; } }

/** Filter reference terms by the material being processed; mandatory instructions are never cropped. */
function relevantGlossary(glossary: string, text: string): string {
  return glossary.split('\n').filter((line) => {
    const [source, target] = line.split(' = ');
    return Boolean(source && (text.includes(source) || (target && text.includes(target))));
  }).join('\n');
}
