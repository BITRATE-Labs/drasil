-- Only the published row is used during moderation. Setup saves never write either table.
CREATE TABLE public.moderation_protocols (
  server_id TEXT PRIMARY KEY REFERENCES public.servers(guild_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  state JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.moderation_protocol_proposals (
  id UUID PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  server_id TEXT NOT NULL REFERENCES public.servers(guild_id) ON DELETE CASCADE,
  case_id UUID REFERENCES public.verification_events(id) ON DELETE CASCADE,
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
  reviewer_id TEXT NOT NULL,
  as_admin BOOLEAN NOT NULL,
  draft JSONB NOT NULL,
  review_digest TEXT NOT NULL,
  rehearsal JSONB,
  rehearsal_id UUID UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((rehearsal IS NULL) = (rehearsal_id IS NULL))
);
CREATE INDEX moderation_protocol_proposals_pending_idx
  ON public.moderation_protocol_proposals(server_id, expected_revision, created_at);
CREATE INDEX moderation_protocol_proposals_case_idx
  ON public.moderation_protocol_proposals(case_id);

ALTER TABLE public.moderation_protocols ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moderation_protocol_proposals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.moderation_protocols, public.moderation_protocol_proposals FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.moderation_protocols, public.moderation_protocol_proposals FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.moderation_protocols, public.moderation_protocol_proposals FROM authenticated;
  END IF;
END $$;
