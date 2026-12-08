# Keputusan CTO W11 (legend-zmtrl.12), 2 Des 2026

1. Event: bucket baru `paidWfcCreditIdr` (order.paid) dan `refundWfcCreditIdr` (order.refunded). Poin tidak dihitung dari porsi kredit.
2. F&B = baris menu makanan/minuman. Batas kredit per order = jumlah baris F&B sesudah diskon, tanpa pajak dan service charge. Penanda tidak jelas: tolak.
3. Klaim yang dipotong: hanya klaim `checked_in` milik member di outlet itu yang slotnya sedang berjalan (jam DB). Tidak ada: tolak.
4. Void: kredit kembali sekali, hanya hari bisnis sama; bila slot sudah habis kredit yang kembali langsung hangus. Lewat hari: tidak kembali, tindak lanjut Finance. Kredit tidak pernah jadi uang.
5. Refund penjualan final berkredit ditolak penuh (409 `REFUND_WFC_CREDIT_UNSUPPORTED`) untuk rilis 1; refund porsi tunai = kartu legend-zmtrl.22.
6. Jurnal/pajak kredit di balik fungsi yang mudah diganti, pending legend-zmtrl.19.
7. Hangus otomatis: `sweepWfcCredits` di worker cloud, jam DB, idempoten.
8. UI dan endpoint saldo = W12.
