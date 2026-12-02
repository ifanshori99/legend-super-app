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
// - A refund filed by a person (requester not `system:*`) after the POS refund
//   covers it, whatever it was meant for, but only once per payment: it is
//   spent on the oldest POS refund first and only on POS refunds created
//   before it. Recovery, QR, facility and the other system refunds never cover.
// - A DP release (`pos_deposit_refunds`) is a gateway part like a payment line.
// - legend-e20gv: a part finance marked as paid back by transfer (an APPROVED
//   `pos_gateway_manual_closes` row, proposed and approved by two people)
//   leaves the owed amount by what was marked. A proposed or rejected mark
//   changes nothing. A refund filed for the intent afterwards cannot pay it
//   again: the intent cap holds the marked money (`refundableBalance`).
import { and, desc, eq, or, sql } from "drizzle-orm";
import { encodeCursor, type ScopedTenantContext } from "@starter/shared/core";
import * as contract from "@starter/shared/payment/admin";
import { tenderBucket } from "@starter/shared/pos";
import type { z } from "zod";
import { db } from "../db/index.ts";
import {
  posDepositRefunds,
  posGatewayManualCloses,
  posOrderRefunds,
} from "../db/schema/index.ts";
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

/** Gateway money of a POS refund: lines per intent, plus its DP release parts. */
async function wantedOf(
  tx: Tx,
  row: RefundRow,
): Promise<{ byIntent: Map<string, number>; withoutIntent: number }> {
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
  // legend-4itg8 review: a DP release part is filed through the same request
  // (key per POS refund + intent) but is not a payment line.
  const deposits = await tx
    .select({
      paymentIntentId: posDepositRefunds.paymentIntentId,
      amountIdr: posDepositRefunds.amountIdr,
    })
    .from(posDepositRefunds)
    .where(
      and(
        eq(posDepositRefunds.tenantId, row.tenantId),
        eq(posDepositRefunds.posRefundId, row.id),
      ),
    );
  for (const part of deposits)
    if (Number(part.amountIdr) > 0)
      byIntent.set(
        part.paymentIntentId,
        (byIntent.get(part.paymentIntentId) ?? 0) + Number(part.amountIdr),
      );
  return { byIntent, withoutIntent };
}

/** What the system's own request of (POS refund, intent) leaves owed. */
async function ownOwed(
  tx: Tx,
  row: RefundRow,
  intentId: string,
  wanted: number,
) {
  const filed = await filedRequest(tx, row.tenantId, row.id, intentId);
  if (!filed.found) return null;
  const failed = filed.status === "failed";
  const live = filed.refundId !== null && !failed ? filed.amountIdr : 0;
  return {
    refundId: filed.refundId,
    failed,
    filedIdr: Math.min(wanted, live),
    owedIdr: wanted - Math.min(wanted, live),
  };
}

/**
 * How much of what each POS refund still owes on `intentId` is covered by a
 * refund a person filed for the intent (a refund whose requester is not a
 * `system:*` actor: the other system requesters pay other debts). Rules that
 * limit what is closed (legend-4itg8 review):
 * - a person's refund covers only POS refunds created before it;
 * - it is used once per payment: its amount is spent on the oldest POS refund
 *   first, then the next, never on two at once.
 * The POS refunds taken into account are those of the same order and those
 * that released DP from this intent, so one person's refund is never spent
 * twice among them.
 * The cache is keyed per intent and relies on the rule that one POS intent
 * pays one order, except DP (`pos-order-payment.ts:691`). If a bill can later
 * be split or merged so that two orders share an intent, this set must be
 * built from ALL POS refunds whose `lines` name that intent, or one person's
 * refund could be spent twice.
 */
async function coveredByPeople(
  tx: Tx,
  row: RefundRow,
  intentId: string,
  cache: Map<string, Map<string, number>>,
): Promise<Map<string, number>> {
  const cached = cache.get(intentId);
  if (cached) return cached;
  // Microsecond epoch: a person's refund and the POS refund can be created in
  // the same millisecond, which a JS Date cannot tell apart.
  const refunds = await tx
    .select({
      refund: posOrderRefunds,
      micros: sql<string>`(extract(epoch from ${posOrderRefunds.createdAt}) * 1000000)::bigint::text`,
    })
    .from(posOrderRefunds)
    .where(
      and(
        eq(posOrderRefunds.tenantId, row.tenantId),
        or(
          eq(posOrderRefunds.orderId, row.orderId),
          sql`${posOrderRefunds.id} IN (
            SELECT pos_refund_id FROM pos_deposit_refunds
             WHERE tenant_id = ${row.tenantId}
               AND payment_intent_id = ${intentId}::uuid)`,
        ),
      ),
    )
    .orderBy(posOrderRefunds.createdAt, posOrderRefunds.id);
  const pending: { id: string; createdAt: bigint; owed: number }[] = [];
  for (const { refund, micros } of refunds) {
    const wanted = (await wantedOf(tx, refund)).byIntent.get(intentId) ?? 0;
    if (wanted <= 0) continue;
    const own = await ownOwed(tx, refund, intentId, wanted);
    if (!own) continue;
    // What an approved manual close took is already paid back by hand: a
    // person's refund must not be spent on it, only on what is still owed.
    const owed = Math.max(
      0,
      own.owedIdr - ((await approvedClosesOf(tx, refund)).get(intentId) ?? 0),
    );
    if (owed > 0)
      pending.push({ id: refund.id, createdAt: BigInt(micros), owed });
  }
  const closers = await tx.execute(sql`
    SELECT amount_idr::text AS amount,
           (extract(epoch from created_at) * 1000000)::bigint::text AS micros
      FROM payment_refunds
     WHERE tenant_id = ${row.tenantId}
       AND payment_intent_id = ${intentId}::uuid
       AND unallocated_fund_id IS NULL
       AND status <> 'failed'
       AND requested_by NOT LIKE 'system:%'
     ORDER BY created_at, id
  `);
  const covered = new Map<string, number>();
  for (const closer of closers.rows) {
    let left = Number(closer.amount);
    const closedAt = BigInt(String(closer.micros));
    for (const part of pending) {
      if (left <= 0) break;
      if (part.owed <= 0 || part.createdAt >= closedAt) continue;
      const take = Math.min(left, part.owed);
      part.owed -= take;
      left -= take;
      covered.set(part.id, (covered.get(part.id) ?? 0) + take);
    }
  }
  cache.set(intentId, covered);
  return covered;
}

/** What approved manual closes took off each part of one POS refund (key: intent id, or `""` for the part without intent). */
async function approvedClosesOf(
  tx: Tx,
  row: RefundRow,
): Promise<Map<string, number>> {
  const closes = await tx
    .select({
      paymentIntentId: posGatewayManualCloses.paymentIntentId,
      total: sql<string>`sum(${posGatewayManualCloses.amountIdr})::text`,
    })
    .from(posGatewayManualCloses)
    .where(
      and(
        eq(posGatewayManualCloses.tenantId, row.tenantId),
        eq(posGatewayManualCloses.posRefundId, row.id),
        eq(posGatewayManualCloses.status, "approved"),
      ),
    )
    .groupBy(posGatewayManualCloses.paymentIntentId);
  return new Map(
    closes.map((close) => [close.paymentIntentId ?? "", Number(close.total)]),
  );
}

/** The owed gateway parts of one POS refund row. */
async function itemsOf(
  tx: Tx,
  row: RefundRow,
  cache: Map<string, Map<string, number>>,
): Promise<Item[]> {
  const { byIntent, withoutIntent } = await wantedOf(tx, row);
  const base = {
    posRefundId: row.id,
    orderId: row.orderId,
    outletId: row.outletId,
    refundedAt: row.refundedAt.toISOString(),
  };
  const items: Item[] = [];
  const closed = await approvedClosesOf(tx, row);
  const noIntentOwed = withoutIntent - (closed.get("") ?? 0);
  if (noIntentOwed > 0)
    items.push(
      contract.posGatewayRefundFollowupViewSchema.parse({
        ...base,
        paymentIntentId: null,
        refundId: null,
        reason: "no_intent",
        wantedIdr: withoutIntent,
        filedIdr: 0,
        owedIdr: noIntentOwed,
      }),
    );
  for (const [intentId, wanted] of byIntent) {
    const own = await ownOwed(tx, row, intentId, wanted);
    if (!own || own.owedIdr <= 0) continue;
    const covered =
      (await coveredByPeople(tx, row, intentId, cache)).get(row.id) ?? 0;
    // What is closed by hand comes off first; a person's refund covers only
    // the rest (it was spent on that rest in `coveredByPeople`).
    const open = Math.max(0, own.owedIdr - (closed.get(intentId) ?? 0));
    const owed = open - Math.min(open, covered);
    if (owed <= 0) continue;
    items.push(
      contract.posGatewayRefundFollowupViewSchema.parse({
        ...base,
        paymentIntentId: intentId,
        refundId: own.refundId,
        reason: own.failed ? "request_failed" : "cap_shortfall",
        wantedIdr: wanted,
        filedIdr: own.filedIdr,
        owedIdr: owed,
      }),
    );
  }
  return items;
}

/**
 * legend-e20gv: what one part of one POS refund (per intent, or `null` for the
 * part without intent) still owes right now, derived exactly like the list. The
 * caller holds the locks that make it final (order, intent).
 */
export async function owedPartOf(
  tx: Tx,
  row: RefundRow,
  paymentIntentId: string | null,
): Promise<Item | null> {
  const items = await itemsOf(tx, row, new Map());
  return items.find((item) => item.paymentIntentId === paymentIntentId) ?? null;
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
    const cache = new Map<string, Map<string, number>>();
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
            sql`(EXISTS (
              SELECT 1 FROM jsonb_array_elements(${posOrderRefunds.lines}) line
               WHERE line->>'method' IN (${methods}))
              OR EXISTS (
                SELECT 1 FROM pos_deposit_refunds deposit
                 WHERE deposit.tenant_id = ${posOrderRefunds.tenantId}
                   AND deposit.pos_refund_id = ${posOrderRefunds.id}))`,
          ),
        )
        .orderBy(desc(posOrderRefunds.refundedAt), desc(posOrderRefunds.id))
        .limit(take);
      for (const [index, row] of rows.entries()) {
        scanned += 1;
        last = row;
        data.push(...(await itemsOf(tx, row, cache)));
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
