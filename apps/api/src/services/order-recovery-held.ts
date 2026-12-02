// legend-3yi4x (review 1281 of legend-77vru): an ORD-09 recovery refund held by
// an open refund hold (audit `blockedReason` `held_by_refund_hold`, nothing live
// filed) is derived here, once, for the two readers:
// - the finance follow-up list (`listHeldRecoveryFollowups`), so a guest who is
//   owed money is visible;
// - the worker sweep (`sweepHeldRecoveryRefunds`), which runs the refund again
//   when every hold of the order's payment is closed but nothing was filed
//   (a replay that failed, or one nobody ran).
// Nothing is stored: an issue leaves both as soon as a refund is filed for it,
// it is rejected, or the latest block says another reason.
import { sql } from "drizzle-orm";
import type { ScopedTenantContext } from "@starter/shared/core";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { logger } from "../lib/logger.ts";
import {
  AUDIT_BLOCKED,
  AUDIT_REFILE_BLOCKED,
  AUDIT_REPLAY_FAILED,
  HELD_BLOCK,
  replayHeldRecoveryRefunds,
} from "./order-recovery-refund.ts";
import type { Tx } from "./permission-resolver.ts";

/** Issues one sweep tick handles; the rest wait for the next tick. */
export const HELD_REPLAY_ISSUES_PER_TICK = 50;
/**
 * A hold closed this recently is left to the close itself (its own replay and
 * the event consumer run in the same breath); only older ones are swept.
 */
export const HELD_REPLAY_GRACE_SECONDS = 120;
/** Issues one list request computes (cost bound per call). */
export const MAX_HELD_LIST_SCAN = 200;

export type HeldIssueRow = {
  issueId: string;
  orderId: string;
  outletId: string;
  /** When the latest held audit row was written (database clock). */
  heldAt: Date;
  wantedIdr: number;
  /** The held replay failed after the latest held row. */
  replayFailed: boolean;
  openHoldId: string | null;
  closedHoldId: string | null;
  closedIntentId: string | null;
  /** Database clock: how long ago the last hold closed (null: none closed). */
  closedAgoSeconds: number | null;
};

const asDate = (value: unknown): Date =>
  value instanceof Date ? value : new Date(String(value));

export type HeldIssuesOptions = {
  outletId?: string;
  after?: [string, string] | null;
  afterIssueId?: string | null;
  onlyReplayable?: boolean;
  graceSeconds?: number;
  limit: number;
  order?: "newest" | "issue";
};

/**
 * The held-issues statement (exported so a test can EXPLAIN the real one).
 *
 * Issues of the tenant that are held right now: resolved as a manual refund,
 * not rejected, no refund of it live or completed, and whose latest block audit
 * row says `held_by_refund_hold`. legend-nu06m: driven from the issues nobody
 * filed a refund for (a partial index, and only the few still waiting), not from
 * every hold ever closed; each such issue reaches its holds by one index probe
 * per way its order is tied to a payment (a UNION of branches, not an OR join);
 * the audit rows are read only for issues that have a hold, in one pass for all
 * of them, and the replay failure only from the held row onward. Newest held first; `after` is the
 * keyset of the last row seen.
 */
export function heldIssuesQuery(tenantId: string, options: HeldIssuesOptions) {
  const order = options.order ?? "newest";
  return sql`
    WITH waiting AS (
      SELECT i.id AS issue_id, i.order_id, i.outlet_id,
             coalesce(i.resolved_at, i.created_at) AS since
        FROM order_issues i
       WHERE i.tenant_id = ${tenantId}
         AND i.resolution = 'manual_refund'
         AND i.status = 'resolved'
         AND i.refund_rejected_at IS NULL
         ${options.outletId ? sql`AND i.outlet_id = ${options.outletId}::uuid` : sql``}
         AND NOT EXISTS (SELECT 1 FROM payment_refunds r
                          WHERE r.tenant_id = i.tenant_id
                            AND r.order_issue_id = i.id AND r.status <> 'failed')
    ), rel AS (
      SELECT w.issue_id, w.order_id, w.outlet_id, w.since,
             h.id AS hold_id, h.payment_intent_id AS intent_id,
             h.flagged_at, h.resolved_at
        FROM waiting w
        JOIN orders o ON o.tenant_id = ${tenantId} AND o.id = w.order_id
        CROSS JOIN LATERAL (
          SELECT h.id, h.payment_intent_id, h.flagged_at, h.resolved_at
            FROM refund_recon_holds h
           WHERE h.tenant_id = ${tenantId}
             AND h.payment_intent_id = o.payment_intent_id
          UNION
          SELECT h.id, h.payment_intent_id, h.flagged_at, h.resolved_at
            FROM payment_intents pi
            JOIN refund_recon_holds h
              ON h.tenant_id = pi.tenant_id AND h.payment_intent_id = pi.id
           WHERE pi.tenant_id = ${tenantId} AND pi.order_id = o.id
          UNION
          SELECT h.id, h.payment_intent_id, h.flagged_at, h.resolved_at
            FROM payment_intents pi
            JOIN refund_recon_holds h
              ON h.tenant_id = pi.tenant_id AND h.payment_intent_id = pi.id
           WHERE pi.tenant_id = ${tenantId}
             AND o.payment_link_id IS NOT NULL
             AND pi.payment_link_id = o.payment_link_id
          UNION
          SELECT h.id, h.payment_intent_id, h.flagged_at, h.resolved_at
            FROM order_issue_charges c
            JOIN refund_recon_holds h
              ON h.tenant_id = c.tenant_id AND h.payment_intent_id = c.payment_intent_id
           WHERE c.tenant_id = ${tenantId} AND c.order_id = o.id
        ) h
    ), cases AS MATERIALIZED (
      SELECT DISTINCT issue_id, since FROM rel
    ), block_rows AS MATERIALIZED (
      -- Every block audit row of the window, read once (not one range scan per
      -- issue: the audit table is row level secured, so no index on the object
      -- id can serve). The window starts at the oldest waiting issue.
      SELECT a.id, a.created_at, a.event, a.event->>'objectId' AS object_id
        FROM audit_logs a
       WHERE a.tenant_id = ${tenantId}
         AND a.created_at >= (SELECT min(since) FROM cases) - interval '1 day'
         AND a.event->>'action' IN (${AUDIT_BLOCKED}, ${AUDIT_REFILE_BLOCKED})
    ), latest_block AS MATERIALIZED (
      SELECT DISTINCT ON (c.issue_id) c.issue_id, b.created_at, b.event
        FROM cases c
        JOIN block_rows b
          ON b.object_id = c.issue_id::text
         -- Written after the issue was resolved: bounds the rows to one issue.
         AND b.created_at >= c.since - interval '1 day'
       ORDER BY c.issue_id, b.created_at DESC, b.id DESC
    ), blocked AS MATERIALIZED (
      SELECT b.issue_id, b.created_at AS held_at,
             b.event->'maskedChanges'->'after'->>'blockedReason' AS reason,
             coalesce(
               (b.event->'maskedChanges'->'after'->>'wantedIdr')::bigint,
               (SELECT x.amount_idr FROM payment_refunds x
                 WHERE x.tenant_id = ${tenantId}
                   AND x.order_issue_id = b.issue_id
                   AND x.status = 'failed'
                 ORDER BY x.created_at DESC, x.id DESC LIMIT 1),
               0) AS wanted_idr
        FROM latest_block b
    ), failure_rows AS MATERIALIZED (
      SELECT a.created_at, a.event->>'objectId' AS object_id
        FROM audit_logs a
       WHERE a.tenant_id = ${tenantId}
         AND a.created_at >= (SELECT min(held_at) FROM blocked)
         AND a.event->>'action' = ${AUDIT_REPLAY_FAILED}
    ), failed AS (
      -- A replay failure counts only when it is not older than the held row.
      SELECT DISTINCT k.issue_id
        FROM blocked k
        JOIN failure_rows f
          ON f.object_id = k.issue_id::text AND f.created_at >= k.held_at
       WHERE k.reason = ${HELD_BLOCK}
    ), held AS (
      SELECT r.issue_id, r.order_id, r.outlet_id,
             k.held_at, k.wanted_idr, (f.issue_id IS NOT NULL) AS replay_failed,
             (array_agg(r.hold_id ORDER BY r.flagged_at, r.hold_id)
                FILTER (WHERE r.resolved_at IS NULL))[1] AS open_hold_id,
             (array_agg(r.hold_id ORDER BY r.resolved_at DESC, r.hold_id DESC)
                FILTER (WHERE r.resolved_at IS NOT NULL))[1] AS closed_hold_id,
             (array_agg(r.intent_id ORDER BY r.resolved_at DESC, r.hold_id DESC)
                FILTER (WHERE r.resolved_at IS NOT NULL))[1] AS closed_intent_id,
             extract(epoch FROM now() - max(r.resolved_at)) AS closed_ago
        FROM rel r
        JOIN blocked k ON k.issue_id = r.issue_id AND k.reason = ${HELD_BLOCK}
        LEFT JOIN failed f ON f.issue_id = r.issue_id
       GROUP BY r.issue_id, r.order_id, r.outlet_id, k.held_at, k.wanted_idr,
                f.issue_id
    )
    SELECT issue_id::text AS issue_id, order_id::text AS order_id,
           outlet_id::text AS outlet_id, held_at, wanted_idr::int AS wanted_idr,
           replay_failed,
           open_hold_id::text AS open_hold_id,
           closed_hold_id::text AS closed_hold_id,
           closed_intent_id::text AS closed_intent_id,
           closed_ago
      FROM held
     WHERE true
       ${
         options.onlyReplayable
           ? sql`AND open_hold_id IS NULL AND closed_hold_id IS NOT NULL
                 AND closed_ago >= ${options.graceSeconds ?? HELD_REPLAY_GRACE_SECONDS}`
           : sql``
       }
       ${
         options.after
           ? sql`AND (held_at, issue_id) < (${options.after[0]}::timestamptz, ${options.after[1]}::uuid)`
           : sql``
       }
       ${options.afterIssueId ? sql`AND issue_id > ${options.afterIssueId}::uuid` : sql``}
     ORDER BY ${order === "issue" ? sql`issue_id` : sql`held_at DESC, issue_id DESC`}
     LIMIT ${options.limit}
  `;
}

export async function heldIssues(
  tx: Tx,
  tenantId: string,
  options: HeldIssuesOptions,
): Promise<HeldIssueRow[]> {
  const result = await tx.execute(heldIssuesQuery(tenantId, options));
  return result.rows.map((row) => ({
    issueId: String(row.issue_id),
    orderId: String(row.order_id),
    outletId: String(row.outlet_id),
    heldAt: asDate(row.held_at),
    wantedIdr: Number(row.wanted_idr),
    replayFailed: row.replay_failed === true,
    openHoldId: row.open_hold_id === null ? null : String(row.open_hold_id),
    closedHoldId:
      row.closed_hold_id === null ? null : String(row.closed_hold_id),
    closedIntentId:
      row.closed_intent_id === null ? null : String(row.closed_intent_id),
    closedAgoSeconds: row.closed_ago === null ? null : Number(row.closed_ago),
  }));
}

export type HeldReplaySweepResult = {
  /** Held issues looked at. */
  readonly issues: number;
  /** Hold closes replayed (one per payment and hold). */
  readonly replays: number;
  /** Replays that filed or queued a refund. */
  readonly replayed: number;
};

/** Last issue id each tenant's sweep handled (in memory, like the payout sweep). */
const sweepCursors = new Map<string, string>();

/** Test helper: forget every tenant's sweep cursor. */
export function __resetHeldReplayCursorsForTest(): void {
  sweepCursors.clear();
}

/**
 * The worker sweep: every issue still held although all holds of its payments
 * are closed (past the grace) is run again with `replayHeldRecoveryRefunds`
 * (isolated: a failure audits and alarms, never throws), once per payment and
 * the hold closed last. Idempotent by the replay's own keys (one event per
 * issue and hold, one refile per failed refund), so overlapping ticks or two
 * workers add nothing, and the refund itself is cut to the room the consumer
 * reads again, never more than the guest paid. Bounded and fair: at most
 * `HELD_REPLAY_ISSUES_PER_TICK` issues per tick, after a per-tenant cursor that
 * wraps around, so an issue that keeps failing never starves the ones behind.
 * Each replay runs in its own transaction.
 */
export async function sweepHeldRecoveryRefunds(
  context: ScopedTenantContext,
  options: { limit?: number; graceSeconds?: number } = {},
): Promise<HeldReplaySweepResult> {
  const tenantId = context.tenant.tenantId;
  const limit = options.limit ?? HELD_REPLAY_ISSUES_PER_TICK;
  const cursor = sweepCursors.get(tenantId) ?? null;
  const pick = (afterIssueId: string | null, take: number) =>
    withTenant(db, context, (tx) =>
      heldIssues(tx, tenantId, {
        afterIssueId,
        onlyReplayable: true,
        order: "issue",
        limit: take,
        ...(options.graceSeconds === undefined
          ? {}
          : { graceSeconds: options.graceSeconds }),
      }),
    );
  const rows = await pick(cursor, limit);
  if (rows.length < limit && cursor !== null) {
    const seen = new Set(rows.map((row) => row.issueId));
    for (const row of await pick(null, limit - rows.length))
      if (!seen.has(row.issueId)) rows.push(row);
  }
  const last = rows.at(-1);
  if (last === undefined) sweepCursors.delete(tenantId);
  else sweepCursors.set(tenantId, last.issueId);
  const pairs = new Map<string, { intentId: string; holdId: string }>();
  for (const row of rows)
    if (row.closedIntentId !== null && row.closedHoldId !== null)
      pairs.set(`${row.closedIntentId}:${row.closedHoldId}`, {
        intentId: row.closedIntentId,
        holdId: row.closedHoldId,
      });
  let replayed = 0;
  for (const { intentId, holdId } of pairs.values()) {
    try {
      replayed += await withTenant(db, context, (tx) =>
        replayHeldRecoveryRefunds(tx, context, intentId, holdId, {
          isolate: true,
        }),
      );
    } catch (error) {
      // Isolated replays do not throw; this is the lock or the clock failing.
      logger.error(
        {
          holdId,
          error: error instanceof Error ? error.message : "unknown",
        },
        "held ORD-09 refund sweep replay failed",
      );
    }
  }
  return { issues: rows.length, replays: pairs.size, replayed };
}
