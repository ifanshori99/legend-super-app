// legend-77vru (review K, promo): a refund held by an open refund hold must not
// leave its promo recompute behind. The promo port re-prices the order without
// the failed lines; a held item is refunded later (the replay), so its recompute
// is undone (savepoint). Else the next failed item sees it as processed and
// fails with promo_state_mismatch for good, or the replay re-prices twice.
//
// World: promo "buy 2 of {kopi, teh}, get 1 roti free"; order kopi 25.000 + teh
// 12.000 + roti 18.000, total 42.735 (see order-recovery-refund-promo.test.ts).
// Kopi (A) is the larger refund and is held by a hold; teh (B) is reported
// and delivered while the hold is open.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  tenantIdSchema,
  ulidToUuid,
  type ScopedTenantContext,
} from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import {
  eventEnvelopeSchema,
  type EventEnvelope,
} from "@starter/shared/events";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { deliverOrderRecoveryRefundEvent } from "../services/order-recovery-refund.ts";
import { resolveRefundReconHold } from "../services/refund-recon-hold.service.ts";
import { confirmPayment } from "../services/payment.service.ts";
import { deliverQrOrderPaymentEvent } from "../services/qr-order-payment.ts";
import {
  asOwnerTenant,
  createWorld,
  type World,
} from "./order-recovery-helpers.ts";
import { owner } from "./floor-test-helpers.ts";

let w: World;
const freeRotiPromotion = randomUUID();

beforeAll(async () => {
  w = await createWorld();
  // Auto promotion (no code): buy 2 of {kopi, teh}, get 1 roti free.
  await asOwnerTenant(w.tenant.tenantId, (client) =>
    client.query(
      `INSERT INTO promotions
         (id, tenant_id, name, description, status, code_hash, voucher_required, starts_at, ends_at,
          conditions, benefit, stack_group, stackable, priority, quota_total, quota_per_customer,
          budget_idr)
       VALUES ($1, $2, 'Beli 2 minuman gratis roti', '', 'active', NULL, false,
               now() - interval '1 hour', NULL, $3, $4, 'g_h1dyy', true, 0, NULL, NULL, NULL)`,
      [
        freeRotiPromotion,
        w.tenant.tenantId,
        JSON.stringify([
          {
            kind: "item_quantity",
            menuItemIds: [w.ids.kopi, w.ids.teh],
            minQuantity: 2,
          },
        ]),
        JSON.stringify({
          kind: "free_items",
          menuItemIds: [w.ids.roti],
          quantityPerMultiple: 1,
        }),
      ],
    ),
  );
  // Finance: the one who may close a refund hold (`payment.reconcile`).
  const roleId = randomUUID();
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
     VALUES ($1, $2, 'Finance Uji 77vru', false, NULL, $3, false, '["tenant"]')`,
    [roleId, w.tenant.tenantId, JSON.stringify(["payment.reconcile"])],
  );
  await owner.query(
    `INSERT INTO role_assignments
       (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 minute', $2)`,
    [w.tenant.tenantId, w.approverUserId, roleId],
  );
}, 120_000);

afterAll(async () => {
  await w.teardown();
});

const REASON = "Pelanggan menolak ganti menu dan voucher";
const ORDER_TOTAL = 42_735;

function contextOf(tenantId: string): ScopedTenantContext {
  return establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(tenantId),
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const toUuid = (id: string) => (UUID.test(id) ? id : ulidToUuid(id));

async function deliver(event: EventEnvelope) {
  const context = contextOf(w.tenant.tenantId);
  return withTenant(db, context, (tx) =>
    deliverOrderRecoveryRefundEvent(context, event, tx),
  );
}

/** The verified webhook settles the intent; its payment.paid reaches the order. */
async function payVerified(intentId: string, amountIdr: number) {
  const context = contextOf(w.tenant.tenantId);
  await confirmPayment(context, intentId, {
    source: "verified_webhook",
    method: "qris",
    amountIdr,
    providerRef: `WEBHOOK-${randomBytes(6).toString("hex")}`,
    at: new Date().toISOString(),
  });
  const { rows } = await owner.query<{ event: unknown }>(
    `SELECT event FROM domain_event_outbox
     WHERE tenant_id = $1 AND event->>'name' = 'payment.paid'
       AND event->'payload'->>'intentId' = $2`,
    [w.tenant.tenantId, intentId],
  );
  const event = eventEnvelopeSchema.parse(rows[0]!.event);
  return withTenant(db, context, (tx) =>
    deliverQrOrderPaymentEvent(context, event, event.id, tx),
  );
}

/** A paid pay-first order kopi + teh + roti with the live promo applied. */
async function paidPromoOrder(
  expected: { discount_idr: number; total_idr: number } = {
    discount_idr: 18_000,
    total_idr: ORDER_TOTAL,
  },
) {
  const guest = await w.seat();
  let version = 0;
  for (const menuItemId of [w.ids.kopi, w.ids.teh, w.ids.roti]) {
    const added = await w
      .as(guest)
      .add({ menuItemId, quantity: 1, expectedCartVersion: version });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    version = added.body.data.cart.version as number;
  }
  const placed = await w.as(guest).checkout({
    expectedCartVersion: version,
    idempotencyKey: randomUUID(),
  });
  expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  const order = placed.body.data.order as {
    id: string;
    items: { id: string; menuItemId: string }[];
  };
  const { rows } = await owner.query<{
    subtotal_idr: number;
    discount_idr: number;
    total_idr: number;
  }>(
    `SELECT subtotal_idr::int, discount_idr::int, total_idr::int
       FROM orders WHERE tenant_id = $1 AND id = $2`,
    [w.tenant.tenantId, toUuid(order.id)],
  );
  expect(rows[0], "promo order amounts").toEqual({
    subtotal_idr: 55_000,
    ...expected,
  });
  const payment = await w.as(guest).pay({ kind: "order", orderId: order.id });
  expect(payment.status, JSON.stringify(payment.body)).toBe(201);
  expect(await payVerified(payment.body.data.id, expected.total_idr)).toBe(
    true,
  );
  const line = (menuItemId: string) =>
    order.items.find((item) => item.menuItemId === menuItemId)!;
  return {
    order,
    kopi: line(w.ids.kopi),
    roti: line(w.ids.roti),
    teh: line(w.ids.teh),
  };
}

/** Reports one line as failed and resolves it with an approved ORD-09 refund. */
async function approvedRefund(itemId: string, amountIdr: number) {
  const reported = await w.report(itemId);
  expect(reported.status, JSON.stringify(reported.body)).toBe(201);
  const issueId = reported.body.data.id as string;
  const approvalId = await w.insertApproval({
    actionType: "refund",
    objectType: "order_issue",
    objectId: issueId,
    amountIdr,
    status: "approved",
    requestedBy: w.floorStaff.userId,
  });
  const resolved = await w.staffPost(
    w.supervisor,
    `/api/order-issues/${issueId}/resolve`,
    {
      resolution: "manual_refund",
      approvalRequestId: approvalId,
      reason: REASON,
    },
  );
  expect(resolved.status).toBe(200);
  const rows = await w.outboxRows(
    "order_issue.manual_refund_approved",
    issueId,
  );
  expect(rows).toHaveLength(1);
  return { issueId, event: rows[0]!.event };
}

async function issueRefunds(issueId: string) {
  const { rows } = await owner.query<{
    id: string;
    amount_idr: number;
    status: string;
  }>(
    `SELECT id, amount_idr::int AS amount_idr, status FROM payment_refunds
      WHERE tenant_id = $1 AND order_issue_id = $2 ORDER BY created_at, id`,
    [w.tenant.tenantId, issueId],
  );
  return rows;
}

async function auditRows(issueId: string, action: string) {
  const { rows } = await owner.query<{ event: Record<string, unknown> }>(
    `SELECT event FROM audit_logs
     WHERE tenant_id = $1 AND event->>'action' = $2 AND event->>'objectId' = $3`,
    [w.tenant.tenantId, action, issueId],
  );
  return rows.map((row) => row.event);
}

async function application(orderId: string) {
  const { rows } = await owner.query<{
    status: string;
    refunded_subtotal_idr: number;
    refunded_paid_idr: number;
    total_discount_idr: number;
  }>(
    `SELECT status, refunded_subtotal_idr::int, refunded_paid_idr::int,
            total_discount_idr::int
       FROM promotion_order_applications WHERE tenant_id = $1 AND order_id = $2`,
    [w.tenant.tenantId, toUuid(orderId)],
  );
  expect(rows, "promo application").toHaveLength(1);
  return rows[0]!;
}

async function openHold(intentId: string, amountIdr: number): Promise<string> {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO refund_recon_holds
       (id, tenant_id, payment_intent_id, webhook_event_id, amount_idr, reason)
     VALUES ($1, $2, $3, $4, $5, 'provider_refund_unmatched')`,
    [id, w.tenant.tenantId, intentId, randomUUID(), amountIdr],
  );
  return id;
}

async function intentOf(orderId: string): Promise<string> {
  const { rows } = await owner.query<{ payment_intent_id: string }>(
    "SELECT payment_intent_id FROM orders WHERE tenant_id = $1 AND id = $2",
    [w.tenant.tenantId, toUuid(orderId)],
  );
  return rows[0]!.payment_intent_id;
}

describe("legend-77vru a held refund leaves the promo untouched", () => {
  it("PH-1 kopi held by a hold, teh delivered meanwhile: no promo_state_mismatch; closing the hold refunds kopi", async () => {
    const paid = await paidPromoOrder();
    const intentId = await intentOf(paid.order.id);
    const holdId = await openHold(intentId, 40_000);
    const a = await approvedRefund(paid.kopi.id, 25_000);
    const b = await approvedRefund(paid.teh.id, 12_000);

    await deliver(a.event);
    // Held: nothing filed, and the promo is exactly as at checkout.
    expect(await issueRefunds(a.issueId)).toHaveLength(0);
    expect(
      JSON.stringify(await auditRows(a.issueId, "order_issue.refund_blocked")),
    ).toContain("held_by_refund_hold");
    expect(await application(paid.order.id)).toMatchObject({
      status: "applied",
      refunded_subtotal_idr: 0,
      refunded_paid_idr: 0,
    });

    // Teh meanwhile: kopi is still kept (its recompute was undone), so the
    // answer is a plain business block, never promo_state_mismatch.
    await deliver(b.event);
    expect(
      JSON.stringify(await auditRows(b.issueId, "order_issue.refund_blocked")),
    ).not.toContain("promo_state_mismatch");

    await resolveRefundReconHold(
      contextOf(w.tenant.tenantId),
      w.approverUserId,
      { holdId },
      {
        idempotencyKey: `77vru-${randomUUID()}`,
        resolution: "not_this_intent",
        note: "Dicek di dashboard provider.",
      },
      `77vru-${randomUUID()}`,
    );
    const replays = await w.outboxRows(
      "order_issue.manual_refund_approved",
      a.issueId,
    );
    expect(replays, "the original and one replay").toHaveLength(2);
    for (const row of replays) await deliver(row.event);

    const refunds = await issueRefunds(a.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(19_425);
    const total =
      refunds.reduce((sum, row) => sum + row.amount_idr, 0) +
      (await issueRefunds(b.issueId)).reduce(
        (sum, row) => sum + row.amount_idr,
        0,
      );
    expect(total).toBeLessThanOrEqual(ORDER_TOTAL);
  });
});
