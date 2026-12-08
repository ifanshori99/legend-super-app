# 1288 legend-azvdt: pesan tolak service charge manual + cek pemetaan akun sebelum lock (tingkat S)

Dasar: `int/rc2` 49726afd0. Worktree `../legend-fix-azvdt`, cabang `fix/azvdt`: `git worktree add ../legend-fix-azvdt -b fix/azvdt 49726afd0`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Sumber: `bd show legend-azvdt`. Konteks uqa8l: `payroll-run-simulate.service.ts` ~:839 menolak komponen manual `service_charge` dengan 422 umum `PAYROLL_RUN_SIMULATE_UNSUPPORTED`; `payroll-run-service-charge.ts`.

Tugas:
1. Pesan/kode spesifik untuk penolakan itu (sebut komponen dan karyawan dalam `details`, tanpa data pribadi berlebih), pola error payroll yang sudah ada. Teks UI baru: daftarkan di katalog teks (`node --test tests/text-contract.test.mjs`).
2. Sebelum lock run yang memegang pool distributed: cek entitas punya pemetaan akun `service_charge` untuk jurnal payroll; bila tidak, tolak lock (409/422 spesifik) sebelum apa pun dikunci. Cari tempat jurnal payroll memetakan akun (grep `service_charge` di service jurnal payroll).
3. Tidak mengubah nilai, pajak, atau share.

Aturan: test gagal-dulu, jam DB, data hanya tenant buatan test, commit WIP tiap langkah, jangan push, jangan `git stash`, jangan hapus worktree, tanpa migrasi, tanpa UI baru.

Verifikasi: `LEGEND_TEST_FILES="apps/api/src/test/payroll-service-charge-run-wire.test.ts apps/api/src/test/payroll-run-lock.test.ts apps/api/src/test/payroll-run-simulate.test.ts <test baru>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck`, prettier + eslint. Laporan maks 6 baris.
