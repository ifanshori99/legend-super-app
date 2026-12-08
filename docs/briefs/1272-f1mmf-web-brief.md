# f1mmf sisa: P3 alert + bagian web (layar Tagih selisih)

Peran: ui-engineer (Opus). Worktree `/Users/ifanshori99/Projects/legend super app/legend-1272-f1mmf`, cabang `ws/1272-f1mmf` (head b64ba29c3, backend (d) LULUS review K).

## Baca dulu
- `docs/briefs/1272-f1mmf-progress.md` (di worktree; semua keputusan CTO)
- bagian akhir `/Users/ifanshori99/Projects/legend super app/legend/docs/qa/1272-f1mmf-review.md`
- `bd show legend-f1mmf` (blocker a-e 25 Nov)
- `~/.agents/team/ui-standard.md`

## Kerjakan
1. P3 backend: `apps/api/src/services/order-recovery-charge-pos-resolve.ts:276` mismatch dari `resolveEdcReconciliation` (slip sama, sale unknown nominal beda) tidak dikenali catch `:424-428`, alert `edc_transaction.reconciliation_mismatch` tidak terkirim. Fix + test outbox gagal-dulu.
2. Web `apps/web/src/features/ws04-pos-order-detail/` (charge-api.ts, charge-hooks.ts, charge-logic.ts, charge-key-store.ts, komponen layar):
   - Hapus CONTRACT_PENDING untuk GET charge, EDC, resolve; sambungkan ke kontrak `@starter/shared/pos` (`getPosIssueCharge`, `startPosIssueChargeEdc`, `resolvePosIssueChargeAttempt`).
   - Tombol EDC + pilih terminal (dari daftar terminal/payment options yang ada), status menunggu, "cek di mesin".
   - Blocker (a) kunci pemilih metode sejak awal; tampilkan hanya metode belum pasti + alasan. (b) `charge-logic.ts:48` percobaan tunai pertama 401/403/429 tanpa riwayat belum pasti menghapus kunci. (c) `charge-key-store.ts:70` bebaskan semua metode bila id payment server berganti dan kode lama expired/failed. (e) GET sebelum kirim dengan batas waktu (AbortController), gagal = tetap terkunci + pesan.
   - Penyelesaian supervisor (d): dialog PIN supervisor + alasan; EDC unknown: slip (RRN + kode approval) atau dinyatakan gagal. Teks dari server code, bukan tebakan.
3. Test node/komponen untuk logika kunci (gagal-dulu untuk b, c, e). Teks UI baru didaftarkan di katalog (`node --test tests/text-contract.test.mjs`).
4. Screenshot 390 dan 1280 tiap keadaan (siap bayar, menunggu EDC, unknown, resolve supervisor, lunas) ke `docs/review/img/f1mmf-*.png` (lewat `heavy`, browser satu sekaligus).

## Aturan
- Nominal selalu dari server; UI tidak pernah menghitung atau mengirim nominal.
- Pra-gate: prettier/eslint file tersentuh, text-contract, `heavy pnpm --filter @starter/api typecheck` + `heavy pnpm --filter @starter/web typecheck`; test terarah `LEGEND_TEST_FILES="..." heavy pnpm test` dari root worktree; test web `heavy vitest run <path>` dari apps/web.
- Update `docs/briefs/1272-f1mmf-progress.md`, commit lokal tiap langkah, `git push origin HEAD:refs/heads/ws/1272-f1mmf`. Jangan baca `.env*`. Jangan merge.
- Laporan akhir maks 10 baris: commit, test, screenshot, sisa.
