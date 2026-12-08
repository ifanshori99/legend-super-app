# Review K legend-ei9ot (4c9090fd8): LULUS

- Urutan kunci aman (sesi, order, pos_orders, hold, EDC, kredit/intent, deposit sesi); tunai balapan dibatasi `planCashTender(remaining)`; EDC membaca tagihan di bawah kunci yang sama; webhook QRIS mengembalikan bila tagihan turun. Tidak ada bayar dua kali / outlet terima kurang.
- Kredit tidak terpakai dua kali (idempoten, `posDepositFor`, batas sisa tagihan).
- P3 (dibetulkan sebelum merge): test CREDIT-REPRICE-04 (tunai parsial), -05/-06 (EDC pending / QR authorized tanpa hold 409); `appendOrderEvent` saat deposit naik.
- P3 catatan UI: tiga kode tolak (`QRIS_HOLD_ACTIVE`, `CONFLICT`, `EDC_REQUEST_OPEN`) perlu pesan jelas di UI apply-kredit.
