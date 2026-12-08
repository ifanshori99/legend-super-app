# Second opinion Area C: Duitku kasir dan tamu, non-biaya (1273)

Reviewer: Claude Opus segar, 27 Nov. Worktree legend-rc1 (int/rc2 eeea81fcf). Baca kode saja, tanpa test/tsc. Temuan ditulis dulu, baru dibandingkan dengan docs/qa/1272-c2a/c3a/c4b/9yw78-12-review.md.

**Hasil: LULUS untuk 7 merge area C. 0 P1, 1 P2 (di luar diff, kelas sama dengan 9yw78.12), 4 P3.**

## Aman (dicek)
- Satu kode hidup per tagihan kasir: VA/e-wallet lewat jalur hold QRIS, kode kedua 409, metode lain ditolak `assertNoActiveQrisHold` (`pos-order-payment.ts:379`, `:569-598`); trigger freeze 0402 tidak bergantung metode, jadi VA/e-wallet ikut terkunci.
- Tautan tender POS tidak dipetakan ke order (`payment.service.ts:965`), jadi jalur token publik jatuh ke aturan baru "tautan tanpa order: satu kode hidup" (`:1043-1069`); kode kedua lewat token publik tetap 409, dan guest tidak bisa membatalkan kode di tautan itu.
- Kasir VA/e-wallet hanya Duitku, tanpa cadangan, dicek dua kali (`pos-order-payment.ts:134-180`, `payment.service.ts` `onlyProvider`); edge ditolak sebelum tautan/Duitku.
- Callback: tanda tangan HMAC tidak mencakup resultCode, status dipastikan lewat transactionStatus (`payment-duitku-wire.ts:12-14`). Halaman `/bayar/kembali` tidak membaca `resultCode`, fase hanya dari jawaban server.
- Bayar telat sesudah ganti metode/rilis: kode lama jadi `expired` + baris release, uang yang datang diparkir sebagai dana belum teralokasi, tidak pernah dipakai melunasi (`payment-va-release.ts:528+`). Tamu bisa bayar dua kali, outlet tidak rugi, refund lewat antrian.
- Refund: tender poin tidak dihitung sebagai uang masuk, payout tidak pernah jatuh ke tender poin (`pos-order-corrections.ts:1077-1086`, `:1488-1493`). Arah membatasi.
- Voucher member: hanya pelanggan dari QR member/sesi PWA yang aktif (`pos-order-discounts.ts:76-110`); redeem di transaksi yang sama, sesudah cek batas sisa tagihan.
- Impor settlement: izin outlet, lalu MFA, baru CSV dibaca; JSON dan CSV sama-sama lewat `importChecked`; pencocokan filter tenant + outlet + provider; impor tidak membuat refund/payout. Sesuai review 1272-c4b.

## P2
1. `qr-order.service.ts:2364,2373` (di luar 7 merge, tapi inti "open bill hitung"): `settlementOf` memakai `paid_idr` bruto tautan. Ini dipakai tutup/kedaluwarsa sesi meja (`qrOrderSettlementLookup`, `table-session-operations.service.ts:303`). Skenario rugi: provider (Duitku) merefund tamu secara sepihak, `paid_idr` tidak turun, sesi meja tutup sebagai lunas, outlet kehilangan nilai refund. 9yw78.12 hanya membetulkan `open-bill-control.service.ts`. Fix: pakai `least(paid_idr, sum(netAllocatedIdrSql))` yang sama. Test: tautan lunas + refund provider sepihak -> sisa tagihan > 0, sesi tidak bisa ditutup.

## P3
1. legend-7adhb (`open-bill-control.service.ts:404-410`): untuk data baru tidak terjangkau (tender POS selalu punya tautan sendiri, `addPosTender` menolak order yang punya `payment_link_id`, indeks unik satu tautan satu order). Baris lama bisa menghitung ganda dan melonggarkan limit open bill. Fix murah: lewati tender yang `paymentLinkId === order.paymentLinkId`, pola `countedLinks` di `qr-order.service.ts:2389-2401`.
2. `payment-duitku.ts:618`: sisa < 60 dtk tetap dikirim 1 menit, jadi kode Duitku bisa hidup sampai 1 menit lewat expiry kita. Aman karena kode `pending` tetap dianggap hidup sampai provider final; hanya komentar "never past our expiry" yang tidak tepat.
3. `qr-order-payment.ts:625,1033`: `pendingSameChoice` membaca di transaksi terpisah; bila kode pending berubah status di antara dua baca, kode baru terbit tanpa cek daftar kanal/limit nominal. Duitku inquiry tetap menolak kanal salah, jadi bukan rugi.
4. `payment-settlement-csv-parse.ts:55`: `reference` boleh diawali `=`/`+`/`@`; bila nanti diekspor ke CSV/Excel ada risiko formula injection. Tolak atau beri awalan `'` saat ekspor.

## Beda dengan review 1272
P2 (settlement sesi meja bruto) dan P3-1/P3-4 tidak ada di review 1272. Temuan 1272 yang sudah dibetulkan (QRIS di tautan DP 409, `va/release` menolak hold kasir, tanpa cadangan) terkonfirmasi di kode.

## Belum dicek
- Bukti sandbox bahwa Duitku menjawab `02` untuk VA/e-wallet kedaluwarsa (gerbang C1; bila tidak, kafe tertahan sampai rilis manager 40 menit).
- Lama expiry tetap e-wallet per kanal Duitku vs jendela rilis 30 menit.
- Isi `handlePosPaymentPaid` hanya dibaca sekilas (sudah lama, metode-agnostik).
- Web C2b/C3b selain halaman kembali; jalur split bill dengan VA; mock/e2e. Tidak ada test dijalankan.
