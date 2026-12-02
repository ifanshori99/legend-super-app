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
import {
  assertTrustedScopedContext,
  type ScopedTenantContext,
} from "@starter/shared/core";
import {
  sweepHeldRecoveryRefunds,
  type HeldReplaySweepResult,
} from "../services/order-recovery-held.ts";

export async function runHeldRecoveryRefundSweep(
  context: ScopedTenantContext,
  options: { limit?: number; graceSeconds?: number } = {},
): Promise<HeldReplaySweepResult> {
  assertTrustedScopedContext(context);
  if (context.outletScope.kind !== "tenant")
    throw new Error("Held recovery refund sweep requires tenant-wide scope");
  return sweepHeldRecoveryRefunds(context, options);
}
