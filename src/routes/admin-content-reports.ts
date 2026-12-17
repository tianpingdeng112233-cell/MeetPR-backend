import { requestIdOf } from '../middleware/requestId';
import { Router } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types';
import type { OssService } from '../services/oss';
import { route, validationEnvelope } from './http';

export function adminContentReportsRouter(db: Kysely<Database>, oss?: OssService) {
  const router = Router();
  router.get(
    '/',
    route(async (_req, res) => {
      const reports = await db
        .selectFrom('content_reports as r')
        .innerJoin('users as student', 'student.id', 'r.reporter_id')
        .innerJoin('users as coach', 'coach.id', 'r.reported_id')
        .leftJoin('student_profiles as sp', 'sp.user_id', 'student.id')
        .leftJoin('coach_profiles as cp', 'cp.user_id', 'coach.id')
        .select([
          'r.id',
          'r.created_at',
          'r.reason',
          'r.explanation',
          'student.id as reporter_id',
          'student.role as reporter_role',
          'sp.display_name as reporter_name',
          'coach.id as reported_id',
          'coach.role as reported_role',
          'cp.display_name as reported_name',
        ])
        .where('r.closed_at', 'is', null)
        .orderBy('r.created_at')
        .orderBy('r.id')
        .execute();
      const rows = reports.length
        ? await db
            .selectFrom('content_report_items as i')
            .leftJoin('messages as m', (j) =>
              j.onRef('m.id', '=', 'i.item_id').on('i.kind', '=', 'message'),
            )
            .leftJoin('feedback as f', (j) =>
              j.onRef('f.id', '=', 'i.item_id').on('i.kind', '=', 'feedback'),
            )
            .selectAll('i')
            .select(['m.removed_at as message_removed', 'f.removed_at as feedback_removed'])
            .where(
              'i.report_id',
              'in',
              reports.map((r) => r.id),
            )
            .orderBy((eb) => eb.ref('i.snapshot', '->>').key('sent_at'))
            .orderBy('i.item_id')
            .execute()
        : [];
      const sign = (key: string | null) => (key && oss ? oss.signGetUrl(key, 900) : null);
      const items = await Promise.all(
        rows.map(async (r) => ({
          reportId: r.report_id,
          item: {
            kind: r.kind,
            id: r.item_id,
            sent_at: r.snapshot.sent_at,
            text: r.snapshot.text,
            image_url: await sign(r.snapshot.image_key),
            video_url: await sign(r.snapshot.video_key),
            ...(r.snapshot.markers && {
              markers: await Promise.all(
                r.snapshot.markers.map(async ({ annotation_key, ...marker }) => ({
                  ...marker,
                  annotation_url: await sign(annotation_key),
                })),
              ),
            }),
            removed: Boolean(r.message_removed ?? r.feedback_removed),
          },
        })),
      );
      const grouped = new Map<string, (typeof items)[number]['item'][]>();
      for (const { reportId, item } of items) {
        const group = grouped.get(reportId);
        if (group) group.push(item);
        else grouped.set(reportId, [item]);
      }
      const now = Date.now();
      res.json({
        reports: reports.map((r) => {
          const age = now - r.created_at.getTime();
          return {
            id: r.id,
            reporter: { id: r.reporter_id, role: r.reporter_role, display_name: r.reporter_name },
            reported: { id: r.reported_id, role: r.reported_role, display_name: r.reported_name },
            reason: r.reason,
            explanation: r.explanation,
            created_at: r.created_at,
            age_seconds: Math.max(0, Math.floor(age / 1000)),
            overdue: age > 86400000,
            items: grouped.get(r.id) ?? [],
          };
        }),
      });
    }),
  );
  router.post(
    '/:id/decision',
    route(async (req, res) => {
      const id = z.string().uuid().safeParse(req.params.id);
      const body = z
        .object({
          action: z.enum(['keep', 'delete', 'close']),
          reason: z.string().trim().max(500).nullish(),
        })
        .strict()
        .safeParse(req.body);
      if (!id.success) {
        res.status(400).json(validationEnvelope(id.error));
        return;
      }
      if (!body.success) {
        res.status(422).json(validationEnvelope(body.error));
        return;
      }
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const by = req.user.id;
      const result = await db.transaction().execute(async (trx) => {
        const report = await trx
          .selectFrom('content_reports')
          .select(['closed_at', 'reported_id'])
          .where('id', '=', id.data)
          .forUpdate()
          .executeTakeFirst();
        if (!report) return { status: 404, error: 'REPORT_NOT_FOUND' };
        if (report.closed_at) return { status: 409, error: 'REPORT_CLOSED' };
        const now = new Date();
        if (body.data.action === 'delete') {
          const items = await trx
            .selectFrom('content_report_items')
            .select(['kind', 'item_id'])
            .where('report_id', '=', id.data)
            .execute();
          if (!items.length) return { status: 422, error: 'REPORT_EMPTY' };
          for (const kind of ['message', 'feedback'] as const) {
            const ids = items.filter((item) => item.kind === kind).map((item) => item.item_id);
            if (ids.length)
              await trx
                .updateTable(kind === 'message' ? 'messages' : 'feedback')
                .set({ removed_at: now, removed_by: by })
                .where('id', 'in', ids)
                .where('removed_at', 'is', null)
                .execute();
          }
        }
        await trx
          .updateTable('content_reports')
          .set({ decision: body.data.action, closed_at: now, decided_by: by })
          .where('id', '=', id.data)
          .execute();
        await trx
          .insertInto('account_action_history')
          .values({
            actor_id: by,
            target_user_id: report.reported_id,
            report_id: id.data,
            action: body.data.action,
            reason: body.data.reason ?? null,
            occurred_at: now,
            request_id: requestIdOf(req),
          })
          .execute();
        return undefined;
      });
      if (result) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json({ id: id.data });
    }),
  );
  return router;
}
