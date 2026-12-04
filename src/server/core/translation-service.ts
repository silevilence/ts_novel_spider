import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { selectDownloadedChapters } from '../contracts/chapter-processing';
import type { TranslationTermStatus } from './novel-repository';
import { LibraryTermTranslationService } from './library-term-translation';
import type { SqliteNovelRepository } from './novel-repository';
import type { StoredTranslationProfileInput } from './novel-repository';
import type {
  TranslationPreferencesConfig,
  SystemPreferencesService,
} from './system-preferences';
import type {
  StoredTranslationProfileRow,
  StoredTranslationTermRow,
  StoredTranslationBuildRow,
  StoredTranslationBuildLogRow,
  StoredTranslationBuildCheckpointRow,
  StoredChapterTranslationRow,
  StoredChapterTranslationParagraphRow,
  StoredChapterTranslationQaRow,
  TranslationBuildStatus,
  TranslationBuildStage,
  TranslationChapterStatus,
  TranslationExportMode,
} from './novel-repository';
import { stripTranslationNumberPrefix, TRANSLATION_PREFIX_PATTERN } from './translation/nodes/translate-node';
import { TranslationRunner } from './translation-runner';
import type {
  TranslationTaskInput,
  TranslationTaskSnapshot,
  TranslationTaskProgress,
  TranslationTaskStatus,
  TranslationChapterFailure,
} from './translation-runner';
import { createTranslationPipelineGraph, resolveTranslationModel } from './translation-pipeline';
import type { TranslationPipelineState, TranslationUnitKind } from './translation-state';

/** 翻译单元：表示一个需要翻译的独立数据块 */
interface TranslationUnit {
  id: string;
  kind: TranslationUnitKind;
  index: number;
  title: string;
  content: string;
  volumeTitle?: string | undefined;
}

/** 一轮执行的稳定标识；首条构建记录和后续进度均沿用相同值。 */
interface TranslationRunStats {
  chapterIds: string[] | null;
  runId: string;
  runStartedAt: number;
  totalUnits: number;
  units: TranslationUnitStatus[];
}

const unitStatusSchema = z.object({
  id: z.string(), kind: z.enum(['meta', 'volume', 'chapter']), index: z.number(), title: z.string(),
  status: z.enum(['translated', 'failed', 'pending']), errorMessage: z.string().nullable(),
});

export type TranslationUnitStatus = z.infer<typeof unitStatusSchema>;
export interface TranslationUnitStatuses {
  /** 旧任务没有单元快照时，按当前原文和已保存的翻译恢复明细。 */
  scope: 'run' | 'current';
  units: TranslationUnitStatus[];
}

/** 单元调度输入；恢复计数、请求覆盖和检查点恢复均使用具名字段。 */
interface ProcessTranslationUnitsOptions {
  sourceId: string;
  novelId: string;
  units: TranslationUnit[];
  totalUnitCount: number;
  realChapterCount: number;
  sourceLang: string;
  targetLang: string;
  glossaryVersion: number;
  profileVersion: number;
  startTranslated: number;
  startTotalParagraphs: number;
  modelOverride?: string | undefined;
  resumeIncomplete: boolean;
  run: TranslationRunStats;
}
import { TranslationHistoryManager } from './translation/nodes/history-manager';
import { splitChapterParagraphs } from './translation/nodes/segment-node';
import { readTranslationDraftsForPreview } from './translation-checkpoint';
import { LlmInteractionLogger } from './translation/nodes/llm-logger';

/** 翻译配置（库层面组合全局默认与单本覆盖） */
export interface TranslationProfile {
  sourceId: string;
  novelId: string;
  sourceLang: string;
  targetLang: string;
  termExtractionModel: { providerId?: string; modelId?: string } | null;
  termExtractionThinkingEnabled: boolean;
  translationModels: Array<{ providerId?: string; modelId?: string; maxConcurrency: number }>;
  translationConcurrency: number;
  autoRejectUntranslatedTerms: boolean;
  defaultExportMode: TranslationExportMode;
  configLocked: boolean;
  lockedAt: string | null;
  updatedAt: string;
}

export interface TranslationProfileInput {
  sourceLang?: string;
  targetLang?: string;
  termExtractionModel?: { providerId?: string; modelId?: string } | null;
  termExtractionThinkingEnabled?: boolean;
  translationModels?: Array<{ providerId?: string; modelId?: string; maxConcurrency?: number }>;
  translationConcurrency?: number;
  autoRejectUntranslatedTerms?: boolean;
  defaultExportMode?: TranslationExportMode;
}

export interface TranslationBuild {
  /** null 表示全书运行；非空数组固定本轮章节范围。 */
  chapterIds?: string[] | null;
  status: TranslationBuildStatus;
  stage: TranslationBuildStage;
  progressPercent: number;
  message: string;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** 本轮元数据、卷标题及章节的总单元数；下方历史命名的计数也按单元累计。 */
  totalUnits: number;
  translatedChapters: number;
  failedChapters: number;
  currentChapterParagraphs: number;
  currentChapterTranslatedParagraphs: number;
  totalTranslatedParagraphs: number;
  totalParagraphEstimate?: number;
  glossaryVersion: number;
  profileVersion: number;
  updatedAt: string | null;
}

export interface AutoTranslationReadiness {
  ready: boolean;
  reason?: string;
}

export interface TranslationChapterDetail {
  chapterId: string;
  sourceLang: string;
  targetLang: string;
  translatedTitle: string | null;
  status: TranslationChapterStatus;
  overallQualityScore: number | null;
  readingSummary: {
    totalParagraphs: number;
    translatedParagraphs: number;
    draftParagraphs: number;
    retainedParagraphs: number;
  };
  paragraphs: Array<{
    paragraphIndex: number;
    sourceText: string;
    translatedText: string | null;
    confidence: number | null;
    appliedTermIds: string[];
  }>;
  qaRecords: Array<{
    checkType: string;
    score: number;
    severity: string;
    suggestion: string | null;
    paragraphIndices: number[];
    resolved: boolean;
  }>;
}

/** 翻译流水线服务——对 ControlCenterService 暴露的外观 */
export class TranslationService {
  readonly #termTranslation: LibraryTermTranslationService;
  readonly #repository: SqliteNovelRepository;
  readonly #preferences: SystemPreferencesService;
  readonly #abortControllers = new Map<string, AbortController>();

  #runner: TranslationRunner | null = null;

  constructor(repository: SqliteNovelRepository, preferences: SystemPreferencesService) {
    this.#repository = repository;
    this.#preferences = preferences;
    this.#termTranslation = new LibraryTermTranslationService(repository, preferences);
  }

  recoverInterruptedTermTranslations(): void { this.#termTranslation.recoverInterruptedRuns(); }
  getTermTranslation(sourceId: string, novelId: string) { return this.#termTranslation.getRun(sourceId, novelId); }
  startTermTranslation(sourceId: string, novelId: string, termIds?: string[]) { return this.#termTranslation.start(sourceId, novelId, termIds); }
  cancelTermTranslation(sourceId: string, novelId: string) { return this.#termTranslation.cancel(sourceId, novelId); }

  /** 获取单本小说的翻译配置——合并全局默认 */
  getTranslationProfile(sourceId: string, novelId: string): TranslationProfile | null {
    const profile = this.#repository.getTranslationProfile(sourceId, novelId);
    const global = this.#preferences.getTranslationState().config;

    if (!profile) {
      // 返回全局默认作为兜底
      return {
        sourceId,
        novelId,
        sourceLang: global.sourceLang,
        targetLang: global.targetLang,
        termExtractionModel: global.termExtractionModel,
        termExtractionThinkingEnabled: false,
        translationModels: global.translationModels.map((m) => ({
          ...m,
          maxConcurrency: global.translationConcurrency,
        })),
        translationConcurrency: global.translationConcurrency,
        autoRejectUntranslatedTerms: global.autoRejectUntranslatedTerms,
        defaultExportMode: global.defaultExportMode,
        configLocked: false,
        lockedAt: null,
        updatedAt: '',
      };
    }

    return {
      sourceId: profile.sourceId,
      novelId: profile.novelId,
      sourceLang: profile.sourceLang,
      targetLang: profile.targetLang,
      termExtractionModel: profile.termExtractionModel,
      termExtractionThinkingEnabled: profile.termExtractionThinkingEnabled,
      translationModels: profile.translationModels,
      translationConcurrency: profile.translationConcurrency,
      autoRejectUntranslatedTerms: profile.autoRejectUntranslatedTerms,
      defaultExportMode: profile.defaultExportMode,
      configLocked: profile.configLocked,
      lockedAt: profile.lockedAt,
      updatedAt: profile.updatedAt,
    };
  }

  /** 更新单本翻译配置 */
  updateTranslationProfile(sourceId: string, novelId: string, input: TranslationProfileInput): TranslationProfile | null {
    if (input.termExtractionThinkingEnabled !== undefined && typeof input.termExtractionThinkingEnabled !== 'boolean') {
      throw new Error('术语提取思考开关必须为布尔值。');
    }
    const existing = this.#repository.getTranslationProfile(sourceId, novelId);
    const global = this.#preferences.getTranslationState().config;

    // 如果已有配置被锁定，不允许更新
    if (existing?.configLocked) {
      throw new Error('翻译配置已锁定（已有翻译产物），不可更改。如需修改请先清除翻译数据。');
    }

    const saved = this.#repository.saveTranslationProfile({
      sourceId,
      novelId,
      sourceLang: input.sourceLang ?? existing?.sourceLang ?? global.sourceLang,
      targetLang: input.targetLang ?? existing?.targetLang ?? global.targetLang,
      termExtractionThinkingEnabled: input.termExtractionThinkingEnabled ?? existing?.termExtractionThinkingEnabled ?? false,
      termExtractionModel: input.termExtractionModel !== undefined
        ? (input.termExtractionModel
          ? {
              providerId: input.termExtractionModel.providerId ?? '',
              modelId: input.termExtractionModel.modelId ?? '',
              maxConcurrency: 1,
            }
          : null)
        : (existing?.termExtractionModel ?? null),
      translationModels: input.translationModels !== undefined
        ? input.translationModels.map((m) => ({
            providerId: m.providerId ?? '',
            modelId: m.modelId ?? '',
            maxConcurrency: m.maxConcurrency ?? 1,
          }))
        : existing?.translationModels ?? [],
      reviewModel: null,
      translationConcurrency: input.translationConcurrency ?? existing?.translationConcurrency ?? global.translationConcurrency,
      qualityThreshold: 0,
      autoRejectUntranslatedTerms: input.autoRejectUntranslatedTerms ?? existing?.autoRejectUntranslatedTerms ?? global.autoRejectUntranslatedTerms,
      defaultExportMode: input.defaultExportMode ?? existing?.defaultExportMode ?? global.defaultExportMode,
      configLocked: existing?.configLocked ?? false,
      lockedAt: existing?.lockedAt ?? null,
    });

    return this.getTranslationProfile(sourceId, novelId);
  }

  /** 获取翻译构建状态 */
  getTranslationBuild(sourceId: string, novelId: string): TranslationBuild | null {
    const build = this.#repository.getTranslationBuild(sourceId, novelId);
    if (!build) {
      return null;
    }

    return {
      status: build.status,
      stage: build.stage,
      progressPercent: build.progressPercent,
      message: build.message,
      errorMessage: build.errorMessage,
      startedAt: build.startedAt,
      completedAt: build.completedAt,
      totalUnits: this.#getTotalUnits(sourceId, novelId, build),
      chapterIds: this.#getBuildChapterIds(build),
      translatedChapters: build.translatedChapters,
      failedChapters: build.failedChapters,
      currentChapterParagraphs: build.currentChapterParagraphs,
      currentChapterTranslatedParagraphs: build.currentChapterTranslatedParagraphs,
      totalTranslatedParagraphs: build.totalTranslatedParagraphs,
      totalParagraphEstimate: build.totalParagraphEstimate,
      glossaryVersion: build.glossaryVersion,
      profileVersion: build.profileVersion,
      updatedAt: build.updatedAt,
    };
  }

  getTranslationUnitStatuses(sourceId: string, novelId: string): TranslationUnitStatuses | null {
    const build = this.#repository.getTranslationBuild(sourceId, novelId);
    if (build) {
      try {
        const stats = z.object({ totalUnits: z.number().int(), units: z.array(unitStatusSchema) }).parse(JSON.parse(build.modelStatsJson));
        if (stats.units.length === stats.totalUnits && new Set(stats.units.map((unit) => unit.id)).size === stats.units.length) {
          return { scope: 'run', units: stats.units };
        }
      } catch { /* 兼容没有单元快照的旧任务。 */ }
    }
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);
    if (!snapshot) return null;
    const profile = this.getTranslationProfile(sourceId, novelId)!;
    const units = TranslationService.buildTranslationUnits(snapshot, profile.sourceLang, profile.targetLang);
    return {
      scope: 'current',
      units: units.map((unit): TranslationUnitStatus => {
        const saved = this.#repository.getChapterTranslation(sourceId, novelId, unit.id, profile.sourceLang, profile.targetLang);
        const matchesSource = saved?.sourceContentHash === simpleHash(unit.content);
        const preview = readTranslationDraftsForPreview(this.#repository, {
          sourceId, novelId, chapterId: unit.id, sourceContent: unit.content,
          sourceLang: profile.sourceLang, targetLang: profile.targetLang,
        });
        const status = saved?.status === 'completed' && matchesSource ? 'translated'
          : preview?.stage === 'failed' || (saved?.status === 'failed' && matchesSource) ? 'failed' : 'pending';
        return {
          id: unit.id, kind: unit.kind, index: unit.index, title: unit.title, status,
          errorMessage: status === 'failed' ? preview?.warningMessage ?? null : null,
        };
      }),
    };
  }

  #getBuildChapterIds(build: StoredTranslationBuildRow): string[] | null {
    try { return z.object({ chapterIds: z.array(z.string()).nonempty().nullable().default(null) }).parse(JSON.parse(build.modelStatsJson)).chapterIds; }
    catch { return null; }
  }

  /** 新任务使用持久化的固定分母；旧记录按同一单元构建规则兼容恢复。 */
  #getTotalUnits(sourceId: string, novelId: string, build: StoredTranslationBuildRow): number {
    try {
      const stats: unknown = JSON.parse(build.modelStatsJson);
      if (stats && typeof stats === 'object' && 'totalUnits' in stats
        && typeof stats.totalUnits === 'number' && Number.isSafeInteger(stats.totalUnits) && stats.totalUnits > 0) {
        return stats.totalUnits;
      }
    } catch { /* 旧任务可能没有可用的统计 JSON。 */ }
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);
    const profile = this.getTranslationProfile(sourceId, novelId);
    const inferred = snapshot ? TranslationService.buildTranslationUnits(snapshot, profile?.sourceLang ?? 'auto', profile?.targetLang ?? 'zh-CN').length : 0;
    return Math.max(inferred, build.translatedChapters + build.failedChapters);
  }

  getAutoTranslationReadiness(sourceId: string, novelId: string): AutoTranslationReadiness {
    const existingBuild = this.#repository.getTranslationBuild(sourceId, novelId);
    if (existingBuild?.status === 'paused') {
      return {
        ready: false,
        reason: '翻译任务已暂停，请手动恢复或重启后再试。',
      };
    }

    if (existingBuild && (existingBuild.status === 'running' || existingBuild.status === 'queued')) {
      return {
        ready: false,
        reason: '已有翻译任务正在运行。',
      };
    }

    const gateway = this.#preferences.getModelGateway();
    if (!gateway.chat) {
      return {
        ready: false,
        reason: '模型网关未配置默认对话模型。',
      };
    }

    const llmState = this.#preferences.getLlmState();
    const provider = llmState.providers.find(
      (item) => item.id === gateway.chat!.providerId && item.enabled && item.isConfigured,
    );
    if (!provider) {
      return {
        ready: false,
        reason: `模型网关默认对话模型不可用：提供商 ${gateway.chat.providerId} 未启用或未配置。`,
      };
    }

    const model = provider.models.find(
      (item) => item.modelId === gateway.chat!.modelId
        && item.enabled
        && item.isConfigured
        && item.resolvedCapabilities.includes('chat'),
    );
    if (!model) {
      return {
        ready: false,
        reason: `模型网关默认对话模型不可用：${gateway.chat.providerId}/${gateway.chat.modelId} 未启用、未配置或不支持对话。`,
      };
    }

    return { ready: true };
  }

  /** 获取单章翻译详情（含段落绑定和 QA 记录） */
  getChapterTranslationDetail(
    sourceId: string,
    novelId: string,
    chapterId: string,
    sourceLang: string,
    targetLang: string,
  ): TranslationChapterDetail | null {
    const translation = this.#repository.getChapterTranslation(sourceId, novelId, chapterId, sourceLang, targetLang);
    const chapter = this.#repository.getChapter(sourceId, novelId, chapterId);
    const sourceContent = chapter && typeof chapter.content === 'string' ? `${chapter.title}\n\n${chapter.content}` : null;
    const preview = sourceContent ? readTranslationDraftsForPreview(this.#repository, {
      sourceId, novelId, chapterId, sourceContent, sourceLang, targetLang,
    }) : null;
    if (!translation && !preview) return null;

    const savedParagraphs = translation ? this.#repository.listChapterTranslationParagraphs(sourceId, novelId, chapterId) : [];
    const status = preview?.stage ?? translation?.status ?? 'pending';
    let translatedTitle = translation?.translatedTitle ?? null;
    let draftParagraphs = 0;
    let retainedParagraphs = 0;
    let paragraphs: TranslationChapterDetail['paragraphs'] = savedParagraphs;
    if (sourceContent) {
      const segments = splitChapterParagraphs(sourceContent).map((text) => text.trim());
      const draftsByIndex = new Map(preview?.drafts.map((draft) => [draft.paragraphIndex, draft]));
      const savedByIndex = new Map(savedParagraphs.map((paragraph) => [paragraph.paragraphIndex, paragraph]));
      const titleDraft = draftsByIndex.get(0);
      translatedTitle = titleDraft && titleDraft.sourceText === segments[0] ? titleDraft.translatedText
        : translation?.sourceContentHash === simpleHash(sourceContent) ? translation.translatedTitle : null;
      // 始终从当前原文构建完整段落列表，不能因缺译而丢失正文。
      paragraphs = segments.slice(1).map((sourceText, index) => {
        const paragraphIndex = index + 1;
        const draft = draftsByIndex.get(paragraphIndex);
        const saved = savedByIndex.get(paragraphIndex);
        const matchingDraft = draft?.sourceText === sourceText ? draft : null;
        const matchingSaved = saved?.sourceText === sourceText && saved.translatedText?.trim() ? saved : null;
        const selected = matchingDraft ?? matchingSaved;
        if (matchingDraft) draftParagraphs++;
        else if (matchingSaved && status !== 'completed') retainedParagraphs++;
        return { paragraphIndex, sourceText, translatedText: selected?.translatedText ?? null,
          confidence: selected?.confidence ?? null, appliedTermIds: selected?.appliedTermIds ?? [] };
      });
    }
    const qaRecords = this.#repository.listChapterTranslationQa(sourceId, novelId, chapterId);

    return {
      chapterId, sourceLang, targetLang,
      translatedTitle,
      status,
      overallQualityScore: translation?.overallQualityScore ?? null,
      readingSummary: { totalParagraphs: paragraphs.length,
        translatedParagraphs: paragraphs.filter((paragraph) => paragraph.translatedText?.trim()).length,
        draftParagraphs, retainedParagraphs },
      paragraphs: paragraphs.map((p) => ({
        paragraphIndex: p.paragraphIndex,
        sourceText: p.sourceText,
        translatedText: p.translatedText
          ? stripTranslationNumberPrefix(p.sourceText, p.translatedText)
          : null,
        confidence: p.confidence,
        appliedTermIds: p.appliedTermIds,
      })),
      qaRecords: qaRecords.map((q) => ({
        checkType: q.checkType,
        score: q.score,
        severity: q.severity,
        suggestion: q.suggestion,
        paragraphIndices: q.paragraphIndices,
        resolved: q.resolved,
      })),
    };
  }

  /** 列出术语表 */
  listTerms(sourceId: string, novelId: string, status?: TranslationTermStatus): StoredTranslationTermRow[] {
    return this.#repository.listTranslationTerms(sourceId, novelId, status);
  }

  bulkUpdateTermStatus(sourceId: string, novelId: string, termIds: string[], status: TranslationTermStatus) {
    return this.#repository.bulkUpdateTranslationTermStatus(sourceId, novelId, termIds, status);
  }

  /** 创建术语 */
  createTerm(sourceId: string, novelId: string, input: {
    sourceTerm: string;
    targetTerm?: string | null;
    entityType?: string | null;
    note?: string | null;
    priority?: number;
    status?: TranslationTermStatus;
  }): StoredTranslationTermRow {
    return this.#repository.createTranslationTerm({
      sourceId,
      novelId,
      sourceTerm: input.sourceTerm,
      status: input.status ?? 'confirmed',
      ...(input.targetTerm !== undefined ? { targetTerm: input.targetTerm } : {}),
      ...(input.entityType !== undefined ? { entityType: input.entityType } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
    });
  }

  /** 更新术语 */
  updateTerm(sourceId: string, novelId: string, termId: string, updates: {
    targetTerm?: string | null;
    entityType?: string | null;
    note?: string | null;
    priority?: number;
    status?: TranslationTermStatus;
  }): StoredTranslationTermRow | null {
    return this.#repository.updateTranslationTerm(sourceId, novelId, termId, updates);
  }

  /** 删除术语 */
  deleteTerm(sourceId: string, novelId: string, termId: string): boolean {
    return this.#repository.deleteTranslationTerm(sourceId, novelId, termId);
  }

  /** 查找缺译术语 */
  listMissingTerms(sourceId: string, novelId: string): StoredTranslationTermRow[] {
    return this.#repository.listMissingTranslationTerms(sourceId, novelId);
  }

  /** 批量导入术语（仅源词，不修改不删除已有条目） */
  batchImportTerms(sourceId: string, novelId: string, terms: Array<{ sourceTerm: string; entityType?: string | null }>): { created: number; updated: number; skipped: number } {
    return this.#repository.upsertTranslationTerms(
      sourceId,
      novelId,
      terms.map((t) => {
        const term: { sourceTerm: string; entityType?: string | null; status: TranslationTermStatus } = { sourceTerm: t.sourceTerm, status: 'pending' };
        if (t.entityType !== undefined) term.entityType = t.entityType;
        return term;
      }),
    );
  }

  /** 获取构建日志 */
  getBuildLogs(sourceId: string, novelId: string, limit = 200): StoredTranslationBuildLogRow[] {
    return this.#repository.listTranslationBuildLogs(sourceId, novelId, limit);
  }

  /** 获取章节检查点 */
  getCheckpoints(sourceId: string, novelId: string): StoredTranslationBuildCheckpointRow[] {
    return this.#repository.listTranslationBuildCheckpoints(sourceId, novelId);
  }

  /** 清除翻译数据 */
  clearTranslationData(sourceId: string, novelId: string): void {
    this.#repository.clearTranslationData(sourceId, novelId);
  }

  /** 取消/重置翻译任务 */
  cancelTranslation(sourceId: string, novelId: string): TranslationBuild | null {
    const key = `${sourceId}:${novelId}`;
    this.#abortControllers.get(key)?.abort();

    const existing = this.#repository.getTranslationBuild(sourceId, novelId);
    if (!existing) return null;

    const build = this.#repository.saveTranslationBuild({
      sourceId, novelId,
      status: 'paused',
      stage: 'failed',
      progressPercent: existing.progressPercent,
      message: '用户手动暂停',
      errorMessage: null,
      startedAt: existing.startedAt,
      completedAt: new Date().toISOString(),
      modelStatsJson: existing.modelStatsJson,
      translatedChapters: existing.translatedChapters,
      reviewedChapters: 0,
      failedChapters: existing.failedChapters,
      glossaryVersion: existing.glossaryVersion,
      profileVersion: existing.profileVersion,
    });

    return {
      status: build.status,
      stage: build.stage,
      progressPercent: build.progressPercent,
      message: build.message,
      errorMessage: build.errorMessage,
      startedAt: build.startedAt,
      completedAt: build.completedAt,
      totalUnits: this.#getTotalUnits(sourceId, novelId, build),
      chapterIds: this.#getBuildChapterIds(build),
      translatedChapters: build.translatedChapters,
      failedChapters: build.failedChapters,
      currentChapterParagraphs: build.currentChapterParagraphs,
      currentChapterTranslatedParagraphs: build.currentChapterTranslatedParagraphs,
      totalTranslatedParagraphs: build.totalTranslatedParagraphs,
      glossaryVersion: build.glossaryVersion,
      profileVersion: build.profileVersion,
      updatedAt: build.updatedAt,
    };
  }

  /**
   * 构建有序翻译单元队列。
   *
   * 顺序：小说元数据 → 各卷标题 → 各真实章节
   * 对于真实章节，content 已 prepend 章节标题作为首段；
   * 对于卷标题，content 仅为卷标题文本；
   * 对于元数据，content 为 "小说标题\\n\\n小说简介"。
   */
  static buildTranslationUnits(
    snapshot: { chapters: Array<{ id: string; index: number; title: string; content?: string | null; volumeTitle?: string | null }>; metadata: { title: string; author?: string; description: string; tags?: string[] } },
    sourceLang: string,
    targetLang: string,
  ): TranslationUnit[] {
    const units: TranslationUnit[] = [];

    // 第 0 单元：小说元数据（标题 + 简介）
    units.push({
      id: '__novel_meta__',
      kind: 'meta',
      index: 0,
      title: snapshot.metadata.title,
      content: `${snapshot.metadata.title}\n\n${snapshot.metadata.author || ''}\n\n${snapshot.metadata.description || ''}\n\n${(snapshot.metadata.tags ?? []).join(' / ')}`,
    });

    // 按卷顺序构建单元
    let currentVolumeRaw = '';
    let volumeIndex = 0;
    const chapters = snapshot.chapters.filter(
      (c) => typeof c.content === 'string' && c.content.trim().length > 0,
    );

    for (const chapter of chapters) {
      const volumeRaw = chapter.volumeTitle?.trim() || '';
      if (volumeRaw && volumeRaw !== currentVolumeRaw) {
        // 新卷：先插入卷标题单元
        currentVolumeRaw = volumeRaw;
        volumeIndex++;
        units.push({
          id: `__volume_${volumeIndex}__`,
          kind: 'volume',
          index: volumeIndex,
          title: volumeRaw,
          content: volumeRaw,
        });
      }

      // 真实章节：标题作为首段拼入 content
      units.push({
        id: chapter.id,
        kind: 'chapter',
        index: chapter.index,
        title: chapter.title,
        content: `${chapter.title}\n\n${chapter.content}`,
        volumeTitle: volumeRaw || undefined,
      });
    }

    return units;
  }

  /** 启动翻译任务——自动恢复僵尸构建后重新开始 */
  isRunning(sourceId: string, novelId: string): boolean { return this.#abortControllers.has(`${sourceId}:${novelId}`); }

  startTranslation(sourceId: string, novelId: string, modelOverride?: string, fromScratch?: boolean, chapterIds?: string[]): TranslationBuild {
    if (this.isRunning(sourceId, novelId)) throw new Error("本书翻译正在运行，请等待或取消后重试。");
    const profile = this.getTranslationProfile(sourceId, novelId);
    if (!profile) {
      throw new Error('请先在系统偏好中配置翻译默认值。');
    }

    const existingBuild = this.#repository.getTranslationBuild(sourceId, novelId);
    if (existingBuild && (existingBuild.status === 'running' || existingBuild.status === 'queued')) {
      // 僵尸构建恢复：标记为失败后允许重新开始
      console.log(`[translation] 检测到遗留的 ${existingBuild.status} 翻译任务，自动恢复为失败状态后重新开始。`);
      this.#repository.saveTranslationBuild({
        sourceId, novelId,
        status: 'failed',
        stage: 'failed',
        progressPercent: existingBuild.progressPercent,
        message: '任务中断（服务重启或残留状态），已自动恢复。',
        errorMessage: '翻译中断',
        startedAt: existingBuild.startedAt,
        completedAt: new Date().toISOString(),
        modelStatsJson: existingBuild.modelStatsJson,
        translatedChapters: existingBuild.translatedChapters,
        reviewedChapters: 0,
        failedChapters: existingBuild.failedChapters,
        glossaryVersion: existingBuild.glossaryVersion,
        profileVersion: existingBuild.profileVersion,
      });
    }

    const glossaryVersion = (existingBuild?.glossaryVersion ?? 0) + 1;
    const profileVersion = (existingBuild?.profileVersion ?? 0) + 1;

    // 获取已下载章节列表
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);
    const downloadedChapters = selectDownloadedChapters(snapshot?.chapters ?? [], chapterIds);

    if (downloadedChapters.length === 0) {
      throw new Error('当前没有已下载的章节，请先抓取章节内容后再启动翻译。');
    }

    const novelModel = profile.translationModels[0];
    const defaultKey = novelModel?.providerId && novelModel.modelId ? `${novelModel.providerId}:${novelModel.modelId}` : undefined;
    const route = resolveTranslationModel(this.#preferences, modelOverride || defaultKey);
    if (!route) throw new Error('没有可用的翻译模型。请在全局设置中配置并启用支持对话的模型。');

    // 构建完整翻译单元队列（元数据→卷→章节）
    const allUnits = TranslationService.buildTranslationUnits(
      { chapters: downloadedChapters, metadata: snapshot!.metadata },
      profile.sourceLang,
      profile.targetLang,
    ).filter((unit) => !chapterIds || unit.kind === 'chapter');

    // 恢复时只跳过原文未变化的成功单元；本轮重新计算失败数。
    const canResume = !fromScratch && (Boolean(chapterIds) || (existingBuild !== null && (existingBuild.status === 'paused' || existingBuild.status === 'completed' || existingBuild.status === 'failed')));
    const remainingUnits = canResume
      ? allUnits.filter((u) => {
          const t = this.#repository.getChapterTranslation(sourceId, novelId, u.id, profile.sourceLang, profile.targetLang);
          const skip = t && t.status === 'completed' && t.sourceContentHash === simpleHash(u.content);
          if (skip) console.log(`[translation] 跳过已完成的翻译单元: ${u.kind}「${u.title}」(id=${u.id})`);
          return !skip;
        })
      : [...allUnits];

    console.log(`[translation] ${canResume ? '继续翻译' : '全新翻译'}：下载 ${downloadedChapters.length} 章，共 ${allUnits.length} 个翻译单元，剩余 ${remainingUnits.length} 单元`);

    const completedUnitCount = allUnits.length - remainingUnits.length;
    const remainingIds = new Set(remainingUnits.map((unit) => unit.id));
    const completedParagraphCount = allUnits
      .filter((unit) => unit.kind === 'chapter' && !remainingIds.has(unit.id))
      .reduce((count, unit) => count + this.#repository.listChapterTranslationParagraphs(sourceId, novelId, unit.id)
        .filter((paragraph) => paragraph.translatedText?.trim()).length, 0);

    if (remainingUnits.length === 0) {
      throw new Error('所有内容均已翻译完成，无需继续。');
    }

    console.log(`[translation] ${canResume ? '继续翻译' : '开始翻译'}，剩余 ${remainingUnits.length} 单元`);

    const run: TranslationRunStats = {
      chapterIds: chapterIds ? [...chapterIds] : null,
      runStartedAt: Date.now(), runId: randomUUID(), totalUnits: allUnits.length,
      units: allUnits.map((unit) => ({
        id: unit.id, kind: unit.kind, index: unit.index, title: unit.title,
        status: remainingIds.has(unit.id) ? 'pending' : 'translated', errorMessage: null,
      })),
    };
    const build = this.#repository.saveTranslationBuild({
      sourceId,
      novelId,
      status: 'running',
      stage: 'translating',
      progressPercent: canResume ? Math.round((completedUnitCount / allUnits.length) * 100) : 0,
      message: `${chapterIds ? "所选章节：" : "全书："}${canResume ? '继续' : '准备'}翻译 ${remainingUnits.length} 个单元`,
      errorMessage: null,
      startedAt: new Date(run.runStartedAt).toISOString(),
      completedAt: null,
      modelStatsJson: JSON.stringify(run),
      // 恢复时保留旧计数，避免从头计数导致总数重复
      translatedChapters: completedUnitCount,
      reviewedChapters: 0,
      failedChapters: 0,
      glossaryVersion,
      profileVersion,
      currentChapterTitle: remainingUnits[0]?.title ?? null,
      currentChapterParagraphs: 0,
      currentChapterTranslatedParagraphs: 0,
      totalTranslatedParagraphs: completedParagraphCount,
    });

    // 在后台启动章节翻译
    const totalUnitCount = allUnits.length;
    const realChapterCount = downloadedChapters.length;
    this.#abortControllers.set(`${sourceId}:${novelId}`, new AbortController());
    queueMicrotask(() => {
      void this.processUnits({
        sourceId, novelId, units: remainingUnits, totalUnitCount, realChapterCount,
        sourceLang: profile.sourceLang, targetLang: profile.targetLang, glossaryVersion, profileVersion,
        startTranslated: completedUnitCount, startTotalParagraphs: completedParagraphCount,
        modelOverride: `${route.providerId}:${route.modelId}`, resumeIncomplete: canResume, run,
      }).catch((error: unknown) => {
        this.#abortControllers.delete(`${sourceId}:${novelId}`);
        const current = this.#repository.getTranslationBuild(sourceId, novelId);
        if (current) this.#repository.saveTranslationBuild({ ...current, sourceId, novelId, status: "failed", stage: "failed", errorMessage: error instanceof Error ? error.message : "翻译启动失败", completedAt: new Date().toISOString() });
      });
    });

    return {
      status: build.status,
      stage: build.stage,
      progressPercent: build.progressPercent,
      message: build.message,
      errorMessage: build.errorMessage,
      startedAt: build.startedAt,
      completedAt: build.completedAt,
      totalUnits: this.#getTotalUnits(sourceId, novelId, build),
      chapterIds: this.#getBuildChapterIds(build),
      translatedChapters: build.translatedChapters,
      failedChapters: build.failedChapters,
      currentChapterParagraphs: build.currentChapterParagraphs,
      currentChapterTranslatedParagraphs: build.currentChapterTranslatedParagraphs,
      totalTranslatedParagraphs: build.totalTranslatedParagraphs,
      glossaryVersion: build.glossaryVersion,
      profileVersion: build.profileVersion,
      updatedAt: build.updatedAt,
    };
  }

  private async processUnits(options: ProcessTranslationUnitsOptions): Promise<void> {
    const { sourceId, novelId, units, totalUnitCount, realChapterCount, sourceLang, targetLang,
      glossaryVersion, profileVersion, startTranslated, startTotalParagraphs, resumeIncomplete, run } = options;
    const { runId, runStartedAt } = run;
    const { modelOverride } = options;
    const terms = this.#repository.listTranslationTerms(sourceId, novelId, 'confirmed');
    const profile = this.getTranslationProfile(sourceId, novelId);
    const paragraphsPerBatch = profile?.translationConcurrency ?? 2;

    // 解析翻译模型的上下文窗口设置（若配置了则按 Token 截断，否则按条目数）
    let contextWindowTokens = 0;
    try {
      const llmState = this.#preferences.getLlmState();
      const modelRoute = resolveTranslationModel(this.#preferences, modelOverride);
      if (modelRoute) {
        const provider = llmState.providers.find((p) => p.id === modelRoute.providerId);
        const model = provider?.models.find((m) => m.modelId === modelRoute.modelId);
        contextWindowTokens = model?.contextWindowTokens ?? 0;
      }
    } catch { /* ignore */ }

    const historyManager = new TranslationHistoryManager(
      contextWindowTokens > 0 ? 999999 : 200, // Token 模式：极大条目数，由 Token 限制控制
      contextWindowTokens,
    );
    const llmLogger = new LlmInteractionLogger({
      enabled: this.#preferences.getTranslationState().config.enableLlmInteractionLog,
      context: { runId },
    });

    const abortKey = `${sourceId}:${novelId}`;
    const ac = this.#abortControllers.get(abortKey) ?? new AbortController();
    this.#abortControllers.set(abortKey, ac);

    let translated = startTranslated;
    let failed = 0;
    let lastFailure: string | null = null;
    let totalParagraphsDone = startTotalParagraphs;

    // 闭包中引用的可变进度状态
    let progressChapterTitle = '';
    let progressChapterEstParagraphs = 0;

    // 预估总段数
    let totalParagraphEstimate = 0;
    for (const unit of units) {
      if (unit.kind === 'chapter' && unit.content) {
        totalParagraphEstimate += unit.content.split(/\n\s*\n/).filter((p: string) => p.trim().length > 0).length;
      }
    }

    console.log(`[translation] 开始翻译 ${sourceId}/${novelId}，共 ${units.length} 单元 (${realChapterCount} 章)，约 ${totalParagraphEstimate} 段，语言对 ${sourceLang}→${targetLang}`);

    let currentTranslationKey = '';
    const translationKey = (id: string) => JSON.stringify([this.#repository.getChapterTranslation(sourceId, novelId, id, sourceLang, targetLang), this.#repository.listChapterTranslationParagraphs(sourceId, novelId, id)]);
    const pipeline = createTranslationPipelineGraph({
      preferences: this.#preferences,
      repository: this.#repository,
      historyManager,
      paragraphsPerBatch,
      llmLogger,
      resumeIncomplete,
      abortSignal: ac.signal,
      assertCurrent: (state) => {
        ac.signal.throwIfAborted();
        const snapshot = this.#repository.getSnapshot(sourceId, novelId);
        const currentProfile = this.getTranslationProfile(sourceId, novelId);
        const current = snapshot && TranslationService.buildTranslationUnits(snapshot, sourceLang, targetLang).find((unit) => unit.id === state.chapterId);
        if (!current || current.content !== state.sourceContent || currentProfile?.sourceLang !== sourceLang || currentProfile?.targetLang !== targetLang || this.#repository.getNovelPurgeStatus(sourceId, novelId)?.deletedAt
          || JSON.stringify(this.#repository.listTranslationTerms(sourceId, novelId, 'confirmed')) !== JSON.stringify(terms)
          || translationKey(state.chapterId) !== currentTranslationKey) throw new Error('材料已变化，请重新发起翻译；保留当前译文。');
      },
      onCheckpointInvalidated: (chapterId) => this.#repository.appendTranslationBuildLog({ sourceId, novelId, stage: 'translating', level: 'warn', message: `章节 ${chapterId} 的原文、语言、术语或模型已变化，旧检查点失效，将重新翻译该单元。` }),
      onBatchProgress: (_batchParagraphs, totalCompleted) => {
        const nowTotal = totalParagraphsDone + totalCompleted;
        try {
          this.#repository.saveTranslationBuild({
            sourceId, novelId, status: 'running', stage: 'translating',
            progressPercent: totalUnitCount > 0 ? Math.round(((translated + failed) / totalUnitCount) * 100) : 0,
            message: `正在翻译… (${totalCompleted}/${progressChapterEstParagraphs}段)`,
            errorMessage: null,
            startedAt: new Date(runStartedAt).toISOString(), completedAt: null,
            modelStatsJson: JSON.stringify(run),
            translatedChapters: translated, reviewedChapters: 0, failedChapters: failed,
            glossaryVersion, profileVersion,
            currentChapterTitle: progressChapterTitle,
            currentChapterParagraphs: progressChapterEstParagraphs,
            currentChapterTranslatedParagraphs: totalCompleted,
            totalTranslatedParagraphs: nowTotal,
            totalParagraphEstimate,
          });
        } catch { /* ignore */ }
      },
      ...(modelOverride ? { modelOverride } : {}),
    });

    // 确保合成翻译单元（元数据、卷标题）在 chapters 表中有傀儡记录，避免 FK 约束失败
    for (const unit of units) {
      if (unit.kind === 'meta' || unit.kind === 'volume') {
        this.#repository.ensureSyntheticChapter(sourceId, novelId, unit.id, unit.title, unit.index);
      }
    }

    for (const unit of units) {
      if (ac.signal.aborted) { console.log(`[translation] 翻译已取消`); break; }

      const label = unit.kind === 'meta' ? '元数据'
        : unit.kind === 'volume' ? `卷「${unit.title}」`
        : `第 ${unit.index} 章「${unit.title}」`;
      let unitOk = false;
      let unitError: string | null = null;

      try {
        const contentHash = simpleHash(unit.content);
        currentTranslationKey = translationKey(unit.id);

        const state: TranslationPipelineState = {
          sourceId, novelId,
          chapterId: unit.id,
          unitKind: unit.kind,
          chapterIndex: unit.index,
          chapterTitle: unit.title,
          sourceContent: unit.content,
          sourceLang, targetLang,
          glossary: terms.map((t) => ({
            id: t.id,
            sourceTerm: t.sourceTerm,
            targetTerm: t.targetTerm,
            entityType: t.entityType,
            priority: t.priority,
          })),
          segments: [],
          draftParagraphs: [],
          translatedTitle: null,
          finalParagraphs: [],
          translatorModelId: null,
          tokenUsageJson: null,
          sourceContentHash: contentHash,
          glossaryVersion, profileVersion,
          retryCount: 0,
          maxRetries: 3,
          pauseRequested: false,
          errorMessage: null,
        };

        console.log(`[translation] 调用 LLM 翻译 ${label}...`);

        // 更新段落进度
        const estParagraphs = unit.content.split(/\n\s*\n/).filter((p: string) => p.trim().length > 0).length;
        progressChapterTitle = unit.title;
        progressChapterEstParagraphs = estParagraphs;
        this.#repository.saveTranslationBuild({
          sourceId, novelId, status: 'running', stage: 'translating',
          progressPercent: totalUnitCount > 0 ? Math.round(((translated + failed) / totalUnitCount) * 100) : 0,
          message: `正在翻译 ${label}…`,
          errorMessage: null,
          startedAt: new Date(runStartedAt).toISOString(), completedAt: null,
          modelStatsJson: JSON.stringify(run),
          translatedChapters: translated, reviewedChapters: 0, failedChapters: failed,
          glossaryVersion, profileVersion,
          currentChapterTitle: unit.title,
          currentChapterParagraphs: estParagraphs,
          currentChapterTranslatedParagraphs: 0,
          totalTranslatedParagraphs: totalParagraphsDone,
          totalParagraphEstimate,
        });

        const result = await pipeline.invoke(state);
        if (result.pauseRequested || ac.signal.aborted) break;
        if (result.errorMessage) throw new Error(result.errorMessage);

        const saved = this.#repository.getChapterTranslation(sourceId, novelId, unit.id, sourceLang, targetLang);
        if (!saved || saved.status !== 'completed' || !saved.translatedTitle?.trim()) {
          throw new Error('翻译单元未完成保存。');
        }
        unitOk = true;
        console.log(`[translation] ✅ ${label}完成`);
      } catch (error) {
        if (ac.signal.aborted) break;
        const errMsg = error instanceof Error ? error.message : String(error);
        unitError = errMsg;
        lastFailure = errMsg;
        console.error(`[translation] ❌ ${label}失败:`, errMsg);
        const previous = this.#repository.getChapterTranslation(sourceId, novelId, unit.id, sourceLang, targetLang);
        if (translationKey(unit.id) === currentTranslationKey) this.#repository.saveChapterTranslation({
          ...previous, sourceId, novelId, chapterId: unit.id, sourceLang, targetLang,
          status: 'failed', sourceContentHash: previous?.sourceContentHash ?? simpleHash(unit.content),
          glossaryVersion: previous?.glossaryVersion ?? glossaryVersion,
          profileVersion: previous?.profileVersion ?? profileVersion,
        });
      }

      if (unitOk) {
        translated++;
      } else {
        failed++;
      }
      const unitStatus = run.units.find((item) => item.id === unit.id)!;
      unitStatus.status = unitOk ? 'translated' : 'failed';
      unitStatus.errorMessage = unitError;

      // 段落计数（仅 chapter 单元有段落）
      let unitParagraphs = 0;
      try {
        if (unitOk && unit.kind === 'chapter') {
          const paras = this.#repository.listChapterTranslationParagraphs(sourceId, novelId, unit.id);
          unitParagraphs = paras.length;
        }
        totalParagraphsDone += unitParagraphs;
      } catch { /* ignore */ }

      const total = translated + failed;
      this.#repository.saveTranslationBuild({
        sourceId, novelId,
        status: 'running',
        stage: 'translating',
        progressPercent: totalUnitCount > 0 ? Math.round((total / totalUnitCount) * 100) : 0,
        message: `已译 ${translated}/${totalUnitCount} 单元 (${unitParagraphs}段)`,
        errorMessage: unitError,
        startedAt: new Date(runStartedAt).toISOString(),
        completedAt: null,
        modelStatsJson: JSON.stringify(run),
        translatedChapters: translated,
        reviewedChapters: 0,
        failedChapters: failed,
        glossaryVersion,
        profileVersion,
        // 显示刚完成的章节的段落进度（满格）
        currentChapterTitle: unit.title,
        currentChapterParagraphs: unitParagraphs,
        currentChapterTranslatedParagraphs: unitParagraphs,
        totalTranslatedParagraphs: totalParagraphsDone,
        totalParagraphEstimate,
      });

      this.#repository.appendTranslationBuildLog({
        sourceId, novelId,
        stage: 'translating',
        level: unitOk ? 'info' : 'warn',
        message: `${label}: ${unitOk ? '完成' : `失败：${unitError ?? '未知错误'}`}`,
      });
    }

    console.log(`[translation] 翻译结束: ${translated} 成功 / ${failed} 失败`);

    this.#abortControllers.delete(abortKey);
    this.#repository.saveTranslationBuild({
      sourceId, novelId,
      status: ac.signal.aborted || failed > 0 ? 'failed' : 'completed',
      stage: ac.signal.aborted || failed > 0 ? 'failed' : 'completed',
      progressPercent: 100,
      message: `翻译完成：${translated} 单元成功，${failed} 单元失败`,
      errorMessage: ac.signal.aborted ? '翻译已取消' : lastFailure,
      startedAt: new Date(runStartedAt).toISOString(),
      completedAt: new Date().toISOString(),
      modelStatsJson: JSON.stringify(run),
      translatedChapters: translated,
      reviewedChapters: 0,
      failedChapters: failed,
      glossaryVersion,
      profileVersion,
      currentChapterTitle: null,
      currentChapterParagraphs: 0,
      currentChapterTranslatedParagraphs: 0,
      totalTranslatedParagraphs: totalParagraphsDone,
    });

    // 翻译完成（非中止）后 bump content_updated_at，触发 OPDS 制品重建
    if (!ac.signal.aborted) {
      this.#repository.bumpNovelContentUpdatedAt(sourceId, novelId);
    }
  }
}

export function simpleHash(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) - hash) + input.charCodeAt(i);
    hash |= 0;
  }
  return String(hash);
}
