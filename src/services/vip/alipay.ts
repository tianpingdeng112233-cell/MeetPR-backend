import { verify } from 'node:crypto';
import { z } from 'zod';
import { AlipayCredentials, type Config } from '../../config';
import {
  notifyBase,
  paymentTime,
  pem,
  ChannelFailure,
  channelIO,
  signRequest,
  verifyResponse,
  type Checkout,
  type Channel,
} from './channel';

function canonical(fields: Record<string, string>) {
  return Object.keys(fields)
    .sort()
    .flatMap((k) => (fields[k] ? [k + '=' + fields[k]] : []))
    .join('&');
}
function shanghaiTime(date: Date) {
  return new Date(date.getTime() + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
}
function paid(data: unknown, timeField: 'gmt_payment' | 'send_pay_date') {
  const p = z
    .object({
      trade_status: z.enum(['TRADE_SUCCESS', 'TRADE_FINISHED']),
      trade_no: z.string().min(1),
      out_trade_no: z.string().min(1),
      total_amount: z.string().regex(/^\d{1,8}(\.\d{1,2})?$/),
      gmt_payment: z.string().optional(),
      send_pay_date: z.string().optional(),
    })
    .parse(data);
  const [whole, fraction = ''] = p.total_amount.split('.');
  return {
    no: p.out_trade_no,
    txn: p.trade_no,
    cents: Number(whole) * 100 + Number(fraction.padEnd(2, '0')),
    paidAt: paymentTime(
      z
        .string()
        .regex(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
        .parse(p[timeField])
        .replace(' ', 'T') + '+08:00',
    ),
  };
}
export function createAlipay(config: Config, fetchImpl: typeof fetch) {
  const c = AlipayCredentials.parse(config);
  const base = 'https://openapi.alipay.com/gateway.do';
  const invalid = () => new Error('INVALID_ALIPAY_PAYMENT');
  function params(method: string, biz: object, notify = false) {
    const fields = {
      app_id: c.ALIPAY_APP_ID,
      method,
      format: 'JSON',
      charset: 'utf-8',
      sign_type: 'RSA2',
      timestamp: shanghaiTime(new Date()),
      version: '1.0',
      biz_content: JSON.stringify(biz),
      ...(notify ? { notify_url: notifyBase + '/alipay/notify' } : {}),
    };
    return new URLSearchParams({
      ...fields,
      sign: signRequest(Buffer.from(canonical(fields)), c.ALIPAY_APP_PRIVATE_KEY),
    });
  }
  async function call(method: string, no: string) {
    const body = params(method, {
      out_trade_no: no,
      ...(method === 'alipay.trade.query' ? { query_options: ['trade_settle_info'] } : {}),
    });
    const res = await channelIO(() =>
      fetchImpl(base + '?charset=utf-8', {
        method: 'POST',
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      }),
    );
    if (!res.ok) throw new ChannelFailure('http_' + String(res.status));
    // Verify the original response object bytes, including escaping and whitespace.
    const name = method.replaceAll('.', '_') + '_response';
    const match = new RegExp(
      '^\\s*\\{\\s*"' +
        name +
        '"\\s*:\\s*(\\{[\\s\\S]*\\})\\s*,\\s*"sign"\\s*:\\s*"([A-Za-z0-9+/=]+)"\\s*\\}\\s*$',
    ).exec(await channelIO(() => res.text()));
    if (!match?.[1] || !match[2]) throw new ChannelFailure('invalid_signature_envelope');
    verifyResponse(Buffer.from(match[1]), c.ALIPAY_PUBLIC_KEY, match[2]);
    const data = z.record(z.unknown()).parse(JSON.parse(match[1]));
    if (data.code === '40004' && data.sub_code === 'ACQ.TRADE_NOT_EXIST') return undefined;
    if (data.code !== '10000') {
      const code =
        typeof data.code === 'string' &&
        ['20000', '20001', '40001', '40002', '40004', '40006'].includes(data.code)
          ? data.code
          : undefined;
      throw new ChannelFailure('provider_rejected', code);
    }
    if (
      data.out_trade_no !== no ||
      (data.seller_id !== undefined && data.seller_id !== c.ALIPAY_SELLER_ID) ||
      (data.app_id !== undefined && data.app_id !== c.ALIPAY_APP_ID)
    )
      throw invalid();
    return data;
  }
  return {
    create(o: Checkout) {
      const biz = {
        out_trade_no: o.no,
        product_code: 'FAST_INSTANT_TRADE_PAY',
        subject: 'MeetPR 教练 VIP',
        total_amount: (o.cents / 100).toFixed(2),
        time_expire: shanghaiTime(o.expiresAt),
      };
      const pagePayUrl = (content: object) =>
        base + '?' + params('alipay.trade.page.pay', content, true).toString();
      return Promise.resolve({
        alipayPayUrl: pagePayUrl(biz),
        alipayQrUrl: pagePayUrl({ ...biz, qr_pay_mode: '4', qrcode_width: 200 }),
      });
    },
    async query(no: string) {
      const data = await call('alipay.trade.query', no);
      if (!data) return 'missing';
      if (data.trade_status === 'WAIT_BUYER_PAY') return 'unpaid';
      if (data.trade_status === 'TRADE_CLOSED') return 'closed';
      const details = z
        .object({
          trade_settle_detail_list: z.array(
            z.object({ operation_type: z.string(), trans_in: z.string().optional() }),
          ),
        })
        .safeParse(data.trade_settle_info);
      const recipient =
        details.success &&
        details.data.trade_settle_detail_list.some(
          (item) =>
            (item.operation_type === 'settle' || item.operation_type === 'on_settle') &&
            item.trans_in === c.ALIPAY_SELLER_ID,
        );
      if (data.seller_id !== c.ALIPAY_SELLER_ID && !recipient) throw invalid();
      if (data.trans_currency && data.trans_currency !== 'CNY') throw invalid();
      return paid(data, 'send_pay_date');
    },
    async close(no: string) {
      if (!(await call('alipay.trade.close', no))) throw invalid();
    },
    notify(input: unknown) {
      const { sign: sig, sign_type, ...fields } = z.record(z.string()).parse(input);
      if (
        !sig ||
        sign_type !== 'RSA2' ||
        !verify(
          'RSA-SHA256',
          Buffer.from(canonical(fields)),
          pem(c.ALIPAY_PUBLIC_KEY),
          Buffer.from(sig, 'base64'),
        ) ||
        fields.app_id !== c.ALIPAY_APP_ID ||
        fields.seller_id !== c.ALIPAY_SELLER_ID
      )
        throw invalid();
      if (fields.trade_status === 'TRADE_CLOSED' || fields.trade_status === 'WAIT_BUYER_PAY')
        return null;
      return paid(fields, 'gmt_payment');
    },
  } satisfies Channel & { notify: (input: unknown) => ReturnType<typeof paid> | null };
}
