# 1279 legend-wasr7.33: alarm ECR approved tanpa baris settlement H+1 (release-gate, tingkat K)

Dasar: `int/rc2` 5dda2ae20. Worktree `../legend-fix-wasr733`, cabang `fix/wasr733`. Setup: `git worktree add ../legend-fix-wasr733 -b fix/wasr733 5dda2ae20`, `pnpm install --frozen-lockfile` (bila offline gagal), `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Sumber: `docs/qa/1273-second-opinion-edc.md` P3 no. 3 (baca baris itu). Ringkas: bukti "approved" ECR hanya jawaban tablet (`cloud-runtime.ts` ~:1063); tablet root yang memegang token bisa memalsukan approved. Alarm overdue sekarang hanya untuk baris ber-flag `needs_reconciliation` dengan tender hidup (`edc-reconciliation-alert.ts` ~:200-240); impor CSV settlement hanya menghapus flag (`edc-settlement-import.service.ts` ~:449). Sale ECR approved yang tidak pernah muncul di CSV settlement bank tidak pernah dialarmkan.

Tugas:
1. Alarm baru (pola sama dengan `alertOverdueEdcReconciliation`: jam DB, idempoten per kunci alert, per tenant, dijalankan worker cloud di tempat alarm overdue dijalankan): sale EDC approved lewat ECR (bukan manual/slip; cek kolom sumber yang ada) dengan tender hidup, umur > H+1 (pakai batas yang sama dengan overdue, 24 jam, atau setelah impor settlement hari bisnis itu, pilih yang sudah ada polanya), yang TIDAK punya baris settlement yang cocok. Tentukan "cocok" dari skema impor settlement yang ada (RRN/approval code/terminal + jumlah); jangan buat skema baru bila kolom sudah ada. Migrasi hanya bila benar perlu (nomor 0550).
2. Alarm tidak boleh hilang hanya karena flag dihapus: baris approved ECR tanpa baris settlement tetap dialarmkan walau `needs_reconciliation=false`.
3. Bila ada sale ECR approved tapi outlet belum pernah impor settlement sama sekali untuk tanggal itu: tetap alarm (bank tidak terkirim = risiko sama), teks berbeda ("settlement belum diimpor").
4. Uang tidak diubah: hanya alarm/antrean keuangan; tidak ada void/refund otomatis.

Test gagal-dulu (`apps/api/src/test/edc-ecr-settlement-alarm.test.ts`): approved ECR + settlement cocok = tidak alarm; approved ECR tanpa baris settlement H+1 = alarm sekali (jalan dua kali tetap satu); flag sudah dihapus tapi tak ada baris = tetap alarm; belum H+1 = tidak alarm; sale manual/slip tidak ikut; tender void = tidak alarm; jam aplikasi meleset dari DB tidak mengubah hasil. Data hanya di tenant/outlet buatan test.

Aturan: jangan sampai rugi; commit WIP tiap langkah, jangan push, jangan `git stash`. Berkas bersama (`worker-main.ts`, `events/catalog.ts`): seminimal mungkin.

Verifikasi: `LEGEND_TEST_FILES="apps/api/src/test/edc-ecr-settlement-alarm.test.ts <test edc-reconciliation/settlement-import terkait>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck`, prettier + eslint berkas berubah, `pnpm db:generate` kosong. Laporan maks 8 baris: commit, test, definisi "cocok", berkas bersama, keputusan terbuka.
