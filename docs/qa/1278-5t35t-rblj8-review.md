# Review K legend-5t35t + legend-rblj8 (cabang fix/5t35t)

Reviewer: architect (satu konteks, re-review via SendMessage). Merge int/rc2 5dda2ae20.

| Putaran | Diff | Hasil |
|---|---|---|
| 1 | 07806ee89..06d97ffd5 | GAGAL P2: pencarian biner batas bawah membuat Rp2.734 DP tamu tertinggal |
| 2 | 06d97ffd5..bc8fd4b46 | GAGAL P2: porsi DP dihitung dari uang masuk awal; sesudah uang provider keluar, sisa DP Rp7.793 tidak bisa kembali (F6A-19b) |
| 3 | bc8fd4b46..6d876f5a0 | LULUS + P3: kondisi pemilih rumus batas bawah (`cutPath`) beda dengan porsi DP yang dibayar |
| 4 | 6d876f5a0..805fcda1a | LULUS |

Aturan akhir:
- Porsi DP refund = `min(depositLeft, floor(nilai × depositLeft / (roomIdr + depositLeft)))` (`depositShareOfHeldIdr`, BigInt), dipakai bila ada uang provider atau voucher/pemulihan (`depositByHeldMoney`), untuk porsi yang dibayar DAN batas bawah tiket. Jalur lain tetap rumus lama.
- Tidak bayar lebih: share ≤ sisa DP, tunai ≤ `roomIdr` (`assertRefundWithinPaid`), `namedRoomIdr` tetap. Hanya urutan berubah (DP kembali lebih awal).
- 409 dipisah: uang sudah kembali lewat provider = `REFUND_EXCEEDS_PAID`; `REFUND_WFC_CREDIT_UNSUPPORTED` hanya batas kredit.

Test: F6A-17, F6A-19b (sisa DP 0, total ke tamu Rp77.000), F6A-19c (tiket+kopi, DP kembali utuh bersama kopi), F6A-19d (dua tiket + DP + provider menutup A), F6A-40, wfc-credit campuran DP/promo/tiket/QR-provider/jurnal nyata.

Catatan terbuka (bukan penahan): selisih pembulatan 1 rupiah batas bawah jalur non-potong hanya teoretis; reviewer tak menemukan skenario konkret.
