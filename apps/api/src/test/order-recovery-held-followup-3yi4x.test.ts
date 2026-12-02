// legend-3yi4x (review 1281 of legend-77vru): an ORD-09 recovery refund held by
// an open refund hold, or whose replay failed, was visible to nobody.
//
// HF-1 held: the follow-up list shows it (reason, wanted amount, hold id) and it
//      leaves the list once the refund is filed.
// HF-2 replay failed after the hold closed: listed as `held_replay_failed`, one
//      alarm to the supervisors and one audit row, however often it fails.
// HF-3 the worker sweep files a refund whose closed hold was never replayed;
//      two ticks add one event and one refund; an open hold and a fresh close
//      are left alone.
// HF-4 the sweep also files again a refile held by a hold (failed refund).
// HF-5 a sweep whose replay keeps failing never throws and alarms once; it
//      files the refund as soon as the failure is gone.
// HF-6 never more than paid: the sum of live refunds stays within what was paid.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  encodeCursor,
  tenantIdSchema,
  ulidToUuid,
  type ScopedTenantContext,
} from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import type { EventEnvelope } from "@starter/shared/events";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import {
  deliverOrderRecoveryRefundEvent,
  replayHeldRecoveryRefunds,
} from "../services/order-recovery-refund.ts";
import {
  __resetHeldReplayCursorsForTest,
  sweepHeldRecoveryRefunds,
} from "../services/order-recovery-held.ts";
import { listHeldRecoveryFollowups } from "../services/system-refund-followup.ts";
import { resolveRefundReconHold } from "../services/refund-recon-hold.service.ts";
import { settleRefundFromChain } from "../services/payment-refund.service.ts";
import {
  __resetHeldSweepThrottleForTest,
  runHeldRecoveryRefundSweep,
} from "../worker/held-recovery-refund.job.ts";
import {
  CART_TOTAL,
  PRICES,
  createWorld,
  type World,
} from "./order-recovery-helpers.ts";
import { owner } from "./floor-test-helpers.ts";
import { agent, originHeader, signUp } from "./helpers.ts";

let w: World;
let financeUserId = "";

const REASON = "Pelanggan menolak ganti menu dan voucher";
const ROTI_WANTED = 20_790;
/** Leaves 10.090 of the 90.090 paid: under ROTI_WANTED, so the hold cuts. */
const BIG_HOLD = 80_000;
const ALARM_TITLE = "Refund pesanan tertahan perlu dicek";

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

/** The finance role and the refund approval policy a world needs. */
async function prepare(world: World): Promise<string> {
  const roleId = randomUUID();
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
     VALUES ($1, $2, 'Finance Uji 3yi4x', true, 'owner', $3, false, '["tenant"]')`,
    [
      roleId,
      world.tenant.tenantId,
      JSON.stringify(["payment.reconcile", "payment.transaction.view"]),
    ],
  );
  await owner.query(
    `INSERT INTO role_assignments
       (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 minute', $2)`,
    [world.tenant.tenantId, world.approverUserId, roleId],
  );
  await owner.query(
    `INSERT INTO approval_policies (tenant_id, action_type, threshold_idr, approver_role_id, levels)
     VALUES ($1, 'refund', 0, $2, 1)`,
    [world.tenant.tenantId, world.ids.supervisorRole],
  );
  return world.approverUserId;
}

beforeAll(async () => {
  w = await createWorld();
  financeUserId = await prepare(w);
}, 120_000);

afterAll(async () => {
  await w.teardown();
});

async function deliver(event: EventEnvelope) {
  const context = tenantScope(w.tenant.tenantId);
  return withTenant(db, context, (tx) =>
    deliverOrderRecoveryRefundEvent(context, event, tx),
  );
}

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
  const { rows } = await owner.query<{ payment_intent_id: string }>(
    "SELECT payment_intent_id FROM orders WHERE tenant_id = $1 AND id = $2",
    [w.tenant.tenantId, toUuid(paid.order.id)],
  );
  return { ...paid, ...approved, intentId: rows[0]!.payment_intent_id };
}

async function openHold(intentId: string, amountIdr: number): Promise<string> {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO refund_recon_holds
       (id, tenant_id, payment_intent_id, webhook_event_id, amount_idr, reason)
     VALUES ($1, $2, $3, $4, $5, 'provider_refund_unmatched')`,
    [id, w.tenant.tenantId, intentId, randomUUID(), amountIdr],
  );
  return id;
}

/**
 * Closes the hold in the table only, `agoSeconds` ago: nothing replays it, as
 * when a replay failed or was lost.
 */
async function closeHoldQuietly(holdId: string, agoSeconds = 600) {
  await owner.query(
    `UPDATE refund_recon_holds
        SET resolved_at = now() - make_interval(secs => $3),
            resolution = 'not_this_intent', resolved_by = $4,
            resolution_note = 'Dicek di dashboard provider.'
      WHERE tenant_id = $1 AND id = $2`,
    [w.tenant.tenantId, holdId, agoSeconds, financeUserId],
  );
}

async function issueRefunds(issueId: string) {
  const { rows } = await owner.query<{
    id: string;
    amount_idr: number;
    status: string;
  }>(
    `SELECT id, amount_idr::int AS amount_idr, status
       FROM payment_refunds WHERE tenant_id = $1 AND order_issue_id = $2
      ORDER BY created_at, id`,
    [w.tenant.tenantId, issueId],
  );
  return rows;
}

async function auditCount(issueId: string, action: string) {
  const { rows } = await owner.query<{ n: string }>(
    `SELECT count(*) AS n FROM audit_logs
      WHERE tenant_id = $1 AND event->>'action' = $2 AND event->>'objectId' = $3`,
    [w.tenant.tenantId, action, issueId],
  );
  return Number(rows[0]!.n);
}

async function alarms() {
  const { rows } = await owner.query<{ id: string }>(
    "SELECT id FROM notifications WHERE tenant_id = $1 AND title = $2",
    [w.tenant.tenantId, ALARM_TITLE],
  );
  return rows.length;
}

const eventsOf = (issueId: string) =>
  w.outboxRows("order_issue.manual_refund_approved", issueId);

async function deliverAll(issueId: string) {
  for (const row of await eventsOf(issueId))
    await deliver(row.event as EventEnvelope);
}

async function heldList() {
  const page = await listHeldRecoveryFollowups(
    tenantScope(w.tenant.tenantId),
    financeUserId,
    { limit: 100 },
  );
  return page.data;
}

const heldItem = async (issueId: string) =>
  (await heldList()).find((row) => row.orderIssueId === issueId);

/** Makes every replayed event of this tenant fail on insert (the outbox is immutable). */
async function replayThrows<T>(run: () => Promise<T>): Promise<T> {
  const name = `t3yi4x_${w.tenant.tenantId.replaceAll("-", "").slice(0, 12)}_${randomBytes(2).toString("hex")}`;
  await owner.query(
    `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'forced replay failure'; END $$`,
  );
  await owner.query(
    `CREATE TRIGGER ${name} BEFORE INSERT ON domain_event_outbox
       FOR EACH ROW WHEN (NEW.tenant_id = '${w.tenant.tenantId}'
         AND NEW.event->>'idempotencyKey' LIKE '%:hold:%')
       EXECUTE FUNCTION ${name}()`,
  );
  try {
    return await run();
  } finally {
    await owner.query(`DROP TRIGGER ${name} ON domain_event_outbox`);
    await owner.query(`DROP FUNCTION ${name}()`);
  }
}

const sweep = () => sweepHeldRecoveryRefunds(tenantScope(w.tenant.tenantId));

async function replayIsolated(intentId: string, holdId: string) {
  const context = tenantScope(w.tenant.tenantId);
  return withTenant(db, context, (tx) =>
    replayHeldRecoveryRefunds(tx, context, intentId, holdId, {
      isolate: true,
    }),
  );
}

async function liveTotal(issueId: string) {
  return (await issueRefunds(issueId))
    .filter((row) => row.status !== "failed")
    .reduce((sum, row) => sum + row.amount_idr, 0);
}

describe("legend-3yi4x held ORD-09 refunds are visible, alarmed and swept", () => {
  it("HF-1 a held refund is listed with its reason, wanted amount and hold, and leaves the list once filed", async () => {
    __resetHeldReplayCursorsForTest();
    const made = await paidRoti();
    expect(await heldItem(made.issueId), "not held before").toBeUndefined();
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await deliver(made.event);

    const item = await heldItem(made.issueId);
    expect(item).toMatchObject({
      orderIssueId: made.issueId,
      reason: "held_by_refund_hold",
      wantedIdr: ROTI_WANTED,
      holdId,
      holdOpen: true,
    });

    await closeHoldQuietly(holdId);
    expect(
      (await heldItem(made.issueId))?.holdOpen,
      "closed hold, still held",
    ).toBe(false);
    await sweep();
    await deliverAll(made.issueId);
    expect(await issueRefunds(made.issueId)).toHaveLength(1);
    expect(await heldItem(made.issueId)).toBeUndefined();
  });

  it("HF-2 a replay that failed after the hold closed is listed as held_replay_failed, with one alarm and one audit row", async () => {
    const made = await paidRoti();
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await deliver(made.event);
    await closeHoldQuietly(holdId);
    const alarmsBefore = await alarms();

    await replayThrows(async () => {
      await replayIsolated(made.intentId, holdId);
      await replayIsolated(made.intentId, holdId);
    });

    expect(await heldItem(made.issueId)).toMatchObject({
      reason: "held_replay_failed",
      holdId,
      wantedIdr: ROTI_WANTED,
    });
    expect(
      await auditCount(made.issueId, "order_issue.held_replay_failed"),
    ).toBe(1);
    expect(await alarms()).toBe(alarmsBefore + 1);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);
  });

  it("HF-3 the sweep files a never-replayed closed hold once; ticks add nothing; open holds and fresh closes are left alone", async () => {
    __resetHeldReplayCursorsForTest();
    const made = await paidRoti();
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await deliver(made.event);

    await sweep();
    expect(await eventsOf(made.issueId), "hold still open").toHaveLength(1);

    await closeHoldQuietly(holdId, 5);
    await sweep();
    expect(await eventsOf(made.issueId), "closed 5 s ago: grace").toHaveLength(
      1,
    );

    await closeHoldQuietly(holdId, 600);
    const first = await sweep();
    __resetHeldReplayCursorsForTest();
    const second = await sweep();
    expect(first.replayed).toBeGreaterThanOrEqual(1);
    expect(second.replayed, "the second tick adds nothing").toBe(0);
    expect(
      await eventsOf(made.issueId),
      "original and one replay",
    ).toHaveLength(2);
    await deliverAll(made.issueId);
    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(ROTI_WANTED);

    __resetHeldReplayCursorsForTest();
    await sweep();
    await deliverAll(made.issueId);
    expect(await eventsOf(made.issueId)).toHaveLength(2);
    expect(await issueRefunds(made.issueId)).toHaveLength(1);
    expect(await liveTotal(made.issueId)).toBeLessThanOrEqual(CART_TOTAL);
  });

  it("HF-4 the sweep files again a refile that a hold held", async () => {
    __resetHeldReplayCursorsForTest();
    const made = await paidRoti();
    await deliver(made.event);
    const [first] = await issueRefunds(made.issueId);
    expect(first!.amount_idr).toBe(ROTI_WANTED);
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await owner.query(
      "UPDATE approval_requests SET status = 'expired' WHERE tenant_id = $1 AND object_type = 'payment_refund' AND object_id = $2",
      [w.tenant.tenantId, first!.id],
    );
    const settled = await settleRefundFromChain(
      tenantScope(w.tenant.tenantId),
      first!.id,
    );
    expect(settled.status).toBe("failed");
    expect(await heldItem(made.issueId)).toMatchObject({
      reason: "held_by_refund_hold",
      wantedIdr: ROTI_WANTED,
      holdId,
    });

    await closeHoldQuietly(holdId);
    await sweep();
    __resetHeldReplayCursorsForTest();
    await sweep();

    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(2);
    expect(refunds[1]!.status).not.toBe("failed");
    expect(refunds[1]!.amount_idr).toBe(ROTI_WANTED);
    expect(await liveTotal(made.issueId)).toBeLessThanOrEqual(CART_TOTAL);
    expect(await heldItem(made.issueId)).toBeUndefined();
  });

  it("HF-5 a sweep whose replay keeps failing does not throw, alarms once, and files the refund once the failure is gone", async () => {
    __resetHeldReplayCursorsForTest();
    const made = await paidRoti();
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await deliver(made.event);
    await closeHoldQuietly(holdId);
    const alarmsBefore = await alarms();

    await replayThrows(async () => {
      await sweep();
      __resetHeldReplayCursorsForTest();
      await sweep();
    });
    expect(
      await auditCount(made.issueId, "order_issue.held_replay_failed"),
    ).toBe(1);
    expect(await alarms()).toBe(alarmsBefore + 1);
    expect(await issueRefunds(made.issueId)).toHaveLength(0);
    expect((await heldItem(made.issueId))?.reason).toBe("held_replay_failed");

    __resetHeldReplayCursorsForTest();
    await sweep();
    await deliverAll(made.issueId);
    const refunds = await issueRefunds(made.issueId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_idr).toBe(ROTI_WANTED);
    expect(
      await auditCount(made.issueId, "order_issue.held_replay_failed"),
    ).toBe(1);
    expect(await alarms()).toBe(alarmsBefore + 1);
    expect(await heldItem(made.issueId)).toBeUndefined();
  });

  it("HF-6 a hold counted against the intent: the replays and the sweep never pay more than the room left", async () => {
    __resetHeldReplayCursorsForTest();
    const made = await paidRoti();
    const holdId = await openHold(made.intentId, BIG_HOLD);
    await deliver(made.event);
    // The provider's refund of BIG_HOLD is ours: only what is left may go back.
    await resolveRefundReconHold(
      tenantScope(w.tenant.tenantId),
      financeUserId,
      { holdId },
      {
        idempotencyKey: `3yi4x-${randomUUID()}`,
        resolution: "counted_against_intent",
        note: "Dicek di dashboard provider.",
        providerRefundId: `PRF-${randomUUID()}`,
      },
      `3yi4x-${randomUUID()}`,
    );
    await deliverAll(made.issueId);
    for (let tick = 0; tick < 2; tick += 1) {
      __resetHeldReplayCursorsForTest();
      await sweep();
      await deliverAll(made.issueId);
    }

    expect(await liveTotal(made.issueId)).toBeLessThanOrEqual(
      CART_TOTAL - BIG_HOLD,
    );
    expect(await issueRefunds(made.issueId)).toHaveLength(1);
    expect(await heldItem(made.issueId)).toBeUndefined();
  });
});

// ---- the follow-up list over HTTP -------------------------------------------

const HELD_PATH = "/api/payments/admin/refunds/follow-ups/held";

describe("legend-3yi4x the held follow-up list over HTTP", () => {
  let w2: World;
  let finance: { client: ReturnType<typeof agent> };
  let noPermission: { client: ReturnType<typeof agent> };
  let outletOnly: { client: ReturnType<typeof agent> };
  let finance2: { client: ReturnType<typeof agent> };
  let first: Held;
  let second: Held;
  let foreign: Held;

  type Held = Awaited<ReturnType<typeof heldRoti>>;

  async function user(
    world: World,
    permissions: string[],
    scope: { type: "tenant" } | { type: "outlet"; outletId: string },
  ) {
    const roleId = randomUUID();
    await owner.query(
      `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
       VALUES ($1, $2, $3, false, NULL, $4, false, '["tenant","outlet"]')`,
      [
        roleId,
        world.tenant.tenantId,
        `Penonton Uji ${roleId.slice(0, 6)}`,
        JSON.stringify(permissions),
      ],
    );
    const client = agent(world.app);
    await signUp(client, "Penonton Held");
    const session = await client.get("/api/auth/get-session");
    const userId = session.body.user.id as string;
    await owner.query(
      `INSERT INTO role_assignments
         (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
       VALUES ($1, $2, $3, $4, $5, now() - interval '1 minute', $2)`,
      [
        world.tenant.tenantId,
        userId,
        roleId,
        scope.type,
        scope.type === "outlet" ? scope.outletId : null,
      ],
    );
    return { client };
  }

  const get = (
    who: { client: ReturnType<typeof agent> },
    world: World,
    query = "",
  ) =>
    who.client
      .get(`${HELD_PATH}${query}`)
      .set("Host", world.tenant.hostname)
      .set(originHeader);

  /** A held refund (hold open, event delivered) of `world`. */
  async function heldRoti(world: World) {
    const saved = w;
    w = world;
    try {
      const made = await paidRoti();
      const holdId = await openHold(made.intentId, BIG_HOLD);
      await deliver(made.event);
      return { ...made, holdId };
    } finally {
      w = saved;
    }
  }

  beforeAll(async () => {
    w2 = await createWorld();
    await prepare(w2);
    const view = ["payment.transaction.view"];
    finance = await user(w, view, { type: "tenant" });
    noPermission = await user(w, [], { type: "tenant" });
    outletOnly = await user(w, view, {
      type: "outlet",
      outletId: w.tenant.outletId,
    });
    finance2 = await user(w2, view, { type: "tenant" });
    first = await heldRoti(w);
    second = await heldRoti(w);
    foreign = await heldRoti(w2);
  }, 180_000);

  it("HF-7 no session: 401; no payment.transaction.view: 403", async () => {
    const anonymous = await agent(w.app)
      .get(HELD_PATH)
      .set("Host", w.tenant.hostname)
      .set(originHeader);
    expect(anonymous.status).toBe(401);
    expect((await get(noPermission, w)).status).toBe(403);
  });

  it("HF-8 outlet-only access: 403 without outletId or for another outlet, 200 for its own", async () => {
    expect((await get(outletOnly, w)).status).toBe(403);
    expect(
      (await get(outletOnly, w, `?outletId=${w.ids.otherOutlet}`)).status,
    ).toBe(403);
    const own = await get(outletOnly, w, `?outletId=${w.tenant.outletId}`);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const ids = own.body.data.map(
      (row: { orderIssueId: string }) => row.orderIssueId,
    );
    expect(ids).toContain(first.issueId);
  });

  it("HF-9 another tenant's rows never show, whoever asks", async () => {
    const mine = await get(finance, w, "?limit=100");
    expect(mine.status).toBe(200);
    const mineIds = mine.body.data.map(
      (row: { orderIssueId: string }) => row.orderIssueId,
    );
    expect(mineIds).toContain(first.issueId);
    expect(mineIds).not.toContain(foreign.issueId);

    const theirs = await get(finance2, w2, "?limit=100");
    expect(theirs.status).toBe(200);
    const theirIds = theirs.body.data.map(
      (row: { orderIssueId: string }) => row.orderIssueId,
    );
    expect(theirIds).toEqual([foreign.issueId]);
    // Asking my tenant's host with the other tenant's user gives nothing.
    expect((await get(finance2, w)).status).not.toBe(200);
  });

  it("HF-10 a page of one continues with its cursor; a bad cursor answers 422", async () => {
    const page1 = await get(finance, w, "?limit=1");
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(1);
    expect(page1.body.meta.nextCursor).toEqual(expect.any(String));
    const page2 = await get(
      finance,
      w,
      `?limit=1&cursor=${encodeURIComponent(page1.body.meta.nextCursor)}`,
    );
    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(1);
    const seen = [page1.body.data[0], page2.body.data[0]].map(
      (row: { orderIssueId: string }) => row.orderIssueId,
    );
    expect(new Set(seen)).toEqual(new Set([first.issueId, second.issueId]));

    for (const cursor of [
      "not-a-cursor",
      encodeCursor(["not-a-date", randomUUID()]),
      encodeCursor(["2026-12-02T00:00:00.000Z", "not-a-uuid"]),
      encodeCursor(["2026-12-02T00:00:00.000Z"]),
    ])
      expect(
        (await get(finance, w, `?cursor=${encodeURIComponent(cursor)}`)).status,
        cursor,
      ).toBe(422);
  });

  it("HF-11 the old follow-up list also answers 422 for a bad cursor", async () => {
    const response = await finance.client
      .get(
        `/api/payments/admin/refunds/follow-ups?cursor=${encodeURIComponent(
          encodeCursor(["not-a-date", "not-a-uuid"]),
        )}`,
      )
      .set("Host", w.tenant.hostname)
      .set(originHeader);
    expect(response.status).toBe(422);
  });

  it("HF-12 the sweep runs at most once in 5 minutes per tenant", async () => {
    __resetHeldSweepThrottleForTest();
    __resetHeldReplayCursorsForTest();
    const context = tenantScope(w.tenant.tenantId);
    const ran = await runHeldRecoveryRefundSweep(context);
    expect(ran.throttled).toBe(false);

    // A hold closed long ago and never replayed, after the first tick.
    const made = await heldRoti(w);
    await closeHoldQuietly(made.holdId);

    const skipped = await runHeldRecoveryRefundSweep(context);
    expect(skipped).toMatchObject({ throttled: true, issues: 0, replayed: 0 });
    expect(
      await eventsOf(made.issueId),
      "throttled: nothing replayed",
    ).toHaveLength(1);

    __resetHeldSweepThrottleForTest();
    const again = await runHeldRecoveryRefundSweep(context);
    expect(again.throttled).toBe(false);
    expect(await eventsOf(made.issueId)).toHaveLength(2);
  });
});
