// Cancellation and refund of paid WFC passes (brief 1270 card W3; revisi 28 §1;
// default founder §6 no. 4, kept by the CTO on 25 Nov). Cloud only. Every
// change locks with `lockWfcClaim` (link first, then claim) and the money
// moves only as WS-05 refund requests by `system:wfc` (approval stays with a
// person).
//
// - Member: an unpaid hold is released (link closed, no money). A confirmed
//   pass is cancelled with a full refund until 24 hours before its slot
//   starts; later it cannot be cancelled (most restrictive: the money stays
//   held, the seat stays booked and ends checked in or no show).
// - Outlet (`facility.config.manage` on the claim's outlet): a confirmed pass
//   is cancelled with a full refund any time before its slot starts. After
//   the start nothing changes here: Finance handles it by hand.
// - One cancellation refund per claim (key `wfc-cancel-refund:<claimId>`),
//   capped by what each paid code still holds and by the price less what the
//   link already has in refunds. A replayed cancel files nothing.
// - Refund events (`payment.refunded` of our refund, `payment.provider_refunded`
//   of the provider's own) record the refunded money on the claim: a
//   cancelled claim refunded in full becomes `refunded`. A provider refund of
//   a pass that still holds its seat revokes it: in full = `refunded`; in part
//   before the start = `cancelled` (seat and credit frozen, the rest left to
//   Finance); otherwise the database guard keeps the claim and Finance is told
//   through the audit trail.
// Staff never refund a pass by hand: `createRefund` refuses a pass payment
// and a holding claim keeps its money out of `refundableBalance`
// (wfc-refund-hold.ts).
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  idr,
  userIdSchema,
  uuidSchema,
  type ScopedTenantContext,
} from "@starter/shared/core";
import type { EventEnvelope } from "@starter/shared/events";
import {
  cancelWfcClaimByOutletSchema,
  type CancelWfcClaimByOutletInput,
  type WfcClaim,
} from "@starter/shared/wfc";
import { z } from "zod";
import { db } from "../db/index.ts";
import { withMemberScope, type MemberScope } from "../db/member-scope.ts";
import { paymentIntents } from "../db/schema/payment.ts";
import { wfcSeatReservations } from "../db/schema/wfc-seat.ts";
import { withTenant } from "../db/tenant.ts";
import { HttpError } from "../lib/http-error.ts";
import { logger } from "../lib/logger.ts";
import {
  assertFacilityPermission,
  auditFacility,
  CONFIG_PERMISSION,
  notFound,
  pgErrorCode,
  type Tx,
} from "./facility-shared.ts";
import { idempotentPaymentAdminWrite } from "./payment-admin-idempotency.ts";
import { refundableBalance } from "./payment-admin.service.ts";
import { providerRefundedForeignIdrSql } from "./payment-provider-refunded-foreign-sql.ts";
import { lockWfcClaim, type WfcClaimRow } from "./wfc-claim-lock.ts";
import {
  cancelPending,
  fileWfcRefundRow,
  isLockError,
  linkRefundsIdr,
  setClaim,
  WFC_SYSTEM_ACTOR,
} from "./wfc-payment-consumer.ts";
import { getWfcClaim, wfcEdgeProcess } from "./wfc-sale.service.ts";

/** A member cancels a pass with a full refund until this long before it starts. */
export const WFC_MEMBER_REFUND_WINDOW_MS = 24 * 60 * 60_000;
const WFC_CANCEL_REFUND_PREFIX = "wfc-cancel-refund:";
export const wfcCancelRefundKey = (claimId: string) =>
  `${WFC_CANCEL_REFUND_PREFIX}${claimId}`;

const PAID_INTENT_STATUSES = ["paid", "partially_refunded"] as const;
const CHECK_VIOLATION = "23514";

const conflict = (code: string, message: string) =>
  new HttpError(409, code, message);

const claimStarted = () =>
  conflict("WFC_CLAIM_STARTED", "Pass yang sudah mulai tidak bisa dibatalkan.");

function assertCloud(): void {
  if (wfcEdgeProcess())
    throw new HttpError(
      403,
      "WFC_NEEDS_CLOUD",
      "Pass WFC hanya dikelola lewat aplikasi online.",
    );
}

type CancelSource = "member" | "outlet";

/**
 * Files the one cancellation refund of a claim the caller cancelled under its
 * lock: the price less what the link already has in refunds, spread over the
 * paid codes (oldest first) within what each still holds. Replays file nothing.
 */
async function fileCancelRefund(
  tx: Tx,
  context: ScopedTenantContext,
  claim: WfcClaimRow,
  now: Date,
): Promise<string[]> {
  if (claim.paymentLinkId === null || claim.paidIdr === 0) return [];
  const linkId = claim.paymentLinkId;
  let filed = false;
  const response = await idempotentPaymentAdminWrite(
    tx,
    context,
    WFC_SYSTEM_ACTOR,
    wfcCancelRefundKey(claim.id),
    "refund.create",
    { claimId: claim.id, reason: "wfc_cancel" },
    async () => {
      const intents = await tx
        .select()
        .from(paymentIntents)
        .where(
          and(
            eq(paymentIntents.tenantId, context.tenant.tenantId),
            eq(paymentIntents.paymentLinkId, linkId),
            inArray(paymentIntents.status, [...PAID_INTENT_STATUSES]),
          ),
        )
        .orderBy(asc(paymentIntents.paidAt), asc(paymentIntents.id))
        .for("update");
      let left =
        BigInt(claim.paidIdr) - (await linkRefundsIdr(tx, context, linkId));
      const refundIds: string[] = [];
      for (const intent of intents) {
        if (left <= 0n) break;
        if (!intent.paidAt) continue;
        const { cap, reserved } = await refundableBalance(tx, intent);
        const free = cap - reserved;
        const amount = free < left ? free : left;
        if (amount <= 0n) continue;
        const row = await fileWfcRefundRow(
          tx,
          context,
          intent,
          amount,
          "Refund pass WFC yang dibatalkan sesuai aturan pembatalan",
          now,
        );
        refundIds.push(row.id);
        left -= amount;
      }
      filed = true;
      return { refundIds };
    },
  );
  return filed ? response.refundIds : [];
}

/**
 * Cancels a claim under its lock by the rules of `source`. Returns whether the
 * claim changed. Throws 409 when the rules keep the pass.
 */
async function cancelLocked(
  tx: Tx,
  context: ScopedTenantContext,
  claim: WfcClaimRow,
  source: CancelSource,
  actorUserId: string | null,
  reason: string,
  now: Date,
): Promise<boolean> {
  if (claim.status === "cancelled" || claim.status === "refunded") return false;
  if (claim.status === "pending_payment") {
    await cancelPending(tx, context, claim, `wfc_${source}_cancel`, now);
    return true;
  }
  if (claim.status !== "confirmed")
    throw conflict(
      "WFC_CLAIM_NOT_CANCELLABLE",
      "Pass yang sudah dipakai atau terlewat tidak bisa dibatalkan.",
    );
  const startsIn = claim.startsAt.getTime() - now.getTime();
  if (startsIn <= 0) throw claimStarted();
  if (source === "member" && startsIn < WFC_MEMBER_REFUND_WINDOW_MS)
    throw conflict(
      "WFC_CANCEL_TOO_LATE",
      "Pembatalan dengan refund hanya sampai 24 jam sebelum mulai.",
    );
  let cancelled: WfcClaimRow;
  try {
    cancelled = await setClaim(tx, context, claim.id, {
      status: "cancelled",
      updatedAt: now,
    });
  } catch (error) {
    // The guard judges the start by the database clock (W3 review P3).
    if (pgErrorCode(error) === CHECK_VIOLATION) throw claimStarted();
    throw error;
  }
  const refundIds = await fileCancelRefund(tx, context, cancelled, now);
  await auditFacility(tx, context, actorUserId, now, {
    action: "wfc.claim_cancelled",
    objectType: "wfc_seat_reservation",
    objectId: claim.id,
    outletId: claim.outletId,
    before: { status: claim.status },
    after: {
      status: cancelled.status,
      source,
      reason,
      refundRequests: refundIds.length,
    },
  });
  return true;
}

/** The member cancels one of their own passes (see the header for the rules). */
export async function cancelMyWfcClaim(
  scope: MemberScope,
  claimId: string,
  now: Date = new Date(),
): Promise<WfcClaim> {
  assertCloud();
  const id = uuidSchema.parse(claimId);
  const own = await withMemberScope(db, scope, async (tx) => {
    if (scope.customerProfileId === null) return null;
    const [row] = await tx
      .select({ id: wfcSeatReservations.id })
      .from(wfcSeatReservations)
      .where(
        and(
          eq(wfcSeatReservations.tenantId, scope.context.tenant.tenantId),
          eq(wfcSeatReservations.id, id),
          eq(wfcSeatReservations.customerProfileId, scope.customerProfileId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
  if (!own) throw notFound("Pesanan kursi");
  await withTenant(db, scope.context, async (tx) =>
    cancelLocked(
      tx,
      scope.context,
      await lockWfcClaim(tx, scope.context, id),
      "member",
      null,
      "member",
      now,
    ),
  );
  return getWfcClaim(scope, id, now);
}

export type WfcClaimCancelResult = { id: string; status: string };

/** The outlet cancels a pass before it starts: always a full refund. */
export async function cancelWfcClaimByOutlet(
  context: ScopedTenantContext,
  actorUserId: string,
  input: CancelWfcClaimByOutletInput,
  now: Date = new Date(),
): Promise<WfcClaimCancelResult> {
  assertCloud();
  const actor = userIdSchema.parse(actorUserId);
  const parsed = cancelWfcClaimByOutletSchema.safeParse(input);
  if (!parsed.success)
    throw new HttpError(400, "VALIDATION_FAILED", "Input tidak valid.");
  return withTenant(db, context, async (tx) => {
    // The permission first (W3 review P3): a claim of an outlet the caller
    // may not manage answers the same 404 as a missing one.
    const [seen] = await tx
      .select({ outletId: wfcSeatReservations.outletId })
      .from(wfcSeatReservations)
      .where(
        and(
          eq(wfcSeatReservations.tenantId, context.tenant.tenantId),
          eq(wfcSeatReservations.id, parsed.data.claimId),
        ),
      )
      .limit(1);
    if (!seen) throw notFound("Pesanan kursi");
    try {
      await assertFacilityPermission(
        tx,
        context,
        actor,
        CONFIG_PERMISSION,
        seen.outletId,
      );
    } catch (error) {
      if (error instanceof HttpError && error.status === 403)
        throw notFound("Pesanan kursi");
      throw error;
    }
    const claim = await lockWfcClaim(tx, context, parsed.data.claimId);
    await cancelLocked(
      tx,
      context,
      claim,
      "outlet",
      actor,
      parsed.data.reason,
      now,
    );
    const [row] = await tx
      .select({ status: wfcSeatReservations.status })
      .from(wfcSeatReservations)
      .where(
        and(
          eq(wfcSeatReservations.tenantId, context.tenant.tenantId),
          eq(wfcSeatReservations.id, claim.id),
        ),
      );
    return { id: claim.id, status: row!.status };
  });
}

// ---- refund events ----------------------------------------------------------

const refundEventPayloadSchema = z.object({
  paymentIntentId: uuidSchema,
  unallocatedFundId: uuidSchema.nullable().optional(),
});

export type WfcRefundOutcome =
  | "ignored"
  | "unchanged"
  | "recorded"
  | "refunded"
  | "revoked"
  /** A provider refund of a used pass the guard keeps; Finance decides. */
  | "held";

/**
 * Money that left the link for the guest: our completed refunds (not of a
 * parked fund) plus what the provider refunded on its own.
 */
async function linkRefundedOutIdr(
  tx: Tx,
  context: ScopedTenantContext,
  linkId: string,
): Promise<{ own: bigint; provider: bigint }> {
  const tenantId = context.tenant.tenantId;
  const result = await tx.execute(sql`
    SELECT
      coalesce(sum((SELECT coalesce(sum(r.amount_idr), 0) FROM payment_refunds r
                     WHERE r.tenant_id = i.tenant_id
                       AND r.payment_intent_id = i.id
                       AND r.status = 'completed'
                       AND r.unallocated_fund_id IS NULL)), 0)::text AS own,
      coalesce(sum(${providerRefundedForeignIdrSql(sql`i.tenant_id`, sql`i.id`)}), 0)::text AS provider
      FROM payment_intents i
     WHERE i.tenant_id = ${tenantId}
       AND i.payment_link_id = ${linkId}::uuid
  `);
  const row = result.rows[0];
  return {
    own: BigInt(String(row?.own ?? "0")),
    provider: BigInt(String(row?.provider ?? "0")),
  };
}

/**
 * Records the refunded money on a claim the caller locked and moves it as
 * the header says. Idempotent: the totals are read, never added up.
 */
export async function syncWfcClaimRefunds(
  tx: Tx,
  context: ScopedTenantContext,
  claim: WfcClaimRow,
  now: Date,
): Promise<WfcRefundOutcome> {
  if (claim.paymentLinkId === null || claim.paidIdr === 0) return "unchanged";
  const { own, provider } = await linkRefundedOutIdr(
    tx,
    context,
    claim.paymentLinkId,
  );
  const paid = BigInt(claim.paidIdr);
  const out = own + provider;
  const refunded = out < paid ? out : paid;
  const full = refunded === paid;
  if (claim.status === "cancelled") {
    if (refunded <= BigInt(claim.refundedIdr)) return "unchanged";
    const row = await setClaim(tx, context, claim.id, {
      refundedIdr: idr(Number(refunded)),
      status: full ? "refunded" : "cancelled",
      updatedAt: now,
    });
    await auditFacility(tx, context, null, now, {
      action: "wfc.claim_refund_recorded",
      objectType: "wfc_seat_reservation",
      objectId: claim.id,
      outletId: claim.outletId,
      before: { status: claim.status, refundedIdr: claim.refundedIdr },
      after: { status: row.status, refundedIdr: row.refundedIdr },
    });
    return full ? "refunded" : "recorded";
  }
  const holding = ["confirmed", "checked_in", "completed", "no_show"];
  if (!holding.includes(claim.status) || provider <= 0n) return "unchanged";
  // The provider gave money back on a pass that holds its seat: revoke it.
  const beforeStart = now < claim.startsAt && claim.status === "confirmed";
  if (!full && !beforeStart) return holdForFinance(tx, context, claim, now);
  try {
    const row = await tx.transaction((savepoint) =>
      setClaim(savepoint, context, claim.id, {
        refundedIdr: idr(Number(refunded)),
        status: full ? "refunded" : "cancelled",
        updatedAt: now,
      }),
    );
    await auditFacility(tx, context, null, now, {
      action: "wfc.claim_revoked",
      objectType: "wfc_seat_reservation",
      objectId: claim.id,
      outletId: claim.outletId,
      before: { status: claim.status, refundedIdr: claim.refundedIdr },
      after: {
        status: row.status,
        refundedIdr: row.refundedIdr,
        source: "provider_refund",
      },
    });
    return "revoked";
  } catch (error) {
    if (isLockError(error) || pgErrorCode(error) !== CHECK_VIOLATION)
      throw error;
    return holdForFinance(tx, context, claim, now);
  }
}

async function holdForFinance(
  tx: Tx,
  context: ScopedTenantContext,
  claim: WfcClaimRow,
  now: Date,
): Promise<WfcRefundOutcome> {
  logger.warn(
    { claimId: claim.id },
    "WFC pass partly refunded by the provider after use; left to Finance",
  );
  await auditFacility(tx, context, null, now, {
    action: "wfc.provider_refund_held",
    objectType: "wfc_seat_reservation",
    objectId: claim.id,
    outletId: claim.outletId,
    before: null,
    after: { status: claim.status, source: "provider_refund" },
  });
  return "held";
}

/**
 * `payment.refunded` / `payment.provider_refunded` consumer of pass payments.
 * Replay safe; ignores other events, parked-fund refunds and payments that
 * fund no claim. Throws only on lock errors (redelivered).
 */
export async function handleWfcRefundEvent(
  context: ScopedTenantContext,
  event: EventEnvelope,
  now: Date = new Date(),
): Promise<WfcRefundOutcome> {
  if (
    event.name !== "payment.refunded" &&
    event.name !== "payment.provider_refunded"
  )
    return "ignored";
  if (event.tenantId !== context.tenant.tenantId) return "ignored";
  if (wfcEdgeProcess()) return "ignored";
  const payload = refundEventPayloadSchema.safeParse(event.payload);
  if (!payload.success) return "ignored";
  if (payload.data.unallocatedFundId) return "ignored";
  const found = await withTenant(db, context, async (tx) => {
    const result = await tx.execute(sql`
      SELECT c.id::text AS id
        FROM wfc_seat_reservations c
        JOIN payment_intents i
          ON i.tenant_id = c.tenant_id AND i.payment_link_id = c.payment_link_id
       WHERE i.tenant_id = ${context.tenant.tenantId}
         AND i.id = ${payload.data.paymentIntentId}::uuid
       LIMIT 1
    `);
    const id = result.rows[0]?.id;
    return typeof id === "string" ? id : null;
  });
  if (found === null) return "ignored";
  return withTenant(db, context, async (tx) =>
    syncWfcClaimRefunds(
      tx,
      context,
      await lockWfcClaim(tx, context, found),
      now,
    ),
  );
}
