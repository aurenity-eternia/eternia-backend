CREATE TABLE IF NOT EXISTS public.service_payment_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_order_id TEXT NOT NULL UNIQUE,
  razorpay_order_id TEXT UNIQUE,
  razorpay_payment_id TEXT UNIQUE,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  service_key TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'CREATED'
    CHECK (status IN ('CREATED', 'PROCESSING', 'COMPLETED', 'FAILED')),
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS service_payment_orders_user_created_idx
  ON public.service_payment_orders (user_id, created_at DESC);

ALTER TABLE public.service_payment_orders ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
