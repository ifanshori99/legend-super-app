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
