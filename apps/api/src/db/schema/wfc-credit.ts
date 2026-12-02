// WFC meal and drink credit ledger (brief 1270 decision 28 §1, card W11).
// Tenant RLS, outlet RLS, the append-only trigger and the balance guard are
// installed in wfc-credit.custom.sql.
//
// - `wfc_credit_entries` (T, E): one append-only row per move of the credit of
//   one seat claim (a day pass, a seat reservation or one visit of a monthly
//   pass; the claim row already holds the credit as data). Types:
//   `grant` (once, at check-in, the claim's credit), `redeem` (a `wfc_credit`
//   tender of a POS order; `source_id` is the tender id), `restore` (the same
//   tender given back, once), `expire` (the rest, from the slot's end).
//   Balance = grant - redeem + restore - expire, never below 0.
// - The credit is never money: nothing here pays out, and the guard
//   (`app.wfc_credit_guard`) refuses a redeem outside the checked-in slot, over
//   the balance, or a restore that does not match its redeem. The row time is
//   the database clock (the trigger sets `created_at`).
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { idrColumn, outletIdColumn, tenantIdColumn } from "../columns.ts";
import { outlets, tenants } from "./platform-org.ts";
import { wfcSeatReservations } from "./wfc-seat.ts";

export type WfcCreditEntryType = "grant" | "redeem" | "restore" | "expire";

/** One move of a claim's credit; see the header for the rules. */
export const wfcCreditEntries = pgTable(
  "wfc_credit_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantIdColumn(() => tenants.id).notNull(),
    outletId: outletIdColumn(() => outlets.id).notNull(),
    reservationId: uuid("reservation_id").notNull(),
    customerProfileId: uuid("customer_profile_id").notNull(),
    type: varchar("type", { length: 10 }).$type<WfcCreditEntryType>().notNull(),
    amountIdr: idrColumn("amount_idr").notNull(),
    /** The POS tender of a redeem or restore; null for grant and expire. */
    sourceId: uuid("source_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "wfc_credit_entries_reservation_fk",
      columns: [table.tenantId, table.outletId, table.reservationId],
      foreignColumns: [
        wfcSeatReservations.tenantId,
        wfcSeatReservations.outletId,
        wfcSeatReservations.id,
      ],
    }),
    // One grant per claim. Expiry may repeat (a restored credit after the end
    // expires at once); the guard allows it only for the whole balance, > 0.
    uniqueIndex("wfc_credit_entries_once_key")
      .on(table.tenantId, table.reservationId, table.type)
      .where(sql`${table.type} = 'grant'`),
    // One redeem and one restore per tender: a retry or a second void is one row.
    uniqueIndex("wfc_credit_entries_source_key")
      .on(table.tenantId, table.type, table.sourceId)
      .where(sql`${table.sourceId} IS NOT NULL`),
    index("wfc_credit_entries_reservation_idx").on(
      table.tenantId,
      table.reservationId,
      table.createdAt,
    ),
    check(
      "wfc_credit_entries_type_check",
      sql`${table.type} IN ('grant', 'redeem', 'restore', 'expire')`,
    ),
    check("wfc_credit_entries_amount_check", sql`${table.amountIdr} > 0`),
    check(
      "wfc_credit_entries_source_check",
      sql`(${table.type} IN ('redeem', 'restore')) = (${table.sourceId} IS NOT NULL)`,
    ),
  ],
);
