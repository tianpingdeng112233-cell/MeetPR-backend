import { request } from './helpers/inMemoryRequest';
import { describe, expect, it } from 'vitest';
import { VIDEO_POSTER_PROCESS } from '../src/services/oss';

import { auth, createPublishedPlan, ids, makeContext } from './helpers/studentActions';
import { makeFakeOss, makeUploadsContext } from './helpers/uploads';

async function seedSetLog(ctx: Awaited<ReturnType<typeof makeUploadsContext>>): Promise<string> {
  const fixture = await createPublishedPlan(ctx);
  const log = await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      plan_exercise_id: fixture.planExerciseId,
      exercise_id: ids.exercise,
      logged_date: '2026-05-15',
      set_index: 0,
      weight_kg: '140.00',
      reps: 5,
      rpe: '7.5',
      coach_rpe: '8.0',
      completed: true,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  return log.id;
}

async function uploadReadyVideo(
  ctx: Awaited<ReturnType<typeof makeUploadsContext>>,
  setLogId?: string,
): Promise<string> {
  const initiate = await request(ctx.app)
    .post('/uploads/initiate')
    .set(auth(ctx.traineeToken))
    .send({
      kind: 'set_video',
      content_type: 'video/mp4',
      size_bytes: 1024,
      part_count: 1,
      ...(setLogId === undefined ? {} : { set_log_id: setLogId }),
    });
  expect(initiate.status).toBe(201);
  const attachmentId = (initiate.body as { attachment_id: string }).attachment_id;
  const complete = await request(ctx.app)
    .post(`/uploads/${attachmentId}/complete`)
    .set(auth(ctx.traineeToken))
    .send({ parts: [{ part_number: 1, etag: 'etag-1' }] });
  expect(complete.status).toBe(200);
  return attachmentId;
}

describe('POST /uploads/initiate set_log_id linkage (spec 007)', () => {
  it('links a set_video to the uploader own set log and serializes it', async () => {
    const ctx = await makeUploadsContext();
    const setLogId = await seedSetLog(ctx);
    const attachmentId = await uploadReadyVideo(ctx, setLogId);

    const row = await ctx.db
      .selectFrom('attachments')
      .select(['set_log_id'])
      .where('id', '=', attachmentId)
      .executeTakeFirstOrThrow();
    expect(row.set_log_id).toBe(setLogId);
  });

  it('rejects linking to someone else set log with 404', async () => {
    const ctx = await makeUploadsContext();
    const setLogId = await seedSetLog(ctx);

    const res = await request(ctx.app)
      .post('/uploads/initiate')
      .set(auth(ctx.otherStudentToken))
      .send({
        kind: 'set_video',
        content_type: 'video/mp4',
        size_bytes: 1024,
        part_count: 1,
        set_log_id: setLogId,
      });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'SET_LOG_NOT_FOUND' });
  });

  it('rejects set_log_id on non-video kinds', async () => {
    const ctx = await makeUploadsContext();
    const setLogId = await seedSetLog(ctx);

    const res = await request(ctx.app).post('/uploads/initiate').set(auth(ctx.traineeToken)).send({
      kind: 'onboarding_doc',
      content_type: 'application/pdf',
      size_bytes: 1024,
      part_count: 1,
      set_log_id: setLogId,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });
});

describe('GET /students/:id/videos (spec 007)', () => {
  it.each(['absent', 'non-OSS'] as const)(
    'returns video metadata with null previews for %s storage',
    async (storage) => {
      const fake = makeFakeOss();
      delete fake.service.signVideoPosterUrl;
      const ctx = await makeContext(undefined, storage === 'absent' ? {} : { oss: fake.service });
      await ctx.db
        .insertInto('attachments')
        .values({
          owner_id: ids.trainee,
          kind: 'set_video',
          oss_key: 'attachments/video.mp4',
          content_type: 'video/mp4',
          size_bytes: 1024,
          part_count: 1,
          status: 'ready',
          is_unlinked_explicit: true,
        })
        .execute();
      const res = await request(ctx.app)
        .get(`/students/${ids.trainee}/videos`)
        .set(auth(ctx.traineeToken));
      expect(res.status).toBe(200);
      expect(res.body.videos).toHaveLength(1);
      expect(res.body.videos[0]).toMatchObject({ poster_url: null, duration_seconds: null });
    },
  );

  it('denies an unrelated student before signing any video poster', async () => {
    const ctx = await makeUploadsContext();
    await uploadReadyVideo(ctx);
    const res = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.otherStudentToken));
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'AUTHORIZATION_FORBIDDEN' });
    expect(ctx.oss.calls.signPoster).toHaveLength(0);
  });
  it('returns ready set videos with linkage and a playback URL, newest first', async () => {
    const ctx = await makeUploadsContext();
    const setLogId = await seedSetLog(ctx);
    await uploadReadyVideo(ctx, setLogId);
    // A second video without linkage, and one stuck uploading (excluded).
    await uploadReadyVideo(ctx);
    await request(ctx.app).post('/uploads/initiate').set(auth(ctx.traineeToken)).send({
      kind: 'set_video',
      content_type: 'video/mp4',
      size_bytes: 1024,
      part_count: 1,
    });

    const res = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.traineeToken));

    expect(res.status).toBe(200);
    expect(res.body.videos).toHaveLength(2);
    const linked = res.body.videos.find(
      (video: { set_log_id: string | null }) => video.set_log_id !== null,
    );
    expect(linked).toMatchObject({
      set_log_id: setLogId,
      content_type: 'video/mp4',
      exercise_name: 'Competition Squat',
      set_index: 0,
      weight_kg: '140.00',
      reps: 5,
      rpe: '7.5',
      coach_rpe: '8.0',
      poster_url: expect.any(String),
      duration_seconds: null,
    });
    const poster = new URL(linked.poster_url as string);
    expect(poster.searchParams.get('x-oss-process')).toBe(VIDEO_POSTER_PROCESS);
    expect(poster.searchParams.get('expires')).toBe('900');
    expect(linked.plan_exercise_id).toEqual(expect.any(String));
    expect(linked.logged_at).toEqual(expect.any(String));
    // Metadata only: playback URLs come from GET /uploads/:id/url per item.
    expect(linked.url).toBeUndefined();

    const unlinked = res.body.videos.find(
      (video: { set_log_id: string | null }) => video.set_log_id === null,
    );
    expect(unlinked).toMatchObject({
      exercise_name: null,
      set_index: null,
      weight_kg: null,
      reps: null,
      rpe: null,
      coach_rpe: null,
    });
  });

  it('scopes a bonded coach to videos from their own plans plus unlinked ones', async () => {
    const ctx = await makeUploadsContext();
    // Linked video hangs off ids.coach's plan (createPublishedPlan default).
    const setLogId = await seedSetLog(ctx);
    await uploadReadyVideo(ctx, setLogId);
    await uploadReadyVideo(ctx); // unlinked

    const owningCoach = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.coachToken));
    expect(owningCoach.status).toBe(200);
    expect(owningCoach.body.videos).toHaveLength(2);

    // The other bonded coach (dual-coach seed) sees only the unlinked one.
    const otherCoach = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.otherCoachToken));
    expect(otherCoach.status).toBe(200);
    expect(otherCoach.body.videos).toHaveLength(1);
    expect(otherCoach.body.videos[0].set_log_id).toBeNull();

    // The student always sees everything of their own.
    const self = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.traineeToken));
    expect(self.body.videos).toHaveLength(2);
  });

  it('serializes reviewed timestamps and nulls without changing any other field', async () => {
    const ctx = await makeUploadsContext();
    const viewedId = await uploadReadyVideo(ctx);
    const pendingId = await uploadReadyVideo(ctx);
    const before = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.traineeToken));
    expect(before.status).toBe(200);
    expect(
      before.body.videos.map((video: { viewed_at: string | null }) => video.viewed_at),
    ).toEqual([null, null]);

    const viewedAt = new Date('2026-08-11T09:10:11.123Z');
    await ctx.db
      .updateTable('attachments')
      .set({ coach_viewed_at: viewedAt })
      .where('id', '=', viewedId)
      .execute();

    const after = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.traineeToken));
    expect(after.status).toBe(200);
    expect(
      after.body.videos.find((video: { id: string }) => video.id === viewedId)?.viewed_at,
    ).toBe(viewedAt.toISOString());
    expect(
      after.body.videos.find((video: { id: string }) => video.id === pendingId)?.viewed_at,
    ).toBeNull();

    const withoutViewedAt = (videos: Record<string, unknown>[]) =>
      videos.map(({ viewed_at: _viewedAt, ...video }) => video);
    expect(withoutViewedAt(after.body.videos)).toEqual(withoutViewedAt(before.body.videos));
  });

  it('enforces the sets authorization matrix', async () => {
    const ctx = await makeUploadsContext();
    await uploadReadyVideo(ctx);

    const coach = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.coachToken));
    expect(coach.status).toBe(200);

    // Seed bonds BOTH coaches to the trainee (003 dual-coach matrix), so the
    // other coach legitimately reads too.
    const otherBondedCoach = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.otherCoachToken));
    expect(otherBondedCoach.status).toBe(200);

    const otherStudent = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.otherStudentToken));
    expect(otherStudent.status).toBe(403);
  });
});

describe('GET /uploads/:id/url wall-scoping parity (spec 007)', () => {
  it('denies the other bonded coach a linked video URL but allows unlinked', async () => {
    const ctx = await makeUploadsContext();
    const setLogId = await seedSetLog(ctx);
    const linkedId = await uploadReadyVideo(ctx, setLogId);
    const unlinkedId = await uploadReadyVideo(ctx);

    // Owning coach exchanges fine.
    const owning = await request(ctx.app).get(`/uploads/${linkedId}/url`).set(auth(ctx.coachToken));
    expect(owning.status).toBe(200);

    // The other bonded coach (dual-coach seed) must not reach a video linked
    // to a different coach's plan — same 404 as nonexistence.
    const otherLinked = await request(ctx.app)
      .get(`/uploads/${linkedId}/url`)
      .set(auth(ctx.otherCoachToken));
    expect(otherLinked.status).toBe(404);

    const otherUnlinked = await request(ctx.app)
      .get(`/uploads/${unlinkedId}/url`)
      .set(auth(ctx.otherCoachToken));
    expect(otherUnlinked.status).toBe(200);
  });

  it('does not reclassify a detached linked video as broadly-visible unlinked media', async () => {
    const ctx = await makeUploadsContext();
    const setLogId = await seedSetLog(ctx);
    const linkedId = await uploadReadyVideo(ctx, setLogId);

    // Simulate a legacy orphan/data repair. New production migrations preserve
    // source_coach_id, which must remain the authorization source of truth.
    await ctx.db
      .updateTable('attachments')
      .set({ set_log_id: null })
      .where('id', '=', linkedId)
      .execute();

    const wall = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set(auth(ctx.otherCoachToken));
    expect(wall.status).toBe(200);
    expect(wall.body.videos).toEqual([]);

    const url = await request(ctx.app)
      .get(`/uploads/${linkedId}/url`)
      .set(auth(ctx.otherCoachToken));
    expect(url.status).toBe(404);
    expect(url.body).toEqual({ error: 'ATTACHMENT_NOT_FOUND' });
  });
});

it('negotiates linked null weights while preserving unlinked video metadata', async () => {
  const ctx = await makeUploadsContext();
  const logId = await seedSetLog(ctx);
  await ctx.db.updateTable('set_logs').set({ weight_kg: null }).where('id', '=', logId).execute();
  const linked = await uploadReadyVideo(ctx, logId);
  const unlinked = await uploadReadyVideo(ctx);
  for (const caps of ['', 'set-weight-nullable']) {
    const response = await request(ctx.app)
      .get(`/students/${ids.trainee}/videos`)
      .set({ ...auth(ctx.traineeToken), 'X-MeetPR-Caps': caps });
    expect(response.status).toBe(200);
    expect(
      response.body.videos.find((video: { id: string }) => video.id === linked).weight_kg,
    ).toBe(caps ? null : '0');
    expect(
      response.body.videos.find((video: { id: string }) => video.id === unlinked).weight_kg,
    ).toBeNull();
  }
});

it('SPEC 068: refuses a warm-up video before creating an attachment or calling OSS', async () => {
  const ctx = await makeUploadsContext();
  const plan = await createPublishedPlan(ctx);
  const saved = await request(ctx.app).post('/sets/log').set(auth(ctx.traineeToken)).send({
    plan_exercise_id: plan.planExerciseId,
    set_index: 1,
    weight_kg: '20',
    reps: 5,
    completed: true,
    is_warmup: true,
  });
  expect(saved.status).toBe(201);
  const upload = await request(ctx.app).post('/uploads/initiate').set(auth(ctx.traineeToken)).send({
    kind: 'set_video',
    content_type: 'video/mp4',
    size_bytes: 1024,
    part_count: 1,
    set_log_id: saved.body.id,
  });
  expect(upload.status).toBe(409);
  expect(upload.body).toEqual({ error: 'SET_WARMUP_NO_VIDEO' });
  expect(ctx.oss.calls.initiate).toHaveLength(0);
});

it('returns the owner’s ready set video even beyond the wall cap without expanding coach access', async () => {
  const ctx = await makeUploadsContext();
  const log = await seedSetLog(ctx);
  const path = '/students/' + ids.trainee + '/sets?scope=all&from=2026-05-15&to=2026-05-16';
  const get = async (token: string) =>
    (await request(ctx.app).get(path).set(auth(token))).body as { logs: Record<string, unknown>[] };
  expect((await get(ctx.traineeToken)).logs[0]).toMatchObject({ id: log, ready_video_id: null });
  const video = await uploadReadyVideo(ctx, log);
  const newer = {
    is_unlinked_explicit: false,
    set_log_id: null,
    kind: 'set_video',
    status: 'ready',
    owner_id: ids.trainee,
    content_type: 'video/mp4',
    part_count: 1,
    size_bytes: 1234,
    created_at: new Date('2099-03-01T00:00:00Z'),
  } as const;
  await ctx.db
    .insertInto('attachments')
    .values([
      ...Array.from({ length: 100 }, (_, i) => ({ ...newer, oss_key: 'wall-' + String(i) })),
      { ...newer, oss_key: 'pending', status: 'uploading', set_log_id: log },
      { ...newer, oss_key: 'elsewhere', owner_id: ids.otherStudent, set_log_id: log },
      { ...newer, oss_key: 'unlinked', is_unlinked_explicit: true, set_log_id: log },
    ])
    .execute();
  expect((await get(ctx.traineeToken)).logs[0]).toMatchObject({ id: log, ready_video_id: video });
  expect((await get(ctx.coachToken)).logs[0]).not.toHaveProperty('ready_video_id');
});
