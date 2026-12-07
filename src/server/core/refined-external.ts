import { createHash } from 'node:crypto';
import { z } from 'zod';
import { checkTerms, editTerm, termTranslation, termBatch, segmentBatch, segmentUpdate, titleUpdate } from '../contracts/refined-external';
import type { SqliteNovelRepository, StoredRefinedTranslationSegmentRow, StoredRefinedTranslationTermRow } from './novel-repository';

export class ExternalTranslationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function version(...fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('base64url');
}

function segmentVersion(row: StoredRefinedTranslationSegmentRow) {
  return version(row.id, row.sourceText, row.translatedText, row.status, row.updatedAt);
}

function termVersion(row: StoredRefinedTranslationTermRow) {
  return version(row.id, row.sourceTerm, row.targetTerm, row.status, row.priority, row.suggestion, row.entityType, row.updatedAt);
}

export class ExternalTranslationService {
  constructor(private db: SqliteNovelRepository, private notify: (id: string, message: string) => void) {}

  private task(id: string) {
    const task = this.db.getRefinedTranslationTask(id);
    if (!task || task.deletedAt || task.executionMode !== 'external') throw new ExternalTranslationError(403, '需要有效的外部执行任务。');
    return task;
  }

  materials(id: string, chapterId?: string, pendingOnly = false) {
    const task = this.task(id);
    const volumes = this.db.externalVolumes(id);
    const chapters = this.db.listRefinedTranslationChapters(id).filter(chapter => !chapterId || chapter.chapterId === chapterId);
    if (chapterId && !chapters.length) throw new ExternalTranslationError(404, '章节不存在。');
    return {
      metadata: { source: task.sourceMetadata, translation: task.translatedMetadata, version: version(task.sourceMetadata, task.translatedMetadata) },
      volumes: [...new Set(chapters.flatMap(ch => ch.volumeTitle ? [ch.volumeTitle] : []))].map(source => ({
        source, translation: volumes.get(source) ?? null, version: version(source, volumes.get(source) ?? null),
      })),
      chapters: chapters.map(ch => ({
        chapterId: ch.chapterId, title: ch.title, translatedTitle: ch.translatedTitle, volumeTitle: ch.volumeTitle,
        version: version(ch.title, ch.translatedTitle),
        paragraphs: this.db.listRefinedTranslationSegments(id, ch.chapterId)
          .filter(row => !pendingOnly || row.status === 'pending' || row.status === 'failed')
          .map(row => ({ paragraphIndex: row.paragraphIndex, sourceText: row.sourceText, translatedText: row.translatedText,
            status: row.status, version: segmentVersion(row) })),
      })),
    };
  }

  submitSegments(id: string, input: z.infer<typeof segmentBatch>) {
    this.task(id);
    const result = this.db.withTranslationTransaction(() => {
      // JSON object key order can change when the same batch is retried by another client.
      const canonical = JSON.stringify(input.items, (_key, value: unknown) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, (value as Record<string, unknown>)[key]]))
          : value);
      const digest = createHash('sha256').update(canonical).digest('base64url');
      const receipt = this.db.getExternalReceipt(id, input.requestId);
      if (receipt) {
        if (receipt.digest !== digest && receipt.digest !== version(input.items)) throw new ExternalTranslationError(409, '请求 ID 已用于另一批内容。');
        return { results: JSON.parse(receipt.result_json) as unknown[], saved: 0 };
      }
      let saved = 0;
      const results = input.items.map((item, index) => {
        const parsed = segmentUpdate.safeParse(item);
        if (!parsed.success) return { index, status: 'invalid' };
        const { chapterId, paragraphIndex, version: expected, translatedText } = parsed.data;
        const row = this.db.getRefinedSegment(id, chapterId, paragraphIndex);
        const location = { index, chapterId, paragraphIndex };
        if (!row) return { ...location, status: 'missing' };
        if (segmentVersion(row) !== expected) return { ...location, status: 'conflict' };
        this.db.updateRefinedTranslationSegment(id, chapterId, paragraphIndex, translatedText, 'translated');
        saved++;
        return { ...location, status: 'saved' };
      });
      this.db.saveExternalReceipt(id, input.requestId, digest, results);
      return { results, saved };
    });
    if (result.saved) this.notify(id, '外部工具已提交 ' + result.saved + ' 段译文。');
    return { results: result.results };
  }

  submitTitle(id: string, input: z.infer<typeof titleUpdate>) {
    this.db.withTranslationTransaction(() => {
      const task = this.task(id);
      const check = (current: string) => {
        if (current !== input.version) throw new ExternalTranslationError(409, '材料已变化，请重新读取。');
      };
      switch (input.kind) {
        case 'metadata': {
          check(version(task.sourceMetadata, task.translatedMetadata));
          this.db.updateRefinedTranslationMetadata(id, { ...task.translatedMetadata, ...input.translation } as typeof task.translatedMetadata);
          break;
        }
        case 'chapter': {
          const chapter = this.db.getRefinedTranslationChapter(id, input.chapterId);
          if (!chapter) throw new ExternalTranslationError(404, '章节不存在。');
          check(version(chapter.title, chapter.translatedTitle));
          this.db.updateRefinedTranslationChapterTitle(id, input.chapterId, input.translation);
          break;
        }
        case 'volume': {
          if (!this.db.listRefinedTranslationChapters(id).some(ch => ch.volumeTitle === input.source)) throw new ExternalTranslationError(404, '卷不存在。');
          check(version(input.source, this.db.externalVolumes(id).get(input.source) ?? null));
          this.db.saveExternalVolume(id, input.source, input.translation);
          break;
        }
      }
    });
    this.notify(id, '外部工具已提交作品信息或标题译文。');
    return { status: 'saved' };
  }

  terms(id: string, missingOnly = false) {
    this.task(id);
    return this.db.listRefinedTranslationTerms(id)
      .filter(term => !missingOnly || (term.status === 'confirmed' && !term.targetTerm?.trim()))
      .map(term => ({ ...term, version: termVersion(term) }));
  }

  editTerm(id: string, termId: string, input: z.infer<typeof editTerm>) {
    this.task(id);
    const term = this.db.withTranslationTransaction(() => {
      const current = this.db.getRefinedTerm(id, termId);
      if (!current) throw new ExternalTranslationError(404, '术语不存在。');
      if (termVersion(current) !== input.version) throw new ExternalTranslationError(409, '术语已更新，请重新读取。');
      return this.db.updateRefinedTranslationTerm(id, termId, {
        ...(input.targetTerm !== undefined && { targetTerm: input.targetTerm }),
        ...(input.status && { status: input.status }),
        ...(input.entityType !== undefined && { entityType: input.entityType }),
        ...(input.suggestion !== undefined && { suggestion: input.suggestion }),
        ...(input.priority !== undefined && { priority: input.priority }),
      })!;
    });
    this.notify(id, '外部工具已更新术语。');
    return { ...term, version: termVersion(term) };
  }

  submitTerms(id: string, input: z.infer<typeof termBatch>) {
    this.task(id);
    const results = this.db.withTranslationTransaction(() => input.items.map((item, index) => {
      const parsed = termTranslation.safeParse(item);
      if (!parsed.success) return { index, status: 'invalid' };
      const { termId, version: expected, targetTerm } = parsed.data;
      const current = this.db.getRefinedTerm(id, termId);
      if (!current) return { index, termId, status: 'missing' };
      if (termVersion(current) !== expected) return { index, termId, status: 'conflict' };
      this.db.updateRefinedTranslationTerm(id, termId, { targetTerm });
      return { index, termId, status: 'saved' };
    }));
    if (results.some(row => row.status === 'saved')) this.notify(id, '外部工具已提交术语译名。');
    return { results };
  }

  checkTerms(id: string, input: z.infer<typeof checkTerms>) {
    this.task(id);
    const row = this.db.getRefinedSegment(id, input.chapterId, input.paragraphIndex);
    if (!row) throw new ExternalTranslationError(404, '段落不存在。');
    const translation = input.draft ?? row.translatedText ?? '';
    const matches = this.db.listRefinedTranslationTerms(id)
      .filter(term => term.status === 'confirmed' && row.sourceText.includes(term.sourceTerm))
      .map(({ id: termId, sourceTerm, targetTerm }) => ({
        termId, sourceTerm, targetTerm,
        result: !targetTerm?.trim() ? 'missing_translation' : translation.includes(targetTerm) ? 'found' : 'not_found',
      }));
    return { matches };
  }

  completion(id: string) {
    const { metadata, chapters, volumes } = this.materials(id);
    const issues: string[] = [];
    for (const field of ['title', 'author', 'description'] as const) {
      if (metadata.source[field].trim() && !metadata.translation[field]?.trim()) issues.push('缺少作品译文 · ' + field);
    }
    if (metadata.source.tags.length !== metadata.translation.tags.length) issues.push('作品标签缺译。');
    for (const volume of volumes) if (!volume.translation) issues.push('卷标题缺译 · ' + volume.source);
    for (const chapter of chapters) {
      if (!chapter.translatedTitle) issues.push('章节标题缺译 · ' + chapter.title);
      for (const p of chapter.paragraphs) {
        if (p.status !== 'skipped' && (p.status !== 'translated' || !p.translatedText?.trim())) issues.push(chapter.title + ' · 第 ' + (p.paragraphIndex + 1) + ' 段缺译');
      }
    }
    for (const term of this.db.listRefinedTranslationTerms(id)) {
      if (term.status === 'pending' || (term.status === 'confirmed' && !term.targetTerm?.trim())) issues.push('术语待处理 · ' + term.sourceTerm);
    }
    for (const review of this.db.listRefinedTranslationReviews(id)) if (!review.resolved) issues.push('审核意见待处理 · ' + review.id);
    return { complete: issues.length === 0, issues };
  }
}
