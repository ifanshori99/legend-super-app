// legend-dfkgi (tier K, money): hardening of the cash manual close (7hgg2).
// - the shift stored on an approved close is the shift of its own cash_out (a
//   composite FK, so no later writer can point the close at another drawer);
// - a replayed approval takes the cash once;
// - the key `pos-gateway-close:<id>` already held by another cash_out is 409,
//   never a 500 and never a second cash_out.
// The journal side (the cash_out is checked before the books move) is in
// pos-gateway-manual-close-journal-e20gv.test.ts.
// Scaffolding follows pos-gateway-manual-close-cash-7hgg2.test.ts.

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createUlid, tenantIdSchema, ulidToUuid } from "@starter/shared/core";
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
  seededTenantId,
  staffWithRole,
  type Staff,
} from "./floor-test-helpers";
import { and, eq } from "drizzle-orm";

const ADMIN = "/api/payments/admin";
const CLOSES = `${ADMIN}/refunds/follow-ups/pos-gateway/manual-closes`;
const BUSINESS_DATE = "2031-03-19";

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
        "DELETE FROM payment_admin_idempotency WHERE tenant_id = $1 AND key LIKE 'dfkgi-%'",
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

const key = () => `dfkgi-${randomUUID()}`;
type Close = { id: string; status: string; method: string };

const propose = (posRefundId: string, amountIdr: number, method = "cash") =>
  staff.client.post(CLOSES).set(originHeader).send({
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

/** A cash_out recorded by hand (not by the manual close) with the given key. */
async function manualCashOut(shiftId: string, idempotencyKey: string) {
  await owner.query(
    `INSERT INTO cash_movements
       (tenant_id, outlet_id, shift_id, type, amount_idr, reason_note, recorded_by,
        recorded_at, needs_approval, idempotency_key, request_fingerprint)
     VALUES ($1, $2, $3, 'cash_out', 1000, 'Kas keluar manual uji', $4, now(), false, $5, $6)`,
    [
      seededTenantId,
      seededOutletA,
      shiftId,
      financeUserId,
      idempotencyKey,
      "d".repeat(64),
    ],
  );
}

describe("legend-dfkgi cash manual close hardening", () => {
  it("approving twice with the same idempotency key: one cash_out, the same answer, one event", async () => {
    const shiftId = await newShift(100_000);
    const { close } = await cashClose(25_000);
    const before = await expectedCashOf(shiftId);
    const body = { idempotencyKey: key(), shiftId };
    const first = await finance
      .post(`${CLOSES}/${close.id}/approve`)
      .set(originHeader)
      .send(body);
    const second = await finance
      .post(`${CLOSES}/${close.id}/approve`)
      .set(originHeader)
      .send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await movementsOf(close.id)).toHaveLength(1);
    expect(await eventsOf(close.id)).toHaveLength(1);
    // The journal side of one event: pos-gateway-manual-close-journal-e20gv
    // (dfkgi-j-05) posts a replayed cash close once.
    expect(await expectedCashOf(shiftId)).toBe(before - 25_000);
  });

  it("the key of the close already held by a hand-made cash_out on the same shift is 409, no second cash_out", async () => {
    const shiftId = await newShift(100_000);
    const { close } = await cashClose(25_000);
    await manualCashOut(shiftId, `pos-gateway-close:${close.id}`);
    const before = await expectedCashOf(shiftId);
    const res = await approve(close.id, { shiftId });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(code(res)).toBe("POS_GATEWAY_CLOSE_KEY_TAKEN");
    expect(await movementsOf(close.id)).toHaveLength(1);
    expect(await closeRow(close.id)).toMatchObject({
      status: "proposed",
      shift_id: null,
      cash_movement_id: null,
    });
    expect(await eventsOf(close.id)).toEqual([]);
    expect(await expectedCashOf(shiftId)).toBe(before);
  });

  it("the key held by a hand-made cash_out on another shift is 409 as well", async () => {
    const other = await newShift(100_000);
    const shiftId = await newShift(100_000);
    const { close } = await cashClose(25_000);
    await manualCashOut(other, `pos-gateway-close:${close.id}`);
    const before = await expectedCashOf(shiftId);
    const res = await approve(close.id, { shiftId });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(code(res)).toBe("POS_GATEWAY_CLOSE_KEY_TAKEN");
    const movements = await movementsOf(close.id);
    expect(movements).toHaveLength(1);
    expect(movements[0]!.shift_id).toBe(other);
    expect(await closeRow(close.id)).toMatchObject({ status: "proposed" });
    expect(await eventsOf(close.id)).toEqual([]);
    expect(await expectedCashOf(shiftId)).toBe(before);
  });

  it("an approved close cannot be pointed at another shift than the one of its cash_out", async () => {
    const shiftId = await newShift(100_000);
    const other = await newShift(100_000);
    const { close } = await cashClose(25_000);
    const done = await approve(close.id, { shiftId });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await expect(
      owner.query(
        "UPDATE pos_gateway_manual_closes SET shift_id = $2 WHERE id = $1",
        [close.id, other],
      ),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "pos_gateway_manual_closes_cash_movement_shift_fk",
    });
    expect(await closeRow(close.id)).toMatchObject({ shift_id: shiftId });
  });
});
