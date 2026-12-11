import { createDecipheriv, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import { WechatCredentials, type Config } from '../../config';
import {
  notifyBase,
  paymentTime,
  ChannelFailure,
  channelIO,
  signRequest,
  verifyResponse,
  type Channel,
  type Checkout,
} from './channel';

const wechatErrorCodes = new Set([
  'ORDER_NOT_EXIST',
  'SIGN_ERROR',
  'PARAM_ERROR',
  'INVALID_REQUEST',
  'RESOURCE_NOT_EXISTS',
  'PARAM_FORMAT_ERROR',
  'APPID_MCHID_NOT_MATCH',
  'NO_AUTH',
  'MCH_NOT_EXISTS',
  'INVALID_SIGNATURE',
  'SYSTEM_ERROR',
  'FREQUENCY_LIMITED',
  'ORDER_CLOSED',
  'OUT_TRADE_NO_USED',
  'RULE_LIMIT',
  'PERMISSION_DENIED',
  'INVALID_PLATFORM_CERT',
]);

export function createWechat(config: Config, fetchImpl: typeof fetch) {
  const c = WechatCredentials.parse(config);
  const base = 'https://api.mch.weixin.qq.com';
  const invalid = () => new Error('INVALID_WECHAT_PAYMENT');
  function authenticate(raw: string | Buffer, h: Headers) {
    const ts = h.get('wechatpay-timestamp'),
      nonce = h.get('wechatpay-nonce'),
      sig = h.get('wechatpay-signature');
    if (!ts || !/^\d+$/.test(ts) || !nonce || !sig || !h.get('wechatpay-serial'))
      throw new ChannelFailure('invalid_signature_headers');
    if (Math.abs(Date.now() / 1000 - Number(ts)) > 300)
      throw new ChannelFailure('timestamp_out_of_range');
    if (h.get('wechatpay-serial') !== c.WECHAT_PLATFORM_KEY_ID)
      throw new ChannelFailure('serial_mismatch');
    verifyResponse(
      Buffer.concat([Buffer.from(ts + '\n' + nonce + '\n'), Buffer.from(raw), Buffer.from('\n')]),
      c.WECHAT_PLATFORM_PUBLIC_KEY,
      sig,
    );
  }
  async function call(
    method: string,
    path: string,
    data?: object,
  ): Promise<Record<string, unknown>> {
    const ts = String(Math.floor(Date.now() / 1000)),
      nonce = randomBytes(16).toString('hex'),
      body = data ? JSON.stringify(data) : '';
    const sig = signRequest(
      Buffer.from([method, path, ts, nonce, body, ''].join('\n')),
      c.WECHAT_MERCHANT_PRIVATE_KEY,
    );
    const authorization = `WECHATPAY2-SHA256-RSA2048 mchid="${c.WECHAT_MCH_ID}",nonce_str="${nonce}",signature="${sig}",timestamp="${ts}",serial_no="${c.WECHAT_CERT_SERIAL}"`;
    const res = await channelIO(() =>
      fetchImpl(base + path, {
        method,
        redirect: 'error',
        headers: {
          Authorization: authorization,
          'Wechatpay-Serial': c.WECHAT_PLATFORM_KEY_ID,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        ...(body ? { body } : {}),
        signal: AbortSignal.timeout(5000),
      }),
    );
    const raw = Buffer.from(await channelIO(() => res.arrayBuffer()));
    if (!res.ok) {
      // Error responses may be unsigned. Only the documented lookup miss
      // from the authenticated HTTPS endpoint has a local unpaid meaning.
      let code: string | undefined;
      try {
        const error = z.object({ code: z.string() }).safeParse(JSON.parse(raw.toString()));
        if (error.success && wechatErrorCodes.has(error.data.code)) code = error.data.code;
      } catch {
        /* Non-JSON gateway response. Keep the HTTP status. */
      }
      if (res.status === 404 && method === 'GET' && code === 'ORDER_NOT_EXIST') return { code };
      throw new ChannelFailure('http_' + String(res.status), code);
    }
    authenticate(raw, res.headers);
    if (path.endsWith('/close')) {
      if (res.status === 204 && raw.length === 0) return {};
      throw invalid();
    }
    const result = z.record(z.unknown()).parse(JSON.parse(raw.toString()));
    return result;
  }
  const path = (no: string) => '/v3/pay/transactions/out-trade-no/' + encodeURIComponent(no);
  function receipt(data: unknown) {
    const p = z
      .object({
        appid: z.literal(c.WECHAT_APP_ID),
        mchid: z.literal(c.WECHAT_MCH_ID),
        trade_state: z.literal('SUCCESS'),
        out_trade_no: z.string().min(1),
        transaction_id: z.string().min(1),
        success_time: z.string().datetime({ offset: true }),
        amount: z.object({ total: z.number().int().positive(), currency: z.literal('CNY') }),
      })
      .parse(data);
    return {
      no: p.out_trade_no,
      txn: p.transaction_id,
      paidAt: paymentTime(p.success_time),
      cents: p.amount.total,
    };
  }
  return {
    async create(o: Checkout) {
      const r = await call('POST', '/v3/pay/transactions/native', {
        appid: c.WECHAT_APP_ID,
        mchid: c.WECHAT_MCH_ID,
        description: 'MeetPR 教练 VIP',
        out_trade_no: o.no,
        time_expire: o.expiresAt.toISOString().replace(/\.\d{3}Z$/, '+00:00'),
        notify_url: notifyBase + '/wechat/notify',
        amount: { total: o.cents, currency: 'CNY' },
      });
      return { wechatCodeUrl: z.string().startsWith('weixin://').parse(r.code_url) };
    },
    async query(no: string) {
      const r = await call('GET', path(no) + '?mchid=' + encodeURIComponent(c.WECHAT_MCH_ID));
      if (r.code === 'ORDER_NOT_EXIST') return 'missing';
      if (r.out_trade_no !== no || r.mchid !== c.WECHAT_MCH_ID || r.appid !== c.WECHAT_APP_ID)
        throw invalid();
      if (r.trade_state === 'CLOSED') return 'closed';
      if (r.trade_state === 'NOTPAY' || r.trade_state === 'USERPAYING') return 'unpaid';
      return receipt(r);
    },
    async close(no: string) {
      await call('POST', path(no) + '/close', { mchid: c.WECHAT_MCH_ID });
    },
    notify(raw: string | Buffer, headers: IncomingHttpHeaders) {
      const h = new Headers();
      for (const [k, v] of Object.entries(headers)) if (typeof v === 'string') h.set(k, v);
      authenticate(raw, h);
      const { resource: r } = z
        .object({
          event_type: z.literal('TRANSACTION.SUCCESS'),
          resource: z.object({
            algorithm: z.literal('AEAD_AES_256_GCM'),
            associated_data: z.string().optional(),
            nonce: z.string(),
            ciphertext: z.string(),
          }),
        })
        .parse(JSON.parse(raw.toString()));
      const data = Buffer.from(r.ciphertext, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', Buffer.from(c.WECHAT_API_V3_KEY), r.nonce);
      cipher.setAAD(Buffer.from(r.associated_data ?? ''));
      cipher.setAuthTag(data.subarray(-16));
      return receipt(
        JSON.parse(
          Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]).toString('utf8'),
        ),
      );
    },
  } satisfies Channel & {
    notify: (raw: string | Buffer, headers: IncomingHttpHeaders) => ReturnType<typeof receipt>;
  };
}
