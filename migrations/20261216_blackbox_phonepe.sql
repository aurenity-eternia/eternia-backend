CREATE TABLE IF NOT EXISTS public.blackbox_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  price_inr NUMERIC(10, 2) NOT NULL DEFAULT 10 CHECK (price_inr >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL
);

INSERT INTO public.blackbox_settings (id, price_inr)
VALUES (1, 10)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.blackbox_referral_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  discount_percent NUMERIC(5, 2) NOT NULL CHECK (discount_percent >= 0 AND discount_percent <= 100),
  is_used BOOLEAN NOT NULL DEFAULT FALSE,
  used_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  used_at TIMESTAMPTZ,
  reserved_order_id TEXT UNIQUE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.blackbox_payment_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_order_id TEXT NOT NULL UNIQUE,
  razorpay_order_id TEXT UNIQUE,
  razorpay_payment_id TEXT UNIQUE,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  referral_code_id UUID REFERENCES public.blackbox_referral_codes(id) ON DELETE SET NULL,
  price_inr NUMERIC(10, 2) NOT NULL CHECK (price_inr >= 0),
  discount_percent NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100),
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  status TEXT NOT NULL DEFAULT 'CREATED'
    CHECK (status IN ('CREATED', 'PROCESSING', 'COMPLETED', 'FAILED')),
  session_id UUID REFERENCES public.sessions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.blackbox_payment_orders
  ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT UNIQUE;

ALTER TABLE public.blackbox_payment_orders
  ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT UNIQUE;

CREATE INDEX IF NOT EXISTS blackbox_payment_orders_user_created_idx
  ON public.blackbox_payment_orders (user_id, created_at DESC);

ALTER TABLE public.blackbox_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.blackbox_referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.blackbox_payment_orders ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
