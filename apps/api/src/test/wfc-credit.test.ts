// Brief 1270 card W11 (decision 28 §1, CTO 2 Dec): WFC meal and drink credit.
// Real POS orders through the public API, a real ledger and the guard trigger.
// Only the checked-in claim is seeded directly (the claim rows of W2 to W5 are
// proven in their own tests): it is written with replica role, as
// `markTraining` does, with a slot around the database clock.
//
// Money rules proved here ("jangan sampai rugi"; the credit is never money):
// - the tender covers at most the food and drink share of the order without
//   tax, the remaining bill and the claim's balance; the rest is paid by
//   another tender; non-food orders, other members, other outlets, a claim not
//   checked in, a slot not running, a phone-typed member and a training order
//   are refused with nothing written;
// - two keys at once never spend the same credit twice; one key is one redeem;
// - a void gives the credit back once, only on the claim's business day; a
//   finished slot makes it expire at once; a later day restores nothing and
//   leaves a Finance follow-up; never a payout;
// - the ledger is append-only, the grant is once and as sold, the expiry takes
//   all of the balance and only from the slot's end;
// - order.paid carries the credit as its own bucket, and the credit earns no
//   points.
import { createHash, randomUUID } from "node:crypto";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  idr,
  outletIdSchema,
  tenantIdSchema,
  ulidToUuid,
  userIdSchema,
  uuidToUlid,
} from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import {
  buildJournalLinesFromRule,
  defaultPostingRules,
  postingRuleAmountKeys,
  resolvePostingRule,
} from "@starter/shared/accounting";
import { eventEnvelopeSchema } from "@starter/shared/events";
import { orderPaidPayloadSchema, type PosReceipt } from "@starter/shared/pos";
import { eq } from "drizzle-orm";
import { createApp } from "../app.ts";
import { db } from "../db/index.ts";
import { wfcSeatReservations } from "../db/schema/wfc-seat.ts";
import { withTenant } from "../db/tenant.ts";
import {
  setDeviceOutletResolver,
  setStaffPin,
} from "../services/device-pin.service.ts";
import { DEVICE_TOKEN_HEADER } from "@starter/shared/platform";
import { signDeviceToken } from "../lib/device-token.ts";
import { orderGivenOf } from "../services/order-given.ts";
import { manualRefundAmountIdr } from "../services/order-issue-manual-refund.ts";
import { deliverAutoJournalEvent } from "../services/accounting-auto-journal-consumer.ts";
import { orderPromoPort } from "../services/order-promo.ts";
import { refundPosOrder } from "../services/pos-order-corrections.ts";
import {
  setPosOrderPromoPort,
  setPosReceiptPort,
  type PosReceiptPort,
} from "../services/pos-order-ports.ts";
import { createPosOverride } from "../services/staff-override.service.ts";
import { openPosShift } from "../services/pos-shift.service.ts";
import {
  expireDueWfcCredits,
  grantWfcCredit,
  assertWfcCreditWithinCap,
  guardRefusal,
  restoreOneWfcCredit,
  sweepWfcCredits,
  wfcCreditBalance,
} from "../services/wfc-credit.service.ts";
import { wfcBusinessDate } from "../services/wfc-settings.ts";
import { registerTestDevice } from "./device-seed.ts";
import {
  enableAccounting,
  payViaProviderAndProviderRefund,
  turnIntoDepositOrder,
  type DepositFixtureTenant,
} from "./pos-dp-order-fixture.ts";
import { agent, originHeader, signUp, verifySessionMfa } from "./helpers.ts";
import {
  createIsolatedTenant,
  owner,
  seededTenantId,
  type IsolatedTenant,
} from "./floor-test-helpers.ts";
import {
  asTenant,
  balanceOf,
  createWorld as createLoyaltyWorld,
  deliver,
  markTraining,
  orderPaidEvent,
  owner as memberOwner,
  seedMember,
  seedOrder,
  seedProgram,
  type Profile,
} from "./member-loyalty-helpers.ts";

const KOPI_IDR = 25_000;
const MERCH_IDR = 40_000;
const DEVICE_ID = randomUUID();
const CASHIER_PERMISSIONS = [
  "order.view",
  "pos.sale.create",
  "pos.payment.accept",
  "pos.discount.apply",
  "pos.refund.request",
  "pos.void.request",
  "shift.cash.operate",
];
const SECOND = 1000;

function memoryReceiptPort(): PosReceiptPort {
  const byOrder = new Map<string, PosReceipt>();
  let next = 0;
  return {
    async issueForSale(_tx, context, input) {
      const existing = byOrder.get(input.orderId);
      if (existing) return existing;
      next += 1;
      const receipt = {
        id: randomUUID(),
        tenantId: context.tenant.tenantId,
        outletId: input.outletId,
        orderId: input.orderId,
        deviceId: input.deviceId ?? DEVICE_ID,
        number: `WFC-${String(next).padStart(6, "0")}`,
        sequenceNumber: next,
        status: "issued",
        issuedAt: input.at.toISOString(),
        voidedAt: null,
        voidReason: null,
        voidedBy: null,
        reprintCount: 0,
      } as unknown as PosReceipt;
      byOrder.set(input.orderId, receipt);
      return receipt;
    },
    async findForOrder(_tx, _context, orderId) {
      return byOrder.get(orderId) ?? null;
    },
    async voidForOrder() {
      return null;
    },
  };
}

let app: Express;
type World = {
  tenant: IsolatedTenant;
  headers: { Host: string };
  kopi: string;
  merch: string;
  cashierId: string;
  client: ReturnType<typeof agent>;
};
let world: World;

const scopedContext = () =>
  establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(world.tenant.tenantId),
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );

async function seedWorld(): Promise<World> {
  const tenant = await createIsolatedTenant(`wc-${randomUUID().slice(0, 6)}`);
  await owner.query("UPDATE tenants SET feature_flags = $2 WHERE id = $1", [
    tenant.tenantId,
    JSON.stringify({
      modules: ["qr_order", "loyalty"],
      integrationProviders: [],
    }),
  ]);
  const template = await owner.query<{ permissions: string[] }>(
    "SELECT permissions FROM roles WHERE tenant_id = $1 AND template_key = 'cashier'",
    [seededTenantId],
  );
  const permissions = [
    ...new Set([
      ...CASHIER_PERMISSIONS,
      ...(template.rows[0]?.permissions ?? []),
    ]),
  ];
  const roleId = randomUUID();
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
     VALUES ($1, $2, 'Kasir Kredit WFC', false, NULL, $3, false, '["tenant","outlet"]')`,
    [roleId, tenant.tenantId, JSON.stringify(permissions)],
  );
  const client = agent(app);
  const email = await signUp(client, "Kasir Kredit WFC");
  const session = await client.get("/api/auth/get-session");
  const userId = session.body.user.id as string;
  await owner.query(
    `INSERT INTO role_assignments
       (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 minute', $2)`,
    [tenant.tenantId, userId, roleId],
  );
  await verifySessionMfa(email);
  setPosReceiptPort(memoryReceiptPort());
  setDeviceOutletResolver(async ({ tenantId, deviceId }) =>
    tenantId === tenant.tenantId && deviceId === DEVICE_ID
      ? tenant.outletId
      : null,
  );
  await registerTestDevice(owner, {
    tenantId: tenant.tenantId,
    outletId: tenant.outletId,
    deviceId: DEVICE_ID,
  });
  await openPosShift(
    establishScopedTenantContext(
      establishTenantContext({
        tenantId: tenantIdSchema.parse(tenant.tenantId),
        brandId: null,
        source: "session",
      }),
      { kind: "tenant" },
    ),
    { userId: userIdSchema.parse(userId), deviceId: DEVICE_ID },
    outletIdSchema.parse(tenant.outletId),
    { openingFloatIdr: idr(100_000), idempotencyKey: randomUUID() },
  );
  const category = randomUUID();
  const kopi = randomUUID();
  const merch = randomUUID();
  await asTenant(tenant.tenantId, async (pg) => {
    await pg.query(
      `INSERT INTO menu_categories (id, tenant_id, brand_id, name, sort_order)
       VALUES ($1, $2, $3, 'Kredit WFC Uji', 0)`,
      [category, tenant.tenantId, tenant.brandId],
    );
    // Food and drink carries a station type; the merchandise has none.
    await pg.query(
      `INSERT INTO menu_items (id, tenant_id, brand_id, category_id, name, is_active, media_id, station_type)
       VALUES ($1, $2, $3, $4, 'Kopi Susu', true, $5, 'coffee_bar')`,
      [kopi, tenant.tenantId, tenant.brandId, category, randomUUID()],
    );
    await pg.query(
      `INSERT INTO menu_items (id, tenant_id, brand_id, category_id, name, is_active, media_id)
       VALUES ($1, $2, $3, $4, 'Tote Bag', true, $5)`,
      [merch, tenant.tenantId, tenant.brandId, category, randomUUID()],
    );
    const priceList = randomUUID();
    await pg.query(
      `INSERT INTO price_lists (id, tenant_id, outlet_id, channel, effective_from)
       VALUES ($1, $2, $3, 'takeaway', '2026-01-01')`,
      [priceList, tenant.tenantId, tenant.outletId],
    );
    for (const [item, price] of [
      [kopi, KOPI_IDR],
      [merch, MERCH_IDR],
    ] as const)
      await pg.query(
        `INSERT INTO price_list_items (id, tenant_id, price_list_id, item_id, price_idr)
         VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), tenant.tenantId, priceList, item, price],
      );
    await pg.query(
      `INSERT INTO tax_settings
         (id, tenant_id, outlet_id, calculation_order, prices_include_tax, service_rounding_mode,
          tax_rounding_mode, inclusive_base_rounding_mode, bill_rounding, package_allocation,
          version, effective_from, status, published_at, published_by)
       VALUES ($1, $2, NULL, 'discount_service_tax', false, 'half_up', 'half_up', 'half_up', NULL,
               'fixed_bp', 1, '2026-01-01', 'published', now(), $3)`,
      [randomUUID(), tenant.tenantId, userId],
    );
    await pg.query(
      `INSERT INTO tax_rules
         (id, tenant_id, outlet_id, code, name, tax_type, rate_bp, region_code, channels, applies_to,
          price_includes_tax, include_service_in_base, is_active, version, effective_from, status,
          published_at, published_by)
       VALUES ($1, $2, NULL, 'PBJT-WC', 'PBJT 10%', 'pbjt', 1000, NULL, '[]',
               '{"itemClasses":["food_beverage"],"categoryIds":[],"itemIds":[]}',
               false, true, true, 1, '2026-01-01', 'published', now(), $3)`,
      [randomUUID(), tenant.tenantId, userId],
    );
  });
  return {
    tenant,
    headers: { Host: tenant.hostname },
    kopi,
    merch,
    cashierId: userId,
    client,
  };
}

beforeAll(async () => {
  app = createApp();
  world = await seedWorld();
}, 120_000);

afterAll(async () => {
  setPosReceiptPort(null);
  setDeviceOutletResolver(null);
  delete process.env.EDGE_MODE;
  await memberOwner.end();
  await owner.end();
});

// ---- seeding ----------------------------------------------------------------

const today = () =>
  withTenant(db, scopedContext(), (tx) =>
    wfcBusinessDate(tx, scopedContext(), world.tenant.outletId, new Date()),
  );

type ClaimOptions = {
  creditIdr?: number;
  status?: "checked_in" | "confirmed";
  /** Slot start and end, in seconds from the database clock. */
  startSec?: number;
  endSec?: number;
  businessDate?: string;
  outletId?: string;
  grant?: boolean;
};

/**
 * A claim of `member`: a day-pass-like row with a slot around the database
 * clock, written with replica role (its own guards are proved in the W2 to W5
 * tests), and, unless told not to, granted through the real service.
 */
async function seedClaim(member: Profile, options: ClaimOptions = {}) {
  const id = randomUUID();
  const credit = options.creditIdr ?? 20_000;
  const outletId = options.outletId ?? world.tenant.outletId;
  const date = options.businessDate ?? (await today());
  await asTenant(world.tenant.tenantId, async (pg) => {
    await pg.query("SET LOCAL session_replication_role = replica");
    await pg.query(
      `INSERT INTO wfc_seat_reservations
         (id, tenant_id, outlet_id, seat_id, product_id, customer_profile_id, kind, access,
          business_date, slot, status, seat_fee_idr, credit_idr, price_idr, settings_version_id,
          floor_per_hour_idr, paid_idr, refunded_idr, payment_link_id, payment_link_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'seat_reservation', 'all_day', $7,
               tstzrange(clock_timestamp() + ($8 || ' seconds')::interval,
                         clock_timestamp() + ($9 || ' seconds')::interval, '[)'),
               $10, 100000, $11, $12, $13, 10000, $12, 0, $14, clock_timestamp() + interval '1 day')`,
      [
        id,
        world.tenant.tenantId,
        outletId,
        randomUUID(),
        randomUUID(),
        member.id,
        date,
        String(options.startSec ?? -1800),
        String(options.endSec ?? 1800),
        options.status ?? "checked_in",
        credit,
        100_000 + credit,
        randomUUID(),
        randomUUID(),
      ],
    );
  });
  if (
    options.grant !== false &&
    (options.status ?? "checked_in") === "checked_in"
  )
    await grant(id);
  return id;
}

/** The real service, in the check-in transaction's shape. */
async function grant(claimId: string) {
  await withTenant(db, scopedContext(), async (tx) => {
    const [claim] = await tx
      .select()
      .from(wfcSeatReservations)
      .where(eq(wfcSeatReservations.id, claimId));
    await grantWfcCredit(tx, claim!);
  });
}

const balance = (claimId: string) =>
  withTenant(db, scopedContext(), (tx) =>
    wfcCreditBalance(tx, world.tenant.tenantId, claimId),
  );

const entries = async (claimId: string) =>
  (
    await asTenant(world.tenant.tenantId, (pg) =>
      pg.query<{ type: string; amount_idr: string; source_id: string | null }>(
        `SELECT type, amount_idr::text, source_id::text FROM wfc_credit_entries
          WHERE reservation_id = $1 ORDER BY created_at, id`,
        [claimId],
      ),
    )
  ).rows;

type AttachedVia = "member_qr" | "phone_lookup" | "pwa_session";
type CreatedOrder = { id: string; outletId: string; status: string };

/** A real submitted POS order through the API; `items` are [menu item, quantity]. */
async function newOrder(
  member: Profile | null,
  items: Array<[string, number]>,
  via: AttachedVia = "member_qr",
): Promise<CreatedOrder> {
  const outletId = world.tenant.outletId;
  const created = await world.client
    .post(`/api/outlets/${encodeURIComponent(outletId)}/pos/orders`)
    .set(world.headers)
    .set(originHeader)
    .send({
      idempotencyKey: randomUUID(),
      channel: "pos",
      serviceType: "takeaway",
      items: items.map(([menuItemId, quantity]) => ({
        menuItemId,
        quantity,
        modifierIds: [],
      })),
    });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.data.id as string;
  if (member)
    await asTenant(world.tenant.tenantId, (pg) =>
      pg.query(
        `UPDATE orders
            SET customer_profile_id = $3, customer_attached_via = $4::varchar,
                customer_attached_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [world.tenant.tenantId, ulidToUuid(id), member.id, via],
      ),
    );
  const submitted = await world.client
    .post(
      `/api/outlets/${encodeURIComponent(outletId)}/pos/orders/${id}/submit`,
    )
    .set(world.headers)
    .set(originHeader)
    .send({
      idempotencyKey: randomUUID(),
      expectedStatus: created.body.data.status as string,
    });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
  return { id, outletId, status: submitted.body.data.status as string };
}

const tender = (
  order: CreatedOrder,
  body: Record<string, unknown>,
  key = randomUUID(),
) =>
  world.client
    .post(
      `/api/outlets/${encodeURIComponent(order.outletId)}/pos/orders/${order.id}/tenders`,
    )
    .set(world.headers)
    .set(originHeader)
    .send({ idempotencyKey: key, expectedStatus: order.status, ...body });

const credit = (order: CreatedOrder, key?: ReturnType<typeof randomUUID>) =>
  tender(order, { method: "wfc_credit" }, key);

const errorCodeOf = (body: { error?: { code?: string }; code?: string }) =>
  body.error?.code ?? body.code;

async function tenderRows(order: CreatedOrder) {
  return (
    await asTenant(world.tenant.tenantId, (pg) =>
      pg.query<{ id: string; method: string; status: string; amount: string }>(
        `SELECT id, method, status, amount_idr::text AS amount FROM pos_order_tenders
          WHERE tenant_id = $1 AND order_id = $2 ORDER BY requested_at`,
        [world.tenant.tenantId, ulidToUuid(order.id)],
      ),
    )
  ).rows;
}

/** A refusal wrote nothing: no tender and no redeem row beyond the grant. */
async function expectNothingSpent(
  order: CreatedOrder,
  claimId: string,
  left: number,
) {
  expect(await tenderRows(order)).toHaveLength(0);
  expect(await balance(claimId)).toBe(left);
  expect((await entries(claimId)).filter((e) => e.type !== "grant")).toEqual(
    [],
  );
}

// ---- the tender ---------------------------------------------------------------

describe("wfc_credit tender", () => {
  it("covers food and drink up to the credit; the rest is another tender", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member, { creditIdr: 20_000 });
    const order = await newOrder(member, [[world.kopi, 2]]);

    const response = await credit(order);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const rows = await tenderRows(order);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      method: "wfc_credit",
      status: "captured",
      amount: "20000",
    });
    // Spent whole: nothing left, one redeem keyed by the tender.
    expect(await balance(claim)).toBe(0);
    const ledger = await entries(claim);
    expect(ledger.map((e) => e.type)).toEqual(["grant", "redeem"]);
    expect(ledger[1]).toMatchObject({
      amount_idr: "20000",
      source_id: rows[0]!.id,
    });
    // The order is not paid by the credit alone: the member owes the rest.
    expect(response.body.data.order.status).not.toBe("completed");
  });

  it("never covers more than the food and drink without tax, nor the balance", async () => {
    const member = await seedMember(world.tenant.tenantId);
    // A big credit; the order sells Kopi x2 (Rp50.000) and a Tote Bag (Rp40.000).
    const claim = await seedClaim(member, { creditIdr: 500_000 });
    const order = await newOrder(member, [
      [world.kopi, 2],
      [world.merch, 1],
    ]);
    const response = await credit(order);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const [row] = await tenderRows(order);
    // 50.000 of 90.000 is food and drink; no tax, no service charge in it.
    expect(row!.amount).toBe("50000");
    expect(await balance(claim)).toBe(450_000);
    // A second ask on the same bill finds no room (the cap is per order).
    const again = await credit(order);
    expect(again.status).toBe(409);
    expect(errorCodeOf(again.body)).toBe("WFC_CREDIT_NOTHING_TO_SPEND");
    expect(await balance(claim)).toBe(450_000);
  });

  it("refuses an order with no food or drink, writing nothing", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    const order = await newOrder(member, [[world.merch, 1]]);
    const response = await credit(order);
    expect(response.status).toBe(409);
    expect(errorCodeOf(response.body)).toBe("WFC_CREDIT_NOTHING_TO_SPEND");
    await expectNothingSpent(order, claim, 20_000);
  });

  it.each<[string, ClaimOptions]>([
    ["not checked in yet", { status: "confirmed" }],
    ["a slot that has not begun", { startSec: 600, endSec: 3600 }],
    ["a slot that has ended", { startSec: -3600, endSec: -60 }],
  ])("refuses a claim with %s", async (_label, options) => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member, { ...options, grant: false });
    const order = await newOrder(member, [[world.kopi, 2]]);
    const response = await credit(order);
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(errorCodeOf(response.body)).toBe("WFC_CREDIT_NO_CLAIM");
    expect(await tenderRows(order)).toHaveLength(0);
    expect(await entries(claim)).toEqual([]);
  });

  it("refuses the claim of another member and the claim of another outlet", async () => {
    const mine = await seedMember(world.tenant.tenantId);
    const other = await seedMember(world.tenant.tenantId);
    const theirs = await seedClaim(other);
    const order = await newOrder(mine, [[world.kopi, 2]]);
    const response = await credit(order);
    expect(response.status).toBe(409);
    expect(errorCodeOf(response.body)).toBe("WFC_CREDIT_NO_CLAIM");
    expect(await balance(theirs)).toBe(20_000);

    // Same member, a claim of a second outlet of the tenant.
    const outlet2 = randomUUID();
    await owner.query(
      `INSERT INTO outlets (id, tenant_id, brand_id, legal_entity_id, code, name, address, timezone, opening_hours, status)
       SELECT $1, tenant_id, brand_id, legal_entity_id, $2, 'Outlet dua', 'Jl. Uji 2', timezone, opening_hours, 'active'
         FROM outlets WHERE id = $3`,
      [
        outlet2,
        `WC${randomUUID().slice(0, 6).toUpperCase()}`,
        world.tenant.outletId,
      ],
    );
    const elsewhere = await seedClaim(mine, { outletId: outlet2 });
    const second = await newOrder(mine, [[world.kopi, 2]]);
    const refused = await credit(second);
    expect(refused.status).toBe(409);
    expect(errorCodeOf(refused.body)).toBe("WFC_CREDIT_NO_CLAIM");
    expect(await balance(elsewhere)).toBe(20_000);
  });

  it("refuses a pass whose payment went back through the provider (chargeback)", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member, { creditIdr: 20_000 });
    const [row] = (
      await asTenant(world.tenant.tenantId, (pg) =>
        pg.query<{ link: string }>(
          "SELECT payment_link_id::text AS link FROM wfc_seat_reservations WHERE id = $1",
          [claim],
        ),
      )
    ).rows;
    const intentId = randomUUID();
    await asTenant(world.tenant.tenantId, async (pg) => {
      await pg.query("SET LOCAL session_replication_role = replica");
      await pg.query(
        `INSERT INTO payment_intents
           (id, tenant_id, outlet_id, payment_link_id, reservation_id, method, provider,
            amount_idr, idempotency_key, provider_ref, status, instructions, paid_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'qris', 'doit', 120000, $6, $7, 'paid', '{}'::jsonb, now(), now() + interval '1 day')`,
        [
          intentId,
          world.tenant.tenantId,
          world.tenant.outletId,
          row!.link,
          claim,
          `k-${intentId}`,
          `ref-${intentId}`,
        ],
      );
      await pg.query(
        `INSERT INTO payment_provider_refunds
           (id, tenant_id, outlet_id, payment_intent_id, provider, provider_refund_id,
            provider_payment_ref, amount_idr, source)
         VALUES ($1, $2, $3, $4, 'doit', $5, $6, 120000, 'refund_webhook')`,
        [
          randomUUID(),
          world.tenant.tenantId,
          world.tenant.outletId,
          intentId,
          `PR-${intentId}`,
          `ref-${intentId}`,
        ],
      );
    });
    const order = await newOrder(member, [[world.kopi, 2]]);
    const response = await credit(order);
    expect(response.status).toBe(409);
    expect(errorCodeOf(response.body)).toBe("WFC_CREDIT_NO_CLAIM");
    await expectNothingSpent(order, claim, 20_000);
  });

  it("needs proof the member is present: a typed phone is refused", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    const order = await newOrder(member, [[world.kopi, 2]], "phone_lookup");
    const response = await credit(order);
    expect(response.status).toBe(409);
    expect(errorCodeOf(response.body)).toBe("WFC_CREDIT_NEED_MEMBER_PROOF");
    await expectNothingSpent(order, claim, 20_000);
    // The app session is proof as well.
    const pwa = await newOrder(member, [[world.kopi, 2]], "pwa_session");
    expect((await credit(pwa)).status).toBe(201);
  });

  it("refuses a bill without a member and a training order", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    const anonymous = await newOrder(null, [[world.kopi, 2]]);
    expect((await credit(anonymous)).status).toBe(409);
    const training = await newOrder(member, [[world.kopi, 2]]);
    await markTraining(world.tenant.tenantId, training.id);
    const response = await credit(training);
    expect(response.status).toBe(409);
    expect(errorCodeOf(response.body)).toBe("WFC_CREDIT_TRAINING_REFUSED");
    await expectNothingSpent(training, claim, 20_000);
  });

  it("refuses on an edge process (cloud only)", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    const order = await newOrder(member, [[world.kopi, 2]]);
    process.env.EDGE_MODE = "true";
    try {
      const response = await credit(order);
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(errorCodeOf(response.body)).toBe("WFC_CREDIT_NEEDS_CLOUD");
    } finally {
      delete process.env.EDGE_MODE;
    }
    await expectNothingSpent(order, claim, 20_000);
  });

  it("a retry with the same key is one redeem", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    const order = await newOrder(member, [[world.kopi, 2]]);
    const key = randomUUID();
    const first = await credit(order, key);
    const second = await credit(order, key);
    expect(first.status).toBe(201);
    expect([200, 201]).toContain(second.status);
    expect(await tenderRows(order)).toHaveLength(1);
    expect(
      (await entries(claim)).filter((e) => e.type === "redeem"),
    ).toHaveLength(1);
    expect(await balance(claim)).toBe(0);
  });

  it("answers a guard refusal as a 409, not a server error", () => {
    expect(guardRefusal({ cause: { code: "23514" } })).toMatchObject({
      status: 409,
      code: "WFC_CREDIT_NOTHING_TO_SPEND",
    });
    expect(guardRefusal({ code: "23514" })).not.toBeNull();
    expect(guardRefusal({ cause: { code: "40001" } })).toBeNull();
    expect(guardRefusal(new Error("x"))).toBeNull();
  });

  it("two cashiers at once spend the credit once", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member, { creditIdr: 30_000 });
    const a = await newOrder(member, [[world.kopi, 2]]);
    const b = await newOrder(member, [[world.kopi, 2]]);
    const results = await Promise.all([credit(a), credit(b)]);
    // One wins; the other is refused (409), never a server error.
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const spent = (await entries(claim))
      .filter((e) => e.type === "redeem")
      .reduce((sum, e) => sum + Number(e.amount_idr), 0);
    // Never more than the credit, whatever the interleaving.
    expect(spent).toBeLessThanOrEqual(30_000);
    expect(await balance(claim)).toBe(30_000 - spent);
    expect(await balance(claim)).toBeGreaterThanOrEqual(0);
  });
});

// ---- give back ----------------------------------------------------------------

describe("giving the credit back", () => {
  async function spend(options: ClaimOptions = {}) {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member, options);
    const order = await newOrder(member, [[world.kopi, 2]]);
    expect((await credit(order)).status).toBe(201);
    const [row] = await tenderRows(order);
    return { claim, tenderId: row!.id };
  }

  const restore = (tenderId: string) =>
    withTenant(db, scopedContext(), (tx) =>
      restoreOneWfcCredit(tx, scopedContext(), {
        tenderId,
        outletId: world.tenant.outletId,
        actorUserId: world.cashierId,
        now: new Date(),
      }),
    );

  it("restores once on the claim's business day", async () => {
    const { claim, tenderId } = await spend();
    expect(await balance(claim)).toBe(0);
    expect(await restore(tenderId)).toBe("restored");
    expect(await balance(claim)).toBe(20_000);
    // A second void or a retry gives nothing more back.
    expect(await restore(tenderId)).toBe("none");
    expect(await balance(claim)).toBe(20_000);
    expect(
      (await entries(claim)).filter((e) => e.type === "restore"),
    ).toHaveLength(1);
  });

  it("a finished slot makes the restored credit expire at once, never money", async () => {
    const { claim, tenderId } = await spend({ endSec: 3 });
    await new Promise((resolve) => setTimeout(resolve, 3.5 * SECOND));
    expect(await restore(tenderId)).toBe("expired");
    expect(await balance(claim)).toBe(0);
    expect((await entries(claim)).map((e) => e.type)).toEqual([
      "grant",
      "redeem",
      "restore",
      "expire",
    ]);
  }, 20_000);

  it("reads the business day from the database clock, not the caller's", async () => {
    const { claim, tenderId } = await spend();
    const result = await withTenant(db, scopedContext(), (tx) =>
      restoreOneWfcCredit(tx, scopedContext(), {
        tenderId,
        outletId: world.tenant.outletId,
        actorUserId: world.cashierId,
        now: new Date("2026-01-01T03:00:00Z"),
      }),
    );
    expect(result).toBe("restored");
    expect(await balance(claim)).toBe(20_000);
  });

  it("a void after the sweep already expired the rest still gives an expired result", async () => {
    const { claim, tenderId } = await spend({ creditIdr: 70_000, endSec: 3 });
    expect(await balance(claim)).toBe(20_000);
    await new Promise((resolve) => setTimeout(resolve, 3.5 * SECOND));
    expect(await sweepWfcCredits(scopedContext())).toBeGreaterThanOrEqual(1);
    expect(await balance(claim)).toBe(0);
    expect(await restore(tenderId)).toBe("expired");
    expect(await balance(claim)).toBe(0);
    expect((await entries(claim)).map((e) => e.type)).toEqual([
      "grant",
      "redeem",
      "expire",
      "restore",
      "expire",
    ]);
  }, 20_000);

  it("a later day restores nothing and leaves a Finance follow-up", async () => {
    const { claim, tenderId } = await spend({ businessDate: "2026-01-01" });
    expect(await restore(tenderId)).toBe("finance");
    expect(await balance(claim)).toBe(0);
    expect((await entries(claim)).map((e) => e.type)).toEqual([
      "grant",
      "redeem",
    ]);
    const audit = await owner.query(
      `SELECT 1 FROM audit_logs
        WHERE tenant_id = $1 AND event->>'action' = 'wfc_credit.restore_needs_finance'
          AND event->>'objectId' = $2`,
      [world.tenant.tenantId, claim],
    );
    expect(audit.rowCount).toBe(1);
  });
});

// ---- the ledger ---------------------------------------------------------------

describe("credit after the bill changes", () => {
  it("refuses a void or discount that leaves credit over the food and drink", async () => {
    const member = await seedMember(world.tenant.tenantId);
    await seedClaim(member, { creditIdr: 20_000 });
    const order = await newOrder(member, [
      [world.kopi, 1],
      [world.merch, 1],
    ]);
    expect((await credit(order)).status).toBe(201);
    const check = () =>
      withTenant(db, scopedContext(), (tx) =>
        assertWfcCreditWithinCap(tx, world.tenant.tenantId, order.id),
      );
    // As sold the credit (20 000 of a 25 000 coffee) is within the food and drink.
    await expect(check()).resolves.toBeUndefined();
    // A discount of 20 000 leaves 17 307 for food and drink: under the credit.
    await asTenant(world.tenant.tenantId, (pg) =>
      pg.query(
        "UPDATE orders SET discount_idr = 20000, total_idr = total_idr - 20000 WHERE tenant_id = $1 AND id = $2",
        [world.tenant.tenantId, ulidToUuid(order.id)],
      ),
    );
    await expect(check()).rejects.toMatchObject({
      status: 409,
      code: "WFC_CREDIT_OVER_FNB",
    });
  });
});

describe("a void by route after credit", () => {
  it("refuses to void the food that the credit paid for (409)", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member, { creditIdr: 20_000 });
    const order = await newOrder(member, [
      [world.kopi, 1],
      [world.merch, 1],
    ]);
    expect((await credit(order)).status).toBe(201);
    // A supervisor with a PIN approves the line void.
    const roleId = randomUUID();
    await owner.query(
      `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
       VALUES ($1, $2, 'Supervisor Kredit', false, NULL, $3, false, '["tenant"]')`,
      [
        roleId,
        world.tenant.tenantId,
        JSON.stringify(["order.view", "pos.void.approve"]),
      ],
    );
    const boss = agent(app);
    await signUp(boss, "Supervisor Kredit WFC");
    const bossId = (await boss.get("/api/auth/get-session")).body.user
      .id as string;
    await owner.query(
      `INSERT INTO role_assignments
         (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
       VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 minute', $2)`,
      [world.tenant.tenantId, bossId, roleId],
    );
    await setStaffPin(
      establishTenantContext({
        tenantId: tenantIdSchema.parse(world.tenant.tenantId),
        brandId: null,
        source: "session",
      }),
      bossId,
      { outletId: world.tenant.outletId, userId: bossId },
      { pin: "582914" },
    );
    const [row] = (
      await asTenant(world.tenant.tenantId, (pg) =>
        pg.query<{ id: string }>(
          "SELECT id FROM order_items WHERE tenant_id = $1 AND order_id = $2 AND menu_item_id = $3",
          [world.tenant.tenantId, ulidToUuid(order.id), world.kopi],
        ),
      )
    ).rows;
    const line = { id: uuidToUlid(row!.id) };
    const { override } = await createPosOverride(
      establishTenantContext({
        tenantId: tenantIdSchema.parse(world.tenant.tenantId),
        brandId: null,
        source: "session",
      }),
      userIdSchema.parse(world.cashierId),
      {
        outletId: world.tenant.outletId,
        action: "void",
        valueIdr: 1_000_000,
        reason: "Pelanggan salah pesan",
        objectType: "order_item",
        objectId: line!.id,
        approval: {
          method: "supervisor_pin",
          approverUserId: userIdSchema.parse(bossId),
          pin: "582914",
        },
      } as Parameters<typeof createPosOverride>[2],
      { idempotencyKey: randomUUID() },
    );
    const voided = await world.client
      .post(
        `/api/outlets/${encodeURIComponent(order.outletId)}/pos/orders/${order.id}/items/${line!.id}/void`,
      )
      .set(world.headers)
      .set(originHeader)
      .send({
        idempotencyKey: randomUUID(),
        reason: "wrong_order",
        reasonNote: "Salah pesan item",
        approvedBy: bossId,
        overrideId: override.id,
      });
    expect(voided.status, JSON.stringify(voided.body)).toBe(409);
    expect(errorCodeOf(voided.body)).toBe("WFC_CREDIT_OVER_FNB");
    // Nothing changed: the line is live and the credit stays spent.
    expect(await balance(claim)).toBe(0);
    const live = await asTenant(world.tenant.tenantId, (pg) =>
      pg.query(
        "SELECT 1 FROM order_items WHERE id = $1 AND status <> 'voided'",
        [row!.id],
      ),
    );
    expect(live.rows).toHaveLength(1);
  });
});

/** A completed POS sale paid with credit (20 000 by default) and the rest in cash. */
async function creditAndCashSale(creditIdr = 20_000, creditOnly = false) {
  const member = await seedMember(world.tenant.tenantId);
  const claim = await seedClaim(member, { creditIdr });
  const order = await newOrder(member, [[world.kopi, 2]]);
  const paidWithCredit = await credit(order);
  expect(paidWithCredit.status).toBe(201);
  const cash = await world.client
    .post(
      `/api/outlets/${encodeURIComponent(order.outletId)}/pos/orders/${order.id}/tenders`,
    )
    .set(world.headers)
    .set(originHeader)
    .set(
      DEVICE_TOKEN_HEADER,
      signDeviceToken({
        version: 1,
        issuedAt: Math.floor(Date.now() / 1000),
        tenantId: world.tenant.tenantId,
        brandId: null,
        deviceId: DEVICE_ID,
      }),
    )
    .send({
      idempotencyKey: randomUUID(),
      expectedStatus: paidWithCredit.body.data.order.status as string,
      method: "cash",
      receivedIdr: 60_000,
    });
  expect(cash.status, JSON.stringify(cash.body)).toBe(201);
  // Credit only: the cash tender is relabelled before the bill is final.
  if (creditOnly)
    await owner.query(
      `UPDATE pos_order_tenders SET method = 'wfc_credit', received_idr = NULL, change_idr = NULL
        WHERE tenant_id = $1 AND order_id = $2 AND method = 'cash'`,
      [world.tenant.tenantId, ulidToUuid(order.id)],
    );
  const completed = await world.client
    .post(
      `/api/outlets/${encodeURIComponent(order.outletId)}/pos/orders/${order.id}/complete`,
    )
    .set(world.headers)
    .set(originHeader)
    .send({
      idempotencyKey: randomUUID(),
      expectedStatus: cash.body.data.order.status as string,
    });
  expect(completed.status, JSON.stringify(completed.body)).toBe(200);
  return { claim, order, member };
}

/** A completed sale paid 35 000 with credit and 20 000 in cash (bill 55 000). */
const creditAndTwentyThousandCash = () => creditAndCashSale(35_000);

let refundSupervisor: { userId: string } | null = null;

/** A supervisor with a PIN who may approve refunds (created once). */
async function supervisorForRefunds() {
  if (refundSupervisor) return refundSupervisor;
  const roleId = randomUUID();
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, mfa_required, allowed_scope_types)
     VALUES ($1, $2, 'Supervisor Refund Kredit', true, 'supervisor', $3, false, '["tenant"]')`,
    [
      roleId,
      world.tenant.tenantId,
      JSON.stringify(["order.view", "pos.void.approve", "pos.refund.approve"]),
    ],
  );
  const boss = agent(app);
  await signUp(boss, "Supervisor Refund Kredit");
  const userId = (await boss.get("/api/auth/get-session")).body.user
    .id as string;
  await owner.query(
    `INSERT INTO role_assignments
       (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 minute', $2)`,
    [world.tenant.tenantId, userId, roleId],
  );
  await setStaffPin(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(world.tenant.tenantId),
      brandId: null,
      source: "session",
    }),
    userId,
    { outletId: world.tenant.outletId, userId },
    { pin: "582914" },
  );
  refundSupervisor = { userId };
  return refundSupervisor;
}

/** A cashier refund by amount, approved by the supervisor's PIN. */
async function refundBy(
  order: CreatedOrder,
  amountIdr: number,
  key: string = randomUUID(),
  items?: { itemId: string; quantity: number }[],
) {
  const boss = await supervisorForRefunds();
  const { override } = await createPosOverride(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(world.tenant.tenantId),
      brandId: null,
      source: "session",
    }),
    userIdSchema.parse(world.cashierId),
    {
      outletId: order.outletId,
      action: "refund",
      valueIdr: amountIdr,
      reason: "Pelanggan salah pesan",
      objectType: "order",
      objectId: order.id,
      approval: {
        method: "supervisor_pin",
        approverUserId: userIdSchema.parse(boss.userId),
        pin: "582914",
      },
    } as Parameters<typeof createPosOverride>[2],
    { idempotencyKey: randomUUID() },
  );
  return refundPosOrder(
    scopedContext(),
    {
      userId: userIdSchema.parse(world.cashierId),
      deviceId: DEVICE_ID as never,
      expectedVersion: null,
    },
    outletIdSchema.parse(order.outletId),
    order.id,
    {
      idempotencyKey: key,
      amountIdr,
      ...(items ? { items } : {}),
      reason: "customer_cancelled",
      reasonNote: "Refund atas penjualan berkredit",
      approvedBy: boss.userId,
      overrideId: override.id,
    } as Parameters<typeof refundPosOrder>[4],
  ).then(
    (refund) => ({ refund, error: null }),
    (error: unknown) => ({
      refund: null,
      error: error as { status?: number; code?: string },
    }),
  );
}

async function refundEvents(order: CreatedOrder) {
  return (
    await owner.query<{ payload: Record<string, number> }>(
      `SELECT event->'payload' AS payload FROM domain_event_outbox
        WHERE tenant_id = $1 AND event->>'name' = 'order.refunded'
          AND event->'payload'->>'orderId' = $2`,
      [world.tenant.tenantId, order.id],
    )
  ).rows.map((row) => row.payload);
}

describe("refund of a sale paid with credit", () => {
  it("refunds up to the cash part and never pays the credit back", async () => {
    const { claim, order } = await creditAndTwentyThousandCash();
    const over = await refundBy(order, 20_001);
    expect(over.error?.code).toBe("REFUND_WFC_CREDIT_UNSUPPORTED");
    expect(over.error?.status).toBe(409);
    expect(await refundEvents(order)).toHaveLength(0);

    const exact = await refundBy(order, 20_000);
    expect(exact.error, JSON.stringify(exact.error)).toBeNull();
    expect(exact.refund?.amountIdr).toBe(20_000);
    // The credit stays spent; the event carries cash only, balanced.
    expect(await balance(claim)).toBe(0);
    const events = await refundEvents(order);
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.refundCashIdr).toBe(20_000);
    expect(event.refundWfcCreditIdr).toBe(0);
    expect(
      event.grossSalesIdr! -
        event.discountIdr! +
        event.serviceChargeIdr! +
        event.pbjtIdr!,
    ).toBe(20_000);
    // Nothing is left to refund.
    const more = await refundBy(order, 1);
    expect(more.error?.code).toBe("REFUND_WFC_CREDIT_UNSUPPORTED");
  });

  it("holds two refunds together to the cash part", async () => {
    const { order } = await creditAndTwentyThousandCash();
    expect((await refundBy(order, 10_000)).error).toBeNull();
    const second = await refundBy(order, 10_001);
    expect(second.error?.code).toBe("REFUND_WFC_CREDIT_UNSUPPORTED");
    expect(second.error?.status).toBe(409);
    expect((await refundBy(order, 10_000)).error).toBeNull();
    expect(
      (await refundEvents(order)).reduce(
        (sum, event) => sum + event.refundCashIdr!,
        0,
      ),
    ).toBe(20_000);
  });

  it("replaying the same refund key does not refund twice", async () => {
    const { order } = await creditAndTwentyThousandCash();
    const key = randomUUID();
    const first = await refundBy(order, 20_000, key);
    expect(first.error).toBeNull();
    const replay = await refundBy(order, 20_000, key);
    expect(replay.error?.code).not.toBe("REFUND_WFC_CREDIT_UNSUPPORTED");
    expect(await refundEvents(order)).toHaveLength(1);
  });

  it("refuses a sale paid with credit only", async () => {
    const { claim, order } = await creditAndCashSale(20_000, true);
    const refund = await refundBy(order, 10_000);
    expect(refund.error?.code).toBe("REFUND_WFC_CREDIT_UNSUPPORTED");
    expect(refund.error?.status).toBe(409);
    expect(await balance(claim)).toBe(0);
  });
});

describe("credit is not money the guest paid", () => {
  const cashPaid = async (order: CreatedOrder) => {
    const result = await asTenant(world.tenant.tenantId, (pg) =>
      pg.query<{ amount: string }>(
        `SELECT coalesce(sum(amount_idr), 0)::text AS amount FROM pos_order_tenders
          WHERE tenant_id = $1 AND order_id = $2 AND status = 'captured'
            AND method <> 'wfc_credit'`,
        [world.tenant.tenantId, ulidToUuid(order.id)],
      ),
    );
    return Number(result.rows[0]!.amount);
  };

  it("leaves the credit out of what the voucher and ORD-09 caps read", async () => {
    const { order } = await creditAndCashSale();
    const cash = await cashPaid(order);
    expect(cash).toBeGreaterThan(0);
    const given = await withTenant(db, scopedContext(), (tx) =>
      orderGivenOf(tx, scopedContext().tenant.tenantId, order.id),
    );
    expect(given.paidIdr).toBe(cash);
  });

  it("limits a manual refund to the cash part", async () => {
    const { order } = await creditAndCashSale();
    const cash = await cashPaid(order);
    expect(cash).toBe(35_000);
    // The whole coffee line (50 000 + tax = 55 000) is more than the guest paid
    // in cash: refused, so the credit never turns into money.
    await expect(
      withTenant(db, scopedContext(), (tx) =>
        manualRefundAmountIdr(tx, scopedContext(), order.id, {
          lineTotalIdr: 50_000,
          voided: false,
        }),
      ),
    ).rejects.toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    // A part within the cash is paid as priced.
    const part = await withTenant(db, scopedContext(), (tx) =>
      manualRefundAmountIdr(tx, scopedContext(), order.id, {
        lineTotalIdr: 20_000,
        voided: false,
      }),
    );
    expect(part).toBe(22_000);
  });
});

describe("credit ledger guard", () => {
  const insert = (
    claimId: string,
    type: string,
    amount: number,
    sourceId: string | null = null,
  ) =>
    asTenant(world.tenant.tenantId, (pg) =>
      pg.query(
        `INSERT INTO wfc_credit_entries (tenant_id, outlet_id, reservation_id, customer_profile_id, type, amount_idr, source_id)
         SELECT tenant_id, outlet_id, id, customer_profile_id, $2, $3, $4
           FROM wfc_seat_reservations WHERE id = $1`,
        [claimId, type, amount, sourceId],
      ),
    );

  it("the grant is once, as sold, and only for a checked-in claim", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    await expect(insert(claim, "grant", 20_000)).rejects.toThrow();
    const wrong = await seedClaim(member, { grant: false, startSec: -600 });
    await expect(insert(wrong, "grant", 99_999)).rejects.toThrow();
    const pending = await seedClaim(member, {
      status: "confirmed",
      grant: false,
    });
    await expect(insert(pending, "grant", 20_000)).rejects.toThrow();
    expect(await entries(claim)).toHaveLength(1);
  });

  it("a redeem cannot pass the balance; a restore must match its redeem", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    await expect(
      insert(claim, "redeem", 20_001, randomUUID()),
    ).rejects.toThrow();
    const tenderId = randomUUID();
    await insert(claim, "redeem", 5_000, tenderId);
    await expect(
      insert(claim, "redeem", 15_001, randomUUID()),
    ).rejects.toThrow();
    await expect(insert(claim, "restore", 4_000, tenderId)).rejects.toThrow();
    await expect(
      insert(claim, "restore", 5_000, randomUUID()),
    ).rejects.toThrow();
    await insert(claim, "restore", 5_000, tenderId);
    // One restore per tender.
    await expect(insert(claim, "restore", 5_000, tenderId)).rejects.toThrow();
    expect(await balance(claim)).toBe(20_000);
  });

  it("the same tender redeems once", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    const tenderId = randomUUID();
    await insert(claim, "redeem", 1_000, tenderId);
    await expect(insert(claim, "redeem", 1_000, tenderId)).rejects.toThrow();
  });

  it("expires only from the slot's end, all of the balance, once", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member, { endSec: 2 });
    await expect(insert(claim, "expire", 20_000)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 2.5 * SECOND));
    await expect(insert(claim, "expire", 19_999)).rejects.toThrow();
    // A redeem after the end is refused too.
    await expect(
      insert(claim, "redeem", 1_000, randomUUID()),
    ).rejects.toThrow();
    const swept = await withTenant(db, scopedContext(), (tx) =>
      expireDueWfcCredits(tx, scopedContext()),
    );
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await balance(claim)).toBe(0);
    expect((await entries(claim)).map((e) => e.type)).toEqual([
      "grant",
      "expire",
    ]);
    await expect(insert(claim, "expire", 1)).rejects.toThrow();
  }, 20_000);

  it("the sweep expires an ended slot's credit once, leaves a running slot, and does nothing on an edge process", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const ended = await seedClaim(member, { endSec: 2 });
    const running = await seedClaim(member, { endSec: 3_600 });
    process.env.EDGE_MODE = "true";
    try {
      expect(await sweepWfcCredits(scopedContext())).toBe(0);
    } finally {
      delete process.env.EDGE_MODE;
    }
    await new Promise((resolve) => setTimeout(resolve, 2.5 * SECOND));
    expect(await sweepWfcCredits(scopedContext())).toBeGreaterThanOrEqual(1);
    expect(await balance(ended)).toBe(0);
    expect((await entries(ended)).map((e) => e.type)).toEqual([
      "grant",
      "expire",
    ]);
    expect(await balance(running)).toBe(20_000);
    // Repeating changes nothing.
    await sweepWfcCredits(scopedContext());
    expect((await entries(ended)).map((e) => e.type)).toEqual([
      "grant",
      "expire",
    ]);
    expect((await entries(running)).map((e) => e.type)).toEqual(["grant"]);
  }, 20_000);

  it("the sweep looks back 14 days only, so the scan stays bounded", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const old = await seedClaim(member, {
      startSec: -20 * 86_400,
      endSec: -15 * 86_400,
    });
    const recent = await seedClaim(member, {
      startSec: -2 * 86_400,
      endSec: -86_400,
    });
    expect(await sweepWfcCredits(scopedContext())).toBeGreaterThanOrEqual(1);
    expect(await balance(recent)).toBe(0);
    expect(await balance(old)).toBe(20_000);
  });

  it("is append-only", async () => {
    const member = await seedMember(world.tenant.tenantId);
    const claim = await seedClaim(member);
    await expect(
      asTenant(world.tenant.tenantId, (pg) =>
        pg.query(
          "UPDATE wfc_credit_entries SET amount_idr = 1 WHERE reservation_id = $1",
          [claim],
        ),
      ),
    ).rejects.toThrow();
    await expect(
      asTenant(world.tenant.tenantId, (pg) =>
        pg.query("DELETE FROM wfc_credit_entries WHERE reservation_id = $1", [
          claim,
        ]),
      ),
    ).rejects.toThrow();
    expect(await balance(claim)).toBe(20_000);
  });
});

// ---- the books ----------------------------------------------------------------

describe("order.paid and the journal", () => {
  const base = {
    orderId: "01HZ0000000000000000000001",
    outletId: "0b1f6f0e-8a48-4c0a-b8b2-5a4f0f2f3a11",
    businessDate: "2026-12-02",
    channel: "pos" as const,
    serviceType: "takeaway" as const,
    grossSalesIdr: 50_000,
    discountIdr: 0,
    serviceChargeIdr: 0,
    pbjtIdr: 5_000,
    roundingIdr: 0,
    totalIdr: 55_000,
    paidCashIdr: 35_000,
    paidGatewayIdr: 0,
    paidEdcIdr: 0,
    paidPointsIdr: 0,
    shiftId: null,
    cashierId: null,
    deviceId: null,
    paidAt: "2026-12-02T03:00:00.000Z",
  };

  it("carries the credit as its own bucket that must match the tenders", () => {
    const ok = orderPaidPayloadSchema.safeParse({
      ...base,
      paidWfcCreditIdr: 20_000,
      tenders: [
        { method: "cash", amountIdr: 35_000 },
        { method: "wfc_credit", amountIdr: 20_000 },
      ],
    });
    expect(ok.success, JSON.stringify(ok)).toBe(true);
    const lying = orderPaidPayloadSchema.safeParse({
      ...base,
      paidCashIdr: 55_000,
      paidWfcCreditIdr: 0,
      tenders: [
        { method: "cash", amountIdr: 35_000 },
        { method: "wfc_credit", amountIdr: 20_000 },
      ],
    });
    expect(lying.success).toBe(false);
    // An older event without the field is zero.
    const legacy = orderPaidPayloadSchema.parse({
      ...base,
      paidCashIdr: 55_000,
      tenders: [{ method: "cash", amountIdr: 55_000 }],
    });
    expect(legacy.paidWfcCreditIdr).toBe(0);
  });

  it("earns no points from the credit part (end to end)", async () => {
    const loyalty = await createLoyaltyWorld();
    await seedProgram(loyalty.tenantId, { earnSpendIdr: 1_000 });
    const member = await seedMember(loyalty.tenantId);
    const orderUlid = await seedOrder(loyalty.tenantId, {
      outletId: loyalty.outletA,
      channel: "pos",
      profileId: member.id,
      grossSalesIdr: 100_000,
    });
    const event = orderPaidEvent(loyalty, {
      orderUlid,
      outletId: loyalty.outletA,
      channel: "pos",
      grossSalesIdr: 100_000,
    });
    await deliver(loyalty, {
      ...event,
      payload: {
        ...event.payload,
        paidCashIdr: 60_000,
        paidWfcCreditIdr: 40_000,
        tenders: [
          { method: "cash", amountIdr: 60_000 },
          { method: "wfc_credit", amountIdr: 40_000 },
        ],
      },
    });
    // 100 000 sold, 40 000 of it paid with credit: 60 points, not 100.
    expect(await balanceOf(loyalty.tenantId, member.id)).toBe(60);
  });

  it("posts a balanced journal for a credit order, with the same tax as a cash order", () => {
    const rule = resolvePostingRule(defaultPostingRules, {
      eventName: "order.paid",
    });
    const map = new Map(
      rule.lines.map((line, index) => [
        line.role,
        `0190a000-0000-7000-8000-${String(index).padStart(12, "0")}`,
      ]),
    );
    const journal = (payload: Record<string, number>) => {
      const amounts = Object.fromEntries(
        postingRuleAmountKeys(rule).map((key) => [key, payload[key] ?? 0]),
      );
      return buildJournalLinesFromRule(rule, amounts as never, map as never, {
        outletId: null,
      });
    };
    const common = {
      grossSalesIdr: 50_000,
      discountIdr: 0,
      serviceChargeIdr: 0,
      pbjtIdr: 5_000,
      roundingIdr: 0,
      totalIdr: 55_000,
    };
    const cashOrder = journal({ ...common, paidCashIdr: 55_000 });
    const creditOrder = journal({
      ...common,
      paidCashIdr: 35_000,
      paidWfcCreditIdr: 20_000,
    });
    const sum = (lines: typeof cashOrder, key: "debitIdr" | "creditIdr") =>
      lines.reduce((total, line) => total + Number(line[key] ?? 0), 0);
    for (const lines of [cashOrder, creditOrder])
      expect(sum(lines, "debitIdr")).toBe(sum(lines, "creditIdr"));
    // Revenue and tax lines are the same whatever the tender mix.
    const taxAndSales = (lines: typeof cashOrder) =>
      lines
        .filter((line) => Number(line.creditIdr ?? 0) > 0)
        .map((line) => [line.accountId, Number(line.creditIdr)])
        .sort();
    expect(taxAndSales(creditOrder)).toEqual(taxAndSales(cashOrder));
    expect(sum(creditOrder, "debitIdr")).toBe(55_000);
  });

  it("debits customer_deposit for the credit and credits it back on refund", () => {
    const find = (key: string) =>
      defaultPostingRules.find((rule) => rule.key === key)!;
    for (const key of ["order.paid", "order.paid#tax_split"])
      expect(find(key).lines).toContainEqual({
        role: "customer_deposit",
        side: "debit",
        amount: "paidWfcCreditIdr",
      });
    for (const key of ["order.refunded", "order.refunded#tax_split"])
      expect(find(key).lines).toContainEqual({
        role: "customer_deposit",
        side: "credit",
        amount: "refundWfcCreditIdr",
      });
  });
});

// ---- legend-5t35t: a credit sale refunded together with other money ------------
//
// The credit is never paid back as money (zmtrl.22). These tests put the credit
// next to the other things a bill can hold (a DP, a promo, money the provider
// already returned) and post the real events to the books. Whatever the mix, the
// guest never gets more than the non-credit money paid in, and the credit
// stays spent.

const PROMO_CODE = `WFC${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;

function deviceHeaders() {
  return {
    [DEVICE_TOKEN_HEADER]: signDeviceToken({
      version: 1,
      issuedAt: Math.floor(Date.now() / 1000),
      tenantId: world.tenant.tenantId,
      brandId: null,
      deviceId: DEVICE_ID,
    }),
  };
}

const depositTenant = (): DepositFixtureTenant => ({
  tenantId: world.tenant.tenantId,
  legalEntityId: world.tenant.legalEntityId,
  outletId: world.tenant.outletId,
  userId: world.cashierId,
  scope: scopedContext,
});

const sha = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

async function seedPromo(kopiId: string) {
  await asTenant(world.tenant.tenantId, (pg) =>
    pg.query(
      `INSERT INTO promotions
         (id, tenant_id, name, description, status, code_hash, voucher_required, starts_at, ends_at,
          conditions, benefit, stack_group, stackable, priority, quota_total, quota_per_customer,
          budget_idr)
       VALUES ($1, $2, 'Promo kredit WFC', '', 'active', $3, true, now() - interval '1 hour', NULL,
               $4, $5, $6, true, 0, NULL, NULL, 1000000)`,
      [
        randomUUID(),
        world.tenant.tenantId,
        sha(PROMO_CODE),
        JSON.stringify([
          { kind: "item_quantity", menuItemIds: [kopiId], minQuantity: 1 },
        ]),
        JSON.stringify({ kind: "nominal_off", amountIdr: 20_000 }),
        `g${randomUUID().slice(0, 8)}`,
      ],
    ),
  );
}

type MixedSale = {
  claim: string;
  order: CreatedOrder;
  totalIdr: number;
  creditIdr: number;
  cashIdr: number;
  depositIdr: number;
};

/**
 * A real completed sale of two coffees paid with credit, an optional DP and
 * the rest in cash; with `promo` Rp20.000 off by a promotion code.
 */
async function mixedSale(options: {
  creditIdr: number;
  depositIdr?: number;
  promo?: boolean;
}): Promise<MixedSale> {
  const member = await seedMember(world.tenant.tenantId);
  const claim = await seedClaim(member, { creditIdr: options.creditIdr });
  const order = await newOrder(member, [[world.kopi, 2]]);
  const depositIdr = options.depositIdr ?? 0;
  if (depositIdr > 0)
    await turnIntoDepositOrder(depositTenant(), order.id, depositIdr);
  const base = `/api/outlets/${encodeURIComponent(order.outletId)}/pos/orders/${order.id}`;
  if (options.promo) {
    const promo = await world.client
      .post(`${base}/discounts`)
      .set(world.headers)
      .set(originHeader)
      .set(deviceHeaders())
      .send({
        idempotencyKey: randomUUID(),
        source: "promo",
        kind: "amount",
        promoCode: PROMO_CODE,
        reason: "promo_engine",
      });
    expect(promo.status, JSON.stringify(promo.body)).toBeLessThan(300);
  }
  const read = await world.client
    .get(base)
    .set(world.headers)
    .set(originHeader);
  expect(read.status, JSON.stringify(read.body)).toBe(200);
  const totalIdr = read.body.data.totalIdr as number;
  const paidWithCredit = await credit(order);
  expect(paidWithCredit.status, JSON.stringify(paidWithCredit.body)).toBe(201);
  const creditTender = (await tenderRows(order)).find(
    (row) => row.method === "wfc_credit",
  )!;
  const creditIdr = Number(creditTender.amount);
  const cashIdr = totalIdr - depositIdr - creditIdr;
  const cash = await world.client
    .post(`${base}/tenders`)
    .set(world.headers)
    .set(originHeader)
    .set(deviceHeaders())
    .send({
      idempotencyKey: randomUUID(),
      expectedStatus: paidWithCredit.body.data.order.status as string,
      method: "cash",
      receivedIdr: cashIdr + 10_000,
    });
  expect(cash.status, JSON.stringify(cash.body)).toBe(201);
  const completed = await world.client
    .post(`${base}/complete`)
    .set(world.headers)
    .set(originHeader)
    .send({
      idempotencyKey: randomUUID(),
      expectedStatus: cash.body.data.order.status as string,
    });
  expect(completed.status, JSON.stringify(completed.body)).toBe(200);
  return { claim, order, totalIdr, creditIdr, cashIdr, depositIdr };
}

/** The coffee line of the order, refunded by quantity (a DP refund names items). */
const coffeeLines = async (order: CreatedOrder, quantity = 1) => [
  {
    itemId: uuidToUlid(
      (
        await asTenant(world.tenant.tenantId, (pg) =>
          pg.query<{ id: string }>(
            "SELECT id FROM order_items WHERE tenant_id = $1 AND order_id = $2",
            [world.tenant.tenantId, ulidToUuid(order.id)],
          ),
        )
      ).rows[0]!.id,
    ),
    quantity,
  },
];

const refundedMoney = async (order: CreatedOrder) =>
  (
    await asTenant(world.tenant.tenantId, (pg) =>
      pg.query<{ cash: string; dp: string }>(
        `SELECT
           (SELECT coalesce(sum(amount_idr), 0) FROM pos_order_refunds
             WHERE tenant_id = $1 AND order_id = $2)::text AS cash,
           (SELECT coalesce(sum(amount_idr), 0) FROM pos_deposit_refunds
             WHERE tenant_id = $1 AND order_id = $2)::text AS dp`,
        [world.tenant.tenantId, ulidToUuid(order.id)],
      ),
    )
  ).rows.map((row) => ({ cash: Number(row.cash), dp: Number(row.dp) }))[0]!;

/** Journal lines of an entry, summed per account role. */
async function journalByRole(entryId: string) {
  const { rows } = await owner.query<{
    role: string;
    debit: string;
    credit: string;
  }>(
    `SELECT m.role, sum(l.debit_idr)::text AS debit, sum(l.credit_idr)::text AS credit
       FROM journal_lines l
       JOIN account_mappings m ON m.tenant_id = l.tenant_id AND m.account_id = l.account_id
      WHERE l.tenant_id = $1 AND l.entry_id = $2
      GROUP BY m.role`,
    [world.tenant.tenantId, entryId],
  );
  return Object.fromEntries(
    rows.map((row) => [
      row.role,
      { debit: Number(row.debit), credit: Number(row.credit) },
    ]),
  ) as Record<string, { debit: number; credit: number }>;
}

/** Posts the real outbox events of the order, oldest first, to the books. */
async function postOrderEvents(order: CreatedOrder, names: string[]) {
  const { rows } = await owner.query<{ event: unknown }>(
    `SELECT event FROM domain_event_outbox
      WHERE tenant_id = $1 AND event->>'name' = ANY($2)
        AND event->'payload'->>'orderId' = $3
      ORDER BY (event->>'occurredAt')::timestamptz, event->>'name'`,
    [world.tenant.tenantId, names, order.id],
  );
  const entries: { name: string; entryId: string }[] = [];
  for (const row of rows) {
    const event = eventEnvelopeSchema.parse(row.event);
    const result = await withTenant(db, scopedContext(), (tx) =>
      deliverAutoJournalEvent(scopedContext(), event, tx, new Date()),
    );
    expect(result.status, JSON.stringify(result)).toBe("posted");
    if (result.status === "posted")
      entries.push({ name: event.name, entryId: result.journalEntryId });
  }
  return entries;
}

describe("legend-5t35t refund of a credit sale with other money on the bill", () => {
  beforeAll(async () => {
    await enableAccounting(depositTenant());
    setPosOrderPromoPort(orderPromoPort);
    await seedPromo(world.kopi);
  });
  afterAll(() => setPosOrderPromoPort(null));

  it("a DP and credit: the guest gets the cash and the DP back, never the credit", async () => {
    const sale = await mixedSale({ creditIdr: 20_000, depositIdr: 10_000 });
    expect(sale.totalIdr).toBe(55_000);
    expect([sale.creditIdr, sale.cashIdr]).toEqual([20_000, 25_000]);
    const lines = await coffeeLines(sale.order, 2);
    const outcome = await refundBy(sale.order, 35_001, randomUUID(), lines);
    expect(outcome.refund).toBeNull();
    expect(outcome.error?.status).toBeGreaterThanOrEqual(400);
    expect(await refundedMoney(sale.order)).toEqual({ cash: 0, dp: 0 });
    const whole = await refundBy(sale.order, 35_000, randomUUID(), lines);
    expect(whole.error, JSON.stringify(whole.error)).toBeNull();
    // Cash 25.000 from the tender, 10.000 through the DP's original intent.
    expect(await refundedMoney(sale.order)).toEqual({
      cash: 25_000,
      dp: 10_000,
    });
    expect(await balance(sale.claim)).toBe(0);
    const more = await refundBy(sale.order, 1, randomUUID(), lines);
    expect(more.refund).toBeNull();
    expect(more.error?.status).toBeGreaterThanOrEqual(400);
    expect(await refundedMoney(sale.order)).toEqual({
      cash: 25_000,
      dp: 10_000,
    });
    const [refundEvent] = await refundEvents(sale.order);
    expect(refundEvent).toMatchObject({
      refundCashIdr: 25_000,
      refundWfcCreditIdr: 0,
    });
  });

  it("a promo and credit: the refund never pays more than the cash paid, and the credit stays spent", async () => {
    const sale = await mixedSale({ creditIdr: 20_000, promo: true });
    // 2 coffees 50.000 - promo 20.000 + PBJT 10% = 33.000; 20.000 credit, 13.000 cash.
    expect([sale.totalIdr, sale.creditIdr, sale.cashIdr]).toEqual([
      33_000, 20_000, 13_000,
    ]);
    const over = await refundBy(sale.order, 13_001);
    expect(over.refund).toBeNull();
    expect(over.error?.status).toBeGreaterThanOrEqual(400);
    expect(await refundedMoney(sale.order)).toEqual({ cash: 0, dp: 0 });
    const outcome = await refundBy(sale.order, 13_000);
    const refunded = await refundedMoney(sale.order);
    // Whatever the promo rule answers, no more than the cash goes out.
    expect(refunded.cash).toBeLessThanOrEqual(13_000);
    expect(refunded.dp).toBe(0);
    if (outcome.error === null) expect(refunded.cash).toBe(13_000);
    expect(await balance(sale.claim)).toBe(0);
    const again = await refundBy(sale.order, 13_000);
    expect(again.refund).toBeNull();
    expect((await refundedMoney(sale.order)).cash).toBeLessThanOrEqual(13_000);
  });

  it("money the provider already returned is not the credit: a different 409/422 code, and the credit cap still holds", async () => {
    const sale = await mixedSale({ creditIdr: 35_000 });
    expect([sale.creditIdr, sale.cashIdr]).toEqual([35_000, 20_000]);
    await payViaProviderAndProviderRefund(
      depositTenant(),
      sale.order.id,
      15_000,
      sale.cashIdr,
    );
    // 5.000 of the QRIS is left. Above it the answer is "no more to refund",
    // not "the credit cannot be refunded".
    const over = await refundBy(sale.order, 5_001);
    expect(over.refund).toBeNull();
    expect(over.error?.code).toBe("REFUND_EXCEEDS_PAID");
    expect(over.error?.code).not.toBe("REFUND_WFC_CREDIT_UNSUPPORTED");
    expect(await refundedMoney(sale.order)).toEqual({ cash: 0, dp: 0 });
    // Above everything the cash tender took in, the credit is the reason.
    const beyond = await refundBy(sale.order, 20_001);
    expect(beyond.refund).toBeNull();
    expect(beyond.error?.code).toBe("REFUND_WFC_CREDIT_UNSUPPORTED");
    const ok = await refundBy(sale.order, 5_000);
    expect(ok.error, JSON.stringify(ok.error)).toBeNull();
    expect((await refundedMoney(sale.order)).cash).toBe(5_000);
    const none = await refundBy(sale.order, 1);
    expect(none.error?.code).toBe("REFUND_EXCEEDS_PAID");
    expect(await balance(sale.claim)).toBe(0);
  });

  it("the provider returned all the cash: nothing more goes out and the answer is not the credit's", async () => {
    const sale = await mixedSale({ creditIdr: 35_000 });
    await payViaProviderAndProviderRefund(
      depositTenant(),
      sale.order.id,
      sale.cashIdr,
      sale.cashIdr,
    );
    const outcome = await refundBy(sale.order, 1);
    expect(outcome.refund).toBeNull();
    expect(outcome.error?.code).toBe("REFUND_EXCEEDS_PAID");
    expect(await refundedMoney(sale.order)).toEqual({ cash: 0, dp: 0 });
  });

  it("posts the sale and its cash refund to the books: balanced, the credit leg is not paid back", async () => {
    const sale = await mixedSale({ creditIdr: 35_000 });
    const refunded = await refundBy(sale.order, 20_000);
    expect(refunded.error, JSON.stringify(refunded.error)).toBeNull();
    const posted = await postOrderEvents(sale.order, [
      "order.paid",
      "order.refunded",
    ]);
    expect(posted.map((entry) => entry.name)).toEqual([
      "order.paid",
      "order.refunded",
    ]);
    const total = (lines: Awaited<ReturnType<typeof journalByRole>>) =>
      Object.values(lines).reduce(
        (sum, line) => ({
          debit: sum.debit + line.debit,
          credit: sum.credit + line.credit,
        }),
        { debit: 0, credit: 0 },
      );
    const paidLines = await journalByRole(posted[0]!.entryId);
    const refundLines = await journalByRole(posted[1]!.entryId);
    for (const lines of [paidLines, refundLines])
      expect(total(lines).debit).toBe(total(lines).credit);
    // The sale: the credit is a debit of customer_deposit, the cash of the till.
    expect(paidLines.customer_deposit?.debit).toBe(35_000);
    expect(paidLines.cash_on_hand?.debit).toBe(20_000);
    // The refund pays 20.000 cash out and gives no credit back.
    expect(refundLines.cash_on_hand?.credit).toBe(20_000);
    expect(refundLines.customer_deposit?.credit ?? 0).toBe(0);
    // Net of both: the credit is spent, the cash is back with the guest.
    const net = (role: string) =>
      (paidLines[role]?.debit ?? 0) -
      (paidLines[role]?.credit ?? 0) +
      (refundLines[role]?.debit ?? 0) -
      (refundLines[role]?.credit ?? 0);
    expect(net("customer_deposit")).toBe(35_000);
    expect(net("cash_on_hand")).toBe(0);
  });
});
