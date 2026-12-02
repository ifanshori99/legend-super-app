// legend-nu06m (review 3yi4x): the held-issues statement of
// `order-recovery-held.ts` (worker sweep every 5 minutes per tenant, finance
// list on every open) read every hold ever closed, joined orders with an OR
// and scanned the audit log from `resolved_at` to now for each of them.
//
// HC-1 on a mixed seed (filed, rejected, re-blocked, held with a closed or an
//      open hold, replay failed, every way an order reaches its payment) the
//      new statement returns exactly what the old one returned, for every
//      option the two readers use.
// HC-2 on a large seed (thousands of closed holds, audit rows over 90 days) the
//      new statement reads a fraction of the pages the old one read.
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ulidToUuid } from "@starter/shared/core";
import type { EventEnvelope } from "@starter/shared/events";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { deliverOrderRecoveryRefundEvent } from "../services/order-recovery-refund.ts";
import {
  AUDIT_BLOCKED,
  AUDIT_REFILE_BLOCKED,
  AUDIT_REPLAY_FAILED,
  HELD_BLOCK,
} from "../services/order-recovery-refund.ts";
import {
  HELD_REPLAY_GRACE_SECONDS,
  heldIssues,
  heldIssuesQuery,
  type HeldIssuesOptions,
} from "../services/order-recovery-held.ts";
import type { Tx } from "../services/permission-resolver.ts";
import { owner } from "./floor-test-helpers.ts";
import { PRICES, createWorld, type World } from "./order-recovery-helpers.ts";
import { establishScopedTenantContext } from "@starter/shared/core/server";
import { establishTenantContext } from "@starter/shared/core/server";
import { tenantIdSchema, type ScopedTenantContext } from "@starter/shared/core";

let w: World;
/** Orders seeded in bulk: a multiple of 100 keeps the mix of kinds exact. */
const BULK = 4_000;
const NOISE_PER_ISSUE = 8;

const REASON = "Pelanggan menolak ganti menu dan voucher";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const toUuid = (id: string) => (UUID.test(id) ? id : ulidToUuid(id));

function tenantScope(tenantId: string): ScopedTenantContext {
  return establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(tenantId),
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );
}

type Template = {
  orderId: string;
  intentId: string;
  issueId: string;
  holdId: string;
  refundId: string;
  auditId: string;
};

async function approvedRefund(itemId: string, lineTotalIdr: number) {
  const reported = await w.report(itemId);
  expect(reported.status).toBe(201);
  const issueId = reported.body.data.id as string;
  const approvalId = await w.insertApproval({
    actionType: "refund",
    objectType: "order_issue",
    objectId: issueId,
    amountIdr: lineTotalIdr,
    status: "approved",
    requestedBy: w.floorStaff.userId,
  });
  const resolved = await w.staffPost(
    w.supervisor,
    `/api/order-issues/${issueId}/resolve`,
    {
      resolution: "manual_refund",
      approvalRequestId: approvalId,
      reason: REASON,
    },
  );
  expect(resolved.status).toBe(200);
  const rows = await w.outboxRows(
    "order_issue.manual_refund_approved",
    issueId,
  );
  expect(rows).toHaveLength(1);
  return { issueId, event: rows[0]!.event as EventEnvelope };
}

async function paidRoti() {
  const paid = await w.paidOrder();
  const approved = await approvedRefund(paid.roti.id, PRICES.roti);
  const orderId = toUuid(paid.order.id);
  const { rows } = await owner.query<{ payment_intent_id: string }>(
    "SELECT payment_intent_id FROM orders WHERE tenant_id = $1 AND id = $2",
    [w.tenant.tenantId, orderId],
  );
  return { ...approved, orderId, intentId: rows[0]!.payment_intent_id };
}

async function deliver(event: EventEnvelope) {
  const context = tenantScope(w.tenant.tenantId);
  return withTenant(db, context, (tx) =>
    deliverOrderRecoveryRefundEvent(context, event, tx),
  );
}

/** A held issue (open hold) and a filed one: the rows the bulk seed copies. */
async function makeTemplates(): Promise<Template> {
  const filed = await paidRoti();
  await deliver(filed.event);
  const held = await paidRoti();
  const holdId = randomUUID();
  await owner.query(
    `INSERT INTO refund_recon_holds
       (id, tenant_id, payment_intent_id, webhook_event_id, amount_idr, reason)
     VALUES ($1, $2, $3, $4, 80000, 'provider_refund_unmatched')`,
    [holdId, w.tenant.tenantId, held.intentId, randomUUID()],
  );
  await deliver(held.event);
  const refund = await owner.query<{ id: string }>(
    "SELECT id FROM payment_refunds WHERE tenant_id = $1 AND order_issue_id = $2",
    [w.tenant.tenantId, filed.issueId],
  );
  const audit = await owner.query<{ id: string }>(
    `SELECT id FROM audit_logs
      WHERE tenant_id = $1 AND event->>'action' = $2 AND event->>'objectId' = $3
      ORDER BY created_at DESC LIMIT 1`,
    [w.tenant.tenantId, AUDIT_BLOCKED, held.issueId],
  );
  expect(refund.rows).toHaveLength(1);
  expect(audit.rows).toHaveLength(1);
  return {
    orderId: held.orderId,
    intentId: held.intentId,
    issueId: held.issueId,
    holdId,
    refundId: refund.rows[0]!.id,
    auditId: audit.rows[0]!.id,
  };
}

/** Insertable (not generated) columns of the tables the seed copies. */
const insertable = new Map<string, string>();

/** Clones row `idParam` of `table` with the given column overrides (SQL expressions). */
const clone = (
  table: string,
  idParam: string,
  from: string,
  overrides: Record<string, string>,
) => {
  const pairs = Object.entries(overrides)
    .map(([key, expr]) => `'${key}', ${expr}`)
    .join(", ");
  const cols = insertable.get(table)!;
  return `INSERT INTO ${table} (${cols})
    SELECT ${cols} FROM (
      SELECT (jsonb_populate_record(NULL::${table}, to_jsonb(t) || jsonb_build_object(${pairs}))).*
        FROM ${table} t, ${from} s
       WHERE t.tenant_id = $1 AND t.id = ${idParam}`;
};
/** Closes the sub-select of `clone`, with extra conditions on the seed row `s`. */
const done = (extra = "") => `${extra ? ` AND ${extra}` : ""}) r`;

async function loadInsertable() {
  const { rows } = await owner.query<{ table_name: string; cols: string }>(
    `SELECT table_name, string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) AS cols
       FROM information_schema.columns
      WHERE table_schema = 'public' AND is_generated = 'NEVER'
        AND table_name IN ('orders', 'payment_intents', 'order_issues',
              'refund_recon_holds', 'payment_refunds', 'audit_logs')
      GROUP BY table_name`,
  );
  for (const row of rows) insertable.set(row.table_name, row.cols);
}

/**
 * Seeds `count` ORD-09 issues around the templates. Per hundred, by kind:
 * 85 filed (0-11), 5 rejected (12-13), 2 re-blocked for another reason (14),
 * 1 held then re-blocked (15), 1 held with the hold closed a day ago and a
 * replay failure before the held row (16), 1 held with a hold closed inside
 * the grace and a replay failure after the held row (17), 2 held with an open
 * hold (18), 3 held with an open and a closed hold (19). `link` picks how the
 * order reaches its payment: intent on the order, order on the intent,
 * payment link, issue charge, or all four.
 */
async function seedBulk(tpl: Template, count: number, financeUserId: string) {
  const client: PoolClient = await owner.connect();
  try {
    await client.query("BEGIN");
    // Copies skip foreign keys and triggers (the audit log is append-only).
    await client.query("SET LOCAL session_replication_role = replica");
    const t = w.tenant.tenantId;
    await client.query(
      `CREATE TEMP TABLE nu_seed ON COMMIT DROP AS
       SELECT g AS k, CASE WHEN g % 100 < 85 THEN g % 12 WHEN g % 100 < 90 THEN 12 + g % 2
                   WHEN g % 100 < 92 THEN 14 WHEN g % 100 = 92 THEN 15
                   WHEN g % 100 = 93 THEN 16 WHEN g % 100 = 94 THEN 17
                   WHEN g % 100 < 97 THEN 18 ELSE 19 END AS kind,
              (g / 100) % 5 AS link,
              gen_random_uuid() AS oid, gen_random_uuid() AS pid,
              gen_random_uuid() AS iid, gen_random_uuid() AS hid,
              gen_random_uuid() AS h2id, gen_random_uuid() AS lid,
              gen_random_uuid() AS item, gen_random_uuid() AS cid,
              now() - make_interval(days => 1 + (g % 80), mins => g % 600) AS resolved
         FROM generate_series(1, $1::int) g`,
      [count],
    );
    await client.query(
      `ALTER TABLE nu_seed
         ADD COLUMN l0 bool, ADD COLUMN l1 bool, ADD COLUMN l2 bool, ADD COLUMN l3 bool`,
    );
    await client.query(
      `UPDATE nu_seed SET l0 = link IN (0, 4), l1 = link IN (1, 4),
                          l2 = link IN (2, 4), l3 = link IN (3, 4)`,
    );
    const run = (statement: string, params: unknown[]) =>
      client.query(statement, params);
    await run(
      clone("orders", "$2", "nu_seed", {
        id: "s.oid",
        number: "'NU' || s.k",
        payment_intent_id: "CASE WHEN s.l0 THEN s.pid END",
        payment_link_id: "CASE WHEN s.l2 THEN s.lid END",
        payment_link_token_sealed: "CASE WHEN s.l2 THEN 'sealed' || s.k END",
        claim_token_hash: "NULL::text",
      }) + done(),
      [t, tpl.orderId],
    );
    await run(
      clone("payment_intents", "$2", "nu_seed", {
        id: "s.pid",
        order_id: "CASE WHEN s.l1 THEN s.oid END",
        payment_link_id: "s.lid",
        idempotency_key: "'nu06m-' || s.k",
      }) + done(),
      [t, tpl.intentId],
    );
    await run(
      clone("order_issues", "$2", "nu_seed", {
        id: "s.iid",
        order_id: "s.oid",
        order_item_id: "s.item",
        idempotency_key: "'nu06m-' || s.k || '-' || s.kind",
        created_at: "s.resolved - interval '1 hour'",
        resolved_at: "s.resolved",
        refund_rejected_at:
          "CASE WHEN s.kind IN (12, 13) THEN s.resolved + interval '1 minute' END",
      }) + done(),
      [t, tpl.issueId],
    );
    // Holds: closed shortly after the issue was resolved, except the open ones
    // and the ones of kinds 16 (closed a day ago) and 17 (inside the grace).
    await run(
      clone("refund_recon_holds", "$2", "nu_seed", {
        id: "s.hid",
        payment_intent_id: "s.pid",
        webhook_event_id: "s.hid",
        flagged_at: "s.resolved - interval '30 minutes'",
        resolved_at: `CASE WHEN s.kind = 18 THEN NULL
                           WHEN s.kind = 16 THEN now() - interval '1 day'
                           WHEN s.kind = 17 THEN now() + interval '1 hour'
                           ELSE s.resolved + interval '10 minutes' END`,
        resolved_by: `CASE WHEN s.kind = 18 THEN NULL ELSE '${financeUserId}' END`,
        resolution:
          "CASE WHEN s.kind = 18 THEN NULL ELSE 'not_this_intent' END",
        resolution_note:
          "CASE WHEN s.kind = 18 THEN NULL ELSE 'Dicek di dashboard.' END",
      }) + done(),
      [t, tpl.holdId],
    );
    // A second hold of the same payment: open next to a closed one (kind 19).
    await run(
      clone("refund_recon_holds", "$2", "nu_seed", {
        id: "s.h2id",
        payment_intent_id: "s.pid",
        webhook_event_id: "s.h2id",
        flagged_at: "now() - interval '2 hours'",
        resolved_at:
          "CASE WHEN s.kind = 19 THEN NULL ELSE s.resolved + interval '20 minutes' END",
        resolved_by: `CASE WHEN s.kind = 19 THEN NULL ELSE '${financeUserId}' END`,
        resolution:
          "CASE WHEN s.kind = 19 THEN NULL ELSE 'not_this_intent' END",
        resolution_note:
          "CASE WHEN s.kind = 19 THEN NULL ELSE 'Dicek lagi.' END",
      }) + done("s.kind IN (16, 19)"),
      [t, tpl.holdId],
    );
    // Refunds: live for the filed kinds, failed-only for kind 16.
    await run(
      clone("payment_refunds", "$2", "nu_seed", {
        id: "gen_random_uuid()",
        order_issue_id: "s.iid",
        payment_intent_id: "s.pid",
        approval_chain_id: "NULL::uuid",
        provider_ref: "NULL::text",
        status: "CASE WHEN s.kind = 16 THEN 'failed' ELSE t.status END",
        failure_reason: "NULL::text",
      }) + done("(s.kind < 12 OR s.kind = 16)"),
      [t, tpl.refundId],
    );
    // Issue charges reaching the payment through the charge (links 3 and 4).
    await run(
      `INSERT INTO order_issue_charges
         (id, tenant_id, outlet_id, order_issue_id, order_id, route, status,
          difference_idr, gross_sales_idr, service_charge_idr, pbjt_idr, amount_idr,
          payment_intent_id)
       SELECT s.cid, $1, i.outlet_id, s.iid, s.oid, 'pos', 'routed_pos',
              100, 100, 0, 0, 100, s.pid
         FROM nu_seed s JOIN order_issues i ON i.tenant_id = $1 AND i.id = s.iid
        WHERE s.l3`,
      [t],
    );
    // Audit rows. `block` is the template row re-pointed at the issue.
    const block = (action: string, reason: string) =>
      `jsonb_set(jsonb_set(jsonb_set(t.event, '{objectId}', to_jsonb(s.iid::text)),
         '{action}', to_jsonb(${action}::text)),
         '{maskedChanges,after,blockedReason}', to_jsonb(${reason}::text))`;
    const held = block(`'${AUDIT_BLOCKED}'`, `'${HELD_BLOCK}'`);
    // Held block (every kind but 14): kind 16 has no wantedIdr (the failed
    // refund tells it), even kinds are refile blocks.
    await run(
      clone("audit_logs", "$2", "nu_seed", {
        id: "gen_random_uuid()",
        event: `CASE WHEN s.kind = 16 THEN ${held} #- '{maskedChanges,after,wantedIdr}'
                     WHEN s.kind % 2 = 0
                       THEN jsonb_set(${held}, '{action}', to_jsonb('${AUDIT_REFILE_BLOCKED}'::text))
                     ELSE ${held} END`,
        created_at: "s.resolved + interval '1 minute'",
      }) + done("s.kind <> 14"),
      [t, tpl.auditId],
    );
    // Blocked for another reason: the only block of kind 14, the latest of 15.
    await run(
      clone("audit_logs", "$2", "nu_seed", {
        id: "gen_random_uuid()",
        event: block(`'${AUDIT_BLOCKED}'`, "'no_settled_payment'"),
        created_at: "s.resolved + interval '2 minutes'",
      }) + done("s.kind IN (14, 15)"),
      [t, tpl.auditId],
    );
    // Replay failed: before the held row (kind 16) and after it (kind 17).
    await run(
      clone("audit_logs", "$2", "nu_seed", {
        id: "gen_random_uuid()",
        event: block(`'${AUDIT_REPLAY_FAILED}'`, "'x'"),
        created_at: `CASE WHEN s.kind = 16 THEN s.resolved + interval '30 seconds'
                          ELSE s.resolved + interval '5 minutes' END`,
      }) + done("s.kind IN (16, 17)"),
      [t, tpl.auditId],
    );
    // Rows of the issues themselves, and noise over 90 days.
    await run(
      clone("audit_logs", "$2", "nu_seed", {
        id: "gen_random_uuid()",
        event: block("'order_issue.note'", "'x'"),
        created_at: "s.resolved + interval '3 minutes'",
      }) + done(),
      [t, tpl.auditId],
    );
    await run(
      clone("audit_logs", "$2", "nu_seed", {
        id: "gen_random_uuid()",
        event: `jsonb_set(jsonb_set(t.event, '{objectId}', to_jsonb(gen_random_uuid()::text)),
                  '{action}', to_jsonb('order.noise'::text))`,
        created_at: "now() - random() * interval '90 days'",
      }).replace(
        "FROM audit_logs t, nu_seed s",
        `FROM audit_logs t, nu_seed s, generate_series(1, ${NOISE_PER_ISSUE}) n`,
      ) + done(),
      [t, tpl.auditId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  for (const table of [
    "orders",
    "payment_intents",
    "order_issues",
    "refund_recon_holds",
    "payment_refunds",
    "order_issue_charges",
    "audit_logs",
  ])
    await owner.query(`ANALYZE ${table}`);
}

let tpl: Template;
let financeUserId = "";

beforeAll(async () => {
  w = await createWorld();
  await loadInsertable();
  financeUserId = w.approverUserId;
  tpl = await makeTemplates();
  await seedBulk(tpl, BULK, financeUserId);
}, 300_000);

afterAll(async () => {
  await w.teardown();
});

/** The statement as it was before legend-nu06m (kept as the reference). */
function legacyQuery(tenantId: string, options: HeldIssuesOptions) {
  const order = options.order ?? "newest";
  return sql`
    WITH rel AS (
      SELECT i.id AS issue_id, i.order_id, i.outlet_id,
             coalesce(i.resolved_at, i.created_at) AS since,
             h.id AS hold_id, h.payment_intent_id AS intent_id,
             h.flagged_at, h.resolved_at
        FROM refund_recon_holds h
        JOIN payment_intents pi
          ON pi.tenant_id = h.tenant_id AND pi.id = h.payment_intent_id
        JOIN orders o
          ON o.tenant_id = h.tenant_id
         AND (o.payment_intent_id = h.payment_intent_id
              OR pi.order_id = o.id
              OR (o.payment_link_id IS NOT NULL
                  AND pi.payment_link_id = o.payment_link_id)
              OR EXISTS (SELECT 1 FROM order_issue_charges c
                          WHERE c.tenant_id = o.tenant_id AND c.order_id = o.id
                            AND c.payment_intent_id = h.payment_intent_id))
        JOIN order_issues i
          ON i.tenant_id = o.tenant_id AND i.order_id = o.id
       WHERE h.tenant_id = ${tenantId}
         AND i.resolution = 'manual_refund'
         AND i.status = 'resolved'
         AND i.refund_rejected_at IS NULL
         ${options.outletId ? sql`AND i.outlet_id = ${options.outletId}::uuid` : sql``}
         AND NOT EXISTS (SELECT 1 FROM payment_refunds r
                          WHERE r.tenant_id = i.tenant_id
                            AND r.order_issue_id = i.id AND r.status <> 'failed')
    ), held AS (
      SELECT r.issue_id, r.order_id, r.outlet_id,
             b.held_at, b.wanted_idr, f.failed_at,
             (array_agg(r.hold_id ORDER BY r.flagged_at, r.hold_id)
                FILTER (WHERE r.resolved_at IS NULL))[1] AS open_hold_id,
             (array_agg(r.hold_id ORDER BY r.resolved_at DESC, r.hold_id DESC)
                FILTER (WHERE r.resolved_at IS NOT NULL))[1] AS closed_hold_id,
             (array_agg(r.intent_id ORDER BY r.resolved_at DESC, r.hold_id DESC)
                FILTER (WHERE r.resolved_at IS NOT NULL))[1] AS closed_intent_id,
             extract(epoch FROM now() - max(r.resolved_at)) AS closed_ago
        FROM rel r
        JOIN LATERAL (
          SELECT a.created_at AS held_at,
                 a.event->'maskedChanges'->'after'->>'blockedReason' AS reason,
                 coalesce(
                   (a.event->'maskedChanges'->'after'->>'wantedIdr')::bigint,
                   (SELECT x.amount_idr FROM payment_refunds x
                     WHERE x.tenant_id = ${tenantId}
                       AND x.order_issue_id = r.issue_id
                       AND x.status = 'failed'
                     ORDER BY x.created_at DESC, x.id DESC LIMIT 1),
                   0) AS wanted_idr
            FROM audit_logs a
           WHERE a.tenant_id = ${tenantId}
             -- Written after the issue was resolved: bounds the scan to one issue.
             AND a.created_at >= r.since - interval '1 day'
             AND a.event->>'objectId' = r.issue_id::text
             AND a.event->>'action' IN (${AUDIT_BLOCKED}, ${AUDIT_REFILE_BLOCKED})
           ORDER BY a.created_at DESC, a.id DESC
           LIMIT 1
        ) b ON b.reason = ${HELD_BLOCK}
        LEFT JOIN LATERAL (
          SELECT max(a.created_at) AS failed_at
            FROM audit_logs a
           WHERE a.tenant_id = ${tenantId}
             AND a.created_at >= r.since - interval '1 day'
             AND a.event->>'objectId' = r.issue_id::text
             AND a.event->>'action' = ${AUDIT_REPLAY_FAILED}
        ) f ON true
       GROUP BY r.issue_id, r.order_id, r.outlet_id, b.held_at, b.wanted_idr,
                f.failed_at
    )
    SELECT issue_id::text AS issue_id, order_id::text AS order_id,
           outlet_id::text AS outlet_id, held_at, wanted_idr::int AS wanted_idr,
           (failed_at IS NOT NULL AND failed_at >= held_at) AS replay_failed,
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

async function legacyHeldIssues(
  tx: Tx,
  tenantId: string,
  options: HeldIssuesOptions,
) {
  const result = await tx.execute(legacyQuery(tenantId, options));
  return result.rows;
}

const tenantId = () => w.tenant.tenantId;

/** Both statements in one transaction (one `now()`), the rows as the database gives them. */
async function bothRows(options: HeldIssuesOptions) {
  return withTenant(db, tenantScope(tenantId()), async (tx) => {
    const before = await legacyHeldIssues(tx, tenantId(), options);
    const after = (await tx.execute(heldIssuesQuery(tenantId(), options))).rows;
    return { before, after };
  });
}

/** Total pages (shared hit + read) the root node of EXPLAIN (ANALYZE, BUFFERS) reports. */
async function pagesOf(statement: SQL, label: string) {
  return withTenant(db, tenantScope(tenantId()), async (tx) => {
    const plan = (
      await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS) ${statement}`)
    ).rows.map((row) => String(row["QUERY PLAN"]));
    const line = plan.find((text) => text.includes("Buffers:")) ?? "";
    const hit = Number(/shared hit=(\d+)/.exec(line)?.[1] ?? 0);
    const read = Number(/shared read=(\d+)/.exec(line)?.[1] ?? 0);
    const time = /Execution Time: ([\d.]+) ms/.exec(plan.join("\n"))?.[1];
    console.info(`nu06m ${label}: ${hit + read} pages, ${time} ms`);
    return hit + read;
  });
}

const kindOf = async (issueIds: string[]) => {
  const { rows } = await owner.query<{ id: string; key: string }>(
    "SELECT id, idempotency_key AS key FROM order_issues WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
    [tenantId(), issueIds],
  );
  return new Map(
    rows.map((row) => [
      row.id,
      row.key.startsWith("nu06m-") ? Number(row.key.split("-")[2]) : -1,
    ]),
  );
};

describe("legend-nu06m held-issues cost", () => {
  it("HC-1 the new statement returns what the old one returned, for every option the readers use", async () => {
    const newest = await bothRows({ limit: 100_000 });
    // Held: kinds 16-19 of the bulk seed and the template's own held issue.
    expect(newest.before).toHaveLength((BULK * 7) / 100 + 1);
    expect(newest.after).toEqual(newest.before);

    const kinds = await kindOf(newest.after.map((row) => String(row.issue_id)));
    const byKind = new Map<number, number>();
    for (const row of newest.after) {
      const kind = kinds.get(String(row.issue_id))!;
      byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
    }
    expect([...byKind.entries()].sort()).toEqual([
      [-1, 1],
      [16, BULK / 100],
      [17, BULK / 100],
      [18, (BULK * 2) / 100],
      [19, (BULK * 3) / 100],
    ]);
    const failed = newest.after.filter((row) => row.replay_failed === true);
    expect(failed).toHaveLength(BULK / 100);
    expect(failed.every((row) => kinds.get(String(row.issue_id)) === 17)).toBe(
      true,
    );
    // Kind 16 has no wanted amount in its audit row: the failed refund tells it.
    expect(
      newest.after
        .filter((row) => kinds.get(String(row.issue_id)) === 16)
        .every((row) => Number(row.wanted_idr) > 0),
    ).toBe(true);

    const mid = newest.after[Math.floor(newest.after.length / 2)]!;
    const { rows: outlets } = await owner.query<{ outlet_id: string }>(
      "SELECT outlet_id FROM orders WHERE tenant_id = $1 AND id = $2",
      [tenantId(), String(mid.order_id)],
    );
    const matrix: HeldIssuesOptions[] = [
      { limit: 100_000, order: "issue" },
      { limit: 50 },
      { limit: 50, order: "issue", onlyReplayable: true },
      { limit: 100_000, order: "issue", onlyReplayable: true, graceSeconds: 0 },
      {
        limit: 100_000,
        onlyReplayable: true,
        graceSeconds: 100 * 86_400,
      },
      { limit: 100_000, outletId: outlets[0]!.outlet_id },
      { limit: 100_000, outletId: randomUUID() },
      {
        limit: 40,
        after: [
          new Date(String(mid.held_at)).toISOString(),
          String(mid.issue_id),
        ],
      },
      { limit: 40, order: "issue", afterIssueId: String(mid.issue_id) },
    ];
    for (const options of matrix) {
      const { before, after } = await bothRows(options);
      expect(after, JSON.stringify(options)).toEqual(before);
    }
    const replayable = await bothRows({
      limit: 100_000,
      onlyReplayable: true,
    });
    // Closed holds only, past the grace: kind 16 (kind 17 is inside the grace).
    expect(replayable.after).toHaveLength(BULK / 100);
  }, 300_000);

  it("HC-2 on thousands of closed holds and audit rows the new statement reads a fraction of the pages", async () => {
    const options: HeldIssuesOptions = {
      limit: 50,
      onlyReplayable: true,
      order: "issue",
    };
    const before = await pagesOf(legacyQuery(tenantId(), options), "old");
    const after = await pagesOf(heldIssuesQuery(tenantId(), options), "new");
    expect(after * 10).toBeLessThan(before);
    const list: HeldIssuesOptions = { limit: 200 };
    const listBefore = await pagesOf(legacyQuery(tenantId(), list), "old list");
    const listAfter = await pagesOf(
      heldIssuesQuery(tenantId(), list),
      "new list",
    );
    expect(listAfter * 10).toBeLessThan(listBefore);
  }, 300_000);

  it("HC-4 the order_issue_charges branch of the held statement probes the (tenant_id, order_id) index", async () => {
    // legend-orvzn: as the app role, RLS on, through `withTenant`.
    type PlanNode = {
      "Node Type": string;
      "Relation Name"?: string;
      "Index Name"?: string;
      Plans?: PlanNode[];
    };
    const flatten = (node: PlanNode): PlanNode[] => [
      node,
      ...(node.Plans ?? []).flatMap(flatten),
    ];
    const rows = await withTenant(db, tenantScope(tenantId()), async (tx) =>
      (
        await tx.execute(
          sql`EXPLAIN (FORMAT JSON) ${heldIssuesQuery(tenantId(), { limit: 200 })}`,
        )
      ).rows.map((row) => row["QUERY PLAN"] as { Plan: PlanNode }[]),
    );
    const nodes = flatten(rows[0]![0]!.Plan).filter(
      (node) => node["Relation Name"] === "order_issue_charges",
    );
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.map((node) => node["Index Name"])).toContain(
      "order_issue_charges_order_idx",
    );
  });

  it("HC-3 the real reader maps the same rows", async () => {
    const context = tenantScope(tenantId());
    const rows = await withTenant(db, context, (tx) =>
      heldIssues(tx, tenantId(), { limit: 100_000 }),
    );
    expect(rows).toHaveLength((BULK * 7) / 100 + 1);
    expect(HELD_REPLAY_GRACE_SECONDS).toBe(120);
  });
});
