import express, { Router } from 'express';
import type { ControlCenterService } from '../core/control-center';

/** A separate listener exposes only the operations granted by a task token. */
export function createExternalTranslationApp(service: ControlCenterService) {
  const app = express();
  const router = Router();
  router.use(express.json({ limit: '8mb' }));
  router.use((req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    const taskId = token && service.externalTaskForToken(token);
    if (!taskId) return res.status(401).json({ message: '需要有效的任务令牌。' });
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
  app.use('/api/refined-translations', router);
  return app;
}
