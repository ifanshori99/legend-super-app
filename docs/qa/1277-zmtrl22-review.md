# Review K legend-zmtrl.22 (4b3a4fb7c): LULUS

- Uang keluar dibatasi tender non-kredit: `paid` tanpa kredit (`pos-order-corrections.ts:1101-1109`), `roomIdr` (:1138), 409 baru (:1472), batas total refund tercatat termasuk menunggu persetujuan (:1550). Void sesudah refund ditolak; `order-given.ts` dan refund manual sudah membuang kredit; ledger kredit tidak disentuh; `refundWfcCreditIdr`=0; aturan tiket iojd1 tetap (kini juga dibatasi roomIdr tanpa kredit).
- P3 founder (membatasi): pesanan berpromo dibayar sebagian kredit, tamu menerima lebih sedikit daripada tanpa promo (contoh kredit 30k + tunai 20k, kembalikan barang 30k simpan 20k: promo Rp0, tanpa promo 20k).
- P3 kode error campur (`REFUND_WFC_CREDIT_UNSUPPORTED` juga untuk uang sudah kembali lewat provider; DP pakai `REFUND_EXCEEDS_PAID`).
- P3 celah test: kredit+DP, kredit+promo, kredit+tiket, kredit+QR sudah direfund provider, posting jurnal. Kartu lanjutan.
