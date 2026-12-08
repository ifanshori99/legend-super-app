# Review K K1 biaya layanan tamu (legend-osqou.56)

Cabang `ws/1272-fee-k1` di `/Users/ifanshori99/Projects/legend super app/legend-1272-c2b`, diff `9bd7c4807..c3dca231b`. Brief build: docs/briefs/1272-fee-k1-brief.md. Desain: docs/design/duitku-fee-passthrough.md (§0 keputusan founder, §3, §4).

Keputusan founder: biaya e-wallet/VA ditanggung tamu sebagai baris "Biaya layanan" (bukan service charge zona, tidak masuk dasar PB1/PBJT, tidak dibagi staf), tidak pernah dikembalikan (refund dibatasi `amount_idr`), outlet tidak boleh rugi. QRIS biaya 0 (CHECK DB). Flag `DUITKU_GUEST_FEE_METHODS` bawaan kosong.

Periksa terutama:
1. Gross-up: g terkecil dengan fee(B+g) <= g; outlet menerima >= B di semua tarif/pembulatan; tamu tidak dibayar lebih/ditagih lebih dari perlu.
2. `charged_idr` dipakai di SETIAP titik gateway (create, webhook, settlement, reconciliation, double payment, supersede); `amount_idr` tetap dasar order/refund/pajak.
3. Jurnal `payment.paid`: biaya tamu terpisah, tidak masuk pendapatan penjualan/PB1; double payment menahan biaya dengan benar.
4. Refund: tidak pernah melebihi `amount_idr`; biaya tidak dikembalikan.
5. Kutipan opsi bayar (c3dca231b): target `orderId`/`billSplitId` dimiliki tamu itu (IDOR), server baca tagihan sendiri, create menghitung ulang; bank tanpa tarif disembunyikan. Kutipan per bank untuk VA/e-wallet diterima CTO.
6. Migrasi 0544: FK inline (aturan >0349), RLS, CHECK, generated column, drizzle generate kosong.
7. Flag kosong = perilaku lama persis.

Output: LULUS/GAGAL, P1/P2/P3 dengan file:line, maks 30 baris, Bahasa Indonesia. Baca saja.
