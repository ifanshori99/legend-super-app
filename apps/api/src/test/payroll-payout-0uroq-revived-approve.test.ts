// Payout legend-0uroq (review K of 5p09a). A step-one proposal that was
// withdrawn can be written back on the item by a direct write. The night recon
// flags it (5p09a), but before it runs the approve (PAYOUT-71, app.payout_resolve_approve)
// still passed and freed the slip. Rule held here: the approve refuses a proposal
// whose propose step the withdrawal took back (audit row
// manual_resolve_item_withdrawn, proposeRef = that operation) unless the item
// stands on a propose step the withdrawal did not take back. A new proposal
// (new operation) stays legit. Money: refusing only lowers what can be paid out.
import { beforeAll, describe, expect, it } from "vitest";
import { withdrawResolutionProposal } from "../services/payroll-payout-withdraw.service.ts";
import {
  APP,
  APP3,
  BUDI,
  actorOf,
  bank,
  installPayoutWorld,
  uploadEvidence,
} from "./payroll-payout-fixtures.ts";

const W = installPayoutWorld("0uroq");
const NET = 1_000_000;

beforeAll(() => {
  if (!process.env.STARTER_TEST_RUN?.startsWith("starter-pg-test-"))
    throw new Error("Requires the disposable test database");
});

async function exportedBatch() {
  const slips = [bank(BUDI, NET)];
  const runId = await W.seedRun(slips);
  await W.postLockedJournal(runId, slips);
  const batchId = await W.exportedBatch(runId);
  return {
    runId,
    batchId,
    itemId: (await W.itemsOf(batchId))[0]!.id as string,
  };
}

const itemOf = async (itemId: string) =>
  (
    await W.rowsOf(
      `SELECT status, resolved_by, resolved_by_2 FROM payroll_disbursement_items WHERE tenant_id = $1 AND id = $2`,
      [W.tenantId, itemId],
    )
  )[0]!;

const itemsOfPayslip = async (itemId: string) =>
  (
    await W.rowsOf(
      `SELECT count(*)::int AS n FROM payroll_disbursement_items
        WHERE tenant_id = $1 AND payslip_id = (
          SELECT payslip_id FROM payroll_disbursement_items WHERE tenant_id = $1 AND id = $2)`,
      [W.tenantId, itemId],
    )
  )[0]!.n as number;

const withdraw = (batchId: string, itemId: string) =>
  W.inTx((tx) =>
    withdrawResolutionProposal(tx, actorOf(APP), batchId, {
      itemIds: [itemId],
    }),
  );

const writeBack = (itemId: string, proposer: string, evidenceKey: string) =>
  W.asTenant(async (c) => {
    const moved = await c.query(
      `UPDATE payroll_disbursement_items
          SET resolved_by = $3, resolution_outcome = 'failed',
              resolution_evidence_key = $4, resolution_note = 'dihidupkan'
        WHERE tenant_id = $1 AND id = $2`,
      [W.tenantId, itemId, proposer, evidenceKey],
    );
    expect(moved.rowCount, "premise: proposal written back").toBe(1);
  }, true);

const refusal = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (error: unknown) => error as { cause?: { message?: string } },
  );

describe("0uroq: approve refuses a withdrawn proposal brought back", () => {
  it("[legend-0uroq-revived] withdraw, owner writes the proposal back, approve before the recon: refused, slip not freed", async () => {
    const w = await exportedBatch();
    const evidenceA = uploadEvidence(w.batchId, "bukti-usulan-a.pdf");
    await W.resolve(w.batchId, [w.itemId], "failed", APP, evidenceA);
    await withdraw(w.batchId, w.itemId);
    await writeBack(w.itemId, APP, evidenceA);

    const refused = await refusal(
      W.resolve(w.batchId, [w.itemId], "failed", APP3, evidenceA),
    );
    expect(refused?.cause?.message ?? "approve was not refused").toMatch(
      /PAYOUT-71/,
    );
    expect((await itemOf(w.itemId)).status, "slip stays held").toBe("exported");
    expect(await itemsOfPayslip(w.itemId)).toBe(1);
  });

  it("[legend-0uroq-forged-item] B proposes after A's withdrawal, the owner points the item back at A's withdrawn proposal: approve refused", async () => {
    const w = await exportedBatch();
    const evidenceA = uploadEvidence(w.batchId, "bukti-usulan-a2.pdf");
    await W.resolve(w.batchId, [w.itemId], "failed", APP, evidenceA);
    await withdraw(w.batchId, w.itemId);
    await W.resolve(w.batchId, [w.itemId], "failed", APP3);
    await writeBack(w.itemId, APP, evidenceA);

    const refused = await refusal(
      W.resolve(w.batchId, [w.itemId], "failed", APP3, evidenceA),
    );
    expect(refused?.cause?.message ?? "approve was not refused").toMatch(
      /PAYOUT-71/,
    );
    expect((await itemOf(w.itemId)).status).toBe("exported");
  });

  it("[legend-0uroq-legit-new-operation] withdraw, the same person proposes again with the same proof (new operation), another approves: passes, freed once", async () => {
    const w = await exportedBatch();
    const evidenceA = uploadEvidence(w.batchId, "bukti-usulan-a3.pdf");
    await W.resolve(w.batchId, [w.itemId], "failed", APP, evidenceA);
    await withdraw(w.batchId, w.itemId);
    await W.resolve(w.batchId, [w.itemId], "failed", APP, evidenceA);
    await W.resolve(w.batchId, [w.itemId], "failed", APP3, evidenceA);
    expect((await itemOf(w.itemId)).status).toBe("failed");
    // A second approve finds nothing left to approve: no second release.
    const again = await refusal(
      W.resolve(w.batchId, [w.itemId], "failed", APP3, evidenceA),
    );
    expect(again, "second approve refused").not.toBeNull();
    expect(await itemsOfPayslip(w.itemId)).toBe(1);
  });

  it("[legend-0uroq-legit-other-proposer] withdraw, another person proposes, the first approves: passes", async () => {
    const w = await exportedBatch();
    await W.resolve(w.batchId, [w.itemId], "failed", APP);
    await withdraw(w.batchId, w.itemId);
    await W.resolve(w.batchId, [w.itemId], "failed", APP3);
    await W.resolve(w.batchId, [w.itemId], "failed", APP);
    expect((await itemOf(w.itemId)).status).toBe("failed");
  });

  it("[legend-0uroq-no-withdrawal] a proposal never withdrawn is approved as before", async () => {
    const w = await exportedBatch();
    await W.resolve(w.batchId, [w.itemId], "failed", APP);
    await W.resolve(w.batchId, [w.itemId], "failed", APP3);
    expect((await itemOf(w.itemId)).status).toBe("failed");
  });
});
