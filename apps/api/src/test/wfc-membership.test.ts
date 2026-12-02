// Brief 1270 card W4 (decision 28 §3, brief 1274): the monthly WFC pass
// against PostgreSQL with the restricted app role (RLS forced). Only the
// payment gateway is a double; links, codes, confirmations and refund requests
// are the real WS-05 rows.
//
// Money rules proved here ("jangan sampai rugi"): the price is the product's
// own (seat fee + credit x visits, never a daily price times the days); a pass
// is active only after a full, on-time payment through its own link, proven by
// the database guard; a late payment is refunded once and never more than was
// paid; periods of one member never overlap, even when renewed twice at once;
// visits stay off-peak, one a day and within the pass's visits even when
// booked at once, and move no money (the credit is data only).
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { outletIdSchema } from "@starter/shared/core";
import type { WifiPolicy } from "@starter/shared/facility";
import { env } from "../config/env.ts";
import {
  memberTenantContext,
  withMemberScope,
  type MemberScope,
} from "../db/member-scope.ts";
import {
  setPaymentGateway,
  type GatewayIntent,
  type GatewayIntentRequest,
  type PaymentGatewayPort,
} from "../services/payment-gateway.ts";
import { eq } from "drizzle-orm";
import { db } from "../db/index.ts";
import { paymentIntents } from "../db/schema/payment.ts";
import { withTenant } from "../db/tenant.ts";
import {
  createRefund,
  refundableBalance,
} from "../services/payment-admin.service.ts";
import { confirmPayment } from "../services/payment.service.ts";
import {
  bookWfcVisit,
  buyWfcMembership,
  getWfcMembership,
  handleWfcMembershipPaid,
  listMyWfcMemberships,
  sweepWfcMembershipHolds,
} from "../services/wfc-membership.service.ts";
import {
  checkInWfcClaim,
  releaseNoShowWfcClaim,
} from "../services/wfc-checkin.service.ts";
import { cancelMyWfcClaim } from "../services/wfc-refund.service.ts";
import { computeAccountQuota } from "../services/wifi-quota.service.ts";
import { holdWfcSeat } from "../services/wfc-sale.service.ts";
import { createWfcSeat, setWfcProduct } from "../services/wfc-seat.service.ts";
import { seedFacility } from "./facility-entitlement-helpers.ts";
import {
  asTenant,
  createWorld,
  owner,
  seedProfile,
  short,
  type World,
} from "./member-loyalty-helpers.ts";

const flag = env as unknown as { WFC_SALES_ENABLED?: boolean };
const was = flag.WFC_SALES_ENABLED;
const MINUTE = 60_000;
const WIB = "Asia/Jakarta";
/** The monthly pass of `shop()`: Rp500.000 seat fee + 8 visits x Rp10.000. */
const PRICE = 580_000;

/** Provider double: one QRIS code (with a provider reference) per key. */
class FakeGateway implements PaymentGatewayPort {
  readonly provider = "doit";
  private readonly byKey = new Map<string, GatewayIntent>();
  async health() {
    return { status: "available" as const };
  }
  async createIntent(input: GatewayIntentRequest): Promise<GatewayIntent> {
    const cached = this.byKey.get(input.idempotencyKey);
    if (cached) return cached;
    const created: GatewayIntent = {
      providerRef: `FAKE-WFC-${randomUUID()}`,
      instructions: {
        method: "qris",
        qrPayload: "00020101WFC",
        issuer: null,
      },
      expiresAt: input.expiresAt,
    };
    this.byKey.set(input.idempotencyKey, created);
    return created;
  }
  async getStatus(input: { providerRef: string }) {
    return {
      status: "pending" as const,
      providerRef: input.providerRef,
      amountIdr: null,
    };
  }
  async channels() {
    return [];
  }
}

beforeAll(() => {
  if (!process.env.STARTER_TEST_RUN?.startsWith("starter-pg-test-"))
    throw new Error("Requires the disposable test database");
  setPaymentGateway(new FakeGateway());
});
/** The database clock at the start of each test (W4 review P3): dates of the
 * test come from it, as the service's do. */
let dbNow = 0;
beforeEach(async () => {
  flag.WFC_SALES_ENABLED = true;
  const { rows } = await owner.query<{ now: Date }>(
    "SELECT clock_timestamp() AS now",
  );
  dbNow = rows[0]!.now.getTime();
});
afterEach(() => {
  flag.WFC_SALES_ENABLED = was;
  delete process.env.EDGE_MODE;
});
afterAll(async () => {
  setPaymentGateway(null);
  await owner.end();
});

// ---- helpers ----------------------------------------------------------------

const q = async <T = Record<string, unknown>>(
  world: World,
  text: string,
  values: unknown[] = [],
) =>
  asTenant(
    world.tenantId,
    async (client) => (await client.query(text, values)).rows as T[],
  );

async function insertInto(
  client: { query: (text: string, values: unknown[]) => Promise<unknown> },
  table: string,
  row: Record<string, unknown>,
) {
  const names = Object.keys(row);
  await client.query(
    `INSERT INTO ${table} (${names.join(", ")})
     VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(row),
  );
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = error as { status?: number; code?: string };
    return { status: e.status, code: e.code };
  }
  throw new Error("Expected the call to be rejected, but it succeeded");
}

/** Local WIB date `days` ahead of the DB clock, and an instant at `hh:mm` on a date. */
function wibDate(days: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: WIB }).format(
    new Date(dbNow + days * 24 * 60 * MINUTE),
  );
}
const wibAt = (date: string, time: string) =>
  new Date(`${date}T${time}:00+07:00`).toISOString();
const tomorrowAt = (time: string) => wibAt(wibDate(1), time);

// ---- seeding ----------------------------------------------------------------

async function seedActor(
  tenantId: string,
  permissions: string[] = ["facility.config.manage", "facility.booth.operate"],
): Promise<string> {
  const userId = randomUUID();
  const roleId = randomUUID();
  await owner.query(
    'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)',
    [userId, "WFC sale test", `${userId}@example.com`],
  );
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, permissions, allowed_scope_types)
     VALUES ($1, $2, $3, false, $4, '["tenant"]')`,
    [
      roleId,
      tenantId,
      `WFC ${roleId.slice(0, 8)}`,
      JSON.stringify(permissions),
    ],
  );
  await owner.query(
    `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', now() - interval '1 minute', $2)`,
    [tenantId, userId, roleId],
  );
  return userId;
}

const SETTINGS = {
  version: 1,
  effective_from: "2026-01-01",
  total_seats: 60,
  wfc_seats: 20,
  open_hours_per_month: 420,
  fixed_cost_idr: 100_000_000,
  target_revenue_idr: 300_000_000,
  target_profit_idr: 50_000_000,
  target_occupancy_bp: 5000,
  spend_per_person_idr: 60_000,
  cogs_bp: 3500,
  avg_stay_minutes: 60,
  no_show_minutes: 30,
  reason: "Uji",
};

/** A settings version in force, approved by a second person. */
async function seedSettings(world: World, proposer: string, approver: string) {
  const row: Record<string, unknown> = {
    id: randomUUID(),
    tenant_id: world.tenantId,
    outlet_id: world.outletA,
    ...SETTINGS,
    proposed_by: proposer,
    approved_by: approver,
  };
  const approvalId = randomUUID();
  await asTenant(world.tenantId, async (client) => {
    await insertInto(client, "approval_requests", {
      id: approvalId,
      tenant_id: world.tenantId,
      outlet_id: world.outletA,
      chain_id: approvalId,
      source_module: "wfc",
      action_type: "price_change",
      object_type: "wfc_business_settings",
      object_id: row.id,
      payload: JSON.stringify({
        version: row.version,
        effectiveFrom: row.effective_from,
        totalSeats: row.total_seats,
        wfcSeats: row.wfc_seats,
        openHoursPerMonth: row.open_hours_per_month,
        fixedCostIdr: row.fixed_cost_idr,
        targetRevenueIdr: row.target_revenue_idr,
        targetProfitIdr: row.target_profit_idr,
        targetOccupancyBp: row.target_occupancy_bp,
        spendPerPersonIdr: row.spend_per_person_idr,
        cogsBp: row.cogs_bp,
        avgStayMinutes: row.avg_stay_minutes,
        noShowMinutes: row.no_show_minutes,
      }),
      requested_by: proposer,
      source: "user",
      level: 1,
      required_levels: 1,
      required_steps: "[]",
      request_reason: "Uji",
      deadline_at: new Date(dbNow + 3_600_000),
      status: "approved",
      decided_by: approver,
      decided_at: new Date(),
      reason: "Setuju",
    });
    await insertInto(client, "wfc_business_settings", {
      ...row,
      approval_request_id: approvalId,
    });
  });
}

type Split = {
  kind: "seat_reservation" | "day_pass" | "monthly";
  access?: "all_day" | "off_peak";
  seatFeeIdr: number;
  creditIdr: number;
  durationMinutes?: number;
  visits?: number;
};

/** A coworking product made WFC by the W1 editor and switched on. */
async function seedWfcProduct(
  world: World,
  actor: string,
  facilityId: string,
  split: Split,
) {
  const id = randomUUID();
  await q(
    world,
    `INSERT INTO facility_products (id, tenant_id, outlet_id, facility_id, name, type, price_idr, sessions)
     VALUES ($1, $2, $3, $4, $5, 'single', 70000, 1)`,
    [id, world.tenantId, world.outletA, facilityId, `WFC ${short()}`],
  );
  const [stamp] = await q<{ updated_at: Date }>(
    world,
    "SELECT updated_at FROM facility_products WHERE id = $1",
    [id],
  );
  await setWfcProduct(world.context, actor, {
    productId: id,
    wfc: {
      kind: split.kind,
      access: split.access ?? "all_day",
      seatFeeIdr: split.seatFeeIdr,
      creditIdr: split.creditIdr,
      durationMinutes:
        split.kind === "day_pass" ? null : (split.durationMinutes ?? 60),
      visits: split.visits ?? null,
    },
    expectedUpdatedAt: stamp!.updated_at.toISOString(),
  });
  await q(
    world,
    "UPDATE facility_products SET is_active = true WHERE id = $1",
    [id],
  );
  return id;
}

type Shop = Awaited<ReturnType<typeof shop>>;

/**
 * An outlet that may sell monthly passes: a WFC zone with `seats` seats
 * (facility open 00:00-23:59), every quota cell at `quota`, a Wi-Fi peak
 * schedule 10:30-13:00 every day on the zone (off-peak elsewhere), the
 * products below (switched on before the settings version, as if it was raised
 * later) and a settings version in force: off-peak floor Rp20.000 an hour.
 */
async function shop(options: { seats?: number; quota?: number } = {}) {
  const world = await createWorld();
  const actor = await seedActor(world.tenantId);
  const approver = await seedActor(world.tenantId);
  const zoneId = randomUUID();
  await q(
    world,
    `INSERT INTO floor_zones (id, tenant_id, outlet_id, name, payment_mode, hours, is_wfc)
     VALUES ($1, $2, $3, $4, 'pay_first', '[]', true)`,
    [zoneId, world.tenantId, world.outletA, `Zona ${short()}`],
  );
  await q(
    world,
    `INSERT INTO wifi_policies
       (id, tenant_id, outlet_id, zone_id, free_minutes, peak_free_minutes, spend_per_extra_hour_idr,
        extra_minutes, max_devices, peak_schedule, base_speed_kbps, full_speed_kbps, tier_bonus_minutes)
     VALUES ($1, $2, $3, $4, 60, 30, 20000, 60, 3, $5, 2000, 10000, '{}')`,
    [
      randomUUID(),
      world.tenantId,
      world.outletA,
      zoneId,
      JSON.stringify([
        {
          daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
          startsAt: "10:30",
          endsAt: "13:00",
        },
      ]),
    ],
  );
  const facilityId = await seedFacility(world, world.outletA, "coworking");
  const seatIds: string[] = [];
  for (let i = 0; i < (options.seats ?? 2); i += 1) {
    const seat = await createWfcSeat(world.context, actor, {
      outletId: world.outletA,
      zoneId,
      code: `K${i + 1}`,
    });
    seatIds.push(seat.id);
  }
  await q(
    world,
    `INSERT INTO wfc_hourly_quotas (tenant_id, outlet_id, day_of_week, hour, seats, updated_by)
     SELECT $1, $2, d, h, $3, $4 FROM generate_series(0, 6) d, generate_series(0, 23) h`,
    [world.tenantId, world.outletA, options.quota ?? 20, actor],
  );
  const make = (split: Split) =>
    seedWfcProduct(world, actor, facilityId, split);
  const products = {
    // 8 visits of 2 h: floor 8 x Rp40.000; worth about Rp484.000 to the outlet.
    monthly: await make({
      kind: "monthly",
      access: "off_peak",
      seatFeeIdr: 500_000,
      creditIdr: 10_000,
      durationMinutes: 120,
      visits: 8,
    }),
    twoVisits: await make({
      kind: "monthly",
      access: "off_peak",
      seatFeeIdr: 150_000,
      creditIdr: 10_000,
      durationMinutes: 120,
      visits: 2,
    }),
    // Worth about Rp219.000 against a floor of Rp320.000 once in force.
    cheap: await make({
      kind: "monthly",
      access: "off_peak",
      seatFeeIdr: 200_000,
      creditIdr: 10_000,
      durationMinutes: 120,
      visits: 8,
    }),
    reservation: await make({
      kind: "seat_reservation",
      seatFeeIdr: 100_000,
      creditIdr: 20_000,
    }),
  };
  await seedSettings(world, actor, approver);
  return { world, actor, zoneId, facilityId, seatIds, ...products };
}

async function member(world: World): Promise<MemberScope> {
  const profile = await seedProfile(world.tenantId);
  return {
    context: memberTenantContext(world.tenantId),
    tenantId: world.tenantId,
    userId: profile.userId,
    customerProfileId: profile.id,
    status: "active",
  };
}

const intentsOf = (world: World, linkId: string) =>
  q<{ id: string; method: string; status: string }>(
    world,
    `SELECT id, method, status FROM payment_intents
      WHERE payment_link_id = $1 ORDER BY created_at`,
    [linkId],
  );

const refundsOf = (world: World, linkId: string) =>
  q<{ amount_idr: string; requested_by: string; payment_intent_id: string }>(
    world,
    `SELECT r.amount_idr::text, r.requested_by, r.payment_intent_id
       FROM payment_refunds r
       JOIN payment_intents i ON i.tenant_id = r.tenant_id AND i.id = r.payment_intent_id
      WHERE i.payment_link_id = $1`,
    [linkId],
  );

const total = (rows: { amount_idr: string }[]) =>
  rows.reduce((sum, row) => sum + Number(row.amount_idr), 0);

/** The provider confirms the code (verified webhook) at `at`. */
async function pay(
  world: World,
  intentId: string,
  amountIdr = PRICE,
  at = new Date(),
) {
  const [intent] = await q<{ provider_ref: string }>(
    world,
    "SELECT provider_ref FROM payment_intents WHERE id = $1",
    [intentId],
  );
  return confirmPayment(
    world.context,
    intentId,
    {
      source: "verified_webhook",
      method: "qris",
      amountIdr,
      providerRef: intent!.provider_ref,
      at: at.toISOString(),
      receivedAt: at,
    },
    { type: "system" },
    at,
  );
}

const paidEvent = (world: World, intentId: string, linkId: string) =>
  ({
    id: randomUUID(),
    name: "payment.paid",
    tenantId: world.tenantId,
    outletId: world.outletA,
    payload: { intentId, paymentLinkId: linkId },
  }) as unknown as Parameters<typeof handleWfcMembershipPaid>[1];

const settle = (world: World, intentId: string, linkId: string) =>
  handleWfcMembershipPaid(world.context, paidEvent(world, intentId, linkId));

const passesOf = (world: World) =>
  q<{
    id: string;
    status: string;
    starts_on: string;
    ends_on: string;
    paid_idr: string;
    price_idr: string;
  }>(
    world,
    `SELECT id, status, to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
            to_char(ends_on, 'YYYY-MM-DD') AS ends_on, paid_idr::text, price_idr::text
       FROM wfc_memberships WHERE tenant_id = $1 ORDER BY starts_on, created_at`,
    [world.tenantId],
  );

const visitsOf = (world: World, passId: string) =>
  q<{
    id: string;
    kind: string;
    status: string;
    price_idr: string;
    paid_idr: string;
    credit_idr: string;
    payment_link_id: string | null;
  }>(
    world,
    `SELECT id, kind, status, price_idr::text, paid_idr::text, credit_idr::text, payment_link_id
       FROM wfc_seat_reservations WHERE membership_id = $1 ORDER BY starts_at`,
    [passId],
  );

/** A held monthly pass with its link and first code. */
async function buy(
  s: Shop,
  scope?: MemberScope,
  productId: string = s.monthly,
) {
  const who = scope ?? (await member(s.world));
  const pass = await buyWfcMembership(who, { productId });
  const [row] = await q<{ payment_link_id: string }>(
    s.world,
    "SELECT payment_link_id FROM wfc_memberships WHERE id = $1",
    [pass.id],
  );
  const linkId = row!.payment_link_id;
  const [code] = await intentsOf(s.world, linkId);
  return { pass, scope: who, linkId, intentId: code!.id };
}

/** A pass bought and paid on time: active. */
async function activePass(s: Shop, scope?: MemberScope, productId?: string) {
  const held = await buy(s, scope, productId);
  await pay(s.world, held.intentId, held.pass.priceIdr);
  expect(await settle(s.world, held.intentId, held.linkId)).toBe("confirmed");
  return held;
}

const expirePassHold = (s: Shop, passId: string) =>
  q(
    s.world,
    "UPDATE wfc_memberships SET hold_expires_at = now() - interval '1 minute' WHERE id = $1",
    [passId],
  );

/** What the payment layer would still let a refund take from the code. */
const capOf = (s: Shop, intentId: string) =>
  withTenant(db, s.world.context, async (tx) => {
    const [row] = await tx
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, intentId));
    const balance = await refundableBalance(tx, row!);
    return balance.cap - balance.reserved;
  });

const manualRefund = async (s: Shop, intentId: string, amountIdr: number) => {
  const finance = await seedActor(s.world.tenantId, [
    "payment.reconcile",
    "payment.transaction.view",
  ]);
  const key = `wfc4-${randomUUID()}`;
  return createRefund(
    s.world.context,
    finance,
    {
      idempotencyKey: key,
      paymentIntentId: intentId,
      amountIdr,
      reason: "Uji refund manual pass bulanan",
    } as never,
    key,
  );
};

// ---- product ----------------------------------------------------------------

describe("monthly product", () => {
  it("price = seat fee + credit x visits, off-peak only, never under the floor", async () => {
    const s = await shop();
    const [row] = await q<{ price_idr: string; sessions: number }>(
      s.world,
      "SELECT price_idr::text, sessions FROM facility_products WHERE id = $1",
      [s.monthly],
    );
    expect(row).toEqual({ price_idr: String(PRICE), sessions: 8 });
    const set = async (wfc: Record<string, unknown>) => {
      const [stamp] = await q<{ updated_at: Date }>(
        s.world,
        "SELECT updated_at FROM facility_products WHERE id = $1",
        [s.cheap],
      );
      return setWfcProduct(s.world.context, s.actor, {
        productId: s.cheap,
        wfc: wfc as never,
        expectedUpdatedAt: stamp!.updated_at.toISOString(),
      });
    };
    const split = {
      kind: "monthly",
      access: "off_peak",
      seatFeeIdr: 200_000,
      creditIdr: 10_000,
      durationMinutes: 120,
      visits: 8,
    };
    expect(await failure(set({ ...split, access: "all_day" }))).toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(await failure(set({ ...split, visits: null }))).toMatchObject({
      code: "VALIDATION_FAILED",
    });
    // Rp280.000 for 8 visits of 2 h is under the Rp320.000 floor now in force.
    expect(await failure(set(split))).toMatchObject({
      status: 422,
      code: "WFC_PRICE_BELOW_FLOOR",
    });
    const saved = await set({ ...split, seatFeeIdr: 400_000 });
    expect(saved.priceIdr).toBe(480_000);
    expect(saved.wfc).toMatchObject({ kind: "monthly", visits: 8 });
  });

  it("a monthly product is never held as a single pass", async () => {
    const s = await shop();
    expect(
      await failure(
        holdWfcSeat(await member(s.world), {
          productId: s.monthly,
          startsAt: tomorrowAt("14:00"),
        }),
      ),
    ).toMatchObject({ status: 404 });
  });
});

// ---- buy and renew ------------------------------------------------------------

describe("buy and renew", () => {
  it("flag off or edge: refused, nothing written", async () => {
    const s = await shop();
    const who = await member(s.world);
    flag.WFC_SALES_ENABLED = false;
    expect(
      await failure(buyWfcMembership(who, { productId: s.monthly })),
    ).toMatchObject({ status: 403, code: "WFC_SALES_DISABLED" });
    flag.WFC_SALES_ENABLED = true;
    process.env.EDGE_MODE = "true";
    expect(
      await failure(buyWfcMembership(who, { productId: s.monthly })),
    ).toMatchObject({ status: 403, code: "WFC_NEEDS_CLOUD" });
    expect(await passesOf(s.world)).toEqual([]);
  });

  it("one period of 30 days at the product's price; paid on time: active once", async () => {
    const s = await shop();
    const { pass, scope, linkId, intentId } = await buy(s);
    expect(pass).toMatchObject({
      status: "pending_payment",
      priceIdr: PRICE,
      visits: 8,
      visitMinutes: 120,
      creditPerVisitIdr: 10_000,
    });
    const [link] = await q<{ total_idr: string; discount_idr: string }>(
      s.world,
      "SELECT total_idr::text, discount_idr::text FROM payment_links WHERE id = $1",
      [linkId],
    );
    expect(link).toEqual({ total_idr: String(PRICE), discount_idr: "0" });
    // The same request again returns the open hold, not a second pass.
    expect((await buyWfcMembership(scope, { productId: s.monthly })).id).toBe(
      pass.id,
    );
    await pay(s.world, intentId);
    expect(await settle(s.world, intentId, linkId)).toBe("confirmed");
    expect(await settle(s.world, intentId, linkId)).toBe("unchanged");
    const [row] = await passesOf(s.world);
    expect(row).toMatchObject({ status: "active", paid_idr: String(PRICE) });
    const days =
      (Date.parse(row!.ends_on) - Date.parse(row!.starts_on)) /
      (24 * 60 * MINUTE);
    expect(days).toBe(29);
    expect(await refundsOf(s.world, linkId)).toEqual([]);
    expect(await listMyWfcMemberships(scope)).toMatchObject([
      { id: pass.id, status: "active", visitsUsed: 0 },
    ]);
  });

  it("under the floor of the version in force: refused before any link", async () => {
    const s = await shop();
    expect(
      await failure(
        buyWfcMembership(await member(s.world), { productId: s.cheap }),
      ),
    ).toMatchObject({ status: 422, code: "WFC_PRICE_BELOW_FLOOR" });
    expect(await passesOf(s.world)).toEqual([]);
  });

  it("paid after the hold: no pass, one full refund, never more than paid", async () => {
    const s = await shop();
    const { pass, linkId, intentId } = await buy(s);
    await expirePassHold(s, pass.id);
    await pay(s.world, intentId);
    expect(await settle(s.world, intentId, linkId)).toBe(
      "late_refund_requested",
    );
    expect(await settle(s.world, intentId, linkId)).toBe("unchanged");
    expect(await sweepWfcMembershipHolds(s.world.context)).toMatchObject({
      settled: 0,
    });
    const [row] = await passesOf(s.world);
    expect(row).toMatchObject({ status: "cancelled", paid_idr: String(PRICE) });
    const refunds = await refundsOf(s.world, linkId);
    expect(refunds).toHaveLength(1);
    expect(total(refunds)).toBe(PRICE);
  });

  it("the guard refuses a pass its link did not pay", async () => {
    const s = await shop();
    const { pass } = await buy(s);
    const error = await q(
      s.world,
      `UPDATE wfc_memberships SET status = 'active', paid_idr = price_idr, hold_expires_at = NULL
        WHERE id = $1`,
      [pass.id],
    ).catch((e: { code?: string; message?: string }) => e);
    expect(error).toMatchObject({
      code: "23514",
      message: expect.stringContaining("is not paid in full"),
    });
  });

  it("renewal starts the day after the period; at most one period ahead", async () => {
    const s = await shop();
    const first = await activePass(s);
    const second = await activePass(s, first.scope);
    const [a, b] = await passesOf(s.world);
    const next = new Date(Date.parse(a!.ends_on) + 24 * 60 * MINUTE)
      .toISOString()
      .slice(0, 10);
    expect(b!.starts_on).toBe(next);
    expect(second.pass.id).toBe(b!.id);
    expect(
      await failure(buyWfcMembership(first.scope, { productId: s.monthly })),
    ).toMatchObject({ status: 409, code: "WFC_MEMBERSHIP_QUEUED" });
  });

  it("two renewals at once: one period, never overlapping", async () => {
    const s = await shop();
    const first = await activePass(s);
    const results = await Promise.allSettled([
      buyWfcMembership(first.scope, { productId: s.monthly }),
      buyWfcMembership(first.scope, { productId: s.monthly }),
      buyWfcMembership(first.scope, { productId: s.twoVisits }),
    ]);
    const ids = new Set(
      results.flatMap((r) => (r.status === "fulfilled" ? [r.value.id] : [])),
    );
    expect(ids.size).toBe(1);
    const live = (await passesOf(s.world)).filter(
      (p) => p.status !== "cancelled",
    );
    expect(live).toHaveLength(2);
    expect(live[1]!.starts_on > live[0]!.ends_on).toBe(true);
    // The database refuses an overlapping period even without the service:
    // with the queued renewal released, only the exclusion stands in the way.
    await q(
      s.world,
      `UPDATE wfc_memberships SET status = 'cancelled', hold_expires_at = NULL
        WHERE id = $1`,
      [live[1]!.id],
    );
    const error = await q(
      s.world,
      `INSERT INTO wfc_memberships
         (tenant_id, outlet_id, product_id, customer_profile_id, status, starts_on, ends_on,
          visits, visit_minutes, seat_fee_idr, credit_idr, price_idr, settings_version_id,
          floor_idr, hold_expires_at)
       SELECT tenant_id, outlet_id, product_id, customer_profile_id, 'pending_payment',
              starts_on + 5, ends_on + 5, visits, visit_minutes, seat_fee_idr, credit_idr,
              price_idr, settings_version_id, floor_idr, now() + interval '1 hour'
         FROM wfc_memberships WHERE id = $1`,
      [first.pass.id],
    ).catch((e: { code?: string }) => e);
    expect(error).toMatchObject({ code: "23P01" });
  });

  it("another member's pass is not found", async () => {
    const s = await shop();
    const { pass } = await activePass(s);
    const other = await member(s.world);
    expect(await failure(getWfcMembership(other, pass.id))).toMatchObject({
      status: 404,
    });
    expect(
      await failure(
        bookWfcVisit(other, pass.id, { startsAt: tomorrowAt("14:00") }),
      ),
    ).toMatchObject({ status: 404 });
  });
});

// ---- staff never refund a pass by hand (W4 review P1) -----------------------

describe("the refund guards", () => {
  it("an active pass holds its money: createRefund refuses it, the cap is 0", async () => {
    const s = await shop();
    const { pass, scope, intentId } = await activePass(s);
    expect(await capOf(s, intentId)).toBe(0n);
    expect(await failure(manualRefund(s, intentId, PRICE))).toMatchObject({
      status: 409,
      code: "REFUND_WFC_PASS",
    });
    expect(
      await q(s.world, "SELECT id FROM payment_refunds WHERE tenant_id = $1", [
        s.world.tenantId,
      ]),
    ).toEqual([]);
    expect((await getWfcMembership(scope, pass.id)).status).toBe("active");
  });
});

/** The provider refunded `amount` of the code on its own (W3 fact row). */
async function providerRefundOf(s: Shop, intentId: string, amount: number) {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO payment_provider_refunds
       (id, tenant_id, outlet_id, payment_intent_id, provider, provider_refund_id,
        provider_payment_ref, amount_idr, source)
     SELECT $1, tenant_id, outlet_id, id, 'doit', $2, provider_ref, $3, 'refund_webhook'
       FROM payment_intents WHERE id = $4`,
    [id, `PR-${id}`, amount, intentId],
  );
}

/** A refund of ours on the code, paid out (as the payout would close it). */
async function completedRefundOf(s: Shop, intentId: string, amount: number) {
  const [row] = (
    await owner.query<{ id: string }>(
      `INSERT INTO payment_refunds
         (tenant_id, outlet_id, payment_intent_id, amount_idr, reason, requested_by)
       SELECT tenant_id, outlet_id, id, $2, 'Uji refund selesai', 'system:wfc'
         FROM payment_intents WHERE id = $1
       RETURNING id`,
      [intentId, amount],
    )
  ).rows;
  await owner.query(
    `UPDATE payment_refunds
        SET status = 'approved', approved_by = $2, decided_at = now()
      WHERE id = $1 AND status = 'pending'`,
    [row!.id, s.actor],
  );
  await owner.query(
    `UPDATE payment_refunds SET status = 'completed', completed_at = now()
      WHERE id = $1`,
    [row!.id],
  );
}

/** A second visit of the pass written without the service (guard only). */
const directVisit = (s: Shop, passId: string, days: number) =>
  q(
    s.world,
    `INSERT INTO wfc_seat_reservations
       (tenant_id, outlet_id, seat_id, product_id, customer_profile_id, kind, access,
        business_date, slot, status, seat_fee_idr, credit_idr, price_idr,
        settings_version_id, floor_per_hour_idr, membership_id)
     SELECT tenant_id, outlet_id, seat_id, product_id, customer_profile_id, kind, access,
            business_date + $2::int,
            tstzrange(lower(slot) + make_interval(days => $2::int),
                      upper(slot) + make_interval(days => $2::int), '[)'),
            'confirmed', 0, credit_idr, 0, settings_version_id, floor_per_hour_idr, membership_id
       FROM wfc_seat_reservations WHERE membership_id = $1 LIMIT 1`,
    [passId, days],
  ).catch((e: { code?: string; message?: string }) => e);

describe("a refunded pass (W4 review P2)", () => {
  for (const [name, refund] of [
    ["the provider refunded it on its own", providerRefundOf],
    ["a refund of ours was paid out", completedRefundOf],
  ] as const) {
    it(`${name}: no more visits, by the service or the guard`, async () => {
      const s = await shop();
      const { pass, scope, intentId } = await activePass(s);
      await bookWfcVisit(scope, pass.id, { startsAt: tomorrowAt("14:00") });
      await refund(s, intentId, PRICE);
      expect(
        await failure(
          bookWfcVisit(scope, pass.id, {
            startsAt: wibAt(wibDate(2), "14:00"),
          }),
        ),
      ).toMatchObject({ status: 409, code: "WFC_MEMBERSHIP_REFUNDED" });
      expect(await directVisit(s, pass.id, 1)).toMatchObject({
        code: "23514",
        message: expect.stringContaining("was refunded"),
      });
      expect(await visitsOf(s.world, pass.id)).toHaveLength(1);
    });
  }

  it("a visit booked before the refund is not checked in; its no-show is still recorded", async () => {
    const s = await shop();
    const { pass, scope, intentId } = await activePass(s);
    const startsAt = new Date(tomorrowAt("14:00"));
    const visit = await bookWfcVisit(scope, pass.id, {
      startsAt: startsAt.toISOString(),
    });
    await providerRefundOf(s, intentId, PRICE);
    expect(
      await failure(
        checkInWfcClaim(
          s.world.context,
          s.actor,
          { claimId: visit.id },
          new Date(startsAt.getTime() + 5 * MINUTE),
        ),
      ),
    ).toEqual({ status: 409, code: "WFC_MEMBERSHIP_FROZEN" });
    const released = await releaseNoShowWfcClaim(
      s.world.context,
      s.actor,
      { claimId: visit.id },
      new Date(startsAt.getTime() + 60 * MINUTE),
    );
    expect(released.status).toBe("no_show");
  });
});

// ---- a visit cancelled or used (W3 and W5 on a monthly visit, review P2) ----

const HOUR = 60 * MINUTE;

describe("a visit cancelled or used", () => {
  it("cancelled 24 hours or more ahead: the visit is back, no refund is filed", async () => {
    const s = await shop();
    const { pass, scope } = await activePass(s);
    const startsAt = wibAt(wibDate(2), "14:00");
    const visit = await bookWfcVisit(scope, pass.id, { startsAt });
    const cancelled = await cancelMyWfcClaim(
      scope,
      visit.id,
      new Date(new Date(startsAt).getTime() - 24 * HOUR),
    );
    expect(cancelled.status).toBe("cancelled");
    expect(
      await q(s.world, "SELECT id FROM payment_refunds WHERE tenant_id = $1", [
        s.world.tenantId,
      ]),
    ).toEqual([]);
    expect(await getWfcMembership(scope, pass.id)).toMatchObject({
      visitsUsed: 0,
      paidIdr: PRICE,
    });
    // The day is free again.
    await bookWfcVisit(scope, pass.id, { startsAt });
  });

  it("cancelled under 24 hours ahead is a 409; after the start the guard refuses it", async () => {
    const s = await shop();
    const { pass, scope } = await activePass(s);
    const startsAt = new Date(tomorrowAt("14:00"));
    const visit = await bookWfcVisit(scope, pass.id, {
      startsAt: startsAt.toISOString(),
    });
    expect(
      await failure(
        cancelMyWfcClaim(
          scope,
          visit.id,
          new Date(startsAt.getTime() - 24 * HOUR + MINUTE),
        ),
      ),
    ).toEqual({ status: 409, code: "WFC_CANCEL_TOO_LATE" });
    // The slot began a minute ago by the database clock (fixture: no guard).
    const client = await owner.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `UPDATE wfc_seat_reservations
            SET slot = tstzrange(now() - interval '1 minute', now() + interval '119 minutes', '[)')
          WHERE id = $1`,
        [visit.id],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    // The app clock says two days ahead: only the guard knows it started.
    expect(
      await failure(
        cancelMyWfcClaim(scope, visit.id, new Date(dbNow - 48 * HOUR)),
      ),
    ).toEqual({ status: 409, code: "WFC_CLAIM_STARTED" });
    expect(await visitsOf(s.world, pass.id)).toMatchObject([
      { status: "confirmed" },
    ]);
  });

  it("check-in and no-show (W5) keep the visit counted", async () => {
    const s = await shop({ seats: 2 });
    const { pass, scope } = await activePass(s, undefined, s.twoVisits);
    const firstAt = new Date(wibAt(wibDate(1), "14:00"));
    const secondAt = new Date(wibAt(wibDate(2), "14:00"));
    const first = await bookWfcVisit(scope, pass.id, {
      startsAt: firstAt.toISOString(),
    });
    const second = await bookWfcVisit(scope, pass.id, {
      startsAt: secondAt.toISOString(),
    });
    const released = await releaseNoShowWfcClaim(
      s.world.context,
      s.actor,
      { claimId: first.id },
      new Date(firstAt.getTime() + 60 * MINUTE),
    );
    expect(released.status).toBe("no_show");
    const checked = await checkInWfcClaim(
      s.world.context,
      s.actor,
      { claimId: second.id },
      new Date(secondAt.getTime() + 5 * MINUTE),
    );
    expect(checked.status).toBe("checked_in");
    expect(await getWfcMembership(scope, pass.id)).toMatchObject({
      visitsUsed: 2,
    });
    expect(
      await failure(
        bookWfcVisit(scope, pass.id, { startsAt: wibAt(wibDate(3), "14:00") }),
      ),
    ).toMatchObject({ status: 409, code: "WFC_NO_VISIT_LEFT" });
    expect(
      (await visitsOf(s.world, pass.id)).map((v) => [v.status, v.paid_idr]),
    ).toEqual([
      ["no_show", "0"],
      ["checked_in", "0"],
    ]);
  });
});

// ---- the database clock (W4 review P3, as W5's clockOf) ----------------------

/** Runs `work` with the app clock (Date only) moved `hours` away from the DB's. */
async function withAppClockOff<T>(hours: number, work: () => Promise<T>) {
  const real = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(real + hours * 60 * MINUTE));
  try {
    return await work();
  } finally {
    vi.useRealTimers();
  }
}

describe("the database clock", () => {
  it("a pass is held and dated by the database clock, not the app's", async () => {
    const s = await shop();
    const who = await member(s.world);
    const pass = await withAppClockOff(-30, () =>
      buyWfcMembership(who, { productId: s.monthly }),
    );
    expect(pass.startsOn).toBe(wibDate(0));
    const [row] = await q<{ minutes: string }>(
      s.world,
      `SELECT round(extract(epoch FROM hold_expires_at - clock_timestamp()) / 60)::text
                AS minutes
         FROM wfc_memberships WHERE id = $1`,
      [pass.id],
    );
    expect(Number(row!.minutes)).toBeGreaterThanOrEqual(44);
    expect(Number(row!.minutes)).toBeLessThanOrEqual(45);
  });

  it("a visit is judged by the database clock, not the app's", async () => {
    const s = await shop();
    const { pass, scope } = await activePass(s);
    // The app clock is two days ahead: tomorrow would look past to it.
    const startsAt = tomorrowAt("14:00");
    const visit = await withAppClockOff(48, () =>
      bookWfcVisit(scope, pass.id, { startsAt }),
    );
    expect(visit.status).toBe("confirmed");
  });
});

// ---- visits -------------------------------------------------------------------

describe("visits", () => {
  it("a visit is confirmed at once, moves no money and carries the day's credit", async () => {
    const s = await shop();
    const { pass, scope } = await activePass(s);
    const visit = await bookWfcVisit(scope, pass.id, {
      startsAt: tomorrowAt("14:00"),
    });
    expect(visit).toMatchObject({
      kind: "monthly",
      access: "off_peak",
      status: "confirmed",
      priceIdr: 0,
      paidIdr: 0,
      creditIdr: 10_000,
    });
    expect(await visitsOf(s.world, pass.id)).toEqual([
      expect.objectContaining({
        price_idr: "0",
        paid_idr: "0",
        credit_idr: "10000",
        payment_link_id: null,
      }),
    ]);
    expect(await getWfcMembership(scope, pass.id)).toMatchObject({
      visitsUsed: 1,
    });
  });

  it("off-peak only, inside the period, on an active pass only", async () => {
    const s = await shop();
    const { pass, scope } = await activePass(s);
    // 12:00-14:00 touches the 10:30-13:00 peak.
    expect(
      await failure(
        bookWfcVisit(scope, pass.id, { startsAt: tomorrowAt("12:00") }),
      ),
    ).toMatchObject({ status: 422, code: "WFC_SLOT_INVALID" });
    expect(
      await failure(
        bookWfcVisit(scope, pass.id, { startsAt: wibAt(wibDate(31), "14:00") }),
      ),
    ).toMatchObject({ status: 422, code: "WFC_SLOT_INVALID" });
    const pending = await buy(s);
    expect(
      await failure(
        bookWfcVisit(pending.scope, pending.pass.id, {
          startsAt: tomorrowAt("14:00"),
        }),
      ),
    ).toMatchObject({ status: 409, code: "WFC_MEMBERSHIP_INACTIVE" });
    expect(await visitsOf(s.world, pass.id)).toEqual([]);
  });

  it("one visit a day, even when booked at once", async () => {
    const s = await shop();
    const { pass, scope } = await activePass(s);
    const results = await Promise.allSettled([
      bookWfcVisit(scope, pass.id, { startsAt: tomorrowAt("14:00") }),
      bookWfcVisit(scope, pass.id, { startsAt: tomorrowAt("17:00") }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected");
    expect((refused as PromiseRejectedResult).reason).toMatchObject({
      code: "WFC_VISIT_TAKEN_TODAY",
    });
    expect(await visitsOf(s.world, pass.id)).toHaveLength(1);
  });

  it("never more visits than the pass holds, even when booked at once", async () => {
    const s = await shop({ seats: 3 });
    const { pass, scope } = await activePass(s, undefined, s.twoVisits);
    const results = await Promise.allSettled(
      [1, 2, 3].map((day) =>
        bookWfcVisit(scope, pass.id, {
          startsAt: wibAt(wibDate(day), "14:00"),
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const refused = results.find((r) => r.status === "rejected");
    expect((refused as PromiseRejectedResult).reason).toMatchObject({
      code: "WFC_NO_VISIT_LEFT",
    });
    // The guard refuses a third visit written without the service.
    const error = await q(
      s.world,
      `INSERT INTO wfc_seat_reservations
         (tenant_id, outlet_id, seat_id, product_id, customer_profile_id, kind, access,
          business_date, slot, status, seat_fee_idr, credit_idr, price_idr,
          settings_version_id, floor_per_hour_idr, membership_id)
       SELECT tenant_id, outlet_id, $2, product_id, customer_profile_id, kind, access,
              business_date + 3, tstzrange(lower(slot) + interval '3 days', upper(slot) + interval '3 days', '[)'),
              'confirmed', 0, credit_idr, 0, settings_version_id, floor_per_hour_idr, membership_id
         FROM wfc_seat_reservations WHERE membership_id = $1 LIMIT 1`,
      [pass.id, s.seatIds[2]],
    ).catch((e: { code?: string; message?: string }) => e);
    expect(error).toMatchObject({
      code: "23514",
      message: expect.stringContaining("has no visit left"),
    });
    expect(await visitsOf(s.world, pass.id)).toHaveLength(2);
  });
});

describe("a monthly visit and the Wi-Fi quota (W6)", () => {
  it("lifts the quota to the visit's length while the pass is live, and not once its money is refunded", async () => {
    const s = await shop();
    const { pass, scope, intentId } = await activePass(s);
    const visit = await bookWfcVisit(scope, pass.id, {
      startsAt: tomorrowAt("14:00"),
    });
    const policy = {
      zoneId: s.zoneId,
      freeMinutes: 30,
      peakFreeMinutes: 15,
      spendPerExtraHourIdr: 30_000,
      extraMinutes: 60,
      tierBonusMinutes: {},
      peakSchedule: [],
    } as unknown as WifiPolicy;
    const at = new Date(new Date(tomorrowAt("14:00")).getTime() + 10 * MINUTE);
    const quota = () =>
      withMemberScope(db, scope, (tx) =>
        computeAccountQuota(tx, scope.context, {
          policy,
          outletTimeZone: WIB,
          outletId: outletIdSchema.parse(s.world.outletA),
          customerProfileId: scope.customerProfileId!,
          businessDate: wibDate(1),
          now: at,
        }),
      );
    const [slot] = await q<{ minutes: number }>(
      s.world,
      "SELECT (extract(epoch FROM upper(slot) - lower(slot)) / 60)::int AS minutes FROM wfc_seat_reservations WHERE id = $1",
      [visit.id],
    );
    expect(slot!.minutes).toBeGreaterThan(30);
    expect((await quota()).quotaMinutes).toBe(slot!.minutes);

    await providerRefundOf(s, intentId, PRICE);
    expect((await quota()).quotaMinutes).toBe(30);
  });
});
