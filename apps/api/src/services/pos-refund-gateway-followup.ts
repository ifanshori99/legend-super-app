// legend-4itg8: the online (gateway) part of a POS refund that nobody paid yet.
//
// `requestPosRefundGatewayPart` (pos-refund-gateway.ts) files a `system:pos`
// WS-05 refund request per payment intent, but money can still stay owed with
// only an audit row or a dead request behind it:
// - `cap_shortfall`: the cap left less than the POS refund asked for (nothing
//   or less was filed);
// - `no_intent`: a gateway line names no payment intent (no refund can be
//   filed for it);
// - `request_failed`: the request was rejected, expired or failed.
// The list is derived on every read (no table), like `listRefundFollowups`: a
// part leaves it when a pending, approved or completed refund covers the money,
// be it the request itself or one a person files for the intent after the POS
// refund. What is owed never exceeds the gateway part the POS refund asked for.
//
// Restrictions (rules that limit payment, "jangan sampai rugi"):
// - An intent the filer never wrote a key for is not listed: a terminal (EDC)
//   transaction (that money was returned at the terminal), or a refund from
//   before the filer existed (an admin handled it by hand).
// - A gateway line with neither tender nor intent id is the legacy shape and is
//   not listed; only a line that names its tender but no intent is.
// - A refund filed by a person after the POS refund covers it up to its own
//   amount, whatever it was meant for: the list shows less, never more.
import { and, desc, eq, sql } from "drizzle-orm";
import { encodeCursor, type ScopedTenantContext } from "@starter/shared/core";
import * as contract from "@starter/shared/payment/admin";
import { tenderBucket } from "@starter/shared/pos";
import type { z } from "zod";
import { db } from "../db/index.ts";
import { posOrderRefunds } from "../db/schema/index.ts";
import { withTenant } from "../db/tenant.ts";
import { authorize } from "./payment-admin.service.ts";
import { parseFollowupCursor } from "./system-refund-followup.ts";
import type { Tx } from "./permission-resolver.ts";
import { posRefundGatewayKey } from "./pos-refund-gateway.ts";

/** Most POS refund rows one list request reads (cost bound per call). */
export const MAX_POS_GATEWAY_FOLLOWUP_SCAN = 500;

/** Tender methods that settle into the gateway bucket (see `tenderBucket`). */
const GATEWAY_METHODS = ["qris", "va", "ewallet", "card"] as const;

type Item = z.infer<typeof contract.posGatewayRefundFollowupViewSchema>;
type RefundRow = typeof posOrderRefunds.$inferSelect;

/**
 * The refund request the filer wrote for (POS refund, intent): `found` is
 * false when the filer never ran for it (EDC intent, legacy refund).
 */
async function filedRequest(
  tx: Tx,
  tenantId: string,
  posRefundId: string,
  intentId: string,
): Promise<{
  found: boolean;
  refundId: string | null;
  amountIdr: number;
  status: string | null;
}> {
  const result = await tx.execute(sql`
    SELECT r.id::text AS refund_id, r.amount_idr::text AS amount, r.status
      FROM payment_admin_idempotency k
      LEFT JOIN payment_refunds r ON r.tenant_id = k.tenant_id
        AND r.id::text = k.response->>'refundId'
     WHERE k.tenant_id = ${tenantId}
       AND k.key = ${posRefundGatewayKey(posRefundId, intentId)}
  `);
  const row = result.rows[0];
  if (!row) return { found: false, refundId: null, amountIdr: 0, status: null };
  return {
    found: true,
    refundId: row.refund_id === null ? null : String(row.refund_id),
    amountIdr: Number(row.amount ?? 0),
    status: row.status === null ? null : String(row.status),
  };
}

/**
 * What a person filed for the intent after the POS refund, still live or paid
 * (the system's own requests are counted through the key, not here).
 */
async function filedByPeople(
  tx: Tx,
  tenantId: string,
  intentId: string,
  after: Date,
): Promise<number> {
  const result = await tx.execute(sql`
    SELECT coalesce(sum(amount_idr), 0)::text AS covered
      FROM payment_refunds
     WHERE tenant_id = ${tenantId}
       AND payment_intent_id = ${intentId}::uuid
       AND unallocated_fund_id IS NULL
       AND status <> 'failed'
       AND requested_by <> 'system:pos'
       AND created_at > ${after.toISOString()}::timestamptz
  `);
  return Number(result.rows[0]?.covered ?? 0);
}

/** The owed gateway parts of one POS refund row. */
async function itemsOf(tx: Tx, row: RefundRow): Promise<Item[]> {
  const byIntent = new Map<string, number>();
  let withoutIntent = 0;
  for (const line of row.lines) {
    if (
      line.amountIdr <= 0 ||
      !(GATEWAY_METHODS as readonly string[]).includes(line.method) ||
      tenderBucket(line.method as never) !== "gateway"
    )
      continue;
    if (line.paymentIntentId)
      byIntent.set(
        line.paymentIntentId,
        (byIntent.get(line.paymentIntentId) ?? 0) + line.amountIdr,
      );
    else if (line.tenderId) withoutIntent += line.amountIdr;
  }
  const base = {
    posRefundId: row.id,
    orderId: row.orderId,
    outletId: row.outletId,
    refundedAt: row.refundedAt.toISOString(),
  };
  const items: Item[] = [];
  if (withoutIntent > 0)
    items.push(
      contract.posGatewayRefundFollowupViewSchema.parse({
        ...base,
        paymentIntentId: null,
        refundId: null,
        reason: "no_intent",
        wantedIdr: withoutIntent,
        filedIdr: 0,
        owedIdr: withoutIntent,
      }),
    );
  for (const [intentId, wanted] of byIntent) {
    const filed = await filedRequest(tx, row.tenantId, row.id, intentId);
    if (!filed.found) continue;
    const failed = filed.status === "failed";
    const live = filed.refundId !== null && !failed ? filed.amountIdr : 0;
    const covered = await filedByPeople(
      tx,
      row.tenantId,
      intentId,
      row.createdAt,
    );
    const owed = wanted - Math.min(wanted, live + covered);
    if (owed <= 0) continue;
    items.push(
      contract.posGatewayRefundFollowupViewSchema.parse({
        ...base,
        paymentIntentId: intentId,
        refundId: filed.refundId,
        reason: failed ? "request_failed" : "cap_shortfall",
        wantedIdr: wanted,
        filedIdr: Math.min(wanted, live),
        owedIdr: owed,
      }),
    );
  }
  return items;
}

/**
 * Gateway parts of POS refunds the guest is still owed, newest POS refund
 * first. Needs the refund read permission, tenant-wide or at the outlet asked
 * for (same as the other WS-05 follow-up lists). Rows are scanned in batches
 * until the page is full; a page ends after the POS refund that fills it, so
 * it can hold a few more parts than `limit` when one refund has several
 * intents.
 */
export async function listPosGatewayRefundFollowups(
  context: ScopedTenantContext,
  actor: string,
  query: z.infer<typeof contract.listPosGatewayRefundFollowups.query>,
) {
  return withTenant(db, context, async (tx) => {
    await authorize(
      tx,
      context,
      actor,
      "payment.transaction.view",
      query.outletId,
    );
    const tenantId = context.tenant.tenantId;
    let after: [string, string] | null = query.cursor
      ? parseFollowupCursor(query.cursor)
      : null;
    const methods = sql.join(
      GATEWAY_METHODS.map((name) => sql`${name}`),
      sql`, `,
    );
    const batch = Math.max(query.limit + 1, 50);
    const data: Item[] = [];
    let scanned = 0;
    let last: RefundRow | null = null;
    let more = false;
    while (scanned < MAX_POS_GATEWAY_FOLLOWUP_SCAN && !more) {
      const take = Math.min(batch, MAX_POS_GATEWAY_FOLLOWUP_SCAN - scanned);
      const rows: RefundRow[] = await tx
        .select()
        .from(posOrderRefunds)
        .where(
          and(
            eq(posOrderRefunds.tenantId, tenantId),
            query.outletId
              ? eq(posOrderRefunds.outletId, query.outletId)
              : undefined,
            after
              ? sql`(${posOrderRefunds.refundedAt}, ${posOrderRefunds.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`
              : undefined,
            sql`EXISTS (
              SELECT 1 FROM jsonb_array_elements(${posOrderRefunds.lines}) line
               WHERE line->>'method' IN (${methods}))`,
          ),
        )
        .orderBy(desc(posOrderRefunds.refundedAt), desc(posOrderRefunds.id))
        .limit(take);
      for (const [index, row] of rows.entries()) {
        scanned += 1;
        last = row;
        data.push(...(await itemsOf(tx, row)));
        if (data.length >= query.limit) {
          more = index < rows.length - 1 || rows.length === take;
          break;
        }
      }
      const tail = rows.at(-1);
      if (!tail || rows.length < take) break;
      after = [tail.refundedAt.toISOString(), tail.id];
    }
    // The page filled, or the scan cap ended the walk with rows left: continue
    // after the last row read (a capped page may be short or empty).
    const capped = scanned >= MAX_POS_GATEWAY_FOLLOWUP_SCAN;
    return {
      data,
      meta: {
        limit: query.limit,
        nextCursor:
          last && (more || capped)
            ? encodeCursor([last.refundedAt.toISOString(), last.id])
            : null,
      },
    };
  });
}
