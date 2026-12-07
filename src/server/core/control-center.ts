import { resolveNovelTarget } from '../contracts/novel-target';
import { EbookImportService } from './ebook-import';
import { TermCorrectionService } from './term-correction';
import { LibraryProcessingService } from './library-processing';
import { LibraryTermExtractionService } from './library-term-extraction';
import type { TranslationTermStatus } from './novel-repository';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { KakuyomuSpiderAdapter } from '../adapters/spider/kakuyomu-spider-adapter';
import { Syosetu18SpiderAdapter } from '../adapters/spider/syosetu-18-spider-adapter';
import { SyosetuSpiderAdapter } from '../adapters/spider/syosetu-spider-adapter';
import { SpiderLogDispatcher, type SpiderLogAdapter, type SpiderLogEvent } from './logging';
import {
  createProxyAwareHtmlFetcher,
  NetworkProxyService,
  type NetworkProxyConfigInput,
  type NetworkProxyState,
} from './network-proxy';
import {
  SystemPreferencesService,
  type LlmDiscoveredModel,
  type LlmModelGatewayConfig,
  type LlmPreferencesState,
  type LlmProviderConfigInput,
  type Neo4jConfigInput,
  type Neo4jPreferencesState,
  type ReaderTypographyConfigInput,
  type ReaderTypographyResolved,
  type ReaderTypographyState,
  type OpdsConfig,
  type OpdsConfigInput,
  type SchedulingConfig,
  type SchedulingConfigInput,
  type TranslationPreferencesInput,
  type TranslationPreferencesState,
  type LlmModelGatewayRoute,
  resolveEffectiveReaderTypography,
} from './system-preferences';
import {
  searchLibraryNovels,
} from './library-search';
import {
  OfflineLibraryAssetService,
  type LibraryBookmark,
  type LibraryChapterDetail,
  type LibraryNovelAlias,
  type LibraryNovelDetail,
  type LibraryNovelSummary,
  type LibraryReadingProgress,
} from './offline-library';
import {
  LibraryIntelligenceService,
  type AskLibraryAssistantInput,
  type LibraryAssistantResponse,
  type LibraryKnowledgeGraphBuild,
  type KnowledgeGraphBuildMode,
  type Neo4jGraphStore,
  type LibraryKnowledgeGraphProfile,
  type LibraryKnowledgeGraphProfileInput,
  type LibraryKnowledgeGraphState,
} from './library-intelligence';
import {
  TranslationService,
  type TranslationProfile,
  type TranslationProfileInput,
  type TranslationBuild,
  type TranslationChapterDetail,
} from './translation-service';
import { RefinedTranslationService } from './refined-translation';
import type { StoredScheduledNovelRow, StoredScheduledCheckRunRow, StoredScheduledSummaryRow, StoredTranslationTermRow, StoredOpdsNovelRow, StoredOpdsCompilationRunRow } from './novel-repository';
import type { OpdsNovelFeedEntry } from './opds-feed';
import {
  LocalExportEngine,
  type GeneratedLibraryExport,
  type LibraryExportFormat,
  type LibraryExportTranslationMode,
  type TranslatedParagraph,
} from './export-engine';
import { SqliteNovelRepository, type StoredNovelLibraryRow } from './novel-repository';
import { SchedulingService, type SchedulingServiceDependencies } from './scheduling';
import { SchedulingSummaryService } from './scheduling-summary';
import { NotificationService } from './notification-service';
import { AstrBotNotificationChannel } from './astrbot-notification';
import type { NotificationChannel } from './notification-channel';
import type { NotificationConfigInput } from '../contracts/notification';
import { OpdsCompilationService, type OpdsCompilationServiceDependencies } from './opds-compilation';
import { SpiderRunner } from './spider-runner';
import {
  BrowserCaptureService,
  BrowserTransportError,
  type BrowserCaptureAudit,
  type BrowserCaptureControl,
  type BrowserCapturePairing,
} from './browser-capture';
import {
  BrowserTransportSpiderAdapter,
  type BrowserTransportSpiderFactory,
} from './browser-transport-spider';
import {
  type ChapterIndexEntry,
  toError,
  type CrawlNovelOptions,
  type NovelMetadata,
  type ResolvedChapterState,
  type SpiderAdapter,
  type SpiderRunFailure,
  type StoredNovelSnapshot,
} from './spider';

export interface SpiderSourceDescriptor {
  sourceId: string;
  label: string;
  description: string;
  defaultNovelId: string;
  transports: Array<'direct' | 'browser'>;
}

export interface SpiderRegistryEntry {
  descriptor: SpiderSourceDescriptor;
  spider: SpiderAdapter;
  createBrowserSpider?: BrowserTransportSpiderFactory;
}

export interface PreviewNovelInput {
  sourceId: string;
  novelId: string;
  kind?: CrawlTaskKind;
}

export interface TaskExecutionInput extends PreviewNovelInput {
  chapterIds?: string[];
  forceRefetch?: boolean;
  chapterConcurrency?: number;
  chapterRetryCount?: number;
}

export type CrawlTaskKind = 'direct' | 'browser';
export type CrawlTaskStatus = 'queued' | 'running' | 'paused' | 'waiting_user' | 'completed' | 'failed' | 'aborted';
const ACTIVE_CRAWL_TASK_STATUSES: ReadonlySet<CrawlTaskStatus> = new Set(['queued', 'running', 'paused', 'waiting_user']);

export interface CrawlTaskProgress {
  catalogChapters: number;
  queuedChapters: number;
  completedChapters: number;
  failedChapters: number;
  percent: number;
}

export interface CrawlTaskSnapshot {
  id: string;
  sourceId: string;
  novelId: string;
  kind: CrawlTaskKind;
  status: CrawlTaskStatus;
  runId: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  errorMessage: string | null;
  options: Required<TaskExecutionOptionsSnapshot>;
  progress: CrawlTaskProgress;
  metadata: NovelMetadata | null;
  chapters: ResolvedChapterState[];
  failures: SpiderRunFailure[];
  snapshotSummary: SnapshotSummary | null;
  events: SpiderLogEvent[];
}

export interface PreviewNovelResult {
  source: SpiderSourceDescriptor;
  metadata: NovelMetadata;
  chapters: ResolvedChapterState[];
  snapshotSummary: SnapshotSummary | null;
  activeTask: CrawlTaskSnapshot | null;
}

export interface SnapshotSummary {
  downloadedChapters: number;
  failedChapters: number;
  indexedChapters: number;
  newChapters: number;
  updatedAt: string;
}

interface TaskExecutionOptionsSnapshot {
  chapterIds?: string[];
  chapterConcurrency?: number;
  chapterRetryCount?: number;
  forceRefetch?: boolean;
}

interface CrawlTaskState {
  id: string;
  sourceId: string;
  novelId: string;
  kind: CrawlTaskKind;
  status: CrawlTaskStatus;
  runId: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  errorMessage: string | null;
  options: Required<TaskExecutionOptionsSnapshot>;
  progress: CrawlTaskProgress;
  metadata: NovelMetadata | null;
  chapters: ResolvedChapterState[];
  failures: SpiderRunFailure[];
  snapshotSummary: SnapshotSummary | null;
  events: SpiderLogEvent[];
  listeners: Set<(event: ControlCenterStreamEvent) => void>;
}

export type ControlCenterStreamEvent =
  | {
      type: 'task_updated';
      task: CrawlTaskSnapshot;
    }
  | {
      type: 'task_log';
      taskId: string;
      event: SpiderLogEvent;
    };

export interface ControlCenterServiceOptions {
  ebookStoragePath?: string;
  notificationChannel?: NotificationChannel;
  notificationFetchImpl?: typeof fetch;
  databasePath?: string;
  repository?: SqliteNovelRepository;
  spiders?: SpiderRegistryEntry[];
  networkProxy?: NetworkProxyService;
  systemPreferences?: SystemPreferencesService;
  neo4jGraphStore?: Neo4jGraphStore;
  offlineAssetStoragePath?: string;
  exportStoragePath?: string;
  opdsArtifactsPath?: string;
  assetFetchImpl?: typeof fetch;
  browserCapture?: BrowserCaptureService;
}

const MAX_STORED_EVENTS = 200;
const MAX_STORED_TASKS = 100;

export class ControlCenterService {
  readonly #ebookRelatedRoots: string[];
  readonly #ebooks: EbookImportService;
  readonly #repository: SqliteNovelRepository;
  readonly #ownsRepository: boolean;
  readonly #networkProxy: NetworkProxyService;
  readonly #ownsNetworkProxy: boolean;
  readonly #systemPreferences: SystemPreferencesService;
  readonly #ownsSystemPreferences: boolean;
  readonly #registry: Map<string, SpiderRegistryEntry>;
  readonly #tasks = new Map<string, CrawlTaskState>();
  readonly #offlineLibrary: OfflineLibraryAssetService;
  readonly #exportEngine: LocalExportEngine;
  readonly #libraryIntelligence: LibraryIntelligenceService;
  readonly #translation: TranslationService;
  readonly #processing: LibraryProcessingService;
  readonly #termCorrection: TermCorrectionService;
  readonly #termExtraction: LibraryTermExtractionService;
  readonly #refinedTranslation: RefinedTranslationService;
  readonly #taskLogDispatcher: SpiderLogDispatcher;
  readonly #scheduling: SchedulingService;
  readonly #notifications: NotificationService;
  readonly #astrbot: AstrBotNotificationChannel;
  readonly #opdsCompilation: OpdsCompilationService;
  readonly #opdsArtifactsRoot: string;
  readonly #browserCapture: BrowserCaptureService;
  #browserTaskTail: Promise<void> = Promise.resolve();

  constructor(options: ControlCenterServiceOptions = {}) {
    const databasePath = options.databasePath ?? defaultDatabasePath();
    this.#ownsRepository = options.repository === undefined;
    this.#ownsNetworkProxy = options.networkProxy === undefined;
    this.#ownsSystemPreferences = options.systemPreferences === undefined;
    this.#repository = options.repository ?? new SqliteNovelRepository(databasePath);
    this.#ebooks = new EbookImportService(this.#repository, options.ebookStoragePath ?? path.resolve(process.cwd(), 'data', 'ebooks'));
    this.#ebookRelatedRoots = [
      options.offlineAssetStoragePath ?? path.resolve(process.cwd(), 'data', 'offline-assets'),
      options.opdsArtifactsPath ?? path.resolve(process.cwd(), 'data', 'opds-artifacts'),
      options.exportStoragePath ?? defaultExportStoragePath(),
    ];
    this.#networkProxy =
      options.networkProxy ?? new NetworkProxyService({ storageFilePath: defaultNetworkProxyConfigPath() });
    this.#systemPreferences =
      options.systemPreferences ?? new SystemPreferencesService({ storageFilePath: defaultSystemPreferencesPath() });
    this.#astrbot = new AstrBotNotificationChannel(options.notificationFetchImpl);
    this.#notifications = new NotificationService(this.#repository, this.#systemPreferences,
      new Map([['astrbot', options.notificationChannel ?? this.#astrbot]]));
    this.#browserCapture = options.browserCapture ?? new BrowserCaptureService({ store: this.#repository });
    this.#offlineLibrary = new OfflineLibraryAssetService({
      ebookAssetPath: (novelId, name) => this.#ebooks.assetPath(novelId, name),
      networkProxy: this.#networkProxy,
      ...(options.offlineAssetStoragePath ? { storageRoot: options.offlineAssetStoragePath } : {}),
      ...(options.assetFetchImpl ? { fetchImpl: options.assetFetchImpl } : {}),
    });
    this.#exportEngine = new LocalExportEngine({
      ...(options.exportStoragePath ? { outputRoot: options.exportStoragePath } : { outputRoot: defaultExportStoragePath() }),
      assetService: this.#offlineLibrary,
    });
    this.#libraryIntelligence = new LibraryIntelligenceService({
      repository: this.#repository,
      preferences: this.#systemPreferences,
      ...(options.neo4jGraphStore ? { neo4jGraphStore: options.neo4jGraphStore } : {}),
    });
    this.#translation = new TranslationService(this.#repository, this.#systemPreferences);
    this.#termExtraction = new LibraryTermExtractionService(this.#repository, this.#systemPreferences);
    this.#termExtraction.recoverInterruptedRuns();
    this.#translation.recoverInterruptedTermTranslations();
    this.#processing = new LibraryProcessingService(this.#repository, this.#termExtraction, this.#translation);
    this.#processing.start();
    this.#termCorrection = new TermCorrectionService(this.#repository, this.#translation, this.#systemPreferences);
    this.#refinedTranslation = new RefinedTranslationService(this.#repository, this.#systemPreferences, this.#exportEngine);
    this.#refinedTranslation.recoverInterruptedTasks();
    this.#registry = new Map(
      (options.spiders ?? createDefaultSpiderRegistry(this.#networkProxy)).map((entry) => [entry.descriptor.sourceId, entry]),
    );

    this.#browserCapture.onTransportState((event) => {
      const task = this.#tasks.get(event.taskId);
      if (!task || task.kind !== 'browser') return;
      if (event.state === 'waiting_user') task.status = 'waiting_user';
      if (event.state === 'paused') task.status = 'paused';
      if (event.state === 'running' && (task.status === 'paused' || task.status === 'waiting_user')) task.status = 'running';
      if (event.state === 'aborted') task.status = 'aborted';
      if (event.state === 'failed') {
        task.status = 'failed';
        task.completedAt = new Date().toISOString();
        task.errorMessage = `transport_disconnected: ${event.message ?? 'Browser transport disconnected.'}`;
      }
      this.emitTaskUpdate(task);
    });

    this.restoreTaskHistory();

    this.#taskLogDispatcher = new SpiderLogDispatcher();
    const schedulingSummary = new SchedulingSummaryService(this.#repository, this.#systemPreferences);
    this.#scheduling = new SchedulingService({
      repository: this.#repository,
      preferences: this.#systemPreferences,
      spiderRegistry: [...this.#registry.values()],
      controlCenter: this,
      logger: this.#taskLogDispatcher,
      translation: this.#translation,
      summary: schedulingSummary,
      notifications: this.#notifications,
      processUpdate: (sourceId, novelId, chapterIds) => this.#processing.enqueue(sourceId, novelId, "scheduled", {}, chapterIds),
    });
    this.#scheduling.start();

    this.#opdsArtifactsRoot = options.opdsArtifactsPath ?? path.resolve(process.cwd(), 'data', 'opds-artifacts');

    this.#opdsCompilation = new OpdsCompilationService({
      repository: this.#repository,
      preferences: this.#systemPreferences,
      exportEngine: this.#exportEngine,
      logger: this.#taskLogDispatcher,
      ...(options.opdsArtifactsPath ? { artifactsRoot: options.opdsArtifactsPath } : {}),
    });
    this.#opdsCompilation.start();
  }

  close(): void {
    for (const task of this.#tasks.values()) {
      task.listeners.clear();
    }

    this.#processing.stop();
    this.#scheduling.stop();
    this.#notifications.close();
    this.#opdsCompilation.stop();

    if (this.#ownsRepository) {
      const agentStopped = this.#refinedTranslation.agent.shutdown();
      if (agentStopped) void agentStopped.then(() => this.#repository.close());
      else this.#repository.close();
    }

    if (this.#ownsNetworkProxy) {
      this.#networkProxy.close();
    }

    if (this.#ownsSystemPreferences) {
      // Reserved for future resources managed by the preference service.
    }
  }

  listSources(): SpiderSourceDescriptor[] {
    return [...this.#registry.values()].map((entry) => entry.descriptor);
  }

  getEbookImportService(): EbookImportService { return this.#ebooks; }

  private ebookMetadata(sourceId: string, novelId: string): Pick<LibraryNovelSummary, 'origin' | 'ebook'> {
    const entry = sourceId === 'manual' ? this.#repository.getEbookForNovel(novelId) : null;
    return entry ? { origin: 'imported', ebook: { id: entry.id, fileName: entry.fileName, format: entry.format, size: entry.size } } : {};
  }

  listLibraryNovels(query?: string): LibraryNovelSummary[] {
    const libraryNovels = this.#repository.listNovels().map((novel) => ({
      ...this.ebookMetadata(novel.sourceId, novel.metadata.novelId),
      sourceId: novel.sourceId,
      metadata: novel.metadata,
      updatedAt: novel.updatedAt,
      downloadedChapters: novel.downloadedChapters,
      failedChapters: novel.failedChapters,
      indexedChapters: novel.indexedChapters,
      latestDownloadedAt: novel.latestDownloadedAt,
      aliases: novel.aliases.map((alias) => ({
        id: alias.id,
        alias: alias.alias,
        createdAt: alias.createdAt,
        updatedAt: alias.updatedAt,
      })),
      readingProgress: novel.readingProgress
        ? {
            currentChapterId: novel.readingProgress.currentChapterId,
            currentChapterIndex: novel.readingProgress.currentChapterIndex,
            currentChapterTitle: null,
            currentUpdatedAt: novel.readingProgress.currentUpdatedAt,
            highestChapterId: novel.readingProgress.highestChapterId,
            highestChapterIndex: novel.readingProgress.highestChapterIndex,
            highestChapterTitle: null,
            highestUpdatedAt: novel.readingProgress.highestUpdatedAt,
          }
        : null,
      bookmarkCount: novel.bookmarkCount,
    }));

    if (!query?.trim()) {
      return libraryNovels;
    }

    return searchLibraryNovels(libraryNovels, query);
  }

  getLibraryNovel(sourceId: string, novelId: string): LibraryNovelDetail | null {
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);
    const detail = snapshot
      ? this.#offlineLibrary.buildNovelDetail(snapshot, {
          aliases: this.#repository.listNovelAliases(sourceId, novelId),
          readingProgress: this.#repository.getReadingProgress(sourceId, novelId),
          bookmarks: this.#repository.listBookmarks(sourceId, novelId),
        })
      : null;
    return detail ? {
      ...detail,
      ...this.ebookMetadata(sourceId, novelId),
      chapters: detail.chapters.map((chapter) => ({
        ...chapter,
        versionChangeCount: this.#repository.getChapterVersionChangeCount(sourceId, novelId, chapter.id),
      })),
    } : null;
  }

  getBrowserCaptureService(): BrowserCaptureService {
    return this.#browserCapture;
  }

  createBrowserPairingToken(): { token: string; expiresAt: string } {
    return this.#browserCapture.createPairingToken();
  }

  listBrowserPairings(): BrowserCapturePairing[] {
    return this.#browserCapture.listPairings();
  }

  revokeBrowserPairing(pairingId: string): boolean {
    return this.#browserCapture.revokePairing(pairingId);
  }

  getBrowserCaptureStatus() {
    return this.#browserCapture.getStatus();
  }

  listBrowserCaptureAudits(limit = 100): BrowserCaptureAudit[] {
    return this.#browserCapture.listAudits(limit);
  }

  controlBrowserTask(taskId: string, action: BrowserCaptureControl): CrawlTaskSnapshot | null {
    const task = this.#tasks.get(taskId);
    if (!task || task.kind !== 'browser') return null;
    if (task.status === 'queued') {
      if (action !== 'abort') return null;
      task.status = 'aborted';
      task.completedAt = new Date().toISOString();
      task.errorMessage = 'capture_aborted: Browser capture task was aborted before it started.';
      this.emitTaskUpdate(task);
      return serializeTask(task);
    }
    if (task.status !== 'running' && task.status !== 'waiting_user' && task.status !== 'paused') return null;
    this.#browserCapture.controlTask(taskId, action);
    return serializeTask(task);
  }

  getLibraryChapter(sourceId: string, novelId: string, chapterId: string): LibraryChapterDetail | null {
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);
    const detail = snapshot
      ? this.#offlineLibrary.buildChapterDetail(snapshot, chapterId, {
          aliases: this.#repository.listNovelAliases(sourceId, novelId),
          readingProgress: this.#repository.getReadingProgress(sourceId, novelId),
          bookmarks: this.#repository.listBookmarks(sourceId, novelId),
        })
      : null;
    return detail ? {
      ...detail,
      chapter: {
        ...detail.chapter,
        versionChangeCount: this.#repository.getChapterVersionChangeCount(sourceId, novelId, chapterId),
      },
    } : null;
  }

  createLibraryAlias(sourceId: string, novelId: string, alias: string): LibraryNovelAlias {
    const createdAlias = this.#repository.createNovelAlias(sourceId, novelId, alias);
    return {
      id: createdAlias.id,
      alias: createdAlias.alias,
      createdAt: createdAlias.createdAt,
      updatedAt: createdAlias.updatedAt,
    };
  }

  updateLibraryAlias(sourceId: string, novelId: string, aliasId: string, alias: string): LibraryNovelAlias | null {
    const updatedAlias = this.#repository.updateNovelAlias(sourceId, novelId, aliasId, alias);
    return updatedAlias
      ? {
          id: updatedAlias.id,
          alias: updatedAlias.alias,
          createdAt: updatedAlias.createdAt,
          updatedAt: updatedAlias.updatedAt,
        }
      : null;
  }

  deleteLibraryAlias(sourceId: string, novelId: string, aliasId: string): boolean {
    return this.#repository.deleteNovelAlias(sourceId, novelId, aliasId);
  }

  updateLibraryReadingProgress(sourceId: string, novelId: string, chapterId: string): LibraryReadingProgress | null {
    const progress = this.#repository.updateReadingProgress(sourceId, novelId, chapterId);
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);

    if (!progress || !snapshot) {
      return null;
    }

    return this.#offlineLibrary.buildNovelDetail(snapshot, {
      readingProgress: progress,
    }).readingProgress;
  }

  createLibraryBookmark(sourceId: string, novelId: string, chapterId: string, note: string): LibraryBookmark | null {
    const bookmark = this.#repository.createBookmark(sourceId, novelId, chapterId, note);
    return bookmark
      ? {
          id: bookmark.id,
          chapterId: bookmark.chapterId,
          chapterIndex: bookmark.chapterIndex,
          chapterTitle: bookmark.chapterTitle,
          volumeTitle: bookmark.volumeTitle,
          note: bookmark.note,
          createdAt: bookmark.createdAt,
          updatedAt: bookmark.updatedAt,
        }
      : null;
  }

  updateLibraryBookmark(sourceId: string, novelId: string, bookmarkId: string, note: string): LibraryBookmark | null {
    const bookmark = this.#repository.updateBookmark(sourceId, novelId, bookmarkId, note);
    return bookmark
      ? {
          id: bookmark.id,
          chapterId: bookmark.chapterId,
          chapterIndex: bookmark.chapterIndex,
          chapterTitle: bookmark.chapterTitle,
          volumeTitle: bookmark.volumeTitle,
          note: bookmark.note,
          createdAt: bookmark.createdAt,
          updatedAt: bookmark.updatedAt,
        }
      : null;
  }

  deleteLibraryBookmark(sourceId: string, novelId: string, bookmarkId: string): boolean {
    return this.#repository.deleteBookmark(sourceId, novelId, bookmarkId);
  }

  getLibraryReaderTypography(sourceId: string, novelId: string): ReaderTypographyResolved {
    const global = this.#systemPreferences.getReaderTypography().config;
    const overrideRow = this.#repository.getReaderTypographyOverride(sourceId, novelId);
    const override: import('./system-preferences').ReaderTypographyConfig | null = overrideRow
      ? {
          fontSize: overrideRow.fontSize,
          fontSizePreset: overrideRow.fontSizePreset as ReaderTypographyConfigInput['fontSizePreset'] ?? global.fontSizePreset,
          lineHeight: overrideRow.lineHeight,
          paragraphSpacing: overrideRow.paragraphSpacing,
          fontFamilyPreset: overrideRow.fontFamilyPreset as ReaderTypographyConfigInput['fontFamilyPreset'] ?? global.fontFamilyPreset,
          fontFamilyCustom: overrideRow.fontFamilyCustom,
        }
      : null;

    return resolveEffectiveReaderTypography(global, override);
  }

  updateLibraryReaderTypography(
    sourceId: string,
    novelId: string,
    input: import('./system-preferences').ReaderTypographyConfig,
  ): ReaderTypographyResolved | null {
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);
    if (!snapshot) {
      return null;
    }

    const global = this.#systemPreferences.getReaderTypography().config;
    this.#repository.saveReaderTypographyOverride({
      sourceId,
      novelId,
      fontSize: input.fontSize,
      fontSizePreset: input.fontSizePreset,
      lineHeight: input.lineHeight,
      paragraphSpacing: input.paragraphSpacing,
      fontFamilyPreset: input.fontFamilyPreset,
      fontFamilyCustom: input.fontFamilyCustom,
      updatedAt: new Date().toISOString(),
    });

    return resolveEffectiveReaderTypography(global, input);
  }

  deleteLibraryReaderTypography(sourceId: string, novelId: string): ReaderTypographyResolved | null {
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);
    if (!snapshot) {
      return null;
    }

    this.#repository.deleteReaderTypographyOverride(sourceId, novelId);
    const global = this.#systemPreferences.getReaderTypography().config;
    return resolveEffectiveReaderTypography(global, null);
  }

  async cacheLibraryChapterMedia(
    sourceId: string,
    novelId: string,
    chapterId: string,
    mediaId: string,
  ) {
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);

    if (!snapshot) {
      return null;
    }
    if (this.#repository.isBrowserCapturedNovel(sourceId, novelId)) {
      throw new Error('浏览器采集小说在 v1 中不支持缓存远端媒体。');
    }

    return this.#offlineLibrary.cacheMediaAsset(snapshot, chapterId, mediaId);
  }

  async cacheLibraryNovelMedia(sourceId: string, novelId: string) {
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);

    if (!snapshot) {
      return null;
    }
    if (this.#repository.isBrowserCapturedNovel(sourceId, novelId)) {
      throw new Error('浏览器采集小说在 v1 中不支持缓存远端媒体。');
    }

    return this.#offlineLibrary.cacheNovelMediaAssets(snapshot);
  }

  getLibraryMediaFilePath(
    sourceId: string,
    novelId: string,
    chapterId: string,
    mediaId: string,
  ): string | null {
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);

    if (!snapshot) {
      return null;
    }

    return this.#offlineLibrary.getCachedMediaFilePath(snapshot, chapterId, mediaId);
  }

  getLibraryActiveTask(sourceId: string, novelId: string): CrawlTaskSnapshot | null {
    return this.findActiveTask(sourceId, novelId);
  }

  /** 返回所有活跃任务的 novelKey 列表 */
  getActiveTaskNovelKeys(): Array<{ sourceId: string; novelId: string }> {
    const keys: Array<{ sourceId: string; novelId: string }> = [];
    for (const task of this.#tasks.values()) {
      if (isActiveCrawlTaskStatus(task.status)) {
        keys.push({ sourceId: task.sourceId, novelId: task.novelId });
      }
    }
    return keys;
  }

  /** 获取调度状态 */
  getSchedulingState(): SchedulingConfig {
    return this.#systemPreferences.getScheduling();
  }

  /** 更新调度策略并重载 */
  updateSchedulingState(input: SchedulingConfigInput): SchedulingConfig {
    const result = this.#systemPreferences.updateScheduling(input);
    this.#scheduling.reload();
    return result;
  }

  // ── 定时更新：单书调度状态（透传给 library 路由） ──

  getScheduledNovel(sourceId: string, novelId: string): StoredScheduledNovelRow | undefined {
    return this.#repository.getScheduledNovel(sourceId, novelId);
  }

  getNotificationConfig() { return this.#systemPreferences.getNotification(); }
  updateNotificationConfig(input: NotificationConfigInput) { return this.#systemPreferences.updateNotification(input); }
  listNotificationRecords() { return this.#repository.listNotifications(); }
  drainNotifications() { return this.#notifications.drain(); }
  testNotification(input: NotificationConfigInput) { return this.#notifications.test(this.#systemPreferences.resolveNotification(input)); }
  listNotificationTargets(input: NotificationConfigInput) { return this.#astrbot.listTargets(this.#systemPreferences.resolveNotification(input)); }

  upsertScheduledNovel(
    sourceId: string,
    novelId: string,
    enabled: boolean,
    autoTranslate?: boolean,
    autoSummarize?: boolean,
    summarizeModel?: LlmModelGatewayRoute | null,
    notifyOnUpdate?: boolean,
  ): void {
    this.#repository.upsertScheduledNovel(sourceId, novelId, enabled, autoTranslate, autoSummarize, summarizeModel, notifyOnUpdate);
  }

  getAllScheduledNovels(): StoredScheduledNovelRow[] {
    return this.#repository.getScheduledNovels();
  }

  bulkUpsertScheduledNovels(entries: Array<{
    sourceId: string;
    novelId: string;
    enabled: boolean;
    autoTranslate?: boolean;
    autoSummarize?: boolean;
    notifyOnUpdate?: boolean;
    summarizeModel?: LlmModelGatewayRoute | null;
  }>): void {
    if (entries.some((entry) => entry.sourceId === 'manual')) {
      throw new Error('手动小说不能加入定时更新。');
    }
    this.#repository.bulkUpsertScheduledNovels(entries);
  }

  /** 获取上次完成的调度检查轮次 */
  getLatestCompletedCheckRun(): StoredScheduledCheckRunRow | undefined {
    return this.#repository.getLatestCompletedCheckRun();
  }

  listScheduledCheckRuns(limit: number, offset: number): Array<StoredScheduledCheckRunRow & { summaries: StoredScheduledSummaryRow[] }> {
    const runs = this.#repository.listScheduledCheckRuns(limit, offset);
    const summaries = this.#repository.listScheduledSummariesByRunIds(runs.map((run) => run.id));
    const summaryMap = new Map<string, StoredScheduledSummaryRow[]>();

    for (const summary of summaries) {
      const bucket = summaryMap.get(summary.runId) ?? [];
      bucket.push(summary);
      summaryMap.set(summary.runId, bucket);
    }

    return runs.map((run) => ({
      ...run,
      summaries: summaryMap.get(run.id) ?? [],
    }));
  }

  // ── OPDS 引擎 ──

  getOpdsState(): OpdsConfig {
    return this.#systemPreferences.getOpds();
  }

  updateOpdsState(input: OpdsConfigInput): OpdsConfig {
    const result = this.#systemPreferences.updateOpds(input);
    this.#opdsCompilation.reload();
    return result;
  }

  getOpdsNovel(sourceId: string, novelId: string): StoredOpdsNovelRow | undefined {
    return this.#repository.getOpdsNovel(sourceId, novelId);
  }

  updateOpdsNovelVisible(sourceId: string, novelId: string, visible: boolean): void {
    this.#repository.updateOpdsVisible(sourceId, novelId, visible);
  }

  listOpdsNovels(): StoredOpdsNovelRow[] {
    return this.#repository.listOpdsNovels();
  }

  bulkUpdateOpdsNovels(entries: Array<{ sourceId: string; novelId: string; visible: boolean }>): void {
    this.#repository.bulkUpdateOpdsVisible(entries);
  }

  listOpdsCompilationRuns(limit: number, offset: number): StoredOpdsCompilationRunRow[] {
    return this.#repository.listOpdsCompilationRuns(limit, offset);
  }

  getLatestCompletedOpdsCompilationRun(): StoredOpdsCompilationRunRow | undefined {
    return this.#repository.getLatestCompletedOpdsCompilationRun();
  }

  /** 列出所有 OPDS 可见书籍（含完整元数据，供 feed 构造） */
  listVisibleOpdsNovelsWithMetadata(): OpdsNovelFeedEntry[] {
    return this.#repository.listVisibleOpdsNovelsWithMetadata().map(novel => ({
      ...novel,
      ...this.ebookMetadata(novel.sourceId, novel.novelId),
      ...this.opdsOriginalLink(novel.sourceId, novel.novelId),
      aliases: this.#repository.listNovelAliases(novel.sourceId, novel.novelId),
    }));
  }

  /** 查询某书某版本制品文件信息 */
  private opdsOriginalLink(sourceId: string, novelId: string): Pick<OpdsNovelFeedEntry, 'originalFile'> {
    const entry = sourceId === 'manual' ? this.#repository.getEbookForNovel(novelId) : null;
    if (!entry || entry.purging || !fs.existsSync(this.#ebooks.originalPath(entry))) return {};
    return { originalFile: { href: `/opds/originals/${sourceId}/${novelId}`, type: entry.format === 'epub' ? 'application/epub+zip' : 'text/plain', title: `上传原件（${entry.format.toUpperCase()}）` } };
  }

  getOpdsOriginalFile(sourceId: string, novelId: string): { filePath: string; fileName: string; contentType: string } | null {
    if (!this.#repository.listVisibleOpdsNovelsWithMetadata().some(novel => novel.sourceId === sourceId && novel.novelId === novelId)) return null;
    const entry = sourceId === 'manual' ? this.#repository.getEbookForNovel(novelId) : null;
    if (!entry || entry.purging || !fs.existsSync(this.#ebooks.originalPath(entry))) return null;
    return { filePath: this.#ebooks.originalPath(entry), fileName: entry.fileName, contentType: entry.format === 'epub' ? 'application/epub+zip' : 'text/plain' };
  }

  getOpdsArtifactInfo(sourceId: string, novelId: string, fileName: string): { exists: boolean; filePath: string; size: number } {
    const allowedFileNames = ['original.epub', 'translated.epub', 'bilingual.epub'];
    if (!allowedFileNames.includes(fileName)) {
      return { exists: false, filePath: '', size: 0 };
    }
    const filePath = path.join(this.#opdsArtifactsRoot, sourceId, novelId, fileName);
    if (!fs.existsSync(filePath)) {
      return { exists: false, filePath, size: 0 };
    }
    const stat = fs.statSync(filePath);
    return { exists: true, filePath, size: stat.size };
  }

  /** 查询单本书的所有版本制品可用性 */
  getOpdsNovelArtifactAvailability(sourceId: string, novelId: string): { original: boolean; translated: boolean; bilingual: boolean } {
    return {
      original: this.getOpdsArtifactInfo(sourceId, novelId, 'original.epub').exists,
      translated: this.getOpdsArtifactInfo(sourceId, novelId, 'translated.epub').exists,
      bilingual: this.getOpdsArtifactInfo(sourceId, novelId, 'bilingual.epub').exists,
    };
  }

  /** 获取制品文件绝对路径（供路由 sendFile 使用） */
  getOpdsArtifactFilePath(sourceId: string, novelId: string, fileName: string): string | null {
    if (!this.#repository.listVisibleOpdsNovelsWithMetadata().some(novel => novel.sourceId === sourceId && novel.novelId === novelId)) return null;
    const info = this.getOpdsArtifactInfo(sourceId, novelId, fileName);
    return info.exists ? info.filePath : null;
  }

  /** 列出所有书库书籍（供调度 Modal 使用） */
  listLibraryNovelEntries(): Array<{ sourceId: string; novelId: string; title: string }> {
    return this.#repository.listNovels().filter((novel) => novel.sourceId !== 'manual').map((novel) => ({
      sourceId: novel.sourceId,
      novelId: novel.metadata.novelId,
      title: novel.metadata.title,
    }));
  }

  async exportLibraryNovel(
    sourceId: string,
    novelId: string,
    format: LibraryExportFormat,
    translationMode?: LibraryExportTranslationMode,
    sourceLang?: string,
    targetLang?: string,
  ): Promise<GeneratedLibraryExport | null> {
    const snapshot = this.#repository.getSnapshot(sourceId, novelId);

    if (!snapshot) {
      return null;
    }

    // 如果指定了翻译模式，从 SQLite 加载翻译数据
    if (translationMode && translationMode !== 'original' && sourceLang && targetLang) {
      const translatedParagraphsByChapterId = new Map<string, TranslatedParagraph[]>();
      const translatedVolumeTitles = new Map<string, string>();
      const translatedChapterTitles = new Map<string, string>();

      // 1. 加载小说元数据翻译（__novel_meta__ 单元）
      const metaTranslation = this.#repository.getChapterTranslation(sourceId, novelId, '__novel_meta__', sourceLang, targetLang);
      let translatedNovelTitle: string | null = null;
      let translatedDescriptionParagraphs: TranslatedParagraph[] | undefined;

      if (metaTranslation) {
        translatedNovelTitle = metaTranslation.translatedTitle;
        const metaParagraphs = this.#repository.listChapterTranslationParagraphs(sourceId, novelId, '__novel_meta__');
        if (metaParagraphs.length > 0) {
          translatedDescriptionParagraphs = metaParagraphs.map((p) => ({
            paragraphIndex: p.paragraphIndex,
            sourceText: p.sourceText,
            translatedText: p.translatedText,
            confidence: p.confidence,
          }));
        }
      }

      // 2. 加载各单元翻译
      for (const chapter of snapshot.chapters) {
        const translation = this.#repository.getChapterTranslation(sourceId, novelId, chapter.id, sourceLang, targetLang);
        if (translation && translation.translatedTitle) {
          translatedChapterTitles.set(chapter.id, translation.translatedTitle);
        }

        // 正文段落（仅真实章节有）
        const paragraphs = this.#repository.listChapterTranslationParagraphs(sourceId, novelId, chapter.id);
        if (paragraphs.length > 0) {
          translatedParagraphsByChapterId.set(chapter.id, paragraphs.map((p) => ({
            paragraphIndex: p.paragraphIndex,
            sourceText: p.sourceText,
            translatedText: p.translatedText,
            confidence: p.confidence,
          })));
        }
      }

      // 3. 加载卷标题翻译（__volume_{N}__ 单元）
      let volumeIndex = 0;
      let lastVolumeRaw = '';
      for (const chapter of snapshot.chapters) {
        const volumeRaw = chapter.volumeTitle?.trim() || '';
        if (volumeRaw && volumeRaw !== lastVolumeRaw) {
          volumeIndex++;
          lastVolumeRaw = volumeRaw;
          const volTranslation = this.#repository.getChapterTranslation(sourceId, novelId, `__volume_${volumeIndex}__`, sourceLang, targetLang);
          if (volTranslation && volTranslation.translatedTitle) {
            translatedVolumeTitles.set(volumeRaw, volTranslation.translatedTitle);
          }
        }
      }

      return this.#exportEngine.generate(snapshot, format, {
        mode: translationMode,
        translatedParagraphsByChapterId,
        translatedNovelTitle,
        translatedDescriptionParagraphs,
        translatedVolumeTitles,
        translatedChapterTitles,
      });
    }

    return this.#exportEngine.generate(snapshot, format);
  }

  getLibraryKnowledgeGraph(sourceId: string, novelId: string): LibraryKnowledgeGraphState | null {
    return this.#libraryIntelligence.getNovelKnowledgeGraph(sourceId, novelId);
  }

  updateLibraryKnowledgeGraphProfile(
    sourceId: string,
    novelId: string,
    input: LibraryKnowledgeGraphProfileInput,
  ): LibraryKnowledgeGraphProfile | null {
    return this.#libraryIntelligence.updateNovelKnowledgeGraphProfile(sourceId, novelId, input);
  }

  buildLibraryKnowledgeGraph(
    sourceId: string,
    novelId: string,
    options?: { mode?: KnowledgeGraphBuildMode },
  ): LibraryKnowledgeGraphBuild | null {
    return this.#libraryIntelligence.startNovelKnowledgeGraphBuild(sourceId, novelId, options);
  }

  pauseLibraryKnowledgeGraph(sourceId: string, novelId: string): LibraryKnowledgeGraphBuild | null {
    return this.#libraryIntelligence.pauseNovelKnowledgeGraphBuild(sourceId, novelId);
  }

  resumeLibraryKnowledgeGraph(sourceId: string, novelId: string): LibraryKnowledgeGraphBuild | null {
    return this.#libraryIntelligence.resumeNovelKnowledgeGraphBuild(sourceId, novelId);
  }

  clearLibraryKnowledgeGraph(sourceId: string, novelId: string): Promise<LibraryKnowledgeGraphState | null> {
    return this.#libraryIntelligence.clearNovelKnowledgeGraph(sourceId, novelId);
  }

  retryFailedKnowledgeGraphChunks(
    sourceId: string,
    novelId: string,
    options?: {
      modelOverrides?: Array<{ providerId: string; modelId: string }>;
    },
  ): Promise<{
    retriedCount: number;
    successCount: number;
    stillFailedCount: number;
  } | null> {
    return this.#libraryIntelligence.retryFailedKnowledgeGraphChunks(sourceId, novelId, options);
  }

  syncLibraryKnowledgeGraphToNeo4j(
    sourceId: string,
    novelId: string,
  ): Promise<{ synced: boolean; message: string; entityCount: number; relationCount: number }> {
    return this.#libraryIntelligence.syncNovelKnowledgeGraphToNeo4j(sourceId, novelId);
  }

  askLibraryAssistant(input: AskLibraryAssistantInput): Promise<LibraryAssistantResponse> {
    return this.#libraryIntelligence.askLibraryAssistant(input);
  }

  // ── 翻译 ──

  getLibraryTranslationProfile(sourceId: string, novelId: string): TranslationProfile | null {
    return this.#translation.getTranslationProfile(sourceId, novelId);
  }

  updateLibraryTranslationProfile(sourceId: string, novelId: string, input: TranslationProfileInput): TranslationProfile | null {
    return this.#translation.updateTranslationProfile(sourceId, novelId, input);
  }

  getLibraryTranslationBuild(sourceId: string, novelId: string): TranslationBuild | null {
    return this.#translation.getTranslationBuild(sourceId, novelId);
  }

  getLibraryTranslationUnits(sourceId: string, novelId: string) {
    return this.#translation.getTranslationUnitStatuses(sourceId, novelId);
  }

  getLibraryTranslationChapter(
    sourceId: string,
    novelId: string,
    chapterId: string,
    sourceLang: string,
    targetLang: string,
  ): TranslationChapterDetail | null {
    return this.#translation.getChapterTranslationDetail(sourceId, novelId, chapterId, sourceLang, targetLang);
  }

  listLibraryTermCorrections(sourceId: string, novelId: string) { return this.#termCorrection.list(sourceId, novelId); }
  previewLibraryTermCorrection(sourceId: string, novelId: string, changeId: string, chapterIds?: string[]) { return this.#termCorrection.preview(sourceId, novelId, changeId, chapterIds); }
  suggestLibraryTermCorrection(sourceId: string, novelId: string, id: string, targetId: string) { return this.#termCorrection.suggest(sourceId, novelId, id, targetId); }
  applyLibraryTermCorrection(sourceId: string, novelId: string, id: string, targetIds: string[], undo = false) { return this.#termCorrection.apply(sourceId, novelId, id, targetIds, undo); }

  getLibraryProcessing(sourceId: string, novelId: string) {
    const chapters = this.#repository.getSnapshot(sourceId, novelId)?.chapters ?? [];
    const extraction = this.#termExtraction.getRun(sourceId, novelId);
    const terms = this.#translation.getTermTranslation(sourceId, novelId);
    const build = this.#translation.getTranslationBuild(sourceId, novelId);
    const jobs = this.#repository.listProcessingJobs(sourceId, novelId).map((job): import('../contracts/library-processing').ProcessingJobView => {
      let progress: { percent: number; message: string } | undefined;
      if (job.stage === 'extraction' && extraction?.id === job.extractionRunId) progress = { percent: extraction.totalBatches ? extraction.completedBatches / extraction.totalBatches * 100 : 0, message: `已完成 ${extraction.completedBatches}/${extraction.totalBatches} 批，新增 ${extraction.added} 条候选` };
      if (job.stage === 'terms' && terms?.id === job.termRunId) progress = { percent: terms.totalTerms ? terms.processedTerms / terms.totalTerms * 100 : 0, message: `已处理 ${terms.processedTerms}/${terms.totalTerms} 条术语` };
      if (job.stage === 'translation' && job.translationStartedAt && build?.startedAt === job.translationStartedAt) progress = { percent: build.progressPercent, message: `${build.message}；当前单元段落 ${build.currentChapterTranslatedParagraphs}/${build.currentChapterParagraphs}` };
      return { ...job, chapterTitles: Object.keys(job.chapterHashes).map((id) => chapters.find((chapter) => chapter.id === id)?.title ?? id), ...(progress ? { progress } : {}) };
    });
    return { ...this.#processing.settingsForEditing(sourceId, novelId), jobs };
  }
  updateLibraryProcessing(sourceId: string, novelId: string, input: unknown) { return this.#processing.configure(sourceId, novelId, input); }
  controlLibraryProcessing(sourceId: string, novelId: string, id: string, action: 'pause' | 'resume' | 'cancel') { return this.#processing.control(sourceId, novelId, id, action); }

  getLibraryTermExtraction(sourceId: string, novelId: string) { return this.#termExtraction.getRun(sourceId, novelId); }
  getLibraryTermTranslation(sourceId: string, novelId: string) { return this.#translation.getTermTranslation(sourceId, novelId); }
  startLibraryTermTranslation(sourceId: string, novelId: string) { return this.#translation.startTermTranslation(sourceId, novelId); }
  cancelLibraryTermTranslation(sourceId: string, novelId: string) { return this.#translation.cancelTermTranslation(sourceId, novelId); }
  startLibraryTermExtraction(sourceId: string, novelId: string, options: import("../contracts/chapter-processing").ExtractionOptions = {}) { return this.#termExtraction.start(sourceId, novelId, options); }
  cancelLibraryTermExtraction(sourceId: string, novelId: string) { return this.#termExtraction.cancel(sourceId, novelId); }
  bulkUpdateLibraryTermStatus(sourceId: string, novelId: string, termIds: string[], status: TranslationTermStatus) { return this.#translation.bulkUpdateTermStatus(sourceId, novelId, termIds, status); }

  listLibraryTranslationTerms(sourceId: string, novelId: string, status?: TranslationTermStatus): StoredTranslationTermRow[] {
    return this.#translation.listTerms(sourceId, novelId, status);
  }

  createLibraryTranslationTerm(sourceId: string, novelId: string, input: {
    sourceTerm: string;
    targetTerm?: string | null;
    entityType?: string | null;
    note?: string | null;
    priority?: number;
    status?: TranslationTermStatus;
  }): StoredTranslationTermRow {
    return this.#translation.createTerm(sourceId, novelId, input);
  }

  updateLibraryTranslationTerm(sourceId: string, novelId: string, termId: string, updates: {
    targetTerm?: string | null;
    entityType?: string | null;
    note?: string | null;
    priority?: number;
    status?: TranslationTermStatus;
  }): StoredTranslationTermRow | null {
    return this.#translation.updateTerm(sourceId, novelId, termId, updates);
  }

  deleteLibraryTranslationTerm(sourceId: string, novelId: string, termId: string): boolean {
    return this.#translation.deleteTerm(sourceId, novelId, termId);
  }

  listLibraryMissingTranslationTerms(sourceId: string, novelId: string): StoredTranslationTermRow[] {
    return this.#translation.listMissingTerms(sourceId, novelId);
  }

  /** 从知识图谱实体导入术语（仅原文名称，不修改不删除已有条目） */
  importGraphEntitiesToTerms(sourceId: string, novelId: string): { imported: number; updated: number; skipped: number } {
    const entities = this.#repository.listKnowledgeGraphEntities(sourceId, novelId);
    const result = this.#translation.batchImportTerms(
      sourceId,
      novelId,
      entities.map((e) => ({ sourceTerm: e.name, entityType: e.entityType })),
    );
    return { imported: result.created, updated: result.updated, skipped: result.skipped };
  }

  startLibraryTranslation(sourceId: string, novelId: string, modelOverride?: string, fromScratch?: boolean, chapterIds?: string[]): TranslationBuild {
    return this.#translation.startTranslation(sourceId, novelId, modelOverride, fromScratch, chapterIds);
  }

  cancelLibraryTranslation(sourceId: string, novelId: string): TranslationBuild | null {
    return this.#translation.cancelTranslation(sourceId, novelId);
  }

  isLibraryNovelTrashed(sourceId: string, novelId: string): boolean {
    return this.#repository.isNovelTrashed(sourceId, novelId);
  }

  listTrashedLibraryNovels() {
    return this.#repository.listTrashedNovels().map((novel) => ({
      purgeStatus: novel.purgeStatus,
      ...this.ebookMetadata(novel.sourceId, novel.metadata.novelId),
      sourceId: novel.sourceId, metadata: novel.metadata, updatedAt: novel.updatedAt,
      downloadedChapters: novel.downloadedChapters, failedChapters: novel.failedChapters, indexedChapters: novel.indexedChapters,
      latestDownloadedAt: novel.latestDownloadedAt, aliases: [], readingProgress: null, bookmarkCount: 0,
    }));
  }

  createManualLibraryNovel(title: string): LibraryNovelDetail {
    const snapshot = this.#repository.createManualNovel(title);
    return this.#offlineLibrary.buildNovelDetail(snapshot);
  }

  updateManualLibraryMetadata(novelId: string, input: { title: string; author: string; description: string; tags: string[] }): { changed: boolean; novel: LibraryNovelDetail } {
    const result = this.#repository.updateManualMetadata(novelId, input);
    return { changed: result.changed, novel: this.#offlineLibrary.buildNovelDetail(result.snapshot) };
  }

  saveManualLibraryChapter(novelId: string, input: { chapterId?: string; title: string; volumeTitle?: string | null; content: string }): { changed: boolean; chapter: LibraryChapterDetail } {
    const result = this.#repository.saveManualChapter(novelId, input);
    const chapter = this.getLibraryChapter('manual', novelId, result.chapter.id);
    if (!chapter) throw new Error('章节保存后无法读取。');
    return { changed: result.changed, chapter };
  }

  saveManualLibraryChapterWithAssets(novelId: string, input: { chapterId?: string; title: string; volumeTitle?: string | null; content: string }, assets: Array<{ id: string; mimeType: string; base64: string }>): { changed: boolean; chapter: LibraryChapterDetail } {
    const root = path.resolve(process.cwd(), 'data', 'manual-assets', novelId);
    const staging = path.join(root, `.staging-${crypto.randomUUID()}`);
    const written: Array<{ id: string; extension: string }> = [];
    const finalized: string[] = [];
    try {
      for (const asset of assets) {
        if (!/^[a-f0-9-]{36}$/i.test(asset.id) || !/^image\/(png|jpe?g|gif|webp|svg\+xml)$/i.test(asset.mimeType) || asset.base64.length > 14_000_000) throw new Error('图片素材格式无效或过大。');
        const buffer = Buffer.from(asset.base64, 'base64');
        if (!buffer.length || buffer.length > 10 * 1024 * 1024) throw new Error('图片素材为空或超过 10MB。');
        const extension = asset.mimeType.includes('png') ? '.png' : asset.mimeType.includes('jpeg') || asset.mimeType.includes('jpg') ? '.jpg' : asset.mimeType.includes('gif') ? '.gif' : asset.mimeType.includes('webp') ? '.webp' : '.svg';
        fs.mkdirSync(staging, { recursive: true }); fs.writeFileSync(path.join(staging, `${asset.id}${extension}`), buffer); written.push({ id: asset.id, extension });
      }
      fs.mkdirSync(root, { recursive: true });
      for (const asset of written) {
        const target = path.join(root, `${asset.id}${asset.extension}`);
        fs.renameSync(path.join(staging, `${asset.id}${asset.extension}`), target);
        finalized.push(target);
      }
      const result = this.saveManualLibraryChapter(novelId, input);
      if (!result.changed) finalized.forEach((filePath) => fs.rmSync(filePath, { force: true }));
      return result;
    } catch (error) {
      finalized.forEach((filePath) => fs.rmSync(filePath, { force: true }));
      throw error;
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }

  getManualLibraryAssetPath(novelId: string, assetId: string): string | null {
    if (!/^[a-f0-9-]{36}$/i.test(assetId)) return null;
    const root = path.resolve(process.cwd(), 'data', 'manual-assets', novelId);
    if (!fs.existsSync(root)) return null;
    const fileName = fs.readdirSync(root).find((entry) => entry.startsWith(`${assetId}.`));
    return fileName ? path.join(root, fileName) : null;
  }

  deleteManualLibraryChapter(novelId: string, chapterId: string): boolean {
    return this.#repository.deleteManualChapter(novelId, chapterId);
  }

  reorderManualLibraryChapters(novelId: string, chapterIds: string[]): void {
    this.#repository.reorderManualChapters(novelId, chapterIds);
  }

  listManualLibraryVolumes(novelId: string) { return this.#repository.listManualVolumes(novelId); }
  createManualLibraryVolume(novelId: string, title: string) { return this.#repository.createManualVolume(novelId, title); }
  renameManualLibraryVolume(novelId: string, title: string, nextTitle: string): void { this.#repository.renameManualVolume(novelId, title, nextTitle); }
  deleteManualLibraryVolume(novelId: string, title: string): number { return this.#repository.deleteManualVolume(novelId, title); }

  listLibraryMetadataVersions(sourceId: string, novelId: string) {
    return this.#repository.listMetadataVersions(sourceId, novelId);
  }

  listLibraryChapterVersions(sourceId: string, novelId: string, chapterId: string) {
    return this.#repository.listChapterVersions(sourceId, novelId, chapterId);
  }

  restoreLibraryMetadataVersion(sourceId: string, novelId: string, version: number): LibraryNovelDetail {
    return this.#offlineLibrary.buildNovelDetail(this.#repository.restoreMetadataVersion(sourceId, novelId, version));
  }

  restoreLibraryChapterVersion(sourceId: string, novelId: string, chapterId: string, version: number): LibraryChapterDetail {
    this.#repository.restoreChapterVersion(sourceId, novelId, chapterId, version);
    const result = this.getLibraryChapter(sourceId, novelId, chapterId);
    if (!result) throw new Error('章节版本还原后无法读取。');
    return result;
  }

  moveLibraryNovelToTrash(sourceId: string, novelId: string): boolean {
    this.#termExtraction.cancel(sourceId, novelId);
    this.#translation.cancelTermTranslation(sourceId, novelId);
    return this.#repository.moveNovelToTrash(sourceId, novelId);
  }

  restoreLibraryNovelFromTrash(sourceId: string, novelId: string): boolean {
    if (sourceId === 'manual' && this.#repository.getEbookForNovel(novelId)?.purging) throw new Error('该书永久清理尚未完成，请重试清理，不能恢复部分删除的数据。');
    return this.#repository.restoreNovelFromTrash(sourceId, novelId);
  }

  getLibraryNovelPurgeStatus(sourceId: string, novelId: string) {
    return this.#repository.getNovelPurgeStatus(sourceId, novelId);
  }

  purgeLibraryNovel(sourceId: string, novelId: string): boolean {
    if (sourceId === 'manual' && this.#repository.getEbookForNovel(novelId)) {
      const directories = this.#ebookRelatedRoots.map(root => path.join(root, 'manual', novelId));
      directories.push(path.resolve(process.cwd(), 'data', 'manual-assets', novelId));
      return this.#ebooks.purge(novelId, directories);
    }
    const purged = this.#repository.purgeNovel(sourceId, novelId);
    if (purged) {
      fs.rmSync(path.resolve(process.cwd(), 'data', 'offline-assets', sourceId, novelId), { recursive: true, force: true });
      fs.rmSync(path.resolve(process.cwd(), 'data', 'opds-artifacts', sourceId, novelId), { recursive: true, force: true });
      if (sourceId === 'manual') fs.rmSync(path.resolve(process.cwd(), 'data', 'manual-assets', novelId), { recursive: true, force: true });
    }
    return purged;
  }

  async previewLibraryMetadataSync(sourceId: string, novelId: string): Promise<{ current: NovelMetadata; remote: NovelMetadata; changedFields: Array<'title' | 'author' | 'description' | 'tags'> }> {
    if (sourceId === 'manual') throw new Error('手动小说不支持同步元数据。');
    const current = this.#repository.getSnapshot(sourceId, novelId)?.metadata;
    const spider = this.#registry.get(sourceId)?.spider;
    if (!current || !spider) throw new Error('小说或爬虫来源不存在。');
    const remote = await spider.fetchMetadata({ novelId });
    const changedFields = (['title', 'author', 'description', 'tags'] as const).filter((field) => field === 'tags'
      ? !areTagsEquivalent(current.tags, remote.tags)
      : current[field] !== remote[field]);
    return { current, remote, changedFields };
  }

  applyLibraryMetadataSync(sourceId: string, novelId: string, input: Partial<Pick<NovelMetadata, 'title' | 'author' | 'description' | 'tags'>>): LibraryNovelDetail | null {
    if (sourceId === 'manual') throw new Error('手动小说不支持同步元数据。');
    const current = this.#repository.getSnapshot(sourceId, novelId)?.metadata;
    if (!current) return null;
    this.#repository.saveMetadata(sourceId, { ...current, ...input, novelId, chapterCount: current.chapterCount, infoPageUrl: current.infoPageUrl });
    return this.getLibraryNovel(sourceId, novelId);
  }

  async refetchLibraryChapter(sourceId: string, novelId: string, chapterId: string): Promise<{ changed: boolean; chapter: LibraryChapterDetail }> {
    if (sourceId === 'manual') throw new Error('手动小说不支持重新抓取章节。');
    const stored = this.#repository.getChapter(sourceId, novelId, chapterId);
    const spider = this.#registry.get(sourceId)?.spider;
    if (!stored || !spider) throw new Error('章节或爬虫来源不存在。');
    const before = this.#processing.hashes(sourceId, novelId);
    const fetched = await spider.fetchChapter({ novelId }, { id: stored.id, index: stored.index, title: stored.title, ...(stored.volumeTitle ? { volumeTitle: stored.volumeTitle } : {}), url: stored.url });
    const result = this.#repository.replaceCrawledChapterIfChanged(sourceId, novelId, fetched);
    const chapter = this.getLibraryChapter(sourceId, novelId, chapterId);
    if (!chapter) throw new Error('章节更新后无法读取。');
    if (result.changed) this.#processing.enqueue(sourceId, novelId, 'refetch', before, [chapterId]);
    return { changed: result.changed, chapter };
  }

  // ── 精翻工作区（独立任务与快照） ──
  get refinedExternal() { return this.#refinedTranslation.external; }
  rotateExternalToken(taskId: string, replaceExisting = true) { return this.#repository.rotateExternalToken(taskId, replaceExisting); }
  externalTaskForToken(token: string) { return this.#repository.externalTaskForToken(token); }
  get refinedAgent() { return this.#refinedTranslation.agent; }
  createRefinedTranslationTask(sourceId: string, novelId: string, input: Parameters<RefinedTranslationService['createTask']>[2]) {
    return this.#refinedTranslation.createTask(sourceId, novelId, input);
  }
  listRefinedTranslationTasks(recycleBin = false, allowedTaskId?: string) { return this.#refinedTranslation.listTasks(recycleBin, allowedTaskId); }
  syncRefinedTranslationSource(taskId: string, input: Parameters<RefinedTranslationService['syncSource']>[1]) { return this.#refinedTranslation.syncSource(taskId, input); }
  updateRefinedTranslationTaskConfiguration(taskId: string, input: Parameters<RefinedTranslationService['updateTaskConfiguration']>[1]) { return this.#refinedTranslation.updateTaskConfiguration(taskId, input); }
  getRefinedTranslationTask(taskId: string) { return this.#refinedTranslation.getTaskDetail(taskId); }
  getRefinedTranslationChapter(taskId: string, chapterId: string) { return this.#refinedTranslation.getChapter(taskId, chapterId); }
  listRefinedTranslationTerms(taskId: string) { return this.#refinedTranslation.listTerms(taskId); }
  extractRefinedTranslationTerms(taskId: string) { return this.#refinedTranslation.extractGlossaryCandidates(taskId); }
  createRefinedTranslationTerm(taskId: string, input: Parameters<RefinedTranslationService['createTerm']>[1]) { return this.#refinedTranslation.createTerm(taskId, input); }
  updateRefinedTranslationTerm(taskId: string, termId: string, input: Parameters<RefinedTranslationService['updateTerm']>[2]) { return this.#refinedTranslation.updateTerm(taskId, termId, input); }
  deleteRefinedTranslationTerm(taskId: string, termId: string) { return this.#refinedTranslation.deleteTerm(taskId, termId); }
  deleteRefinedTranslationTerms(taskId: string, termIds: string[]) { return this.#refinedTranslation.deleteTerms(taskId, termIds); }
  bulkUpdateRefinedTranslationTerms(taskId: string, termIds: string[], status: 'confirmed' | 'excluded') { return this.#refinedTranslation.bulkUpdateTerms(taskId, termIds, status); }
  suggestRefinedTranslationGlossaryRevision(taskId: string, termId: string, feedback: string) { return this.#refinedTranslation.suggestGlossaryRevision(taskId, termId, feedback); }
  suggestRefinedTranslationSegmentRevision(taskId: string, chapterId: string, paragraphIndex: number, feedback: string) { return this.#refinedTranslation.suggestSegmentRevision(taskId, chapterId, paragraphIndex, feedback); }
  chatAboutRefinedTranslationChapter(taskId: string, chapterId: string, input: Parameters<RefinedTranslationService['chatAboutChapter']>[2]) { return this.#refinedTranslation.chatAboutChapter(taskId, chapterId, input); }
  applyRefinedTranslationChapterAgentEdits(taskId: string, chapterId: string, input: Parameters<RefinedTranslationService['applyChapterAgentEdits']>[2]) { return this.#refinedTranslation.applyChapterAgentEdits(taskId, chapterId, input); }
  reopenRefinedTranslationParagraph(taskId: string, chapterId: string, paragraphIndex: number, fromScratch = false) { return this.#refinedTranslation.reopenParagraph(taskId, chapterId, paragraphIndex, fromScratch); }
  writeRefinedTranslationSegment(taskId: string, chapterId: string, paragraphIndex: number, input: Parameters<RefinedTranslationService['writeSegment']>[3]) { return this.#refinedTranslation.writeSegment(taskId, chapterId, paragraphIndex, input); }
  updateRefinedTranslationChapterTitle(taskId: string, chapterId: string, translatedTitle: string | null) { return this.#refinedTranslation.updateChapterTitle(taskId, chapterId, translatedTitle); }
  listRefinedTranslationReviews(taskId: string, chapterId?: string) { return this.#refinedTranslation.listReviews(taskId, chapterId); }
  writeRefinedTranslationReview(taskId: string, input: Parameters<RefinedTranslationService['writeReview']>[1]) { return this.#refinedTranslation.writeReview(taskId, input); }
  resolveRefinedTranslationReview(taskId: string, reviewId: string, resolution: Parameters<RefinedTranslationService['resolveReview']>[2], resolutionNote?: Parameters<RefinedTranslationService['resolveReview']>[3]) { return this.#refinedTranslation.resolveReview(taskId, reviewId, resolution, resolutionNote); }
  retryRefinedTranslationFailedSegments(taskId: string, chapterId?: string, paragraphIndex?: number) { return this.#refinedTranslation.retryFailedSegments(taskId, chapterId, paragraphIndex); }
  advanceRefinedTranslationTask(taskId: string) { return this.#refinedTranslation.advance(taskId); }
  pauseRefinedTranslationTask(taskId: string) { return this.#refinedTranslation.pause(taskId); }
  resumeRefinedTranslationTask(taskId: string) { return this.#refinedTranslation.resume(taskId); }
  deleteRefinedTranslationTask(taskId: string) { return this.#refinedTranslation.markDeleted(taskId); }
  restoreRefinedTranslationTask(taskId: string) { return this.#refinedTranslation.restore(taskId); }
  getRefinedTranslationPurgeStatus(taskId: string) { return this.#refinedTranslation.getPurgeStatus(taskId); }
  purgeRefinedTranslationTask(taskId: string) { return this.#refinedTranslation.purge(taskId); }
  exportRefinedTranslationTask(taskId: string, format: LibraryExportFormat, mode: LibraryExportTranslationMode, includeIncomplete: boolean) { return this.#refinedTranslation.exportTask(taskId, format, mode, includeIncomplete); }
  subscribeToRefinedTranslationTask(taskId: string, listener: Parameters<RefinedTranslationService['subscribe']>[1]) { return this.#refinedTranslation.subscribe(taskId, listener); }

  getNetworkProxyState(): NetworkProxyState {
    return this.#networkProxy.getState();
  }

  updateNetworkProxy(input: NetworkProxyConfigInput): NetworkProxyState {
    this.#networkProxy.updateConfig(input);
    return this.#networkProxy.getState();
  }

  async validateNetworkProxy(targetUrl?: string): Promise<NetworkProxyState> {
    await this.#networkProxy.validate(targetUrl);
    return this.#networkProxy.getState();
  }

  getLlmPreferences(): LlmPreferencesState {
    return this.#systemPreferences.getLlmState();
  }

  updateLlmPreferences(inputs: LlmProviderConfigInput[]): LlmPreferencesState {
    return this.#systemPreferences.updateLlmProviders(inputs);
  }

  async discoverLlmProviderModels(input: LlmProviderConfigInput): Promise<LlmDiscoveredModel[]> {
    return this.#systemPreferences.discoverLlmProviderModels(input);
  }

  async validateLlmPreferenceModel(providerId: string, modelId: string): Promise<LlmPreferencesState> {
    return this.#systemPreferences.validateLlmModel(providerId, modelId);
  }

  getNeo4jPreferences(): Neo4jPreferencesState {
    return this.#systemPreferences.getNeo4jState();
  }

  updateNeo4jPreferences(input: Neo4jConfigInput): Neo4jPreferencesState {
    return this.#systemPreferences.updateNeo4j(input);
  }

  async validateNeo4jPreferences(): Promise<Neo4jPreferencesState> {
    return this.#systemPreferences.validateNeo4j();
  }

  getReaderTypography(): ReaderTypographyState {
    return this.#systemPreferences.getReaderTypography();
  }

  updateReaderTypography(input: ReaderTypographyConfigInput): ReaderTypographyState {
    return this.#systemPreferences.updateReaderTypography(input);
  }

  getTranslationPreferences(): TranslationPreferencesState {
    return this.#systemPreferences.getTranslationState();
  }

  updateTranslationPreferences(input: TranslationPreferencesInput): TranslationPreferencesState {
    return this.#systemPreferences.updateTranslationPreferences(input);
  }

  getModelGateway(): LlmModelGatewayConfig {
    return this.#systemPreferences.getModelGateway();
  }

  updateModelGateway(input: LlmModelGatewayConfig): LlmModelGatewayConfig {
    return this.#systemPreferences.updateModelGateway(input);
  }

  async previewNovel(input: PreviewNovelInput): Promise<PreviewNovelResult> {
    input = { ...input, ...resolveNovelTarget(input.sourceId, input.novelId) };
    const source = this.getSource(input.sourceId);
    const spider = this.getSpider(source, input.kind ?? 'direct', null, input.novelId);
    const previousSnapshot = this.#repository.getSnapshot(source.descriptor.sourceId, input.novelId);
    const metadata = await spider.fetchMetadata({ novelId: input.novelId });
    const chapterIndex = await spider.fetchChapterIndex({ novelId: input.novelId }, metadata);
    const chapters = resolveChapterStates(chapterIndex, previousSnapshot);

    return {
      source: source.descriptor,
      metadata,
      chapters,
      snapshotSummary: summarizeSnapshot(previousSnapshot, chapters),
      activeTask: this.findActiveTask(input.sourceId, input.novelId),
    };
  }

  createTask(input: TaskExecutionInput): CrawlTaskSnapshot {
    input = { ...input, ...resolveNovelTarget(input.sourceId, input.novelId) };
    const source = this.getSource(input.sourceId);
    const kind = input.kind ?? 'direct';
    if (kind === 'browser' && !source.createBrowserSpider) throw new Error(`Source ${input.sourceId} does not support browser transport.`);
    const task = createTaskState(source.descriptor.sourceId, input);
    this.#tasks.set(task.id, task);
    this.emitTaskUpdate(task);

    if (task.kind === 'browser') {
      this.#browserTaskTail = this.#browserTaskTail.then(() => this.runTask(task), () => this.runTask(task));
    } else {
      queueMicrotask(() => { void this.runTask(task); });
    }

    return serializeTask(task);
  }

  listTasks(limit = 20): CrawlTaskSnapshot[] {
    return [...this.#tasks.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, limit)
      .map((task) => serializeTask(task));
  }

  getTask(taskId: string): CrawlTaskSnapshot | null {
    const task = this.#tasks.get(taskId);
    return task ? serializeTask(task) : null;
  }

  subscribeToTask(
    taskId: string,
    listener: (event: ControlCenterStreamEvent) => void,
  ): (() => void) | null {
    const task = this.#tasks.get(taskId);

    if (!task) {
      return null;
    }

    task.listeners.add(listener);
    listener({
      type: 'task_updated',
      task: serializeTask(task),
    });

    return () => {
      task.listeners.delete(listener);
    };
  }

  private findActiveTask(sourceId: string, novelId: string): CrawlTaskSnapshot | null {
    const task = [...this.#tasks.values()]
      .filter((candidate) => candidate.sourceId === sourceId && candidate.novelId === novelId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .find((candidate) => isActiveCrawlTaskStatus(candidate.status));

    return task ? serializeTask(task) : null;
  }

  private async runTask(task: CrawlTaskState): Promise<void> {
    if (task.status === 'aborted') return;
    task.status = 'running';
    task.startedAt = new Date().toISOString();
    if (task.kind === 'browser') {
      this.#browserCapture.registerTaskScope(
        task.id,
        task.sourceId,
        task.novelId,
        task.options.chapterIds.length > 0 ? task.options.chapterIds : ['*'],
      );
      this.#repository.markNovelCaptureTransport(task.sourceId, task.novelId, 'browser');
    }
    this.emitTaskUpdate(task);

    const source = this.getSource(task.sourceId);
    const logAdapter: SpiderLogAdapter = {
      log: async (event) => {
        this.handleTaskLog(task, event);
      },
    };

    const runner = new SpiderRunner({
      spider: this.getSpider(source, task.kind, task.id, task.novelId),
      repository: this.#repository,
      logger: new SpiderLogDispatcher([logAdapter]),
    });

    const options: CrawlNovelOptions = {
      novelId: task.novelId,
      forceRefetch: task.options.forceRefetch,
      chapterConcurrency: task.kind === 'browser' ? 1 : task.options.chapterConcurrency,
      chapterRetryCount: task.options.chapterRetryCount,
      ...(task.options.chapterIds.length > 0 ? { chapterIds: task.options.chapterIds } : {}),
    };

    const beforeProcessing = this.#processing.hashes(task.sourceId, task.novelId);
    try {
      const result = await runner.crawlNovel(options);
      this.#repository.markNovelCaptureTransport(task.sourceId, task.novelId, task.kind);
      const currentSnapshot = this.#repository.getSnapshot(task.sourceId, task.novelId);

      this.#processing.enqueue(task.sourceId, task.novelId, 'capture', beforeProcessing, task.options.chapterIds.length ? task.options.chapterIds : undefined);
      task.status = 'completed';
      task.completedAt = new Date().toISOString();
      task.metadata = result.metadata;
      task.chapters = result.chapters;
      task.failures = result.failures;
      task.snapshotSummary = summarizeSnapshot(currentSnapshot, result.chapters);
      task.progress.catalogChapters = result.chapters.length;
      task.progress.percent = 100;
      if (task.kind === 'browser') this.#browserCapture.completeTaskAudit(task.id, 'succeeded', null);
      this.emitTaskUpdate(task);
    } catch (error) {
      task.status = error instanceof BrowserTransportError && error.code === 'capture_aborted' ? 'aborted' : 'failed';
      task.completedAt = new Date().toISOString();
      task.errorMessage = error instanceof BrowserTransportError
        ? `${error.code}: ${error.message}`
        : toError(error).message;
      if (task.kind === 'browser') {
        if (this.#repository.getSnapshot(task.sourceId, task.novelId)) {
          this.#repository.markNovelCaptureTransport(task.sourceId, task.novelId, 'browser');
        }
        this.#browserCapture.completeTaskAudit(
          task.id,
          task.status === 'aborted' ? 'aborted' : 'failed',
          task.errorMessage,
        );
      }
      this.emitTaskUpdate(task);
    }
    if (task.status === 'failed' || (task.status === 'completed' && task.failures.length > 0)) {
      this.#notifications.submit({
        id: `crawl:${task.id}`, kind: '采集结果', sourceId: task.sourceId, novelId: task.novelId,
        runId: task.id, title: task.metadata?.title ?? `${task.sourceId}/${task.novelId}`,
        summary: task.errorMessage ?? `成功 ${task.progress.completedChapters} 章，失败 ${task.failures.length} 章：${task.failures.slice(0, 3).map((failure) => failure.errorMessage).join('；')}`,
        occurredAt: task.completedAt ?? new Date().toISOString(), error: true,
      });
    }
  }

  private handleTaskLog(task: CrawlTaskState, event: SpiderLogEvent): void {
    task.runId = event.context.runId;
    task.events.push(event);

    if (task.events.length > MAX_STORED_EVENTS) {
      task.events.splice(0, task.events.length - MAX_STORED_EVENTS);
    }

    if (event.type === 'catalog_fetched') {
      const totalChapters = readNumericPayload(event.payload, 'totalChapters');
      if (totalChapters !== null) {
        task.progress.catalogChapters = totalChapters;
      }
    }

    if (event.type === 'chapter_started') {
      task.progress.queuedChapters += 1;
    }

    if (event.type === 'chapter_persisted') {
      task.progress.completedChapters += 1;
    }

    if (event.type === 'chapter_failed') {
      task.progress.failedChapters += 1;
    }

    task.progress.percent = calculateProgress(task.progress);

    for (const listener of task.listeners) {
      listener({
        type: 'task_log',
        taskId: task.id,
        event,
      });
    }

    this.emitTaskUpdate(task);
  }

  private emitTaskUpdate(task: CrawlTaskState): void {
    const snapshot = serializeTask(task);

    this.#repository.saveTaskSnapshot(snapshot, snapshot, MAX_STORED_TASKS);
    if (task.kind === 'browser' && task.startedAt !== null) {
      this.#browserCapture.broadcastTaskState(task.id, task.status, task.errorMessage ?? undefined);
    }

    for (const listener of task.listeners) {
      listener({
        type: 'task_updated',
        task: snapshot,
      });
    }
  }

  private getSource(sourceId: string): SpiderRegistryEntry {
    const source = this.#registry.get(sourceId);

    if (!source) {
      throw new Error(`Unsupported spider source: ${sourceId}`);
    }

    return source;
  }

  private getSpider(source: SpiderRegistryEntry, kind: CrawlTaskKind, taskId: string | null, novelId: string): SpiderAdapter {
    if (kind === 'direct') return source.spider;
    if (!source.createBrowserSpider) throw new Error(`Source ${source.descriptor.sourceId} does not support browser transport.`);
    return new BrowserTransportSpiderAdapter(this.#browserCapture, source.createBrowserSpider, {
      taskId,
      sourceId: source.descriptor.sourceId,
      novelId,
    });
  }

  private restoreTaskHistory(): void {
    const storedTasks = this.#repository.listTaskSnapshots(MAX_STORED_TASKS);

    if (storedTasks.length === 0) {
      this.bootstrapTaskHistoryFromLibrary();
      return;
    }

    for (const storedTask of storedTasks) {
      const snapshot = JSON.parse(storedTask.snapshotJson) as CrawlTaskSnapshot;
      const task = restoreTaskState(snapshot);
      this.#tasks.set(task.id, task);
    }
  }

  private bootstrapTaskHistoryFromLibrary(): void {
    const libraryNovels = this.#repository
      .listNovels()
      .filter((novel) => novel.downloadedChapters > 0 || novel.failedChapters > 0)
      .slice(0, MAX_STORED_TASKS);

    for (const novel of libraryNovels) {
      const task = createHistoricalTaskState(novel);
      this.#tasks.set(task.id, task);
      this.#repository.saveTaskSnapshot(serializeTask(task), serializeTask(task), MAX_STORED_TASKS);
    }
  }
}

export function createDefaultSpiderRegistry(networkProxy = new NetworkProxyService()): SpiderRegistryEntry[] {
  const fetchHtml = createProxyAwareHtmlFetcher({ proxyService: networkProxy });

  return [
    {
      descriptor: {
        sourceId: 'syosetu',
        label: '小説家になろう（全年龄）',
        description: '日本网文主站，适合全年龄作品。请输入作品编号，例如 n9669bk。',
        defaultNovelId: 'n9669bk',
        transports: ['direct', 'browser'],
      },
      spider: new SyosetuSpiderAdapter({ fetchHtml }),
      createBrowserSpider: (browserFetchHtml) => new SyosetuSpiderAdapter({ fetchHtml: browserFetchHtml }),
    },
    {
      descriptor: {
        sourceId: 'syosetu18',
        label: 'ノクターンノベルズ（成人向）',
        description: '成人向分站。请输入作品编号，例如 n1557gm。',
        defaultNovelId: 'n1557gm',
        transports: ['direct', 'browser'],
      },
      spider: new Syosetu18SpiderAdapter({ fetchHtml }),
      createBrowserSpider: (browserFetchHtml) => new Syosetu18SpiderAdapter({ fetchHtml: browserFetchHtml }),
    },
    {
      descriptor: {
        sourceId: 'kakuyomu',
        label: 'カクヨム',
        description: 'KADOKAWA 旗下的 Web 小说平台。请输入作品 ID（19 位数字），例如 822139839856110454。',
        defaultNovelId: '822139839856110454',
        transports: ['direct', 'browser'],
      },
      spider: new KakuyomuSpiderAdapter({ fetchHtml }),
      createBrowserSpider: (browserFetchHtml) => new KakuyomuSpiderAdapter({ fetchHtml: browserFetchHtml }),
    },
  ];
}

function createTaskState(sourceId: string, input: TaskExecutionInput): CrawlTaskState {
  const now = new Date().toISOString();

  return {
    id: crypto.randomUUID(),
    sourceId,
    novelId: input.novelId,
    kind: input.kind ?? 'direct',
    status: 'queued',
    runId: null,
    createdAt: now,
    startedAt: null,
    completedAt: null,
    errorMessage: null,
    options: {
      chapterIds: dedupeChapterIds(input.chapterIds),
      chapterConcurrency: input.chapterConcurrency ?? 4,
      chapterRetryCount: input.chapterRetryCount ?? 1,
      forceRefetch: input.forceRefetch ?? false,
    },
    progress: {
      catalogChapters: 0,
      queuedChapters: 0,
      completedChapters: 0,
      failedChapters: 0,
      percent: 0,
    },
    metadata: null,
    chapters: [],
    failures: [],
    snapshotSummary: null,
    events: [],
    listeners: new Set(),
  };
}

function createHistoricalTaskState(novel: StoredNovelLibraryRow): CrawlTaskState {
  const attemptedChapters = novel.downloadedChapters + novel.failedChapters;
  const timestamp = novel.latestDownloadedAt ?? novel.updatedAt;
  const snapshot: CrawlTaskSnapshot = {
    id: createHistoricalTaskId(novel),
    sourceId: novel.sourceId,
    novelId: novel.metadata.novelId,
    kind: 'direct',
    status: novel.failedChapters > 0 ? 'failed' : 'completed',
    runId: null,
    createdAt: timestamp,
    startedAt: timestamp,
    completedAt: timestamp,
    errorMessage: novel.failedChapters > 0 ? `历史记录包含 ${novel.failedChapters} 个失败章节。` : null,
    options: {
      chapterIds: [],
      chapterConcurrency: 4,
      chapterRetryCount: 1,
      forceRefetch: false,
    },
    progress: {
      catalogChapters: novel.metadata.chapterCount,
      queuedChapters: attemptedChapters,
      completedChapters: novel.downloadedChapters,
      failedChapters: novel.failedChapters,
      percent: attemptedChapters > 0 ? 100 : 0,
    },
    metadata: novel.metadata,
    chapters: [],
    failures: [],
    snapshotSummary: {
      downloadedChapters: novel.downloadedChapters,
      failedChapters: novel.failedChapters,
      indexedChapters: novel.indexedChapters,
      newChapters: 0,
      updatedAt: novel.updatedAt,
    },
    events: [],
  };

  return restoreTaskState(snapshot);
}

function createHistoricalTaskId(novel: StoredNovelLibraryRow): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${novel.sourceId}:${novel.metadata.novelId}:${novel.updatedAt}`)
    .digest('hex')
    .slice(0, 16);

  return `historic-${digest}`;
}

function resolveChapterStates(
  chapterIndex: ChapterIndexEntry[],
  previousSnapshot: StoredNovelSnapshot | null,
): ResolvedChapterState[] {
  const snapshotMap = new Map(previousSnapshot?.chapters.map((chapter) => [chapter.id, chapter]));

  return mapChapterIndex(chapterIndex).map((chapter) => {
    const storedChapter = snapshotMap.get(chapter.id);

    return {
      ...chapter,
      wasDownloaded: storedChapter?.status === 'downloaded',
      isNew: storedChapter === undefined,
      status: storedChapter?.status ?? 'indexed',
    } satisfies ResolvedChapterState;
  });
}

function mapChapterIndex(chapterIndex: ChapterIndexEntry[]): ChapterIndexEntry[] {
  return chapterIndex;
}

function summarizeSnapshot(
  snapshot: StoredNovelSnapshot | null,
  chapters: ResolvedChapterState[],
): SnapshotSummary | null {
  if (!snapshot) {
    return chapters.length > 0
      ? {
          downloadedChapters: 0,
          failedChapters: 0,
          indexedChapters: chapters.length,
          newChapters: chapters.filter((chapter) => chapter.isNew).length,
          updatedAt: '',
        }
      : null;
  }

  return {
    downloadedChapters: snapshot.chapters.filter((chapter) => chapter.status === 'downloaded').length,
    failedChapters: snapshot.chapters.filter((chapter) => chapter.status === 'failed').length,
    indexedChapters: snapshot.chapters.filter((chapter) => chapter.status === 'indexed').length,
    newChapters: chapters.filter((chapter) => chapter.isNew).length,
    updatedAt: snapshot.updatedAt,
  };
}

function calculateProgress(progress: CrawlTaskProgress): number {
  if (progress.queuedChapters === 0) {
    return progress.catalogChapters === 0 ? 0 : 5;
  }

  const settledChapters = progress.completedChapters + progress.failedChapters;
  return Math.min(100, Math.round((settledChapters / progress.queuedChapters) * 100));
}

function readNumericPayload(
  payload: SpiderLogEvent['payload'],
  key: string,
): number | null {
  if (!payload) {
    return null;
  }

  const value = payload[key];
  return typeof value === 'number' ? value : null;
}

function dedupeChapterIds(chapterIds: string[] | undefined): string[] {
  return chapterIds ? [...new Set(chapterIds.filter((chapterId) => chapterId.trim().length > 0))] : [];
}

function serializeTask(task: CrawlTaskState): CrawlTaskSnapshot {
  return {
    id: task.id,
    sourceId: task.sourceId,
    novelId: task.novelId,
    kind: task.kind,
    status: task.status,
    runId: task.runId,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    errorMessage: task.errorMessage,
    options: {
      chapterIds: [...task.options.chapterIds],
      chapterConcurrency: task.options.chapterConcurrency,
      chapterRetryCount: task.options.chapterRetryCount,
      forceRefetch: task.options.forceRefetch,
    },
    progress: {
      ...task.progress,
    },
    metadata: task.metadata,
    chapters: [...task.chapters],
    failures: [...task.failures],
    snapshotSummary: task.snapshotSummary,
    events: [...task.events],
  };
}

function restoreTaskState(snapshot: CrawlTaskSnapshot): CrawlTaskState {
  const wasInterrupted = isActiveCrawlTaskStatus(snapshot.status);
  const completedAt = wasInterrupted ? snapshot.completedAt ?? new Date().toISOString() : snapshot.completedAt;

  return {
    id: snapshot.id,
    sourceId: snapshot.sourceId,
    novelId: snapshot.novelId,
    kind: snapshot.kind ?? 'direct',
    status: wasInterrupted ? 'failed' : snapshot.status,
    runId: snapshot.runId,
    createdAt: snapshot.createdAt,
    startedAt: snapshot.startedAt,
    completedAt,
    errorMessage: wasInterrupted
      ? snapshot.errorMessage ?? '任务在服务重启后无法继续，已标记为中断。'
      : snapshot.errorMessage,
    options: {
      chapterIds: [...snapshot.options.chapterIds],
      chapterConcurrency: snapshot.options.chapterConcurrency,
      chapterRetryCount: snapshot.options.chapterRetryCount,
      forceRefetch: snapshot.options.forceRefetch,
    },
    progress: {
      ...snapshot.progress,
    },
    metadata: snapshot.metadata,
    chapters: [...snapshot.chapters],
    failures: [...snapshot.failures],
    snapshotSummary: snapshot.snapshotSummary,
    events: [...snapshot.events],
    listeners: new Set(),
  };
}

function defaultDatabasePath(): string {
  const databaseDir = path.resolve(process.cwd(), '.data');
  fs.mkdirSync(databaseDir, { recursive: true });
  return path.join(databaseDir, 'novels.db');
}

function defaultNetworkProxyConfigPath(): string {
  const dataDir = path.resolve(process.cwd(), '.data');
  fs.mkdirSync(dataDir, { recursive: true });
  return path.join(dataDir, 'network-proxy.json');
}

function defaultSystemPreferencesPath(): string {
  const dataDir = path.resolve(process.cwd(), '.data');
  fs.mkdirSync(dataDir, { recursive: true });
  return path.join(dataDir, 'system-preferences.json');
}

function isActiveCrawlTaskStatus(status: CrawlTaskStatus): boolean {
  return ACTIVE_CRAWL_TASK_STATUSES.has(status);
}

function areTagsEquivalent(left: string[], right: string[]): boolean {
  const normalize = (tags: string[]) => [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))]
    .sort((first, second) => first.localeCompare(second, 'zh-CN'));
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function defaultExportStoragePath(): string {
  const exportDir = path.resolve(process.cwd(), 'data', 'exports');
  fs.mkdirSync(exportDir, { recursive: true });
  return exportDir;
}

