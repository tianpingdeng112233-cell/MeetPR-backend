import { request } from './helpers/inMemoryRequest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AttachmentStatus } from '../src/db/types';
import { auth, createPublishedPlan, ids, signToken } from './helpers/studentActions';
import {
  initiateUpload,
  logAdhocSet,
  makeUploadsContext,
  type UploadsContext,
} from './helpers/uploads';

const MB = 1024 * 1024;

describe('POST /uploads/initiate', () => {
  it.each(['another student', 'no training day', 'deleted training day'])(
    'refuses an adhoc set with %s before starting an upload',
    async (reason) => {
      const ctx = await makeUploadsContext();
      const plan = await createPublishedPlan(ctx);
      const { setLogId } = await logAdhocSet(
        ctx,
        reason === 'no training day' ? undefined : plan.dayId,
      );
      if (reason === 'deleted training day') {
        await ctx.db.deleteFrom('plan_days').where('id', '=', plan.dayId).execute();
        const log = await ctx.db
          .selectFrom('set_logs')
          .select('plan_day_id')
          .where('id', '=', setLogId)
          .executeTakeFirstOrThrow();
        expect(log.plan_day_id).toBeNull();
      }
      const token = reason === 'another student' ? ctx.otherStudentToken : ctx.traineeToken;
      const res = await initiateUpload(ctx, token, { set_log_id: setLogId });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'SET_LOG_NOT_FOUND' });
      expect(ctx.oss.calls.initiate).toHaveLength(0);
      expect(await ctx.db.selectFrom('attachments').select('id').execute()).toEqual([]);
    },
  );

  it('initiates a set_video upload and returns one presigned URL per part', async () => {
    const ctx = await makeUploadsContext();

    const res = await initiateUpload(ctx, ctx.traineeToken, { part_count: 3 });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      attachment_id: expect.any(String),
      upload_id: 'fake-upload-1',
      part_urls: [
        { part_number: 1, url: expect.any(String) },
        { part_number: 2, url: expect.any(String) },
        { part_number: 3, url: expect.any(String) },
      ],
    });

    const row = await ctx.db
      .selectFrom('attachments')
      .selectAll()
      .where('id', '=', res.body.attachment_id as string)
      .executeTakeFirstOrThrow();
    expect(row.owner_id).toBe(ids.trainee);
    expect(row.kind).toBe('set_video');
    expect(row.status).toBe('uploading');
    expect(row.oss_upload_id).toBe('fake-upload-1');
    expect(row.filename).toBe('squat-day1.mp4');
    expect(row.oss_key).toMatch(
      new RegExp(
        `^attachments/${ids.trainee}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.mp4$`,
      ),
    );

    // 1h presigned PUT TTL invariant.
    expect(ctx.oss.calls.signParts).toEqual([
      { key: row.oss_key, uploadId: 'fake-upload-1', partCount: 3, expiresSeconds: 3600 },
    ]);
    expect(ctx.oss.calls.initiate).toEqual([{ key: row.oss_key, contentType: 'video/mp4' }]);
  });

  it('keeps domestic and Global part URLs on the default host when acceleration is disabled', async () => {
    const ctx = await makeUploadsContext();

    const domestic = await initiateUpload(ctx, ctx.coachToken, { part_count: 1 });
    await ctx.db.updateTable('users').set({ phone: null }).where('id', '=', ids.trainee).execute();
    const global = await initiateUpload(ctx, ctx.traineeToken, { part_count: 1 });

    expect(new URL(domestic.body.part_urls[0].url as string).hostname).toBe('fake-oss.invalid');
    expect(new URL(global.body.part_urls[0].url as string).hostname).toBe('fake-oss.invalid');
  });

  it('uses accelerated part URLs only for a Global requester when acceleration is enabled', async () => {
    const ctx = await makeUploadsContext({
      accelerateEndpoint: 'https://oss-accelerate.aliyuncs.com',
    });
    await ctx.db.updateTable('users').set({ phone: null }).where('id', '=', ids.trainee).execute();

    const global = await initiateUpload(ctx, ctx.traineeToken, { part_count: 1 });
    const domestic = await initiateUpload(ctx, ctx.coachToken, { part_count: 1 });

    expect(new URL(global.body.part_urls[0].url as string).hostname).toBe(
      'oss-accelerate.aliyuncs.com',
    );
    expect(new URL(domestic.body.part_urls[0].url as string).hostname).toBe('fake-oss.invalid');
  });

  it('maps a stale authenticated user to the existing auth failure path', async () => {
    const ctx = await makeUploadsContext({
      accelerateEndpoint: 'https://oss-accelerate.aliyuncs.com',
    });

    const response = await initiateUpload(
      ctx,
      signToken('99999999-0000-4000-8000-000000000099', 'coached_student'),
      { part_count: 1 },
    );

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'AUTH_INVALID_TOKEN' });
    expect(ctx.oss.calls.initiate).toHaveLength(0);
  });

  it('initiates onboarding kinds and derives the extension from content_type', async () => {
    const ctx = await makeUploadsContext();

    const pdf = await initiateUpload(ctx, ctx.traineeToken, {
      kind: 'onboarding_doc',
      content_type: 'application/pdf',
      size_bytes: 5 * MB,
      part_count: 1,
      filename: 'old-plan.pdf',
    });
    const mov = await initiateUpload(ctx, ctx.selfTrainStudentToken, {
      kind: 'onboarding_video',
      content_type: 'video/quicktime',
      size_bytes: 80 * MB,
      part_count: 2,
    });

    expect(pdf.status).toBe(201);
    expect(mov.status).toBe(201);
    const rows = await ctx.db.selectFrom('attachments').selectAll().execute();
    const keys = rows.map((row) => row.oss_key);
    expect(keys.some((key) => key.endsWith('.pdf'))).toBe(true);
    expect(keys.some((key) => key.endsWith('.mov'))).toBe(true);
  });

  it('allows any authenticated role to upload its own attachments', async () => {
    const ctx = await makeUploadsContext();

    const res = await initiateUpload(ctx, ctx.coachToken, { part_count: 1 });

    expect(res.status).toBe(201);
    const row = await ctx.db
      .selectFrom('attachments')
      .selectAll()
      .where('id', '=', res.body.attachment_id as string)
      .executeTakeFirstOrThrow();
    expect(row.owner_id).toBe(ids.coach);
  });

  it('rejects content types outside the kind whitelist', async () => {
    const ctx = await makeUploadsContext();

    const imageAsVideo = await initiateUpload(ctx, ctx.traineeToken, {
      kind: 'set_video',
      content_type: 'image/png',
    });
    const videoAsDoc = await initiateUpload(ctx, ctx.traineeToken, {
      kind: 'onboarding_doc',
      content_type: 'video/mp4',
      size_bytes: 5 * MB,
    });
    const unknown = await initiateUpload(ctx, ctx.traineeToken, {
      content_type: 'application/octet-stream',
    });

    expect(imageAsVideo.status).toBe(400);
    expect(imageAsVideo.body.error).toBe('UPLOAD_CONTENT_TYPE_MISMATCH');
    expect(videoAsDoc.status).toBe(400);
    expect(videoAsDoc.body.error).toBe('UPLOAD_CONTENT_TYPE_MISMATCH');
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toBe('UPLOAD_CONTENT_TYPE_MISMATCH');
    expect(ctx.oss.calls.initiate).toHaveLength(0);
  });

  it('returns 200 part URLs for a 1000 MB set_video', async () => {
    const ctx = await makeUploadsContext();

    const res = await initiateUpload(ctx, ctx.traineeToken, {
      size_bytes: 1000 * MB,
      part_count: 200,
    });

    expect(res.status).toBe(201);
    expect(res.body.part_urls).toEqual(
      Array.from({ length: 200 }, (_, index) => ({
        part_number: index + 1,
        url: expect.any(String),
      })),
    );
  });

  it('still accepts a 200 MB set_video from older clients', async () => {
    const ctx = await makeUploadsContext();
    const res = await initiateUpload(ctx, ctx.traineeToken, { size_bytes: 200 * MB });
    expect(res.status).toBe(201);
  });

  it.each([
    ['set_video', 'video/mp4', 1000 * MB],
    ['onboarding_video', 'video/mp4', 200 * MB],
    ['chat_video', 'video/mp4', 200 * MB],
    ['onboarding_doc', 'image/jpeg', 20 * MB],
    ['chat_image', 'image/jpeg', 10 * MB],
  ] as const)('enforces the exact size cap for %s', async (kind, content_type, cap) => {
    const ctx = await makeUploadsContext();
    const upload = (size_bytes: number) =>
      initiateUpload(ctx, ctx.traineeToken, { kind, content_type, size_bytes });

    const atCap = await upload(cap);
    const overCap = await upload(cap + 1);

    expect(overCap.status).toBe(400);
    expect(overCap.body).toEqual({ error: 'UPLOAD_TOO_LARGE', kind, max_size_bytes: cap });
    expect(atCap.status).toBe(201);
  });

  it('validates part_count bounds and body shape', async () => {
    const ctx = await makeUploadsContext();

    const zeroParts = await initiateUpload(ctx, ctx.traineeToken, { part_count: 0 });
    const tooManyParts = await initiateUpload(ctx, ctx.traineeToken, { part_count: 201 });
    const fanoutMismatch = await initiateUpload(ctx, ctx.traineeToken, {
      size_bytes: 1,
      part_count: 2,
    });
    const badKind = await initiateUpload(ctx, ctx.traineeToken, { kind: 'avatar' });
    const negativeSize = await initiateUpload(ctx, ctx.traineeToken, { size_bytes: -1 });

    for (const res of [zeroParts, tooManyParts, fanoutMismatch, badKind, negativeSize]) {
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
    }
    expect(ctx.oss.calls.initiate).toHaveLength(0);
  });

  it('enforces the per-owner active-upload quota before signing more parts', async () => {
    const ctx = await makeUploadsContext();

    for (let index = 0; index < 10; index += 1) {
      const response = await initiateUpload(ctx, ctx.traineeToken, {
        filename: `file-${String(index)}.mp4`,
      });
      expect(response.status).toBe(201);
    }
    const overQuota = await initiateUpload(ctx, ctx.traineeToken, { filename: 'too-many.mp4' });

    expect(overQuota.status).toBe(429);
    expect(overQuota.body).toEqual({ error: 'UPLOAD_QUOTA_EXCEEDED' });
    expect(ctx.oss.calls.signParts).toHaveLength(10);
  });

  describe('24-hour quota window', () => {
    const stale = new Date('2026-12-18T11:59:59.999Z');

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-19T12:00:00Z') });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function seedUploads(
      ctx: UploadsContext,
      count: number,
      status: AttachmentStatus,
      createdAt: Date,
    ) {
      await ctx.db
        .insertInto('attachments')
        .values(
          Array.from({ length: count }, (_, index) => ({
            owner_id: ids.trainee,
            kind: 'set_video' as const,
            oss_key: `${createdAt.toISOString()}/${String(index)}.mp4`,
            content_type: 'video/mp4',
            size_bytes: MB,
            part_count: 1,
            status,
            created_at: createdAt,
          })),
        )
        .execute();
    }

    it('ignores 10 uploading rows older than 24 hours', async () => {
      const ctx = await makeUploadsContext();
      await seedUploads(ctx, 10, 'uploading', stale);

      const response = await initiateUpload(ctx, ctx.traineeToken);

      expect(response.status).toBe(201);
    });

    it.each(['uploading', 'completing', 'aborting'] as const)(
      'counts 9 %s rows exactly 24 hours old and ignores 5 older rows',
      async (status) => {
        const ctx = await makeUploadsContext();
        await seedUploads(ctx, 5, status, stale);
        await seedUploads(ctx, 9, status, new Date('2026-12-18T12:00:00Z'));

        const tenth = await initiateUpload(ctx, ctx.traineeToken);
        expect(tenth.status).toBe(201);

        const overQuota = await initiateUpload(ctx, ctx.traineeToken);
        expect(overQuota.status).toBe(429);
        expect(overQuota.body).toEqual({ error: 'UPLOAD_QUOTA_EXCEEDED' });
      },
    );
  });

  it('rejects camelCase request fields (snake_case wire shape)', async () => {
    const ctx = await makeUploadsContext();

    const res = await request(ctx.app).post('/uploads/initiate').set(auth(ctx.traineeToken)).send({
      kind: 'set_video',
      contentType: 'video/mp4',
      sizeBytes: 1024,
      partCount: 1,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  it('requires authentication', async () => {
    const ctx = await makeUploadsContext();

    const res = await request(ctx.app).post('/uploads/initiate').send({});

    expect(res.status).toBe(401);
  });
});
