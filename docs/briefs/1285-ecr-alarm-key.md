# 1285 legend-174c7: alarm ECR tanpa settlement tidak dobel saat grup berubah (tingkat S)

Dasar: `int/rc2` d27c3d4de. Worktree `../legend-fix-174c7`, cabang `fix/174c7`: `git worktree add ../legend-fix-174c7 -b fix/174c7 d27c3d4de`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Sumber: `bd show legend-174c7`, brief `docs/briefs/1279-ecr-approved-no-settlement-alarm.md`. `apps/api/src/services/edc-reconciliation-alert.ts` ~:353 (`alertEcrApprovedWithoutSettlement`): kunci idempoten alert memuat himpunan `sale_ids`, sehingga sale yang sudah dialarmkan dialarmkan ulang bila grup berubah (sale baru masuk grup yang sama).

Tugas:
1. Idempoten per sale: sale yang sudah pernah dialarmkan tidak memicu alarm lagi; sale baru di grup yang sama boleh memicu satu alarm baru yang hanya memuat sale baru (pakai tabel/kunci alert yang sudah ada; tanpa migrasi bila bisa, bila perlu nomor 0551 dan sebut).
2. Teks "settlement belum diimpor" vs "sudah diimpor tapi tidak cocok": cek pemilihan file; bila file settlement tak punya tanggal bisnis, teks jangan mengklaim tanggal. Perbaiki teks minimal (daftarkan di katalog teks bila teks berubah).
3. Uang tidak diubah.

Test (tambah ke `apps/api/src/test/edc-ecr-settlement-alarm.test.ts`): grup berubah (sale baru) → hanya satu alarm baru untuk sale baru, sale lama tidak dialarmkan ulang; jalan dua kali tetap sama. Jam DB, data tenant buatan test.

Aturan: commit WIP tiap langkah, jangan push, jangan `git stash`; jangan hapus worktree.

Verifikasi: `LEGEND_TEST_FILES="apps/api/src/test/edc-ecr-settlement-alarm.test.ts <test edc-reconciliation terkait>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck`, prettier + eslint, `pnpm db:generate` kosong, `node --test tests/text-contract.test.mjs` bila teks berubah. Laporan maks 6 baris.
