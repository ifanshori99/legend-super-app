// legend-m2m03 (follow-up of 1140 P2-1): the tenant config import must take its
// advisory locks in the order of tenant-config-locks.ts (1 chart, 3 tax,
// 4 service charge) BEFORE its `tenants FOR UPDATE`, not after. An owner writer
// of tax rules / service-charge rules holds lock 3 / 4 and then needs a KEY SHARE
// on the tenant row (FK) for its INSERT; if the import already holds the row
// lock and then waits for the advisory lock, the two wait on each other.
//
// Deterministic interleave, no fixed sleeps:
//  1. a "writer" connection takes the advisory lock like the owner writer does;
//  2. the import starts and parks on that advisory lock (read from pg_locks);
//  3. the writer then asks for FOR KEY SHARE on the tenant row. With the right
//     order the import holds no tenant row lock while parked, so the writer gets
//     it at once; with the old order it blocks behind the import's FOR UPDATE
//     and Postgres reports a deadlock (40P01);
//  4. the writer commits, the import finishes and is applied.
// A second test runs a cash (chart) import and a tax / service-charge import on
// the same tenant at once: both must finish applied, no 5xx.
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cafeLegendPlatformFixtures } from "@starter/shared/platform";
import { createApp } from "../app";
import {
  agent,
  originHeader,
  setRole,
  signUp,
  verifySessionMfa,
} from "./helpers";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const app = createApp();
const owner = new Pool({
  connectionString: process.env.STARTER_TEST_DATABASE_URL,
  max: 4,
});
const limits = cafeLegendPlatformFixtures.tenant.limits;
const suffix = () => randomBytes(4).toString("hex");
const OPENING_HOURS = JSON.stringify({
  mon: { opens: "08:00", closes: "22:00" },
  tue: { opens: "08:00", closes: "22:00" },
  wed: { opens: "08:00", closes: "22:00" },
  thu: { opens: "08:00", closes: "22:00" },
  fri: { opens: "08:00", closes: "23:00" },
  sat: { opens: "08:00", closes: "23:00" },
  sun: { opens: "08:00", closes: "22:00" },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

let admin: ReturnType<typeof agent>;
let adminUserId: string;

beforeAll(async () => {
  admin = agent(app);
  const email = await signUp(admin, "Platform Admin m2m03 lock order");
  await setRole(email, "admin");
  const session = await admin.get("/api/auth/get-session");
  adminUserId = session.body.user.id as string;
  await owner.query(
    "INSERT INTO platform_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING",
    [adminUserId],
  );
  await verifySessionMfa(email);
});

afterAll(async () => {
  await owner.query("DELETE FROM platform_admins WHERE user_id = $1", [
    adminUserId,
  ]);
  await owner.end();
});

/** Fresh tenant with one legal entity, one outlet and an asset account 1102. */
async function newTenant(): Promise<string> {
  const created = await admin
    .post("/api/platform/tenants")
    .set(originHeader)
    .send({
      slug: `m2m03-${suffix()}`,
      name: "Uji m2m03 urutan kunci",
      plan: "lengkap",
      deploymentMode: "shared",
      featureFlags: { modules: ["pos"], integrationProviders: [] },
      limits,
      firstAdmin: {
        name: "Admin Pertama",
        whatsapp: "6281234567890",
        email: null,
      },
    });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const tenantId = created.body.data.id as string;
  const brandId = randomUUID();
  const entityId = randomUUID();
  await owner.query(
    "INSERT INTO brands (id, tenant_id, slug, name) VALUES ($1, $2, $3, $4)",
    [brandId, tenantId, `brand-${suffix()}`, "Brand Uji m2m03"],
  );
  await owner.query(
    "INSERT INTO legal_entities (id, tenant_id, name, is_pkp) VALUES ($1, $2, $3, false)",
    [entityId, tenantId, `PT Uji m2m03 ${suffix()}`],
  );
  await owner.query(
    `INSERT INTO outlets (id, tenant_id, brand_id, legal_entity_id, code, name, address, timezone, opening_hours, status)
     VALUES ($1, $2, $3, $4, 'M2M-01', 'Outlet M2M-01', 'Jl. Uji 1', 'Asia/Jakarta', $5, 'active')`,
    [randomUUID(), tenantId, brandId, entityId, OPENING_HOURS],
  );
  await owner.query(
    `INSERT INTO chart_of_accounts (id, tenant_id, legal_entity_id, code, name, type, report_group)
     VALUES ($1, $2, $3, '1102', 'Akun 1102', 'asset', 'cash_and_equivalents')`,
    [randomUUID(), tenantId, entityId],
  );
  return tenantId;
}

const SECTION_BUNDLES: Record<string, Loose> = {
  chart_of_accounts: {
    version: 1,
    items: [
      {
        key: "acct.1102",
        kind: "account",
        code: "1102",
        name: "Akun 1102",
        type: "asset",
        reportGroup: "cash_and_equivalents",
        parentKey: null,
        isActive: true,
      },
      {
        key: "map.petty_cash",
        kind: "mapping",
        role: "petty_cash",
        accountKey: "acct.1102",
      },
    ],
  },
  tax_rules: {
    version: 1,
    items: [
      {
        key: "tax.settings",
        kind: "settings",
        outletKey: null,
        calculationOrder: "discount_service_tax",
        pricesIncludeTax: false,
        serviceRoundingMode: "down",
        taxRoundingMode: "ceil",
        inclusiveBaseRoundingMode: "half_up",
        billRounding: null,
        packageAllocation: "fixed_bp",
      },
    ],
  },
  service_charge_rules: {
    version: 1,
    items: [
      {
        key: "sc.dine_in",
        outletKey: null,
        code: "SC-DINE-IN",
        name: "Service template",
        rateBp: 1000,
        zoneKey: null,
        orderTypes: ["dine_in"],
        itemClasses: ["food_beverage"],
        isActive: true,
      },
    ],
  },
};

type Outcome = { status: number; body: Loose };

function startImport(tenantId: string, section: string): Promise<Outcome> {
  return admin
    .post(`/api/platform/tenants/${tenantId}/config-import`)
    .set(originHeader)
    .send({
      bundle: {
        formatVersion: 1,
        exportedAt: new Date().toISOString(),
        sections: { [section]: SECTION_BUNDLES[section] },
      },
      sections: [section],
    })
    .then((res) => ({ status: res.status, body: res.body as Loose }));
}

const advisoryKey = (section: string, tenantId: string) =>
  section === "tax_rules"
    ? `tax:provisioning:${tenantId}`
    : `tax:service-provisioning:${tenantId}`;

/** Polls (no fixed sleep) until a backend waits on this advisory lock. */
async function waitForAdvisoryWaiter(key: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { rows } = await owner.query(
      `SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
      [key],
    );
    if (rows.length > 0) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`Timed out waiting for a waiter on advisory lock ${key}`);
}

const detail = (label: string, outcome: Outcome) =>
  `${label}: ${outcome.status} ${JSON.stringify(outcome.body)}`;

describe("m2m03 config import takes tax and service-charge locks before the tenant row lock", () => {
  for (const section of ["tax_rules", "service_charge_rules"]) {
    it(`[${section}] an owner writer holding the advisory lock can still get a KEY SHARE on the tenant row while the import waits`, async () => {
      const tenantId = await newTenant();
      const writer = await owner.connect();
      let imported: Promise<Outcome> | undefined;
      try {
        await writer.query("BEGIN");
        await writer.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [advisoryKey(section, tenantId)],
        );
        imported = startImport(tenantId, section);
        await waitForAdvisoryWaiter(advisoryKey(section, tenantId));

        // The owner writer's INSERT needs this (FK). Old order: it parks behind
        // the import's FOR UPDATE, which parks behind the writer: 40P01.
        await writer.query("SET LOCAL deadlock_timeout = '500ms'");
        await expect(
          writer.query("SELECT id FROM tenants WHERE id = $1 FOR KEY SHARE", [
            tenantId,
          ]),
        ).resolves.toMatchObject({ rowCount: 1 });
        await writer.query("COMMIT");
      } catch (error) {
        await writer.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        writer.release();
      }
      const outcome = await imported;
      expect(outcome.status, detail("import", outcome)).toBeLessThan(300);
      expect(outcome.body.data?.status ?? outcome.body.status).toBe("applied");
    });

    it(`[${section}] a cash (chart) import and this import at the same time both finish applied`, async () => {
      const tenantId = await newTenant();
      const [cash, other] = await Promise.all([
        startImport(tenantId, "chart_of_accounts"),
        startImport(tenantId, section),
      ]);
      expect(cash.status, detail("cash", cash)).toBeLessThan(300);
      expect(other.status, detail(section, other)).toBeLessThan(300);
    });
  }
});
