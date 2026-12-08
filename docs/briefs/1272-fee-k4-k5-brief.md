# Brief K4 + K5 biaya layanan tamu (27 Nov)

Dasar: int/rc2 (K1 masuk di 35ef66add; ambil head terbaru saat mulai). Desain: docs/design/duitku-fee-passthrough.md (§0, §3, §4, §7). Brief K2/K3: docs/briefs/1272-fee-k2-k3-brief.md (aturan umum sama).

Keputusan founder: biaya e-wallet/VA ditanggung tamu sebagai baris "Biaya layanan" terpisah (bukan service charge zona, tidak masuk PB1, tidak dibagi staf), tidak pernah dikembalikan, outlet tidak boleh rugi. QRIS 0. Flag `DUITKU_GUEST_FEE_METHODS` kosong di production sampai K2 + K4 masuk.

## K4 legend-osqou.59 (Opus, uang; review architect xhigh + ui-auditor)

Cabang `ws/1272-fee-k4` dari int/rc2.
- Kasir C3c memakai `createIntent` yang sama, jadi biaya otomatis ikut. Pastikan kasir melihat biaya sebelum memilih metode: opsi bayar POS (`pos-payment-options.service.ts`) mengembalikan `guestFeeIdr` + `totalIdr` per kanal Duitku, nol untuk QRIS/tunai/EDC.
- `pos-order-payment.ts`: tender tercatat = tagihan (`amount_idr`), bukan `charged_idr`. Biaya tidak masuk kembalian, tidak masuk lebih bayar, tidak masuk shift kas.
- Layar pelanggan (customer display) dan QR/VA yang ditampilkan: tampilkan baris "Biaya layanan Rp x" dan total yang dibayar tamu; teks "Biaya layanan tidak dikembalikan bila pesanan dibatalkan." saat metode berbiaya.
- Struk `pos-receipt-document.ts` (cetak edge + digital): baris "Biaya layanan" terpisah sesudah total pesanan, total dibayar = charged. Tidak mengubah PB1/service charge di struk.
- Refund kasir: batas tetap `amount_idr` (biaya tidak dikembalikan); test gagal-dulu.
- Intent tanpa biaya: struk, layar, tender persis seperti dulu (test regresi).
- Teks baru ke katalog i18n + `node --test tests/text-contract.test.mjs`. Screenshot lewat `captureScreenshot` ke `legend-osqou-59/` (kasir 1280, layar pelanggan, struk).

## K5 legend-osqou.60 (Sonnet; review reviewer)

Cabang `ws/1272-fee-k5` dari int/rc2.
- `duitkuConfigSchema` (shared): tarif per metode (bps + flat) dengan batas atas = batas biaya C4a; tolak di luar batas (pesan Indonesia).
- Form `ws05-duitku-credentials`: isian tarif per metode, validasi sama, tanpa menampilkan rahasia.
- Kutipan K1 membaca tarif dari config ini; metode tanpa tarif tidak tampil (sudah di server).
- Test: skema tolak > batas, form simpan/baca, kutipan memakai tarif baru.

## Umum

Test terarah `LEGEND_TEST_FILES="src/test/x.test.ts" heavy pnpm test` dari root worktree. Pra-gate AGENTS.md. Commit sering, akhir pesan `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, push cabang sendiri; WIP + push sebelum batas giliran. Laporan maks 10 baris.
