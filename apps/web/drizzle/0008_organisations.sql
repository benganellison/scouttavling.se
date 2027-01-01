CREATE TABLE "organisation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"org_no" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organisation_org_no_unique" UNIQUE("org_no"),
	CONSTRAINT "organisation_org_no" CHECK ("organisation"."org_no" ~ '^[0-9]{2}[2-9][0-9]{7}$')
);
--> statement-breakpoint
CREATE TABLE "organisation_representative" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"member_no" text NOT NULL,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organisation_representative_once" UNIQUE("organisation_id","member_no"),
	CONSTRAINT "organisation_representative_member_no" CHECK ("organisation_representative"."member_no" ~ '^[0-9]{3,12}$')
);
--> statement-breakpoint
ALTER TABLE "organisation_representative" ADD CONSTRAINT "organisation_representative_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_representative" ADD CONSTRAINT "organisation_representative_added_by_app_user_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organisation_representative_member_idx" ON "organisation_representative" USING btree ("member_no");