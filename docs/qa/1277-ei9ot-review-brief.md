# Review K legend-ei9ot (uang)

Diff: `git -C "/Users/ifanshori99/Projects/legend super app/legend-fix-ei9ot" diff d678dd107..4c9090fd8` (`reservation-deposit-remainder.ts`, test `pos-qris-hold-customer-credit.test.ts`). Kartu: `bd show legend-ei9ot`, brief `docs/briefs/1277-money-bugs.md` Tambahan 6.

Implementer: pasang kredit pelanggan reservasi ke tagihan POS yang sudah submit sekarang menaikkan `deposit_applied_idr` di bawah kunci sesi yang sama, sesudah guard hold QRIS; hanya naik, maks total − tender tertangkap; versi `pos_orders` naik. Hold QRIS open/cancelling ditolak 409 `QRIS_HOLD_ACTIVE`. Tambahan: tender QRIS `authorized` tanpa hold dan EDC terbuka juga ditolak (tanpa test). Test CREDIT-REPRICE-01..03.

Cek (jangan sampai rugi):
1. Tidak ada jalan tamu bayar dua kali atau outlet terima kurang: urutan lock (sesi, order, hold, tender), balapan dengan pembayaran tunai/EDC/QRIS yang sedang jalan, tender parsial tunai.
2. Kredit tidak terpakai dua kali (dua tagihan, retry idempoten, lepas kredit / batal order mengembalikan deposit dengan benar).
3. Struk dan jurnal deposit konsisten dengan `deposit_applied_idr` baru (kontrak j772n `depositAppliedIdr`).
4. Penolakan tambahan (authorized tanpa hold, EDC terbuka) benar dan perlu test?

Laporan maks 6 baris: LULUS/GAGAL, temuan P1-P3 dengan berkas:baris dan skenario.
