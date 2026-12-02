// Brief 1270 card W3: what a WFC pass holds of a payment, read by the WS-05
// refund guards (payment-admin.service.ts). Standalone (no service imports) so
// the payment layer can read it without an import cycle.
//
// - A payment whose link funds a seat claim is a pass payment: staff never
//   refund it by hand (`createRefund` refuses it, the refundable list hides
//   it). Its money moves only through the WFC rules (wfc-refund.service.ts):
//   a cancellation the rules refund, a late payment, or the provider itself.
// - A claim that holds or used its seat (confirmed, checked in, completed, no
//   show) holds its money: paid less refunded. A cancelled claim holds
//   nothing; its refund (when the rules give one) was filed by the system.
//   The credit part is held with the seat fee: in release 1 a pass is refunded
//   only whole and only before its slot starts (credit untouched).
import { sql } from "drizzle-orm";
import type { Tx } from "./permission-resolver.ts";

/** Statuses in which a claim keeps the money it was paid. */
const HOLDING_STATUSES = sql`('confirmed', 'checked_in', 'completed', 'no_show')`;

/** Does the intent's payment link fund a WFC seat claim? */
export async function isWfcPassIntent(
  tx: Tx,
  intent: { tenantId: string; paymentLinkId: string | null },
): Promise<boolean> {
  if (intent.paymentLinkId === null) return false;
  const result = await tx.execute(sql`
    SELECT 1 FROM wfc_seat_reservations
     WHERE tenant_id = ${intent.tenantId}
       AND payment_link_id = ${intent.paymentLinkId}::uuid
     LIMIT 1
  `);
  return result.rows.length > 0;
}

/** Money of the intent's link a claim still holds (0 when none). */
export async function wfcPassInUseOfIntent(
  tx: Tx,
  tenantId: string,
  intentId: string,
): Promise<bigint> {
  const result = await tx.execute(sql`
    SELECT coalesce(sum(c.paid_idr - c.refunded_idr), 0)::text AS held
      FROM wfc_seat_reservations c
      JOIN payment_intents i
        ON i.tenant_id = c.tenant_id AND i.payment_link_id = c.payment_link_id
     WHERE i.tenant_id = ${tenantId}
       AND i.id = ${intentId}::uuid
       AND c.status IN ${HOLDING_STATUSES}
  `);
  return BigInt(String(result.rows[0]?.held ?? "0"));
}
