-- legend-dfkgi: the shift of an approved cash manual close is the shift of its
-- own cash_out (composite FK onto a new unique key of cash_movements), and an
-- index for the key lookup of the close across shifts.
-- Lift FORCE RLS on both tables the FK validation scans (as the migrator) and
-- restore it after the last statement (docs/plan/contracts.md pattern 2); the
-- ALTERs give up after 5s instead of queueing POS traffic, and the migrator's
-- own lock_timeout is put back at the end (legend-76azz).
DO $lock$
BEGIN
  PERFORM set_config('legend.lock_timeout_before_0554', current_setting('lock_timeout'), true);
  PERFORM set_config('lock_timeout', '5s', true);
END
$lock$;
--> statement-breakpoint
ALTER TABLE public.cash_movements NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.pos_gateway_manual_closes NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_tenant_id_id_shift_key" UNIQUE("tenant_id","id","shift_id");--> statement-breakpoint
ALTER TABLE "pos_gateway_manual_closes" ADD CONSTRAINT "pos_gateway_manual_closes_cash_movement_shift_fk" FOREIGN KEY ("tenant_id","cash_movement_id","shift_id") REFERENCES "public"."cash_movements"("tenant_id","id","shift_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cash_movements_pos_gateway_close_key_idx" ON "cash_movements" USING btree ("tenant_id","idempotency_key") WHERE "cash_movements"."idempotency_key" LIKE 'pos-gateway-close:%';--> statement-breakpoint
ALTER TABLE public.pos_gateway_manual_closes FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.cash_movements FORCE ROW LEVEL SECURITY;--> statement-breakpoint
SELECT set_config('lock_timeout', COALESCE(NULLIF(current_setting('legend.lock_timeout_before_0554', true), ''), current_setting('lock_timeout')), true);
