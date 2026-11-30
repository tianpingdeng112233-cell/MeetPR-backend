import { describe, expect, it } from 'vitest';
import pino from 'pino';

import { drainSetVideoObjectDeletions } from '../src/jobs/set-video-object-deletions';

import { request } from './helpers/inMemoryRequest';
import { auth, createPublishedPlan, ids } from './helpers/studentActions';
import { makeFakeOss, makeUploadsContext } from './helpers/uploads';

async function fixture() {
  const ctx = await makeUploadsContext();
  const { planExerciseId } = await createPublishedPlan(ctx);
  const row = await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      exercise_id: ids.exercise,
      plan_exercise_id: planExerciseId,
      set_index: 1,
      logged_date: '2026-11-29',
      weight_kg: '60.00',
      reps: 6,
      completed: true,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const video = await ctx.db
    .insertInto('attachments')
    .values({
      owner_id: ids.trainee,
      kind: 'set_video',
      oss_key: 'test/extra.mp4',
      content_type: 'video/mp4',
      size_bytes: 101,
      part_count: 1,
      set_log_id: row.id,
      status: 'ready',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const url = '/sets/' + row.id + '?videoId=' + video.id;
  return { ctx, row, video, url };
}

describe('confirmed extra set video deletion', () => {
  it('deletes this extra set and its delivered video only after explicit confirmation', async () => {
    const { ctx, row, video, url } = await fixture();
    expect(
      (
        await request(ctx.app)
          .delete('/sets/' + row.id)
          .set(auth(ctx.traineeToken))
      ).status,
    ).toBe(409);
    expect((await request(ctx.app).delete(url).set(auth(ctx.traineeToken))).status).toBe(204);
    expect(await ctx.db.selectFrom('set_logs').select('id').execute()).toEqual([]);
    expect(
      (
        await request(ctx.app)
          .get('/uploads/' + video.id + '/url')
          .set(auth(ctx.traineeToken))
      ).status,
    ).toBe(404);
    expect((await request(ctx.app).delete(url).set(auth(ctx.traineeToken))).status).toBe(404);
  });
  it('retries a storage failure after restart without restoring or losing the deletion', async () => {
    const { ctx, url } = await fixture();
    expect((await request(ctx.app).delete(url).set(auth(ctx.traineeToken))).status).toBe(204);
    const failed = makeFakeOss({ deleteError: new Error('offline') });
    const logger = pino({ level: 'silent' });
    const now = new Date(Date.now() + 5000);
    await drainSetVideoObjectDeletions(ctx.db, failed.service, logger, now);
    expect(failed.calls.delete).toEqual([{ key: 'test/extra.mp4' }]);
    await drainSetVideoObjectDeletions(
      ctx.db,
      ctx.oss.service,
      logger,
      new Date(now.getTime() + 600000),
    );
    await drainSetVideoObjectDeletions(
      ctx.db,
      ctx.oss.service,
      logger,
      new Date(now.getTime() + 1200000),
    );
    expect(ctx.oss.calls.delete).toEqual([{ key: 'test/extra.mp4' }]);
  });
  it.each([
    'RPE',
    'feedback',
    'marker',
    'video message',
    'set message',
    'onboarding reference',
  ] as const)('preserves the set, video, and %s', async (reference) => {
    const { ctx, row, video, url } = await fixture();
    if (reference === 'RPE') {
      await ctx.db
        .updateTable('set_logs')
        .set({ coach_rpe: '0.0' })
        .where('id', '=', row.id)
        .execute();
    } else if (reference === 'feedback') {
      await ctx.db
        .insertInto('feedback')
        .values({ coach_id: ids.coach, student_id: ids.trainee, video_id: video.id, text: '点评' })
        .execute();
    } else if (reference === 'marker') {
      await ctx.db
        .insertInto('video_markers')
        .values({ video_id: video.id, coach_id: ids.coach, time_ms: 42, note: '打点' })
        .execute();
    } else if (reference === 'onboarding reference') {
      await ctx.db
        .insertInto('onboarding_uploads')
        .values({ user_id: ids.trainee, attachment_id: video.id })
        .execute();
    } else {
      const conversation = await ctx.db
        .insertInto('conversations')
        .values({ coach_id: ids.coach, student_id: ids.trainee })
        .returning('id')
        .executeTakeFirstOrThrow();
      await ctx.db
        .insertInto('messages')
        .values({
          conversation_id: conversation.id,
          seq: 1,
          sender_id: ids.trainee,
          client_id: 'extra-video',
          body: '训练',
          kind: 'text',
          ...(reference === 'video message'
            ? { video_id: video.id }
            : {
                set_ref: JSON.stringify({
                  v: 1,
                  source: 'logged',
                  set_log_id: row.id.toUpperCase(),
                }),
              }),
        })
        .execute();
    }
    const result = await request(ctx.app).delete(url).set(auth(ctx.traineeToken));
    expect(result.status).toBe(409);
    expect(result.body.error).toBe(
      ['RPE', 'feedback', 'marker'].includes(reference)
        ? 'SET_HAS_COACH_FEEDBACK'
        : 'SET_HAS_ATTACHMENT',
    );
    expect(await ctx.db.selectFrom('set_logs').select('id').execute()).toEqual([row]);
    expect(await ctx.db.selectFrom('attachments').select('id').execute()).toEqual([video]);
    expect(await ctx.db.selectFrom('set_video_object_deletions').selectAll().execute()).toEqual([]);
  });

  it.each([
    'wrong video',
    'foreign owner',
    'multiple videos',
    'uploading',
    'prescribed',
    'warmup',
    'wrong role',
    'other student',
    'invalid confirmation',
  ] as const)('rejects %s without deleting anything', async (kind) => {
    const { ctx, row, video, url } = await fixture();
    let target = url;
    let token = ctx.traineeToken;
    if (kind === 'wrong video') target = '/sets/' + row.id + '?videoId=' + ids.exercise;
    if (kind === 'foreign owner')
      await ctx.db
        .updateTable('attachments')
        .set({ owner_id: ids.otherStudent })
        .where('id', '=', video.id)
        .execute();
    if (kind === 'multiple videos') {
      await ctx.db
        .insertInto('attachments')
        .values({
          kind: 'set_video',
          owner_id: ids.trainee,
          content_type: 'video/mp4',
          size_bytes: 2,
          part_count: 1,
          set_log_id: row.id,
          status: 'ready',
          oss_key: 'test/other.mp4',
        })
        .execute();
    }
    if (kind === 'uploading')
      await ctx.db
        .updateTable('attachments')
        .set({ status: 'uploading' })
        .where('id', '=', video.id)
        .execute();
    if (kind === 'prescribed')
      await ctx.db.updateTable('set_logs').set({ set_index: 0 }).where('id', '=', row.id).execute();
    if (kind === 'warmup')
      await ctx.db
        .updateTable('set_logs')
        .set({ is_warmup: true })
        .where('id', '=', row.id)
        .execute();
    if (kind === 'wrong role') token = ctx.coachToken;
    if (kind === 'other student') token = ctx.otherStudentToken;
    if (kind === 'invalid confirmation') target = '/sets/' + row.id + '?videoId=';
    const result = await request(ctx.app).delete(target).set(auth(token));
    expect(result.status).toBe(
      kind === 'wrong role'
        ? 403
        : kind === 'other student'
          ? 404
          : kind === 'invalid confirmation'
            ? 400
            : 409,
    );
    expect(await ctx.db.selectFrom('set_logs').select('id').execute()).toEqual([row]);
    expect(
      await ctx.db.selectFrom('attachments').select('id').where('id', '=', video.id).execute(),
    ).toEqual([video]);
    expect(await ctx.db.selectFrom('set_video_object_deletions').selectAll().execute()).toEqual([]);
  });
});
