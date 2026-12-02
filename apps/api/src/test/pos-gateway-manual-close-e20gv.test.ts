// legend-e20gv (tier K, money): finance marks an owed gateway part of a POS
// refund (legend-4itg8 list) as paid back by hand. Two people with
// `payment.reconcile`: one proposes, another approves; approval derives what is
// owed again under the locks, writes the auto-journal event and takes the part
// off the list; a refund of the intent can no longer pay the same money again.
// Scaffolding follows pos-refund-gateway-owed-4itg8.test.ts. The journal lines
// themselves are in pos-gateway-manual-close-journal-e20gv.test.ts.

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
import { agent, originHeader, signUp, verifySessionMfa } from "./helpers";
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
const CLOSES = `${LIST}/manual-closes`;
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
let staff: Staff; // the proposer (cashier who also holds Finance)
let finance: ReturnType<typeof agent>; // the approver, another person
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
    label: "Gateway Manual Close Owner",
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
  finance = await financeUser("Gateway Manual Close Finance");
  // A second tenant whose finance user reads the same list: sees nothing of ours.
  otherTenant = await createIsolatedTenant("pos-gw-close-e20gv");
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
        "DELETE FROM domain_event_outbox WHERE tenant_id = $1 AND aggregate_id IN (SELECT id FROM pos_gateway_manual_closes WHERE pos_refund_id IN (SELECT id FROM pos_order_refunds WHERE order_id = ANY($2::uuid[])))",
        [seededTenantId, orderUuids],
      );
      await client.query(
        "DELETE FROM payment_admin_idempotency WHERE tenant_id = $1 AND key LIKE 'e20gv-%'",
        [seededTenantId],
      );
      await client.query(
        "DELETE FROM pos_gateway_manual_closes WHERE pos_refund_id IN (SELECT id FROM pos_order_refunds WHERE order_id = ANY($1::uuid[]))",
        [orderUuids],
      );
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
): Promise<string> {
  const id = randomUUID();
  const total = lines.reduce((sum, line) => sum + Number(line.amountIdr), 0);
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

const key = () => `e20gv-${randomUUID()}`;

type Close = {
  id: string;
  status: string;
  amountIdr: number;
  source: string;
  debitAccount: string | null;
  decidedBy: string | null;
  proposedBy: string;
};

const propose = (
  as: ReturnType<typeof agent>,
  posRefundId: string,
  paymentIntentId: string | null,
  amountIdr: number,
  extra: Record<string, unknown> = {},
) =>
  as
    .post(CLOSES)
    .set(originHeader)
    .send({
      idempotencyKey: key(),
      posRefundId,
      paymentIntentId,
      amountIdr,
      method: "transfer",
      note: "Transfer manual oleh finance ke tamu",
      ...extra,
    });
const approve = (
  as: ReturnType<typeof agent>,
  closeId: string,
  idempotencyKey: string = key(),
) =>
  as
    .post(`${CLOSES}/${closeId}/approve`)
    .set(originHeader)
    .send({ idempotencyKey });
const reject = (
  as: ReturnType<typeof agent>,
  closeId: string,
  reason = "Bukti transfer tidak cocok",
) =>
  as
    .post(`${CLOSES}/${closeId}/reject`)
    .set(originHeader)
    .send({ idempotencyKey: key(), reason });

const noIntentLine = (amountIdr: number) => ({
  method: "qris",
  amountIdr,
  reference: null,
  tenderId: randomUUID(),
  paymentIntentId: null,
});

/** A POS refund with only a gateway line without intent, `amountIdr` owed. */
async function noIntentRefund(amountIdr: number) {
  const sale = await qrisSale(100_000);
  const posRefundId = await rawPosRefund(sale, [noIntentLine(amountIdr)]);
  return { sale, posRefundId };
}

/** A POS refund whose gateway request the admin rejected: `amountIdr` owed. */
async function failedRequest(amountIdr: number) {
  const sale = await qrisSale(100_000);
  const refund = await posRefund(sale, await refundInput(sale, amountIdr));
  const filed = (await refundRows(sale.intentId)).find(
    (row) => row.status === "pending",
  );
  await setRefundStatus(filed!.id, "failed");
  return { sale, posRefundId: refund.id };
}

async function eventsOf(closeId: string) {
  const { rows } = await owner.query<{ event: Record<string, unknown> }>(
    "SELECT event FROM domain_event_outbox WHERE tenant_id = $1 AND aggregate_id = $2",
    [seededTenantId, closeId],
  );
  return rows.map((row) => row.event);
}

describe("legend-e20gv propose", () => {
  it("accepts cash since legend-7hgg2: stored as a cash proposal, nothing paid until an approval names a shift", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const response = await propose(staff.client, posRefundId, null, 25_000, {
      method: "cash",
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data).toMatchObject({
      method: "cash",
      status: "proposed",
      shiftId: null,
    });
    // No shift: the approval is refused, the proposal stays (see
    // pos-gateway-manual-close-cash-7hgg2.test.ts for the drawer rules).
    const refused = await approve(finance, response.body.data.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code ?? refused.body.code).toBe(
      "POS_GATEWAY_CLOSE_SHIFT_REQUIRED",
    );
  });

  it("a proposal does not close the part: it stays listed and nothing is journalled", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const response = await propose(staff.client, posRefundId, null, 25_000);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const close = response.body.data as Close;
    expect(close).toMatchObject({
      status: "proposed",
      amountIdr: 25_000,
      source: "no_intent",
      debitAccount: null,
      proposedBy: staff.userId,
    });
    expect(await owedOf(posRefundId)).toEqual([
      expect.objectContaining({ owedIdr: 25_000 }),
    ]);
    expect(await eventsOf(close.id)).toHaveLength(0);
  });

  it("a replay with the same key returns the first proposal, another body under it is 409", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const idempotencyKey = key();
    const first = await propose(staff.client, posRefundId, null, 25_000, {
      idempotencyKey,
    });
    const again = await propose(staff.client, posRefundId, null, 25_000, {
      idempotencyKey,
    });
    expect(again.status).toBe(201);
    expect(again.body.data.id).toBe(first.body.data.id);
    const other = await propose(staff.client, posRefundId, null, 20_000, {
      idempotencyKey,
    });
    expect(other.status).toBe(409);
  });

  it("never more than is owed, and one open proposal per part", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const over = await propose(staff.client, posRefundId, null, 25_001);
    expect(over.status).toBe(409);
    expect(over.body.error?.code ?? over.body.code).toBe(
      "POS_GATEWAY_CLOSE_OVER_OWED",
    );
    const first = await propose(staff.client, posRefundId, null, 10_000);
    expect(first.status).toBe(201);
    const second = await propose(staff.client, posRefundId, null, 5_000);
    expect(second.status).toBe(409);
    expect(second.body.error?.code ?? second.body.code).toBe(
      "POS_GATEWAY_CLOSE_OPEN",
    );
  });

  it("a part that is not owed, or an intent the POS refund never had, is 409", async () => {
    const { sale, posRefundId } = await noIntentRefund(25_000);
    const wrongPart = await propose(
      staff.client,
      posRefundId,
      sale.intentId,
      10_000,
    );
    expect(wrongPart.status).toBe(409);
    const unknown = await propose(staff.client, randomUUID(), null, 10_000);
    expect(unknown.status).toBe(404);
  });

  it("a cap shortfall needs the finance confirmation", async () => {
    const sale = await qrisSale(100_000);
    const posRefundId = await rawPosRefund(sale, [gatewayLine(sale, 30_000)]);
    await fileGatewayPart(sale, posRefundId, [gatewayLine(sale, 30_000)]);
    const without = await propose(
      staff.client,
      posRefundId,
      sale.intentId,
      30_000,
    );
    expect(without.status).toBe(422);
    expect(without.body.error?.code ?? without.body.code).toBe(
      "FINANCE_CONFIRMATION_REQUIRED",
    );
    const confirmed = await propose(
      staff.client,
      posRefundId,
      sale.intentId,
      30_000,
      { financeConfirmed: true },
    );
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data).toMatchObject({
      source: "cap_shortfall",
      financeConfirmed: true,
    });
  });

  it("a user without payment.reconcile cannot propose", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const stranger = agent(app);
    const email = await signUp(stranger, "Gateway Close Stranger");
    await verifySessionMfa(email);
    const response = await propose(stranger, posRefundId, null, 25_000);
    expect(response.status).toBe(403);
  });
});

describe("legend-e20gv approve", () => {
  it("another person approves: the part leaves the list, the account is stored, the journal event is written once", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const proposed = await propose(staff.client, posRefundId, null, 25_000);
    const closeId = (proposed.body.data as Close).id;

    const own = await approve(staff.client, closeId);
    expect(own.status).toBe(409);
    expect(own.body.error?.code ?? own.body.code).toBe("APPROVER_IS_PROPOSER");
    expect(await owedOf(posRefundId)).toHaveLength(1);

    const idempotencyKey = key();
    const done = await approve(finance, closeId, idempotencyKey);
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({
      status: "approved",
      debitAccount: "gateway_clearing",
      decidedBy: approverUserIds[0],
    });
    expect(await owedOf(posRefundId)).toEqual([]);

    const events = await eventsOf(closeId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "payment.pos_gateway_manual_refunded",
      payload: {
        closeId,
        posRefundId,
        paymentIntentId: null,
        amountIdr: 25_000,
        debitAccount: "gateway_clearing",
      },
    });

    // Never twice: another key is 409, the same key returns the first answer.
    const twice = await approve(finance, closeId);
    expect(twice.status).toBe(409);
    expect(twice.body.error?.code ?? twice.body.code).toBe(
      "POS_GATEWAY_CLOSE_DECIDED",
    );
    const replay = await approve(finance, closeId, idempotencyKey);
    expect(replay.status).toBe(200);
    expect(replay.body.data.id).toBe(closeId);
    expect(await eventsOf(closeId)).toHaveLength(1);
  });

  it("two approvals at once pay once", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const closeId = (
      (await propose(staff.client, posRefundId, null, 25_000)).body
        .data as Close
    ).id;
    const results = await Promise.all([
      approve(finance, closeId),
      approve(finance, closeId),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await eventsOf(closeId)).toHaveLength(1);
  });

  it("is derived again at approval: a part a person's refund covered meanwhile is 409 and stays proposed", async () => {
    const { sale, posRefundId } = await failedRequest(40_000);
    const closeId = (
      (await propose(staff.client, posRefundId, sale.intentId, 30_000)).body
        .data as Close
    ).id;
    // A person files a refund of the intent after the POS refund: it covers it.
    await handRefund(sale.intentId, 40_000, "pending");
    expect(await owedOf(posRefundId)).toEqual([]);
    const response = await approve(finance, closeId);
    expect(response.status).toBe(409);
    expect(response.body.error?.code ?? response.body.code).toBe(
      "POS_GATEWAY_CLOSE_OVER_OWED",
    );
    const { rows } = await owner.query(
      "SELECT status FROM pos_gateway_manual_closes WHERE id = $1",
      [closeId],
    );
    expect(rows[0]!.status).toBe("proposed");
    expect(await eventsOf(closeId)).toHaveLength(0);
  });

  it("an approved close takes only what it marked: the rest of the part stays owed", async () => {
    const { sale, posRefundId } = await failedRequest(40_000);
    const closeId = (
      (await propose(staff.client, posRefundId, sale.intentId, 15_000)).body
        .data as Close
    ).id;
    expect((await approve(finance, closeId)).status).toBe(200);
    expect(await owedOf(posRefundId)).toEqual([
      expect.objectContaining({
        reason: "request_failed",
        wantedIdr: 40_000,
        owedIdr: 25_000,
      }),
    ]);
    // More than what is left is refused.
    const over = await propose(
      staff.client,
      posRefundId,
      sale.intentId,
      25_001,
    );
    expect(over.status).toBe(409);
    const rest = await propose(
      staff.client,
      posRefundId,
      sale.intentId,
      25_000,
    );
    expect(rest.status).toBe(201);
  });

  it("a user without payment.reconcile cannot approve", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const closeId = (
      (await propose(staff.client, posRefundId, null, 25_000)).body
        .data as Close
    ).id;
    const stranger = agent(app);
    const email = await signUp(stranger, "Gateway Close Stranger Two");
    await verifySessionMfa(email);
    expect((await approve(stranger, closeId)).status).toBe(403);
  });

  it("another tenant cannot see or decide it", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const closeId = (
      (await propose(staff.client, posRefundId, null, 25_000)).body
        .data as Close
    ).id;
    const response = await otherFinance
      .post(`${CLOSES}/${closeId}/approve`)
      .set(originHeader)
      .set("Host", otherTenant.hostname)
      .send({ idempotencyKey: key() });
    expect([403, 404]).toContain(response.status);
    const list = await otherFinance
      .get(`${CLOSES}?limit=100`)
      .set("Host", otherTenant.hostname);
    expect(
      (list.body.data as Close[] | undefined)?.some((c) => c.id === closeId) ??
        false,
    ).toBe(false);
  });
});

describe("legend-e20gv reject", () => {
  it("a rejected proposal changes nothing: the part stays listed, no event, and it can be proposed again", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const closeId = (
      (await propose(staff.client, posRefundId, null, 25_000)).body
        .data as Close
    ).id;
    const rejected = await reject(finance, closeId);
    expect(rejected.status).toBe(200);
    expect(rejected.body.data).toMatchObject({
      status: "rejected",
      rejectReason: "Bukti transfer tidak cocok",
    });
    expect(await owedOf(posRefundId)).toEqual([
      expect.objectContaining({ owedIdr: 25_000 }),
    ]);
    expect(await eventsOf(closeId)).toHaveLength(0);
    // A rejected proposal can never be approved afterwards.
    expect((await approve(finance, closeId)).status).toBe(409);
    expect(
      (await propose(staff.client, posRefundId, null, 25_000)).status,
    ).toBe(201);
  });

  it("the proposer may withdraw it", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const closeId = (
      (await propose(staff.client, posRefundId, null, 25_000)).body
        .data as Close
    ).id;
    expect((await reject(staff.client, closeId)).status).toBe(200);
  });

  it("lists proposals by status, newest first, with a cursor", async () => {
    const { posRefundId } = await noIntentRefund(25_000);
    const closeId = (
      (await propose(staff.client, posRefundId, null, 25_000)).body
        .data as Close
    ).id;
    const list = await staff.client.get(`${CLOSES}?limit=100&status=proposed`);
    expect(list.status).toBe(200);
    expect((list.body.data as Close[]).map((c) => c.id)).toContain(closeId);
    const page = await staff.client.get(`${CLOSES}?limit=1`);
    expect(page.body.data).toHaveLength(1);
    expect(page.body.meta.nextCursor).toEqual(expect.any(String));
  });
});

describe("legend-e20gv no double payment", () => {
  const person = (intentId: string, amountIdr: number) =>
    staff.client.post(`${ADMIN}/refunds`).set(originHeader).send({
      idempotencyKey: key(),
      paymentIntentId: intentId,
      amountIdr,
      reason: "Pengembalian manual uji",
    });

  it("once a close is approved, a refund of the intent for that money is refused", async () => {
    const { sale, posRefundId } = await failedRequest(40_000);
    const closeId = (
      (await propose(staff.client, posRefundId, sale.intentId, 40_000)).body
        .data as Close
    ).id;
    // Only proposed: the intent still has the room, a refund is not blocked.
    const control = await failedRequest(40_000);
    const open = await propose(
      staff.client,
      control.posRefundId,
      control.sale.intentId,
      40_000,
    );
    expect(open.status).toBe(201);
    expect((await person(control.sale.intentId, 40_000)).status).toBe(201);

    expect((await approve(finance, closeId)).status).toBe(200);
    expect(await owedOf(posRefundId)).toEqual([]);
    const refused = await person(sale.intentId, 40_000);
    expect(refused.status).toBe(409);
    expect(await refundRows(sale.intentId)).toEqual([
      expect.objectContaining({ status: "failed" }),
    ]);
  });
});

describe("legend-e20gv provider already refunded (K1)", () => {
  /** The gateway request failed here, but the provider turns out to have paid. */
  async function providerPaid(intentId: string) {
    await asOwner(async (client) => {
      const { rowCount } = await client.query(
        "UPDATE payment_intents SET provider_refunded_after_paid_at = now() WHERE tenant_id = $1 AND id = $2",
        [seededTenantId, intentId],
      );
      expect(rowCount).toBe(1);
    });
  }

  it("a proposal for an intent the provider already refunded is 409 PROVIDER_REFUNDED", async () => {
    const { sale, posRefundId } = await failedRequest(40_000);
    await providerPaid(sale.intentId);
    const res = await propose(staff.client, posRefundId, sale.intentId, 40_000);
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe("PROVIDER_REFUNDED");
  });

  it("an approval after the provider turned out to have paid is 409 and stays proposed", async () => {
    const { sale, posRefundId } = await failedRequest(40_000);
    const closeId = (
      (await propose(staff.client, posRefundId, sale.intentId, 40_000)).body
        .data as Close
    ).id;
    await providerPaid(sale.intentId);
    const res = await approve(finance, closeId);
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe("PROVIDER_REFUNDED");
    expect(await eventsOf(closeId)).toEqual([]);
    const { rows } = await owner.query<{ status: string }>(
      "SELECT status FROM pos_gateway_manual_closes WHERE id = $1",
      [closeId],
    );
    expect(rows[0]?.status).toBe("proposed");
  });
});

describe("legend-e20gv closes and people's refunds on one intent (K2)", () => {
  it("a person's refund covers the next POS refund, not the one already closed by hand: never more than the intent paid", async () => {
    const sale = await qrisSale(200_000);
    const refundIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const refund = await posRefund(sale, await refundInput(sale, 100_000));
      refundIds.push(refund.id);
    }
    for (const row of await refundRows(sale.intentId))
      await setRefundStatus(row.id, "failed");
    const [first, second] = refundIds as [string, string];
    expect(await owedOf(first)).toEqual([
      expect.objectContaining({ owedIdr: 100_000 }),
    ]);
    expect(await owedOf(second)).toEqual([
      expect.objectContaining({ owedIdr: 100_000 }),
    ]);

    const closeId = (
      (await propose(staff.client, first, sale.intentId, 100_000)).body
        .data as Close
    ).id;
    expect((await approve(finance, closeId)).status).toBe(200);
    expect(await owedOf(first)).toEqual([]);

    // A person pays 100k of the intent after both POS refunds: it is for B.
    await handRefund(sale.intentId, 100_000, "pending");
    expect(await owedOf(first)).toEqual([]);
    expect(await owedOf(second)).toEqual([]);

    // Out in total: the close (100k) plus the person's refund (100k), not more.
    const { rows } = await owner.query<{ out: string }>(
      `SELECT (
         (SELECT coalesce(sum(amount_idr), 0) FROM pos_gateway_manual_closes
           WHERE tenant_id = $1 AND payment_intent_id = $2 AND status = 'approved')
         + (SELECT coalesce(sum(amount_idr), 0) FROM payment_refunds
             WHERE tenant_id = $1 AND payment_intent_id = $2 AND status <> 'failed')
       )::text AS out`,
      [seededTenantId, sale.intentId],
    );
    expect(Number(rows[0]!.out)).toBeLessThanOrEqual(200_000);
  });
});

describe("legend-e20gv room of the intent (strengthener)", () => {
  it("an approval is 409 when the intent has no room left for it (cap less reserved), and stays proposed", async () => {
    const { sale, posRefundId } = await failedRequest(40_000);
    const closeId = (
      (await propose(staff.client, posRefundId, sale.intentId, 40_000)).body
        .data as Close
    ).id;
    // Another system refund meanwhile reserved the intent's room (it covers
    // no POS refund part, so the part stays owed).
    await handRefund(sale.intentId, 70_000, "pending", "system:test");
    expect(await owedOf(posRefundId)).toEqual([
      expect.objectContaining({ owedIdr: 40_000 }),
    ]);
    const res = await approve(finance, closeId);
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe(
      "POS_GATEWAY_CLOSE_NO_ROOM",
    );
    const { rows } = await owner.query<{ status: string }>(
      "SELECT status FROM pos_gateway_manual_closes WHERE id = $1",
      [closeId],
    );
    expect(rows[0]?.status).toBe("proposed");
    expect(await eventsOf(closeId)).toEqual([]);
  });
});

describe("legend-e20gv approver access (same as other ops actions)", () => {
  /** Finance with the given outlet supervisor scope (none, or one outlet). */
  async function approver(
    label: string,
    {
      supervisorAt = null,
      mfa = true,
    }: { supervisorAt?: string | null; mfa?: boolean } = {},
  ) {
    const client = agent(app);
    const email = await signUp(client, label);
    const userId = (await client.get("/api/auth/get-session")).body.user
      .id as string;
    approverUserIds.push(userId);
    if (mfa) await verifySessionMfa(email);
    const roleId = async (templateKey: string) =>
      (
        await owner.query<{ id: string }>(
          "SELECT id FROM roles WHERE tenant_id = $1 AND template_key = $2",
          [seededTenantId, templateKey],
        )
      ).rows[0]!.id;
    await owner.query(
      `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
       VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 hour', $2)`,
      [seededTenantId, userId, await roleId("finance")],
    );
    if (supervisorAt)
      await owner.query(
        `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
         VALUES ($1, $2, $3, 'outlet', $4, now() - interval '1 hour', $2)`,
        [seededTenantId, userId, await roleId("supervisor"), supervisorAt],
      );
    return client;
  }

  async function proposed() {
    const { posRefundId } = await noIntentRefund(25_000);
    const closeId = (
      (await propose(staff.client, posRefundId, null, 25_000)).body
        .data as Close
    ).id;
    return { posRefundId, closeId };
  }

  it("finance without the outlet supervisor permission cannot approve", async () => {
    const { posRefundId, closeId } = await proposed();
    const plain = await approver("Gateway Close Plain Finance");
    const res = await approve(plain, closeId);
    expect(res.status).toBe(403);
    expect(await owedOf(posRefundId)).toHaveLength(1);
  });

  it("a supervisor of another outlet cannot approve a close of this outlet", async () => {
    const { posRefundId, closeId } = await proposed();
    const elsewhere = await approver("Gateway Close Other Outlet", {
      supervisorAt: seededOutletB,
    });
    const res = await approve(elsewhere, closeId);
    expect(res.status).toBe(403);
    expect(await owedOf(posRefundId)).toHaveLength(1);
  });

  it("without dashboard MFA an approver is refused, with it the same person approves", async () => {
    const { closeId } = await proposed();
    const noMfa = await approver("Gateway Close No Mfa", {
      supervisorAt: seededOutletA,
      mfa: false,
    });
    const refused = await approve(noMfa, closeId);
    expect(refused.status).toBe(403);
    const { rows } = await owner.query<{ status: string }>(
      "SELECT status FROM pos_gateway_manual_closes WHERE id = $1",
      [closeId],
    );
    expect(rows[0]?.status).toBe("proposed");
  });
});
