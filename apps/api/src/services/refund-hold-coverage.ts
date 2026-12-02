// 1119 (ronde 12): one rule for closing a refund-recon hold as
// `counted_against_intent`. The hold closes only when the provider refund facts
// on record for ITS refund (same intent, refund id kind and id, provider
// transaction) add up to the hold's amount: the amounts are compared, never
// the mere presence of a fact. A fact below the hold leaves the hold open in
// full (it still counts against the refund limit); nothing lowers a hold.
// 1126 P3-4: a fact serves one hold only. A fact another hold is bound to
// (`refund_recon_holds.matched_fact_id`) is not counted for this one.
//
// Leaf module (imports no refund service) so the hold resolver, the live-own
// auto-close and `openReconHoldIdrSql` share one definition.
import type { TenantId } from "@starter/shared/core";
import { sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { paymentIntents } from "../db/schema/index.ts";
import { ownRefundEchoesFactSql } from "./payment-provider-refunded-foreign-sql.ts";
import type { Tx } from "./permission-resolver.ts";

const PROVIDER = "doit";

/**
 * SQL: what the provider facts on record carry for the refund a hold names,
 * for a row aliased `h` (a `refund_recon_holds` row, or a row with the same
 * key columns). A fact that is the echo of our own refund is not counted (the
 * refund is already subtracted from the pool). A hold that names no
 * transaction (`provider_payment_ref` NULL) is covered by nothing. 1126 P3-4:
 * a fact another hold (`b.id <> h.id`) is bound to is not counted either.
 */
export const holdFactCoveredIdrSql: SQL = sql`coalesce((SELECT sum(hr.amount_idr)
          FROM payment_provider_refunds hr
          WHERE hr.tenant_id=h.tenant_id AND hr.payment_intent_id=h.payment_intent_id
            AND hr.provider=${PROVIDER}
            AND hr.refund_id_kind=h.provider_refund_id_kind
            AND hr.provider_refund_id=h.provider_refund_id
            AND hr.provider_payment_ref=h.provider_payment_ref
            AND NOT EXISTS (SELECT 1 FROM refund_recon_holds b
              WHERE b.tenant_id=hr.tenant_id AND b.matched_fact_id=hr.id
                AND b.id <> h.id)
            AND NOT EXISTS (SELECT 1 FROM payment_refunds own
              WHERE own.status <> 'failed'
                AND ${ownRefundEchoesFactSql("own", "hr")})), 0)`;

/**
 * SQL predicate for the WHERE of an UPDATE that closes a hold (one atomic
 * statement): true when the facts cover the hold's amount. `holdId` is the id
 * column of the hold being updated.
 */
export const holdFactCoversSql = (tenantId: TenantId, holdId: AnyColumn): SQL =>
  sql`EXISTS (SELECT 1 FROM refund_recon_holds h
    WHERE h.tenant_id = ${tenantId}::uuid AND h.id = ${holdId}
      AND ${holdFactCoveredIdrSql} >= h.amount_idr)`;

export type HoldFactCoverage = {
  coveredIdr: number;
  heldIdr: number;
  covers: boolean;
};

/**
 * What the facts on record carry for one refund of one provider transaction
 * against the amount the hold holds. Read in the transaction (and under the
 * locks) that closes the hold.
 */
export async function holdFactCoverage(
  tx: Tx,
  tenantId: TenantId,
  key: {
    /** The hold being closed: a fact bound to another hold is not counted. */
    holdId: string;
    intentId: string;
    refundIdKind: string;
    providerRefundId: string;
    providerPaymentRef: string;
  },
  heldIdr: number,
): Promise<HoldFactCoverage> {
  const { rows } =
    await tx.execute(sql`SELECT ${holdFactCoveredIdrSql}::text AS covered
    FROM (SELECT ${tenantId}::uuid AS tenant_id,
        ${key.holdId}::uuid AS id,
        ${key.intentId}::uuid AS payment_intent_id,
        ${key.refundIdKind}::text AS provider_refund_id_kind,
        ${key.providerRefundId}::text AS provider_refund_id,
        ${key.providerPaymentRef}::text AS provider_payment_ref) h`);
  const coveredIdr = Number(rows[0]?.covered ?? 0);
  return { coveredIdr, heldIdr, covers: coveredIdr >= heldIdr };
}

/** Completed refunds of ours on one provider transaction that no provider row
 * echoes: those of the intent's own transaction (not a fund's), and those of a
 * parked fund whose evidence is this transaction (sent on the fund's own
 * transaction, whichever it is). A fund without that evidence is not counted. */
export const ownCompletedIdrSql = (
  tenantId: TenantId,
  intentId: string,
  providerPaymentRef: string,
  ownTransaction: boolean,
) => sql`(
  SELECT coalesce(sum(r.amount_idr), 0) FROM payment_refunds r
   WHERE r.tenant_id = ${tenantId}::uuid
     AND r.payment_intent_id = ${intentId}::uuid
     AND r.status = 'completed'
     AND ((r.unallocated_fund_id IS NULL AND ${ownTransaction}::boolean)
       OR EXISTS (SELECT 1 FROM payment_unallocated_funds f
         JOIN payment_evidence fe
           ON fe.tenant_id = f.tenant_id AND fe.id = f.evidence_id
         WHERE f.tenant_id = r.tenant_id
           AND f.id = r.unallocated_fund_id
           AND fe.provider = ${PROVIDER}
           AND fe.provider_ref = ${providerPaymentRef}))
     -- 1063 9uz9n: a fact echoes our refund only from the same intent and
     -- transaction (and not above our amount); else both count.
     AND NOT EXISTS (SELECT 1 FROM payment_provider_refunds p
       WHERE ${ownRefundEchoesFactSql("r", "p")}))`;

/**
 * SQL scalar: what is left of one provider transaction of the intent (the
 * rupiah left after the provider refunds recorded on it and our completed
 * refunds of it). The one definition of `transactionLeftIdr` and
 * `syntheticFullCoversSql`.
 */
const transactionLeftSql = (
  tenantId: TenantId,
  intent: typeof paymentIntents.$inferSelect,
  providerPaymentRef: string,
): SQL => sql`(coalesce((SELECT sum(e.amount_idr) FROM payment_evidence e
        WHERE e.tenant_id = ${tenantId}::uuid
          AND e.payment_intent_id = ${intent.id}::uuid
          AND e.provider = ${PROVIDER}
          AND e.provider_ref = ${providerPaymentRef}), ${String(intent.amountIdr)}::numeric)
    - (SELECT coalesce(sum(p.amount_idr), 0) FROM payment_provider_refunds p
        WHERE p.tenant_id = ${tenantId}::uuid
          AND p.payment_intent_id = ${intent.id}::uuid
          AND p.provider = ${PROVIDER}
          AND p.provider_payment_ref = ${providerPaymentRef})
    - ${ownCompletedIdrSql(tenantId, intent.id, providerPaymentRef, providerPaymentRef === intent.providerRef)})`;

/**
 * legend-o5iyl (1125), the official exception to the 1119 rule for a
 * `synthetic_full` hold (CTO decision, 2 Dec): the provider's `refunded` status
 * is about the WHOLE transaction, so the hold is measured by the transaction,
 * not by its fact. Predicate: nothing is left of the transaction (the provider
 * rows and our completed refunds account for all of it) AND no refund of ours
 * is still on its way for it (pending or approved; a refund of a parked fund of
 * ANOTHER transaction is not part of this one). Else the hold stays open. One
 * statement, for the WHERE of the closing UPDATE and for the resolver; read
 * under the intent lock. Never adds a fact.
 */
export const syntheticFullCoversSql = (
  tenantId: TenantId,
  intent: typeof paymentIntents.$inferSelect,
  providerPaymentRef: string,
): SQL => sql`(${transactionLeftSql(tenantId, intent, providerPaymentRef)} <= 0
  AND NOT EXISTS (SELECT 1 FROM payment_refunds r
    WHERE r.tenant_id = ${tenantId}::uuid
      AND r.payment_intent_id = ${intent.id}::uuid
      AND r.status IN ('pending', 'approved')
      AND NOT (r.unallocated_fund_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM payment_unallocated_funds f
          JOIN payment_evidence fe
            ON fe.tenant_id = f.tenant_id AND fe.id = f.evidence_id
         WHERE f.tenant_id = r.tenant_id
           AND f.id = r.unallocated_fund_id
           AND (fe.provider <> ${PROVIDER}
             OR fe.provider_ref <> ${providerPaymentRef})))))`;

/** `syntheticFullCoversSql` read in the transaction that closes the hold. */
export async function syntheticFullCovers(
  tx: Tx,
  tenantId: TenantId,
  intent: typeof paymentIntents.$inferSelect,
  providerPaymentRef: string,
): Promise<boolean> {
  const { rows } = await tx.execute(
    sql`SELECT ${syntheticFullCoversSql(tenantId, intent, providerPaymentRef)} AS ok`,
  );
  return rows[0]?.ok === true;
}

/**
 * What is left of one provider transaction of the intent: its amount (the
 * recorded evidence of the reference, else the intent's own amount) minus the
 * provider refunds recorded on it, minus our completed refunds of it (see
 * `ownCompletedIdrSql`). Read under the intent lock.
 */
export async function transactionLeftIdr(
  tx: Tx,
  tenantId: TenantId,
  intent: typeof paymentIntents.$inferSelect,
  providerPaymentRef: string,
): Promise<number> {
  const { rows } = await tx.execute(
    sql`SELECT ${transactionLeftSql(tenantId, intent, providerPaymentRef)}::text AS left_idr`,
  );
  return Number(rows[0]?.left_idr ?? 0);
}
