// Brief 1275 card W6: which members hold a live WFC pass right now, read by the
// Wi-Fi quota (wifi-quota.service.ts) and the minimum spend reminder
// (wfc-min-spend.service.ts). One definition, so the two never disagree.
//
// A pass is live while its slot runs (`starts_at <= now < ends_at`) and the
// claim is `confirmed` or `checked_in` (paid in full; the claim guard proves
// it). A pending, cancelled, refunded, no-show or completed claim is not live,
// and neither is a visit of a monthly pass whose money left its link (frozen,
// `wfcVisitPassFrozen`). When in doubt the pass is not live: it only ever adds
// Wi-Fi time and spares a reminder, it never moves money.
import { sql } from "drizzle-orm";
import type { Tx } from "./permission-resolver.ts";
import { wfcVisitPassFrozen } from "./wfc-refund-hold.ts";

export type LiveWfcPass = {
  customerProfileId: string;
  /** Account of the member; null on a profile closed by a merge. */
  userId: string | null;
  startsAt: Date;
  endsAt: Date;
  /** Whole minutes of the slot (the product's length). */
  slotMinutes: number;
};

/** Live passes of seats in one zone; narrow to one member with `customerProfileId`. */
export async function liveWfcPasses(
  tx: Tx,
  input: {
    tenantId: string;
    outletId: string;
    zoneId: string;
    now: Date;
    customerProfileId?: string;
  },
): Promise<LiveWfcPass[]> {
  const result = await tx.execute(sql`
    SELECT r.customer_profile_id::text AS customer_profile_id,
           p.user_id AS user_id,
           r.membership_id::text AS membership_id,
           (extract(epoch FROM r.starts_at) * 1000)::bigint::text AS starts_ms,
           (extract(epoch FROM r.ends_at) * 1000)::bigint::text AS ends_ms
      FROM wfc_seat_reservations r
      JOIN wfc_seats s
        ON s.tenant_id = r.tenant_id AND s.outlet_id = r.outlet_id AND s.id = r.seat_id
      JOIN customer_profiles p
        ON p.tenant_id = r.tenant_id AND p.id = r.customer_profile_id
     WHERE r.tenant_id = ${input.tenantId}
       AND r.outlet_id = ${input.outletId}
       AND s.zone_id = ${input.zoneId}::uuid
       AND r.status IN ('confirmed', 'checked_in')
       AND r.starts_at <= ${input.now.toISOString()}::timestamptz
       AND r.ends_at > ${input.now.toISOString()}::timestamptz
       ${
         input.customerProfileId === undefined
           ? sql``
           : sql`AND r.customer_profile_id = ${input.customerProfileId}::uuid`
       }
  `);
  const passes: LiveWfcPass[] = [];
  for (const row of result.rows) {
    const membershipId =
      typeof row.membership_id === "string" ? row.membership_id : null;
    if (await wfcVisitPassFrozen(tx, input.tenantId, membershipId)) continue;
    const startsAt = new Date(Number(row.starts_ms));
    const endsAt = new Date(Number(row.ends_ms));
    passes.push({
      customerProfileId: String(row.customer_profile_id),
      userId: typeof row.user_id === "string" ? row.user_id : null,
      startsAt,
      endsAt,
      slotMinutes: Math.max(
        0,
        Math.floor((endsAt.getTime() - startsAt.getTime()) / 60_000),
      ),
    });
  }
  return passes;
}
