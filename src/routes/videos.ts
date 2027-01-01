import { serializeSetLogWeight } from '../handlers/set-log-serialization';
import { loadFailureLookup } from '../handlers/set-failure';
import { catalogName } from '../i18n/copy';
import { videoRestriction } from '../services/coach-entitlements';
import { Router, type Router as ExpressRouter } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';

import { hasCoachReadAccess } from '../db/bonds';
import type { Database } from '../db/types';
import { timestamp } from '../handlers/serialization';
import type { OssService } from '../services/oss';
import { coachSetVideoProvenancePredicate, videoPreview } from '../handlers/set-video-access';
import { uuidEquals } from '../utils/uuid';
import { route, validationEnvelope } from './http';

const WALL_LIMIT = 100; // Newest-first cap; paging is a post-V0.1 concern.

const ParamsSchema = z.object({ id: z.string().uuid() });

interface StudentVideosRouterDeps {
  billingEnforced?: boolean;
  db: Kysely<Database>;
  oss?: OssService | undefined;
}

/**
 * GET /students/:id/videos — the coach-side video wall source (spec 007).
 * Includes signed poster URLs (spec 060); playback still goes through
 * GET /uploads/:id/url per item.
 * Authorization mirrors GET /students/:id/sets — student self, or an
 * accepted-bind coach scoped by immutable upload provenance (dual-coach
 * students don't leak across coaches). Only uploads explicitly created without
 * a set-log link are shareable with any bonded coach; legacy/orphaned links are
 * deliberately not treated as unlinked.
 */
export function studentVideosRouter(deps: StudentVideosRouterDeps): ExpressRouter {
  const router = Router();
  const { db } = deps;

  router.get(
    '/:id/videos',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = ParamsSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      const studentId = params.data.id;

      const isSelf = uuidEquals(req.user.id, studentId);
      const isBondedCoach =
        !isSelf &&
        req.user.role === 'coach' &&
        (await hasCoachReadAccess(db, req.user.id, studentId));
      if (!isSelf && !isBondedCoach) {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }

      let query = db
        .selectFrom('attachments as a')
        .leftJoin('set_logs as sl', 'sl.id', 'a.set_log_id')
        .where((eb) => eb.or([eb('sl.is_warmup', '=', false), eb('sl.id', 'is', null)]))
        .leftJoin('exercises as e', 'e.id', 'sl.exercise_id')
        .leftJoin('plan_exercises as pe', 'pe.id', 'sl.plan_exercise_id')
        .leftJoin('plan_days as pd', 'pd.id', 'pe.plan_day_id')
        .leftJoin('plans as p', 'p.id', 'pd.plan_id')
        .select([
          'a.id as id',
          'a.oss_key as oss_key',
          'a.set_log_id as set_log_id',
          'sl.plan_exercise_id as plan_exercise_id',
          'e.name as exercise_name',
          'e.created_by_coach_id as exercise_owner',
          'sl.set_index as set_index',
          'sl.weight_kg as weight_kg',
          'sl.reps as reps',
          'sl.rpe as rpe',
          'sl.actual_rir as actual_rir',
          'sl.coach_rpe as coach_rpe',
          'a.content_type as content_type',
          'a.size_bytes as size_bytes',
          'a.filename as filename',
          'a.coach_viewed_at as viewed_at',
          'a.created_at as created_at',
          'sl.logged_at as logged_at',
        ])
        .where('a.owner_id', '=', studentId)
        .where('a.kind', '=', 'set_video')
        .where('a.status', '=', 'ready');

      if (isBondedCoach) {
        query = query.where(coachSetVideoProvenancePredicate(req.user.id, 'a'));
      }

      const rows = await query.orderBy('a.created_at', 'desc').limit(WALL_LIMIT).execute();
      const toFailure = await loadFailureLookup(
        db,
        rows.map((row) => row.plan_exercise_id),
      );

      const locked =
        isBondedCoach && !!(await videoRestriction(db, deps.billingEnforced, req.user));
      const videos = await Promise.all(
        rows.map(async (row) => ({
          id: row.id,
          ...(await videoPreview(row.oss_key, deps.oss, undefined, locked)),
          set_log_id: row.set_log_id,
          plan_exercise_id: row.plan_exercise_id,
          exercise_name:
            row.exercise_name === null
              ? null
              : catalogName(row.exercise_name, row.exercise_owner, req.locale),
          set_index: row.set_index,
          weight_kg:
            row.set_index === null
              ? null
              : serializeSetLogWeight(row, req.headers['x-meetpr-caps']).weight_kg,
          reps: row.reps,
          to_failure: toFailure(row.plan_exercise_id, row.set_index),
          rpe: row.rpe === null ? null : Number(row.rpe).toFixed(1),
          actual_rir: row.actual_rir ?? null,
          coach_rpe: row.coach_rpe === null ? null : Number(row.coach_rpe).toFixed(1),
          content_type: row.content_type,
          size_bytes: Number(row.size_bytes),
          filename: row.filename,
          viewed_at: row.viewed_at === null ? null : timestamp(row.viewed_at),
          created_at: timestamp(row.created_at),
          logged_at: row.logged_at === null ? null : timestamp(row.logged_at),
        })),
      );

      res.status(200).json({ videos });
    }),
  );

  return router;
}
