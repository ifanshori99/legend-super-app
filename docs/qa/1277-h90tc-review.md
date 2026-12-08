# Review K legend-h90tc (fix/h90tc 232f36be1): LULUS

Architect, 2 Des. Tanpa celah uang; kode `pos-deposit-refund.ts:156,:235` membatasi DP ke sisa DP, selebihnya 409.
P3 dibetulkan sebelum merge: h90tc-02 cek status (201, <= 40k); h90tc-06 kunci keputusan CTO (retur kedua 409 `DP_REFUND_SOURCE_UNVERIFIED`); cek debit per akun di jurnal (:1501-1503); `deliverAutoJournalEvent` pakai jam DB (:1267).
Risiko: h90tc-01 membangun bill DP penuh dengan SQL (hapus tender), bukan alur bayar nyata.
