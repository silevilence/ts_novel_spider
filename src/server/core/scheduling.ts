import crypto from 'node:crypto';
import CronExpressionParser from 'cron-parser';

import {
  SqliteNovelRepository,
  type StoredScheduledNovelRow,
} from './novel-repository';
import {
  SystemPreferencesService,
  type SchedulingConfig,
} from './system-preferences';
import { SpiderLogDispatcher } from './logging';
import { SpiderRunner } from './spider-runner';
import { SpiderHttpError, type ChapterIndexEntry, type StoredChapterRecord } from './spider';
import type { ControlCenterService, SpiderRegistryEntry } from './control-center';
import type { AutoTranslationReadiness, TranslationBuild } from './translation-service';
import type { AutoSummaryReadiness, SchedulingSummaryResult } from './scheduling-summary';
import type { NotificationEvent, ScheduledScanFailure } from '../contracts/notification';
import type { NotificationService } from './notification-service';
import type { SchedulingNovelResult } from '../contracts/scheduling-run';
import { submitDailyReportIfDue } from './scheduling-daily-report';

export interface SchedulingTranslationCoordinator {
  getAutoTranslationReadiness(sourceId: string, novelId: string): AutoTranslationReadiness;
  startTranslation(sourceId: string, novelId: string, modelOverride?: string, fromScratch?: boolean): TranslationBuild;
}

export interface SchedulingSummaryCoordinator {
  getAutoSummaryReadiness(novel: StoredScheduledNovelRow): AutoSummaryReadiness;
  summarizeNewChapters(input: {
    sourceId: string;
    novelId: string;
    novel: StoredScheduledNovelRow;
    chapters: StoredChapterRecord[];
  }): Promise<SchedulingSummaryResult>;
}

export interface SchedulingServiceDependencies {
  notifications?: Pick<NotificationService, 'submit'>;
  repository: SqliteNovelRepository;
  preferences: SystemPreferencesService;
  spiderRegistry: SpiderRegistryEntry[];
  controlCenter: Pick<ControlCenterService, 'getActiveTaskNovelKeys'>;
  logger: SpiderLogDispatcher;
  translation: SchedulingTranslationCoordinator;
  summary: SchedulingSummaryCoordinator;
  processUpdate?: (sourceId: string, novelId: string, chapterIds: string[]) => boolean;
}

const TICK_INTERVAL_MS = 60_000; // 每分钟 tick 一次
const MAX_SERVER_ERROR_SKIP_ROUNDS = 4;

export class SchedulingService {
  readonly #repository: SqliteNovelRepository;
  readonly #preferences: SystemPreferencesService;
  readonly #spiderRegistry: Map<string, SpiderRegistryEntry>;
  readonly #controlCenter: SchedulingServiceDependencies['controlCenter'];
  readonly #logger: SpiderLogDispatcher;
  readonly #translation: SchedulingTranslationCoordinator;
  readonly #summary: SchedulingSummaryCoordinator;
  readonly #processUpdate: SchedulingServiceDependencies["processUpdate"];
  readonly #notifications: SchedulingServiceDependencies['notifications'];

  #timer: ReturnType<typeof setInterval> | null = null;
  #nextTickAt: number | null = null;
  #running = false;

  constructor(deps: SchedulingServiceDependencies) {
    this.#repository = deps.repository;
    this.#preferences = deps.preferences;
    this.#spiderRegistry = new Map(
      deps.spiderRegistry.map((entry) => [entry.descriptor.sourceId, entry]),
    );
    this.#controlCenter = deps.controlCenter;
    this.#logger = deps.logger;
    this.#translation = deps.translation;
    this.#summary = deps.summary;
    this.#processUpdate = deps.processUpdate;
    this.#notifications = deps.notifications;
  }

  /** 服务启动时调用：恢复状态并启动定时器 */
  start(): void {
    this.#repository.recoverIncompleteCheckRuns();
    const config = this.#preferences.getScheduling();

    if (!config.enabled) {
      void this.#logger.dispatch({
        type: 'scheduling_round_started',
        level: 'info',
        message: '定时更新已禁用，调度器空闲。',
        context: { sourceId: 'scheduler', novelId: '-', runId: '-' },
        payload: {},
        timestamp: new Date().toISOString(),
      });
    }
    this.reload();
    this.#checkDailyReport();
  }

  /** 停止调度器 */
  stop(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** 重新加载策略（配置变更时调用） */
  reload(): void {
    const config = this.#preferences.getScheduling();
    this.stop();
    this.#nextTickAt = null;
    if (config.enabled) this.scheduleNextTick(config);
    if (config.enabled || this.#notifications) {
      this.#timer = setInterval(() => void this.#tick(), TICK_INTERVAL_MS);
      this.#timer.unref?.();
    }
  }

  #checkDailyReport(): void {
    if (!this.#notifications) return;
    try {
      submitDailyReportIfDue(new Date(), this.#preferences.getNotification(), this.#repository, this.#notifications);
    } catch {
      console.warn('[notification] 自动更新检查日报生成失败，下次调度时重试');
    }
  }

  /** 每分钟 tick：检查是否到触发时间 */
  #tick(): void {
    this.#checkDailyReport();
    if (this.#running) return;
    if (this.#nextTickAt === null) return;
    if (Date.now() < this.#nextTickAt) return;

    const config = this.#preferences.getScheduling();
    if (!config.enabled) return;

    this.#running = true;
    this.#runCheckAll(config)
      .finally(() => {
        this.#running = false;
        this.scheduleNextTick(config);
      });
  }

  /** 计算并设置下次触发时间 */
  scheduleNextTick(config: SchedulingConfig): void {
    this.#nextTickAt = calculateNextTriggerTime(config);
  }

  /** 执行一轮完整检查 */
  async #runCheckAll(config: SchedulingConfig): Promise<void> {
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    this.#repository.createScheduledCheckRun(runId, startedAt);

    await this.#logger.dispatch({
      type: 'scheduling_round_started',
      level: 'info',
      message: '定时更新轮次开始。',
      context: { sourceId: 'scheduler', novelId: '-', runId },
      payload: { mode: config.mode },
      timestamp: startedAt,
    });

    let totalChecked = 0;
    let newChaptersFound = 0;
    let skipped = 0;
    let errored = 0;
    const failures: ScheduledScanFailure[] = [];

    const enabledNovels = this.#repository.getEnabledScheduledNovels();
    const activeNovelKeys = this.#controlCenter.getActiveTaskNovelKeys();
    const activeKeySet = new Set(activeNovelKeys.map((k) => `${k.sourceId}:${k.novelId}`));

    for (const novel of enabledNovels) {
      const novelKey = `${novel.sourceId}:${novel.novelId}`;
      const detail: SchedulingNovelResult = {
        sourceId: novel.sourceId, novelId: novel.novelId,
        title: novel.title,
        result: 'skipped', message: '有活跃采集任务，本轮跳过',
        checkedAt: new Date().toISOString(), chapters: [],
      };

      if (novel.skipRoundsRemaining > 0 || activeKeySet.has(novelKey)) {
        skipped++;
        if (novel.skipRoundsRemaining > 0) {
          const remaining = novel.skipRoundsRemaining - 1;
          const nextCheck = remaining === 0 ? '下轮重试' : `之后再跳过 ${remaining} 轮重试`;
          detail.message = `连续 ${novel.consecutiveServerErrors} 次检查收到 HTTP 5xx，本轮跳过，${nextCheck}`;
          this.#repository.recordScheduledBackoffSkip(runId, detail);
        } else {
          this.#repository.appendScheduledCheckResult(runId, detail);
        }
        await this.#logger.dispatch({
          type: 'scheduling_novel_skipped',
          level: 'info',
          message: `跳过 ${novel.sourceId}/${novel.novelId}：${detail.message}。`,
          context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
          payload: {},
          timestamp: new Date().toISOString(),
        });
        continue;
      }

      const failure: ScheduledScanFailure = { description: '', notifyOnUpdate: false };
      try {
        await this.#checkSingleNovel(novel, runId, detail, failure);
        totalChecked++;
        const updated = this.#repository.getScheduledNovel(novel.sourceId, novel.novelId);
        if (updated?.lastCheckResult === 'new_chapters') {
          newChaptersFound++;
        }
      } catch (error) {
        errored++;
        // 目录检查完成后，下载或后续处理出错不应延长扫描间隔。
        const serverErrors = detail.result === 'skipped' && error instanceof SpiderHttpError
          && error.status >= 500 && error.status < 600 ? novel.consecutiveServerErrors + 1 : 0;
        const skipRounds = Math.min(MAX_SERVER_ERROR_SKIP_ROUNDS, Math.max(0, serverErrors - 1));
        let message = error instanceof Error ? error.message : String(error);
        if (skipRounds > 0) message += `；接下来跳过 ${skipRounds} 轮定时扫描`;
        detail.result = 'error';
        detail.message = message;
        failure.description = [failure.description, message || '检查失败'].filter(Boolean).join('；');
        this.#repository.updateScheduledNovelCheckResult(
          novel.sourceId, novel.novelId, 'error', message, serverErrors, skipRounds,
        );
        await this.#logger.dispatch({
          type: 'scheduling_novel_error',
          level: 'error',
          message: `检查失败 ${novel.sourceId}/${novel.novelId}: ${message}`,
          context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
          payload: { error: message },
          timestamp: new Date().toISOString(),
        });
      } finally {
        detail.checkedAt = new Date().toISOString();
        this.#repository.appendScheduledCheckResult(runId, detail);
      }
      if (failure.description) {
        failures.push({
          ...failure,
          description: `《${detail.title}》 (${novel.sourceId}/${novel.novelId})：${failure.description}`,
        });
      }
    }

    const completedAt = new Date().toISOString();
    this.#repository.completeScheduledCheckRun(
      runId, completedAt, totalChecked, newChaptersFound, skipped, errored,
    );
    if (failures.length) {
      this.#notify({
        id: `schedule-failures:${runId}`, kind: '定时扫描失败汇总', sourceId: 'scheduler', novelId: '-',
        runId, title: '定时扫描失败汇总', summary: '完整记录可在「定时更新 → 运行记录」查看。',
        occurredAt: completedAt, error: true, scanFailures: failures,
      });
    }

    await this.#logger.dispatch({
      type: 'scheduling_round_completed',
      level: 'info',
      message: `定时更新轮次完成：检查 ${totalChecked} 本，发现 ${newChaptersFound} 本更新，跳过 ${skipped} 本，出错 ${errored} 本。`,
      context: { sourceId: 'scheduler', novelId: '-', runId },
      payload: { totalChecked, newChaptersFound, skipped, errored },
      timestamp: completedAt,
    });
  }

  /** 检查单本书：拉目录 → 差分 → 触发下载 */
  async #checkSingleNovel(
    novel: StoredScheduledNovelRow,
    runId: string,
    detail: SchedulingNovelResult,
    failure: ScheduledScanFailure,
  ): Promise<void> {
    await this.#logger.dispatch({
      type: 'scheduling_novel_checking',
      level: 'info',
      message: `检查 ${novel.sourceId}/${novel.novelId}`,
      context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
      payload: {},
      timestamp: new Date().toISOString(),
    });

    const entry = this.#spiderRegistry.get(novel.sourceId);
    if (!entry) {
      throw new Error(`未找到数据源 ${novel.sourceId}`);
    }

    const spider = entry.spider;

    // 拉远端目录
    const metadata = await spider.fetchMetadata({ novelId: novel.novelId });
    detail.title = metadata.title;
    const remoteIndex = await spider.fetchChapterIndex({ novelId: novel.novelId }, metadata);

    // 取本地快照
    const localChapters = this.#repository.getChapterIndex(novel.sourceId, novel.novelId);
    const localIdSet = new Set(localChapters.map((c) => c.id));

    // 找新章节
    const newChapters = remoteIndex.filter((c: ChapterIndexEntry) => !localIdSet.has(c.id));

    if (newChapters.length === 0) {
      detail.result = 'up_to_date';
      detail.message = '已是最新';
      this.#repository.updateScheduledNovelCheckResult(
        novel.sourceId, novel.novelId, 'up_to_date', '已是最新',
      );
      await this.#logger.dispatch({
        type: 'scheduling_novel_checked',
        level: 'info',
        message: `${novel.sourceId}/${novel.novelId}：已是最新`,
        context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
        payload: { newChapterCount: 0 },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // 有新增：触发增量下载
    const newChapterIds = newChapters.map((c: ChapterIndexEntry) => c.id);
    detail.result = 'new_chapters';
    detail.chapters = newChapters.map((chapter) => ({ id: chapter.id, title: chapter.title, downloaded: false }));
    this.#repository.updateScheduledNovelCheckResult(
      novel.sourceId, novel.novelId, 'new_chapters',
      `发现 ${newChapters.length} 个新章节`,
    );

    await this.#logger.dispatch({
      type: 'scheduling_novel_checked',
      level: 'info',
      message: `${novel.sourceId}/${novel.novelId}：发现 ${newChapters.length} 个新章节`,
      context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
      payload: { newChapterCount: newChapters.length },
      timestamp: new Date().toISOString(),
    });

    // 使用 SpiderRunner 增量下载
    const runner = new SpiderRunner({
      spider,
      repository: this.#repository,
      logger: this.#logger,
    });

    await this.#logger.dispatch({
      type: 'scheduling_download_triggered',
      level: 'info',
      message: `触发增量下载 ${novel.sourceId}/${novel.novelId}：${newChapters.length} 章`,
      context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
      payload: { chapterCount: newChapters.length },
      timestamp: new Date().toISOString(),
    });

    let downloadError: Error | undefined;
    try {
      await runner.crawlNovel({ novelId: novel.novelId, chapterIds: newChapterIds, forceRefetch: false });
    } catch (error) { downloadError = error instanceof Error ? error : new Error(String(error)); }

    const storedChapters = newChapterIds.map((chapterId) => this.#repository.getChapter(novel.sourceId, novel.novelId, chapterId));
    const downloadedNewChapters = storedChapters
      .filter((chapter): chapter is StoredChapterRecord => Boolean(chapter && chapter.status === 'downloaded' && chapter.content));

    const failed = newChapters.length - downloadedNewChapters.length;
    const downloadedIds = new Set(downloadedNewChapters.map((chapter) => chapter.id));
    detail.chapters.forEach((chapter) => { chapter.downloaded = downloadedIds.has(chapter.id); });
    detail.message = `发现 ${newChapters.length} 章，下载成功 ${downloadedNewChapters.length} 章${failed ? `，失败 ${failed} 章` : ''}`;
    const current = this.#repository.getScheduledNovel(novel.sourceId, novel.novelId);
    const notifyOnUpdate = Boolean(current?.enabled && current.notifyOnUpdate);
    if (failed || downloadError) {
      failure.notifyOnUpdate = notifyOnUpdate;
      failure.description = `发现 ${newChapters.length} 章，成功下载 ${downloadedNewChapters.length} 章，失败 ${failed} 章`;
      for (const chapter of storedChapters) {
        if (chapter?.status === 'failed' && chapter.errorMessage) {
          failure.description += `\n  ${chapter.title}：${chapter.errorMessage}`;
        }
      }
      if (downloadError) throw downloadError;
    } else {
      this.#notify({
        id: `schedule-download:${runId}:${novel.sourceId}:${novel.novelId}`, kind: '定时更新下载结果',
        sourceId: novel.sourceId, novelId: novel.novelId, runId, title: metadata.title,
        summary: '本轮新章节下载完成',
        occurredAt: new Date().toISOString(), error: false,
        update: { discovered: newChapters.length, downloaded: downloadedNewChapters.length, failed, enabled: notifyOnUpdate },
      });
    }

    if (novel.autoSummarize) {
      const readiness = this.#summary.getAutoSummaryReadiness(novel);
      if (!readiness.ready) {
        await this.#logger.dispatch({
          type: 'scheduling_novel_skipped',
          level: 'warn',
          message: `跳过更新总结 ${novel.sourceId}/${novel.novelId}：${readiness.reason ?? '条件未满足。'}`,
          context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
          payload: { phase: 'auto_summary', reason: readiness.reason ?? null },
          timestamp: new Date().toISOString(),
        });
      } else if (downloadedNewChapters.length === 0) {
        await this.#logger.dispatch({
          type: 'scheduling_novel_skipped',
          level: 'warn',
          message: `跳过更新总结 ${novel.sourceId}/${novel.novelId}：没有可用的新章节正文。`,
          context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
          payload: { phase: 'auto_summary', chapterCount: 0 },
          timestamp: new Date().toISOString(),
        });
      } else {
        try {
          const summaryResult = await this.#summary.summarizeNewChapters({
            sourceId: novel.sourceId,
            novelId: novel.novelId,
            novel,
            chapters: downloadedNewChapters,
          });
          this.#repository.createScheduledSummary({
            runId,
            sourceId: novel.sourceId,
            novelId: novel.novelId,
            chapterIds: downloadedNewChapters.map((chapter) => chapter.id),
            summary: summaryResult.summary,
            providerId: summaryResult.providerId,
            modelId: summaryResult.modelId,
          });
          await this.#logger.dispatch({
            type: 'scheduling_novel_checked',
            level: 'info',
            message: `已生成更新总结 ${novel.sourceId}/${novel.novelId}`,
            context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
            payload: {
              phase: 'auto_summary',
              chapterCount: downloadedNewChapters.length,
              modelId: summaryResult.modelId,
            },
            timestamp: new Date().toISOString(),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await this.#logger.dispatch({
            type: 'scheduling_novel_error',
            level: 'warn',
            message: `更新总结生成失败 ${novel.sourceId}/${novel.novelId}：${message}`,
            context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
            payload: { phase: 'auto_summary', error: message },
            timestamp: new Date().toISOString(),
          });
        }
      }
    }

    if (this.#processUpdate?.(novel.sourceId, novel.novelId, downloadedNewChapters.map((chapter) => chapter.id))) return;

    if (!novel.autoTranslate) {
      return;
    }

    const readiness = this.#translation.getAutoTranslationReadiness(novel.sourceId, novel.novelId);
    if (!readiness.ready) {
      await this.#logger.dispatch({
        type: 'scheduling_novel_skipped',
        level: 'warn',
        message: `跳过自动翻译 ${novel.sourceId}/${novel.novelId}：${readiness.reason ?? '条件未满足。'}`,
        context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
        payload: { phase: 'auto_translate', reason: readiness.reason ?? null },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    try {
      this.#translation.startTranslation(novel.sourceId, novel.novelId);
      await this.#logger.dispatch({
        type: 'scheduling_novel_checked',
        level: 'info',
        message: `已自动触发翻译 ${novel.sourceId}/${novel.novelId}`,
        context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
        payload: { phase: 'auto_translate', chapterCount: newChapters.length },
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.#logger.dispatch({
        type: 'scheduling_novel_error',
        level: 'warn',
        message: `自动翻译启动失败 ${novel.sourceId}/${novel.novelId}：${message}`,
        context: { sourceId: novel.sourceId, novelId: novel.novelId, runId },
        payload: { phase: 'auto_translate', error: message },
        timestamp: new Date().toISOString(),
      });
    }
  }

  #notify(event: NotificationEvent): void {
    try { this.#notifications?.submit(event); }
    catch { console.warn('[notification] 调度通知入队失败；继续业务处理'); }
  }
}

// ── 工具函数 ──

export function calculateNextTriggerTime(config: SchedulingConfig): number {
  const now = Date.now();

  switch (config.mode) {
    case 'interval': {
      return now + config.intervalHours * 3600 * 1000;
    }

    case 'cron': {
      try {
        const interval = CronExpressionParser.parse(config.cronExpression, { currentDate: new Date(now) });
        return interval.next().getTime();
      } catch {
        // 表达式无效，回退到 24 小时
        return now + 24 * 3600 * 1000;
      }
    }

    case 'weekly': {
      return calculateNextWeeklyTime(config.weeklyDays, config.weeklyTime, now);
    }

    default: {
      return now + 6 * 3600 * 1000;
    }
  }
}

function calculateNextWeeklyTime(days: number[], time: string, from: number): number {
  if (days.length === 0) {
    return from + 7 * 24 * 3600 * 1000;
  }

    const parts = time.split(':');
  const hourStr = parts[0] ?? '00';
  const minuteStr = parts[1] ?? '00';
  const targetHour = parseInt(hourStr, 10);
  const targetMinute = parseInt(minuteStr, 10);

  const current = new Date(from);
  const currentDay = current.getDay();

  const sortedDays = [...days].sort((a, b) => a - b);

  for (let offset = 0; offset <= 7; offset++) {
    const checkDay = (currentDay + offset) % 7;
    if (sortedDays.includes(checkDay)) {
      const target = new Date(from);
      target.setDate(target.getDate() + offset);
      target.setHours(targetHour, targetMinute, 0, 0);

      if (offset === 0 && target.getTime() <= from) {
        continue;
      }

      return target.getTime();
    }
  }

  const fallback = new Date(from);
  fallback.setDate(fallback.getDate() + 1);
  fallback.setHours(targetHour, targetMinute, 0, 0);
  return fallback.getTime();
}
