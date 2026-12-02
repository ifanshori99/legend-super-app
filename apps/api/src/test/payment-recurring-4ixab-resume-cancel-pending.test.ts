// DOIT recurring billing, card legend-4ixab (architect 1179): a resume that DOIT
// confirms (it bills again) while the row is CANCEL_PENDING must never be silent.
// Rules pinned (money rule: when in doubt the row stays parked):
// - A CANCEL_PENDING marker written after the unlocked read but before the
//   resume call is seen under the row lock BEFORE the call: DOIT gets no resume.
// - A marker written after DOIT already confirmed the resume: the row stays
//   needs_reconcile / CANCEL_PENDING (explicit), the supervisors get exactly one
//   alert, and the call fails (never success).
// Scaffolding is the stub of payment-recurring-x2jzq-cancel-pending.test.ts.
//   the test releases it), so the interleaving is deterministic, not timing
//   based. Should the pause hold the row lock across the HTTP call and so block
//   the failing cancel, the test releases the pause after a safety wait; the
//   final assertions are the same.
// - "No resume call" is observed on the stub (POST .../resume).
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import type { OutletId, ScopedTenantContext } from "@starter/shared/core";
import { createApp } from "../app";
import { env } from "../config/env";
import { resumeSubscription } from "../services/payment-recurring.service";
import {
  setIntegrationStatus,
  upsertIntegration,
} from "../services/platform-integration.service";
import {
  createSecondTenant,
  removeSecondTenant,
  type SecondTenant,
} from "./tenant-isolation-harness";

// Installs the audit writer the integration service needs.
createApp();
const owner = new Pool({
  connectionString: process.env.STARTER_TEST_DATABASE_URL,
  max: 3,
});
const actor = randomUUID();
const unique = () => randomBytes(4).toString("hex");
const PRICE = 150_000;

const flag = env as unknown as { DOIT_RECURRING_ENABLED?: boolean };
const wasEnabled = flag.DOIT_RECURRING_ENABLED;

function monthStart(offset: number): string {
  const now = new Date(Date.now() + 7 * 3_600_000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
    .toISOString()
    .slice(0, 10);
}
const P_CUR = monthStart(0);
const P_NEXT = monthStart(1);

let dedicated: SecondTenant;
let tenantId = "";
let outletId = "";
let integrationId = "";
let ownerUserId = "";
const planIds: string[] = [];
const subIds: string[] = [];

let server: http.Server;
let requests: { method: string; path: string }[] = [];
// What GET (reconcile read) reports for the subscription.
let providerStatus = "active";
// When set, the reconcile read (GET) answers with this plan id instead of the
// subscription's own plan (a DOIT answer for a different plan).
let providerPlanIdOverride: string | null = null;
// How the stub answers a cancel call: a 500, a 200 that still says `active`
// (unconfirmed), or a normal 200 `cancelled`.
let cancelMode: "ok" | "fail" | "active200" = "ok";
const sockets = new Set<import("node:net").Socket>();

function context(): ScopedTenantContext {
  return establishScopedTenantContext(
    establishTenantContext({ tenantId, brandId: null, source: "session" }),
    { kind: "tenant" },
  );
}

beforeAll(async () => {
  if (!process.env.STARTER_TEST_RUN?.startsWith("starter-pg-test-"))
    throw new Error("Requires the disposable test database");
  server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? "GET", path: req.url ?? "/" });
    req.resume();
    req.on("end", () => {
      void (async () => {
        res.setHeader("content-type", "application/json");
        const action = /subscriptions\/([^/]+)\/(pause|resume|cancel)$/.exec(
          req.url ?? "",
        );
        if (action) {
          const kind = action[2] as "pause" | "resume" | "cancel";
          const id = decodeURIComponent(action[1]!);
          if (kind === "cancel" && cancelMode === "fail") {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: "boom" }));
            return;
          }
          const status =
            kind === "pause"
              ? "paused"
              : kind === "resume"
                ? "active"
                : cancelMode === "active200"
                  ? "active"
                  : "cancelled";
          res.end(JSON.stringify({ id, plan_id: lastPlanProviderId, status }));
          return;
        }
        const one = /subscriptions\/([^/]+)$/.exec(req.url ?? "");
        if (req.method === "GET" && one) {
          res.end(
            JSON.stringify({
              id: decodeURIComponent(one[1]!),
              plan_id: providerPlanIdOverride ?? lastPlanProviderId,
              status: providerStatus,
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      })();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  dedicated = await createSecondTenant(owner, "4ixab");
  tenantId = dedicated.tenantId;
  outletId = dedicated.outletId;
  // The alert goes to the owner of the tenant.
  ownerUserId = randomUUID();
  await owner.query(
    'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)',
    [ownerUserId, "4ixab owner", `${ownerUserId}@example.com`],
  );
  const roleId = randomUUID();
  await owner.query(
    `INSERT INTO roles (id, tenant_id, name, is_template, template_key, permissions, allowed_scope_types)
     VALUES ($1, $2, '4ixab owner', true, 'owner', '[]', '["tenant"]')`,
    [roleId, tenantId],
  );
  await owner.query(
    `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_type, scope_id, valid_from, assigned_by)
     VALUES ($1, $2, $3, 'tenant', NULL, now() - interval '1 hour', $2)`,
    [tenantId, ownerUserId, roleId],
  );
  await owner.query(
    `UPDATE tenants SET feature_flags = '{"modules":[],"integrationProviders":["doit"]}' WHERE id = $1`,
    [tenantId],
  );
  const created = await upsertIntegration(
    context(),
    {
      outletId: outletId as OutletId,
      provider: "doit",
      config: { baseUrl },
      credentials: {
        apiKey: `doit-key-${unique()}`,
        webhookSecret: `whsec-x2-${randomBytes(12).toString("hex")}`,
      },
    },
    actor,
  );
  await setIntegrationStatus(
    context(),
    created.id,
    { status: "active" },
    actor,
  );
  integrationId = created.id;
});

afterEach(() => {
  flag.DOIT_RECURRING_ENABLED = wasEnabled;
  requests = [];
  cancelMode = "ok";
  providerStatus = "active";
  providerPlanIdOverride = null;
});

afterAll(async () => {
  const errors: unknown[] = [];
  const step = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      errors.push(error);
    }
  };
  const query = (text: string, values: unknown[]) => () =>
    owner.query(text, values);
  await step(async () => {
    const { rows } = await owner.query<{ id: string }>(
      "SELECT id FROM payment_recurring_subscriptions WHERE plan_id = ANY($1::uuid[])",
      [planIds],
    );
    for (const row of rows) subIds.push(row.id);
  });
  await step(
    query("DELETE FROM domain_event_outbox WHERE tenant_id = $1", [tenantId]),
  );
  await step(
    query(
      "DELETE FROM subscription_invoices WHERE subscription_id = ANY($1::uuid[])",
      [subIds],
    ),
  );
  await step(
    query(
      "DELETE FROM payment_recurring_subscriptions WHERE id = ANY($1::uuid[])",
      [subIds],
    ),
  );
  await step(
    query("DELETE FROM payment_recurring_plans WHERE id = ANY($1::uuid[])", [
      planIds,
    ]),
  );
  await step(
    query("DELETE FROM tenant_integrations WHERE id = $1", [
      integrationId || randomUUID(),
    ]),
  );
  await step(() => sweepTenantRows(tenantId));
  await step(query('DELETE FROM "user" WHERE id = $1', [ownerUserId]));
  await step(() => removeSecondTenant(owner, dedicated));
  await step(() => owner.end());
  for (const socket of sockets) socket.destroy();
  await step(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  if (errors.length > 0) throw errors[0];
});

async function sweepTenantRows(id: string): Promise<void> {
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.outlet_ids', '*', true)",
      [id],
    );
    const { rows } = await client.query<{ tbl: string }>(
      `SELECT DISTINCT c.conrelid::regclass::text AS tbl
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'tenant_id' AND NOT a.attisdropped
        WHERE c.contype = 'f'
          AND c.confrelid IN ('public.tenants'::regclass, 'public.outlets'::regclass,
                              'public.brands'::regclass, 'public.legal_entities'::regclass)
          AND c.conrelid NOT IN ('public.tenants'::regclass, 'public.outlets'::regclass,
                                 'public.brands'::regclass, 'public.legal_entities'::regclass)`,
    );
    // `tbl` comes from pg_catalog (regclass text, already quoted), not input.
    for (const { tbl } of rows)
      await client.query(`DELETE FROM ${tbl} WHERE tenant_id = $1`, [id]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let lastPlanProviderId = "";

async function seedSubscription(
  status: "active" | "paused" | "needs_reconcile" = "active",
  reason: string | null = null,
): Promise<string> {
  const plan = { planId: randomUUID(), providerPlanId: `plan_${unique()}` };
  lastPlanProviderId = plan.providerPlanId;
  await owner.query(
    `INSERT INTO payment_recurring_plans (id, tenant_id, outlet_id, provider, provider_plan_id, name, amount_idr, interval, status, gateway_integration_id)
     VALUES ($1, $2, $3, 'doit', $4, 'Paket Bulanan', $5, 'month', 'active', $6)`,
    [
      plan.planId,
      tenantId,
      outletId,
      plan.providerPlanId,
      PRICE,
      integrationId,
    ],
  );
  planIds.push(plan.planId);
  const id = randomUUID();
  await owner.query(
    `INSERT INTO payment_recurring_subscriptions (id, tenant_id, outlet_id, plan_id, customer_profile_id, provider_subscription_id, status,
            current_period_start, current_period_end, activated_at, paused_at, reconcile_reason, gateway_integration_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::varchar, $8, $9, now() - interval '40 days',
             CASE WHEN $7::varchar = 'paused' THEN now() END, $10, $11)`,
    [
      id,
      tenantId,
      outletId,
      plan.planId,
      randomUUID(),
      `sub_${unique()}`,
      status,
      P_CUR,
      P_NEXT,
      reason,
      integrationId,
    ],
  );
  subIds.push(id);
  return id;
}

async function stateOf(
  subId: string,
): Promise<{ status: string; reason: string | null }> {
  const { rows } = await owner.query<{
    status: string;
    reconcile_reason: string | null;
  }>(
    "SELECT status, reconcile_reason FROM payment_recurring_subscriptions WHERE id = $1",
    [subId],
  );
  return { status: rows[0]!.status, reason: rows[0]!.reconcile_reason };
}

const PARKED = { status: "needs_reconcile", reason: "CANCEL_PENDING" };

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const alertCount = async (): Promise<number> =>
  (
    await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications
        WHERE tenant_id = $1 AND user_id = $2 AND title = $3`,
      [tenantId, ownerUserId, ALERT_TITLE],
    )
  ).rows[0]!.n;
const ALERT_TITLE = "Langganan berulang mungkin masih ditagih";

/** A fake DOIT client: counts resume calls, answers `active`. `beforeCall` runs
 * when the service loads the client, i.e. after its unlocked read of the row and
 * before the provider call. */
function fakeResumeClient(
  beforeCall?: () => Promise<void>,
  afterAnswer?: () => Promise<void>,
) {
  const state = { resumes: 0 };
  return {
    state,
    deps: {
      clientFor: async () => {
        await beforeCall?.();
        return {
          resumeSubscription: async (id: string) => {
            state.resumes += 1;
            await afterAnswer?.();
            return { id, plan_id: lastPlanProviderId, status: "active" };
          },
        } as never;
      },
    },
  };
}

describe("4ixab resume racing a CANCEL_PENDING park", () => {
  it("4ixab a park that lands before the resume call is seen under the row lock: DOIT gets no resume", async () => {
    flag.DOIT_RECURRING_ENABLED = true;
    const subId = await seedSubscription("paused");
    const fake = fakeResumeClient(async () => {
      await owner.query(
        `UPDATE payment_recurring_subscriptions
            SET status = 'needs_reconcile', reconcile_reason = 'CANCEL_PENDING'
          WHERE id = $1`,
        [subId],
      );
    });

    await expect(
      resumeSubscription(context(), subId, new Date(), fake.deps),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(fake.state.resumes).toBe(0);
    expect(await stateOf(subId)).toEqual(PARKED);
    expect(await alertCount()).toBe(0);
  });

  it("4ixab a park that lands after DOIT confirmed the resume: stays needs_reconcile, one alert, the call fails", async () => {
    flag.DOIT_RECURRING_ENABLED = true;
    const subId = await seedSubscription("paused");
    // The failed cancel parks the row while DOIT's resume answer is in flight.
    const fake = fakeResumeClient(undefined, async () => {
      await owner.query(
        `UPDATE payment_recurring_subscriptions
            SET status = 'needs_reconcile', reconcile_reason = 'CANCEL_PENDING'
          WHERE id = $1`,
        [subId],
      );
    });
    const before = await alertCount();

    await expect(
      resumeSubscription(context(), subId, new Date(), fake.deps),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(fake.state.resumes).toBe(1);
    expect(await stateOf(subId)).toEqual(PARKED);
    expect(await alertCount()).toBe(before + 1);

    // The parked row cannot be resumed again, and DOIT is not called again.
    await expect(
      resumeSubscription(context(), subId, new Date(), fake.deps),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fake.state.resumes).toBe(1);
    expect(await alertCount()).toBe(before + 1);
  });

  it("4ixab a row that is already back in billing state after DOIT confirmed the resume stays so: success, no park, no alert", async () => {
    flag.DOIT_RECURRING_ENABLED = true;
    const subId = await seedSubscription("paused");
    const fake = fakeResumeClient(undefined, async () => {
      await owner.query(
        "UPDATE payment_recurring_subscriptions SET status = 'past_due', paused_at = NULL WHERE id = $1",
        [subId],
      );
    });
    const before = await alertCount();

    const resumed = await resumeSubscription(
      context(),
      subId,
      new Date(),
      fake.deps,
    );

    expect(resumed.status).toBe("past_due");
    expect(fake.state.resumes).toBe(1);
    expect(await stateOf(subId)).toEqual({ status: "past_due", reason: null });
    expect(await alertCount()).toBe(before);
  });

  it("4ixab a cancel that won while DOIT confirmed the resume: the row stays cancelled, DOIT is told to cancel exactly once, one alert", async () => {
    flag.DOIT_RECURRING_ENABLED = true;
    const subId = await seedSubscription("paused");
    const cancels: string[] = [];
    const base = fakeResumeClient(undefined, async () => {
      await owner.query(
        "UPDATE payment_recurring_subscriptions SET status = 'cancelled', cancelled_at = now() WHERE id = $1",
        [subId],
      );
    });
    const deps = {
      clientFor: async () => {
        const client = (await base.deps.clientFor()) as unknown as Record<
          string,
          unknown
        >;
        return {
          ...client,
          cancelSubscription: async (id: string, key: string) => {
            cancels.push(key);
            return { id, plan_id: lastPlanProviderId, status: "cancelled" };
          },
        } as never;
      },
    };
    const before = await alertCount();

    await expect(
      resumeSubscription(context(), subId, new Date(), deps),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(base.state.resumes).toBe(1);
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatch(new RegExp(`^cancel-ar:${subId}:[0-9a-f]{16}$`));
    expect(cancels[0]!.length).toBeLessThanOrEqual(67);
    expect((await stateOf(subId)).status).toBe("cancelled");
    expect(await alertCount()).toBe(before + 1);
  });

  it("4ixab a live (customer, plan) row that appears after DOIT confirmed the resume: needs_reconcile, one alert, the call fails", async () => {
    flag.DOIT_RECURRING_ENABLED = true;
    const subId = await seedSubscription("paused");
    const fake = fakeResumeClient(undefined, async () => {
      await owner.query(
        `INSERT INTO payment_recurring_subscriptions (id, tenant_id, outlet_id, plan_id, customer_profile_id, provider_subscription_id, status,
                current_period_start, current_period_end, activated_at, gateway_integration_id)
         SELECT $2, tenant_id, outlet_id, plan_id, customer_profile_id, $3, 'active',
                current_period_start, current_period_end, activated_at, gateway_integration_id
           FROM payment_recurring_subscriptions WHERE id = $1`,
        [subId, randomUUID(), `sub_${unique()}`],
      );
    });
    const before = await alertCount();

    await expect(
      resumeSubscription(context(), subId, new Date(), fake.deps),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(fake.state.resumes).toBe(1);
    expect(await stateOf(subId)).toEqual({
      status: "needs_reconcile",
      reason: "RESPONSE_MISMATCH",
    });
    expect(await alertCount()).toBe(before + 1);
  });
});
