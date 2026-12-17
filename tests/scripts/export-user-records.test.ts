import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { exportUserRecords } from '../../scripts/export-user-records';
import { ids, makeContext } from '../helpers/studentActions';

const scope = [
  '--from',
  '2026-12-01T00:00:00Z',
  '--to',
  '2026-12-02T00:00:00Z',
  '--operator',
  'reviewer-01',
];
const environment = { RECORDS_TEST_DB: 'postgresql://localhost/local_test' };

it('refuses to use even a supplied DATABASE_URL without --database-url-env', async () => {
  await expect(
    exportUserRecords([...scope, '--user-id', ids.coach, '--out-dir', 'unused'], {
      DATABASE_URL: environment.RECORDS_TEST_DB,
    }),
  ).rejects.toThrow('--database-url-env');
});

async function outputDirectory() {
  const dir = await mkdtemp(path.join(tmpdir(), 'test-records-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const from = new Date('2026-12-01T00:00:00Z');
const to = new Date('2026-12-02T00:00:00Z');

it.each([
  ['--user-id', ids.trainee],
  ['--email', 'Student@example.test'],
  ['--phone', '+8613800001003'],
])(
  'exports only the selected account and interval to a private dated file via %s',
  async (flag, value) => {
    const dir = await outputDirectory();
    const { db } = await makeContext();
    // pg-mem incorrectly uses the partial open-report index for all date
    // predicates, making closed reports disappear from unrelated queries.
    await db.schema.dropIndex('content_reports_open_idx').execute();
    await db.schema
      .alterTable('users')
      .addColumn('email', 'text')
      .addColumn('email_verified_at', 'timestamptz')
      .execute();
    await db
      .updateTable('users')
      .set({ email: 'student@example.test' })
      .where('id', '=', ids.trainee)
      .execute();
    await db
      .updateTable('bind_requests')
      .set({ submitted_at: from })
      .where('coach_id', '=', ids.coach)
      .execute();
    await db
      .updateTable('bind_requests')
      .set({ submitted_at: to })
      .where('coach_id', '=', ids.otherCoach)
      .execute();
    const pair = { coach_id: ids.coach, student_id: ids.trainee };
    const conversation = await db
      .insertInto('conversations')
      .values(pair)
      .returning('id')
      .executeTakeFirstOrThrow();
    const file = await db
      .insertInto('attachments')
      .values({
        owner_id: ids.trainee,
        kind: 'chat_image',
        oss_key: 'private/photo',
        content_type: 'image/png',
        size_bytes: 32,
        part_count: 1,
        status: 'ready',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const message = { conversation_id: conversation.id, sender_id: ids.coach, created_at: from };
    await db
      .insertInto('messages')
      .values([
        { ...message, client_id: randomUUID(), seq: 1, kind: 'text', body: 'inbound' },
        {
          ...message,
          client_id: randomUUID(),
          seq: 2,
          sender_id: ids.trainee,
          kind: 'image',
          attachment_id: file.id,
        },
        {
          ...message,
          client_id: randomUUID(),
          seq: 3,
          kind: 'text',
          body: 'out of scope',
          created_at: to,
        },
      ])
      .execute();
    await db
      .insertInto('feedback')
      .values([
        { ...pair, text: 'feedback text', posted_at: from },
        { ...pair, student_id: ids.otherStudent, text: 'out of scope', posted_at: from },
      ])
      .execute();
    const report = await db
      .insertInto('content_reports')
      .values({
        reporter_id: ids.trainee,
        reported_id: ids.coach,
        conversation_id: conversation.id,
        reason: 'other',
        created_at: from,
        decision: 'keep',
        closed_at: from,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('account_action_history')
      .values({
        actor_id: randomUUID(),
        target_user_id: ids.coach,
        report_id: report.id,
        action: 'keep',
        reason: null,
        occurred_at: from,
        request_id: 'decision',
      })
      .execute();
    const op = {
      op_type: 'POST /uploads/initiate',
      http_method: 'POST',
      dest_path: '/uploads/initiate',
      dest_host: null,
      src_port_source: 'proxy' as const,
      src_port: 8080,
      src_ip: '192.0.2.1',
      status_code: 201,
      role: 'coached_student' as const,
      app_platform: null,
      app_version: null,
      user_agent: null,
      occurred_at: from,
      user_id: ids.trainee,
    };
    await db
      .insertInto('user_operation_logs')
      .values([
        { ...op, request_id: 'included' },
        { ...op, occurred_at: to, request_id: 'out of scope' },
        { ...op, user_id: ids.otherStudent, request_id: 'out of scope' },
      ])
      .execute();
    await exportUserRecords(
      [...scope, '--out-dir', dir, '--database-url-env', 'RECORDS_TEST_DB', flag, value],
      environment,
      (url) => {
        expect(url).toBe(environment.RECORDS_TEST_DB);
        return db;
      },
    );
    const files = await readdir(dir);
    expect(files).toEqual([expect.stringMatching(/reviewer-01.*\d{4}-\d{2}-\d{2}T.*\.json$/)]);
    if (!files[0]) throw new Error('Missing export file');
    const output = path.join(dir, files[0]);
    expect((await stat(output)).mode & 0o077).toBe(0);
    const data = await readFile(output, 'utf8');
    expect(data).not.toMatch(/password|refresh_token|out of scope|postgresql|Bearer/);
    expect(JSON.parse(data)).toMatchObject({
      account: { id: ids.trainee, email: 'student@example.test', created_at: expect.any(String) },
      bindings: [pair],
      operations: [{ request_id: 'included' }],
      messages: [
        { body: 'inbound', created_at: from.toISOString() },
        { image_key: 'private/photo' },
      ],
      feedback: [{ text: 'feedback text' }],
      reports: [{ id: report.id }],
      actions: [{ action: 'keep', report_id: report.id }],
    });
  },
);

it('rejects repeated selectors and unsafe arguments before opening a database', async () => {
  const base = [
    ...scope,
    '--out-dir',
    'unused',
    '--database-url-env',
    'RECORDS_TEST_DB',
    '--user-id',
    ids.coach,
  ];
  let opened = false;
  for (const args of [
    [...base, '--user-id', ids.trainee],
    [...base, '--phone', '12345678'],
    base.map((v) => (v === 'reviewer-01' ? '../escape' : v)),
    base.map((v) => (v === scope[1] ? to.toISOString() : v)),
  ]) {
    await expect(
      exportUserRecords(args, environment, () => {
        opened = true;
        throw new Error('unexpected connection');
      }),
    ).rejects.toThrow();
  }
  expect(opened).toBe(false);
});

it('refuses a shared coach and student phone instead of guessing the user', async () => {
  const dir = await outputDirectory();
  const { db } = await makeContext();
  await db.schema
    .alterTable('users')
    .addColumn('email', 'text')
    .addColumn('email_verified_at', 'timestamptz')
    .execute();
  await db.schema.alterTable('users').dropConstraint('users_phone_key').execute();
  await db
    .updateTable('users')
    .set({ phone: '+8613800001003' })
    .where('id', '=', ids.coach)
    .execute();
  await expect(
    exportUserRecords(
      [
        ...scope,
        '--out-dir',
        dir,
        '--database-url-env',
        'RECORDS_TEST_DB',
        '--phone',
        '+8613800001003',
      ],
      environment,
      () => db,
    ),
  ).rejects.toThrow('Ambiguous');
  expect(await readdir(dir)).toEqual([]);
});
