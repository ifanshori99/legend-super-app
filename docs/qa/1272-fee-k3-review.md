# Review K3 legend-osqou.58 (biaya layanan di web tamu)

Cabang `ws/1272-fee-k3`, diff 35ef66add..5b07b5a0d. Reviewer Sonnet, baca saja.

**Hasil: GAGAL. 1 P1, 1 P2, 1 P3.**

## Aman
Biaya/total dari server (`priced.guestFeeIdr`, `chargedIdr`); baris hanya bila > 0; teks tidak dikembalikan hanya metode berbiaya; metode hilang dan gagal fetch tidak membuka gateway; biaya 0/QRIS alur lama.

## P1
Jalur bayar tidak menunggu opsi berharga: `checkout-page.tsx:471-473` tombol Bayar pesanan `awaiting_payment` aktif saat opsi loading/error (chosenFee null, gateway dibuka dengan biaya tak terlihat). `queries.ts:116` `keepPreviousData` tanpa cek `isPlaceholderData`: daftar lama tanpa harga bisa dipilih, termasuk `online-pay-page.tsx:332,344-350,381` (BankPicker) dan `pay-dialog.tsx:282,392`.

## P2
`checkout-page.tsx:104`: metode/bank hilang hanya `return`, tamu tidak diberi tahu.

## P3
`payment-return.tsx:300-348`: "coba lagi" membuat pembayaran baru dengan biaya tanpa konfirmasi ulang.

## Keputusan CTO (27 Nov)
- P1: untuk target berbiaya (VA, e-wallet, kartu) tombol bayar dan pilihan bank nonaktif selama `isPlaceholderData || isPending || isError`; error menampilkan pesan + tombol muat ulang; QRIS tetap bisa dibayar. e2e jendela loading (opsi ditunda) dan error.
- P2: toast + arahkan ke daftar metode.
- P3: "coba lagi" ambil opsi segar; bila biaya > 0 lewat layar konfirmasi yang sama.

## UI audit (ui-auditor, 27 Nov): GAGAL, 2 P2, 3 P3
- P2-A `fee-confirm.tsx:72-74`: di 320 catatan "tidak dikembalikan" tertutup footer sticky. Fix: `<FeeNoRefund>` di dalam `QrFooter` di atas tombol (seperti checkout ewallet-320).
- P2-B `checkout-page.tsx:361`: `if (!entry?.enabled || !priced) return;` diam (sama dengan P2 reviewer).
- P3-a `payPlaced` (`:343-349`): tanpa indikator pending, cegah ketuk ganda.
- P3-b ewallet-320: footer ~230 px menutup pilihan wallet; ringkas total satu baris / kecilkan padding.
- P3-c screenshot memuat toast sisa "Espresso masuk keranjang"; ambil ulang tanpa toast.

## Keputusan CTO tambahan
Semua P2/P3 audit diperbaiki. Re-review reviewer + ui-auditor yang sama, diff perbaikan saja.

## Re-audit (27 Nov, diff 5b07b5a0d..2203cd9bd): GAGAL
P2-A, P2-B, P3-a, P3-c tertutup; P3-b footer 320 ~200 px diterima (isi wajib terlihat sebelum bayar).
- P2-C baru `payment-return.tsx:790-810`: konfirmasi coba-lagi menampilkan "Tagihan" dan "Biaya layanan" dua kali (rows lama :392 + retryConfirm); biaya berubah = dua angka beda. Fix: `FeeConfirmBody` dengan `extraRows` Metode/Pesanan/Tempat saja.
- P3 baru `opsi-gagal-320`: pesan gagal + muat ulang tertutup footer di layar pertama. Fix: jarak bawah atau pesan di atas footer.
Keputusan CTO: perbaiki keduanya.

## Re-review reviewer (27 Nov, diff 5b07b5a0d..2203cd9bd): LULUS
P1/P2/P3 tertutup; tidak ada jalur ke gateway dengan biaya tak terlihat; alur tanpa biaya utuh. P3 catatan: dialog tagihan target `bill` ditolak server (`qr-order-payment.ts:955`); bila diaktifkan nanti, dialog wajib opsi berharga dulu.

## Re-audit akhir (27 Nov, diff 2203cd9bd..180f0a6e7): LULUS
P2-C dan P3 opsi-gagal tertutup. Tidak memakai `FeeConfirmBody` diterima (layout dua kolom halaman kembali). P3 sisa: markup judul/pill/lead tersalin di dua tempat.
