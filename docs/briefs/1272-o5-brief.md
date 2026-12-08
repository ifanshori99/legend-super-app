# O5 legend-wasr7.9: test dan drill offline + 2 wajib rilis

Peran: engineer (Sonnet). Worktree `/Users/ifanshori99/Projects/legend super app/legend-1272-o5`, cabang `ws/1272-o5` (dari origin/int/rc2 b6629b9b5). Tanpa migrasi (bila ternyata perlu: berhenti, tanya CTO; 0541 dipakai B2).

## Baca dulu
- `bd show legend-wasr7.9` (catatan CTO wajib)
- `docs/design/cloud-only-release.md` (bagian offline O1-O5)
- `/Users/ifanshori99/Projects/legend super app/legend/docs/qa/1272-o4-review.md` dan `docs/qa/1272-o3-review.md` bila ada di worktree
- `e2e/o4-offline-shots.spec.ts`, `playwright.config.*`

## Kerjakan
1. Wajib rilis (1): pesanan belum pasti (offline, menunggu ingest) menahan baris/meja yang sama; jalan keluar "pelanggan lain" + alasan wajib; sale offline dengan flag ini tampil untuk dicek Finance (pakai mekanisme flag/alert yang sudah ada, bukan tabel baru). Test API/web gagal-dulu.
2. Wajib rilis (2): tutup hari menampilkan shift yang masih buka sejak kemarin (`fetchOpenShiftsOfDay` semua halaman, tanpa batas hari). Test gagal-dulu.
3. e2e browser nyata offline dengan domain tenant tes (localhost tidak boleh jadi domain tenant; `/pos/kasir` 404 tanpa itu; lihat cara e2e lain menyiapkan domain `.localhost`/`.test`): bayar offline, tersimpan, antrean, ingest sesudah online, blok tutup shift saat antrean belum kosong, keluar. Screenshot 390/1280 ke `docs/review/img/o5-*.png`.
4. Drill: tulis `docs/qa/1272-o5-drill.md` (langkah manual singkat untuk founder/qa di outlet: matikan internet, jual, nyalakan, cek laporan).

## Aturan
- Uang: sale offline tidak boleh dobel saat ingest ulang; kas yang masuk sesudah shift tutup tetap ikut aturan O2 (flag shift_closed + alert).
- Browser headless lewat `heavy` (satu sekaligus di Mac). Test terarah `LEGEND_TEST_FILES="..." heavy pnpm test` dari root worktree.
- Pra-gate: prettier/eslint, text-contract, `heavy pnpm --filter @starter/api typecheck` (+ web bila web/shared berubah).
- Commit lokal tiap langkah, `git push origin HEAD:refs/heads/ws/1272-o5`. Jangan baca `.env*`. Jangan merge.
- Laporan akhir maks 10 baris.
