import pino from 'pino';
import { randomUUID } from 'node:crypto';
import { supertestApp as request } from './helpers/supertest';
import { expect, it, vi } from 'vitest';
import { makeFakeOss } from './helpers/uploads';
import { auth, createPublishedPlan, ids, makeContext, signToken } from './helpers/studentActions';

async function setup(afterQuery?: (sql: string) => Promise<void>, logger?: pino.Logger) {
  const ctx = await makeContext(logger, {
    ...(afterQuery ? { afterQuery } : {}),
    oss: makeFakeOss().service,
    config: {
      REPORT_NOTIFY_EMAIL: 'reports@example.invalid',
      RESEND_API_KEY: 'test',
      EMAIL_FROM: 'from@example.invalid',
      PUBLIC_BASE_URL: 'https://platform.example.invalid',
    },
  });
  await ctx.db.deleteFrom('bind_requests').where('coach_id', '=', ids.otherCoach).execute();
  const adminId = randomUUID();
  await ctx.db
    .insertInto('users')
    .values({ id: adminId, phone: '+8613800001099', role: 'admin', password_hash: 'hash' })
    .execute();
  const conversation = await request(ctx.app)
    .post('/conversations')
    .set(auth(ctx.coachToken))
    .send({ other_user_id: ids.trainee });
  expect(conversation.status).toBe(201);
  const conversationId = String(conversation.body.conversation.id);
  const path = '/conversations/' + conversationId;
  const send = (token: string, text: string) =>
    request(ctx.app)
      .post(path + '/messages')
      .set(auth(token))
      .send({ kind: 'text', body: text, client_id: randomUUID() });
  const submit = (items: { kind: string; id: string }[], token = ctx.traineeToken) =>
    request(ctx.app)
      .post(path + '/reports')
      .set(auth(token))
      .send({ reason: 'other', explanation: 'private explanation', items });
  return { ...ctx, conversationId, path, send, submit, admin: auth(signToken(adminId, 'admin')) };
}

it('only accepts coach content in the reporting student’s conversation and commits even if mail fails', async () => {
  const ctx = await setup();
  const mail = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  try {
    const own = await ctx.send(ctx.traineeToken, 'student text');
    const coach = await ctx.send(ctx.coachToken, 'private text');
    expect((await ctx.submit([], ctx.otherStudentToken)).status).toBe(403);
    expect((await ctx.submit([], ctx.coachToken)).status).toBe(403);
    for (const id of [own.body.message.id, randomUUID()]) {
      expect((await ctx.submit([{ kind: 'message', id }])).status).toBe(422);
    }
    const unrelated = await ctx.db
      .insertInto('feedback')
      .values([
        { coach_id: ids.otherCoach, student_id: ids.trainee, text: 'other coach' },
        { coach_id: ids.coach, student_id: ids.otherStudent, text: 'other student' },
      ])
      .returning('id')
      .execute();
    for (const item of unrelated) {
      expect(
        (
          await ctx.submit([
            { kind: 'message', id: coach.body.message.id },
            { kind: 'feedback', id: item.id },
          ])
        ).status,
      ).toBe(422);
    }
    for (const invalid of [
      { reason: 'unknown' },
      { explanation: 'x'.repeat(501) },
      { items: Array.from({ length: 51 }, () => ({ kind: 'message', id: randomUUID() })) },
    ]) {
      const response = await request(ctx.app)
        .post(ctx.path + '/reports')
        .set(auth(ctx.traineeToken))
        .send({ reason: 'other', items: [], ...invalid });
      expect(response.status).toBe(422);
    }
    const result = await ctx.submit([{ kind: 'message', id: coach.body.message.id }]);
    expect(result.status).toBe(201);
    const item = await ctx.db
      .selectFrom('content_report_items')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(item.snapshot.text).toBe('private text');
    expect(mail).toHaveBeenCalledTimes(1);
    const mailBody = mail.mock.calls[0]?.[1]?.body;
    if (typeof mailBody !== 'string') throw new Error('Missing email payload');
    const email = JSON.parse(mailBody) as { text: string };
    expect(email.text).toContain(result.body.id);
    expect(email.text).toContain('https://platform.example.invalid/');
    expect(email.text).not.toMatch(/private|Trainee|Coach A/);
    for (let n = 1; n < 10; n++) expect((await ctx.submit([])).status).toBe(201);
    expect((await ctx.submit([])).status).toBe(429);
    await ctx.db
      .updateTable('content_reports')
      .set({ created_at: new Date(Date.now() - 25 * 3600000) })
      .where('id', '=', result.body.id as string)
      .execute();
    expect((await ctx.submit([])).status).toBe(201);
  } finally {
    mail.mockRestore();
  }
});

it('lets only admins close open reports, lists oldest first and keeps other reports’ evidence after deletion', async () => {
  const ctx = await setup();
  const mail = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  try {
    const message = await ctx.send(ctx.coachToken, 'evidence');
    const ref = { kind: 'message', id: message.body.message.id };
    const older = (await ctx.submit([ref])).body.id;
    const newer = (await ctx.submit([ref])).body.id;
    const empty = (await ctx.submit([])).body.id;
    await ctx.db
      .updateTable('content_reports')
      .set({ created_at: new Date(Date.now() - 90000000) })
      .where('id', '=', older)
      .execute();
    const list = () => request(ctx.app).get('/admin/reports').set(ctx.admin);
    const decide = (id: string, action: string) =>
      request(ctx.app)
        .post('/admin/reports/' + id + '/decision')
        .set(ctx.admin)
        .send({ action });
    expect((await request(ctx.app).get('/admin/reports').set(auth(ctx.coachToken))).status).toBe(
      403,
    );
    const open = await list();
    expect(open.status).toBe(200);
    expect(open.body.reports.map((r: { id: string }) => r.id)).toEqual([older, newer, empty]);
    expect(open.body.reports[0]).toMatchObject({
      overdue: true,
      reporter: { id: ids.trainee, display_name: 'Trainee One', role: 'coached_student' },
      reported: { id: ids.coach },
      items: [{ ...ref, text: 'evidence', removed: false }],
    });
    expect((await decide(empty, 'delete')).status).toBe(422);
    expect((await decide(older, 'delete')).status).toBe(200);
    expect((await decide(older, 'delete')).status).toBe(409);
    expect((await list()).body.reports[0]).toMatchObject({
      id: newer,
      items: [{ text: 'evidence', removed: true }],
    });
    expect((await decide(newer, 'keep')).status).toBe(200);
    expect((await decide(empty, 'close')).status).toBe(200);
    expect((await list()).body.reports).toEqual([]);
  } finally {
    mail.mockRestore();
  }
});

it('replaces deleted content in chat, conversation previews and feedback for both participants', async () => {
  const ctx = await setup();
  const chat = await ctx.send(ctx.coachToken, 'remove this');
  const f = await ctx.db
    .insertInto('feedback')
    .values({ coach_id: ids.coach, student_id: ids.trainee, text: 'remove feedback' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const mail = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  try {
    const report = await ctx.submit([
      { kind: 'message', id: chat.body.message.id },
      { kind: 'feedback', id: f.id },
    ]);
    expect(report.status).toBe(201);
    expect(
      (
        await request(ctx.app)
          .post('/admin/reports/' + String(report.body.id) + '/decision')
          .set(ctx.admin)
          .send({ action: 'delete' })
      ).status,
    ).toBe(200);
    for (const token of [ctx.coachToken, ctx.traineeToken]) {
      const get = (p: string) => request(ctx.app).get(p).set(auth(token));
      expect((await get(ctx.path + '/messages')).body.messages[0]).toMatchObject({
        kind: 'text',
        body: '该内容已被移除',
        removed: true,
      });
      expect((await get('/conversations')).body.conversations[0].last_message.preview).toBe(
        '该内容已被移除',
      );
      expect((await get('/students/' + ids.trainee + '/feedback')).body.items[0]).toMatchObject({
        id: f.id,
        removed: true,
        text: '该内容已被移除',
      });
    }
  } finally {
    mail.mockRestore();
  }
});

it('signs only selected media and returns text-only placeholders after removal', async () => {
  const ctx = await setup();
  const mail = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  try {
    const items = [];
    for (const kind of ['chat_image', 'chat_video'] as const) {
      const attachment = await ctx.db
        .insertInto('attachments')
        .values({
          owner_id: ids.coach,
          kind,
          oss_key: 'private/' + kind,
          content_type: kind === 'chat_image' ? 'image/png' : 'video/mp4',
          size_bytes: 1234,
          part_count: 1,
          status: 'ready',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // The 069 send gate only accepts student standalone videos. Seed a stored
      // coach message to exercise reporting/reading without changing that gate.
      const stored = await ctx.db
        .insertInto('messages')
        .values({
          conversation_id: ctx.conversationId,
          sender_id: ids.coach,
          seq: items.length + 1,
          kind: kind === 'chat_image' ? 'image' : 'text',
          body: kind === 'chat_video' ? '[视频]' : null,
          attachment_id: kind === 'chat_image' ? attachment.id : null,
          video_id: kind === 'chat_video' ? attachment.id : null,
          client_id: randomUUID(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      items.push({ kind: 'message', id: stored.id });
    }
    const report = await ctx.submit(items);
    expect(report.status).toBe(201);
    const open = await request(ctx.app).get('/admin/reports').set(ctx.admin);
    expect(open.body.reports[0].items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: items[0]?.id,
          image_url: expect.stringContaining('chat_image?expires=900'),
          video_url: null,
        }),
        expect.objectContaining({
          id: items[1]?.id,
          video_url: expect.stringContaining('chat_video?expires=900'),
          image_url: null,
        }),
      ]),
    );
    expect(
      (
        await request(ctx.app)
          .post('/admin/reports/' + String(report.body.id) + '/decision')
          .set(ctx.admin)
          .send({ action: 'delete' })
      ).status,
    ).toBe(200);
    const result = await request(ctx.app)
      .get(ctx.path + '/messages')
      .set(auth(ctx.traineeToken));
    expect(result.body.messages).toHaveLength(2);
    for (const message of result.body.messages) {
      expect(message).toMatchObject({ kind: 'text', body: '该内容已被移除', removed: true });
      for (const key of [
        'image_url',
        'video_url',
        'poster_url',
        'attachment_id',
        'video_id',
        'set_ref',
        'exercise_ref',
      ]) {
        expect(message).not.toHaveProperty(key);
      }
    }
  } finally {
    mail.mockRestore();
  }
});

it('student unbind ends the same bond, rejects repeats and keeps chat history on rebind', async () => {
  const ctx = await setup();
  const sent = await ctx.send(ctx.coachToken, 'history');
  const unbind = () => request(ctx.app).post('/student/unbind').set(auth(ctx.traineeToken));
  expect((await unbind()).status).toBe(200);
  expect((await unbind()).status).toBe(409);
  const ended = await ctx.db
    .selectFrom('bind_requests')
    .selectAll()
    .where('status', '=', 'ended')
    .executeTakeFirstOrThrow();
  expect(ended.ended_at).toBeInstanceOf(Date);
  expect((await ctx.send(ctx.coachToken, 'after unbind')).status).toBe(403);
  await ctx.db
    .insertInto('bind_requests')
    .values({
      student_id: ids.trainee,
      coach_id: ids.coach,
      status: 'accepted',
      expired_at: new Date(),
    })
    .execute();
  const history = await request(ctx.app)
    .get(ctx.path + '/messages')
    .set(auth(ctx.traineeToken));
  expect(history.body.messages[0]).toMatchObject({ id: sent.body.message.id, body: 'history' });
});

it('filters NFKC and case in both chat directions while allowing contact details and expiring the word list', async () => {
  const ctx = await setup();
  const clock = vi.spyOn(Date, 'now');
  try {
    expect((await ctx.send(ctx.traineeToken, 'bad')).status).toBe(201);
    await ctx.db.insertInto('coach_review_words').values({ word: 'ＢaD' }).execute();
    clock.mockReturnValue(Date.now() + 60001);
    for (const token of [ctx.traineeToken, ctx.coachToken]) {
      const blocked = await ctx.send(token, 'has bＡd word');
      expect(blocked.status).toBe(422);
      expect(blocked.body).toEqual({ error: 'CONTENT_BLOCKED' });
      expect(
        (await ctx.send(token, '微信 wx123 QQ 123456 13800000001 https://example.com')).status,
      ).toBe(201);
    }
    const history = await request(ctx.app)
      .get(ctx.path + '/messages')
      .set(auth(ctx.traineeToken));
    expect(history.body.messages).toHaveLength(3);
  } finally {
    clock.mockRestore();
  }
});

it('rejects an issued coach token within 30 seconds while the student can still read and write', async () => {
  const ctx = await setup();
  const clock = vi.spyOn(Date, 'now');
  try {
    const plan = await createPublishedPlan(ctx);
    const draft = await createPublishedPlan(ctx);
    await ctx.db
      .updateTable('plans')
      .set({ status: 'draft', start_date: '2026-06-01', end_date: '2026-06-28' })
      .where('id', '=', draft.planId)
      .execute();
    const suspend = await request(ctx.app)
      .post('/admin/users/' + ids.coach + '/suspend')
      .set(ctx.admin);
    expect(suspend.status).toBe(200);
    clock.mockReturnValue(Date.now() + 30000);
    const publishDraft = () =>
      request(ctx.app)
        .post('/plans/' + draft.planId + '/publish')
        .set(auth(ctx.coachToken));
    const publish = await publishDraft();
    expect(publish.status).toBe(401);
    expect(publish.body.error).toBe('ACCOUNT_SUSPENDED');
    expect(
      await ctx.db
        .selectFrom('plans')
        .select('status')
        .where('id', '=', draft.planId)
        .executeTakeFirst(),
    ).toEqual({ status: 'draft' });
    for (const path of [ctx.path + '/messages', '/coach/feedback', '/plans']) {
      const denied = await request(ctx.app).post(path).set(auth(ctx.coachToken)).send({});
      expect(denied.status).toBe(401);
      expect(denied.body).toEqual({ error: 'ACCOUNT_SUSPENDED' });
    }
    const student = auth(ctx.traineeToken);
    expect(
      (
        await request(ctx.app)
          .get('/plans/' + plan.planId)
          .set(student)
      ).status,
    ).toBe(200);
    const log = await request(ctx.app).post('/sets/log').set(student).send({
      plan_exercise_id: plan.planExerciseId,
      set_index: 1,
      logged_date: '2026-05-15',
      weight_kg: '100.00',
      reps: 5,
      completed: true,
    });
    expect(log.status).toBe(201);
    const records = await request(ctx.app)
      .get('/students/' + ids.trainee + '/sets?from=2026-05-15&to=2026-05-16')
      .set(student);
    expect(records.body.logs).toContainEqual(expect.objectContaining({ id: log.body.id, reps: 5 }));
    const sent = await ctx.send(ctx.traineeToken, 'still training');
    expect(sent.status).toBe(201);
    expect(
      (
        await request(ctx.app)
          .get(ctx.path + '/messages')
          .set(auth(ctx.traineeToken))
      ).body.messages[0].body,
    ).toBe('still training');
    expect(
      (
        await request(ctx.app)
          .post('/admin/users/' + ids.coach + '/restore')
          .set(ctx.admin)
      ).status,
    ).toBe(200);
    clock.mockReturnValue(Date.now() + 60000);
    expect((await ctx.send(ctx.coachToken, 'back')).status).toBe(201);
    expect((await publishDraft()).status).toBe(200);
  } finally {
    clock.mockRestore();
  }
});

it('retains the suspension snapshot and shares retries during an outage, including cold start', async () => {
  let offline = true;
  let reads = 0;
  const ctx = await makeContext(undefined, {
    afterQuery: (query) => {
      if (query.includes('"suspended_at" is not null')) {
        reads++;
        if (offline) throw new Error('test database offline');
      }
      return Promise.resolve();
    },
  });
  const list = (token: string) => request(ctx.app).get('/conversations').set(auth(token));
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    expect((await list(ctx.traineeToken)).status).toBe(503);
    expect((await list(ctx.coachToken)).status).toBe(503);
    expect(reads).toBe(1);
    await ctx.db
      .updateTable('users')
      .set({ suspended_at: new Date() })
      .where('id', '=', ids.coach)
      .execute();
    offline = false;
    clock.mockReturnValue(start + 5000);
    expect((await list(ctx.coachToken)).status).toBe(401);
    offline = true;
    clock.mockReturnValue(start + 35000);
    const responses = await Promise.all([list(ctx.traineeToken), list(ctx.coachToken)]);
    expect(responses.map((r) => r.status)).toEqual([200, 401]);
    expect((await list(ctx.traineeToken)).status).toBe(200);
    expect(reads).toBe(3);
    offline = false;
    await ctx.db
      .updateTable('users')
      .set({ suspended_at: null })
      .where('id', '=', ids.coach)
      .execute();
    clock.mockReturnValue(start + 40000);
    expect((await list(ctx.coachToken)).status).toBe(200);
    expect(reads).toBe(4);
  } finally {
    clock.mockRestore();
  }
});

it('keeps filtering with the last word list when refresh fails and retries after backoff', async () => {
  let offline = false;
  let reads = 0;
  const ctx = await makeContext(undefined, {
    afterQuery: (query) => {
      if (query.startsWith('select "id", "word" from "coach_review_words"')) {
        reads++;
        if (offline) throw new Error('test database offline');
      }
      return Promise.resolve();
    },
  });
  await ctx.db.insertInto('coach_review_words').values({ word: 'bad' }).execute();
  await createPublishedPlan(ctx);
  const post = (text: string) =>
    request(ctx.app)
      .post('/coach/feedback')
      .set(auth(ctx.coachToken))
      .send({ day_date: '2026-05-01', student_id: ids.trainee, text });
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    expect((await post('bad')).status).toBe(422);
    await ctx.db.deleteFrom('coach_review_words').execute();
    clock.mockReturnValue(start + 60000);
    offline = true;
    expect((await post('bad')).body.error).toBe('CONTENT_BLOCKED');
    const allowed = await post('ok');
    expect(allowed.status).toBe(201);
    expect(reads).toBe(2);
    offline = false;
    clock.mockReturnValue(start + 65000);
    expect((await post('bad')).status).toBe(201);
    const events = await ctx.db.selectFrom('content_filter_events').selectAll().execute();
    expect(events.filter((event) => event.event_type === 'hit')).toHaveLength(2);
    expect(events.filter((event) => event.event_type === 'filter_unavailable')).toEqual([
      expect.objectContaining({
        location: 'feedback',
        request_id: allowed.headers['x-request-id'],
      }),
    ]);
  } finally {
    clock.mockRestore();
  }
});

async function seedAnnotatedFeedback(ctx: Awaited<ReturnType<typeof setup>>) {
  const attachments = await ctx.db
    .insertInto('attachments')
    .values([
      {
        owner_id: ids.trainee,
        kind: 'set_video',
        oss_key: 'evidence/video',
        content_type: 'video/mp4',
        size_bytes: 100,
        part_count: 1,
        status: 'ready',
      },
      {
        owner_id: ids.coach,
        kind: 'chat_image',
        oss_key: 'evidence/annotation',
        content_type: 'image/png',
        size_bytes: 100,
        part_count: 1,
        status: 'ready',
      },
    ])
    .returning('id')
    .execute();
  const [videoAttachment, annotation] = attachments;
  if (!videoAttachment || !annotation) throw new Error('missing evidence fixtures');
  const video = videoAttachment.id;
  const source = await request(ctx.app)
    .post(ctx.path + '/messages')
    .set(auth(ctx.coachToken))
    .send({ kind: 'image', attachment_id: annotation.id, client_id: randomUUID() });
  expect(source.status).toBe(201);
  const annotated = await ctx.db
    .insertInto('video_markers')
    .values({
      video_id: video,
      coach_id: ids.coach,
      time_ms: 900,
      note: 'original',
      attachment_id: annotation.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const plain = await ctx.db
    .insertInto('video_markers')
    .values({
      video_id: video,
      coach_id: ids.coach,
      time_ms: 1200,
      note: 'plain',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await ctx.db
    .insertInto('video_markers')
    .values({
      video_id: video,
      coach_id: ids.otherCoach,
      time_ms: 100,
      note: 'other coach',
    })
    .execute();
  const feedback = await ctx.db
    .insertInto('feedback')
    .values({
      coach_id: ids.coach,
      student_id: ids.trainee,
      text: 'feedback',
      video_id: video,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { video, source, annotated, plain, feedback };
}

it('preserves the reported coach’s marker notes and annotation images as they were at submission', async () => {
  const ctx = await setup();
  const { video, source, annotated, plain, feedback } = await seedAnnotatedFeedback(ctx);
  const mail = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  try {
    const reportFeedback = () => ctx.submit([{ kind: 'feedback', id: feedback.id }]);
    const original = await reportFeedback();
    expect(original.status).toBe(201);
    await ctx.db
      .updateTable('messages')
      .where('id', '=', source.body.message.id as string)
      .set({ removed_at: new Date() })
      .execute();
    const afterImageRemoval = await reportFeedback();
    expect(afterImageRemoval.status).toBe(201);
    await ctx.db
      .insertInto('feedback')
      .values({
        coach_id: ids.coach,
        student_id: ids.trainee,
        video_id: video,
        text: 'previously removed feedback',
        removed_at: new Date(),
      })
      .execute();
    const afterFeedbackRemoval = await reportFeedback();
    expect(afterFeedbackRemoval.status).toBe(201);
    await ctx.db.deleteFrom('video_markers').where('video_id', '=', video).execute();
    const open = await request(ctx.app).get('/admin/reports').set(ctx.admin);
    const reports = open.body.reports as { id: string; items: { markers: unknown[] }[] }[];
    const reportedItem = (id: string) => reports.find((r) => r.id === id)?.items[0];
    expect.soft(reportedItem(afterImageRemoval.body.id)?.markers).toMatchObject([
      { id: annotated.id, note: 'original', annotation_url: null },
      { id: plain.id, annotation_url: null },
    ]);
    expect.soft(reportedItem(afterFeedbackRemoval.body.id)?.markers).toEqual([]);
    expect(reportedItem(original.body.id)).toMatchObject({
      text: 'feedback',
      markers: [
        {
          id: annotated.id,
          time_ms: 900,
          note: 'original',
          annotation_url: expect.stringContaining('evidence/annotation?expires=900'),
        },
        { id: plain.id, time_ms: 1200, note: 'plain', annotation_url: null },
      ],
    });
  } finally {
    mail.mockRestore();
  }
});

it.each(['before', 'after'] as const)(
  'handles a deletion committed %s the new report reads feedback evidence',
  async (order) => {
    // Run the real decision endpoint while the new report is still in its transaction.
    // afterQuery fires after the DB has materialized rows, before the caller receives them.
    let decide: (() => Promise<void>) | undefined;
    const ctx = await setup(async (query) => {
      const boundary = order === 'before' ? 'from "content_reports"' : 'from "feedback" as "f"';
      if (!decide || !query.startsWith('select') || !query.includes(boundary)) return;
      const run = decide;
      decide = undefined;
      await run();
    });
    const { feedback, annotated, plain } = await seedAnnotatedFeedback(ctx);
    const submit = () => ctx.submit([{ kind: 'feedback', id: feedback.id }]);
    const mail = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
    try {
      const original = await submit();
      expect(original.status).toBe(201);
      decide = async () => {
        const decision = await request(ctx.app)
          .post('/admin/reports/' + String(original.body.id) + '/decision')
          .set(ctx.admin)
          .send({ action: 'delete' });
        expect(decision.status).toBe(200);
      };
      const concurrent = await submit();
      expect(decide).toBeUndefined();
      const open = await request(ctx.app).get('/admin/reports').set(ctx.admin);
      expect(open.status).toBe(200);
      if (order === 'before') {
        expect(concurrent.status).toBe(422);
        expect(concurrent.body.error).toBe('INVALID_REPORT_ITEM');
        expect(open.body.reports).toEqual([]);
      } else {
        expect(concurrent.status).toBe(201);
        expect(open.body.reports).toMatchObject([
          {
            id: concurrent.body.id,
            items: [
              {
                id: feedback.id,
                removed: true,
                text: 'feedback',
                video_url: expect.stringContaining('evidence/video?expires=900'),
                markers: [
                  {
                    id: annotated.id,
                    time_ms: 900,
                    note: 'original',
                    annotation_url: expect.stringContaining('evidence/annotation?expires=900'),
                  },
                  { id: plain.id, time_ms: 1200, note: 'plain', annotation_url: null },
                ],
              },
            ],
          },
        ]);
      }
    } finally {
      mail.mockRestore();
    }
  },
);

it('ends both legacy accepted bonds and cancels both evaluations in one student unbind', async () => {
  const ctx = await makeContext();
  const bonds = await ctx.db
    .selectFrom('bind_requests')
    .selectAll()
    .where('student_id', '=', ids.trainee)
    .where('status', '=', 'accepted')
    .execute();
  expect(bonds).toHaveLength(2);
  await ctx.db
    .insertInto('evaluation_periods')
    .values(
      bonds.map((bond) => ({
        bind_request_id: bond.id,
        coach_id: bond.coach_id,
        student_id: ids.trainee,
        expected_end_at: new Date(),
      })),
    )
    .execute();
  const unbind = () => request(ctx.app).post('/student/unbind').set(auth(ctx.traineeToken));
  expect((await unbind()).status).toBe(200);
  const ended = await ctx.db
    .selectFrom('bind_requests')
    .select(['status', 'ended_at'])
    .where('student_id', '=', ids.trainee)
    .execute();
  expect(ended).toEqual(bonds.map(() => ({ status: 'ended', ended_at: expect.any(Date) })));
  const evaluations = await ctx.db
    .selectFrom('evaluation_periods')
    .select(['completion_type', 'completed_at'])
    .where('student_id', '=', ids.trainee)
    .execute();
  expect(evaluations).toEqual(
    bonds.map(() => ({ completion_type: 'cancelled', completed_at: expect.any(Date) })),
  );
  expect((await unbind()).status).toBe(409);
});

it('sorts report items by snapshot sent_at and then id for ties', async () => {
  const ctx = await setup();
  const idsByTime = [
    'a0000000-0000-4000-8000-000000000002',
    'a0000000-0000-4000-8000-000000000003',
    'a0000000-0000-4000-8000-000000000001',
  ];
  await ctx.db
    .insertInto('feedback')
    .values(
      idsByTime.map((id, index) => ({
        id,
        coach_id: ids.coach,
        student_id: ids.trainee,
        text: 'feedback',
        posted_at: new Date(index < 2 ? '2026-01-01' : '2026-02-01'),
      })),
    )
    .execute();
  const mail = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  try {
    expect(
      (await ctx.submit([...idsByTime].reverse().map((id) => ({ kind: 'feedback', id })))).status,
    ).toBe(201);
  } finally {
    mail.mockRestore();
  }
  const open = await request(ctx.app).get('/admin/reports').set(ctx.admin);
  expect(open.body.reports[0].items.map((item: { id: string }) => item.id)).toEqual(idsByTime);
});

it.each(['cold', 'hot'] as const)(
  'bounds a hanging %s suspension read and shares the backoff',
  async (cache) => {
    let hanging = cache === 'cold';
    let reads = 0;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const ctx = await makeContext(undefined, {
      afterQuery: async (query) => {
        if (query.includes('"suspended_at" is not null')) {
          reads++;
          if (hanging) await gate;
        }
      },
    });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const list = () => request(ctx.app).get('/conversations').set(auth(ctx.traineeToken));
    try {
      if (cache === 'hot') {
        await ctx.db
          .updateTable('users')
          .set({ suspended_at: new Date() })
          .where('id', '=', ids.trainee)
          .execute();
        expect((await list()).status).toBe(401);
        await ctx.db
          .updateTable('users')
          .set({ suspended_at: null })
          .where('id', '=', ids.trainee)
          .execute();
        clock.mockReturnValue(start + 30000);
        hanging = true;
      }
      const response = await list();
      expect(response.status).toBe(cache === 'hot' ? 401 : 503);
      if (cache === 'cold') expect(String(response.headers['retry-after'])).toBe('5');
      expect((await list()).status).toBe(response.status);
      expect(reads).toBe(cache === 'hot' ? 2 : 1);
      hanging = false;
      clock.mockReturnValue(Date.now() + 5000);
      expect((await list()).status).toBe(200);
      expect(reads).toBe(cache === 'hot' ? 3 : 2);
    } finally {
      resume();
      clock.mockRestore();
    }
  },
);

it('replays an existing message while the word list is unavailable', async () => {
  const cause = new Error('word list unavailable');
  const logger = pino({ level: 'silent' });
  const error = vi.spyOn(logger, 'error');
  let reads = 0;
  const ctx = await setup((query) => {
    if (query.startsWith('select "id", "word" from "coach_review_words"')) {
      reads++;
      throw cause;
    }
    return Promise.resolve();
  }, logger);
  const clientId = randomUUID();
  const original = await ctx.db
    .insertInto('messages')
    .values({
      conversation_id: ctx.conversationId,
      sender_id: ids.coach,
      client_id: clientId,
      seq: 1,
      kind: 'text',
      body: 'original',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const send = (id: string) =>
    request(ctx.app)
      .post(ctx.path + '/messages')
      .set(auth(ctx.coachToken))
      .send({ kind: 'text', body: 'retry', client_id: id });
  const replay = await send(clientId);
  expect(replay.status).toBe(200);
  expect(replay.body.message).toMatchObject({ id: original.id, body: 'original', seq: 1 });
  expect(reads).toBe(0);
  const sent = await send(randomUUID());
  expect(sent.status).toBe(201);
  const history = await request(ctx.app)
    .get(ctx.path + '/messages')
    .set(auth(ctx.traineeToken));
  expect(history.body.messages).toContainEqual(
    expect.objectContaining({ id: sent.body.message.id, body: 'retry' }),
  );
  expect(reads).toBe(1);
  const another = await send(randomUUID());
  expect(another.status).toBe(201);
  const events = await ctx.db.selectFrom('content_filter_events').selectAll().execute();
  expect(events).toHaveLength(2);
  for (const response of [sent, another]) {
    expect(events).toContainEqual(
      expect.objectContaining({
        user_id: ids.coach,
        location: 'chat',
        event_type: 'filter_unavailable',
        word_id: null,
        request_id: response.headers['x-request-id'],
      }),
    );
  }
  expect(reads).toBe(1);
  expect(error.mock.calls).toEqual([[{ err: cause }, 'content_filter_words_unavailable']]);
});
