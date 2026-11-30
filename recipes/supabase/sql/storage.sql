CREATE TABLE IF NOT EXISTS public.app_uploads (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 255),
  type text NOT NULL,
  size integer NOT NULL CHECK(size BETWEEN 1 AND 4194304),
  object_path text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.app_uploads ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON public.app_uploads TO authenticated;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='app_uploads' AND policyname='app_uploads_owner') THEN
    CREATE POLICY app_uploads_owner ON public.app_uploads FOR ALL TO authenticated
      USING (owner_id=(SELECT auth.uid())) WITH CHECK (owner_id=(SELECT auth.uid()));
  END IF;
END $$;
INSERT INTO storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
VALUES ('uploads', 'uploads', false, 4194304, ARRAY['image/png','image/jpeg','image/webp','application/pdf','text/plain'])
ON CONFLICT(id) DO NOTHING;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM storage.buckets WHERE id='uploads' AND public=true) THEN
    RAISE EXCEPTION 'The uploads bucket must be private before using this recipe';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='uploads_owner_read') THEN
    CREATE POLICY uploads_owner_read ON storage.objects FOR SELECT TO authenticated
      USING (bucket_id='uploads' AND (storage.foldername(name))[1]=(SELECT auth.uid()::text));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='uploads_owner_insert') THEN
    CREATE POLICY uploads_owner_insert ON storage.objects FOR INSERT TO authenticated
      WITH CHECK (bucket_id='uploads' AND (storage.foldername(name))[1]=(SELECT auth.uid()::text));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='uploads_owner_delete') THEN
    CREATE POLICY uploads_owner_delete ON storage.objects FOR DELETE TO authenticated
      USING (bucket_id='uploads' AND (storage.foldername(name))[1]=(SELECT auth.uid()::text));
  END IF;
END $$;
