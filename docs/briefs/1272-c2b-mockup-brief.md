# C2b mockup (legend-osqou.4): web tamu e-wallet/kartu + halaman kembali

Peran: ui-engineer (Opus). Hanya mockup HTML statis, tanpa kode aplikasi. Tulis ke `design/mockups/c2b-tamu-bayar/` di repo utama (`/Users/ifanshori99/Projects/legend super app/legend`), jangan commit berkas lain.

## Baca
- `~/.agents/team/ui-standard.md`, `design/mockups/README-qr.md`, arah final tamu: `design/mockups/final-a-*.html|png` (pakai bahasa visual yang sama).
- Scope: `docs/briefs/1269-scope-tambahan.md` baris 31 dan 36 (C2b); `resultCode` dari Duitku tidak dipercaya, status final dari server.
- Rute yang ada: `apps/web/src/routes/_customer/bayar.$token.tsx`, `t.$token.pay.$paymentId.tsx`, `apps/web/src/features/ws05-payment/**`, `ws03-qr-order/components/cart/*`.

## Layar (mobile 390 utama, desktop 1280 satu contoh)
1. Pilih metode di checkout tamu: QRIS, VA, e-wallet (OVO/DANA/ShopeePay/LinkAja sesuai Duitku), kartu kredit/debit; metode yang mati di outlet tidak tampil.
2. Diarahkan ke Duitku (keadaan "membuka pembayaran…", tombol kembali).
3. `/bayar/kembali`: menunggu konfirmasi server (bukan percaya parameter URL), berhasil, gagal/dibatalkan (coba metode lain), kedaluwarsa, masih diproses lebih dari 1 menit (tetap aman, cek lagi), tautan tidak valid.
4. Teks Indonesia sederhana, nominal jelas, tanpa istilah teknis.

## Selesai bila
HTML + PNG per layar (`render.mjs` pola `design/mockups/platform/render.mjs`, lewat `heavy --browser`). README singkat daftar layar dan keputusan desain. Lapor maks 8 baris. Lalu review founder (gerbang mockup).
