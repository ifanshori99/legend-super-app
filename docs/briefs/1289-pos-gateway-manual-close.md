# 1289 legend-e20gv: tandai "dikembalikan manual" bagian gateway refund POS (tingkat K, uang; API saja)

Dasar: `int/rc2` ce3c92cf8. Worktree `../legend-fix-e20gv`, cabang `fix/e20gv`: `git worktree add ../legend-fix-e20gv -b fix/e20gv ce3c92cf8`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Sumber: `bd show legend-e20gv`. Konteks 4itg8: `apps/api/src/services/pos-refund-gateway-followup.ts` (daftar `GET /api/payments/admin/refunds/follow-ups/pos-gateway`, sumber `cap_shortfall`, `no_intent`, `request_failed`). Baris `no_intent` tidak punya jalan keluar.

Tugas:
1. Cari pola yang sudah ada untuk refund manual dengan jurnal dan maker-checker (grep `manual-refund`, `order-charge-manual-refund` (985), `payment.reconcile`, approval di `apps/api/src/services`). Pakai pola itu; jangan buat mesin approval baru.
2. Aksi dua langkah: (a) usul "dikembalikan manual" (jumlah, metode tunai/transfer, catatan, bukti opsional) oleh pemegang `payment.reconcile`; (b) setujui oleh pengguna lain dengan `payment.reconcile` (pengusul ≠ penyetuju). Saat disetujui: catat jurnal refund manual (pola akun yang sudah ada) dan baris itu hilang dari daftar. Ditolak: tetap tampil.
3. Batas: jumlah ≤ sisa terutang baris itu saat disetujui (hitung ulang di bawah lock); tidak bisa disetujui dua kali (idempoten); refund gateway yang menyusul sesudahnya tidak boleh membuat bayar dobel: bila tanda manual sudah disetujui, auto-file / re-file untuk porsi itu ditolak.
4. Migrasi 0552 bila perlu tabel tanda (RLS tenant, pola tabel uang yang ada); daftarkan di registry test bila migrasi menulis baris.
5. Berlaku untuk semua sumber (bukan hanya `no_intent`) tetapi `cap_shortfall` hanya boleh bila finance mengonfirmasi (catatan wajib).

Aturan: jangan sampai rugi (tidak ada pelanggan dibayar dua kali, outlet tidak rugi; ragu = pilih yang membatasi, catat). Test gagal-dulu. Jam DB, data hanya tenant buatan test. Commit WIP tiap langkah, jangan push, jangan `git stash`, jangan hapus worktree. Tanpa UI (catat kebutuhan UI di laporan).

Verifikasi: `LEGEND_TEST_FILES="<test baru> apps/api/src/test/pos-refund-gateway-owed-4itg8.test.ts apps/api/src/test/pos-refund-gateway-autofile.test.ts apps/api/src/test/data-import-registry.test.ts" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck` (shared berubah: juga web), prettier + eslint, `pnpm db:generate` kosong sesudah migrasi. Laporan maks 8 baris: commit, test, migrasi, keputusan terbuka.
