import { generateKeyPairSync, sign, createCipheriv, randomBytes } from 'node:crypto';
import { ConfigSchema } from '../../src/config';
function rsa() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}
export const merchant = rsa(),
  platform = rsa();
export const config = ConfigSchema.parse({
  DATABASE_URL: 'test',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
  PAYMENT_PROVIDER: 'live',
  WECHAT_MCH_ID: 'test-mch',
  WECHAT_APP_ID: 'test-app',
  WECHAT_CERT_SERIAL: 'test-serial',
  WECHAT_PLATFORM_KEY_ID: 'test-id',
  WECHAT_API_V3_KEY: randomBytes(16).toString('hex'),
  WECHAT_MERCHANT_PRIVATE_KEY: merchant.privateKey,
  WECHAT_PLATFORM_PUBLIC_KEY: platform.publicKey,
  ALIPAY_APP_ID: 'test-ali-app',
  ALIPAY_SELLER_ID: 'test-seller',
  ALIPAY_APP_PRIVATE_KEY: merchant.privateKey,
  ALIPAY_PUBLIC_KEY: platform.publicKey,
});
export function wxHeaders(body: string) {
  const ts = String(Math.floor(Date.now() / 1000)),
    nonce = 'response';
  return {
    'wechatpay-timestamp': ts,
    'wechatpay-nonce': nonce,
    'wechatpay-serial': 'test-id',
    'wechatpay-signature': sign(
      'sha256',
      Buffer.from([ts, nonce, body, ''].join('\n')),
      platform.privateKey,
    ).toString('base64'),
  };
}
export function wxNotice(no: string, total: number, extra: Record<string, unknown> = {}) {
  const nonce = randomBytes(6).toString('hex'),
    aad = 'transaction';
  const cipher = createCipheriv(
    'aes-256-gcm',
    Buffer.from(String(config.WECHAT_API_V3_KEY)),
    nonce,
  );
  cipher.setAAD(Buffer.from(aad));
  const encrypted = Buffer.concat([
    cipher.update(
      JSON.stringify({
        appid: 'test-app',
        mchid: 'test-mch',
        trade_state: 'SUCCESS',
        out_trade_no: no,
        transaction_id: 'txn' + no,
        success_time: new Date().toISOString(),
        amount: { total, currency: 'CNY' },
        ...extra,
      }),
    ),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const body = JSON.stringify({
    event_type: 'TRANSACTION.SUCCESS',
    resource: {
      algorithm: 'AEAD_AES_256_GCM',
      nonce,
      associated_data: aad,
      ciphertext: encrypted.toString('base64'),
    },
  });
  return { body, headers: wxHeaders(body) };
}

export function aliSigned<T extends Record<string, string>>(values: T) {
  const payload = Object.entries(values)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => k + '=' + v)
    .join('&');
  return {
    ...values,
    sign_type: 'RSA2',
    sign: sign('sha256', Buffer.from(payload), platform.privateKey).toString('base64'),
  };
}
export function aliResponse(method: string, data: object) {
  const body = JSON.stringify(data);
  const sig = sign('sha256', Buffer.from(body), platform.privateKey).toString('base64');
  return new Response(
    JSON.stringify({ [method.replaceAll('.', '_') + '_response']: data, sign: sig }),
  );
}
