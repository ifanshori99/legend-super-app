-- Brief 1270 W4: monthly WFC pass (prepaid period, manual renewal, off-peak
-- visits with a credit per visit as data). The new table's foreign keys are
-- inline (no validation scan, docs/plan/contracts.md legend-m007); the visit
-- foreign key on the FORCE-RLS claims table lifts FORCE for that statement.
CREATE TABLE "wfc_memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"outlet_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"customer_profile_id" uuid NOT NULL,
	"status" varchar(20) NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"visits" integer NOT NULL,
	"visit_minutes" integer NOT NULL,
	"seat_fee_idr" bigint NOT NULL,
	"credit_idr" bigint NOT NULL,
	"price_idr" bigint NOT NULL,
	"settings_version_id" uuid NOT NULL,
	"floor_idr" bigint NOT NULL,
	"paid_idr" bigint DEFAULT 0 NOT NULL,
	"refunded_idr" bigint DEFAULT 0 NOT NULL,
	"payment_link_id" uuid,
	"payment_link_expires_at" timestamp with time zone,
	"payment_link_token_sealed" text,
	"hold_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wfc_memberships_tenant_outlet_id_key" UNIQUE("tenant_id","outlet_id","id"),
	CONSTRAINT "wfc_memberships_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
	CONSTRAINT "wfc_memberships_outlet_id_outlets_id_fk" FOREIGN KEY ("outlet_id") REFERENCES "public"."outlets"("id"),
	CONSTRAINT "wfc_memberships_outlet_fk" FOREIGN KEY ("tenant_id","outlet_id") REFERENCES "public"."outlets"("tenant_id","id"),
	CONSTRAINT "wfc_memberships_product_fk" FOREIGN KEY ("tenant_id","outlet_id","product_id") REFERENCES "public"."facility_products"("tenant_id","outlet_id","id"),
	CONSTRAINT "wfc_memberships_customer_fk" FOREIGN KEY ("tenant_id","customer_profile_id") REFERENCES "public"."customer_profiles"("tenant_id","id"),
	CONSTRAINT "wfc_memberships_settings_fk" FOREIGN KEY ("tenant_id","outlet_id","settings_version_id") REFERENCES "public"."wfc_business_settings"("tenant_id","outlet_id","id"),
	CONSTRAINT "wfc_memberships_link_fk" FOREIGN KEY ("tenant_id","outlet_id","payment_link_id") REFERENCES "public"."payment_links"("tenant_id","outlet_id","id"),
	CONSTRAINT "wfc_memberships_status_check" CHECK ("wfc_memberships"."status" IN ('pending_payment', 'active', 'cancelled')),
	CONSTRAINT "wfc_memberships_period_check" CHECK ("wfc_memberships"."ends_on" = "wfc_memberships"."starts_on" + 29 AND "wfc_memberships"."visits" BETWEEN 1 AND 30 AND "wfc_memberships"."visit_minutes" BETWEEN 1 AND 1440),
	CONSTRAINT "wfc_memberships_amount_check" CHECK ("wfc_memberships"."seat_fee_idr" > 0 AND "wfc_memberships"."credit_idr" > 0 AND "wfc_memberships"."price_idr" = "wfc_memberships"."seat_fee_idr" + "wfc_memberships"."credit_idr" * "wfc_memberships"."visits" AND "wfc_memberships"."floor_idr" > 0 AND "wfc_memberships"."paid_idr" IN (0, "wfc_memberships"."price_idr") AND "wfc_memberships"."refunded_idr" = 0),
	CONSTRAINT "wfc_memberships_link_check" CHECK (("wfc_memberships"."payment_link_id" IS NULL) = ("wfc_memberships"."payment_link_expires_at" IS NULL) AND ("wfc_memberships"."paid_idr" = 0 OR "wfc_memberships"."payment_link_id" IS NOT NULL)),
	CONSTRAINT "wfc_memberships_paid_check" CHECK ("wfc_memberships"."status" <> 'active' OR ("wfc_memberships"."paid_idr" = "wfc_memberships"."price_idr" AND "wfc_memberships"."payment_link_id" IS NOT NULL)),
	CONSTRAINT "wfc_memberships_hold_check" CHECK (("wfc_memberships"."status" = 'pending_payment') = ("wfc_memberships"."hold_expires_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "facility_products" DROP CONSTRAINT "facility_products_wfc_check";--> statement-breakpoint
ALTER TABLE "wfc_seat_reservations" DROP CONSTRAINT "wfc_seat_reservations_kind_check";--> statement-breakpoint
ALTER TABLE "wfc_seat_reservations" DROP CONSTRAINT "wfc_seat_reservations_amount_check";--> statement-breakpoint
ALTER TABLE "wfc_seat_reservations" DROP CONSTRAINT "wfc_seat_reservations_paid_check";--> statement-breakpoint
ALTER TABLE "wfc_seat_reservations" ADD COLUMN "membership_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "wfc_memberships_payment_link_key" ON "wfc_memberships" USING btree ("tenant_id","payment_link_id") WHERE "wfc_memberships"."payment_link_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "wfc_memberships_one_hold_key" ON "wfc_memberships" USING btree ("tenant_id","customer_profile_id") WHERE "wfc_memberships"."status" = 'pending_payment';--> statement-breakpoint
CREATE INDEX "wfc_memberships_customer_idx" ON "wfc_memberships" USING btree ("tenant_id","customer_profile_id","starts_on");--> statement-breakpoint
CREATE INDEX "wfc_memberships_hold_idx" ON "wfc_memberships" USING btree ("tenant_id","hold_expires_at") WHERE "wfc_memberships"."status" = 'pending_payment';--> statement-breakpoint
ALTER TABLE public.wfc_seat_reservations NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "wfc_seat_reservations" ADD CONSTRAINT "wfc_seat_reservations_membership_fk" FOREIGN KEY ("tenant_id","outlet_id","membership_id") REFERENCES "public"."wfc_memberships"("tenant_id","outlet_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE public.wfc_seat_reservations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "wfc_seat_reservations_visit_day_key" ON "wfc_seat_reservations" USING btree ("tenant_id","membership_id","business_date") WHERE "wfc_seat_reservations"."membership_id" IS NOT NULL AND "wfc_seat_reservations"."status" <> 'cancelled';--> statement-breakpoint
ALTER TABLE "facility_products" ADD CONSTRAINT "facility_products_wfc_check" CHECK (("facility_products"."wfc_kind" IS NULL AND "facility_products"."wfc_access" IS NULL AND "facility_products"."seat_fee_idr" IS NULL AND "facility_products"."credit_idr" IS NULL AND "facility_products"."duration_minutes" IS NULL) OR ("facility_products"."wfc_kind" IS NOT NULL AND "facility_products"."wfc_kind" IN ('day_pass', 'seat_reservation', 'monthly') AND "facility_products"."wfc_access" IS NOT NULL AND "facility_products"."wfc_access" IN ('off_peak', 'all_day') AND "facility_products"."type" = 'single' AND "facility_products"."menu_item_id" IS NULL AND "facility_products"."max_per_day" IS NULL AND "facility_products"."seat_fee_idr" IS NOT NULL AND "facility_products"."seat_fee_idr" > 0 AND "facility_products"."credit_idr" IS NOT NULL AND "facility_products"."credit_idr" > 0 AND (("facility_products"."wfc_kind" <> 'monthly' AND "facility_products"."sessions" = 1 AND "facility_products"."price_idr" = "facility_products"."seat_fee_idr" + "facility_products"."credit_idr") OR ("facility_products"."wfc_kind" = 'monthly' AND "facility_products"."wfc_access" = 'off_peak' AND "facility_products"."sessions" BETWEEN 1 AND 30 AND "facility_products"."price_idr" = "facility_products"."seat_fee_idr" + "facility_products"."credit_idr" * "facility_products"."sessions")) AND ("facility_products"."wfc_kind" <> 'day_pass') = ("facility_products"."duration_minutes" IS NOT NULL) AND ("facility_products"."duration_minutes" IS NULL OR "facility_products"."duration_minutes" BETWEEN 1 AND 1440)));--> statement-breakpoint
ALTER TABLE "wfc_seat_reservations" ADD CONSTRAINT "wfc_seat_reservations_kind_check" CHECK ("wfc_seat_reservations"."kind" IN ('day_pass', 'seat_reservation', 'monthly') AND "wfc_seat_reservations"."access" IN ('off_peak', 'all_day') AND ("wfc_seat_reservations"."kind" <> 'monthly' OR "wfc_seat_reservations"."access" = 'off_peak') AND ("wfc_seat_reservations"."kind" = 'monthly') = ("wfc_seat_reservations"."membership_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "wfc_seat_reservations" ADD CONSTRAINT "wfc_seat_reservations_amount_check" CHECK (("wfc_seat_reservations"."kind" <> 'monthly' AND "wfc_seat_reservations"."seat_fee_idr" > 0 AND "wfc_seat_reservations"."credit_idr" > 0 AND "wfc_seat_reservations"."price_idr" = "wfc_seat_reservations"."seat_fee_idr" + "wfc_seat_reservations"."credit_idr" AND "wfc_seat_reservations"."floor_per_hour_idr" > 0 AND "wfc_seat_reservations"."paid_idr" IN (0, "wfc_seat_reservations"."price_idr") AND "wfc_seat_reservations"."refunded_idr" >= 0 AND "wfc_seat_reservations"."refunded_idr" <= "wfc_seat_reservations"."paid_idr") OR ("wfc_seat_reservations"."kind" = 'monthly' AND "wfc_seat_reservations"."seat_fee_idr" = 0 AND "wfc_seat_reservations"."credit_idr" > 0 AND "wfc_seat_reservations"."price_idr" = 0 AND "wfc_seat_reservations"."floor_per_hour_idr" > 0 AND "wfc_seat_reservations"."paid_idr" = 0 AND "wfc_seat_reservations"."refunded_idr" = 0));--> statement-breakpoint
ALTER TABLE "wfc_seat_reservations" ADD CONSTRAINT "wfc_seat_reservations_paid_check" CHECK (("wfc_seat_reservations"."kind" = 'monthly' AND "wfc_seat_reservations"."status" NOT IN ('pending_payment', 'refunded') AND "wfc_seat_reservations"."payment_link_id" IS NULL) OR ("wfc_seat_reservations"."kind" <> 'monthly' AND ("wfc_seat_reservations"."status" NOT IN ('confirmed', 'checked_in', 'completed', 'no_show', 'refunded') OR ("wfc_seat_reservations"."paid_idr" = "wfc_seat_reservations"."price_idr" AND "wfc_seat_reservations"."payment_link_id" IS NOT NULL))));--> statement-breakpoint
-- Hand SQL of the monthly WFC pass (brief 1270 W4, decision 28 §3). btree_gist
-- comes from 0044.
--
-- Two live periods (pending or active) of one member at one outlet never share
-- a business date: two renewals at once cannot both win. The list is
-- WFC_LIVE_MEMBERSHIP_STATUSES of @starter/shared/wfc.
ALTER TABLE "wfc_memberships"
  ADD CONSTRAINT "wfc_memberships_no_overlap"
  EXCLUDE USING gist (
    "tenant_id" WITH =,
    "outlet_id" WITH =,
    "customer_profile_id" WITH =,
    daterange("starts_on", "ends_on", '[]') WITH &&
  ) WHERE (status IN ('pending_payment','active'));
--> statement-breakpoint
SELECT app.enforce_tenant_rls('public.wfc_memberships'::regclass);
--> statement-breakpoint
SELECT app.enforce_outlet_rls('public.wfc_memberships'::regclass);
--> statement-breakpoint
-- A pass is never deleted (its visits and money point at it).
REVOKE DELETE, TRUNCATE ON TABLE public.wfc_memberships FROM legend_app;
--> statement-breakpoint
-- The life of a monthly pass, as the seat claim's (wfc_claim_guard): born
-- pending, unpaid and without a link as a copy of its live monthly product;
-- the sale values never change; money never goes back; paid straight to the
-- price; pending -> active or cancelled only. Paid and active are proven by
-- the pass's own link at the full price, paid in full, never cancelled (a
-- cancel moves `expires_at`). Refunds are card W3 (refunded stays 0 by CHECK).
-- Lock order: payment link first, then pass; the link is taken NOWAIT.
CREATE FUNCTION app.wfc_membership_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  product public.facility_products%ROWTYPE;
  link public.payment_links%ROWTYPE;
  attached boolean;
  paying boolean;
  activating boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending_payment' OR NEW.paid_idr <> 0
       OR NEW.refunded_idr <> 0 OR NEW.payment_link_id IS NOT NULL THEN
      RAISE EXCEPTION 'wfc pass % must start pending, unpaid and without a link', NEW.id
        USING ERRCODE = '23514';
    END IF;
    SELECT * INTO product FROM public.facility_products
      WHERE tenant_id = NEW.tenant_id AND outlet_id = NEW.outlet_id
        AND id = NEW.product_id
      FOR SHARE;
    IF NOT FOUND
       OR NOT product.is_active
       OR product.wfc_kind IS DISTINCT FROM 'monthly'
       OR product.wfc_access IS DISTINCT FROM 'off_peak'
       OR product.seat_fee_idr IS DISTINCT FROM NEW.seat_fee_idr
       OR product.credit_idr IS DISTINCT FROM NEW.credit_idr
       OR product.price_idr IS DISTINCT FROM NEW.price_idr
       OR product.sessions IS DISTINCT FROM NEW.visits
       OR product.duration_minutes IS DISTINCT FROM NEW.visit_minutes THEN
      RAISE EXCEPTION 'wfc pass % does not match its product', NEW.id
        USING ERRCODE = '23514';
    END IF;
    NEW.payment_link_expires_at := NULL;
    attached := false;
    paying := false;
    activating := false;
  ELSE
    IF (NEW.id, NEW.tenant_id, NEW.outlet_id, NEW.product_id,
        NEW.customer_profile_id, NEW.starts_on, NEW.ends_on, NEW.visits,
        NEW.visit_minutes, NEW.seat_fee_idr, NEW.credit_idr, NEW.price_idr,
        NEW.settings_version_id, NEW.floor_idr, NEW.created_at)
       IS DISTINCT FROM
       (OLD.id, OLD.tenant_id, OLD.outlet_id, OLD.product_id,
        OLD.customer_profile_id, OLD.starts_on, OLD.ends_on, OLD.visits,
        OLD.visit_minutes, OLD.seat_fee_idr, OLD.credit_idr, OLD.price_idr,
        OLD.settings_version_id, OLD.floor_idr, OLD.created_at)
       OR (OLD.payment_link_id IS NOT NULL
           AND NEW.payment_link_id IS DISTINCT FROM OLD.payment_link_id) THEN
      RAISE EXCEPTION 'wfc pass % is a frozen snapshot', OLD.id
        USING ERRCODE = '23514';
    END IF;
    IF NEW.paid_idr < OLD.paid_idr OR NEW.refunded_idr < OLD.refunded_idr THEN
      RAISE EXCEPTION 'wfc pass % money never goes back', OLD.id
        USING ERRCODE = '23514';
    END IF;
    IF NEW.paid_idr <> OLD.paid_idr AND NEW.paid_idr <> NEW.price_idr THEN
      RAISE EXCEPTION 'wfc pass % is paid straight to its price', OLD.id
        USING ERRCODE = '23514';
    END IF;
    IF NEW.status <> OLD.status
       AND NOT (OLD.status = 'pending_payment' AND NEW.status IN ('active', 'cancelled')) THEN
      RAISE EXCEPTION 'wfc pass % cannot go from % to %', OLD.id, OLD.status, NEW.status
        USING ERRCODE = '23514';
    END IF;
    attached := OLD.payment_link_id IS NULL AND NEW.payment_link_id IS NOT NULL;
    paying := NEW.paid_idr > OLD.paid_idr;
    activating := NEW.status = 'active' AND OLD.status <> 'active';
    IF attached AND NEW.status <> 'pending_payment' THEN
      RAISE EXCEPTION 'wfc pass % takes a link only while pending', OLD.id
        USING ERRCODE = '23514';
    END IF;
    NEW.payment_link_expires_at := OLD.payment_link_expires_at;
  END IF;

  IF attached OR paying OR activating THEN
    SELECT * INTO link FROM public.payment_links
      WHERE tenant_id = NEW.tenant_id AND outlet_id = NEW.outlet_id
        AND id = NEW.payment_link_id
      FOR UPDATE NOWAIT;
    IF NOT FOUND
       OR link.discount_idr <> 0
       OR link.subtotal_idr <> NEW.price_idr
       OR link.total_idr <= 0 THEN
      RAISE EXCEPTION 'wfc pass % needs its own link at the full price', NEW.id
        USING ERRCODE = '23514';
    END IF;
    IF attached THEN
      IF link.expires_at IS NULL OR link.expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'wfc pass % needs an open link', NEW.id
          USING ERRCODE = '23514';
      END IF;
      NEW.payment_link_expires_at := link.expires_at;
    END IF;
    IF (paying OR activating) AND link.paid_idr <> link.total_idr THEN
      RAISE EXCEPTION 'wfc pass % is not paid in full', NEW.id
        USING ERRCODE = '23514';
    END IF;
    IF activating
       AND link.expires_at IS DISTINCT FROM NEW.payment_link_expires_at THEN
      RAISE EXCEPTION 'wfc pass % link was cancelled', NEW.id
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "wfc_memberships_guard_trg"
  BEFORE INSERT OR UPDATE ON "wfc_memberships"
  FOR EACH ROW EXECUTE FUNCTION app.wfc_membership_guard();
--> statement-breakpoint
-- The seat claim guard of wfc-seat.custom.sql (0527) with the monthly visit
-- (kind `monthly`, W4): checked against its pass instead of the live product,
-- and `membership_id` frozen with the rest of the snapshot.
CREATE OR REPLACE FUNCTION app.wfc_claim_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  product public.facility_products%ROWTYPE;
  pass public.wfc_memberships%ROWTYPE;
  link public.payment_links%ROWTYPE;
  attached boolean;
  paying boolean;
  confirming boolean;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.kind = 'monthly' THEN
    -- A visit of a monthly pass (W4): born confirmed without money or link,
    -- on the pass's own terms (not the live product's), inside its period,
    -- while it has a visit left. The pass row is locked, so two visits of one
    -- pass are counted one after the other.
    IF NEW.status <> 'confirmed' OR NEW.paid_idr <> 0 OR NEW.refunded_idr <> 0
       OR NEW.payment_link_id IS NOT NULL OR NEW.hold_expires_at IS NOT NULL THEN
      RAISE EXCEPTION 'wfc visit % must start confirmed without money', NEW.id
        USING ERRCODE = '23514';
    END IF;
    SELECT * INTO pass FROM public.wfc_memberships
      WHERE tenant_id = NEW.tenant_id AND outlet_id = NEW.outlet_id
        AND id = NEW.membership_id
      FOR UPDATE;
    IF NOT FOUND
       OR pass.status <> 'active'
       OR pass.paid_idr <> pass.price_idr
       OR pass.customer_profile_id <> NEW.customer_profile_id
       OR pass.product_id <> NEW.product_id
       OR pass.settings_version_id <> NEW.settings_version_id
       OR pass.credit_idr <> NEW.credit_idr
       OR NEW.access <> 'off_peak'
       OR NEW.business_date < pass.starts_on
       OR NEW.business_date > pass.ends_on
       OR extract(epoch FROM upper(NEW.slot) - lower(NEW.slot))
            IS DISTINCT FROM (pass.visit_minutes * 60)::numeric THEN
      RAISE EXCEPTION 'wfc visit % does not match an active pass', NEW.id
        USING ERRCODE = '23514';
    END IF;
    -- W4 review P2: money that left the pass's link (a refund of ours that
    -- did not fail, not of a parked fund, or any refund the provider made on
    -- its own) ends its visits; the pass stays as it is for Finance.
    IF EXISTS (
         SELECT 1 FROM public.payment_intents i
          WHERE i.tenant_id = pass.tenant_id
            AND i.payment_link_id = pass.payment_link_id
            AND (EXISTS (SELECT 1 FROM public.payment_refunds r
                          WHERE r.tenant_id = i.tenant_id
                            AND r.payment_intent_id = i.id
                            AND r.status <> 'failed'
                            AND r.unallocated_fund_id IS NULL)
                 OR EXISTS (SELECT 1 FROM public.payment_provider_refunds p
                             WHERE p.tenant_id = i.tenant_id
                               AND p.payment_intent_id = i.id))) THEN
      RAISE EXCEPTION 'wfc pass % was refunded', pass.id
        USING ERRCODE = '23514';
    END IF;
    IF (SELECT count(*) FROM public.wfc_seat_reservations
          WHERE tenant_id = NEW.tenant_id AND membership_id = NEW.membership_id
            AND status <> 'cancelled') >= pass.visits THEN
      RAISE EXCEPTION 'wfc pass % has no visit left', pass.id
        USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind <> 'monthly' AND (NEW.status <> 'pending_payment' OR NEW.paid_idr <> 0 OR NEW.refunded_idr <> 0) THEN
      RAISE EXCEPTION 'wfc claim % must start pending and unpaid', NEW.id
        USING ERRCODE = '23514';
    END IF;
    SELECT * INTO product FROM public.facility_products
      WHERE tenant_id = NEW.tenant_id AND outlet_id = NEW.outlet_id
        AND id = NEW.product_id
      FOR SHARE;
    IF NEW.kind <> 'monthly' AND (NOT FOUND
       OR NOT product.is_active
       OR product.wfc_kind IS DISTINCT FROM NEW.kind
       OR product.wfc_access IS DISTINCT FROM NEW.access
       OR product.seat_fee_idr IS DISTINCT FROM NEW.seat_fee_idr
       OR product.credit_idr IS DISTINCT FROM NEW.credit_idr
       OR product.price_idr IS DISTINCT FROM NEW.price_idr
       OR (product.duration_minutes IS NOT NULL
           AND extract(epoch FROM upper(NEW.slot) - lower(NEW.slot))
             IS DISTINCT FROM (product.duration_minutes * 60)::numeric)) THEN
      RAISE EXCEPTION 'wfc claim % does not match its product', NEW.id
        USING ERRCODE = '23514';
    END IF;
    PERFORM 1 FROM public.wfc_seats
      WHERE tenant_id = NEW.tenant_id AND outlet_id = NEW.outlet_id
        AND id = NEW.seat_id AND status = 'active'
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'wfc claim % needs an active seat', NEW.id
        USING ERRCODE = '23514';
    END IF;
    PERFORM 1 FROM public.floor_zones z
      JOIN public.wfc_seats s
        ON s.tenant_id = z.tenant_id AND s.outlet_id = z.outlet_id
        AND s.zone_id = z.id
      WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.seat_id
        AND z.is_wfc AND z.status = 'active'
      FOR SHARE OF z;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'wfc claim % needs an open WFC zone', NEW.id
        USING ERRCODE = '23514';
    END IF;
    NEW.payment_link_expires_at := NULL;
    attached := NEW.payment_link_id IS NOT NULL;
    paying := false;
    confirming := false;
  ELSE
    IF (NEW.id, NEW.tenant_id, NEW.outlet_id, NEW.seat_id, NEW.product_id,
        NEW.customer_profile_id, NEW.kind, NEW.access, NEW.business_date,
        NEW.slot, NEW.seat_fee_idr, NEW.credit_idr, NEW.price_idr,
        NEW.settings_version_id, NEW.floor_per_hour_idr, NEW.membership_id,
        NEW.created_at)
       IS DISTINCT FROM
       (OLD.id, OLD.tenant_id, OLD.outlet_id, OLD.seat_id, OLD.product_id,
        OLD.customer_profile_id, OLD.kind, OLD.access, OLD.business_date,
        OLD.slot, OLD.seat_fee_idr, OLD.credit_idr, OLD.price_idr,
        OLD.settings_version_id, OLD.floor_per_hour_idr, OLD.membership_id,
        OLD.created_at)
       OR (OLD.payment_link_id IS NOT NULL
           AND NEW.payment_link_id IS DISTINCT FROM OLD.payment_link_id) THEN
      RAISE EXCEPTION 'wfc claim % is a frozen snapshot', OLD.id
        USING ERRCODE = '23514';
    END IF;
    IF NEW.paid_idr < OLD.paid_idr OR NEW.refunded_idr < OLD.refunded_idr THEN
      RAISE EXCEPTION 'wfc claim % money never goes back', OLD.id
        USING ERRCODE = '23514';
    END IF;
    IF NEW.paid_idr <> OLD.paid_idr AND NEW.paid_idr <> NEW.price_idr THEN
      RAISE EXCEPTION 'wfc claim % is paid straight to its price', OLD.id
        USING ERRCODE = '23514';
    END IF;
    IF NEW.status <> OLD.status AND NOT (CASE OLD.status
         WHEN 'pending_payment' THEN NEW.status IN ('confirmed', 'cancelled')
         WHEN 'confirmed' THEN NEW.status IN ('checked_in', 'no_show', 'cancelled', 'refunded')
         WHEN 'checked_in' THEN NEW.status IN ('completed', 'refunded')
         WHEN 'completed' THEN NEW.status = 'refunded'
         WHEN 'no_show' THEN NEW.status = 'refunded'
         WHEN 'cancelled' THEN NEW.status = 'refunded'
         ELSE false
       END) THEN
      RAISE EXCEPTION 'wfc claim % cannot go from % to %', OLD.id, OLD.status, NEW.status
        USING ERRCODE = '23514';
    END IF;
    IF (NEW.status = 'refunded' AND OLD.status IN ('checked_in', 'no_show', 'completed'))
       OR (NEW.status IN ('cancelled', 'refunded') AND OLD.status = 'confirmed'
           AND clock_timestamp() >= lower(OLD.slot))
       OR (NEW.refunded_idr > OLD.refunded_idr
           AND NOT (NEW.status IN ('cancelled', 'refunded')
                    AND OLD.status IN ('pending_payment', 'confirmed', 'cancelled'))) THEN
      IF NOT EXISTS (
           SELECT 1
             FROM public.payment_links l
             JOIN public.payment_intents i
               ON i.tenant_id = l.tenant_id AND i.outlet_id = l.outlet_id
              AND i.payment_link_id = l.id
            WHERE l.tenant_id = OLD.tenant_id
              AND l.outlet_id = OLD.outlet_id
              AND l.id = OLD.payment_link_id
              AND i.paid_at IS NOT NULL
              AND i.provider_ref IS NOT NULL
              AND i.amount_idr >= l.total_idr
              AND NOT EXISTS (
                    SELECT 1 FROM public.payment_unallocated_funds u
                     WHERE u.tenant_id = i.tenant_id
                       AND u.payment_intent_id = i.id)
              AND (SELECT coalesce(sum(r.amount_idr), 0)
                     FROM public.payment_provider_refunds r
                    WHERE r.tenant_id = i.tenant_id
                      AND r.payment_intent_id = i.id
                      AND r.provider = i.provider
                      AND r.provider_payment_ref = i.provider_ref)
                  >= l.total_idr) THEN
        RAISE EXCEPTION 'wfc claim % is no longer refundable', OLD.id
          USING ERRCODE = '23514';
      END IF;
    END IF;
    attached := OLD.payment_link_id IS NULL AND NEW.payment_link_id IS NOT NULL;
    paying := NEW.paid_idr > OLD.paid_idr;
    confirming := NEW.status = 'confirmed' AND OLD.status <> 'confirmed';
    IF attached AND NEW.status <> 'pending_payment' THEN
      RAISE EXCEPTION 'wfc claim % takes a link only while pending', OLD.id
        USING ERRCODE = '23514';
    END IF;
    NEW.payment_link_expires_at := OLD.payment_link_expires_at;
  END IF;

  IF attached OR paying OR confirming THEN
    SELECT * INTO link FROM public.payment_links
      WHERE tenant_id = NEW.tenant_id AND outlet_id = NEW.outlet_id
        AND id = NEW.payment_link_id
      FOR UPDATE NOWAIT;
    IF NOT FOUND
       OR link.discount_idr <> 0
       OR link.subtotal_idr <> NEW.price_idr
       OR link.total_idr <= 0 THEN
      RAISE EXCEPTION 'wfc claim % needs its own link at the full price', NEW.id
        USING ERRCODE = '23514';
    END IF;
    IF attached THEN
      IF link.expires_at IS NULL OR link.expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'wfc claim % needs an open link', NEW.id
          USING ERRCODE = '23514';
      END IF;
      NEW.payment_link_expires_at := link.expires_at;
    END IF;
    IF (paying OR confirming) AND link.paid_idr <> link.total_idr THEN
      RAISE EXCEPTION 'wfc claim % is not paid in full', NEW.id
        USING ERRCODE = '23514';
    END IF;
    IF confirming
       AND link.expires_at IS DISTINCT FROM NEW.payment_link_expires_at THEN
      RAISE EXCEPTION 'wfc claim % link was cancelled', NEW.id
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
