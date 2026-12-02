// F6a (legend-osqou.33.6, legend-iojd1 money part): facility tickets sold at
// the cashier never pay a guest who keeps (or used) the ticket.
//
//   - a ticket whose session has started is not refunded or voided;
//   - a refund that returns a ticket line gives its full value back, no less;
//   - on a mixed bill (ticket + food) a refund that names the food never pays
//     out the money of the ticket;
//   - a line with a live ticket is not compensated as a failed item (report,
//     swap, voucher, ORD-09 refund);
//   - the door PIN is stored as an HMAC; a PIN digest of the old kind (plain
//     SHA-256) opens nothing any more, its QR still does.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantIdSchema, ulidToUuid, userIdSchema } from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { wfcSeatReservations } from "../db/schema/wfc-seat.ts";
import { setStaffPin } from "../services/device-pin.service.ts";
import {
  providerCutLeftIdr,
  ticketRefundRoomIdr,
} from "../services/facility-pos-tickets.ts";
import { depositShareOfRefundIdr } from "../services/pos-deposit-refund.ts";
import { recordProviderRefundInTx } from "../services/payment-provider-partial-refund.ts";
import { createPosOverride } from "../services/staff-override.service.ts";
import {
  grantWfcCredit,
  wfcCreditBalance,
} from "../services/wfc-credit.service.ts";
import { wfcBusinessDate } from "../services/wfc-settings.ts";
import { agent, originHeader, signUp } from "./helpers.ts";
import { seedMember } from "./member-loyalty-helpers.ts";
import { turnIntoDepositOrder as turnIntoDepositOrderOf } from "./pos-dp-order-fixture.ts";
import {
  PIN,
  TICKET_LIST_IDR,
  TICKET_TOTAL_IDR,
  asOwnerTenant,
  authed,
  buildWorld,
  doorCheck,
  errorCode,
  mintCredential,
  newUnit,
  owner,
  paidTicket,
  teardownWorld,
  ticketState,
  type Bought,
  type Staff,
  type World,
} from "./pos-1065-world.ts";

/** Kopi Rp25.000 + PBJT 10%. */
const KOPI_TOTAL_IDR = 27_500;
const MIXED_TOTAL_IDR = TICKET_TOTAL_IDR + KOPI_TOTAL_IDR;
const TWO_TICKETS_TOTAL_IDR = TICKET_TOTAL_IDR * 2;

let world: World;
let supervisor: Staff;
let ticketItem: string;

const sessionContext = () =>
  establishTenantContext({
    tenantId: tenantIdSchema.parse(world.tenant.tenantId),
    brandId: null,
    source: "session",
  });

beforeAll(async () => {
  world = await buildWorld("f6a");
  const roleId = randomUUID();
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
     VALUES ($1, $2, 'Supervisor F6a', true, 'supervisor', $3, false, '["tenant","outlet"]')`,
    [
      roleId,
      world.tenant.tenantId,
      JSON.stringify([
        "order.view",
        "order.recovery.handle",
        "kds.remake_comp.record",
        "pos.void.approve",
        "pos.refund.approve",
      ]),
    ],
  );
  const client = agent(world.app);
  await signUp(client, "Supervisor F6a");
  const session = await client.get("/api/auth/get-session");
  supervisor = { client, userId: session.body.user.id as string };
  await owner.query(
    `INSERT INTO role_assignments
       (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 minute', $2)`,
    [world.tenant.tenantId, supervisor.userId, roleId],
  );
  await setStaffPin(
    sessionContext(),
    supervisor.userId,
    { outletId: world.outletA, userId: supervisor.userId },
    { pin: PIN },
  );
  const { rows } = await asOwnerTenant(world.tenant.tenantId, (db) =>
    db.query<{ menu_item_id: string }>(
      "SELECT menu_item_id FROM facility_products WHERE tenant_id = $1 AND id = $2",
      [world.tenant.tenantId, world.productId],
    ),
  );
  ticketItem = rows[0]!.menu_item_id;
  // The swap prices its replacement from the dine-in list.
  await asOwnerTenant(world.tenant.tenantId, async (db) => {
    const priceList = randomUUID();
    await db.query(
      `INSERT INTO price_lists (id, tenant_id, outlet_id, channel, effective_from)
       VALUES ($1, $2, $3, 'dine_in', '2026-01-01')`,
      [priceList, world.tenant.tenantId, world.outletA],
    );
    await db.query(
      `INSERT INTO price_list_items (id, tenant_id, price_list_id, item_id, price_idr)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        randomUUID(),
        world.tenant.tenantId,
        priceList,
        world.kopiId,
        TICKET_LIST_IDR,
      ],
    );
  });
}, 180_000);

afterAll(async () => {
  await teardownWorld(world);
});

// ---- Helpers --------------------------------------------------------------------

type Line = { id: string; menuItemId: string };
type OrderView = { id: string; status: string; items: Line[] };

const ordersPath = () =>
  `/api/outlets/${encodeURIComponent(world.outletA)}/pos/orders`;

function post(path: string, body: Record<string, unknown>) {
  return authed(
    world,
    world.cashier.client.post(`${ordersPath()}${path}`),
    world.normalA,
  ).send({ idempotencyKey: randomUUID(), ...body });
}

async function readOrder(orderId: string): Promise<OrderView> {
  const read = await authed(
    world,
    world.cashier.client.get(`${ordersPath()}/${orderId}`),
    world.normalA,
  );
  expect(read.status, JSON.stringify(read.body)).toBe(200);
  return read.body.data as OrderView;
}

async function approval(
  action: "void" | "refund",
  orderId: string,
  valueIdr: number,
) {
  const { override } = await createPosOverride(
    sessionContext(),
    world.cashier.userId,
    {
      outletId: world.outletA,
      action,
      valueIdr,
      reason: "Persetujuan uji tiket",
      objectType: "order",
      objectId: orderId,
      approval: {
        method: "supervisor_pin",
        approverUserId: userIdSchema.parse(supervisor.userId),
        pin: PIN,
      },
    } as Parameters<typeof createPosOverride>[2],
    { idempotencyKey: randomUUID() },
  );
  return { approvedBy: supervisor.userId, overrideId: override.id };
}

async function refund(orderId: string, itemIds: string[], amountIdr: number) {
  return post(`/${orderId}/corrections/refund`, {
    reason: "quality_complaint",
    reasonNote: "Uji refund tiket",
    amountIdr,
    ...(itemIds.length > 0
      ? { items: itemIds.map((itemId) => ({ itemId, quantity: 1 })) }
      : {}),
    ...(await approval("refund", orderId, amountIdr)),
  });
}

async function refundedIdr(orderId: string): Promise<number> {
  const { rows } = await asOwnerTenant(world.tenant.tenantId, (db) =>
    db.query<{ total: string }>(
      "SELECT coalesce(sum(amount_idr), 0)::text AS total FROM pos_order_refunds WHERE tenant_id = $1 AND order_id = $2",
      [world.tenant.tenantId, ulidToUuid(orderId)],
    ),
  );
  return Number(rows[0]!.total);
}

/** Moves the ticket's session: `offsetMinutes` from now (negative = started). */
async function moveStart(ticketUuid: string, offsetMinutes: number) {
  await asOwnerTenant(world.tenant.tenantId, (db) =>
    db.query(
      `UPDATE access_tickets
          SET starts_at = now() + make_interval(mins => $3),
              ends_at = now() + make_interval(mins => $3 + 20),
              cleaning_ends_at = now() + make_interval(mins => $3 + 30)
        WHERE tenant_id = $1 AND id = $2`,
      [world.tenant.tenantId, ticketUuid, offsetMinutes],
    ),
  );
}

async function paidMixedOrder(): Promise<{
  orderId: string;
  kopi: string;
  ticketLine: string;
}> {
  const created = await post("", {
    channel: "pos",
    serviceType: "takeaway",
    items: [
      { menuItemId: world.kopiId, quantity: 1, modifierIds: [] },
      { menuItemId: ticketItem, quantity: 1, modifierIds: [] },
    ],
  });
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
  const orderId = (created.body.data as OrderView).id;
  let order = await readOrder(orderId);
  if (order.status === "draft") {
    const submitted = await post(`/${orderId}/submit`, {
      expectedStatus: order.status,
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    order = await readOrder(orderId);
  }
  const paid = await post(`/${orderId}/tenders`, {
    method: "cash",
    receivedIdr: MIXED_TOTAL_IDR,
    expectedStatus: order.status,
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(201);
  order = await readOrder(orderId);
  const done = await post(`/${orderId}/complete`, {
    expectedStatus: order.status,
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  const lineOf = (menuItemId: string) =>
    order.items.find((item) => item.menuItemId === menuItemId)!.id;
  return {
    orderId,
    kopi: lineOf(world.kopiId),
    ticketLine: lineOf(ticketItem),
  };
}

/** A paid bill of two ticket lines (one ticket each, tomorrow's slots). */
async function paidTwoTicketOrder(): Promise<{
  orderId: string;
  lines: [string, string];
}> {
  const created = await post("", {
    channel: "pos",
    serviceType: "takeaway",
    items: [
      { menuItemId: ticketItem, quantity: 1, modifierIds: [] },
      { menuItemId: ticketItem, quantity: 1, modifierIds: [] },
    ],
  });
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
  const orderId = (created.body.data as OrderView).id;
  let order = await readOrder(orderId);
  if (order.status === "draft") {
    const submitted = await post(`/${orderId}/submit`, {
      expectedStatus: order.status,
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    order = await readOrder(orderId);
  }
  const paid = await post(`/${orderId}/tenders`, {
    method: "cash",
    receivedIdr: TWO_TICKETS_TOTAL_IDR,
    expectedStatus: order.status,
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(201);
  order = await readOrder(orderId);
  const done = await post(`/${orderId}/complete`, {
    expectedStatus: order.status,
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect(order.items).toHaveLength(2);
  return {
    orderId,
    lines: [order.items[0]!.id, order.items[1]!.id],
  };
}

/** Ties an issued ticket (tomorrow's slot) to a paid order line. */
async function linkTicket(orderId: string, itemId: string): Promise<string> {
  const unitId = await newUnit(world);
  const ticketUuid = randomUUID();
  const { tenantId } = world.tenant;
  await asOwnerTenant(tenantId, async (db) => {
    await db.query(
      `INSERT INTO access_tickets
         (id, tenant_id, outlet_id, facility_id, area_id, unit_id, customer_profile_id, product_id,
          source, starts_at, ends_at, cleaning_ends_at, grace_minutes, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'purchase', now() + interval '1 day',
               now() + interval '1 day 20 minutes', now() + interval '1 day 30 minutes', 10, 'issued')`,
      [
        ticketUuid,
        tenantId,
        world.outletA,
        world.facilityId,
        world.areaId,
        unitId,
        world.customerId,
        world.productId,
      ],
    );
    await db.query(
      `INSERT INTO facility_ticket_pos_lines
         (tenant_id, outlet_id, facility_id, access_ticket_id, order_id, order_item_id, status,
          line_total_idr, issued_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'issued', $7, now())`,
      [
        tenantId,
        world.outletA,
        world.facilityId,
        ticketUuid,
        ulidToUuid(orderId),
        ulidToUuid(itemId),
        TICKET_LIST_IDR,
      ],
    );
  });
  return ticketUuid;
}

async function statusOf(ticketUuid: string): Promise<string> {
  const { rows } = await asOwnerTenant(world.tenant.tenantId, (db) =>
    db.query<{ status: string }>(
      "SELECT status FROM access_tickets WHERE tenant_id = $1 AND id = $2",
      [world.tenant.tenantId, ticketUuid],
    ),
  );
  return rows[0]!.status;
}

/**
 * The ticket bill was paid through the provider (a captured QRIS tender on a
 * paid intent) and the provider then returned `providerRefundIdr` on its own.
 */
async function payViaProviderAndProviderRefund(
  orderId: string,
  providerRefundIdr: number,
  paidIdr: number = TICKET_TOTAL_IDR,
): Promise<void> {
  const { tenantId } = world.tenant;
  const orderUuid = ulidToUuid(orderId);
  const linkId = randomUUID();
  const intentId = randomUUID();
  const providerRef = `EV-${randomBytes(6).toString("hex")}`;
  await asOwnerTenant(tenantId, async (client) => {
    // The sale is final: its tender is immutable (POS-04). The test rewrites
    // it as a provider tender the way the provider-paid sale would have been.
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO payment_links
         (id, tenant_id, outlet_id, token_hash, reference, subtotal_idr, total_idr, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6, 'f6a-test')`,
      [
        linkId,
        tenantId,
        world.outletA,
        randomUUID().replaceAll("-", "").padEnd(64, "0"),
        `F6A-${linkId.slice(0, 8)}`,
        paidIdr,
      ],
    );
    await client.query(
      `INSERT INTO payment_intents
         (id, tenant_id, outlet_id, payment_link_id, method, provider,
          amount_idr, idempotency_key, status, instructions, expires_at, paid_at, provider_ref)
       VALUES ($1, $2, $3, $4, 'qris', 'doit', $5, $6, 'paid',
               '{"method":"qris","qrPayload":"00020101021226TEST","issuer":null}',
               now() + interval '1 hour', now(), $7)`,
      [
        intentId,
        tenantId,
        world.outletA,
        linkId,
        paidIdr,
        `f6a-${intentId}`,
        providerRef,
      ],
    );
    await client.query(
      `INSERT INTO payment_evidence
         (tenant_id, outlet_id, payment_intent_id, provider, provider_ref, method,
          source, amount_idr, received_at)
       VALUES ($1, $2, $3, 'doit', $4, 'qris', 'verified_webhook', $5, now())`,
      [tenantId, world.outletA, intentId, providerRef, paidIdr],
    );
    await client.query(
      `UPDATE pos_order_tenders
          SET method = 'qris', provider = 'doit', received_idr = NULL,
              change_idr = NULL, payment_intent_id = $3
        WHERE tenant_id = $1 AND order_id = $2 AND status = 'captured'`,
      [tenantId, orderUuid, intentId],
    );
  });
  const context = establishScopedTenantContext(sessionContext(), {
    kind: "tenant",
  });
  const recorded = await withTenant(db, context, (tx) =>
    recordProviderRefundInTx(
      tx,
      context,
      {
        provider: "doit",
        providerRefundId: `rf_${randomUUID().slice(0, 12)}`,
        refundIdKind: "provider",
        providerPaymentRef: providerRef,
        amountIdr: providerRefundIdr,
        source: "payment_webhook",
        expectedIntentId: intentId,
        force: true,
      },
      new Date(),
    ),
  );
  expect(recorded.status, "the provider refund was recorded").toBe("recorded");
}

/** legend-rblj8: a paid order partly paid by a DP (shared fixture). */
const turnIntoDepositOrder = (
  orderId: string,
  depositIdr: number,
  billIdr: number,
) =>
  turnIntoDepositOrderOf(
    {
      tenantId: world.tenant.tenantId,
      legalEntityId: world.tenant.legalEntityId,
      outletId: world.outletA,
      userId: world.cashier.userId,
      scope: () =>
        establishScopedTenantContext(sessionContext(), { kind: "tenant" }),
    },
    orderId,
    depositIdr,
    billIdr,
  );

/** DP refund rows of the order: what went back through the original intent. */
async function depositRefundedIdr(orderId: string): Promise<number> {
  const { rows } = await asOwnerTenant(world.tenant.tenantId, (db) =>
    db.query<{ total: string }>(
      "SELECT coalesce(sum(amount_idr), 0)::text AS total FROM pos_deposit_refunds WHERE tenant_id = $1 AND order_id = $2",
      [world.tenant.tenantId, ulidToUuid(orderId)],
    ),
  );
  return Number(rows[0]!.total);
}

const ticketLineOf = async (bought: Bought) =>
  (await readOrder(bought.orderId)).items[0]!.id;

// ---- Refund after the session started ----------------------------------------------

describe("F6a refund and void after the session started", () => {
  it("F6A-01 a paid ticket whose session has started is refused (409 TICKET_ALREADY_STARTED), refund and void alike, and no money moves", async () => {
    const bought = await paidTicket(world);
    const line = await ticketLineOf(bought);
    await moveStart(ulidToUuid(bought.ticketId), -1);

    const refused = await refund(bought.orderId, [line], TICKET_TOTAL_IDR);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(errorCode(refused.body)).toBe("TICKET_ALREADY_STARTED");
    const voided = await post(`/${bought.orderId}/corrections/void`, {
      reason: "customer_cancelled",
      reasonNote: "Pelanggan batal tiket",
      ...(await approval("void", bought.orderId, TICKET_TOTAL_IDR)),
    });
    expect(voided.status, JSON.stringify(voided.body)).toBe(409);
    expect(errorCode(voided.body)).toBe("TICKET_ALREADY_STARTED");

    expect((await ticketState(world, bought.ticketId)).status).toBe("issued");
    expect(await refundedIdr(bought.orderId)).toBe(0);
  });

  it("F6A-02 the same ticket is still refundable one minute before its session", async () => {
    const bought = await paidTicket(world);
    const line = await ticketLineOf(bought);
    await moveStart(ulidToUuid(bought.ticketId), 1);
    const ok = await refund(bought.orderId, [line], TICKET_TOTAL_IDR);
    expect(ok.status, JSON.stringify(ok.body)).toBeLessThan(300);
    expect((await ticketState(world, bought.ticketId)).status).toBe("refunded");
    expect(await refundedIdr(bought.orderId)).toBe(TICKET_TOTAL_IDR);
  });

  it("F6A-03 a refund racing a door check: exactly one wins, never used and paid back", async () => {
    for (let round = 0; round < 3; round += 1) {
      const bought = await paidTicket(world);
      const line = await ticketLineOf(bought);
      const credential = await mintCredential(world, bought);
      const approved = await approval(
        "refund",
        bought.orderId,
        TICKET_TOTAL_IDR,
      );
      const [refunded, opened] = await Promise.all([
        post(`/${bought.orderId}/corrections/refund`, {
          reason: "quality_complaint",
          reasonNote: "Uji balapan pintu",
          amountIdr: TICKET_TOTAL_IDR,
          items: [{ itemId: line, quantity: 1 }],
          ...approved,
        }),
        doorCheck(world, world.normalA, {
          ticketId: bought.ticketId,
          pin: credential.pin,
        }),
      ]);
      const won = [refunded.status < 300, opened.status === 200];
      expect(won.filter(Boolean), JSON.stringify(won)).toHaveLength(1);
      expect((await ticketState(world, bought.ticketId)).status).toBe(
        won[0] ? "refunded" : "in_use",
      );
      expect(await refundedIdr(bought.orderId)).toBe(
        won[0] ? TICKET_TOTAL_IDR : 0,
      );
    }
  });
});

// ---- Full value of the line, and mixed bills ------------------------------------------

describe("F6a refund of a ticket line pays its full value", () => {
  it("F6A-10 Rp0, Rp1 and one rupiah short are refused (422 TICKET_REFUND_FULL_LINE_REQUIRED): the ticket stays issued and nothing is paid", async () => {
    const bought = await paidTicket(world);
    const line = await ticketLineOf(bought);
    for (const amountIdr of [0, 1, TICKET_TOTAL_IDR - 1]) {
      const refused = await refund(bought.orderId, [line], amountIdr);
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      // Rp0 never reaches the ticket rule: the request validator refuses it.
      expect(errorCode(refused.body)).toBe(
        amountIdr === 0
          ? "VALIDATION_ERROR"
          : "TICKET_REFUND_FULL_LINE_REQUIRED",
      );
      expect((await ticketState(world, bought.ticketId)).status).toBe("issued");
      expect(await refundedIdr(bought.orderId)).toBe(0);
    }
    const full = await refund(bought.orderId, [line], TICKET_TOTAL_IDR);
    expect(full.status, JSON.stringify(full.body)).toBeLessThan(300);
    expect((await ticketState(world, bought.ticketId)).status).toBe("refunded");
  });

  it("F6A-14 the provider already returned the whole payment: the ticket is still taken back and no cash is paid", async () => {
    const bought = await paidTicket(world);
    const line = await ticketLineOf(bought);
    await payViaProviderAndProviderRefund(bought.orderId, TICKET_TOTAL_IDR);
    // Rp0 is refused by the request validator, so the cashier asks for the
    // ticket's price: it is cut to what is left (nothing).
    const taken = await refund(bought.orderId, [line], TICKET_TOTAL_IDR);
    expect(taken.status, JSON.stringify(taken.body)).toBeLessThan(300);
    expect((await ticketState(world, bought.ticketId)).status).toBe("refunded");
    expect(await refundedIdr(bought.orderId)).toBe(0);
  });

  it("F6A-15 the provider returned part of the payment: the ticket is taken back for what is left, no less and no more", async () => {
    const bought = await paidTicket(world);
    const line = await ticketLineOf(bought);
    const providerIdr = 30_000;
    const leftIdr = TICKET_TOTAL_IDR - providerIdr;
    await payViaProviderAndProviderRefund(bought.orderId, providerIdr);
    const short = await refund(bought.orderId, [line], leftIdr - 1);
    expect(short.status, JSON.stringify(short.body)).toBe(422);
    expect(errorCode(short.body)).toBe("TICKET_REFUND_FULL_LINE_REQUIRED");
    expect((await ticketState(world, bought.ticketId)).status).toBe("issued");
    expect(await refundedIdr(bought.orderId)).toBe(0);
    // Asking for the whole ticket price is cut to what is left: never more.
    const taken = await refund(bought.orderId, [line], TICKET_TOTAL_IDR);
    expect(taken.status, JSON.stringify(taken.body)).toBeLessThan(300);
    expect((await ticketState(world, bought.ticketId)).status).toBe("refunded");
    expect(await refundedIdr(bought.orderId)).toBe(leftIdr);
  });

  it("F6A-16 mixed bill: the provider returned the ticket's money, so taking the ticket back pays no cash, and the food stays refundable", async () => {
    const bill = await paidMixedOrder();
    const ticket = await linkTicket(bill.orderId, bill.ticketLine);
    await payViaProviderAndProviderRefund(
      bill.orderId,
      TICKET_TOTAL_IDR,
      MIXED_TOTAL_IDR,
    );
    const taken = await refund(
      bill.orderId,
      [bill.ticketLine],
      TICKET_TOTAL_IDR,
    );
    expect(taken.status, JSON.stringify(taken.body)).toBeLessThan(300);
    expect(await statusOf(ticket)).toBe("refunded");
    // The food's cash was never paid for the ticket.
    expect(await refundedIdr(bill.orderId)).toBe(0);
    const food = await refund(bill.orderId, [bill.kopi], KOPI_TOTAL_IDR);
    expect(food.status, JSON.stringify(food.body)).toBeLessThan(300);
    expect(await refundedIdr(bill.orderId)).toBe(KOPI_TOTAL_IDR);
  });

  it("F6A-17 two tickets on one bill: the provider money closes only the first ticket taken back, the second is paid in full (legend-zt3hm)", async () => {
    const bill = await paidTwoTicketOrder();
    const first = await linkTicket(bill.orderId, bill.lines[0]);
    const second = await linkTicket(bill.orderId, bill.lines[1]);
    await payViaProviderAndProviderRefund(
      bill.orderId,
      TICKET_TOTAL_IDR,
      TWO_TICKETS_TOTAL_IDR,
    );
    const a = await refund(bill.orderId, [bill.lines[0]], TICKET_TOTAL_IDR);
    expect(a.status, JSON.stringify(a.body)).toBeLessThan(300);
    expect(await statusOf(first)).toBe("refunded");
    expect(await refundedIdr(bill.orderId)).toBe(0);
    // legend-rblj8: one rupiah above the second ticket's value is refused and
    // pays nothing.
    const over = await refund(
      bill.orderId,
      [bill.lines[1]],
      TICKET_TOTAL_IDR + 1,
    );
    expect(over.status, JSON.stringify(over.body)).toBe(422);
    expect(await statusOf(second)).toBe("issued");
    expect(await refundedIdr(bill.orderId)).toBe(0);
    const b = await refund(bill.orderId, [bill.lines[1]], TICKET_TOTAL_IDR);
    expect(b.status, JSON.stringify(b.body)).toBeLessThan(300);
    expect(await statusOf(second)).toBe("refunded");
    // The guest got the second ticket's money back in cash; with the
    // provider's part that is the whole bill, never more.
    expect(await refundedIdr(bill.orderId)).toBe(TICKET_TOTAL_IDR);
    expect(TICKET_TOTAL_IDR + (await refundedIdr(bill.orderId))).toBe(
      TWO_TICKETS_TOTAL_IDR,
    );
  });

  it("F6A-18 the provider money not used by an earlier ticket is the cut: the share of earlier tickets comes off it, never below zero (legend-zt3hm)", () => {
    // Nothing taken back before: the whole provider money cuts.
    expect(
      providerCutLeftIdr({ providerOutIdr: 77_000, priorTicketRoomIdr: 0 }),
    ).toBe(77_000);
    // An earlier ticket held 77.000 when taken back: the money is spent.
    expect(
      providerCutLeftIdr({
        providerOutIdr: 77_000,
        priorTicketRoomIdr: 77_000,
      }),
    ).toBe(0);
    // Partly spent, and an earlier room above the money never goes negative.
    expect(
      providerCutLeftIdr({
        providerOutIdr: 100_000,
        priorTicketRoomIdr: 77_000,
      }),
    ).toBe(23_000);
    expect(
      providerCutLeftIdr({
        providerOutIdr: 50_000,
        priorTicketRoomIdr: 77_000,
      }),
    ).toBe(0);
  });

  it("F6A-19 a deposit order the provider also returned: the ticket floor holds the deposit in proportion, so asking the ticket's value passes (legend-zt3hm)", () => {
    // Bill 100.000 = cash 60.000 + deposit 40.000; the provider returned 30.000
    // of the cash, so the cash room is 30.000. The ticket line holds 70.000.
    const input = {
      posRefundedIdr: 0,
      depositRefundedIdr: 0,
      depositAppliedIdr: 40_000,
      paidInIdr: 100_000,
    };
    const ticketLinesIdr = 70_000;
    const depositShareIdr = depositShareOfRefundIdr({
      ...input,
      amountIdr: ticketLinesIdr,
    });
    // 70.000 x 40% = 28.000 of the deposit comes back, not the whole 40.000.
    expect(depositShareIdr).toBe(28_000);
    const floorIdr = ticketRefundRoomIdr({
      ticketLinesIdr,
      roomIdr: 30_000,
      depositShareIdr,
    });
    expect(floorIdr).toBe(58_000);
    // Never above the lines, and never above what can go out.
    expect(
      ticketRefundRoomIdr({
        ticketLinesIdr: 20_000,
        roomIdr: 30_000,
        depositShareIdr: 8_000,
      }),
    ).toBe(20_000);
  });

  it("F6A-19b a deposit order the provider also returned: typing the minimum the refusal states pays exactly that minimum, deposit left 0, and one rupiah less is refused (legend-rblj8)", async () => {
    const depositIdr = 20_000;
    const providerIdr = 30_000;
    const bought = await paidTicket(world);
    const line = await ticketLineOf(bought);
    await turnIntoDepositOrder(bought.orderId, depositIdr, TICKET_TOTAL_IDR);
    const cashIdr = TICKET_TOTAL_IDR - depositIdr;
    await payViaProviderAndProviderRefund(bought.orderId, providerIdr, cashIdr);
    const roomIdr = cashIdr - providerIdr;
    // The ticket's net value is what the order still holds (cash room plus the
    // whole deposit): the provider's money left the cash side, so the deposit
    // is not shrunk by it.
    const heldIdr = roomIdr + depositIdr;
    expect(heldIdr).toBe(TICKET_TOTAL_IDR - providerIdr);
    const refused = await refund(bought.orderId, [line], 1_000);
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(errorCode(refused.body)).toBe("TICKET_REFUND_FULL_LINE_REQUIRED");
    const stated = Number(
      /Rp([\d.]+)\./
        .exec(refused.body.error.message as string)![1]!
        .replaceAll(".", ""),
    );
    expect(stated).toBe(heldIdr);
    const short = await refund(bought.orderId, [line], stated - 1);
    expect(short.status, JSON.stringify(short.body)).toBe(422);
    expect(errorCode(short.body)).toBe("TICKET_REFUND_FULL_LINE_REQUIRED");
    expect((await ticketState(world, bought.ticketId)).status).toBe("issued");
    expect(await refundedIdr(bought.orderId)).toBe(0);
    expect(await depositRefundedIdr(bought.orderId)).toBe(0);
    const taken = await refund(bought.orderId, [line], stated);
    expect(taken.status, JSON.stringify(taken.body)).toBeLessThan(300);
    expect((await ticketState(world, bought.ticketId)).status).toBe("refunded");
    expect(await refundedIdr(bought.orderId)).toBe(roomIdr);
    // No deposit is left behind, and the guest got the whole bill back in all:
    // the provider's part plus this refund, never more than was paid.
    expect(await depositRefundedIdr(bought.orderId)).toBe(depositIdr);
    expect(
      providerIdr +
        (await refundedIdr(bought.orderId)) +
        (await depositRefundedIdr(bought.orderId)),
    ).toBe(TICKET_TOTAL_IDR);
  });

  it("F6A-19c a deposit order with ticket and coffee, the provider returned the ticket's money: after the ticket is taken back the deposit comes back whole with the coffee, never more than paid (legend-5t35t)", async () => {
    const depositIdr = 20_000;
    const bill = await paidMixedOrder();
    await linkTicket(bill.orderId, bill.ticketLine);
    await turnIntoDepositOrder(bill.orderId, depositIdr, MIXED_TOTAL_IDR);
    const cashIdr = MIXED_TOTAL_IDR - depositIdr;
    await payViaProviderAndProviderRefund(
      bill.orderId,
      TICKET_TOTAL_IDR,
      cashIdr,
    );
    const taken = await refund(
      bill.orderId,
      [bill.ticketLine],
      TICKET_TOTAL_IDR,
    );
    expect(taken.status, JSON.stringify(taken.body)).toBeLessThan(300);
    // The provider paid the ticket back: nothing in cash and no deposit.
    expect(await refundedIdr(bill.orderId)).toBe(0);
    expect(await depositRefundedIdr(bill.orderId)).toBe(0);
    const food = await refund(bill.orderId, [bill.kopi], KOPI_TOTAL_IDR);
    expect(food.status, JSON.stringify(food.body)).toBeLessThan(300);
    const cash = await refundedIdr(bill.orderId);
    const deposit = await depositRefundedIdr(bill.orderId);
    expect(cash + deposit).toBe(KOPI_TOTAL_IDR);
    expect(deposit).toBe(depositIdr);
    expect(TICKET_TOTAL_IDR + cash + deposit).toBeLessThanOrEqual(
      MIXED_TOTAL_IDR,
    );
  });

  it("F6A-19d two tickets on a deposit order, the provider closed ticket A: ticket B's stated minimum is accepted when typed, one rupiah less is refused, and the guest never gets more than paid (legend-5t35t)", async () => {
    const depositIdr = 20_000;
    const bill = await paidTwoTicketOrder();
    const first = await linkTicket(bill.orderId, bill.lines[0]);
    const second = await linkTicket(bill.orderId, bill.lines[1]);
    await turnIntoDepositOrder(bill.orderId, depositIdr, TWO_TICKETS_TOTAL_IDR);
    await payViaProviderAndProviderRefund(
      bill.orderId,
      TICKET_TOTAL_IDR,
      TWO_TICKETS_TOTAL_IDR - depositIdr,
    );
    // The provider's money closes ticket A: no cash and no deposit.
    const a = await refund(bill.orderId, [bill.lines[0]], TICKET_TOTAL_IDR);
    expect(a.status, JSON.stringify(a.body)).toBeLessThan(300);
    expect(await statusOf(first)).toBe("refunded");
    expect(await refundedIdr(bill.orderId)).toBe(0);
    expect(await depositRefundedIdr(bill.orderId)).toBe(0);
    // Ticket B: nothing of the provider's money is left to cut, so the floor
    // and the share paid follow the same rule.
    const refused = await refund(bill.orderId, [bill.lines[1]], 1_000);
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(errorCode(refused.body)).toBe("TICKET_REFUND_FULL_LINE_REQUIRED");
    const stated = Number(
      /Rp([\d.]+)\./
        .exec(refused.body.error.message as string)![1]!
        .replaceAll(".", ""),
    );
    // Cash room 57.000 plus the whole deposit 20.000 is what the order holds.
    expect(stated).toBe(TICKET_TOTAL_IDR);
    const short = await refund(bill.orderId, [bill.lines[1]], stated - 1);
    expect(short.status, JSON.stringify(short.body)).toBe(422);
    expect(errorCode(short.body)).toBe("TICKET_REFUND_FULL_LINE_REQUIRED");
    expect(await statusOf(second)).toBe("issued");
    expect(await refundedIdr(bill.orderId)).toBe(0);
    const b = await refund(bill.orderId, [bill.lines[1]], stated);
    expect(b.status, JSON.stringify(b.body)).toBeLessThan(300);
    expect(await statusOf(second)).toBe("refunded");
    const cash = await refundedIdr(bill.orderId);
    const deposit = await depositRefundedIdr(bill.orderId);
    expect(cash + deposit).toBe(stated);
    expect(deposit).toBe(depositIdr);
    expect(TICKET_TOTAL_IDR + cash + deposit).toBeLessThanOrEqual(
      TWO_TICKETS_TOTAL_IDR,
    );
  });

  it("F6A-11 mixed bill: a refund that names the food never pays the ticket's money (422 TICKET_REFUND_OVER_LINES)", async () => {
    const bill = await paidMixedOrder();
    const ticket = await linkTicket(bill.orderId, bill.ticketLine);
    for (const amountIdr of [MIXED_TOTAL_IDR, KOPI_TOTAL_IDR + 1]) {
      const refused = await refund(bill.orderId, [bill.kopi], amountIdr);
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(errorCode(refused.body)).toBe("TICKET_REFUND_OVER_LINES");
    }
    expect(await refundedIdr(bill.orderId)).toBe(0);
    const noItem = await refund(bill.orderId, [], KOPI_TOTAL_IDR);
    expect(errorCode(noItem.body)).toBe("TICKET_REFUND_NEEDS_ITEM");

    const food = await refund(bill.orderId, [bill.kopi], KOPI_TOTAL_IDR);
    expect(food.status, JSON.stringify(food.body)).toBeLessThan(300);
    expect(await statusOf(ticket)).toBe("issued");

    const ticketRefund = await refund(
      bill.orderId,
      [bill.ticketLine],
      TICKET_TOTAL_IDR,
    );
    expect(ticketRefund.status, JSON.stringify(ticketRefund.body)).toBeLessThan(
      300,
    );
    expect(await statusOf(ticket)).toBe("refunded");
    expect(await refundedIdr(bill.orderId)).toBe(MIXED_TOTAL_IDR);
  });

  it("F6A-12 mixed bill: the ticket alone never pays the food's money, and both lines together pay the whole bill", async () => {
    const bill = await paidMixedOrder();
    const ticket = await linkTicket(bill.orderId, bill.ticketLine);
    const over = await refund(
      bill.orderId,
      [bill.ticketLine],
      TICKET_TOTAL_IDR + 1,
    );
    expect(over.status, JSON.stringify(over.body)).toBe(422);
    expect(errorCode(over.body)).toBe("TICKET_REFUND_OVER_LINES");
    const short = await refund(
      bill.orderId,
      [bill.kopi, bill.ticketLine],
      TICKET_TOTAL_IDR - 1,
    );
    expect(errorCode(short.body)).toBe("TICKET_REFUND_FULL_LINE_REQUIRED");
    expect(await statusOf(ticket)).toBe("issued");

    const both = await refund(
      bill.orderId,
      [bill.kopi, bill.ticketLine],
      MIXED_TOTAL_IDR,
    );
    expect(both.status, JSON.stringify(both.body)).toBeLessThan(300);
    expect(await statusOf(ticket)).toBe("refunded");
  });

  it("F6A-13 mixed bill: the food is still refundable after the ticket's session started; the ticket is not", async () => {
    const bill = await paidMixedOrder();
    const ticket = await linkTicket(bill.orderId, bill.ticketLine);
    await moveStart(ticket, -1);
    const both = await refund(
      bill.orderId,
      [bill.kopi, bill.ticketLine],
      MIXED_TOTAL_IDR,
    );
    expect(errorCode(both.body)).toBe("TICKET_ALREADY_STARTED");
    const food = await refund(bill.orderId, [bill.kopi], KOPI_TOTAL_IDR);
    expect(food.status, JSON.stringify(food.body)).toBeLessThan(300);
    expect(await statusOf(ticket)).toBe("issued");
  });
});

// ---- Failed-item paths on a ticket line ----------------------------------------------

function staffPost(path: string, body: Record<string, unknown>) {
  return supervisor.client
    .post(path)
    .set(world.headers)
    .set(originHeader)
    .send(body);
}

const reportFailed = (itemId: string) =>
  staffPost(`/api/order-items/${itemId}/issues`, {
    type: "unfulfillable",
    reason: "out_of_stock",
    reasonNote: "Tidak bisa dilayani",
  });

async function issueCount(itemId: string, status?: string): Promise<number> {
  const { rows } = await asOwnerTenant(world.tenant.tenantId, (db) =>
    db.query(
      `SELECT 1 FROM order_issues
        WHERE tenant_id = $1 AND order_item_id = $2
          AND ($3::text IS NULL OR status = $3)`,
      [world.tenant.tenantId, ulidToUuid(itemId), status ?? null],
    ),
  );
  return rows.length;
}

describe("F6a a live ticket line is not a failed item", () => {
  it("F6A-20 the failed-item report is refused (409 TICKET_LIVE_NO_COMPENSATION) and stores nothing; the food line still reports", async () => {
    const bill = await paidMixedOrder();
    await linkTicket(bill.orderId, bill.ticketLine);
    const refused = await reportFailed(bill.ticketLine);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(errorCode(refused.body)).toBe("TICKET_LIVE_NO_COMPENSATION");
    expect(await issueCount(bill.ticketLine)).toBe(0);
    const food = await reportFailed(bill.kopi);
    expect(food.status, JSON.stringify(food.body)).toBeLessThan(300);
  });

  it("F6A-21 an open report on a ticket line cannot be swapped: no voucher, the issue stays open, the ticket stays issued", async () => {
    const bill = await paidMixedOrder();
    const reported = await reportFailed(bill.ticketLine);
    expect(reported.status, JSON.stringify(reported.body)).toBeLessThan(300);
    const ticket = await linkTicket(bill.orderId, bill.ticketLine);
    const swapped = await staffPost(
      `/api/order-issues/${reported.body.data.id as string}/resolve`,
      { resolution: "swap", replacementItemId: world.kopiId },
    );
    expect(swapped.status, JSON.stringify(swapped.body)).toBe(409);
    expect(errorCode(swapped.body)).toBe("TICKET_LIVE_NO_COMPENSATION");
    expect(await issueCount(bill.ticketLine, "open")).toBe(1);
    expect(await statusOf(ticket)).toBe("issued");
  });

  it("F6A-22 a report that names its own swap is refused on a ticket line", async () => {
    const bill = await paidMixedOrder();
    await linkTicket(bill.orderId, bill.ticketLine);
    const refused = await staffPost(
      `/api/outlets/${encodeURIComponent(world.outletA)}/orders/${bill.orderId}/issues`,
      {
        orderItemId: bill.ticketLine,
        type: "complaint",
        reason: "complaint",
        reasonNote: "Minta ditukar kopi",
        stationId: null,
        employeeId: null,
        resolution: "swap",
        replacementItemId: world.kopiId,
        voucherId: null,
        approvedBy: null,
        idempotencyKey: randomUUID(),
      },
    );
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(errorCode(refused.body)).toBe("TICKET_LIVE_NO_COMPENSATION");
    expect(await issueCount(bill.ticketLine)).toBe(0);
  });

  it("F6A-23 an approved ORD-09 refund of a ticket line is refused and writes no refund event", async () => {
    const bill = await paidMixedOrder();
    const reported = await reportFailed(bill.ticketLine);
    expect(reported.status, JSON.stringify(reported.body)).toBeLessThan(300);
    const issueId = reported.body.data.id as string;
    await linkTicket(bill.orderId, bill.ticketLine);
    const approvalId = randomUUID();
    await asOwnerTenant(world.tenant.tenantId, (db) =>
      db.query(
        `INSERT INTO approval_requests
           (id, tenant_id, outlet_id, chain_id, source_module, action_type, object_type,
            object_id, payload, requested_by, source, level, required_levels,
            required_steps, amount_idr, status, request_reason, decided_by, decided_at,
            reason, deadline_at, created_at)
         VALUES ($1, $2, $3, $1, 'order_recovery', 'refund', 'order_issue', $4, '{}', $5, 'user',
                 1, 1, '[]', $6, 'approved', 'Uji refund tiket', $7, now(), 'Disetujui',
                 now() + interval '1 day', now() - interval '1 minute')`,
        [
          approvalId,
          world.tenant.tenantId,
          world.outletA,
          issueId,
          supervisor.userId,
          TICKET_LIST_IDR,
          world.doorStaff.userId,
        ],
      ),
    );
    const refused = await staffPost(`/api/order-issues/${issueId}/resolve`, {
      resolution: "manual_refund",
      approvalRequestId: approvalId,
      reason: "Refund tiket yang disetujui",
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(errorCode(refused.body)).toBe("TICKET_LIVE_NO_COMPENSATION");
    expect(await issueCount(bill.ticketLine, "open")).toBe(1);
  });

  it("F6A-24 refunding the replacement of an already swapped ticket line also refunds the ticket", async () => {
    const bill = await paidMixedOrder();
    const ticket = await linkTicket(bill.orderId, bill.ticketLine);
    // A swap settled before this rule: the food line stands in for the ticket.
    await asOwnerTenant(world.tenant.tenantId, (db) =>
      db.query(
        `INSERT INTO order_issues
           (tenant_id, outlet_id, order_id, order_item_id, type, reason, reason_note, reported_by,
            resolution, replacement_item_id, replacement_order_item_id, price_difference_idr,
            idempotency_key, cost_idr, status, resolved_at)
         VALUES ($1, $2, $3, $4, 'unfulfillable', 'out_of_stock', 'Swap lama', $5, 'swap', $6, $7, 0,
                 $8, 0, 'resolved', now())`,
        [
          world.tenant.tenantId,
          world.outletA,
          ulidToUuid(bill.orderId),
          ulidToUuid(bill.ticketLine),
          supervisor.userId,
          world.kopiId,
          ulidToUuid(bill.kopi),
          randomUUID(),
        ],
      ),
    );
    await moveStart(ticket, -1);
    const refused = await refund(bill.orderId, [bill.kopi], KOPI_TOTAL_IDR);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(errorCode(refused.body)).toBe("TICKET_ALREADY_STARTED");
    expect(await refundedIdr(bill.orderId)).toBe(0);
  });
});

// ---- PIN digest -------------------------------------------------------------------

describe("F6a door PIN digest", () => {
  const plainDigest = (bought: Bought, pin: string) =>
    createHash("sha256")
      .update(`${bought.ticketId}:${pin}`, "utf8")
      .digest("hex");

  it("F6A-30 the stored PIN digest is not the plain SHA-256 of ticket and PIN, and the PIN opens the door", async () => {
    const bought = await paidTicket(world);
    const credential = await mintCredential(world, bought);
    const { rows } = await asOwnerTenant(world.tenant.tenantId, (db) =>
      db.query<{ pin_digest: string }>(
        "SELECT pin_digest FROM access_ticket_credentials WHERE tenant_id = $1 AND access_ticket_id = $2",
        [world.tenant.tenantId, ulidToUuid(bought.ticketId)],
      ),
    );
    expect(rows[0]!.pin_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.pin_digest).not.toBe(plainDigest(bought, credential.pin));
    const opened = await doorCheck(world, world.normalA, {
      ticketId: bought.ticketId,
      pin: credential.pin,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
  });

  it("F6A-31 a PIN stored the old way is expired (uniform 403), its QR still opens, and a new print gives a working PIN", async () => {
    const bought = await paidTicket(world);
    const old = await mintCredential(world, bought);
    const makeOld = (pin: string) =>
      asOwnerTenant(world.tenant.tenantId, (db) =>
        db.query(
          "UPDATE access_ticket_credentials SET pin_digest = $3 WHERE tenant_id = $1 AND access_ticket_id = $2",
          [
            world.tenant.tenantId,
            ulidToUuid(bought.ticketId),
            plainDigest(bought, pin),
          ],
        ),
      );
    await makeOld(old.pin);
    const refused = await doorCheck(world, world.normalA, {
      ticketId: bought.ticketId,
      pin: old.pin,
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(errorCode(refused.body)).toBe("DOOR_CREDENTIAL_INVALID");
    expect((await ticketState(world, bought.ticketId)).status).toBe("issued");

    const fresh = await mintCredential(world, bought);
    const opened = await doorCheck(world, world.normalA, {
      ticketId: bought.ticketId,
      pin: fresh.pin,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    await makeOld(fresh.pin);
    const byQr = await doorCheck(world, world.normalA, {
      qrToken: fresh.qrToken,
    });
    expect(byQr.status, JSON.stringify(byQr.body)).toBe(200);
  });
});

// ---- A ticket bill paid partly with WFC credit (legend-5t35t) -------------------

describe("F6a a ticket bill paid partly with WFC credit", () => {
  const CREDIT_IDR = 20_000;

  /**
   * Coffee (Rp25.000 + PBJT) and a ticket on one bill; the coffee is paid with
   * the member's WFC credit, the rest in cash. The claim is seeded the way the
   * W11 tests do (checked in, slot around the database clock) and granted by
   * the real service.
   */
  async function creditAndTicketBill() {
    const { tenantId, outletId } = {
      tenantId: world.tenant.tenantId,
      outletId: world.outletA,
    };
    await owner.query(
      "UPDATE menu_items SET station_type = 'coffee_bar' WHERE id = $1",
      [world.kopiId],
    );
    const member = await seedMember(tenantId);
    const scope = establishScopedTenantContext(sessionContext(), {
      kind: "tenant",
    });
    const claimId = randomUUID();
    const date = await withTenant(db, scope, (tx) =>
      wfcBusinessDate(tx, scope, outletId, new Date()),
    );
    await asOwnerTenant(tenantId, async (client) => {
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO wfc_seat_reservations
           (id, tenant_id, outlet_id, seat_id, product_id, customer_profile_id, kind, access,
            business_date, slot, status, seat_fee_idr, credit_idr, price_idr, settings_version_id,
            floor_per_hour_idr, paid_idr, refunded_idr, payment_link_id, payment_link_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'seat_reservation', 'all_day', $7,
                 tstzrange(clock_timestamp() - interval '30 minutes',
                           clock_timestamp() + interval '30 minutes', '[)'),
                 'checked_in', 100000, $8, $9, $10, 10000, $9, 0, $11, clock_timestamp() + interval '1 day')`,
        [
          claimId,
          tenantId,
          outletId,
          randomUUID(),
          randomUUID(),
          member.id,
          date,
          CREDIT_IDR,
          100_000 + CREDIT_IDR,
          randomUUID(),
          randomUUID(),
        ],
      );
    });
    await withTenant(db, scope, async (tx) => {
      const [claim] = await tx
        .select()
        .from(wfcSeatReservations)
        .where(eq(wfcSeatReservations.id, claimId));
      await grantWfcCredit(tx, claim!);
    });
    const created = await post("", {
      channel: "pos",
      serviceType: "takeaway",
      items: [
        { menuItemId: world.kopiId, quantity: 1, modifierIds: [] },
        { menuItemId: ticketItem, quantity: 1, modifierIds: [] },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const orderId = (created.body.data as OrderView).id;
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        `UPDATE orders
            SET customer_profile_id = $3, customer_attached_via = 'member_qr',
                customer_attached_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, ulidToUuid(orderId), member.id],
      ),
    );
    let order = await readOrder(orderId);
    if (order.status === "draft") {
      const submitted = await post(`/${orderId}/submit`, {
        expectedStatus: order.status,
      });
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
      order = await readOrder(orderId);
    }
    const credit = await post(`/${orderId}/tenders`, {
      method: "wfc_credit",
      expectedStatus: order.status,
    });
    expect(credit.status, JSON.stringify(credit.body)).toBe(201);
    order = await readOrder(orderId);
    const cash = await post(`/${orderId}/tenders`, {
      method: "cash",
      receivedIdr: MIXED_TOTAL_IDR,
      expectedStatus: order.status,
    });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    order = await readOrder(orderId);
    const done = await post(`/${orderId}/complete`, {
      expectedStatus: order.status,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const lineOf = (menuItemId: string) =>
      order.items.find((item) => item.menuItemId === menuItemId)!.id;
    const balance = () =>
      withTenant(db, scope, (tx) => wfcCreditBalance(tx, tenantId, claimId));
    return {
      orderId,
      kopi: lineOf(world.kopiId),
      ticketLine: lineOf(ticketItem),
      balance,
    };
  }

  it("F6A-40 the ticket is taken back in full from the cash, the coffee's credit is never paid back, and no more than the cash goes out", async () => {
    const bill = await creditAndTicketBill();
    const ticket = await linkTicket(bill.orderId, bill.ticketLine);
    const cashIdr = MIXED_TOTAL_IDR - CREDIT_IDR;
    expect(await bill.balance()).toBe(0);
    // The ticket's full value comes out of the cash tender.
    const taken = await refund(
      bill.orderId,
      [bill.ticketLine],
      TICKET_TOTAL_IDR,
    );
    expect(taken.status, JSON.stringify(taken.body)).toBeLessThan(300);
    expect(await statusOf(ticket)).toBe("refunded");
    expect(await refundedIdr(bill.orderId)).toBe(TICKET_TOTAL_IDR);
    // The coffee holds 27.500, of which 20.000 was credit: only the 7.500 of
    // cash left may go back, and asking the whole line is refused (409).
    const whole = await refund(bill.orderId, [bill.kopi], KOPI_TOTAL_IDR);
    expect(whole.status, JSON.stringify(whole.body)).toBe(409);
    expect(errorCode(whole.body)).toBe("REFUND_WFC_CREDIT_UNSUPPORTED");
    expect(await refundedIdr(bill.orderId)).toBe(TICKET_TOTAL_IDR);
    const rest = await refund(
      bill.orderId,
      [bill.kopi],
      cashIdr - TICKET_TOTAL_IDR,
    );
    expect(rest.status, JSON.stringify(rest.body)).toBeLessThan(300);
    // Never more than the cash the guest paid, and the credit stays spent.
    expect(await refundedIdr(bill.orderId)).toBe(cashIdr);
    expect(await bill.balance()).toBe(0);
  });
});
