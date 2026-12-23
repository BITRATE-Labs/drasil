CREATE TYPE public.case_auto_dismissal_status AS ENUM ('started', 'completed');
CREATE TYPE public.case_auto_dismissal_outcome AS ENUM (
  'access_restored',
  'already_unrestricted',
  'departed',
  'partial',
  'failed',
  'unknown'
);

CREATE TABLE public.case_auto_dismissals (
  id UUID NOT NULL DEFAULT extensions.uuid_generate_v4(),
  server_id TEXT NOT NULL REFERENCES public.servers(guild_id) ON DELETE CASCADE ON UPDATE NO ACTION,
  user_id TEXT NOT NULL,
  verification_event_id UUID NOT NULL
    REFERENCES public.verification_events(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  case_revision INTEGER NOT NULL,
  last_activity_at TIMESTAMPTZ(6) NOT NULL,
  warned_at TIMESTAMPTZ(6) NOT NULL,
  status public.case_auto_dismissal_status NOT NULL DEFAULT 'started',
  outcome public.case_auto_dismissal_outcome,
  detail JSONB NOT NULL DEFAULT '{}',
  started_at TIMESTAMPTZ(6) NOT NULL,
  completed_at TIMESTAMPTZ(6),
  reported_at TIMESTAMPTZ(6),
  report_attempts INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT case_auto_dismissals_pkey PRIMARY KEY (id),
  CONSTRAINT case_auto_dismissals_completed_outcome CHECK (
    (status = 'started' AND outcome IS NULL AND completed_at IS NULL)
    OR (status = 'completed' AND outcome IS NOT NULL AND completed_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX case_auto_dismissals_case_epoch_key
  ON public.case_auto_dismissals(verification_event_id, case_revision, last_activity_at);
CREATE INDEX idx_case_auto_dismissals_report
  ON public.case_auto_dismissals(server_id, reported_at);

ALTER TABLE public.case_auto_dismissals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.case_auto_dismissals FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.case_auto_dismissals FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.case_auto_dismissals FROM authenticated;
  END IF;
END $$;
