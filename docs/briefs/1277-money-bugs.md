# 1277 Tiga bug uang lama (P2, tingkat K)

Dasar: `int/rc2` 0e4b6f3cd (migrasi terakhir 0549). Rilis 1 cloud saja: bagian yang hanya edge dilewati, catat di laporan. Kartu lama (Nov): cek dulu apakah sudah dibetulkan oleh kerja lain; bila sudah, buktikan dengan test lalu lapor (jangan ubah kode).

Setup: `git worktree add ../<wt> -b <cabang> 0e4b6f3cd`, lalu `pnpm install --offline` dan `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Aturan: "jangan sampai rugi" (tidak ada pihak dibayar lebih, outlet tidak rugi; ragu = pilih yang membatasi, catat di laporan). Test gagal-dulu. Test tidak meninggalkan data di tenant/outlet contoh, pakai jam DB, hanya baca baris sendiri. Commit WIP tiap langkah selesai, jangan push.

| Kartu | Worktree / cabang | Isi |
|---|---|---|
| legend-v9bfj | `../legend-fix-v9bfj` / `fix/v9bfj` | `accounting-auto-journal-guards.ts`: payout `payment.refunded` yang menunggu receipt yang sudah dead-letter > 3 hari harus parkir (kode setara `AUTO_JOURNAL_RECEIPT_DEAD_LETTERED`, ikuti pola sale yang menunggu `payment.paid`), bukan menunggu tanpa batas. |
| legend-ijy8u | `../legend-fix-ijy8u` / `fix/ijy8u` | `platform-approval.service.ts`: cek peran penyetuju dan tenggat chain memakai waktu DB SESUDAH lock baris (sekarang `now` diambil sebelum lock), termasuk `createdAt` level berikutnya. Test: persetujuan yang tenggatnya lewat selama menunggu lock ditolak. |
| legend-iojd1 | `../legend-fix-iojd1` / `fix/iojd1` | Celah tiket fasilitas POS (laporan 1039 G5r4o, cari di `docs/qa` dan `bd show legend-iojd1`): refund sesudah jam mulai, refund item Rp0/Rp1 mencabut tiket, jalur tukar item tanpa hook tiket, tagihan campuran, digest PIN sha256 -> HMAC (kunci dari env, validasi di `config/env.ts`, migrasi data bila perlu). Antrean cetak edge: lewati (edge beku). Bila terlalu besar: kerjakan uang dulu (refund/tukar/campuran), sisanya jadi kartu baru. |

Berkas bersama (`routes/index.ts`, `worker-main.ts`, `packages/shared/*`): seminimal mungkin, sebut di laporan.

Verifikasi: `LEGEND_TEST_FILES="<test baru + test terkait>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck` (web juga bila shared berubah), prettier + eslint berkas berubah, `pnpm db:generate` kosong. Laporan maks 8 baris: commit, test, berkas bersama, keputusan terbuka.

## Tambahan: legend-j772n

| legend-j772n | `../legend-fix-j772n` / `fix/j772n` | `bd show legend-j772n`. Kontrak dokumen struk/invoice POS (`checkDocumentTotals`): tambah bucket DP eksplisit (`depositAppliedIdr`) ke kontrak, renderer, dan read model, tanpa menyamarkan DP sebagai tunai. Sum(tender) + DP == total. Test: lunas biasa, DP saja, DP sebagian, retur penuh/sebagian berDP; total seimbang, asal metode benar, pembayaran tidak ganda. Jangan sentuh alur refund tiket fasilitas (dipegang legend-iojd1). |

## Tambahan 2: legend-1b4g7 + legend-mz37z (satu cabang, berkas sama)

| legend-1b4g7, legend-mz37z | `../legend-fix-1b4g7` / `fix/1b4g7` dari int/rc2 e6d3def71 (v9bfj sudah masuk) | `bd show` keduanya, review `docs/qa/1277-v9bfj-review.md`. (1) `payment.provider_refunded` yang menunggu receipt dead-letter > 3 hari parkir `AUTO_JOURNAL_RECEIPT_DEAD_LETTERED`, dilepas saat receipt di-replay, ikuti pola v9bfj (`assertNotDeadLettered`). (2) Cutoff 3 hari pakai jam DB/`now` delivery, bukan `Date.now()` (`accounting-auto-journal-amounts.ts` ~1543), untuk sale, payout, dan provider_refunded. Test gagal-dulu tiap poin, termasuk jam aplikasi meleset dari DB. |

## Tambahan 3: legend-h90tc (P1, release-gate, uang, review K)

| legend-h90tc | `../legend-fix-h90tc` / `fix/h90tc` dari int/rc2 988f5f749 | `bd show legend-h90tc` (+ legend-pk38k, legend-fpy9s). Test retur pesanan ber-DP yang mengembalikan DP ke tamu (`pos_deposit_refunds`, butuh payment_intent; lihat `pos-1162-receipt-document-dp.test.ts` dan test deposit refund yang ada). Buktikan: total kembali ke tamu <= tender dibayar + DP - refund sebelumnya; retur ganda ditolak (kunci idempoten sama DAN berbeda); struk dan jurnal deposit cocok. Bila test merah karena bug: lapor dulu ke CTO dengan skenario, jangan longgarkan test; perbaikan kode kecil dan jelas boleh di cabang ini. |

## Tambahan 4: legend-mxtk6 (P3, akses)

| legend-mxtk6 | `../legend-fix-mxtk6` / `fix/mxtk6` dari int/rc2 988f5f749 | `bd show legend-mxtk6`, review `docs/qa/1277-ijy8u-review.md`. Satu helper waktu-sesudah-lock (`max(Date.now(), readDbClock(tx), ...)`) di `platform-approval.service.ts`, dipakai `resolveApprovalChainOutcome` (~:819), `cancelApprovalRequest` (~:876), dan `decideApprovalRequest`. Tenggat open (:540, :699) boleh tetap jam aplikasi bila mengubahnya butuh tx; catat. Test gagal-dulu: jam aplikasi meleset 1 jam dari DB, resolve/cancel memakai jam yang benar. |

## Tambahan 5: legend-o5iyl, legend-ckl6d (dari int/rc2 d678dd107)

| legend-o5iyl | `../legend-fix-o5iyl` / `fix/o5iyl` | `bd show legend-o5iyl` (lengkap, ada usul test). Terapkan aturan universal 1119 (fact >= hold, selebihnya 409) ke cakupan `synthetic_full` di `payment-provider-partial-refund.ts` (~:387) dan resolver `refund-recon-hold.service.ts` (~:504-545); jangan tambah fact fiktif. Test gagal-dulu skenario di kartu (T100k, live R30k, retry). |
| legend-ckl6d | `../legend-fix-ckl6d` / `fix/ckl6d` | `bd show legend-ckl6d`, cari "1053b" dan "1102" di `docs/`. Jurnal manual yang mengkredit akun kas 1102 melewati saldo tersedia: peringatan (tidak blokir) di respons; eksekusi jurnal berulang yang akan membuat 1102 kurang: ditolak/ditunda dengan kode jelas, tercatat. Saldo dibaca di bawah lock, jam DB. Test gagal-dulu: manual lewat saldo = berhasil + peringatan; berulang lewat saldo = tidak terposting; pas saldo = terposting. |

## Tambahan 6: legend-ei9ot (dari int/rc2 d678dd107)

| legend-ei9ot | `../legend-fix-ei9ot` / `fix/ei9ot` | `bd show legend-ei9ot`. Saat kredit pelanggan reservasi dipasang ke tagihan POS yang sudah submit, reprice deposit di bawah kunci yang sama (sesudah guard hold QRIS), supaya QR/tagihan langsung berkurang. QRIS hold yang sudah terbit untuk total lama: tolak pasang kredit (409 jelas) atau batalkan hold dulu, pilih yang tidak bisa membuat tamu bayar dua kali atau outlet terima kurang. Acuan test `pos-qris-hold-customer-credit.test.ts` CREDIT-HOLD-04. Jangan sentuh `pos-order-corrections.ts`/`order-given.ts` (dipegang legend-iojd1). |

## Tambahan 7: legend-zmtrl.22 (dari int/rc2 36d12b9bb, iojd1 sudah masuk)

| legend-zmtrl.22 | `../legend-fix-zmtrl22` / `fix/zmtrl22` | `bd show legend-zmtrl.22`, keputusan W11 `docs/qa/1275-w11-cto-keputusan.md` no. 5. Penjualan final berkredit WFC: izinkan refund porsi non-kredit (tunai/EDC/QR/DP), maks jumlah tender non-kredit dikurangi refund sebelumnya; kredit tidak pernah jadi uang dan tidak dikembalikan sebagai uang. Refund yang meminta lebih dari porsi non-kredit: 409 jelas. Bucket event `refundWfcCreditIdr` tetap 0 untuk refund uang; jurnal seimbang. Refund berulang/idempoten tidak menembus batas. Test gagal-dulu: 30k kredit + 20k tunai -> refund 20k lulus, 20.001 ditolak, dua refund 10k+10.001 ditolak yang kedua, kredit penuh (tanpa tunai) tetap 409. Hati-hati alur tiket fasilitas (iojd1, `pos-order-corrections.ts`): jangan ubah aturan tiket. |
