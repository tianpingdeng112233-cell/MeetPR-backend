-- Retain the inbox and its submissions on application rollback.
CREATE TABLE IF NOT EXISTS public.contact_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('site_contact', 'vip_capacity')),
  name VARCHAR(30) NOT NULL,
  reach VARCHAR(60) NOT NULL,
  message VARCHAR(500),
  coach_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  wechat TEXT,
  requested_students INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  handled_at TIMESTAMPTZ
);
