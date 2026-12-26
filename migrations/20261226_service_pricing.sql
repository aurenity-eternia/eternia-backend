CREATE TABLE IF NOT EXISTS public.service_pricing (
  service_key TEXT PRIMARY KEY,
  price_eternian NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (price_eternian >= 0),
  duration_minutes INTEGER NOT NULL DEFAULT 30 CHECK (duration_minutes >= 0),
  free_messages_limit INTEGER NOT NULL DEFAULT 0 CHECK (free_messages_limit >= 0),
  is_free BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.service_pricing
  (service_key, price_eternian, duration_minutes, free_messages_limit, is_free)
VALUES
  ('EXPERT_VIDEO', 10, 30, 0, FALSE),
  ('PEER_CHAT', 5, 30, 5, FALSE),
  ('BLACKBOX_VOICE', 10, 30, 0, FALSE),
  ('SOUND_THERAPY', 0, 0, 0, FALSE)
ON CONFLICT (service_key) DO NOTHING;

ALTER TABLE public.service_pricing ENABLE ROW LEVEL SECURITY;
NOTIFY pgrst, 'reload schema';
