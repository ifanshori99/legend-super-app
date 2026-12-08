# Review K legend-zmtrl.22 (uang, refund penjualan berkredit WFC)

Diff: `git -C "/Users/ifanshori99/Projects/legend super app/legend-fix-zmtrl22" diff 36d12b9bb..4b3a4fb7c` (`pos-order-corrections.ts`, `wfc-credit.test.ts`). Kartu `bd show legend-zmtrl.22`; brief `docs/briefs/1277-money-bugs.md` Tambahan 7; keputusan W11 `docs/qa/1275-w11-cto-keputusan.md`.

Implementer: kredit WFC tidak dihitung sebagai uang dibayar; refund maks porsi non-kredit − refund sebelumnya; lebih dari itu atau kredit penuh: 409 `REFUND_WFC_CREDIT_UNSUPPORTED`; baris refund tidak jatuh ke tender kredit; `refundWfcCreditIdr` tetap 0. Keputusan terbuka (membatasi): pada pesanan berpromo kredit tidak dianggap menutup barang yang dipertahankan.

Cek (jangan sampai rugi):
1. Tidak ada jalan uang keluar > tender non-kredit (refund sebagian berulang, void, tukar item, refund manual/admin, refund provider QR/EDC, DP, refund tiket fasilitas iojd1 di berkas yang sama).
2. Kredit tidak bisa jadi uang lewat jalur mana pun; ledger kredit tidak berubah oleh refund uang.
3. Jurnal: pendapatan/pajak/bucket event seimbang; porsi kredit tetap seperti W11.
4. Aturan tiket iojd1 tidak berubah.

Laporan maks 6 baris: LULUS/GAGAL, temuan P1-P3 berkas:baris + skenario.
