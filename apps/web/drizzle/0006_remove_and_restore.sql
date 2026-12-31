CREATE TABLE "retired_patrol_number" (
	"competition_id" uuid NOT NULL,
	"number" integer NOT NULL,
	CONSTRAINT "retired_patrol_number_competition_id_number_pk" PRIMARY KEY("competition_id","number")
);
--> statement-breakpoint
ALTER TABLE "member" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "member" ADD COLUMN "removed_by" uuid;--> statement-breakpoint
ALTER TABLE "member" ADD COLUMN "removed_via" text;--> statement-breakpoint
ALTER TABLE "patrol" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "patrol" ADD COLUMN "removed_by" uuid;--> statement-breakpoint
ALTER TABLE "patrol" ADD COLUMN "removed_via" text;--> statement-breakpoint
ALTER TABLE "retired_patrol_number" ADD CONSTRAINT "retired_patrol_number_competition_id_competition_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competition"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_removed_by_app_user_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patrol" ADD CONSTRAINT "patrol_removed_by_app_user_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_present_idx" ON "member" USING btree ("patrol_id") WHERE "member"."removed_at" is null;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_removed_how" CHECK ("member"."removed_at" is not null or ("member"."removed_by" is null and "member"."removed_via" is null));--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_leader_present" CHECK (not ("member"."is_leader" and "member"."removed_at" is not null));--> statement-breakpoint
ALTER TABLE "patrol" ADD CONSTRAINT "patrol_removed_how" CHECK ("patrol"."removed_at" is not null or ("patrol"."removed_by" is null and "patrol"."removed_via" is null));--> statement-breakpoint
CREATE VIEW "public"."member_present" AS (select "member"."id", "member"."patrol_id", "member"."first_name", "member"."last_name", "member"."troop_text", "member"."is_leader", "member"."removed_at", "member"."removed_by", "member"."removed_via" from "member" inner join "patrol" on "patrol"."id" = "member"."patrol_id" where ("member"."removed_at" is null and "patrol"."removed_at" is null));--> statement-breakpoint
CREATE VIEW "public"."patrol_present" AS (select "id", "competition_id", "number", "name", "track_id", "troop", "status", "start_station_id", "start_locked", "paid", "paid_at", "contact_name", "contact_is_leader", "contact_phone", "contact_email", "contact_member_no", "follow_token_hash", "follow_token_enc", "manage_token_hash", "created_at", "removed_at", "removed_by", "removed_via" from "patrol" where "patrol"."removed_at" is null);