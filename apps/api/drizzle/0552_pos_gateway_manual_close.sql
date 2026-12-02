-- legend-e20gv: finance marks the gateway part of a POS refund as paid back by
-- hand (transfer). Foreign keys sit inside CREATE TABLE.
CREATE TABLE "pos_gateway_manual_closes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"outlet_id" uuid NOT NULL,
	"pos_refund_id" uuid NOT NULL,
	"payment_intent_id" uuid,
	"source" varchar(20) NOT NULL,
	"amount_idr" bigint NOT NULL,
	"method" varchar(10) NOT NULL,
	"note" varchar(500) NOT NULL,
	"reference" varchar(100),
	"finance_confirmed" boolean DEFAULT false NOT NULL,
	"status" varchar(10) DEFAULT 'proposed' NOT NULL,
	"proposed_by" text NOT NULL,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"reject_reason" varchar(500),
	"debit_account" varchar(20),
	CONSTRAINT "pos_gateway_manual_closes_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "pos_gateway_manual_closes_amount_check" CHECK ("pos_gateway_manual_closes"."amount_idr" > 0),
	CONSTRAINT "pos_gateway_manual_closes_method_check" CHECK ("pos_gateway_manual_closes"."method" = 'transfer'),
	CONSTRAINT "pos_gateway_manual_closes_source_check" CHECK ("pos_gateway_manual_closes"."source" IN ('cap_shortfall', 'no_intent', 'request_failed') AND ("pos_gateway_manual_closes"."source" = 'no_intent') = ("pos_gateway_manual_closes"."payment_intent_id" IS NULL)),
	CONSTRAINT "pos_gateway_manual_closes_confirmed_check" CHECK ("pos_gateway_manual_closes"."source" <> 'cap_shortfall' OR "pos_gateway_manual_closes"."finance_confirmed"),
	CONSTRAINT "pos_gateway_manual_closes_status_check" CHECK ("pos_gateway_manual_closes"."status" IN ('proposed', 'approved', 'rejected')),
	CONSTRAINT "pos_gateway_manual_closes_decided_check" CHECK (("pos_gateway_manual_closes"."status" = 'proposed' AND "pos_gateway_manual_closes"."decided_by" IS NULL AND "pos_gateway_manual_closes"."decided_at" IS NULL) OR ("pos_gateway_manual_closes"."status" IN ('approved', 'rejected') AND "pos_gateway_manual_closes"."decided_by" IS NOT NULL AND "pos_gateway_manual_closes"."decided_at" IS NOT NULL)),
	CONSTRAINT "pos_gateway_manual_closes_four_eyes_check" CHECK ("pos_gateway_manual_closes"."status" <> 'approved' OR "pos_gateway_manual_closes"."decided_by" <> "pos_gateway_manual_closes"."proposed_by"),
	CONSTRAINT "pos_gateway_manual_closes_reject_check" CHECK (("pos_gateway_manual_closes"."status" = 'rejected') = ("pos_gateway_manual_closes"."reject_reason" IS NOT NULL)),
	CONSTRAINT "pos_gateway_manual_closes_debit_check" CHECK (("pos_gateway_manual_closes"."status" = 'approved') = ("pos_gateway_manual_closes"."debit_account" IS NOT NULL) AND ("pos_gateway_manual_closes"."debit_account" IS NULL OR "pos_gateway_manual_closes"."debit_account" IN ('customer_deposit', 'gateway_clearing'))),
	CONSTRAINT "pos_gateway_manual_closes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
	CONSTRAINT "pos_gateway_manual_closes_outlet_id_outlets_id_fk" FOREIGN KEY ("outlet_id") REFERENCES "public"."outlets"("id"),
	CONSTRAINT "pos_gateway_manual_closes_proposed_by_user_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."user"("id"),
	CONSTRAINT "pos_gateway_manual_closes_decided_by_user_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."user"("id"),
	CONSTRAINT "pos_gateway_manual_closes_refund_fk" FOREIGN KEY ("tenant_id","pos_refund_id") REFERENCES "public"."pos_order_refunds"("tenant_id","id"),
	CONSTRAINT "pos_gateway_manual_closes_intent_fk" FOREIGN KEY ("tenant_id","payment_intent_id") REFERENCES "public"."payment_intents"("tenant_id","id"),
	CONSTRAINT "pos_gateway_manual_closes_outlet_fk" FOREIGN KEY ("tenant_id","outlet_id") REFERENCES "public"."outlets"("tenant_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "pos_gateway_manual_closes_open_intent_idx" ON "pos_gateway_manual_closes" USING btree ("tenant_id","pos_refund_id","payment_intent_id") WHERE "pos_gateway_manual_closes"."status" = 'proposed' AND "pos_gateway_manual_closes"."payment_intent_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "pos_gateway_manual_closes_open_no_intent_idx" ON "pos_gateway_manual_closes" USING btree ("tenant_id","pos_refund_id") WHERE "pos_gateway_manual_closes"."status" = 'proposed' AND "pos_gateway_manual_closes"."payment_intent_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "pos_gateway_manual_closes_refund_idx" ON "pos_gateway_manual_closes" USING btree ("tenant_id","pos_refund_id","status");
--> statement-breakpoint
CREATE INDEX "pos_gateway_manual_closes_intent_idx" ON "pos_gateway_manual_closes" USING btree ("tenant_id","payment_intent_id") WHERE "pos_gateway_manual_closes"."status" = 'approved';
--> statement-breakpoint
CREATE INDEX "pos_gateway_manual_closes_list_idx" ON "pos_gateway_manual_closes" USING btree ("tenant_id","status","proposed_at","id");
--> statement-breakpoint
-- legend-e20gv: pos_gateway_manual_closes, tenant + outlet RLS. Append AFTER its
-- generated CREATE TABLE. Rows are updated (decided); never deleted.
SELECT app.enforce_tenant_rls('public.pos_gateway_manual_closes'::regclass);
--> statement-breakpoint
SELECT app.enforce_outlet_rls('public.pos_gateway_manual_closes'::regclass);
