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
  create(order: Checkout): Promise<{ wechatCodeUrl?: string; alipayPayUrl?: string }>;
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
