// legend-77vru (review 1234 P3-2): an open refund hold of the intent
// (`refund_recon_holds`, legend-byws7) lowers the order room. The ORD-09
// recovery refund used to be cut to that room for good: once finance closed the
// hold as `not_this_intent` the guest stayed short. Now a cut the hold causes
// is HELD: nothing is filed, the audit row says `held_by_refund_hold`, and
// closing the hold (any resolution) replays the issue's
// `order_issue.manual_refund_approved` event (a refile for a refund that failed
// `approval_expired`), which reads the room again.
//
// HC-1 hold live: nothing filed, audited once, a replayed event changes nothing.
// HC-2 hold closed not_this_intent: the replay files the full amount, once;
//      a second close (409) and a duplicate event add no refund.
// HC-3 hold of this intent (counted): the refund follows the room as it is.
// HC-4 refile short only by the hold: held, not a final failure; closing the
//      hold files it again. A final failure with a hold still opens the line
//      for a new report, which is refunded in full once the hold is closed.
// HC-5 never more than paid: every order of closes and replays totals <= paid.
// HC-6 a hold that does not cut (room is enough) files at once.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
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
import type { EventEnvelope } from "@starter/shared/events";
import { db } from "../db/index.ts";
import { paymentRefunds } from "../db/schema/payment-admin.ts";
import { withTenant } from "../db/tenant.ts";
import {
  deliverOrderRecoveryRefundEvent,
  refileRecoveryRefundAfterFailure,
} from "../services/order-recovery-refund.ts";
import { HOLD_TRANSACTION_CONFLICT_REASON } from "../services/refund-hold-reasons.ts";
import { recordProviderRefundInTx } from "../services/payment-provider-partial-refund.ts";
import {
  closeFirstPassHoldCoveredByFact,
  closeUnmatchedHoldOfMatchedRefund,
} from "../services/payment-webhook.service.ts";
import { paymentIntents } from "../db/schema/index.ts";
import { resolveRefundReconHold } from "../services/refund-recon-hold.service.ts";
import { settleRefundFromChain } from "../services/payment-refund.service.ts";
import {
  CART_TOTAL,
  PRICES,
  createWorld,
  type World,
} from "./order-recovery-helpers.ts";
import { owner } from "./floor-test-helpers.ts";

let w: World;
let financeUserId = "";

const REASON = "Pelanggan menolak ganti menu dan voucher";
const ROTI_WANTED = 20_790;
/** Leaves 10.090 of the 90.090 paid: under ROTI_WANTED, so the hold cuts. */
const BIG_HOLD = 80_000;
/** Leaves 80.090: over ROTI_WANTED, so the hold does not cut. */
const SMALL_HOLD = 10_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const toUuid = (id: string) => (UUID.test(id) ? id : ulidToUuid(id));

function tenantScope(tenantId: string): ScopedTenantContext {
  return establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(tenantId),
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );
}

beforeAll(async () => {
  w = await createWorld();
  // Finance: the one who may close a refund hold (`payment.reconcile`).
  const roleId = randomUUID();
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
     VALUES ($1, $2, 'Finance Uji 77vru', false, NULL, $3, false, '["tenant"]')`,
    [roleId, w.tenant.tenantId, JSON.stringify(["payment.reconcile"])],
  );
  financeUserId = w.approverUserId;
  await owner.query(
    `INSERT INTO role_assignments
       (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 minute', $2)`,
    [w.tenant.tenantId, financeUserId, roleId],
  );
  // The payout of a recovery refund needs an approval chain (it can expire).
  await owner.query(
    `INSERT INTO approval_policies (tenant_id, action_type, threshold_idr, approver_role_id, levels)
     VALUES ($1, 'refund', 0, $2, 1)`,
    [w.tenant.tenantId, w.ids.supervisorRole],
  );
}, 120_000);

afterAll(async () => {
  await w.teardown();
});

async function deliver(event: EventEnvelope) {
  const context = tenantScope(w.tenant.tenantId);
  return withTenant(db, context, (tx) =>
    deliverOrderRecoveryRefundEvent(context, event, tx),
  );
}

type Approved = { issueId: string; event: EventEnvelope };

async function approvedRefund(
  itemId: string,
  lineTotalIdr: number,
): Promise<Approved> {
  const reported = await w.report(itemId);
  expect(reported.status).toBe(201);
  const issueId = reported.body.data.id as string;
  const approvalId = await w.insertApproval({
    actionType: "refund",
    objectType: "order_issue",
    objectId: issueId,
    amountIdr: lineTotalIdr,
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

async function paidRoti() {
  const paid = await w.paidOrder();
  const approved = await approvedRefund(paid.roti.id, PRICES.roti);
  const { rows } = await owner.query<{ payment_intent_id: string }>(
    "SELECT payment_intent_id FROM orders WHERE tenant_id = $1 AND id = $2",
    [w.tenant.tenantId, toUuid(paid.order.id)],
  );
  return { ...paid, ...approved, intentId: rows[0]!.payment_intent_id };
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

async function closeHold(
  holdId: string,
  resolution: "not_this_intent" | "counted_against_intent" = "not_this_intent",
  providerRefundId?: string,
) {
  return resolveRefundReconHold(
    tenantScope(w.tenant.tenantId),
    financeUserId,
    { holdId },
    {
      idempotencyKey: `77vru-${randomUUID()}`,
      resolution,
      note: "Dicek di dashboard provider.",
      ...(providerRefundId === undefined ? {} : { providerRefundId }),
    },
    `77vru-${randomUUID()}`,
  );
}

type RefundRow = { id: string; amount_idr: number; status: string };
async function issueRefunds(issueId: string): Promise<RefundRow[]> {
  const { rows } = await owner.query<RefundRow>(
    `SELECT id, amount_idr::int AS amount_idr, status
       FROM payment_refunds WHERE tenant_id = $1 AND order_issue_id = $2
      ORDER BY created_at, id`,
    [w.tenant.tenantId, issueId],
  );
  return rows;
}

async function auditCount(issueId: string, action: string, reason?: string) {
  const { rows } = await owner.query<{ n: string }>(
    `SELECT count(*) AS n FROM audit_logs
      WHERE tenant_id = $1 AND event->>'action' = $2 AND event->>'objectId' = $3
        AND ($4::text IS NULL
             OR event->'maskedChanges'->'after'->>'blockedReason' = $4)`,
    [w.tenant.tenantId, action, issueId, reason ?? null],
  );
  return Number(rows[0]!.n);
}

const HELD = "held_by_refund_hold";

/** The replayed events of an issue (every `manual_refund_approved` after the first). */
async function eventsOf(issueId: string) {
  return w.outboxRows("order_issue.manual_refund_approved", issueId);
}

/** Delivers every event of the issue, as the worker does after a hold closes. */
async function deliverAll(issueId: string) {
  for (const row of await eventsOf(issueId)) await deliver(row.event);
}

async function rejectedAtOf(issueId: string): Promise<Date | null> {
  const { rows } = await owner.query<{ refund_rejected_at: Date | null }>(
    "SELECT refund_rejected_at FROM order_issues WHERE tenant_id = $1 AND id = $2",
    [w.tenant.tenantId, issueId],
  );
  return rows[0]!.refund_rejected_at;
}

describe("legend-77vru a hold-caused cut of an ORD-09 refund is held, not filed", () => {
  it("HC-1 hold live: nothing is filed, audited once, a replayed event changes nothing", async () => {
    const made = await paidRoti();
    await openHold(made.intentId, BIG_HOLD);

    await deliver(made.event);
    await deliver(made.event);

    expect(await issueRefunds(made.issueId)).toHaveLength(0);
    expect(
      await auditCount(made.issueId, "order_issue.refund_blocked", HELD),
    ).toBe(1);
    expect(await auditCount(made.issueId, "order_issue.refund_shortfall")).toBe(
      0,
    );
  });

  it("HC-2 hold closed as not_this_intent: the full amount is refunded once", async () => {
    const made = await paidRoti();
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await deliver(made.event);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);

    await closeHold(holdId, "not_this_intent");

    const events = await eventsOf(made.issueId);
    expect(events, "the original and one replay").toHaveLength(2);
    expect(events[1]!.event.id).not.toBe(events[0]!.event.id);
    await deliverAll(made.issueId);
    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(ROTI_WANTED);

    // A duplicate event and a second close add nothing.
    await deliverAll(made.issueId);
    await deliver(made.event);
    await expect(closeHold(holdId, "not_this_intent")).rejects.toThrow();
    expect(await eventsOf(made.issueId)).toHaveLength(2);
    expect(await issueRefunds(made.issueId)).toHaveLength(1);
  });

  it("HC-3 hold of this intent (counted): the refund follows the room as cut", async () => {
    const made = await paidRoti();
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await deliver(made.event);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);

    await closeHold(holdId, "counted_against_intent", `PRF-${randomUUID()}`);
    await deliverAll(made.issueId);

    // The provider's refund of BIG_HOLD is counted: only what is left is ours.
    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(CART_TOTAL - BIG_HOLD);
    expect(await auditCount(made.issueId, "order_issue.refund_shortfall")).toBe(
      1,
    );
  });

  it("HC-4a refile short only by the hold: held (not a final failure); closing it files again", async () => {
    const made = await paidRoti();
    await deliver(made.event);
    const [first] = await issueRefunds(made.issueId);
    expect(first!.amount_idr).toBe(ROTI_WANTED);
    const holdId = await openHold(made.intentId, BIG_HOLD);

    // The approval chain expired: the refile finds the room held by the hold.
    await owner.query(
      "UPDATE approval_requests SET status = 'expired' WHERE tenant_id = $1 AND object_type = 'payment_refund' AND object_id = $2",
      [w.tenant.tenantId, first!.id],
    );
    const settled = await settleRefundFromChain(
      tenantScope(w.tenant.tenantId),
      first!.id,
    );
    expect(settled.status).toBe("failed");
    expect(settled.failureReason).toBe("approval_expired");

    expect(await issueRefunds(made.issueId)).toHaveLength(1);
    expect(await rejectedAtOf(made.issueId)).toBeNull();
    expect(
      await auditCount(made.issueId, "order_issue.refund_refile_blocked", HELD),
    ).toBe(1);

    await closeHold(holdId, "not_this_intent");

    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(2);
    expect(refunds[1]!.status).not.toBe("failed");
    expect(refunds[1]!.amount_idr).toBe(ROTI_WANTED);
    expect(await auditCount(made.issueId, "order_issue.refund_refiled")).toBe(
      1,
    );
  });

  it("HC-4b final failure with a hold open: the line is reported again and refunded in full once the hold closes", async () => {
    const made = await paidRoti();
    await deliver(made.event);
    const [first] = await issueRefunds(made.issueId);
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await owner.query(
      `UPDATE payment_refunds SET status = 'failed', failure_reason = 'provider_declined', decided_at = now()
        WHERE tenant_id = $1 AND id = $2`,
      [w.tenant.tenantId, first!.id],
    );
    const context = tenantScope(w.tenant.tenantId);
    await withTenant(db, context, async (tx) => {
      const [row] = await tx
        .select()
        .from(paymentRefunds)
        .where(
          and(
            eq(paymentRefunds.tenantId, context.tenant.tenantId),
            eq(paymentRefunds.id, first!.id),
          ),
        );
      await refileRecoveryRefundAfterFailure(tx, context, row!, new Date());
    });
    expect(await rejectedAtOf(made.issueId)).not.toBeNull();

    await closeHold(holdId, "not_this_intent");

    // Nothing was held for this issue: no replay. A new report is refunded fully.
    expect(await eventsOf(made.issueId)).toHaveLength(1);
    const again = await approvedRefund(made.roti.id, PRICES.roti);
    await deliver(again.event);
    const refunds = await issueRefunds(again.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(ROTI_WANTED);
  });

  it("HC-5 never more than paid, whatever the order of closes and replays", async () => {
    const made = await paidRoti();
    const first = await openHold(made.intentId, BIG_HOLD);
    const second = await openHold(made.intentId, 5_000);
    await deliver(made.event);

    await closeHold(first, "not_this_intent");
    await deliverAll(made.issueId);
    // The second hold still takes 5.000 off the room of 90.090: it fits.
    await closeHold(second, "not_this_intent");
    await deliverAll(made.issueId);
    await deliverAll(made.issueId);

    const refunds = await issueRefunds(made.issueId);
    expect(refunds.filter((row) => row.status !== "failed")).toHaveLength(1);
    const total = refunds.reduce((sum, row) => sum + row.amount_idr, 0);
    expect(total).toBeLessThanOrEqual(CART_TOTAL);
    expect(total).toBe(ROTI_WANTED);
  });

  it("HC-6 a hold that leaves enough room does not hold the refund", async () => {
    const made = await paidRoti();
    await openHold(made.intentId, SMALL_HOLD);

    await deliver(made.event);

    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(ROTI_WANTED);
    expect(
      await auditCount(made.issueId, "order_issue.refund_blocked", HELD),
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The closes the system makes by itself (review K): a hold nobody resolves by
// hand must not leave the refund held for good.
// ---------------------------------------------------------------------------

async function evidenceRefOf(intentId: string): Promise<string> {
  const { rows } = await owner.query<{ provider_ref: string }>(
    `SELECT provider_ref FROM payment_evidence
      WHERE tenant_id = $1 AND payment_intent_id = $2 LIMIT 1`,
    [w.tenant.tenantId, intentId],
  );
  return rows[0]!.provider_ref;
}

async function holdRow(holdId: string) {
  const { rows } = await owner.query<{
    resolved_at: Date | null;
    resolution: string | null;
  }>(
    "SELECT resolved_at, resolution FROM refund_recon_holds WHERE tenant_id = $1 AND id = $2",
    [w.tenant.tenantId, holdId],
  );
  return rows[0]!;
}

/** The key a live-own hold of (intent, transaction, refund id) is filed under. */
function liveOwnKey(intentId: string, paymentRef: string, refundId: string) {
  const hex = createHash("sha256")
    .update(
      `refund_recon_hold.live_own\0${w.tenant.tenantId}\0${intentId.toLowerCase()}\0${paymentRef}\0${refundId}`,
    )
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function insertHold(input: {
  intentId: string;
  amountIdr: number;
  reason: string;
  webhookEventId: string;
  providerRefundId: string;
  paymentRef: string;
}): Promise<string> {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO refund_recon_holds
       (id, tenant_id, payment_intent_id, webhook_event_id, provider_refund_id,
        provider_refund_id_kind, provider_payment_ref, amount_idr, reason)
     VALUES ($1, $2, $3, $4, $5, 'provider', $6, $7, $8)`,
    [
      id,
      w.tenant.tenantId,
      input.intentId,
      input.webhookEventId,
      input.providerRefundId,
      input.paymentRef,
      input.amountIdr,
      input.reason,
    ],
  );
  return id;
}

async function insertFact(input: {
  intentId: string;
  amountIdr: number;
  providerRefundId: string;
  paymentRef: string;
}) {
  await owner.query(
    `INSERT INTO payment_provider_refunds
       (tenant_id, outlet_id, payment_intent_id, evidence_id, provider, provider_refund_id,
        refund_id_kind, provider_payment_ref, amount_idr, source)
     VALUES ($1, $2, $3, NULL, 'doit', $4, 'provider', $5, $6, 'payment_webhook')`,
    [
      w.tenant.tenantId,
      w.tenant.outletId,
      input.intentId,
      input.providerRefundId,
      input.paymentRef,
      input.amountIdr,
    ],
  );
}

/** What the provider told us, recorded as the webhook does (closes a live-own hold it covers). */
async function recordProviderFact(
  intentId: string,
  providerRefundId: string,
  paymentRef: string,
  amountIdr: number,
) {
  const context = tenantScope(w.tenant.tenantId);
  return withTenant(db, context, async (tx) => {
    await tx
      .select({ id: paymentIntents.id })
      .from(paymentIntents)
      .where(
        and(
          eq(paymentIntents.tenantId, context.tenant.tenantId),
          eq(paymentIntents.id, intentId),
        ),
      )
      .for("update");
    return recordProviderRefundInTx(
      tx,
      context,
      {
        provider: "doit",
        providerRefundId,
        refundIdKind: "provider",
        providerPaymentRef: paymentRef,
        amountIdr,
        source: "payment_webhook",
        expectedIntentId: intentId,
        force: true,
        quiet: true,
      },
      new Date(),
    );
  });
}

describe("legend-77vru holds the system closes by itself replay the held refund", () => {
  it("HC-7 live-own hold closed by the provider fact: the held refund is filed, once, within what is left", async () => {
    const made = await paidRoti();
    const paymentRef = await evidenceRefOf(made.intentId);
    const refundId = `PRF-${randomBytes(4).toString("hex")}`;
    const holdId = await insertHold({
      intentId: made.intentId,
      amountIdr: BIG_HOLD,
      reason:
        "Refund penyedia dibukukan dengan menghitung refund kami yang belum final (REFUND_LIVE_OWN)",
      webhookEventId: liveOwnKey(made.intentId, paymentRef, refundId),
      providerRefundId: refundId,
      paymentRef,
    });
    await deliver(made.event);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);

    const outcome = await recordProviderFact(
      made.intentId,
      refundId,
      paymentRef,
      BIG_HOLD,
    );

    expect(outcome.status).toBe("recorded");
    expect((await holdRow(holdId)).resolution).toBe("counted_against_intent");
    await deliverAll(made.issueId);
    await deliverAll(made.issueId);
    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    // The provider's refund is counted: only what is left of the payment is ours.
    expect(refunds[0]!.amount_idr).toBe(CART_TOTAL - BIG_HOLD);
  });

  it("HC-8 conflict hold covered by its fact (automatic): the held refund is filed within what is left", async () => {
    const made = await paidRoti();
    const paymentRef = await evidenceRefOf(made.intentId);
    const refundId = `PRF-${randomBytes(4).toString("hex")}`;
    const holdId = await insertHold({
      intentId: made.intentId,
      amountIdr: BIG_HOLD,
      reason: HOLD_TRANSACTION_CONFLICT_REASON,
      webhookEventId: randomUUID(),
      providerRefundId: refundId,
      paymentRef,
    });
    await deliver(made.event);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);
    await insertFact({
      intentId: made.intentId,
      amountIdr: BIG_HOLD,
      providerRefundId: refundId,
      paymentRef,
    });

    await closeFirstPassHoldCoveredByFact(
      tenantScope(w.tenant.tenantId),
      { id: randomUUID() } as never,
      { refundId, paymentId: paymentRef },
      new Date(),
    );

    expect((await holdRow(holdId)).resolution).toBe("counted_against_intent");
    await deliverAll(made.issueId);
    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(CART_TOTAL - BIG_HOLD);
  });

  it("HC-9 conflict hold closed as not this intent (our own refund counts it): the held refund is filed in full", async () => {
    const made = await paidRoti();
    const paymentRef = await evidenceRefOf(made.intentId);
    const eventId = randomUUID();
    const holdId = await insertHold({
      intentId: made.intentId,
      amountIdr: BIG_HOLD,
      reason: HOLD_TRANSACTION_CONFLICT_REASON,
      webhookEventId: eventId,
      providerRefundId: `PRF-${randomBytes(4).toString("hex")}`,
      paymentRef,
    });
    await deliver(made.event);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);
    const context = tenantScope(w.tenant.tenantId);
    const [intent] = await withTenant(db, context, (tx) =>
      tx
        .select()
        .from(paymentIntents)
        .where(
          and(
            eq(paymentIntents.tenantId, context.tenant.tenantId),
            eq(paymentIntents.id, made.intentId),
          ),
        ),
    );

    await closeUnmatchedHoldOfMatchedRefund(
      context,
      { id: eventId } as never,
      { amountIdr: BIG_HOLD },
      intent!,
      null,
      paymentRef,
      new Date(),
    );

    expect((await holdRow(holdId)).resolution).toBe("not_this_intent");
    await deliverAll(made.issueId);
    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(ROTI_WANTED);
  });

  it("HC-10 swap-charge intent: its live-own hold closed by the fact keeps the refund held while the order's hold is open, then files in full", async () => {
    const made = await paidRoti();
    const { rows: orderRows } = await owner.query<{ outlet_id: string }>(
      "SELECT outlet_id FROM orders WHERE tenant_id = $1 AND id = $2",
      [w.tenant.tenantId, toUuid(made.order.id)],
    );
    const outletId = orderRows[0]!.outlet_id;
    const CHARGE_IDR = 11_550;
    const linkId = randomUUID();
    const chargeIntentId = randomUUID();
    const chargeRef = `CHG-${randomBytes(6).toString("hex")}`;
    await owner.query(
      `INSERT INTO payment_links
         (id, tenant_id, outlet_id, token_hash, reference, subtotal_idr, total_idr, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6, '77vru-test')`,
      [
        linkId,
        w.tenant.tenantId,
        outletId,
        randomUUID().replaceAll("-", "").padEnd(64, "0"),
        `C77-${linkId.slice(0, 8)}`,
        CHARGE_IDR,
      ],
    );
    await owner.query(
      `INSERT INTO payment_intents
         (id, tenant_id, outlet_id, payment_link_id, method, provider, amount_idr,
          idempotency_key, status, instructions, expires_at, paid_at, provider_ref)
       VALUES ($1, $2, $3, $4, 'qris', 'doit', $5, $6, 'paid',
               '{"method":"qris","qrPayload":"00020101021226CHG","issuer":null}',
               now() + interval '1 hour', now(), $7)`,
      [
        chargeIntentId,
        w.tenant.tenantId,
        outletId,
        linkId,
        CHARGE_IDR,
        `c77-${chargeIntentId}`,
        chargeRef,
      ],
    );
    await owner.query(
      `INSERT INTO payment_evidence
         (tenant_id, outlet_id, payment_intent_id, provider, provider_ref, method,
          source, amount_idr, received_at)
       VALUES ($1, $2, $3, 'doit', $4, 'qris', 'verified_webhook', $5, now())`,
      [w.tenant.tenantId, outletId, chargeIntentId, chargeRef, CHARGE_IDR],
    );
    await owner.query(
      `INSERT INTO order_issue_charges
         (tenant_id, outlet_id, order_issue_id, order_id, route, status, difference_idr,
          gross_sales_idr, service_charge_idr, pbjt_idr, amount_idr, payment_intent_id, paid_at)
       VALUES ($1, $2, $3, $4, 'qr_link', 'paid', 10000, 10000, 500, 1050, $5, $6, now())`,
      [
        w.tenant.tenantId,
        outletId,
        made.issueId,
        toUuid(made.order.id),
        CHARGE_IDR,
        chargeIntentId,
      ],
    );
    // The order's payment held for 70.000 and the charge's payment for all 11.550:
    // 20.090 + 0 left, under the 20.790 wanted.
    const orderHold = await openHold(made.intentId, 70_000);
    const refundId = `PRF-${randomBytes(4).toString("hex")}`;
    const chargeHold = await insertHold({
      intentId: chargeIntentId,
      amountIdr: CHARGE_IDR,
      reason:
        "Refund penyedia dibukukan dengan menghitung refund kami yang belum final (REFUND_LIVE_OWN)",
      webhookEventId: liveOwnKey(chargeIntentId, chargeRef, refundId),
      providerRefundId: refundId,
      paymentRef: chargeRef,
    });
    await deliver(made.event);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);
    expect(
      await auditCount(made.issueId, "order_issue.refund_blocked", HELD),
    ).toBe(1);

    await recordProviderFact(chargeIntentId, refundId, chargeRef, CHARGE_IDR);
    expect((await holdRow(chargeHold)).resolution).toBe(
      "counted_against_intent",
    );
    // The order's own hold is still open: still held, nothing filed.
    await deliverAll(made.issueId);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);

    await closeHold(orderHold, "not_this_intent");
    await deliverAll(made.issueId);

    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(ROTI_WANTED);
  });

  /**
   * Makes every replay of this tenant throw: a trigger refuses the replayed
   * event (the outbox is immutable, so the stored one cannot be broken).
   */
  async function replayThrows<T>(run: () => Promise<T>): Promise<T> {
    const name = `t77vru_${w.tenant.tenantId.replaceAll("-", "").slice(0, 12)}`;
    await owner.query(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'forced replay failure'; END $$`,
    );
    await owner.query(
      `CREATE TRIGGER ${name} BEFORE INSERT ON domain_event_outbox
         FOR EACH ROW WHEN (NEW.tenant_id = '${w.tenant.tenantId}'
           AND NEW.event->>'idempotencyKey' LIKE '%:hold:%')
         EXECUTE FUNCTION ${name}()`,
    );
    try {
      return await run();
    } finally {
      await owner.query(`DROP TRIGGER ${name} ON domain_event_outbox`);
      await owner.query(`DROP FUNCTION ${name}()`);
    }
  }

  it("HC-11 a replay that throws on a live-own close: the provider fact is recorded, the hold closed, the failure audited once, nothing is refunded", async () => {
    const made = await paidRoti();
    const paymentRef = await evidenceRefOf(made.intentId);
    const refundId = `PRF-${randomBytes(4).toString("hex")}`;
    const holdId = await insertHold({
      intentId: made.intentId,
      amountIdr: BIG_HOLD,
      reason:
        "Refund penyedia dibukukan dengan menghitung refund kami yang belum final (REFUND_LIVE_OWN)",
      webhookEventId: liveOwnKey(made.intentId, paymentRef, refundId),
      providerRefundId: refundId,
      paymentRef,
    });
    await deliver(made.event);
    const outcome = await replayThrows(() =>
      recordProviderFact(made.intentId, refundId, paymentRef, BIG_HOLD),
    );

    expect(outcome.status).toBe("recorded");
    expect((await holdRow(holdId)).resolution).toBe("counted_against_intent");
    const { rows: facts } = await owner.query(
      `SELECT 1 FROM payment_provider_refunds
        WHERE tenant_id = $1 AND payment_intent_id = $2 AND provider_refund_id = $3`,
      [w.tenant.tenantId, made.intentId, refundId],
    );
    expect(facts).toHaveLength(1);
    expect(
      await auditCount(made.issueId, "order_issue.held_replay_failed"),
    ).toBe(1);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);
  });

  it("HC-12 a replay that throws on a webhook close: the hold is closed, the call does not throw, the failure is audited, nothing is refunded", async () => {
    const made = await paidRoti();
    const paymentRef = await evidenceRefOf(made.intentId);
    const refundId = `PRF-${randomBytes(4).toString("hex")}`;
    const holdId = await insertHold({
      intentId: made.intentId,
      amountIdr: BIG_HOLD,
      reason: HOLD_TRANSACTION_CONFLICT_REASON,
      webhookEventId: randomUUID(),
      providerRefundId: refundId,
      paymentRef,
    });
    await deliver(made.event);
    await insertFact({
      intentId: made.intentId,
      amountIdr: BIG_HOLD,
      providerRefundId: refundId,
      paymentRef,
    });
    await replayThrows(() =>
      closeFirstPassHoldCoveredByFact(
        tenantScope(w.tenant.tenantId),
        { id: randomUUID() } as never,
        { refundId, paymentId: paymentRef },
        new Date(),
      ),
    );

    expect((await holdRow(holdId)).resolution).toBe("counted_against_intent");
    expect(
      await auditCount(made.issueId, "order_issue.held_replay_failed"),
    ).toBe(1);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);
  });

  it("HC-13 the replay and its audit row both fail: the provider fact is recorded and the hold closed all the same", async () => {
    const made = await paidRoti();
    const paymentRef = await evidenceRefOf(made.intentId);
    const refundId = `PRF-${randomBytes(4).toString("hex")}`;
    const holdId = await insertHold({
      intentId: made.intentId,
      amountIdr: BIG_HOLD,
      reason:
        "Refund penyedia dibukukan dengan menghitung refund kami yang belum final (REFUND_LIVE_OWN)",
      webhookEventId: liveOwnKey(made.intentId, paymentRef, refundId),
      providerRefundId: refundId,
      paymentRef,
    });
    await deliver(made.event);
    const name = `t77vrua_${w.tenant.tenantId.replaceAll("-", "").slice(0, 12)}`;
    await owner.query(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'forced audit failure'; END $$`,
    );
    await owner.query(
      `CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs
         FOR EACH ROW WHEN (NEW.tenant_id = '${w.tenant.tenantId}'
           AND NEW.event->>'action' = 'order_issue.held_replay_failed')
         EXECUTE FUNCTION ${name}()`,
    );
    let outcome;
    try {
      outcome = await replayThrows(() =>
        recordProviderFact(made.intentId, refundId, paymentRef, BIG_HOLD),
      );
    } finally {
      await owner.query(`DROP TRIGGER ${name} ON audit_logs`);
      await owner.query(`DROP FUNCTION ${name}()`);
    }

    expect(outcome.status).toBe("recorded");
    expect((await holdRow(holdId)).resolution).toBe("counted_against_intent");
    expect(
      await auditCount(made.issueId, "order_issue.held_replay_failed"),
    ).toBe(0);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);
  });
});
