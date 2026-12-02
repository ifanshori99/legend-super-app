-- legend-e20gv: pos_gateway_manual_closes, tenant + outlet RLS. Append AFTER its
-- generated CREATE TABLE. Rows are updated (decided); never deleted.
SELECT app.enforce_tenant_rls('public.pos_gateway_manual_closes'::regclass);
--> statement-breakpoint
SELECT app.enforce_outlet_rls('public.pos_gateway_manual_closes'::regclass);
