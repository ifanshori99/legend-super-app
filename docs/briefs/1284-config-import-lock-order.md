# 1284 legend-m2m03: urutan kunci impor pajak dan service-charge (tingkat S)

Dasar: `int/rc2` be6051d6b. Worktree `../legend-fix-m2m03`, cabang `fix/m2m03`: `git worktree add ../legend-fix-m2m03 -b fix/m2m03 be6051d6b`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Sumber: `bd show legend-m2m03`. Fix 1140 (`git show bb1f85ab6 --stat`, impor konfigurasi kas): kunci chart of accounts diambil SEBELUM `tenants FOR UPDATE`. Impor konfigurasi pajak dan service charge (`apps/api/src/services/tenant-config-*.ts`) masih urutan lama. Samakan urutannya supaya tidak ada pola deadlock baru (impor kas vs impor pajak/service charge bersamaan pada tenant yang sama).

Tugas:
1. Petakan urutan kunci di tiap `tenant-config-*` impor (chart, tenants, tabel lain). Ikuti pola 1140 persis.
2. Test: dua impor bersamaan (kas + pajak, kas + service charge) pada tenant buatan test selesai tanpa deadlock (pola test 1140 bila ada; cari `1140` di `apps/api/src/test`). Bila deadlock sulit dipicu deterministik, test urutan kunci lewat `pg_locks`/hook yang sudah ada; catat.
3. Tidak mengubah isi impor, nilai, atau validasi.

Aturan: commit WIP tiap langkah, jangan push, jangan `git stash`; jam DB; data hanya tenant buatan test; tanpa migrasi; tanpa UI.

Verifikasi: `LEGEND_TEST_FILES="<test baru> <test tenant-config impor terkait>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck`, prettier + eslint berkas berubah. Sebelum lapor: jangan hapus worktree. Laporan maks 6 baris: commit, test, berkas.
