import { registerJsonbFunctions } from './migrations';
import fs from 'node:fs';

import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Kysely } from 'kysely';
import type { PoolClient } from 'pg';
import { DataType, newDb } from 'pg-mem';
import pino from 'pino';
import type { Response } from 'supertest';

import { createApp } from '../../src/app';
import type { Config } from '../../src/config';
import { createDb } from '../../src/db/kysely';
import type { Database, UserRole } from '../../src/db/types';
import type { RealtimeHub } from '../../src/realtime/hub';
import type { OssService } from '../../src/services/oss';

export const config: Config = {
  NODE_ENV: 'test',
  PORT: 3000,
  DATABASE_URL: 'postgres://test:test@localhost:5432/test',
  JWT_ACCESS_SECRET: 'access-secret-for-student-actions-tests-32',
  JWT_REFRESH_SECRET: 'refresh-secret-for-student-actions-tests-32',
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '30d',
  LOG_LEVEL: 'silent',
  RATE_LIMIT_WINDOW_MS: 60_000,
  RATE_LIMIT_MAX: 10_000,
  EVENTS_RATE_LIMIT_WINDOW_MS: 60_000,
  EVENTS_RATE_LIMIT_MAX: 10_000,
  ANALYTICS_ENABLED: true,
  SIGNALS_CRON_ENABLED: true,
  PUSH_ENABLED: false,
  PUSH_DAILY_DIGEST_ENABLED: false,
  ANALYTICS_SAMPLE_RATE: 1,
  CORS_ORIGIN: '*',
  TRUST_PROXY: 0,
};

export const ids = {
  coach: '10000000-0000-4000-8000-000000000001',
  otherCoach: '10000000-0000-4000-8000-000000000002',
  trainee: '10000000-0000-4000-8000-000000000003',
  otherStudent: '10000000-0000-4000-8000-000000000004',
  selfTrainStudent: '10000000-0000-4000-8000-000000000005',
  exercise: '20000000-0000-4000-8000-000000000001',
};

export interface TestContext {
  app: ReturnType<typeof createApp>;
  db: Kysely<Database>;
  coachToken: string;
  otherCoachToken: string;
  traineeToken: string;
  otherStudentToken: string;
  selfTrainStudentToken: string;
}

export interface PublishedPlanFixture {
  planId: string;
  dayId: string;
  planExerciseId: string;
}

export function signToken(userId: string, role: UserRole): string {
  return jwt.sign({ sub: userId, role, typ: 'access' }, config.JWT_ACCESS_SECRET, {
    algorithm: 'HS256',
    expiresIn: '15m',
    issuer: 'meetpr-api',
    audience: 'meetpr-client',
  });
}

export function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

export function responseId(response: Response): string {
  return (response.body as { id: string }).id;
}

function registerPgMemFunctions(mem: ReturnType<typeof newDb>): void {
  mem.public.registerOperator({
    operator: '~',
    left: DataType.text,
    right: DataType.text,
    returns: DataType.bool,
    implementation: (value: string, pattern: string) => new RegExp(pattern).test(value),
  });
  mem.public.registerFunction({
    name: 'gen_random_uuid',
    returns: DataType.uuid,
    impure: true,
    implementation: randomUUID,
  });
  mem.public.registerFunction({
    name: 'length',
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string) => value.length,
  });
  mem.public.registerFunction({
    name: 'char_length',
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string) => Array.from(value).length,
  });
  mem.public.registerFunction({
    name: 'trim',
    args: [DataType.text],
    returns: DataType.text,
    implementation: (value: string) => value.trim(),
  });
  mem.public.registerFunction({
    name: 'clock_timestamp',
    returns: DataType.timestamptz,
    impure: true,
    implementation: () => new Date(),
  });
  // pg-mem has no built-in GREATEST; the chat send path uses it to advance
  // conversations.last_message_at without letting a later-committing transaction
  // move it backwards (spec 024 D1). Postgres semantics: ignore NULLs, return
  // NULL only when every argument is NULL.
  mem.public.registerFunction({
    name: 'greatest',
    args: [DataType.timestamptz, DataType.timestamptz],
    returns: DataType.timestamptz,
    allowNullArguments: true,
    implementation: (left: Date | null, right: Date | null) => {
      if (left === null) return right;
      if (right === null) return left;
      return left.getTime() >= right.getTime() ? left : right;
    },
  });
}

export const studentActionSchema = `
    CREATE TABLE users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      phone TEXT UNIQUE,
      apple_user_id TEXT,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      preferred_locale TEXT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
      refresh_token_jti UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE exercises (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      name_en TEXT,
      exercise_type TEXT NOT NULL,
      main_lift_family TEXT,
      is_competition_lift BOOLEAN NOT NULL DEFAULT FALSE,
      competition_stance TEXT,
      muscle_groups TEXT[] NOT NULL,
      equipment TEXT[] NOT NULL,
      movement_pattern TEXT[] NOT NULL DEFAULT '{}',
      created_by_coach_id UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE plans (
      imported_history boolean NOT NULL DEFAULT false,
      date_estimated boolean NOT NULL DEFAULT false,
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      coach_id UUID REFERENCES users(id) ON DELETE RESTRICT,
      trainee_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      plan_weeks SMALLINT NOT NULL,
      source TEXT NOT NULL,
      source_template_id UUID,
      status TEXT NOT NULL DEFAULT 'draft',
      kind TEXT NOT NULL DEFAULT 'regular',
      block_type TEXT,
      mesocycle_phase TEXT,
      training_max NUMERIC,
      tm_set_at TIMESTAMPTZ,
      published_at TIMESTAMPTZ,
      anchor_weekday SMALLINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE plan_import_items (
      id uuid primary key default gen_random_uuid(),
      coach_id uuid references users(id) on delete cascade,
      client_key uuid, student_label text,
      trainee_id uuid references users(id) on delete cascade,
      plan_id uuid references plans(id) on delete cascade,
      name text, start_date date, plan_weeks integer, date_estimated boolean,
      content_hash text, content jsonb, review jsonb,
      created_at timestamptz default now(), assigned_at timestamptz,
      unique(coach_id,client_key)
    );

    CREATE TABLE plan_pending_revisions (
      plan_id UUID PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
      coach_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      content JSONB NOT NULL,
      saved_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );


    CREATE TABLE evaluation_periods (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      coach_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bind_request_id UUID NOT NULL,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expected_end_at TIMESTAMPTZ NOT NULL,
      completed_at TIMESTAMPTZ,
      completion_type TEXT
    );

    CREATE TABLE plan_days (
      is_rest BOOLEAN NOT NULL DEFAULT FALSE,
      is_placeholder BOOLEAN NOT NULL DEFAULT FALSE,
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
      day_of_week SMALLINT NOT NULL,
      week_number SMALLINT NOT NULL,
      sort_order INT NOT NULL DEFAULT 0
    );

    CREATE TABLE plan_exercises (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_day_id UUID NOT NULL REFERENCES plan_days(id) ON DELETE CASCADE,
      exercise_id UUID NOT NULL REFERENCES exercises(id) ON DELETE RESTRICT,
      is_main_lift BOOLEAN NOT NULL DEFAULT FALSE,
      sort_order INT NOT NULL DEFAULT 0,
      notes TEXT,
      target TEXT
    );

    CREATE TABLE plan_day_completions (
      actual_completion_date DATE,
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_day_id UUID NOT NULL REFERENCES plan_days(id) ON DELETE CASCADE,
      student_id UUID NOT NULL REFERENCES users(id),
      source TEXT NOT NULL CHECK (source IN ('auto', 'manual', 'backfill', 'silent')),
      completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (plan_day_id)
    );

    CREATE TABLE plan_shift_batches (
      id UUID PRIMARY KEY,
      plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
      actor_id UUID NOT NULL REFERENCES users(id),
      actor_role TEXT NOT NULL CHECK (actor_role IN ('coach', 'coached_student')),
      anchor_date DATE NOT NULL,
      offset_days INTEGER NOT NULL CHECK (offset_days BETWEEN 1 AND 30),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE plan_day_shifts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      seq BIGSERIAL NOT NULL,
      plan_day_id UUID NOT NULL REFERENCES plan_days(id) ON DELETE CASCADE,
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      batch_id UUID NOT NULL,
      shifted_to_date DATE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (plan_day_id, batch_id)
    );

    CREATE TABLE plan_sets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_exercise_id UUID NOT NULL REFERENCES plan_exercises(id) ON DELETE CASCADE,
      set_number SMALLINT NOT NULL,
      target_reps SMALLINT NOT NULL,
      target_reps_max SMALLINT,
      intensity_mode TEXT NOT NULL,
      target_value NUMERIC(6,2) NOT NULL,
      load_mode TEXT,
      pct_anchor TEXT,
      target_pct NUMERIC(4,1),
      target_rpe NUMERIC(3,1),
      rir_target SMALLINT,
      rpe_low NUMERIC(3,1),
      rpe_high NUMERIC(3,1),
      weight_low NUMERIC(6,2),
      weight_high NUMERIC(6,2),
      target_weight NUMERIC(6,2),
      set_type TEXT NOT NULL,
      rest_seconds INT,
      coach_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE coach_profiles (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE student_profiles (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE student_onboarding_profiles (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      squat_stance TEXT,
      deadlift_style TEXT,
      squat_1rm_kg NUMERIC(6,2),
      bench_1rm_kg NUMERIC(6,2),
      deadlift_1rm_kg NUMERIC(6,2)
    );

    CREATE TABLE bind_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      coach_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      responded_at TIMESTAMPTZ,
      ended_at TIMESTAMPTZ,
      expired_at TIMESTAMPTZ NOT NULL,
      skip_evaluation BOOLEAN NOT NULL DEFAULT FALSE,
      rejection_silent BOOLEAN NOT NULL DEFAULT TRUE
    );

    CREATE UNIQUE INDEX bind_requests_unique_accepted
      ON bind_requests (student_id, coach_id) WHERE status = 'accepted';

    -- Post-0034 shape: nullable plan link for adhoc rows, RESTRICT for linked
    -- history, and an assumed marker for imported planned sets.
    -- direct exercise_id, client-local logged_date, adhoc flag + partial
    -- unique index. Keep in sync with db/migrations/0031-adhoc-set-logs.sql.
    CREATE TABLE set_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plan_exercise_id UUID REFERENCES plan_exercises(id) ON DELETE RESTRICT,
      plan_day_id UUID REFERENCES plan_days(id) ON DELETE SET NULL,
      exercise_id UUID NOT NULL REFERENCES exercises(id),
      set_index INT NOT NULL,
      weight_kg NUMERIC(6,2) NOT NULL,
      reps INT NOT NULL,
      rpe NUMERIC(3,1),
      actual_rir SMALLINT,
      coach_rpe NUMERIC(3,1) CHECK (coach_rpe >= 0 AND coach_rpe <= 10),
      completed BOOLEAN NOT NULL DEFAULT FALSE,
      failed BOOLEAN NOT NULL DEFAULT FALSE,
      filled_by TEXT,
      assumed BOOLEAN NOT NULL DEFAULT FALSE,
      adhoc BOOLEAN NOT NULL DEFAULT FALSE,
      e1rm_confidence TEXT,
      logged_date DATE NOT NULL,
      logged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (student_id, plan_exercise_id, set_index),
      CONSTRAINT set_logs_plan_day_adhoc_check CHECK (plan_day_id IS NULL OR adhoc),
      CONSTRAINT set_logs_adhoc_no_plan_check CHECK (NOT adhoc OR plan_exercise_id IS NULL)
    );

    CREATE UNIQUE INDEX set_logs_adhoc_unique_idx
      ON set_logs (student_id, exercise_id, logged_date, set_index) WHERE adhoc;

    -- Post-0032 shape (session reviews, spec 012). Keep in sync with
    -- db/migrations/0032-init-session-reviews.sql.
    CREATE TABLE session_reviews (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      review_date DATE NOT NULL,
      feeling TEXT NOT NULL CHECK (length(trim(feeling)) > 0),
      session_rpe NUMERIC(3,1),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (student_id, review_date)
    );

    CREATE TABLE readiness_checkins (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      checkin_date DATE NOT NULL,
      sleep_quality SMALLINT NOT NULL,
      mood SMALLINT NOT NULL,
      stress SMALLINT NOT NULL,
      muscle_fatigue JSONB NOT NULL DEFAULT '[]',
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (student_id, checkin_date)
    );

    CREATE TABLE feedback (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      coach_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day_date DATE,
      plan_exercise_id UUID REFERENCES plan_exercises(id) ON DELETE SET NULL,
      video_id UUID,
      text TEXT NOT NULL,
      posted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      read_at TIMESTAMPTZ
    );

    CREATE TABLE attachments (
      ready_at TIMESTAMPTZ,
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      oss_key TEXT NOT NULL UNIQUE,
      oss_upload_id TEXT,
      content_type TEXT NOT NULL,
      size_bytes BIGINT NOT NULL,
      filename TEXT,
      set_log_id UUID REFERENCES set_logs(id) ON DELETE SET NULL,
      source_plan_id UUID REFERENCES plans(id) ON DELETE RESTRICT,
      source_coach_id UUID REFERENCES users(id) ON DELETE RESTRICT,
      is_unlinked_explicit BOOLEAN NOT NULL DEFAULT FALSE,
      part_count SMALLINT NOT NULL DEFAULT 1,
      actual_size_bytes BIGINT,
      status TEXT NOT NULL DEFAULT 'uploading',
      coach_viewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    ALTER TABLE feedback
      ADD CONSTRAINT feedback_video_id_fkey
      FOREIGN KEY (video_id) REFERENCES attachments(id) ON DELETE SET NULL;

    CREATE TABLE video_markers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      video_id UUID NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
      coach_id UUID NOT NULL REFERENCES users(id),
      attachment_id UUID REFERENCES attachments(id) ON DELETE SET NULL,
      time_ms INT NOT NULL CHECK (time_ms >= 0),
      level TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warn', 'bad')),
      note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE conversations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      coach_id UUID NOT NULL REFERENCES users(id),
      student_id UUID NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      last_message_at TIMESTAMPTZ,
      UNIQUE (coach_id, student_id)
    );

    CREATE TABLE messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      sender_id UUID NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL CHECK (kind IN ('text', 'image')),
      body TEXT,
      attachment_id UUID REFERENCES attachments(id),
      set_ref JSONB,
      video_id UUID REFERENCES attachments(id) ON DELETE SET NULL,
      client_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      CHECK (
        (kind = 'text' AND body IS NOT NULL AND attachment_id IS NULL)
        OR (kind = 'image' AND attachment_id IS NOT NULL AND body IS NULL)
      ),
      CHECK (body IS NULL OR length(body) BETWEEN 1 AND 4000),
      CHECK (length(client_id) BETWEEN 1 AND 64),
      CONSTRAINT messages_set_ref_text_only CHECK (set_ref IS NULL OR kind = 'text'),
      CONSTRAINT messages_video_text_only CHECK (video_id IS NULL OR kind = 'text'),
      UNIQUE (conversation_id, sender_id, client_id),
      UNIQUE (conversation_id, seq)
    );

    CREATE TABLE conversation_reads (
      conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id),
      last_read_seq INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );

    CREATE TABLE onboarding_uploads (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      attachment_id UUID NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, attachment_id)
    );

    -- Post-0036 shape (durable publish notifications). Keep in sync with
    -- db/migrations/0036-notification-outbox.sql.
    CREATE TABLE notification_outbox (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_type TEXT NOT NULL,
      aggregate_id UUID NOT NULL,
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      payload JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempt_count INT NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      delivered_at TIMESTAMPTZ,
      UNIQUE (event_type, aggregate_id, recipient_id)
    );

    CREATE TABLE digest_watermarks (
      coach_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      last_gym_day DATE NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (coach_id, student_id)
    );

    -- Activity-ledger card 1 schema. Keep in sync with migration 0041.
    CREATE TABLE training_sessions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_date DATE NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'partial')),
      started_at TIMESTAMPTZ NOT NULL,
      last_set_at TIMESTAMPTZ NOT NULL,
      completed_at TIMESTAMPTZ,
      plan_day_ids UUID[] NOT NULL DEFAULT '{}',
      archived_sets_logged INT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (student_id, session_date)
    );

    CREATE TABLE student_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      coach_id UUID REFERENCES users(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL CHECK (
        event_type IN ('session_completed', 'session_partial', 'pr_e1rm')
      ),
      session_date DATE NOT NULL,
      occurred_at TIMESTAMPTZ NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}',
      dedup_key TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE student_signals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      coach_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      signal_type TEXT NOT NULL CHECK (signal_type IN ('missed_training', 'pr_congrats')),
      severity TEXT NOT NULL CHECK (severity IN ('red', 'yellow', 'green')),
      status TEXT NOT NULL CHECK (status IN ('open', 'acked', 'auto_resolved', 'expired')),
      reason TEXT NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}',
      opened_at TIMESTAMPTZ NOT NULL,
      acked_at TIMESTAMPTZ,
      resolved_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Push-pipeline card 1 schema. Keep in sync with migration 0042.
    CREATE TABLE device_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL CHECK (platform = 'ios'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE events (
      id BIGSERIAL PRIMARY KEY,
      event_id UUID NOT NULL UNIQUE,
      anon_id UUID NOT NULL,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      role TEXT,
      session_id UUID NOT NULL,
      seq INT NOT NULL,
      name TEXT NOT NULL,
      props JSONB NOT NULL DEFAULT '{}',
      schema_version SMALLINT NOT NULL DEFAULT 1,
      app_version TEXT,
      build TEXT,
      platform TEXT NOT NULL DEFAULT 'ios',
      ts_client TIMESTAMPTZ NOT NULL,
      ts_server TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE analytics_feedback (
      id BIGSERIAL PRIMARY KEY,
      event_id UUID NOT NULL UNIQUE,
      anon_id UUID NOT NULL,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      session_id UUID NOT NULL,
      flow TEXT NOT NULL,
      from_screen TEXT NOT NULL,
      trigger TEXT NOT NULL,
      text TEXT NOT NULL,
      app_version TEXT,
      build TEXT,
      ts_client TIMESTAMPTZ NOT NULL,
      ts_server TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;

export async function makeContext(
  logger = pino({ level: 'silent' }),
  extras: {
    beforeReferenceMigration?: boolean;
    beforeTempoMigration?: boolean;
    beforeWarmupMigration?: boolean;
    beforeOneRmAnswersMigration?: boolean;
    oss?: OssService;
    hub?: RealtimeHub;
    afterQuery?: (sql: string, rowCount: number) => Promise<void>;
    config?: Partial<Config>;
  } = {},
): Promise<TestContext> {
  const mem = newDb();
  registerPgMemFunctions(mem);
  registerJsonbFunctions(mem);
  mem.public.none(studentActionSchema);
  mem.public.none(fs.readFileSync('db/migrations/0112-student-week-dates.sql', 'utf8'));
  // Fixtures use text status; exercise the remaining production 0082 schema verbatim.
  mem.public.none(
    fs
      .readFileSync('db/migrations/0082-coach-unbind-alias.sql', 'utf8')
      .replace("ALTER TYPE bind_request_status ADD VALUE IF NOT EXISTS 'ended';", ''),
  );

  mem.public.none(fs.readFileSync('db/migrations/0083-service-term.sql', 'utf8'));
  mem.public.none(fs.readFileSync('db/migrations/0085-set-log-weight-nullable.sql', 'utf8'));
  mem.public.none(fs.readFileSync('db/migrations/0086-add-message-exercise-ref.sql', 'utf8'));
  mem.public.none(fs.readFileSync('db/migrations/0088-set-log-warmup.sql', 'utf8'));
  mem.public.none(fs.readFileSync('db/migrations/0092-set-video-object-deletions.sql', 'utf8'));

  mem.public.none(
    'CREATE TABLE coach_review_words (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), word text NOT NULL UNIQUE)',
  );
  mem.public.none(fs.readFileSync('db/migrations/0093-report-unbind-suspend.sql', 'utf8'));
  mem.public.none(fs.readFileSync('db/migrations/0100-meet-results.sql', 'utf8'));
  mem.public.none(fs.readFileSync('db/migrations/0107-security-assessment-hardening.sql', 'utf8'));
  if (!extras.beforeReferenceMigration)
    mem.public.none(fs.readFileSync('db/migrations/0111-reference-set.sql', 'utf8'));
  if (!extras.beforeTempoMigration)
    mem.public.none(fs.readFileSync('db/migrations/0113-plan-exercise-tempo.sql', 'utf8'));
  if (!extras.beforeWarmupMigration)
    mem.public.none(fs.readFileSync('db/migrations/0114-warmup-templates.sql', 'utf8'));
  mem.public.none(fs.readFileSync('db/migrations/0119-single-lift-meet.sql', 'utf8'));
  mem.public.none(fs.readFileSync('db/migrations/0122-plan-day-skips.sql', 'utf8'));
  if (!extras.beforeOneRmAnswersMigration)
    mem.public.none(fs.readFileSync('db/migrations/0123-training-one-rm-answers.sql', 'utf8'));
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  {
    // pg-mem cannot execute FOR UPDATE SKIP LOCKED (planner limitation).
    // Strip the clause at the adapter boundary so production SQL keeps real
    // multi-instance semantics while tests still exercise the same code path;
    // the lock shape itself is pinned by a compile assertion in
    // tests/jobs/push-consumer.test.ts.
    // pg-mem also cannot parse IS DISTINCT FROM. Locale parameters are non-null;
    // preserve its NULL-safe semantics here only. The route test asserts the
    // original PostgreSQL SQL and affected rows before this adapter rewrite.
    const pgMemSql = (text: string) =>
      text
        // pg-mem has no MVCC/isolation support; production keeps its read snapshot.
        .replace(/^start transaction isolation level repeatable read(?: read only)?$/i, 'begin')
        .replace(/\s+skip\s+locked/gi, '')
        .replace(
          /"preferred_locale" is distinct from (\$\d+)/gi,
          '("preferred_locale" is null or "preferred_locale" != $1)',
        );
    const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
    const rewritten = new WeakSet();
    (pool as { connect: () => Promise<PoolClient> }).connect = async () => {
      const client = await connect();
      if (!rewritten.has(client)) {
        rewritten.add(client);
        const query = client.query.bind(client);
        (client as { query: unknown }).query = new Proxy(query, {
          apply: (target, thisArg, args: unknown[]) => {
            const first = args[0];
            if (typeof first === 'string') {
              args[0] = pgMemSql(first);
            } else if (
              typeof first === 'object' &&
              first !== null &&
              typeof (first as { text?: unknown }).text === 'string'
            ) {
              (first as { text: string }).text = pgMemSql((first as { text: string }).text);
            }
            return Reflect.apply(target, thisArg, args) as unknown;
          },
        });
      }
      return client;
    };
  }
  if (extras.afterQuery) {
    // pg-mem's adapter Pool never emits 'connect', so instrument checkout itself:
    // wrap each client's query as it leaves pool.connect().
    const afterQuery = extras.afterQuery;
    const wrapped = new WeakSet();
    const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
    (pool as { connect: () => Promise<PoolClient> }).connect = async () => {
      const client = await connect();
      if (!wrapped.has(client)) {
        wrapped.add(client);
        const query = client.query.bind(client);
        (client as { query: unknown }).query = new Proxy(query, {
          apply: async (target, thisArg, args) => {
            const result = (await Reflect.apply(target, thisArg, args)) as unknown;
            const query = args[0] as string | { text?: string } | undefined;
            const text = typeof query === 'string' ? query : query?.text;
            if (text) await afterQuery(text, (result as { rows?: unknown[] }).rows?.length ?? 0);
            return result;
          },
        });
      }
      return client;
    };
  }
  mem.public.none(fs.readFileSync('db/migrations/0078-exercise-adoption.sql', 'utf8'));
  const db = createDb(pool);

  await db
    .insertInto('users')
    .values([
      {
        id: ids.coach,
        phone: '+8613800001001',
        password_hash: 'hash',
        role: 'coach',
      },
      {
        id: ids.otherCoach,
        phone: '+8613800001002',
        password_hash: 'hash',
        role: 'coach',
      },
      {
        id: ids.trainee,
        phone: '+8613800001003',
        password_hash: 'hash',
        role: 'coached_student',
      },
      {
        id: ids.otherStudent,
        phone: '+8613800001004',
        password_hash: 'hash',
        role: 'coached_student',
      },
      {
        id: ids.selfTrainStudent,
        phone: '+8613800001005',
        password_hash: 'hash',
        role: 'self_train_student',
      },
    ])
    .execute();

  await db
    .insertInto('coach_profiles')
    .values([
      { user_id: ids.coach, display_name: 'Coach A' },
      { user_id: ids.otherCoach, display_name: 'Coach B' },
    ])
    .execute();

  await db
    .insertInto('student_profiles')
    .values([
      { user_id: ids.trainee, display_name: 'Trainee One' },
      { user_id: ids.otherStudent, display_name: 'Other Student' },
      { user_id: ids.selfTrainStudent, display_name: 'Self Student' },
    ])
    .execute();

  await db
    .insertInto('bind_requests')
    .values([
      {
        student_id: ids.trainee,
        coach_id: ids.coach,
        status: 'accepted',
        expired_at: new Date('2026-05-22T00:00:00.000Z'),
      },
      {
        student_id: ids.trainee,
        coach_id: ids.otherCoach,
        status: 'accepted',
        expired_at: new Date('2026-05-22T00:00:00.000Z'),
      },
    ])
    .execute();

  await db
    .insertInto('exercises')
    .values({
      id: ids.exercise,
      name: 'Competition Squat',
      exercise_type: 'main_lift',
      main_lift_family: 'squat',
      is_competition_lift: true,
      muscle_groups: ['quad', 'glute', 'core'],
      equipment: ['barbell'],
      movement_pattern: [],
    })
    .execute();

  return {
    app: createApp({
      snapshotPool: pool,
      config: { ...config, ...extras.config },
      logger,
      db,
      ...(extras.oss ? { oss: extras.oss } : {}),
      ...(extras.hub ? { hub: extras.hub } : {}),
    }),
    db,
    coachToken: signToken(ids.coach, 'coach'),
    otherCoachToken: signToken(ids.otherCoach, 'coach'),
    traineeToken: signToken(ids.trainee, 'coached_student'),
    otherStudentToken: signToken(ids.otherStudent, 'coached_student'),
    selfTrainStudentToken: signToken(ids.selfTrainStudent, 'self_train_student'),
  };
}

export async function createPublishedPlan(
  ctx: Pick<TestContext, 'db'>,
  coachId = ids.coach,
  studentId = ids.trainee,
): Promise<PublishedPlanFixture> {
  const plan = await ctx.db
    .insertInto('plans')
    .values({
      coach_id: coachId,
      trainee_id: studentId,
      name: 'Published Block',
      start_date: '2026-05-01',
      end_date: '2026-05-28',
      plan_weeks: 4,
      source: 'coach',
      source_template_id: null,
      status: 'published',
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();

  const day = await ctx.db
    .insertInto('plan_days')
    .values({
      plan_id: plan.id,
      day_of_week: 1,
      week_number: 1,
      sort_order: 0,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();

  const exercise = await ctx.db
    .insertInto('plan_exercises')
    .values({
      plan_day_id: day.id,
      exercise_id: ids.exercise,
      is_main_lift: true,
      sort_order: 0,
      notes: null,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();

  await ctx.db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id: exercise.id,
      set_number: 1,
      target_reps: 5,
      target_reps_max: null,
      intensity_mode: 'weight',
      target_value: '100.00',
      set_type: 'working',
      rest_seconds: null,
    })
    .execute();

  return {
    planId: plan.id,
    dayId: day.id,
    planExerciseId: exercise.id,
  };
}
