import { verify } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createWechat } from '../../src/services/vip/wechat';
import {
  merchant,
  config,
  wxNotice,
  wxHeaders,
  aliSigned,
  aliResponse,
} from '../helpers/vip-channels';
import { createAlipay } from '../../src/services/vip/alipay';

it('verifies the untouched WeChat body before decrypting the signed payment', () => {
  const wx = createWechat(config, vi.fn());
  const { body, headers } = wxNotice('wx1', 24900);
  expect(wx.notify(body, headers)).toMatchObject({ no: 'wx1', cents: 24900, txn: 'txnwx1' });
  expect(() => wx.notify(body + ' ', headers)).toThrow();
});
it('signs Native requests and authenticates the code URL response', async () => {
  const fetchImpl = vi.fn<typeof fetch>((url, init) => {
    expect(new Headers(init?.headers).get('Wechatpay-Serial')).toBe(config.WECHAT_PLATFORM_KEY_ID);
    const h = new Headers(init?.headers).get('authorization') ?? '';
    const field = (name: string) => new RegExp(name + '="([^"]+)"').exec(h)?.[1] ?? '';
    expect(
      verify(
        'sha256',
        Buffer.from(
          [
            'POST',
            new URL(url instanceof Request ? url.url : url).pathname,
            field('timestamp'),
            field('nonce_str'),
            typeof init?.body === 'string' ? init.body : '',
            '',
          ].join('\n'),
        ),
        merchant.publicKey,
        Buffer.from(field('signature'), 'base64'),
      ),
    ).toBe(true);
    const body = JSON.stringify({ code_url: 'weixin://wxpay/test' });
    return Promise.resolve(new Response(body, { headers: wxHeaders(body) }));
  });
  expect(
    await createWechat(config, fetchImpl).create({
      no: 'wx1',
      cents: 24900,
      expiresAt: new Date(Date.now() + 900000),
    }),
  ).toEqual({ wechatCodeUrl: 'weixin://wxpay/test' });
});
it('signs Alipay checkout and inline QR URLs for the same order', async () => {
  const { alipayPayUrl, alipayQrUrl } = await createAlipay(config, vi.fn()).create({
    no: 'ali1',
    cents: 24900,
    expiresAt: new Date('2026-12-21T00:15:00Z'),
  });
  function verifiedBiz(url: string) {
    expect(url).toMatch(/^https:\/\/openapi\.alipay\.com\/gateway\.do\?/);
    const p = new URL(url).searchParams;
    expect(p.get('method')).toBe('alipay.trade.page.pay');
    expect(p.get('sign_type')).toBe('RSA2');
    expect(p.get('notify_url')).toBe('https://app.meetpr.cn/payments/alipay/notify');
    const sig = p.get('sign') ?? '';
    p.delete('sign');
    p.sort();
    expect(
      verify(
        'sha256',
        Buffer.from([...p].map(([k, v]) => k + '=' + v).join('&')),
        merchant.publicKey,
        Buffer.from(sig, 'base64'),
      ),
    ).toBe(true);
    return JSON.parse(String(p.get('biz_content'))) as Record<string, unknown>;
  }
  const pay = verifiedBiz(alipayPayUrl);
  expect(pay).toEqual({
    out_trade_no: 'ali1',
    product_code: 'FAST_INSTANT_TRADE_PAY',
    subject: 'MeetPR 教练 VIP',
    total_amount: '249.00',
    time_expire: '2026-12-21 08:15:00',
  });
  expect(verifiedBiz(alipayQrUrl)).toEqual({ ...pay, qr_pay_mode: '4', qrcode_width: 200 });
});
it('rejects altered Alipay notifications and merchants', () => {
  const ali = createAlipay(config, vi.fn());
  const params = {
    app_id: 'test-ali-app',
    seller_id: 'test-seller',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '249.00',
    trade_no: 'txn',
    out_trade_no: 'ali1',
    gmt_payment: '2026-12-04 00:01:00',
  };
  expect(ali.notify(aliSigned(params))).toMatchObject({
    no: 'ali1',
    cents: 24900,
    paidAt: new Date('2026-12-03T16:01:00Z'),
  });
  expect(() => ali.notify({ ...aliSigned(params), total_amount: '1.00' })).toThrow();
  expect(() => ali.notify(aliSigned({ ...params, seller_id: 'different' }))).toThrow();
});
it('checks the actual Alipay settlement recipient on active queries and only closes a matching trade', async () => {
  const no = 'trade01';
  const data = {
    code: '10000',
    out_trade_no: no,
    trade_no: 'ali01',
    total_amount: '249.00',
    trade_status: 'TRADE_SUCCESS',
    send_pay_date: '2026-12-04 01:10:01',
    trade_settle_info: {
      trade_settle_detail_list: [{ operation_type: 'settle', trans_in: 'test-seller' }],
    },
  };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(aliResponse('alipay.trade.query', data))
    .mockResolvedValueOnce(
      aliResponse('alipay.trade.query', {
        ...data,
        trade_settle_info: {
          trade_settle_detail_list: [{ operation_type: 'settle', trans_in: 'other' }],
        },
      }),
    )
    .mockResolvedValueOnce(aliResponse('alipay.trade.close', { code: '10000', out_trade_no: no }));
  const ali = createAlipay(config, fetchImpl);
  expect(await ali.query(no)).toMatchObject({ no, cents: 24900 });
  await expect(ali.query(no)).rejects.toThrow();
  await ali.close(no);
});

it('verifies signed WeChat query results and requires an authenticated close acknowledgement', async () => {
  const no = 'query01';
  const raw = JSON.stringify({
    appid: 'test-app',
    mchid: 'test-mch',
    out_trade_no: no,
    trade_state: 'SUCCESS',
    transaction_id: 'txn01',
    success_time: '2026-12-03T16:01:00Z',
    amount: { currency: 'CNY', total: 24900 },
  });
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(raw, { headers: wxHeaders(raw) }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 204, headers: wxHeaders('') }));
  const wx = createWechat(config, transport);
  expect(await wx.query(no)).toMatchObject({
    no,
    cents: 24900,
    paidAt: new Date('2026-12-03T16:01:00Z'),
  });
  await expect(wx.close(no)).rejects.toThrow();
  await wx.close(no);
});
