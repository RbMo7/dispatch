CREATE TABLE "purchases" (
	"id" text PRIMARY KEY NOT NULL,
	"chain" text NOT NULL,
	"sender_address" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"network" text NOT NULL,
	"asset" text NOT NULL,
	"pay_to" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"max_timeout_seconds" integer NOT NULL,
	"seller_list" text NOT NULL,
	"resource" text,
	"valid_before" timestamp with time zone,
	"signature" text,
	"asked_at_block" numeric(78, 0),
	"transaction_hash" text,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"signed_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "purchases_signature_while_signed" CHECK (("purchases"."status" = 'signed') = ("purchases"."signature" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "purchases_created_at_id_idx" ON "purchases" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "purchases_open_idx" ON "purchases" USING btree ("chain","sender_address") WHERE "purchases"."status" IN ('queued', 'signed');--> statement-breakpoint
CREATE FUNCTION "purchases_notify"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM pg_notify('purchases', '');
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "purchases_added" AFTER INSERT ON "purchases" FOR EACH STATEMENT EXECUTE FUNCTION "purchases_notify"();
