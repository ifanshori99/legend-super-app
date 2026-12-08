# Brief: fix int/rc2 `pnpm check` failures (27 Nov)

Worktree: `/Users/ifanshori99/Projects/legend super app/legend-rc1`, branch `int/rc2`, head 08f51aa69. Full log (read with grep, never whole): `/private/tmp/claude-501/-Users-ifanshori99-Projects-legend-super-app-legend/79d1bcf7-05d2-4e9e-b748-5fb2e55e78a5/scratchpad/rc2-check-27nov.log`.

Result: 30 files / 70 tests failed (1822 files passed). Failures come from merging many branches into rc2 (B2 EDC cloud 0541, O5, Doit, edge, EDC). Decide per failure: (a) stale test that must follow an intended newer rule (cite the commit that changed the rule), or (b) real regression: fix the code. Fail-first proof for any code fix.

## Rules

- Never loosen a money assertion (amounts, refund ceilings, double-pay guards, ORDER_CODE_ACTIVE, supersede). If a money test conflicts with a newer rule and you are not sure which wins, stop and report to the CTO with both commits.
- Never rewrite applied migrations that are already on `main`. Migrations 0539-0543 are not on main yet (only int/rc2), but prefer fixing tests/registries over editing them.
- Targeted tests only: `LEGEND_TEST_FILES="src/test/a.test.ts ..." heavy pnpm test` from the worktree root (paths relative to apps/api). No full suite.
- Commit each cluster on `int/rc2` with a normal message ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, push `origin int/rc2`. Pre-gate on changed files: prettier --check, eslint.
- Report max 10 lines: per file, cause (a/b) + commit.
- Leave the modified `design/screens/n5u8w/*.png` alone.

## Cluster M (money / POS) — agent M

payment-supersede-doit (24), payment-doit-recon-remainder (14), qris-hold-so879-a-9ho2v-dp-supersede-proof (10), refund-1095-ord09-parked (4), qris-hold-so889-p2-release-cancel (4), qris-hold-so885-a-dp-proof, payment-webhook-api, payment-doit-refunded-late-paid, pos-order-qris-round2, pos-refund-ceilings, pos-refund-edge-authority, wfc-sale, e2e-az/az-e-cashier-shift. (counts are log lines; /2 for tests)

Seen errors: `ORDER_CODE_ACTIVE` 409 where tests expect 201 (likely a new "one live payment code" rule vs tests that supersede); `POS_WRITE_ON_EDGE` 409 expected 200; refund ceiling PosError; an EDC manual tender returned 201 where 422 expected.

## Cluster S (schema / registry / wiring) — agent S

edge-txn-ledger-migration, edge-received-events-migration, edge-hris-migration-0226 ("row security: expected undefined to be true"), uom-is-system-migration, accounting-depreciation-0274-nonbypass-migration, profit-share-0217-documents-migration, migration-0438-0439-owner-populated, data-import-registry (MIGRATION_DATA_STATEMENTS), edge-failover-schema, edge-catalog-v4-streams (`payment_edc_terminals: bridgeDeviceId...` must travel or stay home), edc-simulator + edc-agent-review (bank list now includes `bri`), shared-device-router-decisions (edc-bridge, pos-offline-batch, report-delivery need a DECISIONS entry), ws11-mock-drift, ms-source-availability, provisioning-race, reservation-m0kqn-cap-db, `finance.cash_position` permission count (75 vs 71), attendance_l… CHECK 23514.

Files are disjoint between clusters; if you need a file the other cluster owns, report instead of editing.
