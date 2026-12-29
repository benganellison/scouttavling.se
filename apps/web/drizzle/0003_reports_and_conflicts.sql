CREATE TABLE "conflict" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"competition_id" uuid NOT NULL,
	"patrol_id" uuid NOT NULL,
	"station_id" uuid NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid
);
--> statement-breakpoint
CREATE TABLE "report" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"competition_id" uuid NOT NULL,
	"patrol_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"points" integer NOT NULL,
	"style_points" integer DEFAULT 0 NOT NULL,
	"raw" jsonb NOT NULL,
	"note" text,
	"state" text DEFAULT 'active' NOT NULL,
	"settled" boolean DEFAULT false NOT NULL,
	"rev" integer DEFAULT 1 NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"score_kept" boolean DEFAULT false NOT NULL,
	CONSTRAINT "report_patrol_item_device" UNIQUE("patrol_id","item_id","device_id")
);
--> statement-breakpoint
ALTER TABLE "score" ADD COLUMN "decision" text;--> statement-breakpoint
ALTER TABLE "conflict" ADD CONSTRAINT "conflict_competition_id_competition_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competition"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict" ADD CONSTRAINT "conflict_patrol_id_patrol_id_fk" FOREIGN KEY ("patrol_id") REFERENCES "public"."patrol"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict" ADD CONSTRAINT "conflict_station_id_station_id_fk" FOREIGN KEY ("station_id") REFERENCES "public"."station"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict" ADD CONSTRAINT "conflict_resolved_by_app_user_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report" ADD CONSTRAINT "report_competition_id_competition_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competition"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report" ADD CONSTRAINT "report_patrol_id_patrol_id_fk" FOREIGN KEY ("patrol_id") REFERENCES "public"."patrol"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report" ADD CONSTRAINT "report_item_id_score_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."score_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report" ADD CONSTRAINT "report_device_id_device_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."device"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conflict_open_unique" ON "conflict" USING btree ("patrol_id","station_id") WHERE "conflict"."status" = 'open';--> statement-breakpoint
CREATE INDEX "conflict_comp_idx" ON "conflict" USING btree ("competition_id","status","created_at");--> statement-breakpoint
CREATE INDEX "report_item_idx" ON "report" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "report_device_idx" ON "report" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "report_comp_idx" ON "report" USING btree ("competition_id");--> statement-breakpoint
-- Every phone score that counts today becomes that phone's report. Conflicts that are open now stay in
-- score_conflict, where HQ can still decide them.
INSERT INTO "report" ("competition_id", "patrol_id", "item_id", "device_id", "points", "style_points", "raw", "note", "reported_at", "received_at")
SELECT "competition_id", "patrol_id", "item_id", "device_id", "points", "style_points", "raw", "note", coalesce("scored_at", "updated_at"), "updated_at"
FROM "score" WHERE "origin" = 'device' AND "state" = 'active' AND "device_id" IS NOT NULL;--> statement-breakpoint
-- What HQ or paper entry has written is HQ's word: only HQ changes it.
UPDATE "score" SET "decision" = 'hand' WHERE "origin" <> 'device' AND "state" = 'active';
