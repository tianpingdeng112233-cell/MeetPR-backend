import { visibleVideoMarkers } from '../db/video-markers';
import { Router } from 'express';
import type { Kysely, Transaction } from 'kysely';
import { z } from 'zod';
import type { Config } from '../config';
import type { Database, ReportSnapshot } from '../db/types';
import type { Logger } from '../logger';
import { requireRole } from '../middleware/auth';
import { sendContentReportEmail } from '../services/mail';
import { route, validationEnvelope } from './http';

const itemSchema = z
  .object({ kind: z.enum(['message', 'feedback']), id: z.string().uuid().toLowerCase() })
  .strict();
const reportSchema = z
  .object({
    reason: z.enum(['harassment', 'sexual', 'ad_fraud', 'illegal', 'other']),
    explanation: z.string().max(500).optional(),
    items: z
      .array(itemSchema)
      .max(50)
      .refine(
        (items) => new Set(items.map((item) => item.kind + item.id)).size === items.length,
        'Duplicate items',
      ),
  })
  .strict();
const idSchema = z.string().uuid();
type Item = z.infer<typeof itemSchema>;

async function loadSnapshots(
  trx: Transaction<Database>,
  pair: { id: string; coach_id: string; student_id: string },
  items: Item[],
) {
  const snapshots = new Map<string, ReportSnapshot>();
  const messages = items.filter((item) => item.kind === 'message').map((item) => item.id);
  if (messages.length) {
    const rows = await trx
      .selectFrom('messages as m')
      .leftJoin('attachments as image', 'image.id', 'm.attachment_id')
      .leftJoin('attachments as video', 'video.id', 'm.video_id')
      .select([
        'm.id',
        'm.body',
        'm.created_at',
        'image.oss_key as image_key',
        'video.oss_key as video_key',
      ])
      .where('m.id', 'in', messages)
      .where('m.conversation_id', '=', pair.id)
      .where('m.sender_id', '=', pair.coach_id)
      .where('m.removed_at', 'is', null)
      .execute();
    for (const row of rows)
      snapshots.set('message' + row.id, {
        text: row.body,
        sent_at: row.created_at.toISOString(),
        image_key: row.image_key,
        video_key: row.video_key,
      });
  }
  const feedback = items.filter((item) => item.kind === 'feedback').map((item) => item.id);
  if (feedback.length) {
    // Keep eligibility, feedback and marker visibility in one READ COMMITTED snapshot.
    const markers = visibleVideoMarkers(trx, pair.student_id)
      .clearOrderBy()
      .where('video_markers.coach_id', '=', pair.coach_id)
      .select([
        'video_markers.video_id',
        'video_markers.id',
        'video_markers.time_ms',
        'video_markers.created_at',
        'video_markers.note',
        'annotation.oss_key as annotation_key',
      ])
      .as('marker');
    const rows = await trx
      .selectFrom('feedback as f')
      .leftJoin('attachments as video', 'video.id', 'f.video_id')
      .leftJoin(markers, 'marker.video_id', 'f.video_id')
      .select([
        'f.id',
        'f.text',
        'f.posted_at',
        'f.video_id',
        'video.oss_key as video_key',
        'marker.id as marker_id',
        'marker.time_ms',
        'marker.note',
        'marker.annotation_key',
      ])
      .where('f.id', 'in', feedback)
      .where('f.coach_id', '=', pair.coach_id)
      .where('f.student_id', '=', pair.student_id)
      .where('f.removed_at', 'is', null)
      .orderBy('marker.time_ms')
      .orderBy('marker.created_at')
      .orderBy('marker.id')
      .execute();
    for (const row of rows) {
      const key = 'feedback' + row.id;
      let snapshot = snapshots.get(key);
      if (!snapshot) {
        snapshot = {
          ...(row.video_id ? { markers: [] } : {}),
          text: row.text,
          sent_at: row.posted_at.toISOString(),
          image_key: null,
          video_key: row.video_key,
        };
        snapshots.set(key, snapshot);
      }
      if (row.marker_id !== null && row.time_ms !== null && row.note !== null) {
        snapshot.markers?.push({
          id: row.marker_id,
          time_ms: row.time_ms,
          note: row.note,
          annotation_key: row.annotation_key,
        });
      }
    }
  }
  return snapshots;
}

export function contentReportsRouter({
  db,
  config,
  logger,
}: {
  db: Kysely<Database>;
  config: Config;
  logger: Logger;
}) {
  const router = Router();
  router.post(
    '/:id/reports',
    requireRole('coached_student'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const student = req.user.id;
      const id = idSchema.safeParse(req.params.id);
      const body = reportSchema.safeParse(req.body);
      if (!id.success) {
        res.status(400).json(validationEnvelope(id.error));
        return;
      }
      if (!body.success) {
        res.status(422).json(validationEnvelope(body.error));
        return;
      }
      const result = await db.transaction().execute(async (trx) => {
        // One quota per reporter, shared by all their conversations and service instances.
        await trx
          .selectFrom('users')
          .select('id')
          .where('id', '=', student)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const pair = await trx
          .selectFrom('conversations')
          .selectAll()
          .where('id', '=', id.data)
          .where('student_id', '=', student)
          .executeTakeFirst();
        if (!pair) return { error: 'AUTHORIZATION_FORBIDDEN', status: 403 } as const;
        const quota = await trx
          .selectFrom('content_reports')
          .select((eb) => eb.fn.countAll().as('count'))
          .where('reporter_id', '=', student)
          .where('created_at', '>', new Date(Date.now() - 86400000))
          .executeTakeFirstOrThrow();
        if (Number(quota.count) >= 10)
          return { error: 'REPORT_LIMIT_REACHED', status: 429 } as const;
        const { items, reason, explanation } = body.data;
        const snapshots = await loadSnapshots(trx, pair, items);
        if (snapshots.size !== items.length)
          return { error: 'INVALID_REPORT_ITEM', status: 422 } as const;
        const report = await trx
          .insertInto('content_reports')
          .values({
            reporter_id: student,
            reported_id: pair.coach_id,
            conversation_id: pair.id,
            reason,
            explanation: explanation ?? null,
          })
          .returning(['id', 'reason', 'created_at'])
          .executeTakeFirstOrThrow();
        if (items.length)
          await trx
            .insertInto('content_report_items')
            .values(
              items.map((item) => ({
                report_id: report.id,
                kind: item.kind,
                item_id: item.id,
                snapshot: JSON.stringify(snapshots.get(item.kind + item.id)),
              })),
            )
            .execute();
        return { report } as const;
      });
      if (result.error) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      const { report } = result;
      if (
        config.REPORT_NOTIFY_EMAIL &&
        config.EMAIL_FROM &&
        config.RESEND_API_KEY &&
        config.PUBLIC_BASE_URL
      ) {
        try {
          await sendContentReportEmail(
            {
              to: config.REPORT_NOTIFY_EMAIL,
              from: config.EMAIL_FROM,
              apiKey: config.RESEND_API_KEY,
            },
            report,
            new URL('/', config.PUBLIC_BASE_URL).href,
          );
        } catch {
          logger.warn({ reportId: report.id }, 'report_email_failed');
        }
      } else {
        logger.warn({ reportId: report.id }, 'report_email_not_configured');
      }
      res.status(201).json({ id: report.id });
    }),
  );
  return router;
}
