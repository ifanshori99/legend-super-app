// POS refund: the online (QRIS) part nobody paid yet (bead legend-4itg8).
//
// A POS refund files a `system:pos` WS-05 refund request for its gateway part
// (legend-ghgei). Money can still stay owed with only an audit row: a cap
// shortfall, a gateway line with no payment intent, or a rejected/expired
// request. This file covers the derived WS-05 list of those three sources
// (GET .../refunds/follow-ups/pos-gateway) and the `gatewayRefunds` the POS
// refund response now carries. Scaffolding follows pos-refund-gateway-autofile.

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createUlid,
  outletIdSchema,
  tenantIdSchema,
  ulidToUuid,
  userIdSchema,
} from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import { createApp } from "../app";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { refundPosOrder } from "../services/pos-order-corrections";
import { requestPosRefundGatewayPart } from "../services/pos-refund-gateway";
import { agent, signUp, verifySessionMfa } from "./helpers";
import {
  createIsolatedTenant,
  dropIsolatedTenant,
  owner,
  seededOutletA,
  seededOutletB,
  seededTenantId,
  staffWithRole,
  staffOfIsolatedTenant,
  type IsolatedTenant,
  type Staff,
} from "./floor-test-helpers";
import { pinOverrideFixtureFingerprint } from "./pos-override-fixture.ts";

const ADMIN = "/api/payments/admin";
const LIST = `${ADMIN}/refunds/follow-ups/pos-gateway`;
const BUSINESS_DATE = "2031-03-16";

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
let otherTenant: IsolatedTenant;
let otherFinance: ReturnType<typeof agent>;
let staff: Staff; // the cashier: requester of the POS refund and of manual refunds
const approverUserIds: string[] = [];
let staffFinanceRoleId = "";
let savedPolicies: Record<string, unknown>[] = [];
const intentIds: string[] = [];
const linkIds: string[] = [];
const orderUuids: string[] = [];
const overrideUuids: string[] = [];

const scope = () =>
  establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(seededTenantId),
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );

type Sale = {
  orderId: string; // ULID, as the service takes it
  linkId: string;
  intentId: string;
  amountIdr: number;
};

/**
 * A completed POS order of `amountIdr`, paid by one captured QRIS tender whose
 * intent is paid in full (evidence written), as the POS leaves them.
 */
async function qrisSale(
  amountIdr: number,
  { edc = false }: { edc?: boolean } = {},
): Promise<Sale> {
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
        `GW-${randomUUID().slice(0, 8)}`,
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
       VALUES ($1, $2, $3, $4, $5, $6, $6, $6, 'gateway-autofile-test')`,
      [
        linkId,
        seededTenantId,
        seededOutletA,
        randomUUID().replaceAll("-", "").padEnd(64, "0"),
        `GW-${linkId.slice(0, 8)}`,
        amountIdr,
      ],
    );
    await client.query(
      `INSERT INTO payment_intents
         (id, tenant_id, outlet_id, payment_link_id, method, provider, amount_idr,
          idempotency_key, status, instructions, expires_at, paid_at, provider_ref,
          edc_transaction_id)
       VALUES ($1, $2, $3, $4, 'qris', 'doit', $5, $6, 'paid',
               '{"method":"qris","qrPayload":"00020101021226TEST","issuer":null}',
               now() + interval '1 hour', now(), $7, $8)`,
      [
        intentId,
        seededTenantId,
        seededOutletA,
        linkId,
        amountIdr,
        `gw-pay-${intentId}`,
        `ref-${intentId.slice(0, 8)}`,
        edc ? randomUUID() : null,
      ],
    );
    await client.query(
      `INSERT INTO payment_evidence (tenant_id, outlet_id, payment_intent_id, provider, provider_ref, method, source, amount_idr, received_at)
       VALUES ($1, $2, $3, 'doit', $4, 'qris', 'verified_webhook', $5, now())`,
      [
        seededTenantId,
        seededOutletA,
        intentId,
        `evidence-${intentId}`,
        amountIdr,
      ],
    );
    await client.query(
      `INSERT INTO pos_order_tenders (tenant_id, outlet_id, order_id, method, provider,
          payment_link_id, payment_link_token_sealed, payment_intent_id, amount_idr,
          status, requested_at, resolved_at)
       VALUES ($1, $2, $3, 'qris', 'doit', $4, 'sealed-test-token', $5, $6,
               'captured', now() - interval '1 minute', now())`,
      [seededTenantId, seededOutletA, orderUuid, linkId, intentId, amountIdr],
    );
  });
  return { orderId, linkId, intentId, amountIdr };
}

/** An approved supervisor-PIN override of the refund (requester `staff`). */
async function approval(orderId: string, valueIdr: number) {
  const overrideId = createUlid();
  overrideUuids.push(ulidToUuid(overrideId));
  await asOwner((client) =>
    client.query(
      `INSERT INTO pos_overrides
         (id, tenant_id, outlet_id, action, method, status, requested_by, approved_by,
          reason, value_idr, object_type, object_id, request_fingerprint, created_at, resolved_at)
       VALUES ($1, $2, $3, 'refund', 'supervisor_pin', 'approved', $4, $5,
               'Pelanggan salah pesan', $6, 'order', $7, $8, now(), now())`,
      [
        ulidToUuid(overrideId),
        seededTenantId,
        seededOutletA,
        staff.userId,
        approverUserIds[0],
        valueIdr,
        orderId,
        // The POS order consumer re-derives the fingerprint from the stored row
        // (legend-fjwxo), so a raw fixture row needs a real one.
        pinOverrideFixtureFingerprint({
          requestedBy: staff.userId,
          outletId: seededOutletA,
          action: "refund",
          valueIdr,
          reason: "Pelanggan salah pesan",
          objectType: "order",
          objectId: orderId,
          approverUserId: approverUserIds[0]!,
        }),
      ],
    ),
  );
  return { approvedBy: approverUserIds[0]!, overrideId };
}

/** The POS refund input of `amountIdr`; reuse one input to replay the request. */
async function refundInput(sale: Sale, amountIdr: number) {
  return {
    reason: "quality_complaint",
    reasonNote: "Gateway part uji",
    amountIdr,
    idempotencyKey: randomUUID(),
    ...(await approval(sale.orderId, amountIdr)),
  } as Parameters<typeof refundPosOrder>[4];
}

const posRefund = (sale: Sale, input: Parameters<typeof refundPosOrder>[4]) =>
  refundPosOrder(
    scope(),
    {
      userId: userIdSchema.parse(staff.userId),
      deviceId: null,
      expectedVersion: null,
    },
    outletIdSchema.parse(seededOutletA),
    sale.orderId,
    input,
  );

async function refundRows(intentId: string) {
  const { rows } = await owner.query<{
    id: string;
    status: string;
    amount: string;
    requested_by: string;
  }>(
    "SELECT id, status, amount_idr::text AS amount, requested_by FROM payment_refunds WHERE tenant_id = $1 AND payment_intent_id = $2 ORDER BY created_at, id",
    [seededTenantId, intentId],
  );
  return rows;
}

beforeAll(async () => {
  if (!process.env.STARTER_TEST_RUN?.startsWith("starter-pg-test-"))
    throw new Error("Requires the disposable test database");
  staff = await staffWithRole(app, {
    template: "owner",
    label: "Gateway Owed Owner",
  });
  await verifySessionMfa(staff.email);
  const roleId = async (templateKey: string) =>
    (
      await owner.query<{ id: string }>(
        "SELECT id FROM roles WHERE tenant_id = $1 AND template_key = $2",
        [seededTenantId, templateKey],
      )
    ).rows[0]!.id;
  const financeUser = async (label: string) => {
    const client = agent(app);
    const email = await signUp(client, label);
    const session = await client.get("/api/auth/get-session");
    const userId = session.body.user.id as string;
    approverUserIds.push(userId);
    await verifySessionMfa(email);
    await owner.query(
      `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
       VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 hour', $2)`,
      [seededTenantId, userId, await roleId("finance")],
    );
    await owner.query(
      `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
       VALUES ($1, $2, $3, 'outlet', $4, now() - interval '1 hour', $2)`,
      [seededTenantId, userId, await roleId("supervisor"), seededOutletA],
    );
    return client;
  };
  // The cashier also holds Finance and outlet supervisor, so only four-eyes
  // (never a missing role) can stop them approving their own POS refund.
  staffFinanceRoleId = await roleId("finance");
  await owner.query(
    `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 hour', $2)`,
    [seededTenantId, staff.userId, staffFinanceRoleId],
  );
  await owner.query(
    `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'outlet', $4, now() - interval '1 hour', $2)`,
    [seededTenantId, staff.userId, await roleId("supervisor"), seededOutletA],
  );
  await financeUser("Gateway Owed Finance");
  // A second tenant whose finance user reads the same list: sees nothing of ours.
  otherTenant = await createIsolatedTenant("pos-gw-owed-4itg8");
  const otherStaff = await staffOfIsolatedTenant(app, otherTenant);
  await verifySessionMfa(otherStaff.email);
  const otherFinanceRole = (
    await owner.query<{ id: string }>(
      `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
       SELECT gen_random_uuid(), $1, name, is_template, template_key, permissions, mfa_required, allowed_scope_types
         FROM roles WHERE tenant_id = $2 AND template_key = 'finance'
       RETURNING id`,
      [otherTenant.tenantId, seededTenantId],
    )
  ).rows[0]!.id;
  await owner.query(
    `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 hour', $2)`,
    [otherTenant.tenantId, otherStaff.userId, otherFinanceRole],
  );
  otherFinance = otherStaff.client;
  // One tier for every amount: Finance decides in a single level.
  savedPolicies = (
    await owner.query(
      "SELECT * FROM approval_policies WHERE tenant_id = $1 AND action_type = 'refund'",
      [seededTenantId],
    )
  ).rows;
  await owner.query(
    "DELETE FROM approval_policies WHERE tenant_id = $1 AND action_type = 'refund'",
    [seededTenantId],
  );
  await owner.query(
    `INSERT INTO approval_policies (tenant_id, action_type, threshold_idr, approver_role_id, levels)
     VALUES ($1, 'refund', NULL, $2, 1)`,
    [seededTenantId, await roleId("finance")],
  );
});

afterAll(async () => {
  const { rows: refunds } = await owner.query<{ id: string }>(
    "SELECT id FROM payment_refunds WHERE payment_intent_id = ANY($1::uuid[])",
    [intentIds],
  );
  await owner.query(
    "DELETE FROM approval_requests WHERE object_type = 'payment_refund' AND object_id = ANY($1::text[])",
    [refunds.map((r) => r.id)],
  );
  await asOwner(
    async (client) => {
      await client.query(
        "DELETE FROM payment_admin_idempotency WHERE tenant_id = $1 AND key LIKE 'pos-refund-gateway:%' AND split_part(key, ':', 3) = ANY($2::text[])",
        [seededTenantId, intentIds],
      );
      await client.query(
        "DELETE FROM payment_refunds WHERE payment_intent_id = ANY($1::uuid[])",
        [intentIds],
      );
      await client.query(
        "DELETE FROM payment_evidence WHERE payment_intent_id = ANY($1::uuid[])",
        [intentIds],
      );
      for (const table of [
        "pos_order_refunds",
        "pos_deposit_refunds",
        "pos_order_tenders",
        "pos_order_approval_uses",
        "order_events",
        "pos_orders",
      ])
        await client.query(
          `DELETE FROM ${table} WHERE tenant_id = $1 AND order_id = ANY($2::uuid[])`,
          [seededTenantId, orderUuids],
        );
      await client.query(
        "DELETE FROM pos_overrides WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
        [seededTenantId, overrideUuids],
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
    "DELETE FROM approval_policies WHERE tenant_id = $1 AND action_type = 'refund'",
    [seededTenantId],
  );
  for (const row of savedPolicies)
    await owner.query(
      `INSERT INTO approval_policies (id, tenant_id, action_type, threshold_idr, approver_role_id, levels, requires_distinct_actor)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        row.id,
        row.tenant_id,
        row.action_type,
        row.threshold_idr,
        row.approver_role_id,
        row.levels,
        row.requires_distinct_actor,
      ],
    );
  await owner.query(
    "DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = ANY($2::text[])",
    [seededTenantId, approverUserIds],
  );
  await owner.query(
    `DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2
       AND ((scope_type = 'tenant' AND role_id = $3) OR (scope_type = 'outlet' AND scope_id = $4))
       AND assigned_by = $2`,
    [seededTenantId, staff.userId, staffFinanceRoleId, seededOutletA],
  );
  await dropIsolatedTenant(otherTenant);
  await owner.end();
});

// ------------------------------------------------------------------ helpers

type Owed = {
  posRefundId: string;
  orderId: string;
  paymentIntentId: string | null;
  refundId: string | null;
  reason: "cap_shortfall" | "no_intent" | "request_failed";
  wantedIdr: number;
  filedIdr: number;
  owedIdr: number;
};

/** The owed items of one POS refund, read through the WS-05 route. */
async function owedOf(
  posRefundId: string,
  as: ReturnType<typeof agent> = staff.client,
  host?: string,
): Promise<Owed[]> {
  const request = as.get(`${LIST}?limit=100`);
  const response = await (host ? request.set("Host", host) : request);
  expect(response.status).toBe(200);
  return (response.body.data as Owed[]).filter(
    (row) => row.posRefundId === posRefundId,
  );
}

/**
 * A POS refund row written raw (the filer only needs its id), so a cap
 * shortfall or a line without intent can be staged without a real refund.
 */
async function rawPosRefund(
  sale: Sale,
  lines: Record<string, unknown>[],
  /** The refund amount of a DP-only refund (no payment lines). */
  amountIdr?: number,
): Promise<string> {
  const id = randomUUID();
  const total =
    amountIdr ??
    lines.reduce((sum, line) => sum + Number(line.amountIdr), 0);
  await asOwner(
    (client) =>
      client.query(
        `INSERT INTO pos_order_refunds
           (id, tenant_id, outlet_id, order_id, amount_idr, reason, reason_note, lines,
            requested_by, approved_by, override_id, refunded_at)
         VALUES ($1, $2, $3, $4, $5, 'quality_complaint', 'Uji bagian gateway', $6::jsonb,
                 $7, $8, $9, now())`,
        [
          id,
          seededTenantId,
          seededOutletA,
          ulidToUuid(sale.orderId),
          total,
          JSON.stringify(lines),
          staff.userId,
          approverUserIds[0],
          ulidToUuid(createUlid()),
        ],
      ),
    { replica: true },
  );
  return id;
}

type FilerInput = Parameters<typeof requestPosRefundGatewayPart>[2];
type FilerTx = Parameters<typeof requestPosRefundGatewayPart>[0];

/** Runs the real filer for a raw POS refund (what `refundPosOrder` calls). */
const fileGatewayPart = (
  sale: Sale,
  posRefundId: string,
  lines: FilerInput["lines"],
) =>
  withTenant(db, scope(), (tx) =>
    requestPosRefundGatewayPart(tx as FilerTx, scope(), {
      order: {
        id: sale.orderId,
        outletId: outletIdSchema.parse(seededOutletA),
      } as FilerInput["order"],
      caller: { userId: userIdSchema.parse(staff.userId), deviceId: null },
      posRefundId,
      lines,
      now: new Date(),
    }),
  );

const gatewayLine = (sale: Sale, amountIdr: number) => ({
  method: "qris",
  amountIdr,
  reference: null,
  tenderId: randomUUID(),
  paymentIntentId: sale.intentId,
});

async function setRefundStatus(refundId: string, status: string) {
  await owner.query(
    `UPDATE payment_refunds
        SET status = $2::varchar,
            failure_reason = CASE WHEN $2::text = 'failed' THEN 'rejected' ELSE failure_reason END,
            decided_at = now()
      WHERE tenant_id = $1 AND id = $3`,
    [seededTenantId, status, refundId],
  );
}

/** A refund filed by a person for the intent, after the POS refund. */
async function handRefund(
  intentId: string,
  amountIdr: number,
  status: string,
  requestedBy: string = staff.userId,
) {
  await owner.query(
    `INSERT INTO payment_refunds (tenant_id, outlet_id, payment_intent_id, amount_idr, reason, status, requested_by)
     VALUES ($1, $2, $3, $4, 'Refund manual uji', $5, $6)`,
    [seededTenantId, seededOutletA, intentId, amountIdr, status, requestedBy],
  );
}

// -------------------------------------------------------------------- tests

describe("legend-4itg8 the list of POS gateway refund parts nobody paid", () => {
  it("a cap shortfall is listed with the amount the cap left unfiled, never more than the gateway part", async () => {
    const sale = await qrisSale(100_000);
    const posRefundId = await rawPosRefund(sale, [gatewayLine(sale, 30_000)]);
    // The sale still holds its money: the cap leaves no room, nothing is filed.
    await fileGatewayPart(sale, posRefundId, [gatewayLine(sale, 30_000)]);
    expect(await refundRows(sale.intentId)).toHaveLength(0);

    const items = await owedOf(posRefundId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      reason: "cap_shortfall",
      paymentIntentId: sale.intentId,
      refundId: null,
      wantedIdr: 30_000,
      filedIdr: 0,
      owedIdr: 30_000,
    });
    expect(items[0]!.owedIdr).toBeLessThanOrEqual(items[0]!.wantedIdr);
  });

  it("a shortfall leaves the list once a person's refund of the intent covers it; a part covers only that part", async () => {
    const sale = await qrisSale(100_000);
    const posRefundId = await rawPosRefund(sale, [gatewayLine(sale, 30_000)]);
    await fileGatewayPart(sale, posRefundId, [gatewayLine(sale, 30_000)]);

    await handRefund(sale.intentId, 10_000, "pending");
    expect((await owedOf(posRefundId))[0]).toMatchObject({ owedIdr: 20_000 });

    await handRefund(sale.intentId, 20_000, "completed");
    expect(await owedOf(posRefundId)).toEqual([]);
  });

  it("a refund the admin rejected is listed in full, and leaves the list when it is filed again or paid", async () => {
    const sale = await qrisSale(100_000);
    const refund = await posRefund(sale, await refundInput(sale, 40_000));
    // Filed and pending: nothing owed.
    expect(await owedOf(refund.id)).toEqual([]);

    const [filed] = await refundRows(sale.intentId);
    await setRefundStatus(filed!.id, "failed");
    const items = await owedOf(refund.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      reason: "request_failed",
      refundId: filed!.id,
      wantedIdr: 40_000,
      filedIdr: 0,
      owedIdr: 40_000,
    });

    // The admin files it again by hand: it is covered.
    await handRefund(sale.intentId, 40_000, "pending");
    expect(await owedOf(refund.id)).toEqual([]);
  });

  it("a request that completes is not owed", async () => {
    const sale = await qrisSale(100_000);
    const refund = await posRefund(sale, await refundInput(sale, 40_000));
    const [filed] = await refundRows(sale.intentId);
    await setRefundStatus(filed!.id, "completed");
    expect(await owedOf(refund.id)).toEqual([]);
  });

  it("a gateway line with no payment intent is listed without an intent", async () => {
    const sale = await qrisSale(100_000);
    const posRefundId = await rawPosRefund(sale, [
      {
        method: "qris",
        amountIdr: 25_000,
        reference: null,
        tenderId: randomUUID(),
        paymentIntentId: null,
      },
    ]);
    const items = await owedOf(posRefundId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      reason: "no_intent",
      paymentIntentId: null,
      refundId: null,
      wantedIdr: 25_000,
      owedIdr: 25_000,
    });
  });

  it("a terminal (EDC) intent, a cash line and a refund from before the filer are not listed", async () => {
    const edc = await qrisSale(100_000, { edc: true });
    const edcRefund = await posRefund(edc, await refundInput(edc, 40_000));
    expect(await owedOf(edcRefund.id)).toEqual([]);

    const cash = await qrisSale(100_000);
    const cashRefund = await rawPosRefund(cash, [
      { method: "cash", amountIdr: 10_000, reference: null },
    ]);
    expect(await owedOf(cashRefund)).toEqual([]);

    // Legacy: a gateway line of an intent the filer never saw (no key row).
    const legacy = await rawPosRefund(cash, [gatewayLine(cash, 10_000)]);
    expect(await owedOf(legacy)).toEqual([]);
  });

  it("another tenant never sees the rows, and another outlet filter hides them", async () => {
    const sale = await qrisSale(100_000);
    const posRefundId = await rawPosRefund(sale, [gatewayLine(sale, 30_000)]);
    await fileGatewayPart(sale, posRefundId, [gatewayLine(sale, 30_000)]);
    expect(await owedOf(posRefundId)).toHaveLength(1);

    expect(
      await owedOf(posRefundId, otherFinance, otherTenant.hostname),
    ).toEqual([]);
    const elsewhere = await staff.client.get(
      `${LIST}?limit=100&outletId=${seededOutletB}`,
    );
    expect(elsewhere.status).toBe(200);
    expect(
      (elsewhere.body.data as Owed[]).filter(
        (row) => row.posRefundId === posRefundId,
      ),
    ).toEqual([]);
  });

  it("pages with a cursor", async () => {
    const sale = await qrisSale(100_000);
    const first = await rawPosRefund(sale, [gatewayLine(sale, 10_000)]);
    await fileGatewayPart(sale, first, [gatewayLine(sale, 10_000)]);
    const second = await rawPosRefund(sale, [gatewayLine(sale, 20_000)]);
    await fileGatewayPart(sale, second, [gatewayLine(sale, 20_000)]);

    const page = await staff.client.get(`${LIST}?limit=1`);
    expect(page.status).toBe(200);
    expect(page.body.data).toHaveLength(1);
    expect(page.body.meta.nextCursor).toEqual(expect.any(String));
    const next = await staff.client.get(
      `${LIST}?limit=1&cursor=${encodeURIComponent(page.body.meta.nextCursor)}`,
    );
    expect(next.status).toBe(200);
    expect(next.body.data[0].posRefundId).not.toBe(
      page.body.data[0].posRefundId,
    );
  });
});

describe("legend-4itg8 the POS refund response carries its gateway refunds", () => {
  it("lists the filed request: refundId, amount and status", async () => {
    const sale = await qrisSale(100_000);
    const refund = await posRefund(sale, await refundInput(sale, 40_000));
    const [filed] = await refundRows(sale.intentId);
    expect(refund.gatewayRefunds).toEqual([
      { refundId: filed!.id, amountIdr: 40_000, status: "pending" },
    ]);
  });

  it("is empty when nothing went to the gateway", async () => {
    const sale = await qrisSale(100_000, { edc: true });
    const refund = await posRefund(sale, await refundInput(sale, 40_000));
    expect(refund.gatewayRefunds).toEqual([]);
  });
});

describe("legend-4itg8 review: what may cover an owed part", () => {
  /** A POS refund whose gateway request the admin then rejected. */
  async function rejectedPosRefund(sale: Sale, amountIdr: number) {
    const refund = await posRefund(sale, await refundInput(sale, amountIdr));
    const filed = (await refundRows(sale.intentId)).find(
      (row) => row.amount === String(amountIdr) && row.status === "pending",
    );
    await setRefundStatus(filed!.id, "failed");
    return refund;
  }

  it("one refund of a person covers one POS refund once: the oldest first, the rest stays owed", async () => {
    const sale = await qrisSale(100_000);
    const first = await rejectedPosRefund(sale, 30_000);
    const second = await rejectedPosRefund(sale, 20_000);
    await handRefund(sale.intentId, 30_000, "pending");

    expect(await owedOf(first.id)).toEqual([]);
    expect(await owedOf(second.id)).toEqual([
      expect.objectContaining({
        reason: "request_failed",
        wantedIdr: 20_000,
        owedIdr: 20_000,
      }),
    ]);
  });

  it("a refund of a person made before the POS refund covers nothing of it", async () => {
    const sale = await qrisSale(100_000);
    await handRefund(sale.intentId, 40_000, "pending");
    const refund = await rejectedPosRefund(sale, 40_000);
    expect(await owedOf(refund.id)).toEqual([
      expect.objectContaining({ owedIdr: 40_000 }),
    ]);
  });

  it("a system refund (recovery, POS, QR) never covers it", async () => {
    const sale = await qrisSale(100_000);
    const refund = await rejectedPosRefund(sale, 40_000);
    await handRefund(sale.intentId, 40_000, "pending", "system:recovery");
    await handRefund(sale.intentId, 40_000, "completed", "system:qr");
    expect(await owedOf(refund.id)).toEqual([
      expect.objectContaining({ owedIdr: 40_000 }),
    ]);
  });
});

describe("legend-4itg8 review: a deposit (DP) part is listed too", () => {
  /** A DP-only POS refund whose request the filer wrote and then failed. */
  async function failedDepositPart(sale: Sale, amountIdr: number) {
    const posRefundId = await rawPosRefund(sale, [], amountIdr);
    const refundId = (
      await owner.query<{ id: string }>(
        `INSERT INTO payment_refunds (tenant_id, outlet_id, payment_intent_id, amount_idr, reason, status, requested_by, failure_reason)
         VALUES ($1, $2, $3, $4, 'Refund POS bagian pembayaran online', 'failed', 'system:pos', 'rejected')
         RETURNING id`,
        [seededTenantId, seededOutletA, sale.intentId, amountIdr],
      )
    ).rows[0]!.id;
    await owner.query(
      `INSERT INTO payment_admin_idempotency (tenant_id, key, fingerprint, response)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        seededTenantId,
        `pos-refund-gateway:${posRefundId}:${sale.intentId}`,
        randomUUID().replaceAll("-", ""),
        JSON.stringify({ refundId }),
      ],
    );
    await asOwner(
      (client) =>
        client.query(
          `INSERT INTO pos_deposit_refunds
             (tenant_id, outlet_id, order_id, pos_refund_id, payment_intent_id, amount_idr, released_at)
           VALUES ($1, $2, $3, $4, $5, $6, now())`,
          [
            seededTenantId,
            seededOutletA,
            ulidToUuid(sale.orderId),
            posRefundId,
            sale.intentId,
            amountIdr,
          ],
        ),
      { replica: true },
    );
    return { posRefundId, refundId };
  }

  it("a rejected DP request is listed with the DP amount, and a person's refund covers it", async () => {
    const sale = await qrisSale(100_000);
    const { posRefundId, refundId } = await failedDepositPart(sale, 20_000);
    expect(await owedOf(posRefundId)).toEqual([
      expect.objectContaining({
        reason: "request_failed",
        paymentIntentId: sale.intentId,
        refundId,
        wantedIdr: 20_000,
        owedIdr: 20_000,
      }),
    ]);

    await handRefund(sale.intentId, 20_000, "pending");
    expect(await owedOf(posRefundId)).toEqual([]);
  });
});

describe("legend-4itg8 review: who may read the list", () => {
  it("a signed-in user without the refund read permission is refused", async () => {
    const stranger = agent(app);
    const email = await signUp(stranger, "Gateway Owed Stranger");
    await verifySessionMfa(email);
    const response = await stranger.get(LIST);
    expect(response.status).toBe(403);
  });
});
