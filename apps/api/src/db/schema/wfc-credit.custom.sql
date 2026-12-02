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
