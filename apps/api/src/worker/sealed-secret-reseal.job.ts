// Re-seal of `sealSecret` columns that have no key version column (bead
// legend-tetyr): MFA secrets, identity values, NPWP, bank accounts, table, bill
// split, order, reservation, voucher and receipt tokens, push subscriptions
// (the registry below is the full list), plus the ChatGPT connection tokens and
// pending device codes (SEALED_SERVICE_SWEEPS, see below). Other sealed data is
// NOT covered here:
//   - integration credentials and AI provider keys: rotate-data-key (they carry
//     a version column);
//   - HRIS and payroll: hris-pii-reseal.job.ts (piiKeyVersion).
// An old data key version may retire only when every one of those is moved too
// AND the report here shows `aborted` false, `failedTenants` 0, every `failed`
// 0 and every `remaining` 0 INCLUDING `frozen`: frozen rows are still read
// live, so retiring the key would lose them (see below).
//
// Stale = the envelope's version byte (lib/secrets.ts) is below the active
// version. The SQL filter reads that byte from the column itself, so no
// per-column version column is needed. Each row is opened under its own
// version and sealed under the active one with the SAME AAD the writer uses,
// then written back only if the value is still the one that was read
// (compare-and-set). `bank_accounts.account_number_key_version` is NOT the
// envelope version: it is a label inside that column's AAD, so it stays as is.
//
// Resumable: work is cut into batches of 200 ordered by id, each batch one
// transaction that selects `FOR UPDATE SKIP LOCKED`. The id cursor of the pass
// in flight lives in `sealed_secret_reseal_state` (one row per table, column
// and scope), written in the same transaction as the batch, so a killed run
// resumes after the last committed batch. A finished pass resets the cursor,
// so the next run starts at the top and retries rows that failed or were
// locked. A row that will not open or write is counted failed (its own
// savepoint) and does not stop the column. Nothing is logged but counts, table
// and column names and tenant ids: never a sealed or opened value.
//
// JSON snapshots (legend-ra1k0): the voucher code sealed inside
// `promo_command_idempotency.response` (`promo-voucher-idem:` and
// `apology-voucher-idem:` AAD) is moved by SEALED_JSON_SECRETS, per tenant. It
// has no state row: stale rows are found from the version byte, so a killed
// run just starts over what is still stale (the key cursor lives in one run
// only). Only the sealed value changes (jsonb_set + compare-and-set); the
// fingerprint and the rest of the response stay, so a replay after rotation
// returns the same code. Leftovers count in `remaining` under
// `promo_command_idempotency.response` and block key retirement like any column.
// A caller that passes a non-empty `columns` (tests only) skips this sweep
// unless it also passes `jsonSecrets`.
//
// Service sweeps (legend-rj284): a table whose rows follow a lease protocol
// owned by its service (ChatGPT connections) is re-sealed by a function in that
// service, called here once per tenant through SEALED_SERVICE_SWEEPS. The job
// never reads or writes those columns itself, but it still counts `remaining`
// with the same stale filter, in a separate transaction, so a sweep that throws
// leaves its rows in `remaining` and the tenant in `failedTenants`. Rows the
// service skipped this pass (`busy`) stay in `remaining`. Report keys are
// `<table>.<column>`. A non-empty `columns` (tests only) skips this sweep unless
// the caller also passes `serviceSweeps`. An aborted run leaves unreached entries
// out of the report: a key retirement decision must also require
// `aborted === false`. The queue job aborts the run itself shortly before its
// 2 hour expiry (and when pg-boss aborts the job signal), so a long run never
// overlaps the next one; it then fails the job and the next run resumes.
//
// Some rows are frozen by the database (POS-04 triggers refuse any change to a
// completed or voided order and to its tenders; the app login has no UPDATE on
// apology_vouchers at all). The normal pass never touches them. A second,
// frozen pass (state column `<column>#frozen`) moves them through the one
// database function `app.reseal_frozen_sealed`, called on `resealDatabase`: the
// pool of the dedicated login `legend_reseal_<16 hex>` (RESEAL_DATABASE_URL),
// which inherits the narrow `legend_sealed_reseal` group. There is no SET ROLE
// and no other login can reach the group. The function rewrites only that
// sealed column, compare-and-set, never to a lower version. The job opens the
// new envelope with the same AAD and compares the plaintext before it sends it.
// A row that fails is counted `failed`; the rest still run. The function answers
// 1 = moved, 0 = compare-and-set lost or row gone, -1 = row locked by someone
// else (skipped at once): 0 and -1 are neither `failed` nor `resealed`, and the
// next run takes the row. Without `resealDatabase` the frozen pass is skipped
// (one warn line per run, not a failure). Frozen rows stay in `remaining` (and
// `frozen`) until moved, so they cannot pass as done.

import { sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  uuidToUlid,
  type ScopedTenantContext,
  type TenantId,
} from "@starter/shared/core";
import {
  establishScopedTenantContext,
  establishTenantContext,
} from "@starter/shared/core/server";
import { db } from "../db/index.ts";
import type * as schema from "../db/schema/index.ts";
import { withTenant } from "../db/tenant.ts";
import {
  currentSealVersion,
  openSecret,
  sealSecret,
  sealedVersion,
} from "../lib/secrets.ts";
import { resealChatgptConnectionAny } from "../services/ai-chatgpt.service.ts";
import { listAllTenantIds } from "./hris-pii-reseal.job.ts";

type Database = NodePgDatabase<typeof schema>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Log = Pick<Console, "error" | "info"> & Partial<Pick<Console, "warn">>;
/** Pool of the reseal login: it only needs to run one statement. */
type ResealDatabase = Pick<Database, "execute">;

export const SEALED_SECRET_RESEAL_QUEUE = "sealed-secret-reseal";
export const SEALED_SECRET_RESEAL_BATCH = 200;
/** Weekly, Sunday 03:30 Asia/Jakarta (after the 03:15 data key rotation). */
export const SEALED_SECRET_RESEAL_CRON = "30 3 * * 0";
export const SEALED_SECRET_RESEAL_TZ = "Asia/Jakarta";
const SEALED_SECRET_RESEAL_EXPIRE_SECONDS = 2 * 60 * 60;
/**
 * The run aborts this long before the queue expiry, so it stops between
 * batches before pg-boss fails the job and a second run can start beside it.
 */
const SEALED_SECRET_RESEAL_ABORT_MARGIN_SECONDS = 5 * 60;
const GLOBAL_SCOPE = "global";

/** What a registry AAD builder sees of one row. */
type SealedRow = {
  /** Row id as the writer knows it (ULID for ulid-in-uuid ids). */
  id: string;
  /** Tenant id; "" for global tables. */
  tenantId: string;
  /** Extra columns named in `extra`, as text, in that order. */
  extra: string[];
};

export type SealedSecretColumn = {
  /** SQL table and column names (static identifiers). */
  table: string;
  column: string;
  /** `tenant`: filtered by tenant_id under RLS; `global`: no tenant. */
  scope: "tenant" | "global";
  /** `text` holds the base64 envelope; `bytea` holds its decoded bytes. */
  encoding: "text" | "bytea";
  /** The id column is a ULID stored as uuid; the AAD uses the ULID text. */
  idIsUlid?: boolean;
  /** Extra columns the AAD needs (selected as text). */
  extra?: readonly string[];
  /** Static SQL on alias `t`: only these rows are in scope. */
  where?: string;
  /** Static SQL on alias `t`: rows the database refuses to change. */
  frozenWhere?: string;
  /**
   * A label column the writer keeps beside the ciphertext. The compare-and-set
   * UPDATE sets it in the same statement. It is only a label: the stale filter
   * still reads the envelope byte, never this column.
   */
  versionLabel?: { column: string; value(active: number): string };
  /** AADs the writers use; the first one that opens the value is reused. */
  aad(row: SealedRow): string[];
};

const ORDER_FINAL = "t.status IN ('completed', 'voided')";

/**
 * Every sealed column this job moves. Each AAD is copied from the writer named
 * in the comment. Left out on purpose (not here): HRIS and payroll sealed
 * values (piiKeyVersion, hris-pii-reseal.job.ts), integration credentials and
 * AI provider keys (rotate-data-key). The ChatGPT connection tokens are not
 * here either: they are moved by SEALED_SERVICE_SWEEPS (lease protocol).
 */
export const SEALED_SECRET_COLUMNS: readonly SealedSecretColumn[] = [
  {
    // identity-mfa.service.ts aad()
    table: "mfa_factors",
    column: "secret_encrypted",
    scope: "global",
    encoding: "text",
    extra: ["user_id"],
    aad: (r) => [`mfa-factor:${r.id}:${(r.extra[0] ?? "").toLowerCase()}`],
  },
  {
    // auth.ts, identity-account, identity-wa-inbound, identity-email-login,
    // platform-admin-provision: `user_identity:<type>:<value_hash>`
    table: "user_identities",
    column: "value_encrypted",
    scope: "global",
    encoding: "text",
    extra: ["type", "value_hash"],
    where: "t.type IN ('whatsapp', 'email')",
    aad: (r) => [`user_identity:${r.extra[0]}:${r.extra[1]}`],
  },
  {
    // identity-email-login / identity-invitation challengeEmailAad()
    table: "login_challenges",
    column: "email_encrypted",
    scope: "global",
    encoding: "text",
    aad: (r) => [`login_challenge:email:${r.id}`],
  },
  {
    // org.service.ts npwpColumns()
    table: "legal_entities",
    column: "npwp_encrypted",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`legal_entity:${r.tenantId}`],
  },
  {
    // profit-share-registry.service.ts sealedNpwp()
    table: "shareholders",
    column: "npwp_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`shareholder:${r.tenantId}:${r.id}:npwp`],
  },
  {
    // profit-share-registry.service.ts sealedPayout()
    table: "shareholders",
    column: "payout_account_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`shareholder:${r.tenantId}:${r.id}:payout_account`],
  },
  {
    // accounting-bank-accounts.service.ts; the `k<n>` in the AAD is the
    // column's own account_number_key_version, which stays unchanged.
    table: "bank_accounts",
    column: "account_number_encrypted",
    scope: "tenant",
    encoding: "bytea",
    extra: ["account_number_key_version"],
    aad: (r) => [
      `bank:bank_accounts:${r.tenantId.toLowerCase()}:${r.id.toLowerCase()}:account_number:k${r.extra[0]}`,
    ],
  },
  {
    // floor.service.ts qrSealAad()
    table: "tables",
    column: "qr_token_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`table-qr:${r.tenantId}:${r.id}`],
  },
  {
    // table-session.service.ts sessionSealAad()
    table: "table_sessions",
    column: "session_token_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`table-session:${r.tenantId}:${r.id}`],
  },
  {
    // bill-split.service.ts claimAad()
    table: "bill_splits",
    column: "claim_token_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`bill-split-claim:${r.tenantId}:${r.id}`],
  },
  {
    // qr-order-payment.ts linkSealAad() and facility-breakfast.service.ts
    // linkSealAad(): both write this column, so both AADs are tried.
    table: "orders",
    column: "payment_link_token_sealed",
    scope: "tenant",
    encoding: "text",
    idIsUlid: true,
    frozenWhere: ORDER_FINAL,
    aad: (r) => [
      `qr-order-payment-link:${r.tenantId}:${r.id}`,
      `facility-breakfast-payment-link:${r.tenantId}:${r.id}`,
    ],
  },
  {
    // table-claim.service.ts orderClaimAad()
    table: "orders",
    column: "claim_token_sealed",
    scope: "tenant",
    encoding: "text",
    idIsUlid: true,
    frozenWhere: ORDER_FINAL,
    aad: (r) => [`order-claim:${r.tenantId}:${r.id}`],
  },
  {
    // reservation-booking.ts linkAad(), shared with reservation-deposit-resend.ts
    table: "reservations",
    column: "deposit_link_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`reservation-deposit:${r.tenantId}:${r.id}`],
  },
  {
    // apology-voucher.service.ts sealAad(tenant, voucher id). Frozen: migration
    // 0212 revokes UPDATE on this table from the app login (append-only, the
    // voucher is money-adjacent), so only the frozen pass rewrites it, through
    // app.reseal_frozen_sealed (this column only, same plaintext).
    table: "apology_vouchers",
    column: "code_sealed",
    scope: "tenant",
    encoding: "text",
    extra: ["voucher_id"],
    frozenWhere: "true",
    aad: (r) => [`apology-voucher:${r.tenantId}:${r.extra[0]}`],
  },
  {
    // pos-receipt-delivery.service.ts, bound to the receipt id
    table: "pos_receipt_deliveries",
    column: "destination_sealed",
    scope: "tenant",
    encoding: "text",
    extra: ["receipt_id"],
    aad: (r) => [`pos_receipt_delivery:${r.tenantId}:${r.extra[0]}`],
  },
  {
    // pos-order-payment.ts linkSealAad(tenant, tender id)
    table: "pos_order_tenders",
    column: "payment_link_token_sealed",
    scope: "tenant",
    encoding: "text",
    frozenWhere:
      "EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = t.tenant_id AND o.id = t.order_id AND o.status IN ('completed', 'voided'))",
    aad: (r) => [`pos-order-payment-link:${r.tenantId}:${r.id}`],
  },
  {
    // qr-order-payment.ts chargeLinkSealAad(), order-recovery-charge-payment.ts
    table: "order_issue_charges",
    column: "payment_link_token_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`order-issue-charge-link:${r.tenantId}:${r.id}`],
  },
  {
    // wfc-sale.service.ts wfcLinkSealAad()
    table: "wfc_seat_reservations",
    column: "payment_link_token_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`wfc-payment-link:${r.tenantId}:${r.id}`],
  },
  {
    // wfc-membership.service.ts wfcMembershipLinkSealAad()
    table: "wfc_memberships",
    column: "payment_link_token_sealed",
    scope: "tenant",
    encoding: "text",
    aad: (r) => [`wfc-membership-link:${r.tenantId}:${r.id}`],
  },
  {
    // lib/push-subscription.ts associatedData(); `key_version` (`v<byte>`) is a
    // label the subscribe upsert writes, so it moves with the ciphertext.
    table: "push_subscriptions",
    column: "subscription_ciphertext",
    scope: "tenant",
    encoding: "text",
    extra: ["user_id"],
    versionLabel: { column: "key_version", value: (v) => `v${v}` },
    aad: (r) => [`push-subscription:${r.tenantId}:${r.extra[0]}`],
  },
];

/**
 * A sealed value stored INSIDE a JSON response snapshot (legend-ra1k0, SO 957
 * P2-1). `promo_command_idempotency.response` replays a voucher issue with the
 * same code, so its sealed code must follow every key rotation: a replay after
 * the old key left the ring would otherwise fail in `openSecret`. Rows have no
 * `id`; they are addressed by (tenant_id, key). The sweep rewrites only the
 * value at `path` (jsonb_set): fingerprint, operation and the rest of the
 * response stay as they were.
 */
export type SealedJsonSecret = {
  table: "promo_command_idempotency";
  column: "response";
  /** `operation` value of the rows that carry this secret. */
  operation: string;
  /** Static SQL on alias `t`: narrows the rows further. */
  where?: string;
  /** Path of the sealed string inside the JSON document. */
  path: readonly string[];
  /** AAD the writer uses (same builder as the issue/replay code). */
  aad(tenantId: string, key: string): string;
};

export const SEALED_JSON_SECRETS: readonly SealedJsonSecret[] = [
  {
    // crm-promo.service.ts: `{ voucher, code: sealSecret(code, aad) }`
    table: "promo_command_idempotency",
    column: "response",
    operation: "voucher.issue",
    path: ["code"],
    aad: (tenantId, key) => `promo-voucher-idem:${tenantId}:${key}`,
  },
  {
    // apology-voucher.service.ts: `{ kind: "issued", voucher: { code: sealed } }`
    table: "promo_command_idempotency",
    column: "response",
    operation: "apology_voucher.issue",
    where: "t.response ->> 'kind' = 'issued'",
    path: ["voucher", "code"],
    aad: (tenantId, key) => `apology-voucher-idem:${tenantId}:${key}`,
  },
];

/**
 * A table re-sealed by a function in the service that owns its lease protocol
 * (legend-rj284). One row set per tenant, no cursor, no state row.
 */
export type SealedServiceSweep = {
  /** Static identifier. */
  table: string;
  /** Sealed text columns, tenant scope. */
  columns: readonly string[];
  /**
   * One tenant, inside `withTenant(jobContext)`. Never throws for one bad row
   * and never logs values. `busy` = skipped this pass (still stale).
   */
  reseal(
    tx: Transaction,
    tenantId: string,
    active: number,
  ): Promise<
    Record<string, { resealed: number; failed: number; busy: number }>
  >;
};

/** Filled by the service that owns the lease protocol (ChatGPT connections). */
export const SEALED_SERVICE_SWEEPS: readonly SealedServiceSweep[] = [
  {
    // ai-chatgpt.service.ts resealChatgptConnectionAny(): one CAS UPDATE per
    // tenant moves both columns, skipping rows under a live operation lease.
    table: "ai_chatgpt_connections",
    columns: ["tokens_encrypted", "pending_encrypted"],
    // `tenantId` is a uuid from listAllTenantIds, so the brand cast is safe.
    reseal: (tx, tenantId, active) =>
      resealChatgptConnectionAny(tx, tenantId as TenantId, active),
  },
];

export type SealedSecretColumnReport = {
  resealed: number;
  failed: number;
  /** Rows still below the active version after the run (frozen included). */
  remaining: number;
  /** Part of `remaining` in the frozen set (moved by the frozen pass). */
  frozen: number;
  /** Service sweeps only: rows skipped this pass (still in `remaining`). */
  busy?: number;
};

export type SealedSecretResealResult = {
  activeVersion: number;
  /** Keyed by `<table>.<column>`, summed over all scopes. */
  tables: Record<string, SealedSecretColumnReport>;
  /** Tenants whose pass threw (database error); the others still ran. */
  failedTenants: number;
  /** True when the abort signal stopped the run before it was done. */
  aborted: boolean;
};

export type SealedSecretResealOptions = {
  database?: Database;
  log?: Pick<Console, "error"> & Partial<Pick<Console, "warn">>;
  /**
   * Pool of the reseal login (`legend_reseal_<16 hex>`), the only caller of
   * `app.reseal_frozen_sealed`. Absent: the frozen pass is skipped with one warn
   * line, `remaining` still counts the frozen rows.
   */
  resealDatabase?: ResealDatabase;
  batchSize?: number;
  /** Version to move rows to; defaults to the ring's active version. */
  activeKeyVersion?: number;
  /** Count only: no row is changed and no state is written. */
  reportOnly?: boolean;
  /** Stops the run cleanly between batches. */
  signal?: AbortSignal;
  /** Called after each committed batch (test hook). */
  afterBatch?: (batch: {
    table: string;
    column: string;
    scope: string;
    count: number;
  }) => void | Promise<void>;
  /** Test hook; defaults to every tenant, whatever its status. */
  listTenantIds?: () => Promise<string[]>;
  /** Test hook; defaults to the whole registry. */
  columns?: readonly SealedSecretColumn[];
  /**
   * JSON-snapshot secrets to sweep. Defaults to `SEALED_JSON_SECRETS`, or to
   * none when a non-empty `columns` narrows the run (column-only tests stay
   * isolated).
   */
  jsonSecrets?: readonly SealedJsonSecret[];
  /**
   * Service sweeps to run. Defaults to `SEALED_SERVICE_SWEEPS`, or to none when
   * a non-empty `columns` narrows the run (column-only tests stay isolated).
   */
  serviceSweeps?: readonly SealedServiceSweep[];
};

const keyOf = (c: SealedSecretColumn) => `${c.table}.${c.column}`;

function jobContext(tenantId: string): ScopedTenantContext {
  return establishScopedTenantContext(
    establishTenantContext({ tenantId, brandId: null, source: "job" }),
    { kind: "tenant" },
  );
}

/** `public."<table>"` from the static registry. */
const tableSql = (c: SealedSecretColumn): SQL =>
  sql`${sql.identifier("public")}.${sql.identifier(c.table)}`;

/** Version byte of the stored envelope is below `active`. */
function staleSql(c: SealedSecretColumn, active: number): SQL {
  const col = sql.identifier(c.column);
  return c.encoding === "bytea"
    ? sql`(length(t.${col}) > 0 AND get_byte(t.${col}, 0) < ${active})`
    : sql`(CASE WHEN t.${col} ~ '^[A-Za-z0-9+/]{4}' THEN get_byte(decode(substring(t.${col} from 1 for 4), 'base64'), 0) END < ${active})`;
}

/** Tenant, scope and `where` filters shared by every query on a column. */
function scopeSql(c: SealedSecretColumn, scope: string): SQL {
  const parts: SQL[] = [sql`true`];
  if (c.scope === "tenant") parts.push(sql`t.tenant_id = ${scope}::uuid`);
  if (c.where) parts.push(sql.raw(`(${c.where})`));
  return sql.join(parts, sql` AND `);
}

type ResultRows = { rows: Record<string, unknown>[]; rowCount: number | null };

async function countRows(
  tx: Transaction,
  c: SealedSecretColumn,
  scope: string,
  active: number,
  frozenOnly: boolean,
): Promise<number> {
  const frozen =
    frozenOnly && c.frozenWhere
      ? sql.raw(` AND (${c.frozenWhere})`)
      : frozenOnly
        ? sql` AND false`
        : sql``;
  const result = (await tx.execute(
    sql`SELECT count(*)::int AS n FROM ${tableSql(c)} t WHERE ${scopeSql(c, scope)} AND ${staleSql(c, active)}${frozen}`,
  )) as unknown as ResultRows;
  return Number(result.rows[0]?.n ?? 0);
}

type PassState = { lastId: string | null; failed: number };

/** Cursor row of the frozen pass of a column. */
const frozenStateColumn = (c: SealedSecretColumn): string =>
  `${c.column}#frozen`;

async function loadState(
  tx: Transaction,
  c: SealedSecretColumn,
  scope: string,
  active: number,
  stateColumn: string = c.column,
): Promise<PassState> {
  const result = (await tx.execute(
    sql`SELECT last_id::text AS last_id, key_version, failed_count FROM sealed_secret_reseal_state WHERE table_name = ${c.table} AND column_name = ${stateColumn} AND scope_key = ${scope}`,
  )) as unknown as ResultRows;
  const row = result.rows[0];
  // A cursor from another key version belongs to a finished pass.
  if (!row || row.last_id === null || Number(row.key_version) !== active)
    return { lastId: null, failed: 0 };
  return { lastId: String(row.last_id), failed: Number(row.failed_count) };
}

async function saveState(
  tx: Transaction,
  c: SealedSecretColumn,
  scope: string,
  active: number,
  state: PassState,
  resealedNow: number,
  stateColumn: string = c.column,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO sealed_secret_reseal_state
      (table_name, column_name, scope_key, last_id, key_version, resealed_count, failed_count, updated_at)
    VALUES (${c.table}, ${stateColumn}, ${scope}, ${state.lastId}::uuid, ${active}, ${resealedNow}, ${state.failed}, now())
    ON CONFLICT (table_name, column_name, scope_key) DO UPDATE SET
      last_id = EXCLUDED.last_id,
      key_version = EXCLUDED.key_version,
      resealed_count = sealed_secret_reseal_state.resealed_count + EXCLUDED.resealed_count,
      failed_count = EXCLUDED.failed_count,
      updated_at = now()
  `);
}

/** Opens under the first AAD that authenticates and seals under the active key. */
function resealValue(sealed: string, aads: string[], verify = false): string {
  let lastError: unknown;
  for (const aad of aads) {
    let plaintext: string;
    try {
      plaintext = openSecret(sealed, aad);
    } catch (error) {
      lastError = error;
      continue;
    }
    const next = sealSecret(plaintext, aad);
    // Frozen rows cannot be corrected by the app afterwards: prove the new
    // envelope opens to the very same plaintext under the same AAD first.
    if (verify && openSecret(next, aad) !== plaintext)
      throw new Error("Re-sealed value does not match");
    return next;
  }
  throw lastError instanceof Error ? lastError : new Error("Cannot open");
}

/**
 * One batch: lock stale rows after the cursor, re-seal each in its own
 * savepoint, move the cursor. Returns the rows handled (0 = pass finished).
 */
async function resealBatch(
  tx: Transaction,
  c: SealedSecretColumn,
  scope: string,
  active: number,
  batchSize: number,
  state: PassState,
): Promise<{ handled: number; resealed: number }> {
  const col = sql.identifier(c.column);
  const sealedExpr =
    c.encoding === "bytea"
      ? sql`replace(encode(t.${col}, 'base64'), E'\\n', '')`
      : sql`t.${col}`;
  const extras = (c.extra ?? []).map(
    (name, i) =>
      sql`, t.${sql.identifier(name)}::text AS ${sql.identifier(`x${i}`)}`,
  );
  const cursor =
    state.lastId === null ? sql`` : sql` AND t.id > ${state.lastId}::uuid`;
  const frozen = c.frozenWhere ? sql.raw(` AND NOT (${c.frozenWhere})`) : sql``;
  const result = (await tx.execute(
    sql`SELECT t.id::text AS id, ${sealedExpr} AS sealed${sql.join(extras, sql``)} FROM ${tableSql(c)} t WHERE ${scopeSql(c, scope)} AND ${staleSql(c, active)}${frozen}${cursor} ORDER BY t.id LIMIT ${batchSize} FOR UPDATE OF t SKIP LOCKED`,
  )) as unknown as ResultRows;

  let resealed = 0;
  for (const row of result.rows) {
    const uuid = String(row.id);
    const sealed = String(row.sealed);
    state.lastId = uuid;
    try {
      // The SQL filter already narrowed to stale rows; check the byte again so
      // a row never moves down or sideways.
      if (sealedVersion(sealed) >= active) continue;
      const sealedRow: SealedRow = {
        id: c.idIsUlid ? uuidToUlid(uuid) : uuid,
        tenantId: c.scope === "tenant" ? scope : "",
        extra: (c.extra ?? []).map((_, i) => String(row[`x${i}`])),
      };
      const next = resealValue(sealed, c.aad(sealedRow));
      const where =
        c.scope === "tenant"
          ? sql`t.tenant_id = ${scope}::uuid AND t.id = ${uuid}::uuid`
          : sql`t.id = ${uuid}::uuid`;
      const bytea = c.encoding === "bytea";
      // The label moves in the same statement; the compare-and-set stays on the
      // ciphertext only.
      const label = c.versionLabel
        ? sql`, ${sql.identifier(c.versionLabel.column)} = ${c.versionLabel.value(active)}`
        : sql``;
      const updated = await tx.transaction(
        async (savepoint) =>
          (await savepoint.execute(
            bytea
              ? sql`UPDATE ${tableSql(c)} t SET ${col} = decode(${next}, 'base64')${label} WHERE ${where} AND t.${col} = decode(${sealed}, 'base64')`
              : sql`UPDATE ${tableSql(c)} t SET ${col} = ${next}${label} WHERE ${where} AND t.${col} = ${sealed}`,
          )) as unknown as ResultRows,
      );
      // 0 rows: the value changed under us (compare-and-set); the next pass
      // sees it again, it is neither resealed nor failed.
      if ((updated.rowCount ?? 0) > 0) resealed += 1;
    } catch {
      state.failed += 1;
    }
  }
  return { handled: result.rows.length, resealed };
}

/**
 * One batch of the frozen pass: stale frozen rows after the cursor (no row
 * lock here; the database function locks the row with SKIP LOCKED and does the
 * compare-and-set), each moved by `app.reseal_frozen_sealed` on `resealDatabase`
 * (its own login, its own connection, no SET ROLE).
 */
async function resealFrozenBatch(
  tx: Transaction,
  resealDatabase: ResealDatabase,
  c: SealedSecretColumn,
  scope: string,
  active: number,
  batchSize: number,
  state: PassState,
): Promise<{ handled: number; resealed: number }> {
  const col = sql.identifier(c.column);
  const extras = (c.extra ?? []).map(
    (name, i) =>
      sql`, t.${sql.identifier(name)}::text AS ${sql.identifier(`x${i}`)}`,
  );
  const cursor =
    state.lastId === null ? sql`` : sql` AND t.id > ${state.lastId}::uuid`;
  const result = (await tx.execute(
    sql`SELECT t.id::text AS id, t.${col} AS sealed${sql.join(extras, sql``)} FROM ${tableSql(c)} t WHERE ${scopeSql(c, scope)} AND ${staleSql(c, active)} AND (${sql.raw(c.frozenWhere ?? "false")})${cursor} ORDER BY t.id LIMIT ${batchSize}`,
  )) as unknown as ResultRows;

  let resealed = 0;
  for (const row of result.rows) {
    const uuid = String(row.id);
    const sealed = String(row.sealed);
    state.lastId = uuid;
    try {
      // The database function only handles tenant text columns.
      if (c.scope !== "tenant" || c.encoding !== "text" || c.versionLabel)
        throw new Error("Frozen column not supported");
      if (sealedVersion(sealed) >= active) continue;
      const sealedRow: SealedRow = {
        id: c.idIsUlid ? uuidToUlid(uuid) : uuid,
        tenantId: scope,
        extra: (c.extra ?? []).map((_, i) => String(row[`x${i}`])),
      };
      const next = resealValue(sealed, c.aad(sealedRow), true);
      const out = (await resealDatabase.execute(
        sql`SELECT app.reseal_frozen_sealed(${c.table}::text, ${c.column}::text, ${scope}::uuid, ${uuid}::uuid, ${sealed}::text, ${next}::text) AS n`,
      )) as unknown as ResultRows;
      const updated = Number(out.rows[0]?.n ?? 0);
      // 0: the value changed under us (compare-and-set); -1: the row is locked
      // by someone else. Neither is a failure; the next pass sees the row again.
      if (updated > 0) resealed += 1;
    } catch {
      state.failed += 1;
    }
  }
  return { handled: result.rows.length, resealed };
}

type ScopeRun = SealedSecretColumnReport;

/** One column in one scope: batches until a pass finishes, then the counts. */
async function runScope(
  database: Database,
  c: SealedSecretColumn,
  scope: string,
  active: number,
  batchSize: number,
  options: SealedSecretResealOptions,
  result: { aborted: boolean },
  skipped: { warn(): void },
): Promise<ScopeRun> {
  const inScope = <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
    c.scope === "tenant"
      ? withTenant(database, jobContext(scope), run)
      : database.transaction(run);
  let resealedTotal = 0;
  let failedTotal = 0;
  const { resealDatabase } = options;

  // The normal pass skips frozen rows (and a fully frozen column, where even
  // SELECT ... FOR UPDATE would need the UPDATE privilege the login lacks);
  // the frozen pass moves those through the database function.
  const runPass = async (frozenPass: boolean): Promise<void> => {
    const stateColumn = frozenPass ? frozenStateColumn(c) : c.column;
    const state = await inScope((tx) =>
      loadState(tx, c, scope, active, stateColumn),
    );
    for (;;) {
      if (options.signal?.aborted) {
        result.aborted = true;
        break;
      }
      const batch = await inScope(async (tx) => {
        const outcome = await (resealDatabase && frozenPass
          ? resealFrozenBatch(
              tx,
              resealDatabase,
              c,
              scope,
              active,
              batchSize,
              state,
            )
          : resealBatch(tx, c, scope, active, batchSize, state));
        if (outcome.handled === 0) state.lastId = null;
        await saveState(
          tx,
          c,
          scope,
          active,
          state,
          outcome.resealed,
          stateColumn,
        );
        return outcome;
      });
      resealedTotal += batch.resealed;
      if (batch.handled === 0) break;
      await options.afterBatch?.({
        table: c.table,
        column: c.column,
        scope,
        count: batch.resealed,
      });
    }
    failedTotal += state.failed;
  };

  if (!options.reportOnly) {
    if (c.frozenWhere !== "true") await runPass(false);
    if (c.frozenWhere && !result.aborted) {
      if (resealDatabase) await runPass(true);
      else skipped.warn();
    }
  }

  // Counted without SKIP LOCKED: a row locked by someone else still counts.
  const remaining = await inScope((tx) =>
    countRows(tx, c, scope, active, false),
  );
  const frozen = await inScope((tx) => countRows(tx, c, scope, active, true));
  return { resealed: resealedTotal, failed: failedTotal, remaining, frozen };
}

const jsonPathSql = (j: SealedJsonSecret): SQL =>
  sql`${`{${j.path.join(",")}}`}::text[]`;

/** Sealed string at `path`; NULL when the row has none (never stale). */
const jsonValueSql = (j: SealedJsonSecret): SQL =>
  sql`(t.${sql.identifier(j.column)} #>> ${jsonPathSql(j)})`;

function jsonScopeSql(j: SealedJsonSecret, scope: string): SQL {
  const parts: SQL[] = [
    sql`t.tenant_id = ${scope}::uuid`,
    sql`t.operation = ${j.operation}`,
  ];
  if (j.where) parts.push(sql.raw(`(${j.where})`));
  return sql.join(parts, sql` AND `);
}

/** Version byte of the sealed string at `path` is below `active`. */
const jsonStaleSql = (j: SealedJsonSecret, active: number): SQL =>
  sql`(CASE WHEN ${jsonValueSql(j)} ~ '^[A-Za-z0-9+/]{4}' THEN get_byte(decode(substring(${jsonValueSql(j)} from 1 for 4), 'base64'), 0) END < ${active})`;

async function countJsonRows(
  tx: Transaction,
  j: SealedJsonSecret,
  scope: string,
  active: number,
): Promise<number> {
  const result = (await tx.execute(
    sql`SELECT count(*)::int AS n FROM ${sql.identifier("public")}.${sql.identifier(j.table)} t WHERE ${jsonScopeSql(j, scope)} AND ${jsonStaleSql(j, active)}`,
  )) as unknown as ResultRows;
  return Number(result.rows[0]?.n ?? 0);
}

/**
 * One batch of JSON snapshots: lock stale rows after the key cursor, re-seal
 * the value at `path` under the row's own AAD, write it back with a
 * compare-and-set on that value. Only `path` changes (jsonb_set); the
 * fingerprint and the rest of the response are untouched.
 */
async function resealJsonBatch(
  tx: Transaction,
  j: SealedJsonSecret,
  scope: string,
  active: number,
  batchSize: number,
  cursor: { lastKey: string | null; failed: number },
): Promise<{ handled: number; resealed: number }> {
  const after =
    cursor.lastKey === null ? sql`` : sql` AND t.key > ${cursor.lastKey}`;
  const result = (await tx.execute(
    sql`SELECT t.key AS key, ${jsonValueSql(j)} AS sealed FROM ${sql.identifier("public")}.${sql.identifier(j.table)} t WHERE ${jsonScopeSql(j, scope)} AND ${jsonStaleSql(j, active)}${after} ORDER BY t.key LIMIT ${batchSize} FOR UPDATE OF t SKIP LOCKED`,
  )) as unknown as ResultRows;

  let resealed = 0;
  for (const row of result.rows) {
    const key = String(row.key);
    const sealed = String(row.sealed);
    cursor.lastKey = key;
    try {
      if (sealedVersion(sealed) >= active) continue;
      const next = resealValue(sealed, [j.aad(scope, key)]);
      const updated = await tx.transaction(
        async (savepoint) =>
          (await savepoint.execute(
            sql`UPDATE ${sql.identifier("public")}.${sql.identifier(j.table)} t SET ${sql.identifier(j.column)} = jsonb_set(t.${sql.identifier(j.column)}, ${jsonPathSql(j)}, to_jsonb(${next}::text), false) WHERE ${jsonScopeSql(j, scope)} AND t.key = ${key} AND ${jsonValueSql(j)} = ${sealed}`,
          )) as unknown as ResultRows,
      );
      // 0 rows: the value changed under us (compare-and-set); a later pass
      // sees it again, it is neither resealed nor failed.
      if ((updated.rowCount ?? 0) > 0) resealed += 1;
    } catch {
      cursor.failed += 1;
    }
  }
  return { handled: result.rows.length, resealed };
}

/**
 * One JSON secret in one tenant. Stale rows are found from the envelope
 * version byte, so a killed run simply starts again over what is still stale;
 * the key cursor only keeps a run from looping on rows it cannot open.
 */
async function runJsonScope(
  database: Database,
  j: SealedJsonSecret,
  scope: string,
  active: number,
  batchSize: number,
  options: SealedSecretResealOptions,
  result: { aborted: boolean },
): Promise<SealedSecretColumnReport> {
  const inScope = <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
    withTenant(database, jobContext(scope), run);
  let resealedTotal = 0;
  const cursor = { lastKey: null as string | null, failed: 0 };

  if (!options.reportOnly) {
    for (;;) {
      if (options.signal?.aborted) {
        result.aborted = true;
        break;
      }
      const batch = await inScope((tx) =>
        resealJsonBatch(tx, j, scope, active, batchSize, cursor),
      );
      resealedTotal += batch.resealed;
      if (batch.handled === 0) break;
      await options.afterBatch?.({
        table: j.table,
        column: j.column,
        scope,
        count: batch.resealed,
      });
    }
  }
  const remaining = await inScope((tx) => countJsonRows(tx, j, scope, active));
  return {
    resealed: resealedTotal,
    failed: cursor.failed,
    remaining,
    frozen: 0,
  };
}

/** Re-seal (or, with `reportOnly`, count) every stale row of every registry column. */
export async function runSealedSecretReseal(
  options: SealedSecretResealOptions = {},
): Promise<SealedSecretResealResult> {
  const database = options.database ?? db;
  const log = options.log ?? console;
  const batchSize = options.batchSize ?? SEALED_SECRET_RESEAL_BATCH;
  const active = options.activeKeyVersion ?? currentSealVersion();
  if (!Number.isInteger(batchSize) || batchSize < 1)
    throw new RangeError("batchSize must be a positive integer");
  const columns = options.columns ?? SEALED_SECRET_COLUMNS;
  const jsonSecrets =
    options.jsonSecrets ??
    (options.columns && options.columns.length > 0 ? [] : SEALED_JSON_SECRETS);
  const serviceSweeps =
    options.serviceSweeps ??
    (options.columns && options.columns.length > 0
      ? []
      : SEALED_SERVICE_SWEEPS);

  // A listing failure is not tenant-specific: fail the job so pg-boss retries.
  const tenantIds =
    columns.some((c) => c.scope === "tenant") ||
    jsonSecrets.length > 0 ||
    serviceSweeps.length > 0
      ? await (options.listTenantIds ?? (() => listAllTenantIds(database)))()
      : [];
  const result: SealedSecretResealResult = {
    activeVersion: active,
    tables: {},
    failedTenants: 0,
    aborted: false,
  };
  for (const c of columns)
    result.tables[keyOf(c)] = {
      resealed: 0,
      failed: 0,
      remaining: 0,
      frozen: 0,
    };
  const failedTenants = new Set<string>();
  // One warn line per run, however many columns and tenants skip the frozen pass.
  let warnedSkip = false;
  const skipped = {
    warn() {
      if (warnedSkip) return;
      warnedSkip = true;
      log.warn?.(
        "Sealed secret re-seal: frozen pass skipped, no reseal login configured (set RESEAL_DATABASE_URL); frozen rows stay in remaining",
      );
    },
  };

  for (const c of columns) {
    const total = result.tables[keyOf(c)];
    if (!total) continue;
    const scopes = c.scope === "tenant" ? tenantIds : [GLOBAL_SCOPE];
    for (const scope of scopes) {
      if (result.aborted || options.signal?.aborted) {
        result.aborted = true;
        break;
      }
      try {
        const run = await runScope(
          database,
          c,
          scope,
          active,
          batchSize,
          options,
          result,
          skipped,
        );
        total.resealed += run.resealed;
        total.failed += run.failed;
        total.remaining += run.remaining;
        total.frozen += run.frozen;
      } catch {
        // Database error: this scope rolled back whole; the others still run.
        failedTenants.add(scope);
        total.failed += 1;
        log.error(
          `Sealed secret re-seal failed for ${keyOf(c)} scope ${scope} (details withheld)`,
        );
      }
    }
    if (result.aborted) break;
  }

  // JSON snapshots (legend-ra1k0): counted in `remaining`, so the key cannot
  // retire while a replayable voucher code is still on the old version.
  for (const j of jsonSecrets) {
    if (result.aborted) break;
    const key = `${j.table}.${j.column}`;
    const total = (result.tables[key] ??= {
      resealed: 0,
      failed: 0,
      remaining: 0,
      frozen: 0,
    });
    for (const scope of tenantIds) {
      if (result.aborted || options.signal?.aborted) {
        result.aborted = true;
        break;
      }
      try {
        const run = await runJsonScope(
          database,
          j,
          scope,
          active,
          batchSize,
          options,
          result,
        );
        total.resealed += run.resealed;
        total.failed += run.failed;
        total.remaining += run.remaining;
      } catch {
        failedTenants.add(scope);
        total.failed += 1;
        log.error(
          `Sealed secret re-seal failed for ${key} (${j.operation}) scope ${scope} (details withheld)`,
        );
      }
    }
  }
  // Service sweeps (legend-rj284): the service re-seals one tenant; the job
  // counts `remaining` itself in a SEPARATE transaction, so a sweep that throws
  // still leaves its stale rows in `remaining`.
  for (const s of serviceSweeps) {
    if (result.aborted) break;
    for (const column of s.columns)
      result.tables[`${s.table}.${column}`] ??= {
        resealed: 0,
        failed: 0,
        remaining: 0,
        frozen: 0,
        busy: 0,
      };
    for (const scope of tenantIds) {
      if (result.aborted || options.signal?.aborted) {
        result.aborted = true;
        break;
      }
      let sweepFailed = false;
      let outcome: Awaited<ReturnType<SealedServiceSweep["reseal"]>> = {};
      // reportOnly: the sweep is never called, only the count runs.
      if (!options.reportOnly) {
        try {
          outcome = await withTenant(database, jobContext(scope), (tx) =>
            s.reseal(tx, scope, active),
          );
        } catch {
          sweepFailed = true;
        }
      }
      for (const column of s.columns) {
        const total = result.tables[`${s.table}.${column}`];
        if (!total) continue;
        const done = outcome[column];
        if (done) {
          total.resealed += done.resealed;
          total.failed += done.failed;
          total.busy = (total.busy ?? 0) + done.busy;
        }
        try {
          const synthetic: SealedSecretColumn = {
            table: s.table,
            column,
            scope: "tenant",
            encoding: "text",
            aad: () => [],
          };
          total.remaining += await withTenant(
            database,
            jobContext(scope),
            (tx) => countRows(tx, synthetic, scope, active, false),
          );
        } catch {
          sweepFailed = true;
        }
      }
      if (sweepFailed) {
        failedTenants.add(scope);
        for (const column of s.columns) {
          const total = result.tables[`${s.table}.${column}`];
          if (total) total.failed += 1;
        }
        log.error(
          `Sealed secret re-seal failed for ${s.table} scope ${scope} (details withheld)`,
        );
      }
    }
  }
  result.failedTenants = failedTenants.size;
  return result;
}

/**
 * Rows still below the active version after a run, FROZEN ROWS INCLUDED (failed
 * and locked rows are inside `remaining` too). Retiring an old key version is
 * only safe at 0: frozen rows (completed-order tokens, apology voucher codes)
 * are still read with the old key.
 */
export function sealedSecretUnresolved(
  result: SealedSecretResealResult,
): number {
  let n = 0;
  for (const report of Object.values(result.tables)) n += report.remaining;
  return n;
}

/** Part of `sealedSecretUnresolved` that sits in the frozen set (moved by the frozen pass). */
export function sealedSecretFrozen(result: SealedSecretResealResult): number {
  let n = 0;
  for (const report of Object.values(result.tables)) n += report.frozen;
  return n;
}

type SealedSecretResealBoss = {
  createQueue(
    name: string,
    options?: { policy?: string; expireInSeconds?: number },
  ): Promise<void>;
  schedule(
    name: string,
    cron: string,
    data?: object | null,
    options?: { tz?: string },
  ): Promise<void>;
  work(
    name: string,
    handler: (jobs: { data: unknown; signal?: AbortSignal }[]) => Promise<void>,
  ): Promise<unknown>;
};

/**
 * Call after the boss has started. Weekly; `exclusive` keeps two runs apart.
 * A run with rows still stale (locked, failed, or a database error) fails the
 * job so pg-boss records it; a rerun only touches what is still stale.
 */
export async function registerSealedSecretResealJob(options: {
  boss: SealedSecretResealBoss;
  database?: Database;
  /** Pool of the reseal login; absent: the frozen pass is skipped (warn). */
  resealDatabase?: ResealDatabase;
  log?: Log;
  /** Test hook; defaults to every tenant. */
  listTenantIds?: () => Promise<string[]>;
}): Promise<void> {
  const { boss } = options;
  const log = options.log ?? console;
  await boss.createQueue(SEALED_SECRET_RESEAL_QUEUE, {
    policy: "exclusive",
    expireInSeconds: SEALED_SECRET_RESEAL_EXPIRE_SECONDS,
  });
  await boss.schedule(
    SEALED_SECRET_RESEAL_QUEUE,
    SEALED_SECRET_RESEAL_CRON,
    null,
    { tz: SEALED_SECRET_RESEAL_TZ },
  );
  await boss.work(SEALED_SECRET_RESEAL_QUEUE, async (jobs) => {
    // Stop before the queue expiry (and when pg-boss aborts the job), so the
    // next run never starts while this one is still going.
    const signals = [
      AbortSignal.timeout(
        (SEALED_SECRET_RESEAL_EXPIRE_SECONDS -
          SEALED_SECRET_RESEAL_ABORT_MARGIN_SECONDS) *
          1000,
      ),
      ...jobs.flatMap((job) => (job.signal ? [job.signal] : [])),
    ];
    try {
      const result = await runSealedSecretReseal({
        log,
        signal: AbortSignal.any(signals),
        ...(options.database ? { database: options.database } : {}),
        ...(options.resealDatabase
          ? { resealDatabase: options.resealDatabase }
          : {}),
        ...(options.listTenantIds
          ? { listTenantIds: options.listTenantIds }
          : {}),
      });
      log.info(`Sealed secret re-seal finished ${JSON.stringify(result)}`);
      // The report of an aborted run leaves unreached entries out: fail the
      // job so it is not recorded as done; the next run resumes.
      if (result.aborted)
        throw new Error("Sealed secret re-seal aborted before it finished");
      if (result.failedTenants > 0)
        throw new Error(
          `Sealed secret re-seal failed for ${result.failedTenants} scope(s)`,
        );
      const unresolved = sealedSecretUnresolved(result);
      const frozen = sealedSecretFrozen(result);
      // Frozen rows are moved by the frozen pass too, so any left over (frozen
      // included) means a failed or locked row: fail the job, the next run
      // retries.
      if (unresolved > 0)
        throw new Error(
          `Sealed secret re-seal incomplete: ${unresolved} row(s) still stale or failed (${frozen} frozen)`,
        );
    } catch (error) {
      log.error(
        `Sealed secret re-seal job failed: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      );
      throw error;
    }
  });
}
