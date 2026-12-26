ALTER TABLE public.service_payment_orders
  ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES public.sessions(id) ON DELETE SET NULL;

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by_role TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;

CREATE TABLE IF NOT EXISTS public.refund_policy (
  policy_key TEXT PRIMARY KEY CHECK (policy_key = 'default'),
  user_early_cutoff_hours NUMERIC(6, 2) NOT NULL DEFAULT 1,
  user_early_refund_percent NUMERIC(5, 2) NOT NULL DEFAULT 100,
  user_late_refund_percent NUMERIC(5, 2) NOT NULL DEFAULT 50,
  provider_refund_percent NUMERIC(5, 2) NOT NULL DEFAULT 100,
  provider_review_sla_hours INTEGER NOT NULL DEFAULT 24,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.refund_policy (policy_key)
VALUES ('default')
ON CONFLICT (policy_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.refund_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL UNIQUE REFERENCES public.sessions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  cancellation_actor TEXT NOT NULL CHECK (cancellation_actor IN ('USER', 'PROVIDER')),
  cancellation_reason TEXT NOT NULL DEFAULT '',
  original_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  refund_percent NUMERIC(5, 2) NOT NULL DEFAULT 0,
  refund_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('WALLET', 'RAZORPAY', 'NONE')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSING', 'PAID', 'REJECTED', 'FAILED')),
  admin_note TEXT,
  reviewed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  due_at TIMESTAMPTZ,
  razorpay_refund_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS refund_requests_status_created_idx
  ON public.refund_requests (status, created_at DESC);

ALTER TABLE public.refund_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refund_requests ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
