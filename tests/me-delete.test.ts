import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { expect, it, vi } from 'vitest';

import type { Database } from '../src/db/types';
import { request } from './helpers/inMemoryRequest';
import {
  auth,
  createPublishedPlan,
  ids,
  makeContext,
  type TestContext,
} from './helpers/studentActions';

const migration = (name: string) => readFileSync('db/migrations/' + name + '.sql', 'utf8');

async function deletionContext() {
  const ctx = await makeContext();
  for (const ddl of [
    migration('0012-init-student-evaluations'),
    migration('0039-multi-device-sessions'),
    migration('0064-global-identity'),
    migration('0065-email-channel'),
    // pg-mem doesn't implement the timezone backfill. The fixture starts empty.
    migration('0071-body-weight-records').replace(/-- Backfill[\s\S]*/, 'COMMIT;'),
    migration('0076-plan-import-runs'),
    migration('0079-coach-student-plan-views'),
    migration('0094-contact-requests').replace(
      'CHECK (kind',
      'CONSTRAINT contact_requests_kind_check CHECK (kind',
    ),
    migration('0098-app-feedback'),
    migration('0102-plan-groups'),
    migration('0105-injury-consent'),
    // Match 0037. The shared fixture already cascades this one key.
    `ALTER TABLE plan_day_shifts DROP CONSTRAINT plan_day_shifts_student_id_fk,
      ADD CONSTRAINT plan_day_shifts_student_id_fk FOREIGN KEY (student_id) REFERENCES users(id)`,
  ]) {
    await sql.raw(ddl).execute(ctx.db);
  }
  return ctx;
}

async function applyMigration({ db }: TestContext) {
  // pg-mem checks even NO ACTION on each recursive step instead of at
  // statement end. Keep the identical owner FK, registering its cascade
  // after the message cascade and before the source plan cascade.
  const ddl = migration('0106-student-account-delete-fk').replaceAll('_fkey', '_fk');
  await sql
    .raw(
      ddl.replace(
        'ALTER TABLE plans',
        `
    ALTER TABLE attachments DROP CONSTRAINT attachments_owner_id_fk,
      ADD CONSTRAINT attachments_owner_id_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE;
    ALTER TABLE plans`,
      ),
    )
    .execute(db);
}

it('DELETE /me erases a coached student with a published plan, video, chat and report', async () => {
  const ctx = await deletionContext();
  const { db } = ctx;
  const { trainee, coach, exercise } = ids;
  const { planId, dayId, planExerciseId } = await createPublishedPlan(ctx);
  const group = randomUUID();
  const batch = randomUUID();
  const log = randomUUID();
  const video = randomUUID();
  const image = randomUUID();
  const conversation = randomUUID();
  const message = randomUUID();
  const report = randomUUID();
  const document = randomUUID();
  const period = randomUUID();
  const evaluation = randomUUID();
  const meet = randomUUID();

  // Only fixture UUIDs are interpolated in this multi-statement seed.
  await sql
    .raw(
      `
    INSERT INTO evaluation_periods(id, student_id, coach_id, bind_request_id, expected_end_at)
      SELECT '${period}', student_id, coach_id, id, now() FROM bind_requests WHERE student_id = '${trainee}' AND coach_id = '${coach}';
    INSERT INTO student_evaluations(id, student_id, coach_id, evaluation_period_id, overall_assessment, training_plan)
      VALUES ('${evaluation}', '${trainee}', '${coach}', '${period}', 'Ok', 'Build');
    INSERT INTO student_evaluation_versions(evaluation_id, overall_assessment, training_plan, notified_student)
      VALUES ('${evaluation}', 'Ok', 'Build', true);
    INSERT INTO plan_pending_revisions(plan_id, coach_id, version, content_hash, content)
      VALUES ('${planId}', '${coach}', 1, 'test', '{}');
    INSERT INTO plan_import_runs(trainee_id, coach_id, source, input_chars) VALUES ('${trainee}', '${coach}', 'paste', 50);
    INSERT INTO plan_groups(id, coach_id, trainee_id, name) VALUES ('${group}', '${coach}', '${trainee}', 'Meet');
    UPDATE plans SET group_id = '${group}' WHERE id = '${planId}';
    INSERT INTO plan_shift_batches(id, plan_id, actor_id, actor_role, anchor_date, offset_days)
      VALUES ('${batch}', '${planId}', '${trainee}', 'coached_student', '2026-05-01', 1);
    INSERT INTO plan_day_shifts(plan_day_id, student_id, batch_id, shifted_to_date)
      VALUES ('${dayId}', '${trainee}', '${batch}', '2026-05-02');
    INSERT INTO set_logs(id, student_id, plan_exercise_id, exercise_id, set_index, weight_kg, reps, completed, logged_date)
      VALUES ('${log}', '${trainee}', '${planExerciseId}', '${exercise}', 0, 100, 5, true, '2026-05-02');
    INSERT INTO warmup_templates(coach_id,name,families,content)
      VALUES ('${coach}', 'Prep', ARRAY['all'], '{"items":[]}');
    INSERT INTO plan_day_warmups(plan_day_id,frozen,frozen_at,done_at)
      VALUES ('${dayId}', '[{"name":"Prep","items":[]}]', now(), now());
    INSERT INTO plan_day_completions(plan_day_id, student_id, source) VALUES ('${dayId}', '${trainee}', 'auto');
    INSERT INTO attachments(id, owner_id, kind, oss_key, content_type, size_bytes, status, set_log_id, source_plan_id, source_coach_id)
      VALUES ('${video}', '${trainee}', 'set_video', 'set.mp4', 'video/mp4', 200, 'ready', '${log}', '${planId}', '${coach}'),
             ('${document}', '${trainee}', 'onboarding_doc', 'doc.pdf', 'application/pdf', 100, 'ready', null, null, null),
             ('${image}', '${trainee}', 'chat_image', 'chat.jpg', 'image/jpeg', 100, 'ready', null, null, null);
    INSERT INTO feedback(coach_id, student_id, plan_exercise_id, video_id, text)
      VALUES ('${coach}', '${trainee}', '${planExerciseId}', '${video}', 'Good depth');
    INSERT INTO video_markers(video_id, coach_id, time_ms) VALUES ('${video}', '${coach}', 500);
    INSERT INTO conversations(id, coach_id, student_id) VALUES ('${conversation}', '${coach}', '${trainee}');
    INSERT INTO messages(id, conversation_id, seq, sender_id, kind, body, attachment_id, client_id)
      VALUES ('${message}', '${conversation}', 1, '${coach}', 'text', 'How was it?', null, 'a'),
             (gen_random_uuid(), '${conversation}', 2, '${trainee}', 'text', 'Here', null, 'b'),
             (gen_random_uuid(), '${conversation}', 3, '${trainee}', 'image', null, '${image}', 'c');
    INSERT INTO conversation_reads(conversation_id, user_id, last_read_seq)
      VALUES ('${conversation}', '${trainee}', 3), ('${conversation}', '${coach}', 3);
    INSERT INTO content_reports(id, reporter_id, reported_id, conversation_id, reason)
      VALUES ('${report}', '${trainee}', '${coach}', '${conversation}', 'other');
    INSERT INTO content_report_items(report_id, kind, item_id, snapshot) VALUES ('${report}', 'message', '${message}', '{}');
    INSERT INTO student_onboarding_profiles(user_id, injury_consent_at, injury_consent_version, injury_consent_platform)
      VALUES ('${trainee}', now(), 'v2.2', 'ios');
    INSERT INTO onboarding_uploads(user_id, attachment_id) VALUES ('${trainee}', '${document}');
    INSERT INTO injury_consent_events(user_id, action, notice_version, platform) VALUES ('${trainee}', 'grant', 'v2.2', 'ios');
    INSERT INTO body_weight_records(user_id, recorded_on, weight_kg) VALUES ('${trainee}', '2026-05-02', 80);
    INSERT INTO meet_results(id, student_id, name, meet_date, federation, weight_class, bodyweight_kg, entry_mode, lights_recorded)
      VALUES ('${meet}', '${trainee}', 'Open', '2026-05-30', 'IPF', '83', 80, 'attempts', false);
    INSERT INTO meet_result_attempts(meet_result_id, lift, attempt_no, weight_kg, good) VALUES ('${meet}', 'squat', 1, 150, true);
    INSERT INTO sessions(user_id, refresh_token_jti) VALUES ('${trainee}', gen_random_uuid());
    INSERT INTO user_identities(user_id, provider, provider_uid) VALUES ('${trainee}', 'email', 'student@example.test');
    INSERT INTO password_reset_codes(user_id, code_hash, expires_at) VALUES ('${trainee}', 'unused', now());
    INSERT INTO device_tokens(user_id, token, platform) VALUES ('${trainee}', 'test-device', 'ios');
    INSERT INTO coach_student_plan_views(coach_id, student_id, seen_at) VALUES ('${coach}', '${trainee}', now());
    INSERT INTO contact_requests(kind, name, reach, user_id) VALUES ('app_feedback', 'T', 'app', '${trainee}');
    INSERT INTO readiness_checkins(student_id, checkin_date, sleep_quality, mood, stress) VALUES ('${trainee}', '2026-05-02', 3, 3, 3);
    INSERT INTO session_reviews(student_id, review_date, feeling) VALUES ('${trainee}', '2026-05-02', 'ok');
    INSERT INTO training_sessions(student_id, session_date, status, started_at, last_set_at)
      VALUES ('${trainee}', '2026-05-02', 'completed', now(), now());
    INSERT INTO student_events(student_id, coach_id, event_type, session_date, occurred_at, dedup_key)
      VALUES ('${trainee}', '${coach}', 'session_completed', '2026-05-02', now(), 'completed');
    INSERT INTO student_signals(student_id, coach_id, signal_type, severity, status, reason, opened_at)
      VALUES ('${trainee}', '${coach}', 'pr_congrats', 'green', 'open', 'PR', now());
    INSERT INTO coach_student_aliases(student_id, coach_id, alias) VALUES ('${trainee}', '${coach}', 'T');
    INSERT INTO digest_watermarks(student_id, coach_id, last_gym_day) VALUES ('${trainee}', '${coach}', '2026-05-02');
    INSERT INTO notification_outbox(event_type, aggregate_id, recipient_id, payload)
      VALUES ('plan_published', '${planId}', '${trainee}', '{}');
    INSERT INTO events(event_id, anon_id, user_id, session_id, seq, name, ts_client)
      VALUES (gen_random_uuid(), gen_random_uuid(), '${trainee}', gen_random_uuid(), 1, 'app_open', now());
    INSERT INTO analytics_feedback(event_id, anon_id, user_id, session_id, flow, from_screen, trigger, text, ts_client)
      VALUES (gen_random_uuid(), gen_random_uuid(), '${trainee}', gen_random_uuid(), 'training', 'home', 'manual', 'ok', now());
  `,
    )
    .execute(db);

  // All listed tables have only this student's rows in this fixture. Check
  // the migration itself preserves them before exercising the HTTP delete.
  const owned = [
    'bind_requests',
    'student_onboarding_profiles',
    'onboarding_uploads',
    'injury_consent_events',
    'sessions',
    'user_identities',
    'password_reset_codes',
    'device_tokens',
    'contact_requests',
    'evaluation_periods',
    'student_evaluations',
    'student_evaluation_versions',
    'plans',
    'plan_groups',
    'plan_pending_revisions',
    'plan_import_runs',
    'plan_days',
    'plan_day_warmups',
    'plan_exercises',
    'plan_sets',
    'set_logs',
    'plan_day_completions',
    'plan_day_shifts',
    'plan_shift_batches',
    'attachments',
    'video_markers',
    'feedback',
    'conversations',
    'messages',
    'conversation_reads',
    'content_reports',
    'content_report_items',
    'body_weight_records',
    'meet_results',
    'meet_result_attempts',
    'readiness_checkins',
    'session_reviews',
    'training_sessions',
    'student_events',
    'student_signals',
    'coach_student_plan_views',
    'coach_student_aliases',
    'notification_outbox',
    'digest_watermarks',
  ] as const satisfies readonly (keyof Database)[];
  const count = async (table: keyof Database) => {
    const result = await sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM ${sql.table(table)}`.execute(db);
    return result.rows[0]?.n;
  };
  const before = await Promise.all(owned.map(count));
  await applyMigration(ctx);
  for (const [index, table] of owned.entries()) {
    expect(before[index], table).toBeGreaterThan(0);
    expect(await count(table), table).toBe(before[index]);
  }
  const deleted = await request(ctx.app).delete('/me').set(auth(ctx.traineeToken));
  expect(deleted.status).toBe(204);
  await vi.waitFor(async () => {
    const rows = await db
      .selectFrom('user_operation_logs')
      .selectAll()
      .where('user_id', '=', trainee)
      .execute();
    expect(rows).toContainEqual(
      expect.objectContaining({
        op_type: 'DELETE /me',
        role: 'coached_student',
        status_code: 204,
        request_id: deleted.headers['x-request-id'],
      }),
    );
  });
  expect(await db.selectFrom('users').select('id').where('id', '=', trainee).execute()).toEqual([]);
  expect(
    await db
      .selectFrom('student_profiles')
      .select('user_id')
      .where('user_id', '=', trainee)
      .execute(),
  ).toEqual([]);
  for (const table of owned) expect(await count(table), table).toBe(0);
  expect(await count('warmup_templates')).toBe(1);
  expect(await db.selectFrom('events').select(['user_id', 'name']).execute()).toEqual([
    { user_id: null, name: 'app_open' },
  ]);
  expect(await db.selectFrom('analytics_feedback').select(['user_id', 'text']).execute()).toEqual([
    { user_id: null, text: 'ok' },
  ]);
  expect((await request(ctx.app).delete('/me').set(auth(ctx.traineeToken))).status).toBe(204);
});

it('keeps the same coach and another student’s history, detaching only the deleted actor', async () => {
  const ctx = await deletionContext();
  const { db } = ctx;
  const { coach, trainee, otherStudent } = ids;
  const { planId, dayId } = await createPublishedPlan(ctx, coach, otherStudent);
  const batch = randomUUID();
  const conversation = randomUUID();
  const report = randomUUID();
  // Deliberately exercise FK boundaries even for actor links the app no longer creates.
  await sql
    .raw(
      `
    INSERT INTO plan_shift_batches(id, plan_id, actor_id, actor_role, anchor_date, offset_days)
      VALUES ('${batch}', '${planId}', '${trainee}', 'coached_student', '2026-05-01', 1);
    INSERT INTO plan_day_shifts(plan_day_id, student_id, batch_id, shifted_to_date)
      VALUES ('${dayId}', '${otherStudent}', '${batch}', '2026-05-02');
    INSERT INTO conversations(id, coach_id, student_id) VALUES ('${conversation}', '${coach}', '${otherStudent}');
    INSERT INTO messages(conversation_id, seq, sender_id, kind, body, client_id, removed_at, removed_by)
      VALUES ('${conversation}', 1, '${coach}', 'text', 'Keep', 'a', now(), '${trainee}');
    INSERT INTO feedback(coach_id, student_id, text, removed_at, removed_by)
      VALUES ('${coach}', '${otherStudent}', 'Keep', now(), '${trainee}');
    INSERT INTO content_reports(id, reporter_id, reported_id, conversation_id, reason, decided_by)
      VALUES ('${report}', '${otherStudent}', '${coach}', '${conversation}', 'other', '${trainee}'),
             (gen_random_uuid(), '${otherStudent}', '${trainee}', '${conversation}', 'other', null);
    INSERT INTO attachments(owner_id, kind, oss_key, content_type, size_bytes, status)
      VALUES ('${coach}', 'chat_image', 'keep.jpg', 'image/jpeg', 100, 'ready');
  `,
    )
    .execute(db);
  await applyMigration(ctx);
  expect((await request(ctx.app).delete('/me').set(auth(ctx.coachToken))).status).toBe(403);
  expect((await request(ctx.app).delete('/me').set(auth(ctx.traineeToken))).status).toBe(204);
  expect(await db.selectFrom('plans').select(['id', 'trainee_id', 'coach_id']).execute()).toEqual([
    { id: planId, trainee_id: otherStudent, coach_id: coach },
  ]);
  expect(await db.selectFrom('plan_shift_batches').select(['id', 'actor_id']).execute()).toEqual([
    { id: batch, actor_id: null },
  ]);
  expect(
    await db.selectFrom('plan_day_shifts').select(['student_id', 'batch_id']).execute(),
  ).toEqual([{ student_id: otherStudent, batch_id: batch }]);
  expect(
    await db.selectFrom('messages').select(['conversation_id', 'body', 'removed_by']).execute(),
  ).toEqual([{ conversation_id: conversation, body: 'Keep', removed_by: null }]);
  expect(
    await db.selectFrom('feedback').select(['student_id', 'text', 'removed_by']).execute(),
  ).toEqual([{ student_id: otherStudent, text: 'Keep', removed_by: null }]);
  expect(await db.selectFrom('content_reports').select(['id', 'decided_by']).execute()).toEqual([
    { id: report, decided_by: null },
  ]);
  expect(await db.selectFrom('attachments').select('owner_id').execute()).toEqual([
    { owner_id: coach },
  ]);
});
