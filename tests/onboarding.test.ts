import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createApp } from '../src/app';
import { auth, config, ids, makeContext, type TestContext } from './helpers/bindEval';
import { supertestApp as request } from './helpers/supertest';

const fullProfile = {
  unit_preference: 'kg',
  gender: 'male',
  birth_date: '2001-03-12',
  height_cm: '178',
  weight_kg: '83',
  training_years: 3,
  squat_stance: 'low_bar',
  deadlift_style: 'conventional',
  bench_grip: 'standard',
  squat_1rm_kg: '180',
  bench_1rm_kg: '120',
  deadlift_1rm_kg: '220',
  training_days: ['mon', 'wed', 'fri', 'sat'],
  gym_tier: 'commercial',
  equipment_overrides: ['smith_machine'],
  daily_life_intensity: 3,
  life_stress: 4,
  recovery_speed: 3,
  sleep_hours: 3,
  muscle_groups_to_strengthen: ['quad', 'hamstring', 'shoulder'],
  injury_notes: '左肩撞击综合征',
  injury_areas: ['shoulder'],
  is_competing: true,
  competition_date: '2026-07-25',
  target_weight_class: 'IPF 83kg',
  note_to_coach: '想突破 200kg 深蹲',
};

const requiredProfile = {
  unit_preference: 'kg',
  gender: 'male',
  birth_date: '2001-03-12',
  height_cm: '178',
  weight_kg: '83',
  training_years: 0,
  squat_stance: 'low_bar',
  deadlift_style: 'conventional',
  squat_1rm_kg: '180',
  bench_1rm_kg: '120',
  deadlift_1rm_kg: '220',
  is_competing: false,
};

const relaxedFields = {
  gym_tier: null,
  daily_life_intensity: null,
  life_stress: null,
  recovery_speed: null,
  sleep_hours: null,
};

async function putOnboarding(ctx: TestContext, token: string, body: Record<string, unknown>) {
  return request(ctx.app).put('/students/me/onboarding').set(auth(token)).send(body);
}

const injury = { injury_areas: fullProfile.injury_areas, injury_notes: fullProfile.injury_notes };
const profilePath = `/students/${ids.boundStudent}/onboarding`;
const consentPath = '/students/me/injury-consent';
const hiddenInjury = { injury_areas: [], injury_notes: null };

describe('injury consent', () => {
  const grant = { notice_version: 'v2.2', platform: 'ios' };

  it.each([true, false])(
    'keeps the historical profile readable by an ended coach when enforced=%s',
    async (enforced) => {
      const ctx = await makeContext(undefined, { INJURY_CONSENT_ENFORCED: enforced });
      const api = request(ctx.app);
      const coach = auth(ctx.coachToken);
      const student = auth(ctx.boundStudentToken);
      await api.put(consentPath).set(student).send(grant).expect(204);
      await api.put('/students/me/onboarding').set(student).send({ training_years: 3 }).expect(200);
      await api.post(`/coach/students/${ids.boundStudent}/unbind`).set(coach).expect(200);
      await api.put('/students/me/onboarding').set(student).send(injury).expect(200);
      const history = await api.get(profilePath).set(coach).expect(200);
      expect(history.body).toMatchObject({
        training_years: 3,
        ...(enforced ? hiddenInjury : injury),
      });
    },
  );

  async function formerCoachWithInvite() {
    const ctx = await makeContext(undefined, { INJURY_CONSENT_ENFORCED: true });
    const api = request(ctx.app);
    const coach = auth(ctx.coachToken);
    const student = auth(ctx.boundStudentToken);
    await api.put(consentPath).set(student).send(grant).expect(204);
    await api.put('/students/me/onboarding').set(student).send(injury).expect(200);
    await api.post(`/coach/students/${ids.boundStudent}/unbind`).set(coach).expect(200);
    const invite = await api
      .post('/coach/invite-codes')
      .set(coach)
      .send({ type: 'personal_permanent' })
      .expect(201);
    const apply = () =>
      api
        .post('/bind-requests')
        .set(student)
        .send({ code: invite.body.code, display_name: '张三' })
        .expect(201);
    return { ctx, api, coach, student, apply };
  }

  it('restores injury access only while a new application to the former coach is live', async () => {
    const { ctx, api, coach, apply } = await formerCoachWithInvite();
    const application = await apply();
    expect((await api.get(profilePath).set(coach).expect(200)).body).toMatchObject(injury);
    await ctx.db
      .updateTable('bind_requests')
      .set({ expired_at: new Date(0) })
      .where('id', '=', application.body.id)
      .execute();
    expect((await api.get(profilePath).set(coach).expect(200)).body).toMatchObject(hiddenInjury);
    expect((await api.get('/coach/bind-requests').set(coach).expect(200)).body).toStrictEqual({
      bind_requests: [],
    });
  });

  it('never combines withdrawn injury data with a later application during a coach read', async () => {
    const { ctx, api, coach, student, apply } = await formerCoachWithInvite();
    // Interleave the student requests once the database has materialized the old profile.
    let reapplied = false;
    const db = ctx.db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        if (!reapplied && result.rows[0]?.injury_notes === injury.injury_notes) {
          await api.delete(`${consentPath}?reason=withdraw`).set(student).expect(204);
          await apply();
          reapplied = true;
        }
        return result;
      },
    });
    const reader = createApp({
      config: { ...config, INJURY_CONSENT_ENFORCED: true },
      db,
      logger: pino({ level: 'silent' }),
    });
    const history = await request(reader).get(profilePath).set(coach).expect(200);
    expect(reapplied).toBe(true);
    expect(history.body).toMatchObject(hiddenInjury);
  });

  it('restricts writes to the student and validates the notice, platform and reason', async () => {
    const ctx = await makeContext();
    const coach = auth(ctx.coachToken);
    const student = auth(ctx.selfTrainStudentToken);
    await request(ctx.app).put(consentPath).set(coach).send(grant).expect(403);
    await request(ctx.app).delete(`${consentPath}?reason=reject`).set(coach).expect(403);
    for (const body of [
      { ...grant, user_id: ids.boundStudent },
      { ...grant, platform: 'web' },
      { ...grant, notice_version: ' ' },
    ]) {
      await request(ctx.app).put(consentPath).set(student).send(body).expect(400);
    }
    const forged = await putOnboarding(ctx, ctx.selfTrainStudentToken, {
      injury_consent_at: new Date(),
    });
    expect(forged.status).toBe(400);
    await request(ctx.app).put(consentPath).set(student).send(grant).expect(204);
    await request(ctx.app).delete(consentPath).set(student).expect(400);
    await request(ctx.app).delete(`${consentPath}?reason=unknown`).set(student).expect(400);
    await request(ctx.app).delete(`${consentPath}?reason=withdraw`).set(student).expect(204);
    const events = await ctx.db.selectFrom('injury_consent_events').selectAll().execute();
    expect(events).toHaveLength(2);
    expect(events).toContainEqual(
      expect.objectContaining({ user_id: ids.selfTrainStudent, action: 'withdraw' }),
    );
  });

  it.each(['withdraw', 'reject'])(
    'clears injury data and appends one %s event even on retry',
    async (reason) => {
      const ctx = await makeContext(undefined, { INJURY_CONSENT_ENFORCED: true });
      const student = auth(ctx.boundStudentToken);
      const clear = () =>
        request(ctx.app).delete(`${consentPath}?reason=${reason}`).set(student).expect(204);
      await clear();
      await putOnboarding(ctx, ctx.boundStudentToken, { ...injury, training_years: 3 });
      if (reason === 'withdraw') {
        await request(ctx.app).put(consentPath).set(student).send(grant).expect(204);
      }
      await clear();
      await clear();
      const self = await request(ctx.app).get(profilePath).set(student).expect(200);
      expect(self.body).toMatchObject({
        ...hiddenInjury,
        training_years: 3,
        injury_consent: { status: 'none', granted_at: null, notice_version: null },
      });
      const coach = await request(ctx.app).get(profilePath).set(auth(ctx.coachToken)).expect(200);
      expect(coach.body).toMatchObject(hiddenInjury);
      const row = await ctx.db
        .selectFrom('student_onboarding_profiles')
        .selectAll()
        .where('user_id', '=', ids.boundStudent)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        ...hiddenInjury,
        injury_consent_at: null,
        injury_consent_version: null,
        injury_consent_platform: null,
      });
      const events = await ctx.db
        .selectFrom('injury_consent_events')
        .select(['action', 'notice_version', 'platform'])
        .where('user_id', '=', ids.boundStudent)
        .execute();
      expect(events).toHaveLength(reason === 'withdraw' ? 2 : 1);
      expect(events).toContainEqual(
        reason === 'withdraw'
          ? { action: 'withdraw', ...grant }
          : { action: 'reject', notice_version: null, platform: null },
      );
      await request(ctx.app).put(consentPath).set(student).send(grant).expect(204);
      const restored = await request(ctx.app).get(profilePath).set(student).expect(200);
      expect(restored.body).toMatchObject({
        ...hiddenInjury,
        injury_consent: { status: 'granted' },
      });
      const newInjury = { injury_areas: ['knee'], injury_notes: '右膝不适' };
      const saved = await putOnboarding(ctx, ctx.boundStudentToken, newInjury);
      expect(saved.status).toBe(200);
      const readBack = await request(ctx.app)
        .get(profilePath)
        .set(auth(ctx.coachToken))
        .expect(200);
      expect(readBack.body).toMatchObject(newInjury);
    },
  );

  it.each(['missing', 'none', 'pending', 'granted'])(
    'preserves both complete legacy coach responses for %s when enforcement is off',
    async (state) => {
      const now = '2026-12-14T10:00:00.000Z';
      const expires = '2026-12-21T10:00:00.000Z';
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const ctx = await makeContext(undefined, { INJURY_CONSENT_ENFORCED: false });
      const api = request(ctx.app);
      const student = auth(ctx.boundStudentToken);
      const requestId = '80000000-0000-4000-8000-000000000002';
      await ctx.db
        .insertInto('bind_requests')
        .values({
          id: requestId,
          coach_id: ids.otherCoach,
          student_id: ids.boundStudent,
          status: 'pending',
          submitted_at: new Date(now),
          expired_at: new Date(expires),
        })
        .execute();
      const hasInjury = state === 'pending' || state === 'granted';
      if (state !== 'missing') {
        await api
          .put('/students/me/onboarding')
          .set(student)
          .send({ training_years: 3, ...(hasInjury ? injury : {}) })
          .expect(200);
      }
      if (state === 'granted') await api.put(consentPath).set(student).send(grant).expect(204);

      const shared = {
        gender: null,
        birth_date: null,
        height_cm: null,
        weight_kg: null,
        training_years: state === 'missing' ? null : 3,
        squat_1rm_kg: null,
        bench_1rm_kg: null,
        deadlift_1rm_kg: null,
        squat_stance: null,
        deadlift_style: null,
        bench_grip: null,
        training_days: null,
        injury_notes: hasInjury ? injury.injury_notes : null,
        injury_areas: hasInjury ? injury.injury_areas : null,
        muscle_groups_to_strengthen: null,
        gym_tier: null,
        is_competing: null,
        competition_event: 'three_lift',
        competition_date: null,
        target_weight_class: null,
        note_to_coach: null,
      };
      const detail = await api
        .get(profilePath)
        .set(auth(ctx.coachToken))
        .expect(state === 'missing' ? 404 : 200);
      expect(detail.body).toStrictEqual(
        state === 'missing'
          ? { error: 'ONBOARDING_NOT_FOUND' }
          : {
              ...shared,
              user_id: ids.boundStudent,
              unit_preference: null,
              equipment_overrides: null,
              daily_life_intensity: null,
              life_stress: null,
              recovery_speed: null,
              sleep_hours: null,
              completed_at: null,
              created_at: now,
              updated_at: now,
              upload_attachment_ids: [],
            },
      );
      const queue = await api
        .get('/coach/bind-requests')
        .set(auth(ctx.otherCoachToken))
        .expect(200);
      expect(queue.body).toStrictEqual({
        bind_requests: [
          {
            id: requestId,
            student_id: ids.boundStudent,
            display_name: 'Bound Student',
            previously_ended_at: null,
            masked_phone: '138****5004',
            invite_code: null,
            submitted_at: now,
            expired_at: expires,
            onboarding: { ...shared, completed: false, upload_count: 0 },
          },
        ],
      });
    },
  );

  it.each([true, false])('filters binding summaries when enforced=%s', async (enforced) => {
    const ctx = await makeContext(undefined, { INJURY_CONSENT_ENFORCED: enforced });
    const coach = auth(ctx.coachToken);
    const student = auth(ctx.freeStudentToken);
    const code = await request(ctx.app)
      .post('/coach/invite-codes')
      .set(coach)
      .send({ type: 'personal_permanent' });
    await request(ctx.app)
      .post('/bind-requests')
      .set(student)
      .send({ code: code.body.code, display_name: '张三' });
    const queue = async (): Promise<unknown> => {
      const result = await request(ctx.app).get('/coach/bind-requests').set(coach).expect(200);
      return result.body.bind_requests[0].onboarding;
    };
    expect
      .soft(await queue())
      .toMatchObject({ injury_areas: enforced ? [] : null, injury_notes: null });
    await putOnboarding(ctx, ctx.freeStudentToken, injury);
    expect(await queue()).toMatchObject(enforced ? hiddenInjury : injury);
    const detail = await request(ctx.app)
      .get(`/students/${ids.freeStudent}/onboarding`)
      .set(coach)
      .expect(200);
    expect(detail.body).toMatchObject(enforced ? hiddenInjury : injury);
    await request(ctx.app)
      .put(consentPath)
      .set(student)
      .send({ ...grant, platform: 'android' })
      .expect(204);
    expect(await queue()).toMatchObject(injury);
  });

  it.each([true, false])(
    'filters the bound coach profile only when enforced=%s',
    async (enforced) => {
      const ctx = await makeContext(undefined, { INJURY_CONSENT_ENFORCED: enforced });
      const coachRead = () =>
        request(ctx.app).get(profilePath).set(auth(ctx.coachToken)).expect(200);
      const saved = await putOnboarding(ctx, ctx.boundStudentToken, {
        ...injury,
        training_years: 2,
      });
      expect(saved.status).toBe(200);
      const pending = await coachRead();
      expect(pending.body).toMatchObject({
        training_years: 2,
        ...(enforced ? hiddenInjury : injury),
      });
      expect(pending.body).not.toHaveProperty('injury_consent');
      await putOnboarding(ctx, ctx.boundStudentToken, { injury_areas: null, injury_notes: null });
      expect((await coachRead()).body.injury_areas).toEqual(enforced ? [] : null);
      await putOnboarding(ctx, ctx.boundStudentToken, injury);
      await request(ctx.app)
        .put(consentPath)
        .set(auth(ctx.boundStudentToken))
        .send(grant)
        .expect(204);
      expect((await coachRead()).body).toMatchObject(injury);
    },
  );

  it('grants before the first onboarding save and keeps the original grant on retries', async () => {
    const ctx = await makeContext();
    const student = auth(ctx.boundStudentToken);
    await request(ctx.app).put(consentPath).set(student).send(grant).expect(204);
    const first = await request(ctx.app).get(profilePath).set(student).expect(200);
    expect(first.body.injury_consent).toEqual({
      status: 'granted',
      granted_at: expect.any(String),
      notice_version: grant.notice_version,
    });
    await putOnboarding(ctx, ctx.boundStudentToken, injury);
    await request(ctx.app).put(consentPath).set(student).send(grant).expect(204);
    const again = await request(ctx.app).get(profilePath).set(student).expect(200);
    expect(again.body).toMatchObject({ ...injury, injury_consent: first.body.injury_consent });
    const events = await ctx.db.selectFrom('injury_consent_events').selectAll().execute();
    expect(events).toMatchObject([{ user_id: ids.boundStudent, action: 'grant', ...grant }]);
  });

  it('accepts legacy saves and shows the student pending for either injury field alone', async () => {
    const ctx = await makeContext(undefined, { INJURY_CONSENT_ENFORCED: true });
    const student = auth(ctx.boundStudentToken);
    for (const { status, ...fields } of [
      { status: 'none', injury_areas: [], injury_notes: null },
      { status: 'pending', injury_areas: ['knee'], injury_notes: null },
      { status: 'pending', injury_areas: null, injury_notes: '肩' },
    ]) {
      const saved = await putOnboarding(ctx, ctx.boundStudentToken, fields);
      expect(saved.status).toBe(200);
      const self = await request(ctx.app).get(profilePath).set(student).expect(200);
      expect(self.body).toMatchObject({
        ...fields,
        injury_consent: {
          status,
          granted_at: null,
          notice_version: null,
        },
      });
    }
  });
});

describe('student onboarding profile', () => {
  it('upserts step by step and merges partial submissions', async () => {
    const ctx = await makeContext();

    const step1 = await putOnboarding(ctx, ctx.boundStudentToken, {
      unit_preference: 'kg',
      gender: 'male',
      birth_date: '2001-03-12',
      height_cm: '178',
      weight_kg: '83.5',
    });
    expect(step1.status).toBe(200);
    expect(step1.body.unit_preference).toBe('kg');
    expect(step1.body.weight_kg).toBe('83.50');
    expect(step1.body.height_cm).toBe('178.0');
    expect(step1.body.training_years).toBeNull();
    expect(step1.body.completed_at).toBeNull();

    const step2 = await putOnboarding(ctx, ctx.boundStudentToken, {
      training_years: 3,
      squat_stance: 'low_bar',
      deadlift_style: 'conventional',
    });
    expect(step2.status).toBe(200);
    // Step 1 fields survive the step 2 upsert.
    expect(step2.body.unit_preference).toBe('kg');
    expect(step2.body.training_years).toBe(3);
    expect(step2.body.squat_stance).toBe('low_bar');
    expect(step2.body.bench_grip).toBeNull();
  });

  it('accepts an empty body as a row-creating no-op', async () => {
    const ctx = await makeContext();

    const response = await putOnboarding(ctx, ctx.boundStudentToken, {});
    expect(response.status).toBe(200);
    expect(response.body.user_id).toBe(ids.boundStudent);
    expect(response.body.completed_at).toBeNull();
  });

  it('replaces upload attachments wholesale', async () => {
    const ctx = await makeContext();
    const a = '90000000-0000-4000-8000-000000000001';
    const b = '90000000-0000-4000-8000-000000000002';
    const c = '90000000-0000-4000-8000-000000000003';

    const first = await putOnboarding(ctx, ctx.boundStudentToken, {
      upload_attachment_ids: [a, b],
    });
    expect(first.status).toBe(200);
    expect(first.body.upload_attachment_ids).toEqual([a, b]);

    const second = await putOnboarding(ctx, ctx.boundStudentToken, {
      upload_attachment_ids: [c],
    });
    expect(second.body.upload_attachment_ids).toEqual([c]);

    const cleared = await putOnboarding(ctx, ctx.boundStudentToken, {
      upload_attachment_ids: [],
    });
    expect(cleared.body.upload_attachment_ids).toEqual([]);
  });

  it('completes only when all required fields are present, with missing_fields detail', async () => {
    const ctx = await makeContext();

    const tooEarly = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(tooEarly.status).toBe(422);
    expect(tooEarly.body.error).toBe('ONBOARDING_INCOMPLETE');
    expect(tooEarly.body.missing_fields).toEqual(Object.keys(requiredProfile));

    const { competition_date, ...withoutCompetitionDate } = fullProfile;
    await putOnboarding(ctx, ctx.boundStudentToken, withoutCompetitionDate);

    // is_competing=true makes competition_date conditionally required.
    const missingDate = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(missingDate.status).toBe(422);
    expect(missingDate.body.missing_fields).toEqual(['competition_date']);

    await putOnboarding(ctx, ctx.boundStudentToken, { competition_date });
    const completed = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(completed.status).toBe(200);
    expect(completed.body.completed_at).not.toBeNull();
    expect(completed.body).toMatchObject({
      gym_tier: 'commercial',
      daily_life_intensity: 3,
      life_stress: 4,
      recovery_speed: 3,
      sleep_hours: 3,
    });

    // Idempotent re-complete keeps the original timestamp.
    const again = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(again.status).toBe(200);
    expect(again.body.completed_at).toBe(completed.body.completed_at);
  });

  it('completes with only the 12 required fields and five relaxed fields null', async () => {
    const ctx = await makeContext();
    // Omitted fields persist as null; the existing PUT schema rejects explicit nulls.
    const saved = await putOnboarding(ctx, ctx.boundStudentToken, requiredProfile);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject(relaxedFields);

    const completed = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(completed.status).toBe(200);
    expect(completed.body.completed_at).toEqual(expect.any(String));
    expect(completed.body).toMatchObject(relaxedFields);
    expect(completed.body.training_days).toBeNull();
    expect(completed.body.competition_date).toBeNull();
  });

  it.each(Object.keys(requiredProfile))('requires %s even after the wizard trim', async (field) => {
    const ctx = await makeContext();
    const partialProfile = Object.fromEntries(
      Object.entries(requiredProfile).filter(([key]) => key !== field),
    );
    const saved = await putOnboarding(ctx, ctx.boundStudentToken, partialProfile);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject(relaxedFields);
    expect(saved.body[field]).toBeNull();

    const incomplete = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(incomplete.status).toBe(422);
    expect(incomplete.body).toEqual({
      error: 'ONBOARDING_INCOMPLETE',
      missing_fields: [field],
    });
  });

  it('still requires the competition date for a competing student after the wizard trim', async () => {
    const ctx = await makeContext();
    const saved = await putOnboarding(ctx, ctx.boundStudentToken, {
      ...requiredProfile,
      is_competing: true,
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject(relaxedFields);

    const incomplete = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(incomplete.status).toBe(422);
    expect(incomplete.body).toEqual({
      error: 'ONBOARDING_INCOMPLETE',
      missing_fields: ['competition_date'],
    });

    const updated = await putOnboarding(ctx, ctx.boundStudentToken, {
      competition_date: '2026-07-25',
    });
    expect(updated.status).toBe(200);
    const completed = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(completed.status).toBe(200);
    expect(completed.body.completed_at).toEqual(expect.any(String));
    expect(completed.body).toMatchObject(relaxedFields);
  });

  it('allows completion when training days are uncertain', async () => {
    const ctx = await makeContext();

    await putOnboarding(ctx, ctx.boundStudentToken, {
      ...fullProfile,
      training_days: null,
    });

    const completed = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));
    expect(completed.status).toBe(200);
    expect(completed.body.training_days).toBeNull();
    expect(completed.body.completed_at).not.toBeNull();
  });

  it('locks the three 1RM fields after completion; coach endpoint stays authoritative', async () => {
    const ctx = await makeContext();
    await putOnboarding(ctx, ctx.boundStudentToken, fullProfile);
    await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.boundStudentToken));

    const lockedPut = await putOnboarding(ctx, ctx.boundStudentToken, { squat_1rm_kg: '190' });
    expect(lockedPut.status).toBe(403);
    expect(lockedPut.body).toEqual({ error: 'ONE_RM_LOCKED' });

    // Non-1RM fields stay editable after completion.
    const benignPut = await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: '84' });
    expect(benignPut.status).toBe(200);
    expect(benignPut.body.weight_kg).toBe('84.00');
    expect(benignPut.body.squat_1rm_kg).toBe('180.00');

    // Coach endpoint is the only writer for locked 1RMs.
    const coachPut = await request(ctx.app)
      .put(`/coach/students/${ids.boundStudent}/one-rm`)
      .set(auth(ctx.coachToken))
      .send({ squat_1rm_kg: '190', deadlift_1rm_kg: '225' });
    expect(coachPut.status).toBe(200);
    expect(coachPut.body.squat_1rm_kg).toBe('190.00');
    expect(coachPut.body.bench_1rm_kg).toBe('120.00');
    expect(coachPut.body.deadlift_1rm_kg).toBe('225.00');

    const unbondedCoach = await request(ctx.app)
      .put(`/coach/students/${ids.boundStudent}/one-rm`)
      .set(auth(ctx.otherCoachToken))
      .send({ squat_1rm_kg: '500' });
    expect(unbondedCoach.status).toBe(403);

    const emptyBody = await request(ctx.app)
      .put(`/coach/students/${ids.boundStudent}/one-rm`)
      .set(auth(ctx.coachToken))
      .send({});
    expect(emptyBody.status).toBe(400);
  });

  it('allows 1RM edits while onboarding is still incomplete', async () => {
    const ctx = await makeContext();
    await putOnboarding(ctx, ctx.boundStudentToken, { squat_1rm_kg: '170' });

    const update = await putOnboarding(ctx, ctx.boundStudentToken, { squat_1rm_kg: '175' });
    expect(update.status).toBe(200);
    expect(update.body.squat_1rm_kg).toBe('175.00');
  });

  it('enforces the read authorization matrix', async () => {
    const ctx = await makeContext();
    await putOnboarding(ctx, ctx.boundStudentToken, { gender: 'male' });

    // self
    const self = await request(ctx.app)
      .get(`/students/${ids.boundStudent}/onboarding`)
      .set(auth(ctx.boundStudentToken));
    expect(self.status).toBe(200);

    // bonded coach
    const bonded = await request(ctx.app)
      .get(`/students/${ids.boundStudent}/onboarding`)
      .set(auth(ctx.coachToken));
    expect(bonded.status).toBe(200);
    expect(bonded.body.gender).toBe('male');

    // stranger coach
    const stranger = await request(ctx.app)
      .get(`/students/${ids.boundStudent}/onboarding`)
      .set(auth(ctx.otherCoachToken));
    expect(stranger.status).toBe(403);

    // another student
    const peer = await request(ctx.app)
      .get(`/students/${ids.boundStudent}/onboarding`)
      .set(auth(ctx.freeStudentToken));
    expect(peer.status).toBe(403);

    // live-pending coach (receive queue full-profile view, D16)
    const code = await request(ctx.app)
      .post('/coach/invite-codes')
      .set(auth(ctx.otherCoachToken))
      .send({ type: 'personal_permanent' });
    await putOnboarding(ctx, ctx.freeStudentToken, { gender: 'female' });
    await request(ctx.app)
      .post('/bind-requests')
      .set(auth(ctx.freeStudentToken))
      .send({ code: code.body.code, display_name: '李四' });
    const pendingCoach = await request(ctx.app)
      .get(`/students/${ids.freeStudent}/onboarding`)
      .set(auth(ctx.otherCoachToken));
    expect(pendingCoach.status).toBe(200);
    expect(pendingCoach.body.gender).toBe('female');

    // ...but not the uninvolved coach
    const uninvolved = await request(ctx.app)
      .get(`/students/${ids.freeStudent}/onboarding`)
      .set(auth(ctx.coachToken));
    expect(uninvolved.status).toBe(403);
  });

  it('404s for a missing profile row and rejects invalid tokens/values', async () => {
    const ctx = await makeContext();

    const missing = await request(ctx.app)
      .get(`/students/${ids.boundStudent}/onboarding`)
      .set(auth(ctx.boundStudentToken));
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('ONBOARDING_NOT_FOUND');

    const badDay = await putOnboarding(ctx, ctx.boundStudentToken, { training_days: ['mon'] });
    expect(badDay.status).toBe(400); // min 2 days

    const badMuscles = await putOnboarding(ctx, ctx.boundStudentToken, {
      muscle_groups_to_strengthen: ['quad', 'glute', 'hamstring', 'shoulder'],
    });
    expect(badMuscles.status).toBe(400); // max 3

    const badScale = await putOnboarding(ctx, ctx.boundStudentToken, { life_stress: 6 });
    expect(badScale.status).toBe(400);

    const camel = await putOnboarding(ctx, ctx.boundStudentToken, { unitPreference: 'kg' });
    expect(camel.status).toBe(400);
    expect(camel.body.error).toBe('VALIDATION_ERROR');

    const asCoach = await request(ctx.app)
      .put('/students/me/onboarding')
      .set(auth(ctx.coachToken))
      .send({ gender: 'male' });
    expect(asCoach.status).toBe(403);
  });

  it('supports self_train students through the same wizard', async () => {
    const ctx = await makeContext();

    const response = await putOnboarding(ctx, ctx.selfTrainStudentToken, {
      unit_preference: 'lb',
    });
    expect(response.status).toBe(200);
    expect(response.body.unit_preference).toBe('lb');
  });

  it('self_train: unit-only completion, 1RM editable after completion (spec 013)', async () => {
    const ctx = await makeContext();

    // Empty profile → the solo-required set is just the unit.
    const tooEarly = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.selfTrainStudentToken));
    expect(tooEarly.status).toBe(422);
    expect(tooEarly.body.missing_fields).toEqual(['unit_preference']);

    await putOnboarding(ctx, ctx.selfTrainStudentToken, { unit_preference: 'kg' });
    const completed = await request(ctx.app)
      .post('/students/me/onboarding/complete')
      .set(auth(ctx.selfTrainStudentToken));
    expect(completed.status).toBe(200);
    expect(completed.body.completed_at).not.toBeNull();

    // 后补基线: solo has no coach — the coached 1RM lock must not apply.
    const backfill = await putOnboarding(ctx, ctx.selfTrainStudentToken, {
      squat_1rm_kg: '140',
    });
    expect(backfill.status).toBe(200);
    expect(backfill.body.squat_1rm_kg).toBe('140.00');
  });
});

describe('onboarding body weight linkage (spec 046)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-09T00:30:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  async function records(ctx: TestContext) {
    const response = await request(ctx.app)
      .get('/students/me/body-weights')
      .set(auth(ctx.boundStudentToken));
    expect(response.status).toBe(200);
    return response.body as { records: { recorded_on: string; weight_kg: string }[] };
  }

  it('first weight save creates today’s record and preserves every response field', async () => {
    const ctx = await makeContext();
    const before = await putOnboarding(ctx, ctx.boundStudentToken, {
      gender: 'male',
      birth_date: '2001-03-12',
    });
    expect(before.status).toBe(200);
    const response = await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: '83' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ...before.body,
      weight_kg: '83.00',
      updated_at: expect.any(String),
    });
    expect(await records(ctx)).toEqual({
      records: [{ recorded_on: '2026-10-09', weight_kg: '83.00' }],
    });
  });

  it('same numeric value with existing records does not add a record the following day', async () => {
    const ctx = await makeContext();
    expect((await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: '83' })).status).toBe(200);
    vi.setSystemTime(new Date('2026-10-10T00:30:00Z'));
    const { signToken } = await import('./helpers/bindEval');
    ctx.boundStudentToken = signToken(ids.boundStudent, 'coached_student');
    const response = await putOnboarding(ctx, ctx.boundStudentToken, {
      weight_kg: 83,
      gender: 'female',
    });
    expect(response.status).toBe(200);
    expect(response.body.gender).toBe('female');
    expect(await records(ctx)).toEqual({
      records: [{ recorded_on: '2026-10-09', weight_kg: '83.00' }],
    });
  });

  it('same weight with no records still creates a first record', async () => {
    const ctx = await makeContext();
    await ctx.db
      .insertInto('student_onboarding_profiles')
      .values({ user_id: ids.boundStudent, weight_kg: '83.00' })
      .execute();
    const response = await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: 83 });
    expect(response.status).toBe(200);
    expect(await records(ctx)).toEqual({
      records: [{ recorded_on: '2026-10-09', weight_kg: '83.00' }],
    });
  });

  it('changed weight overwrites today’s record', async () => {
    const ctx = await makeContext();
    expect((await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: 83 })).status).toBe(200);
    const changed = await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: '84.25' });
    expect(changed.status).toBe(200);
    expect(changed.body.weight_kg).toBe('84.25');
    expect(await records(ctx)).toEqual({
      records: [{ recorded_on: '2026-10-09', weight_kg: '84.25' }],
    });
  });

  it('saving without weight leaves the records and existing weight unchanged', async () => {
    const ctx = await makeContext();
    expect((await putOnboarding(ctx, ctx.boundStudentToken, { gender: 'male' })).status).toBe(200);
    expect(await records(ctx)).toEqual({ records: [] });
    expect((await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: 83 })).status).toBe(200);
    const response = await putOnboarding(ctx, ctx.boundStudentToken, { height_cm: 178 });
    expect(response.status).toBe(200);
    expect(response.body.weight_kg).toBe('83.00');
    expect(await records(ctx)).toEqual({
      records: [{ recorded_on: '2026-10-09', weight_kg: '83.00' }],
    });
  });

  it.each([
    ['America/Los_Angeles', '2026-10-08'],
    ['Asia/Shanghai', '2026-10-09'],
    ['Pacific/Kiritimati', '2026-10-09'],
  ])('uses the calendar day in %s, not UTC or a training-day cutoff', async (timezone, date) => {
    const ctx = await makeContext();
    await ctx.db
      .updateTable('users')
      .set({ timezone })
      .where('id', '=', ids.boundStudent)
      .execute();
    const response = await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: 83 });
    expect(response.status).toBe(200);
    expect(await records(ctx)).toEqual({ records: [{ recorded_on: date, weight_kg: '83.00' }] });
  });

  it('falls back to the UTC calendar date for an invalid user timezone without failing profile save', async () => {
    const ctx = await makeContext();
    await ctx.db
      .updateTable('users')
      .set({ timezone: 'Not/AZone' })
      .where('id', '=', ids.boundStudent)
      .execute();
    const response = await putOnboarding(ctx, ctx.boundStudentToken, {
      weight_kg: 83,
      gender: 'female',
    });
    expect(response.status).toBe(200);
    expect(response.body.weight_kg).toBe('83.00');
    expect(response.body.gender).toBe('female');
    expect(await records(ctx)).toEqual({
      records: [{ recorded_on: '2026-10-09', weight_kg: '83.00' }],
    });
  });

  it('keeps the requested profile weight even when a future record exists (section 3 exception)', async () => {
    const ctx = await makeContext();
    const future = await request(ctx.app)
      .put('/students/me/body-weights/2026-10-10')
      .set(auth(ctx.boundStudentToken))
      .send({ weight_kg: 85 });
    expect(future.status).toBe(200);
    const response = await putOnboarding(ctx, ctx.boundStudentToken, { weight_kg: 83 });
    expect(response.status).toBe(200);
    expect(response.body.weight_kg).toBe('83.00');
    expect(await records(ctx)).toEqual({
      records: [
        { recorded_on: '2026-10-09', weight_kg: '83.00' },
        { recorded_on: '2026-10-10', weight_kg: '85.00' },
      ],
    });
  });
});
