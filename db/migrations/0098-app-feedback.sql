ALTER TABLE public.contact_requests
  ADD COLUMN user_id UUID REFERENCES public.users(id) ON DELETE CASCADE,
  ADD COLUMN category TEXT,
  ADD COLUMN app_version TEXT,
  ADD COLUMN build TEXT,
  ADD COLUMN platform TEXT,
  ADD COLUMN screenshot_count INTEGER,
  DROP CONSTRAINT contact_requests_kind_check,
  ADD CONSTRAINT contact_requests_kind_check CHECK (kind IN ('site_contact', 'vip_capacity', 'app_feedback'));
