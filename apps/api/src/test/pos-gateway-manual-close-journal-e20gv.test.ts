// legend-e20gv (tier K, money): the journal of an approved manual close of an
// owed POS refund gateway part. The transfer clears the account the POS refund
// journal credited: customer_deposit (intent with a booked receipt) or
// gateway_clearing (no intent / no receipt), against the bank.
//
// e20gv-j-01 customer_deposit close: Dr customer_deposit / Cr bank, once
// e20gv-j-02 gateway_clearing close (no intent): Dr gateway_clearing / Cr bank
// e20gv-j-03 books net to zero where the POS refund credited (the guest paid once)
// e20gv-j-04 nothing books for a proposed or rejected close, a mismatching event,
//            or before the POS refund journal stands (parked, retryable)
// e20gv-j-05 with the accounting module off the event is ignored (no journal)
//
// Scaffolding follows refund-1063-f-journal-echo.test.ts (own tenant, chart,
// mappings, synthetic events driven through `deliverAutoJournalEvent`).
//
// Run just this file:
//   LEGEND_TEST_FILES="src/test/pos-gateway-manual-close-journal-e20gv.test.ts" heavy pnpm test

import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createUlid,
  tenantIdSchema,
  type ScopedTenantContext,
} from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import {
  eventEnvelopeSchema,
  type EventEnvelope,
} from "@starter/shared/events";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { postJournalFromRuleInTransaction } from "../services/accounting-journal.service.ts";
import { setAuditWriter } from "../services/audit-writer.ts";
import { coreAuditWriter } from "../services/core-audit-writer.ts";
import {
  deliverAutoJournalEvent,
  type AutoJournalResult,
} from "../services/accounting-auto-journal-consumer.ts";

vi.setConfig({ testTimeout: 120_000 });

const owner = new Pool({
  connectionString: process.env.STARTER_TEST_DATABASE_URL,
  max: 4,
});

const short = () => randomUUID().slice(0, 6);
/** Fixed "now" of the consumer; every business instant below is in the past. */
const NOW = new Date("2026-11-08T03:00:00Z");
/** The gateway received the money: 2026-10-15 12:00 Jakarta. */
const DAY = "2026-10-15T05:00:00.000Z";
/** The close is approved (the transfer was made) after the POS refund. */
const APPROVED = "2026-10-16T05:00:00.000Z";

const RECEIPT = 100_000;

const FLAGS_ON = JSON.stringify({
  modules: ["accounting"],
  integrationProviders: [],
});

type Role =
  | "cash_on_hand"
  | "gateway_clearing"
  | "edc_clearing"
  | "loyalty_liability"
  | "tax_payable_pbjt"
  | "customer_deposit"
  | "sales_revenue"
  | "sales_discount"
  | "service_charge"
  | "rounding"
  | "deposit_forfeit_income"
  | "cash_over_short"
  | "bank"
  | "gateway_fee_expense";

const CHART: [Role, string, string, string, string][] = [
  ["cash_on_hand", "1101", "Kas", "asset", "current_asset"],
  [
    "gateway_clearing",
    "1201",
    "Kliring Payment Gateway",
    "asset",
    "current_asset",
  ],
  ["edc_clearing", "1202", "Kliring EDC", "asset", "current_asset"],
  [
    "loyalty_liability",
    "2105",
    "Liabilitas Poin",
    "liability",
    "current_liability",
  ],
  ["tax_payable_pbjt", "2104", "Utang PBJT", "liability", "current_liability"],
  [
    "customer_deposit",
    "2107",
    "Uang Muka Pelanggan",
    "liability",
    "current_liability",
  ],
  ["sales_revenue", "4101", "Penjualan", "revenue", "revenue"],
  ["sales_discount", "4102", "Diskon Penjualan", "revenue", "revenue"],
  ["service_charge", "4103", "Service Charge", "revenue", "revenue"],
  ["rounding", "4104", "Pembulatan", "revenue", "revenue"],
  [
    "deposit_forfeit_income",
    "4201",
    "Pendapatan DP Hangus",
    "revenue",
    "other_income",
  ],
  ["cash_over_short", "6108", "Selisih Kas", "expense", "operating_expense"],
  ["bank", "1103", "Bank Operasional", "asset", "current_asset"],
  [
    "gateway_fee_expense",
    "6109",
    "Biaya Gateway (MDR)",
    "expense",
    "operating_expense",
  ],
];

type Tenant = { id: string; brandId: string };
type World = {
  tenant: Tenant;
  entity: string;
  outletId: string;
  accounts: Record<Role, string>;
};

function contextOf(tenant: Tenant): ScopedTenantContext {
  return establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(tenant.id),
      brandId: null,
      source: "domain",
    }),
    { kind: "tenant" },
  );
}

async function makeTenant(): Promise<Tenant> {
  const id = randomUUID();
  const brandId = randomUUID();
  await owner.query(
    `INSERT INTO tenants (id, slug, name, plan, status, deployment_mode, feature_flags, limits, created_by)
     VALUES ($1, $2, 'Uji Jurnal Close e20gv', 'lengkap', 'active', 'shared', $3, $4, $5)`,
    [
      id,
      `uji-e20gv-${id.slice(0, 8)}`,
      FLAGS_ON,
      JSON.stringify({
        maxOutlets: 50,
        maxActiveEmployees: 1,
        maxDevices: 1,
        aiRequestsPerMonth: 0,
        whatsappCostCapIdr: 0,
        aiCostCapIdr: 0,
        emailCostCapIdr: 0,
      }),
      randomUUID(),
    ],
  );
  await owner.query(
    "INSERT INTO brands (id, tenant_id, slug, name) VALUES ($1, $2, 'uji', 'Uji')",
    [brandId, id],
  );
  return { id, brandId };
}

/** Owner connection with the tenant GUCs set, for RLS-protected tables. */
async function asTenant<T>(
  tenant: Tenant,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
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

/** A legal entity + outlet + CoA with every posting role mapped + open periods. */
async function makeWorld(tenant: Tenant): Promise<World> {
  const entity = randomUUID();
  const outletId = randomUUID();
  await owner.query(
    "INSERT INTO legal_entities (id, tenant_id, name, is_pkp) VALUES ($1, $2, $3, false)",
    [entity, tenant.id, `Entity e20gv ${short()}`],
  );
  await owner.query(
    `INSERT INTO outlets (id, tenant_id, brand_id, legal_entity_id, code, name, address, timezone, business_day_cutoff, opening_hours, status)
     VALUES ($1, $2, $3, $4, $5, 'Outlet e20gv', 'Jl. Uji', 'Asia/Jakarta', '04:00', '{}', 'active')`,
    [outletId, tenant.id, tenant.brandId, entity, `E-${short()}`.toUpperCase()],
  );
  const accounts = {} as Record<Role, string>;
  for (const [role, code, name, type, group] of CHART) {
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO chart_of_accounts (tenant_id, legal_entity_id, code, name, type, report_group)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [tenant.id, entity, code, name, type, group],
    );
    accounts[role] = rows[0]!.id;
    await owner.query(
      `INSERT INTO account_mappings (tenant_id, legal_entity_id, role, account_id)
       VALUES ($1, $2, $3, $4)`,
      [tenant.id, entity, role, accounts[role]],
    );
  }
  for (const period of ["2026-09", "2026-10", "2026-11"])
    await owner.query(
      `INSERT INTO fiscal_periods (tenant_id, legal_entity_id, period)
       VALUES ($1, $2, $3) ON CONFLICT (tenant_id, legal_entity_id, period) DO NOTHING`,
      [tenant.id, entity, period],
    );
  return { tenant, entity, outletId, accounts };
}

// ---- seeding ----------------------------------------------------------------

/** A paid gateway (QRIS) intent with its payment link. */
async function seedIntent(world: World, amountIdr: number): Promise<string> {
  const linkId = randomUUID();
  const intentId = randomUUID();
  await owner.query(
    `INSERT INTO payment_links (id, tenant_id, outlet_id, token_hash, reference, subtotal_idr, total_idr, paid_idr, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $6, 'seed')`,
    [
      linkId,
      world.tenant.id,
      world.outletId,
      randomBytes(32).toString("hex"),
      `PR-${linkId.slice(0, 8)}`,
      amountIdr,
    ],
  );
  await owner.query(
    `INSERT INTO payment_intents
       (id, tenant_id, outlet_id, payment_link_id, method, provider, amount_idr, idempotency_key,
        status, paid_at, instructions, expires_at)
     VALUES ($1, $2, $3, $4, 'qris', 'doit', $5, $6, 'paid', $7,
             '{"method":"qris","qrPayload":"test","issuer":null}', now())`,
    [
      intentId,
      world.tenant.id,
      world.outletId,
      linkId,
      amountIdr,
      `pr-${intentId}`,
      DAY,
    ],
  );
  return intentId;
}

// ---- synthetic events -------------------------------------------------------

function envelope(
  world: World,
  input: {
    name: string;
    aggregateId: string;
    occurredAt: string;
    payload: Record<string, unknown>;
  },
): EventEnvelope {
  const id = createUlid();
  return eventEnvelopeSchema.parse({
    id,
    tenantId: world.tenant.id,
    outletId: world.outletId,
    name: input.name,
    version: 1,
    aggregateType: "payment",
    aggregateId: input.aggregateId,
    sequence: 1,
    occurredAt: input.occurredAt,
    actor: { type: "system" },
    idempotencyKey: `pr-test-${id}`,
    payloadSchemaRef: `${input.name}.v1`,
    payload: input.payload,
  });
}

function paymentPaid(
  world: World,
  intentId: string,
  receivedIdr: number,
): EventEnvelope {
  return envelope(world, {
    name: "payment.paid",
    aggregateId: intentId,
    occurredAt: DAY,
    payload: {
      intentId,
      method: "qris",
      provider: "doit",
      receivedIdr,
      paidAt: DAY,
      late: false,
    },
  });
}

// ---- driving the consumer ---------------------------------------------------

function deliver(
  tenant: Tenant,
  event: EventEnvelope,
): Promise<AutoJournalResult> {
  const context = contextOf(tenant);
  return withTenant(db, context, (tx) =>
    deliverAutoJournalEvent(context, event, tx, NOW),
  );
}

async function post(world: World, event: EventEnvelope) {
  const result = await deliver(world.tenant, event);
  expect(result.status, `${event.name} should post`).toBe("posted");
  if (result.status !== "posted") throw new Error("not posted");
  return result;
}

// ---- reads ----------------------------------------------------------------

async function journalCount(world: World): Promise<number> {
  const { rows } = await owner.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM journal_entries WHERE tenant_id = $1 AND legal_entity_id = $2",
    [world.tenant.id, world.entity],
  );
  return Number(rows[0]!.n);
}

async function journalsByKey(world: World, key: string): Promise<string[]> {
  const { rows } = await owner.query<{ id: string }>(
    "SELECT id FROM journal_entries WHERE tenant_id = $1 AND idempotency_key = $2",
    [world.tenant.id, key],
  );
  return rows.map((row) => row.id);
}

type Line = { role: Role; debit: number; credit: number };

/** Lines of one journal summed per role, sorted by role. */
async function linesOf(world: World, entryId: string): Promise<Line[]> {
  const { rows } = await owner.query<{
    account_id: string;
    debit: string;
    credit: string;
  }>(
    `SELECT account_id, sum(debit_idr)::text AS debit, sum(credit_idr)::text AS credit
       FROM journal_lines WHERE tenant_id = $1 AND entry_id = $2 GROUP BY account_id`,
    [world.tenant.id, entryId],
  );
  const roleOf = new Map(
    (Object.entries(world.accounts) as [Role, string][]).map(([role, id]) => [
      id,
      role,
    ]),
  );
  return rows
    .map((row) => ({
      role: roleOf.get(row.account_id)!,
      debit: Number(row.debit),
      credit: Number(row.credit),
    }))
    .sort((a, b) => a.role.localeCompare(b.role));
}

/** Debit minus credit over every journal of the world, per role. */
async function balanceOf(world: World, role: Role): Promise<number> {
  const { rows } = await owner.query<{ balance: string | null }>(
    `SELECT sum(debit_idr - credit_idr)::text AS balance
       FROM journal_lines WHERE tenant_id = $1 AND account_id = $2`,
    [world.tenant.id, world.accounts[role]],
  );
  return Number(rows[0]!.balance ?? 0);
}

// ---- the POS refund journal, the close row, the event ----------------------

/** What `order.refunded` booked for the gateway part of the POS refund. */
async function postPosRefundJournal(
  world: World,
  posRefundId: string,
  part: { depositIdr: number; clearingIdr: number },
): Promise<void> {
  const context = contextOf(world.tenant);
  await withTenant(db, context, async (tx) => {
    await postJournalFromRuleInTransaction(
      tx,
      context,
      {
        eventName: "order.refunded",
        amounts: {
          grossSalesIdr: part.depositIdr + part.clearingIdr,
          serviceChargeIdr: 0,
          pbjtIdr: 0,
          discountIdr: 0,
          refundCashIdr: 0,
          refundGatewayIdr: part.depositIdr,
          refundGatewayClearingIdr: part.clearingIdr,
          refundEdcIdr: 0,
          refundPointsIdr: 0,
          refundWfcCreditIdr: 0,
        },
        legalEntityId: world.entity,
        outletId: world.outletId,
        entryDate: "2026-10-15" as never,
        sourceId: posRefundId,
        postedBy: null,
        idempotencyKey: `aj:order-refund:${posRefundId}`,
      },
      new Date(NOW),
    );
  });
}

type CloseSeed = {
  posRefundId: string;
  intentId: string | null;
  amountIdr: number;
  debit: "customer_deposit" | "gateway_clearing";
  status?: "approved" | "proposed" | "rejected";
  /** legend-7hgg2: a cash close holds the shift and the cash_out that paid it. */
  cash?: {
    shiftId: string;
    cashMovementId: string;
    /** legend-dfkgi: what the cash_out row differs in (the default is the faithful one). */
    movement?: Partial<{
      type: string;
      outletId: string;
      amountIdr: number;
      key: string;
      shiftId: string;
    }>;
    /** legend-dfkgi: leave the cash_out row out altogether. */
    noMovement?: boolean;
  };
};

/** A close row as the service leaves it (FKs off: only the books are tested). */
async function seedClose(world: World, seed: CloseSeed): Promise<string> {
  const id = randomUUID();
  const status = seed.status ?? "approved";
  await asTenant(world.tenant, async (client) => {
    await client.query("SET LOCAL session_replication_role = replica");
    if (seed.cash && !seed.cash.noMovement) {
      // legend-dfkgi: the drawer movement that paid the close (the books look
      // at it, never only at the ids on the close row).
      const m = seed.cash.movement ?? {};
      await client.query(
        `INSERT INTO cash_movements
           (id, tenant_id, outlet_id, shift_id, type, amount_idr, reason_note, recorded_by,
            recorded_at, needs_approval, idempotency_key, request_fingerprint)
         VALUES ($1, $2, $3, $4, $5, $6, 'Refund gateway POS dibayar tunai (tanda manual)',
                 'approver-user', $7, false, $8, $9)`,
        [
          seed.cash.cashMovementId,
          world.tenant.id,
          m.outletId ?? world.outletId,
          m.shiftId ?? seed.cash.shiftId,
          m.type ?? "cash_out",
          m.amountIdr ?? seed.amountIdr,
          APPROVED,
          m.key ?? `pos-gateway-close:${id}`,
          "e".repeat(64),
        ],
      );
    }
    await client.query(
      `INSERT INTO pos_gateway_manual_closes
         (id, tenant_id, outlet_id, pos_refund_id, payment_intent_id, source, amount_idr, method,
          note, finance_confirmed, status, proposed_by, proposed_at, decided_by, decided_at,
          reject_reason, debit_account, shift_id, cash_movement_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $14, 'Pembayaran manual uji', false, $8,
               'proposer-user', $9, $10, $11, $12, $13, $15, $16)`,
      [
        id,
        world.tenant.id,
        world.outletId,
        seed.posRefundId,
        seed.intentId,
        seed.intentId === null ? "no_intent" : "request_failed",
        seed.amountIdr,
        status,
        DAY,
        status === "proposed" ? null : "approver-user",
        status === "proposed" ? null : APPROVED,
        status === "rejected" ? "Ditolak" : null,
        status === "approved" ? seed.debit : null,
        seed.cash ? "cash" : "transfer",
        status === "approved" ? (seed.cash?.shiftId ?? null) : null,
        status === "approved" ? (seed.cash?.cashMovementId ?? null) : null,
      ],
    );
  });
  return id;
}

function manualRefunded(
  world: World,
  closeId: string,
  seed: CloseSeed,
  override: Record<string, unknown> = {},
): EventEnvelope {
  return envelope(world, {
    name: "payment.pos_gateway_manual_refunded",
    aggregateId: closeId,
    occurredAt: APPROVED,
    payload: {
      closeId,
      posRefundId: seed.posRefundId,
      paymentIntentId: seed.intentId,
      amountIdr: seed.amountIdr,
      debitAccount: seed.debit,
      ...(seed.cash
        ? {
            method: "cash",
            shiftId: seed.cash.shiftId,
            cashMovementId: seed.cash.cashMovementId,
          }
        : {}),
      approvedAt: APPROVED,
      ...override,
    },
  });
}

/** A world with a paid intent whose receipt is booked. */
async function worldWithReceipt() {
  const world = await makeWorld(await makeTenant());
  const intentId = await seedIntent(world, RECEIPT);
  await post(world, paymentPaid(world, intentId, RECEIPT));
  return { world, intentId };
}

beforeAll(async () => {
  if (!process.env.STARTER_TEST_RUN?.startsWith("starter-pg-test-"))
    throw new Error("Requires the disposable test database");
  setAuditWriter(coreAuditWriter);
});

afterAll(async () => {
  setAuditWriter(null);
  // Journals, parked rows and tenants stay (append-only, random names).
  await owner.end();
});

const PART = 30_000;

describe("e20gv the journal of an approved manual close", () => {
  it("e20gv-j-01 an intent with a booked receipt: Dr customer_deposit / Cr bank, once", async () => {
    const { world, intentId } = await worldWithReceipt();
    const posRefundId = randomUUID();
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: PART,
      clearingIdr: 0,
    });
    const seed: CloseSeed = {
      posRefundId,
      intentId,
      amountIdr: PART,
      debit: "customer_deposit",
    };
    const closeId = await seedClose(world, seed);
    const event = manualRefunded(world, closeId, seed);

    const posted = await post(world, event);
    const journals = await journalsByKey(
      world,
      `aj:pos-gateway-manual:${closeId}`,
    );
    expect(journals).toEqual([posted.journalEntryId]);
    expect(await linesOf(world, journals[0]!)).toEqual([
      { role: "bank", debit: 0, credit: PART },
      { role: "customer_deposit", debit: PART, credit: 0 },
    ]);
    // A replay adds nothing.
    const before = await journalCount(world);
    expect((await deliver(world.tenant, event)).status).toBe("already_posted");
    expect(await journalCount(world)).toBe(before);
  });

  it("e20gv-j-02 no intent: Dr gateway_clearing / Cr bank", async () => {
    const world = await makeWorld(await makeTenant());
    const posRefundId = randomUUID();
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: 0,
      clearingIdr: PART,
    });
    const seed: CloseSeed = {
      posRefundId,
      intentId: null,
      amountIdr: PART,
      debit: "gateway_clearing",
    };
    const closeId = await seedClose(world, seed);
    const posted = await post(world, manualRefunded(world, closeId, seed));
    expect(await linesOf(world, posted.journalEntryId)).toEqual([
      { role: "bank", debit: 0, credit: PART },
      { role: "gateway_clearing", debit: PART, credit: 0 },
    ]);
  });

  it("e20gv-j-03 the account the POS refund credited is cleared: the guest is owed nothing more, never paid twice", async () => {
    const { world, intentId } = await worldWithReceipt();
    const posRefundId = randomUUID();
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: PART,
      clearingIdr: 0,
    });
    const owedBefore = -(await balanceOf(world, "customer_deposit"));
    expect(owedBefore).toBe(RECEIPT + PART); // receipt + the refund owed
    const seed: CloseSeed = {
      posRefundId,
      intentId,
      amountIdr: PART,
      debit: "customer_deposit",
    };
    const closeId = await seedClose(world, seed);
    await post(world, manualRefunded(world, closeId, seed));
    // The owed part of the refund left customer_deposit; the bank paid it.
    expect(-(await balanceOf(world, "customer_deposit"))).toBe(RECEIPT);
    expect(await balanceOf(world, "bank")).toBe(-PART);
  });

  it("e20gv-j-04 nothing books for a proposed or rejected close, a mismatching event, or without the POS refund journal", async () => {
    const { world, intentId } = await worldWithReceipt();
    const posRefundId = randomUUID();
    const base: CloseSeed = {
      posRefundId,
      intentId,
      amountIdr: PART,
      debit: "customer_deposit",
    };
    // Before the POS refund journal stands: parked, retryable, no journal.
    const early = await seedClose(world, base);
    const parked = await deliver(
      world.tenant,
      manualRefunded(world, early, base),
    );
    expect(parked.status).toBe("parked");
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: PART,
      clearingIdr: 0,
    });
    const count = await journalCount(world);

    for (const status of ["proposed", "rejected"] as const) {
      const id = await seedClose(world, { ...base, status });
      const result = await deliver(
        world.tenant,
        manualRefunded(world, id, base),
      );
      expect(result.status, status).toBe("parked");
    }
    // The event says more than the approved row, or another account.
    const ok = await seedClose(world, base);
    for (const override of [
      { amountIdr: PART + 1 },
      { debitAccount: "gateway_clearing" },
      { paymentIntentId: null },
      { posRefundId: randomUUID() },
    ]) {
      const result = await deliver(
        world.tenant,
        manualRefunded(world, ok, base, override),
      );
      expect(result.status, JSON.stringify(override)).toBe("parked");
    }
    expect(await journalCount(world)).toBe(count);
    // The right event still books once afterwards.
    await post(world, manualRefunded(world, ok, base));
    expect(await journalCount(world)).toBe(count + 1);
  });

  it("e20gv-j-05 with the accounting module off the event is ignored", async () => {
    const { world, intentId } = await worldWithReceipt();
    const posRefundId = randomUUID();
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: PART,
      clearingIdr: 0,
    });
    const seed: CloseSeed = {
      posRefundId,
      intentId,
      amountIdr: PART,
      debit: "customer_deposit",
    };
    const closeId = await seedClose(world, seed);
    await owner.query("UPDATE tenants SET feature_flags = $2 WHERE id = $1", [
      world.tenant.id,
      JSON.stringify({ modules: [], integrationProviders: [] }),
    ]);
    const count = await journalCount(world);
    const result = await deliver(
      world.tenant,
      manualRefunded(world, closeId, seed),
    );
    expect(result.status).toBe("ignored");
    expect(await journalCount(world)).toBe(count);
  });
});

describe("legend-7hgg2 the journal of an approved CASH manual close", () => {
  const cashOf = (): NonNullable<CloseSeed["cash"]> => ({
    shiftId: randomUUID(),
    cashMovementId: randomUUID(),
  });

  it("7hgg2-j-01 Dr the POS refund account / Cr cash_on_hand (not bank), once; the till and not the bank is cleared", async () => {
    const { world, intentId } = await worldWithReceipt();
    const posRefundId = randomUUID();
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: PART,
      clearingIdr: 0,
    });
    const seed: CloseSeed = {
      posRefundId,
      intentId,
      amountIdr: PART,
      debit: "customer_deposit",
      cash: cashOf(),
    };
    const closeId = await seedClose(world, seed);
    const event = manualRefunded(world, closeId, seed);
    const cashBefore = await balanceOf(world, "cash_on_hand");
    const bankBefore = await balanceOf(world, "bank");
    const posted = await post(world, event);
    expect(await linesOf(world, posted.journalEntryId)).toEqual([
      { role: "cash_on_hand", debit: 0, credit: PART },
      { role: "customer_deposit", debit: PART, credit: 0 },
    ]);
    expect(await balanceOf(world, "cash_on_hand")).toBe(cashBefore - PART);
    expect(await balanceOf(world, "bank")).toBe(bankBefore);
    const before = await journalCount(world);
    expect((await deliver(world.tenant, event)).status).toBe("already_posted");
    expect(await journalCount(world)).toBe(before);
  });

  it("7hgg2-j-02 no intent: Dr gateway_clearing / Cr cash_on_hand", async () => {
    const world = await makeWorld(await makeTenant());
    const posRefundId = randomUUID();
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: 0,
      clearingIdr: PART,
    });
    const seed: CloseSeed = {
      posRefundId,
      intentId: null,
      amountIdr: PART,
      debit: "gateway_clearing",
      cash: cashOf(),
    };
    const closeId = await seedClose(world, seed);
    const posted = await post(world, manualRefunded(world, closeId, seed));
    expect(await linesOf(world, posted.journalEntryId)).toEqual([
      { role: "cash_on_hand", debit: 0, credit: PART },
      { role: "gateway_clearing", debit: PART, credit: 0 },
    ]);
  });

  it("7hgg2-j-03 an event that disagrees with the row (method, shift, movement) books nothing", async () => {
    const world = await makeWorld(await makeTenant());
    const posRefundId = randomUUID();
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: 0,
      clearingIdr: PART,
    });
    const cash = cashOf();
    const seed: CloseSeed = {
      posRefundId,
      intentId: null,
      amountIdr: PART,
      debit: "gateway_clearing",
      cash,
    };
    const closeId = await seedClose(world, seed);
    const transferSeed: CloseSeed = { ...seed, cash: undefined };
    const transferId = await seedClose(world, transferSeed);
    const count = await journalCount(world);
    for (const [id, base, override] of [
      [closeId, seed, { method: "transfer" }],
      [closeId, seed, { shiftId: randomUUID() }],
      [closeId, seed, { cashMovementId: randomUUID() }],
      [closeId, seed, { shiftId: null }],
      // A transfer row can never be booked as cash.
      [
        transferId,
        transferSeed,
        {
          method: "cash",
          shiftId: cash.shiftId,
          cashMovementId: cash.cashMovementId,
        },
      ],
    ] as const) {
      const result = await deliver(
        world.tenant,
        manualRefunded(world, id, base, override),
      );
      expect(result.status, JSON.stringify(override)).toBe("parked");
    }
    expect(await journalCount(world)).toBe(count);
    await post(world, manualRefunded(world, closeId, seed));
    expect(await journalCount(world)).toBe(count + 1);
  });

  it("dfkgi-j-04 the cash_out behind the close must be its own: a missing, other-type, other-outlet, other-amount, other-key or other-shift movement books nothing", async () => {
    const posRefundId = randomUUID();
    const world = await makeWorld(await makeTenant());
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: 0,
      clearingIdr: PART,
    });
    const base = {
      posRefundId,
      intentId: null,
      amountIdr: PART,
      debit: "gateway_clearing",
    } as const;
    const count = await journalCount(world);
    const variants: NonNullable<CloseSeed["cash"]>[] = [
      { ...cashOf(), noMovement: true },
      { ...cashOf(), movement: { type: "cash_in" } },
      { ...cashOf(), movement: { type: "drop" } },
      { ...cashOf(), movement: { outletId: randomUUID() } },
      { ...cashOf(), movement: { amountIdr: PART - 1 } },
      { ...cashOf(), movement: { amountIdr: PART + 1 } },
      { ...cashOf(), movement: { key: `pos-gateway-close:${randomUUID()}` } },
      { ...cashOf(), movement: { key: "manual-charge-refund:x" } },
      { ...cashOf(), movement: { shiftId: randomUUID() } },
    ];
    for (const cash of variants) {
      const seed: CloseSeed = { ...base, cash };
      const closeId = await seedClose(world, seed);
      const result = await deliver(
        world.tenant,
        manualRefunded(world, closeId, seed),
      );
      expect(result.status, JSON.stringify(cash)).toBe("parked");
    }
    expect(await journalCount(world)).toBe(count);
    // The faithful one books (the guard does not shut the door on the real thing).
    const good: CloseSeed = { ...base, cash: cashOf() };
    const goodId = await seedClose(world, good);
    await post(world, manualRefunded(world, goodId, good));
    expect(await journalCount(world)).toBe(count + 1);
  });

  it("dfkgi-j-05 a replayed approval (the event twice, under different event ids) books the cash once", async () => {
    const world = await makeWorld(await makeTenant());
    const posRefundId = randomUUID();
    await postPosRefundJournal(world, posRefundId, {
      depositIdr: 0,
      clearingIdr: PART,
    });
    const seed: CloseSeed = {
      posRefundId,
      intentId: null,
      amountIdr: PART,
      debit: "gateway_clearing",
      cash: cashOf(),
    };
    const closeId = await seedClose(world, seed);
    const count = await journalCount(world);
    const cashBefore = await balanceOf(world, "cash_on_hand");
    await post(world, manualRefunded(world, closeId, seed));
    const again = await deliver(
      world.tenant,
      manualRefunded(world, closeId, seed),
    );
    expect(again.status).toBe("already_posted");
    expect(await journalCount(world)).toBe(count + 1);
    expect(await balanceOf(world, "cash_on_hand")).toBe(cashBefore - PART);
  });
});
