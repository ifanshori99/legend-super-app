// legend-orvzn (finding of nu06m): the held-issues statement of
// `order-recovery-held.ts` joins `order_issue_charges` per order with
// `c.tenant_id = o.tenant_id AND c.order_id = o.id`. The table only had indexes
// on (tenant_id, order_issue_id), the link, the cash movement and the open
// table session, so each probe was a sequential scan of the tenant's charges.
// Migration 0551 adds an index on (tenant_id, order_id).
//
// IX-1 the table has an index whose leading columns are (tenant_id, order_id).
// IX-2 on a seeded tenant of 50.000 charges, the lookup by (tenant_id, order_id)
//      (alone, and with the payment intent filter the held statement adds) is an
//      index scan on that index, not a sequential scan.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { cafeLegendAccessFixtures } from "@starter/shared/access";
import { cafeLegendPlatformFixtures } from "@starter/shared/platform";

const tenantId = cafeLegendPlatformFixtures.tenant.id;
const outletId = cafeLegendAccessFixtures.outletIds.bandung;
const owner = new Pool({
  connectionString: process.env.STARTER_TEST_DATABASE_URL,
  max: 2,
});
const SEED = 50_000;

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
};
const flatten = (node: PlanNode): PlanNode[] => [
  node,
  ...(node.Plans ?? []).flatMap(flatten),
];
const leading = /\(tenant_id, order_id\b/;

afterAll(async () => {
  await owner.end();
});

describe("orvzn order_issue_charges (tenant_id, order_id) index", () => {
  it("IX-1 the table has an index starting with (tenant_id, order_id)", async () => {
    const result = await owner.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'order_issue_charges'",
    );
    expect(result.rows.some((row) => leading.test(row.indexdef))).toBe(true);
  });

  it("IX-2 on 50.000 seeded charges the lookup per order is an index scan, not a seq scan", async () => {
    const targetOrder = randomUUID();
    const targetIntent = randomUUID();
    const client = await owner.connect();
    try {
      await client.query("BEGIN");
      // Copies skip foreign keys and triggers; the whole seed is rolled back.
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO order_issue_charges
           (id, tenant_id, outlet_id, order_issue_id, order_id, route, status,
            difference_idr, gross_sales_idr, service_charge_idr, pbjt_idr, amount_idr,
            payment_intent_id)
         SELECT gen_random_uuid(), $1, $2, gen_random_uuid(),
                CASE WHEN n = 25000 THEN $4::uuid ELSE gen_random_uuid() END,
                'pos', 'routed_pos', 100, 100, 0, 0, 100,
                CASE WHEN n = 25000 THEN $5::uuid ELSE gen_random_uuid() END
           FROM generate_series(1, $3::int) AS n`,
        [tenantId, outletId, SEED, targetOrder, targetIntent],
      );
      await client.query("ANALYZE order_issue_charges");

      const lookups = [
        `tenant_id = '${tenantId}' AND order_id = '${targetOrder}'`,
        `tenant_id = '${tenantId}' AND order_id = '${targetOrder}' AND payment_intent_id = '${targetIntent}'`,
      ];
      for (const where of lookups) {
        const explained = await client.query<{
          "QUERY PLAN": { Plan: PlanNode }[];
        }>(
          // Literals so the planner sees the values, as in a custom plan.
          `EXPLAIN (FORMAT JSON) SELECT 1 FROM order_issue_charges WHERE ${where}`,
        );
        const nodes = flatten(explained.rows[0]!["QUERY PLAN"][0]!.Plan);
        const onTable = nodes.filter(
          (node) => node["Relation Name"] === "order_issue_charges",
        );
        expect(
          onTable.some((node) => /Seq Scan/.test(node["Node Type"])),
          `lookup (${where}) must not be a sequential scan`,
        ).toBe(false);
        const indexNames = nodes
          .map((node) => node["Index Name"])
          .filter((name): name is string => Boolean(name));
        expect(indexNames.length).toBeGreaterThan(0);
        const defs = await client.query<{ indexdef: string }>(
          "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1::text[])",
          [indexNames],
        );
        expect(
          defs.rows.some((row) => leading.test(row.indexdef)),
          `lookup (${where}) must use the (tenant_id, order_id) index`,
        ).toBe(true);
      }
    } finally {
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
  });
});
