BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE vip_orders
  ADD COLUMN referral_discount_cents INT NOT NULL DEFAULT 0 CHECK (referral_discount_cents >= 0),
  ADD COLUMN referral_percent_off INT CHECK (referral_percent_off IS NULL OR referral_percent_off IN (10,20));

ALTER TABLE vip_orders DROP CONSTRAINT vip_orders_check;
ALTER TABLE vip_orders ADD CONSTRAINT vip_orders_amount_check
  CHECK (payable_cents > 0 AND payable_cents = list_cents - credit_cents - discount_cents - referral_discount_cents);

CREATE TABLE referral_codes (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$')
);
CREATE TABLE referrals (
  coach_user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  referrer_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('link','code')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (coach_user_id <> referrer_user_id)
);
CREATE TABLE referral_payouts (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('wechat','alipay')),
  object_key TEXT NOT NULL,
  real_name TEXT NOT NULL CHECK (length(real_name) BETWEEN 1 AND 30),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE referral_rewards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES vip_orders(id),
  referrer_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  coach_user_id UUID NOT NULL REFERENCES users(id),
  nth INT NOT NULL CHECK (nth BETWEEN 1 AND 3),
  paid_cents INT NOT NULL CHECK (paid_cents > 0),
  reward_cents INT NOT NULL CHECK (reward_cents >= 0),
  payable_on DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','voided','needs_attention')),
  paid_at TIMESTAMPTZ,
  paid_by UUID REFERENCES users(id) ON DELETE SET NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX referral_rewards_batch ON referral_rewards(status,payable_on);
CREATE INDEX referral_rewards_owner ON referral_rewards(referrer_user_id);

COMMIT;
