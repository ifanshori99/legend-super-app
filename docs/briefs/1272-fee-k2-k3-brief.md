# Brief K2 + K3 biaya layanan tamu (27 Nov)

Dasar: int/rc2 35ef66add (K1 sudah masuk: `guest_fee_idr`, `charged_idr` GENERATED = amount + fee, kutipan per bank di opsi bayar). Desain: docs/design/duitku-fee-passthrough.md (§0 keputusan founder, §3, §4). Review K1: docs/qa/1272-fee-k1-review.md.

Keputusan founder: biaya e-wallet/VA ditanggung tamu sebagai baris "Biaya layanan" terpisah (bukan service charge zona, tidak masuk PB1, tidak dibagi staf), tidak pernah dikembalikan meski salah outlet, outlet tidak boleh rugi. QRIS 0. Flag `DUITKU_GUEST_FEE_METHODS` kosong di production sampai K2 + K4.

## K2 legend-osqou.57 (Opus, uang, review K xhigh)

Folder `../legend-1272-c2b`, cabang `ws/1272-fee-k2` (dari 35ef66add).
- Pencocokan settlement Duitku pakai `charged_idr` di `payment-settlement-import.service.ts` (baris 297, 507, 512, 530, 557, 630, 667 saat review K1) dan jalur rekonsiliasi lain yang membandingkan nominal gateway.
- Kasus `guest_fee_shortfall`: biaya potong Duitku di settlement > g tertagih (tarif berubah, kuotasi salah). Catat kasus rekonsiliasi untuk supervisor, jurnal selisih ke beban biaya gateway (outlet tidak dibebani diam-diam; terlihat). Ikuti §3/§4 desain; bila desain diam, pilih aturan yang paling terlihat dan catat.
- Intent tanpa biaya: hasil persis seperti dulu (test regresi).
- Test gagal-dulu tiap aturan uang. Migrasi bila perlu: 0545.

## K3 legend-osqou.58 (Sonnet, UI tamu; review reviewer + ui-auditor)

Folder `../legend-1272-k3`, cabang `ws/1272-fee-k3` (dari 35ef66add). `pnpm install --offline` dulu bila node_modules kosong.
- Checkout tamu C2b memanggil opsi bayar dengan `orderId`/`billSplitId` yang sama dengan create, menampilkan per bank/metode: baris "Biaya layanan Rp x" dan total yang dibayar, sebelum tamu memilih. QRIS/kartu tanpa biaya: tidak ada baris.
- Teks di layar bayar: "Biaya layanan tidak dikembalikan bila pesanan dibatalkan." hanya bila metode terpilih berbiaya.
- Halaman kembali/struk tamu menampilkan baris biaya bila ada.
- Bank tanpa tarif tidak ditampilkan (server sudah menyaring).
- Teks baru masuk katalog i18n + `node --test tests/text-contract.test.mjs`. Mock web dan e2e mock C2b diperbarui; screenshot lewat `captureScreenshot` (e2e/screenshots.ts) ke `legend-osqou-58/` di 390 + 1280 + 320.
- Ikuti ~/.agents/team/ui-standard.md.

## Umum

Test terarah `LEGEND_TEST_FILES="src/test/x.test.ts" heavy pnpm test` dari root worktree. Pra-gate AGENTS.md (prettier, eslint, text-contract, tsc api/web lewat heavy). Commit sering, akhir pesan `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, push cabang sendiri; WIP + push sebelum batas giliran. Laporan maks 10 baris.
