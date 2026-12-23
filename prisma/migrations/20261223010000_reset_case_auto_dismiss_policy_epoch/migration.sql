-- Every settings writer (bot, web, MCP) changes this row, so the policy epoch resets here.
-- Clearing the observed stamp makes the next inactivity sweep start a new epoch, which
-- requires a fresh seven-day warning before any case can close.
CREATE FUNCTION public.reset_case_auto_dismiss_policy_epoch() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF (coalesce(OLD.settings, '{}'::jsonb)->'case_auto_dismiss_enabled' IS DISTINCT FROM 'false'::jsonb)
      <> (coalesce(NEW.settings, '{}'::jsonb)->'case_auto_dismiss_enabled' IS DISTINCT FROM 'false'::jsonb)
    OR coalesce(OLD.settings, '{}'::jsonb)->'case_auto_dismiss_inactivity_days'
      IS DISTINCT FROM coalesce(NEW.settings, '{}'::jsonb)->'case_auto_dismiss_inactivity_days'
  THEN
    NEW.settings := coalesce(NEW.settings, '{}'::jsonb) - 'case_auto_dismiss_policy_seen';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER servers_reset_case_auto_dismiss_policy_epoch
BEFORE UPDATE OF settings ON public.servers
FOR EACH ROW EXECUTE FUNCTION public.reset_case_auto_dismiss_policy_epoch();

REVOKE ALL ON FUNCTION public.reset_case_auto_dismiss_policy_epoch() FROM PUBLIC;
