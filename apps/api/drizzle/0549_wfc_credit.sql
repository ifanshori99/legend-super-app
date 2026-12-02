-- Brief 1270 W11: WFC meal and drink credit ledger and the `wfc_credit` POS
-- tender method. The new table's foreign keys are inline (no validation scan,
-- docs/plan/contracts.md legend-m007); the method CHECK scans the FORCE RLS
-- tenders table, so FORCE is lifted for that statement and restored.
CREATE TABLE "wfc_credit_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"outlet_id" uuid NOT NULL,
	"reservation_id" uuid NOT NULL,
	"customer_profile_id" uuid NOT NULL,
	"type" varchar(10) NOT NULL,
	"amount_idr" bigint NOT NULL,
	"source_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wfc_credit_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
	CONSTRAINT "wfc_credit_entries_outlet_id_outlets_id_fk" FOREIGN KEY ("outlet_id") REFERENCES "public"."outlets"("id"),
	CONSTRAINT "wfc_credit_entries_reservation_fk" FOREIGN KEY ("tenant_id","outlet_id","reservation_id") REFERENCES "public"."wfc_seat_reservations"("tenant_id","outlet_id","id"),
	CONSTRAINT "wfc_credit_entries_type_check" CHECK ("wfc_credit_entries"."type" IN ('grant', 'redeem', 'restore', 'expire')),
	CONSTRAINT "wfc_credit_entries_amount_check" CHECK ("wfc_credit_entries"."amount_idr" > 0),
	CONSTRAINT "wfc_credit_entries_source_check" CHECK (("wfc_credit_entries"."type" IN ('redeem', 'restore')) = ("wfc_credit_entries"."source_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE public.pos_order_tenders NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pos_order_tenders" DROP CONSTRAINT "pos_order_tenders_method_check";--> statement-breakpoint
CREATE UNIQUE INDEX "wfc_credit_entries_once_key" ON "wfc_credit_entries" USING btree ("tenant_id","reservation_id","type") WHERE "wfc_credit_entries"."type" IN ('grant', 'expire');--> statement-breakpoint
CREATE UNIQUE INDEX "wfc_credit_entries_source_key" ON "wfc_credit_entries" USING btree ("tenant_id","type","source_id") WHERE "wfc_credit_entries"."source_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "wfc_credit_entries_reservation_idx" ON "wfc_credit_entries" USING btree ("tenant_id","reservation_id","created_at");--> statement-breakpoint
ALTER TABLE "pos_order_tenders" ADD CONSTRAINT "pos_order_tenders_method_check" CHECK ("pos_order_tenders"."method" IN ('cash', 'qris', 'va', 'ewallet', 'card', 'edc_card', 'edc_qris', 'points', 'wfc_credit'));--> statement-breakpoint
ALTER TABLE public.pos_order_tenders FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Hand SQL of the WFC credit ledger (brief 1270 decision 28 §1, card W11).
SELECT app.enforce_tenant_rls('public.wfc_credit_entries'::regclass);
--> statement-breakpoint
SELECT app.enforce_outlet_rls('public.wfc_credit_entries'::regclass);
--> statement-breakpoint
-- Append-only: an entry is never changed or deleted, by the app or by a trigger
-- bypass; a wrong move is corrected by a later entry.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.wfc_credit_entries FROM legend_app;
--> statement-breakpoint
CREATE FUNCTION app.wfc_credit_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'wfc credit entries are append-only'
    USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER wfc_credit_entries_append_only
  BEFORE UPDATE OR DELETE ON public.wfc_credit_entries
  FOR EACH ROW EXECUTE FUNCTION app.wfc_credit_append_only();
--> statement-breakpoint
-- The balance and the life of the credit of one claim. The row time is the
-- database clock, whatever the caller sent. Moves of one claim queue on an
-- advisory lock, so two cashiers cannot spend the same credit.
--   grant   once (unique index), only while the claim is checked in, exactly
--           the credit the claim was sold with.
--   redeem  only while the claim is checked in and its slot runs, never over
--           the balance.
--   restore only the amount of its own redeem (once per tender: unique index).
--   expire  only from the slot's end, exactly the balance.
-- Credit is never money: there is no entry type that pays out.
CREATE FUNCTION app.wfc_credit_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  claim public.wfc_seat_reservations%ROWTYPE;
  balance bigint;
  redeemed bigint;
BEGIN
  NEW.created_at := clock_timestamp();
  SELECT * INTO claim FROM public.wfc_seat_reservations
    WHERE tenant_id = NEW.tenant_id AND outlet_id = NEW.outlet_id
      AND id = NEW.reservation_id;
  IF NOT FOUND OR claim.customer_profile_id <> NEW.customer_profile_id THEN
    RAISE EXCEPTION 'wfc credit entry does not match its claim'
      USING ERRCODE = '23514';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('wfc_credit:' || NEW.reservation_id::text, 0));
  SELECT coalesce(sum(CASE WHEN type IN ('grant', 'restore')
                           THEN amount_idr ELSE -amount_idr END), 0)
    INTO balance
    FROM public.wfc_credit_entries
    WHERE tenant_id = NEW.tenant_id AND reservation_id = NEW.reservation_id;
  IF NEW.type = 'grant' THEN
    IF claim.status <> 'checked_in' OR NEW.amount_idr <> claim.credit_idr THEN
      RAISE EXCEPTION 'wfc credit is granted once, at check-in, as sold'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.type = 'redeem' THEN
    IF claim.status <> 'checked_in'
       OR NEW.created_at < claim.starts_at
       OR NEW.created_at >= claim.ends_at
       OR NEW.amount_idr > balance THEN
      RAISE EXCEPTION 'wfc credit cannot be spent now or over its balance'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.type = 'restore' THEN
    SELECT amount_idr INTO redeemed FROM public.wfc_credit_entries
      WHERE tenant_id = NEW.tenant_id AND reservation_id = NEW.reservation_id
        AND type = 'redeem' AND source_id = NEW.source_id;
    IF NOT FOUND OR redeemed <> NEW.amount_idr THEN
      RAISE EXCEPTION 'wfc credit restore must match its own redeem'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.created_at < claim.ends_at OR NEW.amount_idr <> balance THEN
      RAISE EXCEPTION 'wfc credit expires from the slot end, all of it'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER wfc_credit_entries_guard
  BEFORE INSERT ON public.wfc_credit_entries
  FOR EACH ROW EXECUTE FUNCTION app.wfc_credit_guard();
