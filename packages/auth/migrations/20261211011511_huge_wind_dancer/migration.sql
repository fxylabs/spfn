ALTER TABLE "spfn_auth"."users" ADD COLUMN IF NOT EXISTS "email_lookup_digest" bytea;--> statement-breakpoint
ALTER TABLE "spfn_auth"."users" ADD COLUMN IF NOT EXISTS "email_subject_id" text;--> statement-breakpoint
ALTER TABLE "spfn_auth"."verification_codes" ADD COLUMN IF NOT EXISTS "target_lookup_digest" bytea;--> statement-breakpoint
ALTER TABLE "spfn_auth"."verification_codes" ADD COLUMN IF NOT EXISTS "target_subject_id" text;--> statement-breakpoint
ALTER TABLE "spfn_auth"."signup_link_tokens" ADD COLUMN IF NOT EXISTS "email_lookup_digest" bytea;--> statement-breakpoint
ALTER TABLE "spfn_auth"."signup_link_tokens" ADD COLUMN IF NOT EXISTS "email_subject_id" text;--> statement-breakpoint
ALTER TABLE "spfn_auth"."user_invitations" ADD COLUMN IF NOT EXISTS "email_lookup_digest" bytea;--> statement-breakpoint
ALTER TABLE "spfn_auth"."user_invitations" ADD COLUMN IF NOT EXISTS "email_subject_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "users_email_lookup_digest_unique" ON "spfn_auth"."users" ("email_lookup_digest");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "verification_codes_target_digest_purpose_idx" ON "spfn_auth"."verification_codes" ("target_lookup_digest","purpose","expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "signup_link_email_digest_idx" ON "spfn_auth"."signup_link_tokens" ("email_lookup_digest","expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invitations_email_digest_idx" ON "spfn_auth"."user_invitations" ("email_lookup_digest");