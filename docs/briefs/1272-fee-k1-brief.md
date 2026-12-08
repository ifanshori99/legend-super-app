# K1 biaya layanan Duitku tamu: server (legend-osqou.56)

Peran: engineer Opus, tingkat K (uang + migrasi). Review: architect xhigh.
Cabang: `ws/1272-fee-k1` dari `int/rc2` terbaru. Migrasi: 0544.

Sumber kebenaran: `docs/design/duitku-fee-passthrough.md` §0-§5 dan K1 di §7 (daftar berkas di sana). Keputusan founder dan CTO di §0 dan §4 sudah final untuk kartu ini.

Harus ada:
- Fungsi murni gross-up `g` (BigInt), test tabel termasuk batas, flat saja, bps saja, B kecil, B besar; buktikan `fee(B+g) <= g` dan g minimal.
- Migrasi 0544 sesuai §3 (kolom, GENERATED `charged_idr`, CHECK QRIS/provider/metode). `pnpm db:generate` kosong sesudahnya.
- Semua titik gateway pakai `charged_idr` (daftar baris §3). Alokasi tidak pernah menjadikan biaya overpayment.
- Jurnal `payment.paid` seperti §3, baris nol dilewati, test.
- Refund dibatasi `amount_idr`, test bahwa biaya tidak ikut dikembalikan dan tidak ada pihak dibayar lebih.
- `DUITKU_GUEST_FEE_METHODS` di `config/env.ts`, bawaan kosong = perilaku lama persis (test regresi).
- DTO tamu `guestPaymentChannelSchema` (guestFeeIdr, totalIdr), `paymentChannelSchema` tidak diubah.

Tidak termasuk: web (K3), rekonsiliasi (K2), kasir (K4), form config (K5).

Bukti selesai: test gagal-dulu per aturan uang, targeted test hijau via `heavy`, pra-gate AGENTS.md (prettier, eslint, drizzle kosong, typecheck api + web via heavy). Commit + push WIP tiap langkah. Laporan maks 10 baris.
