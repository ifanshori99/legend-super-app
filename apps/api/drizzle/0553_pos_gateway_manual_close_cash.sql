-- Lift FORCE RLS on every table the FK validation scans (as the migrator) and
-- restore it after the last statement (docs/plan/contracts.md pattern 2); the
-- ALTERs give up after 5s instead of queueing POS traffic, and the migrator's
-- own lock_timeout is put back at the end (legend-76azz).
DO $lock$
BEGIN
  PERFORM set_config('legend.lock_timeout_before_0553', current_setting('lock_timeout'), true);
  PERFORM set_config('lock_timeout', '5s', true);
END
$lock$;
--> statement-breakpoint
ALTER TABLE public.pos_shifts NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.cash_movements NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.pos_gateway_manual_closes NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pos_gateway_manual_closes" DROP CONSTRAINT "pos_gateway_manual_closes_method_check";--> statement-breakpoint
ALTER TABLE "pos_gateway_manual_closes" ADD COLUMN "shift_id" uuid;--> statement-breakpoint
ALTER TABLE "pos_gateway_manual_closes" ADD COLUMN "cash_movement_id" uuid;--> statement-breakpoint
ALTER TABLE "pos_gateway_manual_closes" ADD CONSTRAINT "pos_gateway_manual_closes_shift_fk" FOREIGN KEY ("tenant_id","shift_id") REFERENCES "public"."pos_shifts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_gateway_manual_closes" ADD CONSTRAINT "pos_gateway_manual_closes_cash_movement_fk" FOREIGN KEY ("tenant_id","cash_movement_id") REFERENCES "public"."cash_movements"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pos_gateway_manual_closes_cash_movement_once_idx" ON "pos_gateway_manual_closes" USING btree ("tenant_id","cash_movement_id") WHERE "pos_gateway_manual_closes"."cash_movement_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_gateway_manual_closes" ADD CONSTRAINT "pos_gateway_manual_closes_cash_check" CHECK ((("pos_gateway_manual_closes"."method" = 'cash' AND "pos_gateway_manual_closes"."status" = 'approved') = ("pos_gateway_manual_closes"."cash_movement_id" IS NOT NULL)) AND ("pos_gateway_manual_closes"."cash_movement_id" IS NULL OR "pos_gateway_manual_closes"."shift_id" IS NOT NULL) AND ("pos_gateway_manual_closes"."method" = 'cash' OR "pos_gateway_manual_closes"."shift_id" IS NULL));--> statement-breakpoint
ALTER TABLE "pos_gateway_manual_closes" ADD CONSTRAINT "pos_gateway_manual_closes_method_check" CHECK ("pos_gateway_manual_closes"."method" IN ('transfer', 'cash'));
--> statement-breakpoint
ALTER TABLE public.pos_gateway_manual_closes FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.cash_movements FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.pos_shifts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
SELECT set_config('lock_timeout', COALESCE(NULLIF(current_setting('legend.lock_timeout_before_0553', true), ''), current_setting('lock_timeout')), true);
