import { guideHttpPath, serveExternalGuide } from '../refined-external-guide';
import { z } from 'zod';
import { checkTerms, createTerm, editTerm, termBatch, segmentBatch, titleUpdate } from '../contracts/refined-external';
import { ExternalTranslationError } from '../core/refined-external';
import { mountRefinedDeliveryRoutes } from './refined-translation';
import express, { Router, type ErrorRequestHandler } from 'express';
import type { ControlCenterService } from '../core/control-center';

/** A separate listener exposes only the operations granted by a task token. */
export function createExternalTranslationApp(service: ControlCenterService) {
  const app = express();
  const router = Router();
  router.get('/guide', serveExternalGuide);
  router.use((_req, res, next) => {
    res.links({ 'service-doc': guideHttpPath });
    next();
  });
  router.use(express.json({ limit: '8mb' }));
  router.use((req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    const taskId = token && service.externalTaskForToken(token);
    if (!taskId) return res.status(401).json({ message: '请在外部任务详情生成或复制有效令牌，再使用 Bearer 认证。' });
    res.locals.taskId = taskId;
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.get('/tasks', (req, res) => {
    const tasks = service.listRefinedTranslationTasks(false, res.locals.taskId);
    res.json({ tasks: tasks.filter(task => !req.query.executionMode || task.executionMode === req.query.executionMode) });
  });
  router.use('/tasks/:taskId', (req, res, next) => {
    if (req.params.taskId !== res.locals.taskId) return res.status(403).json({ message: '此令牌无权访问该任务。' });
    next();
  });
  router.get('/tasks/:taskId', (req, res) => res.json(service.getRefinedTranslationTask(req.params.taskId)));
  router.get('/tasks/:taskId/materials', (req, res) => {
    const { chapterId, pendingOnly } = z.object({ chapterId: z.string().min(1).optional(), pendingOnly: z.enum(['true', 'false']).optional() }).parse(req.query);
    res.json(service.refinedExternal.materials(req.params.taskId, chapterId, pendingOnly === 'true'));
  });
  router.post('/tasks/:taskId/segments', (req, res) => {
    res.json(service.refinedExternal.submitSegments(req.params.taskId, segmentBatch.parse(req.body)));
  });
  router.put('/tasks/:taskId/titles', (req, res) => {
    res.json(service.refinedExternal.submitTitle(req.params.taskId, titleUpdate.parse(req.body)));
  });
  router.get('/tasks/:taskId/completion', (req, res) => res.json(service.refinedExternal.completion(req.params.taskId)));
  router.get('/tasks/:taskId/terms', (req, res) => {
    res.json({ terms: service.refinedExternal.terms(req.params.taskId, req.query.missingOnly === 'true') });
  });
  router.post('/tasks/:taskId/terms', (req, res) => {
    const input = createTerm.parse(req.body);
    try {
      const term = service.createRefinedTranslationTerm(req.params.taskId, {
        sourceTerm: input.sourceTerm, targetTerm: input.targetTerm ?? null, priority: input.priority ?? 0,
        entityType: input.entityType ?? null, status: input.status ?? 'pending', suggestion: input.suggestion ?? null,
      });
      res.status(201).json({ term });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new ExternalTranslationError(409, '任务中已有此源术语。请用 list_terms 读取现有术语后编辑。');
      }
      throw error;
    }
  });
  router.put('/tasks/:taskId/terms/:termId', (req, res) => {
    res.json({ term: service.refinedExternal.editTerm(req.params.taskId, req.params.termId, editTerm.parse(req.body)) });
  });
  router.post('/tasks/:taskId/term-translations', (req, res) => {
    res.json(service.refinedExternal.submitTerms(req.params.taskId, termBatch.parse(req.body)));
  });
  router.post('/tasks/:taskId/term-check', (req, res) => {
    res.json(service.refinedExternal.checkTerms(req.params.taskId, checkTerms.parse(req.body)));
  });
  mountRefinedDeliveryRoutes(router, service);
  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof ExternalTranslationError) res.status(error.status).json({ message: error.message });
    else if (error instanceof z.ZodError) res.status(422).json({ message: '参数无效', issues: error.issues });
    else next(error);
  };
  router.use(handleError);
  app.use('/api/refined-translations', router);
  return app;
}
