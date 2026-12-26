import type { Kysely } from 'kysely';
import type { Database, PayChannel } from '../../db/types';
import type { Logger } from '../../logger';
import type { OssService } from '../oss';
import { VipError } from '../vip/pricing';

export const maxImageBytes = 5 * 1024 * 1024;
export function storage(oss?: OssService) {
  if (!oss) throw new VipError('VIP_SERVICE_UNAVAILABLE', 503);
  return oss;
}
export async function deleteImage(oss: OssService, logger: Logger, key: string) {
  try {
    await oss.deleteObject(key);
  } catch {
    logger.warn('referral_image_cleanup_failed');
  }
}
export async function signedPayout(oss: OssService | undefined, key: string) {
  return storage(oss).signGetUrl(key, 300);
}
async function checkImage(client: OssService, key: string, fetchImpl: typeof fetch) {
  const meta = await client.headObject(key);
  if (
    !meta ||
    !Number.isSafeInteger(meta.sizeBytes) ||
    meta.sizeBytes < 1 ||
    meta.sizeBytes > maxImageBytes
  )
    throw new VipError('INVALID_UPLOAD');
  const expected = key.endsWith('.png')
    ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    : [0xff, 0xd8, 0xff];
  const response = await fetchImpl(await client.signGetUrl(key, 60), {
    method: 'GET',
    headers: { Range: 'bytes=0-7' },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new VipError('VIP_SERVICE_UNAVAILABLE', 503);
  }
  // Stop at the signature even if the storage endpoint ignores Range.
  const reader = response.body.getReader();
  try {
    let offset = 0;
    while (offset < expected.length) {
      const chunk = await reader.read();
      if (chunk.done) throw new VipError('INVALID_UPLOAD');
      for (const byte of chunk.value) {
        if (byte !== expected[offset]) throw new VipError('INVALID_UPLOAD');
        if (++offset === expected.length) return;
      }
    }
  } finally {
    await reader.cancel();
  }
}

interface Payout {
  type: PayChannel;
  realName: string;
  upload?: { objectKey: string; uploadId: string; etag: string } | undefined;
}
export async function savePayout(
  db: Kysely<Database>,
  logger: Logger,
  oss: OssService | undefined,
  user: string,
  { type, realName, upload }: Payout,
  fetchImpl: typeof fetch,
) {
  if (upload) {
    const { objectKey, uploadId, etag } = upload;
    const prefix = 'referral-payouts/' + user + '/';
    if (
      !objectKey.startsWith(prefix) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(?:jpg|png)$/.test(
        objectKey.slice(prefix.length),
      )
    )
      throw new VipError('INVALID_UPLOAD');
    const client = storage(oss);
    // This endpoint has no stored client size. Both adapters ignore the hint. HEAD is authoritative.
    await client.completeMultipartUpload(objectKey, uploadId, [{ part_number: 1, etag }], 0);
  }
  let previous: string | undefined;
  try {
    if (upload) await checkImage(storage(oss), upload.objectKey, fetchImpl);
    previous = await db.transaction().execute(async (trx) => {
      const owner = await trx
        .selectFrom('users')
        .select('id')
        .where('id', '=', user)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!owner) throw new VipError('AUTH_INVALID_TOKEN', 401);
      const old = await trx
        .selectFrom('referral_payouts')
        .select(['object_key', 'type'])
        .where('user_id', '=', user)
        .executeTakeFirst();
      if (!upload && old?.type !== type) throw new VipError('INVALID_UPLOAD');
      const key = upload?.objectKey ?? old?.object_key;
      if (!key) throw new VipError('INVALID_UPLOAD');
      const data = { type, real_name: realName, object_key: key, updated_at: new Date() };
      await trx
        .insertInto('referral_payouts')
        .values({ ...data, user_id: user })
        .onConflict((oc) => oc.column('user_id').doUpdateSet(data))
        .execute();
      return old?.object_key;
    });
  } catch (error) {
    if (oss && upload) await deleteImage(oss, logger, upload.objectKey);
    throw error;
  }
  if (oss && upload && previous && upload.objectKey !== previous)
    await deleteImage(oss, logger, previous);
}
