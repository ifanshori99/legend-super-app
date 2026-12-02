// EDC reconciliation alerts (X1 legend-wasr7.10, cloud-only release §3).
// Manual EDC is the normal path: a hand-keyed slip books the bill but stays
// `needs_reconciliation` ("perlu dicek") until a person matches it to the bank
// settlement. Two alerts reach the outlet supervisors and the owners:
//
// - mismatch: the evidence states another amount than the row, or the bank
//   statement line of a manual slip names another reference. The resolve is
//   refused, the row stays flagged, and one alert per (row, kind, stated
//   amount) is sent in its own transaction.
// - overdue: a flagged sale that backs a live tender is still unmatched more
//   than a day after it was keyed. One alert per shift and due day (Asia/
//   Jakarta), grouped in SQL; groups already alerted are skipped there, before
//   the limit, so an old backlog never hides a newer group.
//
// - ecr missing (wasr7.33): an approved ECR sale that backs a live tender has
//   no bank settlement line after a day; see alertEcrApprovedWithoutSettlement.
//
// Alert ids are uuids derived from a stable key (sha256 for a mismatch, md5
// in SQL for an overdue group so the query can skip it), so the notification
// consumer (notification_outbox, ON CONFLICT DO NOTHING) sends each once.
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  outletIdSchema,
  uuidToUlid,
  type ScopedTenantContext,
} from "@starter/shared/core";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { logger } from "../lib/logger.ts";
import { notifyOutletSupervisors } from "./edge-sync-conflict-alert.ts";

/** H+1: a manual slip unmatched this long warns its shift. */
export const EDC_RECONCILIATION_OVERDUE_MS = 24 * 60 * 60 * 1000;
/** Groups (shift, due day) alerted per run; the rest wait for the next run. */
const OVERDUE_GROUP_LIMIT = 100;
const OVERDUE_EVENT = "pos_shift.edc_reconciliation_overdue";
const ECR_MISSING_EVENT = "edc_transaction.ecr_settlement_missing";
/**
 * One done outbox row per sale already alerted (deterministic source event id
 * from tenant + sale id): the alert group key holds the set of sales, so a
 * changed group alone cannot tell which sales were already reported.
 */
const ECR_MISSING_SALE_EVENT = "edc_transaction.ecr_settlement_missing_sale";

function alertUlid(key: readonly string[]): string {
  const hex = createHash("sha256")
    .update(JSON.stringify(key))
    .digest("hex")
    .slice(0, 32);
  return uuidToUlid(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

const rupiah = (value: number) => `Rp ${value.toLocaleString("id-ID")}`;

export type EdcReconciliationMismatch = {
  /** `amount`: another charged amount; `reference`: another bank RRN;
   * `terminal` (X2): the bank line names the RRN on another terminal;
   * `void` (X2): the bank voided an approved sale. */
  kind: "amount" | "reference" | "terminal" | "void";
  edcTransactionId: string;
  outletId: string;
  amountIdr: number;
  /** What the evidence states; null when it states no amount. */
  chargedAmountIdr: number | null;
};

/**
 * Alerts once per row, kind and stated amount. Runs in its own tenant
 * transaction (the refused resolve rolled back); never throws.
 */
export async function alertEdcReconciliationMismatch(
  context: ScopedTenantContext,
  mismatch: EdcReconciliationMismatch,
  now: Date = new Date(),
): Promise<void> {
  const tenantId = context.tenant.tenantId;
  const charged =
    mismatch.chargedAmountIdr === null ? "" : String(mismatch.chargedAmountIdr);
  const id = alertUlid([
    "edc_transaction.reconciliation_mismatch",
    tenantId,
    mismatch.edcTransactionId.toLowerCase(),
    mismatch.kind,
    charged,
  ]);
  const body =
    mismatch.kind === "amount" && mismatch.chargedAmountIdr !== null
      ? `Bukti bank menyebut ${rupiah(mismatch.chargedAmountIdr)}, tercatat ${rupiah(mismatch.amountIdr)}. Transaksi tetap perlu dicek; periksa slip dan laporan bank sebelum memutuskan koreksi.`
      : mismatch.kind === "void"
        ? `Laporan bank mencatat void atau pembatalan untuk pembayaran EDC yang tercatat disetujui (${rupiah(mismatch.amountIdr)}). Periksa slip dan laporan bank sebelum memutuskan koreksi.`
        : mismatch.kind === "terminal"
          ? `Laporan bank mencatat nomor referensi ini di terminal EDC lain (${rupiah(mismatch.amountIdr)}). Transaksi tetap perlu dicek; periksa slip dan laporan bank sebelum memutuskan koreksi.`
          : `Nomor referensi di laporan bank tidak sama dengan slip EDC manual yang dicatat kasir (${rupiah(mismatch.amountIdr)}). Transaksi tetap perlu dicek; periksa slip dan laporan bank sebelum memutuskan koreksi.`;
  try {
    await withTenant(db, context, (tx) =>
      notifyOutletSupervisors(
        tx,
        context,
        {
          tenantId,
          outletId: outletIdSchema.parse(mismatch.outletId),
          category: "operational_anomaly",
          alsoOwners: true,
          recordEmpty: true,
          id,
          eventName: "edc_transaction.reconciliation_mismatch",
          aggregateType: "edc_transaction",
          aggregateId: id,
          payload: {
            edcTransactionId: mismatch.edcTransactionId,
            kind: mismatch.kind,
            amountIdr: String(mismatch.amountIdr),
            chargedAmountIdr: charged,
          },
          title: "Selisih rekonsiliasi EDC",
          body,
        },
        now,
      ),
    );
  } catch (err) {
    logger.warn(
      { err, tenantId, edcTransactionId: mismatch.edcTransactionId },
      "EDC reconciliation mismatch alert failed",
    );
  }
}

export type EdcSettlementUnknownTerminals = {
  fileId: string;
  outletId: string;
  /** Terminal codes of the file that are not this outlet's (for its bank). */
  terminalCodes: readonly string[];
  lineCount: number;
  totalIdr: number;
};

/**
 * X2 review P3 5: one alert per import for the lines naming a terminal the
 * outlet has not registered for the bank (money the books cannot place).
 * Own transaction, after the import committed; never throws.
 */
export async function alertEdcSettlementUnknownTerminals(
  context: ScopedTenantContext,
  input: EdcSettlementUnknownTerminals,
  now: Date = new Date(),
): Promise<void> {
  const tenantId = context.tenant.tenantId;
  const id = alertUlid([
    "edc_settlement.unknown_terminal",
    tenantId,
    input.fileId.toLowerCase(),
  ]);
  const codes = input.terminalCodes.slice(0, 10).join(", ");
  try {
    await withTenant(db, context, (tx) =>
      notifyOutletSupervisors(
        tx,
        context,
        {
          tenantId,
          outletId: outletIdSchema.parse(input.outletId),
          category: "operational_anomaly",
          alsoOwners: true,
          recordEmpty: true,
          id,
          eventName: "edc_settlement.unknown_terminal",
          aggregateType: "edc_settlement",
          aggregateId: id,
          payload: {
            fileId: input.fileId,
            terminalCodes: codes,
            count: String(input.lineCount),
            totalIdr: String(input.totalIdr),
          },
          title: "Terminal EDC tidak dikenal di laporan bank",
          body: `${input.lineCount} baris laporan bank (${rupiah(input.totalIdr)}) memakai terminal yang tidak terdaftar di outlet ini: ${codes}. Periksa data terminal EDC dan laporan bank.`,
        },
        now,
      ),
    );
  } catch (err) {
    logger.warn(
      { err, tenantId, fileId: input.fileId },
      "EDC settlement unknown terminal alert failed",
    );
  }
}

export type EdcOverdueAlertResult = { shifts: number; rows: number };

type OverdueGroup = {
  alert_uuid: string;
  outlet_id: string;
  shift_id: string | null;
  group_key: string;
  due_date: string;
  row_count: number;
  total_idr: string;
};

/**
 * Warns each shift that holds flagged EDC sales booked as live tenders and
 * keyed more than a day ago: one alert per (shift, due day). A tender without
 * a shift is its own group (keyed by the ledger row). A failing group never
 * stops the others.
 */
export async function alertOverdueEdcReconciliation(
  context: ScopedTenantContext,
  now: Date = new Date(),
): Promise<EdcOverdueAlertResult> {
  const tenantId = context.tenant.tenantId;
  const cutoff = new Date(now.getTime() - EDC_RECONCILIATION_OVERDUE_MS);
  const groups = await withTenant(db, context, async (tx) => {
    const result = await tx.execute<OverdueGroup>(sql`
      WITH overdue AS (
        SELECT e.outlet_id,
               coalesce(t.shift_id, o.shift_id) AS shift_id,
               coalesce('shift:' || coalesce(t.shift_id, o.shift_id)::text,
                        'row:' || e.id::text) AS group_key,
               to_char(((e.created_at + interval '24 hours')
                          AT TIME ZONE 'Asia/Jakarta')::date, 'YYYY-MM-DD') AS due_date,
               e.amount_idr,
               e.created_at
        FROM edc_transactions e
        JOIN pos_order_tenders t
          ON t.tenant_id = e.tenant_id
         AND t.edc_transaction_id = e.id
         AND t.status NOT IN ('voided', 'failed')
        LEFT JOIN pos_orders o
          ON o.tenant_id = t.tenant_id AND o.order_id = t.order_id
        WHERE e.tenant_id = ${tenantId}::uuid
          AND e.type = 'sale'
          AND e.needs_reconciliation
          AND e.created_at <= ${cutoff.toISOString()}::timestamptz
      )
      , grouped AS (
        SELECT md5(concat_ws(':', ${OVERDUE_EVENT}::text, ${tenantId}::text,
                             group_key, due_date))::uuid AS alert_uuid,
               outlet_id, shift_id, group_key, due_date,
               count(*)::int AS row_count, sum(amount_idr) AS total_idr,
               min(created_at) AS oldest
        FROM overdue
        GROUP BY outlet_id, shift_id, group_key, due_date
      )
      SELECT g.alert_uuid::text AS alert_uuid, g.outlet_id::text AS outlet_id,
             g.shift_id::text AS shift_id, g.group_key, g.due_date, g.row_count,
             g.total_idr::text AS total_idr
      FROM grouped g
      WHERE NOT EXISTS (
        SELECT 1 FROM notification_outbox n
        WHERE n.tenant_id = ${tenantId}::uuid AND n.source_event_id = g.alert_uuid
      )
      ORDER BY g.oldest ASC
      LIMIT ${OVERDUE_GROUP_LIMIT}
    `);
    return result.rows;
  });
  const result: EdcOverdueAlertResult = { shifts: 0, rows: 0 };
  for (const group of groups) {
    const id = uuidToUlid(group.alert_uuid);
    try {
      // A rerun of the same group is a no-op in the consumer (same id).
      await withTenant(db, context, (tx) =>
        notifyOutletSupervisors(
          tx,
          context,
          {
            tenantId,
            outletId: outletIdSchema.parse(group.outlet_id),
            category: "operational_anomaly",
            alsoOwners: true,
            recordEmpty: true,
            id,
            eventName: OVERDUE_EVENT,
            aggregateType: "pos_shift",
            aggregateId: id,
            payload: {
              outletId: group.outlet_id,
              shiftId: group.shift_id ?? "",
              dueDate: group.due_date,
              count: String(group.row_count),
              totalIdr: group.total_idr,
            },
            title: "EDC manual belum cocok",
            body: `${group.row_count} pembayaran EDC manual (${rupiah(Number(group.total_idr))}) di shift ini belum cocok dengan laporan bank lebih dari 1 hari. Cocokkan di halaman rekonsiliasi EDC.`,
          },
          now,
        ),
      );
      result.shifts += 1;
      result.rows += group.row_count;
    } catch (err) {
      logger.warn(
        { err, tenantId, shiftId: group.shift_id },
        "EDC reconciliation overdue alert failed",
      );
    }
  }
  return result;
}

type MissingSettlementGroup = {
  alert_uuid: string;
  outlet_id: string;
  due_date: string;
  imported: boolean;
  row_count: number;
  total_idr: string;
  sale_ids: string;
};

/**
 * legend-wasr7.33 (second opinion 1273 P3 3): the only proof that an ECR sale
 * was approved is the tablet's answer, so an approved ECR sale that backs a
 * live tender and has no matched bank settlement line (an `edc_settlement_rows`
 * line with status matched; the import decided terminal, RRN and amount; a
 * mismatch line does not close it) more than a day after the cloud first saw
 * it (never the tablet's own clock) warns the outlet supervisors and
 * owners, whether or not the "perlu dicek" flag is still set. Two texts: the
 * outlet imported a settlement since the sale (the bank did not list it) or
 * did not (the settlement is not imported yet). One alert per (outlet, due
 * day, text, set of sales) and each sale is alerted once ever (a marker row
 * written with the alert; this alarm never shipped before the markers, so no
 * older alerts need reading): a rerun is a no-op, a new late sale alerts alone.
 * The H+1 cut is the database clock. Alert only: no money, tender or flag
 * changes. Never throws.
 */
export async function alertEcrApprovedWithoutSettlement(
  context: ScopedTenantContext,
  now: Date = new Date(),
): Promise<EdcOverdueAlertResult> {
  const tenantId = context.tenant.tenantId;
  const result: EdcOverdueAlertResult = { shifts: 0, rows: 0 };
  let groups: MissingSettlementGroup[];
  try {
    groups = await withTenant(db, context, async (tx) => {
      const found = await tx.execute<MissingSettlementGroup>(sql`
        WITH missing AS (
          SELECT e.id, e.outlet_id, e.amount_idr, s.seen_at AS created_at,
                 to_char(((s.seen_at + interval '24 hours')
                            AT TIME ZONE 'Asia/Jakarta')::date, 'YYYY-MM-DD') AS due_date,
                 EXISTS (
                   SELECT 1 FROM edc_settlement_files f
                   WHERE f.tenant_id = e.tenant_id
                     AND f.outlet_id = e.outlet_id
                     AND f.bank = e.bank
                     AND f.created_at >= s.seen_at
                 ) AS imported
          FROM edc_transactions e
          -- An edge row's created_at is the tablet's own clock (a forged
          -- future time must not hide the sale): age counts from the first
          -- time the cloud received it (edge_edc_ingests.created_at, set by
          -- the database and never updated); LEAST ignores a missing ingest.
          LEFT JOIN edge_edc_ingests i
            ON i.tenant_id = e.tenant_id AND i.transaction_id = e.id
          CROSS JOIN LATERAL (
            SELECT LEAST(e.created_at, i.created_at) AS seen_at
          ) s
          WHERE e.tenant_id = ${tenantId}::uuid
            AND e.type = 'sale'
            AND e.mode = 'ecr'
            AND e.status = 'approved'
            AND s.seen_at <= now() - interval '24 hours'
            AND EXISTS (
              SELECT 1 FROM pos_order_tenders t
              WHERE t.tenant_id = e.tenant_id
                AND t.edc_transaction_id = e.id
                AND t.status NOT IN ('voided', 'failed')
            )
            AND NOT EXISTS (
              SELECT 1 FROM edc_settlement_rows r
              WHERE r.tenant_id = e.tenant_id
                AND r.matched_edc_transaction_id = e.id
                AND r.match_status = 'matched'
            )
            AND NOT EXISTS (
              SELECT 1 FROM notification_outbox n
              WHERE n.tenant_id = e.tenant_id
                AND n.source_event_id = md5(concat_ws(':', ${ECR_MISSING_SALE_EVENT}::text,
                                                     e.tenant_id::text, e.id::text))::uuid
            )
        )
        , grouped AS (
          SELECT md5(concat_ws(':', ${ECR_MISSING_EVENT}::text, ${tenantId}::text,
                               outlet_id::text, due_date, imported::text,
                               string_agg(id::text, ',' ORDER BY id)))::uuid AS alert_uuid,
                 outlet_id, due_date, imported,
                 count(*)::int AS row_count, sum(amount_idr) AS total_idr,
                 string_agg(id::text, ',' ORDER BY id) AS sale_ids,
                 min(created_at) AS oldest
          FROM missing
          GROUP BY outlet_id, due_date, imported
        )
        SELECT g.alert_uuid::text AS alert_uuid, g.outlet_id::text AS outlet_id,
               g.due_date, g.imported, g.row_count, g.total_idr::text AS total_idr,
               g.sale_ids
        FROM grouped g
        WHERE NOT EXISTS (
          SELECT 1 FROM notification_outbox n
          WHERE n.tenant_id = ${tenantId}::uuid AND n.source_event_id = g.alert_uuid
        )
        ORDER BY g.oldest ASC
        LIMIT ${OVERDUE_GROUP_LIMIT}
      `);
      return found.rows;
    });
  } catch (err) {
    logger.warn({ err, tenantId }, "EDC ECR missing settlement query failed");
    return result;
  }
  for (const group of groups) {
    const id = uuidToUlid(group.alert_uuid);
    try {
      const sent = await withTenant(db, context, async (tx) => {
        // Two workers can hold different sets ({s1} and {s1,s2}) with
        // different group keys: serialize per outlet, then read the markers
        // again. A set that changed under us is skipped, the next run builds
        // the right one.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`edc-ecr-missing:${tenantId}:${group.outlet_id}`}, 0))`,
        );
        const fresh = await tx.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n
          FROM unnest(string_to_array(${group.sale_ids}, ',')) AS sale_id
          WHERE NOT EXISTS (
            SELECT 1 FROM notification_outbox o
            WHERE o.tenant_id = ${tenantId}::uuid
              AND o.source_event_id = md5(concat_ws(':', ${ECR_MISSING_SALE_EVENT}::text,
                                                    ${tenantId}::text, sale_id))::uuid
          )
        `);
        if (fresh.rows[0]?.n !== group.row_count) return false;
        await notifyOutletSupervisors(
          tx,
          context,
          {
            tenantId,
            outletId: outletIdSchema.parse(group.outlet_id),
            category: "operational_anomaly",
            alsoOwners: true,
            recordEmpty: true,
            id,
            eventName: ECR_MISSING_EVENT,
            aggregateType: "edc_transaction",
            aggregateId: id,
            payload: {
              outletId: group.outlet_id,
              dueDate: group.due_date,
              imported: group.imported ? "yes" : "no",
              count: String(group.row_count),
              totalIdr: group.total_idr,
              // Payload values are short strings: the first ids are enough to
              // find the rows; the rest are in the same reconciliation view.
              edcTransactionIds: group.sale_ids.slice(0, 400),
            },
            title: group.imported
              ? "EDC ECR tidak ada di laporan bank"
              : "Settlement EDC belum diimpor",
            body: group.imported
              ? `${group.row_count} pembayaran EDC (${rupiah(Number(group.total_idr))}) tercatat disetujui lebih dari 1 hari lalu, tetapi tidak ditemukan di laporan settlement yang sudah diimpor. Periksa slip dan laporan bank; uang tidak diubah otomatis.`
              : `${group.row_count} pembayaran EDC (${rupiah(Number(group.total_idr))}) tercatat disetujui lebih dari 1 hari lalu, tetapi settlement belum diimpor. Impor laporan settlement bank outlet ini lalu periksa hasilnya.`,
          },
          now,
        );
        // Same transaction as the alert: either both are recorded or neither.
        await tx.execute(sql`
          INSERT INTO notification_outbox
            (tenant_id, id, outlet_id, source_event_id, event_type, payload, status, attempts)
          SELECT ${tenantId}::uuid, gen_random_uuid(), ${group.outlet_id}::uuid,
                 md5(concat_ws(':', ${ECR_MISSING_SALE_EVENT}::text, ${tenantId}::text, sale_id))::uuid,
                 ${ECR_MISSING_SALE_EVENT}, jsonb_build_object('edcTransactionId', sale_id),
                 'done', 1
          FROM unnest(string_to_array(${group.sale_ids}, ',')) AS sale_id
          ON CONFLICT DO NOTHING
        `);
        return true;
      });
      if (sent) {
        result.shifts += 1;
        result.rows += group.row_count;
      }
    } catch (err) {
      logger.warn(
        { err, tenantId, outletId: group.outlet_id },
        "EDC ECR missing settlement alert failed",
      );
    }
  }
  return result;
}
