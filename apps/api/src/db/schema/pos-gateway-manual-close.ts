// legend-e20gv: finance marks the gateway part of a POS refund as paid back by
// hand (a bank transfer outside the gateway). Two people: one proposes, a
// different one with `payment.reconcile` approves (the follow-up list of
// legend-4itg8 never closes a part by itself). Approving writes the journal
// through the auto-journal event `payment.pos_gateway_manual_refunded`; the
// part leaves the list only once approved, a rejected proposal changes
// nothing.
//
// (T) rules: tenant_id and outlet_id NOT NULL (tenant + outlet RLS in
// pos-gateway-manual-close.custom.sql), unique keys include tenant_id and
// parents are referenced through composite (tenant_id, id) keys. The rules the
// service enforces are repeated as CHECKs so a writer that skips it cannot
// approve a row without a second person, a method it does not pay, or an
// account to debit.
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { idrColumn, outletIdColumn, tenantIdColumn } from "../columns";
import { user } from "./user";
import { paymentIntents } from "./payment";
import { outlets, tenants } from "./platform-org";
import { posOrderRefunds } from "./pos-order";
import { cashMovements, posShifts } from "./pos-shift";

/**
 * One proposal (and, once decided, its outcome) to close the owed gateway part
 * of one POS refund (per payment intent, or the part without intent when
 * `payment_intent_id` is NULL) as paid back by transfer.
 * - `source`: why the part was owed when it was proposed (the follow-up
 *   reason). `cap_shortfall` needs `finance_confirmed`.
 * - `status`: proposed -> approved | rejected. One open proposal per part.
 * - `debit_account`: the account role the journal debits, set on approval to
 *   the one the POS refund journal credited for that part: `customer_deposit`
 *   (intent with a booked receipt) or `gateway_clearing`.
 * - `method`: `transfer` (paid outside the till) or `cash` (legend-7hgg2: paid
 *   from an open shift drawer; the approver names the shift, the `cash_out`
 *   movement is `cash_movement_id`). Both are set only on an approved cash row.
 * - The approver is never the proposer (CHECK); the proposer may reject.
 */
export const posGatewayManualCloses = pgTable(
  "pos_gateway_manual_closes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantIdColumn(() => tenants.id).notNull(),
    outletId: outletIdColumn(() => outlets.id).notNull(),
    posRefundId: uuid("pos_refund_id").notNull(),
    paymentIntentId: uuid("payment_intent_id"),
    source: varchar("source", { length: 20 }).notNull(),
    amountIdr: idrColumn("amount_idr").notNull(),
    method: varchar("method", { length: 10 }).notNull(),
    note: varchar("note", { length: 500 }).notNull(),
    reference: varchar("reference", { length: 100 }),
    financeConfirmed: boolean("finance_confirmed").notNull().default(false),
    status: varchar("status", { length: 10 }).notNull().default("proposed"),
    proposedBy: text("proposed_by")
      .notNull()
      .references(() => user.id),
    proposedAt: timestamp("proposed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedBy: text("decided_by").references(() => user.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    rejectReason: varchar("reject_reason", { length: 500 }),
    debitAccount: varchar("debit_account", { length: 20 }),
    shiftId: uuid("shift_id"),
    cashMovementId: uuid("cash_movement_id"),
  },
  (table) => [
    unique("pos_gateway_manual_closes_tenant_id_id_key").on(
      table.tenantId,
      table.id,
    ),
    // One open proposal per part (a part without an intent has its own index,
    // because NULLs are distinct in a unique index).
    uniqueIndex("pos_gateway_manual_closes_open_intent_idx")
      .on(table.tenantId, table.posRefundId, table.paymentIntentId)
      .where(
        sql`${table.status} = 'proposed' AND ${table.paymentIntentId} IS NOT NULL`,
      ),
    uniqueIndex("pos_gateway_manual_closes_open_no_intent_idx")
      .on(table.tenantId, table.posRefundId)
      .where(
        sql`${table.status} = 'proposed' AND ${table.paymentIntentId} IS NULL`,
      ),
    index("pos_gateway_manual_closes_refund_idx").on(
      table.tenantId,
      table.posRefundId,
      table.status,
    ),
    index("pos_gateway_manual_closes_intent_idx")
      .on(table.tenantId, table.paymentIntentId)
      .where(sql`${table.status} = 'approved'`),
    index("pos_gateway_manual_closes_list_idx").on(
      table.tenantId,
      table.status,
      table.proposedAt,
      table.id,
    ),
    foreignKey({
      name: "pos_gateway_manual_closes_refund_fk",
      columns: [table.tenantId, table.posRefundId],
      foreignColumns: [posOrderRefunds.tenantId, posOrderRefunds.id],
    }),
    foreignKey({
      name: "pos_gateway_manual_closes_intent_fk",
      columns: [table.tenantId, table.paymentIntentId],
      foreignColumns: [paymentIntents.tenantId, paymentIntents.id],
    }),
    uniqueIndex("pos_gateway_manual_closes_cash_movement_once_idx")
      .on(table.tenantId, table.cashMovementId)
      .where(sql`${table.cashMovementId} IS NOT NULL`),
    foreignKey({
      name: "pos_gateway_manual_closes_shift_fk",
      columns: [table.tenantId, table.shiftId],
      foreignColumns: [posShifts.tenantId, posShifts.id],
    }),
    foreignKey({
      name: "pos_gateway_manual_closes_cash_movement_fk",
      columns: [table.tenantId, table.cashMovementId],
      foreignColumns: [cashMovements.tenantId, cashMovements.id],
    }),
    // legend-dfkgi: the shift of an approved cash close is the shift of its
    // own cash_out (a NULL part, a transfer or an open proposal, is not checked).
    foreignKey({
      name: "pos_gateway_manual_closes_cash_movement_shift_fk",
      columns: [table.tenantId, table.cashMovementId, table.shiftId],
      foreignColumns: [
        cashMovements.tenantId,
        cashMovements.id,
        cashMovements.shiftId,
      ],
    }),
    foreignKey({
      name: "pos_gateway_manual_closes_outlet_fk",
      columns: [table.tenantId, table.outletId],
      foreignColumns: [outlets.tenantId, outlets.id],
    }),
    check(
      "pos_gateway_manual_closes_amount_check",
      sql`${table.amountIdr} > 0`,
    ),
    check(
      "pos_gateway_manual_closes_method_check",
      sql`${table.method} IN ('transfer', 'cash')`,
    ),
    // legend-7hgg2: an approved cash close holds the drawer movement and the
    // shift it left; nothing else holds either.
    check(
      "pos_gateway_manual_closes_cash_check",
      sql`((${table.method} = 'cash' AND ${table.status} = 'approved') = (${table.cashMovementId} IS NOT NULL)) AND (${table.cashMovementId} IS NULL OR ${table.shiftId} IS NOT NULL) AND (${table.method} = 'cash' OR ${table.shiftId} IS NULL)`,
    ),
    check(
      "pos_gateway_manual_closes_source_check",
      sql`${table.source} IN ('cap_shortfall', 'no_intent', 'request_failed') AND (${table.source} = 'no_intent') = (${table.paymentIntentId} IS NULL)`,
    ),
    check(
      "pos_gateway_manual_closes_confirmed_check",
      sql`${table.source} <> 'cap_shortfall' OR ${table.financeConfirmed}`,
    ),
    check(
      "pos_gateway_manual_closes_status_check",
      sql`${table.status} IN ('proposed', 'approved', 'rejected')`,
    ),
    check(
      "pos_gateway_manual_closes_decided_check",
      sql`(${table.status} = 'proposed' AND ${table.decidedBy} IS NULL AND ${table.decidedAt} IS NULL) OR (${table.status} IN ('approved', 'rejected') AND ${table.decidedBy} IS NOT NULL AND ${table.decidedAt} IS NOT NULL)`,
    ),
    // Four-eyes: whoever approves is never who proposed. The proposer may
    // withdraw (reject) their own proposal.
    check(
      "pos_gateway_manual_closes_four_eyes_check",
      sql`${table.status} <> 'approved' OR ${table.decidedBy} <> ${table.proposedBy}`,
    ),
    check(
      "pos_gateway_manual_closes_reject_check",
      sql`(${table.status} = 'rejected') = (${table.rejectReason} IS NOT NULL)`,
    ),
    check(
      "pos_gateway_manual_closes_debit_check",
      sql`(${table.status} = 'approved') = (${table.debitAccount} IS NOT NULL) AND (${table.debitAccount} IS NULL OR ${table.debitAccount} IN ('customer_deposit', 'gateway_clearing'))`,
    ),
  ],
);
