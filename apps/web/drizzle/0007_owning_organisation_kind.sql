ALTER TABLE "competition" ADD COLUMN "owner_group_kind" text;--> statement-breakpoint
ALTER TABLE "series" ADD COLUMN "owner_group_kind" text;--> statement-breakpoint
-- Only kårer could own competitions until now. The previous version writes no kind while this runs: that is read as a kår.
UPDATE "competition" SET "owner_group_kind" = 'kar' WHERE "owner_group_no" IS NOT NULL;--> statement-breakpoint
UPDATE "series" SET "owner_group_kind" = 'kar' WHERE "owner_group_no" IS NOT NULL;
