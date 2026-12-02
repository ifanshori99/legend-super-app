// Periodic replay of held ORD-09 recovery refunds (bead legend-3yi4x; review
// 1281 of legend-77vru).
//
// A refund held by an open refund hold is run again when finance closes the
// hold (`replayHeldRecoveryRefunds`). When that replay failed, or nobody ran
// it, the guest stays short with no one told. This sweep (one tenant per call,
// tenant-wide worker context) finds the issues still held although every hold
// of their payments is closed and replays them (see `sweepHeldRecoveryRefunds`
// for the idempotency, fairness and bound). Cloud only; a failure here never
// blocks the relay. Logs carry no tenant data or amount.
//
// Throttled: the relay calls this on every tick, the work is only needed now
// and then, so a tenant is swept at most once per `HELD_REPLAY_SWEEP_INTERVAL_MS`
// (database clock, kept in memory per process: a restart only sweeps sooner).
import {
  assertTrustedScopedContext,
  type ScopedTenantContext,
} from "@starter/shared/core";
import { db } from "../db/index.ts";
import { withTenant } from "../db/tenant.ts";
import { readDbClock } from "../services/access.service.ts";
import {
  sweepHeldRecoveryRefunds,
  type HeldReplaySweepResult,
} from "../services/order-recovery-held.ts";

/** A tenant is swept at most once in this long. */
export const HELD_REPLAY_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** Database time of each tenant's last sweep (in memory). */
const lastSweepAt = new Map<string, number>();

/** Test helper: forget every tenant's last sweep time. */
export function __resetHeldSweepThrottleForTest(): void {
  lastSweepAt.clear();
}

export async function runHeldRecoveryRefundSweep(
  context: ScopedTenantContext,
  options: { limit?: number; graceSeconds?: number } = {},
): Promise<HeldReplaySweepResult & { throttled: boolean }> {
  assertTrustedScopedContext(context);
  if (context.outletScope.kind !== "tenant")
    throw new Error("Held recovery refund sweep requires tenant-wide scope");
  const tenantId = context.tenant.tenantId;
  const now = (
    await withTenant(db, context, (tx) => readDbClock(tx))
  ).getTime();
  const last = lastSweepAt.get(tenantId);
  if (last !== undefined && now - last < HELD_REPLAY_SWEEP_INTERVAL_MS)
    return { issues: 0, replays: 0, replayed: 0, throttled: true };
  // Set before the work: a sweep that throws is not retried every tick.
  lastSweepAt.set(tenantId, now);
  return {
    ...(await sweepHeldRecoveryRefunds(context, options)),
    throttled: false,
  };
}
