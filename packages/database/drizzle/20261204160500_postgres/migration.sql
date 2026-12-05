CREATE TABLE "account" (
	"id" varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp(3) with time zone,
	"refresh_token_expires_at" timestamp(3) with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analysis_job" (
	"run_id" varchar(36) PRIMARY KEY,
	"owner_id" varchar(36) NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"leased_until" timestamp(3) with time zone,
	"llm_model" varchar(128),
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analysis_job_status_check" CHECK ("status" in ('queued', 'running', 'succeeded', 'failed')),
	CONSTRAINT "analysis_job_attempt_count_check" CHECK ("attempt_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "catalog_alias" (
	"id" varchar(36) PRIMARY KEY,
	"catalog_kind" text NOT NULL,
	"upgrade_catalog_id" varchar(36),
	"reward_catalog_id" varchar(36),
	"alias_key" varchar(191) NOT NULL,
	CONSTRAINT "catalog_alias_kind_target_chk" CHECK (("catalog_kind" = 'upgrade' and "upgrade_catalog_id" is not null and "reward_catalog_id" is null)
        or ("catalog_kind" = 'reward' and "reward_catalog_id" is not null and "upgrade_catalog_id" is null)),
	CONSTRAINT "catalog_alias_catalog_kind_check" CHECK ("catalog_kind" in ('upgrade', 'reward')),
	CONSTRAINT "catalog_alias_alias_key_not_empty" CHECK ("alias_key" <> '')
);
--> statement-breakpoint
CREATE TABLE "reward_catalog" (
	"id" varchar(36) PRIMARY KEY,
	"canonical_key" varchar(191) NOT NULL,
	"display_name" varchar(191) NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"first_seen_run_id" varchar(36),
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reward_catalog_names_not_empty" CHECK ("canonical_key" <> '' and "display_name" <> '')
);
--> statement-breakpoint
CREATE TABLE "reward_entry" (
	"id" varchar(36) PRIMARY KEY,
	"owner_id" varchar(36) NOT NULL,
	"run_id" varchar(36) NOT NULL,
	"reward_catalog_id" varchar(36) NOT NULL,
	"count" integer NOT NULL,
	"points" integer NOT NULL,
	CONSTRAINT "reward_entry_nonneg_check" CHECK ("count" >= 0 and "points" >= 0)
);
--> statement-breakpoint
CREATE TABLE "run" (
	"id" varchar(36) PRIMARY KEY,
	"owner_id" varchar(36) NOT NULL,
	"game" varchar(191) DEFAULT 'UTOPIA MUST FALL' NOT NULL,
	"played_at" timestamp(3) with time zone NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"source" text NOT NULL,
	"schema_version" varchar(32) NOT NULL,
	"days_survived" integer,
	"final_score" integer,
	"aliens_defeated" integer,
	"nukes_launched" integer,
	"apocalypse_bonus" integer,
	"reroll_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_status_check" CHECK ("status" in ('draft', 'confirmed')),
	CONSTRAINT "run_source_check" CHECK ("source" in ('file_import', 'paste', 'mcp', 'api', 'screenshot_auto')),
	CONSTRAINT "run_metrics_nonneg_check" CHECK ("days_survived" >= 0 and "final_score" >= 0 and "aliens_defeated" >= 0
        and "nukes_launched" >= 0 and "apocalypse_bonus" >= 0 and "reroll_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "run_image" (
	"id" varchar(36) PRIMARY KEY,
	"owner_id" varchar(36) NOT NULL,
	"run_id" varchar(36) NOT NULL,
	"section" text NOT NULL,
	"storage_key" varchar(255) NOT NULL,
	"content_type" varchar(64) NOT NULL,
	"byte_size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_image_section_check" CHECK ("section" in ('result', 'upgrade_history', 'reward_ledger', 'other')),
	CONSTRAINT "run_image_size_check" CHECK ("byte_size" > 0 and "width" > 0 and "height" > 0)
);
--> statement-breakpoint
CREATE TABLE "run_payload" (
	"run_id" varchar(36) PRIMARY KEY,
	"owner_id" varchar(36) NOT NULL,
	"raw_payload" jsonb NOT NULL,
	"llm_model" varchar(128),
	"source_note" text,
	CONSTRAINT "run_payload_raw_payload_object_check" CHECK (jsonb_typeof("raw_payload") = 'object')
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(),
	"expires_at" timestamp(3) with time zone NOT NULL,
	"token" varchar(255) NOT NULL UNIQUE,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" varchar(36) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upgrade_catalog" (
	"id" varchar(36) PRIMARY KEY,
	"canonical_key" varchar(191) NOT NULL,
	"display_name" varchar(191) NOT NULL,
	"kind" text DEFAULT 'contract' NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"first_seen_run_id" varchar(36),
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "upgrade_catalog_kind_check" CHECK ("kind" in ('contract', 'opportunity_upgrade')),
	CONSTRAINT "upgrade_catalog_names_not_empty" CHECK ("canonical_key" <> '' and "display_name" <> '')
);
--> statement-breakpoint
CREATE TABLE "upgrade_entry" (
	"id" varchar(36) PRIMARY KEY,
	"owner_id" varchar(36) NOT NULL,
	"run_id" varchar(36) NOT NULL,
	"week_index" integer NOT NULL,
	"order_in_week" integer NOT NULL,
	"entry_type" text NOT NULL,
	"upgrade_catalog_id" varchar(36),
	"upgrade_order" integer,
	"flavor_text" text,
	CONSTRAINT "upgrade_entry_type_target_chk" CHECK (("entry_type" = 'upgrade' and "upgrade_catalog_id" is not null and "upgrade_order" is not null)
        or ("entry_type" = 'reroll' and "upgrade_catalog_id" is null and "upgrade_order" is null)),
	CONSTRAINT "upgrade_entry_entry_type_check" CHECK ("entry_type" in ('upgrade', 'reroll')),
	CONSTRAINT "upgrade_entry_positions_check" CHECK ("week_index" >= 1 and "order_in_week" >= 1 and "upgrade_order" >= 1)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" varchar(255) NOT NULL,
	"email" varchar(255) NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"role" text DEFAULT 'user' NOT NULL,
	"image" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_role_check" CHECK ("role" in ('user', 'admin'))
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(),
	"identifier" varchar(255) NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE INDEX "analysis_job_status_created_idx" ON "analysis_job" ("status","created_at");--> statement-breakpoint
CREATE INDEX "analysis_job_owner_status_idx" ON "analysis_job" ("owner_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_alias_kind_key_uidx" ON "catalog_alias" ("catalog_kind","alias_key");--> statement-breakpoint
CREATE INDEX "catalog_alias_upgrade_target_idx" ON "catalog_alias" ("upgrade_catalog_id");--> statement-breakpoint
CREATE INDEX "catalog_alias_reward_target_idx" ON "catalog_alias" ("reward_catalog_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reward_catalog_canonical_key_uidx" ON "reward_catalog" ("canonical_key");--> statement-breakpoint
CREATE INDEX "reward_entry_run_idx" ON "reward_entry" ("run_id");--> statement-breakpoint
CREATE INDEX "reward_entry_owner_catalog_idx" ON "reward_entry" ("owner_id","reward_catalog_id");--> statement-breakpoint
CREATE INDEX "run_owner_played_at_idx" ON "run" ("owner_id","played_at");--> statement-breakpoint
CREATE INDEX "run_owner_final_score_idx" ON "run" ("owner_id","final_score");--> statement-breakpoint
CREATE INDEX "run_owner_status_idx" ON "run" ("owner_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "run_id_owner_uidx" ON "run" ("id","owner_id");--> statement-breakpoint
CREATE INDEX "run_image_run_idx" ON "run_image" ("run_id");--> statement-breakpoint
CREATE INDEX "run_image_owner_run_idx" ON "run_image" ("owner_id","run_id");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "upgrade_catalog_canonical_key_uidx" ON "upgrade_catalog" ("canonical_key");--> statement-breakpoint
CREATE UNIQUE INDEX "upgrade_entry_run_week_order_uidx" ON "upgrade_entry" ("run_id","week_index","order_in_week");--> statement-breakpoint
CREATE UNIQUE INDEX "upgrade_entry_run_upgrade_order_uidx" ON "upgrade_entry" ("run_id","upgrade_order");--> statement-breakpoint
CREATE INDEX "upgrade_entry_catalog_week_idx" ON "upgrade_entry" ("upgrade_catalog_id","week_index");--> statement-breakpoint
CREATE INDEX "upgrade_entry_owner_catalog_idx" ON "upgrade_entry" ("owner_id","upgrade_catalog_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analysis_job" ADD CONSTRAINT "analysis_job_run_owner_fkey" FOREIGN KEY ("run_id","owner_id") REFERENCES "run"("id","owner_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "catalog_alias" ADD CONSTRAINT "catalog_alias_upgrade_catalog_id_upgrade_catalog_id_fkey" FOREIGN KEY ("upgrade_catalog_id") REFERENCES "upgrade_catalog"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "catalog_alias" ADD CONSTRAINT "catalog_alias_reward_catalog_id_reward_catalog_id_fkey" FOREIGN KEY ("reward_catalog_id") REFERENCES "reward_catalog"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "reward_catalog" ADD CONSTRAINT "reward_catalog_first_seen_run_id_run_id_fkey" FOREIGN KEY ("first_seen_run_id") REFERENCES "run"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "reward_entry" ADD CONSTRAINT "reward_entry_reward_catalog_id_reward_catalog_id_fkey" FOREIGN KEY ("reward_catalog_id") REFERENCES "reward_catalog"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "reward_entry" ADD CONSTRAINT "reward_entry_run_owner_fkey" FOREIGN KEY ("run_id","owner_id") REFERENCES "run"("id","owner_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run" ADD CONSTRAINT "run_owner_id_users_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_image" ADD CONSTRAINT "run_image_run_owner_fkey" FOREIGN KEY ("run_id","owner_id") REFERENCES "run"("id","owner_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_payload" ADD CONSTRAINT "run_payload_run_owner_fkey" FOREIGN KEY ("run_id","owner_id") REFERENCES "run"("id","owner_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "upgrade_catalog" ADD CONSTRAINT "upgrade_catalog_first_seen_run_id_run_id_fkey" FOREIGN KEY ("first_seen_run_id") REFERENCES "run"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "upgrade_entry" ADD CONSTRAINT "upgrade_entry_upgrade_catalog_id_upgrade_catalog_id_fkey" FOREIGN KEY ("upgrade_catalog_id") REFERENCES "upgrade_catalog"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "upgrade_entry" ADD CONSTRAINT "upgrade_entry_run_owner_fkey" FOREIGN KEY ("run_id","owner_id") REFERENCES "run"("id","owner_id") ON DELETE CASCADE;--> statement-breakpoint
-- ↓ 手で足したもの（drizzle-kit はトリガーを生成しない。prd/09-postgres.md §3.4）。
-- MySQL の ON UPDATE CURRENT_TIMESTAMP に合わせ、行の値が変わったときだけ updated_at を進める。
-- UPDATE が updated_at を明示的に書いたときはその値を尊重する。
-- 🔴 updated_at を自動で進めたい表を足したら、トリガーもここ（以降のマイグレーション）に足す。
CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW IS DISTINCT FROM OLD AND NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER run_set_updated_at BEFORE UPDATE ON run FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER analysis_job_set_updated_at BEFORE UPDATE ON analysis_job FOR EACH ROW EXECUTE FUNCTION set_updated_at();
