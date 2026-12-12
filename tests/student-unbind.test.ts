import { expect, it } from 'vitest';

import { auth, createEvaluationPeriod, ids, makeContext } from './helpers/bindEval';
import { supertestApp } from './helpers/supertest';

it.each(['same', 'different'])(
  'a stale student confirmation preserves the new binding and evaluation with the %s coach',
  async (coach) => {
    const ctx = await makeContext();
    const api = supertestApp(ctx.app);
    const student = auth(ctx.boundStudentToken);
    const mine = () => api.get('/bind-requests/mine').set(student).expect(200);
    const first = (await mine()).body.bind_request;
    expect(first).toMatchObject({ status: 'accepted', id: ids.acceptedBindRequest });

    await api
      .post(`/coach/students/${ids.boundStudent}/unbind`)
      .set(auth(ctx.coachToken))
      .expect(200);
    const nextCoach = auth(coach === 'same' ? ctx.coachToken : ctx.otherCoachToken);
    const invite = await api
      .post('/coach/invite-codes')
      .set(nextCoach)
      .send({ type: 'personal_permanent' })
      .expect(201);
    const applied = await api
      .post('/bind-requests')
      .set(student)
      .send({ code: invite.body.code, display_name: 'Student' })
      .expect(201);
    const nextId = String(applied.body.id);
    expect(nextId).not.toBe(first.id);
    await api
      .post(`/coach/bind-requests/${nextId}/accept`)
      .set(nextCoach)
      .send({ skip_evaluation: false })
      .expect(200);

    await api
      .post('/student/unbind')
      .set(student)
      .send({ expected_binding_id: first.id })
      .expect(409, { error: 'BINDING_CHANGED' });
    expect((await mine()).body.bind_request).toMatchObject({ id: nextId, status: 'accepted' });
    const evaluation = await api.get('/students/me/evaluation').set(student).expect(200);
    expect(evaluation.body).toMatchObject({ bind_request_id: nextId, in_progress: true });
  },
);

it('leaves both accepted bindings and their evaluations intact when the student names one', async () => {
  const ctx = await makeContext();
  const api = supertestApp(ctx.app);
  const student = auth(ctx.boundStudentToken);
  const other = await ctx.db
    .insertInto('bind_requests')
    .values({
      student_id: ids.boundStudent,
      coach_id: ids.otherCoach,
      status: 'accepted',
      submitted_at: new Date('2020-01-01'),
      expired_at: new Date('2020-01-08'),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await createEvaluationPeriod(ctx);
  await createEvaluationPeriod(ctx, { coachId: ids.otherCoach, bindRequestId: other.id });
  const mine = () => api.get('/bind-requests/mine').set(student).expect(200);
  expect((await mine()).body.bind_request.id).toBe(ids.acceptedBindRequest);

  await api
    .post('/student/unbind')
    .set(student)
    .send({ expected_binding_id: ids.acceptedBindRequest })
    .expect(409, { error: 'BINDING_CHANGED' });

  expect((await mine()).body.bind_request).toMatchObject({
    id: ids.acceptedBindRequest,
    status: 'accepted',
  });
  for (const token of [ctx.coachToken, ctx.otherCoachToken]) {
    const evaluation = await api
      .get(`/coach/students/${ids.boundStudent}/evaluation`)
      .set(auth(token))
      .expect(200);
    expect(evaluation.body.in_progress).toBe(true);
  }
});

it('does not end an accepted binding when /mine has moved to a newer application', async () => {
  const ctx = await makeContext();
  const api = supertestApp(ctx.app);
  const student = auth(ctx.boundStudentToken);
  await createEvaluationPeriod(ctx);
  await ctx.db
    .insertInto('bind_requests')
    .values({
      student_id: ids.boundStudent,
      coach_id: ids.otherCoach,
      status: 'pending',
      submitted_at: new Date('2098-01-01'),
      expired_at: new Date('2099-01-01'),
    })
    .execute();
  const mine = await api.get('/bind-requests/mine').set(student).expect(200);
  expect(mine.body.bind_request.status).toBe('pending');
  await api
    .post('/student/unbind')
    .set(student)
    .send({ expected_binding_id: ids.acceptedBindRequest })
    .expect(409, { error: 'BINDING_CHANGED' });
  const evaluation = await api.get('/students/me/evaluation').set(student).expect(200);
  expect(evaluation.body.in_progress).toBe(true);
});

it('never treats malformed or unparsed confirmation data as a legacy unbind', async () => {
  const ctx = await makeContext();
  const api = supertestApp(ctx.app);
  const student = auth(ctx.boundStudentToken);
  const unbind = () => api.post('/student/unbind').set(student);
  for (const body of [
    { expected_binding_id: null },
    { expected_binding_id: 'invalid' },
    { expectedBindingId: ids.acceptedBindRequest },
  ]) {
    await unbind().send(body).expect(400);
  }
  await unbind().type('text').send('{"expected_binding_id":"invalid"}').expect(415);
  const mine = await api.get('/bind-requests/mine').set(student).expect(200);
  expect(mine.body.bind_request.status).toBe('accepted');
});

it('accepts only the owning student once and cancels the matching evaluation', async () => {
  const ctx = await makeContext();
  const api = supertestApp(ctx.app);
  const student = auth(ctx.boundStudentToken);
  await createEvaluationPeriod(ctx);
  const unbind = (token: string) =>
    api
      .post('/student/unbind')
      .set(auth(token))
      .send({ expected_binding_id: ids.acceptedBindRequest });
  await unbind(ctx.freeStudentToken).expect(409, { error: 'BINDING_CHANGED' });
  await unbind(ctx.boundStudentToken).expect(200, {});
  await unbind(ctx.boundStudentToken).expect(409, { error: 'BINDING_CHANGED' });
  const mine = await api.get('/bind-requests/mine').set(student).expect(200);
  expect(mine.body.bind_request).toMatchObject({
    status: 'cancelled',
    ended_at: expect.any(String),
  });
  const evaluation = await api.get('/students/me/evaluation').set(student).expect(200);
  expect(evaluation.body).toMatchObject({
    bind_request_id: ids.acceptedBindRequest,
    completion_type: 'cancelled',
    in_progress: false,
  });
});

it.each(['empty body', 'empty object'])('retains the old responses for %s', async (shape) => {
  const ctx = await makeContext();
  const api = supertestApp(ctx.app);
  const unbind = () => {
    const req = api.post('/student/unbind').set(auth(ctx.boundStudentToken));
    return shape === 'empty body' ? req : req.send({});
  };
  await unbind().expect(200, {});
  await unbind().expect(409, { error: 'NO_ACTIVE_BINDING' });
});
