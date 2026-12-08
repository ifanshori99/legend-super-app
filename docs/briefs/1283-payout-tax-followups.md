# 1283 Tiga lanjutan payout, pajak, service charge (P2, tingkat K)

Dasar: `int/rc2` 8b849a7b3. Setup per kartu: `git worktree add ../<wt> -b <cabang> 8b849a7b3`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Aturan: jangan sampai rugi (tidak ada pihak dibayar lebih, outlet tidak rugi; ragu = pilih yang membatasi, catat). Test gagal-dulu. Jam DB, data hanya tenant buatan test. Commit WIP tiap langkah, jangan push, jangan `git stash`. Tanpa UI baru. Migrasi: hanya 0uroq yang boleh memakai 0550 bila benar perlu; dua kartu lain tanpa migrasi.

| Kartu | Worktree / cabang | Isi |
|---|---|---|
| legend-0uroq | `../legend-fix-0uroq` / `fix/0uroq` | `bd show legend-0uroq`. Konteks: 5p09a (merge 8d6670f7c) menulis audit per item `manual_resolve_item_withdrawn` saat usulan payout ditarik; recon malam menandainya (`payroll-payout-recon.service.ts` ~:2015-2030). Celah: sebelum recon jalan, approve (PAYOUT-71, migrasi `0461` ~:513-531 / service approve) atas usulan yang dihidupkan lagi tetap lolos dan slip dibebaskan. Perbaikan: PAYOUT-71 (atau cek service sebelum approve) menolak bila usulan berlaku (txid terbaru) tercatat di audit withdrawn untuk item itu. Jalur sah (usul ulang dengan operasi baru) tetap lolos. Test: withdraw → hidupkan lagi → approve ditolak; usul ulang sah → approve lolos; tidak ada slip dibebaskan dua kali. |
| legend-7xhcl | `../legend-fix-7xhcl` / `fix/7xhcl` | `bd show legend-7xhcl`, `docs/qa/second-opinion-1221-a.md` P3-2 (baris 14-25). `payroll-coretax-a1.service.ts` ~:194, ~:241: jenis karyawan A1 dibaca dari data karyawan sekarang, bukan dari slip; karyawan non-tetap yang diangkat PKWTT tengah tahun dilaporkan ganda/salah. Pakai jenis karyawan yang disegel di slip per masa (bila kolom ada); bila tidak ada, pilih aturan yang tidak membuat pajak terutang lebih kecil dari engine, catat. Test: diangkat tengah tahun → A1 tidak ganda, total PPh21 A1 = jumlah slip. |
| legend-tz9hb | `../legend-fix-tz9hb` / `fix/tz9hb` | `bd show legend-tz9hb`. `payroll-service-charge.service.ts` ~:602-700: distribute menandai pool distributed tanpa menambah total run; restore saat reversal kosong. Dorman (belum ada route), wajib benar sebelum diwire. Perbaikan: distribute menambah total run sekali (idempoten), reversal mengembalikan pool dan mengurangi total run tepat sekali. Test: distribute dua kali tidak dobel; reversal mengembalikan persis; total dibagi ≤ pool. Jangan buat route. |

Berkas bersama (`worker-main.ts`, `events/catalog.ts`): seminimal mungkin, sebut di laporan.

Verifikasi per cabang: `LEGEND_TEST_FILES="<test baru + test terkait>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck` (tsc maks 1 sekaligus; antre), prettier + eslint, `pnpm db:generate` kosong (kecuali migrasi 0uroq). Laporan maks 8 baris: commit, test, berkas bersama, keputusan terbuka.
