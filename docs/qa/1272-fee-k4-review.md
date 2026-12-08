# Review K4 legend-osqou.59 (biaya layanan di kasir, layar pelanggan, struk)

Cabang `ws/1272-fee-k4`, diff 1c5b03300..9afd04222.

## UI audit (ui-auditor, 27 Nov): GAGAL, 1 P1, 3 P2, 2 P3
- P1 label bertabrakan: `pos-receipt-public.ts:25` (service charge) dan `:33` (biaya tamu) sama-sama "Biaya layanan", dirender di struk yang sama (`receipt-page.tsx:152,198`); juga `pos-correction.ts:178/179`, `pos-order-detail.ts:86`, `pos-kasir-offline.ts:71`. Kasir: "Service Rp8.000" kiri, "Biaya layanan Rp4.000" kanan.
- P2-1 `online-code-panel.tsx:25-49` + `customer-display-screen.tsx`: dua total ("Total" vs "Total dibayar") di layar pelanggan.
- P2-2 `fee-lines.tsx:64-90`, `online-code-parts.tsx:139-144`: angka besar = tagihan, yang ditransfer tamu kecil.
- P2-3 `fee-lines.tsx:29`: biaya/total per bank 14 px abu; catatan tidak dikembalikan 14 px di layar pelanggan.
- P3-1 `kasir-va-kode-1280`: kotak biaya terpotong footer sticky pada tinggi 800.
- P3-2 istilah "Total dibayar" / "Total dibayar tamu" / "Jumlah dibayar" beda-beda.

## Keputusan CTO (27 Nov)
- P1: biaya tamu berlabel **"Biaya layanan pembayaran"** di semua katalog (K3 web tamu + K4 kasir/layar/struk/preview/perangkat), termasuk teks tidak dikembalikan ("Biaya layanan pembayaran tidak dikembalikan bila pesanan dibatalkan.") dan pesan error. Service charge outlet tidak diubah. Alasan: tetap memakai istilah founder "biaya layanan", tapi beda dari service charge. Ditunjukkan ke founder saat review UI.
- P2-1: total kiri "Total tagihan", total yang ditransfer "Yang harus dibayar".
- P2-2: angka utama di kasir = yang ditransfer tamu; tagihan jadi baris kecil berlabel "Tagihan".
- P2-3: total per bank ukuran body + semibold; catatan di layar pelanggan `text-base`.
- P3-1 padding bawah setinggi footer; P3-2 satu istilah "Yang harus dibayar" untuk charged di kasir/layar, "Jumlah dibayar" di struk tetap.

## Review K uang (architect xhigh, 27 Nov): LULUS, 0 P1, 1 P2, 3 P3
Aman: tender/kembalian/kas = tagihan; fix AMOUNT_MISMATCH (`payment.service.ts:2938`) tetap ketat ke `chargedIdr`, intent tanpa biaya identik; opsi POS server per pesanan, QRIS/tunai/EDC 0; refund dibatasi tender (`pos-order-corrections.ts:852`) dan `refundableBalance`; angka layar/struk dari server; PB1/service charge tidak berubah.
- P2 `pos-guest-fee-1272-k4.test.ts`: tidak ada test sisi negatif (kode berbiaya dibayar = tagihan saja atau jumlah lain -> parkir utuh AMOUNT_MISMATCH, tanpa tender captured).
- P3-a `:486` `toBeLessThanOrEqual(BILL_IDR)` -> `toBe(BILL_IDR)`.
- P3-b "Total dibayar" dijumlah di 4 tempat (`edge/print/templates.ts:137`, `pos-receipt-pdf.ts:234`, `receipt-preview.tsx:151`, `receipt-page.tsx:206`); publik ikut DP, lainnya tidak.
- P3-c `pos-qris-hold.ts:880`: tagihan hold beda dari intent -> instruksi tampil tanpa biaya.
Belum dicek: `feeOf` + flag sama di opsi dan createIntent; DP + VA berbiaya; VA terlambat setelah hold ditutup karena kartu (refund = tagihan saja).

## Keputusan CTO tambahan
- P2: test negatif gagal-dulu-tidak-wajib (sisi aman), tapi wajib ada.
- P3-a ya. P3-b: tambah `paidTotalIdr` dari server ke `ReceiptDocument`, keempat tempat memakainya. P3-c: sembunyikan instruksi bila tagihan hold beda dari intent.
- Tambah test: DP + VA berbiaya; VA berbiaya terlambat setelah hold ditutup kartu -> refund = tagihan, biaya tidak dikembalikan; opsi dan createIntent sepakat saat flag mati/nyala.
- Perbaikan engineer Sonnet; re-review architect + ui-auditor yang sama, diff perbaikan saja.

## Re-audit (27 Nov, diff 9afd04222..9ac94246b): LULUS
P1, P2-1..3, P3-1..2 tertutup. P3 baru: kasir kartu kiri "Sisa yang harus dibayar Rp148.000" berdampingan dengan "Yang harus dibayar Rp152.000". Keputusan CTO: ubah label kiri jadi "Sisa tagihan" (kecil, ikut putaran berikut).

## Re-review K uang (27 Nov, diff 9afd04222..9ac94246b): LULUS
Tanpa P1/P2, tanpa regresi uang. `paidTotalIdr` = total + biaya dari server (termasuk DP), dijaga skema; P3-c ada test; opsi dan createIntent sepakat lewat `feeOf` (`payment-duitku.ts:527-539`); penyimpangan P3-a diterima. P3: `payParked` (`:223-231`) terima 409 apa pun, cek kode `AMOUNT_MISMATCH` langsung. Keputusan CTO: perbaiki bersama label "Sisa tagihan"; tanpa re-review lagi (CTO cek diff).
