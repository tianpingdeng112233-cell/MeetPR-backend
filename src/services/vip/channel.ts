import { sign, verify } from 'node:crypto';
export interface Checkout {
  no: string;
  cents: number;
  expiresAt: Date;
}
export interface Receipt {
  no: string;
  cents: number;
  txn: string;
  paidAt: Date;
}
export interface Channel {
  create(order: Checkout): Promise<{
    wechatCodeUrl?: string;
    alipayPayUrl?: string;
    alipayQrUrl?: string;
  }>;
  query(no: string): Promise<Receipt | 'unpaid' | 'closed' | 'missing'>;
  close(no: string): Promise<void>;
}
export function paymentTime(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('INVALID_PAYMENT_TIME');
  return date;
}
export const notifyBase = 'https://app.meetpr.cn/payments';
export const pem = (key: string) => key.replace(/\\n/g, '\n');

// Only constructed from local categories. Provider text and exception messages can contain payment data.
export class ChannelFailure extends Error {
  constructor(
    readonly reason: string,
    readonly code?: string,
  ) {
    super(reason);
  }
}

const networkCodes = new Set([
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
export async function channelIO<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (err) {
    const cause = err instanceof Error && err.cause ? err.cause : err;
    const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
    if (typeof code === 'string' && networkCodes.has(code))
      throw new ChannelFailure('network:' + code);
    throw new ChannelFailure(
      err instanceof Error && err.name === 'TimeoutError' ? 'network:ETIMEDOUT' : 'network:unknown',
    );
  }
}

export function signRequest(data: Buffer, privateKey: string) {
  try {
    return sign('RSA-SHA256', data, pem(privateKey)).toString('base64');
  } catch {
    throw new ChannelFailure('sign_failed');
  }
}
export function verifyResponse(data: Buffer, publicKey: string, signature: string) {
  let verified: boolean;
  try {
    verified = verify('RSA-SHA256', data, pem(publicKey), Buffer.from(signature, 'base64'));
  } catch {
    throw new ChannelFailure('verify_failed');
  }
  if (!verified) throw new ChannelFailure('verify_failed');
}
