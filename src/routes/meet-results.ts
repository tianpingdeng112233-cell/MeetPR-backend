import { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/types';
import {
  coachMeetList,
  getMeet,
  InvalidMeetFields,
  MeetAccessDenied,
  resolveMeetPrompt,
  saveMeet,
  studentMeetList,
} from '../handlers/meet-results';
import { requireRole } from '../middleware/auth';
import { route } from './http';
import { reconcileOneRmAfter, type OneRmAutoUpdate } from './one-rm-reconcile';
import { OneRmBodySchema } from './onboarding';
import { meetResultInput } from './meet-result-input';

const uuid = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());

export const meetErrors: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error instanceof SyntaxError && 'type' in error && error.type === 'entity.parse.failed') {
    res.status(422).json({ error: 'VALIDATION_FAILED', fields: ['body'] });
    return;
  }
  if (error instanceof MeetAccessDenied) {
    res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
    return;
  }
  const fields =
    error instanceof z.ZodError
      ? error.issues.map((issue) => issue.path.join('.') || 'body')
      : error instanceof InvalidMeetFields
        ? error.fields
        : null;
  if (!fields) {
    next(error);
    return;
  }
  res.status(422).json({ error: 'VALIDATION_FAILED', fields: [...new Set(fields)] });
};

function notFound(res: Response) {
  res.status(404).json({ error: 'MEET_RESULT_NOT_FOUND' });
}

export function studentMeetResultsRouter(db: Kysely<Database>, oneRm?: OneRmAutoUpdate) {
  const router = Router();
  router.use(requireRole('coached_student', 'self_train_student'));

  async function save(req: Request, res: Response) {
    if (!req.user) {
      res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
      return;
    }
    const id = uuid.safeParse(req.params.id);
    if (req.method === 'PUT' && !id.success) {
      notFound(res);
      return;
    }
    const body: unknown =
      req.method === 'PUT' && req.body && typeof req.body === 'object'
        ? { ...req.body, from_target: false }
        : req.body;
    const result = await saveMeet(
      db,
      req.user.id,
      meetResultInput.parse(body),
      id.data,
      oneRm?.autoUpdate,
    );
    if (!result) {
      notFound(res);
      return;
    }
    // Spec 107: the coach is told afterwards, never asked.
    await reconcileOneRmAfter(db, oneRm, req, req.user.id);
    res.status(id.success ? 200 : 201).json(result);
  }
  router.get(
    '/',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      res.json(await studentMeetList(db, req.user.id));
    }),
  );
  router.get(
    '/:id',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const id = uuid.safeParse(req.params.id);
      const result = id.success ? await getMeet(db, req.user.id, id.data) : null;
      if (!result) {
        notFound(res);
        return;
      }
      res.json(result);
    }),
  );
  router.post('/', route(save));
  router.put('/:id', route(save));
  return router;
}

const promptDecision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('adopt'), one_rm: OneRmBodySchema }),
  z.object({ action: z.literal('dismiss') }),
]);

export function coachMeetResultsRouter(db: Kysely<Database>, oneRm?: OneRmAutoUpdate) {
  const router = Router({ mergeParams: true });
  router.use(requireRole('coach'));
  router.get(
    '/',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const student = uuid.safeParse(req.params.id);
      if (!student.success) {
        notFound(res);
        return;
      }
      res.json(await coachMeetList(db, student.data, req.user.id));
    }),
  );
  router.post(
    '/:mid/one-rm-prompt',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const student = uuid.safeParse(req.params.id),
        mid = uuid.safeParse(req.params.mid);
      if (!student.success || !mid.success) {
        notFound(res);
        return;
      }
      const result = await resolveMeetPrompt(
        db,
        student.data,
        req.user.id,
        mid.data,
        promptDecision.parse(req.body),
        oneRm?.autoUpdate,
      );
      if (!result) {
        notFound(res);
        return;
      }
      await reconcileOneRmAfter(db, oneRm, req, student.data);
      res.json(result);
    }),
  );
  return router;
}
