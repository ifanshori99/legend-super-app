// WS-05 refunds. All reservations and audit records share the tenant transaction.
import { AccessError } from "@starter/shared/access";
import {
  createUlid,
  decodeCursor,
  encodeCursor,
  type ScopedTenantContext,
} from "@starter/shared/core";
import * as contract from "@starter/shared/payment/admin";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";
import { db } from "../db/index.ts";
import {
  approvalRequests,
  orders,
  outlets,
  paymentIntents,
  paymentLinks,
  paymentRefunds,
  user,
} from "../db/schema/index.ts";
import { withTenant } from "../db/tenant.ts";
import { HttpError } from "../lib/http-error.ts";
import { assertDepositReturnNotReversed } from "./payment-refund-deposit-return.ts";
import { guestFeeBillSql } from "./payment-net-allocated-sql.ts";
import { providerRefundedForeignIdrSql } from "./payment-provider-refunded-foreign-sql.ts";
import { assertNotProviderRefunded } from "./payment-provider-refunded-guard.ts";
import { recordAudit } from "./core-audit.ts";
import { idempotentPaymentAdminWrite } from "./payment-admin-idempotency.ts";
import {
  approveRefund as approveRefundWithPayout,
  openRefundChainAtRequest,
} from "./payment-refund.service.ts";
import { failedRefundHoldsOrderSql } from "./payment-refund-failed-open.ts";
import { parkedEdgeRefundHoldOfIntent } from "./payment-refund-edge-history.ts";
import { netPosTendersOfIntentSql } from "./pos-intent-attribution.ts";
import { depositInUseOfIntent } from "./reservation-deposit-credit.ts";
import { wfcPassInUseOfIntent, wfcPassRefundRoom } from "./wfc-refund-hold.ts";
import {
  appendPaymentEvent,
  assertPaymentPermission,
} from "./payment-support.ts";
import type { Tx } from "./permission-resolver.ts";

export const missing = () =>
  new HttpError(404, "NOT_FOUND", "Payment or refund not found.");
export const conflict = (message: string) =>
  new HttpError(409, "CONFLICT", message);
/** legend-riqu: the intent's money is still held by a captured POS tender. */
export const posSaleInUseRefused = (refundableIdr: bigint) =>
  new HttpError(
    409,
    "REFUND_INTENT_IN_POS_SALE",
    `Payment still pays a POS sale; refund that sale at the POS first. At most ${refundableIdr} IDR can be refunded now.`,
  );

/** legend-xtzpb: the intent's money is still held by a fired QR pay-first sale. */
export const qrSaleInUseRefused = (refundableIdr: bigint) =>
  new HttpError(
    409,
    "REFUND_INTENT_IN_QR_SALE",
    `Payment still pays a fired QR order, so that money cannot be refunded here. At most ${refundableIdr} IDR can be refunded now.`,
  );

export type Intent = typeof paymentIntents.$inferSelect;
export type Refund = typeof paymentRefunds.$inferSelect;
/** A sale's payment is refunded by the module that owns the document (order.refunded). */
export const hasSourceDocument = (
  intent: Pick<Intent, "orderId" | "accessTicketId" | "subscriptionInvoiceId">,
) =>
  intent.orderId !== null ||
  intent.accessTicketId !== null ||
  intent.subscriptionInvoiceId !== null;
// Evidence and fund rows are written under the intent lock by settlement.
// Compute in PostgreSQL numeric and bigint to avoid rounding aggregate sums.
// legend-e7zj: `cap` excludes the reservation DP a seated table session's
// orders already applied, so a refund never pays back DP a sale used. Writers
// hold the intent row lock and take the DP lock (`lockDeposit`, default);
// a read-only listing passes false and gets an unlocked estimate.
// legend-fsl5: `cap` also excludes the DP a cancelled or no-show reservation
// forfeited to the outlet, so a refund never pays back kept money.
export async function refundableBalance(
  tx: Tx,
  intent: Intent,
  {
    lockDeposit = true,
    netCreditProviderCut = false,
  }: { lockDeposit?: boolean; netCreditProviderCut?: boolean } = {},
) {
  const result = await tx.execute(sql`
    SELECT
      (SELECT coalesce(sum(amount_idr), 0) FROM payment_evidence
       WHERE tenant_id = ${intent.tenantId} AND payment_intent_id = ${intent.id}::uuid)::text AS received,
      (SELECT coalesce(sum(amount_idr), 0) FROM payment_unallocated_funds
       WHERE tenant_id = ${intent.tenantId} AND payment_intent_id = ${intent.id}::uuid)::text AS unallocated,
      (SELECT coalesce(sum(amount_idr), 0) FROM payment_refunds
       WHERE tenant_id = ${intent.tenantId} AND payment_intent_id = ${intent.id}::uuid
         AND status <> 'failed' AND unallocated_fund_id IS NULL)::text AS reserved,
      (SELECT coalesce(sum(deposit_forfeited_idr), 0) FROM reservations
       WHERE tenant_id = ${intent.tenantId} AND deposit_payment_id = ${intent.id}::uuid
         AND status IN ('cancelled', 'no_show'))::text AS forfeited,
      (SELECT count(*) FROM payment_evidence
       WHERE tenant_id = ${intent.tenantId} AND payment_intent_id = ${intent.id}::uuid
         AND amount_idr >= ${String(intent.chargedIdr)}::numeric)::text AS fee_payments,
      ${providerRefundedForeignIdrSql(sql`${intent.tenantId}`, sql`${intent.id}::uuid`)}::text AS provider_refunded
  `);
  const row = result.rows[0]!;
  // 1272 fee second opinion P2-1: the guest fee is never bill money; it comes
  // off once per payment at or above the charged amount (each withheld it; a
  // code paid late parked the bill, so received - unallocated - fees is 0
  // there), then the bill caps it below (re-review P3-b).
  const allocated =
    BigInt(String(row.received)) -
    BigInt(String(row.unallocated)) -
    BigInt(intent.guestFeeIdr) * BigInt(String(row.fee_payments));
  const gross =
    allocated < 0n
      ? 0n
      : allocated > BigInt(intent.amountIdr)
        ? BigInt(intent.amountIdr)
        : allocated;
  // legend-30hfs (967): money the provider itself refunded (not the echo of a
  // refund of ours) is no longer ours to refund or pay out again.
  const providerRefunded = BigInt(String(row.provider_refunded));
  const paid = gross > providerRefunded ? gross - providerRefunded : 0n;
  const reserved = BigInt(String(row.reserved));
  const depositInUse = await depositInUseOfIntent(
    tx,
    intent.tenantId,
    intent.id,
    { lock: lockDeposit, netCreditProviderCut },
  );
  const forfeited = BigInt(String(row.forfeited));
  const posSaleInUse = await posSaleInUseOfIntent(
    tx,
    intent.tenantId,
    intent.id,
  );
  const qrSaleInUse = await qrSaleInUseOfIntent(tx, intent.tenantId, intent.id);
  const chargeInUse = await chargeInUseOfIntent(tx, intent.tenantId, intent.id);
  // Brief 1270 W3: a WFC pass that holds or used its seat keeps its money.
  const wfcPassInUse = await wfcPassInUseOfIntent(
    tx,
    intent.tenantId,
    intent.id,
  );
  // Brief 1244 r2: a legacy edge refund parked for the order already paid the
  // guest from the drawer. Unreadable history holds the whole cap.
  const parkedEdge = await parkedEdgeRefundHoldOfIntent(tx, {
    tenantId: intent.tenantId,
    intentId: intent.id,
    orderId: intent.orderId,
  });
  const held =
    depositInUse +
    forfeited +
    posSaleInUse +
    qrSaleInUse +
    chargeInUse +
    wfcPassInUse +
    (parkedEdge ?? paid);
  const baseCap = paid > held ? paid - held : 0n;
  // legend-e20gv: money finance already paid the guest by transfer for a POS
  // refund part of this intent (an approved manual close) is no longer ours to
  // refund again. It takes the room the intent still has; it never lowers the
  // cap below what refunds already reserved (their approval is not blocked).
  const manual = await tx.execute(sql`
    SELECT coalesce(sum(amount_idr), 0)::text AS amount
      FROM pos_gateway_manual_closes
     WHERE tenant_id = ${intent.tenantId}
       AND payment_intent_id = ${intent.id}::uuid
       AND status = 'approved'
  `);
  const manualClosed = BigInt(String(manual.rows[0]?.amount ?? "0"));
  const room = baseCap > reserved ? baseCap - reserved : 0n;
  const cap = baseCap - (manualClosed < room ? manualClosed : room);
  return {
    cap,
    reserved,
    paid,
    depositInUse,
    forfeited,
    posSaleInUse,
    qrSaleInUse,
    chargeInUse,
    wfcPassInUse,
    providerRefunded,
    parkedEdgeRefund: parkedEdge,
  };
}

/**
 * legend-i83ls: money of the intent a paid swap-difference charge holds. The
 * charge has its own payment link (never the order's) and is recognised as
 * revenue when paid (`order_issue.charge_paid`), so the whole amount of the
 * intent that paid it is in use: a refund would give back earned revenue. An
 * open, waived, expired or cashier charge holds nothing: a late payment on it
 * stays refundable. Same predicate as the payout guard (charges,
 * accounting-auto-journal-guards.ts intentBackedAt). Read under the intent row
 * lock the writers hold; the charge is paid under it too. A `voided` charge
 * counts like a paid one (same status set as the payout guard, chargesAt): its
 * void gave back at most what is not already out (the refund held, less what
 * went out), so the rest stays held.
 * legend-nsvu0: less what staff refunds of the charge (`order_issue.charge_refunded`
 * events, not failed) already reserved or paid back, so the refund that
 * request filed can be approved and paid; any other refund of the intent
 * still finds the charge held.
 */
async function chargeInUseOfIntent(
  tx: Tx,
  tenantId: Intent["tenantId"],
  intentId: string,
): Promise<bigint> {
  const result = await tx.execute(sql`
    SELECT coalesce(sum(greatest(c.amount_idr - gave.back, 0)), 0)::text AS amount
      FROM order_issue_charges c
     CROSS JOIN LATERAL (
       SELECT coalesce(sum(r.amount_idr), 0) AS back
         FROM payment_refunds r
        WHERE r.tenant_id = c.tenant_id
          AND r.payment_intent_id = c.payment_intent_id
          AND r.status <> 'failed'
          -- legend-9e21l: name and refundId predicates match the partial
          -- expression index domain_event_outbox_charge_refunded_idx (0475).
          AND EXISTS (
            SELECT 1 FROM domain_event_outbox o
             WHERE o.tenant_id = r.tenant_id
               AND o.event->>'name' = 'order_issue.charge_refunded'
               AND o.event->'payload'->>'refundId' = r.id::text)
     ) gave
     WHERE c.tenant_id = ${tenantId}
       AND c.payment_intent_id = ${intentId}::uuid
       AND c.status IN ('paid', 'voided')
  `);
  return BigInt(String(result.rows[0]?.amount ?? "0"));
}

/**
 * legend-riqu: money of the intent a captured POS tender still holds. Per
 * order and tender method: the captured tenders paid by the intent, less what
 * POS refunds of that order already gave back for that method (owed to the
 * guest, paid out by an intent refund). A POS refund line names a method, not
 * a tender, so it counts for the intent only when every captured tender of
 * that method on the order is paid by this intent; otherwise the intent keeps
 * the whole amount held (fail closed: no refund of money a sale may still
 * hold), unless the POS refunds returned the whole method (nothing left to
 * attribute). A voided sale (`pos_order_voids`) holds nothing: the void keeps
 * the tenders captured and the QRIS part goes back through an intent refund.
 * An `authorized` tender of an open order counts as captured: the paid
 * webhook captures it later without taking the intent lock, so a refund
 * approved in between would pay the guest for a sale that then completes. An
 * authorized tender of a completed or voided order is never captured (its
 * money goes back as a late payment refund) and holds nothing.
 * legend-060xt: an authorized tender holds every intent of its payment link
 * (a QR refresh opens a new intent on the link; the tender names the first).
 * legend-hxpd5: the SQL is shared with the payout check
 * (pos-intent-attribution.ts).
 * Read under the intent row lock the writers hold.
 */
async function posSaleInUseOfIntent(
  tx: Tx,
  tenantId: Intent["tenantId"],
  intentId: string,
): Promise<bigint> {
  const result = await tx.execute(
    netPosTendersOfIntentSql(tenantId, intentId, { kind: "held" }),
  );
  const held = BigInt(String(result.rows[0]?.amount ?? "0"));
  return held > 0n ? held : 0n;
}

/**
 * legend-xtzpb: money of the intent a QR pay-first sale took. The sale pins
 * the intent that paid it (orders.payment_intent_id) and carries no tenders;
 * it exists once the order fired (fired_at, the same transaction as its
 * order.paid) and takes total - DP. An unpaid or voided order never fired
 * and holds nothing, so a late payment on it is still refundable. Same
 * predicate as the payout guard (accounting-auto-journal-guards.ts qrSales)
 * for the pinned intent.
 * legend-nslvm: a bill split over several codes pins only the code of the
 * event that fired it;
 * every other code of the order's payment link holds the part it put toward
 * the bill (its evidence less its unallocated funds, at most the amount due).
 * A code whose money was all booked as a double payment holds nothing.
 * Read under the intent row lock the writers hold; the QR fire path takes it
 * too (qr-order-consumers.ts, legend-9vzvs).
 * legend-94q2l: a refund opened for a failed item of the order
 * (payment_refunds.order_issue_id, any status) releases its amount from the
 * pinned code's hold: per issue the largest refund counts once, so a retried
 * failed refund never releases twice. Only the pinned branch releases; the
 * other codes of the link hold their own evidence. An issue releases only
 * while it has a live refund (`status <> 'failed'`): once every refund of it
 * is `failed` (`rejected` or a final failure: `provider_declined`,
 * `cap_exceeded`, `source_document`, `refile_limit`) it releases nothing, the
 * sale holds its money again (its journal is reversed). A failure re-filed in
 * the same transaction (`approval_expired`) still has a live refund.
 */
async function qrSaleInUseOfIntent(
  tx: Tx,
  tenantId: Intent["tenantId"],
  intentId: string,
): Promise<bigint> {
  const result = await tx.execute(sql`
    SELECT coalesce(sum(
      CASE WHEN o.payment_intent_id = ${intentId}::uuid
        THEN greatest(o.total_idr - o.deposit_applied_idr - (
          SELECT coalesce(sum(per_issue.amount_idr), 0)
          FROM (
            SELECT max(pr.amount_idr) AS amount_idr
            FROM order_issues oi
            JOIN payment_refunds pr
              ON pr.tenant_id = oi.tenant_id AND pr.order_issue_id = oi.id
            WHERE oi.tenant_id = o.tenant_id AND oi.order_id = o.id
            GROUP BY oi.id
            HAVING coalesce(bool_or(pr.status <> 'failed'), false)
          ) per_issue), 0)
        ELSE least(
          o.total_idr - o.deposit_applied_idr,
          greatest(
            ${guestFeeBillSql(
              sql`o.tenant_id`,
              sql`${intentId}::uuid`,
              sql`(SELECT coalesce(sum(e.amount_idr), 0) FROM payment_evidence e
                    WHERE e.tenant_id = o.tenant_id AND e.payment_intent_id = ${intentId}::uuid)
                  - (SELECT coalesce(sum(f.amount_idr), 0) FROM payment_unallocated_funds f
                      WHERE f.tenant_id = o.tenant_id AND f.payment_intent_id = ${intentId}::uuid)`,
            )}
            - ${providerRefundedForeignIdrSql(sql`o.tenant_id`, sql`${intentId}::uuid`)},
            0))
      END), 0)::text AS amount
    FROM orders o
    WHERE o.tenant_id = ${tenantId}
      AND (o.payment_intent_id = ${intentId}::uuid
           OR o.payment_link_id = (SELECT pi.payment_link_id FROM payment_intents pi
                                    WHERE pi.tenant_id = o.tenant_id AND pi.id = ${intentId}::uuid))
      AND o.channel IN ('qr', 'facility') AND o.payment_mode = 'pay_first'
      AND o.fired_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM pos_orders sp
        WHERE sp.tenant_id = o.tenant_id AND sp.order_id = o.id)
  `);
  const held = BigInt(String(result.rows[0]?.amount ?? "0"));
  const vouchers = await orderVouchersInUseOfIntent(tx, tenantId, intentId);
  const total = held + vouchers;
  return total > 0n ? total : 0n;
}

/**
 * 1131: money an apology or CRM voucher of an order the intent pays already
 * gave, for an order `qrSaleInUseOfIntent` does not hold whole (an open bill
 * settled by the intent, any channel). The guest already got that value, so a
 * finance refund of the intent cannot pay it back again: paid - vouchers is
 * the most that stays refundable. Same voucher set as `orderGivenOf`
 * (order-given.ts): vouchers reached through `order_issues.voucher_id` or
 * `apology_vouchers`, a cancelled (voided) one left out. A live ORD-09 refund
 * is a refund of the intent already (`reserved`), so it is not held here.
 * Read-only; `createRefund` holds the order locks (1145) before the intent lock.
 * POS sales are held by `posSaleInUseOfIntent`.
 */
async function orderVouchersInUseOfIntent(
  tx: Tx,
  tenantId: Intent["tenantId"],
  intentId: string,
): Promise<bigint> {
  const result = await tx.execute(sql`
    SELECT coalesce(sum((
      SELECT coalesce(sum(v.value_idr), 0)
        FROM vouchers v
       WHERE v.tenant_id = o.tenant_id
         AND v.status <> 'cancelled'
         AND v.id IN (
               SELECT a.voucher_id
                 FROM apology_vouchers a
                WHERE a.tenant_id = o.tenant_id
                  AND (a.id IN (SELECT i.voucher_id FROM order_issues i
                                 WHERE i.tenant_id = o.tenant_id AND i.order_id = o.id
                                   AND i.voucher_id IS NOT NULL)
                       OR a.order_issue_id IN (SELECT i.id FROM order_issues i
                                                WHERE i.tenant_id = o.tenant_id AND i.order_id = o.id))
               UNION
               SELECT i.voucher_id FROM order_issues i
                WHERE i.tenant_id = o.tenant_id AND i.order_id = o.id
                  AND i.voucher_id IS NOT NULL)
    )), 0)::text AS amount
    FROM orders o
    WHERE o.tenant_id = ${tenantId}
      AND (o.payment_intent_id = ${intentId}::uuid
           OR o.payment_link_id = (SELECT pi.payment_link_id FROM payment_intents pi
                                    WHERE pi.tenant_id = o.tenant_id AND pi.id = ${intentId}::uuid))
      AND NOT (o.channel IN ('qr', 'facility') AND o.payment_mode = 'pay_first'
               AND o.fired_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM pos_orders sp
        WHERE sp.tenant_id = o.tenant_id AND sp.order_id = o.id)
  `);
  return BigInt(String(result.rows[0]?.amount ?? "0"));
}

async function paymentInfo(tx: Tx, intent: Intent) {
  const [link] = await tx
    .select()
    .from(paymentLinks)
    .where(
      and(
        eq(paymentLinks.tenantId, intent.tenantId),
        eq(paymentLinks.id, intent.paymentLinkId),
      ),
    );
  const [outlet] = await tx
    .select()
    .from(outlets)
    .where(
      and(
        eq(outlets.tenantId, intent.tenantId),
        eq(outlets.id, intent.outletId),
      ),
    );
  if (!link || !outlet) throw missing();
  return { link, outlet };
}
export async function refundView(
  tx: Tx,
  refund: Refund,
  viewerCanApprove = false,
) {
  const [intent] = await tx
    .select()
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.tenantId, refund.tenantId),
        eq(paymentIntents.id, refund.paymentIntentId),
      ),
    );
  if (!intent) throw missing();
  const { link, outlet } = await paymentInfo(tx, intent);
  const names = await tx
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(
      inArray(user.id, [
        refund.requestedBy,
        ...(refund.approvedBy ? [refund.approvedBy] : []),
      ]),
    );
  return contract.refundViewSchema.parse({
    id: refund.id,
    tenantId: refund.tenantId,
    outletId: refund.outletId,
    paymentIntentId: refund.paymentIntentId,
    amountIdr: refund.amountIdr,
    reason: refund.reason,
    providerRef: refund.providerRef,
    status: refund.status,
    approvedBy: refund.approvedBy,
    paymentReference: link.reference,
    method: intent.method,
    paidAmountIdr: intent.amountIdr,
    outletName: outlet.name,
    requestedBy: refund.requestedBy,
    requestedByName:
      names.find((n) => n.id === refund.requestedBy)?.name ??
      systemRequesterName(refund.requestedBy) ??
      refund.requestedBy,
    viewerCanApprove,
    approvalRequestId: refund.approvalChainId ?? null,
    approvedByName: refund.approvedBy
      ? (names.find((n) => n.id === refund.approvedBy)?.name ??
        refund.approvedBy)
      : null,
    note: refund.note,
    createdAt: refund.createdAt.toISOString(),
    decidedAt: refund.decidedAt?.toISOString() ?? null,
    failureReason: refund.failureReason,
    payoutAttempts: refund.payoutAttempts,
    lastPayoutError: refund.lastPayoutError,
    escalatedAt: refund.escalatedAt?.toISOString() ?? null,
    escalationReason: refund.escalationReason as
      "pending_unapproved" | "provider_pending" | null,
    completedAt: refund.completedAt?.toISOString() ?? null,
  });
}
/**
 * Whether `viewerId` may act on the refund's approval: pending, not the
 * requester or chain submitter, holds `payment.reconcile` at the outlet, and
 * has not decided an earlier level. The matrix still decides on the write.
 */
async function canViewerApprove(
  tx: Tx,
  context: ScopedTenantContext,
  refund: Refund,
  viewerId: string,
): Promise<boolean> {
  if (refund.status !== "pending" || refund.requestedBy === viewerId)
    return false;
  try {
    await authorize(
      tx,
      context,
      viewerId,
      "payment.reconcile",
      refund.outletId,
    );
  } catch (error) {
    if (error instanceof AccessError) return false;
    throw error;
  }
  if (!refund.approvalChainId) return true;
  const [involved] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.tenantId, refund.tenantId),
        eq(approvalRequests.chainId, refund.approvalChainId),
        sql`(${approvalRequests.decidedBy} = ${viewerId}
          OR (${approvalRequests.level} = 1 AND ${approvalRequests.requestedBy} = ${viewerId}))`,
      ),
    )
    .limit(1);
  return !involved;
}
/** `refundView` with `viewerCanApprove` computed for the signed-in viewer. */
export async function refundViewFor(
  tx: Tx,
  context: ScopedTenantContext,
  refund: Refund,
  viewerId: string,
) {
  return refundView(
    tx,
    refund,
    await canViewerApprove(tx, context, refund, viewerId),
  );
}
function systemRequesterName(requestedBy: string): string | null {
  const actor = contract.systemRefundActorSchema.safeParse(requestedBy);
  return actor.success ? contract.systemRefundActorNames[actor.data] : null;
}
/** Audit row for one refund transition; `actorId` null = the system (payout, sweep). */
export async function refundAudit(
  tx: Tx,
  context: ScopedTenantContext,
  input: {
    actorId: string | null;
    row: Refund;
    action: string;
    now: Date;
    reason?: string | null;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown>;
  },
) {
  const { row } = input;
  await recordAudit(
    tx,
    context,
    {
      id: createUlid(input.now.getTime()),
      tenantId: context.tenant.tenantId,
      outletId: row.outletId,
      actorType: input.actorId === null ? "system" : "user",
      actorId: input.actorId,
      deviceId: null,
      action: input.action,
      objectType: "payment_refund",
      objectId: row.id,
      reason: input.reason === undefined ? row.reason : input.reason,
      maskedChanges: {
        before: input.before === undefined ? null : input.before,
        after: input.after ?? { amountIdr: row.amountIdr, status: row.status },
      },
      ipHash: null,
      sensitiveAccess: false,
      retentionClass: "audit_2y",
      createdAt: input.now.toISOString(),
    },
    [
      "amountIdr",
      "status",
      "failureReason",
      "providerCode",
      // Quarantine ops (legend-e8z5): codes and ids, no personal data.
      "defect",
      "approvalChainId",
      "approvedBy",
      "decidedAt",
      // Escalation of a long-waiting refund (legend-n9kn): codes and times only.
      "escalationReason",
      "escalatedAt",
      "thresholdHours",
      // Manual settlement evidence and payout flags (legend-xd2q): a date, a
      // channel enum, a transfer/receipt reference (never an account number,
      // see manualRefundSettlementInputSchema), a defect code and flag codes.
      "paidAt",
      "channel",
      "externalReference",
      "approvalDefect",
      // Q45 (1072): the amount a settled refund went over the cap by (digits).
      "capExcessIdr",
      "lastPayoutError",
    ],
  );
}
export async function authorize(
  tx: Tx,
  context: ScopedTenantContext,
  actor: string,
  permission: "payment.transaction.view" | "payment.reconcile",
  outletId?: string,
) {
  await assertPaymentPermission(
    tx,
    context,
    actor,
    permission,
    outletId ? { type: "outlet", id: outletId } : { type: "tenant" },
    new Date(),
  );
}
export async function createRefund(
  context: ScopedTenantContext,
  actor: string,
  input: contract.CreateRefundInput,
  key: string,
) {
  const body = contract.createRefundInputSchema.parse(input);
  return withTenant(db, context, async (tx) => {
    // 1145: lock order issue -> orders -> intent -> charge. The open-bill
    // voucher path locks the order, then reads the room; this refund takes the
    // same order locks before the intent lock, so the two never run side by
    // side. The intent is read unlocked only for its link and outlet (both
    // fixed once the intent exists), authorized, then the orders it pays are
    // locked (ordered by id), and only then the intent. The cap below is read
    // fresh under those locks (READ COMMITTED), so a voucher that committed
    // first is counted.
    const [probe] = await tx
      .select({
        outletId: paymentIntents.outletId,
        paymentLinkId: paymentIntents.paymentLinkId,
      })
      .from(paymentIntents)
      .where(
        and(
          eq(paymentIntents.tenantId, context.tenant.tenantId),
          eq(paymentIntents.id, body.paymentIntentId),
        ),
      );
    if (!probe) throw missing();
    await authorize(tx, context, actor, "payment.reconcile", probe.outletId);
    await tx
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.tenantId, context.tenant.tenantId),
          or(
            eq(orders.paymentIntentId, body.paymentIntentId),
            eq(orders.paymentLinkId, probe.paymentLinkId),
          ),
        ),
      )
      .orderBy(orders.id)
      .for("update");
    const [intent] = await tx
      .select()
      .from(paymentIntents)
      .where(
        and(
          eq(paymentIntents.tenantId, context.tenant.tenantId),
          eq(paymentIntents.id, body.paymentIntentId),
        ),
      )
      .for("update");
    if (!intent) throw missing();
    return idempotentPaymentAdminWrite(
      tx,
      context,
      actor,
      key,
      "refund.create",
      body,
      async () => {
        // 1218 r5: after the intent lock, before the refund row exists.
        await assertDepositReturnNotReversed(
          tx,
          context.tenant.tenantId,
          intent.id,
        );
        if (hasSourceDocument(intent))
          throw new HttpError(
            409,
            "REFUND_SOURCE_DOCUMENT",
            "Payment belongs to a sales document; refund it from the owning module.",
          );
        // Brief 1270 W3 (review P2, CTO): a WFC pass is refunded by hand
        // only once cancelled, and only what no refund covers yet (read
        // under the intent lock, so two requests never pass it).
        const wfcRoom = await wfcPassRefundRoom(tx, intent);
        if (wfcRoom !== null && BigInt(body.amountIdr) > wfcRoom)
          throw new HttpError(
            409,
            "REFUND_WFC_PASS",
            `Payment is for a WFC pass; only a cancelled pass is refunded here, at most ${wfcRoom} IDR.`,
          );
        if (
          !intent.paidAt ||
          !["paid", "partially_refunded"].includes(intent.status)
        )
          throw conflict("Payment is not refundable.");
        // legend-7uqbs: the provider already returned this payment's money to
        // the payer; a refund of it would pay the same money twice.
        await assertNotProviderRefunded(tx, intent.tenantId, {
          paymentIntentId: intent.id,
          unallocatedFundId: null,
        });
        const {
          cap,
          reserved,
          paid,
          depositInUse,
          forfeited,
          posSaleInUse,
          qrSaleInUse,
        } = await refundableBalance(tx, intent);
        if (reserved + BigInt(body.amountIdr) > cap) {
          // 1145: an apology or CRM voucher of an order this intent pays
          // already gave the guest that value (read fresh under the order
          // lock). The refund fits the paid amount without it, so paying both
          // would give back more than the guest paid.
          const vouchersGiven = await orderVouchersInUseOfIntent(
            tx,
            intent.tenantId,
            intent.id,
          );
          if (
            vouchersGiven > 0n &&
            reserved + BigInt(body.amountIdr) <= cap + vouchersGiven
          )
            throw new HttpError(
              422,
              "REFUND_OVER_ORDER_ROOM",
              "This would give back more than the guest paid for the order.",
            );
          // legend-riqu: a captured POS tender still holds this money.
          if (
            posSaleInUse > 0n &&
            reserved + BigInt(body.amountIdr) <= cap + posSaleInUse
          )
            throw posSaleInUseRefused(cap > reserved ? cap - reserved : 0n);
          // legend-xtzpb: a fired QR pay-first sale still holds this money.
          if (
            qrSaleInUse > 0n &&
            reserved + BigInt(body.amountIdr) <=
              cap + posSaleInUse + qrSaleInUse
          )
            throw qrSaleInUseRefused(cap > reserved ? cap - reserved : 0n);
          // legend-fsl5: the reservation DP was forfeited to the outlet.
          if (
            forfeited > 0n &&
            reserved + BigInt(body.amountIdr) <= paid - depositInUse
          )
            throw new HttpError(
              409,
              "REFUND_DEPOSIT_FORFEITED",
              `Reservation deposit was forfeited; at most ${cap > reserved ? cap - reserved : 0n} IDR can be refunded.`,
            );
          // legend-e7zj: the DP is applied to a seated table's bill.
          if (depositInUse > 0n && reserved + BigInt(body.amountIdr) <= paid)
            throw new HttpError(
              409,
              "REFUND_DEPOSIT_IN_USE",
              `Reservation deposit is applied to a table bill; at most ${cap > reserved ? cap - reserved : 0n} IDR can be refunded.`,
            );
          throw conflict("Refund exceeds available paid amount.");
        }
        const now = new Date();
        const [inserted] = await tx
          .insert(paymentRefunds)
          .values({
            tenantId: intent.tenantId,
            outletId: intent.outletId,
            paymentIntentId: intent.id,
            amountIdr: body.amountIdr,
            reason: body.reason,
            note: body.note ?? null,
            requestedBy: actor,
          })
          .returning();
        if (!inserted) throw new Error("Refund insert returned no row");
        const row = await openRefundChainAtRequest(tx, context, inserted, now);
        await refundAudit(tx, context, {
          actorId: actor,
          row,
          action: "payment.refund_requested",
          now,
        });
        await appendPaymentEvent(tx, context, {
          name: "payment.refund_requested",
          aggregateId: row.id,
          outletId: row.outletId,
          actor: { type: "user", id: actor },
          payload: {
            refundId: row.id,
            paymentIntentId: row.paymentIntentId,
            amountIdr: row.amountIdr,
          },
          now,
        });
        return refundViewFor(tx, context, row, actor);
      },
    );
  });
}
export async function listRefundablePayments(
  context: ScopedTenantContext,
  actor: string,
  query: z.infer<typeof contract.listRefundablePayments.query>,
) {
  return withTenant(db, context, async (tx) => {
    await authorize(
      tx,
      context,
      actor,
      "payment.transaction.view",
      query.outletId,
    );
    const intents = await tx
      .select()
      .from(paymentIntents)
      .where(
        and(
          eq(paymentIntents.tenantId, context.tenant.tenantId),
          query.outletId
            ? eq(paymentIntents.outletId, query.outletId)
            : undefined,
          inArray(paymentIntents.status, ["paid", "partially_refunded"]),
        ),
      )
      .orderBy(desc(paymentIntents.paidAt));
    const payments = [];
    for (const intent of intents) {
      if (!intent.paidAt || hasSourceDocument(intent)) continue;
      const wfcRoom = await wfcPassRefundRoom(tx, intent);
      // The DP a table bill uses is shown as not refundable: paid stays
      // refunded + refundable (contract refine), net of that DP.
      const { cap, reserved } = await refundableBalance(tx, intent, {
        lockDeposit: false,
      });
      if (reserved >= cap) continue;
      // Brief 1270 W3 (review P2): a pass is listed only with what a cancelled
      // claim still leaves; shown paid = refunded + refundable (contract).
      const free = cap - reserved;
      const refundable =
        wfcRoom === null ? free : wfcRoom < free ? wfcRoom : free;
      if (refundable <= 0n) continue;
      const { link, outlet } = await paymentInfo(tx, intent);
      payments.push(
        contract.refundablePaymentSchema.parse({
          paymentIntentId: intent.id,
          reference: link.reference,
          outletId: intent.outletId,
          outletName: outlet.name,
          method: intent.method,
          paidAmountIdr: Number(reserved + refundable),
          refundedAmountIdr: Number(reserved),
          refundableAmountIdr: Number(refundable),
          paidAt: intent.paidAt.toISOString(),
        }),
      );
    }
    return { payments };
  });
}
export async function listRefunds(
  context: ScopedTenantContext,
  actor: string,
  query: z.infer<typeof contract.listRefunds.query>,
) {
  return withTenant(db, context, async (tx) => {
    await authorize(
      tx,
      context,
      actor,
      "payment.transaction.view",
      query.outletId,
    );
    let cursor = sql`TRUE`;
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      if (typeof at !== "string" || typeof id !== "string")
        throw new HttpError(422, "VALIDATION_ERROR", "Invalid cursor.");
      cursor = sql`(${paymentRefunds.createdAt}, ${paymentRefunds.id}) < (${at}::timestamptz, ${id}::uuid)`;
    }
    const rows = await tx
      .select()
      .from(paymentRefunds)
      .where(
        and(
          eq(paymentRefunds.tenantId, context.tenant.tenantId),
          query.outletId
            ? eq(paymentRefunds.outletId, query.outletId)
            : undefined,
          query.status ? eq(paymentRefunds.status, query.status) : undefined,
          query.escalated === "true"
            ? // Open cases only: a completed or failed refund needs no one any
              // more, except a failed one that still holds an awaiting_payment
              // QR order (SO-885 legend-05pjx).
              and(
                isNotNull(paymentRefunds.escalatedAt),
                or(
                  inArray(paymentRefunds.status, ["pending", "approved"]),
                  and(
                    eq(paymentRefunds.escalationReason, "failed_holds_order"),
                    failedRefundHoldsOrderSql({
                      tenantId: sql`${paymentRefunds.tenantId}`,
                      paymentIntentId: sql`${paymentRefunds.paymentIntentId}`,
                      unallocatedFundId: sql`${paymentRefunds.unallocatedFundId}`,
                      status: sql`${paymentRefunds.status}`,
                    }),
                  ),
                ),
              )
            : query.escalated === "false"
              ? isNull(paymentRefunds.escalatedAt)
              : undefined,
          cursor,
        ),
      )
      .orderBy(desc(paymentRefunds.createdAt), desc(paymentRefunds.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const data = [];
    for (const row of page)
      data.push(await refundViewFor(tx, context, row, actor));
    return {
      data,
      meta: {
        limit: query.limit,
        nextCursor:
          rows.length > query.limit && last
            ? encodeCursor([last.createdAt.toISOString(), last.id])
            : null,
      },
    };
  });
}
/** Runs the approval matrix, then the provider payout (see payment-refund.service.ts). */
export async function approveRefund(
  context: ScopedTenantContext,
  actor: string,
  params: { refundId: string },
  input: contract.ApproveRefundInput,
  key: string,
  opts: { mfaVerified: boolean } = { mfaVerified: false },
) {
  return approveRefundWithPayout(context, actor, params, input, key, opts);
}
