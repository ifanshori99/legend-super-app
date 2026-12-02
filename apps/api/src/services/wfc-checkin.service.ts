// Brief 1270 card W5: front-desk side of a paid WFC seat claim. Staff list
// today's paid claims, check a guest in, or release the seat of a guest who did
// not show up. Nothing here moves money: a checked-in or no-show claim is not
// refunded (the claim trigger of wfc-seat.custom.sql), so the outlet keeps what
// was paid.
//
// - Cloud only. An edge process refuses (403 WFC_NEEDS_CLOUD); the staff routes
//   sit at /api/wfc/staff, a path outside the edge allowlist (brief §2 U7).
// - Permission `facility.booth.operate`, re-checked here on the claim's own
//   outlet (TEN-03); a claim of another outlet or tenant is not found.
// - Both changes lock the claim the one way (`lockWfcClaim`: link, then claim),
//   so check-in and release at the same moment have one winner; the loser sees
//   the new status (409). A repeated check-in is answered with the claim as it
//   is, written once.
// - The no-show wait is the `no_show_minutes` of the settings version the claim
//   was sold under, so a later setting never turns a sold pass into a no-show.
//   There is no automatic release in release 1: the edge link health it needs
//   is frozen (CTO 2 Dec), staff presses release.
import { and, asc, eq, inArray, type SQL } from "drizzle-orm";
import {
  userIdSchema,
  type ScopedTenantContext,
  type z,
} from "@starter/shared/core";
import {
  listWfcTodayQuerySchema,
  WFC_CHECKIN_LIST_STATUSES,
  wfcCheckinClaimSchema,
  wfcClaimParamsSchema,
  type ListWfcTodayInput,
  type WfcCheckinClaim,
} from "@starter/shared/wfc";
import { eqId } from "../db/branded-ids.ts";
import { db } from "../db/index.ts";
import { customerProfiles } from "../db/schema/crm-member.ts";
import { wfcSeatReservations, wfcSeats } from "../db/schema/wfc-seat.ts";
import { wfcBusinessSettings } from "../db/schema/wfc-settings.ts";
import { withTenant } from "../db/tenant.ts";
import { HttpError } from "../lib/http-error.ts";
import {
  assertFacilityPermission,
  auditFacility,
  notFound,
  OPERATE_PERMISSION,
  type Tx,
} from "./facility-shared.ts";
import { readDbClock } from "./access.service.ts";
import { wfcBusinessDate } from "./wfc-settings.ts";
import { lockWfcClaim, type WfcClaimRow } from "./wfc-claim-lock.ts";
import { grantWfcCredit } from "./wfc-credit.service.ts";
import { wfcVisitPassFrozen } from "./wfc-refund-hold.ts";
import { wfcEdgeProcess } from "./wfc-sale.service.ts";

const MINUTE = 60_000;

/** The clock of these changes: the database's, unless a test injects an instant. */
const clockOf = async (tx: Tx, at: Date | undefined): Promise<Date> =>
  at ?? (await readDbClock(tx));

/** An unknown field or malformed value is a 400, never silently used or dropped. */
function parseInput<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new HttpError(400, "VALIDATION_FAILED", "Input tidak valid.");
  return result.data;
}

function assertCloud(): void {
  if (wfcEdgeProcess())
    throw new HttpError(
      403,
      "WFC_NEEDS_CLOUD",
      "Check-in WFC hanya lewat server pusat.",
    );
}

function toCheckinClaim(
  row: WfcClaimRow,
  seatCode: string,
  memberName: string,
  noShowMinutes: number,
): WfcCheckinClaim {
  return wfcCheckinClaimSchema.parse({
    id: row.id,
    outletId: row.outletId,
    seatId: row.seatId,
    seatCode,
    memberName,
    kind: row.kind,
    access: row.access,
    businessDate: row.businessDate,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    status: row.status,
    creditIdr: row.creditIdr,
    noShowFrom: new Date(
      row.startsAt.getTime() + noShowMinutes * MINUTE,
    ).toISOString(),
  });
}

/** One claim of the tenant, with what the front desk shows; RLS limits it to the staff's outlets. */
async function loadView(
  tx: Tx,
  context: ScopedTenantContext,
  claimId: string,
): Promise<WfcCheckinClaim> {
  const rows = await selectViews(tx, context, [
    eq(wfcSeatReservations.id, claimId),
  ]);
  if (!rows[0]) throw notFound("Pesanan kursi");
  return rows[0];
}

async function selectViews(
  tx: Tx,
  context: ScopedTenantContext,
  where: SQL[],
): Promise<WfcCheckinClaim[]> {
  const rows = await tx
    .select({
      claim: wfcSeatReservations,
      seatCode: wfcSeats.code,
      memberName: customerProfiles.name,
      noShowMinutes: wfcBusinessSettings.noShowMinutes,
    })
    .from(wfcSeatReservations)
    .innerJoin(
      wfcSeats,
      and(
        eq(wfcSeats.tenantId, wfcSeatReservations.tenantId),
        eq(wfcSeats.id, wfcSeatReservations.seatId),
      ),
    )
    .innerJoin(
      customerProfiles,
      and(
        eq(customerProfiles.tenantId, wfcSeatReservations.tenantId),
        eq(customerProfiles.id, wfcSeatReservations.customerProfileId),
      ),
    )
    .innerJoin(
      wfcBusinessSettings,
      and(
        eq(wfcBusinessSettings.tenantId, wfcSeatReservations.tenantId),
        eq(wfcBusinessSettings.id, wfcSeatReservations.settingsVersionId),
      ),
    )
    .where(
      and(eq(wfcSeatReservations.tenantId, context.tenant.tenantId), ...where),
    )
    .orderBy(asc(wfcSeatReservations.startsAt), asc(wfcSeats.code));
  return rows.map((row) =>
    toCheckinClaim(row.claim, row.seatCode, row.memberName, row.noShowMinutes),
  );
}

/** The claim the caller may work on: it exists, is in reach and the caller may operate its outlet. */
async function lockOperableClaim(
  tx: Tx,
  context: ScopedTenantContext,
  actor: string,
  claimId: string,
): Promise<WfcClaimRow> {
  const claim = await lockWfcClaim(tx, context, claimId);
  await assertFacilityPermission(
    tx,
    context,
    actor,
    OPERATE_PERMISSION,
    claim.outletId,
  );
  return claim;
}

const notChangeable = (claim: WfcClaimRow) =>
  new HttpError(
    409,
    "WFC_CLAIM_NOT_CHANGEABLE",
    `Pesanan kursi berstatus ${claim.status}, tidak bisa diubah.`,
  );

// ---- Today's list -----------------------------------------------------------

/** The paid claims of the outlet's business date today, earliest first. */
export async function listTodayWfcClaims(
  context: ScopedTenantContext,
  actorUserId: string,
  input: ListWfcTodayInput,
  at?: Date,
): Promise<WfcCheckinClaim[]> {
  const actor = userIdSchema.parse(actorUserId);
  const parsed = parseInput(listWfcTodayQuerySchema, input);
  assertCloud();
  return withTenant(db, context, async (tx) => {
    const now = await clockOf(tx, at);
    await assertFacilityPermission(
      tx,
      context,
      actor,
      OPERATE_PERMISSION,
      parsed.outletId,
    );
    const today = await wfcBusinessDate(tx, context, parsed.outletId, now);
    return selectViews(tx, context, [
      eqId(wfcSeatReservations.outletId, parsed.outletId),
      eq(wfcSeatReservations.businessDate, today),
      inArray(wfcSeatReservations.status, [...WFC_CHECKIN_LIST_STATUSES]),
    ]);
  });
}

// ---- Check-in ---------------------------------------------------------------

/**
 * Checks a paid guest in while the slot runs. Before the start or from the end
 * on it is refused (409 WFC_OUTSIDE_SLOT); a released (no-show) or any other
 * claim is refused (409). Repeating it returns the claim unchanged.
 */
export async function checkInWfcClaim(
  context: ScopedTenantContext,
  actorUserId: string,
  input: unknown,
  at?: Date,
): Promise<WfcCheckinClaim> {
  const actor = userIdSchema.parse(actorUserId);
  const { claimId } = parseInput(wfcClaimParamsSchema, input);
  assertCloud();
  return withTenant(db, context, async (tx) => {
    const claim = await lockOperableClaim(tx, context, actor, claimId);
    // After the lock, so a caller that waited on it acts at the later instant.
    const now = await clockOf(tx, at);
    if (claim.status === "checked_in") return loadView(tx, context, claim.id);
    if (claim.status !== "confirmed") throw notChangeable(claim);
    // W4 (CTO 2 Dec): a visit of a monthly pass whose money left its link is
    // not checked in; staff may still record the no-show.
    if (
      await wfcVisitPassFrozen(tx, context.tenant.tenantId, claim.membershipId)
    )
      throw new HttpError(
        409,
        "WFC_MEMBERSHIP_FROZEN",
        "Pass bulanan ini dibekukan karena pembayarannya sudah dikembalikan.",
      );
    if (now < claim.startsAt || now >= claim.endsAt)
      throw new HttpError(
        409,
        "WFC_OUTSIDE_SLOT",
        "Check-in hanya bisa selama jam pesanan berjalan.",
      );
    await tx
      .update(wfcSeatReservations)
      .set({ status: "checked_in", updatedAt: now })
      .where(
        and(
          eq(wfcSeatReservations.tenantId, context.tenant.tenantId),
          eq(wfcSeatReservations.id, claim.id),
        ),
      );
    // W11: the claim's meal and drink credit becomes spendable at check-in.
    await grantWfcCredit(tx, { ...claim, status: "checked_in" });
    await auditFacility(tx, context, actor, now, {
      action: "wfc_claim.checked_in",
      objectType: "wfc_claim",
      objectId: claim.id,
      outletId: claim.outletId,
      before: { status: claim.status },
      after: { status: "checked_in" },
    });
    return loadView(tx, context, claim.id);
  });
}

// ---- No-show ----------------------------------------------------------------

/**
 * Releases the seat of a guest who did not come: only a `confirmed` claim, and
 * only from `no_show_minutes` after the slot began (409 WFC_TOO_EARLY). The
 * money stays; the status leaves the seat claim's exclusion constraint, so the
 * seat can be sold again.
 */
export async function releaseNoShowWfcClaim(
  context: ScopedTenantContext,
  actorUserId: string,
  input: unknown,
  at?: Date,
): Promise<WfcCheckinClaim> {
  const actor = userIdSchema.parse(actorUserId);
  const { claimId } = parseInput(wfcClaimParamsSchema, input);
  assertCloud();
  return withTenant(db, context, async (tx) => {
    const claim = await lockOperableClaim(tx, context, actor, claimId);
    // After the lock, so a caller that waited on it acts at the later instant.
    const now = await clockOf(tx, at);
    if (claim.status === "no_show") return loadView(tx, context, claim.id);
    if (claim.status !== "confirmed") throw notChangeable(claim);
    const view = await loadView(tx, context, claim.id);
    if (now < new Date(view.noShowFrom))
      throw new HttpError(
        409,
        "WFC_TOO_EARLY",
        "Kursi baru bisa dilepas setelah batas tunggu tamu lewat.",
      );
    await tx
      .update(wfcSeatReservations)
      .set({ status: "no_show", updatedAt: now })
      .where(
        and(
          eq(wfcSeatReservations.tenantId, context.tenant.tenantId),
          eq(wfcSeatReservations.id, claim.id),
        ),
      );
    await auditFacility(tx, context, actor, now, {
      action: "wfc_claim.no_show",
      objectType: "wfc_claim",
      objectId: claim.id,
      outletId: claim.outletId,
      before: { status: claim.status },
      after: { status: "no_show" },
    });
    return loadView(tx, context, claim.id);
  });
}
