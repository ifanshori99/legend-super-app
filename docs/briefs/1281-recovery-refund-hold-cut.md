# 1281 legend-77vru: hold refund sementara memotong refund pemulihan permanen (tingkat K, uang)

Dasar: `int/rc2` f9e961a39. Worktree `../legend-fix-77vru`, cabang `fix/77vru`: `git worktree add ../legend-fix-77vru -b fix/77vru f9e961a39`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Sumber: `bd show legend-77vru` (review 1234; cari `docs/qa/*1234*`). `order-recovery-refund.ts` ~:663-680 (`roomCutIdr`) dan ~:1157-1162: saat hold refund penyedia masih live, ruang refund pemulihan dipotong; bila refund pemulihan lalu gagal final, potongan itu tetap berlaku walau hold kemudian diputus `not_this_intent`. Akibat: tamu kurang dikembalikan.

Tugas:
1. Selama hold belum diputus: ruang yang dipotong hold hanya ditahan (refund pemulihan tidak boleh melebihi ruang dikurangi hold), bukan dibuang. Sesudah hold diputus `not_this_intent`: ruang kembali, tamu bisa direfund penuh sisa. Hold diputus milik intent ini (fakta penyedia): potongan permanen benar.
2. Refund pemulihan yang gagal final tidak boleh mengunci potongan sementara.
3. P3-1 (dobel kurang sementara hold live-own) boleh tetap restriktif; catat. P3-3: tambah test swap charge, hold tertutup fakta penyedia, hold konflik.
4. Tidak pernah bayar lebih: total ke tamu (provider + pemulihan + refund POS) ≤ dibayar di semua urutan.

Test gagal-dulu (`apps/api/src/test/order-recovery-refund-hold-cut-77vru.test.ts`): hold live → refund terbatas; hold diputus not_this_intent → sisa bisa direfund penuh; refund gagal final lalu hold diputus → tetap bisa direfund; hold milik intent → tetap terpotong; refund berulang/idempoten tidak menembus batas. Jam DB, data tenant buatan sendiri.

Jangan sentuh `pos-order-corrections.ts` alur tiket kecuali perlu (sebut). Commit WIP tiap langkah, jangan push, jangan `git stash`.

Verifikasi: `LEGEND_TEST_FILES="<test baru> apps/api/src/test/order-recovery-refund-amount.test.ts apps/api/src/test/order-recovery-refund-final-failure.test.ts apps/api/src/test/order-recovery-refund-four-eyes.test.ts apps/api/src/test/order-recovery-refund-reject.test.ts apps/api/src/test/order-recovery.test.ts" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck`, prettier + eslint, `pnpm db:generate` kosong. Laporan maks 8 baris.
