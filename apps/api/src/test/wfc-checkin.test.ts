// Brief 1270 card W5: WFC check-in, today's list and no-show release against
// PostgreSQL with the restricted app role (RLS forced). Claims are made the real
// way (W2 hold, QRIS code, verified payment, settlement); only the payment
// gateway is a double. The service takes its clock as an argument, so the tests
// pick the instant the staff acts at.
//
// Money rules proved here ("jangan sampai rugi"): check-in and no-show never
// change what was paid or refunded, a released seat is sellable once, and check-in
// and release at the same moment have one winner.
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
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import { env } from "../config/env.ts";
import { memberTenantContext, type MemberScope } from "../db/member-scope.ts";
import {
  setPaymentGateway,
  type GatewayIntent,
  type GatewayIntentRequest,
  type PaymentGatewayPort,
} from "../services/payment-gateway.ts";
import { confirmPayment } from "../services/payment.service.ts";
import { handleWfcPaymentPaid } from "../services/wfc-payment-consumer.ts";
import {
  checkInWfcClaim,
  listTodayWfcClaims,
  releaseNoShowWfcClaim,
} from "../services/wfc-checkin.service.ts";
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

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = error as { status?: number; code?: string };
    return { status: e.status, code: e.code };
  }
  throw new Error("Expected the call to be rejected, but it succeeded");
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

/** Front-desk staff whose role is assigned to one outlet only, with a context limited to it. */
async function seedOutletStaff(tenantId: string, outletId: string) {
  const userId = randomUUID();
  const roleId = randomUUID();
  await owner.query(
    'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)',
    [userId, "WFC outlet staff", `${userId}@example.com`],
  );
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, permissions, allowed_scope_types)
     VALUES ($1, $2, $3, false, $4, '["outlet"]')`,
    [
      roleId,
      tenantId,
      `WFC outlet ${roleId.slice(0, 8)}`,
      JSON.stringify(["facility.booth.operate"]),
    ],
  );
  await owner.query(
    `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'outlet', $4, now() - interval '1 minute', $2)`,
    [tenantId, userId, roleId, outletId],
  );
  return {
    userId,
    context: establishScopedTenantContext(
      establishTenantContext({
        tenantId: tenantIdSchema.parse(tenantId),
        brandId: null,
        source: "session",
      }),
      { kind: "outlets", outletIds: [outletIdSchema.parse(outletId)] },
    ),
  };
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
  return { world, actor, reservation };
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

const auditCount = async (world: World, action: string, objectId: string) =>
  (
    await owner.query(
      `SELECT 1 FROM audit_logs
        WHERE tenant_id = $1 AND event->>'action' = $2 AND event->>'objectId' = $3`,
      [world.tenantId, action, objectId],
    )
  ).rowCount ?? 0;

/** Instants of the slot (tomorrow 10:00-11:00 WIB), `minutes` from its start. */
const slotStart = () => new Date(tomorrowAt("10:00"));
const atMinute = (minutes: number) =>
  new Date(slotStart().getTime() + minutes * MINUTE);

// ---- today's list ------------------------------------------------------------

describe("today's list", () => {
  it("shows the paid claims of today, not a pending hold, with name, seat and no-show instant", async () => {
    const s = await shop();
    const paid = await paidClaim(s);
    await holdWfcSeat(await member(s.world), {
      productId: s.reservation,
      startsAt: tomorrowAt("12:00"),
    });
    const list = await listTodayWfcClaims(
      s.world.context,
      s.actor,
      { outletId: s.world.outletA },
      atMinute(-60),
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: paid.id,
      status: "confirmed",
      kind: "seat_reservation",
      creditIdr: 20_000,
      startsAt: slotStart().toISOString(),
      noShowFrom: atMinute(30).toISOString(),
    });
    expect(list[0]!.seatCode).toMatch(/^K\d$/);
    expect(list[0]!.memberName).toBeTruthy();
  });

  it("is empty on another business date", async () => {
    const s = await shop();
    await paidClaim(s);
    expect(
      await listTodayWfcClaims(
        s.world.context,
        s.actor,
        { outletId: s.world.outletA },
        atMinute(-24 * 60),
      ),
    ).toEqual([]);
  });

  it("refuses staff without the permission and never lists another tenant's claims", async () => {
    const s = await shop();
    await paidClaim(s);
    const nobody = await seedActor(s.world.tenantId, []);
    expect(
      await failure(
        listTodayWfcClaims(
          s.world.context,
          nobody,
          { outletId: s.world.outletA },
          atMinute(-60),
        ),
      ),
    ).toMatchObject({ status: 403 });
    const other = await shop();
    expect(
      await failure(
        listTodayWfcClaims(
          other.world.context,
          other.actor,
          { outletId: s.world.outletA },
          atMinute(-60),
        ),
      ),
    ).toMatchObject({ status: 403 });
    expect(
      await failure(
        listTodayWfcClaims(
          s.world.context,
          s.actor,
          { outletId: "not-a-uuid" },
          atMinute(-60),
        ),
      ),
    ).toMatchObject({ status: 400 });
  });
});

// ---- check-in ----------------------------------------------------------------

describe("check-in", () => {
  it("checks a paid guest in during the slot, once audited, money untouched", async () => {
    const s = await shop();
    const claim = await paidClaim(s);
    const done = await checkInWfcClaim(
      s.world.context,
      s.actor,
      { claimId: claim.id },
      atMinute(5),
    );
    expect(done.status).toBe("checked_in");
    expect(await rowOf(s.world, claim.id)).toEqual({
      status: "checked_in",
      paid_idr: String(PRICE),
      refunded_idr: "0",
    });
    const again = await checkInWfcClaim(
      s.world.context,
      s.actor,
      { claimId: claim.id },
      atMinute(6),
    );
    expect(again.status).toBe("checked_in");
    expect(await auditCount(s.world, "wfc_claim.checked_in", claim.id)).toBe(1);
    // W11: the check-in opens the meal credit once, as sold (a repeat adds none).
    expect(
      await q(
        s.world,
        "SELECT type, amount_idr::text AS amount FROM wfc_credit_entries WHERE reservation_id = $1",
        [claim.id],
      ),
    ).toEqual([{ type: "grant", amount: expect.any(String) }]);
  });

  it("refuses before the slot starts and from its end on", async () => {
    const s = await shop();
    const claim = await paidClaim(s);
    for (const at of [atMinute(-1), atMinute(60), atMinute(600)])
      expect(
        await failure(
          checkInWfcClaim(s.world.context, s.actor, { claimId: claim.id }, at),
        ),
      ).toMatchObject({ status: 409, code: "WFC_OUTSIDE_SLOT" });
    expect((await rowOf(s.world, claim.id)).status).toBe("confirmed");
  });

  it("refuses an unpaid hold, and a stranger, an unknown id and a body with a status", async () => {
    const s = await shop();
    const hold = await holdWfcSeat(await member(s.world), {
      productId: s.reservation,
      startsAt: tomorrowAt("10:00"),
    });
    expect(
      await failure(
        checkInWfcClaim(
          s.world.context,
          s.actor,
          { claimId: hold.id },
          atMinute(5),
        ),
      ),
    ).toMatchObject({ status: 409, code: "WFC_CLAIM_NOT_CHANGEABLE" });
    const claim = await paidClaim(s);
    const other = await shop();
    expect(
      await failure(
        checkInWfcClaim(
          other.world.context,
          other.actor,
          { claimId: claim.id },
          atMinute(5),
        ),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await failure(
        checkInWfcClaim(
          s.world.context,
          s.actor,
          { claimId: randomUUID() },
          atMinute(5),
        ),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await failure(
        checkInWfcClaim(
          s.world.context,
          s.actor,
          { claimId: claim.id, status: "completed" },
          atMinute(5),
        ),
      ),
    ).toMatchObject({ status: 400 });
    const nobody = await seedActor(s.world.tenantId, []);
    expect(
      await failure(
        checkInWfcClaim(
          s.world.context,
          nobody,
          { claimId: claim.id },
          atMinute(5),
        ),
      ),
    ).toMatchObject({ status: 403 });
    expect((await rowOf(s.world, claim.id)).status).toBe("confirmed");
  });

  it("an edge process changes nothing", async () => {
    const s = await shop();
    const claim = await paidClaim(s);
    process.env.EDGE_MODE = "true";
    expect(
      await failure(
        checkInWfcClaim(
          s.world.context,
          s.actor,
          { claimId: claim.id },
          atMinute(5),
        ),
      ),
    ).toMatchObject({ status: 403, code: "WFC_NEEDS_CLOUD" });
    expect(
      await failure(
        releaseNoShowWfcClaim(
          s.world.context,
          s.actor,
          { claimId: claim.id },
          atMinute(45),
        ),
      ),
    ).toMatchObject({ status: 403, code: "WFC_NEEDS_CLOUD" });
    expect((await rowOf(s.world, claim.id)).status).toBe("confirmed");
  });
});

// ---- no-show -----------------------------------------------------------------

describe("no-show release", () => {
  it("waits the sold 30 minutes, then frees the seat for one new buyer and keeps the money", async () => {
    const s = await shop(1);
    const claim = await paidClaim(s);
    expect(
      await failure(
        releaseNoShowWfcClaim(
          s.world.context,
          s.actor,
          { claimId: claim.id },
          atMinute(29),
        ),
      ),
    ).toMatchObject({ status: 409, code: "WFC_TOO_EARLY" });
    // The only seat is taken: nobody else can hold it.
    expect(
      await failure(
        holdWfcSeat(await member(s.world), {
          productId: s.reservation,
          startsAt: tomorrowAt("10:00"),
        }),
      ),
    ).toMatchObject({ status: 409 });
    const released = await releaseNoShowWfcClaim(
      s.world.context,
      s.actor,
      { claimId: claim.id },
      atMinute(30),
    );
    expect(released.status).toBe("no_show");
    expect(await rowOf(s.world, claim.id)).toEqual({
      status: "no_show",
      paid_idr: String(PRICE),
      refunded_idr: "0",
    });
    expect(await auditCount(s.world, "wfc_claim.no_show", claim.id)).toBe(1);
    const resold = await holdWfcSeat(await member(s.world), {
      productId: s.reservation,
      startsAt: tomorrowAt("10:00"),
    });
    expect(resold.status).toBe("pending_payment");
    // The released guest cannot check in any more, and a repeat changes nothing.
    expect(
      await failure(
        checkInWfcClaim(
          s.world.context,
          s.actor,
          { claimId: claim.id },
          atMinute(40),
        ),
      ),
    ).toMatchObject({ status: 409, code: "WFC_CLAIM_NOT_CHANGEABLE" });
    await releaseNoShowWfcClaim(
      s.world.context,
      s.actor,
      { claimId: claim.id },
      atMinute(41),
    );
    expect(await auditCount(s.world, "wfc_claim.no_show", claim.id)).toBe(1);
  });

  it("never releases a guest who is checked in, nor for staff without the permission", async () => {
    const s = await shop();
    const claim = await paidClaim(s);
    await checkInWfcClaim(
      s.world.context,
      s.actor,
      { claimId: claim.id },
      atMinute(5),
    );
    expect(
      await failure(
        releaseNoShowWfcClaim(
          s.world.context,
          s.actor,
          { claimId: claim.id },
          atMinute(45),
        ),
      ),
    ).toMatchObject({ status: 409, code: "WFC_CLAIM_NOT_CHANGEABLE" });
    const second = await paidClaim(s);
    const nobody = await seedActor(s.world.tenantId, []);
    expect(
      await failure(
        releaseNoShowWfcClaim(
          s.world.context,
          nobody,
          { claimId: second.id },
          atMinute(45),
        ),
      ),
    ).toMatchObject({ status: 403 });
    expect((await rowOf(s.world, claim.id)).status).toBe("checked_in");
    expect((await rowOf(s.world, second.id)).status).toBe("confirmed");
  });

  it("check-in and release at the same moment: one wins, the money is the same", async () => {
    const s = await shop();
    const claim = await paidClaim(s);
    const at = atMinute(30);
    const results = await Promise.allSettled([
      checkInWfcClaim(s.world.context, s.actor, { claimId: claim.id }, at),
      releaseNoShowWfcClaim(
        s.world.context,
        s.actor,
        { claimId: claim.id },
        at,
      ),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const row = await rowOf(s.world, claim.id);
    expect(["checked_in", "no_show"]).toContain(row.status);
    expect(row).toMatchObject({ paid_idr: String(PRICE), refunded_idr: "0" });
  });
});

// ---- outlet scope and the database clock ----------------------------------------

describe("outlet scope", () => {
  it("staff of outlet B cannot list, check in or release a claim of outlet A; staff of A can", async () => {
    const s = await shop();
    const claim = await paidClaim(s);
    const other = await seedOutletStaff(s.world.tenantId, s.world.outletB);
    const own = await seedOutletStaff(s.world.tenantId, s.world.outletA);
    const denied = (status: number | undefined) =>
      expect([403, 404]).toContain(status);
    denied(
      (
        await failure(
          listTodayWfcClaims(
            other.context,
            other.userId,
            { outletId: s.world.outletA },
            atMinute(-60),
          ),
        )
      ).status,
    );
    denied(
      (
        await failure(
          checkInWfcClaim(
            other.context,
            other.userId,
            { claimId: claim.id },
            atMinute(5),
          ),
        )
      ).status,
    );
    denied(
      (
        await failure(
          releaseNoShowWfcClaim(
            other.context,
            other.userId,
            { claimId: claim.id },
            atMinute(45),
          ),
        )
      ).status,
    );
    expect(await rowOf(s.world, claim.id)).toMatchObject({
      status: "confirmed",
      paid_idr: String(PRICE),
    });
    const list = await listTodayWfcClaims(
      own.context,
      own.userId,
      { outletId: s.world.outletA },
      atMinute(-60),
    );
    expect(list.map((row) => row.id)).toEqual([claim.id]);
    expect(
      (
        await checkInWfcClaim(
          own.context,
          own.userId,
          { claimId: claim.id },
          atMinute(5),
        )
      ).status,
    ).toBe("checked_in");
    const second = await paidClaim(s);
    expect(
      (
        await releaseNoShowWfcClaim(
          own.context,
          own.userId,
          { claimId: second.id },
          atMinute(45),
        )
      ).status,
    ).toBe("no_show");
  });
});

describe("the clock", () => {
  it("without an injected instant the database clock decides: tomorrow's slot is not open yet", async () => {
    const s = await shop();
    const claim = await paidClaim(s);
    expect(
      await failure(
        checkInWfcClaim(s.world.context, s.actor, { claimId: claim.id }),
      ),
    ).toMatchObject({ status: 409, code: "WFC_OUTSIDE_SLOT" });
    expect(
      await failure(
        releaseNoShowWfcClaim(s.world.context, s.actor, { claimId: claim.id }),
      ),
    ).toMatchObject({ status: 409, code: "WFC_TOO_EARLY" });
    expect(
      await listTodayWfcClaims(s.world.context, s.actor, {
        outletId: s.world.outletA,
      }),
    ).toEqual([]);
    expect((await rowOf(s.world, claim.id)).status).toBe("confirmed");
  });
});
