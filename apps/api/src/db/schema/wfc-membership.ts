// Monthly WFC passes (brief 1270 card W4, decision 28 §3). Tenant RLS, outlet
// RLS, the no-overlap exclusion constraint and the guard trigger are installed
// in wfc-membership.custom.sql.
//
// - `wfc_memberships` (T, E): one prepaid period of a monthly product for one
//   member at one outlet. The period is `WFC_MONTHLY_PERIOD_DAYS` business
//   dates (`starts_on` .. `ends_on`, both included); a renewal is a new row that
//   starts after the last one ends, and the exclusion constraint
//   `wfc_memberships_no_overlap` refuses two live periods of one member at one
//   outlet that share a day. Seat fee, credit per visit, visits, visit length,
//   price, floor and settings version are a snapshot of the sale; price = seat
//   fee + credit x visits (every visit's credit is paid up front). Money obeys
//   the claim rules: `paid` is 0 or the price, an active pass is fully paid
//   through its own payment link, and `app.wfc_membership_guard` proves it
//   against the link (lock order link -> pass). Refunds are card W3:
//   `refunded_idr` stays 0 until then.
// - A visit is a `wfc_seat_reservations` row of kind `monthly` that names the
//   pass (`membership_id`); see wfc-seat.ts.
import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { idr } from "@starter/shared/core";
import type { WfcMembershipStatus } from "@starter/shared/wfc";
import { idrColumn, outletIdColumn, tenantIdColumn } from "../columns.ts";
import { customerProfiles } from "./crm-member.ts";
import { facilityProducts } from "./facility.ts";
import { paymentLinks } from "./payment.ts";
import { outlets, tenants } from "./platform-org.ts";
import { wfcBusinessSettings } from "./wfc-settings.ts";

/** One prepaid period of a monthly WFC pass; see the header for the rules. */
export const wfcMemberships = pgTable(
  "wfc_memberships",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantIdColumn(() => tenants.id).notNull(),
    outletId: outletIdColumn(() => outlets.id).notNull(),
    productId: uuid("product_id").notNull(),
    customerProfileId: uuid("customer_profile_id").notNull(),
    status: varchar("status", { length: 20 })
      .$type<WfcMembershipStatus>()
      .notNull(),
    /** First business date of the period. */
    startsOn: date("starts_on").notNull(),
    /** Last business date of the period (included). */
    endsOn: date("ends_on").notNull(),
    visits: integer("visits").notNull(),
    visitMinutes: integer("visit_minutes").notNull(),
    seatFeeIdr: idrColumn("seat_fee_idr").notNull(),
    /** Credit of each visit: data only until the credit ledger (W11). */
    creditIdr: idrColumn("credit_idr").notNull(),
    priceIdr: idrColumn("price_idr").notNull(),
    settingsVersionId: uuid("settings_version_id").notNull(),
    /** Floor of the whole pass at the sale (every visit used). */
    floorIdr: idrColumn("floor_idr").notNull(),
    paidIdr: idrColumn("paid_idr").notNull().default(idr(0)),
    refundedIdr: idrColumn("refunded_idr").notNull().default(idr(0)),
    paymentLinkId: uuid("payment_link_id"),
    paymentLinkExpiresAt: timestamp("payment_link_expires_at", {
      withTimezone: true,
    }),
    /** The link's guest token, sealed (`wfcMembershipLinkSealAad`). */
    paymentLinkTokenSealed: text("payment_link_token_sealed"),
    holdExpiresAt: timestamp("hold_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("wfc_memberships_tenant_outlet_id_key").on(
      table.tenantId,
      table.outletId,
      table.id,
    ),
    uniqueIndex("wfc_memberships_payment_link_key")
      .on(table.tenantId, table.paymentLinkId)
      .where(sql`${table.paymentLinkId} IS NOT NULL`),
    // One unpaid pass per member at a time, whatever the outlet.
    uniqueIndex("wfc_memberships_one_hold_key")
      .on(table.tenantId, table.customerProfileId)
      .where(sql`${table.status} = 'pending_payment'`),
    index("wfc_memberships_customer_idx").on(
      table.tenantId,
      table.customerProfileId,
      table.startsOn,
    ),
    index("wfc_memberships_hold_idx")
      .on(table.tenantId, table.holdExpiresAt)
      .where(sql`${table.status} = 'pending_payment'`),
    foreignKey({
      name: "wfc_memberships_outlet_fk",
      columns: [table.tenantId, table.outletId],
      foreignColumns: [outlets.tenantId, outlets.id],
    }),
    foreignKey({
      name: "wfc_memberships_product_fk",
      columns: [table.tenantId, table.outletId, table.productId],
      foreignColumns: [
        facilityProducts.tenantId,
        facilityProducts.outletId,
        facilityProducts.id,
      ],
    }),
    foreignKey({
      name: "wfc_memberships_customer_fk",
      columns: [table.tenantId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.id],
    }),
    foreignKey({
      name: "wfc_memberships_settings_fk",
      columns: [table.tenantId, table.outletId, table.settingsVersionId],
      foreignColumns: [
        wfcBusinessSettings.tenantId,
        wfcBusinessSettings.outletId,
        wfcBusinessSettings.id,
      ],
    }),
    foreignKey({
      name: "wfc_memberships_link_fk",
      columns: [table.tenantId, table.outletId, table.paymentLinkId],
      foreignColumns: [
        paymentLinks.tenantId,
        paymentLinks.outletId,
        paymentLinks.id,
      ],
    }),
    check(
      "wfc_memberships_status_check",
      sql`${table.status} IN ('pending_payment', 'active', 'cancelled')`,
    ),
    check(
      "wfc_memberships_period_check",
      sql`${table.endsOn} = ${table.startsOn} + 29 AND ${table.visits} BETWEEN 1 AND 30 AND ${table.visitMinutes} BETWEEN 1 AND 1440`,
    ),
    check(
      "wfc_memberships_amount_check",
      sql`${table.seatFeeIdr} > 0 AND ${table.creditIdr} > 0 AND ${table.priceIdr} = ${table.seatFeeIdr} + ${table.creditIdr} * ${table.visits} AND ${table.floorIdr} > 0 AND ${table.paidIdr} IN (0, ${table.priceIdr}) AND ${table.refundedIdr} = 0`,
    ),
    check(
      "wfc_memberships_link_check",
      sql`(${table.paymentLinkId} IS NULL) = (${table.paymentLinkExpiresAt} IS NULL) AND (${table.paidIdr} = 0 OR ${table.paymentLinkId} IS NOT NULL)`,
    ),
    check(
      "wfc_memberships_paid_check",
      sql`${table.status} <> 'active' OR (${table.paidIdr} = ${table.priceIdr} AND ${table.paymentLinkId} IS NOT NULL)`,
    ),
    check(
      "wfc_memberships_hold_check",
      sql`(${table.status} = 'pending_payment') = (${table.holdExpiresAt} IS NOT NULL)`,
    ),
  ],
);
