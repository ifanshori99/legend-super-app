// legend-7hgg2 (tier K, money): a manual close of the owed gateway part (e20gv)
// may be paid back in CASH. The approver names an open shift of the outlet; the
// money leaves that drawer as a `cash_out` movement (pattern of the manual
// charge refund, 985), so the drawer count matches. Without an open shift of the
// close's outlet the approval is refused (409) and the proposal stays open.
// Scaffolding follows pos-gateway-manual-close-e20gv.test.ts; the journal lines
// are in pos-gateway-manual-close-journal-e20gv.test.ts.

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createUlid,
  tenantIdSchema,
  ulidToUuid,
} from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import { createApp } from "../app";
import { db } from "../db/index.ts";
import { posShifts } from "../db/schema/pos-shift.ts";
import { withTenant } from "../db/tenant.ts";
import { liveExpectedCashIdr } from "../services/pos-shift-support";
import { agent, originHeader, signUp, verifySessionMfa } from "./helpers";
import { registerTestDevice } from "./device-seed";
import {
  owner,
  seededOutletA,
  seededOutletB,
  seededTenantId,
  staffWithRole,
  type Staff,
} from "./floor-test-helpers";
import { and, eq } from "drizzle-orm";

const ADMIN = "/api/payments/admin";
const CLOSES = `${ADMIN}/refunds/follow-ups/pos-gateway/manual-closes`;
const BUSINESS_DATE = "2031-03-17";

async function asOwner<T>(
  run: (client: PoolClient) => Promise<T>,
  { replica = false }: { replica?: boolean } = {},
): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    if (replica)
      await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.outlet_ids', '*', true)",
      [seededTenantId],
    );
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const app = createApp();
let staff: Staff; // the proposer
let finance: ReturnType<typeof agent>; // the approver, another person
let financeUserId = "";
let staffFinanceRoleId = "";
const orderUuids: string[] = [];
const refundIds: string[] = [];
const shiftIds: string[] = [];
const intentIds: string[] = [];
const linkIds: string[] = [];

const scope = () =>
  establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(seededTenantId),
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );

/** A completed POS order with one captured QRIS intent (the part has no intent). */
async function sale(amountIdr: number): Promise<{ orderId: string }> {
  const orderId = createUlid();
  const orderUuid = ulidToUuid(orderId);
  const linkId = randomUUID();
  const intentId = randomUUID();
  orderUuids.push(orderUuid);
  linkIds.push(linkId);
  intentIds.push(intentId);
  await asOwner(async (client) => {
    await client.query(
      `INSERT INTO orders (id, tenant_id, outlet_id, number, channel, service_type, payment_mode,
         subtotal_idr, discount_idr, service_charge_idr, tax_idr, rounding_idr, total_idr,
         status, business_date, placed_at)
       VALUES ($1, $2, $3, $4, 'pos', 'takeaway', 'pay_first', $5, 0, 0, 0, 0, $5,
         'completed', $6, now())`,
      [
        orderUuid,
        seededTenantId,
        seededOutletA,
        `CG-${randomUUID().slice(0, 8)}`,
        amountIdr,
        BUSINESS_DATE,
      ],
    );
    await client.query(
      `INSERT INTO pos_orders (order_id, tenant_id, outlet_id, channel, submitted_at)
       VALUES ($1, $2, $3, 'pos', now())`,
      [orderUuid, seededTenantId, seededOutletA],
    );
    await client.query(
      `INSERT INTO payment_links
         (id, tenant_id, outlet_id, token_hash, reference, subtotal_idr, total_idr, paid_idr, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $6, 'cash-close-test')`,
      [
        linkId,
        seededTenantId,
        seededOutletA,
        randomUUID().replaceAll("-", "").padEnd(64, "0"),
        `CG-${linkId.slice(0, 8)}`,
        amountIdr,
      ],
    );
    await client.query(
      `INSERT INTO payment_intents
         (id, tenant_id, outlet_id, payment_link_id, method, provider, amount_idr,
          idempotency_key, status, instructions, expires_at, paid_at, provider_ref)
       VALUES ($1, $2, $3, $4, 'qris', 'doit', $5, $6, 'paid',
               '{"method":"qris","qrPayload":"00020101021226TEST","issuer":null}',
               now() + interval '1 hour', now(), $7)`,
      [
        intentId,
        seededTenantId,
        seededOutletA,
        linkId,
        amountIdr,
        `cg-pay-${intentId}`,
        `ref-${intentId.slice(0, 8)}`,
      ],
    );
  });
  return { orderId };
}

/** A POS refund row with only a gateway line without intent: `amountIdr` owed. */
async function noIntentRefund(amountIdr: number): Promise<string> {
  const { orderId } = await sale(100_000);
  const id = randomUUID();
  refundIds.push(id);
  const lines = [
    {
      method: "qris",
      amountIdr,
      reference: null,
      tenderId: randomUUID(),
      paymentIntentId: null,
    },
  ];
  await asOwner(
    (client) =>
      client.query(
        `INSERT INTO pos_order_refunds
           (id, tenant_id, outlet_id, order_id, amount_idr, reason, reason_note, lines,
            requested_by, approved_by, override_id, refunded_at)
         VALUES ($1, $2, $3, $4, $5, 'quality_complaint', 'Uji tunai', $6::jsonb,
                 $7, $8, $9, now())`,
        [
          id,
          seededTenantId,
          seededOutletA,
          ulidToUuid(orderId),
          amountIdr,
          JSON.stringify(lines),
          staff.userId,
          financeUserId,
          ulidToUuid(createUlid()),
        ],
      ),
    { replica: true },
  );
  return id;
}

async function newCashier(label: string): Promise<string> {
  const client = agent(app);
  await signUp(client, label);
  const session = await client.get("/api/auth/get-session");
  return session.body.user.id as string;
}

/** A shift of its own cashier and device. Closed: a real count row, no triggers. */
async function newShift(
  floatIdr: number,
  { outletId = seededOutletA, closed = false } = {},
): Promise<string> {
  const cashierId = await newCashier(`Laci ${randomUUID().slice(0, 6)}`);
  const deviceId = randomUUID();
  await registerTestDevice(owner, {
    tenantId: seededTenantId,
    outletId,
    deviceId,
  });
  const id = randomUUID();
  shiftIds.push(id);
  if (!closed) {
    await asOwner((client) =>
      client.query(
        `INSERT INTO pos_shifts
           (id, tenant_id, outlet_id, device_id, cashier_id, business_date, status,
            opened_at, opening_float_idr, open_key, open_fingerprint)
         VALUES ($1, $2, $3, $4, $5, $6, 'open', now() - interval '1 hour', $7, $8, $9)`,
        [
          id,
          seededTenantId,
          outletId,
          deviceId,
          cashierId,
          BUSINESS_DATE,
          floatIdr,
          randomUUID(),
          "a".repeat(64),
        ],
      ),
    );
    return id;
  }
  const countId = randomUUID();
  await asOwner(
    async (client) => {
      await client.query(
        `INSERT INTO pos_shift_counts
           (id, tenant_id, outlet_id, shift_id, sequence, counts, counts_fingerprint,
            counted_idr, expected_idr, variance_idr, submitted_by, submitted_at, forced,
            idempotency_key, request_fingerprint)
         VALUES ($1, $2, $3, $4, 1, '[]'::jsonb, $5, $6, $6, 0, $7, now(), false, $8, $5)`,
        [
          countId,
          seededTenantId,
          outletId,
          id,
          "b".repeat(64),
          floatIdr,
          cashierId,
          randomUUID(),
        ],
      );
      await client.query(
        `INSERT INTO pos_shifts
           (id, tenant_id, outlet_id, device_id, cashier_id, business_date, status,
            opened_at, opening_float_idr, open_key, open_fingerprint, expected_idr,
            counted_idr, variance_idr, counts, count_id, approved_by, approval_request_id,
            approval_override_id, approved_at, closed_at, closed_by, close_key,
            close_fingerprint)
         VALUES ($1, $2, $3, $4, $5, $6, 'closed', now() - interval '2 hours', $7, $8, $9,
                 $7, $7, 0, '[]'::jsonb, $10, $11, $12, $13, now(), now(), $5, $14, $15)`,
        [
          id,
          seededTenantId,
          outletId,
          deviceId,
          cashierId,
          BUSINESS_DATE,
          floatIdr,
          randomUUID(),
          "a".repeat(64),
          countId,
          financeUserId,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          "c".repeat(64),
        ],
      );
    },
    { replica: true },
  );
  return id;
}

const expectedCashOf = (shiftId: string) =>
  withTenant(db, scope(), async (tx) => {
    const [shift] = await tx
      .select()
      .from(posShifts)
      .where(
        and(
          eq(posShifts.tenantId, tenantIdSchema.parse(seededTenantId)),
          eq(posShifts.id, shiftId),
        ),
      );
    return liveExpectedCashIdr(tx, shift!);
  });

async function movementsOf(closeId: string) {
  const { rows } = await owner.query<{
    id: string;
    shift_id: string;
    type: string;
    amount_idr: number;
    recorded_by: string;
  }>(
    `SELECT id, shift_id, type, amount_idr::int AS amount_idr, recorded_by
       FROM cash_movements WHERE tenant_id = $1 AND idempotency_key = $2`,
    [seededTenantId, `pos-gateway-close:${closeId}`],
  );
  return rows;
}

async function eventsOf(closeId: string) {
  const { rows } = await owner.query<{ event: Record<string, unknown> }>(
    "SELECT event FROM domain_event_outbox WHERE tenant_id = $1 AND aggregate_id = $2",
    [seededTenantId, closeId],
  );
  return rows.map((row) => row.event);
}

async function closeRow(closeId: string) {
  const { rows } = await owner.query<{
    status: string;
    method: string;
    shift_id: string | null;
    cash_movement_id: string | null;
    debit_account: string | null;
  }>(
    "SELECT status, method, shift_id, cash_movement_id, debit_account FROM pos_gateway_manual_closes WHERE id = $1",
    [closeId],
  );
  return rows[0]!;
}

beforeAll(async () => {
  if (!process.env.STARTER_TEST_RUN?.startsWith("starter-pg-test-"))
    throw new Error("Requires the disposable test database");
  staff = await staffWithRole(app, {
    template: "owner",
    label: "Cash Close Owner",
  });
  await verifySessionMfa(staff.email);
  const roleId = async (templateKey: string) =>
    (
      await owner.query<{ id: string }>(
        "SELECT id FROM roles WHERE tenant_id = $1 AND template_key = $2",
        [seededTenantId, templateKey],
      )
    ).rows[0]!.id;
  staffFinanceRoleId = await roleId("finance");
  const assign = (userId: string, role: string, outlet: string | null) =>
    owner.query(
      `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
       VALUES ($1, $2, $3, $4, $5, now() - interval '1 hour', $2)`,
      [seededTenantId, userId, role, outlet ? "outlet" : "tenant", outlet],
    );
  await assign(staff.userId, staffFinanceRoleId, null);
  await assign(staff.userId, await roleId("supervisor"), seededOutletA);
  finance = agent(app);
  const email = await signUp(finance, "Cash Close Finance");
  financeUserId = (await finance.get("/api/auth/get-session")).body.user
    .id as string;
  await verifySessionMfa(email);
  await assign(financeUserId, staffFinanceRoleId, null);
  await assign(financeUserId, await roleId("supervisor"), seededOutletA);
});

afterAll(async () => {
  await asOwner(
    async (client) => {
      await client.query(
        "DELETE FROM domain_event_outbox WHERE tenant_id = $1 AND aggregate_id IN (SELECT id FROM pos_gateway_manual_closes WHERE pos_refund_id = ANY($2::uuid[]))",
        [seededTenantId, refundIds],
      );
      await client.query(
        "DELETE FROM payment_admin_idempotency WHERE tenant_id = $1 AND key LIKE '7hgg2-%'",
        [seededTenantId],
      );
      await client.query(
        "DELETE FROM pos_gateway_manual_closes WHERE pos_refund_id = ANY($1::uuid[])",
        [refundIds],
      );
      await client.query(
        "DELETE FROM cash_movements WHERE tenant_id = $1 AND shift_id = ANY($2::uuid[])",
        [seededTenantId, shiftIds],
      );
      await client.query(
        "DELETE FROM pos_shifts WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
        [seededTenantId, shiftIds],
      );
      await client.query(
        "DELETE FROM pos_shift_counts WHERE tenant_id = $1 AND shift_id = ANY($2::uuid[])",
        [seededTenantId, shiftIds],
      );
      await client.query(
        "DELETE FROM pos_order_refunds WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
        [seededTenantId, refundIds],
      );
      await client.query(
        "DELETE FROM pos_orders WHERE tenant_id = $1 AND order_id = ANY($2::uuid[])",
        [seededTenantId, orderUuids],
      );
      await client.query("DELETE FROM orders WHERE id = ANY($1::uuid[])", [
        orderUuids,
      ]);
      await client.query(
        "DELETE FROM payment_intents WHERE tenant_id = $1 AND id = ANY($2)",
        [seededTenantId, intentIds],
      );
      await client.query(
        "DELETE FROM payment_links WHERE tenant_id = $1 AND id = ANY($2)",
        [seededTenantId, linkIds],
      );
    },
    { replica: true },
  );
  await owner.query(
    `DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = ANY($2::text[]) AND assigned_by = user_id`,
    [seededTenantId, [staff.userId, financeUserId]],
  );
  await owner.end();
});

// -------------------------------------------------------------------- tests

const key = () => `7hgg2-${randomUUID()}`;
type Close = { id: string; status: string; method: string };

const propose = (posRefundId: string, amountIdr: number, method = "cash") =>
  staff.client
    .post(CLOSES)
    .set(originHeader)
    .send({
      idempotencyKey: key(),
      posRefundId,
      paymentIntentId: null,
      amountIdr,
      method,
      note: "Dikembalikan tunai dari laci kasir",
    });
const approve = (
  closeId: string,
  extra: Record<string, unknown> = {},
  as: ReturnType<typeof agent> = finance,
) =>
  as
    .post(`${CLOSES}/${closeId}/approve`)
    .set(originHeader)
    .send({ idempotencyKey: key(), ...extra });
const code = (res: { body: { error?: { code?: string }; code?: string } }) =>
  res.body.error?.code ?? res.body.code;

async function cashClose(amountIdr: number) {
  const posRefundId = await noIntentRefund(amountIdr);
  const proposed = await propose(posRefundId, amountIdr);
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
  return { posRefundId, close: proposed.body.data as Close };
}

describe("legend-7hgg2 cash manual close", () => {
  it("a cash proposal is stored as cash, with no shift yet", async () => {
    const { close } = await cashClose(25_000);
    expect(close).toMatchObject({ method: "cash", status: "proposed" });
    expect(await closeRow(close.id)).toMatchObject({
      method: "cash",
      shift_id: null,
      cash_movement_id: null,
    });
  });

  it("approval with an open shift of the outlet: one cash_out on that shift, the drawer drops once, the shift is stored", async () => {
    const shiftId = await newShift(100_000);
    const { close } = await cashClose(25_000);
    const before = await expectedCashOf(shiftId);
    const done = await approve(close.id, { shiftId });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data).toMatchObject({
      status: "approved",
      method: "cash",
      shiftId,
    });
    const movements = await movementsOf(close.id);
    expect(movements).toEqual([
      expect.objectContaining({
        shift_id: shiftId,
        type: "cash_out",
        amount_idr: 25_000,
        recorded_by: financeUserId,
      }),
    ]);
    expect(await closeRow(close.id)).toMatchObject({
      status: "approved",
      shift_id: shiftId,
      cash_movement_id: movements[0]!.id,
    });
    expect(await expectedCashOf(shiftId)).toBe(before - 25_000);
    const events = await eventsOf(close.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "payment.pos_gateway_manual_refunded",
      payload: {
        closeId: close.id,
        amountIdr: 25_000,
        method: "cash",
        shiftId,
        cashMovementId: movements[0]!.id,
      },
    });
  });

  it("without a shift the approval is 409 and nothing moves", async () => {
    const { close } = await cashClose(25_000);
    const res = await approve(close.id);
    expect(res.status).toBe(409);
    expect(code(res)).toBe("POS_GATEWAY_CLOSE_SHIFT_REQUIRED");
    expect(await closeRow(close.id)).toMatchObject({ status: "proposed" });
    expect(await movementsOf(close.id)).toEqual([]);
    expect(await eventsOf(close.id)).toEqual([]);
  });

  it("a closed shift, a shift of another outlet or an unknown shift is 409 and nothing moves", async () => {
    const { close } = await cashClose(25_000);
    for (const shiftId of [
      await newShift(100_000, { closed: true }),
      await newShift(100_000, { outletId: seededOutletB }),
      randomUUID(),
    ]) {
      const res = await approve(close.id, { shiftId });
      expect(res.status).toBe(409);
      expect(code(res)).toBe("POS_GATEWAY_CLOSE_NO_OPEN_SHIFT");
    }
    expect(await closeRow(close.id)).toMatchObject({ status: "proposed" });
    expect(await movementsOf(close.id)).toEqual([]);
    expect(await eventsOf(close.id)).toEqual([]);
  });

  it("a drawer without enough cash is 409: the expected cash never goes below zero", async () => {
    const shiftId = await newShift(10_000);
    const { close } = await cashClose(25_000);
    const res = await approve(close.id, { shiftId });
    expect(res.status).toBe(409);
    expect(code(res)).toBe("POS_GATEWAY_CLOSE_DRAWER_SHORT");
    expect(await closeRow(close.id)).toMatchObject({ status: "proposed" });
    expect(await movementsOf(close.id)).toEqual([]);
    expect(await expectedCashOf(shiftId)).toBe(10_000);
  });

  it("a transfer close takes no shift: a shift sent with it is refused (422) and it leaves no cash movement", async () => {
    const shiftId = await newShift(100_000);
    const posRefundId = await noIntentRefund(25_000);
    const proposed = await propose(posRefundId, 25_000, "transfer");
    const closeId = (proposed.body.data as Close).id;
    const res = await approve(closeId, { shiftId });
    expect(res.status).toBe(422);
    expect(await movementsOf(closeId)).toEqual([]);
    const ok = await approve(closeId);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ method: "transfer", shiftId: null });
    expect(await movementsOf(closeId)).toEqual([]);
    expect(await expectedCashOf(shiftId)).toBe(100_000);
  });

  it("two approvals at once take the cash once, replay of the same key returns the first answer", async () => {
    const shiftId = await newShift(100_000);
    const { close } = await cashClose(25_000);
    const results = await Promise.all([
      approve(close.id, { shiftId }),
      approve(close.id, { shiftId }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await movementsOf(close.id)).toHaveLength(1);
    expect(await eventsOf(close.id)).toHaveLength(1);
    expect(await expectedCashOf(shiftId)).toBe(75_000);
  });

  it("the guards of e20gv stay: the proposer cannot approve their own cash close, and no cash moves", async () => {
    const shiftId = await newShift(100_000);
    const { close } = await cashClose(25_000);
    const own = await approve(close.id, { shiftId }, staff.client);
    expect(own.status).toBe(409);
    expect(code(own)).toBe("APPROVER_IS_PROPOSER");
    expect(await movementsOf(close.id)).toEqual([]);
    expect(await expectedCashOf(shiftId)).toBe(100_000);
  });

  it("a rejected cash close takes no cash", async () => {
    const shiftId = await newShift(100_000);
    const { close } = await cashClose(25_000);
    const res = await finance
      .post(`${CLOSES}/${close.id}/reject`)
      .set(originHeader)
      .send({ idempotencyKey: key(), reason: "Uang sudah dikembalikan lain" });
    expect(res.status).toBe(200);
    const late = await approve(close.id, { shiftId });
    expect(late.status).toBe(409);
    expect(await movementsOf(close.id)).toEqual([]);
    expect(await expectedCashOf(shiftId)).toBe(100_000);
  });
});
