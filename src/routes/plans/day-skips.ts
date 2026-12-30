import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import { canonicalPairMatches, resolveCanonicalAcceptedBond } from '../../db/bonds';
import type { Database } from '../../db/types';
import { dayHasLoggedSets, lastLoggedTimes } from '../../handlers/automatic-day-completion';
import { approvedDayIds, skipCalendar, toSkip, type SkipDay } from '../../handlers/day-skips';
import type { PreferredLocale } from '../../i18n/locale';
import { requireRole } from '../../middleware/auth';
import type { ContentFilter } from '../../services/content-filter';
import { isoWeekday, trainingDay } from '../../utils/date';
import { uuidEquals } from '../../utils/uuid';
import { appendMessage, ensureConversation, publishMessage } from '../conversations/index';
import { route, validationEnvelope } from '../http';
import { DayIdParamSchema } from './schemas';

const RequestBody = z
  .object({
    client_id: z.string().uuid().toLowerCase(),
    reason: z
      .string()
      .trim()
      .min(1)
      .refine((s) => !s.includes('\0') && Array.from(s).length <= 200),
  })
  .strict();
const DecisionBody = z
  .object({ request_id: z.string().uuid(), decision: z.enum(['approve', 'decline']) })
  .strict();
type Action =
  | { kind: 'request'; body: z.infer<typeof RequestBody>; blocked: boolean }
  | { kind: 'decide'; body: z.infer<typeof DecisionBody> }
  | { kind: 'remove' };
type Deps = Parameters<typeof publishMessage>[0] & {
  contentBlocked: ContentFilter;
  enabled: boolean;
};
function messageText(
  day: SkipDay,
  locale: PreferredLocale,
  action: 'request' | 'approve' | 'decline' | 'withdraw' | 'restore',
) {
  const weekday = isoWeekday(day.date) - 1;
  const date = String(Number(day.date.slice(5, 7))) + '/' + String(Number(day.date.slice(8)));
  const slot = 'W' + String(day.week_number) + ' D' + String(day.day_number);
  if (locale === 'en') {
    const label =
      slot +
      ' (' +
      new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' }).format(
        new Date(day.date),
      ) +
      ' ' +
      date +
      ')';
    return {
      request: 'Request to skip ' + label,
      approve: 'Approved skipping ' + label,
      decline: 'Please make up ' + label + ' instead of skipping it',
      withdraw: 'I’ll train on ' + label + ' after all',
      restore: 'I’ll make up ' + label,
    }[action];
  }
  const traditional = locale === 'zh-Hant';
  const label =
    slot +
    '（' +
    (traditional ? '週' : '周') +
    '一二三四五六日'.charAt(weekday) +
    ' ' +
    date +
    '）';
  return traditional
    ? {
        request: '申請跳過 ' + label,
        approve: '同意跳過 ' + label,
        decline: label + '不跳過，要補上',
        withdraw: '不跳過了，' + label + '我會練',
        restore: label + '我補上',
      }[action]
    : {
        request: '申请跳过 ' + label,
        approve: '同意跳过 ' + label,
        decline: label + '不跳过，要补上',
        withdraw: '不跳过了，' + label + '我会练',
        restore: label + '我补上',
      }[action];
}

async function eligibility(
  db: Transaction<Database>,
  student: string,
  dayId: string,
  calendar: Map<string, SkipDay>,
  timezone: string,
) {
  const ids = [...calendar.keys()];
  const completed = new Set(
    (
      await db
        .selectFrom('plan_day_completions')
        .select('plan_day_id')
        .where('plan_day_id', 'in', ids)
        .execute()
    ).map((row) => row.plan_day_id),
  );
  if (completed.has(dayId)) return 'DAY_COMPLETED';
  const logged = await lastLoggedTimes(db, student, ids);
  if (logged.has(dayId)) return 'DAY_HAS_RECORDS';
  const today = trainingDay(new Date(), timezone);
  const day = calendar.get(dayId);
  if (day && day.date <= today) return undefined;
  const approved = new Set(
    (await approvedDayIds(db, [student]).where('plan_day_id', 'in', ids).execute()).map(
      (row) => row.plan_day_id,
    ),
  );
  if (ids.find((id) => !completed.has(id) && !logged.has(id) && !approved.has(id)) !== dayId)
    return 'DAY_NOT_SKIPPABLE';
  return undefined;
}

const failure = (status: number, error: string) => ({ status, error });
async function change(
  db: Transaction<Database>,
  deps: Deps,
  actor: string,
  dayId: string,
  action: Action,
  locale?: PreferredLocale,
) {
  const coach = action.kind === 'decide';
  const forbidden = failure(403, coach ? 'AUTHORIZATION_FORBIDDEN' : 'NOT_PLAN_STUDENT');
  // Resolve the student without locks, then revalidate after student -> plan -> day.
  const owner = await db
    .selectFrom('plan_days as d')
    .innerJoin('plans as p', 'p.id', 'd.plan_id')
    .select(['p.id', 'p.trainee_id', 'p.coach_id'])
    .where('d.id', '=', dayId)
    .executeTakeFirst();
  if (!owner || !uuidEquals(actor, coach ? owner.coach_id : owner.trainee_id)) return forbidden;
  const student = await db
    .selectFrom('users')
    .select(['id', 'timezone', 'preferred_locale'])
    .where('id', '=', owner.trainee_id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!student) return forbidden;
  const plan = await db
    .selectFrom('plans')
    .selectAll()
    .where('id', '=', owner.id)
    .where('trainee_id', '=', student.id)
    .forUpdate()
    .executeTakeFirst();
  if (!plan || (coach && !uuidEquals(actor, plan.coach_id))) return forbidden;
  const day = await db
    .selectFrom('plan_days')
    .selectAll()
    .where('id', '=', dayId)
    .where('plan_id', '=', plan.id)
    .forUpdate()
    .executeTakeFirst();
  if (!day) return coach ? failure(409, 'SKIP_REQUEST_CHANGED') : forbidden;
  const old = await db
    .selectFrom('plan_day_skips')
    .selectAll()
    .where('plan_day_id', '=', day.id)
    .executeTakeFirst();
  if (
    !plan.coach_id ||
    !canonicalPairMatches(
      { coach_id: plan.coach_id, student_id: student.id },
      await resolveCanonicalAcceptedBond(db, student.id, 'for share'),
    )
  )
    return coach ? forbidden : failure(403, 'CHAT_BIND_REQUIRED');
  if (action.kind === 'remove' && (!old || old.status === 'declined')) return { status: 204 };
  if (action.kind !== 'remove' && (plan.status !== 'published' || plan.imported_history))
    return failure(409, 'PLAN_NOT_ACTIVE');
  if (action.kind === 'request') {
    if (day.is_rest || day.is_placeholder) return failure(409, 'PLAN_DAY_REST');
    if (old && (old.client_id === action.body.client_id || old.status === 'pending'))
      return { status: 200, skip: toSkip(old) };
    if (old?.status === 'approved') return failure(409, 'DAY_ALREADY_SKIPPED');
  }
  if (action.kind === 'decide') {
    if (!old || !uuidEquals(old.id, action.body.request_id))
      return failure(409, 'SKIP_REQUEST_CHANGED');
    // A previous server version can write completions/logs without clearing skips.
    const completed = await db
      .selectFrom('plan_day_completions')
      .select('plan_day_id')
      .where('plan_day_id', '=', day.id)
      .executeTakeFirst();
    if (completed || (await dayHasLoggedSets(db, student.id, day.id))) {
      await db.deleteFrom('plan_day_skips').where('id', '=', old.id).execute();
      // Return the conflict so the transaction commits the cleanup.
      return failure(409, 'SKIP_REQUEST_CHANGED');
    }
    if (old.status !== 'pending') {
      if (old.status === (action.body.decision === 'approve' ? 'approved' : 'declined'))
        return { status: 200, skip: toSkip(old) };
      return failure(409, 'SKIP_REQUEST_CHANGED');
    }
  }
  const calendar = await skipCalendar(db, [plan.id]);
  const label = calendar.get(day.id);
  if (!label) return failure(409, 'PLAN_DAY_REST');
  if (action.kind === 'request') {
    const error = await eligibility(db, student.id, day.id, calendar, student.timezone);
    if (error) return failure(409, error);
    if (action.blocked) return failure(422, 'CONTENT_BLOCKED');
  }
  const language =
    locale ??
    (coach
      ? (
          await db
            .selectFrom('users')
            .select('preferred_locale')
            .where('id', '=', actor)
            .executeTakeFirst()
        )?.preferred_locale
      : student.preferred_locale) ??
    'zh-Hans';
  const text = messageText(
    label,
    language,
    action.kind === 'request'
      ? 'request'
      : action.kind === 'decide'
        ? action.body.decision
        : old?.status === 'approved'
          ? 'restore'
          : 'withdraw',
  );
  const { conversation } = await ensureConversation(db, {
    coach_id: plan.coach_id,
    student_id: student.id,
  });
  const sent = await appendMessage(
    db,
    conversation,
    actor,
    {
      kind: 'text',
      body: action.kind === 'request' ? text + '\n' + action.body.reason : text,
      client_id: randomUUID(),
    },
    deps.logger,
  );
  if (sent.outcome !== 'message' || !sent.created) throw new Error('Skip message was not appended');
  const notification = { conversation, message: sent.message };
  if (action.kind === 'decide') {
    const row = await db
      .updateTable('plan_day_skips')
      .set({
        status: action.body.decision === 'approve' ? 'approved' : 'declined',
        decided_at: new Date(),
      })
      .where('plan_day_id', '=', day.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return { status: 200, skip: toSkip(row), notification };
  }
  if (old) await db.deleteFrom('plan_day_skips').where('id', '=', old.id).execute();
  if (action.kind === 'remove') return { status: 204, notification };
  const row = await db
    .insertInto('plan_day_skips')
    .values({
      ...action.body,
      student_id: student.id,
      plan_day_id: day.id,
      message_id: sent.message.id,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return { status: 201, skip: toSkip(row), notification };
}

export function daySkipRouter(deps: Deps) {
  const router = Router();
  const handle = (kind: Action['kind']) =>
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (kind === 'request' && !deps.enabled) {
        res.status(409).json({ error: 'DAY_SKIP_DISABLED' });
        return;
      }
      const parsed = DayIdParamSchema.safeParse(req.params);
      if (!parsed.success) {
        res.status(400).json(validationEnvelope(parsed.error));
        return;
      }
      let action: Action;
      if (kind === 'request') {
        const body = RequestBody.safeParse(req.body);
        if (!body.success) {
          res.status(400).json(validationEnvelope(body.error));
          return;
        }
        action = {
          kind,
          body: body.data,
          blocked: await deps.contentBlocked(body.data.reason, 'chat', req),
        };
      } else if (kind === 'decide') {
        const body = DecisionBody.safeParse(req.body);
        if (!body.success) {
          res.status(400).json(validationEnvelope(body.error));
          return;
        }
        action = { kind, body: body.data };
      } else action = { kind };
      const actor = req.user.id;
      const result = await deps.db
        .transaction()
        .execute((trx) => change(trx, deps, actor, parsed.data.dayId, action, req.locale));
      if ('notification' in result)
        await publishMessage(deps, result.notification.conversation, result.notification.message);
      if ('error' in result) res.status(result.status).json({ error: result.error });
      else if ('skip' in result) res.status(result.status).json({ skip: result.skip });
      else res.status(204).end();
    });
  router.post('/days/:dayId/skip-request', requireRole('coached_student'), handle('request'));
  router.delete('/days/:dayId/skip-request', requireRole('coached_student'), handle('remove'));
  router.post('/days/:dayId/skip-decision', requireRole('coach'), handle('decide'));
  return router;
}
