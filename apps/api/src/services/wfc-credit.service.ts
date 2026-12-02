// WFC meal and drink credit (brief 1270 decision 28 §1, card W11; CTO 2 Dec).
// The credit of a checked-in seat claim is spent on food and drink of a POS
// order through the `wfc_credit` tender; the ledger is `wfc_credit_entries`
// (grant at check-in, redeem, restore, expire; append-only, guarded in SQL).
//
// Money rules ("never pay more, never lose"; the credit is never money):
// - A tender covers at most the remaining bill, the food and drink share of
//   the order (lines of a menu item with a kitchen or bar station, after the
//   discount, without tax and service charge, rounded DOWN) less the credit the
//   order already used, and the claim's balance. The rest is paid by another
//   tender. No cash is ever paid back for it, and it earns no points.
// - Only the member's own checked-in claim at this outlet whose slot runs now
//   (database clock) is spent. A monthly pass or a pass whose payment was
//   refunded (frozen) pays nothing. No marker of food and drink: refused.
// - A void gives the credit back once, only on the claim's business day; a
//   slot that has ended makes the restored credit expire at once; a later day
//   restores nothing and leaves a Finance follow-up in the audit trail.
// - Cloud only: an edge process cannot see the balance (same rule as points).
//
// Journal and tax of the credit are PENDING (zmtrl.19): see `wfcCreditPaidLine`
// in packages/shared/src/accounting/posting-rules.ts.
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  CoreError,
  idr,
  outletIdSchema,
  ulidToUuid,
  type ScopedTenantContext,
} from "@starter/shared/core";
import { eqId } from "../db/branded-ids.ts";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { orders } from "../db/schema/qr-order.ts";
import { posOrderTenders } from "../db/schema/pos-order.ts";
import { wfcCreditEntries } from "../db/schema/wfc-credit.ts";
import { wfcSeatReservations } from "../db/schema/wfc-seat.ts";
import { getEdgeRuntimeState } from "../edge/runtime.ts";
import { HttpError } from "../lib/http-error.ts";
import { isTrainingOrder } from "./device-training.ts";
import { auditFacility, type Tx } from "./facility-shared.ts";
import type { WfcClaimRow } from "./wfc-claim-lock.ts";
import { wfcBusinessDate } from "./wfc-settings.ts";
import { wfcPassLinkRefunded, wfcVisitPassFrozen } from "./wfc-refund-hold.ts";
import type { TenderRow } from "./pos-order-support.ts";

/** How the cashier attached the member that proves the member is present. */
const MEMBER_PROOF_VIA = new Set(["member_qr", "pwa_session"]);

const asNumber = (value: unknown): number => Number(value ?? 0);

// ---- Ledger -----------------------------------------------------------------

/** Grants the claim's credit; called in the check-in transaction, once. */
export async function grantWfcCredit(
  tx: Tx,
  claim: WfcClaimRow,
): Promise<void> {
  await tx
    .insert(wfcCreditEntries)
    .values({
      tenantId: claim.tenantId,
      outletId: claim.outletId,
      reservationId: claim.id,
      customerProfileId: claim.customerProfileId,
      type: "grant",
      amountIdr: claim.creditIdr,
    })
    .onConflictDoNothing();
}

/** What is left of a claim's credit: grant - redeem + restore - expire. */
export async function wfcCreditBalance(
  tx: Tx,
  tenantId: string,
  reservationId: string,
): Promise<number> {
  const result = await tx.execute(sql`
    SELECT coalesce(sum(CASE WHEN type IN ('grant', 'restore')
                             THEN amount_idr ELSE -amount_idr END), 0)::text AS balance
      FROM wfc_credit_entries
     WHERE tenant_id = ${tenantId}::uuid AND reservation_id = ${reservationId}::uuid
  `);
  return asNumber(result.rows[0]?.balance);
}

/**
 * Expires what is left of every claim whose slot ended in the last 14 days
 * (the database clock decides; the scan stays bounded, and credit past its slot
 * cannot be spent anyway). Safe to repeat; the guard refuses an early or partial expiry.
 * Returns the number of claims expired.
 */
export async function expireDueWfcCredits(
  tx: Tx,
  context: ScopedTenantContext,
): Promise<number> {
  const due = await tx.execute(sql`
    SELECT r.id::text AS id, r.outlet_id::text AS outlet_id,
           r.customer_profile_id::text AS profile_id,
           sum(CASE WHEN e.type IN ('grant', 'restore')
                    THEN e.amount_idr ELSE -e.amount_idr END)::text AS balance
      FROM wfc_seat_reservations r
      JOIN wfc_credit_entries e
        ON e.tenant_id = r.tenant_id AND e.reservation_id = r.id
     WHERE r.tenant_id = ${context.tenant.tenantId}::uuid
       AND r.ends_at <= clock_timestamp()
       AND r.ends_at > clock_timestamp() - interval '14 days'
     GROUP BY r.id, r.outlet_id, r.customer_profile_id
    HAVING sum(CASE WHEN e.type IN ('grant', 'restore')
                    THEN e.amount_idr ELSE -e.amount_idr END) > 0
  `);
  for (const row of due.rows) {
    await tx.insert(wfcCreditEntries).values({
      tenantId: context.tenant.tenantId,
      outletId: outletIdSchema.parse(String(row.outlet_id)),
      reservationId: String(row.id),
      customerProfileId: String(row.profile_id),
      type: "expire",
      amountIdr: idr(asNumber(row.balance)),
    });
  }
  return due.rows.length;
}

/**
 * Worker sweep (cloud only): one transaction per tenant tick, the database
 * clock decides, repeating is safe. An edge process never expires credit.
 */
export async function sweepWfcCredits(
  context: ScopedTenantContext,
): Promise<number> {
  if (getEdgeRuntimeState().edgeMode || process.env.EDGE_MODE === "true")
    return 0;
  return withTenant(db, context, (tx) => expireDueWfcCredits(tx, context));
}

// ---- What may be spent -------------------------------------------------------

/**
 * The claim whose credit the member may spend now: theirs, at this outlet,
 * checked in, slot running by the database clock, not frozen. The latest slot
 * start wins when two run. Null when there is none.
 */
export async function findSpendableWfcClaim(
  tx: Tx,
  tenantId: string,
  outletId: string,
  customerProfileId: string,
): Promise<WfcClaimRow | null> {
  const rows = await tx
    .select()
    .from(wfcSeatReservations)
    .where(
      and(
        eq(wfcSeatReservations.tenantId, tenantId as never),
        eqId(wfcSeatReservations.outletId, outletId),
        eq(wfcSeatReservations.customerProfileId, customerProfileId),
        eq(wfcSeatReservations.status, "checked_in"),
        sql`${wfcSeatReservations.startsAt} <= clock_timestamp()`,
        sql`${wfcSeatReservations.endsAt} > clock_timestamp()`,
      ),
    )
    .orderBy(sql`${wfcSeatReservations.startsAt} DESC`);
  for (const claim of rows) {
    // W3/W4: a pass whose payment went back (refund or provider chargeback) is
    // frozen with its credit.
    if (await wfcVisitPassFrozen(tx, tenantId, claim.membershipId)) continue;
    if (
      claim.membershipId === null &&
      claim.paymentLinkId !== null &&
      (await wfcPassLinkRefunded(tx, tenantId, claim.paymentLinkId))
    )
      continue;
    return claim;
  }
  return null;
}

/**
 * The most credit an order may take: the food and drink share of what it sold
 * without tax and service charge, after the discount, rounded down (the
 * discount is shared by line value). A line is food or drink when its menu item
 * has a kitchen or bar station (`station_type`, or the station it is routed
 * to); anything else (facility, retail, voucher, deposit) is not. 0 when no
 * line is marked.
 */
export async function wfcFnbCapOfOrder(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<number> {
  const result = await tx.execute(sql`
    SELECT o.subtotal_idr, o.discount_idr, o.service_charge_idr, o.tax_idr,
           o.prices_include_tax,
           coalesce((
             SELECT sum(i.line_total_idr)
               FROM order_items i
               JOIN menu_items m
                 ON m.tenant_id = i.tenant_id AND m.id = i.menu_item_id
               LEFT JOIN stations s
                 ON s.tenant_id = m.tenant_id AND s.id = m.station_id
              WHERE i.tenant_id = o.tenant_id AND i.order_id = o.id
                AND i.status <> 'voided'
                AND coalesce(m.station_type, s.type) IS NOT NULL
           ), 0)::text AS fnb_idr
      FROM orders o
     WHERE o.tenant_id = ${tenantId}::uuid AND o.id = ${ulidToUuid(orderId)}::uuid
  `);
  const row = result.rows[0];
  if (!row) return 0;
  const subtotal = BigInt(String(row.subtotal_idr));
  const discount = BigInt(String(row.discount_idr));
  const gross =
    row.prices_include_tax === true
      ? subtotal -
        BigInt(String(row.service_charge_idr)) -
        BigInt(String(row.tax_idr))
      : subtotal;
  const fnb = BigInt(String(row.fnb_idr));
  const net = gross - discount;
  if (subtotal <= 0n || fnb <= 0n || net <= 0n) return 0;
  const cap = (net * fnb) / subtotal;
  return Number(cap > net ? net : cap);
}

/**
 * The ledger guard refuses with a check violation (23514) when another move of
 * the claim got there first; answer it as a refusal (409). Null for any other
 * error.
 */
export function guardRefusal(error: unknown): HttpError | null {
  const code =
    (error as { code?: string; cause?: { code?: string } } | null)?.cause
      ?.code ?? (error as { code?: string } | null)?.code;
  return code === "23514"
    ? refused(
        "WFC_CREDIT_NOTHING_TO_SPEND",
        "Kredit baru saja dipakai di pesanan lain; coba lagi.",
      )
    : null;
}

/**
 * After a void of a line or a discount reprices a bill that already took
 * credit: the credit may never exceed the food and drink share of the new
 * bill (the cap at the tender). Throws 409 with nothing to undo, the caller's
 * transaction rolls back. A bill with no credit is untouched.
 */
export async function assertWfcCreditWithinCap(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<void> {
  const used = await tx.execute(sql`
    SELECT coalesce(sum(amount_idr), 0)::text AS used
      FROM pos_order_tenders
     WHERE tenant_id = ${tenantId}::uuid AND order_id = ${ulidToUuid(orderId)}::uuid
       AND method = 'wfc_credit' AND status = 'captured'
  `);
  const credit = asNumber(used.rows[0]?.used);
  if (credit <= 0) return;
  if (credit > (await wfcFnbCapOfOrder(tx, tenantId, orderId)))
    throw refused(
      "WFC_CREDIT_OVER_FNB",
      "Kredit WFC pada pesanan ini melebihi porsi makanan dan minuman setelah perubahan; perubahan ditolak.",
    );
}

const refused = (code: string, message: string) =>
  new HttpError(409, code, message);

/**
 * Settles a `wfc_credit` tender inside the order transaction (order row locked
 * by the caller): prices it, writes the ledger row keyed by the new tender id
 * and returns the tender's amount. Refuses with a 409 when nothing can be
 * spent, writing nothing.
 */
export async function settleWfcCreditTender(
  tx: Tx,
  context: ScopedTenantContext,
  input: {
    orderId: string;
    outletId: string;
    /** Remaining balance of the bill: the ceiling of this tender. */
    remainingIdr: number;
  },
): Promise<{ amountIdr: number; tenderId: string }> {
  if (getEdgeRuntimeState().edgeMode || process.env.EDGE_MODE === "true")
    throw refused(
      "WFC_CREDIT_NEEDS_CLOUD",
      "Kredit WFC hanya bisa dipakai saat terhubung ke server pusat.",
    );
  const tenantId = context.tenant.tenantId;
  if (await isTrainingOrder(tx, tenantId, input.orderId))
    throw refused(
      "WFC_CREDIT_TRAINING_REFUSED",
      "Pesanan latihan tidak bisa memakai kredit WFC.",
    );
  const [order] = await tx
    .select({
      customerProfileId: orders.customerProfileId,
      customerAttachedVia: orders.customerAttachedVia,
    })
    .from(orders)
    .where(
      and(
        eq(orders.tenantId, tenantId),
        eq(orders.id, input.orderId),
        eq(orders.outletId, outletIdSchema.parse(input.outletId)),
      ),
    );
  if (!order?.customerProfileId)
    throw new CoreError("CONFLICT", "Pesanan ini tidak punya member.");
  if (
    !order.customerAttachedVia ||
    !MEMBER_PROOF_VIA.has(order.customerAttachedVia)
  )
    throw refused(
      "WFC_CREDIT_NEED_MEMBER_PROOF",
      "Minta member memindai QR member atau masuk lewat aplikasi untuk memakai kredit.",
    );
  const claim = await findSpendableWfcClaim(
    tx,
    tenantId,
    input.outletId,
    order.customerProfileId,
  );
  if (!claim)
    throw refused(
      "WFC_CREDIT_NO_CLAIM",
      "Member ini tidak punya kursi WFC yang sedang berjalan dan sudah check-in.",
    );
  const cap = await wfcFnbCapOfOrder(tx, tenantId, input.orderId);
  const used = await tx.execute(sql`
    SELECT coalesce(sum(amount_idr), 0)::text AS used
      FROM pos_order_tenders
     WHERE tenant_id = ${tenantId}::uuid AND order_id = ${ulidToUuid(input.orderId)}::uuid
       AND method = 'wfc_credit' AND status = 'captured'
  `);
  const room = cap - asNumber(used.rows[0]?.used);
  const balance = await wfcCreditBalance(tx, tenantId, claim.id);
  const amountIdr = Math.min(input.remainingIdr, room, balance);
  if (amountIdr <= 0)
    throw refused(
      "WFC_CREDIT_NOTHING_TO_SPEND",
      cap <= 0
        ? "Pesanan ini tidak memuat makanan atau minuman yang bisa dibayar kredit."
        : "Tidak ada kredit yang bisa dipakai untuk pesanan ini.",
    );
  const tenderId = randomUUID();
  // The guard locks the claim's ledger and refuses anything over the balance
  // (a second cashier who read the same balance): a 409, never a 500.
  try {
    await tx.insert(wfcCreditEntries).values({
      tenantId,
      outletId: claim.outletId,
      reservationId: claim.id,
      customerProfileId: claim.customerProfileId,
      type: "redeem",
      amountIdr: idr(amountIdr),
      sourceId: tenderId,
    });
  } catch (error) {
    throw guardRefusal(error) ?? error;
  }
  return { amountIdr, tenderId };
}

// ---- Give back ----------------------------------------------------------------

/**
 * Voids every captured `wfc_credit` tender of an order that was not paid in
 * money and gives the credit back (CTO 2 Dec): once, only on the claim's
 * business day; when the slot has ended the restored credit expires at once;
 * on a later day nothing is restored and a Finance follow-up is audited. The
 * credit is never paid out. Run before the order turns final.
 */
export async function restoreWfcCreditTenders(
  tx: Tx,
  context: ScopedTenantContext,
  input: {
    orderId: string;
    outletId: string;
    tenders: readonly TenderRow[];
    actorUserId: string;
    now: Date;
  },
): Promise<void> {
  const tenantId = context.tenant.tenantId;
  const credit = input.tenders.filter(
    (tender) => tender.status === "captured" && tender.method === "wfc_credit",
  );
  for (const tender of credit) {
    await restoreOneWfcCredit(tx, context, {
      tenderId: tender.id,
      outletId: input.outletId,
      actorUserId: input.actorUserId,
      now: input.now,
    });
    await tx
      .update(posOrderTenders)
      .set({ status: "voided", resolvedAt: input.now, updatedAt: input.now })
      .where(
        and(
          eq(posOrderTenders.tenantId, tenantId),
          eq(posOrderTenders.orderId, input.orderId),
          eq(posOrderTenders.id, tender.id),
          eq(posOrderTenders.status, "captured"),
        ),
      );
  }
}

/** Gives one tender's credit back under the rules above; safe to repeat. */
export async function restoreOneWfcCredit(
  tx: Tx,
  context: ScopedTenantContext,
  input: {
    tenderId: string;
    outletId: string;
    actorUserId: string | null;
    now: Date;
  },
): Promise<"restored" | "expired" | "finance" | "none"> {
  const tenantId = context.tenant.tenantId;
  const [redeem] = await tx
    .select()
    .from(wfcCreditEntries)
    .where(
      and(
        eq(wfcCreditEntries.tenantId, tenantId),
        eq(wfcCreditEntries.type, "redeem"),
        eq(wfcCreditEntries.sourceId, input.tenderId),
      ),
    );
  if (!redeem) return "none";
  const [done] = await tx
    .select({ id: wfcCreditEntries.id })
    .from(wfcCreditEntries)
    .where(
      and(
        eq(wfcCreditEntries.tenantId, tenantId),
        eq(wfcCreditEntries.type, "restore"),
        eq(wfcCreditEntries.sourceId, input.tenderId),
      ),
    );
  if (done) return "none";
  const [claim] = await tx
    .select()
    .from(wfcSeatReservations)
    .where(
      and(
        eq(wfcSeatReservations.tenantId, tenantId),
        eq(wfcSeatReservations.id, redeem.reservationId),
      ),
    );
  if (!claim) return "none";
  // The database clock decides the day and the slot's end, never the caller's.
  const [clock] = (await tx.execute(sql`SELECT clock_timestamp() AS now`)).rows;
  const dbNow = new Date(String(clock?.now));
  const today = await wfcBusinessDate(tx, context, input.outletId, dbNow);
  if (today !== claim.businessDate) {
    // A later day: the credit does not come back and never becomes money.
    await auditFacility(tx, context, input.actorUserId, dbNow, {
      action: "wfc_credit.restore_needs_finance",
      objectType: "wfc_claim",
      objectId: claim.id,
      outletId: claim.outletId,
      before: null,
      after: { status: "held", creditIdr: redeem.amountIdr },
    });
    return "finance";
  }
  await tx.insert(wfcCreditEntries).values({
    tenantId,
    outletId: redeem.outletId,
    reservationId: redeem.reservationId,
    customerProfileId: redeem.customerProfileId,
    type: "restore",
    amountIdr: redeem.amountIdr,
    sourceId: input.tenderId,
  });
  // The slot is over: the credit that came back is gone at once.
  if (dbNow >= claim.endsAt) {
    const balance = await wfcCreditBalance(tx, tenantId, claim.id);
    if (balance > 0)
      await tx.insert(wfcCreditEntries).values({
        tenantId,
        outletId: redeem.outletId,
        reservationId: redeem.reservationId,
        customerProfileId: redeem.customerProfileId,
        type: "expire",
        amountIdr: idr(balance),
      });
    return "expired";
  }
  return "restored";
}
