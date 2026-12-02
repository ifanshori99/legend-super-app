// EDC ECR approved without a bank settlement line (legend-wasr7.33, release
// gate, tier K; second opinion 1273 P3 3). The only proof that an ECR sale was
// "approved" is the tablet's answer, so an approved ECR sale that backs a live
// tender and never shows in the bank settlement import within H+1 warns the
// outlet supervisors and owners. Money is never changed: alert only.
//
// "Matches" = an `edc_settlement_rows` line linked to the sale
// (matched_edc_transaction_id) with status matched (the import already decided
// terminal + RRN + amount); a mismatch line does not close the sale. An edge
// sale's age counts from the cloud's first receipt (edge_edc_ingests), never
// from the tablet's own created_at.
// The clock is the database's: the application clock passed in never moves
// the H+1 cut.

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantIdSchema } from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import { alertEcrApprovedWithoutSettlement } from "../services/edc-reconciliation-alert.ts";
import { runEdcReconciliationOverdueJob } from "../worker/edc-reconciliation-overdue.job.ts";
import { createIsolatedTenant, owner } from "./floor-test-helpers.ts";
import type { IsolatedTenant } from "./floor-test-helpers.ts";

const EVENT = "edc_transaction.ecr_settlement_missing";
const MARKER_EVENT = "edc_transaction.ecr_settlement_missing_sale";
const AMOUNT = 55_000;

let tenant: IsolatedTenant;
let terminalId: string;

const context = () =>
  establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(tenant.tenantId),
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );

/** Owner-side writes set the tenant local, because RLS is FORCED. */
async function asOwnerTenant<T>(
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.outlet_ids', '*', true)",
      [tenant.tenantId],
    );
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  tenant = await createIsolatedTenant(`ecr-${randomUUID().slice(0, 6)}`);
  terminalId = randomUUID();
  await owner.query(
    `INSERT INTO payment_edc_terminals
       (id, tenant_id, outlet_id, bank_code, terminal_id, merchant_id, model,
        connection, ip_address, supported_methods, status)
     VALUES ($1, $2, $3, 'bca', 'TID-ECR-1', 'MID-TEST', 'Test EDC', 'lan', '10.0.0.5', $4, 'active')`,
    [terminalId, tenant.tenantId, tenant.outletId, ["card", "qris"]],
  );
});

afterAll(async () => {
  await owner.query("UPDATE tenants SET created_by = $2 WHERE id = $1", [
    tenant.tenantId,
    randomUUID(),
  ]);
  await owner.end();
});

type SaleOptions = {
  mode?: "ecr" | "standalone";
  status?: "approved" | "declined";
  ageHours?: number;
  tender?: "captured" | "voided" | "none";
  flagged?: boolean;
  type?: "sale" | "void";
};

/** An EDC ledger row, its bill and (usually) the live tender backing it. */
async function seedSale(options: SaleOptions = {}): Promise<string> {
  const id = randomUUID();
  const orderId = randomUUID();
  const {
    mode = "ecr",
    status = "approved",
    ageHours = 30,
    tender = "captured",
    flagged = false,
    type = "sale",
  } = options;
  const reference = `ECR-${id.slice(0, 8)}`;
  await asOwnerTenant(async (client) => {
    await client.query(
      `INSERT INTO edc_transactions
         (id, tenant_id, outlet_id, terminal_id, bank, reference, idempotency_key,
          request_fingerprint, amount_idr, method, status, type, mode, trace, rrn,
          approval_code, completed_at, dispatched_at, needs_reconciliation,
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'bca', $5, $6, 'fp-test', $7, 'card', $8::varchar, $9, $10,
               $11, $12, 'APP123', now() - make_interval(hours => $13),
               now() - make_interval(hours => $13), $14,
               now() - make_interval(hours => $13), now() - make_interval(hours => $13))`,
      [
        id,
        tenant.tenantId,
        tenant.outletId,
        terminalId,
        reference,
        randomUUID(),
        AMOUNT,
        status,
        type,
        mode,
        `T${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        `RRN${id.replace(/-/g, "").slice(0, 9)}`,
        ageHours,
        flagged,
      ],
    );
    if (tender === "none") return;
    await client.query(
      `INSERT INTO orders
         (id, tenant_id, outlet_id, number, channel, service_type, payment_mode,
          subtotal_idr, discount_idr, service_charge_idr, tax_idr, rounding_idr, total_idr,
          status, business_date, placed_at)
       VALUES ($1, $2, $3, $4, 'pos', 'takeaway', 'pay_first', 50000, 0, 0, 5000, 0, $5,
               'completed', '2026-11-01', now())`,
      [
        orderId,
        tenant.tenantId,
        tenant.outletId,
        `EC-${orderId.slice(0, 8)}`,
        AMOUNT,
      ],
    );
    await client.query(
      `INSERT INTO pos_orders (order_id, tenant_id, outlet_id, channel, submitted_at, completed_at)
       VALUES ($1, $2, $3, 'pos', now(), now())`,
      [orderId, tenant.tenantId, tenant.outletId],
    );
    await client.query(
      `INSERT INTO pos_order_tenders
         (tenant_id, outlet_id, order_id, method, provider, amount_idr, reference,
          edc_transaction_id, status, requested_at, resolved_at)
       VALUES ($1, $2, $3, 'edc_card', 'edc', $4, $5, $6, $7, now(), now())`,
      [
        tenant.tenantId,
        tenant.outletId,
        orderId,
        AMOUNT,
        reference,
        id,
        tender,
      ],
    );
  });
  return id;
}

/**
 * A bank settlement import for the outlet (the file) and, optionally, the
 * line the import linked to a sale.
 */
async function seedSettlement(
  options: {
    link?: { edcId: string; status: "matched" | "mismatch" };
    ageHours?: number;
  } = {},
): Promise<void> {
  const { link, ageHours = 1 } = options;
  const fileId = randomUUID();
  await asOwnerTenant(async (client) => {
    await client.query(
      `INSERT INTO edc_settlement_files
         (id, tenant_id, outlet_id, bank, file_name, file_hash, row_count, matched_count,
          cleared_count, mismatch_count, unmatched_count, duplicate_count, imported_by,
          created_at)
       VALUES ($1, $2, $3, 'bca', 'uji.csv', $4, $5, $6, 0, $7, 0, 0, $8,
               now() - make_interval(hours => $9))`,
      [
        fileId,
        tenant.tenantId,
        tenant.outletId,
        randomUUID().replace(/-/g, "").padEnd(64, "0"),
        link ? 1 : 0,
        link?.status === "matched" ? 1 : 0,
        link?.status === "mismatch" ? 1 : 0,
        randomUUID(),
        ageHours,
      ],
    );
    if (!link) return;
    await client.query(
      `INSERT INTO edc_settlement_rows
         (id, tenant_id, outlet_id, file_id, line_no, row_key, bank, terminal_code,
          terminal_id, rrn, amount_idr, match_status, matched_edc_transaction_id)
       VALUES ($1, $2, $3, $4, 1, $5, 'bca', 'TID-ECR-1', $6, $7, $8, $9, $10)`,
      [
        randomUUID(),
        tenant.tenantId,
        tenant.outletId,
        fileId,
        randomUUID().replace(/-/g, "").padEnd(64, "0"),
        terminalId,
        `RRN${link.edcId.replace(/-/g, "").slice(0, 9)}`,
        AMOUNT,
        link.status,
        link.edcId,
      ],
    );
  });
}

/** The cloud's own record of when it first received an edge sale. */
async function seedIngest(edcId: string, receivedHoursAgo: number) {
  await asOwnerTenant((client) =>
    client.query(
      `INSERT INTO edge_edc_ingests
         (tenant_id, transaction_id, outlet_id, edge_node_id, event_id, sequence,
          state, state_hash, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 1, 'ingested', $6,
               now() - make_interval(hours => $7), now())`,
      [
        tenant.tenantId,
        edcId,
        tenant.outletId,
        randomUUID(),
        randomUUID(),
        "0".repeat(64),
        receivedHoursAgo,
      ],
    ),
  );
}

async function clean(): Promise<void> {
  // A clean slate: earlier tests' sales, files and alerts are not this one's.
  await asOwnerTenant(async (client) => {
    await client.query(`DELETE FROM edc_settlement_rows WHERE tenant_id = $1`, [
      tenant.tenantId,
    ]);
    await client.query(
      `DELETE FROM edc_settlement_files WHERE tenant_id = $1`,
      [tenant.tenantId],
    );
    // Rows of earlier tests become manual slips, which this alarm ignores
    // (a final order's tenders cannot be changed).
    await client.query(
      `UPDATE edc_transactions SET mode = 'standalone' WHERE tenant_id = $1`,
      [tenant.tenantId],
    );
    await client.query(
      `DELETE FROM notification_outbox WHERE tenant_id = $1 AND event_type = ANY($2)`,
      [tenant.tenantId, [EVENT, MARKER_EVENT]],
    );
  });
}

async function alerts() {
  return (
    await owner.query<{ payload: Record<string, string> }>(
      `SELECT payload FROM notification_outbox
       WHERE tenant_id = $1 AND event_type = $2 ORDER BY created_at`,
      [tenant.tenantId, EVENT],
    )
  ).rows;
}

const run = (now: Date = new Date()) =>
  alertEcrApprovedWithoutSettlement(context(), now);

describe("approved ECR sale without a settlement line (wasr7.33)", () => {
  it("a sale with a matching settlement line does not alert", async () => {
    await clean();
    const id = await seedSale();
    await seedSettlement({ link: { edcId: id, status: "matched" } });
    await run();
    expect(await alerts()).toHaveLength(0);
  });

  it("a sale absent from an imported settlement alerts once, however often it runs", async () => {
    await clean();
    const id = await seedSale();
    await seedSettlement({ ageHours: 1 });
    await run();
    await run();
    await runEdcReconciliationOverdueJob(context(), new Date(), {
      force: true,
    });
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({
      outletId: tenant.outletId,
      count: "1",
      totalIdr: String(AMOUNT),
      imported: "yes",
    });
    expect(sent[0]?.payload.edcTransactionIds).toContain(id);
  });

  it("the flag already cleared does not hide a sale the bank never listed", async () => {
    await clean();
    await seedSale({ flagged: false });
    await seedSettlement();
    await run();
    expect(await alerts()).toHaveLength(1);
  });

  it("a flagged sale without a line alerts the same way", async () => {
    await clean();
    await seedSale({ flagged: true });
    await seedSettlement();
    await run();
    expect(await alerts()).toHaveLength(1);
  });

  it("an outlet that never imported a settlement alerts with its own text", async () => {
    await clean();
    await seedSale();
    await run();
    await run();
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.imported).toBe("no");
  });

  it("a new late sale in the same group alerts once for itself only; the old sale is never alerted again", async () => {
    await clean();
    const first = await seedSale();
    await seedSettlement({ ageHours: 1 });
    await run();
    const second = await seedSale();
    await run();
    await run();
    await runEdcReconciliationOverdueJob(context(), new Date(), {
      force: true,
    });
    const sent = await alerts();
    expect(sent).toHaveLength(2);
    expect(sent[0]?.payload.edcTransactionIds).toContain(first);
    expect(sent[1]).toMatchObject({
      payload: { count: "1", totalIdr: String(AMOUNT), imported: "yes" },
    });
    expect(sent[1]?.payload.edcTransactionIds).toContain(second);
    expect(sent[1]?.payload.edcTransactionIds).not.toContain(first);
  });

  it("a sale alerted as not imported is not alerted again once a settlement arrives", async () => {
    await clean();
    await seedSale();
    await run();
    await seedSettlement({ ageHours: 0 });
    await run();
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.imported).toBe("no");
  });

  it("a settlement imported before the sale does not count as covering it", async () => {
    await clean();
    await seedSale({ ageHours: 30 });
    await seedSettlement({ ageHours: 40 });
    await run();
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.imported).toBe("no");
  });

  it("a mismatch line does not close the sale: it still alerts", async () => {
    await clean();
    const id = await seedSale();
    await seedSettlement({ link: { edcId: id, status: "mismatch" } });
    await run();
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.edcTransactionIds).toContain(id);
  });

  it("a tablet clock in the future cannot hide a sale: age counts from cloud receipt", async () => {
    await clean();
    const id = await seedSale({ ageHours: -7 * 24 });
    await seedSettlement();
    await seedIngest(id, 30);
    await run();
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.edcTransactionIds).toContain(id);
  });

  it("a future tablet time received an hour ago is still inside H+1", async () => {
    await clean();
    const id = await seedSale({ ageHours: -7 * 24 });
    await seedSettlement();
    await seedIngest(id, 1);
    await run();
    expect(await alerts()).toHaveLength(0);
  });

  it("a sale younger than H+1 does not alert", async () => {
    await clean();
    await seedSale({ ageHours: 23 });
    await seedSettlement({ ageHours: 1 });
    await run();
    expect(await alerts()).toHaveLength(0);
  });

  it("manual slips, declined rows, void rows, voided tenders and tender-less rows are left out", async () => {
    await clean();
    await seedSale({ mode: "standalone" });
    await seedSale({ status: "declined" });
    await seedSale({ type: "void" });
    await seedSale({ tender: "voided" });
    await seedSale({ tender: "none" });
    await seedSettlement();
    await run();
    expect(await alerts()).toHaveLength(0);
  });

  it("the application clock never moves the H+1 cut", async () => {
    await clean();
    await seedSale({ ageHours: 23 });
    await seedSettlement();
    // An app clock a week ahead: the database says the sale is 23 hours old.
    await run(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
    expect(await alerts()).toHaveLength(0);
    // An app clock a week behind: the database says the sale is 30 hours old.
    await clean();
    await seedSale({ ageHours: 30 });
    await seedSettlement();
    await run(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
    expect(await alerts()).toHaveLength(1);
  });

  it("money is untouched: no ledger row, tender or flag changes", async () => {
    await clean();
    const id = await seedSale();
    await seedSettlement();
    const snapshot = async () =>
      (
        await owner.query(
          `SELECT e.status, e.amount_idr, e.needs_reconciliation, t.status AS tender_status
           FROM edc_transactions e
           JOIN pos_order_tenders t ON t.edc_transaction_id = e.id
           WHERE e.id = $1`,
          [id],
        )
      ).rows;
    const before = await snapshot();
    await run();
    expect(await snapshot()).toEqual(before);
  });
});
