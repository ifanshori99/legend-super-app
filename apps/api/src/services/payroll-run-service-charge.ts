// Service charge pools handed to a payroll run (bead legend-tz9hb, second
// opinion 1227 item 4; follow-up card: wire the service charge total into the
// payslips, level K, tax).
//
// State today: distributing a pool (payroll-service-charge.service.ts) only
// records `payroll_run_id` on the pool. Nothing turns that pool into payslip
// lines or run totals, so no service charge money leaves with the run. Until
// the total is wired, a run that holds a distributed pool is refused at
// simulate and at lock (`assertNoDistributedServiceChargePool`): refusing never
// pays anyone more. When the run is reversed, the pool goes back to `approved`
// with `payroll_run_id` NULL, exactly once (`restoreServiceChargePoolsOfRun`),
// so it can be distributed to another run and is never paid twice.
//
// Trusted in-transaction helpers: the caller owns `withTenant` and the run row
// lock.

import { and, eq } from "drizzle-orm";
import type { ScopedTenantContext } from "@starter/shared/core";
import type { PayrollRunId } from "@starter/shared/hris/payroll";
import { serviceChargePools } from "../db/schema/payroll.ts";
import { HttpError } from "../lib/http-error.ts";
import { recordAudit } from "./core-audit.ts";
import { hrisAuditEntry } from "./hris-access.ts";
import type { Tx } from "./permission-resolver.ts";

const AUDIT_SAFE_FIELDS = ["periodStart", "periodEnd", "status"] as const;

/**
 * 409 while the run holds a distributed service charge pool: the pool's money
 * is not part of any payslip or total yet.
 */
export async function assertNoDistributedServiceChargePool(
  tx: Tx,
  context: ScopedTenantContext,
  payrollRunId: PayrollRunId,
): Promise<void> {
  const [held] = await tx
    .select({ id: serviceChargePools.id })
    .from(serviceChargePools)
    .where(
      and(
        eq(serviceChargePools.tenantId, context.tenant.tenantId),
        eq(serviceChargePools.payrollRunId, payrollRunId),
        eq(serviceChargePools.status, "distributed"),
      ),
    )
    .limit(1);
  if (held)
    throw new HttpError(
      409,
      "PAYROLL_SERVICE_CHARGE_NOT_WIRED",
      "Payroll ini memuat pool service charge yang belum bisa masuk slip dan total. Simulasi dan penguncian ditahan.",
    );
}

/**
 * Reversal of a run: its distributed pools go back to `approved` and let go of
 * the run. The status filter makes a repeat find nothing. Returns the number of
 * pools restored.
 */
export async function restoreServiceChargePoolsOfRun(
  tx: Tx,
  context: ScopedTenantContext,
  actorUserId: string,
  payrollRunId: PayrollRunId,
  now: Date,
): Promise<number> {
  const rows = await tx
    .update(serviceChargePools)
    .set({ status: "approved", payrollRunId: null, updatedAt: now })
    .where(
      and(
        eq(serviceChargePools.tenantId, context.tenant.tenantId),
        eq(serviceChargePools.payrollRunId, payrollRunId),
        eq(serviceChargePools.status, "distributed"),
      ),
    )
    .returning();
  for (const row of rows)
    await recordAudit(
      tx,
      context,
      hrisAuditEntry(context, actorUserId, now, {
        outletId: row.outletId,
        action: "payroll.service_charge_pool.restored",
        objectType: "service_charge_pool",
        objectId: row.id,
        after: {
          periodStart: row.periodStart,
          periodEnd: row.periodEnd,
          status: row.status,
        },
      }),
      AUDIT_SAFE_FIELDS,
    );
  return rows.length;
}
