CREATE TABLE IF NOT EXISTS public.app_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.app_items ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_items TO anon, authenticated;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='app_items' AND policyname='app_items_shared') THEN
    CREATE POLICY app_items_shared ON public.app_items FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
  END IF;
END $$;
