# X2-UI legend-wasr7.18: unggah CSV settlement EDC + selisih struk vs bank per terminal di Tutup Hari

Peran: ui-engineer (Sonnet). Worktree `/Users/ifanshori99/Projects/legend super app/legend-1272-x2ui`, cabang `ws/1272-x2ui` (dari origin/int/rc2). Tanpa migrasi.

## Baca dulu
- `bd show legend-wasr7.18` (API siap + P3 7 review X2)
- `docs/qa/1272-x2-review.md` (bila tidak ada di worktree: `/Users/ifanshori99/Projects/legend super app/legend/docs/qa/1272-x2-review.md`)
- API: `POST /api/payments/admin/edc/settlement-csv`, `recap.edcSettlement` per terminal (receiptIdr, settledIdr, flaggedCount, mismatchCount); web `apps/web/src/features/ws04-pos-kasir/shift-api.ts:170-180`
- `~/.agents/team/ui-standard.md`; pola layar admin EDC yang ada (edc-reconciliation, finance-exceptions)

## Kerjakan
1. Layar unggah CSV settlement (admin pembayaran, izin yang sama dengan route API): pilih bank + berkas, ringkasan hasil (baris cocok, flagged, mismatch), galat per baris dalam bahasa finance.
2. Tutup Hari per terminal: tampilkan struk (receiptIdr), bank (settledIdr), selisih. Sebelum berkas bank masuk: "Menunggu file bank", bukan Rp 0. `standaloneUnmatched` dipersempit sesuai review.
3. Test web (node/komponen) gagal-dulu untuk Rp 0 vs menunggu dan selisih; teks di katalog (`node --test tests/text-contract.test.mjs`).
4. Screenshot 390/1280 (mock) ke `docs/review/img/x2ui-*.png` lewat `heavy`.

## Aturan
- UI tidak menghitung uang; selisih dari angka server (bila server memberi selisih, pakai itu).
- Pra-gate: prettier/eslint, text-contract, `heavy pnpm --filter @starter/web typecheck`; test web `heavy vitest run <path>` dari apps/web.
- Commit lokal tiap langkah, `git push origin HEAD:refs/heads/ws/1272-x2ui`, progres `docs/briefs/1272-x2ui-progress.md`. Jangan baca `.env*`. Jangan merge. Laporan akhir maks 10 baris.
