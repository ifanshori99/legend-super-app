# 1286 legend-nu06m: biaya query refund tertahan (order-recovery-held.ts)

Dasar: `int/rc2` 4a399220e. Worktree `../legend-fix-nu06m`, cabang `fix/nu06m`: `git worktree add ../legend-fix-nu06m -b fix/nu06m 4a399220e`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Sumber: `bd show legend-nu06m` (review K 3yi4x). `apps/api/src/services/order-recovery-held.ts` ~:76-133 dipanggil sweeper (`worker/held-recovery-refund.job.ts`, throttle 5 menit/tenant) dan daftar finance `GET /api/payments/admin/refunds/follow-ups/held` (tanpa throttle). Masalah: `rel` membaca semua hold termasuk yang sudah tertutup; join ke `orders` memakai OR + EXISTS (index tak terpakai); LATERAL ke `audit_logs` memindai dari `resolved_at` sampai sekarang dengan index (tenant, created_at) saja.

Tugas:
1. Buat seed besar di test (mis. ribuan hold tertutup + audit) dalam tenant buatan test; jalankan `EXPLAIN (ANALYZE, BUFFERS)` sebelum/sesudah; catat angka di laporan.
2. Batasi `rel` ke hold yang issue-nya belum diajukan; ganti OR join ke `orders` dengan UNION ALL (atau dua cabang) yang memakai index; batasi LATERAL audit secukupnya.
3. Index ekspresi audit (`event->>'objectId'`) hanya bila EXPLAIN membuktikan perlu: migrasi 0551 (`CREATE INDEX CONCURRENTLY` tidak bisa di dalam transaksi migrasi; ikuti pola index besar yang sudah ada di repo), daftarkan di registry test bila migrasi menulis baris (index tidak).
4. Hasil harus sama persis: test 3yi4x (`order-recovery-held-followup-3yi4x.test.ts`) dan 77vru tetap hijau; tambah test kesetaraan (hasil lama = baru pada seed campuran).

Aturan: jangan sampai rugi (hasil daftar/sweeper tidak boleh kehilangan issue); commit WIP tiap langkah; jangan push; jangan `git stash`; jangan hapus worktree.

Verifikasi: `LEGEND_TEST_FILES="apps/api/src/test/order-recovery-held-followup-3yi4x.test.ts apps/api/src/test/order-recovery-refund-hold-cut-77vru.test.ts apps/api/src/test/order-recovery-refund-hold-cut-promo-77vru.test.ts <test baru>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck`, prettier + eslint, `pnpm db:generate` kosong. Laporan maks 6 baris: commit, angka EXPLAIN sebelum/sesudah, migrasi (ya/tidak).
