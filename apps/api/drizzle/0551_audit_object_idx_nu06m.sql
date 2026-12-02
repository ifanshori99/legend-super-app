-- legend-nu06m: audit rows of one object (the held ORD-09 refund sweep and list
-- read one issue at a time). Plain CREATE INDEX like the other index-only
-- migrations: the migrator runs in one transaction, so CONCURRENTLY is not
-- possible, so writes to audit_logs wait while it builds (the same cost the
-- tenant/created_at index paid in 0008).
CREATE INDEX "audit_logs_object_idx" ON "audit_logs" USING btree ("tenant_id",("event"->>'objectId'),"created_at") WHERE "audit_logs"."event"->>'objectId' IS NOT NULL;