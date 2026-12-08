# Review K C2b (legend-osqou.4) web tamu bayar

Cabang `ws/1272-c2b`, diff `1bef040c9..d3d1daf33`. Reviewer: architect Opus, effort high. Kode dibaca, test tidak dijalankan.

**Hasil: GAGAL ringan. 0 P1, 2 P2, 4 P3.**

## Aman
Status hanya dari server (resultCode tidak dibaca); layar lunas hanya bila server paid; polling 2 s -> 15 s, berhenti di final; metode hanya bila server aktif; kartu terkunci (`DUITKU_ENABLED_METHODS` kosong); tidak ada baris biaya; record tanpa kredensial sesi; halaman kembali `no-store`; link gateway wajib https.

## P2
1. Tamu meja di tab baru (aplikasi e-wallet sering membuka browser baru) dapat 401 -> "Tautan ini tidak dikenali" walau sudah bayar (`return-status.ts:176,201-205`; `payment-return.tsx:133-139`). Fix: record meja + 401/403 -> keadaan "Lihat status pesanan" ke `/t/$qrToken/orders`; e2e tanpa kredensial sesi.
2. `failed->paid` dan `expired->paid` sah di aturan status (`packages/shared/src/payment/index.ts:63-70`), tetapi halaman berhenti polling dan langsung menawarkan "Coba lagi" (`return-status.ts:30-41`; `payment-return.tsx:472,548`). Tamu bisa bayar dua kali; refund ganda menangkap, tetapi outlet menanggung MDR. Fix: sesudah failed/expired tetap polling lambat (15 s, tab tampil, ~10 menit); test failed->paid.

## P3
3. `refunded`/`partially_refunded` tampil sebagai lunas (`return-status.ts:170-174`). Refund penuh perlu teks netral sendiri.
4. "Coba lagi" bisa ditekan lagi sesudah mutasi selesai sebelum pindah halaman (`payment-return.tsx:546`): matikan juga saat `retry.isSuccess`.
5. `isOpenablePaymentUrl` hanya cek https (`return-record.ts:127-139`): allowlist host Duitku (production + sandbox).
6. Semua galat checkout jadi "Anda belum membayar apa pun... coba lagi" (`checkout-page.tsx:279`), termasuk 409 dan metode mati. Fix: 409/422 pakai pemberitahuan gagal yang ada; layar "tidak bisa dibuka" hanya galat jaringan.

## Keputusan CTO (27 Nov)
- Semua P2 dan P3 diperbaiki, test gagal-dulu di `tests/1272-c2b-payment-return.test.mjs` dan e2e `legend-1272-c2b-return.mock.spec.ts` (tab baru, failed->paid, refunded).
- P2-2 aturan paling ketat: selama polling lambat jalan, tombol "Coba lagi" tetap ada tetapi didahului satu cek status segar; bila server sudah paid, tidak membuat pembayaran baru.
- Re-review: architect yang sama, diff perbaikan saja.

## Re-review K (27 Nov, diff d3d1daf33..cfb85301b)

LULUS. P2-1, P2-2, P3-3..6 dan keputusan CTO tertutup tanpa regresi uang. Retry minta status segar dulu; pembayaran baru hanya bila server bilang failed/expired (`canStartNewPayment`), unit + e2e.

P3 sisa (tidak menahan merge):
1. Cek di sandbox Duitku bahwa paymentUrl DANA/OVO/ShopeePay ada di `*.duitku.com`; bila tidak, metode itu tampil "belum bisa dibuka" (aman uang). -> bead.
2. Jendela pantau 10 menit dihitung dari buka halaman, sebaiknya dari jawaban failed/expired pertama. -> CTO: perbaiki bersama sisa audit UI.
3. Tema toko dari browser lewat `buildTenantThemeCss(...).ok`; gate jalankan typecheck web.
