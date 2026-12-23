-- A closure made under a recorded exception may have no delivered warning. Its warned_at stays
-- NULL instead of holding an invented time. Rows written by the previous release always set
-- warned_at, so they satisfy the new check.
ALTER TABLE public.case_auto_dismissals
  ALTER COLUMN warned_at DROP NOT NULL,
  ADD COLUMN warning_exception TEXT,
  ADD CONSTRAINT case_auto_dismissals_warning_or_exception CHECK (
    warned_at IS NOT NULL OR warning_exception IS NOT NULL
  );
