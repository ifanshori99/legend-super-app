// Brief 1270 card W3: what a WFC pass holds of a payment, read by the WS-05
// refund guards (payment-admin.service.ts). Standalone (no service imports) so
// the payment layer can read it without an import cycle.
//
// - A payment whose link funds a seat claim is a pass payment. Its money moves
//   through the WFC rules (wfc-refund.service.ts): a cancellation the rules
//   refund, a late payment, or the provider itself. Finance refunds it by
//   hand (`createRefund`, the refundable list) only once the claim is
//   cancelled, and only what no refund covers yet (W3 review P2, CTO).
// - A claim that holds or used its seat (confirmed, checked in, completed, no
//   show) holds its money: paid less refunded. A cancelled claim holds
//   nothing; its refund (when the rules give one) was filed by the system.
//   The credit part is held with the seat fee: in release 1 a pass is refunded
//   only whole and only before its slot starts (credit untouched).
// - A monthly pass (W4, `wfc_memberships`) is read the same way: an active
//   pass holds what it was paid, a cancelled one holds nothing (W4 review P1).
import { sql } from "drizzle-orm";
import type { Tx } from "./permission-resolver.ts";
import { providerRefundedForeignIdrSql } from "./payment-provider-refunded-foreign-sql.ts";

/** Statuses in which a claim keeps the money it was paid. */
const HOLDING_STATUSES = sql`('confirmed', 'checked_in', 'completed', 'no_show')`;

/**
 * Every row a WFC link funds: seat claims and monthly passes (W4), with
 * whether the row keeps its money now.
 */
const FUNDED_ROWS = sql`(
  SELECT tenant_id, payment_link_id, status, paid_idr, refunded_idr,
         status IN ${HOLDING_STATUSES} AS holding
    FROM wfc_seat_reservations
   WHERE payment_link_id IS NOT NULL
  UNION ALL
  SELECT tenant_id, payment_link_id, status, paid_idr, refunded_idr,
         status = 'active' AS holding
    FROM wfc_memberships
   WHERE payment_link_id IS NOT NULL
)`;

/** Money of the intent's link a claim still holds (0 when none). */
export async function wfcPassInUseOfIntent(
  tx: Tx,
  tenantId: string,
  intentId: string,
): Promise<bigint> {
  const result = await tx.execute(sql`
    SELECT coalesce(sum(c.paid_idr - c.refunded_idr), 0)::text AS held
      FROM ${FUNDED_ROWS} c
      JOIN payment_intents i
        ON i.tenant_id = c.tenant_id AND i.payment_link_id = c.payment_link_id
     WHERE i.tenant_id = ${tenantId}
       AND i.id = ${intentId}::uuid
       AND c.holding
  `);
  return BigInt(String(result.rows[0]?.held ?? "0"));
}

/**
 * What staff may still refund by hand of the pass the intent pays: null when
 * the intent pays no pass; 0 unless the claim (or monthly pass) is cancelled; else what the claim
 * was paid less every refund of its link that is not failed (live or
 * completed, ours) and less what the provider refunded on its own. Read under
 * the intent row lock the refund writer holds.
 */
export async function wfcPassRefundRoom(
  tx: Tx,
  intent: { tenantId: string; paymentLinkId: string | null },
): Promise<bigint | null> {
  if (intent.paymentLinkId === null) return null;
  const result = await tx.execute(sql`
    SELECT c.status,
           (c.paid_idr
            - coalesce((SELECT sum(r.amount_idr)
                          FROM payment_refunds r
                          JOIN payment_intents ri
                            ON ri.tenant_id = r.tenant_id AND ri.id = r.payment_intent_id
                         WHERE r.tenant_id = c.tenant_id
                           AND ri.payment_link_id = c.payment_link_id
                           AND r.status <> 'failed'
                           AND r.unallocated_fund_id IS NULL), 0)
            - coalesce((SELECT sum(${providerRefundedForeignIdrSql(sql`pi.tenant_id`, sql`pi.id`)})
                          FROM payment_intents pi
                         WHERE pi.tenant_id = c.tenant_id
                           AND pi.payment_link_id = c.payment_link_id), 0))::text AS room
      FROM ${FUNDED_ROWS} c
     WHERE c.tenant_id = ${intent.tenantId}
       AND c.payment_link_id = ${intent.paymentLinkId}::uuid
     LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return null;
  if (row.status !== "cancelled") return 0n;
  const room = BigInt(String(row.room));
  return room > 0n ? room : 0n;
}

/**
 * Whether money left a monthly pass's link (W4 review P2, CTO 2 Dec): a refund
 * of ours that did not fail (not of a parked fund) or any refund the provider
 * made on its own. Such a pass is frozen: no visit is booked (the claim guard
 * has the last word) and none is checked in; a no-show is still recorded.
 */
export async function wfcPassLinkRefunded(
  tx: Tx,
  tenantId: string,
  linkId: string,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM payment_intents i
       WHERE i.tenant_id = ${tenantId}
         AND i.payment_link_id = ${linkId}::uuid
         AND (EXISTS (SELECT 1 FROM payment_refunds r
                       WHERE r.tenant_id = i.tenant_id
                         AND r.payment_intent_id = i.id
                         AND r.status <> 'failed'
                         AND r.unallocated_fund_id IS NULL)
              OR EXISTS (SELECT 1 FROM payment_provider_refunds p
                          WHERE p.tenant_id = i.tenant_id
                            AND p.payment_intent_id = i.id))
    ) AS refunded
  `);
  return result.rows[0]?.refunded === true;
}

/**
 * Whether the monthly pass a visit belongs to is frozen (see above); false for
 * a claim that is not a monthly visit.
 */
export async function wfcVisitPassFrozen(
  tx: Tx,
  tenantId: string,
  membershipId: string | null,
): Promise<boolean> {
  if (membershipId === null) return false;
  const result = await tx.execute(sql`
    SELECT payment_link_id::text AS link
      FROM wfc_memberships
     WHERE tenant_id = ${tenantId} AND id = ${membershipId}::uuid
  `);
  const link = result.rows[0]?.link;
  // A visit of a pass without a link cannot exist (guard); refuse it anyway.
  if (typeof link !== "string") return true;
  return wfcPassLinkRefunded(tx, tenantId, link);
}
