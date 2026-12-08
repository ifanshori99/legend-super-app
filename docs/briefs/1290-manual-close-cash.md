# 1290 legend-7hgg2: tandai dikembalikan manual metode tunai lewat shift kasir (tingkat K, uang; API saja)

Dasar: `int/rc2` 06a8b26f2. Worktree `../legend-fix-7hgg2`, cabang `fix/7hgg2`: `git worktree add ../legend-fix-7hgg2 -b fix/7hgg2 06a8b26f2`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Konteks: e20gv (`apps/api/src/services/pos-gateway-manual-close.service.ts`, tabel `pos_gateway_manual_closes`, migrasi 0552) hanya transfer; `method: cash` ditolak 422 `MANUAL_CASH_NOT_SUPPORTED`. Refund manual tunai yang sudah ada memakai shift laci (pola 985, grep `order-charge-manual-refund`, `pos.refund.approve`, shift kas keluar).

Tugas:
1. Izinkan `cash` hanya bila disetujui dengan shift terbuka di outlet baris (shift id disimpan di tanda); uang keluar dicatat sebagai kas keluar shift itu sehingga hitungan laci cocok (pola 985, jangan buat mekanisme kas baru).
2. Jurnal: debit sama seperti e20gv, kredit `cash_on_hand` (lewat aturan posting/event yang ada; tambah varian bila perlu).
3. Tanpa shift terbuka: tolak 409 spesifik. Shift ditutup sebelum setujui: tolak. Semua penjaga e20gv (maker-checker, MFA, provider sudah bayar, room cap, jumlah ≤ terutang di bawah lock) tetap berlaku.
4. Migrasi 0553 hanya bila kolom shift belum ada di 0552.

Aturan: jangan sampai rugi (pelanggan tidak dibayar dua kali, laci tidak selisih). Test gagal-dulu. Jam DB, data hanya tenant buatan test. Commit WIP tiap langkah, jangan push, jangan `git stash`, jangan hapus worktree. Tanpa UI.

Verifikasi: `LEGEND_TEST_FILES="<test baru> apps/api/src/test/pos-gateway-manual-close-e20gv.test.ts apps/api/src/test/pos-gateway-manual-close-journal-e20gv.test.ts apps/api/src/test/data-import-registry.test.ts <test shift/985 terkait>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck` (shared berubah: juga web), prettier + eslint, `pnpm db:generate` kosong. Laporan maks 8 baris.
