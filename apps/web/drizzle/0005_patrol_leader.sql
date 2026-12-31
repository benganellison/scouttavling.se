ALTER TABLE "member" ADD COLUMN "is_leader" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "patrol" ADD COLUMN "contact_is_leader" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "member_one_leader" ON "member" USING btree ("patrol_id") WHERE "member"."is_leader";--> statement-breakpoint
ALTER TABLE "patrol" ADD CONSTRAINT "patrol_contact_name_once" CHECK (not ("patrol"."contact_is_leader" and "patrol"."contact_name" is not null));