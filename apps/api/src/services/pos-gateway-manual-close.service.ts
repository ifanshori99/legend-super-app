// legend-e20gv: finance marks the owed gateway part of a POS refund (legend-4itg8
// list: `cap_shortfall`, `no_intent`, `request_failed`) as paid back by hand.
//
// Two steps, two people, both `payment.reconcile` at the POS refund's outlet:
// - propose: amount (at most what is still owed, less other open proposals of
//   the part: only one open per part), method (`transfer` or `cash`), note,
//   optional transfer reference.
//   `cap_shortfall` also needs `financeConfirmed` (the guest may already have
//   been paid through another refund: finance says they were not).
// - approve (never the proposer: 409 APPROVER_IS_PROPOSER, also a CHECK): the
//   owed part is derived again under the order and intent locks and must still
//   hold the amount; the account the journal debits is the one the POS refund
//   journal credited for that part (`customer_deposit` for an intent whose
//   receipt is booked, else `gateway_clearing`; a receipt still pending waits,
//   409) and is stored on the row. The approval appends the auto-journal event
//   `payment.pos_gateway_manual_refunded` (Dr that account / Cr bank): with the
//   accounting module off the mark is approved without a journal, like payroll.
//   A `cash` close (legend-7hgg2) is paid from a shift drawer: the approver
//   names `shiftId`, which must be OPEN at the close's outlet (409
//   POS_GATEWAY_CLOSE_SHIFT_REQUIRED / _NO_OPEN_SHIFT) and hold the cash (409
//   POS_GATEWAY_CLOSE_DRAWER_SHORT, never below zero). The shift is locked last
//   (order, intent, close, shift), a `cash_out` movement (key
//   `pos-gateway-close:<id>`) goes on it, and the journal credits `cash_on_hand`
//   instead of `bank`. The cash_out is not journalled by
//   `cash_movement.recorded` (no such event is appended), like the manual charge
//   refund (985). A transfer close takes no shift (422).
// - reject: the proposer or another reconciler; the part stays listed.
// An approved row leaves the part's owed amount (pos-refund-gateway-followup.ts)
// and holds the intent cap (`refundableBalance`), so no refund of the intent
// can pay the same money again. It is idempotent: a second approval is 409.
//
// Lock order is the one of `createRefund`: order row, then intent row, then the
// close row.
import { AccessError, assertSurfaceAccess } from "@starter/shared/access";
import {
  createUlid,
  encodeCursor,
  idr,
  outletIdSchema,
  userIdSchema,
  type ScopedTenantContext,
} from "@starter/shared/core";
import * as contract from "@starter/shared/payment/admin";
import { and, desc, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../db/index.ts";
import {
  cashMovements,
  orders,
  paymentIntents,
  posGatewayManualCloses,
  posOrderRefunds,
  posShifts,
} from "../db/schema/index.ts";
import { withTenant } from "../db/tenant.ts";
import { HttpError } from "../lib/http-error.ts";
import { backingStateOf } from "./accounting-auto-journal-guards.ts";
import { recordAudit } from "./core-audit.ts";
import { idempotentPaymentAdminWrite } from "./payment-admin-idempotency.ts";
import { authorize, refundableBalance } from "./payment-admin.service.ts";
import { assertNotProviderRefunded } from "./payment-provider-refunded-guard.ts";
import {
  appendPaymentEvent,
  assertPaymentPermission,
} from "./payment-support.ts";
import {
  loadTenantAccessInTransaction,
  type Tx,
} from "./permission-resolver.ts";
import { cashOutExceedsDrawer } from "./pos-cash-guard.ts";
import { owedPartOf } from "./pos-refund-gateway-followup.ts";
import {
  assertShiftOutflowBound,
  auditShift,
  liveExpectedCashIdr,
  shiftFingerprint,
  type ShiftCaller,
} from "./pos-shift-support.ts";
import { parseFollowupCursor } from "./system-refund-followup.ts";

type TenantId = ScopedTenantContext["tenant"]["tenantId"];
type CloseRow = typeof posGatewayManualCloses.$inferSelect;
type RefundRow = typeof posOrderRefunds.$inferSelect;
type View = z.infer<typeof contract.posGatewayManualCloseViewSchema>;

const notFound = () =>
  new HttpError(404, "NOT_FOUND", "POS gateway manual close not found.");
const conflict = (code: string, message: string) =>
  new HttpError(409, code, message);

export function posGatewayManualCloseView(row: CloseRow): View {
  return contract.posGatewayManualCloseViewSchema.parse({
    id: row.id,
    posRefundId: row.posRefundId,
    outletId: row.outletId,
    paymentIntentId: row.paymentIntentId,
    source: row.source,
    amountIdr: Number(row.amountIdr),
    method: row.method,
    note: row.note,
    reference: row.reference,
    financeConfirmed: row.financeConfirmed,
    status: row.status,
    proposedBy: row.proposedBy,
    proposedAt: row.proposedAt.toISOString(),
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    rejectReason: row.rejectReason,
    debitAccount: row.debitAccount,
    shiftId: row.shiftId,
  });
}

/** Database clock: the decision time and the journal date never follow the app host. */
async function dbNow(tx: Tx): Promise<Date> {
  const result = await tx.execute(sql`SELECT now() AS now`);
  return new Date(String(result.rows[0]?.now));
}

async function auditClose(
  tx: Tx,
  context: ScopedTenantContext,
  input: {
    actor: string;
    row: CloseRow;
    action: string;
    now: Date;
    reason: string | null;
    before: Record<string, unknown> | null;
  },
) {
  await recordAudit(
    tx,
    context,
    {
      id: createUlid(input.now.getTime()),
      tenantId: context.tenant.tenantId,
      outletId: input.row.outletId,
      actorType: "user",
      actorId: input.actor,
      deviceId: null,
      action: input.action,
      objectType: "pos_gateway_manual_close",
      objectId: input.row.id,
      reason: input.reason,
      maskedChanges: {
        before: input.before,
        after: {
          amountIdr: Number(input.row.amountIdr),
          status: input.row.status,
          source: input.row.source,
          // Not `debitAccount`: the audit masker denies any key naming an account.
          debitRole: input.row.debitAccount,
          method: input.row.method,
        },
      },
      ipHash: null,
      sensitiveAccess: false,
      retentionClass: "audit_2y",
      createdAt: input.now.toISOString(),
    },
    ["amountIdr", "status", "source", "debitRole", "method"],
  );
}

/** The POS refund row of a close, or 404 (outside the caller's outlets too). */
async function refundOf(
  tx: Tx,
  tenantId: TenantId,
  posRefundId: string,
): Promise<RefundRow> {
  const [row] = await tx
    .select()
    .from(posOrderRefunds)
    .where(
      and(
        eq(posOrderRefunds.tenantId, tenantId),
        eq(posOrderRefunds.id, posRefundId),
      ),
    );
  if (!row) throw notFound();
  return row;
}

/** Order row, then intent row (the order `createRefund` takes them in). */
async function lockPart(
  tx: Tx,
  tenantId: TenantId,
  row: RefundRow,
  paymentIntentId: string | null,
): Promise<void> {
  await tx
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.tenantId, tenantId), eq(orders.id, row.orderId)))
    .for("update");
  if (paymentIntentId !== null)
    await tx
      .select({ id: paymentIntents.id })
      .from(paymentIntents)
      .where(
        and(
          eq(paymentIntents.tenantId, tenantId),
          eq(paymentIntents.id, paymentIntentId),
        ),
      )
      .for("update");
}

/** The gateway request failed here, but the provider may have paid anyway
 * (refunded after paid, open recon hold, provider refunds over net): marking
 * the part as paid back by hand would then pay the guest twice. Under the
 * intent lock; a part with no intent has nothing to check. */
async function assertProviderNotRefunded(
  tx: Tx,
  tenantId: TenantId,
  paymentIntentId: string | null,
): Promise<void> {
  if (paymentIntentId === null) return;
  await assertNotProviderRefunded(tx, tenantId, {
    paymentIntentId,
    unallocatedFundId: null,
  });
}

export async function proposePosGatewayManualClose(
  context: ScopedTenantContext,
  actor: string,
  input: contract.ProposePosGatewayManualCloseInput,
): Promise<View> {
  const body = contract.proposePosGatewayManualCloseInputSchema.parse(input);
  return withTenant(db, context, async (tx) => {
    const tenantId = context.tenant.tenantId;
    const refund = await refundOf(tx, tenantId, body.posRefundId);
    await authorize(tx, context, actor, "payment.reconcile", refund.outletId);
    await lockPart(tx, tenantId, refund, body.paymentIntentId);
    return idempotentPaymentAdminWrite(
      tx,
      context,
      actor,
      body.idempotencyKey,
      "pos-gateway-manual-close.propose",
      body,
      async () => {
        await assertProviderNotRefunded(tx, tenantId, body.paymentIntentId);
        const part = await owedPartOf(tx, refund, body.paymentIntentId);
        if (!part)
          throw conflict(
            "POS_GATEWAY_NOTHING_OWED",
            "This POS refund part is not owed anymore.",
          );
        if (part.reason === "cap_shortfall" && !body.financeConfirmed)
          throw new HttpError(
            422,
            "FINANCE_CONFIRMATION_REQUIRED",
            "A cap shortfall can only be marked as paid back after finance confirms the guest was not paid.",
          );
        const open = await tx
          .select({
            amount: sql<string>`coalesce(sum(${posGatewayManualCloses.amountIdr}), 0)::text`,
          })
          .from(posGatewayManualCloses)
          .where(
            and(
              eq(posGatewayManualCloses.tenantId, tenantId),
              eq(posGatewayManualCloses.posRefundId, refund.id),
              eq(posGatewayManualCloses.status, "proposed"),
              body.paymentIntentId === null
                ? sql`${posGatewayManualCloses.paymentIntentId} IS NULL`
                : eq(
                    posGatewayManualCloses.paymentIntentId,
                    body.paymentIntentId,
                  ),
            ),
          );
        if (Number(open[0]?.amount ?? 0) > 0)
          throw conflict(
            "POS_GATEWAY_CLOSE_OPEN",
            "This part already has an open proposal; decide it first.",
          );
        if (body.amountIdr > part.owedIdr)
          throw conflict(
            "POS_GATEWAY_CLOSE_OVER_OWED",
            `At most ${part.owedIdr} IDR is still owed on this part.`,
          );
        const now = await dbNow(tx);
        const [inserted] = await tx
          .insert(posGatewayManualCloses)
          .values({
            tenantId,
            outletId: refund.outletId,
            posRefundId: refund.id,
            paymentIntentId: body.paymentIntentId,
            source: part.reason,
            amountIdr: body.amountIdr,
            method: body.method,
            note: body.note,
            reference: body.reference ?? null,
            financeConfirmed: body.financeConfirmed,
            proposedBy: actor,
            proposedAt: now,
          })
          .returning();
        if (!inserted) throw new Error("Manual close insert returned no row");
        await auditClose(tx, context, {
          actor,
          row: inserted,
          action: "pos_gateway_manual_close.proposed",
          now,
          reason: body.note,
          before: null,
        });
        return posGatewayManualCloseView(inserted);
      },
    );
  });
}

/** The outlet supervisor permission every ops action on refund money needs. */
const SUPERVISOR_PERMISSION = "pos.refund.approve";

/**
 * Who may approve (same as `assertOpsActor` of the refund service):
 * payment.reconcile and pos.refund.approve at the close's outlet, and the
 * dashboard surface (MFA when a role requires it). The proposer is refused
 * separately (409 APPROVER_IS_PROPOSER).
 */
async function assertApprover(
  tx: Tx,
  context: ScopedTenantContext,
  actor: string,
  outletId: string,
  mfaVerified: boolean,
  now: Date,
): Promise<void> {
  await authorize(tx, context, actor, "payment.reconcile", outletId);
  try {
    await assertPaymentPermission(
      tx,
      context,
      actor,
      SUPERVISOR_PERMISSION,
      { type: "outlet", id: outletId },
      now,
    );
  } catch (error) {
    if (error instanceof AccessError)
      throw new AccessError(
        "PERMISSION_DENIED",
        "Your account cannot perform this action.",
      );
    throw error;
  }
  const access = await loadTenantAccessInTransaction(tx, context, actor);
  assertSurfaceAccess({
    principal: {
      tenantId: context.tenant.tenantId,
      userId: userIdSchema.parse(actor),
      assignments: access.assignments,
    },
    roles: access.roles,
    surface: "dashboard",
    mfaVerified,
    now: access.clock ?? now,
  });
}

export async function approvePosGatewayManualClose(
  context: ScopedTenantContext,
  actor: string,
  params: { closeId: string },
  input: contract.ApprovePosGatewayManualCloseInput,
  options: { readonly mfaVerified: boolean },
): Promise<View> {
  const body = contract.approvePosGatewayManualCloseInputSchema.parse(input);
  return withTenant(db, context, async (tx) => {
    const tenantId = context.tenant.tenantId;
    const [probe] = await tx
      .select()
      .from(posGatewayManualCloses)
      .where(
        and(
          eq(posGatewayManualCloses.tenantId, tenantId),
          eq(posGatewayManualCloses.id, params.closeId),
        ),
      );
    if (!probe) throw notFound();
    await assertApprover(
      tx,
      context,
      actor,
      probe.outletId,
      options.mfaVerified,
      await dbNow(tx),
    );
    if (probe.proposedBy === actor)
      throw conflict(
        "APPROVER_IS_PROPOSER",
        "The person who proposed this cannot approve it.",
      );
    const refund = await refundOf(tx, tenantId, probe.posRefundId);
    await lockPart(tx, tenantId, refund, probe.paymentIntentId);
    return idempotentPaymentAdminWrite(
      tx,
      context,
      actor,
      body.idempotencyKey,
      "pos-gateway-manual-close.approve",
      {
        closeId: params.closeId,
        note: body.note ?? null,
        ...(body.shiftId ? { shiftId: body.shiftId } : {}),
      },
      async () => {
        const [row] = await tx
          .select()
          .from(posGatewayManualCloses)
          .where(
            and(
              eq(posGatewayManualCloses.tenantId, tenantId),
              eq(posGatewayManualCloses.id, params.closeId),
            ),
          )
          .for("update");
        if (!row) throw notFound();
        if (row.status !== "proposed")
          throw conflict(
            "POS_GATEWAY_CLOSE_DECIDED",
            `This proposal is already ${row.status}.`,
          );
        if (row.method !== "cash" && body.shiftId)
          throw new HttpError(
            422,
            "POS_GATEWAY_CLOSE_SHIFT_NOT_ALLOWED",
            "A transfer is not paid from a shift drawer.",
          );
        await assertProviderNotRefunded(tx, tenantId, row.paymentIntentId);
        // Derived again under the locks: what is owed now, never what it was.
        const part = await owedPartOf(tx, refund, row.paymentIntentId);
        if (!part || Number(row.amountIdr) > part.owedIdr)
          throw conflict(
            "POS_GATEWAY_CLOSE_OVER_OWED",
            `At most ${part?.owedIdr ?? 0} IDR is still owed on this part.`,
          );
        if (part.reason === "cap_shortfall" && !row.financeConfirmed)
          throw new HttpError(
            422,
            "FINANCE_CONFIRMATION_REQUIRED",
            "A cap shortfall can only be marked as paid back after finance confirms the guest was not paid.",
          );
        // A failed request can have lost its room meanwhile (other refunds
        // reserved it, the sale holds it): what finance marks as paid back
        // must still fit in `cap - reserved`, taken before this close counts.
        // A cap shortfall already is the missing room, finance confirmed it.
        if (row.paymentIntentId !== null && part.reason !== "cap_shortfall") {
          const [intent] = await tx
            .select()
            .from(paymentIntents)
            .where(
              and(
                eq(paymentIntents.tenantId, tenantId),
                eq(paymentIntents.id, row.paymentIntentId),
              ),
            );
          if (!intent) throw notFound();
          const { cap, reserved } = await refundableBalance(tx, intent);
          const room = cap > reserved ? cap - reserved : 0n;
          if (BigInt(row.amountIdr) > room)
            throw conflict(
              "POS_GATEWAY_CLOSE_NO_ROOM",
              `This payment has only ${room} IDR left to give back.`,
            );
        }
        const debitAccount = await debitAccountOf(
          tx,
          tenantId,
          row.paymentIntentId,
        );
        const now = await dbNow(tx);
        // The shift last: locked FOR UPDATE, so the drawer figures cannot move
        // between the check and the cash_out.
        const cash =
          row.method === "cash"
            ? await payFromShift(tx, context, {
                actor,
                close: row,
                shiftId: body.shiftId,
                now,
              })
            : null;
        const [updated] = await tx
          .update(posGatewayManualCloses)
          .set({
            status: "approved",
            decidedBy: actor,
            decidedAt: now,
            debitAccount,
            shiftId: cash?.shiftId ?? null,
            cashMovementId: cash?.movementId ?? null,
          })
          .where(
            and(
              eq(posGatewayManualCloses.tenantId, tenantId),
              eq(posGatewayManualCloses.id, row.id),
              eq(posGatewayManualCloses.status, "proposed"),
            ),
          )
          .returning();
        if (!updated)
          throw conflict(
            "POS_GATEWAY_CLOSE_DECIDED",
            "This proposal is already decided.",
          );
        await auditClose(tx, context, {
          actor,
          row: updated,
          action: "pos_gateway_manual_close.approved",
          now,
          reason: body.note ?? null,
          before: { status: row.status },
        });
        await appendPaymentEvent(tx, context, {
          name: "payment.pos_gateway_manual_refunded",
          aggregateId: updated.id,
          outletId: updated.outletId,
          actor: { type: "user", id: actor },
          payload: {
            closeId: updated.id,
            posRefundId: updated.posRefundId,
            paymentIntentId: updated.paymentIntentId,
            amountIdr: Number(updated.amountIdr),
            debitAccount,
            method: updated.method,
            shiftId: updated.shiftId,
            cashMovementId: updated.cashMovementId,
            approvedAt: now.toISOString(),
          },
          now,
        });
        return posGatewayManualCloseView(updated);
      },
    );
  });
}

/**
 * A cash close leaves the drawer of an open shift of the close's outlet as a
 * `cash_out` (pattern of the manual charge refund, 985). The approver names the
 * shift (the proposer may not be on shift now): they hold `pos.refund.approve`
 * at this outlet and the movement is audited with their id. The shift must be
 * open here, of this outlet, within the safe-integer bound and hold the cash;
 * the expected cash never goes below zero through this payout.
 */
async function payFromShift(
  tx: Tx,
  context: ScopedTenantContext,
  input: { actor: string; close: CloseRow; shiftId?: string; now: Date },
): Promise<{ shiftId: string; movementId: string }> {
  const { actor, close, now } = input;
  const tenantId = context.tenant.tenantId;
  if (!input.shiftId)
    throw conflict(
      "POS_GATEWAY_CLOSE_SHIFT_REQUIRED",
      "Pick the open cashier shift the cash is paid from.",
    );
  const [shift] = await tx
    .select()
    .from(posShifts)
    .where(
      and(eq(posShifts.tenantId, tenantId), eq(posShifts.id, input.shiftId)),
    )
    .for("update");
  if (
    !shift ||
    shift.outletId !== close.outletId ||
    shift.status !== "open" ||
    now < shift.openedAt
  )
    throw conflict(
      "POS_GATEWAY_CLOSE_NO_OPEN_SHIFT",
      "The cashier shift is not open at this outlet; pick an open shift.",
    );
  const amountIdr = Number(close.amountIdr);
  const drawerShort = conflict(
    "POS_GATEWAY_CLOSE_DRAWER_SHORT",
    "The drawer of this shift does not hold enough cash for this refund.",
  );
  await assertShiftOutflowBound(tx, shift, amountIdr);
  if (await cashOutExceedsDrawer(tx, shift, amountIdr)) throw drawerShort;
  // Kept apart from the shared drawer guard on purpose (rule of 985): other
  // cash flows may let a shift's expected cash go negative, a NEW manual cash
  // refund never does. The shift is locked FOR UPDATE above.
  if (amountIdr > (await liveExpectedCashIdr(tx, shift))) throw drawerShort;
  const userId = userIdSchema.parse(actor);
  const outletId = outletIdSchema.parse(close.outletId);
  // The key of the close may be held by a cash movement that is not this
  // close's (recorded by hand with the same key, on this or another shift):
  // refuse, never pay a second time. Looked up across shifts, because the
  // unique key of cash_movements only covers one shift.
  const keyTaken = conflict(
    "POS_GATEWAY_CLOSE_KEY_TAKEN",
    "This refund's cash key is already used by another cash movement; ask support.",
  );
  const closeKey = `pos-gateway-close:${close.id}`;
  const [held] = await tx
    .select({ id: cashMovements.id })
    .from(cashMovements)
    .where(
      and(
        eq(cashMovements.tenantId, tenantId),
        eq(cashMovements.idempotencyKey, closeKey),
        // Literal predicate so the partial index applies (same result).
        sql`${cashMovements.idempotencyKey} LIKE 'pos-gateway-close:%'`,
      ),
    )
    .limit(1);
  if (held) throw keyTaken;
  const [movement] = await tx
    .insert(cashMovements)
    .values({
      tenantId,
      outletId: close.outletId,
      shiftId: shift.id,
      type: "cash_out",
      amountIdr: idr(amountIdr),
      reasonNote: "Refund gateway POS dibayar tunai (tanda manual)",
      recordedBy: actor,
      recordedAt: now,
      approvedBy: null,
      needsApproval: false,
      idempotencyKey: closeKey,
      requestFingerprint: shiftFingerprint({
        op: "pos_gateway_close.cash",
        outletId,
        shiftId: shift.id,
        userId,
        body: { closeId: close.id },
      }),
    })
    .onConflictDoNothing()
    .returning();
  // Lost a race on the same key and shift: the other movement stands.
  if (!movement) throw keyTaken;
  const caller: ShiftCaller = { userId, deviceId: null };
  await auditShift(
    tx,
    context,
    {
      action: "pos_shift.cash_movement_recorded",
      outletId,
      objectType: "cash_movement",
      objectId: movement.id,
      caller,
      before: null,
      after: {
        id: movement.id,
        shiftId: shift.id,
        type: "cash_out",
        amountIdr,
      },
      reason: movement.reasonNote,
    },
    now,
  );
  return { shiftId: shift.id, movementId: movement.id };
}

/**
 * The account the POS refund journal credited for the part (and so the one the
 * manual payout debits): the intent's receipt booked = `customer_deposit`
 * (owed to the guest), no intent or no receipt that will ever book =
 * `gateway_clearing`. A receipt still waiting to book waits (409).
 */
async function debitAccountOf(
  tx: Tx,
  tenantId: TenantId,
  paymentIntentId: string | null,
): Promise<"customer_deposit" | "gateway_clearing"> {
  if (paymentIntentId === null) return "gateway_clearing";
  const [intent] = await tx
    .select({ edcTransactionId: paymentIntents.edcTransactionId })
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.tenantId, tenantId),
        eq(paymentIntents.id, paymentIntentId),
      ),
    );
  // A terminal (EDC) payment is never gateway money (and is never listed).
  if (!intent || intent.edcTransactionId !== null)
    throw conflict(
      "POS_GATEWAY_CLOSE_NOT_GATEWAY",
      "This payment is not a gateway payment.",
    );
  const state = await backingStateOf(tx, tenantId, {
    kind: "intent",
    intentId: paymentIntentId,
  });
  if (state === "pending")
    throw conflict(
      "POS_GATEWAY_RECEIPT_PENDING",
      "The receipt of this payment is not booked yet; try again later.",
    );
  return state === "posted" ? "customer_deposit" : "gateway_clearing";
}

export async function rejectPosGatewayManualClose(
  context: ScopedTenantContext,
  actor: string,
  params: { closeId: string },
  input: contract.RejectRefundInput,
): Promise<View> {
  const body = contract.rejectRefundInputSchema.parse(input);
  return withTenant(db, context, async (tx) => {
    const tenantId = context.tenant.tenantId;
    const [probe] = await tx
      .select({ outletId: posGatewayManualCloses.outletId })
      .from(posGatewayManualCloses)
      .where(
        and(
          eq(posGatewayManualCloses.tenantId, tenantId),
          eq(posGatewayManualCloses.id, params.closeId),
        ),
      );
    if (!probe) throw notFound();
    await authorize(tx, context, actor, "payment.reconcile", probe.outletId);
    return idempotentPaymentAdminWrite(
      tx,
      context,
      actor,
      body.idempotencyKey,
      "pos-gateway-manual-close.reject",
      { closeId: params.closeId, reason: body.reason },
      async () => {
        const [row] = await tx
          .select()
          .from(posGatewayManualCloses)
          .where(
            and(
              eq(posGatewayManualCloses.tenantId, tenantId),
              eq(posGatewayManualCloses.id, params.closeId),
            ),
          )
          .for("update");
        if (!row) throw notFound();
        if (row.status !== "proposed")
          throw conflict(
            "POS_GATEWAY_CLOSE_DECIDED",
            `This proposal is already ${row.status}.`,
          );
        const now = await dbNow(tx);
        const [updated] = await tx
          .update(posGatewayManualCloses)
          .set({
            status: "rejected",
            decidedBy: actor,
            decidedAt: now,
            rejectReason: body.reason,
          })
          .where(
            and(
              eq(posGatewayManualCloses.tenantId, tenantId),
              eq(posGatewayManualCloses.id, row.id),
            ),
          )
          .returning();
        if (!updated) throw notFound();
        await auditClose(tx, context, {
          actor,
          row: updated,
          action: "pos_gateway_manual_close.rejected",
          now,
          reason: body.reason,
          before: { status: row.status },
        });
        return posGatewayManualCloseView(updated);
      },
    );
  });
}

export async function listPosGatewayManualCloses(
  context: ScopedTenantContext,
  actor: string,
  query: z.infer<typeof contract.listPosGatewayManualCloses.query>,
) {
  return withTenant(db, context, async (tx) => {
    await authorize(
      tx,
      context,
      actor,
      "payment.transaction.view",
      query.outletId,
    );
    const after = query.cursor ? parseFollowupCursor(query.cursor) : null;
    const rows = await tx
      .select()
      .from(posGatewayManualCloses)
      .where(
        and(
          eq(posGatewayManualCloses.tenantId, context.tenant.tenantId),
          query.outletId
            ? eq(posGatewayManualCloses.outletId, query.outletId)
            : undefined,
          query.status
            ? eq(posGatewayManualCloses.status, query.status)
            : undefined,
          after
            ? sql`(${posGatewayManualCloses.proposedAt}, ${posGatewayManualCloses.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`
            : undefined,
        ),
      )
      .orderBy(
        desc(posGatewayManualCloses.proposedAt),
        desc(posGatewayManualCloses.id),
      )
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      data: page.map(posGatewayManualCloseView),
      meta: {
        limit: query.limit,
        nextCursor:
          rows.length > query.limit && last
            ? encodeCursor([last.proposedAt.toISOString(), last.id])
            : null,
      },
    };
  });
}
