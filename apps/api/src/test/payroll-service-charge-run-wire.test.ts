// Service charge pool vs payroll run (beads legend-tz9hb, legend-uqa8l; second
// opinion 1227 item 4; founder rule "jangan sampai rugi"). Distributing a pool
// records `payroll_run_id`; simulate turns each share into a taxable slip line.
//
// RULES UNDER TEST
//  1. [simulate-wires] a run holding a distributed pool simulates; the run
//     totals carry exactly the pool as service charge (never more), it is in
//     gross, and PPh 21 is higher than the same employee's without the pool.
//  2. [simulate-twice] simulating again gives the same totals (no double).
//  3. [share-split] two shares add up to the pool; each is a slip line.
//  4. [excluded] a share of someone outside the run refuses the simulation
//     (409) and a release lets the run simulate; a frozen run refuses release.
//  5. [lock-pays-once] lock succeeds, the pool stays distributed on its run;
//     a pool handed over after the simulation makes lock stale (409), nothing
//     locks.
//  5b. [manual-line] an employee component of category service_charge refuses
//     the simulation (it would pay beside the pool share); a service charge
//     line no pool backs is stale at lock.
//  5c. [share-gross] a share is always gross scheme (PPh 21 withheld, no tax
//     allowance) and never a BPJS base, whatever the tenant component says.
//  6. [reversal-restores] reversal of a locked run that carries a pool sets
//     the pool back to approved with a NULL run, exactly once; the shares are
//     untouched; it can be distributed again, to one run only.
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import { payrollRunIdSchema } from "@starter/shared/hris/payroll";
import { cafeLegendPlatformFixtures } from "@starter/shared/platform";
import { FakeObjectStorage } from "@starter/shared/adapters";
import type { ScopedTenantContext } from "@starter/shared/core";
import { createApp } from "../app.ts";
import { openRunResult } from "../services/payroll-run-simulate.service.ts";
import { assertServiceChargeLinesMatchPools } from "../services/payroll-run-service-charge.ts";
import { idr } from "@starter/shared/core";
import {
  PAYROLL_SEAL_KEY_VERSION,
  sealPayrollAmount,
} from "../lib/payroll-sealed.ts";
import { NoopMalwareScanner } from "../services/core-image.ts";
import { createLogger } from "../lib/logger.ts";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { agent, signUp } from "./helpers.ts";
import {
  approveSimulatedRun,
  deleteStatutoryTables,
  insertDraftRun,
  insertEmployee,
  insertPolicy,
  insertSalary,
  publishStatutoryTables,
} from "./payroll-simulate-kit.ts";

const logStream = new Writable({
  write(_chunk, _encoding, done) {
    done();
  },
});
const app = createApp({
  logger: createLogger({ level: "debug", destination: logStream }),
  storageRuntime: {
    storage: new FakeObjectStorage(),
    scanner: new NoopMalwareScanner(),
    fileSigner: async () => null,
    hrisDocumentSigner: async () => null,
  },
});

const tenant = cafeLegendPlatformFixtures.tenant;
const outlet = cafeLegendPlatformFixtures.outlets[0];
const owner = new Pool({
  connectionString: process.env.STARTER_TEST_DATABASE_URL,
  max: 3,
});
const createdUsers: string[] = [];
const createdRoles: string[] = [];
const createdEmployees: string[] = [];
const createdRuns: string[] = [];
const createdEntities: string[] = [];
const createdPolicies: string[] = [];
const createdPools: string[] = [];
const createdOutlets: string[] = [];

const SALARY = 8_000_020;
const NOV = {
  periodStart: "2026-11-01",
  periodEnd: "2026-11-30",
  payDate: "2026-11-28",
};
const tenantScope = (): ScopedTenantContext =>
  establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenant.id,
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );

async function asTenant<T>(
  run: (client: PoolClient) => Promise<T>,
  raw = false,
): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    if (raw) await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.outlet_ids', '*', true)",
      [tenant.id],
    );
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function signedInUser(name: string) {
  const client = agent(app);
  await signUp(client, name);
  const session = await client.get("/api/auth/get-session");
  const userId = session.body.user.id as string;
  createdUsers.push(userId);
  return userId;
}

async function grantRole(userId: string, permissions: string[]) {
  const roleId = randomUUID();
  createdRoles.push(roleId);
  await asTenant(async (conn) => {
    await conn.query(
      `INSERT INTO roles (id, tenant_id, name, is_template, permissions, allowed_scope_types)
       VALUES ($1, $2, $3, false, $4, $5)`,
      [
        roleId,
        tenant.id,
        `SC run wire ${roleId.slice(0, 8)}`,
        JSON.stringify(permissions),
        JSON.stringify(["tenant"]),
      ],
    );
    await conn.query(
      `INSERT INTO role_assignments
         (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
       VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 minute', $2)`,
      [tenant.id, userId, roleId],
    );
  });
}

let requesterId: string;
let approverId: string;
let counter = 0;

type World = { entityId: string; policyId: string };
type Emp = { id: string };

async function makeWorld(): Promise<World> {
  const world = { entityId: randomUUID(), policyId: randomUUID() };
  createdEntities.push(world.entityId);
  createdPolicies.push(world.policyId);
  await asTenant(async (conn) => {
    await conn.query(
      `INSERT INTO legal_entities (id, tenant_id, name, is_pkp) VALUES ($1, $2, $3, false)`,
      [world.entityId, tenant.id, `PT SC Wire ${++counter}`],
    );
    await insertPolicy(conn, tenant.id, world.entityId, world.policyId);
    await publishStatutoryTables(conn, tenant.id, requesterId);
  });
  return world;
}

/** No bank account on file: the payee is paid in cash, no PII call needed. */
async function makeEmployee(world: World): Promise<Emp> {
  const emp = { id: randomUUID() };
  createdEmployees.push(emp.id);
  await asTenant(async (conn) => {
    await insertEmployee(conn, {
      tenantId: tenant.id,
      outletId: outlet.id,
      entityId: world.entityId,
      id: emp.id,
      name: `SC Emp ${++counter}`,
    });
    await insertSalary(conn, {
      tenantId: tenant.id,
      employeeId: emp.id,
      amount: SALARY,
      createdBy: requesterId,
    });
  });
  return emp;
}

async function draftRun(world: World): Promise<string> {
  const runId = randomUUID();
  createdRuns.push(runId);
  await asTenant((conn) =>
    insertDraftRun(conn, {
      tenantId: tenant.id,
      runId,
      entityId: world.entityId,
      policyId: world.policyId,
      ...NOV,
    }),
  );
  return runId;
}

async function simulateRun(runId: string) {
  const { simulatePayrollRunInTransaction } =
    await import("../services/payroll-run-simulate.service.ts");
  return withTenant(db, tenantScope(), (tx) =>
    simulatePayrollRunInTransaction(
      tx,
      tenantScope(),
      requesterId,
      payrollRunIdSchema.parse(runId),
    ),
  );
}

async function lockRun(runId: string) {
  const { lockPayrollRunInTransaction } =
    await import("../services/payroll-run-lock.service.ts");
  return withTenant(db, tenantScope(), (tx) =>
    lockPayrollRunInTransaction(tx, tenantScope(), requesterId, {
      payrollRunId: payrollRunIdSchema.parse(runId),
    }),
  );
}

async function requestReversal(runId: string) {
  const { requestPayrollRunReversalInTransaction } =
    await import("../services/payroll-run-reversal.service.ts");
  return withTenant(db, tenantScope(), (tx) =>
    requestPayrollRunReversalInTransaction(
      tx,
      tenantScope(),
      requesterId,
      payrollRunIdSchema.parse(runId),
      "Salah hitung, dibatalkan (uji service charge)",
    ),
  );
}

async function decideReversal(runId: string) {
  const { decidePayrollRunReversalInTransaction } =
    await import("../services/payroll-run-reversal.service.ts");
  return withTenant(db, tenantScope(), (tx) =>
    decidePayrollRunReversalInTransaction(
      tx,
      tenantScope(),
      approverId,
      payrollRunIdSchema.parse(runId),
      "approve",
    ),
  );
}

type Failure = { status?: number; code?: string; message?: string };
const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => error as Failure,
  );

const scalar = (sqlText: string, params: unknown[]) =>
  asTenant(async (conn) => (await conn.query(sqlText, params)).rows[0]);

const runStatus = async (runId: string) =>
  (
    await scalar(
      "SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2",
      [tenant.id, runId],
    )
  ).status as string;

/** A fresh outlet of the world's legal entity (the pool is outlet owned). */
async function makeOutlet(world: World): Promise<string> {
  const outletId = randomUUID();
  createdOutlets.push(outletId);
  await asTenant((conn) =>
    conn.query(
      `INSERT INTO outlets (id, tenant_id, brand_id, legal_entity_id, code, name, address, timezone, opening_hours, status)
       SELECT $1, tenant_id, brand_id, $4, $2, 'Outlet SC wire', 'Jl. Uji',
              'Asia/Jakarta', opening_hours, 'active'
         FROM outlets WHERE id = $3`,
      [
        outletId,
        `SCW-${outletId.slice(0, 6).toUpperCase()}`,
        outlet.id,
        world.entityId,
      ],
    ),
  );
  return outletId;
}

const POOL_IDR = 1_000_001;

type Share = { emp: Emp; amount: number };

/** An approved pool covering NOV; its amount is the sum of the shares. */
async function approvedPool(
  world: World,
  shares: Share[] = [],
): Promise<string> {
  const total = shares.reduce((sum, share) => sum + share.amount, 0);
  const outletId = await makeOutlet(world);
  const poolId = randomUUID();
  createdPools.push(poolId);
  await asTenant(async (conn) => {
    await conn.query(
      `INSERT INTO service_charge_pools
         (id, tenant_id, outlet_id, period_start, period_end, amount_idr, rule, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', 'sc-run-wire-test')`,
      [
        poolId,
        tenant.id,
        outletId,
        NOV.periodStart,
        NOV.periodEnd,
        total,
        JSON.stringify({
          method: "points",
          minAttendanceDays: 0,
          eligibleEmploymentTypes: ["pkwtt"],
        }),
      ],
    );
    for (const share of shares)
      await conn.query(
        `INSERT INTO service_charge_allocations
           (tenant_id, pool_id, employee_id, points, attendance_days, weight, amount_idr)
         VALUES ($1, $2, $3, '1.0000', 20, 1, $4)`,
        [tenant.id, poolId, share.emp.id, share.amount],
      );
    await conn.query(
      `UPDATE service_charge_pools SET status = 'calculated' WHERE id = $1`,
      [poolId],
    );
    await conn.query(
      `UPDATE service_charge_pools
          SET status = 'approved', approved_by = $2, approved_at = now()
        WHERE id = $1`,
      [poolId, requesterId],
    );
  });
  return poolId;
}

async function distribute(poolId: string, runId: string) {
  const service = await import("../services/payroll-service-charge.service.ts");
  return service.distributeServiceChargePoolToRun(
    tenantScope(),
    requesterId,
    poolId,
    { payrollRunId: runId },
  );
}

async function poolRow(poolId: string) {
  const row = await scalar(
    `SELECT status, payroll_run_id,
            (SELECT COALESCE(SUM(amount_idr), 0)::text FROM service_charge_allocations a
              WHERE a.tenant_id = p.tenant_id AND a.pool_id = p.id) AS shares
       FROM service_charge_pools p WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, poolId],
  );
  return row as {
    status: string;
    payroll_run_id: string | null;
    shares: string;
  };
}

beforeAll(async () => {
  if (!process.env.STARTER_TEST_RUN?.startsWith("starter-pg-test-"))
    throw new Error("Requires the disposable test database");
  requesterId = await signedInUser("SC run wire requester");
  await grantRole(requesterId, [
    "payroll.view",
    "payroll.run",
    "payroll.lock",
    "payroll.cancel.approve",
  ]);
  approverId = await signedInUser("SC run wire approver");
  await grantRole(approverId, ["payroll.view", "payroll.cancel.approve"]);
  await asTenant((conn) =>
    conn.query("DELETE FROM payroll_pph21_policies WHERE tenant_id = $1", [
      tenant.id,
    ]),
  );
});

afterAll(async () => {
  await asTenant(async (conn) => {
    for (const table of [
      "payroll_run_results",
      "payroll_run_month_priors",
      "payslip_bank_snapshots",
    ])
      if (
        (await conn.query("SELECT to_regclass($1) AS t", [`public.${table}`]))
          .rows[0].t !== null
      )
        await conn.query(
          `DELETE FROM ${table} WHERE tenant_id = $1 AND payroll_run_id = ANY($2)`,
          [tenant.id, createdRuns],
        );
    await conn.query(
      "DELETE FROM bank_transfer_files WHERE tenant_id = $1 AND payroll_run_id = ANY($2)",
      [tenant.id, createdRuns],
    );
    await conn.query(
      "DELETE FROM payslips WHERE tenant_id = $1 AND payroll_run_id = ANY($2)",
      [tenant.id, createdRuns],
    );
    await conn.query(
      "DELETE FROM service_charge_allocations WHERE tenant_id = $1 AND pool_id = ANY($2)",
      [tenant.id, createdPools],
    );
    await conn.query(
      "DELETE FROM service_charge_pools WHERE tenant_id = $1 AND id = ANY($2)",
      [tenant.id, createdPools],
    );
    await conn.query(
      "DELETE FROM payroll_runs WHERE tenant_id = $1 AND id = ANY($2)",
      [tenant.id, createdRuns],
    );
    await conn.query("DELETE FROM payroll_policies WHERE id = ANY($1)", [
      createdPolicies,
    ]);
    await deleteStatutoryTables(conn, tenant.id);
    await conn.query(
      "DELETE FROM employee_pay_components WHERE tenant_id = $1 AND employee_id = ANY($2)",
      [tenant.id, createdEmployees],
    );
    await conn.query(
      "DELETE FROM pay_components WHERE tenant_id = $1 AND code LIKE 'SM\\_%'",
      [tenant.id],
    );
    await conn.query(
      "DELETE FROM employment_contracts WHERE tenant_id = $1 AND employee_id = ANY($2)",
      [tenant.id, createdEmployees],
    );
    await conn.query("DELETE FROM employees WHERE id = ANY($1)", [
      createdEmployees,
    ]);
    await conn.query(
      "DELETE FROM account_mappings WHERE tenant_id = $1 AND legal_entity_id = ANY($2)",
      [tenant.id, createdEntities],
    );
    await conn.query(
      "DELETE FROM chart_of_accounts WHERE tenant_id = $1 AND legal_entity_id = ANY($2)",
      [tenant.id, createdEntities],
    );
    await conn.query("DELETE FROM outlets WHERE id = ANY($1)", [
      createdOutlets,
    ]);
    await conn.query("DELETE FROM legal_entities WHERE id = ANY($1)", [
      createdEntities,
    ]);
    await conn.query(
      "DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = ANY($2)",
      [tenant.id, createdUsers],
    );
    await conn.query(
      "DELETE FROM roles WHERE tenant_id = $1 AND id = ANY($2)",
      [tenant.id, createdRoles],
    );
  }, true);
  await owner.query('DELETE FROM "user" WHERE id = ANY($1)', [createdUsers]);
  await owner.end();
});

async function runTotals(runId: string) {
  const row = await scalar(
    "SELECT totals FROM payroll_runs WHERE tenant_id = $1 AND id = $2",
    [tenant.id, runId],
  );
  return row.totals as {
    grossIdr: number;
    pph21WithheldIdr: number;
    serviceChargeIdr: number;
    netIdr: number;
  };
}

type SlipLine = {
  category: string;
  amountIdr: number;
  sourceId: string | null;
};

/** The latest stored slip of the employee (opened from the sealed result). */
async function storedSlip(runId: string, employeeId: string) {
  const row = await scalar(
    `SELECT payslip_id, result_encrypted, pii_key_version
       FROM payroll_run_results
      WHERE tenant_id = $1 AND payroll_run_id = $2 AND employee_id = $3
      ORDER BY simulation_no DESC LIMIT 1`,
    [tenant.id, runId, employeeId],
  );
  const stored = openRunResult(
    row.result_encrypted,
    tenant.id,
    row.payslip_id,
    row.pii_key_version,
  );
  return stored.calculation as unknown as {
    grossIdr: number;
    lines: SlipLine[];
    bpjs: {
      type: string;
      baseIdr: number;
      employeeIdr: number;
      employerIdr: number;
    }[];
    tax: {
      taxableGrossIdr: number;
      terRateBp: number;
      pph21WithheldIdr: number;
      taxAllowanceIdr: number;
      employerSchemeBaseIdr: number;
      noTaxIdSurchargeApplied: boolean;
    };
  };
}

/**
 * PPh 21 of a TER slip, worked out by hand: taxable gross x TER rate (the 20%
 * surcharge of an employee without tax id), rounded half up.
 */
function terPph21(tax: {
  taxableGrossIdr: number;
  terRateBp: number;
  noTaxIdSurchargeApplied: boolean;
}): number {
  const surcharge = tax.noTaxIdSurchargeApplied ? 120n : 100n;
  return Number(
    (BigInt(tax.taxableGrossIdr) * BigInt(tax.terRateBp) * surcharge +
      500_000n) /
      1_000_000n,
  );
}

/** A tenant component of category service_charge (code starts with SM_). */
async function insertScComponent(
  scheme: "gross" | "gross_up",
  bpjsBase: boolean,
  employeeId: string | null,
  amount = 0,
): Promise<string> {
  const componentId = randomUUID();
  await asTenant(async (conn) => {
    await conn.query(
      `INSERT INTO pay_components (id, tenant_id, code, name, category, kind,
         recurrence, taxable, tax_scheme, bpjs_base, overtime_base, thr_base)
       VALUES ($1, $2, $3, 'Service charge uji', 'service_charge', 'earning',
         'variable', true, $4, $5, false, false)`,
      [
        componentId,
        tenant.id,
        `SM_SC${componentId.replaceAll("-", "").slice(0, 8).toUpperCase()}`,
        scheme,
        bpjsBase,
      ],
    );
    if (employeeId !== null) {
      const rowId = randomUUID();
      await conn.query(
        `INSERT INTO employee_pay_components (id, tenant_id, employee_id, component_id,
           amount_encrypted, pii_key_version, effective_from, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, '2025-01-01', $7)`,
        [
          rowId,
          tenant.id,
          employeeId,
          componentId,
          sealPayrollAmount(idr(amount), {
            tenantId: tenant.id,
            table: "employee_pay_components",
            rowId,
            field: "amount",
          }),
          PAYROLL_SEAL_KEY_VERSION,
          requesterId,
        ],
      );
    }
  });
  return componentId;
}

async function dropComponent(componentId: string) {
  await asTenant(async (conn) => {
    await conn.query(
      "DELETE FROM employee_pay_components WHERE tenant_id = $1 AND component_id = $2",
      [tenant.id, componentId],
    );
    await conn.query(
      "DELETE FROM pay_components WHERE tenant_id = $1 AND id = $2",
      [tenant.id, componentId],
    );
  });
}

async function release(poolId: string) {
  const service = await import("../services/payroll-service-charge.service.ts");
  return service.releaseServiceChargePoolFromRun(
    tenantScope(),
    requesterId,
    poolId,
  );
}

/** The entity's service_charge posting role, mapped to a liability account. */
async function mapServiceChargeAccount(world: World) {
  await asTenant(async (conn) => {
    const { rows } = await conn.query<{ id: string }>(
      `INSERT INTO chart_of_accounts (tenant_id, legal_entity_id, code, name, type, report_group)
       VALUES ($1, $2, '2-9900', 'Service charge uji', 'liability', 'current_liability')
       RETURNING id`,
      [tenant.id, world.entityId],
    );
    await conn.query(
      `INSERT INTO account_mappings (tenant_id, legal_entity_id, role, account_id)
       VALUES ($1, $2, 'service_charge', $3)`,
      [tenant.id, world.entityId, rows[0]!.id],
    );
  });
}

/** A locked run that carries one pool of POOL_IDR for one employee. */
async function lockedRunWithPool() {
  const world = await makeWorld();
  await mapServiceChargeAccount(world);
  const emp = await makeEmployee(world);
  const poolId = await approvedPool(world, [{ emp, amount: POOL_IDR }]);
  const runId = await draftRun(world);
  await distribute(poolId, runId);
  await simulateRun(runId);
  await asTenant((conn) => approveSimulatedRun(conn, runId));
  await lockRun(runId);
  return { world, emp, poolId, runId };
}

describe("service charge pool held by a payroll run", () => {
  it("[simulate-wires] the share is in the run totals, in gross and in PPh 21; never above the pool", async () => {
    const world = await makeWorld();
    const emp = await makeEmployee(world);
    const poolId = await approvedPool(world, [{ emp, amount: POOL_IDR }]);
    const runId = await draftRun(world);
    await distribute(poolId, runId);

    await simulateRun(runId);

    expect(await runStatus(runId)).toBe("simulated");
    const withPool = await runTotals(runId);
    expect(withPool.serviceChargeIdr).toBe(POOL_IDR);

    // The same employee and salary in another entity, without a pool.
    const otherWorld = await makeWorld();
    await makeEmployee(otherWorld);
    const otherRun = await draftRun(otherWorld);
    await simulateRun(otherRun);
    const without = await runTotals(otherRun);
    expect(without.serviceChargeIdr).toBe(0);
    expect(withPool.grossIdr - without.grossIdr).toBe(POOL_IDR);
    // PPh 21 exact: taxable gross grows by the pool; the withheld tax is the
    // TER rate of that taxable gross (half-up), all withheld from the employee.
    const slipWith = await storedSlip(runId, emp.id);
    const slipWithout = await storedSlip(
      otherRun,
      (
        await scalar(
          "SELECT employee_id FROM payroll_run_results WHERE tenant_id = $1 AND payroll_run_id = $2 LIMIT 1",
          [tenant.id, otherRun],
        )
      ).employee_id,
    );
    expect(slipWith.tax.taxableGrossIdr).toBe(
      slipWithout.tax.taxableGrossIdr + POOL_IDR,
    );
    const expectedPph = terPph21(slipWith.tax);
    expect(slipWith.tax.pph21WithheldIdr).toBe(expectedPph);
    // Literal check: 8.000.020 + 1.000.001 = 9.000.021 at 1,75% x 1,2 = 2,1%.
    expect(slipWith.tax.taxableGrossIdr).toBe(9_000_021);
    expect(expectedPph).toBe(189_000);
    expect(withPool.pph21WithheldIdr).toBe(expectedPph);
    expect(withPool.pph21WithheldIdr).toBeGreaterThan(without.pph21WithheldIdr);
    // Net = gross - withheld tax - BPJS: exact, below gross.
    expect(withPool.netIdr - without.netIdr).toBe(
      POOL_IDR - (withPool.pph21WithheldIdr - without.pph21WithheldIdr),
    );
    const pool = await poolRow(poolId);
    expect(pool.status).toBe("distributed");
    expect(pool.payroll_run_id).toBe(runId);
  });

  it("[simulate-twice] simulating again does not count the pool twice", async () => {
    const world = await makeWorld();
    const emp = await makeEmployee(world);
    const poolId = await approvedPool(world, [{ emp, amount: POOL_IDR }]);
    const runId = await draftRun(world);
    await distribute(poolId, runId);

    await simulateRun(runId);
    const first = await runTotals(runId);
    await simulateRun(runId);
    const second = await runTotals(runId);

    expect(second).toEqual(first);
    expect(second.serviceChargeIdr).toBe(POOL_IDR);
  });

  it("[share-split] two shares add up to the pool, no more", async () => {
    const world = await makeWorld();
    const a = await makeEmployee(world);
    const b = await makeEmployee(world);
    const poolId = await approvedPool(world, [
      { emp: a, amount: 600_000 },
      { emp: b, amount: 400_001 },
    ]);
    const runId = await draftRun(world);
    await distribute(poolId, runId);

    await simulateRun(runId);

    const totals = await runTotals(runId);
    expect(totals.serviceChargeIdr).toBe(1_000_001);
    const pool = await poolRow(poolId);
    expect(BigInt(pool.shares)).toBe(BigInt(totals.serviceChargeIdr));
    // Per slip: exactly the employee's own share, one line, from this pool.
    for (const [emp, amount] of [
      [a, 600_000],
      [b, 400_001],
    ] as const) {
      const lines = (await storedSlip(runId, emp.id)).lines.filter(
        (l) => l.category === "service_charge",
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]!.amountIdr).toBe(amount);
      expect(lines[0]!.sourceId).toBe(poolId);
    }
  });

  it("[excluded] a share of someone outside the run refuses the simulation; release lets the run simulate; a frozen run cannot release", async () => {
    const world = await makeWorld();
    await makeEmployee(world);
    const otherWorld = await makeWorld();
    const stranger = await makeEmployee(otherWorld);
    const poolId = await approvedPool(world, [
      { emp: stranger, amount: POOL_IDR },
    ]);
    const runId = await draftRun(world);
    await distribute(poolId, runId);

    const error = await failureOf(simulateRun(runId));

    expect(error?.status).toBe(409);
    expect(error?.code).toBe("PAYROLL_SERVICE_CHARGE_EMPLOYEE_EXCLUDED");
    expect(await runStatus(runId)).toBe("draft");

    const released = await release(poolId);
    expect(released.status).toBe("approved");
    expect(released.payrollRunId).toBeNull();
    await simulateRun(runId);
    expect((await runTotals(runId)).serviceChargeIdr).toBe(0);

    // Frozen run: the pool stays (the way out is the reversal).
    const locked = await lockedRunWithPool();
    const frozen = await failureOf(release(locked.poolId));
    expect(frozen?.code).toBe("PAYROLL_RUN_FROZEN");
    expect((await poolRow(locked.poolId)).status).toBe("distributed");
    // A pool nobody holds cannot be released.
    const idle = await failureOf(release(poolId));
    expect(idle?.code).toBe("PAYROLL_INVALID_TRANSITION");
  });

  it("[lock-pays-once] lock keeps the pool on its run; a pool handed over after the simulation makes lock stale", async () => {
    const { poolId, runId } = await lockedRunWithPool();
    expect(await runStatus(runId)).toBe("locked");
    const pool = await poolRow(poolId);
    expect(pool.status).toBe("distributed");
    expect(pool.payroll_run_id).toBe(runId);
    expect((await runTotals(runId)).serviceChargeIdr).toBe(POOL_IDR);

    // A second pool lands on a simulated run after the simulation.
    const world = await makeWorld();
    const emp = await makeEmployee(world);
    const run = await draftRun(world);
    await simulateRun(run);
    const late = await approvedPool(world, [{ emp, amount: POOL_IDR }]);
    await distribute(late, run);
    await asTenant((conn) => approveSimulatedRun(conn, run));

    const error = await failureOf(lockRun(run));

    expect(error?.status).toBe(409);
    expect(error?.code).toBe("PAYROLL_RUN_RESULT_STALE");
    expect(await runStatus(run)).toBe("approved");
  });

  it("[lock-stale-release] a pool released after the simulation makes lock stale, so a share is not paid without its pool", async () => {
    const world = await makeWorld();
    const emp = await makeEmployee(world);
    const poolId = await approvedPool(world, [{ emp, amount: POOL_IDR }]);
    const runId = await draftRun(world);
    await distribute(poolId, runId);
    await simulateRun(runId);
    await release(poolId);
    await asTenant((conn) => approveSimulatedRun(conn, runId));

    const error = await failureOf(lockRun(runId));

    expect(error?.code).toBe("PAYROLL_RUN_RESULT_STALE");
    expect(await runStatus(runId)).toBe("approved");
  });

  it("[lock-needs-mapping] an entity without a service_charge account mapping cannot lock a run that holds a pool; mapping it lets the lock through", async () => {
    const world = await makeWorld();
    const emp = await makeEmployee(world);
    const poolId = await approvedPool(world, [{ emp, amount: POOL_IDR }]);
    const runId = await draftRun(world);
    await distribute(poolId, runId);
    await simulateRun(runId);
    await asTenant((conn) => approveSimulatedRun(conn, runId));

    const error = await failureOf(lockRun(runId));

    expect(error?.status).toBe(409);
    expect(error?.code).toBe("PAYROLL_SERVICE_CHARGE_ACCOUNT_UNMAPPED");
    // Nothing was locked: the run is still approved and the pool still on it.
    expect(await runStatus(runId)).toBe("approved");
    const pool = await poolRow(poolId);
    expect(pool.status).toBe("distributed");
    expect(pool.payroll_run_id).toBe(runId);

    await mapServiceChargeAccount(world);
    await lockRun(runId);
    expect(await runStatus(runId)).toBe("locked");
  });

  it.each([[false], [true]])(
    "[manual-line] an employee service_charge component refuses the simulation (with a pool: %s)",
    async (withPool) => {
      const world = await makeWorld();
      const emp = await makeEmployee(world);
      const manual = await insertScComponent("gross", false, emp.id, 300_000);
      try {
        const runId = await draftRun(world);
        if (withPool) {
          const poolId = await approvedPool(world, [{ emp, amount: POOL_IDR }]);
          await distribute(poolId, runId);
        }

        const refused = await failureOf(simulateRun(runId));

        expect(refused?.status).toBe(422);
        expect(refused?.code).toBe("PAYROLL_SERVICE_CHARGE_MANUAL_COMPONENT");
        // HR learns which component and which employee to fix.
        expect(refused?.message).toContain("Service charge uji");
        expect(refused?.message).toContain("SC Emp");
        expect(await runStatus(runId)).toBe("draft");
      } finally {
        await dropComponent(manual);
      }
    },
  );

  it("[lock-unbacked-line] a service charge line no pool backs, or a share changed, is stale", () => {
    const poolId = randomUUID();
    const emp = randomUUID();
    const share = { poolId, employeeId: emp, amountIdr: idr(1000) };
    const backed = {
      category: "service_charge",
      sourceId: poolId,
      amountIdr: idr(1000),
    } as const;
    const manual = {
      category: "service_charge",
      sourceId: null,
      amountIdr: idr(500),
    } as const;
    // Matches.
    expect(() =>
      assertServiceChargeLinesMatchPools(
        [share],
        [{ employeeId: emp, lines: [backed] }],
      ),
    ).not.toThrow();
    // A manual line beside the share, or alone, is refused.
    for (const lines of [[backed, manual], [manual]])
      expect(() =>
        assertServiceChargeLinesMatchPools(lines.length === 2 ? [share] : [], [
          { employeeId: emp, lines },
        ]),
      ).toThrowError(
        expect.objectContaining({
          status: 409,
          code: "PAYROLL_RUN_RESULT_STALE",
        }),
      );
    // A share that grew, or went to someone else, is refused.
    expect(() =>
      assertServiceChargeLinesMatchPools(
        [share],
        [{ employeeId: emp, lines: [{ ...backed, amountIdr: idr(1001) }] }],
      ),
    ).toThrowError(
      expect.objectContaining({ code: "PAYROLL_RUN_RESULT_STALE" }),
    );
    expect(() =>
      assertServiceChargeLinesMatchPools(
        [share],
        [{ employeeId: randomUUID(), lines: [backed] }],
      ),
    ).toThrowError(
      expect.objectContaining({ code: "PAYROLL_RUN_RESULT_STALE" }),
    );
  });

  it("[share-gross] a share is gross scheme and no BPJS base, whatever the tenant component says", async () => {
    // Tenant component: gross-up scheme and BPJS base ON.
    const component = await insertScComponent("gross_up", true, null);
    try {
      const world = await makeWorld();
      const emp = await makeEmployee(world);
      const poolId = await approvedPool(world, [{ emp, amount: POOL_IDR }]);
      const runId = await draftRun(world);
      await distribute(poolId, runId);
      await simulateRun(runId);

      const otherWorld = await makeWorld();
      const other = await makeEmployee(otherWorld);
      const otherRun = await draftRun(otherWorld);
      await simulateRun(otherRun);

      const slip = await storedSlip(runId, emp.id);
      const control = await storedSlip(otherRun, other.id);
      // BPJS on the salary only: same as the employee without a pool.
      expect(slip.bpjs).toEqual(control.bpjs);
      // Gross scheme: no tax allowance, nothing the outlet bears; the whole
      // tax is withheld from the employee.
      expect(slip.tax.taxAllowanceIdr).toBe(0);
      expect(slip.tax.employerSchemeBaseIdr).toBe(
        control.tax.employerSchemeBaseIdr,
      );
      expect(slip.lines.some((l) => l.category === "tax_allowance")).toBe(
        false,
      );
      expect(slip.grossIdr - control.grossIdr).toBe(POOL_IDR);
      expect(slip.tax.pph21WithheldIdr).toBe(terPph21(slip.tax));
    } finally {
      await dropComponent(component);
    }
  });

  it("[reversal-restores] reversal puts the pool back to approved once; it can be distributed again, to one run only", async () => {
    const { world, poolId, runId } = await lockedRunWithPool();

    await requestReversal(runId);
    await decideReversal(runId);

    expect(await runStatus(runId)).toBe("reversed");
    const pool = await poolRow(poolId);
    expect(pool.status).toBe("approved");
    expect(pool.payroll_run_id).toBeNull();
    expect(BigInt(pool.shares)).toBe(BigInt(POOL_IDR));
    const audits = await scalar(
      `SELECT count(*)::int AS n FROM audit_logs
        WHERE tenant_id = $1 AND event->>'objectId' = $2
          AND event->>'action' = 'payroll.service_charge_pool.restored'`,
      [tenant.id, poolId],
    );
    expect(audits.n).toBe(1);

    // A repeat restore finds nothing.
    const { restoreServiceChargePoolsOfRun } =
      await import("../services/payroll-run-service-charge.ts");
    const again = await withTenant(db, tenantScope(), (tx) =>
      restoreServiceChargePoolsOfRun(
        tx,
        tenantScope(),
        approverId,
        payrollRunIdSchema.parse(runId),
        new Date(),
      ),
    );
    expect(again).toBe(0);

    // Redistribute: one run takes it, a second is refused (no double pay).
    const redo = await draftRun(world);
    await distribute(poolId, redo);
    const second = await failureOf(distribute(poolId, redo));
    expect(second?.code).toBe("PAYROLL_INVALID_TRANSITION");
    const final = await poolRow(poolId);
    expect(final.status).toBe("distributed");
    expect(final.payroll_run_id).toBe(redo);
    expect(BigInt(final.shares)).toBe(BigInt(POOL_IDR));
  });
});
