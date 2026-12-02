// Monthly WFC pass (brief 1270 card W4; decision 28 §3, brief 1274 "Tambahan 2
// Des"): a member prepays one period online and books off-peak visits on it.
// Rules ("jangan sampai rugi": when in doubt, the rule that limits):
//
// - Sold like a W2 pass: cloud only, member only, flag and complete settings
//   (`assertWfcSalesOpen`), QRIS only (sealed link token, the server issues the
//   code), hold 45 min on a 30 min link, hold first and link after. One unpaid
//   pass per member (unique index). The price is the product's own: seat fee
//   + credit x visits, never a daily price times the days.
// - Period: `WFC_MONTHLY_PERIOD_DAYS` business dates from the start. Renewal is
//   by hand: the new period starts the day after the live one ends (today when
//   none is live). At most one period is paid ahead; two renewals at once
//   cannot both win (exclusion constraint). What is left at the end lapses.
// - Floor (W1b): the settings version of the period's first business date,
//   worst case (`checkWfcMonthlyFloor`): every visit used in full, all of them
//   off-peak, every visit's credit spent. A pass sold keeps its snapshot.
// - Settlement mirrors wfc-payment-consumer.ts: on time (paid before the hold
//   ran out, full link, link never cancelled, sales still on) the pass becomes
//   active; anything else cancels it, records the money and files one full
//   refund through WS-05 (`requestLateRefund`, one per paid code). Lock order
//   link -> pass; `app.wfc_membership_guard` proves the link.
// - Visits: a seat claim of kind `monthly` on an active pass, inside its
//   period, at most one a business day and at most `visits` per period (a
//   cancelled visit gives its turn back), entirely off-peak (a zone without a
//   peak schedule is refused), inside the open hours, through the same hourly
//   quota and seat exclusion as every claim. Born `confirmed`, no money: the
//   visit carries the credit of that day as data only (the ledger is W11).
//   The claim guard re-checks all of it under the pass's row lock.
// - Refund of a pass, its journal and recognition at the end of the period
//   are card W3 (the pass's `refunded_idr` stays 0 until then).
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  lte,
  ne,
  sql,
} from "drizzle-orm";
import {
  idr,
  outletIdSchema,
  type ScopedTenantContext,
  type z,
} from "@starter/shared/core";
import type { EventEnvelope } from "@starter/shared/events";
import { createPaymentIntentInputSchema } from "@starter/shared/payment";
import {
  bookWfcVisitSchema,
  buyWfcMembershipSchema,
  checkWfcMonthlyFloor,
  WFC_HOLD_MINUTES,
  WFC_LINK_MINUTES,
  WFC_LIVE_MEMBERSHIP_STATUSES,
  WFC_MONTHLY_PERIOD_DAYS,
  WFC_PAYMENT_METHOD,
  wfcMembershipSchema,
  type BookWfcVisitInput,
  type BuyWfcMembershipInput,
  type WfcClaim,
  type WfcMembership,
  type WfcPaymentCode,
} from "@starter/shared/wfc";
import { eqId } from "../db/branded-ids.ts";
import { db } from "../db/index.ts";
import { withMemberScope, type MemberScope } from "../db/member-scope.ts";
import { facilityProducts, wifiPolicies } from "../db/schema/facility.ts";
import { paymentIntents, paymentLinks } from "../db/schema/payment.ts";
import { wfcMemberships } from "../db/schema/wfc-membership.ts";
import { wfcSeatReservations } from "../db/schema/wfc-seat.ts";
import { withTenant } from "../db/tenant.ts";
import { HttpError } from "../lib/http-error.ts";
import { logger } from "../lib/logger.ts";
import { openSecret, sealSecret } from "../lib/secrets.ts";
import {
  auditFacility,
  notFound,
  pgErrorCode,
  type Tx,
} from "./facility-shared.ts";
import { readDbClock } from "./access.service.ts";
import { resolveOperatingHoursOn } from "./facility-hours-versions.service.ts";
import {
  cancelPaymentLinkInTx,
  createIntent,
  createPaymentLink,
  readIntentView,
} from "./payment.service.ts";
import {
  closeLateRefund,
  isLockError,
  PAID_INTENT_STATUSES,
  requestLateRefund,
  WFC_LATE_REFUND_PREFIX,
  WFC_SETTLE_GRACE_MS,
  type WfcPaymentOutcome,
  type WfcSweepResult,
} from "./wfc-payment-consumer.ts";
import {
  assertCloud,
  assertQrisReady,
  assertQuota,
  claimsOverlapping,
  loadOutletClock,
  localDate,
  memberProfileId,
  planSlot,
  seatCodeOf,
  sellableSeats,
  slotPeakMinutes,
  toClaim,
  toCode,
  WFC_LINK_CREATED_BY,
  wfcEdgeProcess,
  type SeatCandidate,
} from "./wfc-sale.service.ts";
import { assertWfcSalesOpen, wfcSalesEnabled } from "./wfc-sales-gate.ts";
import { lockOutletSeats } from "./wfc-seat.service.ts";
import { outletServiceChargeBp } from "./wfc-settings.service.ts";
import {
  findWfcSettings,
  wfcBusinessDate,
  wfcConfigIncomplete,
} from "./wfc-settings.ts";

type PassRow = typeof wfcMemberships.$inferSelect;
type ProductRow = typeof facilityProducts.$inferSelect;
type LinkRow = typeof paymentLinks.$inferSelect;
type IntentRow = typeof paymentIntents.$inferSelect;

const RETURN_PATH = "/wfc";
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const PG_EXCLUSION_VIOLATION = "23P01";
const PG_UNIQUE_VIOLATION = "23505";
const SWEEP_BATCH = 100;

/** AAD of a pass's sealed link token (also in the re-seal registry). */
export const wfcMembershipLinkSealAad = (tenantId: string, passId: string) =>
  `wfc-membership-link:${tenantId}:${passId}`;

function parseInput<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new HttpError(400, "VALIDATION_FAILED", "Input tidak valid.");
  return result.data;
}

const conflict = (code: string, message: string) =>
  new HttpError(409, code, message);
const holdOpen = () =>
  conflict(
    "WFC_HOLD_OPEN",
    "Selesaikan atau tunggu pembayaran pass bulanan sebelumnya berakhir.",
  );
const passQueued = () =>
  conflict(
    "WFC_MEMBERSHIP_QUEUED",
    "Periode berikutnya sudah dibeli. Perpanjang lagi setelah periode itu mulai.",
  );
const periodTaken = () =>
  conflict(
    "WFC_MEMBERSHIP_OVERLAP",
    "Periode pass bulanan ini bertabrakan dengan pass lain. Coba lagi.",
  );
const passInactive = () =>
  conflict("WFC_MEMBERSHIP_INACTIVE", "Pass bulanan ini belum aktif.");
const passRefunded = () =>
  conflict(
    "WFC_MEMBERSHIP_REFUNDED",
    "Pembayaran pass bulanan ini sudah dikembalikan, jadi tidak bisa dipakai lagi.",
  );
const noVisitLeft = () =>
  conflict(
    "WFC_NO_VISIT_LEFT",
    "Jatah kunjungan pass bulanan ini sudah habis.",
  );
const visitToday = () =>
  conflict(
    "WFC_VISIT_TAKEN_TODAY",
    "Pass bulanan hanya untuk satu kunjungan per hari.",
  );
const seatTaken = () =>
  conflict("WFC_SEAT_TAKEN", "Kursi ini sudah dipesan untuk jam itu.");
const noSeat = () =>
  conflict("WFC_NO_SEAT", "Tidak ada kursi WFC yang kosong untuk jam itu.");
const slotInvalid = (message: string) =>
  new HttpError(422, "WFC_SLOT_INVALID", message);
const paymentUnavailable = () =>
  new HttpError(
    503,
    "WFC_PAYMENT_UNAVAILABLE",
    "Pembayaran QRIS sedang tidak tersedia. Coba lagi nanti.",
  );

/** `date` (YYYY-MM-DD) plus `days` calendar days. */
function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  return new Date(Date.UTC(year, month - 1, day) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

const livePass = () =>
  inArray(wfcMemberships.status, [...WFC_LIVE_MEMBERSHIP_STATUSES]);

/**
 * The clock of these changes: the database's, unless a test injects an
 * instant (as W5's). Read after the locks a change takes, so a caller that
 * waited on one acts at the later instant (W4 review P3).
 */
const clockOf = async (tx: Tx, at: Date | undefined): Promise<Date> =>
  at ?? (await readDbClock(tx));

// ---- Reads ------------------------------------------------------------------

async function visitsUsed(
  tx: Tx,
  context: ScopedTenantContext,
  passId: string,
): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(wfcSeatReservations)
    .where(
      and(
        eq(wfcSeatReservations.tenantId, context.tenant.tenantId),
        eq(wfcSeatReservations.membershipId, passId),
        ne(wfcSeatReservations.status, "cancelled"),
      ),
    );
  return Number(row?.count ?? 0);
}

/**
 * Whether money left the pass's link (W4 review P2): a refund of ours that did
 * not fail (not of a parked fund) or any refund the provider made on its own.
 * Same rule as the claim guard's, which has the last word.
 */
async function passLinkRefunded(
  tx: Tx,
  context: ScopedTenantContext,
  linkId: string,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM payment_intents i
       WHERE i.tenant_id = ${context.tenant.tenantId}
         AND i.payment_link_id = ${linkId}::uuid
         AND (EXISTS (SELECT 1 FROM payment_refunds r
                       WHERE r.tenant_id = i.tenant_id
                         AND r.payment_intent_id = i.id
                         AND r.status <> 'failed'
                         AND r.unallocated_fund_id IS NULL)
              OR EXISTS (SELECT 1 FROM payment_provider_refunds p
                          WHERE p.tenant_id = i.tenant_id
                            AND p.payment_intent_id = i.id))
    ) AS refunded
  `);
  return result.rows[0]?.refunded === true;
}

function toMembership(
  row: PassRow,
  used: number,
  payment: WfcPaymentCode | null,
): WfcMembership {
  return wfcMembershipSchema.parse({
    id: row.id,
    outletId: row.outletId,
    productId: row.productId,
    status: row.status,
    startsOn: row.startsOn,
    endsOn: row.endsOn,
    visits: row.visits,
    visitsUsed: used,
    visitMinutes: row.visitMinutes,
    priceIdr: row.priceIdr,
    seatFeeIdr: row.seatFeeIdr,
    creditPerVisitIdr: row.creditIdr,
    paidIdr: row.paidIdr,
    holdExpiresAt: row.holdExpiresAt?.toISOString() ?? null,
    payment: row.status === "pending_payment" ? payment : null,
  });
}

async function loadOwnPass(
  tx: Tx,
  scope: MemberScope,
  passId: string,
  lock = false,
): Promise<PassRow> {
  const query = tx
    .select()
    .from(wfcMemberships)
    .where(
      and(
        eq(wfcMemberships.tenantId, scope.context.tenant.tenantId),
        eq(wfcMemberships.id, passId),
        eq(wfcMemberships.customerProfileId, memberProfileId(scope)),
      ),
    )
    .limit(1);
  const [row] = lock ? await query.for("update") : await query;
  if (!row) throw notFound("Pass bulanan");
  return row;
}

/** One pass of the member, with its QRIS code while unpaid. */
export async function getWfcMembership(
  scope: MemberScope,
  passId: string,
  at?: Date,
): Promise<WfcMembership> {
  const { row, used, now } = await withMemberScope(db, scope, async (tx) => {
    const found = await loadOwnPass(tx, scope, passId);
    return {
      row: found,
      used: await visitsUsed(tx, scope.context, found.id),
      now: await clockOf(tx, at),
    };
  });
  return toMembership(row, used, await latestPassCode(scope.context, row, now));
}

/** The member's passes, newest period first (at most 24). */
export async function listMyWfcMemberships(
  scope: MemberScope,
  at?: Date,
): Promise<WfcMembership[]> {
  const { rows, now } = await withMemberScope(db, scope, async (tx) => {
    const passes = await tx
      .select()
      .from(wfcMemberships)
      .where(
        and(
          eq(wfcMemberships.tenantId, scope.context.tenant.tenantId),
          eq(wfcMemberships.customerProfileId, memberProfileId(scope)),
        ),
      )
      .orderBy(desc(wfcMemberships.startsOn), desc(wfcMemberships.createdAt))
      .limit(24);
    return {
      rows: await Promise.all(
        passes.map(async (pass) => ({
          pass,
          used: await visitsUsed(tx, scope.context, pass.id),
        })),
      ),
      now: await clockOf(tx, at),
    };
  });
  return Promise.all(
    rows.map(async ({ pass, used }) =>
      toMembership(
        pass,
        used,
        pass.status === "pending_payment"
          ? await latestPassCode(scope.context, pass, now)
          : null,
      ),
    ),
  );
}

// ---- Payment code -------------------------------------------------------------

/** The newest code of the pass's link, stored state only (no provider call). */
async function latestPassCode(
  context: ScopedTenantContext,
  pass: PassRow,
  now: Date,
): Promise<WfcPaymentCode | null> {
  if (pass.paymentLinkId === null || pass.paymentLinkTokenSealed === null)
    return null;
  const linkId = pass.paymentLinkId;
  const [intent] = await withTenant(db, context, (tx) =>
    tx
      .select({ id: paymentIntents.id })
      .from(paymentIntents)
      .where(
        and(
          eq(paymentIntents.tenantId, context.tenant.tenantId),
          eq(paymentIntents.paymentLinkId, linkId),
        ),
      )
      .orderBy(desc(paymentIntents.createdAt))
      .limit(1),
  );
  if (!intent) return null;
  try {
    const token = openSecret(
      pass.paymentLinkTokenSealed,
      wfcMembershipLinkSealAad(context.tenant.tenantId, pass.id),
    );
    return toCode(await readIntentView(context, token, intent.id, now));
  } catch {
    return null;
  }
}

/** Issues (or returns the live) QRIS code of a held pass; null on failure. */
async function issuePassQris(
  context: ScopedTenantContext,
  pass: PassRow,
  now: Date,
): Promise<WfcPaymentCode | null> {
  if (pass.paymentLinkTokenSealed === null || pass.paymentLinkId === null)
    return null;
  const linkId = pass.paymentLinkId;
  const token = openSecret(
    pass.paymentLinkTokenSealed,
    wfcMembershipLinkSealAad(context.tenant.tenantId, pass.id),
  );
  const live = await latestPassCode(context, pass, now);
  if (live && (live.status === "pending" || live.status === "paid"))
    return live;
  const count = await withTenant(db, context, async (tx) => {
    const [row] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(paymentIntents)
      .where(
        and(
          eq(paymentIntents.tenantId, context.tenant.tenantId),
          eq(paymentIntents.paymentLinkId, linkId),
        ),
      );
    return Number(row?.count ?? 0);
  });
  const minute = Math.floor(now.getTime() / MINUTE_MS);
  try {
    const intent = await createIntent(
      context,
      token,
      createPaymentIntentInputSchema.parse({
        method: WFC_PAYMENT_METHOD,
        channelCode: null,
        idempotencyKey: `wfc-pass:${pass.id}:${count}:${minute}`,
      }),
      now,
    );
    return toCode(intent);
  } catch (error) {
    logger.warn(
      { passId: pass.id, code: (error as { code?: unknown }).code },
      "WFC monthly QRIS code not issued",
    );
    return null;
  }
}

// ---- Buy and renew ------------------------------------------------------------

async function loadMonthlyProduct(
  tx: Tx,
  context: ScopedTenantContext,
  productId: string,
): Promise<ProductRow> {
  const [row] = await tx
    .select()
    .from(facilityProducts)
    .where(
      and(
        eq(facilityProducts.tenantId, context.tenant.tenantId),
        eq(facilityProducts.id, productId),
      ),
    )
    .limit(1);
  if (
    !row ||
    !row.isActive ||
    row.wfcKind !== "monthly" ||
    row.wfcAccess !== "off_peak" ||
    row.seatFeeIdr === null ||
    row.creditIdr === null ||
    row.durationMinutes === null
  )
    throw notFound("Produk WFC");
  return row;
}

/**
 * An off-peak pass needs off-peak hours to be used in: at least one sellable
 * seat sits in a zone with a peak schedule (no schedule: unproven, refused).
 */
async function assertOffPeakKnown(
  tx: Tx,
  context: ScopedTenantContext,
  outletId: string,
): Promise<void> {
  const zones = [
    ...new Set(
      (await sellableSeats(tx, context, outletId)).map((s) => s.zoneId),
    ),
  ];
  const [policy] =
    zones.length === 0
      ? []
      : await tx
          .select({ id: wifiPolicies.id })
          .from(wifiPolicies)
          .where(
            and(
              eq(wifiPolicies.tenantId, context.tenant.tenantId),
              eqId(wifiPolicies.outletId, outletId),
              inArray(wifiPolicies.zoneId, zones),
            ),
          )
          .limit(1);
  if (!policy) throw slotInvalid("Jam sepi outlet ini belum diatur.");
}

/**
 * Step 1: the pass, `pending_payment`, every rule checked under the outlet
 * lock. Returns the pass, or the member's open hold of the same product (a
 * retry), or throws.
 */
async function insertPassHold(
  scope: MemberScope,
  input: z.output<typeof buyWfcMembershipSchema>,
  at: Date | undefined,
): Promise<{ pass: PassRow; now: Date }> {
  const context = scope.context;
  const profileId = memberProfileId(scope);
  return withMemberScope(db, scope, async (tx) => {
    const preview = await loadMonthlyProduct(tx, context, input.productId);
    const outletId = preview.outletId;
    await lockOutletSeats(tx, context, outletId);
    const now = await clockOf(tx, at);
    await assertWfcSalesOpen(tx, context, outletId, now);
    const product = await loadMonthlyProduct(tx, context, input.productId);
    const [open] = await tx
      .select()
      .from(wfcMemberships)
      .where(
        and(
          eq(wfcMemberships.tenantId, context.tenant.tenantId),
          eq(wfcMemberships.customerProfileId, profileId),
          eq(wfcMemberships.status, "pending_payment"),
        ),
      )
      .limit(1);
    if (open) {
      if (open.productId === product.id) return { pass: open, now };
      throw holdOpen();
    }
    const today = await wfcBusinessDate(tx, context, outletId, now);
    const [latest] = await tx
      .select()
      .from(wfcMemberships)
      .where(
        and(
          eq(wfcMemberships.tenantId, context.tenant.tenantId),
          eqId(wfcMemberships.outletId, outletId),
          eq(wfcMemberships.customerProfileId, profileId),
          livePass(),
        ),
      )
      .orderBy(desc(wfcMemberships.endsOn))
      .limit(1);
    // At most one period paid ahead: renew again once it has started.
    if (latest && latest.startsOn > today) throw passQueued();
    const startsOn =
      latest && latest.endsOn >= today ? addDays(latest.endsOn, 1) : today;
    const endsOn = addDays(startsOn, WFC_MONTHLY_PERIOD_DAYS - 1);
    const settings = await findWfcSettings(tx, context, outletId, startsOn);
    if (!settings) throw wfcConfigIncomplete();
    await assertOffPeakKnown(tx, context, outletId);
    const floor = checkWfcMonthlyFloor(
      settings,
      {
        seatFeeIdr: product.seatFeeIdr!,
        creditIdr: product.creditIdr!,
        visits: product.sessions,
      },
      product.durationMinutes!,
      await outletServiceChargeBp(tx, context, outletId, today),
    );
    if (!floor.ok)
      throw new HttpError(
        422,
        "WFC_PRICE_BELOW_FLOOR",
        "Pass bulanan ini belum bisa dijual.",
      );
    try {
      const [pass] = await tx
        .insert(wfcMemberships)
        .values({
          tenantId: context.tenant.tenantId,
          outletId: outletIdSchema.parse(outletId),
          productId: product.id,
          customerProfileId: profileId,
          status: "pending_payment",
          startsOn,
          endsOn,
          visits: product.sessions,
          visitMinutes: product.durationMinutes!,
          seatFeeIdr: idr(product.seatFeeIdr!),
          creditIdr: idr(product.creditIdr!),
          priceIdr: idr(product.priceIdr),
          settingsVersionId: settings.id,
          floorIdr: idr(floor.floorIdr),
          holdExpiresAt: new Date(now.getTime() + WFC_HOLD_MINUTES * MINUTE_MS),
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!pass) throw new Error("WFC pass insert returned no row");
      await auditFacility(tx, context, null, now, {
        action: "wfc.membership_held",
        objectType: "wfc_membership",
        objectId: pass.id,
        outletId,
        before: null,
        after: {
          status: pass.status,
          startsOn: pass.startsOn,
          endsOn: pass.endsOn,
          visits: pass.visits,
          priceIdr: pass.priceIdr,
          seatFeeIdr: pass.seatFeeIdr,
          creditIdr: pass.creditIdr,
          renewal: latest !== undefined,
        },
      });
      return { pass, now };
    } catch (error) {
      const code = pgErrorCode(error);
      if (code === PG_EXCLUSION_VIOLATION) throw periodTaken();
      if (code === PG_UNIQUE_VIOLATION) throw holdOpen();
      throw error;
    }
  });
}

/** Releases a hold whose link could not be opened or attached. */
async function releasePassHold(
  context: ScopedTenantContext,
  passId: string,
  now: Date,
): Promise<void> {
  await withTenant(db, context, async (tx) => {
    const [pass] = await tx
      .select()
      .from(wfcMemberships)
      .where(
        and(
          eq(wfcMemberships.tenantId, context.tenant.tenantId),
          eq(wfcMemberships.id, passId),
          eq(wfcMemberships.status, "pending_payment"),
        ),
      )
      .for("update");
    if (!pass || pass.paymentLinkId !== null) return;
    await tx
      .update(wfcMemberships)
      .set({ status: "cancelled", holdExpiresAt: null, updatedAt: now })
      .where(
        and(
          eq(wfcMemberships.tenantId, context.tenant.tenantId),
          eq(wfcMemberships.id, pass.id),
        ),
      );
  });
}

/** Step 2: the pass's link at the full price, attached link -> pass. */
async function attachPassLink(
  context: ScopedTenantContext,
  pass: PassRow,
  now: Date,
): Promise<PassRow> {
  let opened: Awaited<ReturnType<typeof createPaymentLink>>;
  try {
    opened = await createPaymentLink(
      context,
      {
        outletId: outletIdSchema.parse(pass.outletId),
        reference: `WFCM-${pass.id.replaceAll("-", "").slice(0, 11).toUpperCase()}`,
        tableLabel: null,
        pax: null,
        subtotalIdr: pass.priceIdr,
        discountIdr: idr(0),
        serviceChargeIdr: idr(0),
        taxIdr: idr(0),
        roundingIdr: idr(0),
        totalIdr: pass.priceIdr,
        returnPath: RETURN_PATH,
        expiresInMinutes: WFC_LINK_MINUTES,
      },
      WFC_LINK_CREATED_BY,
      now,
    );
  } catch {
    await releasePassHold(context, pass.id, now);
    throw paymentUnavailable();
  }
  const attached = await withTenant(db, context, async (tx) => {
    await tx
      .select({ id: paymentLinks.id })
      .from(paymentLinks)
      .where(
        and(
          eq(paymentLinks.tenantId, context.tenant.tenantId),
          eq(paymentLinks.id, opened.linkId),
        ),
      )
      .for("update");
    const [locked] = await tx
      .select()
      .from(wfcMemberships)
      .where(
        and(
          eq(wfcMemberships.tenantId, context.tenant.tenantId),
          eq(wfcMemberships.id, pass.id),
        ),
      )
      .for("update");
    if (
      !locked ||
      locked.status !== "pending_payment" ||
      locked.paymentLinkId !== null
    ) {
      await cancelPaymentLinkInTx(tx, context, {
        linkId: opened.linkId,
        now,
        reason: "wfc_hold_closed",
      });
      return null;
    }
    const [row] = await tx
      .update(wfcMemberships)
      .set({
        paymentLinkId: opened.linkId,
        paymentLinkTokenSealed: sealSecret(
          opened.token,
          wfcMembershipLinkSealAad(context.tenant.tenantId, pass.id),
        ),
        updatedAt: now,
      })
      .where(
        and(
          eq(wfcMemberships.tenantId, context.tenant.tenantId),
          eq(wfcMemberships.id, pass.id),
        ),
      )
      .returning();
    return row ?? null;
  });
  if (!attached) throw holdOpen();
  return attached;
}

/**
 * Buys the member's next period of a monthly pass (a first pass or a renewal)
 * and opens its QRIS payment. A retry while the hold is open returns it.
 */
export async function buyWfcMembership(
  scope: MemberScope,
  input: BuyWfcMembershipInput,
  at?: Date,
): Promise<WfcMembership> {
  assertCloud();
  const parsed = parseInput(buyWfcMembershipSchema, input);
  memberProfileId(scope);
  const context = scope.context;
  const product = await withMemberScope(db, scope, (tx) =>
    loadMonthlyProduct(tx, context, parsed.productId),
  );
  await assertQrisReady(context, product.outletId, product.priceIdr);
  const { pass: held, now } = await insertPassHold(scope, parsed, at);
  const pass =
    held.paymentLinkId === null
      ? await attachPassLink(context, held, now)
      : held;
  return toMembership(pass, 0, await issuePassQris(context, pass, now));
}

/** A fresh QRIS code for an unpaid pass (the old one lapsed). */
export async function refreshWfcMembershipPayment(
  scope: MemberScope,
  passId: string,
  at?: Date,
): Promise<WfcMembership> {
  assertCloud();
  const { row, now } = await withMemberScope(db, scope, async (tx) => ({
    row: await loadOwnPass(tx, scope, passId),
    now: await clockOf(tx, at),
  }));
  if (
    row.status !== "pending_payment" ||
    row.holdExpiresAt === null ||
    row.holdExpiresAt <= now ||
    row.paymentLinkExpiresAt === null ||
    row.paymentLinkExpiresAt <= now
  )
    throw conflict(
      "WFC_HOLD_EXPIRED",
      "Waktu bayar pass bulanan ini sudah habis.",
    );
  return toMembership(row, 0, await issuePassQris(scope.context, row, now));
}

// ---- Settlement ---------------------------------------------------------------

/** Locks a pass for a change: payment link first, then the pass. */
export async function lockWfcMembership(
  tx: Tx,
  context: ScopedTenantContext,
  passId: string,
): Promise<PassRow> {
  const where = and(
    eq(wfcMemberships.tenantId, context.tenant.tenantId),
    eq(wfcMemberships.id, passId),
  );
  const [found] = await tx
    .select({ paymentLinkId: wfcMemberships.paymentLinkId })
    .from(wfcMemberships)
    .where(where)
    .limit(1);
  if (!found) throw notFound("Pass bulanan");
  if (found.paymentLinkId !== null)
    await tx
      .select({ id: paymentLinks.id })
      .from(paymentLinks)
      .where(
        and(
          eq(paymentLinks.tenantId, context.tenant.tenantId),
          eq(paymentLinks.id, found.paymentLinkId),
        ),
      )
      .for("update");
  const [pass] = await tx
    .select()
    .from(wfcMemberships)
    .where(where)
    .for("update");
  if (!pass) throw notFound("Pass bulanan");
  if (pass.paymentLinkId !== found.paymentLinkId)
    throw conflict(
      "WFC_CLAIM_CHANGED",
      "Pass bulanan baru saja berubah. Coba lagi.",
    );
  return pass;
}

async function setPass(
  tx: Tx,
  context: ScopedTenantContext,
  passId: string,
  values: Partial<typeof wfcMemberships.$inferInsert>,
): Promise<PassRow> {
  const [row] = await tx
    .update(wfcMemberships)
    .set(values)
    .where(
      and(
        eq(wfcMemberships.tenantId, context.tenant.tenantId),
        eq(wfcMemberships.id, passId),
      ),
    )
    .returning();
  if (!row) throw new Error("WFC pass changed under its lock");
  return row;
}

async function cancelPendingPass(
  tx: Tx,
  context: ScopedTenantContext,
  pass: PassRow,
  reason: string,
  now: Date,
): Promise<PassRow> {
  if (pass.paymentLinkId !== null)
    await cancelPaymentLinkInTx(tx, context, {
      linkId: pass.paymentLinkId,
      now,
      reason,
    });
  const row = await setPass(tx, context, pass.id, {
    status: "cancelled",
    holdExpiresAt: null,
    updatedAt: now,
  });
  await auditFacility(tx, context, null, now, {
    action: "wfc.membership_released",
    objectType: "wfc_membership",
    objectId: pass.id,
    outletId: pass.outletId,
    before: { status: pass.status },
    after: { status: row.status, source: reason },
  });
  return row;
}

function onTime(pass: PassRow, link: LinkRow, intent: IntentRow): boolean {
  return (
    pass.status === "pending_payment" &&
    pass.holdExpiresAt !== null &&
    intent.paidAt !== null &&
    intent.paidAt < pass.holdExpiresAt &&
    link.paidIdr === link.totalIdr &&
    link.totalIdr === pass.priceIdr &&
    pass.paymentLinkExpiresAt !== null &&
    link.expiresAt !== null &&
    link.expiresAt.getTime() === pass.paymentLinkExpiresAt.getTime() &&
    wfcSalesEnabled() &&
    !wfcEdgeProcess()
  );
}

async function loadLink(
  tx: Tx,
  context: ScopedTenantContext,
  linkId: string,
): Promise<LinkRow | null> {
  const [link] = await tx
    .select()
    .from(paymentLinks)
    .where(
      and(
        eq(paymentLinks.tenantId, context.tenant.tenantId),
        eq(paymentLinks.id, linkId),
      ),
    )
    .limit(1);
  return link ?? null;
}

/**
 * Settles one paid code of a pass the caller locked (`lockWfcMembership`).
 * On time: the pass is active. Otherwise it is (or stays) cancelled, its money
 * recorded and one full refund filed in a savepoint (a failed refund is left
 * to the sweep). Lock errors throw.
 */
export async function settleWfcMembershipIntent(
  tx: Tx,
  context: ScopedTenantContext,
  locked: PassRow,
  intentId: string,
  now: Date,
): Promise<WfcPaymentOutcome> {
  let pass = locked;
  if (pass.paymentLinkId === null) return "unchanged";
  const link = await loadLink(tx, context, pass.paymentLinkId);
  const [intent] = await tx
    .select()
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.tenantId, context.tenant.tenantId),
        eq(paymentIntents.id, intentId),
        eq(paymentIntents.paymentLinkId, pass.paymentLinkId),
      ),
    )
    .limit(1);
  if (
    !link ||
    !intent ||
    !intent.paidAt ||
    !(PAID_INTENT_STATUSES as readonly string[]).includes(intent.status)
  )
    return "unchanged";
  if (onTime(pass, link, intent)) {
    const row = await setPass(tx, context, pass.id, {
      status: "active",
      paidIdr: pass.priceIdr,
      holdExpiresAt: null,
      updatedAt: now,
    });
    await auditFacility(tx, context, null, now, {
      action: "wfc.membership_active",
      objectType: "wfc_membership",
      objectId: pass.id,
      outletId: pass.outletId,
      before: { status: pass.status },
      after: {
        status: row.status,
        priceIdr: row.priceIdr,
        startsOn: row.startsOn,
        endsOn: row.endsOn,
      },
    });
    await closeLateRefund(tx, context, intent.id);
    return "confirmed";
  }
  if (pass.status === "pending_payment")
    pass = await cancelPendingPass(tx, context, pass, "wfc_late_payment", now);
  if (pass.status !== "cancelled") return "unchanged";
  const linkNow = await loadLink(tx, context, link.id);
  if (pass.paidIdr === 0 && linkNow && linkNow.paidIdr === linkNow.totalIdr)
    pass = await setPass(tx, context, pass.id, {
      paidIdr: pass.priceIdr,
      updatedAt: now,
    });
  const cancelled = pass;
  let refundId: string | null;
  try {
    refundId = await tx.transaction((savepoint) =>
      requestLateRefund(savepoint, context, cancelled, intent.id, now),
    );
  } catch (error) {
    if (isLockError(error)) throw error;
    logger.error(
      {
        passId: pass.id,
        intentId: intent.id,
        code: pgErrorCode(error) ?? (error as { code?: unknown }).code,
      },
      "WFC monthly late refund not filed; the hold sweep retries it",
    );
    await setPass(tx, context, pass.id, { updatedAt: now });
    await auditFacility(tx, context, null, now, {
      action: "wfc.late_refund_failed",
      objectType: "wfc_membership",
      objectId: pass.id,
      outletId: pass.outletId,
      before: null,
      after: { status: pass.status, source: "late_payment" },
    });
    return "late_refund_failed";
  }
  if (refundId === null) return "unchanged";
  await auditFacility(tx, context, null, now, {
    action: "wfc.late_payment_refund",
    objectType: "wfc_membership",
    objectId: pass.id,
    outletId: pass.outletId,
    before: null,
    after: { status: pass.status, source: "late_payment" },
  });
  return "late_refund_requested";
}

const paidPayload = (
  event: EventEnvelope,
): { intentId: string; paymentLinkId: string } | null => {
  const payload = event.payload as Record<string, unknown> | null;
  const intentId = payload?.intentId;
  const paymentLinkId = payload?.paymentLinkId;
  return typeof intentId === "string" && typeof paymentLinkId === "string"
    ? { intentId, paymentLinkId }
    : null;
};

/**
 * `payment.paid` consumer of monthly pass links. Idempotent and replay safe;
 * ignores other events, other tenants and links that fund no pass.
 */
export async function handleWfcMembershipPaid(
  context: ScopedTenantContext,
  event: EventEnvelope,
  at?: Date,
): Promise<WfcPaymentOutcome> {
  if (event.name !== "payment.paid") return "ignored";
  if (event.tenantId !== context.tenant.tenantId) return "ignored";
  if (wfcEdgeProcess()) return "ignored";
  const payload = paidPayload(event);
  if (!payload) return "ignored";
  const found = await withTenant(db, context, async (tx) => {
    const [row] = await tx
      .select({ id: wfcMemberships.id })
      .from(wfcMemberships)
      .where(
        and(
          eq(wfcMemberships.tenantId, context.tenant.tenantId),
          sql`${wfcMemberships.paymentLinkId} = ${payload.paymentLinkId}::uuid`,
        ),
      )
      .limit(1);
    return row ?? null;
  });
  if (!found) return "ignored";
  return withTenant(db, context, async (tx) => {
    const pass = await lockWfcMembership(tx, context, found.id);
    return settleWfcMembershipIntent(
      tx,
      context,
      pass,
      payload.intentId,
      await clockOf(tx, at),
    );
  });
}

/** Paid code of the pass's link the sweep should settle, oldest first. */
async function unsettledPaidCode(
  tx: Tx,
  context: ScopedTenantContext,
  pass: PassRow,
  before: Date,
): Promise<string | null> {
  if (pass.paymentLinkId === null) return null;
  const result = await tx.execute(sql`
    SELECT i.id::text AS id
      FROM payment_intents i
     WHERE i.tenant_id = ${context.tenant.tenantId}
       AND i.payment_link_id = ${pass.paymentLinkId}::uuid
       AND i.status IN ('paid', 'partially_refunded')
       AND i.paid_at IS NOT NULL
       AND i.paid_at <= ${before.toISOString()}::timestamptz
       AND NOT EXISTS (
             SELECT 1 FROM payment_admin_idempotency k
              WHERE k.tenant_id = i.tenant_id
                AND k.key = ${WFC_LATE_REFUND_PREFIX} || i.id::text)
     ORDER BY i.paid_at, i.id
     LIMIT 1
  `);
  const id = result.rows[0]?.id;
  return typeof id === "string" ? id : null;
}

/**
 * The pass hold sweep, as `sweepWfcHolds`: a lapsed unpaid pass is cancelled
 * and its link closed; a paid code the consumer never settled is settled past
 * the grace (active when paid on time, else one refund); a cancelled pass with
 * a paid code and no late refund request yet gets it.
 */
export async function sweepWfcMembershipHolds(
  context: ScopedTenantContext,
  at?: Date,
  limit = SWEEP_BATCH,
): Promise<WfcSweepResult> {
  const result: WfcSweepResult = { released: 0, settled: 0, skipped: 0 };
  if (wfcEdgeProcess()) return result;
  const now = at ?? (await withTenant(db, context, (tx) => readDbClock(tx)));
  const graceEnd = new Date(now.getTime() - WFC_SETTLE_GRACE_MS);
  const { lapsed, unrefunded } = await withTenant(db, context, async (tx) => {
    const lapsedRows = await tx
      .select({ id: wfcMemberships.id })
      .from(wfcMemberships)
      .where(
        and(
          eq(wfcMemberships.tenantId, context.tenant.tenantId),
          eq(wfcMemberships.status, "pending_payment"),
          isNotNull(wfcMemberships.holdExpiresAt),
          lte(wfcMemberships.holdExpiresAt, now),
        ),
      )
      .orderBy(asc(wfcMemberships.holdExpiresAt))
      .limit(limit);
    const unrefundedRows = await tx.execute(sql`
      SELECT m.id::text AS id
        FROM wfc_memberships m
       WHERE m.tenant_id = ${context.tenant.tenantId}
         AND m.status = 'cancelled'
         AND m.payment_link_id IS NOT NULL
         AND EXISTS (
               SELECT 1 FROM payment_intents i
                WHERE i.tenant_id = m.tenant_id
                  AND i.payment_link_id = m.payment_link_id
                  AND i.status IN ('paid', 'partially_refunded')
                  AND i.paid_at IS NOT NULL
                  AND i.paid_at <= ${graceEnd.toISOString()}::timestamptz
                  AND NOT EXISTS (
                        SELECT 1 FROM payment_admin_idempotency k
                         WHERE k.tenant_id = i.tenant_id
                           AND k.key = ${WFC_LATE_REFUND_PREFIX} || i.id::text))
       ORDER BY m.updated_at, m.id
       LIMIT ${limit}
    `);
    return {
      lapsed: lapsedRows.map((row) => row.id),
      unrefunded: unrefundedRows.rows.map((row) => String(row.id)),
    };
  });
  const visit = async (
    id: string,
    step: (tx: Tx, pass: PassRow) => Promise<keyof WfcSweepResult>,
  ) => {
    try {
      const outcome = await withTenant(db, context, async (tx) =>
        step(tx, await lockWfcMembership(tx, context, id)),
      );
      result[outcome] += 1;
    } catch (error) {
      result.skipped += 1;
      if (!isLockError(error))
        logger.warn({ passId: id }, "WFC monthly hold sweep failed for a pass");
    }
  };
  for (const id of lapsed)
    await visit(id, async (tx, pass) => {
      if (
        pass.status !== "pending_payment" ||
        pass.holdExpiresAt === null ||
        pass.holdExpiresAt > now
      )
        return "skipped";
      const [paid] = pass.paymentLinkId
        ? await tx
            .select({ id: paymentIntents.id })
            .from(paymentIntents)
            .where(
              and(
                eq(paymentIntents.tenantId, context.tenant.tenantId),
                eq(paymentIntents.paymentLinkId, pass.paymentLinkId),
                inArray(paymentIntents.status, [...PAID_INTENT_STATUSES]),
              ),
            )
            .limit(1)
        : [];
      if (paid) {
        if (pass.holdExpiresAt > graceEnd) return "skipped";
        const code = await unsettledPaidCode(tx, context, pass, now);
        if (code === null) return "skipped";
        const outcome = await settleWfcMembershipIntent(
          tx,
          context,
          pass,
          code,
          now,
        );
        return outcome === "unchanged" ? "skipped" : "settled";
      }
      await cancelPendingPass(tx, context, pass, "wfc_hold_lapsed", now);
      return "released";
    });
  for (const id of unrefunded)
    await visit(id, async (tx, pass) => {
      if (pass.status !== "cancelled") return "skipped";
      const code = await unsettledPaidCode(tx, context, pass, graceEnd);
      if (code === null) return "skipped";
      const outcome = await settleWfcMembershipIntent(
        tx,
        context,
        pass,
        code,
        now,
      );
      return outcome === "late_refund_requested" ? "settled" : "skipped";
    });
  return result;
}

// ---- Visits -------------------------------------------------------------------

/**
 * Books one visit of the member's active pass: a seat claim of kind `monthly`,
 * `confirmed` at once, no money, the visit's credit as data.
 */
export async function bookWfcVisit(
  scope: MemberScope,
  passId: string,
  input: BookWfcVisitInput,
  at?: Date,
): Promise<WfcClaim> {
  assertCloud();
  const parsed = parseInput(bookWfcVisitSchema, input);
  const context = scope.context;
  const profileId = memberProfileId(scope);
  const { claim, seatCode } = await withMemberScope(db, scope, async (tx) => {
    const preview = await loadOwnPass(tx, scope, passId);
    const outletId = preview.outletId;
    // Order: outlet seats, then the pass (the claim guard locks it again).
    await lockOutletSeats(tx, context, outletId);
    const now = await clockOf(tx, at);
    const todaySettings = await assertWfcSalesOpen(tx, context, outletId, now);
    const pass = await loadOwnPass(tx, scope, passId, true);
    if (pass.status !== "active" || pass.paidIdr !== pass.priceIdr)
      throw passInactive();
    if (
      pass.paymentLinkId === null ||
      (await passLinkRefunded(tx, context, pass.paymentLinkId))
    )
      throw passRefunded();
    const [product] = await tx
      .select()
      .from(facilityProducts)
      .where(
        and(
          eq(facilityProducts.tenantId, context.tenant.tenantId),
          eq(facilityProducts.id, pass.productId),
        ),
      )
      .limit(1);
    if (!product) throw notFound("Produk WFC");
    const clock = await loadOutletClock(tx, context, outletId);
    const hours = await resolveOperatingHoursOn(
      tx,
      context.tenant.tenantId,
      product.facilityId,
      localDate(new Date(parsed.startsAt), clock.timeZone),
    );
    // The pass's own visit length, not the live product's.
    const slot = planSlot(
      { ...product, wfcKind: "monthly", durationMinutes: pass.visitMinutes },
      { startsAt: parsed.startsAt },
      hours,
      clock,
      now,
    );
    const businessDate = await wfcBusinessDate(
      tx,
      context,
      outletId,
      slot.startsAt,
    );
    if (businessDate < pass.startsOn || businessDate > pass.endsOn)
      throw slotInvalid("Tanggal itu di luar periode pass bulanan.");
    if ((await visitsUsed(tx, context, pass.id)) >= pass.visits)
      throw noVisitLeft();
    const [sameDay] = await tx
      .select({ id: wfcSeatReservations.id })
      .from(wfcSeatReservations)
      .where(
        and(
          eq(wfcSeatReservations.tenantId, context.tenant.tenantId),
          eq(wfcSeatReservations.membershipId, pass.id),
          eq(wfcSeatReservations.businessDate, businessDate),
          ne(wfcSeatReservations.status, "cancelled"),
        ),
      )
      .limit(1);
    if (sameDay) throw visitToday();
    const settings = await findWfcSettings(tx, context, outletId, businessDate);
    if (!settings) throw wfcConfigIncomplete();
    const seats = await sellableSeats(tx, context, outletId);
    const candidates =
      parsed.seatId === undefined
        ? seats
        : seats.filter((seat) => seat.id === parsed.seatId);
    if (parsed.seatId !== undefined && candidates.length === 0)
      throw notFound("Kursi");
    let seat: SeatCandidate | null = null;
    let peakRefusal: string | null = null;
    for (const candidate of candidates) {
      const taken = await claimsOverlapping(
        tx,
        context,
        outletId,
        slot.startsAt,
        slot.endsAt,
        candidate.id,
      );
      if (taken.length > 0) continue;
      // Off-peak only: every minute outside the zone's peak schedule.
      const peak = await slotPeakMinutes(
        tx,
        context,
        outletId,
        candidate.zoneId,
        slot,
      );
      if (peak !== 0) {
        peakRefusal ??=
          peak === null
            ? "Jam sepi outlet ini belum diatur."
            : "Pass bulanan tidak bisa dipakai di jam ramai.";
        continue;
      }
      seat = candidate;
      break;
    }
    if (!seat) {
      if (peakRefusal !== null) throw slotInvalid(peakRefusal);
      throw parsed.seatId === undefined ? noSeat() : seatTaken();
    }
    await assertQuota(
      tx,
      context,
      outletId,
      slot,
      Math.min(settings.wfcSeats, todaySettings.wfcSeats),
    );
    const floorPerHour = Math.max(
      1,
      Math.ceil((pass.floorIdr * 60) / (pass.visits * pass.visitMinutes)),
    );
    try {
      const [row] = await tx
        .insert(wfcSeatReservations)
        .values({
          tenantId: context.tenant.tenantId,
          outletId: outletIdSchema.parse(outletId),
          seatId: seat.id,
          productId: pass.productId,
          customerProfileId: profileId,
          kind: "monthly",
          access: "off_peak",
          businessDate,
          slot: `[${slot.startsAt.toISOString()},${slot.endsAt.toISOString()})`,
          status: "confirmed",
          seatFeeIdr: idr(0),
          creditIdr: idr(pass.creditIdr),
          priceIdr: idr(0),
          settingsVersionId: pass.settingsVersionId,
          floorPerHourIdr: idr(floorPerHour),
          membershipId: pass.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!row) throw new Error("WFC visit insert returned no row");
      await auditFacility(tx, context, null, now, {
        action: "wfc.visit_booked",
        objectType: "wfc_seat_reservation",
        objectId: row.id,
        outletId,
        before: null,
        after: {
          membershipId: pass.id,
          businessDate: row.businessDate,
          startsAt: row.startsAt.toISOString(),
          endsAt: row.endsAt.toISOString(),
          creditIdr: row.creditIdr,
        },
      });
      return { claim: row, seatCode: seat.code };
    } catch (error) {
      const code = pgErrorCode(error);
      if (code === PG_EXCLUSION_VIOLATION) throw seatTaken();
      if (code === PG_UNIQUE_VIOLATION) throw visitToday();
      throw error;
    }
  });
  return toClaim(claim, seatCode, null);
}

// Re-exported for the routes: the seat code of a visit.
export { seatCodeOf };
