import { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types';
import type { Logger } from '../logger';
import { changeMode, state } from '../handlers/self-train/state';
import { write, SelfTrainError } from '../handlers/self-train/profile';
import { listWorkouts, saveWorkout, deleteWorkout } from '../handlers/self-train/workouts';
import {
  mode,
  day,
  pr,
  uuid,
  workout,
  page,
  deletion,
  emptyBody,
} from '../handlers/self-train/schemas';
import { saveDay, deleteDay, savePr } from '../handlers/self-train/entries';

import { requireRole } from '../middleware/auth';
import { route, validationEnvelope } from './http';
import type { OneRmAutoUpdate } from './one-rm-reconcile';
import { rebaseOneRm } from '../handlers/training-one-rm';

function student(handler: (req: Request, res: Response, user: string) => Promise<void>) {
  return route(async (req, res) => {
    if (!req.user) throw new SelfTrainError(401, 'AUTH_INVALID_TOKEN');
    if (req.method !== 'PUT') emptyBody.parse(req.body);
    await handler(req, res, req.user.id.toLowerCase());
  });
}

const errors: ErrorRequestHandler = (err: unknown, _req, res, next) => {
  if (err instanceof z.ZodError) res.status(400).json(validationEnvelope(err));
  else if (err instanceof SelfTrainError)
    res.status(err.status).json({ error: err.message, current: err.current });
  else next(err);
};

export function selfTrainRouter({
  db,
  logger,
  oneRm,
}: {
  db: Kysely<Database>;
  logger: Logger;
  oneRm?: OneRmAutoUpdate;
}) {
  const router = Router();
  router.use(requireRole('coached_student', 'self_train_student'));
  router.get(
    '/state',
    student(async (req, res, user) => {
      res.json(await state(db, user, req.locale));
    }),
  );
  router.put(
    '/mode',
    student(async (req, res, user) => {
      const { training_mode } = mode.parse(req.body);
      res.json(
        await write(
          db,
          user,
          async (trx, profile) => {
            const state = await changeMode(trx, profile, training_mode, logger, req.locale);
            // Spec 107: back under a coach, what was logged or entered while
            // training alone is history. Same transaction, student lock held.
            if (
              training_mode === 'coached' &&
              profile.training_mode === 'self' &&
              oneRm?.autoUpdate
            )
              await rebaseOneRm(trx, user);
            return state;
          },
          'mode',
        ),
      );
    }),
  );
  router.get(
    '/workouts',
    student(async (req, res, user) => {
      res.json(await listWorkouts(db, user, page.parse(req.query)));
    }),
  );
  router.put(
    '/workouts/:id',
    student(async (req, res, user) => {
      const id = uuid.parse(req.params.id);
      const input = workout.parse(req.body);
      res.json(await write(db, user, (trx, profile) => saveWorkout(trx, profile, id, input)));
    }),
  );
  router.delete(
    '/workouts/:id',
    student(async (req, res, user) => {
      const id = uuid.parse(req.params.id);
      const { revision } = deletion.parse(req.query);
      await write(db, user, (trx, profile) => deleteWorkout(trx, profile, id, revision));
      res.status(204).end();
    }),
  );
  router.put(
    '/days/:id',
    student(async (req, res, user) => {
      const id = uuid.parse(req.params.id);
      const input = day.parse(req.body);
      res.json(await write(db, user, (trx) => saveDay(trx, user, id, input)));
    }),
  );
  router.delete(
    '/days/:id',
    student(async (req, res, user) => {
      const id = uuid.parse(req.params.id);
      await write(db, user, (trx) => deleteDay(trx, user, id));
      res.status(204).end();
    }),
  );
  router.put(
    '/pr-entries/:id',
    student(async (req, res, user) => {
      const id = uuid.parse(req.params.id);
      const input = pr.parse(req.body);
      res.json(await write(db, user, (trx) => savePr(trx, user, id, input)));
    }),
  );
  router.use(errors);
  return router;
}
