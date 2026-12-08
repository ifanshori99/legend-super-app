# 1291 legend-dfkgi: penguat tanda manual tunai (P3, tingkat K)

Dasar: `int/rc2` 34c5d459b. Worktree `../legend-fix-dfkgi`, cabang `fix/dfkgi`: `git worktree add ../legend-fix-dfkgi -b fix/dfkgi 34c5d459b`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Sumber: `bd show legend-dfkgi` (saran review K 7hgg2). Konteks: 7hgg2 (merge 34c5d459b) menutup bagian refund QRIS kasir secara tunai lewat `cash_out` shift terbuka, kunci idempotensi `pos-gateway-close:<id>` (`apps/api/src/services/pos-gateway-manual-close.service.ts` ~:609), migrasi 0553.

Tugas:
1. Lapis cadangan jurnal: `apps/api/src/services/accounting-auto-journal-amounts.ts` ~:3440-3480 (cabang `posGatewayManualCloses`) untuk metode tunai muat baris `cash_out` dan cek tipe, outlet, jumlah, dan kunci `pos-gateway-close:<id>`, persis pola 985 (~:2567-2660). Tidak cocok: jurnal ditolak (aturan membatasi).
2. Integritas `shift_id` tanda = shift dari `cash_out`-nya. Pilih CHECK/trigger (migrasi 0554) bila bisa tanpa mengubah data lama; bila sulit, cek di service di bawah row lock dan catat alasan.
3. Test replay: setujui tunai dua kali dengan idempotency key sama -> tepat satu `cash_out`, jawaban sama, satu jurnal.
4. Kunci `pos-gateway-close:<id>` sudah dipakai kas keluar manual lain -> 409 dengan kode jelas, bukan 500. Tidak ada kas keluar kedua.

Aturan: jangan sampai rugi (tidak ada uang keluar dua kali, outlet tidak rugi; ragu = pilih yang membatasi, catat). Test gagal-dulu. Jam DB, data hanya tenant buatan test. Commit WIP tiap langkah, jangan push, jangan `git stash`. Tanpa UI. Migrasi baru wajib cek registry `data-import-registry.test.ts` bila ada INSERT/UPDATE.

Verifikasi: `LEGEND_TEST_FILES="<test baru> apps/api/src/test/pos-gateway-manual-close-cash-7hgg2.test.ts apps/api/src/test/pos-gateway-manual-close-journal-e20gv.test.ts apps/api/src/test/data-import-registry.test.ts" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck`, prettier + eslint berkas berubah, `pnpm db:generate` kosong. Sebelum lapor: jangan hapus worktree. Laporan maks 8 baris: commit, test, migrasi, keputusan terbuka.
