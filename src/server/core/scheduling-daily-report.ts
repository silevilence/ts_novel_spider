import { DAILY_REPORT_KIND } from '../contracts/notification';
import type { SqliteNovelRepository, StoredScheduledCheckRunRow } from './novel-repository';
import type { NotificationService } from './notification-service';
import type { NotificationConfig } from '../contracts/notification';

const HOUR_MS = 3_600_000;

function summarize(runs: StoredScheduledCheckRunRow[]): string {
  if (!runs.length) return '当天没有结束的自动更新检查。';
  let checked = 0, updated = 0, skipped = 0, errored = 0;
  let discovered = 0, downloaded = 0, legacyRuns = 0;
  const books = new Map<string, string>();
  for (const run of runs) {
    checked += run.totalChecked;
    updated += run.newChaptersFound;
    skipped += run.skipped;
    errored += run.errored;
    if (!run.results) { legacyRuns++; continue; }
    for (const book of run.results) {
      if (!book.chapters.length) continue;
      books.set(`${book.sourceId}/${book.novelId}`, book.title);
      discovered += book.chapters.length;
      downloaded += book.chapters.filter((chapter) => chapter.downloaded).length;
    }
  }
  const lines = [
    `共 ${runs.length} 轮。按单书累计，检查成功 ${checked} 次（其中 ${updated} 次发现更新），跳过 ${skipped} 次，检查出错 ${errored} 次。`,
  ];
  if (legacyRuns < runs.length) {
    lines.push(`新章节：发现 ${discovered} 章，下载成功 ${downloaded} 章，未下载成功 ${discovered - downloaded} 章。`);
  }
  if (books.size) {
    const titles = [...books.values()].slice(0, 10).map((title) => `《${title}》`).join('、');
    lines.push(`有新章的作品：${titles}${books.size > 10 ? `等 ${books.size} 本` : ''}。`);
  }
  if (legacyRuns) lines.push(`${legacyRuns} 轮旧记录仅有检查统计，缺少章节明细。`);
  return lines.join('\n');
}

/** 北京时间 UTC+8，按轮次完成时间统计相邻两个零点之间的记录。 */
export function submitDailyReportIfDue(
  now: Date,
  config: NotificationConfig,
  repository: SqliteNovelRepository,
  notifications: Pick<NotificationService, 'submit'>,
): void {
  if (!config.enabled || !config.dailyReportEnabled) return;
  const beijingTime = new Date(now.getTime() + 8 * HOUR_MS).toISOString();
  if (beijingTime.slice(11, 16) < config.dailyReportTime) return;
  const today = beijingTime.slice(0, 10);
  const end = new Date(`${today}T00:00:00+08:00`);
  const start = new Date(end.getTime() - 24 * HOUR_MS);
  const reportDate = new Date(start.getTime() + 8 * HOUR_MS).toISOString().slice(0, 10);
  const id = `schedule-daily:${reportDate}`;
  if (repository.getNotification(id)) return;
  const runs = repository.listCompletedCheckRunsBetween(start.toISOString(), end.toISOString());
  notifications.submit({
    id, kind: DAILY_REPORT_KIND, sourceId: 'scheduler', novelId: '-', runId: reportDate,
    title: `${reportDate} 自动更新检查日报`, summary: summarize(runs),
    occurredAt: now.toISOString(), error: false,
  });
}
