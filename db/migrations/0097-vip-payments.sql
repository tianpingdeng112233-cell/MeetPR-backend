BEGIN;
ALTER TABLE coach_entitlement_events DROP CONSTRAINT coach_entitlement_events_kind_check;
ALTER TABLE coach_entitlement_events ADD CONSTRAINT coach_entitlement_events_kind_check
  CHECK (kind IN ('trial_started','admin_set','legacy_backfill','payment','refund'));

CREATE TABLE vip_coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (length(code) > 0 AND code = upper(code)),
  percent_off INT NOT NULL CHECK (percent_off BETWEEN 1 AND 99),
  valid_from DATE NOT NULL,
  valid_until DATE NOT NULL CHECK (valid_until >= valid_from),
  max_uses INT CHECK (max_uses > 0),
  note TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at TIMESTAMPTZ
);
CREATE TABLE vip_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  out_trade_no TEXT NOT NULL UNIQUE,
  coach_user_id UUID NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('open','renew','upgrade')),
  tier TEXT NOT NULL CHECK (tier IN ('starter','growth','senior')),
  list_cents INT NOT NULL CHECK (list_cents > 0),
  credit_cents INT NOT NULL CHECK (credit_cents >= 0),
  coupon_id UUID REFERENCES vip_coupons(id),
  discount_cents INT NOT NULL CHECK (discount_cents >= 0),
  payable_cents INT NOT NULL CHECK (payable_cents > 0 AND payable_cents = list_cents - credit_cents - discount_cents),
  channel TEXT NOT NULL CHECK (channel IN ('wechat','alipay')),
  provider TEXT NOT NULL CHECK (provider IN ('stub','live')),
  status TEXT NOT NULL CHECK (status IN ('pending','paid','closed','refunded')),
  needs_refund BOOLEAN NOT NULL DEFAULT false,
  superseded BOOLEAN NOT NULL DEFAULT false,
  quoted_vip_tier TEXT,
  quoted_vip_until DATE,
  expires_at TIMESTAMPTZ NOT NULL,
  paid_at TIMESTAMPTZ,
  provider_txn_id TEXT,
  period_start DATE,
  period_until DATE,
  refunded_at TIMESTAMPTZ,
  refund_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(channel,provider,provider_txn_id)
);
CREATE UNIQUE INDEX vip_orders_pending_coach ON vip_orders(coach_user_id) WHERE status='pending';
CREATE INDEX vip_orders_coach_time ON vip_orders(coach_user_id,created_at DESC);
CREATE INDEX vip_orders_refund_queue ON vip_orders(needs_refund DESC,created_at DESC,id DESC);
CREATE TABLE vip_coupon_redemptions (
  coupon_id UUID NOT NULL REFERENCES vip_coupons(id),
  coach_user_id UUID NOT NULL REFERENCES users(id),
  order_id UUID NOT NULL UNIQUE REFERENCES vip_orders(id),
  PRIMARY KEY(coupon_id,coach_user_id)
);
COMMIT;
