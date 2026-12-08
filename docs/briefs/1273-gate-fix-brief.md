# 1273 gate akhir: perbaiki test merah suite penuh int/rc2 d5617a41b

Log suite penuh: `/Users/ifanshori99/Projects/legend super app/legend-1273-gate/.test-shards/d5617a41b/<shard>.log` (cari ` FAIL ` dan pesan galatnya). Run sebelumnya (fa822938f) di `../legend-rc1/.test-shards/fa822938f/` untuk membedakan merah lama vs baru.

Kerja di worktree sendiri: `git -C "/Users/ifanshori99/Projects/legend super app/legend" worktree add -b ws/1273-gate-<kelompok> "../legend-1273-gate-<kelompok>" origin/int/rc2`, lalu `pnpm install --frozen-lockfile --prefer-offline` dan `pnpm dev:prepare`.

Langkah per file merah:
1. Reproduksi: `LEGEND_TEST_FILES="apps/api/src/test/<file>" heavy pnpm test` (jalur ringan, satu file per kali).
2. Bila lulus sendiri: jalankan sekali lagi; lulus dua kali = flake karena urutan/beban suite. Cari penyebab (state bersama, waktu, timeout) dan betulkan bila jelas; bila tidak, catat sebagai flake.
3. Bila merah: cari akar masalah. `git log` file test dan kode yang dipanggil sejak fa822938f; tentukan apakah kode regresi (betulkan kode) atau test basi karena keputusan baru yang sah (perbarui test, tulis alasannya di commit).
4. Aturan "jangan sampai rugi": bila perbaikan mengubah perilaku uang (refund, DP, pelunasan, settlement) dan arahnya tidak jelas, BERHENTI dan laporkan dua pilihan ke CTO. Jangan melonggarkan test uang supaya hijau.

Pra-gate sebelum lapor: prettier --check + eslint pada file berubah, `heavy pnpm --filter @starter/api typecheck` (web juga bila shared/web berubah). Commit di cabang, push boleh. Laporan maks 10 baris: per file (flake/regresi/test basi, akar, commit), sisa.

## Kelompok
- **dp** (uang, Opus): reservation-1178-late-dp-cap-db, reservation-1178-two-late-codes-db, reservation-1178-duitku-second-code-db, reservation-1188-legacy-fund-db.
- **pos** (uang, Sonnet): pos-refund-after-manual-refund-980, pos-captain-session-order (G5-MONEY-05), pos-order-qris-lifecycle, e2e-az/az-a-qr-order-pay (PAY-03), dan test root ORD-02 "a guest payment is paid only with paidAt" (root-web.log; jalankan `node --test <file>` yang memuatnya). Curigai merge f78de78cf (settlementOf neto) dan 1c68b9a45 (EDC slip).
- **misc** (Sonnet): support-revoke-inflight, wfc-schema, pos-shift (blind count), pos-offline-kit (snapshot per outlet/versi), pos-approval-cancel (E3), hris-employee-manager-lock-order, edge-catalog-v4-streams (timeout 20 s).

## Putaran 2 (int/rc2 bd07f4913, log `../legend-1273-gate/.test-shards/bd07f4913/`)
Worktree: `git worktree add -b ws/1273-gate2-<kelompok> ../legend-1273-gate2-<kelompok> origin/int/rc2`.
- **edge980** (Opus): `pos-refund-after-manual-refund-980.test.ts` merah konsisten di shard api-5 (2 run berturut), lulus sendiri. Galat `PosError: Kasir outlet ini berjalan lewat...` (POS_WRITE_ON_EDGE) pada outlet seeded. Daftar file shard ada di `api-5.json` (`files`, urutan jalan). Cari file sebelumnya yang meninggalkan edge node/mode edge aktif untuk tenant/outlet seeded dan tidak membersihkannya (reproduksi: `LEGEND_TEST_FILES="<tersangka> apps/api/src/test/pos-refund-after-manual-refund-980.test.ts" heavy pnpm test`, bagi dua daftar bila perlu). Betulkan kebocoran di test pelaku (cleanup / tenant sendiri), bukan melonggarkan 980.
- **edcrecon** (Sonnet): `edc-reconciliation.test.ts` "P3 5: unregistered terminals alert once per import" `expected count '1' to match '2'` di shard api-2, baru di run ini. Cari apakah hitungan alert ikut baris file lain (filter tenant/import kurang di test) atau dedup berbasis waktu. Bila kode alert produksi salah, laporkan dulu.
