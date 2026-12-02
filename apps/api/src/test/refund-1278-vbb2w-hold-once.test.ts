// legend-vbb2w (1278 P3, review K o5iyl): while a synthetic_full recon hold is
// open, the DP credit (and the order-given paid basis) must take our own live
// refund once, not twice. The hold carries the transaction's remainder PLUS our
// refunds still on their way (1045 A1); those refunds are already off the pool
// as our own refunds. Restrictive rules stay: a conflict hold, a completed
// refund, a refund of a parked fund and a hold of another kind count in full.
//
// Run just this file:
//   LEGEND_TEST_FILES="src/test/refund-1278-vbb2w-hold-once.test.ts" heavy pnpm test
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { idr, outletIdSchema, tenantIdSchema } from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import { createApp } from "../app";
import { db } from "../db";
import { withTenant } from "../db/tenant";
import { HOLD_TRANSACTION_CONFLICT_REASON } from "../services/refund-hold-reasons.ts";
import { depositCreditForSession } from "../services/reservation-lifecycle.ts";
import {
  openOrJoinTableSession,
  setTableSessionSettlementLookup,
} from "../services/table-session.service.ts";
import {
  createTable,
  createZone,
  dropFloorRows,
  issueQr,
  owner,
  seededOutletA,
  seededTenantId,
  staffWithRole,
  type Staff,
} from "./floor-test-helpers";

const DP = 100_000;
const outletId = outletIdSchema.parse(seededOutletA);
const scope = () =>
  establishScopedTenantContext(
    establishTenantContext({
      tenantId: tenantIdSchema.parse(seededTenantId),
      brandId: null,
      source: "session",
    }),
    { kind: "tenant" },
  );
const app = createApp();

const zoneIds: string[] = [];
const tableIds: string[] = [];
const reservationIds: string[] = [];
const intentIds: string[] = [];
const linkIds: string[] = [];
const profileIds: string[] = [];
const orderIds: string[] = [];
const sessionIds: string[] = [];
const settlements = new Map<string, { total: number; paid: number } | null>();
let staff: Staff;
let receiptEntity: string;
let receiptPeriod: string;
const receiptAccounts = [randomUUID(), randomUUID()];
const receiptEntries: string[] = [];

async function seedOriginalReceipt(intentId: string, amount: number) {
  const journalId = randomUUID();
  receiptEntries.push(journalId);
  const c = await owner.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      `INSERT INTO journal_entries(id,tenant_id,legal_entity_id,outlet_id,entry_date,fiscal_period_id,source_type,source_id,description,idempotency_key,request_fingerprint)
 VALUES($1,$2,$3,$4,$5,$6,'customer_deposit',$7,'Penerimaan DP 1278-vbb2w',$8,$9)`,
      [
        journalId,
        seededTenantId,
        receiptEntity,
        outletId,
        new Date().toISOString().slice(0, 10),
        receiptPeriod,
        intentId,
        `aj:receipt:${intentId}`,
        "0".repeat(64),
      ],
    );
    await c.query(
      `INSERT INTO journal_lines(tenant_id,entry_id,account_id,line_no,debit_idr,credit_idr,outlet_id) VALUES($1,$2,$3,1,$5,0,$6),($1,$2,$4,2,0,$5,$6)`,
      [
        seededTenantId,
        journalId,
        receiptAccounts[0],
        receiptAccounts[1],
        amount,
        outletId,
      ],
    );
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

async function newProfile() {
  const id = randomUUID();
  profileIds.push(id);
  await owner.query(
    `INSERT INTO customer_profiles
       (id, tenant_id, name, membership_status, whatsapp_verified_at)
     VALUES ($1, $2, '1278-vbb2w Customer', 'active', now())`,
    [id, seededTenantId],
  );
  return id;
}

async function newSession() {
  const zone = await createZone(staff.client);
  zoneIds.push(zone.id);
  const table = await createTable(staff.client, { zoneId: zone.id });
  tableIds.push(table.id);
  const qr = await issueQr(staff.client, table.id);
  const opened = await openOrJoinTableSession(scope(), {
    qrToken: qr.token,
    pax: 2,
    deviceHash: `t1278vbb2w-${randomUUID()}`,
  });
  sessionIds.push(opened.session.id);
  return { sessionId: opened.session.id, zoneId: zone.id as string };
}

async function addOrder(
  sessionId: string,
  total: number,
  deposit: number,
  profileId: string | null,
) {
  const id = randomUUID();
  orderIds.push(id);
  await owner.query(
    `INSERT INTO orders
       (id, tenant_id, outlet_id, number, channel, service_type, payment_mode,
        subtotal_idr, discount_idr, service_charge_idr, tax_idr, rounding_idr,
        total_idr, deposit_applied_idr, status, business_date, placed_at,
        table_session_id, customer_profile_id)
     VALUES ($1, $2, $3, $4, 'pos', 'dine_in', 'pay_first', $5, 0, 0, 0, 0,
             $5, $6, 'sent', '2026-11-12', now(), $7, $8)`,
    [
      id,
      seededTenantId,
      outletId,
      `T1072A2-${id.slice(0, 8)}`,
      total,
      deposit,
      sessionId,
      profileId,
    ],
  );
}

type Deposit = Awaited<ReturnType<typeof paidDeposit>>;

/**
 * Main transaction T2: a paid DOIT DP of 100.000 (the intent's own provider
 * ref) allocated in full to one session. `billTotal`/`applied` describe the
 * session's bill: an OPEN session with a bill that still takes the whole DP
 * (`billTotal` 150.000, nothing applied), or a session about to close having
 * consumed part of it (the leftover becomes transferable customer credit).
 */
async function paidDeposit(billTotal: number, applied: number) {
  const profileId = await newProfile();
  const session = await newSession();
  const reservationId = randomUUID();
  const intentId = randomUUID();
  const linkId = randomUUID();
  const providerRef = `t1278vbb2w-main-${intentId}`;
  reservationIds.push(reservationId);
  intentIds.push(intentId);
  linkIds.push(linkId);
  await owner.query(
    `INSERT INTO reservations
       (id, tenant_id, outlet_id, customer_profile_id, guest_name, reserved_for,
        duration_minutes, pax, zone_id, deposit_idr, policy_snapshot, status,
        source, seated_at, table_session_id)
     VALUES ($1, $2, $3, $4, '1278-vbb2w Payer', now(), 90, 2, $5, $6, $7,
             'seated', 'staff', now(), $8)`,
    [
      reservationId,
      seededTenantId,
      outletId,
      profileId,
      session.zoneId,
      DP,
      JSON.stringify({
        version: "t1278vbb2w",
        depositRequirement: "required",
        depositAmountIdr: DP,
        paymentWindowMinutes: 60,
        freeCancellationHours: 24,
        lateCancellationRefundBp: 0,
        noShowRefundBp: 0,
        minimumSpendIdr: 0,
        capturedAt: new Date().toISOString(),
      }),
      session.sessionId,
    ],
  );
  await owner.query(
    `INSERT INTO payment_links
       (id, tenant_id, outlet_id, token_hash, reference, subtotal_idr, total_idr, paid_idr, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $6, 't1278vbb2w-test')`,
    [
      linkId,
      seededTenantId,
      outletId,
      randomUUID().replaceAll("-", "").padEnd(64, "0"),
      `T1072A2-${linkId.slice(0, 8)}`,
      DP,
    ],
  );
  await owner.query(
    `INSERT INTO payment_intents
       (id, tenant_id, outlet_id, payment_link_id, reservation_id, method, provider,
        provider_ref, amount_idr, idempotency_key, status, instructions, expires_at, paid_at)
     VALUES ($1, $2, $3, $4, $5, 'qris', 'doit', $6, $7, $8, 'paid',
       '{"method":"qris","qrPayload":"00020101021226TEST","issuer":null}',
       now() + interval '1 hour', now())`,
    [
      intentId,
      seededTenantId,
      outletId,
      linkId,
      reservationId,
      providerRef,
      DP,
      `t1278vbb2w-pay-${intentId}`,
    ],
  );
  await owner.query(
    `INSERT INTO payment_evidence
       (tenant_id, outlet_id, payment_intent_id, provider, provider_ref, method, source, amount_idr, received_at)
     VALUES ($1, $2, $3, 'doit', $4, 'qris', 'verified_webhook', $5, now())`,
    [seededTenantId, outletId, intentId, providerRef, DP],
  );
  await owner.query(
    `UPDATE reservations SET deposit_payment_id = $2, deposit_payment_link_id = $3 WHERE id = $1`,
    [reservationId, intentId, linkId],
  );
  await owner.query(
    "UPDATE table_sessions SET reservation_id = $2 WHERE id = $1",
    [session.sessionId, reservationId],
  );
  await owner.query(
    `INSERT INTO reservation_deposit_allocations
       (tenant_id, outlet_id, reservation_id, table_session_id, payment_intent_id, amount_idr)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [seededTenantId, outletId, reservationId, session.sessionId, intentId, DP],
  );
  await addOrder(session.sessionId, billTotal, applied, profileId);
  settlements.set(session.sessionId, { total: billTotal, paid: DP });
  await seedOriginalReceipt(intentId, DP);
  return { ...session, reservationId, intentId, profileId, providerRef };
}

/** Open session whose bill (150.000) still takes the whole DP. */
const openSessionDeposit = () => paidDeposit(150_000, 0);

const effectiveCredit = (sessionId: string) =>
  withTenant(db, scope(), (tx) =>
    depositCreditForSession(
      tx,
      tenantIdSchema.parse(seededTenantId),
      sessionId,
    ),
  );

// --- the cross-transaction scenario -------------------------------------------

beforeAll(async () => {
  if (!process.env.STARTER_TEST_RUN?.startsWith("starter-pg-test-"))
    throw new Error("Requires disposable database");
  staff = await staffWithRole(app, {
    template: "owner",
    label: "1278-vbb2w DP Hold Owner",
  });
  const entity = await owner.query(
    "SELECT legal_entity_id FROM outlets WHERE id=$1",
    [outletId],
  );
  receiptEntity = entity.rows[0].legal_entity_id;
  for (const [i, type, group] of [
    [0, "asset", "current_asset"],
    [1, "liability", "current_liability"],
  ] as const)
    await owner.query(
      `INSERT INTO chart_of_accounts(id,tenant_id,legal_entity_id,code,name,type,report_group) VALUES($1,$2,$3,$4,'1278-vbb2w DP receipt',$5,$6)`,
      [
        receiptAccounts[i],
        seededTenantId,
        receiptEntity,
        `993.${i + 1}`,
        type,
        group,
      ],
    );
  await owner.query(
    `INSERT INTO fiscal_periods(tenant_id,legal_entity_id,period) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
    [seededTenantId, receiptEntity, new Date().toISOString().slice(0, 7)],
  );
  receiptPeriod = (
    await owner.query(
      "SELECT id FROM fiscal_periods WHERE tenant_id=$1 AND legal_entity_id=$2 AND period=$3",
      [seededTenantId, receiptEntity, new Date().toISOString().slice(0, 7)],
    )
  ).rows[0].id;
  setTableSessionSettlementLookup(async ({ sessionId }) => {
    const s = settlements.get(sessionId);
    return s ? { billTotalIdr: idr(s.total), paidIdr: idr(s.paid) } : null;
  });
});

afterAll(async () => {
  setTableSessionSettlementLookup(null);
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      "DELETE FROM journal_lines WHERE entry_id=ANY($1::uuid[])",
      [receiptEntries],
    );
    await client.query("DELETE FROM journal_entries WHERE id=ANY($1::uuid[])", [
      receiptEntries,
    ]);
    await client.query(
      "DELETE FROM chart_of_accounts WHERE id=ANY($1::uuid[])",
      [receiptAccounts],
    );
    for (const table of ["pos_deposit_refunds", "pos_order_refunds"])
      await client.query(
        `DELETE FROM ${table} WHERE order_id = ANY($1::uuid[])`,
        [orderIds],
      );
    for (const table of [
      "reservation_credit_recon_flags",
      "reservation_customer_credit_uses",
      "reservation_deposit_remainders",
    ])
      await client.query(
        `DELETE FROM ${table} WHERE tenant_id = $1 AND table_session_id = ANY($2::uuid[])`,
        [seededTenantId, sessionIds],
      );
    for (const table of [
      "payment_refunds",
      "refund_recon_holds",
      "payment_provider_refunds",
      "payment_unallocated_funds",
      "payment_evidence",
    ])
      await client.query(
        `DELETE FROM ${table} WHERE payment_intent_id = ANY($1::uuid[])`,
        [intentIds],
      );
    await client.query("DELETE FROM orders WHERE id = ANY($1::uuid[])", [
      orderIds,
    ]);
    await client.query(
      "DELETE FROM reservation_deposit_allocations WHERE reservation_id = ANY($1::uuid[])",
      [reservationIds],
    );
    await client.query("DELETE FROM reservations WHERE id = ANY($1::uuid[])", [
      reservationIds,
    ]);
    await client.query(
      "DELETE FROM payment_intents WHERE id = ANY($1::uuid[])",
      [intentIds],
    );
    await client.query("DELETE FROM payment_links WHERE id = ANY($1::uuid[])", [
      linkIds,
    ]);
    await client.query(
      "DELETE FROM customer_profiles WHERE id = ANY($1::uuid[])",
      [profileIds],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  await dropFloorRows({ tenantId: seededTenantId, zoneIds, tableIds }).catch(
    () => undefined,
  );
});

const REF = "refund_recon_holds";

/** An open synthetic_full hold of the intent's main transaction. */
async function seedHold(
  d: Deposit,
  amount: number,
  opts: {
    kind?: string;
    reason?: string;
    ref?: string | null;
    id?: string;
  } = {},
) {
  const kind = opts.kind ?? "synthetic_full";
  await owner.query(
    `INSERT INTO ${REF}
       (id, tenant_id, payment_intent_id, webhook_event_id, provider_refund_id, provider_refund_id_kind, provider_payment_ref, amount_idr, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      randomUUID(),
      seededTenantId,
      d.intentId,
      randomUUID(),
      opts.id ??
        (kind === "synthetic_full" ? d.providerRef : `rf_${randomUUID()}`),
      kind,
      opts.ref === undefined ? d.providerRef : opts.ref,
      amount,
      opts.reason ??
        "Refund penyedia dibukukan dengan menghitung refund kami yang belum final (REFUND_LIVE_OWN)",
    ],
  );
}

/** A refund of ours of the main transaction (no provider ref yet). */
async function seedOwnRefund(
  d: Deposit,
  amount: number,
  status: "pending" | "approved" | "completed",
  fundId: string | null = null,
  providerRef: string | null = null,
) {
  await owner.query(
    `INSERT INTO payment_refunds
       (id, tenant_id, outlet_id, payment_intent_id, amount_idr, reason, status,
        requested_by, approved_by, decided_at, completed_at, payout_attempts, unallocated_fund_id, provider_ref)
     VALUES ($1, $2, $3, $4, $5, 'Pengembalian dana 1278-vbb2w', $6::varchar,
             'requester', CASE WHEN $6::varchar = 'pending' THEN NULL ELSE 'approver' END,
             CASE WHEN $6::varchar = 'pending' THEN NULL ELSE now() END,
             CASE WHEN $6::varchar = 'completed' THEN now() END, 0, $7, $8)`,
    [
      randomUUID(),
      seededTenantId,
      outletId,
      d.intentId,
      amount,
      status,
      fundId,
      providerRef,
    ],
  );
}

/** A provider refund fact that is no echo of any refund of ours. */
async function seedForeignFact(
  d: Deposit,
  amount: number,
  refundId: string = `rf_${randomUUID()}`,
) {
  await owner.query(
    `INSERT INTO payment_provider_refunds
       (tenant_id, outlet_id, payment_intent_id, provider, provider_refund_id,
        provider_payment_ref, amount_idr, source, refund_id_kind)
     VALUES ($1, $2, $3, 'doit', $4, $5, $6, 'payment_webhook', 'provider')`,
    [seededTenantId, outletId, d.intentId, refundId, d.providerRef, amount],
  );
}

describe("1278 vbb2w: an open synthetic_full hold takes our live refund once", () => {
  it("vbb2w-01 T100k, live R30k, fact 40k, hold 30k (the live share): credit is DP - 30k - 40k = 30k, not 0 (counted once)", async () => {
    const d = await openSessionDeposit();
    await seedOwnRefund(d, 30_000, "pending");
    await seedForeignFact(d, 40_000);
    await seedHold(d, 30_000);
    expect(await effectiveCredit(d.sessionId)).toBe(DP - 30_000 - 40_000);
  });

  it("vbb2w-02 approved counts as live as well; hold of remainder + live (100k) with no fact: credit 0, never above DP - hold", async () => {
    const d = await openSessionDeposit();
    await seedOwnRefund(d, 30_000, "approved");
    await seedHold(d, 100_000);
    expect(await effectiveCredit(d.sessionId)).toBe(0);
  });

  it("vbb2w-03 restrictive: a COMPLETED refund is no live share, the hold counts in full (DP - 30k - 40k - 30k -> 0)", async () => {
    const d = await openSessionDeposit();
    await seedOwnRefund(d, 30_000, "completed");
    await seedForeignFact(d, 40_000);
    await seedHold(d, 30_000);
    expect(await effectiveCredit(d.sessionId)).toBe(0);
  });

  it("vbb2w-04 restrictive: a transaction-conflict hold is not reduced by the live refund", async () => {
    const d = await openSessionDeposit();
    await seedOwnRefund(d, 30_000, "pending");
    await seedForeignFact(d, 40_000);
    await seedHold(d, 30_000, { reason: HOLD_TRANSACTION_CONFLICT_REASON });
    expect(await effectiveCredit(d.sessionId)).toBe(0);
  });

  it("vbb2w-05 restrictive: a hold of another kind (provider id) is not reduced by the live refund", async () => {
    const d = await openSessionDeposit();
    await seedOwnRefund(d, 30_000, "pending");
    await seedForeignFact(d, 40_000);
    await seedHold(d, 30_000, { kind: "provider" });
    expect(await effectiveCredit(d.sessionId)).toBe(0);
  });

  it("vbb2w-06 two open holds share the live refund once: holds 30k + 30k, live 30k, no fact: DP - 30k - (60k - 30k) = 40k", async () => {
    const d = await openSessionDeposit();
    await seedOwnRefund(d, 30_000, "pending");
    await seedHold(d, 30_000);
    await seedHold(d, 30_000, { id: `${d.providerRef}:top-up` });
    expect(await effectiveCredit(d.sessionId)).toBe(DP - 30_000 - 30_000);
  });

  it("vbb2w-07 restrictive: R1 30k approved already echoed by a provider fact 30k is no part of the hold; R2 30k live, hold 70k: credit 0 (DP - 60k - 40k)", async () => {
    const d = await openSessionDeposit();
    const x = `rf_${randomUUID()}`;
    await seedOwnRefund(d, 30_000, "approved", null, x);
    await seedForeignFact(d, 30_000, x);
    await seedOwnRefund(d, 30_000, "pending");
    await seedHold(d, 70_000);
    expect(await effectiveCredit(d.sessionId)).toBe(0);
  });
});
