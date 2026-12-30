ALTER TABLE "conflict" ADD COLUMN "resolved_by_device" uuid;--> statement-breakpoint
ALTER TABLE "device" ADD COLUMN "is_lead" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "invite" ADD COLUMN "lead" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "score" ADD COLUMN "decided_by" text;--> statement-breakpoint
ALTER TABLE "conflict" ADD CONSTRAINT "conflict_resolved_by_device_device_id_fk" FOREIGN KEY ("resolved_by_device") REFERENCES "public"."device"("id") ON DELETE set null ON UPDATE no action;