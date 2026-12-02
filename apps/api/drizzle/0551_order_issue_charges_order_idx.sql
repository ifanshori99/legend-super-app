-- legend-orvzn: the held-recovery statement probes order_issue_charges per order
-- (tenant_id, order_id); only the issue, link, cash movement and open session had
-- indexes, so each probe scanned the tenant's charges. Index only, no data.
CREATE INDEX "order_issue_charges_order_idx" ON "order_issue_charges" USING btree ("tenant_id","order_id");