// Service charge pool vs payroll run (bead legend-tz9hb; second opinion 1227
// item 4; founder rule "jangan sampai rugi"). Distributing a pool only records
// `payroll_run_id`; the pool money is not in any payslip or run total yet.
//
// RULES UNDER TEST
//  1. [simulate-guard] a run that holds a distributed pool is refused at
//     simulate (409 PAYROLL_SERVICE_CHARGE_NOT_WIRED); the run stays draft.
//     A run of another entity, with no pool, still simulates.
//  2. [lock-guard] an approved run that holds a distributed pool is refused at
//     lock (same code); the run stays approved, nothing is paid.
//  3. [reversal-restores] approving the reversal of a run that holds a
//     distributed pool sets the pool back to approved with a NULL run, exactly
//     once; the shares are untouched and still add up to the pool; a repeat
//     restore changes nothing; the pool can then be distributed once more
//     (to one run only), so it is never paid twice.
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

type Failure = { status?: number; code?: string };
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

/** An approved pool covering NOV, one share equal to the whole pool. */
async function approvedPool(world: World, emp: Emp): Promise<string> {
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
        POOL_IDR,
        JSON.stringify({
          method: "points",
          minAttendanceDays: 0,
          eligibleEmploymentTypes: ["pkwtt"],
        }),
      ],
    );
    await conn.query(
      `INSERT INTO service_charge_allocations
         (tenant_id, pool_id, employee_id, points, attendance_days, weight, amount_idr)
       VALUES ($1, $2, $3, '1.0000', 20, 1, $4)`,
      [tenant.id, poolId, emp.id, POOL_IDR],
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

const NOT_WIRED = "PAYROLL_SERVICE_CHARGE_NOT_WIRED";

describe("service charge pool held by a payroll run", () => {
  it("[simulate-guard] a draft run holding a distributed pool is not simulated; another run still is", async () => {
    const world = await makeWorld();
    const emp = await makeEmployee(world);
    const poolId = await approvedPool(world, emp);
    const runId = await draftRun(world);
    await distribute(poolId, runId);

    const error = await failureOf(simulateRun(runId));

    expect(error?.status).toBe(409);
    expect(error?.code).toBe(NOT_WIRED);
    expect(await runStatus(runId)).toBe("draft");
    const pool = await poolRow(poolId);
    expect(pool.status).toBe("distributed");
    expect(pool.payroll_run_id).toBe(runId);
    expect(BigInt(pool.shares)).toBe(BigInt(POOL_IDR));

    // A run without a pool (own entity) is not blocked by it.
    const otherWorld = await makeWorld();
    await makeEmployee(otherWorld);
    const otherRun = await draftRun(otherWorld);
    await simulateRun(otherRun);
    expect(await runStatus(otherRun)).toBe("simulated");
  });

  it("[lock-guard] an approved run holding a distributed pool is not locked", async () => {
    const world = await makeWorld();
    const emp = await makeEmployee(world);
    const poolId = await approvedPool(world, emp);
    const runId = await draftRun(world);
    await simulateRun(runId);
    await distribute(poolId, runId);
    await asTenant((conn) => approveSimulatedRun(conn, runId));
    expect(await runStatus(runId)).toBe("approved");

    const error = await failureOf(lockRun(runId));

    expect(error?.status).toBe(409);
    expect(error?.code).toBe(NOT_WIRED);
    expect(await runStatus(runId)).toBe("approved");
    expect((await poolRow(poolId)).status).toBe("distributed");
  });

  it("[reversal-restores] reversal puts the pool back to approved once; it can be distributed again, to one run only", async () => {
    const world = await makeWorld();
    const emp = await makeEmployee(world);
    const poolId = await approvedPool(world, emp);
    const runId = await draftRun(world);
    await simulateRun(runId);
    await asTenant((conn) => approveSimulatedRun(conn, runId));
    await lockRun(runId);
    expect(await runStatus(runId)).toBe("locked");
    // The pool reached this run without the guards (defence in depth): the
    // reversal must still release it.
    await asTenant((conn) =>
      conn.query(
        `UPDATE service_charge_pools SET status = 'distributed', payroll_run_id = $2
          WHERE id = $1`,
        [poolId, runId],
      ),
    );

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
