// Supervisor alert (legend-4ixab): DOIT confirmed a resume (it bills again) but
// the row was parked as CANCEL_PENDING in the meantime, so the local guard
// refused the resume. The row stays `needs_reconcile` (no access, no resume);
// someone must cancel it at DOIT or confirm the stop. One alert per subscription
// and resume attempt: the id is derived from them, the notification consumer
// ignores an id it has seen.
import { createHash } from "node:crypto";
import {
  outletIdSchema,
  uuidToUlid,
  type ScopedTenantContext,
} from "@starter/shared/core";
import { logger } from "../lib/logger.ts";
import { notifyOutletSupervisors } from "./edge-sync-conflict-alert.ts";
import type { Tx } from "./permission-resolver.ts";

/** Stable alert id for one resume attempt (`attemptKey`) of one subscription. */
export function resumeBillingAlertId(
  tenantId: string,
  subscriptionId: string,
  attemptKey: string,
): string {
  const hex = createHash("sha256")
    .update(
      `payment.recurring_resume_billing_parked\0${tenantId}\0${subscriptionId.toLowerCase()}\0${attemptKey}`,
    )
    .digest("hex")
    .slice(0, 32);
  return uuidToUlid(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

/** Alerts the outlet supervisors and owners inside the caller's transaction. A
 * savepoint keeps a failed alarm from aborting the park that carries the fact. */
export async function alertResumeBillingParked(
  tx: Tx,
  context: ScopedTenantContext,
  input: { subscriptionId: string; outletId: string; attemptKey: string },
  now: Date,
): Promise<void> {
  const tenantId = context.tenant.tenantId;
  const id = resumeBillingAlertId(
    tenantId,
    input.subscriptionId,
    input.attemptKey,
  );
  try {
    await tx.transaction(async (savepoint) => {
      await notifyOutletSupervisors(
        savepoint,
        context,
        {
          tenantId,
          outletId: outletIdSchema.parse(input.outletId),
          category: "operational_anomaly",
          alsoOwners: true,
          // An outlet with nobody to receive it still keeps the record.
          recordEmpty: true,
          id,
          eventName: "payment.recurring_resume_billing_parked",
          aggregateType: "payment_recurring_subscription",
          aggregateId: id,
          payload: { subscriptionId: input.subscriptionId },
          title: "Langganan berulang mungkin masih ditagih",
          body: "Gateway sudah melanjutkan penagihan sebuah langganan, tetapi langganan itu sedang menunggu pembatalan dan tetap ditahan di sini. Batalkan langganan itu di gateway atau konfirmasikan penghentiannya agar pelanggan tidak ditagih tanpa akses.",
        },
        now,
      );
    });
  } catch (err) {
    logger.warn(
      { err, tenantId, subscriptionId: input.subscriptionId },
      "Resume billing parked: notification failed",
    );
  }
}
