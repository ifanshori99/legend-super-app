// Not a test file. A POS order partly paid by a DP (legend-rblj8, legend-5t35t):
// the DP is a paid original QRIS intent of a seated reservation, journalled
// (needs the accounting module), tied to the order's table session. The order
// row is rewritten the way the DP sale would have left it (replica role, as
// the q81 fixture does).

import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { expect } from "vitest";
import {
  createUlid,
  ulidToUuid,
  type ScopedTenantContext,
} from "@starter/shared/core";
import { postingAccountRoleSchema } from "@starter/shared/accounting";
import { eventEnvelopeSchema } from "@starter/shared/events";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { deliverAutoJournalEvent } from "../services/accounting-auto-journal-consumer.ts";
import { recordProviderRefundInTx } from "../services/payment-provider-partial-refund.ts";
import { owner } from "./floor-test-helpers.ts";

export type DepositFixtureTenant = {
  tenantId: string;
  legalEntityId: string;
  outletId: string;
  /** A user the DP payment link is created by. */
  userId: string;
  scope: () => ScopedTenantContext;
};

const CHART: [string, string, string, string, string][] = [
  ["cash_on_hand", "1101", "Kas", "asset", "current_asset"],
  ["gateway_clearing", "1201", "Kliring Gateway", "asset", "current_asset"],
  ["edc_clearing", "1202", "Kliring EDC", "asset", "current_asset"],
  [
    "loyalty_liability",
    "2105",
    "Liabilitas Poin",
    "liability",
    "current_liability",
  ],
  ["tax_payable_pbjt", "2104", "Utang PBJT", "liability", "current_liability"],
  [
    "customer_deposit",
    "2107",
    "Uang Muka Pelanggan",
    "liability",
    "current_liability",
  ],
  ["sales_revenue", "4101", "Penjualan", "revenue", "revenue"],
  ["sales_discount", "4102", "Diskon Penjualan", "revenue", "revenue"],
  ["service_charge", "4103", "Service Charge", "revenue", "revenue"],
  ["rounding", "4104", "Pembulatan", "revenue", "revenue"],
  [
    "deposit_forfeit_income",
    "4201",
    "Pendapatan DP Hangus",
    "revenue",
    "other_income",
  ],
  ["cash_over_short", "6108", "Selisih Kas", "expense", "operating_expense"],
];

const ready = new Set<string>();

/** Accounting module, a mapped chart and the current period (once per tenant). */
export async function enableAccounting(
  tenant: DepositFixtureTenant,
): Promise<void> {
  if (ready.has(tenant.tenantId)) return;
  await owner.query(
    `UPDATE tenants
        SET feature_flags = jsonb_set(feature_flags, '{modules}',
              (feature_flags->'modules') || '["accounting"]'::jsonb)
      WHERE id = $1`,
    [tenant.tenantId],
  );
  for (const [role, code, name, type, group] of CHART) {
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO chart_of_accounts (tenant_id, legal_entity_id, code, name, type, report_group)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [tenant.tenantId, tenant.legalEntityId, code, name, type, group],
    );
    if (!postingAccountRoleSchema.safeParse(role).success) continue;
    await owner.query(
      `INSERT INTO account_mappings (tenant_id, legal_entity_id, role, account_id)
       VALUES ($1, $2, $3, $4)`,
      [tenant.tenantId, tenant.legalEntityId, role, rows[0]!.id],
    );
  }
  await owner.query(
    `INSERT INTO fiscal_periods (tenant_id, legal_entity_id, period)
     VALUES ($1, $2, $3) ON CONFLICT (tenant_id, legal_entity_id, period) DO NOTHING`,
    [
      tenant.tenantId,
      tenant.legalEntityId,
      new Date().toISOString().slice(0, 7),
    ],
  );
  ready.add(tenant.tenantId);
}

async function asOwnerTenant<T>(
  tenantId: string,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.outlet_ids', '*', true)",
      [tenantId],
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

/**
 * Makes `orderId` (a ULID) a deposit order: `depositIdr` of its bill was paid
 * by the DP. With `billIdr` the existing tender is rewritten to the rest of
 * that bill; without it the order has no tender yet (pay it after).
 */
export async function turnIntoDepositOrder(
  tenant: DepositFixtureTenant,
  orderId: string,
  depositIdr: number,
  billIdr?: number,
): Promise<void> {
  await enableAccounting(tenant);
  const { tenantId, outletId } = tenant;
  const reservationId = randomUUID();
  const sessionId = randomUUID();
  const intentId = randomUUID();
  const linkId = randomUUID();
  const zoneId = randomUUID();
  const tableId = randomUUID();
  const sha = (value: string) =>
    createHash("sha256").update(value, "utf8").digest("hex");
  await asOwnerTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO floor_zones (id, tenant_id, outlet_id, name, payment_mode, hours)
       VALUES ($1, $2, $3, $4, 'pay_first', '[]')`,
      [zoneId, tenantId, outletId, `DP ${zoneId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO tables (id, tenant_id, outlet_id, zone_id, code, capacity, type, layout)
       VALUES ($1, $2, $3, $4, $5, 2, 'regular', '{}')`,
      [
        tableId,
        tenantId,
        outletId,
        zoneId,
        `D${tableId.slice(0, 8).toUpperCase()}`,
      ],
    );
    await client.query(
      `INSERT INTO table_sessions
         (id, tenant_id, outlet_id, table_id, pax, payment_mode, status,
          session_token_hash, session_token_sealed, reservation_id)
       VALUES ($1, $2, $3, $4, 2, 'pay_first', 'open', $5, 'test', $6)`,
      [sessionId, tenantId, outletId, tableId, sha(sessionId), reservationId],
    );
    await client.query(
      `INSERT INTO payment_links
         (id, tenant_id, outlet_id, token_hash, reference, subtotal_idr, total_idr, paid_idr, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $6, $7)`,
      [
        linkId,
        tenantId,
        outletId,
        sha(linkId),
        `DP-${linkId.slice(0, 8)}`,
        depositIdr,
        tenant.userId,
      ],
    );
    await client.query(
      `INSERT INTO payment_intents
         (id, tenant_id, outlet_id, payment_link_id, reservation_id, method, provider,
          amount_idr, idempotency_key, status, instructions, expires_at, paid_at)
       VALUES ($1, $2, $3, $4, $5, 'qris', 'doit', $6, $7, 'paid',
               '{"method":"qris","qrPayload":"test","issuer":null}'::jsonb,
               now() + interval '1 day', now())`,
      [
        intentId,
        tenantId,
        outletId,
        linkId,
        reservationId,
        depositIdr,
        randomUUID(),
      ],
    );
    await client.query(
      `INSERT INTO payment_evidence
         (tenant_id, outlet_id, payment_intent_id, provider, provider_ref, method,
          source, amount_idr, received_at)
       VALUES ($1, $2, $3, 'doit', $4, 'qris', 'verified_webhook', $5, now())`,
      [tenantId, outletId, intentId, `DP-EV-${intentId}`, depositIdr],
    );
    await client.query(
      `INSERT INTO reservations
         (id, tenant_id, outlet_id, guest_name, reserved_for, duration_minutes, pax, zone_id,
          deposit_idr, deposit_payment_id, policy_snapshot, status, source, seated_at, table_session_id)
       VALUES ($1, $2, $3, 'Pembayar DP', now(), 90, 2, $4, $5, $6, '{}', 'seated', 'staff', now(), $7)`,
      [
        reservationId,
        tenantId,
        outletId,
        zoneId,
        depositIdr,
        intentId,
        sessionId,
      ],
    );
    await client.query(
      `INSERT INTO reservation_deposit_allocations
         (tenant_id, outlet_id, reservation_id, table_session_id, payment_intent_id, amount_idr)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenantId, outletId, reservationId, sessionId, intentId, depositIdr],
    );
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE orders SET deposit_applied_idr = $3, table_session_id = $4
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, ulidToUuid(orderId), depositIdr, sessionId],
    );
    if (billIdr !== undefined)
      await client.query(
        `UPDATE pos_order_tenders SET amount_idr = $3, received_idr = $3
          WHERE tenant_id = $1 AND order_id = $2`,
        [tenantId, ulidToUuid(orderId), billIdr - depositIdr],
      );
  });
  if (billIdr !== undefined) {
    // The rewritten order must still add up: tender + DP = the order total.
    const { rows } = await asOwnerTenant(tenantId, (client) =>
      client.query<{ total: string; tenders: string }>(
        `SELECT o.total_idr::text AS total,
                (SELECT coalesce(sum(amount_idr), 0) FROM pos_order_tenders
                  WHERE tenant_id = o.tenant_id AND order_id = o.id
                    AND status = 'captured')::text AS tenders
           FROM orders o WHERE o.tenant_id = $1 AND o.id = $2`,
        [tenantId, ulidToUuid(orderId)],
      ),
    );
    expect(Number(rows[0]!.tenders) + depositIdr).toBe(Number(rows[0]!.total));
  }
  const paidAt = new Date().toISOString();
  const receiptEvent = eventEnvelopeSchema.parse({
    id: createUlid(),
    tenantId,
    outletId,
    name: "payment.paid",
    version: 1,
    aggregateType: "payment",
    aggregateId: intentId,
    sequence: 1,
    occurredAt: paidAt,
    actor: { type: "system" },
    idempotencyKey: randomUUID(),
    payloadSchemaRef: "payment.paid.v1",
    payload: {
      intentId,
      method: "qris",
      provider: "doit",
      receivedIdr: depositIdr,
      paidAt,
      late: false,
    },
  });
  const scope = tenant.scope();
  const receipt = await withTenant(db, scope, (tx) =>
    deliverAutoJournalEvent(scope, receiptEvent, tx, new Date()),
  );
  expect(receipt.status, JSON.stringify(receipt)).toBe("posted");
}

/**
 * The cash tender of the paid order is rewritten as a captured QRIS tender on a
 * paid intent, and the provider then returns `providerRefundIdr` of it on its
 * own (outside the POS).
 */
export async function payViaProviderAndProviderRefund(
  tenant: DepositFixtureTenant,
  orderId: string,
  providerRefundIdr: number,
  paidIdr: number,
): Promise<void> {
  const { tenantId, outletId } = tenant;
  const linkId = randomUUID();
  const intentId = randomUUID();
  const providerRef = `EV-${randomUUID().slice(0, 12)}`;
  await asOwnerTenant(tenantId, async (client) => {
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO payment_links
         (id, tenant_id, outlet_id, token_hash, reference, subtotal_idr, total_idr, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6, 'fixture')`,
      [
        linkId,
        tenantId,
        outletId,
        randomUUID().replaceAll("-", "").padEnd(64, "0"),
        `PR-${linkId.slice(0, 8)}`,
        paidIdr,
      ],
    );
    await client.query(
      `INSERT INTO payment_intents
         (id, tenant_id, outlet_id, payment_link_id, method, provider,
          amount_idr, idempotency_key, status, instructions, expires_at, paid_at, provider_ref)
       VALUES ($1, $2, $3, $4, 'qris', 'doit', $5, $6, 'paid',
               '{"method":"qris","qrPayload":"00020101021226TEST","issuer":null}',
               now() + interval '1 hour', now(), $7)`,
      [
        intentId,
        tenantId,
        outletId,
        linkId,
        paidIdr,
        `pr-${intentId}`,
        providerRef,
      ],
    );
    await client.query(
      `INSERT INTO payment_evidence
         (tenant_id, outlet_id, payment_intent_id, provider, provider_ref, method,
          source, amount_idr, received_at)
       VALUES ($1, $2, $3, 'doit', $4, 'qris', 'verified_webhook', $5, now())`,
      [tenantId, outletId, intentId, providerRef, paidIdr],
    );
    await client.query(
      `UPDATE pos_order_tenders
          SET method = 'qris', provider = 'doit', received_idr = NULL,
              change_idr = NULL, payment_intent_id = $3
        WHERE tenant_id = $1 AND order_id = $2 AND status = 'captured'
          AND method = 'cash'`,
      [tenantId, ulidToUuid(orderId), intentId],
    );
  });
  const context = tenant.scope();
  const recorded = await withTenant(db, context, (tx) =>
    recordProviderRefundInTx(
      tx,
      context,
      {
        provider: "doit",
        providerRefundId: `rf_${randomUUID().slice(0, 12)}`,
        refundIdKind: "provider",
        providerPaymentRef: providerRef,
        amountIdr: providerRefundIdr,
        source: "payment_webhook",
        expectedIntentId: intentId,
        force: true,
      },
      new Date(),
    ),
  );
  expect(recorded.status, "the provider refund was recorded").toBe("recorded");
}
