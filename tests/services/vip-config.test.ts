import { expect, it } from 'vitest';
import { ConfigSchema } from '../../src/config';
const env = {
  DATABASE_URL: 'test',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
};
it('defaults to stub and rejects production enforcement without live payment credentials', () => {
  expect(ConfigSchema.parse(env).PAYMENT_PROVIDER).toBe('stub');
  expect(
    ConfigSchema.safeParse({ ...env, NODE_ENV: 'production', COACH_BILLING_ENFORCED: 'true' })
      .success,
  ).toBe(false);
  expect(ConfigSchema.safeParse({ ...env, PAYMENT_PROVIDER: 'live' }).success).toBe(false);
});
