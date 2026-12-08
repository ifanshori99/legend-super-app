# 1273 EDC second opinion P2: slip ganda bisa dilewati supervisor

Worktree `/Users/ifanshori99/Projects/legend super app/legend-1273-edcslip`, cabang `ws/1273-edc-slip` dari int/rc2 eeea81fcf. Sumber: `docs/qa/1273-second-opinion-edc.md` P2 dan P3-4 (repo legend utama).

Keputusan CTO (kafe tidak boleh terkunci, kecurangan tetap terlihat):
1. `apps/api/src/services/pos-edc-standalone.ts:140-156,203`: nomor slip yang pernah dipakai di tenant tetap ditolak untuk kasir biasa (409 dengan kode yang jelas, mis. `EDC_SLIP_REF_USED`), TETAPI boleh dilanjutkan dengan persetujuan supervisor (pola override/PIN supervisor yang sudah ada di modul POS; cari yang dipakai X1/f1mmf). Bila dilewati: `needs_reconciliation` tetap true, baris diberi penanda ref ganda (kolom/metadata yang sudah ada bila bisa; migrasi hanya bila tidak ada jalan lain, nomor sesudah yang terakhir di apps/api/drizzle), audit log mencatat supervisor + ref + tagihan asal, dan CSV settlement tidak boleh otomatis menghapus flag dua baris dengan ref sama (tetap "perlu dicek"). Kunci unik `standalone:slip:<ref>` disesuaikan supaya override tidak bentrok (mis. sertakan id tender), idempotensi retry tetap.
2. UI kasir (apps/web, layar EDC manual): saat 409 ref terpakai, tampilkan pesan + tombol minta persetujuan supervisor (dialog PIN supervisor yang ada). Teks baru masuk katalog, `node --test tests/text-contract.test.mjs`.
3. P3-4: kartu untuk tagihan selisih (f1mmf, `order-recovery-charge-pos-edc.ts:132`) di cloud selalu 503. Jangan sambungkan ke cloud. Pastikan UI tidak menawarkan tombol EDC otomatis untuk charge saat cloud (atau pesan 503 jelas + arahkan ke EDC manual/QRIS). Bila sudah begitu, cukup tulis test-nya.

Test gagal-dulu (vitest API): ref ganda ditolak tanpa supervisor; dengan PIN supervisor lolos + flag + audit; PIN salah/peran kurang ditolak; tenant lain tidak terpengaruh; retry idempoten tidak membuat dua tender; impor CSV tidak menghapus flag ref ganda.

Verifikasi: `LEGEND_TEST_FILES="..." heavy pnpm test` (test baru + test pos-edc-standalone/edc-settlement-import yang ada), `heavy pnpm --filter @starter/api typecheck` dan `@starter/web typecheck`, prettier + eslint pada file berubah, text-contract. Commit di cabang. Laporan maks 10 baris.
