// Service charge pools handed to a payroll run (bead legend-tz9hb, second
// opinion 1227 item 4; wired into the slips by legend-uqa8l, level K, tax).
//
// Distributing a pool (payroll-service-charge.service.ts) records
// `payroll_run_id` on the pool. Simulate turns the pool's allocations into one
// taxable `service_charge` earning line per (pool, employee) of the slip
// (`loadRunServiceChargeShares`); the amount is the allocation itself, so the
// slips of a run add up to the pools it holds and never to more. An allocation
// of someone who is not part of the run is refused (never silently dropped, so
// no share is lost). Lock proves the stored slip lines still equal the
// allocations of the pools the run holds (`assertServiceChargeLinesMatchPools`),
// else the run is stale and nothing is paid. When the run is reversed, the pool
// goes back to `approved` with `payroll_run_id` NULL, exactly once
// (`restoreServiceChargePoolsOfRun`), so it can be distributed to another run
// and is never paid twice. A pool stuck on a draft or simulated run can be let
// go with `releaseServiceChargePoolFromRun`.
//
// Trusted in-transaction helpers: the caller owns `withTenant` and the run row
// lock.

import { and, asc, eq, gt } from "drizzle-orm";
import { idr, type Idr, type ScopedTenantContext } from "@starter/shared/core";
import {
  payslipLineSchema,
  type PayrollRunId,
  type PayslipLine,
} from "@starter/shared/hris/payroll";
import {
  serviceChargeAllocations,
  serviceChargePools,
} from "../db/schema/payroll.ts";
import { isModuleEnabled } from "@starter/shared/platform";
import { accountMappings } from "../db/schema/accounting.ts";
import { tenants } from "../db/schema/platform-org.ts";
import { HttpError } from "../lib/http-error.ts";
import { recordAudit } from "./core-audit.ts";
import { hrisAuditEntry } from "./hris-access.ts";
import type { Tx } from "./permission-resolver.ts";

const AUDIT_SAFE_FIELDS = ["periodStart", "periodEnd", "status"] as const;

/** One employee's share of one pool held by the run (an allocation row). */
export type ServiceChargeShare = {
  poolId: string;
  employeeId: string;
  amountIdr: Idr;
};

/**
 * The shares of every pool the run holds (`distributed`), sorted by employee
 * then pool. Allocations of 0 are left out. Distribution already proved that
 * the allocations of a pool add up to the pool amount.
 */
export async function loadRunServiceChargeShares(
  tx: Tx,
  context: ScopedTenantContext,
  payrollRunId: PayrollRunId,
): Promise<ServiceChargeShare[]> {
  const rows = await tx
    .select({
      poolId: serviceChargeAllocations.poolId,
      employeeId: serviceChargeAllocations.employeeId,
      amountIdr: serviceChargeAllocations.amountIdr,
    })
    .from(serviceChargeAllocations)
    .innerJoin(
      serviceChargePools,
      and(
        eq(serviceChargePools.tenantId, serviceChargeAllocations.tenantId),
        eq(serviceChargePools.id, serviceChargeAllocations.poolId),
      ),
    )
    .where(
      and(
        eq(serviceChargeAllocations.tenantId, context.tenant.tenantId),
        eq(serviceChargePools.payrollRunId, payrollRunId),
        eq(serviceChargePools.status, "distributed"),
        gt(serviceChargeAllocations.amountIdr, idr(0)),
      ),
    )
    .orderBy(
      asc(serviceChargeAllocations.employeeId),
      asc(serviceChargeAllocations.poolId),
    );
  return rows;
}

/**
 * The payslip line of one share. Always taxable (income of the employee, so
 * it joins the PPh 21 gross; in doubt it is counted). The code and name follow
 * the tenant's active service charge component when it has one.
 */
export function serviceChargeLine(
  share: ServiceChargeShare,
  component: { code: string; name: string } | undefined,
): PayslipLine {
  return payslipLineSchema.parse({
    componentCode: component?.code ?? "SERVICE_CHARGE",
    name: component?.name ?? "Service Charge",
    category: "service_charge",
    kind: "earning",
    amountIdr: share.amountIdr,
    taxable: true,
    quantity: null,
    sourceId: share.poolId,
  });
}

const staleServiceCharge = () =>
  new HttpError(
    409,
    "PAYROLL_RUN_RESULT_STALE",
    "Pembagian service charge di payroll ini berubah setelah disimulasikan. Simulasikan ulang sebelum mengunci.",
  );

/**
 * Lock-time guard (legend-azvdt): the payroll journal credits or debits the
 * entity's `service_charge` account, so a run that holds a pool cannot lock
 * without that mapping. Checked before any write: otherwise the lock would
 * commit and the journal would stay stuck on ACCOUNT_MAPPING_MISSING. Only
 * when accounting is on for the tenant (the bridge ignores payroll otherwise).
 */
export async function assertServiceChargeAccountMapped(
  tx: Tx,
  context: ScopedTenantContext,
  legalEntityId: string,
  shares: readonly ServiceChargeShare[],
): Promise<void> {
  if (shares.length === 0) return;
  const tenantId = context.tenant.tenantId;
  const [tenant] = await tx
    .select({ featureFlags: tenants.featureFlags })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (!isModuleEnabled(tenant?.featureFlags ?? null, "accounting")) return;
  const [mapped] = await tx
    .select({ accountId: accountMappings.accountId })
    .from(accountMappings)
    .where(
      and(
        eq(accountMappings.tenantId, tenantId),
        eq(accountMappings.legalEntityId, legalEntityId),
        eq(accountMappings.role, "service_charge"),
      ),
    )
    .limit(1);
  if (!mapped)
    throw new HttpError(
      409,
      "PAYROLL_SERVICE_CHARGE_ACCOUNT_UNMAPPED",
      "Payroll ini memuat service charge, tetapi badan usaha ini belum punya pemetaan akun service charge untuk jurnal payroll. Atur pemetaan akunnya di Akuntansi, lalu kunci payroll lagi.",
    );
}

/**
 * Lock-time proof: every service charge line of the stored slips is backed by
 * a pool (a line without a pool source is stale) and they equal, per (pool, employee), the allocations of
 * the pools the run holds now. A pool handed over or let go after the
 * simulation, or a changed share, is 409 PAYROLL_RUN_RESULT_STALE before any
 * write, so the run never pays a pool twice, more than it holds, or not at all.
 */
export function assertServiceChargeLinesMatchPools(
  shares: readonly ServiceChargeShare[],
  slips: readonly {
    employeeId: string;
    lines: readonly Pick<PayslipLine, "category" | "sourceId" | "amountIdr">[];
  }[],
): void {
  const key = (poolId: string, employeeId: string) => `${poolId}|${employeeId}`;
  const expected = new Map<string, number>();
  for (const share of shares)
    expected.set(
      key(share.poolId, share.employeeId),
      (expected.get(key(share.poolId, share.employeeId)) ?? 0) +
        share.amountIdr,
    );
  const actual = new Map<string, number>();
  for (const slip of slips)
    for (const line of slip.lines)
      if (line.category === "service_charge") {
        // No source = a line no pool backs (a manual component): stale.
        if (line.sourceId === null) throw staleServiceCharge();
        actual.set(
          key(line.sourceId, slip.employeeId),
          (actual.get(key(line.sourceId, slip.employeeId)) ?? 0) +
            line.amountIdr,
        );
      }
  if (expected.size !== actual.size) throw staleServiceCharge();
  for (const [k, amount] of expected)
    if (actual.get(k) !== amount) throw staleServiceCharge();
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
