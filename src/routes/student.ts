import { Router } from 'express';

import { notImplemented } from '../utils/notImplemented';

import type { Kysely } from 'kysely';
import type { Database } from '../db/types';
import { unbindStudent } from '../handlers/coach-students';
import { requireRole } from '../middleware/auth';
import { route } from './http';

export function studentRouter(db: Kysely<Database>): Router {
  const router = Router();

  router.post(
    '/unbind',
    requireRole('coached_student', 'self_train_student'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!(await unbindStudent(db, req.user.id))) {
        res.status(409).json({ error: 'NO_ACTIVE_BINDING' });
        return;
      }
      res.json({});
    }),
  );
  router.post('/sets', (_req, res) => {
    notImplemented(res, 'POST /student/sets');
  });

  return router;
}
