// Brief 1270 card W3: cancellation, refund and the refund guards of paid WFC
// passes, against PostgreSQL with the restricted app role (RLS forced). Only
// the payment gateway is a double; links, codes, refund requests and claims
// are the real rows. Each test makes its own tenant.
//
// Money rules proved here ("jangan sampai rugi"): staff never refund a pass by
// hand; a pass that holds its seat keeps its money; a cancellation refunds the
// price once and never more, whatever is replayed or raced; a late member
// cancel refunds nothing; a refund paid out moves the claim to `refunded`
// once; a provider refund revokes the pass and files nothing more.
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
import { eq } from "drizzle-orm";
import { env } from "../config/env.ts";
import { memberTenantContext, type MemberScope } from "../db/member-scope.ts";
import { withTenant } from "../db/tenant.ts";
import { db } from "../db/index.ts";
import { paymentIntents } from "../db/schema/payment.ts";
import {
  setPaymentGateway,
  type GatewayIntent,
  type GatewayIntentRequest,
  type PaymentGatewayPort,
} from "../services/payment-gateway.ts";
import {
  createRefund,
  listRefundablePayments,
  refundableBalance,
} from "../services/payment-admin.service.ts";
import { listRefundFollowups } from "../services/system-refund-followup.ts";
import { confirmPayment } from "../services/payment.service.ts";
import {
  handleWfcPaymentPaid,
  sweepWfcHolds,
} from "../services/wfc-payment-consumer.ts";
import {
  cancelMyWfcClaim,
  cancelWfcClaimByOutlet,
  handleWfcRefundEvent,
  WFC_MEMBER_REFUND_WINDOW_MS,
} from "../services/wfc-refund.service.ts";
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
const HOUR = 60 * MINUTE;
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
      providerRef: `FAKE-WFC3-${randomUUID()}`,
      instructions: { method: "qris", qrPayload: "00020101WFC", issuer: null },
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

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = error as { status?: number; code?: string };
    return { status: e.status, code: e.code };
  }
  throw new Error("Expected the call to be rejected, but it succeeded");
}

function wibDate(days: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: WIB }).format(
    new Date(Date.now() + days * 24 * 60 * MINUTE),
  );
}
const inDays = (days: number, time: string) =>
  new Date(`${wibDate(days)}T${time}:00+07:00`).toISOString();

async function seedActor(
  tenantId: string,
  permissions: string[],
  outletId: string | null = null,
): Promise<string> {
  const userId = randomUUID();
  const roleId = randomUUID();
  await owner.query(
    'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)',
    [userId, "WFC refund test", `${userId}@example.com`],
  );
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, permissions, allowed_scope_types)
     VALUES ($1, $2, $3, false, $4, '["tenant", "outlet"]')`,
    [
      roleId,
      tenantId,
      `WFC ${roleId.slice(0, 8)}`,
      JSON.stringify(permissions),
    ],
  );
  await owner.query(
    `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, $4, $5, now() - interval '1 minute', $2)`,
    [tenantId, userId, roleId, outletId ? "outlet" : "tenant", outletId],
  );
  return userId;
}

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

/** A settings version in force, approved by a second person. */
async function seedSettings(world: World, proposer: string, approver: string) {
  const row = {
    id: randomUUID(),
    tenant_id: world.tenantId,
    outlet_id: world.outletA,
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
      deadline_at: new Date(Date.now() + HOUR),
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

/** An outlet selling a Rp120.000 one-hour seat reservation on two seats. */
async function shop() {
  const world = await createWorld();
  const actor = await seedActor(world.tenantId, [
    "facility.config.manage",
    "facility.booth.operate",
  ]);
  const approver = await seedActor(world.tenantId, ["facility.config.manage"]);
  const zoneId = randomUUID();
  await q(
    world,
    `INSERT INTO floor_zones (id, tenant_id, outlet_id, name, payment_mode, hours, is_wfc)
     VALUES ($1, $2, $3, $4, 'pay_first', '[]', true)`,
    [zoneId, world.tenantId, world.outletA, `Zona ${short()}`],
  );
  const facilityId = await seedFacility(world, world.outletA, "coworking");
  for (const code of ["K1", "K2"])
    await createWfcSeat(world.context, actor, {
      outletId: world.outletA,
      zoneId,
      code,
    });
  await q(
    world,
    `INSERT INTO wfc_hourly_quotas (tenant_id, outlet_id, day_of_week, hour, seats, updated_by)
     SELECT $1, $2, d, h, 20, $3 FROM generate_series(0, 6) d, generate_series(0, 23) h`,
    [world.tenantId, world.outletA, actor],
  );
  const productId = randomUUID();
  await q(
    world,
    `INSERT INTO facility_products (id, tenant_id, outlet_id, facility_id, name, type, price_idr, sessions)
     VALUES ($1, $2, $3, $4, $5, 'single', 70000, 1)`,
    [productId, world.tenantId, world.outletA, facilityId, `WFC ${short()}`],
  );
  const [stamp] = await q<{ updated_at: Date }>(
    world,
    "SELECT updated_at FROM facility_products WHERE id = $1",
    [productId],
  );
  await setWfcProduct(world.context, actor, {
    productId,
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
    [productId],
  );
  await seedSettings(world, actor, approver);
  return { world, actor, productId };
}
type Shop = Awaited<ReturnType<typeof shop>>;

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

/** A held reservation `days` ahead at 10:00 WIB, with its link and code. */
async function hold(s: Shop, days = 3) {
  const scope = await member(s.world);
  const claim = await holdWfcSeat(scope, {
    productId: s.productId,
    startsAt: inDays(days, "10:00"),
  });
  const [row] = await q<{ payment_link_id: string; starts_at: Date }>(
    s.world,
    "SELECT payment_link_id, starts_at FROM wfc_seat_reservations WHERE id = $1",
    [claim.id],
  );
  const [code] = await q<{ id: string; provider_ref: string }>(
    s.world,
    "SELECT id, provider_ref FROM payment_intents WHERE payment_link_id = $1",
    [row!.payment_link_id],
  );
  return {
    claimId: claim.id,
    scope,
    linkId: row!.payment_link_id,
    intentId: code!.id,
    providerRef: code!.provider_ref,
    startsAt: row!.starts_at,
  };
}
type Held = Awaited<ReturnType<typeof hold>>;

/** The provider confirms the code, then the consumer settles it. */
async function pay(s: Shop, h: Held) {
  await receive(s, h);
  return settle(s, h);
}

/** The provider confirms the code (verified webhook); no event delivered yet. */
async function receive(s: Shop, h: Held) {
  const at = new Date();
  await confirmPayment(
    s.world.context,
    h.intentId,
    {
      source: "verified_webhook",
      method: "qris",
      amountIdr: PRICE,
      providerRef: h.providerRef,
      at: at.toISOString(),
      receivedAt: at,
    },
    { type: "system" },
    at,
  );
}

/** The `payment.paid` event of the code reaches the WFC consumer. */
function settle(s: Shop, h: Held) {
  return handleWfcPaymentPaid(s.world.context, {
    id: randomUUID(),
    name: "payment.paid",
    tenantId: s.world.tenantId,
    outletId: s.world.outletA,
    payload: { intentId: h.intentId, paymentLinkId: h.linkId },
  } as unknown as Parameters<typeof handleWfcPaymentPaid>[1]);
}

async function confirmed(s: Shop, days = 3) {
  const h = await hold(s, days);
  expect(await pay(s, h)).toBe("confirmed");
  return h;
}

const claimOf = async (s: Shop, claimId: string) =>
  (
    await q<{ status: string; paid_idr: string; refunded_idr: string }>(
      s.world,
      `SELECT status, paid_idr::text, refunded_idr::text
         FROM wfc_seat_reservations WHERE id = $1`,
      [claimId],
    )
  )[0]!;

const refundsOf = (s: Shop, linkId: string) =>
  q<{ id: string; amount_idr: string; requested_by: string }>(
    s.world,
    `SELECT r.id, r.amount_idr::text, r.requested_by
       FROM payment_refunds r
       JOIN payment_intents i ON i.tenant_id = r.tenant_id AND i.id = r.payment_intent_id
      WHERE i.payment_link_id = $1 ORDER BY r.created_at`,
    [linkId],
  );

const total = (rows: { amount_idr: string }[]) =>
  rows.reduce((sum, row) => sum + Number(row.amount_idr), 0);

/** The refund was paid out (as the payout would close it), then its event. */
async function completeRefund(s: Shop, h: Held, refundId: string) {
  await owner.query(
    `UPDATE payment_refunds
        SET status = 'approved', approved_by = $2, decided_at = now()
      WHERE id = $1 AND status = 'pending'`,
    [refundId, s.actor],
  );
  await owner.query(
    `UPDATE payment_refunds
        SET status = 'completed', completed_at = now()
      WHERE id = $1`,
    [refundId],
  );
  return handleWfcRefundEvent(s.world.context, {
    id: randomUUID(),
    name: "payment.refunded",
    tenantId: s.world.tenantId,
    outletId: s.world.outletA,
    payload: {
      refundId,
      paymentIntentId: h.intentId,
      amountIdr: PRICE,
      unallocatedFundId: null,
    },
  } as unknown as Parameters<typeof handleWfcRefundEvent>[1]);
}

/** The provider refunded `amount` of the code on its own, then its event. */
async function providerRefund(s: Shop, h: Held, amount: number) {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO payment_provider_refunds
       (id, tenant_id, outlet_id, payment_intent_id, provider, provider_refund_id,
        provider_payment_ref, amount_idr, source)
     VALUES ($1, $2, $3, $4, 'doit', $5, $6, $7, 'refund_webhook')`,
    [
      id,
      s.world.tenantId,
      s.world.outletA,
      h.intentId,
      `PR-${id}`,
      h.providerRef,
      amount,
    ],
  );
  return handleWfcRefundEvent(s.world.context, {
    id: randomUUID(),
    name: "payment.provider_refunded",
    tenantId: s.world.tenantId,
    outletId: s.world.outletA,
    payload: {
      providerRefundId: id,
      paymentIntentId: h.intentId,
      amountIdr: amount,
      refundedAt: new Date().toISOString(),
    },
  } as unknown as Parameters<typeof handleWfcRefundEvent>[1]);
}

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

// ---- staff never refund a pass by hand -------------------------------------

describe("the refund guards", () => {
  it("createRefund refuses a pass payment and the list hides it; a held pass keeps its money", async () => {
    const s = await shop();
    const h = await confirmed(s);
    const finance = await seedActor(s.world.tenantId, [
      "payment.reconcile",
      "payment.transaction.view",
    ]);
    const key = `wfc3-${randomUUID()}`;
    expect(
      await failure(
        createRefund(
          s.world.context,
          finance,
          {
            idempotencyKey: key,
            paymentIntentId: h.intentId,
            amountIdr: PRICE,
            reason: "Uji refund manual",
          } as never,
          key,
        ),
      ),
    ).toMatchObject({ status: 409, code: "REFUND_WFC_PASS" });
    expect(await refundsOf(s, h.linkId)).toEqual([]);
    const { payments } = await listRefundablePayments(
      s.world.context,
      finance,
      { outletId: s.world.outletA } as never,
    );
    expect(payments.map((p) => p.paymentIntentId)).not.toContain(h.intentId);
    expect(await capOf(s, h.intentId)).toBe(0n);
    expect(await claimOf(s, h.claimId)).toMatchObject({
      status: "confirmed",
      refunded_idr: "0",
    });
  });
});

// ---- member cancel -----------------------------------------------------------

describe("member cancel", () => {
  it("24 hours or more before the start: cancelled, one full refund; replays file nothing", async () => {
    const s = await shop();
    const h = await confirmed(s);
    const now = new Date(h.startsAt.getTime() - WFC_MEMBER_REFUND_WINDOW_MS);
    const view = await cancelMyWfcClaim(h.scope, h.claimId, now);
    expect(view.status).toBe("cancelled");
    const refunds = await refundsOf(s, h.linkId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      amount_idr: String(PRICE),
      requested_by: "system:wfc",
    });
    // Cancel again, replay the payment, run the sweep past every grace.
    await cancelMyWfcClaim(h.scope, h.claimId, now);
    expect(await pay(s, h)).toBe("unchanged");
    await sweepWfcHolds(s.world.context, new Date(Date.now() + 2 * HOUR));
    expect(total(await refundsOf(s, h.linkId))).toBe(PRICE);
    expect(await claimOf(s, h.claimId)).toMatchObject({
      status: "cancelled",
      paid_idr: String(PRICE),
      refunded_idr: "0",
    });
  });

  it("two cancels at once file one refund", async () => {
    const s = await shop();
    const h = await confirmed(s);
    const now = new Date(
      h.startsAt.getTime() - 2 * WFC_MEMBER_REFUND_WINDOW_MS,
    );
    const results = await Promise.allSettled([
      cancelMyWfcClaim(h.scope, h.claimId, now),
      cancelMyWfcClaim(h.scope, h.claimId, now),
    ]);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    expect(total(await refundsOf(s, h.linkId))).toBe(PRICE);
    expect((await refundsOf(s, h.linkId)).length).toBe(1);
  });

  it("less than 24 hours before the start: refused, the pass and its money stay", async () => {
    const s = await shop();
    const h = await confirmed(s);
    const now = new Date(
      h.startsAt.getTime() - WFC_MEMBER_REFUND_WINDOW_MS + MINUTE,
    );
    expect(await failure(cancelMyWfcClaim(h.scope, h.claimId, now))).toEqual({
      status: 409,
      code: "WFC_CANCEL_TOO_LATE",
    });
    expect(await claimOf(s, h.claimId)).toMatchObject({ status: "confirmed" });
    expect(await refundsOf(s, h.linkId)).toEqual([]);
  });

  it("another member's pass is not found and does not change", async () => {
    const s = await shop();
    const h = await confirmed(s);
    const other = await member(s.world);
    expect(await failure(cancelMyWfcClaim(other, h.claimId))).toMatchObject({
      status: 404,
    });
    expect(await claimOf(s, h.claimId)).toMatchObject({ status: "confirmed" });
    expect(await refundsOf(s, h.linkId)).toEqual([]);
  });

  it("an unpaid hold is released with no money; a payment after it is refunded once", async () => {
    const s = await shop();
    const h = await hold(s);
    const view = await cancelMyWfcClaim(h.scope, h.claimId);
    expect(view.status).toBe("cancelled");
    expect(await refundsOf(s, h.linkId)).toEqual([]);
    expect(await pay(s, h)).toBe("late_refund_requested");
    expect(await pay(s, h)).toBe("unchanged");
    expect(total(await refundsOf(s, h.linkId))).toBe(PRICE);
  });

  it("an edge process cancels nothing", async () => {
    const s = await shop();
    const h = await confirmed(s);
    process.env.EDGE_MODE = "true";
    expect(await failure(cancelMyWfcClaim(h.scope, h.claimId))).toMatchObject({
      status: 403,
      code: "WFC_NEEDS_CLOUD",
    });
    expect(await claimOf(s, h.claimId)).toMatchObject({ status: "confirmed" });
  });
});

// ---- outlet cancel -----------------------------------------------------------

describe("outlet cancel", () => {
  it("before the start: full refund, even within 24 hours", async () => {
    const s = await shop();
    const h = await confirmed(s);
    const now = new Date(h.startsAt.getTime() - HOUR);
    expect(
      await cancelWfcClaimByOutlet(
        s.world.context,
        s.actor,
        { claimId: h.claimId, reason: "Listrik padam" },
        now,
      ),
    ).toEqual({ id: h.claimId, status: "cancelled" });
    expect(total(await refundsOf(s, h.linkId))).toBe(PRICE);
  });

  it("refused without the permission and after the start", async () => {
    const s = await shop();
    const h = await confirmed(s);
    const cashier = await seedActor(s.world.tenantId, [
      "facility.booth.operate",
    ]);
    expect(
      await failure(
        cancelWfcClaimByOutlet(s.world.context, cashier, {
          claimId: h.claimId,
          reason: "Uji",
        }),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await failure(
        cancelWfcClaimByOutlet(
          s.world.context,
          s.actor,
          { claimId: h.claimId, reason: "Uji" },
          new Date(h.startsAt.getTime() + MINUTE),
        ),
      ),
    ).toEqual({ status: 409, code: "WFC_CLAIM_STARTED" });
    expect(await claimOf(s, h.claimId)).toMatchObject({ status: "confirmed" });
    expect(await refundsOf(s, h.linkId)).toEqual([]);
  });
});

// ---- refund events -----------------------------------------------------------

describe("refund events", () => {
  it("a refund paid out moves the cancelled pass to refunded once", async () => {
    const s = await shop();
    const h = await confirmed(s);
    await cancelMyWfcClaim(
      h.scope,
      h.claimId,
      new Date(h.startsAt.getTime() - 2 * WFC_MEMBER_REFUND_WINDOW_MS),
    );
    const [refund] = await refundsOf(s, h.linkId);
    expect(await completeRefund(s, h, refund!.id)).toBe("refunded");
    expect(await claimOf(s, h.claimId)).toEqual({
      status: "refunded",
      paid_idr: String(PRICE),
      refunded_idr: String(PRICE),
    });
    expect(await completeRefund(s, h, refund!.id)).toBe("unchanged");
    expect(total(await refundsOf(s, h.linkId))).toBe(PRICE);
  });

  it("a full provider refund revokes the pass; nothing more is filed", async () => {
    const s = await shop();
    const h = await confirmed(s);
    expect(await providerRefund(s, h, PRICE)).toBe("revoked");
    expect(await claimOf(s, h.claimId)).toEqual({
      status: "refunded",
      paid_idr: String(PRICE),
      refunded_idr: String(PRICE),
    });
    await sweepWfcHolds(s.world.context, new Date(Date.now() + 2 * HOUR));
    expect(await refundsOf(s, h.linkId)).toEqual([]);
  });

  it("a partial provider refund before the start cancels the pass and files no refund", async () => {
    const s = await shop();
    const h = await confirmed(s);
    expect(await providerRefund(s, h, 50_000)).toBe("revoked");
    expect(await claimOf(s, h.claimId)).toEqual({
      status: "cancelled",
      paid_idr: String(PRICE),
      refunded_idr: "50000",
    });
    await sweepWfcHolds(s.world.context, new Date(Date.now() + 2 * HOUR));
    expect(await refundsOf(s, h.linkId)).toEqual([]);
    // The member cannot cancel it again for the rest.
    await cancelMyWfcClaim(
      h.scope,
      h.claimId,
      new Date(h.startsAt.getTime() - 2 * WFC_MEMBER_REFUND_WINDOW_MS),
    );
    expect(await refundsOf(s, h.linkId)).toEqual([]);
  });

  it("an edge process ignores refund events", async () => {
    const s = await shop();
    const h = await confirmed(s);
    process.env.EDGE_MODE = "true";
    expect(await providerRefund(s, h, PRICE)).toBe("ignored");
    delete process.env.EDGE_MODE;
    expect(await claimOf(s, h.claimId)).toMatchObject({ status: "confirmed" });
  });
});

// ---- architect review P1: a provider refund before the seat is issued ------

describe("a provider refund before settlement", () => {
  for (const amount of [PRICE, 50_000])
    it(`refunded ${amount} by the provider while pending: no seat, refunds stop at what is left`, async () => {
      const s = await shop();
      const h = await hold(s);
      await receive(s, h);
      expect(await providerRefund(s, h, amount)).toBe("unchanged");
      const first = await settle(s, h);
      expect(first).not.toBe("confirmed");
      expect(await settle(s, h)).toBe("unchanged");
      await sweepWfcHolds(s.world.context, new Date(Date.now() + 2 * HOUR));
      expect((await claimOf(s, h.claimId)).status).toBe("cancelled");
      // The provider's refund plus ours never exceed what was paid.
      expect(total(await refundsOf(s, h.linkId))).toBe(PRICE - amount);
      expect((await refundsOf(s, h.linkId)).length).toBe(
        amount === PRICE ? 0 : 1,
      );
    });

  it("the sweep settling it past the grace issues no seat either", async () => {
    const s = await shop();
    const h = await hold(s);
    await receive(s, h);
    await providerRefund(s, h, PRICE);
    // No event delivered: the sweep settles the paid code past the grace.
    await sweepWfcHolds(s.world.context, new Date(Date.now() + 2 * HOUR));
    await sweepWfcHolds(s.world.context, new Date(Date.now() + 3 * HOUR));
    expect((await claimOf(s, h.claimId)).status).toBe("cancelled");
    expect(await refundsOf(s, h.linkId)).toEqual([]);
  });
});

// ---- architect review P2 (CTO decision) ---------------------------------------

const financeOf = (s: Shop) =>
  seedActor(s.world.tenantId, [
    "payment.reconcile",
    "payment.transaction.view",
  ]);

const manualRefund = (
  s: Shop,
  actor: string,
  intentId: string,
  amountIdr: number,
) => {
  const key = `wfc3-${randomUUID()}`;
  return createRefund(
    s.world.context,
    actor,
    {
      idempotencyKey: key,
      paymentIntentId: intentId,
      amountIdr,
      reason: "Sisa refund pass WFC",
    } as never,
    key,
  );
};

describe("Finance and the rest of a cancelled pass", () => {
  it("a failed WFC refund is on the follow-up list", async () => {
    const s = await shop();
    const h = await confirmed(s);
    await cancelMyWfcClaim(
      h.scope,
      h.claimId,
      new Date(h.startsAt.getTime() - 2 * WFC_MEMBER_REFUND_WINDOW_MS),
    );
    const [refund] = await refundsOf(s, h.linkId);
    await owner.query(
      `UPDATE payment_refunds SET status = 'failed', failure_reason = 'approval_expired'
        WHERE id = $1`,
      [refund!.id],
    );
    const { data } = await listRefundFollowups(
      s.world.context,
      await financeOf(s),
      { limit: 20 } as never,
    );
    expect(data.map((row) => row.id)).toContain(refund!.id);
  });

  it("refunds exactly what the provider left of a cancelled pass, never 1 more", async () => {
    const s = await shop();
    const h = await confirmed(s);
    // The provider gave back PRICE - 50.000; the pass is cancelled.
    expect(await providerRefund(s, h, PRICE - 50_000)).toBe("revoked");
    const finance = await financeOf(s);
    expect(
      await failure(manualRefund(s, finance, h.intentId, 50_001)),
    ).toMatchObject({ status: 409, code: "REFUND_WFC_PASS" });
    await manualRefund(s, finance, h.intentId, 50_000);
    expect(total(await refundsOf(s, h.linkId))).toBe(50_000);
    expect(
      await failure(manualRefund(s, finance, h.intentId, 1)),
    ).toMatchObject({ status: 409, code: "REFUND_WFC_PASS" });
  });

  it("two requests at once never pass the rest", async () => {
    const s = await shop();
    const h = await confirmed(s);
    await providerRefund(s, h, PRICE - 50_000);
    const finance = await financeOf(s);
    const results = await Promise.allSettled([
      manualRefund(s, finance, h.intentId, 30_000),
      manualRefund(s, finance, h.intentId, 30_000),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(total(await refundsOf(s, h.linkId))).toBe(30_000);
  });

  it("a pass whose rest is already filed by the system gets nothing more", async () => {
    const s = await shop();
    const h = await confirmed(s);
    await cancelMyWfcClaim(
      h.scope,
      h.claimId,
      new Date(h.startsAt.getTime() - 2 * WFC_MEMBER_REFUND_WINDOW_MS),
    );
    expect(
      await failure(manualRefund(s, await financeOf(s), h.intentId, 1)),
    ).toMatchObject({ status: 409, code: "REFUND_WFC_PASS" });
    expect(total(await refundsOf(s, h.linkId))).toBe(PRICE);
  });
});

// ---- architect review P3 ------------------------------------------------------

describe("outlet cancel reveals nothing and maps the start guard", () => {
  it("a manager of another outlet gets the same 404 as for a missing claim", async () => {
    const s = await shop();
    const h = await confirmed(s);
    const elsewhere = await seedActor(
      s.world.tenantId,
      ["facility.config.manage"],
      s.world.outletB,
    );
    const asked = (claimId: string) =>
      failure(
        cancelWfcClaimByOutlet(s.world.context, elsewhere, {
          claimId,
          reason: "Uji",
        }),
      );
    const missing = await asked(randomUUID());
    expect(missing).toMatchObject({ status: 404 });
    expect(await asked(h.claimId)).toEqual(missing);
    expect(await claimOf(s, h.claimId)).toMatchObject({ status: "confirmed" });
    expect(await refundsOf(s, h.linkId)).toEqual([]);
  });

  it("a slot the database clock says has started is a 409, not a 500", async () => {
    const s = await shop();
    const h = await confirmed(s);
    // The slot began a minute ago by the database clock (fixture: no guard).
    const client = await owner.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `UPDATE wfc_seat_reservations
            SET slot = tstzrange(now() - interval '1 minute', now() + interval '59 minutes', '[)')
          WHERE id = $1`,
        [h.claimId],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    const appClock = new Date(Date.now() - 2 * WFC_MEMBER_REFUND_WINDOW_MS);
    expect(
      await failure(
        cancelWfcClaimByOutlet(
          s.world.context,
          s.actor,
          { claimId: h.claimId, reason: "Uji" },
          appClock,
        ),
      ),
    ).toEqual({ status: 409, code: "WFC_CLAIM_STARTED" });
    expect(
      await failure(cancelMyWfcClaim(h.scope, h.claimId, appClock)),
    ).toEqual({ status: 409, code: "WFC_CLAIM_STARTED" });
    expect(await claimOf(s, h.claimId)).toMatchObject({ status: "confirmed" });
    expect(await refundsOf(s, h.linkId)).toEqual([]);
  });
});
