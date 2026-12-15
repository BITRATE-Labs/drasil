-- Keep prior generations intact. The binding belongs to the original request, never to a retry.
ALTER TYPE "captcha_challenge_request_source" ADD VALUE 'automatic_trap_role';
ALTER TYPE "captcha_challenge_pass_effect" ADD VALUE 'verify_trap_only';
ALTER TABLE "captcha_challenge_requests" ADD COLUMN "trap_binding" JSONB;
