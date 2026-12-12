import { Router } from 'express';
import { z } from 'zod';

import { notImplemented } from '../utils/notImplemented';

import type { Kysely } from 'kysely';
import type { Database } from '../db/types';
import { unbindStudent } from '../handlers/coach-students';
import { requireRole } from '../middleware/auth';
import { route, validationEnvelope } from './http';

const UnbindBody = z.object({ expected_binding_id: z.string().uuid().optional() }).strict();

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
      // express.json() gives us {} even when it skips a non-JSON payload.
      const hasPayload = Number(req.get('content-length')) > 0 || req.get('transfer-encoding');
      if (hasPayload && !req.is('application/json')) {
        res.status(415).json({ error: 'UNSUPPORTED_MEDIA_TYPE' });
        return;
      }
      const body = UnbindBody.safeParse(req.body);
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }
      const expectedId = body.data.expected_binding_id;
      if (!(await unbindStudent(db, req.user.id, expectedId))) {
        res.status(409).json({ error: expectedId ? 'BINDING_CHANGED' : 'NO_ACTIVE_BINDING' });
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
