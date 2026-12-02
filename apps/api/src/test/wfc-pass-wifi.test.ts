// Brief 1275 card W6: a live WFC pass lifts the Wi-Fi quota to its slot length
// and spares its holder the minimum spend reminder (PostgreSQL, restricted app
// role, RLS forced). Passes are made the real way (W2 hold, QRIS code, verified
// payment, settlement); only the payment gateway is a double.
//
// Money rules ("jangan sampai rugi"): the pass never lowers a quota, adds to it
// or moves money; a pending, cancelled, no-show, other member's or other zone's
// pass grants nothing and spares nobody.
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { outletIdSchema, tenantIdSchema } from "@starter/shared/core";
import type { WifiPolicy } from "@starter/shared/facility";
import { env } from "../config/env.ts";
import { db } from "../db/index.ts";
import {
  memberTenantContext,
  withMemberScope,
  type MemberScope,
} from "../db/member-scope.ts";
import { withTenant } from "../db/tenant.ts";
import {
  setPaymentGateway,
  type GatewayIntent,
  type GatewayIntentRequest,
  type PaymentGatewayPort,
} from "../services/payment-gateway.ts";
import { confirmPayment } from "../services/payment.service.ts";
import { handleWfcPaymentPaid } from "../services/wfc-payment-consumer.ts";
import { releaseNoShowWfcClaim } from "../services/wfc-checkin.service.ts";
import { cancelWfcClaimByOutlet } from "../services/wfc-refund.service.ts";
import { computeAccountQuota } from "../services/wifi-quota.service.ts";
import { evaluateMinSpend } from "../services/wfc-min-spend.service.ts";
import { holdWfcSeat } from "../services/wfc-sale.service.ts";
import { createWfcSeat, setWfcProduct } from "../services/wfc-seat.service.ts";
import { seedFacility } from "./facility-entitlement-helpers.ts";
import {
  asTenant,
  createWorld,
  hex64,
  owner,
  seedProfile,
  short,
  type World,
} from "./member-loyalty-helpers.ts";

const flag = env as unknown as { WFC_SALES_ENABLED?: boolean };
const was = flag.WFC_SALES_ENABLED;
const MINUTE = 60_000;
const WIB = "Asia/Jakarta";
const PRICE = 120_000;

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
      providerRef: `FAKE-WFC5-${randomUUID()}`,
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
beforeEach(() => {
  flag.WFC_SALES_ENABLED = true;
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

/** Local WIB date `days` ahead, and an instant at `hh:mm` on a date. */
function wibDate(days: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: WIB }).format(
    new Date(Date.now() + days * 24 * 60 * MINUTE),
  );
}
const wibAt = (date: string, time: string) =>
  new Date(`${date}T${time}:00+07:00`).toISOString();
const tomorrowAt = (time: string) => wibAt(wibDate(1), time);

// ---- seeding ----------------------------------------------------------------

async function seedActor(
  tenantId: string,
  permissions = ["facility.config.manage", "facility.booth.operate"],
): Promise<string> {
  const userId = randomUUID();
  const roleId = randomUUID();
  await owner.query(
    'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)',
    [userId, "WFC checkin test", `${userId}@example.com`],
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
      deadline_at: new Date(Date.now() + 3_600_000),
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

/** A coworking product made WFC by the W1 editor and switched on. */
async function seedReservationProduct(
  world: World,
  actor: string,
  facilityId: string,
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
      kind: "seat_reservation",
      access: "all_day",
      seatFeeIdr: 100_000,
      creditIdr: 20_000,
      durationMinutes: 60,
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

/** An outlet that may sell: one WFC zone with `seats` seats, every quota cell open, a settings version in force. */
async function shop(seats = 2) {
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
  const facilityId = await seedFacility(world, world.outletA, "coworking");
  for (let i = 0; i < seats; i += 1)
    await createWfcSeat(world.context, actor, {
      outletId: world.outletA,
      zoneId,
      code: `K${i + 1}`,
    });
  await q(
    world,
    `INSERT INTO wfc_hourly_quotas (tenant_id, outlet_id, day_of_week, hour, seats, updated_by)
     SELECT $1, $2, d, h, 20, $3 FROM generate_series(0, 6) d, generate_series(0, 23) h`,
    [world.tenantId, world.outletA, actor],
  );
  const reservation = await seedReservationProduct(world, actor, facilityId);
  await seedSettings(world, actor, approver);
  return { world, actor, reservation, zoneId };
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
  q<{ id: string }>(
    world,
    "SELECT id FROM payment_intents WHERE payment_link_id = $1 ORDER BY created_at",
    [linkId],
  );

/** The provider confirms the code (verified webhook). */
async function pay(world: World, intentId: string, at = new Date()) {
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
      amountIdr: PRICE,
      providerRef: intent!.provider_ref,
      at: at.toISOString(),
      receivedAt: at,
    },
    { type: "system" },
    at,
  );
}

/** A paid, confirmed reservation tomorrow 10:00-11:00 WIB. */
async function paidClaim(s: Shop, scope?: MemberScope) {
  const who = scope ?? (await member(s.world));
  const claim = await holdWfcSeat(who, {
    productId: s.reservation,
    startsAt: tomorrowAt("10:00"),
  });
  const [row] = await q<{ payment_link_id: string }>(
    s.world,
    "SELECT payment_link_id FROM wfc_seat_reservations WHERE id = $1",
    [claim.id],
  );
  const linkId = row!.payment_link_id;
  const [code] = await intentsOf(s.world, linkId);
  await pay(s.world, code!.id);
  await handleWfcPaymentPaid(s.world.context, {
    id: randomUUID(),
    name: "payment.paid",
    tenantId: s.world.tenantId,
    outletId: s.world.outletA,
    payload: { intentId: code!.id, paymentLinkId: linkId },
  } as unknown as Parameters<typeof handleWfcPaymentPaid>[1]);
  return { id: claim.id, scope: who };
}

const rowOf = async (world: World, claimId: string) =>
  (
    await q<{ status: string; paid_idr: string; refunded_idr: string }>(
      world,
      "SELECT status, paid_idr::text, refunded_idr::text FROM wfc_seat_reservations WHERE id = $1",
      [claimId],
    )
  )[0]!;

/** Instants of the slot (tomorrow 10:00-11:00 WIB), `minutes` from its start. */
const slotStart = () => new Date(tomorrowAt("10:00"));
const atMinute = (minutes: number) =>
  new Date(slotStart().getTime() + minutes * MINUTE);

// ---- Wi-Fi policy and quota helpers -------------------------------------------

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const ALL_DAY_PEAK = [
  { daysOfWeek: ALL_DAYS, startsAt: "00:00", endsAt: "23:59" },
];

/** A policy of the zone: 30 free minutes off peak, 15 in peak, no extras from spend. */
async function seedPolicy(
  world: World,
  zoneId: string,
  options: { peakSchedule?: unknown; minSpend?: number | null } = {},
) {
  await q(
    world,
    `INSERT INTO wifi_policies
       (id, tenant_id, outlet_id, zone_id, free_minutes, peak_free_minutes, spend_per_extra_hour_idr,
        extra_minutes, max_devices, peak_schedule, base_speed_kbps, full_speed_kbps,
        min_spend_per_hour_idr, tier_bonus_minutes)
     VALUES ($1, $2, $3, $4, 30, 15, 30000, 60, 2, $5, 2000, 10000, $6, '{}')`,
    [
      randomUUID(),
      world.tenantId,
      world.outletA,
      zoneId,
      JSON.stringify(options.peakSchedule ?? []),
      options.minSpend ?? null,
    ],
  );
}

/** The quota of a member at an instant, read the way the member's Wi-Fi session reads it. */
function quotaOf(
  s: Shop,
  scope: MemberScope,
  at: Date,
  zoneId: string = s.zoneId,
) {
  const policy = {
    zoneId,
    freeMinutes: 30,
    peakFreeMinutes: 15,
    spendPerExtraHourIdr: 30_000,
    extraMinutes: 60,
    tierBonusMinutes: {},
    peakSchedule: [],
  } as unknown as WifiPolicy;
  return withMemberScope(db, scope, (tx) =>
    computeAccountQuota(tx, scope.context, {
      policy,
      outletTimeZone: WIB,
      outletId: outletIdSchema.parse(s.world.outletA),
      customerProfileId: scope.customerProfileId!,
      businessDate: wibDate(1),
      now: at,
    }),
  );
}

describe("Wi-Fi quota from a WFC pass (W6)", () => {
  it("lifts the quota to the slot length while the paid slot runs, and only then", async () => {
    const s = await shop();
    const pass = await paidClaim(s);
    expect((await quotaOf(s, pass.scope, atMinute(-5))).quotaMinutes).toBe(30);
    expect((await quotaOf(s, pass.scope, atMinute(0))).quotaMinutes).toBe(60);
    expect((await quotaOf(s, pass.scope, atMinute(59))).quotaMinutes).toBe(60);
    expect((await quotaOf(s, pass.scope, atMinute(60))).quotaMinutes).toBe(30);
  });

  it("never lowers a larger ordinary quota", async () => {
    const s = await shop();
    const pass = await paidClaim(s);
    // 60 slot minutes against a 90 minute ordinary quota: the larger one stays.
    const policy = {
      zoneId: s.zoneId,
      freeMinutes: 90,
      peakFreeMinutes: 15,
      spendPerExtraHourIdr: 30_000,
      extraMinutes: 60,
      tierBonusMinutes: {},
      peakSchedule: [],
    } as unknown as WifiPolicy;
    const result = await withMemberScope(db, pass.scope, (tx) =>
      computeAccountQuota(tx, pass.scope.context, {
        policy,
        outletTimeZone: WIB,
        outletId: outletIdSchema.parse(s.world.outletA),
        customerProfileId: pass.scope.customerProfileId!,
        businessDate: wibDate(1),
        now: atMinute(10),
      }),
    );
    expect(result.quotaMinutes).toBe(90);
  });

  it("gives nothing for an unpaid hold", async () => {
    const s = await shop();
    const who = await member(s.world);
    await holdWfcSeat(who, {
      productId: s.reservation,
      startsAt: tomorrowAt("10:00"),
    });
    expect((await quotaOf(s, who, atMinute(10))).quotaMinutes).toBe(30);
  });

  it("gives nothing for a cancelled pass, a released (no-show) pass, or another member's pass", async () => {
    const s = await shop();
    const cancelled = await paidClaim(s);
    await cancelWfcClaimByOutlet(
      s.world.context,
      s.actor,
      { claimId: cancelled.id, reason: "Uji batal" },
      atMinute(-120),
    );
    expect((await rowOf(s.world, cancelled.id)).status).toBe("cancelled");
    expect((await quotaOf(s, cancelled.scope, atMinute(10))).quotaMinutes).toBe(
      30,
    );

    const absent = await paidClaim(s);
    await releaseNoShowWfcClaim(
      s.world.context,
      s.actor,
      { claimId: absent.id },
      atMinute(35),
    );
    expect((await rowOf(s.world, absent.id)).status).toBe("no_show");
    expect((await quotaOf(s, absent.scope, atMinute(40))).quotaMinutes).toBe(
      30,
    );

    const holder = await paidClaim(s);
    const other = await member(s.world);
    expect((await quotaOf(s, holder.scope, atMinute(10))).quotaMinutes).toBe(
      60,
    );
    expect((await quotaOf(s, other, atMinute(10))).quotaMinutes).toBe(30);
  });

  it("gives nothing in another zone of the outlet", async () => {
    const s = await shop();
    const pass = await paidClaim(s);
    const elsewhere = randomUUID();
    await q(
      s.world,
      `INSERT INTO floor_zones (id, tenant_id, outlet_id, name, payment_mode, hours, is_wfc)
       VALUES ($1, $2, $3, $4, 'pay_first', '[]', true)`,
      [elsewhere, s.world.tenantId, s.world.outletA, `Zona ${short()}`],
    );
    expect(
      (await quotaOf(s, pass.scope, atMinute(10), elsewhere)).quotaMinutes,
    ).toBe(30);
  });
});

describe("minimum spend reminder and a WFC pass (W6)", () => {
  /** An open table session of the shop's zone, 2.5 hours old at the slot's 20th minute. */
  async function seatedSession(s: Shop, userIds: string[]) {
    await seedPolicy(s.world, s.zoneId, {
      peakSchedule: ALL_DAY_PEAK,
      minSpend: 30_000,
    });
    const tableId = randomUUID();
    const sessionId = randomUUID();
    await q(
      s.world,
      `INSERT INTO tables (id, tenant_id, outlet_id, zone_id, code, capacity, type, layout)
       VALUES ($1, $2, $3, $4, $5, 4, 'regular', $6)`,
      [
        tableId,
        s.world.tenantId,
        s.world.outletA,
        s.zoneId,
        `W${short()}`.toUpperCase(),
        JSON.stringify({
          x: 10,
          y: 10,
          width: 60,
          height: 60,
          rotation: 0,
          shape: "rect",
        }),
      ],
    );
    await q(
      s.world,
      `INSERT INTO table_sessions
         (id, tenant_id, outlet_id, table_id, pax, payment_mode, status, session_token_hash,
          session_token_sealed, opened_at, last_activity_at)
       VALUES ($1, $2, $3, $4, 2, 'pay_first', 'open', $5, 'sealed', $6, $6)`,
      [
        sessionId,
        s.world.tenantId,
        s.world.outletA,
        tableId,
        hex64(),
        new Date(atMinute(20).getTime() - 150 * MINUTE).toISOString(),
      ],
    );
    // Delivery needs a real account for every signed-in guest.
    for (const userId of userIds)
      await owner.query(
        'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
        [userId, "WFC guest", `${userId}@example.com`],
      );
    for (const userId of userIds)
      await q(
        s.world,
        `INSERT INTO session_participants (id, tenant_id, outlet_id, table_session_id, device_hash, user_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          randomUUID(),
          s.world.tenantId,
          s.world.outletA,
          sessionId,
          `dev-${randomUUID()}`,
          userId,
        ],
      );
    return sessionId;
  }

  const remindedUsers = async (world: World, sessionId: string) =>
    (
      await q<{ user_id: string }>(
        world,
        `SELECT user_id FROM notifications
          WHERE tenant_id = $1 AND category = 'wfc_min_spend' AND dedupe_key LIKE $2`,
        [world.tenantId, `wfc_min_spend:${sessionId}:%`],
      )
    ).map((row) => row.user_id);

  const evaluate = (s: Shop, at: Date) =>
    withTenant(db, s.world.context, (tx) =>
      evaluateMinSpend(tx, {
        context: s.world.context,
        tenantId: tenantIdSchema.parse(s.world.tenantId),
        outletId: outletIdSchema.parse(s.world.outletA),
        now: at,
      }),
    );

  it("reminds the guest without a pass and spares the pass holder while the slot runs", async () => {
    const s = await shop();
    const pass = await paidClaim(s);
    const walkIn = await member(s.world);
    const sessionId = await seatedSession(s, [
      pass.scope.userId,
      walkIn.userId,
    ]);

    await evaluate(s, atMinute(20));

    expect(await remindedUsers(s.world, sessionId)).toEqual([walkIn.userId]);
  });

  it("reminds the holder again once the slot is over", async () => {
    const s = await shop();
    const pass = await paidClaim(s);
    const sessionId = await seatedSession(s, [pass.scope.userId]);

    await evaluate(s, atMinute(75));

    expect(await remindedUsers(s.world, sessionId)).toEqual([
      pass.scope.userId,
    ]);
  });

  it("does not spare a holder whose pass was cancelled", async () => {
    const s = await shop();
    const pass = await paidClaim(s);
    await cancelWfcClaimByOutlet(
      s.world.context,
      s.actor,
      { claimId: pass.id, reason: "Uji batal" },
      atMinute(-120),
    );
    const sessionId = await seatedSession(s, [pass.scope.userId]);

    await evaluate(s, atMinute(20));

    expect(await remindedUsers(s.world, sessionId)).toEqual([
      pass.scope.userId,
    ]);
  });
});
